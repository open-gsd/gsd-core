// allow-test-rule: source-text-is-the-product (#4863)
// The workflow markdown IS the installed orchestration contract; these rows
// extract the real shipped bash and execute it, never a hand-copied duplicate.

'use strict';

/**
 * #4863: review.md's two scope fences, extracted from the shipped bash and run
 * under bash and zsh.
 *   1. gather_context scope fence: writes `{run_dir}/.review-scope.json`, prints
 *      a `REVIEW_SCOPE:` line, refuses a bad or unknown scope flag with
 *      REVIEW_SCOPE_REFUSED, and never globs the argument string.
 *   2. write_reviews carry fence: writes `{run_dir}/.prior-review-block.md`
 *      (empty for a full run or a missing REVIEWS file) and stops with
 *      REVIEW_SCOPE_CARRY_FAILED when carry fails.
 *   3. write_reviews append fence: appends that block to the freshly written
 *      REVIEWS.md, and stops with REVIEW_SCOPE_CARRY_FAILED rather than write a
 *      second prior-review section or a file that does not exist.
 * Scripts travel as temp files, never `bash -c <script>` (#2650), through the
 * process seam.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  cleanup,
  createTempDir,
  readWorkflowCombined,
} = require('./helpers.cjs');
const { runHook, requireExited, OUTCOME } = require('./helpers/process-seam.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { buildPriorReviewBlock, parsePriorReviewEntries, PRIOR_REVIEW_BEGIN } = require('../gsd-core/bin/lib/review-scope.cjs');

const REVIEW_WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'review.md');
const TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

function detectShells() {
  const shells = [{ name: 'bash', cmd: 'bash' }];
  const probe = runHook('-c', ['exit 0'], { interpreter: 'zsh' });
  if (probe.outcome === OUTCOME.EXITED && probe.exitCode === 0) {
    shells.push({ name: 'zsh', cmd: 'zsh' });
  } else {
    console.warn(
      '[review-scope-workflow.test.cjs] zsh not available — zsh-lane tests SKIPPED, coverage for this shell is UNKNOWN, not verified',
    );
  }
  return shells;
}
const SHELLS = detectShells();

/** Body of the single closed ```bash fence of review.md (+steps) whose body satisfies `predicate`. */
function bashFence(predicate, label) {
  const content = readWorkflowCombined(REVIEW_WORKFLOW);
  const lines = content.split(/\r?\n/);
  const body = scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && (b.infoString || '').trim() === 'bash')
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'))
    .find(predicate);
  assert.ok(body, label);
  return body;
}

const scopeFence = () => bashFence(
  (body) => body.includes('review-scope select'),
  'no ```bash fence of review.md (+steps) calls `review-scope select` — scope fence anchor drifted',
);

const carryFence = () => bashFence(
  (body) => body.includes('review-scope carry'),
  'no ```bash fence of review.md (+steps) calls `review-scope carry` — carry fence anchor drifted',
);

const appendFence = () => bashFence(
  (body) => body.includes('cat "$PRIOR_BLOCK" >> "$REVIEWS_FILE"'),
  'no ```bash fence of review.md (+steps) appends "$PRIOR_BLOCK" to "$REVIEWS_FILE" — append fence anchor drifted',
);

const GSD_RUN_STUB = `gsd_run() { node '${TOOLS.replace(/'/g, "'\\''")}' "$@"; }\n`;

