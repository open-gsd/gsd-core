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
const { stampArgsTerminator } = require('../gsd-core/bin/lib/args-terminator.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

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
    // The runtime-launcher preamble (sync-runtime-launcher.cjs) defines gsd_run itself; these rows supply their own gsd_run stub.
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).filter((l) => !l.startsWith('_GSD_SHIM_NAME=')).join('\n'))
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
  const phaseDir = path.join(root, '.planning', 'phases', '12-foo');
  const runDir = path.join(root, 'run');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  // What gather_context saves (`.init.json`) and what scope-select.md reads back from it as data.
  fs.writeFileSync(path.join(runDir, '.init.json'), JSON.stringify({ phase_dir: phaseDir, phase_number: '12', padded_phase: '12' }));
  fs.writeFileSync(path.join(runDir, '.phase-dir'), phaseDir);
  fs.writeFileSync(path.join(runDir, '.reviews-file'), path.join(phaseDir, '12-REVIEWS.md'));
  fs.writeFileSync(path.join(runDir, '.phase-num'), '12');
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

    for (const args of ['--phase 12 --gaps\r\n', '--phase 12\r\n--gaps\r\n', '--phase\t12\t--gaps\t']) {
      test(`[${shell.name}] ${JSON.stringify(args)} selects the gap-closure plans only (a CR is a blank, never part of the flag)`, (t) => {
        const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': '---\nphase: 12\ngap_closure: true\n---\n# plan\n' });
        t.after(() => cleanup(fx.root));
        const res = runFence(shell, scopeFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args });
        assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
        const scope = JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8'));
        assert.strictEqual(scope.scope, 'gaps');
        assert.deepEqual(scope.plans.map((p) => p.id), ['12-02']);
      });
    }

    for (const args of ['--phase 12 --gap', '--phase 12 --plan 01', '--phase 12 --unexecute', '--phase 12 --Gaps']) {
      test(`[${shell.name}] ${args} stops the run instead of reviewing every plan`, (t) => {
        const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN });
        t.after(() => cleanup(fx.root));
        const res = runFence(shell, scopeFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args });
        assert.notStrictEqual(res.status, 0);
        assert.ok(res.stderr.includes('REVIEW_SCOPE_REFUSED') && res.stderr.includes('did you mean'), res.stderr);
        assert.ok(!fs.existsSync(path.join(fx.runDir, '.review-scope.json')));
      });
    }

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

    test(`[${shell.name}] --exit-contract=v9 in the review args is the user's text: no gsd-tools error, no stack trace`, (t) => {
      const fx = makeFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': PLAN });
      t.after(() => cleanup(fx.root));
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12 --plans 02 --exit-contract=v9',
      });
      assert.strictEqual(res.status, 0, `fence exited ${res.status}: ${res.stderr}`);
      assert.ok(!res.stderr.includes('resolveContractVersion'), res.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8')).plans.map((p) => p.id), ['12-02']);
    });

    test(`[${shell.name}] --json-errors in the review args does not turn the refusal into JSON`, (t) => {
      const fx = makeFixture({ '12-01-PLAN.md': PLAN });
      t.after(() => cleanup(fx.root));
      const res = runFence(shell, scopeFence(), fx.root, {
        runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12 --plans 99 --json-errors',
      });
      assert.notStrictEqual(res.status, 0);
      assert.ok(res.stderr.includes('REVIEW_SCOPE_REFUSED'), res.stderr);
      assert.ok(!res.stderr.includes('"ok":false'), `the error must stay plain text: ${res.stderr}`);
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

    for (const [name, write] of [
      ['missing', () => {}],
      ['corrupt', (fx) => fs.writeFileSync(path.join(fx.runDir, '.review-scope.json'), '{"scope": ')],
      ['without a scope field', (fx) => fs.writeFileSync(path.join(fx.runDir, '.review-scope.json'), '{"total": 1}')],
    ]) {
      test(`[${shell.name}] a ${name} .review-scope.json is refused with REVIEW_SCOPE_CARRY_FAILED, REVIEWS.md unchanged`, (t) => {
        const fx = makeFixture({});
        t.after(() => cleanup(fx.root));
        write(fx);
        fs.writeFileSync(reviewsPath(fx), CLEAN);
        const res = runFence(shell, fullAppendFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, paddedPhase: '12' });
        assert.notStrictEqual(res.status, 0, 'an unreadable scope must exit non-zero');
        assert.ok(res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED: cannot read the review scope'), res.stderr);
        assert.strictEqual(fs.readFileSync(reviewsPath(fx), 'utf8'), CLEAN);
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
      ['--ws=foo --phase 3', 'query init.review --ws=foo 3'],
      ['--phase=3.1 --ws foo --codex', 'query init.review --ws=foo 3.1'],
      ['--phase 03 --ws foo --plans 01', 'query init.review --ws=foo 03'],
      ['--codex', 'query init.review '],
      ['--ws "foo" --phase 03', 'query init.review --ws=foo 03'],
      ['--phase=3.1-a_b', 'query init.review 3.1-a_b'],
      ['--phase 4.1', 'query init.review 4.1'],
      ['--ws a.b_c-d', 'query init.review --ws=a.b_c-d '],
      ['--ws "name"', 'query init.review --ws=name '],
      ["--ws 'name' --phase 2", 'query init.review --ws=name 2'],
      // tabs, carriage returns and newlines read as blanks before any flag is parsed
      ['--codex\t--ws name', 'query init.review --ws=name '],
      ['--codex\n--ws name', 'query init.review --ws=name '],
      ['--codex\r\n--ws name', 'query init.review --ws=name '],
      ['--phase 4 --gaps\r\n', 'query init.review 4'],
      ['--phase\n4', 'query init.review 4'],
      ['--phase\t4', 'query init.review 4'],
      ['--ws\tfoo', 'query init.review --ws=foo '],
      ['--phase 3 --ws\tfoo', 'query init.review --ws=foo 3'],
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

    for (const [args, flag] of [
      ['--phase --codex', '--phase'], ['--phase=', '--phase'], ['--phase', '--phase'], ['--ws --codex', '--ws'], ['--ws=', '--ws'], ['--ws', '--ws'],
      ['--phase 3 --phase 4', '--phase'], ['--phase 3 --phase=4', '--phase'], ['--phase=3\n--phase=4', '--phase'],
      ['--ws a --ws=b', '--ws'], ['--ws "a b" --phase 3', '--ws'],
      ['--ws=foo --ws bar', '--ws'], ['--ws a --ws b', '--ws'],
      // adjacent repeats (the separating space is shared), a lone or doubled `=`, a flag glued to the word before it
      ['--phase --phase 4', '--phase'], ['--ws --ws foo', '--ws'], ['--phase 3 --ws --ws foo', '--ws'],
      ['--phase =4', '--phase'], ['--phase==4', '--phase'], ['x--phase 4', '--phase'], ['--phase 4x--phase', '--phase'],
      ['--ws =foo', '--ws'], ['x--ws foo', '--ws'],
      // a value is the whole token: nothing past the first character outside letters, digits, . _ - is dropped silently
      ['--phase 4/x', '--phase'], ['--phase 4,5', '--phase'], ['--phase 4:x', '--phase'], ['--phase=4/x', '--phase'], ['--phase "4"', '--phase'],
      ['--ws name/../etc', '--ws'], ['--ws=name/../etc', '--ws'], ['--ws foo:bar', '--ws'], ['--ws=foo:bar', '--ws'], ['--ws "name"x', '--ws'], ['--ws "name', '--ws'], ["--ws 'name\"", '--ws'],
      // a token that starts with a flag name but is neither the flag nor the flag followed by `=`
      ['--phase4', '--phase'], ['--phases 4', '--phase'], ['--phases 03', '--phase'], ['--wsname', '--ws'], ['--ws-x foo', '--ws'],
      ['--phase\n--phase 4', '--phase'], ['--ws\n--ws foo', '--ws'],
      // backslashes are text, not echo escapes: the validator reads the arguments through printf
      ['--phase 4\\c', '--phase'], ['--phase 4\\nx', '--phase'], ['--ws foo\\c', '--ws'],
    ]) {
      test(`[${shell.name}] ${args} stops with an error naming ${flag}, before init.review runs`, (t) => {
        const fx = makeFixture({});
        t.after(() => cleanup(fx.root));
        const recorded = path.join(fx.root, 'init-args.txt');
        const res = runFence(shell, initFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args, stub: RECORD_STUB(recorded) });
        assert.notStrictEqual(res.status, 0, 'a flag with no value must exit non-zero');
        assert.ok(res.stderr.includes(`ERROR: ${flag}: `), res.stderr);
        assert.ok(!fs.existsSync(recorded), 'init.review must not run');
      });
    }
  }

  // The error names the offending token and says whether it is misspelt or glued, has a bad value, or is repeated.
  for (const shell of SHELLS) {
    for (const [args, flag, want] of [
      ['--phases 4', '--phase', '"--phases" is misspelt or glued to a word'],
      ['--phase-dir x', '--phase', '"--phase-dir" is misspelt or glued to a word'],
      ['x--phase 4', '--phase', '"x--phase" is misspelt or glued to a word'],
      ['--ws-style foo', '--ws', '"--ws-style" is misspelt or glued to a word'],
      ['--phase 4/x', '--phase', '"--phase 4/x" has a missing or bad value'],
      ['--phase --codex', '--phase', '"--phase --codex" has a missing or bad value'],
      ['--ws foo:bar', '--ws', '"--ws foo:bar" has a missing or bad value'],
      ['--ws=foo:bar', '--ws', '"--ws=foo:bar" has a missing or bad value'],
      ['--phase 3 --phase 4', '--phase', 'given more than once'],
      ['--ws a --ws b', '--ws', 'given more than once'],
    ]) {
      test(`[${shell.name}] ${JSON.stringify(args)} is refused naming "${want}"`, (t) => {
        const fx = makeFixture({});
        t.after(() => cleanup(fx.root));
        const recorded = path.join(fx.root, 'init-args.txt');
        const res = runFence(shell, initFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args, stub: RECORD_STUB(recorded) });
        assert.notStrictEqual(res.status, 0);
        assert.ok(res.stderr.includes(`ERROR: ${flag}: ${want}`), res.stderr);
        assert.ok(res.stderr.includes('in one pair of quotes'), 'the message says a --ws name may be quoted');
        assert.ok(!fs.existsSync(recorded), 'init.review must not run');
      });
    }

    // zsh's echo reads `\c` as "stop here", which cuts the text the canonical sed lines see; a flag the validator
    // counted but the sed lines could not read back must stop the run, never be dropped. bash keeps the text whole.
    test(`[${shell.name}] a backslash-c between the flags never drops --ws silently`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      const recorded = path.join(fx.root, 'init-args.txt');
      const res = runFence(shell, initFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 4 \\c --ws foo', stub: RECORD_STUB(recorded) });
      if (fs.existsSync(recorded)) {
        assert.strictEqual(res.status, 0, res.stderr);
        assert.strictEqual(fs.readFileSync(recorded, 'utf8'), 'query init.review --ws=foo 4');
      } else {
        assert.notStrictEqual(res.status, 0);
        assert.ok(res.stderr.includes('its value was not read back'), res.stderr);
      }
    });
  }

  const sedFlags = (fence) => {
    // Every flag a sed substitution of the fence reads a value for: `--flag` followed by a value delimiter (`=`, `(`, `[`, or a blank).
    const found = new Set();
    for (const line of fence.split('\n').filter((l) => l.includes('sed -nE'))) {
      for (const m of line.matchAll(/--([a-z][a-z-]*)(?=[=( ]|\[)/g)) found.add(`--${m[1]}`);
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

describe('#4863 phase paths and review arguments are passed to the shell as data', () => {
  const commitFence = () => bashFence((body) => body.includes('query commit'), 'no ```bash fence of review.md calls `query commit` — commit fence anchor drifted');
  const diagFence = () => bashFence((body) => body.includes('DIAG_DIR='), 'no ```bash fence of review.md sets DIAG_DIR — preserve fence anchor drifted');
  // A phase directory name made of shell metacharacters: command substitution, a backtick pair, a quote and a semicolon.
  const ODD_DIR = '01-a$(touch marker-file)b;`touch marker-file`"q';
  const MARKER = 'marker-file';
  const NONCE = '0123456789abcdef0123456789abcdef';
  const posixOnly = process.platform === 'win32' ? { skip: 'a directory name cannot hold a double quote on Windows' } : {};

  function oddFixture(files) {
    const root = createTempDir('gsd-4863-data-');
    const phaseDir = path.join('.planning', 'phases', ODD_DIR);
    const runDir = path.join(root, 'run');
    fs.mkdirSync(path.join(root, phaseDir), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, phaseDir, name), content);
    fs.writeFileSync(path.join(runDir, '.init.json'), JSON.stringify({ phase_dir: phaseDir, phase_number: '12', padded_phase: '12' }));
    return { root, runDir, phaseDir };
  }
  const noMarker = (fx) => !fs.existsSync(path.join(fx.root, MARKER)) && !fs.existsSync(path.join(fx.runDir, MARKER));

  for (const shell of SHELLS) {
    test(`[${shell.name}] a phase directory name with shell metacharacters is read as data by the select, carry, append and commit blocks`, posixOnly, (t) => {
      const fx = oddFixture({ '12-01-PLAN.md': PLAN, '12-02-PLAN.md': '---\nphase: 12\ngap_closure: true\n---\n# plan\n' });
      t.after(() => cleanup(fx.root));
      const opts = { runDir: fx.runDir, phaseDir: fx.phaseDir, cwd: fx.root };
      let res = runFence(shell, scopeFence(), fx.root, { ...opts, args: '--phase 12 --gaps' });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.runDir, '.review-scope.json'), 'utf8')).plans.map((p) => p.id), ['12-02']);
      assert.strictEqual(fs.readFileSync(path.join(fx.runDir, '.phase-dir'), 'utf8'), fx.phaseDir);
      assert.strictEqual(fs.readFileSync(path.join(fx.runDir, '.reviews-file'), 'utf8'), `${fx.phaseDir}/12-REVIEWS.md`);
      assert.strictEqual(fs.readFileSync(path.join(fx.runDir, '.phase-num'), 'utf8'), '12');

      fs.writeFileSync(path.join(fx.root, fx.phaseDir, '12-REVIEWS.md'), '---\nreviewed_at: t0\nscope: full\n---\n# old\n');
      res = runFence(shell, carryFence(), fx.root, opts);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.ok(fs.statSync(path.join(fx.runDir, '.prior-review-block.md')).size > 0);
      fs.writeFileSync(path.join(fx.root, fx.phaseDir, '12-REVIEWS.md'), '---\nscope: gaps\n---\n# new\n');
      res = runFence(shell, appendFence(), fx.root, opts);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(fs.readFileSync(path.join(fx.root, fx.phaseDir, '12-REVIEWS.md'), 'utf8'), /## Prior Review Cycles/);

      fs.writeFileSync(path.join(fx.runDir, '.review-scope.json'), JSON.stringify({ scope: 'full', plans: [] }));
      fs.writeFileSync(path.join(fx.root, fx.phaseDir, '12-REVIEWS.md'), '---\nscope: full\n---\n# n\n');
      res = runFence(shell, fullAppendFence(), fx.root, opts);
      assert.strictEqual(res.status, 0, res.stderr);

      const rec = path.join(fx.root, 'commit-args.txt');
      res = runFence(shell, commitFence(), fx.root, { ...opts, stub: `gsd_run() { printf '%s\\n' "$@" > '${rec}'; }\n` });
      assert.strictEqual(res.status, 0, res.stderr);
      const got = splitLines(fs.readFileSync(rec, 'utf8'));
      assert.ok(got.includes(`${fx.phaseDir}/12-REVIEWS.md`), JSON.stringify(got));
      assert.ok(got.includes('docs: cross-AI review for phase 12'), JSON.stringify(got));
      assert.ok(noMarker(fx), 'no file was created by the directory name');
    });

    test(`[${shell.name}] a phase directory name with shell metacharacters is read as data by the diagnostics block`, posixOnly, (t) => {
      const fx = oddFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(path.join(fx.runDir, '.phase-dir'), fx.phaseDir);
      fs.writeFileSync(path.join(fx.runDir, 'gsd-review-codex.md'), 'lane output\n');
      const res = runFence(shell, diagFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, cwd: fx.root });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.ok(fs.existsSync(path.join(fx.root, fx.phaseDir, '.review-diagnostics')), 'diagnostics are preserved under the directory');
      assert.ok(!fs.existsSync(path.join(fx.root, MARKER)));
    });

    for (const args of ['x\nGSD_ARGS_END\ntouch marker-file', 'GSD_ARGS_END\ntouch marker-file', 'x\nGSD_ARGS_END\r\ntouch marker-file', 'x\nGSD_ARGS_END\n$(touch marker-file)']) {
      test(`[${shell.name}] review arguments naming the heredoc terminator are data once the install stamps its own terminator: ${JSON.stringify(args)}`, (t) => {
        const fx = makeFixture({ '12-01-PLAN.md': PLAN });
        t.after(() => cleanup(fx.root));
        const stubInit = `gsd_run() { printf '%s' '{"phase_dir":"x","padded_phase":"12","phase_number":"12"}'; }\n`;
        const select = runFence(shell, stampArgsTerminator(scopeFence(), NONCE), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args, cwd: fx.root });
        assert.ok(!fs.existsSync(path.join(fx.root, MARKER)), `select block ran the forged line: ${select.stderr}`);
        const parse = runFence(shell, stampArgsTerminator(initFence(), NONCE), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args, cwd: fx.root, stub: stubInit });
        assert.ok(!fs.existsSync(path.join(fx.root, MARKER)), `parse block ran the forged line: ${parse.stderr}`);
      });
    }

    test(`[${shell.name}] control: without the install's terminator the forged line is what runs, so the rows above prove the stamp`, (t) => {
      const fx = makeFixture({ '12-01-PLAN.md': PLAN });
      t.after(() => cleanup(fx.root));
      runFence(shell, scopeFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args: 'x\nGSD_ARGS_END\ntouch marker-file', cwd: fx.root });
      assert.ok(fs.existsSync(path.join(fx.root, MARKER)));
    });
  }

  test('every typed-text heredoc of review.md and its steps opens in the one quoted form the install stamps', () => {
    const text = readWorkflowCombined(REVIEW_WORKFLOW);
    const openers = text.split(/\r?\n/).filter((l) => /<<[-~]?\s*["']?GSD_ARGS_END\b/.test(l));
    assert.strictEqual(openers.length, 3, 'the argument parse, the plan selection and the review:pre hooks block (its own shell, so it parses --ws itself, #7292) each capture the typed text once');
    for (const l of openers) assert.ok(l.includes("<<'GSD_ARGS_END'"), l);
    const stamped = stampArgsTerminator(text, NONCE);
    assert.ok(!/^GSD_ARGS_END\r?$/m.test(stamped), 'no closing line keeps the shipped terminator');
    assert.strictEqual(stamped.split(`GSD_ARGS_END_${NONCE}`).length - 1, 6, 'three openers and three closing lines are stamped');
  });
});

