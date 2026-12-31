/**
 * #6594: a sequential executor refuses every commit on a protected branch
 * (agents/gsd-executor.md step 0), so the orchestrators ask before dispatching it.
 *
 * Behavioral: `check sequential-dispatch` runs against a fixture repo (rows 1-3 and 7, parity with the executor's
 * own IS_PROTECTED lines; #7879 made the verdict a verb). Structural: fenced blocks and heading-scoped lines of the
 * workflow Markdown (rows 4-5 and 9-11); no source-text grepping of .cjs/.ts files.
 */

// #6053: the executor lines run below may read GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempDir, readFileNormalized } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { ok, start } = require('./helpers/execute-run.cjs');

const ROOT = path.join(__dirname, '..');
const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const PROTECTED_BRANCH_MD = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'protected-branch.md');
const SEQUENTIAL_STEP_MD = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'sequential-root-pin.md');
const SEQUENTIAL_STEP_REF = 'execute-phase/steps/sequential-root-pin.md';
const EXECUTE_PHASE_MD = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase.md');
const QUICK_MD = path.join(ROOT, 'gsd-core', 'workflows', 'quick.md');
const QUICK_BATCH_DISPATCH_MD = path.join(ROOT, 'gsd-core', 'workflows', 'quick-batch', 'steps', 'worktree-dispatch.md');
const EXECUTE_PLAN_MD = path.join(ROOT, 'gsd-core', 'workflows', 'execute-plan.md');
const PLANNING_CONFIG_MD = path.join(ROOT, 'gsd-core', 'references', 'planning-config.md');
const EXECUTOR_MD = path.join(ROOT, 'agents', 'gsd-executor.md');

const MARKER = 'PROTECTED_SEQUENTIAL_DISPATCH';
const SECTION_HEADING = '## Sequential-dispatch check (#6594)';

const GIT_ENV = Object.freeze({
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@test.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@test.com',
  GIT_TERMINAL_PROMPT: '0',
  CLAUDE_ENV_FILE: '',
});

function git(cwd, ...args) {
  return gitOrThrow(args, { cwd, env: GIT_ENV }).trim();
}

function lines(file) {
  return readFileNormalized(file).split('\n');
}

/** Lines from the one that equals `heading` up to (not including) the next line matching `stop`. */
function sectionLines(all, heading, stop) {
  const start = all.findIndex((l) => l === heading);
  assert.notEqual(start, -1, `heading not found: ${heading}`);
  let end = all.length;
  for (let i = start + 1; i < all.length; i += 1) {
    if (stop.test(all[i])) { end = i; break; }
  }
  return all.slice(start, end);
}

function checkSection(file) {
  return sectionLines(lines(file), SECTION_HEADING, /^## /);
}

function makeRepo({ branch = 'master', override = false } = {}) {
  const dir = createTempDir('gsd-6594-');
  git(dir, 'init', '-b', 'master');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'commit', '--allow-empty', '-m', 'initial');
  const cfg = { git: { branching_strategy: 'none' } };
  if (override) cfg.git.allow_default_branch_commits = true;
  fs.mkdirSync(path.join(dir, '.planning'));
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(cfg));
  if (branch !== 'master') git(dir, 'checkout', '-b', branch);
  return dir;
}

