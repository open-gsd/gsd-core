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
 *   #5354 the `NotEvaluable` row for a plan whose SUMMARY task commits were squashed away. `readBoundedTextEvidence` is tested in gate-evidence.test.cjs.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempGitProject, createTempDir, cleanup } = require('./helpers.cjs');
const { git, w, commit, tddProject, PHASE } = require('./helpers/gate-tdd-git.cjs');
const shell = require('../gsd-core/bin/lib/shell-command-projection.cjs');

const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const {
  evaluateTddReviewCheckpoint, SUMMARY_MAX_BYTES, SUMMARY_REFS_MAX, TDD_DISCARDED, TDD_ROW_REASON, TDD_ROW_STATUS,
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

const plan = (typeLines) => `---\nphase: 1\nplan: 1\n${typeLines}\n---\n# Plan\n`;
function review(dir) {
  const result = evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(dir), args: ['1'] });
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

/** A SUMMARY whose `## Task Commits` lists one row per hash. */
const summaryOf = (hashes) => `# done\n\n## Task Commits\n\n${hashes.map((h, i) => `${i + 1}. **Task ${i + 1}: x** - \`${h}\``).join('\n')}\n`;
const summaryFile = (dir) => path.join(dir, PHASE, '01-01-SUMMARY.md');

/** Squash `feature` onto `base` as one commit on a new `merged` branch. */
function squash(dir, base, subject = 'feat: squashed') {
  git(dir, 'checkout', '-q', '-b', 'merged', base);
  git(dir, 'merge', '--squash', 'feature');
  git(dir, 'commit', '-q', '-m', subject);
}

const run = (dir) => evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(dir), args: ['1'] });

describe('#5354 tdd review checkpoint after a squash', () => {
  /** `subjects` committed on `feature`; `refs` writes their full hashes into the SUMMARY. */
  function fixture(subjects = RG, { refs = true, ...options } = {}) {
    const { dir, base } = tddProject(subjects, options);
    dirs.push(dir);
    if (refs) {
      w(dir, `${PHASE}/01-01-SUMMARY.md`, summaryOf(tasks(dir, base)));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'docs: summary');
    }
    return { dir, base };
  }
  /** Replace the SUMMARY on `feature`, then squash: no listed commit is reachable. */
  function squashWithSummary(dir, base, text) {
    fs.writeFileSync(summaryFile(dir), text);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'docs: summary');
    squash(dir, base);
  }
  const tasks = (dir, base) => git(dir, 'rev-list', '--reverse', `${base}..HEAD`).split('\n');
  const padTo = (text, size) => text + ' '.repeat(size - Buffer.byteLength(text));
  const moveBase = (dir, base, name) => { git(dir, 'checkout', '-q', '-b', name, base); commit(dir, 'moved.txt', 'chore: moved base'); };

  const NOT_EVALUABLE = { status: TDD_ROW_STATUS.NOT_EVALUABLE, reason: TDD_ROW_REASON.SUMMARY_UNREACHABLE, violations: 0, block: false };
  const FAIL = { status: TDD_ROW_STATUS.FAIL, violations: 1 };
  const NAMED = { ...FAIL, discarded: [TDD_DISCARDED.SUMMARY] };
  const SCENARIOS = [
    { name: 'a squashed plan whose SUMMARY task commits are unreachable is not evaluable, not a failure', setup: (d, b) => squash(d, b), expect: { ...NOT_EVALUABLE, outcome: 'advisory' } },
    { name: '7-char SUMMARY ids in a CRLF file are read', setup: (d, b) => squashWithSummary(d, b, summaryOf(tasks(d, b).map((h) => h.slice(0, 7))).replace(/\n/g, '\r\n')), expect: NOT_EVALUABLE },
    { name: 'an absent primary SUMMARY falls through to a later candidate name', setup: (d, b) => { squash(d, b); fs.renameSync(summaryFile(d), path.join(d, PHASE, '01-01-PLAN-SUMMARY.md')); }, expect: NOT_EVALUABLE },
    { name: 'a squash whose title repeats one task subject is still not evaluable', subjects: ['chore: red', 'chore: green'], setup: (d, b) => squash(d, b, 'chore: green'), expect: NOT_EVALUABLE },
    { name: '(control) an existing primary SUMMARY decides over a later candidate name', setup: (d, b) => { squash(d, b); fs.renameSync(summaryFile(d), path.join(d, PHASE, '01-01-PLAN-SUMMARY.md')); w(d, `${PHASE}/01-01-SUMMARY.md`, '# done\n'); }, expect: { ...FAIL, discarded: [] } },
    // A hash git does not know cannot be told from a forged one, so it is no squash evidence.
    { name: 'a SUMMARY id git does not know fails the plan and is named on the row', subjects: ['chore: x'], setup: (d) => w(d, `${PHASE}/01-01-SUMMARY.md`, summaryOf(['d'.repeat(40)])), expect: NAMED },
    { name: 'a squashed-away commit beside an unknown id fails', setup: (d, b) => squashWithSummary(d, b, summaryOf([git(d, 'rev-parse', 'HEAD'), 'd'.repeat(40)])), expect: NAMED },
    { name: '(control) reachable SUMMARY commits are no squash', subjects: ['chore: notes'], expect: { ...FAIL, discarded: [] } },
    { name: '(control) a live plan commit is never overridden by unreachable SUMMARY commits', subjects: ['chore: a'], setup: (d, b) => { squash(d, b); commit(d, 'red.txt', 'test(01-01): red'); }, expect: { ...FAIL, missing: ['GREEN'] } },
    { name: '(control) unscoped commits cherry-picked onto a moved base are a rewrite, not a squash', subjects: ['chore: a', 'chore: b'], setup: (d, b) => { moveBase(d, b, 'rebased'); git(d, 'cherry-pick', `${b}..feature`); }, expect: { ...FAIL, missing: ['RED', 'GREEN'] } },
    // The object store still holds the commits, so only the shallow marker keeps them from reading as squashed.
    { name: 'an incomplete history never reads a commit as squashed, and the row says so', setup: (d, b) => { squash(d, b); w(d, '.git/shallow', `${git(d, 'rev-parse', 'HEAD')}\n`); }, expect: NAMED },
    { name: '(control) a SUMMARY that names no task commit fails with nothing discarded', subjects: ['chore: a'], opts: { refs: false }, setup: (d, b) => squash(d, b), expect: { ...FAIL, discarded: [] } },
    { name: 'a symlinked SUMMARY earns nothing and is named on the row', skip: process.platform === 'win32', setup: (d, b) => { squash(d, b); const real = path.join(d, 'real-summary.md'); fs.renameSync(summaryFile(d), real); fs.symlinkSync(real, summaryFile(d)); }, expect: NAMED },
    { name: '(control) no commits and no SUMMARY fails', subjects: [], opts: { refs: false, summary: false }, expect: FAIL },
    ...[[-1, NOT_EVALUABLE], [0, NOT_EVALUABLE], [1, NAMED]].map(([delta, expect]) => ({
      name: `a SUMMARY of SUMMARY_MAX_BYTES${delta < 0 ? delta : `+${delta}`} bytes reads ${expect.status}`,
      setup: (d, b) => squashWithSummary(d, b, padTo(fs.readFileSync(summaryFile(d), 'utf8'), SUMMARY_MAX_BYTES + delta)), expect,
    })),
    ...[[-1, NOT_EVALUABLE], [0, NOT_EVALUABLE], [1, NAMED]].map(([delta, expect]) => ({
      name: `SUMMARY_REFS_MAX${delta < 0 ? delta : `+${delta}`} task commits read ${expect.status}`,
      subjects: Array.from({ length: SUMMARY_REFS_MAX + delta }, (_, i) => `chore: task ${i + 1}`), setup: (d, b) => squash(d, b), expect,
    })),
  ];
  for (const { name, skip = false, subjects, opts, setup, expect } of SCENARIOS) {
    test(name, { skip }, () => {
      const made = fixture(subjects, opts);
      setup?.(made.dir, made.base);
      const r = run(made.dir);
      const [row] = r.payload.rows;
      assert.equal(row.status, expect.status);
      for (const key of ['missing', 'reason']) if (key in expect) assert.deepEqual(row[key], expect[key]);
      assert.equal(r.payload.violations, expect.violations);
      if (expect.discarded) assert.deepEqual((row.discarded ?? []).map((d) => d.input), expect.discarded);
      for (const key of ['block', 'outcome']) if (key in expect) assert.equal(r[key], expect[key]);
    });
  }

  for (const [lookup, matches] of [
    ['ancestry', (args) => args[0] === 'merge-base'],
    ['history-completeness', (args) => args.includes('--is-shallow-repository')],
    ['subject', (args) => args.includes('--no-walk=unsorted')],
  ]) {
    test(`a timed-out ${lookup} lookup for a SUMMARY commit is a failure, not "squashed"`, (t) => {
      const { dir, base } = fixture();
      squash(dir, base);
      const real = shell.execGit;
      const timedOut = { exitCode: 124, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true };
      t.mock.method(shell, 'execGit', (args, opts) => (matches(args) ? timedOut : real(args, opts)));
      const [row] = run(dir).payload.rows;
      assert.equal(row.status, TDD_ROW_STATUS.FAIL);
      assert.deepEqual(row.discarded?.map((d) => d.input), [TDD_DISCARDED.SUMMARY]);
    });
  }

  test('the row vocabulary is closed', () => {
    assert.deepEqual(Object.keys(TDD_ROW_STATUS).sort(), ['FAIL', 'NOT_EVALUABLE', 'PASS']);
    assert.deepEqual(Object.keys(TDD_ROW_REASON).sort(), ['GREEN_BEFORE_RED', 'SUMMARY_UNREACHABLE']);
    assert.deepEqual(Object.keys(TDD_DISCARDED).sort(), ['SUMMARY']);
  });

  test('a plan squashed away in a planning.sub_repos sub-repo is not evaluable', () => {
    const root = createTempDir('gate-5354-ws-');
    dirs.push(root);
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    git(app, 'init', '-q');
    git(app, 'commit', '-q', '--allow-empty', '-m', 'docs: base');
    const base = git(app, 'rev-parse', 'HEAD');
    git(app, 'checkout', '-q', '-b', 'feature');
    commit(app, 'a.txt', 'chore: red');
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['app'] } }));
    w(root, `${PHASE}/01-01-PLAN.md`, plan('type: tdd'));
    w(root, `${PHASE}/01-01-SUMMARY.md`, summaryOf([git(app, 'rev-parse', 'HEAD')]));
    squash(app, base);
    assert.equal(run(root).payload.rows[0].status, TDD_ROW_STATUS.NOT_EVALUABLE);
  });
});
