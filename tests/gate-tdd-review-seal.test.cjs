'use strict';

/**
 * `gate-tdd-review-seal` (#5354): the seal I/O and SUMMARY heuristic split out of the
 * `tdd-review-checkpoint` gate. The seal and `NotEvaluable` behaviour is tested through the gate in
 * gate-tdd-review-checkpoint-hardening.test.cjs; this file tests the module's own helpers.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createTempGitProject, createTempDir, cleanup } = require('./helpers.cjs');
const { git } = require('./helpers/gate-tdd-git.cjs');

const { commitReachability, commitIsGone, planDigest } = require('../gsd-core/bin/lib/gate-tdd-review-seal.cjs');
const { commitHistoryComplete } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { evidenceFound, evidenceUnreadable } = require('../gsd-core/bin/lib/gate-evidence.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

describe('commitReachability', () => {
  test('tells a reachable, an unreachable and a missing commit apart', (t) => {
    const dir = createTempGitProject('gate-5354-reach-');
    t.after(() => cleanup(dir));
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'side');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'side');
    const side = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-');
    assert.equal(commitReachability(resolveProjectContext(dir), base, 'HEAD').value, 'reachable');
    assert.equal(commitReachability(resolveProjectContext(dir), side, 'HEAD').value, 'unreachable');
    assert.equal(commitReachability(resolveProjectContext(dir), 'f'.repeat(40), 'HEAD').value, 'missing');
    assert.equal(commitReachability(resolveProjectContext(dir), '--all', 'HEAD').kind, 'unreadable');
  });
});

/** A `planning.sub_repos` workspace keeps its history in the sub-repos, so completeness and existence are asked of the repos `commitIsAncestor` walks. */
describe('planning.sub_repos workspaces', () => {
  function configure(root, subRepos) {
    fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: subRepos } }));
  }
  const sha = (dir, ref = 'HEAD') => git(dir, 'rev-parse', ref);
  function track(t, dir) {
    t.after(() => cleanup(dir));
    return dir;
  }

  /** `app`: a shallow clone (depth 1, file:// so git honours it) of a two-commit origin; `old` is the commit it cut off. */
  function shallowApp(t, root) {
    const origin = track(t, createTempGitProject('gate-5354-origin-'));
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'old, unlike any commit of the root');
    const old = sha(origin);
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'second');
    git(root, 'clone', '-q', '--depth', '1', pathToFileURL(origin).href, 'app');
    assert.equal(git(path.join(root, 'app'), 'rev-parse', '--is-shallow-repository'), 'true', 'positive control: app is shallow');
    return old;
  }

  test('a shallow sub-repo under a complete root: history is not complete and a commit it cut off is never gone', (t) => {
    const root = track(t, createTempGitProject('gate-5354-subrepo-'));
    configure(root, ['app']);
    const old = shallowApp(t, root);
    assert.equal(git(root, 'rev-parse', '--is-shallow-repository'), 'false', 'positive control: root is complete');
    assert.equal(commitReachability(resolveProjectContext(root), old, 'HEAD').value, 'missing');
    assert.equal(commitHistoryComplete(resolveProjectContext(root)), false);
    assert.equal(commitIsGone(commitReachability(resolveProjectContext(root), old, 'HEAD'), () => commitHistoryComplete(resolveProjectContext(root))), false);
  });

  test('a root that is no repo, with complete sub-repos: a commit no repo has ever seen is missing and not gone', (t) => {
    const root = track(t, createTempDir('gate-5354-norepo-'));
    configure(root, ['app']);
    fs.mkdirSync(path.join(root, 'app'));
    git(path.join(root, 'app'), 'init', '-q');
    git(path.join(root, 'app'), 'commit', '-q', '--allow-empty', '-m', 'first');
    assert.equal(commitHistoryComplete(resolveProjectContext(root)), true);
    assert.equal(commitReachability(resolveProjectContext(root), 'f'.repeat(40), 'HEAD').value, 'missing');
    assert.equal(commitIsGone(commitReachability(resolveProjectContext(root), 'f'.repeat(40), 'HEAD'), () => commitHistoryComplete(resolveProjectContext(root))), false);
  });

  test('a commit only a sub-repo holds is not missing', (t) => {
    const root = track(t, createTempGitProject('gate-5354-known-'));
    configure(root, ['app']);
    fs.mkdirSync(path.join(root, 'app'));
    git(path.join(root, 'app'), 'init', '-q');
    git(path.join(root, 'app'), 'commit', '-q', '--allow-empty', '-m', 'only in app');
    // No repo holds both commits, so the ancestry answer is null; the sub-repo still knows its own commit.
    assert.equal(commitReachability(resolveProjectContext(root), sha(path.join(root, 'app')), sha(root)).kind, 'unreadable');
  });
});

describe('commitIsGone', () => {
  test('reads a reachability answer as squashed only when the commit is gone', () => {
    assert.equal(commitIsGone(evidenceFound('reachable'), () => true), false);
    assert.equal(commitIsGone(evidenceFound('unreachable'), () => true), true);
    assert.equal(commitIsGone(evidenceFound('unreachable'), () => false), false);
    assert.equal(commitIsGone(evidenceFound('missing'), () => true), false);
    assert.equal(commitIsGone(evidenceFound('missing'), () => false), false);
    assert.equal(commitIsGone(evidenceUnreadable('no answer'), () => true), false);
  });
});

describe('planDigest', () => {
  test('a plan checked out with CRLF line endings has the digest of its LF form (Windows autocrlf)', (t) => {
    const dir = createTempDir('gate-plan-digest-');
    t.after(() => cleanup(dir));
    const lf = path.join(dir, 'lf-PLAN.md');
    const crlf = path.join(dir, 'crlf-PLAN.md');
    fs.writeFileSync(lf, '---\ntype: tdd\n---\n# Plan\n');
    fs.writeFileSync(crlf, '---\r\ntype: tdd\r\n---\r\n# Plan\r\n');
    assert.equal(planDigest(lf).kind, 'found');
    assert.deepEqual(planDigest(crlf), planDigest(lf));
    assert.equal(planDigest(path.join(dir, 'absent-PLAN.md')).kind, 'none');
  });
});
