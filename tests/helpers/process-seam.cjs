'use strict';

/**
 * Process seam — the primitive test helpers use to run a subprocess and get
 * back a typed, discriminated-union result: a sync spawnSync path, an async
 * hold path selected by `holdStdin` (#5837, bounded), and the no-bound async
 * runners `runSeamAsync` / `runGitAsync` (#7259). The two async shapes share one
 * spawn body (spawnAsync).
 *
 * #7174: every spawn runs with a non-interactive, offline environment
 * (SEAM_ENV_DEFAULTS via withSeamEnvDefaults: a prompt or a network wait
 * cannot hang a test, and a caller's own value always wins), `runGit` turns
 * git's credential prompt off, and, when GSD_SEAM_INFLIGHT_DIR is set (the
 * runner sets it per chunk), a marker file names each spawn from start until
 * its child has finished, so a hung chunk can name the spawn it hung on.
 *
 * Design contract: .gsd/phase/test-3055-process-seam-module/40-design.md
 * Test matrix:      .gsd/phase/test-3055-process-seam-module/50-test-matrix.md
 *
 * Scope (Phase 1, #3055): this module and the `runGsdTools` adapter in
 * tests/helpers.cjs. The 23 local wrapper helpers are migrated in a later
 * wave — they are not touched here.
 *
 * Why spawnSync (not execFileSync): execFileSync throws on any non-zero
 * exit or spawn error, forcing every caller through try/catch to recover
 * `stdout`/`stderr`/`status`. spawnSync returns all of that as data, which
 * is what lets this module express a single discriminated-union return
 * shape instead of a throw-shaped side channel.
 *
 * OUTCOME discrimination (verified empirically against this Node runtime's
 * spawnSync — see PR discussion for the probe transcripts, since the
 * design doc's stated error-code assumptions do not match observed
 * behavior on this platform/Node version):
 *
 *   - No `result.error` and `signal === null` -> EXITED (a clean or
 *     non-zero exit with no signal involved).
 *   - No `result.error` but `signal !== null` -> KILLED. A child terminated
 *     by a signal nobody in this seam sent (e.g. an external OOM killer, or
 *     `process.kill(pid, 'SIGKILL')` from outside) does NOT populate
 *     `result.error` on this runtime — verified empirically: `spawnSync`
 *     returns `{status: null, signal: 'SIGKILL', error: undefined}` for an
 *     externally-killed child. Treating that as EXITED would report
 *     `exitCode: null` under an EXITED outcome, an incoherent shape, and
 *     would silently drop the #969 kill-discrimination retry for the exact
 *     case it exists to catch. KILLED is reported as its own outcome so the
 *     `runGsdTools` adapter can retry it exactly like TIMED_OUT.
 *   - `status !== null` with a populated `result.error` -> EXITED, checked
 *     before any error-code branch below, with one exception: a non-zero
 *     `status` together with `error.code === 'ETIMEDOUT'` -> TIMED_OUT
 *     (#7772). The timer fired, so the child only reached that exit code by
 *     handling the stop signal; reporting EXITED with exit code 1 reads as a
 *     wrong result of the code under test and hides the time-out. At the
 *     exact timeout boundary, spawnSync can report `error.code ===
 *     'ETIMEDOUT'` (the timer fired) on a result that ALSO carries
 *     `status: 0` (the child finished on its own first) — verified
 *     empirically via `tests/process-seam.process.test.cjs`'s at-the-bound case.
 *     `status: 0` is a real clean exit and still outranks the attached
 *     error: a process that finished on its own did not time out in any
 *     sense the caller cares about. The branches below therefore see either
 *     `status === null` or a non-zero `status` paired with ETIMEDOUT, which
 *     is exactly the assumption the BUFFER_OVERFLOW vs TIMED_OUT ordering
 *     (next) still relies on.
 *   - `result.error.code` is a buffer-overflow code (`ENOBUFS` on this
 *     runtime, or the `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` code documented
 *     for the async exec()/execFile() family, accepted defensively in case
 *     a different Node version/platform surfaces it here) -> BUFFER_OVERFLOW.
 *   - `result.error.code === 'ETIMEDOUT'` OR `signal !== null` -> TIMED_OUT.
 *     A timeout is identified POSITIVELY now, not by elimination: on this
 *     runtime spawnSync's own timeout kill reports `ETIMEDOUT`, and on a
 *     platform whose timeout errno differs, the child is still killed by a
 *     signal on the way out, so `signal !== null` still catches it. This
 *     also covers a child that handled the stop signal and exited non-zero
 *     (#7772): that result carries both the ETIMEDOUT error and the child's
 *     `status`, which stays visible as `exitCode`. It replaces an earlier
 *     `status === null` catch-all that was too greedy — it also matched a
 *     spawn that never started at all (e.g. Windows
 *     `ENAMETOOLONG` from an oversized argv: `status: null, signal: null`),
 *     misclassifying a non-retryable spawn failure as a retryable timeout
 *     and driving the adapter into a retry loop that could never succeed.
 *   - Any other populated `result.error` -> SPAWN_FAILED. This subsumes the
 *     `ENOENT` case (binary not found) along with every other spawn-time
 *     errno (`ENAMETOOLONG`, `E2BIG`, `EACCES`, `EPERM`, …) — none of them
 *     carry a timeout errno or a signal, so none of them satisfy the
 *     TIMED_OUT branch above. A dedicated `ENOENT`-only branch was dropped
 *     since it produced the exact same outcome as this fallback; keeping it
 *     would have implied ENOENT gets special handling it does not need.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 60000;

// #5473: per-spawn stall evidence. A spawn that runs at least this long, or
// that is killed, is appended to the file named by SPAWN_LOG_ENV (the CI
// test-timings jsonl, which scripts/run-tests.cjs forwards to every chunk) so
// a failing test can be lined up against scripts/diagnose-windows-spawn-watcher.cjs
// events by UTC time and pid. SLOW_SPAWN_ENV overrides the threshold.
const SPAWN_LOG_ENV = 'GSD_SEAM_SPAWN_LOG_FILE';
const SLOW_SPAWN_ENV = 'GSD_SEAM_SLOW_SPAWN_MS';
const DEFAULT_SLOW_SPAWN_MS = 2000;
// #4689: every record states how much of its own timeout bound the spawn used
// (`boundFraction`; an async record has no bound, so it serializes `timeoutMs`
// null and `boundFraction` 0), and a spawn that used at least this fraction is flagged
// `nearMiss`. A spawn is still only WRITTEN when it is slow (>= the slow
// threshold), killed, or a near-miss. Every shared bound is >= 5000ms, so with the
// default 2000ms slow threshold a near-miss adds no new records: it adds the two
// fields to records already written. It adds records only for a bound under 4000ms
// (or a raised GSD_SEAM_SLOW_SPAWN_MS). The value is that a class creeping toward
// its bound shows as a rising `boundFraction`. A fraction of the bound, not a timeout.
const NEAR_MISS_BOUND_FRACTION = 0.5;
const BOUND_FRACTION_DECIMALS = 1000;
const SPAWN_RECORD_TYPE = 'seam:spawn-stall';
const MAX_ARGV_RECORDED = 3;
const MAX_ARG_CHARS = 80;
const STDERR_TAIL_CHARS = 4000;

// #7174: non-interactive, offline defaults for every spawn. The proxy values
// point at a local port so a test that reaches for the network fails at once
// instead of waiting; NO_PROXY keeps local test servers reachable. No port is
// guaranteed closed; port 1 has no common listener (port 9 is the discard
// service, which can accept a connection and never reply).
// CI is deliberately absent: it is a mode switch (tests run it unset to mean "off CI"), not a prompt guard.
const SEAM_ENV_DEFAULTS = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
  npm_config_yes: 'true',
  NO_UPDATE_NOTIFIER: '1',
  npm_config_update_notifier: 'false',
  npm_config_offline: 'true',
  // Proxy group: withSeamEnvDefaults adds all of these or none of them.
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  http_proxy: 'http://127.0.0.1:1',
  https_proxy: 'http://127.0.0.1:1',
  NO_PROXY: 'localhost,127.0.0.1,::1',
  no_proxy: 'localhost,127.0.0.1,::1',
  // NODE_USE_ENV_PROXY is deliberately not a default: it makes Node load `os` at bootstrap, so a child that
  // spoofs process.platform keeps POSIX os.EOL, os.tmpdir() and os.devNull (#7184). HTTP(S)_PROXY still blocks git/npm/curl.
});

// #7174: the proxy group, lowercase. A base env carrying ANY of these names in
// any casing keeps its own proxy setup whole: no proxy default is added. NO_PROXY
// is not a member: it only lists exceptions, so a lone NO_PROXY gets the loopback
// entries merged into it (see withSeamEnvDefaults) and the offline defaults stay on.
const PROXY_GROUP_NAMES = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'node_use_env_proxy',
]);
const NO_PROXY_NAME = 'no_proxy';
const LOOPBACK_ENTRIES = ['localhost', '127.0.0.1', '::1'];

// #7174: in-flight spawn markers. When this env var names a directory, each
// real spawn writes `<dir>/<pid>-<n>.json` before it starts and removes it once
// the child has finished.
const INFLIGHT_DIR_ENV = 'GSD_SEAM_INFLIGHT_DIR';
const INFLIGHT_RECORD_TYPE = 'seam:inflight';
let inflightCounter = 0;

const OUTCOME = Object.freeze({
  EXITED: 'exited',
  KILLED: 'killed',
  TIMED_OUT: 'timed_out',
  BUFFER_OVERFLOW: 'buffer_overflow',
  SPAWN_FAILED: 'spawn_failed',
});

const BUFFER_OVERFLOW_CODES = new Set(['ENOBUFS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER']);

/** The seam's one argv-array contract check; every spawn entry point calls it. */
function assertArgv(args) {
  if (!Array.isArray(args)) {
    throw new TypeError('process-seam: args must be an argv array, not a shell string');
  }
}

