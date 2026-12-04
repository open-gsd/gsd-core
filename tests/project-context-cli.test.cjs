'use strict';

/**
 * #6043 (Phase 1 of #4908, ADR-4908 §3): CLI contracts of the project-context
 * seam, driven through the real gsd-tools dispatcher from linked-worktree
 * subdirectories: the commit verb refuses to write outside the worktree, the
 * workspace sub_repos layout resolves to the workspace, and `query
 * project-context` prints the resolved context.
 *
 * Failing-first: RED until the seam, the commit refusal and the verb exist.
 *
 * #6820 (Phase 2a of #6044): the second half of this file, from the block
 * marked `#6820` down, covers the resolver consumers: `uat render-checkpoint`
 * under a symlinked planning store, verification reading `ctx.projectRoot`, and
 * the retired `--project-dir` global.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGsdTools, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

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

function head(dir) {
  return git(['rev-parse', 'HEAD'], dir);
}

function mkTmp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6043-cli-')));
  t.after(() => cleanup(dir));
  return dir;
}

function write(file, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

const COMMIT_DOCS_ON = JSON.stringify({ commit_docs: true });

function mkRepo(dir, { planning = false, gitignore = '' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  write(path.join(dir, 'README.md'), '# fixture\n');
  if (gitignore) write(path.join(dir, '.gitignore'), gitignore);
  if (planning) write(path.join(dir, '.planning', 'config.json'), COMMIT_DOCS_ON);
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

function addWorktree(main, wtDir, branch) {
  git(['worktree', 'add', '-q', '-b', branch, wtDir], main);
  return fs.realpathSync.native(wtDir);
}

function run(args, cwd, tmp) {
  return runGsdTools([...args, '--json-errors'], cwd, isolatedEnv({ home: tmp, override: GIT_ENV }));
}

/** The typed result object a verb printed, from stdout or (json-errors) stderr. */
function outcome(res) {
  for (const text of [res.output, res.error]) {
    if (!text) continue;
    for (const candidate of [text, ...text.split('\n').reverse()]) {
      try {
        const value = JSON.parse(candidate);
        if (value && typeof value === 'object') return value;
      } catch {
        // not JSON; try the next candidate
      }
    }
  }
  return null;
}

function assertRefused(res, reason) {
  assert.notEqual(res.exitCode, 0, `refusal must exit non-zero; got ${JSON.stringify(res)}`);
  const o = outcome(res);
  assert.ok(o, `refusal must print a typed result; got ${JSON.stringify(res)}`);
  assert.equal(o.reason, reason);
  if ('committed' in o) assert.equal(o.committed, false);
}

