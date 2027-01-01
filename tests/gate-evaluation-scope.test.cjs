'use strict';

/**
 * Evaluation-scope resolver (#5164, epic #5056, ADR-5057 §4 second bullet).
 *
 * Behavioral tests against real git fixtures: the scope is the UNION of the unit's own commits'
 * file sets (never a range), only branch-reachable commits count, an empty union degrades loudly,
 * and everything the union drops is named by path. Git failure is injected through the resolver's
 * `execGit` seam (never a mode-bit trick).
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');

const { cleanup, runGsdTools } = require('./helpers.cjs');
const { gitOrThrow, throwIfFailed } = require('./helpers/git-fixture.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const {
  resolveEvaluationScope: resolveWithGit,
  evaluateEvaluationScope: evaluateWithGit,
  extractTaskCommitRefs,
  planSubjectPattern,
  qualifiedPlanSubjectPattern,
  isSafeRefArgument,
  parseGitVersion,
  remergeDiffSupported,
  SCOPE_EXCLUSION_PATHSPECS,
  silentCheckout,
  silentListedRepositories,
  checkoutRepository,
  commitRepositories,
} = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { readModifiedFilesContent } = require('../gsd-core/bin/lib/decision-coverage-support.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

// What the resolver answers must not depend on how long git takes: under load a git call can pass the product's 10 s
// default, and the scope is then `unresolvable`. Every in-process git call made for the resolver here, including the ones
// an injected runner delegates, gets the test seam's backstop instead. The CLI tests keep the product's default.
const realExecGit = (args, opts) => execGit(args, { ...opts, timeout: SEAM_DEFAULT_TIMEOUT_MS });
const resolveEvaluationScope = (ctx, unit, options) => resolveWithGit(ctx, unit, { execGit: realExecGit, ...options });
const evaluateEvaluationScope = (input) => evaluateWithGit({ execGit: realExecGit, ...input });

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@test.io',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@test.io',
};
const PHASE_DIR = '.planning/phases/03-scope';

const dirs = [];
afterEach(() => { while (dirs.length > 0) cleanup(dirs.pop()); });

function write(dir, rel, content) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function makeRepo({ deferScaffold = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-'));
  dirs.push(dir);
  const git = (...args) => gitOrThrow(args, { cwd: dir, env: { ...process.env, ...IDENTITY } }).trim();
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test.io');
  git('config', 'user.name', 'Test');
  const scaffold = () => {
    write(dir, '.planning/config.json', '{}');
    write(dir, `${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
    git('add', '.');
    git('commit', '-m', 'docs(03): scaffold phase');
  };
  if (!deferScaffold) scaffold();
  return { dir, git, scaffold };
}

/** Commit one real file; returns the full sha. */
function commit(repo, rel, message, content = `${rel}\n`) {
  write(repo.dir, rel, content);
  repo.git('add', rel);
  repo.git('commit', '-m', message);
  return repo.git('rev-parse', 'HEAD');
}

/** Write a SUMMARY whose `## Task Commits` rows name `shas`, and commit it. */
function summarize(repo, shas, name = '03-01-SUMMARY.md') {
  const rows = shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: work** - \`${sha}\``).join('\n');
  commit(repo, `${PHASE_DIR}/${name}`, 'docs(03-01): summary', `# Summary\n\n## Task Commits\n\n${rows}\n\n## Next\n`);
}

describe('resolveEvaluationScope — phase unit', () => {
  test('[happy] scope is the union of the task commits\' own file sets', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.equal(scope.reason, null);
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scope.commits.map((c) => c.sha), [a, b]);
    assert.deepEqual(scope.commits[0].files, ['src/a.js']);
    assert.deepEqual(scope.unreachable, []);
  });

  test('a project folder "p " beside a repository "p" has the scope of its own commits', (t) => {
    if (process.platform === 'win32') return t.skip('Windows drops a trailing space of a file name');
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-space-'));
    dirs.push(holder);
    const env = { ...process.env, ...IDENTITY };
    for (const name of ['p', 'p ']) gitOrThrow(['init', '--initial-branch=main', path.join(holder, name)], { cwd: holder, env });
    const dir = path.join(holder, 'p ');
    const repo = { dir, git: (...args) => gitOrThrow(args, { cwd: dir, env }).trim() };
    write(dir, '.planning/config.json', '{}');
    commit(repo, `${PHASE_DIR}/03-CONTEXT.md`, 'docs(03): scaffold phase');
    summarize(repo, [commit(repo, 'src/a.js', 'feat(03-01): a')]);
    assert.deepEqual(resolveEvaluationScope(resolveProjectContext(dir), { kind: 'phase', phase: '3' }).files, ['src/a.js']);
  });

  test('[regression #3926] interleaved non-phase commits stay out of scope and are named', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/quick-task.js', 'fix(quick): unrelated work');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scope.outsideUnion, ['other/quick-task.js']);
  });

  test('[regression #3926] post-phase work landed after the last task commit is not in scope', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    commit(repo, 'src/later-phase.js', 'feat(04-01): next phase');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[hostile] a task commit that lives only on another branch is named and excluded', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    repo.git('checkout', '-b', 'side');
    const side = commit(repo, 'src/side.js', 'feat(03-01): side only');
    repo.git('checkout', 'main');
    summarize(repo, [a, side]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.deepEqual(scope.unreachable, [side]);
  });

  test('[negative] no SUMMARY degrades to the phase range and says why', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-summary');
    assert.equal(scope.source, 'phase-range');
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.notEqual(scope.rangeBase, null);
  });

  test('[negative] a SUMMARY with no task rows degrades', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, `${PHASE_DIR}/03-01-SUMMARY.md`, 'docs(03-01): summary', '# Summary\n\n## Task Commits\n\nnone\n\n## Next\n');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-task-commit-rows');
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[negative] ids no object answers to degrade, named, never an empty resolved scope', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const ghost = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    summarize(repo, [ghost]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-reachable-task-commits');
    assert.deepEqual(scope.unreachable, [ghost]);
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[negative] a planning-only phase never becomes an empty scope that reviews nothing', () => {
    const repo = makeRepo();
    const planning = commit(repo, `${PHASE_DIR}/03-01-NOTES.md`, 'docs(03-01): notes');
    summarize(repo, [planning]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'empty-after-exclusions');
    assert.equal(scope.source, 'phase-range');
  });

  test('[negative] a phase directory git never saw has no anchor: unresolvable, not empty', () => {
    const repo = makeRepo();
    write(repo.dir, '.planning/phases/04-fresh/04-CONTEXT.md', 'untracked\n');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '4' });
    assert.equal(scope.status, 'unresolvable');
    assert.match(scope.reason, /no-phase-start-anchor$/);
    assert.deepEqual(scope.files, []);
  });

  test('[negative] an unknown phase is unresolvable', () => {
    const repo = makeRepo();
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '9' });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'phase-dir-not-found');
  });

  test('[negative] scoped paths deleted later are named, not silently counted', () => {
    const repo = makeRepo();
    const keep = commit(repo, 'src/keep.js', 'feat(03-01): keep');
    const gone = commit(repo, 'src/gone.js', 'feat(03-01): gone');
    repo.git('rm', 'src/gone.js');
    repo.git('commit', '-m', 'chore: later removal');
    summarize(repo, [keep, gone]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.changedFiles, ['src/gone.js', 'src/keep.js']);
    assert.deepEqual(scope.files, ['src/keep.js']);
    assert.deepEqual(scope.missingOnDisk, ['src/gone.js']);
  });

  test('[boundary #5751] a phase branch merged into its base contributes only its task commits, not the clean merge', () => {
    const repo = makeRepo();
    repo.git('checkout', '-b', 'side');
    const task = commit(repo, 'src/merged.js', 'feat(03-01): on side');
    repo.git('checkout', 'main');
    commit(repo, 'src/main-only.js', 'feat(03-01): on main');
    repo.git('merge', '--no-ff', 'side', '-m', 'feat(03-01): merge side');
    const merge = repo.git('rev-parse', 'HEAD');
    summarize(repo, [task, merge]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['src/merged.js']);
    assert.deepEqual(scope.commits[1].files, []);
  });

  test('[boundary] `since` drops that commit and its ancestors (wave scoping)', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { since: a });
    assert.deepEqual(scope.files, ['src/b.js']);
    assert.equal(scope.rangeBase, a);
  });

  test('[independence] exclusions never reach the scope', () => {
    const repo = makeRepo();
    write(repo.dir, 'package-lock.json', '{}\n');
    repo.git('add', 'package-lock.json');
    write(repo.dir, 'src/a.js', 'a\n');
    repo.git('add', 'src/a.js');
    repo.git('commit', '-m', 'feat(03-01): a and lockfile');
    summarize(repo, [repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.ok(SCOPE_EXCLUSION_PATHSPECS.includes(':!package-lock.json'));
  });
});

// ─── #5751: a merge commit contributes only what the merge itself changed ─────

/** A runner over real git that answers `git --version` with `version` and records remerge-diff use. */
function gitReporting(version) {
  const calls = { remerge: 0 };
  const runner = (args, opts) => {
    if (args[0] === '--version') return { exitCode: 0, stdout: `git version ${version}\n`, stderr: '', signal: null, error: null, timedOut: false };
    if (args.includes('--remerge-diff')) calls.remerge += 1;
    return realExecGit(args, opts);
  };
  return { runner, calls };
}

/**
 * phase branch with one task commit, base with `src/base.js`; returns the repo and the task sha. The
 * phase directory is scaffolded ON the phase branch, after the fork point, so `rangeBase` is the fork
 * commit (not the empty tree) and a catch-up merge forks at the phase start (#5751).
 */
function divergedRepo() {
  const repo = makeRepo({ deferScaffold: true });
  commit(repo, 'src/shared.js', 'chore: shared', 'v0\n');
  repo.git('checkout', '-b', 'phase');
  repo.scaffold();
  const task = commit(repo, 'src/phase.js', 'feat(03-01): phase work');
  repo.git('checkout', 'main');
  commit(repo, 'src/base.js', 'feat: base work');
  repo.git('checkout', 'phase');
  return { repo, task };
}