/**
 * Resolve and validate `timeoutMs` for the sync and `holdStdin` spawns.
 * `undefined` means "use the bounded default" and is the only valid way to get
 * an unspecified timeout. The one deliberate exception is `runSeamAsync` /
 * `runGitAsync` (#7259), which carry no kill bound and never call this.
 */
function resolveTimeoutMs(timeoutMs) {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(
      `process-seam: timeoutMs must be a finite positive number, or omitted for the ` +
      `${DEFAULT_TIMEOUT_MS}ms default; received ${String(timeoutMs)}`
    );
  }
  return timeoutMs;
}

/**
 * One-line, human-readable account of a seam result. A killed child has
 * `exitCode: null`, which an `assert.equal(exitCode, 0)` reports as the bare
 * `null !== 0`; this string carries the outcome, signal and timing that tell a
 * timeout from a failure. Put it in assertion messages.
 */
function formatSeamResult(r) {
  const parts = [
    `outcome=${r.outcome}`,
    `exitCode=${r.exitCode}`,
    `timedOut=${r.timedOut}`,
    `signal=${r.signal}`,
    `code=${r.code}`,
    `durationMs=${r.durationMs}`,
    `pid=${r.pid}`,
  ];
  if (r.startedAt) parts.push(`startedAt=${r.startedAt}`, `endedAt=${r.endedAt}`);
  return parts.join(' ');
}

