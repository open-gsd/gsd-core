'use strict';

/**
 * #6216 (ADR-6216): the executor's worktree guards and its plan commit ledger as single
 * `gsd_run query` commands — `executor.guard` and `executor.ledger record|read` — driven
 * through the real gsd-tools dispatcher from a linked worktree whose `.planning/` is
 * untracked (so the project root is the MAIN checkout) and from the main checkout itself.
 *
 * Failing-first: RED until the verbs exist.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGsdTools, cleanup, captureFdSync } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

const fc = require('./helpers/fast-check-setup.cjs');

const io = require('../gsd-core/bin/lib/io.cjs');
const { ExitError } = require('../gsd-core/bin/lib/cli-exit.cjs');
const guardModule = require('../gsd-core/bin/lib/executor-guard.cjs');
const {
  evaluateGuard, cmdExecutorGuard, cmdExecutorLedgerRecord, cmdExecutorLedgerRead, cmdExecutorLedgerClear,
  resolveLanding, ledgerFileName, isLedgerToken, isLedgerIgnoreFile, GUARD_EXIT_CODE, LEDGER_TOKEN_MAX, RECORD_MAX_BYTES,
} = guardModule;

const GIT_CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-gitcfg-'));
const EMPTY_GITCONFIG = path.join(GIT_CFG_DIR, 'gitconfig');
fs.writeFileSync(EMPTY_GITCONFIG, '');
after(() => cleanup(GIT_CFG_DIR));

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'gsd-test',
  GIT_AUTHOR_EMAIL: 'gsd-test@example.invalid',
  GIT_COMMITTER_NAME: 'gsd-test',
  GIT_COMMITTER_EMAIL: 'gsd-test@example.invalid',
};

function git(args, cwd) {
  return gitOrThrow(args, { cwd, env: { ...process.env, ...GIT_ENV } }).trim();
}

function write(file, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function commitFile(dir, name) {
  write(path.join(dir, name), `${name}\n`);
  git(['add', name], dir);
  git(['commit', '-q', '-m', name], dir);
}

/**
 * A main checkout on `main` whose `.planning/` is untracked, plus a linked worktree on an
 * `agent-` branch that therefore carries no `.planning/` of its own.
 */
function mkFixture(t, { agentBranch = 'agent-a1b2c3' } = {}) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-')));
  t.after(() => cleanup(tmp));
  const main = path.join(tmp, 'main');
  fs.mkdirSync(main);
  git(['init', '-q', '-b', 'main'], main);
  write(path.join(main, '.gitignore'), '.planning/\n');
  write(path.join(main, '.planning', 'config.json'), '{}\n');
  commitFile(main, 'README.md');
  git(['add', '.gitignore'], main);
  git(['commit', '-q', '-m', 'ignore planning'], main);
  const wt = path.join(tmp, 'wt');
  git(['worktree', 'add', '-q', '-b', agentBranch, wt], main);
  return { tmp, main, wt: fs.realpathSync.native(wt) };
}

function run(args, cwd, tmp) {
  return runGsdTools(['query', ...args], cwd, isolatedEnv({ home: tmp, override: GIT_ENV }));
}

function json(res) {
  return JSON.parse(res.output);
}

function failed(res) {
  return json(res).checks.filter((c) => !c.ok).map((c) => c.name);
}

/** A refused call run with `--json-errors`: its exit code and the typed `reason` it wrote to stderr. */
function refusal(args, cwd, tmp) {
  const res = run([...args, '--json-errors'], cwd, tmp);
  return { exitCode: res.exitCode, reason: JSON.parse(res.error).reason, output: res.output };
}

/**
 * An in-process ledger call in JSON error mode: the exit code it threw and the payload it wrote to stderr
 * (its last line). Anything thrown that is not an exit is rethrown once the mode is restored.
 */
function ledgerRefusal(fn) {
  const was = io.getJsonErrorMode();
  io.setJsonErrorMode(true);
  let caught = null;
  const text = captureFdSync(2, () => {
    try {
      fn();
    } catch (err) {
      caught = err;
    }
  });
  io.setJsonErrorMode(was);
  if (caught !== null && !(caught instanceof ExitError)) throw caught;
  const last = text.trim().split('\n').pop();
  return { code: caught === null ? null : caught.code, payload: last ? JSON.parse(last) : null };
}

describe('executor.guard (#6216): verify-only, fails closed with exit 42', () => {
  test('passes in an agent worktree at the expected base', (t) => {
    const { tmp, wt } = mkFixture(t);
    const base = git(['rev-parse', 'HEAD'], wt);
    const res = run(['executor.guard', '--expected-base', base, '--expected-base-alternate', ''], wt, tmp);
    assert.equal(res.exitCode, 0, res.error);
    const out = json(res);
    assert.equal(out.ok, true);
    assert.equal(out.branch, 'agent-a1b2c3');
    assert.equal(out.worktree_root, wt);
    // The executor's <worktree_metadata> takes `head` as expected_base, and is filled only in an isolated layout.
    assert.equal(out.head, base);
    assert.equal(out.isolated_layout, true);
    assert.deepEqual(out.checks.map((c) => c.name), ['head-attached', 'not-protected', 'agent-namespace', 'base']);
  });

  test('accepts the alternate base and refuses any other HEAD', (t) => {
    const { tmp, wt } = mkFixture(t);
    const parent = git(['rev-parse', 'HEAD'], wt);
    commitFile(wt, 'docs-only.md');
    const head = git(['rev-parse', 'HEAD'], wt);
    const other = '0'.repeat(40);

    const viaAlternate = run(['executor.guard', '--expected-base', other, '--expected-base-alternate', head], wt, tmp);
    assert.equal(viaAlternate.exitCode, 0, viaAlternate.error);

    const mismatch = run(['executor.guard', '--expected-base', parent, '--expected-base-alternate', ''], wt, tmp);
    assert.equal(mismatch.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(mismatch), ['base']);
    assert.match(mismatch.error, /FATAL: executor\.guard base: HEAD is [0-9a-f]{40}, expected/);
  });

  test('refuses a protected branch in the main checkout', (t) => {
    const { tmp, main } = mkFixture(t);
    const res = run(['executor.guard'], main, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['not-protected']);
    assert.equal(json(res).isolated_layout, false, 'the main checkout has no worktree to report');
  });

  test('refuses a detached HEAD', (t) => {
    const { tmp, wt } = mkFixture(t);
    git(['checkout', '-q', '--detach'], wt);
    const res = run(['executor.guard'], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.ok(failed(res).includes('head-attached'));
  });

  test('names a branch with no commits yet as such, and a detached HEAD as detached', (t) => {
    const { tmp, wt } = mkFixture(t);
    git(['checkout', '-q', '--orphan', 'agent-unborn'], wt);
    const unborn = run(['executor.guard'], wt, tmp);
    assert.equal(unborn.exitCode, GUARD_EXIT_CODE);
    assert.ok(failed(unborn).includes('head-attached'));
    assert.match(unborn.error, /FATAL: executor\.guard head-attached: HEAD is on 'agent-unborn', which has no commits yet/);
    assert.doesNotMatch(unborn.error, /detached/);

    git(['checkout', '-q', '--detach', 'main'], wt);
    const detached = run(['executor.guard'], wt, tmp);
    assert.equal(detached.exitCode, GUARD_EXIT_CODE);
    assert.match(detached.error, /FATAL: executor\.guard head-attached: HEAD is detached or unreadable/);
  });

  test('requires the agent namespace in a linked worktree unless --sequential', (t) => {
    const { tmp, wt } = mkFixture(t, { agentBranch: 'feature/login' });
    const isolated = run(['executor.guard'], wt, tmp);
    assert.equal(isolated.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(isolated), ['agent-namespace']);

    const sequential = run(['executor.guard', '--sequential'], wt, tmp);
    assert.equal(sequential.exitCode, 0, sequential.error);
    assert.ok(!json(sequential).checks.some((c) => c.name === 'agent-namespace'));
  });

  test('an expected base requires the agent namespace outside a linked worktree too', (t) => {
    const { tmp, main } = mkFixture(t);
    git(['checkout', '-q', '-b', 'feature/x'], main);
    const base = git(['rev-parse', 'HEAD'], main);
    const res = run(['executor.guard', '--expected-base', base], main, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['agent-namespace']);
  });

  test('--toplevel refuses a cwd that left the expected worktree root', (t) => {
    const { tmp, main, wt } = mkFixture(t);
    const inside = run(['executor.guard', '--toplevel', wt], path.join(wt), tmp);
    assert.equal(inside.exitCode, 0, inside.error);

    git(['checkout', '-q', '-b', 'agent-elsewhere'], main);
    const drifted = run(['executor.guard', '--toplevel', wt, '--sequential'], main, tmp);
    assert.equal(drifted.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(drifted), ['toplevel']);
  });

  test('--path accepts a not-yet-created file inside the worktree and refuses one outside it', (t) => {
    const { tmp, main, wt } = mkFixture(t);
    const inside = run(['executor.guard', '--path', path.join(wt, 'src', 'new', 'file.ts')], wt, tmp);
    assert.equal(inside.exitCode, 0, inside.error);

    const relative = run(['executor.guard', '--path', 'src/new/file.ts'], wt, tmp);
    assert.equal(relative.exitCode, 0, relative.error);

    const outside = run(['executor.guard', '--path', path.join(main, 'README.md')], wt, tmp);
    assert.equal(outside.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(outside), ['path']);

    const sibling = run(['executor.guard', '--path', `${wt}-sibling${path.sep}x`], wt, tmp);
    assert.equal(sibling.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(sibling), ['path']);
  });

  test('changes nothing: HEAD, branch, refs and the working tree are as before', (t) => {
    const { tmp, wt } = mkFixture(t);
    const before = [git(['rev-parse', 'HEAD'], wt), git(['show-ref'], wt), git(['status', '--porcelain', '--ignored'], wt)];
    run(['executor.guard', '--expected-base', '0'.repeat(40)], wt, tmp);
    run(['executor.guard'], wt, tmp);
    const now = [git(['rev-parse', 'HEAD'], wt), git(['show-ref'], wt), git(['status', '--porcelain', '--ignored'], wt)];
    assert.deepEqual(now, before);
  });

  test('an unverifiable base branch counts as protected (#3057)', () => {
    const execGit = (args) => {
      if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: 'refs/heads/agent-x\n' };
      if (args[0] === 'rev-parse') return { exitCode: 0, stdout: 'a'.repeat(40) + '\n' };
      return { exitCode: 1, stdout: '' };
    };
    const result = evaluateGuard(
      { projectRoot: '/w' },
      { invokedFrom: '/w' },
      { execGit, protectedStatus: () => ({ isProtected: false, verified: false }) },
    );
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks.filter((c) => !c.ok).map((c) => c.name), ['not-protected']);
  });
});

