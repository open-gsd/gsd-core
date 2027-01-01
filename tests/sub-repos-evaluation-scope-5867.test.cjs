'use strict';

/**
 * #5867: `planning.sub_repos` workspaces. The workspace root holds `.planning/` and is not a git
 * repo; the code and the commits live in the sub-repos. The evaluation-scope resolver must look
 * in each configured sub-repo and merge what it finds, and report `unresolvable` only when a
 * configured sub-repo itself cannot be read. Behavioral tests against real git fixtures.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const {
  resolveEvaluationScope,
  evaluateEvaluationScope,
  commitIsAncestor,
  driverOverrideEnv,
  createAncestryCheck,
} = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@test.io',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@test.io',
};
const PHASE_DIR = '.planning/phases/01-demo';

const dirs = [];
afterEach(() => { while (dirs.length > 0) cleanup(dirs.pop()); });

function write(dir, rel, content) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (env, ...args) => gitOrThrow(args, { cwd: dir, env: { ...process.env, ...IDENTITY, ...env } }).trim();
  git({}, 'init', '--initial-branch=main');
  return { dir, git: (...args) => git({}, ...args), gitAt: git };
}

/** A workspace: `.planning/` at the root (not a repo) and one git repo per name in `repos`. */
function makeWorkspace(repos, { rootIsRepo = false, subRepos = repos } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-subrepos-'));
  dirs.push(root);
  write(root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: subRepos, commit_docs: false } }));
  write(root, `${PHASE_DIR}/01-01-PLAN.md`, '---\nphase: 01-demo\nplan: 01\n---\n# Plan\n');
  write(root, '.planning/ROADMAP.md', '# Roadmap\n\n## Phases\n\n### Phase 1: Demo\n');
  const ws = { root, repos: {}, rootRepo: null };
  if (rootIsRepo) ws.rootRepo = initRepo(root);
  for (const name of repos) ws.repos[name] = initRepo(path.join(root, name));
  return ws;
}

/** Commit one file in `repo` at a fixed unix `time`; returns the full sha. */
function commit(repo, rel, message, time) {
  write(repo.dir, rel, `${rel}\n`);
  repo.git('add', rel);
  const stamp = `${time} +0000`;
  repo.gitAt({ GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp }, 'commit', '-m', message);
  return repo.git('rev-parse', 'HEAD');
}

const planScope = (ws, options = {}) => resolveEvaluationScope(resolveProjectContext(ws.root), { kind: 'plan', planId: '01-01' }, options);

