'use strict';

// Phase 1 tests for the STATE.md Transition Module (ADR-1769).
// These are characterization tests: they pin the behavior the new
// `transitionCore` / `beginPhase` API must preserve as the old
// `cmdStateBeginPhase` callback in state.cts is migrated onto it.
//
// Discipline: TDD vertical slices. One behavior → one test → minimal code → repeat.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');

const {
  transitionCore,
  applyStatePreservation,
  openStateTransaction,
  rebuildStateTransaction,
  FIELD_CLASSIFICATION,
  FRONTMATTER_BODY_SOURCE,
  getFieldClassification,
  getPreserveWhenUnchangedFields,
  STATE_MD_SECTIONS,
  sliceCurrentPositionSection,
  stateReplaceProgressPercent,
  isStatePastPhase,
  readPlanPosition,
  readRecordedPlanTotal,
} = require('../gsd-core/bin/lib/state-transition.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { stateExtractField, computeProgressPercent, toFiniteNumber } = require('../gsd-core/bin/lib/state-document.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { STATE_FIELD_SCHEMA } = require('../gsd-core/bin/lib/state-md-schema.cjs');
const { comparePhaseNum } = require('../gsd-core/bin/lib/phase-id.cjs');
const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');

const fixedClock = Object.freeze({
  today: () => '2026-06-27',
  localToday: () => '2026-06-27',
  nowIso: () => '2026-06-27T12:00:00.000Z',
});

// #7460: advance-plan takes its position from the plan files, so the pure core is handed one.
// `onPlan` is a phase whose first open plan is `ordinal` of `total`; `allDone` one with every
// one of its `total` plans finished.
const advancing = (state, ordinal, total, openPlans) => ({
  kind: 'advancePlan',
  disk: { state, dir: '01-work', ordinal, total, planName: `01-${ordinal}-PLAN.md`, openPlans, blocked: [] },
});
const onPlan = (ordinal, total) => advancing('position', ordinal, total,
  Array.from({ length: total - ordinal + 1 }, (_, i) => `01-${ordinal + i}-PLAN.md`));
const allDone = (total) => advancing('all_done', total, total, []);

describe('ADR-1769 substrate: field-classification table', () => {
  const allowedSources = new Set(['body', 'disk', 'external', 'curated', 'free']);
  const allowedPreservation = new Set([
    'derive',
    'preserve-when-unchanged',
    'preserve-always',
    'preserve-if-placeholder',
  ]);

  test('every classified field has a { source, preservation } row with known enum values', () => {
    for (const [field, cls] of Object.entries(FIELD_CLASSIFICATION)) {
      assert.ok(
        allowedSources.has(cls.source),
        `field ${JSON.stringify(field)} has unknown source ${JSON.stringify(cls.source)}`,
      );
      assert.ok(
        allowedPreservation.has(cls.preservation),
        `field ${JSON.stringify(field)} has unknown preservation ${JSON.stringify(cls.preservation)}`,
      );
    }
  });

  test('current_phase_name is curated / preserve-when-unchanged (ADR-1769 §4 — kills #1743/#1695 by construction; ADR-3408 #3468 reclassified from preserve-always to match its long-standing delta-gated behavior)', () => {
    const cls = getFieldClassification('current_phase_name');
    assert.strictEqual(cls && cls.source, 'curated');
    assert.strictEqual(cls && cls.preservation, 'preserve-when-unchanged');
  });

  test('progress is curated / preserve-always (ADR-1769 §4 — curated-progress ratchet)', () => {
    const cls = getFieldClassification('progress');
    assert.strictEqual(cls && cls.source, 'curated');
    assert.strictEqual(cls && cls.preservation, 'preserve-always');
  });

  test('state_head is free / derive (ADR-1769 §4 — ambient git read, refreshed every write; #2573)', () => {
    // `state_head` records the commit STATE.md was written against. It is not
    // body-derived, disk-derived, or curated — it is an ambient external read
    // recomputed on every write, exactly like `last_updated` (realClock.nowIso()).
    // ADR-1769 §4: "Each STATE.md field has a row." The per-transition guard in
    // transitionCore only checks the keys a transition declares, so an
    // unregistered field would slip through silently — this test is the check.
    const cls = getFieldClassification('state_head');
    assert.strictEqual(cls && cls.source, 'free');
    assert.strictEqual(cls && cls.preservation, 'derive');
  });

  test('table covers every frontmatter key emitted by buildStateFrontmatter (codex Phase 1 review)', () => {
    // Verified against src/state.cts:1633-1653 (buildStateFrontmatter emit block).
    const requiredFields = [
      'gsd_state_version',
      'milestone',
      'milestone_name',
      'current_phase',
      'current_phase_name',
      'current_plan',
      'status',
      'stopped_at',
      'paused_at',
      'last_updated',
      'last_activity',
      'last_activity_desc',
      'state_head',
      'progress',
      'progress.total_phases',
      'progress.completed_phases',
      'progress.total_plans',
      'progress.completed_plans',
      'progress.percent',
    ];
    for (const f of requiredFields) {
      assert.ok(getFieldClassification(f) !== null,
        `frontmatter key ${JSON.stringify(f)} must have a classification row`);
    }
  });

  test('getFieldClassification returns null for unknown fields AND inherited prototype methods', () => {
    // Classic prototype-pollution guard: queries for 'toString' / 'valueOf' / '__proto__'
    // must return null, not inherited Object.prototype functions.
    assert.strictEqual(getFieldClassification('toString'), null);
    assert.strictEqual(getFieldClassification('valueOf'), null);
    assert.strictEqual(getFieldClassification('hasOwnProperty'), null);
    assert.strictEqual(getFieldClassification('__proto__'), null);
    assert.strictEqual(getFieldClassification('not-a-real-field'), null);
  });
});

// #3873 (ADR-3473 §8.8): `FIELD_CLASSIFICATION` and `FRONTMATTER_BODY_SOURCE`
// are now PROJECTIONS of `STATE_FIELD_SCHEMA` (src/state-md-schema.cts),
// derived at module load rather than hand-maintained beside it. The
// comparands below are today's literal tables, copied VERBATIM (not
// re-derived from the schema — a parity test that builds both sides from the
// same source proves nothing; see 50-test-matrix.md's "writer-seeded fixture
// trap" note), captured by direct read of `src/state-transition.cts` on this
// branch's base (pre-#3873) before the projection replaced them. Any drift
// here is a silently-changed preservation policy — the #3427 failure this
// epic is named after.
describe('ADR-3473 §8.8 (#3873): the three tables are byte-identical projections of STATE_FIELD_SCHEMA', () => {
  // Verbatim copy of `FIELD_CLASSIFICATION`'s pre-#3873 literal (19 rows, this
  // exact key order — key order is observable: the preservation dispatch loop
  // and `getPreserveWhenUnchangedFields` both iterate it).
  const TODAYS_FIELD_CLASSIFICATION = Object.freeze({
    gsd_state_version: { source: 'free', preservation: 'derive' },
    milestone: { source: 'external', preservation: 'preserve-if-placeholder' },
    milestone_name: { source: 'external', preservation: 'preserve-if-placeholder' },
    current_phase: { source: 'body', preservation: 'preserve-when-unchanged' },
    current_phase_name: { source: 'curated', preservation: 'preserve-when-unchanged' },
    current_plan: { source: 'body', preservation: 'preserve-when-unchanged' },
    status: { source: 'body', preservation: 'preserve-when-unchanged', guard: 'non-sentinel-unknown' },
    stopped_at: { source: 'body', preservation: 'preserve-when-unchanged' },
    paused_at: { source: 'body', preservation: 'preserve-when-unchanged' },
    last_updated: { source: 'free', preservation: 'derive' },
    last_activity: { source: 'body', preservation: 'derive' },
    last_activity_desc: { source: 'body', preservation: 'preserve-when-unchanged' },
    state_head: { source: 'free', preservation: 'derive' },
    progress: { source: 'curated', preservation: 'preserve-always', mergeStrategy: 'progress-ratchet' },
    'progress.total_phases': { source: 'disk', preservation: 'derive' },
    'progress.completed_phases': { source: 'disk', preservation: 'derive' },
    'progress.total_plans': { source: 'disk', preservation: 'derive' },
    'progress.completed_plans': { source: 'disk', preservation: 'derive' },
    'progress.percent': { source: 'disk', preservation: 'derive' },
  });

  // Verbatim copy of `FRONTMATTER_BODY_SOURCE`'s pre-#3873 literal (8 keys,
  // this exact key order — deliberately NOT the same order as
  // `FIELD_CLASSIFICATION` above, nor the same order as
  // `FRONTMATTER_KEY_TO_BODY_LABEL` in tests/state.test.cjs; the two
  // pre-existing tables disagreed with each other's order too).
  const TODAYS_FRONTMATTER_BODY_SOURCE = Object.freeze({
    current_phase: ['Current Phase'],
    current_phase_name: ['Current Phase Name'],
    current_plan: ['Current Plan'],
    status: ['Status'],
    stopped_at: ['Stopped At', 'Stopped at'],
    paused_at: ['Paused At'],
    last_activity: ['Last Activity', 'Last activity'],
    last_activity_desc: ['Last Activity Description'],
  });

  test('row 1 — fieldClassificationProjectionMatchesTodaysTable', () => {
    assert.deepStrictEqual(
      Object.keys(FIELD_CLASSIFICATION),
      Object.keys(TODAYS_FIELD_CLASSIFICATION),
      'FIELD_CLASSIFICATION key order must be unchanged',
    );
    for (const key of Object.keys(TODAYS_FIELD_CLASSIFICATION)) {
      assert.deepStrictEqual(
        FIELD_CLASSIFICATION[key],
        TODAYS_FIELD_CLASSIFICATION[key],
        `FIELD_CLASSIFICATION[${JSON.stringify(key)}] must be byte-identical to today's table`,
      );
    }
  });

  test('row 2 — bodySourceProjectionMatchesTodaysTable', () => {
    assert.deepStrictEqual(
      Object.keys(FRONTMATTER_BODY_SOURCE),
      Object.keys(TODAYS_FRONTMATTER_BODY_SOURCE),
      'FRONTMATTER_BODY_SOURCE key order must be unchanged',
    );
    for (const key of Object.keys(TODAYS_FRONTMATTER_BODY_SOURCE)) {
      assert.deepStrictEqual(
        [...FRONTMATTER_BODY_SOURCE[key]],
        TODAYS_FRONTMATTER_BODY_SOURCE[key],
        `FRONTMATTER_BODY_SOURCE[${JSON.stringify(key)}] must be byte-identical to today's table`,
      );
    }
  });

  test('row 5 — projectionIsFrozenAndNullPrototype (FIELD_CLASSIFICATION, FRONTMATTER_BODY_SOURCE)', () => {
    assert.ok(Object.isFrozen(FIELD_CLASSIFICATION));
    assert.strictEqual(FIELD_CLASSIFICATION['toString'], undefined);
    assert.ok(Object.isFrozen(FRONTMATTER_BODY_SOURCE));
    assert.strictEqual(FRONTMATTER_BODY_SOURCE['toString'], undefined);
    // Per-row objects/arrays keep their pre-#3873 shape too: FIELD_CLASSIFICATION's
    // rows were plain (non-frozen, non-null-prototype) literals, and this
    // projection reproduces that exactly rather than "improving" it.
    assert.strictEqual(Object.isFrozen(FIELD_CLASSIFICATION.status), false);
    assert.ok(Object.isFrozen(FRONTMATTER_BODY_SOURCE.stopped_at));
  });

  test('row 6 — everyClassificationRowStillResolves (including the five progress.* rows)', () => {
    for (const key of Object.keys(TODAYS_FIELD_CLASSIFICATION)) {
      assert.notStrictEqual(getFieldClassification(key), null, `${key} must still resolve`);
    }
    for (const leaf of ['progress.total_phases', 'progress.completed_phases', 'progress.total_plans', 'progress.completed_plans', 'progress.percent']) {
      const cls = getFieldClassification(leaf);
      assert.strictEqual(cls.source, 'disk');
      assert.strictEqual(cls.preservation, 'derive');
    }
  });

  test('row 7 — preserveWhenUnchangedProjectionUnchanged', () => {
    assert.deepStrictEqual(
      getPreserveWhenUnchangedFields(),
      ['current_phase', 'current_phase_name', 'current_plan', 'status', 'stopped_at', 'paused_at', 'last_activity_desc'],
    );
  });

  test('row 8 — schemaMayDeclareMoreThanAProjectionConsumes', () => {
    // `milestone` is a real STATE_FIELD_SCHEMA row (external/preserve-if-placeholder)
    // with no body source at all, so it is legitimately absent from
    // FRONTMATTER_BODY_SOURCE — projections are subsets by design (D4).
    assert.ok(Object.prototype.hasOwnProperty.call(STATE_FIELD_SCHEMA, 'milestone'));
    assert.strictEqual(STATE_FIELD_SCHEMA.milestone.bodySource, undefined);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(FRONTMATTER_BODY_SOURCE, 'milestone'),
      false,
      'a schema row with no bodySource must not appear in the FRONTMATTER_BODY_SOURCE projection',
    );
  });
});

describe('ADR-1769 substrate: STATE_MD_SECTIONS constants (aligned to gsd-core/templates/state.md)', () => {
  test('every section heading starts with "## "', () => {
    for (const [name, heading] of Object.entries(STATE_MD_SECTIONS)) {
      assert.ok(
        heading.startsWith('## '),
        `section ${name} heading ${JSON.stringify(heading)} must start with "## "`,
      );
    }
  });

  test('matches the six canonical top-level sections of the STATE.md template', () => {
    assert.strictEqual(STATE_MD_SECTIONS.projectReference, '## Project Reference');
    assert.strictEqual(STATE_MD_SECTIONS.currentPosition, '## Current Position');
    assert.strictEqual(STATE_MD_SECTIONS.performanceMetrics, '## Performance Metrics');
    assert.strictEqual(STATE_MD_SECTIONS.accumulatedContext, '## Accumulated Context');
    assert.strictEqual(STATE_MD_SECTIONS.deferredItems, '## Deferred Items');
    assert.strictEqual(STATE_MD_SECTIONS.sessionContinuity, '## Session Continuity');
  });
});

describe('ADR-1769 Phase 1: beginPhase transition — tracer bullet', () => {
  test('updates body Status field to "Executing Phase N" on first-time begin', () => {
    const input = [
      '# Project State',
      '',
      '**Status:** Planning',
      '',
      '## Current Position',
      '',
      'Phase: 2 — DONE',
      'Plan: —',
      'Status: Planning',
      '',
    ].join('\n');

    const result = transitionCore(
      input,
      { kind: 'beginPhase', phaseNumber: 3, phaseName: 'Test Phase', planCount: 5 },
      { clock: fixedClock },
    );

    assert.ok(result.updated.includes('Status'), `updated should include Status; got ${JSON.stringify(result.updated)}`);
    // The transition must produce a body Status field carrying "Executing Phase 3".
    // Use the same primitive the production code uses, not a source-grep.
    const bodyStatus = stateExtractField(result.content, 'Status');
    assert.ok(
      /Executing Phase\s+3\b/.test(bodyStatus || ''),
      `body Status should match /Executing Phase 3/; got ${JSON.stringify(bodyStatus)}`,
    );
  });
});

// Shared fixture for first-time begin: a clean STATE.md body where no
// "Executing Phase N" status is present yet.
function firstTimeBody() {
  return [
    '# Project State',
    '',
    '**Status:** Planning',
    '**Current Phase:** 02',
    '**Current Phase Name:** Previous Phase',
    '**Current Plan:** 02',
    '**Total Plans in Phase:** 3',
    '**Last Activity:** 2026-06-20',
    '**Last Activity Description:** previous work',
    '**Current focus:** Phase 2 — Previous Phase',
    '',
    '## Current Position',
    '',
    'Phase: 2 (Previous Phase)',
    'Plan: 2 of 3',
    'Status: Planning',
    'Last activity: 2026-06-20 — context gathered',
    '',
  ].join('\n');
}

describe('ADR-1769 Phase 1: beginPhase first-time body field updates', () => {
  const intent = { kind: 'beginPhase', phaseNumber: 3, phaseName: 'Test Phase', planCount: 5 };
  const deps = { clock: fixedClock };

  test('updates Current Phase to N', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Phase'), '3');
    assert.ok(result.updated.includes('Current Phase'));
  });

  test('updates Current Phase Name when phaseName is provided', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Phase Name'), 'Test Phase');
    assert.ok(result.updated.includes('Current Phase Name'));
  });

  test('sets Current Plan to 1 on first-time begin', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '1');
    assert.ok(result.updated.includes('Current Plan'));
  });

  test('updates Total Plans in Phase to planCount when provided', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '5');
    assert.ok(result.updated.includes('Total Plans in Phase'));
  });

  test('updates Last Activity to clock.today()', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Last Activity'), '2026-06-27');
    assert.ok(result.updated.includes('Last Activity'));
  });

  test('updates Last Activity Description to "Phase N execution started"', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.strictEqual(
      stateExtractField(result.content, 'Last Activity Description'),
      'Phase 3 execution started',
    );
    assert.ok(result.updated.includes('Last Activity Description'));
  });

  test('updates **Current focus:** body text line (#1104)', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    // The **Current focus:** line should now carry the new phase label.
    const focusMatch = result.content.match(/\*\*Current focus:\*\*\s*(.*)/i);
    assert.ok(focusMatch, '**Current focus:** line must still be present');
    assert.strictEqual(focusMatch[1].trim(), 'Phase 3 — Test Phase');
    assert.ok(result.updated.includes('Current focus'),
      `updated should include 'Current focus'; got ${JSON.stringify(result.updated)}`);
  });

  // #4469: same defect class as #4243/PR #4453's stateReplaceField bold-branch
  // fix, applied here to beginPhaseCore's own standalone `focusPattern` regex,
  // which carried no `^` anchor / `/m` flag and used `\s*` (crosses newlines)
  // rather than same-line whitespace. A body with NO real `**Current focus:**`
  // field yet present at the top, but a mid-sentence prose mention of the same
  // bold text further down (an Accumulated Context bullet documenting the
  // format), demonstrates the corruption: the unanchored pattern's first (and
  // only, since it's not global) match is the prose occurrence, and its rest-
  // of-line gets silently overwritten with the new focus label.
  test('anchored **Current focus:** rewrite leaves a mid-sentence prose lookalike untouched (#4469)', () => {
    const body = [
      '# Project State',
      '',
      '**Status:** Planning',
      '**Current Phase:** 02',
      '**Current Phase Name:** Previous Phase',
      '**Current Plan:** 02',
      '**Total Plans in Phase:** 3',
      '**Last Activity:** 2026-06-20',
      '**Last Activity Description:** previous work',
      '',
      '## Accumulated Context',
      '',
      '### Decisions',
      '',
      '- Archived phases historically rendered `**Current focus:**` inline in prose. Must not change.',
      '',
      '## Current Position',
      '',
      'Phase: 2 (Previous Phase)',
      'Plan: 2 of 3',
      'Status: Planning',
      'Last activity: 2026-06-20 — context gathered',
      '',
    ].join('\n');

    const result = transitionCore(body, intent, deps);
    const proseLine = result.content.split('\n').find((l) => l.includes('Archived phases historically'));
    assert.strictEqual(
      proseLine,
      '- Archived phases historically rendered `**Current focus:**` inline in prose. Must not change.',
      `a mid-sentence prose mention of **Current focus:** must survive byte-identically, got: ${JSON.stringify(proseLine)}`,
    );
  });
});

// Fixture for resume: a STATE.md body where Status already contains
// "Executing Phase 3" — the #3127 idempotency guard must detect this and
// skip the first-time-only field writes.
function resumeBody() {
  return [
    '# Project State',
    '',
    '**Status:** Executing Phase 3',
    '**Current Phase:** 03',
    '**Current Phase Name:** Test Phase',
    '**Current Plan:** 02',
    '**Total Plans in Phase:** 5',
    '**Last Activity:** 2026-06-26',
    '**Last Activity Description:** mid-flight context from plan 3-02',
    '',
    '## Current Position',
    '',
    'Phase: 3 (Test Phase) — EXECUTING',
    'Plan: 2 of 5',
    'Status: Executing Phase 3',
    'Last activity: 2026-06-26 — mid-flight context',
    '',
  ].join('\n');
}

describe('ADR-1769 Phase 1: #3127 idempotency guard — resume path', () => {
  const intent = { kind: 'beginPhase', phaseNumber: 3, phaseName: 'Test Phase', planCount: 5 };
  const deps = { clock: fixedClock };

  test('Status is still refreshed on resume (Last Activity Date tracks execute-phase runs)', () => {
    const result = transitionCore(resumeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Last Activity'), '2026-06-27');
    assert.ok(result.updated.includes('Last Activity'));
  });

  test('Current Plan is NOT overwritten on resume (#3127 — preserves mid-flight plan number)', () => {
    const result = transitionCore(resumeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '02');
    assert.ok(!result.updated.includes('Current Plan'),
      `Current Plan must not be in updated on resume; got ${JSON.stringify(result.updated)}`);
  });

  test('Total Plans in Phase is NOT overwritten on resume', () => {
    const result = transitionCore(resumeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '5');
    assert.ok(!result.updated.includes('Total Plans in Phase'));
  });

  test('Last Activity Description is NOT overwritten on resume (#3127 — preserves mid-flight context)', () => {
    const result = transitionCore(resumeBody(), intent, deps);
    assert.strictEqual(
      stateExtractField(result.content, 'Last Activity Description'),
      'mid-flight context from plan 3-02',
    );
    assert.ok(!result.updated.includes('Last Activity Description'));
  });

  test('Current Phase Name is NOT overwritten on resume', () => {
    const result = transitionCore(resumeBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Phase Name'), 'Test Phase');
    assert.ok(!result.updated.includes('Current Phase Name'));
  });
});

describe('ADR-1769 Phase 1: Current Position section mutation (first-time begin)', () => {
  const intent = { kind: 'beginPhase', phaseNumber: 3, phaseName: 'Test Phase', planCount: 5 };
  const deps = { clock: fixedClock };

  test('Current Position Phase line reflects the new phase (EXECUTING)', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    assert.ok(result.updated.includes('Current Position'),
      `updated should include Current Position; got ${JSON.stringify(result.updated)}`);
    // Verify by extracting Phase from the result content (covers both inline and pipe-table).
    // The transition writes "Phase: 3 (Test Phase) — EXECUTING" into ## Current Position.
    // stateExtractField returns the first match across the whole content, but the
    // **Current Phase:** frontmatter-style line is a different field, so 'Phase'
    // extraction finds the Current Position line.
    const posPhase = stateExtractField(result.content, 'Phase');
    assert.ok(
      /3.*Test Phase.*EXECUTING/.test(posPhase || ''),
      `Current Position Phase line should match /3.*Test Phase.*EXECUTING/; got ${JSON.stringify(posPhase)}`,
    );
  });

  test('Current Position Plan line shows "1 of N"', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    const posPlan = stateExtractField(result.content, 'Plan');
    assert.ok(
      /1 of 5/.test(posPlan || ''),
      `Current Position Plan line should match /1 of 5/; got ${JSON.stringify(posPlan)}`,
    );
  });

  test('Current Position Status line reflects Executing Phase N', () => {
    const result = transitionCore(firstTimeBody(), intent, deps);
    // 'Status' extraction returns the first match — which is the top-level
    // **Status:** line. The Current Position Status line is a different field
    // occurrence. Extract from the section to disambiguate.
    const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
    const body = result.content;
    const hs = tokenizeHeadings(body);
    const posIdx = hs.findIndex(h => h.level === 2 && /^current\s+position$/i.test(h.text));
    assert.notStrictEqual(posIdx, -1, 'Current Position section must exist');
    // Slice the section body and look for the Status line within it.
    const h = hs[posIdx];
    const lines = body.split('\n');
    const hl = lines[h.line - 1];
    const bodyStart = h.offset + hl.length + 1;
    let bodyEnd = body.length;
    for (let j = posIdx + 1; j < hs.length; j++) {
      if (hs[j].level >= 2) { bodyEnd = hs[j].offset - 1; break; }
    }
    const sectionBody = body.slice(bodyStart, bodyEnd);
    const sectionStatus = stateExtractField(sectionBody, 'Status');
    assert.ok(
      /Executing Phase\s+3/.test(sectionStatus || ''),
      `Current Position Status line should match /Executing Phase 3/; got ${JSON.stringify(sectionStatus)}`,
    );
  });
});

describe('ADR-1769 Phase 1: Current Position section mutation (resume path)', () => {
  const intent = { kind: 'beginPhase', phaseNumber: 3, phaseName: 'Test Phase', planCount: 5 };
  const deps = { clock: fixedClock };

  test('Resume updates only the Last activity line in Current Position (preserves Plan, Phase, Status)', () => {
    const result = transitionCore(resumeBody(), intent, deps);
    assert.ok(result.updated.includes('Last activity (resume)') || result.updated.includes('Last Activity'),
      `resume should update Last activity; got ${JSON.stringify(result.updated)}`);
    // Plan line in Current Position should still say "2 of 5" (NOT reset to "1 of 5").
    const posPlan = stateExtractField(result.content, 'Plan');
    assert.ok(
      /2 of 5/.test(posPlan || ''),
      `resume should preserve Plan "2 of 5"; got ${JSON.stringify(posPlan)}`,
    );
  });
});

describe('ADR-1769 Phase 1: property tests (RULESET.TESTS.property-based-testing)', () => {
  const deps = { clock: fixedClock };

  test('for any non-negative integer phaseNumber and any STATE.md body with a non-whitespace Status value, beginPhase produces content whose body Status carries "Executing Phase N"', () => {
    // Note: filters out whitespace-only statusSuffix because state-document.cjs's
    // bold stateReplaceField pattern uses greedy \s* that consumes the trailing
    // newline when the value is whitespace-only — a pre-existing bug surfaced
    // by this property test, not introduced by ADR-1769. Filed as a follow-up.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 999 }),
        fc.string({ minLength: 1 }).filter(s => s.trim().length > 0 && !s.includes('\u0000')),
        (phaseNum, statusSuffix) => {
          const input = `# Project State\n\n**Status:** ${statusSuffix}\n`;
          const result = transitionCore(
            input,
            { kind: 'beginPhase', phaseNumber: phaseNum, phaseName: null, planCount: null },
            deps,
          );
          const bodyStatus = stateExtractField(result.content, 'Status') || '';
          return new RegExp(`Executing Phase\\s+${phaseNum}\\b`).test(bodyStatus);
        },
      ),
      { numRuns: 100 },
    );
  });

  test('getFieldClassification own-property lookup always returns null or a valid {source, preservation} row', () => {
    const allowedSources = new Set(['body', 'disk', 'external', 'curated', 'free']);
    const allowedPreservation = new Set([
      'derive',
      'preserve-when-unchanged',
      'preserve-always',
      'preserve-if-placeholder',
    ]);
    fc.assert(
      fc.property(fc.string(), (s) => {
        const cls = getFieldClassification(s);
        if (cls === null) return true;
        return allowedSources.has(cls.source) && allowedPreservation.has(cls.preservation);
      }),
      { numRuns: 200 },
    );
  });
});

