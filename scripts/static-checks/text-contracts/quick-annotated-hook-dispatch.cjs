'use strict';

// #6533 (ADR-6178 D1, D2, D3): the /gsd-quick call sites for annotated hooks (`executionContexts` listing "quick").
// tests/quick-execution-contexts.test.cjs runs the call lines; this contract holds what only the text decides.
//  - Every legacy call names its context: `--context quick-legacy` in /gsd-quick, `--context quick-batch-legacy` in
//    /gsd-quick-batch (D1).
//  - A fence with an annotated render or the `quick-tasks-task-json` call holds that one command and no test
//    (ADR-7874 D8): the verb takes the task from `--run` and decides itself whether the run skips annotated hooks. The
//    call names no task, never `--phase`, and stops the task when it fails (D2, D3).
//  - `quick-tasks-task-json` runs once, after Step 4 and before the first stage (D3). Step 4 shows the `note` of its
//    answer, which a run that skips annotated hooks gives for a task that scheduled them.
//  - The annotated `plan:pre` call sits in Step 5 before the legacy one: steps and gates before the planner,
//    contributions into the planner prompts behind a `<quick_context>` block, the revision planner included.
//  - The annotated `execute:post` call sits between Step 6's summary check and Step 6.25, under no flag, and dispatches
//    nothing after a failed executor or merge-back. A stop reports, then ends the run (D2, D3).
//  - Step 8 commits `<quick_id>-TASK.json` and `DESCRIPTION.md` with the other task artifacts (D3).
//  - The `gaps_found` re-run runs the gate and Step 6 again, and the reference states the quick contract (D2, D3).

const CALL_RE = /loop render-hooks\s+([a-z:]+)[^\n]*/g;
const ANNOTATED_RE = /--context[ =]quick(?=\s|$)/;
const TASK_JSON_RE = /gsd_run quick-tasks-task-json\b[^\n]*/g;

const COMMAND = 'commands/gsd/quick.md';
const QUICK = 'gsd-core/workflows/quick.md';
const VERIFICATION = 'gsd-core/workflows/quick/steps/quick-verification.md';
const CHECKER = 'gsd-core/workflows/quick/steps/plan-checker-loop.md';
const REFERENCE = 'gsd-core/references/loop-hook-dispatch.md';
const ROUTES = 'Then route on `resume_stage`:';
const STEP_4 = '**Step 4: Create quick task directory**';
const DISCUSSION = '<!-- gsd:section id="discussion-phase"';
const STEP_5 = '**Step 5: Spawn planner (quick mode)**';
const STEP_6 = '**Step 6: Spawn executor**';
const STEP_625 = '**Step 6.25: Code review (auto)**';
const STOP = '**Gate stop (ADR-6178 D2):**';
const STEP_8 = '**Step 8: Final commit and completion**';

const squash = (s) => s.replace(/\s+/g, ' ');
const lineAt = (text, index) => text.slice(text.lastIndexOf('\n', index) + 1, (text.indexOf('\n', index) + 1 || text.length + 1) - 1);

function calls(text) {
  return [...text.matchAll(CALL_RE)].map((m) => ({ point: m[1], index: m.index, annotated: ANNOTATED_RE.test(m[0]), line: lineAt(text, m.index) }));
}

/** The non-blank lines of the shell fence around `index`. */
function fenceBody(text, index) {
  const close = text.indexOf('\n```', index);
  return text.slice(text.lastIndexOf('```bash', index), close === -1 ? text.length : close)
    .split('\n').slice(1).filter((l) => l.trim() !== '');
}