/** Main checkout whose .planning exists ONLY in main (untracked), plus a linked worktree without it. */
function mkMainOnlyPlanning(t, { gitignore = '' } = {}) {
  const tmp = mkTmp(t);
  const main = fs.realpathSync.native(mkRepo(path.join(tmp, 'main'), { gitignore }));
  const wt = addWorktree(main, path.join(tmp, 'wt'), 'feat-a');
  write(path.join(main, '.planning', 'config.json'), COMMIT_DOCS_ON);
  write(path.join(main, '.planning', 'STATE.md'), '# state\n');
  const sub = path.join(wt, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  return { tmp, main, wt, sub };
}

/** Main checkout with tracked .planning, plus a linked worktree that has its own copy. */
function mkTrackedPlanning(t) {
  const tmp = mkTmp(t);
  const main = fs.realpathSync.native(mkRepo(path.join(tmp, 'main'), { planning: true }));
  const wt = addWorktree(main, path.join(tmp, 'wt'), 'feat-a');
  const sub = path.join(wt, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  return { tmp, main, wt, sub };
}

describe('project-context CLI: commit refuses to write outside the worktree', () => {
  test('commit: refuses outside_worktree (#4885 contract)', (t) => {
    const { tmp, main, wt, sub } = mkMainOnlyPlanning(t);
    const mainBefore = head(main);
    const wtBefore = head(wt);
    const res = run(['commit', 'docs: planning from worktree', '--files', '.planning/STATE.md'], sub, tmp);
    assertRefused(res, 'outside_worktree');
    assert.equal(head(main), mainBefore, 'main checkout HEAD unchanged');
    assert.equal(head(wt), wtBefore, 'worktree HEAD unchanged');
  });

  test('commit: refuses outside_worktree for the default .planning/ path', (t) => {
    const { tmp, main, wt, sub } = mkMainOnlyPlanning(t);
    const mainBefore = head(main);
    const wtBefore = head(wt);
    const res = run(['commit', 'docs: default planning commit'], sub, tmp);
    assertRefused(res, 'outside_worktree');
    assert.equal(head(main), mainBefore);
    assert.equal(head(wt), wtBefore);
  });

  test('commit: gitignored planning still skips', (t) => {
    const { tmp, main, wt, sub } = mkMainOnlyPlanning(t, { gitignore: '.planning/\n' });
    const mainBefore = head(main);
    const wtBefore = head(wt);
    const res = run(['commit', 'docs: ignored planning', '--files', '.planning/STATE.md'], sub, tmp);
    assert.equal(res.exitCode, 0, `skip is not an error; got ${JSON.stringify(res)}`);
    const o = outcome(res);
    assert.ok(o);
    assert.equal(o.committed, false);
    assert.notEqual(o.reason, 'outside_worktree', 'the refusal is after the commit_docs skip');
    assert.equal(head(main), mainBefore);
    assert.equal(head(wt), wtBefore);
  });

  test('commit: worktree subdirectory commits in worktree (#4885)', (t) => {
    const { tmp, main, wt, sub } = mkTrackedPlanning(t);
    write(path.join(wt, '.planning', 'STATE.md'), '# state in the worktree\n');
    const mainBefore = head(main);
    const wtBefore = head(wt);
    const res = run(['commit', 'docs: state from worktree subdir', '--files', '.planning/STATE.md'], sub, tmp);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    const o = outcome(res);
    assert.ok(o);
    assert.equal(o.committed, true);
    assert.notEqual(head(wt), wtBefore, 'worktree HEAD advanced');
    assert.equal(head(main), mainBefore, 'main checkout HEAD unchanged');
    assert.match(git(['show', '--name-only', '--format=', 'HEAD'], wt), /\.planning\/STATE\.md/);
    assert.equal(git(['status', '--porcelain'], main), '', 'main checkout untouched');
  });

  test('commit: escaping --files refused', (t) => {
    const { tmp, main, wt } = mkTrackedPlanning(t);
    write(path.join(tmp, 'outside.md'), '# outside\n');
    const mainBefore = head(main);
    const wtBefore = head(wt);
    const res = run(['commit', 'docs: escaping path', '--files', '../outside.md'], wt, tmp);
    assertRefused(res, 'outside_worktree');
    assert.equal(head(main), mainBefore);
    assert.equal(head(wt), wtBefore);
  });

  test('commit: dot-dot staying inside accepted', (t) => {
    const { tmp, wt } = mkTrackedPlanning(t);
    write(path.join(wt, '.planning', 'b.md'), '# b\n');
    const before = head(wt);
    const res = run(['commit', 'docs: dot-dot inside', '--files', '.planning/a/../b.md'], wt, tmp);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    assert.equal(outcome(res).committed, true);
    assert.notEqual(head(wt), before);
  });

  test('commit: absolute --files path inside the worktree accepted', (t) => {
    const { tmp, wt, sub } = mkTrackedPlanning(t);
    const abs = path.join(wt, '.planning', 'abs.md');
    write(abs, '# abs\n');
    const before = head(wt);
    const res = run(['commit', 'docs: absolute inside', '--files', abs], sub, tmp);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    assert.equal(outcome(res).committed, true);
    assert.notEqual(head(wt), before);
  });

  test('commit: not a git repo refuses not_git_repo', (t) => {
    const tmp = mkTmp(t);
    const dir = path.join(tmp, 'plain');
    write(path.join(dir, '.planning', 'config.json'), COMMIT_DOCS_ON);
    write(path.join(dir, '.planning', 'STATE.md'), '# state\n');
    const res = run(['commit', 'docs: no repo', '--files', '.planning/STATE.md'], dir, tmp);
    assertRefused(res, 'not_git_repo');
    assert.equal(fs.existsSync(path.join(dir, '.git')), false, 'no repository was created');
  });

  test('commit: refused outside_worktree from a linked worktree inside a planning.sub_repos workspace (ADR-4908 §3)', (t) => {
    const tmp = mkTmp(t);
    const main = fs.realpathSync.native(mkRepo(path.join(tmp, 'main-repo')));
    const ws = path.join(tmp, 'workspace');
    write(path.join(ws, 'README.md'), '# workspace\n');
    git(['init', '-q', '-b', 'main'], ws);
    git(['add', 'README.md'], ws);
    git(['commit', '-q', '-m', 'workspace init'], ws);
    write(
      path.join(ws, '.planning', 'config.json'),
      JSON.stringify({ commit_docs: true, planning: { sub_repos: ['wt-a'] } }),
    );
    write(path.join(ws, '.planning', 'STATE.md'), '# workspace state\n');
    const wt = addWorktree(main, path.join(ws, 'wt-a'), 'feat-ws-commit');
    const sub = path.join(wt, 'src');
    fs.mkdirSync(sub, { recursive: true });
    const wsBefore = head(ws);
    const mainBefore = head(main);
    const wtBefore = head(wt);

    const res = run(['commit', 'docs: workspace planning', '--files', '.planning/STATE.md'], sub, tmp);
    assertRefused(res, 'outside_worktree');
    assert.equal(head(ws), wsBefore, 'workspace repo HEAD unchanged');
    assert.equal(head(main), mainBefore, 'main checkout HEAD unchanged');
    assert.equal(head(wt), wtBefore, 'worktree HEAD unchanged');
  });

  describe('commit: a symlinked path to the worktree is not outside it', () => {
    const skip = process.platform === 'win32' ? 'symlink creation needs privileges on win32' : false;

    function mkLinked(t) {
      const tmp = mkTmp(t);
      const repo = fs.realpathSync.native(mkRepo(path.join(tmp, 'real', 'repo'), { planning: true }));
      const link = path.join(tmp, 'link');
      fs.symlinkSync(path.join(tmp, 'real'), link, 'dir');
      write(path.join(repo, '.planning', 'STATE.md'), '# state\n');
      return { tmp, repo, viaLink: path.join(link, 'repo') };
    }

    test('cwd reached through a symlinked directory is not refused', { skip }, (t) => {
      const { tmp, repo, viaLink } = mkLinked(t);
      const before = head(repo);
      const res = run(['commit', 'docs: via symlinked cwd', '--files', '.planning/STATE.md'], viaLink, tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(outcome(res).committed, true);
      assert.notEqual(head(repo), before);
    });

    test('absolute in-tree path through the symlinked prefix is not refused', { skip }, (t) => {
      const { tmp, repo, viaLink } = mkLinked(t);
      const before = head(repo);
      const abs = path.join(viaLink, '.planning', 'STATE.md');
      const res = run(['commit', 'docs: via symlinked absolute path', '--files', abs], repo, tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(outcome(res).committed, true);
      assert.notEqual(head(repo), before);
    });

    test('non-canonical os.tmpdir() absolute path is not refused (macOS /var vs /private/var)', (t) => {
      const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6043-raw-'));
      t.after(() => cleanup(raw));
      const repo = mkRepo(path.join(raw, 'repo'), { planning: true });
      write(path.join(repo, '.planning', 'STATE.md'), '# state\n');
      const before = head(repo);
      const res = run(['commit', 'docs: raw tmpdir', '--files', path.join(repo, '.planning', 'STATE.md')], repo, raw);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(outcome(res).committed, true);
      assert.notEqual(head(repo), before);
    });
  });
});

describe('project-context CLI: workspace and verb', () => {
  test('project-context: workspace sub_repos worktree config-path (#4908 comment)', (t) => {
    const tmp = mkTmp(t);
    const main = fs.realpathSync.native(mkRepo(path.join(tmp, 'main-repo')));
    const ws = path.join(tmp, 'workspace');
    write(path.join(ws, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: ['wt-a'] } }));
    const wt = addWorktree(main, path.join(ws, 'wt-a'), 'feat-ws');
    const sub = path.join(wt, 'src');
    fs.mkdirSync(sub, { recursive: true });

    const res = run(['config-path', '--raw'], sub, tmp);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    assert.equal(
      fs.realpathSync.native(res.output.trim()),
      fs.realpathSync.native(path.join(ws, '.planning', 'config.json')),
      'config-path resolves to the workspace, not the main checkout',
    );
  });

  test('project-context verb: JSON of the resolved context', (t) => {
    const { tmp, main, wt, sub } = mkTrackedPlanning(t);
    const res = run(['query', 'project-context'], sub, tmp);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    const ctx = JSON.parse(res.output);
    assert.equal(ctx.projectRoot, wt);
    assert.equal(ctx.planningRoot, fs.realpathSync.native(path.join(wt, '.planning')));
    assert.equal(ctx.worktreeRoot, wt);
    assert.equal(ctx.repoRoot, main);
    assert.equal(ctx.gitCommonDir, path.join(main, '.git'));
    assert.equal(ctx.isLinkedWorktree, true);
    assert.equal(ctx.provenance.source, 'ancestor');
    assert.equal(ctx.provenance.reason, 'ok');
    assert.equal(ctx.provenance.degraded, false);
    assert.deepEqual(ctx.provenance.warnings, []);
    assert.deepEqual(
      Object.keys(ctx).sort(),
      ['gitCommonDir', 'isLinkedWorktree', 'planningRoot', 'projectRoot', 'provenance', 'repoRoot', 'worktreeRoot'],
    );
  });

  test('project-context verb: --raw prints worktreeRoot', (t) => {
    const { tmp, wt, sub } = mkTrackedPlanning(t);
    const res = run(['query', 'project-context', '--raw'], sub, tmp);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    assert.equal(res.output.trim(), wt);
  });
});

// ─── #6820 (Phase 2a of #6044): the resolver consumers take the ProjectContext ───
{
  /**
   * #6820 (Phase 2a of #6044 / epic #4908, ADR-4908): the resolver consumers take
   * the ProjectContext. Failing-first suite (matrix: T1-T12).
   *
   * Fixtures are real directories in mkdtemp dirs (realpath'd so macOS
   * /var -> /private/var never skews an equality), cleaned with t.after.
   */

  const { resolveProjectContext, requirePlanningArtifactPath } = require('../gsd-core/bin/lib/project-context.cjs');
  const projectRootModule = require('../gsd-core/bin/lib/project-root.cjs');
  const verification = require('../gsd-core/bin/lib/verification.cjs');

  const UAT_BODY = '---\nstatus: testing\n---\n\n## Current Test\n\nnumber: 1\nname: Login\nexpected: user sees the dashboard\n';
  const PHASE = '01-x';

  /** repo/.planning is a symlink to ../repo-planning, which holds the phase + UAT file. */
  function mkSymlinkedPlanning(t) {
    const base = mkTmp(t);
    const repo = path.join(base, 'repo');
    const store = path.join(base, 'repo-planning');
    fs.mkdirSync(repo, { recursive: true });
    write(path.join(store, 'phases', PHASE, `${PHASE}-UAT.md`), UAT_BODY);
    fs.symlinkSync(store, path.join(repo, '.planning'), 'dir');
    return { base, repo, store };
  }

  describe('uat render-checkpoint containment for planning artifacts (B9)', () => {
    test('renderCheckpointAcceptsUatFileUnderSymlinkedPlanningStore', (t) => {
      const { repo } = mkSymlinkedPlanning(t);
      const r = runGsdTools(['uat', 'render-checkpoint', '--file', `.planning/phases/${PHASE}/${PHASE}-UAT.md`], repo);
      assert.equal(r.success, true, r.error);
      assert.match(r.output, /Login/);
    });

    test('renderCheckpointAcceptsAChildWhoseNameStartsWithTwoDots', (t) => {
      const { repo, store } = mkSymlinkedPlanning(t);
      write(path.join(store, 'phases', PHASE, '..odd-UAT.md'), UAT_BODY);
      const r = runGsdTools(['uat', 'render-checkpoint', '--file', `.planning/phases/${PHASE}/..odd-UAT.md`], repo);
      assert.equal(r.success, true, r.error);
      assert.match(r.output, /Login/);
    });

    test('requirePlanningArtifactPathChoosesTheStoreForPlanningPathsAndTheProjectForTheRest', (t) => {
      const { repo, store } = mkSymlinkedPlanning(t);
      write(path.join(repo, 'src', 'a.txt'), 'alpha\n');
      const ctx = resolveProjectContext(repo);
      const planning = requirePlanningArtifactPath(ctx, `.planning/phases/${PHASE}/${PHASE}-UAT.md`, 'artifact');
      // `resolved` is the real target, spelled by the JS realpath (the old project-root check's spelling), not by
      // ctx.planningRoot's realpathSync.native, which expands Windows 8.3 names that cwd keeps.
      assert.equal(planning.resolved, fs.realpathSync(path.join(repo, '.planning', 'phases', PHASE, `${PHASE}-UAT.md`)));
      // A path given through the store's own location resolves to that location.
      const viaStore = requirePlanningArtifactPath(ctx, path.join(store, 'phases', PHASE, `${PHASE}-UAT.md`), 'artifact');
      assert.equal(viaStore.resolved, path.join(fs.realpathSync.native(store), 'phases', PHASE, `${PHASE}-UAT.md`));
      assert.equal(planning.display, path.join('.planning', 'phases', PHASE, `${PHASE}-UAT.md`));
      const project = requirePlanningArtifactPath(ctx, 'src/a.txt', 'artifact');
      assert.equal(project.resolved, path.join(fs.realpathSync.native(repo), 'src', 'a.txt'));
      assert.equal(project.display, path.join('src', 'a.txt'));
      assert.throws(() => requirePlanningArtifactPath(ctx, '../outside/x.md', 'artifact'), /artifact validation failed: Path escapes allowed directory/);
    });

    test('renderCheckpointStillWorksWithARealPlanningDirectory', (t) => {
      const repo = path.join(mkTmp(t), 'repo');
      write(path.join(repo, '.planning', 'phases', PHASE, `${PHASE}-UAT.md`), UAT_BODY);
      const r = runGsdTools(['uat', 'render-checkpoint', '--file', `.planning/phases/${PHASE}/${PHASE}-UAT.md`], repo);
      assert.equal(r.success, true, r.error);
      assert.match(r.output, /Login/);
    });

    test('renderCheckpointRefusesSiblingDirectorySharingThePlanningStorePrefix', (t) => {
      const { base, repo } = mkSymlinkedPlanning(t);
      const evil = path.join(base, 'repo-planning-evil', 'x-UAT.md');
      write(evil, UAT_BODY);
      const r = runGsdTools(['uat', 'render-checkpoint', '--file', evil], repo);
      assert.equal(r.success, false);
      assert.match(r.error, /UAT file validation failed: Path escapes allowed directory/);
    });

    test('renderCheckpointRefusesTraversalOutOfTheProject', (t) => {
      const { base, repo } = mkSymlinkedPlanning(t);
      write(path.join(base, 'outside', 'UAT.md'), UAT_BODY);
      const r = runGsdTools(['uat', 'render-checkpoint', '--file', '../outside/UAT.md'], repo);
      assert.equal(r.success, false);
      assert.match(r.error, /UAT file validation failed: Path escapes allowed directory/);
    });

    test('renderCheckpointRefusesSymlinkLeavingBothRoots', (t) => {
      const { base, repo, store } = mkSymlinkedPlanning(t);
      const target = path.join(base, 'outside', 'UAT.md');
      write(target, UAT_BODY);
      fs.symlinkSync(target, path.join(store, 'phases', PHASE, 'link-UAT.md'), 'file');
      const r = runGsdTools(['uat', 'render-checkpoint', '--file', `.planning/phases/${PHASE}/link-UAT.md`], repo);
      assert.equal(r.success, false);
      assert.match(r.error, /UAT file validation failed: Path escapes allowed directory/);
    });
  });

  describe('verification takes the context root, not a walk-up from the phase directory (B1-B3)', () => {
    function mkProject(root, withFile) {
      write(path.join(root, '.planning', 'PROJECT.md'), '# p\n');
      if (withFile) write(path.join(root, 'src', 'a.txt'), 'alpha\n');
    }

    /**
     * Project B holds src/a.txt; the phase directory is nested at B/sub, which has its own `.planning`
     * (and, when `aHasFile`, its own src/a.txt), so a walk-up from the phase directory lands on B/sub
     * ("A") while the context can name B. The report's digest is taken over B's files. A v4 digest is
     * only computable for a phase directory inside the root, hence the nesting.
     */
    function mkTwoProjects(t, { aHasFile }) {
      const base = mkTmp(t);
      const b = path.join(base, 'b');
      const a = path.join(b, 'sub');
      mkProject(b, true);
      mkProject(a, aHasFile);
      const phaseDir = path.join(a, '.planning', 'phases', PHASE);
      fs.mkdirSync(phaseDir, { recursive: true }); // the digest enumerates the phase's own artifacts
      const digest = verification.computeCoveredDigest(b, ['src/a.txt'], 4, { phaseDir });
      assert.equal(typeof digest, 'string', 'fixture digest must compute over project B');
      write(
        path.join(phaseDir, `${PHASE}-VERIFICATION.md`),
        `---\nstatus: passed\ncovered_files:\n  - src/a.txt\ncovered_digest: ${digest}\n---\n\n# Verification\n`,
      );
      return { a, b, phaseDir };
    }

    test('verificationReadsTheContextRootNotAWalkUpFromThePhaseDir', (t) => {
      const { b, phaseDir } = mkTwoProjects(t, { aHasFile: false });
      const ctx = resolveProjectContext(b, { explicit: b });
      const result = verification.readVerificationStatus(phaseDir, { ctx });
      assert.equal(result.status, 'passed');
    });

    test('verificationFailsClosedWhenTheContextRootDoesNotHoldTheCoveredFiles', (t) => {
      const { a, phaseDir } = mkTwoProjects(t, { aHasFile: false });
      const ctx = resolveProjectContext(a, { explicit: a });
      const result = verification.readVerificationStatus(phaseDir, { ctx });
      assert.equal(result.status, 'stale');
    });

    test('verificationRefusesToReadWithoutAContext', (t) => {
      const { phaseDir } = mkTwoProjects(t, { aHasFile: true });
      // ADR-4908 section 6: ctx is required; there is no phase-dir walk-up fallback to fall into.
      assert.throws(() => verification.readVerificationStatus(phaseDir), (err) => err instanceof TypeError);
    });

    test('fingerprintHonorsProjectDirFromAnyCwd', (t) => {
      const base = mkTmp(t);
      const p = path.join(base, 'p');
      const elsewhere = path.join(base, 'elsewhere');
      mkProject(p, true);
      fs.mkdirSync(elsewhere, { recursive: true });
      const phaseDir = path.join(p, '.planning', 'phases', PHASE);
      fs.mkdirSync(phaseDir, { recursive: true });
      // `elsewhere` is itself a project holding a DIFFERENT src/a.txt, so a digest taken over the
      // wrong root is distinguishable from one taken over `p`.
      mkProject(elsewhere, false);
      write(path.join(elsewhere, 'src', 'a.txt'), 'different content\n');
      const args = ['verification', 'fingerprint', phaseDir, 'src/a.txt'];
      const fromElsewhere = runGsdTools([...args, '--project-dir', p], elsewhere);
      const fromInside = runGsdTools(args, p);
      assert.equal(fromElsewhere.success, true, fromElsewhere.error);
      assert.equal(fromInside.success, true, fromInside.error);
      // The verb fingerprints under the CURRENT version; `undefined` takes the same default, so a
      // version bump does not turn this root assertion red.
      const expected = verification.computeCoveredDigest(p, ['src/a.txt'], undefined, { phaseDir });
      const wrongRoot = verification.computeCoveredDigest(elsewhere, ['src/a.txt'], undefined, { phaseDir });
      assert.notEqual(expected, wrongRoot);
      assert.equal(JSON.parse(fromElsewhere.output).covered_digest, expected);
      assert.equal(JSON.parse(fromInside.output).covered_digest, expected);
    });

    test('explicitSourceLivesOnTheContextAndNeverCarriesToTheNextResolution', (t) => {
      const base = mkTmp(t);
      const p = path.join(base, 'p');
      const q = path.join(base, 'q');
      mkProject(p, false);
      mkProject(q, false);
      const first = resolveProjectContext(q, { explicit: p });
      const second = resolveProjectContext(q);
      assert.equal(first.provenance.source, 'explicit');
      assert.equal(first.projectRoot, p);
      assert.equal(second.provenance.source, 'ancestor');
      assert.equal(second.projectRoot, q);
    });
  });

  describe('the retired root resolvers (B6, B10)', () => {
    test('retiredRootResolversAreNotExported', () => {
      const exported = Object.keys(projectRootModule).sort();
      assert.deepEqual(exported, ['consentProjectRoot']);
      assert.equal(projectRootModule.findProjectRoot, undefined);
      assert.equal(projectRootModule.setExplicitProjectRoot, undefined);
      assert.equal(projectRootModule.resolveProjectRoot, undefined);
    });

    test('consentProjectRootKeyIsStableAcrossSubdirectories', (t) => {
      const repo = path.join(mkTmp(t), 'repo');
      write(path.join(repo, '.planning', 'PROJECT.md'), '# p\n');
      const sub = path.join(repo, 'a', 'b');
      fs.mkdirSync(sub, { recursive: true });
      assert.equal(projectRootModule.consentProjectRoot(sub), fs.realpathSync.native(repo));
      assert.equal(projectRootModule.consentProjectRoot(repo), fs.realpathSync.native(repo));

      const linked = mkSymlinkedPlanning(t);
      assert.equal(projectRootModule.consentProjectRoot(linked.repo), fs.realpathSync.native(linked.repo));

      const bare = mkTmp(t);
      assert.equal(projectRootModule.consentProjectRoot(bare), bare);
    });
  });
}

// ─── #6821 (Phase 2b-1 of #6044): the git verbs of commands.cts take the ProjectContext ───
{
  /**
   * #6821 (Phase 2b-1 of #6044 / epic #4908, ADR-4908 §3): the committing and
   * git-running verbs take a ProjectContext and run git in a named context
   * field, never a hand-resolved string root. Failing-first (matrix T5-T7, T16).
   */

  const commands = require('../gsd-core/bin/lib/commands.cjs');

  const commitCount = (dir) => Number(git(['rev-list', '--count', 'HEAD'], dir));

  describe('#6821 the git verbs take a ProjectContext, not a string root', () => {
    const STRING_ROOT = path.join(os.tmpdir(), 'gsd-6821-not-a-context');

    // Every verb migrated in tranche 2b-1 receives a string where a ProjectContext is required.
    const verbs = [
      ['cmdCommit', () => commands.cmdCommit(STRING_ROOT, 'm', ['.planning/x.md'], false, false, false)],
      ['cmdCommitToSubrepo', () => commands.cmdCommitToSubrepo(STRING_ROOT, 'm', ['api/a.txt'], false)],
      ['cmdPrSubrepo', () => commands.cmdPrSubrepo(STRING_ROOT, 'api', 'b', 'm', false)],
      ['cmdStats', () => commands.cmdStats(STRING_ROOT, undefined, false)],
      ['cmdCheckCommit', () => commands.cmdCheckCommit(STRING_ROOT, false)],
      ['cmdCommitDocsGuardEnable', () => commands.cmdCommitDocsGuardEnable(STRING_ROOT, false)],
    ];

    for (const [name, call] of verbs) {
      test(`${name}RefusesAStringRootWithATypeError`, () => {
        assert.equal(typeof commands[name], 'function', `${name} must stay exported`);
        assert.throws(call, (err) => err instanceof TypeError && /ProjectContext/.test(err.message));
      });
    }
  });

  describe('#6821 verbs run git in the field ADR-4908 §3 names', () => {
    test('uatCompleteSessionFromALinkedWorktreeNeverCommitsIntoTheMainCheckout', (t) => {
      const tmp = mkTmp(t);
      const main = fs.realpathSync.native(mkRepo(path.join(tmp, 'main')));
      const wt = addWorktree(main, path.join(tmp, 'wt'), 'feat-a');
      // `.planning` exists ONLY in the main checkout, as in the executor-worktree layout of #4885.
      write(path.join(main, '.planning', 'config.json'), COMMIT_DOCS_ON);
      const rel = path.join('.planning', 'phases', '01-foo', '01-UAT.md');
      write(path.join(main, rel), [
        '---', 'status: testing', 'phase: 01-foo', 'started: 2026-01-01T00:00:00Z', 'updated: 2026-01-01T00:00:00Z', '---', '',
        '## Current Test', '', '### 2. Submit Button', 'expected: Submitting shows loading state', '',
        '## Tests', '', '### 1. Login Form', 'expected: Form displays', 'result: pass', '',
        '### 2. Submit Button', 'expected: Submitting shows loading state', 'result: pass', '',
      ].join('\n'));
      const sub = path.join(wt, 'src', 'deep');
      fs.mkdirSync(sub, { recursive: true });
      const before = commitCount(main);

      const res = run(['query', 'uat.complete-session', rel], sub, tmp);

      assert.equal(commitCount(main), before, `the main checkout must not receive the commit: ${JSON.stringify(res)}`);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      const o = outcome(res);
      assert.equal(o.committed, false);
      assert.equal(o.reason, 'outside_worktree');
    });

    test('uatCompleteSessionOutsideAGitRepositoryReportsTheRefusalAndExitsZero', (t) => {
      const dir = mkTmp(t);
      const rel = path.join('.planning', 'phases', '01-foo', '01-UAT.md');
      write(path.join(dir, '.planning', 'config.json'), COMMIT_DOCS_ON);
      write(path.join(dir, rel), [
        '---', 'status: testing', 'phase: 01-foo', 'started: 2026-01-01T00:00:00Z', 'updated: 2026-01-01T00:00:00Z', '---', '',
        '## Current Test', '', '### 2. Submit Button', 'expected: Submitting shows loading state', '',
        '## Tests', '', '### 1. Login Form', 'expected: Form displays', 'result: pass', '',
        '### 2. Submit Button', 'expected: Submitting shows loading state', 'result: pass', '',
      ].join('\n'));

      const res = run(['query', 'uat.complete-session', rel], dir, dir);

      // The UAT file is written, so the session completed: the commit refusal is data, not a failure.
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      const o = outcome(res);
      assert.equal(o.changed, true);
      assert.equal(o.committed, false);
      assert.equal(o.reason, 'not_git_repo');
    });

    test('uatCompleteSessionWithCommitDocsOffOutsideAGitRepositoryReportsTheSkipNotTheRefusal', (t) => {
      const dir = mkTmp(t);
      const rel = path.join('.planning', 'phases', '01-foo', '01-UAT.md');
      write(path.join(dir, '.planning', 'config.json'), JSON.stringify({ commit_docs: false }));
      write(path.join(dir, rel), [
        '---', 'status: testing', 'phase: 01-foo', 'started: 2026-01-01T00:00:00Z', 'updated: 2026-01-01T00:00:00Z', '---', '',
        '## Current Test', '', '### 2. Submit Button', 'expected: Submitting shows loading state', '',
        '## Tests', '', '### 1. Login Form', 'expected: Form displays', 'result: pass', '',
        '### 2. Submit Button', 'expected: Submitting shows loading state', 'result: pass', '',
      ].join('\n'));

      const res = run(['query', 'uat.complete-session', rel], dir, dir);

      assert.equal(res.exitCode, 0, JSON.stringify(res));
      const o = outcome(res);
      assert.equal(o.committed, false);
      assert.equal(o.reason, 'skipped_commit_docs_false', 'the commit_docs skip wins over the refusal, as in cmdCommit');
    });

    test('commitToSubrepoFromAWorkspaceSubdirectoryCommitsInTheNamedSubRepo', (t) => {
      const tmp = mkTmp(t);
      const workspace = path.join(tmp, 'workspace');
      write(path.join(workspace, '.planning', 'config.json'), JSON.stringify({ sub_repos: ['api'], commit_docs: true }));
      const api = mkRepo(path.join(workspace, 'api'));
      write(path.join(api, 'a.txt'), 'alpha\n');
      const docs = path.join(workspace, 'docs');
      fs.mkdirSync(docs, { recursive: true });
      const before = commitCount(api);

      const res = run(['commit-to-subrepo', 'add a', '--files', 'api/a.txt'], docs, tmp);

      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(commitCount(api), before + 1, 'the commit lands in <projectRoot>/api, found from a subdirectory of the workspace');
      assert.equal(git(['log', '-1', '--format=%s'], api), 'add a');
    });
  });

  describe('#6821 a project nested inside the worktree commits the same files git sees', () => {
    // repo/sub holds `.planning`, so projectRoot (repo/sub) differs from worktreeRoot (repo).
    function mkNested(t) {
      const tmp = mkTmp(t);
      const repo = fs.realpathSync.native(mkRepo(path.join(tmp, 'repo')));
      write(path.join(repo, 'sub', '.planning', 'config.json'), COMMIT_DOCS_ON);
      git(['add', '-A'], repo);
      git(['commit', '-q', '-m', 'planning'], repo);
      write(path.join(repo, 'sub', '.planning', 'STATE.md'), '# state\n');
      return { tmp, repo, sub: path.join(repo, 'sub') };
    }

    test('commitWithExplicitFilesFromANestedProjectStagesTheProjectRelativePath', (t) => {
      const { tmp, repo, sub } = mkNested(t);
      const before = commitCount(repo);
      const res = run(['commit', 'nested state', '--files', '.planning/STATE.md'], sub, tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(commitCount(repo), before + 1);
      assert.match(git(['show', '--name-only', '--format=', 'HEAD'], repo), /^sub\/\.planning\/STATE\.md$/m);
    });

    test('commitWithTheDefaultScopeFromANestedProjectStagesItsPlanningDirectory', (t) => {
      const { tmp, repo, sub } = mkNested(t);
      const before = commitCount(repo);
      const res = run(['commit', 'nested default scope'], sub, tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(commitCount(repo), before + 1, 'the default .planning/ scope resolves against the project root, not the worktree root');
      assert.match(git(['show', '--name-only', '--format=', 'HEAD'], repo), /^sub\/\.planning\/STATE\.md$/m);
    });

    const skip = process.platform === 'win32' ? 'creating symlinks needs privileges on win32' : false;
    test('commitThroughASymlinkedSpellingOfTheProjectRootStagesTheSameFiles', { skip }, (t) => {
      const tmp = mkTmp(t);
      const repo = fs.realpathSync.native(mkRepo(path.join(tmp, 'repo')));
      write(path.join(repo, 'sub', '.planning', 'config.json'), COMMIT_DOCS_ON);
      git(['add', '-A'], repo);
      git(['commit', '-q', '-m', 'planning'], repo);
      write(path.join(repo, 'sub', '.planning', 'STATE.md'), '# state\n');
      const link = path.join(tmp, 'link');
      fs.symlinkSync(repo, link, 'dir');
      const before = commitCount(repo);
      // --project-dir keeps the caller's spelling (through the link); worktreeRoot is canonical.
      const res = run(['commit', 'via link', '--files', '.planning/STATE.md', '--project-dir', path.join(link, 'sub')], tmp, tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.equal(commitCount(repo), before + 1);
      assert.match(git(['show', '--name-only', '--format=', 'HEAD'], repo), /^sub\/\.planning\/STATE\.md$/m);
    });
  });

  test('cmdCommitDocsGuardDisableRefusesAStringRootWithATypeError', () => {
    assert.throws(
      () => commands.cmdCommitDocsGuardDisable(path.join(os.tmpdir(), 'gsd-6821-not-a-context'), false),
      (err) => err instanceof TypeError && /ProjectContext/.test(err.message),
    );
  });
}

// ─── #6878 (Phase 2b-2 of #6044): the worktree and base-branch verbs take the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const worktreeSafety = require(path.join(libDir, 'worktree-safety.cjs'));
  const worktreeBaseRef = require(path.join(libDir, 'worktree-base-ref.cjs'));
  const gitBaseBranch = require(path.join(libDir, 'git-base-branch.cjs'));
  const { resolveProjectContext } = require(path.join(libDir, 'project-context.cjs'));

  const STRING_ROOT_VERBS = [
    ['cmdWorktreeCleanupWave', worktreeSafety, ['--manifest', 'm.json']],
    ['cmdWorktreeCreate', worktreeSafety, []],
    ['cmdWorktreeRecordAgent', worktreeSafety, []],
    ['cmdWorktreeReapOrphans', worktreeSafety, []],
    ['cmdWorktreeWorkerRecord', worktreeSafety, []],
    ['cmdWorktreeWorkerStatus', worktreeSafety, []],
    ['cmdWorktreeWorkerComplete', worktreeSafety, []],
    ['cmdWorktreeBaseCheck', worktreeBaseRef, []],
    ['cmdWorktreeSetBaseRef', worktreeBaseRef, []],
    ['cmdGitBaseBranch', gitBaseBranch, []],
  ];

  describe('#6878 the worktree and base-branch verbs take a ProjectContext, not a string root', () => {
    for (const [verb, mod, args] of STRING_ROOT_VERBS) {
      test(`${verb} rejects a string root with a TypeError naming the verb`, (t) => {
        const dir = mkRepo(mkTmp(t));
        assert.throws(
          () => mod[verb](dir, args),
          (err) => err instanceof TypeError && err.message.includes(verb),
        );
      });

      test(`${verb} gets past the context check when given a resolved ProjectContext`, (t) => {
        const dir = mkRepo(mkTmp(t));
        const ctx = resolveProjectContext(dir);
        // The verbs report usage errors by setting process.exitCode; with empty args that
        // would leak a non-zero exit into the test file's own process (run 'f9fc539d', exit 2).
        const prior = process.exitCode;
        try {
          mod[verb](ctx, args);
        } catch (err) {
          assert.ok(
            !(err instanceof TypeError && err.message.includes(verb)),
            `${verb} rejected a resolved ProjectContext: ${err.message}`,
          );
        } finally {
          process.exitCode = prior;
        }
      });
    }

    test('evaluateCodebaseDriftGate refuses a missing context with a TypeError instead of an unreadable verdict', () => {
      const { evaluateCodebaseDriftGate } = require(path.join(libDir, 'gate-codebase-drift.cjs'));
      assert.throws(
        () => evaluateCodebaseDriftGate({ ctx: undefined, args: [] }),
        (err) => err instanceof TypeError && err.message.includes('check verify-codebase-drift'),
      );
    });

    test('evaluateCodebaseDriftGate runs git in the context worktree root and reads .planning from the project root', (t) => {
      const { evaluateCodebaseDriftGate } = require(path.join(libDir, 'gate-codebase-drift.cjs'));
      const dir = mkRepo(mkTmp(t));
      const res = evaluateCodebaseDriftGate({ ctx: resolveProjectContext(dir), args: [] });
      assert.match(JSON.stringify(res), /no-structure-md/);
    });

    test('verify codebase-drift reaches the gate with the dispatch context instead of an unreadable exception', (t) => {
      const tmp = mkTmp(t);
      const dir = mkRepo(path.join(tmp, 'repo'));
      const res = run(['verify', 'codebase-drift', '--raw'], dir, tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.match(`${res.output}`, /no-structure-md/);
      assert.doesNotMatch(`${res.output}`, /exception/);
    });

    test('evaluateCodebaseDriftGate filters the planning artifacts when projectRoot and worktreeRoot spell the checkout differently', (t) => {
      // Windows: os.tmpdir() hands back the 8.3 short form while git resolves the long one (run 46187911185,
      // shards 4 and 5). A symlinked projectRoot is the same two-spelling split on every platform.
      const { evaluateCodebaseDriftGate } = require(path.join(libDir, 'gate-codebase-drift.cjs'));
      const { writeMappedCommit } = require(path.join(libDir, 'drift.cjs'));
      const tmp = mkTmp(t);
      const dir = mkRepo(path.join(tmp, 'repo'));
      const codebase = path.join(dir, '.planning', 'codebase');
      fs.mkdirSync(codebase, { recursive: true });
      write(path.join(dir, 'src', 'a.js'), 'one\n');
      git(['add', '-A'], dir);
      git(['commit', '-q', '-m', 'seed'], dir);
      // The map documents are committed AFTER the stamped base, so they are additions in base..HEAD: the
      // planning-artifact filter is the only thing keeping them from reading as new directories.
      write(path.join(codebase, 'STRUCTURE.md'), '# Codebase Structure\n\n- `src/`\n');
      for (const doc of ['ARCHITECTURE', 'CONCERNS', 'CONVENTIONS', 'INTEGRATIONS', 'STACK', 'TESTING']) {
        write(path.join(codebase, `${doc}.md`), `# ${doc}\n`);
      }
      writeMappedCommit(path.join(codebase, 'STRUCTURE.md'), head(dir), '2026-09-30');
      git(['add', '-A'], dir);
      git(['commit', '-q', '-m', 'map codebase'], dir);
      write(path.join(dir, 'src', 'a.js'), 'two\n');
      git(['add', '-A'], dir);
      git(['commit', '-q', '-m', 'map and edit'], dir);
      const link = path.join(tmp, 'link');
      fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
      const ctx = { ...resolveProjectContext(dir), projectRoot: link };
      const res = JSON.stringify(evaluateCodebaseDriftGate({ ctx, args: [] }));
      assert.match(res, /src\/a\.js/, 'the comparison must run, not skip');
      assert.doesNotMatch(res, /"path":"\.planning\//);
    });

    test('worktree create resolves --root and --path against the same base when projectRoot differs from worktreeRoot', (t) => {
      const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
      const tmp = mkTmp(t);
      const project = path.join(tmp, 'project');
      const checkout = mkRepo(path.join(tmp, 'checkout'));
      fs.mkdirSync(project, { recursive: true });
      const ctx = { ...stubProjectContext(checkout), projectRoot: project };
      const out = [];
      const prior = process.exitCode;
      let result;
      try {
        result = worktreeSafety.cmdWorktreeCreate(ctx, [
          '--manifest', 'manifest.json', '--agent-id', 'agent-a1', '--path', '.claude/worktrees/agent-a1',
          '--branch', 'worktree-agent-a1', '--base', '0'.repeat(40), '--root', '.claude/worktrees',
        ], {
          readFile: () => JSON.stringify({ orchestrator_root: '.claude/worktrees', worktrees: [] }),
          execGit: () => ({ exitCode: 1, stdout: '', stderr: 'stubbed' }),
          write: (s) => out.push(s),
          writeErr: () => {},
        });
      } finally {
        process.exitCode = prior;
      }
      assert.notEqual(result.reason, 'path_outside_root', out.join(''));
      assert.notEqual(result.reason, 'root_required', out.join(''));
    });

    test('git base-branch run from a subdirectory of a linked worktree resolves the repository base', (t) => {
      const tmp = mkTmp(t);
      const main = mkRepo(path.join(tmp, 'main'));
      const wt = addWorktree(main, path.join(tmp, 'wt'), 'feature/6878');
      fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
      const res = run(['git', 'base-branch', '--raw'], path.join(wt, 'sub'), tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.match(`${res.output}`, /\bmain\b/);
    });
  });
}

// ─── #6879 (Phase 2b-3 of #6044): the remaining git-running verbs take the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const verify = require(path.join(libDir, 'verify.cjs'));
  const init = require(path.join(libDir, 'init.cjs'));
  const milestone = require(path.join(libDir, 'milestone.cjs'));
  const graphify = require(path.join(libDir, 'graphify.cjs'));

  const STRING_ROOT_VERBS = [
    ['cmdVerifySummary', verify, ['SUMMARY.md']],
    ['cmdVerifyPlanStructure', verify, ['PLAN.md']],
    ['cmdVerifyCommits', verify, ['abc1234']],
    ['cmdStampCodebaseMap', verify, []],
    ['cmdValidateHealth', verify, [{}, false]],
    ['cmdInitNewProject', init, []],
    ['cmdInitIngestDocs', init, []],
    ['cmdInitOnboard', init, []],
    ['cmdPhasesClear', milestone, []],
    ['graphifyStatus', graphify, []],
  ];

  describe('#6879 the remaining git-running verbs take a ProjectContext, not a string root', () => {
    for (const [verb, mod, args] of STRING_ROOT_VERBS) {
      test(`${verb} rejects a string root with a TypeError naming the verb`, (t) => {
        const dir = mkRepo(mkTmp(t));
        assert.throws(
          () => mod[verb](dir, ...args),
          (err) => err instanceof TypeError && err.message.includes(verb),
        );
      });
    }

    test('stamp-codebase-map from a subdirectory of a linked worktree stamps the HEAD of the worktree it runs in', (t) => {
      const tmp = mkTmp(t);
      const main = mkRepo(path.join(tmp, 'main'), { gitignore: '.planning/\n' });
      write(path.join(main, '.planning', 'codebase', 'STRUCTURE.md'), '# Codebase Structure\n');
      const wt = addWorktree(main, path.join(tmp, 'wt'), 'feature/6879');
      write(path.join(wt, 'only-in-worktree.txt'), 'x\n');
      git(['add', '-A'], wt);
      git(['commit', '-q', '-m', 'worktree only'], wt);
      fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
      const res = run(['stamp-codebase-map', '--raw'], path.join(wt, 'sub'), tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.match(`${res.output}`, new RegExp(head(wt)));
      assert.doesNotMatch(`${res.output}`, new RegExp(head(main)));
    });

    test('verify plan-structure --replay reports the HEAD of the worktree it runs in', (t) => {
      const tmp = mkTmp(t);
      const main = mkRepo(path.join(tmp, 'main'), { gitignore: '.planning/\n' });
      write(path.join(main, '.planning', 'config.json'), '{}');
      const wt = addWorktree(main, path.join(tmp, 'wt'), 'feature/6879-replay');
      write(path.join(wt, 'only-in-worktree.txt'), 'x\n');
      git(['add', '-A'], wt);
      git(['commit', '-q', '-m', 'worktree only'], wt);
      const plan = path.join(tmp, 'PLAN.md');
      // A structurally valid plan, so the verb exits 0 and prints the replay report (head_sha) as JSON.
      write(plan, '---\nphase: 1\nplan: 1\ntype: execute\nwave: 1\ndepends_on: []\nfiles_modified: []\nautonomous: true\nmust_haves:\n  truths: []\n---\n');
      fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
      const res = run(['verify', 'plan-structure', plan, '--replay'], path.join(wt, 'sub'), tmp);
      assert.equal(res.exitCode, 0, JSON.stringify(res));
      assert.match(`${res.output}`, new RegExp(head(wt)));
      assert.doesNotMatch(`${res.output}`, new RegExp(head(main)));
    });

    test('verify-summary checks the files a summary claims against the worktree it runs in, not the root holding .planning', (t) => {
      const tmp = mkTmp(t);
      const main = mkRepo(path.join(tmp, 'main'), { gitignore: '.planning/\n' });
      write(path.join(main, '.planning', 'config.json'), '{}');
      const wt = addWorktree(main, path.join(tmp, 'wt'), 'feature/6879-summary');
      // A claim must contain a `/` to be probed at all (isProbableProjectFile), so the file sits in a directory.
      write(path.join(wt, 'pkg', 'only-in-worktree.txt'), 'x\n');
      git(['add', '-A'], wt);
      git(['commit', '-q', '-m', 'worktree only'], wt);
      const summary = path.join(tmp, 'SUMMARY.md');
      write(summary, '# Summary\n\nCreated `pkg/only-in-worktree.txt`.\n');
      fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
      const res = run(['verify-summary', summary], path.join(wt, 'sub'), tmp);
      const verdict = outcome(res);
      assert.ok(verdict, JSON.stringify(res));
      assert.equal(verdict.checks.files_created.checked, 1, `the claim must be probed: ${JSON.stringify(verdict)}`);
      assert.deepEqual(verdict.checks.files_created.missing, [], JSON.stringify(verdict));
    });

    test('verify-summary run from a subdirectory of a project that is not a git repository still resolves claims against the project root (#2844)', (t) => {
      const tmp = mkTmp(t);
      const proj = path.join(tmp, 'proj');
      write(path.join(proj, '.planning', 'config.json'), '{}');
      write(path.join(proj, 'src', 'a.ts'), 'x\n');
      const summary = path.join(proj, 'SUMMARY.md');
      write(summary, '# Summary\n\nCreated `src/a.ts`.\n');
      const res = run(['verify-summary', summary], path.join(proj, 'src'), tmp);
      const verdict = outcome(res);
      assert.ok(verdict, JSON.stringify(res));
      assert.equal(verdict.checks.files_created.checked, 1, `the claim must be probed: ${JSON.stringify(verdict)}`);
      assert.deepEqual(verdict.checks.files_created.missing, [], JSON.stringify(verdict));
    });

    test('graphify status measures staleness against the HEAD of the worktree it runs in', (t) => {
      const tmp = mkTmp(t);
      const main = mkRepo(path.join(tmp, 'main'), { gitignore: '.planning/\n' });
      write(path.join(main, '.planning', 'config.json'), JSON.stringify({ graphify: { enabled: true } }));
      write(path.join(main, '.planning', 'graphs', 'graph.json'), JSON.stringify({ nodes: [], edges: [], built_at_commit: head(main) }));
      const wt = addWorktree(main, path.join(tmp, 'wt'), 'feature/6879-graphify');
      write(path.join(wt, 'only-in-worktree.txt'), 'x\n');
      git(['add', '-A'], wt);
      git(['commit', '-q', '-m', 'worktree only'], wt);
      fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
      const res = run(['graphify', 'status'], path.join(wt, 'sub'), tmp);
      const status = outcome(res);
      assert.ok(status, JSON.stringify(res));
      assert.equal(status.commits_behind, 1, JSON.stringify(status));
    });
  });
}

// ─── #6896 (Phase 2c-1 of #6044): the state, phase and milestone write verbs take the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const state = require(path.join(libDir, 'state.cjs'));
  const phase = require(path.join(libDir, 'phase.cjs'));
  const milestone = require(path.join(libDir, 'milestone.cjs'));

  const STATE_VERBS = [
    'cmdStateLoad', 'cmdStateJson', 'cmdStateGet', 'cmdStateUpdate', 'cmdStatePatch', 'cmdStateAdvancePlan',
    'cmdStateRecordMetric', 'cmdStateUpdateProgress', 'cmdStateAddDecision', 'cmdStateAddBlocker',
    'cmdStateAddRoadmapEvolution', 'cmdStateResolveBlocker', 'cmdStateRecordSession', 'cmdStateSessionResume',
    'cmdStateSessions', 'cmdStateBeginPhase', 'cmdSignalWaiting', 'cmdSignalResume', 'cmdStatePlannedPhase',
    'cmdStateValidate', 'cmdStateSync', 'cmdStatePrune', 'cmdStateRebuild', 'cmdStateCompletePhase',
    'cmdStateMilestoneSwitch',
  ];
  const PHASE_VERBS = [
    'cmdPhaseMvpMode', 'cmdPhaseTddApplicable', 'cmdPhaseNextDecimal', 'cmdPhaseAdd', 'cmdPhaseAddBatch',
    'cmdPhaseInsert', 'cmdPhaseRemove', 'cmdPhaseComplete', 'cmdPhaseUatPassed', 'cmdPhaseListPlans',
  ];
  const MILESTONE_VERBS = [
    'cmdRequirementsMarkComplete', 'cmdRequirementsReadyIds', 'cmdRequirementsRevertPhase', 'cmdMilestoneComplete',
    'cmdQuickArchive',
  ];
  const STRING_ROOT_VERBS = [
    ...STATE_VERBS.map((v) => [v, state]),
    ...PHASE_VERBS.map((v) => [v, phase]),
    ...MILESTONE_VERBS.map((v) => [v, milestone]),
  ];

  describe('#6896 the state, phase and milestone write verbs take a ProjectContext, not a string root', () => {
    for (const [verb, mod] of STRING_ROOT_VERBS) {
      test(`${verb} rejects a string root with a TypeError naming the verb`, (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        assert.throws(
          () => mod[verb](dir),
          (err) => err instanceof TypeError && err.message.includes(verb),
        );
      });
    }
  });
}

// ─── #6897 (Phase 2c-2 of #6044): the workstream, config, quick-batch, audit and learnings write verbs take the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const config = require(path.join(libDir, 'config.cjs'));
  const workstream = require(path.join(libDir, 'workstream.cjs'));
  const audit = require(path.join(libDir, 'audit.cjs'));
  const quickBatch = require(path.join(libDir, 'quick-batch.cjs'));
  const learnings = require(path.join(libDir, 'learnings.cjs'));

  const CONFIG_VERBS = [
    'cmdConfigNewProject', 'cmdConfigEnsureSection', 'cmdConfigSet', 'cmdConfigGet', 'cmdConfigSetModelProfile',
    'cmdConfigPath', 'cmdMigrateConfig',
  ];
  const WORKSTREAM_VERBS = [
    'cmdWorkstreamCreate', 'cmdWorkstreamList', 'cmdWorkstreamStatus', 'cmdWorkstreamComplete', 'cmdWorkstreamSet',
    'cmdWorkstreamGet', 'cmdWorkstreamProgress',
  ];
  const STRING_ROOT_VERBS = [
    ...CONFIG_VERBS.map((v) => [v, config]),
    ...WORKSTREAM_VERBS.map((v) => [v, workstream]),
    ['auditOpenArtifacts', audit],
    ['cmdAuditAcknowledge', audit],
    ['createBatch', quickBatch],
    ['updateBatchItems', quickBatch],
    ['resumeBatch', quickBatch],
    ['completeQuickItem', quickBatch],
    ['cmdLearningsCopy', learnings],
  ];

  describe('#6897 the workstream, config, quick-batch, audit and learnings write verbs take a ProjectContext, not a string root', () => {
    for (const [verb, mod] of STRING_ROOT_VERBS) {
      test(`${verb} rejects a string root with a TypeError naming the verb`, (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        assert.throws(
          () => mod[verb](dir),
          (err) => err instanceof TypeError && err.message.includes(verb),
        );
      });
    }
  });
}

// ─── #6930 (Phase 2c-3a of #6898): the planning-workspace helpers accept a ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const pw = require(path.join(libDir, 'planning-workspace.cjs'));
  const { resolveProjectContext } = require(path.join(libDir, 'project-context.cjs'));
  const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
  const fc = require('./helpers/fast-check-setup.cjs');
  // Loaded inside each test: the module does not exist on the base commit, and a load failure at file scope would fail every row of this file.
  const rootInputLib = () => require(path.join(libDir, 'root-input.cjs'));

  const mkProject = (t) => {
    const dir = mkRepo(mkTmp(t), { planning: true });
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'ws1'), { recursive: true });
    return dir;
  };

  // [helper, extra arguments after the root]
  const READ_HELPERS = [
    ['planningDir', []],
    ['planningRoot', []],
    ['projectConfigPath', []],
    ['rootConfigPath', []],
    ['todosDir', []],
    ['debugDir', []],
    ['planningPaths', []],
    ['listAvailableWorkstreams', []],
    ['diagnoseUnresolvedActiveWorkstream', []],
  ];

  describe('#6930 the planning-workspace helpers accept a ProjectContext as well as a string root', () => {
    for (const [helper, extra] of READ_HELPERS) {
      test(`${helper} given a resolved context returns what it returns for the context's projectRoot`, (t) => {
        const dir = mkProject(t);
        const ctx = resolveProjectContext(dir);
        assert.deepEqual(pw[helper](ctx, ...extra), pw[helper](ctx.projectRoot, ...extra));
      });
    }

    // These two read a config the helper must reach through the context: on the base commit their error handling returns the
    // absent value for a context, so an equality row alone would pass vacuously.
    test('readScopedConfigValue given a context reads the value the project config sets', (t) => {
      const dir = mkProject(t);
      write(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { x: 'v' } }));
      const ctx = resolveProjectContext(dir);
      assert.deepEqual(pw.readScopedConfigValue(ctx, ['workflow', 'x'], null), { present: true, value: 'v' });
    });

    test('resolvePhaseIdConvention given a context reads the convention the project config sets', (t) => {
      const dir = mkProject(t);
      write(path.join(dir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
      const ctx = resolveProjectContext(dir);
      assert.equal(pw.resolvePhaseIdConvention(ctx), 'milestone-prefixed');
    });

    test('peekActiveWorkstream and getActiveWorkstream given a context read the pointer a string root recorded', (t) => {
      const dir = mkProject(t);
      // With a session key in the environment the pointer lands under the OS temp directory, which mkTmp does not clean.
      t.after(() => pw.createPlanningWorkspace(dir).activeWorkstream.clear());
      pw.setActiveWorkstream(dir, 'ws1');
      const ctx = resolveProjectContext(dir);
      assert.equal(pw.peekActiveWorkstream(ctx), 'ws1');
      assert.equal(pw.getActiveWorkstream(ctx), 'ws1');
    });

    test('worktreesOptedOut given a context sees a project that sets workflow.use_worktrees to false', (t) => {
      const dir = mkProject(t);
      write(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { use_worktrees: false } }));
      const ctx = resolveProjectContext(dir);
      assert.equal(pw.worktreesOptedOut(ctx), true);
    });

    test('createPlanningWorkspace given a context resolves its paths under the context projectRoot', (t) => {
      const dir = mkProject(t);
      const ctx = resolveProjectContext(dir);
      const workspace = pw.createPlanningWorkspace(ctx);
      assert.equal(workspace.paths.root(), path.join(dir, '.planning'));
      assert.deepEqual(workspace.paths.all(null), pw.planningPaths(dir, null));
    });

    test('withPlanningLock given a context takes the lock under the context projectRoot, not its worktreeRoot', (t) => {
      const tmp = mkTmp(t);
      const worktree = mkRepo(path.join(tmp, 'worktree'));
      const project = path.join(tmp, 'project');
      fs.mkdirSync(project, { recursive: true });
      const ctx = { ...stubProjectContext(worktree), projectRoot: project };
      assert.equal(pw.withPlanningLock(ctx, () => 42), 42);
      assert.ok(fs.existsSync(path.join(project, '.planning')), 'the lock directory is created under projectRoot');
      assert.ok(!fs.existsSync(path.join(worktree, '.planning')), 'nothing is created under worktreeRoot');
    });

    test('setActiveWorkstream given a context records the pointer for the same project a string root reads back', (t) => {
      const dir = mkProject(t);
      const ctx = resolveProjectContext(dir);
      t.after(() => pw.createPlanningWorkspace(dir).activeWorkstream.clear());
      pw.setActiveWorkstream(ctx, 'ws1');
      assert.equal(pw.peekActiveWorkstream(dir), 'ws1');
    });

    test('planningDir resolves .planning under projectRoot when worktreeRoot differs', (t) => {
      const tmp = mkTmp(t);
      const ctx = { ...stubProjectContext(path.join(tmp, 'worktree')), projectRoot: path.join(tmp, 'project') };
      assert.equal(pw.planningDir(ctx, null, null), path.join(tmp, 'project', '.planning'));
    });

    test('planningDir for a string root is unchanged', (t) => {
      const dir = mkProject(t);
      assert.equal(pw.planningDir(dir, null, null), path.join(dir, '.planning'));
      assert.deepEqual(pw.planningPaths(dir), pw.planningPaths(resolveProjectContext(dir)));
    });

    // The tolerant helpers keep their contract for an unusable root: absent, false and [] rather than a throw (regression pin from review).
    test('the tolerant readers still return absent, false and an empty list for an unusable root', () => {
      assert.deepEqual(pw.readScopedConfigValue(undefined, ['workflow', 'x'], null), { present: false, value: undefined });
      assert.equal(pw.worktreesOptedOut(undefined), false);
      assert.deepEqual(pw.listAvailableWorkstreams(undefined), []);
    });

    test('projectRootOf returns a string as is and a context projectRoot', () => {
      const { projectRootOf } = rootInputLib();
      assert.equal(projectRootOf('/some/root'), '/some/root');
      assert.equal(projectRootOf(stubProjectContext('/another/root')), '/another/root');
    });

    for (const [label, bad] of [['undefined', undefined], ['null', null], ['an empty object', {}], ['a number', 42], ['an object whose projectRoot is not a string', { projectRoot: 5 }]]) {
      test(`projectRootOf rejects ${label} with a TypeError`, () => {
        const { projectRootOf } = rootInputLib();
        assert.throws(() => projectRootOf(bad), TypeError);
      });
    }

    test('planningDir of a context equals planningDir of its projectRoot for generated nested roots (property)', () => {
      const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);
      fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), (segments) => {
        const root = path.join(os.tmpdir(), ...segments);
        const ctx = stubProjectContext(root);
        return pw.planningDir(ctx, null, null) === pw.planningDir(root, null, null)
          && pw.planningPaths(ctx, null).state === pw.planningPaths(root, null).state;
      }));
    });
  });
}