describe('ADR-1769 Phase 2: advancePlan transition', () => {
  const deps = { clock: fixedClock };

  test('advances Current Plan from N to N+1 (legacy format)', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 02',
      '**Total Plans in Phase:** 05',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-26',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 5',
      'Status: Executing Phase 3',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(3, 5), deps);
    // #3784: was '3'. The dropped zero-padding this used to pin is the defect
    // the issue reports, not behaviour worth preserving — a fixture written
    // "02" must not come back "3". The characterization is updated rather than
    // worked around, because the old value WAS the bug.
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '03');
    assert.strictEqual(result.data && result.data.advanced, true);
    assert.strictEqual(result.data && result.data.current_plan, 3);
    assert.strictEqual(result.data && result.data.total_plans, 5);
  });

  test('phase-complete branch when currentPlan >= totalPlans', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 05',
      '**Total Plans in Phase:** 05',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, allDone(5), deps);
    assert.strictEqual(result.data && result.data.advanced, false);
    assert.strictEqual(result.data && result.data.reason, 'last_plan');
    assert.strictEqual(result.data && result.data.status, 'ready_for_verification');
  });

  test('error when plan fields are unparseable', () => {
    const input = '# Project State\n\nNo plan fields here.\n';
    const result = transitionCore(input, { kind: 'advancePlan' }, deps);
    assert.strictEqual(result.data && result.data.error, true);
    assert.deepStrictEqual(result.updated, []);
  });

  // Hybrid shape: the legacy field NAME carrying the compound VALUE, with no
  // `Total Plans in Phase` sibling. Neither documented branch handled it —
  // `legacyTotal` is null so the legacy branch fell through, and the compound
  // branch reads the `Plan` field through a `^Plan:` line-anchored pattern
  // that never matches `Current Plan:`. Both produced NaN, and the caller
  // reported a parse failure against a file whose plan numbers are plainly
  // readable.
  //
  // Not hypothetical: an agent wrote this exact shape unprompted, believing
  // it was the parseable form, and every later run inherited it.
  test('hybrid format: "Current Plan: 4 of 6" with no Total Plans sibling', () => {
    const input = [
      '# Project State',
      '',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
      '## Current Position',
      '',
      'Current Plan: 4 of 6',
      'Status: Executing Phase 7',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    assert.strictEqual(result.data && result.data.error, undefined);
    assert.strictEqual(result.data && result.data.advanced, true);
    assert.strictEqual(result.data && result.data.current_plan, 5);
    assert.strictEqual(result.data && result.data.total_plans, 6);
  });

  // AC1: the hybrid must write back to the SAME field with padding preserved,
  // not merely report the right numbers in `data`.
  test('hybrid format: writes back to Current Plan with padding preserved', () => {
    const input = [
      '# Project State',
      '',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
      '## Current Position',
      '',
      'Current Plan: 04 of 06',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '05 of 06');
    // Identity, not a presence proxy: assert the whole section body, so a
    // spurious extra field or a dropped line is visible rather than merely
    // "no line starting with Plan:".
    const section = result.content.slice(result.content.indexOf('## Current Position'));
    assert.strictEqual(section.trimEnd(), ['## Current Position', '', 'Current Plan: 05 of 06'].join('\n'));
  });

  test('hybrid format: phase-complete branch still fires on the last plan', () => {
    const input = [
      '# Project State',
      '',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
      '## Current Position',
      '',
      'Current Plan: 6 of 6',
      '',
    ].join('\n');
    const result = transitionCore(input, allDone(6), deps);
    assert.strictEqual(result.data && result.data.advanced, false);
    assert.strictEqual(result.data && result.data.reason, 'last_plan');
  });

  test('compound format preserves zero-padding on both halves', () => {
    const input = [
      '# Project State',
      '',
      '**Plan:** 04 of 06',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '05 of 06');
  });

  test('padding widens rather than truncates when the plan number grows', () => {
    const input = [
      '# Project State',
      '',
      '**Plan:** 09 of 12',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(10, 12), deps);
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '10 of 12');
  });

  test('unpadded compound stays unpadded', () => {
    const input = [
      '# Project State',
      '',
      '**Plan:** 2 of 6',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(3, 6), deps);
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '3 of 6');
  });

  // AC6: the shared field reader must NOT be loosened to make the hybrid work.
  // Reading the hybrid is the transition's job; `stateExtractField('Plan')` is
  // line-anchored (`^Plan:`) and has 13+ callers, so teaching it to match a
  // field name that merely ENDS in "Plan" would be the wrong fix and would
  // silently change what those callers read. This test fails if anyone tries it.
  test('shared reader stays anchored: "Plan" does not match "Current Plan:"', () => {
    const content = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Current Plan: 04 of 06',
      '',
    ].join('\n');
    assert.strictEqual(stateExtractField(content, 'Plan'), null);
    assert.strictEqual(stateExtractField(content, 'Current Plan'), '04 of 06');
  });

  // The legacy pair must keep winning when both are present: a stray "of N"
  // inside the Current Plan value must not override an explicit Total Plans.
  // #7460 design item 6: every spelling then takes the files' number and total.
  test('legacy pair still takes precedence over an "of N" in Current Plan', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 2 of 99',
      '**Total Plans in Phase:** 5',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(3, 5), deps);
    assert.strictEqual(result.data && result.data.advanced, true);
    assert.strictEqual(result.data && result.data.total_plans, 5);
    // Assert the WRITE, not just the parse. Reading `data` alone cannot see a
    // lossy write-back, and a regression test that cannot observe the
    // regression is not coverage. The legacy branch used to write
    // `String(newPlan)`, which turned "2 of 99" into a bare "3" — silently
    // destroying the reader's own text on a branch nobody was looking at.
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '3 of 5');
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '5');
  });

  test('legacy pair preserves zero-padding on write-back', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 04',
      '**Total Plans in Phase:** 06',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '05');
  });

  // Findings 2+3 are one defect seen twice: the body-level write is single-shot
  // and bold-preferring, so on a file carrying the field at BOTH the bold header
  // and the `## Current Position` line it updates the header only — and
  // `mutateCurrentPositionForAdvance` could not pick up the slack because its
  // plan arm only ever looked for `Plan:`, never `Current Plan:`. The earlier
  // hybrid write-back test passed only because its fixture was single-site.
  test('hybrid format: header and Current Position both advance, no drift', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 04 of 06',
      '**Status:** Executing Phase 7',
      '**Last Activity:** 2026-06-26',
      '',
      '## Current Position',
      '',
      'Current Plan: 04 of 06',
      'Status: Executing Phase 7',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    const advanced = result.content.match(/05 of 06/g) || [];
    assert.strictEqual(advanced.length, 2, 'both sites must advance');
    assert.ok(!/04 of 06/.test(result.content), 'no site may be left behind');
  });

  // Review round 4, Blocker 1. The section fallback was guarded by the
  // FUNCTION-wide `mutated`, which the status/lastActivity arms had already set.
  // The discriminating shape needs BOTH a header `Status:` (to absorb the
  // body-level status write, so the section's own status is still a template
  // default when the section arm runs) AND a bold section plan line (so the
  // plain-line arm misses and only the fallback can write it). Without the
  // header Status this passes even on the broken build.
  test('B1: a bold section plan line advances when an unrelated field was also refreshed', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 04 of 06',
      '**Status:** Ready to plan',
      '',
      '## Current Position',
      '',
      '**Current Plan:** 01 of 06',
      'Status: Ready to plan',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    const section = result.content.slice(result.content.indexOf('## Current Position'));
    assert.match(section, /\*\*Current Plan:\*\* 05 of 06/, 'the bold section line must advance');
    assert.ok(!/01 of 06/.test(result.content), 'no site may be left behind');
  });

  // Review round 4, Blocker 2. In the legacy shape BOTH plan values are
  // populated, so a fallback that picked one name by ternary always chose
  // `Current Plan` and never wrote a `**Plan:**` section line — which base did
  // write. The header `**Plan:**` absorbs the body-level write, so only the
  // section arm can advance the section copy.
  test('B2: a bold **Plan:** section line advances in the legacy pair shape', () => {
    const input = [
      '# Project State',
      '',
      '**Current Plan:** 3',
      '**Total Plans in Phase:** 5',
      '**Plan:** 3 of 5',
      '**Status:** Ready to plan',
      '',
      '## Current Position',
      '',
      '**Plan:** 3 of 5',
      'Status: Ready to plan',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(4, 5), deps);
    const section = result.content.slice(result.content.indexOf('## Current Position'));
    assert.match(section, /\*\*Plan:\*\* 4 of 5/, 'the section Plan line must advance');
    assert.ok(!/3 of 5/.test(result.content), 'no site may be left behind');
  });

  // Review round 4, Blocker 3. `PLAN_SHAPE_N` was anchored harder than
  // `PLAN_SHAPE_N_OF_M`, so annotated values base parsed via `parseInt` began to
  // hard-error. Narrowing what the transition ACCEPTS is out of scope for #3784.
  test('B3: annotated legacy values still parse, and keep their annotation', () => {
    const drive = (plan, total) => transitionCore([
      '# Project State', '',
      `**Current Plan:** ${plan}`,
      `**Total Plans in Phase:** ${total}`,
      '**Status:** Executing', '',
    ].join('\n'), onPlan(4, 5), deps);

    const annotatedTotal = drive('3', '5 phases');
    assert.strictEqual(annotatedTotal.data.advanced, true, '"5 phases" must still supply a total');
    assert.strictEqual(annotatedTotal.data.total_plans, 5);

    const annotatedPlan = drive('3 (blocked)', '5');
    assert.strictEqual(annotatedPlan.data.advanced, true, '"3 (blocked)" must still advance');
    assert.strictEqual(
      stateExtractField(annotatedPlan.content, 'Current Plan'), '4 (blocked)',
      'the annotation is the author\'s text and survives the advance',
    );

    // The prose case stays refused: the START anchor is what closes it, not the
    // absence of a suffix.
    const prose = transitionCore([
      '# Project State', '', '**Current Plan:** 4 — blocked on review of 2 PRs',
      '**Status:** Executing', '',
    ].join('\n'), onPlan(4, 5), deps);
    assert.strictEqual(prose.data.error, true, 'a total must never be read out of prose');
  });

  // Minor 1: the Number.isSafeInteger bound this PR introduces.
  test('boundary: the safe-integer limit', () => {
    const drive = (v) => transitionCore([
      '# Project State', '', `**Current Plan:** ${v}`, '**Status:** Executing', '',
    ].join('\n'), onPlan(2, 3), deps).data;
    const MAX = Number.MAX_SAFE_INTEGER; // 9007199254740991
    // #7460: the text's numbers are read and named; the position itself comes from the files.
    assert.strictEqual(drive(`${MAX - 1} of ${MAX}`).previous_plan, MAX - 1, 'limit-1 is read');
    assert.strictEqual(drive(`${MAX} of ${MAX}`).previous_plan, MAX, 'limit itself is readable');
    assert.strictEqual(drive(`${MAX} of 9007199254740992`).error, true, 'limit+1 is refused, not rounded');
  });

  // Boundary coverage (RULESET.TESTS.boundary-coverage) around the
  // `currentPlan >= totalPlans` limit, on the newly readable hybrid shape.
  // limit itself ("6 of 6") is covered by the phase-complete test above.
  test('hybrid boundary: limit-1 advances', () => {
    const input = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Current Plan: 5 of 6',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(6, 6), deps);
    assert.strictEqual(result.data && result.data.advanced, true);
    assert.strictEqual(result.data && result.data.current_plan, 6);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '6 of 6');
  });

  test('hybrid boundary: limit+1 takes the phase-complete branch', () => {
    const input = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Current Plan: 7 of 6',
      '',
    ].join('\n');
    const result = transitionCore(input, allDone(6), deps);
    // Mirrors the compound branch's existing `>= totalPlans` semantics — an
    // over-limit value is past the end, not a new advance.
    assert.strictEqual(result.data && result.data.advanced, false);
    assert.strictEqual(result.data && result.data.reason, 'last_plan');
  });

  // CRLF: regexes matching only \n are a recurring defect class here, and the
  // write path's `(.*)` capture eats a trailing \r. A file that arrives CRLF
  // must not leave with one line silently converted to LF.
  test('hybrid format: CRLF line endings survive the write-back', () => {
    const input = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Current Plan: 04 of 06',
      'Status: Executing Phase 7',
      '',
    ].join('\r\n');
    const result = transitionCore(input, onPlan(5, 6), deps);
    assert.ok(/Current Plan: 05 of 06\r\n/.test(result.content),
      'the advanced line must keep its CRLF terminator');
    assert.ok(!/(^|[^\r])\n/.test(result.content), 'no line may be downgraded to bare LF');
  });

  // RULESET.TESTS.property-based-testing: this is a parsing/transformation with
  // a format-preserving contract, so the contract gets a property, not just
  // examples. Contract: advancing rewrites ONLY the leading integer, pads it to
  // at least the original digit width, and leaves the rest of the value byte-
  // identical.
  // Drives BOTH compound spellings — `Plan:` and the hybrid `Current Plan:`
  // this PR adds — because a property that only exercises the pre-existing
  // branch says nothing about the branch under review. `n` ranges past 99 so
  // the 99 -> 100 width transition is covered by the property rather than by a
  // single example.
  test('property: advancing preserves padding width and the " of M" remainder', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 150 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom('Plan', 'Current Plan'),
        (n, planWidth, totalWidth, fieldName) => {
          const total = n + 2; // strictly greater, so the advance branch is taken
          const planStr = String(n).padStart(planWidth, '0');
          const totalStr = String(total).padStart(totalWidth, '0');
          const input = [
            '# Project State',
            '',
            `**${fieldName}:** ${planStr} of ${totalStr}`,
            '**Status:** Executing Phase 7',
            '',
          ].join('\n');
          const result = transitionCore(input, onPlan(n + 1, total), deps);
          const expected = `${String(n + 1).padStart(planStr.length, '0')} of ${totalStr}`;
          assert.strictEqual(stateExtractField(result.content, fieldName), expected);
        },
      ),
      { numRuns: 200 },
    );
  });

  // The legacy pair's own format-preserving contract: the ` of M` remainder and
  // the padding survive there too, and the sibling supplies the total.
  test('property: the legacy pair preserves the written Current Plan value shape', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 150 }),
        fc.integer({ min: 1, max: 4 }),
        fc.option(fc.integer({ min: 1, max: 999 }), { nil: null }),
        (n, planWidth, inlineTotal) => {
          const total = n + 2;
          const planStr = String(n).padStart(planWidth, '0');
          const written = inlineTotal === null ? planStr : `${planStr} of ${inlineTotal}`;
          const input = [
            '# Project State',
            '',
            `**Current Plan:** ${written}`,
            `**Total Plans in Phase:** ${total}`,
            '**Status:** Executing Phase 7',
            '',
          ].join('\n');
          const result = transitionCore(input, onPlan(n + 1, total), deps);
          const bumped = String(n + 1).padStart(planStr.length, '0');
          // #7460 design item 6: an `of M` in the value takes the files' total.
          const expected = inlineTotal === null ? bumped : `${bumped} of ${total}`;
          assert.strictEqual(stateExtractField(result.content, 'Current Plan'), expected);
        },
      ),
      { numRuns: 200 },
    );
  });

  // #3791 review round 6: the two properties above each exercise ONE spelling,
  // so neither could see a document carrying both — which is where B1 and M1
  // both lived. This one crosses the two contracts, with agreeing and
  // disagreeing numbers, and asserts the per-spelling contract on each half.
  // #7460 design item 6: the files say which numbers are right, so both are corrected.
  test('property: two spellings — both take the files\' numbers, each keeping its padding', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 150 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        // The `Plan:` line's OWN total, independent of the sibling field.
        fc.integer({ min: 200, max: 400 }),
        // 0 = the two spellings agree; anything else is the offset that makes
        // them disagree.
        fc.integer({ min: 0, max: 9 }),
        (n, legacyWidth, planWidth, planOwnTotal, disagreeBy) => {
          const siblingTotal = n + 2; // strictly greater, so the advance branch is taken
          const legacyStr = String(n).padStart(legacyWidth, '0');
          const planN = n + disagreeBy;
          const planStr = String(planN).padStart(planWidth, '0');
          const input = [
            '# Project State',
            '',
            `**Current Plan:** ${legacyStr}`,
            `**Total Plans in Phase:** ${siblingTotal}`,
            '**Status:** Executing Phase 7',
            '',
            '## Current Position',
            '',
            `Plan: ${planStr} of ${planOwnTotal}`,
            '',
          ].join('\n');
          const result = transitionCore(input, onPlan(n + 1, siblingTotal), deps);

          // Only a zero-padded number keeps a width; `advanced` is against the Plan line.
          const padded = (own) => String(n + 1).padStart(own.startsWith('0') ? own.length : 0, '0');
          assert.strictEqual(result.data && result.data.advanced, disagreeBy === 0);
          assert.strictEqual(stateExtractField(result.content, 'Current Plan'), padded(legacyStr));
          assert.strictEqual(stateExtractField(result.content, 'Plan'), `${padded(planStr)} of ${siblingTotal}`);
        },
      ),
      { numRuns: 300 },
    );
  });

  // m2: the degenerate end of the totalPlans threshold, and the shapes the
  // anchored grammar must refuse. `0 of 0` is `currentPlan >= totalPlans`, so
  // it is phase-complete rather than an error — pinned so the grammar
  // tightening cannot silently reclassify it.
  test('boundary: degenerate and malformed plan values', () => {
    const drive = (value) => {
      const input = ['# Project State', '', `**Current Plan:** ${value}`, '**Status:** Executing', ''].join('\n');
      return (disk) => transitionCore(input, disk, deps).data;
    };
    assert.strictEqual(drive('0 of 0')(allDone(1)).reason, 'last_plan', '"0 of 0" is past the end, not an error');
    assert.strictEqual(drive('0 of 3')(onPlan(1, 3)).advanced, true, '"0 of 3" advances to 1');
    for (const bad of ['-1 of 6', '+2 of 6', '\u0663 of \u0665', '3 of', 'of 5', 'x of 5']) {
      assert.strictEqual(drive(bad)(onPlan(1, 3)).error, true, `${JSON.stringify(bad)} must be refused`);
    }
  });

  test('compound format: "Plan: 2 of 6" preserves compound shape', () => {
    const input = [
      '# Project State',
      '',
      '**Plan:** 2 of 6',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-26',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(3, 6), deps);
    const plan = stateExtractField(result.content, 'Plan');
    assert.ok(/3 of 6/.test(plan || ''), `Plan should be "3 of 6"; got ${JSON.stringify(plan)}`);
    assert.strictEqual(result.data && result.data.advanced, true);
  });
});

// ─── #3873 phase-3 test-matrix rows 23/24/25: parser accepts EXACTLY the ────
// schema-declared shapes — no more, no fewer.
//
// Table-driven over every STATE_FIELD_SCHEMA row carrying `acceptedShapes`
// (today: only `current_plan`), so declaring `acceptedShapes` on a future row
// gets gated automatically. A row with a driver missing from PARSER_DRIVERS
// fails loudly (row24/row23 below) rather than silently skipping — that is
// what keeps the table-driven claim honest as rows are added.
//
// The declaration itself was corrected against OBSERVED parser behavior
// (verified by executing `advancePlanCore`, not by reading its prior
// docstring's claim): `current_plan.acceptedShapes` is `['N']` only.
// `Current Plan: N of M` standalone does NOT parse today — `advancePlanCore`
// (`src/state-transition.cts:1306`) requires a `Total Plans in Phase`
// sibling for the bare-`N` path; with no sibling and no separate `Plan`
// field, it falls to its NaN/NaN error branch. #3784 is the open issue for
// teaching it the hybrid shape; **PR #3791** ("fix(#3784): read the hybrid
// `Current Plan: N of M` shape, keep zero-padding, and name the accepted
// shapes on failure") is the in-flight fix. When #3791 merges,
// `acceptedShapes` MUST widen to `['N', 'N of M']` — until then, this suite
// pins today's reality, and it is EXPECTED to go RED the moment the parser
// changes underneath it. That is the forcing function working as designed
// (§8.8 "checked, not generated"), not a broken test.
describe('#3791 review round 6 (B1/M1): every spelling advances from its own text', () => {
  const deps = { clock: fixedClock };
  const advance = (lines, disk = onPlan(3, 5)) => transitionCore(lines.join('\n'), disk, deps);

  // ─── M1: a field keeps its OWN total, padding and annotation ───────────────
  //
  // The legacy pair wins precedence, but that only decides which numbers the
  // ADVANCE is computed from. It does not license re-rendering the `Plan:` line
  // from the legacy pair's numbers, which is what the previous revision did:
  // `planDisplayValue` fell back to a bare `${newPlan} of ${totalPlans}` built
  // from the sibling field.

  // #7460 design item 6: the number and total of every spelling come from the plan files.
  test('a Plan line with another total takes the files\' total', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 2',
      '**Total Plans in Phase:** 5',
      '**Status:** Executing',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 9',
      'Status: Executing',
      '',
    ]);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '3');
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '3 of 5');
  });

  test('the Plan line keeps its own zero-padding when the legacy pair supplies the numbers', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 03',
      '**Total Plans in Phase:** 05',
      '**Status:** Executing',
      '',
      '## Current Position',
      '',
      'Plan: 03 of 05',
      'Status: Executing',
      '',
    ], onPlan(4, 5));
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '04');
    // Was '4 of 5' — the changeset's "the zero-padding width and everything
    // after it survive" was true only for the parse-source field.
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '04 of 05');
  });

  test('a trailing annotation on the Plan line survives an advance driven by the legacy pair', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 2',
      '**Total Plans in Phase:** 5',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 5 in current phase',
      '',
    ]);
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '3 of 5 in current phase');
  });

  // ─── B1: two spellings, different numbers ─────────────────────────────────
  // #7460 design item 6: the files say which number is right, so both are corrected.

  test('corrects both when Current Plan and Plan carry different numbers', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 7',
      '**Status:** Executing',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 5',
      '',
    ]);
    assert.strictEqual(result.data && result.data.error, undefined);
    assert.strictEqual(result.data && result.data.previous_plan, 2);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '3');
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '3 of 5');
  });

  test('a text that claims the last plan is not phase-complete while the files show open plans', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 7',
      '**Status:** Executing',
      '',
      '## Current Position',
      '',
      'Plan: 5 of 5',
      '',
    ], onPlan(2, 5));
    assert.strictEqual(result.data && result.data.reason, 'plans_outstanding');
    assert.ok(!/Phase complete/.test(result.content),
      'a phase with open plans must not be marked phase-complete');
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '2');
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '2 of 5');
  });

  test('agreeing spellings are not a disagreement, whatever their totals say', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 2',
      '**Total Plans in Phase:** 5',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 9',
      '',
    ]);
    assert.strictEqual(result.data && result.data.error, undefined);
    assert.strictEqual(result.data && result.data.advanced, true);
  });

  // ─── An unreadable sibling is left alone, not overwritten ──────────────────

  test('a Plan line with no readable number is left exactly as authored', () => {
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** 2',
      '**Total Plans in Phase:** 5',
      '',
      '## Current Position',
      '',
      'Plan: TBD',
      '',
    ]);
    // The advance still happens — refusing the whole document because an
    // unrelated line is unreadable would be a narrowing #3784 does not license.
    assert.strictEqual(result.data && result.data.advanced, true);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '3');
    // ...and the unreadable line is untouched rather than fabricated over.
    assert.strictEqual(stateExtractField(result.content, 'Plan'), 'TBD');
  });

  test('a Current Plan with no readable number is left alone, and not reported as updated', () => {
    // The mirror of the case above: `Plan` is the parse source and the legacy
    // field is the unreadable one. It exercises the other arm of the same skip,
    // and it is the fixture where an unconditional `updated.push('Current Plan')`
    // would claim a write that never happened.
    const result = advance([
      '# Project State',
      '',
      '**Current Plan:** TBD',
      '**Status:** Executing',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 5',
      '',
    ]);
    assert.strictEqual(result.data && result.data.advanced, true);
    assert.strictEqual(stateExtractField(result.content, 'Plan'), '3 of 5');
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), 'TBD');
    assert.ok(!result.updated.includes('Current Plan'),
      'must not report a field it did not write');
    assert.ok(result.updated.includes('Status'), 'the fields it did write are still reported');
  });

  // ─── M2: the bare `Plan: N` + sibling shape is not accepted ────────────────

  test('a bare Plan: N with a Total sibling and no Current Plan is refused', () => {
    const result = advance([
      '# Project State',
      '',
      '**Plan:** 2',
      '**Total Plans in Phase:** 5',
      '',
    ]);
    // Base refused this (its `else if (planField)` arm had no `of M` match and
    // errored via NaN). A revision of this PR accepted it; #3791 review round 6
    // (M2) is that it cannot be given the schema-row + forcing-test coupling
    // the other shapes have, because `Plan` is body-only.
    assert.strictEqual(result.data && result.data.error, true);
    assert.strictEqual(result.data && result.data.reason, undefined);
  });
});

describe('#3873 phase-3 rows 23/24/25: parser accepts exactly the schema-declared shapes', () => {
  const deps = { clock: fixedClock };

  // Bare `N` only ever appears in a real STATE.md paired with a sibling
  // `Total Plans in Phase` field (that pairing is what supplies the total
  // `advancePlanCore` needs). `N of M` / `N/M` are driven WITHOUT that
  // sibling, because the entire point of a hybrid shape is that it is
  // self-contained in the `Current Plan` field alone — pairing it with a
  // sibling would let the sibling's total paper over a value `parseInt`
  // cannot fully read, which is the exact coincidence row 25 exists to catch.
  function driveCurrentPlanShape(shapeValue, { withTotalSibling = false } = {}) {
    const lines = ['# Project State', '', `**Current Plan:** ${shapeValue}`];
    if (withTotalSibling) lines.push('**Total Plans in Phase:** 5');
    lines.push('**Status:** Executing Phase 3', '');
    const result = transitionCore(lines.join('\n'), onPlan(2, 5), deps);
    return !(result.data && result.data.error === true);
  }

  // field -> (shape value, drive opts) -> boolean "did it parse"
  const PARSER_DRIVERS = {
    current_plan: driveCurrentPlanShape,
  };

  // shape name -> [example value, drive opts]
  const SHAPE_EXAMPLES = {
    'N': ['3', { withTotalSibling: true }],
    'N of M': ['3 of 5', {}],
    'N/M': ['3/5', {}],
  };

  const rowsWithAcceptedShapes = Object.entries(STATE_FIELD_SCHEMA).filter(
    ([, row]) => Array.isArray(row.acceptedShapes),
  );

  test('sanity: at least one schema row declares acceptedShapes (else this suite is vacuous)', () => {
    assert.ok(rowsWithAcceptedShapes.length > 0, 'expected at least one acceptedShapes row to pin');
  });

  test('unsupportedDeclaredShapeFails: every declared shape parses via the real parser (row 24)', () => {
    for (const [field, row] of rowsWithAcceptedShapes) {
      const driver = PARSER_DRIVERS[field];
      assert.ok(driver, `no PARSER_DRIVERS entry for field ${JSON.stringify(field)} — register one before declaring acceptedShapes on it`);
      for (const shape of row.acceptedShapes) {
        const example = SHAPE_EXAMPLES[shape];
        assert.ok(example, `no SHAPE_EXAMPLES entry for shape ${JSON.stringify(shape)} (field ${JSON.stringify(field)})`);
        const [value, opts] = example;
        const parsed = driver(value, opts);
        assert.strictEqual(parsed, true, `declared shape ${JSON.stringify(shape)} for field ${JSON.stringify(field)} did not parse`);
      }
    }
  });

  test('undeclaredParserShapeFails: a shape outside the declared set is rejected (row 23)', () => {
    // 'N of M' is deliberately excluded from current_plan's declared set
    // today (the #3784/#3791 boundary); 'N/M' is a fourth spelling that has
    // never been declared for any row. Both must fail to parse.
    for (const [field, row] of rowsWithAcceptedShapes) {
      const driver = PARSER_DRIVERS[field];
      const undeclaredCandidates = Object.keys(SHAPE_EXAMPLES).filter((shape) => !row.acceptedShapes.includes(shape));
      assert.ok(undeclaredCandidates.length > 0, `no undeclared shape candidate available to probe field ${JSON.stringify(field)}`);
      for (const shape of undeclaredCandidates) {
        const [value, opts] = SHAPE_EXAMPLES[shape];
        const parsed = driver(value, opts);
        assert.strictEqual(parsed, false, `undeclared shape ${JSON.stringify(shape)} for field ${JSON.stringify(field)} was accepted by the parser`);
      }
    }
  });

  // The worked case (#3784's three spellings): current_plan specifically.
  test('planNofMShapesAreExactlyTheDeclaredSet', () => {
    // #3791 widened this row, exactly as the schema's own comment instructed.
    assert.deepStrictEqual(Array.from(STATE_FIELD_SCHEMA.current_plan.acceptedShapes), ['N', 'N of M']);

    // Declared shape parses.
    assert.strictEqual(driveCurrentPlanShape('3', { withTotalSibling: true }), true, '"N" (paired with Total Plans in Phase) should parse');

    // The hybrid shape is now declared AND parses standalone — #3784.
    assert.strictEqual(driveCurrentPlanShape('3 of 5'), true, '"N of M" standalone in Current Plan should parse');

    // A fourth, never-declared spelling fails rather than quietly joining.
    assert.strictEqual(driveCurrentPlanShape('3/5'), false, '"N/M" should NOT parse — it has never been declared');

    // Declaring "N of M" is a claim about an ANCHORED grammar, not about the
    // substring "of". Prose that merely contains it must still be refused —
    // otherwise `4 — blocked on review of 2 PRs` reads as "4 of 2", which is
    // `currentPlan >= totalPlans` and WRITES a terminal phase-complete status.
    for (const prose of [
      '4 — blocked on review of 2 PRs',
      '3 (waiting for refactor of 1 module)',
      '2roof 5',
      '+2 of 6',
      '-1 of 6',
    ]) {
      assert.strictEqual(
        driveCurrentPlanShape(prose), false,
        `${JSON.stringify(prose)} must NOT parse — the declared shape is anchored`,
      );
    }
  });
});

describe('ADR-1769 Phase 2: advancePlan with frontmatter (#1255 pattern — codex review)', () => {
  const deps = { clock: fixedClock };

  test('advances plan correctly when STATE.md has YAML frontmatter (body Status not YAML status)', () => {
    const input = [
      '---',
      'status: Executing Phase 3',
      'current_phase: "03"',
      '---',
      '',
      '# Project State',
      '',
      '**Current Plan:** 02',
      '**Total Plans in Phase:** 05',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-26',
      '',
      '## Current Position',
      '',
      'Plan: 2 of 5',
      'Status: Executing Phase 3',
      '',
    ].join('\n');
    const result = transitionCore(input, onPlan(3, 5), deps);
    // Body Current Plan must advance to 3, keeping the written width (#3784).
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '03');
    // Body Status must be updated (not the YAML status key).
    const bodyStatus = stateExtractField(result.content, 'Status');
    assert.ok(
      /In progress/.test(bodyStatus || ''),
      `body Status should be "In progress"; got ${JSON.stringify(bodyStatus)}`,
    );
    assert.strictEqual(result.data && result.data.advanced, true);
  });
});

// Shared fixture for completePhase: a STATE.md body mid-execution with the
// progress fields the cmdPhaseComplete transform touches. Mirrors the shape
// state.cts:buildStateFrontmatter emits.
function completePhaseBody() {
  return [
    '# Project State',
    '',
    '**Current Phase:** 3 of 5 (Old Name)',
    '**Current Phase Name:** Old Name',
    '**Current Plan:** 2',
    '**Status:** Executing Phase 3',
    '**Last Activity:** 2026-06-20',
    '**Last Activity Description:** mid-flight',
    '**Completed Phases:** 2',
    '**Total Phases:** 5',
    '**Progress:** 40%',
    'percent: 40',
    '',
  ].join('\n');
}

// A roadmap with a progress table: 3 of 5 phases Complete → deriveProgressFromRoadmap
// returns { completedPhases: 3, totalPhases: 5 }.
// ADR-2143 (epic #2143): deriveProgressFromRoadmap now resolves this table via the
// markdown-table schema registry (TABLE_SCHEMAS.RoadmapProgress), which requires the
// exact canonical header (gsd-core/templates/roadmap.md); the 2nd column is named
// "Plans Complete" to match (its cell values here are unused free text, not M/N
// counts — no test in this file asserts totalPlans).
const ROADMAP_3_OF_5 = [
  '## Roadmap',
  '',
  '| Phase | Plans Complete | Status | Completed |',
  '| --- | --- | --- | --- |',
  '| 1 | A | Complete | 2026-01-01 |',
  '| 2 | B | Complete | 2026-02-01 |',
  '| 3 | C | Complete | 2026-03-01 |',
  '| 4 | D | In Progress | - |',
  '| 5 | E | Pending | - |',
  '',
].join('\n');

describe('ADR-1769 Phase 3: completePhase transition — body field updates', () => {
  const deps = { clock: fixedClock, roadmapProvider: () => ROADMAP_3_OF_5 };

  test('Current Phase advances to nextPhaseNum, preserving "of total" and appending the next name', () => {
    const intent = {
      kind: 'completePhase',
      phaseNum: '3',
      nextPhaseNum: '4',
      nextPhaseName: 'Design Phase',
      isLastPhase: false,
      planCount: 3,
      summaryCount: 3,
    };
    const result = transitionCore(completePhaseBody(), intent, deps);
    const cp = stateExtractField(result.content, 'Current Phase');
    assert.ok(
      /^4 of 5 \(Design Phase\)$/.test(cp || ''),
      `Current Phase should be "4 of 5 (Design Phase)"; got ${JSON.stringify(cp)}`,
    );
    assert.ok(result.updated.includes('Current Phase'));
  });

  test('Current Phase Name is set to nextPhaseName when provided', () => {
    const intent = {
      kind: 'completePhase',
      phaseNum: '3',
      nextPhaseNum: '4',
      nextPhaseName: 'Design Phase',
      isLastPhase: false,
      planCount: 3,
      summaryCount: 3,
    };
    const result = transitionCore(completePhaseBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Phase Name'), 'Design Phase');
  });

  test('Status becomes "Ready to plan" when not the last phase', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: 'Design Phase', isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'Ready to plan');
  });

  test('Status becomes "All phases complete" when isLastPhase is true', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '5', nextPhaseNum: null, nextPhaseName: null, isLastPhase: true, planCount: 2, summaryCount: 2 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'All phases complete');
  });

  test('Current Plan resets to "Not started"', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), 'Not started');
  });

  test('Last Activity Description carries transition narrative', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    assert.strictEqual(
      stateExtractField(result.content, 'Last Activity Description'),
      'Phase 3 complete, transitioned to Phase 4',
    );
  });

  test('Last Activity Description has no transition clause when there is no next phase', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '5', nextPhaseNum: null, nextPhaseName: null, isLastPhase: true, planCount: 2, summaryCount: 2 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Last Activity Description'), 'Phase 5 complete');
  });
});

describe('ADR-1769 Phase 3: completePhase progress derivation (roadmap)', () => {
  const deps = { clock: fixedClock, roadmapProvider: () => ROADMAP_3_OF_5 };

  test('Completed Phases is re-derived from the roadmap progress table', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '3');
  });

  test('Progress percent is recomputed and the inline percent: token is updated', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '60%');
    assert.ok(/percent:\s*60/.test(result.content), `inline percent: token should be 60; content was:\n${result.content}`);
  });

  test('when roadmapProvider yields null, existing Completed Phases / Progress are preserved (no crash)', () => {
    const nullDeps = { clock: fixedClock, roadmapProvider: () => null };
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      nullDeps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '2');
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '40%');
  });

  // #3057 B9: `result.updated` must let a caller tell "recomputed from the
  // roadmap" apart from "roadmap unavailable, left as-is". Before the fix,
  // `stateReplaceField`'s return was truthy whenever the field pattern
  // matched — regardless of whether the substituted text actually differed
  // from `body` — so 'Completed Phases' (and 'Progress') were marked
  // 'updated' even when nothing changed.

  test('FAILURE path (roadmap unavailable): Completed Phases / Progress are NOT marked updated — left-as-is is distinguishable from recomputed', () => {
    const nullDeps = { clock: fixedClock, roadmapProvider: () => null };
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      nullDeps,
    );
    assert.ok(!result.updated.includes('Completed Phases'),
      `left-as-is 'Completed Phases' must NOT appear in updated; got ${JSON.stringify(result.updated)}`);
    assert.ok(!result.updated.includes('Progress'),
      `left-as-is 'Progress' must NOT appear in updated; got ${JSON.stringify(result.updated)}`);
    // Values are unchanged (the benign-preservation contract from the test above).
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '2');
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '40%');
  });

  test('BENIGN path (roadmap recomputes a different value): Completed Phases / Progress ARE marked updated — recomputed is distinguishable from left-as-is', () => {
    const result = transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps, // roadmapProvider => ROADMAP_3_OF_5, which recomputes Completed Phases 2 → 3
    );
    assert.ok(result.updated.includes('Completed Phases'),
      `recomputed 'Completed Phases' must appear in updated; got ${JSON.stringify(result.updated)}`);
    assert.ok(result.updated.includes('Progress'),
      `recomputed 'Progress' must appear in updated; got ${JSON.stringify(result.updated)}`);
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '3');
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '60%');
  });
});

