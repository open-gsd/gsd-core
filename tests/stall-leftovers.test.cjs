'use strict';

/**
 * #6086 — the leftover-stall helper itself: a stall made the direct child (`exec sleep`) is killed by the
 * bound and leaves nothing; a stall under a shell is orphaned and the helper catches it.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { leftoversOf, assertNoLeftoverStall, killRecordedStalls } = require('./helpers/stall-leftovers.cjs');
const { cleanup } = require('./helpers.cjs');
const { once } = require('node:events');
const { spawn: spawnShell } = require('node:child_process');

const POSIX = process.platform !== 'win32';
const skip = !POSIX && 'ps is POSIX-only';

/** A bound much shorter than the stall: the stall is the thing the bound must catch. */
const SHORT_BOUND_MS = PROBE_TIMEOUT_MS / 10;

describe('stall-leftovers (#6086)', () => {
  test('an exec`d stall is the process the bound kills: nothing is left', { skip }, () => {
    const r = runHook('-c', ['exec sleep 31.0871'], { interpreter: 'bash', timeoutMs: SHORT_BOUND_MS });
    assert.equal(r.outcome, OUTCOME.TIMED_OUT);
    assertNoLeftoverStall(assert, 'sleep 31.0871', 'exec stall');
  });

  test('a stall left running after its parent exits is reported by the helper', { skip }, (t) => {
    const marker = 'sleep 31.0872';
    // a backgrounded sleep outlives the shell that started it, exactly the reparented orphan of #6086;
    // the shell prints the sleep's pid so the test ends exactly the process it made
    const r = runHook('-c', [`${marker} </dev/null >/dev/null 2>&1 & echo $!`], { interpreter: 'bash' });
    assert.equal(r.outcome, OUTCOME.EXITED);
    const orphan = Number.parseInt(r.stdout.trim(), 10);
    assert.ok(Number.isInteger(orphan) && orphan > 0, `the shell must print the sleep's pid; got ${JSON.stringify(r.stdout)}`);
    t.after(() => {
      try {
        process.kill(orphan, 'SIGTERM');
      } catch {
        // already gone
      }
    });
    assert.deepEqual(leftoversOf(marker), [marker]);
    assert.throws(() => assertNoLeftoverStall(assert, marker, 'orphaned stall'), /outlived the test/);
  });

  /** The state letter of `pid` (`Z` is a zombie), '' when gone: /proc where it exists (the bench has no `ps`). */
  function stateOf(pid) {
    if (fs.existsSync('/proc/self/stat')) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        return stat.charAt(stat.lastIndexOf(')') + 2);
      } catch {
        return '';
      }
    }
    const r = runHook('-o', ['stat=', '-p', String(pid)], { interpreter: 'ps' });
    return r.outcome === OUTCOME.EXITED && r.exitCode === 0 ? r.stdout.trim().charAt(0) : '';
  }

  /** An orphaned `sleep 31.0873` whose pid its hook recorded; `delay` is hook text run before the recording. */
  async function orphanedHookStall(t, delay = '') {
    let bg;
    // registered before the directory cleanup: the after hooks stop at the first one that throws
    t.after(() => {
      if (bg === undefined) return;
      try {
        process.kill(-bg.pid, 'SIGKILL');
      } catch {
        // the whole group is already gone
      }
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6086-'));
    t.after(() => cleanup(dir));
    const pidFile = path.join(dir, 'pids.txt');
    // the hook shape the git-hook test uses: a script that records its own pid, then execs the stall, so the
    // recorded pid IS the sleep's
    const hook = path.join(dir, 'hook.sh');
    fs.writeFileSync(hook, `#!/bin/sh\n${delay}echo $$ >> '${pidFile}'\necho recorded\nexec sleep 31.0873\n`, { mode: 0o755 });
    // the outer bash is what gets killed (as git is in the real test); its own group, so no path leaves the hook
    bg = spawnShell('bash', ['-c', `'${hook}' & wait`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    // the hook's line, or the pipe's end when the hook died first: no clock decides
    await new Promise((resolve, reject) => {
      bg.once('error', reject);
      bg.stdout.once('data', resolve);
      bg.stdout.once('end', () => reject(new Error('the hook exited before it recorded its pid')));
    });
    bg.stdout.destroy();
    bg.kill('SIGKILL');
    await once(bg, 'exit');
    // the line precedes the exec: list until the stall shows, or until the hook is a zombie or gone
    const hookPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    while (leftoversOf('sleep 31.0873').length === 0) {
      if (['', 'Z', 'X'].includes(stateOf(hookPid))) {
        throw new Error('the hook died after it recorded its pid, before its stall showed');
      }
    }
    return pidFile;
  }

  async function recordedStallIsEnded(t, delay) {
    const pidFile = await orphanedHookStall(t, delay);
    assert.deepEqual(leftoversOf('sleep 31.0873'), ['sleep 31.0873'], 'the recorded stall is orphaned and alive');
    // this node process is recorded too: it is not a `sleep`, so it must survive the kill
    fs.appendFileSync(pidFile, `${process.pid}\n`);
    killRecordedStalls(pidFile);
    assertNoLeftoverStall(assert, 'sleep 31.0873', 'recorded stall');
    assert.equal(process.kill(process.pid, 0), true, 'a recorded non-sleep pid is never signalled');
  }

  test('killRecordedStalls ends a recorded sleep and leaves a recorded non-sleep pid alone', { skip }, (t) =>
    recordedStallIsEnded(t));

  test('a hook that is slow to record its pid is still waited for', { skip }, (t) => recordedStallIsEnded(t, 'sleep 2\n'));

  test('a test body that throws after the fixture leaves no stall', { skip }, async () => {
    const afters = [];
    // only what the fixture registered runs after the throw, also when the fixture itself rejects
    await assert.rejects(async () => {
      try {
        await orphanedHookStall({ after: (fn) => afters.push(fn) });
        throw new Error('the body threw');
      } finally {
        for (const fn of afters) fn();
      }
    }, /the body threw/);
    assertNoLeftoverStall(assert, 'sleep 31.0873', 'thrown body');
  });

  test('killRecordedStalls with a marker also ends a stall whose pid was never recorded (a hook that started after the file was read)', { skip }, () => {
    const marker = 'sleep 31.0874';
    // a stall no pid file knows about: the late hook of a loaded host, reparented once its shell exits
    const r = runHook('-c', [`${marker} </dev/null >/dev/null 2>&1 & echo $!`], { interpreter: 'bash' });
    assert.equal(r.outcome, OUTCOME.EXITED);
    assert.deepEqual(leftoversOf(marker), [marker], 'the unrecorded stall is alive');
    const missing = path.join(os.tmpdir(), 'gsd-6086-no-such-pid-file.txt');
    killRecordedStalls(missing, marker);
    assertNoLeftoverStall(assert, marker, 'unrecorded stall');
  });

  test('where ps is unavailable the helpers report null instead of asserting', { skip: POSIX && 'POSIX has ps' }, () => {
    assert.equal(leftoversOf('sleep 1'), null);
    assert.doesNotThrow(() => assertNoLeftoverStall(assert, 'sleep 1', 'win32'));
  });
});
