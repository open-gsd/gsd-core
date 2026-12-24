'use strict';

/**
 * #5469 — /gsd-pr-branch repeat publishes, part 6 of 6: the fail-closed paths: failed or timed-out git calls, config-only commits and cut-short lists.
 * Runs the shipped bash blocks against real git fixtures; the shared fixtures are in
 * `tests/helpers/pr-branch-published-fixture.cjs`.
 */

const { describe, test } = require('node:test');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { refOf, readWorkflowText, extractBashBlockContaining, extractPickLoop, extractDeclarationLines, PRECONDITIONS_MARKER } = require('./helpers/pr-branch-filter.cjs');
const { MARKER, printedCmd, lookupHelperLines, git, commitAll, write, commitRound, publish, runSh, mergePr, probePrMerged, replayed, markerOf, pendingOf, builtOf, refsOf, changed, squashMerge, ghPrelude, publishedWhileMainMoves, noRefs, useRepos } = require('./helpers/pr-branch-published-fixture.cjs');

describe('#5469 pr-branch published marker (real git): failures', { skip: skipUnless('bash') }, () => {
  const repo = useRepos();

  // Root files named like the matcher's old section markers.
  test('files named L, R, D, F, P and `commit <sha>` do not shift the matcher sections', () => {
    const dir = repo();
    for (const f of ['L', 'R', 'D', 'F', 'P', `commit ${'a'.repeat(40)}`]) write(dir, f, `${f}\n`);
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const prelude = ghPrelude(repo, builtOf(dir));
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'other.txt', 'x\n');
    commitAll(dir, 'chore: unrelated');
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'rebase', '-q', 'main');
    commitRound(dir, 2, 'two.txt');
    const r = publish(dir, 'main', { prelude });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(changed(dir), ['r2.txt', 'two.txt']);
  });

  // The published tip was a merge, and the merge was redone, so no non-merge commit is left on the marker side.
  test('marker side made only of a merge: the target is the base', () => {
    const dir = repo();
    commitRound(dir, 1);
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'other.txt', 'x\n');
    commitAll(dir, 'chore: unrelated');
    const o = git(dir, 'rev-parse', 'main');
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'merge main', o);
    assert.equal(publish(dir).status, 0);
    const tip1 = git(dir, 'rev-parse', 'feature');
    mergePr(dir);
    git(dir, 'reset', '-q', '--hard', 'HEAD~1');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'merge main again', o);
    commitRound(dir, 2, 'two.txt');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(replayed(dir), ['r2.txt']);
    assert.equal(markerOf(dir), tip1);
  });

  // The gh proof needs the exact sha, not a line that only contains it.
  test('gh reporting a longer sha that starts with the built tip does not prove the merge', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const pendingBefore = pendingOf(dir);
    squashMerge(dir, { later: true, deletePr: true });
    commitRound(dir, 2, 'two.txt');
    const r = publish(dir, 'main', { prelude: ghPrelude(repo, `${builtOf(dir)}0`) });
    assert.equal(r.status, 1, r.stderr);
    assert.ok(fs.existsSync(path.join(dir, '.git', 'gh-called')), 'gh was queried');
    assert.equal(markerOf(dir), '');
    assert.notEqual(pendingOf(dir), pendingBefore, 'the old pending build was dropped');
  });

  // The squash merge was edited later, so only gh could prove it; a gh that fails (timeout, auth, offline) proves nothing either way.
  test('a failing gh executable is a failed lookup: the run stops and the pending refs survive', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const before = refsOf(dir);
    squashMerge(dir, { later: true, deletePr: true });
    commitRound(dir, 2, 'two.txt');
    const r = publish(dir, 'main', { prelude: ghPrelude(repo, builtOf(dir), 'main', 1) });
    assert.equal(r.status, 1, r.stderr);
    assert.ok(fs.existsSync(path.join(dir, '.git', 'gh-called')), 'gh was queried');
    assert.deepEqual(refsOf(dir).slice(0, 3), before.slice(0, 3));
    assert.equal(runSh(printedCmd(r.stderr, 'discard'), dir).status, 0, 'the printed discard command runs as one command');
    assert.equal(pendingOf(dir), '', 'it forgets the pending build');
  });

  test('a run that skips the published-state template stops instead of falling back to the target', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const before = refsOf(dir);
    commitRound(dir, 2, 'two.txt');
    assert.equal(publish(dir, 'main', { skipTemplate: true }).status, 1);
    assert.deepEqual(refsOf(dir), before);
  });

  // A pending build at or behind a marker that the user re-anchored by hand is stale: it moves neither the marker nor the base.
  test('a stale pending build behind a hand-set marker neither moves the marker back nor replays its rounds', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    commitRound(dir, 2, 'two.txt');
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    commitRound(dir, 3, 'three.txt');
    const tip3 = git(dir, 'rev-parse', 'feature');
    git(dir, 'update-ref', MARKER, tip3);
    commitRound(dir, 4, 'four.txt');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(markerOf(dir), tip3);
    assert.deepEqual(replayed(dir), ['r4.txt']);
  });

  test('an unmerged pending build behind a hand-set marker leaves the marker in place and replays only the new commit', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    git(dir, 'branch', '-D', 'feature-pr');
    const handSet = git(dir, 'rev-parse', 'feature');
    git(dir, 'update-ref', MARKER, handSet);
    commitRound(dir, 2, 'two.txt');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(markerOf(dir), handSet);
    assert.deepEqual(replayed(dir), ['r2.txt']);
  });

  // gh that always fails (a non-GitHub remote, not signed in) must not trap the user: the printed command clears the state.
  test('with a failing gh and an unmerged -pr, the printed discard command lets the next run publish', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    commitRound(dir, 2, 'two.txt');
    const failing = () => ({ prelude: ghPrelude(repo, builtOf(dir), 'main', 1) });
    const r = publish(dir, 'main', failing());
    assert.equal(r.status, 1, r.stderr);
    assert.equal(runSh(printedCmd(r.stderr, 'discard'), dir).status, 0);
    const again = publish(dir, 'main', { prelude: ghPrelude(repo, git(dir, 'rev-parse', 'feature'), 'main', 1) });
    assert.equal(again.status, 0, again.stderr);
  });

  // An unpublished commit whose committer date is older than the rebased published copy; only --topo-order keeps the order.
  test('rebased branch with a clock-skewed unpublished commit on top: the published copy is still the base', () => {
    const { dir, prelude } = publishedWhileMainMoves(repo);
    git(dir, 'rebase', '-q', 'main');
    write(dir, 'u.txt', 'u\n');
    git(dir, 'add', '-A');
    const c = runSh("GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' git commit -q -m 'feat: unpublished'", dir);
    assert.equal(c.status, 0, c.stderr);
    const r = publish(dir, 'main', { prelude });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(changed(dir), ['u.txt']);
  });

  // `_to` takes its bound from the call site, never from a TO the user exported.
  test('an exported TO neither breaks nor removes the bound of a git call', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { prelude: 'export TO=abc; gh() { return 1; }' });
    assert.equal(r.status, 0, r.stderr);
    const bounds = splitLines(fs.readFileSync(path.join(dir, '.git', 'rwt.bound'), 'utf8')).filter(Boolean);
    assert.ok(bounds.length > 0);
    for (const b of bounds) assert.ok([10, 60].includes(Number(b)), `unexpected bound ${b}`);
  });

  // A merged -pr reset to the target holds no built tip; the marker stays at the promoted tip.
  test('merged -pr reset to the target after a promoted round: the marker stays at the promoted tip', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    const tip1 = git(dir, 'rev-parse', 'feature');
    mergePr(dir);
    commitRound(dir, 2, 'two.txt');
    assert.equal(publish(dir).status, 0);
    git(dir, 'branch', '-f', 'feature-pr', 'main');
    commitRound(dir, 3, 'three.txt');
    const r = publish(dir, 'main', { prelude: 'gh() { return 1; }' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(markerOf(dir), tip1);
  });

  // A failed marker write warns. A ref named refs/gsd/pr-published blocks the marker path (a file where a directory is needed).
  test('a failed marker write keeps the pending build', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    git(dir, 'update-ref', 'refs/gsd/pr-published', 'main');
    commitRound(dir, 2, 'two.txt');
    const before = pendingOf(dir);
    assert.notEqual(before, '', 'round 1 left a pending build');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pendingOf(dir), before, 'the unpromoted pending build is kept, not overwritten by the new build');
  });

  // The pending write fails the same way; the run warns and records no pending ref.
  test('a failed pending write leaves no pending ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    git(dir, 'update-ref', 'refs/gsd/pr-built-head', 'main');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pendingOf(dir), '');
  });

  test('a timed-out read of the built -pr tip records no pending ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { arms: '*"git rev-parse refs/heads/feature-pr"*) return 124 ;;' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pendingOf(dir), '');
    assert.equal(builtOf(dir), '');
  });

  // A commit that touches only .planning/config.json is excluded in default mode, as the classification says.
  test('default mode: a config.json-only commit is not picked', () => {
    const dir = repo();
    write(dir, '.planning/config.json', '{"x":1}\n');
    commitAll(dir, 'chore: config');
    write(dir, 'x.txt', 'x\n');
    commitAll(dir, 'feat: code');
    const r = publish(dir, 'main', { mode: 'false' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(changed(dir), ['x.txt']);
  });

  // The pick list per mode: a STATE.md-only commit is picked in default mode only; a transient-only commit never.
  for (const [mode, want] of [['false', ['.planning/STATE.md', 'x.txt']], ['true', ['x.txt']]]) {
    test(`${mode === 'true' ? 'strict' : 'default'} mode: STATE.md-only and transient-only commits are picked as the classification says`, () => {
      const dir = repo();
      write(dir, '.planning/STATE.md', 's1\n');
      commitAll(dir, 'docs: state');
      write(dir, '.planning/phases/p.md', 'p\n');
      commitAll(dir, 'docs: plan');
      write(dir, 'x.txt', 'x\n');
      commitAll(dir, 'feat: code');
      const r = publish(dir, 'main', { mode });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(changed(dir), want);
    });
  }

  test('a root commit of an unrelated history is picked', () => {
    const dir = repo();
    git(dir, 'checkout', '-q', '--orphan', 'unrelated');
    git(dir, 'branch', '-q', '-D', 'feature');
    git(dir, 'branch', '-q', '-m', 'feature');
    write(dir, 'root.txt', 'r\n');
    commitAll(dir, 'feat: root');
    const root = git(dir, 'rev-parse', 'HEAD');
    // The analyze_commits counts see its files too.
    const counts = runSh([
      '_to() { "$@"; }',
      ...extractDeclarationLines(readWorkflowText(), PRECONDITIONS_MARKER, ['rel() {']),
      'PROJECT_ROOT=$PWD',
      `HASH=${root}`,
      extractBashBlockContaining(readWorkflowText(), 'NON_PLANNING=$('),
      `printf '{"nonPlanning":%s}' "$NON_PLANNING"`,
    ].join('\n'), dir);
    assert.deepEqual(JSON.parse(counts.stdout), { nonPlanning: 2 }, counts.stderr);
    write(dir, 'later.txt', 'l\n');
    commitAll(dir, 'feat: later');
    const r = publish(dir, 'main', { mode: 'false' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(changed(dir), ['later.txt', 'root.txt']);
  });

  test('a failed worktree lookup stops the run', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { arms: '*for-each-ref*) return 1 ;;' });
    assert.equal(r.status, 1);
    noRefs(dir);
  });

  // git quotes a non-ASCII path, and one with a double quote, in a plain name list; the pick rule must still see it under .planning/.
  for (const name of ['notes-é.md', 'a"b.md']) {
    test(`default mode: a commit that touches only the "other" planning path ${name} is not picked`, { skip: name.includes('"') && process.platform === 'win32' }, () => {
      const dir = repo();
      write(dir, `.planning/${name}`, 'n\n');
      commitAll(dir, 'docs: notes');
      write(dir, 'x.txt', 'x\n');
      commitAll(dir, 'feat: code');
      const r = publish(dir, 'main', { mode: 'false' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(changed(dir), ['x.txt']);
    });
  }

  // The matcher skips what the pick list skips: an unpublished config.json-only commit below the published copy.
  test('default mode: a new config.json-only commit below the rebased published round: only round 2 is replayed', () => {
    const dir = repo();
    write(dir, 'x1.txt', '1\n');
    commitAll(dir, 'feat: code 1');
    assert.equal(publish(dir, 'main', { mode: 'false' }).status, 0);
    const prelude = ghPrelude(repo, refOf(dir, 'refs/gsd/pr-built-head/default/main/feature'));
    const pub = git(dir, 'rev-parse', 'feature');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'other.txt', 'x\n');
    commitAll(dir, 'chore: unrelated');
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'reset', '-q', '--hard', 'main');
    write(dir, '.planning/config.json', '{"x":1}\n');
    commitAll(dir, 'chore: config');
    git(dir, 'cherry-pick', pub);
    write(dir, 'two.txt', '2\n');
    commitAll(dir, 'feat: two');
    const r = publish(dir, 'main', { mode: 'false', prelude });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(changed(dir), ['two.txt']);
  });

  // The count arm leaves a marker file: only a run that got past the guard reaches the count.
  const COUNT_ARM = '*"rev-list --count"*) touch COUNTED; return 1 ;;';

  // `main^{tree}` names a tree: only a commit can be a target.
  for (const target of ['nosuch', 'main^{tree}']) {
    test(`an unknown target (${target}) stops the run before the count and changes no ref`, () => {
      const dir = repo();
      commitRound(dir, 1);
      const r = publish(dir, target, { arms: COUNT_ARM });
      assert.equal(r.status, 1);
      assert.ok(!fs.existsSync(path.join(dir, 'COUNTED')), 'the guard stopped the run before the count');
      noRefs(dir);
    });
  }

  // CURRENT_BRANCH is empty on a detached HEAD; the keyed refs and the -pr name would be built from nothing.
  test('a detached HEAD stops the run before the count and changes no ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { branch: '', arms: COUNT_ARM });
    assert.equal(r.status, 1);
    assert.ok(!fs.existsSync(path.join(dir, 'COUNTED')), 'the guard stopped the run before the count');
    noRefs(dir);
  });

  test('a failed count of the commits to publish stops the run with exit 1 before the outward steps', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { arms: '*"rev-list --count "*" --not"*) return 1 ;;', afterPre: 'touch OUTWARD' });
    assert.ok(!fs.existsSync(path.join(dir, 'OUTWARD')), 'the outward steps did not run');
    assert.equal(r.status, 1);
    noRefs(dir);
  });

  // A commit-msg hook that rejects the commit drops it; the run unwinds like a conflict and records no build.
  test('a failed commit unwinds to the working branch and records no pending ref', { skip: process.platform === 'win32' }, () => {
    const dir = repo();
    commitRound(dir, 1);
    const hook = path.join(dir, '.git', 'hooks', 'commit-msg');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = publish(dir);
    assert.equal(r.status, 1);
    assert.equal(git(dir, 'branch', '--show-current'), 'feature');
    assert.equal(refOf(dir, 'refs/heads/feature-pr'), '');
    noRefs(dir);
  });

  // The failing-first row (#5469): the create and pick blocks alone, fed their inputs by hand, so the workflow of the
  // base runs too. The base ignores a failed `git commit`: it ends with exit 0 and an empty `-pr` branch.
  test('a failing commit-msg hook halts the pick with exit 1 and leaves no -pr branch', { skip: process.platform === 'win32' }, () => {
    const dir = repo();
    commitRound(dir, 1);
    const hook = path.join(dir, '.git', 'hooks', 'commit-msg');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const text = readWorkflowText();
    const r = runSh([
      'CURRENT_BRANCH=feature PR_BRANCH=feature-pr TARGET=main TARGET_SHA=$(git rev-parse main)',
      '_to() { "$@"; }; shq() { printf "%s" "$1"; }',
      "FILTER_PATHS=.planning; FORBIDDEN_RE='^$'; STRUCTURAL_RE='^$'",
      'INCLUDED_COMMITS=$(git rev-list --reverse main..feature)',
      extractBashBlockContaining(text, '# Create PR branch from target'),
      extractPickLoop(text),
    ].join('\n'), dir);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(git(dir, 'branch', '--show-current'), 'feature');
    assert.equal(refOf(dir, 'refs/heads/feature-pr'), '');
  });

  // The pick fails without a conflict (an untracked file is in the way) while a later commit picks cleanly:
  // the dropped commit must not be recorded as built, or the next run would never pick it again.
  test('a pick that fails without a conflict unwinds to the working branch and records no pending ref', () => {
    const dir = repo();
    write(dir, 'x.txt', 'x\n');
    commitAll(dir, 'feat: add x');
    git(dir, 'rm', '-q', 'x.txt');
    commitAll(dir, 'feat: drop x');
    write(dir, 'y.txt', 'y\n');
    commitAll(dir, 'feat: add y');
    write(dir, 'x.txt', 'untracked\n'); // the first pick would overwrite it
    const r = publish(dir);
    assert.equal(r.status, 1);
    assert.equal(refOf(dir, 'refs/heads/feature-pr'), '');
    noRefs(dir);
  });

  // A resolution that keeps the target side stages nothing; one that merges both stages a change.
  for (const [what, resolved] of [['resolves and stages', 'both'], ['resolves to the target side of', 'theirs']]) test(`a conflict that git rerere ${what} publishes the resolution`, () => {
    const dir = repo();
    git(dir, 'config', 'rerere.enabled', 'true');
    git(dir, 'config', 'rerere.autoupdate', 'true');
    write(dir, 'code.txt', 'mine\n');
    commitAll(dir, 'feat: mine');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'code.txt', 'theirs\n');
    commitAll(dir, 'chore: theirs');
    git(dir, 'checkout', '-q', '-b', 'record');
    assert.throws(() => git(dir, 'cherry-pick', 'feature'));
    write(dir, 'code.txt', `${resolved}\n`);
    git(dir, 'add', 'code.txt');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'feat: resolved');
    git(dir, 'checkout', '-q', 'feature');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(dir, 'show', 'feature-pr:code.txt'), resolved);
  });

  test('a failed pick-list lookup stops the run with exit 1 and changes no ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { arms: '*"rev-list --reverse"*) return 1 ;;' });
    assert.equal(r.status, 1);
    noRefs(dir);
  });

  test('a -pr branch that cannot be created stops the run with exit 1 and records nothing', () => {
    const dir = repo();
    commitRound(dir, 1);
    // Add a file, drop it, add another: replaying these on `feature` itself would add commits there.
    write(dir, 'x.txt', 'x\n');
    commitAll(dir, 'feat: add x');
    git(dir, 'rm', '-q', 'x.txt');
    commitAll(dir, 'feat: drop x');
    write(dir, 'y.txt', 'y\n');
    commitAll(dir, 'feat: add y');
    const commits = git(dir, 'rev-list', '--count', 'feature');
    git(dir, 'update-ref', 'refs/heads/feature-pr/x', 'main'); // a ref below the name blocks the branch
    const r = publish(dir);
    assert.equal(r.status, 1);
    assert.equal(git(dir, 'rev-list', '--count', 'feature'), commits, 'the run did not go on to replay commits onto feature');
    assert.equal(git(dir, 'for-each-ref', 'refs/gsd'), '');
  });

  test('a timed-out ancestor check of the marker stops the run with exit 1 instead of reading it as a rewrite', () => {
    const dir = repo();
    commitRound(dir, 1);
    assert.equal(publish(dir).status, 0);
    mergePr(dir);
    commitRound(dir, 2, 'two.txt');
    const before = refsOf(dir);
    const r = publish(dir, 'main', { arms: '*--is-ancestor*" refs/heads/feature") return 124 ;;' });
    assert.equal(r.status, 1);
    assert.deepEqual(refsOf(dir), before);
  });

  // A path list cut short by a timeout must not prove the merge.
  test('pr_merged: a --name-only list cut short by a timeout is not a content proof', () => {
    const dir = repo();
    write(dir, 'a.txt', 'a\n');
    write(dir, 'b.txt', 'b\n');
    commitAll(dir, 'feat: a and b');
    git(dir, 'branch', 'feature-pr', 'feature');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'a.txt', 'a\n');
    commitAll(dir, 'feat: only a');
    git(dir, 'checkout', '-q', 'feature');
    // The cut-short list holds a path the target matches (one the loop proves equal) or one it lacks (one it proves different): either way the timeout is the verdict.
    for (const cut of ['a.txt', 'b.txt']) {
      const stub = `gsd_run() { shift 3; case "$*" in *--name-only*-z*) printf '${cut}\\0'; return 124 ;; esac; "$@"; }`;
      assert.deepEqual(probePrMerged(dir, `${stub}\ngh() { return 1; }`), { merged: false, failed: true }, cut);
    }
  });

  // The one lookup helper of the pending-build path: every non-answer status sets LOOKUP_FAILED, whichever git read ran.
  describe('_lk / _lkv lookup helper', () => {
    const helpers = () => lookupHelperLines().join('\n');
    const probe = (rc, call) => JSON.parse(runSh(`${helpers()}\ngsd_run() { shift 3; return ${rc}; }\nLOOKUP_FAILED=\n${call}\nrc=$?\nprintf '{"rc":%s,"failed":%s}' "$rc" "$([ -n "$LOOKUP_FAILED" ] && echo true || echo false)"`, process.cwd()).stdout);
    for (const [kind, rc] of [['a timeout', 124], ['a git error', 128], ['a missing tool', 127]]) {
      test(`${kind} (status ${rc}) sets LOOKUP_FAILED, even where 1 is an answer`, () => {
        assert.deepEqual(probe(rc, 'LK_OK=1 _lk git x'), { rc, failed: true });
        assert.deepEqual(probe(rc, 'LK_OK=1 _lkv V git x'), { rc, failed: true });
      });
    }
    test('status 0 and the answers of LK_OK leave LOOKUP_FAILED unset', () => {
      assert.deepEqual(probe(0, '_lk git x'), { rc: 0, failed: false });
      assert.deepEqual(probe(1, 'LK_OK=1 _lk git x'), { rc: 1, failed: false });
      assert.deepEqual(probe(1, '_lk git x'), { rc: 1, failed: true });
    });
  });

  // The -pr is unmerged only as far as the lookup went.
  test('a timed-out merge lookup of a leftover -pr without a pending build stops the run', () => {
    const dir = repo();
    commitRound(dir, 1);
    git(dir, 'branch', 'feature-pr', 'feature');
    const before = refsOf(dir);
    const r = publish(dir, 'main', { arms: '*--is-ancestor*) return 124 ;;' });
    assert.equal(r.status, 1);
    assert.deepEqual(refsOf(dir), before);
  });
});
