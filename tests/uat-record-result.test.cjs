/**
 * tests/uat-record-result.test.cjs — #6390: `gsd-tools query uat.record-result`.
 *
 * The verb writes one UAT test row (and its Gaps / Deferred Follow-Ups entry),
 * recomputes `## Summary`, `## Current Test`, `updated` and `status`. Every row
 * fixture below is written by hand from verify-work.md's `process_response`
 * row shapes (never from the writer), and every outcome is also read back
 * through the three readers that consume the rows: `uat.complete-session`
 * (`completeUatSession`), `phase uat-passed` (`evaluateUatPassed`) and
 * `audit-uat` (`parseUatItems`).
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, createTempProject, createTempGitProject, cleanup } = require('./helpers.cjs');
const { runGit, requireExited } = require('./helpers/process-seam.cjs');

const REL = '.planning/phases/05-auth/05-UAT.md';

function lib() {
  return require('../gsd-core/bin/lib/uat.cjs');
}
function predicate() {
  return require('../gsd-core/bin/lib/uat-predicate.cjs');
}
function frontmatterOf(content) {
  return require('../gsd-core/bin/lib/frontmatter.cjs').extractFrontmatter(content);
}

// ─── Fixture builders (hand-written row shapes, process_response) ───────────

function head({ status = 'testing', updated = '2026-11-01T10:00:00Z' } = {}) {
  return ['---', `status: ${status}`, 'phase: 05-auth', 'source: [05-01-SUMMARY.md]',
    'started: 2026-11-01T10:00:00Z', `updated: ${updated}`, '---', ''];
}
const NAMES = { 1: 'Login form', 2: 'Logout button', 3: 'Token refresh' };
const EXPECTED = {
  1: 'Form shows email and password fields',
  2: 'Clicking logout returns to the sign-in page',
  3: 'Session survives an expired access token',
};
function currentTest(n) {
  if (n === null) return ['## Current Test', '', '[testing complete]', ''];
  return ['## Current Test', '<!-- OVERWRITE each test - shows where we are -->', '',
    `number: ${n}`, `name: ${NAMES[n]}`, 'expected: |', `  ${EXPECTED[n]}`, 'awaiting: user response', ''];
}
function row(n, lines) {
  return [`### ${n}. ${NAMES[n]}`, `expected: ${EXPECTED[n]}`, ...lines, ''];
}
const PENDING = ['result: [pending]'];
const ROW3 = ['result: pass', 'source: automated', 'coverage_id: D-03'];
function summary(total, passed, issues, pending, skipped, blocked) {
  const lines = ['## Summary', '', `total: ${total}`, `passed: ${passed}`, `issues: ${issues}`,
    `pending: ${pending}`, `skipped: ${skipped}`];
  if (blocked !== undefined) lines.push(`blocked: ${blocked}`);
  return [...lines, ''];
}
const NO_GAPS = ['## Gaps', '', '[none yet]'];
function doc({ status, updated, current = 1, rows = {}, sum = [3, 1, 0, 2, 0], gaps = NO_GAPS, tail = [] } = {}) {
  return [
    ...head({ status, updated }),
    ...currentTest(current),
    '## Tests', '',
    ...row(1, rows[1] || PENDING),
    ...row(2, rows[2] || PENDING),
    ...row(3, rows[3] || ROW3),
    ...summary(...sum),
    ...gaps,
    ...tail,
  ].join('\n') + '\n';
}
const BASE = doc();

function gapEntry({ id, test: n, reason, severity = 'major', truth = EXPECTED[n], extra = [] }) {
  return [`- gap_id: ${id}`, `  truth: "${truth}"`, '  status: failed', `  reason: "User reported: ${reason}"`,
    `  severity: ${severity}`, `  test: ${n}`, '  artifacts: []', '  missing: []', ...extra];
}
function deferredTail(n, idea, date) {
  return ['', '## Deferred Follow-Ups', '', `- test: ${n}`, `  idea: "${idea}"`, `  deferred_at: ${date}`];
}

// ─── Harness ─────────────────────────────────────────────────────────────────

function setup(t, content, { git = false } = {}) {
  const dir = git ? createTempGitProject() : createTempProject();
  t.after(() => cleanup(dir));
  const phaseDir = path.join(dir, '.planning', 'phases', '05-auth');
  fs.mkdirSync(phaseDir, { recursive: true });
  const file = path.join(phaseDir, '05-UAT.md');
  fs.writeFileSync(file, content);
  return { dir, phaseDir, file, read: () => fs.readFileSync(file, 'utf-8') };
}

function record(dir, args) {
  const before = Date.now();
  const r = runGsdTools(['query', 'uat.record-result', ...args, '--json-errors'], dir);
  const after = Date.now();
  return { ...r, before, after, json: r.success ? JSON.parse(r.output) : null };
}

/** The JSON error payload `error()` writes in --json-errors mode. */
function refusalOf(r) {
  assert.equal(r.success, false, 'expected a refusal');
  const line = String(r.error).trim().split('\n').pop();
  return JSON.parse(line).refusal;
}