describe('#5867 plan unit across planning.sub_repos', () => {
  test('[regression] the reproduction resolves the commit of a configured sub-repo', () => {
    const ws = makeWorkspace(['app']);
    const sha = commit(ws.repos.app, 'src/thing.js', 'feat(01-01): add thing', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.reason, null);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
    assert.equal(scope.commits[0].subject, 'feat(01-01): add thing');
  });

  test('[happy] commits from two sub-repos are merged newest first', () => {
    const ws = makeWorkspace(['api', 'web']);
    const oldest = commit(ws.repos.api, 'a.js', 'feat(01-01): api first', 1_700_000_000);
    const newest = commit(ws.repos.web, 'w.js', 'feat(01-01): web second', 1_700_000_200);
    const middle = commit(ws.repos.api, 'b.js', 'fix(01-01): api third', 1_700_000_100);
    const scope = planScope(ws, { commitsOnly: true });
    assert.deepEqual(scope.commits.map((c) => c.sha), [newest, middle, oldest]);
  });

  test('[happy] changed files are workspace-relative and the existing set is the reviewable one', () => {
    const ws = makeWorkspace(['api', 'web']);
    commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    commit(ws.repos.web, 'ui/w.js', 'feat(01-01): w', 1_700_000_100);
    const scope = planScope(ws);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['api/src/a.js', 'web/ui/w.js']);
    assert.deepEqual(scope.files, ['api/src/a.js', 'web/ui/w.js']);
    assert.deepEqual(scope.missingOnDisk, []);
  });

  test('[negative] a plan with no commits anywhere is a truthful none, not unresolvable', () => {
    const ws = makeWorkspace(['api', 'web']);
    commit(ws.repos.api, 'a.js', 'feat(02-01): other plan', 1_700_000_000);
    commit(ws.repos.web, 'w.js', 'chore: unrelated', 1_700_000_100);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.reason, 'no-matching-commits');
    assert.deepEqual(scope.commits, []);
  });

  test('[boundary] maxCommits caps the MERGED list, keeping the newest (limit-1, limit, limit+1)', () => {
    const ws = makeWorkspace(['api', 'web']);
    const shas = [
      commit(ws.repos.api, 'a1.js', 'feat(01-01): a1', 1_700_000_000),
      commit(ws.repos.web, 'w1.js', 'feat(01-01): w1', 1_700_000_100),
      commit(ws.repos.api, 'a2.js', 'feat(01-01): a2', 1_700_000_200),
    ];
    const newestFirst = [...shas].reverse();
    for (const [max, expected] of [[2, 2], [3, 3], [4, 3]]) {
      const scope = planScope(ws, { commitsOnly: true, maxCommits: max });
      assert.deepEqual(scope.commits.map((c) => c.sha), newestFirst.slice(0, expected), `maxCommits ${max}`);
    }
  });

  test('[boundary] since filters the repo that holds it by ancestry and the others by its commit time', () => {
    const ws = makeWorkspace(['api', 'web']);
    commit(ws.repos.web, 'w0.js', 'feat(01-01): w before', 1_699_999_000);
    const first = commit(ws.repos.api, 'a1.js', 'feat(01-01): a1', 1_700_000_000);
    const second = commit(ws.repos.api, 'a2.js', 'feat(01-01): a2', 1_700_000_100);
    const web = commit(ws.repos.web, 'w.js', 'feat(01-01): w', 1_700_000_050);
    const atBoundary = commit(ws.repos.web, 'w2.js', 'feat(01-01): w at the boundary', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true, since: first });
    assert.deepEqual(scope.commits.map((c) => c.sha), [second, web]);
    assert.ok(!scope.commits.some((c) => c.sha === atBoundary), 'a commit made at the since time is not newer than it');
  });

  test('[negative] a since commit no repo holds is unresolvable, never an unfiltered scope', () => {
    const ws = makeWorkspace(['api']);
    commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true, since: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'since-not-found');
  });

  test('[happy] the quick unit is merged across sub-repos the same way', () => {
    const ws = makeWorkspace(['api', 'web']);
    const a = commit(ws.repos.api, 'a.js', 'fix(quick-260101-abc): a', 1_700_000_000);
    const w = commit(ws.repos.web, 'w.js', 'fix(quick-260101-abc): w', 1_700_000_100);
    const scope = resolveEvaluationScope(resolveProjectContext(ws.root), { kind: 'quick', id: 'quick-260101-abc' }, { commitsOnly: true });
    assert.deepEqual(scope.commits.map((c) => c.sha), [w, a]);
  });

  test('[happy] the legacy top-level sub_repos key, blank and duplicate entries and spelling variants resolve once', () => {
    const ws = makeWorkspace(['app'], { subRepos: ['app'] });
    write(ws.root, '.planning/config.json', JSON.stringify({ sub_repos: ['./app', 'app/', '  ', 'app', '.'] }));
    const sha = commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    const scope = planScope(ws);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
    assert.deepEqual(scope.changedFiles, ['app/src/x.js']);
  });

  test('[independence] a sub-repo with no commits yet, or a ref only another repo has, contributes nothing', () => {
    const ws = makeWorkspace(['api', 'fresh']);
    const sha = commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    const empty = planScope(ws, { commitsOnly: true });
    assert.equal(empty.status, 'resolved');
    assert.deepEqual(empty.commits.map((c) => c.sha), [sha]);
    ws.repos.api.git('branch', 'only-api');
    commit(ws.repos.fresh, 'f.js', 'feat(01-01): f', 1_700_000_100);
    const byRef = planScope(ws, { commitsOnly: true, ref: 'only-api' });
    assert.equal(byRef.status, 'resolved');
    assert.deepEqual(byRef.commits.map((c) => c.sha), [sha]);
  });

  test('[negative] a ref no repo has is unresolvable', () => {
    const ws = makeWorkspace(['api']);
    commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true, ref: 'no-such-ref' });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-failed:rev-parse');
  });

  test('[boundary] more than 64 sub_repos entries are refused (limit, limit+1)', () => {
    const names = Array.from({ length: 65 }, (_, i) => `r${i}`);
    const ws = makeWorkspace([], { subRepos: names });
    assert.equal(planScope(ws, { commitsOnly: true }).reason, 'sub-repo-too-many');
    const atLimit = makeWorkspace([], { subRepos: names.slice(0, 64) });
    assert.match(planScope(atLimit, { commitsOnly: true }).reason, /^sub-repo-unreadable:r0:/);
  });

  test('[independence] a root repo with a stale missing sub_repos entry is unresolvable, naming it', () => {
    const ws = makeWorkspace([], { rootIsRepo: true, subRepos: ['gone'] });
    commit(ws.rootRepo, 'docs/x.md', 'docs(01-01): x', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'sub-repo-unreadable:gone:not-a-directory');
  });

  test('[happy] includeFiles prefixes every commit\'s own file list', () => {
    const ws = makeWorkspace(['api']);
    commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    const scope = planScope(ws, { includeFiles: true });
    assert.deepEqual(scope.commits[0].files, ['api/src/a.js']);
  });

  test('[independence] two config names that resolve to one repo are read once', (t) => {
    const ws = makeWorkspace(['api']);
    try {
      fs.symlinkSync(ws.repos.api.dir, path.join(ws.root, 'alias'), 'dir');
    } catch {
      t.skip('symlinks unavailable on this platform');
      return;
    }
    write(ws.root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['api', 'alias'] } }));
    const sha = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    assert.deepEqual(planScope(ws, { commitsOnly: true }).commits.map((c) => c.sha), [sha]);
  });

  test('[hyrums] --pathspec, --committed-since and --milestone-bound apply inside every repo', () => {
    const ws = makeWorkspace(['api', 'web']);
    const tagged = commit(ws.repos.api, 'src/old.js', 'feat(01-01): old', 1_700_000_000);
    ws.repos.api.git('tag', 'v1');
    const fresh = commit(ws.repos.api, 'src/new.js', 'feat(01-01): new', 1_700_000_100);
    const web = commit(ws.repos.web, 'ui/w.js', 'feat(01-01): w', 1_700_000_200);
    assert.deepEqual(planScope(ws, { commitsOnly: true, pathspecs: ['src'] }).commits.map((c) => c.sha), [fresh, tagged]);
    assert.deepEqual(planScope(ws, { commitsOnly: true, committedSince: '2023-01-01' }).commits.map((c) => c.sha), [web, fresh, tagged]);
    assert.deepEqual(planScope(ws, { commitsOnly: true, committedSince: '2030-01-01' }).commits, []);
    // api is bounded at its latest tag; web has no tag, so it is unbounded.
    assert.deepEqual(planScope(ws, { commitsOnly: true, milestoneBound: true }).commits.map((c) => c.sha), [web, fresh]);
  });

  test('[property] spelling variants of a sub_repos name all report the canonical prefix', () => {
    const ws = makeWorkspace(['app']);
    const sha = commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), fc.boolean(), fc.boolean(),
      (dots, slashes, backslash, padded) => {
        const sep = backslash ? '\\' : '/';
        const spelled = (padded ? ' ' : '') + ('.' + sep).repeat(dots) + 'app' + sep.repeat(slashes) + (padded ? ' ' : '');
        write(ws.root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: [spelled] } }));
        const scope = planScope(ws);
        assert.equal(scope.status, 'resolved', spelled);
        assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
        assert.deepEqual(scope.changedFiles, ['app/src/x.js']);
      },
    ), { numRuns: 12 });
  });

  test('[property] the merged list is the newest-first slice of every repo\'s commits, whatever the times and limit', () => {
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 40 })), { minLength: 1, maxLength: 7 }),
      fc.integer({ min: 1, max: 9 }),
      (spec, max) => {
        const ws = makeWorkspace(['api', 'web']);
        // Times strictly increase along one repo's history; the two repos' clocks are offset so no two
        // commits share a time, which makes the newest-first order total.
        const last = { api: 1_700_000_000, web: 1_700_000_000 + 1000 };
        const used = new Set();
        const made = spec.map(([inApi, delta], i) => {
          const name = inApi ? 'api' : 'web';
          last[name] += delta;
          while (used.has(last[name])) last[name] += 1;
          used.add(last[name]);
          return { time: last[name], order: i, sha: commit(ws.repos[name], `f${i}.js`, `feat(01-01): c${i}`, last[name]) };
        });
        const expected = [...made].sort((a, b) => b.time - a.time || b.order - a.order).slice(0, max);
        const got = planScope(ws, { commitsOnly: true, maxCommits: max }).commits.map((c) => c.sha);
        assert.equal(got.length, Math.min(max, made.length));
        assert.deepEqual(got, expected.map((m) => m.sha));
        cleanup(ws.root);
      },
    ), { numRuns: 8 });
  });

  test('[independence] a workspace root that is itself a repo keeps contributing its commits', () => {
    const ws = makeWorkspace(['app'], { rootIsRepo: true });
    write(ws.root, '.gitignore', 'app/\n');
    ws.rootRepo.git('add', '.gitignore');
    ws.rootRepo.gitAt({}, 'commit', '-m', 'chore: ignore app');
    const rootSha = commit(ws.rootRepo, 'docs/plan.md', 'docs(01-01): plan notes', 1_700_000_300);
    const appSha = commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_100);
    const scope = planScope(ws);
    assert.deepEqual(scope.commits.map((c) => c.sha), [rootSha, appSha]);
    assert.deepEqual(scope.changedFiles, ['app/src/x.js', 'docs/plan.md']);
  });

  test('[negative] a root whose .git entry git cannot use is unresolvable, not left out (#7317)', () => {
    const ws = makeWorkspace(['app']);
    commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    write(ws.root, '.git', 'not a gitfile\n');
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'workspace-root-unreadable:git-failed:rev-parse');
  });

  test('[independence] a root repo without a commit contributes nothing (#7317)', () => {
    const ws = makeWorkspace(['app'], { rootIsRepo: true });
    const sha = commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[regression] a `.bare` workspace root with worktrees as sub-repos resolves (#7317)', () => {
    const ws = makeWorkspace([], { subRepos: ['main'] });
    const seed = initRepo(path.join(ws.root, 'seed'));
    const sha = commit(seed, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    const git = (...args) => gitOrThrow(args, { cwd: ws.root, env: { ...process.env, ...IDENTITY } });
    git('clone', '-q', '--bare', 'seed', '.bare');
    write(ws.root, '.git', 'gitdir: ./.bare\n');
    git('worktree', 'add', '-q', './main', 'main');
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[independence] a `.git` directory that is itself a bare repository still resolves (#7317)', () => {
    const ws = makeWorkspace([], { subRepos: ['main'] });
    const seed = initRepo(path.join(ws.root, 'seed'));
    const sha = commit(seed, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    const git = (...args) => gitOrThrow(args, { cwd: ws.root, env: { ...process.env, ...IDENTITY } });
    git('clone', '-q', '--bare', 'seed', '.git');
    git('worktree', 'add', '-q', './main', 'main');
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[negative] a dangling `.git` link at the root is unresolvable (#7317)', { skip: process.platform === 'win32' }, () => {
    const ws = makeWorkspace(['app']);
    commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    fs.symlinkSync('nowhere', path.join(ws.root, '.git'));
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'workspace-root-unreadable:git-failed:rev-parse');
  });

  test('[independence] an empty `.git` folder at the root is no repository (#8113)', () => {
    const ws = makeWorkspace(['app']);
    const sha = commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    fs.mkdirSync(path.join(ws.root, '.git'));
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[negative] a `.git` entry at the root that cannot be read is unresolvable (#8113)', { skip: process.platform === 'win32' }, () => {
    const ws = makeWorkspace(['app']);
    commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_000);
    fs.symlinkSync('.git', path.join(ws.root, '.git'));
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'workspace-root-unreadable:ELOOP');
  });

  // Each makes `rev-parse --verify --quiet HEAD^{commit}` exit 1, as an unborn branch does.
  const BROKEN_HEADS = {
    'a garbage ref file': ['.git/refs/heads/main', 'garbage\n'],
    'a ref to a missing object': ['.git/refs/heads/main', `${'1234567890'.repeat(4)}\n`],
    'a detached HEAD on a missing object': ['.git/HEAD', `${'1234567890'.repeat(4)}\n`],
  };

  for (const [what, [file, content]] of Object.entries(BROKEN_HEADS)) {
    test(`[negative] a sub-repo with ${what} is unresolvable, not a repo without commits (#7317)`, () => {
      const ws = makeWorkspace(['api', 'web']);
      commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
      commit(ws.repos.web, 'w.js', 'feat(01-01): green', 1_700_000_100);
      write(ws.repos.api.dir, file, content);
      const scope = planScope(ws, { commitsOnly: true });
      assert.equal(scope.status, 'unresolvable');
      assert.equal(scope.reason, 'sub-repo-unreadable:api:broken-head');
    });
  }

  test('[negative] a root repo with a garbage ref file is unresolvable (#7317)', () => {
    const ws = makeWorkspace(['app'], { rootIsRepo: true });
    commit(ws.rootRepo, 'docs/x.md', 'docs(01-01): x', 1_700_000_000);
    commit(ws.repos.app, 'src/x.js', 'feat(01-01): x', 1_700_000_100);
    write(ws.root, '.git/refs/heads/main', 'garbage\n');
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'workspace-root-unreadable:broken-head');
  });

  test('[boundary] an unborn branch whose ref path is a directory contributes nothing (#7317)', () => {
    const ws = makeWorkspace(['api', 'web']);
    commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    ws.repos.api.git('branch', '-m', 'feature/x');
    ws.repos.api.git('symbolic-ref', 'HEAD', 'refs/heads/feature');
    const sha = commit(ws.repos.web, 'w.js', 'feat(01-01): w', 1_700_000_100);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[independence] a sub-repo on an unborn branch contributes nothing (#7317)', () => {
    const ws = makeWorkspace(['api', 'web']);
    const sha = commit(ws.repos.web, 'w.js', 'feat(01-01): w', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[independence] no sub_repos configured keeps the legacy unresolvable answer for a non-repo root', () => {
    const ws = makeWorkspace([], { subRepos: [] });
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'git-failed:rev-parse');
  });
});

// #7888: the listing of a merge makes the merge again. A sub-repo's own config can name a command for that.
describe('a merge command from the own config of a sub-repo is not started, and the list stays', () => {
  const lines = (first, last) => `${[first, 'b', 'c', 'd', 'e', 'f', last].join('\n')}\n`;

  /** A sub-repo whose HEAD is a merge: a conflict resolved to one side (`ours`, `theirs`), or a clean merge. */
  function merged(shape) {
    const ws = makeWorkspace(['app']);
    const app = ws.repos.app;
    const save = (rel, content, message) => { write(app.dir, rel, content); app.git('add', rel); app.git('commit', '-m', message); };
    save('f.txt', lines('a', 'g'), 'base');
    app.git('checkout', '-b', 'side');
    save('g.txt', 'only on side\n', 'side file');
    save('f.txt', lines('side', 'g'), 'side');
    app.git('checkout', 'main');
    save('f.txt', shape === 'clean' ? lines('a', 'main') : lines('main', 'g'), 'main');
    if (shape === 'clean') {
      app.git('merge', '--no-ff', '-m', 'feat(01-01): merge side', 'side');
    } else {
      assert.throws(() => app.git('merge', 'side'));
      app.git('checkout', `--${shape}`, 'f.txt');
      app.git('add', 'f.txt');
      app.git('commit', '-m', 'feat(01-01): merge side');
    }
    return { ws, app };
  }

  const listOf = (ws) => {
    const scope = planScope(ws);
    return { status: scope.status, reason: scope.reason, changedFiles: scope.changedFiles };
  };

  const run = (marker) => `printf x > '${marker}'`;
  const settings = {
    'a driver that no attribute names': [() => [['merge.ours.driver', 'true']], ''],
    'a driver that an attribute names': [(marker) => [['merge.marker.driver', run(marker)]], '*.txt merge=marker\n'],
    'a driver whose name holds "="': [(marker) => [['merge.a=b.driver', run(marker)]], '*.txt merge=a=b\n'],
    'a driver with an empty name': [(marker) => [['merge..driver', run(marker)]], '*.txt merge=\n'],
    'the driver of merge.default': [(marker) => [['merge.marker.driver', run(marker)], ['merge.default', 'marker']], ''],
    'a content filter with renormalize': [(marker) => [
      ['filter.marker.clean', `${run(marker)}; cat`], ['filter.marker.smudge', `${run(marker)}; cat`], ['merge.renormalize', 'true'],
    ], '*.txt filter=marker\n'],
    'a content filter with an empty name': [(marker) => [
      ['filter..clean', `${run(marker)}; cat`], ['filter..smudge', `${run(marker)}; cat`], ['merge.renormalize', 'true'],
    ], '*.txt filter=\n'],
  };

  for (const shape of ['ours', 'theirs', 'clean']) {
    for (const [label, [entries, attributes]] of Object.entries(settings)) {
      for (const place of ['the config file', 'an included file']) {
        test(`${label} in ${place}, ${shape} merge`, () => {
          const { ws, app } = merged(shape);
          const before = listOf(ws);
          assert.deepEqual(before.changedFiles, shape === 'clean' ? [] : ['app/f.txt']);
          const marker = path.join(ws.root, 'started').replace(/\\/g, '/');
          const included = path.join(app.dir, '.git', 'extra.config');
          for (const [key, value] of entries(marker)) {
            app.git('config', ...(place === 'the config file' ? [] : ['--file', included]), key, value);
          }
          if (place === 'an included file') app.git('config', 'include.path', 'extra.config');
          write(app.dir, '.git/info/attributes', attributes);
          assert.deepEqual(listOf(ws), before);
          assert.equal(fs.existsSync(marker), false);
        });
      }
    }
  }

  test('the entries that the environment already gives git stay', () => {
    const given = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x.y', GIT_CONFIG_VALUE_0: 'z' };
    const added = driverOverrideEnv(['a', 'union'], given);
    assert.equal(added.GIT_CONFIG_COUNT, '3');
    assert.equal(added.GIT_CONFIG_KEY_0, undefined);
    assert.equal(added.GIT_CONFIG_KEY_1, 'merge.a.driver');
    assert.equal(added.GIT_CONFIG_KEY_2, 'merge.union.driver');
    assert.match(added.GIT_CONFIG_VALUE_2, /merge-file --union /);
  });
});

// #7888: git's default limit for renames with edits is 1000 files. The listing keeps it.
describe('the listing keeps the default rename limit of git', () => {
  /** A sub-repo whose HEAD renames and edits `count` files. No name stays, so git must compare the contents. */
  function renamed(count) {
    const ws = makeWorkspace(['app']);
    const stream = [1, 2].flatMap((n) => {
      const message = n === 1 ? 'base\n' : 'feat(01-01): rename\n';
      const files = Array.from({ length: count }, (_, i) => {
        const body = `alpha ${i}\nbeta ${i}\ngamma ${i}\ndelta ${i}\nepsilon ${i}\n${n === 1 ? 'first' : 'edited'}\n`;
        return `M 100644 inline ${n === 1 ? 'a' : 'b'}${i}\ndata ${body.length}\n${body}`;
      }).join('');
      return `commit refs/heads/main\ncommitter Test <test@test.io> ${1_700_000_000 + n} +0000\n`
        + `data ${message.length}\n${message}${n === 2 ? 'deleteall\n' : ''}${files}`;
    }).join('');
    gitOrThrow(['fast-import', '--quiet'], { cwd: ws.repos.app.dir, input: stream });
    return ws;
  }

  for (const [count, names] of [[999, 999], [1000, 1000], [1001, 2002]]) {
    test(`${count} renames with edits list ${names} names`, () => {
      const scope = planScope(renamed(count));
      assert.equal(scope.status, 'resolved', scope.reason);
      assert.equal(scope.changedFiles.length, names);
    });
  }
});

// #7888: `diff.ignoreSubmodules` of the user changes nothing, and the project's own `.gitmodules` still counts.
describe('a changed submodule is listed as the project says', () => {
  for (const committed of [false, true]) {
    for (const user of [false, true]) {
      test(`.gitmodules ${committed ? 'with' : 'without'} "ignore = all", the user's setting ${user ? 'set' : 'unset'}`, () => {
        const ws = makeWorkspace(['app']);
        const app = ws.repos.app;
        const link = (digit) => app.git('update-index', '--add', '--cacheinfo', `160000,${digit.repeat(40)},m`);
        write(app.dir, '.gitmodules', `[submodule "lib"]\n\tpath = m\n\turl = ./m\n${committed ? '\tignore = all\n' : ''}`);
        app.git('add', '.gitmodules');
        link('1');
        app.git('commit', '-m', 'base');
        write(app.dir, 'x.txt', 'x\n');
        app.git('add', 'x.txt');
        link('2');
        app.git('commit', '-m', 'feat(01-01): move the submodule');
        if (user) app.git('config', 'diff.ignoreSubmodules', 'all');
        assert.deepEqual(planScope(ws).changedFiles, committed ? ['app/x.txt'] : ['app/m', 'app/x.txt']);
      });
    }
  }
});

// #7888: a setting of the user that changes which names git lists does not change the answer.
describe('the phase scope is the same with and without the listing settings of the user', () => {
  /** A phase branch with a catch-up merge of main and, after it, a merge of a branch forked before it. */
  function history(repo, record) {
    const at = { time: 1_700_000_000 };
    const add = (rel, message) => commit(repo, rel, message, at.time += 10);
    const join = (branch, message) => {
      const stamp = `${at.time += 10} +0000`;
      repo.gitAt({ GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp }, 'merge', '--no-ff', '-m', message, branch);
      return repo.git('rev-parse', 'HEAD');
    };
    add('src/a.txt', 'base');
    record?.(add);
    repo.git('checkout', '-b', 'phase');
    const first = add('src/t1.txt', 'feat(01-01): t1');
    repo.git('checkout', '-b', 'sub');
    add('src/e.txt', 'e');
    repo.git('checkout', 'main');
    add('src/b.txt', 'b');
    repo.git('checkout', 'phase');
    const catchUp = join('main', 'catch up');
    join('sub', 'merge sub');
    repo.git('mv', 'src/a.txt', 'src/renamed.txt');
    const second = add('src/t2.txt', 'feat(01-01): t2');
    return [first, catchUp, second];
  }

  const USER = [
    ['log.diffMerges', 'remerge'], ['diff.renames', 'false'], ['log.showRoot', 'false'],
    ['diff.orderFile', 'no-such-file'], ['diff.ignoreSubmodules', 'all'], ['merge.renames', 'false'],
    ['merge.marker.driver', null],
  ];

  for (const layout of ['a single repository', 'a sub-repo']) {
    test(`in ${layout}`, () => {
      const single = layout === 'a single repository';
      const ws = makeWorkspace(single ? [] : ['app'], { rootIsRepo: single, subRepos: single ? [] : ['app'] });
      const repo = single ? ws.rootRepo : ws.repos.app;
      const shas = history(repo, single ? (add) => add(`${PHASE_DIR}/01-01-PLAN.md`, 'plan') : undefined);
      const rows = shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: work** - \`${sha}\``).join('\n');
      write(ws.root, `${PHASE_DIR}/01-01-SUMMARY.md`, `# Summary\n\n## Task Commits\n\n${rows}\n\n## Next\n`);
      const answer = () => {
        const scope = resolveEvaluationScope(resolveProjectContext(ws.root), { kind: 'phase', phase: '1' }, {});
        return { status: scope.status, changedFiles: scope.changedFiles, outsideUnion: scope.outsideUnion };
      };
      const before = answer();
      // The phase start is read in the repository that holds the phase folder, so only a single repository has one.
      assert.ok((single ? before.outsideUnion : before.changedFiles).length > 0, JSON.stringify(before));
      if (single) assert.ok(before.outsideUnion.includes('src/b.txt'), JSON.stringify(before));

      const marker = path.join(ws.root, 'started').replace(/\\/g, '/');
      for (const [key, value] of USER) repo.git('config', key, value ?? `printf x > '${marker}'`);
      write(repo.dir, '.git/info/attributes', '*.txt merge=marker\n');
      assert.deepEqual(answer(), before);
      // No merge of this history needs a driver, so only a sub-repo, whose drivers are never started, is checked.
      if (!single) assert.equal(fs.existsSync(marker), false);
    });
  }
});

