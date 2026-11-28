'use strict';

/**
 * #6878 (Phase 2b-2 of #6044 / epic #4908, ADR-4908 section 3): the worktree and
 * base-branch verbs take the resolved ProjectContext and run git in a named
 * context field instead of a hand-resolved string root.
 *
 * Failing-first: RED while these verbs still accept a string `cwd`.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const worktreeSafety = require(path.join(libDir, 'worktree-safety.cjs'));
const worktreeBaseRef = require(path.join(libDir, 'worktree-base-ref.cjs'));
const gitBaseBranch = require(path.join(libDir, 'git-base-branch.cjs'));
const { resolveProjectContext } = require(path.join(libDir, 'project-context.cjs'));

const GIT_CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6878-gitcfg-'));
const EMPTY_GITCONFIG = path.join(GIT_CFG_DIR, 'gitconfig');
fs.writeFileSync(EMPTY_GITCONFIG, '');
after(() => cleanup(GIT_CFG_DIR));

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'gsd-test',
  GIT_AUTHOR_EMAIL: 'gsd-test@example.invalid',
  GIT_COMMITTER_NAME: 'gsd-test',
  GIT_COMMITTER_EMAIL: 'gsd-test@example.invalid',
};

function git(args, cwd) {
  return gitOrThrow(args, { cwd, env: { ...process.env, ...GIT_ENV }, timeoutMs: GIT_TIMEOUT_MS }).trim();
}

function mkRepo(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6878-')));
  t.after(() => cleanup(dir));
  git(['init', '-q', '-b', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

describe('#6878 the worktree and base-branch verbs take a ProjectContext, not a string root', () => {
  const VERBS = [
    ['cmdWorktreeCleanupWave', worktreeSafety, 'cmdWorktreeCleanupWave', ['--manifest', 'm.json']],
    ['cmdWorktreeCreate', worktreeSafety, 'cmdWorktreeCreate', []],
    ['cmdWorktreeRecordAgent', worktreeSafety, 'cmdWorktreeRecordAgent', []],
    ['cmdWorktreeReapOrphans', worktreeSafety, 'cmdWorktreeReapOrphans', []],
    ['cmdWorktreeWorkerRecord', worktreeSafety, 'cmdWorktreeWorkerRecord', []],
    ['cmdWorktreeWorkerStatus', worktreeSafety, 'cmdWorktreeWorkerStatus', []],
    ['cmdWorktreeWorkerComplete', worktreeSafety, 'cmdWorktreeWorkerComplete', []],
    ['cmdWorktreeBaseCheck', worktreeBaseRef, 'cmdWorktreeBaseCheck', []],
    ['cmdWorktreeSetBaseRef', worktreeBaseRef, 'cmdWorktreeSetBaseRef', []],
    ['cmdGitBaseBranch', gitBaseBranch, 'cmdGitBaseBranch', []],
  ];

  for (const [label, mod, name, args] of VERBS) {
    test(`${label} rejects a string root with a TypeError naming the verb`, (t) => {
      const dir = mkRepo(t);
      assert.throws(
        () => mod[name](dir, args),
        (err) => err instanceof TypeError && err.message.includes(label),
      );
    });

    test(`${label} reaches past the context check when given a resolved ProjectContext`, (t) => {
      const dir = mkRepo(t);
      const ctx = resolveProjectContext(dir);
      try {
        mod[name](ctx, args);
      } catch (err) {
        assert.ok(
          !(err instanceof TypeError && err.message.includes(label)),
          `${label} rejected a resolved ProjectContext: ${err.message}`,
        );
      }
    });
  }
});
