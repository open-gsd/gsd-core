'use strict';

/**
 * #6917 — the cleanup-wave merge reads the PRIMARY checkout's own uncommitted
 * state before asking git to merge into it.
 *
 * Seam: executeWorktreeWaveCleanupPlan (src/worktree-safety.cts), driven against
 * real temp git repos: the primary (repoRoot) plus one executor worktree on a
 * branch.
 *
 * "Byte-identical" means: file bytes, `git ls-files -s`, `git stash list` and
 * `git rev-parse HEAD`, compared before and after the wave runs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const {
  executeWorktreeWaveCleanupPlan,
  createCollisionCheck,
  parsePrimaryStatusZ,
  parseNameStatusZ,
} = require('../gsd-core/bin/lib/worktree-safety.cjs');
const { execGit: realExecGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { routeMergeOutcome } = require('../gsd-core/bin/lib/quick-batch-dispatch.cjs');

const BRANCH = 'worktree-agent-6917';
const BASE_FILES = {
  'README.md': '# Test\n',
  'u.txt': 'unrelated base\n',
  'b.txt': 'branch target base\n',
  'old.txt': 'old base\n',
};

/** One untracked path against one merge-written path, case-sensitive. */
function pathsCollide(untracked, added) {
  return createCollisionCheck([added], false)(untracked);
}

/** True when the temp filesystem treats `x` and `X` as one file. */
function fsIsCaseInsensitive() {
  const dir = createTempDir('pc6917-case-');
  try {
    fs.writeFileSync(path.join(dir, 'x'), '');
    return fs.existsSync(path.join(dir, 'X'));
  } finally {
    cleanup(dir);
  }
}