describe('#5867 unreadable or hostile sub_repos', () => {
  test('[negative] a configured sub-repo that does not exist is unresolvable and named', () => {
    const ws = makeWorkspace(['api'], { subRepos: ['api', 'ghost'] });
    commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'sub-repo-unreadable:ghost:not-a-directory');
    assert.deepEqual(scope.commits, []);
  });

  test('[negative] a configured directory that is not a git repo is unresolvable', () => {
    const ws = makeWorkspace(['api']);
    fs.mkdirSync(path.join(ws.root, 'plain'));
    write(ws.root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['api', 'plain'] } }));
    commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.match(scope.reason, /^sub-repo-unreadable:plain:/);
  });

  test('[independence] a plain folder of the root repo is covered by the root repo, not refused', () => {
    const ws = makeWorkspace([], { rootIsRepo: true, subRepos: ['inner'] });
    write(ws.root, 'inner/x.js', 'x\n');
    const sha = commit(ws.rootRepo, 'inner/y.js', 'feat(01-01): y', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
  });

  test('[negative] a plain folder under a non-root parent repo is refused, never read through that parent', () => {
    const parent = makeWorkspace([], { rootIsRepo: true, subRepos: [] });
    const ws = { root: path.join(parent.root, 'ws') };
    write(ws.root, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['inner'] } }));
    write(ws.root, 'inner/x.js', 'x\n');
    commit(parent.rootRepo, 'ws/inner/y.js', 'feat(01-01): y', 1_700_000_000);
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'sub-repo-unreadable:inner:not-a-repo-root');
  });

  for (const [label, entry, expected] of [
    ['a parent-escaping path', '../outside', /^sub-repo-escapes-root:\.\.\/outside$/],
    ['an absolute path', path.join(os.tmpdir(), 'elsewhere'), /^sub-repo-escapes-root:/],
    ['a nested parent segment', 'a/../../outside', /^sub-repo-escapes-root:\.\.\/outside$/],
    ['a NUL byte', 'app\0x', /^sub-repo-escapes-root:/],
    ['a non-string entry', 42, /^sub-repo-invalid:0$/],
  ]) {
    test(`[hostile] ${label} in sub_repos is refused as unresolvable`, () => {
      const ws = makeWorkspace([], { subRepos: [entry] });
      const scope = planScope(ws, { commitsOnly: true });
      assert.equal(scope.status, 'unresolvable');
      assert.match(scope.reason, expected);
    });
  }

  test('[hostile] a sub-repo .git/config cannot make a signed commit run a program', (t) => {
    if (process.platform === 'win32') { t.skip('POSIX shell script fixture'); return; }
    const ws = makeWorkspace(['app']);
    const repo = ws.repos.app;
    const first = commit(repo, 'a.js', 'feat(01-01): a', 1_700_000_000);
    const marker = path.join(ws.root, 'gpg-ran');
    const program = path.join(ws.root, 'fake-gpg.sh');
    fs.writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    // A commit object carrying a gpgsig header, so `git log` with showSignature would call gpg.
    const tree = repo.git('rev-parse', `${first}^{tree}`);
    const raw = `tree ${tree}\nparent ${first}\nauthor T <t@t.io> 1700000100 +0000\ncommitter T <t@t.io> 1700000100 +0000\n`
      + 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\nfeat(01-01): signed\n';
    const objectFile = path.join(ws.root, 'signed-commit.txt');
    fs.writeFileSync(objectFile, raw);
    const signed = repo.git('hash-object', '-t', 'commit', '-w', objectFile);
    repo.git('update-ref', 'HEAD', signed);
    repo.git('config', 'log.showSignature', 'true');
    repo.git('config', 'gpg.program', program);
    const scope = planScope(ws);
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.commits.some((c) => c.sha === signed));
    assert.equal(fs.existsSync(marker), false, 'gpg.program from the sub-repo config must never run');
  });

  test('[hostile] a sub_repos symlink that resolves outside the workspace is refused', (t) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-subrepos-out-'));
    dirs.push(outside);
    const outsideRepo = initRepo(outside);
    commit(outsideRepo, 'a.js', 'feat(01-01): leak', 1_700_000_000);
    const ws = makeWorkspace([], { subRepos: ['link'] });
    try {
      fs.symlinkSync(outside, path.join(ws.root, 'link'), 'dir');
    } catch {
      t.skip('symlinks unavailable on this platform');
      return;
    }
    const scope = planScope(ws, { commitsOnly: true });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'sub-repo-escapes-root:link');
    assert.deepEqual(scope.commits, []);
  });
});

