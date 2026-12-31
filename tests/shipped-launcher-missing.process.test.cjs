'use strict';

/**
 * #7875: a missing launcher never reads as a test result, a setting, a state or a
 * passed gate. A block stops before it reads a result. These tests run those blocks, as shipped, on
 * a PATH with no launcher, and on a PATH with `gsd_run` only.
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
const reference = (name) => `gsd-core/references/${name}`;
const step = (name) => workflow(`execute-phase/steps/${name}`);
const NAMED_GATE = 'GATE_RESULT=$(gsd_run check';
const PREDICATE_GATE = 'gsd_exec check predicate';
const GATE_STEPS = [
  step('pre-execute-gate-hooks.md'),
  step('verify-phase-goal.md'),
  step('wave-post-gate-hooks.md'),
  workflow('plan-phase/steps/plan-post-gates.md'),
  workflow('plan-phase/steps/plan-pre-dispatch.md'),
  workflow('ship.md'),
  workflow('verify-work.md'),
];

// [text, words that only the block holds]: each of these blocks calls gsd_run.
const BLOCKS = [
  [workflow('fast.md'), 'git add -A'],
  [workflow('quick/steps/worktree-pre-dispatch-commit.md'), 'QUICK_PLAN_PARENT=""'],
  [workflow('quick-batch/steps/worktree-dispatch.md'), '_QB_SHOULD_DEGRADE'],
  [workflow('sketch-wrap-up.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('spike-wrap-up.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('sketch.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('diagnose-issues.md'), 'USE_WORKTREES=$(gsd_run'],
  [workflow('diagnose-issues.md'), '_DIAG_SHOULD_DEGRADE=$(gsd_run'],
  [step('regression-gate-run.md'), 'workflow.test_command'],
  [step('tdd-gate-split-dispatch.md'), 'TDD_PLAN_TYPE=$(gsd_run'],
  [workflow('execute-phase/detail/elaboration.md'), 'CROSS_AI_ENABLED=$(gsd_run'],
  [workflow('execute-phase.md'), 'EXECUTOR_STALL_INTERVAL_MINUTES=$(gsd_run'],
  [workflow('execute-phase.md'), 'SKIP_HOOKS=$(gsd_run'],
  [workflow('execute-phase.md'), 'GL_ENABLED=$(gsd_run'],
  [workflow('execute-plan.md'), 'INLINE_THRESHOLD=$(gsd_run'],
  [workflow('execute-plan.md'), 'NODE_REPAIR=$(gsd_run'],
  [workflow('plan-phase.md'), 'MVP_MODE_CFG=$(gsd_run'],
  [workflow('plan-phase/detail/elaboration.md'), 'BOUNCE_SCRIPT=$(gsd_run'],
  [workflow('pr-branch.md'), 'PR_STRICT=$(gsd_run'],
  [workflow('pr-branch.md'), 'SUB_REPOS_JSON=$(gsd_run'],
  [workflow('ui-review.md'), 'INTERACTION_CAPTURE=$(gsd_run'],
  [workflow('execute-phase.md'), 'MVP_MODE=$(gsd_run'],
  [workflow('execute-phase.md'), 'AUTO_MODE=$(gsd_run'],
  [workflow('plan-phase.md'), 'MVP_MODE=$(gsd_run'],
  [workflow('plan-phase.md'), 'AUTO_CHAIN=$(gsd_run'],
  [workflow('plan-phase/steps/plan-pre-dispatch.md'), 'AUTO_CHAIN=$(gsd_run'],
  [workflow('discuss-phase/modes/chain.md'), 'AUTO_MODE=$(gsd_run'],
  [workflow('discuss-phase-assumptions.md'), 'AUTO_MODE=$(gsd_run'],
  [workflow('verify-work.md'), 'MVP_MODE=$(gsd_run'],
  [workflow('transition.md'), 'config-get --all'],
  [workflow('complete-milestone.md'), 'config-get --all'],
  [workflow('plan-review-convergence.md'), 'EFFECTIVE_AUTHORITY=$(gsd_run'],
  [workflow('plan-review-convergence.md'), 'RESULT=$(gsd_run'],
  [workflow('plan-review-convergence.md'), 'DRIFT=$(gsd_run'],
  [step('per-plan-executor-routing.md'), 'EXECUTOR_TYPE=$(gsd_run'],
  [workflow('plan-phase/steps/auto-advance-check.md'), 'workflow._auto_chain_active false'],
  [workflow('discuss-phase/modes/chain.md'), 'workflow._auto_chain_active false'],
  [workflow('graduation.md'), 'GRADUATION_ENABLED=$(gsd_run'],
  [workflow('scan.md'), 'init.map-codebase'],
  ['commands/gsd/discuss-phase.md', 'DISCUSS_MODE=$(gsd_run'],
  ['agents/gsd-debug-session-manager.md', 'debugger_model=$(gsd_run'],
  ['agents/gsd-debug-session-manager.compact.md', 'debugger_model=$(gsd_run'],
  [workflow('add-backlog.md'), 'PROJECT_CODE=$(gsd_run'],
  [workflow('ai-integration-phase.md'), 'AI_PHASE_ENABLED=$(gsd_run'],
  [workflow('audit-fix.md'), 'AUDIT_TEST_CMD=$(gsd_run'],
  [workflow('autonomous.md'), 'SKIP_DISCUSS=$(gsd_run'],
  [workflow('autonomous.md'), 'FLATTEN=$(gsd_run'],
  [workflow('code-review-fix.md'), 'CODE_REVIEW_ENABLED=$(gsd_run'],
  [workflow('code-review.md'), 'CODE_REVIEW_ENABLED=$(gsd_run'],
  [workflow('code-review/steps/reviewer-rules.md'), 'REVIEWER_POINT=$(gsd_run'],
  [workflow('manager.md'), 'FLATTEN=$(gsd_run'],
  [workflow('new-milestone.md'), 'OUTGOING_MILESTONE=$(gsd_run'],
  [workflow('new-milestone.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('next.md'), 'gsd_run query state.json'],
  [workflow('next.md'), 'CONVERGENCE_ENABLED=$(gsd_run'],
  [workflow('plan-phase.md'), 'CHUNKED_CFG=$(gsd_run'],
  [workflow('plan-phase.md'), 'DISCUSS_MODE=$(gsd_run'],
  [workflow('plan-phase.md'), 'GATE_CFG=$(gsd_run'],
  [workflow('plan-phase/steps/chunked-planning-mode.md'), 'CHUNKED_PARALLEL_CFG=$(gsd_run'],
  [workflow('plan-review-convergence.md'), 'CONVERGENCE_ENABLED=$(gsd_run'],
  [workflow('plan-review-convergence.md'), 'DEFAULT_REVIEWERS_JSON=$(gsd_run'],
  [workflow('progress.md'), 'DISCUSS_MODE=$(gsd_run'],
  [workflow('quick-batch.md'), 'USE_WORKTREES=$(gsd_run'],
  [workflow('quick-batch/steps/completion.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('quick.md'), 'USE_WORKTREES=$(gsd_run'],
  [workflow('quick.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('quick.md'), '_QUICK_SHOULD_DEGRADE=$(gsd_run'],
  [workflow('review.md'), 'REVIEW_HOOKS_JSON=$(gsd_run'],
  [workflow('review.md'), 'PARALLEL_LANES=$(gsd_run'],
  [workflow('secure-phase.md'), 'SECURITY_ASVS=$(gsd_run'],
  [workflow('ship.md'), 'WINDOWS_STATUS_JSON=$(gsd_run'],
  [workflow('ship.md'), 'CUSTOM_PR_SECTIONS=$(gsd_run'],
  [workflow('ship.md'), 'REVIEW_CMD=$(gsd_run'],
  [workflow('smart-entry.md'), 'smart-entry --json'],
  [workflow('spike.md'), 'COMMIT_DOCS=$(gsd_run'],
  [workflow('ui-phase.md'), 'UI_ENABLED=$(gsd_run'],
  [workflow('undo.md'), 'COMMITS=$(gsd_run query select-revert-commits'],
  [workflow('verify-work/steps/automated-ui-verification.md'), 'LIVE_DOM_UAT=$(gsd_run'],
  [step('verify-phase-goal.md'), 'VERIFIER_HOOKS_JSON=$(gsd_run'],
  [reference('checkpoints.md'), 'HUMAN_VERIFY_MODE=$(gsd_run'],
  [reference('compact-content-gate.md'), 'COMPACT_CONTENT=$(gsd_run'],
  [reference('execute-phase-between-wave-reset.md'), '_BETWEEN_DEGRADE=$(gsd_run'],
  [reference('execute-phase-wave-guard.md'), '_WAVE_DEGRADE=$(gsd_run'],
  [reference('offer-next.md'), 'AUTO_MODE=$(gsd_run'],
  [reference('verifier-phase-gates.md'), 'GATE_CFG=$(gsd_run'],
  ['agents/gsd-executor.md', 'AUTO_CHAIN=$(gsd_run'],
  ...GATE_STEPS.map((text) => [text, text.endsWith('verify-work.md') ? 'gsd_run check "${hook_check_query}"' : NAMED_GATE]),
];

// [text, words that only the block holds]: each of these blocks calls gsd_exec.
const EXEC_BLOCKS = [
  ...GATE_STEPS.map((text) => [text, PREDICATE_GATE]),
  [workflow('audit-fix.md'), 'AUDIT_TEST_CMD=$(gsd_run'],
  [step('regression-gate-run.md'), 'workflow.test_command'],
  [workflow('execute-phase/detail/elaboration.md'), '"$TASK_PROMPT" | gsd_exec'],
  [workflow('code-review/steps/structural-pre-pass.md'), 'FALLOW_SCOPE_ARGS=()'],
  [workflow('ship.md'), 'REVIEW_OUTPUT='],
  [reference('checkpoints.md'), 'run-with-timeout 30'],
  ['agents/gsd-verifier.md', 'bash "$probe"'],
];

/** A path as the shell on each OS reads it. */
const posix = (file) => file.replace(/\\/g, '/');

