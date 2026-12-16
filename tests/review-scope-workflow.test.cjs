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
const { buildPriorReviewBlock, parsePriorReviewEntries, REVIEW_VALUE_FLAGS, PRIOR_REVIEW_BEGIN, PRIOR_REVIEW_END } = require('../gsd-core/bin/lib/review-scope.cjs');
const { extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');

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
  (body) => body.includes('review-scope append') && !body.includes('= full'),
  'no scoped ```bash fence of review.md (+steps) calls `review-scope append` — append fence anchor drifted',
);

const fullAppendFence = () => bashFence(
  (body) => body.includes('review-scope append') && body.includes('= full'),
  'no full-run ```bash fence of review.md calls `review-scope append` — full-run append fence anchor drifted',
);

const initFence = () => bashFence(
  (body) => body.includes('init.review'),
  'no ```bash fence of review.md (+steps) calls `init.review` — argument-parsing fence anchor drifted',
);

const GSD_RUN_STUB = `gsd_run() { node '${TOOLS.replace(/'/g, "'\\''")}' "$@"; }\n`;

function runFence(shell, body, root, { runDir, phaseDir, paddedPhase, args, cwd, stub }) {
  const filled = body
    .split('{run_dir}').join(runDir)
    .split('{phase_dir}').join(phaseDir)
    .split('{padded_phase}').join(paddedPhase ?? '')
    .split('$ARGUMENTS').join(args ?? '');
  const scriptPath = path.join(root, `fence-${shell.name}-${Math.random().toString(36).slice(2)}.sh`);
  fs.writeFileSync(scriptPath, (stub ?? GSD_RUN_STUB) + filled);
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

    for (const [args, want] of [
      ['--plans 02 03', '02,03'],
      ['--plans 01 03,02', '01,03,02'],
      ['--plans 01 02 03', '01,02,03'],
      ['--plans 01 --codex 02', '01,02'],
      ['--plans 01 03,', '01,03'],
    ]) {
      test(`[${shell.name}] ${args} stops the run, suggesting --plans ${want}`, (t) => {
        const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN, '12-03-PLAN.md': PLAN });
        t.after(() => cleanup(fx.root));
        const res = runFence(shell, scopeFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args });
        assert.notStrictEqual(res.status, 0, 'a list written with spaces must exit non-zero');
        assert.ok(res.stderr.includes('REVIEW_SCOPE_REFUSED'), `stderr must name REVIEW_SCOPE_REFUSED: ${res.stderr}`);
        assert.ok(res.stderr.includes(`--plans takes one comma-separated list; write --plans ${want}`), res.stderr);
        assert.ok(!fs.existsSync(path.join(fx.runDir, '.review-scope.json')), '.review-scope.json must not exist after a refusal');
      });
    }

    for (const [args, ids] of [['--plans 01 12-01', ['12-01']], ['--plans 12-01 12-01', ['12-01']]]) {
      test(`[${shell.name}] ${args} repeats a plan already in the list and selects ${ids.join(',')}`, (t) => {
        const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN });
        t.after(() => cleanup(fx.root));
        const res = runFence(shell, scopeFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args });
        assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
        const scope = JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8'));
        assert.deepEqual(scope.plans.map((p) => p.id), ids);
      });
    }

    test(`[${shell.name}] --plans 02 12 with no plan 12 selects plan 02 (12 is the phase number)`, (t) => {
      const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN, '12-03-PLAN.md': PLAN });
      t.after(() => cleanup(fx.root));
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--plans 02 12',
      });
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const scope = JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8'));
      assert.deepEqual(scope.plans.map((p) => p.id), ['12-02']);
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
  // The entries the block carries, from the KNOWN source cycle: its label and its whole text.
  const WANTED = [{ label: 'reviewed_at 2026-12-01T00:00:00Z · scope unknown · plans 12-01', body: PREV.replace(/\s+$/, '') }];

  const runAppend = (shell, fx) => runFence(shell, appendFence(), fx.root, {
    runDir: fx.runDir, phaseDir: fx.phaseDir, paddedPhase: '12',
  });
  const blockPath = (fx) => path.join(fx.runDir, '.prior-review-block.md');
  const reviewsPath = (fx) => path.join(fx.phaseDir, '12-REVIEWS.md');

  function expectCarryFailed(res) {
    assert.notStrictEqual(res.status, 0, 'the append must exit non-zero');
    assert.ok(
      res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED'),
      `stderr must name REVIEW_SCOPE_CARRY_FAILED: ${res.stderr}`,
    );
  }

  for (const shell of SHELLS) {
    test(`[${shell.name}] a. a non-empty block is appended after the fresh REVIEWS.md and reads back as the known cycle`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      fs.writeFileSync(reviewsPath(fx), FRESH);
      const res = runAppend(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const result = fs.readFileSync(reviewsPath(fx), 'utf8');
      assert.strictEqual(result, `${FRESH.replace(/\s+$/, '')}\n\n${BLOCK}`);
      assert.deepEqual(parsePriorReviewEntries(result), WANTED);
    });

    test(`[${shell.name}] b. an unfenced begin marker in REVIEWS.md stops the run and leaves the file unchanged`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      const already = `${FRESH}\n${PRIOR_REVIEW_BEGIN}\nstale\n`;
      fs.writeFileSync(reviewsPath(fx), already);
      expectCarryFailed(runAppend(shell, fx));
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), already, 'REVIEWS.md must be unchanged');
    });

    test(`[${shell.name}] b2. a marker quoted inside a code block is appended past`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      const quoted = `${FRESH}\n\`\`\`\n${PRIOR_REVIEW_BEGIN}\n${PRIOR_REVIEW_END}\n\`\`\`\n`;
      fs.writeFileSync(reviewsPath(fx), quoted);
      const res = runAppend(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      const result = fs.readFileSync(reviewsPath(fx), 'utf8');
      assert.strictEqual(result, `${quoted.replace(/\s+$/, '')}\n\n${BLOCK}`);
      assert.deepEqual(parsePriorReviewEntries(result), WANTED);
    });

    test(`[${shell.name}] b3. a CRLF REVIEWS.md with an unfenced marker line stops the run`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      const crlf = `${FRESH}\n${PRIOR_REVIEW_END}\n`.replace(/\n/g, '\r\n');
      fs.writeFileSync(reviewsPath(fx), crlf);
      expectCarryFailed(runAppend(shell, fx));
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), crlf, 'REVIEWS.md must be unchanged');
    });

    test(`[${shell.name}] b4. a REVIEWS.md that ends inside an unclosed code block stops the run`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      const open = `${FRESH}\n\`\`\`js\nconst x = 1;\n`;
      fs.writeFileSync(reviewsPath(fx), open);
      expectCarryFailed(runAppend(shell, fx));
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), open, 'REVIEWS.md must be unchanged');
    });

    test(`[${shell.name}] c. a missing REVIEWS.md stops the run and creates nothing`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), BLOCK);
      expectCarryFailed(runAppend(shell, fx));
      assert.ok(!fs.existsSync(reviewsPath(fx)), 'REVIEWS.md must not be created');
    });

    test(`[${shell.name}] d. an empty block (full run) over a clean REVIEWS.md exits 0 and leaves it unchanged`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), '');
      fs.writeFileSync(reviewsPath(fx), FRESH);
      const res = runAppend(shell, fx);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), FRESH);
    });

    test(`[${shell.name}] d2. an empty block over a REVIEWS.md with an unfenced end marker stops the run, file unchanged`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(blockPath(fx), '');
      const forged = `${FRESH}\n${PRIOR_REVIEW_END}\n`;
      fs.writeFileSync(reviewsPath(fx), forged);
      expectCarryFailed(runAppend(shell, fx));
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), forged, 'REVIEWS.md must be unchanged');
    });
  }
});

