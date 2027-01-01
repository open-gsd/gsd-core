'use strict';

/**
 * Platform-sensitive tests split out of tests/commands.test.cjs (#5074).
 *
 * scripts/gen-platform-conformance-tier.cjs selects whole files for the real-OS
 * (Windows/macOS) conformance tier. The tests below carry the platform signal, so
 * they live here; tests/commands.test.cjs stays signal-free and runs on Linux only.
 * Linux lanes run both files. Add a new platform-sensitive test HERE, not in the
 * base file — the generator fails if a split base regains a platform signal.
 *
 * Moved tests and why each needs a real OS:
 * - "[#4652] a symlink inside pending/ whose target is a real file outside the todos root is rejected — the outside target is untouched" — creates a real symlink via fs.symlinkSync (symlink-keyword)
 * - "F2 (#3588): a staged .planning/ file with a quote character in its name is detected and blocked" — skips on win32 because `"` is an illegal NTFS filename character (win32-darwin-literal, process-platform)
 * - "C7 (#3588, flipped): a staged .planning/ file whose name contains a backslash character is detected and blocked" — skips on win32 because `\` is an illegal Windows filename character (win32-darwin-literal, process-platform)
 * - "#3901: the suite isolates children from the host git config (global core.hooksPath)" — spawns a raw `git config` child to probe host isolation (raw-child-process)
 * - "A3: hook file is executable after enable" — asserts the POSIX executable bit on the installed hook file (process-platform, chmod-mode-bit)
 * - "A4: hook exits zero when the guard allows" — runs the installed pre-commit hook through a real bash interpreter (shell-interpreter-spawn)
 * - "A5: hook exits non-zero and names the staged files when the guard blocks" — same real-interpreter hook execution, opposite branch (shell-interpreter-spawn)
 * - "B1: enable writes an executable hook and reports success" — asserts the hook's mode bits after enable (process-platform, chmod-mode-bit)
 * - "B2: enable refuses to clobber an existing foreign pre-commit hook" — sets mode bits (chmodSync) to simulate a foreign hook (chmod-mode-bit)
 * - "B5: disable refuses to remove a foreign hook" — same chmod-based foreign-hook fixture (chmod-mode-bit)
 * - "pr-subrepo push failure: branch+commit survive when push is rejected (no data loss)" — chmods a hook script executable to simulate a rejecting remote (chmod-mode-bit)
 * - "dirty-scan rejects traversal, newline, and symlink entries before invoking git (security)" — creates a real symlink escape fixture via fs.symlinkSync (symlink-keyword)
 * - "PATH-NORMALIZATION: resolved under project root via realpath → no false positive" — exercises realpath-style symlink path normalization (symlink-keyword)
 * - "home-default effort config gap: applies home-level effort when project config has no effort section" — overrides HOME/USERPROFILE to test home-directory config resolution (windows-env-var)
 * - "B12 (negative proof): symlinked .toml — skipped, target byte-identical after" — creates a real symlink via fs.symlinkSync (symlink-keyword)
 * - "a mode-only change to an assume-unchanged path is still committed" — chmods a tracked file to pin the executable-bit-only diff case (chmod-mode-bit)
 * - "AC1: empty diff + rejecting pre-commit hook reports nothing_to_commit, not the hook rejection" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "AC2: empty diff + passing hook still reports nothing_to_commit" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "AC3: every named path missing from disk still reports nothing_to_commit" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "AC3: all named paths missing does not consult unrelated staged work" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "AC4: a real diff rejected by the hook still reports commit_failed with the hook message" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "AC5: --amend remains exempt from the empty-diff guard" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "a cherry-pick in progress keeps its pre-existing outcome" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "a revert in progress still reports nothing_to_commit, not the hook rejection" — runs a real executable pre-commit hook installed with a POSIX mode bit (chmod-mode-bit)
 * - "#5682: symlinked keyed dir refused" — creates a real directory symlink at the keyed dispatch-isolation path; creation needs privilege on Windows (symlink-keyword)
 */

const { test, describe, after, beforeEach, afterEach } = require('node:test');

