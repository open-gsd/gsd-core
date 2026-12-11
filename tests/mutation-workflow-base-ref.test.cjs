'use strict';

/**
 * tests/mutation-workflow-base-ref.test.cjs
 *
 * Regression tests for the mutation-gate base-ref fetch (issue #2452).
 *
 * Background: `.github/workflows/mutation.yml` checks out with `fetch-depth: 0`
 * (full history) and then re-fetched the base branch with `--depth=1`. That
 * shallow re-fetch truncates the base ref's ancestry, so the three-dot diff in
 * scripts/mutation-matrix.cjs (`git diff --name-only origin/<base>...HEAD`)
 * can no longer compute a merge base and aborts with
 * `fatal: origin/next...HEAD: no merge base`, exit 2. The `detect` job then
 * fails and the `mutate` shards never run — the 80% mutation-score threshold
 * goes UNVERIFIED rather than enforced.
 *
 * The failure is branch-position dependent, which is why it went unnoticed: a
 * branch already level with the base incidentally passes (its merge base IS
 * the single fetched commit), while a branch that is BEHIND the base fails.
 *
 * Test 1 is the contract guard (RED on origin/next, GREEN after the fix).
 * Test 2 is a real-git mechanism proof: it reconstructs the runner's ref
 * topology in a temp repo and demonstrates that the shallow fetch breaks the
 * three-dot diff while a full fetch resolves it — proving the fix is both
 * necessary and sufficient rather than asserting on YAML text alone.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const helpers = require('./helpers.cjs');
const { runGit, OUTCOME, toSeamResult } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');

const WORKFLOWS_DIR = path.resolve(__dirname, '..', '.github', 'workflows');

/**
 * Every workflow whose lint step diffs against the base with the three-dot
 * form (`origin/<base>...HEAD`). All of them need the BASE REF's ancestry, so
 * none may shallow-fetch it. mutation.yml used --depth=1 and failed outright;
 * the other two used --depth=50, shrinking the window further still.
 *
 * This guard covers the base-ref FETCH only. The shallow *checkout* depth on
 * changeset-required.yml / docs-required.yml is a separate, deliberate cost
 * control with fail-closed semantics, owned by
 * the policy-lint-shallow-checkout text contract — do not conflate the two.
 */
const THREE_DOT_WORKFLOWS = [
  { file: 'mutation.yml', consumer: 'scripts/mutation-matrix.cjs' },
  { file: 'changeset-required.yml', consumer: 'scripts/changeset/lint.cjs' },
  { file: 'docs-required.yml', consumer: 'scripts/lint-docs-required.cjs' },
];

/**
 * Environment for every git call below, with EVERY `GIT_*` variable stripped.
 *
 * Without this the helper inherits the runner's environment. A leaked
 * `GIT_INDEX_FILE` makes `git add` in this temp repo write into a DIFFERENT
 * repository's index; a leaked `GIT_OBJECT_DIRECTORY` /
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES` sends the blob to a different object store;
 * a leaked `GIT_DIR` / `GIT_WORK_TREE` redirects the operation wholesale. In
 * each case `git commit` then cannot resolve a blob it just staged, and git
 * reports exactly:
 *
 *   error: invalid object 100644 <sha> for 'base-N.txt'
 *   error: Error building trees
 *
 * That failure was previously attributed to `git add .` rehashing O(n²) blobs
 * "before the object write had landed" (see the loop comment below) and worked
 * around by staging one path per iteration. That reduced the churn but not the
 * cause: sequential git calls cannot race each other's object writes,
 * and the failure persisted — reappearing at a lower commit index on PR branches
 * while `next` stayed green. Making the environment hermetic addresses the
 * mechanism rather than the symptom; the single-path staging below is kept
 * because it is genuinely less work.
 */
function gitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

/**
 * Run git to completion and return its stdout (#7167). No wall-clock guess: the
 * process seam's backstop is the only bound, and the seam closes stdin. A fixed
 * 30 s timeout killed the --depth=61 fetch on a loaded Windows runner, and the
 * kill read as "the three-dot diff did not resolve". throwIfFailed throws for
 * any result but a clean exit; the error's `outcome` says whether git finished.
 */
