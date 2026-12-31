'use strict';

/**
 * #6388: detection cases for the `executor-state-sections` text contract. The contract runs against a copy of the
 * seven files it reads, untouched and then with one guarded property broken per case; every case must be one or more
 * findings that name the contract. The real files are checked once, in scripts/run-static-checks.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const { WORKSTREAM_SENTENCE } = require('../scripts/lib/shipped-bindings.cjs');

const CONTRACT = 'executor-state-sections';
const REFERENCE = 'gsd-core/references/executor-state-sections.md';
const AGENT = 'agents/gsd-executor.md';
const EXECUTE_PLAN = 'gsd-core/workflows/execute-plan.md';
const EXECUTE_PHASE = 'gsd-core/workflows/execute-phase.md';
const ISOLATION = 'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md';
const QUICK = 'gsd-core/workflows/quick.md';
const QUICK_BATCH = 'gsd-core/workflows/quick-batch/steps/worktree-dispatch.md';
const FILES = [REFERENCE, AGENT, EXECUTE_PLAN, EXECUTE_PHASE, ISOLATION, QUICK, QUICK_BATCH];

const INCLUDE = '@~/.claude/gsd-core/references/executor-state-sections.md';
const BLOCK_START = '# #6388: load only the STATE.md sections execution uses (Current Position, Decisions, Blockers), never the whole file.';
const WS_PARSE_LINE = 'GSD_WS=$(echo -E " $GSD_ARGS " | tr -s';
const AT_RULE = 'a STATE.md `@`-reference is covered by the #6388 section reads';
const WS_LINE = '<workstream>GSD_WS="{GSD_WS}"</workstream>';

function copyOfRepoFiles(t) {
  const root = createTempDir('gsd-executor-state-sections-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'static-checks', 'text-contracts', `${CONTRACT}.cjs`), path.join(dir, `${CONTRACT}.cjs`));
  for (const rel of FILES) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ...rel.split('/')), abs);
  }
  return { root, dir };
}

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const findingsOf = (tree) => textContracts.run({ ...tree, minContracts: 1 });

// An edit that must change the file: one that matches nothing would pass vacuously.
const swap = (from, to) => (text) => {
  assert.ok(text.includes(from), `the copy holds ${JSON.stringify(from)} to start with`);
  return text.split(from).join(to);
};
const swapFirst = (from, to) => (text) => {
  assert.ok(text.includes(from), `the copy holds ${JSON.stringify(from)} to start with`);
  return text.replace(from, () => to);
};
const insertAfter = (anchor, line) => swapFirst(anchor, `${anchor}\n${line}`);
const appendLine = (line) => (text) => `${text}\n${line}\n`;

describe('executor-state-sections (#6388)', () => {
  test('the real tree satisfies the contract', () => {
    assert.deepEqual(textContracts.run({ root: REPO_ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  test('an untouched copy of the seven files satisfies the contract', (t) => {
    assert.deepEqual(findingsOf(copyOfRepoFiles(t)), []);
  });

  for (const [title, rel, edit, expected] of [
    // The block lives once, in the reference, and not in the agent or the workflow.
    ['the read block gone from the reference', REFERENCE, swap(`${BLOCK_START}\n`, ''), /read block exactly once/],
    ['a second copy of the read block in the reference', REFERENCE, appendLine(BLOCK_START), /read block exactly once/],
    ['the read block without its closing printf', REFERENCE, swap('  "$STATE_STATUS" ', '  "$STATUS" '), /read block exactly once/],
    ['a copy of the read block in gsd-executor.md', AGENT, appendLine(BLOCK_START), /gsd-executor\.md must not carry its own copy/],
    ['a copy of the read block in execute-plan.md', EXECUTE_PLAN, appendLine(BLOCK_START), /execute-plan\.md must not carry its own copy/],
    // The names each section reads, and the --raw reads.
    ['the Decisions names reordered', REFERENCE, swap('"Decisions" "Decisions Made"', '"Decisions Made" "Decisions"'), /writer-accepted names/],
    ['a Blockers name dropped', REFERENCE, swap('"Blockers/Concerns" "Blockers" "Concerns"', '"Blockers/Concerns" "Blockers"'), /writer-accepted names/],
    ['Current Position no longer read', REFERENCE, swap('STATE_POSITION=$(_state_section "Current Position")', 'STATE_POSITION=""'), /writer-accepted names/],
    ['state.get without --raw', REFERENCE, swap('gsd_run query state.get "$_name" --raw ', 'gsd_run query state.get "$_name" '), /every read must be --raw/],
    ['a failed section read that goes on (#7876)', REFERENCE, swap('STATE_POSITION=$(_state_section "Current Position") || exit', 'STATE_POSITION=$(_state_section "Current Position")'), /a failed section read must stop the block/],
    ['_state_section keeping a failed status to itself (#7876)', REFERENCE, swap('|| exit "$_rc"', '|| true'), /a failed section read must stop the block/],
    ['a whole-file state.json read in the block', REFERENCE, swap('gsd_run query state.load ${GSD_WS', 'gsd_run query state.json ${GSD_WS'), /every read must be --raw/],
    ['state.load back in gsd-executor.md', AGENT, appendLine('STATE=$(gsd_run query state.load)'), /must not load the whole STATE\.md through state\.load/],
    // The six rules, each word for word.
    ['the missing rule reworded', REFERENCE, swap('stop with an error: the project is not initialized.', 'stop.'), /word for word: - `STATE_STATUS=missing`/],
    ['the unchecked rule reworded', REFERENCE, swap('without `2>/dev/null` and report its error.', 'and report its error.'), /word for word: - `STATE_STATUS=unchecked`/],
    ['the Blockers rule reworded', REFERENCE, swap('- Blockers `(empty)`: none are recorded.', '- Blockers `(empty)`: none.'), /word for word: - Blockers/],
    ['the Decisions rule reworded', REFERENCE, swap('Read STATE.md and use only its decisions section.', 'Read STATE.md.'), /word for word: - Decisions/],
    ['the explicit-need rule reworded', REFERENCE, swap('or names a STATE.md section other than these three.', 'or whenever useful.'), /word for word: - Read the whole STATE\.md only/],
    ['the @-reference rule reworded', REFERENCE, swap('do not read the whole file for it. Read it only under the rule above.', 'read it.'), /word for word: - A plan's `@`-reference/],
    ["the @-reference rule widened back to any workstream's STATE.md", REFERENCE,
      swap(' An `@`-reference to any other STATE.md, such as another workstream\'s, is read as usual.', ''), /word for word: - A plan's `@`-reference/],
    ["the spawned executor's workstream binding gone from the reference", REFERENCE,
      swap('`<workstream>GSD_WS="…"</workstream>`', '`<workstream>` tag'), /must name the spawn prompt's workstream line/],
    // The include line at both sites.
    ['the include gone from load_project_state', AGENT, swap(`${INCLUDE}\n`, ''), /load_project_state must include the read block/],
    ['the include in load_project_state not on its own line', AGENT, swap(`\n${INCLUDE}\n`, `\nSee ${INCLUDE}\n`), /load_project_state must include the read block/],
    ['the include gone from init_context', EXECUTE_PLAN, swap(`${INCLUDE}\n`, ''), /init_context must include the read block on its own line/],
    ['the include in init_context before the GSD_WS parse', EXECUTE_PLAN,
      (text) => swapFirst('```bash\nIFS= read -rd', `${INCLUDE}\n\`\`\`bash\nIFS= read -rd`)(swap(`\n${INCLUDE}\n`, '\n')(text)),
      /init_context must include the read block after GSD_WS is set/],
    ["the workstream line gone from load_project_state", AGENT,
      swap(`${WORKSTREAM_SENTENCE}\n`, ''), /load_project_state must say how to set GSD_WS/],
    ['init.execute-phase in load_project_state without --ws', AGENT,
      swap('init.execute-phase ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE}"', 'init.execute-phase "${PHASE}"'), /must forward GSD_WS to init\.execute-phase/],
    ['the GSD_WS parse gone from init_context', EXECUTE_PLAN, swap(WS_PARSE_LINE, 'WS=$(echo -E " $GSD_ARGS " | tr -s'), /init_context must parse --ws into GSD_WS/],
    // execute-plan.md's required reading.
    ['"Read STATE.md before any operation" back in execute-plan.md', EXECUTE_PLAN, swap("Use `init_context`'s STATE.md section reads.", 'Read STATE.md before any operation to load project context.'), /must not tell the executor to read the whole STATE\.md/],
    ['the required-reading pointer gone from execute-plan.md', EXECUTE_PLAN, swap("Use `init_context`'s STATE.md section reads.", 'Load project state.'), /required reading must point at the section reads/],
    // The @-reference rule line at both sites.
    ['the @-reference rule gone from load_plan', AGENT, swap('A STATE.md `@`-reference is covered by the #6388 section reads.', ''), /load_plan must state the STATE\.md @-reference rule/],
    ['the @-reference rule gone from execute step 1', EXECUTE_PLAN, swap(`; ${AT_RULE}`, ''), /execute step 1 must state the STATE\.md @-reference rule/],
    // The workstream line in each of the four executor spawn prompts, once.
    ['the workstream line gone from the execute-phase harness prompt', EXECUTE_PHASE, swap(`       ${WS_LINE}\n`, ''), /harness executor prompt must carry the workstream line/],
    ['the workstream line twice in the execute-phase harness prompt', EXECUTE_PHASE, appendLine(WS_LINE), /harness executor prompt must carry the workstream line/],
    ['the workstream line gone from the isolation-dispatch prompt', ISOLATION, swap(`${WS_LINE}\n`, ''), /process-spawn executor prompt must carry the workstream line/],
    ['{GSD_WS} dropped from the isolation-dispatch substitution list', ISOLATION,
      swap("`{worker_note}` and `{GSD_WS}` (your own `GSD_WS`: `--ws <name>`, or empty; the prompt template only)", '`{worker_note}`'), /must list \{GSD_WS\} with the placeholders/],
    ["the workstream line gone from execute-plan's Pattern A prompt", EXECUTE_PLAN,
      swap('execute the plan at [path], with `' + WS_LINE + '`.', 'execute the plan at [path].'), /Pattern A's executor prompt must carry the workstream line/],
    ["the workstream line gone from execute-plan's segment prompt", EXECUTE_PLAN,
      swap('Prompt: `' + WS_LINE + '`, task range,', 'Prompt: task range,'), /segment executors' prompt must carry the workstream line/],
    ['the workstream line gone from the quick executor prompt', QUICK, swap(`${WS_LINE}\n`, ''), /quick executor prompt must carry the workstream line/],
    ['the workstream line with a hard-coded name in quick-batch', QUICK_BATCH, swap(WS_LINE, '<workstream>GSD_WS="--ws main"</workstream>'), /quick-batch harness executor prompt must carry the workstream line/],
    ['the {GSD_WS} mapping gone from quick-batch', QUICK_BATCH, swap("   - `{GSD_WS}` = this run's `GSD_WS` (`--ws <name>`, or empty).\n", ''), /quick-batch must map \{GSD_WS\}/],
    // No STATE.md in the four executor required-reading blocks.
    ['STATE.md back in the execute-phase harness prompt', EXECUTE_PHASE,
      insertAfter('       - ${PROJECT_ROOT}/{phase_dir}/{plan_file} (Plan)', '       - ${PROJECT_ROOT}/{state_rel} (State)'), /harness executor prompt must not list STATE\.md/],
    ['project context gone from the execute-phase harness prompt', EXECUTE_PHASE,
      swap('       - ${PROJECT_ROOT}/{project_rel} (Project context', '       - ${PROJECT_ROOT}/PROJECT (Project context'), /project context must stay required reading/],
    ['STATE.md back in the isolation-dispatch prompt', ISOLATION,
      insertAfter('- ${PROJECT_ROOT}/{phase_dir}/{plan_file} (Plan — THE plan you are executing)', '- ${PROJECT_ROOT}/.planning/STATE.md (State)'), /process-spawn executor prompt must not list STATE\.md/],
    ['a {state_rel} placeholder back in the isolation dispatch', ISOLATION, appendLine('Substitute `{state_rel}` too.'), /no \{state_rel\} placeholder may be left/],
    ['STATE.md back in the quick executor prompt', QUICK,
      insertAfter('- ${QUICK_DIR}/${quick_id}-PLAN.md (Plan)', '- ${STATE_PATH} (Project State)'), /quick executor prompt must not list STATE\.md/],
    ["the quick planner's STATE.md entry changed", QUICK,
      swap('- ${STATE_PATH} (Project State)', '- ${STATE_PATH} (Project State, sections only)'), /quick planner's required reading keeps STATE\.md/],
    ['STATE.md back in the quick-batch harness prompt', QUICK_BATCH,
      insertAfter('   - ${ITEM_DIR}/${quick_id}-PLAN.md (Plan)', '   - .planning/STATE.md (State)'), /quick-batch harness executor prompt must not list STATE\.md/],
    ['a {state_rel} mapping back in quick-batch', QUICK_BATCH, appendLine('`{state_rel}` = `.planning/STATE.md`'), /no \{state_rel\} mapping may be left/],
    // The required-reading block itself: found exactly once, and closed.
    ['the quick-batch required-reading block left open', QUICK_BATCH, swapFirst('   </required_reading>', '   (end)'), /does not close/],
    ['a second executor block in quick.md', QUICK, appendLine('<required_reading>\n- ${QUICK_DIR}/${quick_id}-PLAN.md (Plan)\n</required_reading>'), /2 <required_reading> blocks list/],
  ]) {
    test(`mutation: ${title} fails the contract`, (t) => {
      const tree = copyOfRepoFiles(t);
      const abs = path.join(tree.root, ...rel.split('/'));
      fs.writeFileSync(abs, edit(fs.readFileSync(abs, 'utf8')));
      const findings = findingsOf(tree);
      assert.ok(findings.length > 0, 'a finding is reported');
      assert.ok(findings.every((f) => f.message.startsWith(`${CONTRACT}:`)), 'every finding names the contract');
      assert.ok(findings.some((f) => expected.test(f.message)), `a finding matches ${expected}: ${findings.map((f) => f.message).join(' | ')}`);
    });
  }
});