/**
 * Assert a seam result exited with `expected` (default 0). On failure the
 * message names the outcome, signal and duration plus the child's stderr, so a
 * timeout is never reported as a bare exit-code mismatch.
 */
function assertSeamExit(assert, r, expected = 0, extra = '') {
  if (r.outcome === OUTCOME.EXITED && r.exitCode === expected) return;
  assert.fail(
    `expected exit ${expected}; got ${formatSeamResult(r)}${extra ? ` — ${extra}` : ''}\nstderr: ${String(r.stderr).slice(-STDERR_TAIL_CHARS)}`,
  );
}

/**
 * Return `r` when the child ran to completion (outcome EXITED, any exit code) and throw
 * otherwise. A child that was killed, timed out, overflowed its buffer or never started has no
 * stdout worth parsing; the error carries `label`, the seam's one-line account and the stderr
 * tail, so the failure names the child instead of surfacing later as a JSON parse error (#7148).
 * A non-zero exit does not throw: the caller asserts on `exitCode`.
 */
function requireExited(r, label) {
  if (r.outcome === OUTCOME.EXITED) return r;
  throw new Error(
    `${label} did not run to completion: ${formatSeamResult(r)}\nstderr: ${String(r.stderr).slice(-STDERR_TAIL_CHARS)}`,
  );
}

/**
 * #7174: `baseEnv` plus the SEAM_ENV_DEFAULTS the base does not already carry. Windows env keys
 * are case-insensitive and Node picks the lexicographically-first duplicate, so a default is
 * skipped when the base has the same name in ANY casing. Rules on top: the proxy group
 * (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NODE_USE_ENV_PROXY, which is never added, only honoured)
 * is added whole or not at all, so a base carrying any of those names, or a NODE_OPTIONS (any
 * casing) containing --use-env-proxy, keeps its own proxy setup and gets no proxy default,
 * NO_PROXY included; without such a name, a NO_PROXY the base carries gets the missing loopback
 * entries appended after its own (an undefined or null one becomes the loopback list) and no
 * other-casing key is added; a base carrying GIT_SSH gets no GIT_SSH_COMMAND. Pure: returns a
 * new object, never mutates `baseEnv` or process.env.
 */
function withSeamEnvDefaults(baseEnv) {
  const env = { ...(baseEnv || {}) };
  const baseKeys = Object.keys(env);
  const baseNames = new Set(baseKeys.map((k) => k.toLowerCase()));
  // A NODE_OPTIONS (any casing) carrying --use-env-proxy is the caller opting into Node's proxy
  // handling, as a proxy-group name is: with our proxy URLs it would make Node load `os` at bootstrap (#7184).
  const nodeOptionsProxy = baseKeys.some(
    (k) => k.toLowerCase() === 'node_options' && String(env[k] ?? '').includes('--use-env-proxy'),
  );
  const proxyGroupPresent = nodeOptionsProxy || [...baseNames].some((n) => PROXY_GROUP_NAMES.has(n));
  const gitSshPresent = baseNames.has('git_ssh');
  for (const [key, value] of Object.entries(SEAM_ENV_DEFAULTS)) {
    const lower = key.toLowerCase();
    if ((PROXY_GROUP_NAMES.has(lower) || lower === NO_PROXY_NAME) && proxyGroupPresent) continue;
    if (key === 'GIT_SSH_COMMAND' && gitSshPresent) continue;
    if (!baseNames.has(lower)) env[key] = value;
  }
  if (!proxyGroupPresent) {
    for (const key of baseKeys) {
      if (key.toLowerCase() !== NO_PROXY_NAME) continue;
      // An undefined or null value is the caller unsetting NO_PROXY: no exceptions of its own,
      // but the proxy defaults are on, so loopback still has to stay off the dead proxy.
      env[key] = env[key] == null ? LOOPBACK_ENTRIES.join(',') : mergeLoopbackNoProxy(env[key]);
    }
  }
  return env;
}

