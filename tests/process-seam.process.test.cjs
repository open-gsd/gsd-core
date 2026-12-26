'use strict';

/**
 * Tests for tests/helpers/process-seam.cjs (the spawnSync-based subprocess
 * seam) and its runGsdTools adapter in tests/helpers.cjs.
 *
 * Contract: .gsd/phase/test-3055-process-seam-module/40-design.md
 * Matrix:   .gsd/phase/test-3055-process-seam-module/50-test-matrix.md
 *
 * Rows 1-24 exercise the seam directly. Rows 25-35 exercise the
 * `runGsdTools` adapter's contract-parity guarantee for its 136 callers.
 *
 * Assertions are on typed fields only (outcome/exitCode/timedOut/signal/
 * killed/code) or on structured JSON a fixture prints to stdout — never on
 * raw stdout/stderr text via .includes()/assert.match(), per CONTRIBUTING
 * "Prohibited: Raw Text Matching on Test Outputs".
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// #6333: runGsdTools runs commands in-process now. The adapter over this seam,
// with its retry and legacy-shape rules, is runGsdToolsProcess.
const { createTempDir, cleanup, runGsdToolsProcess, TOOLS_PATH } = require('./helpers.cjs');
const processSeam = require('./helpers/process-seam.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { assertNoLeftoverStall } = require('./helpers/stall-leftovers.cjs');

/** The stall the bash-timeout test plants; a duration no other fixture uses, so a leftover is attributable (#6086). */
const SEAM_STALL_COMMAND = 'sleep 5.0862';
const { runNode, runGit, runHook, OUTCOME, toSeamResult } = processSeam;
const {
  SEAM_DEFAULT_TIMEOUT_MS,
} = require('./helpers/timeouts.cjs');

/**
 * `FIXTURE_SLEEPER` in this file sleeps 5000ms by default. Both constants
 * below are comfortably under that, chosen only to reliably fire TIMED_OUT
 * with margin — the exact numbers are not independently meaningful beyond
 * "far under 5000ms", and are kept as two distinct pre-existing values (not
 * consolidated to one) so this migration does not silently change any
 * test's timing behavior. `SEAM_TIGHT_TIMEOUT_MS` (200) is the SMALLER /
 * tighter of the two; `SEAM_SHORT_TIMEOUT_MS` (300) is the LARGER of the
 * two — the names alone don't convey that ordering, hence spelling it out
 * here.
 */
const SEAM_TIGHT_TIMEOUT_MS = 200;
const SEAM_SHORT_TIMEOUT_MS = 300;

/**
 * For the one test that asserts a child's partial stderr survived a timeout
 * kill (darwin): the bound must clear Node process startup plus the child's
 * first synchronous write, which a loaded macOS runner can push past 300ms
 * (#5189). The sleeper still sleeps far longer, so the run times out either way.
 */
const SEAM_STARTUP_CLEARING_TIMEOUT_MS = 2000;

/**
 * Generous headroom for a fixture in this file that exits quickly or
 * synchronously (not exercising the timeout boundary itself).
 */
const SEAM_GENEROUS_TIMEOUT_MS = 5000;

// ---- fixture sources -------------------------------------------------

// argv: [exitCode?, stdoutPayload?, stderrPayload?]
const FIXTURE_EXIT = [
  "const code = Number(process.argv[2] || '0');",
  'const stdoutPayload = process.argv[3];',
  'const stderrPayload = process.argv[4];',
  "if (stdoutPayload) console.log(stdoutPayload);",
  "if (stderrPayload) console.error(stderrPayload);",
  'process.exitCode = code;',
].join('\n');

// argv: [sleepMs, stdoutMarker?, stderrMarker?] — writes markers via a
// synchronous fd write (never buffered console.log) so partial output
// survives a kill even when the child never reaches a clean exit.
const FIXTURE_SLEEPER = [
  "const fs = require('fs');",
  "const sleepMs = Number(process.argv[2] || '0');",
  'const stdoutMarker = process.argv[3];',
  'const stderrMarker = process.argv[4];',
  "if (stdoutMarker) fs.writeSync(1, stdoutMarker + '\\n');",
  "if (stderrMarker) fs.writeSync(2, stderrMarker + '\\n');",
  'setTimeout(() => {}, sleepMs);',
].join('\n');

// Writes argv[2] once a SIGTERM handler that exits 1 is installed, then stays
// alive until the bound fires (#7772).
const FIXTURE_HANDLE_TERM = [
  "const fs = require('fs');",
  'process.on(\'SIGTERM\', () => process.exit(1));',
  "fs.writeFileSync(process.argv[2], 'ready');",
  'setInterval(() => {}, 1000);',
].join('\n');

// Writes argv[2], starts a detached grandchild that inherits stdout/stderr and exits only
// when argv[2] + '.release' exists (or after 20 s), then exits 1 itself. The detached
// grandchild keeps the pipes open, so the spawn cannot settle on its own before the bound (#7772).
const FIXTURE_EXIT_1_HOLD_OPEN = [
  "const fs = require('fs');",
  "const { spawn } = require('child_process');",
  'const releaseFile = JSON.stringify(process.argv[2] + \'.release\');',
  "const holder = `const fs = require('fs'); const end = Date.now() + 20000; setInterval(() => { if (Date.now() > end || fs.existsSync(${releaseFile})) process.exit(0); }, 5);`;",
  "spawn(process.execPath, ['-e', holder], { stdio: ['ignore', 1, 2], detached: true }).unref();",
  "fs.writeFileSync(process.argv[2], 'ready');",
  'process.exit(1);',
].join('\n');

// Echoes received argv back as JSON — proves argv arrives literal/unmodified.
const FIXTURE_ECHO_ARGV = [
  'console.log(JSON.stringify({ argv: process.argv.slice(2) }));',
].join('\n');

// Echoes stdin back as JSON.
const FIXTURE_ECHO_STDIN = [
  "let data = '';",
  "process.stdin.on('data', (chunk) => { data += chunk; });",
  "process.stdin.on('end', () => {",
  '  console.log(JSON.stringify({ received: data, hadData: data.length > 0 }));',
  '});',
].join('\n');

// Kills its own process with SIGKILL — simulates an external kill (OOM
// killer, `process.kill(pid, 'SIGKILL')` from outside) that spawnSync does
// NOT populate `result.error` for on this runtime.
const FIXTURE_SUICIDE = [
  "process.kill(process.pid, 'SIGKILL');",
  'setTimeout(() => {}, 5000);',
].join('\n');

// argv: [exitCode?] — writes well past the 1MB default maxBuffer, then
// attempts a clean exit with exitCode (which the overflow kill preempts).
const FIXTURE_OVERFLOW = [
  "const exitCode = Number(process.argv[2] || '0');",
  'process.exitCode = exitCode;',
  'for (let i = 0; i < 300; i += 1) {',
  "  process.stdout.write('x'.repeat(10000));",
  '}',
].join('\n');

const BUFFER_OVERFLOW_CODES = ['ENOBUFS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'];

function writeFixture(dir, name, source) {
  const fixturePath = path.join(dir, name);
  fs.writeFileSync(fixturePath, source);
  return fixturePath;
}

