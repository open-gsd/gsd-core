'use strict';

/**
 * #7875: a missing launcher never reads as a test result, a setting, a state or a
 * passed gate. A block stops before it reads a result. These tests run those blocks, as shipped, on
 * a PATH with no launcher, and on a PATH with `gsd_run` only.
 *
 * #7876: a failed GSD call stops its block with the status of the call, and its
 * message stays visible. These tests also run the blocks with a launcher that
 * fails, and with the launcher of this checkout.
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
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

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
  ['agents/gsd-debug-session-manager.md', 'resolve-model gsd-debugger'],
  ['agents/gsd-debug-session-manager.compact.md', 'resolve-model gsd-debugger'],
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
        // A block with a condition around its call reaches the call only with the setup of #7876 below.
        const result = run(box, (SETUP.get(words) || '') + filled(body));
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

// ─── #7876 a failed call ────────────────────────────────────────────────────

/** A launcher that writes its error and exits 7. */
const FAIL = "echo 'Error: no answer' >&2; exit 7";

/** `gsd_run` and `gsd_exec` that record each call, then run `answer` (shell text that reads `$*`). */
function addLaunchers(box, answer) {
  const body = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${posix(box.calls)}'\n${answer}\n`;
  for (const name of ['gsd_run', 'gsd_exec']) fs.writeFileSync(path.join(box.tools, name), body, { mode: 0o755 });
}