// ─── #6272: a signed commit must be read whatever the user's `log.showSignature` ──
// With `log.showSignature=true` git prints the signature check (`gpg:` lines) before a signed commit's record, so a
// log parser that expects a sha first dropped the commit. A fake `gpg.program` stands in for a real key: git runs it
// for any commit carrying a `gpgsig` header and prints what it writes, exactly as it would for a real signature.
describe('resolveEvaluationScope — signed commits with log.showSignature=true (#6272)', () => {
  const skipWindows = process.platform === 'win32' && 'the fake gpg.program is a POSIX shell script';

  /** A repo whose git config shows signatures and verifies them with a fake gpg that prints `gpg:` lines. */
  function signingRepo() {
    const repo = makeRepo();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-fake-gpg-'));
    dirs.push(bin);
    const gpg = path.join(bin, 'fakegpg');
    fs.writeFileSync(gpg, '#!/bin/sh\necho "gpg: Signature made Mon Nov 20 2023" >&2\necho "gpg: Good signature from \\"Test\\"" >&2\necho "[GNUPG:] GOODSIG 1234 Test"\nexit 0\n', { mode: 0o755 });
    repo.git('config', 'gpg.program', gpg);
    repo.git('config', 'log.showSignature', 'true');
    repo.bin = bin;
    return repo;
  }

  /** Commit `rel` with a `gpgsig` header (written as a raw commit object); returns the full sha. */
  function signedCommit(repo, rel, message) {
    write(repo.dir, rel, `${rel}\n`);
    repo.git('add', rel);
    const tree = repo.git('write-tree');
    const parent = repo.git('rev-parse', 'HEAD');
    const body = `tree ${tree}\nparent ${parent}\nauthor Test <test@test.io> 1700000000 +0000\ncommitter Test <test@test.io> 1700000000 +0000\n`
      + `gpgsig -----BEGIN PGP SIGNATURE-----\n \n fakesignature\n -----END PGP SIGNATURE-----\n\n${message}\n`;
    const file = path.join(repo.bin, `commit-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(file, body);
    const sha = repo.git('hash-object', '-t', 'commit', '-w', file);
    repo.git('update-ref', 'HEAD', sha);
    repo.git('reset', '--hard', 'HEAD');
    return sha;
  }

  test('[control] the fixture really makes git print the signature check before a record', { skip: skipWindows }, () => {
    const repo = signingRepo();
    signedCommit(repo, 'src/a.js', 'feat(03-01): signed');
    const shown = repo.git('log', '-n1', '--format=%H%x1f%s');
    assert.match(shown, /^gpg: /m, 'with the setting on, gpg lines come before the record');
    assert.equal(repo.git('log', '-n1', '--no-show-signature', '--format=%H%x1f%s').split('\x1f')[1], 'feat(03-01): signed');
  });

  test('[regression] the task commits a SUMMARY names are read when one is signed', { skip: skipWindows }, () => {
    const repo = signingRepo();
    const a = signedCommit(repo, 'src/a.js', 'feat(03-01): signed task');
    const b = commit(repo, 'src/b.js', 'feat(03-01): plain task');
    summarize(repo, [a, b]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.commits.map((c) => c.sha), [a, b]);
    assert.deepEqual(scope.changedFiles, ['src/a.js', 'src/b.js']);
  });

  test('[regression] the phase-range commits are read when one is signed', { skip: skipWindows }, () => {
    const repo = signingRepo();
    const a = signedCommit(repo, 'src/a.js', 'feat(03-01): signed work');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.source, 'phase-range');
    assert.ok(scope.commits.some((c) => c.sha === a), `the signed commit must be listed: ${JSON.stringify(scope.commits)}`);
    assert.deepEqual(scope.changedFiles, ['src/a.js']);
  });

  test('[regression] a plan-subject lookup lists a signed commit', { skip: skipWindows }, () => {
    const repo = signingRepo();
    const a = signedCommit(repo, 'src/a.js', 'feat(03-01): signed work');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { includeFiles: true });
    assert.deepEqual(scope.commits.map((c) => c.sha), [a]);
    assert.deepEqual(scope.changedFiles, ['src/a.js']);
  });

  test('[contract] every git log and git show the resolver runs states --no-show-signature, on every path', { skip: skipWindows }, () => {
    const logs = [];
    const runner = (args, opts) => {
      if (args.includes('log') || args.includes('show')) logs.push(args);
      return realExecGit(args, opts);
    };
    const repo = signingRepo();
    const a = signedCommit(repo, 'src/a.js', 'feat(03-01): signed work');
    summarize(repo, [a]);
    resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { execGit: runner, includeFiles: true });
    const diverged = divergedRepo();
    diverged.repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(diverged.repo, [diverged.task, diverged.repo.git('rev-parse', 'HEAD')]);
    resolveEvaluationScope(resolveProjectContext(diverged.repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    assert.ok(logs.some((argv) => argv.includes('show')), 'the merge scenario runs git show');
    assert.ok(logs.some((argv) => argv.includes('log')), 'the resolver runs git log');
    for (const argv of logs) {
      const flag = argv.indexOf('--no-show-signature');
      assert.ok(flag !== -1, `git ${argv.join(' ')} must state --no-show-signature`);
      const dashes = argv.indexOf('--');
      assert.ok(dashes === -1 || flag < dashes, `git ${argv.join(' ')}: the flag must come before the pathspec separator`);
      if (argv.includes('--name-only')) {
        assert.ok(argv.includes('diff.relative=false'), `git ${argv.join(' ')} lists names, so it must not honor diff.relative`);
      }
    }
  });

  test('[regression] the all-branches and commits-only reads list a signed commit', { skip: skipWindows }, () => {
    const repo = signingRepo();
    const a = signedCommit(repo, 'src/a.js', 'feat(03-01): signed work');
    const allBranches = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { allBranches: true, includeFiles: true });
    assert.deepEqual(allBranches.commits.map((c) => c.sha), [a]);
    assert.deepEqual(allBranches.changedFiles, ['src/a.js']);
    const commitsOnly = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { commitsOnly: true });
    assert.deepEqual(commitsOnly.commits.map((c) => c.sha), [a]);
  });

  test('[control] an unsigned history resolves the same with the setting on', { skip: skipWindows }, () => {
    const repo = signingRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): plain');
    summarize(repo, [a]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.changedFiles, ['src/a.js']);
  });
});

describe('resolveEvaluationScope — merge commits contribute only their own changes (#5751)', () => {
  test('[regression] a clean catch-up merge (base merged INTO the phase) adds none of the base files', () => {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    const merge = repo.git('rev-parse', 'HEAD');
    summarize(repo, [task, merge]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
    assert.deepEqual(scope.commits[1].files, []);
  });

  test('[regression] a catch-up merge that resolved a conflict contributes the resolved file only', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', 'main');
    commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
    repo.git('checkout', 'phase');
    commit(repo, 'src/shared.js', 'feat(03-01): phase edits shared', 'phase\n');
    assert.throws(() => repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up'));
    write(repo.dir, 'src/shared.js', 'resolved\n');
    repo.git('add', 'src/shared.js');
    repo.git('commit', '-m', 'chore: catch up with main');
    const merge = repo.git('rev-parse', 'HEAD');
    summarize(repo, [task, merge]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.commits[1].files, ['src/shared.js']);
    assert.deepEqual(scope.changedFiles, ['src/phase.js', 'src/shared.js']);
    assert.ok(!scope.changedFiles.includes('src/base.js'));
  });

  test('[independence] both merge orientations of the same clean history give the same answer', () => {
    const catchUp = divergedRepo();
    catchUp.repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up');
    summarize(catchUp.repo, [catchUp.task, catchUp.repo.git('rev-parse', 'HEAD')]);
    const intoBase = divergedRepo();
    intoBase.repo.git('checkout', 'main');
    intoBase.repo.git('merge', '--no-ff', 'phase', '-m', 'chore: land phase');
    summarize(intoBase.repo, [intoBase.task, intoBase.repo.git('rev-parse', 'HEAD')]);
    const a = resolveEvaluationScope(resolveProjectContext(catchUp.repo.dir), { kind: 'phase', phase: '3' });
    const b = resolveEvaluationScope(resolveProjectContext(intoBase.repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(a.changedFiles, ['src/phase.js']);
    assert.deepEqual(b.changedFiles, a.changedFiles);
  });

  test('[independence] a plan-subject unit reads a merge the same way', () => {
    const { repo } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'feat(03-01): merge main');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { includeFiles: true });
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
  });

  test('[boundary] a clean octopus merge contributes nothing', () => {
    const repo = makeRepo();
    const tips = ['o1', 'o2'];
    const tasks = [];
    for (const name of tips) {
      repo.git('checkout', '-b', name, 'main');
      tasks.push(commit(repo, `src/${name}.js`, `feat(03-01): ${name}`));
    }
    repo.git('checkout', 'main');
    commit(repo, 'src/main-only.js', 'feat: main');
    repo.git('merge', '--no-ff', 'o1', 'o2', '-m', 'chore: octopus');
    const merge = repo.git('rev-parse', 'HEAD');
    assert.equal(repo.git('rev-list', '--parents', '-n', '1', merge).split(' ').length, 4);
    summarize(repo, [tasks[0], merge]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.commits[1].files, []);
    assert.deepEqual(scope.changedFiles, ['src/o1.js']);
  });

  test('[independence] non-merge commits and path exclusions behave as before', () => {
    const { repo, task } = divergedRepo();
    write(repo.dir, 'package-lock.json', '{}\n');
    repo.git('add', 'package-lock.json');
    write(repo.dir, 'src/second.js', 's\n');
    repo.git('add', 'src/second.js');
    repo.git('commit', '-m', 'feat(03-01): second and lockfile');
    const second = repo.git('rev-parse', 'HEAD');
    summarize(repo, [task, second]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.changedFiles, ['src/phase.js', 'src/second.js']);
  });

  test('[independence] exclusions apply to a conflict resolution in a merge', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', 'main');
    commit(repo, 'package-lock.json', 'chore: base lock', '{"a":1}\n');
    repo.git('checkout', 'phase');
    commit(repo, 'package-lock.json', 'chore: phase lock', '{"b":2}\n');
    assert.throws(() => repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up'));
    write(repo.dir, 'package-lock.json', '{}\n');
    repo.git('add', 'package-lock.json');
    repo.git('commit', '-m', 'chore: catch up');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
  });

  test('[fallback] on a git without --remerge-diff a merge contributes nothing, even with a resolution', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', 'main');
    commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
    repo.git('checkout', 'phase');
    commit(repo, 'src/shared.js', 'feat(03-01): phase edits shared', 'phase\n');
    assert.throws(() => repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up'));
    write(repo.dir, 'src/shared.js', 'resolved\n');
    repo.git('add', 'src/shared.js');
    repo.git('commit', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const { runner, calls } = gitReporting('2.35.1');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
    assert.ok(!scope.changedFiles.includes('src/base.js'));
    assert.equal(calls.remerge, 0);
  });

  test('[boundary] remerge-diff is used from git 2.36.0 and not at 2.35.9 (limit-1, limit, limit+1)', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', 'main');
    commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
    repo.git('checkout', 'phase');
    commit(repo, 'src/shared.js', 'feat(03-01): phase edits shared', 'phase\n');
    assert.throws(() => repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up'));
    write(repo.dir, 'src/shared.js', 'resolved\n');
    repo.git('add', 'src/shared.js');
    repo.git('commit', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const used = (version) => {
      const { runner, calls } = gitReporting(version);
      resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
      return calls.remerge > 0;
    };
    assert.equal(used('2.35.9'), false);
    assert.equal(used('2.36.0'), true);
    assert.equal(used('2.36.1'), true);
    assert.equal(used('3.0.0'), true);
    assert.equal(used('2.54.0 (Apple Git-157)'), true);
    assert.equal(used('garbled'), false);
  });
});

/** A catch-up merge of `main` into `phase` that resolved a conflict on src/shared.js; returns the merge sha. */
function resolvedCatchUp(repo) {
  repo.git('checkout', 'main');
  commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
  repo.git('checkout', 'phase');
  commit(repo, 'src/shared.js', 'feat(03-01): phase edits shared', 'phase\n');
  assert.throws(() => repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up'));
  write(repo.dir, 'src/shared.js', 'resolved\n');
  repo.git('add', 'src/shared.js');
  repo.git('commit', '-m', 'chore: catch up with main');
  return repo.git('rev-parse', 'HEAD');
}

describe('resolveEvaluationScope — outsideUnion and merge-only scopes (#5751)', () => {
  test('[regression] a listed clean catch-up merge does not put the base delta in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    commit(repo, 'src/unlisted.js', 'feat: phase work no SUMMARY lists');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
    assert.ok(!scope.outsideUnion.includes('src/base.js'));
    assert.deepEqual(scope.outsideUnion, ['src/unlisted.js']);
  });

  test('[regression] a listed resolved catch-up merge does not put the base delta in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    summarize(repo, [task, resolvedCatchUp(repo)]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js', 'src/shared.js']);
    assert.deepEqual(scope.outsideUnion, []);
  });

  test('[independence] a phase branch merged into its base still names the base work no SUMMARY lists', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', 'main');
    repo.git('merge', '--no-ff', 'phase', '-m', 'chore: land phase');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.outsideUnion, ['src/base.js']);
  });

  test('[boundary] a SUMMARY listing only a clean phase-into-base merge degrades to the phase range', () => {
    const { repo } = divergedRepo();
    repo.git('checkout', 'main');
    repo.git('merge', '--no-ff', 'phase', '-m', 'chore: land phase');
    summarize(repo, [repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'merge-only-task-commits');
    assert.equal(scope.source, 'phase-range');
    assert.ok(scope.files.includes('src/phase.js'));
  });

  test('[boundary] a SUMMARY listing only a conflict-resolving merge degrades, not resolved to the resolution alone', () => {
    const { repo } = divergedRepo();
    summarize(repo, [resolvedCatchUp(repo)]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'merge-only-task-commits');
    assert.ok(scope.files.includes('src/phase.js'));
  });

  test('[negative] the verb reports a merge-only SUMMARY as advisory, never pass', () => {
    const { repo } = divergedRepo();
    repo.git('checkout', 'main');
    repo.git('merge', '--no-ff', 'phase', '-m', 'chore: land phase');
    summarize(repo, [repo.git('rev-parse', 'HEAD')]);
    const result = evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '3'] });
    assert.equal(result.outcome, 'advisory');
    assert.equal(result.payload.reason, 'merge-only-task-commits');
    assert.equal(result.payload.status, 'degraded');
  });

  test('[boundary] a lockfile-only task commit beside a clean merge is not merge-only', () => {
    const { repo } = divergedRepo();
    const lock = commit(repo, 'package-lock.json', 'feat(03-01): lockfile', '{"a":1}\n');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [lock, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'empty-after-exclusions');
  });

  test('[boundary] a lockfile-only task commit beside a conflict-resolving merge resolves to the resolution', () => {
    const { repo } = divergedRepo();
    const lock = commit(repo, 'package-lock.json', 'feat(03-01): lockfile', '{"a":1}\n');
    const merge = resolvedCatchUp(repo);
    summarize(repo, [lock, merge]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.deepEqual(scope.changedFiles, ['src/shared.js']);
  });

  test('[regression] unlisted phase work on a sub-branch merged into the phase stays in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', '-b', 'sub');
    commit(repo, 'src/sub.js', 'feat(03-01): sub-branch work no SUMMARY lists');
    repo.git('checkout', 'phase');
    commit(repo, 'src/phase-two.js', 'feat(03-01): second phase commit');
    repo.git('merge', '--no-ff', 'sub', '-m', 'chore: merge sub-branch');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/sub.js'));
    assert.ok(scope.outsideUnion.includes('src/phase-two.js'));
  });

  test('[regression] a sub-branch forked from an UNLISTED phase commit is never subtracted (fork-point rule)', () => {
    const { repo, task } = divergedRepo();
    commit(repo, 'src/unlisted.js', 'feat(03-01): unlisted phase commit');
    repo.git('checkout', '-b', 'sub');
    commit(repo, 'src/sub.js', 'feat(03-01): sub-branch work no SUMMARY lists');
    repo.git('checkout', 'phase');
    commit(repo, 'src/phase-two.js', 'feat(03-01): second phase commit');
    repo.git('merge', '--no-ff', 'sub', '-m', 'chore: merge sub-branch');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/sub.js'), 'the fork point is phase work, so the side is phase work');
    assert.ok(scope.outsideUnion.includes('src/unlisted.js'));
  });

  test('[boundary] the first catch-up forks at the phase start and is subtracted; a second catch-up is reported (accepted cost)', () => {
    const { repo, task } = divergedRepo();
    const first = (() => { repo.git('merge', '--no-ff', 'main', '-m', 'chore: first catch up'); return repo.git('rev-parse', 'HEAD'); })();
    repo.git('checkout', 'main');
    commit(repo, 'src/base-two.js', 'feat: more base work');
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: second catch up');
    summarize(repo, [task, first, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'the first catch-up forks at the phase start');
    // The second catch-up forks at the first catch-up\'s main commit, after the phase start: the
    // resolver cannot tell it from a sub-branch, so it errs toward reporting (advisory false positive).
    assert.ok(scope.outsideUnion.includes('src/base-two.js'));
  });

  test('[boundary] a merge with no merge-base subtracts nothing', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', '--orphan', 'unrelated');
    repo.git('rm', '-rf', '.');
    commit(repo, 'src/orphan.js', 'feat: unrelated history');
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', '--allow-unrelated-histories', 'unrelated', '-m', 'chore: merge unrelated');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/orphan.js'));
  });

  test('[boundary] a phase directory that arrived with the root commit (empty-tree rangeBase) subtracts nothing', () => {
    const repo = makeRepo();
    repo.git('checkout', '-b', 'phase');
    const task = commit(repo, 'src/phase.js', 'feat(03-01): phase work');
    repo.git('checkout', 'main');
    commit(repo, 'src/base.js', 'feat: base work');
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/base.js'));
  });

  test('[boundary] a merge-base check that times out subtracts nothing', () => {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const runner = (args, opts) => (args[0] === 'merge-base' && args[1] !== '--is-ancestor'
      ? { exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true }
      : realExecGit(args, opts));
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/base.js'));
  });

  test('[regression] an unlisted phase edit to a file the base also touched stays in outsideUnion after a catch-up merge', () => {
    const { repo, task } = divergedRepo();
    const body = 'a\n1\n2\n3\n4\n5\n6\n7\nz\n';
    repo.git('checkout', 'main');
    commit(repo, 'src/many.js', 'feat: base adds many', body);
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: first catch up');
    repo.git('checkout', 'main');
    commit(repo, 'src/many.js', 'feat: base appends to many', `${body}base-tail\n`);
    repo.git('checkout', 'phase');
    commit(repo, 'src/many.js', 'feat: unlisted phase edit of many', body.replace('a\n', 'phase-head\n'));
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: second catch up');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/many.js'));
  });

  test('[regression] an unlisted phase edit made AFTER the catch-up merge stays in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', 'main');
    commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    const catchUp = repo.git('rev-parse', 'HEAD');
    commit(repo, 'src/shared.js', 'feat: unlisted edit of shared after the catch-up', 'phase-edit\n');
    const later = commit(repo, 'src/phase2.js', 'feat(03-01): phase work 2');
    summarize(repo, [task, catchUp, later]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/shared.js'), 'the unlisted post-merge edit is named');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'a base file no phase commit touched is still subtracted');
  });

  test('[independence] a catch-up with a later unlisted edit to a non-base file still subtracts the base delta', () => {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    const catchUp = repo.git('rev-parse', 'HEAD');
    commit(repo, 'src/unlisted.js', 'feat: unlisted phase edit of a non-base file');
    const later = commit(repo, 'src/phase2.js', 'feat(03-01): phase work 2');
    summarize(repo, [task, catchUp, later]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'the base delta is still subtracted');
    assert.ok(scope.outsideUnion.includes('src/unlisted.js'), 'the unlisted phase edit is named');
  });

  test('[independence] a plan unit whose only matches are merges says merge-only', () => {
    const repo = makeRepo();
    commit(repo, 'src/shared.js', 'chore: shared', 'v0\n');
    repo.git('checkout', '-b', 'phase');
    commit(repo, 'src/phase.js', 'chore: phase work');
    repo.git('checkout', 'main');
    commit(repo, 'src/base.js', 'feat: base work');
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', 'main', '-m', 'feat(03-01): merge main');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { includeFiles: true });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.commits.length, 1);
    assert.deepEqual(scope.changedFiles, []);
    assert.equal(scope.reason, 'merge-only');
  });

  test('[independence] a plan unit whose commits are not merges keeps empty-after-exclusions', () => {
    const repo = makeRepo();
    write(repo.dir, 'package-lock.json', '{}\n');
    repo.git('add', 'package-lock.json');
    repo.git('commit', '-m', 'feat(03-01): lockfile only');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { includeFiles: true });
    assert.equal(scope.reason, 'empty-after-exclusions');
  });

  test('[boundary] a merge failing under remerge-diff names its subcommand, not the -c option', () => {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const runner = (args, opts) => (args.includes('--remerge-diff')
      ? { exitCode: 128, stdout: '', stderr: 'fatal: bad object', signal: null, error: null, timedOut: false }
      : realExecGit(args, opts));
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-failed:show');
  });

  test('[boundary] reading each commit spawns no per-commit rev-list --parents', () => {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    let parentLookups = 0;
    const runner = (args, opts) => {
      if (args[0] === 'rev-list' && args.includes('--parents')) parentLookups += 1;
      return realExecGit(args, opts);
    };
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
    assert.equal(parentLookups, 0);
  });
});

/** A file body whose first and last lines can change independently (so two edits merge cleanly). */
function spreadBody(top, bottom) {
  return `${top}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n${bottom}\n`;
}

const FAILED_GIT = { exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true };

describe('resolveEvaluationScope — phase-side merges and per-merge failure isolation (#5751)', () => {
  test('[regression] an unlisted phase-side merge\'s own edit to a file the base later touches stays in outsideUnion', () => {
    const repo = makeRepo({ deferScaffold: true });
    commit(repo, 'src/shared.js', 'chore: shared', 'v0\n');
    commit(repo, 'src/G.js', 'chore: G', spreadBody('t0', 'b0'));
    repo.git('checkout', '-b', 'phase');
    repo.scaffold();
    const task = commit(repo, 'src/p.js', 'feat(03-01): p');
    repo.git('checkout', '-b', 'sub');
    commit(repo, 'src/other.js', 'feat: sub other');
    repo.git('checkout', 'phase');
    commit(repo, 'src/q.js', 'feat: phase q');
    repo.git('merge', '--no-ff', '--no-commit', 'sub');
    write(repo.dir, 'src/G.js', spreadBody('t0', 'b-evil'));
    repo.git('add', 'src/G.js');
    repo.git('commit', '-m', 'chore: merge sub (with an edit of G)');
    repo.git('checkout', 'main');
    commit(repo, 'src/G.js', 'feat: base edits G', spreadBody('t-base', 'b0'));
    repo.git('checkout', 'phase');
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/G.js'), 'the unlisted merge edited G on the phase side');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'a base-only file is still subtracted');
  });

  /** A listed clean catch-up merge; with no failure injected `src/base.js` is not in outsideUnion. */
  function catchUpRepo() {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    summarize(repo, [task, repo.git('rev-parse', 'HEAD')]);
    return repo;
  }

  test('[independence] with no failure injected the catch-up delta is subtracted', () => {
    const repo = catchUpRepo();
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.ok(!scope.outsideUnion.includes('src/base.js'));
  });

  // `rev-list <p2> ^<base> --`: the revision list ends with the `--` terminator (#6179).
  const isRevListNeg = (args) => args[0] === 'rev-list' && args.length === 4 && args[2].startsWith('^') && args[3] === '--';
  const failing = [
    ['the second-side rev-list', () => { let n = 0; return (args) => isRevListNeg(args) && (n += 1) === 1; }],
    ['the second-parent ancestry rev-list', () => { let n = 0; return (args) => isRevListNeg(args) && (n += 1) === 2; }],
    ['the merge-base --all', () => (args) => args[0] === 'merge-base' && args[1] === '--all'],
    ['the phase-side log', () => (args) => args.includes('log') && args.includes('--name-only')],
    ['the merge-vs-first-parent diff', () => (args) => args.includes('diff') && args.some((a) => /^[0-9a-f]{40}\^1\.\.[0-9a-f]{40}$/.test(a))],
  ];
  for (const [label, makeMatcher] of failing) {
    test(`[boundary] a timeout in ${label} subtracts nothing for that merge and does not fail the scope`, () => {
      const repo = catchUpRepo();
      const matches = makeMatcher();
      let hit = 0;
      const runner = (args, opts) => {
        if (matches(args)) { hit += 1; return FAILED_GIT; }
        return realExecGit(args, opts);
      };
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
      assert.ok(hit > 0, 'the injected call was reached');
      assert.equal(scope.status, 'resolved');
      assert.ok(scope.outsideUnion.includes('src/base.js'));
    });
  }

  test('[boundary] listed phase commits cost no per-commit merge-base --is-ancestor against the second parent', () => {
    const { repo } = divergedRepo();
    const tasks = [];
    for (let i = 0; i < 5; i += 1) tasks.push(commit(repo, `src/t${i}.js`, `feat(03-01): task ${i}`));
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    const merge = repo.git('rev-parse', 'HEAD');
    summarize(repo, [...tasks, merge]);
    const mainTip = repo.git('rev-parse', 'main');
    let against = 0;
    const runner = (args, opts) => {
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[3] === mainTip) against += 1;
      return realExecGit(args, opts);
    };
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: runner });
    assert.equal(scope.status, 'resolved');
    assert.ok(!scope.outsideUnion.includes('src/base.js'));
    assert.equal(against, 0);
  });

  test('[regression] a listed non-merge commit that is an ancestor of the second parent still blocks subtraction', () => {
    const { repo, task } = divergedRepo();
    repo.git('checkout', '-b', 'sub');
    const subTask = commit(repo, 'src/sub.js', 'feat(03-01): sub work');
    repo.git('checkout', 'phase');
    commit(repo, 'src/phase-two.js', 'feat(03-01): second phase commit');
    repo.git('merge', '--no-ff', 'sub', '-m', 'chore: merge sub');
    summarize(repo, [task, subTask, repo.git('rev-parse', 'HEAD')]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/phase-two.js'));
  });
});

describe('parseGitVersion / remergeDiffSupported (#5751)', () => {
  test('[boundary] pins real `git --version` shapes and garbage', () => {
    assert.deepEqual(parseGitVersion('git version 2.45.1.windows.1\n'), { major: 2, minor: 45 });
    assert.deepEqual(parseGitVersion('git version 2.36.0-rc0'), { major: 2, minor: 36 });
    assert.deepEqual(parseGitVersion('git version 2.54.0 (Apple Git-157)'), { major: 2, minor: 54 });
    for (const garbage of ['', 'garbled', 'git version', 'git version 2', 'version x.y']) {
      assert.equal(parseGitVersion(garbage), null);
      assert.equal(remergeDiffSupported(garbage), false);
    }
    assert.equal(remergeDiffSupported('git version 2.35.9'), false);
    assert.equal(remergeDiffSupported('git version 2.36.0-rc0'), true);
    assert.equal(remergeDiffSupported('git version 2.45.1.windows.1'), true);
    assert.equal(remergeDiffSupported('git version 3.0.0'), true);
    assert.equal(remergeDiffSupported('git version 1.99.9'), false);
  });

  test('[property] for any a.b.c and suffix, support is exactly a > 2 or (a = 2 and b >= 36)', () => {
    const suffix = fc.constantFrom('', '-rc0', '.windows.1', ' (Apple Git-157)', '.vfs.0.1');
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 999 }), fc.integer({ min: 0, max: 999 }), fc.integer({ min: 0, max: 999 }), suffix,
      (a, b, c, tail) => {
        const text = `git version ${a}.${b}.${c}${tail}\n`;
        assert.deepEqual(parseGitVersion(text), { major: a, minor: b });
        assert.equal(remergeDiffSupported(text), a > 2 || (a === 2 && b >= 36));
      },
    ));
  });
});

describe('extractTaskCommitRefs', () => {
  test('[hostile] a sha in prose, on the metadata line or outside the section is not a task commit', () => {
    const doc = [
      '`1111111` quoted before the section',
      '## Task Commits',
      '',
      'Prose quoting `2222222` is not a row.',
      '**Plan metadata:** `3333333`',
      '1. **Task 1: real** - `4444444`',
      '- **Task 2: two commits** - `5555555` `6666666`',
      '## Next',
      '1. **Task 3: after the section** - `7777777`',
    ].join('\n');
    assert.deepEqual(extractTaskCommitRefs(doc), ['4444444', '5555555', '6666666']);
  });

  test('[property] only hex tokens on task rows inside the section contribute', () => {
    const hex = fc.stringMatching(/^[0-9a-f]{7,40}$/);
    const line = fc.oneof(
      fc.record({ kind: fc.constant('row'), hashes: fc.array(hex, { minLength: 1, maxLength: 3 }) }),
      fc.record({ kind: fc.constant('prose'), hashes: fc.array(hex, { minLength: 1, maxLength: 2 }) }),
      fc.record({ kind: fc.constant('meta'), hashes: fc.array(hex, { minLength: 1, maxLength: 1 }) }),
    );
    fc.assert(fc.property(fc.array(line, { maxLength: 12 }), fc.array(hex, { maxLength: 3 }), (lines, outside) => {
      const body = lines.map((entry, i) => {
        const ticks = entry.hashes.map((h) => `\`${h}\``).join(' ');
        if (entry.kind === 'row') return `${i + 1}. **Task ${i + 1}: t** - ${ticks}`;
        if (entry.kind === 'prose') return `see ${ticks}`;
        return `**Plan metadata:** ${ticks}`;
      });
      const before = outside.map((h, i) => `${i + 1}. **Task ${i + 1}: before** - \`${h}\``);
      const doc = [...before, '## Task Commits', ...body, '## End'].join('\n');
      const expected = lines.filter((e) => e.kind === 'row').flatMap((e) => e.hashes);
      assert.deepEqual(extractTaskCommitRefs(doc), expected);
    }), { seed: 5164, numRuns: 100 });
  });

  test('[property positive control] a document with only prose shas yields none', () => {
    assert.deepEqual(extractTaskCommitRefs('## Task Commits\nsee `abcdef1`\n## End\n'), []);
  });
});