function git(cwd, args) {
  const r = runGit(args, { cwd, env: gitEnv() });
  throwIfFailed(r, `git ${args.join(' ')}`);
  return r.stdout;
}

/**
 * A runner's failed base fetch or diff, as the guard below records it. Only a
 * git that ran to completion and exited non-zero is an answer (`ok:false`); a git
 * that was killed, timed out or never started is rethrown, so a kill can never
 * pass for a shallow-history failure (#7167).
 */
function shallowFailureVerdict(err) {
  if (err.outcome !== OUTCOME.EXITED) throw err;
  return { ok: false, err: String(err.stderr || err.message) };
}

/**
 * Extract the `run:` body of the named step from the workflow YAML.
 * Deliberately a small hand parser rather than a YAML dep: this asserts on the
 * literal command line the runner executes, which is the contract at issue.
 *
 * Handles both inline (`run: git fetch ...`) and block-scalar (`run: |`) forms;
 * a block scalar returns its dedented body so a future refactor to multi-line
 * `run:` cannot silently degrade the guard into asserting on the literal "|".
 * Comment lines are skipped so a commented-out step of the same name cannot
 * shadow the real one.
 */
function runBodyForStep(yaml, stepName) {
  const lines = yaml.split(/\r?\n/);
  const nameIdx = lines.findIndex(
    (l) => !/^\s*#/.test(l) && l.includes(`- name: ${stepName}`),
  );
  if (nameIdx === -1) return null;

  for (let i = nameIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    // Next step begins -> the step had no run: body.
    if (/^\s*- name:/.test(line) && !/^\s*#/.test(line)) return null;
    const m = line.match(/^\s*run:\s*(.*)$/);
    if (!m) continue;

    const inline = m[1].trim();
    if (!/^[|>][-+]?$/.test(inline)) return inline;

    // Block scalar: collect the indented body until the indentation drops.
    const runIndent = line.match(/^(\s*)/)[1].length;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      const bodyLine = lines[j];
      if (bodyLine.trim() === '') {
        body.push('');
        continue;
      }
      const indent = bodyLine.match(/^(\s*)/)[1].length;
      if (indent <= runIndent) break;
      body.push(bodyLine.trim());
    }
    return body.join('\n').trim();
  }
  return null;
}