// ─── #6931 (Phase 2c-3b of #6898): the init family takes the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const init = require(path.join(libDir, 'init.cjs'));
  const onboard = require(path.join(libDir, 'onboard-projection.cjs'));
  const smartEntry = require(path.join(libDir, 'smart-entry.cjs'));

  const INIT_FUNCTIONS = [
    'cmdInitExecutePhase', 'cmdInitPlanPhase', 'cmdInitNewMilestone', 'cmdInitQuick', 'cmdInitQuickBatch',
    'cmdInitResume', 'cmdInitVerifyWork', 'cmdInitCodeReview', 'cmdInitReview', 'cmdInitDiscussPhaseAssumptions',
    'cmdInitPhaseOp', 'cmdInitTodos', 'cmdInitMilestoneOp', 'cmdInitMapCodebase', 'cmdInitManager',
    'cmdInitCompleteMilestone', 'cmdInitAutonomous', 'cmdInitDocsUpdate', 'cmdInitUpdate', 'cmdInitTransition',
    'cmdInitDebug', 'cmdInitProgress', 'cmdInitNewWorkspace', 'cmdInitListWorkspaces', 'cmdInitRemoveWorkspace',
    'cmdAgentSkills', 'buildSkillManifest', 'cmdSkillManifest', 'detectChildRepos',
  ];
  const ONBOARD_FUNCTIONS = ['hasPackageFileInternal', 'listPlanningDocCandidates', 'listCodebaseMapFiles', 'buildOnboardProjection'];
  const SMART_ENTRY_FUNCTIONS = ['detectSignals', 'classifyProject', 'runSmartEntry'];
  const STRING_ROOT_FUNCTIONS = [
    ...INIT_FUNCTIONS.map((v) => [v, init]),
    ...ONBOARD_FUNCTIONS.map((v) => [v, onboard]),
    ...SMART_ENTRY_FUNCTIONS.map((v) => [v, smartEntry]),
  ];

  describe('#6931 the init family takes a ProjectContext, not a string root', () => {
    for (const [fn, mod] of STRING_ROOT_FUNCTIONS) {
      test(`${fn} rejects a string root with a TypeError naming the function`, (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        assert.throws(
          () => mod[fn](dir),
          (err) => err instanceof TypeError && err.message.includes(fn),
        );
      });
    }
  });
}