describe('#4863 write_reviews full-run append fence', () => {
  const CLEAN = '---\nphase: 12\n---\n\n# Cross-AI Plan Review — Phase 12\n\n## Claude Review\n\nfindings\n';
  const reviewsPath = (fx) => path.join(fx.phaseDir, '12-REVIEWS.md');
  const run = (shell, fx, scope, reviews) => {
    fs.writeFileSync(path.join(fx.runDir, '.review-scope.json'), JSON.stringify({ scope }));
    fs.writeFileSync(reviewsPath(fx), reviews);
    return runFence(shell, fullAppendFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, paddedPhase: '12' });
  };

  for (const shell of SHELLS) {
    test(`[${shell.name}] a clean full-run REVIEWS.md passes unchanged`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      const res = run(shell, fx, 'full', CLEAN);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), CLEAN);
    });

    const bad = {
      'an unfenced prior-review marker line': `${CLEAN}\n${PRIOR_REVIEW_BEGIN}\nstale\n`,
      'an unclosed code block': `${CLEAN}\n\`\`\`js\nconst x = 1;\n`,
    };
    for (const [name, content] of Object.entries(bad)) {
      test(`[${shell.name}] a full run with ${name} is refused, file unchanged`, (t) => {
        const fx = makeFixture({});
        t.after(() => cleanup(fx.root));
        const res = run(shell, fx, 'full', content);
        assert.notStrictEqual(res.status, 0, 'the fence must exit non-zero');
        assert.ok(res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED'), `stderr: ${res.stderr}`);
        assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), content);
      });
    }

    test(`[${shell.name}] a scoped run is left to the scope-carry append (this fence does nothing)`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      const content = `${CLEAN}\n${PRIOR_REVIEW_BEGIN}\nstale\n`;
      const res = run(shell, fx, 'plans', content);
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), content);
    });
  }
});

