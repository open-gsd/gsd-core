// docs-guard-exempt: 'docs/README.md' and 'docs/tests/...' are synthetic changedPaths/fixture-path strings, never read as content.
'use strict';

/**
 * emitted-attribution.test.cjs — the differential attribution check (#2723/#2724,
 * ADR-2719 §1/§3/§4/§5/§6, epic #2719 Phases 3-4).
 *
 * This is the SOLE gate for emitted-artifact propagation (#2724, Phase 4 cutover).
 * `tests/golden-install-parity.test.cjs` — the committed path->hash fixtures it dual-ran
 * beside during Phase 3 — is deleted. The dual-run window it ran on real PRs (#2412,
 * #2566, #2728) surfaced two real defects (#2750, #2760), both now fixed and merged; no
 * disagreement between the two checks was ever observed once both landed correctly.
 *
 * The law: every emitted path whose hash moved between `next` HEAD and PR HEAD must be
 * attributable — through the Phase 2 table — to a path the PR actually changed.
 * Unattributable deltas fail with the paths NAMED. The only way through is a committed
 * acknowledgment, never a flag (a contributor facing a red gate sets a flag, which is
 * what UPDATE_GOLDEN=1 used to be, before #2724 removed it).
 *
 * Structure: the pure law is exercised against synthetic manifests, which is what makes
 * the four failing-first criteria practical to assert at all — and then the final test
 * runs that same law against the REAL tree: 19 actual installer spawns for the current
 * side, `resolveBaseline()` (env / cache / in-job build) for the baseline side, real
 * `git diff` for the changed paths, and the real `tests/emitted-drift-ack.json`.
 *
 * That last test is load-bearing. Without it this file would be interface-only — every
 * assertion true of hand-built inputs and none of the repo — which is the
 * promised-but-not-built failure this epic keeps finding in its own predecessors.
 * Verified by injecting an uncommitted edit to a shipped workflow: emitted output moves
 * but the path never appears in `git diff origin/next...HEAD`, and the check names all
 * 18 affected emitted paths.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fc = require('fast-check');

const { cleanup, createTempDir } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { BUILD_SCRIPT, buildParityManifest, buildInstallTree, PKG_VERSION } = require('./helpers/install-shared.cjs');
const {
  resolveChangedPaths,
  resolveBase,
  isReleaseMergePr,
  RELEASE_MERGE_NEXT_CANDIDATES,
  readAckTrailers,
  resolveAttributionBase,
  resolveAttributionInputs,
  baseRefCandidates,
  buildBaselineAtRef,
  currentManifests,
  selectFamilies,
  currentSizes,
  baselineFamilyNamesAtRef,
  MANIFEST_FAMILIES,
  MINIMUM_MANIFEST_FAMILIES,
  REGISTRY_SIGNAL_PATHS,
  FAMILY_REASON,
  touchesRuntimeRegistry,
  reconcileFamilies,
  safeDirArgs,
  measuredPackageVersion,
  WORKTREE_TIMEOUT_MS,
  BUILD_LIB_TIMEOUT_MS,
  EMITTED_RUNTIME_BUILD_TIMEOUT_MS,
  CHUNK_TIMEOUT_CEILING_MS,
} = require('./helpers/emitted-runtime.cjs');
const { runNode, runGit, assertSeamExit, OUTCOME } = require('./helpers/process-seam.cjs');

const { EXPECTED_MANIFEST_COUNT, loadManifests } = require('./helpers/emitted-provenance.cjs');
// ADR-3942 §6: scripts/lint-emitted-drift-ack.cjs (the legacy JSON-ack-file pre-merge
// lint + guard-no-ack-on-next + the fragment-sweep machinery it backed) is deleted —
// there is no committed ack file/fragment left for it to lint, sweep, or guard. Every
// test that required it below is gone with it.
const {
  NEW_FILE_CAP,
  REMEDIATION,
  sourceSatisfiedBy,
  diffEmitted,
  buildReport,
  formatReport,
  ACK_TRAILER_HASH,
  ACK_TRAILER_GROWTH,
  INVISIBLE,
  normalizeAckReason,
  parseAckTrailers,
  renderAckTrailer,
} = require('./helpers/emitted-diff.cjs');

const {
  BASELINE_ENV,
  BASELINE_VERSION,
  resolveBaseline,
} = require('./helpers/emitted-baseline.cjs');

/**
 * git plumbing via a scratch index against this repo's REAL object
 * database (never a throwaway fixture) -- run through this file's own
 * hand-rolled git-spawn helper (never the shared
 * tests/helpers/git-fixture.cjs). Shares the REAL_REPO_GIT_TIMEOUT_MS class
 * with tests/no-pending-3212-markers.test.cjs's `git ls-files` call --
 * promoted to tests/helpers/timeouts.cjs rather than kept file-local once a
 * second file was found sharing the exact same value and shape.
 */
const { REAL_REPO_GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { ExitError } = require('../scripts/lib/cli-exit.cjs');
const genBaseline = require('../scripts/gen-emitted-baseline.cjs');

/**
 * git fixture CONSTRUCTION (init/config/add/commit) against a genuinely
 * fresh temp repo, via this file's own hand-rolled git-spawn helper --
 * correction from an earlier pass that conflated this with
 * REAL_REPO_GIT_TIMEOUT_MS's real-repo-tree class; a Standards-axis review
 * caught that this site's `repo` is a throwaway mkdtemp fixture
 * (createTempDir + git init), not the real repo tree. Distinct from the
 * SHARED tests/helpers/git-fixture.cjs's own GIT_FIXTURE_TIMEOUT_MS
 * (60000ms, a six-spawn construction sequence): this site rolls its own,
 * lighter five-spawn sequence at a genuinely different pre-existing bound,
 * so reusing that shared constant would silently double this site's
 * budget. No fresh bench data justifies a different number, so the
 * pre-existing 30000ms literal is preserved exactly under this name.
 */
const FRESH_FIXTURE_GIT_TIMEOUT_MS = 30_000;

/**
 * node:test's own per-test timeout option (NOT a subprocess spawn bound) --
 * bounds the whole test body for this file's two heaviest tests: a real
 * worktree checkout, `npm run build:lib`, a full multi-runtime install
 * pass, and real git resolution. A completely different mechanism from
 * every spawnSync/execFileSync timeout in this file or in
 * tests/helpers/timeouts.cjs. No fresh bench data justifies a different
 * number, so the pre-existing 480000ms literal is preserved exactly.
 */
const HEAVY_REAL_TREE_TEST_TIMEOUT_MS = 480_000;

/**
 * Runs the exact same script (scripts/build-hooks.js) as the shared BUILD_TIMEOUT_MS
 * class norm in tests/helpers/timeouts.cjs (30000ms) but at 4x that norm's bound. This site
 * sits inside "differential attribution over the real tree", the single
 * heaviest test in the suite, where elevated system load plausibly
 * justifies the wider margin -- not equalized to the lighter shared norm
 * without bench data. Coincides numerically with INSTALL_TIMEOUT_MS (a
 * full installer run, an unrelated operation) -- kept separate. No fresh
 * bench data justifies a different number, so the pre-existing 120000ms
 * literal is preserved exactly.
 */
const BUILD_HOOKS_UNDER_LOAD_TIMEOUT_MS = 120_000;

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

/** This checkout's own root — used to build a synthetic commit in-place (see
 *  `buildBaselineAtRef resolves a baseline via the in-job build...` below). */
const REPO_ROOT = path.join(__dirname, '..');

/** A real emitted key + its real source, so rows assert the shape production uses. */
const WORKFLOW_KEY = 'gsd-core/workflows/plan-phase.md';
const WORKFLOW_SRC = 'gsd-core/workflows/plan-phase.md';
const SKILL_KEY = 'skills/gsd-add-tests/SKILL.md';
const SKILL_SRC = 'commands/gsd/add-tests.md';

const mf = (obj) => ({ claude: obj });

/**
 * Build an `ackHash`/`ackGrowth` Map from the old `{ path: { reason } | reason }` shape
 * most fixtures below were already written in (#3942 changed `diffEmitted`'s ack
 * parameters from a parsed JSON document to a pre-parsed `Map<string, {reason}>` per
 * space — see `tests/helpers/emitted-diff.cjs::diffEmitted`'s doc comment).
 */
const mapOf = (paths) => new Map(
  Object.entries(paths).map(([k, v]) => [k, typeof v === 'string' ? { reason: v } : v]),
);

// ─── Attribution: the conservation law ───────────────────────────────────────

test('unchanged hashes are not reported', () => {
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'aaa' }),
    changedPaths: [],
  });
  assert.equal(r.moved, 0);
  assert.equal(r.attributed.length, 0);
  assert.equal(r.unattributable.length, 0);
  assert.ok(r.ok);
});

test('a moved hash whose source changed is attributed', () => {
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    changedPaths: [WORKFLOW_SRC],
  });
  assert.equal(r.moved, 1);
  assert.equal(r.unattributable.length, 0);
  assert.equal(r.attributed.length, 1);
  assert.equal(r.attributed[0].via, WORKFLOW_SRC);
  assert.ok(r.ok);
});

test('a trailing-slash source entry matches by prefix, segment-aware', () => {
  // Kimi's root agent aggregates all of agents/ — a Phase 2 prefix source.
  assert.equal(sourceSatisfiedBy('agents/', new Set(['agents/gsd-planner.md'])), 'agents/gsd-planner.md');
  // Hostile: a bare startsWith would over-attribute here. It must NOT match.
  assert.equal(sourceSatisfiedBy('agents/', new Set(['agentsfoo/x.md'])), null);
  // Exact entries compare exactly.
  assert.equal(sourceSatisfiedBy('a/b.md', new Set(['a/b.md'])), 'a/b.md');
  assert.equal(sourceSatisfiedBy('a/b.md', new Set(['a/b.md.bak'])), null);

  const r = diffEmitted({
    baseline: { kimi: { 'agents/gsd.yaml': 'aaa' } },
    current: { kimi: { 'agents/gsd.yaml': 'bbb' } },
    changedPaths: ['agents/gsd-planner.md'],
  });
  assert.equal(r.unattributable.length, 0, 'prefix source should attribute');
  assert.equal(r.attributed[0].via, 'agents/gsd-planner.md');
});

test('a moved hash nothing explains is unattributable and named', () => {
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    changedPaths: ['README.md'],
  });
  assert.equal(r.unattributable.length, 1);
  const u = r.unattributable[0];
  assert.equal(u.rel, WORKFLOW_KEY);
  assert.equal(u.runtime, 'claude');
  assert.equal(u.ruleId, 'gsd-core-verbatim');
  assert.deepEqual(u.expectedSources, [WORKFLOW_SRC]);
  assert.ok(!r.ok);

  // ADR-2719 §1 sells the design on this message — it is a deliverable.
  const msg = formatReport(r);
  assert.match(msg, /changed that nothing in this diff explains/);
  assert.ok(msg.includes(WORKFLOW_KEY));
  assert.ok(msg.includes(WORKFLOW_SRC), 'the message must say what WOULD have explained it');
});

test('synthesized paths are exempt from attribution', () => {
  const r = diffEmitted({
    baseline: mf({ 'gsd-core/VERSION': 'aaa' }),
    current: mf({ 'gsd-core/VERSION': 'bbb' }),
    changedPaths: [],
  });
  assert.equal(r.unattributable.length, 0, 'install-time state can never be unexplained');
  assert.equal(r.attributed[0].via, '<synthesized: exempt>');
  assert.ok(r.ok);
});

test('code-derived paths attribute to their emitting source file', () => {
  // Phase 2 deliberately refused to mark these exempt; this is why.
  const r = diffEmitted({
    baseline: { cline: { '.clinerules/gsd.md': 'aaa' } },
    current: { cline: { '.clinerules/gsd.md': 'bbb' } },
    changedPaths: ['src/runtime-hooks-surface.cts'],
  });
  assert.equal(r.unattributable.length, 0);
  assert.equal(r.attributed[0].via, 'src/runtime-hooks-surface.cts');

  const blind = diffEmitted({
    baseline: { cline: { '.clinerules/gsd.md': 'aaa' } },
    current: { cline: { '.clinerules/gsd.md': 'bbb' } },
    changedPaths: ['README.md'],
  });
  assert.equal(blind.unattributable.length, 1, 'had these been exempt, this ripple would be invisible forever');
});

test('an added emitted key is a ripple too', () => {
  const r = diffEmitted({
    baseline: mf({}),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    changedPaths: ['README.md'],
  });
  assert.equal(r.moved, 1);
  assert.equal(r.unattributable.length, 1);
  assert.equal(r.unattributable[0].change, 'added');
});

test('a removed emitted key is reported', () => {
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({}),
    changedPaths: [WORKFLOW_SRC],
  });
  assert.equal(r.removed.length, 1);
  assert.equal(r.removed[0].change, 'removed');
  assert.equal(r.unattributable.length, 0, 'the deletion is explained by the source change');
});

test('moved hashes with no changed paths are all unattributable', () => {
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa', [SKILL_KEY]: 'ccc' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb', [SKILL_KEY]: 'ddd' }),
    changedPaths: [],
  });
  assert.equal(r.unattributable.length, 2, 'emitted output moving with zero source changes is a real finding');
  assert.ok(!r.ok);
});

test('a failed git diff is an error, not an empty change set', () => {
  // Treating a git failure as "nothing changed" would make everything unattributable —
  // a failure storm that reads exactly like a real finding.
  const r = diffEmitted({ baseline: mf({}), current: mf({}), changedPaths: null });
  assert.ok(!r.ok);
  assert.match(r.errors.join('\n'), /changedPaths must be an array/);
});

// ─── Transform attribution (#2757 defect 1) ──────────────────────────────────
//
// A `kind: 'derived'` rule's bytes can legitimately move for a second reason the
// `sources`-only design cannot express: the TRANSFORM code that generates the
// derived artifact changed, not the source it derives from. Replays the #2566
// shape verbatim: 16 emitted `agents/*.toml` moved, the diff touches
// `src/runtime-artifact-conversion.cts` and zero `agents/*.md`.

test('a derived path explained only by a transform change is attributed (#2566 shape)', () => {
  const moved = {};
  const base = {};
  const agentNames = [
    'gsd-planner', 'gsd-executor', 'gsd-verifier', 'gsd-code-reviewer',
    'gsd-security-auditor', 'gsd-nyquist-auditor', 'gsd-doc-writer', 'gsd-roadmapper',
    'gsd-phase-researcher', 'gsd-pattern-mapper', 'gsd-plan-checker', 'gsd-debugger',
    'gsd-ui-checker', 'gsd-eval-planner', 'gsd-framework-selector', 'gsd-code-fixer',
  ];
  assert.equal(agentNames.length, 16, 'the #2566 reproduction is 16 emitted .toml files');
  for (const name of agentNames) {
    base[`agents/${name}.toml`] = `before-${name}`;
    moved[`agents/${name}.toml`] = `after-${name}`;
  }

  // Before the fix, `agents-toml-derived` has no `transforms` field: this must fail.
  const withoutTransformChange = diffEmitted({
    baseline: mf(base),
    current: mf(moved),
    // Deliberately NOT `src/runtime-artifact-conversion.cts` — proves the negative
    // (an unrelated source change does not accidentally attribute).
    changedPaths: ['README.md'],
  });
  assert.equal(withoutTransformChange.unattributable.length, 16);
  assert.ok(!withoutTransformChange.ok);

  // The actual #2566 shape: the diff touches the transform, not any agents/*.md.
  const withTransformChange = diffEmitted({
    baseline: mf(base),
    current: mf(moved),
    changedPaths: ['src/runtime-artifact-conversion.cts'],
  });
  assert.equal(
    withTransformChange.unattributable.length, 0,
    'a transform-only change must attribute every moved derived path',
  );
  assert.equal(withTransformChange.attributed.length, 16);
  for (const rec of withTransformChange.attributed) {
    assert.equal(rec.via, 'src/runtime-artifact-conversion.cts');
    assert.equal(rec.ruleId, 'agents-toml-derived');
  }
  assert.ok(withTransformChange.ok);
});

test('an identity-classified agent .md moved by a transform-only change is unattributable (#2757 defect 2, pre-fix shape)', () => {
  // Reproduces the maintainer's follow-up: codex's agents/*.md hash moves without any
  // agents/*.md in the diff. Whether this attributes now depends entirely on whether
  // `agents-verbatim` has been reclassified to `derived` with `transforms` declared —
  // this test asserts the REAL, current behavior of the shipped table, so it doubles
  // as the defect-2 regression once the fix lands (the id in the rule table has not
  // changed, only `kind`/`transforms`, so this same test proves both "was broken" and
  // "is fixed" depending on which commit runs it).
  const r = diffEmitted({
    baseline: { codex: { 'agents/gsd-nyquist-auditor.md': 'before' } },
    current: { codex: { 'agents/gsd-nyquist-auditor.md': 'after' } },
    changedPaths: ['src/runtime-artifact-conversion.cts'],
  });
  assert.equal(r.unattributable.length, 0, 'a declared transform must explain the moved identity-family path');
  assert.equal(r.attributed[0].ruleId, 'agents-verbatim');
  assert.equal(r.attributed[0].via, 'src/runtime-artifact-conversion.cts');
  assert.ok(r.ok);
});

test('a moved derived path with neither source nor transform in the diff still fails, named', () => {
  const r = diffEmitted({
    baseline: mf({ 'agents/gsd-planner.toml': 'before' }),
    current: mf({ 'agents/gsd-planner.toml': 'after' }),
    changedPaths: ['docs/README.md'],
  });
  assert.equal(r.unattributable.length, 1);
  assert.equal(r.unattributable[0].rel, 'agents/gsd-planner.toml');
  assert.deepEqual(r.unattributable[0].expectedSources, ['agents/gsd-planner.md']);
  assert.ok(
    r.unattributable[0].expectedTransforms.includes('src/runtime-artifact-conversion.cts'),
    'the message must be able to say what transform WOULD have explained it too',
  );
  const msg = formatReport(r);
  assert.ok(msg.includes('agents/gsd-planner.toml'));
  assert.ok(msg.includes('src/runtime-artifact-conversion.cts'), 'the transform hint must appear in the report');
});

test('an unrelated src file does not attribute a moved derived path (transforms list stays narrow)', () => {
  // The review's own risk: a transform list that is too broad silently excuses real
  // ripples. src/state-document.cts has nothing to do with agent conversion.
  const r = diffEmitted({
    baseline: mf({ 'agents/gsd-planner.toml': 'before' }),
    current: mf({ 'agents/gsd-planner.toml': 'after' }),
    changedPaths: ['src/state-document.cts'],
  });
  assert.equal(r.unattributable.length, 1, 'an unrelated src/*.cts file must NOT excuse the ripple');
  assert.ok(!r.ok);
});

test('bin/install.js alone does not attribute a moved agent artifact (deliberate exclusion)', () => {
  // bin/install.js implements the final splice (injectEffortFrontmatter,
  // generateCodexAgentToml) but is deliberately excluded from AGENT_TRANSFORM_SRCS —
  // at 13k+ lines spanning every installer concern, including it would be the blanket
  // escape hatch ADR-2719 warns against. This proves the exclusion holds in the
  // shipped table, not just in the design doc.
  const r = diffEmitted({
    baseline: mf({ 'agents/gsd-planner.toml': 'before' }),
    current: mf({ 'agents/gsd-planner.toml': 'after' }),
    changedPaths: ['bin/install.js'],
  });
  assert.equal(r.unattributable.length, 1, 'bin/install.js alone must not attribute — it is not a declared transform');
  assert.ok(!r.ok);
});

test('a moved path with a source match wins over an also-present transform match (deterministic via)', () => {
  const r = diffEmitted({
    baseline: mf({ 'agents/gsd-planner.toml': 'before' }),
    current: mf({ 'agents/gsd-planner.toml': 'after' }),
    changedPaths: ['agents/gsd-planner.md', 'src/runtime-artifact-conversion.cts'],
  });
  assert.equal(r.unattributable.length, 0);
  assert.equal(r.attributed[0].via, 'agents/gsd-planner.md', 'sources are checked before transforms');
});

test('a transform-explained converter ripple still needs no ack (transforms are a first-class attribution, not a workaround)', () => {
  // Contrast with 'a converter change fails without an ack and passes with one' above:
  // THAT test simulates a family with NO transforms declared, so it correctly still
  // requires an ack. agents-toml-derived DOES declare a transform, so the equivalent
  // ripple must attribute directly, with no ack needed at all.
  const moved = {};
  const base = {};
  for (let i = 0; i < 5; i++) {
    base[`agents/gsd-fixture-${i}.toml`] = `h${i}`;
    moved[`agents/gsd-fixture-${i}.toml`] = `x${i}`;
  }
  const r = diffEmitted({
    baseline: mf(base),
    current: mf(moved),
    changedPaths: ['src/runtime-artifact-conversion.cts'],
  });
  assert.equal(r.unattributable.length, 0);
  assert.equal(r.acked.length, 0, 'no ack was needed — the transform explains it directly');
  assert.ok(r.ok);
});

test('an unattributable-by-table path surfaces as an error', () => {
  const r = diffEmitted({
    baseline: mf({ 'totally/unknown/thing.md': 'aaa' }),
    current: mf({ 'totally/unknown/thing.md': 'bbb' }),
    changedPaths: [],
  });
  assert.ok(!r.ok);
  assert.match(r.errors.join('\n'), /no rule matches/);
  assert.equal(r.unattributable.length, 0, 'a table hole is an error, not a silent skip');
});

// ─── Acknowledgment file ─────────────────────────────────────────────────────

test('an acked ripple passes and is echoed', () => {
  const ackHash = mapOf({ [WORKFLOW_KEY]: { reason: 'converter change, #2723' } });
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    changedPaths: ['README.md'],
    ackHash,
  });
  assert.equal(r.unattributable.length, 0);
  assert.equal(r.acked.length, 1);
  assert.equal(r.acked[0].reason, 'converter change, #2723');
  assert.ok(r.ok);
});

test('a stale ack entry fails', () => {
  // An ack that outlives its ripple pre-clears the NEXT one on that path.
  const ackHash = mapOf({ [WORKFLOW_KEY]: { reason: 'old' } });
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'aaa' }),
    changedPaths: [],
    ackHash,
  });
  assert.deepEqual(r.staleAcks, [{ key: WORKFLOW_KEY, space: 'hash' }]);
  assert.ok(!r.ok);
  assert.match(formatReport(r), /stale acknowledgment/);
});

test('an ack Map entry is trusted verbatim — reason validation moved upstream to parseAckTrailers (#3942)', () => {
  // Pre-#3942, `diffEmitted` parsed a raw ack DOCUMENT itself (`parseAck`), so it owned
  // the "no non-empty reason" rejection this test used to assert. `ackHash`/`ackGrowth`
  // are now pre-parsed `Map<string,{reason}>`s (see `diffEmitted`'s doc comment), and
  // that validation moved to `parseAckTrailers`, whose own coverage
  // (`tests/emitted-ack-trailer.test.cjs`) is where an empty/missing reason is rejected.
  // `diffEmitted` itself now trusts a Map entry it is handed — including a technically
  // empty-string reason — rather than re-validating it, so this proves the boundary
  // moved rather than disappeared.
  for (const reason of ['', '   ']) {
    const r = diffEmitted({
      baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
      current: mf({ [WORKFLOW_KEY]: 'bbb' }),
      changedPaths: [],
      ackHash: mapOf({ [WORKFLOW_KEY]: { reason } }),
    });
    assert.equal(r.unattributable.length, 0, `reason=${JSON.stringify(reason)} must still excuse the ripple`);
    assert.equal(r.acked[0].reason, reason, 'the reason is carried through verbatim, unvalidated');
    assert.ok(r.ok);
  }
});

test('an absent ack means no acks', () => {
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    changedPaths: [WORKFLOW_SRC],
  });
  assert.equal(r.errors.length, 0);
  assert.ok(r.ok, 'the healthy steady state is no ack at all');
});

test('a live ack and a stale ack together: only the stale one is named', () => {
  const ackHash = mapOf({
    [WORKFLOW_KEY]: { reason: 'live ripple' },
    [SKILL_KEY]: { reason: 'stale' },
  });
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa', [SKILL_KEY]: 'ccc' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb', [SKILL_KEY]: 'ccc' }),
    changedPaths: [],
    ackHash,
  });
  assert.deepEqual(r.staleAcks, [{ key: SKILL_KEY, space: 'hash' }], 'the live one must not be named');
});

// ─── normalizeAckReason / INVISIBLE (#3942 anti-gaming prose normalization) ──
//
// Both are on the live path via `parseAckTrailers`'s own same-key dedup
// (tests/helpers/emitted-diff.cjs) but had ZERO test references repo-wide before this
// block — the old suite's coverage (origin/next:1069, :1084, :1307, :1322) called
// `ackProse`/`ACK_INVISIBLE` from `scripts/lint-emitted-drift-ack.cjs`, which ADR-3942
// §6 deletes outright (the legacy JSON-ack-file lint/guard/sweep script this repo no
// longer has any use for), so those tests are NOT restorable verbatim. This block is a
// from-scratch equivalent against the CURRENT, sole surface: `INVISIBLE` and
// `normalizeAckReason`, both exported directly from `tests/helpers/emitted-diff.cjs`.
// Each assertion is written so that removing any ONE codepoint from `INVISIBLE`'s
// definition fails a specific test, not just the aggregate.

