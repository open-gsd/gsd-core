/**
 * Tests for Phase 7 (#3217, ADR-3180 §7.6 rules 3-4): a derivation whose
 * scope is not COMPLETE renders no percentage at all.
 *
 * Design:       .gsd/phase/refactor-3217-completion-ratio-scoping/40-design.md
 * Test matrix:  .gsd/phase/refactor-3217-completion-ratio-scoping/50-test-matrix.md
 *
 * Section A asserts at each CONSUMER's observable output (ADR Decision 4c),
 * never at a helper's return value — a percentage post-filtered after the
 * fact is indistinguishable from one never withheld. All CLI assertions use
 * `--raw` (typed JSON), never rendered prose (CONTRIBUTING.md: no source-grep,
 * no prose matching).
 *
 * Fixture note on constructing each SCOPE without fs mocking (a subprocess
 * CLI test cannot `mock.method` inside the child process): COMPLETE and
 * TRUNCATED and UNSCOPED are constructed via ROADMAP/STATE content shape
 * alone. UNREADABLE is constructed by making `.planning/phases` a REGULAR
 * FILE instead of a directory — `listMilestonePhaseDirs`'s own
 * `fs.readdirSync(phasesDir, ...)` then throws ENOTDIR and its catch block
 * returns `scope: SCOPE.UNREADABLE` (src/phase-locator.cts). This is
 * deterministic and cross-platform, unlike a `chmod`-based trick (repo rule:
 * IO failure via `mock.method`, never `chmod 0o000` — this sidesteps both by
 * not needing IO-failure injection into the CLI's own process at all).
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');
const parity = require('./helpers/6785-parity-rows.cjs');
const drift = require('../scripts/lint-completion-ratio-drift.cjs');
const { clampPercent } = require('../gsd-core/bin/lib/phase-lifecycle.cjs');
const { stateExtractField } = require('../gsd-core/bin/lib/state-document.cjs');
const { extractFrontmatter, stripFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
const { formatProgressMachineSegment } = require('../gsd-core/bin/lib/state-transition.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');

const REPO_ROOT = path.join(__dirname, '..');

// ─── Fixture helpers (mirrors tests/completion-ratio-single-owner.test.cjs) ─

function planningDirOf(cwd) {
  return path.join(cwd, '.planning');
}

function writeRoadmap(cwd, content) {
  fs.mkdirSync(planningDirOf(cwd), { recursive: true });
  fs.writeFileSync(path.join(planningDirOf(cwd), 'ROADMAP.md'), content);
}

function writeState(cwd, fields) {
  fs.mkdirSync(planningDirOf(cwd), { recursive: true });
  const lines = ['---'];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k}: ${v}`);
  lines.push('---', '');
  fs.writeFileSync(path.join(planningDirOf(cwd), 'STATE.md'), lines.join('\n'));
}

function writeFile(cwd, relPath, content) {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// Makes `.planning/phases` an UNREADABLE-as-a-directory node: a regular file
// where callers expect a directory. `fs.readdirSync` on it throws ENOTDIR,
// which `listMilestonePhaseDirs` (src/phase-locator.cts) catches and reports
// as `scope: SCOPE.UNREADABLE` — the real production catch path, not a mock.
function makePhasesDirUnreadable(cwd) {
  fs.mkdirSync(planningDirOf(cwd), { recursive: true });
  fs.writeFileSync(path.join(planningDirOf(cwd), 'phases'), 'not a directory\n');
}

// COMPLETE-scope fixture: v1.0 is the current (and only) milestone, one
// Complete phase and one Planned phase.
function buildCompleteFixture(cwd) {
  writeState(cwd, { milestone: 'v1.0' });
  writeRoadmap(cwd, [
    '## v1.0 Current 🚧',
    '',
    '### Phase 1: Foo',
    '',
    '### Phase 2: Bar',
  ].join('\n'));
  writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
  writeFile(cwd, '.planning/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');
  writeFile(cwd, '.planning/phases/02-bar/02-01-PLAN.md', '# Plan\n');
}

// TRUNCATED-scope fixture: STATE asserts v2.0, whose ROADMAP heading is
// found but whose OWN window has no Phase entries, while the document (under
// v1.0) does — classifyMilestoneWindow row 8 (src/roadmap-parser.cts).
function buildTruncatedFixture(cwd) {
  writeState(cwd, { milestone: 'v2.0' });
  writeRoadmap(cwd, [
    '## v1.0 Planned',
    '',
    '### Phase 1: Foo',
    '',
    '## v2.0 Current 🚧',
  ].join('\n'));
}

// UNSCOPED-scope fixture: STATE asserts a version with no matching ROADMAP
// heading at all (classifyMilestoneWindow row 5).
function buildUnscopedFixture(cwd) {
  writeState(cwd, { milestone: 'v9.9' });
  writeRoadmap(cwd, [
    '## v1.0 Current 🚧',
    '',
    '### Phase 1: Foo',
  ].join('\n'));
  writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
}

// UNREADABLE-scope fixture: a valid milestone window, but the phases
// directory itself cannot be enumerated.
function buildUnreadableFixture(cwd) {
  writeState(cwd, { milestone: 'v1.0' });
  writeRoadmap(cwd, [
    '## v1.0 Current 🚧',
    '',
    '### Phase 1: Foo',
  ].join('\n'));
  makePhasesDirUnreadable(cwd);
}

function analyzeRaw(cwd) {
  const result = runGsdTools(['roadmap', 'analyze', '--cwd', cwd, '--raw'], cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

function queryProgressRaw(cwd) {
  const result = runGsdTools(['query', 'progress', '--cwd', cwd, '--raw'], cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

function statsRaw(cwd) {
  const result = runGsdTools(['stats', '--cwd', cwd, '--raw'], cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

function stateUpdateProgressRaw(cwd) {
  const result = runGsdTools(['state', 'update-progress', '--cwd', cwd, '--raw'], cwd);
  assert.strictEqual(result.success, true, result.error);
  return result.output;
}

function stateJsonRaw(cwd) {
  const result = runGsdTools(['state', 'json', '--cwd', cwd, '--raw'], cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

// ═════════════════════════════════════════════════════════════════════════
// A. Rule 4 at each consumer's OBSERVABLE output (ADR Decision 4c)
// ═════════════════════════════════════════════════════════════════════════

describe('A. rule 4 — a non-COMPLETE scope renders no percentage, at the CLI surface', () => {
  test('A1: roadmap analyze --json, COMPLETE scope -> numeric progress_percent', (t) => {
    const cwd = createTempDir('gsd-3217-a1-');
    t.after(() => cleanup(cwd));
    buildCompleteFixture(cwd);
    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(typeof analyzed.progress_percent, 'number');
    assert.strictEqual(analyzed.progress_percent, 50);
    // Finding 2: `progress_scope` is the field that governs `progress_percent`
    // specifically — it must be exposed (not merely equal to `scope` by
    // coincidence on this fixture) so a consumer never has to infer it.
    assert.strictEqual(analyzed.progress_scope, SCOPE.COMPLETE);
  });

  test('A2: roadmap analyze --json, TRUNCATED scope -> progress_percent: null (never 0, never 100)', (t) => {
    const cwd = createTempDir('gsd-3217-a2-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixture(cwd);
    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.TRUNCATED);
    assert.strictEqual(analyzed.progress_percent, null);
    assert.notStrictEqual(analyzed.progress_percent, 0);
    assert.notStrictEqual(analyzed.progress_percent, 100);
  });

  test('A3: roadmap analyze --json, UNSCOPED scope -> progress_percent: null', (t) => {
    const cwd = createTempDir('gsd-3217-a3-');
    t.after(() => cleanup(cwd));
    buildUnscopedFixture(cwd);
    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.UNSCOPED);
    assert.strictEqual(analyzed.progress_percent, null);
  });

  test('A4: roadmap analyze --json, UNREADABLE phases dir -> progress_percent: null', (t) => {
    const cwd = createTempDir('gsd-3217-a4-');
    t.after(() => cleanup(cwd));
    buildUnreadableFixture(cwd);
    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.progress_percent, null);
    // Finding 2's exact repro shape: the top-level `scope` (heading-windowing
    // identity) is COMPLETE — the ROADMAP heading resolves fine — while
    // `progress_scope` (the listMilestonePhaseDirs scope that actually gates
    // `progress_percent`) is UNREADABLE. Without `progress_scope` a consumer
    // sees `scope: "complete"` next to `progress_percent: null` with nothing
    // in the JSON explaining why.
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(analyzed.progress_scope, SCOPE.UNREADABLE);
  });

  test('A5: query progress, non-COMPLETE scope -> percent: null, no number rendered', (t) => {
    const cwd = createTempDir('gsd-3217-a5-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixture(cwd);
    const rendered = queryProgressRaw(cwd);
    assert.strictEqual(rendered.phase_scope, SCOPE.TRUNCATED);
    assert.strictEqual(rendered.percent, null);
  });

  test('A6: stats, non-COMPLETE scope -> percent: null and plan_percent: null', (t) => {
    const cwd = createTempDir('gsd-3217-a6-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixture(cwd);
    const stats = statsRaw(cwd);
    assert.strictEqual(stats.phase_scope, SCOPE.TRUNCATED);
    assert.strictEqual(stats.percent, null);
    assert.strictEqual(stats.plan_percent, null);
  });

  test('A7: state update-progress, non-COMPLETE scope -> STATE.md Progress line untouched, no percentage written', (t) => {
    const cwd = createTempDir('gsd-3217-a7-');
    t.after(() => cleanup(cwd));
    buildUnscopedFixture(cwd);
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');
    writeFile(cwd, '.planning/STATE.md', fs.readFileSync(statePath, 'utf-8') + '\n**Progress:** [░░░░░░░░░░] 0%\n');
    const before = fs.readFileSync(statePath, 'utf-8');

    const output = stateUpdateProgressRaw(cwd);
    assert.strictEqual(output, 'false');

    const after = fs.readFileSync(statePath, 'utf-8');
    assert.strictEqual(after, before, 'STATE.md must not be modified when scope is not COMPLETE');
  });

  // A8 (workstream inventory, non-COMPLETE scope -> no percentage in the
  // projection): NOT covered. `buildWorkstreamInventory`
  // (src/workstream-inventory-builder.cts) is a pure projection whose caller
  // (workstream-inventory.cts) does not thread a real `SCOPE` value into its
  // inputs, and its own `milestoneScoped` is a pre-ADR-3180 bespoke boolean
  // that cannot distinguish TRUNCATED from UNSCOPED from UNREADABLE. Doing
  // this honestly requires either widening `WorkstreamInventory.progress_percent`
  // from `number` to `number | null` (an explicitly out-of-scope
  // return-type re-architecture per this phase's design doc, "Known limits")
  // or reusing the bespoke boolean as a `Scope` stand-in (exactly the
  // textual-proxy-for-a-data-flow-property this phase's own guard section
  // rejects). See the written-reason comment at
  // src/workstream-inventory-builder.cts's `progress_percent` field. A bare
  // `return` here is this repo's documented PASS-not-skip shape for a row
  // this phase deliberately leaves un-migrated, rather than silently
  // omitting the row.
  test('A8: workstream inventory — NOT migrated this phase (written reason above; see src/workstream-inventory-builder.cts)', () => {
    return;
  });

  test('A9: cross-surface — one non-COMPLETE fixture, none of roadmap analyze / query progress / stats renders a number', (t) => {
    const cwd = createTempDir('gsd-3217-a9-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixture(cwd);

    const analyzed = analyzeRaw(cwd);
    const progress = queryProgressRaw(cwd);
    const stats = statsRaw(cwd);

    assert.strictEqual(analyzed.scope, SCOPE.TRUNCATED);
    assert.strictEqual(progress.phase_scope, SCOPE.TRUNCATED);
    assert.strictEqual(stats.phase_scope, SCOPE.TRUNCATED);

    assert.strictEqual(analyzed.progress_percent, null);
    assert.strictEqual(progress.percent, null);
    assert.strictEqual(stats.percent, null);
    assert.strictEqual(stats.plan_percent, null);
  });

  test('A10: state json --raw, UNREADABLE phases dir -> progress.percent is ABSENT (not 0, not null-valued)', (t) => {
    const cwd = createTempDir('gsd-3217-a10-');
    t.after(() => cleanup(cwd));
    buildUnreadableFixture(cwd);

    const built = stateJsonRaw(cwd);
    // buildStateFrontmatter's established convention (unchanged by this
    // phase): a null percent is OMITTED from `progress`, never emitted as
    // `percent: 0` or `percent: null`. Before finding 1's fix this hardcoded
    // SCOPE.COMPLETE and, because the ROADMAP heading gave a real
    // totalPhases=1 with disk-scanned completedPhases=0 (the phases dir
    // being unreadable collapses to an empty scanned set), rendered an
    // EARNED-LOOKING but untrustworthy `percent: 0`.
    assert.ok(built.progress === undefined || !('percent' in built.progress));
  });

  test('A11 (finding-1 repro): one genuinely UNREADABLE-phases-dir fixture — state json / roadmap analyze / stats / query progress / state update-progress ALL withhold, none renders a number', (t) => {
    const cwd = createTempDir('gsd-3217-a11-');
    t.after(() => cleanup(cwd));
    buildUnreadableFixture(cwd);
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');
    const before = fs.readFileSync(statePath, 'utf-8');

    const built = stateJsonRaw(cwd);
    const analyzed = analyzeRaw(cwd);
    const stats = statsRaw(cwd);
    const progress = queryProgressRaw(cwd);
    const updateOutput = stateUpdateProgressRaw(cwd);

    assert.ok(built.progress === undefined || !('percent' in built.progress), 'state json must not render a percent');
    assert.strictEqual(analyzed.progress_percent, null, 'roadmap analyze must withhold');
    assert.strictEqual(analyzed.progress_scope, SCOPE.UNREADABLE, 'roadmap analyze must expose WHY via progress_scope');
    assert.strictEqual(stats.percent, null, 'stats must withhold');
    assert.strictEqual(stats.phase_scope, SCOPE.UNREADABLE);
    assert.strictEqual(progress.percent, null, 'query progress must withhold');
    assert.strictEqual(progress.phase_scope, SCOPE.UNREADABLE);
    assert.strictEqual(updateOutput, 'false', 'state update-progress must not write');

    const after = fs.readFileSync(statePath, 'utf-8');
    assert.strictEqual(after, before, 'state update-progress must leave STATE.md untouched');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// B. The negative space — a real 0 must survive (over-withholding guard)
// ═════════════════════════════════════════════════════════════════════════

describe('B. negative space — a REAL 0 under COMPLETE must still render', () => {
  test('B1: COMPLETE scope, zero phases in a freshly-declared milestone -> 0, rendered (not withheld)', (t) => {
    const cwd = createTempDir('gsd-3217-b1-');
    t.after(() => cleanup(cwd));
    writeState(cwd, { milestone: 'v1.0' });
    writeRoadmap(cwd, ['## v1.0 Current 🚧', ''].join('\n'));
    fs.mkdirSync(path.join(planningDirOf(cwd), 'phases'), { recursive: true });

    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(analyzed.progress_percent, 0);

    const progress = queryProgressRaw(cwd);
    assert.strictEqual(progress.phase_scope, SCOPE.COMPLETE);
    assert.strictEqual(progress.percent, 0);
  });

  test('B2: COMPLETE scope, denominator 0 (plans exist in no phase) -> 0 (rule 2, unchanged)', (t) => {
    const cwd = createTempDir('gsd-3217-b2-');
    t.after(() => cleanup(cwd));
    writeState(cwd, { milestone: 'v1.0' });
    writeRoadmap(cwd, ['## v1.0 Current 🚧', '', '### Phase 1: Foo'].join('\n'));
    // Phase directory exists but has no PLAN files at all -> denominator 0.
    fs.mkdirSync(path.join(planningDirOf(cwd), 'phases', '01-foo'), { recursive: true });

    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(analyzed.total_plans, 0);
    assert.strictEqual(analyzed.progress_percent, 0);
  });

  test('B3: COMPLETE scope, all phases complete -> 100', (t) => {
    const cwd = createTempDir('gsd-3217-b3-');
    t.after(() => cleanup(cwd));
    writeState(cwd, { milestone: 'v1.0' });
    writeRoadmap(cwd, ['## v1.0 Current 🚧', '', '### Phase 1: Foo'].join('\n'));
    writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
    writeFile(cwd, '.planning/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');

    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(analyzed.progress_percent, 100);
  });

  test('B4: a free-form legacy ROADMAP is COMPLETE for windowing (§7.1) — its percentage must NOT be lost', (t) => {
    const cwd = createTempDir('gsd-3217-b4-');
    t.after(() => cleanup(cwd));
    // No STATE.md, no versioned milestone headings at all — the classic
    // free-form legacy shape (classifyMilestoneWindow row 3).
    writeRoadmap(cwd, ['# ROADMAP', '', '### Phase 1: Foo'].join('\n'));
    writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');

    const analyzed = analyzeRaw(cwd);
    // Identity scope is UNSCOPED for a free-form roadmap, but WINDOWING scope
    // (what gates progress_percent here) must be COMPLETE per §7.1.
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(typeof analyzed.progress_percent, 'number');
    assert.strictEqual(analyzed.progress_percent, 0);
  });

  test('B5: boundary on the denominator under COMPLETE: 0, 1, >1', (t) => {
    const cwd = createTempDir('gsd-3217-b5-');
    t.after(() => cleanup(cwd));
    writeState(cwd, { milestone: 'v1.0' });
    writeRoadmap(cwd, ['## v1.0 Current 🚧', '', '### Phase 1: Foo'].join('\n'));

    // Denominator 0: no PLAN files.
    fs.mkdirSync(path.join(planningDirOf(cwd), 'phases', '01-foo'), { recursive: true });
    assert.strictEqual(analyzeRaw(cwd).progress_percent, 0);

    // Denominator 1, completed: 1/1 -> 100.
    writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
    writeFile(cwd, '.planning/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');
    assert.strictEqual(analyzeRaw(cwd).progress_percent, 100);

    // Denominator >1: add a second, incomplete plan -> 1/2 -> 50.
    writeFile(cwd, '.planning/phases/01-foo/01-02-PLAN.md', '# Plan\n');
    assert.strictEqual(analyzeRaw(cwd).progress_percent, 50);
  });

  test('B6: null vs 0 are distinguishable by a typed consumer', (t) => {
    const cwd = createTempDir('gsd-3217-b6-');
    t.after(() => cleanup(cwd));
    writeState(cwd, { milestone: 'v1.0' });
    writeRoadmap(cwd, ['## v1.0 Current 🚧', ''].join('\n'));
    fs.mkdirSync(path.join(planningDirOf(cwd), 'phases'), { recursive: true });
    const zeroCase = analyzeRaw(cwd);
    assert.strictEqual(zeroCase.progress_percent, 0);
    assert.notStrictEqual(zeroCase.progress_percent, null);

    cleanup(cwd);
    const cwd2 = createTempDir('gsd-3217-b6b-');
    t.after(() => cleanup(cwd2));
    buildTruncatedFixture(cwd2);
    const nullCase = analyzeRaw(cwd2);
    assert.strictEqual(nullCase.progress_percent, null);
    assert.notStrictEqual(nullCase.progress_percent, 0);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// C. Rule 3 at cmdRoadmapAnalyze — the site Phase 3 did not reach
// ═════════════════════════════════════════════════════════════════════════

describe('C. rule 3 at roadmap analyze — progress_percent routed through listMilestonePhaseDirs', () => {
  // One fixture exercising C1 and C3 together: a backlog/sentinel dir
  // (999.1-backlog, fully "complete") and a phase outside the current
  // milestone window (01-foo, under v1.0, fully "complete") must both be
  // excluded from progress_percent's numerator AND denominator — only
  // 02-bar (under the current v2.0 window) may count.
  function buildScopedFixture(cwd) {
    writeState(cwd, { milestone: 'v2.0' });
    writeRoadmap(cwd, [
      '## v1.0 Old',
      '',
      '### Phase 1: Foo',
      '',
      '## v2.0 Current 🚧',
      '',
      '### Phase 2: Bar',
    ].join('\n'));
    // Out-of-window, fully complete — must not inflate the scoped total.
    writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
    writeFile(cwd, '.planning/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');
    // In-window, incomplete.
    writeFile(cwd, '.planning/phases/02-bar/02-01-PLAN.md', '# Plan\n');
    // Backlog/sentinel, fully complete — must never count as a milestone phase.
    writeFile(cwd, '.planning/phases/999.1-backlog/999.1-01-PLAN.md', '# Plan\n');
    writeFile(cwd, '.planning/phases/999.1-backlog/999.1-01-SUMMARY.md', '# Summary\n');
  }

  test('C1 + C3: numerator/denominator are the listMilestonePhaseDirs-scoped set only — no inflation from backlog or out-of-window dirs', (t) => {
    const cwd = createTempDir('gsd-3217-c1c3-');
    t.after(() => cleanup(cwd));
    buildScopedFixture(cwd);

    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    // Only 02-bar's 1 plan / 0 summaries — not 01-foo's or the backlog's.
    assert.strictEqual(analyzed.total_plans, 1);
    assert.strictEqual(analyzed.total_summaries, 0);
    assert.strictEqual(analyzed.progress_percent, 0);
    assert.notStrictEqual(analyzed.progress_percent, 100, 'the two complete-but-excluded dirs must not leak in');
  });

  test('C2: roadmap analyze vs stats vs query progress on one fixture report the SAME percentage', (t) => {
    const cwd = createTempDir('gsd-3217-c2-');
    t.after(() => cleanup(cwd));
    buildScopedFixture(cwd);

    const analyzed = analyzeRaw(cwd);
    const progress = queryProgressRaw(cwd);
    const stats = statsRaw(cwd);

    assert.strictEqual(analyzed.progress_percent, 0);
    assert.strictEqual(progress.percent, 0);
    assert.strictEqual(stats.plan_percent, 0);
    assert.strictEqual(analyzed.progress_percent, progress.percent);
    assert.strictEqual(progress.percent, stats.plan_percent);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// E. Tier-2 regression surface
// ═════════════════════════════════════════════════════════════════════════

describe('E. Tier-2 regression surface', () => {
  test('E1: a consumer parsing progress_percent as always-numeric must now handle null — pins the new nullable contract', (t) => {
    const cwd = createTempDir('gsd-3217-e1-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixture(cwd);
    const analyzed = analyzeRaw(cwd);
    // Deliberate Tier-2 break, pinned: an always-numeric parse of
    // `progress_percent` (e.g. `Number(progress_percent).toFixed(0)`) would
    // have silently coerced this to "NaN" or "0" pre-#3217. It is `null`.
    assert.strictEqual(analyzed.progress_percent, null);
    assert.throws(() => {
      if (typeof analyzed.progress_percent !== 'number') throw new TypeError('progress_percent is not always numeric');
    }, TypeError);
  });

  test('E2: existing power-proof / consumer-identity fixture (tests/completion-ratio-single-owner.test.cjs) still resolves COMPLETE and matches clampPercent(owner totals)', (t) => {
    // Reuses that file's own fixture shape (a clean single-milestone project)
    // to confirm this phase's routing change does not alter the COMPLETE
    // case those pre-existing tests assert on.
    const cwd = createTempDir('gsd-3217-e2-');
    t.after(() => cleanup(cwd));
    buildCompleteFixture(cwd);
    const analyzed = analyzeRaw(cwd);
    assert.strictEqual(analyzed.scope, SCOPE.COMPLETE);
    assert.strictEqual(analyzed.progress_percent, clampPercent(analyzed.total_summaries, analyzed.total_plans));
  });

  test('E3: scripts/lint-completion-ratio-drift.cjs on the real tree — still an earned 0 for rules 1-2', () => {
    const violations = drift.scanRepo(REPO_ROOT);
    assert.deepStrictEqual(violations, []);
  });

  test('E4: a deliberate arithmetic re-derivation fixture is still flagged — the existing guard keeps working, unmodified by this phase', () => {
    const line = 'const p = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;';
    const out = drift.findCompletionRatioDrift(line, 'src/somewhere.cts');
    assert.strictEqual(out.length, 1);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// F/G/H. `state sync` (cmdStateSync) — BLOCKER fix (post-review, #3217)
//
// cmdStateSync's own disk scan (`entries`, ~state.cts:3113) is UNFILTERED by
// the real milestone window — it only drops retired phase numbers (#1514).
// A phase directory outside the real window (or present while the window
// itself is TRUNCATED/UNSCOPED) still counted toward totalDiskPlans /
// totalDiskSummaries / diskCompletedPhases, and the percent gate hardcoded
// SCOPE.COMPLETE, so a non-COMPLETE window could still compute and WRITE a
// fabricated percentage into STATE.md's body. Fixed by threading the real
// `listMilestonePhaseDirs` scope through the same gate `computeProgressPercent`
// already enforces for every other consumer.
// ═════════════════════════════════════════════════════════════════════════

// UNSCOPED-row-4 fixture: no milestone asserted in STATE.md at all
// (`versionResolved` false) while the ROADMAP carries versioned milestone
// headings (`hasVersionedMilestones` true) — classifyMilestoneWindow row 4,
// distinct from the row-5 fixture above (which asserts an unmatched version).
// A completed phase directory is included so the pre-fix hardcoded-COMPLETE
// disk scan has real numbers to fabricate a percentage from.
function buildUnscopedRow4Fixture(cwd) {
  writeState(cwd, {});
  writeRoadmap(cwd, [
    '## v1.0 Shipped',
    '',
    '### Phase 1: Foo',
  ].join('\n'));
  writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
  writeFile(cwd, '.planning/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');
}

// TRUNCATED fixture (mirrors buildTruncatedFixture above) but WITH a
// completed phase directory on disk — the empty-window/empty-phases-dir
// shape above never exercises cmdStateSync's fabrication bug because
// cmdStateSync returns early ({ changes: [] }) when `.planning/phases`
// itself does not exist. This variant makes the phases dir real so the
// disk-scan gate is actually reached.
function buildTruncatedFixtureWithPhaseDir(cwd) {
  writeState(cwd, { milestone: 'v2.0' });
  writeRoadmap(cwd, [
    '## v1.0 Planned',
    '',
    '### Phase 1: Foo',
    '',
    '## v2.0 Current 🚧',
  ].join('\n'));
  writeFile(cwd, '.planning/phases/01-foo/01-01-PLAN.md', '# Plan\n');
  writeFile(cwd, '.planning/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');
}

// A COMPLETE-scope fixture whose disk-derived percent is a genuine 0 (empty
// milestone window, empty phases dir) — the over-withholding guard (rule 2
// negative space) for the WRITE path specifically.
function buildSyncCompleteZeroFixture(cwd) {
  writeState(cwd, { milestone: 'v1.0' });
  writeRoadmap(cwd, ['## v1.0 Current 🚧', ''].join('\n'));
  fs.mkdirSync(path.join(planningDirOf(cwd), 'phases'), { recursive: true });
}

// Appends a syncable body (STATE.md's frontmatter is already written by
// writeState/buildXFixture above) carrying a `Progress:` line that
// `state-transition.cts`'s syncCore can locate and, if warranted, replace —
// `stateExtractField`'s plain-line pattern (`^Progress:`). `initialPercent`
// lets a test start from a value distinguishable from both 0 and any
// fabricated disk-derived number.
function appendSyncableBody(cwd, initialPercent) {
  const statePath = path.join(planningDirOf(cwd), 'STATE.md');
  const existing = fs.readFileSync(statePath, 'utf-8');
  fs.writeFileSync(
    statePath,
    existing + [
      '',
      '# GSD State',
      '',
      '## Configuration',
      'Total Plans in Phase: 1',
      `Progress: [░░░░░░░░░░] ${initialPercent}`,
      'Last Activity: 2020-01-01',
      '',
    ].join('\n'),
  );
}

function stateSyncRaw(cwd) {
  const result = runGsdTools(['state', 'sync', '--cwd', cwd, '--raw'], cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

describe('F. state sync (cmdStateSync) — BLOCKER: withhold on a non-COMPLETE scope, never fabricate', () => {
  test('F1: TRUNCATED window — no Progress rewrite, a skip entry appears in changes, body carries no fabricated percent', (t) => {
    const cwd = createTempDir('gsd-3217-f1-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixtureWithPhaseDir(cwd);
    appendSyncableBody(cwd, '0%');
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');

    const out = stateSyncRaw(cwd);
    assert.strictEqual(out.synced, true);
    assert.ok(
      out.changes.some((c) => /^Progress: skipped/.test(c) && /#3217/.test(c)),
      `expected a #3217 skip entry in changes, got: ${JSON.stringify(out.changes)}`,
    );
    assert.ok(
      !out.changes.some((c) => /^Progress: \[/.test(c)),
      `must not record a Progress bar rewrite, got: ${JSON.stringify(out.changes)}`,
    );

    const after = fs.readFileSync(statePath, 'utf-8');
    assert.ok(after.includes('Progress: [░░░░░░░░░░] 0%'), 'body Progress line must be untouched');
    assert.ok(!/100%/.test(after), 'must never fabricate 100% (the pre-fix defect: disk scan saw 1/1 complete)');
  });

  test('F2: UNSCOPED row 4 (no milestone asserted, ROADMAP has versioned headings) — same withholding', (t) => {
    const cwd = createTempDir('gsd-3217-f2-');
    t.after(() => cleanup(cwd));
    buildUnscopedRow4Fixture(cwd);
    appendSyncableBody(cwd, '0%');
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');

    const out = stateSyncRaw(cwd);
    assert.ok(
      out.changes.some((c) => /^Progress: skipped/.test(c) && /#3217/.test(c)),
      `expected a #3217 skip entry, got: ${JSON.stringify(out.changes)}`,
    );
    assert.ok(!out.changes.some((c) => /^Progress: \[/.test(c)));

    const after = fs.readFileSync(statePath, 'utf-8');
    assert.ok(after.includes('Progress: [░░░░░░░░░░] 0%'), 'body Progress line must be untouched');
    assert.ok(!/100%/.test(after), 'must never fabricate 100%');
  });

  test('F3: UNSCOPED row 5 (asserted version with no matching heading) — unchanged: the pre-existing #1761 guard still fires first', (t) => {
    const cwd = createTempDir('gsd-3217-f3-');
    t.after(() => cleanup(cwd));
    buildUnscopedFixture(cwd);
    appendSyncableBody(cwd, '0%');

    const out = stateSyncRaw(cwd);
    assert.ok(
      out.changes.some((c) => /^Progress: skipped/.test(c) && /#1761/.test(c)),
      `row 5 must still hit the pre-existing #1761 guard, got: ${JSON.stringify(out.changes)}`,
    );
    // The new #3217 gate is orthogonal and must never fire once #1761 already
    // skipped — only one skip entry should be recorded.
    assert.strictEqual(out.changes.filter((c) => /^Progress: skipped/.test(c)).length, 1);
    assert.ok(!out.changes.some((c) => /#3217/.test(c)));
  });

  test('F4: COMPLETE scope, genuine 0 — still WRITTEN (over-withholding guard)', (t) => {
    const cwd = createTempDir('gsd-3217-f4-');
    t.after(() => cleanup(cwd));
    buildSyncCompleteZeroFixture(cwd);
    appendSyncableBody(cwd, '100%');
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');

    const out = stateSyncRaw(cwd);
    assert.ok(
      out.changes.some((c) => /^Progress: .* -> \[░{10}\] 0%$/.test(c)),
      `expected a real 0% write, got: ${JSON.stringify(out.changes)}`,
    );
    assert.ok(!out.changes.some((c) => /^Progress: skipped/.test(c)), 'a COMPLETE scope must never skip');

    const after = fs.readFileSync(statePath, 'utf-8');
    assert.ok(/Progress: \[░{10}\] 0%/.test(after), 'body must carry the real 0%, not the stale 100%');
  });
});

describe('G. cross-surface — one non-COMPLETE fixture, ALL FIVE surfaces withhold (the assertion that would have caught the defect)', () => {
  test('G1: state sync / state json / roadmap analyze / stats / query progress all agree on withholding', (t) => {
    const cwd = createTempDir('gsd-3217-g1-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixtureWithPhaseDir(cwd);
    appendSyncableBody(cwd, '0%');
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');

    const syncOut = stateSyncRaw(cwd);
    const jsonOut = stateJsonRaw(cwd);
    const analyzed = analyzeRaw(cwd);
    const stats = statsRaw(cwd);
    const progress = queryProgressRaw(cwd);

    assert.ok(
      syncOut.changes.some((c) => /^Progress: skipped/.test(c)),
      'state sync must withhold (skip entry present)',
    );
    assert.ok(!syncOut.changes.some((c) => /^Progress: \[/.test(c)), 'state sync must not rewrite Progress');
    assert.ok(jsonOut.progress === undefined || !('percent' in jsonOut.progress), 'state json must withhold');
    assert.strictEqual(analyzed.progress_percent, null, 'roadmap analyze must withhold');
    assert.strictEqual(stats.percent, null, 'stats must withhold');
    assert.strictEqual(progress.percent, null, 'query progress must withhold');

    const afterSync = fs.readFileSync(statePath, 'utf-8');
    assert.ok(afterSync.includes('Progress: [░░░░░░░░░░] 0%'), 'body Progress line untouched by state sync');
    assert.ok(!/100%/.test(afterSync), 'state sync must never fabricate 100% on this fixture');
  });
});

describe('H. self-consistency — after state sync, STATE.md body and frontmatter never contradict each other', () => {
  test('H1: non-COMPLETE scope — body carries no fabricated percent AND frontmatter progress: carries no percent key', (t) => {
    const cwd = createTempDir('gsd-3217-h1-');
    t.after(() => cleanup(cwd));
    buildTruncatedFixtureWithPhaseDir(cwd);
    appendSyncableBody(cwd, '0%');
    const statePath = path.join(planningDirOf(cwd), 'STATE.md');

    stateSyncRaw(cwd);
    const after = fs.readFileSync(statePath, 'utf-8');

    // Body half: the Progress: bar line must still read 0%, never 100%.
    assert.ok(/Progress: \[░{10}\] 0%/.test(after), 'body Progress line must remain at 0%');

    // Frontmatter half: syncStateFrontmatter (called from writeStateMd on
    // every write, including this one) regenerates the YAML block via the
    // already-fixed buildStateFrontmatter — its progress: sub-block must
    // omit `percent` entirely on this non-COMPLETE fixture. Before this fix
    // the two halves could disagree within the SAME write: frontmatter
    // (already scoped) omitted percent while the body (hardcoded
    // SCOPE.COMPLETE) rendered one.
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses STATE.md this test just wrote via a fixture, fixed-size test-controlled content
    const fmMatch = after.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, 'STATE.md must carry a frontmatter block after a write');
    assert.ok(!/^\s*percent:/m.test(fmMatch[1]), 'frontmatter progress: block must not carry a percent key');

    // The self-contradiction shape this test guards against: body renders a
    // percent while frontmatter's own progress: block has none (or vice
    // versa). Assert directly that no percent digit sequence beyond the
    // untouched-0% line's own "0%" appears anywhere else in the body.
    const percentTokens = after.match(/\d+%/g) || [];
    assert.deepStrictEqual(percentTokens, ['0%'], `no other percentage may appear anywhere in STATE.md, got: ${JSON.stringify(percentTokens)}`);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// I. #3597 regression — `--ws <name> progress` scope must come from the
//    WORKSTREAM's own ROADMAP, not the root one.
//
// listMilestonePhaseDirs (src/phase-locator.cts) destructured its `ws` option
// with `= null`, an EXPLICIT "force project root" request, and forwarded that
// to getMilestonePhaseFilter -> planningDir(cwd, null) -> always the root
// .planning/ROADMAP.md — while every phasesDir passed in by callers (e.g.
// cmdProgressRender, src/commands.cts) is derived AMBIENTLY via
// planningPaths(cwd)/planningDir(cwd) with no explicit ws, i.e. already
// workstream-scoped. Once `workstream create` migrates the root ROADMAP away,
// that root read throws, scope collapses to UNREADABLE, and
// computeProgressPercent correctly (ADR-3180 §7.6 rule 4) withholds the
// percentage — but only because the numerator (workstream-scoped phase dirs)
// and the window (root-scoped) were drawn from two different scoped sets
// (rule 3 violation). The fix defaults `ws` to `undefined` so it inherits the
// same ambient GSD_WORKSTREAM resolution as phasesDir.
// ═════════════════════════════════════════════════════════════════════════

describe('I. workstream scoping (#3597) — --ws <name> progress reads the WORKSTREAM roadmap, not root', () => {
  test('I1: workstream with its own ROADMAP and no root ROADMAP.md -> phase_scope COMPLETE, percent numeric', (t) => {
    const cwd = createTempDir('gsd-3597-i1-');
    t.after(() => cleanup(cwd));

    // No root .planning/ROADMAP.md at all — mirrors `workstream create`
    // migrating it away. Only the workstream's own planning tree exists.
    const wsPlanningDir = path.join(cwd, '.planning', 'workstreams', 'alpha');
    // The workstream's own STATE.md must assert the milestone (mirrors every
    // other fixture in this file via writeState) — without it, no milestone
    // is asserted at all and classifyMilestoneWindow reports UNSCOPED
    // regardless of the ws-forwarding fix under test here.
    writeFile(cwd, '.planning/workstreams/alpha/STATE.md', ['---', 'milestone: v1.0', '---', ''].join('\n'));
    writeFile(cwd, '.planning/workstreams/alpha/ROADMAP.md', [
      '## v1.0 Current 🚧',
      '',
      '### Phase 1: Foo',
    ].join('\n'));
    writeFile(cwd, '.planning/workstreams/alpha/phases/01-foo/01-01-PLAN.md', '# Plan\n');
    writeFile(cwd, '.planning/workstreams/alpha/phases/01-foo/01-01-SUMMARY.md', '# Summary\n');
    assert.ok(fs.existsSync(wsPlanningDir), 'sanity: workstream planning dir was created');
    assert.ok(!fs.existsSync(path.join(planningDirOf(cwd), 'ROADMAP.md')), 'sanity: no root ROADMAP.md exists');

    const result = runGsdTools(['--ws', 'alpha', 'progress', '--cwd', cwd, '--raw'], cwd);
    assert.strictEqual(result.success, true, result.error);
    const rendered = JSON.parse(result.output);

    // This is the failing-first assertion: pre-fix, `ws` defaulted to `null`
    // inside listMilestonePhaseDirs, forcing the milestone window to the
    // (nonexistent) root ROADMAP.md -> phase_scope: "unreadable", percent: null.
    assert.strictEqual(rendered.phase_scope, SCOPE.COMPLETE);
    assert.strictEqual(rendered.percent, 100);
    assert.strictEqual(rendered.total_plans, 1);
    assert.strictEqual(rendered.total_summaries, 1);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// The guard — narrow syntactic check considered and DROPPED (documented)
// ═════════════════════════════════════════════════════════════════════════
//
// The design (`40-design.md`, "The guard") named one candidate narrow,
// syntactic structural check: a call to `listMilestonePhaseDirs(...)` whose
// `.value` is read while `.scope` is never bound in the same function. This
// was prototyped and REJECTED against the real tree: `src/milestone.cts` has
// three call sites (`~697`, `~753`, `~881`) that read only `.value` from
// `listMilestonePhaseDirs` — legitimately, because they use the directory
// list for milestone ARCHIVING, not percentage rendering, and have nothing to
// do with rule 3/4 at all. A purely syntactic "was `.scope` bound" check
// cannot distinguish "this consumer renders a percentage" from "this
// consumer does something else with the directory list" — exactly the
// false-positive class the design's own "guard" section predicts for a
// textual proxy over a data-flow property. Per this phase's explicit
// instruction ("if it produces false positives on the real tree, drop it and
// say so"), no such check was added to
// scripts/lint-completion-ratio-drift.cjs; the existing arithmetic-detection
// guard (rules 1-2) is unchanged, and this phase's real enforcement is the
// consumer-identity tests in sections A-C above (ADR Decision 4b/4c).

// ═════════════════════════════════════════════════════════════════════════
// J. #7455 — one composition for the milestone percentage (ADR-4629 §8.5):
//    every phase counts equally, an open phase earns credit per finished plan.
// ═════════════════════════════════════════════════════════════════════════

// The table and property tests of computeProgressPercent and collectOpenPhases
// are in tests/state-document.test.cjs.

// ─── Command fixtures ─────────────────────────────────────────────────────

/** A phase folder spec: `n/m` plans summarized, verified when `complete`. */
const ph = (plans, summaries, complete = false) => ({ plans, summaries, complete });
const DONE = ph(10, 10, true);
const FIXTURE_ROW1 = [ph(13, 13, true), ph(13, 13, true), ph(13, 7)];
const FIXTURE_ROW4 = [ph(14, 13, true), ph(13, 13, true), ph(13, 13, true)];
const FIXTURE_ROW11 = [DONE, ph(10, 5), ph(10, 2)];