describe('resolveEvaluationScope — plan and quick units', () => {
  test('[happy] subjects match anchored, tolerant of zero padding, `!` and any type', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'tests/a.test.js', 'test(3-1): red');
    commit(repo, 'src/c.js', 'fix(03-01)!: breaking');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'plan-subjects');
    assert.deepEqual(scope.commits.map((c) => c.subject).sort(), ['feat(03-01): a', 'fix(03-01)!: breaking', 'test(3-1): red']);
  });

  test('[boundary] the id boundary: 03-010 and 03-02 and a body line do not match 03-01', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'src/b.js', 'feat(03-010): not this plan');
    commit(repo, 'src/c.js', 'feat(03-02): not this plan');
    commit(repo, 'src/d.js', 'chore: body mention\n\nfeat(03-01): quoted in a body line');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' });
    assert.deepEqual(scope.commits.map((c) => c.subject), ['feat(03-01): a']);
  });

  test('[hostile] ERE metacharacters in a plan id cannot widen the pattern', () => {
    // An id that is not `<phase>-<plan>` is matched LITERALLY, never as a pattern.
    const wildcard = new RegExp(planSubjectPattern('x.*'));
    assert.ok(wildcard.test('test(x.*): red'));
    assert.ok(!wildcard.test('test(xyz): red'), 'a plan named `x.*` is not satisfied by unrelated commits');
    const bracket = new RegExp(planSubjectPattern('a[b]'));
    assert.ok(bracket.test('feat(a[b]): g'));
    assert.ok(!bracket.test('feat(ab): g'));
    const dotted = new RegExp(planSubjectPattern('3.1-2'));
    assert.ok(dotted.test('feat(3.1-2): x'));
    assert.ok(!dotted.test('feat(3x1-2): x'));
    // An empty, over-long or whitespace-bearing id is refused outright.
    assert.equal(planSubjectPattern(''), null);
    assert.equal(planSubjectPattern('a b'), null);
    assert.equal(planSubjectPattern('x'.repeat(201)), null);
    assert.notEqual(planSubjectPattern('x'.repeat(200)), null);
    // The length bound is on the WHOLE id, so a coded id is refused on the same boundary — the
    // configured prefix does not buy back the characters it adds (#5271).
    assert.equal(planSubjectPattern(`PRJ-${'x'.repeat(197)}`, 'PRJ'), null, 'a 201-char coded id');
    assert.notEqual(planSubjectPattern(`PRJ-${'x'.repeat(196)}`, 'PRJ'), null, '200 chars is accepted');
    assert.notEqual(planSubjectPattern(`PRJ-${'x'.repeat(195)}`, 'PRJ'), null, '199 chars is accepted');
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(abc-1): unrelated');
    const literal = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '.*-1' });
    assert.equal(literal.status, 'resolved');
    assert.deepEqual(literal.commits, [], '`.*-1` must not match feat(abc-1)');
    assert.equal(resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '' }).reason, 'invalid-plan-id');
  });

  test('[regression] a project-coded plan id resolves the plan\'s own commits (#5271)', () => {
    // `init.execute-phase` hands out `PRJ-01` where `init.plan-phase` hands out `01`, so the
    // gates' `--plan PRJ-01-01` used to resolve "no-matching-commits" at exit 0 — the honest
    // answer for a plan that has NOT started — for a plan that has.
    const repo = makeRepo();
    write(repo.dir, '.planning/config.json', JSON.stringify({ project_code: 'PRJ' }));
    repo.git('add', '.planning/config.json');
    repo.git('commit', '-m', 'docs(config): set project_code');
    commit(repo, 'src/a.js', 'feat(01-01): a');
    commit(repo, 'src/b.js', 'fix(01-01)!: breaking');
    commit(repo, 'src/c.js', 'feat(01-02): another plan');
    commit(repo, 'src/d.js', 'feat(01-010): not this plan');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: 'PRJ-01-01' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'plan-subjects');
    assert.notEqual(scope.reason, 'no-matching-commits', 'the plan HAS commits, so an empty scope is not the answer');
    assert.deepEqual(
      scope.commits.map((c) => c.subject).sort(),
      ['feat(01-01): a', 'fix(01-01)!: breaking'],
      'the coded id resolves the plan\'s commits, and only its own',
    );
    const bare = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '01-01' });
    assert.deepEqual(
      scope.commits.map((c) => c.sha).sort(),
      bare.commits.map((c) => c.sha).sort(),
      'the coded and bare ids name ONE plan, so they resolve the same commits (#5177 grammar)',
    );
  });

  test('[regression] a coded plan id matches a commit spelled either way (#5271)', () => {
    const matches = (planId, subject, code) => new RegExp(planSubjectPattern(planId, code)).test(subject);
    assert.ok(matches('PRJ-01-01', 'feat(01-01): a', 'PRJ'), 'the executor writes the BARE phase token');
    assert.ok(matches('PRJ-01-01', 'feat(PRJ-01-01): a', 'PRJ'), 'and the coded spelling still resolves');
    assert.ok(matches('PRJ-01-01', 'fix(PRJ-1-1)!: breaking', 'PRJ'), 'zero padding stays tolerant under the code');
    assert.ok(!matches('PRJ-01-01', 'feat(OTHER-01-01): a', 'PRJ'), 'a DIFFERENT project code is a different plan');
    assert.ok(!matches('PRJ-01-01', 'feat(01-010): a', 'PRJ'), 'and the id boundary is unchanged');
    assert.ok(matches('PROJ_V2-03-01', 'feat(03-01): a', 'PROJ_V2'), 'an underscore-bearing code is the project_code grammar');
    assert.ok(!matches('PRJ-01-01', 'feat(01-01): a', null), 'with NO configured code the coded id stays literal (#5271)');
  });

  test('[regression] only the CONFIGURED code is stripped; a lookalike id stays literal (#5271)', () => {
    // The phase-id grammar `^[A-Z][A-Z0-9_]*-(?=\d)`/`i` recognises ANY letter prefix. Stripping it
    // here made `AUTH-01-02` and `setup-1-2` resolve ANOTHER plan's commits (#5271).
    const matches = (planId, subject) => new RegExp(planSubjectPattern(planId, 'PRJ')).test(subject);
    assert.ok(matches('AUTH-01-02', 'feat(AUTH-01-02): its own'), 'a different code matches its own commit');
    assert.ok(!matches('AUTH-01-02', 'feat(01-02): unrelated'), 'and NOT another plan\'s bare commits');
    assert.ok(!matches('AUTH-01-02', 'feat(1-2):'), 'nor the unpadded spelling');
    assert.ok(matches('setup-1-2', 'feat(setup-1-2): its own'), 'a hyphenated plan-file id stays literal');
    assert.ok(!matches('setup-1-2', 'feat(1-2): unrelated'), 'and does not resolve a numbered plan either');
    assert.ok(!matches('setup-1-2', 'feat(01-02): unrelated'), 'nor a padded one');
    assert.ok(!matches('prj-01-01', 'feat(01-01): a'), 'the code match is CASE-SENSITIVE');
    assert.ok(matches('prj-01-01', 'feat(prj-01-01): a'), 'so a lowercase code is matched literally');
    assert.ok(!matches('PRJ-01', 'feat(01): a'), 'a code WITHOUT a plan segment takes the direct split (phase PRJ, plan 01), so it never strips the code');
  });

  test('[regression] the milestone-prefixed coded shape resolves both spellings (#5271)', () => {
    // `PRJ-01-02-03` strips to `01-02-03`, whose plan half still carries a dash, so the literal
    // fall-through previously emitted `PRJ-01-02-03` alone and never the bare spelling.
    const matches = (planId, subject) => new RegExp(planSubjectPattern(planId, 'PRJ')).test(subject);
    assert.equal(planSubjectPattern('PRJ-01-02-03', 'PRJ'), '^[a-z]+\\((PRJ-)?01-02-03\\)!?:',
      'the fall-through literal keeps the OPTIONAL code group, so it is not bare `PRJ-01-02-03`');
    assert.ok(matches('PRJ-01-02-03', 'feat(PRJ-01-02-03): a'), 'the coded spelling resolves');
    assert.ok(matches('PRJ-01-02-03', 'feat(01-02-03): a'), 'and so does the BARE spelling, as for every other shape');
    assert.ok(!matches('PRJ-01-02-03', 'feat(01-02-04): a'), 'but a different sub-phase does not');
    assert.ok(matches('PRJ-01-01-extra', 'feat(PRJ-01-01-extra): a'), 'a trailing suffix is still literal, and resolves');
  });

  test('[regression] the coded id matches through REAL git, not only a JS RegExp (#5271)', () => {
    // git's ERE has no `(?:…)`; the JS-side RegExp accepts it, so only a real `git log` proves the
    // pattern is well-formed on the side that actually runs it.
    const repo = makeRepo();
    write(repo.dir, '.planning/config.json', JSON.stringify({ project_code: 'PRJ' }));
    repo.git('add', '.planning/config.json');
    repo.git('commit', '-m', 'docs(config): set project_code');
    commit(repo, 'src/coded.js', 'feat(PRJ-01-01): coded spelling');
    commit(repo, 'src/other.js', 'feat(02-01): another phase');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: 'PRJ-01-01' });
    assert.equal(scope.source, 'plan-subjects', 'the ERE reached git and matched, so it is not a syntax error');
    assert.deepEqual(
      scope.commits.map((c) => c.subject),
      ['feat(PRJ-01-01): coded spelling'],
      'the coded commit is found through real git',
    );
  });

  test('[regression] a coded id with no commits resolves empty at exit 0 (#5271)', () => {
    const repo = makeRepo();
    write(repo.dir, '.planning/config.json', JSON.stringify({ project_code: 'PRJ' }));
    repo.git('add', '.planning/config.json');
    repo.git('commit', '-m', 'docs(config): set project_code');
    commit(repo, 'src/other.js', 'feat(02-01): another phase');
    for (const planId of ['PRJ-01-09', 'PRJ-1-1', 'PRJ-01-02-03']) {
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId });
      assert.equal(scope.status, 'resolved', `${planId} resolves`);
      assert.deepEqual(scope.commits, [], `${planId} has no commits of its own`);
    }
  });

  // #5271: the OPTIONAL code group rode on the bare literal fall-through, so a remainder
  // that is not a plan number kept it and the pattern widened past the pre-#5271 literal.
  test('[regression] a coded id whose remainder is not a plan number stays literal (#5271)', () => {
    assert.equal(planSubjectPattern('PRJ-', 'PRJ'), '^[a-z]+\\(PRJ-\\)!?:',
      '`PRJ-` strips to an empty remainder, so the OPTIONAL group would match a bare `feat():`');
    assert.equal(planSubjectPattern('PRJ-a.b', 'PRJ'), '^[a-z]+\\(PRJ-a\\.b\\)!?:',
      'a non-numeric remainder keeps the whole id literal, not `(PRJ-)?a\\.b`');
    for (const [planId, subject] of [
      ['PRJ-', 'feat(): a subject no plan assigns'],
      ['PRJ-a.b', 'feat(a.b): another plan\'s literal id'],
    ]) {
      const pattern = planSubjectPattern(planId, 'PRJ');
      assert.ok(!new RegExp(pattern).test(subject), `${planId} must not match ${subject}`);
    }
    // A hyphenated code leaves a remainder the phase/plan split cannot parse; only the full
    // N-segment shape may take the optional group, never a bare number or a dangling dash.
    for (const planId of ['AUTH-X-1', 'AUTH-X-01-', 'AUTH-X-01-01-']) {
      const pattern = planSubjectPattern(planId, 'AUTH-X');
      assert.ok(!new RegExp(pattern).test('feat(1): another plan'), `${planId} must not match a bare feat(1):`);
      assert.ok(!new RegExp(pattern).test('feat(01-): another plan'), `${planId} must not match a bare feat(01-):`);
    }
    // The shapes that legitimately take the group are unchanged by the narrowing.
    assert.equal(planSubjectPattern('PRJ-01-01', 'PRJ'), '^[a-z]+\\((PRJ-)?0*1-0*1\\)!?:');
    assert.equal(planSubjectPattern('PRJ-01-02-03', 'PRJ'), '^[a-z]+\\((PRJ-)?01-02-03\\)!?:',
      'the milestone-prefixed coded shape still takes the group: its remainder starts with the phase number');
  });

  // #5271 (maintainer review of #5283): `config-set` stores `project_code` unvalidated and
  // docs/CONFIGURATION.md calls it "any short string", so a lowercase or hyphenated code must resolve
  // its coded id too. Only a value that is unusable in a pattern (empty, whitespace, control, over
  // long) reads as absent, and then the id stays literal and never widens.
  test('[regression] a configured project_code is validated by a safe-character check, not the uppercase grammar (#5271)', () => {
    const configured = (value) => {
      const repo = makeRepo();
      write(repo.dir, '.planning/config.json', typeof value === 'string' && value.startsWith('{') ? value : JSON.stringify({ project_code: value }));
      repo.git('add', '.planning/config.json');
      repo.git('commit', '-m', 'docs(config): set project_code');
      return repo;
    };
    const subjectsFor = (repo, planId) => {
      commit(repo, 'src/coded.js', 'feat(01-01): the bare spelling');
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId });
      assert.equal(scope.status, 'resolved');
      return scope.commits.map((c) => c.subject);
    };
    for (const code of ['gsd', 'AUTH-X', 'Prj_2', 'a.b']) {
      const subjects = subjectsFor(configured(code), `${code}-01-01`);
      assert.deepEqual(subjects, ['feat(01-01): the bare spelling'], `${code}: the coded id resolves the bare spelling`);
    }
    // The strip stays case-sensitive and exact: a different spelling of the code is a literal id.
    assert.deepEqual(subjectsFor(configured('gsd'), 'GSD-01-01'), [], 'GSD-01-01 is not the configured gsd');
    // Unusable values read as absent: the id stays literal and resolves empty, never wider.
    for (const [label, value] of [['an empty code', ''], ['a code with whitespace', 'a b'], ['an over-long code', 'A'.repeat(33)], ['a non-string code', 7]]) {
      const repo = configured(value);
      const planId = typeof value === 'string' && value.length > 0 && !/\s/.test(value) ? `${value}-01-01` : 'PRJ-01-01';
      assert.deepEqual(subjectsFor(repo, planId), [], `${label} is unusable, so the id stays literal`);
    }
    assert.deepEqual(subjectsFor(configured('{ not json'), 'PRJ-01-01'), [], 'an unparseable config reads as absent, never as a wider pattern');
    for (const code of ['PRJ', 'PROJ_V2', 'gsd']) {
      const codedId = `${code}-01-01`;
      const supported = planSubjectPattern(codedId, code);
      assert.ok(new RegExp(supported).test('feat(01-01): the bare spelling'), `${codedId} resolves the bare spelling`);
      assert.ok(new RegExp(supported).test(`feat(${codedId}): the coded spelling`), `${codedId} resolves the coded spelling`);
    }
  });

  // #5271: hand-picked ids over a fixed fixture read as coverage. The transform's own
  // invariant is the property: whatever the code and the id, the coded spelling adds exactly the
  // CREDITS of its own commits, and a NON-configured prefix is never a substitute for one.
  test('[property] a coded id resolves the same subjects as its bare id, plus the coded spelling (#5271)', () => {
    const pad = (n) => String(n).padStart(2, '0');
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z][A-Z0-9_]{0,6}$/),
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 0, max: 40 }),
        fc.stringMatching(/^[A-Z][A-Z0-9_]{0,6}$/),
        (code, phase, plan, otherCode) => {
          // An "other" code equal to the configured one is the coded spelling itself, not another project's.
          fc.pre(otherCode !== code);
          const bareId = `${pad(phase)}-${pad(plan)}`;
          const codedId = `${code}-${bareId}`;
          const corpus = [
            `feat(${bareId}): padded spelling`,
            `fix(${bareId})!: padded with the breaking marker`,
            `test(${phase}-${plan}): unpadded spelling`,
            `feat(${codedId}): the coded spelling`,
            `fix(${codedId})!: the coded spelling with the breaking marker`,
            `feat(${otherCode}-${bareId}): another project's code`,
            `feat(${otherCode}-${phase}-${plan}): another project's code, unpadded`,
          ];
          const matched = (pattern) => corpus.filter((subject) => new RegExp(pattern).test(subject));
          const bareMatches = matched(planSubjectPattern(bareId));
          const codedMatches = matched(planSubjectPattern(codedId, code));
          assert.ok(
            bareMatches.every((subject) => codedMatches.includes(subject)),
            `${codedId} must match every subject ${bareId} matches`,
          );
          for (const subject of codedMatches) {
            assert.ok(
              bareMatches.includes(subject) || subject.startsWith(`feat(${codedId})`) || subject.startsWith(`fix(${codedId})`),
              `${codedId} may add only its OWN coded spelling, but it also matched ${subject}`,
            );
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test('[regression] a plan commit that lives only on another branch is not returned', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): green');
    repo.git('checkout', '-b', 'side');
    commit(repo, 'tests/red.test.js', 'test(03-01): red on a side branch');
    repo.git('checkout', 'main');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' });
    assert.deepEqual(scope.commits.map((c) => c.subject), ['feat(03-01): green']);
  });

  test('[boundary] maxCommits at limit-1, limit and limit+1', () => {
    const repo = makeRepo();
    for (const n of ['a', 'b', 'c']) commit(repo, `src/${n}.js`, `feat(03-01): ${n}`);
    const count = (maxCommits) => resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { maxCommits }).commits.length;
    assert.deepEqual([count(2), count(3), count(4)], [2, 3, 3]);
  });

  test('[happy] pathspecs restrict to commits touching them (the RED-commit lookup)', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): impl');
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { pathspecs: ['tests/'] });
    assert.deepEqual(scope.commits.map((c) => c.subject), ['test(03-01): red']);
  });

  test('[boundary] milestoneBound drops commits older than the latest tag', () => {
    const repo = makeRepo();
    commit(repo, 'src/old.js', 'feat(03-01): before the tag');
    repo.git('tag', 'v1.0.0');
    commit(repo, 'src/new.js', 'feat(03-01): after the tag');
    const unbounded = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' });
    const bounded = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { milestoneBound: true });
    assert.equal(unbounded.commits.length, 2);
    assert.deepEqual(bounded.commits.map((c) => c.subject), ['feat(03-01): after the tag']);
  });

  test('[happy] a quick unit is the union of the commits naming its id', () => {
    const repo = makeRepo();
    commit(repo, 'src/q1.js', 'fix(quick-260101-abc): one');
    commit(repo, 'other/n.js', 'fix: unrelated');
    commit(repo, 'src/q2.js', 'docs(quick-260101-abc): two');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'quick', id: '260101-abc' });
    assert.equal(scope.source, 'quick-subjects');
    assert.deepEqual(scope.files, ['src/q1.js', 'src/q2.js']);
  });
});

