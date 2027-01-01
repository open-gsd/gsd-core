'use strict';

// Plan execution loads only the STATE.md sections it uses (#6388): the read block lives once, in
// gsd-core/references/executor-state-sections.md, with its rules word for word; gsd-executor.md's load_project_state
// and execute-plan.md's init_context (after the GSD_WS parse) include it and carry no copy; both places a plan's
// `@`-references are read (gsd-executor.md's load_plan, execute-plan.md's execute step 1) point at the reference's
// @-reference rule; no executor spawn prompt (execute-phase, the isolation dispatch, quick, quick-batch) lists STATE.md
// as required reading or leaves a {state_rel} to substitute; and each of them, and execute-plan.md's Pattern A and
// segment spawns, hands the executor its workstream in one `<workstream>GSD_WS="{GSD_WS}"</workstream>` line, the only way a `--ws` workstream reaches a spawned executor, which
// the agent's load step runs before its init call and the read block (review of 2026-12-10). Was
// tests/executor-state-sections-contract.test.cjs; the block itself runs in real bash in
// tests/executor-state-sections.integration.test.cjs.

const REFERENCE = 'gsd-core/references/executor-state-sections.md';
const AGENT = 'agents/gsd-executor.md';
const EXECUTE_PLAN = 'gsd-core/workflows/execute-plan.md';
const EXECUTE_PHASE = 'gsd-core/workflows/execute-phase.md';
const ISOLATION_DISPATCH = 'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md';
const QUICK = 'gsd-core/workflows/quick.md';
const QUICK_BATCH_DISPATCH = 'gsd-core/workflows/quick-batch/steps/worktree-dispatch.md';

const INCLUDE = '@~/.claude/gsd-core/references/executor-state-sections.md';
const BLOCK_START = '# #6388: load only the STATE.md sections execution uses (Current Position, Decisions, Blockers), never the whole file.';
const BLOCK_END_PREFIX = '  "$STATE_STATUS" ';
const WS_PARSE = 'GSD_WS=$(echo -E " $GSD_ARGS "';
const AT_REFERENCE_RULE = 'STATE.md `@`-reference is covered by the #6388 section reads';
const WORKSTREAM_LINE = '<workstream>GSD_WS="{GSD_WS}"</workstream>';
// The declared sentence (scripts/lib/shipped-bindings.cjs); spelled out because a test copies this contract alone.
const WS_SENTENCE = 'Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run\'s '
  + 'arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, '
  + 'empty only when neither names one; otherwise stop.';
const WS_FLAG = '${GSD_WS:+--ws=${GSD_WS##* }}';

// The `state.get` names each section tries, in order: the headings `state add-decision` and `state add-blocker`
// accept (src/state.cts) that `state.get` can name.
const SECTION_NAMES = [
  ['STATE_POSITION', ['Current Position']],
  ['STATE_DECISIONS', ['Decisions', 'Decisions Made']],
  ['STATE_BLOCKERS', ['Blockers/Concerns', 'Blockers', 'Concerns']],
];

// The rules the reference states after the block, each as a whole line.
const RULES = [
  '- `STATE_STATUS=missing`: STATE.md is missing or empty. If `.planning/` exists, offer to reconstruct STATE.md or continue without it; if `.planning/` is missing, stop with an error: the project is not initialized.',
  '- `STATE_STATUS=unchecked`: the existence check failed, so use the sections that came back. If all three are `(empty)`, run `: "${GSD_WS?}"; gsd_run query state.load --raw ${GSD_WS:+--ws=${GSD_WS##* }}` without `2>/dev/null` and report its error.',
  '- Blockers `(empty)`: none are recorded.',
  '- Decisions `(empty)`: STATE.md may keep its decisions under another heading the state writers accept (such as `### Accumulated Decisions`), which `state.get` cannot name. Read STATE.md and use only its decisions section.',
  '- Read the whole STATE.md only when a task\'s `<read_first>` or action names it, or names a STATE.md section other than these three.',
  '- A plan\'s `@`-reference to its own scope\'s STATE.md (the init JSON\'s `state_path`, which the planner writes as `@{state_path}`) is covered by these reads: do not read the whole file for it. Read it only under the rule above. An `@`-reference to any other STATE.md, such as another workstream\'s, is read as usual.',
];

const hasLine = (line, what) => (text) => text.split('\n').includes(line) || `no line is exactly ${what}`;

// The one line that starts (or holds) `marker` carries the workstream line once.
const routeCarriesWorkstream = (marker, holds = false) => (text) => {
  const lines = text.split('\n').filter((line) => (holds ? line.includes(marker) : line.startsWith(marker)));
  if (lines.length !== 1) return `${lines.length} lines ${holds ? 'hold' : 'start with'} ${marker}, expected one`;
  return lines[0].split(WORKSTREAM_LINE).length === 2 || 'its spawn prompt does not carry the workstream line once';
};