// ─── #6932 (Phase 2c-3c of #6898): the roadmap family takes the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const roadmap = require(path.join(libDir, 'roadmap.cjs'));
  const roadmapParser = require(path.join(libDir, 'roadmap-parser.cjs'));
  const roadmapUpgrade = require(path.join(libDir, 'roadmap-upgrade.cjs'));
  const phaseLocator = require(path.join(libDir, 'phase-locator.cjs'));
  const { SCOPE } = require(path.join(libDir, 'planning-scope.cjs'));

  const ROADMAP_FUNCTIONS = [
    'getRoadmapPhaseWithFallback', 'cmdRoadmapGetPhase', 'cmdRoadmapAnalyze', 'cmdRoadmapMilestoneScope',
    'checkPlanRowsAgainstDisk', 'cmdRoadmapUpdatePlanProgress', 'cmdRoadmapAnnotateDependencies',
  ];
  const PARSER_FUNCTIONS = ['describeUnscopedMilestone', 'getRoadmapPhaseInternal', 'getMilestoneInfo', 'getMilestonePhaseFilter'];
  const UPGRADE_FUNCTIONS = ['computeMigrationPlan', 'applyMigration'];
  const LOCATOR_FUNCTIONS = [
    'resolvePhaseDirectoryLookup', 'phaseDirectoryOptions', 'customPhaseNamingUsage', 'createPhaseDirectories',
    'findPhaseInternal', 'getArchivedPhaseDirs', 'getAllArchivedPhaseDirs',
  ];
  const ROADMAP_FAMILY = [
    ...ROADMAP_FUNCTIONS.map((v) => [v, roadmap]),
    ...PARSER_FUNCTIONS.map((v) => [v, roadmapParser]),
    ...UPGRADE_FUNCTIONS.map((v) => [v, roadmapUpgrade]),
    ...LOCATOR_FUNCTIONS.map((v) => [v, phaseLocator]),
  ];

  describe('#6932 the roadmap family takes a ProjectContext, not a string root', () => {
    for (const [fn, mod] of ROADMAP_FAMILY) {
      test(`${fn} rejects a string root with a TypeError naming the function`, (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        assert.throws(
          () => mod[fn](dir),
          (err) => err instanceof TypeError && err.message.includes(fn),
        );
      });
    }

    for (const absent of [undefined, null]) {
      test(`getMilestoneInfo with ${String(absent)} stays the documented unreadable answer and does not throw`, () => {
        const result = roadmapParser.getMilestoneInfo(absent);
        assert.deepEqual(result, { value: null, scope: SCOPE.UNREADABLE });
      });
    }

    test('getMilestoneInfo accepts a resolved context (positive control)', (t) => {
      const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
      const dir = mkRepo(mkTmp(t), { planning: true });
      const result = roadmapParser.getMilestoneInfo(stubProjectContext(dir));
      assert.equal(typeof result.scope, 'string');
    });

    describe('contextForRoot keeps the root it is given', () => {
      const { contextForRoot, resolveProjectContext } = require(path.join(libDir, 'project-context.cjs'));

      test('a subdirectory of a planned project is its own root, with no walk up to the ancestor', (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        const sub = path.join(dir, 'packages', 'app');
        fs.mkdirSync(sub, { recursive: true });
        assert.equal(contextForRoot(sub).projectRoot, sub);
        assert.equal(resolveProjectContext(sub).projectRoot, dir, 'control: the resolver walks up to the planned ancestor');
      });

      test('a relative root is resolved against the working directory', (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        const rel = path.relative(process.cwd(), dir);
        assert.equal(contextForRoot(rel).projectRoot, dir);
      });

      test('an empty string names the working directory, not an ancestor walk', () => {
        assert.equal(contextForRoot('').projectRoot, process.cwd());
      });

      for (const bad of [undefined, null, 7, {}]) {
        test(`rejects ${bad === null ? 'null' : typeof bad} with a TypeError`, () => {
          assert.throws(() => contextForRoot(bad), (err) => err instanceof TypeError && err.message.includes('contextForRoot'));
        });
      }
    });

    test('listMilestonePhaseDirs rejects a string ctx option with a TypeError naming the function', (t) => {
      const dir = mkRepo(mkTmp(t), { planning: true });
      assert.throws(
        () => phaseLocator.listMilestonePhaseDirs(path.join(dir, '.planning', 'phases'), { ctx: dir }),
        (err) => err instanceof TypeError && err.message.includes('listMilestonePhaseDirs'),
      );
    });

    test('listMilestonePhaseDirs with a resolved context scopes the read (positive control)', (t) => {
      const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
      const dir = mkRepo(mkTmp(t), { planning: true });
      const result = phaseLocator.listMilestonePhaseDirs(path.join(dir, '.planning', 'phases'), { ctx: stubProjectContext(dir) });
      assert.deepEqual(result.value, []);
    });
  });
}