function runFence(shell, body, root, { runDir, phaseDir, paddedPhase, args, cwd }) {
  const filled = body
    .split('{run_dir}').join(runDir)
    .split('{phase_dir}').join(phaseDir)
    .split('{padded_phase}').join(paddedPhase ?? '')
    .split('$ARGUMENTS').join(args ?? '');
  const scriptPath = path.join(root, `fence-${shell.name}-${Math.random().toString(36).slice(2)}.sh`);
  fs.writeFileSync(scriptPath, GSD_RUN_STUB + filled);
  // The seam closes stdin, so the fence cannot block on it; its backstop is the only bound.
  const r = requireExited(runHook(scriptPath, [], { interpreter: shell.cmd, cwd: cwd ?? root }), `${shell.name} fence`);
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

const PLAN = '---\nphase: 12\n---\n# plan\n';
const SUMMARY = '---\nstatus: complete\n---\n';

function makeFixture(files) {
  const root = createTempDir('gsd-4863-wf-');
  const phaseDir = path.join(root, '12-foo');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(phaseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return { root, phaseDir, runDir };
}

describe('#4863 gather_context scope fence', () => {
  for (const shell of SHELLS) {
    test(`[${shell.name}] --plans 02 selects only that plan`, (t) => {
      const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN });
      t.after(() => cleanup(fx.root));
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12 --plans 02 --codex',
      });
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const scope = JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8'));
      assert.strictEqual(scope.scope, 'plans');
      assert.deepEqual(scope.plans.map((p) => p.id), ['12-02']);
      assert.match(res.stdout, /^REVIEW_SCOPE: /m);
    });

    test(`[${shell.name}] no scope flag reviews every live plan`, (t) => {
      const fx = makeFixture({
        '12-01-PLAN.md': PLAN,
        '12-02-PLAN.md': PLAN,
        '12-03-PLAN.md': '---\nstatus: superseded\n---\n',
      });
      t.after(() => cleanup(fx.root));
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12',
      });
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const scope = JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8'));
      assert.strictEqual(scope.scope, 'full');
      assert.deepEqual(scope.plans.map((p) => p.id), ['12-01', '12-02']);
    });

    test(`[${shell.name}] an unknown id stops the run`, (t) => {
      const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN });
      t.after(() => cleanup(fx.root));
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12 --plans 99',
      });
      assert.notStrictEqual(res.status, 0, 'an unknown plan id must exit non-zero');
      assert.ok(res.stderr.includes('REVIEW_SCOPE_REFUSED'), `stderr must name REVIEW_SCOPE_REFUSED: ${res.stderr}`);
      assert.ok(
        !fs.existsSync(path.join(fx.runDir, '.review-scope.json')),
        '.review-scope.json must not exist after a refusal',
      );
    });

    test(`[${shell.name}] a * argument is not globbed`, (t) => {
      const fx = makeFixture({
        '12-01-PLAN.md': PLAN,
        '12-01-SUMMARY.md': SUMMARY,
        '12-02-PLAN.md': PLAN,
      });
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(path.join(fx.root, '--unexecuted'), '');
      assert.ok(fs.existsSync(path.join(fx.root, '--unexecuted')), 'precondition: the bait file exists');
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12 *', cwd: fx.root,
      });
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const scope = JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8'));
      assert.strictEqual(scope.scope, 'full');
      assert.deepEqual(scope.plans.map((p) => p.id), ['12-01', '12-02']);
    });
  }
});

describe('#4863 write_reviews carry fence', () => {
  const PREV = '---\nphase: 12\nreviewed_at: 2026-12-01T00:00:00Z\nplans_reviewed: [12-01]\n---\n\n# Cross-AI Plan Review — Phase 12\n\n## Claude Review\n\nok\n';

  function writeScope(fx, scope) {
    fs.writeFileSync(
      path.join(fx.runDir, '.review-scope.json'),
      JSON.stringify({ scope, total: 0, plans: [], excluded: [] }),
    );
  }
  const runCarry = (shell, fx) => runFence(shell, carryFence(), fx.root, {
    runDir: fx.runDir, phaseDir: fx.phaseDir, paddedPhase: '12',
  });
  const blockPath = (fx) => path.join(fx.runDir, '.prior-review-block.md');

  for (const shell of SHELLS) {
    test(`[${shell.name}] a scoped run with an existing REVIEWS.md carries it`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      writeScope(fx, 'gaps');
      fs.writeFileSync(path.join(fx.phaseDir, '12-REVIEWS.md'), PREV);
      const res = runCarry(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const content = fs.readFileSync(blockPath(fx), 'utf8');
      assert.ok(content.includes(PRIOR_REVIEW_BEGIN), 'block must carry the prior-review begin marker');
      assert.strictEqual(content.trim(), buildPriorReviewBlock(PREV).trim());
    });

    test(`[${shell.name}] a full run writes an empty block`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      writeScope(fx, 'full');
      fs.writeFileSync(path.join(fx.phaseDir, '12-REVIEWS.md'), PREV);
      const res = runCarry(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.ok(fs.existsSync(blockPath(fx)), '.prior-review-block.md must exist');
      assert.strictEqual(fs.statSync(blockPath(fx)).size, 0);
    });

    test(`[${shell.name}] a scoped run with no REVIEWS.md writes an empty block`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      writeScope(fx, 'plans');
      const res = runCarry(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.ok(fs.existsSync(blockPath(fx)), '.prior-review-block.md must exist');
      assert.strictEqual(fs.statSync(blockPath(fx)).size, 0);
    });

    test(`[${shell.name}] a carry failure stops before REVIEWS.md is written`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      writeScope(fx, 'gaps');
      fs.mkdirSync(path.join(fx.phaseDir, '12-REVIEWS.md'));
      const res = runCarry(shell, fx);
      assert.notStrictEqual(res.status, 0, 'a carry failure must exit non-zero');
      assert.ok(
        res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED'),
        `stderr must name REVIEW_SCOPE_CARRY_FAILED: ${res.stderr}`,
      );
      assert.ok(!fs.existsSync(blockPath(fx)), '.prior-review-block.md must not exist after a failure');
    });
  }
});