describe('normalizeAckReason / INVISIBLE (#3942 anti-gaming prose normalization)', () => {
  // The exact six codepoints INVISIBLE strips (tests/helpers/emitted-diff.cjs): soft
  // hyphen, the zero-width family, word joiner, BOM. Individually named (not just
  // looped) so a single dropped codepoint fails its OWN assertion, not a shared one.
  const INVISIBLE_CODEPOINTS = {
    'U+00AD SOFT HYPHEN': 0x00AD,
    'U+200B ZERO WIDTH SPACE': 0x200B,
    'U+200C ZERO WIDTH NON-JOINER': 0x200C,
    'U+200D ZERO WIDTH JOINER': 0x200D,
    'U+2060 WORD JOINER': 0x2060,
    'U+FEFF ZERO WIDTH NO-BREAK SPACE (BOM)': 0xFEFF,
  };

  for (const [label, cp] of Object.entries(INVISIBLE_CODEPOINTS)) {
    test(`normalizeAckReason strips ${label}`, () => {
      const ch = String.fromCodePoint(cp);
      assert.equal(normalizeAckReason(`a${ch}b`), 'ab', `${label} must be stripped, not left in place`);
      assert.equal(
        normalizeAckReason(`same${ch} reason`), 'same reason',
        `${label} inserted mid-word must not survive into the normalized reason`,
      );
    });
  }

  test('INVISIBLE.test() agrees with normalizeAckReason for every one of the six codepoints (regex/function parity)', () => {
    for (const cp of Object.values(INVISIBLE_CODEPOINTS)) {
      const ch = String.fromCodePoint(cp);
      INVISIBLE.lastIndex = 0; // global-flagged regex — .test() is stateful, reset before use
      const matches = INVISIBLE.test(ch);
      INVISIBLE.lastIndex = 0;
      assert.equal(matches, true, `INVISIBLE regex must itself match U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    }
  });

  test('a codepoint OUTSIDE the six is left alone by normalizeAckReason (only these six are invisible, not "any non-ASCII")', () => {
    // U+00E9 (é) is a real, visible character with no whitespace/invisible meaning —
    // proves normalizeAckReason is not accidentally stripping a broader class than the
    // six named codepoints.
    assert.equal(normalizeAckReason('café reason'), 'café reason');
  });

  test('whitespace runs collapse to a single space', () => {
    assert.equal(normalizeAckReason('doubled  internal   space'), 'doubled internal space');
    assert.equal(normalizeAckReason('tab\ttab'), 'tab tab');
    assert.equal(normalizeAckReason('multi\n\n\nline'), 'multi line');
  });

  test('leading/trailing whitespace is trimmed', () => {
    assert.equal(normalizeAckReason('  leading and trailing space  '), 'leading and trailing space');
    assert.equal(normalizeAckReason('\t\ttabbed on both ends\t\t'), 'tabbed on both ends');
  });

  test('CRLF collapses the same as a single space, matching LF', () => {
    assert.equal(normalizeAckReason('crlf\r\nline'), 'crlf line');
    assert.equal(
      normalizeAckReason('same\r\nwords'), normalizeAckReason('same\nwords'),
      'CRLF and LF must normalize identically for the same underlying words',
    );
  });

  test('an invisible codepoint cannot fake a distinct reason once whitespace-collapsed and trimmed together', () => {
    const zwsp = String.fromCodePoint(0x200B);
    assert.equal(
      normalizeAckReason(`  same${zwsp}  reason  `),
      normalizeAckReason('same reason'),
      'stripping the invisible codepoint and collapsing the surrounding whitespace run must land on the identical string',
    );
  });

  test('property: normalizeAckReason never leaves an INVISIBLE-matched codepoint in its output, seeded (#3942)', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 60 }), (s) => {
        const out = normalizeAckReason(s);
        INVISIBLE.lastIndex = 0;
        assert.equal(INVISIBLE.test(out), false, 'no invisible codepoint may survive normalization');
        INVISIBLE.lastIndex = 0;
        assert.equal(out, out.trim(), 'output must already be trimmed (idempotent under trim)');
        assert.doesNotMatch(out, /\s{2,}/, 'no whitespace run of 2+ may survive collapsing');
      }),
      { seed: 3942, numRuns: 300 },
    );
  });

  test('property: normalizeAckReason is idempotent — normalizing twice equals normalizing once, seeded (#3942)', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 60 }), (s) => {
        const once = normalizeAckReason(s);
        const twice = normalizeAckReason(once);
        assert.equal(once, twice);
      }),
      { seed: 3942, numRuns: 300 },
    );
  });
});

// ADR-3942 removed the whole ack-persistence-lifecycle mechanism this section tested: §2
// makes spentness structural (a trailer scoped to merge-base..HEAD has no base-side copy
// to compare against, so nothing can ever be "spent"), which deletes diffEmitted's
// baseAck/spentAcks parameters and return field; §1/§6 delete the JSON-ack-file reader
// (parseAck, mergeAckSources) and the legacy pre-merge lint / guard-no-ack-on-next /
// fragment-sweep script this section's tests required (deleted entirely, per §6).
// Every test that lived here exercised one of those now-nonexistent mechanisms.

// ─── The acceptance criteria, failing-first ──────────────────────────────────

test('a ripple names the unexplained path and not the explained one', () => {
  // #2723 AC: "edit one source file, corrupt an unrelated emitted file, assert the
  // check names the unattributable paths."
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa', [SKILL_KEY]: 'ccc' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb', [SKILL_KEY]: 'ddd' }),
    changedPaths: [WORKFLOW_SRC], // only the workflow source was edited
  });
  assert.equal(r.unattributable.length, 1);
  assert.equal(r.unattributable[0].rel, SKILL_KEY, 'the unrelated emitted file is the finding');
  assert.equal(r.attributed.length, 1);
  assert.equal(r.attributed[0].rel, WORKFLOW_KEY, 'the explained one must NOT be reported');
  assert.ok(!r.ok);
});

test('an unregistered converter change fails without an ack and passes with one', () => {
  // #2723 AC: "simulate a legitimate converter change: assert it fails without an ack
  // entry and passes with one." Registered transforms are now first-class provenance
  // (covered above), so use a converter path the rule does not declare to retain this
  // guard for ADR-2264's "~5% git cannot review" rather than contradicting that model.
  const moved = {};
  const base = {};
  for (let i = 0; i < 25; i++) {
    base[`skills/gsd-cmd-${i}/SKILL.md`] = `h${i}`;
    moved[`skills/gsd-cmd-${i}/SKILL.md`] = `x${i}`;
  }
  const changedPaths = ['src/unregistered-runtime-converter.cts'];

  const without = diffEmitted({ baseline: mf(base), current: mf(moved), changedPaths });
  assert.equal(without.unattributable.length, 25);
  assert.ok(!without.ok, 'a converter change must not pass silently');

  const paths = {};
  for (const rel of Object.keys(moved)) paths[rel] = { reason: 'converter rewrite, ADR-2719' };
  const withAck = diffEmitted({
    baseline: mf(base), current: mf(moved), changedPaths,
    ackHash: mapOf(paths),
  });
  assert.equal(withAck.unattributable.length, 0);
  assert.equal(withAck.acked.length, 25);
  assert.ok(withAck.ok);
});

test('growth is reported with its exact byte delta and needs an ack', () => {
  // ADR-2719 must-have 6, added by an /adr-phase-coverage audit precisely because
  // scope item 5 promised it and no criterion asserted it.
  const sizeBaseline = { 'verify-work.md': 10000, 'plan-phase.md': 8000 };
  const sizeCurrent = { 'verify-work.md': 11247, 'plan-phase.md': 8000 };

  const without = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [], sizeBaseline, sizeCurrent,
  });
  assert.equal(without.grown.length, 1);
  assert.deepEqual(without.grown[0], {
    name: 'verify-work.md', from: 10000, to: 11247, delta: 1247, acked: false,
  });
  assert.ok(!without.ok, 'unacked growth must block');
  assert.match(formatReport(without), /verify-work\.md grew 1247 bytes/);

  const withAck = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [], sizeBaseline, sizeCurrent,
    ackGrowth: mapOf({ 'verify-work.md': { reason: 'new UAT section' } }),
  });
  assert.equal(withAck.grown[0].acked, true);
  assert.ok(withAck.ok);
});

test('an ack consumed by size growth alone is not reported as stale', () => {
  // Ordering regression: stale-ack detection must run AFTER the size pass. Computing it
  // between the hash pass and the size pass reports a legitimate growth ack as stale —
  // a false failure that would push contributors to delete the very ack that is working.
  const r = diffEmitted({
    baseline: mf({}),
    current: mf({}),
    changedPaths: [],
    sizeBaseline: { 'verify-work.md': 10000 },
    sizeCurrent: { 'verify-work.md': 11247 },
    ackGrowth: mapOf({ 'verify-work.md': { reason: 'new UAT section' } }),
  });
  assert.deepEqual(r.staleAcks, [], 'a growth-consumed ack is live, not stale');
  assert.equal(r.grown[0].acked, true);
  assert.ok(r.ok);
});

test('shrinkage is reported but needs no ack', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: { 'a.md': 9000 }, sizeCurrent: { 'a.md': 8000 },
  });
  assert.deepEqual(r.shrunk, [{ name: 'a.md', from: 9000, to: 8000, delta: 1000 }]);
  assert.ok(r.ok, 'shrinkage is not creep — gating it would punish what the ratchet wants');
});

// ─── The failure must name its own remedy (#2778, ADR-2719 §3) ───────────────
//
// A gate that states a requirement and withholds the means of satisfying it is not a
// gate, it is a maintainer round-trip. ADR-2719 §3 makes the acknowledgment a
// *conspicuous declaration a contributor makes deliberately* — which only works if the
// contributor can discover how to make it. Observed live on #2543: real growth from a
// legitimate feature change, a red lane, and no self-serve path out of it.
//
// These assert on `buildReport`'s typed IR, not on rendered prose — CONTRIBUTING.md
// ("Prohibited: Raw Text Matching on Test Outputs") requires a human formatter to expose
// a structured surface so a reworded sentence is never a failing test. Exactly two tests
// below touch the rendered string, and only to prove the renderer emits the IR at all.
//
// They also use the bare `buildReport(r)` / `formatReport(r)` form, because that is what
// the real-tree test at the bottom of this file calls: a row that only ever passed an
// explicit `sampleLimit` would prove a property no shipping caller exercises.

/** The growth-only shape: a size ratchet trip with NO unattributable hash movement. */
const growthOnly = (extra = {}) => diffEmitted({
  baseline: mf({}),
  current: mf({}),
  changedPaths: [],
  sizeBaseline: { 'explore.md': 11127 },
  sizeCurrent: { 'explore.md': 13230 },
  ...extra,
});

/** The one block of `kind`, or undefined. */
const blockOf = (report, kind) => report.blocks.find((b) => b.kind === kind);

test('a growth-only failure carries the byte delta, the key rule, and an ack entry', () => {
  // The pre-#2778 report stopped after the byte delta. The suite's only coverage of the
  // remediation reached it through the UNATTRIBUTABLE branch, so a growth-only regression
  // was invisible — which is why this fixture carries no hash movement at all.
  const r = growthOnly();
  assert.equal(r.unattributable.length, 0, 'this fixture must isolate the growth branch');
  assert.ok(!r.ok);

  const report = buildReport(r);
  const growth = blockOf(report, 'unacked-growth');
  assert.ok(growth, 'the growth branch must produce a block');
  assert.equal(growth.count, 1);
  assert.deepEqual(growth.items[0], {
    name: 'explore.md', from: 11127, to: 13230, delta: 2103, acked: false,
  });
  assert.equal(growth.keyRule, REMEDIATION.growthKeyRule, 'growth keys on the bare filename');

  assert.deepEqual(report.ackable, [
    { key: 'explore.md', reason: REMEDIATION.growthReason, space: 'growth' },
  ], 'the ack entry must be keyed on the file that actually grew, tagged with its trailer space');
});

test('the renderer emits the trailer instructions, the taught line, and the do-not-regenerate line', () => {
  // The one place rendered text is the object of the test: proving the IR above actually
  // reaches the contributor. Everything it asserts is an identity comparison against the
  // frozen surface, so rewording any sentence cannot fail this.
  const msg = formatReport(growthOnly());
  assert.ok(msg.includes('explore.md grew 2103 bytes (11127 -> 13230)'), 'the delta still leads');
  assert.ok(msg.includes(REMEDIATION.addTrailerGrowth), 'the message must teach the trailer, not a file');
  assert.ok(!msg.includes(REMEDIATION.addTrailerHash), 'a growth-only report must not teach the hash trailer');
  assert.ok(msg.includes(REMEDIATION.growthKeyRule), 'it must state the bare-filename key rule');
  assert.ok(msg.includes(REMEDIATION.doNotRegenerate), 'it must say not to regenerate');
  assert.ok(
    msg.includes(renderAckTrailer(ACK_TRAILER_GROWTH, 'explore.md', REMEDIATION.growthReason)),
    'the printed trailer line must be the one the IR describes',
  );
});

test('the trailer the report teaches round-trips through parseAckTrailers (#3942)', () => {
  // The divergence killer. A report that teaches a grammar the parser rejects is worse
  // than no report: the contributor follows it, is rejected anyway, and now distrusts the
  // gate. This pins the taught line to the accepted grammar in one assertion — mirrors the
  // pre-#3942 "the document the report teaches is accepted by parseAck" test, updated for
  // the trailer grammar.
  const taughtLine = renderAckTrailer(ACK_TRAILER_GROWTH, 'explore.md', 'a real reason');
  const rawValue = taughtLine.slice(ACK_TRAILER_GROWTH.length + 2); // strip "<name>: "
  const { growth, errors } = parseAckTrailers({ growth: [rawValue] });
  assert.deepEqual(errors, [], 'the taught line must parse with zero errors');
  assert.equal(growth.get('explore.md').reason, 'a real reason');

  // And it must actually clear the gate it is offered to clear.
  const r = growthOnly({ ackGrowth: growth });
  assert.equal(r.grown[0].acked, true);
  assert.deepEqual(r.staleAcks, []);
  assert.ok(r.ok, 'following the printed instructions must turn the lane green');
});

test('REMEDIATION.ackTrailerExample itself round-trips through parseAckTrailers', () => {
  // A second, independent round-trip: the EXAMPLE printed for documentation/self-serve
  // discovery (not the per-report taught line above) must parse too — this is exactly
  // the "docs teaching the feature can arm it" hazard 40-design.md calls out, so the
  // example must be built from real data, never an angle-bracket placeholder.
  const rawValue = REMEDIATION.ackTrailerExample.slice(ACK_TRAILER_HASH.length + 2);
  const { hash, errors } = parseAckTrailers({ hash: [rawValue] });
  assert.deepEqual(errors, []);
  assert.equal(hash.get('skills/gsd-add-tests/SKILL.md').reason, 'converter rewrite, ADR-2719');
});

test('the remediation surface is frozen and teaches the trailer, not the legacy fragment file', () => {
  // #3942: the remedy is a commit TRAILER, never a fragment file under the legacy
  // fragment directory — asserting on the legacy file/directory paths here would pin
  // the exact mechanism this design replaces.
  assert.ok(Object.isFrozen(REMEDIATION), 'the exported surface must not be mutable');
  assert.equal(REMEDIATION.ackFile, undefined, 'there is no fragment file to name any more');
  assert.equal(REMEDIATION.ackDir, undefined, 'there is no fragment directory to name any more');
  assert.equal(REMEDIATION.createIfAbsent, undefined, '"create a file" is no longer the remedy');
  assert.equal(REMEDIATION.spentAckNote, undefined, '"spent" has no trailer-world remedy to teach');
  assert.ok(REMEDIATION.addTrailerHash.includes(ACK_TRAILER_HASH));
  assert.ok(!REMEDIATION.addTrailerHash.includes(ACK_TRAILER_GROWTH), 'the hash remedy must not name the growth trailer');
  assert.ok(REMEDIATION.addTrailerGrowth.includes(ACK_TRAILER_GROWTH));
  assert.ok(!REMEDIATION.addTrailerGrowth.includes(ACK_TRAILER_HASH), 'the growth remedy must not name the hash trailer');
});

test('a ripple and a growth in one report each get their OWN trailer line', () => {
  // The combination nobody writes down, and the most likely real shape: a feature PR that
  // both grows a workflow AND ripples an emitted path.
  //
  // #3942: there is no longer one shared document to paste over — a hash-space entry and
  // a growth-space entry are two DIFFERENT trailer names, so they cannot collide the way
  // two entries in one JSON object's `paths` key never could either; this test now proves
  // each renders under its OWN trailer name, not merely that both are present.
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    changedPaths: ['README.md'],
    sizeBaseline: { 'explore.md': 11127 },
    sizeCurrent: { 'explore.md': 13230 },
  });
  const report = buildReport(r);
  assert.equal(blockOf(report, 'unattributable').keyRule, REMEDIATION.rippleKeyRule);
  assert.equal(blockOf(report, 'unacked-growth').keyRule, REMEDIATION.growthKeyRule);

  // Both key spaces, tagged, in list order.
  assert.deepEqual(report.ackable, [
    { key: WORKFLOW_KEY, reason: REMEDIATION.rippleReason, space: 'hash' },
    { key: 'explore.md', reason: REMEDIATION.growthReason, space: 'growth' },
  ]);

  const msg = formatReport(r);
  assert.ok(msg.includes(renderAckTrailer(ACK_TRAILER_HASH, WORKFLOW_KEY, REMEDIATION.rippleReason)));
  assert.ok(msg.includes(renderAckTrailer(ACK_TRAILER_GROWTH, 'explore.md', REMEDIATION.growthReason)));
  assert.equal(
    msg.split(`${ACK_TRAILER_HASH}:`).length - 1, 1,
    'exactly one hash-space line may be printed for this report',
  );
  assert.equal(
    msg.split(`${ACK_TRAILER_GROWTH}:`).length - 1, 1,
    'exactly one growth-space line may be printed for this report',
  );
});

test('a stale ack names its trailer and space, and the fix is to amend the trailer, not delete a file', () => {
  // Pre-#3942 this said acks "must be deleted" from a named FILE. #3942 replaces the
  // remedy with amending a commit trailer — there is no file to name any more.
  const r = diffEmitted({
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'aaa' }),
    changedPaths: [],
    ackHash: mapOf({ [WORKFLOW_KEY]: { reason: 'old' } }),
  });
  const stale = blockOf(buildReport(r), 'stale-acks');
  assert.deepEqual(stale.items, [{ key: WORKFLOW_KEY, space: 'hash' }]);
  assert.equal(stale.fix, REMEDIATION.staleAckFix);
  assert.match(stale.fix, /Remove the trailer/, 'the remedy must name the trailer, not a file');

  // A stale-only report has nothing to acknowledge — it must NOT offer a trailer to add.
  assert.deepEqual(buildReport(r).ackable, [], 'removing a stale trailer is not acknowledging one');
});

test('growth and a stale ack in one report keep both remedies', () => {
  // The contributor is adding one entry and removing another — 'gone.md' is a bare
  // filename (growth space).
  const r = growthOnly({ ackGrowth: mapOf({ 'gone.md': { reason: 'outlived' } }) });
  assert.deepEqual(r.staleAcks, [{ key: 'gone.md', space: 'growth' }]);
  assert.equal(r.grown[0].acked, false);

  const report = buildReport(r);
  assert.ok(blockOf(report, 'unacked-growth'), 'the growth still needs an ack');
  assert.ok(blockOf(report, 'stale-acks'), 'the stale entry still needs removing');
  assert.deepEqual(
    report.ackable, [{ key: 'explore.md', reason: REMEDIATION.growthReason, space: 'growth' }],
    'only the growth is ackable; the stale entry is removed, not added',
  );
});

test('the validation early-return renders instead of throwing', () => {
  // Found while building #2778. diffEmitted's input-validation early return omitted
  // `newFileCapExceeded`, and formatReport reads `result.newFileCapExceeded.length`
  // unconditionally — so this path threw `TypeError: Cannot read properties of
  // undefined` instead of printing its errors.
  //
  // Worst possible place for it: this branch is what runs when `git diff` failed or a
  // manifest came back malformed. The crash replaced the only message that would have
  // named the infrastructure problem, and a TypeError in a test helper reads like a
  // broken test rather than a broken environment.
  for (const bad of [
    { baseline: null, current: {}, changedPaths: [] },
    { baseline: {}, current: null, changedPaths: [] },
    { baseline: {}, current: {}, changedPaths: null },
    { baseline: [], current: {}, changedPaths: [] },
    // #3942: ackHash/ackGrowth are new inputs (a pre-parsed Map, not a JSON document)
    // and were NOT gated the way baseline/current/changedPaths already are above — the
    // identical #2778 crash class, just on a newer parameter pair.
    { baseline: {}, current: {}, changedPaths: [], ackHash: {} },
    { baseline: {}, current: {}, changedPaths: [], ackHash: null },
    { baseline: {}, current: {}, changedPaths: [], ackHash: 'x' },
    { baseline: {}, current: {}, changedPaths: [], ackGrowth: {} },
    { baseline: {}, current: {}, changedPaths: [], ackGrowth: null },
    { baseline: {}, current: {}, changedPaths: [], ackGrowth: 'x' },
  ]) {
    const r = diffEmitted(bad);
    assert.ok(!r.ok);
    assert.ok(r.errors.length > 0);
    assert.deepEqual(r.newFileCapExceeded, [], 'every returned shape must carry every bucket');

    const report = buildReport(r);
    assert.equal(blockOf(report, 'errors').count, r.errors.length, 'the errors must render');
    assert.deepEqual(report.ackable, [], 'a malformed input is not something to acknowledge');
  }
});

describe('diffEmitted validates ackHash/ackGrowth (#2778-shape defect, #3942)', () => {
  // #3942 changed diffEmitted's ack inputs from a parsed JSON document to a pre-parsed
  // Map per space (parseAckTrailers' output). baseline/current/changedPaths already had
  // a validation guard for exactly this class of bad input (:296-301) — ackHash/
  // ackGrowth did not, so a bad shape reached `liveAckHash.has(rel)` /
  // `liveAckGrowth.has(name)` further down and threw an unhandled TypeError instead of
  // an error verdict, rather than being caught and named up front like every other
  // input.
  const BAD_SHAPES = [
    { label: 'plain object', value: {} },
    { label: 'null', value: null },
    { label: 'string', value: 'x' },
    { label: 'array', value: [] },
  ];

  for (const { label, value } of BAD_SHAPES) {
    test(`ackHash=${label} raises an error verdict naming ackHash, never throws`, () => {
      const r = diffEmitted({
        baseline: mf({}), current: mf({}), changedPaths: [], ackHash: value,
      });
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => e.includes('ackHash')), `errors must name ackHash: ${JSON.stringify(r.errors)}`);
    });

    test(`ackGrowth=${label} raises an error verdict naming ackGrowth, never throws`, () => {
      const r = diffEmitted({
        baseline: mf({}), current: mf({}), changedPaths: [], ackGrowth: value,
      });
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => e.includes('ackGrowth')), `errors must name ackGrowth: ${JSON.stringify(r.errors)}`);
    });
  }

  test('a well-formed Map for both ackHash and ackGrowth is accepted (the healthy steady state is not gated away)', () => {
    const r = diffEmitted({
      baseline: mf({}), current: mf({}), changedPaths: [], ackHash: new Map(), ackGrowth: new Map(),
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
  });
});

test('a failed git diff renders as an error, never as "nothing changed"', () => {
  // The comment on that validation branch says a failed `git diff` must never be read as
  // an empty change set. That contract is only worth anything if the resulting report is
  // renderable — which it was not until the bucket above was restored.
  const r = diffEmitted({ baseline: mf({}), current: mf({}), changedPaths: null });
  assert.match(r.errors.join('\n'), /changedPaths must be an array/);
  assert.match(formatReport(r), /changedPaths must be an array/);
});

test('a passing result produces no blocks and nothing to acknowledge', () => {
  // Remediation must never leak into a green run — it is failure text, not advice.
  const report = buildReport(diffEmitted({ baseline: mf({}), current: mf({}), changedPaths: [] }));
  assert.deepEqual(report.blocks, []);
  assert.deepEqual(report.ackable, []);
  assert.equal(formatReport(diffEmitted({ baseline: mf({}), current: mf({}), changedPaths: [] })), '');
});

test('an acked growth produces no block and nothing to acknowledge', () => {
  // The contributor already did the thing the remediation asks for; repeating it is noise.
  const r = growthOnly({
    ackGrowth: mapOf({ 'explore.md': { reason: 'new mode section' } }),
  });
  assert.ok(r.ok);
  const report = buildReport(r);
  assert.equal(blockOf(report, 'unacked-growth'), undefined, 'an acknowledged growth is not a failure');
  assert.deepEqual(report.ackable, []);
});

test('shrinkage produces no block and nothing to acknowledge', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: { 'a.md': 9000 }, sizeCurrent: { 'a.md': 8000 },
  });
  assert.deepEqual(buildReport(r).blocks, [], 'shrinkage is reported in the result, never as failure');
  assert.deepEqual(buildReport(r).ackable, []);
});

