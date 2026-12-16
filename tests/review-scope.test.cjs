'use strict';

/**
 * #4863: `/gsd-review` can review a subset of a phase's plans.
 *
 * `review-scope select` turns the review argv into the plan set the run reviews, read from the
 * canonical live plan owner (`scanPhasePlans` + `isCanonicalPlanFile`, the set phase-plan-index
 * schedules). `review-scope carry` builds the marked block a scoped run appends to REVIEWS.md so
 * the findings for plans outside the selection are not lost.
 *
 * Pure rows call the library; CLI rows pass argv exactly as review.md's gather_context fence
 * builds it (`-- <word-split $GSD_ARGS>`); failures are asserted on the typed `--json-errors`
 * payload, never on prose.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempDir, createTempProject, cleanup } = require('./helpers.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const {
  parseReviewScopeArgs,
  selectReviewPlans,
  collectReviewPlanCandidates,
  buildPriorReviewBlock,
  parsePriorReviewEntries,
  PRIOR_REVIEW_BEGIN,
  PRIOR_REVIEW_END,
} = require('../gsd-core/bin/lib/review-scope.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

// ── fixtures ────────────────────────────────────────────────────────────────

function plan(fields = {}) {
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${v}`);
  return ['---', ...lines, '---', '# plan', ''].join('\n');
}

function summary(status = 'complete') {
  return ['---', `status: ${status}`, '---', '# summary', ''].join('\n');
}

/** A phase directory holding `files` (relative path -> content); returns { root, dir }. */
function makePhase(files) {
  const root = createTempDir('gsd-4863-scope-');
  const dir = path.join(root, '12-foo');
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return { root, dir };
}

function cand(id, { gap = false, executed = false, file } = {}) {
  return { id, file: file ?? `${id}-PLAN.md`, gapClosure: gap, executed };
}

const ids = (plans) => plans.map((p) => p.id);
const posix = (p) => p.replace(/\\/g, '/');

function parseOk(tokens) {
  const r = parseReviewScopeArgs(tokens);
  assert.equal(r.ok, true, `expected a request, got ${JSON.stringify(r)}`);
  return r.request;
}

function parseRefused(tokens) {
  const r = parseReviewScopeArgs(tokens);
  assert.equal(r.ok, false, `expected a usage refusal for ${JSON.stringify(tokens)}, got ${JSON.stringify(r)}`);
  assert.equal(r.reason, 'usage');
  assert.equal(typeof r.detail, 'string');
  assert.ok(r.detail.length > 0);
  return r;
}

function select(candidates, tokens) {
  return selectReviewPlans(candidates, parseOk(tokens));
}

function selectOk(candidates, tokens) {
  const r = select(candidates, tokens);
  assert.equal(r.ok, true, `expected a selection, got ${JSON.stringify(r)}`);
  return r;
}

const FULL = { plans: null, gaps: false, unexecuted: false };

// ── parseReviewScopeArgs ────────────────────────────────────────────────────

describe('#4863 parseReviewScopeArgs reads only the scope flags', () => {
  test('reviewer flags, --phase N, a bare phase and --cycle-summary are not scope flags', () => {
    assert.deepEqual(parseOk(['--phase', '3', '--codex', '--all', '--cycle-summary', '3']), FULL);
    assert.deepEqual(parseOk([]), FULL);
  });

  test('--plans <list> and --plans=<list> are the same request', () => {
    assert.deepEqual(parseOk(['--plans', '20,21']), { plans: ['20', '21'], gaps: false, unexecuted: false });
    assert.deepEqual(parseOk(['--plans=20,21']), { plans: ['20', '21'], gaps: false, unexecuted: false });
    assert.deepEqual(parseOk(['--plans=12-20']), { plans: ['12-20'], gaps: false, unexecuted: false });
  });

  test('--plans keeps the ids in the order given and drops repeats', () => {
    assert.deepEqual(parseOk(['--plans', '21,20,21']).plans, ['21', '20']);
  });

  test('--gaps and --unexecuted combine; repeating one is the same request', () => {
    assert.deepEqual(parseOk(['--gaps']), { plans: null, gaps: true, unexecuted: false });
    assert.deepEqual(parseOk(['--unexecuted']), { plans: null, gaps: false, unexecuted: true });
    assert.deepEqual(parseOk(['--gaps', '--unexecuted', '--gaps']), { plans: null, gaps: true, unexecuted: true });
  });

  test('--plans with no value, an empty list or an empty id is refused', () => {
    for (const tokens of [['--plans'], ['--plans='], ['--plans', ''], ['--plans', ',,'], ['--plans', '20,'], ['--plans', ',20'], ['--plans', '20,,21'], ['--plans=,']]) {
      parseRefused(tokens);
    }
  });

  test('a flag-shaped value after --plans is refused, not taken as an id', () => {
    parseRefused(['--plans', '--gaps']);
    parseRefused(['--plans', '--codex']);
    parseRefused(['--plans', '-20']);
  });

  test('a stray list fragment (`--plans 20 ,21`) is refused rather than silently dropped', () => {
    parseRefused(['--plans', '20', ',21']);
  });

  test('--plans given twice is refused', () => {
    parseRefused(['--plans', '20', '--plans', '21']);
    parseRefused(['--plans=20', '--plans=20']);
  });

  test('--plans is exclusive with --gaps and --unexecuted, in either order', () => {
    parseRefused(['--plans', '20', '--gaps']);
    parseRefused(['--gaps', '--plans', '20']);
    parseRefused(['--unexecuted', '--plans=20']);
  });

  test('token equality only: --gaps-only, --no-gaps and --planset are not scope flags', () => {
    assert.deepEqual(parseOk(['--gaps-only', '--no-gaps', '--no-unexecuted', '--planset', '20']), FULL);
  });

  test('--gaps and --unexecuted take no value', () => {
    parseRefused(['--gaps=1']);
    parseRefused(['--unexecuted=1']);
    parseRefused(['--unexecuted=']);
  });

  test('a lone -- separator is ignored', () => {
    assert.deepEqual(parseOk(['--', '--gaps']), { plans: null, gaps: true, unexecuted: false });
  });
});