/** `gsd_run` of this checkout, through the Node.js program of the test process. */
function addRealLauncher(box) {
  const tools = posix(path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs'));
  const body = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${posix(box.calls)}'\nexec "${posix(process.execPath)}" "${tools}" "$@"\n`;
  fs.writeFileSync(path.join(box.tools, 'gsd_run'), body, { mode: 0o755 });
}

const callsOf = (box) => (fs.existsSync(box.calls) ? splitLines(fs.readFileSync(box.calls, 'utf8')).filter(Boolean) : []);

/** A last line that shows that the block went on. */
const END = '\nprintf "REACHED_END\\n"';
const wentOn = (result) => result.stdout.includes('REACHED_END');

/** What a block needs from the text around it to reach its launcher call. */
const SETUP = new Map([
  ['_BETWEEN_DEGRADE=$(gsd_run', 'ISOLATION=harness-worktree\nUSE_WORKTREES=true\n'],
  ['_WAVE_DEGRADE=$(gsd_run', 'ISOLATION=harness-worktree\nUSE_WORKTREES=true\n'],
  ['CONVERGENCE_ENABLED=$(gsd_run', 'PLAN_STRATEGY=converge\n'],
  ['_QUICK_SHOULD_DEGRADE=$(gsd_run', 'ISOLATION=harness-worktree\nUSE_WORKTREES=true\n'],
]);

/** Blocks whose first call is advice: a failure warns and the block goes on. Their tests are below. */
const GOES_ON = new Set([
  'REVIEWER_POINT=$(gsd_run',
  'REVIEW_HOOKS_JSON=$(gsd_run',
  'WINDOWS_STATUS_JSON=$(gsd_run',
  'CHUNKED_PARALLEL_CFG=$(gsd_run',
]);
const filled = (body) => body.replace(/<verdict>/g, 'verified').replace(/\$\{hook\.check\.query\}/g, 'q');

/** The one block of `text` that holds `words`, with `setup` before it. */
function oneBlock(text, words, setup = '') {
  const [body] = blocksOf(text, 'gsd_run', words);
  return setup + filled(body);
}

describe('#7876 a failed call stops its block with the status of the call', () => {
  for (const [text, words] of BLOCKS) {
    // The gate steps read the status into CHECK_EXIT; their tests are below.
    if (words === NAMED_GATE || words.includes('hook_check_query') || GOES_ON.has(words)) continue;
    test(`${text}: a gsd_run that exits 7 stops the block that holds ${words} with status 7 and writes nothing`, (t) => {
      for (const body of blocksOf(text, 'gsd_run', words)) {
        const box = sandbox(t);
        addLaunchers(box, FAIL);
        const before = snapshot(box.project);
        const result = run(box, (SETUP.get(words) || '') + filled(body));
        assert.ok(callsOf(box).length > 0, `the launcher was not reached: ${result.stderr}`);
        assert.equal(result.exitCode, 7, result.stderr);
        assert.match(result.stderr, /Error: no answer/);
        // A block that reads a handed-over list makes the empty handoff folder first. A file in it still counts.
        const handoff = path.join('.git', 'gsd-handoff');
        assert.deepEqual(snapshot(box.project).filter((entry) => entry !== handoff), before);
      }
    });
  }

  for (const [text, words] of [
    [workflow('graduation.md'), 'GRADUATION_ENABLED=$(gsd_run'],
    [workflow('execute-plan.md'), 'INLINE_THRESHOLD=$(gsd_run'],
    [workflow('secure-phase.md'), 'SECURITY_ASVS=$(gsd_run'],
    [workflow('ui-review.md'), 'INTERACTION_CAPTURE=$(gsd_run'],
    [workflow('audit-fix.md'), 'AUDIT_TEST_CMD=$(gsd_run'],
    [workflow('pr-branch.md'), 'PR_STRICT=$(gsd_run'],
    [workflow('sketch.md'), 'COMMIT_DOCS=$(gsd_run'],
    [workflow('diagnose-issues.md'), 'USE_WORKTREES=$(gsd_run'],
  ]) {
    test(`${text}: when the second call exits 7 the block that holds ${words} stops with status 7`, (t) => {
      const box = sandbox(t);
      addLaunchers(box, `[ "$(wc -l < '${posix(box.calls)}')" -lt 2 ] && exit 0\n${FAIL}`);
      const result = run(box, oneBlock(text, words) + END);
      assert.equal(callsOf(box).length, 2, result.stderr);
      assert.equal(result.exitCode, 7, result.stderr);
      assert.match(result.stderr, /Error: no answer/);
      assert.equal(wentOn(result), false);
    });
  }

  test('quick.md isolation record: a failed record call stops its block with status 7', (t) => {
    const box = sandbox(t);
    addLaunchers(box, `case "$*" in *dispatch-isolation*) ${FAIL} ;; esac`);
    const words = '_QUICK_SHOULD_DEGRADE=$(gsd_run';
    const result = run(box, oneBlock(workflow('quick.md'), words, SETUP.get(words)) + END);
    assert.ok(callsOf(box).some((call) => call.includes('dispatch-isolation')), result.stderr);
    assert.equal(result.exitCode, 7, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.equal(wentOn(result), false);
  });

  for (const text of GATE_STEPS) {
    const words = text.endsWith('verify-work.md') ? 'hook_check_query}"' : NAMED_GATE;
    test(`${text}: a failed gate check keeps its status in CHECK_EXIT and its message visible`, (t) => {
      const box = sandbox(t);
      addLaunchers(box, FAIL);
      const [body] = blocksOf(text, 'gsd_run', words);
      const result = run(box, `${filled(body)}\nprintf 'EXIT=%s\\n' "$CHECK_EXIT"`);
      assert.ok(callsOf(box).length > 0, result.stderr);
      assert.match(result.stdout, /^EXIT=7$/m);
      assert.match(result.stderr, /Error: no answer/);
    });
  }

  test('a function in $( ) whose call fails stops the outer block: the executor state sections', (t) => {
    const box = sandbox(t);
    addLaunchers(box, `case "$*" in *state.load*) echo state_exists=true ;; *) ${FAIL} ;; esac`);
    const result = run(box, oneBlock(reference('executor-state-sections.md'), '_state_section'));
    assert.ok(callsOf(box).some((call) => call.includes('state.get')), result.stderr);
    assert.equal(result.exitCode, 7, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.doesNotMatch(result.stdout, /STATE_STATUS=/);
  });

  test('a missing verb runs the tools once', (t) => {
    const box = sandbox(t);
    const runs = path.join(path.dirname(box.tools), 'runs');
    const node = `#!/bin/sh\nprintf 'run\\n' >> '${posix(runs)}'\nexec "${posix(process.execPath)}" "$@"\n`;
    fs.writeFileSync(path.join(box.tools, 'node'), node, { mode: 0o755 });
    // The launcher is a child of the shell and finds `node` on its PATH: without the export, a shell that
    // got no PATH gives its child the system default, and the counting `node` is not used.
    const result = run(box, `export PATH\n'${posix(path.join(ROOT, 'gsd-core', 'bin', 'gsd_run'))}' query worktree.zz-no-such`);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stderr, /Unknown worktree subcommand/);
    assert.equal(fs.readFileSync(runs, 'utf8'), 'run\n');
  });
});

const UNKNOWN_VERB = "echo 'Error: Unknown worktree subcommand' >&2; exit 1";
const ISOLATED = "echo '{\"isolation\":\"harness-worktree\"}'";

describe('#7876 clean-up calls', () => {
  for (const [text, words, setup] of [
    [step('executor-isolation-dispatch.md'), 'worktree.reap-orphans', 'USE_WORKTREES=true\n'],
    [workflow('quick-batch.md'), 'worktree.reap-orphans', 'USE_WORKTREES=true\n'],
    [workflow('quick.md'), 'worktree.reap-orphans', 'USE_WORKTREES=true\n'],
  ]) {
    const answer = (reap) => `case "$*" in *reap-orphans*) ${reap} ;; *dispatch-isolation*--json*) ${ISOLATED} ;; esac`;

    test(`${text}: a missing reap-orphans verb shows its message and stops the block`, (t) => {
      const box = sandbox(t);
      addLaunchers(box, answer(UNKNOWN_VERB));
      const result = run(box, oneBlock(text, words, setup) + END);
      assert.match(callsOf(box).at(-1) || '', /reap-orphans/, `no call after the reap: ${callsOf(box).join(' | ')}`);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.match(result.stderr, /Unknown worktree subcommand/);
      assert.equal(wentOn(result), false);
    });

    test(`${text}: a reap-orphans warning at status 0 stays visible and the block goes on`, (t) => {
      const box = sandbox(t);
      addLaunchers(box, answer("echo 'warning: one worktree was not removed' >&2"));
      const result = run(box, oneBlock(text, words, setup) + END);
      assert.ok(callsOf(box).some((call) => call.includes('reap-orphans')), result.stderr);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stderr, /warning: one worktree was not removed/);
      assert.equal(wentOn(result), true);
    });
  }

  test('lane-evidence-clear fails on a path that ends in exit 1: both messages show and the status is 1', (t) => {
    const box = sandbox(t);
    addLaunchers(box, FAIL);
    fs.symlinkSync('nowhere', path.join(box.project, '.planning', '01-REVIEW.md'));
    const result = run(box, oneBlock(workflow('code-review-fix.md'), '[ ! -L "$_f" ]', 'PHASE_DIR=.planning\nPADDED_PHASE=01\n'));
    assert.ok(callsOf(box).some((call) => call.includes('lane-evidence-clear')), result.stderr);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stdout, /is a link/);
    assert.match(result.stderr, /Error: no answer/);
  });

  test('lane-evidence-clear fails on the normal path: the message shows and the block stops', (t) => {
    const blocks = blocksOf(workflow('code-review-fix.md'), 'gsd_run', 'lane-evidence-clear')
      .filter((body) => /^gsd_run lane-evidence-clear [^\n]*\n?$/.test(body));
    assert.ok(blocks.length > 0, 'code-review-fix.md has no block that only clears the lane evidence');
    for (const body of blocks) {
      const box = sandbox(t);
      addLaunchers(box, FAIL);
      // The call is the last command of its block or has `|| exit`: each form gives the status of the call.
      const result = run(box, `REVIEW_PATH=.planning/01-REVIEW.md\n${body}`);
      assert.equal(callsOf(box).length, 1, result.stderr);
      assert.equal(result.exitCode, 7, result.stderr);
      assert.match(result.stderr, /Error: no answer/);
    }
  });
});