test('a mixed grown set offers an ack entry only for the unacked files', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: { 'kept.md': 100, 'loud.md': 100 },
    sizeCurrent: { 'kept.md': 200, 'loud.md': 200 },
    ackGrowth: mapOf({ 'kept.md': { reason: 'declared' } }),
  });
  const report = buildReport(r);
  const growth = blockOf(report, 'unacked-growth');
  assert.equal(growth.count, 1, 'only the unacked one is counted');
  assert.deepEqual(growth.items.map((g) => g.name), ['loud.md']);
  assert.deepEqual(report.ackable, [{ key: 'loud.md', reason: REMEDIATION.growthReason, space: 'growth' }],
    'the document must key on the unacked file, not the acked one');
});

test('the ack set is capped at the sample limit at limit-1 / limit / limit+1', () => {
  // CLAUDE.md's boundary rule. The document must not name rows the report chose not to
  // print — a contributor cannot acknowledge a path they were never shown.
  const build = (n) => {
    const sizeBaseline = {}; const sizeCurrent = {};
    for (let i = 0; i < n; i++) {
      const k = `g${String(i).padStart(3, '0')}.md`;
      sizeBaseline[k] = 100; sizeCurrent[k] = 200;
    }
    return diffEmitted({ baseline: mf({}), current: mf({}), changedPaths: [], sizeBaseline, sizeCurrent });
  };
  for (const [n, expected] of [[19, 19], [20, 20], [21, 20]]) {
    const report = buildReport(build(n), { sampleLimit: 20 });
    assert.equal(blockOf(report, 'unacked-growth').count, n, `count reports all ${n}`);
    assert.equal(report.ackable.length, expected, `the document names ${expected} at n=${n}`);
    assert.ok(
      formatReport(build(n), { sampleLimit: 20 }).includes(REMEDIATION.growthKeyRule),
      `the key rule must survive n=${n}`,
    );
  }
});

test('the new-file cap block carries no ack affordance', () => {
  // The cap is NOT ack-able — the fix is extraction. Offering a document here would teach
  // a contributor to write an entry that cannot clear the gate, which is worse than the
  // silence it replaced.
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: {}, sizeCurrent: { 'new-workflow.md': NEW_FILE_CAP + 1 },
  });
  const report = buildReport(r);
  const cap = blockOf(report, 'new-file-cap');
  assert.equal(cap.count, 1);
  assert.equal(cap.keyRule, undefined, 'the cap has no key rule because it has no ack');
  assert.deepEqual(report.ackable, [], 'the cap must never offer an acknowledgment');
  assert.ok(!formatReport(r).includes(REMEDIATION.addTrailerHash), 'and must not offer a hash trailer for it');
  assert.ok(!formatReport(r).includes(REMEDIATION.addTrailerGrowth), 'and must not offer a growth trailer for it');
});

// ─── New-file cap (ADR-1610 Decision point 3, revived after #2724) ───────────
//
// tests/workflow-size-baseline.json used to double as the "has this file been
// baselined before" signal a NEW_FILE_CAP check keyed off. #2724 deleted it without
// reviving that check anywhere — a brand-new workflow/agent file (present in
// sizeCurrent, absent from sizeBaseline) got zero size scrutiny at all, silently
// loosening the bound from 32768 (ADR-1610) to whichever tier cap it happened to
// fall under (DEFAULT_CAP = 40960, nearly 8 KiB looser) with nothing in CI to say so.
// A file in that gap risks silent truncation at the Codex `project_doc_max_bytes`
// anchor. Not ack-able — same as the tier hard caps, the fix is extraction.

test('a brand-new file at exactly the cap is accepted (limit)', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: {}, sizeCurrent: { 'new-workflow.md': NEW_FILE_CAP },
  });
  assert.deepEqual(r.newFileCapExceeded, []);
  assert.ok(r.ok, `exactly ${NEW_FILE_CAP} bytes must be accepted`);
});

test('a brand-new file one byte over the cap is rejected (limit+1)', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: {}, sizeCurrent: { 'new-workflow.md': NEW_FILE_CAP + 1 },
  });
  assert.deepEqual(r.newFileCapExceeded, [
    { name: 'new-workflow.md', bytes: NEW_FILE_CAP + 1, cap: NEW_FILE_CAP },
  ]);
  assert.ok(!r.ok, `${NEW_FILE_CAP + 1} bytes must be rejected`);
  assert.match(formatReport(r), /new-workflow\.md is 32769 bytes/);
});

test('a brand-new file one byte under the cap is accepted (limit-1)', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: {}, sizeCurrent: { 'new-workflow.md': NEW_FILE_CAP - 1 },
  });
  assert.deepEqual(r.newFileCapExceeded, []);
  assert.ok(r.ok, `${NEW_FILE_CAP - 1} bytes must be accepted`);
});

test('the new-file cap is not ack-able (extraction, not acknowledgment, is the fix)', () => {
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: {}, sizeCurrent: { 'new-workflow.md': NEW_FILE_CAP + 1 },
    ackGrowth: mapOf({ 'new-workflow.md': { reason: 'trying to bypass it' } }),
  });
  assert.equal(r.newFileCapExceeded.length, 1, 'an ack entry must not exempt the new-file cap');
  assert.ok(!r.ok);
});

test('an existing (baselined) file is governed by growth, not the new-file cap', () => {
  // A file already IN sizeBaseline is not "new" even if it happens to sit above
  // NEW_FILE_CAP — that is the tier hard cap's job, not this one's.
  const r = diffEmitted({
    baseline: mf({}), current: mf({}), changedPaths: [],
    sizeBaseline: { 'old.md': NEW_FILE_CAP + 5000 },
    sizeCurrent: { 'old.md': NEW_FILE_CAP + 5000 },
  });
  assert.deepEqual(r.newFileCapExceeded, []);
  assert.deepEqual(r.grown, []);
  assert.ok(r.ok);
});

// ─── Baseline resolution + staleness ─────────────────────────────────────────

const goodBaseline = (sha) => ({
  version: BASELINE_VERSION,
  sha,
  manifests: { claude: { [WORKFLOW_KEY]: 'aaa' } },
  sizes: { 'plan-phase.md': 100 },
});

test('a stale baseline cache key is detected, not used', () => {
  // ADR-2719 §5: "That key discipline is load-bearing — a stale baseline mis-attributes silently."
  const r = resolveBaseline({
    expectedSha: SHA_A,
    env: {},
    cachePath: 'cache.json',
    readJson: () => goodBaseline(SHA_B),
  });
  assert.ok(!r.ok);
  assert.match(r.errors.join('\n'), /STALE baseline/);
  assert.ok(r.errors.join('\n').includes(SHA_B) && r.errors.join('\n').includes(SHA_A));
});

test('a matching baseline sha is accepted', () => {
  const r = resolveBaseline({
    expectedSha: SHA_A, env: {}, cachePath: 'cache.json',
    readJson: () => goodBaseline(SHA_A),
  });
  assert.ok(r.ok);
  assert.equal(r.sha, SHA_A);
  assert.equal(r.via, 'cache:cache.json');
  assert.deepEqual(r.sizeBaseline, { 'plan-phase.md': 100 });
});

test('an unavailable baseline fails explicitly rather than skipping', () => {
  // ADR-2719 §6 — in node:test a bare `return` is a PASS, which would fail the gate open.
  const r = resolveBaseline({
    expectedSha: SHA_A, env: {}, cachePath: 'cache.json',
    readJson: () => null,
  });
  assert.ok(!r.ok);
  assert.equal(r.via, 'none');
  assert.match(r.errors.join('\n'), /bare `return` is a PASS/);
});

test('a malformed baseline is rejected', () => {
  for (const bad of [0, 'str', [], true]) {
    const r = resolveBaseline({
      expectedSha: SHA_A, env: {}, cachePath: 'c.json', readJson: () => bad,
    });
    assert.ok(!r.ok, `${JSON.stringify(bad)} must be rejected`);
  }
  const noSha = resolveBaseline({
    expectedSha: SHA_A, env: {}, cachePath: 'c.json',
    readJson: () => ({ version: BASELINE_VERSION, manifests: {} }),
  });
  assert.match(noSha.errors.join('\n'), /must be a 40-hex commit sha/);
});

test('baseline resolution precedence is explicit and reported', () => {
  // env wins over cache…
  const viaEnv = resolveBaseline({
    expectedSha: SHA_A,
    env: { [BASELINE_ENV]: '/tmp/from-cache-restore.json' },
    cachePath: 'cache.json',
    readJson: (p) => (p === '/tmp/from-cache-restore.json' ? goodBaseline(SHA_A) : goodBaseline(SHA_B)),
  });
  assert.ok(viaEnv.ok);
  assert.equal(viaEnv.via, `env:${BASELINE_ENV}`);

  // …and an explicitly-pointed-at stale baseline is a hard stop, not a fall-through:
  // the operator said "use this one".
  //
  // #2854: this fixture used to be named '/tmp/from-cache-restore.json', which asserted
  // the exact conflation that broke CI — a CI cache restore is NOT an operator pin, and
  // naming it one here documented the defect as intended behavior. The hard stop is a
  // real guarantee for a HAND-SET path and is preserved; what changed is that CI no
  // longer routes its restore through this door at all.
  const envStale = resolveBaseline({
    expectedSha: SHA_A,
    env: { [BASELINE_ENV]: '/tmp/operator-pinned-baseline.json' },
    cachePath: 'cache.json',
    readJson: () => goodBaseline(SHA_B),
    buildFallback: () => goodBaseline(SHA_A),
  });
  assert.ok(!envStale.ok, 'an explicit stale baseline must not silently fall through');

  // a stale CACHE, by contrast, falls through to the build fallback
  const viaBuild = resolveBaseline({
    expectedSha: SHA_A, env: {}, cachePath: 'cache.json',
    readJson: () => goodBaseline(SHA_B),
    buildFallback: () => goodBaseline(SHA_A),
  });
  assert.ok(viaBuild.ok);
  assert.equal(viaBuild.via, 'build');
});

// ── #2854: a CI cache restore is not an operator pin ─────────────────────────────
//
// ADR-2719 §5: "Cache miss falls back to an in-job build at `origin/next`." The PR lane
// restores the baseline keyed on the PR's RECORDED base sha (`test.yml:198`) while the
// gate resolves the base ref LIVE (`resolveBase()`), so the two drift whenever `next`
// advances between a PR's last sync and its run. The restore was published straight to
// GSD_EMITTED_BASELINE, where a mismatch is fatal — turning a recoverable cache into a
// hard failure on diffs that touched nothing related. The export step is the boundary
// that must be conservative in what it sends.

const CI_CACHE_PATH = '.gsd-cache/emitted-baseline.json';

/** Resolve exactly as CI does: cache restored to the DEFAULT path, nothing announced. */
const resolveAsCI = (doc, expectedSha = SHA_A) => resolveBaseline({
  expectedSha,
  env: {},                                   // no operator pin — this is the whole point
  cachePath: CI_CACHE_PATH,
  readJson: typeof doc === 'function' ? doc : () => doc,
  buildFallback: () => goodBaseline(expectedSha),
});

test('#2854: a drifted cache restore degrades to the in-job build', () => {
  const r = resolveAsCI(goodBaseline(SHA_B));    // restored under a drifted key
  assert.ok(r.ok, `must resolve via the in-job build; got: ${(r.errors || []).join('; ')}`);
  assert.equal(r.via, 'build');
  assert.equal(r.sha, SHA_A);
  assert.deepEqual(r.attempted, [`cache:${CI_CACHE_PATH}`, 'build'],
    'the cache must be tried and rejected before the build, and the trail must say so');
});

test('#2854: a current cache restore is used directly (the fast path survives)', () => {
  const r = resolveAsCI(goodBaseline(SHA_A));
  assert.ok(r.ok);
  assert.equal(r.via, `cache:${CI_CACHE_PATH}`, 'a valid cache must not pay for a rebuild');
});

test('#2854: every recoverable malformation degrades rather than failing the run', () => {
  // The blocker an isolated reviewer caught: an earlier revision gated only on sha
  // equality, so a doc with the RIGHT sha but a wrong schema version or broken
  // manifests was announced as an operator pin and hard-stopped downstream —
  // reproducing this bug's own class, triggered by malformation instead of staleness.
  // Routing through the cache path makes every one of these recoverable by construction.
  const cases = {
    'stale sha': goodBaseline(SHA_B),
    'wrong schema version': { version: BASELINE_VERSION + 998, sha: SHA_A, manifests: { c: {} }, sizes: {} },
    'manifests is an array': { version: BASELINE_VERSION, sha: SHA_A, manifests: [], sizes: {} },
    'manifests absent': { version: BASELINE_VERSION, sha: SHA_A },
    'sha absent': { version: BASELINE_VERSION, manifests: { c: {} }, sizes: {} },
    'sha not 40-hex': { version: BASELINE_VERSION, sha: 'g'.repeat(40), manifests: { c: {} }, sizes: {} },
    'absent file': null,
  };

  for (const [name, doc] of Object.entries(cases)) {
    const r = resolveAsCI(doc);
    assert.ok(r.ok, `${name}: must degrade to the build, not fail — got ${(r.errors || []).join('; ')}`);
    assert.equal(r.via, 'build', `${name}: must reach the in-job build`);
  }
});

test('#2854: sha length boundary — 39, 40, 41 hex', () => {
  // limit-1 / limit / limit+1 on the 40-hex contract validateBaseline enforces.
  for (const len of [39, 41]) {
    const r = resolveAsCI({ version: BASELINE_VERSION, sha: 'a'.repeat(len), manifests: { c: {} }, sizes: {} });
    assert.equal(r.via, 'build', `${len} hex is not a sha — must not be used as the baseline`);
  }
  const exact = resolveAsCI(goodBaseline(SHA_A));
  assert.equal(exact.via, `cache:${CI_CACHE_PATH}`, '40 hex matching is the contract');
});

test('#2854: valid JSON that is not an object degrades rather than passing vacuously', () => {
  for (const doc of [0, 'str', [], true]) {
    const r = resolveAsCI(doc);
    assert.ok(r.ok, `${JSON.stringify(doc)}: must degrade to the build`);
    assert.equal(r.via, 'build', `${JSON.stringify(doc)} must never read as a usable baseline`);
  }
});

test('#2854: an unreadable cache degrades and does not throw', () => {
  // Deterministic IO failure by injection — never chmod 0o000, which root bypasses.
  const r = resolveAsCI(() => { throw new Error('EACCES: permission denied'); });
  assert.ok(r.ok);
  assert.equal(r.via, 'build');
});

test('#2854: the cache is used exactly when it is valid for the sha under test', () => {
  const hex40 = fc.string({
    unit: fc.constantFrom(...'0123456789abcdef'), minLength: 40, maxLength: 40,
  });
  fc.assert(fc.property(hex40, hex40, (built, expected) => {
    const r = resolveAsCI(goodBaseline(built), expected);
    // Always resolves; the only question is whether it paid for a rebuild.
    if (!r.ok) return false;
    return (r.via === `cache:${CI_CACHE_PATH}`) === (built === expected);
  }), { numRuns: 200 });
});

test('#2854: the gate pin GSD_EMITTED_BASE equals the rebase step pin CI_REBASE_BASE_SHA', () => {
  // The deepest half of this bug. "Rebase check" is handed `pull_request.base.sha`
  // (CI_REBASE_BASE_SHA, pinned by #2472). But resolveBase()
  // otherwise falls through to `origin/next`, which `fetch-depth: 0` leaves at the
  // LIVE tip. When `next` advanced mid-flight the gate compared the tree against
  // a baseline at a NEWER commit — so the correctly-keyed cache
  // was rejected as "stale" and the run died. Worse than dying would be surviving:
  // a baseline at the wrong commit attributes other people's merges to this PR.
  // This test pins only that the two workflow values are equal. On a pull_request lane
  // the checked-out tree is GitHub's merge ref, whose base can be newer than that
  // sha, so the pin is a floor for the attribution base, not the tree's base (#5797).
  //
  // Two surfaces read one value, which is the generative-divergence shape this repo
  // has been bitten by before, so the parity is asserted rather than assumed.
  const yaml = require('js-yaml');
  const wf = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/test.yml'), 'utf8'));

  const jobsUnderTest = Object.entries(wf.jobs).filter(([, job]) =>
    (job.steps || []).some((s) => typeof s.run === 'string' && s.run.includes('ci-rebase-check.cjs')));

  assert.ok(jobsUnderTest.length >= 2,
    `expected the rebase-pinned jobs to be found, got ${jobsUnderTest.length}`);

  for (const [name, job] of jobsUnderTest) {
    const rebaseStep = job.steps.find((s) => typeof s.run === 'string' && s.run.includes('ci-rebase-check.cjs'));
    const mergedBase = (rebaseStep.env || {}).CI_REBASE_BASE_SHA;
    const gateBase = (job.env || {}).GSD_EMITTED_BASE;

    assert.ok(mergedBase, `job ${name}: rebase step must pin CI_REBASE_BASE_SHA`);
    assert.equal(gateBase, mergedBase,
      `job ${name}: the emitted gate's base (GSD_EMITTED_BASE=${JSON.stringify(gateBase)}) must equal ` +
      `the rebase step's pin (CI_REBASE_BASE_SHA=${JSON.stringify(mergedBase)}). ` +
      'Diverging them gives the two steps different pins for one run.');
  }
});

test('#2854: an explicit base pin outranks the live branch tip', () => {
  // The mechanism the workflow pin relies on: GSD_EMITTED_BASE must win over
  // origin/<base>, or setting it in CI would change nothing.
  const pinned = 'c'.repeat(40);
  assert.equal(baseRefCandidates({ GSD_EMITTED_BASE: pinned, GITHUB_BASE_REF: 'next' })[0], pinned,
    'an explicit pin must be tried before origin/next');
});

test('#2854: an EMPTY base pin is ignored, not treated as a candidate', () => {
  // The pin is job-level env, so on push/workflow_dispatch — where there is no
  // pull_request — `${{ github.event.pull_request.base.sha }}` renders as an empty
  // string rather than being unset. baseRefCandidates' truthy check already excludes
  // it, but nothing asserted that, so narrowing the check to `!== undefined` would
  // silently push '' as the first candidate and have `git rev-parse ''` decide the
  // baseline. Pinned here because the workflow now guarantees this input shape.
  assert.deepEqual(
    baseRefCandidates({ GSD_EMITTED_BASE: '', GITHUB_BASE_REF: 'next' }),
    baseRefCandidates({ GITHUB_BASE_REF: 'next' }),
    'an empty pin must behave exactly as an absent one',
  );
  assert.ok(!baseRefCandidates({ GSD_EMITTED_BASE: '', GITHUB_BASE_REF: 'next' }).includes(''),
    'the empty string must never become a base-ref candidate');
});

test('#2854: the resolution summary names only sources actually attempted', () => {
  // The caller's assertion message hardcoded "(tried env, <cache>, and an in-job build)"
  // on every failure, including early returns that reached none of them.
  const envOnly = resolveBaseline({
    expectedSha: SHA_A,
    env: { [BASELINE_ENV]: '/tmp/operator-pinned-baseline.json' },
    cachePath: 'cache.json',
    readJson: () => goodBaseline(SHA_B),
    buildFallback: () => goodBaseline(SHA_A),
  });
  assert.ok(!envOnly.ok);
  assert.deepEqual(envOnly.attempted, [`env:${BASELINE_ENV}`],
    'an env hard stop reaches neither the cache nor the build — the summary must say so');

  const allThree = resolveBaseline({
    expectedSha: SHA_A, env: {}, cachePath: 'cache.json',
    readJson: () => goodBaseline(SHA_B),
    buildFallback: () => goodBaseline(SHA_A),
  });
  assert.deepEqual(allThree.attempted, ['cache:cache.json', 'build']);
});

test('base-ref candidates are ordered most-specific first and de-duplicated', () => {
  // The gate went red on its first matrix run because it hard-depended on
  // `origin/next`, which cannot exist in the gsd-test container (shallow clone +
  // base/head merge, no remote-tracking refs). Candidate order is the fix, so it is
  // pinned rather than left implicit.
  assert.deepEqual(
    baseRefCandidates({ GSD_EMITTED_BASE: 'abc123', GITHUB_BASE_REF: 'next' }),
    ['abc123', 'origin/next', 'next', 'upstream/next'],
    'an explicit override wins, then the Actions base ref, then the defaults',
  );
  assert.deepEqual(
    baseRefCandidates({ GITHUB_BASE_REF: 'release/1.9' }),
    ['origin/release/1.9', 'release/1.9', 'upstream/next', 'origin/next', 'next'],
    'a non-next base ref is honored before falling back',
  );
  assert.deepEqual(
    baseRefCandidates({}),
    ['upstream/next', 'origin/next', 'next'],
    'with no env, the repo defaults are the only candidates',
  );
  // De-duplication matters: GITHUB_BASE_REF=next must not produce origin/next twice.
  const dupes = baseRefCandidates({ GITHUB_BASE_REF: 'next' });
  assert.equal(new Set(dupes).size, dupes.length);
});

test('an unreadable baseline surfaces an error', () => {
  const r = resolveBaseline({
    expectedSha: SHA_A, env: {}, cachePath: 'c.json',
    readJson: () => { throw new Error('injected read failure'); },
  });
  assert.ok(!r.ok);
  assert.match(r.errors.join('\n'), /injected read failure/);
});

// ─── buildBaselineAtRef: the in-job build must bootstrap without its own generator ──

test(
  'buildBaselineAtRef resolves a baseline via the in-job build even when the generator '
  + 'script is absent at the ref (#2767 regression)',
  { timeout: HEAVY_REAL_TREE_TEST_TIMEOUT_MS },
  (t) => {
    // Mirrors "differential attribution over the real tree": install output is
    // platform-specific on Windows, and this drives the same heavy worktree +
    // build:lib + 19-installer pipeline.
    if (process.platform === 'win32') {
      t.skip('emitted parity is asserted on macOS + Linux; Windows install output is platform-specific');
      return;
    }

    // Hermetic by construction (#2767 review finding B). This test used to resolve a
    // real base ref (typically `origin/next`) and skip unless that ref, checked via
    // `git cat-file -e`, still LACKED scripts/gen-emitted-baseline.cjs — the file THIS
    // PR adds. That was true only until this PR merged: after merge every resolvable
    // base ref carries the file, the precondition is permanently false, and the test
    // would skip forever, losing all regression value silently (a skip reads as green).
    // It also depended on `origin/next` being resolvable at all, which the gsd-test
    // runner's shallow clone + base/head merge does not guarantee (no remote-tracking
    // refs) — the same non-hermetic-history failure mode "baseline families are
    // enumerated from the ref, not from the current registry" (above) was rewritten to
    // avoid, by building its own throwaway git repo instead of reaching for this
    // repo's history.
    //
    // That precedent doesn't directly transplant here: `buildBaselineAtRef` needs a
    // REAL, buildable gsd-core tree (`npm run build:lib`, the compiled `bin/lib/*.cjs`,
    // `node_modules`) to produce a real manifest — a minimal from-scratch repo has none
    // of that. So instead of a from-scratch repo, this synthesizes the missing-generator
    // condition IN-PLACE with git plumbing: read this checkout's own HEAD tree into a
    // scratch index (a temp `GIT_INDEX_FILE`, never the real `.git/index`), remove just
    // `scripts/gen-emitted-baseline.cjs` from that index, write the resulting tree, and
    // commit it as a child of HEAD. The result is one loose commit object — a real,
    // buildable tree identical to HEAD's except missing the one file under test — that
    // is never referenced by any branch, tag, or ref, so it is not checked out, not
    // pushed, and needs no cleanup beyond the scratch index directory itself. The real
    // working tree, HEAD, and index of this checkout are never touched.
    const tmpIndexDir = createTempDir('emitted-baseline-synth-index-');
    t.after(() => cleanup(tmpIndexDir));
    const tmpIndexFile = path.join(tmpIndexDir, 'index');
    const gitEnv = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndexFile,
      GIT_AUTHOR_NAME: 'GSD Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'GSD Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    // `-c safe.directory=<REPO_ROOT>` via the shared `safeDirArgs` (emitted-runtime.cjs):
    // the remote runner mounts this repo at a path owned by a different uid, and git's
    // dubious-ownership protection refuses every operation there otherwise — this test
    // proved that the hard way (#2767 review) when its first `git rev-parse HEAD` failed
    // closed. Reusing the SAME helper `buildBaselineAtRef` now uses (below) rather than
    // hand-rolling the flag here keeps the fix from silently diverging per call site.
    const run = (...args) => {
      const r = runGit([...safeDirArgs(REPO_ROOT), ...args], {
        cwd: REPO_ROOT, timeoutMs: REAL_REPO_GIT_TIMEOUT_MS, env: gitEnv,
      });
      assertSeamExit(assert, r);
      return r.stdout.trim();
    };

    const headSha = run('rev-parse', 'HEAD');
    run('read-tree', 'HEAD');
    run('update-index', '--force-remove', 'scripts/gen-emitted-baseline.cjs');
    const syntheticTree = run('write-tree');
    const syntheticSha = run(
      'commit-tree', syntheticTree, '-p', headSha, '-m',
      'synthetic: missing scripts/gen-emitted-baseline.cjs (#2767 test fixture — unreferenced, never pushed)',
    );

    // Precondition, ASSERTED not assumed: the synthetic commit truly lacks the file —
    // otherwise this test would prove nothing.
    const catFile = runGit(
      [...safeDirArgs(REPO_ROOT), 'cat-file', '-e', `${syntheticSha}:scripts/gen-emitted-baseline.cjs`],
      { cwd: REPO_ROOT, timeoutMs: REAL_REPO_GIT_TIMEOUT_MS },
    );
    assert.equal(catFile.outcome, OUTCOME.EXITED, catFile.summary);
    assert.notEqual(
      catFile.exitCode, 0,
      'the synthetic ref must genuinely lack the generator script for this test to prove anything',
    );

    // The actual regression assertion: this must NOT throw "Cannot find module", and
    // must produce a well-formed baseline artifact measuring the SYNTHETIC ref, not the
    // caller's own tree. Before the #2767 fix, `buildBaselineAtRef` unconditionally ran
    // `<worktreeDir>/scripts/gen-emitted-baseline.cjs` — the checked-out WORKTREE'S OWN
    // copy — which fails closed with `Cannot find module` for exactly this ref shape.
    const artifact = buildBaselineAtRef(syntheticSha, { cwd: REPO_ROOT });
    assert.equal(artifact.version, BASELINE_VERSION);
    assert.equal(
      artifact.sha, syntheticSha,
      'the artifact must report the REF\'s sha, not the caller checkout\'s',
    );
    assert.ok(artifact.manifests && typeof artifact.manifests === 'object');
    assert.ok(
      Object.keys(artifact.manifests).length >= MINIMUM_MANIFEST_FAMILIES,
      `expected at least ${MINIMUM_MANIFEST_FAMILIES} manifest families, got ${Object.keys(artifact.manifests).length}`,
    );
    assert.ok(artifact.sizes && Object.keys(artifact.sizes).length > 0, 'sizes must be non-empty');
  },
);

