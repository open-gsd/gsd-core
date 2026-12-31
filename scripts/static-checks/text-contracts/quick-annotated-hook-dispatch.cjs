'use strict';

// #6533 (ADR-6178 D1, D2, D3): the /gsd-quick call sites for annotated hooks (`executionContexts` listing "quick").
// tests/quick-execution-contexts.test.cjs runs the call lines; this contract holds what only the text decides.
//  - Every legacy call names its context: `--context quick-legacy` in /gsd-quick, `--context quick-batch-legacy` in
//    /gsd-quick-batch (D1).
//  - A fence is its own shell, so each one with an annotated render or the `quick-tasks-task-json` call first reads
//    `QUICK_HOOKS` (the run value `annotated_hooks`, which is false on a resumed task) and `QUICK_MODES` (the run value
//    `quick_modes`) with `run get`. The call is skipped unless `QUICK_HOOKS` is true, passes the quick id and the mode
//    set (never `--phase`), and stops the task when it fails (D2, D3).
//  - `quick-tasks-task-json` runs once, after Step 4 and before the first stage, with the description on stdin (D3).
//  - The annotated `plan:pre` call sits in Step 5 before the legacy one: steps and gates before the planner,
//    contributions into the planner prompts behind a `<quick_context>` block, the revision planner included.
//  - The annotated `execute:post` call sits between Step 6's summary check and Step 6.25, under no flag, and dispatches
//    nothing after a failed executor or merge-back. A stop reports, then ends the run (D2, D3).
//  - Step 8 commits `<quick_id>-TASK.json` and `DESCRIPTION.md` with the other task artifacts (D3).
//  - The `gaps_found` re-run is Step 6 again, and the reference states the quick contract (D2, D3).

const CALL_RE = /loop render-hooks\s+([a-z:]+)[^\n]*/g;
const ANNOTATED_RE = /--context[ =]quick(?=\s|$)/;
const TASK_JSON_RE = /gsd_run quick-tasks-task-json\b[^\n]*/g;

const COMMAND = 'commands/gsd/quick.md';
const QUICK = 'gsd-core/workflows/quick.md';
const VERIFICATION = 'gsd-core/workflows/quick/steps/quick-verification.md';
const CHECKER = 'gsd-core/workflows/quick/steps/plan-checker-loop.md';
const REFERENCE = 'gsd-core/references/loop-hook-dispatch.md';
const STEP_4 = '**Step 4: Create quick task directory**';
const DISCUSSION = '<!-- gsd:section id="discussion-phase"';
const STEP_5 = '**Step 5: Spawn planner (quick mode)**';
const STEP_6 = '**Step 6: Spawn executor**';
const STEP_625 = '**Step 6.25: Code review (auto)**';
const STOP = '**Gate stop (ADR-6178 D2):**';
const STEP_8 = '**Step 8: Final commit and completion**';

const HOOKS_LINE = 'QUICK_HOOKS=$(gsd_run run get annotated_hooks --run {run} --raw) || exit';
const MODES_LINE = 'QUICK_MODES=$(gsd_run run get quick_modes --run {run} --raw) || exit';
const DESCRIPTION_LINE = 'DESCRIPTION=$(gsd_run run get {task_key} --run {run} --raw) || exit';
const QUICK_ARGS = '--quick "{quick_id}" --quick-modes "$QUICK_MODES"';

const squash = (s) => s.replace(/\s+/g, ' ');
const lineAt = (text, index) => text.slice(text.lastIndexOf('\n', index) + 1, (text.indexOf('\n', index) + 1 || text.length + 1) - 1);

function calls(text) {
  return [...text.matchAll(CALL_RE)].map((m) => ({ point: m[1], index: m.index, annotated: ANNOTATED_RE.test(m[0]), line: lineAt(text, m.index) }));
}

/**
 * The guard of an annotated call. A render line carries it itself: `VAR=""; [ "$QUICK_HOOKS" != true ] || VAR=$(…)`.
 * The task-file call stands in an `if [ "$QUICK_HOOKS" = true ] && …` block of its fence. Each one then stops the task
 * with `|| { …; exit 1; }`.
 */
