'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanup } = require('./helpers.cjs');
const fc = require('./helpers/fast-check-setup.cjs');

// Built lib is the test target (same surface the rest of the suite imports).
const capabilityLock = require('../gsd-core/bin/lib/capability-lock.cjs');
const { acquireLock, releaseLock } = capabilityLock;

// ─────────────────────────────────────────────────────────────────────────────
// #3987 (same class as #1884/PR #3472): acquireLock swallows the mkdirSync
// failure creating the lock directory. The subsequent `fs.openSync(lockPath,
// 'wx')` then throws ENOENT (parent missing), and ENOENT is NOT 'EEXIST', so
// `if (code !== 'EEXIST') return null;` laundered a genuine EACCES/EROFS
// filesystem error into an ordinary "lock unavailable" (null) result —
// indistinguishable from another live process legitimately holding the lock.
//
// Fix (matching #1884's approach in 0c43d853e): stop swallowing — let the
// mkdir failure propagate immediately with its real errno. These tests pin
// the corrected contract: a permission/space failure creating the lock
// directory throws, it is never folded into a "null" (lock unavailable)
// result.
//
// IO failure is forced via t.mock.method(fs, 'mkdirSync', ...), which
// auto-restores per-test (never chmod 0o000 — root bypasses mode bits,
// leaking coverage).
// ─────────────────────────────────────────────────────────────────────────────

const realMkdirSync = fs.mkdirSync;

function failMkdirFor(t, targetDir, code) {
  t.mock.method(fs, 'mkdirSync', (p, opts) => {
    if (typeof p === 'string' && (p === targetDir || p.startsWith(targetDir + path.sep))) {
      const err = new Error(`${code}: permission denied, mkdir '${p}'`);
      err.code = code;
      throw err;
    }
    return realMkdirSync.call(fs, p, opts);
  });
}

