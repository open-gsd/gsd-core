'use strict';

/**
 * #5469 — /gsd-pr-branch repeat publishes, part 6 of 6: the fail-closed paths: failed or timed-out git calls, config-only commits and cut-short lists.
 * Runs the shipped bash blocks against real git fixtures; the shared fixtures are in
 * `tests/helpers/pr-branch-published-fixture.cjs`.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { refOf } = require('./helpers/isolated-env.cjs');
const { readWorkflowText, extractBashBlockContaining, extractDeclarationLines, extractPickLoop, PRECONDITIONS_MARKER } = require('./helpers/pr-branch-filter.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir } = require('./helpers.cjs');
const { git, commitAll, write, commitRound, publish, runSh, mergePr, probePrMerged, replayed, markerOf, pendingOf, builtOf, refsOf, changed, squashMerge, ghPrelude, publishedWhileMainMoves, noRefs, useRepos } = require('./helpers/pr-branch-published-fixture.cjs');

describe('#5469 pr-branch published marker (real git): failures', () => {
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
  test('marker side made only of a merge: warns and uses the target', () => {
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

  // TARGET comes from repo config (git.base_branch), so an option-like value must never reach git.
  test('a target that starts with - is refused and never reaches git as an option', () => {
    const dir = repo();
    commitRound(dir, 1);
    const out = createTempDir('gsd-prmarker-pwned-');
    repo.keep(out);
    const pwned = path.join(out, 'pwned').replace(/\\/g, '/');
    const r = publish(dir, `--output=${pwned}`);
    assert.notEqual(r.status, 0);
    assert.ok(!fs.existsSync(pwned), 'git wrote no file');
    git(dir, 'update-ref', 'refs/heads/-x', 'main'); // a real branch named -x resolves unless the target is refused first
    assert.equal(publish(dir, '-x').status, 1);
    noRefs(dir);
  });

  // A target from repo config with a control byte is refused before any later message prints it raw.
  // The C1 bytes (C2 85, C2 9B) and the invalid byte FF pass `[[:cntrl:]]` in some locale, so each runs under both.
  const CONTROL_TARGETS = [
    ['revision-expression with ESC', "$'main^{/\\033c}'", false, true],
    ['C1 NEL', "$'a\\302\\205b'", true],
    ['C1 CSI', "$'a\\302\\233b'", true],
    ['invalid byte FF', "$'a\\377b'", true],
    ['lone C1 byte 9B', "$'a\\233b'", true],
    ['truncated UTF-8', "$'a\\342\\202'", true],
  ];
  // A target that names a real branch would resolve and run on without the guard; the ESC names git cannot hold.
  for (const [what, target, named, escCommit] of CONTROL_TARGETS) {
    for (const locale of ['C', 'C.UTF-8']) {
      test(`a ${what} target is refused under LC_ALL=${locale} and prints no raw control byte`, () => {
        const dir = repo();
        commitRound(dir, 1);
        if (named) assert.equal(runSh(`git branch ${target} main`, dir).status, 0);
        if (escCommit) { // the expression resolves to a commit behind feature, so only the guard stops the run
          git(dir, 'checkout', '-q', 'main');
          git(dir, 'commit', '-q', '--allow-empty', '-m', 'x\u001bcy');
          git(dir, 'checkout', '-q', 'feature');
          git(dir, 'rebase', '-q', 'main');
        }
        const r = publish(dir, target, { prelude: `export LC_ALL=${locale}; gh() { return 1; }` });
        assert.equal(r.status, 1);
        noRefs(dir);
        assert.ok([...r.stderr].every((ch) => ch === '\n' || (ch.charCodeAt(0) > 31 && ch.charCodeAt(0) < 127)), 'only printable ASCII but the newline');
      });
    }
  }

  // The same check runs on the working branch name, which later messages print.
  test('a working branch with a C1 byte is refused and its name prints as printable ASCII', () => {
    const dir = repo();
    commitRound(dir, 1);
    const branch = 'a\u009bb';
    git(dir, 'checkout', '-q', '-b', branch);
    const r = publish(dir, 'main', { branch, prelude: 'gh() { return 1; }' });
    assert.equal(r.status, 1);
    assert.ok([...r.stderr].every((ch) => ch === '\n' || (ch.charCodeAt(0) > 31 && ch.charCodeAt(0) < 127)), 'only printable ASCII but the newline');
    noRefs(dir);
  });

  // The guard must not refuse a valid non-ASCII name.
  test('a valid UTF-8 target is not refused as a control byte', () => {
    const dir = repo();
    commitRound(dir, 1);
    git(dir, 'branch', 'ü', 'main');
    const r = publish(dir, "$'\\303\\274'", { prelude: 'export LC_ALL=C; gh() { return 1; }' });
    assert.equal(r.status, 0, r.stderr);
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

  // The guard refuses a leading dash only: a dash inside the name is a normal target.
  test('a bare - target is refused; a target with a dash inside is accepted and records its pending build', () => {
    const dir = repo();
    commitRound(dir, 1);
    const dash = publish(dir, '-');
    assert.equal(dash.status, 1);
    git(dir, 'branch', 'release-1', 'main');
    const r = publish(dir, 'release-1');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(refOf(dir, 'refs/gsd/pr-built/strict/release-1/feature'), git(dir, 'rev-parse', 'feature'));
  });

  // A merged -pr reset to the target holds no built tip; the build is dropped with its WARNING.
  test('merged -pr reset to the target after a promoted round: the next build is dropped with a WARNING naming the fix', () => {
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
  test('a failed marker write warns that the next run replays commits', () => {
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
  test('a failed pending write warns and leaves no pending ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    git(dir, 'update-ref', 'refs/gsd/pr-built-head', 'main');
    const r = publish(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pendingOf(dir), '');
  });

  test('a timed-out read of the built -pr tip warns and records no pending ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { arms: '*"git rev-parse refs/heads/feature-pr"*) return 124 ;;' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(pendingOf(dir), '');
    assert.equal(builtOf(dir), '');
  });

  test('an unreadable .planning/milestones stops the run with exit 1 and changes no ref', () => {
    const dir = repo();
    commitRound(dir, 1);
    fs.mkdirSync(path.join(dir, '.planning', 'milestones', 'v1-phases'), { recursive: true });
    // chmod 000 reads fine under root and on win32, so fail the listing itself.
    const prelude = 'find() { case "$*" in .planning/milestones*) return 1 ;; esac; command find "$@"; }';
    const r = publish(dir, 'main', { mode: 'false', prelude });
    assert.equal(r.status, 1);
    assert.equal(git(dir, 'for-each-ref', 'refs/gsd'), '');
    assert.equal(refOf(dir, 'refs/heads/feature-pr'), '');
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
  test('default mode: a new config.json-only commit below the rebased published round: no warning, only round 2 is replayed', () => {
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

  // `main^{tree}` names a tree: only a commit can be a target.
  for (const target of ['nosuch', 'main^{tree}']) {
    test(`an unknown target (${target}) stops the run with exit 1 and changes no ref`, () => {
      const dir = repo();
      commitRound(dir, 1);
      const r = publish(dir, target);
      assert.equal(r.status, 1);
      noRefs(dir);
    });
  }

  // CURRENT_BRANCH is empty on a detached HEAD; the keyed refs and the -pr name would be built from nothing.
  test('a detached HEAD is refused before any ref is built', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { branch: '' });
    assert.equal(r.status, 1);
    noRefs(dir);
  });

  test('a failed count of the commits to publish stops the run with exit 1 before the outward steps', () => {
    const dir = repo();
    commitRound(dir, 1);
    const r = publish(dir, 'main', { arms: '*"rev-list --count refs/heads/feature --not"*) return 1 ;;', afterPre: 'touch OUTWARD' });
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
      assert.equal(probePrMerged(dir, `${stub}\ngh() { return 1; }`), 'UNMERGED FAILED', cut);
    }
  });

  // The one lookup helper of the pending-build path: every non-answer status sets LOOKUP_FAILED, whichever git read ran.
  describe('_lk / _lkv lookup helper', () => {
    const helpers = () => extractDeclarationLines(readWorkflowText(), 'pr_merged() {', ['_to() {', '_lk() {', '_lkv() {']).join('\n');
    const probe = (rc, call) => runSh(`${helpers()}\ngsd_run() { shift 3; return ${rc}; }\nLOOKUP_FAILED=\n${call}\necho "rc=$? \${LOOKUP_FAILED:+FAILED}"`, process.cwd()).stdout.trim();
    for (const [kind, rc] of [['a timeout', 124], ['a git error', 128], ['a missing tool', 127]]) {
      test(`${kind} (status ${rc}) sets LOOKUP_FAILED, even where 1 is an answer`, () => {
        assert.equal(probe(rc, 'LK_OK=1 _lk git x'), `rc=${rc} FAILED`);
        assert.equal(probe(rc, 'LK_OK=1 _lkv V git x'), `rc=${rc} FAILED`);
      });
    }
    test('status 0 and the answers of LK_OK leave LOOKUP_FAILED unset', () => {
      assert.equal(probe(0, '_lk git x'), 'rc=0');
      assert.equal(probe(1, 'LK_OK=1 _lk git x'), 'rc=1');
      assert.equal(probe(1, '_lk git x'), 'rc=1 FAILED');
    });
  });

  // The -pr is unmerged only as far as the lookup went: a timed-out check offers no discard command.
  test('a timed-out merge lookup of a leftover -pr without a pending build stops the run and offers no discard', () => {
    const dir = repo();
    commitRound(dir, 1);
    git(dir, 'branch', 'feature-pr', 'feature');
    const before = refsOf(dir);
    const r = publish(dir, 'main', { arms: '*--is-ancestor*) return 124 ;;' });
    assert.equal(r.status, 1);
    assert.deepEqual(refsOf(dir), before);
  });

  // bad_bytes must refuse exactly what a strict UTF-8 decoder refuses, plus ASCII and C1 control characters.
  // The byte pool holds the RFC 3629 range edges (E0 A0, ED 9F, F4 8F and the byte just outside each).
  test('bad_bytes agrees with a strict UTF-8 decoder plus a control-character check (property)', () => {
    const [fn] = extractDeclarationLines(readWorkflowText(), PRECONDITIONS_MARKER, ['bad_bytes() {']);
    const edges = [0x1f, 0x20, 0x41, 0x7f, 0x80, 0x84, 0x85, 0x9f, 0xa0, 0xbf, 0xc0, 0xc1, 0xc2, 0xdf, 0xe0, 0xed, 0xef, 0xf0, 0xf4, 0xf5, 0xff];
    const bytes = fc.oneof(fc.constantFrom(...edges), fc.integer({ min: 1, max: 255 }));
    const strict = new TextDecoder('utf-8', { fatal: true });
    const refuses = (b) => {
      try { return [...strict.decode(Buffer.from(b))].some((ch) => { const c = ch.codePointAt(0); return c < 32 || (c >= 127 && c < 160); }); } catch { return true; }
    };
    fc.assert(fc.property(fc.array(fc.array(bytes, { minLength: 1, maxLength: 6 }), { minLength: 20, maxLength: 60 }), (cases) => {
      const script = `${fn}\nwhile IFS= read -r h; do x=$(printf "$h"; printf .); x=${'$'}{x%.}; if bad_bytes "$x"; then echo 1; else echo 0; fi; done < in.txt`;
      const r = runSh(script, undefined, { 'in.txt': cases.map((c) => c.map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('')).join('\n') + '\n' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(splitLines(r.stdout).slice(0, cases.length), cases.map((c) => (refuses(c) ? '1' : '0')));
    }), { numRuns: 15 });
  });

  // macOS: iconv UTF-8 to UTF-8 need not validate, and BSD od prints its own hex layout. The guard reads decimal bytes only.
  test('the control-byte guard reads neither iconv nor od hex', () => {
    const shadow = 'export LC_ALL=C\niconv() { cat; }\nod() { case "$*" in *-tx1*) return 0 ;; esac; command od "$@"; }\ngh() { return 1; }';
    for (const [, target] of CONTROL_TARGETS.slice(1)) {
      const dir = repo();
      commitRound(dir, 1);
      assert.equal(runSh(`git branch ${target} main`, dir).status, 0); // the target resolves, so only the guard can refuse it
      assert.equal(publish(dir, target, { prelude: shadow }).status, 1, target);
      noRefs(dir);
    }
  });
});