// Append the loopback entries `value` does not already list; its own entries stay first.
// Decisions use the trimmed text: whitespace-only counts as empty, and the entries append
// after the trimmed text (after its trailing comma, when it has one).
function mergeLoopbackNoProxy(value) {
  const text = String(value);
  const trimmed = text.trim();
  const listed = new Set(trimmed.split(',').map((e) => e.trim().toLowerCase()));
  const missing = LOOPBACK_ENTRIES.filter((e) => !listed.has(e));
  if (missing.length === 0) return text;
  if (trimmed === '') return missing.join(',');
  return `${trimmed}${trimmed.endsWith(',') ? '' : ','}${missing.join(',')}`;
}

/**
 * #7174: write the in-flight marker for a spawn about to start. Returns the
 * marker path, or null when no directory is configured or the write failed.
 * Best-effort and silent: this observes the run, it must never change its outcome.
 */
function writeInflightMarker(command, args, options) {
  const dir = process.env[INFLIGHT_DIR_ENV];
  if (typeof dir !== 'string' || dir === '') return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    inflightCounter += 1;
    const file = path.join(dir, `${process.pid}-${inflightCounter}.json`);
    const marker = {
      type: INFLIGHT_RECORD_TYPE,
      file: currentTestFile(),
      command: path.basename(String(command)),
      argv: args.slice(0, MAX_ARGV_RECORDED).map((a) => String(a).slice(0, MAX_ARG_CHARS)),
      cwd: options.cwd ?? process.cwd(),
      testPid: process.pid,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(marker));
    return file;
  } catch {
    return null;
  }
}

/** #7174: remove a marker written by writeInflightMarker; silent on any error. */
function clearInflightMarker(markerPath) {
  if (markerPath === null) return;
  try {
    fs.unlinkSync(markerPath);
  } catch {
    // Observation only.
  }
}

function slowThresholdMs() {
  const raw = process.env[SLOW_SPAWN_ENV];
  return typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : DEFAULT_SLOW_SPAWN_MS;
}

function currentTestFile() {
  const main = require.main && require.main.filename ? require.main.filename : process.argv[1];
  return main ? path.basename(main) : null;
}

/**
 * Append a stall record for a slow, killed or near-miss (see
 * NEAR_MISS_BOUND_FRACTION) spawn. Best-effort and silent on
 * any failure: this observes the test run, it must never change its outcome.
 * Also echoes a one-line stderr note so the evidence shows beside a failing
 * test. Both are skipped when no log file is configured (local runs).
 */
function recordSpawnIfNoteworthy(command, args, timeoutMs, seamResult) {
  const nearMiss = seamResult.durationMs >= timeoutMs * NEAR_MISS_BOUND_FRACTION;
  const noteworthy =
    seamResult.timedOut || seamResult.killed || seamResult.durationMs >= slowThresholdMs() || nearMiss;
  if (!noteworthy) return;
  const record = {
    type: SPAWN_RECORD_TYPE,
    file: currentTestFile(),
    command: path.basename(String(command)),
    argv: args.slice(0, MAX_ARGV_RECORDED).map((a) => String(a).slice(0, MAX_ARG_CHARS)),
    durationMs: seamResult.durationMs,
    timeoutMs,
    // floor, not round, so nearMiss === (boundFraction >= NEAR_MISS_BOUND_FRACTION) always holds.
    boundFraction: Math.floor((seamResult.durationMs / timeoutMs) * BOUND_FRACTION_DECIMALS) / BOUND_FRACTION_DECIMALS,
    nearMiss,
    outcome: seamResult.outcome,
    timedOut: seamResult.timedOut,
    signal: seamResult.signal,
    exitCode: seamResult.exitCode,
    code: seamResult.code,
    pid: seamResult.pid,
    startedAt: seamResult.startedAt,
    endedAt: seamResult.endedAt,
  };
  const logFile = process.env[SPAWN_LOG_ENV];
  if (!logFile) return;
  try {
    process.stderr.write(`[seam-spawn] ${record.command} ${formatSeamResult(seamResult)}\n`);
  } catch {
    // Observation only.
  }
  try {
    fs.appendFileSync(logFile, `${JSON.stringify(record)}\n`);
  } catch {
    // Observation only.
  }
}

/**
 * Classify a raw spawnSync() result into the seam's discriminated union.
 *
 * `timing` ({startedAtMs, endedAtMs, durationMs}) is supplied by spawnSeam; a result that
 * did not come from a real spawn (the missing-Git-Bash synthesis) omits it and
 * reports `durationMs: 0` with null timestamps.
 */