describe('#4863 parseReviewScopeArgs properties', () => {
  const scopeTok = fc.oneof(
    fc.constantFrom('--plans', '--gaps', '--unexecuted', '--plans=', '--gaps=1', ',', ',x', '--'),
    fc.string({ maxLength: 6 }),
    fc.stringMatching(/^--plans=[0-9a-z.,-]{0,8}$/),
    fc.stringMatching(/^[0-9a-z.,-]{1,8}$/),
  );
  const NOISE = ['--codex', '--claude', '--all', '--cycle-summary', '--phase', '--ws', '--gaps-only', '--no-gaps', '--plan', '--agy'];

  test('never throws; always a usage refusal or a well-formed request', () => {
    fc.assert(fc.property(fc.array(fc.oneof(scopeTok, fc.string()), { maxLength: 12 }), (tokens) => {
      const r = parseReviewScopeArgs(tokens);
      if (!r.ok) return r.reason === 'usage' && typeof r.detail === 'string' && r.detail.length > 0;
      const { plans, gaps, unexecuted } = r.request;
      if (typeof gaps !== 'boolean' || typeof unexecuted !== 'boolean') return false;
      if (plans === null) return true;
      return plans.length > 0
        && !gaps && !unexecuted
        && new Set(plans).size === plans.length
        && plans.every((id) => id.length > 0 && !id.includes(',') && !id.startsWith('-'));
    }));
  });

  test('flag-shaped non-scope tokens inserted anywhere but after --plans never change the result', () => {
    fc.assert(fc.property(
      fc.array(scopeTok, { maxLength: 8 }),
      fc.array(fc.tuple(fc.nat(), fc.constantFrom(...NOISE)), { maxLength: 6 }),
      (tokens, inserts) => {
        const noisy = [...tokens];
        for (const [at, tok] of inserts) {
          const i = at % (noisy.length + 1);
          if (i > 0 && noisy[i - 1] === '--plans') continue;
          noisy.splice(i, 0, tok);
        }
        const a = parseReviewScopeArgs(tokens);
        const b = parseReviewScopeArgs(noisy);
        return a.ok === b.ok && (!a.ok || JSON.stringify(a.request) === JSON.stringify(b.request));
      },
    ));
  });
});

// ── selectReviewPlans ───────────────────────────────────────────────────────