describe('#5867 phase unit across planning.sub_repos', () => {
  function summarize(ws, shas) {
    const rows = shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: work** - \`${sha}\``).join('\n');
    write(ws.root, `${PHASE_DIR}/01-01-SUMMARY.md`, `# Summary\n\n## Task Commits\n\n${rows}\n\n## Next\n`);
  }
  const phaseScope = (ws, options = {}) => resolveEvaluationScope(resolveProjectContext(ws.root), { kind: 'phase', phase: '1' }, options);

  test('[happy] task commits listed from two sub-repos resolve to one workspace-relative union', () => {
    const ws = makeWorkspace(['api', 'web']);
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    const w = commit(ws.repos.web, 'ui/w.js', 'feat(01-01): w', 1_700_000_100);
    summarize(ws, [a, w]);
    const scope = phaseScope(ws);
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.deepEqual(scope.files, ['api/src/a.js', 'web/ui/w.js']);
    assert.deepEqual(scope.commits.map((c) => c.sha).sort(), [a, w].sort());
    assert.deepEqual(scope.commits.find((c) => c.sha === a).files, ['api/src/a.js']);
    assert.deepEqual(scope.unreachable, []);
  });

  test('[negative] a listed sha no sub-repo has is named unreachable, the rest still resolve', () => {
    const ws = makeWorkspace(['api', 'web']);
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    const ghost = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    summarize(ws, [a, ghost]);
    const scope = phaseScope(ws);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['api/src/a.js']);
    assert.deepEqual(scope.unreachable, [ghost]);
  });

  test('[negative] a task commit on a side branch of its sub-repo is unreachable, not scope', () => {
    const ws = makeWorkspace(['api', 'web']);
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    commit(ws.repos.web, 'ui/base.js', 'feat(01-01): base', 1_700_000_050);
    ws.repos.web.git('checkout', '-b', 'side');
    const side = commit(ws.repos.web, 'ui/side.js', 'feat(01-01): side', 1_700_000_100);
    ws.repos.web.git('checkout', 'main');
    summarize(ws, [a, side]);
    const scope = phaseScope(ws);
    assert.deepEqual(scope.files, ['api/src/a.js']);
    assert.deepEqual(scope.unreachable, [side]);
  });

  test('[boundary] since on a phase filters the holder by ancestry and the other repos by its commit time', () => {
    const ws = makeWorkspace(['api', 'web']);
    const earlyWeb = commit(ws.repos.web, 'ui/early.js', 'feat(01-01): web early', 1_699_999_000);
    const first = commit(ws.repos.api, 'src/a1.js', 'feat(01-01): a1', 1_700_000_000);
    const second = commit(ws.repos.api, 'src/a2.js', 'feat(01-01): a2', 1_700_000_100);
    const lateWeb = commit(ws.repos.web, 'ui/late.js', 'feat(01-01): web late', 1_700_000_050);
    summarize(ws, [earlyWeb, first, second, lateWeb]);
    const scope = phaseScope(ws, { since: first });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['api/src/a2.js', 'web/ui/late.js']);
  });

  test('[negative] an ambiguous short id in one repo is named unreachable and the other repo still resolves', () => {
    const ws = makeWorkspace(['api', 'web']);
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    const w = commit(ws.repos.web, 'ui/w.js', 'feat(01-01): w', 1_700_000_100);
    summarize(ws, [a, w]);
    const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    const ambiguousInWeb = (args, opts) => (opts && fs.realpathSync(opts.cwd) === fs.realpathSync(ws.repos.web.dir) && args.includes(`${w}^{commit}`)
      ? { exitCode: 128, stdout: '', stderr: 'ambiguous', timedOut: false }
      : execGit(args, opts));
    const scope = phaseScope(ws, { execGit: ambiguousInWeb });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['api/src/a.js']);
    assert.deepEqual(scope.unreachable, [w]);
  });

  test('[independence] a root repo that tracks the phase never lets its degraded range override task commits', () => {
    const ws = makeWorkspace(['api'], { rootIsRepo: true });
    write(ws.root, '.gitignore', 'api/\n');
    ws.rootRepo.git('add', '.');
    ws.rootRepo.gitAt({}, 'commit', '-m', 'docs(01): scaffold');
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    summarize(ws, [a]);
    const scope = phaseScope(ws);
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.deepEqual(scope.files, ['api/src/a.js']);
  });

  test('[boundary] ids x repos over the lookup budget are refused (limit-1, limit, limit+1)', () => {
    const ws = makeWorkspace(['api']);
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    // Unknown ids answer "no such commit" at once, so the budget is exercised without thousands of spawns.
    const noSuchCommit = (args, opts) => (args.some((arg) => /^0{20,}[0-9a-f]*\^\{commit\}$/.test(arg))
      ? { exitCode: 1, stdout: '', stderr: '', timedOut: false }
      : execGit(args, opts));
    const fake = (n) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(40, '0'));
    for (const [ids, refused] of [[1023, false], [1024, false], [1025, true]]) {
      summarize(ws, [a, ...fake(ids - 1)]);
      const scope = phaseScope(ws, { execGit: noSuchCommit });
      assert.equal(scope.reason === 'sub-repo-too-many-lookups', refused, `${ids} ids`);
      if (!refused) {
        assert.equal(scope.status, 'resolved', `${ids} ids`);
        assert.equal(scope.unreachable.length, ids - 1, `${ids} ids`);
      }
    }
  });

  test('[negative] no SUMMARY and no anchor is a loud empty degraded scope, never a pass-shaped one', () => {
    const ws = makeWorkspace(['api']);
    commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    const scope = phaseScope(ws);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.source, 'phase-range');
    assert.equal(scope.reason, 'no-summary:no-phase-start-anchor');
    assert.deepEqual(scope.files, []);
    const verdict = evaluateEvaluationScope({ ctx: resolveProjectContext(ws.root), args: ['--phase', '1'] });
    assert.equal(verdict.outcome, 'advisory');
  });

  test('[negative] an unreadable sub-repo makes the phase unresolvable even when another holds the commits', () => {
    const ws = makeWorkspace(['api'], { subRepos: ['api', 'ghost'] });
    const a = commit(ws.repos.api, 'src/a.js', 'feat(01-01): a', 1_700_000_000);
    summarize(ws, [a]);
    const scope = phaseScope(ws);
    assert.equal(scope.status, 'unresolvable');
    assert.match(scope.reason, /ghost/);
  });
});