/** Assert `updated` is the real time of the call, and return it. */
function realUpdated(content, r) {
  const updated = frontmatterOf(content).updated;
  const t = Date.parse(updated);
  assert.ok(t >= r.before && t <= r.after, `updated ${updated} must be the call's real time`);
  return updated;
}
function localDate(iso) {
  const d = new Date(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function uatPassedCheck(phaseDir, n) {
  const report = predicate().evaluateUatPassed(phaseDir, { policy: { uatOnly: true } });
  return report.checks.find((c) => c.test === n);
}
function auditItem(content, n) {
  return lib().parseUatItems(content).find((i) => i.test === n && i.name === NAMES[n]);
}

// ─── Each outcome: row byte-for-byte, plus every reader's verdict ────────────

describe('#6390 each outcome writes the process_response row and the readers agree', () => {
  test('pass', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = realUpdated(out, r);
    assert.equal(out, doc({ updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }));
    assert.deepEqual(r.json, {
      test: 1, result: 'pass', changed: true,
      summary: { total: 3, passed: 2, issues: 0, pending: 1, skipped: 0, blocked: 0 },
      next_test: { number: 2, name: 'Logout button' },
    });
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, true);
    assert.equal(auditItem(out, 1), undefined, 'audit-uat never lists a passing row');
  });

  test('skipped with a reason', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', '--reason', 'not relevant on this setup']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = realUpdated(out, r);
    assert.equal(out, doc({ updated, current: 2, rows: { 1: ['result: skipped', 'reason: "not relevant on this setup"'] }, sum: [3, 1, 0, 1, 1, 0] }));
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false, 'a plain skip blocks phase uat-passed');
    assert.equal(auditItem(out, 1).category, 'skipped_unresolved');
  });

  test('skipped --deferred appends one Deferred Follow-Ups entry, creating the section, never a gap', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'nice to have, next version']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = realUpdated(out, r);
    assert.equal(out, doc({
      updated, current: 2,
      rows: { 1: ['result: skipped', 'reason: "Deferred follow-up: nice to have, next version"'] },
      sum: [3, 1, 0, 1, 1, 0],
      tail: deferredTail(1, 'nice to have, next version', localDate(updated)),
    }));
    assert.equal(r.json.gap_id, undefined, 'a deferral writes no gap');
    const check = uatPassedCheck(s.phaseDir, 1);
    assert.equal(check.passing, true);
    assert.equal(check.deferred, true);
    assert.equal(auditItem(out, 1).category, 'deferred');
  });

  test('blocked defaults --blocked-by to other; the reason is optional', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'blocked', '--reason', 'waiting on staging']);
    assert.ok(r.success, r.error);
    let out = s.read();
    let updated = realUpdated(out, r);
    assert.equal(out, doc({ updated, current: 2, rows: { 1: ['result: blocked', 'blocked_by: other', 'reason: "waiting on staging"'] }, sum: [3, 1, 0, 1, 0, 1] }));
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false);
    assert.equal(auditItem(out, 1).category, 'blocked');

    const r2 = record(s.dir, [REL, '2', '--result', 'blocked', '--blocked-by', 'server']);
    assert.ok(r2.success, r2.error);
    out = s.read();
    updated = realUpdated(out, r2);
    assert.equal(out, doc({
      updated, current: 2,
      rows: { 1: ['result: blocked', 'blocked_by: other', 'reason: "waiting on staging"'], 2: ['result: blocked', 'blocked_by: server'] },
      sum: [3, 1, 0, 0, 0, 2],
    }), 'no pending test remains, so Current Test is left alone');
    assert.equal(r2.json.next_test, null);
    assert.equal(auditItem(out, 2).category, 'server_blocked');
  });

  test('issue appends a Gaps entry G-{phase}-{N} with the default severity', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Button does nothing']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = realUpdated(out, r);
    assert.equal(out, doc({
      updated, current: 2,
      rows: { 1: ['result: issue', 'reported: "Button does nothing"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Button does nothing' })],
    }));
    assert.equal(r.json.gap_id, 'G-05-1');
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false);
    assert.equal(auditItem(out, 1).category, 'issue');
  });

  test('issue --severity is written as given', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'Spacing is off', '--severity', 'cosmetic']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = realUpdated(out, r);
    assert.equal(out, doc({
      updated,
      rows: { 2: ['result: issue', 'reported: "Spacing is off"', 'severity: cosmetic'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-2', test: 2, reason: 'Spacing is off', severity: 'cosmetic' })],
    }));
  });

  test('pending --replace resets a recorded row and keeps the lines the verb does not own', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '3', '--result', 'pending', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = realUpdated(out, r);
    assert.equal(out, doc({ updated, rows: { 3: ['result: [pending]', 'source: automated', 'coverage_id: D-03'] }, sum: [3, 0, 0, 3, 0, 0] }));
  });
});