describe('#4863 selectReviewPlans', () => {
  const PHASE = [cand('12-01', { executed: true }), cand('12-20', { gap: true }), cand('12-21', { gap: true }), cand('12-03')];

  test('no scope flag: every candidate, in phase order, scope full', () => {
    const r = selectOk(PHASE, ['--codex']);
    assert.equal(r.scope, 'full');
    assert.deepEqual(ids(r.plans), ['12-01', '12-20', '12-21', '12-03']);
    assert.deepEqual(r.excluded, []);
  });

  test('zero candidates with no scope flag is an empty full review, not an error', () => {
    const r = selectOk([], []);
    assert.equal(r.scope, 'full');
    assert.deepEqual(r.plans, []);
  });

  test('one candidate with no scope flag', () => {
    assert.deepEqual(ids(selectOk([cand('12-01')], []).plans), ['12-01']);
  });

  test('--plans short ids select those plans, in phase order not argument order', () => {
    const r = selectOk(PHASE, ['--plans', '21,20']);
    assert.equal(r.scope, 'plans');
    assert.deepEqual(ids(r.plans), ['12-20', '12-21']);
    assert.deepEqual(r.excluded, [{ id: '12-01', reason: 'not-named' }, { id: '12-03', reason: 'not-named' }]);
  });

  test('--plans full id selects that plan; decimal phase ids work', () => {
    assert.deepEqual(ids(selectOk(PHASE, ['--plans=12-20']).plans), ['12-20']);
    const dec = [cand('12.6-01'), cand('12.6-20')];
    assert.deepEqual(ids(selectOk(dec, ['--plans', '12.6-20']).plans), ['12.6-20']);
    assert.deepEqual(ids(selectOk(dec, ['--plans', '20']).plans), ['12.6-20']);
  });

  test('--plans 20,20 selects the plan once', () => {
    assert.deepEqual(ids(selectOk(PHASE, ['--plans', '20,20']).plans), ['12-20']);
  });

  test('an unknown id is refused, naming it and listing the valid ids', () => {
    const r = select(PHASE, ['--plans', '99']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'plan_not_found');
    assert.deepEqual(r.missing, ['99']);
    assert.deepEqual(r.available, ['12-01', '12-20', '12-21', '12-03']);
  });

  test('one unknown id refuses the whole selection: never a partial review', () => {
    const r = select(PHASE, ['--plans', '20,99,98']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'plan_not_found');
    assert.deepEqual(r.missing, ['99', '98']);
    assert.equal(r.plans, undefined);
  });

  test('no numeric normalization: 1 does not match 12-01', () => {
    const r = select(PHASE, ['--plans', '1']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'plan_not_found');
  });

  test('the short id is a whole `-` segment: 20 matches neither 12-120 nor 12-200', () => {
    const r = select([cand('12-120'), cand('12-200')], ['--plans', '20']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'plan_not_found');
  });

  test('ids match case-sensitively', () => {
    const r = select([cand('12-ab')], ['--plans', 'AB']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'plan_not_found');
  });

  test('a short id two plans share is refused as ambiguous, listing both', () => {
    const two = [cand('12-03'), cand('plans/PLAN-03.md', { file: 'plans/PLAN-03.md' })];
    const r = select(two, ['--plans', '03']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'plan_ambiguous');
    assert.equal(r.token, '03');
    assert.deepEqual(r.matches, ['12-03', 'plans/PLAN-03.md']);
    // The full id of either is unambiguous.
    assert.deepEqual(ids(selectOk(two, ['--plans', 'plans/PLAN-03.md']).plans), ['plans/PLAN-03.md']);
  });

  test('an exact full id wins over another plan whose short id is the same text', () => {
    const r = selectOk([cand('03'), cand('12-03')], ['--plans', '03']);
    assert.deepEqual(ids(r.plans), ['03']);
  });

  test('a bare PLAN.md is selected only by its full id', () => {
    const bare = [cand('PLAN.md', { file: 'PLAN.md' })];
    assert.deepEqual(ids(selectOk(bare, ['--plans', 'PLAN.md']).plans), ['PLAN.md']);
    assert.equal(select(bare, ['--plans', 'PLAN']).ok, false);
  });

  test('--gaps selects gap-closure plans only', () => {
    const r = selectOk(PHASE, ['--gaps']);
    assert.equal(r.scope, 'gaps');
    assert.deepEqual(ids(r.plans), ['12-20', '12-21']);
    assert.deepEqual(r.excluded, [{ id: '12-01', reason: 'not-gap-closure' }, { id: '12-03', reason: 'not-gap-closure' }]);
  });

  test('--gaps with no gap-closure plan is refused as empty, naming the filter', () => {
    const r = select([cand('12-01')], ['--gaps']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'empty');
    assert.equal(r.scope, 'gaps');
  });

  test('--unexecuted selects plans with no completion record', () => {
    const r = selectOk(PHASE, ['--unexecuted']);
    assert.equal(r.scope, 'unexecuted');
    assert.deepEqual(ids(r.plans), ['12-20', '12-21', '12-03']);
    assert.deepEqual(r.excluded, [{ id: '12-01', reason: 'executed' }]);
  });

  test('--unexecuted on an all-executed phase is refused as empty', () => {
    const r = select([cand('12-01', { executed: true })], ['--unexecuted']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'empty');
    assert.equal(r.scope, 'unexecuted');
  });

  test('AC 3: executed plans plus new gap plans, --gaps --unexecuted sends only the new gap plans', () => {
    const phase = [
      cand('12-01', { executed: true }),
      cand('12-02', { executed: true }),
      cand('12-03', { gap: true, executed: true }), // an earlier gap cycle, already executed
      cand('12-04', { gap: true }),
      cand('12-05', { gap: true }),
    ];
    const gaps = selectOk(phase, ['--gaps']);
    assert.deepEqual(ids(gaps.plans), ['12-03', '12-04', '12-05']);
    const fresh = selectOk(phase, ['--gaps', '--unexecuted']);
    assert.equal(fresh.scope, 'gaps+unexecuted');
    assert.deepEqual(ids(fresh.plans), ['12-04', '12-05']);
    assert.deepEqual(fresh.excluded, [
      { id: '12-01', reason: 'not-gap-closure' },
      { id: '12-02', reason: 'not-gap-closure' },
      { id: '12-03', reason: 'executed' },
    ]);
  });

  test('--gaps --unexecuted with an empty intersection is refused', () => {
    const r = select([cand('12-01', { gap: true, executed: true }), cand('12-02')], ['--gaps', '--unexecuted']);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'empty');
    assert.equal(r.scope, 'gaps+unexecuted');
  });

  test('a plan id holding a control character is excluded as unsafe, never sent to the manifest', () => {
    const r = selectOk([cand('12-01'), cand('12-0\n2')], []);
    assert.deepEqual(ids(r.plans), ['12-01']);
    assert.deepEqual(r.excluded, [{ id: '12-0\n2', reason: 'unsafe-name' }]);
  });

  test('property: plans and excluded partition the candidates, in order, and every plan passes the filter', () => {
    const candArb = fc.uniqueArray(
      fc.record({ n: fc.integer({ min: 1, max: 40 }), gap: fc.boolean(), executed: fc.boolean() }),
      { selector: (c) => c.n, maxLength: 12 },
    ).map((xs) => xs.map(({ n, gap, executed }) => cand(`12-${String(n).padStart(2, '0')}`, { gap, executed })));
    fc.assert(fc.property(candArb, fc.boolean(), fc.boolean(), (candidates, gaps, unexecuted) => {
      const r = selectReviewPlans(candidates, { plans: null, gaps, unexecuted });
      const wantIds = candidates.filter((c) => (!gaps || c.gapClosure) && (!unexecuted || !c.executed)).map((c) => c.id);
      if (wantIds.length === 0 && (gaps || unexecuted)) return r.ok === false && r.reason === 'empty';
      if (!r.ok) return false;
      const got = ids(r.plans);
      const out = r.excluded.map((e) => e.id);
      return JSON.stringify(got) === JSON.stringify(wantIds)
        && got.length + out.length === candidates.length
        && candidates.every((c) => got.includes(c.id) !== out.includes(c.id));
    }));
  });
});

