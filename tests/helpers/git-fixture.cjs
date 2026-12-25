'use strict';

/**
 * git-fixture — the shared throw-on-failure mechanism for process-seam
 * results, its non-throwing counterpart, plus a throw-preserving wrapper
 * over the seam's `runGit`.
 *
 * Why this exists: `execSync`/`execFileSync` throw on any non-zero exit,
 * and 237+ sites in this repo's test suite are written against that throw —
 * they read `err.status`, `err.stdout`, `err.stderr`. `tests/helpers/
 * process-seam.cjs` deliberately never throws (see its own header): every
 * outcome, including a non-zero exit, a timeout, or a spawn failure, comes
 * back as data on a discriminated-union result. Migrating a throwing
 * `execSync`/`execFileSync` call site straight onto the seam without this
 * wrapper would silently turn a loud test failure (an uncaught throw) into
 * a quiet one (a result object nobody checked) — exactly the kind of
 * regression a migration must not introduce.
 *
 * `throwIfFailed` is that mechanism: given any process-seam result and a
 * human-readable name for what ran, it throws in the shape the legacy
 * `execSync`/`execFileSync` idiom produced, with the seam's typed fields
 * attached alongside it — or returns quietly on a clean exit. `gitOrThrow`
 * is `throwIfFailed` specialized to `runGit`. Every other local test helper
 * that needs the same throw-on-failure bridge (over `runNode`, `runHook`,
 * etc.) calls `throwIfFailed` directly instead of hand-rolling its own copy
 * of this shape — five call sites did exactly that before this module
 * exported it, and drifted from each other in the process (#3144).
 *
 * `toLegacyResult` is the non-throwing sibling: call sites that already
 * branch on exit status as data (never wanted a throw) still need the
 * result reshaped onto the legacy `{ status, stdout, stderr }` field names
 * their assertions read — ~8 test files hand-rolled that identical mapping
 * before this module exported it too (#3147).
 *
 * `tests/helpers/process-seam.cjs` itself is NOT modified by this module —
 * its never-throws contract is intact; this is a layer on top, not a change
 * underneath.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runGit, runGitAsync, OUTCOME } = require('./process-seam.cjs');
const { platformSkip } = require('./bash-probe.cjs');

/**
 * The git plumbing class norm, in milliseconds, for call sites that pass a
 * bound explicitly; `timeouts.cjs` re-exports it as `GIT_TIMEOUT_MS` with its
 * evidence. `gitOrThrow` does not apply it: a call without `timeoutMs`
 * finishes when git exits, bounded only by the seam's default.
 */
const DEFAULT_GIT_TIMEOUT_MS = 15000;

/**
 * Timeout for git calls that CONSTRUCT a fixture repository, in milliseconds.
 *
 * A distinct class from `DEFAULT_GIT_TIMEOUT_MS` above, which describes
 * plumbing READS (rev-parse, branch, log) against an existing repo.
 * Building a repository issues several sequential spawns — `createFixture`'s
 * template build (`tests/fixtures/index.cjs`, once per shape since #6336) runs
 * `init`, config writes, `add -A` and `commit` — and
 * `init`/`commit` each write dozens of files. On Windows every one of those
 * spawns is Defender-scanned, so the construction sequence is materially
 * heavier than any single read.
 *
 * CI (PR #3323, `full test (windows-latest, 22, shard 2/3)`) recorded
 * `gitOrThrow: git init failed — outcome=timed_out exitCode=null` and the same
 * for `git commit --allow-empty`, with sibling tests in the same block taking
 * 15.6-22.0s, while every other lane — including windows-latest node 24, all
 * three shards — passed the same commit. That is a bound sized for the wrong
 * class, not a slow machine: the identical conclusion, in the identical job,
 * that `HOOK_FANOUT_TIMEOUT_MS` records for PR #3285.
 *
 * 60000ms is 4x the bound that failed and half `INSTALL_TIMEOUT_MS` — the same
 * ratio `HOOK_FANOUT_TIMEOUT_MS` uses, and the right order for a call that is
 * far heavier than a plumbing read but much lighter than a full installer run.
 */