function git(args, cwd) {
  return gitOrThrow(args, { cwd });
}

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function read(dir, rel) {
  const abs = path.join(dir, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
}

/**
 * Build the primary + one executor worktree.
 *   branchChange(wtDir)    — edits inside the executor worktree; committed on BRANCH
 *   primaryCommit(repoDir) — optional commit on the primary AFTER the fork
 *   primaryDirt(repoDir)   — uncommitted state left in the primary
 *   baseSetup(repoDir)     — optional extra content for the initial commit
 */
function buildFixture(prefix, { branchChange, primaryCommit, primaryDirt, baseFiles, baseSetup, alreadyMerged }) {
  const tmpBase = createTempDir(prefix);
  const repoDir = path.join(tmpBase, 'repo');
  const wtDir = path.join(tmpBase, 'wt');
  fs.mkdirSync(repoDir, { recursive: true });
  git(['init'], repoDir);
  git(['config', 'user.email', 'test@test.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  // git for Windows defaults to autocrlf=true; rows compare the bytes git writes.
  git(['config', 'core.autocrlf', 'false'], repoDir);
  for (const [rel, content] of Object.entries({ ...BASE_FILES, ...(baseFiles || {}) })) write(repoDir, rel, content);
  if (baseSetup) baseSetup(repoDir);
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'initial commit'], repoDir);
  git(['worktree', 'add', wtDir, '-b', BRANCH], repoDir);

  branchChange(wtDir);
  git(['add', '-A'], wtDir);
  git(['commit', '-m', 'executor change'], wtDir);

  if (primaryCommit) {
    primaryCommit(repoDir);
    git(['add', '-A'], repoDir);
    git(['commit', '-m', 'primary change'], repoDir);
  }
  if (alreadyMerged) git(['merge', '--no-edit', BRANCH], repoDir);
  const baseCommit = git(['merge-base', 'HEAD', BRANCH], repoDir).trim();
  if (primaryDirt) primaryDirt(repoDir);
  return { tmpBase, repoDir, wtDir, baseCommit };
}

/** Everything a refused merge must leave alone. */
function snapshot(repoDir, rels) {
  const files = {};
  for (const rel of rels) files[rel] = read(repoDir, rel);
  return {
    files,
    index: git(['ls-files', '-s'], repoDir),
    stash: git(['stash', 'list'], repoDir),
    head: git(['rev-parse', 'HEAD'], repoDir),
  };
}

const FAILED_READ = { exitCode: 128, stdout: '', stderr: 'fatal: injected read failure', signal: null, error: null, timedOut: false };

/**
 * A recording execGit seam over the real one. `failWhen(args)` makes a matching
 * call fail like a broken read; `beforeMerge()` runs just before a `merge` call.
 */
function makeSpy({ failWhen, beforeMerge } = {}) {
  const calls = [];
  const invocations = [];
  const execGit = (args, opts) => {
    calls.push(args);
    invocations.push({ args, opts });
    if (failWhen && failWhen(args)) return FAILED_READ;
    if (beforeMerge && args[0] === 'merge') beforeMerge();
    return realExecGit(args, opts);
  };
  const mergeCalls = () => calls.filter((a) => a[0] === 'merge' && a[1] === BRANCH);
  const writeCalls = () => calls.filter((a) => ['merge', 'stash', 'reset', 'read-tree', 'checkout', 'add', 'update-index'].includes(a[0]));
  return { execGit, calls, invocations, mergeCalls, writeCalls };
}

function runWave(fx, spy) {
  const plan = {
    ok: true,
    repoRoot: fx.repoDir,
    action: 'cleanup_wave',
    discovery: 'manifest',
    entries: [{ agent_id: 'a6917', worktree_path: fx.wtDir, branch: BRANCH, expected_base: fx.baseCommit }],
  };
  return executeWorktreeWaveCleanupPlan(plan, { execGit: spy.execGit });
}

const CLAUSE_STAGED = 'staged changes in the primary checkout';
const CLAUSE_UNSTAGED = 'unstaged changes on paths the branch changes';
const CLAUSE_UNTRACKED = 'untracked files at paths the branch adds';

function assertPrecheckBlock(result, clause, paths) {
  const entry = result.entries[0];
  assert.equal(result.ok, false);
  assert.equal(entry.status, 'blocked', JSON.stringify(entry));
  assert.equal(entry.reason, 'merge_failed', 'AC5: the existing outcome code, no new one');
  assert.ok(entry.stderr.includes(clause), `stderr must name the clause "${clause}": ${entry.stderr}`);
  for (const p of paths) assert.ok(entry.stderr.includes(p), `stderr must name ${p}: ${entry.stderr}`);
  assert.ok(entry.stderr.includes('before git ran'), entry.stderr);
}

function assertUntouched(spy, before, after) {
  assert.deepEqual(after, before, 'primary bytes, index, stash list and HEAD must be identical');
  assert.deepEqual(spy.writeCalls(), [], 'no git write (merge/stash/reset/read-tree/...) may run against the primary');
}

function withFixture(prefix, spec, body) {
  const fx = buildFixture(prefix, spec);
  try {
    body(fx);
  } finally {
    cleanup(fx.tmpBase);
  }
}

describe('#6917 refusal shapes block before git runs', () => {
  test('row 1 (AC1a): a staged change on an UNRELATED path blocks, naming the clause and path; nothing is touched', () => {
    withFixture('pc6917-r1-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => { write(repo, 'u.txt', 'staged edit\n'); git(['add', 'u.txt'], repo); },
    }, (fx) => {
      const rels = ['u.txt', 'b.txt'];
      const before = snapshot(fx.repoDir, rels);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_STAGED}: u.txt`, ['u.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, rels));
      assert.equal(spy.mergeCalls().length, 0, 'git merge must not run');
      assert.equal(before.stash, '', 'fixture sanity: stash list starts empty');
    });
  });

  test('row 2 (AC1b): an unstaged edit on a path the branch changes blocks, naming the clause and path', () => {
    withFixture('pc6917-r2-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => write(repo, 'b.txt', 'local edit\n'),
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['b.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNSTAGED}: b.txt`, ['b.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['b.txt']));
    });
  });

  test('row 3 (AC1b rename): an unstaged edit on the OLD path of a branch rename blocks', () => {
    withFixture('pc6917-r3-', {
      branchChange: (wt) => git(['mv', 'old.txt', 'new.txt'], wt),
      primaryDirt: (repo) => write(repo, 'old.txt', 'local edit of old\n'),
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['old.txt', 'new.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNSTAGED}: old.txt`, ['old.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['old.txt', 'new.txt']));
    });
  });

  test('row 4 (AC1c): an untracked file at a path the branch adds blocks, naming the clause and path', () => {
    withFixture('pc6917-r4-', {
      branchChange: (wt) => write(wt, 'n.txt', 'branch adds n\n'),
      primaryDirt: (repo) => write(repo, 'n.txt', 'untracked n\n'),
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['n.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNTRACKED}: n.txt`, ['n.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['n.txt']));
    });
  });

  test('row 5 (AC1c ancestor, down): an untracked file INSIDE a path the branch adds as a file blocks', () => {
    // The matrix names untracked d/x against an added d/y; git does not refuse
    // that (siblings do not collide — see the guard below). The refusal git does
    // earn is an untracked `d/x` where the branch adds the FILE `d`.
    withFixture('pc6917-r5-', {
      branchChange: (wt) => write(wt, 'd', 'branch adds a file named d\n'),
      primaryDirt: (repo) => write(repo, 'd/x', 'untracked inside d\n'),
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['d/x']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNTRACKED}: d/x`, ['d/x']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['d/x']));
    });
  });

  test('row 5 guard: an untracked d/x beside a branch-added d/y is NOT a collision and merges', () => {
    withFixture('pc6917-r5g-', {
      branchChange: (wt) => write(wt, 'd/y', 'branch adds d/y\n'),
      primaryDirt: (repo) => write(repo, 'd/x', 'untracked sibling\n'),
    }, (fx) => {
      const result = runWave(fx, makeSpy());
      assert.equal(result.entries[0].status, 'merged_removed', JSON.stringify(result.entries[0]));
      assert.equal(read(fx.repoDir, 'd/x'), 'untracked sibling\n');
    });
  });

  test('row 6 (AC1c ancestor, up): an untracked FILE where the branch needs a directory blocks', () => {
    withFixture('pc6917-r6-', {
      branchChange: (wt) => write(wt, 'a/b', 'branch adds a/b\n'),
      primaryDirt: (repo) => write(repo, 'a', 'untracked file a\n'),
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['a']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNTRACKED}: a`, ['a']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['a']));
    });
  });
});