// ── collectReviewPlanCandidates ─────────────────────────────────────────────

describe('#4863 collectReviewPlanCandidates reads the canonical live plan set', () => {
  test('superseded plans are dropped and the nested plans/ layout is included', (t) => {
    const fx = makePhase({
      '12-01-PLAN.md': plan({ plan: '01' }),
      '12-02-PLAN.md': plan({ status: 'superseded' }),
      'plans/PLAN-01.md': plan({ plan: '01' }),
      '12-03-PLAN-REVIEW.md': '# not a plan\n',
      '12-04-PLAN-OUTLINE.md': '# not a plan\n',
    });
    t.after(() => cleanup(fx.root));
    const r = collectReviewPlanCandidates(fx.dir);
    assert.equal(r.ok, true);
    assert.deepEqual(r.candidates.map((c) => [c.id, c.file]), [
      ['12-01', '12-01-PLAN.md'],
      ['plans/PLAN-01.md', 'plans/PLAN-01.md'],
    ]);
  });

  test('a bare PLAN.md gets its file name as id', (t) => {
    const fx = makePhase({ 'PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    const r = collectReviewPlanCandidates(fx.dir);
    assert.deepEqual(r.candidates.map((c) => c.id), ['PLAN.md']);
  });

  test('zero plans is an empty, readable set', (t) => {
    const fx = makePhase({ 'README.md': '# phase\n' });
    t.after(() => cleanup(fx.root));
    assert.deepEqual(collectReviewPlanCandidates(fx.dir), { ok: true, candidates: [] });
  });

  test('executed follows the countable SUMMARY: blocked does not count, halted does, a stray summary marks nothing', (t) => {
    const fx = makePhase({
      '12-01-PLAN.md': plan(),
      '12-01-SUMMARY.md': summary('complete'),
      '12-02-PLAN.md': plan(),
      '12-02-SUMMARY.md': summary('blocked'),
      '12-03-PLAN.md': plan(),
      '12-03-SUMMARY.md': summary('halted'),
      '12-04-PLAN.md': plan(),
      '12-GAPCLOSURE-SUMMARY.md': summary('complete'),
    });
    t.after(() => cleanup(fx.root));
    const r = collectReviewPlanCandidates(fx.dir);
    assert.deepEqual(r.candidates.map((c) => [c.id, c.executed]), [
      ['12-01', true], ['12-02', false], ['12-03', true], ['12-04', false],
    ]);
  });

  test('gap_closure follows the plan document scalar rule: true and "true" only', (t) => {
    const fx = makePhase({
      '12-01-PLAN.md': plan({ gap_closure: 'true' }),
      '12-02-PLAN.md': plan({ gap_closure: '"true"' }),
      '12-03-PLAN.md': plan({ gap_closure: 'True' }),
      '12-04-PLAN.md': plan({ gap_closure: 'yes' }),
      '12-05-PLAN.md': plan(),
    });
    t.after(() => cleanup(fx.root));
    const r = collectReviewPlanCandidates(fx.dir);
    assert.deepEqual(r.candidates.map((c) => [c.id, c.gapClosure]), [
      ['12-01', true], ['12-02', true], ['12-03', false], ['12-04', false], ['12-05', false],
    ]);
  });

  test('a missing phase directory is unreadable, not an empty phase', (t) => {
    const root = createTempDir('gsd-4863-missing-');
    t.after(() => cleanup(root));
    const r = collectReviewPlanCandidates(path.join(root, 'nope'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unreadable');
  });

  test('a plans/ entry that cannot be listed is unreadable: the scan cannot see plans it knows exist', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan(), plans: 'not a directory\n' });
    t.after(() => cleanup(fx.root));
    const r = collectReviewPlanCandidates(fx.dir);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unreadable');
  });
});

// ── CLI: review-scope select ────────────────────────────────────────────────

function selectCli(cwd, phaseDir, tokens, extra = []) {
  return runGsdTools(['review-scope', 'select', ...extra, '--phase-dir', phaseDir, '--', ...tokens], cwd);
}

function selectCliJson(cwd, phaseDir, tokens) {
  const r = selectCli(cwd, phaseDir, tokens);
  assert.ok(r.success, `review-scope select failed: ${r.error}`);
  return JSON.parse(r.output);
}

function selectCliFailure(cwd, phaseDir, tokens) {
  const r = selectCli(cwd, phaseDir, tokens, ['--json-errors']);
  assert.equal(r.success, false, `expected a refusal, got: ${r.output}`);
  assert.notEqual(r.exitCode, 0);
  return JSON.parse(r.error.trim().split('\n').pop());
}

describe('#4863 review-scope select (CLI)', () => {
  test('prints scope, total, the selected plans and the excluded ones', (t) => {
    const fx = makePhase({
      '12-01-PLAN.md': plan(),
      '12-01-SUMMARY.md': summary(),
      '12-20-PLAN.md': plan({ gap_closure: 'true' }),
    });
    t.after(() => cleanup(fx.root));
    const out = selectCliJson(fx.root, fx.dir, ['--phase', '12', '--codex', '--gaps']);
    assert.deepEqual(out, {
      scope: 'gaps',
      total: 2,
      plans: [{ id: '12-20', file: '12-20-PLAN.md', path: posix(path.join(fx.dir, '12-20-PLAN.md')), gap_closure: true, executed: false }],
      excluded: [{ id: '12-01', reason: 'not-gap-closure' }],
    });
  });

  test('--raw prints the same payload as JSON text', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    const r = selectCli(fx.root, fx.dir, [], ['--raw']);
    assert.ok(r.success, r.error);
    assert.equal(JSON.parse(r.output).scope, 'full');
  });

  test('without a scope flag the selection is every live plan', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan(), '12-02-PLAN.md': plan(), 'plans/PLAN-03.md': plan() });
    t.after(() => cleanup(fx.root));
    const out = selectCliJson(fx.root, fx.dir, ['--phase', '12']);
    assert.equal(out.scope, 'full');
    assert.deepEqual(out.plans.map((p) => p.id), ['12-01', '12-02', 'plans/PLAN-03.md']);
  });

  test('an unknown plan id exits non-zero with review_scope_plan_not_found', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan(), '12-20-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    const err = selectCliFailure(fx.root, fx.dir, ['--plans', '20,99']);
    assert.equal(err.reason, 'review_scope_plan_not_found');
    assert.deepEqual(err.missing, ['99']);
    assert.deepEqual(err.available, ['12-01', '12-20']);
  });

  test('an ambiguous short id exits non-zero with review_scope_plan_ambiguous', (t) => {
    const fx = makePhase({ '12-03-PLAN.md': plan(), 'plans/PLAN-03.md': plan() });
    t.after(() => cleanup(fx.root));
    const err = selectCliFailure(fx.root, fx.dir, ['--plans', '03']);
    assert.equal(err.reason, 'review_scope_plan_ambiguous');
    assert.deepEqual(err.matches, ['12-03', 'plans/PLAN-03.md']);
  });

  test('an empty derived selection exits non-zero with review_scope_empty', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    const err = selectCliFailure(fx.root, fx.dir, ['--gaps']);
    assert.equal(err.reason, 'review_scope_empty');
    assert.equal(err.scope, 'gaps');
  });

  test('a malformed scope flag exits non-zero with usage', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    assert.equal(selectCliFailure(fx.root, fx.dir, ['--plans', '20', '--gaps']).reason, 'usage');
    assert.equal(selectCliFailure(fx.root, fx.dir, ['--plans']).reason, 'usage');
  });

  test('a missing phase directory exits non-zero with review_scope_unreadable', (t) => {
    const root = createTempDir('gsd-4863-cli-missing-');
    t.after(() => cleanup(root));
    const err = selectCliFailure(root, path.join(root, 'nope'), []);
    assert.equal(err.reason, 'review_scope_unreadable');
  });

  test('--phase-dir is required', (t) => {
    const root = createTempDir('gsd-4863-cli-noflag-');
    t.after(() => cleanup(root));
    const r = runGsdTools(['review-scope', 'select', '--json-errors', '--', '--gaps'], root);
    assert.equal(r.success, false);
    assert.notEqual(r.exitCode, 0);
  });
});