// #5017: pinned GSD_HOME (next to HOME) is put back after each test so it never leaks into the next one.
const __ORIG_GSD_HOME = process.env.GSD_HOME;
require('node:test').afterEach(() => {
  if (__ORIG_GSD_HOME === undefined) delete process.env.GSD_HOME;
  else process.env.GSD_HOME = __ORIG_GSD_HOME;
});
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  runGsdTools,
  createTempProject,
  createTempDir,
  cleanup,
  captureFdSync,
  TEST_ENV_BASE,
} = require('./helpers.cjs');
const { runNode, runHook } = require('./helpers/process-seam.cjs');
const { runWithTimedOutCommit } = require('./helpers/commit-timeout-probe.cjs');
const { gitOrThrow, throwIfFailed } = require('./helpers/git-fixture.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

// ─────────────────────────────────────────────────────────────────────────────
// todo complete — containment boundary (#4327)
// ─────────────────────────────────────────────────────────────────────────────

describe('todo complete — containment boundary (#4327)', () => {
  let tmpDir;
  let pendingDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    pendingDir = path.join(tmpDir, '.planning', 'todos', 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('[#4652] a symlink inside pending/ whose target is a real file outside the todos root is rejected — the outside target is untouched', (t) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-todo-outside-'));
    const linkPath = path.join(pendingDir, 'linked.md');
    try {
      const outsideFile = path.join(outsideDir, 'real-target.md');
      const sentinel = '---\nstatus: pending\n---\nSENTINEL-SYMLINK\n';
      fs.writeFileSync(outsideFile, sentinel);
      try {
        fs.symlinkSync(outsideFile, linkPath, 'file');
      } catch (e) {
        if (e.code === 'EPERM') {
          t.skip('symlink creation is not permitted on this platform (EPERM)');
          return;
        }
        throw e;
      }

      const result = runGsdTools(['todo', 'complete', 'linked.md'], tmpDir);

      assert.strictEqual(result.success, false, 'a symlink pointing outside the todos root must be rejected');
      assert.ok(fs.existsSync(outsideFile), 'the outside symlink target must still exist');
      assert.strictEqual(
        fs.readFileSync(outsideFile, 'utf-8'),
        sentinel,
        'the outside symlink target content must be byte-for-byte untouched',
      );
    } finally {
      cleanup(outsideDir);
      try { fs.unlinkSync(linkPath); } catch { /* not created, or already gone */ }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// check-commit command
// ─────────────────────────────────────────────────────────────────────────────

describe('check-commit command', () => {
  const { createTempGitProject } = require('./helpers.cjs');
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempGitProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('F2 (#3588): a staged .planning/ file with a quote character in its name is detected and blocked', (t) => {
    // `"` is a reserved NTFS character — a file named `with"quote.md` cannot
    // exist on Windows at all, so the fixture itself is unrepresentable
    // there. This is not a gap in the guard's Windows behavior; it is an
    // input that Windows filesystems reject outright. Do not re-enable this
    // on win32 — see #3588.
    if (process.platform === 'win32') {
      t.skip('a `"` filename is illegal on Windows filesystems (#3588); fixture cannot be created');
      return;
    }
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ commit_docs: false })
    );
    const quotedName = '.planning/with"quote.md';
    fs.writeFileSync(path.join(tmpDir, quotedName), '# State');
    gitOrThrow(['add', quotedName], { cwd: tmpDir });

    const result = runGsdTools('check-commit', tmpDir);
    assert.ok(!result.success, 'a staged .planning/ file with a quote character in its name must be detected and block the commit');
    assert.ok(result.error.includes('quote.md'), result.error);
  });

  // #3588 C7 (flipped): the earlier pass's C7 test pinned a synthetic
  // top-level filename (`.planning\STATE.md`, backslash as a literal
  // character in a single path component, not a real nested directory — git
  // never uses backslash as a tree separator, on any platform) as evidence
  // that `f.startsWith('.planning\\')` was unreachable, and left the assertion
  // at "currently allowed" pending a fix. That branch is now removed as dead
  // code (git's plumbing output is always `/`-normalized, so a real Windows
  // `.planning\<file>` path never reaches this filter as a `.planning\`
  // prefix). This replaces it with the REAL analog of the same class of bug:
  // a genuine `.planning/` file whose name merely CONTAINS a literal
  // backslash character. Without `-z` that name is also C-style-quoted
  // (`".planning/back\\slash.md"`) and missed; with `-z` it is read as raw,
  // unquoted bytes and correctly detected via the plain `.planning/` prefix
  // check alone — no backslash-specific branch needed.
  test('C7 (#3588, flipped): a staged .planning/ file whose name contains a backslash character is detected and blocked', (t) => {
    // `\` is the Windows path separator, not a legal character inside a
    // single filename component — a file literally named `back\slash.md`
    // cannot be created on Windows filesystems, so the fixture itself is
    // unrepresentable there. This is not a gap in the guard's Windows
    // behavior; it is an input Windows rejects outright. Do not re-enable
    // this on win32 — see #3588.
    if (process.platform === 'win32') {
      t.skip('a `\\` filename is illegal on Windows filesystems (#3588); fixture cannot be created');
      return;
    }
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ commit_docs: false })
    );
    const backslashInName = '.planning/back\\slash.md';
    fs.writeFileSync(path.join(tmpDir, backslashInName), '# State');
    gitOrThrow(['add', backslashInName], { cwd: tmpDir });

    const result = runGsdTools('check-commit', tmpDir);
    assert.ok(
      !result.success,
      'a staged .planning/ file whose name contains a backslash character must be detected and block the commit',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// commit-docs-guard: opt-in pre-commit hook (#3588)
// ─────────────────────────────────────────────────────────────────────────────

// #3901: a developer's GLOBAL core.hooksPath (~/.gitconfig) applies to every
// fresh repo — the guard correctly refuses to install a hook git would never
// run, which used to fail the guard suites' beforeEach on machines that
// centralize commit hooks. Pin GIT_CONFIG_GLOBAL to an empty file (runGsdTools
// and the git helpers propagate process.env to every child), making the
// fixtures independent of the host's git configuration. Ref-counted because
// this sibling file's two guard describes below both call it; each returned
// restorer is idempotent, so an extra call cannot release someone else's hold.
// This is a SEPARATE, file-scoped ref count from tests/commands.test.cjs's own
// copy — the two files never share module state.
let _gitConfigIsolation = null;

function isolateGlobalGitConfig() {
  if (_gitConfigIsolation) {
    _gitConfigIsolation.refs += 1;
  } else {
    const dir = createTempDir('gsd-3901-gitconfig-');
    const file = path.join(dir, 'global.gitconfig');
    fs.writeFileSync(file, '');
    const cleanupOnExit = () => cleanup(dir);
    _gitConfigIsolation = {
      dir,
      file,
      prev: process.env.GIT_CONFIG_GLOBAL,
      refs: 1,
      cleanupOnExit,
    };
    process.once('exit', cleanupOnExit);
    process.env.GIT_CONFIG_GLOBAL = file;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (!_gitConfigIsolation) return;
    _gitConfigIsolation.refs -= 1;
    if (_gitConfigIsolation.refs > 0) return;
    const { prev, dir, cleanupOnExit } = _gitConfigIsolation;
    _gitConfigIsolation = null;
    if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prev;
    cleanup(dir);
    process.removeListener('exit', cleanupOnExit);
  };
}

describe('commit-docs-guard hook script (#3588 A1-A5)', () => {
  const { createTempGitProject } = require('./helpers.cjs');
  let tmpDir;
  let hookPath;

  // #3901: see isolateGlobalGitConfig — shared by this sibling's two guard suites.
  const restoreGitConfig = isolateGlobalGitConfig();
  after(restoreGitConfig);

  beforeEach(() => {
    tmpDir = createTempGitProject();
    const enableResult = runGsdTools('commit-docs-guard enable --raw', tmpDir);
    assert.ok(enableResult.success, `enable failed: ${enableResult.error}`);
    hookPath = path.join(tmpDir, '.git', 'hooks', 'pre-commit');
  });

  test('#3901: the suite isolates children from the host git config (global core.hooksPath)', () => {
    // The developer-machine scenario this suite must survive: a hostile
    // ~/.gitconfig with core.hooksPath set. The before() hook pins
    // GIT_CONFIG_GLOBAL to an empty file; this pins the seam is actually
    // armed and reaching children — a child git sees NO hooksPath from the
    // host, so the guard never refuses and the 18 tests never fail. (A child
    // given an explicitly hostile GIT_CONFIG_GLOBAL still refuses — that is
    // the guard being correct, and it is covered where the refusal is
    // asserted.)
    assert.ok(
      process.env.GIT_CONFIG_GLOBAL && fs.existsSync(process.env.GIT_CONFIG_GLOBAL),
      'the isolation file is armed for this suite',
    );
    assert.equal(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf-8'), '',
      'the isolation file is empty — children inherit no host config');
    const { spawnSync } = require('node:child_process');
    const probe = spawnSync('git', ['config', '--get', 'core.hooksPath'], {
      cwd: tmpDir,
      encoding: 'utf-8',
      timeout: GIT_TIMEOUT_MS,
    });
    assert.notEqual(probe.status, 0, `a child git must not see a host core.hooksPath; got: ${probe.stdout}`);
    assert.ok(fs.existsSync(hookPath), 'the beforeEach enable installed the hook at the repo-local default path');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('A3: hook file is executable after enable', () => {
    if (process.platform === 'win32') return; // exec bit is not the Windows-relevant assertion
    const mode = fs.statSync(hookPath).mode;
    assert.ok((mode & 0o111) !== 0, 'pre-commit hook must carry the executable bit');
  });

  test('A4: hook exits zero when the guard allows', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ commit_docs: true }));
    const result = runHook(hookPath, [], {
      interpreter: 'bash',
      cwd: tmpDir,
      env: { ...process.env, ...TEST_ENV_BASE },
    });
    assert.strictEqual(result.exitCode, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
  });

  test('A5: hook exits non-zero and names the staged files when the guard blocks', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ commit_docs: false }));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State');
    gitOrThrow(['add', '.planning/STATE.md'], { cwd: tmpDir });
    const result = runHook(hookPath, [], {
      interpreter: 'bash',
      cwd: tmpDir,
      env: { ...process.env, ...TEST_ENV_BASE },
    });
    assert.notStrictEqual(result.exitCode, 0, 'hook must exit non-zero when the guard blocks');
    assert.ok(result.stderr.includes('.planning/STATE.md'), result.stderr);
  });
});