// #4901: the body `Completed Phases` write was a plain overwrite while its
// frontmatter twin ratchets (completedOnlyRaise). A roadmap whose first
// `## Progress` table is narrower than the project total derived a LOWER count
// and silently drove the body counter down.
describe('#4901: completePhase never lowers the body Completed Phases counter', () => {
  const NARROW_ROADMAP = [
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '| --- | --- | --- | --- |',
    '| 1 | A | Complete | 2026-01-01 |',
    '| 2 | B | Complete | 2026-02-01 |',
    '| 3 | C | In Progress | - |',
    '',
    '## Later milestone',
    '',
    'Phases 4-60 live in other milestone sections.',
    '',
  ].join('\n');
  const projectWideBody = () => [
    '# Project State',
    '',
    '**Current Phase:** 3 of 60 (Old Name)',
    '**Status:** Executing Phase 3',
    '**Last Activity:** 2026-06-20',
    '**Completed Phases:** 49',
    '**Total Phases:** 60',
    '**Progress:** 82%',
    'percent: 82',
    '',
  ].join('\n');
  const intent = { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 };

  test('a lower derived count leaves the recorded counter alone', () => {
    const result = transitionCore(projectWideBody(), intent, { clock: fixedClock, roadmapProvider: () => NARROW_ROADMAP });
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '49');
    assert.ok(!result.updated.includes('Completed Phases'), 'a withheld counter is not reported as updated');
  });

  test('the percent and total are not recomputed from a derivation that lost the ratchet', () => {
    const result = transitionCore(projectWideBody(), intent, { clock: fixedClock, roadmapProvider: () => NARROW_ROADMAP });
    assert.strictEqual(stateExtractField(result.content, 'Total Phases'), '60');
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '82%');
    assert.ok(/percent:\s*82/.test(result.content), 'the inline percent token keeps the project-wide value');
  });

  test('a genuinely higher derived count still raises the counter', () => {
    const result = transitionCore(completePhaseBody(), intent, { clock: fixedClock, roadmapProvider: () => ROADMAP_3_OF_5 });
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '3');
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '60%');
  });

  test('an equal derived count is a no-op and keeps the percent consistent', () => {
    const body = completePhaseBody().replace('**Completed Phases:** 2', '**Completed Phases:** 3');
    const result = transitionCore(body, intent, { clock: fixedClock, roadmapProvider: () => ROADMAP_3_OF_5 });
    assert.strictEqual(stateExtractField(result.content, 'Completed Phases'), '3');
    assert.strictEqual(stateExtractField(result.content, 'Progress'), '60%');
  });
});

describe('ADR-1769 Phase 3: completePhase edge cases', () => {
  const deps = { clock: fixedClock, roadmapProvider: () => ROADMAP_3_OF_5 };

  test('falls back to the "Phase:" field when "Current Phase:" is absent (stateReplaceFieldWithFallback)', () => {
    const input = [
      '# Project State',
      '',
      'Phase: 3 of 5',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-20',
      '**Completed Phases:** 2',
      '**Total Phases:** 5',
      '**Progress:** 40%',
      '',
    ].join('\n');
    const result = transitionCore(
      input,
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    const phase = stateExtractField(result.content, 'Phase');
    assert.ok(/^4 of 5/.test(phase || ''), `Phase should advance to "4 of 5"; got ${JSON.stringify(phase)}`);
  });

  test('updates body Status, not the YAML status key, when frontmatter is present (#1255)', () => {
    const input = [
      '---',
      'status: executing',
      'current_phase: "3"',
      '---',
      '',
      '# Project State',
      '',
      '**Current Phase:** 3 of 5',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-20',
      '**Completed Phases:** 2',
      '**Total Phases:** 5',
      '**Progress:** 40%',
      '',
    ].join('\n');
    const result = transitionCore(
      input,
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    // Body Status line must read "Ready to plan".
    const bodyStatus = stateExtractField(result.content, 'Status');
    assert.strictEqual(bodyStatus, 'Ready to plan');
    // Frontmatter must remain a block and keep its YAML keys (not be mangled).
    assert.ok(/^---\r?\n[\s\S]*?\r?\n---/.test(result.content), 'frontmatter block must be preserved');
    const fmLine = result.content.split('\n').find((l) => /^status:/.test(l));
    assert.ok(fmLine && /executing/.test(fmLine), `YAML status key must be untouched; got ${JSON.stringify(fmLine)}`);
  });

  test('when nextPhaseName is absent and Current Phase had no "of total", value is the bare phase number', () => {
    const input = [
      '# Project State',
      '',
      '**Current Phase:** 3',
      '**Status:** Executing Phase 3',
      '**Last Activity:** 2026-06-20',
      '**Completed Phases:** 2',
      '**Total Phases:** 5',
      '**Progress:** 40%',
      '',
    ].join('\n');
    const result = transitionCore(
      input,
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: null, isLastPhase: false, planCount: 3, summaryCount: 3 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Current Phase'), '4');
  });
});

// ADR-1769 Phase 4: plannedPhase + milestoneSwitch

function plannedPhaseBody() {
  return [
    '# Project State',
    '',
    '**Status:** Planning',
    '**Total Plans in Phase:** 0',
    '**Last Activity:** 2026-06-20',
    '**Last Activity Description:** previous planning',
    '',
    '## Current Position',
    '',
    'Phase: 3 (Test Phase) — EXECUTING',
    'Plan: —',
    'Status: Executing Phase 3',
    'Last activity: 2026-06-20 — mid-flight',
    '',
  ].join('\n');
}

describe('ADR-1769 Phase 4: plannedPhase transition — body field updates', () => {
  const deps = { clock: fixedClock };

  test('Status advances to "Ready to execute" when the existing value is a template default (Planning)', () => {
    const result = transitionCore(plannedPhaseBody(), { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'Ready to execute');
    assert.ok(result.updated.includes('Status'));
  });

  test('Total Plans in Phase is set to planCount', () => {
    const result = transitionCore(plannedPhaseBody(), { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '4');
    assert.ok(result.updated.includes('Total Plans in Phase'));
  });

  test('Last Activity is refreshed to clock.today() when the existing value is a date (template default)', () => {
    const result = transitionCore(plannedPhaseBody(), { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Last Activity'), '2026-06-27');
  });

  test('Last Activity Description carries the planning-complete narrative', () => {
    const result = transitionCore(plannedPhaseBody(), { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 }, deps);
    assert.strictEqual(
      stateExtractField(result.content, 'Last Activity Description'),
      'Phase 3 planning complete — 4 plans ready',
    );
  });

  test('Current Position Status + Last activity are updated', () => {
    const result = transitionCore(plannedPhaseBody(), { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 }, deps);
    assert.ok(result.updated.includes('Current Position'),
      `updated should include Current Position; got ${JSON.stringify(result.updated)}`);
    // The Current Position section should now carry the planning-complete narrative.
    assert.ok(/Phase 3 planning complete/.test(result.content));
  });

  test('executor-authored Status is preserved (Knuth invariant — non-template value not overwritten)', () => {
    const custom = plannedPhaseBody().replace('**Status:** Planning', '**Status:** Awaiting human design review');
    const result = transitionCore(custom, { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'Awaiting human design review');
    assert.ok(!result.updated.includes('Status'),
      `Status must not be in updated for an executor-authored value; got ${JSON.stringify(result.updated)}`);
  });

  test('planCount=null leaves Total Plans in Phase untouched', () => {
    const result = transitionCore(plannedPhaseBody(), { kind: 'plannedPhase', phaseNumber: 3, planCount: null }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '0');
    assert.ok(!result.updated.includes('Total Plans in Phase'));
  });

  test('frontmatter is preserved and body Status (not YAML status) is updated (#1255)', () => {
    const input = [
      '---',
      'status: planning',
      '---',
      '',
      '# Project State',
      '',
      '**Status:** Planning',
      '**Total Plans in Phase:** 0',
      '**Last Activity:** 2026-06-20',
      '**Last Activity Description:** prev',
      '',
      '## Current Position',
      '',
      'Status: Executing Phase 3',
      'Last activity: 2026-06-20 — mid',
      '',
    ].join('\n');
    const result = transitionCore(input, { kind: 'plannedPhase', phaseNumber: 3, planCount: 2 }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'Ready to execute');
    assert.ok(/^---\r?\n[\s\S]*?\r?\n---/.test(result.content), 'frontmatter block preserved');
  });
});

describe('ADR-1769 Phase 4: milestoneSwitch transition — milestone reset', () => {
  const deps = { clock: fixedClock };

  function milestoneBody() {
    return [
      '---',
      'gsd_state_version: 1.0',
      'milestone: v1.0',
      'milestone_name: Old Milestone',
      'status: executing',
      'current_phase: "3"',
      'progress:',
      '  total_phases: 5',
      '  completed_phases: 2',
      '  percent: 40',
      '---',
      '',
      '# Project State',
      '',
      '## Current Position',
      '',
      'Phase: 3 — EXECUTING',
      'Plan: 2 of 5',
      'Status: Executing Phase 3',
      'Last activity: 2026-06-20 — mid-flight',
      '',
    ].join('\n');
  }

  test('frontmatter milestone + milestone_name are reset to the new version', () => {
    const result = transitionCore(milestoneBody(), { kind: 'milestoneSwitch', version: 'v2.0', name: 'New Milestone' }, deps);
    const fmLine = (key) => result.content.split('\n').find((l) => new RegExp(`^${key}:`).test(l));
    assert.strictEqual(fmLine('milestone'), 'milestone: v2.0');
    assert.strictEqual(fmLine('milestone_name'), 'milestone_name: New Milestone');
  });

  test('frontmatter status resets to planning and progress resets to zero', () => {
    const result = transitionCore(milestoneBody(), { kind: 'milestoneSwitch', version: 'v2.0', name: 'New Milestone' }, deps);
    assert.strictEqual(result.content.split('\n').find((l) => /^status:/.test(l)), 'status: planning');
    assert.ok(/total_phases:\s*0/.test(result.content), 'total_phases should reset to 0');
    assert.ok(/completed_phases:\s*0/.test(result.content), 'completed_phases should reset to 0');
    assert.ok(/percent:\s*0/.test(result.content), 'percent should reset to 0');
  });

  test('gsd_state_version is preserved across the reset', () => {
    const result = transitionCore(milestoneBody(), { kind: 'milestoneSwitch', version: 'v2.0', name: 'New Milestone' }, deps);
    assert.ok(/gsd_state_version:\s*"?1\.0"?/.test(result.content), 'gsd_state_version must be preserved');
  });

  test('Current Position section is reset to "Not started (defining requirements)"', () => {
    const result = transitionCore(milestoneBody(), { kind: 'milestoneSwitch', version: 'v2.0', name: 'New Milestone' }, deps);
    assert.ok(/Phase: Not started \(defining requirements\)/.test(result.content));
    assert.ok(/Status: Defining requirements/.test(result.content));
    assert.ok(new RegExp(`Last activity: 2026-06-27 — Milestone v2.0 started`).test(result.content));
  });

  test('Accumulated Context / body content outside Current Position is preserved', () => {
    const input = milestoneBody() +
      '\n## Accumulated Context\n\n- An important decision we must keep.\n';
    const result = transitionCore(input, { kind: 'milestoneSwitch', version: 'v2.0', name: 'New Milestone' }, deps);
    assert.ok(/An important decision we must keep/.test(result.content),
      'Accumulated Context must survive the milestone reset');
  });

  test('blank name falls back to the "milestone" placeholder', () => {
    const result = transitionCore(milestoneBody(), { kind: 'milestoneSwitch', version: 'v2.0', name: '' }, deps);
    assert.strictEqual(
      result.content.split('\n').find((l) => /^milestone_name:/.test(l)),
      'milestone_name: milestone',
    );
  });
});

// ADR-1769 Phase 5: milestoneComplete

describe('ADR-1769 Phase 5: milestoneComplete transition — closure write', () => {
  const deps = { clock: fixedClock };
  const intent = { kind: 'milestoneComplete', version: 'v1.0', nextMilestoneCommand: '/gsd:new-milestone' };

  function preCloseBody() {
    return [
      '# Project State',
      '',
      '**Status:** Executing Phase 5',
      '**Last Activity:** 2026-06-20',
      '**Last Activity Description:** mid-flight',
      '',
      '## Current Position',
      '',
      'Phase: 5 — EXECUTING',
      'Plan: 2 of 3',
      'Status: Executing Phase 5',
      'Last activity: 2026-06-20 — running',
      '',
      '## Operator Next Steps',
      '',
      '- Re-run /gsd:complete-milestone v1.0',
      '',
    ].join('\n');
  }

  test('Status becomes "<version> milestone complete"', () => {
    const result = transitionCore(preCloseBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'v1.0 milestone complete');
    assert.ok(result.updated.includes('Status'));
  });

  test('Last Activity is refreshed to clock.today()', () => {
    const result = transitionCore(preCloseBody(), intent, deps);
    assert.strictEqual(stateExtractField(result.content, 'Last Activity'), '2026-06-27');
  });

  test('Last Activity Description carries the archived narrative', () => {
    const result = transitionCore(preCloseBody(), intent, deps);
    assert.strictEqual(
      stateExtractField(result.content, 'Last Activity Description'),
      'v1.0 milestone completed and archived',
    );
  });

  test('Current Position resets to "Awaiting next milestone" with archived narrative', () => {
    const result = transitionCore(preCloseBody(), intent, deps);
    assert.ok(/Phase: Milestone v1\.0 complete/.test(result.content));
    assert.ok(/Status: Awaiting next milestone/.test(result.content));
    assert.ok(/Last activity: 2026-06-27 — Milestone v1\.0 completed and archived/.test(result.content));
    assert.ok(result.updated.includes('Current Position'));
  });

  test('Operator Next Steps is rewritten to point at the next-milestone command', () => {
    const result = transitionCore(preCloseBody(), intent, deps);
    assert.ok(/## Operator Next Steps/.test(result.content));
    assert.ok(/- Start the next milestone with \/gsd:new-milestone/.test(result.content));
    // The stale prior instruction must be gone.
    assert.ok(!/Re-run \/gsd:complete-milestone/.test(result.content),
      'stale Operator Next Steps tail must be replaced');
  });

  test('#2245 F7: CRLF blank line after a reset heading is preserved (byte-parity with LF)', () => {
    // resetSectionVerbatim's post-heading blank-swallow loop recognised only
    // a bare `\n` — on a CRLF document, a `\r\n` blank line right after the
    // heading fell into the DISCARDED span instead of the kept prefix,
    // silently dropping one blank line relative to the LF-equivalent output.
    const lfResult = transitionCore(preCloseBody(), intent, deps);
    const crlfResult = transitionCore(preCloseBody().replace(/\n/g, '\r\n'), intent, deps);

    assert.strictEqual(
      crlfResult.content.replace(/\r\n/g, '\n'),
      lfResult.content,
      'CRLF output, normalized back to LF, must match the LF output byte-for-byte',
    );
  });

  test('Operator Next Steps section is inserted when absent', () => {
    const input = [
      '# Project State',
      '',
      '**Status:** Executing Phase 5',
      '**Last Activity:** 2026-06-20',
      '**Last Activity Description:** mid',
      '',
      '## Current Position',
      '',
      'Phase: 5 — EXECUTING',
      'Status: Executing Phase 5',
      '',
    ].join('\n');
    const result = transitionCore(input, intent, deps);
    assert.ok(/## Operator Next Steps/.test(result.content));
    assert.ok(/- Start the next milestone with \/gsd:new-milestone/.test(result.content));
  });

  test('Current Position section is inserted when absent', () => {
    const input = '# Project State\n\n**Status:** Executing\n**Last Activity:** 2026-06-20\n';
    const result = transitionCore(input, intent, deps);
    assert.ok(/## Current Position/.test(result.content));
    assert.ok(/Status: Awaiting next milestone/.test(result.content));
  });

  test('frontmatter is preserved across the closure write (#1255)', () => {
    const input = [
      '---',
      'status: executing',
      'milestone: v1.0',
      '---',
      '',
      '# Project State',
      '',
      '**Status:** Executing Phase 5',
      '**Last Activity:** 2026-06-20',
      '**Last Activity Description:** mid',
      '',
      '## Current Position',
      '',
      'Phase: 5 — EXECUTING',
      'Status: Executing Phase 5',
      '',
    ].join('\n');
    const result = transitionCore(input, intent, deps);
    // Body Status must be the closure value, not the YAML status key.
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'v1.0 milestone complete');
    assert.ok(/^---\r?\n[\s\S]*?\r?\n---/.test(result.content), 'frontmatter block preserved');
    assert.ok(/^milestone: v1\.0/m.test(result.content), 'frontmatter milestone preserved');
  });
});

// ADR-1769 Phase 6: patch

describe('ADR-1769 Phase 6: patch transition — field updates', () => {
  const deps = { clock: fixedClock };

  test('applies each patched field and reports the updated set', () => {
    const input = [
      '# Project State',
      '',
      '**Status:** Planning',
      '**Current Plan:** 2',
      '**Total Plans in Phase:** 5',
      '',
    ].join('\n');
    const result = transitionCore(
      input,
      { kind: 'patch', patches: { Status: 'Paused', 'Current Plan': '3' } },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'Paused');
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '3');
    assert.deepStrictEqual(result.data && result.data.updated, ['Status', 'Current Plan']);
  });

  test('reports failed fields (no matching field in content)', () => {
    const input = '# Project State\n\n**Status:** Planning\n';
    const result = transitionCore(
      input,
      { kind: 'patch', patches: { Status: 'Paused', Nonexistent: 'x' } },
      deps,
    );
    assert.deepStrictEqual(result.data && result.data.updated, ['Status']);
    assert.deepStrictEqual(result.data && result.data.failed, ['Nonexistent']);
  });

  test('leaves content unchanged when no patch matches (no-op)', () => {
    const input = '# Project State\n\n**Status:** Planning\n';
    const result = transitionCore(input, { kind: 'patch', patches: { Nonexistent: 'x' } }, deps);
    assert.strictEqual(result.content, input);
    assert.deepStrictEqual(result.data && result.data.updated, []);
    assert.deepStrictEqual(result.data && result.data.failed, ['Nonexistent']);
  });

  // ADR-3408 §8.3(b) / #3469: STALE as of this phase — patch now strips
  // frontmatter FIRST (matching updateCore), so a lowercase frontmatter key
  // like `stopped_at` can no longer reach the YAML block through this path.
  // The old assertion here ("patch operates on the full content... a
  // lowercase frontmatter key is matched and replaced") is the exact bypass
  // ADR-3408 §8.3(b) closes: it let an arbitrary caller-supplied patch key
  // rewrite YAML frontmatter outside FIELD_CLASSIFICATION, undetected by the
  // write-seam guard's Axis 2 (every step called an owner). See the Matrix D
  // section below for the corrected contract.
  test('patching a frontmatter-shaped key no longer reaches the YAML line (ADR-3408 §8.3(b) / #3469)', () => {
    const input = ['---', 'status: executing', 'stopped_at: 2026-01-01', '---', '', '# State', ''].join('\n');
    const result = transitionCore(input, { kind: 'patch', patches: { stopped_at: '2026-06-27' } }, deps);
    assert.ok(!/^stopped_at: 2026-06-27$/m.test(result.content), 'YAML stopped_at must NOT be patched directly');
    assert.ok(/^stopped_at: 2026-01-01$/m.test(result.content), 'YAML stopped_at must survive unchanged');
    assert.deepStrictEqual(result.data && result.data.updated, []);
    assert.deepStrictEqual(result.data && result.data.failed, ['stopped_at']);
  });

  // #5007 (Phase 6 / ADR-4910 amendment): `patchCore`'s `field`/`value` pair
  // is fully caller-supplied at runtime (Record<string, string>) — it can
  // target ANY body field, bold or plain, with ANY value, including one
  // containing the PlanningDoc boldField grammar's own trailing-separator
  // token (` — `). Before the `setFieldValue` widening, a patch value
  // shaped like this reaching a genuinely BOLD field would have been
  // silently dropped (stateReplaceField's migrated bold branch found the
  // field, staged the write, and setFieldValue's default round-trip check
  // refused it — reported as `failed`, exactly as if no field existed).
  // This pins the fix: the write now succeeds byte-for-byte.
  test('#5007: patching a bold field with a value containing the trailing separator succeeds (was silently dropped pre-widening)', () => {
    const input = ['# State', '', '**Core value:** Something else', ''].join('\n');
    const result = transitionCore(
      input,
      { kind: 'patch', patches: { 'Core value': 'Ship the seam — narrow, not delete the guard' } },
      deps,
    );
    assert.deepStrictEqual(result.data && result.data.updated, ['Core value']);
    assert.deepStrictEqual(result.data && result.data.failed, []);
    assert.strictEqual(
      stateExtractField(result.content, 'Core value'),
      'Ship the seam — narrow, not delete the guard',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-3408 §8.3(b) Matrix D (#3469): patchCore strips frontmatter first,
// matching updateCore — closes Phase 1's declared known gap (a
// frontmatter-shaped patch key could rewrite the YAML block outside
// FIELD_CLASSIFICATION). Test matrix: .gsd/phase/refactor-3469-one-write-seam/50-test-matrix.md
// ─────────────────────────────────────────────────────────────────────────────

describe('ADR-3408 §8.3(b) Matrix D: patchCore strips frontmatter first (#3469)', () => {
  const deps = { clock: fixedClock };

  // D1: a frontmatter-shaped key (snake_case, no Title-Case body counterpart)
  // can never match — patch is body-only now, so the write "routes through
  // the seam": a frontmatter change can only happen via FIELD_CLASSIFICATION's
  // own preservation/sync machinery, never via a direct patch bypass.
  test('D1: a frontmatter-shaped key (current_phase) is reported failed, and the frontmatter is untouched', () => {
    const input = [
      '---',
      'current_phase: "3"',
      '---',
      '',
      '# State',
      '',
      '## Current Position',
      '',
      'Phase: 3 (alpha)',
      '',
    ].join('\n');
    const result = transitionCore(input, { kind: 'patch', patches: { current_phase: '9' } }, deps);
    assert.deepStrictEqual(result.data && result.data.updated, []);
    assert.deepStrictEqual(result.data && result.data.failed, ['current_phase']);
    assert.ok(/^current_phase: "3"$/m.test(result.content), 'frontmatter current_phase must be unchanged');
    assert.strictEqual(result.content, input, 'no-op: content returned verbatim when nothing in the body matched');
  });

  // D2: a body-shaped key (Title-Case) is the legitimate case and is
  // unaffected by the strip-first fix — it was always matched against the
  // body, and still is.
  test('D2: a body-shaped key (Status) still updates the body — the legitimate, unaffected case', () => {
    const input = ['---', 'status: executing', '---', '', '# State', '', '**Status:** Planning', ''].join('\n');
    const result = transitionCore(input, { kind: 'patch', patches: { Status: 'Paused' } }, deps);
    assert.deepStrictEqual(result.data && result.data.updated, ['Status']);
    assert.deepStrictEqual(result.data && result.data.failed, []);
    assert.ok(result.content.includes('**Status:** Paused'), 'body Status must be updated');
    assert.ok(/^status: executing$/m.test(result.content), 'frontmatter status is untouched by patchCore itself');
  });

  // D3 (boundary, extend #3351 variants A/B): a display-cased key matching
  // the body field succeeds; the SAME field's lower-cased/frontmatter-shaped
  // spelling fails — same content, two spellings, two outcomes.
  test('D3: display-cased "Current Phase" succeeds; lower-cased "current_phase" fails, on the same content', () => {
    const input = [
      '---',
      'current_phase: "1"',
      '---',
      '',
      '# State',
      '',
      '**Current Phase:** 1',
      '',
    ].join('\n');
    const displayCased = transitionCore(input, { kind: 'patch', patches: { 'Current Phase': '2' } }, deps);
    assert.deepStrictEqual(displayCased.data && displayCased.data.updated, ['Current Phase']);
    assert.ok(displayCased.content.includes('**Current Phase:** 2'));

    const lowerCased = transitionCore(input, { kind: 'patch', patches: { current_phase: '2' } }, deps);
    assert.deepStrictEqual(lowerCased.data && lowerCased.data.updated, []);
    assert.deepStrictEqual(lowerCased.data && lowerCased.data.failed, ['current_phase']);
  });

  // D4 (hostile): a key that is simultaneously frontmatter-shaped AND
  // case-insensitively matches a body field (stateReplaceField's `^field:`
  // pattern is case-insensitive) — the body is the ONE deterministic winner,
  // asserted explicitly, because frontmatter is stripped out of the matching
  // surface before any pattern ever runs.
  test('D4: a key matching both a frontmatter key and a body field — body wins deterministically, frontmatter inert', () => {
    const input = ['---', 'status: executing', '---', '', '# State', '', '**Status:** In progress', ''].join('\n');
    const result = transitionCore(input, { kind: 'patch', patches: { status: 'Aborted' } }, deps);
    assert.deepStrictEqual(result.data && result.data.updated, ['status']);
    assert.ok(result.content.includes('**Status:** Aborted'), 'body Status must be the one that changed');
    assert.ok(/^status: executing$/m.test(result.content), 'frontmatter status key must never be touched by patchCore');
  });

  // D5 (boundary, extend): an empty patch is a true no-op — no write, both
  // report arrays empty.
  test('D5: an empty patch {} is a no-op — content returned verbatim, both arrays empty', () => {
    const input = '# State\n\n**Status:** Planning\n';
    const result = transitionCore(input, { kind: 'patch', patches: {} }, deps);
    assert.strictEqual(result.content, input);
    assert.deepStrictEqual(result.data && result.data.updated, []);
    assert.deepStrictEqual(result.data && result.data.failed, []);
  });

  // D6 (hostile): __proto__ / constructor as patch keys must not pollute
  // Object.prototype. `intent.patches` is built via JSON.parse (the shape a
  // real `state.patch` JSON payload takes) specifically because object-
  // literal syntax special-cases `__proto__` — JSON.parse does not, and is
  // the classic prototype-pollution vector this test must exercise for real.
  test('D6: __proto__ / constructor patch keys do not pollute Object.prototype', () => {
    const patches = JSON.parse('{"__proto__":"evil","constructor":"evil2"}');
    const input = '# State\n\n**Status:** Planning\n';
    const result = transitionCore(input, { kind: 'patch', patches }, deps);

    // Object.prototype itself must be untouched.
    assert.strictEqual(Object.getPrototypeOf({}), Object.prototype);
    assert.strictEqual(({}).polluted, undefined);
    assert.strictEqual(typeof ({}).constructor, 'function');

    // Behaves like any other unmatched field — no body line named
    // `__proto__` or `constructor` exists, so both are reported failed.
    assert.deepStrictEqual((result.data && result.data.updated) || [], []);
    assert.deepStrictEqual((result.data && result.data.failed || []).sort(), ['__proto__', 'constructor']);
    assert.strictEqual(result.content, input);
  });

  // D7 (independence, extend): updateCore strips frontmatter first — the correct
  // shape patchCore now matches — so a frontmatter-shaped `field` cannot reach
  // the YAML block by text replacement.
  //
  // NARROWED BY #3699, deliberately. The original assertion was "a
  // frontmatter-shaped field can NEVER reach the YAML block", which was a true
  // characterisation of updateCore when this test was written as an independence
  // guard for #3469 — but it is broader than the rule ADR-3408 actually states.
  // §8.3(b)'s invariant is "no transition core calls `stateReplaceField` on
  // unstripped content" (ADR-3408 line 318), and #3699's repair path honours it:
  // it strips frontmatter, edits the PARSED object, and re-serialises via
  // `reconstructFrontmatter` — it never runs the body-field text replacer over
  // YAML, which is the dangerous shape the rule exists to forbid.
  //
  // So the invariant is re-pinned here at the ADR's actual boundary, in both
  // directions, rather than deleted.
  test('D7: a frontmatter-shaped field cannot reach the YAML block while a body source exists', () => {
    // The body carries `Current Phase`, so the body IS the writable route and
    // the frontmatter key must be refused exactly as before.
    const input = [
      '---', 'current_phase: "3"', '---', '',
      '# State', '', '**Current Phase:** 3', '**Status:** Planning', '',
    ].join('\n');
    const result = transitionCore(input, { kind: 'update', field: 'current_phase', value: '9' }, deps);
    assert.strictEqual(result.content, input, 'no write may occur through the frontmatter key');
    assert.strictEqual(result.data && result.data.updated, false);
    assert.ok(/^current_phase: "3"$/m.test(result.content));
  });

  test('D7b: the #3699 repair path is the ONLY way frontmatter is written, and it never text-replaces over YAML', () => {
    // Body source absent — the case-D repair shape. The write is permitted here,
    // and `updated` is the field name rather than `false`.
    const input = ['---', 'current_phase: "3"', '---', '', '# State', '', '**Status:** Planning', ''].join('\n');
    const result = transitionCore(input, { kind: 'update', field: 'current_phase', value: '9' }, deps);

    assert.strictEqual(result.data && result.data.updated, true);
    assert.strictEqual(result.data && result.data.wroteFrontmatter, true, 'the repair path must announce itself');
    assert.ok(/^current_phase: 9$/m.test(result.content), 'the frontmatter key carries the new value');

    // ADR-3408 §8.3(b) still holds: the body is untouched and the frontmatter
    // block was REBUILT from the parsed object, not text-patched in place. A
    // `stateReplaceField` pass over unstripped content would have left the rest
    // of the document's frontmatter formatting alone; re-serialisation is what
    // proves the parsed-object route was taken.
    assert.ok(result.content.includes('**Status:** Planning'), 'the body must be untouched');
    assert.ok(!/current_phase: "9"/.test(result.content), 'the value went through the YAML serialiser, not a text splice');
  });
});

// ADR-1769 Phase 7: update, prune, sync

describe('ADR-1769 Phase 7: update transition — single body field', () => {
  const deps = { clock: fixedClock };

  test('replaces a body field and reports updated:true', () => {
    const input = '# Project State\n\n**Status:** Planning\n**Current Plan:** 2\n';
    const result = transitionCore(input, { kind: 'update', field: 'Current Plan', value: '3' }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Current Plan'), '3');
    assert.strictEqual(result.data && result.data.updated, true);
  });

  test('reports updated:false when the field is absent', () => {
    const input = '# Project State\n\n**Status:** Planning\n';
    const result = transitionCore(input, { kind: 'update', field: 'Nonexistent', value: 'x' }, deps);
    assert.strictEqual(result.content, input);
    assert.strictEqual(result.data && result.data.updated, false);
  });

  test('preserves frontmatter across the body update', () => {
    const input = ['---', 'status: planning', '---', '', '# State', '', '**Status:** Planning', ''].join('\n');
    const result = transitionCore(input, { kind: 'update', field: 'Status', value: 'Paused' }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Status'), 'Paused');
    assert.ok(/^---\r?\n[\s\S]*?\r?\n---/.test(result.content));
  });
});

describe('ADR-1769 Phase 7: prune transition — section pruning', () => {
  const deps = { clock: fixedClock };

  test('archives Decisions entries at or below the cutoff phase', () => {
    const input = [
      '# Session State',
      '',
      '## Decisions',
      '',
      '- [Phase 1]: Old',
      '- [Phase 3]: Older',
      '- [Phase 9]: Recent',
      '',
    ].join('\n');
    const result = transitionCore(input, { kind: 'prune', cutoff: 7 }, deps);
    const archived = (result.data && result.data.archivedSections) || [];
    assert.strictEqual(result.content.includes('[Phase 1]: Old'), false);
    assert.strictEqual(result.content.includes('[Phase 3]: Older'), false);
    assert.ok(result.content.includes('[Phase 9]: Recent'));
    const decisions = archived.find((s) => s.section === 'Decisions');
    assert.ok(decisions, 'Decisions archive entry must exist');
    assert.strictEqual(decisions.count, 2);
  });

  test('archives Performance Metrics table rows at or below the cutoff', () => {
    const input = [
      '# State',
      '',
      '## Performance Metrics',
      '',
      '| Phase | Plans | Total | Avg/Plan |',
      '| --- | --- | --- | --- |',
      '| 1 | 4 | 8 | 2 |',
      '| 9 | 2 | 4 | 2 |',
      '',
    ].join('\n');
    const result = transitionCore(input, { kind: 'prune', cutoff: 7 }, deps);
    assert.ok(result.content.includes('| 9 | 2 | 4 | 2 |'), 'phase-9 row must remain');
    assert.strictEqual(result.content.includes('| 1 | 4 | 8 | 2 |'), false, 'phase-1 row must be archived');
    assert.ok(result.content.includes('| Phase | Plans |'), 'header row preserved');
  });

  test('no-op when nothing is old enough (totalPruned === 0)', () => {
    const input = '# State\n\n## Decisions\n\n- [Phase 9]: Recent\n';
    const result = transitionCore(input, { kind: 'prune', cutoff: 7 }, deps);
    assert.strictEqual(result.content, input);
    assert.strictEqual((result.data && result.data.totalPruned) || 0, 0);
  });
});

describe('ADR-1769 Phase 7: sync transition — body writes + #1761', () => {
  const deps = { clock: fixedClock };

  test('updates Total Plans in Phase + Progress bar + Last Activity when bounded', () => {
    const input = [
      '# Project State',
      '',
      '**Total Plans in Phase:** 2',
      '**Last Activity:** 2026-06-20',
      '**Progress:** [████░░░░░░] 40%',
      '',
    ].join('\n');
    const result = transitionCore(
      input,
      { kind: 'sync', totalPlansInPhase: 5, percent: 60 },
      deps,
    );
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '5');
    assert.strictEqual(stateExtractField(result.content, 'Last Activity'), '2026-06-27');
    assert.ok(/\[██████░░░░\] 60%/.test(result.content), 'Progress bar must be 60%');
  });

  test('#1761: leaves Progress untouched when percent is null (milestone unbounded)', () => {
    const input = [
      '# Project State',
      '',
      '**Total Plans in Phase:** 2',
      '**Last Activity:** 2026-06-20',
      '**Progress:** [█████░░░░░] 50%',
      '',
    ].join('\n');
    const result = transitionCore(
      input,
      { kind: 'sync', totalPlansInPhase: 5, percent: null },
      deps,
    );
    // Total Plans + Last Activity still advance; Progress bar is left untouched.
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '5');
    assert.ok(/\[█████░░░░░\] 50%/.test(result.content), 'Progress bar must be unchanged when percent is null');
  });

  test('skips Total Plans write when totalPlansInPhase is null', () => {
    const input = '# Project State\n\n**Total Plans in Phase:** 2\n**Progress:** 40%\n';
    const result = transitionCore(input, { kind: 'sync', totalPlansInPhase: null, percent: null }, deps);
    assert.strictEqual(stateExtractField(result.content, 'Total Plans in Phase'), '2');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-1769 #1796: applyStatePreservation — table-driven post-sync consolidation
//
// Path A ("finish the consolidation"): the post-sync preservation block that
// lived inline in readModifyWriteStateMd (state.cts) is absorbed into the
// Transition Module as a pure, field-classification-table-driven function.
// Every preserved field (progress, status, stopped_at, current_phase_name) is
// governed by its FIELD_CLASSIFICATION row — one policy source, not three
// drifting encodings. Behavior is identical to the pre-consolidation block;
// these tests pin the table-driven contract. See issue #1796.
// ─────────────────────────────────────────────────────────────────────────────

describe('ADR-1769 #1796: applyStatePreservation — table-driven post-sync consolidation', () => {
  // Shared no-op deltas for tests that only exercise one field. #3468 folded
  // the three dedicated status/stopped_at/current_phase_name parameter pairs
  // into the single bodyDeltas channel every preserve-when-unchanged row now
  // uses — `neutralBodyDeltas()` (defined below, hoisted) wires every such
  // row to an "unchanged this write" delta so a test exercising ONE field
  // (e.g. progress) never trips the §8.2 unwired-row throw for another.
  const untouched = { bodyDeltas: neutralBodyDeltas() };

  test('progress: restores curated block when table=preserve-always and transition is not re-deriving (!resync)', () => {
    // Default behavior: wholesale curated restore. #3242 Bug A protection.
    const curated = { progress: { total_phases: 4, completed_phases: 3, percent: 75 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        ...untouched,
      }),
      postFm: { progress: { total_phases: 5, completed_phases: 0, percent: 0 } }  // disk-derived clobber,
    });
    assert.deepEqual(r.postFm.progress, { total_phases: 4, completed_phases: 3, percent: 75 });
    assert.equal(r.mutated, true);
  });

  test('#2440: deriveProgressKeys=true — total_plans takes derived value under !resync', () => {
    // The cmdStatePlannedPhase caller opts in via deriveProgressKeys. total_plans
    // and total_phases take the derived (post-sync) value; completed_plans and
    // completed_phases keep curated protection.
    const curated = { progress: { total_plans: 50, completed_plans: 50, total_phases: 2, completed_phases: 1, percent: 100 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        deriveProgressKeys: true,
        ...untouched,
      }),
      postFm: { progress: { total_plans: 64, completed_plans: 49, total_phases: 2, completed_phases: 1, percent: 77 } },
    });
    assert.equal(r.postFm.progress.total_plans, 64,
      'total_plans must take derived value (64) when deriveProgressKeys=true (#2440)');
    assert.equal(r.postFm.progress.completed_plans, 50,
      'completed_plans must keep curated value (50 > 49 triggers ratchet)');
    assert.equal(r.postFm.progress.total_phases, 2,
      'total_phases takes derived value (same as curated here — identity)');
    assert.equal(r.mutated, true);
  });

  test('#2440 boundary: deriveProgressKeys=true, total_plans derived == curated → identity', () => {
    const curated = { progress: { total_plans: 64, completed_plans: 49 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        deriveProgressKeys: true,
        ...untouched,
      }),
      postFm: { progress: { total_plans: 64, completed_plans: 49, percent: 77 } },
    });
    assert.equal(r.postFm.progress.total_plans, 64,
      'total_plans equality → derived value (identity)');
  });

  test('#2969: deriveProgressKeys=true — completed_plans ratchets UP when disk count exceeds curated (gap-closure plans completed)', () => {
    // Gap-closure scenario: a phase had 50 plans all summarized (completed_plans: 50),
    // then 4 gap-closure plans were added (total_plans -> 54) and all 4 got SUMMARYs.
    // Disk scan now counts 54 summaries. The curated completed_plans (50) must
    // ratchet UP to the derived value (54), not stay pinned at 50 — otherwise
    // completed_plans < total_plans forever even though every plan is summarized.
    // One phase, all of whose plans are summarized: the phase fraction is 1/1, so the written percent
    // is the plan fraction alone. (The fixture used to say 1 of 2 phases beside a derived 100%, a block
    // that no counters produce; #5619 makes percent follow the counters written.)
    const curated = { progress: { total_plans: 54, completed_plans: 50, total_phases: 1, completed_phases: 1, percent: 93 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        deriveProgressKeys: true,
        ...untouched,
      }),
      postFm: { progress: { total_plans: 54, completed_plans: 54, total_phases: 1, completed_phases: 1, percent: 100 } },
    });
    assert.equal(r.postFm.progress.total_plans, 54, 'total_plans takes derived value');
    assert.equal(r.postFm.progress.completed_plans, 54,
      'completed_plans must ratchet UP to derived (54 > curated 50 — gap-closure plans completed) (#2969)');
    assert.equal(r.postFm.progress.percent, 100,
      'percent must reflect the true completion fraction (54/54) (#2969)');
  });

  test('#2969 ratchet-down protection: deriveProgressKeys=true keeps curated when disk count < curated', () => {
    // The ratchet must only go UP. If the disk count is somehow LOWER than
    // curated (e.g. a SUMMARY was deleted), keep the curated value — do not
    // derive downward. (#3242 curated-progress protection, scoped to deriveProgressKeys.)
    const curated = { progress: { total_plans: 54, completed_plans: 50, percent: 93 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        deriveProgressKeys: true,
        ...untouched,
      }),
      postFm: { progress: { total_plans: 54, completed_plans: 47, percent: 87 } },
    });
    assert.equal(r.postFm.progress.completed_plans, 50,
      'completed_plans must NOT derive downward (47 < curated 50) — ratchet-up only (#2969/#3242)');
  });

  test('#2969 body-only write protection: deriveProgressKeys absent keeps wholesale restore', () => {
    // state.update/patch (no deriveProgressKeys flag) must keep the full #3242
    // wholesale curated restore — completed_plans never moves for a body-only edit.
    const curated = { progress: { total_plans: 54, completed_plans: 50, percent: 93 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false, // deriveProgressKeys NOT set — body-only write path
        ...untouched,
      }),
      postFm: { progress: { total_plans: 54, completed_plans: 54, percent: 100 } },
    });
    assert.equal(r.postFm.progress.completed_plans, 50,
      'body-only write must keep curated completed_plans (no deriveProgressKeys) (#2969/#3242)');
  });

  test('progress: NOT restored when transition re-derives from disk (resync=true) — sync/advancePlan/completePhase path', () => {
    const recomputed = { progress: { total_phases: 5, completed_phases: 1, percent: 20 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: {},
        resync: true,
        ...untouched,
      }),
      postFm: { ...recomputed },
    });
    assert.deepEqual(r.postFm.progress, { total_phases: 5, completed_phases: 1, percent: 20 });
    assert.equal(r.mutated, false);
  });

  test('status: preserves when body Status source is unchanged (preserve-when-unchanged) and snapshot holds a real status', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { status: 'completed' },
        resync: true,
        bodyDeltas: { ...neutralBodyDeltas(), status: { pre: 'Executing Phase 3', post: 'Executing Phase 3' } },
      }),
      postFm: { status: 'verifying' },
    });
    assert.equal(r.postFm.status, 'completed');
    assert.equal(r.mutated, true);
  });

  test('status: does NOT preserve when the body Status source line changed this write', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { status: 'completed' },
        resync: true,
        bodyDeltas: { ...neutralBodyDeltas(), status: { pre: 'Executing Phase 3', post: 'Completed Phase 3' } },
      }),
      postFm: { status: 'verifying' },
    });
    assert.equal(r.postFm.status, 'verifying');
    assert.equal(r.mutated, false);
  });

  test('current_phase_name: preserves curated value when body Phase source unchanged (preserve-when-unchanged, #3468 reclassified)', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_phase_name: 'curated-name' },
        resync: true,
        bodyDeltas: { ...neutralBodyDeltas(), current_phase_name: { pre: '3', post: '3' } },
      }),
      postFm: { current_phase_name: 'wrong-parenthetical-harvest' },
    });
    assert.equal(r.postFm.current_phase_name, 'curated-name');
    assert.equal(r.mutated, true);
  });

  test('returns mutated=false and untouched postFm when no preservation rule applies', () => {
    const postFm = { status: 'executing', progress: { percent: 10 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: {},
        resync: true,
        ...untouched,
      }),
      postFm: postFm,
    });
    assert.equal(r.mutated, false);
    assert.deepEqual(r.postFm, { status: 'executing', progress: { percent: 10 } });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3258: every FIELD_CLASSIFICATION row declaring a preservation policy must be
