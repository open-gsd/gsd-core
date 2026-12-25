'use strict';

// An inline execute-phase run (`--interactive`, or Copilot's sequential path) that leaves plans of the phase
// incomplete names them, skips verification and leaves the phase open (#7387). One step file owns the rule;
// check_interactive_mode in the spine and § 1 of the elaboration point to it, for the end of the loop and for a stop,
// and the cross-AI delegation points to it for an abort.

const HOST = 'gsd-core/workflows/execute-phase.md';
const ELABORATION = 'gsd-core/workflows/execute-phase/detail/elaboration.md';
const STEP = 'gsd-core/workflows/execute-phase/steps/inline-run-end.md';
const POINTER = 'read `execute-phase/steps/inline-run-end.md`';
const OLD_SPINE = 'After all plans, proceed to verification as normal';
const OLD_ELABORATION = 'After all plans: proceed to verification';
const COPILOT = 'inline path per plan, then `execute-phase/steps/inline-run-end.md`';
const SPINE_ABORT = '**abort** (inline run: then read `execute-phase/steps/inline-run-end.md`)';
const ELABORATION_ABORT = `In an inline run, ${POINTER} at once.`;

// The workflows that start execute-phase: each must stop on a run that verified nothing, or it would act on an
// earlier run's verification report, or plan and execute once more.
const WORKFLOWS = 'gsd-core/workflows';
const STOPPED_BRANCH = '**EXECUTION STOPPED** (the report is headed `Execution Stopped`';
const STOPPED_ENDS = '`Execution Stopped`, or says the phase is stuck on a halted plan or waiting on incomplete predecessors';
const CALLERS = [
  // autonomous.md reads the stop wherever control returns: after discuss (3a), after plan (3b) and after 3c.
  [`${WORKFLOWS}/autonomous.md`, 'stopped before verification (`Execution Stopped`, stuck or waiting), here or after 3b or 3c: go to handle_blocker'],
  [`${WORKFLOWS}/autonomous.md`, 'with 3c as the failed step'],
  [`${WORKFLOWS}/autonomous.md`, "If plan-phase's chain ran execute-phase and that stopped before verification"],
  [`${WORKFLOWS}/autonomous.md`, 'If its chain ran execute-phase and that stopped before verification'],
  [`${WORKFLOWS}/autonomous.md`, "apply 3a's execute-phase stop rule"],
  // The convergence loop starts plan-phase, whose chain can go on to execute-phase.
  [`${WORKFLOWS}/plan-review-convergence.md`, `**If plan-phase reports ${STOPPED_ENDS}**`],
  [`${WORKFLOWS}/plan-review-convergence.md`, `**If it reports ${STOPPED_ENDS}**`],
  [`${WORKFLOWS}/plan-review-convergence.md`, 'display that report and exit this workflow; no review or replan'],
  [`${WORKFLOWS}/plan-review-convergence.md`, 'display that report and exit this workflow; never go back to step 5a'],
  [`${WORKFLOWS}/plan-review-convergence.md`, 'or a stopped execute-phase run at step 4 or 5d ends earlier'],
  [`${WORKFLOWS}/plan-review-convergence.md`, 'A plan-phase chain that reports a stopped execute-phase run (step 4 or 5d) ends this run'],
  [`${WORKFLOWS}/autonomous/steps/gap-closure.md`, 'If its report is headed `Execution Stopped`'],
  [`${WORKFLOWS}/discuss-phase/modes/chain.md`, STOPPED_BRANCH],
  [`${WORKFLOWS}/plan-phase/steps/auto-advance-check.md`, STOPPED_BRANCH],
  [`${WORKFLOWS}/manager.md`, 'when an execute-phase result is headed `Execution Stopped`'],
  [`${WORKFLOWS}/next.md`, 'An execute-phase run in the chain stopped before verification'],
  [`${WORKFLOWS}/discuss-phase-assumptions/steps/auto-advance-dispatch.md`, 'GAPS FOUND / EXECUTION STOPPED'],
];