/** git by its full path, as bash finds it on the PATH of the test process. */
function gitOnPath() {
  const result = requireExited(
    runHook('-c', ['command -v git'], { interpreter: 'bash', timeoutMs: HOOK_FANOUT_TIMEOUT_MS }),
    'git lookup',
  );
  assert.equal(result.exitCode, 0, 'no git on the PATH of the test process');
  return result.stdout.trim();
}

const GIT = gitOnPath();

/** A repository with one commit and one change that no block may stage or commit. */
function sandbox(t) {
  const dir = createTempDir('gsd-7875-missing-');
  t.after(() => cleanup(dir));
  const project = path.join(dir, 'project');
  const home = path.join(dir, 'home');
  const tools = path.join(dir, 'tools');
  for (const folder of [project, home, tools, path.join(project, '.planning')]) fs.mkdirSync(folder);
  // A script for each tool keeps its folder off the PATH: that folder can hold an installed gsd_run.
  for (const [tool, file] of [['node', process.execPath], ['git', GIT]]) {
    fs.writeFileSync(path.join(tools, tool), `#!/bin/sh\nexec "${posix(file)}" "$@"\n`, { mode: 0o755 });
  }
  const git = (args) => gitOrThrow(args, { cwd: project });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  // A commit can start a detached `git maintenance`, whose lock file comes and goes between two snapshots.
  git(['config', 'maintenance.auto', 'false']);
  git(['config', 'gc.auto', '0']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
  fs.writeFileSync(path.join(project, '.planning', 'STATE.md'), 'state\n');
  fs.writeFileSync(path.join(project, 'change.txt'), 'change\n');
  return { project, home, tools, calls: path.join(dir, 'calls') };
}

/** A `gsd_run` that records each call and answers nothing. There is no `gsd_exec` beside it. */
function addRunLauncher(box) {
  const body = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${posix(box.calls)}'\n`;
  fs.writeFileSync(path.join(box.tools, 'gsd_run'), body, { mode: 0o755 });
}

/** Every file below `dir`, the repository's own included, with its content. */
function snapshot(dir, below = '') {
  return fs.readdirSync(path.join(dir, below), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(below, entry.name);
    return entry.isDirectory() ? [rel, ...snapshot(dir, rel)] : [`${rel}:${fs.readFileSync(path.join(dir, rel), 'base64')}`];
  }).sort();
}