describe('executor.ledger (#6216): the plan base, recorded once in the worktree', () => {
  test('record stores the base under the worktree\'s own .gsd, outside .git, ignored by git', (t) => {
    const { tmp, main, wt } = mkFixture(t);
    const base = git(['rev-parse', 'HEAD'], wt);
    const res = run(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp);
    assert.equal(res.exitCode, 0, res.error);
    const out = json(res);
    assert.equal(out.recorded, true);
    assert.equal(out.plan_head_before, base);
    assert.equal(out.path, path.join(wt, '.gsd', 'executor-ledger', '02+04.json'));
    assert.equal(JSON.parse(fs.readFileSync(out.path, 'utf8')).branch, 'agent-a1b2c3');

    assert.equal(git(['status', '--porcelain'], wt), '');
    assert.ok(!fs.existsSync(path.join(main, '.gsd')), 'the main checkout is not written');
    const gitDir = git(['rev-parse', '--absolute-git-dir'], wt);
    assert.ok(!fs.readdirSync(gitDir).some((n) => n.startsWith('gsd-plan-head-before')));
  });

  test('a second record keeps the first base; read measures the plan\'s commits', (t) => {
    const { tmp, wt } = mkFixture(t);
    const base = git(['rev-parse', 'HEAD'], wt);
    run(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp);
    commitFile(wt, 'one.txt');
    const again = run(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp);
    assert.equal(json(again).recorded, false);
    assert.equal(json(again).plan_head_before, base);
    commitFile(wt, 'two.txt');

    const read = run(['executor.ledger', 'read', '--phase', '02', '--plan', '04'], wt, tmp);
    assert.equal(read.exitCode, 0, read.error);
    assert.deepEqual(
      { ...json(read), path: undefined },
      { plan_head_before: base, plan_head_after: git(['rev-parse', 'HEAD'], wt), commits: 2, path: undefined },
    );
    const picked = run(['executor.ledger', 'read', '--phase', '02', '--plan', '04', '--pick', 'commits'], wt, tmp);
    assert.equal(picked.output.trim(), '2');
  });

  test('in the main checkout a repeated phase and plan id counts its own commits once the first run is cleared (#6216)', (t) => {
    const { tmp, main } = mkFixture(t);
    const ledger = (action) => run(['executor.ledger', action, '--phase', '01', '--plan', '01'], main, tmp);
    const first = json(ledger('record'));
    for (const name of ['one.txt', 'two.txt', 'three.txt']) commitFile(main, name);
    // Inside one run, a repeated record keeps the first base.
    assert.deepEqual(json(ledger('record')), { ...first, recorded: false });
    assert.equal(json(ledger('read')).commits, 3);
    assert.deepEqual(json(ledger('clear')), { cleared: true, path: first.path });
    assert.ok(!fs.existsSync(first.path));

    // A later milestone's plan of the same id.
    const base = git(['rev-parse', 'HEAD'], main);
    const again = json(ledger('record'));
    assert.equal(again.recorded, true);
    assert.equal(again.plan_head_before, base);
    commitFile(main, 'four.txt');
    assert.equal(json(ledger('read')).commits, 1);
  });

  test('clear with no record succeeds and creates nothing; it refuses and keeps a file that is not the plan\'s record', (t) => {
    const { tmp, wt } = mkFixture(t);
    const args = (action) => ['executor.ledger', action, '--phase', '01', '--plan', '01'];
    const none = run(args('clear'), wt, tmp);
    assert.equal(none.exitCode, 0, none.error);
    assert.equal(json(none).cleared, false);
    assert.ok(!fs.existsSync(path.join(wt, '.gsd')));

    const { path: file } = json(run(args('record'), wt, tmp));
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const content of [JSON.stringify({ ...record, plan: '02' }), JSON.stringify({ ...record, phase: '02' }), 'not json']) {
      fs.writeFileSync(file, content);
      const res = refusal(args('clear'), wt, tmp);
      assert.equal(res.exitCode, 1, content);
      assert.equal(res.reason, 'ledger_record_invalid', content);
      assert.equal(fs.readFileSync(file, 'utf8'), content);
    }
  });

  test('a repeated record writes nothing, so it answers where the ledger cannot be written', (t) => {
    const { wt } = mkFixture(t);
    const record = () => cmdExecutorLedgerRecord({ projectRoot: wt }, wt, '01', '01', false);
    const first = record();
    const write = fs.writeFileSync;
    t.after(() => { fs.writeFileSync = write; });
    fs.writeFileSync = (...args) => {
      if (typeof args[0] === 'string' && args[0].includes('executor-ledger')) throw Object.assign(new Error('stopped'), { code: 'EACCES' });
      return write(...args);
    };
    const again = record();
    assert.equal(again.recorded, false);
    assert.equal(again.plan_head_before, first.plan_head_before);
  });

  test('clear reports a record it cannot remove, and one removed meanwhile is no failure', (t) => {
    const { wt } = mkFixture(t);
    const at = (cmd) => cmd({ projectRoot: wt }, wt, '01', '01', false);
    const { path: file } = at(cmdExecutorLedgerRecord);
    const unlink = fs.unlinkSync;
    t.after(() => { fs.unlinkSync = unlink; });
    const stopWith = (code) => { fs.unlinkSync = () => { throw Object.assign(new Error('stopped'), { code }); }; };

    stopWith('EACCES');
    const res = ledgerRefusal(() => at(cmdExecutorLedgerClear));
    assert.equal(res.payload.reason, 'ledger_io_failed');
    assert.ok(fs.existsSync(file));

    stopWith('ENOENT');
    assert.equal(at(cmdExecutorLedgerClear).cleared, false);
  });

  test('plans are recorded apart', (t) => {
    const { tmp, wt } = mkFixture(t);
    run(['executor.ledger', 'record', '--phase', '02', '--plan', '01'], wt, tmp);
    commitFile(wt, 'plan-01.txt');
    run(['executor.ledger', 'record', '--phase', '02', '--plan', '02'], wt, tmp);
    commitFile(wt, 'plan-02.txt');
    const first = run(['executor.ledger', 'read', '--phase', '02', '--plan', '01', '--pick', 'commits'], wt, tmp);
    const second = run(['executor.ledger', 'read', '--phase', '02', '--plan', '02', '--pick', 'commits'], wt, tmp);
    assert.equal(first.output.trim(), '2');
    assert.equal(second.output.trim(), '1');
  });

  test('read fails when no record exists', (t) => {
    const { tmp, wt } = mkFixture(t);
    const res = refusal(['executor.ledger', 'read', '--phase', '02', '--plan', '04'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_no_record');
  });

  test('read fails when the recorded base is not an ancestor of HEAD', (t) => {
    const { tmp, wt } = mkFixture(t);
    commitFile(wt, 'side.txt');
    run(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp);
    git(['reset', '-q', '--hard', 'HEAD~1'], wt);
    commitFile(wt, 'other.txt');
    const res = refusal(['executor.ledger', 'read', '--phase', '02', '--plan', '04'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_record_invalid');
  });

  test('refuses phase and plan ids that are not plain names, and unknown actions', (t) => {
    const { tmp, wt } = mkFixture(t);
    for (const phase of ['../x', '', 'a/b', '.hidden', 'a+b']) {
      const res = refusal(['executor.ledger', 'record', '--phase', phase, '--plan', '01'], wt, tmp);
      assert.notEqual(res.exitCode, 0, `phase ${JSON.stringify(phase)} must be refused`);
      assert.equal(res.reason, 'usage', `phase ${JSON.stringify(phase)}`);
    }
    assert.ok(!fs.existsSync(path.join(wt, '.gsd', 'executor-ledger')));
    const unknown = refusal(['executor.ledger', 'write', '--phase', '02', '--plan', '01'], wt, tmp);
    assert.notEqual(unknown.exitCode, 0);
    assert.equal(unknown.reason, 'usage');
  });

  test('isLedgerIgnoreFile knows the file record writes, at its exact path only, and says no where it cannot read', (t) => {
    const { tmp, wt } = mkFixture(t);
    const IGNORE = '.gsd/executor-ledger/.gitignore';
    assert.equal(isLedgerIgnoreFile(wt, IGNORE), false, 'no ledger yet');
    assert.equal(run(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp).exitCode, 0);
    assert.equal(isLedgerIgnoreFile(wt, IGNORE), true);
    assert.equal(isLedgerIgnoreFile(wt, '.gitignore'), false);
    assert.equal(isLedgerIgnoreFile(wt, `sub/${IGNORE}`), false);
  });

  test('isLedgerIgnoreFile knows the temporary files record itself writes, when a killed process leaves them', (t) => {
    const { main, wt } = mkFixture(t);
    const dir = path.join(wt, '.gsd', 'executor-ledger');
    // What a process killed before its cleanup leaves: the temporary file is never removed.
    t.mock.method(fs, 'unlinkSync', () => { throw new Error('killed'); });
    captureFdSync(1, () => cmdExecutorLedgerRecord({ projectRoot: main }, wt, '02', '04', false));
    t.mock.restoreAll();
    const left = fs.readdirSync(dir).filter((name) => name !== '.gitignore' && name !== ledgerFileName('02', '04'));
    assert.equal(left.length, 2, `one for the ignore file and one for the record: ${left}`);
    assert.equal(isLedgerIgnoreFile(wt, '.gsd/executor-ledger/.gitignore'), true, `${left}`);
    fs.renameSync(path.join(dir, left[0]), path.join(dir, `${left[0]}0`));
    assert.equal(isLedgerIgnoreFile(wt, '.gsd/executor-ledger/.gitignore'), false, 'a name record does not write is not its own');
    fs.renameSync(path.join(dir, `${left[0]}0`), path.join(dir, left[0].slice(0, -1)));
    assert.equal(isLedgerIgnoreFile(wt, '.gsd/executor-ledger/.gitignore'), false, 'nor is one that is a character short');
  });

  test('ids of 63 and 64 characters are recorded and read back; 65 is refused before anything is written', (t) => {
    const { tmp, wt } = mkFixture(t);
    assert.equal(LEDGER_TOKEN_MAX, 64);
    for (const n of [LEDGER_TOKEN_MAX - 1, LEDGER_TOKEN_MAX]) {
      const id = `p${'1'.repeat(n - 1)}`;
      const rec = run(['executor.ledger', 'record', '--phase', id, '--plan', id], wt, tmp);
      assert.equal(rec.exitCode, 0, `${n}: ${rec.error}`);
      assert.equal(path.basename(json(rec).path), `${id}+${id}.json`);
      const read = run(['executor.ledger', 'read', '--phase', id, '--plan', id, '--pick', 'commits'], wt, tmp);
      assert.equal(read.exitCode, 0, `${n}: ${read.error}`);
      assert.equal(read.output.trim(), '0');
    }
    const long = `p${'1'.repeat(LEDGER_TOKEN_MAX)}`;
    const before = fs.readdirSync(path.join(wt, '.gsd', 'executor-ledger')).sort();
    for (const flags of [['--phase', long, '--plan', '01'], ['--phase', '01', '--plan', long]]) {
      const res = refusal(['executor.ledger', 'record', ...flags], wt, tmp);
      assert.notEqual(res.exitCode, 0, flags.join(' '));
      assert.equal(res.reason, 'usage', flags.join(' '));
    }
    assert.deepEqual(fs.readdirSync(path.join(wt, '.gsd', 'executor-ledger')).sort(), before);
  });

  test('read takes a record of 4095 and 4096 bytes and refuses 4097 bytes and a much larger file', (t) => {
    const { tmp, wt } = mkFixture(t);
    const rec = run(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp);
    assert.equal(rec.exitCode, 0, rec.error);
    const file = json(rec).path;
    const body = fs.readFileSync(file, 'utf8').trimEnd();
    assert.equal(RECORD_MAX_BYTES, 4096);
    // Trailing whitespace keeps the JSON valid, so only the size decides.
    const padTo = (n) => fs.writeFileSync(file, body + ' '.repeat(n - Buffer.byteLength(body)));
    for (const n of [RECORD_MAX_BYTES - 1, RECORD_MAX_BYTES]) {
      padTo(n);
      assert.equal(fs.statSync(file).size, n);
      const read = run(['executor.ledger', 'read', '--phase', '02', '--plan', '04', '--pick', 'commits'], wt, tmp);
      assert.equal(read.exitCode, 0, `${n}: ${read.error}`);
      assert.equal(read.output.trim(), '0');
    }
    for (const n of [RECORD_MAX_BYTES + 1, 1024 * 1024]) {
      padTo(n);
      const read = refusal(['executor.ledger', 'read', '--phase', '02', '--plan', '04'], wt, tmp);
      assert.equal(read.exitCode, 1, String(n));
      assert.equal(read.reason, 'ledger_record_invalid', String(n));
      // record keeps no oversize record either: it refuses rather than overwrite it.
      const again = refusal(['executor.ledger', 'record', '--phase', '02', '--plan', '04'], wt, tmp);
      assert.equal(again.exitCode, 1, String(n));
      assert.equal(again.reason, 'ledger_record_invalid', String(n));
      assert.equal(fs.statSync(file).size, n);
    }
  });
});

/**
 * Behaviours the replaced shell guards were tested for (by extracting the bash from the markdown
 * and running it against mocked `git` / `gsd_run`), re-expressed against the real verb in real
 * git fixtures. Origins: tests/executor-sequential-linked-worktree.test.cjs (#4799),
 * tests/git-base-branch.test.cjs § #3819, tests/worktree-cleanup.test.cjs § #2924.
 */
describe('#4799 / #3819 / #2924 behaviours, now held by executor.guard', () => {
  function writeConfig(main, config) {
    write(path.join(main, '.planning', 'config.json'), `${JSON.stringify(config)}\n`);
  }

  /** A further linked worktree of `main` on `branch`, created from `main`'s HEAD. */
  function addWorktree(tmp, main, branch) {
    const dir = path.join(tmp, `wt-${branch.replace(/[^A-Za-z0-9]/g, '_')}`);
    git(['worktree', 'add', '-q', '-b', branch, dir], main);
    return fs.realpathSync.native(dir);
  }

  // ── #4799: the allow-list follows the dispatch, not the physical worktree ──

  test('#4799 sequential dispatch in a linked worktree still refuses a protected branch', (t) => {
    const { tmp, main } = mkFixture(t);
    writeConfig(main, { git: { protected_branches: ['release/1.0'] } });
    const wt = addWorktree(tmp, main, 'release/1.0');
    const res = run(['executor.guard', '--sequential'], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['not-protected']);
    assert.match(res.error, /FATAL: executor\.guard not-protected: 'release\/1\.0' is a protected\/default branch/);
  });

  for (const [branch, passes] of [
    ['agent-', false],
    ['agent-x', true],
    ['xagent-1', false],
    ['worktree-agent-7', true],
    ['worktree-wf_abc', true],
  ]) {
    test(`#4799 allow-list boundary: isolated worktree on '${branch}' ${passes ? 'passes' : 'is refused'}`, (t) => {
      const { tmp, wt } = mkFixture(t, { agentBranch: branch });
      const preCommit = run(['executor.guard'], wt, tmp);
      const spawn = run(['executor.guard', '--expected-base', git(['rev-parse', 'HEAD'], wt)], wt, tmp);
      for (const res of [preCommit, spawn]) {
        if (passes) {
          assert.equal(res.exitCode, 0, res.error);
        } else {
          assert.equal(res.exitCode, GUARD_EXIT_CODE);
          assert.deepEqual(failed(res), ['agent-namespace']);
        }
      }
    });
  }

  test('#4799 --path given alone on a feature/* linked worktree runs only the path check', (t) => {
    const { tmp, main, wt } = mkFixture(t, { agentBranch: 'feature/phase-48' });
    const inside = path.join(wt, 'src', 'new', 'file.ts');
    const res = run(['executor.guard', '--path', inside], wt, tmp);
    assert.equal(res.exitCode, 0, res.error);
    assert.deepEqual(json(res).checks.map((c) => c.name), ['path']);

    const outside = run(['executor.guard', '--path', path.join(main, 'README.md')], wt, tmp);
    assert.equal(outside.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(json(outside).checks.map((c) => c.name), ['path']);
    assert.deepEqual(failed(outside), ['path']);
  });

  test('--path given alone beside --sequential is refused before any check runs, inside the worktree or out', (t) => {
    const { tmp, main, wt } = mkFixture(t, { agentBranch: 'feature/phase-48' });
    for (const target of [path.join(wt, 'src', 'new', 'file.ts'), path.join(main, 'README.md')]) {
      for (const flags of [['--path', target, '--sequential'], ['--sequential', '--path', target]]) {
        const res = refusal(['executor.guard', ...flags], wt, tmp);
        assert.notEqual(res.exitCode, 0, JSON.stringify(flags));
        assert.notEqual(res.exitCode, GUARD_EXIT_CODE, JSON.stringify(flags));
        assert.equal(res.reason, 'usage', JSON.stringify(flags));
        assert.equal(res.output.trim(), '', JSON.stringify(flags));
      }
    }
  });

  test('#4799 --toplevel on a feature/* linked worktree is the pre-commit check: the namespace applies unless --sequential, also beside --path', (t) => {
    const { tmp, wt } = mkFixture(t, { agentBranch: 'feature/phase-48' });
    const inside = path.join(wt, 'src', 'new', 'file.ts');
    for (const flags of [['--toplevel', wt], ['--toplevel', wt, '--path', inside]]) {
      const isolated = run(['executor.guard', ...flags], wt, tmp);
      assert.equal(isolated.exitCode, GUARD_EXIT_CODE, JSON.stringify(flags));
      assert.deepEqual(failed(isolated), ['agent-namespace'], JSON.stringify(flags));

      const sequential = run(['executor.guard', ...flags, '--sequential'], wt, tmp);
      assert.equal(sequential.exitCode, 0, sequential.error);
      assert.deepEqual(
        json(sequential).checks.map((c) => c.name),
        ['head-attached', 'not-protected', 'toplevel', ...(flags.includes('--path') ? ['path'] : [])],
      );
    }
  });

  test('--path given alone reports the path on a protected branch and on a detached HEAD; step 0 still refuses both', (t) => {
    const { tmp, main } = mkFixture(t);
    const target = path.join(main, 'src', 'x.ts');
    const onMain = run(['executor.guard', '--path', target], main, tmp);
    assert.equal(onMain.exitCode, 0, onMain.error);
    assert.deepEqual(json(onMain).checks.map((c) => c.name), ['path']);
    assert.deepEqual(failed(run(['executor.guard'], main, tmp)), ['not-protected']);

    git(['checkout', '-q', '--detach'], main);
    const detached = run(['executor.guard', '--path', target], main, tmp);
    assert.equal(detached.exitCode, 0, detached.error);
    assert.ok(failed(run(['executor.guard'], main, tmp)).includes('head-attached'));
  });

  test('--path beside --expected-base-alternate, empty or not, runs the branch checks, and base fails without --expected-base', (t) => {
    const { tmp, wt } = mkFixture(t, { agentBranch: 'feature/phase-48' });
    const inside = path.join(wt, 'src', 'x.ts');
    for (const alternate of ['', git(['rev-parse', 'HEAD'], wt)]) {
      const res = run(['executor.guard', '--path', inside, '--expected-base-alternate', alternate], wt, tmp);
      assert.equal(res.exitCode, GUARD_EXIT_CODE, JSON.stringify(alternate));
      assert.deepEqual(json(res).checks.map((c) => c.name), ['head-attached', 'not-protected', 'agent-namespace', 'base', 'path']);
      assert.deepEqual(failed(res), ['agent-namespace', 'base']);
    }
  });

  test('#4799 a main checkout is not subject to the allow-list in either mode', (t) => {
    const { tmp, main } = mkFixture(t);
    git(['checkout', '-q', '-b', 'feature/phase-48'], main);
    for (const extra of [[], ['--sequential']]) {
      const res = run(['executor.guard', ...extra], main, tmp);
      assert.equal(res.exitCode, 0, res.error);
      assert.ok(!json(res).checks.some((c) => c.name === 'agent-namespace'), `no allow-list check with ${JSON.stringify(extra)}`);
    }
  });

  // ── #3819: the pre-commit protected-branch guard ──

  test('#3819 non-worktree on a branch the resolver reports protected (git.protected_branches) halts', (t) => {
    const { tmp, main } = mkFixture(t);
    writeConfig(main, { git: { protected_branches: ['feature-x'] } });
    git(['checkout', '-q', '-b', 'feature-x'], main);
    const res = run(['executor.guard'], main, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['not-protected']);
  });

  test('#6053 the branch settings are those of the workstream --ws names; the ledger and the plan check are declared not to read one', (t) => {
    const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
    assert.deepEqual(['guard', 'automated', 'ledger'].map((v) => CLI_SURFACE[`executor.${v}`].workstreamScoped), [true, false, false]);
    const { tmp, main } = mkFixture(t);
    write(path.join(main, '.planning', 'workstreams', 'api', 'STATE.md'), '# State\n');
    write(path.join(main, '.planning', 'workstreams', 'api', 'config.json'), JSON.stringify({ git: { protected_branches: ['feature-x'] } }));
    git(['checkout', '-q', '-b', 'feature-x'], main);
    const root = run(['executor.guard'], main, tmp);
    assert.equal(root.exitCode, 0, root.error);
    const ws = run(['executor.guard', '--ws=api'], main, tmp);
    assert.equal(ws.exitCode, GUARD_EXIT_CODE, ws.output);
    assert.deepEqual(failed(ws), ['not-protected']);
    // From a linked worktree without `.planning/`, as an isolated executor runs it.
    const wt = addWorktree(tmp, main, 'agent-ws');
    write(path.join(main, '.planning', 'workstreams', 'api', 'config.json'), JSON.stringify({ git: { protected_branches: ['agent-ws'] } }));
    assert.equal(run(['executor.guard'], wt, tmp).exitCode, 0);
    assert.deepEqual(failed(run(['executor.guard', '--ws=api'], wt, tmp)), ['not-protected']);
  });

  test('#3819 non-worktree on an unprotected branch passes', (t) => {
    const { tmp, main } = mkFixture(t);
    git(['checkout', '-q', '-b', 'feature-x'], main);
    const res = run(['executor.guard'], main, tmp);
    assert.equal(res.exitCode, 0, res.error);
    assert.equal(json(res).ok, true);
  });

  test('#3819 worktree on a protected branch halts on the protected check, reported before the allow-list check', (t) => {
    const { tmp, main } = mkFixture(t);
    writeConfig(main, { git: { protected_branches: ['release/1.0'] } });
    const wt = addWorktree(tmp, main, 'release/1.0');
    const res = run(['executor.guard'], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['not-protected', 'agent-namespace']);
  });

  test('#3819 worktree on a protected branch inside the agent namespace still halts (protection does not depend on the allow-list)', (t) => {
    const { tmp, main } = mkFixture(t);
    writeConfig(main, { git: { protected_branches: ['agent-hot'] } });
    const wt = addWorktree(tmp, main, 'agent-hot');
    const res = run(['executor.guard'], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['not-protected']);
  });

  test('#3819 detached HEAD in a main checkout halts', (t) => {
    const { tmp, main } = mkFixture(t);
    git(['checkout', '-q', '--detach'], main);
    const res = run(['executor.guard'], main, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.ok(failed(res).includes('head-attached'));
    assert.match(res.error, /FATAL: executor\.guard head-attached: HEAD is detached/);
  });

  test('#3819 git.allow_default_branch_commits lets a main checkout commit on the default branch; a listed branch stays protected', (t) => {
    const { tmp, main } = mkFixture(t);
    writeConfig(main, { git: { allow_default_branch_commits: true } });
    const allowed = run(['executor.guard'], main, tmp);
    assert.equal(allowed.exitCode, 0, allowed.error);

    writeConfig(main, { git: { allow_default_branch_commits: true, protected_branches: ['main'] } });
    const listed = run(['executor.guard'], main, tmp);
    assert.equal(listed.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(listed), ['not-protected']);
  });

  test('#6878 in a sub-repository the default branch is the checkout\'s own, the config the project root\'s', (t) => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-sub-')));
    t.after(() => cleanup(tmp));
    const parent = path.join(tmp, 'parent');
    const api = path.join(parent, 'api');
    fs.mkdirSync(api, { recursive: true });
    writeConfig(parent, { planning: { sub_repos: ['api'] }, git: { protected_branches: ['hot'] } });
    git(['init', '-q', '-b', 'main'], parent);
    git(['add', '.planning'], parent);
    git(['commit', '-q', '-m', 'planning'], parent);
    git(['init', '-q', '-b', 'master'], api);
    commitFile(api, 'README.md');

    const onDefault = run(['executor.guard'], api, tmp);
    assert.equal(onDefault.exitCode, GUARD_EXIT_CODE, onDefault.output);
    assert.deepEqual(failed(onDefault), ['not-protected']);

    git(['checkout', '-q', '-b', 'hot'], api);
    const listed = run(['executor.guard'], api, tmp);
    assert.equal(listed.exitCode, GUARD_EXIT_CODE, listed.output);
    assert.deepEqual(failed(listed), ['not-protected']);

    git(['checkout', '-q', '-b', 'feature/x'], api);
    const topic = run(['executor.guard'], api, tmp);
    assert.equal(topic.exitCode, 0, topic.error);
  });

  // ── #2924: the spawn-time worktree_branch_check ──

  test('#2924 spawn-time guard refuses a detached HEAD at the expected base', (t) => {
    const { tmp, wt } = mkFixture(t);
    const base = git(['rev-parse', 'HEAD'], wt);
    git(['checkout', '-q', '--detach'], wt);
    const res = run(['executor.guard', '--expected-base', base, '--expected-base-alternate', ''], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.ok(failed(res).includes('head-attached'));
    assert.ok(failed(res).includes('agent-namespace'));
    assert.ok(!failed(res).includes('base'), 'HEAD is still at the expected base');
  });

  test('#2924 spawn-time guard refuses main (the default branch) as the agent branch', (t) => {
    const { tmp, main } = mkFixture(t);
    const base = git(['rev-parse', 'HEAD'], main);
    const res = run(['executor.guard', '--expected-base', base, '--expected-base-alternate', ''], main, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['not-protected', 'agent-namespace']);
  });

  for (const branch of ['master', 'develop', 'trunk', 'release/x']) {
    test(`#2924 spawn-time guard refuses '${branch}' as the agent branch`, (t) => {
      const { tmp, main } = mkFixture(t);
      const wt = addWorktree(tmp, main, branch);
      const base = git(['rev-parse', 'HEAD'], wt);
      const res = run(['executor.guard', '--expected-base', base, '--expected-base-alternate', ''], wt, tmp);
      assert.equal(res.exitCode, GUARD_EXIT_CODE);
      assert.deepEqual(failed(res), ['not-protected', 'agent-namespace']);
      assert.match(res.error, /is a protected branch/);
      assert.match(res.error, /is not in the agent-\* \/ worktree-agent-\* \/ worktree-wf_\* namespace/);
    });
  }
});

describe('#6216: layouts, path resolution and ledger confinement', () => {
  function unprotected(t, dir, branch) {
    git(['checkout', '-q', '-b', branch], dir);
    return dir;
  }

  test('a --separate-git-dir checkout (.git is a file) requires the agent namespace unless --sequential', (t) => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-sep-')));
    t.after(() => cleanup(tmp));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main', '--separate-git-dir', path.join(tmp, 'repo.git')], repo);
    commitFile(repo, 'README.md');
    unprotected(t, repo, 'feature/login');
    assert.ok(fs.lstatSync(path.join(repo, '.git')).isFile());
    const isolated = run(['executor.guard'], repo, tmp);
    assert.equal(isolated.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(isolated), ['agent-namespace']);
    assert.equal(run(['executor.guard', '--sequential'], repo, tmp).exitCode, 0);
  });

  test("a bare repository's first worktree requires the agent namespace unless --sequential", (t) => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-bare-')));
    t.after(() => cleanup(tmp));
    const seed = path.join(tmp, 'seed');
    fs.mkdirSync(seed);
    git(['init', '-q', '-b', 'main'], seed);
    commitFile(seed, 'README.md');
    git(['clone', '-q', '--bare', seed, path.join(tmp, 'bare.git')], tmp);
    const first = path.join(tmp, 'first');
    git(['worktree', 'add', '-q', '-b', 'feature/first', first, 'main'], path.join(tmp, 'bare.git'));
    const isolated = run(['executor.guard'], first, tmp);
    assert.equal(isolated.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(isolated), ['agent-namespace']);
    assert.equal(run(['executor.guard', '--sequential'], first, tmp).exitCode, 0);
  });

  test('--path refuses a dangling link pointing outside, and a path below a regular file', (t) => {
    const { tmp, wt } = mkFixture(t);
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(path.join(outside, 'not-yet.txt'), path.join(wt, 'dangling'));
    const dangling = run(['executor.guard', '--path', path.join(wt, 'dangling')], wt, tmp);
    assert.equal(dangling.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(dangling), ['path']);

    write(path.join(wt, 'regular.txt'), 'x\n');
    const below = run(['executor.guard', '--path', 'regular.txt/child'], wt, tmp);
    assert.equal(below.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(below), ['path']);
  });

  test('--path resolves a link before its .. segment, and reads ..cache as a name', (t) => {
    const { tmp, wt } = mkFixture(t);
    const outside = path.join(tmp, 'outside', 'deep');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(wt, 'linkdir'));
    const viaLink = run(['executor.guard', '--path', 'linkdir/../r.txt'], wt, tmp);
    assert.equal(viaLink.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(viaLink), ['path']);

    const dotted = run(['executor.guard', '--path', '..cache/new.txt'], wt, tmp);
    assert.equal(dotted.exitCode, 0, dotted.error);
  });

  test('on Windows a path names the same place in another letter case; the drive root and the parent stay outside', { skip: process.platform !== 'win32' }, (t) => {
    const { tmp, wt } = mkFixture(t);
    const target = path.join(wt, 'src', 'new', 'file.ts');
    const swapFirst = (p) => (p[0] === p[0].toUpperCase() ? p[0].toLowerCase() : p[0].toUpperCase()) + p.slice(1);
    for (const spelled of [swapFirst(target), target.toLowerCase(), target.toUpperCase()]) {
      const res = run(['executor.guard', '--path', spelled], wt, tmp);
      assert.equal(res.exitCode, 0, `${spelled}: ${res.error}`);
    }
    const fromLowerCwd = run(['executor.guard', '--path', 'src/new/file.ts'], wt.toLowerCase(), tmp);
    assert.equal(fromLowerCwd.exitCode, 0, fromLowerCwd.error);

    const driveRoot = path.parse(wt).root;
    for (const outside of [driveRoot, swapFirst(driveRoot), path.dirname(wt), path.dirname(wt).toLowerCase(), '..']) {
      const res = run(['executor.guard', '--path', outside], wt, tmp);
      assert.equal(res.exitCode, GUARD_EXIT_CODE, outside);
      assert.deepEqual(failed(res), ['path'], outside);
    }

    for (const root of [wt.toLowerCase(), swapFirst(wt)]) {
      const res = run(['executor.guard', '--toplevel', root], wt, tmp);
      assert.equal(res.exitCode, 0, `${root}: ${res.error}`);
    }
    const elsewhere = run(['executor.guard', '--toplevel', path.dirname(wt).toLowerCase()], wt, tmp);
    assert.equal(elsewhere.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(elsewhere), ['toplevel']);
  });

  test('--path on POSIX refuses a sibling directory named as the worktree plus a backslash', { skip: process.platform === 'win32' }, (t) => {
    const { tmp, wt } = mkFixture(t);
    const sibling = `${wt}\\x`;
    fs.mkdirSync(sibling);
    const res = run(['executor.guard', '--path', `${sibling}/new.txt`], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['path']);
  });

  test('--path on Linux and macOS refuses the worktree root spelled in another letter case', { skip: process.platform === 'win32' }, (t) => {
    const { tmp, wt } = mkFixture(t);
    const otherCase = path.join(path.dirname(wt), path.basename(wt).toUpperCase(), 'new.txt');
    const res = run(['executor.guard', '--path', otherCase], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['path']);
  });

  test('--path on Linux and macOS: a directory below the root in another letter case is inside; the filesystem root and the parent stay outside', { skip: process.platform === 'win32' }, (t) => {
    const { tmp, wt } = mkFixture(t);
    fs.mkdirSync(path.join(wt, 'src'));
    const below = run(['executor.guard', '--path', path.join(wt, 'SRC', 'new.txt')], wt, tmp);
    assert.equal(below.exitCode, 0, below.error);

    for (const outside of ['/', '/new.txt', path.dirname(wt), path.join(path.dirname(wt), 'new.txt'), '..']) {
      const res = run(['executor.guard', '--path', outside], wt, tmp);
      assert.equal(res.exitCode, GUARD_EXIT_CODE, outside);
      assert.deepEqual(failed(res), ['path'], outside);
    }
  });

  test('record refuses a linked .gsd/executor-ledger and writes nothing through it', (t) => {
    const { tmp, wt } = mkFixture(t);
    const escaped = path.join(tmp, 'escaped');
    fs.mkdirSync(escaped);
    fs.mkdirSync(path.join(wt, '.gsd'));
    fs.symlinkSync(escaped, path.join(wt, '.gsd', 'executor-ledger'));
    const res = refusal(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_path_unsafe');
    assert.deepEqual(fs.readdirSync(escaped), []);
  });

  test('read refuses a record that is a link', (t) => {
    const { tmp, wt } = mkFixture(t);
    run(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    const dir = path.join(wt, '.gsd', 'executor-ledger');
    const elsewhere = path.join(tmp, 'elsewhere.json');
    fs.copyFileSync(path.join(dir, '01+01.json'), elsewhere);
    fs.unlinkSync(path.join(dir, '01+01.json'));
    fs.symlinkSync(elsewhere, path.join(dir, '01+01.json'));
    const res = refusal(['executor.ledger', 'read', '--phase', '01', '--plan', '01'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_record_invalid');
  });

  test('record leaves a tracked .gsd/.gitignore untouched and stays out of git status, even under a negation', (t) => {
    const { tmp, wt } = mkFixture(t);
    write(path.join(wt, '.gsd', '.gitignore'), '!/executor-ledger/\n');
    git(['add', '.gsd/.gitignore'], wt);
    git(['commit', '-q', '-m', 'track gsd ignore'], wt);
    const res = run(['executor.ledger', 'record', '--phase', '02', '--plan', '05'], wt, tmp);
    assert.equal(res.exitCode, 0, res.error);
    assert.equal(git(['status', '--porcelain', '--untracked-files=all'], wt), '');
  });

  test('distinct phase/plan pairs never share a record', (t) => {
    const { tmp, wt } = mkFixture(t);
    const first = run(['executor.ledger', 'record', '--phase', 'a-b', '--plan', 'c'], wt, tmp);
    commitFile(wt, 'between.txt');
    const second = run(['executor.ledger', 'record', '--phase', 'a', '--plan', 'b-c'], wt, tmp);
    assert.equal(json(first).recorded, true);
    assert.equal(json(second).recorded, true);
    assert.notEqual(json(first).plan_head_before, json(second).plan_head_before);
  });

  test('a left-behind temporary file stays out of git status and every action, and record and read remove no record', (t) => {
    const { tmp, wt } = mkFixture(t);
    const dir = path.join(wt, '.gsd', 'executor-ledger');
    const verb = (action, plan) => run(['executor.ledger', action, '--phase', '01', '--plan', plan], wt, tmp);
    assert.equal(verb('record', '01').exitCode, 0);
    // What a process killed between writing the temporary file and removing it leaves behind.
    const left = path.join(dir, '.tmp-99999-000000000000');
    fs.writeFileSync(left, 'not a record');
    commitFile(wt, 'next.txt');
    assert.equal(json(verb('record', '02')).recorded, true);
    assert.equal(json(verb('read', '01')).commits, 1);
    assert.equal(json(verb('read', '02')).commits, 0);
    assert.equal(json(verb('record', '01')).recorded, false);
    assert.equal(fs.readFileSync(left, 'utf8'), 'not a record');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.gitignore', '.tmp-99999-000000000000', '01+01.json', '01+02.json']);
    assert.equal(json(verb('clear', '01')).cleared, true);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.gitignore', '.tmp-99999-000000000000', '01+02.json'], 'clear removes that plan\'s record and nothing else');
    assert.equal(git(['status', '--porcelain', '--untracked-files=all'], wt), '');
  });

  test('read refuses a recorded base that is not a commit (a tag object)', (t) => {
    const { tmp, wt } = mkFixture(t);
    run(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    git(['tag', '-a', '-m', 'annotated', 'v-test'], wt);
    const tagObject = git(['rev-parse', 'v-test'], wt);
    const file = path.join(wt, '.gsd', 'executor-ledger', '01+01.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...record, plan_head_before: tagObject }));
    const res = refusal(['executor.ledger', 'read', '--phase', '01', '--plan', '01'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_record_invalid');
  });

  test('the base-branch resolver is not consulted at spawn time or on a detached HEAD', () => {
    const commit = 'a'.repeat(40);
    const layout = (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { exitCode: 0, stdout: '/w\n' };
      if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return { exitCode: 0, stdout: '/w/.git\n/w/.git\n/w\n' };
      if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${commit}\n` };
      return null;
    };
    const attachedGit = (args) => layout(args) ?? (args[0] === 'symbolic-ref' ? { exitCode: 0, stdout: 'refs/heads/agent-x\n' } : { exitCode: 1, stdout: '' });
    const detachedGit = (args) => layout(args) ?? { exitCode: 1, stdout: '' };
    const protectedStatus = () => { throw new Error('resolver must not be called'); };
    const deps = (execGit) => ({ execGit, protectedStatus, realpath: (p) => p });

    const spawn = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w', expectedBase: commit }, deps(attachedGit));
    assert.equal(spawn.ok, true, JSON.stringify(spawn.checks));

    const detached = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, deps(detachedGit));
    assert.deepEqual(detached.checks.filter((c) => !c.ok).map((c) => c.name), ['head-attached', 'not-protected']);
    assert.equal(detached.checks.find((c) => c.name === 'not-protected').detail, 'no branch to test');
  });
});

describe('#6216: separators, layouts, ledger ignore file, fail-closed exit', () => {
  test('--path on POSIX treats a backslash as part of a name, so a link named a\\b is followed', { skip: process.platform === 'win32' }, (t) => {
    const { tmp, wt } = mkFixture(t);
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    write(path.join(outside, 'secret.txt'), 'x\n');
    fs.symlinkSync(outside, path.join(wt, 'a\\b'));
    const res = run(['executor.guard', '--path', 'a\\b/secret.txt'], wt, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['path']);
  });

  test('--path refuses `.` and a trailing separator below a regular file', (t) => {
    const { tmp, wt } = mkFixture(t);
    write(path.join(wt, 'regular.txt'), 'x\n');
    for (const p of ['regular.txt/.', 'regular.txt/']) {
      const res = run(['executor.guard', '--path', p], wt, tmp);
      assert.equal(res.exitCode, GUARD_EXIT_CODE, p);
      assert.deepEqual(failed(res), ['path'], p);
    }
    fs.mkdirSync(path.join(wt, 'sub'));
    assert.equal(run(['executor.guard', '--path', 'sub/.'], wt, tmp).exitCode, 0);
  });

  test('a .git that is a link to a gitdir file still requires the agent namespace', (t) => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-gitlink-')));
    t.after(() => cleanup(tmp));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main', '--separate-git-dir', path.join(tmp, 'repo.git')], repo);
    commitFile(repo, 'README.md');
    git(['checkout', '-q', '-b', 'feature/x'], repo);
    fs.renameSync(path.join(repo, '.git'), path.join(tmp, 'gitfile'));
    fs.symlinkSync(path.join(tmp, 'gitfile'), path.join(repo, '.git'));
    const res = run(['executor.guard'], repo, tmp);
    assert.equal(res.exitCode, GUARD_EXIT_CODE);
    assert.deepEqual(failed(res), ['agent-namespace']);
  });

  test('record reports an executor-ledger/.gitignore it cannot read as a failed read', {
    skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0),
  }, (t) => {
    const { tmp, wt } = mkFixture(t);
    const ignore = path.join(wt, '.gsd', 'executor-ledger', '.gitignore');
    write(ignore, '*\n');
    fs.chmodSync(ignore, 0o000);
    const res = refusal(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_io_failed');
    assert.ok(!fs.existsSync(path.join(wt, '.gsd', 'executor-ledger', '01+01.json')));
  });

  test('a record read whose descriptor fails to close keeps the refusal it was making', (t) => {
    const { wt } = mkFixture(t);
    cmdExecutorLedgerRecord({ projectRoot: wt }, wt, '01', '01', false);
    const file = path.join(wt, '.gsd', 'executor-ledger', '01+01.json');
    fs.writeFileSync(file, ' '.repeat(RECORD_MAX_BYTES + 1));
    const close = fs.closeSync;
    t.after(() => { fs.closeSync = close; });
    fs.closeSync = (fd) => {
      close(fd);
      throw Object.assign(new Error('close failed'), { code: 'EIO' });
    };
    const res = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: wt }, wt, '01', '01', false));
    fs.closeSync = close;
    assert.equal(res.code, 1);
    assert.equal(res.payload.reason, 'ledger_record_invalid');
  });

  test('record refuses an executor-ledger/.gitignore that does not ignore everything', (t) => {
    const { tmp, wt } = mkFixture(t);
    const ignore = path.join(wt, '.gsd', 'executor-ledger', '.gitignore');
    // An exception after `*` re-includes the file it names, so git would show that record. git splits
    // lines at LF alone, so a `*` after a CR is part of the comment before it.
    for (const content of ['', '*\n!/01+01.json\n', '*\n!*.json\r\n', '# ledger\r*\n']) {
      write(ignore, content);
      const res = refusal(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
      assert.equal(res.exitCode, 1, JSON.stringify(content));
      assert.equal(res.reason, 'ledger_path_unsafe', JSON.stringify(content));
      assert.ok(!fs.existsSync(path.join(wt, '.gsd', 'executor-ledger', '01+01.json')), JSON.stringify(content));
    }
  });

  test('a record stopped while it writes the ignore file leaves none half-written, and the next record succeeds (#6216)', (t) => {
    const { wt } = mkFixture(t);
    const dir = path.join(wt, '.gsd', 'executor-ledger');
    const record = () => cmdExecutorLedgerRecord({ projectRoot: wt }, wt, '01', '01', false);
    // The first file `record` writes is created and then never filled, as when the process is killed there.
    const write = fs.writeFileSync;
    t.after(() => { fs.writeFileSync = write; });
    fs.writeFileSync = (file, _body, options) => {
      write(file, '', options);
      throw Object.assign(new Error('stopped'), { code: 'EIO' });
    };
    const res = ledgerRefusal(record);
    fs.writeFileSync = write;
    assert.equal(res.payload.reason, 'ledger_io_failed');
    assert.ok(!fs.existsSync(path.join(dir, '.gitignore')), 'no empty ignore file is left to refuse the next record');

    assert.equal(record().recorded, true);
    assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '*\n');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.gitignore', '01+01.json']);
  });

  test('record accepts an executor-ledger/.gitignore git reads as ignoring everything, and git status agrees', (t) => {
    const { tmp, wt } = mkFixture(t);
    const dir = path.join(wt, '.gsd', 'executor-ledger');
    const ignore = path.join(dir, '.gitignore');
    ['*\r\n', '# ledger\n*\n', '\uFEFF*\n'].forEach((content, i) => {
      write(ignore, content);
      const res = run(['executor.ledger', 'record', '--phase', '01', '--plan', `0${i + 1}`], wt, tmp);
      assert.equal(res.exitCode, 0, `${JSON.stringify(content)}: ${res.error}`);
      assert.equal(git(['status', '--porcelain', '--untracked-files=all'], wt), '', JSON.stringify(content));
    });
  });

  test('an unreadable git layout requires the agent namespace', () => {
    const execGit = (args) => {
      if (args[1] === '--show-toplevel') return { exitCode: 0, stdout: '/w\n' };
      if (args[1] === '--absolute-git-dir') return { exitCode: 128, stdout: '' };
      if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: 'refs/heads/feature/x\n' };
      if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${'b'.repeat(40)}\n` };
      return { exitCode: 1, stdout: '' };
    };
    const result = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, {
      execGit,
      protectedStatus: () => ({ isProtected: false, verified: true }),
      realpath: (p) => p,
    });
    assert.deepEqual(result.checks.filter((c) => !c.ok).map((c) => c.name), ['agent-namespace']);
  });

  test('a check that throws exits 42, not 1', () => {
    const lines = [];
    assert.throws(
      () => cmdExecutorGuard({ projectRoot: '/w' }, { invokedFrom: '/w', path: 42 }, false, {
        execGit: () => ({ exitCode: 0, stdout: '/w\n' }),
        realpath: (p) => p,
        writeDiagnostic: (l) => lines.push(l),
      }),
      (err) => err && err.code === GUARD_EXIT_CODE,
    );
    assert.match(lines.join(''), /FATAL: executor\.guard: the checks could not run/);
  });

  test('a git dir that is not the common dir requires the agent namespace, with no .git file', () => {
    const execGit = (args) => {
      if (args[1] === '--show-toplevel') return { exitCode: 0, stdout: '/nonexistent-6216/w\n' };
      if (args[1] === '--absolute-git-dir') return { exitCode: 0, stdout: '/g/worktrees/w\n/g\n/nonexistent-6216/w\n' };
      if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: 'refs/heads/feature/x\n' };
      if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${'c'.repeat(40)}\n` };
      return { exitCode: 1, stdout: '' };
    };
    const result = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, {
      execGit,
      protectedStatus: () => ({ isProtected: false, verified: true }),
      realpath: (p) => p,
    });
    assert.deepEqual(result.checks.filter((c) => !c.ok).map((c) => c.name), ['agent-namespace']);
  });

  test('the layout answer is trimmed after the trailing top level is taken off it', () => {
    const execGit = (args) => {
      if (args[1] === '--show-toplevel') return { exitCode: 0, stdout: '/nonexistent-6216/w' };
      if (args[1] === '--absolute-git-dir') return { exitCode: 0, stdout: '/g\n/g \n/nonexistent-6216/w' };
      if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: 'refs/heads/feature/x\n' };
      if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${'c'.repeat(40)}\n` };
      return { exitCode: 1, stdout: '' };
    };
    const result = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, {
      execGit,
      protectedStatus: () => ({ isProtected: false, verified: true }),
      realpath: (p) => p,
    });
    assert.deepEqual(result.checks.map((c) => c.name), ['head-attached', 'not-protected']);
  });

  test('--expected-base-alternate without --expected-base is refused, empty or not', (t) => {
    const { tmp, wt } = mkFixture(t);
    for (const alternate of [git(['rev-parse', 'HEAD'], wt), '']) {
      const res = run(['executor.guard', '--expected-base-alternate', alternate], wt, tmp);
      assert.equal(res.exitCode, GUARD_EXIT_CODE, JSON.stringify(alternate));
      assert.deepEqual(failed(res), ['base'], JSON.stringify(alternate));
    }
  });

  test('record refuses a linked .gsd', (t) => {
    const { tmp, wt } = mkFixture(t);
    const escaped = path.join(tmp, 'escaped-gsd');
    fs.mkdirSync(escaped);
    fs.symlinkSync(escaped, path.join(wt, '.gsd'));
    const res = refusal(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_path_unsafe');
    assert.deepEqual(fs.readdirSync(escaped), []);
  });

  test('record run inside a bare repository refuses as outside a git worktree', (t) => {
    const { tmp, main } = mkFixture(t);
    const bare = path.join(tmp, 'bare.git');
    git(['clone', '-q', '--bare', main, bare], tmp);
    const res = refusal(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], bare, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'not_git_repo');
    assert.ok(!fs.existsSync(path.join(bare, '.gsd')));
  });

  test("read refuses a record whose own phase and plan are another plan's", (t) => {
    const { tmp, wt } = mkFixture(t);
    run(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    const file = path.join(wt, '.gsd', 'executor-ledger', '01+01.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...record, plan: '02' }));
    const res = refusal(['executor.ledger', 'read', '--phase', '01', '--plan', '01'], wt, tmp);
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, 'ledger_record_invalid');
  });

  test('read refuses a linked .gsd as record does, with or without a ledger below it', (t) => {
    const { tmp, wt } = mkFixture(t);
    const readArgs = ['executor.ledger', 'read', '--phase', '01', '--plan', '01'];
    // A real .gsd with no ledger below it has no record.
    fs.mkdirSync(path.join(wt, '.gsd'));
    assert.equal(refusal(readArgs, wt, tmp).reason, 'ledger_no_record');
    cleanup(path.join(wt, '.gsd'));

    const escaped = path.join(tmp, 'escaped-gsd');
    fs.mkdirSync(escaped);
    fs.symlinkSync(escaped, path.join(wt, '.gsd'));
    const empty = refusal(readArgs, wt, tmp);
    assert.equal(empty.exitCode, 1);
    assert.equal(empty.reason, 'ledger_path_unsafe');
    fs.mkdirSync(path.join(escaped, 'executor-ledger'));
    const below = refusal(readArgs, wt, tmp);
    assert.equal(below.exitCode, 1);
    assert.equal(below.reason, 'ledger_path_unsafe');
    assert.deepEqual(fs.readdirSync(path.join(escaped, 'executor-ledger')), []);
  });

  test("read refuses a record whose branch or recorded_at is not what a record writes", (t) => {
    const { tmp, wt } = mkFixture(t);
    const readArgs = ['executor.ledger', 'read', '--phase', '01', '--plan', '01'];
    run(['executor.ledger', 'record', '--phase', '01', '--plan', '01'], wt, tmp);
    const file = path.join(wt, '.gsd', 'executor-ledger', '01+01.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(run(readArgs, wt, tmp).exitCode, 0, 'the record as written reads back');
    // A detached HEAD records an empty branch.
    fs.writeFileSync(file, JSON.stringify({ ...record, branch: '' }));
    assert.equal(run(readArgs, wt, tmp).exitCode, 0, 'an empty branch reads back');

    const { branch: _branch, ...noBranch } = record;
    const { recorded_at: _recordedAt, ...noRecordedAt } = record;
    const bad = [
      noBranch, noRecordedAt,
      { ...record, branch: {} }, { ...record, branch: 7 }, { ...record, branch: null },
      { ...record, recorded_at: 123 }, { ...record, recorded_at: 'yesterday' },
      { ...record, recorded_at: '2026-12-18' }, { ...record, recorded_at: '2026-12-18T09:13:31Z' },
      { ...record, recorded_at: '2026-02-30T00:00:00.000Z' },
    ];
    for (const body of bad) {
      fs.writeFileSync(file, JSON.stringify(body));
      const res = refusal(readArgs, wt, tmp);
      assert.equal(res.exitCode, 1, JSON.stringify(body));
      assert.equal(res.reason, 'ledger_record_invalid', JSON.stringify(body));
    }
  });
});

describe('#6216: seams and properties', () => {
  test('the module exports its landing resolver and no containment predicate of its own', () => {
    assert.equal(typeof guardModule.resolveLanding, 'function');
    assert.equal(guardModule.isContained, undefined);
  });

  /** A main-checkout layout at `root`, on an unprotected branch. */
  function stubGit(root, seen = []) {
    return (args, opts) => {
      seen.push(opts);
      if (args[1] === '--show-toplevel') return { exitCode: 0, stdout: `${root}\n` };
      if (args[1] === '--absolute-git-dir') return { exitCode: 0, stdout: `${root}/.git\n${root}/.git\n${root}\n` };
      if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: 'refs/heads/feature/x\n' };
      return { exitCode: 0, stdout: `${'d'.repeat(40)}\n` };
    };
  }
  const unprotectedStatus = () => ({ isProtected: false, verified: true });

  test('executor.guard hands the git seam a cwd and no timeout of its own', () => {
    const seen = [];
    const result = evaluateGuard(
      { projectRoot: '/w' },
      { invokedFrom: '/w' },
      { execGit: stubGit('/w', seen), protectedStatus: unprotectedStatus, realpath: (p) => p },
    );
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.equal(seen.length, 4, 'the two layout reads, the branch read and the HEAD read');
    for (const opts of seen) assert.deepEqual(opts, { cwd: '/w' });
  });

  /** stubGit, with the calls whose first two words are `stopWhen` stopped by the seam's timeout. */
  function stoppingGit(root, stopWhen) {
    const base = stubGit(root);
    return (args, opts) => (stopWhen.includes(args.slice(0, 2).join(' '))
      ? { exitCode: 1, stdout: '', stderr: '', timedOut: true, signal: 'SIGTERM' }
      : base(args, opts));
  }

  test('a timed-out worktree read is named as a timeout, not as a directory outside a git worktree', () => {
    const lines = [];
    assert.throws(
      () => cmdExecutorGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, false, {
        execGit: stoppingGit('/w', ['rev-parse --show-toplevel']),
        protectedStatus: unprotectedStatus,
        realpath: (p) => p,
        writeDiagnostic: (l) => lines.push(l),
      }),
      (err) => err && err.code === GUARD_EXIT_CODE,
    );
    const fatal = lines.join('');
    assert.match(fatal, /FATAL: executor\.guard head-attached: .*'git rev-parse --show-toplevel' timed out/);
    assert.doesNotMatch(fatal, /is not inside a git worktree/);
  });

  test('a worktree read git fails for another reason is not reported as a directory outside a git worktree', () => {
    const base = stubGit('/w');
    const at = (stderr) => evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, {
      execGit: (args, opts) => (args.slice(0, 2).join(' ') === 'rev-parse --show-toplevel'
        ? { exitCode: 128, stdout: '', stderr, timedOut: false, signal: null }
        : base(args, opts)),
      protectedStatus: unprotectedStatus,
      realpath: (p) => p,
    }).checks.find((c) => c.name === 'head-attached');
    const outside = at('fatal: not a git repository (or any of the parent directories): .git');
    assert.equal(outside.ok, false);
    assert.equal(outside.detail, '/w is not inside a git worktree');
    assert.equal(at('fatal: this operation must be run in a work tree').detail, '/w is not inside a git worktree');
    const dubious = at("fatal: detected dubious ownership in repository at '/w'");
    assert.equal(dubious.ok, false);
    assert.equal(dubious.detail, 'the worktree of /w could not be read: git rev-parse --show-toplevel failed');
  });

  test('a timed-out HEAD read is named in each check it fails', () => {
    const result = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, {
      execGit: stoppingGit('/w', ['symbolic-ref --quiet']),
      protectedStatus: unprotectedStatus,
      realpath: (p) => p,
    });
    const failedChecks = result.checks.filter((c) => !c.ok);
    assert.deepEqual(failedChecks.map((c) => c.name), ['head-attached', 'not-protected']);
    for (const c of failedChecks) assert.match(c.detail, /'git symbolic-ref --quiet HEAD' timed out/, c.name);
    assert.doesNotMatch(failedChecks[0].detail, /detached/);
    assert.ok(result.checks.filter((c) => c.ok).every((c) => !/timed out/.test(c.detail)));
  });

  test('a stopped git read is named only on the failed checks that read it', () => {
    // The layout read stops: agent-namespace (which needs the layout) names it; the toplevel and
    // path checks, which fail on their own, do not.
    const layout = evaluateGuard(
      { projectRoot: '/w' },
      { invokedFrom: '/w', toplevel: '/other-6216', path: '/elsewhere-6216/x' },
      { execGit: stoppingGit('/w', ['rev-parse --absolute-git-dir']), protectedStatus: unprotectedStatus, realpath: (p) => p },
    );
    const byName = Object.fromEntries(layout.checks.map((c) => [c.name, c]));
    assert.deepEqual(layout.checks.filter((c) => !c.ok).map((c) => c.name), ['agent-namespace', 'toplevel', 'path']);
    assert.match(byName['agent-namespace'].detail, /'git rev-parse --absolute-git-dir --git-common-dir --show-toplevel' timed out/);
    for (const name of ['toplevel', 'path']) assert.doesNotMatch(byName[name].detail, /timed out/, name);

    // The HEAD read stops: head-attached and base (which compares HEAD) name it; the path check does not.
    const stubbed = stoppingGit('/w', []);
    const headStopped = evaluateGuard(
      { projectRoot: '/w' },
      { invokedFrom: '/w', expectedBase: 'b'.repeat(40), path: '/elsewhere-6216/x' },
      {
        execGit: (args, opts) => (args[0] === 'symbolic-ref'
          ? { exitCode: 0, stdout: 'refs/heads/agent-6216\n' }
          : args[1] === '--verify'
            ? { exitCode: 1, stdout: '', timedOut: true, signal: 'SIGTERM' }
            : stubbed(args, opts)),
        protectedStatus: unprotectedStatus,
        realpath: (p) => p,
      },
    );
    const h = Object.fromEntries(headStopped.checks.map((c) => [c.name, c]));
    assert.deepEqual(headStopped.checks.filter((c) => !c.ok).map((c) => c.name), ['head-attached', 'base', 'path']);
    assert.match(h['head-attached'].detail, /^HEAD could not be read: 'git rev-parse --verify --quiet HEAD' timed out$/);
    assert.match(h.base.detail, /'git rev-parse --verify --quiet HEAD' timed out/);
    assert.doesNotMatch(h.path.detail, /timed out/);
  });

  test('a git call stopped by a signal is named by that signal', () => {
    const base = stubGit('/w');
    const result = evaluateGuard({ projectRoot: '/w' }, { invokedFrom: '/w' }, {
      execGit: (args, opts) => (args[0] === 'symbolic-ref'
        ? { exitCode: 1, stdout: '', timedOut: false, signal: 'SIGKILL' }
        : base(args, opts)),
      protectedStatus: unprotectedStatus,
      realpath: (p) => p,
    });
    assert.match(result.checks.find((c) => c.name === 'head-attached').detail, /was stopped by SIGKILL/);
  });

  test('the ledger names a timed-out git read in its failure', (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-stop-')));
    t.after(() => cleanup(root));
    const call = (execGit) => ledgerRefusal(
      () => cmdExecutorLedgerRecord({ projectRoot: root }, root, '02', '04', false, { execGit, realpath: (p) => p }),
    );
    const noRoot = call(stoppingGit(root, ['rev-parse --show-toplevel']));
    assert.equal(noRoot.code, 1);
    assert.equal(noRoot.payload.reason, 'ledger_io_failed');
    assert.equal(noRoot.payload.stopped_read, "'git rev-parse --show-toplevel' timed out");

    // git's "not a git repository" and "must be run in a work tree" place the directory outside any worktree;
    // dubious ownership is a failed read.
    const answer = stubGit(root);
    const topAt = (stderr) => call((args, opts) => (args.slice(0, 2).join(' ') === 'rev-parse --show-toplevel'
      ? { exitCode: 128, stdout: '', stderr, timedOut: false, signal: null }
      : answer(args, opts)));
    const outside = topAt('fatal: not a git repository (or any of the parent directories): .git');
    assert.equal(outside.code, 1);
    assert.equal(outside.payload.reason, 'not_git_repo');
    assert.equal(outside.payload.stopped_read, undefined);
    const noWorkTree = topAt('fatal: this operation must be run in a work tree');
    assert.equal(noWorkTree.code, 1);
    assert.equal(noWorkTree.payload.reason, 'not_git_repo');
    const dubious = topAt(`fatal: detected dubious ownership in repository at '${root}'`);
    assert.equal(dubious.code, 1);
    assert.equal(dubious.payload.reason, 'ledger_io_failed');

    const noHead = call(stoppingGit(root, ['rev-parse --verify']));
    assert.equal(noHead.code, 1);
    assert.equal(noHead.payload.reason, 'ledger_io_failed');
    assert.equal(noHead.payload.stopped_read, "'git rev-parse --verify --quiet HEAD^{commit}' timed out");
    assert.ok(!fs.existsSync(path.join(root, '.gsd', 'executor-ledger', '02+04.json')));

    const noBranch = call(stoppingGit(root, ['symbolic-ref --quiet']));
    assert.equal(noBranch.code, 1);
    assert.equal(noBranch.payload.reason, 'ledger_io_failed');
    assert.equal(noBranch.payload.stopped_read, "'git symbolic-ref --quiet --short HEAD' timed out");
    assert.ok(!fs.existsSync(path.join(root, '.gsd', 'executor-ledger', '02+04.json')));

    // A worktree read git could not run is a failed read, not a directory outside any worktree.
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    const noGit = call((args, opts) => (args.slice(0, 2).join(' ') === 'rev-parse --show-toplevel'
      ? { exitCode: 127, stdout: '', stderr: 'git: not found', timedOut: false, signal: null, error: enoent }
      : answer(args, opts)));
    assert.equal(noGit.code, 1);
    assert.equal(noGit.payload.reason, 'ledger_io_failed');
    assert.equal(noGit.payload.stopped_read, "'git rev-parse --show-toplevel' could not run (ENOENT)");

    // symbolic-ref answers 1 for a detached HEAD; another failure is a failed read and writes no record.
    const branchAt = (exitCode) => call((args, opts) => (args[0] === 'symbolic-ref'
      ? { exitCode, stdout: '', stderr: '', timedOut: false, signal: null }
      : answer(args, opts)));
    const branchFailed = branchAt(128);
    assert.equal(branchFailed.code, 1);
    assert.equal(branchFailed.payload.reason, 'ledger_io_failed');
    assert.ok(!fs.existsSync(path.join(root, '.gsd', 'executor-ledger', '02+04.json')));
    const detached = branchAt(1);
    assert.equal(detached.code, null);
    assert.equal(detached.payload, null);
    const written = JSON.parse(fs.readFileSync(path.join(root, '.gsd', 'executor-ledger', '02+04.json'), 'utf8'));
    assert.equal(written.branch, '');
  });

  test('record refuses a record read would refuse for size, and writes one at the limit', (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-size-')));
    t.after(() => cleanup(root));
    const file = path.join(root, '.gsd', 'executor-ledger', '02+04.json');
    const answer = stubGit(root);
    const deps = (branch) => ({
      execGit: (args, opts) => {
        if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: `${branch}\n`, timedOut: false, signal: null };
        if (args[0] === 'rev-list') return { exitCode: 0, stdout: '0\n' };
        return answer(args, opts);
      },
      realpath: (p) => p,
      now: () => new Date(Date.UTC(2026, 11, 18)),
    });
    // The record around an empty branch; each branch character adds one byte.
    cmdExecutorLedgerRecord({ projectRoot: root }, root, '02', '04', false, deps(''));
    const frame = fs.statSync(file).size;
    fs.unlinkSync(file);
    const over = ledgerRefusal(() => cmdExecutorLedgerRecord(
      { projectRoot: root }, root, '02', '04', false, deps('b'.repeat(RECORD_MAX_BYTES - frame + 1))));
    assert.equal(over.code, 1);
    assert.equal(over.payload.reason, 'ledger_io_failed');
    assert.ok(!fs.existsSync(file), 'an oversized record is not written');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['.gitignore'], 'nor is a temporary file left beside it');
    cmdExecutorLedgerRecord({ projectRoot: root }, root, '02', '04', false, deps('b'.repeat(RECORD_MAX_BYTES - frame)));
    assert.equal(fs.statSync(file).size, RECORD_MAX_BYTES);
    const read = cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, deps(''));
    assert.equal(read.plan_head_before, 'd'.repeat(40));
  });

  test('ledger read names each of its git reads the seam stopped, with exit 1', (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-read-')));
    t.after(() => cleanup(root));
    const base = 'd'.repeat(40);
    const answer = stubGit(root);
    const git6216 = (stopped) => (args, opts) => {
      if (args.join(' ') === stopped) return { exitCode: 1, stdout: '', timedOut: true, signal: 'SIGTERM' };
      if (args[0] === 'rev-list') return { exitCode: 0, stdout: '3\n' };
      return answer(args, opts);
    };
    const deps = (stopped) => ({ execGit: git6216(stopped), realpath: (p) => p });
    cmdExecutorLedgerRecord({ projectRoot: root }, root, '02', '04', false, deps(''));
    const read = cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, deps(''));
    assert.equal(read.commits, 3);
    const reads = [
      `rev-parse --verify --quiet ${base}^{commit}`,
      'rev-parse --verify --quiet HEAD^{commit}',
      `merge-base --is-ancestor ${base} ${base}`,
      `rev-list --count ${base}..${base}`,
    ];
    for (const stopped of reads) {
      const res = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, deps(stopped)));
      assert.equal(res.code, 1, stopped);
      assert.equal(res.payload.reason, 'ledger_io_failed', stopped);
      assert.equal(res.payload.stopped_read, `'git ${stopped}' timed out`, stopped);
    }
    const signalled = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, {
      execGit: (args, opts) => (args[0] === 'rev-list'
        ? { exitCode: 1, stdout: '', stderr: '', timedOut: false, signal: 'SIGKILL' }
        : git6216('')(args, opts)),
      realpath: (p) => p,
    }));
    assert.equal(signalled.code, 1);
    assert.equal(signalled.payload.reason, 'ledger_io_failed');
    assert.equal(signalled.payload.stopped_read, `'git rev-list --count ${base}..${base}' was stopped by SIGKILL`);

    const eagain = Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN' });
    // rev-parse --verify answers 1 for "no such commit"; another failure, or a read that could not run, is a failed read.
    const baseAt = (answerWith) => ({
      execGit: (args, opts) => (args[0] === 'rev-parse' && args[3] === `${base}^{commit}`
        ? { stdout: '', stderr: '', timedOut: false, signal: null, error: null, ...answerWith }
        : git6216('')(args, opts)),
      realpath: (p) => p,
    });
    const readBase = (answerWith) => ledgerRefusal(
      () => cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, baseAt(answerWith)),
    );
    assert.equal(readBase({ exitCode: 1 }).payload.reason, 'ledger_record_invalid');
    const baseFailed = readBase({ exitCode: 128 });
    assert.equal(baseFailed.payload.reason, 'ledger_io_failed');
    assert.equal(baseFailed.payload.stopped_read, undefined);
    const baseNotRun = readBase({ exitCode: 1, error: eagain });
    assert.equal(baseNotRun.payload.reason, 'ledger_io_failed');
    assert.equal(baseNotRun.payload.stopped_read, `'git rev-parse --verify --quiet ${base}^{commit}' could not run (EAGAIN)`);

    // merge-base --is-ancestor: exit 1 is "not an ancestor"; another failure is a failed read.
    const ancestry = (exitCode, error = null) => ({
      execGit: (args, opts) => (args[0] === 'merge-base'
        ? { exitCode, stdout: '', stderr: '', timedOut: false, signal: null, error }
        : git6216('')(args, opts)),
      realpath: (p) => p,
    });
    const ancestryNotRun = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, ancestry(1, eagain)));
    assert.equal(ancestryNotRun.payload.reason, 'ledger_io_failed');
    const notAncestor = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, ancestry(1)));
    assert.equal(notAncestor.code, 1);
    assert.equal(notAncestor.payload.reason, 'ledger_record_invalid');
    const failedRead = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: root }, root, '02', '04', false, ancestry(128)));
    assert.equal(failedRead.code, 1);
    assert.equal(failedRead.payload.reason, 'ledger_io_failed');
    assert.equal(failedRead.payload.stopped_read, undefined);
  });

  const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  // The ledger's id alphabet: a letter or digit, then letters, digits, `.`, `_`, `-`.
  const id = fc
    .tuple(fc.constantFrom(...ALNUM), fc.array(fc.constantFrom(...ALNUM, '.', '_', '-'), { maxLength: 8 }))
    .map(([head, tail]) => head + tail.join(''));
  const pair = fc.tuple(id, id);
  // Two different pairs made of the same ids cut at another point: they would share a name
  // under a joiner taken from the id alphabet.
  const recut = fc
    .tuple(id, id, id, fc.constantFrom('.', '_', '-'))
    .map(([x, y, z, joiner]) => [[`${x}${joiner}${y}`, z], [x, `${y}${joiner}${z}`]]);
  const twoPairs = fc.oneof(fc.tuple(pair, pair), recut, pair.map((p) => [p, p]));

  // The id alphabet, written out here independently of the module's regular expression.
  const isPlainId = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 64 &&
    ALNUM.includes(v[0]) && [...v].every((ch) => ch.length === 1 && (ALNUM.includes(ch) || '._-'.includes(ch)));

  test('property: the ledger accepts a string as an id exactly when it is a plain id of at most 64 characters', () => {
    const near = fc.string({
      unit: fc.constantFrom(...'aZ09._-+/\\ :\n\u00e9\u0130\u212a'),
      minLength: 0,
      maxLength: 70,
    });
    const runs = fc.oneof(near, fc.string({ unit: 'binary-ascii', maxLength: 70 }), fc.string({ unit: 'grapheme', maxLength: 8 }), fc.string({ unit: fc.constantFrom('a', '1', '.'), minLength: 60, maxLength: 70 }));
    fc.assert(
      fc.property(runs, (value) => {
        assert.equal(isLedgerToken(value), isPlainId(value), JSON.stringify(value));
      }),
      { examples: [['a+b'], ['a'.repeat(64)], ['a'.repeat(65)], [''], ['.a'], ['a/b'], ['a\nb']] },
    );
  });

  test('each code point from 0 to 0x2FF, and a few beyond, is an id character exactly when the alphabet says so', () => {
    const extra = [0x3000, 0xfeff, 0xff0b, 0x1f600, 0xd800, 0xdfff];
    const chars = [...Array.from({ length: 0x300 }, (_, c) => String.fromCharCode(c)), ...extra.map((c) => String.fromCodePoint(c))];
    for (const ch of chars) {
      for (const value of [ch, `a${ch}`, `${ch}a`, `a${ch}b`]) {
        assert.equal(isLedgerToken(value), isPlainId(value), JSON.stringify(value));
      }
    }
  });

  test('every id the properties below generate is one the ledger accepts', () => {
    fc.assert(fc.property(pair, ([phase, plan]) => isLedgerToken(phase) && isLedgerToken(plan)));
  });

  test('property: two phase/plan pairs share a ledger file name exactly when they are the same pair', () => {
    fc.assert(
      fc.property(twoPairs, ([[phaseA, planA], [phaseB, planB]]) => {
        const samePair = phaseA === phaseB && planA === planB;
        assert.equal(ledgerFileName(phaseA, planA) === ledgerFileName(phaseB, planB), samePair);
      }),
    );
  });

  test('property: a ledger file name reads back as its phase and plan', () => {
    fc.assert(
      fc.property(pair, ([phase, plan]) => {
        const name = ledgerFileName(phase, plan);
        assert.ok(name.endsWith('.json'), name);
        assert.deepEqual(name.slice(0, -'.json'.length).split('+'), [phase, plan]);
      }),
    );
  });

  test('property: read accepts a recorded_at exactly when it is a UTC timestamp in the form a record writes', (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-at-')));
    t.after(() => cleanup(root));
    const dir = path.join(root, '.gsd', 'executor-ledger');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, ledgerFileName('01', '01'));
    const base = 'b'.repeat(40);
    const layout = stubGit(root);
    const deps = {
      execGit: (args, opts) => (args[0] === 'rev-list' ? { exitCode: 0, stdout: '0\n' }
        : args[0] === 'rev-parse' && args[1] === '--verify' ? { exitCode: 0, stdout: `${base}\n` }
          : layout(args, opts)),
      protectedStatus: unprotectedStatus,
      realpath: (p) => p,
    };
    const accepted = (recordedAt) => {
      fs.writeFileSync(file, JSON.stringify({
        schema: 1, phase: '01', plan: '01', plan_head_before: base, branch: 'agent-x', recorded_at: recordedAt,
      }));
      let outcome = null;
      io.captureStdoutMaybeSync(() => {
        outcome = ledgerRefusal(() => cmdExecutorLedgerRead({ projectRoot: root }, root, '01', '01', true, deps));
      });
      if (outcome.code !== null) assert.equal(outcome.payload.reason, 'ledger_record_invalid', JSON.stringify(recordedAt));
      return outcome.code === null;
    };

    // The form, written out here independently of Date: YYYY-MM-DDTHH:MM:SS.mmmZ on a real calendar day,
    // the year as four digits for 0000-9999 and otherwise a sign and six digits (ECMA-262's expanded
    // years, which toISOString writes outside that range), within the time range a Date can hold.
    const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const daysIn = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
    const MIN_TIME = [-271821, 4, 20, 0, 0, 0, 0];
    const MAX_TIME = [275760, 9, 13, 0, 0, 0, 0];
    const compare = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
    const isRecordForm = (v) => {
      const m = typeof v === 'string' && /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/.exec(v);
      if (!m) return false;
      const [y, mo, d, h, mi, sec, ms] = m.slice(1, 8).map(Number);
      if (m[1].length === 7 && y >= 0 && y <= 9999) return false;
      if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo) && h <= 23 && mi <= 59 && sec <= 59)) return false;
      const time = [y, mo, d, h, mi, sec, ms];
      return compare(time, MIN_TIME) >= 0 && compare(time, MAX_TIME) <= 0;
    };

    const pad = (n, w) => String(n).padStart(w, '0');
    // Month, day and time fields from just below their range to just above it, years one past each end of the
    // range Date holds, every three-digit millisecond, with near-miss separators, suffixes and fraction widths.
    const year = fc.oneof(
      fc.integer({ min: 0, max: 9999 }).map((y) => pad(y, 4)),
      fc.integer({ min: -271822, max: 275761 }).map((y) => `${y < 0 ? '-' : '+'}${pad(Math.abs(y), 6)}`),
    );
    const nearForm = fc.record({
      y: year, mo: fc.integer({ min: 0, max: 13 }), d: fc.integer({ min: 0, max: 32 }),
      h: fc.integer({ min: 0, max: 24 }), mi: fc.integer({ min: 0, max: 60 }), sec: fc.integer({ min: 0, max: 60 }),
      ms: fc.integer({ min: 0, max: 999 }), t: fc.constantFrom('T', 'T', 'T', ' ', 't'),
      z: fc.constantFrom('Z', 'Z', 'Z', '', '+00:00', 'z'), frac: fc.constantFrom(3, 3, 3, 0, 2),
    }).map((f) => `${f.y}-${pad(f.mo, 2)}-${pad(f.d, 2)}${f.t}${pad(f.h, 2)}:${pad(f.mi, 2)}:${pad(f.sec, 2)}` +
      `${f.frac === 0 ? '' : `.${pad(f.ms, 3).slice(0, f.frac)}`}${f.z}`);
    const written = fc.date({ noInvalidDate: true }).map((date) => date.toISOString());
    const other = fc.oneof(fc.anything(), fc.string({ maxLength: 30 }));
    fc.assert(
      fc.property(fc.oneof(nearForm, written, other), (value) => {
        assert.equal(accepted(value), isRecordForm(value), JSON.stringify(value));
      }),
      {
        examples: [['2024-02-29T00:00:00.000Z'], ['2023-02-29T00:00:00.000Z'], ['2026-12-31T23:59:59.999Z'],
          ['2026-12-31T24:00:00.000Z'], ['2026-12-18T09:13:31Z'], [1766049211000], [null],
          ['+010000-01-01T00:00:00.000Z'], ['-000001-01-01T00:00:00.000Z'], ['+002026-12-18T09:13:31.000Z'],
          ['-000000-01-01T00:00:00.000Z'], ['+275760-09-13T00:00:00.000Z'], ['+275760-09-13T00:00:00.001Z'],
          ['-271821-04-20T00:00:00.000Z'], ['-271821-04-19T23:59:59.999Z']],
      },
    );
  });

  test('property: --path passes exactly when the landing the kernel resolves is inside the worktree root', { skip: process.platform === 'win32' ? 'realpath(3) is the oracle' : false }, (t) => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6216-prop-')));
    t.after(() => cleanup(tmp));
    const root = path.join(tmp, 'wt');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'a', 'f.txt'), 'x\n');
    fs.symlinkSync(path.join(root, 'a', 'b'), path.join(root, 'in'));
    fs.symlinkSync(outside, path.join(root, 'out'));
    fs.symlinkSync(path.join(root, 'a', 'f.txt'), path.join(root, 'lf'));
    const deps = { execGit: stubGit(root), protectedStatus: unprotectedStatus };

    // Resolved by the filesystem, not by the module: realpath of the longest prefix that exists
    // (each link followed where it stands, `..` applied after it), then the segments that do not
    // exist yet, as written. null when there is no landing: a segment below a file, or `..` below
    // a missing one. glibc's realpath refuses `.` and `..` below a file, as a write would be
    // refused; macOS's returned a landing for `lf/.`, so there the segments draw no file ('f.txt', or the link 'lf').
    function kernelLanding(segments) {
      for (let n = segments.length; n >= 0; n--) {
        let real;
        try {
          real = fs.realpathSync.native([root, ...segments.slice(0, n)].join('/'));
        } catch (err) {
          if (err.code === 'ENOENT') continue;
          return null;
        }
        const rest = segments.slice(n);
        if (rest.includes('..')) return null;
        return path.join(real, ...rest.filter((s) => s !== '.' && s !== ''));
      }
      return null;
    }

    // An empty segment is a doubled or trailing separator.
    const fileSegments = process.platform === 'darwin' ? ['f.txt', 'lf'] : [];
    const segment = fc.constantFrom(...['a', 'b', 'f.txt', 'in', 'out', 'lf', 'wt', 'new', '.', '..', '']
      .filter((s) => !fileSegments.includes(s)));
    // As many `..` as the root is deep reach `/`, wherever the temporary directory is.
    const toFilesystemRoot = root.split('/').filter((s) => s !== '').map(() => '..');
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 6 }), (segments) => {
        const target = `${root}/${segments.join('/')}`;
        const landed = kernelLanding(segments);
        const rel = landed === null ? null : path.relative(root, landed);
        const inside = rel !== null && rel !== '..' && !rel.startsWith('../');

        const resolved = resolveLanding(target);
        assert.equal('landing' in resolved ? resolved.landing : null, landed, target);

        const result = evaluateGuard({ projectRoot: root }, { invokedFrom: root, path: target }, deps);
        assert.deepEqual(result.checks.map((c) => c.name), ['path']);
        assert.equal(result.ok, inside, target);
      }),
      { examples: [[toFilesystemRoot], [[...toFilesystemRoot, 'a']], [[...toFilesystemRoot, 'new', 'x']]] },
    );
  });
});