function writePhase(cwd, number, spec) {
  const id = String(number).padStart(2, '0');
  const dir = `.planning/phases/${id}-p${number}`;
  fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  for (let i = 1; i <= spec.plans; i++) {
    const plan = `${dir}/${id}-${String(i).padStart(2, '0')}`;
    writeFile(cwd, `${plan}-PLAN.md`, '# Plan\n');
    if (i <= spec.summaries) writeFile(cwd, `${plan}-SUMMARY.md`, '# Summary\n');
  }
  if (spec.complete) writeFile(cwd, `${dir}/${id}-VERIFICATION.md`, '---\nstatus: passed\n---\n\n# Verification\n');
}

function makeProject(t, { phases = [], declared = phases.length, progress, roadmapComplete = [], crlf = false } = {}) {
  const cwd = createTempDir('gsd-7455-');
  t.after(() => cleanup(cwd));
  const eol = (text) => (crlf ? text.replace(/\n/g, '\r\n') : text);
  const roadmap = ['# Roadmap', '', '## v1.0 Current', ''];
  for (let n = 1; n <= declared; n++) roadmap.push(`### Phase ${n}: p${n}`, '');
  if (roadmapComplete.length > 0) {
    roadmap.push('## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|');
    for (const n of roadmapComplete) roadmap.push(`| ${n}. p${n} | 1/1 | Complete | 2026-01-01 |`);
    roadmap.push('');
  }
  writeRoadmap(cwd, eol(roadmap.join('\n')));
  fs.mkdirSync(path.join(cwd, '.planning', 'phases'), { recursive: true });
  phases.forEach((spec, i) => { if (spec) writePhase(cwd, i + 1, spec); });
  const state = ['---', 'gsd_state_version: 1.0', 'milestone: v1.0', 'milestone_name: Current', 'status: executing'];
  if (progress) state.push('progress:', ...Object.entries(progress).map(([k, v]) => `  ${k}: ${v}`));
  state.push('---', '', '# Project State', '', '## Current Position', '', 'Phase: 1', 'Status: Executing',
    'Total Phases: 3', 'Total Plans in Phase: 1', 'Last Activity: 2026-01-01', 'Progress: [░░░░░░░░░░] 0%', '',
    '## Accumulated Context', '', '### Decisions', '', 'None yet.', '');
  writeFile(cwd, '.planning/STATE.md', eol(state.join('\n')));
  return cwd;
}