function guardProblem(line, before) {
  const m = /^\s*([A-Z_]+)=""; \[ "\$QUICK_HOOKS" != true \] \|\| ([A-Z_]+)=\$\(/.exec(line);
  const ifLine = before.split('\n').filter((l) => /^\s*(?:if|fi)\b/.test(l)).pop() || '';
  const guarded = (m !== null && m[1] === m[2]) || ifLine.startsWith('if [ "$QUICK_HOOKS" = true ] && ');
  if (!guarded) return 'not skipped when $QUICK_HOOKS is not true';
  if (!/\) \|\| \{ .*exit 1; \}(?:\s*#.*)?$/.test(line)) return 'a failed call does not stop the task';
  if (/--phase\b/.test(line)) return 'passes --phase';
  return null;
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
      for (const index of at) {
        const before = text.slice(text.lastIndexOf('```bash', index), index).split('\n');
        const name = lineAt(text, index).trim().slice(0, 80);
        if (!before.includes(HOOKS_LINE)) return `no QUICK_HOOKS from the run: ${name}`;
        if (!before.includes(MODES_LINE)) return `no QUICK_MODES from the run: ${name}`;
      }
      return true;
    }, 'each fence with an annotated call must read QUICK_HOOKS and QUICK_MODES from the run record before the call');

    ctx.docs(quickFiles).satisfies((text) => {
      const at = [
        ...calls(text).filter((c) => c.annotated).map((c) => c.index),
        ...[...text.matchAll(TASK_JSON_RE)].map((m) => m.index),
      ];
      if (at.length === 0) return 'no annotated call';
      for (const index of at) {
        const line = lineAt(text, index);
        const problem = guardProblem(line, text.slice(text.lastIndexOf('```bash', index), index));
        if (problem) return `${problem}: ${line.trim().slice(0, 80)}`;
        if (/render-hooks/.test(line) && !line.includes(QUICK_ARGS)) return `no quick id and modes: ${line.trim().slice(0, 80)}`;
      }
      return true;
    }, 'every annotated render call and the quick-tasks-task-json call must be skipped unless $QUICK_HOOKS is true, pass the quick id and modes, and stop the task when it fails');

    ctx.docs(quickFiles).satisfies((text) => {
      const found = [...text.matchAll(TASK_JSON_RE)];
      return found.length === 1 || `${found.length} calls`;
    }, 'the quick host must call quick-tasks-task-json exactly once');

    ctx.doc(QUICK).satisfies((text) => {
      const m = new RegExp(TASK_JSON_RE.source).exec(text);
      if (!m) return 'no call in quick.md';
      const step4 = text.indexOf(STEP_4);
      const discussion = text.indexOf(DISCUSSION);
      if (!(step4 !== -1 && step4 < m.index && discussion !== -1 && m.index < discussion)) return 'not between Step 4 and the discussion stage';
      const line = lineAt(text, m.index);
      if (!line.includes(`printf '%s' "$DESCRIPTION" | gsd_run quick-tasks-task-json`)) return 'the description is not on stdin';
      const above = text.slice(text.lastIndexOf('```bash', m.index), m.index).split('\n');
      if (!above.some((l) => l.trim() === DESCRIPTION_LINE)) return 'the fence does not read the description of the run';
      if (!line.includes('--quick-id "{quick_id}" --quick-modes "$QUICK_MODES"')) return 'no quick id and modes';
      return !/quick-tasks-task-json[^|]*DESCRIPTION/.test(line) || 'the description is on argv';
    }, 'quick-tasks-task-json must run after Step 4 and before the first stage, with the description on stdin');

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
        // A shell comment passes nothing: Step 6's names the isolation record's `--phase` key (#6596).
        if (/--phase "/.test(dispatchText(text, call).replace(/^\s*#.*$/gm, ''))) return `${call.point}: passes --phase`;
        if (!block.includes('a skill, agent or agent-verdict gate the envelope\'s `quickContext`')) return `${call.point}: the quick context for the wrong hooks`;
        if (!block.includes(STOP)) return `${call.point}: no gate stop`;
      }
      return true;
    }, 'annotated command steps and query gates must get the quick arguments in place of --phase, skills, agents and agent-verdict gates the quick context, and a gate stop its stop report');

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
      const step4 = text.slice(text.indexOf(STEP_4), text.indexOf(DISCUSSION));
      const line = step4.split('\n').find((l) => l.startsWith('if [ "$QUICK_HOOKS" != true ] && [ -f "$TASK_DIR/{quick_id}-TASK.json" ]; then echo '));
      return (line !== undefined && line.includes(NOT_AGAIN) && step4.includes('show it to the user')) || 'Step 4 prints no note';
    }, NOTE_RULE);

    ctx.doc(QUICK).satisfies((text) => {
      const at = text.indexOf(STEP_8);
      const fence = text.indexOf('```bash', at);
      if (at === -1 || fence === -1) return 'no Step 8 file list';
      const list = text.slice(at, fence).split('\n').find((l) => l.includes('${quick_id}-TASK.json'));
      return (list !== undefined && list.includes('${quick_id}-DESCRIPTION.md')) || 'TASK.json and DESCRIPTION.md are not in the file list';
    }, 'Step 8 must commit <quick_id>-TASK.json and DESCRIPTION.md with the other task artifacts');

    ctx.doc(VERIFICATION).satisfies((text) => {
      const s = squash(text);
      return (s.includes('run Step 6 again under the same isolation') && s.includes('the annotated `execute:post` dispatch')) || 'no re-run definition';
    }, 'the gaps_found re-run must be Step 6 again under the same isolation, with the annotated execute:post dispatch');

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
