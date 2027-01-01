'use strict';

/**
 * #6043 (Phase 1 of #4908, ADR-4908 §1-§3): resolveProjectContext is the only
 * root resolver. Failing-first suite: every test here is RED until
 * src/project-context.cts (gsd-core/bin/lib/project-context.cjs) exists.
 *
 * Fixtures are real `git init` / `git worktree add` / `git init --bare`
 * repositories in mkdtemp dirs (realpath'd so macOS /var -> /private/var never
 * skews an equality), cleaned with t.after. IO / git failure is injected via
 * deps.execGit, never chmod.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup } = require('./helpers.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

// An option value the probes only echo to a recording runner; no process is spawned with it.
const ECHOED_PROBE_OPTION = 7;
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { withHome } = require('./helpers/isolated-env.cjs');

const {
  resolveProjectContext,
  readGitLayout,
  parseGitConfig,
  probeGitTopLevel,
  probeGitDirs,
} = require('../gsd-core/bin/lib/project-context.cjs');
const shellProjection = require('../gsd-core/bin/lib/shell-command-projection.cjs');

const GIT_CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6043-gitcfg-'));
const EMPTY_GITCONFIG = path.join(GIT_CFG_DIR, 'gitconfig');
fs.writeFileSync(EMPTY_GITCONFIG, '');
after(() => cleanup(GIT_CFG_DIR));

const GIT_ENV = {
  // os.devNull is \\.\nul on win32, which git cannot open as a config file.
  GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'gsd-test',
  GIT_AUTHOR_EMAIL: 'gsd-test@example.invalid',
  GIT_COMMITTER_NAME: 'gsd-test',
  GIT_COMMITTER_EMAIL: 'gsd-test@example.invalid',
};

function git(args, cwd) {
  return gitOrThrow(args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    timeoutMs: GIT_TIMEOUT_MS,
  }).trim();
}

function mkTmp(t, prefix = 'gsd-6043-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => cleanup(dir));
  return dir;
}

/**
 * mkTmp, declared as the home for the test's lifetime. On Windows the layout reader answers only
 * for a repository inside the user's home (ownedByThisUser, src/project-context.cts), so a test
 * that asserts what the reader answers builds its repositories in the home it declares, not in
 * os.tmpdir(), which the runner's sandbox HOME/USERPROFILE (#4635) no longer sits inside.
 */
function mkHome(t, prefix) {
  const dir = mkTmp(t, prefix);
  withHome(t, dir);
  return dir;
}

function real(p) {
  return fs.realpathSync.native(p);
}