function runBash(script, cwd) {
  const scriptDir = createTempDir('gsd-6594-script-');
  const scriptPath = path.join(scriptDir, 'step.sh');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -uo pipefail\n${script}\n`, { mode: 0o755 });
  try {
    return runHook(scriptPath, [], {
      interpreter: 'bash',
      cwd,
      env: { ...GIT_ENV, RUNTIME_DIR: ROOT },
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
  } finally {
    cleanup(scriptDir);
  }
}

/** The executor's step-0 IS_PROTECTED lines (query + fallback), as an executable fragment. */
function executorProtectedFragment() {
  const all = lines(EXECUTOR_MD);
  const from = all.findIndex((l) => l.startsWith('IS_PROTECTED=$(gsd_run query git.base-branch --is-protected "$ACTUAL_BRANCH"'));
  const to = all.findIndex((l, i) => i > from && l.startsWith('if [ "$IS_PROTECTED" != "false" ]'));
  assert.ok(from !== -1 && to > from, 'executor step 0 carries the IS_PROTECTED query and fallback');
  return all.slice(from, to).join('\n');
}

function executorAnswer(repo, branch) {
  const fn = `gsd_run() { node "${GSD_TOOLS}" "$@"; }`;
  const r = runBash(`${fn}\nACTUAL_BRANCH="${branch}"\n${executorProtectedFragment()}\nprintf '%s' "$IS_PROTECTED"`, repo);
  assert.equal(r.exitCode, 0, r.stderr);
  return r.stdout.trim();
}

const ask = (repo) => ok(repo, ['check', 'sequential-dispatch', '--run', start(repo, '01').run]);

describe('#6594 sequential-dispatch check: behavior (matrix rows 1-3)', () => {
  test('row 1: protected default branch, no override -> blocks, naming branch and config key', (t) => {
    const repo = makeRepo();
    t.after(() => cleanup(repo));
    const answer = ask(repo);
    assert.equal(answer.block, true);
    assert.match(answer.message, /'master'/);
    assert.match(answer.message, /git\.allow_default_branch_commits/);
  });

  test('row 2: git.allow_default_branch_commits true passes through', (t) => {
    const repo = makeRepo({ override: true });
    t.after(() => cleanup(repo));
    assert.equal(ask(repo).block, false);
  });

  test('row 3: feature branch passes through', (t) => {
    const repo = makeRepo({ branch: 'feat/6594-x' });
    t.after(() => cleanup(repo));
    assert.equal(ask(repo).block, false);
  });
});

describe('#6594 sequential-dispatch check: parity (matrix row 7)', { skip: process.platform === 'win32' && 'POSIX bash fixture' }, () => {
  test('row 7: the orchestrator blocks exactly when the executor step-0 answer is not "false"', (t) => {
    const cases = [
      { branch: 'master', override: false },
      { branch: 'master', override: true },
      { branch: 'feat/6594-x', override: false },
    ];
    for (const c of cases) {
      const repo = makeRepo(c);
      t.after(() => cleanup(repo));
      assert.equal(ask(repo).block, executorAnswer(repo, c.branch) !== 'false', `parity for ${JSON.stringify(c)}`);
    }
  });
});

describe('#6594 sequential-dispatch check: contract (matrix rows 4-5 and 9-11)', () => {
  test('rows 4-5: quick.md points at the section that calls the verb', () => {
    const stepsRef = lines(QUICK_MD).join('\n').match(/gsd-core\/workflows\/execute-phase\/steps\/[\w-]+\.md/g) || [];
    assert.ok(stepsRef.length > 0, 'quick.md references an execute-phase steps file');
    const target = path.join(ROOT, stepsRef[0]);
    assert.equal(path.resolve(target), path.resolve(SEQUENTIAL_STEP_MD));
    assert.ok(checkSection(target).some((l) => l.includes('check sequential-dispatch')), 'the section calls the verb');
  });

  test('row 9a: the section offers allow / create a branch / stop, once, with the TEXT_MODE list', () => {
    const body = checkSection(SEQUENTIAL_STEP_MD);
    const choices = body.filter((l) => /^[123]\. \*\*/.test(l));
    assert.equal(choices.length, 3);
    assert.ok(/^1\. \*\*Allow/.test(choices[0]));
    assert.ok(/^2\. \*\*Create a branch/.test(choices[1]));
    assert.ok(/^3\. \*\*Stop/.test(choices[2]));
    assert.ok(body.some((l) => l.includes('AskUserQuestion')) && body.some((l) => l.includes('TEXT_MODE')));
    assert.ok(body.some((l) => l.includes('config-set git.allow_default_branch_commits true')));
  });

  test('row 9b: execute-phase Sequential mode reads the step that owns the check before composing the sequential dispatch', () => {
    const all = lines(EXECUTE_PHASE_MD);
    const mode = all.findIndex((l) => l.startsWith('   **Sequential mode**'));
    assert.notEqual(mode, -1);
    const dispatch = all.findIndex((l, i) => i > mode && l.includes('<sequential_execution>'));
    const read = all.findIndex((l, i) => i > mode && l.includes(SEQUENTIAL_STEP_REF));
    assert.ok(read !== -1 && dispatch !== -1 && read < dispatch, 'the step is read before the sequential dispatch block');
    const step = lines(SEQUENTIAL_STEP_MD).join('\n');
    assert.ok(step.includes(MARKER), 'the step names the halt marker');
    assert.ok(step.includes('Read and execute this fragment'), 'the host executes the whole fragment, so the check runs with it');
  });

  test('row 9c: quick Step 6 runs the check, gated on ISOLATION=none, before its Agent() call, with the TEXT_MODE fallback', () => {
    const step6 = sectionLines(lines(QUICK_MD), '**Step 6: Spawn executor**', /^\*\*Step 6\.25/);
    const agentAt = step6.findIndex((l) => l === 'Agent(');
    const checkAt = step6.findIndex((l) => l.startsWith('**Sequential-dispatch check (#6594):**'));
    assert.ok(checkAt !== -1 && agentAt !== -1 && checkAt < agentAt, 'check precedes Agent()');
    const para = step6.slice(checkAt, agentAt).join('\n');
    assert.ok(para.includes('ISOLATION=none'));
    assert.ok(para.includes('TEXT_MODE'));
    assert.ok(para.includes(MARKER));
    assert.ok(para.includes(SEQUENTIAL_STEP_REF));
  });

  test('row 9d: quick-batch isolation none runs the check before its inline executor dispatch', () => {
    const all = lines(QUICK_BATCH_DISPATCH_MD);
    const none = all.findIndex((l) => l.startsWith('   **`isolation == "none"`:**'));
    assert.notEqual(none, -1);
    const check = all.findIndex((l, i) => i > none && l.includes('Sequential-dispatch check (#6594)'));
    const record = all.findIndex((l, i) => i > none && l.includes('Record the HEAD the executor left behind'));
    assert.ok(check !== -1 && record !== -1 && check < record, 'check precedes the inline executor bookkeeping');
    const para = all.slice(check, record).join('\n');
    assert.ok(para.includes('sequential-root-pin.md') && para.includes(MARKER));
  });

  test('row 9e: execute-plan Pattern A runs the check when ISOLATION is none, before the spawn', () => {
    const line = lines(EXECUTE_PLAN_MD).find((l) => l.startsWith('**Pattern A:**'));
    assert.ok(line);
    const check = line.indexOf('sequential-dispatch check (#6594)');
    const spawn = line.indexOf('Spawning executor agent');
    assert.ok(check !== -1 && spawn !== -1 && check < spawn);
    const seg = line.slice(check, spawn);
    assert.ok(seg.includes('`ISOLATION` is `none`') && seg.includes(SEQUENTIAL_STEP_REF) && seg.includes(MARKER));
  });

  test('row 9f: handle_branching "none" arm reads only protected-branch.md, which carries no dispatch check', () => {
    const arm = lines(EXECUTE_PHASE_MD).find((l) => l.startsWith('**"none":**'));
    assert.ok(arm);
    assert.ok(arm.includes('execute-phase/steps/protected-branch.md'));
    assert.ok(!arm.includes('sequential-root-pin.md'));
    const warning = lines(PROTECTED_BRANCH_MD).join('\n');
    assert.ok(!warning.includes(MARKER), 'the warning step cannot halt handle_branching');
    assert.ok(!warning.includes('Sequential-dispatch check'));
  });

  test('row 11: planning-config "none" section states the default-branch refusal and the override key', () => {
    const none = sectionLines(lines(PLANNING_CONFIG_MD), '**When `git.branching_strategy: "none"` (default):**', /^\*\*When /);
    assert.ok(none.some((l) => l.includes('git.allow_default_branch_commits') && l.includes('refuses to commit')));
  });
});