describe('#4863 parity: review-scope and phase-plan-index agree on executed and gap_closure', () => {
  test('same plan ids, has_summary === executed and the same gap_closure on one fixture', (t) => {
    const project = createTempProject('gsd-4863-parity-');
    t.after(() => cleanup(project));
    fs.writeFileSync(path.join(project, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## Phase 12: Foo\n');
    const dir = path.join(project, '.planning', 'phases', '12-foo');
    const files = {
      '12-01-PLAN.md': plan({ phase: 12, plan: '01' }),
      '12-01-SUMMARY.md': summary('complete'),
      '12-02-PLAN.md': plan({ phase: 12, plan: '02', gap_closure: 'true' }),
      '12-02-SUMMARY.md': summary('blocked'),
      '12-03-PLAN.md': plan({ phase: 12, plan: '03', gap_closure: '"true"' }),
      '12-03-SUMMARY.md': summary('halted'),
      '12-04-PLAN.md': plan({ phase: 12, plan: '04', status: 'superseded' }),
      '12-05-PLAN.md': plan({ phase: 12, plan: '05', gap_closure: 'True' }),
      'plans/PLAN-06.md': plan({ phase: 12, plan: '06', gap_closure: 'true' }),
      'plans/SUMMARY-06.md': summary('complete'),
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const index = runGsdTools(['phase-plan-index', '12'], project);
    assert.ok(index.success, index.error);
    const indexed = Object.fromEntries(JSON.parse(index.output).plans.map((p) => [p.id, [p.has_summary, p.gap_closure]]));
    const scoped = Object.fromEntries(selectCliJson(project, dir, []).plans.map((p) => [p.id, [p.executed, p.gap_closure]]));
    assert.deepEqual(scoped, indexed);
    assert.equal(Object.keys(scoped).length, 5);
  });
});

// ── carry ───────────────────────────────────────────────────────────────────

const CONFLICTS = [
  '<!-- gsd:plan-revision-conflicts:begin -->',
  '## Plan-Revision Conflicts',
  '- 12-01: revision 2 vs review 1',
  '<!-- gsd:plan-revision-conflicts:end -->',
].join('\n');

function reviewsFile({ reviewedAt = '2026-12-01T00:00:00Z', scope, plans = '[12-01, 12-02]', body = '## Claude Review\n\nok\n', conflicts = false, prior = '' } = {}) {
  const fm = ['---', 'phase: 12', `reviewed_at: ${reviewedAt}`];
  if (scope) fm.push(`scope: ${scope}`);
  fm.push(`plans_reviewed: ${plans}`, '---');
  const parts = [fm.join('\n'), '', '# Cross-AI Plan Review — Phase 12', ''];
  if (conflicts) parts.push(CONFLICTS, '');
  parts.push(body);
  if (prior) parts.push(prior);
  return parts.join('\n');
}

/** Unfenced lines of `text` equal to `marker`. */
function unfencedMarkerLines(text, marker) {
  const lines = text.split(/\r?\n/);
  const fenced = new Uint8Array(lines.length);
  for (const b of scanFencedBlocks(lines)) fenced.fill(1, b.openLineIdx, b.closeLineIdx === -1 ? lines.length : b.closeLineIdx + 1);
  return lines.map((l, i) => (!fenced[i] && l.trim() === marker ? i : -1)).filter((i) => i !== -1);
}

describe('#4863 buildPriorReviewBlock', () => {
  test('nothing to carry: absent or empty previous text gives an empty block', () => {
    assert.equal(buildPriorReviewBlock(''), '');
    assert.equal(buildPriorReviewBlock('\n\n  \n'), '');
    assert.equal(buildPriorReviewBlock(null), '');
  });

  test('first carry: one marked block holding the whole previous file, labelled from its frontmatter', () => {
    const prev = reviewsFile({ scope: 'full' });
    const block = buildPriorReviewBlock(prev);
    assert.equal(unfencedMarkerLines(block, PRIOR_REVIEW_BEGIN).length, 1);
    assert.equal(unfencedMarkerLines(block, PRIOR_REVIEW_END).length, 1);
    assert.ok(block.trimEnd().endsWith(PRIOR_REVIEW_END), 'the end marker is the last line');
    assert.ok(block.startsWith(PRIOR_REVIEW_BEGIN), 'the begin marker is the first line');
    const entries = parsePriorReviewEntries(block);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].label, 'reviewed_at 2026-12-01T00:00:00Z · scope full · plans 12-01, 12-02');
    assert.equal(entries[0].body, prev.replace(/\s+$/, ''));
  });

  test('a previous file with no frontmatter is carried with unknown label fields', () => {
    const prev = '# Cross-AI Plan Review — Phase 12\n\nbody\n';
    const [entry] = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entry.label, 'reviewed_at unknown · scope unknown · plans unknown');
    assert.equal(entry.body, prev.replace(/\s+$/, ''));
  });

  test('the live Plan-Revision Conflicts block is not duplicated into the carried entry', () => {
    const prev = reviewsFile({ conflicts: true });
    const [entry] = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.ok(!entry.body.includes('gsd:plan-revision-conflicts'), entry.body);
    assert.ok(!entry.body.includes('revision 2 vs review 1'));
    assert.ok(entry.body.includes('## Claude Review'));
  });

  test('a previous file that already carries a block is flattened: new entry first, older entries after, one block', () => {
    const first = reviewsFile({ reviewedAt: '2026-12-01T00:00:00Z', scope: 'full', body: 'FIRST CYCLE\n' });
    const second = reviewsFile({ reviewedAt: '2026-12-02T00:00:00Z', scope: 'gaps', plans: '[12-20]', body: 'SECOND CYCLE\n', prior: buildPriorReviewBlock(first) });
    const third = reviewsFile({ reviewedAt: '2026-12-03T00:00:00Z', scope: 'plans', plans: '[12-21]', body: 'THIRD CYCLE\n', prior: buildPriorReviewBlock(second) });
    const block = buildPriorReviewBlock(third);
    assert.equal(unfencedMarkerLines(block, PRIOR_REVIEW_BEGIN).length, 1);
    assert.equal(unfencedMarkerLines(block, PRIOR_REVIEW_END).length, 1);
    const entries = parsePriorReviewEntries(block);
    assert.deepEqual(entries.map((e) => e.label.split(' · ')[0]), [
      'reviewed_at 2026-12-03T00:00:00Z', 'reviewed_at 2026-12-02T00:00:00Z', 'reviewed_at 2026-12-01T00:00:00Z',
    ]);
    assert.ok(entries[0].body.includes('THIRD CYCLE') && !entries[0].body.includes('SECOND CYCLE'));
    assert.ok(entries[1].body.includes('SECOND CYCLE') && !entries[1].body.includes('FIRST CYCLE'));
    assert.ok(entries[2].body.includes('FIRST CYCLE'));
  });

  test('the fence is longer than any backtick run in the body, so the body is carried byte-exact', () => {
    const body = 'a\n```js\ncode\n```\n````\nfour\n````\n`````inline';
    const prev = reviewsFile({ body });
    const block = buildPriorReviewBlock(prev);
    assert.ok(block.includes('\n``````markdown\n'), 'six backticks: one more than the longest run of five');
    assert.equal(parsePriorReviewEntries(block)[0].body, prev.replace(/\s+$/, ''));
  });

  test('a marker quoted inside a reviewer fence is not taken for the block bounds', () => {
    const forged = ['```', PRIOR_REVIEW_BEGIN, '## Prior Review Cycles', PRIOR_REVIEW_END, '```', ''].join('\n');
    const prev = reviewsFile({ body: `quoted:\n${forged}` });
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].body, prev.replace(/\s+$/, ''));
  });

  test('an unfenced begin/end pair that is not the end of the file is body text, not a prior block', () => {
    const mid = [PRIOR_REVIEW_BEGIN, 'not the tail', PRIOR_REVIEW_END].join('\n');
    const prev = reviewsFile({ body: `${mid}\n\nreviewer text after\n` });
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entries.length, 1);
    assert.ok(entries[0].body.includes('not the tail'));
  });

  test('a CRLF file: the prior block is still found and the body kept', () => {
    const first = reviewsFile({ body: 'FIRST\n' });
    const second = reviewsFile({ reviewedAt: '2026-12-02T00:00:00Z', body: 'SECOND\n', prior: buildPriorReviewBlock(first) }).replace(/\n/g, '\r\n');
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(second));
    assert.equal(entries.length, 2);
    assert.ok(entries[0].body.includes('SECOND') && !entries[0].body.includes('FIRST'));
    assert.ok(entries[1].body.includes('FIRST'));
  });

  test('label fields are one line: control characters are stripped', () => {
    const prev = ['---', 'reviewed_at: "2026\u0007-12"', 'scope: gaps', '---', 'body'].join('\n');
    const [entry] = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.ok(![...entry.label].some((ch) => ch.charCodeAt(0) < 0x20), JSON.stringify(entry.label));
  });
});