// The executor's workstream line, exactly once, whatever the template's indentation.
const oneWorkstreamLine = (text) => {
  const count = text.split('\n').filter((line) => line.trim() === WORKSTREAM_LINE).length;
  return count === 1 || `the workstream line appears ${count} times, expected once`;
};

// The read block: from its opening comment through the line that ends its printf, or the reason there is not exactly one.
function readBlock(text) {
  const lines = text.split('\n');
  const starts = lines.flatMap((line, index) => (line === BLOCK_START ? [index] : []));
  if (starts.length !== 1) return { error: `the opening comment appears ${starts.length} times, expected once` };
  const end = lines.findIndex((line, index) => index > starts[0] && line.startsWith(BLOCK_END_PREFIX));
  if (end === -1) return { error: 'the block has no closing printf line' };
  return { block: lines.slice(starts[0], end + 1).join('\n') };
}
const onBlock = (check) => (text) => {
  const read = readBlock(text);
  return read.error ? true : check(read.block); // the missing block is reported once, by the existence check
};

// The lines of the one <required_reading> block that lists `entry`, or the reason there is not exactly one.
function requiredReadingWith(text, entry) {
  const lines = text.split('\n');
  const blocks = [];
  for (let start = 0; start < lines.length; start += 1) {
    if (lines[start].trim() !== '<required_reading>') continue;
    const end = lines.findIndex((line, index) => index > start && line.trim() === '</required_reading>');
    if (end === -1) return { error: `the <required_reading> block at line ${start + 1} does not close` };
    blocks.push(lines.slice(start + 1, end).map((line) => line.trim()));
  }
  const matching = blocks.filter((block) => block.some((line) => line.includes(entry)));
  if (matching.length !== 1) return { error: `${matching.length} <required_reading> blocks list ${entry}, expected one` };
  return { block: matching[0] };
}

// Required-reading lines that hand over STATE.md, under any of its spellings.
const stateEntries = (block) => block.filter((line) => /STATE\.md|\{state_rel\}|\{state_path\}|\$\{STATE_PATH\}/.test(line));

// The required-reading block that lists `entry` exists once and hands over exactly `expected` STATE.md lines.
const stateReading = (entry, expected = []) => (text) => {
  const reading = requiredReadingWith(text, entry);
  if (reading.error) return reading.error;
  const found = stateEntries(reading.block);
  return JSON.stringify(found) === JSON.stringify(expected) || `it lists ${JSON.stringify(found)}`;
};

