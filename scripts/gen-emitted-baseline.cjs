#!/usr/bin/env node
'use strict';

/**
 * gen-emitted-baseline.cjs — publishes the emitted-baseline artifact the
 * differential attribution check reads via `resolveBaseline()` (#2724, ADR-2719 §5).
 *
 * ## Why this exists
 *
 * Phase 3 (#2723) built `resolveBaseline()` (tests/helpers/emitted-baseline.cjs) and its
 * cache-key staleness discipline, but nothing produced the artifact it reads — the
 * dual-run window instead read the baseline straight off the committed golden fixtures
 * at the base ref (`baselineManifestsAtRef`). Phase 4 deletes those fixtures, so
 * something has to build and publish `{version, sha, manifests, sizes}` for real.
 *
 * ## What it does
 *
 * Builds the emitted manifest set (one real installer spawn per MANIFEST_FAMILIES entry,
 * measured by up to `--jobs N` worker processes at once, #7252) and the workflow/agent size
 * maps for the tree at `--dir <path>` (default: THIS script's own checkout — i.e.
 * whatever commit is currently checked out where `gen-emitted-baseline.cjs` itself
 * lives). Writes the result to `--out <path>` (default `.gsd-cache/emitted-baseline.json`).
 *
 * `--dir` decouples "which copy of this script runs" from "which tree gets measured"
 * (#2767). The MEASUREMENT SCHEMA — this script, and the `currentManifests`/
 * `currentSizes`/`buildParityManifest` functions it calls — always comes from wherever
 * `gen-emitted-baseline.cjs` itself is being run from (relative `require`s resolve
 * there); only the tree being measured (which `bin/install.js` gets spawned, which
 * `hooks/`/`gsd-core/workflows/`/`agents/` get read) moves to `--dir`. That is what lets
 * a differential apply ONE definition of "the emitted manifest" to two different
 * commits and stay comparable even as that definition evolves — see
 * `tests/helpers/emitted-runtime.cjs`'s `buildBaselineAtRef` for the caller that
 * exercises this for real, and why it must NOT run the `--dir` tree's own copy of this
 * script (which may be an older version, or — for any base ref that predates the PR
 * that added this script at all — may not exist there yet).
 *
 * ## Callers
 *
 *   1. CI's push-to-`next` job runs this straight after `next` advances (no `--dir`,
 *      measuring its own checkout), then uploads `.gsd-cache/emitted-baseline.json` as a
 *      cache entry keyed on the merge sha (.github/workflows/test.yml,
 *      `publish-emitted-baseline` job).
 *   2. `tests/emitted-attribution.test.cjs`'s real-tree test passes
 *      `buildBaselineAtRef` (tests/helpers/emitted-runtime.cjs) to `resolveBaseline()`
 *      as the `buildFallback` for a cache miss: it checks out `base` into a throwaway
 *      `git worktree`, symlinks in `node_modules` and runs `npm run build:lib` there
 *      (this script and the test helpers are Node-builtins-only per CONTRIBUTING.md's
 *      "No external dependencies in core", but `tests/helpers/install-shared.cjs`
 *      requires the TSC-compiled, gitignored `gsd-core/bin/lib/*.cjs`, so that one build
 *      step is unavoidable), then spawns THIS repo's OWN `gen-emitted-baseline.cjs`
 *      with `--dir <worktree> --out <tmp>` and reads the artifact back.
 *
 * ## Worker processes (#7252)
 *
 * The families are independent (each installer run gets its own mkdtemp HOME/cwd), so
 * measuring them one after another made the wall time 19x one install and crossed the
 * generator bound on a loaded bench. The main run now spawns one worker per family
 * (`--family <name>`: measure that family alone, write `{family, manifest}` to `--out`)
 * with at most `--jobs N` in flight (default min(4, availableParallelism)), then
 * assembles `manifests` in MANIFEST_FAMILIES order.
 * Sequential equivalence: see the two-family parity test and its note in
 * tests/emitted-attribution.test.cjs.
 *
 * A worker carries no wall-clock bound of its own: its only blocking step is the installer
 * spawn, which runMinimalInstall bounds inside the worker; stdin is closed. The whole
 * generator is bounded by buildBaselineAtRef's EMITTED_RUNTIME_BUILD_TIMEOUT_MS plus, in the
 * worker's residual pre-install window (see main), at most one installer bound per lane. On
 * posix that bound's SIGTERM reaches the generator's handler (SIGTERM, SIGINT and SIGHUP
 * are handled): it kills each live worker's process group and starts no further worker;
 * once every killed worker has exited it removes the temp dir and re-raises the signal so
 * the generator terminates by it; a repeated signal while the workers drain is absorbed
 * until cleanup is done. A worker listens for those signals too
 * (deferTerminationUntilIdle), so it exits only after its installer has, and the
 * generator's cleanup never races a writer. On win32
 * spawnSync's timeout terminates the generator without running a JS handler, so live
 * workers outlive it, each still bounded by the installer bound inside it. Each worker's
 * TMPDIR/TEMP/TMP point inside the generator's temp dir, so a handled signal removes the
 * workers' install roots too. On SIGKILL, SIGQUIT or a win32 timeout no handler runs, so
 * the generator's temp dir (with the workers' install roots in it) is left behind; the
 * orphaned workers stay bounded by their installer bound and never create directories
 * outside it.
 *
 * Every git subprocess is bounded (CLAUDE.md → KNOWN DEFECTS: unbounded subprocesses
 * hang CI silently).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const { runMain, ExitError } = require('./lib/cli-exit.cjs');
const { BUILD_SCRIPT } = require('../tests/helpers/install-shared.cjs');
const {
  currentManifests,
  currentSizes,
  git,
  selectFamilies,
} = require('../tests/helpers/emitted-runtime.cjs');
const { BASELINE_VERSION } = require('../tests/helpers/emitted-baseline.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const DEFAULT_OUT = path.join(REPO_ROOT, '.gsd-cache', 'emitted-baseline.json');
// 4 matches scripts/run-tests.cjs's default --test-concurrency on linux/darwin (it uses 2 on
// win32; the workers here are installs, not test files).
function defaultJobs(cores) {
  return Number.isFinite(cores) ? Math.max(1, Math.min(4, Math.floor(cores))) : 1;
}
const DEFAULT_JOBS = defaultJobs(os.availableParallelism());
const STDERR_TAIL_CHARS = 400;
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

// Reuses emitted-runtime.cjs's `git()` (not a local execFileSync) so the
// `-c safe.directory=<dir>` fix for the remote runner's dubious-ownership
// mount (#2767) has exactly one source of truth — see that module's
// `safeDirArgs` doc comment.
function resolveHeadSha(cwd) {
  return git(['rev-parse', 'HEAD'], { cwd }).trim();
}

function parseArgs(argv) {
  let out = DEFAULT_OUT;
  let dir = REPO_ROOT;
  let family = null;
  let outGiven = false;
  let jobs = DEFAULT_JOBS;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') {
      out = argv[i + 1];
      outGiven = true;
      i++;
    } else if (argv[i] === '--dir') {
      dir = argv[i + 1];
      i++;
    } else if (argv[i] === '--family') {
      if (family !== null) {
        throw new ExitError(2, 'gen-emitted-baseline: --family may be given only once');
      }
      family = argv[i + 1];
      if (!family || typeof family !== 'string') {
        throw new ExitError(2, 'gen-emitted-baseline: --family requires a family name');
      }
      i++;
    } else if (argv[i] === '--jobs') {
      const raw = argv[i + 1];
      if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
        throw new ExitError(2, `gen-emitted-baseline: --jobs requires an integer >= 1, got ${JSON.stringify(raw)}`);
      }
      jobs = Number(raw);
      if (!Number.isSafeInteger(jobs)) {
        throw new ExitError(2, `gen-emitted-baseline: --jobs requires an integer >= 1, got ${JSON.stringify(raw)}`);
      }
      i++;
    } else {
      throw new ExitError(2, `gen-emitted-baseline: unknown argument "${argv[i]}"`);
    }
  }
  if (family !== null && !outGiven) {
    throw new ExitError(2, 'gen-emitted-baseline: --family requires --out (the worker must not overwrite the baseline cache)');
  }
  if (!out || typeof out !== 'string') {
    throw new ExitError(2, 'gen-emitted-baseline: --out requires a path');
  }
  if (!dir || typeof dir !== 'string') {
    throw new ExitError(2, 'gen-emitted-baseline: --dir requires a path');
  }
  return {
    out: path.isAbsolute(out) ? out : path.join(process.cwd(), out),
    dir: path.isAbsolute(dir) ? dir : path.join(process.cwd(), dir),
    family,
    jobs,
  };
}

/**
 * Collect per-family results into one manifests object keyed in `families` order
 * (MANIFEST_FAMILIES order), independent of the order the workers finished in.
 *
 * @param {string[]} families - family names, in the order the keys must come out
 * @param {Map<string, object>|Record<string, object>} results - name -> manifest
 */