describe('resolveEvaluationScope — failure is never an empty scope', () => {
  const fail = (result) => () => result;

  test('[negative] git missing is unresolvable, with the reason', () => {
    const scope = resolveEvaluationScope(stubProjectContext('/nonexistent'), { kind: 'plan', planId: '03-01' },
      { execGit: fail({ exitCode: 127, stdout: '', stderr: 'git: not found', signal: null, error: null, timedOut: false }) });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-unavailable');
    assert.deepEqual(scope.files, []);
  });

  test('[negative] a git timeout is unresolvable, not a throw', () => {
    const scope = resolveEvaluationScope(stubProjectContext('/nonexistent'), { kind: 'plan', planId: '03-01' },
      { execGit: fail({ exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true }) });
    assert.equal(scope.reason, 'git-timeout');
  });

  test('[negative] a directory that is not a repository is unresolvable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-nogit-'));
    dirs.push(dir);
    const scope = resolveEvaluationScope(resolveProjectContext(dir), { kind: 'plan', planId: '03-01' });
    assert.equal(scope.status, 'unresolvable');
    assert.match(scope.reason, /^git-failed:/);
  });

  test('[hostile] option-shaped or whitespace refs are refused before any git call', () => {
    const calls = [];
    const spy = (args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '', signal: null, error: null, timedOut: false }; };
    assert.equal(resolveEvaluationScope(stubProjectContext('/x'), { kind: 'plan', planId: '03-01' }, { ref: '--output=x', execGit: spy }).reason, 'unsafe-ref');
    assert.equal(resolveEvaluationScope(stubProjectContext('/x'), { kind: 'plan', planId: '03-01' }, { since: 'a b', execGit: spy }).reason, 'unsafe-since');
    assert.deepEqual(calls, []);
    assert.ok(!isSafeRefArgument('-x'));
    assert.ok(isSafeRefArgument('HEAD~2'));
  });
});

