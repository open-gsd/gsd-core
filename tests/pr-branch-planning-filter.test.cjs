// docs-guard-exempt: 'docs/readme.md' is a synthetic non-planning-path fixture, never read as content.
'use strict';

process.env.GSD_TEST_MODE = '1';

/**
 * Failing-first suite for issue #2971 — `/gsd-pr-branch`'s `.planning/` path
 * filter grows a `planning.pr_strict` config switch and its `verify` step
 * stops contradicting the `create_pr_branch` step it is supposed to validate.
 *
 * `tests/helpers/pr-branch-filter.cjs` is the seam this file drives: it
 * PARSES the two shell declarations (`TRANSIENT_DIRS="..."` and
 * `STRUCTURAL_RE="..."`) straight out of `gsd-core/workflows/pr-branch.md`,
 * so the shipped workflow — not a second, hand-copied list in this test file
 * — is the single source of truth for which `.planning/` subdirectories are
 * "transient" and which structural files are carved out of the default
 * filter. Nothing below hardcodes a transient-dir or structural-file list;
 * every layer either builds an inline fixture text and feeds it through
 * `parseWorkflow`, or reads the real shipped file through `readWorkflow`.
 *
 * Six layers, in order:
 *   L1 — pure predicates over an inline workflow-text fixture (no disk, no
 *        subprocess): `classifyCommit` / `forbiddenPaths` / `structuralPaths`
 *        / `otherPlanningPaths` against hand-picked and boundary path lists.
 *   L2 — the real `create_pr_branch` cherry-pick-and-filter recipe, executed
 *        against real git fixtures via `sh -c`. Pins two defects reproduced
 *        empirically against today's shipped recipe (accidental deletion of
 *        untouched base `.planning/` content; a second commit silently
 *        dropped by an "untracked working tree files would be overwritten"
 *        cherry-pick abort) and proves both filter modes end-to-end.
 *   L3 — `planning.pr_strict` registration through the real CLI/config
 *        surfaces: `config-get`/`config-set`, the schema manifest, the
 *        defaults manifest, and `loadConfig`'s flat-root-alias behavior.
 *   L4 — the issue's load-bearing worktree claim, EXECUTED against a real
 *        `git worktree add`, not merely asserted.
 *   L5 — fast-check properties over the pure predicates, seeded and bounded.
 *   L6 — a drift guard over the shipped workflow's prose: this is the one
 *        layer allowed to source-grep, because the `.md` text IS the runtime
 *        contract GSD loads (CONTRIBUTING.md's source-text-is-the-product
 *        exception; the `local/no-source-grep` ESLint rule only covers
 *        `.cjs`/`.js`/`.ts`, never `.md`).
 *
 * Per CLAUDE.md's failing-first regression protocol, most of L1-L6 is
 * EXPECTED to fail until the #2971 implementation lands `planning.pr_strict`
 * in the config manifests/loader and rewrites `pr-branch.md`'s
 * `create_pr_branch`/`verify` steps. No assertion here is softened,
 * try/caught, or skipped to paper over that — a thrown `parseWorkflow` /
 * `readWorkflow` error inside an individual `test()` body is a truthful,
 * individually-attributable failure, not a suite crash, because every call
 * to `readWorkflow()` happens inside a `test()` body rather than at
 * `describe()`-collection time.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const fc = require('./helpers/fast-check-setup.cjs');

const {
  cleanup, createTempProject, runGsdTools, readFileNormalized,
} = require('./helpers.cjs');
const { gitOrThrowAsync, throwIfFailed, toLegacyResult } = require('./helpers/git-fixture.cjs');
const { runSeamAsync, requireExited } = require('./helpers/process-seam.cjs');
const {
  WORKFLOW_PATH,
  parseWorkflow,
  readWorkflow,
  extractPickLoop,
  extractBashBlockContaining,
  forbiddenRegex,
  forbiddenPaths,
  structuralPaths,
  classifyCommit,
  otherPlanningPaths,
} = require('./helpers/pr-branch-filter.cjs');
const { loadConfig } = require('../gsd-core/bin/lib/config-loader.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG_DEFAULTS_MANIFEST_PATH = path.join(
  REPO_ROOT, 'gsd-core', 'bin', 'shared', 'config-defaults.manifest.json',
);
const CONFIG_SCHEMA_MANIFEST_PATH = path.join(
  REPO_ROOT, 'gsd-core', 'bin', 'shared', 'config-schema.manifest.json',
);

// The workflow's `gsd_run`, for the fences that run under `sh`: forward slashes
// so that Git Bash reads the same paths on Windows.
const GSD_TOOLS = path.join(REPO_ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs').split(path.sep).join('/');
const GSD_RUN = `gsd_run() { "${process.execPath.split(path.sep).join('/')}" "${GSD_TOOLS}" "$@"; }`;

// ── Shared git-fixture primitives (L2, L4, L7, L8) ─────────────────────────

const INIT_REPO_COMMANDS = [
  ['-c', 'init.defaultBranch=main', 'init', '-q'],
  ['config', 'user.email', 'test@example.com'],
  ['config', 'user.name', 'Test User'],
  ['config', 'commit.gpgsign', 'false'],
];

// No kill bound (#7387).
function git(args, cwd) {
  return gitOrThrowAsync(args, { cwd });
}

async function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const args of INIT_REPO_COMMANDS) await git(args, dir);
}

async function commitAll(dir, message) {
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', message], dir);
}

function writeFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function uniqueTmpPath(prefix) {
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

describe('#2971 — pr-branch.md planning.pr_strict filter (failing-first)', () => {
  // ── L1: pure predicates (inline text fixtures, no disk) ─────────────────
  describe('L1: pure predicates over an inline workflow-text fixture', () => {
    const FIXTURE_TEXT = [
      'TRANSIENT_DIRS="phases quick research threads todos debug seeds codebase ui-reviews"',
      'STRUCTURAL_RE="^\\.planning/(STATE|ROADMAP|MILESTONES|PROJECT|REQUIREMENTS)\\.md$|^\\.planning/milestones/"',
    ].join('\n');
    const fixture = parseWorkflow(FIXTURE_TEXT);
    const strictOpts = { strict: true, transientDirs: fixture.transientDirs, structuralRe: fixture.structuralRe };
    const defaultOpts = { strict: false, transientDirs: fixture.transientDirs, structuralRe: fixture.structuralRe };

    test('1: [src/a.ts] includes in both modes', () => {
      assert.strictEqual(classifyCommit(['src/a.ts'], strictOpts), 'include');
      assert.strictEqual(classifyCommit(['src/a.ts'], defaultOpts), 'include');
    });

    test('2: [src/a.ts, .planning/phases/PLAN.md] includes in both modes', () => {
      const files = ['src/a.ts', '.planning/phases/PLAN.md'];
      assert.strictEqual(classifyCommit(files, strictOpts), 'include');
      assert.strictEqual(classifyCommit(files, defaultOpts), 'include');
    });

    test('3: [.planning/phases/PLAN.md] excludes in both modes', () => {
      const files = ['.planning/phases/PLAN.md'];
      assert.strictEqual(classifyCommit(files, strictOpts), 'exclude');
      assert.strictEqual(classifyCommit(files, defaultOpts), 'exclude');
    });

    test('4: [.planning/STATE.md] includes default, excludes strict', () => {
      const files = ['.planning/STATE.md'];
      assert.strictEqual(classifyCommit(files, defaultOpts), 'include');
      assert.strictEqual(classifyCommit(files, strictOpts), 'exclude');
    });

    test('5: [.planning/milestones/m1/x.md] includes default, excludes strict', () => {
      const files = ['.planning/milestones/m1/x.md'];
      assert.strictEqual(classifyCommit(files, defaultOpts), 'include');
      assert.strictEqual(classifyCommit(files, strictOpts), 'exclude');
    });

    test('6: [.planning/config.json] excludes in both modes (third bucket)', () => {
      const files = ['.planning/config.json'];
      assert.strictEqual(classifyCommit(files, defaultOpts), 'exclude');
      assert.strictEqual(classifyCommit(files, strictOpts), 'exclude');
    });

    test('7: [] excludes in both modes', () => {
      assert.strictEqual(classifyCommit([], defaultOpts), 'exclude');
      assert.strictEqual(classifyCommit([], strictOpts), 'exclude');
    });

    // #4447: a `.planning/`-only commit that mixes a structural path with a
    // non-structural planning path (transient-dir or the "other" bucket) is
    // the exact shape the workflow's prose could not classify — the four
    // arms as written never compute a total planning-file count, so they
    // cannot tell "only structural" from "structural plus something else".
    // The JS model here already resolves it correctly (`classifyCommit`'s
    // structural check has no upper bound against the total), so these pin
    // that behavior; the actual defect is fixed in the workflow prose itself
    // (see test 51).
    test('49: #4447 [.planning/STATE.md, .planning/phases/PLAN.md] (structural + transient, no code) includes default, excludes strict', () => {
      const files = ['.planning/STATE.md', '.planning/phases/PLAN.md'];
      assert.strictEqual(classifyCommit(files, defaultOpts), 'include');
      assert.strictEqual(classifyCommit(files, strictOpts), 'exclude');
    });

    test('50: #4447 [.planning/STATE.md, .planning/config.json] (structural + third-bucket, no code) includes default', () => {
      const files = ['.planning/STATE.md', '.planning/config.json'];
      assert.strictEqual(classifyCommit(files, defaultOpts), 'include');
    });

    test('8: [.planning/STATE.md, src/a.ts] — forbiddenPaths [] default, [.planning/STATE.md] strict', () => {
      const files = ['.planning/STATE.md', 'src/a.ts'];
      assert.deepStrictEqual(forbiddenPaths(files, defaultOpts), []);
      assert.deepStrictEqual(forbiddenPaths(files, strictOpts), ['.planning/STATE.md']);
    });

    test('9: LOOKALIKE [src/planning-inspect.cts] — forbiddenPaths [] in both modes', () => {
      const files = ['src/planning-inspect.cts'];
      assert.deepStrictEqual(forbiddenPaths(files, defaultOpts), []);
      assert.deepStrictEqual(forbiddenPaths(files, strictOpts), []);
    });

    test('10: LOOKALIKE [.planning-notes/x.md] — forbiddenPaths [] in both modes', () => {
      const files = ['.planning-notes/x.md'];
      assert.deepStrictEqual(forbiddenPaths(files, defaultOpts), []);
      assert.deepStrictEqual(forbiddenPaths(files, strictOpts), []);
    });

    test('11: LOOKALIKE [.planningX/x.md] — forbiddenPaths [] in both modes', () => {
      const files = ['.planningX/x.md'];
      assert.deepStrictEqual(forbiddenPaths(files, defaultOpts), []);
      assert.deepStrictEqual(forbiddenPaths(files, strictOpts), []);
    });

    test('12: BOUNDARY [.planning/phases.md] (file, stem equals a transient dir) — not forbidden default, forbidden strict', () => {
      const files = ['.planning/phases.md'];
      assert.deepStrictEqual(forbiddenPaths(files, defaultOpts), []);
      assert.deepStrictEqual(forbiddenPaths(files, strictOpts), ['.planning/phases.md']);
    });

    test('#7975: a .planning/tmp/ path does not reach the PR branch in either mode', () => {
      const files = ['.planning/tmp/gsd-release-map-v1.0/release-map.json'];
      for (const strict of [false, true]) {
        const opts = { ...readWorkflow(), strict };
        assert.deepStrictEqual(forbiddenPaths(files, opts), files);
        assert.strictEqual(classifyCommit(files, opts), 'exclude');
      }
    });

    test('13: BOUNDARY [.planning/phases/x.md] forbidden in both modes', () => {
      const files = ['.planning/phases/x.md'];
      assert.deepStrictEqual(forbiddenPaths(files, defaultOpts), ['.planning/phases/x.md']);
      assert.deepStrictEqual(forbiddenPaths(files, strictOpts), ['.planning/phases/x.md']);
    });

    test('14: every parsed transient dir forbids .planning/<d>/f.md in default mode', () => {
      for (const d of fixture.transientDirs) {
        const p = `.planning/${d}/f.md`;
        assert.deepStrictEqual(
          forbiddenPaths([p], defaultOpts), [p],
          `expected ${p} to be forbidden in default mode`,
        );
      }
    });

    test('15: every structural file is not forbidden default, forbidden strict', () => {
      // Pattern extracted verbatim from the workflow fixture — the shipped
      // STRUCTURAL_RE pattern IS the product under test (#3951).
      const structuralRe = new RegExp(fixture.structuralRe); // allow-adhoc-regex-escape: runtime-contract-is-the-product
      for (const name of ['STATE', 'ROADMAP', 'MILESTONES', 'PROJECT', 'REQUIREMENTS']) {
        const p = `.planning/${name}.md`;
        assert.ok(structuralRe.test(p), `fixture bug: STRUCTURAL_RE must accept ${p}`);
        assert.deepStrictEqual(forbiddenPaths([p], defaultOpts), [], `${p} must not be forbidden in default mode`);
        assert.deepStrictEqual(forbiddenPaths([p], strictOpts), [p], `${p} must be forbidden in strict mode`);
      }
    });

    test('16: LOOKALIKE structural names — structuralPaths [] (anchored), land in otherPlanningPaths default', () => {
      const files = ['.planning/STATEX.md', '.planning/STATE.md.bak'];
      assert.deepStrictEqual(structuralPaths(files, defaultOpts), []);
      assert.deepStrictEqual(
        otherPlanningPaths(files, defaultOpts).sort(),
        [...files].sort(),
      );
    });

    test('17: CRLF string form classifies/filters identically to the LF array form', () => {
      const crlf = '.planning/phases/a.md\r\nsrc/b.ts\r\n';
      const arr = ['.planning/phases/a.md', 'src/b.ts'];
      for (const opts of [defaultOpts, strictOpts]) {
        assert.strictEqual(classifyCommit(crlf, opts), classifyCommit(arr, opts));
        assert.deepStrictEqual(forbiddenPaths(crlf, opts), forbiddenPaths(arr, opts));
      }
    });

    test('18: parseWorkflow throws on an absent declaration, and names the count on a duplicate', () => {
      assert.throws(
        () => parseWorkflow('no declarations here\n'),
        /no TRANSIENT_DIRS declaration/,
      );
      assert.throws(
        () => parseWorkflow('TRANSIENT_DIRS="a b"\n'),
        /no STRUCTURAL_RE declaration/,
      );
      const dupTransient = [
        'TRANSIENT_DIRS="a b"',
        'TRANSIENT_DIRS="a b"',
        'STRUCTURAL_RE="^\\.planning/STATE\\.md$"',
      ].join('\n');
      assert.throws(
        () => parseWorkflow(dupTransient),
        /TRANSIENT_DIRS declared 2 times/,
      );
      const dupStructural = [
        'TRANSIENT_DIRS="a b"',
        'STRUCTURAL_RE="^\\.planning/STATE\\.md$"',
        'STRUCTURAL_RE="^\\.planning/STATE\\.md$"',
      ].join('\n');
      assert.throws(
        () => parseWorkflow(dupStructural),
        /STRUCTURAL_RE declared 2 times/,
      );
    });
  });

  // ── L2: the real create_pr_branch recipe, executed against real git ─────
  describe('L2: create_pr_branch recipe (real git)', () => {
    const activeDirs = [];

    function trackDir(dir) {
      activeDirs.push(dir);
      return dir;
    }

    function teardown() {
      while (activeDirs.length) cleanup(activeDirs.pop());
    }

    function currentTransientDirs() {
      return readWorkflow().transientDirs;
    }

    /**
     * Builds a fixture repo:
     *   main:    code.txt, (unless noPlanning) .planning/STATE.md,
     *            .planning/phases/old.md
     *   feature: c1 modifies code.txt + .planning/STATE.md, ADDS
     *            .planning/phases/new.md; c2 modifies code.txt AND the same
     *            .planning/phases/new.md (unless planningOnlySecondCommit,
     *            in which case c2 touches ONLY .planning/phases/new.md).
     *   prbranch: checked out from main (or from main + a conflicting extra
     *            commit on main, when conflict is true).
     */
    async function buildFixture({ noPlanning = false, conflict = false, planningOnlySecondCommit = false } = {}) {
      const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-')));
      await initRepo(dir);
      writeFile(dir, 'code.txt', 'line1\n');
      if (!noPlanning) {
        writeFile(dir, '.planning/STATE.md', 'state v1\n');
        writeFile(dir, '.planning/phases/old.md', 'old plan\n');
      }
      await commitAll(dir, 'chore: base');
      await git(['branch', 'feature'], dir);

      await git(['checkout', '-q', 'feature'], dir);
      writeFile(dir, 'code.txt', 'line1-c1\n');
      writeFile(dir, '.planning/STATE.md', 'state v2\n');
      writeFile(dir, '.planning/phases/new.md', 'new plan v1\n');
      await commitAll(dir, 'feat: c1');

      if (planningOnlySecondCommit) {
        writeFile(dir, '.planning/phases/new.md', 'new plan v2\n');
        await commitAll(dir, 'docs: c2 planning-only');
      } else {
        writeFile(dir, 'code.txt', 'line1-c1\nline2\n');
        writeFile(dir, '.planning/phases/new.md', 'new plan v2\n');
        await commitAll(dir, 'feat: c2');
      }

      await git(['checkout', '-q', 'main'], dir);
      if (conflict) {
        writeFile(dir, 'code.txt', 'line1-main\n');
        await commitAll(dir, 'chore: main conflicting edit');
      }
      await git(['checkout', '-q', '-b', 'prbranch', 'main'], dir);
      return dir;
    }

    function readWorkflowText() {
      return fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    }

    // Builds the exact fixture script L2 executes: fixed shell vars plus the
    // REAL create_pr_branch cherry-pick loop extracted verbatim from
    // pr-branch.md — not a hand-written mirror of it. NOTE: INCLUDED_COMMITS
    // here is deliberately ALL commits `main..feature`; this layer is only
    // proving the filter recipe (rm/checkout/conflict-halt/empty-skip), not
    // `analyze_commits`' include/exclude classification, which L1 covers.
    function buildRecipeScript(filterPaths) {
      return [
        'set -u',
        'CURRENT_BRANCH=feature',
        'PR_BRANCH=prbranch',
        'TARGET=main',
        'PROJECT_ROOT=$PWD',
        // FORBIDDEN_RE/STRUCTURAL_RE are referenced by the #4606 third-bucket
        // conflict-resolution block inside the extracted loop; this layer
        // only exercises the filter recipe (rm/checkout/conflict-halt/empty-
        // skip), so an always-false pattern is enough — no fixture here
        // constructs a third-bucket conflict.
        'FORBIDDEN_RE="^\\.planning/NEVER_MATCH_4606_TEST_SENTINEL$"',
        'STRUCTURAL_RE="^\\.planning/NEVER_MATCH_4606_TEST_SENTINEL$"',
        'INCLUDED_COMMITS=$(git rev-list --reverse main..feature)',
        // Newline-joined (#4605) — the real loop reads $FILTER_PATHS one path
        // per LINE via `while IFS= read -r`, not space-split, so a fixture
        // that space-joined this (the pre-#4605 test-side form) would feed
        // the whole list as a single bogus path.
        `FILTER_PATHS="${filterPaths.join('\n')}"`,
        extractPickLoop(readWorkflowText()),
      ].join('\n');
    }

    // No kill bound (#7387). A child that did not run to completion throws, so
    // test 25's non-zero exit is always the recipe's own.
    async function runFilterLoop(repoDir, { strict, transientDirs }) {
      const filterPaths = strict ? ['.planning/'] : transientDirs.map((d) => `.planning/${d}/`);
      const script = buildRecipeScript(filterPaths);
      const result = await runSeamAsync('sh', ['-c', script], { cwd: repoDir });
      return toLegacyResult(requireExited(result, 'filter loop'));
    }

    test('19: REGRESSION default — old.md is never staged as deleted', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture();
      try {
        const result = await runFilterLoop(dir, { strict: false, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const lines = (await git(['diff', '--name-status', 'main..prbranch'], dir))
          .split('\n').map((s) => s.trim()).filter(Boolean);
        const deletedOld = lines.some((l) => l.startsWith('D') && l.includes('.planning/phases/old.md'));
        assert.strictEqual(deletedOld, false, `old.md must never be deleted; diff lines: ${lines.join(' | ')}`);
      } finally {
        teardown();
      }
    });

    test('20: REGRESSION strict — base planning tree is never deleted', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture();
      try {
        const result = await runFilterLoop(dir, { strict: true, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const tree = (await git(['ls-tree', '-r', '--name-only', 'prbranch', '--', '.planning'], dir))
          .split('\n').map((s) => s.trim()).filter(Boolean);
        assert.ok(tree.includes('.planning/STATE.md'), `expected .planning/STATE.md in ${tree.join(', ')}`);
        assert.ok(tree.includes('.planning/phases/old.md'), `expected .planning/phases/old.md in ${tree.join(', ')}`);
      } finally {
        teardown();
      }
    });

    test('21: REGRESSION default — both c1 and c2 land', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture();
      try {
        const result = await runFilterLoop(dir, { strict: false, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const count = parseInt((await git(['rev-list', '--count', 'main..prbranch'], dir)).trim(), 10);
        assert.strictEqual(count, 2, 'both c1 and c2 must land as commits on prbranch');
        const codeContent = fs.readFileSync(path.join(dir, 'code.txt'), 'utf-8');
        assert.ok(codeContent.includes('line2'), `expected c2's line in code.txt, got: ${codeContent}`);
      } finally {
        teardown();
      }
    });

    test('22: REGRESSION strict — both c1 and c2 land', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture();
      try {
        const result = await runFilterLoop(dir, { strict: true, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const count = parseInt((await git(['rev-list', '--count', 'main..prbranch'], dir)).trim(), 10);
        assert.strictEqual(count, 2, 'both c1 and c2 must land as commits on prbranch');
        const codeContent = fs.readFileSync(path.join(dir, 'code.txt'), 'utf-8');
        assert.ok(codeContent.includes('line2'), `expected c2's line in code.txt, got: ${codeContent}`);
      } finally {
        teardown();
      }
    });

    test('23: default end-to-end — diff carries code + STATE.md, nothing forbidden-default', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture();
      try {
        const result = await runFilterLoop(dir, { strict: false, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const files = (await git(['diff', '--name-only', 'main..prbranch'], dir))
          .split('\n').map((s) => s.trim()).filter(Boolean);
        assert.ok(files.includes('code.txt'), `expected code.txt in ${files.join(', ')}`);
        assert.ok(files.includes('.planning/STATE.md'), `expected .planning/STATE.md in ${files.join(', ')}`);
        const re = forbiddenRegex({ strict: false, transientDirs });
        assert.deepStrictEqual(files.filter((f) => re.test(f)), []);
      } finally {
        teardown();
      }
    });

    test('24: strict end-to-end — diff carries code, nothing under .planning/', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture();
      try {
        const result = await runFilterLoop(dir, { strict: true, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const files = (await git(['diff', '--name-only', 'main..prbranch'], dir))
          .split('\n').map((s) => s.trim()).filter(Boolean);
        assert.ok(files.includes('code.txt'), `expected code.txt in ${files.join(', ')}`);
        assert.deepStrictEqual(files.filter((f) => f.startsWith('.planning/')), []);
      } finally {
        teardown();
      }
    });

    test('25: NEGATIVE — a real code conflict is not swallowed by the filter, and the halt path fully unwinds the partial prbranch', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture({ conflict: true });
      try {
        const result = await runFilterLoop(dir, { strict: false, transientDirs });
        assert.notStrictEqual(result.status, 0, 'a genuine code conflict must not exit 0');
        assert.ok(
          result.stderr.includes('Conflict outside the .planning/ filter'),
          `expected the real halt message in stderr, got: ${result.stderr}`,
        );
        const currentBranch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim();
        assert.strictEqual(
          currentBranch, 'feature',
          `expected the halt path to restore CURRENT_BRANCH (feature), got: ${currentBranch}`,
        );
        await assert.rejects(
          () => git(['rev-parse', '--verify', 'prbranch'], dir),
          /.*/,
          'expected the partial prbranch to be deleted by the halt path, not left stranded mid cherry-pick',
        );
      } finally {
        teardown();
      }
    });

    test('26: BOUNDARY — main tracks no .planning/ at all; loop still exits 0, both commits land', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture({ noPlanning: true });
      try {
        const result = await runFilterLoop(dir, { strict: false, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const count = parseInt((await git(['rev-list', '--count', 'main..prbranch'], dir)).trim(), 10);
        assert.strictEqual(count, 2);
      } finally {
        teardown();
      }
    });

    test('27: BOUNDARY strict — a planning-only c2 is excluded, only c1 lands', async () => {
      const transientDirs = currentTransientDirs();
      const dir = await buildFixture({ planningOnlySecondCommit: true });
      try {
        const result = await runFilterLoop(dir, { strict: true, transientDirs });
        assert.strictEqual(result.status, 0, `filter loop failed: ${result.stderr}`);
        const count = parseInt((await git(['rev-list', '--count', 'main..prbranch'], dir)).trim(), 10);
        assert.strictEqual(count, 1, 'a commit touching only .planning/ must not land under strict mode');
      } finally {
        teardown();
      }
    });
  });

  // ── L3: planning.pr_strict registration through the real CLI/config ─────
  describe('L3: planning.pr_strict config key registration', () => {
    const activeDirs = [];
    function trackDir(dir) {
      activeDirs.push(dir);
      return dir;
    }
    function teardown() {
      while (activeDirs.length) cleanup(activeDirs.pop());
    }

    test('28: no config.json at all -> config-get planning.pr_strict --raw is false, not "Key not found"', () => {
      const dir = trackDir(createTempProject());
      try {
        const res = runGsdTools(['query', 'config-get', 'planning.pr_strict', '--raw'], dir);
        assert.ok(res.success, `expected success, got: ${res.error}`);
        assert.strictEqual(res.output, 'false');
      } finally {
        teardown();
      }
    });

    test('29: {"planning":{"pr_strict":true}} -> prints true', () => {
      const dir = trackDir(createTempProject());
      try {
        fs.writeFileSync(
          path.join(dir, '.planning', 'config.json'),
          JSON.stringify({ planning: { pr_strict: true } }),
        );
        const res = runGsdTools(['query', 'config-get', 'planning.pr_strict', '--raw'], dir);
        assert.ok(res.success, `expected success, got: ${res.error}`);
        assert.strictEqual(res.output, 'true');
      } finally {
        teardown();
      }
    });

    test('30: {"planning":{"pr_strict":false}} -> prints false', () => {
      const dir = trackDir(createTempProject());
      try {
        fs.writeFileSync(
          path.join(dir, '.planning', 'config.json'),
          JSON.stringify({ planning: { pr_strict: false } }),
        );
        const res = runGsdTools(['query', 'config-get', 'planning.pr_strict', '--raw'], dir);
        assert.ok(res.success, `expected success, got: ${res.error}`);
        assert.strictEqual(res.output, 'false');
      } finally {
        teardown();
      }
    });

    test('31: config-set planning.pr_strict true exits 0 and round-trips through config-get', () => {
      const dir = trackDir(createTempProject());
      try {
        const setRes = runGsdTools(['config-set', 'planning.pr_strict', 'true'], dir);
        assert.ok(setRes.success, `config-set failed: ${setRes.error}`);
        const getRes = runGsdTools(['query', 'config-get', 'planning.pr_strict', '--raw'], dir);
        assert.ok(getRes.success, `config-get failed: ${getRes.error}`);
        assert.strictEqual(getRes.output, 'true');
      } finally {
        teardown();
      }
    });

    test('32: config-set planning.pr_stric true (typo) is rejected with a non-zero exit', () => {
      const dir = trackDir(createTempProject());
      try {
        const res = runGsdTools(['config-set', 'planning.pr_stric', 'true'], dir);
        assert.ok(!res.success, 'a typo\'d key must not be accepted');
        assert.notStrictEqual(res.exitCode, 0);
      } finally {
        teardown();
      }
    });

    test('33: config-defaults.manifest.json parses and planning.pr_strict is strictly false', () => {
      const manifest = JSON.parse(fs.readFileSync(CONFIG_DEFAULTS_MANIFEST_PATH, 'utf-8'));
      assert.strictEqual(
        manifest.planning && manifest.planning.pr_strict,
        false,
        'planning.pr_strict must be present and strictly false (not truthy, not absent)',
      );
    });

    test('34: config-schema.manifest.json validKeys includes planning.pr_strict', () => {
      const schema = JSON.parse(fs.readFileSync(CONFIG_SCHEMA_MANIFEST_PATH, 'utf-8'));
      assert.ok(
        Array.isArray(schema.validKeys) && schema.validKeys.includes('planning.pr_strict'),
        'config-schema.manifest.json validKeys must include "planning.pr_strict"',
      );
    });

    test('35: loadConfig resolves the flat root alias {"pr_strict":true} -> config.pr_strict === true', () => {
      const dir = trackDir(createTempProject());
      try {
        fs.writeFileSync(
          path.join(dir, '.planning', 'config.json'),
          JSON.stringify({ pr_strict: true }),
        );
        const config = loadConfig(stubProjectContext(dir));
        assert.strictEqual(config.pr_strict, true);
      } finally {
        teardown();
      }
    });

    test('36: loadConfig on {} yields pr_strict === false', () => {
      const dir = trackDir(createTempProject());
      try {
        fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({}));
        const config = loadConfig(stubProjectContext(dir));
        assert.strictEqual(config.pr_strict, false);
      } finally {
        teardown();
      }
    });

    // #7311: the loader reads a top-level `pr_strict`, so the workflow's own
    // mode block must too. It runs as shipped, against the real config-get.
    for (const [label, config, mode, strict] of [
      ['no config', null, 'default', 'false'],
      ['nested true', { planning: { pr_strict: true } }, 'strict', 'true'],
      ['nested false', { planning: { pr_strict: false } }, 'default', 'false'],
      ['flat true', { pr_strict: true }, 'strict', 'true'],
      ['flat false', { pr_strict: false }, 'default', 'false'],
      ['flat false, nested true', { pr_strict: false, planning: { pr_strict: true } }, 'strict', 'true'],
      ['flat true, nested false', { pr_strict: true, planning: { pr_strict: false } }, 'strict', 'true'],
      ['flat "yes"', { pr_strict: 'yes' }, 'default', 'false'],
    ]) {
      test(`#7311 mode block, ${label} -> ${mode}`, async () => {
        const dir = trackDir(createTempProject());
        const home = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7311-home-')));
        const tmp = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7311-sh-')));
        try {
          if (config) fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(config));
          const file = path.join(tmp, 'mode.sh');
          fs.writeFileSync(file, [
            GSD_RUN,
            extractBashBlockContaining(fs.readFileSync(WORKFLOW_PATH, 'utf-8'), 'config-get planning.pr_strict'),
            'printf \'%s %s\' "$PR_MODE" "$PR_STRICT"',
          ].join('\n'));
          const result = await runSeamAsync('sh', [file], {
            cwd: dir,
            env: { ...process.env, GSD_HOME: home, GSD_PROJECT: '', GSD_WORKSTREAM: '' },
          });
          throwIfFailed(result, 'mode block');
          assert.strictEqual(result.stdout, `${mode} ${strict}`);
        } finally {
          teardown();
        }
      });
    }
  });

  // ── L4: the issue's load-bearing worktree claim, EXECUTED not asserted ──
  describe('L4: worktree materialization (issue #2971 load-bearing claim)', () => {
    const activeDirs = [];
    const activeWorktrees = [];

    async function teardown() {
      while (activeWorktrees.length) {
        const { repoDir, worktreeDir } = activeWorktrees.pop();
        try {
          await git(['worktree', 'remove', '--force', worktreeDir], repoDir);
        } catch (_) {
          // best-effort; cleanup() below still removes the directory.
        }
        cleanup(worktreeDir);
      }
      while (activeDirs.length) cleanup(activeDirs.pop());
    }

    test('37: gitignored .planning/ never reaches a linked worktree (commit_docs:false is broken for parallel executors)', async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-wt-ignored-'));
      activeDirs.push(repoDir);
      try {
        await initRepo(repoDir);
        writeFile(repoDir, '.gitignore', '.planning/\n');
        writeFile(repoDir, '.planning/STATE.md', 'state\n');
        writeFile(repoDir, 'README.md', '# repo\n');
        await commitAll(repoDir, 'chore: base (planning gitignored)');
        const sha = (await git(['rev-parse', 'HEAD'], repoDir)).trim();

        const worktreeDir = uniqueTmpPath('gsd-prbranch-wt-linked');
        await git(['worktree', 'add', worktreeDir, sha], repoDir);
        activeWorktrees.push({ repoDir, worktreeDir });

        assert.strictEqual(
          fs.existsSync(path.join(worktreeDir, '.planning')),
          false,
          'a worktree built from a commit whose .planning/ was gitignored (never tracked) must not contain .planning/',
        );
      } finally {
        await teardown();
      }
    });

    test('38: committed .planning/PLAN.md exists in a linked worktree (commit_docs:true + planning.pr_strict is the working combination)', async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-wt-committed-'));
      activeDirs.push(repoDir);
      try {
        await initRepo(repoDir);
        writeFile(repoDir, '.planning/PLAN.md', '# Plan\n');
        writeFile(repoDir, 'README.md', '# repo\n');
        await commitAll(repoDir, 'chore: base (planning committed)');
        const sha = (await git(['rev-parse', 'HEAD'], repoDir)).trim();

        const worktreeDir = uniqueTmpPath('gsd-prbranch-wt-committed-linked');
        await git(['worktree', 'add', worktreeDir, sha], repoDir);
        activeWorktrees.push({ repoDir, worktreeDir });

        assert.ok(
          fs.existsSync(path.join(worktreeDir, '.planning', 'PLAN.md')),
          '.planning/PLAN.md must exist inside a worktree built from a commit that tracked it',
        );
      } finally {
        await teardown();
      }
    });
  });

  // ── L5: fast-check properties ─────────────────────────────────────────
  describe('L5: fast-check properties', () => {
    function buildPool(transientDirs) {
      const transientPaths = transientDirs.flatMap((d) => [`.planning/${d}/f.md`, `.planning/${d}/sub/g.md`]);
      const structuralPathsPool = [
        '.planning/STATE.md',
        '.planning/ROADMAP.md',
        '.planning/MILESTONES.md',
        '.planning/PROJECT.md',
        '.planning/REQUIREMENTS.md',
        '.planning/milestones/m1/x.md',
      ];
      const thirdBucket = ['.planning/config.json', '.planning/notes.md'];
      const nonPlanning = ['src/a.ts', 'docs/readme.md', 'package.json', 'src/planning-inspect.cts'];
      return fc.constantFrom(...transientPaths, ...structuralPathsPool, ...thirdBucket, ...nonPlanning);
    }

    test('39: forbiddenPaths(strict) is a superset of forbiddenPaths(default)', () => {
      const { transientDirs, structuralRe } = readWorkflow();
      const pool = buildPool(transientDirs);
      fc.assert(
        fc.property(fc.array(pool, { maxLength: 12 }), (files) => {
          const strictSet = new Set(forbiddenPaths(files, { strict: true, transientDirs, structuralRe }));
          const defaultSet = new Set(forbiddenPaths(files, { strict: false, transientDirs, structuralRe }));
          for (const f of defaultSet) {
            assert.ok(strictSet.has(f), `${f} forbidden in default mode but not in strict mode`);
          }
        }),
        { seed: 2971, numRuns: 300 },
      );
    });

    test('40: forbiddenPaths(strict) equals exactly the members matching /^\\.planning\\//', () => {
      const { transientDirs, structuralRe } = readWorkflow();
      const pool = buildPool(transientDirs);
      fc.assert(
        fc.property(fc.array(pool, { maxLength: 12 }), (files) => {
          const actual = forbiddenPaths(files, { strict: true, transientDirs, structuralRe }).sort();
          const expected = files.filter((f) => /^\.planning\//.test(f)).sort();
          assert.deepStrictEqual(actual, expected);
        }),
        { seed: 2971, numRuns: 300 },
      );
    });

    test('41: no path outside .planning/ is ever in forbiddenPaths, either mode', () => {
      const { transientDirs, structuralRe } = readWorkflow();
      const pool = buildPool(transientDirs);
      fc.assert(
        fc.property(fc.array(pool, { maxLength: 12 }), (files) => {
          for (const strict of [true, false]) {
            const result = forbiddenPaths(files, { strict, transientDirs, structuralRe });
            for (const f of result) {
              assert.ok(f.startsWith('.planning/'), `${f} is outside .planning/ but was forbidden (strict=${strict})`);
            }
          }
        }),
        { seed: 2971, numRuns: 300 },
      );
    });

    test('42: strict mode classifyCommit is include iff a member is outside .planning/', () => {
      const { transientDirs, structuralRe } = readWorkflow();
      const pool = buildPool(transientDirs);
      fc.assert(
        fc.property(fc.array(pool, { maxLength: 12 }), (files) => {
          const actual = classifyCommit(files, { strict: true, transientDirs, structuralRe });
          const expected = files.some((f) => !/^\.planning\//.test(f)) ? 'include' : 'exclude';
          assert.strictEqual(actual, expected);
        }),
        { seed: 2971, numRuns: 300 },
      );
    });
  });

  // ── L6: drift guard over the shipped workflow (prose) ────────────────
  describe('L6: drift guard over the shipped workflow (prose)', () => {
    test('43: workflow declares TRANSIENT_DIRS/STRUCTURAL_RE exactly once; 10 dirs incl. phases + ui-reviews + tmp', () => {
      const { transientDirs } = readWorkflow();
      assert.strictEqual(transientDirs.length, 10, `expected 10 transient dirs, got: ${transientDirs.join(', ')}`);
      assert.ok(transientDirs.includes('phases'));
      assert.ok(transientDirs.includes('ui-reviews'));
      assert.ok(transientDirs.includes('tmp'));
    });

    test('44: verify step derives from FORBIDDEN_RE, not the old unconditional wc -l count', () => {
      const text = readFileNormalized(WORKFLOW_PATH);
      const occurrences = (text.match(/FORBIDDEN_RE/g) || []).length;
      assert.ok(
        occurrences >= 2,
        `expected FORBIDDEN_RE to appear at least twice (declaration + use), found ${occurrences}`,
      );
      assert.ok(
        !text.includes('grep "^\\.planning/" | wc -l'),
        'the old unconditional `grep "^\\.planning/" | wc -l` count must be gone',
      );
    });

    test('45: create_pr_branch recipe carries every command shape L2 proved correct, in the load-bearing order', () => {
      const text = readFileNormalized(WORKFLOW_PATH);
      const required = [
        'git rm -r -f -q --ignore-unmatch --',
        'git checkout HEAD --',
        '--diff-filter=U',
        'git cherry-pick --quit',
      ];
      for (const needle of required) {
        assert.ok(text.includes(needle), `workflow is missing required recipe fragment: ${needle}`);
      }

      const loop = extractPickLoop(text);
      assert.ok(loop.length > 0, 'extractPickLoop must find exactly one canonical cherry-pick loop');

      const rmIndex = loop.indexOf('git rm -r -f -q --ignore-unmatch --');
      const checkoutIndex = loop.indexOf('git checkout HEAD --');
      assert.ok(rmIndex >= 0 && checkoutIndex >= 0, 'both rm and checkout forms must appear inside the extracted loop');
      assert.ok(
        rmIndex < checkoutIndex,
        'order is load-bearing: `git rm -r -f -q --ignore-unmatch --` must run BEFORE `git checkout HEAD --` — '
          + 'reversing it would restore the target branch\'s file and then immediately delete it, corrupting the PR branch',
      );
    });

    test('46: the old un-stage form is gone', () => {
      const text = readFileNormalized(WORKFLOW_PATH);
      assert.ok(
        !text.includes('git rm -r --cached ".planning/'),
        'the old unconditional `git rm -r --cached ".planning/` form must be removed',
      );
    });

    test('47: the workflow reads the config key', () => {
      const text = readFileNormalized(WORKFLOW_PATH);
      assert.ok(text.includes('config-get planning.pr_strict'), 'workflow must call config-get planning.pr_strict');
    });

    test('48: success criteria no longer claim an unconditional zero', () => {
      const text = readFileNormalized(WORKFLOW_PATH);
      assert.ok(
        !text.includes('- [ ] No .planning/ files in PR branch diff'),
        'the unconditional "No .planning/ files in PR branch diff" success line must be removed/replaced',
      );
    });

    // #4447: this pins the actual documented defect — ambiguous prose read by
    // an LLM executing the workflow, not the already-correct JS model in
    // pr-branch-filter.cjs (see tests 49/50). Before the fix, `analyze_commits`
    // computed FILES/NON_PLANING/STRUCTURAL but never a total planning-file
    // count, so its four classification arms had no way to distinguish
    // "only structural" `.planning/` commits from "structural plus a
    // transient/other `.planning/` path" — that second shape matched none of
    // the four arms and was silently dropped, breaking STATE.md's per-commit
    // revision chain in default mode. This must FAIL against the original
    // (unedited) step text, which had no `PLANNING_COUNT=` assignment at all.
    test('51: #4447 analyze_commits computes an explicit total .planning/ file count (PLANNING_COUNT), closing the gap that let a structural+transient/other planning commit match none of the four classification arms', () => {
      const text = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
      const stepMatch = text.match(/<step name="analyze_commits">([\s\S]{0,20000}?)<\/step>/);
      assert.ok(stepMatch, 'analyze_commits step not found in pr-branch.md');
      assert.match(
        stepMatch[1],
        /^PLANNING_COUNT=\$\(/m,
        'analyze_commits must compute an explicit total planning-file count via a real shell '
          + 'assignment (PLANNING_COUNT=$(...)) so the classification arms can distinguish '
          + '"only structural" planning commits from "structural plus transient/other" ones',
      );
    });
  });

  // ── L7: #4605/#4606 real bash execution over the full extracted recipe ──
  describe('L7: #4605 MILESTONE_PHASES_RE discovery + #4606 third-bucket conflict resolution (real git + real bash)', () => {
    const activeDirs = [];
    function trackDir(dir) {
      activeDirs.push(dir);
      return dir;
    }
    function teardown() {
      while (activeDirs.length) cleanup(activeDirs.pop());
    }

    function readWorkflowText() {
      return fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    }

    // Windows: `execFileSync('sh', ['-c', script], ...)` passes a large,
    // multi-line, quote-heavy `script` as a single argv element. POSIX hands
    // that straight to execve with no re-parsing, but Windows processes only
    // ever receive ONE command-line string, so Node's uv layer must serialize
    // argv into it using the MS CRT backslash-quote quoting convention. Git
    // for Windows' `sh.exe` is an MSYS2/Cygwin binary: it decodes that
    // command line with Cygwin's OWN argv parser, not the CRT one Node
    // assumes, and the two diverge on long arguments containing many nested
    // double quotes and heredoc markers (test 54's extracted recipe carries
    // ~9.5KB, 170 lines, 82 double quotes, and 2 heredoc markers vs. test 53's
    // ~1.4KB/22-line script, the smallest of the three — see investigation
    // notes). That divergence is exactly what CI observed: an `if`/`fi`
    // pairing broken mid-script on Windows only, with `bash -n` clean on the
    // identical LF-only text. Routing the script through the filesystem
    // instead of argv sidesteps the whole encode/decode mismatch: the only
    // thing that reaches Windows' command-line serialization is a short
    // temp-file path with no embedded quotes or newlines to mis-escape.
    async function runShScript(script, cwd) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-script-'));
      const scriptPath = path.join(tmpDir, 'recipe.sh');
      try {
        fs.writeFileSync(scriptPath, script);
        const result = await runSeamAsync('sh', [scriptPath], { cwd });
        throwIfFailed(result, 'recipe script');
        return result.stdout;
      } finally {
        cleanup(tmpDir);
      }
    }

    // The canonical declarations block: TRANSIENT_DIRS/STRUCTURAL_RE/
    // MILESTONE_PHASES_RE, extracted verbatim — not hand-copied — so this
    // layer runs the ACTUAL shipped values, not a mirror of them.
    function declarationsBlock() {
      return extractBashBlockContaining(readWorkflowText(), 'MILESTONE_PHASES_RE=');
    }

    // The mode-derivation block (FILTER_PATHS/FORBIDDEN_RE/MILESTONE_PHASE_DIRS),
    // extracted verbatim.
    function derivationBlock() {
      return extractBashBlockContaining(readWorkflowText(), 'MILESTONE_PHASE_DIRS=');
    }

    test('52: #4605 MILESTONE_PHASE_DIRS discovers a nested <slug>-phases/ dir, including one whose slug contains a space, as its own FILTER_PATHS line', async () => {
      const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-milestone-')));
      fs.mkdirSync(path.join(dir, '.planning', 'milestones', 'v1.0-phases', '03-live'), { recursive: true });
      writeFile(dir, '.planning/milestones/v1.0-phases/03-live/PLAN.md', '# plan\n');
      fs.mkdirSync(path.join(dir, '.planning', 'milestones', 'My Milestone-phases'), { recursive: true });
      writeFile(dir, '.planning/milestones/My Milestone-phases/PLAN.md', '# plan\n');
      // A non-`-phases` milestone directory must NOT be swept up by MILESTONE_PHASE_DIRS.
      fs.mkdirSync(path.join(dir, '.planning', 'milestones', 'v1.0-notes'), { recursive: true });
      try {
        const script = [
          'set -u',
          'PR_STRICT=false',
          'PROJECT_ROOT=$PWD',
          declarationsBlock(),
          derivationBlock(),
          'printf \'%s\' "$FILTER_PATHS"',
        ].join('\n');
        const stdout = await runShScript(script, dir);
        const lines = stdout.split('\n').filter(Boolean);
        assert.ok(
          lines.includes('.planning/milestones/v1.0-phases/'),
          `expected .planning/milestones/v1.0-phases/ in FILTER_PATHS lines: ${JSON.stringify(lines)}`,
        );
        assert.ok(
          lines.includes('.planning/milestones/My Milestone-phases/'),
          `expected the space-slug milestone-phases dir in FILTER_PATHS lines: ${JSON.stringify(lines)}`,
        );
        assert.ok(
          !lines.some((l) => l.includes('v1.0-notes')),
          `a non-"-phases" milestones/ subdirectory must not appear in FILTER_PATHS lines: ${JSON.stringify(lines)}`,
        );
      } finally {
        teardown();
      }
    });

    test('53: #4605 a nested <slug>-phases/ file is NOT structural (STRUCTURAL_RE), so it falls to MILESTONE_PHASES_RE/FILTER_PATHS instead', async () => {
      const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-milestone-structural-')));
      try {
        const script = [
          'set -u',
          declarationsBlock(),
          'printf \'structural=\' ; echo ".planning/milestones/v1.0-phases/03-live/PLAN.md" | grep -Ec "$STRUCTURAL_RE" || true',
          'printf \'phases=\'     ; echo ".planning/milestones/v1.0-phases/03-live/PLAN.md" | grep -Ec "$MILESTONE_PHASES_RE" || true',
          'printf \'topfile=\'    ; echo ".planning/milestones/v1.0-ROADMAP.md" | grep -Ec "$STRUCTURAL_RE" || true',
        ].join('\n');
        const stdout = await runShScript(script, dir);
        assert.ok(stdout.includes('structural=0'), `expected structural=0, got: ${stdout}`);
        assert.ok(stdout.includes('phases=1'), `expected phases=1, got: ${stdout}`);
        assert.ok(stdout.includes('topfile=1'), `expected topfile=1 (a direct milestones/ file stays structural), got: ${stdout}`);
      } finally {
        teardown();
      }
    });

    // #4606: a commit touching ONLY a third-bucket path (.planning/config.json
    // — neither transient nor structural) is excluded from the PR branch, so
    // when a LATER included commit reuses that same path, cherry-pick's 3-way
    // merge sees a base state (the excluded commit's edit) the PR branch never
    // received, and reports a genuine content conflict on a path this command
    // was never asked to filter. Pins the fix: the conflict is resolved via
    // `git checkout --theirs`, not the unconditional halt.
    test('54: #4606 a third-bucket conflict from an excluded intervening commit resolves via checkout --theirs, not a halt', async () => {
      const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-4606-')));
      await initRepo(dir);
      writeFile(dir, 'code.txt', 'line1\n');
      writeFile(dir, '.planning/config.json', '{"v":1}\n');
      await commitAll(dir, 'chore: base');
      await git(['branch', 'feature'], dir);

      await git(['checkout', '-q', 'feature'], dir);
      // c1: EXCLUDED — touches only the third-bucket path.
      writeFile(dir, '.planning/config.json', '{"v":2}\n');
      await commitAll(dir, 'chore: c1 planning-only (excluded)');
      const c1 = (await git(['rev-parse', 'HEAD'], dir)).trim();
      // c2: INCLUDED — mixed code + the same third-bucket path.
      writeFile(dir, 'code.txt', 'line1\nline2\n');
      writeFile(dir, '.planning/config.json', '{"v":3}\n');
      await commitAll(dir, 'feat: c2 (includes third-bucket edit)');
      const c2 = (await git(['rev-parse', 'HEAD'], dir)).trim();

      await git(['checkout', '-q', 'main'], dir);
      await git(['checkout', '-q', '-b', 'prbranch', 'main'], dir);

      try {
        const script = [
          'set -u',
          'CURRENT_BRANCH=feature',
          'PR_BRANCH=prbranch',
          'TARGET=main',
          'PR_STRICT=false',
          'PROJECT_ROOT=$PWD',
          declarationsBlock(),
          derivationBlock(),
          `INCLUDED_COMMITS="${c2}"`,
          extractPickLoop(readWorkflowText()),
        ].join('\n');
        await runShScript(script, dir);

        const count = parseInt((await git(['rev-list', '--count', 'main..prbranch'], dir)).trim(), 10);
        assert.strictEqual(count, 1, 'exactly c2 must land on prbranch (c1 was never even attempted)');
        const prbranchLog = await git(['rev-list', 'prbranch'], dir);
        assert.ok(!prbranchLog.includes(c1), 'the excluded c1 must not be an ancestor of prbranch');
        const configContent = await git(['show', 'prbranch:.planning/config.json'], dir);
        assert.strictEqual(
          configContent.trim(), '{"v":3}',
          `expected c2's own (theirs) content to win the third-bucket conflict, got: ${configContent}`,
        );
        const codeContent = fs.readFileSync(path.join(dir, 'code.txt'), 'utf-8');
        assert.ok(codeContent.includes('line2'), `expected c2's code change to land, got: ${codeContent}`);
      } catch (err) {
        assert.fail(
          `expected the #4606 third-bucket conflict to resolve via checkout --theirs, not halt: `
            + `status=${err.status} stdout=${err.stdout} stderr=${err.stderr}`,
        );
      } finally {
        teardown();
      }
    });
  });

  // ── L8: #7150 the fences run from a subdirectory ─────────────────────
  describe('L8: #7150 create_pr_branch and verify from a subdirectory (real git)', () => {
    const activeDirs = [];
    function teardown() {
      while (activeDirs.length) cleanup(activeDirs.pop());
    }

    function fence(marker) {
      return extractBashBlockContaining(fs.readFileSync(WORKFLOW_PATH, 'utf-8'), marker);
    }

    // Each fence is its own shell, started in `cwd`; only the variables the
    // workflow names are carried between them.
    async function sh(lines, cwd, vars = {}) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7150-sh-'));
      try {
        const file = path.join(tmp, 'recipe.sh');
        fs.writeFileSync(file, lines.join('\n'));
        const result = await runSeamAsync('sh', [file], { cwd, env: { ...process.env, ...vars } });
        throwIfFailed(result, 'sh fence');
        return result.stdout;
      } finally {
        cleanup(tmp);
      }
    }

    // The detect_state fence that resolves the root. A workflow with no such fence
    // carries none, and the rows below then judge what its other fences do.
    async function projectRoot(cwd, vars = {}) {
      let block;
      try {
        block = fence('--pick projectRoot');
      } catch (err) {
        if (!/no bash block found/.test(err.message)) throw err;
        return '';
      }
      // Git Bash prints a folder below the temp folder as `/tmp/…`. Its running shells share one `/tmp`, taken
      // from the first one's temp folder, and a test can start a shell with another temp folder: the next
      // shell may not find the path. So on Windows the shell that resolved the root prints its drive path.
      const onWindows = process.platform === 'win32';
      const print = onWindows
        ? '[ -z "${PROJECT_ROOT:-}" ] || { cd "$PROJECT_ROOT" && pwd -W; }'
        : 'printf \'%s\' "${PROJECT_ROOT:-}"';
      const root = (await sh([GSD_RUN, block, print], cwd, { TARGET: 'main', CURRENT_BRANCH: 'feature', ...vars })).replace(/\r?\n$/, '');
      if (onWindows) assert.match(root, /^(?:[A-Za-z]:\/|$)/, 'the root must mean the same folder in every shell');
      return root;
    }

    /**
     * main:    src/a/keep.js, .planning/config.json
     * feature: c1 edits only config.json (excluded); c2 adds src/a.js, a
     *          phase plan, a milestone phase plan and edits config.json again,
     *          so picking c2 leaves config.json unmerged.
     * `prefix` puts the whole project below the git root.
     */
    async function buildFixture(prefix = '') {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7150-'));
      activeDirs.push(base);
      const dir = path.join(base, 'repo with space');
      await initRepo(dir);
      writeFile(dir, `${prefix}src/a/keep.js`, 'keep\n');
      writeFile(dir, `${prefix}.planning/config.json`, '{"v":1}\n');
      await commitAll(dir, 'chore: base');
      await git(['checkout', '-q', '-b', 'feature'], dir);
      writeFile(dir, `${prefix}.planning/config.json`, '{"v":2}\n');
      await commitAll(dir, 'chore: c1 planning-only');
      writeFile(dir, `${prefix}src/a.js`, 'code\n');
      writeFile(dir, `${prefix}.planning/config.json`, '{"v":3}\n');
      writeFile(dir, `${prefix}.planning/phases/01/PLAN.md`, 'plan\n');
      writeFile(dir, `${prefix}.planning/milestones/v1.0-phases/02/PLAN.md`, 'plan\n');
      await commitAll(dir, 'feat: c2');
      return dir;
    }

    // `lose` names the fence whose shell starts without PROJECT_ROOT.
    async function runPrBranch(dir, sub, strict, { branch = 'feature', included, lose } = {}) {
      const cwd = path.join(dir, sub);
      const vars = {
        CURRENT_BRANCH: branch,
        TARGET: 'main',
        // The create fence names the PR branch itself; the later fences get that name.
        PR_BRANCH: `${branch}-pr`,
        PR_STRICT: String(strict),
        PROJECT_ROOT: await projectRoot(cwd, { CURRENT_BRANCH: branch }),
        INCLUDED_COMMITS: included || (await git(['rev-parse', branch], dir)).trim(),
      };
      if (lose === 'derivation') vars.PROJECT_ROOT = '';
      const declarations = fence('MILESTONE_PHASES_RE=');
      const derived = (await sh([
        GSD_RUN, declarations, fence('MILESTONE_PHASE_DIRS='),
        'printf \'%s\\0%s\\0%s\' "$FILTER_PATHS" "$FORBIDDEN_RE" "${PROJECT_ROOT:-}"',
      ], cwd, vars)).split('\0');
      [vars.FILTER_PATHS, vars.FORBIDDEN_RE, vars.PROJECT_ROOT] = derived;
      if (lose === 'loop') vars.PROJECT_ROOT = '';
      await sh([fence('git checkout -b "$PR_BRANCH" "$TARGET"')], cwd, vars);
      await sh([declarations, fence('for HASH in $(printf \'%s\' "$INCLUDED_COMMITS")')], cwd, vars);
      const gates = await sh([
        declarations, fence('PLANNING_DELETIONS=$('), 'printf \'%s %s\' "$FORBIDDEN" "$PLANNING_DELETIONS"',
      ], cwd, vars);
      return {
        gates,
        tree: (await git(['rev-parse', `${vars.PR_BRANCH}^{tree}`], dir)).trim(),
        diff: (await git(['diff', '--name-only', `main..${vars.PR_BRANCH}`], dir)).split('\n').filter(Boolean).sort(),
      };
    }

    // A project below the git root: main has pkg/, feature adds code and plans.
    async function buildNestedFixture({ milestone = true } = {}) {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7150-pkg-'));
      activeDirs.push(base);
      const dir = path.join(base, 'repo with space');
      await initRepo(dir);
      writeFile(dir, 'pkg/src/keep.js', 'keep\n');
      writeFile(dir, 'pkg/.planning/config.json', '{"v":1}\n');
      await commitAll(dir, 'chore: base');
      await git(['checkout', '-q', '-b', 'feature'], dir);
      writeFile(dir, 'pkg/src/a.js', 'code\n');
      writeFile(dir, 'pkg/.planning/phases/01/PLAN.md', 'plan\n');
      if (milestone) writeFile(dir, 'pkg/.planning/milestones/v1.0-phases/02/PLAN.md', 'plan\n');
      await commitAll(dir, 'feat: c2');
      return dir;
    }

    for (const strict of [false, true]) {
      const mode = strict ? 'strict' : 'default';
      // Default mode keeps the third-bucket config.json; strict filters it.
      const expected = strict
        ? { diff: ['src/a.js'], config: '{"v":1}' }
        : { diff: ['.planning/config.json', 'src/a.js'], config: '{"v":3}' };
      let rootTree;

      for (const [depth, sub] of [[0, '.'], [1, 'src'], [2, 'src/a']]) {
        test(`55: #7150 ${mode} mode, depth ${depth}: same PR branch as from the root`, async () => {
          try {
            const dir = await buildFixture();
            const result = await runPrBranch(dir, sub, strict);
            assert.deepStrictEqual(result.diff, expected.diff);
            assert.strictEqual((await git(['show', 'feature-pr:.planning/config.json'], dir)).trim(), expected.config);
            assert.strictEqual(result.gates, '0 0');
            rootTree = rootTree || result.tree;
            assert.strictEqual(result.tree, rootTree);
          } finally {
            teardown();
          }
        });
      }
    }

    test('57: #7150/#7151 a project below the git root resolves to the project, not the git root', async () => {
      try {
        const dir = await buildNestedFixture();
        const root = await projectRoot(path.join(dir, 'pkg', 'src'));
        assert.strictEqual(fs.realpathSync.native(root), fs.realpathSync.native(path.join(dir, 'pkg')));
        assert.deepStrictEqual((await runPrBranch(dir, 'pkg/src', false)).diff, ['pkg/src/a.js']);
      } finally {
        teardown();
      }
    });

    test('56: #7150 a linked worktree without .planning/ never moves the run to the main checkout', async () => {
      try {
        const dir = await buildFixture();
        await git(['checkout', '-q', 'main'], dir);
        const linked = path.join(path.dirname(dir), 'linked');
        await git(['worktree', 'add', '-q', '-b', 'bare', linked], dir);
        await git(['rm', '-r', '-q', '.planning'], linked);
        await git(['commit', '-q', '-m', 'chore: no planning here'], linked);
        const root = await projectRoot(path.join(linked, 'src'));
        assert.strictEqual(fs.realpathSync.native(root), fs.realpathSync.native(linked));
        writeFile(linked, 'src/b.js', 'code\n');
        await commitAll(linked, 'feat: code on the worktree branch');
        const result = await runPrBranch(linked, 'src', false, { branch: 'bare' });
        assert.deepStrictEqual(result.diff, ['src/b.js']);
        assert.strictEqual(result.gates, '0 0');
        assert.strictEqual((await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim(), 'main');
      } finally {
        teardown();
      }
    });

    for (const [row, lose, fenceName] of [[58, 'derivation', 'the mode projections'], [59, 'loop', 'the pick loop']]) {
      test(`${row}: #7150 PROJECT_ROOT lost before ${fenceName} stops the run on the feature branch`, async () => {
        try {
          const dir = await buildNestedFixture();
          await assert.rejects(
            () => runPrBranch(dir, 'pkg', false, { lose }),
            (err) => err.status !== 0 && /PROJECT_ROOT/.test(err.stderr) && /detect_state/.test(err.stderr)
              && /feature branch \(feature\), not the PR branch/.test(err.stderr),
          );
          assert.strictEqual((await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim(), 'feature');
          assert.strictEqual((await git(['branch', '--list', 'feature-pr'], dir)).trim(), '');
        } finally {
          teardown();
        }
      });
    }

    test('60: #7150 a branch that deleted .planning/, run from src/, filters from the work tree root', async () => {
      try {
        const dir = await buildFixture();
        await git(['checkout', '-q', '-b', 'dropped', 'main'], dir);
        writeFile(dir, 'src/b.js', 'code\n');
        writeFile(dir, '.planning/phases/01/PLAN.md', 'plan\n');
        await commitAll(dir, 'feat: code and plan');
        const included = (await git(['rev-parse', 'HEAD'], dir)).trim();
        await git(['rm', '-r', '-q', '.planning'], dir);
        await commitAll(dir, 'chore: drop planning');
        const result = await runPrBranch(dir, 'src', false, { branch: 'dropped', included });
        assert.deepStrictEqual(result.diff, ['src/b.js']);
      } finally {
        teardown();
      }
    });

    for (const [row, rootPlanning] of [[61, false], [62, true]]) {
      for (const strict of [false, true]) {
        const above = rootPlanning ? ' under a root with .planning/' : '';
        test(`${row}: #7150 ${strict ? 'strict' : 'default'} mode, a nested project${above} that deleted its .planning/ stays the root`, async () => {
          try {
            const dir = await buildNestedFixture({ milestone: false });
            const included = (await git(['rev-parse', 'HEAD'], dir)).trim();
            await git(['rm', '-r', '-q', 'pkg/.planning'], dir);
            if (rootPlanning) writeFile(dir, '.planning/config.json', '{"v":1}\n');
            await commitAll(dir, 'chore: drop planning');
            assert.deepStrictEqual((await runPrBranch(dir, 'pkg', strict, { included })).diff, ['pkg/src/a.js']);
          } finally {
            teardown();
          }
        });
      }
    }

    for (const [row, current, endsOn, left, message] of [
      [64, 'feature', 'feature', '', /feature branch \(feature\), not the PR branch/],
      [65, '', 'feature-pr', 'feature-pr', /You are on feature-pr and nothing was picked: switch back to your feature branch and delete feature-pr\./],
    ]) {
      test(`${row}: #7150 the pick loop cannot enter PROJECT_ROOT, ${current ? 'CURRENT_BRANCH set' : 'CURRENT_BRANCH lost'}`, async () => {
        try {
          const dir = await buildNestedFixture();
          const vars = { CURRENT_BRANCH: 'feature', TARGET: 'main', PR_BRANCH: 'feature-pr' };
          await sh([fence('git checkout -b "$PR_BRANCH" "$TARGET"')], dir, vars);
          const included = (await git(['rev-parse', 'feature'], dir)).trim();
          await assert.rejects(
            () => sh([fence('for HASH in $(printf \'%s\' "$INCLUDED_COMMITS")')], dir, {
              ...vars, CURRENT_BRANCH: current, PROJECT_ROOT: path.join(dir, 'missing'), INCLUDED_COMMITS: included,
            }),
            (err) => err.status !== 0 && /PROJECT_ROOT/.test(err.stderr) && message.test(err.stderr),
          );
          assert.strictEqual((await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim(), endsOn);
          assert.strictEqual((await git(['status', '--porcelain'], dir)).trim(), '');
          assert.strictEqual((await git(['branch', '--list', '--format=%(refname:short)', 'feature-pr'], dir)).trim(), left);
        } finally {
          teardown();
        }
      });
    }

    for (const strict of [false, true]) {
      test(`63: #7150 ${strict ? 'strict' : 'default'} mode, a nested .planning/ added and deleted on a merged side branch stays out of history`, async () => {
        try {
          const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7150-side-'));
          activeDirs.push(base);
          const dir = path.join(base, 'repo with space');
          await initRepo(dir);
          writeFile(dir, 'pkg/src/keep.js', 'keep\n');
          await commitAll(dir, 'chore: base');
          await git(['checkout', '-q', '-b', 'feature'], dir);
          await git(['checkout', '-q', '-b', 'side'], dir);
          writeFile(dir, 'pkg/src/a.js', 'code\n');
          writeFile(dir, 'pkg/.planning/phases/01/PLAN.md', 'plan\n');
          await commitAll(dir, 'feat: code and plan');
          const included = (await git(['rev-parse', 'HEAD'], dir)).trim();
          await git(['rm', '-r', '-q', 'pkg/.planning'], dir);
          await commitAll(dir, 'chore: drop planning');
          await git(['checkout', '-q', 'feature'], dir);
          await git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side'], dir);
          await runPrBranch(dir, 'pkg', strict, { included });
          const history = (await git(['log', '--name-only', '--format=', 'main..feature-pr'], dir)).split('\n').filter(Boolean);
          assert.deepStrictEqual(history, ['pkg/src/a.js']);
        } finally {
          teardown();
        }
      });
    }

    // ── #7151: a project below the git root ──────────────────────────────
    // Against the unfixed workflow (origin/next): rows 68, 75 strict, the root
    // twin of 79, row 80 and the root twin of 81 are controls (they
    // pass); every other row from 66 on is FAIL. Rows 80 and 81 guard the
    // support of git older than 2.28.

    // main commits `base`; feature adds `added` and deletes `deleted`. Paths
    // are relative to the git root.
    async function buildDirtyFixture({ base: tracked = {}, added = {}, deleted = [] }) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-prbranch-7151-'));
      activeDirs.push(tmp);
      const dir = path.join(tmp, 'repo with space');
      await initRepo(dir);
      writeFile(dir, 'keep.txt', 'keep\n');
      for (const [rel, content] of Object.entries(tracked)) writeFile(dir, rel, content);
      await commitAll(dir, 'chore: base');
      await git(['checkout', '-q', '-b', 'feature'], dir);
      for (const rel of deleted) await git(['rm', '-q', rel], dir);
      for (const [rel, content] of Object.entries(added)) writeFile(dir, rel, content);
      await commitAll(dir, 'feat: planning changes');
      return dir;
    }

    // Judges the unfiltered branch as if it were the PR branch.
    async function verifyGates(dir, project, strict, { over = {}, files = false } = {}) {
      const cwd = path.join(dir, project);
      const vars = {
        CURRENT_BRANCH: 'feature',
        TARGET: 'main',
        PR_BRANCH: 'feature',
        PR_STRICT: String(strict),
        PROJECT_ROOT: await projectRoot(cwd),
      };
      const declarations = fence('MILESTONE_PHASES_RE=');
      vars.FORBIDDEN_RE = await sh([
        GSD_RUN, declarations, fence('MILESTONE_PHASE_DIRS='), 'printf \'%s\' "$FORBIDDEN_RE"',
      ], cwd, vars);
      const [forbidden, total, allowed, deletions, other, totalFiles] = (await sh([
        declarations,
        fence('PLANNING_DELETIONS=$('),
        'printf \'%s\\0%s\\0%s\\0%s\\0%s\\0%s\' "$FORBIDDEN" "$PLANNING_TOTAL" "$ALLOWED" "$PLANNING_DELETIONS" "$OTHER" "$TOTAL_FILES"',
      ], cwd, { ...vars, ...over })).split('\0');
      return {
        ...(files ? { files: Number(totalFiles) } : {}),
        forbidden: Number(forbidden),
        total: Number(total),
        allowed: Number(allowed),
        deletions: Number(deletions),
        other: other.split('\n').filter(Boolean),
      };
    }

    async function gatesOf(fixture, project, strict) {
      try {
        return await verifyGates(await buildDirtyFixture(fixture), project, strict);
      } finally {
        teardown();
      }
    }

    // One transient planning file added, one tracked planning file deleted.
    const addedAndDeleted = (prefix) => ({
      base: { [`${prefix}.planning/phases/01/del.md`]: 'tracked plan to delete\n' },
      added: { [`${prefix}.planning/phases/01/PLAN.md`]: 'a different, new plan\n' },
      deleted: [`${prefix}.planning/phases/01/del.md`],
    });

    const bucketFiles = (prefix) => ({
      added: {
        [`${prefix}.planning/intel/map.md`]: 'intel\n',
        [`${prefix}.planning/STATE.md`]: 'state\n',
        [`${prefix}.planning/milestones/v1.0-ROADMAP.md`]: 'roadmap\n',
      },
    });

    for (const strict of [false, true]) {
      const mode = strict ? 'strict' : 'default';

      test(`66: #7151 ${mode} mode, a project at pkg/: forbidden and planning total are counted`, async () => {
        assert.deepStrictEqual(await gatesOf(addedAndDeleted('pkg/'), 'pkg', strict), {
          forbidden: 2, total: 2, allowed: 0, deletions: 1, other: [],
        });
      });

      test(`67: #7151 ${mode} mode, a project at pkg/: intel/ is reported as other, structural files are not`, async () => {
        assert.deepStrictEqual(await gatesOf(bucketFiles('pkg/'), 'pkg', strict), strict
          ? { forbidden: 3, total: 3, allowed: 0, deletions: 0, other: [] }
          : { forbidden: 0, total: 3, allowed: 3, deletions: 0, other: ['.planning/intel/map.md'] });
      });

      test(`68: #7151 ${mode} mode, a root project keeps its counts`, async () => {
        assert.deepStrictEqual(await gatesOf(addedAndDeleted(''), '.', strict), {
          forbidden: 2, total: 2, allowed: 0, deletions: 1, other: [],
        });
        assert.deepStrictEqual(await gatesOf(bucketFiles(''), '.', strict), strict
          ? { forbidden: 3, total: 3, allowed: 0, deletions: 0, other: [] }
          : { forbidden: 0, total: 3, allowed: 3, deletions: 0, other: ['.planning/intel/map.md'] });
      });

      test(`69: #7151 ${mode} mode, a .planning/ outside the project root is not counted`, async () => {
        // One file inside the project, three outside it.
        const fixture = {
          added: {
            'pkg/.planning/phases/01/PLAN.md': 'plan\n',
            'other/.planning/phases/01/PLAN.md': 'plan\n',
            '.planning/phases/01/PLAN.md': 'plan\n',
            '.planning/phases/02/PLAN.md': 'plan\n',
          },
        };
        assert.deepStrictEqual(await gatesOf(fixture, 'pkg', strict), {
          forbidden: 1, total: 1, allowed: 0, deletions: 0, other: [],
        });
      });

      test(`70: #7151 ${mode} mode, a project directory with a dot, a plus, a space and a non-ASCII letter`, async () => {
        // Unescaped, `p.k+g` would match the sibling `pXkkg`.
        const fixture = {
          added: {
            'p.k+g é/.planning/phases/01/PLAN.md': 'plan\n',
            'p.k+g é/.planning/intel/map.md': 'intel\n',
            'pXkkg é/.planning/phases/01/PLAN.md': 'plan\n',
          },
        };
        assert.deepStrictEqual(await gatesOf(fixture, 'p.k+g é', strict), strict
          ? { forbidden: 2, total: 2, allowed: 0, deletions: 0, other: [] }
          : { forbidden: 1, total: 2, allowed: 1, deletions: 0, other: ['.planning/intel/map.md'] });
      });

      test(`71: #7151 ${mode} mode, a milestone phase plan of a project at pkg/ is forbidden`, async () => {
        const fixture = { added: { 'pkg/.planning/milestones/v1-phases/01/PLAN.md': 'plan\n' } };
        assert.deepStrictEqual(await gatesOf(fixture, 'pkg', strict), {
          forbidden: 1, total: 1, allowed: 0, deletions: 0, other: [],
        });
      });

      const noRoot = /PROJECT_ROOT is not set or cannot be entered/;
      for (const [name, over, message] of [
        ['PROJECT_ROOT is unset', () => ({ PROJECT_ROOT: '' }), noRoot],
        ['PROJECT_ROOT cannot be entered', (dir) => ({ PROJECT_ROOT: path.join(dir, 'missing') }), noRoot],
        ['PR_BRANCH is unreadable', () => ({ PR_BRANCH: 'no-such-branch' }), /git cannot read the ref 'no-such-branch'/],
        ['TARGET is unreadable', () => ({ TARGET: 'no-such-target' }), /git cannot read the ref 'no-such-target'/],
      ]) {
        test(`72: #7151 ${mode} mode, verify stops instead of counting 0 when ${name}`, async () => {
          try {
            const dir = await buildDirtyFixture(addedAndDeleted('pkg/'));
            await assert.rejects(
              () => verifyGates(dir, 'pkg', strict, { over: over(dir) }),
              (err) => err.status !== 0 && message.test(err.stderr),
            );
          } finally {
            teardown();
          }
        });
      }

      test(`73: #7151 ${mode} mode, diff.relative=true leaves the file total and the gates as they are`, async () => {
        try {
          const dir = await buildDirtyFixture({
            added: { 'pkg/.planning/phases/01/PLAN.md': 'plan\n', 'other/a.js': 'code\n' },
          });
          await git(['config', 'diff.relative', 'true'], dir);
          assert.deepStrictEqual(await verifyGates(dir, 'pkg', strict, { files: true }), {
            files: 2, forbidden: 1, total: 1, allowed: 0, deletions: 0, other: [],
          });
        } finally {
          teardown();
        }
      });

      test(`74: #7151 ${mode} mode, a project directory with a quote and a backslash`, {
        skip: process.platform === 'win32' && 'Windows file names cannot hold a quote or a backslash',
      }, async () => {
        const project = 'q"uote back\\slash [1]';
        assert.deepStrictEqual(await gatesOf(addedAndDeleted(`${project}/`), project, strict), {
          forbidden: 2, total: 2, allowed: 0, deletions: 1, other: [],
        });
      });

      // The target changed config.json after the branch point, so picking the
      // branch's mixed commit, the one classify includes, leaves it unmerged.
      test(`75: #7151 ${mode} mode, #4606 below the git root: the same resolution as at the root`, async () => {
        try {
          const dir = await buildNestedFixture();
          writeFile(dir, 'pkg/.planning/config.json', '{"v":3}\n');
          await git(['add', '-A'], dir);
          await git(['commit', '-q', '--amend', '--no-edit'], dir);
          await git(['checkout', '-q', 'main'], dir);
          writeFile(dir, 'pkg/.planning/config.json', '{"v":2}\n');
          await commitAll(dir, 'chore: the target changes config.json');
          await git(['checkout', '-q', 'feature'], dir);
          const result = await runPrBranch(dir, 'pkg', strict);
          assert.deepStrictEqual(result.diff, strict ? ['pkg/src/a.js'] : ['pkg/.planning/config.json', 'pkg/src/a.js']);
          assert.strictEqual((await git(['show', 'feature-pr:pkg/.planning/config.json'], dir)).trim(), strict ? '{"v":2}' : '{"v":3}');
          assert.strictEqual(result.gates, '0 0');
        } finally {
          teardown();
        }
      });

      test(`76: #7151 ${mode} mode, diff.relative=true: a commit outside the project is not dropped`, async () => {
        try {
          const dir = await buildNestedFixture();
          writeFile(dir, 'other/a.js', 'code\n');
          await commitAll(dir, 'feat: outside the project');
          await git(['config', 'diff.relative', 'true'], dir);
          assert.deepStrictEqual((await runPrBranch(dir, 'pkg', strict)).diff, ['other/a.js']);
        } finally {
          teardown();
        }
      });
    }

    // Strict mode forbids every .planning/ path, so only default mode keeps the
    // third bucket whose conflicts the pick loop resolves.
    test('77: #7151 a conflict outside the project .planning/ still stops the run, with diff.relative=true', async () => {
      try {
        const dir = await buildNestedFixture();
        writeFile(dir, 'other/.planning/config.json', '{"v":2}\n');
        await commitAll(dir, 'chore: excluded edit outside the project');
        writeFile(dir, 'other/.planning/config.json', '{"v":3}\n');
        await commitAll(dir, 'feat: included edit outside the project');
        await git(['config', 'diff.relative', 'true'], dir);
        await assert.rejects(
          () => runPrBranch(dir, 'pkg', false),
          (err) => err.status !== 0 && /Conflict outside[\s\S]*other\/\.planning\/config\.json/.test(err.stderr),
        );
        assert.strictEqual((await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim(), 'feature');
        assert.strictEqual((await git(['branch', '--list', 'feature-pr'], dir)).trim(), '');
      } finally {
        teardown();
      }
    });

    // ── #7151: the classify counts ───────────────────────────────────────

    // One commit on the current branch that writes `files`, classified from `project`.
    async function classify(dir, project, files, over = {}) {
      for (const rel of files) writeFile(dir, rel, `${rel}\n`);
      await git(['add', '-A'], dir);
      await git(['commit', '-q', '--allow-empty', '-m', 'feat: classify me'], dir);
      const hash = (await git(['rev-parse', 'HEAD'], dir)).trim();
      const [nonPlanning, planning, structural] = (await sh([
        fence('MILESTONE_PHASES_RE='),
        fence('NON_PLANNING='),
        'printf \'%s %s %s\' "$NON_PLANNING" "$PLANNING_COUNT" "$STRUCTURAL"',
      ], path.join(dir, project), {
        CURRENT_BRANCH: 'feature',
        HASH: hash,
        PROJECT_ROOT: path.join(dir, project),
        ...over,
      })).split(' ').map(Number);
      return { nonPlanning, planning, structural };
    }

    for (const [name, prefix] of [['the git root', ''], ['pkg/', 'pkg/'], ['a/b/', 'a/b/']]) {
      const project = prefix || '.';

      test(`78: #7151 a project at ${name}: a commit of only config.json counts no non-planning path`, async () => {
        try {
          const dir = await buildDirtyFixture({ added: { [`${prefix}src/a.js`]: 'code\n' } });
          assert.deepStrictEqual(await classify(dir, project, [`${prefix}.planning/config.json`]), {
            nonPlanning: 0, planning: 1, structural: 0,
          });
          await git(['config', 'diff.relative', 'true'], dir);
          assert.deepStrictEqual(
            await classify(dir, project, [`${prefix}.planning/STATE.md`, `${prefix}.planning/intel/é.md`]),
            { nonPlanning: 0, planning: 2, structural: 1 },
          );
        } finally {
          teardown();
        }
      });

      test(`79: #7151 a project at ${name}: a path outside .planning/ or outside the project is non-planning`, async () => {
        try {
          const dir = await buildDirtyFixture({ added: { [`${prefix}src/a.js`]: 'code\n' } });
          const outside = prefix ? 'elsewhere/.planning/config.json' : 'src/b.js';
          assert.deepStrictEqual(await classify(dir, project, [`${prefix}.planning/config.json`, outside]), {
            nonPlanning: 1, planning: 1, structural: 0,
          });
          // An empty commit keeps the count it has at the root.
          assert.deepStrictEqual(await classify(dir, project, []), { nonPlanning: 1, planning: 0, structural: 0 });
        } finally {
          teardown();
        }
      });
    }

    for (const [name, root] of [['unset', ''], ['missing', 'no-such-directory']]) {
      test(`82: #7151 classify stops when PROJECT_ROOT is ${name}`, async () => {
        try {
          const dir = await buildDirtyFixture({ added: { 'src/b.js': 'code\n' } });
          await assert.rejects(
            () => classify(dir, '.', ['src/a.js'], { PROJECT_ROOT: root }),
            (err) => err.status !== 0 && /PROJECT_ROOT is not set or cannot be entered[\s\S]*detect_state/.test(err.stderr),
          );
        } finally {
          teardown();
        }
      });
    }

    // Both refs resolve, so only the diff can report the failure.
    const BROKEN_DIFF = 'git() { for a; do case $a in diff) echo "error: unable to read a tree" >&2; return 128;; esac; done; command git "$@"; }';

    test('83: #7151 verify stops instead of counting 0 when git cannot diff two readable refs', async () => {
      try {
        const dir = await buildDirtyFixture(addedAndDeleted('pkg/'));
        await assert.rejects(
          () => sh([
            BROKEN_DIFF, fence('MILESTONE_PHASES_RE='), 'FORBIDDEN_RE=\'^\\.planning/phases/\'',
            fence('PLANNING_DELETIONS=$('),
          ], path.join(dir, 'pkg'), { TARGET: 'main', PR_BRANCH: 'feature', PROJECT_ROOT: path.join(dir, 'pkg') }),
          (err) => err.status !== 0 && /git could not diff main\.\.feature/.test(err.stderr),
        );
      } finally {
        teardown();
      }
    });

    // ── #7151: git older than 2.28 rejects --no-relative ─────────────────

    const OLD_GIT = 'git() { for a; do case $a in --no-relative) echo "error: invalid option: $a" >&2; return 129;; esac; done; command git "$@"; }';

    for (const [name, project, prefix] of [['the git root', '.', ''], ['pkg/', 'pkg', 'pkg/']]) {
      test(`80: #7151 git without --no-relative, a project at ${name}: a conflict outside the filter stops and restores the branch`, async () => {
        try {
          const dir = await buildDirtyFixture({ base: { [`${prefix}src/c.js`]: 'base\n' }, added: { [`${prefix}src/c.js`]: 'feature\n' } });
          await git(['checkout', '-q', 'main'], dir);
          writeFile(dir, `${prefix}src/c.js`, 'target\n');
          await commitAll(dir, 'chore: target edit');
          await git(['checkout', '-q', 'feature'], dir);
          const vars = {
            CURRENT_BRANCH: 'feature', TARGET: 'main', PR_BRANCH: 'feature-pr', PR_STRICT: 'false',
            PROJECT_ROOT: path.join(dir, project), INCLUDED_COMMITS: (await git(['rev-parse', 'feature'], dir)).trim(),
          };
          await sh([fence('git checkout -b "$PR_BRANCH" "$TARGET"')], dir, vars);
          await assert.rejects(
            () => sh([
              OLD_GIT, fence('MILESTONE_PHASES_RE='),
              'FILTER_PATHS=.planning/phases/', 'FORBIDDEN_RE=\'^\\.planning/phases/\'',
              fence('for HASH in $(printf \'%s\' "$INCLUDED_COMMITS")'),
            ], path.join(dir, project), vars),
            (err) => err.status !== 0 && /Conflict outside[\s\S]*src\/c\.js[\s\S]*Restored feature/.test(err.stderr),
          );
          assert.strictEqual((await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim(), 'feature');
          assert.strictEqual((await git(['status', '--porcelain'], dir)).trim(), '');
          assert.strictEqual((await git(['branch', '--list', 'feature-pr'], dir)).trim(), '');
        } finally {
          teardown();
        }
      });

      test(`81: #7151 git without --no-relative, a project at ${name}: verify counts`, async () => {
        try {
          const dir = await buildDirtyFixture(addedAndDeleted(prefix));
          const out = await sh([
            OLD_GIT, fence('MILESTONE_PHASES_RE='), 'FORBIDDEN_RE=\'^\\.planning/phases/\'',
            fence('PLANNING_DELETIONS=$('), 'printf \'%s %s %s\' "$FORBIDDEN" "$PLANNING_DELETIONS" "$TOTAL_FILES"',
          ], path.join(dir, project), { TARGET: 'main', PR_BRANCH: 'feature', PROJECT_ROOT: path.join(dir, project) });
          assert.strictEqual(out, '2 1 2');
        } finally {
          teardown();
        }
      });
    }
  });
});