// `readAckFile` (the legacy JSON-ack-file reader) is deleted — ADR-3942 §1/§6 moves the
// acknowledgment to a commit trailer, and its reader (`readAckTrailers`) is covered by
// tests/emitted-ack-trailer.test.cjs, not here.

test('formatReport truncation is exact at limit-1 / limit / limit+1', () => {
  // sampleLimit gates a real branch. CLAUDE.md's boundary rule applies to it like any
  // other limit; the earlier suite named a test "limit+1" that tested no numeric limit
  // at all, which is worse than no coverage because it reads as covered.
  const build = (n) => {
    const baseline = {}; const current = {};
    for (let i = 0; i < n; i++) {
      const k = `gsd-core/workflows/w${String(i).padStart(3, '0')}.md`;
      baseline[k] = 'a'; current[k] = 'b';
    }
    return diffEmitted({ baseline: mf(baseline), current: mf(current), changedPaths: [] });
  };

  const at19 = formatReport(build(19), { sampleLimit: 20 });
  assert.ok(at19.includes('w018.md'), 'limit-1 lists every path');
  assert.ok(!at19.includes('…and'), 'limit-1 must not truncate');

  const at20 = formatReport(build(20), { sampleLimit: 20 });
  assert.ok(at20.includes('w019.md'), 'at the limit the last path is listed');
  assert.ok(!at20.includes('…and'), 'exactly at the limit must not truncate');

  const at21 = formatReport(build(21), { sampleLimit: 20 });
  assert.ok(at21.includes('…and 1 more'), 'limit+1 truncates and says how many were hidden');
  assert.ok(!at21.includes('w020.md'), 'the 21st path is not listed');
});

// ─── Independence + purity ───────────────────────────────────────────────────

test('the differential covers every runtime present in either manifest', () => {
  const baseline = { claude: { [WORKFLOW_KEY]: 'a' }, kimi: { [WORKFLOW_KEY]: 'a' } };
  const current = { claude: { [WORKFLOW_KEY]: 'b' }, opencode: { [WORKFLOW_KEY]: 'c' } };
  const r = diffEmitted({ baseline, current, changedPaths: [] });
  const seen = new Set([...r.unattributable, ...r.attributed, ...r.removed].map((x) => x.runtime));
  assert.deepEqual([...seen].sort(), ['claude', 'kimi', 'opencode'],
    'a runtime present on only one side must still be evaluated');
});

test('diff is pure and repeatable', () => {
  const args = {
    baseline: mf({ [WORKFLOW_KEY]: 'aaa' }),
    current: mf({ [WORKFLOW_KEY]: 'bbb' }),
    // 3 elements in deliberately unsorted order, so an in-place sort would be visible.
    changedPaths: ['zzz/last.md', WORKFLOW_SRC, 'aaa/first.md'],
  };
  const frozen = JSON.stringify(args);
  const a = diffEmitted(args);
  const b = diffEmitted(args);
  assert.deepEqual(b, a);
  assert.equal(JSON.stringify(args), frozen, 'inputs must not be mutated');
});

// ─── Property: conservation ──────────────────────────────────────────────────

test('property: every moved key lands in exactly one bucket', () => {
  // The conservation law itself. A key silently dropped from all three buckets is a
  // hole in the very invariant ADR-2719 asserts — and it is the failure a hand-written
  // example set is least likely to find.
  const keys = [WORKFLOW_KEY, SKILL_KEY, 'agents/gsd-planner.md', 'scripts/lib/cli-exit.cjs'];
  const sources = { [WORKFLOW_KEY]: WORKFLOW_SRC, [SKILL_KEY]: SKILL_SRC,
    'agents/gsd-planner.md': 'agents/gsd-planner.md', 'scripts/lib/cli-exit.cjs': 'scripts/lib/cli-exit.cjs' };

  fc.assert(
    fc.property(
      fc.subarray(keys, { minLength: 1 }),          // which keys move
      fc.subarray(keys),                             // which sources the PR changed
      fc.subarray(keys),                             // which keys are acked
      (movedKeys, changedKeys, ackedKeys) => {
        const baseline = {}; const current = {};
        for (const k of keys) { baseline[k] = 'h'; current[k] = movedKeys.includes(k) ? 'x' : 'h'; }
        const ackPaths = {};
        for (const k of ackedKeys) ackPaths[k] = { reason: 'property' };

        const r = diffEmitted({
          baseline: mf(baseline),
          current: mf(current),
          changedPaths: changedKeys.map((k) => sources[k]),
          ackHash: mapOf(ackPaths),
        });

        if (r.errors.length) return false;
        const bucketed = [
          ...r.attributed.map((x) => x.rel),
          ...r.unattributable.map((x) => x.rel),
          ...r.acked.map((x) => x.rel),
        ];
        // exactly-once, and exactly the moved set — no key invented, none dropped
        return bucketed.length === movedKeys.length
          && new Set(bucketed).size === bucketed.length
          && movedKeys.every((k) => bucketed.includes(k));
      },
    ),
    { numRuns: 400 },
  );
});

// ─── Family reconciliation (#2723 correction) ────────────────────────────────
//
// #2723 shipped `EXPECTED_MANIFEST_COUNT = 19` asserted against BOTH the baseline (built
// at the base ref) and the current tree (built at PR HEAD). Those sides legitimately
// differ by one family whenever a PR adds or removes a runtime, so no value satisfied
// both: 19 rejected the current side, 20 rejected the baseline side. Every runtime-adding
// PR was hard-blocked — found by tracing #2005 (Qoder) through the gate.
//
// Driven at PURE-FUNCTION altitude on purpose. The real-tree test below skips wherever no
// base ref exists (the gsd-test runner shallow-clones, so `origin/*` is absent), so a
// regression written at that altitude would silently skip on the very runner that has to
// prove RED.

const ALL_FAMILIES = MANIFEST_FAMILIES.map((f) => f.name);
const REGISTRY_CHANGE = ['tests/helpers/install-shared.cjs'];
// The shape a shipping caller passes: repo-relative POSIX paths from `git diff --name-only`.
const CONTENT_ONLY_CHANGE = ['gsd-core/workflows/plan-phase.md'];

const derivedOf = (names) => names.map((name) => ({ name, runtime: name, scope: 'global' }));
const manifestsOf = (names) => Object.fromEntries(names.map((n) => [n, { 'some/emitted/path': 'hash' }]));

/** Build a fully-consistent reconciliation input, then override one facet per test. */
function reconcileWith({ derivedNames = ALL_FAMILIES, fixtureNames, baselineNames, currentNames, ...rest }) {
  return reconcileFamilies({
    derived: derivedOf(derivedNames),
    fixtures: fixtureNames || derivedNames,
    baseline: manifestsOf(baselineNames || derivedNames),
    current: manifestsOf(currentNames || derivedNames),
    changedPaths: CONTENT_ONLY_CHANGE,
    ...rest,
  });
}

const codesOf = (r) => r.errors.map((e) => e.code);

test('reason codes are a frozen, locked set', () => {
  assert.deepEqual(Object.keys(FAMILY_REASON).sort(), [
    'ADDED_UNATTRIBUTED', 'BAD_CHANGED_PATHS', 'BASELINE_UNUSABLE', 'BELOW_FLOOR',
    'CURRENT_UNUSABLE', 'DERIVED_UNUSABLE', 'DROPPED_UNATTRIBUTED',
    'FIXTURES_UNUSABLE', 'FIXTURE_WITHOUT_RUNTIME', 'MISSING_CLAUDE_LOCAL',
    'RUNTIME_WITHOUT_FIXTURE',
  ]);
  assert.ok(Object.isFrozen(FAMILY_REASON));
});

test('passes when every family signal agrees', () => {
  assert.deepEqual(reconcileWith({}), { ok: true, errors: [] });
});

test('the count export agrees with the derived family set (divergence guard)', () => {
  // The #2723 defect was two surfaces carrying independent notions of this number.
  assert.equal(EXPECTED_MANIFEST_COUNT, MANIFEST_FAMILIES.length);
  assert.ok(EXPECTED_MANIFEST_COUNT >= MINIMUM_MANIFEST_FAMILIES);
});

// ── The deadlock itself ──────────────────────────────────────────────────────

test('permits an added family attributed to a runtime-registry change', () => {
  const withQoder = [...ALL_FAMILIES, 'qoder'];
  const r = reconcileWith({
    derivedNames: withQoder,
    baselineNames: ALL_FAMILIES,   // base ref predates the new runtime
    currentNames: withQoder,
    changedPaths: REGISTRY_CHANGE,
  });
  assert.deepEqual(r, { ok: true, errors: [] });
});

test('rejects an added family with no runtime-registry change, naming it', () => {
  const withQoder = [...ALL_FAMILIES, 'qoder'];
  const r = reconcileWith({
    derivedNames: withQoder,
    baselineNames: ALL_FAMILIES,
    currentNames: withQoder,
    changedPaths: CONTENT_ONLY_CHANGE,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [{ code: FAMILY_REASON.ADDED_UNATTRIBUTED, family: 'qoder' }]);
});

test('permits a dropped family attributed to a runtime-registry change', () => {
  const without = ALL_FAMILIES.filter((n) => n !== 'trae');
  const r = reconcileWith({
    derivedNames: without,
    baselineNames: ALL_FAMILIES,
    currentNames: without,
    changedPaths: REGISTRY_CHANGE,
    minimum: 18,
  });
  assert.deepEqual(r, { ok: true, errors: [] });
});

test('rejects a silently dropped family, naming it', () => {
  const without = ALL_FAMILIES.filter((n) => n !== 'trae');
  const r = reconcileWith({
    derivedNames: without,
    baselineNames: ALL_FAMILIES,
    currentNames: without,
    changedPaths: CONTENT_ONLY_CHANGE,
    minimum: 18,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [{ code: FAMILY_REASON.DROPPED_UNATTRIBUTED, family: 'trae' }]);
});

test('attribution is the ONLY permission path, symmetrically', () => {
  // No ack-style bypass on either side: a one-sided escape hatch would make removals
  // easier to wave through than additions, and the drift-ack file covers unattributable
  // emitted-PATH deltas, not family churn.
  const without = ALL_FAMILIES.filter((n) => n !== 'trae');
  const added = [...ALL_FAMILIES, 'qoder'];
  for (const [names, baselineNames, code, family] of [
    [without, ALL_FAMILIES, FAMILY_REASON.DROPPED_UNATTRIBUTED, 'trae'],
    [added, ALL_FAMILIES, FAMILY_REASON.ADDED_UNATTRIBUTED, 'qoder'],
  ]) {
    const r = reconcileWith({
      derivedNames: names, baselineNames, currentNames: names,
      changedPaths: CONTENT_ONLY_CHANGE, minimum: 18,
    });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, [{ code, family }]);
  }
});

test('an add and a drop together are permitted when attributed', () => {
  const swapped = [...ALL_FAMILIES.filter((n) => n !== 'trae'), 'qoder'];
  const r = reconcileWith({
    derivedNames: swapped,
    baselineNames: ALL_FAMILIES,
    currentNames: swapped,
    changedPaths: REGISTRY_CHANGE,
  });
  assert.deepEqual(r, { ok: true, errors: [] });
});

test('an EQUAL-COUNT membership swap is caught in both directions', () => {
  // 19 in, 19 out — invisible to any count-based check. This is why the contract is
  // set-based rather than numeric.
  const swapped = [...ALL_FAMILIES.filter((n) => n !== 'trae'), 'qoder'];
  const r = reconcileWith({
    derivedNames: swapped,
    baselineNames: ALL_FAMILIES,
    currentNames: swapped,
    changedPaths: CONTENT_ONLY_CHANGE,
  });
  assert.equal(swapped.length, ALL_FAMILIES.length, 'the swap must leave the totals equal');
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.slice().sort((a, b) => a.code.localeCompare(b.code)), [
    { code: FAMILY_REASON.ADDED_UNATTRIBUTED, family: 'qoder' },
    { code: FAMILY_REASON.DROPPED_UNATTRIBUTED, family: 'trae' },
  ]);
});

// ── Single-tree drift ────────────────────────────────────────────────────────

test('rejects a fixture with no registered runtime, naming it', () => {
  const r = reconcileWith({ fixtureNames: [...ALL_FAMILIES, 'ghost'] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [{ code: FAMILY_REASON.FIXTURE_WITHOUT_RUNTIME, family: 'ghost' }]);
});

test('rejects a registered runtime with no fixture, naming it', () => {
  const r = reconcileWith({
    derivedNames: [...ALL_FAMILIES, 'qoder'],
    fixtureNames: ALL_FAMILIES,
    baselineNames: [...ALL_FAMILIES, 'qoder'],
    currentNames: [...ALL_FAMILIES, 'qoder'],
    changedPaths: REGISTRY_CHANGE,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [{ code: FAMILY_REASON.RUNTIME_WITHOUT_FIXTURE, family: 'qoder' }]);
});

// ── The absolute floor: limit-1 / limit / limit+1 ────────────────────────────

test('floor is enforced at limit-1 / limit / limit+1', () => {
  const eighteen = ALL_FAMILIES.filter((n) => n !== 'trae');          // limit-1
  const twenty = [...ALL_FAMILIES, 'qoder'];                          // limit+1

  const below = reconcileWith({
    derivedNames: eighteen, baselineNames: eighteen, currentNames: eighteen,
  });
  assert.equal(below.ok, false);
  assert.ok(codesOf(below).includes(FAMILY_REASON.BELOW_FLOOR));

  assert.deepEqual(reconcileWith({}), { ok: true, errors: [] });      // limit == 19

  const above = reconcileWith({
    derivedNames: twenty, baselineNames: twenty, currentNames: twenty,
  });
  assert.deepEqual(above, { ok: true, errors: [] });
});

test('a uniformly shrunken universe fails on the floor', () => {
  // The Goodhart move the old literal permitted: drop a runtime AND its fixture together
  // and lower the constant, and 18 === 18 passes over a smaller world.
  const eighteen = ALL_FAMILIES.filter((n) => n !== 'trae');
  const r = reconcileWith({
    derivedNames: eighteen, fixtureNames: eighteen,
    baselineNames: eighteen, currentNames: eighteen,
    changedPaths: REGISTRY_CHANGE,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(codesOf(r), [FAMILY_REASON.BELOW_FLOOR]);
});

// ── #2086: claude-local is pinned by name on both sides ──────────────────────

test('a missing claude-local family is named on either side', () => {
  const noLocal = ALL_FAMILIES.filter((n) => n !== 'claude-local');
  const missingCurrent = reconcileWith({
    currentNames: noLocal, changedPaths: REGISTRY_CHANGE,
  });
  assert.ok(codesOf(missingCurrent).includes(FAMILY_REASON.MISSING_CLAUDE_LOCAL));

  const missingBaseline = reconcileWith({
    baselineNames: noLocal, changedPaths: REGISTRY_CHANGE,
  });
  assert.ok(codesOf(missingBaseline).includes(FAMILY_REASON.MISSING_CLAUDE_LOCAL));
});

// ── Hostile / malformed input: explicit failure, never a quiet ok ────────────

test('unusable baseline and current are rejected explicitly, not read as empty', () => {
  for (const bad of [null, undefined, [], 'nope', 0]) {
    const r = reconcileFamilies({
      derived: derivedOf(ALL_FAMILIES), fixtures: ALL_FAMILIES,
      baseline: bad, current: manifestsOf(ALL_FAMILIES), changedPaths: [],
    });
    assert.deepEqual(r, { ok: false, errors: [{ code: FAMILY_REASON.BASELINE_UNUSABLE }] });
  }
  for (const bad of [null, undefined, [], 'nope', 0]) {
    const r = reconcileFamilies({
      derived: derivedOf(ALL_FAMILIES), fixtures: ALL_FAMILIES,
      baseline: manifestsOf(ALL_FAMILIES), current: bad, changedPaths: [],
    });
    assert.deepEqual(r, { ok: false, errors: [{ code: FAMILY_REASON.CURRENT_UNUSABLE }] });
  }
});

test('a non-array changedPaths is an explicit error, never a silent "no registry change"', () => {
  for (const bad of [null, undefined, 'tests/helpers/install-shared.cjs', {}, 7]) {
    const r = reconcileWith({ changedPaths: bad });
    assert.deepEqual(r, { ok: false, errors: [{ code: FAMILY_REASON.BAD_CHANGED_PATHS }] });
  }
});

test('malformed derived and fixtures inputs fail with a verdict, not a TypeError', () => {
  // Every input is gated. An unhandled throw here would read as an infrastructure fault
  // rather than a gate verdict, which is how a propagation check goes quiet.
  for (const bad of [null, undefined, 'nope', {}, [{ nope: 1 }], [null]]) {
    const r = reconcileFamilies({
      derived: bad, fixtures: ALL_FAMILIES,
      baseline: manifestsOf(ALL_FAMILIES), current: manifestsOf(ALL_FAMILIES),
      changedPaths: [],
    });
    assert.deepEqual(r, { ok: false, errors: [{ code: FAMILY_REASON.DERIVED_UNUSABLE }] });
  }
  for (const bad of [null, undefined, 'nope', {}, [1], [null]]) {
    const r = reconcileFamilies({
      derived: derivedOf(ALL_FAMILIES), fixtures: bad,
      baseline: manifestsOf(ALL_FAMILIES), current: manifestsOf(ALL_FAMILIES),
      changedPaths: [],
    });
    assert.deepEqual(r, { ok: false, errors: [{ code: FAMILY_REASON.FIXTURES_UNUSABLE }] });
  }
});

// ── Registry attribution ─────────────────────────────────────────────────────

test('each registry-signal path independently attributes a family change', () => {
  for (const p of [...REGISTRY_SIGNAL_PATHS, 'capabilities/qoder/capability.json']) {
    assert.equal(touchesRuntimeRegistry([p]), true, `${p} should attribute`);
  }
  // Narrow on purpose: surfaces that merely accompany a runtime addition must NOT
  // excuse an unattributed family delta.
  for (const p of ['src/runtime-name-policy.cts', 'gsd-core/bin/lib/capability-registry.cjs']) {
    assert.equal(touchesRuntimeRegistry([p]), false, `${p} must NOT attribute on its own`);
  }
});

test('backslash-separated registry paths normalize unconditionally', () => {
  // Path separators normalize on every platform — backslash paths arrive on Linux too.
  assert.equal(touchesRuntimeRegistry(['tests\\helpers\\install-shared.cjs']), true);
  assert.equal(touchesRuntimeRegistry(['capabilities\\qoder\\capability.json']), true);
});

test('near-miss paths do not attribute a family change', () => {
  for (const p of [
    'capabilities/qoder/other.json',
    'capabilities/capability.json',
    'tests/helpers/install-shared.cjs.bak',
    'docs/tests/helpers/install-shared.cjs',
    'gsd-core/workflows/plan-phase.md',
  ]) {
    assert.equal(touchesRuntimeRegistry([p]), false, `${p} should NOT attribute`);
  }
  assert.equal(touchesRuntimeRegistry([]), false);
});

// ── The baseline must come from the REF, not from HEAD's registry ────────────

test('baseline families are enumerated from the ref, not from the current registry', (t) => {
  // Regression: enumerating the baseline from MANIFEST_FAMILIES (imported at module load,
  // so it describes PR HEAD) makes a REMOVED runtime invisible — the name is already gone
  // from the current registry, so the base ref is never asked for it, and the dropped-
  // family check can never fire in production even though its unit tests pass.
  //
  // Built as its own git repo rather than reaching for this repo's history. The gsd-test
  // runner shallow-clones base+head, so `rev-list --max-parents=0` there returns the
  // GRAFTED boundary commit — a recent one carrying every fixture — not a true root. (This
  // repo also has two root commits locally.) A history-dependent assertion passes on a full
  // clone and fails in the runner, which is exactly what it did.
  const repo = createTempDir('emitted-baseline-ref');
  t.after(() => cleanup(repo));
  // No `safeDirArgs` needed here (unlike the #2767 fix above): `repo` is a directory
  // this same process just created with `mkdtempSync` + `git init`, so its owner is
  // always the uid running the test regardless of container — it is never the
  // externally-mounted repo path the dubious-ownership check reacts to.
  const run = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: FRESH_FIXTURE_GIT_TIMEOUT_MS });

  run('init', '--quiet', '-b', 'main');
  run('config', 'user.email', 'test@example.invalid');
  run('config', 'user.name', 'Test');
  const fixtureDir = path.join(repo, ...'tests/fixtures/golden-install-parity'.split('/'));
  fs.mkdirSync(fixtureDir, { recursive: true });

  // Deliberately includes a family that is NOT in today's registry. This is the real
  // discriminator: a registry-derived implementation can never report it, because the name
  // does not exist in MANIFEST_FAMILIES — which is precisely how a REMOVED runtime went
  // invisible and made the dropped-family check unreachable in production.
  const atRefOnly = 'zzz-retired-runtime';
  const committed = ['claude', 'claude-local', atRefOnly];
  for (const name of committed) {
    fs.writeFileSync(path.join(fixtureDir, `${name}.json`), JSON.stringify({ 'a/b': 'hash' }));
  }
  run('add', '-A');
  run('commit', '--quiet', '-m', 'fixtures');

  assert.ok(
    !ALL_FAMILIES.includes(atRefOnly),
    'the probe family must be absent from the current registry for this test to discriminate',
  );
  assert.deepEqual(
    baselineFamilyNamesAtRef('HEAD', { cwd: repo }).slice().sort(),
    committed.slice().sort(),
    'the baseline must report what the REF carries, including a family the current registry lacks',
  );

  // A ref that cannot be resolved yields nothing rather than throwing, which is the
  // post-cutover signal to fall back to resolveBaseline's cache path.
  assert.deepEqual(baselineFamilyNamesAtRef('refs/heads/no-such-ref-2723', { cwd: repo }), []);

  // Deliberately NOT asserted against the ambient checkout. Reading this repo's own HEAD is
  // not guaranteed inside the runner container — it returned [] there, which is this
  // function's documented behavior when git cannot read the ref, not a defect. Asserting on
  // it tests the checkout rather than the code, and the temp repo above already proves the
  // property that matters: the family set follows the REF. The ambient path is covered by
  // the real-tree test, which skips explicitly when no base ref is resolvable.
  //
  // A git failure is never silently permissive downstream: baselineManifestsAtRef returns
  // null on an empty family set, and the real-tree test asserts the baseline is non-empty.
});

// ── Independence / purity ────────────────────────────────────────────────────

test('reconciliation is pure across repeated calls', () => {
  const args = {
    derivedNames: [...ALL_FAMILIES, 'qoder'],
    baselineNames: ALL_FAMILIES,
    currentNames: [...ALL_FAMILIES, 'qoder'],
    changedPaths: CONTENT_ONLY_CHANGE,
  };
  assert.deepEqual(reconcileWith(args), reconcileWith(args));
});

// ── Property: the reported delta is exactly the set difference ───────────────

test('property: reported added/dropped are exactly the set differences', () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.string({ minLength: 1, maxLength: 6 }).filter((s) => !/^\s*$/.test(s)), { minLength: 0, maxLength: 5 }),
      fc.uniqueArray(fc.integer({ min: 0, max: ALL_FAMILIES.length - 2 }), { minLength: 0, maxLength: 4 }),
      (rawAdds, dropIdx) => {
        const added = rawAdds.filter((s) => !ALL_FAMILIES.includes(s));
        // never drop claude-local: it has its own dedicated assertion
        const dropped = dropIdx
          .map((i) => ALL_FAMILIES[i])
          .filter((n) => n !== 'claude-local');
        const current = [...ALL_FAMILIES.filter((n) => !dropped.includes(n)), ...added];

        const r = reconcileFamilies({
          derived: derivedOf(current),
          fixtures: current,
          baseline: manifestsOf(ALL_FAMILIES),
          current: manifestsOf(current),
          changedPaths: CONTENT_ONLY_CHANGE,
          minimum: 0,
        });

        const reportedAdded = r.errors
          .filter((e) => e.code === FAMILY_REASON.ADDED_UNATTRIBUTED).map((e) => e.family).sort();
        const reportedDropped = r.errors
          .filter((e) => e.code === FAMILY_REASON.DROPPED_UNATTRIBUTED).map((e) => e.family).sort();

        assert.deepEqual(reportedAdded, [...new Set(added)].sort());
        assert.deepEqual(reportedDropped, [...new Set(dropped)].sort());
        return true;
      },
    ),
    { numRuns: 200, seed: 2723 },
  );
});

