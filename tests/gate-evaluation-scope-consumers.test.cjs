'use strict';

/**
 * Consumers of the evaluation-scope resolver (#5164, epic #5056, ADR-5057 §4): the two gates that
 * derived their own commit range (`ui-safety-gate`: `HEAD~1..HEAD`; `tdd-review-checkpoint`: a
 * repo-wide message grep) and the `check evaluation-scope` verb the workflows call. Real git
 * fixtures; the verb is driven through the real CLI.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const fc = require('fast-check');

const { cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { computeUiSafetyGate, evaluateUiSafetyGate } = require('../gsd-core/bin/lib/gate-ui-safety.cjs');
const { evaluateEvaluationScope, toMessageText, MESSAGE_VALUE_MAX } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { evaluateTddReviewCheckpoint } = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');
const { evaluateDecisionCoverageVerify } = require('../gsd-core/bin/lib/gate-decision-coverage-verify.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@test.io',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@test.io',
};
const PHASE_DIR = '.planning/phases/03-dashboard';
const ROADMAP = [
  '# Roadmap', '', '## Milestone v1', '',
  '### Phase 3: Frontend dashboard UI components', '',
  '**Goal**: Ship the React frontend UI', '',
].join('\n');

const dirs = [];
afterEach(() => { while (dirs.length > 0) cleanup(dirs.pop()); });

function write(dir, rel, content) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function makeRepo({ plans = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-consumers-'));
  dirs.push(dir);
  const git = (...args) => gitOrThrow(args, { cwd: dir, env: { ...process.env, ...IDENTITY } }).trim();
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test.io');
  git('config', 'user.name', 'Test');
  write(dir, '.planning/config.json', '{}');
  write(dir, '.planning/ROADMAP.md', ROADMAP);
  write(dir, `${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
  for (const [name, content] of Object.entries(plans)) write(dir, `${PHASE_DIR}/${name}`, content);
  git('add', '.');
  git('commit', '-m', 'docs(03): scaffold phase');
  return { dir, git };
}

function commit(repo, rel, message) {
  write(repo.dir, rel, `${rel}\n`);
  repo.git('add', rel);
  repo.git('commit', '-m', message);
  return repo.git('rev-parse', 'HEAD');
}

function summarize(repo, shas) {
  const rows = shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: work** - \`${sha}\``).join('\n');
  write(repo.dir, `${PHASE_DIR}/03-01-SUMMARY.md`, `# Summary\n\n## Task Commits\n\n${rows}\n\n## Next\n`);
  repo.git('add', '.');
  repo.git('commit', '-m', 'docs(03-01): summary');
}

describe('ui-safety-gate reads the phase\'s evaluation scope, not the last commit', () => {
  test('[happy] a UI file in a task commit with no UI-SPEC blocks, however old the commit', () => {
    const repo = makeRepo();
    const ui = commit(repo, 'src/components/Panel.tsx', 'feat(03-01): panel');
    commit(repo, 'src/server.js', 'feat(03-01): server');
    commit(repo, 'docs/notes.md', 'docs: later note');
    summarize(repo, [ui]);
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '3');
    assert.equal(result.hasUiFiles, true);
    assert.equal(result.block, true);
    assert.equal(result.scopeStatus, undefined);
  });

  test('[regression] a UI file landed by an interleaved non-phase commit does not trip the gate', () => {
    const repo = makeRepo();
    const server = commit(repo, 'src/server.js', 'feat(03-01): server');
    commit(repo, 'src/components/Unrelated.tsx', 'fix(quick): somebody else');
    summarize(repo, [server]);
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '3');
    assert.equal(result.hasUiFiles, false);
    assert.equal(result.block, false);
  });

  test('[negative] a phase with no recorded task commits is reported degraded, never silently clean', () => {
    const repo = makeRepo();
    commit(repo, 'src/components/Panel.tsx', 'feat(03-01): panel');
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '3');
    assert.equal(result.scopeStatus, 'degraded');
    assert.equal(result.scopeReason, 'no-summary');
    assert.equal(result.hasUiFiles, true);
  });

  test('[negative] an unknown phase is reported unresolvable and does not block', () => {
    const repo = makeRepo();
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '9');
    assert.equal(result.scopeStatus, 'unresolvable');
    assert.equal(result.scopeReason, 'phase-dir-not-found');
    assert.equal(result.block, false);
  });

  test('[negative] the verdict for an unreadable scope is `unreadable` — "could not look" is never a `pass`', () => {
    const repo = makeRepo();
    const unreadable = evaluateUiSafetyGate({ ctx: resolveProjectContext(repo.dir), args: ['9'] });
    assert.equal(unreadable.outcome, 'unreadable');
    assert.equal(unreadable.block, false);
    const read = evaluateUiSafetyGate({ ctx: resolveProjectContext(repo.dir), args: ['3'] });
    assert.equal(read.outcome, 'pass', 'a readable (here degraded) scope with no UI-SPEC need keeps the pass outcome');
  });
});

describe('tdd-review-checkpoint reads the plan\'s commits from this branch only', () => {
  const tddPlan = '---\ntype: tdd\nphase: 3\nslug: 03-01\n---\n# Plan\n';

  function rowOf(repo) {
    const verdict = evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(repo.dir), args: ['3'] });
    return verdict.payload.rows[0];
  }

  test('[happy] RED and GREEN on this branch pass; REFACTOR is reported', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    commit(repo, 'src/a.js', 'feat(03-01): green');
    commit(repo, 'src/a2.js', 'refactor(3-1): tidy');
    const row = rowOf(repo);
    assert.deepEqual([row.red, row.green, row.refactor, row.status], [true, true, true, 'Pass']);
  });

  test('[regression] a RED commit that lives only on another branch does not satisfy the gate', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'src/a.js', 'feat(03-01): green');
    repo.git('checkout', '-b', 'side');
    commit(repo, 'tests/a.test.js', 'test(03-01): red on a side branch');
    repo.git('checkout', 'main');
    const row = rowOf(repo);
    assert.deepEqual([row.red, row.green, row.status, row.missing], [false, true, 'FAIL', ['RED']]);
  });

  test('[boundary] a different plan\'s commits do not count (03-010 is not 03-01)', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'tests/b.test.js', 'test(03-010): not this plan');
    commit(repo, 'src/b.js', 'feat(03-010): not this plan');
    const row = rowOf(repo);
    assert.deepEqual([row.red, row.green], [false, false]);
  });
});

describe('decision-coverage-verify reads the phase\'s own commit messages', () => {
  function verify(repo) {
    return evaluateDecisionCoverageVerify({ ctx: resolveProjectContext(repo.dir), args: [PHASE_DIR, `${PHASE_DIR}/03-CONTEXT.md`] });
  }

  test('[regression] a decision honored only by an interleaved non-phase commit message is not honored', () => {
    const repo = makeRepo();
    write(repo.dir, `${PHASE_DIR}/03-CONTEXT.md`, '## Decisions\n\n- **D-01:** Use sqlite for the zebra cache\n');
    repo.git('add', '.');
    repo.git('commit', '-m', 'docs(03): context');
    const own = commit(repo, 'src/a.js', 'feat(03-01): add the cache layer');
    commit(repo, 'src/z.js', 'fix(quick): use sqlite for the zebra cache');
    summarize(repo, [own]);
    const payload = verify(repo).payload;
    assert.equal(payload.honored, 0, JSON.stringify(payload));
  });

  test('[happy] a decision honored by one of the phase\'s own commit messages is honored', () => {
    const repo = makeRepo();
    write(repo.dir, `${PHASE_DIR}/03-CONTEXT.md`, '## Decisions\n\n- **D-01:** Use sqlite for the zebra cache\n');
    repo.git('add', '.');
    repo.git('commit', '-m', 'docs(03): context');
    const own = commit(repo, 'src/a.js', 'feat(03-01): use sqlite for the zebra cache');
    summarize(repo, [own]);
    assert.equal(verify(repo).payload.honored, 1);
  });
});

/**
 * Run `fn` with every git call matched by `fails(args, options)` answered by a fault, in the shape `execGit`
 * reads: the spawn error `code` (`ETIMEDOUT`: the call ran out of its budget; `ENOENT`: no git; `EAGAIN`: no
 * process could be started), or, for a `code` starting with `SIG`, a kill by that signal. No process runs for a
 * failed call and no clock is waited on. `calls` holds the argv of every git call made.
 */