function write(file, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

/** A main checkout with one commit; `planning` tracks a .planning/ in it. */
function mkRepo(dir, { planning = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  write(path.join(dir, 'README.md'), '# fixture\n');
  if (planning) write(path.join(dir, '.planning', 'PROJECT.md'), '# project\n');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

function addWorktree(main, wtDir, branch) {
  git(['worktree', 'add', '-q', '-b', branch, wtDir], main);
  return fs.realpathSync.native(wtDir);
}

function subdir(root, depth) {
  const parts = Array.from({ length: depth }, (_, i) => `d${i + 1}`);
  const dir = path.join(root, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const TIMED_OUT = Object.freeze({
  exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true,
});

describe('project-context: main checkout', () => {
  test('project-context: main checkout root', (t) => {
    const root = real(mkRepo(path.join(mkTmp(t), 'main'), { planning: true }));
    const ctx = resolveProjectContext(root);
    assert.equal(ctx.projectRoot, root);
    assert.equal(ctx.worktreeRoot, root);
    assert.equal(ctx.repoRoot, root);
    assert.equal(ctx.planningRoot, real(path.join(root, '.planning')));
    assert.equal(ctx.gitCommonDir, path.join(root, '.git'));
    assert.equal(ctx.isLinkedWorktree, false);
    assert.equal(ctx.provenance.source, 'ancestor');
    assert.equal(ctx.provenance.reason, 'ok');
    assert.equal(ctx.provenance.degraded, false);
    assert.deepEqual(ctx.provenance.warnings, []);
    assert.equal(Object.isFrozen(ctx), true, 'ProjectContext is frozen');
  });

  test('project-context: main subdir', (t) => {
    const root = real(mkRepo(path.join(mkTmp(t), 'main'), { planning: true }));
    for (const depth of [1, 3]) {
      const start = subdir(root, depth);
      const ctx = resolveProjectContext(start);
      assert.equal(ctx.projectRoot, root, `depth ${depth}`);
      assert.equal(ctx.worktreeRoot, root, `depth ${depth}`);
      assert.equal(ctx.repoRoot, root, `depth ${depth}`);
      assert.equal(ctx.isLinkedWorktree, false, `depth ${depth}`);
      assert.equal(ctx.provenance.source, 'ancestor', `depth ${depth}`);
    }
  });
});

describe('project-context: linked worktree', () => {
  test('project-context: linked worktree root', (t) => {
    const main = real(mkRepo(path.join(mkTmp(t), 'main'), { planning: true }));
    const wt = addWorktree(main, path.join(path.dirname(main), 'wt'), 'feat-a');
    const ctx = resolveProjectContext(wt);
    assert.equal(ctx.projectRoot, wt);
    assert.equal(ctx.worktreeRoot, wt);
    assert.equal(ctx.repoRoot, main);
    assert.equal(ctx.gitCommonDir, path.join(main, '.git'));
    assert.equal(ctx.isLinkedWorktree, true);
    assert.equal(ctx.provenance.source, 'ancestor');
  });

  test('project-context: linked worktree subdirectory (#4885)', (t) => {
    const main = real(mkRepo(path.join(mkTmp(t), 'main'), { planning: true }));
    const wt = addWorktree(main, path.join(path.dirname(main), 'wt'), 'feat-a');
    for (const depth of [1, 2, 3]) {
      const ctx = resolveProjectContext(subdir(wt, depth));
      assert.equal(ctx.projectRoot, wt, `depth ${depth}`);
      assert.equal(ctx.worktreeRoot, wt, `depth ${depth}`);
      assert.equal(ctx.repoRoot, main, `depth ${depth}`);
      assert.equal(ctx.isLinkedWorktree, true, `depth ${depth}`);
    }
  });

  test('project-context: worktree without planning falls back to main checkout', (t) => {
    // The worktree is cut BEFORE .planning exists, so only the main checkout has it.
    const main = real(mkRepo(path.join(mkTmp(t), 'main')));
    const wt = addWorktree(main, path.join(path.dirname(main), 'wt'), 'feat-a');
    write(path.join(main, '.planning', 'config.json'), '{}');
    const ctx = resolveProjectContext(subdir(wt, 2));
    assert.equal(ctx.projectRoot, main);
    assert.equal(ctx.planningRoot, real(path.join(main, '.planning')));
    assert.equal(ctx.worktreeRoot, wt);
    assert.equal(ctx.repoRoot, main);
    assert.equal(ctx.isLinkedWorktree, true);
    assert.equal(ctx.provenance.source, 'main-checkout');
  });
});

describe('project-context: planning store', () => {
  test('project-context: symlinked planning store (#4815)', (t) => {
    const tmp = mkTmp(t);
    const holder = real(mkRepo(path.join(tmp, 'holder')));
    const store = path.join(tmp, 'external-store');
    mkRepo(store);
    write(path.join(store, 'planning', 'PROJECT.md'), '# external\n');
    fs.symlinkSync(path.join(store, 'planning'), path.join(holder, '.planning'), 'dir');
    const ctx = resolveProjectContext(subdir(holder, 1));
    assert.equal(ctx.projectRoot, holder);
    assert.equal(ctx.planningRoot, real(path.join(store, 'planning')));
    assert.notEqual(ctx.planningRoot, path.join(holder, '.planning'));
    assert.equal(ctx.worktreeRoot, holder);
  });

  test('project-context: nested repo boundary kept', (t) => {
    const outer = real(mkRepo(path.join(mkTmp(t), 'outer'), { planning: true }));
    const child = path.join(outer, 'child');
    mkRepo(child);
    const start = subdir(real(child), 1);
    const ctx = resolveProjectContext(start);
    assert.notEqual(ctx.projectRoot, outer, '#2843: must not cross into the outer project');
    assert.equal(ctx.projectRoot, start);
    assert.equal(ctx.provenance.source, 'none');
    assert.equal(ctx.worktreeRoot, real(child));
    assert.equal(ctx.planningRoot, path.join(start, '.planning'));
  });

  test('project-context: workspace sub_repos worktree (#4908 comment)', (t) => {
    const tmp = mkTmp(t);
    const main = real(mkRepo(path.join(tmp, 'main-repo')));
    const ws = path.join(tmp, 'workspace');
    write(path.join(ws, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: ['wt-a'] } }));
    const wt = addWorktree(main, path.join(ws, 'wt-a'), 'feat-ws');
    const ctx = resolveProjectContext(subdir(wt, 1));
    assert.equal(ctx.projectRoot, real(ws));
    assert.equal(ctx.planningRoot, real(path.join(ws, '.planning')));
    assert.equal(ctx.worktreeRoot, wt);
    assert.equal(ctx.repoRoot, main);
    assert.equal(ctx.isLinkedWorktree, true);
    assert.equal(ctx.provenance.source, 'workspace');
  });
});

describe('project-context: explicit project dir', () => {
  test('project-context: explicit project dir', (t) => {
    const tmp = mkTmp(t);
    const x = real(mkRepo(path.join(tmp, 'x'), { planning: true }));
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const ctx = resolveProjectContext(elsewhere, { explicit: x });
    assert.equal(ctx.projectRoot, x);
    assert.equal(ctx.worktreeRoot, x);
    assert.equal(ctx.repoRoot, x);
    assert.equal(ctx.provenance.source, 'explicit');
  });

  test('project-context: explicit dir inside linked worktree', (t) => {
    const tmp = mkTmp(t);
    const main = real(mkRepo(path.join(tmp, 'main'), { planning: true }));
    const wt = addWorktree(main, path.join(tmp, 'wt'), 'feat-a');
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const ctx = resolveProjectContext(elsewhere, { explicit: wt });
    assert.equal(ctx.projectRoot, wt);
    assert.equal(ctx.worktreeRoot, wt);
    assert.equal(ctx.repoRoot, main);
    assert.equal(ctx.gitCommonDir, path.join(main, '.git'));
    assert.equal(ctx.isLinkedWorktree, true);
    assert.equal(ctx.provenance.source, 'explicit');
  });
});

describe('project-context: git degradation', () => {
  test('project-context: not a git repo', (t) => {
    const root = mkTmp(t);
    write(path.join(root, '.planning', 'config.json'), '{}');
    const start = subdir(root, 1);
    const ctx = resolveProjectContext(start);
    assert.equal(ctx.worktreeRoot, start);
    assert.equal(ctx.repoRoot, start);
    assert.equal(ctx.gitCommonDir, null);
    assert.equal(ctx.isLinkedWorktree, false);
    assert.equal(ctx.provenance.reason, 'not_git_repo');
    assert.equal(ctx.projectRoot, root, 'the planning walk-up still runs outside git');
  });

  test('project-context: git timeout degrades', (t) => {
    const start = mkTmp(t);
    const calls = [];
    const ctx = resolveProjectContext(start, {
      deps: { readGitLayout: () => null, execGit: (args, opts) => { calls.push({ args, opts }); return TIMED_OUT; } },
    });
    assert.equal(ctx.provenance.degraded, true);
    assert.equal(ctx.provenance.reason, 'git_timed_out');
    assert.equal(ctx.worktreeRoot, start);
    assert.equal(ctx.repoRoot, start);
    assert.equal(ctx.isLinkedWorktree, false);
    assert.ok(calls.length >= 1, 'git was consulted through deps.execGit');
  });

  test('project-context: git spawn failure degrades', (t) => {
    const start = mkTmp(t);
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: () => ({
          exitCode: null, stdout: '', stderr: '', signal: null, error: new Error('spawn git ENOENT'), timedOut: false,
        }),
      },
    });
    assert.equal(ctx.provenance.degraded, true);
    assert.equal(ctx.worktreeRoot, start);
    assert.equal(ctx.repoRoot, start);
  });

  test('project-context: git queries are bounded and run from the start directory', (t) => {
    const root = real(mkRepo(path.join(mkTmp(t), 'main'), { planning: true }));
    const start = subdir(root, 1);
    const calls = [];
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: (args, opts) => {
          calls.push({ args, opts });
          return shellProjection.execGit(args, { ...opts, env: { ...GIT_ENV, ...(opts && opts.env) } });
        },
      },
    });
    assert.equal(ctx.worktreeRoot, root);
    assert.deepEqual(calls[0].args, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--is-inside-work-tree']);
    for (const c of calls) {
      assert.equal(c.opts.cwd, start);
      assert.equal(c.opts.timeout, 10000);
    }
  });

  test('project-context: a main checkout spawns exactly one git process', (t) => {
    const root = real(mkRepo(path.join(mkTmp(t), 'main'), { planning: true }));
    const calls = [];
    const ctx = resolveProjectContext(subdir(root, 1), {
      deps: {
        readGitLayout: () => null,
        execGit: (args, opts) => {
          calls.push(args);
          return shellProjection.execGit(args, { ...opts, env: { ...GIT_ENV, ...(opts && opts.env) } });
        },
      },
    });
    assert.equal(ctx.worktreeRoot, root);
    assert.equal(ctx.repoRoot, root);
    assert.equal(calls.length, 1, `a main checkout needs no worktree list: ${JSON.stringify(calls)}`);
  });

  test('project-context: a linked worktree adds exactly one worktree list', (t) => {
    const tmp = mkTmp(t);
    const main = real(mkRepo(path.join(tmp, 'main')));
    const wt = addWorktree(main, path.join(tmp, 'wt'), 'feat-one-list');
    const calls = [];
    resolveProjectContext(wt, {
      deps: {
        readGitLayout: () => null,
        execGit: (args, opts) => {
          calls.push(args);
          return shellProjection.execGit(args, { ...opts, env: { ...GIT_ENV, ...(opts && opts.env) } });
        },
      },
    });
    assert.deepEqual(calls.map((a) => a[0]), ['rev-parse', 'worktree']);
  });

  test('project-context: git worktree list failure degrades to worktree_list_failed', (t) => {
    const start = mkTmp(t);
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: (args) => {
          const out = (exitCode, stdout, stderr = '') => ({ exitCode, stdout, stderr, signal: null, error: null, timedOut: false });
          if (args[0] === 'rev-parse') return out(0, `${start}\n${start}/.git/worktrees/w\n${start}/.git\ntrue`);
          return out(128, '', 'fatal: unable to read worktrees');
        },
      },
    });
    assert.equal(ctx.provenance.reason, 'worktree_list_failed');
    assert.equal(ctx.provenance.degraded, true);
    assert.equal(ctx.repoRoot, ctx.worktreeRoot);
    assert.equal(ctx.isLinkedWorktree, false);
    assert.equal(ctx.provenance.warnings.length, 1);
  });

  test('project-context: rev-parse "not a git repository" is not_git_repo and not degraded', (t) => {
    const start = mkTmp(t);
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: () => ({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', signal: null, error: null, timedOut: false }),
      },
    });
    assert.equal(ctx.provenance.reason, 'not_git_repo');
    assert.equal(ctx.provenance.degraded, false);
  });

  test('project-context: any other rev-parse failure is git_error and degraded', (t) => {
    const start = mkTmp(t);
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: () => ({ exitCode: 128, stdout: '', stderr: 'fatal: detected dubious ownership in repository at /x\n', signal: null, error: null, timedOut: false }),
      },
    });
    assert.equal(ctx.provenance.reason, 'git_error');
    assert.equal(ctx.provenance.degraded, true);
    assert.equal(ctx.worktreeRoot, start);
    assert.equal(ctx.repoRoot, start);
    assert.equal(ctx.provenance.warnings.length, 1);
  });
});

