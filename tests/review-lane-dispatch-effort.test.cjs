/**
 * Regression tests for #6989: the review-lane dispatch step passed
 * `lane.slug` (a string) to `effortFor`, and `resolveLaneEffort` resolves
 * `none` for a non-object input, so the configured reviewer effort
 * (`review.effort.claude`) never reached the spawned argv of the
 * dispatch-step route. The `plan` and `invoke` routes already passed the
 * lane descriptor object.
 *
 * Each test drives the real `review-lane dispatch-step` route — real
 * `cp.spawnSync`, a real project config, a real claude-shaped shim on PATH
 * (the Windows-safe shim shape effort-surface-axis.test.cjs uses) — and
 * inspects the argv the shim received. The parity test also drives
 * `review-lane invoke`: the dispatch step must render the same argv.
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const { cleanup } = require('./helpers.cjs');
const { LOOP_HOOK_POINT_CLI_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const GSD_TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
const BASE_SHA = '0'.repeat(40);

/**
 * A temp project with a claude-shaped shim on PATH. The shim consumes the
 * prompt stdin, appends its argv one element per line to `argvLog`, and
 * prints a review body long enough to clear the empty-output guard. An
 * extensionless file with a POSIX shebang is not executable on Windows
 * (CreateProcess resolves a bare `claude` against PATHEXT), so a
 * `claude.cmd` delegating the capture to a small Node script ships there
 * too — the same convention effort-surface-axis.test.cjs uses.
 */
function makeProject(configText) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6989-')));
  const bin = path.join(dir, 'bin');
  const runDir = path.join(dir, 'run');
  const home = path.join(dir, 'gsd-home');
  const argvLog = path.join(dir, 'claude-argv.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), configText);
  fs.writeFileSync(argvLog, '');
  fs.writeFileSync(
    path.join(bin, 'claude'),
    '#!/usr/bin/env bash\n'
    + 'cat >/dev/null\n'
    + `printf '%s\\n' "$@" >> "${argvLog}"\n`
    + 'echo "a review body long enough to clear the empty-output guard."\n',
    { mode: 0o755 },
  );
  if (process.platform === 'win32') {
    const captureScript = path.join(bin, '_claude-capture.cjs');
    fs.writeFileSync(
      captureScript,
      'const fs = require("fs");\n'
      + 'process.stdin.resume();\n'
      + 'process.stdin.on("end", () => {\n'
      + `  fs.appendFileSync(${JSON.stringify(argvLog)}, process.argv.slice(2).join("\\n") + "\\n");\n`
      + '  console.log("a review body long enough to clear the empty-output guard.");\n'
      + '});\n',
    );
    fs.writeFileSync(
      path.join(bin, 'claude.cmd'),
      `@echo off\r\n"${process.execPath}" "${captureScript}" %*\r\n`,
    );
  }
  return { dir, bin, runDir, home, argvLog };
}

function readArgv(argvLog) {
  return fs.readFileSync(argvLog, 'utf-8').trim().split(/\r?\n/).filter(Boolean);
}

function runReviewLane(project, args) {
  return cp.spawnSync(
    process.execPath,
    [
      GSD_TOOLS, 'review-lane', ...args,
      '--run-dir', project.runDir, '--repo-root', project.dir, '--cwd', project.dir,
    ],
    {
      cwd: project.dir,
      encoding: 'utf8',
      timeout: LOOP_HOOK_POINT_CLI_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      input: 'src/foo.ts\n',
      env: {
        ...process.env,
        PATH: `${project.bin}${path.delimiter}${process.env.PATH}`,
        GSD_HOME: project.home,
      },
    },
  );
}

const DISPATCH_ARGS = [
  'dispatch-step', '--explicit', 'claude', '--cap-id', 'code-review', '--point', 'execute:post',
  '--depth', 'standard', '--base-sha', BASE_SHA,
];

describe('review-lane dispatch-step effort (#6989)', () => {
  test('the dispatch step spawns the configured effort argv, identical to invoke', () => {
    // 'low' is deliberately NOT the claude lane's declared default ('high'), so
    // "the config was honored" is distinguishable from "the lane default was
    // applied" — a regression that dropped the config would emit 'high' and
    // fail the level assertion below.
    const project = makeProject(JSON.stringify({ review: { effort: { claude: 'low' } } }));
    try {
      const dispatch = runReviewLane(project, DISPATCH_ARGS);
      assert.strictEqual(dispatch.status, 0, `dispatch-step failed: ${dispatch.stderr}`);
      const dispatchResult = JSON.parse(dispatch.stdout);
      assert.strictEqual(dispatchResult.dispatched, true, `dispatch did not run: ${dispatch.stdout}`);
      assert.strictEqual(dispatchResult.results[0].slug, 'claude');
      assert.strictEqual(dispatchResult.results[0].ok, true, `the claude lane must invoke cleanly: ${dispatch.stdout}`);
      const dispatchArgv = readArgv(project.argvLog);

      // The invoke route, same config, same shim: the route that was
      // already correct (it passes the lane descriptor to effortFor).
      fs.writeFileSync(project.argvLog, '');
      const invoke = runReviewLane(project, ['invoke', '--slug', 'claude', '--json']);
      assert.strictEqual(invoke.status, 0, `invoke failed: ${invoke.stderr}`);
      const invokeArgv = readArgv(project.argvLog);

      assert.ok(
        dispatchArgv.includes('--effort') && dispatchArgv.includes('low'),
        `the configured review effort did not reach the dispatch-step spawn: ${JSON.stringify(dispatchArgv)}`,
      );
      // The issue's parity requirement. On base this fails: the dispatch
      // step passed lane.slug, so its argv lacked the effort pair entirely
      // while invoke's carried it.
      assert.deepStrictEqual(dispatchArgv, invokeArgv);
    } finally {
      cleanup(project.dir);
    }
  });

  test('an inherit effort expands to nothing in the spawned argv', () => {
    // 'inherit' resolves to none (review-lane-invocation.cjs), so the
    // {{effort}} placeholder expands to zero elements. The lane-default path
    // (empty config -> the declared 'high') is pinned at the library level in
    // review-lane-invocation.test.cjs; this control pins the dispatch route's
    // no-argument expansion.
    const project = makeProject(JSON.stringify({ review: { effort: { claude: 'inherit' } } }));
    try {
      const dispatch = runReviewLane(project, DISPATCH_ARGS);
      assert.strictEqual(dispatch.status, 0, `dispatch-step failed: ${dispatch.stderr}`);
      const dispatchArgv = readArgv(project.argvLog);
      assert.ok(
        !dispatchArgv.includes('--effort'),
        `an inherit effort must not appear in the spawn: ${JSON.stringify(dispatchArgv)}`,
      );
      assert.ok(
        dispatchArgv.includes('-p'),
        `the lane template must still run: ${JSON.stringify(dispatchArgv)}`,
      );
    } finally {
      cleanup(project.dir);
    }
  });
});
