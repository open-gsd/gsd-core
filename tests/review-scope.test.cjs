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
  readReviewsFile,
  appendPriorReviewBlock,
  appendPriorReviewBlockToFile,
  REVIEW_VALUE_FLAGS,
  REVIEW_SCOPE_FLAGS,
  PRIOR_REVIEW_BEGIN,
  PRIOR_REVIEW_ENTRIES,
  PRIOR_REVIEW_END,
} = require('../gsd-core/bin/lib/review-scope.cjs');
const { readPlanBounded } = require('../gsd-core/bin/lib/review-read-check.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');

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

  test('the bare words after the --plans value are recorded, passing over other flags (a value flag with its value word), for selectReviewPlans to check against the plan ids', () => {
    assert.deepEqual(parseOk(['--plans', '02', '03']).plansTrailing, ['03']);
    assert.deepEqual(parseOk(['--plans=02', '03']).plansTrailing, ['03']);
    assert.deepEqual(parseOk(['--plans', '01', '03,02', '04', '--codex', '05']).plansTrailing, ['03,02', '04', '05']);
    // Value-less flags are skipped over, a flag that takes a value (--phase N, --ws name; review.md gather_context) is skipped with its value.
    assert.deepEqual(parseOk(['--plans', '01', '--codex', '02']).plansTrailing, ['02']);
    assert.deepEqual(parseOk(['--plans', '01', '--phase', '03', '--ws', 'foo', '--all', '04']).plansTrailing, ['04']);
    // The `=` form is one word, a flag like any other: nothing after it is skipped.
    assert.deepEqual(parseOk(['--plans', '01', '--phase=03', '04']).plansTrailing, ['04']);
    assert.deepEqual(parseOk(['--plans', '01', '--ws=foo', '04']).plansTrailing, ['04']);
    assert.equal('plansTrailing' in parseOk(['--plans', '02']), false);
    assert.equal('plansTrailing' in parseOk(['--plans', '02', '--codex']), false);
    assert.equal('plansTrailing' in parseOk(['--plans', '02', '--phase', '03']), false);
    assert.equal('plansTrailing' in parseOk(['03', '--plans', '02']), false);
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

  test('flag-shaped non-scope tokens inserted anywhere but between --plans and its value never change the request (bar the trailing words)', () => {
    fc.assert(fc.property(
      fc.array(scopeTok, { maxLength: 8 }),
      fc.array(fc.tuple(fc.nat(), fc.constantFrom(...NOISE)), { maxLength: 6 }),
      (tokens, inserts) => {
        const noisy = [...tokens];
        for (const [at, tok] of inserts) {
          const i = at % (noisy.length + 1);
          // Not between `--plans` and its value: there the noise would be taken as the value.
          if (i > 0 && noisy[i - 1] === '--plans') continue;
          noisy.splice(i, 0, tok);
        }
        const a = parseReviewScopeArgs(tokens);
        const b = parseReviewScopeArgs(noisy);
        // The words that may be more plan ids are checked by the next property; everything else is the same request.
        const bare = (r) => (r.ok ? { ...r.request, plansTrailing: undefined } : r.reason);
        return a.ok === b.ok && JSON.stringify(bare(a)) === JSON.stringify(bare(b));
      },
    ), { seed: 4863, numRuns: 500 });
  });
});

describe('#4863 a flag after the --plans value never adds a plan to the selection silently', () => {
  const phase = ['12-01', '12-02', '12-03', '12-04', '03', 'foo'].map((id) => cand(id));
  const word = fc.constantFrom('01', '02', '03', '04,05', '12', 'foo', '12-01', '--codex', '--all', '--phase', '--ws', '--phase=03', '--cycle-summary');
  // Most runs start with a --plans value, so the selection branch is what is exercised.
  const tokensArb = fc.tuple(fc.constantFrom('01', '02,03', '12-01', 'foo', '99'), fc.array(word, { maxLength: 7 })).map(([value, rest]) => ['--plans', value, ...rest]);
  const flags = ['--codex', '--claude', '--all', '--cycle-summary', '--gaps-only', '--agy'];

  test('inserting a value-less flag anywhere after the value keeps the selection, or refuses as usage (or as the un-noised request refuses)', () => {
    let selected = 0;
    let refused = 0;
    fc.assert(fc.property(
      tokensArb,
      fc.array(fc.tuple(fc.nat(), fc.constantFrom(...flags)), { maxLength: 4 }),
      (tokens, inserts) => {
        const noisy = [...tokens];
        for (const [at, tok] of inserts) {
          const i = 2 + (at % (noisy.length - 1));
          // Not between a value flag and its value: there the noise would be taken as the value.
          if (REVIEW_VALUE_FLAGS.includes(noisy[i - 1])) continue;
          noisy.splice(i, 0, tok);
        }
        const a = parseReviewScopeArgs(tokens);
        const b = parseReviewScopeArgs(noisy);
        if (!b.ok) return true;
        const before = a.ok ? selectReviewPlans(phase, a.request) : null;
        const after = selectReviewPlans(phase, b.request);
        if (!after.ok) {
          refused++;
          return after.reason === 'usage' || (before !== null && !before.ok && before.reason === after.reason);
        }
        selected++;
        return before !== null && before.ok && JSON.stringify(ids(before.plans)) === JSON.stringify(ids(after.plans));
      },
    ), { seed: 4863, numRuns: 500 });
    assert.ok(selected > 100 && refused > 100, `both branches must be reached: ${selected} selected, ${refused} refused`);
  });
});