describe('project-context: repository shapes', () => {
  test('project-context: bare repository', (t) => {
    const tmp = mkTmp(t);
    const src = mkRepo(path.join(tmp, 'src'));
    const bare = path.join(tmp, 'bare.git');
    git(['clone', '-q', '--bare', src, bare], tmp);
    git(['worktree', 'add', '-q', path.join(tmp, 'wt-a'), 'main'], bare);
    git(['worktree', 'add', '-q', '-b', 'feat-b', path.join(tmp, 'wt-b')], bare);
    const wtA = real(path.join(tmp, 'wt-a'));
    const wtB = real(path.join(tmp, 'wt-b'));

    const fromB = resolveProjectContext(wtB);
    assert.equal(fromB.worktreeRoot, wtB);
    assert.equal(fromB.repoRoot, wtA, 'repoRoot is the first non-bare worktree entry');
    assert.equal(fromB.isLinkedWorktree, true);
    assert.equal(fromB.gitCommonDir, real(bare));

    const fromA = resolveProjectContext(wtA);
    assert.equal(fromA.repoRoot, wtA);
    assert.equal(fromA.isLinkedWorktree, false);
  });

  test('project-context: bare repository with no non-bare entry', (t) => {
    const start = mkTmp(t);
    const bareOnly = `worktree ${start}\nbare\n\n`;
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: (args) => {
          const out = (stdout) => ({ exitCode: 0, stdout, stderr: '', signal: null, error: null, timedOut: false });
          if (args[0] === 'rev-parse') return out(`${start}\n${start}/.git/worktrees/w\n${start}/.git\ntrue`);
          if (args[0] === 'worktree') return out(bareOnly);
          return TIMED_OUT;
        },
      },
    });
    assert.equal(ctx.repoRoot, ctx.worktreeRoot);
    assert.equal(ctx.provenance.reason, 'bare_main_worktree');
    assert.equal(ctx.isLinkedWorktree, false);
  });

  test('project-context: submodule', (t) => {
    const tmp = mkTmp(t);
    const lib = mkRepo(path.join(tmp, 'lib'));
    const superRepo = mkRepo(path.join(tmp, 'super'));
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'mods/lib'], superRepo);
    git(['commit', '-q', '-m', 'add submodule'], superRepo);
    const sub = real(path.join(superRepo, 'mods', 'lib'));
    const ctx = resolveProjectContext(sub);
    assert.equal(ctx.worktreeRoot, sub);
    assert.equal(ctx.repoRoot, sub, 'repoRoot is the submodule checkout, never the superproject');
    assert.equal(ctx.isLinkedWorktree, false);
  });
});