function assembleManifests(families, results) {
  const lookup = results instanceof Map ? results : new Map(Object.entries(results));
  const manifests = {};
  for (const name of families) {
    if (!lookup.has(name)) {
      throw new Error(`assembleManifests: no manifest for family "${name}"`);
    }
    manifests[name] = lookup.get(name);
  }
  return manifests;
}

/**
 * Run `fn(item, index)` over `items` with at most `jobs` calls in flight; resolve the
 * results in input order. On a failure no new call starts; the pool rejects with the
 * first failure once every call already in flight has settled.
 */
async function runPool(items, jobs, fn) {
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new RangeError(`runPool: jobs must be an integer >= 1, got ${jobs}`);
  }
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  let failure;
  async function lane() {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, lane));
  if (failed) throw failure;
  return results;
}

/**
 * SIGTERM a worker's whole process group (the worker AND the installer it spawned);
 * fall back to the child itself where groups are unavailable.
 */
function killWorker(child, { platform = process.platform, killProcess = process.kill } = {}) {
  if (platform !== 'win32' && typeof child.pid === 'number') {
    try {
      killProcess(-child.pid, 'SIGTERM');
      return;
    } catch {
      // Group already gone or not signalable; fall through to the child itself.
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // An already-exited child is not an error.
  }
}

/** Spawn one worker (this script, `--family <name>`) and resolve its `{family, manifest}`. */
function measureFamilyInWorker(dir, family, outFile, live = new Set(), { spawn = execFile } = {}) {
  return new Promise((resolve, reject) => {
    const args = [__filename, '--dir', dir, '--family', family, '--out', outFile];
    const fail = (message) => reject(new ExitError(1, `gen-emitted-baseline: family ${family} failed ${message}`));
    // The worker's install roots (os.tmpdir() mkdtemp) live inside the pool's temp dir,
    // which a handled signal and the pool's `finally` remove. The parent dir must already
    // exist, so this is deliberately not recursive.
    const workerTmp = path.join(path.dirname(outFile), `w-${family}`);
    try {
      fs.mkdirSync(workerTmp);
    } catch (mkdirError) {
      fail(`(temp dir): ${mkdirError.message}`);
      return;
    }
    const child = spawn(
      process.execPath,
      args,
      {
        encoding: 'utf8',
        detached: process.platform !== 'win32',
        env: { ...process.env, TMPDIR: workerTmp, TEMP: workerTmp, TMP: workerTmp },
      },
      (error, _stdout, stderr) => {
        live.delete(child);
        const tail = String(stderr || '').slice(-STDERR_TAIL_CHARS);
        if (error) {
          const signal = error.signal ? `, signal ${error.signal}` : '';
          const killed = error.killed ? ', killed' : '';
          fail(`(exit ${error.code ?? 'null'}${signal}${killed}): ${tail}`);
          return;
        }
        try {
          resolve(JSON.parse(fs.readFileSync(outFile, 'utf8')));
        } catch (readError) {
          fail(`(unreadable output): ${readError.message}${tail ? `\n${tail}` : ''}`);
        }
      },
    );
    live.add(child);
    if (child.stdin) child.stdin.end();
  });
}

async function measureFamiliesParallel(dir, jobs, {
  families,
  measure = measureFamilyInWorker,
  signals = process,
  exit = (sig) => { process.kill(process.pid, sig); },
} = {}) {
  const names = selectFamilies(families).map((f) => f.name);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-emitted-baseline-'));
  const live = new Set();
  const removeTmp = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best effort: the process is exiting or the directory is already gone.
    }
  };
  let terminatedWith = null;
  let terminatedSignal = null;
  const terminated = () => new ExitError(terminatedWith, `gen-emitted-baseline: terminated (exit ${terminatedWith})`);
  const unlisten = () => {
    for (const sig of Object.keys(SIGNAL_EXIT)) signals.removeListener(sig, onSignal);
  };
  // A repeat of the signal while the workers drain must not reach the default action.
  const ignoreRepeat = () => {};
  const unignore = () => {
    for (const sig of Object.keys(SIGNAL_EXIT)) signals.removeListener(sig, ignoreRepeat);
  };
  // Cleanup waits for the pool to settle, i.e. for every killed worker to have exited:
  // killpg delivered SIGTERM to each worker's installer at the same instant, so by then no
  // process of the group is still writing into the temp dir. Re-raising only after cleanup
  // keeps the default action from cutting it short.
  function onSignal(sig) {
    terminatedWith = SIGNAL_EXIT[sig] ?? 143;
    terminatedSignal = sig;
    for (const child of live) killWorker(child);
    // Absorb before unlisten: removing a signal's last listener restores its default disposition.
    for (const name of Object.keys(SIGNAL_EXIT)) signals.on(name, ignoreRepeat);
    unlisten();
  }
  for (const sig of Object.keys(SIGNAL_EXIT)) signals.on(sig, onSignal);
  try {
    const parts = await runPool(names, jobs, (name) => {
      if (terminatedWith !== null) throw terminated();
      return measure(dir, name, path.join(tmpDir, `${name}.json`), live);
    });
    // A signal during the last in-flight calls must not produce an artifact.
    if (terminatedWith !== null) throw terminated();
    const results = new Map(parts.map((part) => [part.family, part.manifest]));
    return assembleManifests(names, results);
  } catch (error) {
    // The killed workers' failures are the signal's doing: clean up, then re-raise the
    // signal (with this function's listeners gone it takes Node's default action unless the
    // process has another listener for it, in which case the pool rejects with the signal's
    // exit code).
    if (terminatedWith !== null) {
      removeTmp();
      unignore();
      exit(terminatedSignal);
      throw terminated();
    }
    throw error;
  } finally {
    unlisten();
    unignore();
    removeTmp();
  }
}