// ── #5008: the baseline commit and the attribution range share ONE origin ────────
//
// The release finalize lane tests `release/X.Y.Z` as is, never merged onto `next`. When
// `next` advanced between `create` and `finalize` (#4937 landed in between for v1.15.0),
// the real-tree test built its baseline at the `next` TIP while `resolveChangedPaths`
// and `readAckTrailers` measure from the merge-base — so #4937's regenerated
// `scripts/lib/platform-conformance-tier.generated.cjs` read as 19 unattributed emitted
// paths on a release branch that never touched it. These pin the commit the gate
// measures from against a real forked repo: a base that moved past the fork point by
// 0 / 1 / 2 commits must always yield the fork point.

/**
 * Hermetic git in a throwaway repo: fixed identity, no signing, no global hooks. Shares
 * `FRESH_FIXTURE_GIT_TIMEOUT_MS` with the other from-scratch git fixtures in this file
 * rather than introducing a second timeout constant for the identical shape.
 *
 * `date` (git's `<unix-seconds> +0000` form) pins both the author and committer date of
 * the commit `args` creates, through `isolatedEnv` with the fixture dir as HOME. Only a
 * fixture whose meaning depends on commit-date order passes it (the stacked-PR row
 * below); every other call keeps the inherited env.
 */
function gitFixture(cwd, args, { date } = {}) {
  const env = date === undefined
    ? undefined
    : isolatedEnv({ home: cwd, override: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return execFileSync('git', [
    '-c', 'user.name=gsd-test', '-c', 'user.email=gsd-test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    ...safeDirArgs(cwd), ...args,
  ], { cwd, env, encoding: 'utf8', timeout: FRESH_FIXTURE_GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * `next` @ fork -> `release` adds release-only.txt -> `next` advances `baseAdvance`
 * commits, each rewriting shared.txt. HEAD is left on `release`.
 */
function makeForkedRepo(baseAdvance) {
  const root = createTempDir('gsd-5008-merge-base-');
  gitFixture(root, ['init', '-q', '-b', 'next']);
  fs.writeFileSync(path.join(root, 'shared.txt'), 'v0\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'fork point']);
  const forkSha = gitFixture(root, ['rev-parse', 'HEAD']);

  gitFixture(root, ['checkout', '-q', '-b', 'release']);
  fs.writeFileSync(path.join(root, 'release-only.txt'), 'release\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'release-only change']);

  gitFixture(root, ['checkout', '-q', 'next']);
  for (let i = 1; i <= baseAdvance; i++) {
    fs.writeFileSync(path.join(root, 'shared.txt'), `v${i}\n`);
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', `next-only change ${i}`]);
  }
  const tipSha = gitFixture(root, ['rev-parse', 'HEAD']);
  gitFixture(root, ['checkout', '-q', 'release']);
  return { root, forkSha, tipSha };
}

// The feature starts at upstream's newer tip; the fork's origin stays behind.
function makeRemoteBaseRepo(t, { origin = true, upstream = true } = {}) {
  const fixture = makeForkedRepo(1);
  const { root, forkSha, tipSha } = fixture;
  t.after(() => cleanup(root));
  if (origin) gitFixture(root, ['update-ref', 'refs/remotes/origin/next', forkSha]);
  if (upstream) gitFixture(root, ['update-ref', 'refs/remotes/upstream/next', tipSha]);
  gitFixture(root, ['checkout', '-q', '-b', 'feature', tipSha]);
  gitFixture(root, ['branch', '-D', 'next']);
  return fixture;
}

test('#5187: an unpinned fork uses upstream/next instead of stale origin/next', (t) => {
  const { root, tipSha } = makeRemoteBaseRepo(t);
  assert.deepEqual(resolveBase({}, { cwd: root }), { ref: 'upstream/next', sha: tipSha });
  assert.deepEqual(resolveAttributionBase({}, { cwd: root }), {
    ref: 'upstream/next', tipSha, sha: tipSha,
  });
});

test('#5187: an origin-only clone still resolves origin/next', (t) => {
  const { root, forkSha } = makeRemoteBaseRepo(t, { upstream: false });
  assert.deepEqual(resolveBase({}, { cwd: root }), { ref: 'origin/next', sha: forkSha });
});

test('#5187: a checkout without base refs keeps the null result', (t) => {
  const { root } = makeRemoteBaseRepo(t, { origin: false, upstream: false });
  assert.equal(resolveBase({}, { cwd: root }), null);
  assert.equal(resolveAttributionBase({}, { cwd: root }), null);
});

test('#5187: an explicit pin takes precedence over CI and upstream refs', (t) => {
  const { root, forkSha } = makeRemoteBaseRepo(t);
  assert.deepEqual(resolveBase({ GSD_EMITTED_BASE: forkSha, GITHUB_BASE_REF: 'next' }, { cwd: root }), {
    ref: forkSha, sha: forkSha,
  });
});

test('#5187: the CI remote base takes precedence over upstream/next', (t) => {
  const { root, forkSha } = makeRemoteBaseRepo(t);
  assert.deepEqual(resolveBase({ GITHUB_BASE_REF: 'next' }, { cwd: root }), {
    ref: 'origin/next', sha: forkSha,
  });
});

test('#5187: the CI local base takes precedence over upstream/next', (t) => {
  const { root, forkSha } = makeRemoteBaseRepo(t, { origin: false });
  gitFixture(root, ['branch', 'ci-base', forkSha]);
  assert.deepEqual(resolveBase({ GITHUB_BASE_REF: 'ci-base' }, { cwd: root }), {
    ref: 'ci-base', sha: forkSha,
  });
});

for (const hasBase of [true, false]) {
  test(`#5187: ${hasBase ? 'failure' : 'skip'} output names the resolved base and GSD_EMITTED_BASE`, (t) => {
    const { root } = makeRemoteBaseRepo(t, { origin: hasBase, upstream: hasBase });
    const probe = path.join(root, 'base-output.test.cjs');
    fs.writeFileSync(probe, `
      const { test } = require('node:test');
      const assert = require('node:assert/strict');
      const { resolveAttributionBase } = require(${JSON.stringify(require.resolve('./helpers/emitted-runtime.cjs'))});
      test('attribution output probe', (t) => {
        const base = resolveAttributionBase({}, {
          cwd: __dirname, diagnostic: (message) => t.diagnostic(message),
        });
        if (!base) { t.skip('no base ref resolvable'); return; }
        assert.fail('forced attribution failure');
      });
    `);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.GSD_RUN_TESTS_LEDGER_FILE;
    delete env.GSD_RUN_TESTS_EVENTS_FILE;
    const result = runNode(['--test', '--test-reporter=tap', probe], {
      cwd: root, timeoutMs: FRESH_FIXTURE_GIT_TIMEOUT_MS,
      env,
    });
    assert.equal(result.outcome, OUTCOME.EXITED);
    assert.equal(result.exitCode, hasBase ? 1 : 0);
    assert.match(result.stdout, hasBase ? /resolved base: upstream\/next/ : /resolved base: none/);
    assert.match(result.stdout, /GSD_EMITTED_BASE=<ref\|sha>/);
    if (!hasBase) assert.match(result.stdout, /# skipped 1/);
  });
}

for (const baseAdvance of [0, 1, 2]) {
  test(`#5008: base advanced ${baseAdvance} commit(s) past the fork — the gate measures from the merge-base`, () => {
    const { root, forkSha, tipSha } = makeForkedRepo(baseAdvance);
    try {
      const r = resolveAttributionBase({ GSD_EMITTED_BASE: 'next' }, { cwd: root });
      assert.ok(r, 'a resolvable base ref must not take the skip path');
      assert.equal(r.ref, 'next');
      assert.equal(r.tipSha, tipSha, 'tipSha must still report the live base tip');
      assert.equal(r.sha, forkSha, 'the baseline commit must be the merge-base, never the base tip');
      assert.equal(r.sha === r.tipSha, baseAdvance === 0,
        'merge-base and tip coincide exactly when the base has not moved');

      // The invariant the real-tree gate depends on: the change range starting at r.sha
      // is exactly what HEAD did, and a base-only change is invisible from r.sha.
      assert.deepEqual(resolveChangedPaths('next', { cwd: root }), ['release-only.txt']);
      const headShared = gitFixture(root, ['show', 'HEAD:shared.txt']);
      assert.equal(gitFixture(root, ['show', `${r.sha}:shared.txt`]), headShared,
        'a path only the base changed must be identical between the baseline commit and HEAD');
      if (baseAdvance > 0) {
        // Proves the fixture exercises the defect: at the TIP, shared.txt moved while
        // resolveChangedPaths never lists it — the pre-fix unattributed-drift shape.
        assert.notEqual(gitFixture(root, ['show', `${r.tipSha}:shared.txt`]), headShared);
      }
    } finally {
      cleanup(root);
    }
  });
}

test('#5008: no resolvable base ref still returns null (explicit-skip path preserved)', () => {
  const root = createTempDir('gsd-5008-no-base-');
  try {
    gitFixture(root, ['init', '-q', '-b', 'trunk']);
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', 'only commit']);
    assert.equal(resolveAttributionBase({}, { cwd: root }), null);
  } finally {
    cleanup(root);
  }
});

test('#5008: an option-shaped base candidate is skipped, never passed to git', () => {
  const { root, forkSha } = makeForkedRepo(1);
  try {
    // '-next' is skipped; resolution falls through to the literal 'next' candidate.
    const r = resolveAttributionBase({ GSD_EMITTED_BASE: '-next' }, { cwd: root });
    assert.equal(r.ref, 'next');
    assert.equal(r.sha, forkSha);
  } finally {
    cleanup(root);
  }
});

test('#5008: unrelated histories throw — never a silent fallback to the base tip', () => {
  const root = createTempDir('gsd-5008-unrelated-');
  try {
    gitFixture(root, ['init', '-q', '-b', 'release']);
    fs.writeFileSync(path.join(root, 'r.txt'), 'r\n');
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', 'release root']);
    gitFixture(root, ['checkout', '-q', '--orphan', 'next']);
    fs.writeFileSync(path.join(root, 'n.txt'), 'n\n');
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', 'unrelated next root']);
    gitFixture(root, ['checkout', '-q', 'release']);
    assert.throws(
      () => resolveAttributionBase({ GSD_EMITTED_BASE: 'next' }, { cwd: root }),
      /could not resolve the merge-base of "next" and HEAD/,
    );
  } finally {
    cleanup(root);
  }
});

test('#5008: every differential input is pinned to the merge-base, never the tip', () => {
  // Proves the WIRING, not just resolveAttributionBase's own arithmetic: the baseline's
  // expectedSha, the changed-path range, and the build-fallback ref must all land on the
  // SAME merge-base sha `resolveAttributionBase` returned — never the (possibly newer)
  // base tip — or the real-tree caller's #5008 fix could silently regress behind this
  // untested seam.
  const { root, forkSha, tipSha } = makeForkedRepo(2);
  try {
    assert.notEqual(forkSha, tipSha, 'the fixture must actually advance the base past the fork for this test to be non-vacuous');

    const base = resolveAttributionBase({ GSD_EMITTED_BASE: 'next' }, { cwd: root });
    assert.equal(base.sha, forkSha);

    const buildCalls = [];
    const buildSpy = (ref, o) => {
      buildCalls.push({ ref, cwd: o && o.cwd });
      return {};
    };
    const resolveCalls = [];
    const resolveSpy = (opts) => {
      resolveCalls.push(opts);
      // Exercise the injected buildFallback exactly as the real caller would on a
      // cache miss, so buildSpy's own assertions below are meaningful.
      opts.buildFallback();
      return { ok: true, via: 'build', baseline: {} };
    };

    const { resolvedBaseline, changedPaths, ack } = resolveAttributionInputs(base, {
      cwd: root,
      resolveBaselineFn: resolveSpy,
      buildBaselineFn: buildSpy,
      readJson: () => null,
    });

    assert.equal(resolveCalls.length, 1);
    assert.equal(resolveCalls[0].expectedSha, forkSha, 'the baseline must be resolved against the merge-base, not the tip');

    assert.equal(buildCalls.length, 1, 'the build fallback must run exactly once');
    assert.equal(buildCalls[0].ref, forkSha, 'the build fallback must build AT the merge-base, not the tip');
    assert.equal(buildCalls[0].cwd, root);

    assert.deepEqual(changedPaths, ['release-only.txt'], 'the changed-path range must be measured from the merge-base');

    assert.deepEqual([...ack.hash.entries()], [], 'the fixture commits carry no ack trailers');
    assert.deepEqual([...ack.growth.entries()], []);
    assert.deepEqual(ack.errors, [], 'a clean range must report zero trailer errors');

    assert.equal(resolvedBaseline.ok, true);
    assert.equal(resolvedBaseline.via, 'build');
  } finally {
    cleanup(root);
  }
});

// A pull_request run checks out GitHub's merge ref (refs/pull/N/merge), which GitHub
// builds on the base tip it last saw, while `pull_request.base.sha` (the job's
// GSD_EMITTED_BASE pin) can be older. The "Rebase check" merge of that older sha is then
// a no-op, so `merge-base(pin, HEAD)` is the old sha and the measured range sweeps in
// base-branch commits the PR never authored, with their ack trailers (PR #5119, run
// 40129863190: 34 `next` commits, four keys "declared twice"). The fixture is that shape:
// B0 = the stale pin, B1/B2 = base-only commits declaring one key with two reasons,
// M = merge(B2 <- PR head) with B2 as its first parent, checked out detached.
function makeStalePinMergeRefRepo(t) {
  const root = createTempDir('gsd-stale-pin-merge-ref-');
  t.after(() => cleanup(root));
  gitFixture(root, ['init', '-q', '-b', 'next']);
  fs.writeFileSync(path.join(root, 'shared.txt'), 'v0\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'B0: the base sha the PR event recorded']);
  const b0 = gitFixture(root, ['rev-parse', 'HEAD']);

  gitFixture(root, ['checkout', '-q', '-b', 'pr']);
  fs.writeFileSync(path.join(root, 'pr-only.txt'), 'pr\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'the PR\'s own change']);

  gitFixture(root, ['checkout', '-q', 'next']);
  for (const [i, reason] of [[1, 'first reason'], [2, 'a different reason']]) {
    fs.writeFileSync(path.join(root, 'shared.txt'), `v${i}\n`);
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', `B${i}: base-only change`, '-m',
      `Emitted-Drift-Ack-Growth: verify-work.md — ${reason}`]);
  }
  const b2 = gitFixture(root, ['rev-parse', 'HEAD']);

  // What actions/checkout leaves on a pull_request run: the merge ref detached, the
  // base branch only as a remote-tracking ref, no local branch of that name.
  gitFixture(root, ['checkout', '-q', '--detach', b2]);
  gitFixture(root, ['merge', '-q', '--no-ff', '--no-edit', 'pr']);
  const mergeRef = gitFixture(root, ['rev-parse', 'HEAD']);
  gitFixture(root, ['update-ref', 'refs/remotes/origin/next', b2]);
  gitFixture(root, ['branch', '-q', '-D', 'next']);
  return { root, b0, b2, mergeRef };
}

test('a stale pull_request base pin measures from the newest base commit the merge ref contains', (t) => {
  const { root, b0, b2, mergeRef } = makeStalePinMergeRefRepo(t);
  assert.equal(gitFixture(root, ['rev-parse', `${mergeRef}^1`]), b2, 'fixture: the merge ref is built on B2');

  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' }, { cwd: root });
  assert.equal(base.sha, b2,
    'the attribution base must be the newest base-branch commit HEAD contains (B2), not the stale pin (B0)');

  // The #5008 single-origin wiring: the changed-path range and the ack-trailer range both
  // move with the base, so neither sees the base-only commits.
  const { changedPaths, ack } = resolveAttributionInputs(base, {
    cwd: root,
    resolveBaselineFn: () => ({ ok: true, via: 'build', baseline: {} }),
    readJson: () => null,
  });
  assert.deepEqual(changedPaths, ['pr-only.txt'], 'only the PR\'s own path may be in the changed set');
  assert.deepEqual(ack.errors, [], 'base-only trailers must not reach the PR\'s ack range');
  assert.deepEqual([...ack.growth.entries()], []);
});

test('the base advance is bounded: the pin holds off the PR lane, and a base tip HEAD lacks never counts', (t) => {
  const { root, b0, b2 } = makeStalePinMergeRefRepo(t);

  // No GITHUB_BASE_REF (a local run, a release lane, merge_group): the pin is the base.
  assert.equal(resolveAttributionBase({ GSD_EMITTED_BASE: b0 }, { cwd: root }).sha, b0,
    'without GITHUB_BASE_REF the explicit pin must be honored as is');

  // The base branch advancing mid-run (a commit HEAD does not contain) cannot move it.
  gitFixture(root, ['checkout', '-q', '-b', 'later', b2]);
  fs.writeFileSync(path.join(root, 'shared.txt'), 'v3\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'B3: lands on next after the merge ref was built']);
  const b3 = gitFixture(root, ['rev-parse', 'HEAD']);
  gitFixture(root, ['checkout', '-q', '-']);
  gitFixture(root, ['update-ref', 'refs/remotes/origin/next', b3]);
  assert.equal(resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' }, { cwd: root }).sha, b2,
    'a base commit HEAD does not contain must never become the attribution base');

  // A remote-tracking ref that does not resolve leaves the pin's merge-base in place.
  assert.equal(resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'no-such-branch' }, { cwd: root }).sha, b0);
});

test('the base advance never moves below the pin when the base-branch ref is older than it', (t) => {
  const { root, b0, b2, mergeRef } = makeStalePinMergeRefRepo(t);
  // origin/next behind the pin: the pin's merge-base is newer, so it holds.
  gitFixture(root, ['update-ref', 'refs/remotes/origin/next', b0]);
  const messages = [];
  assert.equal(resolveAttributionBase({ GSD_EMITTED_BASE: b2, GITHUB_BASE_REF: 'next' },
    { cwd: root, diagnostic: (m) => messages.push(m) }).sha, b2,
  'an origin ref older than the pin must not pull the attribution base backwards');
  assert.equal(gitFixture(root, ['rev-parse', 'HEAD']), mergeRef, 'fixture: HEAD stays the merge ref');
  // The floor is kept on purpose, and the skip says so, naming both shas.
  assert.equal(messages.length, 2, `the resolved-base line plus exactly one kept-floor line: ${messages.join(' | ')}`);
  const kept = messages[1];
  assert.match(kept, /does not descend from it/);
  assert.ok(kept.includes(b2), `the kept-floor line must name the pin's merge-base ${b2}: ${kept}`);
  assert.ok(kept.includes(b0), `the kept-floor line must name the origin/next commit ${b0}: ${kept}`);
  assert.ok(!messages.some((m) => m.includes('measuring from')), 'no advance diagnostic when the floor is kept');
});

test('a base-branch ref on an unrelated history keeps the pin and reports the failed lookup', (t) => {
  const { root, b0, mergeRef } = makeStalePinMergeRefRepo(t);
  // origin/next on an orphan history: `git merge-base <orphan> HEAD` exits 1 (no common ancestor).
  gitFixture(root, ['checkout', '-q', '--orphan', 'unrelated']);
  gitFixture(root, ['rm', '-rq', '--cached', '.']);
  fs.writeFileSync(path.join(root, 'orphan.txt'), 'orphan\n');
  gitFixture(root, ['add', 'orphan.txt']);
  gitFixture(root, ['commit', '-q', '-m', 'an unrelated root']);
  const orphan = gitFixture(root, ['rev-parse', 'HEAD']);
  gitFixture(root, ['checkout', '-q', '-f', '--detach', mergeRef]);
  gitFixture(root, ['update-ref', 'refs/remotes/origin/next', orphan]);
  assert.throws(() => gitFixture(root, ['merge-base', orphan, 'HEAD']),
    (err) => err.status === 1, 'fixture: merge-base must exit 1 on unrelated histories');

  const messages = [];
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' },
    { cwd: root, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, b0, 'an unrelated origin/next must keep the pin\'s merge-base');
  assert.equal(messages.length, 2, `the resolved-base line plus exactly one kept-floor line: ${messages.join(' | ')}`);
  assert.match(messages[1], /keeping the pin's merge-base/);
  assert.ok(messages[1].includes(b0), `the kept-floor line must name the pin's merge-base ${b0}: ${messages[1]}`);
  assert.match(messages[1], /origin\/next/);
  assert.match(messages[1], /failed/);
  // The failing command is the relatedness check itself, not a later step of the walk.
  assert.ok(messages[1].includes(`merge-base ${orphan} HEAD`),
    `the failed line must name the relatedness check \`merge-base ${orphan} HEAD\`: ${messages[1]}`);
});

// Fresh review case (f): origin/next's first-parent chain is rooted at R1, outside the floor's
// history, which joined `next` only through a second-parent merge J = merge(A1 <- C1). HEAD is
// a PR on C1 and contains no commit of that chain, so the walk ends at the root R1, which has
// no first parent. That is "no chain commit is in HEAD", not a git failure: the floor is kept
// and the line must say so truthfully.
test('a first-parent chain rooted outside HEAD keeps the pin and says no base commit is in HEAD', (t) => {
  const root = createTempDir('gsd-rooted-chain-');
  t.after(() => cleanup(root));
  const commit = (file, body, message) => {
    fs.writeFileSync(path.join(root, file), body);
    gitFixture(root, ['add', file]);
    gitFixture(root, ['commit', '-q', '-m', message]);
    return gitFixture(root, ['rev-parse', 'HEAD']);
  };
  gitFixture(root, ['init', '-q', '-b', 'next']);
  const r1 = commit('a.txt', 'r1\n', 'R1: next\'s first-parent root');
  commit('a.txt', 'a1\n', 'A1');
  gitFixture(root, ['checkout', '-q', '--orphan', 'other']);
  gitFixture(root, ['rm', '-rq', '--cached', '.']);
  commit('c.txt', 'r2\n', 'R2: a second root');
  const c1 = commit('c.txt', 'c1\n', 'C1: the pin');
  gitFixture(root, ['checkout', '-q', '-b', 'pr']);
  commit('p.txt', 'p\n', 'PR on C1');
  gitFixture(root, ['checkout', '-q', '-f', 'next']);
  gitFixture(root, ['merge', '-q', '--no-ff', '--no-edit', '--allow-unrelated-histories', 'other']);
  const tip = commit('a.txt', 'b\n', 'B: next after J');
  gitFixture(root, ['checkout', '-q', '-f', '--detach', 'pr']);
  gitFixture(root, ['update-ref', 'refs/remotes/origin/next', tip]);
  gitFixture(root, ['branch', '-q', '-D', 'next', 'other', 'pr']);
  assert.deepEqual(
    gitFixture(root, ['rev-list', '--first-parent', tip, `^${c1}`]).split('\n').at(-1), r1,
    'fixture: the walk above the floor must end at the root R1');

  const messages = [];
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: c1, GITHUB_BASE_REF: 'next' },
    { cwd: root, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, c1, 'the pin\'s merge-base must be kept');
  assert.equal(messages.length, 2, `the resolved-base line plus exactly one kept-floor line: ${messages.join(' | ')}`);
  assert.ok(messages[1].includes(c1), `the kept-floor line must name the pin's merge-base ${c1}: ${messages[1]}`);
  assert.match(messages[1], /no origin\/next first-parent commit is in HEAD/);
  assert.doesNotMatch(messages[1], /failed/, 'no git command failed, so the line must not say one did');
});

// Re-review (b80a5ce1a) Minor 1: the walk's fallthrough. The pin B0 is the merged base and
// origin/next has since gained a commit HEAD lacks, landed either as a merge M = merge(B0 <- S)
// or as a plain commit B1. Nothing listed above the floor is in HEAD, so the newest contained
// chain commit is the FIRST parent of the oldest listed one, B0. Taking any other parent (S,
// which HEAD lacks) would break "never lands on a commit HEAD lacks".
for (const landed of ['a merge commit', 'a plain commit']) {
  test(`a merged-base pin is kept silently when origin/next gained ${landed} HEAD lacks`, (t) => {
    const root = createTempDir('gsd-fallthrough-first-parent-');
    t.after(() => cleanup(root));
    const commit = (file, body, message) => {
      fs.writeFileSync(path.join(root, file), body);
      gitFixture(root, ['add', file]);
      gitFixture(root, ['commit', '-q', '-m', message]);
      return gitFixture(root, ['rev-parse', 'HEAD']);
    };
    gitFixture(root, ['init', '-q', '-b', 'next']);
    const b0 = commit('a.txt', 'b0\n', 'B0: the pin, which the merge ref is built on');
    gitFixture(root, ['checkout', '-q', '-b', 'pr']);
    commit('p.txt', 'p\n', 'P: the PR');
    gitFixture(root, ['checkout', '-q', '--detach', b0]);
    gitFixture(root, ['merge', '-q', '--no-ff', '--no-edit', 'pr']);
    const mergeRef = gitFixture(root, ['rev-parse', 'HEAD']);
    gitFixture(root, ['checkout', '-q', 'next']);
    let side = null;
    if (landed === 'a merge commit') {
      gitFixture(root, ['checkout', '-q', '-b', 'side', b0]);
      side = commit('s.txt', 's\n', 'S: a side commit');
      gitFixture(root, ['checkout', '-q', 'next']);
      gitFixture(root, ['merge', '-q', '--no-ff', '--no-edit', 'side']);
    } else {
      commit('a.txt', 'b1\n', 'B1: lands after the merge ref was built');
    }
    const tip = gitFixture(root, ['rev-parse', 'HEAD']);
    gitFixture(root, ['checkout', '-q', '--detach', mergeRef]);
    gitFixture(root, ['update-ref', 'refs/remotes/origin/next', tip]);

    const messages = [];
    const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' },
      { cwd: root, diagnostic: (m) => messages.push(m) });
    assert.equal(base.sha, b0,
      `the pin B0 must be kept${side ? `, never the side commit S ${side} that HEAD lacks` : ''}`);
    assert.equal(messages.length, 1, `only the resolved-base line is expected: ${messages.join(' | ')}`);
  });
}

// Re-review (b80a5ce1a) Nit 1: a shallow clone. origin/next is T = commit(parents B1, B0),
// so the relatedness check finds B0 through T's second parent, and nothing listed above the
// floor B0 (T, B1) is in HEAD = merge(B0 <- P). Cloned with --depth 2, B1 is a shallow
// boundary: `rev-list --parents` reports it as a root, but its real first parent is B0, the
// floor. Read from the raw commit, the walk keeps B0 silently instead of reporting a root.
test('a shallow boundary is not mistaken for a root: the real first parent keeps the pin silently', (t) => {
  const work = createTempDir('gsd-shallow-boundary-');
  t.after(() => cleanup(work));
  const src = path.join(work, 'src');
  fs.mkdirSync(src);
  const commit = (file, body, message) => {
    fs.writeFileSync(path.join(src, file), body);
    gitFixture(src, ['add', file]);
    gitFixture(src, ['commit', '-q', '-m', message]);
    return gitFixture(src, ['rev-parse', 'HEAD']);
  };
  gitFixture(src, ['init', '-q', '-b', 'next']);
  const b0 = commit('a.txt', 'b0\n', 'B0: the pin');
  gitFixture(src, ['checkout', '-q', '-b', 'pr']);
  commit('p.txt', 'p\n', 'P: the PR');
  gitFixture(src, ['checkout', '-q', '--detach', b0]);
  gitFixture(src, ['merge', '-q', '--no-ff', '--no-edit', 'pr']);
  gitFixture(src, ['branch', '-q', 'mergeref']);
  gitFixture(src, ['checkout', '-q', 'next']);
  const b1 = commit('a.txt', 'b1\n', 'B1: lands after the merge ref was built');
  const tip = gitFixture(src, ['commit-tree', `${b1}^{tree}`, '-p', b1, '-p', b0, '-m', 'T: next, joined to B0 again']);
  gitFixture(src, ['update-ref', 'refs/heads/next', tip]);

  const clone = path.join(work, 'clone');
  gitFixture(work, ['clone', '-q', '--depth', '2', '--no-single-branch', `file://${src}`, clone]);
  gitFixture(clone, ['checkout', '-q', '--detach', 'refs/remotes/origin/mergeref']);
  assert.equal(gitFixture(clone, ['rev-list', '--parents', '-n', '1', b1]), b1,
    'fixture: in the shallow clone rev-list must report B1 as a root (a graft)');

  const messages = [];
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' },
    { cwd: clone, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, b0, 'the pin B0 must be kept');
  assert.equal(messages.length, 1, `only the resolved-base line is expected: ${messages.join(' | ')}`);
});

// Final re-review (3b73800e0) Major 1: a shallow boundary whose real first parent is PRESENT
// but not in HEAD. `next` is B0 <- P <- B1, then T = commit(parents B1, B0); the merge ref is
// merge(B0 <- PR) and a branch x points at P. A --depth 2 clone of all branches fetches P
// through x but grafts B1 (its parent is cut), so nothing listed above the floor B0 is in HEAD
// and B1's raw first parent is P, which descends from B0 but HEAD lacks. The single advance
// postcondition (the chosen commit must be in HEAD) keeps the floor and says why.
test('a shallow boundary whose real parent HEAD lacks keeps the pin: an advance must land in HEAD', (t) => {
  const work = createTempDir('gsd-shallow-parent-outside-head-');
  t.after(() => cleanup(work));
  const src = path.join(work, 'src');
  fs.mkdirSync(src);
  const commit = (file, body, message) => {
    fs.writeFileSync(path.join(src, file), body);
    gitFixture(src, ['add', file]);
    gitFixture(src, ['commit', '-q', '-m', message]);
    return gitFixture(src, ['rev-parse', 'HEAD']);
  };
  gitFixture(src, ['init', '-q', '-b', 'next']);
  const b0 = commit('a.txt', 'b0\n', 'B0: the pin');
  gitFixture(src, ['checkout', '-q', '-b', 'pr']);
  commit('p.txt', 'p\n', 'PR: the PR');
  gitFixture(src, ['checkout', '-q', '--detach', b0]);
  gitFixture(src, ['merge', '-q', '--no-ff', '--no-edit', 'pr']);
  gitFixture(src, ['branch', '-q', 'mergeref']);
  gitFixture(src, ['checkout', '-q', 'next']);
  const pSha = commit('a.txt', 'P\n', 'P: lands after the merge ref was built');
  gitFixture(src, ['branch', '-q', 'x', pSha]);
  const b1 = commit('a.txt', 'b1\n', 'B1');
  const tip = gitFixture(src, ['commit-tree', `${b1}^{tree}`, '-p', b1, '-p', b0, '-m', 'T: next, joined to B0 again']);
  gitFixture(src, ['update-ref', 'refs/heads/next', tip]);

  const clone = path.join(work, 'clone');
  gitFixture(work, ['clone', '-q', '--depth', '2', '--no-single-branch', `file://${src}`, clone]);
  gitFixture(clone, ['checkout', '-q', '--detach', 'refs/remotes/origin/mergeref']);
  assert.equal(gitFixture(clone, ['rev-list', '--parents', '-n', '1', b1]), b1, 'fixture: B1 must be a shallow boundary');
  gitFixture(clone, ['cat-file', '-e', pSha]); // fixture: P is present (fetched through x)
  assert.throws(() => gitFixture(clone, ['merge-base', '--is-ancestor', pSha, 'HEAD']),
    (err) => err.status === 1, 'fixture: HEAD must not contain P');

  const messages = [];
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' },
    { cwd: clone, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, b0, `the pin B0 must be kept, never P ${pSha}, which HEAD lacks`);
  assert.equal(messages.length, 2, `the resolved-base line plus exactly one kept-floor line: ${messages.join(' | ')}`);
  assert.ok(messages[1].includes(pSha), `the kept-floor line must name P ${pSha}: ${messages[1]}`);
  assert.match(messages[1], /is not in HEAD/);
  assert.match(messages[1], /shallow/);
});

// A rooted chain (as in the row titled "a first-parent chain rooted outside HEAD ...") whose root R1 carries a decoy `parent <PR tip>` that
// git does not treat as a parent: in the commit MESSAGE, or as a stray header after
// `committer` (written with hash-object --literally). git reads parents only from the lines
// directly after `tree`, so R1 is a root and the floor is kept with the rooted-chain line.
for (const decoy of ['in its message', 'as a header after committer']) {
  test(`a root with a decoy parent line ${decoy} is still a root: the pin is kept`, (t) => {
    const root = createTempDir('gsd-decoy-parent-root-');
    t.after(() => cleanup(root));
    const commit = (file, body, message) => {
      fs.writeFileSync(path.join(root, file), body);
      gitFixture(root, ['add', file]);
      gitFixture(root, ['commit', '-q', '-m', message]);
      return gitFixture(root, ['rev-parse', 'HEAD']);
    };
    gitFixture(root, ['init', '-q', '-b', 'other']);
    commit('c.txt', 'r2\n', 'R2: a root');
    const c1 = commit('c.txt', 'c1\n', 'C1: the pin');
    const prTip = commit('p.txt', 'p\n', 'PR on C1');
    const tree = gitFixture(root, ['rev-parse', `${c1}^{tree}`]);
    let r1;
    if (decoy === 'in its message') {
      r1 = gitFixture(root, ['commit-tree', tree, '-m', 'R1: next\'s first-parent root', '-m', `parent ${prTip}`]);
    } else {
      const objectFile = path.join(root, '.git', 'r1-object');
      fs.writeFileSync(objectFile, `tree ${tree}\nauthor t <t@example.invalid> 1700000000 +0000\n` +
        `committer t <t@example.invalid> 1700000000 +0000\nparent ${prTip}\n\nR1: a stray parent header\n`);
      r1 = gitFixture(root, ['hash-object', '-t', 'commit', '-w', '--literally', objectFile]);
    }
    assert.equal(gitFixture(root, ['rev-list', '--parents', '-n', '1', r1]), r1, 'fixture: git must read R1 as a root');
    const a1 = gitFixture(root, ['commit-tree', tree, '-p', r1, '-m', 'A1']);
    const j = gitFixture(root, ['commit-tree', tree, '-p', a1, '-p', c1, '-m', 'J: next merges the C1 line']);
    const tip = gitFixture(root, ['commit-tree', tree, '-p', j, '-m', 'B: next']);
    gitFixture(root, ['checkout', '-q', '--detach', prTip]);
    gitFixture(root, ['update-ref', 'refs/remotes/origin/next', tip]);

    const messages = [];
    const base = resolveAttributionBase({ GSD_EMITTED_BASE: c1, GITHUB_BASE_REF: 'next' },
      { cwd: root, diagnostic: (m) => messages.push(m) });
    assert.equal(base.sha, c1, `the pin C1 must be kept, never the PR tip ${prTip}`);
    assert.equal(messages.length, 2, `the resolved-base line plus exactly one kept-floor line: ${messages.join(' | ')}`);
    assert.match(messages[1], /no origin\/next first-parent commit is in HEAD/);
    assert.ok(messages[1].includes(r1), `the kept-floor line must name the root R1 ${r1}: ${messages[1]}`);
  });
}

test('a pin that is already the merged base is kept and says nothing about an advance', (t) => {
  const { root, b2 } = makeStalePinMergeRefRepo(t);
  const messages = [];
  // origin/next is at B2, the pin's own merge-base (the usual PR-lane case). What this row
  // pins is the observable result: the base stays B2 and no advance diagnostic is emitted.
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b2, GITHUB_BASE_REF: 'next' },
    { cwd: root, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, b2, 'the pin must be kept when it is already the newest base commit HEAD contains');
  assert.equal(messages.length, 1, 'only the resolved-base line is expected; a second call would be an advance report');
  assert.match(messages[0], /emitted-attribution resolved base:/);
  assert.ok(!messages.some((m) => m.includes('measuring from')), 'no advance diagnostic when nothing advanced');
});

test('an advance reports itself and names both the pin\'s merge-base and the advanced sha', (t) => {
  const { root, b0, b2 } = makeStalePinMergeRefRepo(t);
  const messages = [];
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' },
    { cwd: root, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, b2);
  assert.equal(messages.length, 2, 'the resolved-base line plus exactly one advance line');
  const advance = messages[1];
  assert.ok(advance.includes(b0), `the advance line must name the pin's merge-base ${b0}: ${advance}`);
  assert.ok(advance.includes(b2), `the advance line must name the advanced sha ${b2}: ${advance}`);
  assert.match(advance, /measuring from/);
});

test('a base-branch ref that does not resolve says so instead of silently keeping the pin', (t) => {
  const { root, b0 } = makeStalePinMergeRefRepo(t);
  const messages = [];
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'no-such-branch' },
    { cwd: root, diagnostic: (m) => messages.push(m) });
  assert.equal(base.sha, b0, 'behavior is unchanged: the pin\'s merge-base is kept');
  assert.equal(messages.length, 2, 'the resolved-base line plus exactly one skipped-advance line');
  assert.match(messages[1], /origin\/no-such-branch/);
  assert.match(messages[1], /does not resolve/);
});

test('a genuine ack-trailer conflict in the PR\'s own commits still fails after the base advance', (t) => {
  const { root, b0, b2 } = makeStalePinMergeRefRepo(t);
  // Two PR-side commits on top of the merge ref declare one key with two reasons.
  for (const [i, reason] of [[1, 'pr reason one'], [2, 'pr reason two']]) {
    fs.writeFileSync(path.join(root, 'pr-only.txt'), `pr ${i}\n`);
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', `PR commit ${i}`, '-m',
      `Emitted-Drift-Ack-Growth: plan-phase.md — ${reason}`]);
  }
  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' }, { cwd: root });
  assert.equal(base.sha, b2);
  const { ack } = resolveAttributionInputs(base, {
    cwd: root,
    resolveBaselineFn: () => ({ ok: true, via: 'build', baseline: {} }),
    readJson: () => null,
  });
  assert.equal(ack.errors.length, 1, 'the PR\'s own conflicting trailers must still be reported');
  assert.match(ack.errors[0], /plan-phase\.md/);
  assert.match(ack.errors[0], /declared twice/);
});