function toSeamResult(result, timing) {
  const { error, status, signal } = result;
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const errorCode = error ? (error.code ?? null) : null;

  let outcome;
  if (!error) {
    outcome = signal === null ? OUTCOME.EXITED : OUTCOME.KILLED;
  } else if (BUFFER_OVERFLOW_CODES.has(errorCode)) {
    // An overflow is a fact about the output, not about how the child ended, so it outranks `status`:
    // a child that writes its last byte and exits can finish before spawnSync's SIGTERM lands, and
    // the result then carries ENOBUFS together with status 0 and no signal (#4696, measured at
    // about 1 in 900 spawns of a child writing maxBuffer + 1 bytes). Reading that as EXITED hands a
    // caller truncated output under a clean exit.
    outcome = OUTCOME.BUFFER_OVERFLOW;
  } else if (status !== null && (status === 0 || errorCode !== 'ETIMEDOUT')) {
    // Evidence over classification: a real exit outranks an attached `error`
    // — see the header comment's at-the-timeout-boundary case. The one
    // exception is a non-zero exit paired with ETIMEDOUT: the timer fired and
    // the child only exited because it handled the stop signal (#7772).
    outcome = OUTCOME.EXITED;
  } else if (errorCode === 'ETIMEDOUT' || signal !== null) {
    outcome = OUTCOME.TIMED_OUT;
  } else {
    // Any other populated `result.error` — ENOENT, ENAMETOOLONG, E2BIG,
    // EACCES, EPERM, etc. — is a spawn failure: the process never started
    // (or started and errored in a way that carries neither a timeout
    // errno nor a signal), so retrying can never succeed.
    outcome = OUTCOME.SPAWN_FAILED;
  }

  const timedOut = outcome === OUTCOME.TIMED_OUT;
  // KILLED always has signal !== null by construction (see the branch
  // above), so this single check also satisfies "killed is true for both
  // KILLED and TIMED_OUT" without narrowing existing behavior for the other
  // outcomes (e.g. a signaled BUFFER_OVERFLOW kill).
  const killed = timedOut || signal !== null;

  return {
    outcome,
    exitCode: status,
    stdout,
    stderr,
    timedOut,
    signal: signal ?? null,
    killed,
    code: errorCode,
    durationMs: timing ? timing.durationMs : 0,
    pid: typeof result.pid === 'number' && result.pid > 0 ? result.pid : null,
    startedAt: timing ? new Date(timing.startedAtMs).toISOString() : null,
    endedAt: timing ? new Date(timing.endedAtMs).toISOString() : null,
    summary: '',
  };
}

/** toSeamResult plus the one-line `summary`, which needs the finished fields. */
function finishSeamResult(result, timing) {
  const r = toSeamResult(result, timing);
  r.summary = formatSeamResult(r);
  return r;
}

/**
 * #5837: the `holdStdin` path. spawnSync cannot hold a pipe open — with no
 * `input` it closes the child's stdin at once — so holding stdin open for
 * the whole run requires async `spawn`: stdin is never written and never
 * ended, and the run settles when the child exits or the `timeoutMs` bound
 * kills it. The raw result is synthesized in the spawnSync shape so BOTH
 * paths classify through finishSeamResult and recordSpawnIfNoteworthy — one
 * OUTCOME contract, one metrics path. Differences by necessity: the return
 * is a Promise; streamed output written before a kill survives on every
 * platform (spawnSync discards it on Linux); no maxBuffer, so
 * BUFFER_OVERFLOW cannot occur; and the bound bounds the KILL, not the
 * resolution — settling waits for stdio close, so a killed child whose
 * descendant holds the inherited pipes can outlive the bound.
 */
function spawnSeamHeld(command, args, options, timeoutMs, recordArgs) {
  return spawnAsync(command, args, options, recordArgs, { timeoutMs, holdStdin: true, maxBuffer: null });
}

/** spawnSync's default per-stream maxBuffer (1 MiB); the no-bound async runners apply it too. */
const SYNC_MAX_BUFFER = 1024 * 1024;

/**
 * The one async spawn body, shared by spawnSeamHeld (bound + open stdin, no output
 * cap) and runSeamAsync/runGitAsync (no bound, closed or `input`-fed stdin, the sync
 * path's output cap). `mode`: `timeoutMs` (a number, or null for no kill bound),
 * `holdStdin` (true: stdin never written nor ended), `maxBuffer` (bytes per stream,
 * or null for no cap). Settles through finishSeamResult and recordSpawnIfNoteworthy,
 * like the sync path. A synchronous throw from spawn() (an invalid cwd or command
 * type) propagates as a rejection on purpose, symmetric with the sync path where
 * spawnSync throws on the same contract violation; a spawn 'error' resolves as data.
 */