module.exports = {
  id: 'inline-run-end',
  issue: '#7387',
  check(ctx) {
    ctx.doc(HOST)
      .step('check_interactive_mode')
      .has(`After the last plan, or on a stop, ${POINTER}`, 'the inline path must hand the end of the loop and a stop to the step file')
      .lacks(OLD_SPINE, 'the inline path must not go on to verification on its own');

    ctx.doc(HOST).has(COPILOT, 'the Copilot paragraph must end its inline path at the step file');
    for (const [rel, sentence] of CALLERS) {
      ctx.doc(rel).has(sentence, 'a workflow that starts execute-phase must stop on a run that verified nothing');
    }

    ctx.doc(HOST).has(SPINE_ABORT, 'a cross-AI abort must hand an inline run to the step file');
    ctx.doc(ELABORATION).slice('## § 2').has(ELABORATION_ABORT, 'a cross-AI abort must hand an inline run to the step file');

    const section = ctx.doc(ELABORATION).slice('## § 1', '## § 2');
    section
      .has(`3. After the last plan, ${POINTER}`, 'step 3 must hand the end of the loop to the step file')
      .has(`in the middle of a plan:** ${POINTER}`, 'the Stop option must hand a stop to the step file')
      .lacks(OLD_ELABORATION, 'step 3 must not go on to verification on its own');

    ctx.doc(STEP)
      .satisfies((text) => {
        const read = text.indexOf('gsd_run query phase-plan-index');
        const decide = text.indexOf('## Decide');
        return read !== -1 && read < decide;
      }, 'the step must read the plan index again before it decides')
      .has('blocked by halted `{blocked_by}`', 'a blocked plan must be named with its reason')
      .has('waiting on incomplete predecessors `{unresolved_dependencies}`', 'a not-ready plan must be named with its reason')
      .has('skipped by the user', 'a skipped plan must be named with its reason')
      .has('stopped by the user before or during it', 'a plan left by a stop must be named with its reason')
      .has('Do NOT run `verify_phase_goal`', 'a stopped run must not verify the phase')
      .has('do NOT mark the phase complete in ROADMAP or STATE', 'a stopped run must leave the phase open')
      .has('## Phase {X}: {Name} Execution Stopped', 'the report must carry the Execution Stopped heading')
      .has('/gsd:execute-phase {phase} {interactive_flag} {gaps_flag} {wave_flag} {cross_ai_flag} ${GSD_WS}', 'the report must end with the command to continue')
      .has('`--cross-ai` or `--no-cross-ai`', 'the command to continue must keep the cross-AI flag of the run')
      .has('with `--gaps-only`, only one with `gap_closure: true`', 'a gap run must count gap plans only')
      .has('with `--wave N`, only one whose `wave` is N', 'a wave run must count the plans of its wave only')
      .has('first name their ids in one line', 'a run that goes on past incomplete plans must name them')
      .has('is left too, though it has a SUMMARY', 'a failed plan must count as left')
      .has('the `## Wave {WAVE_FILTER} Complete` report of `handle_partial_wave_execution`', 'a finished wave with other plans open must stop with the wave report')
      .has("do not run that file's index read", 'a wave run must be decided from the workstream-scoped list above')
      .has('leave the phase open', 'the wave stop must not verify or complete the phase')
      .has('Both commands of that report get the flags this run had (`--interactive`, `--gaps-only`, `--cross-ai`/`--no-cross-ai`)', 'the next run must stay inline, gap-only and cross-AI as this one was')
      .has('also when `execute-phase.md` says to read it after `aggregate_results`', 'a run that goes on must not read partial-wave.md')
      .has('A block that fails ends the run', 'a failed read must end the run')
      .has('with the error as the reason', 'a failed read must be reported under the Execution Stopped heading')
      .has('go on to `aggregate_results`', 'a run with nothing left must go on to aggregate_results and verification');
  },
};