describe('#6917 states git accepts still merge', () => {
  test('row 7 (AC2): unstaged dirt only on a path the branch does not touch merges and keeps the edit', () => {
    withFixture('pc6917-r7-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => write(repo, 'u.txt', 'local edit to u\n'),
    }, (fx) => {
      const result = runWave(fx, makeSpy());
      assert.equal(result.entries[0].status, 'merged_removed', JSON.stringify(result.entries[0]));
      assert.equal(read(fx.repoDir, 'u.txt'), 'local edit to u\n');
      assert.equal(read(fx.repoDir, 'b.txt'), 'branch edit\n');
    });
  });

  test('row 8 (AC2 same-edit): an unstaged edit on a path both sides already changed identically merges', () => {
    withFixture('pc6917-r8-', {
      branchChange: (wt) => { write(wt, 'b.txt', 'same edit\n'); write(wt, 'k.txt', 'branch adds k\n'); },
      primaryCommit: (repo) => write(repo, 'b.txt', 'same edit\n'),
      primaryDirt: (repo) => write(repo, 'b.txt', 'local edit on top\n'),
    }, (fx) => {
      const result = runWave(fx, makeSpy());
      assert.equal(result.entries[0].status, 'merged_removed', JSON.stringify(result.entries[0]));
      assert.equal(read(fx.repoDir, 'b.txt'), 'local edit on top\n');
      assert.equal(read(fx.repoDir, 'k.txt'), 'branch adds k\n');
    });
  });

  test('row 9 (AC2 untracked elsewhere): an untracked file at an unrelated path merges and is kept', () => {
    withFixture('pc6917-r9-', {
      branchChange: (wt) => write(wt, 'n.txt', 'branch adds n\n'),
      primaryDirt: (repo) => write(repo, 'other.txt', 'untracked other\n'),
    }, (fx) => {
      const result = runWave(fx, makeSpy());
      assert.equal(result.entries[0].status, 'merged_removed', JSON.stringify(result.entries[0]));
      assert.equal(read(fx.repoDir, 'other.txt'), 'untracked other\n');
    });
  });

  test('row 15: a clean primary with a conflicting branch reads merge-tree exit 1, finds no dirt, and reaches git unchanged', () => {
    withFixture('pc6917-r15-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch side\n'),
      primaryCommit: (repo) => write(repo, 'b.txt', 'primary side\n'),
    }, (fx) => {
      const spy = makeSpy();
      const result = runWave(fx, spy);
      const entry = result.entries[0];
      assert.equal(entry.status, 'blocked');
      assert.equal(entry.reason, 'merge_failed');
      assert.ok(!entry.stderr.includes('before git ran'), 'the conflict comes from git, not from the pre-check');
      assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
    });
  });
});

describe('#6917 states git accepts that a naive pre-check would block', () => {
  test('row 18: a branch already merged into HEAD (nothing to merge) over a staged change reaches git, which answers "Already up to date"', () => {
    withFixture('pc6917-r18-', {
      branchChange: (wt) => write(wt, 'k.txt', 'branch adds k\n'),
      alreadyMerged: true,
      primaryDirt: (repo) => {
        write(repo, 'u.txt', 'staged edit\n');
        git(['add', 'u.txt'], repo);
      },
    }, (fx) => {
      const spy = makeSpy();
      const entry = runWave(fx, spy).entries[0];
      assert.ok(!String(entry.stderr || '').includes('before git ran'), `must not be pre-check blocked: ${JSON.stringify(entry)}`);
      assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
      assert.equal(read(fx.repoDir, 'u.txt'), 'staged edit\n');
    });
  });

  test('row 19: an unstaged deletion of a path the branch modifies is not refused by git, so it is not blocked', () => {
    withFixture('pc6917-r19-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => fs.unlinkSync(path.join(repo, 'b.txt')),
    }, (fx) => {
      const spy = makeSpy();
      const entry = runWave(fx, spy).entries[0];
      assert.ok(!String(entry.stderr || '').includes('before git ran'), `must not be pre-check blocked: ${JSON.stringify(entry)}`);
      assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
    });
  });
});

/** Leave the primary mid-merge: `u.txt` is unmerged and MERGE_HEAD exists. */
function startConflictedMerge(repo) {
  git(['checkout', '-b', 'side'], repo);
  write(repo, 'u.txt', 'side u\n');
  git(['commit', '-am', 'side change'], repo);
  git(['checkout', '-'], repo);
  write(repo, 'u.txt', 'primary u\n');
  git(['commit', '-am', 'primary u change'], repo);
  assert.equal(realExecGit(['merge', 'side'], { cwd: repo }).exitCode, 1, 'fixture sanity: the side merge conflicts');
}

const CLAUSE_UNMERGED = 'unmerged paths in the primary checkout';