describe('#4863 REVIEW_SCOPE_FLAGS parity with the review command', () => {
  test('every scope flag is in commands/gsd/review.md argument-hint and is accepted by the parser', () => {
    // allow-test-rule: source-text-is-the-product (#4863)
    const hint = extractFrontmatter(fs.readFileSync(path.join(__dirname, '..', 'commands', 'gsd', 'review.md'), 'utf-8'))['argument-hint'];
    assert.equal(typeof hint, 'string');
    const tokens = new Set(hint.replace(/[[\]|]/g, ' ').split(/\s+/).filter(Boolean));
    assert.deepEqual([...REVIEW_SCOPE_FLAGS], ['--plans', '--gaps', '--unexecuted']);
    for (const flag of REVIEW_SCOPE_FLAGS) {
      assert.ok(tokens.has(flag), `${flag} missing from argument-hint ${JSON.stringify(hint)}`);
      assert.equal(parseReviewScopeArgs(flag === '--plans' ? [flag, '01'] : [flag]).ok, true, flag);
    }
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

  test('--plans compares in NFC: a decomposed file name matches a composed token and the reverse, ids as written', () => {
    const nfc = 'caf\u00e9';
    const nfd = 'cafe\u0301';
    const phase = [cand(`12-${nfd}`), cand('12-other')];
    assert.deepEqual(ids(selectOk(phase, ['--plans', nfc]).plans), [`12-${nfd}`]);
    assert.deepEqual(ids(selectOk(phase, ['--plans', `12-${nfc}`]).plans), [`12-${nfd}`]);
    const composed = [cand(`12-${nfc}`), cand('12-other')];
    assert.deepEqual(ids(selectOk(composed, ['--plans', nfd]).plans), [`12-${nfc}`]);
    assert.deepEqual(ids(selectOk(composed, ['--plans', `12-${nfd}`]).plans), [`12-${nfc}`]);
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

  test('`--plans 02 03` (a list written with a space) is refused as usage when the next word is a plan id, full or short', () => {
    for (const tokens of [['--plans', '20', '21'], ['--plans=20', '21'], ['--plans', '20', '12-21']]) {
      const r = select(PHASE, tokens);
      assert.equal(r.ok, false, JSON.stringify(tokens));
      assert.equal(r.reason, 'usage');
      assert.ok(r.detail.startsWith('--plans takes one comma-separated list; write --plans 20,'), r.detail);
    }
    assert.equal(select(PHASE, ['--plans', '20', '21']).detail, '--plans takes one comma-separated list; write --plans 20,21');
    // A value-less flag between the value and the word does not hide it.
    const afterFlag = select(PHASE, ['--plans', '20', '--codex', '21']);
    assert.equal(afterFlag.reason, 'usage');
    assert.equal(afterFlag.detail, '--plans takes one comma-separated list; write --plans 20,21');
  });

  test('`--plans 01 --codex 02` is refused suggesting `--plans 01,02`, whichever value-less flag sits between', () => {
    const phase = [cand('12-01'), cand('12-02'), cand('03'), cand('foo')];
    for (const flag of ['--codex', '--all', '--cycle-summary', '--claude']) {
      const r = select(phase, ['--plans', '01', flag, '02']);
      assert.equal(r.ok, false, flag);
      assert.equal(r.reason, 'usage', flag);
      assert.equal(r.detail, '--plans takes one comma-separated list; write --plans 01,02', flag);
    }
  });

  test('the value of --phase and --ws is not a plan id, even when a plan has that id; value-less review flags after the list are fine', () => {
    const phase = [cand('12-01'), cand('12-02'), cand('03'), cand('foo')];
    assert.deepEqual(ids(selectOk(phase, ['--plans', '01', '--phase', '03']).plans), ['12-01']);
    assert.deepEqual(ids(selectOk(phase, ['--plans', '01', '--ws', 'foo']).plans), ['12-01']);
    assert.deepEqual(ids(selectOk(phase, ['--phase', '03', '--plans', '01,02', '--claude']).plans), ['12-01', '12-02']);
    assert.deepEqual(ids(selectOk(phase, ['--plans', '01,02', '--claude', '--codex', '--cycle-summary', '--all']).plans), ['12-01', '12-02']);
  });

  test('a word with an empty item (`03,`) still has its ids read: the suggestion drops the empty item', () => {
    const phase = [cand('12-01'), cand('12-02'), cand('12-03')];
    for (const [tokens, want] of [[['--plans', '01', '03,'], '01,03'], [['--plans', '01', '03,,02'], '01,03,02']]) {
      const r = select(phase, tokens);
      assert.equal(r.reason, 'usage', JSON.stringify(tokens));
      assert.equal(r.detail, `--plans takes one comma-separated list; write --plans ${want}`, JSON.stringify(tokens));
    }
  });

  test('the suggestion names each plan once, as first typed: `01` and `12-01` are one plan', () => {
    const phase = [cand('12-01'), cand('12-02')];
    assert.equal(select(phase, ['--plans', '12-01', '01', '02']).detail, '--plans takes one comma-separated list; write --plans 12-01,02');
    assert.equal(select(phase, ['--plans', '02', '12-01', '01']).detail, '--plans takes one comma-separated list; write --plans 02,12-01');
  });

  test('words that only repeat a plan already in the list are not refused, and the selection is unchanged', () => {
    const phase = [cand('12-01'), cand('12-02')];
    for (const tokens of [['--plans', '12-01', '12-01'], ['--plans', '01', '12-01'], ['--plans', '12-01', '01'], ['--plans', '01,02', '12-02', '--codex', '01']]) {
      const r = selectOk(phase, tokens);
      assert.deepEqual(ids(r.plans), tokens[1] === '01,02' ? ['12-01', '12-02'] : ['12-01'], JSON.stringify(tokens));
    }
  });

  test('the suggestion is pasteable: only default-ignorable marks and control characters are spelled out, visible non-ASCII stays as typed, nothing is quoted', () => {
    const phase = [cand('12-02'), cand('12-caf\u00e9'), cand('12-a\ufe0f'), cand('12-b\u0001')];
    assert.equal(select(phase, ['--plans', '02', 'caf\u00e9', 'a\ufe0f']).detail, '--plans takes one comma-separated list; write --plans 02,caf\u00e9,a\\ufe0f');
    assert.equal(select(phase, ['--plans', '02', 'b\u0001']).detail, '--plans takes one comma-separated list; write --plans 02,b\\u0001');
  });

  test('`--plans 01 03,02` and `--plans 01 02 03` are refused with a suggestion holding every id the words named, in typed order', () => {
    const phase = [cand('12-01'), cand('12-02'), cand('12-03')];
    for (const [tokens, want] of [
      [['--plans', '01', '03,02'], '01,03,02'],
      [['--plans', '01', '02', '03'], '01,02,03'],
      [['--plans=01', '03,02', '12'], '01,03,02'],
      [['--plans', '01', '12', '03'], '01,03'],
    ]) {
      const r = select(phase, tokens);
      assert.equal(r.ok, false, JSON.stringify(tokens));
      assert.equal(r.reason, 'usage');
      assert.equal(r.detail, `--plans takes one comma-separated list; write --plans ${want}`, JSON.stringify(tokens));
    }
  });

  test('a word after the --plans value that names no plan (a phase number) leaves the request alone, even beside other words', () => {
    const phase = [cand('12-01'), cand('12-02'), cand('12-03')];
    assert.deepEqual(ids(selectOk(phase, ['--plans', '01', '12']).plans), ['12-01']);
    assert.deepEqual(ids(selectOk(phase, ['--plans', '01', '12', '13,14']).plans), ['12-01']);
    assert.deepEqual(ids(selectOk(phase, ['--plans', '02', '--phase', '03']).plans), ['12-02']);
  });

  test('a decomposed (NFD) id in the suggestion is printed as written, not escaped', () => {
    const nfd = '12-cafe\u0301';
    const r = select([cand('12-01'), cand(nfd)], ['--plans', '01', 'cafe\u0301']);
    assert.equal(r.ok, false);
    assert.equal(r.detail, '--plans takes one comma-separated list; write --plans 01,cafe\u0301');
  });

  test('a bare word after the --plans value that is no plan id (a phase number) is not refused', () => {
    assert.deepEqual(ids(selectOk(PHASE, ['--plans', '20', '12']).plans), ['12-20']);
    assert.deepEqual(ids(selectOk(PHASE, ['12', '--plans', '20']).plans), ['12-20']);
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

  test('a full review never drops a candidate: every plan is selected, none excluded as unsafe', () => {
    const r = selectOk([cand('12-01'), cand('12-02')], []);
    assert.deepEqual(ids(r.plans), ['12-01', '12-02']);
    assert.deepEqual(r.excluded, []);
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

describe('#4863 collectReviewPlanCandidates refuses what it cannot read safely', () => {
  function symlinkOrSkip(t, target, linkPath, type) {
    try {
      fs.symlinkSync(target, linkPath, type);
      return true;
    } catch {
      t.skip('symlinks cannot be created on this platform');
      return false;
    }
  }

  function refused(r, file) {
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.reason, 'unreadable');
    assert.equal(r.file, file);
    assert.ok(r.detail.endsWith('so the review cannot send it'), r.detail);
    assert.ok(!r.detail.includes('cannot be scoped'), r.detail);
  }

  test('a symlinked plan is refused, naming it', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan(), 'outside.md': plan() });
    t.after(() => cleanup(fx.root));
    fs.unlinkSync(path.join(fx.dir, '12-01-PLAN.md'));
    if (!symlinkOrSkip(t, path.join(fx.dir, 'outside.md'), path.join(fx.dir, '12-01-PLAN.md'))) return;
    refused(collectReviewPlanCandidates(fx.dir), '12-01-PLAN.md');
  });

  test('a plan under a symlinked plans/ directory that resolves outside the phase is refused', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    const elsewhere = path.join(fx.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'PLAN-02.md'), plan());
    if (!symlinkOrSkip(t, elsewhere, path.join(fx.dir, 'plans'), 'dir')) return;
    const r = collectReviewPlanCandidates(fx.dir);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.reason, 'unreadable');
  });

  test('a directory named like a plan is never listed as a readable plan', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    fs.mkdirSync(path.join(fx.dir, '12-02-PLAN.md'));
    refused(collectReviewPlanCandidates(fx.dir), '12-02-PLAN.md');
  });

  for (const [label, ch] of [['space', ' '], ['comma', ','], ['hash', '#'], ['colon', ':'], ['bracket', ']'], ['variation selector', '\uFE0F'], ['combining grapheme joiner', '\u034F'], ['hangul filler', '\u3164']]) {
    test(`a plan id holding a ${label} is refused, never silently dropped`, (t) => {
      if (ch === ':' && process.platform === 'win32') {
        t.skip('NTFS reads ":" as an alternate-data-stream separator');
        return;
      }
      const file = `12-0${ch}1-PLAN.md`;
      const fx = makePhase({ '12-02-PLAN.md': plan() });
      t.after(() => cleanup(fx.root));
      try {
        fs.writeFileSync(path.join(fx.dir, file), plan());
      } catch {
        t.skip(`a file name holding a ${label} cannot exist on this platform`);
        return;
      }
      refused(collectReviewPlanCandidates(fx.dir), file);
    });
  }

  for (const [label, name] of [['a decomposed (NFD) letter', '03-01-cafe\u0301-PLAN.md'], ['a plus sign', '03-01-c++-PLAN.md']]) {
    test(`a plan id holding ${label} is accepted`, (t) => {
      const fx = makePhase({ '03-02-PLAN.md': plan() });
      t.after(() => cleanup(fx.root));
      try {
        fs.writeFileSync(path.join(fx.dir, name), plan());
      } catch {
        t.skip(`a file name holding ${label} cannot exist on this platform`);
        return;
      }
      const r = collectReviewPlanCandidates(fx.dir);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.ok(r.candidates.some((c) => c.file === name), JSON.stringify(r.candidates));
    });
  }

  // APFS merges NFC and NFD names on disk, so two such plan files cannot be told apart there: the plan scan is
  // patched (and restored in finally) to list both names, and both are written so every read finds a file.
  function withScanList(fx, files, run) {
    const planScan = require('../gsd-core/bin/lib/plan-scan.cjs');
    const real = planScan.scanPhasePlans;
    for (const [name, content] of files) fs.writeFileSync(path.join(fx.dir, name), content);
    planScan.scanPhasePlans = (dir) => ({ ...real(dir), planFiles: files.map(([name]) => name) });
    try {
      return run();
    } finally {
      planScan.scanPhasePlans = real;
    }
  }

  function withTwinPlanScan(fx, run, extra = []) {
    const nfc = '12-caf\u00e9-PLAN.md';
    const nfd = '12-cafe\u0301-PLAN.md';
    return withScanList(fx, [...extra, [nfc, plan()], [nfd, plan()]], () => run({ nfc: '12-caf\u00e9', nfd: '12-cafe\u0301' }));
  }

  test('two plan files whose ids are equal after NFC normalization are refused as ambiguous, naming both as written', (t) => {
    const fx = makePhase({ '12-02-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    withTwinPlanScan(fx, (ids) => {
      const r = collectReviewPlanCandidates(fx.dir);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'name_clash');
      // Plan files are listed in sorted order, and the decomposed name sorts first.
      assert.equal(r.plan, ids.nfd);
      assert.deepEqual(r.matches, [ids.nfd, ids.nfc]);
      assert.ok(r.detail.startsWith('two plan files have the same id after Unicode normalization; rename one so each id is distinct: '), r.detail);
      // Each plan is named by its file and by an escaped form no renderer can fold, with its normalization form.
      assert.ok(r.detail.includes('= 12-cafe\\u0301-PLAN.md (NFD)'), r.detail);
      assert.ok(r.detail.includes('= 12-caf\\u00e9-PLAN.md (NFC)'), r.detail);
    });
  });

  test('the clash is settled before any plan is read: an NFC pair beside an oversize plan is name_clash, not unreadable', (t) => {
    const fx = makePhase({});
    t.after(() => cleanup(fx.root));
    withTwinPlanScan(fx, (ids) => {
      const r = collectReviewPlanCandidates(fx.dir, { maxBytes: 64 });
      assert.equal(r.reason, 'name_clash', JSON.stringify(r));
      assert.deepEqual(r.matches, [ids.nfd, ids.nfc]);
    }, [['12-01-PLAN.md', '#'.padEnd(65, 'x')]]);
  });

  test('a file name that is neither NFC nor NFD (U+212B ANGSTROM SIGN) is tagged as such, beside its NFC twin', (t) => {
    const fx = makePhase({});
    t.after(() => cleanup(fx.root));
    const angstrom = '12-\u212b-PLAN.md';
    const composed = '12-\u00c5-PLAN.md';
    withScanList(fx, [[angstrom, plan()], [composed, plan()]], () => {
      const r = collectReviewPlanCandidates(fx.dir);
      assert.equal(r.reason, 'name_clash', JSON.stringify(r));
      assert.ok(r.detail.includes('= 12-\\u212b-PLAN.md (neither NFC nor NFD)'), r.detail);
      assert.ok(r.detail.includes('= 12-\\u00c5-PLAN.md (NFC)'), r.detail);
    });
  });

  test('review-scope select maps NFC-equal plan ids to review_scope_plan_name_clash (not a usage error), without the "name the full id" advice', (t) => {
    if (process.env.GSD_TEST_CLI_MODE === 'process') {
      t.skip('the plan scan is patched in this process');
      return;
    }
    const fx = makePhase({ '12-02-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    withTwinPlanScan(fx, (ids) => {
      const err = selectCliFailure(fx.root, fx.dir, []);
      assert.equal(err.reason, 'review_scope_plan_name_clash');
      assert.equal(err.plan, ids.nfd);
      assert.deepEqual(err.matches, [ids.nfd, ids.nfc]);
      assert.ok(!err.message.includes('Name the full id'), err.message);
      assert.ok(err.message.includes('same id after Unicode normalization'), err.message);
      assert.ok(err.message.includes('= 12-cafe\\u0301-PLAN.md (NFD)'), err.message);
      assert.ok(err.message.includes('= 12-caf\\u00e9-PLAN.md (NFC)'), err.message);
      // Under the v2 exit contract the status is that of an unreadable phase directory, not of a usage error: no argv is involved.
      const clash = selectCli(fx.root, fx.dir, [], ['--exit-contract=v2']);
      const unreadable = selectCli(fx.root, path.join(fx.root, 'absent-phase'), [], ['--exit-contract=v2']);
      const usageRefusal = selectCli(fx.root, fx.dir, ['--plans'], ['--exit-contract=v2']);
      assert.equal(clash.exitCode, unreadable.exitCode);
      assert.notEqual(clash.exitCode, usageRefusal.exitCode);
    });
  });

  test('selectReviewPlans refuses a token whose matches are NFC-equal with the collect payload shape, by full id and by short id', () => {
    const nfc = '12-caf\u00e9';
    const nfd = '12-cafe\u0301';
    for (const token of [nfc, nfd, 'caf\u00e9']) {
      const r = select([cand(nfd), cand(nfc)], ['--plans', token]);
      assert.equal(r.ok, false, token);
      assert.deepEqual(Object.keys(r).sort(), ['detail', 'matches', 'ok', 'plan', 'reason'], JSON.stringify(r));
      assert.equal(r.reason, 'name_clash');
      assert.equal(r.plan, nfd);
      assert.deepEqual(r.matches, [nfd, nfc]);
      assert.ok(r.detail.includes('= 12-cafe\\u0301-PLAN.md (NFD)') && r.detail.includes('= 12-caf\\u00e9-PLAN.md (NFC)'), r.detail);
    }
    // Not a --plans run: nothing is matched, so nothing is ambiguous.
    assert.equal(select([cand(nfd), cand(nfc)], []).ok, true);
  });

  test('a clash among plans the tokens do not name does not refuse an unambiguous --plans token', () => {
    const r = selectOk([cand('12-01'), cand('12-cafe\u0301'), cand('12-caf\u00e9')], ['--plans', '12-01']);
    assert.deepEqual(ids(r.plans), ['12-01']);
  });

  test('a plan of 63, 64 and 65 bytes with maxBytes 64: ok, ok, refused', (t) => {
    for (const [size, ok] of [[63, true], [64, true], [65, false]]) {
      const fx = makePhase({ '12-01-PLAN.md': '#'.padEnd(size, 'x') });
      t.after(() => cleanup(fx.root));
      const r = collectReviewPlanCandidates(fx.dir, { maxBytes: 64 });
      assert.equal(r.ok, ok, `${size} bytes: ${JSON.stringify(r)}`);
      if (!ok) refused(r, '12-01-PLAN.md');
    }
  });

  test('the read itself is bounded: a file that grows past the cap after the size check is refused', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': '#'.padEnd(64, 'x') });
    t.after(() => cleanup(fx.root));
    const real = fs.lstatSync;
    fs.lstatSync = (...a) => {
      const st = real.apply(fs, a);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 1 });
    };
    try {
      refused(collectReviewPlanCandidates(fx.dir, { maxBytes: 10 }), '12-01-PLAN.md');
    } finally {
      fs.lstatSync = real;
    }
  });
});