describe('acquireLock surfaces mkdir failure fast (#3987, same class as #1884)', () => {
  test('EACCES creating the lock directory is surfaced immediately, not laundered into a "lock unavailable" null', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-caplock-mkdir-fail-'));
    t.after(() => cleanup(tmpDir));

    const lockDir = path.join(tmpDir, 'nested', 'sub');
    const lockPath = path.join(lockDir, '.lock');
    failMkdirFor(t, lockDir, 'EACCES');

    assert.throws(
      () => acquireLock(lockPath),
      (err) => err && err.code === 'EACCES',
      'a genuine EACCES creating the lock directory must surface as EACCES, not return null'
    );
  });

  test('ENOSPC creating the lock directory is surfaced immediately', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-caplock-mkdir-fail-'));
    t.after(() => cleanup(tmpDir));

    const lockDir = path.join(tmpDir, 'nested', 'sub');
    const lockPath = path.join(lockDir, '.lock');
    failMkdirFor(t, lockDir, 'ENOSPC');

    assert.throws(
      () => acquireLock(lockPath),
      (err) => err && err.code === 'ENOSPC',
      'a genuine ENOSPC creating the lock directory must surface immediately, not return null'
    );
  });

  test('the thrown mkdir-failure error is never returned as a lock handle or null', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-caplock-mkdir-fail-'));
    t.after(() => cleanup(tmpDir));

    const lockDir = path.join(tmpDir, 'nested', 'sub');
    const lockPath = path.join(lockDir, '.lock');
    failMkdirFor(t, lockDir, 'EACCES');

    let returned;
    let threw = false;
    try {
      returned = acquireLock(lockPath);
    } catch {
      threw = true;
    }
    assert.strictEqual(threw, true, 'acquireLock must throw on a genuine mkdir failure, not return');
    assert.strictEqual(returned, undefined, 'no value should be returned when the mkdir failure is surfaced');
  });

  test('normal path is unaffected: a creatable lock directory still acquires a lock', (t) => {
    // No monkeypatch — the lock directory is creatable in the writable tmpDir.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-caplock-mkdir-ok-'));
    t.after(() => cleanup(tmpDir));

    const lockPath = path.join(tmpDir, 'nested', 'sub', '.lock');
    const handle = acquireLock(lockPath);
    assert.ok(handle && typeof handle.token === 'string', 'a creatable lock directory must still yield a lock handle');
    capabilityLock.releaseLock(handle);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #6953: acquireLock returned null at once for ANY non-EEXIST error on its exclusive create. On Windows the create
// against a lockfile the previous holder is deleting fails EPERM or EBUSY, not EEXIST, so the loser of a genuine
// two-writer race was refused ("Another writer holds the ledger lock") instead of waiting out the release, which is
// the waitForFresh contract. The two codes are the ones withPlanningLock already retries.
//
// The create failure is forced with t.mock.method(fs, 'openSync', ...) (auto-restored per test; never chmod, which
// root bypasses). The injected sequence is by create attempt: plan(i) is the errno code to throw on the i-th
// exclusive create of the lock path, or null to let the real create run.
// ─────────────────────────────────────────────────────────────────────────────

const realOpenSync = fs.openSync;

function injectCreateFailures(t, lockPath, plan) {
  const state = { attempts: 0 };
  t.mock.method(fs, 'openSync', function (p, flags, ...rest) {
    if (p === lockPath && flags === 'wx') {
      state.attempts++;
      const code = plan(state.attempts);
      if (code !== null) {
        const err = new Error(`${code}: injected, open '${p}'`);
        err.code = code;
        throw err;
      }
    }
    return realOpenSync.call(fs, p, flags, ...rest);
  });
  return state;
}

function tmpLockPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-caplock-transient-'));
  t.after(() => cleanup(dir));
  return path.join(dir, '.lock');
}

describe('acquireLock treats a transient EPERM/EBUSY on create as a held lock (#6953)', () => {
  for (const code of ['EPERM', 'EBUSY']) {
    test(`${code} on the first create, then success: waitForFresh waits and returns a handle`, (t) => {
      const lockPath = tmpLockPath(t);
      const state = injectCreateFailures(t, lockPath, (i) => (i === 1 ? code : null));
      const handle = acquireLock(lockPath, { maxAttempts: 5, waitForFresh: true });
      assert.ok(handle && typeof handle.token === 'string', `a transient ${code} must be waited out, not refused`);
      assert.equal(state.attempts, 2, 'one failed create plus the successful retry');
      releaseLock(handle);
    });
  }

  test('limit-1: the lock is taken on the last allowed attempt after maxAttempts-1 transient failures', (t) => {
    const lockPath = tmpLockPath(t);
    const maxAttempts = 4;
    const state = injectCreateFailures(t, lockPath, (i) => (i < maxAttempts ? 'EPERM' : null));
    const handle = acquireLock(lockPath, { maxAttempts, waitForFresh: true });
    assert.ok(handle, 'the final attempt must still be allowed to succeed');
    assert.equal(state.attempts, maxAttempts);
    releaseLock(handle);
  });

  test('limit: a transient failure on every attempt returns null after exactly maxAttempts creates (bounded)', (t) => {
    const lockPath = tmpLockPath(t);
    const maxAttempts = 4;
    const state = injectCreateFailures(t, lockPath, () => 'EPERM');
    assert.equal(acquireLock(lockPath, { maxAttempts, waitForFresh: true }), null);
    assert.equal(state.attempts, maxAttempts, 'the retry budget stays bounded by maxAttempts');
  });

  test('limit+1: one more transient failure than the budget allows is still null, with no extra create', (t) => {
    const lockPath = tmpLockPath(t);
    const maxAttempts = 3;
    // Unlike the "limit" row (every create fails), the (maxAttempts+1)-th create here would SUCCEED: a loop that
    // overran its budget by one would return a handle, so null with exactly maxAttempts creates binds the bound.
    const state = injectCreateFailures(t, lockPath, (i) => (i <= maxAttempts ? 'EBUSY' : null));
    assert.equal(acquireLock(lockPath, { maxAttempts, waitForFresh: true }), null);
    assert.equal(state.attempts, maxAttempts);
  });

  test('without waitForFresh (fail-fast lifecycle caller) a transient EPERM still returns null after one attempt', (t) => {
    const lockPath = tmpLockPath(t);
    const state = injectCreateFailures(t, lockPath, (i) => (i === 1 ? 'EPERM' : null));
    assert.equal(acquireLock(lockPath, { maxAttempts: 5 }), null);
    assert.equal(state.attempts, 1, 'the fail-fast disposition is unchanged');
  });

  for (const code of ['EACCES', 'EROFS', 'ENOSPC']) {
    test(`${code} on create is still fatal: null after one attempt, never laundered into a wait (#3987)`, (t) => {
      const lockPath = tmpLockPath(t);
      const state = injectCreateFailures(t, lockPath, () => code);
      assert.equal(acquireLock(lockPath, { maxAttempts: 5, waitForFresh: true }), null);
      assert.equal(state.attempts, 1);
    });
  }

  test('no failure: one attempt, a handle, and the lockfile is released cleanly', (t) => {
    const lockPath = tmpLockPath(t);
    const state = injectCreateFailures(t, lockPath, () => null);
    const handle = acquireLock(lockPath, { maxAttempts: 5, waitForFresh: true });
    assert.ok(handle);
    assert.equal(state.attempts, 1);
    releaseLock(handle);
    assert.equal(fs.existsSync(lockPath), false);
  });

  test('property: k transient failures then success under budget m yields a handle iff k < m, with min(k+1, m) creates', (t) => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 1, max: 5 }),
        fc.constantFrom('EPERM', 'EBUSY'),
        (k, m, code) => {
          const lockPath = tmpLockPath(t);
          const state = { attempts: 0 };
          const restore = fs.openSync;
          fs.openSync = function (p, flags, ...rest) {
            if (p === lockPath && flags === 'wx') {
              state.attempts++;
              if (state.attempts <= k) {
                const err = new Error(`${code}: injected`);
                err.code = code;
                throw err;
              }
            }
            return realOpenSync.call(fs, p, flags, ...rest);
          };
          let handle;
          try {
            handle = acquireLock(lockPath, { maxAttempts: m, waitForFresh: true });
          } finally {
            fs.openSync = restore;
          }
          const expectHandle = k < m;
          assert.equal(Boolean(handle), expectHandle, `k=${k} m=${m} ${code}`);
          assert.equal(state.attempts, Math.min(k + 1, m), `attempts for k=${k} m=${m}`);
          if (handle) releaseLock(handle);
        },
      ),
      { numRuns: 25 },
    );
  });
});