function spawnAsync(command, args, options, recordArgs, mode) {
  const { timeoutMs, holdStdin, maxBuffer } = mode;
  return new Promise((resolve) => {
    const startedAtMs = Date.now();
    const t0 = process.hrtime.bigint();
    const markerPath = writeInflightMarker(command, recordArgs, options);
    let child;
    try {
      child = spawn(command, args, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: withSeamEnvDefaults(options.env ?? process.env),
        ...(options.killSignal !== undefined ? { killSignal: options.killSignal } : {}),
        stdio: 'pipe',
      });
    } catch (err) {
      clearInflightMarker(markerPath);
      throw err;
    }
    // Raw Buffers, decoded once at settle: counting decoded-string bytes would charge each
    // invalid UTF-8 byte as 3 (U+FFFD), tripping the cap below spawnSync's raw-byte maxBuffer.
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let streamError = null;
    let settled = false;
    let timer = null;
    const settle = (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      clearInflightMarker(markerPath);
      let error = streamError;
      if (error === null && overflowed) {
        // The shape spawnSync produces past maxBuffer, so toSeamResult classifies BUFFER_OVERFLOW.
        error = Object.assign(new Error(`${command} ENOBUFS`), { code: 'ENOBUFS' });
      } else if (error === null && timedOut && code !== 0) {
        // The shape spawnSync produces at its own bound, so toSeamResult classifies TIMED_OUT, not KILLED.
        // A child that handled the stop signal and exited non-zero after the bound is timed out too (#7772);
        // only a status-0 self-exit at the limit stays EXITED, as on the sync path.
        error = Object.assign(new Error(`${command} ETIMEDOUT`), { code: 'ETIMEDOUT' });
      }
      const timing = {
        startedAtMs,
        endedAtMs: Date.now(),
        durationMs: Math.round(Number(process.hrtime.bigint() - t0) / 1e6),
      };
      const seamResult = finishSeamResult({
        error: error ?? undefined,
        // A spawn that never started emits 'error' and closes with a negative code;
        // spawnSync would have handed back an error-only result. Null status keeps
        // toSeamResult on the SPAWN_FAILED branch, not EXITED with a negative exitCode.
        status: streamError === null ? code : null,
        signal: signal ?? null,
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        pid: child.pid,
      }, timing);
      // No bound: Infinity makes boundFraction 0 and nearMiss false; a slow or killed spawn is still written.
      recordSpawnIfNoteworthy(command, recordArgs, timeoutMs ?? Infinity, seamResult);
      resolve(seamResult);
    };
    const onData = (which) => (chunk) => {
      if (overflowed) return;
      const total = (which === 'out' ? stdoutBytes : stderrBytes) + chunk.length;
      if (maxBuffer !== null && total > maxBuffer) {
        overflowed = true;
        child.kill(options.killSignal);
        return;
      }
      if (which === 'out') { stdoutChunks.push(chunk); stdoutBytes = total; } else { stderrChunks.push(chunk); stderrBytes = total; }
    };
    child.stdout.on('data', onData('out'));
    child.stderr.on('data', onData('err'));
    // A stdin write to a child that already exited raises EPIPE on the stream: not a failure of the run.
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      streamError = err;
      // No pid: the process never started and 'close' may not follow.
      if (child.pid === undefined) settle(null, null);
    });
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        timedOut = true;
        // killSignal already forwarded to spawn(); an undefined killSignal lands on SIGTERM, spawnSync's default too.
        child.kill(options.killSignal);
      }, timeoutMs);
    }
    child.on('close', (code, signal) => settle(code, signal));
    if (!holdStdin) {
      if (options.input !== undefined) child.stdin.end(options.input);
      else child.stdin.end();
    }
  });
}

/**
 * The no-bound async runners take neither `timeoutMs` (there is no kill bound) nor
 * `holdStdin` (stdin is always closed or `input`-fed); silently ignoring either would
 * hide a caller's intent, so both are seam-contract violations (TypeError).
 */
function assertNoBoundOptions(options) {
  if (options.timeoutMs !== undefined) {
    throw new TypeError('process-seam: runSeamAsync/runGitAsync have no kill bound; timeoutMs is not accepted (use runNode, runGit or runHook, which accept timeoutMs)');
  }
  if (options.holdStdin) {
    throw new TypeError('process-seam: runSeamAsync/runGitAsync always close stdin; holdStdin is not accepted (use runNode, runGit or runHook, which accept holdStdin)');
  }
}

/**
 * #7259: run a child asynchronously with NO kill bound. For rows whose work is
 * legitimately longer than the seam's 60 s spawnSync bound on a loaded host and must
 * not carry a wall-clock timer. Hangs are prevented, not timed out: stdin is closed (or
 * written once from `input` and ended), and the env gets the seam's non-interactive
 * defaults. Shares spawnAsync with the holdStdin path and classifies through
 * finishSeamResult; applies spawnSync's per-stream output cap, so a child writing past
 * 1 MiB of raw bytes is BUFFER_OVERFLOW here too. `timeoutMs`/`holdStdin` throw a
 * TypeError. A synchronous spawn() throw (cwd: 42) rejects; a spawn 'error' is data.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?:string, env?:object, input?:string}} [options]
 * @returns {Promise<ReturnType<typeof finishSeamResult>>}
 */
function runSeamAsync(command, args, options = {}) {
  assertArgv(args);
  assertNoBoundOptions(options);
  // As the sync runners: a bare 'bash' is Git Bash on win32 (see resolveInterpreter).
  const resolved = resolveInterpreter(command);
  if (resolved === null) {
    return Promise.resolve(finishSeamResult({
      error: Object.assign(new Error(GIT_BASH_NOT_FOUND), { code: 'ENOENT' }),
      status: null,
      signal: null,
      stdout: '',
      stderr: GIT_BASH_NOT_FOUND,
    }));
  }
  return runSeamAsyncResolved(resolved, args, options, args);
}