describe('evaluateEvaluationScope — the check verb', () => {
  test('[negative] argv validation returns a usage failure naming the problem', () => {
    const messageOf = (args) => evaluateEvaluationScope({ ctx: stubProjectContext('/x'), args }).failure.message;
    assert.match(messageOf([]), /exactly one of --phase/);
    assert.match(messageOf(['--phase', '3', '--plan', '03-01']), /exactly one of --phase/);
    assert.match(messageOf(['--bogus']), /unknown argument: --bogus/);
    assert.match(messageOf(['--phase']), /--phase requires a value/);
  });

  test('[happy] a verdict carries the scope payload in a pinned key order; outcome follows status', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const resolved = evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '3'] });
    assert.deepEqual(Object.keys(resolved.payload), [
      'unit', 'status', 'source', 'reason', 'commits', 'changedFiles', 'files',
      'missingOnDisk', 'outsideUnion', 'unreachable', 'unparsedSummaries', 'rangeBase',
    ]);
    assert.equal(resolved.outcome, 'pass');
    assert.equal(resolved.block, false);
    // "Could not look" (an unresolvable scope) is outcome `unreadable`, never a pass-shaped `skip`; the
    // resolver never blocks, and the payload still carries the reason (#5170).
    const unresolvable = evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '9'] });
    assert.equal(unresolvable.outcome, 'unreadable');
    assert.equal(unresolvable.block, false);
    assert.equal(unresolvable.payload.status, 'unresolvable');
    const bare = makeRepo();
    commit(bare, 'src/z.js', 'feat(03-01): z');
    assert.equal(evaluateEvaluationScope({ ctx: resolveProjectContext(bare.dir), args: ['--phase', '3'] }).outcome, 'advisory');
    // An empty-but-resolved plan scope carries a reason and is advisory, never a clean pass.
    assert.equal(evaluateEvaluationScope({ ctx: resolveProjectContext(bare.dir), args: ['--plan', '09-09'] }).outcome, 'advisory');
  });

  test('[boundary] --max-commits accepts 1 and the 1000 ceiling, refuses 0 and 1001', () => {
    const verdict = (value) => evaluateEvaluationScope({ ctx: stubProjectContext('/x'), args: ['--plan', '03-01', '--max-commits', value] });
    assert.match(verdict('0').failure.message, /--max-commits must be an integer from 1 to 1000/);
    assert.match(verdict('1001').failure.message, /--max-commits must be an integer from 1 to 1000/);
    assert.equal(verdict('1').failure, undefined);
    assert.equal(verdict('1000').failure, undefined);
  });
});

// ─── Seams driven through an injected git runner ──────────────────────────────

const TIMED_OUT = { exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true };

/** A git runner that records every argv and delegates to the real git unless `force` answers. */
function spyGit(force) {
  const calls = [];
  const run = (args, opts) => {
    calls.push(args);
    const forced = force ? force(args) : undefined;
    return forced ?? realExecGit(args, opts);
  };
  run.calls = calls;
  return run;
}

describe('resolveEvaluationScope — limits at limit-1, limit and limit+1', () => {
  test('[boundary] the sha chunk size never changes the answer (chunk 2/3/4 over 3 task commits; 1 is clamped to 2)', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/noise.js', 'fix: noise');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    const c = commit(repo, 'src/c.js', 'feat(03-01): c');
    summarize(repo, [a, b, c]);
    const at = (shaChunk) => {
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { shaChunk });
      return { files: scope.files, outside: scope.outsideUnion, shas: scope.commits.map((x) => x.sha) };
    };
    const expected = { files: ['src/a.js', 'src/b.js', 'src/c.js'], outside: ['other/noise.js'], shas: [a, b, c] };
    assert.deepEqual(at(2), expected, 'limit-1: the task commits span two chunks');
    assert.deepEqual(at(3), expected, 'limit: exactly one chunk');
    assert.deepEqual(at(4), expected, 'limit+1: one chunk with room to spare');
    assert.deepEqual(at(1), expected, 'a chunk of one is clamped to two — it would never shrink the tip reduction');
  });

  test('[boundary] the pathspec cap: 19 and 20 pass through; 21 is refused, not truncated', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const run = (count) => {
      const git = spyGit();
      const specs = Array.from({ length: count }, (_, i) => `src/p${i}/`);
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { pathspecs: specs, commitsOnly: true, execGit: git });
      const log = git.calls.find((args) => args.includes('log'));
      return { scope, sent: log ? log.length - 1 - log.indexOf('--') : null };
    };
    assert.equal(run(19).sent, 19);
    assert.equal(run(20).sent, 20);
    const over = run(21);
    assert.equal(over.scope.status, 'unresolvable');
    assert.equal(over.scope.reason, 'too-many-pathspecs');
    assert.equal(over.sent, null, 'no git log was issued with a truncated pathspec list');
  });

  test('[boundary] maxCommits is clamped at the 1000 ceiling by one helper (git is asked for twice that many)', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const asked = (maxCommits) => {
      const git = spyGit();
      resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, { maxCommits, commitsOnly: true, execGit: git });
      const log = git.calls.find((args) => args.includes('log'));
      return Number(log[log.indexOf('-n') + 1]);
    };
    assert.deepEqual([asked(999), asked(1000), asked(1001), asked(5000), asked(0)], [1998, 2000, 2000, 2000, 2]);
  });
});

describe('resolveEvaluationScope — a hung git is unresolvable on EVERY call path, never "unreachable"', () => {
  test('[negative] a timeout in the ancestor check', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, {
      execGit: spyGit((args) => (args[0] === 'merge-base' ? TIMED_OUT : undefined)),
    });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-timeout');
    assert.deepEqual(scope.unreachable, []);
  });

  test('[negative] a timeout resolving a task commit id', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, {
      execGit: spyGit((args) => (args[0] === 'rev-parse' && args.some((arg) => arg.startsWith(a)) ? TIMED_OUT : undefined)),
    });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-timeout');
    assert.deepEqual(scope.unreachable, []);
  });

  test('[negative] a timeout finding the milestone tag', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, {
      milestoneBound: true,
      execGit: spyGit((args) => (args[0] === 'describe' ? TIMED_OUT : undefined)),
    });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-timeout');
  });

  test('[control] a plain "not an ancestor" is still named unreachable, so the distinction can fail', () => {
    const repo = makeRepo();
    repo.git('checkout', '-b', 'side');
    const side = commit(repo, 'src/side.js', 'feat(03-01): side only');
    repo.git('checkout', 'main');
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a, side]);
    assert.deepEqual(resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }).unreachable, [side]);
  });

  test('[negative] an ambiguous short id is named unreachable, and does not poison the phase', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const ambiguous = 'abcdef0'; // git answers `rev-parse --verify` with exit 128 for an ambiguous or malformed short id
    const git = spyGit((args) => (args[0] === 'rev-parse' && args.some((arg) => arg.startsWith(ambiguous))
      ? { exitCode: 128, stdout: '', stderr: 'fatal: ambiguous argument', signal: null, error: null, timedOut: false }
      : undefined));
    write(repo.dir, `${PHASE_DIR}/03-02-SUMMARY.md`, `## Task Commits\n\n1. **Task 1: x** - \`${ambiguous}\`\n\n## Next\n`);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { execGit: git });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.unreachable, [ambiguous]);
    assert.deepEqual(scope.files, ['src/a.js']);
  });
});