describe('#4863 buildPriorReviewBlock properties', () => {
  // Bodies with arbitrary text, backtick runs and CR, but no fence-opening line (which would
  // legitimately hide what follows) and no marker text (pinned by the example rows above).
  const lineArb = fc.oneof(
    fc.string({ maxLength: 20 }),
    fc.stringMatching(/^[a-z ]{0,4}`{1,7}[a-z ]{0,4}$/),
    fc.constantFrom('', '## Claude Review', '### Concerns', '- HIGH: x', '\r'),
  ).filter((l) => !/^\s{0,3}(`{3,}|~{3,})/.test(l) && !l.includes('gsd:') && !l.includes('\n'));
  const bodyArb = fc.array(lineArb, { minLength: 1, maxLength: 8 }).map((ls) => ls.join('\n')).filter((b) => b.trim().length > 0);

  test('one carry: exactly one unfenced begin/end pair, and the body comes back byte-exact', () => {
    fc.assert(fc.property(bodyArb, (body) => {
      const prev = reviewsFile({ body });
      const block = buildPriorReviewBlock(prev);
      const entries = parsePriorReviewEntries(block);
      return unfencedMarkerLines(block, PRIOR_REVIEW_BEGIN).length === 1
        && unfencedMarkerLines(block, PRIOR_REVIEW_END).length === 1
        && entries.length === 1
        && entries[0].body === prev.replace(/\s+$/, '');
    }));
  });

  test('a chain of scoped runs keeps every cycle, newest first, in one block', () => {
    fc.assert(fc.property(fc.array(bodyArb, { minLength: 1, maxLength: 4 }), (bodies) => {
      let prior = '';
      const heads = [];
      bodies.forEach((body, i) => {
        const head = reviewsFile({ reviewedAt: `2026-12-0${i + 1}T00:00:00Z`, body });
        heads.push(head.replace(/\s+$/, ''));
        prior = buildPriorReviewBlock(prior ? `${head}\n${prior}` : head);
      });
      const entries = parsePriorReviewEntries(prior);
      return unfencedMarkerLines(prior, PRIOR_REVIEW_BEGIN).length === 1
        && JSON.stringify(entries.map((e) => e.body)) === JSON.stringify([...heads].reverse());
    }));
  });
});