/** runSeamAsync's body: `recordArgs` is what the marker and stall record show as argv. */
function runSeamAsyncResolved(command, args, options, recordArgs) {
  return spawnAsync(command, args, options, recordArgs, { timeoutMs: null, holdStdin: false, maxBuffer: SYNC_MAX_BUFFER });
}

/** Async `runGit`: no kill bound, same credential prompt guard and seam env defaults. */
function runGitAsync(args, options = {}) {
  assertArgv(args);
  assertNoBoundOptions(options);
  return runSeamAsyncResolved('git', ['-c', 'credential.interactive=false', ...args], options, args);
}

/**
 * Core seam primitive: spawn `command` with argv `args` and return the
 * typed OUTCOME-discriminated result. Never throws on a child's exit code,
 * a timeout, a buffer overflow, or a spawn failure — those are all data.
 * Throws (TypeError) only for a seam-contract violation: a non-array
 * `args`, an invalid `timeoutMs`, or `holdStdin` combined with `input`.
 *
 * @param {string} command - binary to spawn (never shell-interpreted).
 * @param {string[]} args - argv array. No shell-string parsing.
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {object} [options.env]
 * @param {string} [options.input] - stdin payload. Omit entirely to leave
 *   stdin unwritten-then-closed; passing `''` is a different, deliberate
 *   choice callers may still make, but it is never implied by omission.
 * @param {number} [options.timeoutMs] - bounded; see resolveTimeoutMs.
 * @param {string} [options.killSignal] - forwarded to spawnSync verbatim;
 *   the seam asserts nothing about which signal is used.
 * @param {boolean} [options.holdStdin] - #5837: spawn with async `spawn` and
 *   leave stdin unwritten-then-OPEN for the whole run (EOF impossible). With
 *   this option the return is a Promise of the same result shape, and the
 *   bound kills the child. Mutually exclusive with `input` (TypeError).
 *   Omitting it keeps the documented default exactly: omitted input =
 *   unwritten-then-closed.
 * @returns {{outcome:string, exitCode:number|null, stdout:string,
 *   stderr:string, timedOut:boolean, signal:string|null, killed:boolean,
 *   code:string|null, durationMs:number, pid:number|null, startedAt:string|null,
 *   endedAt:string|null, summary:string}}
 */
function spawnSeam(command, args, options = {}) {
  return spawnSeamWith(command, args, options, args);
}

/**
 * spawnSeam's body. `recordArgs` is what the in-flight marker and the #5473
 * stall record show as argv; it differs from `args` only when a wrapper (runGit)
 * prefixes the spawned argv with flags that would crowd the real head out.
 */
function spawnSeamWith(command, args, options, recordArgs) {
  assertArgv(args);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);

  // #5837: holdStdin opts into the async hold path (see spawnSeamHeld). The
  // sync spawnSync path cannot hold a pipe open, so this option must branch
  // before any spawnOptions are built. Combining it with `input` is a seam
  // contract violation: one says "write nothing, close nothing", the other
  // says "write this, then close".
  if (options.holdStdin) {
    if (options.input !== undefined) {
      throw new TypeError(
        'process-seam: holdStdin leaves stdin unwritten-then-open; it cannot be combined with input',
      );
    }
    return spawnSeamHeld(command, args, options, timeoutMs, recordArgs);
  }

  const spawnOptions = {
    encoding: 'utf-8', // Never caller-controlled — the seam always forces string output.
    timeout: timeoutMs,
  };
  if (options.cwd !== undefined) spawnOptions.cwd = options.cwd;
  spawnOptions.env = withSeamEnvDefaults(options.env ?? process.env);
  if (options.input !== undefined) spawnOptions.input = options.input;
  if (options.killSignal !== undefined) spawnOptions.killSignal = options.killSignal;

  // stdin: with no `input`, spawnSync's default 'pipe' stdin is closed at once, so a
  // child that reads stdin gets EOF immediately and never blocks on it. Observed on
  // darwin (#4689): a `process.stdin.on('end')` child returned 'eof', status 0, in 78ms
  // under the 60000ms default. The seam therefore leaves stdio at its default.
  const startedAtMs = Date.now();
  const t0 = process.hrtime.bigint();
  const markerPath = writeInflightMarker(command, recordArgs, options);
  let result;
  try {
    result = spawnSync(command, args, spawnOptions);
  } finally {
    clearInflightMarker(markerPath);
  }
  const durationMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
  const endedAtMs = Date.now();
  const seamResult = finishSeamResult(result, { startedAtMs, endedAtMs, durationMs });
  recordSpawnIfNoteworthy(command, recordArgs, timeoutMs, seamResult);
  return seamResult;
}

/**
 * Run a Node script/module via the current interpreter (`process.execPath`).
 * @param {string[]} args - argv passed to the spawned Node process.
 * @param {object} [options] - see spawnSeam.
 */
function runNode(args, options = {}) {
  return spawnSeam(process.execPath, args, options);
}

/**
 * Run `git`.
 * @param {string[]} args - argv passed to git.
 * @param {object} [options] - see spawnSeam.
 */
function runGit(args, options = {}) {
  assertArgv(args);
  // #7174: never let git wait on a credential prompt.
  // Markers and stall records keep the caller's argv, not the prefix.
  return spawnSeamWith('git', ['-c', 'credential.interactive=false', ...args], options, args);
}