describe('#7876 a status that is an answer, and an answer that is empty', () => {
  const evaluation = (t, status) => {
    const box = sandbox(t);
    const json = '{"status":"unresolvable","reason":"why","source":"s","rangeBase":"","files":[]}';
    addLaunchers(box, `echo '${json}'; echo 'note from the verb' >&2; exit ${status}`);
    const setup = 'PADDED_PHASE=01\nFILES_OVERRIDE=""\nREVIEW_FILES=()\n';
    const block = oneBlock(workflow('code-review.md'), 'SCOPE_JSON=$(gsd_run', setup);
    const result = run(box, `${block}\nprintf 'REASON=%s\\n' "$SCOPE_REASON"`);
    assert.ok(callsOf(box).some((call) => call.includes('check evaluation-scope')), result.stderr);
    return result;
  };
  for (const status of [0, 69]) {
    test(`check evaluation-scope at status ${status}: the block reads the JSON and goes on`, (t) => {
      const result = evaluation(t, status);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /^REASON=why$/m);
    });
  }
  for (const status of [1, 127]) {
    test(`check evaluation-scope at status ${status}: the block stops with that status`, (t) => {
      const result = evaluation(t, status);
      assert.equal(result.exitCode, status, result.stderr);
      assert.match(result.stderr, /note from the verb/);
      assert.doesNotMatch(result.stdout, /REASON=/);
    });
  }

  const teams = (t, value, launcher) => {
    const box = sandbox(t);
    launcher(box);
    const block = oneBlock(workflow('plan-phase/steps/agent-teams-check.md'), 'teams-status');
    const result = run(box, `export CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=${value}\n${block}${END}`);
    assert.ok(callsOf(box).length > 0, result.stderr);
    return result;
  };
  test('agent teams on: the warning shows and the block goes on', (t) => {
    const result = teams(t, 1, addRealLauncher);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stderr, /AGENT_TEAMS detected/);
    assert.equal(wentOn(result), true);
  });
  test('agent teams off: no warning and the block goes on', (t) => {
    const result = teams(t, 0, addRealLauncher);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /AGENT_TEAMS detected/);
    assert.equal(wentOn(result), true);
  });
  test('agent teams, failed call: the message shows and the block stops with its status', (t) => {
    const result = teams(t, 0, (box) => addLaunchers(box, FAIL));
    assert.equal(result.exitCode, 7, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.equal(wentOn(result), false);
  });

  const roadmap = (box) => fs.writeFileSync(path.join(box.project, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: auth\n**Goal:** sign-in\n');
  const gate = 'capabilities/schema-gate/fragments/plan-pre.md';
  for (const [name, phase, prepare, found] of [
    ['a phase that the roadmap has', 1, roadmap, true],
    ['a phase that the roadmap does not have', 9, roadmap, false],
    ['no ROADMAP.md', 1, () => {}, false],
  ]) {
    test(`schema gate, ${name}: status 0 and ${found ? 'the section' : 'no section'}`, (t) => {
      const box = sandbox(t);
      addRealLauncher(box);
      prepare(box);
      const result = run(box, `${oneBlock(gate, 'PHASE_SECTION=', `PHASE=${phase}\n`)}\nprintf '%s\\n' "$PHASE_SECTION"`);
      assert.ok(callsOf(box).length > 0, result.stderr);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout.includes('sign-in'), found, result.stdout);
    });
  }
  test('schema gate, failed call: the message shows and the block stops with its status', (t) => {
    const box = sandbox(t);
    addLaunchers(box, FAIL);
    const result = run(box, oneBlock(gate, 'PHASE_SECTION=', 'PHASE=1\n') + END);
    assert.ok(callsOf(box).length > 0, result.stderr);
    assert.equal(result.exitCode, 7, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.equal(wentOn(result), false);
  });

  const planning = (t, name) => {
    const box = sandbox(t);
    // As the CLI: without --pick the phase comes as JSON, with --pick phase_name as the name.
    addLaunchers(box, `case "$*" in *phase_name*) ${name} ;; *roadmap.get-phase*) echo '{"phase_name":"auth"}' ;; *plan_count*) echo 1 ;; esac`);
    const [body] = blocksOf(workflow('plan-phase/steps/record-planning.md'), 'gsd_run', 'state.planned-phase');
    const result = run(box, body.replace('{phase_number}', '1'));
    return { result, calls: callsOf(box) };
  };
  test('planning record: the phase name reaches state.planned-phase', (t) => {
    const { result, calls } = planning(t, 'echo auth');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(calls.at(-1), /state\.planned-phase .*--name auth/);
  });
  test('planning record, failed name lookup: the block stops and records nothing', (t) => {
    const { result, calls } = planning(t, FAIL);
    assert.ok(calls.length > 0, result.stderr);
    assert.equal(result.exitCode, 7, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.equal(calls.some((call) => call.includes('state.planned-phase')), false, calls.join(' | '));
  });

  const milestone = (t, prepare) => {
    const box = sandbox(t);
    addRealLauncher(box);
    prepare(path.join(box.project, '.planning', 'STATE.md'));
    const result = run(box, oneBlock(workflow('new-milestone.md'), 'OUTGOING_MILESTONE=$(gsd_run'));
    assert.ok(callsOf(box).length > 0, result.stderr);
    return { result, calls: callsOf(box) };
  };
  test('new milestone, STATE.md with a milestone: the block names the outgoing version', (t) => {
    const { result } = milestone(t, (state) => fs.writeFileSync(state, '---\nmilestone: v1.2\n---\n# State\n'));
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /step 6\): v1\.2$/m);
  });
  test('new milestone, no STATE.md: the outgoing version is unknown and the status is 0', (t) => {
    const { result } = milestone(t, (state) => fs.unlinkSync(state));
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /step 6\): <unknown>$/m);
  });
  test('new milestone, unreadable STATE.md: the message shows and the milestone is not switched', (t) => {
    // A stub fails the read: a test run as root reads a file of any mode.
    const box = sandbox(t);
    addLaunchers(box, `case "$*" in *planning.inspect*) echo .planning ;; *state.get*) ${FAIL} ;; esac`);
    const result = run(box, oneBlock(workflow('new-milestone.md'), 'OUTGOING_MILESTONE=$(gsd_run'));
    const calls = callsOf(box);
    assert.ok(calls.some((call) => call.includes('state.get')), result.stderr);
    assert.equal(result.exitCode, 7, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.equal(calls.some((call) => call.includes('milestone-switch')), false, calls.join(' | '));
  });

  for (const [verb, words] of [['scan-sessions', 'SCAN_RESULT=$(gsd_run'], ['profile-sample', 'SAMPLE_RESULT=$(gsd_run']]) {
    test(`${verb} with no sessions: its message is visible`, (t) => {
      const box = sandbox(t);
      addRealLauncher(box);
      const result = run(box, oneBlock(workflow('profile-user.md'), words));
      assert.ok(callsOf(box).some((call) => call.includes(verb)), result.stderr);
      assert.match(result.stderr, /No Claude Code sessions found/);
    });
  }
});

