#!/usr/bin/env node
// Cross-platform test runner — resolves test file globs via Node
// instead of relying on shell expansion (which fails on Windows PowerShell/cmd).
// Propagates NODE_V8_COVERAGE so c8 collects coverage from the child process.
//
// Suite filtering (issue #3597):
//   node scripts/run-tests.cjs                 # default — runs ALL tests (backcompat)
//   node scripts/run-tests.cjs --suite all     # explicit "everything"
//   node scripts/run-tests.cjs --suite unit    # only files with no other suite marker
//   node scripts/run-tests.cjs --suite security    # *.security.test.cjs
//   node scripts/run-tests.cjs --suite integration # *.integration.test.cjs
//   node scripts/run-tests.cjs --suite install     # *.install.test.cjs
//   node scripts/run-tests.cjs --suite slow        # *.slow.test.cjs
//   node scripts/run-tests.cjs --suite qa          # *.qa.test.cjs
//   node scripts/run-tests.cjs --files "a.test.cjs b.test.cjs"
//   node scripts/run-tests.cjs --files-from /tmp/selected-tests.txt
//   node scripts/run-tests.cjs --suite unit --shard 1/3   # shard 1 of 3 (#1212)
//
// Sharding (issue #1212, reweighted #2472): --shard <i>/<n> runs a
// deterministic, COST-balanced slice of the SORTED selected file list. Files
// are partitioned by measured duration (tests/test-timings.json) using LPT —
// the same packing the chunker uses one level down — because equal file COUNTS
// are not equal file COST: the index-based split this replaced ran 12.4m /
// 19.2m / 15.2m against a 20-minute job cap. With no timing data every file
// weighs the same and the partition degenerates to the original k % n
// round-robin. i is 1-based (1..n); n >= 1; n=1 is a pure no-op (all files). The
// CI windows full-test lane shards across N parallel runners so per-job
// wall-clock scales as O(total/N) and stops hitting the job time cap. Sharding
// composes with --suite (it slices the post-filter selection) and preserves
// the existing 28K argv chunking WITHIN each shard.
//
// Suite grouping convention: filename suffix marker before `.test.cjs`.
// A file named `foo.security.test.cjs` belongs to the `security` suite.
// A file named `foo.test.cjs` (no marker) belongs to the `unit` suite.
// See docs/TESTING-SUITES.md for full grouping policy.
'use strict';

const { appendFileSync, readdirSync, readFileSync, realpathSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } = require('fs');
const { join, basename, resolve } = require('path');
const { tmpdir } = require('os');
const { pathToFileURL } = require('url');
const { execFileSync, spawn } = require('child_process');
const { ExitError, runMain } = require('./lib/cli-exit.cjs');
const { suiteOf } = require('./lib/suite-detection.cjs');
const {
  resolveLiveConfigRoots,
  resolveExtraWatchTargets,
  snapshotLiveConfig,
  diffLiveConfig,
  formatViolations,
} = require('./live-config-guard.cjs');
const {
  LEDGER_ENV: STATE_WRITE_LEDGER_ENV,
  TEST_FILE_ENV: STATE_WRITE_TEST_FILE_ENV,
  preloadShimSource,
  nodeOptionsWithRequire,
  readStateWriteLedger,
  formatStateWriteReport,
} = require('./raw-state-write-guard.cjs');

const SUITES = ['all', 'unit', 'integration', 'install', 'security', 'slow', 'qa'];

// ADR-457 build-at-publish: gsd-core/bin/lib/*.cjs is generated from
// src/*.cts and gitignored, so on a clean checkout (fresh CI, before any build)
// the artifact is absent — yet test files require it. This is the universal
// chokepoint every test path funnels through (test:unit, --files-from, direct
// invocation), so build the artifact here.
//
// Strategy (incremental + re-emit-on-missing, closes both #969 failure modes):
//   1. Run tsc incrementally (fast ~380ms no-op when sources unchanged).
//   2. Verify every src/*.cts (non-.d.cts) maps to a non-empty gsd-core/bin/lib/*.cjs.
//   3. If any expected .cjs is missing or zero-bytes (persistent-mirror scenario:
//      tsc no-ops because tsbuildinfo looks current even though the file was deleted),
//      delete the tsbuildinfo and run tsc ONCE MORE (clean re-emit), then re-verify.
//
// Common case: fast incremental no-op. Stale/deleted-output case: detected by
// the cheap existsSync loop and force-rebuilt. Paths resolve from __dirname so
// it works regardless of GSD_TEST_DIR / temp-dir cwd.
function ensureBuiltArtifacts(overrides = {}) {
  const { existsSync, readdirSync, statSync, unlinkSync } = require('fs');
  const root = overrides.root || join(__dirname, '..');
  const srcDir = overrides.srcDir || join(root, 'src');
  const outDir = overrides.outDir || join(root, 'gsd-core', 'bin', 'lib');
  const tsBuildInfoPath = overrides.tsBuildInfoPath || join(root, 'tsconfig.build.tsbuildinfo');
  const tsconfigPath = overrides.tsconfigPath || join(root, 'tsconfig.build.json');
  const tscBin = require.resolve('typescript/bin/tsc');
  const tscArgs = [tscBin, '-p', tsconfigPath];

  // Build the 1:1 map of expected output paths from src/*.cts sources.
  // Excludes *.d.cts (declaration-only files that produce no output).
  // Handles subdirectories (e.g. src/installer-migrations/*.cts → gsd-core/bin/lib/installer-migrations/*.cjs).
  function gatherExpectedOutputs() {
    const expected = [];
    function scan(dir, relBase) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          scan(join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name);
        } else if (entry.name.endsWith('.cts') && !entry.name.endsWith('.d.cts')) {
          const stem = entry.name.slice(0, -'.cts'.length);
          const rel = relBase ? `${relBase}/${stem}.cjs` : `${stem}.cjs`;
          expected.push(join(outDir, rel));
        }
      }
    }
    scan(srcDir, '');
    return expected;
  }

  function checkMissingOutputs(expectedPaths) {
    return expectedPaths.filter(p => !existsSync(p) || statSync(p).size === 0);
  }

  // #996 placed the tsbuildinfo inside gsd-core/bin/ (a copied/shipped tree), which
  // raced install-test copies. It now lives at the repo root. Best-effort purge any
  // stale bin-local copy so persistent workspaces/mirrors self-heal (no-op on a temp
  // override root or a clean checkout).
  const legacyTsBuildInfo = join(root, 'gsd-core', 'bin', 'tsconfig.build.tsbuildinfo');
  try { if (existsSync(legacyTsBuildInfo)) unlinkSync(legacyTsBuildInfo); } catch { /* best-effort */ }

  // Step 1: incremental build (fast no-op when sources unchanged).
  execFileSync(process.execPath, tscArgs, { cwd: root, stdio: 'inherit' });

  // Step 2: verify expected outputs.
  const expected = gatherExpectedOutputs();
  const missing = checkMissingOutputs(expected);

  // Step 3: if any output is missing/zero-bytes, force a clean re-emit.
  // This handles the persistent-mirror case where tsc's incremental no-op left
  // a deleted .cjs unregenerated (tsbuildinfo recorded it as up-to-date).
  if (missing.length > 0) {
    if (existsSync(tsBuildInfoPath)) {
      unlinkSync(tsBuildInfoPath);
    }
    execFileSync(process.execPath, tscArgs, { cwd: root, stdio: 'inherit' });
    // Re-verify after clean re-emit; surface any remaining gaps loudly.
    const stillMissing = checkMissingOutputs(expected);
    if (stillMissing.length > 0) {
      const names = stillMissing.map(p => require('path').basename(p)).join(', ');
      throw new Error(
        `ensureBuiltArtifacts: tsc clean re-emit still missing outputs: ${names}. ` +
        `Check src/ for compilation errors.`
      );
    }
  }
}

// hooks/dist/ is gitignored (.gitignore) and NOT built by `prepare`
// (npm run build:lib only) — only the full `build`/`prepublishOnly` scripts run
// build:hooks. So on a clean checkout + `npm ci` (fresh CI, incl. the scoped
// test lane) hooks/dist starts absent. Install tests (e.g.
// bug-3683-workflow-colon-namespace-leak) spawn `install.js --<runtime> --local`
// which copies hooks from hooks/dist/ and then verifyInstalled() hard-fails if
// the target hooks dir is empty. build-hooks.js `build()` creates DIST_DIR
// empty and fills it file-by-file, so the FIRST on-demand build (triggered by
// whichever concurrent install test's before() hook runs first) exposes a
// window where hooks/dist exists but is empty/partial. A concurrently-spawned
// install reader observes zero hooks -> "Failed to install hooks: directory is
// empty" -> intermittent scoped-lane failure (full lanes dodge it only by luck
// of a hooks-builder finishing early). Building hooks/dist ONCE here — the same
// upfront chokepoint as ensureBuiltArtifacts, single-process with no concurrent
// readers — fully populates dist before any test runs, closing the first-build
// empty window everywhere (CI scoped/unit shards + local). Subsequent on-demand
// rebuilds only atomically replace individual files (per-file rename in
// build-hooks.js) and never re-empty the dir, so they stay safe.
function ensureBuiltHooks(overrides = {}) {
  const { existsSync, statSync } = require('fs');
  const root = overrides.root || join(__dirname, '..');
  const distDir = overrides.distDir || join(root, 'hooks', 'dist');
  const hookNames = overrides.hookNames || require('./build-hooks.js').HOOKS_TO_COPY;
  const runBuild = overrides.runBuild || (() => {
    execFileSync(process.execPath, [join(root, 'scripts', 'build-hooks.js')], {
      cwd: root,
      stdio: 'inherit',
    });
  });

  // dist is "complete" only if every expected hook exists as a non-empty file.
  // Absent dir, empty dir, or a missing/zero-byte hook all trigger a rebuild.
  const complete = existsSync(distDir) && hookNames.every((hook) => {
    const p = join(distDir, hook);
    try {
      return existsSync(p) && statSync(p).size > 0;
    } catch {
      return false;
    }
  });
  if (!complete) {
    runBuild();
  }
}
// Recursively collect *.test.cjs files under dir, returning paths relative to dir.
// Skips node_modules to avoid accidentally picking up decoy files.
function walkTestFiles(dir, relBase) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      results.push(...walkTestFiles(join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name));
    } else if (entry.name.endsWith('.test.cjs')) {
      results.push(relBase ? `${relBase}/${entry.name}` : entry.name);
    }
  }
  return results;
}

// Parse a `--shard i/n` value into { index, total } or { error }.
// i is 1-based and must satisfy 1 <= i <= n; n must be >= 1. Both parts must be
// plain non-negative integers (no decimals, signs, or surrounding whitespace).
// `n=1` is the pure no-op (every file). This is the strict-input boundary
// (Postel's Law: be strict in what a CLI flag accepts so a typo fails loudly
// rather than silently running the wrong slice of the suite).
function parseShardArg(value) {
  if (typeof value !== 'string') {
    return { error: `--shard requires a value of the form i/n` };
  }
  const m = /^(\d+)\/(\d+)$/.exec(value);
  if (!m) {
    return { error: `--shard value "${value}" must be of the form i/n (e.g. 1/3)` };
  }
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isInteger(total) || total < 1) {
    return { error: `--shard total n must be an integer >= 1, got "${m[2]}"` };
  }
  if (!Number.isInteger(index) || index < 1 || index > total) {
    return { error: `--shard index i must be an integer in 1..${total}, got "${m[1]}"` };
  }
  return { index, total };
}

// Parse RUN_TESTS_SHARD_RESERVE (#4070) — "<index>:<weight>", e.g. "1:77":
// give shard `index` (1-based) a virtual head start of `weight` LPT weight
// units before any real file is placed. This is an advisory operator knob,
// not a CLI flag with a hard-error contract like --shard: a caller sets it in
// the environment (no workflow does since #8081), so a malformed or absent value
// must degrade to "no reserve" rather than take the whole job down — the same
// fail-open precedent as positiveNumberEnv elsewhere in this file. Returns
// `null` for anything malformed; the caller is responsible for checking
// `index` against the shard total it actually has (this function has no
// access to that).
function parseShardReserve(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const m = /^(\d+):(-?\d+(?:\.\d+)?)$/.exec(trimmed);
  if (!m) return null;
  const index = Number(m[1]);
  const weight = Number(m[2]);
  if (!Number.isInteger(index) || index < 1) return null;
  if (!Number.isFinite(weight) || weight < 0) return null;
  return { index, weight };
}

// Deterministic partition of an ALREADY-SORTED file list. Without a weigher
// this is the original round-robin (#1212):
// Shard `index` (1-based) receives every file whose position k in the sorted
// list satisfies k % total === index - 1. Round-robin (not contiguous blocks)
// spreads duration variance across shards and guarantees shard sizes differ by
// at most 1. Selection keys off array INDEX, never off the path string, so the
// partition is byte-identical across Windows/macOS/Linux as long as the caller
// sorts the list with the same (locale-independent) comparator. `total=1`
// returns the input unchanged (pure no-op). A shard with no files (total >
// file count) returns [] and is a legitimate result, not an error.
// `weightOf` (optional, #2472) switches the partition from equal COUNTS to
// equal COST. Equal counts were only ever a proxy for equal duration, and on a
// right-skewed suite the proxy fails: the real unit suite partitioned 12.4m /
// 19.2m / 15.2m by index against a 20-minute job cap, and because assignment
// keyed off array POSITION, inserting one test file re-indexed every file after
// it and could tip the heaviest shard over. Weighting by measured cost fixes
// both: LPT bounds the heaviest shard at 4/3 of optimal, and placement follows
// a file's cost rather than its neighbours' names.
//
// This is the same algorithm packChunks uses one level down (#2456/#2463), so
// both layers now share one cost model. Omitting `weightOf` keeps the legacy
// round-robin byte-identical — callers with no timing data lose nothing.
//
// `initialWeights` (#4070, optional): per-bin starting weight, indexed 0..
// total-1 (bin 0 = shard 1). A shard can carry a FIXED cost this function has
// no other way to see (until #8081, test.yml ran four other suites on shard 1).
// A virtual head start for that bin before any file is placed makes LPT route
// FEWER files to it, converging every bin's FINAL total (assigned weight + its
// initial weight) toward equal instead of raw assigned weight. Only meaningful
// on the weighted (LPT) path: the round-robin fallback below has no notion of
// weight to rebalance around, so `initialWeights` is a no-op there — a caller
// with no timing table has no basis to compute a meaningful reserve either.
function selectShard(sortedFiles, { index, total }, weightOf, initialWeights) {
  if (total === 1) return sortedFiles;
  if (typeof weightOf !== 'function') {
    return sortedFiles.filter((_, k) => k % total === index - 1);
  }
  // A non-finite or negative weight must not poison bin arithmetic — one NaN
  // would make every subsequent comparison false and pile the rest of the suite
  // into bin 0. Mirrors packChunks' safeWeight for the same reason.
  const safeWeight = (file) => {
    const w = weightOf(file);
    return Number.isFinite(w) && w >= 0 ? w : 0;
  };
  // Same clamp applied to a caller-supplied reserve: a hostile value (NaN,
  // negative, Infinity — e.g. a malformed RUN_TESTS_SHARD_RESERVE) must
  // degrade to "no reserve" rather than poisoning every subsequent
  // lightest-bin comparison the same way an unclamped file weight would.
  const safeInitial = (i) => {
    const w = Array.isArray(initialWeights) ? initialWeights[i] : undefined;
    return Number.isFinite(w) && w >= 0 ? w : 0;
  };
  const bins = Array.from({ length: total }, (_, i) => ({ weight: safeInitial(i), picks: [] }));
  // LPT: heaviest first, each into the currently-lightest bin. Ties break on
  // the caller's sort position, and the lightest-bin scan takes the FIRST
  // minimum, so the partition is byte-identical across Windows/macOS/Linux —
  // the same determinism guarantee the round-robin path carries.
  const order = sortedFiles
    .map((file, k) => ({ k, weight: safeWeight(file) }))
    .sort((a, b) => b.weight - a.weight || a.k - b.k);
  for (const entry of order) {
    let lightest = 0;
    for (let i = 1; i < total; i += 1) {
      const bin = bins[i];
      const best = bins[lightest];
      // Weight first, then FILE COUNT. The count tiebreak is load-bearing, not
      // cosmetic: adding a zero-weight file leaves its bin's weight unchanged,
      // so on weight alone bin 0 stays tied-minimum forever and every
      // zero-weight file lands on it — all-zero weights put the whole suite on
      // shard 1 and leave the other runners idle. Zero weights are reachable
      // via safeWeight's clamp (a NaN/negative/Infinity entry in a hand-edited
      // or corrupted timings table) and via any genuinely 0ms measurement, so
      // the clamp above would otherwise reproduce the exact pile-onto-bin-0
      // failure it exists to prevent. Counting picks makes ties rotate.
      if (bin.weight < best.weight
        || (bin.weight === best.weight && bin.picks.length < best.picks.length)) {
        lightest = i;
      }
    }
    bins[lightest].weight += entry.weight;
    bins[lightest].picks.push(entry.k);
  }
  // Restore the caller's order within the shard: downstream chunking and argv
  // batching assume the list arrives sorted as the caller sorted it.
  return bins[index - 1].picks.sort((a, b) => a - b).map((k) => sortedFiles[k]);
}