function run(box, script) {
  // PATH is set inside the shell.
  const preamble = `PATH="$(cd '${posix(box.tools)}' && pwd):/usr/bin:/bin"\nGSD_WS=""\n`;
  const env = isolatedEnv({ home: box.home, base: {} });
  // A file, outside the project: a long block passes the argv limit of Windows.
  const file = path.join(path.dirname(box.tools), 'block.sh');
  fs.writeFileSync(file, preamble + script);
  return requireExited(
    runHook(posix(file), [], { interpreter: 'bash', cwd: box.project, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS }),
    'block',
  );
}

/**
 * The shipped blocks of `text` that call `launcher` and hold `words`. The line that takes the typed
 * arguments gets a phase number, so a block does not stop before its launcher call.
 */
function blocksOf(text, launcher, words) {
  const blocks = shellFences(fs.readFileSync(path.join(ROOT, text), 'utf8'))
    .filter((fence) => fence.body.includes(`${launcher} `) && fence.body.includes(words));
  assert.ok(blocks.length > 0, `${text} has no block with ${words}`);
  return blocks.map((fence) => fence.body.replace(/^\$ARGUMENTS$/m, '1'));
}

describe('#7875 a block stops before it reads the result of a missing launcher', () => {
  test('control: the sandbox has no launcher and has git', (t) => {
    const result = run(sandbox(t), 'command -v gsd_run && exit 3\ncommand -v gsd_exec && exit 4\ngit --version >/dev/null');
    assert.equal(result.exitCode, 0, result.stderr);
  });

  for (const [text, words] of BLOCKS) {
    test(`${text}: without gsd_run the block that holds ${words} fails, names gsd_run and writes nothing`, (t) => {
      for (const body of blocksOf(text, 'gsd_run', words)) {
        const box = sandbox(t);
        const before = snapshot(box.project);
        const result = run(box, body);
        assert.notEqual(result.exitCode, 0, result.stderr);
        assert.match(result.stderr, /gsd_run/);
        assert.deepEqual(snapshot(box.project), before);
      }
    });
  }

  test('the advisory disposition step reports a missing gsd_run, commits nothing and does not fail', (t) => {
    const bodies = blocksOf(step('code-review-disposition.md'), 'gsd_run', 'COMMIT_DOCS=$(gsd_run');
    for (const body of bodies) {
      const box = sandbox(t);
      const review = ['---', 'status: issues_found', 'findings:', '  critical: 1', '  total: 1', '---', '', '### CR-01: One finding', ''];
      fs.writeFileSync(path.join(box.project, '.planning', '01-REVIEW.md'), review.join('\n'));
      const repository = path.join(box.project, '.git');
      const before = snapshot(repository);
      const result = run(box, `PHASE_DIR=.planning\nPHASE_NUMBER=1\n${body}`);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stderr, /ERROR: gsd_run is not defined here: the record was not committed/);
      assert.equal(fs.existsSync(path.join(box.project, '.planning', '01-REVIEW-DISPOSITION.md')), true, 'the record is written');
      assert.deepEqual(snapshot(repository), before);
    }
  });

  for (const [text, words] of EXEC_BLOCKS) {
    test(`${text}: without gsd_exec the block that holds ${words} exits 1 before any call`, (t) => {
      for (const body of blocksOf(text, 'gsd_exec', words)) {
        const box = sandbox(t);
        addRunLauncher(box);
        const before = snapshot(box.project);
        const result = run(box, body);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.equal(fs.existsSync(box.calls), false, 'the block ran no gsd_run call');
        assert.deepEqual(snapshot(box.project), before);
      }
    });
  }
});
