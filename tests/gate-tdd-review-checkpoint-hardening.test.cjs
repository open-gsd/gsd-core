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
 *   #5354 the seal (`TDD-REVIEW-SEAL.json`, `--record`), the `NotEvaluable` row for a squashed-away plan,
 *       the SUMMARY task-commit heuristic, hostile seals derived from a valid one, write-path faults. The `ship.md` seal step is tested in gate-tdd-review-checkpoint-hardening.process.test.cjs.
 *       The owners it uses are tested in their own files: `commitReachability` / `commitIsGone` in gate-tdd-review-seal.test.cjs, `isFullSha` in
 *       gate-evaluation-scope.test.cjs, `readSmallRegularFile` strict in capability-ledger.test.cjs and
 *       `isPlainObject` in gate-evidence.test.cjs.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { createTempGitProject, createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { git, w, commit, tddProject, PHASE, SEAL, sha, sealOf } = require('./helpers/gate-tdd-git.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const shell = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { specFor } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { parseNamedArgs } = require('../gsd-core/bin/lib/command-arg-projection.cjs');
// CONTRIBUTING: property tests pin the seed and bound the run count.
const PROPERTY_SEED = 5354;

const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const evidence = require('../gsd-core/bin/lib/gate-evidence.cjs');
const { acquireLock, releaseLock } = require('../gsd-core/bin/lib/capability-lock.cjs');
const { SUMMARY_REFS_MAX, REPO_TEXT_MAX_BYTES, SEAL_FILE, SEAL_WHY, writeSeal } = require('../gsd-core/bin/lib/gate-tdd-review-seal.cjs');
const { GIT_UNANSWERED } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { evaluateTddReviewCheckpoint, TDD_ROW_REASON, TDD_DISCARDED, TDD_NOT_EVALUABLE_WHY, sealReadFailure } = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');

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
// The seal of the RG history of the repo in `d` written from git's own answers, never from the gate's `--record` output (CONTRIBUTING.md: a fixture may not come from the gate's writer).
const sealEntryAt = (d, red, green, tip = git(d, 'rev-parse', 'HEAD')) => ({ red, green, tip, tree: git(d, 'rev-parse', `${tip}^{tree}`), plan: createHash('sha256').update(plan('type: tdd')).digest('hex') });
const gitSealEntry = (d) => sealEntryAt(d, git(d, 'rev-parse', 'HEAD~1'), git(d, 'rev-parse', 'HEAD'));
// A seal whose caller passes an ordered RED/GREEN pair on the tip, with the tree and plan git and the plan file show: only the reachability of RED can make the row fail.
const writeSealOf = (d, red, green) => w(d, SEAL, JSON.stringify({ plans: { '01-01': sealEntryAt(d, red, green) } }));
const writeGitSeal = (d, tamper = (e) => e, repo = d) => w(d, SEAL, JSON.stringify({ plans: { '01-01': tamper(gitSealEntry(repo), repo) } }));

function review(dir) {
  const result = evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(dir), args: ['1'] });
  assert.equal(result.failure, undefined, 'not a usage failure');
  return result.payload;
}

const dirs = [];
afterEach(() => { while (dirs.length) cleanup(dirs.pop()); });