// honored by applyStatePreservation (the table-consuming pass). The table's own
// docstring promises "a policy change is a one-row table edit" — this invariant
// proves it: for every non-`derive` row, a minimal input where the
// declared policy would restore the snapshot value DOES restore it. Adding a
// new preservation row without an implementation branch makes this fail.
//
// Written FIRST and RED before the fix. Before the fix this fails for six rows:
// last_activity_desc, paused_at, current_phase, current_plan (preserve-when-
// unchanged, only approximated by the weaker #905 absent-fallback) and
// milestone, milestone_name (preserve-if-placeholder, enforced only by the
// #948/#2135 guard in syncStateFrontmatter). See issue #3258.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3258: applyStatePreservation honors every declared preservation row', () => {
  // Universal "body source unchanged this write" deltas. Every
  // preserve-when-unchanged probe reuses these so the delta condition (pre ===
  // post) is satisfied and the only variable is whether the branch exists.
  // #3468: current_phase_name folded into this same bodyDeltas channel
  // (reclassified from preserve-always to preserve-when-unchanged) — every
  // preserve-when-unchanged row must be present here or the §8.2 throw fires
  // for whichever row a probe does not itself supply.
  const SAME = { pre: 'unchanged-source', post: 'unchanged-source' };
  const unchangedBodyDeltas = {
    status: SAME,
    stopped_at: SAME,
    current_phase_name: SAME,
    paused_at: SAME,
    current_phase: SAME,
    current_plan: SAME,
    last_activity_desc: SAME,
  };

  // Per-policy probe. Returns whether applyStatePreservation restored the
  // field's snapshot value under an input crafted so the declared policy fires.
  function honored(field) {
    const cls = getFieldClassification(field);
    if (!cls) return false;
    const policy = cls.preservation;
    if (policy === 'derive') return true; // not a preservation policy

    const GOOD = 'preserved-by-table';
    const BAD = 'clobbered-by-derive';

    if (policy === 'preserve-always') {
      // Only `progress` carries this policy today (current_phase_name was
      // reclassified to preserve-when-unchanged in #3468 — ADR-3408 §8.1).
      const curated = { progress: { total_phases: 4, completed_phases: 3, percent: 75 } };
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: curated,
          resync: false,
          bodyDeltas: unchangedBodyDeltas,
        }),
        postFm: { progress: { total_phases: 5, completed_phases: 0, percent: 0 } },
      });
      return JSON.stringify(r.postFm.progress) === JSON.stringify(curated.progress);
    }

    if (policy === 'preserve-when-unchanged') {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { [field]: GOOD },
          resync: true,
          bodyDeltas: unchangedBodyDeltas,
        }),
        postFm: { [field]: BAD },
      });
      return r.postFm[field] === GOOD;
    }

    if (policy === 'preserve-if-placeholder') {
      // Derived name is the placeholder 'milestone'; snapshot holds a real
      // name+version. Mirrors the #948/#2135 contract: name restored to the
      // curated snapshot, version restored alongside it.
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { milestone: GOOD, milestone_name: GOOD },
          resync: true,
          bodyDeltas: unchangedBodyDeltas,
        }),
        postFm: { milestone: 'derived-version', milestone_name: 'milestone' },
      });
      return r.postFm[field] === GOOD;
    }

    return false;
  }

  test('every non-derive preservation row is honored (the one-row-table-edit contract)', () => {
    const expected = [];
    for (const [field, cls] of Object.entries(FIELD_CLASSIFICATION)) {
      if (cls.preservation !== 'derive') {
        expected.push(field);
      }
    }
    const missing = expected.filter((f) => !honored(f));
    assert.deepEqual(
      missing,
      [],
      `applyStatePreservation does not honor these declared preservation rows (expected every ` +
        `non-derive row to restore its snapshot value): ${JSON.stringify(missing)}. ` +
        `Add a branch per ADR-1769 §4 so the table is the single policy source (#3258).`,
    );
  });

  const lastActivityDescChangedDeltas = {
    status: { pre: 'x', post: 'x' },
    stopped_at: { pre: 'x', post: 'x' },
    current_phase_name: { pre: 'x', post: 'x' },
    paused_at: { pre: 'x', post: 'x' },
    current_phase: { pre: 'x', post: 'x' },
    current_plan: { pre: 'x', post: 'x' },
    last_activity_desc: { pre: 'old description', post: 'new description from transition' }, // changed
  };

  test('a preserve-when-unchanged row with no wired bodyDeltas entry THROWS (ADR-3408 §8.2 — #3468 tightened from the pre-#3468 silent skip)', () => {
    // Pre-#3468 this row was a "sentinel" proving a missing implementation was
    // merely NOT restored (a silent `continue`). ADR-3408 §8.2 requires the
    // stronger invariant: an internal invariant violation — a declared row
    // the caller forgot to wire via bodyDeltas — THROWS with a structured
    // error, never a silent no-op indistinguishable from a correct skip.
    assert.throws(
      () => applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { current_plan: 'preserved-by-table' },
          resync: true,
          bodyDeltas: {},
        }),
        postFm: { current_plan: 'derived' },
      }),
      (err) => {
        assert.strictEqual(err.code, 'STATE_PRESERVATION_UNWIRED_ROW');
        assert.strictEqual(err.field, 'current_phase',
          'current_phase is the first preserve-when-unchanged field in FIELD_CLASSIFICATION\'s ' +
          'iteration order, so it is the field named by the throw when bodyDeltas is empty');
        return true;
      },
    );
  });

  // Per-field restore tests (clearer failure messages than the set-equality
  // invariant alone, and they document each row's declared semantics).

  test('last_activity_desc: preserve-when-unchanged restores snapshot when body source unchanged', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { last_activity_desc: 'authoritative description' },
        resync: true,
        bodyDeltas: { ...unchangedBodyDeltas },
      }),
      postFm: { last_activity_desc: 'stale derived description' },
    });
    assert.equal(r.postFm.last_activity_desc, 'authoritative description');
    assert.equal(r.mutated, true);
  });

  test('last_activity_desc: derived wins when the body source changed this write (no over-preservation)', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { last_activity_desc: 'old description' },
        resync: true,
        bodyDeltas: { ...lastActivityDescChangedDeltas },
      }),
      postFm: { last_activity_desc: 'new description from transition' },
    });
    assert.equal(r.postFm.last_activity_desc, 'new description from transition');
    assert.equal(r.mutated, false);
  });

  test('paused_at: preserve-when-unchanged restores curated value over a stale-but-present derived value', () => {
    // Group 2: the declared #1230 delta heuristic beats the weaker #905
    // absent-fallback. Derived is PRESENT but stale; body source unchanged →
    // curated frontmatter value wins.
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { paused_at: '2026-02-02' },
        resync: true,
        bodyDeltas: { ...unchangedBodyDeltas },
      }),
      postFm: { paused_at: '2026-01-01' },
    });
    assert.equal(r.postFm.paused_at, '2026-02-02');
    assert.equal(r.mutated, true);
  });

  test('current_phase: preserve-when-unchanged restores curated value over a stale derived value', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_phase: '4' },
        resync: true,
        bodyDeltas: { ...unchangedBodyDeltas },
      }),
      postFm: { current_phase: '2' },
    });
    assert.equal(r.postFm.current_phase, '4');
    assert.equal(r.mutated, true);
  });

  test('current_plan: preserve-when-unchanged restores curated value over a stale derived value', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_plan: '5' },
        resync: true,
        bodyDeltas: { ...unchangedBodyDeltas },
      }),
      postFm: { current_plan: '3' },
    });
    assert.equal(r.postFm.current_plan, '5');
    assert.equal(r.mutated, true);
  });

  test('milestone / milestone_name: preserve-if-placeholder restores curated name when derived is placeholder', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { milestone: '0.1', milestone_name: 'Real Curated Name' },
        resync: true,
        bodyDeltas: { ...unchangedBodyDeltas },
      }),
      postFm: { milestone: '0.x', milestone_name: 'milestone' }  // placeholder derive,
    });
    assert.equal(r.postFm.milestone_name, 'Real Curated Name',
      'placeholder-derived milestone_name must yield to the curated snapshot (#948/#2135 contract)');
    assert.equal(r.postFm.milestone, '0.1',
      'milestone version must stay consistent with the preserved name');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3468 (ADR-3408, Phase 1 test matrix 50-test-matrix.md, sections A/B/C):
// policy dispatch, the §8.2 unenforced-row invariant, and behavior identity
// across the refactor. Failing-first: several rows below are EXPECTED to
// fail against the current tree until the refactor lands (see each test's
// comment for which). Everything else characterizes behavior the refactor
// must preserve byte-for-byte.
// ─────────────────────────────────────────────────────────────────────────────

// Wires every currently-declared preserve-when-unchanged field with a neutral
// "unchanged this write" delta, so a test probing ONE field never trips over
// another field being unwired — forward-compatible with both today's tree
// (where an unwired row silently `continue`s) and the post-refactor tree
// (where an unwired row throws per §8.2 / matrix row B1).
function neutralBodyDeltas() {
  const deltas = {};
  for (const [field, cls] of Object.entries(FIELD_CLASSIFICATION)) {
    if (cls.preservation === 'preserve-when-unchanged') {
      deltas[field] = { pre: 'unchanged-source', post: 'unchanged-source' };
    }
  }
  return deltas;
}

// #3468 folded status/stopped_at/current_phase_name's three dedicated
// pre/post parameter pairs into the single bodyDeltas channel and deleted
// them from StatePreservationInput — applyStatePreservation no longer reads
// these properties at all. Kept (rather than stripped from every call site
// below) as an inert, harmless spread: StatePreservationInput is a TypeScript
// type these plain-JS tests are not checked against, so an extra own
// property is silently ignored at runtime, and removing it from ~20 call
// sites would be pure churn with no behavior change. neutralBodyDeltas()
// already supplies the real (bodyDeltas-based) no-op deltas these fields
// need post-refactor.
const dedicatedNoop = {
  preBodyStatus: 'x', postBodyStatus: 'x',
  preBodyStoppedAt: 'x', postBodyStoppedAt: 'x',
  preBodyPhaseSource: 'x', postBodyPhaseSource: 'x',
};

describe('#3468 matrix A: executor policy dispatch (ADR-3408 §8.1) — new/boundary/hostile rows', () => {
  test('A3: preserve-when-unchanged — an empty-string snapshot is not restored', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_plan: '' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { current_plan: 'derived' },
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.current_plan, 'derived');
    assert.equal(r.mutated, false);
  });

  // A4 (matrix: "likely gap today"): a whitespace-only snapshot passes the
  // current `.length > 0` check (3 > 0) and DOES get restored today. The
  // required behavior is skip. This is expected to FAIL against the current
  // tree until the refactor tightens the guard.
  test('A4: preserve-when-unchanged — a whitespace-only snapshot is not restored (".length > 0" is not enough)', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_plan: '   ' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { current_plan: 'derived' },
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.current_plan, 'derived',
      'a whitespace-only snapshot must not be treated as a real curated value');
    assert.equal(r.mutated, false);
  });

  test('A5: preserve-when-unchanged — a non-string snapshot is ignored (no throw)', () => {
    for (const snapshot of [42, true, null, { nested: 1 }, undefined]) {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { current_plan: snapshot },
          resync: true,
          bodyDeltas: neutralBodyDeltas(),
        }),
        postFm: { current_plan: 'derived' },
        ...dedicatedNoop,
      });
      assert.equal(r.postFm.current_plan, 'derived', `snapshot=${JSON.stringify(snapshot)} must not be restored`);
    }
  });

  test('A6: preserve-when-unchanged — no-op when postFm already equals the snapshot', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_plan: 'same-value' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { current_plan: 'same-value' },
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.current_plan, 'same-value');
    assert.equal(r.mutated, false);
  });

  test('A7: preserve-when-unchanged — a postFm missing the key entirely is restored (undefined !== snapshot)', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_plan: 'curated' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: {}, // key absent entirely
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.current_plan, 'curated');
    assert.equal(r.mutated, true);
  });

  test('A8: status — the "unknown" sentinel snapshot is never restored', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { status: 'unknown' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { status: 'verifying' },
      preBodyStatus: 'x',
      postBodyStatus: 'x',
      preBodyStoppedAt: 'x',
      postBodyStoppedAt: 'x',
      preBodyPhaseSource: 'x',
      postBodyPhaseSource: 'x',
    });
    assert.equal(r.postFm.status, 'verifying');
    assert.equal(r.mutated, false);
  });

  test('A9: status — the "unknown" sentinel guard is case-sensitive ("Unknown" is a real value, restored)', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { status: 'Unknown' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { status: 'verifying' },
      preBodyStatus: 'x',
      postBodyStatus: 'x',
      preBodyStoppedAt: 'x',
      postBodyStoppedAt: 'x',
      preBodyPhaseSource: 'x',
      postBodyPhaseSource: 'x',
    });
    assert.equal(r.postFm.status, 'Unknown',
      'the sentinel is an exact-match on the lowercase literal "unknown" — a case variant is a real value');
    assert.equal(r.mutated, true);
  });

  test('A12: preserve-always progress — preFm===null under !resync does not throw (skip)', () => {
    assert.doesNotThrow(() => {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: {},
          resync: false,
          bodyDeltas: neutralBodyDeltas(),
        }),
        postFm: { progress: { total_phases: 5, completed_phases: 1, percent: 20 } },
        ...dedicatedNoop,
      });
      assert.deepEqual(r.postFm.progress, { total_phases: 5, completed_phases: 1, percent: 20 });
      assert.equal(r.mutated, false);
    });
  });

  test('A14: deriveProgressKeys — derived completed_plans === curated keeps curated (limit: ">" not ">=", #2969)', () => {
    const curated = { progress: { total_plans: 10, completed_plans: 7, percent: 70 } };
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        deriveProgressKeys: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { progress: { total_plans: 10, completed_plans: 7, percent: 70 } }, // derived === curated
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.progress.completed_plans, 7,
      'equal counts (derived === curated) must keep curated — the ratchet is ">" not ">="');
  });

  test('A18: preserve-if-placeholder — punctuation-led derived names are rejected for every delimiter', () => {
    for (const derived of ['— Foo', ': Foo', '-Foo']) {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { milestone: '1.0', milestone_name: 'Real Curated Name' },
          resync: true,
          bodyDeltas: neutralBodyDeltas(),
        }),
        postFm: { milestone: '1.1', milestone_name: derived },
        ...dedicatedNoop,
      });
      assert.equal(r.postFm.milestone_name, 'Real Curated Name',
        `punctuation-led derived name ${JSON.stringify(derived)} must be rejected`);
    }
  });

  test('A19: preserve-if-placeholder — an empty-string derived name is rejected (restored)', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { milestone: '1.0', milestone_name: 'Real Curated Name' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { milestone: '1.1', milestone_name: '' },
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.milestone_name, 'Real Curated Name');
  });

  test('A20: preserve-if-placeholder — a placeholder snapshot is not restored over a placeholder derived value', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { milestone: '1.0', milestone_name: 'milestone' }, // snapshot IS the placeholder
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { milestone: '1.1', milestone_name: 'milestone' }, // derived is also the placeholder
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.milestone_name, 'milestone', 'nothing better to restore — value passes through unchanged');
    assert.equal(r.postFm.milestone, '1.1', 'milestone version passes through unchanged alongside it');
  });

  test('A21: preserve-if-placeholder — a real, different derived name wins over the curated snapshot', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { milestone: '1.0', milestone_name: 'Old Curated Name' },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { milestone: '2.0', milestone_name: 'New Real Milestone Name' },
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.milestone_name, 'New Real Milestone Name');
    assert.equal(r.postFm.milestone, '2.0');
  });

  // A22 (design 40-design.md row 17 / matrix "new — row 17"): a `derive` row
  // must be an explicit no-op — untouched, no throw, mutated unaffected.
  // NOTE: as a black-box behavioral probe against the public
  // applyStatePreservation API (the only seam this test file can drive),
  // this currently ALREADY PASSES — today's loop filters every field to
  // `cls.preservation === 'preserve-when-unchanged'` before doing anything,
  // so a `derive` row is skipped by omission rather than by an explicit
  // branch. The matrix's "no branch exists" is a source-structure claim
  // (§8.1's "exactly one executor per policy") that this black-box test
  // cannot distinguish from "skipped by omission" — see report.
  test('A22: derive rows (last_updated, state_head, gsd_state_version, last_activity) are an explicit no-op', () => {
    for (const field of ['last_updated', 'state_head', 'gsd_state_version', 'last_activity']) {
      assert.doesNotThrow(() => {
        const r = applyStatePreservation({
          transaction: openStateTransaction({
            snapshot: { [field]: 'curated-value' },
            resync: true,
            bodyDeltas: { ...neutralBodyDeltas(), [field]: { pre: 'old', post: 'new' } },
          }),
          postFm: { [field]: 'freshly-derived-value' },
          ...dedicatedNoop,
        });
        assert.equal(r.postFm[field], 'freshly-derived-value',
          `${field}: a derive row always takes the freshly-derived (postFm) value`);
      });
    }
  });

  test('A23: a field with no FIELD_CLASSIFICATION row passes through untouched', () => {
    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { totally_unclassified_field: 'curated' },
        resync: true,
        bodyDeltas: { ...neutralBodyDeltas(), totally_unclassified_field: { pre: 'x', post: 'y' } },
      }),
      postFm: { totally_unclassified_field: 'derived' },
      ...dedicatedNoop,
    });
    assert.equal(r.postFm.totally_unclassified_field, 'derived');
    assert.equal(r.mutated, false);
  });

  test('A24: prototype-pollution — __proto__ / constructor / toString never resolve to inherited classifications', () => {
    for (const hostileKey of ['__proto__', 'constructor', 'toString']) {
      assert.strictEqual(getFieldClassification(hostileKey), null,
        `${hostileKey} must not resolve to an inherited Object member`);
    }
    // applyStatePreservation itself must not crash or misbehave when a
    // hostile field name rides along in postFm/preFmSnapshot/bodyDeltas.
    // Computed keys (not literal `__proto__:`) create genuine OWN properties
    // instead of mutating the object's prototype.
    assert.doesNotThrow(() => {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { ['__proto__']: 'x', ['constructor']: 'y', ['toString']: 'z' },
          resync: true,
          bodyDeltas: {
              ...neutralBodyDeltas(),
              ['__proto__']: { pre: 'x', post: 'y' },
              ['constructor']: { pre: 'x', post: 'y' },
              ['toString']: { pre: 'x', post: 'y' },
            },
        }),
        postFm: { ['__proto__']: 'a', ['constructor']: 'b', ['toString']: 'c' },
        ...dedicatedNoop,
      });
      assert.equal(typeof r.postFm, 'object');
      assert.equal(typeof r.mutated, 'boolean');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3468 matrix B: the §8.2 unenforced-row invariant.
//
// Structured error shape THIS TASK REQUIRES THE IMPLEMENTATION TO PROVIDE
// (CONTRIBUTING.md § Prohibited: Raw Text Matching — the thrown error must
// carry typed properties, never asserted via message-prose matching):
//   err.code === 'STATE_PRESERVATION_UNWIRED_ROW'
//   err.field === '<the FIELD_CLASSIFICATION key that was not wired>'
//
// B1-B3 are EXPECTED TO FAIL against the current tree: today's loop at
// src/state-transition.cts:314 does `if (!delta) continue;` — a silent skip,
// not a throw. This is the exact defect §8.2 requires fixing.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3468 matrix B: an unenforced preserve-when-unchanged row (ADR-3408 §8.2)', () => {
  test('B1: a declared preserve-when-unchanged row missing from bodyDeltas throws, naming the field', () => {
    const bodyDeltas = neutralBodyDeltas();
    delete bodyDeltas.current_plan; // the ONLY unwired row
    assert.throws(
      () => applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { current_plan: 'curated' },
          resync: true,
          bodyDeltas: bodyDeltas,
        }),
        postFm: { current_plan: 'derived' },
        ...dedicatedNoop,
      }),
      (err) => {
        assert.strictEqual(err.code, 'STATE_PRESERVATION_UNWIRED_ROW');
        assert.strictEqual(err.field, 'current_plan');
        return true;
      },
    );
  });

  test('B2: bodyDeltas entirely absent throws, naming the first unwired row', () => {
    assert.throws(
      () => applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: {},
          resync: true,
          // bodyDeltas omitted entirely
        }),
        postFm: {},
        ...dedicatedNoop,
      }),
      (err) => {
        assert.strictEqual(err.code, 'STATE_PRESERVATION_UNWIRED_ROW');
        // current_phase is the first preserve-when-unchanged field in
        // FIELD_CLASSIFICATION's insertion order — before current_phase_name,
        // current_plan, status, stopped_at, paused_at, last_activity_desc,
        // all of which share the same loop post-#3468 (no field stays on a
        // dedicated channel any more).
        assert.strictEqual(err.field, 'current_phase');
        return true;
      },
    );
  });

  test('B3: bodyDeltas present but {} throws, naming the first unwired row', () => {
    assert.throws(
      () => applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: {},
          resync: true,
          bodyDeltas: {},
        }),
        postFm: {},
        ...dedicatedNoop,
      }),
      (err) => {
        assert.strictEqual(err.code, 'STATE_PRESERVATION_UNWIRED_ROW');
        assert.strictEqual(err.field, 'current_phase');
        return true;
      },
    );
  });

  test('B4: a delta shaped {pre:null,post:null} is treated as WIRED, not missing (the boundary that separates B1 from A1)', () => {
    const bodyDeltas = {
      ...neutralBodyDeltas(),
      current_phase: { pre: null, post: null },
    };
    assert.doesNotThrow(() => {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: {}, // no snapshot — skip is a legitimate, non-throwing outcome
          resync: true,
          bodyDeltas: bodyDeltas,
        }),
        postFm: { current_phase: 'derived' },
        ...dedicatedNoop,
      });
      assert.equal(r.postFm.current_phase, 'derived');
    });
  });

  test('B5: a partially-shaped delta ({post} with no pre key) does not throw — treated as wired', () => {
    const bodyDeltas = {
      ...neutralBodyDeltas(),
      current_phase: { post: 'x' }, // `pre` key entirely absent
    };
    assert.doesNotThrow(() => {
      applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { current_phase: 'curated' },
          resync: true,
          bodyDeltas: bodyDeltas,
        }),
        postFm: { current_phase: 'derived' },
        ...dedicatedNoop,
      });
    });
  });

  test('B6: only preserve-when-unchanged rows require wiring — derive/preserve-always/preserve-if-placeholder do not', () => {
    // Every preserve-when-unchanged row IS wired here; last_updated (derive),
    // progress (preserve-always), and milestone_name (preserve-if-placeholder)
    // are deliberately absent from bodyDeltas and must not trigger the throw.
    assert.doesNotThrow(() => {
      applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: {},
          resync: true,
          bodyDeltas: neutralBodyDeltas(),
        }),
        postFm: {},
        ...dedicatedNoop,
      });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3468 matrix C: behavior identity across the refactor (ADR-3408 §8.1).