describe('#7876 a best-effort call shows its error and the block goes on', () => {
  const failsOn = (verb, rest = '') => `case "$*" in *'${verb}'*) ${FAIL} ;; ${rest} esac`;
  const goesOn = (t, { text, words, setup = '', verb, rest = '', prepare = () => {} }) => {
    /** The block's own lines and its result, with `answer` as the launcher. */
    const attempt = (answer) => {
      const box = sandbox(t);
      prepare(box);
      addLaunchers(box, answer);
      const result = run(box, oneBlock(text, words, setup) + END);
      assert.ok(callsOf(box).some((call) => call.includes(verb)), `${verb} was not reached: ${result.stderr}`);
      const lines = `${result.stdout}\n${result.stderr}`.split('\n').filter((line) => line && line !== 'Error: no answer');
      return { result, lines };
    };
    const healthy = attempt(`case "$*" in ${rest} *) : ;; esac`);
    const { result, lines } = attempt(failsOn(verb, rest));
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stderr, /Error: no answer/);
    assert.equal(wentOn(result), true);
    // A line that the healthy run does not print says that the work goes on.
    assert.notDeepEqual(lines.filter((line) => !healthy.lines.includes(line)), [], 'no line says that the work goes on');
  };
  const quickTasks = {
    text: workflow('fast.md'),
    words: 'quick-tasks-append',
    setup: 'TASK=x\n',
    rest: '*planning_root*) echo .planning ;;',
    prepare: (box) => fs.writeFileSync(path.join(box.project, '.planning', 'STATE.md'), '## Quick Tasks Completed\n'),
  };
  for (const [name, options] of [
    ['fast.md quick-tasks-migrate', { ...quickTasks, verb: 'quick-tasks-migrate' }],
    ['fast.md quick-tasks-append', { ...quickTasks, verb: 'quick-tasks-append' }],
    ['execute-phase.md learnings copy', { text: workflow('execute-phase.md'), words: 'learnings.copy', verb: 'learnings.copy' }],
    ['code review disposition commit', {
      text: step('code-review-disposition.md'),
      words: 'record code review disposition" ${GSD_WS',
      setup: 'PHASE_DIR=.planning\nPHASE_NUMBER=1\n',
      prepare: (box) => fs.writeFileSync(path.join(box.project, '.planning', '01-REVIEW.md'),
        ['---', 'status: issues_found', 'findings:', '  critical: 1', '  total: 1', '---', '', '### CR-01: One finding', ''].join('\n')),
      verb: 'query commit ',
      rest: '*commit_docs*) echo true ;;',
    }],
    ['codebase drift gate', { text: step('codebase-drift-gate.md'), words: 'verify codebase-drift', verb: 'codebase-drift' }],
    ['plan-phase context drift', { text: workflow('plan-phase.md'), words: 'verify context-drift', setup: 'PHASE=1\n', verb: 'context-drift' }],
    ['plan-phase codebase drift', { text: workflow('plan-phase.md'), words: 'verify codebase-drift', verb: 'codebase-drift' }],
    ['reviewer rules, review point', { text: workflow('code-review/steps/reviewer-rules.md'), words: 'REVIEWER_POINT=$(gsd_run', verb: 'code_review_point' }],
    ['reviewer rules, render', { text: workflow('code-review/steps/reviewer-rules.md'), words: 'REVIEWER_POINT=$(gsd_run', verb: 'render-hooks' }],
    ['review.md capability rules', { text: workflow('review.md'), words: 'REVIEW_HOOKS_JSON=$(gsd_run', verb: 'render-hooks' }],
    ['chunked planning config', { text: workflow('plan-phase/steps/chunked-planning-mode.md'), words: 'CHUNKED_PARALLEL_CFG=$(gsd_run', verb: 'planning.chunked_parallel' }],
    ['chunked planning capacity', { text: workflow('plan-phase/steps/chunked-planning-mode.md'), words: 'CHUNKED_PARALLEL_CFG=$(gsd_run', verb: 'dispatch-capacity' }],
  ]) {
    test(`${name} fails: its error shows, a line says that the work goes on, and the next step runs`, (t) => goesOn(t, options));
  }
});