describe('#4863 readReviewsFile', () => {
  test('a missing file reads as empty text', (t) => {
    const root = createTempDir('gsd-4863-rrf-');
    t.after(() => cleanup(root));
    assert.deepEqual(readReviewsFile(path.join(root, 'absent.md')), { ok: true, text: '' });
    assert.deepEqual(readReviewsFile(path.join(root, 'absent.md', 'below.md')), { ok: true, text: '' });
  });

  test('a symlink is refused', (t) => {
    const root = createTempDir('gsd-4863-rrf-');
    t.after(() => cleanup(root));
    fs.writeFileSync(path.join(root, 'real.md'), 'x');
    try {
      fs.symlinkSync(path.join(root, 'real.md'), path.join(root, 'link.md'));
    } catch {
      t.skip('symlinks cannot be created on this platform');
      return;
    }
    const r = readReviewsFile(path.join(root, 'link.md'));
    assert.equal(r.ok, false);
    assert.equal(typeof r.detail, 'string');
  });

  test('a directory is refused', (t) => {
    const root = createTempDir('gsd-4863-rrf-');
    t.after(() => cleanup(root));
    fs.mkdirSync(path.join(root, 'dir.md'));
    assert.equal(readReviewsFile(path.join(root, 'dir.md')).ok, false);
  });

  test('63, 64 and 65 bytes with maxBytes 64: ok, ok, refused', (t) => {
    const root = createTempDir('gsd-4863-rrf-');
    t.after(() => cleanup(root));
    for (const [size, ok] of [[63, true], [64, true], [65, false]]) {
      const file = path.join(root, `r${size}.md`);
      fs.writeFileSync(file, 'x'.repeat(size));
      const r = readReviewsFile(file, { maxBytes: 64 });
      assert.equal(r.ok, ok, `${size} bytes: ${JSON.stringify(r)}`);
      if (ok) assert.equal(r.text.length, size);
    }
  });

  test('any other read error is refused with its code', (t) => {
    const root = createTempDir('gsd-4863-rrf-');
    t.after(() => cleanup(root));
    const file = path.join(root, 'r.md');
    fs.writeFileSync(file, 'x');
    const real = fs.openSync;
    fs.openSync = () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    };
    try {
      const r = readReviewsFile(file);
      assert.equal(r.ok, false);
      assert.ok(r.detail.includes('EACCES'), r.detail);
    } finally {
      fs.openSync = real;
    }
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

  test('global flags and help tokens after -- belong to the review argv, not to gsd-tools', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan(), '12-02-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    const r = runGsdTools([
      'review-scope', 'select', '--phase-dir', fx.dir, '--raw', '--',
      '--cwd', '/nonexistent-4863', '--project-dir', '/nonexistent-4863', '--pick', 'scope', '--default', 'x',
      '-h', '--help', '--raw', '--plans', '01',
    ], fx.root);
    assert.ok(r.success, r.error);
    const out = JSON.parse(r.output);
    assert.equal(out.scope, 'plans');
    assert.ok(out.plans[0].id.endsWith('01'), JSON.stringify(out));
  });

  test('--json-errors and --exit-contract are position-independent: still applied when they come after --', (t) => {
    const root = createTempDir('gsd-4863-cli-late-flags-');
    t.after(() => cleanup(root));
    const missing = path.join(root, 'nope');
    const json = runGsdTools(['review-scope', 'select', '--phase-dir', missing, '--', '--json-errors'], root);
    assert.equal(json.success, false);
    assert.equal(JSON.parse(json.error.trim().split('\n').pop()).reason, 'review_scope_unreadable');
    // UNAVAILABLE is a distinct exit code only under the v2 contract; v1 exits 1.
    const v1 = runGsdTools(['review-scope', 'select', '--phase-dir', missing, '--', '--json-errors'], root);
    const v2 = runGsdTools(['review-scope', 'select', '--phase-dir', missing, '--', '--exit-contract=v2'], root);
    assert.equal(v1.exitCode, 1);
    assert.notEqual(v2.exitCode, 1);
  });

  test('a plan whose id the manifest cannot carry exits non-zero with review_scope_unreadable naming the plan', (t) => {
    const fx = makePhase({ '12-01-PLAN.md': plan() });
    t.after(() => cleanup(fx.root));
    try {
      fs.writeFileSync(path.join(fx.dir, '12-0 2-PLAN.md'), plan());
    } catch {
      t.skip('a file name holding a space cannot exist on this platform');
      return;
    }
    const err = selectCliFailure(fx.root, fx.dir, []);
    assert.equal(err.reason, 'review_scope_unreadable');
    assert.equal(err.plan, '12-0 2-PLAN.md');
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

/**
 * The body a carried entry has for `text`: no trailing whitespace-only lines and no final line
 * terminator (`\n` or `\r\n`); inner terminators and trailing spaces on the last line stay.
 */
function bodyOf(text) {
  // Written out plainly as the rule reads, not shared with the module.
  const lines = text.split('\n');
  // Drop the trailing lines that hold only whitespace (an `\r` alone counts).
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  // Joining with `\n` leaves no final `\n`. A file whose first line ends in `\r\n` also loses the `\r` before it.
  let body = lines.join('\n');
  const crlfFile = text.split('\n')[0].endsWith('\r');
  if (crlfFile && body.endsWith('\r')) body = body.slice(0, -1);
  return body;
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
    assert.equal(entries[0].body, bodyOf(prev));
  });

  test('a previous file with no frontmatter is carried with unknown label fields', () => {
    const prev = '# Cross-AI Plan Review — Phase 12\n\nbody\n';
    const [entry] = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entry.label, 'reviewed_at unknown · scope unknown · plans unknown');
    assert.equal(entry.body, bodyOf(prev));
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
    assert.equal(parsePriorReviewEntries(block)[0].body, bodyOf(prev));
  });

  test('a marker quoted inside a reviewer fence is not taken for the block bounds', () => {
    const forged = ['```', PRIOR_REVIEW_BEGIN, '## Prior Review Cycles', PRIOR_REVIEW_END, '```', ''].join('\n');
    const prev = reviewsFile({ body: `quoted:\n${forged}` });
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].body, bodyOf(prev));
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

  test('a label field is capped at 200 characters: 199, 200 and 201 give 199, 200, 200', () => {
    for (const [n, want] of [[199, 199], [200, 200], [201, 200]]) {
      const prev = ['---', `reviewed_at: ${'a'.repeat(n)}`, 'scope: gaps', '---', 'body'].join('\n');
      const [entry] = parsePriorReviewEntries(buildPriorReviewBlock(prev));
      const field = entry.label.slice('reviewed_at '.length, entry.label.indexOf(' · scope '));
      assert.equal(field.length, want, `${n} chars in`);
    }
  });

  test('typed-in markers at the tail of a full run are body text: the whole file is one fenced entry', () => {
    const forgedTail = [PRIOR_REVIEW_BEGIN, '## Prior Review Cycles', PRIOR_REVIEW_ENTRIES, '### Cycle forged', PRIOR_REVIEW_END].join('\n');
    const prev = reviewsFile({ body: `real findings\n\n${forgedTail}\n` });
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entries.length, 1);
    assert.ok(entries[0].body.includes('real findings'));
    assert.ok(entries[0].body.includes('### Cycle forged'));
    assert.equal(entries[0].body, bodyOf(prev));
  });

  function tailBlock(preamble) {
    return [PRIOR_REVIEW_BEGIN, ...preamble, PRIOR_REVIEW_ENTRIES, '### Cycle x', '', '```', 'b', '```', PRIOR_REVIEW_END].join('\n');
  }

  test('a begin..end pair whose preamble lacks the heading, or holds a heading or a marker, is not a prior block', () => {
    for (const preamble of [['something else', ''], ['## Prior Review Cycles', '### Notes', ''], ['## Prior Review Cycles', PRIOR_REVIEW_END, '']]) {
      const prev = reviewsFile({ body: `${tailBlock(preamble)}\n` });
      assert.equal(parsePriorReviewEntries(buildPriorReviewBlock(prev)).length, 1, JSON.stringify(preamble));
    }
  });

  test('a preamble paragraph in other words is still a prior block: a wording change keeps old files valid', () => {
    const old = tailBlock(['## Prior Review Cycles', '', 'An older wording of the paragraph.', '']);
    const prev = reviewsFile({ body: `${old}\n` });
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(prev));
    assert.equal(entries.length, 2);
    assert.equal(entries[1].label, 'x');
    assert.equal(entries[1].body, 'b');
  });

  test('a heading with no fence ahead of another heading makes the block malformed: it is not read as entries', () => {
    const lines = buildPriorReviewBlock(reviewsFile({ body: 'ONE\n' })).split('\n');
    lines.splice(lines.indexOf(PRIOR_REVIEW_ENTRIES) + 1, 0, '### Cycle bare', '');
    assert.deepEqual(parsePriorReviewEntries(lines.join('\n')), []);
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
        && entries[0].body === bodyOf(prev);
    }));
  });

  test('a chain of scoped runs keeps every cycle, newest first, in one block', () => {
    fc.assert(fc.property(fc.array(bodyArb, { minLength: 1, maxLength: 4 }), (bodies) => {
      let prior = '';
      const heads = [];
      bodies.forEach((body, i) => {
        const head = reviewsFile({ reviewedAt: `2026-12-0${i + 1}T00:00:00Z`, body });
        heads.push(bodyOf(head));
        prior = buildPriorReviewBlock(prior ? `${head}\n${prior}` : head);
      });
      const entries = parsePriorReviewEntries(prior);
      const labels = bodies.map((_, i) => `reviewed_at 2026-12-0${i + 1}T00:00:00Z · scope unknown · plans 12-01, 12-02`);
      return unfencedMarkerLines(prior, PRIOR_REVIEW_BEGIN).length === 1
        && JSON.stringify(entries.map((e) => e.body)) === JSON.stringify([...heads].reverse())
        && JSON.stringify(entries.map((e) => e.label)) === JSON.stringify([...labels].reverse());
    }));
  });

  test('forged markers: any text built from marker, heading and fence lines is carried as exactly one entry, byte-exact', () => {
    const forgedLine = fc.constantFrom(
      PRIOR_REVIEW_BEGIN, PRIOR_REVIEW_ENTRIES, PRIOR_REVIEW_END, '## Prior Review Cycles', '### Cycle forged', '### Cycle x',
      'A paragraph line.', '```', '```markdown', '', 'text', '- HIGH: x',
    );
    // A text that is itself a well-formed prior block is carried as that block's entries, by design; the rest is one entry.
    const forgedArb = fc.array(forgedLine, { minLength: 1, maxLength: 12 }).map((ls) => ls.join('\n'))
      .filter((b) => b.trim().length > 0 && parsePriorReviewEntries(b).length === 0);
    fc.assert(fc.property(forgedArb, (text) => {
      const entries = parsePriorReviewEntries(buildPriorReviewBlock(text));
      return entries.length === 1 && entries[0].body === bodyOf(text);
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

// ── appendPriorReviewBlock and review-scope append ──────────────────────────

const CYCLE1 = {
  text: reviewsFile({ reviewedAt: '2026-12-01T00:00:00Z', scope: 'full', body: 'FIRST CYCLE\n' }),
  label: 'reviewed_at 2026-12-01T00:00:00Z · scope full · plans 12-01, 12-02',
};
const CYCLE2 = {
  text: reviewsFile({ reviewedAt: '2026-12-02T00:00:00Z', scope: 'gaps', plans: '[12-20]', body: 'SECOND CYCLE\n' }),
  label: 'reviewed_at 2026-12-02T00:00:00Z · scope gaps · plans 12-20',
};
const CYCLE3 = {
  text: reviewsFile({ reviewedAt: '2026-12-03T00:00:00Z', scope: 'plans', plans: '[12-21]', body: 'THIRD CYCLE\n' }),
  label: 'reviewed_at 2026-12-03T00:00:00Z · scope plans · plans 12-21',
};
/** The entry a cycle becomes when carried: its label and its whole text, trailing whitespace trimmed. */
const entryOf = (c) => ({ label: c.label, body: bodyOf(c.text) });
const FRESH = '# Cross-AI Plan Review — Phase 12\n\nnew findings\n';

function appendRefused(fresh, block) {
  const r = appendPriorReviewBlock(fresh, block);
  assert.equal(r.ok, false, `expected a refusal, got ${JSON.stringify(r).slice(0, 200)}`);
  assert.equal(typeof r.detail, 'string');
  return r.detail;
}

describe('#4863 appendPriorReviewBlock', () => {
  const block1 = buildPriorReviewBlock(CYCLE1.text);

  test('a clean fresh file gets the block after one blank line, and reads back as the carried cycle', () => {
    const r = appendPriorReviewBlock(`${FRESH}\n\n  \n`, block1);
    assert.equal(r.ok, true);
    assert.equal(r.text, `# Cross-AI Plan Review — Phase 12\n\nnew findings\n\n${block1}`);
    assert.deepEqual(parsePriorReviewEntries(r.text), [entryOf(CYCLE1)]);
  });

  test('a marker quoted inside a code block of the fresh file is accepted', () => {
    const fresh = `${FRESH}\n\`\`\`\n${PRIOR_REVIEW_BEGIN}\n${PRIOR_REVIEW_ENTRIES}\n${PRIOR_REVIEW_END}\n\`\`\`\n`;
    const r = appendPriorReviewBlock(fresh, block1);
    assert.equal(r.ok, true);
    assert.deepEqual(parsePriorReviewEntries(r.text), [entryOf(CYCLE1)]);
  });

  for (const [label, marker] of [['begin', PRIOR_REVIEW_BEGIN], ['entries', PRIOR_REVIEW_ENTRIES], ['end', PRIOR_REVIEW_END]]) {
    test(`an unfenced ${label} marker line in the fresh file is refused, naming its line`, () => {
      const detail = appendRefused(`${FRESH}\n${marker}\n`, block1);
      assert.ok(detail.includes('line 5'), detail);
    });
  }

  test('a CRLF fresh file with an unfenced marker line is refused', () => {
    const detail = appendRefused(`# T\r\n\r\n${PRIOR_REVIEW_END}\r\n`, block1);
    assert.ok(detail.includes('line 3'), detail);
  });

  test('a fresh file that ends inside an unclosed code block is refused, naming the line that opened it', () => {
    const detail = appendRefused(`${FRESH}\n\`\`\`js\nconst x = 1;\n`, block1);
    assert.ok(detail.includes('line 5'), detail);
  });

  test('a block that holds no entry is refused', () => {
    appendRefused(FRESH, 'just text\n');
  });

  test('a chain of three cycles: fresh + append, carry, fresh + append, carry gives 2 then 3 flat entries, newest first', () => {
    const afterSecond = appendPriorReviewBlock(CYCLE2.text, buildPriorReviewBlock(CYCLE1.text));
    assert.equal(afterSecond.ok, true);
    assert.deepEqual(parsePriorReviewEntries(afterSecond.text), [entryOf(CYCLE1)]);
    const carried2 = buildPriorReviewBlock(afterSecond.text);
    assert.deepEqual(parsePriorReviewEntries(carried2).map((e) => e.label), [CYCLE2.label, CYCLE1.label]);
    const afterThird = appendPriorReviewBlock(CYCLE3.text, carried2);
    assert.equal(afterThird.ok, true);
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(afterThird.text));
    assert.deepEqual(entries, [entryOf(CYCLE3), entryOf(CYCLE2), entryOf(CYCLE1)]);
  });

  test('property: refused exactly when an independent fence oracle finds an unfenced marker line or an unclosed fence (a carried section has both); otherwise it reads back with exactly the block entries', () => {
    const freshLine = fc.constantFrom(
      PRIOR_REVIEW_BEGIN, PRIOR_REVIEW_ENTRIES, PRIOR_REVIEW_END, '## Prior Review Cycles', '### Cycle x',
      '```', '```markdown', '~~~', '', 'text', `${PRIOR_REVIEW_END}\r`, '    ```',
    );
    const freshArb = fc.array(freshLine, { maxLength: 12 }).map((ls) => ls.join('\n'));
    const wanted = [entryOf(CYCLE1)];
    // Deliberately independent of scanFencedBlocks and of the module: a minimal CommonMark fence reader
    // for this alphabet. A fence opens on 3+ backticks or tildes indented at most 3 spaces, and closes on
    // the same character, at least as long, with nothing after it; a fence never closed runs to the end.
    const oracle = (text) => {
      let open = null;
      const markerLines = [];
      for (const raw of text.split('\n')) {
        const line = raw.replace(/\r$/, '');
        const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (open === null) {
          if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
            open = { ch: m[1][0], len: m[1].length };
            continue;
          }
          if ([PRIOR_REVIEW_BEGIN, PRIOR_REVIEW_ENTRIES, PRIOR_REVIEW_END].includes(line.trim())) markerLines.push(line);
        } else if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') {
          open = null;
        }
      }
      return { unclosedAtEnd: open !== null, markerLines };
    };
    let refusedCount = 0;
    let acceptedCount = 0;
    fc.assert(fc.property(freshArb, (fresh) => {
      const r = appendPriorReviewBlock(fresh, block1);
      const facts = oracle(fresh);
      if (facts.markerLines.length > 0 || facts.unclosedAtEnd) {
        refusedCount++;
        return r.ok === false && typeof r.detail === 'string' && r.detail.length > 0;
      }
      acceptedCount++;
      return r.ok === true && JSON.stringify(parsePriorReviewEntries(r.text)) === JSON.stringify(wanted);
    }));
    assert.ok(refusedCount > 0 && acceptedCount > 0, `both outcomes must be drawn: ${refusedCount} refused, ${acceptedCount} accepted`);
  });

  test('a fresh text that already ends in a well-formed carried section is refused with its own reason text', () => {
    const detail = appendRefused(`${FRESH}\n${buildPriorReviewBlock(CYCLE2.text)}`, block1);
    assert.ok(detail.includes('already ends in a carried prior-review section'), detail);
  });

  test('trailing spaces on the last non-blank line (a hard break) are kept; only trailing blank lines go', () => {
    const r = appendPriorReviewBlock('# T\n\nend of line  \n  \n\n', block1);
    assert.equal(r.ok, true);
    assert.equal(r.text, `# T\n\nend of line  \n\n${block1}`);
  });

  test('a CRLF fresh file gets a CRLF separator and CRLF frame lines; the carried entry body keeps its own bytes', () => {
    const fresh = '# T\r\n\r\nnew findings\r\n';
    const r = appendPriorReviewBlock(fresh, block1);
    assert.equal(r.ok, true);
    // Frame lines (markers, headings, fences, blanks) in CRLF; the lines between the entry's fences untouched,
    // the last of them ended by the frame's own CRLF.
    // Only the heading and the paragraph are taken from the block; every other byte is written out here.
    const [, heading, , paragraph] = block1.split('\n');
    const framed = [
      `${PRIOR_REVIEW_BEGIN}\r\n${heading}\r\n\r\n${paragraph}\r\n\r\n${PRIOR_REVIEW_ENTRIES}\r\n`,
      `### Cycle ${CYCLE1.label}\r\n\r\n\`\`\`markdown\r\n`,
      '---\nphase: 12\nreviewed_at: 2026-12-01T00:00:00Z\nscope: full\nplans_reviewed: [12-01, 12-02]\n---\n\n',
      '# Cross-AI Plan Review \u2014 Phase 12\n\nFIRST CYCLE\r\n',
      `\`\`\`\r\n${PRIOR_REVIEW_END}\r\n`,
    ].join('');
    assert.equal(r.text, `# T\r\n\r\nnew findings\r\n\r\n${framed}`);
    assert.deepEqual(parsePriorReviewEntries(r.text), [entryOf(CYCLE1)]);
    // The next scoped run carries that CRLF file forward: the older entry keeps the bytes it had, flat.
    const next = appendPriorReviewBlock(CYCLE2.text, buildPriorReviewBlock(r.text));
    assert.equal(next.ok, true);
    assert.deepEqual(parsePriorReviewEntries(next.text), [
      { label: 'reviewed_at unknown · scope unknown · plans unknown', body: '# T\r\n\r\nnew findings' },
      entryOf(CYCLE1),
    ]);
  });

  for (const [label, fresh] of [['an LF', '# T\n\nnew findings\n'], ['a CRLF', '# T\r\n\r\nnew findings\r\n']]) {
    test(`a block that is itself CRLF (frame lines and body) appends into ${label} fresh file and reads back as the block's entries`, () => {
      const crlfBlock = block1.replace(/\n/g, '\r\n');
      const want = parsePriorReviewEntries(crlfBlock);
      assert.equal(want.length, 1);
      // The body of the CRLF block: every line ends in \r except the last, whose \r belongs to the frame.
      assert.equal(want[0].body, bodyOf(CYCLE1.text.replace(/\n/g, '\r\n')));
      const r = appendPriorReviewBlock(fresh, crlfBlock);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(parsePriorReviewEntries(r.text), want);
    });
  }

  test('property: over 2-4 cycles of carry then append (the block LF or hand-made CRLF, the fresh file LF or CRLF), no append is refused and every older entry body is its source body by the literal rule', () => {
    const bodyLine = fc.constantFrom(
      'plain text', '', '  ', 'x  ', '\r', 'text\r', 'a ``` b', '````', '```', '```js', '~~~', '### Cycle x',
      `> ${PRIOR_REVIEW_BEGIN}`, `> ${PRIOR_REVIEW_END}`, '    ```', 'tail \r',
    );
    const cycleArb = fc.record({ lines: fc.array(bodyLine, { maxLength: 8 }), crlf: fc.boolean(), crlfBlock: fc.boolean() });
    // Close a code block the lines leave open, so every generated file is one `checkFreshReviews` accepts. A minimal
    // reader for this alphabet: a fence opens on 3+ backticks or tildes (a backtick fence takes no backtick in its
    // info string) and closes on the same character, at least as long, with nothing after it.
    const balanced = (lines) => {
      let open = null;
      for (const raw of lines) {
        const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw.replace(/\r$/, ''));
        if (open === null) {
          if (m && !(m[1][0] === '`' && m[2].includes('`'))) open = { ch: m[1][0], len: m[1].length };
        } else if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') {
          open = null;
        }
      }
      return open === null ? lines : [...lines, open.ch.repeat(open.len)];
    };
    // The source text of a cycle: a heading, then its lines, each ended by that cycle's own line ending.
    const sourceOf = (c) => ['# Cross-AI Plan Review — Phase 12', '', ...balanced(c.lines), ''].join(c.crlf ? '\r\n' : '\n');
    const toCrlf = (text) => text.replace(/\n/g, '\r\n');
    for (const seed of [4863, 20261215]) {
      fc.assert(fc.property(fc.array(cycleArb, { minLength: 2, maxLength: 4 }), (cycles) => {
        const sources = cycles.map(sourceOf);
        let text = sources[0];
        // Newest first: what each older entry's body must be. A CRLF block turns every line ending in every entry into \r\n.
        let wanted = [];
        for (let k = 1; k < sources.length; k++) {
          const block = buildPriorReviewBlock(text);
          const r = appendPriorReviewBlock(sources[k], cycles[k].crlfBlock ? toCrlf(block) : block);
          if (!r.ok) return false;
          text = r.text;
          wanted = [bodyOf(sources[k - 1]), ...wanted];
          if (cycles[k].crlfBlock) wanted = wanted.map(toCrlf);
        }
        if (JSON.stringify(parsePriorReviewEntries(text).map((e) => e.body)) !== JSON.stringify(wanted)) return false;
        const carried = parsePriorReviewEntries(buildPriorReviewBlock(text)).map((e) => e.body);
        return JSON.stringify(carried) === JSON.stringify([bodyOf(sources[sources.length - 1]), ...wanted]);
      }), { seed, numRuns: 200 });
    }
  });

  for (const [label, tail] of [['no final newline', ''], ['a lone carriage return as its last byte', '\r']]) {
    for (const [fileLabel, fresh, eol] of [['an LF', '# T\n\nnew findings\n', '\n'], ['a CRLF', '# T\r\n\r\nnew findings\r\n', '\r\n']]) {
      test(`a hand-made block with ${label} appended to ${fileLabel} fresh file ends in that file's line terminator and reads back exactly`, () => {
        const handMade = block1.replace(/\n$/, '') + tail;
        assert.ok(!handMade.endsWith('\n'), 'precondition: no final newline');
        const r = appendPriorReviewBlock(fresh, handMade);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.ok(r.text.endsWith(`${PRIOR_REVIEW_END}${eol}`), JSON.stringify(r.text.slice(-40)));
        assert.deepEqual(parsePriorReviewEntries(r.text), parsePriorReviewEntries(handMade));
      });
    }
  }

  for (const [label, tail] of [['a blank line', '\n'], ['two blank lines', '\n\n'], ['a lone carriage return line', '\n\r'], ['a whitespace-only line', '\n  \n']]) {
    for (const [fileLabel, fresh, eol] of [['an LF', '# T\n\nnew findings\n', '\n'], ['a CRLF', '# T\r\n\r\nnew findings\r\n', '\r\n']]) {
      test(`a block file ending in ${label} after its end marker leaves ${fileLabel} REVIEWS.md ending at the marker's terminator, no blank line`, () => {
        const withTail = block1 + tail;
        const r = appendPriorReviewBlock(fresh, withTail);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.ok(r.text.endsWith(`${PRIOR_REVIEW_END}${eol}`), JSON.stringify(r.text.slice(-40)));
        assert.deepEqual(parsePriorReviewEntries(r.text), parsePriorReviewEntries(block1));
      });
    }
  }

  test('carry keeps the bytes append kept: a hard break on the last line survives append, carry, append, carry', () => {
    const hard = '# T\n\nnote with a hard break  \n';
    const a2 = appendPriorReviewBlock(CYCLE2.text, buildPriorReviewBlock(hard));
    assert.equal(a2.ok, true);
    const a3 = appendPriorReviewBlock(CYCLE3.text, buildPriorReviewBlock(a2.text));
    assert.equal(a3.ok, true);
    const entries = parsePriorReviewEntries(buildPriorReviewBlock(a3.text));
    assert.deepEqual(entries, [
      entryOf(CYCLE3), entryOf(CYCLE2),
      { label: 'reviewed_at unknown · scope unknown · plans unknown', body: '# T\n\nnote with a hard break  ' },
    ]);
  });

  test('a CRLF entry carried twice is byte-identical across cycles: no carriage return gained or lost', () => {
    const crlf = (c) => c.text.replace(/\n/g, '\r\n');
    const a2 = appendPriorReviewBlock(crlf(CYCLE2), buildPriorReviewBlock(crlf(CYCLE1)));
    assert.equal(a2.ok, true);
    const [first, ...rest] = parsePriorReviewEntries(a2.text);
    assert.deepEqual(first, { label: CYCLE1.label, body: bodyOf(crlf(CYCLE1)) });
    assert.deepEqual(rest, []);
    const a3 = appendPriorReviewBlock(crlf(CYCLE3), buildPriorReviewBlock(a2.text));
    assert.equal(a3.ok, true);
    const a4 = appendPriorReviewBlock(crlf(CYCLE3), buildPriorReviewBlock(a3.text));
    assert.equal(a4.ok, true);
    assert.deepEqual(parsePriorReviewEntries(a3.text).map((e) => e.label), [CYCLE2.label, CYCLE1.label]);
    assert.deepEqual(parsePriorReviewEntries(a3.text)[1], first);
    assert.deepEqual(parsePriorReviewEntries(a4.text).map((e) => e.label), [CYCLE3.label, CYCLE2.label, CYCLE1.label]);
    assert.deepEqual(parsePriorReviewEntries(a4.text)[2], first);
  });

  test('an entry body excludes its final line terminator: a\\r\\nb\\r\\n, a\\r\\nb and a\\nb\\n carry as the same inner text', () => {
    for (const [text, want] of [['a\r\nb\r\n', 'a\r\nb'], ['a\r\nb', 'a\r\nb'], ['a\r\nb\r\n\r\n  \r\n', 'a\r\nb'], ['a\nb\n', 'a\nb'], ['a\nb', 'a\nb'], ['a\r\nb  \r\n', 'a\r\nb  ']]) {
      assert.equal(parsePriorReviewEntries(buildPriorReviewBlock(text))[0].body, want, JSON.stringify(text));
    }
  });

  test('a body read from a CRLF file drops the carriage return the closing fence line shares with it', () => {
    const lines = buildPriorReviewBlock('x\r\ny\r\n').split('\n');
    const crlfFile = lines.map((l, i) => (i === lines.length - 1 ? l : `${l.replace(/\r$/, '')}\r\n`)).join('');
    assert.deepEqual(parsePriorReviewEntries(crlfFile).map((e) => e.body), ['x\r\ny']);
  });
});

