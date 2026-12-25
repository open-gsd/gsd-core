'use strict';

// An inline execute-phase run (`--interactive`, or Copilot's sequential path) that leaves plans of the phase
// incomplete names them, skips verification and leaves the phase open (#7387). One step file owns the rule;
// check_interactive_mode in the spine and § 1 of the elaboration point to it, for the end of the loop and for a stop.

const HOST = 'gsd-core/workflows/execute-phase.md';
const ELABORATION = 'gsd-core/workflows/execute-phase/detail/elaboration.md';
const STEP = 'gsd-core/workflows/execute-phase/steps/inline-run-end.md';
const POINTER = 'read `execute-phase/steps/inline-run-end.md`';
const OLD_SPINE = 'After all plans, proceed to verification as normal';
const OLD_ELABORATION = 'After all plans: proceed to verification';
const COPILOT = 'inline path per plan, then `execute-phase/steps/inline-run-end.md`';

// The workflows that start execute-phase: each must stop on a run that verified nothing, or it would act on an
// earlier run's verification report.
const WORKFLOWS = 'gsd-core/workflows';
const STOPPED_BRANCH = '**EXECUTION STOPPED** (the report is headed `Execution Stopped`';
const CALLERS = [
  [`${WORKFLOWS}/autonomous.md`, 'stopped before verification (`Execution Stopped`, stuck or waiting): go to handle_blocker'],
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
      .has('/gsd:execute-phase {phase} {interactive_flag} {gaps_flag} ${GSD_WS}', 'the report must end with the command to continue')
      .has('go on to `aggregate_results`', 'a run with nothing left must go on to aggregate_results and verification');
  },
};