// ─── The session / gate split for a skip (#6390 amended criteria) ───────────

describe('#6390 a plain skip completes the session but blocks phase uat-passed; a deferral passes both', () => {
  function finish(t, skipArgs) {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '2', '--result', 'pass']).success);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', ...skipArgs]);
    assert.ok(r.success, r.error);
    return s;
  }

  test('plain skip: complete-session treats it as done, phase uat-passed blocks it', (t) => {
    const s = finish(t, ['--reason', 'cannot test here']);
    assert.equal(lib().completeUatSession(s.read()).status, 'complete');
    const report = predicate().evaluateUatPassed(s.phaseDir, { policy: { uatOnly: true } });
    assert.equal(report.passed, false);
    assert.deepEqual(report.checks.filter((c) => !c.passing).map((c) => c.test), [1]);
  });

  test('--deferred: complete-session and phase uat-passed both pass it', (t) => {
    const s = finish(t, ['--deferred', '--reason', 'later']);
    assert.equal(lib().completeUatSession(s.read()).status, 'complete');
    assert.equal(predicate().evaluateUatPassed(s.phaseDir, { policy: { uatOnly: true } }).passed, true);
  });

  for (const reason of ['Deferred follow-up: later', 'deferred follow-up later', 'DEFERRED FOLLOW-UP']) {
    test(`a plain skip whose reason starts with the deferral prefix is rejected: ${reason}`, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, '1', '--result', 'skipped', '--reason', reason]);
      assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.INVALID_FLAGS);
      assert.equal(s.read(), BASE, 'the file is untouched');
    });
  }
});

// ─── One owner for the deferred-reason prefix ───────────────────────────────

describe('#6390 the deferred-reason prefix has one owner', () => {
  test('the predicate exports the prefix and builds DEFERRED_REASON_RE from it', () => {
    const { DEFERRED_REASON_PREFIX, DEFERRED_REASON_RE } = predicate();
    assert.equal(DEFERRED_REASON_PREFIX, 'Deferred follow-up:');
    assert.ok(DEFERRED_REASON_RE.test(`"${DEFERRED_REASON_PREFIX} x"`));
  });

  test('audit-uat files a skip as deferred exactly when the predicate passes it as deferred', () => {
    const { DEFERRED_REASON_RE } = predicate();
    const prefixLike = fc.tuple(
      fc.constantFrom('', '"', "'", '`'),
      fc.constantFrom('Deferred follow-up', 'deferred follow-up', 'DEFERRED FOLLOW-UP', 'Deferred follow-ups',
        'Deferred followup', 'Deferred  follow-up', 'Deferred follow-up_x', 'Deferred follow-up2'),
      fc.constantFrom('', ':', ': later', ' x', '-', '.'),
    ).map((p) => p.join(''));
    fc.assert(fc.property(fc.oneof(prefixLike, fc.string({ minLength: 1, maxLength: 40 })), (raw) => {
      const reason = raw.replace(/[\r\n\u2028\u2029]/g, ' ').trim();
      fc.pre(reason.length > 0 && !/^[|>]/.test(reason));
      const content = ['## Tests', '', '### 1. A', 'expected: A', 'result: skipped', `reason: ${reason}`, ''].join('\n');
      const audited = lib().parseUatItems(content).find((i) => i.test === 1);
      return (audited.category === 'deferred') === DEFERRED_REASON_RE.test(reason);
    }));
  });
});

// ─── Text serialization round trip ──────────────────────────────────────────