// Read an operator-supplied numeric env knob, falling back to the default for
// anything that is not a positive finite number.
//
// This is a strict-input boundary (Postel's Law: a typo must fail SAFE, not
// silently poison arithmetic downstream). `Number('abc')` is NaN and
// `Number('')` is 0, and both are load-bearing here: a NaN chunk budget makes
// the chunk-count computation NaN, which spins packChunks' retry loop forever
// (a hung CI job with no output); a zero budget makes it Infinity, which throws
// `RangeError: Invalid array length`. Neither is an acceptable response to a
// mistyped environment variable.
function positiveNumberEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Per-chunk file-count budget default, by platform. See the comment above its
// call site in main() (win32 arithmetic derivation, backstop citations, and
// the count-floor-vs-weight-ceiling explanation for the conformance pool).
function defaultMaxFilesPerChunk(platform) {
  return platform === 'win32' ? 20 : 37;
}

// Per-chunk UNMEASURED-file-count budget default, by platform. See the
// isMeasured/maxUnmeasuredPerChunk comment above packChunks's definition for
// the incident this guards (red next @ccfed6335 2026-09-20, @af822a80
// 2026-09-23 — both windows conformance shards, chunks killed at 600000ms+
// with zero failing tests) and why the bound is a COUNT of unmeasured files,
// not a weight: an unmeasured file's weight is a guess, and this cap exists
// precisely because several guesses compounding is what blew the budget, not
// because any individual guess was too large. win32-only — the failure has
// only ever been observed there; every other platform stays unbounded
// (Infinity), unchanged from today's behavior.
function defaultMaxUnmeasuredPerChunk(platform) {
  return platform === 'win32' ? 2 : Infinity;
}

// ── #4020: run-scoped temp root ─────────────────────────────────────────────
//
// Fixture trees leak under os.tmpdir() on the SUCCESS path (the untouched half
// of #856): on a tmpfs /tmp a full run exhausts the filesystem, and the failure
// surfaces as EDQUOT (errno -122) copyfile errors in whichever suite runs next
// — actively misleading, twice misdiagnosed in the report. The bound is
// runner-level, not per-fixture: 234 mkdtempSync sites are unauditable in one
// place and every future fixture reintroduces the hazard, while a run-private
// root + between-chunk sweep caps peak usage for every fixture at once.

const RUN_TEMP_ROOT_PREFIX = 'gsd-test-run-';
// Children the runner itself keeps alive across chunks — the sweep must spare
// them (GSD_HOME's nested-spawn REUSE contract; the chunk-diagnostics events dir).
// `gsd-fxs-` is the run-wide fixture store of
// tests/helpers/shared-install-fixture.cjs: installed trees (#6335) and git
// fixture templates (#6336). Every test file of the run reads the same ones,
// so they must outlive the chunk that built them.
const RESERVED_TEMP_PREFIXES = ['gsd-test-home-', 'gsd-test-userhome-', 'gsd-run-tests-events-', 'gsd-fxs-'];

// #4635: the sandbox HOME/USERPROFILE every chunk inherits (see setupRunHermeticEnv).
const RUN_USER_HOME_PREFIX = 'gsd-test-userhome-';

/**
 * Create (or reuse) this run's private temp root and repoint the env at it.
 *
 * TMPDIR/TEMP/TMP all move, so every `mkdtempSync(os.tmpdir())` in a spawned
 * test child lands inside the root — that is what makes a sweep scoped and
 * safe. IDEMPOTENT exactly like the GSD_HOME sandbox below: a nested run-tests
 * spawn (tests/run-tests-harness.test.cjs) inherits the root via env and must
 * REUSE it, never mkdtemp a fresh root per invocation. An operator's TMPDIR
 * redirect (the tmpfs workaround) keeps working: the root is created INSIDE the
 * current tmpdir, so a disk-backed redirect stays disk-backed — and is now also
 * cleaned at exit.
 *
 * Exported for in-process tests (tests/run-tests-temp-root.test.cjs).
 */
/** True when THIS process created the active run temp root (see setupRunTempRoot). */
let createdRunTempRoot = false;

function setupRunTempRoot({ env = process.env, tmpdirFn = tmpdir, platform = process.platform } = {}) {
  // Ownership (a nested run-tests spawn REUSES an inherited root and must never
  // remove it on ITS exit — that would delete the outer run's root mid-suite,
  // mass-ENOENTing every later fixture). RULE (#5688): follow os.tmpdir(). The
  // variables consulted are exactly the ones os.tmpdir() reads on this platform —
  // POSIX: TMPDIR, then TMP, then TEMP; win32: TEMP, then TMP — as ONE ordered list. The FIRST
  // non-empty variable in that list decides BOTH whether a run root is inherited
  // (its basename carries the run-root prefix) AND the parent of a fresh root
  // (resolve()d). A set-but-not-a-run-root value is an operator redirect (or a
  // test sandboxing a child) and wins over any later variable. tmpdirFn() is the
  // parent only when none of the listed variables is set. The resulting absolute
  // root is exported to all three variables so every child agrees.
  let inherited = '';
  let parent = '';
  const readKeys = platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR', 'TMP', 'TEMP'];
  for (const key of readKeys) {
    const v = env[key] || '';
    if (!v) continue;
    // Resolve against THIS process's cwd now; a relative value would be
    // re-resolved against each child's cwd. No realpath: absolute stays byte-identical.
    parent = resolve(v);
    inherited = basename(v).startsWith(RUN_TEMP_ROOT_PREFIX) ? parent : '';
    break;
  }
  createdRunTempRoot = !inherited;
  const root = inherited || mkdtempSync(join(parent || resolve(tmpdirFn()), RUN_TEMP_ROOT_PREFIX));
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) env[key] = root;
  return root;
}

/**
 * #4635: make the env the runner hands to every chunk hermetic. isolatedEnv() covers a CHILD a
 * test spawns; it cannot reach a test that calls the product in-process, or a helper that spreads
 * process.env, and both read what the runner passed down. So the runner deletes every
 * config-location variable in `keys` (derived from the capability registry by tests/helpers.cjs,
 * never hand-listed) and points HOME/USERPROFILE at a private dir under `root`, which keeps a real
 * `~/.gsd/defaults.json` and `~/.claude` out of reach. IDEMPOTENT like the GSD_HOME sandbox: a
 * nested run-tests inherits the sandbox home, and an inherited run-sandbox GSD_HOME is kept.
 * The real-home guard marker is NOT set: it stays fail-closed for a test that forgot sandboxHome().
 * One home is shared by every chunk of the run (a test needing its own state sandboxes its own).
 * @returns {{home: string, removed: string[]}}
 */
function setupRunHermeticEnv({ env = process.env, root, keys }) {
  const removed = [];
  for (const key of keys) {
    if (env[key] === undefined) continue;
    if (key === 'GSD_HOME' && basename(env[key]).startsWith('gsd-test-home-')) continue;
    delete env[key];
    removed.push(key);
  }
  const [homeKey, profileKey] = ['HOME', 'USERPROFILE'];
  const inherited = env[homeKey] && basename(env[homeKey]).startsWith(RUN_USER_HOME_PREFIX) ? env[homeKey] : '';
  const home = inherited || mkdtempSync(join(root, RUN_USER_HOME_PREFIX));
  for (const key of [homeKey, profileKey]) env[key] = home;
  return { home, removed };
}

/**
 * Remove every non-reserved entry under the run root. Returns the removed
 * count. `protect` is a set of absolute paths that must survive — the runner
 * populates it with every ancestor of its SELECTED test files: a harness may
 * stage synthetic test files under the temp root (tests/run-tests-harness.test.cjs
 * writes 30 of them for its chunking rows), and a sweep that deleted them between
 * chunks would make every later chunk fail with "Could not find". Best-effort per
 * entry: a dir wedged open on Windows must not fail the run — the leak guard below
 * is what makes persistent residue loud.
 *
 * Exported for in-process tests.
 */
function sweepRunTempRoot(root, protect = new Set()) {
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (RESERVED_TEMP_PREFIXES.some((p) => name.startsWith(p))) continue;
    const full = join(root, name);
    if (protect.has(full)) continue;
    try {
      rmSync(full, { recursive: true, force: true });
      removed++;
    } catch {
      /* best-effort; the guard below reports persistent residue */
    }
  }
  return removed;
}

/**
 * Fail fast when post-sweep residue exceeds `limit` (#4020 acceptance 4):
 * converting unbounded growth into a named-culprit runner error, BEFORE the
 * temp filesystem fills and the failure metastasizes into unrelated
 * EDQUOT/-122 copyfile errors. Leaked-directory COUNT is the proxy —
 * statSync-walking multi-hundred-MB trees per chunk costs more than it
 * protects. Override via RUN_TESTS_TMP_LEAK_LIMIT.
 *
 * Exported for in-process tests.
 */
function assertTempRootBounded(root, limit) {
  const max = limit !== undefined ? limit
    : positiveNumberEnv(process.env.RUN_TESTS_TMP_LEAK_LIMIT, 50);
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  const leaked = entries.filter((n) => !RESERVED_TEMP_PREFIXES.some((p) => n.startsWith(p)));
  if (leaked.length > max) {
    throw new Error(
      `run-tests: temp root leak — ${leaked.length} entries remain under ${root} after the ` +
        `chunk sweep (limit ${max}). Likely culprits: ${leaked.slice(0, 5).join(', ')}. Failing ` +
        `fast per #4020, before the temp filesystem fills and the failure surfaces as ` +
        `unrelated EDQUOT/-122 copyfile errors in a later suite.`,
    );
  }
}

// Per-file measured durations, regenerated by scripts/gen-test-timings.cjs from
// gsd-test reporter event streams. Overridable so tests can inject a synthetic
// table instead of depending on the real suite's cost profile.
const DEFAULT_TIMINGS_PATH = join(__dirname, '..', 'tests', 'test-timings.json');
// Must track SCHEMA_VERSION in scripts/gen-test-timings.cjs.
const SUPPORTED_TIMINGS_SCHEMA = 1;

// #5071: a per-platform table measured ON that platform (CI's Windows
// conformance shards export per-file durations; `gen-test-timings.cjs
// --platform win32` turns them into tests/test-timings.win32.json). Same
// schema as the Linux table. Loaded only for the platform the runner is on,
// and only alongside the DEFAULT Linux table — see loadedPlatformTimings in
// main() for why an injected RUN_TESTS_TIMINGS_FILE does not pick it up.
function platformTimingsPath(platform) {
  return join(__dirname, '..', 'tests', `test-timings.${platform}.json`);
}