/**
 * Monkeypatch processSeam.runNode for the duration of `block`, restoring the
 * original in `finally`. Standalone helper (no test-context access), per
 * CONTRIBUTING's try/finally carve-out and the CLAUDE.md IO-fault-injection
 * pattern (save original, override, restore in finally).
 */
function withMockedRunNode(impl, block) {
  const original = processSeam.runNode;
  let callCount = 0;
  processSeam.runNode = (...args) => {
    callCount += 1;
    return impl(callCount, ...args);
  };
  try {
    block(() => callCount);
  } finally {
    processSeam.runNode = original;
  }
}

/** Resolves on the next check phase; unlike setTimeout it is not affected by mock timers. */
const nextCheck = () => new Promise((resolve) => setImmediate(resolve));

/** Wait (real time) until `file` exists; throw after `maxMs` so a stuck fixture fails loudly. */
async function waitForPath(file, maxMs) {
  const deadline = Date.now() + maxMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path.basename(file)}`);
    await nextCheck();
  }
}

/** Wait `ms` of real time without setTimeout, for tests that mock it. */
async function waitRealMs(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) await nextCheck();
}

describe('process-seam', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('process-seam-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('exit 0 reports EXITED with the child stdout', () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const result = runNode([fixture, '0', JSON.stringify({ ok: true })]);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.signal, null);
    assert.equal(result.killed, false);
    assert.equal(result.code, null);
    assert.equal(typeof result.stdout, 'string');
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()), { ok: true });
  });

  test('non-zero exit is EXITED, not a failure-to-run', () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const result = runNode([fixture, '5', '', 'boom']);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.exitCode, 5);
    assert.equal(result.timedOut, false);
    assert.ok(result.stderr.length > 0);
  });

  test('empty stderr with non-zero exit keeps exitCode', () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const result = runNode([fixture, '9']);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.exitCode, 9);
    assert.equal(result.stderr, '');
    assert.notEqual(result.code, undefined);
    assert.equal(result.code, null);
  });

  test('a child that overruns is TIMED_OUT as data, not a throw', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '5000'], { timeoutMs: SEAM_SHORT_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT);
    assert.equal(result.timedOut, true);
    assert.equal(result.killed, true);
    assert.equal(result.exitCode, null);
  });

  test('timedOut does not depend on signal presence (Windows)', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '5000'], { timeoutMs: SEAM_SHORT_TIMEOUT_MS });
    // The assertion below is intentionally the whole point of this test: it
    // proves timedOut alone, without ever branching on result.signal. See
    // 40-design.md row 6 — signal is null on Windows and must not be
    // load-bearing for this flag.
    assert.equal(result.timedOut, true);
  });

  test('a timeout still returns string stdout/stderr (partial content is platform-dependent)', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const marker = JSON.stringify({ partial: true });
    const result = runNode([fixture, '5000', marker], { timeoutMs: SEAM_STARTUP_CLEARING_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT);
    assert.equal(result.timedOut, true);
    assert.equal(typeof result.stdout, 'string');
    assert.equal(typeof result.stderr, 'string');
    // spawnSync preserves partial child output on a timeout on darwin, but discards
    // it on Linux (verified on node 22 and 24). The seam passes through whatever
    // spawnSync gives it, so the cross-platform contract is only that these are
    // strings — the partial content itself is asserted where it is actually available.
    if (process.platform === 'darwin') {
      assert.ok(result.stdout.length > 0, 'darwin preserves partial stdout on timeout');
      assert.deepStrictEqual(JSON.parse(result.stdout.trim()), { partial: true });
    }
  });

  test('maxBuffer overflow is not misreported as exit 1', () => {
    const fixture = writeFixture(tmpDir, 'overflow.cjs', FIXTURE_OVERFLOW);
    const result = runNode([fixture, '0']);
    assert.equal(result.outcome, OUTCOME.BUFFER_OVERFLOW);
    assert.notEqual(result.exitCode, 1);
    assert.equal(result.exitCode, null);
    assert.ok(BUFFER_OVERFLOW_CODES.includes(result.code));
  });

  test('a missing binary is SPAWN_FAILED, not a timeout', () => {
    // git exists on the test host; a nonexistent cwd makes the OS-level
    // spawn itself fail with ENOENT (uv_spawn), the same failure class as a
    // missing binary, without requiring the seam to expose a raw command
    // parameter callers could point at an arbitrary executable name.
    const result = runGit(['status'], { cwd: path.join(tmpDir, 'does-not-exist') });
    assert.equal(result.outcome, OUTCOME.SPAWN_FAILED);
    assert.equal(result.code, 'ENOENT');
    assert.equal(result.exitCode, null);
    assert.equal(result.timedOut, false);
  });

  // Regression for the Windows CI failure on PR #3066: a `status === null`
  // catch-all previously misclassified this as TIMED_OUT (the process never
  // even started), which drove the adapter into a pointless retry. An
  // oversized argv errors at the OS spawn boundary before the child exists
  // at all — E2BIG on Linux/macOS, ENAMETOOLONG on Windows — and must
  // classify as SPAWN_FAILED regardless of which errno the platform uses.
  test('an oversized argv is SPAWN_FAILED, not TIMED_OUT, cross-platform', () => {
    const fixture = writeFixture(tmpDir, 'echo-argv.cjs', FIXTURE_ECHO_ARGV);
    const oversizedArg = 'x'.repeat(4 * 1024 * 1024);
    const result = runNode([fixture, oversizedArg]);
    assert.equal(result.outcome, OUTCOME.SPAWN_FAILED);
    assert.equal(result.timedOut, false);
    assert.equal(typeof result.code, 'string');
    assert.ok(result.code.length > 0);
  });

  test('omitting timeoutMs still bounds the call', () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const withDefault = runNode([fixture, '0']);
    const withExplicitDefault = runNode([fixture, '0'], { timeoutMs: SEAM_DEFAULT_TIMEOUT_MS });
    // Omitting timeoutMs must resolve to the same bounded code path as
    // explicitly passing the documented default — never a distinct
    // "unbounded" branch.
    assert.deepStrictEqual(
      { outcome: withDefault.outcome, exitCode: withDefault.exitCode, timedOut: withDefault.timedOut },
      { outcome: withExplicitDefault.outcome, exitCode: withExplicitDefault.exitCode, timedOut: withExplicitDefault.timedOut }
    );
  });

  test('child finishing just under the bound is EXITED', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '50'], { timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.timedOut, false);
  });

  test('at-the-bound child yields one deterministic outcome', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '300'], { timeoutMs: SEAM_SHORT_TIMEOUT_MS });
    // Either outcome is acceptable at the exact bound (OS/scheduler
    // jitter decides which side of the race wins) — what must never happen
    // is an outcome outside the pair, or fields inconsistent with whichever
    // branch fired. This is the non-flaky formulation of "at the limit".
    assert.ok([OUTCOME.EXITED, OUTCOME.TIMED_OUT].includes(result.outcome));
    if (result.outcome === OUTCOME.EXITED) {
      assert.equal(result.timedOut, false);
      assert.notEqual(result.exitCode, null);
    } else {
      assert.equal(result.timedOut, true);
      assert.equal(result.exitCode, null);
    }
  });

  test('at-the-bound child on the hold path yields one deterministic outcome', async () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = await runNode([fixture, '300'], { timeoutMs: SEAM_SHORT_TIMEOUT_MS, holdStdin: true });
    // Mirror of the sync at-bound row: either side of the race is acceptable
    // (the bound kill and the child's own exit contend), but the fields must
    // be coherent with whichever branch won. Guards the hold path's
    // `timedOut && code === null` discrimination (#5837 review).
    assert.ok([OUTCOME.EXITED, OUTCOME.TIMED_OUT].includes(result.outcome));
    if (result.outcome === OUTCOME.EXITED) {
      assert.equal(result.timedOut, false);
      assert.notEqual(result.exitCode, null);
    } else {
      assert.equal(result.timedOut, true);
      assert.equal(result.exitCode, null);
    }
  });

  test('toSeamResult classifies a raced status+ETIMEDOUT as EXITED, not TIMED_OUT', () => {
    // Synthetic reproduction of the exact-bound race: spawnSync's timer
    // fired (error.code === 'ETIMEDOUT') just as the child finished on its
    // own (status: 0). Evidence (a real status) must outrank the attached
    // error — the old discrimination order checked error.code first and
    // reported TIMED_OUT with exitCode: 0, an incoherent shape.
    const result = toSeamResult({
      status: 0,
      error: { code: 'ETIMEDOUT' },
      signal: null,
      stdout: '',
      stderr: '',
    });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 0);
  });

  test('toSeamResult classifies a non-zero exit with ETIMEDOUT as TIMED_OUT (#7772)', () => {
    // A child that handles the stop signal at the bound and exits non-zero
    // reaches toSeamResult carrying both its status and the timer's
    // ETIMEDOUT. The limit expired, so the exit code is not a result of the
    // code under test: report the time-out and keep the exit code visible.
    const result = toSeamResult({
      status: 1,
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      signal: null,
      stdout: '',
      stderr: '',
    });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT, result.summary);
    assert.equal(result.timedOut, true);
    assert.equal(result.killed, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.code, 'ETIMEDOUT');
    assert.match(result.summary, /outcome=timed_out exitCode=1/);
  });

  test('holdStdin: a non-zero exit with an expired bound is TIMED_OUT (#7772)', async (t) => {
    // The spawnAsync (hold) counterpart of the sync classification: the child
    // exits 1 before the bound, but a detached grandchild holding stdout/stderr
    // open keeps 'close' pending until after the timer fires. The bound expired,
    // so the outcome is TIMED_OUT and the exit code stays visible.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const readyFile = path.join(tmpDir, 'exit-1-hold-open.ready');
    const releaseFile = `${readyFile}.release`;
    t.after(() => { try { fs.writeFileSync(releaseFile, '1'); } catch { /* tmpDir already cleaned */ } });
    const fixture = writeFixture(tmpDir, 'exit-1-hold-open.cjs', FIXTURE_EXIT_1_HOLD_OPEN);
    const pending = runNode([fixture, readyFile], { timeoutMs: SEAM_DEFAULT_TIMEOUT_MS, holdStdin: true });
    await waitForPath(readyFile, SEAM_GENEROUS_TIMEOUT_MS);
    // Give the child time to finish exiting; only the grandchild holds 'close' open.
    await waitRealMs(SEAM_SHORT_TIMEOUT_MS);
    t.mock.timers.tick(SEAM_DEFAULT_TIMEOUT_MS);
    fs.writeFileSync(releaseFile, '1');
    const result = await pending;
    assert.equal(result.outcome, OUTCOME.TIMED_OUT, result.summary);
    assert.equal(result.timedOut, true);
    assert.equal(result.killed, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.code, 'ETIMEDOUT');
  });

  test('holdStdin: a child that handles the stop signal and exits non-zero is TIMED_OUT (#7772)', async (t) => {
    if (process.platform === 'win32') {
      t.skip('win32 cannot deliver the stop signal to a JS handler: child.kill terminates the child');
      return;
    }
    // The bound is the seam backstop, fired through mock timers so the test does
    // not wait 60 s for the stop signal to reach the child's SIGTERM handler.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const readyFile = path.join(tmpDir, 'handle-term.ready');
    const fixture = writeFixture(tmpDir, 'handle-term.cjs', FIXTURE_HANDLE_TERM);
    const pending = runNode([fixture, readyFile], { timeoutMs: SEAM_DEFAULT_TIMEOUT_MS, holdStdin: true });
    await waitForPath(readyFile, SEAM_GENEROUS_TIMEOUT_MS);
    t.mock.timers.tick(SEAM_DEFAULT_TIMEOUT_MS);
    const result = await pending;
    assert.equal(result.outcome, OUTCOME.TIMED_OUT, result.summary);
    assert.equal(result.timedOut, true);
    assert.equal(result.killed, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.signal, null);
    assert.equal(result.code, 'ETIMEDOUT');
  });

  test('a child that exits non-zero before the limit is EXITED on the sync, hold and async runners (#7772)', async () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const sync = runNode([fixture, '1']);
    const held = await runNode([fixture, '1'], { holdStdin: true });
    const asyncResult = await processSeam.runSeamAsync(process.execPath, [fixture, '1']);
    for (const result of [sync, held, asyncResult]) {
      assert.equal(result.outcome, OUTCOME.EXITED, result.summary);
      assert.equal(result.timedOut, false);
      assert.equal(result.killed, false);
      assert.equal(result.exitCode, 1);
      assert.equal(result.code, null);
    }
  });

  test('toSeamResult classifies a raced status+overflow code as BUFFER_OVERFLOW, not EXITED (#4696)', () => {
    // Synthetic reproduction of the exit-before-kill race: the child wrote past maxBuffer and exited
    // 0 before spawnSync's SIGTERM landed, so the result carries the overflow code with status 0 and
    // no signal. Measured on the v1.9.2 tester image: about 1 in 900 spawns of a child writing
    // maxBuffer + 1 bytes, more often under load. The overflow is a fact about the output and must
    // outrank the exit, or a caller reads truncated output as a clean run.
    for (const code of BUFFER_OVERFLOW_CODES) {
      const result = toSeamResult({
        status: 0,
        error: { code },
        signal: null,
        stdout: 'x',
        stderr: '',
      });
      assert.equal(result.outcome, OUTCOME.BUFFER_OVERFLOW, code);
      assert.equal(result.code, code);
      assert.equal(result.timedOut, false);
      assert.equal(result.killed, false);
    }
  });

  test('child overrunning the bound is TIMED_OUT', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '5000'], { timeoutMs: SEAM_TIGHT_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT);
  });

  test('invalid timeoutMs is rejected, not coerced to unbounded', () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    for (const invalid of [0, -5, NaN, 'abc', Infinity]) {
      assert.throws(() => runNode([fixture, '0'], { timeoutMs: invalid }), TypeError);
    }
  });

  test('input is delivered to the child on stdin', () => {
    const fixture = writeFixture(tmpDir, 'echo-stdin.cjs', FIXTURE_ECHO_STDIN);
    const result = runNode([fixture], { input: 'hello-stdin' });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()), {
      received: 'hello-stdin',
      hadData: true,
    });
  });

  test('omitted input does not close stdin as empty string', () => {
    const fixture = writeFixture(tmpDir, 'echo-stdin.cjs', FIXTURE_ECHO_STDIN);
    const result = runNode([fixture]);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()), {
      received: '',
      hadData: false,
    });
  });

  test('holdStdin keeps stdin open: the bound kills a stdin-reading child before EOF', async () => {
    // #5837: the hold path's whole contract in one child — it announces on
    // fd 1 via a synchronous write (survives the bound kill on every
    // platform), carries a no-op data listener so the paused stdin stream is
    // resumed and 'end' can fire at all (an 'end' listener alone never
    // resumes it — bench run 5ad5e6c3 proved the unresumed child idles to the
    // bound on both paths), reports EOF on that end and exits there, and
    // otherwise holds the event loop open. With holdStdin the end handler can
    // never fire, so the only way out is the seam's bound; the SAME fixture
    // on the sync path with no option must still see EOF at once — the
    // default the pre-#5837 C4 rows wrongly relied on.
    const src = [
      "const fs = require('fs');",
      "fs.writeSync(1, 'listening\\n');",
      "process.stdin.on('data', () => {});",
      "process.stdin.on('end', () => {",
      "  fs.writeSync(1, 'eof\\n');",
      '  process.exit(0);',
      '});',
      'setTimeout(() => {}, 60000);',
    ].join('\n');
    const fixture = writeFixture(tmpDir, 'hold-stdin.cjs', src);
    const held = await runNode([fixture], { holdStdin: true, timeoutMs: SEAM_STARTUP_CLEARING_TIMEOUT_MS });
    assert.equal(held.outcome, OUTCOME.TIMED_OUT, held.summary);
    assert.equal(held.timedOut, true);
    assert.equal(held.exitCode, null);
    assert.equal(typeof held.summary, 'string');
    assert.match(held.summary, /outcome=timed_out/);
    assert.match(held.stdout, /listening/, 'streamed stdout survives the bound kill');
    assert.doesNotMatch(held.stdout, /eof/, 'stdin must not have been closed');
    const closed = runNode([fixture]);
    assert.equal(closed.outcome, OUTCOME.EXITED, closed.summary);
    assert.match(closed.stdout, /eof/, 'omitted input still means unwritten-then-closed');
  });

  test('holdStdin combined with input is a seam contract violation', () => {
    const fixture = writeFixture(tmpDir, 'echo-stdin.cjs', FIXTURE_ECHO_STDIN);
    assert.throws(
      () => runNode([fixture], { holdStdin: true, input: 'x' }),
      (e) => e instanceof TypeError && /cannot be combined with input/.test(e.message),
    );
  });

  test('holdStdin spawn failure is SPAWN_FAILED, not EXITED with a negative code', async () => {
    // #5837 review: async spawn of a child that never starts emits 'error'
    // then 'close' with a negative code. Passing that through as a status
    // would classify EXITED with a negative exitCode; the OUTCOME contract
    // requires SPAWN_FAILED, exactly what the sync path reports for the same
    // input. A nonexistent cwd fails uv_spawn with ENOENT, the same failure
    // class as a missing binary, without exposing a raw command parameter
    // (the seam keeps spawnSeam unexported by design — see the missing-binary
    // row above).
    const missing = path.join(tmpDir, 'definitely-not-a-binary-5837');
    const held = await runNode(['--version'], { cwd: missing, holdStdin: true, timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    const sync = runNode(['--version'], { cwd: missing, timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    assert.equal(held.outcome, sync.outcome);
    assert.equal(held.outcome, OUTCOME.SPAWN_FAILED);
    assert.equal(held.exitCode, null);
  });

  test('caller cannot override encoding into Buffers', () => {
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const result = runNode([fixture, '0', 'marker'], { encoding: 'buffer' });
    assert.equal(typeof result.stdout, 'string');
    assert.equal(Buffer.isBuffer(result.stdout), false);
  });

  test('argv metacharacters are not interpreted by a shell', () => {
    const fixture = writeFixture(tmpDir, 'echo-argv.cjs', FIXTURE_ECHO_ARGV);
    const hostileArgv = [';', '&&', '$(ls)', '`ls`', '| cat', '> /tmp/x'];
    const result = runNode([fixture, ...hostileArgv]);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()).argv, hostileArgv);
  });

  test('flag-shaped argv values are not re-parsed', () => {
    const fixture = writeFixture(tmpDir, 'echo-argv.cjs', FIXTURE_ECHO_ARGV);
    const flagLikeArgv = ['--weird', '--timeoutMs=1', '-x'];
    const result = runNode([fixture, ...flagLikeArgv]);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()).argv, flagLikeArgv);
  });

  test('long and unicode argv survive the seam', () => {
    const fixture = writeFixture(tmpDir, 'echo-argv.cjs', FIXTURE_ECHO_ARGV);
    const longArgv = ['x'.repeat(5000), '日本語テスト', '🚀emoji🚀', 'café'];
    const result = runNode([fixture, ...longArgv]);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()).argv, longArgv);
  });

  test('a custom killSignal is reported, not normalized', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '5000'], { timeoutMs: SEAM_TIGHT_TIMEOUT_MS, killSignal: 'SIGINT' });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT);
    if (process.platform !== 'win32') {
      assert.equal(result.signal, 'SIGINT');
    }
  });

  test('timeout with stderr reports one outcome, keeps both fields', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const result = runNode([fixture, '5000', '', 'err-marker'], { timeoutMs: SEAM_STARTUP_CLEARING_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT);
    assert.equal(typeof result.stdout, 'string');
    assert.equal(typeof result.stderr, 'string');
    // spawnSync preserves partial child output on a timeout on darwin, but discards
    // it on Linux (verified on node 22 and 24). The seam passes through whatever
    // spawnSync gives it, so the cross-platform contract is only that these are
    // strings — the partial content itself is asserted where it is actually available.
    if (process.platform === 'darwin') {
      assert.ok(result.stderr.length > 0, 'darwin preserves partial stderr on timeout');
    }
  });

  test('overflow is not masked by an exit code', () => {
    const fixture = writeFixture(tmpDir, 'overflow.cjs', FIXTURE_OVERFLOW);
    const result = runNode([fixture, '7']);
    assert.equal(result.outcome, OUTCOME.BUFFER_OVERFLOW);
    assert.equal(result.exitCode, null);
  });

  test('consecutive timeouts do not share state', () => {
    const fixture = writeFixture(tmpDir, 'sleeper.cjs', FIXTURE_SLEEPER);
    const first = runNode([fixture, '5000'], { timeoutMs: SEAM_TIGHT_TIMEOUT_MS });
    const second = runNode([fixture, '5000'], { timeoutMs: SEAM_TIGHT_TIMEOUT_MS });
    assert.equal(first.outcome, OUTCOME.TIMED_OUT);
    assert.equal(second.outcome, OUTCOME.TIMED_OUT);
  });

  test('OUTCOME enum keys are locked', () => {
    assert.equal(Object.isFrozen(OUTCOME), true);
    assert.deepStrictEqual(Object.keys(OUTCOME).sort(), [
      'BUFFER_OVERFLOW',
      'EXITED',
      'KILLED',
      'SPAWN_FAILED',
      'TIMED_OUT',
    ]);
    assert.deepStrictEqual(OUTCOME, {
      EXITED: 'exited',
      KILLED: 'killed',
      TIMED_OUT: 'timed_out',
      BUFFER_OVERFLOW: 'buffer_overflow',
      SPAWN_FAILED: 'spawn_failed',
    });
    assert.throws(() => {
      OUTCOME.EXITED = 'nope';
    }, TypeError);
  });

  test('a child killed by an external signal is KILLED, not EXITED', (t) => {
    if (process.platform === 'win32') {
      t.skip('signal semantics differ on win32 — see design doc row on Windows signals');
      return;
    }
    const fixture = writeFixture(tmpDir, 'suicide.cjs', FIXTURE_SUICIDE);
    const result = runNode([fixture], { timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.KILLED);
    assert.equal(result.killed, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.exitCode, null);
  });

  // Smoke coverage for runHook's export (matches the invocation shape used by
  // tests/read-guard.test.cjs:34 and tests/workflow-guard.test.cjs:28 —
  // process.execPath + [HOOK_PATH, ...args] with a JSON stdin payload).
  test('runHook invokes a real hook via process.execPath', () => {
    const hookPath = path.join(__dirname, '..', 'hooks', 'gsd-read-guard.js');
    const payload = JSON.stringify({ tool_name: 'Read', tool_input: {} });
    const env = {
      ...process.env,
      CLAUDE_SESSION_ID: '',
      CLAUDECODE: '',
      CLAUDE_CODE_ENTRYPOINT: '',
      CLAUDE_CODE_SSE_PORT: '',
      CLAUDE_PROJECT_DIR: '',
    };
    const result = runHook(hookPath, [], { input: payload, env, timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(typeof result.stdout, 'string');
  });
});

describe('runHook interpreter option', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('process-seam-interpreter-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('omitting interpreter still spawns via process.execPath', () => {
    const hookPath = writeFixture(tmpDir, 'hook.cjs', FIXTURE_ECHO_ARGV);
    const result = runHook(hookPath, ['a', 'b']);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()).argv, ['a', 'b']);
  });

  // bash availability is checked, never assumed — a Windows host or a
  // node-only container may not have bash on PATH.
  function isBashAvailable() {
    if (process.platform === 'win32') return false;
    const probeResult = runHook('-c', ['exit 0'], { interpreter: 'bash' });
    return probeResult.outcome !== OUTCOME.SPAWN_FAILED;
  }

  const bashAvailable = isBashAvailable();

  test('interpreter: bash runs a bash script and reports EXITED', (t) => {
    if (!bashAvailable) {
      t.skip('bash is not available on this host');
      return;
    }
    const scriptPath = path.join(tmpDir, 'hook.sh');
    fs.writeFileSync(
      scriptPath,
      [
        '#!/usr/bin/env bash',
        'echo \'{"ok":true}\'',
        'exit 0',
      ].join('\n')
    );
    const result = runHook(scriptPath, [], { interpreter: 'bash' });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.exitCode, 0);
    assert.deepStrictEqual(JSON.parse(result.stdout.trim()), { ok: true });
  });

  test('interpreter is not forwarded into spawnSync options', () => {
    const hookPath = writeFixture(tmpDir, 'hook.cjs', FIXTURE_EXIT);
    // If `interpreter` leaked into spawnOptions, spawnSync would receive an
    // unexpected string-valued option alongside a valid timeoutMs; the
    // seam's contract-validation for timeoutMs must still pass through
    // untouched and the call must complete without throwing.
    const result = runHook(hookPath, ['0'], { interpreter: process.execPath, timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.exitCode, 0);
  });

  test('interpreter: bash on a script past timeoutMs is TIMED_OUT', (t) => {
    if (!bashAvailable) {
      t.skip('bash is not available on this host');
      return;
    }
    const scriptPath = path.join(tmpDir, 'sleeper.sh');
    fs.writeFileSync(
      scriptPath,
      [
        '#!/usr/bin/env bash',
        // `exec` so the timeout kills the stall itself, not the bash above it (#6086).
        `exec ${SEAM_STALL_COMMAND}`,
      ].join('\n')
    );
    const result = runHook(scriptPath, [], { interpreter: 'bash', timeoutMs: SEAM_SHORT_TIMEOUT_MS });
    assert.equal(result.outcome, OUTCOME.TIMED_OUT);
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    assertNoLeftoverStall(assert, SEAM_STALL_COMMAND, 'runHook bash stall');
  });
});

// #5082: on win32 a bare `bash` can resolve to WSL's System32 launcher, which
// cannot see the Windows node install or C:\ paths. `interpreter: 'bash'` must
// resolve through the installer's Git Bash policy there, and nowhere else.
describe('runHook interpreter: bash resolves Git Bash on win32', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('process-seam-win32-bash-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const SEAM_PATH = path.join(__dirname, 'helpers', 'process-seam.cjs');

  /**
   * Run runHook in a child whose process.platform reads `platform` and whose
   * spawnSync only records its command, so the resolution is observable on
   * any host. The stub is installed before the seam loads: the seam
   * destructures spawnSync at require time.
   */
  function runHookUnder(platform, env) {
    const script = [
      "const childProcess = require('child_process');",
      'const spawned = [];',
      'childProcess.spawnSync = (command, args) => {',
      '  spawned.push({ command, args });',
      "  return { status: 0, signal: null, stdout: '', stderr: '' };",
      '};',
      `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });`,
      `const { runHook } = require(${JSON.stringify(SEAM_PATH)});`,
      "const results = [runHook('hook.sh', ['a'], { interpreter: 'bash' }), runHook('hook.cjs', [])]",
      '  .map(({ outcome, code }) => ({ outcome, code }));',
      'let invalidTimeoutThrew = null;',
      "try { runHook('hook.sh', [], { interpreter: 'bash', timeoutMs: 0 }); } catch (e) { invalidTimeoutThrew = e.name; }",
      'process.stdout.write(JSON.stringify({ spawned, results, invalidTimeoutThrew }));',
    ].join('\n');
    const child = runNode(['-e', script], { env, timeoutMs: SEAM_GENEROUS_TIMEOUT_MS });
    assert.equal(child.outcome, OUTCOME.EXITED, child.stderr);
    assert.equal(child.exitCode, 0, child.stderr);
    return JSON.parse(child.stdout);
  }

  /**
   * process.env with `overrides` applied and `removed` dropped. Keys match
   * case-insensitively: Windows env names are, and a Git Bash parent
   * upper-cases them (PROGRAMFILES), so a plain `ProgramFiles` override would
   * become a second key that the original could win against.
   */
  function envWith(overrides, removed = []) {
    const replaced = new Set([...Object.keys(overrides), ...removed].map((key) => key.toLowerCase()));
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!replaced.has(key.toLowerCase())) env[key] = value;
    }
    return { ...env, ...overrides };
  }

  test('win32 spawns the Git Bash the installer policy resolves, and leaves other interpreters alone', () => {
    const gitBash = writeFixture(tmpDir, 'bash.exe', '');
    const { spawned, results } = runHookUnder('win32', envWith({ GSD_BASH_PATH: gitBash }));

    assert.deepStrictEqual(spawned, [
      { command: gitBash.replace(/\\/g, '/'), args: ['hook.sh', 'a'] },
      { command: process.execPath, args: ['hook.cjs'] },
    ]);
    assert.deepStrictEqual(results.map((r) => r.outcome), [OUTCOME.EXITED, OUTCOME.EXITED]);
  });

  test('win32 without a Git Bash reports SPAWN_FAILED instead of a PATH lookup', () => {
    // No override, and every well-known install root points at an empty dir,
    // so the policy finds nothing on any host. A bare `bash` spawn here is
    // what reaches WSL, so nothing may be spawned for the bash call.
    // ProgramW6432 too: Windows sets a 64-bit child's ProgramFiles from it,
    // over whatever ProgramFiles the parent passed.
    const emptyRoot = path.join(tmpDir, 'no-git');
    fs.mkdirSync(emptyRoot);
    const env = envWith(
      { ProgramFiles: emptyRoot, ProgramW6432: emptyRoot, 'ProgramFiles(x86)': emptyRoot, SystemDrive: emptyRoot },
      ['GSD_BASH_PATH'],
    );
    const { spawned, results, invalidTimeoutThrew } = runHookUnder('win32', env);

    assert.deepStrictEqual(spawned, [{ command: process.execPath, args: ['hook.cjs'] }]);
    assert.deepStrictEqual(results[0], { outcome: OUTCOME.SPAWN_FAILED, code: 'ENOENT' });
    // A seam-contract violation still throws here, as it does where Git Bash exists.
    assert.equal(invalidTimeoutThrew, 'TypeError');
  });

  test('off win32, interpreter: bash stays the bare PATH name', () => {
    const gitBash = writeFixture(tmpDir, 'bash.exe', '');
    const { spawned } = runHookUnder('linux', envWith({ GSD_BASH_PATH: gitBash }));

    assert.deepStrictEqual(spawned[0], { command: 'bash', args: ['hook.sh', 'a'] });
  });

  test('on a real win32 host, interpreter: bash runs Git Bash (MSYS), not WSL', (t) => {
    if (process.platform !== 'win32') {
      t.skip('win32 only');
      return;
    }
    const result = runHook('-c', ['printf \'{"os":"%s"}\' "$(uname -o)"'], {
      interpreter: 'bash',
      timeoutMs: SEAM_GENEROUS_TIMEOUT_MS,
    });
    if (result.outcome === OUTCOME.SPAWN_FAILED) {
      t.skip('no Git for Windows bash on this host');
      return;
    }
    assert.equal(result.outcome, OUTCOME.EXITED, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout), { os: 'Msys' });
  });
});

describe('runGsdTools adapter (process-seam parity)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('process-seam-adapter-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('adapter returns the legacy success shape', () => {
    const result = runGsdToolsProcess(['--help'], tmpDir);
    assert.equal(result.success, true);
    assert.equal(result.exitCode, 0);
    assert.equal(typeof result.output, 'string');
  });

  test('adapter returns the legacy failure shape', () => {
    const result = runGsdToolsProcess(['this-is-not-a-real-command'], tmpDir);
    assert.equal(result.success, false);
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
    assert.equal(typeof result.exitCode, 'number');
    assert.notEqual(result.exitCode, 0);
  });

  test('adapter reproduces the empty-stderr diagnostic verbatim', () => {
    withMockedRunNode(
      () => ({
        outcome: OUTCOME.EXITED,
        exitCode: 9,
        stdout: '',
        stderr: '',
        timedOut: false,
        signal: null,
        killed: false,
        code: null,
      }),
      () => {
        const result = runGsdToolsProcess(['a', 'b'], tmpDir);
        const expected = `Command failed: ${process.execPath} ${TOOLS_PATH} a b [stderr: (empty) exit:9]`;
        assert.equal(result.success, false);
        assert.equal(result.error, expected);
        assert.equal(result.exitCode, 9);
      }
    );
  });

  test('adapter still retries once on kill', () => {
    withMockedRunNode(
      (callCount) => (callCount === 1
        ? {
          outcome: OUTCOME.TIMED_OUT,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: true,
          signal: 'SIGTERM',
          killed: true,
          code: 'ETIMEDOUT',
        }
        : {
          outcome: OUTCOME.EXITED,
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
          timedOut: false,
          signal: null,
          killed: false,
          code: null,
        }),
      (getCallCount) => {
        const result = runGsdToolsProcess(['x'], tmpDir);
        assert.equal(result.success, true);
        assert.equal(result.output, 'ok');
        assert.equal(getCallCount(), 2);
      }
    );
  });

  test('adapter retries once on KILLED, mirroring TIMED_OUT', () => {
    withMockedRunNode(
      (callCount) => (callCount === 1
        ? {
          outcome: OUTCOME.KILLED,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          signal: 'SIGKILL',
          killed: true,
          code: null,
        }
        : {
          outcome: OUTCOME.EXITED,
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
          timedOut: false,
          signal: null,
          killed: false,
          code: null,
        }),
      (getCallCount) => {
        const result = runGsdToolsProcess(['x'], tmpDir);
        assert.equal(result.success, true);
        assert.equal(result.output, 'ok');
        assert.equal(getCallCount(), 2);
      }
    );
  });

  test('adapter throws resource-starvation when KILLED persists after retry', () => {
    withMockedRunNode(
      () => ({
        outcome: OUTCOME.KILLED,
        exitCode: null,
        stdout: 'partial-out',
        stderr: 'partial-err',
        timedOut: false,
        signal: 'SIGKILL',
        killed: true,
        code: null,
      }),
      (getCallCount) => {
        const expected =
          `[runGsdTools: resource-starvation / subprocess-kill after retry] ` +
          `gsd-tools was killed before completion ` +
          `(signal=SIGKILL, code=null, killed=true). ` +
          `This indicates host OOM or scheduler contention, not a product bug. ` +
          `stdout=partial-out stderr=partial-err`;
        assert.throws(
          () => runGsdToolsProcess(['x'], tmpDir),
          (err) => err instanceof Error && err.message === expected
        );
        assert.equal(getCallCount(), 2);
      }
    );
  });

  test('adapter still throws resource-starvation after retry', () => {
    withMockedRunNode(
      () => ({
        outcome: OUTCOME.TIMED_OUT,
        exitCode: null,
        stdout: 'partial-out',
        stderr: 'partial-err',
        timedOut: true,
        signal: 'SIGTERM',
        killed: true,
        code: 'ETIMEDOUT',
      }),
      () => {
        const expected =
          `[runGsdTools: resource-starvation / subprocess-kill after retry] ` +
          `gsd-tools was killed before completion ` +
          `(signal=SIGTERM, code=ETIMEDOUT, killed=true). ` +
          `This indicates host OOM or scheduler contention, not a product bug. ` +
          `stdout=partial-out stderr=partial-err`;
        assert.throws(
          () => runGsdToolsProcess(['x'], tmpDir),
          (err) => err instanceof Error && err.message === expected
        );
      }
    );
  });

  test('adapter retries exactly once, not twice', () => {
    withMockedRunNode(
      () => ({
        outcome: OUTCOME.TIMED_OUT,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        signal: 'SIGTERM',
        killed: true,
        code: 'ETIMEDOUT',
      }),
      (getCallCount) => {
        assert.throws(() => runGsdToolsProcess(['x'], tmpDir));
        assert.equal(getCallCount(), 2);
      }
    );
  });

  test('adapter still accepts a shell-style string', () => {
    const result = runGsdToolsProcess('--help', tmpDir);
    assert.equal(result.success, true);
    assert.equal(result.exitCode, 0);
  });

  test('adapter still accepts an argv array', () => {
    const result = runGsdToolsProcess(['--help'], tmpDir);
    assert.equal(result.success, true);
    assert.equal(result.exitCode, 0);
  });

  test('adapter preserves env override precedence', () => {
    withMockedRunNode(
      (_callCount, _args, options) => {
        // Capture the merged env the adapter built, then return a fast
        // EXITED result — this test is about the merge, not gsd-tools.
        withMockedRunNode.capturedEnv = options.env;
        return {
          outcome: OUTCOME.EXITED,
          exitCode: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          signal: null,
          killed: false,
          code: null,
        };
      },
      () => {
        runGsdToolsProcess(['x'], tmpDir, { GSD_SESSION_KEY: 'override-value' });
        // TEST_ENV_BASE defaults GSD_SESSION_KEY to '' — the caller's env
        // argument must win over it.
        assert.equal(withMockedRunNode.capturedEnv.GSD_SESSION_KEY, 'override-value');
      }
    );
  });

  // Legacy-shape contract: the SEAM reports exitCode: null for
  // BUFFER_OVERFLOW (asserted above, at the seam level), but a real caller
  // (tests/context-predicates-query.test.cjs) asserts
  // `typeof r.exitCode === 'number'` on the ADAPTER's legacy shape, matching
  // the pre-seam execFileSync helper's `err.status ?? 1`. This is the
  // adapter-level contract, deliberately distinct from the seam-level one.
  test('adapter does not retry a buffer overflow, and coerces exitCode to a number', () => {
    withMockedRunNode(
      () => ({
        outcome: OUTCOME.BUFFER_OVERFLOW,
        exitCode: null,
        stdout: 'x'.repeat(20),
        stderr: '',
        timedOut: false,
        signal: 'SIGTERM',
        killed: true,
        code: 'ENOBUFS',
      }),
      (getCallCount) => {
        const result = runGsdToolsProcess(['x'], tmpDir);
        assert.equal(getCallCount(), 1);
        assert.equal(result.success, false);
        assert.equal(typeof result.exitCode, 'number');
        assert.equal(result.exitCode, 1);
      }
    );
  });

  // Same legacy-shape contract as the buffer-overflow test above, for
  // SPAWN_FAILED (the Windows CI regression case: an oversized argv).
  test('adapter does not retry a spawn failure, and coerces exitCode to a number', () => {
    withMockedRunNode(
      () => ({
        outcome: OUTCOME.SPAWN_FAILED,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        signal: null,
        killed: false,
        code: 'ENOENT',
      }),
      (getCallCount) => {
        const result = runGsdToolsProcess(['x'], tmpDir);
        assert.equal(getCallCount(), 1);
        assert.equal(result.success, false);
        assert.equal(typeof result.exitCode, 'number');
        assert.equal(result.exitCode, 1);
      }
    );
  });
});

describe('#3271: hook fan-out timeout class', () => {
  const {
    PROBE_TIMEOUT_MS: PROBE,
    HOOK_FANOUT_TIMEOUT_MS: HOOK_FANOUT,
    INSTALL_TIMEOUT_MS: INSTALL,
  } = require('./helpers/timeouts.cjs');

  test('a hook fan-out is bounded above a bare probe and below a full install', () => {
    // The ordering IS the claim: a hook that shells out several times is heavier
    // than reading back a version string and lighter than running bin/install.js.
    // CI recorded a Windows timeout at exactly the probe bound (PR #3285,
    // windows-latest node 22 shard 2/3) while every other lane passed the same
    // commit — the bound was sized for the wrong class.
    assert.ok(PROBE < HOOK_FANOUT, `probe ${PROBE}ms must be under hook fan-out ${HOOK_FANOUT}ms`);
    assert.ok(HOOK_FANOUT < INSTALL, `hook fan-out ${HOOK_FANOUT}ms must be under install ${INSTALL}ms`);
  });

  test('the fan-out bound clears the duration that actually timed out', () => {
    // Observed: 15040ms, censored at the 15000ms probe bound, so the real need is
    // unknown and above it. A bound that merely matched the observation would be
    // the same defect again.
    const OBSERVED_TIMEOUT_MS = 15040;
    assert.ok(
      HOOK_FANOUT >= OBSERVED_TIMEOUT_MS * 3,
      `hook fan-out ${HOOK_FANOUT}ms must clear the censored ${OBSERVED_TIMEOUT_MS}ms observation with real margin`,
    );
  });
});

describe('#7148: requireExited', () => {
  const rawKilled = (error, signal) => toSeamResult({ error, status: null, signal, stdout: '', stderr: 'tail-marker' });

  test('returns the same result for a child that exited zero', (t) => {
    const tmpDir = createTempDir('gsd-7148-require-exited-');
    t.after(() => cleanup(tmpDir));
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const result = runNode([fixture, '0', 'out']);
    assert.equal(processSeam.requireExited(result, 'fixture'), result);
  });

  test('does not throw for a non-zero exit: the caller asserts on exitCode', (t) => {
    const tmpDir = createTempDir('gsd-7148-require-exited-');
    t.after(() => cleanup(tmpDir));
    const fixture = writeFixture(tmpDir, 'exit.cjs', FIXTURE_EXIT);
    const result = runNode([fixture, '3']);
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(processSeam.requireExited(result, 'fixture').exitCode, 3);
  });

  test('throws for a timed-out child, naming the label, the outcome and the stderr tail', () => {
    const timedOut = rawKilled(Object.assign(new Error('x ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'SIGTERM');
    assert.equal(timedOut.outcome, OUTCOME.TIMED_OUT);
    assert.throws(
      () => processSeam.requireExited(timedOut, 'context-monitor hook'),
      (error) => error.message.startsWith('context-monitor hook did not run to completion: ')
        && error.message.includes(`outcome=${OUTCOME.TIMED_OUT}`)
        && error.message.includes('tail-marker'),
    );
  });

  test('throws for a child killed by a signal and for a spawn that never started', () => {
    const killed = rawKilled(undefined, 'SIGKILL');
    assert.equal(killed.outcome, OUTCOME.KILLED);
    assert.throws(() => processSeam.requireExited(killed, 'fixture'), /outcome=killed/);
    const neverStarted = toSeamResult({ error: Object.assign(new Error('x ENOENT'), { code: 'ENOENT' }), status: null, signal: null, stdout: '', stderr: '' });
    assert.equal(neverStarted.outcome, OUTCOME.SPAWN_FAILED);
    assert.throws(() => processSeam.requireExited(neverStarted, 'fixture'), /outcome=spawn_failed/);
  });

  describe('the stderr tail is capped at STDERR_TAIL_CHARS', () => {
    const CAP = processSeam.STDERR_TAIL_CHARS;
    const tailOf = (stderr) => {
      const result = toSeamResult({ error: undefined, status: null, signal: 'SIGKILL', stdout: '', stderr });
      let message = '';
      try {
        processSeam.requireExited(result, 'fixture');
      } catch (error) {
        message = error.message;
      }
      const marker = '\nstderr: ';
      return message.slice(message.lastIndexOf(marker) + marker.length);
    };

    for (const [name, length] of [['one under the cap', CAP - 1], ['exactly the cap', CAP], ['one over the cap', CAP + 1]]) {
      test(`${name}: the tail is min(input, cap) long and is the END of the input`, () => {
        const input = `${'a'.repeat(length - 1)}Z`;
        const tail = tailOf(input);
        assert.equal(tail.length, Math.min(length, CAP));
        assert.equal(tail, input.slice(-CAP));
        assert.equal(tail.endsWith('Z'), true);
      });
    }

    test('one over the cap drops the first character', () => {
      const tail = tailOf(`Q${'b'.repeat(CAP)}`);
      assert.equal(tail, 'b'.repeat(CAP));
    });

    test('an input at the cap keeps its first character', () => {
      assert.equal(tailOf(`Q${'b'.repeat(CAP - 1)}`).startsWith('Q'), true);
    });
  });
});

// #7259: runSeamAsync (no kill bound) classifies through the same finishSeamResult as the sync path.
describe('runSeamAsync parity with the sync runner', () => {
  const FIELDS = ['outcome', 'exitCode', 'signal', 'code', 'timedOut', 'killed', 'stdout', 'stderr'];
  const pick = (r) => Object.fromEntries(FIELDS.map((f) => [f, r[f]]));

  const cases = [
    ['a known exit code', process.execPath, ['-e', "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3;"], OUTCOME.EXITED],
    ['a signal-killed child', process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL');"], OUTCOME.KILLED, true],
    ['a spawn ENOENT', 'gsd-7259-no-such-binary', [], OUTCOME.SPAWN_FAILED],
  ];
  for (const [name, command, args, outcome, signalRow] of cases) {
    test(`${name} maps to the same fields from both runners`, async (t) => {
      if (signalRow && process.platform === 'win32') {
        t.skip('signal semantics differ on win32 — see design doc row on Windows signals');
        return;
      }
      // The seam's sync path, with the binary as the interpreter: runHook spawns `command` with argv [args[0], ...args.slice(1)].
      const syncResult = runHook(args[0] ?? '', args.slice(1), { interpreter: command });
      const asyncResult = await processSeam.runSeamAsync(command, args);
      assert.equal(asyncResult.outcome, outcome);
      assert.deepEqual(pick(asyncResult), pick(syncResult));
    });
  }

  test('2 MiB of stdout is BUFFER_OVERFLOW from both runners', async () => {
    const prog = "process.stdout.write('x'.repeat(2 * 1024 * 1024))";
    const syncResult = processSeam.runNode(['-e', prog]);
    const asyncResult = await processSeam.runSeamAsync(process.execPath, ['-e', prog]);
    assert.equal(syncResult.outcome, OUTCOME.BUFFER_OVERFLOW);
    assert.equal(asyncResult.outcome, OUTCOME.BUFFER_OVERFLOW);
    assert.equal(asyncResult.code, syncResult.code);
    assert.equal(asyncResult.stdout.length < 2 * 1024 * 1024, true);
  });

  const MIB = 1024 * 1024;
  for (const [bytes, outcome] of [[MIB - 1, OUTCOME.EXITED], [MIB, OUTCOME.EXITED], [MIB + 1, OUTCOME.BUFFER_OVERFLOW]]) {
    test(`${bytes} bytes of stdout is ${outcome} from both runners (the cap counts raw bytes at the limit-1, limit, limit+1 boundary)`, async () => {
      const prog = `process.stdout.write('x'.repeat(${bytes}))`;
      const syncResult = processSeam.runNode(['-e', prog]);
      const asyncResult = await processSeam.runSeamAsync(process.execPath, ['-e', prog]);
      assert.equal(syncResult.outcome, outcome);
      assert.equal(asyncResult.outcome, outcome);
      assert.equal(asyncResult.code, syncResult.code);
    });
  }

  test('1048566 raw 0xff bytes (invalid UTF-8) are EXITED from both runners: the cap counts raw bytes, not decoded characters', async () => {
    const prog = `process.stdout.write(Buffer.alloc(${MIB - 10}, 0xff))`;
    const syncResult = processSeam.runNode(['-e', prog]);
    const asyncResult = await processSeam.runSeamAsync(process.execPath, ['-e', prog]);
    assert.equal(syncResult.outcome, OUTCOME.EXITED);
    assert.equal(asyncResult.outcome, OUTCOME.EXITED);
    assert.equal(asyncResult.stdout, syncResult.stdout);
  });

  test('property: for any byte count near the cap or small, the async runner reports the sync runner\'s outcome', async () => {
    const byteCount = fc.oneof(
      fc.integer({ min: 0, max: 64 }),
      fc.integer({ min: MIB - 3, max: MIB + 3 }),
    );
    await fc.assert(
      fc.asyncProperty(byteCount, async (bytes) => {
        const prog = `process.stdout.write('x'.repeat(${bytes}))`;
        const syncResult = processSeam.runNode(['-e', prog]);
        const asyncResult = await processSeam.runSeamAsync(process.execPath, ['-e', prog]);
        assert.equal(asyncResult.outcome, syncResult.outcome);
        assert.equal(asyncResult.outcome, bytes > MIB ? OUTCOME.BUFFER_OVERFLOW : OUTCOME.EXITED);
        assert.equal(asyncResult.code, syncResult.code);
      }),
      { numRuns: 12 },
    );
  });

  for (const option of [{ timeoutMs: processSeam.DEFAULT_TIMEOUT_MS }, { holdStdin: true }]) {
    test(`runSeamAsync and runGitAsync throw a TypeError for ${Object.keys(option)[0]} instead of ignoring it`, () => {
      assert.throws(() => processSeam.runSeamAsync(process.execPath, ['-e', '0'], option), { name: 'TypeError' });
      assert.throws(() => processSeam.runGitAsync(['--version'], option), { name: 'TypeError' });
    });
  }

  test('a cwd of the wrong type throws a TypeError from the sync runner and rejects with it from the async one', async () => {
    assert.throws(() => processSeam.runNode(['-e', '0'], { cwd: 42 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
    await assert.rejects(processSeam.runSeamAsync(process.execPath, ['-e', '0'], { cwd: 42 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
  });

  test('a spawn ENOENT resolves (never rejects) with the error code mapped', async () => {
    const r = await processSeam.runSeamAsync('gsd-7259-no-such-binary', []);
    assert.equal(r.outcome, OUTCOME.SPAWN_FAILED);
    assert.equal(r.code, 'ENOENT');
    assert.equal(r.exitCode, null);
  });

  test('input is written once to stdin and the stream is ended', async () => {
    const r = await processSeam.runSeamAsync(process.execPath, ['-e', "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d));"], { input: 'payload' });
    assert.equal(r.outcome, OUTCOME.EXITED);
    assert.equal(r.stdout, 'payload');
  });
});