describe('#6917 autostash and an already-merged branch lift only some clauses', () => {
  test('row 27: merge.autostash=true does not lift an untracked file at a path the branch adds', () => {
    withFixture('pc6917-r27-', {
      branchChange: (wt) => write(wt, 'n.txt', 'branch adds n\n'),
      primaryDirt: (repo) => {
        git(['config', 'merge.autostash', 'true'], repo);
        write(repo, 'n.txt', 'untracked n\n');
      },
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['n.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNTRACKED}: n.txt`, ['n.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['n.txt']));
    });
  });

  test('row 28: merge.autostash=true does not lift unmerged paths', () => {
    withFixture('pc6917-r28-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => {
        git(['config', 'merge.autostash', 'true'], repo);
        startConflictedMerge(repo);
      },
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['u.txt', 'b.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNMERGED}: u.txt`, ['u.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['u.txt', 'b.txt']));
    });
  });

  test('row 29: an already-merged branch over staged, unstaged and untracked state is not blocked', () => {
    withFixture('pc6917-r29-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      alreadyMerged: true,
      primaryDirt: (repo) => {
        write(repo, 'u.txt', 'staged edit\n');
        git(['add', 'u.txt'], repo);
        write(repo, 'b.txt', 'unstaged edit\n');
        write(repo, 'other.txt', 'untracked other\n');
      },
    }, (fx) => {
      const spy = makeSpy();
      const entry = runWave(fx, spy).entries[0];
      assert.equal(entry.status, 'merged_removed', JSON.stringify(entry));
      assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
      assert.equal(read(fx.repoDir, 'u.txt'), 'staged edit\n');
      assert.equal(read(fx.repoDir, 'b.txt'), 'unstaged edit\n');
      assert.equal(read(fx.repoDir, 'other.txt'), 'untracked other\n');
    });
  });

  test('row 30: an already-merged branch does not lift unmerged paths', () => {
    withFixture('pc6917-r30-', {
      branchChange: (wt) => write(wt, 'k.txt', 'branch adds k\n'),
      alreadyMerged: true,
      primaryDirt: startConflictedMerge,
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['u.txt', 'k.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNMERGED}: u.txt`, ['u.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['u.txt', 'k.txt']));
    });
  });
});

describe('#6917 status parse edge cases', () => {
  test('row 20: a first record " M" whose path starts with a space is unstaged and names the exact path', { skip: process.platform === 'win32' }, () => {
    withFixture('pc6917-r20-', {
      baseFiles: { ' lead.txt': 'lead base\n' },
      branchChange: (wt) => write(wt, ' lead.txt', 'branch edit\n'),
      primaryDirt: (repo) => write(repo, ' lead.txt', 'local edit\n'),
    }, (fx) => {
      const entry = runWave(fx, makeSpy()).entries[0];
      assert.ok(entry.stderr.includes(`${CLAUSE_UNSTAGED}:  lead.txt`), entry.stderr);
      assert.ok(!entry.stderr.includes(CLAUSE_STAGED), `must not be classified staged: ${entry.stderr}`);
    });
  });

  test('row 21 (case-insensitive FS only): untracked N.txt against a branch-added n.txt blocks when core.ignorecase is yes', { skip: !fsIsCaseInsensitive() && 'filesystem is case-sensitive: git merges N.txt and n.txt as two files, so there is nothing to refuse' }, () => {
    withFixture('pc6917-r21-', {
      branchChange: (wt) => write(wt, 'n.txt', 'branch adds n\n'),
      primaryDirt: (repo) => {
        write(repo, 'N.txt', 'untracked N\n');
        git(['config', 'core.ignorecase', 'yes'], repo);
      },
    }, (fx) => {
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNTRACKED}: N.txt`, ['N.txt']);
      assert.equal(spy.mergeCalls().length, 0, 'git merge must not run');
    });
  });

  test('row 21b: merge.autostash=true with a staged change on another path is not blocked by the pre-check (git autostashes and merges)', () => {
    withFixture('pc6917-r21b-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => {
        write(repo, 'u.txt', 'staged edit\n');
        git(['add', 'u.txt'], repo);
        git(['config', 'merge.autostash', 'yes'], repo);
      },
    }, (fx) => {
      const spy = makeSpy();
      const entry = runWave(fx, spy).entries[0];
      assert.ok(!String(entry.stderr || '').includes('before git ran'), `must not be pre-check blocked: ${JSON.stringify(entry)}`);
      assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
    });
  });

  test('row 22 (0xdhx): the primary renamed a file after the fork; an unstaged edit on the new name blocks as git does', () => {
    withFixture('pc6917-r22-', {
      baseFiles: { 'old.txt': 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n' },
      branchChange: (wt) => write(wt, 'old.txt', 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nBRANCH\n'),
      primaryCommit: (repo) => git(['mv', 'old.txt', 'new.txt'], repo),
      primaryDirt: (repo) => write(repo, 'new.txt', 'LOCAL\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n'),
    }, (fx) => {
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNSTAGED}: new.txt`, ['new.txt']);
      assert.equal(spy.mergeCalls().length, 0, 'git merge must not run');
    });
  });
});