describe('#7888 a sub-repo that is a partial clone', () => {
  /**
   * A workspace whose sub-repo `api` is a clone without file contents (`--filter=blob:none`) of a local folder.
   * `history` commits in that folder before the clone is made. A lookup in the clone never fetches.
   */
  function partialClone(history, filter = ['--filter=blob:none']) {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-partial-'));
    dirs.push(source);
    const origin = initRepo(source);
    origin.git('config', 'uploadpack.allowFilter', 'true');
    const shas = history(origin);
    const ws = makeWorkspace([], { subRepos: ['api'] });
    gitOrThrow(['clone', '-q', ...filter, `file://${source.split(path.sep).join('/')}`, path.join(ws.root, 'api')],
      { env: { ...process.env, ...IDENTITY } });
    return { ws, shas };
  }
  const lines = (prefix) => Array.from({ length: 7 }, (_, i) => `${prefix}${i}`);
  const stamp = (repo, message) => { repo.git('add', '-A'); repo.git('commit', '-q', '-m', message); return repo.git('rev-parse', 'HEAD'); };

  const renameAndEdit = (origin) => {
    write(origin.dir, 'a.txt', lines('a').join('\n'));
    stamp(origin, 'chore: seed');
    origin.git('mv', 'a.txt', 'b.txt');
    write(origin.dir, 'b.txt', `${lines('a').join('\n')}\nmore\n`);
    return [stamp(origin, 'feat(01-01): rename')];
  };

  test('in a clone with all file contents, a commit that renames and edits a file lists the new name', () => {
    const { ws } = partialClone(renameAndEdit, []);
    const scope = planScope(ws);
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.changedFiles, ['api/b.txt']);
    assert.deepEqual(scope.missingOnDisk, []);
  });

  test('a commit that renames and edits a file is listed without file contents, with both names', () => {
    const { ws, shas } = partialClone(renameAndEdit);
    const scope = planScope(ws);
    assert.equal(scope.status, 'resolved', scope.reason);
    assert.deepEqual(scope.commits.map((c) => c.sha), shas);
    assert.deepEqual(scope.files, ['api/b.txt']);
    assert.deepEqual(scope.missingOnDisk, ['api/a.txt']);
  });

  test('a listing that needs a missing object says that the object is not in this clone', () => {
    const { ws } = partialClone((origin) => {
      const body = lines('m');
      write(origin.dir, 'm.txt', body.join('\n'));
      stamp(origin, 'chore: seed');
      origin.git('checkout', '-q', '-b', 'side');
      write(origin.dir, 'm.txt', ['first', ...body.slice(1)].join('\n'));
      stamp(origin, 'chore: side');
      origin.git('checkout', '-q', 'main');
      write(origin.dir, 'm.txt', [...body.slice(0, -1), 'last'].join('\n'));
      stamp(origin, 'chore: main');
      origin.git('merge', '-q', '--no-ff', '-m', 'feat(01-01): merge', 'side');
      write(origin.dir, 'm.txt', 'after\n');
      stamp(origin, 'chore: after');
      return [];
    });
    const scope = planScope(ws);
    assert.equal(scope.status, 'unresolvable');
    assert.match(scope.reason, /a needed object is not in this clone/);
  });
});