const GIT_FIXTURE_TIMEOUT_MS = 60000;

/**
 * Throw on anything other than a clean (exit 0) process-seam result,
 * preserving the legacy `execSync`/`execFileSync` throw-on-failure idiom
 * that existing test code is written against. Returns quietly (no return
 * value) on a clean exit — callers that need `stdout` read it off `result`
 * themselves; this only decides whether to throw.
 *
 * @param {object} result - a process-seam result: `{outcome, exitCode,
 *   stdout, stderr, timedOut, signal}` (plus any seam-specific fields,
 *   e.g. `code`, which are ignored here).
 * @param {string} displayName - human string naming what ran, e.g.
 *   `'git commit -m seed'` or `'bash <quick-guard snippet>'`. Embedded in
 *   the thrown message so failures are attributable at a glance.
 * @throws {Error} On any non-zero exit, timeout, kill, or spawn failure.
 *   The thrown error carries, as own properties:
 *   - `status` — the exit code (the legacy `execSync`/`execFileSync` name;
 *     this repo's migrated catch blocks read `err.status`, e.g.
 *     tests/worktree-safety.test.cjs:1361, tests/read-guard.test.cjs:160,
 *     tests/security-scan.security.test.cjs:201).
 *   - `exitCode` — the same value as `status` (the seam's own name; both
 *     are aliases on purpose, not a rename).
 *   - `stdout`, `stderr` — strings.
 *   - `signal` — the seam's `signal` field.
 *   - `timedOut` — the seam's `timedOut` field.
 *   - `outcome` — the seam's `OUTCOME` discriminant.
 */
function throwIfFailed(result, displayName) {
  if (result.outcome === OUTCOME.EXITED && result.exitCode === 0) {
    return;
  }

  const err = new Error(
    `${displayName} failed — outcome=${result.outcome} exitCode=${result.exitCode} ` +
      `stderr=${result.stderr.trim()}`
  );
  err.status = result.exitCode;
  err.exitCode = result.exitCode;
  err.stdout = result.stdout;
  err.stderr = result.stderr;
  err.signal = result.signal;
  err.timedOut = result.timedOut;
  err.outcome = result.outcome;
  throw err;
}

/**
 * Run `git` via the process seam and throw on anything other than a clean
 * exit, preserving the legacy `execSync`/`execFileSync` throw-on-failure
 * idiom that existing test code is written against.
 *
 * @param {string[]} args - argv passed to git (never shell-interpreted).
 * @param {object} [options] - forwarded to `runGit`; see process-seam.cjs.
 *   `options.timeoutMs` is passed on as given; when it is omitted or
 *   `undefined`, the seam's default is the only bound.
 * @returns {string} `stdout` on a clean (exit 0) run.
 * @throws {Error} See `throwIfFailed` for the exact shape thrown.
 */
function gitOrThrow(args, options = {}) {
  const r = runGit(args, options);

  throwIfFailed(r, `gitOrThrow: \`${['git', ...args].join(' ')}\``);
  return r.stdout;
}

/**
 * `gitOrThrow` over `runGitAsync`: no kill bound (#7259), for rows that assert
 * results and must not fail on a loaded host.
 *
 * @param {string[]} args - argv passed to git (never shell-interpreted).
 * @param {{cwd?:string, env?:object, input?:string}} [options] - forwarded to
 *   `runGitAsync`, which rejects `timeoutMs`.
 * @returns {Promise<string>} `stdout` on a clean (exit 0) run.
 * @throws {Error} Rejects as `throwIfFailed` throws.
 */
async function gitOrThrowAsync(args, options = {}) {
  const r = await runGitAsync(args, options);

  throwIfFailed(r, `gitOrThrowAsync: \`${['git', ...args].join(' ')}\``);
  return r.stdout;
}

