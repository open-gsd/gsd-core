'use strict';

/**
 * `check tdd-review-checkpoint` review findings (#5139, epic #5056, ADR-5057 Phase 6):
 *
 *   H1  `type: tdd` detection is byte-equivalent to the old `^type:\s*tdd\s*$` multiline regex in
 *       its three pathological forms (a duplicate `type:` key with tdd second, the value on the
 *       next line, and `type : tdd`, which does NOT match).
 *   H2  the plan id (a plan FILE NAME) reaches `git log --grep` as a LITERAL: a metacharacter in it
 *       can no longer satisfy RED/GREEN with an unrelated commit, while an ordinary id like
 *       `03.1-02` still matches its own commits.
 *   #5354 after a squash merge the `## TDD Audit` record in the squash commit passes the plan; with no record and
 *       no reachable commit the row is `NotEvaluable`.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempGitProject, cleanup } = require('./helpers.cjs');
const { git, w, commit, plan, tddProject, SUMMARY } = require('./helpers/gate-tdd-git.cjs');

const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const {
  evaluateTddReviewCheckpoint, TDD_NOT_EVALUABLE_WHY, TDD_ROW_REASON, TDD_ROW_STATUS,
} = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');

function withProject(planFiles, commits, fn) {
  const dir = createTempGitProject('gate-tdd-hardening-');
  try {
    for (const [name, content] of Object.entries(planFiles)) {
      const file = path.join(dir, '.planning', 'phases', '01-x', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    // The gate scopes `git log` to `-- .`, so each commit must touch a file (an empty one is invisible).
    commits.forEach((message, index) => {
      fs.writeFileSync(path.join(dir, `commit-${index}.txt`), `${message}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', message);
    });
    return fn(dir);
  } finally {
    cleanup(dir);
  }
}

const run = (dir) => evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(dir), args: ['1'] });
function review(dir) {
  const result = run(dir);
  assert.equal(result.failure, undefined, 'not a usage failure');
  return result.payload;
}

describe('H1 type: tdd detection equals the old regex in its pathological forms', () => {
  const CASES = [
    ['a duplicate type key with tdd second', 'type: execute\ntype: tdd', 1],
    ['the value on the next line', 'type:\ntdd', 1],
    ['a space before the colon (`type : tdd`)', 'type : tdd', 0],
    ['a quoted value', 'type: "tdd"', 0],
    ['a trailing comment', 'type: tdd # note', 0],
    ['plain', 'type: tdd', 1],
  ];
  for (const [label, typeLines, tddPlans] of CASES) {
    test(`${label} -> ${tddPlans} tdd plan(s)`, () => {
      withProject({ '01-01-PLAN.md': plan(typeLines) }, [], (dir) => {
        assert.equal(review(dir).tddPlans, tddPlans);
      });
    });
  }
});

describe('H2 the plan id is matched literally in the git --grep pattern', () => {
  // `*` and `?` are not valid in a Windows file name, so the POSIX-only ids are skipped there.
  const posixOnly = { skip: process.platform === 'win32' };

  test('an ordinary id with a dot (`03.1-02`) still matches its own RED and GREEN commits', () => {
    withProject({ '03.1-02-PLAN.md': plan('type: tdd') }, ['test(03.1-02): red', 'feat(03.1-02): green'], (dir) => {
      const out = review(dir);
      assert.equal(out.rows[0].planId, '03.1-02');
      assert.equal(out.rows[0].red, true);
      assert.equal(out.rows[0].green, true);
      assert.equal(out.violations, 0);
    });
  });

  test('`.` is a literal dot: an unrelated id (`03x1-02`) does not satisfy plan `03.1-02`', () => {
    withProject({ '03.1-02-PLAN.md': plan('type: tdd') }, ['test(03x1-02): red', 'feat(03x1-02): green'], (dir) => {
      const row = review(dir).rows[0];
      assert.equal(row.red, false);
      assert.equal(row.green, false);
      assert.deepStrictEqual(row.missing, ['RED', 'GREEN']);
    });
  });

  test('a bracket id (`a[b]`) matches its own commits and not `ab`', () => {
    withProject({ 'a[b]-PLAN.md': plan('type: tdd') }, ['test(ab): r', 'feat(ab): g'], (dir) => {
      assert.equal(review(dir).rows[0].red, false);
    });
    withProject({ 'a[b]-PLAN.md': plan('type: tdd') }, ['test(a[b]): r', 'feat(a[b]): g', 'refactor(a[b]): t'], (dir) => {
      const row = review(dir).rows[0];
      assert.equal(row.red, true);
      assert.equal(row.green, true);
      assert.equal(row.refactor, true);
    });
  });

  test('parentheses, plus, caret, dollar and braces in an id are literal', () => {
    for (const id of ['a(b', 'a)b', 'a+b', 'a^b', 'a$b', 'a{1}']) {
      withProject({ [`${id}-PLAN.md`]: plan('type: tdd') }, [`test(${id}): r`, `feat(${id}): g`], (dir) => {
        const row = review(dir).rows[0];
        assert.equal(row.planId, id);
        assert.equal(row.red, true, `${id}: its own RED commit matches`);
        assert.equal(row.green, true, `${id}: its own GREEN commit matches`);
      });
    }
    // `a+b` would (as an extended regex) match `aab`; `a{1}` would match `a`.
    withProject({ 'a+b-PLAN.md': plan('type: tdd') }, ['test(aab): r', 'feat(aab): g'], (dir) => {
      assert.equal(review(dir).rows[0].red, false);
    });
    withProject({ 'a{1}-PLAN.md': plan('type: tdd') }, ['test(a): r', 'feat(a): g'], (dir) => {
      assert.equal(review(dir).rows[0].red, false);
    });
  });

  test('a plan named `x.*` (wildcard) is not satisfied by unrelated commits', posixOnly, () => {
    withProject({ 'x.*-PLAN.md': plan('type: tdd') }, ['test(xyz): red', 'feat(xyz): green', 'test(x): red'], (dir) => {
      const row = review(dir).rows[0];
      assert.equal(row.planId, 'x.*');
      assert.equal(row.red, false);
      assert.equal(row.green, false);
      assert.equal(review(dir).violations, 1);
    });
    withProject({ 'x.*-PLAN.md': plan('type: tdd') }, ['test(x.*): red', 'feat(x.*): green'], (dir) => {
      const row = review(dir).rows[0];
      assert.equal(row.red, true);
      assert.equal(row.green, true);
    });
  });
});

const RG = ['test(01-01): red', 'feat(01-01): green'];
const dirs = [];
afterEach(() => { while (dirs.length) cleanup(dirs.pop()); });

/** The `## TDD Audit` section ship.md step 8 writes, one `| `sha` subject |` pair per row. */
const audit = (rows) => [
  'Phase 1 (#1)', '', '## TDD Audit', '', '| Test commit | Impl commit | gate-status |', '|---|---|---|',
  ...rows.map(([test, impl]) => `| ${test ? `\`a1b2c3d\` ${test}` : '—'} | ${impl ? `\`e4f5a6b\` ${impl}` : '—'} | skill |`),
  '', 'gate-status: skill=1, fallback=0, exempt=0, missing=0',
].join('\n');

const summaryOf = (hash) => `# done\n\n## Task Commits\n\n1. **Task 1: x** - \`${hash}\`\n`;

/**
 * `subjects` committed on `feature`, squashed with `message` onto a `merged` branch; `feature` is then deleted and
 * its objects pruned, as after the issue's repro.
 */
function squashed(message, subjects = RG, { touchPhase = true, refs = false } = {}) {
  const { dir, base } = tddProject(subjects);
  dirs.push(dir);
  if (touchPhase) commit(dir, SUMMARY, 'docs: summary', refs ? summaryOf(git(dir, 'rev-parse', 'HEAD')) : '# summary\n');
  git(dir, 'checkout', '-q', '-b', 'merged', base);
  git(dir, 'merge', '--squash', 'feature');
  git(dir, 'commit', '-q', '--cleanup=verbatim', '-m', message);
  git(dir, 'branch', '-q', '-D', 'feature');
  git(dir, 'reflog', 'expire', '--expire=now', '--all');
  git(dir, 'gc', '-q', '--prune=now');
  return dir;
}

describe('#5354 tdd review checkpoint after a squash', () => {
  const RED = 'test(01-01): red';
  const GREEN = 'feat(01-01): green';
  const PASS = { status: TDD_ROW_STATUS.PASS, violations: 0, block: false, outcome: 'pass' };
  const NONE = { status: TDD_ROW_STATUS.NOT_EVALUABLE, reason: TDD_ROW_REASON.NO_EVIDENCE, violations: 0, block: false, outcome: 'advisory' };
  const FAIL = { status: TDD_ROW_STATUS.FAIL, violations: 1 };
  const SCENARIOS = [
    { name: 'a recorded RED/GREEN pair passes after the branch is deleted and pruned', dir: () => squashed(audit([[RED, GREEN]])), expect: { ...PASS, recorded: true } },
    { name: 'a record with CRLF lines is read', dir: () => squashed(audit([[RED, GREEN]]).replace(/\n/g, '\r\n')), expect: PASS },
    { name: 'no record and no reachable commit is not evaluable', dir: () => squashed('feat: squashed'), expect: NONE },
    { name: 'SUMMARY task commits pruned from the object store are not evaluable', dir: () => squashed('feat: squashed', RG, { refs: true }), expect: NONE },
    { name: '(control) an executed plan whose SUMMARY task commits are reachable fails', dir: () => { const { dir } = tddProject(['chore: a']); dirs.push(dir); commit(dir, SUMMARY, 'docs: summary', summaryOf(git(dir, 'rev-parse', 'HEAD'))); return dir; }, expect: FAIL },
    { name: 'a table outside the TDD Audit section is no record', dir: () => squashed(`## TDD Audit\n\n## Other\n\n| \`a1b2c3d\` ${RED} | \`e4f5a6b\` ${GREEN} |`), expect: NONE },
    { name: 'a record in a commit that did not touch the phase directory is not read', dir: () => squashed(audit([[RED, GREEN]]), RG, { touchPhase: false }), expect: NONE },
    { name: 'a record without a RED fails', dir: () => squashed(audit([[null, GREEN]])), expect: { ...FAIL, missing: ['RED', 'GREEN'] } },
    { name: 'a recorded GREEN before its RED fails', dir: () => squashed(audit([[null, GREEN], [RED, null]])), expect: FAIL },
    { name: "another plan's record gives no credit", dir: () => squashed(audit([['test(01-02): red', 'feat(01-02): green']])), expect: NONE },
    { name: '(control) a plan that never had RED still fails', dir: () => { const { dir } = tddProject([GREEN]); dirs.push(dir); return dir; }, expect: { ...FAIL, missing: ['RED'] } },
    { name: "(control) another branch's commits in the SUMMARY give a plan without RED no way out", dir: () => { const { dir } = tddProject([GREEN]); dirs.push(dir); git(dir, 'checkout', '-q', '-b', 'other', 'HEAD~1'); commit(dir, 'o.txt', 'chore: other'); const foreign = git(dir, 'rev-parse', 'HEAD'); git(dir, 'checkout', '-q', 'feature'); commit(dir, SUMMARY, 'docs: summary', summaryOf(foreign)); return dir; }, expect: { ...FAIL, missing: ['RED'] } },
    { name: 'a later fix on the squash does not discard the record', dir: () => { const d = squashed(audit([[RED, GREEN]])); commit(d, 'later.txt', 'fix(01-01): follow-up'); return d; }, expect: PASS },
  ];
  for (const { name, dir, expect } of SCENARIOS) {
    test(name, () => {
      const r = run(dir());
      const [row] = r.payload.rows;
      for (const key of ['status', 'reason', 'missing', 'recorded']) if (key in expect) assert.deepEqual(row[key], expect[key]);
      assert.equal(r.payload.violations, expect.violations);
      for (const key of ['block', 'outcome']) if (key in expect) assert.equal(r[key], expect[key]);
    });
  }

  test("a dependent plan's recorded GREEN supplies a RED-only plan (#4867)", () => {
    const dir = squashed(audit([[RED, 'feat(01-02): fix']]), [RED, 'feat(01-02): fix']);
    w(dir, SUMMARY.replace('01-01-SUMMARY', '01-02-PLAN'), plan('type: execute\ndepends_on: [01-01]'));
    const [row] = run(dir).payload.rows;
    assert.equal(row.status, TDD_ROW_STATUS.PASS);
    assert.deepEqual(row.greenFrom, ['01-02']);
  });

  test('the row vocabulary is closed', () => {
    assert.deepEqual(Object.keys(TDD_ROW_STATUS).sort(), ['FAIL', 'NOT_EVALUABLE', 'PASS']);
    assert.deepEqual(Object.keys(TDD_ROW_REASON).sort(), ['GREEN_BEFORE_RED', 'NO_EVIDENCE']);
    assert.deepEqual(Object.keys(TDD_NOT_EVALUABLE_WHY), [TDD_ROW_REASON.NO_EVIDENCE]);
  });
});