// trek-e's stacked shape (PR #5871 review 5865033613, Major 2): an upper PR P stacked on
// a lower PR Q, both forked from the stale pin B0. `next` gains B1/B2 (base-only commits
// declaring one key with two reasons), GitHub builds P's merge ref on B2, and then Q lands
// on `next` as a merge commit N = merge(B2 <- Q) before the job checks out. Then
// `merge-base --all origin/next HEAD` is {Q, B2}: two best common ancestors, neither an
// ancestor of the other, whatever the dates. Which one plain `git merge-base` prints
// depends on commit-date order; Q is dated after B2, so it prints Q, the pick the pre-fix
// resolver used (the row asserts that, so a git tie-break change cannot silently stop the
// row from discriminating the old bug). Measuring from Q would sweep B1/B2 back into the range
// (Q..HEAD), which is #5797's symptom; the attribution base must be B2, the newest commit
// on origin/next's FIRST-PARENT chain that HEAD contains.
function makeStackedPrRepo(t) {
  const root = createTempDir('gsd-stacked-pr-merge-ref-');
  t.after(() => cleanup(root));
  const at = (offset) => ({ date: `${1_700_000_000 + offset} +0000` });
  const commit = (file, body, message, offset, trailer) => {
    fs.writeFileSync(path.join(root, file), body);
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m', message, ...(trailer ? ['-m', trailer] : [])], at(offset));
  };
  gitFixture(root, ['init', '-q', '-b', 'next']);
  commit('shared.txt', 'v0\n', 'B0: the base sha the PR event recorded', 0);
  const b0 = gitFixture(root, ['rev-parse', 'HEAD']);
  for (const [i, reason] of [[1, 'first reason'], [2, 'a different reason']]) {
    commit('shared.txt', `v${i}\n`, `B${i}: base-only change`, 10 * i,
      `Emitted-Drift-Ack-Growth: verify-work.md — ${reason}`);
  }
  const b2 = gitFixture(root, ['rev-parse', 'HEAD']);

  gitFixture(root, ['checkout', '-q', '-b', 'lower', b0]);
  commit('lower-pr.txt', 'q\n', 'Q: the lower PR', 30);
  const q = gitFixture(root, ['rev-parse', 'HEAD']);
  gitFixture(root, ['checkout', '-q', '-b', 'upper']);
  commit('upper-pr.txt', 'p\n', 'P: the upper PR, stacked on Q', 40);

  // GitHub builds P's merge ref on B2, the newest next it has seen ...
  gitFixture(root, ['checkout', '-q', '--detach', b2]);
  gitFixture(root, ['merge', '-q', '--no-ff', '--no-edit', 'upper'], at(50));
  const mergeRef = gitFixture(root, ['rev-parse', 'HEAD']);
  // ... and Q then lands on next as a merge commit, before this job checks out.
  gitFixture(root, ['checkout', '-q', 'next']);
  gitFixture(root, ['merge', '-q', '--no-ff', '--no-edit', 'lower'], at(60));
  const nextTip = gitFixture(root, ['rev-parse', 'HEAD']);
  gitFixture(root, ['checkout', '-q', '--detach', mergeRef]);
  gitFixture(root, ['update-ref', 'refs/remotes/origin/next', nextTip]);
  gitFixture(root, ['branch', '-q', '-D', 'next', 'lower', 'upper']);
  return { root, b0, b2, q, mergeRef, nextTip };
}

test('a stacked PR whose lower PR landed as a merge commit measures from the first-parent base, not the side merge-base', (t) => {
  const { root, b0, b2, q } = makeStackedPrRepo(t);
  assert.deepEqual(
    gitFixture(root, ['merge-base', '--all', 'refs/remotes/origin/next', 'HEAD']).split('\n').sort(),
    [b2, q].sort(),
    'fixture: origin/next and HEAD must have two best merge bases, Q and B2',
  );
  assert.equal(gitFixture(root, ['merge-base', 'refs/remotes/origin/next', 'HEAD']), q,
    'fixture: plain git merge-base must pick Q (dated after B2), the side merge-base the pre-fix resolver used');

  const base = resolveAttributionBase({ GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: 'next' }, { cwd: root });
  assert.equal(base.sha, b2,
    'the attribution base must be B2, the newest origin/next first-parent commit HEAD contains, ' +
    `not the side merge-base Q (${q})`);

  const { changedPaths, ack } = resolveAttributionInputs(base, {
    cwd: root,
    resolveBaselineFn: () => ({ ok: true, via: 'build', baseline: {} }),
    readJson: () => null,
  });
  assert.deepEqual([...changedPaths].sort(), ['lower-pr.txt', 'upper-pr.txt'],
    'only the stack\'s own paths may be in the changed set, never base-only shared.txt');
  assert.deepEqual(ack.errors, [], 'base-only trailers from B1/B2 must not reach the PR\'s ack range');
  assert.deepEqual([...ack.growth.entries()], []);

  // A current pin (B2) stays B2 and reports no advance: the base tip HEAD lacks (N) never counts.
  const messages = [];
  assert.equal(resolveAttributionBase({ GSD_EMITTED_BASE: b2, GITHUB_BASE_REF: 'next' },
    { cwd: root, diagnostic: (m) => messages.push(m) }).sha, b2);
  assert.ok(!messages.some((m) => m.includes('measuring from')), `no advance expected: ${messages.join(' | ')}`);
});

// ─── The real thing: the law, run against the actual tree ───────────────────
//
// Everything above exercises the pure law against synthetic input, which is what makes
// the acceptance criteria practical to assert at all. This block is what stops the
// phase from being interface-only: it builds the CURRENT emitted manifests for real
// (one installer spawn per runtime), resolves the BASELINE via `resolveBaseline()`,
// resolves the changed paths with real git, reads the real ack file, and runs the
// conservation law over all of it.
//
// Baseline source note (#2724, post-cutover): the committed golden fixtures this test
// used to read via `git show origin/next:<fixture>` are deleted. `resolveBaseline()`'s
// documented precedence takes over: `GSD_EMITTED_BASELINE` env (CI's PR-lane cache
// restore, keyed on the PR's base sha) -> the on-disk cache at
// `.gsd-cache/emitted-baseline.json` (populated by CI's push-to-next publish step,
// scripts/gen-emitted-baseline.cjs) -> an in-job build (a throwaway `git worktree`
// checked out at `base`, running the same script there — slow but never absent). Never
// the working-tree fixtures, which would be whatever this PR's author regenerated;
// comparing against those would be vacuous.

test('differential attribution over the real tree', { timeout: HEAVY_REAL_TREE_TEST_TIMEOUT_MS }, async (t) => {
  const resolved = resolveAttributionBase(process.env, { diagnostic: (message) => t.diagnostic(message) });
  if (process.platform === 'win32') {
    // Mirrors the golden harness: install output is platform-specific on Windows
    // (backslash paths), so parity is asserted on macOS + Linux. An explicit t.skip,
    // never a bare `return` — in node:test that would be a PASS (ADR-2719 §6).
    t.skip('emitted parity is asserted on macOS + Linux; Windows install output is platform-specific');
    return;
  }

  // hooks/dist is gitignored and built (DEFECT.HOOKS-DIST-SCOPED-CI): the scoped CI
  // lane does not run build:hooks, so a real install there would emit no hooks/ dir.
  // Build idempotently, exactly as the golden harness does.
  execFileSync(process.execPath, [BUILD_SCRIPT], { encoding: 'utf-8', stdio: 'pipe', timeout: BUILD_HOOKS_UNDER_LOAD_TIMEOUT_MS });

  // The base ref is not universally available. The gsd-test runner shallow-clones and
  // merges base+head, so no `origin/*` remote-tracking ref exists in the container —
  // this test went red on its first matrix run for exactly that reason, which is the
  // resolver doing its job and the dependency being wrong.
  //
  // An explicit t.skip is the ADR-sanctioned response for a genuine environmental
  // skip: it is REPORTED as skipped, unlike a bare `return`, which node:test scores as
  // a PASS (ADR-2719 §6). Hard-failing instead would make the suite permanently red
  // wherever a base ref cannot exist by construction, which is not a propagation
  // finding — it is a statement about the checkout.
  if (!resolved) {
    t.skip(
      'no base ref resolvable — tried ' + baseRefCandidates().join(', ') +
      '. The differential gate did NOT run here. It binds in the CI test lanes, which ' +
      'fetch the base ref explicitly; set GSD_EMITTED_BASE=<ref|sha> to run it elsewhere.',
    );
    return;
  }
  // #5008/#5797: `baseSha` is the ATTRIBUTION BASE `resolveAttributionBase` returned, never
  // the base tip: `merge-base(base, HEAD)`, advanced on a pull_request lane to the newest
  // `origin/<GITHUB_BASE_REF>` first-parent commit HEAD contains when that descends from
  // it (a release-merge PR keeps its fork point on `next`). All three "before" inputs —
  // the baseline, `resolveChangedPaths` (three-dot) and `readAckTrailers`
  // (`baseSha..HEAD`) — are pinned to that ONE commit via `resolveAttributionInputs`, and
  // pinned to the SHA rather than the ref name so a fetch landing mid-run cannot move two
  // of them out from under the baseline. A baseline at the tip instead turns every
  // base-only merge since HEAD forked into "unattributed" drift here.
  const { ref: base, sha: baseSha } = resolved;
  assert.match(baseSha, /^[0-9a-f]{40}$/);

  // Phase 4 (#2724): the golden fixtures this used to read via `baselineManifestsAtRef`
  // (git show <base>:<fixture>) are deleted, so the baseline now comes through
  // `resolveBaseline()`'s documented precedence: GSD_EMITTED_BASELINE env (an operator
  // pin) -> the on-disk cache (where CI's PR-lane restore lands, #2854; published by the
  // push-to-next step) -> an in-job build at the attribution base `baseSha`, not at
  // `base` (a throwaway git worktree + scripts/gen-emitted-baseline.cjs) -> explicit
  // failure. The build fallback is deliberately the slow path — it exists so a cache
  // miss or a stale restore degrades rather than fails outright (ADR-2719 §5).
  const readBaselineJson = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
  const { resolvedBaseline, changedPaths, ack } = resolveAttributionInputs(resolved, {
    resolveBaselineFn: resolveBaseline,
    readJson: readBaselineJson,
  });
  assert.ok(
    resolvedBaseline.ok,
    // #2854: report the sources actually reached, not a hardcoded list of all three. An
    // early return could claim it "tried an in-job build" it never called, which sent
    // contributors hunting a rebuild that had not run.
    `no usable emitted baseline measured from ${baseSha.slice(0, 12)} (resolved from ${base}) (tried ` +
    `${(resolvedBaseline.attempted || []).join(', ') || 'nothing'}):` +
    `\n  ${(resolvedBaseline.errors || []).join('\n  ')}`,
  );
  const baseline = resolvedBaseline.baseline;
  assert.ok(baseline && Object.keys(baseline).length > 0, `resolved baseline via ${resolvedBaseline.via} has no families`);

  // #3942: acknowledgments live in COMMIT TRAILERS over `<merge-base>..HEAD` now, never
  // the legacy fragment directory / single file `readAckSources` unions — that read
  // source is retired for this, the shipping caller (40-design.md). `resolveAttributionInputs`
  // resolved `ack` from the SAME `baseSha` used to build `changedPaths` above (#5008) —
  // the ack range and the change range must share one base, or a trailer could excuse a
  // delta structurally outside the diff (40-design.md Correction 2). `trailerErrors` (a
  // per-value parse problem — bad delimiter, empty reason, an ambiguous double
  // declaration) folds into `diffEmitted`'s own errors below exactly like any other ack
  // schema problem, never silently resolved.
  const { hash: ackHash, growth: ackGrowth, errors: trailerErrors } = ack;
  const current = currentManifests();

  // There is no base-side read here at all (contrast the pre-#3942 `readAckSourcesAtRef`
  // call this replaces): a trailer read over `<merge-base>..HEAD` is structurally
  // incapable of returning an entry that was "already at the base" — an ancestor of the
  // merge-base is out of range by construction (40-design.md row 8, Correction 1) — so
  // `baseAck` is not passed, and `diffEmitted`'s `spentAcks` is always empty for this
  // caller.

  // Reconcile the family SET across three independent signals, rather than asserting one
  // count against both sides. The baseline is built at the base ref and the current tree
  // at PR HEAD, so the two legitimately differ by a family whenever a PR adds or removes
  // a runtime — a single shared literal could satisfy neither side at once (#2723), and
  // a count cannot see a membership swap that leaves the total unchanged either way.
  const familyVerdict = reconcileFamilies({
    derived: MANIFEST_FAMILIES,
    fixtures: loadManifests().map((m) => m.file.replace(/\.json$/, '')),
    baseline,
    current,
    changedPaths,
  });
  assert.ok(
    familyVerdict.ok,
    'emitted manifest family set is not reconciled:\n  ' +
    familyVerdict.errors
      .map((e) => (e.family ? `${e.code}: ${e.family}` : e.code))
      .join('\n  '),
  );

  const result = diffEmitted({
    baseline,
    current,
    changedPaths,
    ackHash,
    ackGrowth,
    sizeBaseline: resolvedBaseline.sizeBaseline,
    sizeCurrent: currentSizes(),
    mergeAckErrors: trailerErrors,
  });

  assert.ok(
    result.ok,
    `emitted-attribution failed measured from ${baseSha.slice(0, 12)} (resolved from ${base}):\n\n${formatReport(result)}`,
  );
});