//
// Literal, pinned expected values — not derived from a shared helper — per
// 40-design.md's "Known limits": the reclassification of current_phase_name
// is behavior-preserving by design, so the existing suite staying green
// proves nothing; only a pinned before/after comparison catches a silent
// drift (CONTRIBUTING.md § Fixture provenance #2371).
// ─────────────────────────────────────────────────────────────────────────────

describe('#3468 matrix C1/C2: identity across the refactor — pinned literal outputs', () => {
  const GOOD = 'preserved-by-table';
  const BAD = 'clobbered-by-derive';

  // Four of the seven preserve-when-unchanged rows, pinned generically here;
  // status/stopped_at get their own pinned test above (their 'unknown'
  // sentinel guard has no analogue in these four), and current_phase_name
  // gets its own dedicated C2 test below (it needs BOTH an unchanged AND a
  // changed delta for the same field, which this generic loop cannot express).
  const LOOP_PWU_FIELDS = ['current_phase', 'current_plan', 'paused_at', 'last_activity_desc'];

  test('C1: shared preserve-when-unchanged loop — delta unchanged restores the snapshot (pinned)', () => {
    for (const field of LOOP_PWU_FIELDS) {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { [field]: GOOD },
          resync: true,
          bodyDeltas: neutralBodyDeltas(),
        }),
        postFm: { [field]: BAD },
        ...dedicatedNoop,
      });
      assert.equal(r.postFm[field], GOOD, `${field}: pinned identity — restore-when-unchanged`);
    }
  });

  test('C1: shared preserve-when-unchanged loop — delta changed lets derived win (pinned)', () => {
    for (const field of LOOP_PWU_FIELDS) {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { [field]: GOOD },
          resync: true,
          bodyDeltas: { ...neutralBodyDeltas(), [field]: { pre: 'old', post: 'new' } },
        }),
        postFm: { [field]: BAD },
        ...dedicatedNoop,
      });
      assert.equal(r.postFm[field], BAD, `${field}: pinned identity — derived wins when body source changed`);
    }
  });

  test('C1: status / stopped_at (pinned)', () => {
    const rStatus = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { status: GOOD },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { status: BAD },
    });
    assert.equal(rStatus.postFm.status, GOOD);

    const rStopped = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { stopped_at: GOOD },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { stopped_at: BAD },
    });
    assert.equal(rStopped.postFm.stopped_at, GOOD);
  });

  test('C1: preserve-always progress and preserve-if-placeholder milestone/milestone_name (pinned)', () => {
    const curated = { progress: { total_phases: 4, completed_phases: 3, percent: 75 } };
    const rProgress = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curated,
        resync: false,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { progress: { total_phases: 5, completed_phases: 0, percent: 0 } },
      ...dedicatedNoop,
    });
    assert.deepEqual(rProgress.postFm.progress, curated.progress);

    const rMilestone = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { milestone: '1.0', milestone_name: GOOD },
        resync: true,
        bodyDeltas: neutralBodyDeltas(),
      }),
      postFm: { milestone: '1.1', milestone_name: 'milestone' },
      ...dedicatedNoop,
    });
    assert.equal(rMilestone.postFm.milestone_name, GOOD);
  });

  test('C1: derive-classified fields pass through untouched regardless of snapshot (pinned)', () => {
    for (const field of ['gsd_state_version', 'last_updated', 'last_activity', 'state_head']) {
      const r = applyStatePreservation({
        transaction: openStateTransaction({
          snapshot: { [field]: GOOD },
          resync: true,
          bodyDeltas: { ...neutralBodyDeltas(), [field]: { pre: 'old', post: 'new' } },
        }),
        postFm: { [field]: BAD },
        ...dedicatedNoop,
      });
      assert.equal(r.postFm[field], BAD, `${field}: derive rows always take the derived (postFm) value`);
    }
  });

  // C2: current_phase_name's row is reclassified preserve-always →
  // preserve-when-unchanged (#3468, ADR-3408 §8.1 amendment) as a
  // BEHAVIOR-PRESERVING change (40-design.md). Both outcomes are pinned
  // literally so a post-refactor drift is caught even though the existing
  // suite staying green would prove nothing. The delta now travels through
  // bodyDeltas.current_phase_name (folded from the pre-#3468 dedicated
  // preBodyPhaseSource/postBodyPhaseSource parameter pair, which #3468
  // deleted from StatePreservationInput) rather than through
  // neutralBodyDeltas()'s generic "unchanged" default, since this test needs
  // to drive both an unchanged AND a changed delta for the SAME field.
  test('C2: current_phase_name (reclassified preserve-always → preserve-when-unchanged) — pinned outputs', () => {
    const rEqual = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_phase_name: GOOD },
        resync: true,
        bodyDeltas: { ...neutralBodyDeltas(), current_phase_name: { pre: '3', post: '3' } },
      }),
      postFm: { current_phase_name: BAD },
    });
    assert.equal(rEqual.postFm.current_phase_name, GOOD,
      'reclassification must not change this: unchanged body Phase source still restores the curated name');
    assert.equal(rEqual.mutated, true);

    const rDiffer = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: { current_phase_name: GOOD },
        resync: true,
        bodyDeltas: { ...neutralBodyDeltas(), current_phase_name: { pre: '3', post: '4' } },
      }),
      postFm: { current_phase_name: BAD },
    });
    assert.equal(rDiffer.postFm.current_phase_name, BAD,
      'reclassification must not change this: changed body Phase source still lets derived win');
    assert.equal(rDiffer.mutated, false);
  });
});

describe('#3468 matrix C3: executor dispatch is a pure function of the row policy (property)', () => {
  // Every preserve-when-unchanged field EXCEPT status/stopped_at — excluded
  // because status carries the 'unknown' sentinel guard (a field-specific
  // exception this generic property does not model) and stopped_at is its
  // paired dedicated-channel sibling in the pre-#3468 design this comment
  // originally described; both get their own pinned coverage in C1 above.
  const LOOP_PWU_FIELDS = Object.keys(FIELD_CLASSIFICATION).filter((f) => {
    const cls = getFieldClassification(f);
    return cls !== null && cls.preservation === 'preserve-when-unchanged' && f !== 'status' && f !== 'stopped_at';
  });

  test('property: restore fires iff (wired AND non-empty snapshot AND unchanged delta AND postFm differs)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...LOOP_PWU_FIELDS),
        fc.string({ maxLength: 20 }),
        fc.boolean(),
        fc.string({ maxLength: 20 }),
        fc.boolean(),
        fc.boolean(),
        (field, snapshotValue, snapshotPresent, postFmValue, deltaChanged, resync) => {
          const preFmSnapshot = snapshotPresent ? { [field]: snapshotValue } : {};
          const postFm = { [field]: postFmValue };
          const delta = { pre: 'source', post: deltaChanged ? 'source-changed' : 'source' };
          const r = applyStatePreservation({
            transaction: openStateTransaction({
              snapshot: preFmSnapshot,
              resync: resync,
              bodyDeltas: { ...neutralBodyDeltas(), [field]: delta },
            }),
            postFm: postFm,
            ...dedicatedNoop,
          });

          const snapshotUsable = snapshotPresent && snapshotValue.length > 0;
          const alreadyCorrect = postFmValue === snapshotValue;
          const expectRestore = snapshotUsable && !deltaChanged && !alreadyCorrect;

          const expectedValue = expectRestore ? snapshotValue : postFmValue;
          if (r.postFm[field] !== expectedValue || r.mutated !== expectRestore) {
            throw new Error(
              `dispatch mismatch: field=${field} snapshotPresent=${snapshotPresent} ` +
              `snapshotValue=${JSON.stringify(snapshotValue)} postFmValue=${JSON.stringify(postFmValue)} ` +
              `deltaChanged=${deltaChanged} resync=${resync} expectRestore=${expectRestore} ` +
              `got postFm[field]=${JSON.stringify(r.postFm[field])} mutated=${r.mutated}`,
            );
          }
          return true;
        },
      ),
      { seed: 3468, numRuns: 200 },
    );
  });
});

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-21-state-md-template-frontmatter.test.cjs — consolidation epic #1969 (B8 #1977)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-21-state-md-template-frontmatter (consolidation epic #1969 B8 #1977)", () => {
/**
 * Regression guard — Bug #21
 *
 * Both STATE.md template files must include a YAML frontmatter block in their
 * "File Template" section so that an AI agent creating .planning/STATE.md from
 * the template produces a file that frontmatter consumers can read immediately
 * (before the first `state.*` mutation calls syncStateFrontmatter).
 *
 * Prior to the fix, the template's File Template section began with
 * `# Project State` (no frontmatter), leaving the init→first-write window
 * without `gsd_state_version`, `status`, or `progress` keys.
 *
 * Acceptance criteria:
 * 1. The template body extracted from each state.md file's File Template code
 *    block must begin with `---`.
 * 2. The frontmatter must contain at minimum: `gsd_state_version` and `status`.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');

const TEMPLATE_PATHS = [
  path.join(REPO_ROOT, 'gsd-core', 'templates', 'state.md'),
];

/**
 * Extract the content of the first ```markdown ... ``` code block from a
 * template file. Returns the raw string (including any leading/trailing
 * whitespace within the block).
 *
 * @param {string} fileContent - Full text of the template file.
 * @returns {string} The extracted code block body.
 */
function extractFileTemplate(fileContent) {
  // Deliberately independent of the generator's own fence-handling — this is
  // the bug #21 regression guard that must not share the seam
  // gen-state-md-docs.cjs uses (see tests/gen-state-md-docs.test.cjs).
  const match = fileContent.match(/```markdown\r?\n([\s\S]*?)```/); // allow-adhoc-markdown: deliberately independent of the generator's fence-handling — regresses bug #21
  assert.ok(match, 'No ```markdown code block found in template file');
  return match[1];
}

/**
 * Minimal YAML frontmatter parser: returns the set of top-level keys present
 * in the first --- ... --- block at the start of `text`. Does not parse nested
 * keys — list-valued fields (e.g. `tags: [a, b]`) are recorded only by their
 * key name, not their value. Returns an empty Set when the text has no frontmatter.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
function parseFrontmatterKeys(text) {
  const keys = new Set();
  if (!text.trimStart().startsWith('---')) return keys;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inBlock) {
      if (trimmed === '---') { inBlock = true; continue; }
      break; // frontmatter must be at the very start
    }
    if (trimmed === '---') break; // end of block
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      keys.add(trimmed.slice(0, colonIdx).trim());
    }
  }
  return keys;
}

/**
 * Minimal YAML frontmatter parser: returns a plain object of top-level keys
 * and their scalar or nested-object values from the first --- ... --- block.
 * Handles one level of indented nesting (e.g. progress.total_plans).
 * Does not handle YAML lists or multi-line values.
 *
 * @param {string} text
 * @returns {Record<string, any>}
 */
function parseFrontmatter(text) {
  const result = {};
  if (!text.trimStart().startsWith('---')) return result;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let currentKey = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inBlock) {
      if (trimmed === '---') { inBlock = true; continue; }
      break;
    }
    if (trimmed === '---') break;
    // Detect indented (nested) line: starts with whitespace
    if (line.match(/^\s+\S/) && currentKey !== null) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const subKey = trimmed.slice(0, colonIdx).trim();
        const rawVal = trimmed.slice(colonIdx + 1).trim();
        const numVal = Number(rawVal);
        if (typeof result[currentKey] !== 'object') result[currentKey] = {};
        result[currentKey][subKey] = rawVal === '' ? null : (isNaN(numVal) ? rawVal : numVal);
      }
    } else {
      currentKey = null;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const key = trimmed.slice(0, colonIdx).trim();
        const rawVal = trimmed.slice(colonIdx + 1).trim();
        if (rawVal === '') {
          result[key] = {};
          currentKey = key;
        } else {
          const numVal = Number(rawVal);
          result[key] = isNaN(numVal) ? rawVal.replace(/^'|'$/g, '') : numVal;
          currentKey = null;
        }
      }
    }
  }
  return result;
}

describe('bug #21 — STATE.md template must carry YAML frontmatter', () => {
  for (const templatePath of TEMPLATE_PATHS) {
    const label = path.relative(REPO_ROOT, templatePath);

    test(`${label} — File Template block starts with frontmatter`, () => {
      const content = fs.readFileSync(templatePath, 'utf-8');
      const body = extractFileTemplate(content);

      // The template body must open with a YAML frontmatter delimiter.
      assert.ok(
        body.trimStart().startsWith('---'),
        `${label}: File Template must start with '---' (YAML frontmatter), ` +
        `but starts with: ${JSON.stringify(body.slice(0, 60))}`,
      );
    });

    test(`${label} — frontmatter contains gsd_state_version`, () => {
      const content = fs.readFileSync(templatePath, 'utf-8');
      const body = extractFileTemplate(content);
      const keys = parseFrontmatterKeys(body.trimStart());

      assert.ok(
        keys.has('gsd_state_version'),
        `${label}: frontmatter must include 'gsd_state_version', found keys: ${[...keys].join(', ')}`,
      );
    });

    test(`${label} — frontmatter contains status`, () => {
      const content = fs.readFileSync(templatePath, 'utf-8');
      const body = extractFileTemplate(content);
      const keys = parseFrontmatterKeys(body.trimStart());

      assert.ok(
        keys.has('status'),
        `${label}: frontmatter must include 'status', found keys: ${[...keys].join(', ')}`,
      );
    });

    test(`${label} — progress sub-schema has zeroed total_plans and completed_plans`, () => {
      const content = fs.readFileSync(templatePath, 'utf-8');
      const body = extractFileTemplate(content);
      const fm = parseFrontmatter(body.trimStart());

      assert.ok(
        fm.progress && typeof fm.progress === 'object',
        `${label}: frontmatter must include a 'progress' sub-object`,
      );
      assert.strictEqual(
        fm.progress.total_plans,
        0,
        `${label}: progress.total_plans must be 0 in the template`,
      );
      assert.strictEqual(
        fm.progress.completed_plans,
        0,
        `${label}: progress.completed_plans must be 0 in the template`,
      );
    });
  }

});
  });
}

// ────────────────────────────────────────────────────────────────────────
// #3118: sliceCurrentPositionSection — locator characterization tests.
// ────────────────────────────────────────────────────────────────────────

describe('sliceCurrentPositionSection (#3118)', () => {
  test('slices the section up to the following heading', () => {
    const body = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Phase: 3 (Test Phase) — EXECUTING',
      '',
      '## Accumulated Context',
      '',
      '- A decision worth keeping.',
      '',
    ].join('\n');
    const result = sliceCurrentPositionSection(body);
    assert.ok(result.includes('Phase: 3 (Test Phase) — EXECUTING'));
    assert.ok(!result.includes('A decision worth keeping'));
  });

  test('slices to end of document for a trailing section', () => {
    const body = [
      '# Project State',
      '',
      '## Accumulated Context',
      '',
      '- Earlier decision.',
      '',
      '## Current Position',
      '',
      'Phase: 5 (Final Phase) — EXECUTING',
      '',
    ].join('\n');
    const result = sliceCurrentPositionSection(body);
    assert.ok(result.includes('Phase: 5 (Final Phase) — EXECUTING'));
  });

  test('returns null when the section is absent', () => {
    const body = [
      '# Project State',
      '',
      '## Accumulated Context',
      '',
      '- Some decision.',
      '',
      '## Deferred Items',
      '',
      '- Something deferred.',
      '',
    ].join('\n');
    assert.strictEqual(sliceCurrentPositionSection(body), null);
  });

  test('matches the heading case- and space-insensitively', () => {
    const body = [
      '# Project State',
      '',
      '##  CURRENT   POSITION',
      '',
      'Phase: 2 — EXECUTING',
      '',
    ].join('\n');
    assert.notStrictEqual(sliceCurrentPositionSection(body), null);
  });

  test('ignores a Current Position heading inside a code fence', () => {
    // The locator is fence-aware via `tokenizeHeadings` — a `##` line inside
    // a ``` fence is not a real heading, so this document has zero *real*
    // Current Position headings.
    const body = [
      '# Project State',
      '',
      '## Accumulated Context',
      '',
      '```markdown',
      '## Current Position',
      '',
      'Phase: 9 — should not be seen',
      '```',
      '',
    ].join('\n');
    assert.strictEqual(sliceCurrentPositionSection(body), null);
  });

  test('distinguishes an empty section from an absent one', () => {
    // An empty section and an absent one are different answers, and a caller
    // that folds them together reintroduces the collapse this epic removes.
    const body = [
      '# Project State',
      '',
      '## Current Position',
      '## Accumulated Context',
      '',
      '- A decision.',
      '',
    ].join('\n');
    const result = sliceCurrentPositionSection(body);
    assert.strictEqual(typeof result, 'string');
    assert.notStrictEqual(result, null);
    assert.strictEqual(result.trim(), '');
  });

  // #7461 row 8: readers and writers take the same headings, level 2 or 3.
  test('matches an H3 Current Position', () => {
    const body = [
      '# Project State',
      '',
      '### Current Position',
      '',
      'Phase: 2 — EXECUTING',
      '',
    ].join('\n');
    assert.ok(sliceCurrentPositionSection(body).includes('Phase: 2 — EXECUTING'));
  });

  test('slices the first Current Position when the document has two', () => {
    // `findIndex` picks the first heading match and nothing pinned that
    // behavior down before this test.
    const body = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Phase: 3 — FIRST OCCURRENCE',
      '',
      '## Accumulated Context',
      '',
      '- unrelated',
      '',
      '## Current Position',
      '',
      'Phase: 9 — SECOND OCCURRENCE',
      '',
    ].join('\n');
    const result = sliceCurrentPositionSection(body);
    assert.ok(result.includes('FIRST OCCURRENCE'));
    assert.ok(!result.includes('SECOND OCCURRENCE'));
  });

  test('returns null for an empty document', () => {
    assert.strictEqual(sliceCurrentPositionSection(''), null);
  });

  test('slices a CRLF document identically', () => {
    // Only `\n` in a regex/split is the recurring CRLF defect class in this
    // repo (#1658 and successors) — verify the CRLF fixture, normalized back
    // to LF, matches the LF fixture's result byte-for-byte.
    const lines = [
      '# Project State',
      '',
      '## Current Position',
      '',
      'Phase: 3 (Test Phase) — EXECUTING',
      '',
      '## Accumulated Context',
      '',
      '- A decision worth keeping.',
      '',
    ];
    const lfResult = sliceCurrentPositionSection(lines.join('\n'));
    const crlfResult = sliceCurrentPositionSection(lines.join('\r\n'));
    // Strict form (#3118): normalize CRLF->LF and require exact equality with
    // the LF result. The looser `.replace(/\r/g, '')` form (previously used
    // here) strips ALL `\r` bytes including a stray unpaired trailing `\r`
    // left by the pre-fix `end = hs[j].offset - 1` slice — that loose
    // assertion is what let the CRLF-slice-defect ship undetected.
    assert.strictEqual(crlfResult.replace(/\r\n/g, '\n'), lfResult);
  });

  test('returns an empty string when the section is empty and the next heading follows immediately', () => {
    const body = ['# STATE', '', '## Current Position', '## Next Section', 'content'].join('\n');
    const result = sliceCurrentPositionSection(body);
    assert.strictEqual(result, '');
  });

  test('does not duplicate bytes when a transition mutates an empty adjacent section', () => {
    // Regression for #3118 review MAJOR: `locateCurrentPosition`'s newline
    // walk-back could land `end` before `start` when the section is empty
    // and the next heading follows with no blank line between. Every
    // mutator's `body.slice(0, start) + sectionBody + body.slice(end)`
    // reassembly then duplicated the bytes in the inverted `[end, start)`
    // range — a spurious blank line (LF) or `\r\n` (CRLF) inserted into
    // STATE.md on every transition.
    const lfBody = ['# STATE', '', '## Current Position', '## Next Section', 'content'].join('\n');
    const lfResult = transitionCore(
      lfBody,
      { kind: 'beginPhase', phaseNumber: 3, phaseName: null, planCount: null },
      { clock: fixedClock },
    );
    assert.ok(
      !lfResult.content.includes('## Current Position\n\n## Next Section'),
      `expected no inserted blank line; got ${JSON.stringify(lfResult.content)}`,
    );
    assert.strictEqual(
      lfResult.content,
      '# STATE\n\n## Current Position\n## Next Section\ncontent',
    );
    assert.strictEqual(lfResult.content.length, lfBody.length);

    const crlfBody = ['# STATE', '', '## Current Position', '## Next Section', 'content'].join('\r\n');
    const crlfResult = transitionCore(
      crlfBody,
      { kind: 'beginPhase', phaseNumber: 3, phaseName: null, planCount: null },
      { clock: fixedClock },
    );
    assert.ok(
      !crlfResult.content.includes('## Current Position\r\n\r\n## Next Section'),
      `expected no inserted CRLF; got ${JSON.stringify(crlfResult.content)}`,
    );
    assert.strictEqual(
      crlfResult.content,
      '# STATE\r\n\r\n## Current Position\r\n## Next Section\r\ncontent',
    );
    assert.strictEqual(crlfResult.content.length, crlfBody.length);
  });
});

// ────────────────────────────────────────────────────────────────────────
// #3118: deps.progressProvider is a required StateTransitionDeps field with
// 33 supply sites and zero call sites, and is being removed. Prove it
// behaviorally: no transition ever invokes it.
// ────────────────────────────────────────────────────────────────────────