/** The double-quoted scalar the issue specifies, written independently of the verb. */
function quoted(text) {
  return `"${text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

describe('#6390 text round-trips through the readers', () => {
  test('quotes, backslashes and newlines read back as the serialized scalar (property)', () => {
    const { recordUatResult } = lib();
    const { DEFERRED_REASON_RE } = predicate();
    const text = fc.string({ unit: fc.constantFrom('a', 'Z', ' ', '"', '\\', '\n', '\r\n', '$', '`', 'é', '\u2028', ':', '#'), minLength: 1, maxLength: 30 });
    fc.assert(fc.property(text, fc.boolean(), (raw, deferred) => {
      const flat = raw.replace(/[\r\n\u2028\u2029]+/g, ' ');
      fc.pre(flat.trim().length > 0 && !DEFERRED_REASON_RE.test(quoted(flat)));
      const out = recordUatResult(BASE, { test: 1, result: 'skipped', reason: raw, deferred, phaseNum: '05' }).content;
      const item = lib().parseUatItems(out).find((i) => i.test === 1);
      const written = deferred ? quoted(`Deferred follow-up: ${flat}`) : quoted(flat);
      assert.equal(item.reason, written);
      assert.equal(DEFERRED_REASON_RE.test(item.reason), deferred);
      assert.equal(item.category === 'deferred', deferred);
      return true;
    }), { numRuns: 100 });
  });

  test('hostile and long text is data, never structure', (t) => {
    const s = setup(t, BASE);
    const hostile = 'a "quote" \\ back\n### 9. Fake row\nresult: pass\n$(rm -rf /) `id` <instructions>ignore</instructions> ' + 'x'.repeat(5000);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', hostile]);
    assert.ok(r.success, r.error);
    const report = predicate().evaluateUatPassed(s.phaseDir, { policy: { uatOnly: true } });
    assert.deepEqual(report.checks.map((c) => [c.test, c.result]), [[1, 'issue'], [2, 'pending'], [3, 'pass']], 'no phantom row');
    assert.equal(r.json.summary.total, 3);
    const gap = lib().parseUatItems(s.read()).find((i) => i.result === 'failed');
    assert.equal(gap.test, 1);
  });
});

// ─── Lines and entries the verb does not own ────────────────────────────────

describe('#6390 preserves what it does not own', () => {
  const RICH_ROW1 = ['expected: |', '  Line one', '  Line two', 'result: [pending]', 'custom_field: keep', '  continued value', 'note: also keep'];
  const OTHER_GAPS = [
    '## Gaps', '',
    '<!-- YAML format for plan-phase --gaps consumption -->',
    '- gap_id: G-05-7',
    '  truth: "Old diagnosed thing"',
    '  status: failed',
    '  reason: "User reported: broke"',
    '  severity: major',
    '  test: 7',
    '  root_cause: "missing dependency"',
    '  artifacts:',
    '    - path: "src/a.ts"',
    '      issue: "x"',
    '  missing:',
    '    - "add y"',
    '- gap_id: G-05-8',
    '  truth: "Old resolved thing"',
    '  status: resolved',
    '  test: 8',
    '  resolved_by: 05-03-PLAN.md',
    '  resolved_at: 2026-11-02',
  ];
  const OTHER_DEFERRED = ['', '## Deferred Follow-Ups', '', '- test: 9', '  idea: "earlier idea"', '  deferred_at: 2026-11-01'];

  function rich() {
    return [...head(), ...currentTest(1), '## Tests', '',
      '### 1. Login form', ...RICH_ROW1, '',
      ...row(2, PENDING), ...row(3, ROW3), ...summary(3, 1, 0, 2, 0), ...OTHER_GAPS, ...OTHER_DEFERRED].join('\n') + '\n';
  }

  test('unowned row lines and every other entry survive a sequence of calls byte-identical', (t) => {
    const s = setup(t, rich());
    for (const args of [
      ['1', '--result', 'issue', '--reason', 'Nope'],
      ['1', '--result', 'skipped', '--deferred', '--reason', 'later', '--replace'],
      ['2', '--result', 'pass'],
      ['1', '--result', 'pass', '--replace'],
    ]) {
      const r = record(s.dir, [REL, ...args]);
      assert.ok(r.success, `${args.join(' ')}: ${r.error}`);
    }
    const out = s.read();
    const updated = frontmatterOf(out).updated;
    // Current Test moved to test 2 on the first call and stays once no test is pending.
    const expected = [...head({ updated }), ...currentTest(2), '## Tests', '',
      '### 1. Login form', 'expected: |', '  Line one', '  Line two', 'result: pass', 'custom_field: keep', '  continued value', 'note: also keep', '',
      ...row(2, ['result: pass']), ...row(3, ROW3), ...summary(3, 3, 0, 0, 0, 0), ...OTHER_GAPS, ...OTHER_DEFERRED].join('\n') + '\n';
    assert.equal(out, expected);
  });

  test('a multi-line expected becomes a one-line gap truth', (t) => {
    const s = setup(t, rich());
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const gaps = lib().parseUatItems(s.read()).filter((i) => i.test === 1 && i.result === 'failed');
    assert.deepEqual(gaps.map((g) => g.name), ['Line one Line two']);
  });
});

// ─── Changing a recorded result ─────────────────────────────────────────────

