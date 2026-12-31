// allow-test-rule: source-text-is-the-product (see #7387)
// The workflow .md IS the product: the contract reads the text the agent host follows.

'use strict';

/**
 * #7387: detection cases for the `inline-run-end` text contract, and the list of incomplete plans that the step reads.
 * The contract runs against a copy of the files it reads, with one pinned sentence removed per case; every case must
 * be exactly one finding on that file. Since #7879 the list is `phase-plan-index --incomplete`, not a shell block.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { cli, ok, project, summary } = require('./helpers/execute-run.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'inline-run-end';
const HOST = 'gsd-core/workflows/execute-phase.md';
const ELABORATION = 'gsd-core/workflows/execute-phase/detail/elaboration.md';
const STEP = 'gsd-core/workflows/execute-phase/steps/inline-run-end.md';
const POINTER = 'read `execute-phase/steps/inline-run-end.md`';
const AUTONOMOUS = 'gsd-core/workflows/autonomous.md';
const GAP_CLOSURE = 'gsd-core/workflows/autonomous/steps/gap-closure.md';
const CHAIN = 'gsd-core/workflows/discuss-phase/modes/chain.md';
const AUTO_ADVANCE = 'gsd-core/workflows/plan-phase/steps/auto-advance-check.md';
const MANAGER = 'gsd-core/workflows/manager.md';
const NEXT = 'gsd-core/workflows/next.md';
const DISPATCH = 'gsd-core/workflows/discuss-phase-assumptions/steps/auto-advance-dispatch.md';
const CONVERGENCE = 'gsd-core/workflows/plan-review-convergence.md';
const FILES = [HOST, ELABORATION, STEP, AUTONOMOUS, GAP_CLOSURE, CHAIN, AUTO_ADVANCE, MANAGER, NEXT, DISPATCH, CONVERGENCE];
const STOPPED_BRANCH = '**EXECUTION STOPPED** (the report is headed `Execution Stopped`';
const STOPPED_ENDS = '`Execution Stopped`, or says the phase is stuck on a halted plan or waiting on incomplete predecessors';

/** A tree holding this contract and the files it reads, with `edit` applied to `target`. */
function copyOfRepoFiles(t, target, edit) {
  const root = createTempDir('gsd-inline-run-end-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'static-checks', 'text-contracts', `${CONTRACT}.cjs`), path.join(dir, `${CONTRACT}.cjs`));
  for (const rel of FILES) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const shipped = fs.readFileSync(path.join(REPO_ROOT, ...rel.split('/')), 'utf8');
    const text = rel === target ? edit(shipped) : shipped;
    if (rel === target) assert.notEqual(text, shipped, `the mutation must change ${rel}`);
    fs.writeFileSync(abs, text);
  }
  return { root, dir };
}

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const findingsOf = (tree) => textContracts.run({ ...tree, minContracts: 1 });

const removeOnce = (phrase) => (text) => {
  assert.equal(text.split(phrase).length, 2, `the file must carry ${JSON.stringify(phrase)} once`);
  return text.replace(phrase, () => '');
};