describe('state transitions do not consult a progress provider (#3118)', () => {
  test('no transition invokes deps.progressProvider', () => {
    // An exploding stub is the behavioral form of "this field is inert";
    // asserting the declaration is absent would be source-grep theater.
    const exploding = () => { throw new Error('progressProvider must never be called'); };
    const clock = fixedClock;

    assert.doesNotThrow(() => transitionCore(
      firstTimeBody(),
      { kind: 'beginPhase', phaseNumber: 3, phaseName: 'Test Phase', planCount: 5 },
      { clock, progressProvider: exploding },
    ));

    assert.doesNotThrow(() => transitionCore(
      [
        '# Project State',
        '',
        '**Current Plan:** 02',
        '**Total Plans in Phase:** 05',
        '**Status:** Executing Phase 3',
        '**Last Activity:** 2026-06-26',
        '',
        '## Current Position',
        '',
        'Plan: 2 of 5',
        'Status: Executing Phase 3',
        '',
      ].join('\n'),
      onPlan(3, 5),
      { clock, progressProvider: exploding },
    ));

    assert.doesNotThrow(() => transitionCore(
      completePhaseBody(),
      { kind: 'completePhase', phaseNum: '3', nextPhaseNum: '4', nextPhaseName: 'Design Phase', isLastPhase: false, planCount: 3, summaryCount: 3 },
      { clock, progressProvider: exploding, roadmapProvider: () => ROADMAP_3_OF_5 },
    ));

    assert.doesNotThrow(() => transitionCore(
      plannedPhaseBody(),
      { kind: 'plannedPhase', phaseNumber: 3, planCount: 4 },
      { clock, progressProvider: exploding },
    ));

    const milestoneBody = [
      '---',
      'gsd_state_version: 1.0',
      'milestone: v1.0',
      'milestone_name: Old Milestone',
      'status: executing',
      'current_phase: "3"',
      'progress:',
      '  total_phases: 5',
      '  completed_phases: 2',
      '  percent: 40',
      '---',
      '',
      '# Project State',
      '',
      '## Current Position',
      '',
      'Phase: 3 — EXECUTING',
      'Plan: 2 of 5',
      'Status: Executing Phase 3',
      'Last activity: 2026-06-20 — mid-flight',
      '',
    ].join('\n');
    assert.doesNotThrow(() => transitionCore(
      milestoneBody,
      { kind: 'milestoneSwitch', version: 'v2.0', name: 'New Milestone' },
      { clock, progressProvider: exploding },
    ));

    const preCloseBody = [
      '# Project State',
      '',
      '**Status:** Executing Phase 5',
      '**Last Activity:** 2026-06-20',
      '**Last Activity Description:** mid-flight',
      '',
      '## Current Position',
      '',
      'Phase: 5 — EXECUTING',
      'Plan: 2 of 3',
      'Status: Executing Phase 5',
      'Last activity: 2026-06-20 — running',
      '',
      '## Operator Next Steps',
      '',
      '- Re-run /gsd:complete-milestone v1.0',
      '',
    ].join('\n');
    assert.doesNotThrow(() => transitionCore(
      preCloseBody,
      { kind: 'milestoneComplete', version: 'v1.0', nextMilestoneCommand: '/gsd:new-milestone' },
      { clock, progressProvider: exploding },
    ));

    assert.doesNotThrow(() => transitionCore(
      [
        '# Project State',
        '',
        '**Status:** Planning',
        '**Current Plan:** 2',
        '**Total Plans in Phase:** 5',
        '',
      ].join('\n'),
      { kind: 'patch', patches: { Status: 'Paused', 'Current Plan': '3' } },
      { clock, progressProvider: exploding },
    ));

    assert.doesNotThrow(() => transitionCore(
      '# Project State\n\n**Status:** Planning\n**Current Plan:** 2\n',
      { kind: 'update', field: 'Current Plan', value: '3' },
      { clock, progressProvider: exploding },
    ));

    assert.doesNotThrow(() => transitionCore(
      [
        '# Session State',
        '',
        '## Decisions',
        '',
        '- [Phase 1]: Old',
        '- [Phase 3]: Older',
        '- [Phase 9]: Recent',
        '',
      ].join('\n'),
      { kind: 'prune', cutoff: 7 },
      { clock, progressProvider: exploding },
    ));

    assert.doesNotThrow(() => transitionCore(
      [
        '# Project State',
        '',
        '**Total Plans in Phase:** 2',
        '**Last Activity:** 2026-06-20',
        '**Progress:** [████░░░░░░] 40%',
        '',
      ].join('\n'),
      { kind: 'sync', totalPlansInPhase: 5, percent: 60 },
      { clock, progressProvider: exploding },
    ));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3871 / #3756 (ADR-3473 §8.6): the `preserve-always` executor for `progress`
// (state-transition.cjs ~line 280) gates on `ctx.resync || !ctx.preFm ||
// !ctx.preFm[field]` — it reads `ctx.preFm`, never `ctx.preFmSnapshot`. But
// `applyPostSyncPreservation` (src/state.cts) computes
// `const preFm = resync ? null : extractFrontmatter(...)`, and
// `readModifyWriteStateMd` defaults `resync` to `true` — so on every
// resyncing write (record-session, add-decision, etc.) `ctx.preFm` is
// ALWAYS null and the preserve-always branch for `progress` returns
// immediately without ever consulting the curated snapshot, even though the
// snapshot (`ctx.preFmSnapshot`) still carries the pre-write curated block.
// This is the root cause of #3756 (progress zeroed on an archived milestone).
//
// Written against TODAY's `applyStatePreservation` signature
// (`{ preFm, postFm, preFmSnapshot, resync, bodyDeltas }`) so it fails for
// the RIGHT reason (the policy not running) rather than an import/signature
// mismatch. The signature is expected to change in the follow-up fix commit
// (the executor should consult `preFmSnapshot` when `preFm` is null due to
// resync), at which point this test migrates alongside it.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3871 / #3756: preserve-always must still run on a resyncing write', () => {
  test('preserveAlwaysRunsOnResyncingWrites', () => {
    // #3756's exact repro shape: STATE.md carries a curated progress block
    // (5/5/32/32/100%) but the post-sync disk-derived block from a
    // milestone-scoped scan that found NONE of the current milestone's
    // phases (they were archived to .planning/milestones/<v>-phases/) is
    // all STRING zeros with `percent` entirely ABSENT — exactly what the
    // real sync path emits (never numeric zeros).
    const curatedSnapshot = {
      progress: {
        total_phases: 5,
        completed_phases: 5,
        total_plans: 32,
        completed_plans: 32,
        percent: 100,
      },
    };
    const zeroedPostFm = {
      progress: {
        total_phases: '0',
        completed_phases: '0',
        total_plans: '0',
        completed_plans: '0',
      },
    };
    const unchangedBodyDeltas = {
      status: { pre: 'x', post: 'x' },
      stopped_at: { pre: 'x', post: 'x' },
      current_phase_name: { pre: 'x', post: 'x' },
      paused_at: { pre: 'x', post: 'x' },
      current_phase: { pre: 'x', post: 'x' },
      current_plan: { pre: 'x', post: 'x' },
      last_activity_desc: { pre: 'x', post: 'x' },
    };

    const r = applyStatePreservation({
      transaction: openStateTransaction({
        snapshot: curatedSnapshot,
        resync: true,
        bodyDeltas: unchangedBodyDeltas,
      }),
      postFm: zeroedPostFm,
    });

    // FAILS TODAY (#3756/#3871): the preserve-always executor for `progress`
    // only ever consults `ctx.preFm` (always null on a resyncing write, per
    // the root-cause comment above), so it returns immediately and the
    // curated block above is NOT restored — `r.postFm.progress` stays the
    // zeroed/percent-less disk-derived block instead.
    assert.deepStrictEqual(
      r.postFm.progress,
      curatedSnapshot.progress,
      'preserve-always for `progress` must restore the curated snapshot on a resyncing write, not just a non-resyncing one (#3756/#3871)',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-3473 §8.6 test matrix (.gsd/phase/feat-3871-state-transaction-snapshot/
// 50-test-matrix.md), rows 13-27 and 36: construction failures for
// `openStateTransaction` / `rebuildStateTransaction`, the legal-empty /
// null-prototype / prototype-pollution snapshot boundary, the aliasing fix
// (cloneCurated), the mutated-only-on-real-change fix, and the
// measured-vs-unmeasured coercion boundary that `applyPreserveAlways`'s
// `scanMeasuredSomething` decides on. Every call below wires
// `neutralBodyDeltasForMatrix()` on the transaction (not on the
// `applyStatePreservation` input — `bodyDeltas` is a TRANSACTION field,
// read via `transaction.bodyDeltas`) so a probe of ONE field never trips
// the §8.2 unwired-row throw for an unrelated preserve-when-unchanged row.
// ─────────────────────────────────────────────────────────────────────────────

// Wires every currently-declared preserve-when-unchanged field with a
// neutral "unchanged this write" delta — local copy of the same pattern
// `neutralBodyDeltas()` (below, hoisted) already established in this file,
// kept separately named so this matrix block reads standalone.
function neutralBodyDeltasForMatrix() {
  const deltas = {};
  for (const [field, cls] of Object.entries(FIELD_CLASSIFICATION)) {
    if (cls.preservation === 'preserve-when-unchanged') {
      deltas[field] = { pre: 'unchanged-source', post: 'unchanged-source' };
    }
  }
  return deltas;
}

describe('ADR-3473 §8.6 matrix rows 18-21: construction is a typed failure, distinct from a legal empty snapshot', () => {
  test('openWithoutSnapshotIsAConstructionFailure', () => {
    assert.throws(
      () => openStateTransaction({}),
      (err) => {
        assert.strictEqual(
          Object.prototype.hasOwnProperty.call(err, 'code'),
          true,
          'error must carry an own `code` property',
        );
        assert.strictEqual(err.code, 'STATE_TRANSACTION_SNAPSHOT_REQUIRED');
        assert.strictEqual(err.constructorName, 'openStateTransaction', 'the typed field must name the constructor, not just the message prose');
        return true;
      },
      'open({}) — no snapshot key at all — must throw the typed construction failure',
    );
  });

  test('openWithNullSnapshotIsAConstructionFailure', () => {
    for (const snapshot of [null, undefined]) {
      assert.throws(
        () => openStateTransaction({ snapshot }),
        (err) => {
          assert.strictEqual(err.code, 'STATE_TRANSACTION_SNAPSHOT_REQUIRED');
          assert.strictEqual(err.constructorName, 'openStateTransaction');
          return true;
        },
        `open({snapshot: ${JSON.stringify(snapshot)}}) must throw the typed construction failure`,
      );
    }
  });

  test('rebuildWithNullSnapshotIsAConstructionFailure', () => {
    // The ADR's explicit wording: BOTH constructors, not just open().
    for (const init of [{ snapshot: null }, { snapshot: undefined }, {}]) {
      assert.throws(
        () => rebuildStateTransaction(init),
        (err) => {
          assert.strictEqual(err.code, 'STATE_TRANSACTION_SNAPSHOT_REQUIRED');
          assert.strictEqual(err.constructorName, 'rebuildStateTransaction', 'rebuild()\'s own typed failure must name rebuildStateTransaction, not open');
          return true;
        },
        `rebuildStateTransaction(${JSON.stringify(init)}) must throw the typed construction failure`,
      );
    }
  });

  test('openRejectsNonObjectSnapshot', () => {
    for (const snapshot of [[], 'str', 42]) {
      assert.throws(
        () => openStateTransaction({ snapshot }),
        (err) => {
          assert.strictEqual(err.code, 'STATE_TRANSACTION_SNAPSHOT_REQUIRED');
          assert.strictEqual(err.constructorName, 'openStateTransaction');
          return true;
        },
        `open({snapshot: ${JSON.stringify(snapshot)}}) — a non-object (array/string/number) snapshot — must throw`,
      );
    }
  });
});

describe('ADR-3473 §8.6 matrix rows 22-24: an empty / null-prototype / pollution-carrying snapshot is LEGAL', () => {
  // This is as load-bearing as the throws above: it is what keeps
  // /gsd-health --repair working on a broken (frontmatter-less) STATE.md —
  // extractFrontmatter returns `{}` for such a document, never null, and
  // `{}` must be accepted, not rejected as "absent".
  test('emptySnapshotIsLegalAndRestoresNothing', () => {
    const tx = openStateTransaction({ snapshot: {}, bodyDeltas: neutralBodyDeltasForMatrix() });
    assert.strictEqual(tx.kind, 'open');
    const r = applyStatePreservation({ transaction: tx, postFm: { status: 'executing' } });
    assert.strictEqual(r.mutated, false, 'an empty snapshot must find nothing to restore — mutated stays false');
    assert.strictEqual(r.postFm.status, 'executing', 'the derived value is left exactly as it was');
  });

  test('nullPrototypeSnapshotIsAccepted', () => {
    const nullProtoSnapshot = Object.create(null);
    nullProtoSnapshot.status = 'executing';
    // Legal at construction — must not throw merely for lacking Object.prototype.
    const tx = openStateTransaction({ snapshot: nullProtoSnapshot, bodyDeltas: neutralBodyDeltasForMatrix() });
    assert.strictEqual(tx.snapshot.status, 'executing', 'a null-prototype snapshot must still support ordinary property lookup');
    // And it must not break hasOwnProperty-style lookups inside the dispatch
    // loop either — the call must complete and report what it did.
    const r = applyStatePreservation({ transaction: tx, postFm: {} });
    assert.strictEqual(typeof r.mutated, 'boolean');
  });

  test('snapshotWithPrototypeKeysDoesNotPollute', () => {
    // Parsed via JSON.parse (not an object literal) so `__proto__` really is
    // an OWN enumerable property of the snapshot, not the object's actual
    // prototype link — the hostile shape a malformed/adversarial frontmatter
    // parse could produce.
    const evilSnapshot = JSON.parse('{"__proto__": {"polluted": true}, "constructor": "not-a-function", "toString": "not-a-method"}');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(evilSnapshot, '__proto__'),
      true,
      'precondition: __proto__ must be an OWN key of the parsed snapshot, not the prototype link',
    );

    const tx = openStateTransaction({ snapshot: evilSnapshot, bodyDeltas: neutralBodyDeltasForMatrix() });
    applyStatePreservation({ transaction: tx, postFm: {} });

    assert.strictEqual(({}).polluted, undefined, 'a fresh object literal must not have picked up a polluted prototype property');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'),
      false,
      'Object.prototype itself must not have gained an own `polluted` property',
    );
  });
});

describe('ADR-3473 §8.6 matrix row 27: the transaction object is frozen', () => {
  test('transactionSnapshotIsFrozen', () => {
    const tx = openStateTransaction({ snapshot: { status: 'executing' } });
    assert.strictEqual(Object.isFrozen(tx), true, 'the transaction object itself must be frozen');
    // NOTE (verified against the implementation, not assumed): only the
    // transaction OBJECT is frozen at construction — `createStateTransaction`
    // never calls Object.freeze on `snapshot` itself. So `tx.snapshot` is NOT
    // frozen (Object.isFrozen(tx.snapshot) === false); what independence the
    // snapshot enjoys against later mutation comes from `applyPreserveAlways`
    // cloning on restore (see restoreClonesSoTheSnapshotCannotBeMutatedThroughPostFm
    // below), not from freezing the snapshot object. Assigning `tx.snapshot`
    // itself throws because this test file runs in strict mode ('use strict'
    // at the top) and `tx` is frozen — a sloppy-mode module would instead
    // silently no-op the assignment.
    assert.strictEqual(Object.isFrozen(tx.snapshot), false, 'the snapshot OBJECT is not itself frozen by construction — only the transaction wrapper is');
    assert.throws(
      () => { tx.snapshot = { replaced: true }; },
      TypeError,
      'assigning to a frozen transaction\'s property must throw under strict mode, and must not take effect',
    );
    assert.strictEqual(tx.snapshot.status, 'executing', 'the original snapshot value must be unchanged after the failed assignment attempt');
  });
});

describe('ADR-3473 §8.6 matrix rows 25-26: restore mutation-reporting and aliasing independence', () => {
  test('identicalRestoreDoesNotReportMutation', () => {
    const curatedProgress = { total_phases: 5, completed_phases: 5, total_plans: 32, completed_plans: 32, percent: 100 };
    const tx = openStateTransaction({
      snapshot: { progress: { ...curatedProgress } },
      resync: false,
      bodyDeltas: neutralBodyDeltasForMatrix(),
    });
    const r = applyStatePreservation({ transaction: tx, postFm: { progress: { ...curatedProgress } } });
    assert.strictEqual(r.mutated, false, 'restoring a value already identical to what postFm held must not report mutated=true (no spurious no-op write)');
  });

  test('restoreClonesSoTheSnapshotCannotBeMutatedThroughPostFm', () => {
    const curatedSnapshot = { progress: { total_phases: 5, completed_phases: 5, total_plans: 32, completed_plans: 32, percent: 100 } };
    const tx = openStateTransaction({
      snapshot: curatedSnapshot,
      resync: true,
      bodyDeltas: neutralBodyDeltasForMatrix(),
    });
    // Derived measured NOTHING (all-string-zero, percent absent) — the
    // #3756 shape — so preserve-always restores the curated block wholesale.
    const postFm = { progress: { total_phases: '0', completed_phases: '0', total_plans: '0', completed_plans: '0' } };
    const r = applyStatePreservation({ transaction: tx, postFm });
    assert.strictEqual(r.mutated, true, 'precondition: the restore must actually have happened');
    assert.notStrictEqual(r.postFm.progress, tx.snapshot.progress, 'the restored value must be a CLONE, not the same object reference as the snapshot');

    // Mutate the restored postFm.progress block IN PLACE, as a later step
    // in the same write pipeline legitimately could.
    r.postFm.progress.total_phases = 999;
    r.postFm.progress.percent = 1;

    assert.strictEqual(tx.snapshot.progress.total_phases, 5, 'the transaction\'s OWN snapshot must be unaffected by a later in-place mutation of postFm.progress');
    assert.strictEqual(tx.snapshot.progress.percent, 100, 'same independence check on a second nested field');
  });
});

describe('ADR-3473 §8.6 matrix rows 13-17 (+10/11 pinned): the measured-vs-unmeasured coercion boundary', () => {
  // Every case here drives applyPreserveAlways through applyStatePreservation
  // with resync:true and a real curated `progress` block, varying ONLY the
  // derived totals — the boundary the design/matrix calls out as the
  // riskiest logic in the change (`scanMeasuredSomething`'s `toFiniteNumber`
  // coercion, never a raw `=== 0`).
  const curatedProgress = { total_phases: 5, completed_phases: 5, total_plans: 32, completed_plans: 32, percent: 100 };

  function restoreWithDerivedTotals(derivedProgress) {
    const tx = openStateTransaction({
      snapshot: { progress: { ...curatedProgress } },
      resync: true,
      bodyDeltas: neutralBodyDeltasForMatrix(),
    });
    return applyStatePreservation({ transaction: tx, postFm: { progress: derivedProgress } });
  }

  test('stringZeroTotalsAreTreatedAsUnmeasured', () => {
    // limit-1/limit/limit+1 triple on the STRING shape production actually
    // emits ("0", not 0) — numeric coercion, never `=== 0`.
    for (const zeroish of ['0', '00', '0.0']) {
      const r = restoreWithDerivedTotals({ total_phases: zeroish, total_plans: zeroish, completed_phases: '0', completed_plans: '0' });
      assert.deepStrictEqual(r.postFm.progress, curatedProgress, `derived totals ${JSON.stringify(zeroish)} must be treated as unmeasured — curated block stands`);
      assert.strictEqual(r.mutated, true);
    }
  });

  test('stringNonZeroTotalIsMeasured', () => {
    // #4129 superseded the observable: a measured resyncing write no longer
    // lets the derived block wholesale-replace the curated one — the
    // declared progress-ratchet now merges (totals derived both directions,
    // completed counters up-only, #2969). The measured/unmeasured BOUNDARY
    // this row pins is unchanged and still observable here: the derived
    // TOTALS stand (a wholesale curated restore would have written 5/32).
    const r = restoreWithDerivedTotals({ total_phases: '1', total_plans: '0', completed_phases: '0', completed_plans: '0' });
    assert.strictEqual(r.mutated, true, 'a measured scan (total_phases:"1") must not wholesale-restore the curated block — the #4129 ratchet merge runs');
    assert.deepStrictEqual(
      r.postFm.progress,
      { total_phases: '1', total_plans: '0', completed_phases: 5, completed_plans: 32 },
      'measured: totals take the derived value (#2440 both directions); completed counters keep curated ("0" < 5/#2969 up-only); derived carried no percent so none is invented',
    );
  });

  test('absentTotalsAreUnmeasured', () => {
    for (const derived of [{}, { total_phases: null, total_plans: null }, { total_phases: undefined, total_plans: undefined }, { total_phases: '', total_plans: '' }]) {
      const r = restoreWithDerivedTotals(derived);
      assert.deepStrictEqual(r.postFm.progress, curatedProgress, `derived ${JSON.stringify(derived)} (absent/null/undefined/empty totals) must be unmeasured — curated stands`);
    }
  });

  test('nonNumericTotalsDegradeToPreservation', () => {
    for (const derived of [
      { total_phases: 'abc', total_plans: 'abc' },
      { total_phases: NaN, total_plans: NaN },
      { total_phases: {}, total_plans: {} },
      { total_phases: [], total_plans: [] },
    ]) {
      const r = restoreWithDerivedTotals(derived);
      assert.deepStrictEqual(r.postFm.progress, curatedProgress, `hostile derived totals ${JSON.stringify(derived)} must degrade TOWARD preservation, never toward deletion`);
    }
  });

  test('negativeTotalsAreNotAMeasurement', () => {
    const r = restoreWithDerivedTotals({ total_phases: -1, total_plans: -1 });
    assert.deepStrictEqual(r.postFm.progress, curatedProgress, 'a negative total is not a valid count — unmeasured — curated stands');
  });

  // Pinned mirror pair from the design's row 11/the existing matrix's row
  // 10 — grouped here so the boundary (only both-zero is unmeasured) reads
  // legibly against the coercion cases above. #4129 superseded the observable
  // to the ratchet merge (see stringNonZeroTotalIsMeasured above): "measured"
  // is still decided by EITHER total being non-zero, and still observable
  // because the derived TOTALS stand rather than a curated wholesale restore.
  test('oneNonZeroTotalCountsAsMeasuredEitherDirection', () => {
    const r1 = restoreWithDerivedTotals({ total_phases: 1, total_plans: 0, completed_phases: 0, completed_plans: 0 });
    assert.strictEqual(r1.mutated, true, 'total_phases:1, total_plans:0 must count as measured (#4129 ratchet merge ran, not a curated restore)');
    assert.deepStrictEqual(r1.postFm.progress, { total_phases: 1, total_plans: 0, completed_phases: 5, completed_plans: 32 });

    const r2 = restoreWithDerivedTotals({ total_phases: 0, total_plans: 1, completed_phases: 0, completed_plans: 0 });
    assert.strictEqual(r2.mutated, true, 'total_phases:0, total_plans:1 must count as measured (the mirror) — only both-zero is unmeasured');
    assert.deepStrictEqual(r2.postFm.progress, { total_phases: 0, total_plans: 1, completed_phases: 5, completed_plans: 32 });
  });
});

describe('#7455: a named write replaces a stored completed count above the measured total', () => {
  // Frontmatter counters arrive as strings; they are read as numbers.
  test('string counters are numbers', () => {
    const tx = openStateTransaction({
      snapshot: { progress: { total_phases: '18', completed_phases: '11', total_plans: '150', completed_plans: '150' } },
      resync: true,
      explicitProgressField: true,
      bodyDeltas: neutralBodyDeltasForMatrix(),
    });
    const { postFm } = applyStatePreservation({
      transaction: tx,
      postFm: { progress: { total_phases: '2', completed_phases: '0', total_plans: '1', completed_plans: '0' } },
    });
    assert.deepStrictEqual(postFm.progress, { total_phases: '2', completed_phases: '0', total_plans: '1', completed_plans: '0' });
  });
});

describe('ADR-3473 §8.6 matrix row 36: property — preservation never drops a curated key the derived block lacks', () => {
  // Scoped to `progress`, the one preserve-always/progress-ratchet field
  // this phase's centerpiece logic governs (this file's other property test,
  // "#3468 matrix C3" above, already covers the generic preserve-when-
  // unchanged dispatch as a property — a whitespace/empty-string curated
  // value is deliberately NOT restored there, by long-standing design, so a
  // property phrased over that generic field set would produce a false
  // failure unrelated to this phase's change).
  const progressCounterArb = fc.oneof(
    fc.integer({ min: 0, max: 999 }),
    fc.integer({ min: 0, max: 999 }).map(String),
  );
  const progressBlockArb = fc.record({
    total_phases: progressCounterArb,
    completed_phases: progressCounterArb,
    total_plans: progressCounterArb,
    completed_plans: progressCounterArb,
    percent: progressCounterArb,
  });

  test('preservationNeverDropsACuratedKey', () => {
    fc.assert(
      fc.property(
        fc.option(progressBlockArb, { nil: undefined }),
        fc.option(progressBlockArb, { nil: undefined }),
        fc.boolean(),
        (curatedProgress, derivedProgress, resync) => {
          const snapshot = curatedProgress !== undefined ? { progress: curatedProgress } : {};
          const postFm = derivedProgress !== undefined ? { progress: derivedProgress } : {};
          const tx = openStateTransaction({ snapshot, resync, bodyDeltas: neutralBodyDeltasForMatrix() });
          const r = applyStatePreservation({ transaction: tx, postFm });

          if (curatedProgress !== undefined && derivedProgress === undefined) {
            if (!Object.prototype.hasOwnProperty.call(r.postFm, 'progress')) {
              throw new Error(
                `curated key 'progress' dropped: curated=${JSON.stringify(curatedProgress)} ` +
                `derived=${JSON.stringify(derivedProgress)} resync=${resync} result=${JSON.stringify(r.postFm)}`,
              );
            }
          }
          return true;
        },
      ),
      // Seeded and bounded per repo convention; replay data (the exact
      // curated/derived/resync triple) is printed via the thrown Error
      // above on any failure.
      { seed: 3871, numRuns: 300 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4129: the resync arm of `applyPreserveAlways` (rows 8-14 of .gsd/bug/
// fix-4129-completed-phases-recompute/50-test-matrix.md). A resyncing write
// whose scan MEASURED something now runs the declared `progress-ratchet`
// merge instead of wholesale-replacing the curated block — the write path
// finally enforces the same monotonic property the read path
// (`shouldPreserveExistingProgress`) always has. The #3756 unmeasured guard
// and the #3242/#3871 explicit-progress contract are unchanged (pinned by the
// blocks above and by tests/frontmatter.test.cjs).
// ─────────────────────────────────────────────────────────────────────────────

describe('#4129: resyncing measured write ratchets the progress block', () => {
  function resyncMerge(curatedProgress, derivedProgress, extra = {}) {
    const tx = openStateTransaction({
      snapshot: { progress: { ...curatedProgress } },
      resync: true,
      bodyDeltas: neutralBodyDeltasForMatrix(),
      ...extra,
    });
    return applyStatePreservation({ transaction: tx, postFm: { progress: { ...derivedProgress } } });
  }

  test('resyncRatchetKeepsCuratedCompletedWhenDerivedUnderCounts', () => {
    // The issue's exact shape: derived 2 (a stale-dated sibling verification)
    // vs curated 3 (the ROADMAP truth a hand-fix or earlier correct write left).
    const r = resyncMerge(
      { total_phases: 18, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 17 },
      { total_phases: 18, completed_phases: 2, total_plans: 6, completed_plans: 6, percent: 11 },
    );
    assert.deepStrictEqual(
      r.postFm.progress,
      { total_phases: 18, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 17 },
      '#4129: a measured resync must never move completed counters DOWN — totals derived, completed curated, percent recomputed from the merged counters (3/18=17)',
    );
    assert.strictEqual(r.mutated, true, 'the merge actually changed the derived block');
  });

  test('resyncRatchetStillLetsCompletedMoveUp', () => {
    // Genuine completion: derived ABOVE curated must ratchet up, and percent follows.
    const r = resyncMerge(
      { total_phases: 18, completed_phases: 2, total_plans: 6, completed_plans: 6, percent: 11 },
      { total_phases: 18, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 17 },
    );
    assert.deepStrictEqual(
      r.postFm.progress,
      { total_phases: 18, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 17 },
      '#4129: the ratchet is up-only, never a freeze — a genuine increment still lands',
    );
  });

  test('resyncRatchetMixedSidesRecomputePercentFromMergedCounters', () => {
    // Mixed: derived completed_plans ratchets up, curated completed_phases
    // survives — percent must be recomputed from the MERGED counters
    // (min(54/54 plans, 5/? phases capped by plan fraction), never either
    // side's stale stored percent.
    const r = resyncMerge(
      { total_plans: 54, completed_plans: 50, completed_phases: 5, percent: 93 },
      { total_plans: 54, completed_plans: 54, completed_phases: 1, percent: 50 },
    );
    assert.strictEqual(r.postFm.progress.completed_plans, 54, 'derived completed_plans (54 > 50) ratchets up');
    assert.strictEqual(r.postFm.progress.completed_phases, 5, 'curated completed_phases (5 > 1) survives — never down');
    // min(54/54, 5/5-with-no-total... completed_phases 5, total_phases absent) —
    // computeProgressPercent with only plan data present: min(1.0, plan)=100? No:
    // phase data absent → phaseFraction=1 → min(1, 1) = 100.
    assert.strictEqual(r.postFm.progress.percent, 100, 'percent is recomputed from the merged counters through the completion-ratio kernel');
  });

  test('resyncRatchetCoercesStringScalarsThroughToFiniteNumber', () => {
    // Frontmatter scalars arrive as STRINGS ("2", not 2) — the comparison
    // must coerce (scanMeasuredSomething's own convention), never `typeof`.
    const r = resyncMerge(
      { total_phases: 18, completed_phases: 3, percent: 17 },
      { total_phases: '18', total_plans: '6', completed_phases: '2', completed_plans: '6', percent: 11 },
    );
    assert.strictEqual(r.postFm.progress.completed_phases, 3, 'string "2" must compare numerically against curated 3 — curated survives');
    assert.strictEqual(r.postFm.progress.total_phases, '18', 'string totals take the derived value verbatim (both directions)');
    assert.strictEqual(r.postFm.progress.percent, 17, 'percent recomputed from merged counters (3/18)');
  });

  test('resyncRatchetIsANoOpWhenDerivedEqualsCurated', () => {
    // The #4094 withheld shape arrives here: the scan fell back to the stored
    // counters, so derived == curated and the merge must not report a
    // mutation (the #948 no-op-write family).
    const block = { total_phases: 18, completed_phases: 3, total_plans: 6, completed_plans: 6, percent: 17 };
    const r = resyncMerge(block, { ...block });
    assert.strictEqual(r.mutated, false, 'derived === curated → no mutation (withheld shape is untouched)');
    assert.deepStrictEqual(r.postFm.progress, block);
  });

  test('resyncRatchetDoesNotRecomputeAWithheldPercent', () => {
    // Derived percent ABSENT (an upstream #1761/#3217 withhold): the merge never computes one.
    // #7266: the STORED one stays only when all four merged counters equal the stored ones.
    const unchanged = resyncMerge(
      { total_phases: 5, completed_phases: 5, percent: 7 },
      { total_phases: 5, completed_phases: 2 },
      { percentWithheld: true },
    );
    assert.strictEqual(unchanged.postFm.progress.completed_phases, 5, 'curated completed counter survives');
    assert.strictEqual(unchanged.postFm.progress.percent, 7, 'the stored percent stays as stored, not recomputed');

    const changed = resyncMerge(
      { total_phases: 5, completed_phases: 5, percent: 100 },
      { total_phases: 6, completed_phases: 2 },
      { percentWithheld: true },
    );
    assert.ok(!('percent' in changed.postFm.progress), 'a changed counter removes the percent');
  });

  test('explicitProgressFieldDoesNotLowerCompletedCountersOnMeasuredScan', () => {
    // #7455: naming a progress field resyncs the totals, but a completed
    // counter still never moves down.
    const r = resyncMerge(
      { total_phases: 18, completed_phases: 3, percent: 17 },
      { total_phases: 18, completed_phases: 2, percent: 11 },
      { explicitProgressField: true },
    );
    assert.deepStrictEqual(r.postFm.progress, { total_phases: 18, completed_phases: 3, percent: 17 });
  });

  test('a named percent stands when nothing is measured (#7455)', () => {
    const r = resyncMerge(
      { total_phases: 18, completed_phases: 3, percent: 17 },
      { percent: 80 },
      { explicitProgressField: true, namedPercent: 80 },
    );
    assert.deepStrictEqual(r.postFm.progress, { total_phases: 18, completed_phases: 3, percent: 80 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4243 follow-up: stateReplaceProgressPercent's bold branch is anchored to
// line start, exactly like stateReplaceField's #4453 fix. The pre-fix bold
// pattern carried no ^ and no /m, so a bold percent-ish label quoted
// MID-SENTENCE inside prose — an Accumulated Context bullet mentioning
// `**Progress:**` — captured the machine-segment rewrite and destroyed the
// rest of its line, silently, while the real Progress line stayed stale (the
// callers — cmdStateUpdateProgress, syncCore's percent arm,
// applyPostSyncPreservation — all feed the whole document). #2177's recorded
// protections (frontmatter stripped, suffix preserved, plain-form fallback,
// bold-beats-plain priority among LINE-START forms) are unchanged; per the
// maintainer ruling (2026-09-07), #2177's incidental bold-anywhere matching
// was not load-bearing.
// ─────────────────────────────────────────────────────────────────────────────
describe('stateReplaceProgressPercent — anchored bold form leaves prose lookalikes untouched (#4243 follow-up)', () => {
  // The corruption shape: a bold label quoted for documentation purposes
  // inside a bullet, with the real status line in the plain template form.
  // The value after the label has NO percent, so the pre-fix whole-value
  // replacement destroyed the rest of the sentence.
  const PROSE_LINE =
    '- [2026-07-15] Progress dashboard: the **Progress:** field is machine-managed by state update-progress; do not hand-edit.';

  const SEGMENT = (bars) => `[${'█'.repeat(bars)}${'░'.repeat(10 - bars)}]`;

  // ROW 1 — the failing-first regression. The lookalike must survive
  // byte-identically and the REAL plain line must take the update.
  test('issue repro: mid-sentence **Progress:** lookalike survives, real plain line updates', () => {
    const input = [
      '## Current Position',
      '',
      'Phase: 1 of 1',
      'Plan: 2 of 2',
      'Status: Executing Phase 1',
      '',
      'Progress: [█████░░░░░] 50% (1/2 plans done)',
      '',
      '## Accumulated Context',
      '',
      '### Decisions',
      '',
      PROSE_LINE,
      '',
    ].join('\n');
    const result = stateReplaceProgressPercent(input, 0);
    assert.notEqual(result, null, 'the real plain Progress line must still match');
    assert.ok(
      result.includes(PROSE_LINE),
      `prose lookalike must survive byte-identically, got:\n${result}`,
    );
    assert.ok(
      result.includes(`Progress: ${SEGMENT(0)} 0% (1/2 plans done)`),
      `the real plain line's machine segment must update with the suffix intact, got:\n${result}`,
    );
    assert.ok(
      !result.includes('the **Progress:** ['),
      'the rewrite must not bleed a machine segment into the prose occurrence',
    );
  });

  test('lookalike ordered BEFORE the real bold line: prose survives, line-start bold line updates', () => {
    const input = [
      '## Accumulated Context',
      '',
      PROSE_LINE,
      '',
      '## Current Position',
      '',
      '**Progress:** [█████░░░░░] 50% (2/4 plans done; blocked on API keys)',
      '',
    ].join('\n');
    const result = stateReplaceProgressPercent(input, 75);
    assert.notEqual(result, null);
    assert.ok(result.includes(PROSE_LINE), `prose lookalike must survive, got:\n${result}`);
    assert.ok(
      result.includes(`**Progress:** ${SEGMENT(8)} 75% (2/4 plans done; blocked on API keys)`),
      `the real line-start bold line's machine segment must update with the suffix intact, got:\n${result}`,
    );
  });

  test('lookalike whose value carries a percent: prose percent is not swapped, real plain line updates', () => {
    const lookalike = '- The **Progress:** bar read 20% last week; see the archived thread.';
    const input = [
      'Progress: [█████░░░░░] 50% (1/2 plans done)',
      '',
      '## Accumulated Context',
      '',
      lookalike,
      '',
    ].join('\n');
    const result = stateReplaceProgressPercent(input, 0);
    assert.notEqual(result, null);
    assert.ok(
      result.includes(lookalike),
      `the prose percent must not be swapped into a machine segment, got:\n${result}`,
    );
    assert.ok(
      result.includes(`Progress: ${SEGMENT(0)} 0% (1/2 plans done)`),
      'the real plain line must take the update',
    );
  });

  test('mid-sentence lookalike with no real line: returns null (honest absence), never a rewrite', () => {
    const input = `Some prose sentence quoting a **Progress:** label mid-sentence, plus trailing words.`;
    assert.equal(stateReplaceProgressPercent(input, 40), null);
  });

  test('mid-word lookalike with no real line: returns null', () => {
    const input = 'Prose mentions text**Progress:**tail mid-word and nothing else.';
    assert.equal(stateReplaceProgressPercent(input, 40), null);
  });

  // Negative space: an INDENTED line-start bold line is still the status line
  // (the leading class is same-line whitespace only, #4010's idiom), and the
  // indent is preserved.
  test('indented line-start bold line still updates, indent preserved', () => {
    const input = '  **Progress:** [█████░░░░░] 50%';
    const result = stateReplaceProgressPercent(input, 100);
    assert.equal(result, `  **Progress:** ${SEGMENT(10)} 100%`);
  });

  // Negative space + fix-shape pin: leading blank lines before the label are
  // NOT swallowed. The anchor's leading class is same-line whitespace only
  // (`[ \t]*`); the naive `^\s*` variant would consume the newlines into the
  // match and drop them on rebuild (#4010 hazard, rejected in #4453).
  test('leading blank lines before a line-start bold label survive byte-identically', () => {
    const input = '\n\n**Progress:** [█████░░░░░] 50%';
    const result = stateReplaceProgressPercent(input, 40);
    assert.equal(result, `\n\n**Progress:** ${SEGMENT(4)} 40%`);
  });

  // Negative space: #2177's priority is unchanged among LINE-START forms — a
  // real bold status line still beats the plain form, so an earlier free-text
  // plain `Progress:` line cannot capture the rewrite ahead of it.
  test('line-start bold still beats the plain form; earlier free-text plain line untouched (#2177)', () => {
    const freeText = 'Progress: tracked in the weekly thread, do not edit this line by hand';
    const input = `${freeText}\n\n**Progress:** [█████░░░░░] 50%\n`;
    const result = stateReplaceProgressPercent(input, 75);
    assert.notEqual(result, null);
    assert.ok(result.includes(freeText), 'the free-text plain line must stay byte-identical');
    assert.ok(
      result.includes(`**Progress:** ${SEGMENT(8)} 75%`),
      'the line-start bold status line is the one rewritten',
    );
  });

  // Negative space: first-occurrence-wins among line-start bold lines.
  test('two line-start bold occurrences: only the first is replaced', () => {
    const input = '**Progress:** [█████░░░░░] 50%\n**Progress:** [████░░░░░░] 40%';
    const result = stateReplaceProgressPercent(input, 10);
    assert.equal(result, `**Progress:** ${SEGMENT(1)} 10%\n**Progress:** [████░░░░░░] 40%`);
  });

  // Negative space: the plain-form fallback (#2177's plain path) is unchanged
  // when no bold line exists at all — machine-segment-only swap, suffix kept.
  test('plain-form fallback unchanged: no bold anywhere, plain line updates with suffix intact', () => {
    const input = 'Progress: [██░░░░░░░░] 20% (1/2 plans done; next: verification)';
    const result = stateReplaceProgressPercent(input, 50);
    assert.notEqual(result, null);
    assert.equal(result, `Progress: ${SEGMENT(5)} 50% (1/2 plans done; next: verification)`);
  });

  // Negative space: #2177's core — the YAML frontmatter `progress:` key is
  // never a match target; the block survives byte-identically.
  test('frontmatter progress: key never matched — block survives byte-identically (#2177)', () => {
    const fm = [
      '---',
      'progress:',
      '  total_plans: 2',
      '  completed_plans: 1',
      '  percent: 50',
      '---',
      '',
    ].join('\n');
    const input = `${fm}# Project State\n\nProgress: [█████░░░░░] 50% (1/2 plans done)\n\n## Accumulated Context\n\n${PROSE_LINE}\n`;
    const result = stateReplaceProgressPercent(input, 0);
    assert.notEqual(result, null);
    assert.ok(
      result.startsWith(fm),
      `the frontmatter block must survive byte-identically, got:\n${result}`,
    );
    assert.ok(result.includes('  percent: 50'), 'the frontmatter percent line is untouched');
    assert.ok(result.includes(PROSE_LINE), 'the prose lookalike survives');
    assert.ok(
      result.includes(`Progress: ${SEGMENT(0)} 0% (1/2 plans done)`),
      'the real plain line takes the update',
    );
  });

  test('CRLF document: lookalike survives with CRLF intact, real plain line updates', () => {
    const input = [
      'Progress: [█████░░░░░] 50% (1/2 plans done)',
      '',
      '## Accumulated Context',
      '',
      PROSE_LINE,
      '',
    ].join('\r\n');
    const result = stateReplaceProgressPercent(input, 0);
    assert.notEqual(result, null);
    assert.ok(result.includes(PROSE_LINE), `prose lookalike must survive, got:\n${result}`);
    assert.ok(result.includes('\r\n'), 'CRLF endings must be preserved');
    assert.ok(
      result.includes(`Progress: ${SEGMENT(0)} 0% (1/2 plans done)`),
      'the real plain line must take the update',
    );
  });
});

// ---------------------------------------------------------------------------
// C1 of epic #4629 (ADR-4629 §8.1) — the StateWriteIntent type surface.
// StateWriteIntent EXTENDS StateTransaction, adding the §8.1 concepts: field/
// section assertions marked required-vs-best-effort, plus a declared mutation
// scope (narrow | broad). C1 ships the type + constructor (no caller migrated —
// §8.1's caller-side rule is Required — Phase 2); C2+ consume it. Frozen like its
// base so a transaction cannot be mutated after construction.
describe('C1 (ADR-4629 §8.1): StateWriteIntent type surface', () => {
  const transition = require('../gsd-core/bin/lib/state-transition.cjs');
  // #7456 (ADR-4629 §8.6): an open intent names its subject.
  const createStateWriteIntent = (tx, init) => transition.createStateWriteIntent(
    tx, { subject: { kind: 'phase', ref: '1' }, ...init });

  test('createStateWriteIntent extends a StateTransaction with assertions + declared scope', () => {
    const base = openStateTransaction({ snapshot: {} });
    const intent = createStateWriteIntent(base, {
      assertions: [
        { field: 'Progress', requirement: 'required' },
        { field: 'Notes', requirement: 'best-effort' },
      ],
      scope: 'narrow',
    });
    // still a StateTransaction (IS-A: every base field carried through)
    assert.strictEqual(intent.kind, 'open');
    assert.strictEqual(typeof intent.snapshot, 'object');
    assert.strictEqual(intent.resync, false);
    // plus the §8.1 additions
    assert.deepStrictEqual(
      intent.assertions.map((a) => [a.field, a.requirement]),
      [['Progress', 'required'], ['Notes', 'best-effort']],
    );
    assert.strictEqual(intent.scope, 'narrow');
    assert.ok(Object.isFrozen(intent), 'StateWriteIntent must be frozen like StateTransaction');
  });

  test('createStateWriteIntent defaults scope to narrow and assertions to [] when omitted', () => {
    const intent = createStateWriteIntent(openStateTransaction({ snapshot: {} }), {});
    assert.deepStrictEqual(intent.assertions, []);
    assert.strictEqual(intent.scope, 'narrow');
  });

  test('createStateWriteIntent rejects an absent base transaction (construction failure, per §8.6 posture)', () => {
    assert.throws(() => createStateWriteIntent(null, { scope: 'narrow' }), /transaction/i);
  });

  // C2 (#4866, ADR-4629 §8.2): an assertion may name a whole body SECTION and carry
  // its intended post-value. Both are optional, so a C1-shaped assertion stays
  // exactly { field, requirement } (no undefined keys leak into the frozen shape).
  test('createStateWriteIntent carries C2 target/value only when set', () => {
    const intent = createStateWriteIntent(openStateTransaction({ snapshot: {} }), {
      assertions: [
        { field: 'Status', requirement: 'required' },
        { field: 'Blockers/Concerns', requirement: 'required', target: 'section', value: 'None yet.' },
      ],
    });
    assert.deepStrictEqual(Object.keys(intent.assertions[0]), ['field', 'requirement']);
    assert.deepStrictEqual({ ...intent.assertions[1] }, {
      field: 'Blockers/Concerns', requirement: 'required', target: 'section', value: 'None yet.',
    });
    assert.ok(Object.isFrozen(intent.assertions[1]));
  });

  // #4935 review: §8.2 judges only `required` assertions, so a mistyped
  // requirement (`'Required'`, `'mandatory'`) would be silently skipped (fail-open).
  // Construction rejects it, like an unknown target; scope gets the same posture.
  test('createStateWriteIntent rejects an unknown requirement or scope', () => {
    const base = openStateTransaction({ snapshot: {} });
    for (const requirement of ['Required', 'mandatory', undefined]) {
      assert.throws(
        () => createStateWriteIntent(base, { assertions: [{ field: 'Status', requirement }] }),
        { code: 'STATE_WRITE_INTENT_REQUIREMENT_INVALID' },
      );
    }
    assert.throws(
      () => createStateWriteIntent(base, { scope: 'wide' }),
      { code: 'STATE_WRITE_INTENT_SCOPE_INVALID' },
    );
    // Twins: both known values of each still construct.
    for (const requirement of ['required', 'best-effort']) {
      assert.strictEqual(createStateWriteIntent(base, { assertions: [{ field: 'Status', requirement }] }).assertions[0].requirement, requirement);
    }
    for (const scope of ['narrow', 'broad']) {
      assert.strictEqual(createStateWriteIntent(base, { scope }).scope, scope);
    }
  });
});

// ----------------------------------------------------------------------------
// #4945 — a wrapped **Current focus:** value is replaced whole
// ----------------------------------------------------------------------------

const { splitLines: splitLines4945 } = require('../gsd-core/bin/lib/text-lines.cjs');
const clock4945 = Object.freeze({
  today: () => '2026-10-15',
  localToday: () => '2026-10-15',
  nowIso: () => '2026-10-15T12:00:00.000Z',
});

const beginPhase4945 = (content, extra = {}) =>
  transitionCore(
    content,
    { kind: 'beginPhase', phaseNumber: 49, phaseName: 'Next Phase', planCount: 3, ...extra },
    { clock: clock4945, sourcePath: '.planning/STATE.md' },
  ).content;

const state4945 = (focusBlock) => `# Project State

**Current Phase:** 48
**Status:** Verifying
${focusBlock}

## Current Position
Phase: 48 (Old) — VERIFYING
Plan: 17 of 17 in current phase
Status: Verifying
Last activity: 2026-10-01 -- done
`;

describe('#4945 multiline **Current focus:** is replaced whole', () => {
  test('a value wrapped onto a second line leaves no orphaned tail', () => {
    const out = beginPhase4945(state4945(
      '**Current focus:** Phase 48 — Survivable State Writes and\nHonest Gate Recovery), executing 17 plans across 11 waves.',
    ));
    const lines = splitLines4945(out);
    const at = lines.findIndex((l) => l.startsWith('**Current focus:**'));
    assert.equal(lines[at], '**Current focus:** Phase 49 — Next Phase');
    assert.equal(lines[at + 1], '', 'the line after the new focus is the blank separator, not the old tail');
    assert.doesNotMatch(out, /Honest Gate Recovery/);
    assert.doesNotMatch(out, /across 11 waves/);
  });

  test('a value wrapped onto three lines is replaced whole', () => {
    const out = beginPhase4945(state4945('**Current focus:** one\ntwo\nthree'));
    assert.doesNotMatch(out, /\btwo\b|\bthree\b/);
    assert.match(out, /\*\*Current focus:\*\* Phase 49 — Next Phase\n\n## Current Position/);
  });

  test('CONTROL: a single-line focus is replaced exactly as before', () => {
    const out = beginPhase4945(state4945('**Current focus:** Phase 48 — Old'));
    assert.match(out, /\*\*Current focus:\*\* Phase 49 — Next Phase\n\n## Current Position/);
  });

  test('CONTROL: a sibling field directly below is not part of the value', () => {
    const out = beginPhase4945(state4945('**Current focus:** Phase 48 — Old\n**Next step:** run the verifier'));
    assert.match(out, /\*\*Current focus:\*\* Phase 49 — Next Phase\n\*\*Next step:\*\* run the verifier/);
  });

  test('CONTROL: prose after a blank line is not part of the value', () => {
    const out = beginPhase4945(state4945('**Current focus:** Phase 48 — Old\n\nA note the author wrote.'));
    assert.match(out, /\*\*Current focus:\*\* Phase 49 — Next Phase\n\nA note the author wrote\./);
  });

  test('CONTROL: a heading directly below is not part of the value', () => {
    const out = beginPhase4945(state4945('**Current focus:** Phase 48 — Old\n### Notes\ntext'));
    assert.match(out, /\*\*Current focus:\*\* Phase 49 — Next Phase\n### Notes\ntext/);
  });

  test('a wrapped value in a CRLF document is replaced whole and keeps its CRLF endings', () => {
    const crlf = state4945('**Current focus:** Phase 48 — Old and\nwrapped tail').replace(/\n/g, '\r\n');
    const out = beginPhase4945(crlf);
    assert.doesNotMatch(out, /wrapped tail/);
    assert.match(out, /\*\*Current focus:\*\* Phase 49 — Next Phase\r\n\r\n## Current Position/);
    assert.doesNotMatch(out.replace(/\r\n/g, ''), /[\r\n]/);
  });

  test('CONTROL: an empty first line has no value to continue, so the line below is kept', () => {
    const out = beginPhase4945(state4945('**Current focus:**\nA note the author wrote directly below.'));
    assert.match(out, /\*\*Current focus:\*\*\s?Phase 49 — Next Phase\nA note the author wrote directly below\./);
  });

  test('CONTROL: a mid-sentence mention is still not matched (#4469)', () => {
    const body = state4945('') + '\n- decided about **Current focus:** wording earlier\n';
    const out = beginPhase4945(body);
    assert.match(out, /- decided about \*\*Current focus:\*\* wording earlier/);
  });
});

// #5165: is STATE already positioned past a phase being re-completed?
{
  const { isStatePastPhase } = require('../gsd-core/bin/lib/state-transition.cjs');

  describe('#5165 isStatePastPhase', () => {
    const fmState = (phase) => `---\ncurrent_phase: ${phase}\n---\n\n# S\n`;
    const bodyState = (line) => `# S\n\n## Current Position\n\n${line}\n`;

    test('past only when strictly greater (limit-1, limit, limit+1)', () => {
      assert.equal(isStatePastPhase(fmState('"3"'), 4), false);
      assert.equal(isStatePastPhase(fmState('"4"'), 4), false);
      assert.equal(isStatePastPhase(fmState('"5"'), 4), true);
    });

    test('zero-padded, dotted and body-only positions compare as phase numbers', () => {
      assert.equal(isStatePastPhase(fmState('"04"'), 3), true);
      assert.equal(isStatePastPhase(fmState('"04.1"'), 4), true);
      assert.equal(isStatePastPhase(fmState('"04.1"'), 5), false);
      assert.equal(isStatePastPhase(bodyState('Phase: 4 of 4 (Four)'), 3), true);
      assert.equal(isStatePastPhase(bodyState('Phase: 4 of 4 (Four)'), 4), false);
    });

    test('a `Phase N` position names phase N (limit-1, limit, limit+1)', () => {
      assert.equal(isStatePastPhase(fmState('"Phase 3"'), 4), false);
      assert.equal(isStatePastPhase(fmState('"Phase 4"'), 4), false);
      assert.equal(isStatePastPhase(fmState('"Phase 5"'), 4), true);
      assert.equal(isStatePastPhase(fmState('"phase 5 of 9"'), 4), true);
      assert.equal(isStatePastPhase(bodyState('Phase: Phase 5 of 9 (Five)'), 4), true);
    });

    test('an absent or unparseable position is not past', () => {
      assert.equal(isStatePastPhase('# S\n', 1), false);
      assert.equal(isStatePastPhase(fmState('"[GSD.02] x"'), 1), false);
      assert.equal(isStatePastPhase(bodyState('Phase: not started'), 1), false);
    });
  });

}

// ─── #5619: state.planned-phase's progress merge on STRING-valued frontmatter ─────────────────
//
// `state.planned-phase` writes its progress block through the `progress-ratchet` merge with
// `deriveProgressKeys: true` (src/state.cts cmdStatePlannedPhase). That arm compared completed counters
// with `typeof === 'number'`, but parsed frontmatter scalars are STRINGS ("2", not 2): both sides read as
// -Infinity, the #2969 ratchet-up never fired, and `percent` kept the disk-derived value beside the
// stored counters, so a block like 1/2 phases, 1/2 plans could be written at 0%. Every fixture below
// uses the string spelling production emits; the numeric spelling is covered above.

/** The progress block `state.planned-phase` leaves: `curated` is the stored block, `derived` the disk scan. */
function plannedPhaseMerge(curated, derived, { deriveProgressKeys = true, percentWithheld = false } = {}) {
  const transaction = openStateTransaction({
    snapshot: { progress: curated },
    resync: false,
    percentWithheld,
    ...(deriveProgressKeys ? { deriveProgressKeys: true } : {}),
    bodyDeltas: neutralBodyDeltasForMatrix(),
  });
  return applyStatePreservation({ transaction, postFm: { progress: derived } }).postFm.progress;
}

function percentOf(block) {
  return computeProgressPercent(
    toFiniteNumber(block.completed_plans),
    toFiniteNumber(block.total_plans),
    toFiniteNumber(block.completed_phases),
    toFiniteNumber(block.total_phases),
    SCOPE.COMPLETE,
  );
}

describe('state.planned-phase progress merge on string-valued frontmatter (#5619)', () => {
  test('stored counters above derived: percent follows the written counters (#5619)', () => {
    const written = plannedPhaseMerge(
      { total_plans: '2', completed_plans: '1', total_phases: '2', completed_phases: '1', percent: '50' },
      { total_plans: '2', completed_plans: '0', total_phases: '2', completed_phases: '0', percent: 0 },
    );
    assert.equal(toFiniteNumber(written.completed_plans), 1, 'the stored counter is kept');
    assert.equal(toFiniteNumber(written.completed_phases), 1, 'the stored counter is kept');
    assert.equal(toFiniteNumber(written.percent), percentOf(written), 'percent is computed over the counters written');
    assert.equal(toFiniteNumber(written.percent), 50);
  });

  test('a derived completed_plans above stored ratchets up on string scalars (#5619)', () => {
    const written = plannedPhaseMerge(
      { total_plans: '3', completed_plans: '0', total_phases: '0', completed_phases: '0', percent: '0' },
      { total_plans: '3', completed_plans: '1', total_phases: '0', completed_phases: '0', percent: 33 },
    );
    assert.equal(toFiniteNumber(written.completed_plans), 1, 'the larger on-disk count is written');
    assert.equal(toFiniteNumber(written.percent), percentOf(written), 'percent follows the ratcheted counter');
  });

  test('a derived count below stored never lowers a counter (#5619)', () => {
    const written = plannedPhaseMerge(
      { total_plans: '54', completed_plans: '50', total_phases: '2', completed_phases: '1', percent: '50' },
      { total_plans: '54', completed_plans: '47', total_phases: '2', completed_phases: '1', percent: 50 },
    );
    assert.equal(written.completed_plans, '50');
    assert.equal(toFiniteNumber(written.percent), percentOf(written));
  });

  test('an equal count keeps the stored value and spelling (#5619)', () => {
    const written = plannedPhaseMerge(
      { total_plans: '4', completed_plans: '2', total_phases: '1', completed_phases: '0', percent: '0' },
      { total_plans: '4', completed_plans: 2, total_phases: '1', completed_phases: 0, percent: 0 },
    );
    assert.strictEqual(written.completed_plans, '2', 'the stored string spelling stands on a tie');
  });

  test('ratchet boundary: below, at, above the stored count (#5619)', () => {
    const stored = 5;
    for (const [derivedCount, expected] of [[stored - 1, stored], [stored, stored], [stored + 1, stored + 1]]) {
      const written = plannedPhaseMerge(
        { total_plans: '9', completed_plans: String(stored), total_phases: '0', completed_phases: '0', percent: '55' },
        { total_plans: '9', completed_plans: String(derivedCount), total_phases: '0', completed_phases: '0', percent: 50 },
      );
      assert.equal(toFiniteNumber(written.completed_plans), expected, `derived ${derivedCount} against stored ${stored}`);
      assert.equal(toFiniteNumber(written.percent), percentOf(written), `percent coherent at derived ${derivedCount}`);
    }
  });

  test('a withheld derived percent is never computed (#5619, #7266)', () => {
    const stored = { total_plans: '2', completed_plans: '1', total_phases: '2', completed_phases: '1', percent: '7' };
    const withheld = { percentWithheld: true };
    const unchanged = plannedPhaseMerge(stored, { total_plans: '2', completed_plans: '0', total_phases: '2', completed_phases: '0' }, withheld);
    assert.strictEqual(unchanged.percent, '7', 'counters unchanged: the stored percent stays, as spelled');
    const changed = plannedPhaseMerge(stored, { total_plans: '3', completed_plans: '0', total_phases: '2', completed_phases: '0' }, withheld);
    assert.equal('percent' in changed, false, 'a changed counter: no percent, stored or computed');
  });

  test('numeric and string scalars give the same merge (#5619)', () => {
    const asNumbers = plannedPhaseMerge(
      { total_plans: 3, completed_plans: 0, total_phases: 0, completed_phases: 0, percent: 0 },
      { total_plans: 3, completed_plans: 1, total_phases: 0, completed_phases: 0, percent: 33 },
    );
    const asStrings = plannedPhaseMerge(
      { total_plans: '3', completed_plans: '0', total_phases: '0', completed_phases: '0', percent: '0' },
      { total_plans: '3', completed_plans: '1', total_phases: '0', completed_phases: '0', percent: 33 },
    );
    assert.equal(toFiniteNumber(asNumbers.completed_plans), toFiniteNumber(asStrings.completed_plans));
    assert.equal(toFiniteNumber(asNumbers.percent), toFiniteNumber(asStrings.percent));
  });

  test('totals take the derived value in both directions (#5619)', () => {
    const grown = plannedPhaseMerge(
      { total_plans: '2', completed_plans: '2', total_phases: '1', completed_phases: '1', percent: '100' },
      { total_plans: '4', completed_plans: '2', total_phases: '1', completed_phases: '1', percent: 50 },
    );
    assert.equal(toFiniteNumber(grown.total_plans), 4);
    const shrunk = plannedPhaseMerge(
      { total_plans: '6', completed_plans: '2', total_phases: '1', completed_phases: '0', percent: '0' },
      { total_plans: '3', completed_plans: '2', total_phases: '1', completed_phases: '0', percent: 0 },
    );
    assert.equal(toFiniteNumber(shrunk.total_plans), 3);
  });

  test('a body-only write still restores progress wholesale (#5619)', () => {
    const curated = { total_plans: '54', completed_plans: '50', percent: '93' };
    const written = plannedPhaseMerge(curated, { total_plans: '54', completed_plans: '54', percent: 100 }, { deriveProgressKeys: false });
    assert.deepEqual(written, curated, 'without the derive flag the stored block is restored as it was');
  });

  test('percent is coherent with the written counters for any counters (#5619)', () => {
    const spelled = fc.boolean();
    const count = fc.integer({ min: 0, max: 40 });
    fc.assert(
      fc.property(count, count, fc.integer({ min: 1, max: 40 }), spelled, spelled,
        (storedPlans, derivedPlans, totalPlans, storedAsString, derivedAsString) => {
          const totalPhases = 0; // no phase data: percent is the plan fraction alone
          const spell = (n, asString) => (asString ? String(n) : n);
          const storedDone = Math.min(storedPlans, totalPlans);
          const derivedDone = Math.min(derivedPlans, totalPlans);
          const written = plannedPhaseMerge(
            { total_plans: spell(totalPlans, storedAsString), completed_plans: spell(storedDone, storedAsString), total_phases: spell(totalPhases, storedAsString), completed_phases: spell(0, storedAsString), percent: spell(0, storedAsString) },
            { total_plans: spell(totalPlans, derivedAsString), completed_plans: spell(derivedDone, derivedAsString), total_phases: spell(totalPhases, derivedAsString), completed_phases: spell(0, derivedAsString), percent: 0 },
          );
          assert.equal(toFiniteNumber(written.completed_plans), Math.max(storedDone, derivedDone));
          assert.equal(toFiniteNumber(written.percent), percentOf(written));
        }),
      { seed: 5619, numRuns: 200 }, // deterministic and bounded (CONTRIBUTING: property tests pin the seed)
    );
  });
});

// #5320: planned-phase writes the plan line advance-plan reads (one owner, readPlanLines). Parity on generated
// recorded values, with the count at limit-1 / limit / limit+1 of the recorded position: the refusal reason, the
// bytes left alone on a refusal, and the position advance-plan reads after a write agree with an independent oracle.
// A document whose Total Plans in Phase line holds the count keeps its plan lines as written, as before.
describe('#5320 planned-phase and advance-plan read the same plan position', () => {
  const deps = { clock: fixedClock };
  const spec = fc.record({
    kind: fc.constantFrom('N', 'NofM', 'NofQ', 'NofX', 'TBD'),
    n: fc.integer({ min: 0, max: 9 }),
    m: fc.integer({ min: 1, max: 9 }),
    x: fc.constantFrom('5.5', '5/7', '5a'),
    rest: fc.constantFrom('', ' in current phase', ' - wave 2 done'),
  });
  const render = (s) => {
    if (s.kind === 'TBD') return 'TBD';
    if (s.kind === 'NofX') return `${s.n} of ${s.x}`; // a total the number continues into: no total to land on
    if (s.kind === 'N') return `${s.n}${s.rest}`;
    return `${s.n} of ${s.kind === 'NofM' ? s.m : '?'}${s.rest}`;
  };
  // #7460: advance-plan takes the position from the plan files. One plan more than the recorded total makes
  // it report the total and position it read from STATE.md.
  const adv = (content, total) => transitionCore(content, {
    kind: 'advancePlan',
    disk: { state: 'position', dir: '19-tbd', ordinal: 1, total, planName: '19-01-PLAN.md', openPlans: [], blocked: [] },
  }, deps).data;

  test('refusal reason, written position and untouched Total path match the oracle for generated values', () => {
    fc.assert(
      fc.property(
        fc.record({
          plan: fc.option(spec, { nil: null }),
          cur: fc.option(spec, { nil: null }),
          total: fc.boolean(),
          newPhase: fc.boolean(),
          off: fc.constantFrom(-1, 0, 1),
        }),
        ({ plan, cur, total, newPhase, off }) => {
          const lines = [`Phase: ${newPhase ? 18 : 19}`];
          if (plan) lines.push(`Plan: ${render(plan)}`);
          if (cur) lines.push(`Current Plan: ${render(cur)}`);
          if (total) lines.push('Total Plans in Phase: 5');
          lines.push('Status: Ready');
          const content = ['# Project State', '', '## Current Position', '', ...lines, ''].join('\n');
          const reads = [plan, cur].filter((s) => s !== null && s.kind !== 'TBD');
          const recorded = Math.max(0, ...reads.map((s) => s.n));
          const count = recorded + off;
          fc.pre(count >= 0);
          const r = transitionCore(content, { kind: 'plannedPhase', phaseNumber: 19, phaseName: 'Tbd', planCount: count }, deps);
          if (total) {
            // the Total path: no refusal, and each plan line stays as written
            return r.data?.refused === undefined && ['Plan', 'Current Plan'].every((f) => stateExtractField(r.content, f) === stateExtractField(content, f));
          }
          let want;
          if (!plan && !cur) want = ERROR_REASON.STATE_PLANS_NO_LINE;
          else if (!newPhase && (plan?.kind === 'NofX' || cur?.kind === 'NofX')) want = ERROR_REASON.STATE_PLANS_NO_LINE;
          else if (!newPhase && reads.length === 2 && reads[0].n !== reads[1].n) want = ERROR_REASON.AMBIGUOUS_PLAN_POSITION;
          else if (!newPhase && recorded > count) want = ERROR_REASON.PLANS_BELOW_POSITION;
          if (r.data?.refused?.reason !== want) return false;
          if (want !== undefined) return r.content === content && r.updated.length === 0;
          if (readRecordedPlanTotal(r.content) !== count) return false;
          const after = adv(r.content, count + 1);
          return after.error === undefined && after.previous_total === count && after.previous_plan === (newPhase ? 0 : recorded);
        },
      ),
      { numRuns: 400 },
    );
  });

  test('resolveCurrentPhaseId and the planned-phase same-phase test read the same recorded phase (recordedPhaseField parity)', () => {
    // the oracle is the stated ladder: frontmatter, body Current Phase, section Phase
    const { resolveCurrentPhaseId } = require('../gsd-core/bin/lib/state.cjs');
    const { extractFrontmatter, stripFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
    const phase = fc.option(fc.integer({ min: 1, max: 30 }), { nil: null });
    const planLine = (content) => stateExtractField(content, 'Plan');
    fc.assert(
      fc.property(phase, phase, phase, fc.constantFrom('above', 'inside', 'no-section'), (fmPhase, bodyPhase, sectionPhase, where) => {
        const section = where === 'no-section' ? ['Plan: 2 of 5', 'Status: Ready', ''] : [
          '## Current Position', '',
          ...(where === 'inside' && bodyPhase !== null ? [`Current Phase: ${bodyPhase}`] : []),
          ...(sectionPhase !== null ? [`Phase: ${sectionPhase}`] : []),
          'Plan: 2 of 5', 'Status: Ready', '',
        ];
        const content = [
          ...(fmPhase !== null ? ['---', `current_phase: ${fmPhase}`, '---'] : []),
          '# Project State', '',
          ...(where !== 'inside' && bodyPhase !== null ? [`**Current Phase:** ${bodyPhase}`, ''] : []),
          ...section,
        ].join('\n');
        const resolved = resolveCurrentPhaseId(extractFrontmatter(content), stripFrontmatter(content));
        const expected = fmPhase ?? bodyPhase ?? (where === 'no-section' ? null : sectionPhase);
        if (expected === null) return resolved === null;
        const run = (n) => transitionCore(content, { kind: 'plannedPhase', phaseNumber: n, phaseName: 'Tbd', planCount: 6 }, deps);
        return String(resolved) === String(expected)
          && planLine(run(expected).content) === '2 of 6'
          && planLine(run(expected + 1).content) === '0 of 6 in current phase';
      }),
      { numRuns: 300 },
    );
  });

  test('a shrinking total and an unfilled total are replaced', () => {
    const planned = (line, planCount) => transitionCore(
      ['# Project State', '', '## Current Position', '', 'Phase: 19', line, 'Status: Ready', ''].join('\n'),
      { kind: 'plannedPhase', phaseNumber: 19, phaseName: 'Tbd', planCount },
      deps,
    ).content;
    const planOf = (line, planCount) => stateExtractField(planned(line, planCount), 'Plan');
    assert.strictEqual(planOf('Plan: 1 of 10', 9), '1 of 9');
    assert.strictEqual(planOf('Plan: 1 of ?', 3), '1 of 3');
  });
});

describe('regressions (#5787): state begin-phase plan total', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const STATE_FIXTURE = [
    '# Project State',
    '',
    '## Current Position',
    '',
    'Phase: 3 (x) — PLANNED',
    'Plan: 0 of 0',
    'Total Plans in Phase: 5',
    'Status: Planned',
    '',
  ].join('\n');

  // Cleanup is registered before any step that can throw, so a failing run never leaks the temp dir.
  function beginPhaseWithPlans(plansArgs, t) {
    const tmpDir = createTempProject('gsd-5787-');
    t.after(() => cleanup(tmpDir));
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, STATE_FIXTURE, 'utf-8');
    const result = runGsdTools(`state begin-phase --phase 3 --name x${plansArgs}`, tmpDir);
    const content = fs.readFileSync(statePath, 'utf-8');
    return {
      result,
      planField: stateExtractField(content, 'Plan'),
      totalField: stateExtractField(content, 'Total Plans in Phase'),
    };
  }

  test('--plans 0 records a plan total of 0, not the unknown placeholder', (t) => {
    const { result, planField, totalField } = beginPhaseWithPlans(' --plans 0', t);
    assert.equal(result.success, true, `begin-phase should succeed: ${result.error}`);
    assert.equal(planField, '1 of 0');
    assert.equal(totalField, '0');
  });

  test('--plans 1 records a plan total of 1 (boundary: limit+1 of zero)', (t) => {
    const { result, planField, totalField } = beginPhaseWithPlans(' --plans 1', t);
    assert.equal(result.success, true, `begin-phase should succeed: ${result.error}`);
    assert.equal(planField, '1 of 1');
    assert.equal(totalField, '1');
  });

  test('--plans 4 records the given plan total (positive control)', (t) => {
    const { result, planField, totalField } = beginPhaseWithPlans(' --plans 4', t);
    assert.equal(result.success, true, `begin-phase should succeed: ${result.error}`);
    assert.equal(planField, '1 of 4');
    assert.equal(totalField, '4');
  });

  test('no --plans keeps the unknown placeholder and leaves the total unchanged', (t) => {
    const { result, planField, totalField } = beginPhaseWithPlans('', t);
    assert.equal(result.success, true, `begin-phase should succeed: ${result.error}`);
    assert.equal(planField, '1 of ?');
    assert.equal(totalField, '5');
  });
});

describe('regressions (#6399): state begin-phase --plans needs somewhere to record the count', () => {
  const fs = require('node:fs');
  const path = require('node:path');

  // STATE.md bodies: `Current Position` without a `Plan:` line, with or without a `Total Plans in Phase:` field.
  const state = ({ total, planLine }) => [
    '# Project State',
    '',
    '## Current Position',
    '',
    'Phase: 3 (x) — PLANNED',
    ...(planLine ? ['Plan: 0 of 0'] : []),
    ...(total ? ['Total Plans in Phase: 5'] : []),
    'Status: Planned',
    '',
  ].join('\n');

  function beginPhase(shape, plansArgs, t) {
    const tmpDir = createTempProject('gsd-6399-');
    t.after(() => cleanup(tmpDir));
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, state(shape), 'utf-8');
    const before = fs.readFileSync(statePath, 'utf-8');
    const result = runGsdTools(['--json-errors', 'state', 'begin-phase', '--phase', '3', '--name', 'x', ...plansArgs], tmpDir);
    const after = fs.readFileSync(statePath, 'utf-8');
    return { result, before, after, content: after };
  }

  test('--plans with no total field and no Plan: line refuses with plans_no_line and writes nothing', (t) => {
    const { result, before, after } = beginPhase({ total: false, planLine: false }, ['--plans', '3'], t);
    assert.equal(result.success, false, 'begin-phase must not exit 0 without recording the count');
    const payload = JSON.parse(result.error);
    assert.equal(payload.reason, 'plans_no_line');
    assert.match(payload.message, /Total Plans in Phase/);
    assert.equal(after, before, 'STATE.md must be byte-identical');
  });

  test('a refusal leaves no milestone claim or state contract file behind', (t) => {
    const tmpDir = createTempProject('gsd-6399c-');
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), state({ total: false, planLine: false }), 'utf-8');
    const result = runGsdTools(['--json-errors', 'state', 'begin-phase', '--phase', '3', '--name', 'x', '--plans', '3'], tmpDir);
    assert.equal(result.success, false);
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', 'milestone.lock')), false, 'no milestone claim');
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', 'state.json')), false, 'no published state contract');
  });

  // Shapes where the count lands (no refusal) and shapes where it cannot (refusal), each on its own STATE.md body.
  const SHAPES = [
    ['a bold Total Plans in Phase field', '# Project State\n\n## Current Position\n\nPhase: 3 (x) — PLANNED\n**Total Plans in Phase:** 0\nStatus: Planned\n', true],
    ['a pipe-table Total Plans in Phase row', '# Project State\n\n## Current Position\n\n| Field | Value |\n|-------|-------|\n| Phase | 3 |\n| Total Plans in Phase | 0 |\n| Status | Planned |\n', true],
    ['CRLF line endings with the field', '# Project State\r\n\r\n## Current Position\r\n\r\nPhase: 3 (x) — PLANNED\r\nTotal Plans in Phase: 0\r\nStatus: Planned\r\n', true],
    ['a field shown only inside a code fence', '# Project State\n\n## Current Position\n\nPhase: 3 (x) — PLANNED\nStatus: Planned\n\n```\nTotal Plans in Phase: 0\nPlan: 0 of 0\n```\n', false],
    ['a Plan: line outside Current Position and no total field', '# Project State\n\nPlan: 0 of 0\n\n## Current Position\n\nPhase: 3 (x) — PLANNED\nStatus: Planned\n', false],
  ];
  for (const [label, body, lands] of SHAPES) {
    test(`shape: ${label} ${lands ? 'records the count' : 'refuses with plans_no_line'}`, (t) => {
      const tmpDir = createTempProject('gsd-6399s-');
      t.after(() => cleanup(tmpDir));
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      fs.writeFileSync(statePath, body, 'utf-8');
      const result = runGsdTools(['--json-errors', 'state', 'begin-phase', '--phase', '3', '--name', 'x', '--plans', '3'], tmpDir);
      if (lands) {
        assert.equal(result.success, true, result.error);
        assert.match(fs.readFileSync(statePath, 'utf-8'), /Total Plans in Phase(?::\*\*|:| \|)\s*3/);
      } else {
        assert.equal(result.success, false);
        assert.equal(JSON.parse(result.error).reason, 'plans_no_line');
        assert.equal(fs.readFileSync(statePath, 'utf-8'), body);
      }
    });
  }

  test('--plans 0 is a count too: it refuses when there is nowhere to record it', (t) => {
    const { result, before, after } = beginPhase({ total: false, planLine: false }, ['--plans', '0'], t);
    assert.equal(result.success, false);
    assert.equal(JSON.parse(result.error).reason, 'plans_no_line');
    assert.equal(after, before);
  });

  test('with a Total Plans in Phase field the count is recorded as before', (t) => {
    const { result, content } = beginPhase({ total: true, planLine: false }, ['--plans', '3'], t);
    assert.equal(result.success, true, result.error);
    assert.equal(stateExtractField(content, 'Total Plans in Phase'), '3');
  });

  test('with only a Plan: line in Current Position the count is recorded there', (t) => {
    const { result, content } = beginPhase({ total: false, planLine: true }, ['--plans', '3'], t);
    assert.equal(result.success, true, result.error);
    assert.equal(stateExtractField(content, 'Plan'), '1 of 3');
  });

  test('without --plans begin-phase is unchanged, whatever lines STATE.md has', (t) => {
    const { result, content } = beginPhase({ total: false, planLine: false }, [], t);
    assert.equal(result.success, true, result.error);
    assert.match(content, /Executing Phase 3/);
  });

  test('property: begin-phase --plans N succeeds exactly when a total field or a Plan: line can hold the count', () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 0, max: 9 }),
      (total, planLine, plans) => {
        const tmpDir = createTempProject('gsd-6399p-');
        try {
          const statePath = path.join(tmpDir, '.planning', 'STATE.md');
          fs.writeFileSync(statePath, state({ total, planLine }), 'utf-8');
          const before = fs.readFileSync(statePath, 'utf-8');
          const result = runGsdTools(['--json-errors', 'state', 'begin-phase', '--phase', '3', '--name', 'x', '--plans', String(plans)], tmpDir);
          if (total || planLine) {
            assert.equal(result.success, true, result.error);
            const content = fs.readFileSync(statePath, 'utf-8');
            assert.equal(total ? stateExtractField(content, 'Total Plans in Phase') : stateExtractField(content, 'Plan'), total ? String(plans) : `1 of ${plans}`);
          } else {
            assert.equal(result.success, false);
            assert.equal(JSON.parse(result.error).reason, 'plans_no_line');
            assert.equal(fs.readFileSync(statePath, 'utf-8'), before);
          }
        } finally {
          cleanup(tmpDir);
        }
      },
    ), { seed: 6399, numRuns: 24 });
  });
});

describe('regressions (#7116): a negative --plans count is refused', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const STATE_FIXTURE = [
    '# Project State',
    '',
    '## Current Position',
    '',
    'Phase: 18 (x) — PLANNED',
    'Total Plans in Phase: 2',
    'Status: Ready',
    '',
  ].join('\n');
  const VERBS = [
    ['planned-phase', ['--phase', '19']],
    ['begin-phase', ['--phase', '19', '--name', 'X']],
  ];

  function run(verb, verbArgs, plansArgs, t) {
    const tmpDir = createTempProject('gsd-7116-');
    t.after(() => cleanup(tmpDir));
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, STATE_FIXTURE, 'utf-8');
    const result = runGsdTools(['--json-errors', 'state', verb, ...verbArgs, ...plansArgs], tmpDir);
    return { result, content: fs.readFileSync(statePath, 'utf-8'), planningDir: path.join(tmpDir, '.planning') };
  }

  for (const [verb, verbArgs] of VERBS) {
    for (const plansArgs of [['--plans', '-1'], ['--plans', '-5'], ['--plans', '-0.5'], ['--plans', 'abc']]) {
      test(`state ${verb} ${plansArgs.join(' ')} is refused and writes nothing`, (t) => {
        const { result, content, planningDir } = run(verb, verbArgs, plansArgs, t);
        assert.equal(result.success, false);
        assert.match(JSON.parse(result.error).message, /--plans/);
        assert.equal(content, STATE_FIXTURE, 'STATE.md must be byte-identical');
        assert.equal(fs.existsSync(path.join(planningDir, 'milestone.lock')), false, 'no milestone claim');
        assert.equal(fs.existsSync(path.join(planningDir, 'state.json')), false, 'no published state contract');
      });
    }

    for (const [plansArgs, total] of [[['--plans', '0'], '0'], [['--plans', '3'], '3'], [[], '2']]) {
      test(`state ${verb} ${plansArgs.join(' ') || 'without --plans'} leaves a total of ${total}`, (t) => {
        const { result, content } = run(verb, verbArgs, plansArgs, t);
        assert.equal(result.success, true, result.error);
        assert.equal(stateExtractField(content, 'Total Plans in Phase'), total);
      });
    }

    // #7011: --plans takes one whole number, once, no larger than Number.MAX_SAFE_INTEGER.
    // The `-1` and `--plans=3 --plans 4` rows are controls: they also pass on the base.
    const WHOLE = /^Invalid --plans value\. Expected a non-negative integer\.$/;
    const TWICE = /^--plans given more than once$/;
    for (const [plansArgs, message] of [
      ...['3.5', '3x', '0x3', '1e2', ' 3', '3 ', '+3', '3\n', '-1'].map((v) => [['--plans', v], WHOLE]),
      ...['9007199254740992', '9'.repeat(23)].map((v) => [['--plans', v], WHOLE]),
      [['--plans'], WHOLE],
      [['--plans', '--name', 'x'], WHOLE],
      [['--plans', ''], WHOLE],
      [['--plans', '3', '--plans', '4'], TWICE],
      [['--plans=3', '--plans', '4'], /--plans=3/],
    ]) {
      test(`#7011: state ${verb} ${JSON.stringify(plansArgs)} is a usage error and writes nothing`, (t) => {
        const { result, content, planningDir } = run(verb, verbArgs, plansArgs, t);
        assert.equal(result.success, false);
        const failure = JSON.parse(result.error);
        assert.match(failure.message, message);
        assert.equal(failure.reason, 'usage');
        assert.equal(content, STATE_FIXTURE, 'STATE.md must be byte-identical');
        assert.deepEqual(fs.readdirSync(planningDir).filter((f) => f.endsWith('.lock') || f === 'state.json'), []);
      });
    }

    test(`#7011: state ${verb} --plans 007 leaves a total of 7`, (t) => {
      const { result, content } = run(verb, verbArgs, ['--plans', '007'], t);
      assert.equal(result.success, true, result.error);
      assert.equal(stateExtractField(content, 'Total Plans in Phase'), '7');
    });

    test(`#7011: state ${verb} --plans 9007199254740991 is stored exactly`, (t) => {
      const { result, content } = run(verb, verbArgs, ['--plans', '9007199254740991'], t);
      assert.equal(result.success, true, result.error);
      assert.equal(stateExtractField(content, 'Total Plans in Phase'), '9007199254740991');
    });
  }
});

describe('#5676: isStatePastPhase under milestone-prefixed', () => {
  const fm = (cp) => ['---', `current_phase: ${cp}`, '---', '# State', ''].join('\n');
  const MP = 'milestone-prefixed';

  test('#5676: under milestone-prefixed a later M-NN current phase is past an earlier one', () => {
    assert.equal(isStatePastPhase(fm('3-02'), '3-01', undefined, MP), true);
    assert.equal(isStatePastPhase(fm('3-01'), '3-02', undefined, MP), false);
    assert.equal(isStatePastPhase(fm('3-01'), '3-01', undefined, MP), false);
    assert.equal(isStatePastPhase(fm('3-03'), '3-02', undefined, MP), true);
    assert.equal(isStatePastPhase(fm('4-01'), '3-09', undefined, MP), true);
    const bodyCurrent = ['---', 'status: executing', '---', '# State', '', 'Current Phase: 3-02', ''].join('\n');
    assert.equal(isStatePastPhase(bodyCurrent, '3-01', undefined, MP), true);
    const bodyPosition = [
      '---', 'status: executing', '---', '# State', '',
      '## Current Position', '', 'Phase: Phase 3-02 of 9 (X)', '',
    ].join('\n');
    assert.equal(isStatePastPhase(bodyPosition, '3-01', undefined, MP), true);
    assert.equal(isStatePastPhase(fm('3-02.1'), '3-02', undefined, MP), true);
    assert.equal(isStatePastPhase(fm('3-02'), '3-02.1', undefined, MP), false);
    assert.equal(isStatePastPhase(fm('3-10'), '3-09', undefined, MP), true);
    assert.equal(isStatePastPhase(fm('3-09'), '3-10', undefined, MP), false);
    assert.equal(isStatePastPhase(fm('3-02A'), '3-02', undefined, MP), true);
  });

  const phaseId = fc.tuple(
    fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 30 }), fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
  ).map(([m, n, d]) => ({ m, id: `${m}-${String(n).padStart(2, '0')}${d === undefined ? '' : `.${d}`}` }));

  test('#5676 property: under milestone-prefixed isStatePastPhase agrees with comparePhaseNum', () => {
    fc.assert(
      fc.property(phaseId, phaseId, (a, b) => {
        assert.equal(isStatePastPhase(fm(a.id), b.id, undefined, MP), comparePhaseNum(a.id, b.id) > 0);
      }),
      { seed: 5676, numRuns: 500 },
    );
  });

  test('#5676 property: with no convention the leading-integer read is unchanged', () => {
    fc.assert(
      fc.property(phaseId, phaseId, (a, b) => {
        // The current phase reads as its leading integer, compared numerically with an integer phase.
        assert.equal(isStatePastPhase(fm(a.id), String(b.m), undefined, undefined), a.m > b.m);
      }),
      { seed: 5676, numRuns: 300 },
    );
  });

  test('#5676: an absent or unparseable current phase is still not past', () => {
    const absent = ['---', 'status: x', '---', '# State', ''].join('\n');
    assert.equal(isStatePastPhase(absent, '3-01', undefined, MP), false);
    assert.equal(isStatePastPhase(fm("''"), '3-01', undefined, MP), false);
    assert.equal(isStatePastPhase(fm('TBD'), '3-01', undefined, MP), false);
  });

  test('#5676: other conventions keep the leading-integer read', () => {
    for (const c of [undefined, null, '', 'bracket', 'sequential']) {
      assert.equal(isStatePastPhase(fm('3-02'), '3-01', undefined, c), false);
      assert.equal(isStatePastPhase(fm('4'), '3', undefined, c), true);
    }
    assert.equal(isStatePastPhase(fm('3-02'), '3-01'), false);
  });
});

describe('#5786: readPlanPosition reads the recorded plan total', () => {
  const total = (...lines) => {
    const position = readPlanPosition(lines.join('\n'));
    return position === null ? null : position.total;
  };

  test('#5786 compound `Plan: N of M` yields M', () => {
    assert.equal(total('Plan: 1 of 5'), 5);
    assert.deepEqual(readPlanPosition('Plan: 2 of 7'), { current: 2, total: 7 });
  });

  test('#5786 hybrid `Current Plan: N of M` yields M', () => {
    assert.equal(total('Current Plan: 1 of 5'), 5);
  });

  test('#5786 legacy pair takes the total from `Total Plans in Phase`', () => {
    assert.equal(total('Current Plan: 1', 'Total Plans in Phase: 5'), 5);
    assert.equal(total('Current Plan: 1 of 9', 'Total Plans in Phase: 5'), 5);
  });

  test('#5786 explicit Total beats an `of M` in the Plan field', () => {
    assert.equal(total('Current Plan: 1', 'Total Plans in Phase: 2', 'Plan: 1 of 5'), 2);
  });

  test('#5786 unreadable totals and absent fields yield no position', () => {
    assert.equal(readPlanPosition('Plan: 1 of ?'), null);
    assert.equal(readPlanPosition('Total Plans in Phase: TBD'), null);
    assert.equal(readPlanPosition('Current Plan: 1'), null);
    assert.equal(readPlanPosition('nothing here'), null);
  });

  test('#5786 trailing prose after the total is tolerated', () => {
    assert.equal(total('Plan: 1 of 5 in current phase'), 5);
  });

  test('#5786 property: `Plan: N of M` yields M; an explicit Total T beside Current Plan N wins', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 999 }),
      fc.integer({ min: 1, max: 999 }),
      fc.integer({ min: 1, max: 999 }),
      (n, m, t) => {
        assert.equal(total(`Plan: ${n} of ${m}`), m);
        assert.equal(total(`Current Plan: ${n}`, `Total Plans in Phase: ${t}`, `Plan: ${n} of ${m}`), t);
      },
    ));
  });
});

describe('#5786: readRecordedPlanTotal prefers an explicit Total Plans in Phase', () => {
  const recorded = (...lines) => readRecordedPlanTotal(lines.join('\n'));

  test('#5786 explicit Total (2) beats `Plan: 1 of 5` with no Current Plan line', () => {
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: 2'), 2);
  });

  test('#5786 explicit Total (5) beats `Plan: 1 of 2` with no Current Plan line', () => {
    assert.equal(recorded('Plan: 1 of 2', 'Total Plans in Phase: 5'), 5);
  });

  test('#5786 explicit Total beats `Current Plan: N of M`', () => {
    assert.equal(recorded('Current Plan: 1 of 5', 'Total Plans in Phase: 2'), 2);
  });

  test('#5786 an unreadable Total falls back to the `of M` total', () => {
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: TBD'), 5);
    assert.equal(recorded('Plan: 1 of 5'), 5);
  });

  test('#5786 a `?` or empty Total falls back to the `of M` total', () => {
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: ?'), 5);
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase:'), 5);
  });

  test('#5786 a Total of 0 is readable and wins over the `of M` total', () => {
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: 0'), 0);
  });

  test('#5786 Total at the safe-integer bound: limit-1 and limit are read, limit+1 and beyond fall back to `of M`', () => {
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: 9007199254740990'), 9007199254740990);
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: 9007199254740991'), 9007199254740991);
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: 9007199254740992'), 5);
    assert.equal(recorded('Plan: 1 of 5', 'Total Plans in Phase: 9007199254740993'), 5);
  });

  test('#5786 Total at the safe-integer bound beside `Current Plan: N of M`: limit-1 and limit are read, limit+1 and beyond fall back to M', () => {
    assert.equal(recorded('Current Plan: 1 of 5', 'Total Plans in Phase: 9007199254740990'), 9007199254740990);
    assert.equal(recorded('Current Plan: 1 of 5', 'Total Plans in Phase: 9007199254740991'), 9007199254740991);
    assert.equal(recorded('Current Plan: 1 of 5', 'Total Plans in Phase: 9007199254740992'), 5);
    assert.equal(recorded('Current Plan: 1 of 5', 'Total Plans in Phase: 9007199254740993'), 5);
    assert.equal(recorded('Current Plan: 1 of 5', 'Total Plans in Phase: ?'), 5);
  });

  test('#5786 `Current Plan: N of M` wins over `Plan: N of M` when the Total is unreadable', () => {
    assert.equal(recorded('Current Plan: 1 of 5', 'Plan: 1 of 7', 'Total Plans in Phase: TBD'), 5);
  });

  test('#5786 an unconvertible `Current Plan` M falls through to `Plan`\'s M per field', () => {
    assert.equal(recorded('Current Plan: 1 of 9007199254740993', 'Plan: 2 of 7'), 7);
    assert.equal(recorded('Current Plan: 1 of 9007199254740993'), null);
  });

  test('#5786 a lone Total and no fields keep their reads', () => {
    assert.equal(recorded('Total Plans in Phase: 5'), 5);
    assert.equal(recorded('nothing here'), null);
  });

  test('#5786 property: an explicit Total T wins over `Plan: N of M`, with or without a Current Plan line', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 999 }),
      fc.integer({ min: 1, max: 999 }),
      fc.integer({ min: 1, max: 999 }),
      fc.boolean(),
      (n, m, t, withCurrentPlan) => {
        const lines = [`Plan: ${n} of ${m}`, `Total Plans in Phase: ${t}`];
        if (withCurrentPlan) lines.unshift(`Current Plan: ${n}`);
        assert.equal(recorded(...lines), t);
      },
    ));
  });
});