function withGitFault(fails, code, fn) {
  const real = childProcess.spawnSync;
  const calls = [];
  childProcess.spawnSync = function patched(command, args, options) {
    if (command !== 'git') return real.call(childProcess, command, args, options);
    calls.push(args);
    if (!fails(args, options)) return real.call(childProcess, command, args, options);
    const killed = code.startsWith('SIG');
    const error = killed ? undefined : Object.assign(new Error(`simulated ${code}`), { code });
    return { error, status: null, signal: killed ? code : null, stdout: '', stderr: '' };
  };
  try {
    return { result: fn(), calls };
  } finally {
    childProcess.spawnSync = real;
  }
}

const isLog = (args) => args.includes('log');
/** The subject lookup of plan `03-0<n>`. */
const isLogOfPlan = (n) => (args) => isLog(args) && args.some((a) => a.includes(`0*3-0*${n}`));
const everyCall = () => true;

describe('tdd-review-checkpoint: a failed commit lookup is unreadable, never "no commits" (#7317)', () => {
  const tddPlan = '---\ntype: tdd\nphase: 3\n---\n# Plan\n';
  const dependentPlan = '---\ntype: execute\nphase: 3\ndepends_on: [03-01]\n---\n# Plan\n';

  function review(repo, fails = () => false, code = 'ETIMEDOUT') {
    const ctx = resolveProjectContext(repo.dir);
    return withGitFault(fails, code, () => evaluateTddReviewCheckpoint({ ctx, args: ['3'] }));
  }

  function assertUnreadable(verdict, planId, reason, tddPlans = 1) {
    assert.equal(verdict.outcome, 'unreadable', JSON.stringify(verdict.payload));
    assert.equal(verdict.block, false);
    assert.deepEqual(verdict.payload, {
      block: false,
      passed: false,
      tddPlans,
      violations: 0,
      table: '',
      rows: [],
      unreadable: [{ source: `commits of plan ${planId}`, reason }],
      message: `TDD review could not read: commits of plan ${planId} (${reason}). Phase 3 was not reviewed.`,
    });
  }

  function committedPlan() {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    commit(repo, 'src/a.js', 'feat(03-01): green');
    return repo;
  }

  test('[regression] a `git log` that times out names the plan and git-timeout, though both commits exist', () => {
    assertUnreadable(review(committedPlan(), isLog).result, '03-01', 'git-timeout');
  });

  test('[regression] through the CLI the same lookup exits UNAVAILABLE (69) and prints the unreadable payload', () => {
    const repo = committedPlan();
    write(repo.dir, 'slow-git-log.cjs', [
      "const cp = require('node:child_process');",
      'const real = cp.spawnSync;',
      'cp.spawnSync = (command, args, options) => (command === \'git\' && args.includes(\'log\')',
      "  ? { error: Object.assign(new Error('simulated'), { code: 'ETIMEDOUT' }), status: null, signal: null, stdout: '', stderr: '' }",
      '  : real(command, args, options));',
      '',
    ].join('\n'));
    const result = runTools(['check', 'tdd.review-checkpoint', '3', '--raw'], repo.dir, { preload: path.join(repo.dir, 'slow-git-log.cjs') });
    assert.equal(result.exitCode, 69, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.passed, false);
    assert.equal(payload.violations, 0);
    assert.deepEqual(payload.unreadable, [{ source: 'commits of plan 03-01', reason: 'git-timeout' }]);
  });

  test('[negative] a missing git is unreadable with git-unavailable', () => {
    assertUnreadable(review(committedPlan(), everyCall, 'ENOENT').result, '03-01', 'git-unavailable');
  });

  test('[negative] a project that is not a git repository is unreadable with git-failed:rev-parse', () => {
    const repo = committedPlan();
    cleanup(path.join(repo.dir, '.git'));
    assertUnreadable(review(repo).result, '03-01', 'git-failed:rev-parse');
  });

  test('[boundary] a repository without a commit is unreadable with git-failed:rev-parse', () => {
    const repo = committedPlan();
    cleanup(path.join(repo.dir, '.git'));
    repo.git('init', '--initial-branch=main');
    assertUnreadable(review(repo).result, '03-01', 'git-failed:rev-parse');
  });

  test('[regression] a failed lookup of the dependent plan consulted for GREEN names that plan', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan, '03-02-PLAN.md': dependentPlan } });
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    commit(repo, 'src/a.js', 'feat(03-02): green');
    assertUnreadable(review(repo, isLogOfPlan(2)).result, '03-02', 'git-timeout');
  });

  test('[independence] a plan with its own ordered GREEN passes without looking its dependent up', () => {
    const repo = committedPlan();
    write(repo.dir, `${PHASE_DIR}/03-02-PLAN.md`, dependentPlan);
    const { result, calls } = review(repo, isLogOfPlan(2));
    assert.equal(result.outcome, 'pass', JSON.stringify(result.payload));
    assert.equal(calls.filter(isLogOfPlan(2)).length, 0);
  });

  test('[control] a readable repository with no matching commit is still a blocking FAIL row', () => {
    const verdict = review(makeRepo({ plans: { '03-01-PLAN.md': tddPlan } })).result;
    assert.equal(verdict.block, true);
    assert.equal(verdict.payload.violations, 1);
    assert.deepEqual(verdict.payload.rows[0].missing, ['RED', 'GREEN']);
  });

  test('[control] a plan name that no subject can carry (invalid-plan-id) is still "no commits"', () => {
    const verdict = review(makeRepo({ plans: { '03 01-PLAN.md': tddPlan } })).result;
    assert.equal(verdict.outcome, 'advisory', JSON.stringify(verdict.payload));
    assert.deepEqual(verdict.payload.rows[0].missing, ['RED', 'GREEN']);
  });

  test('[boundary] the first failed lookup ends the review: one source, no further lookup', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan, '03-02-PLAN.md': tddPlan } });
    const { result, calls } = review(repo, isLog);
    assertUnreadable(result, '03-01', 'git-timeout', 2);
    assert.equal(calls.filter(isLog).length, 1);
  });

  test('[negative] a recorded deviation acceptance does not release a failed lookup', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    write(repo.dir, `${PHASE_DIR}/TDD-DEVIATIONS.md`, '---\ndeviations:\n  - plan: "03-01"\n    violation: "missing:RED,GREEN"\n    reason: "accepted"\n    accepted_by: "Test"\n---\n');
    assertUnreadable(review(repo, isLog).result, '03-01', 'git-timeout');
  });
});

