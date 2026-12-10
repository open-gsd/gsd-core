'use strict';

/**
 * gsd-validate-commit-argv-conversion.test.cjs — regression coverage for #6818:
 * under Windows Git Bash (MSYS2) every argument that looks like a POSIX path is
 * rewritten to a Windows path when a native executable such as `node.exe` is
 * started, so a command line handed to the classifier as an argument arrived as
 * `D:/Program Files/Git/usr/bin/git commit -m "WIP"`; the tokenizer split it at the
 * space, `isGitSubcommand` said "not a commit", and the validator let a
 * non-conforming commit through. The hook now delivers the command on stdin, which
 * MSYS never converts.
 *
 * The conversion is modelled by a `node` shim on PATH that applies the same rewrite
 * to every argument except the script that follows `-e`, then runs the real node,
 * so the test reproduces the defect on any host.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, TEST_ENV_BASE } = require('./helpers.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-validate-commit.sh');

const cleanupPaths = [];
let project;
let msysShimDir;

before(() => {
  project = createTempDir('gsd-validate-commit-msys-project-');
  cleanupPaths.push(project);
  fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ hooks: { community: true } }));

  msysShimDir = createTempDir('gsd-validate-commit-msys-shim-');
  cleanupPaths.push(msysShimDir);
  const shimPath = path.join(msysShimDir, 'node');
  fs.writeFileSync(
    shimPath,
    [
      '#!/usr/bin/env bash',
      `REAL_NODE=${JSON.stringify(process.execPath)}`,
      'ROOT="D:/Program Files/Git"',
      'args=()',
      'script_next=0',
      'for a in "$@"; do',
      '  if [ "$script_next" = 1 ]; then args+=("$a"); script_next=0; continue; fi',
      '  case "$a" in',
      '    -e|--eval|-p|--print) args+=("$a"); script_next=1 ;;',
      '    /*) args+=("$ROOT$a") ;;',
      '    [A-Za-z_]*=/*) args+=("${a%%=*}=$ROOT${a#*=}") ;;',
      '    *) args+=("$a") ;;',
      '  esac',
      'done',
      'exec "$REAL_NODE" "${args[@]}"',
      '',
    ].join('\n'),
  );
  fs.chmodSync(shimPath, 0o755);
});

after(() => {
  for (const p of cleanupPaths) cleanup(p);
});

function run(command, { converted = true } = {}) {
  const env = { ...process.env, ...TEST_ENV_BASE };
  if (converted) env.PATH = `${msysShimDir}:${process.env.PATH}`;
  return runHook(HOOK_PATH, [], {
    interpreter: 'bash',
    cwd: project,
    env,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
  });
}

function assertBlocks(command, label) {
  const r = run(command);
  assert.equal(r.outcome, OUTCOME.EXITED, `${label}: stderr=${r.stderr}`);
  assert.equal(r.exitCode, 2, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).code, 'CONVENTIONAL_COMMITS_VIOLATION', label);
}

function assertAllows(command, label) {
  const r = run(command);
  assert.equal(r.outcome, OUTCOME.EXITED, `${label}: stderr=${r.stderr}`);
  assert.equal(r.exitCode, 0, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
  assert.equal(r.stdout.trim(), '', label);
}

describe('regressions: #6818 — a path-valued git or env-prefix survives argument path conversion', () => {
  test('the shim models the conversion: an argument that starts with a path is rewritten', () => {
    const r = runHook(
      path.join(msysShimDir, 'node'),
      ['-e', 'process.stdout.write(process.argv[1])', '/usr/bin/git commit'],
      { interpreter: 'bash', env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: HOOK_FANOUT_TIMEOUT_MS },
    );
    assert.equal(r.stdout, 'D:/Program Files/Git/usr/bin/git commit');
  });

  const blocked = [
    ['an absolute git path', '/usr/bin/git commit -m "WIP"'],
    ['an env prefix whose value is a path', 'GIT_EDITOR=/usr/bin/true git commit -m "WIP"'],
    ['two env prefixes, the first a path', 'GIT_EDITOR=/usr/bin/true GIT_AUTHOR_NAME=x git commit -m "WIP"'],
    ['an absolute git path with -C', '/usr/bin/git -C /tmp/x commit -m "WIP"'],
    ['a heredoc message with newlines and quotes', '/usr/bin/git commit -m "$(cat <<\'EOF\'\nWIP\nEOF\n)"'],
    // 70000 characters: more than a 64 KiB pipe buffer, so the stdin write must complete before the verdict.
    ['a command larger than the pipe buffer', `/usr/bin/git commit -m "WIP" && echo ${'x'.repeat(70000)}`],
  ];
  for (const [label, cmd] of blocked) {
    test(`blocks a non-conforming commit: ${label}`, () => {
      assertBlocks(cmd, label);
    });
  }

  const controls = [
    ['a bare git commit', 'git commit -m "WIP"', 'block'],
    ['-C with a path after git', 'git -C /tmp/x commit -m "WIP"', 'block'],
    ['an absolute git path with a conforming message', '/usr/bin/git commit -m "fix: ok"', 'allow'],
    ['an absolute git path that is not a commit', '/usr/bin/git status', 'allow'],
    ['a command that is not git', '/usr/bin/echo hi', 'allow'],
  ];
  for (const [label, cmd, verdict] of controls) {
    test(`keeps the verdict: ${label}`, () => {
      if (verdict === 'block') assertBlocks(cmd, label);
      else assertAllows(cmd, label);
    });
  }

  test('without the conversion the same commands get the same verdicts', () => {
    for (const cmd of ['/usr/bin/git commit -m "WIP"', 'GIT_EDITOR=/usr/bin/true git commit -m "WIP"']) {
      const r = run(cmd, { converted: false });
      assert.equal(r.exitCode, 2, `${cmd}: stderr=${r.stderr}`);
    }
  });
});