describe('#6917 AC3: the lock lost during git rollback cannot cost the primary its edits', () => {
  // Issue #6917's technique: a private GIT_EXEC_PATH whose `git` takes index.lock
  // as soon as git's internal `stash apply` finishes its `apply --cached` step,
  // standing in for a concurrent git process during the merge rollback. On the
  // pre-fix code git runs the merge, refuses it, resets every dirty tracked file
  // (`read-tree --reset -u HEAD`) and then loses the lock: unrelated unstaged
  // edits are left at HEAD. With the pre-check the merge never starts.
  const coreGit = (() => {
    try {
      const dir = gitOrThrow(['--exec-path'], { cwd: __dirname }).trim();
      return fs.existsSync(path.join(dir, 'git')) ? dir : null;
    } catch {
      return null;
    }
  })();
  const skipLockWrapper = process.platform === 'win32' || coreGit === null;

  test('row 10: a lock lost during git rollback cannot reset unrelated unstaged edits (fails on the pre-fix code)', { skip: skipLockWrapper }, () => {
    withFixture('pc6917-r10-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => {
        write(repo, 'u.txt', 'unrelated unstaged work\n');
        write(repo, 'old.txt', 'staged work\n');
        git(['add', 'old.txt'], repo);
      },
    }, (fx) => {
      const execDir = path.join(fx.tmpBase, 'exec');
      fs.mkdirSync(execDir, { recursive: true });
      for (const name of fs.readdirSync(coreGit)) {
        if (name !== 'git') fs.symlinkSync(path.join(coreGit, name), path.join(execDir, name));
      }
      const wrapper = path.join(execDir, 'git');
      fs.writeFileSync(wrapper, [
        '#!/bin/sh',
        'if [ "$1" = apply ] && [ "$2" = --cached ]; then',
        `  "${coreGit}/git" "$@"; rc=$?`,
        `  : > "$("${coreGit}/git" rev-parse --git-dir)/index.lock"`,
        '  exit $rc',
        'fi',
        `exec "${coreGit}/git" "$@"`,
        '',
      ].join('\n'));
      fs.chmodSync(wrapper, 0o755);

      const rels = ['u.txt', 'old.txt'];
      const before = snapshot(fx.repoDir, rels);
      const lock = path.join(fx.repoDir, '.git', 'index.lock');
      const spy = makeSpy();
      const priorExecPath = process.env.GIT_EXEC_PATH;
      process.env.GIT_EXEC_PATH = execDir;
      let result;
      try {
        result = runWave(fx, spy);
      } finally {
        if (priorExecPath === undefined) delete process.env.GIT_EXEC_PATH;
        else process.env.GIT_EXEC_PATH = priorExecPath;
        if (fs.existsSync(lock)) fs.unlinkSync(lock);
      }
      assert.equal(result.entries[0].status, 'blocked');
      assert.equal(spy.mergeCalls().length, 0, 'the merge never starts, so there is no rollback to lose the lock in');
      assert.equal(read(fx.repoDir, 'u.txt'), 'unrelated unstaged work\n', 'the unrelated unstaged edit is not reset to HEAD');
      assert.deepEqual(snapshot(fx.repoDir, rels), before);
    });
  });
});

describe('#6917 AC4: a failed pre-check read falls through to the merge', () => {
  test('row 11: merge-tree failing (exit 128) does not block; git runs and refuses as it does today', () => {
    withFixture('pc6917-r11-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => write(repo, 'b.txt', 'local edit\n'),
    }, (fx) => {
      const spy = makeSpy({ failWhen: (args) => args[0] === 'merge-tree' });
      const result = runWave(fx, spy);
      const entry = result.entries[0];
      assert.equal(entry.status, 'blocked');
      assert.equal(entry.reason, 'merge_failed');
      assert.ok(!entry.stderr.includes('before git ran'), entry.stderr);
      assert.equal(spy.mergeCalls().length, 1, 'the merge ran');
    });
  });

  test('row 12: the primary status read failing does not block; git runs and refuses as it does today', () => {
    withFixture('pc6917-r12-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => write(repo, 'b.txt', 'local edit\n'),
    }, (fx) => {
      const spy = makeSpy({ failWhen: (args) => args[0] === 'status' && args.includes('--porcelain=v2') });
      const result = runWave(fx, spy);
      const entry = result.entries[0];
      assert.equal(entry.status, 'blocked');
      assert.equal(entry.reason, 'merge_failed');
      assert.ok(!entry.stderr.includes('before git ran'), entry.stderr);
      assert.equal(spy.mergeCalls().length, 1, 'the merge ran');
    });
  });
});

describe('#6917 AC5: no consumer sees a new outcome code', () => {
  test('row 13: every pre-check block carries exactly merge_failed and routes as before', () => {
    const shapes = [
      { prefix: 'pc6917-r13a-', branchChange: (wt) => write(wt, 'b.txt', 'x\n'), primaryDirt: (r) => { write(r, 'u.txt', 's\n'); git(['add', 'u.txt'], r); } },
      { prefix: 'pc6917-r13b-', branchChange: (wt) => write(wt, 'b.txt', 'x\n'), primaryDirt: (r) => write(r, 'b.txt', 'local\n') },
      { prefix: 'pc6917-r13c-', branchChange: (wt) => write(wt, 'n.txt', 'x\n'), primaryDirt: (r) => write(r, 'n.txt', 'local\n') },
    ];
    for (const shape of shapes) {
      withFixture(shape.prefix, shape, (fx) => {
        const spy = makeSpy();
        const entry = runWave(fx, spy).entries[0];
        assert.equal(spy.mergeCalls().length, 0, 'git merge did not run');
        assert.equal(entry.reason, 'merge_failed');
        const routing = routeMergeOutcome({ kind: entry.reason, detail: entry.stderr });
        assert.equal(routing.action, 'fail');
        assert.equal(routing.preserveWorktree, true);
        assert.ok(fs.existsSync(fx.wtDir), 'the executor worktree is preserved');
      });
    }
  });
});