// Load the timing table and reduce it to what the packer needs.
//
// Weights are normalized by the table's MEAN duration, so an average-cost file
// weighs exactly 1 and `MAX_FILES_PER_CHUNK` keeps its original meaning ("about
// N average files per chunk"). When every file costs the same, total weight
// equals file count, so the chunk COUNT matches count-based packing exactly.
// The chunk COMPOSITION still differs — LPT balances where first-fit filled
// greedily, so 7 uniform files at budget 3 pack {3,2,2} rather than {3,3,1}.
//
// `medianWeight` is retained on the returned table for callers that report on
// table skew, but it is NOT the fallback weight for a file absent from the
// table. It was until the #2456 follow-up (red next, 2026-09-14): the cost
// distribution is heavily right-skewed (median 381ms vs mean 7152ms across
// the suite), so the median modelled an unknown file as ~19x cheaper than
// average, under-declaring its real share of the chunk budget. See
// makeFileWeigher below for the corrected (mean) fallback.
//
// Returns null when the table is missing or unusable; the caller then treats
// every file as weight 1, which reproduces the pre-#2456 count-based balance.
function loadTestTimings(timingsPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(timingsPath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  // Refuse a table written by a future generator: a v2 schema could change the
  // unit or the key format, and consuming it under v1 semantics would silently
  // mis-weight every file. Returning null falls back to uniform weight, which
  // is the same graceful degradation as a missing table.
  if (parsed.schema_version !== undefined && parsed.schema_version !== SUPPORTED_TIMINGS_SCHEMA) {
    return null;
  }
  const timings = parsed.timings;
  // Array.isArray guard: `typeof [] === 'object'`, so a hand-edit that turned
  // the map into a list would pass a bare typeof check and be accepted as a
  // valid table. It degrades harmlessly (no basename ever matches an array
  // index, so every file falls back to weight 1), but silently accepting a
  // malformed table is worse than rejecting it — reject, and fall back to
  // uniform weight the same way a missing file does.
  if (!timings || typeof timings !== 'object' || Array.isArray(timings)) return null;
  const values = Object.values(timings).filter(
    (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  );
  if (values.length === 0) return null;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  if (!(mean > 0)) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { timings, mean, medianWeight: median / mean };
}

// #4434: the table's own `sources` are Linux-only (test-events-linux-node22/24
// .jsonl — never a Windows event stream), and this runner's own chunk-kill
// diagnostic already tells operators "real Windows cost runs ~2.2x the
// recorded figure, so treat every number as a floor" (see the catch block
// around the per-chunk timeout, below). That string was, until this fix,
// advisory text ONLY — nothing in the weigher actually applied it. Verified
// live: `next` @ ccfed6335 (unrelated to the chunk's own diff — see #4434)
// killed Windows conformance shard 3/3 chunk 6/8 at 600016ms; 6 of that
// chunk's 17 files were wholly absent from the table and were packed at the
// table's plain mean, identically to how a Linux/macOS chunk would price
// them. A MEASURED file does not get this multiplier: #4733 already
// calibrates measured-file packing against a real Windows wall-clock via
// MAX_FILES_PER_CHUNK, so inflating measured weights again here would
// double-apply the correction. An unmeasured file has no real data at all —
// it is exactly the "floor, not a verdict" case the diagnostic already warns
// about, so only its fallback gets the multiplier, and only on win32.
const WINDOWS_UNMEASURED_COST_MULTIPLIER = 2.2;

// Build the packer's weight function from a loaded timing table.
//
// A file present in the table weighs its measured duration relative to the
// table mean. A file ABSENT from it weighs 1 — the table MEAN, the same
// value a null table (missing or unparseable file) yields for every file,
// because both states mean the same thing: cost unknown. On win32 the
// fallback is WINDOWS_UNMEASURED_COST_MULTIPLIER instead of 1 (see #4434,
// above) — but ONLY for a file absent from an otherwise-loaded table; a
// completely missing/corrupt/empty timings file (`timings` is `null`) still
// degrades to uniform weight 1 on every platform, matching the pre-#2456
// count-based-packing invariant many existing tests depend on. Every other
// platform keeps the plain mean.
//
// This was previously `timings.medianWeight`, on the claim that an absent
// file "costs chunk balance, never a red build." That claim is false. In a
// right-skewed table (measured: mean 7152ms, median 381ms — an 18.8x skew)
// the median models an unknown file as ~19x cheaper than average, which
// under-declares its real share of the budget. That under-declaration DID
// cause a red build: Windows conformance shard 2/3, chunk 4/6 was killed at
// 600018ms with ZERO failing tests, because files absent from the table
// packed as if they were nearly free and the chunk blew the 600s cap.
// Empirically, mean is the right estimate for an unknown file on the
// platform the table was MEASURED on: 9 unmeasured files that caused the
// incident averaged 6659ms against a table mean of 7152ms — within 7%. That
// equivalence does not hold on win32, where the table's own sources are
// Linux-only (#4434).
//
// #5071: `platformTimings` (optional) is a table measured on `platform`
// itself. A file it covers is weighed by THAT duration, because the Linux
// table's relative ordering is exactly what mispredicts Windows cost (the
// win32 conformance shards ran 25.2 / 29.0 / 31.6 min medians from one LPT
// partition). Its milliseconds are CALIBRATED into this function's existing
// unit — Linux-table weight — rather than normalized by their own mean:
// MAX_FILES_PER_CHUNK, the isolation threshold and RUN_TESTS_SHARD_RESERVE
// are all denominated in that unit, and the platform table covers a
// different population (the conformance tier only) with a different mean, so
// own-mean normalization would silently rescale all three. The scale factor
// keeps the files BOTH tables measured at their combined Linux weight: the
// pool's aggregate weight — and with it the chunk count — is unchanged, and
// only its distribution moves to follow real platform cost. With no usable
// overlap the scale falls back to 1 / the platform table's own mean. A file
// the platform table does not cover keeps today's behavior exactly (its Linux
// weight, else the unmeasured fallback), and a missing Linux table still
// means uniform weight 1 — the Linux table is the unit anchor.
function validMs(table, key) {
  // Own-property lookup, for the reason given in makeFileWeigher below.
  const ms = Object.hasOwn(table.timings, key) ? table.timings[key] : undefined;
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function platformScale(timings, platformTimings) {
  let baseWeight = 0;
  let platformMs = 0;
  for (const key of Object.keys(platformTimings.timings)) {
    const p = validMs(platformTimings, key);
    const b = validMs(timings, key);
    if (p === undefined || b === undefined) continue;
    baseWeight += b / timings.mean;
    platformMs += p;
  }
  return baseWeight > 0 && platformMs > 0 ? baseWeight / platformMs : 1 / platformTimings.mean;
}

function makeFileWeigher(timings, platform = process.platform, platformTimings = null) {
  if (!timings) return () => 1;
  const unmeasuredWeight = platform === 'win32' ? WINDOWS_UNMEASURED_COST_MULTIPLIER : 1;
  const scale = platformTimings ? platformScale(timings, platformTimings) : 0;
  return (f) => {
    const key = basename(f);
    if (platformTimings) {
      const platformMs = validMs(platformTimings, key);
      if (platformMs !== undefined) return platformMs * scale;
    }
    // Own-property check before the lookup. This is defense-in-depth, NOT a
    // behavior change: the table is JSON-parsed, so a bare `timings[key]` would
    // walk the prototype chain, but the only keys that resolve there are
    // Object.prototype members (`constructor`, `toString`, …) and every real
    // selection is a `*.test.cjs` basename, which can never equal one. Even if
    // it could, the `typeof ms === 'number'` guard below already rejects the
    // function it would return. `Object.hasOwn` makes the intent explicit and
    // keeps the lookup correct for arbitrary input, since this function is
    // exported and does not control its caller's strings.
    const ms = Object.hasOwn(timings.timings, key) ? timings.timings[key] : undefined;
    return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0
      ? ms / timings.mean
      : unmeasuredWeight;
  };
}

// Build a predicate answering "does the timings table carry a genuine
// measurement for this file?" — distinct from makeFileWeigher, which returns
// a USABLE weight (1) for an unmeasured file too, on purpose (advisory
// balance). Isolation (partitionIsolatedFiles) needs the stronger fact: a
// file must never be isolated on the strength of the unknown-file fallback
// weight alone, only on a weight it actually earned.
//
// #5071: a file measured only in the platform table has a real measurement
// too, so it counts — but only when the Linux table loaded, matching
// makeFileWeigher's "no Linux table means uniform weight" anchor.
function makeMeasuredPredicate(timings, platformTimings = null) {
  if (!timings) return () => false;
  return (f) => {
    const key = basename(f);
    return validMs(timings, key) !== undefined
      || (platformTimings ? validMs(platformTimings, key) !== undefined : false);
  };
}

// #5071: reduce one chunk's companion-reporter events file (see
// scripts/lib/ndjson-reporter.cjs) to its per-file durations. Only a
// `test:summary` carrying a string `file` is a per-file measurement — the
// run-level summary has no file, and a nesting-0 `test:pass` repeats a file's
// duration under a different event, so neither may be counted. Lines are
// independent: a truncated line from a killed chunk, or anything that is not
// a JSON object, is skipped without affecting the rest.
function extractFileSummaries(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!evt || typeof evt !== 'object' || evt.type !== 'test:summary') continue;
    const { file, duration_ms: ms } = evt;
    if (typeof file !== 'string' || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    out.push({ file, duration_ms: ms });
  }
  return out;
}

// #5071: append one chunk's per-file durations to the run's export file, in
// the node:test reporter-stream shape scripts/gen-test-timings.cjs already
// folds (`{type:'test:summary', data:{file, duration_ms}}`). Advisory like the
// table it feeds: a missing events file yields nothing, and a write failure is
// RETURNED for the caller to report, never thrown into the chunk loop.
function appendTimingExport(eventsPath, exportPath) {
  let text;
  try {
    text = readFileSync(eventsPath, 'utf8');
  } catch {
    return { appended: 0, error: null };
  }
  const lines = extractFileSummaries(text).map(
    (s) => `${JSON.stringify({ type: 'test:summary', data: { file: s.file, duration_ms: s.duration_ms } })}\n`,
  );
  if (lines.length === 0) return { appended: 0, error: null };
  try {
    appendFileSync(exportPath, lines.join(''));
  } catch (err) {
    return { appended: 0, error: err };
  }
  return { appended: lines.length, error: null };
}

// Pack `files` into chunks using LPT (longest-processing-time-first): sort by
// weight descending, then place each file into the currently-LIGHTEST chunk.
//
// #2456: the previous packer was a sequential first-fit that appended files in
// selection order and closed a chunk once its weight budget was hit. Because
// sorted-adjacent files land together, the two heaviest files in a shard packed
// into the SAME chunk, leaving the slowest chunk ~3.9x the lightest and sitting
// near the 600s per-chunk timeout while other chunks idled. LPT is the standard
// greedy approximation for exactly this makespan problem and balanced the same
// real shard to ~1.0x.
//
// Chunk COUNT is fixed before placement so LPT has bins to balance across:
//   ceil(totalWeight / maxWeight)  — the weighted budget, and
//   ceil(fileCount  / maxWeight)   — a floor that pins the count at what the
//                                    old count-based packing would produce.
// The floor is what makes a stale or missing timings table safe: unknown files
// fall back to a small median weight, which on its own would collapse many files
// into few fat chunks. With the floor, a degraded table can only ever reproduce
// today's chunking, never something coarser.
//
// `maxChars` still bounds each chunk's argv (Windows CreateProcess caps
// lpCommandLine at 32,767). A chunk that cannot fit the next file is skipped for
// that file; when no chunk has room, the chunk count grows and packing restarts.
// A single file longer than the budget lands alone rather than looping forever.
//
// `isMeasured`/`maxUnmeasuredPerChunk` (2026-09-23, red `next` @ccfed6335 and
// @af822a80, both windows conformance shards, chunks killed at 600000ms+) add a
// THIRD, independent budget alongside weight and chars, for the same reason
// #4434 gave an unmeasured file its own windows multiplier instead of trusting
// its weight: an unmeasured file's weight is a GUESS, not a measurement, and
// several guesses landing in the same chunk let their individual uncertainty
// compound into a real failure no single file's weight predicted. Both
// incidents killed a chunk holding 5-6 files absent from tests/test-timings.json
// (new conformance-tier files added since the table was last regenerated) packed
// alongside the chunk's measured files — each guess looked affordable alone, the
// chunk's TOTAL weight still cleared the budget, and it still blew the 600s
// backstop. Isolation (partitionIsolatedFiles, above) cannot help here — it only
// pulls out a file PROVEN heavy, and an unmeasured file has no proof either way.
// Capping how many unmeasured files ANY one chunk may hold bounds the compounding
// directly, independent of what their guessed weight happens to be, using the
// exact same "skip this bin, try the next; grow the chunk count if none has
// room" mechanism already proven safe for the char budget below. `isMeasured` is
// optional (omitted callers/tests get today's behavior unchanged — no cap), and
// `maxUnmeasuredPerChunk` degrades to "no cap" for any non-finite or negative
// value, matching `maxWeight`/`maxChars`'s own degrade-safely contract.
//
// Ordering is fully deterministic — ties break on the separator-normalized file
// path, and each chunk's files are emitted in their original selection order —
// so the packing is byte-identical across Windows/macOS/Linux.
function packChunks(files, { weightOf, maxWeight, maxChars, fixedOverhead, isMeasured, maxUnmeasuredPerChunk }) {
  if (files.length === 0) return [];
  // packChunks is exported, so it cannot assume its caller normalized these.
  // A non-finite or non-positive budget makes the chunk-count arithmetic
  // non-finite, which spins the retry loop below forever or throws from
  // Array.from; a non-finite weight propagates into the same computation.
  // Degrade to a safe bound instead.
  const weightBudget = Number.isFinite(maxWeight) && maxWeight > 0 ? maxWeight : files.length;
  const charBudget = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : Number.MAX_SAFE_INTEGER;
  const overhead = Number.isFinite(fixedOverhead) && fixedOverhead >= 0 ? fixedOverhead : 0;
  const unmeasuredBudget =
    Number.isFinite(maxUnmeasuredPerChunk) && maxUnmeasuredPerChunk >= 0
      ? maxUnmeasuredPerChunk
      : Infinity;
  const safeWeight = (file) => {
    const w = weightOf(file);
    return Number.isFinite(w) && w >= 0 ? w : 0;
  };
  const entries = files.map((file, index) => ({
    file,
    index,
    weight: safeWeight(file),
    chars: file.length + 1, // +1 for the inter-arg separator
    measured: isMeasured ? !!isMeasured(file) : true,
  }));
  const totalWeight = entries.reduce((sum, e) => sum + e.weight, 0);
  // Ties break on a SEPARATOR-NORMALIZED path so a subdir file orders the same
  // on Windows as on POSIX: '/' is 0x2F and '\' is 0x5C, which straddle the
  // uppercase range, so comparing raw paths can order `sub/x.test.cjs` against
  // `subZ.test.cjs` differently per platform and silently produce a different
  // (still valid, but non-reproducible) packing.
  const sortKey = (f) => f.replace(/\\/g, '/');
  const heaviestFirst = [...entries].sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    const ka = sortKey(a.file);
    const kb = sortKey(b.file);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  // Termination: the empty-bin rule below guarantees every file is placeable
  // once chunkCount reaches files.length, so the retry loop cannot run forever.
  // The upper clamp matters as much as the lower bound: a legitimate but tiny
  // budget (RUN_TESTS_MAX_FILES_PER_CHUNK=1e-9) would otherwise ask for
  // 637,000,000,000 bins and throw `RangeError: Invalid array length`. More
  // chunks than files is never useful — one file per chunk is the finest
  // possible packing.
  let chunkCount = Math.min(
    files.length,
    Math.max(1, Math.ceil(totalWeight / weightBudget), Math.ceil(files.length / weightBudget)),
  );
  for (;;) {
    const bins = Array.from({ length: chunkCount }, () => ({
      entries: [],
      weight: 0,
      chars: overhead,
      unmeasuredCount: 0,
    }));
    let overflowed = false;
    for (const entry of heaviestFirst) {
      let target = null;
      for (const bin of bins) {
        // An empty bin always accepts, so an over-long single file lands alone
        // instead of growing the chunk count forever. Same rule for the
        // unmeasured-count budget below — it exists to spread uncertainty
        // across chunks, not to make a lone unmeasured file unplaceable.
        if (bin.entries.length > 0 && bin.chars + entry.chars > charBudget) continue;
        if (bin.entries.length > 0 && !entry.measured && bin.unmeasuredCount >= unmeasuredBudget) continue;
        if (target === null || bin.weight < target.weight) target = bin;
      }
      if (target === null) {
        overflowed = true;
        break;
      }
      target.entries.push(entry);
      target.weight += entry.weight;
      target.chars += entry.chars;
      if (!entry.measured) target.unmeasuredCount += 1;
    }
    if (!overflowed) {
      return bins
        .filter((bin) => bin.entries.length > 0)
        .map((bin) => bin.entries.sort((a, b) => a.index - b.index).map((e) => e.file));
    }
    chunkCount++;
  }
}

// 2026-09-07 (PR #4497 CI, Windows full test shard 2/3, chunk 3/8): the
// Windows-only budget cut in main() (60 -> 40, 2026-09-06 / PR #4428) still
// was not enough — codex-config.test.cjs (weight 17.87, genuinely measured)
// was packed alongside 39 other files and the chunk still exceeded the 600s
// backstop. Two documented incidents in as many days, at two different
// Windows budget settings, both centered on this one file: it is not a
// "this chunk got unlucky today" case, it is this file's weight being
// disproportionate enough (~45% of the post-cut Windows budget alone) that
// ANY companion files sharing its chunk are gambling with the remaining
// headroom — and per .github/workflows/test.yml's own note on this lane,
// "adding one test file reshuffled 115 of 268 unit files between shards", so
// which files end up as that gamble's companions is not something a future
// PR can predict or control.
//
// 2026-09-10 (epic #4589 Phase 2/#4591, #4603): the SAME failure hit
// state.test.cjs (weight 21.35, heavier than codex-config.test.cjs) on
// `next`'s own push-triggered Tests run, `conformance test (windows-latest,
// 24, shard 2/3)` chunk 3/6 — 600019ms, killed. Root cause is not a new
// outlier: state.test.cjs was already this heavy before Phase 2 existed.
// What changed is the POOL it gets packed against. Phase 2's
// platform-conformance-tier job packs only the ~546 conformance-tier files
// per shard (vs. the ~950-file full suite `packChunks` used to balance
// against), so the same absolute-weight outlier now represents a much
// larger share of a much smaller, more homogeneous pool — the LPT packer has
// fewer light files available to pad around it. This is a structural risk of
// the smaller conformance-tier pool, not a one-off.
//
// 2026-09-14 fix (post-#4603 follow-up): the original derivation above tied
// the isolation bar to `MAX_FILES_PER_CHUNK`, a per-PLATFORM file-COUNT cap
// (win32 22, linux/darwin 60) — a category error (count vs. weight) that also
// made the bar platform-dependent: at win32's cap the ratio isolated files
// the incidents never implicated (`commands`, `init`), while at linux/darwin's
// larger cap (0.447 * 60 = 26.82) it dropped SEVEN of the historical EIGHT
// files the incidents above proved dangerous — only run-tests-harness.test.cjs
// (31.23) still cleared it; `emitted-attribution`, `install-minimal-hooks`,
// `phase`, `state`, `config`, `install`, and `codex-config` itself (17.87,
// the file both incidents centered on) all fell back into the shared pool.
//
// The bar is now anchored to what actually failed: WALL-CLOCK time against
// the 600000ms per-chunk backstop (chunkTimeoutMs above), not a file-count
// cap. `CHUNK_WORKING_BUDGET_MS` (400000ms) is the same "healthy chunk"
// working budget the win32 MAX_FILES_PER_CHUNK derivation targets (see that
// comment, above `DEFAULT_MAX_FILES_PER_CHUNK`) — one file eating
// `ISOLATION_BUDGET_FRACTION` (30%) of that budget BY ITSELF is exactly the
// "any companion is gambling with the remaining headroom" condition both
// incidents above describe, restated in ms instead of a per-platform count.
// codex-config.test.cjs (measured 127783ms) clears this bar;
// run-tests-harness.test.cjs (measured 223372ms) clears it by ~1.86x.
//
// `isolationThresholdWeight` below converts that ms bar into the packer's
// weight units by dividing by the LIVE timings table's own mean duration —
// the same normalization `makeFileWeigher` already applies to every file, so
// isolation and packing share one scale. With only the Linux table loaded
// this is platform-independent BY CONSTRUCTION: every platform computes the
// identical threshold weight and therefore the identical isolated set (pinned
// by "the isolated set is identical across win32, linux, darwin" in
// tests/run-tests-harness.test.cjs). #5071: where a platform-measured table
// is committed (tests/test-timings.win32.json), makeFileWeigher calibrates
// its files into the SAME weight unit, so the threshold is unchanged but a
// file's weight on that platform follows its measured cost there — a file
// that is heavy on Windows but not on Linux is isolated on Windows only,
// which is the point. Isolating a file into its own chunk,
// unconditionally, on every platform, removes the gamble at its source
// rather than tuning a shared per-platform budget again around a moving
// target: an isolated file never enters the shared pool `packChunks`
// balances, so no other file's packing changes.
//
// The set of isolated files is DERIVED PER RUN from the live timings table,
// not hand-maintained: a newly heavy file, or a changed
// CHUNK_WORKING_BUDGET_MS/ISOLATION_BUDGET_FRACTION, crosses the threshold
// automatically on the next run, with no separate sweep to remember to
// re-run.
const CHUNK_WORKING_BUDGET_MS = 400000;
const ISOLATION_BUDGET_FRACTION = 0.3;

/**
 * Split `files` (absolute or repo-relative paths) into `{isolated, packable}`.
 * A file is isolated when it has a genuine measured weight AND that weight is
 * at or above `thresholdWeight`. Eligibility is "is this file heavy?", not
 * "which suite does it belong to" — suite scoping (unit vs. install vs. all)
 * happens upstream, in `selectFiles`, before this function ever sees the
 * list, so a unit-only invocation's isolated set is unaffected either way;
 * what this DOES change is that install-suite outliers (e.g.
 * fragment-single-edit-propagation.install.test.cjs at 575000ms, 96% of the
 * 600000ms backstop alone) become isolatable on an `all`/`install`-suite run,
 * where they were previously permanently ineligible regardless of weight.
 * An unmeasured file is NEVER isolated on the strength of the unknown-file
 * fallback weight alone — isolation is reserved for files PROVEN heavy, not
 * files merely absent from the timings table. Pure and order-preserving
 * within each half, so it is unit-testable without spawning `main()` as a
 * subprocess. `isolated` files are meant to become their own single-file
 * chunk each; `packable` files are meant to go through `packChunks` as
 * before.
 *
 * `thresholdWeight` must be a finite, positive number — a non-finite or
 * non-positive value would make every `>=` comparison below false, silently
 * disabling isolation with no error, so this throws instead of failing open.
 */
function partitionIsolatedFiles(files, { weightOf, isMeasured, thresholdWeight }) {
  if (!(Number.isFinite(thresholdWeight) && thresholdWeight > 0)) {
    throw new Error(
      `partitionIsolatedFiles: thresholdWeight must be a finite, positive number (got ${thresholdWeight})`,
    );
  }
  const isolated = [];
  const packable = [];
  for (const f of files) {
    const heavy = isMeasured(f) && weightOf(f) >= thresholdWeight;
    (heavy ? isolated : packable).push(f);
  }
  return { isolated, packable };
}

function parseArgs(argv) {
  let suite = null;
  let seen = false;
  let files = null;
  let filesFrom = null;
  let shard = null;
  let shardSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--shard' || a.startsWith('--shard=')) {
      if (shardSeen) {
        return { error: 'duplicate --shard flag' };
      }
      shardSeen = true;
      let v;
      if (a === '--shard') {
        v = argv[i + 1];
        if (v === undefined || (typeof v === 'string' && v.startsWith('--'))) {
          return { error: '--shard requires a value of the form i/n' };
        }
        i++;
      } else {
        v = a.slice('--shard='.length);
      }
      const parsed = parseShardArg(v);
      if (parsed.error) {
        return { error: parsed.error };
      }
      shard = parsed;
    } else if (a === '--suite') {
      if (seen) {
        return { error: 'duplicate --suite flag' };
      }
      seen = true;
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) {
        return { error: '--suite requires a value' };
      }
      suite = v;
      i++;
    } else if (a.startsWith('--suite=')) {
      if (seen) {
        return { error: 'duplicate --suite flag' };
      }
      seen = true;
      suite = a.slice('--suite='.length);
      if (!suite) {
        return { error: '--suite requires a value' };
      }
    } else if (a === '--files') {
      if (files !== null) {
        return { error: 'duplicate --files flag' };
      }
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) {
        return { error: '--files requires a value' };
      }
      files = v;
      i++;
    } else if (a.startsWith('--files=')) {
      if (files !== null) {
        return { error: 'duplicate --files flag' };
      }
      files = a.slice('--files='.length);
      if (!files) {
        return { error: '--files requires a value' };
      }
    } else if (a === '--files-from') {
      if (filesFrom !== null) {
        return { error: 'duplicate --files-from flag' };
      }
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) {
        return { error: '--files-from requires a value' };
      }
      filesFrom = v;
      i++;
    } else if (a.startsWith('--files-from=')) {
      if (filesFrom !== null) {
        return { error: 'duplicate --files-from flag' };
      }
      filesFrom = a.slice('--files-from='.length);
      if (!filesFrom) {
        return { error: '--files-from requires a value' };
      }
    } else {
      return { error: `unknown argument: ${a}` };
    }
  }
  if (files !== null && filesFrom !== null) {
    return { error: '--files and --files-from cannot be combined' };
  }
  return { suite, files, filesFrom, shard };
}