describe('#4863 review-scope append (CLI)', () => {
  function appendCli(root, reviewsPath, blockPath, extra = []) {
    return runGsdTools(['review-scope', 'append', ...extra, '--reviews-file', reviewsPath, '--block-file', blockPath], root);
  }

  function setup(t, { reviews = FRESH, block = buildPriorReviewBlock(CYCLE1.text) } = {}) {
    const root = createTempDir('gsd-4863-append-');
    t.after(() => cleanup(root));
    const reviewsPath = path.join(root, '12-REVIEWS.md');
    const blockPath = path.join(root, '.prior-review-block.md');
    if (reviews !== null) fs.writeFileSync(reviewsPath, reviews);
    fs.writeFileSync(blockPath, block);
    return { root, reviewsPath, blockPath };
  }

  function reason(r) {
    assert.equal(r.success, false, `expected a refusal, got: ${r.output}`);
    assert.notEqual(r.exitCode, 0);
    return JSON.parse(r.error.trim().split('\n').pop()).reason;
  }

  test('appends the block and prints the entry count; the file holds the fresh text, a blank line and the block', (t) => {
    const fx = setup(t);
    const r = appendCli(fx.root, fx.reviewsPath, fx.blockPath);
    assert.ok(r.success, r.error);
    assert.deepEqual(JSON.parse(r.output), { appended: true, entries: 1 });
    const written = fs.readFileSync(fx.reviewsPath, 'utf8');
    assert.equal(written, `${FRESH.replace(/\s+$/, '')}\n\n${buildPriorReviewBlock(CYCLE1.text)}`);
    assert.deepEqual(parsePriorReviewEntries(written), [entryOf(CYCLE1)]);
  });

  test('an unfenced marker in REVIEWS.md exits non-zero with review_scope_append_refused and leaves the file unchanged', (t) => {
    const reviews = `${FRESH}\n${PRIOR_REVIEW_BEGIN}\n`;
    const fx = setup(t, { reviews });
    assert.equal(reason(appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors'])), 'review_scope_append_refused');
    assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), reviews);
  });

  test('a missing REVIEWS.md is a refusal, not an empty file', (t) => {
    const fx = setup(t, { reviews: null });
    assert.equal(reason(appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors'])), 'review_scope_append_refused');
    assert.equal(fs.existsSync(fx.reviewsPath), false);
  });

  test('an empty block prints appended:false and changes nothing', (t) => {
    const fx = setup(t, { block: '\n' });
    const r = appendCli(fx.root, fx.reviewsPath, fx.blockPath);
    assert.ok(r.success, r.error);
    assert.deepEqual(JSON.parse(r.output), { appended: false });
    assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), FRESH);
  });

  for (const [label, reviews] of [
    ['an unfenced marker line', `${FRESH}\n${PRIOR_REVIEW_END}\n`],
    ['an unclosed code block', `${FRESH}\n\`\`\`js\nconst x = 1;\n`],
  ]) {
    test(`an empty block still checks REVIEWS.md: ${label} is refused and the file is unchanged`, (t) => {
      const fx = setup(t, { reviews, block: '' });
      assert.equal(reason(appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors'])), 'review_scope_append_refused');
      assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), reviews);
    });
  }

  test('a missing block file is refused, not read as empty, and REVIEWS.md is unchanged', (t) => {
    const fx = setup(t);
    fs.unlinkSync(fx.blockPath);
    assert.equal(reason(appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors'])), 'review_scope_append_refused');
    assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), FRESH);
  });

  test('a REVIEWS.md that already ends in a carried section is refused with its own reason text and left unchanged', (t) => {
    const already = `${FRESH}\n${buildPriorReviewBlock(CYCLE2.text)}`;
    const fx = setup(t, { reviews: already });
    const r = appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors']);
    assert.equal(reason(r), 'review_scope_append_refused');
    assert.ok(r.error.includes('already ends in a carried prior-review section'), r.error);
    assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), already);
  });

  test('a failed write is review_scope_write_failed, not unreadable, and REVIEWS.md is unchanged', (t) => {
    const fx = setup(t);
    const projection = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    const real = projection.platformWriteSync;
    projection.platformWriteSync = () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    };
    let r;
    try {
      r = appendPriorReviewBlockToFile(fx.reviewsPath, fx.blockPath);
    } finally {
      projection.platformWriteSync = real;
    }
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'write_failed');
    assert.ok(r.detail.includes('ENOSPC'), r.detail);
    assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), FRESH);
  });

  test('a failed write is review_scope_write_failed through the CLI, and REVIEWS.md is unchanged', (t) => {
    if (process.env.GSD_TEST_CLI_MODE === 'process') {
      // The atomic writer's temp name is random, so only a patch of the writer can fail it; a spawned CLI cannot be patched.
      t.skip('the write is patched in this process');
      return;
    }
    const fx = setup(t);
    const projection = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    const real = projection.platformWriteSync;
    projection.platformWriteSync = () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    };
    let r;
    try {
      r = appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors']);
    } finally {
      projection.platformWriteSync = real;
    }
    assert.equal(reason(r), 'review_scope_write_failed');
    assert.equal(fs.readFileSync(fx.reviewsPath, 'utf8'), FRESH);
  });

  // Carry the previous file (as the review workflow does), append it to the fresh file through the CLI, return the file text.
  function carryAppend(t, previous, fresh) {
    const fx = setup(t, { reviews: fresh, block: buildPriorReviewBlock(previous) });
    const r = appendCli(fx.root, fx.reviewsPath, fx.blockPath);
    assert.ok(r.success, r.error);
    return fs.readFileSync(fx.reviewsPath, 'utf8');
  }

  test('a CRLF previous file with no final newline carries its body bytes exactly into a CRLF fresh file, and again on the next carry', (t) => {
    const previous = CYCLE1.text.replace(/\n/g, '\r\n').replace(/\r\n$/, '');
    assert.ok(!previous.endsWith('\n'), 'precondition: no final newline');
    const first = carryAppend(t, previous, '# Fresh 2\r\n\r\ntwo\r\n');
    assert.deepEqual(parsePriorReviewEntries(first).map((e) => e.body), [previous]);
    const second = carryAppend(t, first, '# Fresh 3\r\n\r\nthree\r\n');
    const entries = parsePriorReviewEntries(second);
    assert.equal(entries.length, 2);
    assert.equal(entries[1].body, previous);
    // The fresh file of cycle 2 is carried without its section and without its final line terminator.
    assert.equal(entries[0].body, '# Fresh 2\r\n\r\ntwo');
  });

  test('an LF previous file carries its LF body bytes exactly into a CRLF fresh file, and again on the next carry', (t) => {
    const previous = CYCLE1.text;
    const first = carryAppend(t, previous, '# Fresh 2\r\n\r\ntwo\r\n');
    assert.deepEqual(parsePriorReviewEntries(first).map((e) => e.body), [bodyOf(previous)]);
    assert.ok(!parsePriorReviewEntries(first)[0].body.includes('\r'), 'the LF body gained no carriage return');
    const second = carryAppend(t, first, '# Fresh 3\r\n\r\nthree\r\n');
    const entries = parsePriorReviewEntries(second);
    assert.equal(entries.length, 2);
    assert.equal(entries[1].body, bodyOf(previous));
  });

  test('an LF previous file whose last body line ends in a lone carriage return keeps that body byte for byte through a CRLF fresh file and further carries', (t) => {
    const previous = CYCLE1.text.replace(/\n$/, '\r\n');
    assert.ok(previous.endsWith('\r\n') && !previous.startsWith('---\r'), 'precondition: an LF file ending in a lone \\r before its last newline');
    const want = bodyOf(previous);
    assert.ok(want.endsWith('\r'), 'precondition: the body ends in the lone carriage return');
    const first = carryAppend(t, previous, '# Fresh 2\r\n\r\ntwo\r\n');
    assert.deepEqual(parsePriorReviewEntries(first).map((e) => e.body), [want]);
    const second = carryAppend(t, first, '# Fresh 3\r\n\r\nthree\r\n');
    const third = carryAppend(t, second, '# Fresh 4\nfour\n');
    for (const text of [second, third]) {
      const entries = parsePriorReviewEntries(text);
      assert.equal(entries[entries.length - 1].body, want);
    }
    assert.equal(parsePriorReviewEntries(third).length, 3);
  });

  test('a REVIEWS.md that is a directory stays review_scope_unreadable', (t) => {
    const fx = setup(t, { reviews: null });
    fs.mkdirSync(fx.reviewsPath);
    assert.equal(reason(appendCli(fx.root, fx.reviewsPath, fx.blockPath, ['--json-errors'])), 'review_scope_unreadable');
  });

  test('both flags are required', (t) => {
    const fx = setup(t);
    const r = runGsdTools(['review-scope', 'append', '--json-errors', '--reviews-file', fx.reviewsPath], fx.root);
    assert.equal(reason(r), 'usage');
  });
});