module.exports = {
  id: 'executor-state-sections',
  issue: '#6388',
  check(ctx) {
    ctx.doc(REFERENCE)
      .satisfies((text) => readBlock(text).error || true, 'the reference must carry the read block exactly once')
      .satisfies(onBlock((block) => {
        for (const [variable, names] of SECTION_NAMES) {
          const call = new RegExp(`^\\s*${variable}=\\$\\(_state_section ((?:"[^"]+" ?)+)\\)(?: \\|\\| exit)?$`, 'm').exec(block);
          if (!call) return `${variable} is not assigned from _state_section`;
          const read = [...call[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
          if (JSON.stringify(read) !== JSON.stringify(names)) return `${variable} reads ${JSON.stringify(read)}, expected ${JSON.stringify(names)}`;
        }
        return true;
      }), 'the block must read exactly the writer-accepted names, grouped and ordered per section')
      // #7876: `exit` in `_state_section` ends its subshell only, so each assignment needs `|| exit` too.
      .satisfies(onBlock((block) => {
        const open = SECTION_NAMES.map(([variable]) => variable)
          .filter((variable) => !new RegExp(`^\\s*${variable}=\\$\\(_state_section [^\\n]*\\) \\|\\| exit$`, 'm').test(block));
        if (open.length) return `${open.join(', ')} goes on after a failed read`;
        return /\|\| exit "\$_rc"$/m.test(block) || '_state_section does not exit with the status of a failed read';
      }), 'a failed section read must stop the block')
      .satisfies(onBlock((block) => {
        const reads = block.split('\n').filter((line) => line.includes('gsd_run query state.'));
        const commands = reads.map((line) => (/gsd_run query (state\.[a-z]+)/.exec(line) || [])[1]).sort();
        if (JSON.stringify(commands) !== JSON.stringify(['state.get', 'state.load'])) return `the reads are ${JSON.stringify(commands)}`;
        const plain = reads.find((line) => !line.includes(' --raw '));
        return plain === undefined || `not a --raw read: ${plain.trim()}`;
      }), 'every read must be --raw: state.get for the sections, state.load only for existence');
    for (const rule of RULES) ctx.doc(REFERENCE).satisfies(hasLine(rule, 'the rule'), `the reference must state, word for word: ${rule}`);
    ctx.doc(REFERENCE).has('`<workstream>GSD_WS="…"</workstream>`', "the reference must name the spawn prompt's workstream line as a spawned executor's GSD_WS");

    const agent = ctx.doc(AGENT)
      .lacks(BLOCK_START, 'gsd-executor.md must not carry its own copy of the read block')
      .lacks('state.load', 'gsd-executor.md must not load the whole STATE.md through state.load');
    agent.slice('<step name="load_project_state" priority="first">', '</step>')
      .satisfies(hasLine(INCLUDE, 'the include'), 'load_project_state must include the read block on its own line')
      .has(WS_SENTENCE, 'load_project_state must say how to set GSD_WS')
      .has(`gsd_run query init.execute-phase ${WS_FLAG} "\${PHASE}"`, 'load_project_state must forward GSD_WS to init.execute-phase');
    agent.step('load_plan').has(AT_REFERENCE_RULE, 'load_plan must state the STATE.md @-reference rule');

    const plan = ctx.doc(EXECUTE_PLAN)
      .lacks(BLOCK_START, 'execute-plan.md must not carry its own copy of the read block')
      .lacks('Read STATE.md before any operation', 'execute-plan.md must not tell the executor to read the whole STATE.md');
    plan.slice('<required_reading>', '</required_reading>')
      .has("`init_context`'s STATE.md section reads", 'required reading must point at the section reads');
    plan.slice('<step name="init_context" priority="first">', '</step>')
      .has(WS_PARSE, 'init_context must parse --ws into GSD_WS')
      .satisfies(hasLine(INCLUDE, 'the include'), 'init_context must include the read block on its own line')
      .before(WS_PARSE, INCLUDE, 'init_context must include the read block after GSD_WS is set');
    plan.slice('<step name="parse_segments">', '</step>')
      .satisfies(routeCarriesWorkstream('**Pattern A:** Run init_agent_tracking'), "Pattern A's executor prompt must carry the workstream line");
    plan.step('segment_execution')
      .satisfies(routeCarriesWorkstream('Subagent route: spawn gsd-executor', true), "the segment executors' prompt must carry the workstream line");
    plan.step('execute').satisfies((text) => {
      const line = text.split('\n').find((candidate) => candidate.startsWith('1. Read @context files from prompt'));
      if (!line) return 'execute step 1 does not read the @context files';
      return line.includes(AT_REFERENCE_RULE) || 'execute step 1 does not state the rule';
    }, 'execute step 1 must state the STATE.md @-reference rule');

    ctx.doc(EXECUTE_PHASE)
      .satisfies(stateReading('{phase_dir}/{plan_file} (Plan)'), 'the harness executor prompt must not list STATE.md as required reading')
      .satisfies((text) => {
        const reading = requiredReadingWith(text, '{phase_dir}/{plan_file} (Plan)');
        return reading.error ? true : reading.block.some((line) => line.includes('{project_rel}')) || 'no {project_rel} line';
      }, 'project context must stay required reading in the harness executor prompt')
      .satisfies(oneWorkstreamLine, 'the harness executor prompt must carry the workstream line');
    ctx.doc(ISOLATION_DISPATCH)
      .satisfies(stateReading('{phase_dir}/{plan_file} (Plan'), 'the process-spawn executor prompt must not list STATE.md as required reading')
      .lacks('{state_rel}', 'no {state_rel} placeholder may be left to substitute')
      .satisfies(oneWorkstreamLine, 'the process-spawn executor prompt must carry the workstream line')
      .has("`{worker_note}` and `{GSD_WS}` (your own `GSD_WS`", 'the isolation dispatch must list {GSD_WS} with the placeholders it substitutes');
    ctx.doc(QUICK)
      .satisfies(stateReading('${QUICK_DIR}/${quick_id}-PLAN.md (Plan)'), 'the quick executor prompt must not list STATE.md as required reading')
      .satisfies(oneWorkstreamLine, 'the quick executor prompt must carry the workstream line')
      .satisfies(stateReading('${STATE_PATH} (Project State)', ['- ${STATE_PATH} (Project State)']), "the quick planner's required reading keeps STATE.md, unchanged");
    ctx.doc(QUICK_BATCH_DISPATCH)
      .satisfies(stateReading('${ITEM_DIR}/${quick_id}-PLAN.md (Plan)'), 'the quick-batch harness executor prompt must not list STATE.md as required reading')
      .lacks('{state_rel}', 'no {state_rel} mapping may be left for the process spawn')
      .satisfies(oneWorkstreamLine, 'the quick-batch harness executor prompt must carry the workstream line')
      .has("`{GSD_WS}` = this run's `GSD_WS`", 'quick-batch must map {GSD_WS} for the process spawn');
  },
};