/**
 * The NON-throwing counterpart to `throwIfFailed`: maps any process-seam
 * result onto the legacy `execSync`/`execFileSync` `{ status, stdout,
 * stderr }` shape, without ever throwing. For call sites that already read
 * exit status as data (they branch on `.status`/`.stdout`/`.stderr`
 * themselves) rather than wanting a throw on failure — the same "the shape
 * is defined once rather than re-derived per suite" motivation as
 * `throwIfFailed`, just for the non-throwing half of the split. Before this
 * export existed, ~8 test files hand-rolled the identical three-line mapping
 * (#3147 pre-PR review finding).
 *
 * This is intentionally a bare mapping and nothing more: some call sites
 * layer additional site-specific behavior on top (an extra field, a parsed
 * JSON body in place of raw `stdout`, etc.) — those compose `toLegacyResult`
 * as a building block (e.g. `{ ...toLegacyResult(result), extra }`) rather
 * than folding their extra behavior into this helper, so this shape stays
 * exactly one thing everywhere it's used.
 *
 * @param {object} result - a process-seam result: `{outcome, exitCode,
 *   stdout, stderr, timedOut, signal}` (plus any seam-specific fields).
 * @returns {{status: number|null, stdout: string, stderr: string}} —
 *   `status` is the legacy `spawnSync`/`execFileSync` field name for
 *   `result.exitCode`; `stdout`/`stderr` pass through unchanged.
 */
function toLegacyResult(result) {
  return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}

/**
 * True when `name` can be a directory name on this platform: Windows rejects
 * `< > : " | ? * \` and control characters and strips a trailing space or dot;
 * POSIX filesystems accept them.
 * @param {string} name
 * @returns {boolean}
 */
