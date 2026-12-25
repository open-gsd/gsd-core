// allow-test-rule: source-text-is-the-product (see #7387)
// The workflow .md IS the product: the agent host runs its bash fences as written.

'use strict';

/**
 * #7387: detection cases for the `inline-run-end` text contract, and the shell block of the step file run in bash.
 * The contract runs against a copy of the files it reads, with one pinned sentence removed per case; every case must
 * be exactly one finding on that file.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { span, runBash } = require('./helpers/doc-bash-span.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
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
    [STEP, '/gsd:execute-phase {phase} {interactive_flag} {gaps_flag} {wave_flag} {cross_ai_flag} ${GSD_WS}'],
    [STEP, '`--cross-ai` or `--no-cross-ai`'],
    [STEP, 'with `--gaps-only`, only one with `gap_closure: true`'],
    [STEP, 'with `--wave N`, only one whose `wave` is N'],
    [STEP, 'first name their ids in one line'],
    [STEP, 'is left too, though it has a SUMMARY'],
    [STEP, 'the `## Wave {WAVE_FILTER} Complete` report of `handle_partial_wave_execution`'],
    [STEP, "do not run that file's index read"],
    [STEP, 'leave the phase open'],
    [STEP, 'Both commands of that report get the flags this run had (`--interactive`, `--gaps-only`, `--cross-ai`/`--no-cross-ai`)'],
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
    [CONVERGENCE, 'or a stopped execute-phase run at step 4 or 5d ends earlier'],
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

describe('inline-run-end: the shell block reads the index again (#7387)', { skip: posixBashSkip() }, () => {
  const INDEX = JSON.stringify({
    plans: [
      { id: '01', has_summary: true },
      { id: '02', has_summary: false, ready: true, unresolved_dependencies: [], gap_closure: false },
    ],
  });

  /** Run the shipped block with the typed arguments in place of $ARGUMENTS; gsd_run prints its arguments on stderr. */
  function runBlock({ args = '01 --interactive', stdout, rc = 0 }) {
    const lines = span(STEP, 'IFS= read -rd', "' || {")
      .filter((line) => !line.startsWith('_GSD_SHIM_NAME='))
      .map((line) => (line === '$ARGUMENTS' ? args : line.replace('{phase_number}', () => '01')));
    return runBash(lines, { stdout, rc }, {
      preamble: [`gsd_run() { printf '[%s]' "$@" >&2; printf %s "$STUB_OUT"; return "$STUB_RC"; }`],
    });
  }

  const rowsOf = (stdout) => stdout.split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  const incompleteOf = (stdout) => rowsOf(stdout).map((row) => row.id);
  // The last line tells a complete list from a cut one.
  const assertListEnded = (stdout) => assert.equal(stdout.trimEnd().split('\n').at(-1), 'END OF INCOMPLETE PLANS');

  test('without --ws it reads the root index and lists the incomplete plans only', () => {
    const r = runBlock({ stdout: INDEX });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /\[query\]\[phase-plan-index\]\[01\]/);
    assert.deepEqual(incompleteOf(r.stdout), ['02']);
    assertListEnded(r.stdout);
  });

  test('with every plan complete it prints the last line alone', () => {
    const r = runBlock({ stdout: JSON.stringify({ plans: [{ id: '01', has_summary: true }, { id: '02', has_summary: true }] }) });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rowsOf(r.stdout), []);
    assertListEnded(r.stdout);
  });

  test('each row carries what decides whether the plan counts and why it is left', () => {
    const rows = [
      { id: '02', wave: 1, ready: true, blocked_by: [], unresolved_dependencies: [], gap_closure: false },
      { id: '03', wave: 2, ready: false, blocked_by: ['02'], unresolved_dependencies: ['02'], gap_closure: true },
      // No gap_closure key stays no key: the step stops on it under --gaps-only instead of reading it as false.
      { id: '04', wave: 3, ready: false, blocked_by: [], unresolved_dependencies: ['03'] },
    ];
    const plans = [{ id: '01', wave: 1, has_summary: true }, ...rows.map((row) => ({ ...row, has_summary: false, objective: 'x' }))];
    const r = runBlock({ args: '01 --interactive --wave 2 --gaps-only', stdout: JSON.stringify({ plans }) });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rowsOf(r.stdout), rows);
    assertListEnded(r.stdout);
  });

  test('with --ws it reads the workstream index', () => {
    const r = runBlock({ args: '01 --interactive --ws alpha', stdout: INDEX });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /\[query\]\[phase-plan-index\]\[--ws=alpha\]\[01\]/);
    assertListEnded(r.stdout);
  });

  test('with --wave and --ws an open plan of a later wave is listed from the workstream index', () => {
    const plans = [{ id: '01', wave: 1, has_summary: true }, { id: '02', wave: 2, has_summary: false }];
    const r = runBlock({ args: '01 --interactive --wave 1 --ws alpha', stdout: JSON.stringify({ plans }) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /\[query\]\[phase-plan-index\]\[--ws=alpha\]\[01\]/);
    assert.deepEqual(rowsOf(r.stdout), [{ id: '02', wave: 2 }]);
    assertListEnded(r.stdout);
  });

  test('an @file: answer is read in full', (t) => {
    const dir = createTempDir('gsd-inline-run-end-index-');
    t.after(() => cleanup(dir));
    const file = path.join(dir, 'index.json');
    const plans = Array.from({ length: 600 }, (_, n) => ({ id: `p${n}`, has_summary: false, files_modified: ['x'.repeat(100)] }));
    fs.writeFileSync(file, JSON.stringify({ plans }));
    const r = runBlock({ stdout: `@file:${file}` });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(incompleteOf(r.stdout), plans.map((p) => p.id));
    assertListEnded(r.stdout);
  });

  for (const [name, answer] of [
    ['a failing command', { stdout: '', rc: 1 }],
    ['an @file: answer that cannot be read', { stdout: '@file:/nonexistent/index.json' }],
    ['an answer that names an error', { stdout: '{"error":"Phase not found","plans":[]}' }],
    ['an answer that is not JSON', { stdout: 'nonsense' }],
  ]) {
    test(`${name} stops the run with FATAL and lists nothing`, () => {
      const r = runBlock(answer);
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, /FATAL: .*stop/);
      assert.doesNotMatch(r.stdout, /END OF INCOMPLETE PLANS/);
    });
  }
});