describe('#6917 shapes git merges are not blocked', () => {
  const BUMPED = '1'.repeat(40);
  const addSubmodule = (repo) => {
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    git(['init'], sub);
    git(['config', 'user.email', 'test@test.com'], sub);
    git(['config', 'user.name', 'Test'], sub);
    git(['config', 'commit.gpgsign', 'false'], sub);
    git(['config', 'core.autocrlf', 'false'], sub);
    write(sub, 's.txt', 'sub base\n');
    git(['add', '-A'], sub);
    git(['commit', '-m', 'sub initial'], sub);
  };
  const shapes = [
    { name: 'dirty content', dirt: (sub) => write(sub, 's.txt', 'sub dirty\n') },
    { name: 'untracked content', dirt: (sub) => write(sub, 'extra.txt', 'untracked\n') },
    { name: 'new commits', dirt: (sub) => { write(sub, 's.txt', 'sub next\n'); git(['commit', '-am', 'sub next'], sub); } },
  ];
  for (const { name, dirt } of shapes) {
    test(`row 31: a submodule with ${name} on a pointer the branch bumps does not block; git merges`, () => {
      withFixture('pc6917-r31-', {
        baseSetup: addSubmodule,
        branchChange: (wt) => git(['update-index', '--cacheinfo', `160000,${BUMPED},sub`], wt),
        primaryDirt: (repo) => dirt(path.join(repo, 'sub')),
      }, (fx) => {
        const spy = makeSpy();
        const entry = runWave(fx, spy).entries[0];
        assert.ok(!String(entry.stderr || '').includes('before git ran'), JSON.stringify(entry));
        assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
        assert.ok(git(['ls-tree', 'HEAD', 'sub'], fx.repoDir).includes(BUMPED), 'git performed the merge');
      });
    });
  }

  test('row 32: branch.<current>.mergeOptions --autostash with a staged change does not block; git merges', () => {
    withFixture('pc6917-r32-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => {
        write(repo, 'u.txt', 'staged edit\n');
        git(['add', 'u.txt'], repo);
        const current = git(['symbolic-ref', '--short', 'HEAD'], repo).trim();
        git(['config', `branch.${current}.mergeOptions`, '--autostash'], repo);
      },
    }, (fx) => {
      const spy = makeSpy();
      const entry = runWave(fx, spy).entries[0];
      assert.ok(!String(entry.stderr || '').includes('before git ran'), JSON.stringify(entry));
      assert.equal(spy.mergeCalls().length, 1, 'git merge ran');
      assert.equal(read(fx.repoDir, 'b.txt'), 'branch edit\n', 'git performed the merge');
    });
  });
});