// ─── #6934 (Phase 2c-3e of #6898): the config family takes the ProjectContext ───

{
  const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
  const config = require(path.join(libDir, 'config.cjs'));
  const configLoader = require(path.join(libDir, 'config-loader.cjs'));
  const configuration = require(path.join(libDir, 'configuration.cjs'));
  const modelResolver = require(path.join(libDir, 'model-resolver.cjs'));

  const CONFIG_FAMILY = [
    ...['setConfigValue', 'setConfigValues'].map((v) => [v, config]),
    ...['isGitIgnored', 'readConfigFilesQuiet', 'claudeSettingsLayers', 'loadConfigResolved', 'loadConfig'].map((v) => [v, configLoader]),
    ['migrateOnDisk', configuration],
    ...[
      'resolveTierInternal', 'resolveModelInternal', 'resolveGranularityInternal', 'resolveModelForTier',
      'resolveProviderEscalation', 'resolveEffortInternal', 'resolveFastModeInternal', 'resolveEffortForTier',
    ].map((v) => [v, modelResolver]),
  ];

  describe('#6934 the config family takes a ProjectContext, not a string root', () => {
    for (const [fn, mod] of CONFIG_FAMILY) {
      test(`${fn} rejects a string root with a TypeError naming the function`, (t) => {
        const dir = mkRepo(mkTmp(t), { planning: true });
        assert.throws(
          () => mod[fn](dir),
          (err) => err instanceof TypeError && err.message.includes(fn),
        );
      });

      test(`${fn} rejects an absent context with a TypeError naming the function`, () => {
        assert.throws(
          () => mod[fn](undefined),
          (err) => err instanceof TypeError && err.message.includes(fn),
        );
      });
    }

    test('loadConfig with a resolved context returns the project config (positive control)', (t) => {
      const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
      const dir = mkRepo(mkTmp(t), { planning: true });
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ model_profile: 'quality' }));
      assert.equal(configLoader.loadConfig(stubProjectContext(dir)).model_profile, 'quality');
    });

    test('loadConfig with a resolved context on a project without a config returns the defaults', (t) => {
      const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
      const dir = mkRepo(mkTmp(t), { planning: true });
      const cfg = configLoader.loadConfig(stubProjectContext(dir));
      assert.equal(typeof cfg.model_profile, 'string');
    });

    // configuration.cts may not require project-context.cjs (#3571 install layout), so migrateOnDisk inlines the
    // guard. Two surfaces share one contract: they must accept and reject exactly the same inputs.
    describe('migrateOnDisk\'s inlined guard agrees with requireProjectContext', () => {
      const { requireProjectContext } = require(path.join(libDir, 'project-context.cjs'));
      const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
      const good = stubProjectContext('/tmp/gsd-6934-parity');
      const INPUTS = [
        ['undefined', undefined],
        ['null', null],
        ['a string', '/tmp/gsd-6934-parity'],
        ['a number', 7],
        ['an empty object', {}],
        ['only projectRoot', { projectRoot: '/tmp/x' }],
        ['no worktreeRoot', { projectRoot: '/tmp/x', provenance: {} }],
        ['no projectRoot', { worktreeRoot: '/tmp/x', provenance: {} }],
        ['null provenance', { projectRoot: '/tmp/x', worktreeRoot: '/tmp/x', provenance: null }],
        ['absent provenance', { projectRoot: '/tmp/x', worktreeRoot: '/tmp/x' }],
        ['string provenance', { projectRoot: '/tmp/x', worktreeRoot: '/tmp/x', provenance: 'x' }],
        ['numeric roots', { projectRoot: 1, worktreeRoot: 2, provenance: {} }],
        ['a resolved context', good],
      ];
      const rejects = (fn) => {
        try { fn(); return false; } catch (err) { return err instanceof TypeError && err.message.includes('a ProjectContext is required'); }
      };
      for (const [label, input] of INPUTS) {
        test(`both agree for ${label}`, () => {
          const owner = rejects(() => requireProjectContext(input, 'migrateOnDisk'));
          const inlined = rejects(() => configuration.migrateOnDisk(input, '/nonexistent/gsd-6934-parity/config.json'));
          assert.equal(inlined, owner);
        });
      }
    });
  });
}