describe('decision-coverage-verify says when the phase\'s commits could not be determined (#7317)', () => {
  const NOTE = 'The phase\'s commits could not be determined (git-timeout), so evidence in them was not seen.';

  function verify(decision, fails) {
    const repo = makeRepo();
    write(repo.dir, `${PHASE_DIR}/03-CONTEXT.md`, `## Decisions\n\n- **D-01:** ${decision}\n`);
    write(repo.dir, `${PHASE_DIR}/03-01-PLAN.md`, '<objective>Cache the zebra rows in sqlite</objective>\n');
    const ctx = resolveProjectContext(repo.dir);
    return withGitFault(fails, 'ETIMEDOUT', () => evaluateDecisionCoverageVerify({ ctx, args: [PHASE_DIR, `${PHASE_DIR}/03-CONTEXT.md`] })).result;
  }

  test('[regression] a decision not found while git times out stays advisory and names the unread commits', () => {
    const result = verify('Ship a walrus dashboard', everyCall);
    assert.equal(result.outcome, 'advisory');
    assert.equal(result.payload.blocking, false);
    assert.equal(result.payload.not_honored.length, 1);
    assert.ok(result.payload.message.endsWith(`\n\n${NOTE}`), result.payload.message);
  });

  test('[control] a decision not found in a readable repository has no note', () => {
    const result = verify('Ship a walrus dashboard', () => false);
    assert.equal(result.payload.not_honored.length, 1);
    assert.ok(!result.payload.message.includes('could not be determined'), result.payload.message);
  });

  test('[control] decisions found elsewhere pass without a note while git times out', () => {
    const result = verify('Cache the zebra rows in sqlite', everyCall);
    assert.equal(result.outcome, 'pass', JSON.stringify(result.payload));
    assert.ok(!result.payload.message.includes('could not be determined'), result.payload.message);
  });
});

