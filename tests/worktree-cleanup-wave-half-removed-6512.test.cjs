'use strict';

/**
 * #6512 (ADR-5812 decision 8): `worktree cleanup-wave` and a half-removed worktree, a folder that still exists with
 * its `.git` entry gone while git still registers it. Before the fix the identity read (`git -C <folder>`) walked up
 * to the main checkout and answered `branch_mismatch`, and a removal that failed after the merge never reached
 * `branch -D`. Every row runs real git in a temp repository and the real executeWorktreeWaveCleanupPlan.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const { gitOrThrow, DEFAULT_GIT_TIMEOUT_MS } = require('./helpers/git-fixture.cjs');
const {
  executeWorktreeWaveCleanupPlan,
  WAVE_CLEANUP_WARNING,
} = require('../gsd-core/bin/lib/worktree-safety.cjs');

const git = (cwd, args) => gitOrThrow(args, { cwd }).trim();

/** An `execGit`-shaped delegate that runs real git, so a test can wrap it. */
function realExecGit(args, opts = {}) {
  const r = runGit(args, { cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeout ?? DEFAULT_GIT_TIMEOUT_MS });
  return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, signal: r.signal, error: null, timedOut: r.timedOut };
}

const canonical = (p) => {
  try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); }
};

describe('#6512 wave cleanup of a half-removed worktree', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length > 0) cleanup(dirs.pop());
  });

  /** A repository whose `.gitignore` hides `.claude/` (and `.env` when `ignoreEnv`). */
  function makeRepo({ ignoreEnv = false } = {}) {
    const repo = canonical(createTempDir('gsd-6512-'));
    dirs.push(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@test.com']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# Test\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), ignoreEnv ? '.claude/\n.env\n' : '.claude/\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'initial commit']);
    return repo;
  }

  /** A harness-style linked worktree with one commit of its own. */
  function addWorktree(repo, hex) {
    const branch = `agent-a${hex}`;
    const rel = `.claude/worktrees/${branch}`;
    fs.mkdirSync(path.join(repo, '.claude', 'worktrees'), { recursive: true });
    git(repo, ['worktree', 'add', '-q', '-b', branch, rel]);
    const wt = path.join(repo, ...rel.split('/'));
    fs.writeFileSync(path.join(wt, `work-${hex}.txt`), `work ${hex}\n`);
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-q', '-m', `work ${hex}`]);
    return { branch, rel, wt, hex };
  }

  /** The state a half-removed worktree is in: its `.git` link is gone, everything else stays. */
  const halfRemove = (w) => cleanup(path.join(w.wt, '.git'));

  function runWave(repo, worktrees, { deps = {}, branchOf = (w) => w.branch, pathOf = (w) => w.rel } = {}) {
    const base = git(repo, ['rev-parse', 'HEAD']);
    const plan = {
      ok: true,
      repoRoot: repo,
      action: 'cleanup_wave',
      discovery: 'manifest',
      reason: 'ok',
      entries: worktrees.map((w) => ({ agent_id: 'a', worktree_path: pathOf(w), branch: branchOf(w), expected_base: base })),
    };
    return executeWorktreeWaveCleanupPlan(plan, { execGit: realExecGit, ...deps });
  }

  function state(repo, w) {
    const branchExists = runGit(['rev-parse', '--verify', '-q', `refs/heads/${w.branch}`], { cwd: repo, timeoutMs: DEFAULT_GIT_TIMEOUT_MS }).exitCode === 0;
    const listed = git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => canonical(l.slice('worktree '.length).trim()));
    const merged = git(repo, ['log', '--merges', '--format=%s']).split('\n').some((s) => s.includes(w.branch));
    return { folder: fs.existsSync(w.wt), branch: branchExists, listed: listed.includes(canonical(w.wt)), merged };
  }

  const codes = (entry) => entry.warnings.map((x) => x.code);

  function assertRemovedAndMerged(repo, w, result, warningCodes) {
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].status, 'merged_removed');
    assert.equal(result.entries[0].reason, 'ok');
    assert.deepEqual(codes(result.entries[0]), warningCodes);
    assert.deepEqual(state(repo, w), { folder: false, branch: false, listed: false, merged: true });
  }

  function assertKept(repo, w, result, reason, { merged }) {
    assert.equal(result.ok, false);
    assert.equal(result.entries[0].status, 'blocked');
    assert.equal(result.entries[0].reason, reason);
    assert.deepEqual(state(repo, w), { folder: true, branch: true, listed: true, merged });
  }

  test('[regression] row 1: a half-removed worktree whose content equals its branch tip is merged and removed', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '1234567');
    halfRemove(w);

    const result = runWave(repo, [w]);

    assertRemovedAndMerged(repo, w, result, [WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE]);
    assert.equal(result.warnings[0].path, w.rel);
    assert.equal(result.warnings[0].branch, w.branch);
    assert.ok('detail' in result.warnings[0], 'the warning carries git\'s prunable reason (null when git gave none)');
  });

  test('[regression] row 2: a `.git` that vanishes just before `worktree remove` takes the same path', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '2234567');
    const harness = (args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') cleanup(path.join(w.wt, '.git'));
      return realExecGit(args, opts);
    };

    const result = runWave(repo, [w], { deps: { execGit: harness } });

    assertRemovedAndMerged(repo, w, result, [WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE]);
  });

  test('[security] row 3: an untracked file is named, and the folder and branch are kept', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '3234567');
    halfRemove(w);
    fs.writeFileSync(path.join(w.wt, 'notes.txt'), 'mine\n');

    const result = runWave(repo, [w]);

    assertKept(repo, w, result, 'worktree_has_work', { merged: true });
    assert.ok(result.entries[0].stderr.includes('notes.txt'), result.entries[0].stderr);
    assert.deepEqual(codes(result.entries[0]), []);
  });

  test('[security] row 4: a modified tracked file is named, and the folder and branch are kept', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '4234567');
    halfRemove(w);
    fs.writeFileSync(path.join(w.wt, `work-${w.hex}.txt`), 'edited\n');

    const result = runWave(repo, [w]);

    assertKept(repo, w, result, 'worktree_has_work', { merged: true });
    assert.ok(result.entries[0].stderr.includes(`work-${w.hex}.txt`), result.entries[0].stderr);
  });

  test('[security] row 5: an ignored `.env` the main checkout lacks is user data and is named', () => {
    const repo = makeRepo({ ignoreEnv: true });
    const w = addWorktree(repo, '5234567');
    halfRemove(w);
    fs.writeFileSync(path.join(w.wt, '.env'), 'SECRET=1\n');

    const result = runWave(repo, [w]);

    assertKept(repo, w, result, 'worktree_has_work', { merged: true });
    assert.ok(result.entries[0].stderr.includes('.env'), result.entries[0].stderr);
  });

  test('[security] row 6: a nested repository keeps the folder and the branch', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '6234567');
    halfRemove(w);
    fs.mkdirSync(path.join(w.wt, 'sub', '.git'), { recursive: true });

    const result = runWave(repo, [w]);

    assertKept(repo, w, result, 'worktree_has_work', { merged: true });
  });

  test('[security] row 7: a registration bound to a different branch is a mismatch and nothing merges', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '7234567');
    git(repo, ['branch', 'agent-a7999999']);
    halfRemove(w);

    const result = runWave(repo, [w], { branchOf: () => 'agent-a7999999' });

    assert.equal(result.ok, false);
    assert.equal(result.entries[0].status, 'blocked');
    assert.equal(result.entries[0].reason, 'branch_mismatch');
    assert.deepEqual(state(repo, w), { folder: true, branch: true, listed: true, merged: false });
  });

  test('[security] row 8: a link to a directory without `.git` is never removed, nor is its target', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '8234567');
    const target = canonical(createTempDir('gsd-6512-target-'));
    dirs.push(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'x\n');
    const linkRel = '.claude/worktrees/agent-a8999999';
    const link = path.join(repo, ...linkRel.split('/'));
    fs.symlinkSync(target, link, 'junction');

    const result = runWave(repo, [w], { pathOf: () => linkRel });

    assert.equal(result.ok, false);
    assert.equal(result.entries[0].status, 'blocked');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'x\n');
    assert.equal(state(repo, w).merged, false);
  });

  test('[security] row 9: a half-removed folder git no longer registers is not identified, and is kept', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '9234567');
    halfRemove(w);
    git(repo, ['worktree', 'prune']);

    const result = runWave(repo, [w]);

    assert.equal(result.ok, false);
    assert.equal(result.entries[0].reason, 'branch_mismatch');
    assert.deepEqual(state(repo, w), { folder: true, branch: true, listed: false, merged: false });
  });

  test('[independence] row 10: a fully present clean worktree is unchanged: merged_removed, no warning', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, 'a234567');

    const result = runWave(repo, [w]);

    assertRemovedAndMerged(repo, w, result, []);
    assert.deepEqual(result.warnings, []);
  });

  test('[independence] row 11: a fully absent worktree is unchanged: merged_removed with accepted_absent_worktree', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, 'b234567');
    cleanup(w.wt);

    const result = runWave(repo, [w]);

    assertRemovedAndMerged(repo, w, result, [WAVE_CLEANUP_WARNING.ACCEPTED_ABSENT_WORKTREE]);
  });

  test('[boundary] row 12: files written moments ago do not keep the folder (no age guard on this path)', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, 'c234567');
    halfRemove(w);
    const now = new Date();
    for (const name of fs.readdirSync(w.wt)) fs.utimesSync(path.join(w.wt, name), now, now);

    const result = runWave(repo, [w], { deps: { nowMs: now.getTime() } });

    assertRemovedAndMerged(repo, w, result, [WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE]);
  });

  test('[independence] row 13: two half-removed entries in one wave both merge (the prune of one keeps the other identified)', () => {
    const repo = makeRepo();
    const a = addWorktree(repo, 'd234567');
    const b = addWorktree(repo, 'e234567');
    halfRemove(a);
    halfRemove(b);

    const result = runWave(repo, [a, b]);

    assert.equal(result.ok, true);
    assert.deepEqual(result.entries.map((e) => [e.branch, e.status]), [[a.branch, 'merged_removed'], [b.branch, 'merged_removed']]);
    assert.deepEqual(state(repo, a), { folder: false, branch: false, listed: false, merged: true });
    assert.deepEqual(state(repo, b), { folder: false, branch: false, listed: false, merged: true });
  });

  test('[boundary] row 14: a removal that fails partway is renamed back, reported, and the branch is kept', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, 'f234567');
    halfRemove(w);
    const failing = () => { throw new Error('EPERM'); };

    const result = runWave(repo, [w], { deps: { removeDir: failing } });

    assertKept(repo, w, result, 'worktree_remove_failed', { merged: true });
    assert.deepEqual(codes(result.entries[0]), []);
    assert.equal(fs.readdirSync(path.join(repo, '.claude', 'worktrees')).some((n) => n.startsWith('.gsd-reap-')), false);
  });

  test('[security] row 15: a registered worktree whose folder cannot be read is not half-removed: blocked as before, nothing merged', (t) => {
    const repo = makeRepo();
    const w = addWorktree(repo, '0f34567');
    fs.chmodSync(w.wt, 0);
    let result = null;
    let unreadable = false;
    try {
      try { fs.readdirSync(w.wt); } catch { unreadable = true; }
      if (unreadable) result = runWave(repo, [w]);
    } finally {
      fs.chmodSync(w.wt, 0o755);
    }
    if (!unreadable) {
      t.skip('this account can read a mode 000 folder (root or a platform without POSIX modes)');
      return;
    }

    assertKept(repo, w, result, 'branch_mismatch', { merged: false });
  });

  test('[security] row 16: a linked `.claude/worktrees` is never followed: the folder and the branch are kept', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '1634567');
    const moved = canonical(createTempDir('gsd-6512-moved-'));
    dirs.push(moved);
    const worktreesDir = path.join(repo, '.claude', 'worktrees');
    fs.renameSync(worktreesDir, path.join(moved, 'worktrees'));
    fs.symlinkSync(path.join(moved, 'worktrees'), worktreesDir, 'junction');
    halfRemove(w);

    const result = runWave(repo, [w]);

    assertKept(repo, w, result, 'worktree_remove_failed', { merged: true });
    assert.equal(fs.existsSync(path.join(moved, 'worktrees', w.branch)), true);
    assert.deepEqual(codes(result.entries[0]), []);
  });

  test('[boundary] row 17: a tracked file deleted in the folder is not work: merged and removed', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '1734567');
    halfRemove(w);
    cleanup(path.join(w.wt, `work-${w.hex}.txt`));

    const result = runWave(repo, [w]);

    assertRemovedAndMerged(repo, w, result, [WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE]);
  });

  for (const held of [49, 50, 51]) {
    test(`[boundary] row 18 (${held} held): untracked files are named up to 50, then counted`, () => {
      const repo = makeRepo();
      const w = addWorktree(repo, `f${held}0000`);
      halfRemove(w);
      for (let i = 0; i < held; i += 1) fs.writeFileSync(path.join(w.wt, `held-${String(i).padStart(3, '0')}.txt`), 'x\n');

      const result = runWave(repo, [w]);

      assertKept(repo, w, result, 'worktree_has_work', { merged: true });
      const stderr = result.entries[0].stderr;
      assert.equal((stderr.match(/held-\d{3}\.txt/g) || []).length, Math.min(held, 50), stderr);
      assert.equal(stderr.includes('+1 more'), held === 51, stderr);
      assert.equal(/\+\d+ more/.test(stderr), held === 51, stderr);
    });
  }

  test('[boundary] row 19: a `.git` lost after the branch read, with the registration gone, is worktree_dirty and nothing merges', () => {
    const repo = makeRepo();
    const w = addWorktree(repo, '1934567');
    const harness = (args, opts) => {
      if (args[0] === 'merge-base') {
        cleanup(path.join(w.wt, '.git'));
        git(repo, ['worktree', 'prune']);
      }
      return realExecGit(args, opts);
    };

    const result = runWave(repo, [w], { deps: { execGit: harness } });

    assert.equal(result.ok, false);
    assert.equal(result.entries[0].status, 'blocked');
    assert.equal(result.entries[0].reason, 'worktree_dirty');
    assert.ok(result.entries[0].stderr.includes('lost its .git entry'), result.entries[0].stderr);
    assert.deepEqual(state(repo, w), { folder: true, branch: true, listed: false, merged: false });
  });

  test('[parity] the half-removed warning code is exported and distinct from every other code', () => {
    const code = WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE;
    assert.equal(typeof code, 'string');
    const others = Object.entries(WAVE_CLEANUP_WARNING).filter(([key]) => key !== 'ACCEPTED_HALF_REMOVED_WORKTREE').map(([, value]) => value);
    assert.equal(others.includes(code), false);
    assert.equal(new Set(Object.values(WAVE_CLEANUP_WARNING)).size, Object.keys(WAVE_CLEANUP_WARNING).length);
  });

  // #7888: a git before 2.36 has no `-z` for `worktree list`.
  const beforeZ = (args, opts) => (args[0] === 'worktree' && args[1] === 'list' && args.includes('-z')
    ? { exitCode: 129, stdout: '', stderr: '', signal: null, error: null, timedOut: false }
    : realExecGit(args, opts));
  const GITS = [['git with -z', realExecGit], ['git before 2.36', beforeZ]];

  /** A folder that holds another repository in place of the worktree, made in the way `kind` names. */
  const FOREIGN = {
    'another repository on the same branch': (w) => {
      fs.mkdirSync(w.wt);
      git(w.wt, ['init', '-q', '-b', w.branch]);
      git(w.wt, ['-c', 'user.name=o', '-c', 'user.email=o@o.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'o']);
    },
    'another repository on another branch': (w) => {
      fs.mkdirSync(w.wt);
      git(w.wt, ['init', '-q', '-b', 'theirs']);
      git(w.wt, ['-c', 'user.name=o', '-c', 'user.email=o@o.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'o']);
    },
    'a linked worktree of another repository': (w) => {
      const other = makeRepo();
      git(other, ['worktree', 'add', '-q', '-b', w.branch, w.wt]);
    },
  };

  for (const [name, execGit] of GITS) {
    const wave = (repo, w) => runWave(repo, [w], { deps: { execGit } });

    test(`[security] a half-removed and a gone worktree are merged and removed, ${name}`, () => {
      for (const [hex, make, code] of [
        ['f134567', halfRemove, WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE],
        ['f234567', (w) => cleanup(w.wt), WAVE_CLEANUP_WARNING.ACCEPTED_ABSENT_WORKTREE],
      ]) {
        const repo = makeRepo();
        const w = addWorktree(repo, hex);
        make(w);
        assertRemovedAndMerged(repo, w, wave(repo, w), [code]);
      }
    });

    test(`[security] a folder whose .git leads elsewhere is not removed, ${name}`, () => {
      for (const [kind, make] of Object.entries(FOREIGN)) {
        const repo = makeRepo();
        const w = addWorktree(repo, 'f334567');
        cleanup(w.wt);
        make(w);
        fs.writeFileSync(path.join(w.wt, 'theirs.txt'), 'theirs\n');

        const result = wave(repo, w);

        assert.equal(result.entries[0].status, 'blocked', kind);
        assert.deepEqual([fs.existsSync(path.join(w.wt, '.git')), fs.readFileSync(path.join(w.wt, 'theirs.txt'), 'utf8')], [true, 'theirs\n'], kind);
        assert.deepEqual({ ...state(repo, w) }, { folder: true, branch: true, listed: true, merged: false }, kind);
      }
    });

    test(`[security] a plain folder with .planning in place of the worktree is kept, ${name}`, () => {
      const repo = makeRepo();
      const w = addWorktree(repo, 'f434567');
      cleanup(w.wt);
      fs.mkdirSync(path.join(w.wt, '.planning'), { recursive: true });
      fs.writeFileSync(path.join(w.wt, '.planning', 'STATE.md'), 'theirs\n');

      assertKept(repo, w, wave(repo, w), 'worktree_has_work', { merged: true });
    });
  }

  // ADR-5812 decision 4: every file under a `.planning/` folder is user data, at any depth.
  test('[security] an ignored sub/.planning file keeps the folder, and a harness copy of it does not', () => {
    const rel = path.join('sub', '.planning', 'STATE.md');
    const put = (root) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'state\n');
    };
    for (const copied of [false, true]) {
      const repo = makeRepo();
      fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.planning/\n');
      const w = addWorktree(repo, 'f534567');
      halfRemove(w);
      put(w.wt);
      if (copied) put(repo);

      const result = runWave(repo, [w]);

      if (copied) {
        assertRemovedAndMerged(repo, w, result, [WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE]);
      } else {
        assertKept(repo, w, result, 'worktree_has_work', { merged: true });
        assert.ok(result.entries[0].stderr.includes('sub/.planning/STATE.md'), result.entries[0].stderr);
      }
    }
  });
});
