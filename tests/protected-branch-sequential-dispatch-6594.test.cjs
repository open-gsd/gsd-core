/**
 * #6594: a sequential executor refuses every commit on a protected branch
 * (agents/gsd-executor.md step 0), so the orchestrators ask before dispatching it.
 *
 * Behavioral: the "Sequential-dispatch check" bash block is lifted from
 * execute-phase/steps/sequential-root-pin.md and run against a fixture repo (rows 1-8,
 * incl. parity with the executor's own step-0 guard, `executor.guard`). Structural: fenced
 * blocks and heading-scoped lines of the workflow Markdown (rows 9-11); no
 * source-text grepping of .cjs/.ts files.
 */

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempDir, readFileNormalized } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { isolatedEnv, isolatedPath } = require('./helpers/isolated-env.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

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

function bashFences(sectionBody) {
  const blocks = [];
  let buffer = null;
  for (const line of sectionBody) {
    if (buffer === null && /^```bash\s*$/.test(line)) buffer = [];
    else if (buffer !== null && /^```\s*$/.test(line)) { blocks.push(buffer); buffer = null; }
    else if (buffer !== null) buffer.push(line);
  }
  return blocks;
}

function checkSection(file) {
  return sectionLines(lines(file), SECTION_HEADING, /^## /);
}

function checkBlock(file) {
  const blocks = bashFences(checkSection(file));
  assert.equal(blocks.length, 1, 'the Sequential-dispatch check section holds exactly one bash block');
  return blocks[0];
}

/** The block minus its launcher-preamble line(s): everything from CURRENT_BRANCH= on. */
function blockBody(block) {
  const at = block.findIndex((l) => l.startsWith('CURRENT_BRANCH='));
  assert.notEqual(at, -1, 'block queries the current branch');
  return block.slice(at);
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

function runBash(script, cwd, env = { ...GIT_ENV, RUNTIME_DIR: ROOT }) {
  const scriptDir = createTempDir('gsd-6594-script-');
  const scriptPath = path.join(scriptDir, 'step.sh');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -uo pipefail\n${script}\n`, { mode: 0o755 });
  try {
    return runHook(scriptPath, [], {
      interpreter: 'bash',
      cwd,
      env,
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
  } finally {
    cleanup(scriptDir);
  }
}

/**
 * An env in which the launcher cannot resolve: HOME is an empty temp dir, RUNTIME_DIR points at
 * nothing, and PATH has every directory holding a `gsd_run` removed (a host with an
 * identity-proving `gsd_run` on PATH would otherwise resolve the launcher and defeat the row).
 * `cleanupDirs` holds the temp dirs the caller removes.
 */
function launcherlessEnv() {
  const root = createTempDir('gsd-6594-nolauncher-');
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const { path: isolated, nodeBinDir } = isolatedPath({ without: ['gsd_run'] });
  return {
    cleanupDirs: [root, nodeBinDir],
    env: isolatedEnv({
      home,
      path: isolated,
      override: { RUNTIME_DIR: path.join(root, 'none'), GIT_TERMINAL_PROMPT: '0', GSD_WS: '' },
    }),
  };
}

/** Runs the whole block, launcher preamble included, from the fixture repo. */
function runCheck(block, repo) {
  return runBash(block.join('\n'), repo);
}

function halts(r) {
  return r.exitCode !== 0 && r.stderr.split('\n').some((l) => l.startsWith(`${MARKER}:`));
}

/**
 * Executor step 0's guard as a sequential executor runs it (`gsd_run query executor.guard
 * --sequential`, #6216), from `repo`. Step 0 halts on any non-zero exit; on a refusal the
 * `not-protected` check is the one that failed.
 */
function executorRefuses(repo) {
  const step0 = lines(EXECUTOR_MD).join('\n');
  assert.ok(/^gsd_run query executor\.guard\b/m.test(step0), 'executor step 0 runs gsd_run query executor.guard');
  const r = runBash(`gsd_run() { node "${GSD_TOOLS}" "$@"; }\ngsd_run query executor.guard --sequential`, repo);
  const checks = JSON.parse(r.stdout).checks;
  const notProtected = checks.find((c) => c.name === 'not-protected');
  assert.ok(notProtected, `the guard ran its not-protected check: ${r.stdout}`);
  assert.equal(r.exitCode !== 0, !notProtected.ok, `exit ${r.exitCode} follows not-protected: ${r.stderr}`);
  return r.exitCode !== 0;
}

describe('#6594 sequential-dispatch check: behavior (matrix rows 1-8)', { skip: process.platform === 'win32' && 'POSIX bash fixture' }, () => {
  const block = checkBlock(SEQUENTIAL_STEP_MD);

  test('row 1: protected default branch, no override -> halts with the marker, naming branch and config key', () => {
    const repo = makeRepo();
    try {
      const r = runCheck(block, repo);
      assert.ok(halts(r), `expected halt, got exit ${r.exitCode}: ${r.stderr}`);
      assert.ok(r.stderr.includes("'master'"), 'names the branch');
      assert.ok(r.stderr.includes('git.allow_default_branch_commits'), 'names the config key');
    } finally { cleanup(repo); }
  });

  test('row 2: git.allow_default_branch_commits true passes through', () => {
    const repo = makeRepo({ override: true });
    try {
      const r = runCheck(block, repo);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(halts(r), false);
    } finally { cleanup(repo); }
  });

  test('row 3: feature branch passes through', () => {
    const repo = makeRepo({ branch: 'feat/6594-x' });
    try {
      const r = runCheck(block, repo);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(halts(r), false);
    } finally { cleanup(repo); }
  });

  test('rows 4-5: quick.md points at that same section; the section it resolves to halts / passes', () => {
    const stepsRef = lines(QUICK_MD).join('\n').match(/gsd-core\/workflows\/execute-phase\/steps\/[\w-]+\.md/g) || [];
    assert.ok(stepsRef.length > 0, 'quick.md references an execute-phase steps file');
    const target = path.join(ROOT, stepsRef[0]);
    assert.equal(path.resolve(target), path.resolve(SEQUENTIAL_STEP_MD));
    const quickBlock = checkBlock(target);
    const protectedRepo = makeRepo();
    const overrideRepo = makeRepo({ override: true });
    try {
      assert.ok(halts(runCheck(quickBlock, protectedRepo)));
      assert.equal(runCheck(quickBlock, overrideRepo).exitCode, 0);
    } finally { cleanup(protectedRepo); cleanup(overrideRepo); }
  });

  test('row 7: orchestrator halts exactly when the executor step-0 guard refuses', () => {
    const cases = [
      { branch: 'master', override: false },
      { branch: 'master', override: true },
      { branch: 'feat/6594-x', override: false },
    ];
    for (const c of cases) {
      const repo = makeRepo(c);
      try {
        const orchestratorHalts = halts(runCheck(block, repo));
        assert.equal(orchestratorHalts, executorRefuses(repo), `parity for ${JSON.stringify(c)}`);
      } finally { cleanup(repo); }
    }
  });

  test('row 7b: garbage query output (not "false") halts, and the executor guard refuses an unverified answer', () => {
    const repo = makeRepo({ branch: 'feat/6594-x' });
    const stub = `gsd_run() { printf '%s' '{"error":"x"}'; }`;
    try {
      const r = runBash(`${stub}\n${blockBody(block).join('\n')}`, repo);
      assert.ok(halts(r), `expected halt, got exit ${r.exitCode}: ${r.stderr}`);
      // The query prints "true" for an unverified answer as it does for a protected branch; the
      // guard reads the same status in-process and refuses on both.
      const { evaluateGuard } = require('../gsd-core/bin/lib/executor-guard.cjs');
      const result = evaluateGuard({ projectRoot: repo }, { sequential: true, invokedFrom: repo },
        { protectedStatus: () => ({ isProtected: false, verified: false }) });
      assert.equal(result.checks.find((c) => c.name === 'not-protected').ok, false);
    } finally { cleanup(repo); }
  });

  test('row 7c: a launcher failure exits non-zero WITHOUT the marker, and the prose says stop', () => {
    const repo = makeRepo();
    const bare = launcherlessEnv();
    try {
      const r = runBash(block.join('\n'), repo, bare.env);
      assert.notEqual(r.exitCode, 0);
      assert.equal(halts(r), false);
      assert.ok(r.stderr.includes('gsd-tools.cjs not found'), r.stderr);
      const prose = checkSection(SEQUENTIAL_STEP_MD).join('\n');
      assert.ok(prose.includes('non-zero exit WITHOUT the marker'));
    } finally { cleanup(repo); bare.cleanupDirs.forEach(cleanup); }
  });

  test('row 8: a failed query warns visibly ("could not determine") and continues', () => {
    const repo = makeRepo();
    try {
      const r = runBash(`gsd_run() { return 1; }\n${blockBody(block).join('\n')}`, repo);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(halts(r), false);
      assert.ok(r.stderr.includes('Could not determine'), r.stderr);
    } finally { cleanup(repo); }
  });
});

describe('#6594 sequential-dispatch check: contract (matrix rows 9-11)', () => {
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

  test('row 10: the worktree-mode "none" warning block is unchanged', () => {
    const [warnBlock] = bashFences(lines(PROTECTED_BRANCH_MD));
    assert.deepEqual(blockBody(warnBlock), [
      'CURRENT_BRANCH=$(git branch --show-current 2>/dev/null || true)',
      ': "${GSD_WS?}"',
      'IS_PROTECTED=$(gsd_run query git.base-branch --is-protected "$CURRENT_BRANCH" ${GSD_WS:+--ws=${GSD_WS##* }}) || IS_PROTECTED=""',
      'if [ "$IS_PROTECTED" = true ]; then',
      '  echo "⚠ Current branch \'$CURRENT_BRANCH\' is a protected branch; branching_strategy=none will continue here." >&2',
      'elif [ -z "$IS_PROTECTED" ]; then',
      '  echo "⚠ Could not determine whether \'$CURRENT_BRANCH\' is protected — the query failed. Continuing." >&2',
      'fi',
    ]);
  });

  test('row 11: planning-config "none" section states the default-branch refusal and the override key', () => {
    const none = sectionLines(lines(PLANNING_CONFIG_MD), '**When `git.branching_strategy: "none"` (default):**', /^\*\*When /);
    assert.ok(none.some((l) => l.includes('git.allow_default_branch_commits') && l.includes('refuses to commit')));
  });
});
