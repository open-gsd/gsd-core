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
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS, PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempGitProject, createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { git, w, PHASE, SEAL, sha, sealOf } = require('./helpers/gate-tdd-git.cjs');
const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');
const { normalizeEol, splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const GSD_TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
const posixOnly = { skip: posixBashSkip() };
const dirs = [];
afterEach(() => { while (dirs.length) cleanup(dirs.pop()); });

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
  // The gate runs in its own process, so a read that blocks on the pipe is cut off by the timeout (ADR-6315).
  test('a FIFO seal never hangs the open (O_NONBLOCK) and fstat rejects it as not a regular file', { skip: posixBashSkip() || skipUnless('mkfifo') }, () => {
    const { dir } = fixture(['test(01-01): red', 'feat(01-01): green']);
    const home = createTempDir('gate-5354-home-');
    dirs.push(home);
    const env = isolatedEnv({ home });
    const made = runHook('-c', ['mkfifo "$1"', '_', path.join(dir, SEAL)], { interpreter: 'bash', timeoutMs: PROBE_TIMEOUT_MS, env });
    assert.equal(made.exitCode, 0, made.stderr);
    const r = runHook(GSD_TOOLS, ['check', 'tdd.review-checkpoint', '1'], { interpreter: process.execPath, cwd: dir, timeoutMs: HOOK_FANOUT_TIMEOUT_MS, env });
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.passed, false);
    assert.equal(payload.unreadable.length, 1);
  });

  // Execute ship.md's seal step against a stubbed `gsd_run`, so the branches (not their text) are what is tested.
  function runSealStep({ recordRc = 0, picked = '1', seal, ws = '', prepare, commitOut, commitRc = 0, subjects = [], real = false, checkIgnoreExit, statusExit, probeRc }) {
    // allow-test-rule: runtime-contract-is-the-product ship.md seal step is executed as the product (#5354)
    const ship = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'ship.md'), 'utf8');
    const script = extractBashBlockContaining(normalizeEol(ship), 'LOSS="the squash will lose RED/GREEN credit"');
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
      : 'gsd_run() { node -e "console.log(JSON.stringify(process.argv.slice(1)))" -- "$@" >> "$CALLS"; case "$*" in "run-with-timeout "*) shift 3; case "$*" in "git check-ignore"*) if [ -n "${CHECK_IGNORE_EXIT+x}" ]; then return "$CHECK_IGNORE_EXIT"; fi;; "git status"*) if [ -n "${STATUS_EXIT+x}" ]; then return "$STATUS_EXIT"; fi;; esac; "$@"; return $?;; "query commit"*) if [ -n "${COMMIT_OUT+x}" ]; then echo "$COMMIT_OUT"; else git add "$SEAL" 2>/dev/null && git commit -q -m "$3" -- "$SEAL" 2>/dev/null && git rev-parse HEAD || return 1; fi; return "${COMMIT_RC:-0}";; "loop render-hooks"*) if [ -n "${PROBE_RC+x}" ]; then return "$PROBE_RC"; fi; echo true;; *--record*) echo "$PICK"; return "$REC";; *) echo "$PICK";; esac; }\n';
    const r = runHook('-c', [stub + script], {
      interpreter: 'bash', cwd: dir, timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      env: isolatedEnv({ home, override: { ...(commitOut === undefined ? {} : { COMMIT_OUT: commitOut }), ...(checkIgnoreExit === undefined ? {} : { CHECK_IGNORE_EXIT: String(checkIgnoreExit) }), ...(statusExit === undefined ? {} : { STATUS_EXIT: String(statusExit) }), ...(probeRc === undefined ? {} : { PROBE_RC: String(probeRc) }), COMMIT_RC: String(commitRc), GSD_TOOLS_BIN: GSD_TOOLS, CALLS: calls, GSD_WS: ws, REC: String(recordRc), PICK: picked, PHASE_DIR: PHASE, PHASE_NUMBER: '1', padded_phase: '01', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }),
    });
    return { r, dir, before, subject: git(dir, 'log', '-1', '--format=%s'), calls: splitLines(fs.readFileSync(calls, 'utf8')).filter(Boolean).map((c) => JSON.parse(c)).filter((argv) => argv[0] !== 'run-with-timeout') };
  }

  // The exit status of each seal-step branch: only a failed seal commit stops the ship. A branch that reaches the commit owner calls
  // `query commit`; the others stop before it. The step prints the branch it took as `SEAL_OUTCOME=<name>`, never read from the prose.
  const SEAL_BRANCH_EXIT = { commitFailed: 1 };
  const COMMIT_OWNER_CALLED = new Set(['commitSkipped', 'commitFailed']);
  const commitCalls = (calls) => calls.filter((argv) => argv[0] === 'query' && argv[1] === 'commit').length;
  function expectBranchWarning({ r, subject, before, calls }, branch) {
    assert.equal(r.exitCode, SEAL_BRANCH_EXIT[branch] ?? 0, r.stderr);
    assert.ok(splitLines(r.stdout).includes(`SEAL_OUTCOME=${branch}`), r.stdout);
    assert.equal(commitCalls(calls), COMMIT_OWNER_CALLED.has(branch) ? 1 : 0, JSON.stringify(calls));
    assert.equal(subject, before);
  }
  function expectQuiet({ r, subject, before, calls }) {
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(splitLines(r.stdout).includes('SEAL_OUTCOME=quiet'), r.stdout);
    assert.equal(commitCalls(calls), 0, JSON.stringify(calls));
    assert.equal(subject, before);
  }

  // The real commit owner: phase_commit_docs.<phase> beats the project-level commit_docs (#3587).
  function realSeal(config, workflow = { tdd_mode: true }) {
    return runSealStep({
      real: true,
      subjects: ['test(01-01): red', 'feat(01-01): green'],
      prepare: (dir) => w(dir, '.planning/config.json', JSON.stringify({ workflow, ...config })),
    });
  }

  test('ship.md seal step writes and commits nothing when the tdd capability is off', posixOnly, () => {
    const result = realSeal({}, { tdd_mode: false });
    expectQuiet(result);
    assert.equal(fs.existsSync(path.join(result.dir, SEAL)), false);
  });

  // The seal step takes exactly one branch: each row names it, the options that reach it and what else must hold afterwards.
  const SEAL_AB = sealOf(sha('a'), sha('b'));
  const WARNINGS = [
    { name: 'the bounded git check-ignore times out', opts: { checkIgnoreExit: 124 }, branch: 'gitTimedOut' },
    ...[2, 127, 128].map((code) => ({ name: `the bounded git check-ignore exits ${code}`, opts: { checkIgnoreExit: code }, branch: 'gitFailed' })),
    // `git status` alone fails (the ignore check is clean); `git check-ignore` alone fails above: each bounded call carries its own branch.
    { name: 'only the bounded git status times out', opts: { statusExit: 124 }, branch: 'gitTimedOut' },
    { name: 'only the bounded git status fails', opts: { statusExit: 128 }, branch: 'gitFailed' },
    { name: '--record failed (the on-disk seal is never committed)', opts: { recordRc: 3, seal: '<<<<<<< conflict' }, branch: 'recordFailed' },
    { name: '--record exits 0 but --pick prints nothing (an empty read is never read as a plan count)', opts: { picked: '' }, branch: 'recordFailed' },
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
    assert.deepEqual(commitCall?.slice(0, 5), ['query', 'commit', 'docs(01): seal TDD review evidence\n\ngate-status: exempt', '--files', SEAL], JSON.stringify(calls));
  });

  test('ship.md seal step still records and commits the seal when the capability probe fails', posixOnly, () => {
    const { r, calls } = runSealStep({ seal: SEAL_AB, probeRc: 1 });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(splitLines(r.stdout).includes('SEAL_OUTCOME=committed'), r.stdout);
    assert.ok(calls.some((argv) => argv.includes('--record')), JSON.stringify(calls));
  });

  // User git config must not hide a new seal from the dirty check: with `status.showUntrackedFiles=no` a plain `git status` omits it.
  test('ship.md seal step commits a new seal when git is configured to hide untracked files', posixOnly, () => {
    const { r, subject } = runSealStep({ seal: SEAL_AB, prepare: (dir) => git(dir, 'config', 'status.showUntrackedFiles', 'no') });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(subject, 'docs(01): seal TDD review evidence');
  });

  test('ship.md seal step resolves the phase in the workstream ship resolved it in (#5354)', posixOnly, () => {
    const { calls } = runSealStep({ ws: '--ws ws1', seal: SEAL_AB });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].slice(0, 2), ['loop', 'render-hooks']);
    assert.equal(calls[1][0], 'check');
    assert.ok(calls[1].includes('--record'), JSON.stringify(calls[1]));
    assert.deepEqual(calls[2].slice(0, 2), ['query', 'commit']);
    for (const argv of calls) assert.equal(argv.filter((a) => a === '--ws=ws1').length, 1, JSON.stringify(argv));
  });

  test('ship.md seal step commits the seal when the phase override is true and the project value false', posixOnly, () => {
    const { r, dir, subject } = realSeal({ commit_docs: false, phase_commit_docs: { '01': true } });
    assert.equal(git(dir, 'log', '-1', '--format=%(trailers:key=gate-status,valueonly)'), 'exempt');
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
