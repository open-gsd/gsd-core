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
 *   #5354 after a squash merge the `## TDD Audit` record in the squash commit passes the plan; with no record the
 *       row is FAIL, whatever the SUMMARY lists (#7115).
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createTempGitProject, createTempDir, cleanup } = require('./helpers.cjs');
const { setEnvForTest } = require('./helpers/isolated-env.cjs');
const { git, commitDated, w, commit, plan, tddProject, writeTddPlan, PHASE, SUMMARY, skipWithoutBirthTime } = require('./helpers/gate-tdd-git.cjs');

const NO_BIRTH_TIME_SKIP = skipWithoutBirthTime();

const fc = require('fast-check');
const shell = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { auditEntries, recordedPlanCommits, AUDIT_SKIP_REASON } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const {
  evaluateTddReviewCheckpoint, TDD_UNREAD, TDD_ROW_REASON, TDD_ROW_STATUS,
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
function squashed(message, subjects = RG, { touchPhase = true, hash, plans = {} } = {}) {
  const { dir, base } = tddProject(subjects);
  dirs.push(dir);
  // Plans written here are committed with the SUMMARY, so the gate finds their history without file creation times.
  for (const [id, typeLines] of Object.entries(plans)) w(dir, `${PHASE}/${id}-PLAN.md`, plan(typeLines));
  if (touchPhase) commit(dir, SUMMARY, 'docs: summary', hash ? summaryOf(hash(dir)) : '# summary\n');
  git(dir, 'checkout', '-q', '-b', 'merged', base);
  git(dir, 'merge', '--squash', 'feature');
  git(dir, 'commit', '-q', '--cleanup=verbatim', '-m', message);
  git(dir, 'branch', '-q', '-D', 'feature');
  git(dir, 'reflog', 'expire', '--expire=now', '--all');
  git(dir, 'gc', '-q', '--prune=now');
  return dir;
}

/** A project whose history never tracked `.planning`: the record sits in a commit that touched no plan file. */
function untrackedHistory(source, committed) {
  const dir = createTempGitProject('gate-5354-untracked-');
  dirs.push(dir);
  writeTddPlan(dir);
  w(dir, SUMMARY, '# done\n');
  const message = git(source, 'log', '--format=%B', '--grep=## TDD Audit', '-1');
  w(dir, 'code.txt', 'code\n');
  git(dir, 'add', 'code.txt');
  if (committed === undefined) git(dir, 'commit', '-q', '--cleanup=verbatim', '-m', message);
  else {
    const date = typeof committed === 'function' ? committed(dir) : committed;
    // The commit date is the only input of the bound, so the fixture sets it: a past record needs no sleep.
    commitDated(dir, date, message);
  }
  return dir;
}

describe('#5354 tdd review checkpoint after a squash', () => {
  const pattern = [{ planId: '01-01', anchored: /^[a-z]+\(0*1-0*1\)!?:/ }];
  const RED = 'test(01-01): red';
  const GREEN = 'feat(01-01): green';
  const PASS = { status: TDD_ROW_STATUS.PASS, violations: 0, block: false, outcome: 'pass' };
  const FAIL = { status: TDD_ROW_STATUS.FAIL, violations: 1 };
  const NONE = { ...FAIL, missing: ['RED', 'GREEN'], block: true, outcome: 'advisory' };
  const EARLY = { ...FAIL, missing: [], reason: TDD_ROW_REASON.GREEN_BEFORE_RED };
  const SCENARIOS = [
    { name: 'a recorded RED/GREEN pair passes after the branch is deleted and pruned', dir: () => squashed(audit([[RED, GREEN]])), expect: PASS },
    { name: 'a record passes when parallel plans each pair within their own plan', dir: () => squashed(audit([['test(01-02): red', 'feat(01-02): green'], [RED, GREEN]])), expect: PASS },
    { name: 'a record passes after the phase directory is archived', dir: () => { const d = squashed(audit([[RED, GREEN]])); fs.mkdirSync(path.join(d, '.planning', 'milestones', 'v1.0-phases'), { recursive: true }); git(d, 'mv', PHASE, '.planning/milestones/v1.0-phases/01-x'); git(d, 'commit', '-q', '-m', 'docs: archive'); return d; }, expect: PASS },
    { name: 'a record passes when .planning is not tracked', birth: true, dir: () => { const d = squashed(audit([[RED, GREEN]]), RG, { touchPhase: false }); git(d, 'rm', '-rq', '--cached', '.planning'); git(d, 'commit', '-q', '-m', 'chore: untrack planning'); return untrackedHistory(d); }, expect: PASS },
    { name: '(control) a record older than the plan files gives no credit when .planning is not tracked (reset phase numbers)', dir: () => { const d = squashed(audit([[RED, GREEN]]), RG, { touchPhase: false }); git(d, 'rm', '-rq', '--cached', '.planning'); git(d, 'commit', '-q', '-m', 'chore: untrack planning'); return untrackedHistory(d, '2000-01-01T00:00:00Z'); }, expect: NONE },
    { name: 'a record with CRLF lines is read', dir: () => squashed(audit([[RED, GREEN]]).replace(/\n/g, '\r\n')), expect: PASS },
    { name: '(control) no record and no reachable commit fails', dir: () => squashed('feat: squashed'), expect: NONE },
    { name: '(control) SUMMARY task commits pruned from the object store fail without a record', dir: () => squashed('feat: squashed', RG, { hash: (d) => git(d, 'rev-parse', 'HEAD') }), expect: NONE },
    { name: '(control) a made-up SUMMARY commit hash fails without a record (#7115)', dir: () => squashed('feat: squashed', RG, { hash: () => 'f'.repeat(40) }), expect: NONE },
    { name: '(control) a table outside the TDD Audit section is no record', dir: () => squashed(`## TDD Audit\n\n## Other\n\n| \`a1b2c3d\` ${RED} | \`e4f5a6b\` ${GREEN} |`), expect: NONE },
    { name: '(control) a record in a commit that did not touch the phase directory is not read', dir: () => squashed(audit([[RED, GREEN]]), RG, { touchPhase: false }), expect: NONE },
    { name: '(control) a record without a RED fails', dir: () => squashed(audit([[null, GREEN]])), expect: { ...FAIL, missing: ['RED'], green: true } },
    { name: '(control) a live RED with a record-only GREEN misses the GREEN', dir: () => { const d = squashed(audit([[null, GREEN]])); commit(d, 'later.txt', RED); return d; }, expect: { ...FAIL, missing: ['GREEN'], reason: undefined, green: false } },
    { name: '(control) a recorded GREEN before its RED fails', dir: () => squashed(audit([[null, GREEN], [RED, null]])), expect: EARLY },
    { name: '(control) a recorded GREEN listed before its RED beside another test fails', dir: () => squashed(audit([['test: misc', GREEN], [RED, null]])), expect: EARLY },
    { name: "(control) a recorded GREEN beside another plan's test, listed before its RED, fails", dir: () => squashed(audit([['test(01-02): red', GREEN], [RED, null]])), expect: EARLY },
    { name: "(control) another plan's record gives no credit", dir: () => squashed(audit([['test(01-02): red', 'feat(01-02): green']])), expect: NONE },
    { name: '(control) a plan that never had RED still fails', dir: () => { const { dir } = tddProject([GREEN]); dirs.push(dir); return dir; }, expect: { ...FAIL, missing: ['RED'] } },
    { name: 'a recorded RED with a later live GREEN passes', dir: () => { const d = squashed(audit([[RED, null]])); commit(d, 'later.txt', GREEN); return d; }, expect: PASS },
    { name: 'a recorded RED alone misses only the GREEN', dir: () => squashed(audit([[RED, null]])), expect: { ...FAIL, missing: ['GREEN'] } },
    { name: 'a later fix on the squash does not discard the record', dir: () => { const d = squashed(audit([[RED, GREEN]])); commit(d, 'later.txt', 'fix(01-01): follow-up'); return d; }, expect: PASS },
    { name: '(control) a squash commit does not follow the RED it records itself', dir: () => squashed(audit([[null, GREEN], [RED, null]]).replace('Phase 1 (#1)', 'feat(01-01): squashed')), expect: EARLY },
    { name: '(control) a live GREEN that does not descend from the recorded RED fails', dir: () => { const d = squashed(audit([[RED, null]])); git(d, 'checkout', '-q', '-b', 'side', 'HEAD~1'); commit(d, 'side.txt', GREEN); git(d, 'checkout', '-q', 'merged'); git(d, 'merge', '-q', '--no-ff', '--no-edit', 'side'); return d; }, expect: FAIL },
    { name: "a recorded RED with a dependent plan's later live GREEN passes (#4867)", dir: () => { const d = squashed(audit([[RED, null]])); w(d, SUMMARY.replace('01-01-SUMMARY', '01-02-PLAN'), plan('type: execute\ndepends_on: [01-01]')); commit(d, 'later.txt', 'feat(01-02): fix'); return d; }, expect: PASS },
  ];
  for (const { name, dir, expect, birth } of SCENARIOS) {
    test(name, { skip: birth && NO_BIRTH_TIME_SKIP }, () => {
      const r = run(dir());
      const [row] = r.payload.rows;
      for (const key of ['status', 'reason', 'missing', 'green']) if (key in expect) assert.deepEqual(row[key], expect[key]);
      assert.equal(r.payload.violations, expect.violations);
      for (const key of ['block', 'outcome']) if (key in expect) assert.equal(r[key], expect[key]);
    });
  }

  const TIMED_OUT = { exitCode: 124, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true };
  const CUT = { exitCode: 0, stdout: '', stderr: '', signal: null, error: Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS' }), timedOut: false };
  const isRecord = (args) => args.includes('--format=%x1e%H%x1f%ct%x1f%B%x1f');
  for (const [name, answer] of [['timed-out record', TIMED_OUT], ['cut record', CUT]]) {
    test(`${name}: the lookup keeps the row FAIL`, () => {
      const dir = squashed(audit([[RED, GREEN]]));
      const real = shell.execGit;
      const execGit = (args, opts) => (isRecord(args) ? answer : real(args, opts));
      const { rows, notes } = evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(dir), args: ['1'], execGit }).payload;
      assert.equal(rows[0].status, TDD_ROW_STATUS.FAIL);
      assert.deepEqual(notes.map((n) => n.input), [TDD_UNREAD.AUDIT_RECORD]);
    });
  }

  test("(control) another workstream's record of a same-named phase gives no credit", () => {
    const dir = squashed('feat: squashed');
    commit(dir, `.planning/workstreams/other/${PHASE.replace('.planning/', '')}/x.md`, audit([[RED, GREEN]]), 'x');
    assert.equal(run(dir).payload.rows[0].status, TDD_ROW_STATUS.FAIL);
  });

  test("(control) an earlier milestone's record at the same phase path gives no credit", () => {
    const dir = squashed(audit([[RED, GREEN]]));
    fs.mkdirSync(path.join(dir, '.planning', 'milestones', 'v0.9-phases'), { recursive: true });
    git(dir, 'mv', PHASE, '.planning/milestones/v0.9-phases/01-x');
    git(dir, 'commit', '-q', '-m', 'docs: archive');
    w(dir, SUMMARY, '# a later milestone, other work\n');
    commit(dir, SUMMARY.replace('SUMMARY', 'PLAN'), 'docs: new plan', plan('type: tdd\nobjective: something else entirely'));
    assert.equal(run(dir).payload.rows[0].status, TDD_ROW_STATUS.FAIL);
  });

  // `--since` is inclusive: the second the oldest plan file appeared is the first that counts.
  for (const [name, offset, status] of [['(control) one second before', -1, TDD_ROW_STATUS.FAIL], ['in the second of', 0, TDD_ROW_STATUS.PASS], ['one second after', 1, TDD_ROW_STATUS.PASS]]) {
    test(`an untracked record committed ${name} the plan files reads ${status}`, { skip: NO_BIRTH_TIME_SKIP }, () => {
      const born = (dir) => Math.min(...[SUMMARY.replace('SUMMARY', 'PLAN'), SUMMARY].map((f) => Math.floor(fs.statSync(path.join(dir, f)).birthtimeMs / 1000)));
      const source = squashed(audit([[RED, GREEN]]), RG, { touchPhase: false });
      const dir = untrackedHistory(source, (d) => `@${born(d) + offset} +0000`);
      assert.equal(run(dir).payload.rows[0].status, status);
    });
  }

  test('a sub-repo with no commit does not drop another repo\'s record', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const root = createTempDir('gate-5354-ws-');
    dirs.push(root);
    for (const name of ['app', 'empty']) {
      fs.mkdirSync(path.join(root, name));
      git(path.join(root, name), 'init', '-q');
    }
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['empty', 'app'] } }));
    writeTddPlan(root);
    w(root, SUMMARY, '# done\n');
    // After the plan files: an untracked record counts only when it is not older than them.
    git(path.join(root, 'app'), 'commit', '-q', '--allow-empty', '--cleanup=verbatim', '-m', audit([[RED, GREEN]]));
    const { rows, notes } = run(root).payload;
    assert.equal(rows[0].status, TDD_ROW_STATUS.PASS);
    assert.equal(notes, undefined);
  });

  for (const [length, kinds] of [[3, []], [4, ['test']], [64, ['test']], [65, []]]) {
    test(`a cell with a ${length}-hex commit id gives ${kinds.length} entries`, () => {
      const read = auditEntries(audit([['test(01-01): red', null]]).replace('a1b2c3d', 'a'.repeat(length)), pattern);
      assert.deepEqual([read.entries.map((e) => e.kind), read.unreadCells], [kinds, kinds.length ? 0 : 1]);
    });
  }

  test('a filled cell that does not parse is named as not read', () => {
    const dir = squashed(audit([[RED, GREEN]]).replace('`a1b2c3d`', 'a1b2c3d'));
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, SUMMARY)]);
    assert.deepEqual(read.value.skipped, [{ reason: AUDIT_SKIP_REASON.UNREAD_AUDIT_CELL }]);
  });

  test('a record passes after the phase moves into a workstream', (t) => {
    const dir = squashed(audit([[RED, GREEN]]));
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'a'), { recursive: true });
    git(dir, 'mv', '.planning/phases', '.planning/workstreams/a/phases');
    git(dir, 'commit', '-q', '-m', 'docs: migrate');
    setEnvForTest(t, { GSD_WORKSTREAM: 'a' });
    assert.equal(run(dir).payload.rows[0].status, TDD_ROW_STATUS.PASS);
  });

  test('a plan file that cannot be stat\'ed does not drop the record', (t) => {
    const dir = squashed(audit([[RED, GREEN]]));
    // A record outside the file's history: only the read-every-message fallback would pick it up.
    commit(dir, 'other.txt', audit([['refactor(01-01): unrelated', null]]), 'x');
    const ctx = resolveProjectContext(dir);
    const summary = path.join(dir, SUMMARY);
    const real = fs.statSync;
    t.mock.method(fs, 'statSync', (target, ...rest) => {
      if (target === summary) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return real(target, ...rest);
    });
    const recorded = recordedPlanCommits(ctx, ['01-01'], [summary]);
    assert.deepEqual(recorded.value.entries.map((e) => e.kind), ['test', 'feat']);
  });

  test('a fallback with no plan file creation time says it was skipped', () => {
    const dir = squashed(audit([[RED, GREEN]]));
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, 'missing-PLAN.md')]);
    assert.deepEqual([read.kind, read.value.entries, read.value.skipped], ['found', [], [{ reason: AUDIT_SKIP_REASON.NO_BIRTH_TIME }]]);
  });

  test('a plan id no commit subject can match is named as skipped', () => {
    const dir = squashed(audit([[RED, GREEN]]));
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01', 'a b'], [path.join(dir, SUMMARY)]);
    assert.deepEqual(read.value.skipped, [{ reason: AUDIT_SKIP_REASON.NO_PLAN_SUBJECT, planId: 'a b' }]);
    assert.deepEqual(read.value.entries.map((e) => e.kind), ['test', 'feat']);
  });

  for (const [name, table] of [
    ['other headers', ['| Red | Green |', '|---|---|', '| `a1b2c3d` test(01-01): red | `e4f5a6b` feat(01-01): green |']],
    ['a row of the wrong cell count', ['| Test commit | Impl commit | gate-status |', '|---|---|---|', '| `a1b2c3d` test(01-01): red | skill |']],
  ]) {
    test(`a TDD Audit table with ${name} is named as not read`, () => {
      const dir = squashed(['Phase 1 (#1)', '', '## TDD Audit', '', ...table].join('\n'));
      const { rows: [row], notes } = run(dir).payload;
      assert.equal(row.status, TDD_ROW_STATUS.FAIL);
      assert.deepEqual(notes.map((n) => n.input), [TDD_UNREAD.AUDIT_INPUT]);
      const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, SUMMARY)]);
      assert.deepEqual(read.value.skipped, [{ reason: AUDIT_SKIP_REASON.UNREAD_AUDIT_TABLE }]);
    });
  }

  test('a record in a planning.sub_repos squash commit passes the plan', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const root = createTempDir('gate-5354-ws-');
    dirs.push(root);
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    git(app, 'init', '-q');
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['app'] } }));
    writeTddPlan(root);
    w(root, SUMMARY, '# done\n');
    git(app, 'commit', '-q', '--allow-empty', '--cleanup=verbatim', '-m', audit([[RED, GREEN]]));
    assert.equal(run(root).payload.rows[0].status, TDD_ROW_STATUS.PASS);
  });

  /** A `planning.sub_repos` workspace with the plan files and one fresh repo per name. */
  function workspace(names) {
    const root = createTempDir('gate-5354-ws-');
    dirs.push(root);
    for (const name of names) {
      fs.mkdirSync(path.join(root, name));
      git(path.join(root, name), 'init', '-q');
    }
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: names } }));
    writeTddPlan(root);
    w(root, SUMMARY, '# done\n');
    return root;
  }

  // Git cannot order commits of two repos: that is no "not a descendant", as for two live commits.
  test('a recorded RED in one sub-repo with a live GREEN in another passes', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const root = workspace(['app', 'lib']);
    git(path.join(root, 'app'), 'commit', '-q', '--allow-empty', '--cleanup=verbatim', '-m', audit([[RED, null]]));
    commit(path.join(root, 'lib'), 'green.txt', GREEN);
    assert.equal(run(root).payload.rows[0].status, TDD_ROW_STATUS.PASS);
  });

  test('an untracked record is read past a later TDD Audit message over 1 MiB', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const root = workspace(['app']);
    const app = path.join(root, 'app');
    git(app, 'commit', '-q', '--allow-empty', '--cleanup=verbatim', '-m', audit([[RED, GREEN]]));
    w(root, 'big.txt', `chore: big\n\n## TDD Audit\n\n${'x'.repeat(2 * 1024 * 1024)}\n`);
    git(app, 'commit', '-q', '--allow-empty', '-F', path.join(root, 'big.txt'));
    assert.equal(run(root).payload.rows[0].status, TDD_ROW_STATUS.PASS);
  });

  test('a shallow history is named as skipped', () => {
    const source = squashed(audit([[RED, GREEN]]));
    commit(source, 'later.txt', 'chore: later');
    const dir = createTempDir('gate-5354-shallow-');
    dirs.push(dir);
    git(dir, 'clone', '-q', '--depth', '1', pathToFileURL(source).href, '.');
    const { rows: [row], notes } = run(dir).payload;
    assert.equal(row.status, TDD_ROW_STATUS.FAIL);
    assert.deepEqual(notes.map((n) => n.input), [TDD_UNREAD.AUDIT_INPUT]);
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, SUMMARY)]);
    assert.deepEqual(read.value.skipped, [{ reason: AUDIT_SKIP_REASON.SHALLOW_HISTORY }]);
  });

  test('a record older than the untracked plan files is named as skipped', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const source = squashed(audit([[RED, GREEN]]), RG, { touchPhase: false });
    const dir = untrackedHistory(source, '2000-01-01T00:00:00Z');
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, SUMMARY)]);
    assert.deepEqual([read.value.entries, read.value.skipped], [[], [{ reason: AUDIT_SKIP_REASON.RECORD_OLDER_THAN_PLAN_FILES }]]);
  });

  test('a record split across sub-repos is read in commit order', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const root = createTempDir('gate-5354-ws-');
    dirs.push(root);
    for (const name of ['app', 'lib']) {
      fs.mkdirSync(path.join(root, name));
      git(path.join(root, name), 'init', '-q');
    }
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['app', 'lib'] } }));
    writeTddPlan(root);
    w(root, SUMMARY, '# done\n');
    const born = Math.floor(fs.statSync(path.join(root, SUMMARY)).birthtimeMs / 1000);
    // `app` is read first and holds the later commit.
    for (const [name, offset, row] of [['app', 20, [null, GREEN]], ['lib', 10, [RED, null]]]) {
      commitDated(path.join(root, name), `@${born + offset} +0000`, audit([row]), '--allow-empty');
    }
    assert.equal(run(root).payload.rows[0].status, TDD_ROW_STATUS.PASS);
  });

  test('any rendered table reads back its entries in order, LF or CRLF', () => {
    const kind = fc.constantFrom('test', 'feat', 'fix', 'refactor');
    const cell = fc.option(kind, { nil: null });
    fc.assert(fc.property(fc.array(fc.tuple(cell, cell)), fc.constantFrom('\n', '\r\n'), (rows, eol) => {
      const text = audit(rows.map((r) => r.map((k) => k && `${k}(01-01): x`))).split('\n').join(eol);
      const expected = rows.flatMap((r) => r.filter(Boolean));
      assert.deepEqual(auditEntries(text, pattern).entries.map((e) => e.kind), expected);
    }), { seed: 5354 });
  });

  test("a dependent plan's recorded GREEN supplies a RED-only plan (#4867)", () => {
    const dir = squashed(audit([[RED, 'feat(01-02): fix']]), [RED, 'feat(01-02): fix']);
    w(dir, SUMMARY.replace('01-01-SUMMARY', '01-02-PLAN'), plan('type: execute\ndepends_on: [01-01]'));
    const [row] = run(dir).payload.rows;
    assert.equal(row.status, TDD_ROW_STATUS.PASS);
    assert.deepEqual(row.greenFrom, ['01-02']);
  });

  test('one dependent GREEN repeated in two RED-only rows supplies both (#4867)', () => {
    const plans = { '01-02': 'type: tdd', '01-03': 'type: execute\ndepends_on: [01-01, 01-02]' };
    const dir = squashed(audit([[RED, 'feat(01-03): fix'], ['test(01-02): red', 'feat(01-03): fix']]), RG, { plans });
    assert.deepEqual(run(dir).payload.rows.map((r) => r.status), [TDD_ROW_STATUS.PASS, TDD_ROW_STATUS.PASS]);
  });

  test('a record outside the plan files\' history is named as skipped', () => {
    const dir = squashed(audit([[RED, GREEN]]), RG, { touchPhase: false });
    const { notes } = run(dir).payload;
    assert.deepEqual(notes.map((n) => [n.input, n.reason]), [[TDD_UNREAD.AUDIT_INPUT, AUDIT_SKIP_REASON.RECORD_OUTSIDE_PLAN_HISTORY]]);
  });

  test('a failed search for dropped records is a note and keeps the row readable', { skip: NO_BIRTH_TIME_SKIP }, () => {
    const source = squashed(audit([[RED, GREEN]]), RG, { touchPhase: false });
    const dir = untrackedHistory(source, '2000-01-01T00:00:00Z');
    const real = shell.execGit;
    const execGit = (args, opts) => (args.some((a) => a.startsWith('--until=')) ? CUT : real(args, opts));
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, SUMMARY)], execGit);
    assert.deepEqual([read.kind, read.value.skipped], ['found', [{ reason: AUDIT_SKIP_REASON.OTHER_RECORDS_UNCHECKED }]]);
  });

  test('a sub-repo record counts from the time the workspace root added the plan files', () => {
    const root = createTempDir('gate-5354-ws-');
    dirs.push(root);
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    git(app, 'init', '-q');
    git(root, 'init', '-q');
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['app'] } }));
    writeTddPlan(root);
    w(root, SUMMARY, '# done\n');
    git(root, 'add', '.planning');
    // Both dates lie before the files on disk, as in a fresh clone.
    commitDated(root, '2000-01-01T00:00:00Z', 'docs: plans');
    commitDated(app, '2001-01-01T00:00:00Z', audit([[RED, GREEN]]), '--allow-empty');
    assert.equal(run(root).payload.rows[0].status, TDD_ROW_STATUS.PASS);
  });

  test('a plan file that is a copy does not inherit the record of its source', () => {
    const dir = squashed('feat: squashed');
    const old = '.planning/phases/00-old/00-01-SUMMARY.md';
    commit(dir, old, audit([[RED, GREEN]]), '# same text\n');
    const copy = `${PHASE}/copy-SUMMARY.md`;
    w(dir, copy, '# same text\n');
    w(dir, old, '# changed\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'docs: copy');
    const read = recordedPlanCommits(resolveProjectContext(dir), ['01-01'], [path.join(dir, copy)]);
    assert.deepEqual(read.value.entries, []);
  });

  // Hand-written Markdown, not the output of `audit()`: the hostile shapes a pasted PR description can take.
  const HEADING = '## TDD Audit';
  const HEADER = ['| Test commit | Impl commit |', '| --- | :-: |'];
  const ROW = '| `0f1e2d3` test(01-01): a \\| b |   —   |';
  for (const [name, message, expected] of [
    ['inside a code fence', ['```md', HEADING, ...HEADER, ROW, '```'].join('\n'), []],
    ['after an unclosed code fence', ['```', 'text', HEADING, ...HEADER, ROW].join('\n'), []],
    ['with mixed CRLF and LF', `${HEADING}\r\n\n${HEADER[0]}\n${HEADER[1]}\r\n${ROW}\r\n`, ['test']],
    ['with an escaped pipe in a subject', [HEADING, '', ...HEADER, ROW].join('\n'), ['test']],
  ]) {
    test(`a TDD Audit section ${name} gives ${expected.length} entries`, () => {
      const read = auditEntries(message, pattern);
      assert.deepEqual([read.entries.map((e) => e.kind), read.unreadCells, read.unreadSections], [expected, 0, 0]);
    });
  }

  test('the ship.md example table reads with no unread cell', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'ship.md'), 'utf8');
    const example = doc.split('```markdown').map((b) => b.split('```')[0].trim()).find((b) => b.startsWith('## TDD Audit'));
    assert.notEqual(example, undefined);
    const read = auditEntries(example, [{ planId: 'example', anchored: /^[a-z]+\(/ }]);
    assert.deepEqual([read.entries.length, read.unreadCells, read.unreadSections], [5, 0, 0]);
  });

  test('the row vocabulary is closed', () => {
    assert.deepEqual(Object.keys(TDD_ROW_STATUS).sort(), ['FAIL', 'PASS']);
    assert.deepEqual(Object.keys(TDD_UNREAD).sort(), ['AUDIT_INPUT', 'AUDIT_RECORD']);
    assert.deepEqual(Object.keys(TDD_ROW_REASON).sort(), ['GREEN_BEFORE_RED']);
    assert.deepEqual(Object.keys(AUDIT_SKIP_REASON).sort(), ['NO_BIRTH_TIME', 'NO_PLAN_SUBJECT', 'OTHER_RECORDS_UNCHECKED', 'RECORD_OLDER_THAN_PLAN_FILES', 'RECORD_OUTSIDE_PLAN_HISTORY', 'SHALLOW_HISTORY', 'UNREAD_AUDIT_CELL', 'UNREAD_AUDIT_TABLE']);
  });
});