/** An annotated call is the one command of its fence, takes the task from the run and stops the task when it fails. */
function callProblem(line, body) {
  if (!/^gsd_run /.test(line)) return 'the verb is not the command of its own line';
  if (body.length !== 1) return 'the fence holds more than its one call';
  if (!/ \|\| \{ .*exit 1; \}(?:\s*#.*)?$/.test(line)) return 'a failed call does not stop the task';
  if (/--phase\b/.test(line)) return 'passes --phase';
  if (/--quick(?:-id|-modes)?[ =]/.test(line)) return 'names the task beside --run';
  return line.includes('--run {run}') ? null : 'no --run';
}

/** The text from an annotated call to the next render call (its dispatch text). */
function dispatchText(text, call) {
  const next = calls(text).find((c) => c.index > call.index);
  return text.slice(call.index, next ? next.index : text.length);
}

module.exports = {
  id: 'quick-annotated-hook-dispatch',
  issue: '#6533',
  check(ctx) {
    const quickFiles = [QUICK, ...ctx.list('gsd-core/workflows/quick', '.md', 'the quick host has step files')];
    const batchFiles = ['gsd-core/workflows/quick-batch.md', ...ctx.list('gsd-core/workflows/quick-batch', '.md', 'the quick-batch host has step files')];

    ctx.docs(quickFiles).satisfies((text) => {
      const bad = calls(text).filter((c) => !c.annotated && !/--context quick-legacy(?=\s)/.test(c.line));
      return bad.length === 0 || `unnamed: ${bad.map((c) => c.point).join(', ')}`;
    }, 'every legacy /gsd-quick render call must name --context quick-legacy');

    ctx.docs(batchFiles).satisfies((text) => {
      const all = calls(text);
      const bad = all.filter((c) => c.annotated || !/--context quick-batch-legacy(?=\s)/.test(c.line));
      return (all.length > 0 && bad.length === 0) || `unnamed: ${bad.map((c) => c.point).join(', ') || 'no call'}`;
    }, 'the /gsd-quick-batch legacy render call must name --context quick-batch-legacy');

    ctx.docs(quickFiles).satisfies((text) => {
      const at = [
        ...calls(text).filter((c) => c.annotated).map((c) => c.index),
        ...[...text.matchAll(TASK_JSON_RE)].map((m) => m.index),
      ];
      if (at.length === 0) return 'no annotated call';
      for (const index of at) {
        const line = lineAt(text, index);
        const problem = callProblem(line, fenceBody(text, index));
        if (problem) return `${problem}: ${line.trim().slice(0, 80)}`;
      }
      return true;
    }, 'every annotated render call and the quick-tasks-task-json call must be the one command of its fence, take the task from --run and stop the task when it fails');

    ctx.docs(quickFiles).satisfies((text) => {
      const found = [...text.matchAll(TASK_JSON_RE)];
      return found.length === 1 || `${found.length} calls`;
    }, 'the quick host must call quick-tasks-task-json exactly once');

    ctx.doc(QUICK).satisfies((text) => {
      const m = new RegExp(TASK_JSON_RE.source).exec(text);
      if (!m) return 'no call in quick.md';
      const step4 = text.indexOf(STEP_4);
      const discussion = text.indexOf(DISCUSSION);
      return (step4 !== -1 && step4 < m.index && discussion !== -1 && m.index < discussion) || 'not between Step 4 and the discussion stage';
    }, 'quick-tasks-task-json must run after Step 4 and before the first stage');

    ctx.doc(QUICK).satisfies((text) => {
      const all = calls(text);
      const annotated = all.filter((c) => c.annotated && c.point === 'plan:pre');
      if (annotated.length !== 1) return `${annotated.length} annotated plan:pre calls`;
      const legacy = all.find((c) => !c.annotated && c.point === 'plan:pre');
      const step5 = text.indexOf(STEP_5);
      if (!(step5 !== -1 && step5 < annotated[0].index && legacy && annotated[0].index < legacy.index)) return 'not in Step 5 before the legacy call';
      const block = squash(dispatchText(text, annotated[0]));
      if (!/before the planner spawns/.test(block) || !/`kind == "step"`/.test(block) || !/`kind == "gate"`/.test(block)) return 'steps and gates are not dispatched before the planner';
      if (!/`kind == "contribution"` and `into == "planner"`/.test(block) || !block.includes('<quick_context>')) return 'contributions do not reach the planner behind a <quick_context> block';
      const spawn = text.indexOf('subagent_type="gsd-planner"', legacy.index);
      const prompt = text.slice(legacy.index, spawn === -1 ? text.length : spawn);
      return (prompt.includes('<quick_context>') && /active entry in `QUICK_PLAN_PRE_JSON` where `kind == "contribution"` and `into == "planner"`/.test(squash(prompt))) || 'the planner prompt does not inject them';
    }, 'the annotated plan:pre call must sit in Step 5 before the legacy one: steps and gates before the planner, contributions into it');

    ctx.doc(CHECKER).satisfies((text) => (/active entry in `QUICK_PLAN_PRE_JSON` where `kind == "contribution"` and `into == "planner"`/.test(squash(text)) && text.includes('<quick_context>')) || 'no annotated contributions',
      'the revision planner prompt must carry the annotated planner contributions');

    ctx.doc(QUICK).satisfies((text) => {
      const annotated = calls(text).filter((c) => c.annotated && c.point === 'execute:post');
      if (annotated.length !== 1) return `${annotated.length} annotated execute:post calls`;
      const at = annotated[0].index;
      const step6 = text.indexOf(STEP_6);
      const step625 = text.indexOf(STEP_625);
      const merge = text.indexOf('worktree.cleanup-wave', step6);
      const summary = text.indexOf('Executor failed to create', step6);
      if (!(step6 !== -1 && merge !== -1 && summary !== -1 && merge < at && summary < at && at < step625)) return 'not after the merge-back and summary check, before Step 6.25';
      if (/FULL_MODE/.test(text.slice(summary, at))) return 'gated on $FULL_MODE';
      const intro = squash(text.slice(summary, at));
      if (!/whatever the flags\. Success means that the executor returned success, the summary exists and, when the run was isolated, item 1's merge-back succeeded/.test(intro) || !/When the executor or the merge-back failed, dispatch nothing/.test(intro)) return 'no success condition';
      const block = squash(dispatchText(text, annotated[0]));
      return (/`kind == "step"`/.test(block) && /`kind == "gate"`/.test(block)) || 'steps and gates are not dispatched';
    }, 'the annotated execute:post call must run after every successful Step 6 run, whatever the flags, before Step 6.25');

    ctx.docs(quickFiles).satisfies((text) => {
      for (const call of calls(text).filter((c) => c.annotated)) {
        const block = squash(dispatchText(text, call));
        if (!block.includes('`--quick "${quick_id}" --quick-modes "${QUICK_MODES}"`') || !block.includes('in place of `--phase`')) return `${call.point}: no quick arguments`;
        // A shell comment passes nothing, and `check dispatch-gate` takes the isolation record's `--phase` key (#6596).
        if (/--phase "/.test(dispatchText(text, call).replace(/^\s*(?:#|gsd_run check dispatch-gate ).*$/gm, ''))) return `${call.point}: passes --phase`;
        if (!block.includes('a skill, agent or agent-verdict gate the envelope\'s `quickContext`')) return `${call.point}: the quick context for the wrong hooks`;
        if (!block.includes(STOP)) return `${call.point}: no gate stop`;
      }
      return true;
    }, 'annotated command steps and query gates must get the quick arguments in place of --phase, skills, agents and agent-verdict gates the quick context, and a gate stop its stop report');

    // A run that skips annotated hooks also skips blocking gates, so each annotated render tells the user.
    ctx.doc(QUICK).satisfies((text) => {
      const silent = calls(text).filter((c) => c.annotated && !squash(dispatchText(text, c)).includes('If the answer holds `skipped`, tell the user'));
      return silent.length === 0 || `silent: ${silent.map((c) => c.point).join(', ')}`;
    }, 'each annotated render must tell the user when its answer holds `skipped`');

    ctx.doc(QUICK).satisfies((text) => {
      const at = text.indexOf(`${STOP} A failing`);
      if (at === -1) return 'no stop report';
      const paragraph = squash(text.slice(at, text.indexOf('\n\n', at) === -1 ? text.length : text.indexOf('\n\n', at)));
      for (const part of ['a failed annotated render', 'names the gate', 'its message', 'the render error', '`${QUICK_DIR}`', 'the commits left behind', 'not recorded', 'does not offer `/gsd:quick resume', 'Then end the run with the last call of Step 8', 'Skip every later step', 'after a stop at `plan:pre`, the rest of Step 5 and Step 6 too']) {
        if (!paragraph.includes(part)) return `missing: ${part}`;
      }
      return true;
    }, 'a gate stop or a failed annotated render must report the gate or the render error, the task directory and commits, say the task was not recorded, offer no resume, end the run and skip every later step');

    // D2: resume dispatches no annotated hook, so `status` and Step 4 of a resumed run say so when `<quick_id>-TASK.json` exists.
    const NOT_AGAIN = 'does not evaluate its annotated hooks and gates again';
    const NOTE_RULE = 'the status display and a resumed run must say that a resumed run does not evaluate annotated hooks and gates again';
    ctx.doc(COMMAND).satisfies((text) => {
      const status = text.slice(text.indexOf('## STATUS subcommand'), text.indexOf('## RESUME subcommand'));
      const line = status.split('\n').find((l) => l.startsWith('{If `resume.has_task_file` is true: '));
      return (line !== undefined && line.includes(NOT_AGAIN)) || 'the status display has no note';
    }, NOTE_RULE);
    ctx.doc(QUICK).satisfies((text) => {
      const step4 = squash(text.slice(text.indexOf(STEP_4), text.indexOf(DISCUSSION)));
      return step4.includes('If the answer holds `note`, show it to the user') || 'Step 4 shows no note';
    }, NOTE_RULE);
    // A resume route that goes on skips the annotated hooks, so it runs Step 4. `unplanned` has no `resume` key when it
    // goes on.
    ctx.doc(QUICK).satisfies((text) => {
      const at = text.indexOf(ROUTES);
      const list = at === -1 ? '' : text.slice(at).split('\n\n')[1] || '';
      const goOn = list.split('\n').filter((l) => /^- `/.test(l) && !l.startsWith('- `unplanned`') && !/and stop\.$/.test(l));
      if (goOn.length === 0) return 'no resume route goes on';
      const bad = goOn.filter((l) => !/Steps 2\.5, 3 and 4\b/.test(l));
      return bad.length === 0 || `skips Step 4: ${bad.map((l) => l.split('`')[1]).join(', ')}`;
    }, 'every resume route that goes on must run Step 4, which shows the note');

    ctx.doc(QUICK).satisfies((text) => {
      const at = text.indexOf(STEP_8);
      const fence = text.indexOf('```bash', at);
      if (at === -1 || fence === -1) return 'no Step 8 file list';
      const list = text.slice(at, fence).split('\n').find((l) => l.includes('${quick_id}-TASK.json'));
      return (list !== undefined && list.includes('${quick_id}-DESCRIPTION.md')) || 'TASK.json and DESCRIPTION.md are not in the file list';
    }, 'Step 8 must commit <quick_id>-TASK.json and DESCRIPTION.md with the other task artifacts');

    ctx.doc(VERIFICATION).satisfies((text) => {
      const s = squash(text);
      return (/run Step 5\.55, Step 5\.6 .{0,80}and Step 6 again/.test(s) && s.includes('the annotated `execute:post` dispatch')) || 'no re-run definition';
    }, 'the gaps_found re-run must run the gate, the plan commit and Step 6 again, with the annotated execute:post dispatch');

    ctx.doc(REFERENCE).satisfies((text) => {
      const at = text.indexOf('## Quick tasks');
      if (at === -1) return 'no Quick tasks section';
      const s = squash(text.slice(at));
      for (const part of ['`no-matching-commits`', '`merge-only`', '`empty-after-exclusions`', 'nothing to evaluate', 'exit 69', '`--context quick-batch-legacy`', '<quick_context>', 'A `query` gate gets', 'A `predicate` gate gets neither', 'An `agentVerdict` gate gets']) {
        if (!s.includes(part)) return `missing: ${part}`;
      }
      return true;
    }, 'loop-hook-dispatch.md must state the quick contract: an empty resolved scope is nothing to evaluate, exit 69 is a hook error, and what each form of a gate\'s check gets');
  },
};