function run(cwd, args) {
  const result = runGsdTools(args, cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

const addDecision = (cwd) => run(cwd, ['state', 'add-decision', '--summary', 'x']);

function readState(cwd) {
  const content = fs.readFileSync(path.join(cwd, '.planning', 'STATE.md'), 'utf-8');
  const progress = {};
  for (const [k, v] of Object.entries(extractFrontmatter(content).progress || {})) progress[k] = Number(v);
  const line = stateExtractField(stripFrontmatter(content), 'Progress') || '';
  const match = /(\d+)%/.exec(line);
  return { progress, bodyPercent: match ? Number(match[1]) : null };
}

describe('J. #7455 — commands write the composed percent', () => {
  test('percent rises with each finished plan of the open phase (#4210)', (t) => {
    const seen = [0, 1, 7, 12, 13].map((summaries) => {
      const cwd = makeProject(t, { phases: [ph(13, 13, true), ph(13, 13, true), ph(13, summaries)] });
      addDecision(cwd);
      return readState(cwd).progress.percent;
    });
    assert.deepStrictEqual(seen, [67, 69, 85, 97, 99]);
  });

  test('declared phases without plan files add nothing', (t) => {
    const cwd = makeProject(t, { phases: [ph(11, 11, true)], declared: 3 });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 33);
  });

  test('a finished phase that gains a plan keeps its credit (#4210)', (t) => {
    const cwd = makeProject(t, { phases: [ph(13, 13, true), ph(13, 13, true), ph(13, 13, true)] });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 100);
    writeFile(cwd, '.planning/phases/01-p1/01-14-PLAN.md', '# Plan\n');
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 100);
  });

  test('adding plans to the open phase may lower the percent', (t) => {
    const cwd = makeProject(t, { phases: FIXTURE_ROW1 });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 85);
    for (let i = 14; i <= 26; i++) writeFile(cwd, `.planning/phases/03-p3/03-${i}-PLAN.md`, '# Plan\n');
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 76);
  });

  test('a new ROADMAP phase lowers the percent', (t) => {
    const cwd = makeProject(t, { phases: [DONE], declared: 2 });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 50);
    fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), '### Phase 3: p3\n');
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 33);
  });

  test('a stored counter above the disk is kept and gives the percent no credit', (t) => {
    const cwd = makeProject(t, {
      phases: FIXTURE_ROW11,
      progress: { total_phases: 3, completed_phases: 2, total_plans: 30, completed_plans: 17, percent: 10 },
    });
    addDecision(cwd);
    const { progress } = readState(cwd);
    assert.strictEqual(progress.completed_phases, 2);
    // (1 finished + 5/10 + 2/10) of 3 phases.
    assert.strictEqual(progress.percent, 57);
  });

  test('ROADMAP-only completion is counted once', (t) => {
    const cwd = makeProject(t, { phases: FIXTURE_ROW11, roadmapComplete: [1, 2] });
    addDecision(cwd);
    const { progress } = readState(cwd);
    assert.strictEqual(progress.completed_phases, 2);
    assert.strictEqual(progress.percent, 73);
  });

  // The plans of an archived milestone were moved, not measured, so no percent is composed and the
  // stored one stays while the four counters are unchanged (#7266); a changed counter removes it.
  for (const [name, declared, expected] of [
    ['keeps the stored percent while the counters are unchanged', 3, 10],
    ['has no percent once a counter changes', 4, undefined],
  ]) {
    test(`an archived milestone ${name}`, (t) => {
      const cwd = makeProject(t, {
        declared,
        progress: { total_phases: 3, completed_phases: 2, total_plans: 10, completed_plans: 1, percent: 10 },
      });
      fs.mkdirSync(path.join(cwd, '.planning', 'milestones', 'v1.0-phases'), { recursive: true });
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.percent, expected);
    });
  }

  for (const [name, options, expected] of [
    ['an open phase', { phases: FIXTURE_ROW1 }, 85],
    ['a finished phase with an extra plan', { phases: FIXTURE_ROW4 }, 100],
    ['a ROADMAP-only completion', { phases: FIXTURE_ROW11, roadmapComplete: [1, 2] }, 73],
  ]) {
    test(`sync and resync write the same percent (#3583): ${name}`, (t) => {
      const cwd = makeProject(t, options);
      run(cwd, ['state', 'sync']);
      const synced = readState(cwd);
      addDecision(cwd);
      const after = readState(cwd);
      assert.deepStrictEqual(
        [synced.bodyPercent, synced.progress.percent, after.bodyPercent, after.progress.percent],
        [expected, expected, expected, expected],
      );
    });
  }

  for (const [name, options, expected] of [
    ['an open phase', { phases: FIXTURE_ROW1 }, 85],
    ['a stored counter above the disk', {
      phases: FIXTURE_ROW11,
      progress: { total_phases: 3, completed_phases: 2, total_plans: 30, completed_plans: 17, percent: 10 },
    }, 57],
  ]) {
    test(`update-progress prints what it wrote: ${name}`, (t) => {
      const cwd = makeProject(t, options);
      const out = run(cwd, ['state', 'update-progress']);
      const { progress, bodyPercent } = readState(cwd);
      assert.strictEqual(out.percent, expected);
      assert.strictEqual(progress.percent, expected);
      assert.strictEqual(bodyPercent, expected);
      assert.deepStrictEqual([out.completed, out.total], [progress.completed_plans, progress.total_plans]);
      assert.strictEqual(out.bar, formatProgressMachineSegment(expected));
    });
  }

  test('update-progress then add-decision keeps the percent', (t) => {
    const cwd = makeProject(t, { phases: FIXTURE_ROW1 });
    run(cwd, ['state', 'update-progress']);
    const first = readState(cwd).progress.percent;
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, first);
    assert.ok(first > 0);
  });

  for (const [name, phases] of [['with phase folders', [ph(4, 4, true), ph(9, 0)]], ['without phase folders', []]]) {
    test(`planned-phase does not write a phase count into the project total (#4314): ${name}`, (t) => {
      const stored = { total_phases: 2, completed_phases: 1, total_plans: 412, completed_plans: 4, percent: 50 };
      const cwd = makeProject(t, { phases, declared: 2, progress: stored });
      const out = run(cwd, ['state', 'planned-phase', '--phase', '2', '--plans', '9']);
      // #6279: a scan that measured no plans takes the total to 0.
      const expected = phases.length > 0 ? 13 : 0;
      assert.strictEqual(readState(cwd).progress.total_plans, expected);
      assert.strictEqual(out.updated.includes('progress.total_plans'), true);
    });
  }

  test('planned-phase without a phases folder keeps the stored project total (#4314)', (t) => {
    const stored = { total_phases: 2, completed_phases: 1, total_plans: 412, completed_plans: 4, percent: 50 };
    const cwd = makeProject(t, { declared: 2, progress: stored });
    fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
    run(cwd, ['state', 'planned-phase', '--phase', '2', '--plans', '9']);
    assert.strictEqual(readState(cwd).progress.total_plans, 412);
  });

  const PROGRESS_TABLE = (rows) => '## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n'
    + rows.map(([phase, status]) => `| ${phase} | 1/1 | ${status} | - |\n`).join('');
  const NOTHING_DONE = [
    ['a bulleted milestone beside shipped rows', 4,
      '# Roadmap\n\n## v0.9 Old\n\nShipped.\n\n## v1.0 Current\n\n- [ ] **Phase 4: a**\n- [ ] **Phase 5: b**\n\n'
      + PROGRESS_TABLE([['1. x', 'Complete'], ['2. y', 'Complete'], ['3. z', 'Complete']])],
    ['numbering restarted, the old rows still Complete', 1,
      '# Roadmap\n\n## v0.9 Old\n\n### Phase 1: o\n### Phase 2: p\n\n## v1.0 Current\n\n### Phase 1: a\n### Phase 2: b\n\n'
      + PROGRESS_TABLE([['1. o', 'Complete'], ['2. p', 'Complete'], ['1. a', 'Planned'], ['2. b', 'Planned']])],
  ];
  for (const [name, number, roadmap] of NOTHING_DONE) {
    for (const args of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync']]) {
      test(`nothing done stays at 0: ${name}: ${args[1]}`, (t) => {
        const phases = Array.from({ length: number }, (_, i) => (i === number - 1 ? ph(2, 0) : null));
        const cwd = makeProject(t, { phases, declared: 0 });
        writeRoadmap(cwd, roadmap);
        run(cwd, args);
        const { progress } = readState(cwd);
        assert.deepStrictEqual([progress.completed_phases, progress.percent], [0, 0]);
      });
    }
  }

  test('a kept completion belongs to the phase whose verification is stale', (t) => {
    const cwd = makeProject(t, { phases: [ph(2, 2, true), ph(2, 2)], declared: 3 });
    const read = () => { addDecision(cwd); return readState(cwd).progress.percent; };
    const first = read();
    for (const plan of ['03', '04']) writeFile(cwd, `.planning/phases/01-p1/01-${plan}-PLAN.md`, '# Plan\n');
    const planned = read();
    writeFile(cwd, '.planning/phases/01-p1/01-03-SUMMARY.md', '# Summary\n');
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(path.join(cwd, '.planning/phases/01-p1/01-03-SUMMARY.md'), later, later);
    assert.deepStrictEqual([first, planned, read()], [67, 67, 67]);
  });

  const PASSED = '---\nstatus: passed\n---\n\n# Verification\n';
  const later = (cwd, rel, text) => {
    writeFile(cwd, rel, text);
    const at = new Date(Date.now() + 60000);
    fs.utimesSync(path.join(cwd, rel), at, at);
  };
  const verify = (cwd, n) => later(cwd, `.planning/phases/0${n}-p${n}/0${n}-VERIFICATION.md`, PASSED);
  const percents = (cwd, args, steps) => steps.map((step) => {
    step(cwd);
    run(cwd, args);
    return readState(cwd).progress.percent;
  });

  for (const args of [['state', 'add-decision', '--summary', 'x'], ['phase', 'complete', '2']]) {
    test(`verifying a phase does not lower the percent beside a reopened one: ${args[0]}`, (t) => {
      const cwd = makeProject(t, { phases: [ph(2, 2, true), ph(2, 2)], declared: 3 });
      const reopen = (c) => {
        for (const plan of ['03', '04']) writeFile(c, `.planning/phases/01-p1/01-${plan}-PLAN.md`, '# Plan\n');
        later(c, '.planning/phases/01-p1/01-03-SUMMARY.md', '# Summary\n');
      };
      addDecision(cwd);
      reopen(cwd);
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.percent, 67);
      assert.deepStrictEqual(percents(cwd, args, [(c) => verify(c, 2)]), [67]);
    });
  }

  test('a gap plan in a verified phase beside a reopened one never lowers the percent', (t) => {
    const cwd = makeProject(t, { phases: [ph(2, 1, true), ph(1, 1, true)], declared: 3 });
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(cwd, '.planning/phases/01-p1/01-VERIFICATION.md'), old, old);
    const gap = (c) => {
      writeFile(c, '.planning/phases/02-p2/02-02-PLAN.md', '# Plan\n');
      later(c, '.planning/phases/02-p2/02-02-SUMMARY.md', '# Summary\n');
    };
    const reverify = (c) => {
      const at = new Date(Date.now() + 120000);
      fs.utimesSync(path.join(c, '.planning/phases/02-p2/02-VERIFICATION.md'), at, at);
    };
    const seen = percents(cwd, ['state', 'add-decision', '--summary', 'x'], [() => {}, gap, reverify]);
    assert.deepStrictEqual(seen, [67, 67, 67]);
  });

  for (const [status, extra] of [['gaps_found', 'covered_files:\n  - .planning/phases/01-p1/01-01-PLAN.md\ncovered_digest: v3:sha256:00\n'], ['human_needed', '']]) {
    test(`a stale ${status} report leaves the phase its fraction`, (t) => {
      const cwd = makeProject(t, { phases: [ph(2, 0)], declared: 3 });
      writeFile(cwd, '.planning/phases/01-p1/01-VERIFICATION.md', `---\nstatus: ${status}\n${extra}---\n`);
      later(cwd, '.planning/phases/01-p1/01-01-SUMMARY.md', '# Summary\n');
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.percent, 17);
    });
  }

  // STATE.md as an older version left it: shipped rows counted into completed_phases.
  for (const args of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync'], ['phase', 'complete', '3']]) {
    test(`an inflated stored counter gives no credit: ${args.slice(0, 2).join(' ')}`, (t) => {
      const cwd = makeProject(t, {
        phases: [null, null, ph(1, 0)], declared: 0,
        progress: { total_phases: 3, completed_phases: 2, total_plans: 1, completed_plans: 0, percent: 0 },
      });
      writeRoadmap(cwd, '# Roadmap\n\n## v0.9 Old\n\n### Phase 1: a\n### Phase 2: b\n\n## v1.0 Current\n\n'
        + '### Phase 3: c\n### Phase 4: d\n### Phase 5: e\n\n' + PROGRESS_TABLE([['1. a', 'Complete'], ['2. b', 'Complete']]));
      if (args[0] === 'phase') {
        later(cwd, '.planning/phases/03-p3/03-01-SUMMARY.md', '# Summary\n');
        verify(cwd, 3);
      }
      run(cwd, args);
      assert.strictEqual(readState(cwd).progress.percent, args[0] === 'phase' ? 33 : 0);
    });
  }

  test('an inflated counter beside a bulleted milestone gives no credit', (t) => {
    const cwd = makeProject(t, {
      phases: [null, null, null, ph(2, 0)], declared: 0,
      progress: { total_phases: 1, completed_phases: 3, total_plans: 2, completed_plans: 0, percent: 0 },
    });
    writeRoadmap(cwd, '# Roadmap\n\n## v1.0 Current\n\n- [ ] **Phase 4: a**\n- [ ] **Phase 5: b**\n\n'
      + PROGRESS_TABLE([['1. x', 'Complete'], ['2. y', 'Complete'], ['3. z', 'Complete']]));
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 0);
  });

  test('a plan row under a finished phase does not undo it', (t) => {
    const cwd = makeProject(t, { declared: 2 });
    fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), PROGRESS_TABLE([['1. a', 'Complete'], ['1-01', 'Planned']]));
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.completed_phases, 1);
  });

  for (const rows of [[['1. a', 'Planned'], ['1-01', 'Complete']], [['1-01', 'Complete'], ['1-02', 'Planned']]]) {
    test(`plan rows alone do not finish a phase: ${rows[0][0]}, ${rows[1][0]}`, (t) => {
      const cwd = makeProject(t, { declared: 2 });
      fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), PROGRESS_TABLE(rows));
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.completed_phases, 0);
    });
  }

  for (const [value, expected] of [['999%', 100], ['-5%', 0], ['70-80%', 80], ['80.5%', 81]]) {
    test(`a named percent is held to 0-100: ${value}`, (t) => {
      const cwd = makeProject(t, { declared: 3, progress: { total_phases: 3, completed_phases: 2, percent: 67 } });
      run(cwd, ['state', 'update', 'Progress', value]);
      assert.strictEqual(readState(cwd).progress.percent, expected);
    });
  }

  test('a named percent does not count when the body has no Progress field', (t) => {
    const cwd = makeProject(t, { declared: 3, progress: { total_phases: 3, completed_phases: 2, percent: 67 } });
    const file = path.join(cwd, '.planning', 'STATE.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^Progress:.*\r?\n/m, ''));
    const out = run(cwd, ['state', 'patch', '--Status', 'Verifying', '--Progress', '80%']);
    assert.deepStrictEqual(out.failed, ['Progress']);
    assert.strictEqual(out.updated.includes('progress.percent'), false);
    assert.strictEqual(readState(cwd).progress.percent, 67);
  });

  const AHEAD = { total_phases: 3, completed_phases: 2, total_plans: 5, completed_plans: 25, percent: 10 };
  for (const verb of ['patch', 'update']) {
    for (const [field, value] of [['Progress', '[████████░░] 80%'], ['Total Plans in Phase', '7'], ['Total Phases', '9']]) {
      test(`naming a progress field does not lower completed counters: state ${verb} ${field}`, (t) => {
        const cwd = makeProject(t, { phases: FIXTURE_ROW11, progress: AHEAD });
        run(cwd, verb === 'patch'
          ? ['state', 'patch', `--${field}`, value]
          : ['state', 'update', field, value]);
        assert.deepStrictEqual(readState(cwd).progress, {
          total_phases: 3, completed_phases: 2, total_plans: 30, completed_plans: 25, percent: 57,
        });
      });
    }
  }

  test('a named percent stands when nothing is measured', (t) => {
    const cwd = makeProject(t, { progress: AHEAD });
    run(cwd, ['state', 'update', 'Progress', '[████████░░] 80%']);
    assert.deepStrictEqual(readState(cwd).progress, { ...AHEAD, percent: 80 });
  });

  test('preserved names the unchanged fields, also_updated the changed ones', (t) => {
    const cwd = makeProject(t, { phases: FIXTURE_ROW11, progress: AHEAD });
    const out = run(cwd, ['state', 'update', 'Total Phases', '9']);
    assert.deepStrictEqual([...out.preserved].sort(), ['progress.completed_phases', 'progress.completed_plans']);
    assert.deepStrictEqual([...out.also_updated].sort(), ['progress.percent', 'progress.total_plans']);
    const quiet = run(cwd, ['state', 'update', 'Status', 'Verifying']);
    // The percent is the one the write derives, so it is not one of the kept values.
    assert.deepStrictEqual([...quiet.preserved].sort(), ['progress.completed_phases', 'progress.completed_plans']);
    assert.strictEqual('also_updated' in quiet, false);
  });

  test('planned-phase then add-decision keeps the stored plan total when the counts are withheld (#4314)', (t) => {
    const stored = { total_phases: 2, completed_phases: 1, total_plans: 412, completed_plans: 4, percent: 50 };
    const cwd = makeProject(t, { progress: stored });
    // STATE asserts v1.0; no ROADMAP heading names it.
    writeRoadmap(cwd, '# Roadmap\n\n## v2.0 Old\n\n### Phase 1: a\n\n## v2.1 Next\n\n### Phase 2: b\n');
    run(cwd, ['state', 'planned-phase', '--phase', '2', '--plans', '9']);
    assert.strictEqual(readState(cwd).progress.total_plans, 412);
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.total_plans, 412);
  });

  // Shipped rows 1 and 2 share a Progress table that has no Milestone column.
  const SHIPPED_ROWS = '# Roadmap\n\n## v0.9 Old\n\n### Phase 1: a\n### Phase 2: b\n\n'
    + '## v1.0 Current\n\n### Phase 3: c\n### Phase 4: d\n### Phase 5: e\n\n'
    + '## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n'
    + '| 1. a | 1/1 | Complete | 2026-01-01 |\n| 2. b | 1/1 | Complete | 2026-01-01 |\n';

  for (const args of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync'], ['phase', 'complete', '3']]) {
    test(`a shipped milestone's rows do not count: ${args.slice(0, 2).join(' ')}`, (t) => {
      const cwd = makeProject(t, { phases: [null, null, ph(1, 1, true)], declared: 0 });
      writeRoadmap(cwd, SHIPPED_ROWS);
      fs.appendFileSync(path.join(cwd, '.planning', 'STATE.md'), '\n**Total Phases:** 3\n**Completed Phases:** 0\n**Progress:** [] 0%\n');
      run(cwd, args);
      const { progress } = readState(cwd);
      assert.deepStrictEqual([progress.completed_phases, progress.percent], [1, 33]);
      if (args[0] === 'phase') {
        const body = fs.readFileSync(path.join(cwd, '.planning', 'STATE.md'), 'utf8');
        assert.match(body, /\*\*Completed Phases:\*\* 1\b/);
      }
    });
  }

  const HIGH = { total_phases: 3, completed_phases: 2, total_plans: 5, completed_plans: 25, percent: 67 };
  for (const folder of ['empty', 'missing']) {
    const project = (t, options) => {
      const cwd = makeProject(t, options);
      if (folder === 'missing') fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
      return cwd;
    };

    test(`a named percent stands when no phase folder was seen: ${folder} phases folder`, (t) => {
      const cwd = project(t, { declared: 3, progress: HIGH });
      const out = run(cwd, ['state', 'update', 'Progress', '[████████░░] 80%']);
      assert.strictEqual(out.updated, true);
      // A phases folder that holds no plans still sets total_plans to 0 (#6279).
      const totalPlans = folder === 'empty' ? 0 : HIGH.total_plans;
      assert.deepStrictEqual(readState(cwd).progress, { ...HIGH, total_plans: totalPlans, percent: 80 });
    });

    for (const [field, value] of [['Total Phases', '9'], ['Total Plans in Phase', '7']]) {
      test(`naming ${field} does not write the stale body percent: ${folder} phases folder`, (t) => {
        // With no phases folder the named total of 9 stands, so 2 of 9.
        const highPercent = folder === 'missing' && field === 'Total Phases' ? 22 : 67;
        for (const [progress, percent] of [[HIGH, highPercent], [{ percent: 67 }, 67]]) {
          const cwd = project(t, { declared: 0, progress });
          run(cwd, ['state', 'update', field, value]);
          assert.strictEqual(readState(cwd).progress.percent, percent);
        }
      });
    }

    test(`planned-phase never writes --plans as the project total: ${folder} phases folder`, (t) => {
      const cwd = project(t, { declared: 2 });
      run(cwd, ['state', 'planned-phase', '--phase', '2', '--plans', '9']);
      assert.notStrictEqual(readState(cwd).progress.total_plans, 9);
      addDecision(cwd);
      assert.notStrictEqual(readState(cwd).progress.total_plans, 9);
    });
  }

  for (const verb of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync']]) {
    test(`completed phases without a folder leave the open phase its credit: ${verb[1]}`, (t) => {
      const seen = [0, 1, 7, 12, 13].map((summaries) => {
        const cwd = makeProject(t, { phases: [null, null, ph(13, summaries)], roadmapComplete: [1, 2] });
        run(cwd, verb);
        return readState(cwd).progress.percent;
      });
      assert.deepStrictEqual(seen, [67, 69, 85, 97, 99]);
    });
  }

  for (const verb of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync']]) {
    test(`a phase finished on disk before its ROADMAP row never lowers the percent: ${verb[1]}`, (t) => {
      const cwd = makeProject(t, { phases: [null, null, ph(13, 13)], declared: 4, roadmapComplete: [1, 2] });
      const read = () => {
        const { progress } = readState(cwd);
        return [progress.completed_phases, progress.percent];
      };
      addDecision(cwd);
      const open = read();
      writeFile(cwd, '.planning/phases/03-p3/03-VERIFICATION.md', '---\nstatus: passed\n---\n\n# Verification\n');
      run(cwd, verb);
      const verified = read();
      fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), '| 3. p3 | 13/13 | Complete | 2026-01-02 |\n');
      run(cwd, verb);
      assert.deepStrictEqual([open, verified, read()], [[2, 75], [3, 75], [3, 75]]);
    });
  }

  test('a decimal phase id counts once on both sides', (t) => {
    const cwd = makeProject(t, { declared: 3 });
    fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'),
      '### Phase 2.1: hot\n\n## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n'
      + '| 2.1. hot | 1/1 | Complete | 2026-01-01 |\n');
    const dir = '.planning/phases/02.1-hot';
    fs.mkdirSync(path.join(cwd, dir), { recursive: true });
    writeFile(cwd, `${dir}/02.1-01-PLAN.md`, '# Plan\n');
    writeFile(cwd, `${dir}/02.1-01-SUMMARY.md`, '# Summary\n');
    writeFile(cwd, `${dir}/02.1-VERIFICATION.md`, '---\nstatus: passed\n---\n\n# Verification\n');
    addDecision(cwd);
    const { progress } = readState(cwd);
    assert.deepStrictEqual([progress.completed_phases, progress.percent], [1, 25]);
  });

  test('phase complete counts the phases the disk and the ROADMAP each know', (t) => {
    const cwd = makeProject(t, { phases: [null, null, ph(10, 10, true), ph(10, 10, true)], declared: 4, roadmapComplete: [1, 2] });
    fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), '| 4. p4 | 0/10 | Planned | |\n');
    fs.appendFileSync(path.join(cwd, '.planning', 'STATE.md'), '\n**Total Phases:** 4\n**Completed Phases:** 2\n**Progress:** [] 50%\n');
    run(cwd, ['phase', 'complete', '4']);
    const { progress } = readState(cwd);
    assert.deepStrictEqual([progress.completed_phases, progress.percent], [4, 100]);
    const body = fs.readFileSync(path.join(cwd, '.planning', 'STATE.md'), 'utf8');
    assert.match(body, /\*\*Completed Phases:\*\* 4\b/);
    assert.match(body, /\*\*Progress:\*\*.* 100%/);
  });

  test('a ROADMAP-complete phase with an open folder leaves out its own fraction', (t) => {
    const cwd = makeProject(t, { phases: FIXTURE_ROW11, roadmapComplete: [1, 3] });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 83);
  });

  test('phase complete composes by the same rule', (t) => {
    const cwd = makeProject(t, { phases: [DONE, ph(10, 10, true), ph(10, 2)] });
    run(cwd, ['phase', 'complete', '2']);
    assert.strictEqual(readState(cwd).progress.percent, 73);
  });

  test('CRLF document gets the same percent', (t) => {
    const cwd = makeProject(t, { phases: FIXTURE_ROW1, crlf: true });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 85);
  });

  // ── One `state sync`, one percent ─────────────────────────────────────────

  const DECLARED_BY = {
    headings: (ids) => ids.map((n) => `### Phase ${n}: p${n}\n`).join('\n'),
    bullets: (ids) => ids.map((n) => `- [ ] **Phase ${n}: p${n}**\n`).join(''),
    table: (ids) => '## Progress\n\n| Phase | Name | Status | Completed |\n|---|---|---|---|\n'
      + ids.map((n) => `| ${n} | p${n} | Planned | |\n`).join(''),
    nothing: () => '',
  };

  function syncProject(t, { declaredBy, old, verified, bracket }) {
    const cwd = makeProject(t, { declared: 0 });
    const heading = bracket && declaredBy === 'headings'
      ? (ids) => ids.map((n) => `### [GSD.01] 0${n}: p${n}\n`).join('\n') : DECLARED_BY[declaredBy];
    writeRoadmap(cwd, `# Roadmap\n\n## v0.9 Old\n\n### Phase 1: o\n\n### Phase 2: p\n\n## v1.0 Current\n\n${heading([3, 4])}`);
    if (bracket) writeFile(cwd, '.planning/config.json', JSON.stringify({ phase_id_convention: 'bracket' }));
    for (const number of old ? [1, 2, 3] : [3]) writePhase(cwd, number, ph(1, 1, verified));
    return cwd;
  }

  for (const [declaredBy, old, verified, bracket] of [
    ['headings', true, true, true],
    ['headings', true, false, true],
    ['headings', true, true, false],
    ['table', true, true, false],
    ['nothing', true, true, false],
    ['nothing', false, false, false],
  ]) {
    const name = `declared by ${declaredBy}, old folders ${old}, verified ${verified}, bracket ${bracket}`;
    test(`state sync writes one percent and a second sync changes nothing: ${name}`, (t) => {
      const cwd = syncProject(t, { declaredBy, old, verified, bracket });
      run(cwd, ['state', 'sync']);
      const first = readState(cwd);
      if (first.progress.percent !== undefined) assert.strictEqual(first.bodyPercent, first.progress.percent);
      // A withheld scope is named on every sync; nothing else is a change.
      const again = run(cwd, ['state', 'sync']).changes;
      assert.deepStrictEqual(again.filter((c) => !c.startsWith('Progress: skipped')), []);
      assert.deepStrictEqual(readState(cwd), first);
    });
  }

  const NEW_MILESTONE = '# Roadmap\n\n## v0.9 Old\n\n### Phase 1: o\n\n### Phase 2: p\n\n## v1.0 Current\n\n'
    + '### Phase 3: a\n\n### Phase 4: b\n\n### Phase 5: c\n';
  for (const [name, phases, expected] of [
    ['only verified old folders', [ph(1, 1, true), ph(1, 1, true)], 0],
    ['only unverified old folders', [ph(1, 1), ph(1, 1)], 0],
    ['old folders and one new one half done', [ph(1, 1, true), ph(1, 1, true), ph(2, 1)], 17],
  ]) {
    test(`a new milestone gets no credit from old folders: ${name}`, (t) => {
      const cwd = makeProject(t, { phases, declared: 0 });
      writeRoadmap(cwd, NEW_MILESTONE);
      run(cwd, ['state', 'sync']);
      const { progress, bodyPercent } = readState(cwd);
      assert.deepStrictEqual([bodyPercent, progress.percent], [expected, expected]);
    });
  }

  test('a raise never lifts completed_phases above total_phases', (t) => {
    const cwd = makeProject(t, { declared: 0, phases: [null, null, null, ph(1, 1, true)] });
    writeRoadmap(cwd, '# Roadmap\n\n## v1.0 Current\n\n- [ ] **Phase 4: a**\n- [ ] **Phase 5: b**\n- [ ] **Phase 6: c**\n\n'
      + PROGRESS_TABLE([['1. x', 'Complete'], ['2. y', 'Complete'], ['3. z', 'Complete']]));
    fs.appendFileSync(path.join(cwd, '.planning', 'STATE.md'), '\n**Total Phases:** 3\n**Completed Phases:** 0\n');
    for (const args of [['phase', 'complete', '4'], ['state', 'sync']]) {
      run(cwd, args);
      const { progress } = readState(cwd);
      assert.ok(progress.completed_phases <= progress.total_phases, `${args[1]}: ${JSON.stringify(progress)}`);
      const body = stripFrontmatter(fs.readFileSync(path.join(cwd, '.planning', 'STATE.md'), 'utf-8'));
      const count = (field) => Number(stateExtractField(body, field));
      assert.ok(count('Completed Phases') <= count('Total Phases'),
        `${args[1]}: body ${count('Completed Phases')} of ${count('Total Phases')}`);
    }
  });

  for (const [name, phases, expected] of [
    ['only empty folders leave the stored counter deciding', [ph(0, 0), ph(0, 0)], 67],
    ['one empty folder beside an open plan leaves the disk deciding', [ph(0, 0), ph(1, 0)], 0],
  ]) {
    test(name, (t) => {
      const cwd = makeProject(t, { declared: 3, phases, progress: { total_phases: 3, completed_phases: 2 } });
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.percent, expected);
    });
  }

  // A removed finished phase gives no credit once anything shows another phase.
  for (const [name, other, marks, expected] of [
    ['an open folder', ph(2, 1), [], 17],
    ['a finished folder', ph(1, 1, true), [], 33],
    ['a ROADMAP mark', null, [2], 33],
  ]) {
    test(`a finished phase without folder or mark gives no credit beside ${name}`, (t) => {
      const cwd = makeProject(t, {
        declared: 3, phases: [null, other], roadmapComplete: marks,
        progress: { total_phases: 3, completed_phases: other && other.complete ? 2 : 1 },
      });
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.percent, expected);
    });
  }

  test('phases clear mid-milestone keeps the percent until a folder shows a phase', (t) => {
    const cwd = makeProject(t, { declared: 3, phases: [ph(2, 2, true), ph(2, 2, true)] });
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 67);
    run(cwd, ['phases', 'clear', '--confirm']);
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 67);
    writeFile(cwd, '.planning/phases/03-p3/03-01-PLAN.md', '# Plan\n');
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 0);
  });

  test('bracket headings over legacy folder names: state sync writes what the next write derives', (t) => {
    const cwd = makeProject(t, { declared: 0, phases: [ph(1, 1, true), ph(1, 1, true), ph(1, 1, true)] });
    writeRoadmap(cwd, '# Roadmap\n\n## v0.9 Old\n\n### Phase 1: o\n\n### Phase 2: p\n\n## v1.0 Current\n\n'
      + '### [GSD.01] 03: a\n\n### [GSD.01] 04: b\n');
    writeFile(cwd, '.planning/config.json', JSON.stringify({ phase_id_convention: 'bracket' }));
    run(cwd, ['state', 'sync']);
    const synced = readState(cwd);
    assert.strictEqual(synced.bodyPercent, synced.progress.percent);
    assert.strictEqual(synced.progress.percent, 50);
    addDecision(cwd);
    assert.deepStrictEqual(readState(cwd), synced);
  });

  // #6785 rows S3/X5c: the rebuild withholds its percent on a complete sync scope.
  for (const [dirs, expected] of [
    [['GSD.01-03-alpha'], { percent: 100, total: 1 }],
    [['GSD.01-03-alpha', 'GSD.01-04-beta'], { percent: 50, total: 2 }],
  ]) {
    test(`state sync writes the counters beside a withheld percent: ${expected.total} phase(s)`, () => {
      const row = parity.ROWS.find((r) => r.name.startsWith('X5c:'));
      assert.deepStrictEqual(parity.syncTotals({ ...row, dirs }), expected);
    });
  }

  // #7455: a stored completed count above the total just measured is of another scope. A write that
  // names a progress field replaces it, where that total is above 0.
  test('a stored completed count above the measured total is not kept', (t) => {
    const cwd = makeProject(t, {
      phases: [ph(0, 0)], declared: 2,
      progress: { total_phases: 18, completed_phases: 11, total_plans: 150, completed_plans: 150, percent: 61 },
    });
    run(cwd, ['state', 'update', 'Total Plans in Phase', '5']);
    const { progress, bodyPercent } = readState(cwd);
    // A plan total of 0 is no scope, so the stored completed plans stay.
    assert.deepStrictEqual(progress, { total_phases: 2, completed_phases: 0, total_plans: 0, completed_plans: 150, percent: 0 });
    assert.strictEqual(bodyPercent, 0);
  });

  // `planned-phase` names no progress field: the stored counts stay and give the percent no credit.
  for (const [args, completedPlans] of [
    [['state', 'patch', '--Progress', '25%'], 1],
    [['state', 'planned-phase', '--phase', '1', '--plans', '2'], 10],
  ]) {
    test(`completed_plans above the measured total: ${args[1]}`, (t) => {
      const cwd = makeProject(t, {
        phases: [ph(2, 1)], declared: 2,
        progress: { total_phases: 2, completed_phases: 2, total_plans: 12, completed_plans: 10, percent: 100 },
      });
      run(cwd, args);
      const { total_plans: total, completed_plans: completed, completed_phases: phases, percent } = readState(cwd).progress;
      assert.deepStrictEqual([total, completed, phases, percent], [2, completedPlans, 2, 25]);
    });
  }

  test('a write that names no progress field keeps counts above the measured total without credit', (t) => {
    const cwd = makeProject(t, {
      phases: [ph(0, 0)], declared: 2,
      progress: { total_phases: 18, completed_phases: 11, total_plans: 150, completed_plans: 150, percent: 61 },
    });
    addDecision(cwd);
    assert.deepStrictEqual(readState(cwd).progress, { total_phases: 2, completed_phases: 11, total_plans: 0, completed_plans: 150, percent: 0 });
  });

  test('without a phases folder nothing was measured, so a stored count above the total stands', (t) => {
    const cwd = makeProject(t, { declared: 0, progress: { total_phases: 6, completed_phases: 5 } });
    fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
    const file = path.join(cwd, '.planning', 'STATE.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('Total Phases: 3', 'Total Phases: 4'));
    addDecision(cwd);
    const { completed_phases: completed, percent } = readState(cwd).progress;
    assert.deepStrictEqual([completed, percent], [5, 100]);
  });

  test('unreadable phases directory: the stored completed plans stay', (t) => {
    const cwd = makeProject(t, { declared: 3, progress: { total_phases: 3, completed_phases: 2, total_plans: 12, completed_plans: 10 } });
    fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
    makePhasesDirUnreadable(cwd);
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.completed_plans, 10);
  });

  const withConvention = (t, convention, phase, cell) => {
    const cwd = makeProject(t, { declared: 0 });
    writeRoadmap(cwd, `# Roadmap\n\n## v1.0 Current\n\n### Phase ${phase}: a\n\n${PROGRESS_TABLE([[cell, 'Complete']])}`);
    if (convention) writeFile(cwd, '.planning/config.json', JSON.stringify({ phase_id_convention: convention }));
    addDecision(cwd);
    return readState(cwd).progress.completed_phases || 0;
  };

  // The longest id of the convention is read first: only what FOLLOWS it can make a plan row.
  // Under milestone-prefixed ids `1-01` is therefore phase 1-01 (ambiguous by design).
  for (const [convention, phase, cell, completed] of [
    ['milestone-prefixed', '3-01', '3-01. A', 1],
    ['milestone-prefixed', '3-01', '3-01-02', 0],
    ['milestone-prefixed', '1-01', '1-01', 1],
    [null, '1', '1-01', 0],
    ['bracket', '1', '1-01', 0],
    ['bracket', '1', '1. A', 1],
    ['custom', '1', '1-01', 0],
    ['custom', '1', '1. A', 1],
  ]) {
    test(`phase row or plan row under ${convention || 'the default'} ids: ${cell}`, (t) => {
      assert.strictEqual(withConvention(t, convention, phase, cell), completed);
    });
  }

  for (const args of [['state', 'add-decision', '--summary', 'x'], ['state', 'sync']]) {
    test(`milestone-prefixed rows marked complete keep their count: ${args[1]}`, (t) => {
      const cwd = makeProject(t, { declared: 0, progress: { total_phases: 3, completed_phases: 2, percent: 67 } });
      writeRoadmap(cwd, `# Roadmap\n\n## v1.0 Current\n\n### Phase 1-01: a\n\n### Phase 1-02: b\n\n### Phase 1-03: c\n\n${PROGRESS_TABLE([['1-01. a', 'Complete'], ['1-02. b', 'Complete'], ['1-03. c', 'Planned']])}`);
      writeFile(cwd, '.planning/config.json', JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
      writeFile(cwd, '.planning/phases/1-03-c/1-03-01-PLAN.md', '# Plan\n');
      run(cwd, args);
      const { completed_phases: completed, percent } = readState(cwd).progress;
      assert.deepStrictEqual([completed, percent], [2, 67]);
    });
  }

  // #7455: phases in the archive and a ROADMAP section that declares none measure nothing.
  test('a shipped milestone in the archive keeps its totals, counts and percent', (t) => {
    const cwd = makeProject(t, {
      declared: 3, phases: [ph(2, 2, true), ph(2, 2, true), ph(2, 2, true)],
      progress: { total_phases: 3, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 100 },
    });
    run(cwd, ['milestone', 'complete', 'v1.0', '--confirm', '--force']);
    writeRoadmap(cwd, '# Roadmap\n\n## v1.0 Current ✅ SHIPPED\n\nSee milestones/v1.0-ROADMAP.md\n');
    addDecision(cwd);
    assert.deepStrictEqual(readState(cwd).progress, { total_phases: 3, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 100 });
  });

  test('milestone complete twice keeps the percent with only a Progress table', (t) => {
    const cwd = makeProject(t, {
      declared: 0, phases: [ph(1, 1, true), ph(1, 1, true)],
      progress: { total_phases: 2, completed_phases: 2, total_plans: 2, completed_plans: 2, percent: 100 },
    });
    writeRoadmap(cwd, `# Roadmap\n\n${PROGRESS_TABLE([['1. a', 'Complete'], ['2. b', 'Complete']])}`);
    const args = ['milestone', 'complete', 'v1.0', '--confirm', '--force'];
    run(cwd, args);
    run(cwd, args);
    assert.strictEqual(readState(cwd).progress.percent, 100);
  });

  test('a decimal comma in the body line is read when nothing else gives a percent', (t) => {
    const cwd = makeProject(t, { declared: 0 });
    const file = path.join(cwd, '.planning', 'STATE.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('[░░░░░░░░░░] 0%', '80,5%'));
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, 81);
  });

  test('a body total the completion reaches does not cap the body count', (t) => {
    const cwd = makeProject(t, { declared: 0, phases: [null, null, null, null, ph(1, 1, true)], progress: { total_phases: 6, completed_phases: 4 } });
    const rows = [1, 2, 3, 4, 5, 6].map((n) => [`${n}. p${n}`, n < 5 ? 'Complete' : 'In Progress']);
    writeRoadmap(cwd, `# Roadmap\n\n## v9.0 Other\n\n### Phase 5: p5\n\n${PROGRESS_TABLE(rows)}`);
    const file = path.join(cwd, '.planning', 'STATE.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('Total Phases: 3', 'Total Phases: 4\nCompleted Phases: 4'));
    run(cwd, ['phase', 'complete', '5']);
    assert.strictEqual(stateExtractField(stripFrontmatter(fs.readFileSync(file, 'utf-8')), 'Completed Phases'), '5');
  });

  test('a body Total Phases the recorded count already exceeds does not cap phase complete', (t) => {
    const cwd = makeProject(t, { declared: 0, phases: [null, null, null, null, ph(1, 1, true)], progress: { total_phases: 6, completed_phases: 4 } });
    const rows = [1, 2, 3, 4, 5, 6].map((n) => [`${n}. p${n}`, n < 5 ? 'Complete' : 'In Progress']);
    writeRoadmap(cwd, `# Roadmap\n\n## v9.0 Other\n\n### Phase 5: p5\n\n${PROGRESS_TABLE(rows)}`);
    const file = path.join(cwd, '.planning', 'STATE.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('Total Phases: 3', 'Total Phases: 2\nCompleted Phases: 4'));
    run(cwd, ['phase', 'complete', '5']);
    assert.strictEqual(stateExtractField(stripFrontmatter(fs.readFileSync(file, 'utf-8')), 'Completed Phases'), '5');
  });

  test('a repeated milestone complete keeps the percent of the archived phases', (t) => {
    const cwd = makeProject(t, { phases: [ph(1, 1, true), ph(2, 1)] });
    addDecision(cwd);
    const args = ['milestone', 'complete', 'v1.0', '--confirm', '--force'];
    run(cwd, args);
    const { percent } = readState(cwd).progress;
    run(cwd, args);
    assert.strictEqual(readState(cwd).progress.percent, percent);
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, percent);
  });

  test('a percent the write removed is not reported as changed', (t) => {
    const cwd = makeProject(t, {
      phases: [ph(2, 2, true), ph(2, 1)], declared: 3,
      progress: { total_phases: 3, completed_phases: 2, total_plans: 12, completed_plans: 10, percent: 67 },
    });
    writeRoadmap(cwd, '# Roadmap\n\n## v9.0 Other\n\n### Phase 1: a\n');
    const result = run(cwd, ['state', 'update', 'Progress', '40%']);
    assert.strictEqual(readState(cwd).progress.percent, undefined);
    assert.ok(!(result.also_updated || []).includes('progress.percent'), JSON.stringify(result));
  });

  test('a second write in one process reads no evidence of the first scan', (t) => {
    const stateLib = require('../gsd-core/bin/lib/state.cjs');
    const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
    const cwd = makeProject(t, { phases: [ph(1, 1, true)], declared: 3, progress: { total_phases: 3, completed_phases: 2 } });
    const file = path.join(cwd, '.planning', 'STATE.md');
    const ctx = resolveProjectContext(cwd);
    const write = (note) => stateLib.readModifyWriteStateMd(file, (content) => `${content}\n${note}\n`, ctx);
    write('first');
    assert.strictEqual(readState(cwd).progress.percent, 33);
    cleanup(path.join(cwd, '.planning', 'phases'));
    write('second');
    assert.strictEqual(readState(cwd).progress.percent, 67);
  });

  test('state sync --verify says what it would rewrite', (t) => {
    const cwd = makeProject(t, {
      phases: [ph(2, 2, true), ph(1, 0)], declared: 3,
      progress: { total_phases: 3, completed_phases: 2, total_plans: 12, completed_plans: 10, percent: 12 },
    });
    const file = path.join(cwd, '.planning', 'STATE.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8')
      .replace('[░░░░░░░░░░] 0%', formatProgressMachineSegment(33))
      .replace('Total Plans in Phase: 1', 'Total Plans in Phase: 2'));
    // The clock seam pins the day the fixture's `Last Activity` holds, so sync changes no other line.
    const pinned = runGsdTools(['state', 'sync', '--verify'], cwd, { GSD_TEST_MODE: '1', GSD_NOW_MS: String(Date.parse('2026-01-01T12:00:00Z')) });
    assert.ok(pinned.success, pinned.error);
    assert.deepStrictEqual(JSON.parse(pinned.output).changes, ['progress: frontmatter would be rewritten from the disk and the ROADMAP']);
  });

  test('a named percent that is the only change is an update', (t) => {
    const cwd = makeProject(t, {
      declared: 3, progress: { total_phases: 3, completed_phases: 2, total_plans: 12, completed_plans: 10, percent: 67 },
    });
    fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
    const result = run(cwd, ['state', 'update', 'Progress', '0%']);
    assert.strictEqual(readState(cwd).progress.percent, 0);
    assert.strictEqual(result.updated, true, JSON.stringify(result));
  });

  test('a stored percent that is no number is not kept', (t) => {
    const cwd = makeProject(t, { declared: 3, progress: { percent: 'abc' } });
    fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
    addDecision(cwd);
    assert.strictEqual(readState(cwd).progress.percent, undefined);
  });

  // The other command and folder pairs compose their own percent over the stored one.
  for (const stored of [999, -50]) {
    for (const [args, folder] of [
      [['state', 'add-decision', '--summary', 'x'], 'missing'],
      [['state', 'update', 'Status', 'Verifying'], 'empty'],
      [['state', 'update', 'Status', 'Verifying'], 'missing'],
      [['state', 'sync'], 'empty'],
    ]) {
      test(`a stored percent of ${stored} is not written back: ${args[1]}, ${folder} phases folder`, (t) => {
        const cwd = makeProject(t, { declared: 3, progress: { percent: stored } });
        if (folder === 'missing') fs.rmdirSync(path.join(cwd, '.planning', 'phases'));
        run(cwd, args);
        const { percent } = readState(cwd).progress;
        assert.ok(percent === undefined || (percent >= 0 && percent <= 100), `percent ${percent}`);
      });
    }
  }

  for (const [value, expected] of [
    ...['80.5%', '80,5%', '70-80%', '-5%', '.5%', '1000%', '80.[████] 81%'].map((v) => [v, formatProgressMachineSegment(17)]),
    ['v1.2-50% (100% tested)', `v1.2-${formatProgressMachineSegment(17)} (100% tested)`],
  ]) {
    test(`the bar replaces the whole number in the body line: ${value}`, (t) => {
      const cwd = makeProject(t, { phases: [ph(2, 1)], declared: 3 });
      const file = path.join(cwd, '.planning', 'STATE.md');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('[░░░░░░░░░░] 0%', value));
      run(cwd, ['state', 'sync']);
      const line = stateExtractField(stripFrontmatter(fs.readFileSync(file, 'utf-8')), 'Progress');
      assert.strictEqual(line, expected);
    });
  }

  for (const ids of [['1-01'], ['1-01', '1-02'], ['1–01'], ['1‑01'], ['1 -01']]) {
    test(`plan rows alone never finish a phase: ${ids.join(', ')}`, (t) => {
      const cwd = makeProject(t, { declared: 2 });
      fs.appendFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), PROGRESS_TABLE(ids.map((id) => [id, 'Complete'])));
      addDecision(cwd);
      assert.strictEqual(readState(cwd).progress.completed_phases, 0);
    });
  }
});