describe('inline-run-end contract (#7387)', () => {
  test('the real tree satisfies the contract', () => {
    assert.deepEqual(textContracts.run({ root: REPO_ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  const PINNED = [
    [HOST, `After the last plan, or on a stop, ${POINTER}`],
    [ELABORATION, `3. After the last plan, ${POINTER}`],
    [ELABORATION, `in the middle of a plan:** ${POINTER}`],
    [STEP, 'gsd_run query phase-plan-index'],
    [STEP, 'blocked by halted `{blocked_by}`'],
    [STEP, 'waiting on incomplete predecessors `{unresolved_dependencies}`'],
    [STEP, 'skipped by the user'],
    [STEP, 'stopped by the user before or during it'],
    [STEP, 'Do NOT run `verify_phase_goal`'],
    [STEP, 'do NOT mark the phase complete in ROADMAP or STATE'],
    [STEP, '## Phase {X}: {Name} Execution Stopped'],
    [STEP, 'gsd_run run resume-command --run {run}'],
    [STEP, 'with `--gaps-only`, only one with `gap_closure: true`'],
    [STEP, 'with `--wave N`, only one whose `wave` is N'],
    [STEP, 'first name their ids in one line'],
    [STEP, 'is left too, though it has a SUMMARY'],
    [STEP, 'the `## Wave {WAVE_FILTER} Complete` report of `handle_partial_wave_execution`'],
    [STEP, "do not run that file's index read"],
    [STEP, 'leave the phase open'],
    [STEP, 'also when `execute-phase.md` says to read it after `aggregate_results`'],
    [STEP, 'A block that fails ends the run'],
    [STEP, 'with the error as the reason'],
    [HOST, '**abort** (inline run: then read `execute-phase/steps/inline-run-end.md`)'],
    [ELABORATION, `In an inline run, ${POINTER} at once.`],
    [STEP, 'go on to `aggregate_results`'],
    [HOST, 'inline path per plan, then `execute-phase/steps/inline-run-end.md`'],
    [AUTONOMOUS, 'stopped before verification (`Execution Stopped`, stuck or waiting), here or after 3b or 3c: go to handle_blocker'],
    [AUTONOMOUS, 'with 3c as the failed step'],
    [AUTONOMOUS, "If plan-phase's chain ran execute-phase and that stopped before verification"],
    [AUTONOMOUS, 'If its chain ran execute-phase and that stopped before verification'],
    [AUTONOMOUS, "apply 3a's execute-phase stop rule"],
    [CONVERGENCE, `**If plan-phase reports ${STOPPED_ENDS}**`],
    [CONVERGENCE, `**If it reports ${STOPPED_ENDS}**`],
    [CONVERGENCE, 'display that report and exit this workflow; no review or replan'],
    [CONVERGENCE, 'display that report and exit this workflow; never go back to step 5a'],
    [CONVERGENCE, 'execute-phase run there does too'],
    [CONVERGENCE, 'A plan-phase chain that reports a stopped execute-phase run (step 4 or 5d) ends this run'],
    [GAP_CLOSURE, 'If its report is headed `Execution Stopped`'],
    [CHAIN, STOPPED_BRANCH],
    [AUTO_ADVANCE, STOPPED_BRANCH],
    [MANAGER, 'when an execute-phase result is headed `Execution Stopped`'],
    [NEXT, 'An execute-phase run in the chain stopped before verification'],
    [DISPATCH, 'GAPS FOUND / EXECUTION STOPPED'],
  ];
  for (const [rel, phrase] of PINNED) {
    test(`removing ${JSON.stringify(phrase)} from ${path.posix.basename(rel)} is exactly one finding`, (t) => {
      const found = findingsOf(copyOfRepoFiles(t, rel, removeOnce(phrase)));
      assert.equal(found.length, 1, found.map((f) => f.message).join('\n'));
      assert.ok(found[0].file.startsWith(rel), `${found[0].file} names ${rel}`);
    });
  }

  for (const [rel, anchor, restored] of [
    [HOST, '**Skip to handle_branching step**', 'After all plans, proceed to verification as normal.'],
    [ELABORATION, '## § 2', '3. After all plans: proceed to verification (same as normal mode).'],
  ]) {
    test(`restoring the old hand-over in ${path.posix.basename(rel)} is exactly one finding`, (t) => {
      const found = findingsOf(copyOfRepoFiles(t, rel, (text) => text.replace(anchor, () => `${restored}\n\n${anchor}`)));
      assert.equal(found.length, 1, found.map((f) => f.message).join('\n'));
    });
  }
});

describe('inline-run-end: phase-plan-index --incomplete reads the index again (#7387)', () => {
  const KEYS = ['id', 'wave', 'ready', 'blocked_by', 'unresolved_dependencies', 'gap_closure'];
  const END = 'END OF INCOMPLETE PLANS';

  const listing = (dir, ...more) => ok(dir, ['query', 'phase-plan-index', ...more, '01', '--incomplete']);
  const linesOf = (dir, ...more) => {
    const text = cli(dir, ['query', 'phase-plan-index', ...more, '01', '--incomplete']);
    assert.equal(text.exitCode, 0, text.stderr);
    return text.stdout.trimEnd().split('\n');
  };
  /** The rows of the list; the last line must be the end mark, which tells a complete list from a cut one. */
  const rowsOf = (dir, ...more) => {
    const lines = linesOf(dir, ...more);
    assert.equal(lines.at(-1), END);
    return lines.slice(0, -1).map((line) => JSON.parse(line));
  };

  const plan = (wave, extra = '') => `---\nwave: ${wave}\n${extra}---\n# Plan\n`;
  function phase(t) {
    const p = project(t, { plans: ['01-01', '01-02', '01-03'], git: false });
    fs.writeFileSync(path.join(p.phaseDir, '01-02-PLAN.md'), plan(2, 'depends_on: ["01-01"]\ngap_closure: true\n'));
    fs.writeFileSync(path.join(p.phaseDir, '01-03-PLAN.md'), plan(3, 'depends_on: ["01-02"]\n'));
    return p;
  }

  test('the incomplete plans only, each row with what the default index says about it', (t) => {
    const p = phase(t);
    summary(p.phaseDir, '01-01');
    const index = ok(p.dir, ['query', 'phase-plan-index', '01']);
    const expected = index.plans.filter((entry) => !entry.has_summary)
      .map((entry) => Object.fromEntries(KEYS.filter((key) => entry[key] !== undefined).map((key) => [key, entry[key]])));
    const rows = rowsOf(p.dir);
    assert.deepEqual(rows.map((row) => [row.id, row.wave]), [['01-02', 2], ['01-03', 3]]);
    assert.deepEqual(rows, expected);
  });

  test('with every plan complete the end mark is alone', (t) => {
    const p = phase(t);
    for (const id of ['01-01', '01-02', '01-03']) summary(p.phaseDir, id);
    assert.deepEqual(linesOf(p.dir), [END]);
  });

  test('with --ws the list is read from the workstream', (t) => {
    const p = phase(t);
    const stream = path.join(p.planning, 'workstreams', 'alpha', 'phases', '01-y');
    fs.mkdirSync(stream, { recursive: true });
    fs.writeFileSync(path.join(stream, '01-07-PLAN.md'), plan(1));
    assert.deepEqual(rowsOf(p.dir, '--ws=alpha').map((row) => row.id), ['01-07']);
  });

  test('a long list is printed in full, never as an @file: answer', (t) => {
    const ids = Array.from({ length: 600 }, (_, n) => `01-${String(n + 1).padStart(3, '0')}`);
    const p = project(t, { plans: ids, git: false });
    assert.deepEqual(rowsOf(p.dir).map((row) => row.id), ids);
    assert.ok(!String(listing(p.dir)).startsWith('@file:'));
  });

  test('a read that fails exits non-zero and prints no end mark', (t) => {
    const p = phase(t);
    const result = cli(p.dir, ['query', 'phase-plan-index', '09', '--incomplete']);
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.doesNotMatch(result.stdout, /END OF INCOMPLETE PLANS/);
  });
});
