'use strict';

// Shared harness for tests/gsd-secret-read-guard*.test.cjs (#7102): the files split one 700 s file
// into parts that run in parallel inside a run-tests chunk; the hook seam, scan wrappers and assertion helpers live here once.

const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const fc = require('fast-check');
const { runHook: runHookSeam, runNode, runSeamAsync } = require('./process-seam.cjs');
const { QUICK_SPAWN_TIMEOUT_MS } = require('./timeouts.cjs');

const HOOK_PATH = path.join(__dirname, '..', '..', 'hooks', 'gsd-secret-read-guard.js');
// In process: the limits rows below sit on either side of, and the Bash
// leg with a count of the span readers' work.
// A hook with no `require.main` guard runs when required, and its stdin handler exits this
// process at rc 0 with the file unfinished. The Self-test report runs this file against
// the base as well, so ask a throwaway process first. The in-process rows then fail on
// such a base rather than ending the run.
const inProcess = runNode(['-p', `typeof require(${JSON.stringify(HOOK_PATH)}).scanBashCommand`], {
  input: '',
  timeoutMs: QUICK_SPAWN_TIMEOUT_MS,
}).stdout.trim() === 'function';
const hookApi = inProcess ? require(HOOK_PATH) : {};
const { spanReaderSteps, MAX_COMMAND_LENGTH } = hookApi;
// The Bash leg's verdict as main() reaches it (scanBashReadings): in each env -S reading,
// the secret scan, the debugger-spawn check, then both again with spans closed by bash 5's
// grammar.
const checkBashCommand = (cmd) => hookApi.scanBashReadings(cmd).block;
// The grammar scan's own verdict and reader steps, run on what main()'s first two scans leave
// of the command's budgets. Since #6136 the first scan denies a nest more than three levels
// deep as `nesting-too-deep`, and main() stops there. The grammar scan still meets such a nest
// where the counting scans do not enter it (behind a `)` in a comment), so the rows that pin
// its depth limit and its step bound read it here too. A stack overflow is
// `command-too-complex`, as main() makes it.
const grammarScan = (cmd) => {
  const run = (scan) => {
    try {
      return scan(cmd);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return { code: 'command-too-complex', text: '' };
    }
  };
  run(hookApi.scanBashCommand);
  run(hookApi.scanDebuggerSpawn);
  const before = hookApi.spanReaderSteps();
  const verdict = run(hookApi.scanBashByGrammar);
  return { verdict, steps: hookApi.spanReaderSteps() - before };
};
// Run in a child process by countInChild, never in this file's process: it patches the array
// builtins, and an iterator patch leaves V8's array-iterator fast path off for the rest of the
// process. It scans `cmd` as the hook does on a large budget and reports the verdict, the array
// elements the builtins copied or walked, and the bytes the scan allocated. Each call of slice,
// concat, flat, toSpliced, toSorted, toReversed, with, Array.from and structuredClone is charged
// the elements it returns; map, filter and an iterator over an array (spread, for...of,
// destructuring) the elements of the array they walk. Past `cap` a charge throws, so a quadratic
// copy stops early. A copy written as a hand loop calls none of them and is not counted. The
// bytes are the heap's growth up to each collection (v8.GCProfiler's statistics, returned when it
// stops) plus its growth since the last one: what the code allocated, however often the engine
// collects, with no wait for an event to arrive.
function measureInChild(hookPath, cmd, cap) {
  const v8 = require('node:v8');
  const hook = require(hookPath);
  const AP = Array.prototype;
  const CAP = new Error('array elements past the cap');
  let elements = 0;
  let counting = true;
  const charge = (n) => {
    if (!counting) return;
    elements += n;
    if (elements > cap) throw CAP;
  };
  const countReturned = (name) => {
    const original = AP[name];
    if (typeof original !== 'function') return;
    AP[name] = function () {
      const out = original.apply(this, arguments);
      charge(out.length);
      return out;
    };
  };
  for (const name of ['slice', 'concat', 'flat', 'toSpliced', 'toSorted', 'toReversed', 'with']) countReturned(name);
  for (const name of ['map', 'filter']) {
    const original = AP[name];
    AP[name] = function () {
      charge(this.length);
      return original.apply(this, arguments);
    };
  }
  const values = AP[Symbol.iterator];
  AP[Symbol.iterator] = function () {
    charge(this.length);
    return values.call(this);
  };
  const from = Array.from;
  Array.from = function () {
    const out = from.apply(this, arguments);
    charge(out.length);
    return out;
  };
  const clone = globalThis.structuredClone;
  globalThis.structuredClone = function () {
    const out = clone.apply(this, arguments);
    if (Array.isArray(out)) charge(out.length);
    return out;
  };
  const big = 64 * hook.MAX_SCAN_CHARACTERS;
  const heapUsed = () => v8.getHeapStatistics().used_heap_size;
  const profiler = new v8.GCProfiler();
  const start = heapUsed();
  profiler.start();
  let verdict = null;
  let capped = false;
  try {
    verdict = hook.scanBashCommand(cmd, big, big, big) || hook.scanDebuggerSpawn(cmd) || hook.scanBashByGrammar(cmd);
  } catch (e) {
    if (e !== CAP) throw e;
    capped = true;
  }
  const end = heapUsed();
  counting = false;
  let allocated = 0;
  let previous = start;
  for (const { beforeGC, afterGC } of profiler.stop().statistics) {
    allocated += Math.max(0, beforeGC.heapStatistics.usedHeapSize - previous);
    previous = afterGC.heapStatistics.usedHeapSize;
  }
  allocated += Math.max(0, end - previous);
  process.stdout.write(JSON.stringify({ verdict, elements, capped, allocated }));
}
// Run on a worker thread by countOnWorker, never on this file's thread: it patches the array
// builtins, and an iterator patch leaves V8's array-iterator fast path off for the rest of the
// isolate. It scans `cmd` as the hook does on a large budget and reports the verdict, the array
// elements the builtins copied or walked, and the bytes the scan allocated. Each call of slice,
// concat, flat, toSpliced, toSorted, toReversed, with, Array.from and structuredClone is charged
// the elements it returns; map, filter and an iterator over an array (spread, for...of,
// destructuring) the elements of the array they walk. Past `cap` a charge throws, so a quadratic
// copy stops early. A copy written as a hand loop calls none of them and is not counted. The
// bytes are the heap's growth up to each collection (v8.GCProfiler's statistics, returned when it
// stops) plus its growth since the last one: what the code allocated, however often the engine
// collects, with no wait for an event to arrive. A worker inherits the parent's V8 coverage, which
// slows the scan and adds to what it allocates, so the thread stops precise coverage through an
// inspector session before it measures and starts it again before it writes the result (v8.stopCoverage()
// leaves it off at exit, and Node prints two "Precise coverage has not been started" lines). A failed
// post reaches only its callback, where a throw becomes a warning, so `post` throws it after post returns.
function measureOnWorker(hookPath, cmd, cap, shippedWork) {
  const v8 = require('node:v8');
  let session = null;
  const post = (method, params) => {
    let failure = null;
    session.post(method, params, (error) => {
      failure = error;
    });
    if (failure) throw failure;
  };
  if (process.env.NODE_V8_COVERAGE) {
    session = new (require('node:inspector').Session)();
    session.connect();
    post('Profiler.enable');
    post('Profiler.stopPreciseCoverage');
  }
  const hook = require(hookPath);
  const AP = Array.prototype;
  const CAP = new Error('array elements past the cap');
  let elements = 0;
  let counting = true;
  const charge = (n) => {
    if (!counting) return;
    elements += n;
    if (elements > cap) throw CAP;
  };
  const countReturned = (name) => {
    const original = AP[name];
    if (typeof original !== 'function') return;
    AP[name] = function () {
      const out = original.apply(this, arguments);
      charge(out.length);
      return out;
    };
  };
  for (const name of ['slice', 'concat', 'flat', 'toSpliced', 'toSorted', 'toReversed', 'with']) countReturned(name);
  for (const name of ['map', 'filter']) {
    const original = AP[name];
    AP[name] = function () {
      charge(this.length);
      return original.apply(this, arguments);
    };
  }
  const values = AP[Symbol.iterator];
  AP[Symbol.iterator] = function () {
    charge(this.length);
    return values.call(this);
  };
  const from = Array.from;
  Array.from = function () {
    const out = from.apply(this, arguments);
    charge(out.length);
    return out;
  };
  const clone = globalThis.structuredClone;
  globalThis.structuredClone = function () {
    const out = clone.apply(this, arguments);
    if (Array.isArray(out)) charge(out.length);
    return out;
  };
  const big = 64 * hook.MAX_SCAN_CHARACTERS;
  const heapUsed = () => v8.getHeapStatistics().used_heap_size;
  const profiler = new v8.GCProfiler();
  const start = heapUsed();
  profiler.start();
  let verdict = null;
  let capped = false;
  try {
    verdict = hook.scanBashCommand(cmd, big, big, shippedWork ? hook.MAX_SCAN_WORK : big) || hook.scanDebuggerSpawn(cmd) || hook.scanBashByGrammar(cmd);
  } catch (e) {
    if (e !== CAP) throw e;
    capped = true;
  }
  const end = heapUsed();
  counting = false;
  let allocated = 0;
  let previous = start;
  for (const { beforeGC, afterGC } of profiler.stop().statistics) {
    allocated += Math.max(0, beforeGC.heapStatistics.usedHeapSize - previous);
    previous = afterGC.heapStatistics.usedHeapSize;
  }
  allocated += Math.max(0, end - previous);
  const { threadId } = require('node:worker_threads');
  if (session) post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  process.stdout.write(JSON.stringify({ verdict, elements, capped, allocated, pid: process.pid, threadId }));
}
// Runs `src` on a worker thread of this process and resolves the JSON it writes to stdout once
// the thread has exited. No spawn, no timer: the wait ends when the thread does, so a slow
// machine makes the measurement longer, never wrong. A non-zero exit rejects naming the code and
// the thread's stderr; an uncaught throw in the thread rejects with that error.
const runInWorker = (src) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(src, { eval: true, stdout: true, stderr: true });
    let out = '';
    let err = '';
    worker.stdout.setEncoding('utf8');
    worker.stderr.setEncoding('utf8');
    worker.stdout.on('data', (c) => {
      out += c;
    });
    worker.stderr.on('data', (c) => {
      err += c;
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) return reject(new Error(`worker exit ${code}: ${err}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(e);
      }
    });
  });
// The command `build` returns, measured by measureOnWorker on a worker thread awaited to its exit,
// with no spawn bound. The worker's heap and array builtins are its own, so the patches never
// reach this thread. `shippedWork` keeps the hook's own MAX_SCAN_WORK (#5492).
const countOnWorker = (build, cap, shippedWork = false) =>
  runInWorker(`(${measureOnWorker})(${JSON.stringify(HOOK_PATH)}, (${build})(), ${cap}, ${shippedWork});`);
// The command `build` returns, measured by measureInChild in a child process with coverage off
// (an inherited NODE_V8_COVERAGE slows the scan and adds to what it allocates).
const measureProgram = (build, cap) => `(${measureInChild})(${JSON.stringify(HOOK_PATH)}, (${build})(), ${cap});`;
const countInChild = (build, cap) => {
  const r = runNode(['-e', measureProgram(build, cap)], { env: { ...process.env, NODE_V8_COVERAGE: '' } });
  assert.equal(r.exitCode, 0, `child exit ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
// #7259: countInChild without the seam's 60 s kill bound, for the row whose scan covers 1 MiB and
// must not be killed by a loaded host. Same child program, run through runSeamAsync.
const countInChildAsync = async (build, cap) => {
  const r = await runSeamAsync(process.execPath, ['-e', measureProgram(build, cap)], { env: { ...process.env, NODE_V8_COVERAGE: '' } });
  assert.equal(r.exitCode, 0, `child exit ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
// grammarScan in a child process whose stack is pinned at `stackKb` KB (V8's --stack-size),
// for a row whose verdict depends on where the stack runs out. It stays a child process because
// V8's `--stack-size` (KB, no worker bootstrap frames) is what pins the stack, and its scan is
// bounded by reader steps, not CPU-heavy.
function grammarScanChild(hookPath, cmd) {
  const hook = require(hookPath);
  const run = (scan) => {
    try {
      return scan(cmd);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return { code: 'command-too-complex', text: '' };
    }
  };
  run(hook.scanBashCommand);
  run(hook.scanDebuggerSpawn);
  const before = hook.spanReaderSteps();
  const verdict = run(hook.scanBashByGrammar);
  process.stdout.write(JSON.stringify({ verdict, steps: hook.spanReaderSteps() - before }));
}
const grammarScanOnStack = (build, stackKb) => {
  const src = `(${grammarScanChild})(${JSON.stringify(HOOK_PATH)}, (${build})());`;
  const r = runNode([`--stack-size=${stackKb}`, '-e', src], { env: { ...process.env, NODE_V8_COVERAGE: '' } });
  assert.equal(r.exitCode, 0, `child exit ${r.exitCode}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};

// #5784: the hook reads its crash policy from its environment, so an ambient
// GSD_SECRET_READ_GUARD_ON_CRASH in the shell running this file would flip
// every fail-open cell. Each spawn starts from process.env without it; the
// opt-in cells pass it back explicitly.
const ON_CRASH_ENV = 'GSD_SECRET_READ_GUARD_ON_CRASH';
function hookEnv(extra = {}) {
  const env = { ...process.env };
  delete env[ON_CRASH_ENV];
  return { ...env, ...extra };
}

function runHook(payload, { cwd, env: extraEnv } = {}) {
  const r = runHookSeam(HOOK_PATH, [], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: hookEnv(extraEnv),
    ...(cwd === undefined ? {} : { cwd }),
  });
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

const read = (file_path) => ({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path } });
const grep = (tool_input) => ({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'KEY', ...tool_input } });
const bash = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

// A property that spawns the hook as a subprocess costs a process per run, so
// the fast-check runs stay small; the seed is fixed so a failure reproduces.
// fast-check prints the seed and the counterexample on failure.
const PROPERTY_RUNS = { seed: 4856, numRuns: 40 };
// A bare secret name, or one behind a directory, in the shapes the name
// predicate classifies as secret (`.ENV` covers the case-folded filesystems).
const SECRET_NAMES = ['.env', '.env.local', '.secrets', 'config/.env.production', '.ENV'];
const SECRET = fc.constantFrom(...SECRET_NAMES);

function assertAllowed(r, label) {
  assert.equal(r.status, 0, `${label}: expected allow (exit 0), got exit ${r.status}; stdout=${r.stdout}`);
  assert.equal(r.stdout, '', `${label}: an allow must emit nothing on stdout`);
}

function assertBlocked(r, label, { code = 'secret-read', tool, path: expectedPath } = {}) {
  assert.equal(r.status, 2, `${label}: expected block (exit 2), got exit ${r.status}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block', label);
  assert.equal(out.code, code, `${label}: code`);
  if (tool !== undefined) assert.equal(out.tool, tool, `${label}: tool`);
  if (expectedPath !== undefined) assert.equal(out.path, expectedPath, `${label}: path`);
  assert.equal(typeof out.reason, 'string');
  assert.ok(out.reason.length > 0, `${label}: reason present`);
  assert.equal(r.stderr, out.reason, `${label}: stderr must carry the plain reason string (deny stderrPayload)`);
  return out;
}

// A block whose code is `command-too-complex` or `secret-read`: a line one of
// next's readings denies as a read and another as too complex.
function assertBlockedEitherCode(r, label) {
  assert.equal(r.status, 2, `${label}: expected block (exit 2), got exit ${r.status}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block', label);
  assert.ok(out.code === 'command-too-complex' || out.code === 'secret-read', `${label}: code ${out.code}`);
  assert.equal(out.tool, 'Bash', `${label}: tool`);
  return out;
}

// The Bash verdict main() gives, in process: the scanners the hook exports, in
// main's order, the first block winning. scanFurtherReading is #5779's further
// reading, which main runs last.
function bashVerdict(cmd) {
  const { scanBashReadings, scanFurtherReading } = require(HOOK_PATH);
  return scanBashReadings(cmd).block || scanFurtherReading(cmd);
}

// The #5779 row lists and properties that use these helpers read each command
// in process (bashVerdict, a stack overflow read as command-too-complex, as
// main reads it). Every 50th command they read also runs the hook as a
// process, which must give the same verdict.
let processChecks = 0;
function checkedBashVerdict(cmd) {
  let v;
  try {
    v = bashVerdict(cmd);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    v = { code: 'command-too-complex', text: '' };
  }
  if (processChecks++ % 50 === 0) {
    const r = runHook(bash(cmd));
    if (v === null) assertAllowed(r, cmd);
    else assertBlocked(r, cmd, { code: v.code, tool: 'Bash', ...(v.code === 'secret-read' ? { path: v.text } : {}) });
  }
  return v;
}
const assertBashAllowed = (cmd) => assert.equal(checkedBashVerdict(cmd), null, cmd);
// `expected` is the path a secret-read reports, or `{ code }` where another reading of the
// command blocks it first with a code of its own (next's xargs reading, #6408).
function assertVerdict(v, expected, cmd) {
  // `via` lists the git steps a read was reached through (#5492), and rows about it assert it themselves. Only it is
  // set aside, so a verdict with any other field fails here.
  const { via, ...rest } = v || {};
  if (via !== undefined) assert.ok(Array.isArray(via) && via.length > 0 && via.every((step) => typeof step === 'string'), `${cmd}: via`);
  if (typeof expected === 'string') assert.deepEqual(v && rest, { code: 'secret-read', text: expected }, cmd);
  else assert.equal(v && v.code, expected.code, cmd);
}
const assertBashBlocked = (cmd, expected) => assertVerdict(checkedBashVerdict(cmd), expected, cmd);
const UNRENDERED = { code: 'xargs-stdin-unrendered' };
const INPUT_UNSEEN = { code: 'xargs-input-unseen' };
// The hook's exit status for a Bash command: 2 for a block, 0 for an allow.
const bashStatus = (cmd) => (checkedBashVerdict(cmd) === null ? 0 : 2);

module.exports = {
  HOOK_PATH,
  inProcess,
  hookApi,
  spanReaderSteps,
  MAX_COMMAND_LENGTH,
  checkBashCommand,
  grammarScan,
  measureOnWorker,
  runInWorker,
  countOnWorker,
  measureInChild,
  countInChild,
  countInChildAsync,
  grammarScanChild,
  grammarScanOnStack,
  ON_CRASH_ENV,
  hookEnv,
  runHook,
  read,
  grep,
  bash,
  PROPERTY_RUNS,
  SECRET_NAMES,
  SECRET,
  assertAllowed,
  assertBlocked,
  assertBlockedEitherCode,
  bashVerdict,
  checkedBashVerdict,
  assertBashAllowed,
  assertVerdict,
  assertBashBlocked,
  UNRENDERED,
  INPUT_UNSEEN,
  bashStatus,
};
