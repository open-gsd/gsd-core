'use strict';

/**
 * #7875: the resolver that each block held ended the block with exit 1 when it
 * found no tools. A block that takes a default for a failed call, and then
 * commits, writes, deletes or dispatches, must still stop without `gsd_run`.
 * These tests run those blocks, as shipped, on a PATH with no launcher.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');

const ROOT = path.resolve(__dirname, '..');
const workflow = (name) => `gsd-core/workflows/${name}`;

// [text, words that only the block holds]
const BLOCKS = [
  [workflow('fast.md'), 'git add -A'],
  [workflow('quick/steps/worktree-pre-dispatch-commit.md'), 'QUICK_PLAN_PARENT=""'],
  [workflow('quick-batch/steps/worktree-dispatch.md'), '_QB_SHOULD_DEGRADE'],
  [workflow('sketch-wrap-up.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('spike-wrap-up.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('sketch.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('diagnose-issues.md'), 'USE_WORKTREES=$(gsd_run'],
  [workflow('execute-phase/steps/code-review-disposition.md'), 'record code review disposition'],
  [workflow('execute-phase/steps/regression-gate-run.md'), 'workflow.test_command'],
  [workflow('execute-phase/steps/tdd-gate-split-dispatch.md'), 'TDD_PLAN_TYPE=$(gsd_run'],
  [workflow('execute-phase/detail/elaboration.md'), 'CROSS_AI_ENABLED=$(gsd_run'],
  [workflow('execute-phase/steps/per-plan-executor-routing.md'), 'EXECUTOR_TYPE=$(gsd_run'],
  [workflow('plan-phase/steps/chunked-planning-mode.md'), 'CHUNKED_PARALLEL_CFG=$(gsd_run'],
  [workflow('plan-phase/steps/stall-detection-helpers.md'), 'PLANNER_STALL_DETECTION_ENABLED=$(gsd_run'],
  [workflow('plan-phase/steps/auto-advance-check.md'), 'workflow._auto_chain_active false'],
  [workflow('discuss-phase/modes/chain.md'), 'workflow._auto_chain_active false'],
  [workflow('graduation.md'), 'GRADUATION_ENABLED=$(gsd_run'],
  [workflow('scan.md'), 'init.map-codebase'],
  ['commands/gsd/discuss-phase.md', 'DISCUSS_MODE=$(gsd_run'],
  ['agents/gsd-debug-session-manager.md', 'debugger_model=$(gsd_run'],
  ['agents/gsd-debug-session-manager.compact.md', 'debugger_model=$(gsd_run'],
];

/** A path as the shell on each OS reads it. */
const posix = (file) => file.replace(/\\/g, '/');

/** A repository with one commit and one change that no block may stage or commit. */
function sandbox(t) {
  const dir = createTempDir('gsd-7875-missing-');
  t.after(() => cleanup(dir));
  const project = path.join(dir, 'project');
  const home = path.join(dir, 'home');
  const tools = path.join(dir, 'tools');
  for (const folder of [project, home, tools, path.join(project, '.planning')]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(tools, 'node'), `#!/bin/sh\nexec "${posix(process.execPath)}" "$@"\n`, { mode: 0o755 });
  const git = (args) => gitOrThrow(args, { cwd: project });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
  fs.writeFileSync(path.join(project, '.planning', 'STATE.md'), 'state\n');
  fs.writeFileSync(path.join(project, 'change.txt'), 'change\n');
  return { project, home, tools };
}

/** Every file below `dir`, the repository's own included, with its content. */
function snapshot(dir, below = '') {
  return fs.readdirSync(path.join(dir, below), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(below, entry.name);
    return entry.isDirectory() ? [rel, ...snapshot(dir, rel)] : [`${rel}:${fs.readFileSync(path.join(dir, rel), 'base64')}`];
  }).sort();
}

function run(box, script) {
  // PATH is set inside the shell; /mingw64/bin holds git in Git Bash.
  const preamble = `PATH="$(cd '${posix(box.tools)}' && pwd):/usr/bin:/bin:/mingw64/bin"\nGSD_WS=""\n`;
  const env = isolatedEnv({ home: box.home, base: {} });
  return requireExited(
    runHook('-c', [preamble + script], { interpreter: 'bash', cwd: box.project, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS }),
    'block',
  );
}

describe('#7875 a block that acts on a setting stops without gsd_run', () => {
  test('control: the sandbox has no launcher and has git', (t) => {
    const result = run(sandbox(t), 'command -v gsd_run && exit 3\ngit --version >/dev/null');
    assert.equal(result.exitCode, 0, result.stderr);
  });

  for (const [text, words] of BLOCKS) {
    test(`${text}: the block that holds ${words} exits non-zero and writes nothing`, (t) => {
      const blocks = shellFences(fs.readFileSync(path.join(ROOT, text), 'utf8'))
        .filter((fence) => fence.body.includes('gsd_run') && fence.body.includes(words));
      assert.ok(blocks.length > 0, `${text} has no block with ${words}`);
      for (const { body } of blocks) {
        const box = sandbox(t);
        const before = snapshot(box.project);
        const result = run(box, body);
        assert.notEqual(result.exitCode, 0, result.stdout);
        assert.ok(result.stderr.includes('gsd_run is not defined here'), result.stderr);
        assert.deepEqual(snapshot(box.project), before);
      }
    });
  }
});
