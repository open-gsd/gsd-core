'use strict';

/**
 * Process contract of `check tdd.review-checkpoint` (#5354): the `ship.md` seal step runs in a real bash with a stubbed `gsd_run`,
 * and a FIFO at the seal path must not hang the gate's open. ADR-6315 keeps tests that spawn bash or node out of unit files.
 * The gate's own verdicts are tested in-process in gate-tdd-review-checkpoint-hardening.test.cjs.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runHook } = require('./helpers/process-seam.cjs');
const { GIT_TIMEOUT_MS, HOOK_FANOUT_TIMEOUT_MS, PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempGitProject, createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { SEAL_FILE } = require('../gsd-core/bin/lib/gate-tdd-review-seal.cjs');
const { evaluateTddReviewCheckpoint } = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');

function git(dir, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=gate-test', '-c', 'user.email=gate-test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, env: isolatedEnv({ home: dir }), encoding: 'utf-8', stdio: 'pipe', timeout: GIT_TIMEOUT_MS, windowsHide: true },
  ).trim();
}

const posixOnly = { skip: process.platform === 'win32' };
const PHASE = '.planning/phases/01-x';
const SEAL = path.join(PHASE, SEAL_FILE);
const sha = (c) => c.repeat(40);
const sealOf = (red, green) => JSON.stringify({ plans: { '01-01': { red, green } } });
const dirs = [];
afterEach(() => { while (dirs.length) cleanup(dirs.pop()); });

function w(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

// One TDD plan on main, then one commit per subject on `feature`; a `summary: false` fixture has no SUMMARY.
function fixture(subjects, { summary = true } = {}) {
  const dir = createTempGitProject('gate-5354-');
  dirs.push(dir);
  w(dir, `${PHASE}/01-01-PLAN.md`, '---\nphase: 1\nplan: 1\ntype: tdd\n---\n# Plan\n');
  if (summary) w(dir, `${PHASE}/01-01-SUMMARY.md`, '# done\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'docs: plans');
  git(dir, 'checkout', '-b', 'feature');
  subjects.forEach((s, i) => {
    w(dir, `f${i}.txt`, s);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', s);
  });
  return { dir };
}

describe('#5354 tdd review checkpoint, spawned processes', () => {
  // True when the FIFO exists; otherwise skips the test. Runs through the seam's bash interpreter.
  function mkfifo(t, fifo) {
    const r = runHook('-c', ['mkfifo "$1"', '_', fifo], { interpreter: 'bash', timeoutMs: PROBE_TIMEOUT_MS, env: isolatedEnv({ home: path.dirname(fifo) }) });
    if (r.exitCode === 0) return true;
    t.skip('mkfifo unavailable');
    return false;
  }

  test('a FIFO seal never hangs the open (O_NONBLOCK) and fstat rejects it as not a regular file', posixOnly, (t) => {
    const { dir } = fixture(['test(01-01): red', 'feat(01-01): green']);
    if (mkfifo(t, path.join(dir, SEAL)) === false) return;
    const r = evaluateTddReviewCheckpoint({ projectDir: dir, args: ['1'] });
    assert.equal(r.outcome, 'unreadable');
    assert.equal(r.payload.passed, false);
    assert.equal(r.payload.unreadable.length, 1);
  });

  // Execute ship.md's seal step against a stubbed `gsd_run`, so the branches (not their text) are what is tested.
  function runSealStep({ recordRc = 0, picked = '1', seal, ws = '', prepare, commitOut, commitRc = 0, subjects = [], real = false, checkIgnoreExit, statusExit }) {
    // allow-test-rule: runtime-contract-is-the-product see #5354
    const ship = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'ship.md'), 'utf8').replace(/\r\n/g, '\n');
    const marker = ship.indexOf('<step name="seal_tdd_review">');
    assert.ok(marker >= 0, 'the seal step is present in ship.md');
    const open = ship.indexOf('```bash\n', marker);
    assert.ok(open >= 0, 'the seal step holds a bash fence');
    const from = open + 8;
    const end = ship.indexOf('\n```', from);
    assert.ok(end >= 0, 'the seal step bash fence closes');
    const script = ship.slice(from, end);
    assert.ok(script.length > 0, 'the seal step script was extracted');
    const { dir } = fixture(subjects, { summary: false });
    const before = git(dir, 'log', '-1', '--format=%s');
    if (seal !== undefined) w(dir, SEAL, seal);
    if (prepare) prepare(dir);
    const calls = path.join(path.dirname(dir), `${path.basename(dir)}-calls`);
    dirs.push(calls);
    const home = createTempDir('gate-5354-home-');
    dirs.push(home);
    // `query commit` stands in for cmdCommit: it commits the seal itself unless COMMIT_OUT is set (then it prints that and commits nothing).
    const stub = real
      ? 'gsd_run() { node -e "console.log(JSON.stringify(process.argv.slice(1)))" -- "$@" >> "$CALLS"; node "$GSD_TOOLS_BIN" "$@"; }\n'
      : 'gsd_run() { node -e "console.log(JSON.stringify(process.argv.slice(1)))" -- "$@" >> "$CALLS"; case "$*" in "run-with-timeout "*) shift 3; case "$*" in "git check-ignore"*) if [ -n "${CHECK_IGNORE_EXIT+x}" ]; then return "$CHECK_IGNORE_EXIT"; fi;; "git status"*) if [ -n "${STATUS_EXIT+x}" ]; then return "$STATUS_EXIT"; fi;; esac; "$@"; return $?;; "query commit"*) if [ -n "${COMMIT_OUT+x}" ]; then echo "$COMMIT_OUT"; else git add "$SEAL" 2>/dev/null && git commit -q -m "$3" -- "$SEAL" 2>/dev/null && git rev-parse HEAD || return 1; fi; return "${COMMIT_RC:-0}";; *--record*) echo "$PICK"; return "$REC";; *) echo "$PICK";; esac; }\n';
    const r = runHook('-c', [stub + script], {
      interpreter: 'bash', cwd: dir, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      env: isolatedEnv({ home, override: { ...(commitOut === undefined ? {} : { COMMIT_OUT: commitOut }), ...(checkIgnoreExit === undefined ? {} : { CHECK_IGNORE_EXIT: String(checkIgnoreExit) }), ...(statusExit === undefined ? {} : { STATUS_EXIT: String(statusExit) }), COMMIT_RC: String(commitRc), GSD_TOOLS_BIN: path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs'), CALLS: calls, GSD_WS: ws, REC: String(recordRc), PICK: picked, PHASE_DIR: PHASE, PHASE_NUMBER: '1', padded_phase: '01', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }),
    });
    return { r, dir, before, subject: git(dir, 'log', '-1', '--format=%s'), calls: fs.readFileSync(calls, 'utf8').split(/\r?\n/).filter(Boolean).map((c) => JSON.parse(c)).filter((argv) => argv[0] !== 'run-with-timeout') };
  }

  // The exit status of each seal-step branch: only a failed seal commit stops the ship. A branch that reaches the commit owner calls
  // `query commit`; the others stop before it. The stubbed `gsd_run` call log and the exit status select the branch, not the prose.
  const SEAL_BRANCH_EXIT = { commitFailed: 1 };
  const COMMIT_OWNER_CALLED = new Set(['commitSkipped', 'commitFailed']);
  const commitCalls = (calls) => calls.filter((argv) => argv[0] === 'query' && argv[1] === 'commit').length;
  function expectBranchWarning({ r, subject, before, calls }, branch) {
    assert.equal(r.exitCode, SEAL_BRANCH_EXIT[branch] ?? 0, r.stderr);
    assert.equal(commitCalls(calls), COMMIT_OWNER_CALLED.has(branch) ? 1 : 0, JSON.stringify(calls));
    assert.equal(subject, before);
    assert.notEqual(r.stderr, '', 'a warning branch writes its warning');
  }
  function expectQuiet({ r, subject, before, calls }) {
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(commitCalls(calls), 0, JSON.stringify(calls));
    assert.equal(subject, before);
    assert.equal(r.stderr, '', 'a quiet branch writes no warning');
  }

  // The real commit owner: phase_commit_docs.<phase> beats the project-level commit_docs (#3587).
  function realSeal(config) {
    return runSealStep({
      real: true,
      subjects: ['test(01-01): red', 'feat(01-01): green'],
      prepare: (dir) => w(dir, '.planning/config.json', JSON.stringify(config)),
    });
  }

  // The seal step takes exactly one branch: each row names it, the options that reach it and what else must hold afterwards.
  const SEAL_AB = sealOf(sha('a'), sha('b'));
  const WARNINGS = [
    { name: 'the bounded git check-ignore times out', opts: { checkIgnoreExit: 124 }, branch: 'gitTimedOut' },
    ...[2, 127, 128].map((code) => ({ name: `the bounded git check-ignore exits ${code}`, opts: { checkIgnoreExit: code }, branch: 'gitFailed' })),
    // `git status` alone fails (the ignore check is clean); `git check-ignore` alone fails above: each bounded call carries its own branch.
    { name: 'only the bounded git status times out', opts: { statusExit: 124 }, branch: 'gitTimedOut' },
    { name: 'only the bounded git status fails', opts: { statusExit: 128 }, branch: 'gitFailed' },
    { name: '--record failed (the on-disk seal is never committed)', opts: { recordRc: 3, seal: '<<<<<<< conflict' }, branch: 'recordFailed' },
    { name: 'the commit owner skips (commit_docs resolves false)', opts: { commitOut: 'skipped' }, branch: 'commitSkipped' },
    { name: 'the commit owner exits non-zero', opts: { commitOut: '', commitRc: 3 }, branch: 'commitFailed' },
    { name: 'the commit owner reports failed', opts: { commitOut: 'failed' }, branch: 'commitFailed' },
    { name: 'the seal commit fails', opts: { prepare: (dir) => w(dir, '.git/index.lock', '') }, branch: 'commitFailed' },
    {
      name: 'the seal is gitignored',
      opts: { prepare: (dir) => { w(dir, '.gitignore', `${SEAL}\n`); git(dir, 'add', '.gitignore'); git(dir, 'commit', '--amend', '--no-edit'); } },
      branch: 'gitignored',
      after: (dir) => { assert.equal(fs.existsSync(path.join(dir, SEAL)), true); assert.equal(git(dir, 'status', '--porcelain', '--', SEAL), ''); },
    },
    { name: 'no seal file exists and the phase has tdd plans', opts: { seal: undefined, picked: '1' }, branch: 'noSeal', after: (dir) => assert.equal(fs.existsSync(path.join(dir, SEAL)), false) },
  ];
  for (const { name, opts, branch, after } of WARNINGS) {
    test(`ship.md seal step takes the ${branch} branch and commits nothing when ${name}`, posixOnly, () => {
      const result = runSealStep({ seal: SEAL_AB, ...opts });
      expectBranchWarning(result, branch);
      after?.(result.dir);
    });
  }

  test('ship.md seal step stays quiet and commits nothing for a seal that is already committed', posixOnly, () => {
    const result = runSealStep({ seal: SEAL_AB, prepare: (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-m', 'docs: seal'); } });
    assert.equal(result.r.exitCode, 0, result.r.stderr);
    assert.equal(result.subject, 'docs: seal');
    assert.equal(result.calls.some((argv) => argv[0] === 'query' && argv[1] === 'commit'), false, JSON.stringify(result.calls));
  });
  test('ship.md seal step stays quiet for a phase without tdd plans', posixOnly, () => {
    expectQuiet(runSealStep({ picked: '0' }));
  });

  test('ship.md seal step commits a dirty seal after a successful record, through the commit owner', posixOnly, () => {
    const { r, subject, calls } = runSealStep({ seal: SEAL_AB });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(subject, 'docs(01): seal TDD review evidence');
    const commitCall = calls.find((argv) => argv[0] === 'query' && argv[1] === 'commit');
    assert.deepEqual(commitCall?.slice(0, 5), ['query', 'commit', 'docs(01): seal TDD review evidence', '--files', SEAL], JSON.stringify(calls));
  });

  // User git config must not hide a new seal from the dirty check: with `status.showUntrackedFiles=no` a plain `git status` omits it.
  test('ship.md seal step commits a new seal when git is configured to hide untracked files', posixOnly, () => {
    const { r, subject } = runSealStep({ seal: SEAL_AB, prepare: (dir) => git(dir, 'config', 'status.showUntrackedFiles', 'no') });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(subject, 'docs(01): seal TDD review evidence');
  });

  test('ship.md seal step resolves the phase in the workstream ship resolved it in (#5354)', posixOnly, () => {
    const { calls } = runSealStep({ ws: '--ws ws1', seal: SEAL_AB });
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'check');
    assert.ok(calls[0].includes('--record'), JSON.stringify(calls[0]));
    assert.deepEqual(calls[1].slice(0, 2), ['query', 'commit']);
    for (const argv of calls) assert.equal(argv.filter((a) => a === '--ws=ws1').length, 1, JSON.stringify(argv));
  });

  test('ship.md seal step commits the seal when the phase override is true and the project value false', posixOnly, () => {
    const { r, dir, subject } = realSeal({ commit_docs: false, phase_commit_docs: { '01': true } });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(subject, 'docs(01): seal TDD review evidence');
    assert.equal(git(dir, 'status', '--porcelain', '--', SEAL), '');
  });

  test('ship.md seal step leaves the seal uncommitted when the phase override is false and the project value true', posixOnly, () => {
    const result = realSeal({ commit_docs: true, phase_commit_docs: { '01': false } });
    expectBranchWarning(result, 'commitSkipped');
    assert.equal(fs.existsSync(path.join(result.dir, SEAL)), true);
    assert.notEqual(git(result.dir, 'status', '--porcelain', '--', SEAL), '');
  });
});