describe('#4863 readPlanBounded options', () => {
  test('noFollow refuses a symlink that the default read follows; expect refuses another file', (t) => {
    const root = createTempDir('gsd-4863-rpb-');
    t.after(() => cleanup(root));
    const real = path.join(root, 'real.md');
    const other = path.join(root, 'other.md');
    const link = path.join(root, 'link.md');
    fs.writeFileSync(real, 'abc');
    fs.writeFileSync(other, 'xyz');
    const st = fs.statSync(real);
    assert.equal(readPlanBounded(real, 64), 'abc');
    assert.equal(readPlanBounded(real, 64, { noFollow: true, expect: { dev: st.dev, ino: st.ino } }), 'abc');
    assert.equal(readPlanBounded(other, 64, { noFollow: true, expect: { dev: st.dev, ino: st.ino } }), null);
    try {
      fs.symlinkSync(real, link);
    } catch {
      t.skip('symlinks cannot be created on this platform');
      return;
    }
    assert.equal(readPlanBounded(link, 64), 'abc');
    if (fs.constants.O_NOFOLLOW === undefined) {
      // win32 has no O_NOFOLLOW: the open follows the link, and production safety there rests on the lstat check before it.
      assert.equal(readPlanBounded(link, 64, { noFollow: true }), 'abc');
    } else {
      assert.throws(() => readPlanBounded(link, 64, { noFollow: true }), { code: 'ELOOP' });
    }
  });
});