describe('resolveEvaluationScope — what a scope says when it finds little', () => {
  test('[negative] no matching commits is a resolved "none" with a reason, not an unread scope', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(09-09): another plan');
    for (const options of [{}, { commitsOnly: true }]) {
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }, options);
      assert.equal(scope.status, 'resolved');
      assert.equal(scope.reason, 'no-matching-commits');
      assert.deepEqual(scope.commits, []);
    }
    assert.equal(resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'quick', id: 'nope-123' }).reason, 'no-matching-commits');
  });

  test('[negative] commits whose every path is excluded are an empty scope that says so', () => {
    const repo = makeRepo();
    commit(repo, `${PHASE_DIR}/03-01-NOTES.md`, 'docs(03-01): notes only');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.reason, 'empty-after-exclusions');
    assert.equal(scope.commits.length, 1);
    assert.deepEqual(scope.files, []);
  });

  test('[negative] `since` removing every task commit is not "unreachable"', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { since: a });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-task-commits-since');
  });

  test('[boundary] a phase directory that arrived with the root commit still includes the root commit\'s files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-root-'));
    dirs.push(dir);
    const git = (...args) => gitOrThrow(args, { cwd: dir, env: { ...process.env, ...IDENTITY } }).trim();
    git('init', '--initial-branch=main');
    git('config', 'user.email', 'test@test.io');
    git('config', 'user.name', 'Test');
    write(dir, `${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
    write(dir, 'src/root.js', 'root\n');
    git('add', '.');
    git('commit', '-m', 'feat(03-01): everything in the root commit');
    const scope = resolveEvaluationScope(resolveProjectContext(dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.deepEqual(scope.files, ['src/root.js']);
  });
});

describe('check evaluation-scope — the CLI surface for a coded plan id (#5271)', () => {
  // The unit tests above prove the RESOLVER answers; the four gates that actually read this are
  // shell callers branching on `gsd_run check evaluation-scope`, so the exit code and the JSON on
  // stdout are part of the contract, not an implementation detail of the resolver.
  const { runTools } = require('./helpers/gsd-tools-cli.cjs');

  function codedRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-cli-'));
    dirs.push(dir);
    const git = (...args) => gitOrThrow(args, { cwd: dir, env: { ...process.env, ...IDENTITY } }).trim();
    git('init', '--initial-branch=main');
    git('config', 'user.email', 'test@test.io');
    git('config', 'user.name', 'Test');
    write(dir, '.planning/config.json', JSON.stringify({ project_code: 'PRJ' }));
    git('add', '.');
    git('commit', '-m', 'docs(config): set project_code');
    return { dir, git };
  }

  test('a coded id resolves the plan\'s commits and exits 0', () => {
    const repo = codedRepo();
    write(repo.dir, 'src/coded.js', 'coded\n');
    repo.git('add', '.');
    repo.git('commit', '-m', 'feat(01-01): bare spelling, what the executor writes');

    const res = runTools(['check', 'evaluation-scope', '--plan', 'PRJ-01-01', '--raw'], repo.dir);
    assert.equal(res.exitCode, 0, `expected exit 0, got ${res.exitCode}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'resolved');
    assert.equal(payload.reason, null);
    assert.deepEqual(payload.commits.map((c) => c.subject), ['feat(01-01): bare spelling, what the executor writes']);
  });

  test('a coded id with no commits is ADVISORY at exit 0, not a silent pass', () => {
    // The #5271 symptom at the shell: this used to be indistinguishable from "the plan has not
    // started" for a plan that HAS. The reason must survive to stdout either way.
    const repo = codedRepo();
    const res = runTools(['check', 'evaluation-scope', '--plan', 'PRJ-01-09', '--raw'], repo.dir);
    assert.equal(res.exitCode, 0, `an empty-but-resolved scope is not a failure, got ${res.exitCode}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'resolved');
    assert.equal(payload.reason, 'no-matching-commits');
    assert.deepEqual(payload.commits, []);
    assert.equal(evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--plan', 'PRJ-01-09'] }).outcome, 'advisory',
      'the gate outcome for the empty coded scope is advisory, not pass');
  });

  test('a differently-cased id than the configured code stays LITERAL at the CLI', () => {
    const repo = codedRepo();
    write(repo.dir, '.planning/config.json', JSON.stringify({ project_code: 'prj' }));
    repo.git('add', '.');
    repo.git('commit', '-m', 'docs(config): lowercase code');
    write(repo.dir, 'src/bare.js', 'bare\n');
    repo.git('add', '.');
    repo.git('commit', '-m', 'feat(01-01): still resolvable by its bare spelling');

    const res = runTools(['check', 'evaluation-scope', '--plan', 'PRJ-01-01', '--raw'], repo.dir);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).reason, 'no-matching-commits',
      'with no usable configured code the coded id keeps its literal spelling');
  });
});

describe('qualifiedPlanSubjectPattern — one builder for every plan-id spelling (#5271, #5177)', () => {
  // The bare id, the id carrying the configured project code and the workstream-qualified id that
  // #5177 proposes (`<ws>-<phase>-<plan>`) are three spellings of one grammar. planSubjectPattern
  // must build the first two through the shared builder; the third has no resolver yet, so it is
  // driven through the same builder that resolver would call. If planSubjectPattern stops routing
  // through it, or the builder changes shape for one spelling, the equalities below fail.
  const fragmentOf = (bareId) => {
    const m = /^\^\[a-z\]\+\\\((.*)\\\)!\?:$/.exec(planSubjectPattern(bareId));
    assert.ok(m, `bare pattern for ${bareId} has the subject shape`);
    return m[1];
  };
  const PLAN_NUMBER = fc.integer({ min: 1, max: 120 }).map((n) => String(n).padStart(2, '0'));
  // A workstream name is a path segment: no `/`, `\` or `..`, and it may carry `.` and `-`.
  const WORKSTREAM = fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}(\.[a-z0-9]{1,3})?$/);

  test('the bare and coded ids are built by the shared builder', () => {
    assert.equal(planSubjectPattern('01-01'), qualifiedPlanSubjectPattern('0*1-0*1'));
    assert.equal(planSubjectPattern('PRJ-01-01', 'PRJ'), qualifiedPlanSubjectPattern('0*1-0*1', 'PRJ'));
  });

  test('the qualifier group is a real POSIX-ERE capture group and is escaped', () => {
    assert.equal(qualifiedPlanSubjectPattern('0*1-0*1', 'PRJ'), '^[a-z]+\\((PRJ-)?0*1-0*1\\)!?:');
    assert.equal(qualifiedPlanSubjectPattern('0*1-0*1', 'ws.b'), '^[a-z]+\\((ws\\.b-)?0*1-0*1\\)!?:');
    assert.ok(!qualifiedPlanSubjectPattern('0*1-0*1', 'PRJ').includes('(?:'), 'no non-capturing group on the git side');
  });

  test('[property] bare, coded and workstream-qualified spellings resolve the same plan', () => {
    fc.assert(fc.property(PLAN_NUMBER, PLAN_NUMBER, WORKSTREAM, (phase, plan, ws) => {
      const bare = `${phase}-${plan}`;
      const fragment = fragmentOf(bare);
      const coded = planSubjectPattern(`PRJ-${bare}`, 'PRJ');
      assert.equal(coded, qualifiedPlanSubjectPattern(fragment, 'PRJ'), 'coded id goes through the builder');
      const codedRe = new RegExp(coded);
      const wsRe = new RegExp(qualifiedPlanSubjectPattern(fragment, ws));
      for (const re of [codedRe, wsRe]) {
        assert.ok(re.test(`feat(${bare}): bare spelling`), `${re} accepts the bare spelling`);
        assert.ok(!re.test(`feat(${phase}-${plan}0): x`), `${re} rejects a longer plan number`);
      }
      assert.ok(codedRe.test(`fix(PRJ-${bare})!: coded`), 'coded spelling accepted');
      assert.ok(wsRe.test(`fix(${ws}-${bare})!: qualified`), 'workstream-qualified spelling accepted');
      assert.ok(!wsRe.test(`feat(zz${ws}-${bare}): other workstream`), 'another workstream is rejected');
      if (ws.includes('.')) {
        assert.ok(!wsRe.test(`feat(${ws.replace('.', 'X')}-${bare}): x`), 'a `.` in the name is literal');
      }
    }), { numRuns: 100 });
  });

  test('a workstream-qualified pattern from the builder is valid for real git', () => {
    const repo = makeRepo();
    commit(repo, 'src/b.js', 'feat(ws.b-01-01): qualified spelling');
    commit(repo, 'src/bare.js', 'feat(01-01): bare spelling');
    commit(repo, 'src/a.js', 'feat(wsXb-01-01): another workstream');
    const out = repo.git('log', '--extended-regexp', `--grep=${qualifiedPlanSubjectPattern('0*1-0*1', 'ws.b')}`, '--format=%s');
    assert.deepEqual(out.split('\n').filter(Boolean).sort(), ['feat(01-01): bare spelling', 'feat(ws.b-01-01): qualified spelling']);
  });
});

// ─── #6179: a root file named like a commit id must not make the scope unresolvable ───────────────────────────────
//
// `git rev-list <sha>` / `git log <sha>` without `--` exit 128 ("both revision and filename") when a root-level file
// is named exactly like the sha; the resolver then raised ScopeUnreadable and every gate sharing it saw `unresolvable`.

describe('resolveEvaluationScope — sha-named root files (#6179)', () => {
  /** Root-level untracked files named exactly like each sha (a path a bare revision argument would also match). */
  function plantShaNamedFiles(repo, shas) {
    for (const sha of shas) write(repo.dir, sha, 'not a revision\n');
  }

  /** Three task commits (one non-phase commit between them) listed by a SUMMARY. */
  function taskCommitRepo() {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/noise.js', 'fix: noise');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    const c = commit(repo, 'src/c.js', 'feat(03-01): c');
    summarize(repo, [a, b, c]);
    return { repo, shas: [a, b, c] };
  }

  /** A phase branch that merged the base into itself, the merge listed in the SUMMARY (the baseSideMergeFiles path). */
  function catchUpMergeRepo() {
    const { repo, task } = divergedRepo();
    repo.git('merge', '--no-ff', 'main', '-m', 'chore: catch up with main');
    const merge = repo.git('rev-parse', 'HEAD');
    const parents = [repo.git('rev-parse', `${merge}^1`), repo.git('rev-parse', `${merge}^2`)];
    summarize(repo, [task, merge]);
    return { repo, shas: [task, merge, ...parents] };
  }

  const view = (scope) => ({
    status: scope.status, reason: scope.reason, source: scope.source, files: scope.files, outsideUnion: scope.outsideUnion, changedFiles: scope.changedFiles,
  });

  for (const shaChunk of [2, 3, 4]) {
    test(`[regression] task commits resolve to the control's files with shaChunk ${shaChunk} (limit-1, limit, limit+1 over 3 commits)`, () => {
      const control = taskCommitRepo();
      const planted = taskCommitRepo();
      plantShaNamedFiles(planted.repo, planted.shas);
      const expected = resolveEvaluationScope(resolveProjectContext(control.repo.dir), { kind: 'phase', phase: '3' }, { shaChunk });
      assert.equal(expected.status, 'resolved');
      const scope = resolveEvaluationScope(resolveProjectContext(planted.repo.dir), { kind: 'phase', phase: '3' }, { shaChunk });
      assert.equal(scope.status, 'resolved', `reason: ${scope.reason}`);
      assert.equal(scope.source, 'task-commits');
      assert.deepEqual(view(scope), view(expected));
      assert.deepEqual(scope.files, ['src/a.js', 'src/b.js', 'src/c.js']);
    });
  }

  test('[regression] a listed catch-up merge resolves when root files are named like the merge and both its parents', () => {
    const control = catchUpMergeRepo();
    const planted = catchUpMergeRepo();
    plantShaNamedFiles(planted.repo, planted.shas);
    const expected = resolveEvaluationScope(resolveProjectContext(control.repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(expected.status, 'resolved');
    const scope = resolveEvaluationScope(resolveProjectContext(planted.repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved', `reason: ${scope.reason}`);
    assert.deepEqual(view(scope), view(expected));
    assert.ok(!scope.changedFiles.includes('src/base.js'), 'the base delta stays out of the scope');
  });

  // Any positional operand of a log or rev-list call is a revision (a sha, `^sha`, a range or a ref), so every such
  // call must end its revisions with `--`. Flags and the value of `-n` are not operands.
  const walkOf = (args) => args.findIndex((arg) => arg === 'log' || arg === 'rev-list');
  const operandsOf = (args) => {
    const operands = [];
    for (let i = walkOf(args) + 1; i < args.length; i++) {
      if (args[i] === '--') break;
      if (args[i] === '-n') { i += 1; continue; }
      if (!args[i].startsWith('-')) operands.push(args[i]);
    }
    return operands;
  };
  const passesRevision = (args) => operandsOf(args).length > 0;
  const isRevisionWalk = (args) => walkOf(args) !== -1;

  for (const [label, build, options] of [
    ['task commits, chunked', taskCommitRepo, { shaChunk: 2 }],
    ['task commits, one chunk', taskCommitRepo, {}],
    ['a listed merge', catchUpMergeRepo, {}],
  ]) {
    test(`[parity] ${label}: every log or rev-list call that names a commit id carries --`, () => {
      const { repo } = build();
      const git = spyGit();
      const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, { ...options, execGit: git });
      assert.equal(scope.status, 'resolved', `reason: ${scope.reason}`);
      const revisionCalls = git.calls.filter((args) => isRevisionWalk(args) && passesRevision(args));
      assert.ok(revisionCalls.length > 0, 'the scenario reaches calls that pass revisions');
      if (label === 'a listed merge') {
        assert.ok(revisionCalls.some((args) => args[0] === 'rev-list' && args.some((arg) => arg.startsWith('^'))), 'the merge scenario reaches the base-side rev-list walk');
      }
      for (const args of revisionCalls) assert.ok(args.includes('--'), `unterminated: git ${args.join(' ')}`);
    });
  }
});

// ─── #6215: the task rows gsd-executor writes for TDD tasks are read, or their SUMMARY is named ─────────────────────

describe('extractTaskCommitRefs — TDD task shapes (#6215)', () => {
  const section = (...rows) => `# Summary\n\n## Task Commits\n\n${rows.join('\n')}\n\n## Next\n`;

  test('[regression] a qualifier between the task number and the colon is read', () => {
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1 (tracer): b** - `aaaaaaa`')), ['aaaaaaa']);
    assert.deepEqual(extractTaskCommitRefs(section('- **Task 2 RED:** `bbbbbbb`')), ['bbbbbbb']);
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 3 GREEN: c** - `ccccccc`')), ['ccccccc']);
  });

  test('[regression] sub-bullets nested under a task row belong to the row', () => {
    const doc = section(
      '1. **Task 1: b**',
      '   - RED `1111111` test(01-02): failing test',
      '   - GREEN `2222222` feat(01-02): implementation',
      '2. **Task 2: c** - `3333333`',
    );
    assert.deepEqual(extractTaskCommitRefs(doc), ['1111111', '2222222', '3333333']);
  });

  test('[boundary] a sub-bullet is read only directly under a task row and only when nested deeper than it', () => {
    // a list item at the row's own depth is a sibling, not a continuation
    assert.deepEqual(extractTaskCommitRefs(section('- **Task 1: b**', '- RED `1111111`')), []);
    // a blank line ends the row's continuation
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: b**', '', '   - RED `1111111`')), []);
    // a nested item under a line that is not a task row is prose, not a commit
    assert.deepEqual(extractTaskCommitRefs(section('Notes', '   - RED `1111111`')), []);
    // prose on the row itself before the closing bold, and the plan-metadata line, stay unread
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: see `9999999`**', '**Plan metadata:** `8888888`')), []);
  });

  test('[property] any mix of row shapes yields exactly the generated ids, in document order', () => {
    const sha = fc.stringMatching(/^[0-9a-f]{7,12}$/);
    const rowShape = fc.record({
      marker: fc.constantFrom('1. ', '- ', '* ', ''),
      qualifier: fc.constantFrom('', ' (tracer)', ' RED', ' GREEN'),
      inline: fc.option(sha, { nil: null }),
      nested: fc.array(sha, { maxLength: 3 }),
    });
    fc.assert(fc.property(fc.array(rowShape, { minLength: 1, maxLength: 5 }), (rows) => {
      const expected = [];
      const lines = rows.map((row, i) => {
        const out = [`${row.marker}**Task ${i + 1}${row.qualifier}: work**${row.inline ? ` - \`${row.inline}\`` : ''}`];
        if (row.inline) expected.push(row.inline);
        for (const nested of row.nested) { out.push(`    - RED \`${nested}\` test`); expected.push(nested); }
        return out.join('\n');
      });
      assert.deepEqual(extractTaskCommitRefs(section(...lines)), expected);
    }), { numRuns: 100 });
  });

  test('[regression] a wrapped description line between a task row and its sub-bullets keeps the row open', () => {
    const doc = section('1. **Task 1: b**', '   wrapped description line', '   - RED `1111111`', '   - GREEN `2222222`');
    assert.deepEqual(extractTaskCommitRefs(doc), ['1111111', '2222222']);
  });

  test('[boundary] only the first nested level is read; metadata and deeper items are not task commits', () => {
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: b**', '   - RED `1111111`', '     - reverted by `deadbee`')), ['1111111']);
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: b**', '   - RED `1111111`', '   - **Plan metadata:** `8888888`')), ['1111111']);
  });

  test('[boundary] indentation compares in columns: a tab-indented sub-bullet under a 4-space row is nested', () => {
    assert.deepEqual(extractTaskCommitRefs(section('  - **Task 1: b**', '\t- RED `1111111`')), ['1111111']);
    assert.deepEqual(extractTaskCommitRefs(section('\t- **Task 1: b**', '    - RED `1111111`')), []);
  });

  test('[property] noise between a row and its sub-bullets never adds an id and never hides one', () => {
    const sha = fc.stringMatching(/^[0-9a-f]{7,12}$/);
    const noise = fc.constantFrom('   wrapped prose', '   more prose with no id', '     deeper prose');
    fc.assert(fc.property(fc.array(fc.record({ id: sha, before: fc.array(noise, { maxLength: 2 }) }), { minLength: 1, maxLength: 4 }), (items) => {
      const lines = ['1. **Task 1: b**'];
      for (const item of items) lines.push(...item.before, `   - RED \`${item.id}\``);
      assert.deepEqual(extractTaskCommitRefs(section(...lines)), items.map((item) => item.id));
    }), { numRuns: 100 });
  });
});