describe('#4863 write_reviews append fence', () => {
  const PREV = '---\nphase: 12\nreviewed_at: 2026-12-01T00:00:00Z\nplans_reviewed: [12-01]\n---\n\n# Cross-AI Plan Review — Phase 12\n\n## Claude Review\n\nok\n';
  const FRESH = '---\nphase: 12\nreviewed_at: 2026-12-02T00:00:00Z\nplans_reviewed: [12-02]\n---\n\n# Cross-AI Plan Review — Phase 12\n\n## Claude Review\n\nnew findings\n';
  const BLOCK = buildPriorReviewBlock(PREV);

  const runAppend = (shell, fx) => runFence(shell, appendFence(), fx.root, {
    runDir: fx.runDir, phaseDir: fx.phaseDir, paddedPhase: '12',
  });
  const blockPath = (fx) => path.join(fx.runDir, '.prior-review-block.md');
  const reviewsPath = (fx) => path.join(fx.phaseDir, '12-REVIEWS.md');

  for (const shell of SHELLS) {
    test(`[${shell.name}] a non-empty block is appended after the fresh REVIEWS.md`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      fs.writeFileSync(reviewsPath(fx), FRESH);
      const res = runAppend(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const result = fs.readFileSync(reviewsPath(fx), 'utf8');
      assert.strictEqual(result, `${FRESH}\n${BLOCK}`);
      // Parity: the fence's literal begin marker must be the module's PRIOR_REVIEW_BEGIN.
      const entries = parsePriorReviewEntries(result);
      assert.ok(entries.length > 0, 'the module must find the carried entries in the appended file');
      assert.deepEqual(entries, parsePriorReviewEntries(`${PREV}\n${BLOCK}`));
    });

    test(`[${shell.name}] a REVIEWS.md that already holds a prior-review section stops the run`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      const already = `${FRESH}\n${PRIOR_REVIEW_BEGIN}\nstale\n`;
      fs.writeFileSync(reviewsPath(fx), already);
      const res = runAppend(shell, fx);
      assert.notStrictEqual(res.status, 0, 'a duplicate prior-review section must exit non-zero');
      assert.ok(
        res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED'),
        `stderr must name REVIEW_SCOPE_CARRY_FAILED: ${res.stderr}`,
      );
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), already, 'REVIEWS.md must be unchanged');
    });

    test(`[${shell.name}] a missing REVIEWS.md stops the run and creates nothing`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      const res = runAppend(shell, fx);
      assert.notStrictEqual(res.status, 0, 'a missing REVIEWS.md must exit non-zero');
      assert.ok(
        res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED'),
        `stderr must name REVIEW_SCOPE_CARRY_FAILED: ${res.stderr}`,
      );
      assert.ok(!fs.existsSync(reviewsPath(fx)), 'REVIEWS.md must not be created');
    });

    test(`[${shell.name}] an empty block (full run) leaves REVIEWS.md untouched`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), '');
      fs.writeFileSync(reviewsPath(fx), FRESH);
      const res = runAppend(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), FRESH);
    });
  }
});