// ── CLI: review-scope carry ─────────────────────────────────────────────────

describe('#4863 review-scope carry (CLI)', () => {
  test('--raw prints the block for an existing REVIEWS.md', (t) => {
    const root = createTempDir('gsd-4863-carry-');
    t.after(() => cleanup(root));
    const file = path.join(root, '12-REVIEWS.md');
    const prev = reviewsFile({ scope: 'full' });
    fs.writeFileSync(file, prev);
    const r = runGsdTools(['review-scope', 'carry', '--reviews-file', file, '--raw'], root);
    assert.ok(r.success, r.error);
    assert.equal(r.output.trim(), buildPriorReviewBlock(prev).trim());
  });

  test('a missing REVIEWS.md carries nothing', (t) => {
    const root = createTempDir('gsd-4863-carry-none-');
    t.after(() => cleanup(root));
    const r = runGsdTools(['review-scope', 'carry', '--reviews-file', path.join(root, 'absent.md'), '--raw'], root);
    assert.ok(r.success, r.error);
    assert.equal(r.output.trim(), '');
  });

  test('a REVIEWS.md that cannot be read exits non-zero with review_scope_unreadable', (t) => {
    const root = createTempDir('gsd-4863-carry-dir-');
    t.after(() => cleanup(root));
    const dirAsFile = path.join(root, '12-REVIEWS.md');
    fs.mkdirSync(dirAsFile);
    const r = runGsdTools(['review-scope', 'carry', '--json-errors', '--reviews-file', dirAsFile, '--raw'], root);
    assert.equal(r.success, false);
    assert.equal(JSON.parse(r.error.trim().split('\n').pop()).reason, 'review_scope_unreadable');
  });

  test('--reviews-file is required', (t) => {
    const root = createTempDir('gsd-4863-carry-noflag-');
    t.after(() => cleanup(root));
    const r = runGsdTools(['review-scope', 'carry', '--json-errors'], root);
    assert.equal(r.success, false);
  });
});