/** A SUMMARY whose `## Task Commits` lists one row per hash. */
const summaryOf = (hashes) => `# done\n\n## Task Commits\n\n${hashes.map((h, i) => `${i + 1}. **Task ${i + 1}: x** - \`${h}\``).join('\n')}\n`;

function cloneDepthOne(src, dest, branch) {
  gitOrThrow(['clone', '-q', '--depth', '1', ...(branch ? ['--branch', branch] : []), pathToFileURL(src).href, dest], { cwd: path.dirname(dest), env: isolatedEnv({ home: src }) });
}

/** Squash `feature` onto `base` as one commit on a new `merged` branch. */
function squash(dir, base, subject = 'feat: squashed') {
  git(dir, 'checkout', '-q', '-b', 'merged', base);
  git(dir, 'merge', '--squash', 'feature');
  git(dir, 'commit', '-q', '-m', subject);
}

const run = (dir, ...args) => evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(dir), args: ['1', ...args] });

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

// `*` and `?` are not valid in a Windows file name, and a symlink or FIFO needs POSIX: those tests are skipped there.
const posixOnly = { skip: process.platform === 'win32' };

describe('H2 the plan id is matched literally in the git --grep pattern', () => {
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

describe('#5354 tdd review checkpoint seal', () => {
  function fixture(subjects, { refs = false, ...options } = {}) {
    const { dir, base } = tddProject(subjects, options);
    dirs.push(dir);
    if (refs) {
      const shas = git(dir, 'rev-list', '--reverse', `${base}..HEAD`).split('\n');
      w(dir, `${PHASE}/01-01-SUMMARY.md`, summaryOf(shas));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'docs: summary');
    }
    return { dir, base };
  }
  function sealCommit(dir) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'docs(01-01): seal');
  }
  function sealThenSquash(dir, base, subject) {
    writeGitSeal(dir);
    sealCommit(dir);
    squash(dir, base, subject);
  }
  function shallowClone(dir, suffix = '', branch) {
    const clone = path.join(path.dirname(dir), `${path.basename(dir)}-shallow${suffix}`);
    dirs.push(clone);
    cloneDepthOne(dir, clone, branch);
    return clone;
  }
  function fullClone(dir, branch) {
    const clone = path.join(path.dirname(dir), `${path.basename(dir)}-full`);
    dirs.push(clone);
    gitOrThrow(['clone', '-q', '--single-branch', '--branch', branch, pathToFileURL(dir).href, clone], { cwd: path.dirname(dir), env: isolatedEnv({ home: dir }) });
    return clone;
  }
  const ghostSummary = (dir) => w(dir, `${PHASE}/01-01-SUMMARY.md`, summaryOf(['d'.repeat(40)]));
  const padTo = (text, size) => text + ' '.repeat(size - Buffer.byteLength(text));
  const PLAN_02 = '---\nphase: 1\nplan: 2\ntype: tdd\n---\n# Plan\n';
  const summaryFile = (dir) => path.join(dir, PHASE, '01-01-SUMMARY.md');
  // The SUMMARY names `hashes`, then the branch is squashed: no listed commit is reachable.
  const abbreviated = (dir, base) => git(dir, 'rev-list', '--reverse', `${base}..HEAD`).split('\n').map((h) => h.slice(0, 7));
  function squashWithSummary(hashes, transform = (text) => text) {
    return (dir, base, title) => {
      w(dir, `${PHASE}/01-01-SUMMARY.md`, transform(summaryOf(hashes)));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'docs: summary');
      squash(dir, base, title);
    };
  }

  // One table, one runner: each case builds a history, `setup` may return another directory to review (a clone, a copy
  // that is no repo), and `expect` names the row the gate must report. Every limit is pinned at limit-1, limit and limit+1.
  const PASS = { status: 'Pass', violations: 0, block: false };
  const SQUASHED = { status: 'NotEvaluable', reason: TDD_ROW_REASON.UNSEALED_SUMMARY_UNREACHABLE, violations: 0, block: false };
  const SCENARIOS = [
    // A record written before a squash survives it, whatever the squash is titled or followed by (#5354).
    { name: 'a sealed plan squashed under a plan-scoped title passes', setup: (d, b) => sealThenSquash(d, b, 'feat(01-01): phase one'), expect: PASS },
    { name: 'a sealed scoped squash followed by fix(01-01): typo still passes', setup: (d, b) => { sealThenSquash(d, b, 'feat(01-01): phase one'); commit(d, 'typo.txt', 'fix(01-01): typo'); }, expect: PASS },
    { name: 'a sealed plan squashed with a test(01-01): squash title still passes', setup: (d, b) => sealThenSquash(d, b, 'test(01-01): phase one'), expect: PASS },
    { name: 'a sealed plan squashed with a later test(01-01): commit still passes', setup: (d, b) => { sealThenSquash(d, b, 'feat(01-01): phase one'); commit(d, 'after.txt', 'test(01-01): add case'); }, expect: PASS },
    // The squash is told by the seal's RED no longer being reachable: a reachable one, or none sealed, credits nothing.
    { name: '(control) a seal whose RED is still reachable credits nothing: live commits that lack GREEN fail', subjects: ['test(01-01): red'], opts: { summary: false }, setup: (d) => writeSealOf(d, git(d, 'rev-parse', 'HEAD~1'), git(d, 'rev-parse', 'HEAD')), expect: { status: 'FAIL', missing: ['GREEN'] } },
    { name: '(control) a plan without a live RED whose seal names reachable commits credits nothing', subjects: ['chore: x'], opts: { summary: false }, setup: (d) => writeSealOf(d, git(d, 'rev-parse', 'HEAD~1'), git(d, 'rev-parse', 'HEAD')), expect: { status: 'FAIL', missing: ['RED', 'GREEN'] } },
    { name: '(control) a scoped squash title without a seal fails (live plan commit, nothing sealed)', opts: { refs: true }, setup: (d, b) => squash(d, b, 'feat(01-01): squashed'), expect: { status: 'FAIL', missing: ['RED'] } },
    // No seal, task commits gone: not evaluable, never a failure.
    { name: 'no record and no reachable commits but a SUMMARY is not evaluable, not a failure', opts: { refs: true }, setup: (d, b) => squash(d, b), expect: { ...SQUASHED, outcome: 'advisory' } },
    // A hash git does not know cannot be told from a forged one, so it is no squash evidence: the plan fails.
    { name: '(control) fabricated SUMMARY ids (no such object) fail: a hash git never saw is no squash evidence', subjects: ['chore: x'], setup: (d) => ghostSummary(d), expect: { status: 'FAIL' } },
    { name: 'a SUMMARY naming a hash git does not know is named on the row', subjects: ['chore: x'], setup: (d) => ghostSummary(d), expect: { status: 'FAIL', discarded: [TDD_DISCARDED.SUMMARY] } },
    // The SUMMARY id grammar (extractTaskCommitRefs): 7 to 40 lowercase hex in backticks, CRLF lines allowed.
    { name: 'a 7-char SUMMARY id of a squashed-away commit is not evaluable', opts: { refs: true }, setup: (d, b) => squashWithSummary(abbreviated(d, b))(d, b), expect: SQUASHED },
    { name: '(control) a SUMMARY that lists a squashed-away commit and an unknown id fails', subjects: ['chore: red', 'chore: green'], setup: (d, b) => { const squashed = git(d, 'rev-parse', 'HEAD'); squashWithSummary([squashed, 'd'.repeat(40)])(d, b, 'chore: green'); }, expect: { status: 'FAIL', violations: 1 } },
    { name: '(control) a 7-char SUMMARY id git does not know fails', subjects: ['chore: x'], setup: (d) => w(d, `${PHASE}/01-01-SUMMARY.md`, summaryOf(['abcdef0'])), expect: { status: 'FAIL' } },
    ...[['6-hex', (h) => h.slice(0, 6)], ['uppercase', (h) => h.toUpperCase()]].map(([label, shape]) => ({
      name: `(control) a ${label} SUMMARY id of a squashed-away commit lists no hash, so the plan fails`, subjects: ['chore: x'],
      setup: (d, b) => squashWithSummary([shape(git(d, 'rev-parse', 'HEAD'))])(d, b), expect: { status: 'FAIL' },
    })),
    { name: 'a SUMMARY with CRLF line endings is read like one with LF', opts: { refs: true }, setup: (d, b) => { squashWithSummary(abbreviated(d, b), (t) => t.replace(/\n/g, '\r\n'))(d, b); }, expect: SQUASHED },
    { name: 'a squash whose title repeats one task subject is still not evaluable', subjects: ['chore: red', 'chore: green'], opts: { refs: true }, setup: (d, b) => squash(d, b, 'chore: green'), expect: { status: 'NotEvaluable', violations: 0 } },
    {
      name: 'a plan with one task rewritten and one gone is not evaluable, not a rewrite',
      subjects: ['chore: red', 'chore: green'], opts: { refs: true },
      setup: (d, b) => {
        git(d, 'checkout', '-b', 'partial', b);
        w(d, 'f0.txt', 'different content'); // same content and parent would reproduce the original sha
        git(d, 'add', '-A');
        git(d, 'commit', '-m', 'chore: red');
        git(d, 'checkout', 'feature', '--', `${PHASE}/01-01-SUMMARY.md`);
        git(d, 'commit', '-m', 'docs: summary');
      },
      expect: { status: 'NotEvaluable', violations: 0 },
    },
    { name: 'an absent primary SUMMARY falls through to a later candidate name that holds the task commits', opts: { refs: true }, setup: (d, b) => { squash(d, b); fs.renameSync(summaryFile(d), path.join(d, PHASE, '01-01-PLAN-SUMMARY.md')); }, expect: { status: 'NotEvaluable' } },
    { name: 'a seal holding only a sibling plan entry does not rule out not evaluable', opts: { refs: true }, setup: (d, b) => { squash(d, b); w(d, SEAL, JSON.stringify({ plans: { '01-99': { red: sha('a'), green: sha('b') } } })); }, expect: { status: 'NotEvaluable' } },
    // A seal entry that credits nothing, or a live commit, makes the plan an ordinary failure.
    { name: '(control) a seal entry that credits nothing (red equal to green) still rules out not evaluable', opts: { refs: true }, setup: (d, b) => { squash(d, b); w(d, SEAL, sealOf(sha('a'), sha('a'))); }, expect: { status: 'FAIL' } },
    { name: '(control) a seal with two distinct non-hex values credits nothing, and its entry rules out not evaluable', opts: { refs: true }, setup: (d, b) => { squash(d, b); w(d, SEAL, sealOf('zz', 'yy')); }, expect: { status: 'FAIL', missing: ['RED', 'GREEN'], violations: 1 } },
    { name: '(control) a seal with only red does not make the plan not evaluable', opts: { refs: true }, setup: (d, b) => { w(d, SEAL, JSON.stringify({ plans: { '01-01': { red: sha('a') } } })); git(d, 'add', '-A'); git(d, 'commit', '-m', 'seal'); squash(d, b); }, expect: { status: 'FAIL' } },
    { name: '(control) a plan with reachable commits lacking test()/feat() still fails', subjects: ['docs(01-01): notes'], opts: { summary: false }, expect: { status: 'FAIL', missing: ['RED', 'GREEN'], violations: 1, block: true } },
    { name: '(control) no commits, no SUMMARY, no seal still fails', subjects: [], opts: { summary: false }, expect: { status: 'FAIL', violations: 1 } },
    { name: '(control) a plan with only a docs commit and a SUMMARY naming a nonexistent id fails (live plan commit)', subjects: ['docs(01-01): notes'], setup: (d) => ghostSummary(d), expect: { status: 'FAIL', missing: ['RED', 'GREEN'] } },
    { name: '(control) a live RED and a SUMMARY naming a nonexistent id fails missing GREEN (live evidence is never overridden)', subjects: ['test(01-01): red'], setup: (d) => ghostSummary(d), expect: { status: 'FAIL', missing: ['GREEN'] } },
    { name: '(control) an un-squashed plan whose SUMMARY hashes are reachable and has no test() fails', subjects: ['docs(01-01): notes'], opts: { refs: true }, expect: { status: 'FAIL', block: true } },
    {
      name: '(control) unscoped commits cherry-picked onto a moved base are a rewrite, not a squash: FAIL',
      subjects: ['chore: a', 'chore: b'], opts: { refs: true },
      setup: (d, b) => { git(d, 'checkout', '-b', 'rebased', b); commit(d, 'moved.txt', 'chore: moved base'); git(d, 'cherry-pick', `${b}..feature`); },
      expect: { status: 'FAIL', missing: ['RED', 'GREEN'] },
    },
    {
      name: '(control) a rebased plan whose SUMMARY hashes are unreachable but whose commits are still reachable fails, not evaluable',
      subjects: ['docs(01-01): notes'], opts: { refs: true },
      setup: (d, b) => {
        git(d, 'checkout', '-b', 'rebased', b);
        commit(d, 'f0.txt', 'docs(01-01): notes');
        w(d, 'f0.txt', 'different content');
        git(d, 'add', '-A');
        git(d, 'commit', '--amend', '-m', 'docs(01-01): notes');
        git(d, 'checkout', 'feature', '--', `${PHASE}/01-01-SUMMARY.md`);
        git(d, 'commit', '-m', 'docs: summary');
      },
      expect: { status: 'FAIL', violations: 1 },
    },
    { name: '(control) a dependent plan feat() does not mask a missing RED', subjects: ['feat(01-02): green'], opts: { summary: false }, setup: (d) => w(d, `${PHASE}/01-02-PLAN.md`, '---\nphase: 1\nplan: 2\ntype: execute\ndepends_on: [01-01]\n---\n'), expect: { status: 'FAIL', missing: ['RED'] } },
    // The primary SUMMARY is unreadable, so a later candidate name must not turn the plan into NotEvaluable (execute-mvp-tdd.md: ordinary failure).
    ...[
      ['symlinked', true, (d) => { const real = path.join(d, 'real-summary.md'); fs.renameSync(summaryFile(d), real); fs.symlinkSync(real, summaryFile(d)); }],
      ['oversized', false, (d) => fs.writeFileSync(summaryFile(d), padTo(fs.readFileSync(summaryFile(d), 'utf8'), REPO_TEXT_MAX_BYTES + 1))],
    ].map(([label, posix, damage]) => ({
      name: `(control) a ${label} primary SUMMARY fails even when a later candidate name holds task commits`, posix, opts: { refs: true },
      setup: (d, b) => { squash(d, b); fs.copyFileSync(summaryFile(d), path.join(d, PHASE, '01-01-PLAN-SUMMARY.md')); damage(d); },
      expect: { status: 'FAIL' },
    })),
    { name: '(control) a seal entry with red equal to green and no commits or SUMMARY is ignored', subjects: [], opts: { summary: false }, setup: (d) => w(d, SEAL, sealOf(sha('a'), sha('a'))), expect: { status: 'FAIL' } },
    // A shallow clone cannot tell a squash from an un-squashed skipper; outside a repository nothing can be told.
    {
      name: '(control) a sealed pair with red equal to green in a shallow clone is a failure, not "sealed_shallow_history"',
      setup: (d, b) => { squash(d, b); w(d, SEAL, sealOf(sha('a'), sha('a'))); git(d, 'add', '-A'); git(d, 'commit', '-m', 'docs: seal'); return shallowClone(d, '-equal', 'merged'); },
      expect: { status: 'FAIL', missing: ['RED', 'GREEN'] },
    },
    { name: '(control) a shallow clone does not read an absent seal RED as squashed: a live RED without GREEN still fails', subjects: ['test(01-01): red'], setup: (d) => { const clone = shallowClone(d); writeSealOf(clone, sha('a'), sha('b')); return clone; }, expect: { status: 'FAIL', missing: ['GREEN'] } },
    { name: 'a sealed squashed plan in a shallow clone is not evaluable, not a failure', setup: (d, b) => { sealThenSquash(d, b); return shallowClone(d, '-sealed', 'merged'); }, expect: { status: 'NotEvaluable', reason: TDD_ROW_REASON.SEALED_SHALLOW_HISTORY, block: false } },
    { name: '(control) a shallow clone cannot tell squashed from un-squashed: an un-squashed skipper still FAILs', subjects: ['docs(01-01): notes'], opts: { refs: true }, setup: (d) => shallowClone(d), expect: { status: 'FAIL', block: true } },
    {
      name: '(control) outside a git repository an un-squashed skipper still FAILs',
      subjects: ['docs(01-01): notes'], opts: { refs: true },
      setup: (d) => { const bare = path.join(path.dirname(d), `${path.basename(d)}-nogit`); fs.cpSync(path.join(d, '.planning'), path.join(bare, '.planning'), { recursive: true }); dirs.push(bare); return bare; },
      expect: { status: 'FAIL' },
    },
    // Limits: the SUMMARY text, the seal text, the SUMMARY hash count (each distinct hash costs git spawns) and the sealed hash shape.
    ...[['limit-1', REPO_TEXT_MAX_BYTES - 1, 'NotEvaluable'], ['limit', REPO_TEXT_MAX_BYTES, 'NotEvaluable'], ['limit+1', REPO_TEXT_MAX_BYTES + 1, 'FAIL']].map(([label, size, status]) => ({
      // The Task Commits section comes first so an unread SUMMARY (FAIL) is told from a read one (NotEvaluable).
      name: `${status === 'FAIL' ? '(control) ' : ''}a SUMMARY at ${label} bytes is ${status === 'FAIL' ? 'not read (no task commits)' : 'still read'}`,
      opts: { refs: true },
      setup: (d, b) => { squash(d, b); fs.writeFileSync(summaryFile(d), padTo(fs.readFileSync(summaryFile(d), 'utf8'), size)); },
      expect: { status },
    })),
    // The recorded seal, padded with blanks to the size under test (JSON allows them), then the squash.
    ...[['limit-1', REPO_TEXT_MAX_BYTES - 1, 'Pass'], ['limit', REPO_TEXT_MAX_BYTES, 'Pass'], ['limit+1', REPO_TEXT_MAX_BYTES + 1, undefined]].map(([label, size, status]) => ({
      name: `seal size ${label} (${size} bytes) -> ${status ?? 'unreadable'}`,
      setup: (d, b) => { writeGitSeal(d); fs.writeFileSync(path.join(d, SEAL), padTo(fs.readFileSync(path.join(d, SEAL), 'utf8'), size)); sealCommit(d); squash(d, b); },
      expect: status ? { status } : { outcome: 'unreadable' },
    })),
    // The cap alone bounds the id lists of the three `git log` calls of the subject check, so the limit must pass through them and limit+1 must fail, with ids git knows (unknown ids fail without the cap).
    ...[['limit-1', SUMMARY_REFS_MAX - 1, 'NotEvaluable'], ['limit', SUMMARY_REFS_MAX, 'NotEvaluable'], ['limit+1', SUMMARY_REFS_MAX + 1, 'FAIL']].map(([label, count, status]) => ({
      name: `${status === 'FAIL' ? '(control) ' : ''}SUMMARY with ${label} (${count}) real task commits that a squash dropped -> ${status}`,
      subjects: Array.from({ length: count }, (_, i) => `chore: task ${i + 1}`), opts: { refs: true }, setup: (d, b) => squash(d, b), expect: { status },
    })),
    { name: 'a duplicated SUMMARY hash counts once against the cap', setup: (d, b) => squashWithSummary(Array.from({ length: SUMMARY_REFS_MAX + 1 }, () => git(d, 'rev-parse', 'HEAD')))(d, b), expect: { status: 'NotEvaluable' } },
    // A seal binds to real commits: an entry that names them in another shape credits nothing, and neither does a recorded seal that no longer fits the repo.
    ...[
      ['RED is cut to 39 hex', (seal) => ({ ...seal, red: seal.red.slice(0, 39) })],
      ['RED is written in uppercase', (seal) => ({ ...seal, red: seal.red.toUpperCase() })],
      ['RED is a hash git does not know', (seal) => ({ ...seal, red: sha('a') })],
      ['the tree of the tip differs', (seal, d) => ({ ...seal, tree: git(d, 'rev-parse', 'HEAD~1^{tree}') })],
      ['the plan file differs from its digest', (seal) => ({ ...seal, plan: sha('e') })],
      ['RED does not precede GREEN', (seal) => ({ ...seal, red: seal.green, green: seal.red })],
      ['the tip is not a commit git knows', (seal) => ({ ...seal, tip: sha('c') })],
    ].map(([label, tamper]) => ({
      name: `(control) a recorded seal fails once ${label}`,
      setup: (d, b) => {
        writeGitSeal(d, tamper);
        sealCommit(d);
        squash(d, b);
      },
      expect: { status: 'FAIL', missing: ['RED', 'GREEN'] },
    })),
    // ADR-3473: the row names each piece of evidence it did not use.
    { name: 'a refused seal entry is named on the row', setup: (d, b) => { squash(d, b); w(d, SEAL, sealOf(sha('a'), sha('a'))); }, expect: { status: 'FAIL', discarded: [TDD_DISCARDED.SEAL_ENTRY] } },
    { name: 'a SUMMARY over the commit cap is named on the row', subjects: Array.from({ length: SUMMARY_REFS_MAX + 1 }, (_, i) => `chore: task ${i + 1}`), opts: { refs: true }, setup: (d, b) => squash(d, b), expect: { status: 'FAIL', discarded: [TDD_DISCARDED.SUMMARY] } },
    { name: 'an unreadable SUMMARY is named on the row', opts: { refs: true }, setup: (d, b) => { squash(d, b); fs.writeFileSync(summaryFile(d), padTo(fs.readFileSync(summaryFile(d), 'utf8'), REPO_TEXT_MAX_BYTES + 1)); }, expect: { status: 'FAIL', discarded: [TDD_DISCARDED.SUMMARY] } },
    { name: '(control) a recorded seal fails once the plan file is edited after --record', setup: (d, b) => { writeGitSeal(d); sealCommit(d); squash(d, b); w(d, `${PHASE}/01-01-PLAN.md`, plan('type: tdd\n# edited')); git(d, 'add', '-A'); git(d, 'commit', '-m', 'docs: edit plan'); }, expect: { status: 'FAIL', missing: ['RED', 'GREEN'] } },
    { name: '(control) a recorded seal in a full clone that never fetched its commits fails: an unknown hash is no credit', setup: (d, b) => { writeGitSeal(d); sealCommit(d); squash(d, b); return fullClone(d, 'merged'); }, expect: { status: 'FAIL', missing: ['RED', 'GREEN'] } },
  ];
  for (const { name, posix, subjects = RG, opts, setup, expect } of SCENARIOS) {
    test(name, posix ? posixOnly : {}, () => {
      const made = fixture(subjects, opts);
      const r = run(setup?.(made.dir, made.base) ?? made.dir);
      assert.equal(r.payload.rows[0]?.status, expect.status);
      for (const key of ['missing', 'reason']) if (key in expect) assert.deepEqual(r.payload.rows[0][key], expect[key]);
      if ('violations' in expect) assert.equal(r.payload.violations, expect.violations);
      if (expect.discarded) assert.deepEqual(r.payload.rows[0].discarded?.map((d) => d.input), expect.discarded);
      for (const key of ['block', 'outcome']) if (key in expect) assert.equal(r[key], expect[key]);
    });
  }

  // A git call that gives no answer is not "squashed": the plan stays an ordinary failure.
  const GIT_NO_ANSWER = { exitCode: 128, stdout: '', stderr: 'fatal', signal: null, error: null, timedOut: false };
  function failGit(t, matches, result) {
    const real = shell.execGit;
    t.mock.method(shell, 'execGit', (args, opts) => (matches(args) ? result : real(args, opts)));
  }

  test('a timed-out ancestry lookup for a SUMMARY commit is a failure, not "squashed" (#5354)', (t) => {
    const { dir, base } = fixture(RG, { refs: true });
    squash(dir, base);
    failGit(t, (args) => args[0] === 'merge-base', { ...GIT_NO_ANSWER, exitCode: 1, signal: 'SIGTERM', timedOut: true });
    const r = run(dir);
    assert.equal(r.payload.rows[0].status, 'FAIL');
    assert.equal(r.payload.violations, 1);
    assert.deepEqual(r.payload.rows[0].discarded?.map((d) => d.input), [TDD_DISCARDED.SUMMARY]);
  });

  for (const [name, unanswered, why] of [
    ['its RED lookup', () => true, SEAL_WHY.ANCESTRY_UNANSWERED],
    ['its commit order', (args, red, green) => args.includes(red) && args.includes(green), GIT_UNANSWERED],
  ]) {
    test(`a seal whose ${name.slice(4)} git cannot answer says so`, (t) => {
      const { dir, base } = fixture(RG);
      run(dir, '--record');
      const { red, green } = JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01'];
      sealCommit(dir);
      squash(dir, base);
      failGit(t, (args) => args[0] === 'merge-base' && unanswered(args, red, green), { ...GIT_NO_ANSWER, exitCode: 124, timedOut: true });
      assert.equal(run(dir).payload.rows[0].discarded?.find((d) => d.input === TDD_DISCARDED.SEAL_ENTRY)?.why, why);
    });
  }

  test('--record writes a new entry when the plan changed or the sealed tip left HEAD', () => {
    const { dir } = fixture(RG);
    commit(dir, 'tip.txt', 'chore: first tip');
    run(dir, '--record');
    const entry = () => JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01'];
    const first = entry();
    fs.appendFileSync(path.join(dir, PHASE, '01-01-PLAN.md'), 'more\n');
    run(dir, '--record');
    assert.notEqual(entry().plan, first.plan);
    git(dir, 'reset', '-q', '--hard', 'HEAD~1');
    commit(dir, 'other.txt', 'chore: second tip');
    w(dir, SEAL, JSON.stringify({ plans: { '01-01': first } }));
    run(dir, '--record');
    assert.equal(entry().tip, git(dir, 'rev-parse', 'HEAD'));
  });

  test('--record replaces an entry that holds for another GREEN', () => {
    const { dir } = fixture(RG);
    const red = git(dir, 'rev-parse', 'HEAD~1');
    const green = git(dir, 'rev-parse', 'HEAD');
    commit(dir, 'later.txt', 'chore: later');
    writeSealOf(dir, red, git(dir, 'rev-parse', 'HEAD'));
    run(dir, '--record');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01'].green, green);
  });

  test('--record names the pair of the only dependent when git cannot order it', (t) => {
    const { dir } = fixture(['test(01-01): red', 'feat(01-02): first']);
    w(dir, `${PHASE}/01-02-PLAN.md`, '---\nphase: 1\nplan: 2\ntype: execute\ndepends_on: [01-01]\n---\n');
    failGit(t, (args) => args[0] === 'merge-base', { ...GIT_NO_ANSWER, exitCode: 124, timedOut: true });
    assert.deepEqual(run(dir, '--record').payload.rows[0].discarded?.map((d) => d.input), [TDD_DISCARDED.SEAL_PAIR]);
  });

  test('--record seals a dependent pair git can order when an earlier dependent has none', (t) => {
    const { dir } = fixture(['test(01-01): red', 'feat(01-02): first', 'feat(01-03): second']);
    for (const n of ['02', '03']) w(dir, `${PHASE}/01-${n}-PLAN.md`, `---\nphase: 1\nplan: ${Number(n)}\ntype: execute\ndepends_on: [01-01]\n---\n`);
    const first = git(dir, 'rev-parse', 'HEAD~1');
    const second = git(dir, 'rev-parse', 'HEAD');
    failGit(t, (args) => args[0] === 'merge-base' && args.includes(first), { ...GIT_NO_ANSWER, exitCode: 124, timedOut: true });
    run(dir, '--record');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01'].green, second);
  });

  test('(control) a subject listing git cannot deliver is a failure, not "squashed" (#5354)', (t) => {
    const { dir, base } = fixture(RG, { refs: true });
    squash(dir, base);
    failGit(t, (args) => args[0] === 'log' && args.includes('--no-walk=unsorted') && args.some((a) => a.includes('%s')), GIT_NO_ANSWER);
    const r = run(dir);
    assert.equal(r.payload.rows[0].status, 'FAIL');
    assert.equal(r.payload.violations, 1);
  });

  test('(control) a HEAD listing that overflows its byte cap is a failure, not "squashed" (#5354)', (t) => {
    const { dir, base } = fixture(RG, { refs: true });
    squash(dir, base);
    // Git reports a byte-cap overflow as a failed call; only the listing of HEAD's commits not in the ids hits it.
    failGit(t, (args) => args[0] === 'log' && args.includes('HEAD') && args.includes('--not'), { ...GIT_NO_ANSWER, error: Object.assign(new Error('maxBuffer exceeded'), { code: 'ENOBUFS' }) });
    const r = run(dir);
    assert.equal(r.payload.rows[0].status, 'FAIL');
    assert.equal(r.payload.violations, 1);
  });

  test('--record seals a plan file over the text cap, and the seal credits the squashed plan', () => {
    const { dir, base } = fixture(RG);
    w(dir, `${PHASE}/01-01-PLAN.md`, padTo(plan('type: tdd'), REPO_TEXT_MAX_BYTES + 1));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'docs: long plan');
    assert.equal(run(dir, '--record').payload.violations, 0);
    sealCommit(dir);
    squash(dir, base);
    assert.equal(run(dir).payload.rows[0].status, 'Pass');
  });

  test('two plans in one run each report their unreachable summary commits', () => {
    const { dir, base } = fixture(RG, { refs: true });
    w(dir, `${PHASE}/01-02-PLAN.md`, PLAN_02);
    w(dir, `${PHASE}/01-02-SUMMARY.md`, fs.readFileSync(summaryFile(dir), 'utf8'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'docs: second plan');
    squash(dir, base);
    const rows = run(dir).payload.rows;
    assert.deepEqual(rows.map((r) => r.reason), [TDD_ROW_REASON.UNSEALED_SUMMARY_UNREACHABLE, TDD_ROW_REASON.UNSEALED_SUMMARY_UNREACHABLE]);
  });

  test('--record after a test(01-01): squash writes the sealed RED back, so the next run still passes (#5354)', () => {
    const { dir, base } = fixture(RG);
    run(dir, '--record');
    const sealed = fs.readFileSync(path.join(dir, SEAL), 'utf8');
    sealCommit(dir);
    squash(dir, base, 'test(01-01): phase one');
    commit(dir, 'later.txt', 'test(01-01): add case');
    assert.equal(run(dir, '--record').payload.rows[0].status, 'Pass');
    assert.equal(fs.readFileSync(path.join(dir, SEAL), 'utf8'), sealed);
    assert.equal(run(dir).payload.rows[0].status, 'Pass');
  });

  test('a shallow marker over a warm object store does not make an existing seal commit gone (#5354)', () => {
    const { dir, base } = fixture(RG);
    sealThenSquash(dir, base);
    assert.equal(run(dir).payload.rows[0].status, 'Pass');
    w(dir, '.git/shallow', `${git(dir, 'rev-parse', 'HEAD')}\n`);
    assert.equal(run(dir).payload.rows[0].status, 'NotEvaluable');
  });

  test('the row reasons are a locked set, and every NotEvaluable reason has report text', () => {
    assert.deepEqual(Object.keys(TDD_ROW_REASON).sort(), ['GREEN_BEFORE_RED', 'SEALED_SHALLOW_HISTORY', 'UNSEALED_SUMMARY_UNREACHABLE']);
    assert.deepEqual(Object.keys(TDD_DISCARDED).sort(), ['SEAL_ENTRY', 'SEAL_PAIR', 'SUMMARY']);
    assert.deepEqual(Object.keys(SEAL_WHY).sort(), ['ANCESTRY_UNANSWERED', 'LOCK']);
    const notEvaluable = Object.values(TDD_ROW_REASON).filter((r) => r !== TDD_ROW_REASON.GREEN_BEFORE_RED).sort();
    assert.deepEqual(Object.keys(TDD_NOT_EVALUABLE_WHY).sort(), notEvaluable);
    for (const text of Object.values(TDD_NOT_EVALUABLE_WHY)) assert.ok(typeof text === 'string' && text.length > 0);
  });

  // --record: what it writes and what it keeps.
  test('(control) --record writes nothing when no plan passes', () => {
    const { dir } = fixture(['test(01-01): red']);
    const r = run(dir, '--record');
    assert.equal(r.payload.violations, 1);
    assert.equal(fs.existsSync(path.join(dir, SEAL)), false);
  });

  // Negative input matrix (CONTRIBUTING.md:876 CLI rules): each malformed call yields its specific verdict; a usage failure carries a message with no stack and runs no git command.
  const NEGATIVE_INPUT = [
    ['duplicate unknown flag', ['1', '--bogus', '--bogus'], { code: 'usage' }],
    ['repeated --record', ['9', '--record', '--record'], { outcome: 'skip' }],
    ['very long phase', ['9'.repeat(10240)], { outcome: 'skip' }],
    ['unicode phase', ['é中'], { outcome: 'skip' }],
    ['quote, backtick and && phase', ['1"\'`&&id'], { outcome: 'pass' }],
    ['missing phase', ['--record'], { code: 'usage' }],
    ['flag-like phase', ['--record', '1'], { code: 'usage' }],
    ['flag-like value', ['--name', '--weird'], { code: 'usage' }],
    ['unknown flag', ['1', '--bogus'], { code: 'usage' }],
    ['extra positional', ['1', 'extra'], { code: 'usage' }],
    ['conflicting flags', ['1', '--record', '--record=1'], { code: 'usage' }],
    ['malformed assignment', ['1', '--record=1'], { code: 'usage' }],
    ['double-equals assignment', ['1', '--record==1'], { code: 'usage' }],
    ['empty assignment', ['1', '--record='], { code: 'usage' }],
    ['(control) empty phase, refused on origin/next too', [''], { code: 'sdk_missing_arg' }],
    ['whitespace phase', ['  '], { outcome: 'skip' }],
    ['shell metacharacters', ['1;$(touch pwned)'], { outcome: 'pass' }],
  ];
  for (const [name, args, want] of NEGATIVE_INPUT) {
    test(`check tdd.review-checkpoint negative input: ${name}`, (t) => {
      const { dir } = fixture(RG);
      const ctx = resolveProjectContext(dir);
      const spy = t.mock.method(shell, 'execGit');
      const r = evaluateTddReviewCheckpoint({ ctx, args });
      assert.equal(want.code ? r.failure.code : r.outcome, want.code || want.outcome);
      assert.equal(fs.existsSync(path.join(dir, SEAL)), false);
      assert.equal(fs.existsSync(path.join(dir, 'pwned')), false, 'no argument reached a shell');
      if (want.code) {
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(typeof r.failure.message, 'string');
        assert.deepEqual(Object.keys(r.failure).sort(), ['code', 'message']);
      }
    });
  }

  // ADR-4909 item 5: the flag surface is the registry's; `--record=...` is rejected by the seam, not by a handler filter.
  test('the registry spec of check tdd-review-checkpoint rejects --record=1 and accepts --record', () => {
    const spec = specFor('check.tdd-review-checkpoint');
    assert.equal(parseNamedArgs(['check', 'tdd-review-checkpoint', '1', '--record=1'], spec).ok, false);
    assert.deepEqual(parseNamedArgs(['check', 'tdd-review-checkpoint', '1', '--record'], spec), { ok: true, data: { record: true } });
  });

  test('--record seals the passing plans even when a sibling plan fails', () => {
    const { dir } = fixture(RG);
    w(dir, `${PHASE}/01-02-PLAN.md`, PLAN_02);
    const r = run(dir, '--record');
    assert.equal(r.payload.violations, 1);
    const { plans } = JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8'));
    assert.ok(plans['01-01']);
    assert.equal(plans['01-02'], undefined);
  });

  test('--record seals the first test(01-01): commit and the feat(01-01): commit when a later test(01-01): commit follows the feat', () => {
    const { dir } = fixture([...RG, 'test(01-01): add case']);
    run(dir, '--record');
    const entry = JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01'];
    assert.equal(entry.red, git(dir, 'rev-parse', 'HEAD~2'));
    assert.equal(entry.green, git(dir, 'rev-parse', 'HEAD~1'));
  });

  test('a repeated --record after the seal commit leaves the seal byte for byte', () => {
    const { dir } = fixture(RG);
    run(dir, '--record');
    const first = fs.readFileSync(path.join(dir, SEAL), 'utf8');
    sealCommit(dir);
    run(dir, '--record');
    assert.equal(fs.readFileSync(path.join(dir, SEAL), 'utf8'), first);
  });

  test('a seal tree git cannot read is reported with the git cause, not as a mismatch', (t) => {
    const { dir, base } = fixture(RG);
    run(dir, '--record');
    sealCommit(dir);
    squash(dir, base);
    failGit(t, (args) => args.some((a) => a.endsWith('^{tree}')), GIT_NO_ANSWER);
    const why = run(dir).payload.rows[0].discarded?.find((d) => d.input === TDD_DISCARDED.SEAL_ENTRY)?.why;
    assert.equal(why, GIT_UNANSWERED);
  });

  test('--record keeps seal entries of other plans', () => {
    const { dir } = fixture(RG);
    w(dir, SEAL, JSON.stringify({ plans: { '01-99': { red: sha('b'), green: sha('c') } } }));
    run(dir, '--record');
    const plans = JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans;
    assert.deepEqual(Object.keys(plans).sort(), ['01-01', '01-99']);
  });

  test('--record under a lock another run holds writes nothing and reports unreadable, never an unlocked write (#5354)', (t) => {
    const { dir } = fixture(RG);
    const lock = acquireLock(path.join(dir, `${SEAL}.lock`));
    assert.ok(lock, 'the test holds the lock');
    t.after(() => releaseLock(lock));
    const r = run(dir, '--record');
    assert.equal(r.outcome, 'unreadable');
    assert.equal(fs.existsSync(path.join(dir, SEAL)), false);
  });

  test('--record seals a plan in a phase directory whose name has a space and a non-ASCII letter', () => {
    const { dir } = fixture(RG);
    const odd = '.planning/phases/01-ünï phase';
    fs.renameSync(path.join(dir, PHASE), path.join(dir, odd));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'docs: rename phase dir');
    assert.equal(run(dir, '--record').payload.violations, 0);
    const seal = JSON.parse(fs.readFileSync(path.join(dir, odd, SEAL_FILE), 'utf8'));
    assert.match(seal.plans['01-01'].red, /^[0-9a-f]{40}$/);
  });

  // A seal refused on read or at --record: the gate reports one typed `unreadable` entry and touches nothing it refused.
  function outsideOf(dir, content) {
    const outside = path.join(dir, 'outside.json');
    fs.writeFileSync(outside, content);
    return outside;
  }
  const REFUSED = [
    { name: 'a symlinked seal is refused and its target is never written', posix: true, args: ['--record'], make: (t, dir) => fs.symlinkSync(outsideOf(dir, 'untouched'), path.join(dir, SEAL)), after: (dir) => assert.equal(fs.readFileSync(path.join(dir, 'outside.json'), 'utf8'), 'untouched') },
    { name: 'a symlinked seal credits nothing on read', posix: true, make: (t, dir) => fs.symlinkSync(outsideOf(dir, sealOf(sha('a'), sha('b'))), path.join(dir, SEAL)) },
    {
      name: 'a symlinked seal is refused at open even if lstat is made to lie (no check-to-read window)', posix: true,
      make: (t, dir) => { const outside = outsideOf(dir, sealOf(sha('a'), sha('b'))); fs.symlinkSync(outside, path.join(dir, SEAL)); t.mock.method(fs, 'lstatSync', () => fs.statSync(outside)); },
    },
    { name: 'a dangling symlink at the seal path is refused and its target is never created', posix: true, args: ['--record'], make: (t, dir) => fs.symlinkSync(path.join(dir, 'not-there.json'), path.join(dir, SEAL)), after: (dir) => assert.equal(fs.existsSync(path.join(dir, 'not-there.json')), false) },
    {
      name: '--record refuses a phase directory under a symlinked `phases` that leaves the project and writes nothing there', posix: true, args: ['--record'],
      make: (t, dir) => {
        const outside = createTempDir('gate-5354-outside-');
        dirs.push(outside);
        const phases = path.join(dir, '.planning', 'phases');
        fs.cpSync(phases, outside, { recursive: true });
        cleanup(phases);
        fs.symlinkSync(outside, phases);
        t.outside = path.join(outside, '01-x');
      },
      after: (dir, r, t) => {
        assert.equal(fs.existsSync(path.join(t.outside, SEAL_FILE)), false);
        assert.deepEqual(fs.readdirSync(t.outside).filter((n) => n.includes('.tmp')), []);
        assert.equal(run(dir).payload.rows[0].status, 'Pass', 'positive control: the review reads the plan through the link');
      },
    },
    {
      name: 'an unreadable plan whose name holds ESC is listed escaped', posix: true,
      make: (t, dir) => fs.mkdirSync(path.join(dir, '.planning', 'phases', '01-x', '01-09-\u001b[31m-PLAN.md')),
      after: (dir, r) => assert.equal(path.basename(r.payload.unreadable[0].source), '01-09-\\x1b[31m-PLAN.md'),
    },
    { name: '--record over a seal that is a directory reports unreadable instead of throwing', args: ['--record'], make: (t, dir) => fs.mkdirSync(path.join(dir, SEAL)) },
    { name: '--record refuses to overwrite a malformed seal and leaves it untouched', args: ['--record'], make: (t, dir) => w(dir, SEAL, '{not json'), after: (dir) => assert.equal(fs.readFileSync(path.join(dir, SEAL), 'utf8'), '{not json') },
    { name: 'a malformed seal is unreadable, never an advisory "no entry (squashed?)"', make: (t, dir) => w(dir, SEAL, '{not json'), after: (dir, r) => assert.deepEqual(r.payload.rows, []) },
  ];
  for (const { name, posix, args = [], make, after } of REFUSED) {
    test(name, posix ? posixOnly : {}, (t) => {
      const { dir } = fixture(RG);
      make(t, dir);
      const r = run(dir, ...args);
      assert.equal(r.outcome, 'unreadable');
      assert.equal(r.payload.passed, false);
      assert.equal(r.payload.unreadable.length, 1);
      after?.(dir, r, t);
    });
  }

  // A fault injected while the seal is read or written: one typed `unreadable` entry, the prior seal byte for byte, no temp file.
  const PRIOR = JSON.stringify({ plans: { '01-99': { red: sha('a'), green: sha('b') } } });
  function failFs(t, method, when, code, message) {
    const real = fs[method];
    t.mock.method(fs, method, (f, ...rest) => {
      if (when(String(f))) throw Object.assign(new Error(message), { code });
      return real(f, ...rest);
    });
  }
  const isSeal = (f) => f.endsWith(SEAL_FILE);
  // The write-time examination of the seal is `lstatEvidence`, the evidence seam only `writeSeal` calls: the reads go through other seams.
  const examineSeal = (t, answer) => t.mock.method(evidence, 'lstatEvidence', answer);
  const FAULTS = [
    {
      name: '--record names a lock file it cannot create, not only another run',
      fault: (t) => failFs(t, 'openSync', (f) => f.endsWith(`${SEAL_FILE}.lock`), 'EACCES', 'denied'),
      reason: SEAL_WHY.LOCK,
    },
    { name: '--record reports unreadable when git cannot name the tree to seal', fault: (t) => failGit(t, (args) => args.some((a) => a.endsWith('^{tree}')), GIT_NO_ANSWER) },
    { name: '--record reports unreadable, with the cause, when git cannot name the tip to seal', fault: (t) => { let ordered = false; failGit(t, (args) => { ordered ||= args[0] === 'merge-base'; return ordered && args.includes('HEAD^{commit}'); }, GIT_NO_ANSWER); }, reason: sealReadFailure('01-01', GIT_UNANSWERED) },
    {
      name: '--record reports unreadable, with the cause, when the plan cannot be read to seal it',
      fault: (t) => {
        let ordered = false;
        failGit(t, (args) => { ordered ||= args[0] === 'merge-base'; return false; });
        const real = evidence.readTextEvidence;
        t.mock.method(evidence, 'readTextEvidence', (f) => (ordered && f.endsWith('-PLAN.md') ? evidence.evidenceUnreadable('denied') : real(f)));
      },
      reason: sealReadFailure('01-01', 'denied'),
    },
    { name: 'a collision on the temp file leaves the prior seal and no temp file', prior: PRIOR, fault: (t) => failFs(t, 'openSync', (f) => f.includes('.tmp.'), 'EEXIST', 'temp file exists') },
    {
      name: '--record into an unwritable phase directory reports unreadable and keeps the review rows',
      // A second TDD plan with no commits fails: the review result must survive the write fault (a read failure returns no rows).
      setup: (dir) => w(dir, `${PHASE}/01-02-PLAN.md`, PLAN_02),
      fault: (t) => failFs(t, 'openSync', (f) => f.includes(`${SEAL_FILE}.tmp.`), 'EACCES', 'denied'),
      rows: ['Pass', 'FAIL'], violations: 1,
    },
    { name: '--record reports unreadable when the write fails with a code that means "absent" (ENOENT)', fault: (t) => failFs(t, 'openSync', (f) => f.includes(`${SEAL_FILE}.tmp.`), 'ENOENT', 'phase dir vanished') },
    {
      name: 'a failed --record leaves no temp file behind',
      fault: (t) => { failFs(t, 'renameSync', () => true, 'EPERM', 'rename failed'); },
      opened: true,
    },
    {
      name: 'a partial write of the temp file leaves the prior seal byte for byte and no temp file', prior: PRIOR,
      fault: (t) => {
        const real = fs.writeFileSync;
        t.mock.method(fs, 'writeFileSync', (f, data, ...rest) => {
          if (typeof f !== 'number' || !String(data).includes('"01-01"')) return real(f, data, ...rest);
          real(f, String(data).slice(0, 10), ...rest);
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        });
      },
    },
    { name: '--record reports unreadable when the seal cannot be examined (lstat fails, not ENOENT)', fault: (t) => failFs(t, 'lstatSync', isSeal, 'EACCES', 'denied'), source: (dir) => path.join(dir, SEAL) },
    { name: '--record refuses a seal path that became a directory between the read and the write', fault: (t, dir) => examineSeal(t, () => evidence.evidenceFound(fs.lstatSync(dir))) },
    { name: '--record refuses a seal path that cannot be examined at write time', fault: (t) => examineSeal(t, () => evidence.evidenceUnreadable('denied', SEAL_FILE)) },
    { name: 'a close() failure on the seal is reported unreadable, not thrown', args: [], prior: sealOf(sha('a'), sha('b')), fault: (t) => { const real = fs.closeSync; t.mock.method(fs, 'closeSync', (fd, ...rest) => { real(fd, ...rest); throw Object.assign(new Error('close failed'), { code: 'EIO' }); }); }, source: (dir) => path.join(dir, SEAL) },
  ];
  for (const { name, args = ['--record'], prior, setup, fault, rows, violations, opened, reason, source = () => SEAL_FILE } of FAULTS) {
    test(name, (t) => {
      const { dir } = fixture(RG);
      if (prior !== undefined) w(dir, SEAL, prior);
      setup?.(dir);
      const realOpen = fs.openSync;
      let tempOpened = false;
      // Only a row that asserts `opened` tracks the open: its fault is elsewhere, so each test mocks a method once.
      if (opened) t.mock.method(fs, 'openSync', (f, ...rest) => { if (String(f).includes('.tmp.')) tempOpened = true; return realOpen(f, ...rest); });
      fault(t, dir);
      const r = run(dir, ...args);
      assert.equal(r.outcome, 'unreadable');
      assert.equal(r.payload.passed, false);
      assert.equal(r.payload.unreadable.length, 1);
      assert.equal(r.payload.unreadable[0].source, source(dir));
      if (reason) assert.equal(r.payload.unreadable[0].reason, reason);
      if (rows) assert.deepEqual(r.payload.rows.map((row) => row.status), rows);
      if (violations !== undefined) assert.equal(r.payload.violations, violations);
      if (opened) assert.ok(tempOpened, 'the temp file was created before the failure');
      assert.deepEqual(fs.readdirSync(path.join(dir, PHASE)).filter((n) => n.includes('.tmp')), []);
      if (prior === undefined) assert.equal(fs.existsSync(path.join(dir, SEAL)), false);
      else assert.equal(fs.readFileSync(path.join(dir, SEAL), 'utf8'), prior);
    });
  }

  // Each Object.prototype member named as a plan: the seal is looked up by own key only.
  for (const planId of ['constructor', 'toString', '__proto__']) {
    test(`a plan named ${planId} does not inherit a seal entry from Object.prototype`, () => {
      const { dir, base } = fixture(['chore: x'], { summary: false, plan: false });
      w(dir, `${PHASE}/${planId}-PLAN.md`, plan('type: tdd'));
      w(dir, `${PHASE}/${planId}-SUMMARY.md`, summaryOf([git(dir, 'rev-parse', 'HEAD')]));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'docs: plan');
      squash(dir, base);
      w(dir, SEAL, '{"plans":{}}');
      assert.equal(run(dir).payload.rows[0].status, 'NotEvaluable');
    });
  }

  test('--record seals a passing plan named __proto__ as its own entry, and the squashed plan is credited from it', () => {
    const { dir, base } = fixture(['test(__proto__): red', 'feat(__proto__): green'], { summary: false, plan: false });
    w(dir, `${PHASE}/__proto__-PLAN.md`, plan('type: tdd'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'docs: plan');
    assert.equal(run(dir, '--record').payload.violations, 0);
    const sealed = JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans;
    assert.deepEqual(Object.keys(sealed), ['__proto__']);
    assert.match(sealed.__proto__.red, /^[0-9a-f]{40}$/);
    assert.match(sealed.__proto__.green, /^[0-9a-f]{40}$/);
    sealCommit(dir);
    squash(dir, base);
    assert.equal(run(dir).payload.rows[0].status, 'Pass');
  });

  // Hostile seals (CONTRIBUTING.md "Parser and project-file inputs"): no mutated seal is written by hand. A valid seal is built from git's own
  // answer in the documented shape (never from the gate's --record output), every key path of it is walked, and the checklist is applied to each path: a scalar where an object is
  // expected and an object where a string is expected, an array, null, a missing and an emptied member, a duplicated key, a NUL
  // or replacement character in a value or a key, a path-traversal-like key, and a truncated text. The walker derives every mutation path; only the valid seal is typed, in the documented shape.
  function pathsOf(node, prefix = []) {
    const children = node !== null && typeof node === 'object' ? Object.keys(node).flatMap((k) => pathsOf(node[k], [...prefix, k])) : [];
    return [prefix, ...children];
  }
  function at(root, p) {
    return p.reduce((n, k) => n[k], root);
  }
  function withValue(root, p, value) {
    if (p.length === 0) return value;
    const copy = structuredClone(root);
    at(copy, p.slice(0, -1))[p[p.length - 1]] = value;
    return copy;
  }
  function withoutKey(root, p) {
    const copy = structuredClone(root);
    delete at(copy, p.slice(0, -1))[p[p.length - 1]];
    return copy;
  }
  function withRenamedKey(root, p, name) {
    const copy = structuredClone(root);
    const parent = at(copy, p.slice(0, -1));
    const entries = Object.entries(parent).map(([k, v]) => [k === p[p.length - 1] ? name : k, v]);
    for (const k of Object.keys(parent)) delete parent[k];
    for (const [k, v] of entries) parent[k] = v;
    return copy;
  }
  // JSON text in which the member at `target` appears twice: JSON.parse keeps the last, so `after` decides which one wins.
  function stringifyDuplicated(node, target, wrong, after, here = []) {
    if (node === null || typeof node !== 'object') return JSON.stringify(node);
    const parts = [];
    for (const [k, v] of Object.entries(node)) {
      const child = [...here, k];
      const real = `${JSON.stringify(k)}:${stringifyDuplicated(v, target, wrong, after, child)}`;
      if (child.join('/') === target.join('/')) {
        const dup = `${JSON.stringify(k)}:${JSON.stringify(wrong)}`;
        parts.push(after ? real : dup, after ? dup : real);
      } else {
        parts.push(real);
      }
    }
    return `{${parts.join(',')}}`;
  }
  function kindOf(v) {
    return Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
  }
  const WRONG_TYPES = [1, 'x', true, [], null, {}];
  const SUFFIXES = ['\u0000', String.fromCodePoint(0xfffd)];
  const TRAVERSAL = ['../../', '..\\'];

  function hostileSeals(valid) {
    const text = JSON.stringify(valid);
    const all = pathsOf(valid);
    const members = all.filter((p) => p.length > 0);
    const strings = all.filter((p) => typeof at(valid, p) === 'string');
    const out = [];
    // `unreadable` is the verdict the rule demands: a member of another type than the valid seal has, or a lost top-level member,
    // refuses the seal; everything else stays readable and must only never earn a credit.
    for (const p of all) {
      for (const wrong of WRONG_TYPES) {
        const unreadable = p.length === 0 || kindOf(wrong) !== kindOf(at(valid, p));
        out.push({ cls: 'wrong-type', label: `${p.join('/')} -> ${JSON.stringify(wrong)}`, text: JSON.stringify(withValue(valid, p, wrong)), unreadable });
      }
    }
    for (const p of members) out.push({ cls: 'missing', label: p.join('/'), text: JSON.stringify(withoutKey(valid, p)), unreadable: p.length === 1 });
    for (const p of strings) for (const suffix of SUFFIXES) out.push({ cls: 'value-char', label: p.join('/'), text: JSON.stringify(withValue(valid, p, at(valid, p) + suffix)) });
    for (const p of members) {
      for (const suffix of SUFFIXES) out.push({ cls: 'key-char', label: p.join('/'), text: JSON.stringify(withRenamedKey(valid, p, p[p.length - 1] + suffix)), unreadable: p.length === 1 });
      for (const prefix of TRAVERSAL) out.push({ cls: 'key-char', label: p.join('/'), text: JSON.stringify(withRenamedKey(valid, p, prefix + p[p.length - 1])), unreadable: p.length === 1 });
      out.push({ cls: 'duplicate-last-wins', label: p.join('/'), text: stringifyDuplicated(valid, p, 'x', true) });
      out.push({ cls: 'duplicate-first-loses', label: p.join('/'), text: stringifyDuplicated(valid, p, 'x', false) });
    }
    // every 7th cut, plus the cut one byte short of the whole text
    const cuts = new Set([text.length - 1]);
    for (let cut = 1; cut < text.length; cut += 7) cuts.add(cut);
    for (const cut of cuts) out.push({ cls: 'truncated', label: `at ${cut}`, text: text.slice(0, cut), unreadable: true });
    // a project file edited on Windows: no text, only blanks, a byte-order mark; and a valid seal with CRLF line endings
    for (const [label, bad] of [['empty', ''], ['whitespace', ' \r\n\t\n'], ['BOM', `\uFEFF${text}`]]) out.push({ cls: 'degenerate', label, text: bad, unreadable: true });
    out.push({ cls: 'crlf', label: 'valid seal, CRLF', text: `${JSON.stringify(valid, null, 2)}\n`.replace(/\n/g, '\r\n'), credited: true });
    return out;
  }

  test('a hostile seal derived from a documented-shape seal never crashes the gate and never earns a credit', () => {
    const { dir, base } = fixture(RG);
    // The valid seal is written from git's own answer, in the documented shape (plans.<id>.{red,green,tip,tree,plan}),
    // not read back from the gate's `--record`: the gate's writer is not the source of its own negative fixtures.
    const [redSha, greenSha] = git(dir, 'rev-list', '--reverse', `${base}..HEAD`).split('\n');
    const valid = { plans: { '01-01': sealEntryAt(dir, redSha, greenSha, greenSha) } };
    const validText = `${JSON.stringify(valid, null, 2)}\n`;
    fs.mkdirSync(path.join(dir, PHASE), { recursive: true });
    fs.writeFileSync(path.join(dir, SEAL), validText);
    sealCommit(dir);
    squash(dir, base);
    const seal = path.join(dir, SEAL);
    fs.writeFileSync(seal, validText);
    assert.equal(run(dir).payload.rows[0].status, 'Pass', 'the unmutated seal is credited');
    const seen = new Set();
    for (const { cls, label, text, unreadable, credited } of hostileSeals(valid)) {
      seen.add(cls);
      fs.writeFileSync(seal, text);
      const r = run(dir);
      const why = `${cls}: ${label}`;
      if (cls === 'duplicate-first-loses' || credited) {
        // the real member comes last and wins (or only the line endings differ), so the credit is the valid one
        assert.equal(r.payload.rows[0].status, 'Pass', why);
      } else if (r.outcome === 'unreadable') {
        assert.equal(run(dir, '--record').outcome, 'unreadable', why);
        assert.equal(fs.readFileSync(seal, 'utf8'), text, `${why}: --record leaves a refused seal untouched`);
      } else {
        assert.notEqual(r.payload.rows[0].status, 'Pass', `${why}: a hostile seal must not earn a credit`);
      }
      if (unreadable !== undefined) assert.equal(r.outcome === 'unreadable', unreadable, `${why}: unreadable verdict`);
    }
    assert.deepEqual([...seen].sort(), ['crlf', 'degenerate', 'duplicate-first-loses', 'duplicate-last-wins', 'key-char', 'missing', 'truncated', 'value-char', 'wrong-type']);
  });

  test('property: --record keeps every other plan\'s entry byte for byte', () => {
    const { dir } = fixture(RG);
    const entry = fc.record({ red: fc.string(), green: fc.string() });
    fc.assert(fc.property(fc.dictionary(fc.stringMatching(/^[a-z0-9.-]{1,8}$/), entry), (others) => {
      delete others['01-01'];
      w(dir, SEAL, JSON.stringify({ plans: others }));
      run(dir, '--record');
      const { plans } = JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8'));
      return Object.entries(others).every(([k, v]) => JSON.stringify(plans[k]) === JSON.stringify(v)) && 'red' in plans['01-01'];
    }), { seed: PROPERTY_SEED, numRuns: 50 });
  });

  test('--record names a pair git cannot order as not sealed', (t) => {
    const { dir } = fixture(RG);
    failGit(t, (args) => args[0] === 'merge-base', { ...GIT_NO_ANSWER, exitCode: 124, timedOut: true });
    const r = run(dir, '--record');
    assert.equal(r.payload.rows[0].status, 'Pass');
    assert.deepEqual(r.payload.rows[0].discarded?.map((d) => d.input), [TDD_DISCARDED.SEAL_PAIR]);
  });

  test('the no-TDD skip is keyed on the picked tddPlans field', () => {
    const skip = fixture([], { summary: false, plan: false });
    const out = runGsdTools(['check', 'tdd-review-checkpoint', '1', '--pick', 'tddPlans'], skip.dir);
    assert.ok(out.success, out.error || out.output);
    assert.equal(out.output.trim(), '0');
  });

  test('the CLI exits non-zero on an unknown flag, without a stack trace', () => {
    const { dir } = fixture(RG);
    const r = runGsdTools(['check', 'tdd-review-checkpoint', '1', '--bogus'], dir);
    assert.equal(r.success, false);
    assert.doesNotMatch(r.error, /^\s+at /m);
  });

  test('writeSeal leaves a seal it cannot parse byte for byte', () => {
    const { dir } = fixture(RG);
    w(dir, SEAL, '{not json');
    assert.equal(writeSeal(path.join(dir, PHASE), {}).kind, 'unreadable');
    assert.equal(fs.readFileSync(path.join(dir, SEAL), 'utf8'), '{not json');
  });

  test('the CLI router passes --record through and writes the seal', () => {
    const { dir } = fixture(RG);
    const r = runGsdTools(['check', 'tdd-review-checkpoint', '1', '--record'], dir);
    assert.ok(r.success, r.error || r.output);
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01']);
  });

  test('an unknown check subcommand next to tdd-review-checkpoint fails and seals nothing', () => {
    const { dir } = fixture(RG);
    const r = runGsdTools(['check', 'tdd-review-checkpoints', '1', '--record'], dir);
    assert.equal(r.success, false);
    assert.equal(fs.existsSync(path.join(dir, SEAL)), false);
  });

  test('`check tdd.review-checkpoint 1 --record --pick tddPlans` seals and prints the picked count', () => {
    const { dir } = fixture(RG);
    const r = runGsdTools(['check', 'tdd.review-checkpoint', '1', '--record', '--pick', 'tddPlans'], dir);
    assert.ok(r.success, r.error || r.output);
    assert.equal(r.output.trim(), '1');
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, SEAL), 'utf8')).plans['01-01']);
  });
});