// ─── Cross-tree version normalization (#2891) ──────────────────────────────────
//
// #2767's `currentManifests({ repoRoot })` spawns a DIFFERENT checkout's installer
// but, before this fix, still normalized the emitted content against THIS checkout's
// PKG_VERSION — so a version-bumped current tree compared against an older-version
// baseline worktree never collapsed the baseline's `// gsd-hook-version: <old>` stamp
// to '<VERSION>', every one of that baseline's emitted files spuriously "differed",
// and the differential attribution gate above (the real-tree test) failed with all
// 364 emitted hook paths unattributed. These tests pin the mechanism directly against
// `buildParityManifest`'s `pkgVersion` option and `measuredPackageVersion`, the two
// pieces `currentManifests` composes to fix it, rather than only against the
// expensive real-tree gate.

function makeVersionStampedTree(hookVersion) {
  const root = createTempDir('gsd-test-ppm-version-');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'hook.js'),
    `// gsd-hook-version: ${hookVersion}\nconsole.log('hook body unchanged across versions');\n`,
  );
  return { root, configDir };
}

test('buildParityManifest: same content at two different pkgVersions hashes identically when each is normalized against its OWN version (#2891)', () => {
  const a = makeVersionStampedTree('1.8.0');
  const b = makeVersionStampedTree('1.9.0');
  try {
    const manifestA = buildParityManifest(a.configDir, a.root, { pkgVersion: '1.8.0' });
    const manifestB = buildParityManifest(b.configDir, b.root, { pkgVersion: '1.9.0' });
    assert.equal(
      manifestA['hook.js'],
      manifestB['hook.js'],
      'byte-identical-apart-from-version-stamp files must hash identically once each side ' +
      'is normalized against the version that actually produced it'
    );
  } finally {
    cleanup(a.root);
    cleanup(b.root);
  }
});

test('buildParityManifest: hash of a measured tree does not depend on the MEASURING repo\'s own version (#2891)', () => {
  // Reproduces the real cross-tree shape: content stamped with version X, normalized
  // with the EXPLICIT pkgVersion of the tree that produced it (X) — never with this
  // checkout's own PKG_VERSION (Y), which is what the pre-fix bug silently defaulted to.
  const measuredVersion = '7.7.7';
  assert.notEqual(
    measuredVersion,
    PKG_VERSION,
    'test fixture must use a version distinct from this checkout\'s own PKG_VERSION for the assertion below to be meaningful'
  );
  const tree = makeVersionStampedTree(measuredVersion);
  try {
    const manifest = buildParityManifest(tree.configDir, tree.root, { pkgVersion: measuredVersion });
    // The stamp must have collapsed to '<VERSION>' — if it hadn't (e.g. because the
    // measuring repo's own PKG_VERSION had been used instead), the raw '7.7.7' would
    // still be present pre-hash and this hash would differ from a control manifest
    // built directly against the sentinel-substituted content.
    const controlContent = `// gsd-hook-version: <VERSION>\nconsole.log('hook body unchanged across versions');\n`;
    const controlHash = crypto.createHash('sha256').update(controlContent).digest('hex').slice(0, 16);
    assert.equal(
      manifest['hook.js'],
      controlHash,
      'hash must reflect the version-stamp collapsing to <VERSION> using the MEASURED tree\'s ' +
      'own version, independent of whatever PKG_VERSION the measuring repo happens to be at'
    );
  } finally {
    cleanup(tree.root);
  }
});

test('buildParityManifest: pkgVersion guard rejects empty/undefined/null/non-string/non-semver-shaped and never corrupts the manifest (#2891)', () => {
  const tree = makeVersionStampedTree('1.8.0');
  try {
    // Omitting pkgVersion entirely is legitimate (defaults to this checkout's own
    // PKG_VERSION) and must NOT throw.
    assert.doesNotThrow(() => buildParityManifest(tree.configDir, tree.root));

    // Explicitly passing a bad value must throw — including an EXPLICIT `undefined`,
    // which is deliberately NOT treated the same as omitting the key (see the `in`
    // guard in install-shared.cjs: a caller-side bug that resolves a version to
    // `undefined` must fail loudly, never silently fall back to this checkout's own
    // version). '1' and '12' are shape failures (#2891 review FINDING 2): a
    // non-semver-shaped string like '1' must be rejected, not silently accepted and
    // later matched as a substring of unrelated numeric content (e.g. 'v 1.8.0 x').
    for (const bad of ['', undefined, null, 42, '1', '12']) {
      assert.throws(
        () => buildParityManifest(tree.configDir, tree.root, { pkgVersion: bad }),
        /pkgVersion must be a non-empty semver-ish string/,
        `expected pkgVersion=${JSON.stringify(bad)} to throw`
      );
    }

    // Corruption check: an empty pkgVersion, if it ever reached blind substring
    // replacement, would corrupt content that merely contains matching characters.
    // Confirm the guard fires BEFORE that — a file whose entire content is 'abc' must
    // never make it into a manifest via a '' pkgVersion.
    const corruptibleRoot = createTempDir('gsd-test-ppm-corrupt-');
    const corruptibleDir = path.join(corruptibleRoot, 'cfg');
    fs.mkdirSync(corruptibleDir, { recursive: true });
    fs.writeFileSync(path.join(corruptibleDir, 'f.txt'), 'abc');
    try {
      assert.throws(
        () => buildParityManifest(corruptibleDir, corruptibleRoot, { pkgVersion: '' }),
        /pkgVersion must be a non-empty semver-ish string/
      );
    } finally {
      cleanup(corruptibleRoot);
    }
  } finally {
    cleanup(tree.root);
  }
});

test('buildParityManifest: pkgVersion shape guard boundary — limit-1/limit/limit+1 by length (#2891 review FINDING 2)', () => {
  const tree = makeVersionStampedTree('1.8.0');
  try {
    // '0.0.0' is the shortest string SEMVER_ISH_RE accepts (5 chars: MAJOR.MINOR.PATCH,
    // all single-digit, no prerelease/build) — the "limit" case.
    assert.doesNotThrow(
      () => buildParityManifest(tree.configDir, tree.root, { pkgVersion: '0.0.0' }),
      'a minimal valid MAJOR.MINOR.PATCH string must be accepted (limit)'
    );
    // '12' (limit+1 relative to the 1-char failure below, and still nowhere near
    // semver-shaped) must still be rejected.
    assert.throws(
      () => buildParityManifest(tree.configDir, tree.root, { pkgVersion: '12' }),
      /pkgVersion must be a non-empty semver-ish string/,
      'a 2-char non-semver-shaped string must be rejected (limit+1 by length from \'1\')'
    );
    // '1' (limit-1 relative to '12') must be rejected — the concrete regression this
    // guard exists to close: {pkgVersion:'1'} was previously ACCEPTED and rewrote
    // 'v 1.8.0 x' to 'v <VERSION>.8.0 x' via a bare-substring match.
    assert.throws(
      () => buildParityManifest(tree.configDir, tree.root, { pkgVersion: '1' }),
      /pkgVersion must be a non-empty semver-ish string/,
      'a 1-char string must be rejected (limit-1)'
    );
  } finally {
    cleanup(tree.root);
  }
});

test('buildParityManifest: pkgVersion is honored when reachable via the PROTOTYPE CHAIN, not only as an own key (#2891 review FINDING 4)', () => {
  const tree = makeVersionStampedTree('7.7.7');
  try {
    // Object.create({pkgVersion:'7.7.7'}) has NO own 'pkgVersion' key, but the key IS
    // reachable via `in` — before the fix this silently fell through to this
    // checkout's own PKG_VERSION (the exact silent-fallback the guard exists to
    // prevent), reached via a different vector than an explicit own-key bad value.
    const opts = Object.create({ pkgVersion: '7.7.7' });
    const manifest = buildParityManifest(tree.configDir, tree.root, opts);
    const controlContent = `// gsd-hook-version: <VERSION>\nconsole.log('hook body unchanged across versions');\n`;
    const controlHash = crypto.createHash('sha256').update(controlContent).digest('hex').slice(0, 16);
    assert.equal(
      manifest['hook.js'],
      controlHash,
      'an inherited pkgVersion must be read and normalized against, not silently ignored in favor of this checkout\'s own PKG_VERSION'
    );
  } finally {
    cleanup(tree.root);
  }
});

test('buildParityManifest: opts guard rejects null/non-object (#2891 review FINDING 5)', () => {
  const tree = makeVersionStampedTree('1.8.0');
  try {
    for (const bad of [null, 'x', 42, true, []]) {
      assert.throws(
        () => buildParityManifest(tree.configDir, tree.root, bad),
        /opts must be a plain object or omitted/,
        `expected opts=${JSON.stringify(bad)} to throw a clear message, not a raw TypeError`
      );
    }
  } finally {
    cleanup(tree.root);
  }
});

test('buildInstallTree: no longer accepts/forwards an opts argument, so a bad third argument is silently ignored rather than reaching buildParityManifest\'s guard (#2891 review FINDINGS 5+6)', () => {
  // FINDING 6 removed buildInstallTree's dead opts-forwarding parameter (pkgVersion
  // never affects the emitted FILE SET, only content hashes, and no caller ever passed
  // a third argument). A consequence: buildInstallTree(cd, root, null) — the exact
  // FINDING 5 repro against the OLD forwarding code — no longer reaches
  // buildParityManifest's opts guard at all; the extra argument is simply unused,
  // consistent with ordinary JS call semantics, and buildParityManifest gets its
  // default `{}`. This must NOT throw.
  const tree = makeVersionStampedTree('1.8.0');
  try {
    assert.doesNotThrow(() => buildInstallTree(tree.configDir, tree.root, null));
    assert.deepEqual(
      buildInstallTree(tree.configDir, tree.root, null),
      buildInstallTree(tree.configDir, tree.root),
      'a discarded third argument must not change the result'
    );
  } finally {
    cleanup(tree.root);
  }
});