// suiteOf (and its backing MARKED_SUITES) is imported from
// ./lib/suite-detection.cjs — see that module's header comment for why.

function selectFiles(allFiles, suite) {
  if (suite === null || suite === 'all') {
    return allFiles;
  }
  if (suite === 'unit') {
    return allFiles.filter(f => suiteOf(f) === null);
  }
  return allFiles.filter(f => suiteOf(f) === suite);
}

function splitFileList(value) {
  if (!value) return [];
  return value
    .split(/[,\s]+/)
    .map(v => v.trim())
    .filter(Boolean)
    .map(v => v.replace(/\\/g, '/'))   // normalize Windows backslashes
    .map(v => v.replace(/^tests\//, ''));
}

function selectExplicitFiles(allFiles, filesValue, filesFrom) {
  const fs = require('fs');
  const requested = filesFrom
    ? splitFileList(fs.readFileSync(filesFrom, 'utf8'))
    : splitFileList(filesValue);
  const available = new Set(allFiles);

  // Build a basename -> [relpath, ...] index for bare-basename resolution.
  // A bare basename (no directory separator) may match exactly one subdir file.
  const basenameIndex = new Map();
  for (const f of allFiles) {
    const b = basename(f);
    if (!basenameIndex.has(b)) basenameIndex.set(b, []);
    basenameIndex.get(b).push(f);
  }

  const selected = [];
  const missing = [];
  const errors = [];
  for (const file of requested) {
    // If the token is a bare suite name (e.g. "unit" written by ci-test-scope
    // as the #408 fallback sentinel), delegate to the existing suite resolver
    // rather than treating it as a filename. This prevents the
    // "requested test file(s) not found: unit" crash (#641).
    if (SUITES.includes(file)) {
      for (const f of selectFiles(allFiles, file)) {
        selected.push(f);
      }
    } else if (available.has(file)) {
      // Exact relpath match (e.g. "installer-migrations/001-legacy-orphan-files.test.cjs").
      selected.push(file);
    } else if (!file.includes('/')) {
      // Bare basename (no directory separator): resolve via index.
      const candidates = basenameIndex.get(file);
      if (!candidates || candidates.length === 0) {
        missing.push(file);
      } else if (candidates.length > 1) {
        errors.push(
          `ambiguous basename "${file}" matches multiple files: ${candidates.join(', ')} — pass the subdir path instead`,
        );
      } else {
        selected.push(candidates[0]);
      }
    } else {
      missing.push(file);
    }
  }
  if (errors.length > 0) {
    return { error: errors.join('; ') };
  }
  if (missing.length > 0) {
    return {
      error: `requested test file(s) not found: ${missing.join(', ')}`,
    };
  }
  return { files: [...new Set(selected)] };
}

// #3889: reads back the ndjson companion reporter's destination file for one
// chunk and reduces it to "which file(s) were in flight" — a `test:dequeue`
// with no matching `test:pass`/`test:fail` FOR THE SAME FILE. `test:dequeue`
// is emitted by the RUNNER the moment it begins a spawned test-file child,
// independent of whether anything inside that file ever completes — it is
// the correct "in flight" signal precisely BECAUSE a hang never completes.
// `test:start`/`test:pass`/`test:fail` are per-SUBTEST events that node:test
// only surfaces to the parent once the child reports that subtest, which
// happens on completion — a subtest that hangs forever inside `new
// Promise(() => {})` never reports `test:start` either, so those three event
// types alone can NEVER see a genuine hang (this was the root cause of the
// feature never working: the three original event types are precisely the
// ones a hang guarantees are never emitted). `test:start` is still tracked
// here as a SECONDARY in-flight signal (a file can legitimately produce
// both), never as the primary one. Tracked per FILE, not per (file, nesting,
// testNumber) — dequeue/enqueue are file-level events with no subtest
// identity, so file is the only key both event families share.
//
// Tolerant of a destination file that is missing (reporter never flushed
// anything before the kill) or whose last line is truncated mid-write (the
// child is SIGKILLed, not given a chance to finish a buffered write) — both
// degrade to "no in-flight file identified" rather than throwing, since this
// is a best-effort diagnostic layered on top of, never a precondition for,
// the timeout it explains.
function analyzeChunkEvents(eventsPath) {
  let raw;
  try {
    raw = readFileSync(eventsPath, 'utf8');
  } catch {
    // The events file never existed — either GSD_RUN_TESTS_EVENTS_FILE never
    // resolved to a writable path, or the reporter module never loaded in the
    // child at all (the `reporter:init` marker below is the reporter's very
    // FIRST action, before any test can run, so its absence pins the failure
    // to reporter load/resolution, not to the tests). Distinct from "file
    // exists but only the init marker was written" (readError=false,
    // sawInitMarker=true, anyDequeued=false) so the diagnostic below can say
    // explicitly WHICH of the two happened, rather than silently collapsing
    // both into "no in-flight file identified".
    return {
      files: [],
      staleMs: null,
      sawAnyEvent: false,
      sawInitMarker: false,
      anyDequeued: false,
      readError: true,
    };
  }
  // Map preserves insertion order; re-`set`ting an existing key moves it to
  // the END, so iterating this map's keys yields "most recently
  // dequeued/started" LAST — reversed below to report most-recent-first.
  const dequeuedAt = new Map(); // file -> last dequeue/start ts seen
  const terminated = new Set(); // files with an observed test:pass/test:fail
  let lastTs = null;
  let sawInitMarker = false;
  let sawAnyEvent = false;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue; // truncated trailing line from a mid-write kill
    }
    if (typeof evt.ts === 'number') lastTs = evt.ts;
    if (evt.type === 'reporter:init') {
      sawInitMarker = true;
      continue; // not a test event — never tracked in inFlight, never proof a test ran
    }
    sawAnyEvent = true;
    if (!evt.file) continue; // defensive: every recorded type carries `file`
    if (evt.type === 'test:dequeue' || evt.type === 'test:start') {
      dequeuedAt.delete(evt.file); // move to most-recent position
      dequeuedAt.set(evt.file, evt.ts);
      terminated.delete(evt.file); // a re-dequeue (retry) puts it back in flight
    } else if (evt.type === 'test:pass' || evt.type === 'test:fail') {
      terminated.add(evt.file);
    }
    // test:enqueue is intentionally NOT a start signal here: "enqueued" means
    // "queued to run", not "running" — test:dequeue is the runner actually
    // picking the file up, which is the moment that matters for "in flight".
  }
  const files = [...dequeuedAt.keys()].filter((f) => !terminated.has(f)).reverse();
  return {
    files,
    staleMs: lastTs !== null ? Date.now() - lastTs : null,
    sawAnyEvent,
    sawInitMarker,
    anyDequeued: dequeuedAt.size > 0,
    readError: false,
  };
}

// #4031: per-file test accounting for one chunk. `--test-force-exit` is forwarded
// by node to every test-file child, which calls process.exit() the moment its root
// test ends while results are still queued in its non-blocking stdout pipe
// (nodejs/node#64833), so the parent's reporters (and this runner's own ndjson
// events file) never see them and the run reports a smaller count with exit 0.
// The loss is prevented at its source (registration-ledger-preload.cjs makes the
// child's stdout blocking; measured 6000/6000 vs ~5070/6000 on Node 24.18, Linux) and
// this accounting stays as the loud backstop for whatever else drops results.
// The count of results the child REGISTERED with its reporter therefore comes
// from the child, through a channel that does not share that pipe:
// scripts/lib/registration-ledger-preload.cjs (loaded with `--require`) counts the
// leaf `test:pass`/`test:fail` events the child hands to the serializer that
// frames them onto the pipe, per `file` each event carries, and appends one
// `{type:'registered', file, count}` line per file when the child exits. The
// ndjson reporter records every leaf `test:pass`/`test:fail` the parent received,
// under the same `file`. A file whose registered count exceeds its reported count
// lost results.
//
// Both sides count the same events (leaf pass/fail, not suites) under the same `file` field, so a
// skipped test, a skipped suite, a run-time subtest and a name/only filter (an excluded test emits no
// event on either side) do not by themselves make registered exceed reported.
//
// What this does NOT catch (measured limits, not guarantees):
//   - a child that emitted nothing (a crash before its first result, a file with no tests): count 0,
//     nothing to compare;
//   - a child killed by SIGKILL (a timeout): it writes its ledger line from an `exit` handler, which
//     does not run, so the file has no line at all (a timed-out chunk is reported by its own path);
//   - a file that was reported but never registered (a ledger line is missing for it): reported can
//     exceed registered and is not flagged per file;
//   - the count is taken at v8.DefaultSerializer.prototype.writeValue, which holds only while node:test's
//     child reporter frames events through it. If a Node change moves that, every count is 0. The
//     chunk-level guard below (ledger counted 0 while the reporter received results) fails that loudly,
//     and tests/run-tests-accounting.test.cjs ('counts every leaf result') pins the hook directly.
//
// `available` is false when either file is missing/unreadable or the ledger
// holds no `registered` line: the chunk could not be accounted. That is
// UNREADABLE EVIDENCE (#5170, ADR-5057 §4), never "nothing was lost": the
// caller FAILS a chunk that exited 0 without an accounting it can trust
// (formatAccountingUnavailable), with `eventsRead` / `ledgerRead` /
// `sawRegisteredLine` naming which input was missing. Truncated trailing
// lines are skipped, as in analyzeChunkEvents. Paths are compared by their
// real path (normalizeAccountedPath: realpath, case-folded on win32) on BOTH
// sides — never by basename, which would attribute one file's results to
// another of the same name in a different directory.
function normalizeAccountedPath(p) {
  let resolved = resolve(p);
  try {
    // The child's argv[1] and the runner's event `file` are the same file but
    // not necessarily the same spelling (a symlinked temp root, 8.3 names).
    resolved = realpathSync.native(resolved);
  } catch {
    // Not on disk (a synthetic path in a unit test): the resolved spelling stands.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function analyzeChunkAccounting(eventsPath, ledgerPath) {
  const reported = new Map(); // normalized file -> leaf pass+fail events received
  const registered = new Map(); // normalized file -> registrations counted in the child
  const display = new Map(); // normalized file -> path as first seen, for messages
  let eventsRead = true;
  let ledgerRead = true;
  let sawRegisteredLine = false;
  let eventsRaw = '';
  let ledgerRaw = '';
  try {
    eventsRaw = readFileSync(eventsPath, 'utf8');
  } catch {
    eventsRead = false;
  }
  try {
    ledgerRaw = readFileSync(ledgerPath, 'utf8');
  } catch {
    ledgerRead = false;
  }
  const parse = (raw, onEvent) => {
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue; // truncated trailing line
      }
      onEvent(evt);
    }
  };
  parse(eventsRaw, (evt) => {
    if ((evt.type !== 'test:pass' && evt.type !== 'test:fail') || typeof evt.file !== 'string') return;
    if (evt.kind === 'suite') return;
    const key = normalizeAccountedPath(evt.file);
    display.set(key, display.get(key) || evt.file);
    reported.set(key, (reported.get(key) || 0) + 1);
  });
  parse(ledgerRaw, (evt) => {
    if (evt.type !== 'registered' || typeof evt.file !== 'string' || !Number.isInteger(evt.count)) return;
    sawRegisteredLine = true;
    const key = normalizeAccountedPath(evt.file);
    display.set(key, display.get(key) || evt.file);
    registered.set(key, (registered.get(key) || 0) + evt.count);
  });
  // A registered file is matched to its reported results by its real path ALONE.
  // Both sides are normalized through realpath (normalizeAccountedPath), so a
  // spelling the two sides disagree on (a symlinked temp root, 8.3 names, case on
  // a case-insensitive filesystem) is the same key. There is no basename
  // fallback: tests/a/x.test.cjs and tests/b/x.test.cjs share a basename, and
  // crediting one file's results to the other would hide a loss. A registered
  // file with no reported entry IS a shortfall.
  const reportedFor = (key) => reported.get(key) || 0;
  const shortfalls = [];
  let registeredTotal = 0;
  let reportedTotal = 0;
  for (const [key, count] of registered) {
    const got = reportedFor(key);
    registeredTotal += count;
    reportedTotal += Math.min(got, count);
    if (count > got) shortfalls.push({ file: display.get(key), registered: count, reported: got });
  }
  // A dead count is positively established, not unavailability: the parent REPORTED results while the
  // child ledger counted none at all, and a reported result was necessarily handed to the child's
  // serializer first. The ledger lines exist (the preload ran) so the counting hook is what failed
  // (the serializer no longer being the reporter's channel is the realistic cause). A chunk whose files
  // legitimately report nothing has reportedAll === 0 and is not caught by this.
  let reportedAll = 0;
  for (const n of reported.values()) reportedAll += n;
  const ledgerCountedNothing = sawRegisteredLine && registeredTotal === 0 && reportedAll > 0;
  return {
    available: eventsRead && ledgerRead && sawRegisteredLine,
    eventsRead,
    ledgerRead,
    sawRegisteredLine,
    shortfalls,
    registeredTotal,
    reportedTotal,
    reportedAll,
    ledgerCountedNothing,
  };
}