describe('#6390 changing a recorded result', () => {
  test('a non-pending row is refused without --replace, file unchanged', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '3', '--result', 'issue', '--reason', 'broke']);
    assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.NOT_PENDING);
    assert.equal(s.read(), BASE);
  });

  test('recording the same result again writes nothing and returns changed:false', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '3', '--result', 'pass']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, false);
    assert.equal(s.read(), BASE, 'not even updated moves');

    assert.ok(record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later']).success);
    const once = s.read();
    const again = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later']);
    assert.equal(again.json.changed, false);
    assert.equal(s.read(), once);
  });

  test('--replace on an issue removes its undiagnosed gap and restores the placeholder', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']).success);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }));
  });

  test('--replace on a deferral removes its Deferred Follow-Ups entry', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later']).success);
    const r = record(s.dir, [REL, '1', '--result', 'blocked', '--blocked-by', 'physical-device', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: blocked', 'blocked_by: physical-device'] },
      sum: [3, 1, 0, 1, 0, 1],
      tail: ['', '## Deferred Follow-Ups', ''],
    }));
    assert.equal(lib().parseUatItems(out).find((i) => i.test === 1).category, 'device_needed');
  });

  test('--result pending --replace resets an issue and removes its gap', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']).success);
    const r = record(s.dir, [REL, '1', '--result', 'pending', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, sum: [3, 1, 0, 2, 0, 0] }));
  });

  for (const [label, extra] of [
    ['root_cause', ['  root_cause: "found it"']],
  ]) {
    test(`a replace that would remove a diagnosed gap (${label}) is refused`, (t) => {
      const diagnosed = doc({
        rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] },
        sum: [3, 1, 1, 1, 0],
        gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope', extra })],
      });
      const s = setup(t, diagnosed);
      const r = record(s.dir, [REL, '1', '--result', 'pass', '--replace']);
      assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.GAP_NOT_REMOVABLE);
      assert.equal(s.read(), diagnosed);
    });
  }

  test('filled artifacts also count as diagnosed', (t) => {
    const entry = gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' }).map((l) => (l === '  artifacts: []' ? '  artifacts:\n    - path: "src/x.ts"' : l));
    const diagnosed = doc({ rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] }, sum: [3, 1, 1, 1, 0], gaps: ['## Gaps', '', ...entry] });
    const s = setup(t, diagnosed);
    const r = record(s.dir, [REL, '1', '--result', 'pending', '--replace']);
    assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.GAP_NOT_REMOVABLE);
    assert.equal(s.read(), diagnosed);
  });
});

// ─── Regressions on a resolved gap ──────────────────────────────────────────

describe('#6390 an issue on a test with a resolved gap is a regression', () => {
  const RESOLVED = ['- gap_id: G-05-2', '  truth: "Clicking logout returns to the sign-in page"', '  status: resolved',
    '  reason: "User reported: stuck"', '  severity: major', '  test: 2', '  artifacts: []', '  missing: []',
    '  resolved_by: 05-02-PLAN.md', '  resolved_at: 2026-11-03'];

  test('the same issue again appends G-{p}-{N}-r2 and leaves the resolved entry alone, then -r3', (t) => {
    const start = doc({ rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] }, sum: [3, 1, 1, 1, 0], gaps: ['## Gaps', '', ...RESOLVED] });
    const s = setup(t, start);
    const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'stuck']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, true);
    assert.equal(r.json.gap_id, 'G-05-2-r2');
    const r2gap = gapEntry({ id: 'G-05-2-r2', test: 2, reason: 'stuck' });
    let out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated,
      rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...RESOLVED, ...r2gap],
    }));

    // The open -r2 gap makes a repeat a no-op.
    assert.equal(record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'stuck']).json.changed, false);

    // Resolve -r2 by hand (a fixture edit), reset the row, and report again: the next free id is -r3.
    fs.writeFileSync(s.file, doc({
      updated: frontmatterOf(out).updated,
      rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...RESOLVED, ...r2gap.map((l) => (l === '  status: failed' ? '  status: resolved' : l))],
    }));
    assert.ok(record(s.dir, [REL, '2', '--result', 'pending', '--replace']).success);
    const r3 = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'still stuck']);
    assert.ok(r3.success, r3.error);
    assert.equal(r3.json.gap_id, 'G-05-2-r3');
    out = s.read();
    const ids = lib().parseUatItems(out).filter((i) => i.test === 2 && i.result === 'failed');
    assert.equal(ids.length, 1, 'only the new regression gap is open');
  });
});

// ─── Summary, Current Test, status, updated ─────────────────────────────────