describe('#2452 CI gates: base-ref fetch must preserve ancestry', () => {
  for (const { file, consumer } of THREE_DOT_WORKFLOWS) {
    test(`${file}: "Fetch base ref for diff" does not shallow-fetch the base`, () => {
      const yaml = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
      const runBody = runBodyForStep(yaml, 'Fetch base ref for diff');

      assert.ok(
        runBody,
        `Expected a "Fetch base ref for diff" step with a run: body in ${file}. ` +
          'If the step was renamed, update this test to match — do not delete the guard.',
      );

      assert.ok(
        runBody.startsWith('git fetch origin'),
        `Expected the step to fetch the base ref, got: ${runBody}`,
      );

      assert.ok(
        !/--depth[=\s]/.test(runBody),
        `${file}: the base-ref fetch must NOT be shallow. A --depth fetch truncates ` +
          "the base branch's ancestry, so the three-dot diff in " +
          `${consumer} cannot compute a merge base and the job dies with ` +
          '`fatal: ...: no merge base` (#2452). Offending command: ' +
          runBody,
      );
    });
  }

  // How far the base branch advances past the branch point. Chosen so the
  // merge base sits OUTSIDE the old --depth=50 window, making the boundary
  // between "cushion masks the bug" and "cushion exhausted" directly testable.
  const BASE_ADVANCE = 60;
  // Base chain is: tip … BASE_ADVANCE commits … branch point. So the branch
  // point is the (BASE_ADVANCE + 1)-th commit from the tip — the exact depth
  // at which a shallow base fetch first contains a usable merge base.
  const MERGE_BASE_DEPTH = BASE_ADVANCE + 1;

  test('base-ref fetch depth determines whether the three-dot diff resolves', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2452-'));
    try {
      // ---- origin: a base branch that advances past a feature branch --------
      const origin = path.join(tmp, 'origin');
      fs.mkdirSync(origin);
      git(origin, ['init', '--quiet', '--initial-branch=base']);
      git(origin, ['config', 'user.email', 'test@example.com']);
      git(origin, ['config', 'user.name', 'Test']);
      // Ambient commit.gpgsign=true would otherwise break these commits in CI.
      git(origin, ['config', 'commit.gpgsign', 'false']);

      fs.writeFileSync(path.join(origin, 'seed.txt'), 'seed\n');
      git(origin, ['add', '.']);
      git(origin, ['commit', '--quiet', '-m', 'seed']);

      // Feature branch diverges here — this commit is the merge base.
      git(origin, ['checkout', '--quiet', '-b', 'feature']);
      fs.writeFileSync(path.join(origin, 'covered.cts'), 'export const x = 1;\n');
      git(origin, ['add', '.']);
      git(origin, ['commit', '--quiet', '-m', 'feature change']);

      // Base then advances, leaving `feature` BEHIND — the failing condition.
      git(origin, ['checkout', '--quiet', 'base']);
      for (let n = 1; n <= BASE_ADVANCE; n++) {
        // EMPTY commits: this loop needs base-branch DEPTH, nothing else. No
        // assertion reads these commits' contents — the three-dot diff below is
        // asserted on `covered.cts`, which lives on the HEAD side, and base-side
        // files cannot appear in `origin/base...HEAD` at all.
        //
        // They used to write and stage a `base-N.txt` per iteration, and that is
        // what kept failing in CI:
        //
        //   error: invalid object 100644 <sha> for 'base-N.txt'
        //   error: Error building trees
        //
        // The first attempt blamed `git add .` rehashing O(n²) blobs and switched
        // to staging one path per iteration (#1881). It did not work — the failure
        // simply moved from commit 32 to commit 25, and went on blocking unrelated
        // PRs. The trigger for the lost object write was never reproduced off-CI.
        //
        // So rather than keep guessing at the trigger, this removes the failure
        // CLASS: `--allow-empty` writes no blob and no tree for these commits, so
        // there is no object for the index to reference and lose. It is also
        // dramatically less work than 60 write+hash+index cycles.
        git(origin, ['commit', '--quiet', '--allow-empty', '-m', `base advance ${n}`]);
      }

      // ---- runner: has the PR head, must fetch the base ref separately ------
      // Each variant gets its OWN clone, modelling independent workflow runs.
      // They must not share a repo: once a shallow fetch writes a .git/shallow
      // boundary, a later plain `git fetch` does NOT un-shallow it (that needs
      // --unshallow), so repairing in place would test a scenario the workflow
      // never encounters.
      function runnerDiff(name, baseFetchArgs) {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir);
        git(dir, ['init', '--quiet']);
        git(dir, ['config', 'user.email', 'test@example.com']);
        git(dir, ['config', 'user.name', 'Test']);
        git(dir, ['config', 'commit.gpgsign', 'false']);
        git(dir, ['remote', 'add', 'origin', origin]);
        git(dir, ['fetch', '--quiet', 'origin', 'feature']);
        git(dir, ['checkout', '--quiet', 'FETCH_HEAD']);
        // The FETCH is inside the try, not before it. A base fetch whose shallow
        // boundary lands short of the merge base can fail during the FETCH itself
        // ("unable to parse commit" — the boundary commit's parent is unavailable)
        // rather than succeeding and leaving the DIFF to fail with "no merge base".
        // Which of the two git picks is version/transport dependent: this test
        // passed on ubuntu-22 and windows-24 and failed on ubuntu-24 for the same
        // commit. Both outcomes mean the same thing for what this guard protects —
        // a shallow base ref cannot resolve the three-dot diff — so both are
        // recorded as ok:false instead of one of them escaping as a crash. Only a
        // non-zero git exit is recorded; see shallowFailureVerdict (#7167).
        try {
          git(dir, ['fetch', '--quiet', 'origin', 'base', ...baseFetchArgs]);
          return { ok: true, out: git(dir, ['diff', '--name-only', 'origin/base...HEAD']).trim() };
        } catch (err) {
          return shallowFailureVerdict(err);
        }
      }

      // (a) --depth=1 — mutation.yml's pre-fix command. Always broken.
      const depth1 = runnerDiff('runner-depth-1', ['--depth=1']);
      assert.equal(
        depth1.ok,
        false,
        'Expected the three-dot diff to FAIL after a --depth=1 base fetch. ' +
          'If this stops holding, the #2452 mechanism no longer reproduces and ' +
          'this guard needs revisiting.',
      );
      // Asserting git's exact wording couples this guard to a git version:
      // "no merge base" (diff-time) and "unable to parse commit" (fetch-time)
      // are the same condition reported at different stages. CONTRIBUTING also
      // prohibits raw text matching on subprocess output — the typed outcome
      // above (`ok === false`) IS the contract this test exists to pin.
      assert.ok(depth1.err.length > 0, 'a failed shallow diff must report a cause');

      // (b) BOUNDARY, just below: the merge base is one commit out of reach.
      // This is the changeset-required.yml / docs-required.yml --depth=50 case
      // generalized — the cushion only ever postponed the same failure.
      const below = runnerDiff('runner-depth-below', [`--depth=${MERGE_BASE_DEPTH - 1}`]);
      assert.equal(
        below.ok,
        false,
        `Expected FAIL at --depth=${MERGE_BASE_DEPTH - 1} (merge base one commit ` +
          'beyond the shallow boundary) — this is why a bounded cushion is not a fix',
      );
      assert.ok(below.err.length > 0, 'a failed shallow diff must report a cause');

      // (c) BOUNDARY, exactly deep enough: the merge base is the last commit in.
      const atDepth = runnerDiff('runner-depth-at', [`--depth=${MERGE_BASE_DEPTH}`]);
      assert.equal(
        atDepth.ok,
        true,
        `Expected SUCCESS at --depth=${MERGE_BASE_DEPTH} (merge base exactly at the ` +
          `shallow boundary), got: ${atDepth.err}`,
      );
      assert.equal(atDepth.out, 'covered.cts');

      // (d) Unbounded — the shipped fix. Correct regardless of how far behind.
      const full = runnerDiff('runner-full', []);
      assert.equal(full.ok, true, `Expected the full-fetch diff to succeed, got: ${full.err}`);
      assert.equal(
        full.out,
        'covered.cts',
        'After a full base fetch the three-dot diff must resolve and report ' +
          "exactly the feature branch's changed files",
      );
    } finally {
      helpers.cleanup(tmp);
    }
  });
});