/** The gate asks the sub-repos, not the workspace root, whether the sealed commits are gone and whether history is complete (#5354, #5867). */
describe('#5354 tdd review checkpoint in a planning.sub_repos workspace', () => {
  /** A workspace whose `app` sub-repo holds a RED and a GREEN on `feature`; the plan, the SUMMARY and (later) the seal live in the workspace root. */
  function workspace(root) {
    dirs.push(root);
    w(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['app'] } }));
    w(root, `${PHASE}/01-01-PLAN.md`, plan('type: tdd'));
    w(root, `${PHASE}/01-01-SUMMARY.md`, '# done\n');
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    git(app, 'init', '-q');
    git(app, 'commit', '-q', '--allow-empty', '-m', 'docs: base');
    const base = git(app, 'rev-parse', 'HEAD');
    git(app, 'checkout', '-q', '-b', 'feature');
    for (const subject of RG) {
      commit(app, `${subject.slice(0, 4)}.txt`, subject);
    }
    return { app, base };
  }

  test('a plan sealed and squashed away in the sub-repo passes under a workspace root that is no repo', () => {
    const root = createTempDir('gate-5354-ws-');
    const { app, base } = workspace(root);
    writeGitSeal(root, undefined, app);
    assert.equal(run(root).payload.rows[0].status, 'Pass', 'positive control: the live commits pass before the squash');
    squash(app, base);
    const after = run(root);
    assert.equal(after.payload.rows[0].status, 'Pass');
    assert.equal(after.payload.violations, 0);
    assert.equal(after.block, false);
  });

  test('--record seals the tip of the sub-repo that holds GREEN, not the HEAD of a git root above it', () => {
    const root = createTempGitProject('gate-5354-ws-');
    const { app } = workspace(root);
    assert.notEqual(git(root, 'rev-parse', 'HEAD'), git(app, 'rev-parse', 'HEAD'), 'positive control: root and sub-repo differ');
    run(root, '--record');
    const { plans } = JSON.parse(fs.readFileSync(path.join(root, PHASE, SEAL_FILE), 'utf8'));
    assert.equal(plans['01-01'].tip, git(app, 'rev-parse', 'HEAD'));
  });

  test('a sealed plan squashed away in a shallow sub-repo under a complete root is not evaluable, not a pass', () => {
    const root = createTempGitProject('gate-5354-ws-');
    const { app, base } = workspace(root);
    writeGitSeal(root, undefined, app);
    squash(app, base);
    const origin = `${root}-origin`;
    dirs.push(origin);
    fs.renameSync(app, origin);
    cloneDepthOne(origin, app, 'merged');
    assert.equal(git(root, 'rev-parse', '--is-shallow-repository'), 'false', 'positive control: the root is complete');
    assert.equal(git(app, 'rev-parse', '--is-shallow-repository'), 'true', 'positive control: the sub-repo is shallow');
    const row = run(root).payload.rows[0];
    assert.equal(row.status, 'NotEvaluable');
    assert.equal(row.reason, TDD_ROW_REASON.SEALED_SHALLOW_HISTORY);
  });
});