describe('commit-docs-guard enable/disable (#3588 B1-B15)', () => {
  const { createTempGitProject } = require('./helpers.cjs');
  let tmpDir;

  // #3901: this suite also runs `enable` against fresh repos — the same
  // hostile-global exposure as the A suite (review finding).
  const restoreGitConfigB = isolateGlobalGitConfig();
  after(restoreGitConfigB);

  afterEach(() => {
    if (tmpDir) cleanup(tmpDir);
    tmpDir = undefined;
  });

  test('B1: enable writes an executable hook and reports success', () => {
    tmpDir = createTempGitProject();
    const result = runGsdTools('commit-docs-guard enable --raw', tmpDir);
    assert.ok(result.success, result.error);
    const hookPath = path.join(tmpDir, '.git', 'hooks', 'pre-commit');
    assert.ok(fs.existsSync(hookPath));
    if (process.platform !== 'win32') {
      assert.ok((fs.statSync(hookPath).mode & 0o111) !== 0);
    }
  });

  test('B2: enable refuses to clobber an existing foreign pre-commit hook', () => {
    tmpDir = createTempGitProject();
    const hookPath = path.join(tmpDir, '.git', 'hooks', 'pre-commit');
    const foreignContent = '#!/bin/sh\necho foreign\n';
    fs.writeFileSync(hookPath, foreignContent);
    fs.chmodSync(hookPath, 0o755);
    const result = runGsdTools('commit-docs-guard enable --raw', tmpDir);
    assert.ok(!result.success, 'enable must refuse to overwrite a foreign hook');
    // #6821: the verb runs git in ctx.worktreeRoot, which is the canonical checkout path, so the
    // refusal names the hook under that spelling (Windows 8.3 RUNNER~1 vs runneradmin, macOS /var vs /private/var).
    const canonicalHookPath = path.join(fs.realpathSync.native(tmpDir), '.git', 'hooks', 'pre-commit');
    assert.ok(result.error.includes(canonicalHookPath), result.error);
    assert.strictEqual(fs.readFileSync(hookPath, 'utf8'), foreignContent, 'foreign hook must be byte-unchanged');
  });

  test('B5: disable refuses to remove a foreign hook', () => {
    tmpDir = createTempGitProject();
    const hookPath = path.join(tmpDir, '.git', 'hooks', 'pre-commit');
    const foreignContent = '#!/bin/sh\necho foreign\n';
    fs.writeFileSync(hookPath, foreignContent);
    fs.chmodSync(hookPath, 0o755);
    const result = runGsdTools('commit-docs-guard disable --raw', tmpDir);
    assert.ok(!result.success, 'disable must refuse to remove a foreign hook');
    assert.strictEqual(fs.readFileSync(hookPath, 'utf8'), foreignContent, 'foreign hook must be byte-unchanged');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// pr-subrepo — regressions (#666) + workflow source invariants
// ─────────────────────────────────────────────────────────────────────────────

describe('pr-subrepo', () => {
  function initPrSubrepo(dir) {
    fs.mkdirSync(dir, { recursive: true });
    gitOrThrow(['init'], { cwd: dir });
    gitOrThrow(['config', 'user.email', 'test@example.com'], { cwd: dir });
    gitOrThrow(['config', 'user.name', 'Test'], { cwd: dir });
    fs.writeFileSync(path.join(dir, '.gitkeep'), '');
    fs.writeFileSync(path.join(dir, 'feature.js'), '// initial\n');
    fs.writeFileSync(path.join(dir, 'a.js'), '// initial\n');
    fs.writeFileSync(path.join(dir, 'b.js'), '// initial\n');
    gitOrThrow(['add', '.gitkeep', 'feature.js', 'a.js', 'b.js'], { cwd: dir });
    gitOrThrow(['commit', '-m', 'chore: initial commit'], { cwd: dir });
  }

  function wirePrSubrepoRemote(repoDir, bareDir) {
    fs.mkdirSync(bareDir, { recursive: true });
    gitOrThrow(['init', '--bare'], { cwd: bareDir });
    gitOrThrow(['remote', 'add', 'origin', bareDir], { cwd: repoDir });
    const branch = gitOrThrow(['branch', '--show-current'], { cwd: repoDir }).trim();
    gitOrThrow(['push', 'origin', branch], { cwd: repoDir });
  }

  function writePrSubrepoConfig(dir, obj) {
    const planningDir = path.join(dir, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });
    fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify(obj, null, 2));
  }

  describe('regressions (#666 — cmdPrSubrepo seam)', () => {
    let rootDir;
    let subDir;
    let bareDir;

    beforeEach(() => {
      rootDir = createTempDir('gsd-666-root-');
      subDir  = path.join(rootDir, 'backend');
      bareDir = path.join(rootDir, '_bare-backend.git');
      writePrSubrepoConfig(rootDir, { planning: { sub_repos: ['backend'] } });
      initPrSubrepo(subDir);
      wirePrSubrepoRemote(subDir, bareDir);
    });

    afterEach(() => {
      cleanup(rootDir);
    });

    test('pr-subrepo push failure: branch+commit survive when push is rejected (no data loss)', () => {
      // Reproduce the data-loss scenario flagged in review: a rejecting remote must leave
      // the local branch+commit intact so the user can retry git push manually.
      const branch = 'fix-666-push-fail-pr';

      // Wire a bare remote with a pre-receive hook that rejects all pushes.
      const rejectingBare = path.join(rootDir, '_rejecting-bare.git');
      fs.mkdirSync(rejectingBare, { recursive: true });
      gitOrThrow(['init', '--bare'], { cwd: rejectingBare });
      const hookPath = path.join(rejectingBare, 'hooks', 'pre-receive');
      fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n');
      fs.chmodSync(hookPath, 0o755);

      // Point origin at the rejecting bare (overwrite the working one wired in beforeEach).
      gitOrThrow(['remote', 'set-url', 'origin', rejectingBare], { cwd: subDir });

      fs.writeFileSync(path.join(subDir, 'feature.js'), 'IMPORTANT USER WORK\n');

      const res = runGsdTools(
        ['query', 'pr-subrepo', 'fix(backend): push-fail test',
         '--repo', 'backend', '--branch', branch],
        rootDir
      );

      // Command must fail because push was rejected.
      assert.ok(!res.success, `Expected failure on rejected push, got success: ${res.output}`);

      // The local branch must still exist — work must not be lost.
      const branches = gitOrThrow(['branch', '--list', branch], { cwd: subDir });
      assert.ok(branches.trim().length > 0, `Branch ${branch} was deleted after push failure — user work lost`);

      // The commit on that branch must contain the user's changes.
      const log = gitOrThrow(['log', branch, '--oneline', '-1'], { cwd: subDir });
      assert.ok(log.trim().length > 0, `No commit on ${branch} — staged work was lost`);
    });
  });

  describe('workflow source invariants (#666 — pr-branch.md)', () => {
    // allow-test-rule: source-text-is-the-product see #666
    // pr-branch.md is a workflow file whose deployed text IS the runtime contract.
    const workflowPath = path.resolve(__dirname, '..', 'gsd-core', 'workflows', 'pr-branch.md');
    let wfContent;

    test('dirty-scan rejects traversal, newline, and symlink entries before invoking git (security)', () => {
      // Extracts and executes the ACTUAL node -e script shipped in pr-branch.md — not a
      // mirror — so this test fails if the real script regresses, not just a copy of it.
      wfContent = wfContent || fs.readFileSync(workflowPath, 'utf-8');
      const match = wfContent.match(/node -e "([\s\S]*?)"\s+"\$SUB_REPOS_JSON" "\$ROOT" "\$DIRTY_FILE"/);
      assert.ok(match, 'could not extract dirty-scan node script from pr-branch.md');
      const script = match[1];

      // Helper: init a git repo with a TRACKED dirty change. An untracked file would be
      // filtered by the ?? exclusion and the repo would look clean even without the guard,
      // making the assertions vacuous. A tracked modification ensures that WITHOUT the
      // guard the repo WOULD be reported dirty, so the test genuinely fails-first.
      const initDirtyRepo = (dir, file) => {
        gitOrThrow(['init'], { cwd: dir });
        gitOrThrow(['config', 'user.email', 'test@example.com'], { cwd: dir });
        gitOrThrow(['config', 'user.name', 'Test'], { cwd: dir });
        fs.writeFileSync(path.join(dir, file), 'committed\n');
        gitOrThrow(['add', file], { cwd: dir });
        gitOrThrow(['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: dir });
        fs.writeFileSync(path.join(dir, file), 'modified\n');
      };

      const scanRoot = createTempDir('gsd-666-scan-root-');
      const outsideDir = createTempDir('gsd-666-scan-outside-');
      initDirtyRepo(outsideDir, 'secret.txt');

      // Positive control: a legit dirty sub-repo INSIDE the workspace must still be reported,
      // so the test can't pass by a guard that simply rejects everything.
      const backendDir = path.join(scanRoot, 'backend');
      fs.mkdirSync(backendDir, { recursive: true });
      initDirtyRepo(backendDir, 'app.js');

      // Symlink escape: an in-tree name with no ".." and no "/" that points outside root.
      // path.resolve would keep it "inside"; only realpathSync catches it. Symlink
      // creation needs privileges on Windows — skip just this vector if it throws.
      let symlinked = true;
      try { fs.symlinkSync(outsideDir, path.join(scanRoot, 'evil')); } catch { symlinked = false; }

      const traversalEntry = path.relative(scanRoot, outsideDir); // e.g. "../gsd-666-scan-outside-XXXX"
      const newlineEntry = 'good\nbad'; // record-separator injection attempt
      const dirtyFile = path.join(scanRoot, '_dirty');
      const entries = symlinked
        ? ['evil', traversalEntry, newlineEntry, 'backend']
        : [traversalEntry, newlineEntry, 'backend'];
      const subReposJson = JSON.stringify(entries);

      try {
        const scanResult = runNode(['-e', script, subReposJson, scanRoot, dirtyFile]);
        throwIfFailed(scanResult, 'node -e <dirty-scan script from pr-branch.md>');
        const dirty = fs.existsSync(dirtyFile) ? fs.readFileSync(dirtyFile, 'utf-8') : '';
        const lines = dirty.split('\n').filter(Boolean);
        assert.ok(
          !dirty.includes(path.basename(outsideDir)),
          `Path traversal reached git outside the workspace: ${JSON.stringify(dirty)}`
        );
        if (symlinked) {
          assert.ok(
            !lines.includes('evil'),
            `Symlink entry reached git outside the workspace: ${JSON.stringify(dirty)}`
          );
        }
        assert.ok(
          !lines.includes('bad'),
          `Embedded-newline entry injected a spurious record: ${JSON.stringify(dirty)}`
        );
        assert.deepStrictEqual(
          lines, ['backend'],
          `Positive control failed — expected only 'backend', got: ${JSON.stringify(lines)}`
        );
      } finally {
        cleanup(scanRoot);
        cleanup(outsideDir);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #8113 — a listed sub_repos folder must be a repository of its own
// ─────────────────────────────────────────────────────────────────────────────

describe('#8113 commit-to-subrepo and pr-subrepo: a listed folder that is not a repository of its own', () => {
  const folders = require('./helpers/sub-repo-folders.cjs');
  const REFUSAL = /not a git repository of its own/;

  /** A parent repository with `.planning/`; `sub_repos` lists `names`. */
  function makeProject(t, names) {
    const base = fs.realpathSync.native(createTempDir('gsd-8113-'));
    t.after(() => cleanup(base));
    const root = folders.makeRepo(path.join(base, 'root'));
    fs.mkdirSync(path.join(root, '.planning'));
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: names } }));
    return { base, root };
  }

  const parentState = (root) => ({
    head: gitOrThrow(['rev-parse', 'HEAD'], { cwd: root }),
    staged: gitOrThrow(['diff', '--cached', '--name-only'], { cwd: root }),
    branches: gitOrThrow(['branch', '--format=%(refname)'], { cwd: root }),
  });
  const commitTo = (root, ...files) => runGsdTools(['query', 'commit-to-subrepo', 'msg', '--files', ...files], root);
  const prFor = (root, repo) => runGsdTools(['query', 'pr-subrepo', 'msg', '--repo', repo, '--branch', 'x-pr'], root);
  const VERBS = [
    ['commit-to-subrepo', (root, name) => commitTo(root, `${name}/a.txt`)],
    ['pr-subrepo', prFor],
  ];
  const KINDS = [
    ['plain folder of the parent', (root) => folders.makePlainFolder(root, 'sub')],
    ['repository files without .git', (root) => folders.makeLooseRepositoryFolder(path.join(root, 'sub'))],
    ['.git entry that is not valid', (root) => {
      const dir = folders.makePlainFolder(root, 'sub');
      fs.mkdirSync(path.join(dir, '.git'));
      return dir;
    }],
  ];

  for (const [verb, call] of VERBS) {
    for (const [kind, make] of KINDS) {
      test(`${verb}: ${kind} is refused and nothing is written`, (t) => {
        const { root } = makeProject(t, ['sub']);
        const dir = make(root);
        const before = { parent: parentState(root), folder: folders.snapshotTree(dir) };
        const res = call(root, 'sub');
        assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
        assert.match(res.error, REFUSAL);
        assert.match(res.error, /"sub"/);
        assert.deepStrictEqual({ parent: parentState(root), folder: folders.snapshotTree(dir) }, before);
      });
    }
  }

  test('commit-to-subrepo: one folder without own repository stops the call before any commit', (t) => {
    // A nested repository: the config loader rewrites `sub_repos` when it finds a top-level one.
    const { root } = makeProject(t, ['pkg/api', 'plain']);
    const api = folders.makeRepo(path.join(root, 'pkg', 'api'));
    folders.makePlainFolder(root, 'plain');
    const before = { parent: parentState(root), api: folders.snapshotTree(api) };
    const res = commitTo(root, 'pkg/api/a.txt', 'plain/a.txt');
    assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
    assert.match(res.error, REFUSAL);
    assert.deepStrictEqual({ parent: parentState(root), api: folders.snapshotTree(api) }, before);
  });

  // A child repository that is not listed makes the config loader replace the written list.
  test('commit-to-subrepo: a written plain folder beside a child repository stops the call, config.json unchanged', (t) => {
    const { root } = makeProject(t, ['plain']);
    const api = folders.makeRepo(path.join(root, 'api'));
    folders.makePlainFolder(root, 'plain');
    const config = path.join(root, '.planning', 'config.json');
    const state = () => ({ parent: parentState(root), api: folders.snapshotTree(api), config: fs.readFileSync(config, 'utf-8') });
    const before = state();
    const res = commitTo(root, 'api/a.txt', 'plain/a.txt');
    assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
    assert.match(res.error, REFUSAL);
    assert.match(res.error, /"plain"/);
    assert.deepStrictEqual(state(), before);
  });

  // The loader takes the list of the workstream file, in either spelling, before the root one.
  test('commit-to-subrepo: the list of the workstream file is the written one, also in the older spelling', (t) => {
    const { readSubRepoNames } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
    const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
    const { root } = makeProject(t, ['api']);
    folders.makeRepo(path.join(root, 'api'));
    folders.makePlainFolder(root, 'plain');
    const stream = path.join(root, '.planning', 'workstreams', 'w1', 'config.json');
    fs.mkdirSync(path.dirname(stream), { recursive: true });
    const saved = process.env.GSD_WORKSTREAM;
    process.env.GSD_WORKSTREAM = 'w1';
    t.after(() => {
      if (saved === undefined) delete process.env.GSD_WORKSTREAM;
      else process.env.GSD_WORKSTREAM = saved;
    });
    const rows = [
      [{}, ['api']],
      [{ planning: { sub_repos: ['nested'] } }, ['nested']],
      [{ sub_repos: ['nested-wins'], planning: { sub_repos: ['nested'] } }, ['nested']],
      [{ sub_repos: ['plain'] }, ['plain']],
    ];
    for (const [config, names] of rows) {
      fs.writeFileSync(stream, JSON.stringify(config));
      assert.deepStrictEqual(readSubRepoNames(resolveProjectContext(root)), names, JSON.stringify(config));
    }

    const rootConfig = path.join(root, '.planning', 'config.json');
    const state = () => ({ parent: parentState(root), root: fs.readFileSync(rootConfig, 'utf-8'), stream: fs.readFileSync(stream, 'utf-8') });
    const before = state();
    const res = runGsdTools(['query', 'commit-to-subrepo', 'msg', '--files', 'plain/a.txt'], root, { GSD_WORKSTREAM: 'w1' });
    assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
    assert.match(res.error, REFUSAL);
    assert.match(res.error, /"plain"/);
    assert.deepStrictEqual(state(), before);
  });

  test('commit-to-subrepo: a listed folder that no file of the call uses does not stop it', (t) => {
    const { root } = makeProject(t, ['pkg/api', 'plain']);
    folders.makeRepo(path.join(root, 'pkg', 'api'));
    folders.makePlainFolder(root, 'plain');
    const res = commitTo(root, 'pkg/api/a.txt');
    assert.ok(res.success, res.error);
    assert.strictEqual(JSON.parse(res.output).repos['pkg/api'].committed, true);
  });

  const OWN = [
    ['a child repository', ({ root }) => folders.makeRepo(path.join(root, 'sub'))],
    ['a submodule', ({ base, root }) => folders.makeSubmodule(root, 'sub', path.join(base, 'source'))],
    ['a linked worktree', ({ base, root }) => folders.makeLinkedWorktree(path.join(root, 'sub'), path.join(base, 'main'))],
  ];
  for (const [kind, make] of OWN) {
    test(`commit-to-subrepo: ${kind} is committed to`, (t) => {
      const project = makeProject(t, ['sub']);
      const dir = make(project);
      const res = commitTo(project.root, 'sub/a.txt');
      assert.ok(res.success, res.error);
      assert.strictEqual(JSON.parse(res.output).repos.sub.committed, true);
      assert.strictEqual(gitOrThrow(['log', '-1', '--format=%s'], { cwd: dir }).trim(), 'msg');
    });

    test(`pr-subrepo: ${kind} gets the branch and the push`, (t) => {
      const project = makeProject(t, ['sub']);
      const dir = make(project);
      const bare = path.join(project.base, 'bare.git');
      gitOrThrow(['init', '-q', '--bare', bare], { cwd: project.base });
      const hasOrigin = gitOrThrow(['remote'], { cwd: dir }).split('\n').includes('origin');
      gitOrThrow(['remote', hasOrigin ? 'set-url' : 'add', 'origin', bare], { cwd: dir });
      const res = prFor(project.root, 'sub');
      assert.ok(res.success, res.error);
      assert.strictEqual(JSON.parse(res.output).committed, true);
    });
  }

  test('commit-to-subrepo: a listed link to an own repository inside the project works', (t) => {
    // The target sits below a folder: the config loader rewrites `sub_repos` when it finds a top-level repository.
    const { root } = makeProject(t, ['link']);
    const dir = folders.makeRepo(path.join(root, 'pkg', 'real'));
    try {
      fs.symlinkSync(dir, path.join(root, 'link'), 'dir');
    } catch {
      t.skip('symlinks unavailable on this platform');
      return;
    }
    const res = commitTo(root, 'link/a.txt');
    assert.ok(res.success, res.error);
    assert.strictEqual(JSON.parse(res.output).repos.link.committed, true);
  });

  /** A listed folder whose `.git` file names a git dir that is not there. */
  function makeUnreadableRepository(t) {
    const { root } = makeProject(t, ['sub']);
    const dir = folders.makePlainFolder(root, 'sub');
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /nonexistent\n');
    return { root, dir };
  }

  for (const [verb, call] of VERBS) {
    test(`${verb}: a repository that git cannot read is reported as such, with no git init advice`, (t) => {
      const { root } = makeUnreadableRepository(t);
      const res = call(root, 'sub');
      assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
      // The message of git is passed on. Its words differ between git versions.
      assert.match(res.error, /git could not read the repository of sub-repo "sub"\. git: fatal: \S/);
      assert.doesNotMatch(res.error, /git init/);
    });

    test(`${verb}: a git time-out in the probe is reported as a time-out`, (t) => {
      const projection = require('../gsd-core/bin/lib/shell-command-projection.cjs');
      const { root, dir } = makeUnreadableRepository(t);
      const real = projection.execGit;
      const mock = t.mock.method(projection, 'execGit', (args, opts) => {
        if (!args.includes('--show-toplevel') || !opts || path.resolve(opts.cwd) !== dir) return real(args, opts);
        const error = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
        return { exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error, timedOut: true };
      });
      const res = call(root, 'sub');
      mock.mock.restore();
      assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
      assert.match(res.error, /git rev-parse timed out in sub-repo "sub"/);
      assert.doesNotMatch(res.error, REFUSAL);
    });
  }

  for (const [verb, call] of VERBS) {
    test(`${verb}: a .git entry that git does not accept is reported as such`, (t) => {
      const { root } = makeProject(t, ['sub']);
      const dotGit = path.join(folders.makePlainFolder(root, 'sub'), '.git');
      fs.mkdirSync(dotGit);
      fs.writeFileSync(path.join(dotGit, 'HEAD'), 'x\n');
      const before = parentState(root);
      const res = call(root, 'sub');
      assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
      assert.match(res.error, /Sub-repo "sub" has a `\.git` entry, but git uses a different folder as its top level/);
      assert.doesNotMatch(res.error, /git init/);
      assert.deepStrictEqual(parentState(root), before);
    });
  }

  test('probeOwnRepository tells the four answers apart, and asks git nothing without an own .git entry', (t) => {
    const { probeOwnRepository } = require('../gsd-core/bin/lib/project-context.cjs');
    const base = fs.realpathSync.native(createTempDir('gsd-8113-probe-'));
    t.after(() => cleanup(base));
    const dir = path.join(base, 'sub');
    fs.mkdirSync(dir);
    const calls = [];
    const answer = (result) => (args, opts) => { calls.push({ args, opts }); return result; };
    const ok = (stdout) => ({ exitCode: 0, stdout, stderr: '', signal: null, error: null, timedOut: false });
    const timedOut = { exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error: new Error('ETIMEDOUT'), timedOut: true };

    assert.deepStrictEqual(probeOwnRepository(dir, answer(ok(dir))), { kind: 'no-entry' });
    // A `.git` folder without HEAD is no entry.
    fs.mkdirSync(path.join(dir, '.git'));
    assert.deepStrictEqual(probeOwnRepository(dir, answer(ok(dir))), { kind: 'no-entry' });
    assert.deepStrictEqual(calls, []);
    fs.rmdirSync(path.join(dir, '.git'));

    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere\n');
    // The runner is injected: the bound is only passed through, never waited for.
    const passedOn = GIT_TIMEOUT_MS;
    assert.deepStrictEqual(probeOwnRepository(dir, answer(ok(dir)), { leading: ['-c', 'a.b=c'], timeout: passedOn }), { kind: 'own', topLevel: dir });
    assert.deepStrictEqual(calls, [{
      args: ['-c', 'safe.bareRepository=explicit', '-c', 'a.b=c', 'rev-parse', '--show-toplevel'],
      opts: { cwd: dir, timeout: passedOn },
    }]);
    assert.deepStrictEqual(probeOwnRepository(dir, answer(ok(base))), { kind: 'other-top-level', topLevel: base });
    assert.deepStrictEqual(probeOwnRepository(dir, answer(timedOut)), { kind: 'no-answer', result: timedOut });
  });

  // A link to itself makes stat fail with ELOOP, for root too.
  for (const [verb, call] of VERBS) {
    test(`${verb}: a .git entry that cannot be read is reported as such`, { skip: process.platform === 'win32' }, (t) => {
      const { root } = makeProject(t, ['sub']);
      fs.symlinkSync('.git', path.join(folders.makePlainFolder(root, 'sub'), '.git'));
      const before = parentState(root);
      const res = call(root, 'sub');
      assert.ok(!res.success, `expected a refusal, got: ${res.output}`);
      assert.match(res.error, /The `\.git` entry of sub-repo "sub" cannot be read \(ELOOP\)/);
      assert.doesNotMatch(res.error, /git init/);
      assert.deepStrictEqual(parentState(root), before);
    });
  }

  test('probeOwnRepository does not ask git about a .git entry that cannot be read', { skip: process.platform === 'win32' }, (t) => {
    const { probeOwnRepository } = require('../gsd-core/bin/lib/project-context.cjs');
    const dir = createTempDir('gsd-8113-probe-loop-');
    t.after(() => cleanup(dir));
    fs.symlinkSync('.git', path.join(dir, '.git'));
    const runner = () => assert.fail('git was started');
    assert.deepStrictEqual(probeOwnRepository(dir, runner), { kind: 'unreadable', reason: 'ELOOP' });
  });
});

describe('#8113 pr-branch.md: both blocks judge a listed folder as probeOwnRepository does', () => {
  const folders = require('./helpers/sub-repo-folders.cjs');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const { probeOwnRepository } = require('../gsd-core/bin/lib/project-context.cjs');
  const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
  const NOT_OWN = 'not a git repository of its own';
  const UNREADABLE = 'git cannot read its repository';

  test('one answer for each folder kind, and a message for what is skipped', (t) => {
    const workflow = fs.readFileSync(path.resolve(__dirname, '..', 'gsd-core', 'workflows', 'pr-branch.md'), 'utf-8');
    const scan = workflow.match(/node -e "([\s\S]{0,8000}?)"\s{1,8}"\$SUB_REPOS_JSON" "\$ROOT" "\$DIRTY_FILE"/);
    assert.ok(scan, 'could not extract dirty-scan node script from pr-branch.md');
    const companion = workflow.match(/SUB_REPO_DIR=\$\(node -e "([\s\S]{0,4000}?)" "\$ROOT" "\$REPO_REL"/);
    assert.ok(companion, 'could not extract the base-branch node script from pr-branch.md');

    const base = fs.realpathSync.native(createTempDir('gsd-8113-scan-'));
    t.after(() => cleanup(base));
    const root = folders.makeRepo(path.join(base, 'root'));
    const at = (name) => path.join(root, name);
    const emptyDir = (name) => { fs.mkdirSync(at(name), { recursive: true }); return at(name); };
    const worktreeAt = (name, target) => gitOrThrow(['config', 'core.worktree', target], { cwd: folders.makeRepo(at(name)) });
    const badHead = (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'x\n');
    };
    // [name, how to build it, the message of the dirty scan (null: listed)]
    const kinds = [
      ['repo', () => folders.makeRepo(at('repo')), null],
      ['submodule', () => folders.makeSubmodule(root, 'submodule', path.join(base, 'source')), null],
      ['linked', () => folders.makeLinkedWorktree(at('linked'), path.join(base, 'main')), null],
      ['plain', () => folders.makePlainFolder(root, 'plain'), NOT_OWN],
      ['loose', () => folders.makeLooseRepositoryFolder(at('loose')), NOT_OWN],
      ['empty', () => fs.mkdirSync(path.join(folders.makePlainFolder(root, 'empty'), '.git')), NOT_OWN],
      ['beside', () => fs.mkdirSync(path.join(folders.makeLooseRepositoryFolder(at('beside')), '.git')), NOT_OWN],
      ['invalid', () => badHead(folders.makePlainFolder(root, 'invalid')), NOT_OWN],
      ['away', () => worktreeAt('away', emptyDir('elsewhere')), NOT_OWN],
      ['up', () => worktreeAt('up', root), NOT_OWN],
      ['down', () => worktreeAt('down', emptyDir(path.join('down', 'inner'))), NOT_OWN],
      ['bare-pointer', () => {
        gitOrThrow(['init', '-q', '--bare', path.join(base, 'bare.git')], { cwd: base });
        fs.writeFileSync(path.join(emptyDir('bare-pointer'), '.git'), `gitdir: ${path.join(base, 'bare.git')}\n`);
      }, NOT_OWN],
      ['broken', () => fs.writeFileSync(path.join(emptyDir('broken'), '.git'), 'gitdir: /nonexistent\n'), UNREADABLE],
    ];
    // A `.git` link to itself cannot be read, by root too.
    if (process.platform !== 'win32') {
      kinds.push(['looped', () => fs.symlinkSync('.git', path.join(emptyDir('looped'), '.git')), UNREADABLE]);
    }
    for (const [, make] of kinds) make();
    // A repository of its own whose status fails.
    fs.writeFileSync(path.join(folders.makeRepo(at('bad-index')), '.git', 'index'), 'junk\n');

    const dirtyFile = path.join(base, 'dirty');
    const names = [...kinds.map(([name]) => name), 'bad-index'];
    const res = runNode(['-e', scan[1], JSON.stringify(names), root, dirtyFile]);
    throwIfFailed(res, 'node -e <dirty-scan script from pr-branch.md>');
    assert.deepStrictEqual(
      splitLines(fs.readFileSync(dirtyFile, 'utf-8')).filter(Boolean),
      kinds.filter(([, , message]) => message === null).map(([name]) => name),
    );
    assert.deepStrictEqual(
      splitLines(res.stderr).filter((line) => line.startsWith('Skipping')),
      [
        ...kinds.filter(([, , message]) => message !== null).map(([name, , message]) => `Skipping sub-repo (${message}): ${name}`),
        'Skipping sub-repo (git status failed): bad-index',
      ],
    );

    for (const [name, , message] of kinds) {
      const own = probeOwnRepository(at(name), execGit).kind === 'own';
      assert.strictEqual(own, message === null, `probeOwnRepository: ${name}`);
      assert.strictEqual(runNode(['-e', companion[1], root, name]).exitCode === 0, own, `base-branch block: ${name}`);
    }
  });
});

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/feat-1754-cli-skew-detection.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────

{
  const { checkCliSkew } = require('../gsd-core/bin/lib/cli-skew-check.cjs');

  describe('#1754: checkCliSkew — pure path-comparison skew detection', () => {
    test('PATH-NORMALIZATION: resolved under project root via realpath → no false positive', () => {
      // Even if the resolved path differs in symlink resolution, if it's under the
      // project root, it's not a skew. The caller normalizes paths before calling.
      const warning = checkCliSkew({
        resolvedPath: path.resolve('/home/user/my-project/.claude/gsd-core/bin/gsd-tools.cjs'),
        projectRoot: path.resolve('/home/user/my-project'),
        projectLocalExists: true,
      });
      assert.strictEqual(warning, null, 'No warning when resolved path is under project root (even with realpath normalization)');
    });
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/feat-488-effort-sync.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────

{
  function makeTmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }

  // output() in core.cjs uses fs.writeSync(1, data) — intercept fd=1 writes.
  // Pass raw=false so output() emits JSON (raw=true emits the plain rawValue string).
  function captureOutput(fn) {
    return JSON.parse(captureFdSync(1, fn));
  }

  function makeAgentsDir(tmpDir) {
    const agentsDir = path.join(tmpDir, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    return agentsDir;
  }

  const AGENT_WITH_EFFORT = `---
name: gsd-planner
description: Plans phases for GSD milestones
effort: medium
---
Body of the agent.
`;

  describe('feat-488: effort sync command', () => {
    test('home-default effort config gap: applies home-level effort when project config has no effort section', () => {
      // The key #488 scenario: user changed ~/.gsd/defaults.json effort settings
      // after install, but the project .planning/config.json has no effort section.
      // cmdEffortSync must pick up the home config (via readGsdEffectiveEffortConfig),
      // not fall back to 'high' (which loadConfig would return).
      //
      // readGsdEffectiveEffortConfig calls os.homedir() directly, and os.homedir()
      // is live (respects process.env.HOME).  We redirect HOME to an isolated
      // tmpHome so the test is hermetic and can assert the real outcome.
      const tmpHome = makeTmpDir('effort-sync-homecfg-');
      const tmpDir = makeTmpDir('effort-sync-project-');
      const agentsDir = makeAgentsDir(tmpDir);
      const agentPath = path.join(agentsDir, 'gsd-planner.md');
      fs.writeFileSync(agentPath, AGENT_WITH_EFFORT); // current: effort: medium

      // Project has .planning/config.json with NO effort section
      const planningDir = path.join(tmpDir, '.planning');
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ model_profile: 'balanced' }));

      // Home defaults set the heavy tier effort to low. (#3531: a bare home
      // effort.default would no longer reach gsd-planner — the merged tier
      // ladder answers for tiered agents — so the home fixture pins the tier,
      // which is what this test's claim actually exercises: home-level effort
      // applies when the project config has no effort section.)
      const gsdDir = path.join(tmpHome, '.gsd');
      fs.mkdirSync(gsdDir, { recursive: true });
      fs.writeFileSync(path.join(gsdDir, 'defaults.json'), JSON.stringify({ effort: { routing_tier_defaults: { heavy: 'low' } } }));

      // Isolate HOME (and USERPROFILE for Windows parity) so
      // readGsdEffectiveEffortConfig reads our fixture, not the
      // developer's real ~/.gsd/defaults.json.
      const origHome = process.env.HOME;
      const origUserProfile = process.env.USERPROFILE;
      process.env.HOME = tmpHome;
      process.env.GSD_HOME = tmpHome; // #5017: the defaults store root follows HOME
      process.env.USERPROFILE = tmpHome;

      const { cmdEffortSync } = require('../gsd-core/bin/lib/commands.cjs');
      let result;
      try {
        result = captureOutput(() =>
          cmdEffortSync(resolveProjectContext(tmpDir), false, { dryRun: false, configDir: tmpDir, runtime: 'claude' })
        );
      } finally {
        if (origHome === undefined) {
          delete process.env.HOME;
        } else {
          process.env.HOME = origHome;
        }
        if (origUserProfile === undefined) {
          delete process.env.USERPROFILE;
        } else {
          process.env.USERPROFILE = origUserProfile;
        }
      }

      // With home heavy-tier effort 'low' and the agent currently at 'medium',
      // cmdEffortSync must sync exactly 1 agent and set it to 'low'.
      assert.equal(result.synced, 1, 'should sync 1 agent whose effort differs from home default');
      assert.equal(result.changes[0].agent, 'gsd-planner');
      assert.equal(result.changes[0].from, 'medium');
      assert.equal(result.changes[0].to, 'low', 'effort must be updated to the home-default value');
      assert.ok(
        fs.readFileSync(agentPath, 'utf8').includes('effort: low'),
        'agent file must be rewritten with the home-default effort value'
      );

      cleanup(tmpHome);
      cleanup(tmpDir);
    });
  });

  describe('#3243 (ADR-2313 D7): Codex .toml effort sync', () => {
    function syncCodex(tmpDir, dryRun) {
      const { cmdEffortSync } = require('../gsd-core/bin/lib/commands.cjs');
      return captureOutput(() =>
        cmdEffortSync(resolveProjectContext(tmpDir), false, { dryRun, configDir: tmpDir, runtime: 'codex' })
      );
    }

    test('B12 (negative proof): symlinked .toml — skipped, target byte-identical after', (t) => {
      const tmpDir = makeTmpDir('codex-sync-b12-');
      const agentsDir = makeAgentsDir(tmpDir);
      const targetPath = path.join(tmpDir, 'outside-target.toml');
      const targetContent = 'model = "sonnet"\n';
      fs.writeFileSync(targetPath, targetContent);
      const symlinkPath = path.join(agentsDir, 'gsd-linked.toml');
      try {
        fs.symlinkSync(targetPath, symlinkPath, 'file');
      } catch (error) {
        if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
          t.skip('symlink creation is not available on this platform');
          cleanup(tmpDir);
          return;
        }
        throw error;
      }

      const result = syncCodex(tmpDir, false);

      assert.equal(result.synced, 0);
      assert.ok(
        !result.changes.some(c => c.agent === 'gsd-linked'),
        'a symlinked agent must never be reported as synced',
      );
      assert.equal(fs.readFileSync(targetPath, 'utf8'), targetContent, 'the symlink target must never be written through');

      cleanup(tmpDir);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// #3776: query commit --files reports an empty diff as nothing_to_commit
// ─────────────────────────────────────────────────────────────────────────────

describe('#3776: query commit --files reports an empty diff as nothing_to_commit', () => {
  const { createTempGitProject } = require('./helpers.cjs');
  // runGit (never gitOrThrow) for the conflicting merge below — that merge is
  // MEANT to exit non-zero, and the throwing wrapper would fail the fixture.
  const { runGit } = require('./helpers/process-seam.cjs');
  let tmpDir;

  const REJECTING_HOOK = '#!/bin/sh\necho "gate: BACKLOG.md is stale" >&2\nexit 1\n';
  const PASSING_HOOK = '#!/bin/sh\nexit 0\n';

  // Writes .git/hooks/pre-commit. Every arm below drives the real hook, not a
  // stub of it: the defect lives in git's own hook-before-empty-diff ordering,
  // so a faked rejection would not exercise the mechanism under test.
  function installHook(body) {
    const hookPath = path.join(tmpDir, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hookPath, body);
    fs.chmodSync(hookPath, 0o755);
  }

  // A tracked, committed, unmodified file — `git add` on it succeeds and
  // contributes no diff. This is the exact shape the guard used to miss.
  function commitFixtureFile(name = 'doc.md', body = 'hello\n') {
    const rel = path.posix.join('.planning', name);
    fs.writeFileSync(path.join(tmpDir, '.planning', name), body);
    gitOrThrow(['add', '--', rel], { cwd: tmpDir });
    gitOrThrow(['commit', '-m', 'fixture: ' + name], { cwd: tmpDir });
    return rel;
  }

  // The command emits its JSON payload on either stream depending on outcome;
  // read whichever carries it rather than assuming success.
  function commitFiles(rel, extra = '') {
    const result = runGsdTools('commit "m"' + extra + ' --files ' + rel, tmpDir);
    const payload = (result.output && result.output.trim()) ? result.output : result.error;
    return JSON.parse(payload);
  }

  beforeEach(() => {
    tmpDir = createTempGitProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // AC1 — the defect. Pre-fix this returned commit_failed + the hook's message.
  test('AC1: empty diff + rejecting pre-commit hook reports nothing_to_commit, not the hook rejection', () => {
    const rel = commitFixtureFile();
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'nothing_to_commit',
      'an empty-diff --files call must not be reported as a failed commit');
    assert.ok(!output.error,
      'no hook message may be surfaced for a call that had nothing to gate');
  });

  test('AC2: empty diff + passing hook still reports nothing_to_commit', () => {
    const rel = commitFixtureFile();
    installHook(PASSING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'nothing_to_commit');
  });

  // AC3 — the all-missing short-circuit must not regress.
  test('AC3: every named path missing from disk still reports nothing_to_commit', () => {
    const rel = commitFixtureFile();
    fs.unlinkSync(path.join(tmpDir, rel));
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'nothing_to_commit');
  });

  // AC3, sharp edge: the `stagedPaths.length === 0` short-circuit is
  // load-bearing, not defensive noise. Without it an all-missing call spreads
  // an empty array into the pathspec, and a pathspec-less `git diff HEAD`
  // tests the WHOLE tree — so unrelated work would suppress the guard and turn
  // this arm into a commit of somebody else's changes.
  test('AC3: all named paths missing does not consult unrelated staged work', () => {
    const rel = commitFixtureFile();
    fs.unlinkSync(path.join(tmpDir, rel));
    const unrelated = path.posix.join('.planning', 'unrelated.md');
    fs.writeFileSync(path.join(tmpDir, unrelated), 'staged by the caller\n');
    gitOrThrow(['add', '--', unrelated], { cwd: tmpDir });
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'nothing_to_commit');

    const staged = gitOrThrow(['diff', '--cached', '--name-only'], { cwd: tmpDir });
    assert.match(staged, /unrelated\.md/,
      "the caller's own staged work must be left in the index, not swept into a commit");
  });

  // AC4 — a genuine rejection must still be reported. The goal is to stop
  // reporting a rejection for a call that never had anything to gate, not to
  // stop reporting rejections.
  test('AC4: a real diff rejected by the hook still reports commit_failed with the hook message', () => {
    const rel = commitFixtureFile();
    fs.writeFileSync(path.join(tmpDir, rel), 'hello\nmodified\n');
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'commit_failed');
    assert.match(String(output.error), /BACKLOG\.md is stale/,
      "the hook's own message must still reach the caller");
  });

  // AC5 — amending has a different empty-diff meaning; the guard stays exempt.
  test('AC5: --amend remains exempt from the empty-diff guard', () => {
    const rel = commitFixtureFile();
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel, ' --amend');
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'commit_failed',
      '--amend must still reach git, where the hook governs the rewrite');
  });

  // Beyond the brief's ACs: during a merge git refuses a partial commit, so the
  // commit runs WITHOUT the pathspec and the named paths describe nothing about
  // what would land. Deciding "nothing to commit" from them would abandon the
  // merge — which is why the empty-diff probe is gated on !isMergeInProgress.
  // Sets up a conflicted history and leaves the caller mid-sequence. `rel` (the
  // file the commit call names) is never touched by the conflict, so it always
  // contributes no diff of its own — which is what puts these arms on the
  // empty-diff branch under test.
  function conflictedSequence(kind) {
    const shared = path.posix.join('.planning', 'shared.md');
    fs.writeFileSync(path.join(tmpDir, shared), 'base\n');
    gitOrThrow(['add', '--', shared], { cwd: tmpDir });
    gitOrThrow(['commit', '-m', 'shared base'], { cwd: tmpDir });
    const trunk = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tmpDir }).trim();

    if (kind === 'revert') {
      fs.writeFileSync(path.join(tmpDir, shared), 'second\n');
      gitOrThrow(['commit', '-am', 'second'], { cwd: tmpDir });
      fs.writeFileSync(path.join(tmpDir, shared), 'third\n');
      gitOrThrow(['commit', '-am', 'third'], { cwd: tmpDir });
      runGit(['revert', '--no-edit', 'HEAD~1'], { cwd: tmpDir });
    } else {
      gitOrThrow(['checkout', '-b', 'side'], { cwd: tmpDir });
      fs.writeFileSync(path.join(tmpDir, shared), 'side\n');
      gitOrThrow(['commit', '-am', 'side edit'], { cwd: tmpDir });
      gitOrThrow(['checkout', trunk], { cwd: tmpDir });
      fs.writeFileSync(path.join(tmpDir, shared), 'trunk\n');
      gitOrThrow(['commit', '-am', 'trunk edit'], { cwd: tmpDir });
      runGit([kind === 'merge' ? 'merge' : 'cherry-pick', 'side'], { cwd: tmpDir });
    }
    fs.writeFileSync(path.join(tmpDir, shared), 'resolved\n');
    gitOrThrow(['add', '--', shared], { cwd: tmpDir });
  }

  // THREE ARMS PINNING WHY THE PROBE ASKS GIT RATHER THAN RECONSTRUCTING ITS
  // ANSWER. Each one reds if the dry run is replaced by a
  // `hash-object` vs `HEAD:<path>` blob comparison, and each is a silent drop
  // of content the caller named — the exact class this whole guard is careful
  // about.

  // A mode-only change leaves the blob identical, so a content comparison sees
  // nothing — while `git commit -- <path>` records the new mode.
  test('a mode-only change to an assume-unchanged path is still committed', (t) => {
    const rel = commitFixtureFile('exec.md');
    // Windows, and any checkout with `core.filemode=false`, cannot represent
    // the bit — `chmodSync` would then be a no-op and this arm would pass while
    // pinning nothing. Assert the precondition and skip loudly instead.
    gitOrThrow(['config', 'core.filemode', 'true'], { cwd: tmpDir });
    gitOrThrow(['update-index', '--assume-unchanged', '--', rel], { cwd: tmpDir });
    fs.chmodSync(path.join(tmpDir, rel), 0o755);
    if (!/^100755 /.test(gitOrThrow(['ls-files', '-s', '--', rel], { cwd: tmpDir }))
      && (fs.statSync(path.join(tmpDir, rel)).mode & 0o111) === 0) {
      t.skip('filesystem cannot represent the executable bit — nothing to pin here');
      return;
    }

    assert.strictEqual(commitFiles(rel).committed, true,
      'the mode moved and git would record it, so the guard must not report nothing_to_commit');
    assert.match(
      gitOrThrow(['ls-tree', 'HEAD', '--', rel], { cwd: tmpDir }), /^100755 /,
      'and the recorded mode must actually be the executable one');
  });

  // git refuses a partial commit during a cherry-pick exactly as it does during
  // a merge, so the guard must stay out of the way there too — this arm pins
  // that the pre-fix outcome is preserved rather than turned into a silent
  // no-op. Driven, not assumed: the three sequencer states disagree.
  test('a cherry-pick in progress keeps its pre-existing outcome', () => {
    const rel = commitFixtureFile();
    conflictedSequence('cherry-pick');
    assert.ok(fs.existsSync(path.join(tmpDir, '.git', 'CHERRY_PICK_HEAD')),
      'fixture must leave a cherry-pick in progress');
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'commit_failed',
      'git refuses the partial commit here; that must not become a silent nothing_to_commit');
    assert.match(String(output.error), /partial commit/,
      "git's own refusal must reach the caller");
  });

  // REVERT_HEAD is deliberately NOT in the refusal set: a revert permits partial
  // commits, so the fix must still apply there. Including it would suppress the
  // fix during a revert and reintroduce the misreport.
  test('a revert in progress still reports nothing_to_commit, not the hook rejection', () => {
    const rel = commitFixtureFile();
    conflictedSequence('revert');
    assert.ok(fs.existsSync(path.join(tmpDir, '.git', 'REVERT_HEAD')),
      'fixture must leave a revert in progress');
    installHook(REJECTING_HOOK);

    const output = commitFiles(rel);
    assert.strictEqual(output.committed, false);
    assert.strictEqual(output.reason, 'nothing_to_commit',
      'a revert permits partial commits, so the empty-diff guard must still apply');
  });
});

// #5231: `git.commit_timeout_ms` must reach the sub-repo commit sites too. Both read it
// through `loadConfig`, so an active workstream config wins over the root (pinned
// for cmdCommit in commit-files-pathspec.test.cjs).
describe('#5231: git.commit_timeout_ms reaches commit-to-subrepo and pr-subrepo', () => {
  const { createTempGitProject } = require('./helpers.cjs');
  let rootDir;
  afterEach(() => { if (rootDir) cleanup(rootDir); rootDir = undefined; });

  function setup(git) {
    rootDir = createTempGitProject();
    const cfg = { planning: { sub_repos: ['backend'] } };
    if (git) cfg.git = git;
    fs.writeFileSync(path.join(rootDir, '.planning', 'config.json'), JSON.stringify(cfg));
    const subDir = path.join(rootDir, 'backend');
    fs.mkdirSync(subDir, { recursive: true });
    gitOrThrow(['init', '-q', '.'], { cwd: subDir });
    gitOrThrow(['config', 'user.email', 't@t'], { cwd: subDir });
    gitOrThrow(['config', 'user.name', 't'], { cwd: subDir });
    fs.writeFileSync(path.join(subDir, 'seed.js'), '// seed\n');
    gitOrThrow(['add', 'seed.js'], { cwd: subDir });
    gitOrThrow(['commit', '-m', 'seed'], { cwd: subDir });
    fs.writeFileSync(path.join(subDir, 'seed.js'), '// changed\n');
  }

  function setTimeoutConfig(ms) {
    fs.writeFileSync(path.join(rootDir, '.planning', 'config.json'),
      JSON.stringify({ planning: { sub_repos: ['backend'] }, git: { commit_timeout_ms: ms } }));
  }

  const commitArgs = ['commit-to-subrepo', 'chore: probe', '--files', 'backend/seed.js'];
  const prArgs = (branch) => ['query', 'pr-subrepo', 'fix: probe', '--repo', 'backend', '--branch', branch];

  // The sub-repo commands print a JSON report on stdout; assert its shape with the raw text before any access.
  function backendReport(run) {
    const report = JSON.parse(run.output);
    assert.ok(report && report.repos && report.repos.backend, `no repos.backend in stdout: ${run.output}`);
    return report.repos.backend;
  }

  test('commit-to-subrepo passes the configured timeout to git commit', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const r = runWithTimedOutCommit(t, commitArgs, rootDir);
    assert.strictEqual(r.timeout, 60000, `stderr: ${r.error}`);
    const backend = backendReport(r);
    assert.strictEqual(backend.reason, 'commit_timeout');
    assert.strictEqual(backend.timed_out, true);
  });

  test('commit-to-subrepo timeout message follows the configured value', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const longer = backendReport(runWithTimedOutCommit(t, commitArgs, rootDir)).error;
    setTimeoutConfig(30000);
    const shorter = backendReport(runWithTimedOutCommit(t, commitArgs, rootDir)).error;
    // Only the configured value differs between the runs, so a differing message shows it reaches the text (ADR-456: no expected text from the owner).
    assert.notStrictEqual(longer, shorter);
  });

  test('commit-to-subrepo accepts the 3600000 ceiling', (t) => {
    setup({ commit_timeout_ms: 3600000 });
    const r = runWithTimedOutCommit(t, commitArgs, rootDir);
    assert.strictEqual(r.timeout, 3600000, `stderr: ${r.error}`);
  });

  const FALLBACK_CASES = [['unset', undefined], ['0', { commit_timeout_ms: 0 }], ['"abc"', { commit_timeout_ms: 'abc' }],
    ['1500.5', { commit_timeout_ms: 1500.5 }], ['ceiling+1', { commit_timeout_ms: 3600001 }],
    ['the quoted number "60000"', { commit_timeout_ms: '60000' }]];
  for (const [label, git] of FALLBACK_CASES) {
    test(`commit-to-subrepo falls back to 30s when git.commit_timeout_ms is ${label}`, (t) => {
      setup(git);
      assert.strictEqual(runWithTimedOutCommit(t, commitArgs, rootDir).timeout, 30000);
    });
    test(`pr-subrepo falls back to 30s when git.commit_timeout_ms is ${label}`, (t) => {
      setup(git);
      assert.strictEqual(runWithTimedOutCommit(t, prArgs('fix-5231-default'), rootDir).timeout, 30000);
    });
  }

  test('pr-subrepo accepts the 3600000 ceiling', (t) => {
    setup({ commit_timeout_ms: 3600000 });
    const r = runWithTimedOutCommit(t, prArgs('fix-5231-ceiling'), rootDir);
    assert.strictEqual(r.timeout, 3600000, `stderr: ${r.error}`);
  });

  test('pr-subrepo passes the configured timeout to git commit', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const r = runWithTimedOutCommit(t, prArgs('fix-5231-timeout'), rootDir);
    assert.strictEqual(r.timeout, 60000, `stderr: ${r.error}`);
  });

  test('pr-subrepo timeout message follows the configured value', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const longer = runWithTimedOutCommit(t, ['--json-errors', ...prArgs('fix-5231-msg-a')], rootDir);
    setTimeoutConfig(30000);
    const shorter = runWithTimedOutCommit(t, ['--json-errors', ...prArgs('fix-5231-msg-b')], rootDir);
    // Only the configured value differs between the runs, so a differing message shows it reaches the text (ADR-456: no expected text from the owner).
    const message = (run) => {
      const parsed = JSON.parse(run.error);
      assert.ok(parsed && typeof parsed.message === 'string', `no string message in stderr: ${run.error}`);
      return parsed.message;
    };
    assert.notStrictEqual(message(longer), message(shorter));
  });

  test('pr-subrepo leaves a legacy-shaped config byte-identical (persist:false)', (t) => {
    setup();
    const cfgPath = path.join(rootDir, '.planning', 'config.json');
    // Hand-written spacing unlike JSON.stringify: any rewrite of the file changes the bytes.
    fs.writeFileSync(cfgPath, '{"base_branch": "develop", "planning": {"sub_repos": ["backend"]}}\n');
    const before = fs.readFileSync(cfgPath);
    const r = runWithTimedOutCommit(t, prArgs('fix-5231-legacy'), rootDir);
    // Positive control: the config was read and the commit was reached.
    assert.strictEqual(r.timeout, 30000, `stderr: ${r.error}`);
    assert.deepStrictEqual(fs.readFileSync(cfgPath), before);
  });
});

describe('record-dispatch-isolation keyed per-dispatch records (#5682)', () => {
  let project;
  let outside;
  beforeEach(() => {
    project = createTempProject();
    outside = createTempDir('gsd-5682-outside-');
  });
  afterEach(() => {
    cleanup(project);
    cleanup(outside);
  });

  const KEYED_DIR = path.join('.gsd', 'dispatch-isolation');

  function record(phase, plan) {
    const result = runGsdTools(['record-dispatch-isolation', '--isolation', 'none', '--phase', phase, '--plan', plan], project);
    assert.ok(result.success, `record-dispatch-isolation failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  test('#5682: symlinked keyed dir refused', () => {
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    fs.symlinkSync(outside, path.join(project, KEYED_DIR), 'junction');

    const out = record('21', '21-13');
    assert.equal(out.recorded, true, 'the legacy result is unchanged');
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the symlink');
    const legacy = JSON.parse(fs.readFileSync(path.join(project, '.gsd', 'dispatch-isolation-sentinel.json'), 'utf-8'));
    assert.equal(legacy.phase, '21');
    assert.equal(legacy.plan, '21-13');
  });
});