// #5170: the loud failure for a chunk whose ledger counted no result while the reporter received some.
function formatAccountingCountDead(chunkNumber, chunkCount, accounting) {
  return (
    `run-tests: chunk ${chunkNumber}/${chunkCount} FAILED test accounting — the registration ledger counted 0 ` +
    `results but the reporter received ${accounting.reportedAll}. The preload's count (the serializer hook in ` +
    `scripts/lib/registration-ledger-preload.cjs) is not seeing the child's results, so no loss in this chunk ` +
    `could be detected; a Node change to how the child reports is the likely cause.`
  );
}

// #4031: the loud failure for a chunk whose registered tests are not all
// accounted for. Names the chunk and the counts, per file and in total.
function formatAccountingFailure(chunkNumber, chunkCount, accounting) {
  const lost = accounting.registeredTotal - accounting.reportedTotal;
  const lines = accounting.shortfalls.map(
    (s) => `  ${basename(s.file)}: ${s.registered} registered, ${s.reported} reported (${s.registered - s.reported} unaccounted)`,
  );
  return (
    `run-tests: chunk ${chunkNumber}/${chunkCount} FAILED test accounting — ` +
    `${accounting.registeredTotal} tests registered, ${accounting.reportedTotal} reported ` +
    `(${lost} unaccounted). The runner exited 0, but results for tests that registered never ` +
    `reached the report (--test-force-exit can end the runner before a test file's results ` +
    `are read, nodejs/node#64833), so a green count here would be a lower bound.\n${lines.join('\n')}`
  );
}

// #5170: the loud failure for a chunk that exited 0 whose accounting inputs are missing: the
// registration ledger and/or the reporter events file could not be read, or the ledger holds no
// registration at all. The chunk may have lost results and there is no way to know, so it is unreadable
// evidence — the class this phase closes — and fails like any other failed chunk.
function formatAccountingUnavailable(chunkNumber, chunkCount, accounting) {
  const missing = [];
  if (!accounting.ledgerRead) missing.push('the registration ledger could not be read');
  else if (!accounting.sawRegisteredLine) missing.push('the registration ledger holds no registration (the preload never recorded a test file)');
  if (!accounting.eventsRead) missing.push('the reporter events file could not be read');
  return (
    `run-tests: chunk ${chunkNumber}/${chunkCount} FAILED test accounting — it exited 0 but could ` +
    `not be accounted (unreadable evidence): ${missing.join('; ')}. A dropped result would not be ` +
    `detected for this chunk, so a green count here would be a lower bound.`
  );
}

// #3889: ranks a killed chunk's files heaviest-first using the same weigher
// the packer used to build the chunk, and flags any file the timings table
// has no measurement for at all (as opposed to one that IS measured but
// happens to be cheap) — an unmeasured file is an unknown quantity, not a
// known-light one, and the table itself is advisory/stale (see the
// loadTestTimings header), so this is presented as a hint, never a verdict.
//
// #5071: `platformTable` (optional) is the platform-measured table; a file it
// covers is measured too, so it must not be labeled UNMEASURED.
function rankChunkFilesByWeight(files, weightOf, timingsTable, platformTable = null) {
  return [...files]
    .map((f) => ({ base: basename(f), weight: weightOf(f) }))
    .sort((a, b) => b.weight - a.weight)
    .map(({ base, weight }, idx) => {
      const measured = (timingsTable ? Object.hasOwn(timingsTable.timings, base) : false)
        || (platformTable ? Object.hasOwn(platformTable.timings, base) : false);
      return `  ${idx + 1}. ${base} (weight=${weight.toFixed(2)}${
        measured ? '' : ', UNMEASURED — absent from tests/test-timings.json (table is advisory'
          + ' and stale; treat this file as an unknown cost, not a cheap one)'
      })`;
    });
}

// #4020 / #4220: pure helper extracted from main()'s temp-sweep protection
// block. Walks each selected file's ancestor directories, protecting every
// one from a later temp-sweep, stopping either at runTempRoot or at the
// filesystem root. Termination uses a FIXED-POINT check (stop when
// dirnameImpl(cur) === cur) instead of a POSIX-only length sentinel
// (`cur.length > 1`): path.posix.dirname('/') === '/' (length 1) correctly
// stops, but path.win32.dirname('C:\\') === 'C:\\' (length 3) never
// satisfies a length check, so the old logic spun forever on Windows
// whenever a selected file lived outside runTempRoot — the common case,
// since most selected test files live in the repo checkout, not the temp
// root (root-caused every Windows CI shard timing out since #4207). The
// injectable dirnameImpl lets tests exercise path.win32/path.posix behavior
// directly without a real Windows/POSIX runner.
function computeSweepProtectSet(selectedFiles, runTempRoot, dirnameImpl = require('path').dirname) {
  const protectSet = new Set();
  for (const f of selectedFiles) {
    let cur = f;
    while (cur && cur !== runTempRoot) {
      const parent = dirnameImpl(cur);
      if (parent === cur) break; // cur IS the filesystem root — never protect it, just stop
      protectSet.add(cur);
      cur = parent;
    }
    if (cur === runTempRoot) protectSet.add(f); // exact-file case
  }
  return protectSet;
}

// #4936: how long runChunk waits, once the per-chunk timeout has fired, for the
// child's exit to actually be OBSERVED before it stops waiting. Operator/test
// override via RUN_TESTS_CHUNK_KILL_GRACE_MS.
const DEFAULT_CHUNK_KILL_GRACE_MS = 30000;

// #4936: kill a timed-out chunk child WITHOUT blocking this process — the
// watchdog runs on the event loop, and anything synchronous here would hold it
// the way execFileSync used to. On Windows the kill must reach the whole tree:
// `node --test` is itself the parent of per-file test processes, and
// child.kill() there is TerminateProcess on the direct child only. Same shape
// as #4601/#4775's run-with-timeout in gsd-core/bin/gsd-tools.cjs —
// `taskkill /PID <pid> /T /F` on the FIRST attempt, while the root is still
// alive (once it exits, its descendants are orphaned and /T can no longer walk
// to them); /F because a headless process never pumps the WM_CLOSE a plain
// taskkill posts; argv array, no shell. Unlike #4775 it is spawned, not
// spawnSync'd: a spawnSync timeout is not a hard bound (it returns only once
// the killed process's exit is observed), and an unobserved exit is exactly
// the #4936 state. The reaper is unref'd so a wedged one cannot keep the
// runner alive, and a non-zero exit or spawn error falls through to the direct
// kill, so the attempt is never weaker than the pre-#4936 one. POSIX keeps the
// signal execFileSync's timeout used to send (SIGTERM, direct child) — the
// observed defect is Windows-only, and a detached process group would also
// take the chunk out of the terminal's foreground group, so Ctrl-C would stop
// reaching it.
function killChunkTree(child, { platform = process.platform, reapSpawnImpl = spawn } = {}) {
  let killedDirectly = false;
  const killDirectly = () => {
    if (killedDirectly) return;
    killedDirectly = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // Already exited.
    }
  };
  if (platform === 'win32' && child.pid) {
    let reaper;
    try {
      reaper = reapSpawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      killDirectly();
      return 'direct';
    }
    reaper.once('exit', (code) => {
      if (code !== 0) killDirectly();
    });
    reaper.once('error', killDirectly);
    if (typeof reaper.unref === 'function') reaper.unref();
    return 'tree';
  }
  killDirectly();
  return 'direct';
}