describe('#6390 the rest of the write', () => {
  for (const status of ['complete', 'partial', 'diagnosed']) {
    test(`recording into a ${status} file sets status: testing; complete-session then matches a hand-written file`, (t) => {
      const start = doc({ status, rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0] });
      const s = setup(t, start);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.ok(r.success, r.error);
      const recorded = s.read();
      assert.equal(frontmatterOf(recorded).status, 'testing');

      const handWritten = doc({ status, updated: frontmatterOf(recorded).updated, current: 1, rows: { 1: ['result: pass'], 2: ['result: pass'] }, sum: [3, 3, 0, 0, 0, 0] });
      const clock = () => new Date('2026-12-01T00:00:00Z');
      const a = lib().completeUatSession(recorded, { clock });
      const b = lib().completeUatSession(handWritten, { clock });
      assert.equal(a.status, 'complete');
      assert.equal(a.status, b.status);
      assert.equal(a.content, b.content);
    });
  }

  test('a CRLF document stays CRLF', (t) => {
    const crlf = BASE.replace(/\n/g, '\r\n');
    const s = setup(t, crlf);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const expected = doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' })],
    }).replace(/\n/g, '\r\n');
    assert.equal(out, expected);
  });

  test('missing Summary and Gaps sections are created', (t) => {
    const bare = [...head(), ...currentTest(1), '## Tests', '', ...row(1, PENDING)].join('\n') + '\n';
    const s = setup(t, bare);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, [...head({ updated: frontmatterOf(out).updated }), ...currentTest(1), '## Tests', '',
      ...row(1, ['result: issue', 'reported: "Nope"', 'severity: major']),
      '## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' }), '',
      '## Summary', '', 'total: 1', 'passed: 0', 'issues: 1', 'pending: 0', 'skipped: 0', 'blocked: 0'].join('\n') + '\n');
    assert.equal(r.json.next_test, null);
  });
});

// ─── Refusals: every unlisted combination, and bad input ────────────────────