const GIT_BASH_NOT_FOUND =
  "process-seam: interpreter 'bash' on win32 runs Git for Windows' bash.exe, which was not "
  + 'found at GSD_BASH_PATH or a standard Git for Windows location. Set GSD_BASH_PATH to it. '
  + "A PATH lookup is not used: it can reach WSL's System32 bash.exe.";

/**
 * #5082: on win32 a bare `bash` is ambiguous. PATH can put WSL's launcher
 * (%SystemRoot%\System32\bash.exe) ahead of Git for Windows' bash, and WSL
 * bash cannot see the Windows node install or C:\ paths, so bash-driven tests
 * fail with no hint that the wrong bash ran. `'bash'` resolves through the
 * installer's own Git Bash policy (resolveBashExecutable in
 * src/runtime-hooks-surface.cts), so hooks and tests cannot disagree about
 * which bash is Git Bash. Other interpreters and platforms pass through.
 *
 * The built lib is required here, lazily, and only on win32: every
 * bash-driven test loads this module, and an unbuilt tree must not break the
 * ones that never need it (the builtLib() rule in tests/helpers.cjs).
 *
 * @param {string} interpreter
 * @returns {string|null} the command to spawn; null when win32 has no Git Bash.
 */
function resolveInterpreter(interpreter) {
  if (interpreter !== 'bash' || process.platform !== 'win32') return interpreter;
  let hooksSurface;
  try {
    hooksSurface = require('../../gsd-core/bin/lib/runtime-hooks-surface.cjs');
  } catch (cause) {
    throw new Error(
      "tests/helpers/process-seam.cjs resolves interpreter 'bash' on win32 through the built "
        + 'runtime lib (gsd-core/bin/lib), which is not present. Run `npm run build:lib` first — '
        + '`npm test` does this for you via its pretest script.',
      { cause },
    );
  }
  return hooksSurface.resolveBashExecutable();
}

/**
 * Run a hook script, matching how tests/read-guard.test.cjs and
 * tests/workflow-guard.test.cjs invoke hooks/*.js today:
 * `execFileSync(process.execPath, [HOOK_PATH, ...args], ...)`.
 *
 * The hook surface this seam replaces is not node-only: 4 of the 23 local
 * wrappers being migrated drive `bash` guard/gate scripts directly
 * (tests/execute-phase-worktree-guard.test.cjs:59,
 * tests/graphify-auto-update.slow.test.cjs:248,
 * tests/worktree-cleanup.test.cjs:1549, tests/worktree-safety.test.cjs:4641).
 * Rather than add a fourth spawn primitive for one more binary, the target
 * interpreter is a parameter here. It is EXPLICIT, never inferred from
 * `target`'s extension — guessing an interpreter from a path fails silently
 * on a script whose name does not match its shebang.
 *
 * @param {string} target - the first argv element handed to the
 *   interpreter. Normally an absolute path to the hook/guard/gate script
 *   being run. But for an interpreter invoked with an inline program (e.g.
 *   `bash -c '<script text>'`), this is that interpreter's own flag —
 *   `'-c'` — with the actual program text supplied as the first element of
 *   `args`, not as `target` itself.
 * @param {string[]} [args] - extra argv for the hook. When `target` is an
 *   interpreter flag like `'-c'`, this is where the inline program text and
 *   its own argv go.
 * @param {object} [options] - see spawnSeam.
 * @param {string} [options.interpreter] - binary used to run `target`.
 *   Defaults to `process.execPath` (matching read-guard/workflow-guard
 *   today); pass `'bash'` to run a shell script instead (on win32, Git Bash —
 *   see resolveInterpreter).
 */
function runHook(target, args = [], options = {}) {
  const { interpreter = process.execPath, ...spawnOptions } = options;
  assertArgv(args);
  const command = resolveInterpreter(interpreter);
  if (command === null) {
    // Validate as spawnSeam would, so a contract violation throws on every
    // host, not only on one that has Git Bash.
    resolveTimeoutMs(spawnOptions.timeoutMs);
    return finishSeamResult({
      error: Object.assign(new Error(GIT_BASH_NOT_FOUND), { code: 'ENOENT' }),
      status: null,
      signal: null,
      stdout: '',
      stderr: GIT_BASH_NOT_FOUND,
    });
  }
  return spawnSeam(command, [target, ...args], spawnOptions);
}

module.exports = {
  runNode,
  runGit,
  runHook,
  runSeamAsync,
  runGitAsync,
  OUTCOME,
  toSeamResult: finishSeamResult,
  formatSeamResult,
  assertSeamExit,
  requireExited,
  STDERR_TAIL_CHARS,
  SPAWN_LOG_ENV,
  SLOW_SPAWN_ENV,
  SPAWN_RECORD_TYPE,
  DEFAULT_TIMEOUT_MS,
  NEAR_MISS_BOUND_FRACTION,
  recordSpawnIfNoteworthy,
  SEAM_ENV_DEFAULTS,
  withSeamEnvDefaults,
  INFLIGHT_DIR_ENV,
};