describe('#4863 gather_context --phase / --ws parsing', () => {
  // The fence is run with a gsd_run that records the `query init.review` arguments, so what the parsing produced is what is asserted.
  const RECORD_STUB = (file) => `gsd_run() { printf '%s' "$*" > '${file}'; echo '{}'; }\n`;

  for (const shell of SHELLS) {
    for (const [args, want] of [
      ['--phase 03', 'query init.review 03'],
      ['--phase=03', 'query init.review 03'],
      ['--ws foo', 'query init.review --ws=foo '],
      ['--ws=foo', 'query init.review --ws=foo '],
      ['--phase=3.1 --ws=foo --codex', 'query init.review --ws=foo 3.1'],
      ['--phase 03 --ws foo --plans 01', 'query init.review --ws=foo 03'],
      ['--codex', 'query init.review '],
    ]) {
      test(`[${shell.name}] ${args} reaches init.review as "${want}"`, (t) => {
        const fx = makeFixture({});
        t.after(() => cleanup(fx.root));
        const recorded = path.join(fx.root, 'init-args.txt');
        const res = runFence(shell, initFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args, stub: RECORD_STUB(recorded) });
        assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
        assert.strictEqual(fs.readFileSync(recorded, 'utf8'), want);
      });
    }

    for (const [args, flag] of [['--phase --codex', '--phase'], ['--phase=', '--phase'], ['--phase', '--phase'], ['--ws --codex', '--ws'], ['--ws=', '--ws'], ['--ws', '--ws']]) {
      test(`[${shell.name}] ${args} stops with an error naming ${flag}, before init.review runs`, (t) => {
        const fx = makeFixture({});
        t.after(() => cleanup(fx.root));
        const recorded = path.join(fx.root, 'init-args.txt');
        const res = runFence(shell, initFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args, stub: RECORD_STUB(recorded) });
        assert.notStrictEqual(res.status, 0, 'a flag with no value must exit non-zero');
        assert.ok(res.stderr.includes(`ERROR: ${flag} needs`), res.stderr);
        assert.ok(!fs.existsSync(recorded), 'init.review must not run');
      });
    }
  }

  const sedFlags = (fence) => {
    // Every flag a sed substitution of the fence reads a value for: `--flag` followed by `=`, a space class or `(=| +)`.
    const found = new Set();
    for (const line of fence.split('\n').filter((l) => l.includes('sed -nE'))) {
      for (const m of line.matchAll(/--([a-z][a-z-]*)(?:=|\[\[:space:\]\]\+| \+|\(=\|)/g)) found.add(`--${m[1]}`);
    }
    return [...found].sort();
  };
  const hintValueFlags = () => {
    const hint = extractFrontmatter(fs.readFileSync(path.join(__dirname, '..', 'commands', 'gsd', 'review.md'), 'utf8'))['argument-hint'];
    assert.equal(typeof hint, 'string');
    return [...hint.matchAll(/(--[a-z][a-z-]*)\s+(?:N\b|<[^>]+>)/g)].map((m) => m[1]).filter((f) => f !== '--plans');
  };

  test('REVIEW_VALUE_FLAGS is exactly the flags the init.review parsing reads a value for', () => {
    assert.deepEqual(sedFlags(initFence()), [...REVIEW_VALUE_FLAGS].sort());
  });

  test('every flag the review argument-hint shows with a value (bar --plans) is in REVIEW_VALUE_FLAGS', () => {
    const flags = hintValueFlags();
    assert.ok(flags.length > 0, 'the hint holds at least `--phase N`');
    for (const flag of flags) assert.ok(REVIEW_VALUE_FLAGS.includes(flag), `${flag} takes a value in the argument-hint but not in REVIEW_VALUE_FLAGS`);
  });
});