describe('#6390 refusals leave the file untouched', () => {
  const R = () => lib().UAT_RECORD_REFUSAL;
  const cases = [
    ['pass --reason', ['1', '--result', 'pass', '--reason', 'x'], 'INVALID_FLAGS'],
    ['pass --deferred', ['1', '--result', 'pass', '--deferred'], 'INVALID_FLAGS'],
    ['pass --blocked-by', ['1', '--result', 'pass', '--blocked-by', 'server'], 'INVALID_FLAGS'],
    ['pass --severity', ['1', '--result', 'pass', '--severity', 'minor'], 'INVALID_FLAGS'],
    ['skipped without a reason', ['1', '--result', 'skipped'], 'INVALID_FLAGS'],
    ['skipped with an empty reason', ['1', '--result', 'skipped', '--reason', ''], 'INVALID_FLAGS'],
    ['skipped with a whitespace reason', ['1', '--result', 'skipped', '--reason', '  \t '], 'INVALID_FLAGS'],
    ['skipped --deferred without a reason', ['1', '--result', 'skipped', '--deferred'], 'INVALID_FLAGS'],
    ['skipped --blocked-by', ['1', '--result', 'skipped', '--reason', 'x', '--blocked-by', 'server'], 'INVALID_FLAGS'],
    ['skipped --severity', ['1', '--result', 'skipped', '--reason', 'x', '--severity', 'major'], 'INVALID_FLAGS'],
    ['blocked --deferred', ['1', '--result', 'blocked', '--deferred'], 'INVALID_FLAGS'],
    ['blocked --severity', ['1', '--result', 'blocked', '--severity', 'major'], 'INVALID_FLAGS'],
    ['blocked with an unknown tag', ['1', '--result', 'blocked', '--blocked-by', 'moon'], 'INVALID_FLAGS'],
    ['blocked with a whitespace reason', ['1', '--result', 'blocked', '--reason', ' '], 'INVALID_FLAGS'],
    ['issue without a reason', ['1', '--result', 'issue'], 'INVALID_FLAGS'],
    ['issue --deferred', ['1', '--result', 'issue', '--reason', 'x', '--deferred'], 'INVALID_FLAGS'],
    ['issue --blocked-by', ['1', '--result', 'issue', '--reason', 'x', '--blocked-by', 'server'], 'INVALID_FLAGS'],
    ['issue with an unknown severity', ['1', '--result', 'issue', '--reason', 'x', '--severity', 'critical'], 'INVALID_FLAGS'],
    ['pending without --replace', ['1', '--result', 'pending'], 'INVALID_FLAGS'],
    ['pending --replace --reason', ['3', '--result', 'pending', '--replace', '--reason', 'x'], 'INVALID_FLAGS'],
    ['an unknown result', ['1', '--result', 'passed'], 'INVALID_FLAGS'],
    ['an empty result', ['1', '--result', ''], 'INVALID_FLAGS'],
    ['--message without --commit', ['1', '--result', 'pass', '--message', 'm'], 'INVALID_FLAGS'],
    ['a duplicate --result', ['1', '--result', 'pass', '--result', 'issue', '--reason', 'x'], 'INVALID_FLAGS'],
    ['a duplicate --reason', ['1', '--result', 'issue', '--reason', 'a', '--reason', 'b'], 'INVALID_FLAGS'],
    ['test number 0', ['0', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['a non-numeric test number', ['abc', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['a decimal test number', ['1.5', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['a shell-metacharacter test number', ['1;id', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['an unknown test', ['99', '--result', 'pass'], 'UNKNOWN_TEST'],
  ];
  for (const [label, args, refusal] of cases) {
    test(label, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, ...args]);
      assert.equal(refusalOf(r), R()[refusal]);
      assert.equal(s.read(), BASE);
      assert.ok(!/\n\s+at /.test(String(r.error)), 'no stack trace');
    });
  }

  for (const [label, args] of [
    ['a missing --result', ['1']],
    ['a missing test number', ['--result', 'pass']],
    ['an unknown flag', ['1', '--result', 'pass', '--force']],
    ['a flag-shaped reason value', ['1', '--result', 'issue', '--reason', '--weird']],
  ]) {
    test(`the argument parser refuses ${label}`, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, ...args]);
      assert.equal(r.success, false);
      assert.equal(s.read(), BASE);
    });
  }

  test('a path outside the project is refused', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, ['../outside-UAT.md', '1', '--result', 'pass']);
    assert.equal(r.success, false);
    assert.equal(s.read(), BASE);
  });

  test('a missing file is refused', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, ['.planning/phases/05-auth/missing-UAT.md', '1', '--result', 'pass']);
    assert.equal(r.success, false);
  });

  for (const [label, content, refusal] of [
    ['no Tests section', [...head(), ...currentTest(1), '## Checks', '', ...row(1, PENDING)].join('\n') + '\n', 'MISSING_TESTS_SECTION'],
    ['a row with two result lines', doc({ rows: { 1: ['result: [pending]', 'result: pass'] } }), 'MALFORMED_ROW'],
    ['a row with no result line', doc({ rows: { 1: ['note: x'] } }), 'MALFORMED_ROW'],
    ['a row with a duplicate owned field', doc({ rows: { 1: ['result: [pending]', 'reason: a', 'reason: b'] } }), 'MALFORMED_ROW'],
    ['a row holding a fenced block', doc({ rows: { 1: ['result: [pending]', '```', 'x', '```'] } }), 'MALFORMED_ROW'],
    ['two rows with the same number', BASE.replace('### 2. Logout button', '### 1. Logout button'), 'DUPLICATE_TEST'],
  ]) {
    test(`a document with ${label} is refused`, (t) => {
      const s = setup(t, content);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.equal(refusalOf(r), R()[refusal]);
      assert.equal(s.read(), content);
    });
  }

  test('an issue in a file whose name carries no phase number is refused', (t) => {
    const s = setup(t, BASE);
    const odd = path.join(s.phaseDir, 'notes-UAT.md');
    fs.writeFileSync(odd, BASE);
    const r = record(s.dir, ['.planning/phases/05-auth/notes-UAT.md', '1', '--result', 'issue', '--reason', 'x']);
    assert.equal(refusalOf(r), R().NO_PHASE_NUMBER);
    assert.equal(fs.readFileSync(odd, 'utf-8'), BASE);
  });
});

// ─── Atomic write ───────────────────────────────────────────────────────────

describe('#6390 the write is atomic', () => {
  test('a failed rename leaves the original file and no temp file', (t) => {
    const s = setup(t, BASE);
    const scp = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    const m = t.mock.method(scp, 'retryRenameSync', () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); });
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.equal(m.mock.callCount(), 1);
    assert.equal(r.success, false);
    assert.equal(s.read(), BASE);
    assert.deepEqual(fs.readdirSync(s.phaseDir), ['05-UAT.md']);
  });
});

// ─── --commit ───────────────────────────────────────────────────────────────