// #4936: run one chunk with a wall-clock bound that does not depend on the
// child's exit ever being observed. The chunk used to run under
// execFileSync({ timeout }), which BLOCKS this process's event loop until the
// OS reports the child's exit — so no watchdog could run beside it, and every
// diagnostic sat in a catch arm reachable only once execFileSync returned. On
// a Windows runner that report never came: a conformance chunk ran 37 minutes
// past its 600000ms bound with no kill line and no in-flight-file diagnostic,
// until the job's own timeout cancelled it. Here the timer is ours, and
// nothing it runs blocks:
//   1. at timeoutMs, arm the grace timer, send the kill (killChunkTree, which
//      does not wait), and call onTimeout — which prints the diagnostic —
//      WITHOUT waiting for the exit;
//   2. wait up to graceMs for the exit to be observed;
//   3. if it still is not, escalate once (SIGKILL; TerminateProcess again on
//      Windows), unref the child so this process can exit, and resolve with
//      exitObserved: false. The runner then aborts, as it does on any timeout.
// Because the diagnostic no longer waits for the exit, a slow-dying child can
// still write output after it.
// Resolves (never rejects) with { code, signal, timedOut, exitObserved, error }.
// spawnImpl / reapSpawnImpl / platform are injectable so the watchdog's arms
// can be exercised without a real wedged Windows process.
function runChunk(command, args, {
  env,
  timeoutMs,
  graceMs = DEFAULT_CHUNK_KILL_GRACE_MS,
  onTimeout = () => {},
  spawnImpl = spawn,
  reapSpawnImpl = spawn,
  platform = process.platform,
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { stdio: 'inherit', env });
    } catch (error) {
      resolve({ code: 1, signal: null, timedOut: false, exitObserved: false, error });
      return;
    }
    let settled = false;
    let timedOut = false;
    let timeoutTimer = null;
    let graceTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      resolve(result);
    };
    child.once('exit', (code, signal) => {
      finish({ code, signal, timedOut, exitObserved: true, error: null });
    });
    child.on('error', (error) => {
      // After a timeout, a failed kill also surfaces here; the grace timer
      // already owns that outcome, so only a spawn failure settles.
      if (!timedOut) finish({ code: 1, signal: null, timedOut: false, exitObserved: false, error });
    });
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      // Armed FIRST, so nothing below can delay the bound.
      graceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
        if (typeof child.unref === 'function') child.unref();
        finish({ code: null, signal: null, timedOut: true, exitObserved: false, error: null });
      }, graceMs);
      killChunkTree(child, { platform, reapSpawnImpl });
      try {
        onTimeout();
      } catch {
        // A diagnostic failure must never stop the bound from being enforced.
      }
    }, timeoutMs);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseArgs(args);
  if (parsed.error) {
    console.error(`run-tests: ${parsed.error}`);
    console.error(`Valid suites: ${SUITES.join(', ')}`);
    throw new ExitError(2);
  }
  const suite = parsed.suite;
  if (suite !== null && !SUITES.includes(suite)) {
    console.error(`run-tests: unknown suite "${suite}"`);
    console.error(`Valid suites: ${SUITES.join(', ')}`);
    throw new ExitError(2);
  }

  const testDir = process.env.GSD_TEST_DIR
    ? process.env.GSD_TEST_DIR
    : join(__dirname, '..', 'tests');

  const allFiles = walkTestFiles(testDir, '').sort();

  if (allFiles.length === 0) {
    console.error(`No test files found in ${testDir}`);
    throw new ExitError(1);
  }

  const usingExplicitFiles = parsed.files !== null || parsed.filesFrom !== null;
  let selectedNames;
  if (usingExplicitFiles) {
    const explicit = selectExplicitFiles(allFiles, parsed.files, parsed.filesFrom);
    if (explicit.error) {
      console.error(`run-tests: ${explicit.error}`);
      throw new ExitError(2);
    }
    selectedNames = explicit.files;
  } else {
    selectedNames = selectFiles(allFiles, suite);
  }

  // Shard partitioning (#1212): when --shard i/n is given, keep only this
  // shard's deterministic cost-balanced slice of the selected list. Applied
  // AFTER suite/explicit selection so it composes with --suite (each shard
  // runs i/n of the post-filter selection).
  //
  // The partition keys off array index, so the slice is only reproducible if
  // the input is in a stable order. --suite/default selections are already
  // sorted (allFiles came from walkTestFiles(...).sort() and selectFiles
  // preserves that order), but --files/--files-from preserve REQUEST order.
  // Sort here so --shard is deterministic regardless of how the selection was
  // produced — the runner's documented contract is a sorted partition.
  //
  // emptyBeforeShard distinguishes "this shard legitimately got zero files
  // from a non-empty list" (total > file count — a valid no-op) from "the
  // selection was already empty before sharding" (a genuinely empty suite,
  // which must still hit the discovery hard-error below — Codex #1212 review).
  // Loaded before sharding because BOTH layers weigh by it now (#2472): the
  // shard partition below and the chunk packer further down share this one cost
  // model. Advisory in both places — a missing table yields uniform weight 1,
  // which makes the shard partition degenerate to the legacy equal-count split.
  // Lazily memoized: BOTH layers weigh by it now (#2472) — the shard partition
  // just below and the chunk packer further down share this one cost model —
  // but neither should charge a readFileSync + JSON.parse to an invocation that
  // exits before it needs one (an empty selection, or `--files` with nothing
  // matched). Memoized so the two consumers still read the table at most once.
  // Advisory in both places: a missing table yields uniform weight 1, under
  // which the shard partition degenerates to the legacy equal-count split.
  let timingsMemo; // undefined = not loaded yet; distinct from null = loaded-but-missing
  const loadedTimings = () => {
    if (timingsMemo === undefined) {
      const timingsPath = process.env.RUN_TESTS_TIMINGS_FILE || DEFAULT_TIMINGS_PATH;
      timingsMemo = loadTestTimings(timingsPath);
    }
    return timingsMemo;
  };
  // #5071: the table measured on THIS platform, when one is committed
  // (tests/test-timings.win32.json). RUN_TESTS_PLATFORM_TIMINGS_FILE
  // overrides its path. Without that override the platform table is only
  // consulted alongside the DEFAULT Linux table: a caller that injects its own
  // RUN_TESTS_TIMINGS_FILE (every synthetic-table test in
  // tests/run-tests-harness.test.cjs) gets exactly the cost profile it
  // injected, not that profile silently blended with the real Windows one.
  let platformTimingsMemo; // undefined = not loaded yet; null = loaded-but-absent
  const loadedPlatformTimings = () => {
    if (platformTimingsMemo === undefined) {
      const override = process.env.RUN_TESTS_PLATFORM_TIMINGS_FILE;
      let platformPath = null;
      if (override) platformPath = override;
      else if (!process.env.RUN_TESTS_TIMINGS_FILE) platformPath = platformTimingsPath(process.platform);
      platformTimingsMemo = platformPath ? loadTestTimings(platformPath) : null;
    }
    return platformTimingsMemo;
  };
  let weigherMemo = null;
  const fileWeightOf = () => {
    if (weigherMemo === null) {
      weigherMemo = makeFileWeigher(loadedTimings(), process.platform, loadedPlatformTimings());
    }
    return weigherMemo;
  };
  let measuredMemo = null;
  const fileMeasuredOf = () => {
    if (measuredMemo === null) {
      measuredMemo = makeMeasuredPredicate(loadedTimings(), loadedPlatformTimings());
    }
    return measuredMemo;
  };

  const usingShard = parsed.shard !== null;
  let emptyBeforeShard = false;
  // The full pre-partition input, kept for the cross-job fingerprint below.
  // It must be the list every shard job sees, not this job's slice.
  let shardInput = null;
  if (usingShard) {
    emptyBeforeShard = selectedNames.length === 0;
    shardInput = [...selectedNames].sort();
    // #4070: RUN_TESTS_SHARD_RESERVE gives one shard a virtual head start in
    // LPT weight units (same units fileWeightOf() already produces — no ms
    // conversion needed) BEFORE any file is placed, so the packer routes
    // fewer files to a shard that test.yml already knows carries a fixed
    // extra cost outside this script's model (no workflow sets it since
    // #8081). Every shard job of a run must build the IDENTICAL
    // initialWeights array — the partition is recomputed independently in
    // each shard's own process, so a value that differed between them would
    // silently desync which files land where (the same hazard the `sig`
    // cross-job fingerprint below already guards for the file list itself).
    // Malformed/absent/out-of-range input degrades to no reserve — advisory,
    // never gating, matching every other knob this script reads from the
    // environment.
    let initialWeights;
    const reserve = parseShardReserve(process.env.RUN_TESTS_SHARD_RESERVE);
    if (reserve && reserve.index <= parsed.shard.total) {
      initialWeights = Array.from({ length: parsed.shard.total }, () => 0);
      initialWeights[reserve.index - 1] = reserve.weight;
    } else if (process.env.RUN_TESTS_SHARD_RESERVE) {
      console.error(
        `run-tests: RUN_TESTS_SHARD_RESERVE="${process.env.RUN_TESTS_SHARD_RESERVE}" is not a `
        + `valid "<index>:<weight>" reserve for --shard total ${parsed.shard.total} — ignoring `
        + '(no reserve applied)',
      );
    }
    selectedNames = selectShard(shardInput, parsed.shard, fileWeightOf(), initialWeights);
  }

  const selected = selectedNames.map(f => join(testDir, f));


  if (selected.length === 0) {
    // A legitimately-empty shard: --shard was given, the pre-shard selection
    // had files, but this shard index drew zero (total > file count). Exit 0.
    const legitimatelyEmptyShard = usingShard && !emptyBeforeShard;
    if (usingExplicitFiles || legitimatelyEmptyShard) {
      // Empty file list from --files/--files-from (e.g. CI passes an empty
      // .ci-selected-tests.txt on docs-only/inert PRs) OR a legitimately-empty
      // shard: both are expected. Exit 0 silently rather than taking the
      // "discovery broken" hard-error path below. An EMPTY suite that was
      // empty BEFORE sharding falls through to the hard error so a broken
      // --suite filter is still caught even with --shard present.
      console.error(`run-tests: no tests in suite "${suite || 'all'}"`);
      return 0;
    }
    // Empty suite/default run: this means discovery or the suite filter is broken.
    // Allow GSD_ALLOW_EMPTY_SUITE=1 as an escape hatch (downgrades to a warning).
    if (process.env.GSD_ALLOW_EMPTY_SUITE === '1') {
      console.error(`run-tests: WARNING: 0 test files selected for suite "${suite || 'all'}" — discovery or suite filter may be broken (GSD_ALLOW_EMPTY_SUITE=1 suppressed the error)`);
      return 0;
    }
    console.error(`run-tests: ERROR: 0 test files selected for suite "${suite || 'all'}" — discovery or suite filter is broken`);
    throw new ExitError(1);
  }

  // Build the gitignored bin/lib artifact if absent, before any test requires it.
  ensureBuiltArtifacts();

  // Build the gitignored hooks/dist artifact once, before any concurrent install
  // test spawns install.js and reads it — closes the first-build empty-dir race
  // that intermittently failed the scoped CI lane (see ensureBuiltHooks above).
  ensureBuiltHooks();

  // Hermeticity: in-process tests resolve `.planning` via planningDir(cwd), which
  // honours GSD_PROJECT/GSD_WORKSTREAM. A developer shell inside a GSD workstream
  // exports GSD_WORKSTREAM, which would redirect fixture STATE.md reads away from
  // each <tmp>/.planning and silently diverge from the clean CI/Docker env. Strip
  // them so the local runner matches CI; tests that need them set them explicitly.
  delete process.env.GSD_PROJECT;
  delete process.env.GSD_WORKSTREAM;
  delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;

  // #4020: bound the run's temp footprint BEFORE any sandbox below mkdtemps, so
  // every child allocation (fixtures, GSD_HOME, events) lands inside one root
  // that is swept between chunks and removed on exit. Announced on stderr so an
  // operator (and tests/run-tests-temp-root.test.cjs) can observe it.
  const runTempRoot = setupRunTempRoot();
  console.error(`run-tests: tmp-root=${runTempRoot}`);
  // OWNERSHIP-GATED (#4020 review): only the process that CREATED the root
  // removes it — a nested run-tests spawn (the harness regression test) reuses
  // the outer run's root and must leave it standing mid-suite.
  if (createdRunTempRoot) {
    process.on('exit', () => {
      try {
        rmSync(runTempRoot, { recursive: true, force: true });
      } catch {
        /* best-effort; a wedged child dir must not block exit reporting */
      }
    });
  }

  // #4020: the temp sweep must never remove a directory holding a file a LATER
  // chunk still runs — a harness may stage synthetic test files under the run
  // root (tests/run-tests-harness.test.cjs's 30-file chunking fixture). Protect
  // every ancestor of every selected file that lies INSIDE the run root.
  const sweepProtectSet = computeSweepProtectSet(selected, runTempRoot);

  // Sandbox the overlay home so the loader's global scan ($GSD_HOME/.gsd/capabilities)
  // cannot read a developer's real installed capabilities during tests (ADR-1244 D2).
  // IDEMPOTENT: a nested run-tests spawn (e.g. tests/run-tests-harness.test.cjs)
  // inherits this sandbox via env — it must REUSE it, never mkdtemp a fresh dir per
  // invocation (that churned ~20+ temp dirs per harness run and amplified Docker load).
  {
    const { mkdtempSync } = require('fs');
    const { join: _join, basename: _basename } = require('path');
    const { tmpdir } = require('os');
    const _gh = process.env.GSD_HOME;
    if (!_gh || !_basename(_gh).startsWith('gsd-test-home-')) {
      process.env.GSD_HOME = mkdtempSync(_join(tmpdir(), 'gsd-test-home-'));
    }
  }

  // Log selected files to stderr for CI / harness-test visibility.
  // node:test default reporter doesn't echo filenames, so this gives
  // operators a single stable line they can grep.
  console.error(
    `run-tests: suite="${suite || 'all'}" files=${selected.length}: ${selected
      .map(f => f.split(/[\\/]/).pop())
      .join(' ')}`,
  );

  // Shard diagnostics (#2472). File COUNT stopped being a balance signal the
  // moment the partition started weighing by cost — two shards can now hold
  // very different counts by design — so the count line above can no longer be
  // eyeballed to spot a bad split. Worse, each shard job computes its partition
  // independently on its own runner: if the inputs differ between jobs (the
  // file list, or this table), two jobs can place the same file in different
  // shards, or in none, and every job still looks internally consistent. That
  // failure is silent — a test simply never runs and CI stays green.
  //
  // `sig` is the defense: a cheap fingerprint of the exact inputs the partition
  // consumed. Every shard job of a given run must print the SAME sig; a
  // mismatch across jobs is proof the runners disagreed about the input and
  // therefore about the partition. `weighed` reports how many of this shard's
  // files matched a real measurement — a table that silently failed to parse
  // shows weighed=0 instead of being indistinguishable from a healthy load.
  if (usingShard) {
    const weigher = fileWeightOf();
    const table = loadTestTimings(process.env.RUN_TESTS_TIMINGS_FILE || DEFAULT_TIMINGS_PATH);
    const mine = selectedNames.map(f => f.split(/[\\/]/).pop());
    const weighed = table
      ? mine.filter(n => Object.hasOwn(table.timings, n)).length
      : 0;
    const myWeight = mine.reduce((sum, n) => sum + weigher(n), 0);
    // Fingerprint the FULL pre-partition input — the file list and the weight
    // each file was assigned — NOT this shard's slice. Every shard job of one
    // run must print an identical sig; a mismatch is proof the runners
    // disagreed about the input, which is the only way the union of shards can
    // silently drop or duplicate a file. Order-independent sum of per-file
    // (name, weight) hashes: stable across platforms, cheap for ~600 files.
    let sig = 0;
    for (const n of shardInput.map(f => f.split(/[\\/]/).pop())) {
      let h = 2166136261;
      for (let i = 0; i < n.length; i += 1) {
        h = Math.imul(h ^ n.charCodeAt(i), 16777619);
      }
      sig = (sig + (h >>> 0) + Math.round(weigher(n) * 1000)) % 0xffffffff;
    }
    console.error(
      `run-tests: shard=${parsed.shard.index}/${parsed.shard.total} `
      + `files=${mine.length}/${shardInput.length} weighed=${weighed} `
      + `weight=${myWeight.toFixed(2)} table=${table ? 'loaded' : 'absent'} `
      + `sig=${sig.toString(16)}`,
    );
    // #5071: its own line, so the one above keeps its established format —
    // how much of this shard the platform-measured table priced.
    const platformTable = loadedPlatformTimings();
    if (platformTable) {
      const platformWeighed = mine.filter(n => Object.hasOwn(platformTable.timings, n)).length;
      console.error(
        `run-tests: platform-timings=${process.platform} weighed=${platformWeighed}/${mine.length}`,
      );
    }
  }

  // Default concurrency: 4 on Linux/macOS, 2 on Windows.
  //
  // Windows has significantly higher per-subprocess overhead than Linux/macOS:
  //   - Windows Defender scans each spawned process on first execution, adding
  //     latency proportional to the number of concurrent spawns.
  //   - NTFS has higher file-system latency under concurrent access compared to
  //     ext4/APFS, which amplifies contention when multiple test chunks run in
  //     parallel and all read/write the same fixture directories.
  // Reducing to 2 halves the peak concurrent subprocess count on Windows and
  // keeps per-chunk wall-clock time well within the 20m CI job cap.
  //
  // Operator override via TEST_CONCURRENCY env var for local debugging.
  const defaultConcurrency = process.platform === 'win32' ? 2 : 4;
  const concurrency = process.env.TEST_CONCURRENCY
    ? `--test-concurrency=${process.env.TEST_CONCURRENCY}`
    : `--test-concurrency=${defaultConcurrency}`;

  // Windows `CreateProcess` caps the full command line at 32,767 chars
  // (lpCommandLine). With 500+ test paths the spawn fails instantly with no
  // test output. Linux/macOS allow ~2 MB (ARG_MAX) so unchunked spawns are
  // fine there. Split into chunks sized for the tightest target so behavior
  // is identical across platforms. (#3597)
  // Operator override (also used by tests to force chunking with short paths).
  const MAX_CMDLINE_CHARS = positiveNumberEnv(
    process.env.RUN_TESTS_MAX_CMDLINE_CHARS,
    28000, // headroom below the 32,767 Windows ceiling
  );
  // A full-lane shard (~171 files) fit in ONE chunk at the old cap of 180, so the
  // entire shard's wall-clock ran against a single per-chunk timeout. On the slow
  // Windows runner the install-heavy files in a shard (e.g. install-minimal-hooks
  // .test.cjs alone runs ~250 cases doing dozens of real installs) push that single
  // chunk past the 600s per-chunk backstop — killed mid-run while still making slow
  // progress (verified: no leaked handle / hang; --test-force-exit exits leaks
  // cleanly, so the timeout was pure slowness, NOT the leak the kill message guesses).
  // The per-chunk timeout is sized for a "healthy chunk (~4-5 min)"; keep chunks at
  // roughly a third of a shard so each gets its own fresh 600s budget and a fresh
  // node process (also relieving per-process memory pressure from 170+ files at once).
  // Lowered from 90 to 60 after #1575 — macOS Node 22 shard 2/3 chunk 2 (~80 files
  // including state.test.cjs, perf-*, worktree-cleanup) exceeded 600s with 90.
  //
  // 2026-12-31 (#8081): from 60 to 37. The cap is a number of weight units, and
  // one unit is the mean of the Linux table. The new table has a mean of 10,243ms
  // (6,433ms before), so 60 units cost 615s, over the backstop when a runner is
  // slow. 37 units cost 379s, and 398s with a mean 5% higher, so the cap holds
  // CHUNK_WORKING_BUDGET_MS through a small rise of the mean.
  // tests/run-tests-harness.test.cjs holds the cap to the committed table.
  //
  // 2026-09-14: on `next` @ca8d9d4459 a Windows conformance chunk (shard 2/3,
  // chunk 4/6, 29 files) was KILLED at 600018ms against the 600000ms backstop.
  // The same shard/chunk position on PR #4726 (green, larger pool) measured
  // 525548ms for 29 files — 87.6% of the then-current cap of 40, passing by
  // only 74s. Worst packed-chunk rate: 525548/29 = 18122 ms/file. At that
  // rate the old cap of 40 arithmetically permits 40 * 18122 = 724880ms —
  // 121% of the 600000ms backstop, i.e. the cap allowed a chunk that could
  // not fit its own timeout even before accounting for run-to-run variance.
  // Target CHUNK_WORKING_BUDGET_MS (400000ms, ~67% of the backstop, leaving
  // ~200s headroom — roughly 4x the >=14% run-to-run variance observed
  // between the killed and passing runs of this same chunk position;
  // CHUNK_WORKING_BUDGET_MS is defined once, above partitionIsolatedFiles,
  // and shared with the isolation threshold so both derivations target the
  // same "healthy chunk" budget). 400000 / 18122 = 22.07 -> 22.
  //
  // 2026-12-25: the re-measured win32 table priced one weight unit at 18395ms,
  // dearer than the rate above: 22 units cost 404688ms, over the working budget,
  // and 21 cost 386293ms -> 21.
  //
  // 2026-12-31 (#7877): the Linux table has a higher mean, so one weight unit
  // costs 19203ms on win32: 21 units cost 403271ms, over the working budget,
  // and 20 cost 384068ms -> 20.
  //
  // 2026-12-31 (#8081): with the new Linux table one weight unit costs 18259ms
  // on win32, so 20 units cost 365188ms. The cap stays 20.
  //
  // This cap is a WEIGHT floor here, not a count floor — an earlier version
  // of this comment claimed the opposite, misreading a single PACKED chunk's
  // own weight as the whole pool's total weight. Per-shard packable-file-count
  // and total-pool-weight figures are deliberately NOT pinned here: they drift
  // with the timings table and the conformance-tier file set on every commit,
  // and no test asserts them (only the cap-derivation arithmetic above, and
  // the 600000ms-backstop test cited below, are pinned). Do not restate a
  // specific pool snapshot in this comment; if you need current figures,
  // measure them against the live timings table rather than trusting a
  // comment.
  //
  // Strongest evidence the cap is load-bearing even against a fully measured
  // table: summing per-file durations UNDERSHOOTS real chunk wall-clock. The
  // chunk killed above at 600018ms sums to far less than that by any
  // per-file method — a model-to-reality gap from per-chunk overhead
  // (process spawn, serialization, contention) that no per-file table
  // captures. The cap therefore cannot be justified by summed per-file time
  // alone; only the direction of the gap (summed-per-file < real wall-clock)
  // is robust across measurement methods, not a specific magnitude.
  //
  // A future change raising this value must redo the arithmetic above; see
  // tests/run-tests-harness.test.cjs ("the win32 per-chunk cap must not
  // permit a chunk that exceeds the 600s backstop") which enforces it.
  const DEFAULT_MAX_FILES_PER_CHUNK = defaultMaxFilesPerChunk(process.platform);
  const MAX_FILES_PER_CHUNK = positiveNumberEnv(
    process.env.RUN_TESTS_MAX_FILES_PER_CHUNK,
    DEFAULT_MAX_FILES_PER_CHUNK,
  );
  // See packChunks' isMeasured/maxUnmeasuredPerChunk comment (above its
  // definition) and defaultMaxUnmeasuredPerChunk (above) for the incident and
  // rationale. RUN_TESTS_MAX_UNMEASURED_PER_CHUNK overrides for operators/tests,
  // same pattern as every other *_PER_CHUNK knob in this file.
  //
  // Gated on loadedTimings() itself (not just deferring to isMeasured's
  // per-file answer): makeMeasuredPredicate(null) — a completely missing or
  // corrupt table — returns `false` for EVERY file, which is a different fact
  // than "a loaded table exists but doesn't cover this file." The cap exists
  // to bound uncertainty among files a mostly-reliable table failed to cover,
  // not to re-litigate the no-table case, which has its own long-standing
  // contract (makeFileWeigher's `if (!timings) return () => 1`): uniform
  // weight 1, pure count-based packing, unaffected by this cap. Caught live
  // (red conformance test (windows-latest, 24, shard 1/3), PR #4950): with no
  // table loaded, every one of 7 files in
  // "chunks by file count even when argv length is below the ceiling" was
  // "unmeasured", and the win32 cap of 2 split them into 4 chunks instead of
  // the 3 that test — and the uniform-weight-1 contract — require.
  const MAX_UNMEASURED_PER_CHUNK = loadedTimings()
    ? positiveNumberEnv(
        process.env.RUN_TESTS_MAX_UNMEASURED_PER_CHUNK,
        defaultMaxUnmeasuredPerChunk(process.platform),
      )
    : Infinity;
  // #2088 established that file COUNT is a poor proxy for a chunk's wall-clock:
  // install-heavy files (real installs) cost ~10x a unit file, and when several
  // land in the SAME chunk it blows the 600s backstop while unit-only chunks
  // finish in seconds. #2088 approximated cost from the filename — basename
  // matching /^(?:install|codex-)/ scored 12, everything else 1.
  //
  // #2456: that approximation is miscalibrated in BOTH directions, so chunks were
  // still balanced by file count rather than by cost. Measured durations show
  // installer-migration-authoring.test.cjs scoring 12 while running ~0.1s, and the
  // two heaviest files in the whole suite scoring 1 — run-tests-harness.test.cjs
  // (never matched the prefix) and release-tarball-smoke.install.test.cjs (the
  // regex is anchored to the START of the basename, so a mid-name "install" never
  // matches). Both landed in the same chunk, leaving the slowest chunk ~3.9x the
  // lightest and sitting near the timeout.
  //
  // Weight each file by its MEASURED duration instead. `MAX_FILES_PER_CHUNK`
  // remains the per-chunk weight budget and keeps its scale — weights are
  // normalized so an average-cost file weighs 1 — so an all-uniform suite chunks
  // exactly as it did before. Timings are ADVISORY, never gated: an unknown file
  // falls back to the mean weight of 1 and a missing table falls back to
  // uniform weight 1, so staleness degrades chunk BALANCE gracefully instead of
  // failing CI. Regenerate via `node scripts/gen-test-timings.cjs <events.jsonl>`.
  // The cost table is loaded lazily above and memoized; both the shard
  // partition and this packer consume the same weigher (#2472).

  // node:test does not exit until the event loop drains. A unit test that leaks
  // an open handle (un-terminated Worker, un-killed child_process, ref'd timer)
  // makes a chunk's `node --test` child hang ~150s on Windows AFTER its last test
  // prints; two such stalls push the windows full lane past its 20m cap and the
  // job is CANCELLED with no failed step — a false-negative gate (#1051, recurrence
  // of #869). --test-force-exit (available since Node 22; engines.node now
  // requires >=24.0.0, so it is always available here — the nodeMajor check
  // below is kept as a floor-independent CLI-flag-availability guard, not a
  // statement of this repo's supported version) exits the runner once all
  // tests finish regardless of lingering handles. The leaking tests are also
  // fixed at the source; this is the defensive backstop.
  // RUN_TESTS_NO_FORCE_EXIT=1 disables it (used by the harness regression test to
  // observe the pre-fix hang).
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const forceExit = nodeMajor >= 22 && !process.env.RUN_TESTS_NO_FORCE_EXIT;

  // #3889: a second, machine-readable reporter runs ALONGSIDE the normal
  // human one so a chunk timeout can name the file that was in flight (see
  // scripts/lib/ndjson-reporter.cjs for the full contract writeup, its
  // Node-docs citation, and — load-bearing — why it writes via
  // `fs.appendFileSync` to a path passed through GSD_RUN_TESTS_EVENTS_FILE
  // instead of yielding strings for Node to pipe through
  // `--test-reporter-destination`: that destination is backed by an
  // `fs.WriteStream`, which BUFFERS, and the per-chunk timeout can end the
  // child with a hard kill (TerminateProcess on Windows, the SIGKILL
  // escalation on POSIX) — uncatchable, zero chance to flush — so a yield-based reporter can
  // lose every event still sitting in the stream's buffer, which is exactly
  // the case this feature exists to diagnose (confirmed live: chunk killed at
  // 2006ms produced a timer-based "killed after 2006ms" line — which lives in
  // this parent process — but zero usable in-flight-file events from the
  // reporter, which lives in the child and never flushed). Passing
  // --test-reporter at all replaces node's implicit default reporter
  // entirely, so the human reporter must also be named explicitly,
  // reproducing node's own default selection (spec on a TTY, tap otherwise)
  // so visible stdout output is unchanged.
  //
  // Node's documented multi-reporter contract requires EVERY --test-reporter
  // to be paired with its own --test-reporter-destination, even though the
  // ndjson reporter yields nothing and ignores its own destination — so the
  // pairing still needs a sink argument. Pointed at the OS null device (a
  // FIXED-length constant, unlike the old per-chunk events path) rather than
  // a real file: it stays empty by design, since the durable write path is
  // now the env var below, not this destination.
  //
  // One tmp dir for the whole run (not per-chunk) to avoid mkdtemp churn;
  // each chunk gets its own events file inside it so a diagnostic read never
  // races with, or is polluted by, another chunk's events. Deleted on the
  // success path; kept only long enough to read back on a timeout.
  const eventsDir = mkdtempSync(join(tmpdir(), 'gsd-run-tests-events-'));

  // #5120 (ADR-4629 guard roster: no raw STATE.md write outside the seam): every
  // chunk, and every subprocess its tests spawn that inherits NODE_OPTIONS, loads
  // the raw STATE.md write check and appends to one ledger for the run, read after
  // the last chunk. Created empty here so a missing ledger means the check broke,
  // never that nothing was written (#5170). The ledger path rides inside a per-run
  // preload shim rather than only in the environment: tests/helpers/isolated-env.cjs,
  // the mandated child-env helper, strips every GSD_* variable but keeps NODE_OPTIONS.
  // The shim is prepended, so a run-tests a test spawns names its own ledger before
  // the outer run's shim does and keeps its children's writes out of the outer ledger.
  const stateWriteLedgerPath = join(eventsDir, 'state-writes.ndjson');
  writeFileSync(stateWriteLedgerPath, '');
  const stateWritePreloadPath = join(eventsDir, 'raw-state-write-preload.cjs');
  // The shim's source is the guard's own (preloadShimSource): it sets the preload marker
  // the install sentinel records, so only a process that came through this shim counts
  // against the chunk count below (a direct require of the guard does not).
  writeFileSync(stateWritePreloadPath, preloadShimSource(stateWriteLedgerPath));
  const stateWriteNodeOptions = nodeOptionsWithRequire(process.env.NODE_OPTIONS, stateWritePreloadPath);

  // #5071: when set, each chunk's per-file `test:summary` durations are
  // appended here (CI uploads the file per Windows shard; gen-test-timings
  // --platform turns it into the platform table). Removed from this process's
  // environment BEFORE any chunk is spawned: chunks inherit process.env, and a
  // test that itself spawns run-tests.cjs (the harness tests do, with
  // synthetic fixtures) would otherwise append those fixtures' durations to
  // the real export.
  const timingExportPath = process.env.RUN_TESTS_TIMING_EVENTS_FILE || null;
  delete process.env.RUN_TESTS_TIMING_EVENTS_FILE;
  let timingExportWarned = false;
  // #3889: Node documents `--test-reporter`'s value as "a string similar to
  // those used in import() statements" (https://nodejs.org/api/test.html#--test-reporter),
  // NOT a bare filesystem path — a bare absolute path is not a portable
  // import specifier (notably on Windows, where `C:\...` is not valid
  // import()able syntax). Converting through pathToFileURL is the fix that
  // hardens reporter resolution against a possible root cause of #3889: the
  // events file never being created at all because the reporter module
  // itself never loaded in the child. This makes the resulting string
  // LONGER than the bare path, which is why reporterOverhead/FIXED_OVERHEAD
  // below are derived from the final reporterArgs strings, not a literal
  // constant — they must reflect whatever this line actually produces.
  const reporterModulePath = pathToFileURL(join(__dirname, 'lib', 'ndjson-reporter.cjs')).href;
  const humanReporter = process.stdout.isTTY ? 'spec' : 'tap';
  // Chunk index zero-padded to a fixed width so the events path's length is
  // stable across chunks (kept for readability/debuggability; it no longer
  // feeds FIXED_OVERHEAD since the path now travels via env, not argv). 3
  // digits covers up to 999 chunks — this suite chunks into the tens, never
  // close to that ceiling.
  const eventsPathFor = (i) => join(eventsDir, `chunk-${String(i).padStart(3, '0')}.ndjson`);
  // Fixed argv for every chunk: the events path moved to the environment
  // (GSD_RUN_TESTS_EVENTS_FILE, set per-chunk below in runChunk's `env`),
  // which does NOT count toward the Windows 32,767-char argv ceiling — only
  // this fixed sink destination does.
  //
  // The ndjson reporter yields nothing and ignores its own destination — the
  // durable write path is GSD_RUN_TESTS_EVENTS_FILE above — but Node still
  // opens this destination as a real fs.WriteStream and fsyncs it on close,
  // so it MUST be a regular file. os.devNull (a character device on every
  // platform) fails that fsync with EINVAL, crashing every chunk, not just
  // the timeout path (confirmed live: 43/43 chunk failures, "EINVAL: invalid
  // argument, fsync" on WriteStream close). Do not re-point this at devNull —
  // it is the ONE destination flavor this feature cannot use. Pre-created
  // once, alongside eventsDir, so it stays empty and its path length is
  // identical across every chunk (see FIXED_OVERHEAD below).
  const reporterSinkPath = join(eventsDir, 'reporter-sink.txt');
  writeFileSync(reporterSinkPath, '');
  const reporterArgs = [
    `--test-reporter=${humanReporter}`,
    '--test-reporter-destination=stdout',
    `--test-reporter=${reporterModulePath}`,
    `--test-reporter-destination=${reporterSinkPath}`,
  ];
  const reporterOverhead = reporterArgs.reduce((sum, a) => sum + a.length + 1, 0);

  // #4031: the registration-ledger preload (see analyzeChunkAccounting). Its
  // per-chunk output path travels via env (GSD_RUN_TESTS_LEDGER_FILE), like the
  // events path, so only this fixed `--require <path>` counts toward argv.
  const ledgerPreloadPath = join(__dirname, 'lib', 'registration-ledger-preload.cjs');
  const ledgerArgs = ['--require', ledgerPreloadPath];
  const ledgerOverhead = ledgerArgs.reduce((sum, a) => sum + a.length + 1, 0);
  const ledgerPathFor = (i) => join(eventsDir, `chunk-${String(i).padStart(3, '0')}.ledger.ndjson`);
  // #7174: per-chunk directory of in-flight spawn markers (see process-seam.cjs).
  const inflightDirFor = (i) => join(eventsDir, `chunk-${String(i).padStart(3, '0')}.inflight`);

  const FIXED_OVERHEAD = process.execPath.length + '--test'.length + concurrency.length + (forceExit ? '--test-force-exit'.length + 1 : 0) + reporterOverhead + ledgerOverhead + 8;

  // Convert the ms-denominated isolation bar into the packer's weight units
  // by dividing by the live table's own mean duration — see the comment
  // above partitionIsolatedFiles/CHUNK_WORKING_BUDGET_MS for the derivation.
  // No measured table (loadedTimings() === null) makes fileMeasuredOf()
  // return false for every file, which already disables isolation entirely;
  // the fallback of 1 here just keeps thresholdWeight finite/positive so
  // partitionIsolatedFiles' own guard does not throw on that degraded path.
  const timingsForIsolation = loadedTimings();
  const isolationThresholdWeight = timingsForIsolation
    ? (ISOLATION_BUDGET_FRACTION * CHUNK_WORKING_BUDGET_MS) / timingsForIsolation.mean
    : 1;
  const { isolated: isolatedFiles, packable: packableFiles } = partitionIsolatedFiles(selected, {
    weightOf: fileWeightOf(),
    isMeasured: fileMeasuredOf(),
    thresholdWeight: isolationThresholdWeight,
  });
  const chunks = [
    ...isolatedFiles.map((f) => [f]),
    ...packChunks(packableFiles, {
      weightOf: fileWeightOf(),
      maxWeight: MAX_FILES_PER_CHUNK,
      maxChars: MAX_CMDLINE_CHARS,
      fixedOverhead: FIXED_OVERHEAD,
      isMeasured: fileMeasuredOf(),
      maxUnmeasuredPerChunk: MAX_UNMEASURED_PER_CHUNK,
    }),
  ];

  // A chunk that still hangs (a leak the backstop somehow misses, or a wedged
  // subprocess) must fail loudly rather than silently burn the job's wall-clock
  // budget. Default 10 min per chunk. Operator/test override via
  // RUN_TESTS_CHUNK_TIMEOUT_MS.
  //
  // Correction: this used to be justified as "below the 20m job cap" — that is
  // stale. The full Ubuntu lane now has seven shards with `timeout-minutes: 32`
  // in .github/workflows/test.yml (#8081), and that budget is asserted by
  // tests/ci-test-job-timeout-budget.test.cjs. Consequence: the 600s
  // per-chunk cap below is now the BINDING constraint, not the job cap.
  // Evidence (measured 2026-08-28): windows shards ran 19m+ while every macos
  // shard had already finished — nowhere near 45m — yet chunk 1/5 was killed
  // at 600s on two separate runs (b351c83e0, c3e667df3), presenting as
  // "# fail 0" with exit 1. Do not reason about a modern chunk kill using the
  // old 20m silent-cancel model; they are different failure modes with
  // different evidence.
  const chunkTimeoutMs = positiveNumberEnv(process.env.RUN_TESTS_CHUNK_TIMEOUT_MS, 600000);
  // #4936: once the timeout fires, how long to wait for the child's exit to be
  // observed before the runner stops waiting (see runChunk).
  const chunkKillGraceMs = positiveNumberEnv(
    process.env.RUN_TESTS_CHUNK_KILL_GRACE_MS,
    DEFAULT_CHUNK_KILL_GRACE_MS,
  );

  // #2665: snapshot GSD's install footprint in every LIVE runtime config dir
  // before a single test runs. The suite must not write there; the check after
  // the chunk loop is what makes a violation loud instead of silent. See
  // scripts/live-config-guard.cjs for why the scope is narrow (it is deliberately
  // NOT under scripts/lib/, which the installer copies to users wholesale).
  const liveConfigGuardEnabled = process.env.GSD_SKIP_LIVE_CONFIG_GUARD !== '1';
  let liveConfigRoots = [];
  let liveConfigExtras = [];
  let liveConfigBefore = null;
  if (liveConfigGuardEnabled) {
    liveConfigRoots = resolveLiveConfigRoots();
    // #2665 round 3: $GSD_HOME/.gsd, and one native config.toml per non-registry
    // config-home descriptor (Kimi CLI's and, since #2755, Kimi Code's), are live
    // write surfaces that are not runtime config ROOTS, so they are invisible to the
    // line above. Watched independently — and note the OR: the extras alone are
    // reason enough to snapshot, so an unbuilt tree that yields zero roots no
    // longer silently disables the whole guard.
    liveConfigExtras = resolveExtraWatchTargets();
    if (liveConfigRoots.length > 0 || liveConfigExtras.length > 0) {
      liveConfigBefore = snapshotLiveConfig(liveConfigRoots, liveConfigExtras);
    }
  }

  // #4635: delete every other config-location variable and sandbox HOME/USERPROFILE (see
  // setupRunHermeticEnv). Runs after the live-config snapshot above, which needs the REAL roots.
  {
    const testHelpers = require('../tests/helpers.cjs');
    setupRunHermeticEnv({
      env: process.env,
      root: runTempRoot,
      keys: testHelpers.CONFIG_LOCATION_ENV_KEYS,
    });
  }

  let firstFailureExit = 0;
  // #5120: chunks that were actually spawned, compared with the raw STATE.md write
  // check's install sentinels after the loop (every spawned chunk is a node process
  // that loads the shim; a chunk skipped after a timeout abort is not counted).
  let chunksRun = 0;
  // #5120: the test files of those chunks.
  const stateWriteTestFilesRun = [];
  for (let i = 0; i < chunks.length; i++) {
    if (chunks.length > 1) {
      console.error(`run-tests: chunk ${i + 1}/${chunks.length} — ${chunks[i].length} files`);
    }
    const chunkEventsPath = eventsPathFor(i);
    const chunkLedgerPath = ledgerPathFor(i);
    const chunkInflightDir = inflightDirFor(i);
    const chunkStartedAt = process.hrtime.bigint();
    // #4936: the timeout diagnostic is printed from runChunk's own timer the
    // moment the bound is exceeded — not from the result, which only arrives
    // once the child's exit is observed (or the kill grace runs out). On the
    // Windows run that motivated this, that observation never came, and the
    // pre-#4936 catch arm that held this report was never reached.
    const reportChunkTimeout = () => {
      const elapsedMs = Number(process.hrtime.bigint() - chunkStartedAt) / 1e6;
      console.error(
        `run-tests: chunk ${i + 1}/${chunks.length} was killed after ${elapsedMs.toFixed(0)}ms`,
      );
      // #7174: spawns the seam started that never exited name the hang by evidence.
      const killedInflightText = formatInflightMarkers(
        `${i + 1}/${chunks.length}`,
        readInflightMarkers(chunkInflightDir),
      );
      // #3889: name the file(s) in flight when the kill fired, using the
      // ndjson companion reporter's destination file (stdio:'inherit' means
      // this parent never saw the child's own stdout, so it cannot know
      // otherwise). Falls back to "no file identified" rather than
      // throwing when the reporter file is missing/empty/truncated.
      const {
        files: inFlightFiles,
        staleMs,
        sawInitMarker,
        anyDequeued,
        readError,
      } = analyzeChunkEvents(chunkEventsPath);
      const inFlightMsg = inFlightFiles.length > 0
        ? `In flight when killed (test:dequeue with no matching pass/fail): ` +
          `${inFlightFiles.map((f) => basename(f)).join(', ')} — last reporter event was ` +
          `${staleMs !== null ? `${staleMs}ms` : 'an unknown time'} before this diagnostic ` +
          `(small = output kept flowing until the kill = slow; large = it stopped early = hang).`
        : anyDequeued
          ? `No file was in flight when killed — every file the runner dequeued in this ` +
            `chunk already terminated (test:pass/test:fail seen for each), so the CHILD ` +
            `PROCESS itself hung after its last test finished (last reporter event was ` +
            `${staleMs !== null ? `${staleMs}ms` : 'an unknown time'} before this ` +
            `diagnostic); suspect a leaked handle outside any single test, or an ` +
            `after-tests hook.`
          : readError
            ? `THE EVENTS FILE DOES NOT EXIST for this chunk — not even the reporter's own ` +
              `\`reporter:init\` marker, which is the reporter module's first action before ` +
              `it reads a single test event. Two possible causes, NOT distinguished by this ` +
              `diagnostic: the ndjson reporter module never loaded in the child at all ` +
              `(--test-reporter resolution failure), or the child was killed before the ` +
              `reporter function was ever invoked (process/spawn startup stall). This ` +
              `diagnostic could not identify an in-flight file.`
            : sawInitMarker
              ? `THE REPORTER LOADED BUT THE RUNNER NEVER DEQUEUED A SINGLE FILE — the events ` +
                `file contains only the reporter's own \`reporter:init\` marker (and possibly ` +
                `\`test:enqueue\` events with no matching \`test:dequeue\`), so the reporter ` +
                `module was invoked and ran, but node's test runner never began executing any ` +
                `file in this chunk before the kill. This is a genuinely surprising state — ` +
                `\`test:dequeue\` fires the instant the runner starts a file, independent of ` +
                `whether anything inside it ever completes. Two possible causes, NOT ` +
                `distinguished by this diagnostic: node --test itself stalled before ` +
                `dispatching any test file, or process/spawn startup stalled. This diagnostic ` +
                `could not identify an in-flight file.`
              : `No reporter events were recorded before the kill — the companion reporter's ` +
                `events file exists but is empty/unparseable (no \`reporter:init\` marker and ` +
                `no test events), so even the reporter's first appendFileSync may not have ` +
                `completed. This diagnostic could not identify an in-flight file.`;

      const table = loadTestTimings(process.env.RUN_TESTS_TIMINGS_FILE || DEFAULT_TIMINGS_PATH);
      const ranked = rankChunkFilesByWeight(chunks[i], fileWeightOf(), table, loadedPlatformTimings()).join('\n');

      console.error(
        `run-tests: chunk ${i + 1}/${chunks.length} exceeded the per-chunk timeout ` +
          `of ${chunkTimeoutMs}ms and was killed. Two possible causes: (1) a test leaks ` +
          `an open handle (un-terminated Worker, un-killed child process, or ref'd timer) ` +
          `so node --test never exits — but --test-force-exit already guards that, so if it ` +
          `is enabled suspect (2) the chunk is legitimately too slow for the budget (too ` +
          `many/too-heavy files packed together).\n${inFlightMsg}\n` +
          `Files in this chunk, heaviest-first by measured weight ` +
          `(table last regenerated 2026-08-07; real Windows cost runs ~2.2x the recorded ` +
          `figure, so treat every number as a floor):\n${ranked}`,
      );
      if (killedInflightText) console.error(killedInflightText);
    };
    const chunkEnv = {
      ...process.env,
      GSD_RUN_TESTS_EVENTS_FILE: chunkEventsPath,
      GSD_RUN_TESTS_LEDGER_FILE: chunkLedgerPath,
      // #7174: process-seam writes one marker per spawn here while it runs.
      GSD_SEAM_INFLIGHT_DIR: chunkInflightDir,
      // #5473: lets tests/helpers/process-seam.cjs append a record for any
      // slow or killed spawn to the same jsonl artifact CI already uploads.
      // Absent when no export file is configured, so local runs write nothing.
      ...(timingExportPath ? { GSD_SEAM_SPAWN_LOG_FILE: resolve(timingExportPath) } : {}),
      [STATE_WRITE_LEDGER_ENV]: stateWriteLedgerPath,
      NODE_OPTIONS: stateWriteNodeOptions,
    };
    // A run nested inside another run's test attributes its own writes.
    delete chunkEnv[STATE_WRITE_TEST_FILE_ENV];
    const result = await runChunk(
      process.execPath,
      [
        '--test',
        ...(forceExit ? ['--test-force-exit'] : []),
        concurrency,
        ...reporterArgs,
        ...ledgerArgs,
        ...chunks[i],
      ],
      {
        env: chunkEnv,
        timeoutMs: chunkTimeoutMs,
        graceMs: chunkKillGraceMs,
        onTimeout: reportChunkTimeout,
      },
    );
    const elapsedMs = Number(process.hrtime.bigint() - chunkStartedAt) / 1e6;
    chunksRun++;
    stateWriteTestFilesRun.push(...chunks[i]);
    // #5071: on every outcome — a failed or killed chunk's COMPLETED files
    // are still genuine measurements — and before the success path below
    // deletes the events file.
    if (timingExportPath) {
      const { error: exportError } = appendTimingExport(chunkEventsPath, timingExportPath);
      if (exportError && !timingExportWarned) {
        timingExportWarned = true;
        console.error(
          'run-tests: WARNING: could not append per-file durations to RUN_TESTS_TIMING_EVENTS_FILE='
            + `"${timingExportPath}" (${exportError.code || exportError.message}); the timing `
            + 'export is advisory, so the run continues.',
        );
      }
    }
    // #4031: a chunk that exited 0 must also ACCOUNT for every test its files
    // registered. Run before the success path below, which deletes the events
    // file this reads; a shortfall turns the chunk into an ordinary failure
    // (non-timeout, so the remaining chunks still run and every failure is
    // visible in one pass).
    let accountingFailed = false;
    if (!result.timedOut && result.code === 0 && !result.signal && !result.error) {
      const accounting = analyzeChunkAccounting(chunkEventsPath, chunkLedgerPath);
      if (accounting.ledgerCountedNothing) {
        accountingFailed = true;
        console.error(formatAccountingCountDead(i + 1, chunks.length, accounting));
      } else if (accounting.shortfalls.length > 0) {
        accountingFailed = true;
        console.error(formatAccountingFailure(i + 1, chunks.length, accounting));
      } else if (!accounting.available) {
        // Unreadable evidence is a FAILURE, not a warning (#5170): accounting that cannot be read
        // cannot show that nothing was lost.
        accountingFailed = true;
        console.error(formatAccountingUnavailable(i + 1, chunks.length, accounting));
      }
    }
    if (!accountingFailed && !result.timedOut && result.code === 0 && !result.signal && !result.error) {
      console.error(
        `run-tests: chunk ${i + 1}/${chunks.length} completed in ${elapsedMs.toFixed(0)}ms`,
      );
      // Success path only (#3889): the events file has served its purpose —
      // delete it now rather than let it accumulate across a multi-chunk run.
      try {
        unlinkSync(chunkEventsPath);
      } catch {
        // Best-effort; a missing/already-gone file is not an error here.
      }
      try {
        rmSync(chunkInflightDir, { recursive: true, force: true });
      } catch {
        // Best-effort (#7174); the final eventsDir sweep removes any remainder.
      }
      // #4020: bound peak temp usage to ONE chunk, not the whole run — sweep
      // the leaked fixture trees the chunk's tests left behind, then fail fast
      // if residue persists (a fixture nothing cleans, wedged open), before the
      // temp filesystem fills. OWNER-ONLY: a nested run-tests spawn (the harness
      // regression test) REUSES the outer run's root and runs while the outer
      // chunk's OTHER test files are live — its sweep would delete their
      // fixtures mid-run (macOS CI: template.test.cjs's plan file vanished and
      // its classifier silently fell back to 'standard'). Only the process that
      // created the root manages its lifecycle; the inheritor leaves sweeping to
      // the owner. PROTECTED (for the owner): ancestors of the runner's own
      // selected files — a harness may stage synthetic test files under the temp
      // root and later chunks still need them (tests/run-tests-harness.test.cjs
      // #3597).
      if (createdRunTempRoot) {
        const swept = sweepRunTempRoot(runTempRoot, sweepProtectSet);
        if (swept > 0) {
          console.error(`run-tests: temp sweep after chunk ${i + 1}/${chunks.length} — removed ${swept} leaked entr${swept === 1 ? 'y' : 'ies'}`);
        }
        assertTempRootBounded(runTempRoot);
      }
      continue;
    }
    if (!result.timedOut) {
      console.error(
        `run-tests: chunk ${i + 1}/${chunks.length} failed after ${elapsedMs.toFixed(0)}ms`,
      );
      // #3889: a chunk that did not finish on its own (killed from outside, or
      // the child never ran) still names the file(s) in flight.
      if (result.signal || result.error) {
        const { files: inFlightFiles } = analyzeChunkEvents(chunkEventsPath);
        if (inFlightFiles.length > 0) {
          console.error(
            `run-tests: chunk ${i + 1}/${chunks.length}: in flight when the chunk ended ` +
              `(test:dequeue with no matching pass/fail): ${inFlightFiles.map((f) => basename(f)).join(', ')}`,
          );
        }
      }
      // #7174: a timed-out chunk already printed this from reportChunkTimeout.
      const inflightText = formatInflightMarkers(
        `${i + 1}/${chunks.length}`,
        readInflightMarkers(chunkInflightDir),
      );
      if (inflightText) console.error(inflightText);
    } else if (!result.exitObserved) {
      // #4936: the kill was sent but the child's exit was never reported back
      // within the grace window — the state that used to hold the runner
      // silently until the CI job's own timeout. The diagnostic above has
      // already named the in-flight files; say what the runner is doing now.
      console.error(
        `run-tests: chunk ${i + 1}/${chunks.length} did not confirm its exit within ` +
          `${chunkKillGraceMs}ms of the kill — no longer waiting for it (processes from ` +
          `this chunk may still be running).`,
      );
    }
    const code = result.code || 1;
    if (firstFailureExit === 0) firstFailureExit = code;
    if (result.timedOut) {
      // A timeout has already burned a large share of the job's budget
      // (chunkTimeoutMs defaults to 600000ms, i.e. half the 20m CI job
      // cap), so — unlike an ordinary test failure — letting the loop
      // fall through to the remaining chunks risks the CI runner
      // cancelling the whole job before they finish. That cancellation
      // replaces the loud, specific diagnostic printed above with an
      // opaque "The operation was canceled." buried at the very end of
      // the log, thousands of lines past the real cause (observed live on
      // CI run 29749380190: chunk 1/5 timed out, the loop pressed on
      // through chunks 2-4, and the job was cancelled mid-chunk-5 — the
      // timeout message was ~38,000 log lines from the end and
      // `gh run view --log-failed` returned nothing). Abort the remaining
      // chunks instead so the operator actually sees this message.
      const skipped = chunks.length - (i + 1);
      if (skipped > 0) {
        console.error(
          `run-tests: aborting — skipping the remaining ${skipped} chunk${skipped === 1 ? '' : 's'} ` +
            `after the chunk ${i + 1}/${chunks.length} timeout rather than risk the CI runner ` +
            `cancelling the job (and burying this diagnostic) before they finish.`,
        );
      }
      break;
    }
    // A non-timeout failure is cheap in wall-clock terms (the child exits
    // promptly on its own), so — unlike the timeout case above — run every
    // remaining chunk anyway: the operator sees all failures in one pass,
    // and the first non-zero exit is reported at the end.
  }
  // #5120: read before eventsDir is removed.
  const stateWriteReport = formatStateWriteReport(readStateWriteLedger(stateWriteLedgerPath), {
    chunksRun,
    testFilesRun: stateWriteTestFilesRun,
    shimPath: stateWritePreloadPath,
    nodeOptions: stateWriteNodeOptions,
  });
  for (const line of stateWriteReport.lines) console.error(line);
  if (stateWriteReport.failed && firstFailureExit === 0) firstFailureExit = 1;

  // #3889: sweep any events file the per-chunk success path didn't already
  // delete (a timeout diagnostic read one but left it on disk; an aborted
  // run may leave more that were never opened). All diagnostics that needed
  // these files have already been printed above, so this is unconditional —
  // best-effort, since a failure to remove a tmp dir must never mask the
  // real chunk-loop exit code.
  try {
    rmSync(eventsDir, { recursive: true, force: true });
  } catch {
    // Non-fatal: an orphaned OS tmp dir is a cosmetic leak, not a test result.
  }
  // #2665: post-suite hermeticity check. Runs even when tests failed — a leaked
  // global install is worth reporting alongside the failure that hid it, and
  // suppressing it on red would hide it exactly when the suite is least trusted.
  if (liveConfigBefore) {
    const violations = diffLiveConfig(
      liveConfigBefore,
      snapshotLiveConfig(liveConfigRoots, liveConfigExtras),
    );
    if (violations.length > 0) {
      console.error(formatViolations(violations));
      // Reports by default; fails only under opt-in strict mode. See the
      // SEVERITY note in scripts/live-config-guard.cjs for why.
      if (process.env.GSD_STRICT_LIVE_CONFIG_GUARD === '1' && firstFailureExit === 0) {
        firstFailureExit = 1;
      }
    }
  }

  if (firstFailureExit !== 0) return firstFailureExit;
}