describe('tdd-review-checkpoint: a git call that did not finish is never git\'s "no" (#7317)', () => {
  const tddPlan = '---\ntype: tdd\nphase: 3\n---\n# Plan\n';

  /** A workspace: `.planning/` at a root that is no repository, and the repositories `api` and `web`. */
  function makeWorkspace(subRepos) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-consumers-ws-'));
    dirs.push(dir);
    write(dir, '.planning/config.json', JSON.stringify({ planning: { sub_repos: subRepos } }));
    write(dir, '.planning/ROADMAP.md', ROADMAP);
    write(dir, `${PHASE_DIR}/03-01-PLAN.md`, tddPlan);
    const repos = {};
    for (const name of ['api', 'web']) {
      const root = path.join(dir, name);
      fs.mkdirSync(root, { recursive: true });
      const git = (...args) => gitOrThrow(args, { cwd: root, env: { ...process.env, ...IDENTITY } }).trim();
      git('init', '--initial-branch=main');
      repos[name] = { dir: root, git };
    }
    return { dir, repos };
  }

  function review(workspace, fails, code) {
    const ctx = resolveProjectContext(workspace.dir);
    return withGitFault(fails, code, () => evaluateTddReviewCheckpoint({ ctx, args: ['3'] })).result;
  }

  for (const code of ['EAGAIN', 'SIGKILL']) {
    test(`[regression] \`rev-parse --verify\` of one sub-repo ending in ${code} is unreadable, not a missing RED`, () => {
      const workspace = makeWorkspace(['api', 'web']);
      commit(workspace.repos.api, 'tests/a.test.js', 'test(03-01): red');
      commit(workspace.repos.web, 'src/a.js', 'feat(03-01): green');
      const verdict = review(workspace, (args, options) => args.includes('--verify') && path.basename(options.cwd) === 'api', code);
      assert.equal(verdict.outcome, 'unreadable', JSON.stringify(verdict.payload));
      assert.deepEqual(verdict.payload.unreadable, [
        { source: 'commits of plan 03-01', reason: 'sub-repo-unreadable:api:git-failed:rev-parse:did-not-finish' },
      ]);
    });
  }

  test('[regression] a `merge-base` killed by a signal keeps the credit: no false green_before_red', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    commit(repo, 'src/a.js', 'feat(03-01): green');
    const verdict = review(repo, (args) => args.includes('merge-base'), 'SIGKILL');
    assert.equal(verdict.outcome, 'pass', JSON.stringify(verdict.payload));
    assert.equal(verdict.payload.rows[0].reason, undefined);
  });

  test('[negative] a sub_repos name with a line break is cleaned in the message and kept in the fields', () => {
    const verdict = review(makeWorkspace(['api\nFORGED']), () => false, 'ETIMEDOUT');
    assert.equal(verdict.outcome, 'unreadable', JSON.stringify(verdict.payload));
    assert.ok(verdict.payload.unreadable[0].reason.includes('api\nFORGED'), verdict.payload.unreadable[0].reason);
    assert.ok(!verdict.payload.message.includes('\n'), verdict.payload.message);
    assert.ok(verdict.payload.message.includes('sub-repo-unreadable:api FORGED:'), verdict.payload.message);
  });
});

