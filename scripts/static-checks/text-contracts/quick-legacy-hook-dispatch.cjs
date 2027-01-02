'use strict';

// #6533 (ADR-6178): the text half of the compatibility test (tests/quick-hooks-compat.test.cjs measures what each
// render returns). A hook with no `executionContexts` keeps its v1.21.0 quick dispatch, and that dispatch is the
// workflow text around the legacy render calls: a legacy call is a `loop render-hooks` call that does not render the
// annotated quick context (`--context quick`, a whole token).
//  - /gsd-quick has exactly two legacy calls. `plan:pre` in Step 5, outside every `gsd:section` (so on every flag
//    set), whose snapshot feeds only `kind == "contribution"`, `into == "planner"` entries into the planner prompts
//    (the revision planner reuses it). `execute:post` in Step 6.25, which is skipped unless `$FULL_MODE`, where only
//    `kind == "step"` entries are dispatched.
//  - /gsd-quick-batch has exactly one, `plan:pre` in planner-wave.md, feeding contributions into planner.
//  - No legacy call is skipped on a resumed run.

const CALL_RE = /loop render-hooks\s+([a-z:]+)[^\n]*/g;
const ANNOTATED_RE = /--context[ =]quick(?=\s|$)/;

/** The legacy render calls in `text`, as { point, index, line }. */
function legacyCalls(text) {
  const out = [];
  for (const m of text.matchAll(CALL_RE)) {
    if (!ANNOTATED_RE.test(m[0])) out.push({ point: m[1], index: m.index, line: m[0] });
  }
  return out;
}

const pointsOf = (calls) => calls.map((c) => c.point).sort().join(', ');

/** Whether `index` lies inside a `<!-- gsd:section … -->` … `<!-- /gsd:section -->` block. */
function insideSection(text, index) {
  const open = text.lastIndexOf('<!-- gsd:section', index);
  if (open === -1) return false;
  const close = text.indexOf('<!-- /gsd:section -->', open);
  return close === -1 || close > index;
}

const squash = (s) => s.replace(/\s+/g, ' ');

const QUICK = 'gsd-core/workflows/quick.md';
const PLANNER_WAVE = 'gsd-core/workflows/quick-batch/steps/planner-wave.md';
const STEP_5 = '**Step 5: Spawn planner (quick mode)**';
const STEP_6 = '**Step 6: Spawn executor**';
const STEP_625 = '**Step 6.25: Code review (auto)**';
const FULL_SKIP = 'Skip this step entirely if `FULL_MODE` is false.';

module.exports = {
  id: 'quick-legacy-hook-dispatch',
  issue: '#6533',
  check(ctx) {
    const quickFiles = [QUICK, ...ctx.list('gsd-core/workflows/quick', '.md', 'the quick host has step files')];
    const batchFiles = ['gsd-core/workflows/quick-batch.md', ...ctx.list('gsd-core/workflows/quick-batch', '.md', 'the quick-batch host has step files')];

    ctx.docs(quickFiles).satisfies((text) => {
      const points = pointsOf(legacyCalls(text));
      return points === 'execute:post, plan:pre' || `legacy calls at: ${points || 'none'}`;
    }, '/gsd-quick must keep exactly one legacy render call at plan:pre and one at execute:post');

    ctx.doc(QUICK).satisfies((text) => {
      const call = legacyCalls(text).find((c) => c.point === 'plan:pre');
      if (!call) return 'no legacy plan:pre call';
      const step5 = text.indexOf(STEP_5);
      const step6 = text.indexOf(STEP_6);
      if (!(step5 !== -1 && step5 < call.index && (step6 === -1 || call.index < step6))) return 'the call is not in Step 5';
      return !insideSection(text, call.index) || 'the call sits inside a gsd:section block';
    }, 'the legacy plan:pre call must run in Step 5 on every flag set, outside every gsd:section');

    ctx.doc(QUICK).satisfies((text) => {
      const call = legacyCalls(text).find((c) => c.point === 'plan:pre');
      if (!call) return 'no legacy plan:pre call';
      const spawn = text.indexOf('subagent_type="gsd-planner"', call.index);
      if (spawn === -1) return 'no planner spawn after the call';
      const span = text.slice(call.index, spawn);
      const lineText = text.slice(text.lastIndexOf('\n', call.index) + 1, call.index + call.line.length);
      // #7888: the call prints its answer, and the text after its fence names that answer.
      if (!/^\s*gsd_run loop render-hooks plan:pre/.test(lineText) || !span.includes('The answer is `PLAN_PRE_HOOKS_JSON`.')) return 'the call does not set PLAN_PRE_HOOKS_JSON';
      if (!/inject only active entries with `kind == "contribution"` and `into == "planner"`/.test(squash(span))) return 'no contribution-into-planner injection';
      return !/kind == "(?:step|gate)"/.test(span) || 'the plan:pre snapshot dispatches a step or gate';
    }, 'the legacy plan:pre snapshot must feed only contributions into planner, never steps or gates');

    ctx.doc('gsd-core/workflows/quick/steps/plan-checker-loop.md')
      .has('Reuse the `PLAN_PRE_HOOKS_JSON` snapshot captured by Quick Step 5; do not render hooks again.', 'the revision planner must reuse the Step 5 snapshot');

    ctx.doc(QUICK).satisfies((text) => {
      const call = legacyCalls(text).find((c) => c.point === 'execute:post');
      if (!call) return 'no legacy execute:post call';
      const step = text.indexOf(STEP_625);
      const skip = text.indexOf(FULL_SKIP, step);
      if (step === -1 || skip === -1 || !(step < skip && skip < call.index)) return 'the call is not in Step 6.25 after its --full skip';
      const end = text.indexOf('<!-- gsd:section id="quick-verification"', call.index);
      const span = text.slice(call.index, end === -1 ? text.length : end);
      if (!span.includes('dispatch every `kind == "step"` hook from `EXECUTE_POST_HOOKS_JSON`')) return 'no generic step dispatch';
      return !/kind == "gate"/.test(span) || 'Step 6.25 dispatches a gate';
    }, 'the legacy execute:post call must sit in Step 6.25 (only under --full) and dispatch steps only');

    ctx.docs(batchFiles).satisfies((text) => {
      const points = pointsOf(legacyCalls(text));
      return points === 'plan:pre' || `legacy calls at: ${points || 'none'}`;
    }, '/gsd-quick-batch must keep exactly one legacy render call, at plan:pre');

    ctx.doc(PLANNER_WAVE).satisfies((text) => {
      const call = legacyCalls(text).find((c) => c.point === 'plan:pre');
      if (!call) return 'no legacy plan:pre call';
      const next = text.indexOf('4. **Concurrency.**', call.index);
      const span = squash(text.slice(call.index, next === -1 ? text.length : next));
      return /inject only active entries with `kind == "contribution"` and `into == "planner"` into each planner prompt/.test(span) || 'no contribution-into-planner injection';
    }, 'the quick-batch plan:pre snapshot must feed contributions into each planner prompt');

    ctx.docs([...quickFiles, ...batchFiles]).satisfies((text) => {
      const guarded = legacyCalls(text).filter((c) => /RESUME|resume_stage|QUICK_HOOKS/.test(text.slice(text.lastIndexOf('\n', c.index) + 1, c.index)));
      return guarded.length === 0 || `resume-guarded: ${pointsOf(guarded)}`;
    }, 'no legacy render call may be skipped on a resumed run');
  },
};