describe('#7167 a git that did not finish is never recorded as a shallow-history failure', () => {
  function thrownBy(raw) {
    try {
      throwIfFailed(toSeamResult(raw, { startedAtMs: 0, endedAtMs: 0, durationMs: 0 }), 'git fetch');
    } catch (err) {
      return err;
    }
    return assert.fail('throwIfFailed returned for a failed result');
  }

  test('a git killed at the backstop is rethrown, not recorded as ok:false', () => {
    const err = thrownBy({
      error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      status: null, signal: 'SIGTERM', stdout: '', stderr: '',
    });
    assert.equal(err.outcome, OUTCOME.TIMED_OUT);
    assert.throws(() => shallowFailureVerdict(err), (thrown) => thrown === err);
  });

  test('a git that never started is rethrown', () => {
    const err = thrownBy({
      error: Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' }),
      status: null, signal: null, stdout: '', stderr: '',
    });
    assert.equal(err.outcome, OUTCOME.SPAWN_FAILED);
    assert.throws(() => shallowFailureVerdict(err), (thrown) => thrown === err);
  });

  test('a git that exited non-zero is recorded as ok:false with its cause', () => {
    const err = thrownBy({ status: 128, signal: null, stdout: '', stderr: 'fatal: shallow boundary\n' });
    assert.equal(err.outcome, OUTCOME.EXITED);
    const verdict = shallowFailureVerdict(err);
    assert.equal(verdict.ok, false);
    assert.ok(verdict.err.length > 0);
  });
});