describe('toMessageText: a configured name or file name inside a gate message (#7317)', () => {
  const UNSAFE = [0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, 0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069,
    0x00ad, 0x200b, 0x200d, 0x2060, 0xfe0f, 0xe0041, 0xe0100]
    .map((point) => String.fromCodePoint(point));

  test('[negative] control, format, separator and variation-selector characters become one space per run', () => {
    for (const ch of UNSAFE) assert.equal(toMessageText(`a${ch}${ch} ${ch}b`), 'a b', JSON.stringify(ch));
  });

  test('[boundary] the cap: limit - 1 and limit are whole, limit + 1 is cut to the limit', () => {
    for (const length of [MESSAGE_VALUE_MAX - 1, MESSAGE_VALUE_MAX]) assert.equal(toMessageText('a'.repeat(length)), 'a'.repeat(length));
    assert.equal(toMessageText('a'.repeat(MESSAGE_VALUE_MAX + 1)), `${'a'.repeat(MESSAGE_VALUE_MAX - 1)}\u2026`);
  });

  test('[property] the text is within the cap and holds no unsafe character', () => {
    const part = fc.oneof(fc.string({ unit: 'binary', maxLength: 20 }), fc.constantFrom(...UNSAFE, 'a'.repeat(200)));
    fc.assert(fc.property(fc.array(part, { maxLength: 8 }), (parts) => {
      const out = toMessageText(parts.join(''));
      assert.ok(Array.from(out).length <= MESSAGE_VALUE_MAX);
      assert.ok(UNSAFE.every((ch) => !out.includes(ch)), JSON.stringify(out));
    }));
  });
});