/**
 * #7174: read the in-flight spawn markers tests/helpers/process-seam.cjs writes
 * into `dir` (one JSON file per spawn that has started and not yet exited).
 * Sorted by startedAt then file name. A missing dir yields []; an unreadable or
 * unparseable file is skipped. Never throws: this observes a run.
 */
function readInflightMarkers(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const marker = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (marker && typeof marker === 'object' && marker.type === 'seam:inflight') found.push({ name, marker });
    } catch {
      // Unreadable or half-written: skip.
    }
  }
  const startedOf = (m) => (typeof m.startedAt === 'string' ? m.startedAt : '');
  found.sort((a, b) => {
    const sa = startedOf(a.marker);
    const sb = startedOf(b.marker);
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return found.map((f) => f.marker);
}

/** #7174: the operator-facing account of spawns still in flight; '' when none. */
function formatInflightMarkers(chunkLabel, markers) {
  if (!Array.isArray(markers) || markers.length === 0) return '';
  const lines = [
    `run-tests: chunk ${chunkLabel}: ${markers.length} spawn(s) still in flight (started, never exited):`,
  ];
  for (const m of markers) {
    const argv = Array.isArray(m.argv) ? m.argv.join(' ') : '';
    lines.push(
      `  ${m.command} ${argv} (${m.file}) — started ${m.startedAt}, cwd ${m.cwd}, test pid ${m.testPid}`,
    );
  }
  return lines.join('\n');
}

if (require.main === module) {
  runMain(main);
}

module.exports = {
  readInflightMarkers,
  formatInflightMarkers,
  suiteOf,
  ensureBuiltArtifacts,
  ensureBuiltHooks,
  parseShardArg,
  parseShardReserve,
  selectShard,
  positiveNumberEnv,
  defaultMaxFilesPerChunk,
  defaultMaxUnmeasuredPerChunk,
  loadTestTimings,
  platformTimingsPath,
  makeFileWeigher,
  extractFileSummaries,
  appendTimingExport,
  WINDOWS_UNMEASURED_COST_MULTIPLIER,
  makeMeasuredPredicate,
  packChunks,
  // 2026-09-07 (PR #4497): the codex-config.test.cjs chunk-isolation fix —
  // see the comment above their definitions. The heavy set is now DERIVED
  // per run from CHUNK_WORKING_BUDGET_MS/ISOLATION_BUDGET_FRACTION against
  // the live timings table's own mean, not a hand-maintained list or a
  // per-platform file-count cap.
  CHUNK_WORKING_BUDGET_MS,
  ISOLATION_BUDGET_FRACTION,
  partitionIsolatedFiles,
  analyzeChunkEvents,
  // #4031: per-file registered-vs-reported accounting, exported so the
  // shortfall and accounted arms are unit-testable on synthetic ledgers.
  analyzeChunkAccounting,
  formatAccountingFailure,
  formatAccountingUnavailable,
  formatAccountingCountDead,
  // #4936: the chunk watchdog, exported so its arms are unit-testable with
  // injected spawn/platform seams (a real wedged Windows child is not
  // reproducible on demand).
  runChunk,
  killChunkTree,
  DEFAULT_CHUNK_KILL_GRACE_MS,
  DEFAULT_TIMINGS_PATH,
  // Exported so callers (tests/ci-test-scope.test.cjs) can assert the
  // suite-token resolution contract in-process rather than through a timed
  // subprocess spawn. Pure selection logic only — no behavior change.
  parseArgs,
  selectExplicitFiles,
  selectFiles,
  walkTestFiles,
  // #4020: run-scoped temp root — see the block above their definitions.
  setupRunTempRoot,
  setupRunHermeticEnv,
  RUN_USER_HOME_PREFIX,
  RUN_TEMP_ROOT_PREFIX,
  RESERVED_TEMP_PREFIXES,
  sweepRunTempRoot,
  assertTempRootBounded,
  // #4220: extracted for in-process unit coverage of the ancestor-walk
  // termination logic (Windows drive-root hang fix) without a real
  // Windows/POSIX runner.
  computeSweepProtectSet,
};