describe('#5867 the check evaluation-scope verb and commitIsAncestor', () => {
  test('[regression] the verb resolves (outcome pass-shaped, not unavailable) for a sub_repos workspace', () => {
    const ws = makeWorkspace(['app']);
    const sha = commit(ws.repos.app, 'src/thing.js', 'feat(01-01): add thing', 1_700_000_000);
    const result = evaluateEvaluationScope({ ctx: resolveProjectContext(ws.root), args: ['--plan', '01-01', '--commits-only'] });
    assert.notEqual(result.outcome, 'unreadable');
    assert.equal(result.payload.status, 'resolved');
    assert.deepEqual(result.payload.commits.map((c) => c.sha), [sha]);
  });

  test('[happy] commitIsAncestor answers from the sub-repo that holds both commits', () => {
    const ws = makeWorkspace(['api', 'web']);
    const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
    const green = commit(ws.repos.api, 'b.js', 'feat(01-01): green', 1_700_000_100);
    commit(ws.repos.web, 'w.js', 'feat(01-01): w', 1_700_000_200);
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), red, green), true);
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), green, red), false);
  });

  test('[negative] a timeout in one repo is never read as "no" because a clone listed after it answered false', () => {
    const ws = makeWorkspace(['api', 'clone']);
    const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
    const green = commit(ws.repos.api, 'b.js', 'feat(01-01): green', 1_700_000_100);
    const cloneDir = path.join(ws.root, 'clone');
    cleanup(cloneDir);
    gitOrThrow(['clone', '-q', ws.repos.api.dir, cloneDir], { env: { ...process.env, ...IDENTITY } });
    const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    const timingOutInApi = (args, opts) => (opts && fs.realpathSync(opts.cwd) === fs.realpathSync(ws.repos.api.dir)
      ? { exitCode: 1, stdout: '', stderr: '', timedOut: true }
      : execGit(args, opts));
    // The clone holds both commits and would say "no" (green is not an ancestor of red).
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), green, red), false);
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), green, red, timingOutInApi), null);
  });

  test('[negative] commitIsAncestor is null when no sub-repo knows the commits', () => {
    const ws = makeWorkspace(['api']);
    const known = commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', known), null);
  });
});