describe('`check evaluation-scope` through the CLI', () => {
  test('[happy] prints the scope as JSON; files are the union, the interleaved file is named', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/n.js', 'fix: noise');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const result = runTools(['check', 'evaluation-scope', '--phase', '3', '--raw'], repo.dir);
    assert.equal(result.exitCode, 0, result.stderr);
    const scope = JSON.parse(result.stdout);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scope.outsideUnion, ['other/n.js']);
  });

  test('[happy] a plan unit with --commits-only and --max-commits', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'src/b.js', 'test(03-01): b');
    const result = runTools(['check', 'evaluation-scope', '--plan', '03-01', '--commits-only', '--max-commits', '1', '--raw'], repo.dir);
    const scope = JSON.parse(result.stdout);
    assert.equal(scope.commits.length, 1);
    assert.deepEqual(scope.files, []);
  });

  test('[negative] an unresolvable scope exits UNAVAILABLE (69) and still prints the JSON with the reason (#5170)', () => {
    const repo = makeRepo();
    const result = runTools(['check', 'evaluation-scope', '--phase', '9', '--raw'], repo.dir);
    assert.equal(result.exitCode, 69, result.stderr);
    const scope = JSON.parse(result.stdout);
    assert.equal(scope.status, 'unresolvable');
    assert.equal(typeof scope.reason, 'string');
    assert.deepEqual(scope, JSON.parse(JSON.stringify(evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '9'] }).payload)));
  });

  test('[independence] a degraded scope is a delivered answer: exit 0', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const result = runTools(['check', 'evaluation-scope', '--phase', '3', '--raw'], repo.dir);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'degraded');
  });

  test('[negative] invalid arguments fail with a usage error naming the problem', () => {
    const repo = makeRepo();
    const none = runTools(['check', 'evaluation-scope', '--raw'], repo.dir);
    assert.notEqual(none.exitCode, 0);
    assert.match(none.stderr, /exactly one of --phase/);
    const bad = runTools(['check', 'evaluation-scope', '--phase', '3', '--max-commits', '0', '--raw'], repo.dir);
    assert.notEqual(bad.exitCode, 0);
    assert.match(bad.stderr, /--max-commits must be an integer/);
  });

  test('[independence] the unknown-verb error lists the new verb', () => {
    const repo = makeRepo();
    const result = runTools(['check', 'no-such-verb', '--raw'], repo.dir);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /decision-coverage-verify, decision-format, evaluation-scope, executor-prompt, gap-analysis-plan-post/);
  });
});