describe('resolveEvaluationScope — TDD rows and unparsed SUMMARYs (#6215)', () => {
  // A file name with a newline cannot exist on Windows (the write below is ENOENT there), so the case is POSIX-only.
  test('[security] a SUMMARY file name carrying control characters is reported with them replaced, so the printed field stays one line per name', { skip: process.platform === 'win32' && 'a file name with a newline cannot exist on Windows' }, () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a], '03-01-SUMMARY.md');
    commit(repo, `${PHASE_DIR}/03-02\nforged line-SUMMARY.md`, 'docs(03-02): summary', '# Summary\n\n## Task Commits\n\n- **Task 1:** none\n');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.ok(scope.unparsedSummaries.length > 0);
    for (const name of scope.unparsedSummaries) assert.doesNotMatch(name, /\p{Cc}/u);
  });

  test('[boundary] long digit and whitespace runs in a Task Commits section are rows of no id, not a hang or a read', () => {
    for (const noise of ['**Task 1' + '1'.repeat(50000), ' '.repeat(50000) + 'x']) {
      assert.deepEqual(extractTaskCommitRefs(`## Task Commits\n\n${noise}\n`), []);
    }
  });

  test('[regression] a SUMMARY with one readable row and one unreadable row is named, not partly dropped', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    commit(repo, `${PHASE_DIR}/03-01-SUMMARY.md`, 'docs(03-01): summary', `# Summary\n\n## Task Commits\n\n1. **Task 1: a** - \`${a}\`\n2. **Task 2 - tracer**\n   - GREEN \`${b}\`\n\n## Next\n`);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.unparsedSummaries, ['03-01-SUMMARY.md']);
  });

  /** A phase with plan 01 in the canonical shape and plan 02 written with `body` as its Task Commits section. */
  function twoPlanPhase(secondSection) {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const red = commit(repo, 'src/b.test.js', 'test(03-02): red b');
    const green = commit(repo, 'src/b.js', 'feat(03-02): green b');
    summarize(repo, [a], '03-01-SUMMARY.md');
    commit(repo, `${PHASE_DIR}/03-02-SUMMARY.md`, 'docs(03-02): summary', `# Summary\n\n## Task Commits\n\n${secondSection({ red, green })}\n\n## Next\n`);
    return repo;
  }

  test('[regression] a TDD plan written with sub-bullets contributes its files and is not reported', () => {
    const repo = twoPlanPhase(({ red, green }) => `1. **Task 1 (tracer): b**\n   - RED \`${red}\` test\n   - GREEN \`${green}\` feat`);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js', 'src/b.test.js']);
    assert.deepEqual(scope.unparsedSummaries, []);
  });

  test('[regression] a SUMMARY whose Task Commits section yields no id is named, never silently dropped', () => {
    const repo = twoPlanPhase(({ red, green }) => `- Task one: \`${red}\` and \`${green}\``);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.deepEqual(scope.unparsedSummaries, ['03-02-SUMMARY.md']);
  });

  test('[boundary] a SUMMARY with no Task Commits section is not reported; canonical rows are not reported', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a], '03-01-SUMMARY.md');
    commit(repo, `${PHASE_DIR}/03-02-SUMMARY.md`, 'docs(03-02): summary', '# Summary\n\nNo commits for this plan.\n');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.unparsedSummaries, []);
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[independence] plan and quick units carry an empty unparsedSummaries', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    assert.deepEqual(resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }).unparsedSummaries, []);
  });
});