describe('#6917 reads that must not silently skip the pre-check', () => {
  test('row 33: a stash header under status.showStash=true does not disable the pre-check', () => {
    withFixture('pc6917-r33-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => {
        write(repo, 'u.txt', 'stashed\n');
        git(['stash', 'push'], repo);
        git(['config', 'status.showStash', 'true'], repo);
        write(repo, 'b.txt', 'local edit\n');
      },
    }, (fx) => {
      const before = snapshot(fx.repoDir, ['b.txt']);
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNSTAGED}: b.txt`, ['b.txt']);
      assertUntouched(spy, before, snapshot(fx.repoDir, ['b.txt']));
    });
  });

  test('row 34: the primary status read carries a buffer large enough for big untracked trees', () => {
    withFixture('pc6917-r34-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
    }, (fx) => {
      const spy = makeSpy();
      runWave(fx, spy);
      const status = spy.invocations.find((c) => c.args[0] === 'status' && c.args.includes('--porcelain=v2'));
      assert.ok(status, 'the pre-check read the primary status');
      assert.ok(status.opts.maxBuffer >= 16 * 1024 * 1024, `maxBuffer: ${status.opts.maxBuffer}`);
    });
  });
});

describe('#6917 porcelain parse', () => {
  test('row 14: a first record whose XY is " M" (leading space, eaten by the trimming seam) is unstaged, not staged', () => {
    withFixture('pc6917-r14-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => write(repo, 'b.txt', 'local edit\n'),
    }, (fx) => {
      // b.txt is the ONLY record, so it is the first record and the one the seam trims.
      const result = runWave(fx, makeSpy());
      const entry = result.entries[0];
      assert.ok(entry.stderr.includes(`${CLAUSE_UNSTAGED}: b.txt`), entry.stderr);
      assert.ok(!entry.stderr.includes(CLAUSE_STAGED), `must not be classified staged: ${entry.stderr}`);
    });
  });
});

describe('#6917 pathsCollide', () => {
  test('row 16: depth limit-1 / limit / limit+1 collide iff ancestor-or-equal', () => {
    const added = 'a/b/c';
    assert.equal(pathsCollide('a/b', added), true, 'depth limit-1 (ancestor)');
    assert.equal(pathsCollide('a/b/c', added), true, 'depth limit (equal)');
    assert.equal(pathsCollide('a/b/c/d', added), true, 'depth limit+1 (descendant)');
    assert.equal(pathsCollide('a', added), true, 'a distant ancestor');
    assert.equal(pathsCollide('a/b/x', added), false, 'same depth, different leaf');
    assert.equal(pathsCollide('a/b/cx', added), false, 'a string prefix is not a path ancestor');
    assert.equal(pathsCollide('a/bc', added), false, 'a segment prefix is not a path ancestor');
    assert.equal(pathsCollide('a/b/x/d', added), false, 'a deeper path on a sibling branch');
  });

  test('row 17: pathsCollide equals a brute-force segment-prefix oracle', () => {
    const segment = fc.constantFrom('a', 'b', 'ab', 'a.b');
    const pathArb = fc.array(segment, { minLength: 1, maxLength: 4 });
    const isPrefix = (p, q) => p.length <= q.length && p.every((s, i) => s === q[i]);
    fc.assert(fc.property(pathArb, pathArb, (u, a) => {
      const oracle = isPrefix(u, a) || isPrefix(a, u);
      return pathsCollide(u.join('/'), a.join('/')) === oracle;
    }));
  });

  test('row 23: createCollisionCheck over many merge paths equals the pairwise oracle, case-folded when asked', () => {
    const segment = fc.constantFrom('a', 'B', 'ab', 'A.b');
    const pathArb = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join('/'));
    fc.assert(fc.property(pathArb, fc.array(pathArb, { maxLength: 6 }), fc.boolean(), (u, added, fold) => {
      const norm = (p) => (fold ? p.toLowerCase() : p);
      const oracle = added.some((a) => pathsCollide(norm(u), norm(a)));
      return createCollisionCheck(added, fold)(u) === oracle;
    }));
  });

  test('row 23b: case folding treats a word-final capital sigma as the lowercase sigma (ΑΣ vs ασ)', () => {
    assert.equal(createCollisionCheck(['ασ'], true)('ΑΣ'), true, 'folded: final ς meets σ');
    assert.equal(createCollisionCheck(['ΑΣ'], true)('ασ'), true, 'folded, reversed');
    assert.equal(createCollisionCheck(['ασ'], false)('ΑΣ'), false, 'not folded: distinct paths');
  });
});

describe('#6917 -z parsers survive the trimming seam', () => {
  // Paths with a leading space, a newline, quotes and backslashes: everything -z
  // exists to carry. Never a NUL (the record terminator).
  const pathArb = fc
    .array(fc.constantFrom(' ', '\n', '"', "'", '\\', 'a', 'b', '.', '/', 'é'), { minLength: 1, maxLength: 8 })
    .map((chars) => chars.join(''))
    .filter((p) => !p.startsWith('/') && !p.endsWith('/') && !p.includes('//'));
  const xyArb = fc.constantFrom('.M', 'M.', 'MM', '.D', 'D.', 'A.', 'AM', '.T');
  const hash = '0'.repeat(40);
  const trimmed = (s) => s.trim(); // what the execGit seam does to stdout

  test('row 24: parsePrimaryStatusZ round-trips v2 records (ordinary, rename, unmerged, untracked) through the trim', () => {
    const recordArb = fc.oneof(
      fc.record({ kind: fc.constant('1'), xy: xyArb, p: pathArb }),
      fc.record({ kind: fc.constant('2'), xy: fc.constantFrom('R.', '.R'), p: pathArb, orig: pathArb }),
      fc.record({ kind: fc.constant('u'), xy: fc.constantFrom('UU', 'AA', 'DU'), p: pathArb }),
      fc.record({ kind: fc.constant('?'), p: pathArb }),
    );
    fc.assert(fc.property(fc.array(recordArb, { minLength: 1, maxLength: 5 }), (recs) => {
      const stdout = recs.map((r) => {
        if (r.kind === '1') return `1 ${r.xy} N... 100644 100644 100644 ${hash} ${hash} ${r.p}\0`;
        if (r.kind === '2') return `2 ${r.xy} N... 100644 100644 100644 ${hash} ${hash} R100 ${r.p}\0${r.orig}\0`;
        if (r.kind === 'u') return `u ${r.xy} N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} ${r.p}\0`;
        return `? ${r.p}\0`;
      }).join('');
      const parsed = parsePrimaryStatusZ(trimmed(stdout));
      const expected = recs.map((r) => ({
        xy: r.kind === '?' ? '??' : r.xy.replace(/\./g, ' '),
        path: r.p,
      }));
      assert.deepEqual(parsed, expected);
    }));
  });

  test('row 25: parsePrimaryStatusZ rejects a record that is not v2-shaped', () => {
    assert.equal(parsePrimaryStatusZ(' M a.txt\0'), null);
    assert.equal(parsePrimaryStatusZ('1 .M N... 100644\0'), null);
    assert.deepEqual(parsePrimaryStatusZ(''), []);
  });

  test('row 26: parseNameStatusZ round-trips status/path pairs through the trim and rejects an odd token count', () => {
    const pairArb = fc.record({ s: fc.constantFrom('A', 'M', 'D', 'T'), p: pathArb });
    fc.assert(fc.property(fc.array(pairArb, { minLength: 1, maxLength: 6 }), (pairs) => {
      const stdout = pairs.map((x) => `${x.s}\0${x.p}\0`).join('');
      assert.deepEqual(parseNameStatusZ(trimmed(stdout)), pairs.map((x) => x.p));
    }));
    assert.equal(parseNameStatusZ('M\0a\0D\0'), null);
    assert.equal(parseNameStatusZ('M\0\0'), null);
  });
});

describe('#6917 the current branch\'s merge options are read exactly', () => {
  const stageUnrelated = (repo) => {
    write(repo, 'u.txt', 'staged edit\n');
    git(['add', 'u.txt'], repo);
  };
  const currentBranch = (repo) => git(['symbolic-ref', '--short', 'HEAD'], repo).trim();
  const setOptions = (repo, value) => git(['config', `branch.${currentBranch(repo)}.mergeOptions`, value], repo);

  function run(prefix, primaryDirt) {
    let out;
    withFixture(prefix, {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt,
    }, (fx) => {
      const spy = makeSpy();
      const result = runWave(fx, spy);
      out = { result, mergeCalls: spy.mergeCalls().length, stderr: String(result.entries[0].stderr || '') };
    });
    return out;
  }

  function assertBlocked({ result, mergeCalls }) {
    assertPrecheckBlock(result, `${CLAUSE_STAGED}: u.txt`, ['u.txt']);
    assert.equal(mergeCalls, 0, 'git merge must not run');
  }

  function assertReachesGit({ mergeCalls, stderr }) {
    assert.ok(!stderr.includes('before git ran'), stderr);
    assert.equal(mergeCalls, 1, 'git merge ran');
  }

  test('row 35: --no-autostash in mergeOptions wins over merge.autostash=true', () => {
    assertBlocked(run('pc6917-r35-', (repo) => {
      git(['config', 'merge.autostash', 'true'], repo);
      setOptions(repo, '--no-autostash');
      stageUnrelated(repo);
    }));
  });

  test('row 36: the last of --autostash / --no-autostash wins', () => {
    assertBlocked(run('pc6917-r36a-', (repo) => {
      setOptions(repo, '--autostash --no-autostash');
      stageUnrelated(repo);
    }));
    assertReachesGit(run('pc6917-r36b-', (repo) => {
      setOptions(repo, '--no-autostash --autostash');
      stageUnrelated(repo);
    }));
  });

  test('row 37: a tag named like the current branch does not hide its mergeOptions', () => {
    assertReachesGit(run('pc6917-r37-', (repo) => {
      setOptions(repo, '--autostash');
      git(['tag', currentBranch(repo)], repo);
      stageUnrelated(repo);
    }));
  });

  test('row 38: a detached HEAD reads branch.HEAD.mergeoptions', () => {
    assertReachesGit(run('pc6917-r38-', (repo) => {
      git(['config', 'branch.HEAD.mergeOptions', '--autostash'], repo);
      git(['checkout', '--detach'], repo);
      stageUnrelated(repo);
    }));
  });

  for (const options of ['"--autostash"', '--auto\\stash', '-s ours', '-Xtheirs', '--strategy=ort', '--strategy-option theirs', '--autost', '--no-autost', '--au']) {
    test(`row 39: mergeOptions ${options} is not modelled, so the pre-check steps aside`, () => {
      assertReachesGit(run('pc6917-r39-', (repo) => {
        setOptions(repo, options);
        stageUnrelated(repo);
      }));
    });
  }

  test('row 40: other merge options are ignored', () => {
    assertBlocked(run('pc6917-r40-', (repo) => {
      setOptions(repo, '--no-edit --no-ff --stat');
      stageUnrelated(repo);
    }));
  });

  test('row 41: a tracked file replaced by a nested repository is still refused', () => {
    withFixture('pc6917-r41-', {
      branchChange: (wt) => write(wt, 'b.txt', 'branch edit\n'),
      primaryDirt: (repo) => {
        const nested = path.join(repo, 'b.txt');
        fs.unlinkSync(nested);
        fs.mkdirSync(nested);
        git(['init'], nested);
        git(['config', 'user.email', 'test@test.com'], nested);
        git(['config', 'user.name', 'Test'], nested);
        git(['config', 'commit.gpgsign', 'false'], nested);
        git(['config', 'core.autocrlf', 'false'], nested);
        write(nested, 'k', 'k\n');
        git(['add', '-A'], nested);
        git(['commit', '-m', 'nested'], nested);
      },
    }, (fx) => {
      const spy = makeSpy();
      const result = runWave(fx, spy);
      assertPrecheckBlock(result, `${CLAUSE_UNSTAGED}: b.txt`, ['b.txt']);
      assert.equal(spy.mergeCalls().length, 0, 'git merge must not run');
    });
  });
});