// #6168: regression tests, block-scoped so their top-level names stay local
// (lint-test-file-count caps the files per module).
{
/**
 * #6168 — `state advance-plan` must leave STATE.md byte-identical whenever it
 * refuses or declines.
 *
 * `advancePlanCore` returned `reassemble(body)` on the `plan_position_unreadable`
 * and `ambiguous_plan_position` refusals. `reassemble` re-serializes the
 * existing frontmatter (re-quoting scalars), so the returned document differed
 * from the input; the read-modify-write no-op guard (`modified === content`)
 * did not fire, the sync step then added its fields, and the refusal was
 * written to disk. A refusal must be a no-op
 * whatever shape the frontmatter has.
 */

const { afterEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const deps = {
  clock: Object.freeze({
    today: () => '2026-06-27',
    localToday: () => '2026-06-27',
    nowIso: () => '2026-06-27T12:00:00.000Z',
  }),
};

// Non-canonical frontmatter: an unquoted gsd_state_version (the rebuild quotes
// it, so the no-op guard did not fire) and none of the synced fields
// (current_phase, last_updated, progress, ...) that the sync step then added.
// Control rows pass on the base as well and are labelled `(control)`: only the
// two refusals this fix changes, on non-canonical frontmatter, are fail-first.
const FIXED_REFUSALS = new Set(['plan_position_unreadable']);
const NON_CANONICAL_FM = [
  '---',
  'gsd_state_version: 1.0',
  'milestone: v1.0',
  'status: executing',
  '---',
  '',
];

const REFUSALS = {
  ambiguous_position_phase: [
    '# Project State',
    '',
    '## Current Position',
    '',
    'Phase: 1 (wave one)',
    'Phase: 1 (wave two)',
    'Plan: 2 of 5',
    'Status: Executing',
    '',
  ],
  // #7460 design item 6: `ambiguous_plan_position` is gone; the plan files correct both spellings.
  plan_position_unreadable: [
    '# Project State',
    '',
    '## Current Position',
    '',
    'Phase: 1 (Implementation)',
    'Plan: eight',
    'Status: Executing',
    '',
  ],
};

describe('#6168 transitionCore advancePlan returns the input document on every refusal', () => {
  for (const [reason, bodyLines] of Object.entries(REFUSALS)) {
    for (const [shape, fm] of [['non-canonical', NON_CANONICAL_FM], ['no', []]]) {
      const control = FIXED_REFUSALS.has(reason) && fm.length > 0 ? '' : ' (control)';
      test(`${reason} (${shape} frontmatter): content strictly equals the input${control}`, () => {
        const input = [...fm, ...bodyLines].join('\n');
        const result = transitionCore(input, { kind: 'advancePlan' }, deps);
        assert.strictEqual(result.data && result.data.error, true);
        assert.strictEqual(
          result.data && result.data.reason,
          reason === 'plan_position_unreadable' ? undefined : reason,
        );
        assert.deepStrictEqual(result.updated, []);
        assert.strictEqual(result.content, input,
          `${reason}: a refusal must hand back the document it was given`);
      });
    }
  }

  // transitionCore masks fenced blocks before the core runs and restores them after, and a CRLF
  // document is rebuilt with LF joins: the refusal must come back as the original bytes either way.
  for (const reason of FIXED_REFUSALS) {
    const fenced = [...NON_CANONICAL_FM, ...REFUSALS[reason].slice(0, 2),
      '```', 'Plan: 1 of 9', 'Status: example', '```', '', ...REFUSALS[reason].slice(2)].join('\n');
    const crlf = [...NON_CANONICAL_FM, ...REFUSALS[reason]].join('\r\n');
    for (const [shape, input] of [['fenced code block', fenced], ['CRLF', crlf]]) {
      test(`${reason} (non-canonical frontmatter, ${shape}): content strictly equals the input`, () => {
        const result = transitionCore(input, { kind: 'advancePlan' }, deps);
        assert.strictEqual(result.data && result.data.error, true, JSON.stringify(result.data));
        assert.deepStrictEqual(result.updated, []);
        assert.strictEqual(result.content, input,
          `${reason} (${shape}): a refusal must hand back the document it was given`);
      });
    }
  }
});

describe('#6168 state advance-plan CLI leaves STATE.md byte-identical on refusal', () => {
  let tmpDir;
  afterEach(() => { if (tmpDir) cleanup(tmpDir); tmpDir = null; });

  const writeAndRun = (content) => {
    tmpDir = createTempProject();
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, content);
    const before = fs.readFileSync(statePath);
    const result = runGsdTools('state advance-plan', tmpDir);
    const after = fs.readFileSync(statePath);
    return { result, before, after };
  };

  // The canonical form is whatever the tool itself writes: advance a readable
  // document once, then break the position line.
  const canonicalise = () => {
    const dir = createTempProject();
    try {
      const statePath = path.join(dir, '.planning', 'STATE.md');
      fs.writeFileSync(statePath, ['# Project State', '', '## Current Position', '',
        'Phase: 1 (Implementation)', 'Plan: 1 of 5', 'Status: Executing', ''].join('\n'));
      // #7460 promise 1: five plans, the first finished, so the run has a line to write.
      const phaseDir = path.join(dir, '.planning', 'phases', '01-impl');
      fs.mkdirSync(phaseDir, { recursive: true });
      for (let i = 1; i <= 5; i += 1) fs.writeFileSync(path.join(phaseDir, `01-0${i}-PLAN.md`), `# plan ${i}\n`);
      fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# summary 1\n');
      const r = runGsdTools('state advance-plan', dir);
      assert.ok(r.success, r.error);
      return fs.readFileSync(statePath, 'utf8');
    } finally { cleanup(dir); }
  };

  for (const [reason, bodyLines] of Object.entries(REFUSALS)) {
    const cliControl = FIXED_REFUSALS.has(reason) ? '' : ' (control)';
    test(`${reason}: non-canonical frontmatter, error unchanged and file bytes identical${cliControl}`, () => {
      const { result, before, after } = writeAndRun([...NON_CANONICAL_FM, ...bodyLines].join('\n'));
      const out = JSON.parse(result.output);
      assert.ok(typeof out.error === 'string' || out.error === true, `expected an error payload: ${result.output}`);
      if (reason !== 'plan_position_unreadable') assert.strictEqual(out.reason, reason);
      assert.ok(before.equals(after), `${reason}: STATE.md was modified by a refusal`);
    });

    test(`${reason}: already-canonical file stays byte-identical (control)`, () => {
      const canonical = canonicalise();
      const broken = canonical
        .replace(/^Plan: .*$/m, bodyLines.find((l) => /^Plan: /.test(l)))
        .replace(/^(Phase: .*)$/m, reason === 'ambiguous_position_phase' ? '$1\nPhase: 1 (second)' : '$1');
      const { result, before, after } = writeAndRun(broken);
      const out = JSON.parse(result.output);
      assert.ok(typeof out.error === 'string' || out.error === true, `expected an error payload: ${result.output}`);
      assert.ok(before.equals(after), `${reason}: canonical STATE.md was modified by a refusal`);
    });
  }

  test('plans_outstanding decline leaves STATE.md byte-identical (control)', () => {
    tmpDir = createTempProject();
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, [...NON_CANONICAL_FM, '# Project State', '', '## Current Position', '',
      'Phase: 1 (Implementation)', 'Plan: 2 of 2', 'Status: Executing', ''].join('\n'));
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-impl');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# plan 1\n');
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '# plan 2\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# summary 1\n');
    const before = fs.readFileSync(statePath);
    const result = runGsdTools('state advance-plan', tmpDir);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.reason, 'plans_outstanding', result.output);
    assert.ok(before.equals(fs.readFileSync(statePath)), 'plans_outstanding must not write');
  });

  test('last_plan decline and a normal advance still write (control)', () => {
    // Each row asserts the body line the write is for, so a frontmatter-only rewrite cannot pass it.
    for (const [plan, expectAdvanced, writtenLine] of [
      ['2 of 2', false, /^Status: Phase complete — ready for verification$/m],
      ['1 of 5', true, /^Plan: 2 of 5$/m],
    ]) {
      tmpDir = createTempProject();
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      fs.writeFileSync(statePath, [...NON_CANONICAL_FM, '# Project State', '', '## Current Position', '',
        'Phase: 1 (Implementation)', `Plan: ${plan}`, 'Status: Executing', ''].join('\n'));
      // #7460 promise 1: as many plans as the line names, all finished for the last-plan row.
      const total = Number(plan.split(' of ')[1]);
      const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-impl');
      fs.mkdirSync(phaseDir, { recursive: true });
      for (let i = 1; i <= total; i += 1) {
        fs.writeFileSync(path.join(phaseDir, `01-0${i}-PLAN.md`), `# plan ${i}\n`);
        if (i === 1 || !expectAdvanced) fs.writeFileSync(path.join(phaseDir, `01-0${i}-SUMMARY.md`), `# summary ${i}\n`);
      }
      const before = fs.readFileSync(statePath);
      const result = runGsdTools('state advance-plan', tmpDir);
      const out = JSON.parse(result.output);
      assert.strictEqual(out.advanced, expectAdvanced, result.output);
      const after = fs.readFileSync(statePath, 'utf8');
      assert.doesNotMatch(before.toString('utf8'), writtenLine);
      assert.match(after, writtenLine, `plan ${plan} must still write its body line`);
      cleanup(tmpDir); tmpDir = null;
    }
  });
});
}