describe('#8113 a listed folder must be a repository of its own', () => {
  const folders = require('./helpers/sub-repo-folders.cjs');
  const KINDS = [
    ['a plain folder', (root) => folders.makePlainFolder(root, 'sub'), true],
    ['a folder with repository files and no .git', (root) => folders.makeLooseRepositoryFolder(path.join(root, 'sub')), false],
    ['a folder with an empty .git folder', (root) => {
      const dir = path.join(root, 'sub');
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
      return dir;
    }, false],
  ];

  /** `execGit` that records the directory of every call. */
  function recordingGit() {
    const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    const cwds = [];
    const run = (args, opts) => {
      cwds.push(fs.realpathSync.native(opts.cwd));
      return execGit(args, opts);
    };
    return { run, ranIn: (dir) => cwds.includes(fs.realpathSync.native(dir)) };
  }

  for (const [kind, make, needsRootRepo] of KINDS) {
    test(`evaluation scope: ${kind} under a root that is not a repo is not-a-repo-root, with no git call in it`, () => {
      const ws = makeWorkspace(['api'], { subRepos: ['api', 'sub'] });
      commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
      // A tracked plain folder needs a repository to make it in; one in the folder itself stands for it.
      if (needsRootRepo) fs.mkdirSync(path.join(ws.root, 'sub'));
      else make(ws.root);
      const git = recordingGit();
      const scope = planScope(ws, { commitsOnly: true, execGit: git.run });
      assert.equal(scope.status, 'unresolvable');
      assert.equal(scope.reason, 'sub-repo-unreadable:sub:not-a-repo-root');
      assert.equal(git.ranIn(path.join(ws.root, 'sub')), false);
    });

    test(`evaluation scope: ${kind} under a root repo is covered by the root source, with no git call in it`, () => {
      const ws = makeWorkspace(['api'], { rootIsRepo: true, subRepos: ['api', 'sub'] });
      write(ws.root, '.gitignore', 'api/\nsub/*\n!sub/a.txt\n');
      ws.rootRepo.git('add', '.gitignore');
      ws.rootRepo.gitAt({}, 'commit', '-m', 'docs(01): scaffold');
      const sha = commit(ws.repos.api, 'a.js', 'feat(01-01): a', 1_700_000_000);
      const dir = make(ws.root);
      const git = recordingGit();
      const scope = planScope(ws, { commitsOnly: true, execGit: git.run });
      assert.equal(scope.status, 'resolved');
      assert.deepEqual(scope.commits.map((c) => c.sha), [sha]);
      assert.equal(git.ranIn(dir), false);
    });

    test(`commitIsAncestor: ${kind} gives no answer and the next repository is asked`, () => {
      const ws = makeWorkspace(['api'], { rootIsRepo: needsRootRepo, subRepos: ['sub', 'api'] });
      const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
      const green = commit(ws.repos.api, 'b.js', 'feat(01-01): green', 1_700_000_100);
      const dir = make(ws.root);
      const git = recordingGit();
      assert.equal(commitIsAncestor(resolveProjectContext(ws.root), red, green, git.run), true);
      assert.equal(git.ranIn(dir), false);
    });
  }

  // A link to itself makes stat fail with ELOOP, for root too.
  test('a .git entry that cannot be read is never covered by the root source', { skip: process.platform === 'win32' }, () => {
    const ws = makeWorkspace(['api'], { rootIsRepo: true, subRepos: ['sub', 'api'] });
    write(ws.root, '.gitignore', 'api/\nsub/*\n!sub/a.txt\n');
    ws.rootRepo.git('add', '.gitignore');
    ws.rootRepo.gitAt({}, 'commit', '-m', 'docs(01): scaffold');
    const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
    const green = commit(ws.repos.api, 'b.js', 'feat(01-01): green', 1_700_000_100);
    const dir = folders.makePlainFolder(ws.root, 'sub');
    fs.symlinkSync('.git', path.join(dir, '.git'));
    const git = recordingGit();
    const scope = planScope(ws, { commitsOnly: true, execGit: git.run });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'sub-repo-unreadable:sub:ELOOP');
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), red, green, git.run), null);
    assert.equal(git.ranIn(dir), false);
  });

  // Under a root repo git passes over the entry and answers from it; without one git reports no repository.
  for (const [rootIsRepo, reason] of [
    [true, 'sub-repo-unreadable:sub:not-a-repo-root'],
    [false, 'sub-repo-unreadable:sub:git-failed:rev-parse'],
  ]) {
    test(`a .git entry that git does not accept gives no answer (root is a repo: ${rootIsRepo})`, () => {
      const ws = makeWorkspace(['api'], { rootIsRepo, subRepos: ['sub', 'api'] });
      if (rootIsRepo) {
        write(ws.root, '.gitignore', 'api/\nsub/*\n!sub/a.txt\n');
        ws.rootRepo.git('add', '.gitignore');
        ws.rootRepo.gitAt({}, 'commit', '-m', 'docs(01): scaffold');
      }
      const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
      const green = commit(ws.repos.api, 'b.js', 'feat(01-01): green', 1_700_000_100);
      // A tracked plain folder needs a repository to make it in.
      const dir = rootIsRepo ? folders.makePlainFolder(ws.root, 'sub') : path.join(ws.root, 'sub');
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'x\n');
      const scope = planScope(ws, { commitsOnly: true });
      assert.equal(scope.status, 'unresolvable');
      assert.equal(scope.reason, reason);
      assert.equal(commitIsAncestor(resolveProjectContext(ws.root), red, green), null);
    });
  }

  test('commitIsAncestor is null for a listed folder that is missing', () => {
    const ws = makeWorkspace(['api'], { subRepos: ['ghost', 'api'] });
    const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
    assert.equal(commitIsAncestor(resolveProjectContext(ws.root), red, red), null);
  });

  test('#8113: one check run looks for the repositories once, however many questions it asks', () => {
    const ws = makeWorkspace(['web', 'api'], { rootIsRepo: true });
    commit(ws.repos.web, 'w.js', 'feat(01-01): web', 1_700_000_000);
    const red = commit(ws.repos.api, 'a.js', 'test(01-01): red', 1_700_000_000);
    const green = commit(ws.repos.api, 'b.js', 'feat(01-01): green', 1_700_000_100);
    const ctx = resolveProjectContext(ws.root);
    const questions = [[red, green, true], [green, red, false], ['f'.repeat(40), green, null]];
    const probesFor = (count) => {
      let probes = 0;
      const ask = createAncestryCheck(ctx, (args, opts) => {
        if (args.includes('--show-toplevel')) probes += 1;
        return execGit(args, opts);
      });
      for (let i = 0; i < count; i += 1) {
        const [sha, of, expected] = questions[i % questions.length];
        assert.equal(ask(sha, of), expected);
        assert.equal(commitIsAncestor(ctx, sha, of), expected);
      }
      return probes;
    };
    const once = probesFor(1);
    assert.ok(once > 0, 'the runner sees the probes');
    assert.equal(probesFor(12), once);
  });
});