const posixOnlyRow = process.platform === 'win32' ? { skip: 'a directory name cannot hold these characters on Windows' } : {};

describe('#4863 a missing or unusable phase is refused with its own message', () => {
  const commitFence = () => bashFence((body) => body.includes('query commit'), 'no ```bash fence of review.md calls `query commit` — commit fence anchor drifted');
  const diagFence = () => bashFence((body) => body.includes('DIAG_DIR='), 'no ```bash fence of review.md sets DIAG_DIR — preserve fence anchor drifted');
  const ODD = '01-a$(touch marker-file)b';

  function withInit(fx, init) {
    cleanup(path.join(fx.runDir, '.review-scope.json'));
    for (const name of ['.phase-dir', '.reviews-file', '.phase-num']) cleanup(path.join(fx.runDir, name));
    fs.writeFileSync(path.join(fx.runDir, '.init.json'), init);
    fs.writeFileSync(path.join(fx.runDir, '.phase-arg'), '99');
  }

  for (const shell of SHELLS) {
    for (const [name, init, want] of [
      ['an init with no phase directory (unknown phase)', JSON.stringify({ phase_dir: null, phase_number: null, padded_phase: null }), 'no phase directory exists for phase "99"'],
      ['an init that is not JSON (init.review failed)', 'ERROR: phase 99 not found', 'init.review returned no phase data'],
      ['an init whose phase directory holds a newline', JSON.stringify({ phase_dir: '.planning/phases/12\nfoo', phase_number: '12', padded_phase: '12' }), 'holds a control character'],
      ['an init with no padded phase', JSON.stringify({ phase_dir: '.planning/phases/12-foo', phase_number: '12' }), 'holds a control character'],
    ]) {
      test(`[${shell.name}] ${name} stops the run with REVIEW_SCOPE_REFUSED and writes nothing`, (t) => {
        const fx = makeFixture({ '12-01-PLAN.md': PLAN });
        t.after(() => cleanup(fx.root));
        withInit(fx, init);
        const res = runFence(shell, scopeFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, args: '--phase 12', cwd: fx.root });
        assert.notStrictEqual(res.status, 0);
        assert.ok(res.stderr.includes('REVIEW_SCOPE_REFUSED') && res.stderr.includes(want), res.stderr);
        assert.ok(!/Missing value|SyntaxError|at JSON\.parse|node:internal/.test(res.stderr), res.stderr);
        for (const f of ['.review-scope.json', '.phase-dir', '.reviews-file', '.phase-num']) assert.ok(!fs.existsSync(path.join(fx.runDir, f)), f);
      });
    }

    test(`[${shell.name}] the carry and append blocks refuse when the REVIEWS.md name was not saved`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(path.join(fx.runDir, '.review-scope.json'), JSON.stringify({ scope: 'gaps', plans: [] }));
      fs.writeFileSync(path.join(fx.runDir, '.reviews-file'), '');
      for (const fence of [carryFence(), appendFence(), fullAppendFence()]) {
        const res = runFence(shell, fence, fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, cwd: fx.root });
        assert.notStrictEqual(res.status, 0, res.stderr);
        assert.ok(res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED') && res.stderr.includes('was not saved'), res.stderr);
      }
    });

    test(`[${shell.name}] the carry and append blocks refuse when the phase directory was not saved`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(path.join(fx.runDir, '.review-scope.json'), JSON.stringify({ scope: 'gaps', plans: [] }));
      cleanup(path.join(fx.runDir, '.phase-dir'));
      for (const fence of [carryFence(), appendFence(), fullAppendFence()]) {
        const res = runFence(shell, fence, fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, cwd: fx.root });
        assert.notStrictEqual(res.status, 0, res.stderr);
        assert.ok(res.stderr.includes('REVIEW_SCOPE_CARRY_FAILED') && res.stderr.includes('was not saved'), res.stderr);
      }
    });

    test(`[${shell.name}] the commit block commits nothing when the saved names are missing`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      fs.writeFileSync(path.join(fx.runDir, '.reviews-file'), '');
      const rec = path.join(fx.root, 'commit-args.txt');
      const res = runFence(shell, commitFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, cwd: fx.root, stub: `gsd_run() { printf '%s\\n' "$@" > '${rec}'; }\n` });
      assert.notStrictEqual(res.status, 0);
      assert.ok(res.stderr.includes('nothing was committed'), res.stderr);
      assert.ok(!fs.existsSync(rec), 'gsd_run was not called');
    });

    test(`[${shell.name}] the diagnostics block keeps the run directory and fails when the phase directory was not saved`, (t) => {
      const fx = makeFixture({});
      t.after(() => cleanup(fx.root));
      cleanup(path.join(fx.runDir, '.phase-dir'));
      fs.writeFileSync(path.join(fx.runDir, 'gsd-review-codex.md'), 'lane output\n');
      const res = runFence(shell, diagFence(), fx.root, { runDir: fx.runDir, phaseDir: fx.phaseDir, cwd: fx.root });
      assert.notStrictEqual(res.status, 0);
      assert.ok(res.stderr.includes('REVIEW_DIAGNOSTICS_FAILED'), res.stderr);
      assert.ok(fs.existsSync(path.join(fx.runDir, 'gsd-review-codex.md')), 'the evidence stays in the run directory');
      assert.ok(!fs.existsSync(path.join(path.sep, '.review-diagnostics')), 'nothing is written at the filesystem root');
      const all = `${res.stderr}\n${res.stdout}`;
      assert.ok(all.includes('evidence preservation to the phase directory failed'), `the warning names no path that was never set: ${all}`);
      assert.ok(!/preservation to \//.test(all), `no bogus diagnostics path in: ${all}`);
    });

    test(`[${shell.name}] the carry failure line printed by the shell names no path`, posixOnlyRow, (t) => {
      const root = createTempDir('gsd-4863-nopath-');
      t.after(() => cleanup(root));
      const phaseDir = path.join(root, '.planning', 'phases', ODD);
      const runDir = path.join(root, 'run');
      fs.mkdirSync(path.join(phaseDir, '12-REVIEWS.md'), { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, '.reviews-file'), path.join(phaseDir, '12-REVIEWS.md'));
      fs.writeFileSync(path.join(runDir, '.review-scope.json'), JSON.stringify({ scope: 'gaps', plans: [] }));
      const res = runFence(shell, carryFence(), root, { runDir, phaseDir, cwd: root });
      assert.notStrictEqual(res.status, 0);
      const line = res.stderr.split(/\r?\n/).find((l) => l.startsWith('REVIEW_SCOPE_CARRY_FAILED'));
      assert.ok(line && !line.includes('touch') && !line.includes(root), line);
      assert.ok(!fs.existsSync(path.join(root, 'marker-file')));
    });
  }
});