test('measuredPackageVersion: resolves this checkout\'s version with no repoRoot, the measured tree\'s version with one, and fails closed (#2891)', () => {
  // No repoRoot at all (key genuinely absent): this checkout's own PKG_VERSION, no
  // filesystem I/O.
  assert.equal(measuredPackageVersion(), PKG_VERSION);
  // Explicit `undefined` is the ONLY falsy value treated as "this checkout" — every
  // OTHER falsy value ('', 0, false) is a caller-side bug and must fail closed rather
  // than silently defaulting, consistent with `currentManifests`' installScript gate
  // and with `buildParityManifest`'s pkgVersion guard (#2891 review FINDING 7).
  assert.equal(measuredPackageVersion(undefined), PKG_VERSION);
  for (const bad of ['', 0, false]) {
    assert.throws(
      () => measuredPackageVersion(bad),
      /repoRoot must be a non-empty path or omitted entirely/,
      `expected repoRoot=${JSON.stringify(bad)} to throw`
    );
  }

  // A different tree's package.json: its OWN version, not this checkout's.
  const measuredRoot = createTempDir('gsd-test-mpv-ok-');
  try {
    fs.writeFileSync(
      path.join(measuredRoot, 'package.json'),
      JSON.stringify({ name: 'measured-tree', version: '9.9.9' }),
    );
    assert.equal(measuredPackageVersion(measuredRoot), '9.9.9');
  } finally {
    cleanup(measuredRoot);
  }

  // Missing package.json: fails closed, never falls back to this checkout's version.
  const missingRoot = createTempDir('gsd-test-mpv-missing-');
  try {
    assert.throws(() => measuredPackageVersion(missingRoot), /cannot read/);
  } finally {
    cleanup(missingRoot);
  }

  // Unparseable package.json.
  const badJsonRoot = createTempDir('gsd-test-mpv-badjson-');
  try {
    fs.writeFileSync(path.join(badJsonRoot, 'package.json'), '{not json');
    assert.throws(() => measuredPackageVersion(badJsonRoot), /not valid JSON/);
  } finally {
    cleanup(badJsonRoot);
  }

  // Version-less package.json (key ABSENT entirely) — the only branch the pre-review
  // test suite drove.
  const noVersionRoot = createTempDir('gsd-test-mpv-noversion-');
  try {
    fs.writeFileSync(path.join(noVersionRoot, 'package.json'), JSON.stringify({ name: 'no-version' }));
    assert.throws(() => measuredPackageVersion(noVersionRoot), /no non-empty string "version" field/);
  } finally {
    cleanup(noVersionRoot);
  }

  // "version" key PRESENT but an empty string — a distinct branch from "absent"
  // (`typeof '' === 'string'` but `''.length === 0`); the pre-review suite never drove
  // it and both surviving mutants collapse this into the absent-key case (#2891 review
  // FINDING 3).
  const emptyVersionRoot = createTempDir('gsd-test-mpv-emptyversion-');
  try {
    fs.writeFileSync(path.join(emptyVersionRoot, 'package.json'), JSON.stringify({ version: '' }));
    assert.throws(() => measuredPackageVersion(emptyVersionRoot), /no non-empty string "version" field/);
  } finally {
    cleanup(emptyVersionRoot);
  }

  // "version" key PRESENT but non-string (e.g. a bare JSON number) — the other branch
  // `typeof version !== 'string'` guards, distinct from both "absent" and "empty
  // string" (#2891 review FINDING 3).
  const numericVersionRoot = createTempDir('gsd-test-mpv-numericversion-');
  try {
    fs.writeFileSync(path.join(numericVersionRoot, 'package.json'), JSON.stringify({ version: 123 }));
    assert.throws(() => measuredPackageVersion(numericVersionRoot), /no non-empty string "version" field/);
  } finally {
    cleanup(numericVersionRoot);
  }

  // Unreadable package.json: monkeypatch fs.readFileSync (NEVER chmod 0o000 — root
  // bypasses mode bits and the test would silently pass with zero coverage in root
  // Docker/CI). Save original, override to throw, assert.throws, restore in `finally`.
  const unreadableRoot = createTempDir('gsd-test-mpv-unreadable-');
  try {
    fs.writeFileSync(path.join(unreadableRoot, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    const orig = fs.readFileSync;
    try {
      fs.readFileSync = () => { throw new Error('injected package.json read failure'); };
      assert.throws(() => measuredPackageVersion(unreadableRoot), /injected package\.json read failure/);
    } finally {
      fs.readFileSync = orig;
    }
    // Restoration is real, not assumed.
    assert.equal(measuredPackageVersion(unreadableRoot), '1.0.0');
  } finally {
    cleanup(unreadableRoot);
  }
});

// ── #3271: the timeout ladder must escalate inward-out ──────────────────────────
//
// Three nested bounds govern this file's two heavy tests: the per-STEP bound inside
// buildBaselineAtRef, the per-TEST timeout node:test enforces, and the whole-CHUNK
// timeout in scripts/run-tests.cjs. They only produce a useful failure if they fire
// in that order. When the step bound was raised to the chunk ceiling, the chunk won
// the race and the failure arrived as an opaque "no failed step" kill — the clean
// per-step message was built and then made unreachable in the same change.
describe('#3271: emitted-runtime-bounds', () => {
  const PER_TEST_TIMEOUT_MS = 480_000;

  test('the step bound fires before the per-test timeout', () => {
    assert.ok(
      EMITTED_RUNTIME_BUILD_TIMEOUT_MS < PER_TEST_TIMEOUT_MS,
      `step bound ${EMITTED_RUNTIME_BUILD_TIMEOUT_MS}ms must be under the per-test timeout ${PER_TEST_TIMEOUT_MS}ms, ` +
      'or node:test kills the test before buildBaselineAtRef can say which step stalled',
    );
  });

  test('the per-test timeout fires before the whole-chunk timeout', () => {
    assert.ok(
      PER_TEST_TIMEOUT_MS < CHUNK_TIMEOUT_CEILING_MS,
      `per-test timeout ${PER_TEST_TIMEOUT_MS}ms must be under the chunk ceiling ` +
      `${CHUNK_TIMEOUT_CEILING_MS}ms (scripts/run-tests.cjs:973), or the chunk is killed first ` +
      'and the failure is reported with no failing step at all',
    );
  });

  test('a realistic full build still fits inside the per-test timeout', () => {
    // Steps 1 and 2 measured at 15.1s and 19.8s on the remote runner. Their own
    // bounds (60s + 180s) are worst-case ceilings, not expected cost; asserting on
    // the SUM of all three ceilings would demand a per-test timeout larger than the
    // chunk allows and lock in an impossible ladder.
    const realisticPreamble = 60_000;
    assert.ok(
      EMITTED_RUNTIME_BUILD_TIMEOUT_MS + realisticPreamble < PER_TEST_TIMEOUT_MS,
      'the generator bound plus a realistic worktree+build preamble must fit inside the per-test timeout',
    );
  });

  test('the declared bounds are the ones this file actually uses', () => {
    // Guards the drift this ladder depends on: if a call site's literal timeout is
    // edited without updating PER_TEST_TIMEOUT_MS, the two tests above keep passing
    // while the real ladder is inverted. Asserted behaviorally against the helper's
    // exported values rather than by scanning source text.
    assert.equal(WORKTREE_TIMEOUT_MS, 60_000);
    assert.equal(BUILD_LIB_TIMEOUT_MS, 180_000);
    assert.equal(EMITTED_RUNTIME_BUILD_TIMEOUT_MS, 360_000);
    assert.equal(CHUNK_TIMEOUT_CEILING_MS, 600_000);
  });

  test('a failing step names itself and its elapsed time', () => {
    // The message is the only channel that survives into the remote runner's
    // failures.json — its captured `output` field comes back empty. A bare
    // "spawnSync ETIMEDOUT" cost four separate experiments to re-derive what the
    // throw already had.
    let thrown;
    assert.throws(
      () => buildBaselineAtRef('refs/heads/definitely-not-a-real-ref-3271'),
      (err) => { thrown = err; return true; },
    );
    assert.match(thrown.message, /git-worktree-add failed after [\d.]+s/);
    assert.match(thrown.message, /Step timings: git-worktree-add=FAILED@[\d.]+s/);
    assert.match(thrown.message, /bounds: worktree 60000ms, build:lib 180000ms, generator 360000ms/);
  });
});


// ── #7252: the emitted baseline measures its families concurrently ───────────────────
//
// The 19 families are independent installer runs; measuring them one after another made
// the generator's wall time 19x one install and crossed its 360000ms bound on a loaded
// bench. The generator now fans them out over worker processes (`--family`, `--jobs`).
describe('#7252: the emitted baseline measures families concurrently', () => {
  test('parseArgs: --jobs accepts integers >= 1 and rejects everything else', () => {
    for (const [raw, expected] of [['1', 1], ['2', 2], ['4', 4], ['10', 10], ['9007199254740991', Number.MAX_SAFE_INTEGER]]) {
      assert.equal(genBaseline.parseArgs(['--jobs', raw]).jobs, expected);
    }
    for (const bad of [['--jobs', '0'], ['--jobs', '-1'], ['--jobs', '1.5'], ['--jobs', 'x'], ['--jobs'], ['--jobs', '9007199254740992'], ['--jobs', '9'.repeat(400)]]) {
      assert.throws(
        () => genBaseline.parseArgs(bad),
        (err) => err instanceof ExitError && /--jobs requires an integer >= 1/.test(err.message),
        `argv ${JSON.stringify(bad)} must be rejected`,
      );
    }
  });

  test('defaultJobs clamps the core count to 1..4 at its boundaries', () => {
    for (const [cores, expected] of [[0, 1], [1, 1], [3, 3], [4, 4], [5, 4], [NaN, 1], [-2, 1]]) {
      assert.equal(genBaseline.defaultJobs(cores), expected, `defaultJobs(${cores})`);
    }
  });

  test('property: parseArgs --jobs accepts every positive integer and rejects non-numeric text', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), (k) => {
        assert.equal(genBaseline.parseArgs(['--jobs', String(k)]).jobs, k);
      }),
      { seed: 7252, numRuns: 200 },
    );
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string().filter((str) => !/^[1-9][0-9]*$/.test(str)),
          fc.constantFrom('00', '01', '007', '+1', '1e3', '0x1', ' 1', '1 ', '1.0', '-0', '٣'),
        ),
        (str) => {
          assert.throws(() => genBaseline.parseArgs(['--jobs', str]), (err) => err instanceof ExitError);
        },
      ),
      { seed: 7252, numRuns: 200 },
    );
  });

  test('parseArgs: --family sets the worker family, absent means null, and defaults are bounded', () => {
    assert.equal(genBaseline.parseArgs(['--family', 'claude', '--out', 'x.json']).family, 'claude');
    assert.throws(
      () => genBaseline.parseArgs(['--family', 'claude']),
      (err) => err instanceof ExitError && err.code === 2 && /--family requires --out/.test(err.message),
    );
    const defaults = genBaseline.parseArgs([]);
    assert.equal(defaults.family, null);
    assert.ok(defaults.jobs >= 1 && defaults.jobs <= 4, `default jobs ${defaults.jobs} must be within 1..4`);
    assert.throws(
      () => genBaseline.parseArgs(['--family', 'claude', '--family', 'codex', '--out', 'x.json']),
      (err) => err instanceof ExitError && /only once/.test(err.message),
    );
    assert.throws(
      () => genBaseline.parseArgs(['--family']),
      (err) => err instanceof ExitError && /--family requires a family name/.test(err.message),
    );
  });

  test('runPool: never exceeds `jobs` in flight and resolves in input order', async () => {
    for (const jobs of [1, 2]) {
      let inFlight = 0;
      let peak = 0;
      const gates = [];
      const started = [];
      const items = [0, 1, 2, 3, 4];
      const pool = genBaseline.runPool(items, jobs, (item) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        started.push(item);
        return new Promise((resolve) => {
          gates.push(() => {
            inFlight--;
            resolve(item * 10);
          });
        });
      });
      // Release calls one at a time until the pool has drained, yielding between releases
      // so the pool can start the next item.
      let released = 0;
      while (released < items.length) {
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(inFlight <= jobs, `in flight ${inFlight} exceeds jobs ${jobs}`);
        assert.ok(gates.length > released, 'the pool must keep a call in flight while items remain');
        gates[released++]();
      }
      assert.deepEqual(await pool, [0, 10, 20, 30, 40]);
      // Exactly `jobs`: a pool that never overlaps calls would pass a `<=` check.
      assert.equal(peak, jobs, `peak ${peak} must reach jobs ${jobs}`);
      assert.deepEqual(started, items);
    }
  });

  test('runPool: a rejecting item rejects the pool and starts nothing after it', async () => {
    const started = [];
    await assert.rejects(
      genBaseline.runPool([0, 1, 2, 3], 1, async (item) => {
        started.push(item);
        if (item === 1) throw new Error('item 1 failed');
        return item;
      }),
      /item 1 failed/,
    );
    assert.deepEqual(started, [0, 1]);
    await assert.rejects(genBaseline.runPool([1], 0, async () => 1), /jobs must be an integer >= 1/);
  });

  test('assembleManifests: keys follow the given family order, a missing family throws naming it', () => {
    const results = new Map([['c', { n: 3 }], ['a', { n: 1 }], ['b', { n: 2 }]]);
    assert.deepEqual(Object.keys(genBaseline.assembleManifests(['a', 'b', 'c'], results)), ['a', 'b', 'c']);
    assert.deepEqual(
      Object.keys(genBaseline.assembleManifests(['b', 'a'], { a: { n: 1 }, b: { n: 2 } })),
      ['b', 'a'],
    );
    assert.throws(() => genBaseline.assembleManifests(['a', 'z'], results), /no manifest for family "z"/);
  });

  test('property: runPool peaks at min(jobs, n) in flight and resolves in input order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 1, max: 8 }),
        fc.array(fc.nat(), { maxLength: 40 }),
        async (n, jobs, schedule) => {
          const items = Array.from({ length: n }, (_, i) => i);
          const pending = [];
          let peak = 0;
          const pool = genBaseline.runPool(items, jobs, (item) => new Promise((resolve) => {
            pending.push({ resolve: () => resolve(item * 3) });
            peak = Math.max(peak, pending.length);
          }));
          let step = 0;
          let settled = false;
          pool.then(() => { settled = true; }, () => { settled = true; });
          while (!settled) {
            await new Promise((r) => setImmediate(r));
            if (pending.length === 0) continue;
            const pick = step < schedule.length ? schedule[step] : 0;
            step++;
            pending.splice(pick % pending.length, 1)[0].resolve();
          }
          assert.deepEqual(await pool, items.map((i) => i * 3));
          assert.equal(peak, n === 0 ? 0 : Math.min(jobs, n));
        },
      ),
      { seed: 7252, numRuns: 100 },
    );
  });

  test('killWorker signals the process group on posix and the child elsewhere', () => {
    const calls = [];
    const child = { pid: 42, kill: (sig) => calls.push(['kill', sig]) };
    genBaseline.killWorker(child, { platform: 'linux', killProcess: (pid, sig) => calls.push(['group', pid, sig]) });
    assert.deepEqual(calls, [['group', -42, 'SIGTERM']]);

    const fallback = [];
    genBaseline.killWorker(
      { pid: 42, kill: (sig) => fallback.push(sig) },
      { platform: 'darwin', killProcess: () => { throw new Error('ESRCH'); } },
    );
    assert.deepEqual(fallback, ['SIGTERM']);

    const win = [];
    genBaseline.killWorker(
      { pid: 42, kill: (sig) => win.push(sig) },
      { platform: 'win32', killProcess: () => { throw new Error('must not be called'); } },
    );
    assert.deepEqual(win, ['SIGTERM']);

    const noPid = [];
    genBaseline.killWorker(
      { pid: undefined, kill: (sig) => noPid.push(sig) },
      { platform: 'linux', killProcess: () => { throw new Error('must not be called'); } },
    );
    assert.deepEqual(noPid, ['SIGTERM']);
  });

  test('a termination signal kills every live worker and exits with the signal code', async () => {
    for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
      const signals = new EventEmitter();
      const killed = [];
      const exits = [];
      const outDirs = [];
      // Each fake worker settles only when killed, the way a real one fails once SIGTERMed.
      const pool = genBaseline.measureFamiliesParallel(REPO_ROOT, 2, {
        families: ['claude', 'codex'],
        signals,
        exit: (c) => exits.push(c),
        measure: (_dir, _name, outFile, live) => new Promise((_resolve, reject) => {
          outDirs.push(path.dirname(outFile));
          live.add({
            pid: undefined,
            kill: (sig) => {
              killed.push(sig);
              reject(new Error(`worker killed by ${sig}`));
            },
          });
        }),
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(signals.listenerCount(signal), 1);
      signals.emit(signal, signal);
      assert.equal(fs.existsSync(outDirs[0]), true, 'the temp dir must survive while the workers drain');
      assert.deepEqual(killed, ['SIGTERM', 'SIGTERM']);
      // The signal is re-raised only after the killed workers have settled.
      assert.deepEqual(exits, []);
      // The workers' failures are reported as the signal's exit code, not as a worker failure.
      await assert.rejects(pool, (err) => err instanceof ExitError && err.code === code && /terminated/.test(err.message));
      assert.deepEqual(exits, [signal]);
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) assert.equal(signals.listenerCount(sig), 0);
      assert.equal(fs.existsSync(outDirs[0]), false, 'the temp dir is removed');
    }
  });

  test('a repeated signal while the workers drain is absorbed', async () => {
    const signals = new EventEmitter();
    const killed = [];
    const exits = [];
    const defaults = [];
    // An emit with no listener is where a real process takes the default action.
    const send = (sig) => { if (!signals.emit(sig, sig)) defaults.push(sig); };
    // A removal that leaves a signal with no listener restores its default action until the
    // absorbing listener is added, so the absorbing listener must be registered first.
    const gaps = [];
    signals.on('removeListener', (name) => {
      if (['SIGTERM', 'SIGINT', 'SIGHUP'].includes(name) && signals.listenerCount(name) === 0) gaps.push(name);
    });
    const pool = genBaseline.measureFamiliesParallel(REPO_ROOT, 2, {
      families: ['claude', 'codex'],
      signals,
      exit: (c) => exits.push(c),
      measure: (_dir, _name, _outFile, live) => new Promise((_resolve, reject) => {
        live.add({
          pid: undefined,
          kill: (sig) => {
            killed.push(sig);
            reject(new Error(`worker killed by ${sig}`));
          },
        });
      }),
    });
    await new Promise((r) => setImmediate(r));
    send('SIGTERM');
    send('SIGTERM');
    assert.deepEqual(gaps, []);
    assert.deepEqual(defaults, []);
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) assert.equal(signals.listenerCount(sig), 1);
    assert.deepEqual(killed, ['SIGTERM', 'SIGTERM']);
    assert.deepEqual(exits, []);
    await assert.rejects(pool, (err) => err instanceof ExitError && err.code === 143);
    assert.deepEqual(exits, ['SIGTERM']);
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) assert.equal(signals.listenerCount(sig), 0);
  });

  // Fake pool member whose call resolves only when the test says so.
  function controllableMeasure() {
    const names = [];
    const resolvers = [];
    const measure = (_dir, name) => new Promise((resolve) => {
      names.push(name);
      resolvers.push(() => resolve({ family: name, manifest: {} }));
    });
    return { names, resolvers, measure };
  }

  test('a worker that succeeds after the signal does not start another family', async () => {
    const signals = new EventEmitter();
    const fake = controllableMeasure();
    const pool = genBaseline.measureFamiliesParallel(REPO_ROOT, 1, {
      families: ['claude', 'codex', 'cursor'],
      signals,
      exit: () => {},
      measure: fake.measure,
    });
    await new Promise((r) => setImmediate(r));
    signals.emit('SIGTERM', 'SIGTERM');
    fake.resolvers[0]();
    await assert.rejects(pool, (err) => err instanceof ExitError && err.code === 143);
    assert.deepEqual(fake.names, ['claude']);
  });

  test('a signal during the last in-flight call rejects instead of returning manifests', async () => {
    const signals = new EventEmitter();
    const fake = controllableMeasure();
    const pool = genBaseline.measureFamiliesParallel(REPO_ROOT, 1, {
      families: ['claude'],
      signals,
      exit: () => {},
      measure: fake.measure,
    });
    await new Promise((r) => setImmediate(r));
    signals.emit('SIGTERM', 'SIGTERM');
    fake.resolvers[0]();
    await assert.rejects(pool, (err) => err instanceof ExitError && err.code === 143);
  });

  // measureFamilyInWorker with a fake spawner whose child calls back on a later tick; the
  // out path lives in a per-test temp dir that is never written.
  async function withFake(error, stderr, check, live = new Set()) {
    const dir = createTempDir('gsd-test-7252-fake-');
    try {
      await check(genBaseline.measureFamilyInWorker(REPO_ROOT, 'codex', path.join(dir, 'never-written.json'), live, {
        spawn: (_cmd, _args, _opts, callback) => {
          setImmediate(() => callback(error, '', stderr));
          return { stdin: { end() {} } };
        },
      }));
    } finally {
      cleanup(dir);
    }
  }

  test('measureFamilyInWorker: a worker exit failure names the exit code and carries stderr once', async () => {
    await withFake({ code: 3, signal: null, killed: false, message: 'Command failed: boom' }, 'boom', (pending) => assert.rejects(
      pending,
      (err) => err instanceof ExitError && err.code === 1
        && /family codex failed \(exit 3\): boom$/.test(err.message)
        && err.message.split('boom').length === 2,
    ));
  });

  test('measureFamilyInWorker: a killed worker names the signal', async () => {
    await withFake({ code: null, signal: 'SIGTERM', killed: true }, '', (pending) => assert.rejects(
      pending,
      (err) => err instanceof ExitError && err.message.includes('(exit null, signal SIGTERM, killed)'),
    ));
  });

  test('measureFamilyInWorker: a clean exit that wrote no output is an unreadable-output failure', async () => {
    await withFake(null, '', (pending) => assert.rejects(
      pending,
      (err) => err instanceof ExitError && err.code === 1 && /\(unreadable output\)/.test(err.message),
    ));
  });

  test('measureFamilyInWorker: the worker installs under a TMPDIR inside the pool temp dir', async () => {
    const dir = createTempDir('gsd-test-7252-tmpdir-');
    try {
      const seen = [];
      const pending = genBaseline.measureFamilyInWorker(REPO_ROOT, 'codex', path.join(dir, 'never-written.json'), new Set(), {
        spawn: (_cmd, _args, opts, callback) => {
          seen.push({ env: opts.env, existed: fs.existsSync(path.join(dir, 'w-codex')) });
          setImmediate(() => callback({ code: 1, signal: null, killed: false }, '', ''));
          return { stdin: { end() {} } };
        },
      });
      await assert.rejects(pending, ExitError);
      assert.equal(seen.length, 1);
      for (const key of ['TMPDIR', 'TEMP', 'TMP']) assert.equal(seen[0].env[key], path.join(dir, 'w-codex'));
      assert.equal(seen[0].existed, true, 'the worker temp dir exists at spawn time');
    } finally {
      cleanup(dir);
    }
  });

  test('measureFamilyInWorker: an unusable pool temp dir fails before spawning', async () => {
    const dir = createTempDir('gsd-test-7252-nodir-');
    try {
      let spawned = 0;
      await assert.rejects(
        genBaseline.measureFamilyInWorker(REPO_ROOT, 'codex', path.join(dir, 'missing', 'w.json'), new Set(), {
          spawn: () => { spawned++; return { stdin: { end() {} } }; },
        }),
        (err) => err instanceof ExitError && err.code === 1 && /\(temp dir\)/.test(err.message),
      );
      assert.equal(spawned, 0);
    } finally {
      cleanup(dir);
    }
  });

  test('measureFamilyInWorker: the child is live while pending and removed after', async () => {
    const live = new Set();
    await withFake({ code: 1, signal: null, killed: false }, 'x', async (pending) => {
      assert.equal(live.size, 1);
      await assert.rejects(pending, ExitError);
      assert.equal(live.size, 0);
    }, live);
  });

  test('deferTerminationUntilIdle: one listener per signal, each re-raises once and unlistens', () => {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      const signals = new EventEmitter();
      const raised = [];
      genBaseline.deferTerminationUntilIdle(signals, (sig) => raised.push(sig));
      for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) assert.equal(signals.listenerCount(name), 1);
      signals.emit(signal, signal);
      assert.deepEqual(raised, [signal]);
      for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) assert.equal(signals.listenerCount(name), 0);
    }
  });

  test('writeWorkerOutput: a missing output directory fails without being recreated', () => {
    const tmp = createTempDir('gsd-test-7252-gone-dir-');
    try {
      assert.throws(
        () => genBaseline.writeWorkerOutput(path.join(tmp, 'gone', 'w.json'), 'codex', { a: 1 }),
        (err) => err instanceof ExitError && err.code === 1 && /output directory is gone/.test(err.message),
      );
      assert.equal(fs.existsSync(path.join(tmp, 'gone')), false);
    } finally {
      cleanup(tmp);
    }
  });

  test('writeWorkerOutput: an existing directory receives the family and manifest as JSON', () => {
    const tmp = createTempDir('gsd-test-7252-write-out-');
    try {
      const out = path.join(tmp, 'w.json');
      genBaseline.writeWorkerOutput(out, 'codex', { a: 1 });
      assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { family: 'codex', manifest: { a: 1 } });
    } finally {
      cleanup(tmp);
    }
  });

  test('currentManifests: bad families requests throw before any install', () => {
    assert.throws(() => currentManifests({ repoRoot: REPO_ROOT, families: ['no-such-family'] }), /unknown family "no-such-family"/);
    assert.throws(() => currentManifests({ repoRoot: REPO_ROOT, families: [] }), /non-empty array/);
    assert.throws(
      () => currentManifests({ repoRoot: REPO_ROOT, families: ['claude-local', 'claude-local'] }),
      /duplicate family "claude-local"/,
    );
  });

  test('an unknown family error carries the UNKNOWN_FAMILY code', () => {
    assert.throws(
      () => selectFamilies(['no-such-family']),
      (err) => err.code === 'UNKNOWN_FAMILY' && /no-such-family/.test(err.message),
    );
  });
});


// ADR-3942 §6 deletes the legacy pre-merge lint / guard-no-ack-on-next / the #3842 and
// #3875 open-PR-deferred fragment-sweep machinery, plus tests/emitted-drift-acks/ itself
// — the commit-trailer acknowledgment leaves no tree artifact to sweep, defer, or guard.
// Every describe block that lived here exercised that now-deleted script and is gone with it.

// ── #5902: a release-merge PR measures attribution from `next`, not from `main` ──────
//
// `release/X.Y.0` / `hotfix/X.Y.Z` -> `main` has `main` as its PR base, so a base-derived
// range spans the whole release cycle (PRs already checked on `next`) and the ack
// trailers read as stale. The base for that PR shape is merge-base(next, HEAD).

/**
 * `main` @ c0 -> `next` adds c1 (the fork point) -> `release/1.2.0` adds a commit ->
 * `next` advances one commit. HEAD is left on `release/1.2.0`.
 */
function makeReleaseMergeRepo() {
  const root = createTempDir('gsd-5902-release-merge-');
  gitFixture(root, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(root, 'shared.txt'), 'main\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'main tip']);
  const mainSha = gitFixture(root, ['rev-parse', 'HEAD']);

  gitFixture(root, ['checkout', '-q', '-b', 'next']);
  fs.writeFileSync(path.join(root, 'shared.txt'), 'next fork\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'next fork point']);
  const forkSha = gitFixture(root, ['rev-parse', 'HEAD']);

  gitFixture(root, ['checkout', '-q', '-b', 'release/1.2.0']);
  fs.writeFileSync(path.join(root, 'release-only.txt'), 'release\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'release-only change']);

  gitFixture(root, ['checkout', '-q', 'next']);
  fs.writeFileSync(path.join(root, 'shared.txt'), 'next advanced\n');
  gitFixture(root, ['add', '-A']);
  gitFixture(root, ['commit', '-q', '-m', 'next advanced']);
  gitFixture(root, ['checkout', '-q', 'release/1.2.0']);
  assert.notEqual(mainSha, forkSha);
  return { root, mainSha, forkSha };
}

const SAME_REPO = 'open-gsd/gsd-core';
function prEnv(headRef, baseRef, extra = {}) {
  return {
    GITHUB_HEAD_REF: headRef,
    GITHUB_BASE_REF: baseRef,
    GITHUB_REPOSITORY: SAME_REPO,
    GITHUB_EVENT_PATH: '/event.json',
    ...extra,
  };
}
const payloadReader = (fullName) => () => JSON.stringify({ pull_request: { head: { repo: { full_name: fullName } } } });

for (const head of ['release/1.2.0', 'hotfix/1.2.1']) {
  test(`#5902: ${head} -> main measures from merge-base(next, HEAD), ignoring GSD_EMITTED_BASE`, () => {
    const { root, mainSha, forkSha } = makeReleaseMergeRepo();
    try {
      const messages = [];
      const env = prEnv(head, 'main', { GSD_EMITTED_BASE: mainSha });
      const r = resolveAttributionBase(env, {
        cwd: root, readFile: payloadReader(SAME_REPO), diagnostic: (m) => messages.push(m),
      });
      assert.equal(r.sha, forkSha, 'the release-merge base must be the fork point on next');
      assert.equal(r.ref, 'next');
      assert.notEqual(r.sha, mainSha);
      assert.ok(messages.some((m) => m.includes('next') && m.includes('release-merge')),
        'the diagnostic must name the chosen base and say why');
    } finally {
      cleanup(root);
    }
  });
}

test('#5902: the release-merge base is the same sha baseline, changed paths and trailers consume', () => {
  const { root, mainSha, forkSha } = makeReleaseMergeRepo();
  try {
    const env = prEnv('release/1.2.0', 'main', { GSD_EMITTED_BASE: mainSha });
    const base = resolveAttributionBase(env, { cwd: root, readFile: payloadReader(SAME_REPO) });
    const expectedShas = [];
    const { changedPaths } = resolveAttributionInputs(base, {
      cwd: root,
      resolveBaselineFn: (o) => { expectedShas.push(o.expectedSha); return { ok: true, baseline: {} }; },
      readJson: () => null,
    });
    assert.deepEqual(expectedShas, [forkSha]);
    assert.deepEqual(changedPaths, ['release-only.txt']);
  } finally {
    cleanup(root);
  }
});

const KEEPS_PIN = [
  ['a fork payload', prEnv('release/1.2.0', 'main'), payloadReader('someone/gsd-core')],
  ['an ordinary head to main', prEnv('fix/1-x', 'main'), payloadReader(SAME_REPO)],
  ['a missing payload', prEnv('release/1.2.0', 'main'), () => { throw new Error('ENOENT'); }],
  ['an unparseable payload', prEnv('release/1.2.0', 'main'), () => 'not json'],
  ['release/1.2.0 into next', prEnv('release/1.2.0', 'next'), payloadReader(SAME_REPO)],
  ['release/1.2 (too short)', prEnv('release/1.2', 'main'), payloadReader(SAME_REPO)],
  ['release/1.2.0.0 (too long)', prEnv('release/1.2.0.0', 'main'), payloadReader(SAME_REPO)],
  ['no GITHUB_EVENT_PATH', { ...prEnv('release/1.2.0', 'main'), GITHUB_EVENT_PATH: '' }, payloadReader(SAME_REPO)],
];
for (const [label, baseEnv, readFile] of KEEPS_PIN) {
  test(`#5902: ${label} keeps GSD_EMITTED_BASE`, () => {
    const { root, mainSha } = makeReleaseMergeRepo();
    try {
      assert.equal(isReleaseMergePr(baseEnv, { readFile }), false);
      const r = resolveAttributionBase({ ...baseEnv, GSD_EMITTED_BASE: mainSha }, { cwd: root, readFile });
      assert.equal(r.ref, mainSha);
      assert.equal(r.sha, mainSha, 'merge-base(main, HEAD) is main itself in this fixture');
    } finally {
      cleanup(root);
    }
  });
}

test('#5902: the payload repo comparison is case-insensitive', () => {
  assert.equal(isReleaseMergePr(prEnv('release/1.2.0', 'main'), { readFile: payloadReader('Open-GSD/GSD-Core') }), true);
});

test('#5902: the "Tried:" diagnostic lists the candidates actually tried', () => {
  const { root, mainSha } = makeReleaseMergeRepo();
  try {
    const triedOf = (env, readFile) => {
      const messages = [];
      resolveAttributionBase(env, { cwd: root, readFile, diagnostic: (m) => messages.push(m) });
      const line = messages.find((m) => m.includes('Tried: '));
      return line.slice(line.indexOf('Tried: ') + 'Tried: '.length);
    };
    const releaseEnv = prEnv('release/1.2.0', 'main', { GSD_EMITTED_BASE: mainSha });
    assert.equal(triedOf(releaseEnv, payloadReader(SAME_REPO)), RELEASE_MERGE_NEXT_CANDIDATES.join(', '));
    const releaseLine = [];
    resolveAttributionBase(releaseEnv, {
      cwd: root, readFile: payloadReader(SAME_REPO), diagnostic: (m) => releaseLine.push(m),
    });
    assert.ok(releaseLine.some((m) => m.includes('resolved base') && !m.includes('to override')),
      'a release-merge PR ignores GSD_EMITTED_BASE, so the override hint must be absent');
    assert.deepEqual([...RELEASE_MERGE_NEXT_CANDIDATES], ['origin/next', 'upstream/next', 'next']);

    const ordinaryEnv = prEnv('fix/1-x', 'main', { GSD_EMITTED_BASE: mainSha });
    assert.equal(triedOf(ordinaryEnv, payloadReader(SAME_REPO)), baseRefCandidates(ordinaryEnv).join(', '));
    const ordinaryLine = [];
    resolveAttributionBase(ordinaryEnv, {
      cwd: root, readFile: payloadReader(SAME_REPO), diagnostic: (m) => ordinaryLine.push(m),
    });
    assert.ok(ordinaryLine.some((m) => m.includes('resolved base') && m.includes('to override')),
      'an ordinary PR keeps the GSD_EMITTED_BASE override hint');
  } finally {
    cleanup(root);
  }
});

test('#5902: CI shape — main merged into the release branch does not move the base or leak main-only trailers', () => {
  const { root, mainSha, forkSha } = makeReleaseMergeRepo();
  try {
    // A squash on main (never on next) carrying an ack trailer, as the previous release left it.
    gitFixture(root, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(root, 'main-only.txt'), 'squash\n');
    gitFixture(root, ['add', '-A']);
    gitFixture(root, ['commit', '-q', '-m',
      'chore: merge release v1.1.0 to main\n\nEmitted-Drift-Ack-Growth: x.md \u2014 reason']);
    const squashSha = gitFixture(root, ['rev-parse', 'HEAD']);
    assert.equal(gitFixture(root, ['branch', '--contains', squashSha, '--list', 'next']), '',
      'the squash must not be reachable from next');

    // CI "Rebase check": merge main into the release branch.
    gitFixture(root, ['checkout', '-q', 'release/1.2.0']);
    gitFixture(root, ['merge', '-q', '--no-ff', '-m', 'Merge main into release/1.2.0', 'main']);

    const env = prEnv('release/1.2.0', 'main', { GSD_EMITTED_BASE: mainSha });
    const base = resolveAttributionBase(env, { cwd: root, readFile: payloadReader(SAME_REPO) });
    assert.equal(base.sha, forkSha, 'the base is still the fork point on next');

    const ack = readAckTrailers({ baseRef: base.sha, cwd: root });
    assert.equal(JSON.stringify(ack).includes('x.md'), false,
      'no trailer of the main-only squash may reach the measured range');
  } finally {
    cleanup(root);
  }
});

test('#5902 over #5797: a release-merge base stays on the fork point when origin/main descends from it', () => {
  const { root, forkSha } = makeReleaseMergeRepo();
  try {
    // `main` contains the fork point, so the merge-ref advance would accept `main`'s tip.
    gitFixture(root, ['checkout', '-q', 'main']);
    gitFixture(root, ['merge', '-q', '--no-ff', '-m', 'Merge the fork point into main', forkSha]);
    const mainTip = gitFixture(root, ['rev-parse', 'HEAD']);
    gitFixture(root, ['update-ref', 'refs/remotes/origin/main', mainTip]);
    gitFixture(root, ['checkout', '-q', 'release/1.2.0']);
    gitFixture(root, ['merge', '-q', '--no-ff', '-m', 'Merge main into release/1.2.0', 'main']);

    const messages = [];
    const base = resolveAttributionBase(prEnv('release/1.2.0', 'main', { GSD_EMITTED_BASE: mainTip }), {
      cwd: root, readFile: payloadReader(SAME_REPO), diagnostic: (m) => messages.push(m),
    });
    assert.equal(base.sha, forkSha, 'GITHUB_BASE_REF=main must not advance the release-merge base');
    assert.equal(messages.filter((m) => m.includes('origin/main')).length, 0,
      'a release-merge run must not report on the merge-ref advance at all');
  } finally {
    cleanup(root);
  }
});