// #7888: in a linked worktree without its own `.planning`, the project folder is in the main checkout and the work of
// the shell is on the branch of the worktree.
describe('resolveEvaluationScope — a linked worktree of the project', () => {
  const PHASE = { kind: 'phase', phase: '3' };
  const PLAN = { kind: 'plan', planId: '03-01' };
  const resolveFrom = (dir, unit, options) => resolveEvaluationScope(resolveProjectContext(dir), unit, options);

  /** The worktree leaves `main` before the phase folder is committed there, so it has no `.planning`. */
  function worktreeFixture(project = '') {
    const repo = makeRepo({ deferScaffold: true });
    const fork = commit(repo, path.posix.join(project, 'README.md'), 'chore: base');
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-wt-'));
    dirs.push(holder);
    const tree = path.join(holder, 'wt');
    repo.git('worktree', 'add', '-b', 'feature', tree);
    const inTree = { dir: tree, git: (...args) => gitOrThrow(args, { cwd: tree, env: { ...process.env, ...IDENTITY } }).trim() };
    const planning = path.posix.join(project, '.planning');
    write(repo.dir, `${planning}/config.json`, '{}');
    write(repo.dir, path.posix.join(project, PHASE_DIR, '03-CONTEXT.md'), 'context\n');
    repo.git('add', planning);
    repo.git('commit', '-m', 'docs(03): scaffold phase');
    const main = commit(repo, path.posix.join(project, 'src/main.js'), 'feat(03-01): main');
    const work = commit(inTree, path.posix.join(project, 'src/wt.js'), 'feat(03-01): wt');
    return { repo, inTree, fork, main, work };
  }

  test('the scope holds the change of the worktree and not the change of the main checkout', () => {
    const { repo, inTree, main, work } = worktreeFixture();
    summarize(repo, [main, work]);
    const scope = resolveFrom(inTree.dir, PHASE);
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.files, ['src/wt.js']);
    assert.deepEqual(scope.unreachable, [main]);
    assert.deepEqual(resolveFrom(inTree.dir, PLAN).commits.map((c) => c.sha), [work]);
  });

  test('a branch that left main before the phase began has its fork point as the start of the range', () => {
    const { inTree, fork } = worktreeFixture();
    const scope = resolveFrom(inTree.dir, PHASE);
    assert.equal(scope.status, 'degraded', scope.reason);
    assert.equal(scope.rangeBase, fork);
    assert.deepEqual(scope.files, ['src/wt.js']);
  });

  test('a `since` commit of the main checkout adds no change of the main checkout', () => {
    const { repo, inTree, fork, main } = worktreeFixture();
    const scope = resolveFrom(inTree.dir, PHASE, { since: main });
    assert.equal(scope.rangeBase, fork);
    assert.deepEqual(scope.files, ['src/wt.js']);
    assert.equal(repo.git('rev-parse', 'HEAD'), main);
  });

  test('a project below the top of its repository is read in the same folder of the worktree', () => {
    const { repo, inTree, fork, work } = worktreeFixture('proj');
    commit(inTree, 'outside/x.js', 'feat(03-01): outside the project');
    // The project folder of the main checkout, and a shell in the worktree.
    const ctx = { ...resolveProjectContext(inTree.dir), projectRoot: path.join(repo.dir, 'proj') };
    const scope = resolveEvaluationScope(ctx, PHASE);
    assert.equal(scope.rangeBase, fork);
    assert.deepEqual(scope.files, ['proj/src/wt.js']);
    // A plan is found by its subject in the whole log; its files are those of the project folder.
    const plan = resolveEvaluationScope(ctx, PLAN);
    assert.deepEqual(plan.files, ['proj/src/wt.js']);
    assert.ok(plan.commits.some((c) => c.sha === work));
  });

  test('a worktree that does not have the folder of the project is a reason', () => {
    const { repo, inTree } = worktreeFixture('proj');
    inTree.git('rm', '-r', '-q', 'proj');
    inTree.git('commit', '-q', '-m', 'chore: drop the project');
    const ctx = { ...resolveProjectContext(inTree.dir), projectRoot: path.join(repo.dir, 'proj') };
    const scope = resolveEvaluationScope(ctx, PLAN);
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'project-folder-not-in-checkout');
  });

  test('the main checkout is read as before', () => {
    const { repo } = worktreeFixture();
    const scope = resolveFrom(repo.dir, PHASE);
    assert.equal(scope.status, 'degraded', scope.reason);
    assert.deepEqual(scope.files, ['src/main.js']);
  });

  test('a checkout for which git reports another top level is a reason, not an empty scope', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-top-'));
    dirs.push(elsewhere);
    repo.git('config', 'core.worktree', elsewhere);
    const scope = resolveFrom(repo.dir, PLAN);
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'checkout-unanswered:other-top-level');
  });

  test('a branch without a commit in the main checkout does not stop the scope of the worktree', () => {
    const { repo, inTree, main, work } = worktreeFixture();
    summarize(repo, [main, work]);
    repo.git('checkout', '-q', '--orphan', 'void');
    for (const unit of [PLAN, PHASE]) {
      const scope = resolveFrom(inTree.dir, unit);
      assert.equal(scope.status, 'resolved', scope.reason);
      assert.deepEqual(scope.files, ['src/wt.js']);
    }
  });

  test('the decision coverage reads the listed files in the checkout of the shell', () => {
    const { repo, inTree } = worktreeFixture();
    write(repo.dir, 'src/shared.js', 'of the main checkout\n');
    write(inTree.dir, 'src/shared.js', 'of the worktree\n');
    const summary = '---\nfiles_modified:\n  - src/shared.js\n---\n';
    const read = (dir) => readModifiedFilesContent(resolveProjectContext(dir), [summary]);
    assert.deepEqual(read(inTree.dir), { kind: 'found', value: 'of the worktree\n' });
    assert.deepEqual(read(repo.dir), { kind: 'found', value: 'of the main checkout\n' });
  });

  // `core.worktree` of the main checkout moves the place of the project folder relative to the top: the same relative
  // path from the worktree leads out of it, here to another repository and to the main checkout.
  for (const [layout, beside] of [['to another repository', false], ['back to the main checkout', true]]) {
    test(`a folder that would lead ${layout} is a reason, not a scope`, () => {
      const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-out-'));
      dirs.push(holder);
      const main = path.join(holder, 'a', 'main');
      const tree = path.join(holder, beside ? 'a' : 'b', 'wt');
      fs.mkdirSync(path.join(holder, 'a', 'other'), { recursive: true });
      const gitIn = (dir) => (...args) => gitOrThrow(args, { cwd: dir, env: { ...process.env, ...IDENTITY } }).trim();
      gitOrThrow(['init', '--initial-branch=main', main], { cwd: holder, env: { ...process.env, ...IDENTITY } });
      const repo = { dir: main, git: gitIn(main) };
      commit(repo, 'README.md', 'chore: base');
      repo.git('worktree', 'add', '-q', '-b', 'feature', tree);
      if (!beside) {
        const stranger = path.join(holder, 'b', 'main');
        gitOrThrow(['init', '--initial-branch=main', stranger], { cwd: holder, env: { ...process.env, ...IDENTITY } });
        commit({ dir: stranger, git: gitIn(stranger) }, 'unrelated.js', 'feat(03-01): unrelated');
      }
      repo.git('config', 'core.worktree', path.join(holder, 'a', 'other'));
      const ctx = { ...resolveProjectContext(tree), projectRoot: main };
      const scope = resolveEvaluationScope(ctx, PLAN);
      assert.equal(scope.status, 'unresolvable');
      assert.equal(scope.reason, 'project-folder-not-in-checkout');
    });
  }

  test('a project folder of the worktree that is a link to another repository is a reason', (t) => {
    if (process.platform === 'win32') return t.skip('a folder link needs a privilege on Windows');
    const { repo, inTree } = worktreeFixture('proj');
    const far = makeRepo();
    commit(far, 'unrelated.js', 'feat(03-01): unrelated');
    inTree.git('rm', '-r', '-q', 'proj');
    fs.symlinkSync(far.dir, path.join(inTree.dir, 'proj'));
    const ctx = { ...resolveProjectContext(inTree.dir), projectRoot: path.join(repo.dir, 'proj') };
    const scope = resolveEvaluationScope(ctx, PLAN);
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'project-folder-not-in-checkout');
  });

  // The place of a listed file follows from the words of its path; links are resolved in the containment check.
  const listed = (ctx, file) => readModifiedFilesContent(ctx, [`---\nfiles_modified:\n  - ${JSON.stringify(file)}\n---\n`]);
  const found = (value) => ({ kind: 'found', value });
  const realOf = (dir) => fs.realpathSync.native(dir);

  /** A file of the same name in the worktree and in the main checkout. */
  function sharedFixture() {
    const fixture = worktreeFixture();
    write(fixture.repo.dir, 'src/shared.js', 'of the main checkout\n');
    write(fixture.inTree.dir, 'src/shared.js', 'of the worktree\n');
    return { ...fixture, ctx: resolveProjectContext(fixture.inTree.dir) };
  }

  test('an absolute path into the worktree, or into the main checkout, is the file of the worktree', () => {
    const { repo, inTree, ctx } = sharedFixture();
    for (const dir of [inTree.dir, repo.dir]) {
      assert.deepEqual(listed(ctx, path.join(realOf(dir), 'src', 'shared.js')), found('of the worktree\n'), dir);
    }
  });

  test('a file of the planning folder is read in the project folder', () => {
    const { repo, ctx } = sharedFixture();
    write(repo.dir, '.planning/NOTES.md', 'notes\n');
    assert.deepEqual(listed(ctx, '.planning/NOTES.md'), found('notes\n'));
  });

  test('a checkout that does not answer leaves the listed files out and does not stop the gate', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const other = makeRepo();
    repo.git('config', 'core.worktree', other.dir);
    const ctx = resolveProjectContext(repo.dir);
    const unread = 'checkout-unanswered:other-top-level';
    assert.deepEqual(listed(ctx, 'src/a.js'), { ...found(''), unread });
    // The note names the listed files, which were not read either.
    write(repo.dir, '.planning/phases/03-a/03-CONTEXT.md', '<decisions>\n- **D-01:** use tabs\n</decisions>\n');
    write(repo.dir, '.planning/phases/03-a/03-01-SUMMARY.md', '---\nfiles_modified:\n  - src/a.js\n---\n');
    const checked = runGsdTools(['check', 'decision-coverage-verify', '.planning/phases/03-a', '.planning/phases/03-a/03-CONTEXT.md'], repo.dir);
    assert.equal(checked.success, true, checked.error);
    const { message } = JSON.parse(checked.output);
    assert.ok(message.includes(`The files that the summaries list were not read (${unread})`), message);
  });

  test('a top level that names the folder above, which is no repository, is another top level', () => {
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-above-'));
    dirs.push(holder);
    const main = path.join(holder, 'main');
    gitOrThrow(['init', '--initial-branch=main', main], { cwd: holder, env: { ...process.env, ...IDENTITY } });
    gitOrThrow(['config', 'core.worktree', holder], { cwd: main });
    // A project below the top of the repository, which has no `.git` entry of its own.
    const app = path.join(main, 'app');
    write(app, '.planning/config.json', '{}');
    assert.equal(silentCheckout(resolveProjectContext(app))?.reason, 'other-top-level');
  });

  /** A repository `p` inside another one, both made by git. */
  function nested() {
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-nested-'));
    dirs.push(holder);
    const env = { ...process.env, ...IDENTITY };
    const p = path.join(holder, 'p');
    for (const dir of [holder, p]) gitOrThrow(['init', '--initial-branch=main', dir], { cwd: path.dirname(holder), env });
    write(p, '.planning/config.json', '{}');
    return { holder, p, env };
  }

  test('a project at the top of its repository whose top level is the folder above is told of another top level', () => {
    const { holder, p, env } = nested();
    // The folder above is no repository.
    cleanup(path.join(holder, '.git'));
    gitOrThrow(['config', 'core.worktree', holder], { cwd: p, env });
    assert.equal(silentCheckout(resolveProjectContext(p))?.reason, 'other-top-level');
  });

  test('a project whose own .git git passes over, below another repository, is one where git did not answer', () => {
    const { p } = nested();
    fs.writeFileSync(path.join(p, '.git', 'HEAD'), 'garbage\n');
    assert.equal(silentCheckout(resolveProjectContext(p))?.reason, 'no-answer');
  });

  test('a sub-repo named out of the project folder and back is not looked for outside a linked worktree', () => {
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-back-'));
    dirs.push(holder);
    const env = { ...process.env, ...IDENTITY };
    const project = path.join(holder, 'holder', 'proj');
    const tree = path.join(holder, 'other', 'wt');
    gitOrThrow(['init', '--initial-branch=main', project], { cwd: holder, env });
    gitOrThrow(['commit', '-q', '--allow-empty', '-m', 'seed'], { cwd: project, env });
    fs.mkdirSync(path.join(holder, 'other'));
    gitOrThrow(['worktree', 'add', '-q', '-b', 'side', tree], { cwd: project, env });
    write(project, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['../proj/app'] } }));
    // A folder of another project, at the place that the name gives beside the worktree.
    write(holder, 'other/proj/app/.git', 'gitdir: /nonexistent\n');
    assert.deepEqual(silentListedRepositories(resolveProjectContext(tree)), []);
  });

  test('a listed sub-repo that is a link is named by its folder, too', (t) => {
    if (process.platform === 'win32') return t.skip('a folder link needs a privilege on Windows');
    const { backend, tree } = subRepoTree(false);
    const workspace = path.dirname(backend);
    fs.symlinkSync(backend, path.join(workspace, 'api'));
    write(workspace, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['api', 'backend'] } }));
    assert.deepEqual(listed(resolveProjectContext(tree), 'api/src/x.js'), found('of the worktree\n'));
  });

  test('a listed file that is a pipe is unreadable and is not waited for', (t) => {
    if (process.platform === 'win32') return t.skip('there is no mkfifo on Windows');
    const repo = makeRepo();
    throwIfFailed(runHook(path.join(repo.dir, 'pipe'), [], { interpreter: 'mkfifo' }), 'mkfifo');
    assert.equal(listed(resolveProjectContext(repo.dir), 'pipe').kind, 'unreadable');
  });

  test('a large listed file is read up to the limit only', () => {
    const repo = makeRepo();
    const limit = 256 * 1024;
    for (const size of [limit - 1, limit, limit + 1]) {
      write(repo.dir, 'big.txt', 'x'.repeat(size));
      assert.equal(listed(resolveProjectContext(repo.dir), 'big.txt').value.length, Math.min(size, limit), String(size));
    }
  });

  /** A workspace with the sub-repo `backend` and a linked worktree of it, outside the sub-repo folder or in it. */
  function subRepoTree(inside) {
    const workspace = makeRepo({ deferScaffold: true });
    write(workspace.dir, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['backend'] } }));
    write(workspace.dir, '.gitignore', 'backend/\n');
    workspace.git('add', '.');
    workspace.git('commit', '-m', 'chore: workspace');
    const backend = path.join(workspace.dir, 'backend');
    const env = { ...process.env, ...IDENTITY };
    const gitIn = (dir) => (...args) => gitOrThrow(args, { cwd: dir, env }).trim();
    gitOrThrow(['init', '--initial-branch=main', backend], { cwd: workspace.dir, env });
    const sub = { dir: backend, git: gitIn(backend) };
    commit(sub, 'src/x.js', 'chore: base', 'of the main folder\n');
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-place-'));
    dirs.push(holder);
    const tree = inside ? path.join(backend, 'trees', 'wt') : path.join(holder, 'wt');
    sub.git('worktree', 'add', '-q', '-b', 'feature', tree);
    write(tree, 'src/x.js', 'of the worktree\n');
    return { backend, tree };
  }

  for (const [place, inside] of [['outside the sub-repo folder', false], ['inside the sub-repo folder', true]]) {
    test(`a worktree of a sub-repo ${place}: each way to name a file gives the file of the worktree`, () => {
      const { backend, tree } = subRepoTree(inside);
      const ctx = resolveProjectContext(tree);
      for (const file of ['backend/src/x.js', path.join(realOf(backend), 'src', 'x.js'), path.join(realOf(tree), 'src', 'x.js')]) {
        assert.deepEqual(listed(ctx, file), found('of the worktree\n'), file);
      }
    });
  }

  /** `folder` of the disk with the last part of `holder` in the other letter case, or null where case is kept apart. */
  const spelledOtherwise = (holder, folder) => {
    const name = path.basename(holder).replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    const other = path.join(path.dirname(holder), name, path.relative(holder, folder));
    return fs.existsSync(other) ? other : null;
  };

  for (const which of ['of the sub-repo', 'of the worktree']) {
    test(`an absolute name whose folder ${which} is spelled in another letter case gives the file of the worktree`, (t) => {
      const { backend, tree } = subRepoTree(false);
      const folder = realOf(which === 'of the sub-repo' ? backend : tree);
      const other = spelledOtherwise(path.dirname(folder), folder);
      if (other === null) return t.skip('the disk keeps the letter case apart');
      assert.deepEqual(listed(resolveProjectContext(tree), path.join(other, 'src', 'x.js')), found('of the worktree\n'));
    });

    test(`an absolute name through a link to the folder ${which} gives the file of the worktree`, (t) => {
      const { backend, tree } = subRepoTree(false);
      const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-alias-'));
      dirs.push(holder);
      const alias = path.join(holder, 'alias');
      fs.symlinkSync(which === 'of the sub-repo' ? backend : tree, alias, 'junction');
      assert.deepEqual(listed(resolveProjectContext(tree), path.join(alias, 'src', 'x.js')), found('of the worktree\n'), t.name);
    });
  }

  test('a folder that .planning links to is read in the worktree under its own name', () => {
    const repo = makeRepo({ deferScaffold: true });
    write(repo.dir, 'docs/g.md', 'of the main folder\n');
    repo.git('add', 'docs');
    repo.git('commit', '-m', 'docs: g');
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-link-'));
    dirs.push(holder);
    const tree = path.join(holder, 'wt');
    repo.git('worktree', 'add', '-q', '-b', 'feature', tree);
    // Only the main checkout has `.planning`, so the project of the worktree is that of the main checkout.
    write(repo.dir, 'docs/config.json', '{}');
    fs.symlinkSync(path.join(repo.dir, 'docs'), path.join(repo.dir, '.planning'), 'junction');
    write(tree, 'docs/g.md', 'of the worktree\n');
    const ctx = resolveProjectContext(tree);
    assert.deepEqual(listed(ctx, path.join(realOf(repo.dir), 'docs', 'g.md')), found('of the worktree\n'));
  });

  test('a repository of the list is named as the disk names it, also when the project folder is not', (t) => {
    const { backend } = subRepoTree(false);
    const workspace = fs.realpathSync.native(path.dirname(backend));
    const other = spelledOtherwise(workspace, workspace);
    if (other === null) return t.skip('the disk keeps the letter case apart');
    const dirsOfList = commitRepositories(resolveProjectContext(other)).repositories.map((repo) => repo.dir);
    assert.ok(dirsOfList.includes(path.join(workspace, 'backend')), dirsOfList.join(' '));
  });

  // The short name of Windows, on each disk: git gives the long name, and only the native real path does.
  test('a project folder named by a short name is the checkout that git names', (t) => {
    const holder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-short-')));
    dirs.push(holder);
    const long = path.join(holder, 'long-name');
    const short = path.join(holder, 'SHORT~1');
    const env = { ...process.env, ...IDENTITY };
    gitOrThrow(['init', '--initial-branch=main', long], { cwd: holder, env });
    write(long, '.planning/config.json', '{}');
    fs.symlinkSync(long, short, 'junction');
    const real = fs.realpathSync;
    const keepsShortNames = (file, options) => {
      const at = path.resolve(String(file));
      if (at !== short && !at.startsWith(`${short}${path.sep}`)) return real(file, options);
      real(file, options);
      return at;
    };
    keepsShortNames.native = real.native;
    fs.realpathSync = keepsShortNames;
    t.after(() => { fs.realpathSync = real; });
    assert.notEqual(checkoutRepository(resolveProjectContext(short)), null);
  });

  test('a link in the main folder of a sub-repo that is a normal file in the worktree is that file', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const { backend, tree } = subRepoTree(false);
    const far = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-far-'));
    dirs.push(far);
    write(far, 'far.js', 'far\n');
    fs.symlinkSync(path.join(far, 'far.js'), path.join(backend, 'src', 'l.js'));
    write(tree, 'src/l.js', 'a file of the worktree\n');
    assert.deepEqual(listed(resolveProjectContext(tree), 'backend/src/l.js'), found('a file of the worktree\n'));
  });

  test('from a repository of its own that is not of the project, the project folder is read', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const vendor = path.join(repo.dir, 'vendor');
    gitOrThrow(['init', vendor], { cwd: repo.dir, env: { ...process.env, ...IDENTITY } });
    const ctx = { ...resolveProjectContext(vendor), projectRoot: repo.dir };
    assert.deepEqual(resolveEvaluationScope(ctx, PLAN).commits.map((c) => c.sha), [a]);
  });
});

describe('resolveEvaluationScope — a linked worktree of a sub-repo', () => {
  test('the history of that sub-repo is read in the worktree', () => {
    const workspace = makeRepo({ deferScaffold: true });
    write(workspace.dir, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['backend'] } }));
    write(workspace.dir, `${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
    write(workspace.dir, '.gitignore', 'backend/\n');
    workspace.git('add', '.');
    workspace.git('commit', '-m', 'docs(03): scaffold phase');
    const backend = path.join(workspace.dir, 'backend');
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scope-sub-'));
    dirs.push(holder);
    const tree = path.join(holder, 'wt');
    const repo = { dir: backend, git: (...args) => gitOrThrow(args, { cwd: backend, env: { ...process.env, ...IDENTITY } }).trim() };
    gitOrThrow(['init', '--initial-branch=main', backend], { cwd: workspace.dir, env: { ...process.env, ...IDENTITY } });
    commit(repo, 'src/base.js', 'chore: base');
    repo.git('worktree', 'add', '-q', '-b', 'feature', tree);
    const inTree = { dir: tree, git: (...args) => gitOrThrow(args, { cwd: tree, env: { ...process.env, ...IDENTITY } }).trim() };
    const main = commit(repo, 'src/main.js', 'feat(03-01): main');
    const work = commit(inTree, 'src/wt.js', 'feat(03-01): wt');

    const planFrom = (dir) => resolveEvaluationScope(resolveProjectContext(dir), { kind: 'plan', planId: '03-01' });
    const scope = planFrom(tree);
    assert.deepEqual(scope.files, ['backend/src/wt.js']);
    assert.deepEqual(scope.commits.map((c) => c.sha), [work]);
    // From the sub-repo itself, its own branch is read as before.
    assert.deepEqual(planFrom(backend).commits.map((c) => c.sha), [main]);
    // The decision coverage reads a listed file of the sub-repo in the worktree too.
    const summary = '---\nfiles_modified:\n  - backend/src/wt.js\n---\n';
    assert.deepEqual(readModifiedFilesContent(resolveProjectContext(tree), [summary]), { kind: 'found', value: 'src/wt.js\n' });
  });
});