describe('project-context: invariants property', () => {
  test('project-context: invariants property', () => {
    const arbitrary = fc.record({
      linked: fc.boolean(),
      planningAt: fc.constantFrom('main', 'wt', 'none'),
      depth: fc.integer({ min: 0, max: 4 }),
    });
    fc.assert(
      fc.property(arbitrary, ({ linked, planningAt, depth }) => {
        const tmp = real(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6043-prop-')));
        try {
          const main = real(mkRepo(path.join(tmp, 'main'), { planning: planningAt === 'main' }));
          let wt = main;
          if (linked) {
            wt = addWorktree(main, path.join(tmp, 'wt'), 'feat-p');
            if (planningAt === 'wt') write(path.join(wt, '.planning', 'config.json'), '{}');
          } else if (planningAt === 'wt') {
            write(path.join(main, '.planning', 'config.json'), '{}');
          }
          const start = subdir(wt, depth);
          const ctx = resolveProjectContext(start);

          assert.equal(ctx.isLinkedWorktree, ctx.worktreeRoot !== ctx.repoRoot);
          assert.equal(ctx.isLinkedWorktree, linked);
          assert.ok(
            start === ctx.worktreeRoot || start.startsWith(ctx.worktreeRoot + path.sep),
            'worktreeRoot contains the start directory',
          );
          if (ctx.provenance.source === 'none') {
            assert.equal(ctx.projectRoot, start);
          } else {
            assert.ok(fs.existsSync(path.join(ctx.projectRoot, '.planning')), 'projectRoot holds .planning');
          }
          if (planningAt === 'none') assert.equal(ctx.provenance.source, 'none');
          assert.equal(Object.isFrozen(ctx), true);
        } finally {
          cleanup(tmp);
        }
      }),
      { seed: 6043, numRuns: 25 },
    );
  });
});

// git names the common folder relative to the real folder, so `..` through a link would leave another folder.
describe('#7888: the common git folder from a start that is a link', { skip: process.platform === 'win32' && 'needs symlink privilege' }, () => {
  const WAYS = { filesystem: {}, git: { deps: { readGitLayout: () => null } } };

  function link(root, target) {
    const at = path.join(root, 'main', 'link');
    fs.symlinkSync(target, at, 'dir');
    return at;
  }

  for (const [way, options] of Object.entries(WAYS)) {
    test(`by the ${way} way: a link to a folder below the top of another repository names that repository`, (t) => {
      const root = mkHome(t);
      mkRepo(path.join(root, 'main'));
      const other = mkRepo(path.join(root, 'other'));
      fs.mkdirSync(path.join(other, 'src'));
      const ctx = resolveProjectContext(link(root, path.join(other, 'src')), options);
      assert.equal(ctx.provenance.layout, way);
      assert.equal(ctx.worktreeRoot, other);
      assert.equal(ctx.gitCommonDir, path.join(other, '.git'));
    });

    test(`by the ${way} way: a link to a deeper folder of the same repository names its .git`, (t) => {
      const root = mkHome(t);
      const main = mkRepo(path.join(root, 'main'));
      const ctx = resolveProjectContext(link(root, subdir(main, 3)), options);
      assert.equal(ctx.gitCommonDir, path.join(main, '.git'));
      assert.equal(ctx.isLinkedWorktree, false);
    });

    test(`by the ${way} way: a link to the top of a repository keeps its spelling`, (t) => {
      const root = mkHome(t);
      mkRepo(path.join(root, 'main'));
      const other = mkRepo(path.join(root, 'other'));
      const at = link(root, other);
      assert.equal(resolveProjectContext(at, options).gitCommonDir, path.join(at, '.git'));
    });
  }
});

// ─── #6355: the git layout read from the filesystem ─────────────────────────
//
// That the reader agrees with real git is proved over git-built fixtures in
// git-layout-parity.process.test.cjs. These cases build the on-disk shapes by
// hand, which is what lets them cover the shapes git itself will not create,
// and pin the reader's other half: what it declines to answer.
describe('#6355: readGitLayout', () => {
  /** The files git needs to see before it calls a directory a git dir. */
  function gitDir(dir, { config = '[core]\n\tbare = false\n' } = {}) {
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    if (config !== null) fs.writeFileSync(path.join(dir, 'config'), config);
    return dir;
  }

  /** A main checkout and one linked worktree of it, as `git worktree add` lays them out. */
  function mainAndLinked(root) {
    const main = path.join(root, 'main');
    const common = gitDir(path.join(main, '.git'));
    const linked = path.join(root, 'linked');
    const linkedGitDir = path.join(common, 'worktrees', 'linked');
    fs.mkdirSync(linked);
    fs.mkdirSync(linkedGitDir, { recursive: true });
    fs.writeFileSync(path.join(linkedGitDir, 'HEAD'), 'ref: refs/heads/linked\n');
    fs.writeFileSync(path.join(linkedGitDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(linkedGitDir, 'gitdir'), `${path.join(linked, '.git')}\n`);
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${linkedGitDir}\n`);
    return { main, common, linked, linkedGitDir };
  }

  test('a main checkout: the checkout is both roots, from its top and from below', (t) => {
    const root = mkHome(t);
    const { main, common } = mainAndLinked(root);
    fs.mkdirSync(path.join(main, 'a', 'b'), { recursive: true });

    for (const start of [main, path.join(main, 'a', 'b')]) {
      assert.deepEqual(readGitLayout(start), {
        worktreeRoot: main, repoRoot: main, gitCommonDir: common, reason: 'ok', degraded: false, warnings: [],
      });
    }
  });

  test('a linked worktree: its own top, the main checkout as the repo root, the shared git dir', (t) => {
    const root = mkHome(t);
    const { main, common, linked } = mainAndLinked(root);
    fs.mkdirSync(path.join(linked, 'a'));

    for (const start of [linked, path.join(linked, 'a')]) {
      assert.deepEqual(readGitLayout(start), {
        worktreeRoot: linked, repoRoot: main, gitCommonDir: common, reason: 'ok', degraded: false, warnings: [],
      });
    }
  });

  test('no repository above the start: the start itself, and that is not a degradation', (t) => {
    const start = path.join(mkHome(t), 'a', 'b');
    fs.mkdirSync(start, { recursive: true });

    assert.deepEqual(readGitLayout(start), {
      worktreeRoot: start, repoRoot: start, gitCommonDir: null, reason: 'not_git_repo', degraded: false, warnings: [],
    });
  });

  test('the nearest repository wins: a repository nested in another answers for what is inside it', (t) => {
    const root = mkHome(t);
    const outer = path.join(root, 'outer');
    const inner = path.join(outer, 'vendor', 'inner');
    gitDir(path.join(outer, '.git'));
    gitDir(path.join(inner, '.git'));
    fs.mkdirSync(path.join(inner, 'src'));

    assert.equal(readGitLayout(path.join(inner, 'src')).worktreeRoot, inner);
    assert.equal(readGitLayout(path.join(outer, 'vendor')).worktreeRoot, outer);
  });

  test('property: from any depth, the answer is the nearest ancestor that holds a repository', (t) => {
    const root = mkHome(t);
    let n = 0;
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 6 }),
      fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 3 }),
      (depth, repoLevels) => {
        n += 1;
        const dirs = [path.join(root, `case-${n}`)];
        for (let level = 1; level <= depth; level += 1) dirs.push(path.join(dirs[level - 1], `d${level}`));
        fs.mkdirSync(dirs[depth], { recursive: true });
        const repos = [...new Set(repoLevels.filter((level) => level <= depth))];
        for (const level of repos) gitDir(path.join(dirs[level], '.git'));

        const layout = readGitLayout(dirs[depth]);
        if (repos.length === 0) return layout.reason === 'not_git_repo' && layout.worktreeRoot === dirs[depth];
        const nearest = dirs[Math.max(...repos)];
        return layout.reason === 'ok' && layout.worktreeRoot === nearest && layout.repoRoot === nearest
          && layout.gitCommonDir === path.join(nearest, '.git');
      },
    ), { numRuns: 60 });
  });

  describe('declines, so that git decides', () => {
    const cases = {
      'a start that does not exist': (root) => path.join(root, 'not-there'),
      'a start inside the git dir': (root) => path.join(mainAndLinked(root).common, 'objects'),
      'a bare repository': (root) => gitDir(path.join(root, 'bare.git'), { config: '[core]\n\tbare = true\n' }),
      'a `.git` whose HEAD git cannot parse': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'HEAD'), 'garbage\n');
        return main;
      },
      'a `.git` with an empty HEAD': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'HEAD'), '');
        return main;
      },
      'a `.git` with no objects directory': (root) => {
        const { main, common } = mainAndLinked(root);
        cleanup(path.join(common, 'objects'));
        return main;
      },
      'a config git would reject': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core\njunk\n');
        return main;
      },
      'a repository format this reader does not know': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\trepositoryformatversion = 2\n');
        return main;
      },
      'an extension this reader does not know': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tfooBar = true\n');
        return main;
      },
      'core.bare spelled in a way a pattern would miss': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\tbare = "true"\n');
        return main;
      },
      'core.bare = true hidden behind a later subsection of core': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\tbare = true\n[core "x"]\n\tbare = false\n');
        return main;
      },
      'core.worktree on the section header line': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core] worktree = ../elsewhere\n');
        return main;
      },
      'a `.git` that is not a git dir': (root) => {
        fs.mkdirSync(path.join(root, 'work', '.git'), { recursive: true });
        return path.join(root, 'work');
      },
      'a `.git` file that names no git dir': (root) => {
        fs.mkdirSync(path.join(root, 'work'));
        fs.writeFileSync(path.join(root, 'work', '.git'), 'not a pointer\n');
        return path.join(root, 'work');
      },
      'a `.git` file larger than a pointer': (root) => {
        fs.mkdirSync(path.join(root, 'work'));
        fs.writeFileSync(path.join(root, 'work', '.git'), `gitdir: ${'x'.repeat(5000)}\n`);
        return path.join(root, 'work');
      },
      'core.worktree in the config': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\tworktree = ../elsewhere\n');
        return main;
      },
      'core.bare = true in the config': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\tbare = true\n');
        return main;
      },
      'an include in the config': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[include]\n\tpath = ../other.config\n');
        return main;
      },
      'core.worktree in the per-worktree config': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config.worktree'), '[core]\n\tworktree = ../elsewhere\n');
        return main;
      },
      'a linked worktree whose main repository is bare': (root) => {
        const { linked, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'config'), '[core]\n\tbare = true\n');
        return linked;
      },
      'a linked worktree whose git dir points back somewhere else': (root) => {
        const { linked, linkedGitDir } = mainAndLinked(root);
        fs.writeFileSync(path.join(linkedGitDir, 'gitdir'), `${path.join(root, 'main', '.git')}\n`);
        return linked;
      },
      'a linked worktree whose git dir is not under <common>/worktrees': (root) => {
        const { linked, linkedGitDir } = mainAndLinked(root);
        fs.writeFileSync(path.join(linkedGitDir, 'commondir'), '..\n');
        return linked;
      },
      'a git dir with a commondir where a main checkout has none': (root) => {
        const { main, common } = mainAndLinked(root);
        fs.writeFileSync(path.join(common, 'commondir'), '.\n');
        return main;
      },
    };
    for (const [name, build] of Object.entries(cases)) {
      test(name, (t) => {
        assert.equal(readGitLayout(build(mkHome(t))), null);
      });
    }

    test('a `.git` that is a symbolic link', { skip: process.platform === 'win32' && 'needs symlink privilege' }, (t) => {
      const root = mkTmp(t);
      const { common } = mainAndLinked(root);
      fs.mkdirSync(path.join(root, 'work'));
      fs.symlinkSync(common, path.join(root, 'work', '.git'), 'dir');
      assert.equal(readGitLayout(path.join(root, 'work')), null);
    });

    // A FIFO blocks whoever opens it for reading until a writer appears. One
    // planted as `config` or `commondir` must never be opened: the open would
    // hang every CLI call. The stand-in turns "opened it" into a failure
    // instead of a hang.
    test('a FIFO where a file is expected is never opened', { skip: process.platform === 'win32' && 'no FIFOs' }, (t) => {
      const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
      const root = mkTmp(t);
      const { main, common, linked, linkedGitDir } = mainAndLinked(root);
      for (const file of [path.join(common, 'config'), path.join(linkedGitDir, 'commondir')]) {
        fs.unlinkSync(file);
        const made = runHook(file, [], { interpreter: 'mkfifo' });
        assert.equal(made.outcome, OUTCOME.EXITED, `mkfifo did not run: ${made.outcome}`);
        assert.equal(made.exitCode, 0, made.stderr);
      }
      const realOpen = fs.openSync;
      const opened = [];
      t.mock.method(fs, 'openSync', (file, ...rest) => {
        if (fs.lstatSync(file).isFIFO()) {
          opened.push(file);
          throw new Error(`opened a FIFO: ${file}`);
        }
        return realOpen.call(fs, file, ...rest);
      });

      assert.equal(readGitLayout(main), null);
      assert.equal(readGitLayout(linked), null);
      assert.deepEqual(opened, []);
    });

    // Windows has no uid. There the reader answers only when everything the
    // answer rests on is inside the user's home directory, and leaves any
    // other repository to git and git's own ownership check.
    test('where there is no uid: a repository outside the home directory', (t) => {
      const root = mkTmp(t);
      const { main, linked } = mainAndLinked(root);
      const home = path.join(root, 'home');
      fs.mkdirSync(home);
      const uid = Object.getOwnPropertyDescriptor(process, 'getuid');
      Object.defineProperty(process, 'getuid', { value: undefined, configurable: true, writable: true });
      t.after(() => {
        if (uid) Object.defineProperty(process, 'getuid', uid);
        else delete process.getuid;
      });

      // One mock, re-pointed. Mocking the same method again would leave the
      // earlier mock installed when the test ends, for every test after it.
      const homedir = t.mock.method(os, 'homedir', () => home);
      assert.equal(readGitLayout(main), null);
      assert.equal(readGitLayout(linked), null);

      // The same repositories, with the home directory above them, are answered.
      homedir.mock.mockImplementation(() => root);
      assert.equal(readGitLayout(main).worktreeRoot, main);
      assert.equal(readGitLayout(linked).repoRoot, main);

      // A home that is a filesystem root vouches for nothing.
      homedir.mock.mockImplementation(() => path.parse(root).root);
      assert.equal(readGitLayout(main), null);
    });

    test('a repository another user owns', { skip: typeof process.getuid !== 'function' && 'no uid on this platform' }, (t) => {
      const { main } = mainAndLinked(mkTmp(t));
      const mine = process.getuid();
      t.mock.method(process, 'getuid', () => mine + 1);
      assert.equal(readGitLayout(main), null);
    });
  });

  describe('parseGitConfig', () => {
    const values = (text) => Object.fromEntries(parseGitConfig(text).values);

    test('sections, subsections, case and the last value of a key', () => {
      assert.deepEqual(values('[Core]\n\tBare = false\n[branch "A b"]\n\tmerge = x\n[core]\n\tbare = true\n'), {
        'core.bare': 'true', 'branch.A b.merge': 'x',
      });
      assert.deepEqual([...parseGitConfig('[core]\n[branch "a"]\n[include]\n').sections].sort(), ['branch', 'core', 'include']);
    });

    test('values: quotes, escapes, comments, continuations, and a key with no value', () => {
      assert.deepEqual(values('[s]\n k = "a;b" ; c\n q = a"b"c\n e = a\\tb\n c = tr\\\nue\n t =  x  \n bare\n'), {
        's.k': 'a;b', 's.q': 'abc', 's.e': 'a\tb', 's.c': 'true', 's.t': 'x', 's.bare': true,
      });
    });

    test('a key on the header line, and a key before any section', () => {
      assert.deepEqual(values('top = 1\n[core] worktree = /tmp\n'), { '.top': '1', 'core.worktree': '/tmp' });
    });

    // `[core "x"]` is its own namespace to git. Read as plain `core`, a later
    // `[core "x"] bare = false` would hide a real `core.bare = true`.
    test('a subsection of core does not override core', () => {
      assert.deepEqual(values('[core]\n\tbare = true\n[core "x"]\n\tbare = false\n'), {
        'core.bare': 'true', 'core.x.bare': 'false',
      });
    });

    test('a form feed or a vertical tab is not whitespace', () => {
      assert.equal(parseGitConfig('[core]\f\n\tfoo = 1\n'), null);
      assert.equal(parseGitConfig('[core]\v\n\tfoo = 1\n'), null);
      assert.deepEqual(values('[s]\n\tk = a\fb\n'), { 's.k': 'a\fb' });
    });

    test('what git rejects is rejected', () => {
      for (const text of ['[core\n', '[ core]\n', '[]\n', '!!!\n', '[s]\n1k = v\n', '[s]\nk_1 = v\n',
        '[s]\nk = "open\n', '[s]\nk = a\\qb\n', '[s]\nk v\n']) {
        assert.equal(parseGitConfig(text), null, JSON.stringify(text));
      }
    });
  });

  test('resolveProjectContext says which path answered, and uses git only when the reader declines', (t) => {
    const { main } = mainAndLinked(mkHome(t));
    const calls = [];
    const execGit = (args, opts) => {
      calls.push(args.join(' '));
      return shellProjection.execGit(args, opts);
    };

    assert.equal(resolveProjectContext(main, { deps: { execGit } }).provenance.layout, 'filesystem');
    assert.deepEqual(calls, []);

    const declined = resolveProjectContext(main, { deps: { execGit, readGitLayout: () => null } });
    assert.equal(declined.provenance.layout, 'git');
    assert.equal(calls.length, 1);
  });

  // #7888: the answer of this call is read by its message, so the call asks git for English.
  test('a folder without a repository is read as one although git is translated', (t) => {
    const calls = [];
    const translated = (args, opts = {}) => {
      calls.push(opts);
      const stderr = opts.env?.LC_ALL === 'C'
        ? 'fatal: not a git repository (or any of the parent directories): .git'
        : 'Schwerwiegend: Kein Git-Repository (oder eines der übergeordneten Verzeichnisse): .git';
      return { exitCode: 128, stdout: '', stderr, signal: null, error: null, timedOut: false };
    };
    const ctx = resolveProjectContext(mkTmp(t), { deps: { execGit: translated, readGitLayout: () => null } });
    assert.deepEqual(calls.map((opts) => opts.env), [{ LC_ALL: 'C' }]);
    assert.equal(ctx.provenance.reason, 'not_git_repo');
  });
});

// ─── #6047 (Phase 5 of #4908, ADR-4908 §6): the seam-owned git probes relocate argv byte-for-byte ───

/** A runner that records its calls and answers with the given result. */
function probeRecorder(result = { status: 0, stdout: '/x\n', stderr: '', signal: null }) {
  const calls = [];
  const runner = (args, opts) => {
    calls.push({ args, opts });
    return result;
  };
  return { runner, calls, result };
}

describe('probeGitTopLevel', () => {
  test('P1: bare call is rev-parse --show-toplevel with only a cwd', () => {
    const { runner, calls } = probeRecorder();
    probeGitTopLevel('/d', runner);
    assert.deepEqual(calls, [{ args: ['rev-parse', '--show-toplevel'], opts: { cwd: '/d' } }]);
    assert.equal('timeout' in calls[0].opts, false);
  });

  test('P3: a timeout is carried exactly, 0 included', () => {
    for (const timeout of [0, 5000]) {
      const { runner, calls } = probeRecorder();
      probeGitTopLevel('/d', runner, { timeout });
      assert.deepEqual(calls[0].opts, { cwd: '/d', timeout });
    }
  });

  test('P4: leading arguments keep their order, an empty list adds none', () => {
    const a = probeRecorder();
    probeGitTopLevel('/d', a.runner, { leading: [] });
    assert.deepEqual(a.calls[0].args, ['rev-parse', '--show-toplevel']);
    const b = probeRecorder();
    probeGitTopLevel('/d', b.runner, { leading: ['-C', '/e', '-c', 'core.x=1'] });
    assert.deepEqual(b.calls[0].args, ['-C', '/e', '-c', 'core.x=1', 'rev-parse', '--show-toplevel']);
  });

  test('P5: queries sit between rev-parse and --show-toplevel', () => {
    const { runner, calls } = probeRecorder();
    probeGitTopLevel('/d', runner, { queries: ['--git-dir', '--abbrev-ref', 'HEAD'] });
    assert.deepEqual(calls[0].args, ['rev-parse', '--git-dir', '--abbrev-ref', 'HEAD', '--show-toplevel']);
  });

  test('P6: the runner result is returned by identity', () => {
    const { runner, result } = probeRecorder({ status: 128, stdout: '', error: new Error('x') });
    assert.equal(probeGitTopLevel('/d', runner), result);
  });

  test('P7: a throwing runner propagates', () => {
    const boom = new Error('spawn failed');
    assert.throws(() => probeGitTopLevel('/d', () => { throw boom; }), boom);
  });

  test('P8: a hostile directory name is only ever the cwd', () => {
    for (const dir of ['/a b', '/$HOME', '/x\ny', '-rf', '--show-toplevel']) {
      const { runner, calls } = probeRecorder();
      probeGitTopLevel(dir, runner);
      assert.equal(calls[0].opts.cwd, dir);
      assert.deepEqual(calls[0].args, ['rev-parse', '--show-toplevel']);
    }
  });

  test('P9: argv is leading ++ rev-parse ++ queries ++ --show-toplevel; inputs are not mutated', () => {
    const words = fc.array(fc.string(), { maxLength: 6 });
    fc.assert(
      fc.property(words, words, fc.option(fc.nat(), { nil: undefined }), (leading, queries, timeout) => {
        const lead = [...leading];
        const qs = [...queries];
        const { runner, calls } = probeRecorder();
        probeGitTopLevel('/d', runner, { leading, queries, timeout });
        assert.deepEqual(calls[0].args, [...lead, 'rev-parse', ...qs, '--show-toplevel']);
        assert.deepEqual(leading, lead);
        assert.deepEqual(queries, qs);
        assert.deepEqual(calls[0].opts, timeout === undefined ? { cwd: '/d' } : { cwd: '/d', timeout });
      }),
    );
  });
});

describe('probeGitDirs', () => {
  test('P2: bare call is rev-parse --git-dir --git-common-dir', () => {
    const { runner, calls } = probeRecorder();
    probeGitDirs('/d', runner);
    assert.deepEqual(calls, [{ args: ['rev-parse', '--git-dir', '--git-common-dir'], opts: { cwd: '/d' } }]);
  });

  test('P3/P4: timeout and leading are carried', () => {
    const { runner, calls } = probeRecorder();
    probeGitDirs('/d', runner, { leading: ['-C', '/e'], timeout: ECHOED_PROBE_OPTION });
    assert.deepEqual(calls[0], {
      args: ['-C', '/e', 'rev-parse', '--git-dir', '--git-common-dir'],
      opts: { cwd: '/d', timeout: ECHOED_PROBE_OPTION },
    });
  });

  test('P6: the runner result is returned by identity', () => {
    const { runner, result } = probeRecorder();
    assert.equal(probeGitDirs('/d', runner), result);
  });

  test('I2: two probes with different runners share no state', () => {
    const a = probeRecorder();
    const b = probeRecorder();
    probeGitTopLevel('/one', a.runner, { queries: ['--git-dir'] });
    probeGitTopLevel('/two', b.runner);
    assert.deepEqual(a.calls[0].args, ['rev-parse', '--git-dir', '--show-toplevel']);
    assert.deepEqual(b.calls[0].args, ['rev-parse', '--show-toplevel']);
    assert.equal(a.calls.length, 1);
    assert.equal(b.calls.length, 1);
  });
});

/**
 * #6919: readGitFacts decided "linked worktree" by comparing two path STRINGS that git prints
 * in different spellings for the same `.git` (relative vs absolute, 8.3 short name vs long
 * name, symlinked alias). A main checkout reached through a spelling git did not canonicalise
 * was misread as linked and paid a needless `git worktree list`. The decision now compares the
 * directories through the resolver's own realpath seam.
 *
 * Every case injects `deps.readGitLayout`, a recording `deps.execGit` and `deps.fs.realpathSync`:
 * no real git, no symlinks, no platform dependence.
 */
describe('#6919 readGitFacts decides linked by directory identity, not path spelling', () => {
  const ROOT = path.resolve(path.sep, 'gsd-6919');
  const MAIN = path.join(ROOT, 'main');
  const MAIN_GIT = path.join(MAIN, '.git');
  const NESTED = path.join(MAIN, 'sub', 'proj');
  const REL_MAIN_GIT = path.join('..', '..', '.git');
  const ALIAS_GIT = path.join(path.resolve(path.sep, 'gsd-6919-alias'), '.git');

  function ok(stdout) {
    return { exitCode: 0, stdout, stderr: '', signal: null, error: null, timedOut: false };
  }

  function porcelain(...roots) {
    return roots.map((root) => `worktree ${root}\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/x\n`).join('\n');
  }

  /**
   * Resolve `start` with the filesystem reader declining. `realpathOf` maps a path to its canonical
   * spelling, or returns undefined to throw; every realpath argument is recorded.
   */
  function resolveWith({ start, top, gitDir, common, list, realpathOf }) {
    const calls = [];
    const realpathArgs = [];
    const ctx = resolveProjectContext(start, {
      deps: {
        readGitLayout: () => null,
        execGit: (args) => {
          calls.push(args);
          if (args[0] === 'rev-parse') return ok([top, gitDir, common].join('\n'));
          if (args[0] === 'worktree') return ok(list);
          throw new Error(`unexpected git call: ${args.join(' ')}`);
        },
        fs: {
          realpathSync: (p) => {
            realpathArgs.push(p);
            const real = realpathOf(p);
            if (real === undefined) throw new Error(`ENOENT: ${p}`);
            return real;
          },
        },
      },
    });
    return { ctx, calls, realpathArgs };
  }

  function mapping(pairs) {
    const table = new Map(pairs);
    return (p) => table.get(p);
  }

  function assertOneRevParse(result) {
    assert.equal(result.calls.length, 1, `exactly one git process, got: ${JSON.stringify(result.calls)}`);
    assert.equal(result.calls[0][0], 'rev-parse');
    assert.equal(result.ctx.isLinkedWorktree, false);
    assert.equal(result.ctx.repoRoot, MAIN);
    assert.equal(result.ctx.worktreeRoot, MAIN);
  }

  test('1: --git-dir relative, --git-common-dir an absolute alias of the same .git: one git call', () => {
    const result = resolveWith({
      start: NESTED,
      top: MAIN,
      gitDir: REL_MAIN_GIT,
      common: ALIAS_GIT,
      list: porcelain(MAIN),
      realpathOf: mapping([[MAIN_GIT, MAIN_GIT], [ALIAS_GIT, MAIN_GIT]]),
    });
    assertOneRevParse(result);
  });

  test('2: --git-dir an absolute alias, --git-common-dir relative: one git call', () => {
    const result = resolveWith({
      start: NESTED,
      top: MAIN,
      gitDir: ALIAS_GIT,
      common: REL_MAIN_GIT,
      list: porcelain(MAIN),
      realpathOf: mapping([[MAIN_GIT, MAIN_GIT], [ALIAS_GIT, MAIN_GIT]]),
    });
    assertOneRevParse(result);
  });

  test('3: an 8.3 short-name spelling and its long name are one .git: one git call', () => {
    // The reported shape: the process started in the short-spelled nested dir; git prints the long
    // absolute top and --git-dir but a --git-common-dir relative to the short start, so the
    // resolved strings differ and only the realpath seam proves they are one `.git`.
    const shortMain = path.join(ROOT, 'RUNNER~1');
    const shortNested = path.join(shortMain, 'sub', 'proj');
    const shortGit = path.join(shortMain, '.git');
    const result = resolveWith({
      start: shortNested,
      top: MAIN,
      gitDir: MAIN_GIT,
      common: REL_MAIN_GIT,
      list: porcelain(MAIN),
      realpathOf: mapping([[shortGit, MAIN_GIT], [MAIN_GIT, MAIN_GIT]]),
    });
    assertOneRevParse(result);
  });

  /** A main checkout that exists: the resolver takes no main entry whose folder does not (#7888). */
  function realMain(t) {
    const main = path.join(real(mkTmp(t)), 'main');
    fs.mkdirSync(path.join(main, '.git'), { recursive: true });
    return { main, mainGit: path.join(main, '.git') };
  }

  test('4: a genuinely linked worktree still runs worktree list and takes repoRoot from the first non-bare entry', (t) => {
    const { main, mainGit } = realMain(t);
    const wt = path.join(ROOT, 'wt');
    const result = resolveWith({
      start: wt,
      top: wt,
      gitDir: path.join(mainGit, 'worktrees', 'wt'),
      common: mainGit,
      list: porcelain(main, wt),
      realpathOf: (p) => p,
    });
    assert.deepEqual(result.calls.map((c) => c[0]), ['rev-parse', 'worktree']);
    assert.equal(result.ctx.isLinkedWorktree, true);
    assert.equal(result.ctx.repoRoot, main);
    assert.equal(result.ctx.worktreeRoot, wt);
  });

  test('5: identical spellings decide on the string match and never ask the realpath seam about .git', () => {
    const result = resolveWith({
      start: NESTED,
      top: MAIN,
      gitDir: MAIN_GIT,
      common: MAIN_GIT,
      list: porcelain(MAIN),
      realpathOf: (p) => p,
    });
    assertOneRevParse(result);
    assert.deepEqual(result.realpathArgs.filter((p) => path.basename(p) === '.git'), []);
  });

  test('6: spellings differ and realpath throws: conservative worktree list, correct result, no throw', () => {
    const result = resolveWith({
      start: NESTED,
      top: MAIN,
      gitDir: REL_MAIN_GIT,
      common: ALIAS_GIT,
      list: porcelain(MAIN),
      realpathOf: () => undefined,
    });
    assert.deepEqual(result.calls.map((c) => c[0]), ['rev-parse', 'worktree']);
    assert.equal(result.ctx.repoRoot, MAIN);
    assert.equal(result.ctx.isLinkedWorktree, false);
  });

  test('7: spellings differ and realpath names two different directories: still linked, worktree list runs', () => {
    const other = path.join(ROOT, 'other', '.git');
    const result = resolveWith({
      start: NESTED,
      top: MAIN,
      gitDir: REL_MAIN_GIT,
      common: other,
      list: porcelain(MAIN),
      realpathOf: mapping([[MAIN_GIT, MAIN_GIT], [other, other]]),
    });
    assert.deepEqual(result.calls.map((c) => c[0]), ['rev-parse', 'worktree']);
  });

  test('9: the start is a symlink straight to the nested dir, --git-common-dir relative to the physical dir: one git call', () => {
    const alias = path.join(ROOT, 'links', 'deep', 'proj-link');
    const result = resolveWith({
      start: alias,
      top: MAIN,
      gitDir: MAIN_GIT,
      common: REL_MAIN_GIT,
      list: porcelain(MAIN),
      realpathOf: mapping([[alias, NESTED], [MAIN_GIT, MAIN_GIT]]),
    });
    assert.equal(result.calls.length, 1, `exactly one git process, got: ${JSON.stringify(result.calls)}`);
    assert.equal(result.ctx.isLinkedWorktree, false);
    assert.equal(result.ctx.repoRoot, MAIN);
    assert.equal(result.ctx.gitCommonDir, MAIN_GIT);
  });

  test('10: a linked worktree reached through a symlink still runs worktree list', (t) => {
    const { main, mainGit } = realMain(t);
    const alias = path.join(ROOT, 'wt-link');
    const wt = path.join(ROOT, 'wt');
    const result = resolveWith({
      start: alias,
      top: wt,
      gitDir: path.join(mainGit, 'worktrees', 'wt'),
      common: mainGit,
      list: porcelain(main, wt),
      realpathOf: (p) => (p === alias ? wt : p),
    });
    assert.deepEqual(result.calls.map((c) => c[0]), ['rev-parse', 'worktree']);
    assert.equal(result.ctx.isLinkedWorktree, true);
    assert.equal(result.ctx.repoRoot, main);
  });

  test('8: property: two spellings the seam maps to one directory cost one git call, to two directories cost two', () => {
    const segment = fc
      .array(fc.constantFrom(...'abcdefghij0123456789~'.split('')), { minLength: 1, maxLength: 8 })
      .map((chars) => chars.join(''));
    fc.assert(
      fc.property(segment, segment, fc.boolean(), (a, b, same) => {
        fc.pre(a !== b);
        const gitDir = path.join(ROOT, a, '.git');
        const common = path.join(ROOT, b, '.git');
        const result = resolveWith({
          start: NESTED,
          top: MAIN,
          gitDir,
          common,
          list: porcelain(MAIN),
          realpathOf: (p) => (same && p === gitDir ? common : p),
        });
        return result.calls.length === (same ? 1 : 2);
      }),
    );
  });
});