function isFsLegalName(name) {
  return process.platform !== 'win32'
    || (!/[<>:"|?*\\]|[ .]$/.test(name) && [...name].every((c) => c.charCodeAt(0) > 0x1f));
}

/** What `execFileSync` makes of a spawn result: its stdout, or a throw carrying `status`, `stdout` and `stderr`. */
function stdoutOrThrow(result) {
  throwIfFailed({ outcome: OUTCOME.EXITED, exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal, timedOut: false }, 'git');
  return result.stdout;
}

/**
 * Watch (and optionally fake) every `git` child the code under test spawns, through the
 * `child_process` module object, restored by the test context. `intercept(args, opts, fn)`
 * returns a fake `spawnSync` result to replace the call, or `undefined` to run it for real. An
 * `execFileSync` caller gets what the real call gives: the fake's stdout, or a thrown error that carries
 * `status`, `stdout` and `stderr` when the fake exited non-zero.
 * `childProcess` defaults to the real module; a file that has Windows-sensitive branches passes
 * its own `require('node:child_process')`, so the conformance-tier classifier still sees it spawn git.
 * @param {{mock: {method: Function}}} t - the node:test context
 * @param {(args: string[], opts: object|undefined, fn: string) => (object|undefined)} intercept
 * @param {typeof import('node:child_process')} [childProcess]
 */
function interceptGit(t, intercept, childProcess = require('node:child_process')) {
  for (const fn of ['spawnSync', 'execFileSync']) {
    const real = childProcess[fn];
    t.mock.method(childProcess, fn, function (cmd, args, opts, ...rest) {
      if (path.basename(String(cmd)).replace(/\.exe$/, '') === 'git') {
        const fake = intercept(args, opts, fn);
        if (fake !== undefined) return fn === 'spawnSync' ? fake : stdoutOrThrow(fake);
      }
      return real.call(this, cmd, args, opts, ...rest);
    });
  }
}

/**
 * The fake result of a `git` spawn, for an `interceptGit` callback: the one owner of the result shape.
 * @param {string} [stdout]
 * @param {number} [status]
 * @param {string} [stderr]
 * @returns {{ status: number, stdout: string, stderr: string, signal: null, pid: number, output: [null, string, string] }}
 */
function fakeGit(stdout = '', status = 0, stderr = '') {
  return { status, stdout, stderr, signal: null, pid: 0, output: [null, stdout, stderr] };
}

/**
 * The fake result of a `git` spawn that exited 1 with `stderr`.
 * @param {string} stderr
 */
function failedGit(stderr) {
  return fakeGit('', 1, stderr);
}

/**
 * A repo `info/<name>` path, as git resolves it (worktrees and `GIT_DIR` included), with its
 * directory created: a repo made without template files has no `info/`, and a write would throw.
 * @param {string} cwd
 * @param {string} name
 * @returns {string}
 */
function infoFile(cwd, name) {
  const file = path.resolve(cwd, gitOrThrow(['rev-parse', '--git-path', `info/${name}`], { cwd }).trim());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

/**
 * The repo's `info/exclude` path, with its directory created.
 * @param {string} cwd
 * @returns {string}
 */
function excludeFile(cwd) {
  return infoFile(cwd, 'exclude');
}

/**
 * The text of `info/exclude`, or '' when the file does not exist.
 * @param {string} cwd
 * @returns {string}
 */
function readExclude(cwd) {
  const file = excludeFile(cwd);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/**
 * Git's own answer on whether a path is ignored, tracked or not: the proof that a rule was written,
 * in place of reading the rule file back. Exit 1 is git's "not ignored"; any other failure (128, a
 * timeout) is no answer and throws.
 * @param {string} cwd
 * @param {string} rel
 * @returns {boolean}
 */
function isIgnored(cwd, rel) {
  try {
    gitOrThrow(['check-ignore', '--no-index', '-q', '--', rel], { cwd });
  } catch (err) {
    if (err.status === 1) return false;
    throw err;
  }
  return true;
}

/**
 * The size of `info/exclude` in bytes, 0 when the file does not exist: a size that did not move
 * proves nothing was appended, and one that grew proves a write, without reading the text back.
 * @param {string} cwd
 * @returns {number}
 */
function excludeSize(cwd) {
  const file = excludeFile(cwd);
  return fs.existsSync(file) ? fs.statSync(file).size : 0;
}

/**
 * Write the repo's `info/attributes` (path from `infoFile`, directory created).
 * @param {string} cwd
 * @param {string} text
 */
function writeInfoAttributes(cwd, text) {
  fs.writeFileSync(infoFile(cwd, 'attributes'), text);
}

/** Write each `rels` path under `cwd` with an empty JSON object and commit the tree (#5505: a tracked state.json). */
function commitJsonFiles(cwd, rels) {
  for (const rel of rels) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), '{}\n');
  }
  gitOrThrow(['add', '-A'], { cwd });
  gitOrThrow(['commit', '-m', 'track state.json'], { cwd });
}

/** Create a symlink; false when the host forbids it (unprivileged Windows raises EPERM), so the caller skips with `symlinkSkip()`. */
function canSymlink(target, link, type) {
  try { fs.symlinkSync(target, link, type); } catch (err) { if (err.code === 'EPERM') return false; throw err; }
  return true;
}
/** The skip reason for a host that forbids symlinks, announced as a named skipped test like every host-capability skip. */
const symlinkSkip = () => platformSkip('creating a symlink needs a privilege on this platform');

module.exports = {
  canSymlink,
  symlinkSkip,
  commitJsonFiles,
  excludeFile,
  excludeSize,
  isIgnored,
  fakeGit,
  failedGit,
  writeInfoAttributes,
  gitOrThrow,
  interceptGit,
  readExclude,
  isFsLegalName,
  gitOrThrowAsync,
  throwIfFailed,
  toLegacyResult,
  DEFAULT_GIT_TIMEOUT_MS,
  GIT_FIXTURE_TIMEOUT_MS,
};