/**
 * Write a worker's `{family, manifest}` to `out`. The parent always creates the output
 * directory (its mkdtemp dir); a worker that outlives its generator must not recreate it.
 */
function writeWorkerOutput(out, family, manifest) {
  try {
    fs.writeFileSync(out, `${JSON.stringify({ family, manifest })}\n`, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new ExitError(1, `gen-emitted-baseline: worker output directory is gone: ${path.dirname(out)}`);
    }
    throw error;
  }
}

/**
 * Make a worker's termination wait until it is idle. A JS signal listener cannot run
 * while the worker is blocked in spawnSync on its installer, and the generator's group
 * SIGTERM has already reached that installer; so the listener runs only after spawnSync
 * has returned (installer dead, runMinimalInstall's own cleanup done), and re-raising
 * then terminates the worker strictly after its installer. The listeners remove
 * themselves first so the re-raised signal takes Node's default action.
 */
function deferTerminationUntilIdle(signals = process, raise = (sig) => process.kill(process.pid, sig)) {
  const names = Object.keys(SIGNAL_EXIT);
  const onSignal = (sig) => {
    for (const name of names) signals.removeListener(name, onSignal);
    raise(sig);
  };
  for (const name of names) signals.on(name, onSignal);
}

/**
 * One event-loop turn (not a sleep): a signal already delivered to the process reaches its
 * listeners in the poll phase, before the check phase where this callback runs.
 */
