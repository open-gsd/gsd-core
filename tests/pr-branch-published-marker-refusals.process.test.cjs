'use strict';

/**
 * #5469 — /gsd-pr-branch repeat publishes, part 4 of 6: dirty-tree refusals, nothing-new-to-publish runs and the printed discard command.
 * Runs the shipped bash blocks against real git fixtures; the shared fixtures are in
 * `tests/helpers/pr-branch-published-fixture.cjs`.
 */

const { describe, test } = require('node:test');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTempDir } = require('./helpers.cjs');
const { git, commitAll, write, commitRound, publish, runSh, mergePr, printedCmd, markerOf, refsOf, onlyRound2, amendedMerged, boundsOf, useRepos } = require('./helpers/pr-branch-published-fixture.cjs');

describe('#5469 pr-branch published marker (real git): refusals', { skip: skipUnless('bash') }, () => {
  const repo = useRepos();

  test('a dirty tree refuses before promoting or dropping the pending build', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    commitRound(dir, 2);
    write(dir, 'code.txt', 'dirty\n');
    const before = refsOf(dir);
    const r = publish(dir);
    assert.notEqual(r.status, 0);
    assert.deepEqual(refsOf(dir), before, 'a refused run changes no ref');
  });

  // The merged leftover would be reset by `checkout -B`, which git refuses while another worktree holds the branch.
  test('a merged leftover -pr checked out in another worktree refuses before any outward step and promotes nothing', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    const wt = createTempDir('gsd-prmarker-wt-');
    repo.keep(wt);
    git(dir, 'worktree', 'add', wt, 'feature-pr');
    commitRound(dir, 2);
    const before = refsOf(dir);
    const r = publish(dir, 'main', { afterPre: 'touch OUTWARD' });
    assert.equal(r.status, 1);
    assert.ok(!fs.existsSync(path.join(dir, 'OUTWARD')), 'refusal must precede handle_sub_repos');
    assert.deepEqual(refsOf(dir), before, 'a refused run changes no ref');
  });

  test('nothing new to publish: the merged build is promoted and the run exits 0', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const tip1 = git(dir, 'rev-parse', 'feature');
    mergePr(dir);
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(markerOf(dir), tip1);
  });

  test('nothing new to publish and a dirty tree: refused, every ref unchanged', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    write(dir, 'code.txt', 'dirty\n');
    const before = refsOf(dir);
    const r = publish(dir);
    assert.notEqual(r.status, 0);
    assert.deepEqual(refsOf(dir), before, 'a refused run changes no ref');
  });

  test('nothing new to publish and an unmerged leftover -pr: refused, every ref unchanged', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const before = refsOf(dir);
    const r = publish(dir);
    assert.notEqual(r.status, 0);
    assert.deepEqual(refsOf(dir), before, 'a refused run changes no ref');
  });

  test('-pr merged as built, then given a commit: the build still counts as published; the menu only offers discarding the branch', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const tip1 = git(dir, 'rev-parse', 'feature');
    mergePr(dir);
    git(dir, 'checkout', '-q', 'feature-pr');
    write(dir, 'extra.txt', 'x\n');
    commitAll(dir, 'chore: extra on -pr');
    git(dir, 'checkout', '-q', 'feature');
    commitRound(dir, 2, 'two.txt');
    const before = refsOf(dir);
    const r = publish(dir);
    assert.notEqual(r.status, 0);
    assert.deepEqual(refsOf(dir), before, 'a refused run changes no ref');
    assert.throws(() => printedCmd(r.stderr, 'published (re-anchor)'), 'the menu offers no re-anchor');
    assert.equal(runSh(printedCmd(r.stderr, 'discard'), dir).status, 0);
    onlyRound2(publish(dir), dir);
    assert.equal(markerOf(dir), tip1);
  });

  test('the git merge proofs run through run-with-timeout (no timeout binary needed)', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    commitRound(dir, 2);
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(boundsOf(dir, 'git', 'merge-base', '--is-ancestor').includes(10), 'git ran bounded');
  });

  test('the printed discard command and a drop verdict forget the same refs', () => {
    const refs = (dir) => git(dir, 'for-each-ref', '--format=%(refname)', 'refs/gsd');
    const dropped = repo();
    commitRound(dropped, 1);
    assert.equal(publish(dropped).status, 0);
    git(dropped, 'branch', '-D', 'feature-pr');
    // afterPre stands in for the outward steps: it records the refs once the preconditions have settled the drop.
    const r = publish(dropped, 'main', { afterPre: "git for-each-ref --format='%(refname)' refs/gsd > .git/after-drop.txt; exit 0" });
    assert.equal(r.status, 0, r.stderr);
    const discarded = repo();
    commitRound(discarded, 1);
    assert.equal(publish(discarded).status, 0);
    const refused = publish(discarded);
    assert.notEqual(refused.status, 0);
    assert.equal(runSh(printedCmd(refused.stderr, 'discard'), discarded).status, 0);
    assert.equal(refs(discarded), fs.readFileSync(path.join(dropped, '.git', 'after-drop.txt'), 'utf-8').trim(), 'both leave the same refs/gsd set');
  });

  test('promote then refuse: an unmerged -pr that lacks the merged built tip leaves refs untouched', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const tip1 = git(dir, 'rev-parse', 'feature');
    mergePr(dir);
    git(dir, 'checkout', '-q', '-b', 'stray', 'main~1');
    write(dir, 'other.txt', 'x\n');
    commitAll(dir, 'chore: stray');
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'branch', '-f', 'feature-pr', 'stray');
    commitRound(dir, 2);
    const before = refsOf(dir);
    const r = publish(dir);
    assert.notEqual(r.status, 0);
    assert.deepEqual(refsOf(dir), before, 'a refused run changes no ref');
    assert.equal(runSh(printedCmd(r.stderr, 'discard'), dir).status, 0);
    assert.equal(git(dir, 'branch', '--list', 'feature-pr').trim(), '', 'the printed discard command removed feature-pr');
    onlyRound2(publish(dir), dir);
    assert.equal(markerOf(dir), tip1);
  });

  for (const [label, edit] of [['conflicting', { file: 'code.txt', text: 'v1-edited-later\n' }], ['non-conflicting', { file: 'other.txt', text: 'x\n' }]]) {
    test(`-pr amended after the build, merged, then a ${label} target edit: refused naming it; the printed re-anchor lets the next run replay only round 2`, () => {
      const { dir, tip1 } = amendedMerged(repo, edit);
      const before = refsOf(dir);
      const r = publish(dir);
      assert.notEqual(r.status, 0);
      assert.deepEqual(refsOf(dir), before, 'a refused run changes nothing');
      assert.equal(runSh(printedCmd(r.stderr, 'published (re-anchor)'), dir).status, 0, 'the printed re-anchor command runs');
      onlyRound2(publish(dir), dir);
      assert.equal(markerOf(dir), tip1);
    });
  }
});