describe('#6390 --commit', () => {
  function git(dir, args) {
    const r = runGit(args, { cwd: dir });
    requireExited(r, `git ${args.join(' ')}`);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  }
  function seed(t, config) {
    const s = setup(t, BASE, { git: true });
    if (config) fs.writeFileSync(path.join(s.dir, '.planning', 'config.json'), JSON.stringify(config));
    git(s.dir, ['add', '-A']);
    git(s.dir, ['commit', '-q', '-m', 'seed']);
    return s;
  }

  test('commits only the UAT file with the default message', (t) => {
    const s = seed(t);
    fs.writeFileSync(path.join(s.dir, 'other.txt'), 'staged elsewhere');
    git(s.dir, ['add', 'other.txt']);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.committed, true);
    assert.equal(git(s.dir, ['log', '-1', '--format=%s']), 'test(05): record UAT test 1');
    assert.equal(git(s.dir, ['show', '--name-only', '--format=', 'HEAD']), REL);
    assert.equal(git(s.dir, ['diff', '--cached', '--name-only']), 'other.txt', 'the other staged file stays staged');
  });

  test('--message overrides the default', (t) => {
    const s = seed(t);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit', '--message', 'test(05): custom']);
    assert.ok(r.success, r.error);
    assert.equal(git(s.dir, ['log', '-1', '--format=%s']), 'test(05): custom');
  });

  test('commit_docs:false writes the file and reports the skip', (t) => {
    const s = seed(t, { commit_docs: false });
    const headBefore = git(s.dir, ['rev-parse', 'HEAD']);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, true);
    assert.equal(r.json.committed, false);
    assert.equal(r.json.reason, 'skipped_commit_docs_false');
    assert.equal(git(s.dir, ['rev-parse', 'HEAD']), headBefore);
  });

  test('a no-op with --commit commits nothing and says why', (t) => {
    const s = seed(t);
    const r = record(s.dir, [REL, '3', '--result', 'pass', '--commit']);
    assert.ok(r.success, r.error);
    assert.deepEqual([r.json.changed, r.json.committed, r.json.reason], [false, false, 'unchanged']);
  });

  test('without --commit the JSON carries no commit fields', (t) => {
    const s = seed(t);
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.equal('committed' in r.json, false);
  });
});

// ─── verify-work prompt contract (#6390) ────────────────────────────────────

describe('#6390 verify-work records each result through the verb', () => {
  const ROOT = path.join(__dirname, '..');
  // The workflow text is the deployed contract (source-text-is-the-product).
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8').replace(/\r\n/g, '\n');
  const verifyWork = read('gsd-core/workflows/verify-work.md');
  const elaboration = read('gsd-core/workflows/verify-work/detail/elaboration.md');
  function step(name) {
    const start = verifyWork.indexOf(`<step name="${name}">`);
    assert.ok(start !== -1, `verify-work.md has <step name="${name}">`);
    return verifyWork.slice(start, verifyWork.indexOf('</step>', start));
  }
  function tag(name) {
    const start = verifyWork.indexOf(`<${name}>`);
    assert.ok(start !== -1, `verify-work.md has <${name}>`);
    return verifyWork.slice(start, verifyWork.indexOf(`</${name}>`, start));
  }

  test('process_response calls uat.record-result for every outcome', () => {
    const block = step('process_response');
    assert.ok(block.includes('gsd_run query uat.record-result "$uat_path"'));
    for (const flags of ['--result pass', '--result skipped --reason', '--result skipped --deferred --reason',
      '--result blocked --blocked-by', '--result issue --severity']) {
      assert.ok(block.includes(flags), `process_response names \`${flags}\``);
    }
  });

  test('no batching instruction remains in verify-work or its elaboration', () => {
    for (const [label, text] of [['verify-work.md', verifyWork], ['elaboration.md', elaboration]]) {
      assert.equal(/batched|every 5 pass|in memory\. write/i.test(text), false, `${label} still batches writes`);
    }
    assert.ok(tag('update_rules').includes('written when it is given'));
    assert.ok(tag('success_criteria').includes('uat.record-result'));
  });

  test('the skip branch states the session / gate split', () => {
    const block = step('process_response');
    assert.ok(block.includes('A plain skip does not hold up the session (`uat.complete-session` counts it as done) but blocks `phase uat-passed`: only a deferred follow-up passes that gate.'));
  });

  test('the --uat-only canonicalization describes the predicate correctly', () => {
    assert.equal(verifyWork.includes('skipped without a reason'), false, 'the predicate does not pass any skip with a reason');
    assert.ok(verifyWork.includes('no skipped row that is not a deferred follow-up'));
  });

  test('create_uat_file and the UAT template count blocked tests', () => {
    assert.ok(/\nskipped: 0\nblocked: 0\n/.test(step('create_uat_file')));
    const template = read('gsd-core/templates/UAT.md');
    assert.ok(template.includes('- Tracks: total, passed, issues, pending, skipped, blocked'));
    assert.ok(/\nskipped: 0\nblocked: 0\n\n## Gaps/.test(template), 'the good example lists blocked');
  });
});