describe('#7876 a handler that names the failure', () => {
  for (const [name, text, words, variable, expected] of [
    ['execute-plan.md completion state', workflow('execute-plan.md'), 'PHASE_STATE=$(gsd_run', 'PHASE_STATE', 'unknown'],
    ['autonomous.md verification status', workflow('autonomous.md'), 'VERIFY_ERROR=1', 'VERIFY_ERROR', '1'],
    // The ship gate is strict equality to 0, so "?" blocks the ship.
    ['ship.md broken-windows count', workflow('ship.md'), 'WINDOWS_STATUS_JSON=$(gsd_run', 'WINDOWS_OPEN_COUNT', '?'],
  ]) {
    test(`${name}: a failed call gives ${variable}=${expected}, not a normal answer`, (t) => {
      const box = sandbox(t);
      addLaunchers(box, FAIL);
      const result = run(box, `${oneBlock(text, words)}\nprintf 'VALUE=%s\\n' "$${variable}"`);
      assert.ok(callsOf(box).length > 0, result.stderr);
      assert.match(result.stderr, /Error: no answer/);
      assert.equal(result.stdout.split('\n').includes(`VALUE=${expected}`), true, result.stdout);
    });
  }

  test('code-review-fix.md backup commit: a failed commit is reported as failed', (t) => {
    const box = sandbox(t);
    addLaunchers(box, FAIL);
    fs.writeFileSync(path.join(box.project, '.planning', '01-REVIEW.md'), '---\nstatus: issues_found\n---\n');
    fs.writeFileSync(path.join(box.project, '.planning', '01-REVIEW.iter2.md'), 'backup\n');
    const setup = 'AUTO_MODE=true\nCOMMIT_DOCS=true\nPADDED_PHASE=01\n'
      + 'REVIEW_PATH=.planning/01-REVIEW.md\nFIX_REPORT_PATH=.planning/01-REVIEW-FIX.md\n';
    const result = run(box, oneBlock(workflow('code-review-fix.md'), 'BACKUP_COMMIT=failed', setup));
    assert.ok(callsOf(box).some((call) => call.includes('query commit')), result.stderr);
    assert.match(result.stdout, /iteration backup commit failed \(failed\)/);
  });
});