describe('#7010: YAML null spellings and blank current_phase in state-transition readers', () => {
  test('isStatePastPhase falls back to body phase when frontmatter current_phase is a YAML null spelling', () => {
    for (const spelling of ['null', 'Null', 'NULL', '~']) {
      const withBody = ['---', `current_phase: ${spelling}`, '---', '# State', '', '**Current Phase:** 5', ''].join('\n');
      assert.equal(isStatePastPhase(withBody, 2), true, `current_phase: ${spelling} must fall back to body phase 5`);
      assert.equal(isStatePastPhase(withBody, 5), false);
      const noBody = ['---', `current_phase: ${spelling}`, '---', '# State', ''].join('\n');
      assert.equal(isStatePastPhase(noBody, 2), false);
    }
  });

  test('rebuild keeps body Current Phase unchanged when frontmatter current_phase is YAML null or blank', () => {
    const fixedClock = { nowIso: () => '2026-01-01T00:00:00.000Z', localToday: () => '2026-01-01' };
    for (const rawValue of ['null', 'Null', 'NULL', '~', '""', '"   "']) {
      const doc = ['---', `current_phase: ${rawValue}`, '---', '# State', '', '**Current Phase:** 5', ''].join('\n');
      const result = transitionCore(doc, { kind: 'rebuild' }, { clock: fixedClock });
      assert.equal(result.data.mutated, false, `current_phase: ${rawValue} must not trigger reconciliation`);
      assert.match(result.content, /\*\*Current Phase:\*\* 5/);
      assert.doesNotMatch(result.content, /\*\*Current Phase:\*\* (?:null|Null|NULL|~|\s*$)/m);
    }
  });

  test('rebuild trims surrounding whitespace on quoted frontmatter current_phase', () => {
    const fixedClock = { nowIso: () => '2026-01-01T00:00:00.000Z', localToday: () => '2026-01-01' };
    const doc = ['---', 'current_phase: "  5  "', '---', '# State', '', '**Current Phase:** 5', ''].join('\n');
    const result = transitionCore(doc, { kind: 'rebuild' }, { clock: fixedClock });
    assert.equal(result.data.mutated, false);
    assert.match(result.content, /\*\*Current Phase:\*\* 5\b/);
  });
});

// #7266: a derivation without a percent leaves the stored one in place when the
// four counters are unchanged, in both merge arms of the progress preservation.
describe('#7266: stored percent survives a derivation that withheld one', () => {
  const stored = { total_phases: 18, completed_phases: 11, total_plans: 150, completed_plans: 150, percent: 61 };
  const derived = { total_phases: 18, completed_phases: 11, total_plans: 150, completed_plans: 150 };

  const ARMS = [
    ['resync', { resync: true }],
    ['deriveProgressKeys', { resync: false, deriveProgressKeys: true }],
  ];

  function preserve(extra, derivedBlock, snapshotBlock = stored) {
    const transaction = openStateTransaction({
      snapshot: { progress: { ...snapshotBlock } },
      bodyDeltas: neutralBodyDeltasForMatrix(),
      percentWithheld: true,
      ...extra,
    });
    return applyStatePreservation({ transaction, postFm: { progress: { ...derivedBlock } } });
  }

  const merge = (extra, derivedBlock) => preserve(extra, derivedBlock).postFm.progress;

  for (const [arm, extra] of ARMS) {
    test(`${arm}: unchanged counters keep the stored percent and say so`, () => {
      const result = preserve(extra, derived);
      assert.strictEqual(result.postFm.progress.percent, 61);
      assert.strictEqual(result.percentKept, true);
    });

    test(`${arm}: a percent the derivation did not withhold is not kept`, () => {
      const result = preserve({ ...extra, percentWithheld: false }, derived);
      assert.ok(!('percent' in result.postFm.progress), JSON.stringify(result.postFm.progress));
      assert.strictEqual(result.percentKept, false);
    });

    // A total takes any new value; a completed counter only ever ratchets up.
    for (const [key, value] of [['total_phases', 19], ['completed_phases', 12], ['total_plans', 151], ['completed_plans', 151]]) {
      test(`${arm}: a changed ${key} leaves no percent`, () => {
        const block = merge(extra, { ...derived, [key]: value });
        assert.strictEqual(block[key], value);
        assert.ok(!('percent' in block), JSON.stringify(block));
      });
    }
  }

  test('a whole-block restore of a withheld percent says it kept one', () => {
    const result = preserve({ resync: false }, derived);
    assert.strictEqual(result.postFm.progress.percent, 61);
    assert.strictEqual(result.percentKept, true);
  });

  test('a whole-block restore over a derivation that did not withhold keeps nothing', () => {
    const result = preserve({ resync: false, percentWithheld: false }, derived);
    assert.strictEqual(result.postFm.progress.percent, 61);
    assert.strictEqual(result.percentKept, false);
  });

  test('a whole-block restore over a derived percent keeps nothing', () => {
    assert.strictEqual(preserve({ resync: false }, { ...derived, percent: 70 }).percentKept, false);
  });

  // A write that named a progress field other than Progress: the derived block stands, plus the stored percent.
  const namedOtherField = { resync: true, explicitProgressField: true };

  test('a named progress field with unchanged counters keeps the stored percent', () => {
    const result = preserve(namedOtherField, derived);
    assert.strictEqual(result.postFm.progress.percent, 61);
    assert.strictEqual(result.percentKept, true);
    assert.strictEqual(result.mutated, true);
  });

  // #4314 / #7455: a named field does not lower a completed counter that the total still holds.
  test('a named progress field that derives a lower completed counter keeps the stored one', () => {
    const block = merge(namedOtherField, { ...derived, completed_plans: 1 });
    assert.strictEqual(block.completed_plans, 150);
    assert.strictEqual(block.percent, 61);
  });

  test('a named progress field that lowers a total leaves no percent', () => {
    const block = merge(namedOtherField, { ...derived, total_plans: 100, completed_plans: 90 });
    assert.deepStrictEqual([block.total_plans, block.completed_plans], [100, 90]);
    assert.ok(!('percent' in block), JSON.stringify(block));
  });

  test('an explicit refresh of Progress keeps withholding', () => {
    const result = preserve({ ...namedOtherField, explicitPercentRefresh: true }, derived);
    assert.ok(!('percent' in result.postFm.progress), JSON.stringify(result.postFm.progress));
    assert.strictEqual(result.percentKept, false);
  });

  for (const spelling of ['null', 'Null', 'NULL', '~', '']) {
    test(`a stored counter spelled ${JSON.stringify(spelling)} counts as absent`, () => {
      const result = preserve(
        { resync: true },
        { total_phases: 18, completed_phases: 11 },
        { total_phases: '18', completed_phases: '11', total_plans: spelling, completed_plans: spelling, percent: '61' },
      );
      assert.strictEqual(result.postFm.progress.percent, '61');
    });
  }
});