function yieldToSignals() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

async function main() {
  const { out, dir, family, jobs } = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(dir)) {
    throw new ExitError(1, `gen-emitted-baseline: --dir "${dir}" does not exist`);
  }

  if (family !== null) {
    // Worker mode (#7252): measure ONE family; the parent already built the hooks.
    deferTerminationUntilIdle();
    // A signal that arrived before the install starts reaches the deferral listener here and
    // terminates the worker. The residual window is only the synchronous code between this
    // yield and the installer's spawnSync (family selection, package version read, mkdtemp):
    // a signal landing there lets that one install run to completion, bounded by the
    // installer bound inside the worker.
    await yieldToSignals();
    let manifest;
    try {
      manifest = currentManifests({ repoRoot: dir, families: [family] })[family];
    } catch (error) {
      if (error.code === 'UNKNOWN_FAMILY') throw new ExitError(2, `gen-emitted-baseline: ${error.message}`);
      throw error;
    }
    await yieldToSignals();
    writeWorkerOutput(out, family, manifest);
    return 0;
  }

  const sha = resolveHeadSha(dir);
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new ExitError(1, `gen-emitted-baseline: HEAD of "${dir}" did not resolve to a 40-hex sha: ${sha}`);
  }

  // hooks/dist is gitignored and built; a scoped CI checkout may not have run
  // build:hooks yet. Idempotent, mirrors the real-tree test. Built INSIDE `dir` — the
  // MEASURED tree's own hooks/ source, not this script's — so a `--dir` pointed at a
  // different checkout (e.g. a base-ref worktree) reflects that checkout's hooks, not
  // the caller's. `dir === REPO_ROOT` (the default, no `--dir`) collapses to the
  // pre-#2767 behavior of building this own repo's hooks/dist.
  const buildScript = dir === REPO_ROOT ? BUILD_SCRIPT : path.join(dir, 'scripts', 'build-hooks.js');
  execFileSync(process.execPath, [buildScript], { cwd: dir, encoding: 'utf-8', stdio: 'pipe', timeout: 120_000 });

  // The measurement SCHEMA (currentManifests/currentSizes/buildParityManifest) is
  // always THIS script's own — only the tree being measured moves with `repoRoot`.
  const manifests = await measureFamiliesParallel(dir, jobs);
  const sizes = currentSizes({ repoRoot: dir });

  const artifact = { version: BASELINE_VERSION, sha, manifests, sizes };

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');

  const familyCount = Object.keys(manifests).length;
  const sizeCount = Object.keys(sizes).length;
  process.stdout.write(
    `gen-emitted-baseline: wrote ${out} (dir=${dir}, sha=${sha.slice(0, 12)}, ${familyCount} families, ${sizeCount} sized files)\n`,
  );
  return 0;
}

if (require.main === module) {
  runMain(main);
}

module.exports = {
  parseArgs,
  resolveHeadSha,
  assembleManifests,
  runPool,
  killWorker,
  writeWorkerOutput,
  deferTerminationUntilIdle,
  yieldToSignals,
  measureFamilyInWorker,
  defaultJobs,
  measureFamiliesParallel,
  DEFAULT_OUT,
  DEFAULT_JOBS,
  REPO_ROOT,
};
