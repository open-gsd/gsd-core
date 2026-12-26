'use strict';

/**
 * #6696: `/gsd:ingest-docs` passes the roadmapper `Mode: new-project-from-ingest`,
 * a mode the agent never defined. These tests bind every `Mode: <name>` a
 * workflow or command passes to a `gsd-*` subagent to a `<mode name="<name>">`
 * block in that agent (full and compact variants), and every mode an agent
 * defines to a caller that passes it.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');
const { cleanup } = require('./helpers.cjs');

const {
  parseDelegations,
  parseModeUses,
  definedModes,
  loadedModes,
  listMarkdown,
  modeLines,
  modeLineTags,
  selectorTags,
  docAssignmentModes,
  goalModes,
  goalDefinitions,
  unreadChannelLines,
  unreadChannelLineEntries,
  strayGoalLines,
  proseGoalSpans,
  fencedBlocks,
  channelSources,
  upperModeLines,
  chunkedModeLines,
  labelValues,
  flagChoices,
  docAssignmentFieldValues,
  fieldDefinitions,
  referenceModes,
  referencedFiles,
} = require('./helpers/agent-mode-delegations.cjs');

const ROOT = path.join(__dirname, '..');
const AGENTS_DIR = path.join(ROOT, 'agents');
const REFERENCES_DIR = path.join(ROOT, 'gsd-core', 'references');
const INGEST_MODE = 'new-project-from-ingest';

function repoPath(file, pathApi = path) {
  return pathApi.relative(ROOT, file);
}

// allow-test-rule: runtime-contract-is-the-product (#6696)
// Workflow, command and agent Markdown are the installed AI instructions: the
// delegation prompt a workflow sends and the mode block an agent defines are
// the contract, so the tests read that text directly.
function readRepo(...segments) {
  return fs.readFileSync(path.join(ROOT, ...segments), 'utf8');
}

function callerFiles() {
  return [
    ...listMarkdown(path.join(ROOT, 'gsd-core', 'workflows')),
    ...listMarkdown(path.join(ROOT, 'commands')),
    ...listMarkdown(path.join(ROOT, 'agents')),
    ...listMarkdown(path.join(ROOT, 'gsd-core', 'references')),
    ...listMarkdown(path.join(ROOT, 'gsd-core', 'templates')),
  ];
}

// Delegations whose prompt is not a string literal the parser can read: the
// prompt is built in a fenced block (`prompt=checker_prompt`). Each row is
// verified against the fence its `anchor` label introduces: the `Mode:` lines
// are read from that fenced prompt only, not from the whole file, and only the
// channel each attribution test reads (Mode lines, <doc_assignment> modes, goal
// values) is credited to the row. `promptVar` is the variable the Agent(...)
// call passes the fenced prompt through; that call must target `agent`, so
// retargeting the call (or the row) goes red. A row without `promptVar` is a
// prose spawn (no Agent(...) call consumes its fence): the anchor line names
// the agent instead. The plan-phase planner and checker prompts both carry
// `**Mode:** {standard | gap_closure | reviews}`, so each agent gets one row
// listing all three. The quick.md planner prompt is an inline `prompt="..."`
// literal that the parser reads itself, so it needs no row.
const BOUND_MODE_USES = [
  { workflow: 'gsd-core/workflows/plan-phase.md', anchor: 'Planner prompt:', promptVar: 'filled_prompt', agent: 'gsd-planner', modes: ['standard', 'gap_closure', 'reviews'] },
  { workflow: 'gsd-core/workflows/plan-phase.md', anchor: 'Checker prompt:', promptVar: 'checker_prompt', agent: 'gsd-plan-checker', modes: ['standard', 'gap_closure', 'reviews'] },
  { workflow: 'gsd-core/workflows/plan-phase.md', anchor: 'Revision prompt:', promptVar: 'revision_prompt', agent: 'gsd-planner', modes: ['revision'] },
  { workflow: 'gsd-core/workflows/quick/steps/plan-checker-loop.md', anchor: 'Checker prompt:', promptVar: 'checker_prompt', agent: 'gsd-plan-checker', modes: ['quick-full'] },
  { workflow: 'gsd-core/workflows/quick/steps/plan-checker-loop.md', anchor: 'Revision prompt:', promptVar: 'revision_prompt', agent: 'gsd-planner', modes: ['quick-full'] },
  // The docs-update fix pass hands gsd-doc-writer a `<doc_assignment>` in a
  // fenced ```xml block, not an Agent(...) call the parser can read.
  { workflow: 'gsd-core/workflows/docs-update/detail/elaboration.md', anchor: 'with a fix assignment:', fence: '```xml', agent: 'gsd-doc-writer', modes: ['fix'] },
  // The debug-session `goal:` channel: the `<mode>` block handed to
  // gsd-debugger in a fenced prompt that the Agent(prompt=...) call refers to
  // by name (the call itself carries no prompt literal). The session manager's
  // Step 2 template carries `goal: {goal}`, a placeholder with no name to bind.
  { workflow: 'gsd-core/workflows/diagnose-issues.md', anchor: 'as `filled_debug_prompt`, then spawn:', promptVar: 'filled_debug_prompt', agent: 'gsd-debugger', modes: ['find_root_cause_only'] },
  // The continuation spawn uses "the Step 2 format": the same Agent(prompt=filled_prompt) call.
  { workflow: 'agents/gsd-debug-session-manager.md', anchor: 'wrapping user response with DATA_START/DATA_END:', promptVar: 'filled_prompt', agent: 'gsd-debugger', modes: ['find_and_fix'] },
  { workflow: 'agents/gsd-debug-session-manager.compact.md', anchor: 'Spawn continuation wrapping it in DATA_START/DATA_END:', promptVar: 'filled_prompt', agent: 'gsd-debugger', modes: ['find_and_fix'] },
  // The planner-subagent-prompt template is the fenced prompt its own Usage
  // section passes as `prompt=filled_template` to gsd-planner (standard mode
  // and --gaps gap_closure mode).
  { workflow: 'gsd-core/templates/planner-subagent-prompt.md', anchor: '## Template', promptVar: 'filled_template', agent: 'gsd-planner', modes: ['standard', 'gap_closure'] },
];

// Delegations whose prompt is a variable built in a fenced block (`prompt=ui_audit_prompt`)
// that carry no mode channel and go to an agent that defines no mode, so there
// is nothing to bind. Every other variable prompt needs a BOUND_MODE_USES row
// (a prompt=f"Mode: x" spelling is a variable `f`, not a literal the parser
// reads). A row is live only while `anchor` is in the workflow and the agent
// (full and compact) still defines no mode.
const MODELESS_PROMPT_VARS = [
  { workflow: 'gsd-core/workflows/ui-phase.md', promptVar: 'ui_research_prompt', agent: 'gsd-ui-researcher', anchor: 'subagent_type="gsd-ui-researcher"', why: 'the UI-SPEC research prompt has no Mode or goal line and gsd-ui-researcher defines no mode' },
  { workflow: 'gsd-core/workflows/ui-phase.md', promptVar: 'ui_checker_prompt', agent: 'gsd-ui-checker', anchor: 'subagent_type="gsd-ui-checker"', why: 'the UI-SPEC checker prompt has no Mode or goal line and gsd-ui-checker defines no mode' },
  { workflow: 'gsd-core/workflows/ui-review.md', promptVar: 'ui_audit_prompt', agent: 'gsd-ui-auditor', anchor: 'subagent_type="gsd-ui-auditor"', why: 'the UI audit prompt has no Mode or goal line and gsd-ui-auditor defines no mode' },
];

// Prose that carries a goal in an inline code span instead of a prompt
// (``spawn continuation agent with `goal: find_and_fix` ``): the session
// manager spawns gsd-debugger. Every `goal:` span in a caller file, on any
// line whatever its verb, must be listed here (on a line that contains
// `phrase`, a use of `agent`; the line may name no other gsd-* agent) or in
// PROSE_GOAL_NOT_A_DELEGATION.
const PROSE_GOAL_USES = [
  { workflow: 'agents/gsd-debug-session-manager.md', agent: 'gsd-debugger', phrase: 'spawn continuation' },
  { workflow: 'agents/gsd-debug-session-manager.compact.md', agent: 'gsd-debugger', phrase: 'spawn continuation' },
];

// `goal:` code spans that are not a goal handed to an agent. Each row names the
// file, the text the span's line contains, the names the span yields (`names`;
// none for a bare `goal:` field name) and why it is no delegation. A span on
// that line that yields other names, or a line that names a gsd-* agent, is not
// the classified one.
const PROSE_GOAL_NOT_A_DELEGATION = [
  {
    workflow: 'agents/gsd-debugger.md',
    phrase: 'If `goal: find_root_cause_only` -> proceed to return_diagnosis',
    names: ['find_root_cause_only'],
    why: 'the debugger branching on the goal input it received, not a goal it passes to an agent',
  },
  {
    workflow: 'gsd-core/references/planner-source-audit.md',
    phrase: 'The `goal:` field from ROADMAP.md',
    names: [],
    why: 'the `goal:` field name of a ROADMAP.md phase (no value), not a debug-session goal',
  },
];

// `goal:` lines outside a <mode> / <session_params> block that are not a goal
// handed to an agent. Each row names the file, the exact (trimmed) line and why
// it is no delegation; a row is live only while that line is in the file.
const STRAY_GOAL_NOT_A_DELEGATION = [
  {
    workflow: 'gsd-core/templates/DEBUG.md',
    line: 'goal: find_and_fix | find_root_cause_only',
    why: 'the `goal:` field of the debug-session file template (Session Loop): it records the goal the checkpoint loop dispatched with and lists the values the field may take; the goal reaches gsd-debugger only through a <mode> block',
  },
];

// Every goal the callers pass to the session manager, the manager forwards to
// gsd-debugger: its Step 2 template (`goal: {goal}` in a <mode> block) is
// filled from the `goal` it received. A forwarding row credits `to` with a use
// of every goal any caller passes to `from`, so the goals a caller hands to the
// manager stay bound to the debugger that finally receives them.
const FORWARDED_GOAL_USES = [
  { workflow: 'agents/gsd-debug-session-manager.md', from: 'gsd-debug-session-manager', to: 'gsd-debugger', line: 'goal: {goal}' },
  { workflow: 'agents/gsd-debug-session-manager.compact.md', from: 'gsd-debug-session-manager', to: 'gsd-debugger', line: 'goal: {goal}' },
];

// Channel lines in a fenced block, a parsed prompt or the prose of a caller file
// that yield no mode name, each with why no name is read from it: it is no mode
// passed to an agent, or the modes it carries are bound by another row. `anchor`
// is text on a line within ANCHOR_WINDOW lines of the channel line, in the same
// fenced block, prompt or prose region, so a second block, or a second copy of
// the line further down the same region, is not covered by the row.
const ANCHOR_WINDOW = 3;

const UNREAD_CHANNEL_ALLOWED = [
  {
    workflow: 'gsd-core/workflows/ingest-docs.md',
    line: 'MODE: {MODE}',
    anchor: 'CONFLICTS_PATH: {conflicts_path}',
    why: 'its values are the `--mode new|merge` choices of the flag-bound row (FLAG_BOUND_MODE_USES)',
  },
  {
    workflow: 'gsd-core/workflows/autonomous.md',
    line: 'Mode: Single phase (--only)',
    anchor: 'Lifecycle skipped',
    why: 'a completion banner the workflow displays, handed to no agent',
  },
  {
    workflow: 'gsd-core/workflows/autonomous/templates/minimal-context.md',
    line: '**Mode:** Auto-generated (discuss skipped via workflow.skip_discuss)',
    anchor: '**Gathered:** {date}',
    why: 'a header of the CONTEXT.md the workflow writes when discuss is skipped, handed to no agent',
  },
  {
    workflow: 'gsd-core/workflows/pr-branch.md',
    line: 'Mode:    {PR_MODE}  (planning.pr_strict={PR_STRICT})',
    anchor: 'Target: {TARGET}',
    why: 'a status banner the workflow displays (the PR branch strictness), handed to no agent',
  },
  {
    workflow: 'gsd-core/workflows/pr-branch.md',
    line: 'Mode: {PR_MODE}',
    anchor: 'Planning deletions: {PLANNING_DELETIONS}',
    why: 'a completion summary the workflow displays (the PR branch strictness), handed to no agent',
  },
  {
    workflow: 'gsd-core/workflows/docs-update.md',
    line: '**Mode:** {mode}',
    anchor: '## Doc Generation Complete',
    why: 'the doc-writer return format the workflow expects back (an agent output template), not a prompt sent to an agent',
  },
  {
    workflow: 'agents/gsd-debug-session-manager.md',
    line: 'goal: {goal}',
    anchor: 'symptoms_prefilled: {symptoms_prefilled}',
    why: 'the Step 2 template placeholder: no name to read; the goals it is filled with are those the session manager received, credited to gsd-debugger by FORWARDED_GOAL_USES',
  },
  {
    workflow: 'agents/gsd-debug-session-manager.compact.md',
    line: 'goal: {goal}',
    anchor: 'symptoms_prefilled: {symptoms_prefilled}',
    why: 'the Step 2 template placeholder (compact variant): no name to read; the goals it is filled with are those the session manager received, credited to gsd-debugger by FORWARDED_GOAL_USES',
  },
  {
    workflow: 'agents/gsd-debugger.md',
    line: '**goal: find_root_cause_only**',
    anchor: "- Diagnose but don't fix",
    why: 'the debugger\'s own definition heading of the goal it accepts (read by goalDefinitions), not a goal it passes to an agent',
  },
  {
    workflow: 'agents/gsd-debugger.md',
    line: '**goal: find_and_fix** (default)',
    anchor: '- Find root cause, then fix and verify',
    why: 'the debugger\'s own definition heading of the goal it accepts (read by goalDefinitions), not a goal it passes to an agent',
  },
  {
    workflow: 'gsd-core/templates/DEBUG.md',
    line: 'goal: find_and_fix | find_root_cause_only',
    anchor: 'tdd_mode: false',
    why: 'the `goal:` field of the debug-session file template: a record of the goal the checkpoint loop already dispatched, listing the two values the field may take (STRAY_GOAL_NOT_A_DELEGATION), not a goal passed to an agent',
  },
  {
    workflow: 'agents/gsd-project-researcher.md',
    line: '**Mode:** {ecosystem/feasibility/comparison}',
    anchor: '**Project:** {project_name}',
    why: 'the researcher return-format header (an agent output template), not a prompt sent to an agent',
  },
  {
    workflow: 'agents/gsd-project-researcher.compact.md',
    line: '**Mode:** {ecosystem/feasibility/comparison}',
    anchor: '**Project:** {project_name}',
    why: 'the researcher return-format header (compact variant), not a prompt sent to an agent',
  },
  {
    workflow: 'agents/gsd-project-researcher.md',
    line: '| Mode | Trigger | Scope | Output Focus |',
    anchor: '|------|---------|-------|--------------|',
    why: 'the header of the researcher\'s own research-modes reference table (its ecosystem/feasibility/comparison rows), not a prompt sent to an agent',
  },
  {
    workflow: 'agents/gsd-project-researcher.compact.md',
    line: '| Mode | Trigger | Scope | Output Focus |',
    anchor: '|------|---------|-------|--------------|',
    why: 'the header of the researcher\'s own research-modes reference table (compact variant), not a prompt sent to an agent',
  },
];

// Delegations whose prompt carries a line-leading `MODE: {MODE}` placeholder:
// the values are the choices of the workflow flag the placeholder is filled
// from (`--mode new|merge`), and the receiving agent lists them in its
// ``- `MODE` — `new` or `merge` `` input bullet.
const FLAG_BOUND_MODE_USES = [
  { workflow: 'gsd-core/workflows/ingest-docs.md', agent: 'gsd-doc-synthesizer', label: 'MODE:', flag: '--mode' },
];

/**
 * The fenced block (```markdown unless `fence` says otherwise) that follows
 * `anchor` in `text`, or `null` when the anchor or its fence is missing.
 */
function fencedPromptAfter(text, anchor, fence = '```markdown') {
  const at = text.indexOf(anchor);
  if (at === -1) return null;
  const open = text.indexOf(fence, at);
  if (open === -1) return null;
  const close = text.indexOf('\n```', open + fence.length);
  return text.slice(open, close === -1 ? text.length : close);
}

/**
 * Every mode name a prompt carries on a channel an agent defines modes for:
 * `Mode:` lines, <doc_assignment> modes, goal values, the uppercase `MODE:`
 * line and the `**Chunked mode:**` line.
 */
function boundPromptNames(prompt) {
  return [
    ...modeLines(prompt),
    ...docAssignmentModes(prompt),
    ...goalModes(prompt),
    ...upperModeLines(prompt),
    ...chunkedModeLines(prompt),
  ];
}

/**
 * Mode names the bound fenced prompt after `bound.anchor` carries that the
 * row's `modes` do not list. Each is a mode passed to `bound.agent` all the
 * same, so the row must list it.
 */
function unlistedBoundNames(text, bound) {
  const prompt = fencedPromptAfter(text, bound.anchor, bound.fence);
  if (prompt === null) return [];
  return [...new Set(boundPromptNames(prompt))].filter((name) => !bound.modes.includes(name));
}

/**
 * Channel lines of a caller file that no reader turns into a name, each with
 * the region it sits in: every parsed gsd-* delegation prompt, every fenced
 * block and the unfenced prose outside both (see channelSources).
 * @returns {{ line: string, source: { kind: string, text: string } }[]}
 */
function unreadChannelEntriesOf(text) {
  const entries = [];
  for (const source of channelSources(text)) {
    for (const { line, index } of unreadChannelLineEntries(source.text)) entries.push({ line, index, source });
  }
  return entries;
}

/**
 * Lines between the unread channel line `entry` and the nearest line of its own
 * region that contains `anchor`; `null` when no line of the region does.
 */
function anchorDistance(anchor, entry) {
  let best = null;
  for (const [index, raw] of entry.source.text.split('\n').entries()) {
    if (!raw.includes(anchor)) continue;
    const distance = Math.abs(index - entry.index);
    if (best === null || distance < best) best = distance;
  }
  return best;
}

/**
 * Whether `row` licenses the unread channel line `entry` of workflow `rel`: same
 * file, same line, same region, and the row's anchor on a line within
 * ANCHOR_WINDOW lines of that very line (not anywhere in the region).
 */
function allowsUnreadLine(row, rel, entry) {
  if (row.workflow !== rel || row.line !== entry.line) return false;
  const distance = anchorDistance(row.anchor, entry);
  return distance !== null && distance <= ANCHOR_WINDOW;
}

/** The `goal:` spans of `text` that sit on a line containing `use.phrase`. */
function proseSpansOf(text, use) {
  return proseGoalSpans(text).filter((span) => span.line.includes(use.phrase));
}

/**
 * Whether a PROSE_GOAL_NOT_A_DELEGATION `row` classifies `span`: the span sits
 * on the row's phrase line, yields exactly the names the row pins, and the line
 * names no gsd-* agent (such a line may hand the goal to that agent).
 */
function classifies(row, span) {
  const same = JSON.stringify([...span.names].sort()) === JSON.stringify([...row.names].sort());
  return span.line.includes(row.phrase) && same && !/gsd-[a-z]/.test(span.line);
}

/** The `goal:` spans of `text` that PROSE_GOAL_NOT_A_DELEGATION `row` classifies. */
function classifiedSpansOf(text, row) {
  return proseGoalSpans(text).filter((span) => classifies(row, span));
}

/**
 * What `read` takes from the bound fenced prompts of the rows that belong to
 * workflow `rel`. An attribution test seeds only its own channel this way, so a
 * name in an unparsed prompt of that file is never credited by a row that
 * carries the same name on another channel.
 */
function boundFenceReads(text, rel, read) {
  const names = [];
  for (const bound of BOUND_MODE_USES) {
    if (bound.workflow !== rel) continue;
    const fence = fencedPromptAfter(text, bound.anchor, bound.fence);
    if (fence !== null) names.push(...read(fence));
  }
  return names;
}

// `**Mode:**` lines in caller files that are not a delegation prompt: the
// mode of a ROADMAP.md phase, or a header in a log the workflow writes.
const NOT_A_DELEGATION = [
  { workflow: 'gsd-core/workflows/discuss-phase-assumptions.md', mode: 'assumptions' },
  { workflow: 'gsd-core/workflows/new-project.md', mode: 'mvp' },
  { workflow: 'gsd-core/references/user-story-template.md', mode: 'mvp' },
];

/** Every (workflow, agent, mode) triple passed anywhere in the callers. */
function allModeUses() {
  const uses = [];
  for (const file of callerFiles()) {
    for (const use of parseModeUses(fs.readFileSync(file, 'utf8'))) {
      uses.push({ workflow: path.relative(ROOT, file), ...use });
    }
  }
  for (const bound of BOUND_MODE_USES) {
    for (const mode of bound.modes) uses.push({ workflow: bound.workflow, agent: bound.agent, mode });
    // A name the fence carries that the row omits is still passed to the agent.
    for (const mode of unlistedBoundNames(readRepo(...bound.workflow.split('/')), bound)) {
      uses.push({ workflow: bound.workflow, agent: bound.agent, mode });
    }
  }
  for (const bound of FLAG_BOUND_MODE_USES) {
    for (const mode of flagChoices(readRepo(...bound.workflow.split('/')), bound.flag)) {
      uses.push({ workflow: bound.workflow, agent: bound.agent, mode });
    }
  }
  for (const prose of PROSE_GOAL_USES) {
    for (const span of proseSpansOf(readRepo(...prose.workflow.split('/')), prose)) {
      for (const mode of span.names) uses.push({ workflow: prose.workflow, agent: prose.agent, mode });
    }
  }
  // The forwarding goes last: it credits `to` with every goal passed to `from`
  // above, wherever that use came from.
  for (const forward of FORWARDED_GOAL_USES) {
    for (const use of uses.filter((u) => u.agent === forward.from)) {
      uses.push({ workflow: forward.workflow, agent: forward.to, mode: use.mode });
    }
  }
  return uses;
}

/** Modes an agent file defines, including those in the references it loads. */
function agentModes(file) {
  return loadedModes(fs.readFileSync(file, 'utf8'), REFERENCES_DIR);
}

function agentVariants(agent) {
  const variants = [path.join(AGENTS_DIR, agent + '.md')];
  const compact = path.join(AGENTS_DIR, agent + '.compact.md');
  if (fs.existsSync(compact)) variants.push(compact);
  return variants;
}

/**
 * Mode lines a caller prompt places in a block its receiving agent's `<modes>`
 * selector does not read: the selector names `<tag>` blocks and the line sits
 * in another one (or in none), or the selector names no block and the line
 * sits inside one. An agent with no selector sentence is reported too.
 * @returns {string[]}
 */
function misplacedModeLines(where, agent, prompt, agentText) {
  const selector = selectorTags(agentText);
  const problems = [];
  for (const entry of modeLineTags(prompt)) {
    if (selector === null) {
      problems.push(`${where}: "${entry.line}" is passed to ${agent}, whose <modes> has no Mode selector sentence`);
    } else if (selector.length === 0 ? entry.tag !== null : !selector.includes(entry.tag)) {
      const reads = selector.length === 0 ? 'a Mode line outside every block' : selector.map((t) => `<${t}>`).join(' or ');
      problems.push(`${where}: "${entry.line}" sits in ${entry.tag === null ? 'no block' : `<${entry.tag}>`}, ${agent} reads ${reads}`);
    }
  }
  return problems;
}

/** Every `{ workflow, agent, prompt }` a caller sends to a literal gsd-* agent: parsed prompt literals and the fenced prompts BOUND_MODE_USES rows bind. */
function modePrompts() {
  const prompts = [];
  for (const file of callerFiles()) {
    const rel = path.relative(ROOT, file);
    for (const d of parseDelegations(fs.readFileSync(file, 'utf8'))) {
      if (d.prompt !== '') prompts.push({ workflow: rel, agent: d.agent, prompt: d.prompt });
    }
  }
  for (const bound of BOUND_MODE_USES) {
    const prompt = fencedPromptAfter(readRepo(...bound.workflow.split('/')), bound.anchor, bound.fence);
    if (prompt !== null) prompts.push({ workflow: bound.workflow, agent: bound.agent, prompt });
  }
  return prompts;
}

function modeBlock(agentText, name) {
  const open = '<mode name="' + name + '">';
  const start = agentText.indexOf(open);
  if (start === -1) return '';
  const end = agentText.indexOf('</mode>', start);
  return agentText.slice(start, end === -1 ? agentText.length : end);
}

/** `{intel_dir}/x.md` and `{..._path}` placeholders, sorted and de-duplicated. */
function placeholderTokens(text) {
  const tokens = new Set();
  let from = 0;
  for (;;) {
    const open = text.indexOf('{', from);
    if (open === -1) break;
    const close = text.indexOf('}', open);
    if (close === -1 || close - open > 64) {
      from = open + 1;
      continue;
    }
    const name = text.slice(open + 1, close);
    if (name.endsWith('_path') || name === 'codebase_dir') tokens.add('{' + name + '}');
    if (name === 'intel_dir') {
      let end = close + 1;
      if (text[end] === '/') {
        end += 1;
        while (end < text.length && /[A-Za-z0-9_.-]/.test(text[end])) end += 1;
        tokens.add(text.slice(open, end));
      }
    }
    from = close + 1;
  }
  return [...tokens].sort();
}

describe('#6696 agent mode parity: workflow Mode lines vs agent <mode> blocks', () => {
  test('#7612 repository paths match the slash-separated workflow rows on both platforms', () => {
    for (const pathApi of [path.win32, path.posix]) {
      const file = pathApi.join(ROOT, 'gsd-core', 'workflows', 'plan-phase.md');
      assert.equal(repoPath(file, pathApi), 'gsd-core/workflows/plan-phase.md');
    }
  });

  test('every Mode: passed to a gsd-* agent is defined by that agent (full and compact)', () => {
    const missing = [];
    for (const use of allModeUses()) {
      for (const file of agentVariants(use.agent)) {
        if (!agentModes(file).includes(use.mode)) {
          missing.push(`${use.workflow}: Mode ${use.mode} is not a <mode name> in ${path.relative(ROOT, file)}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });

  test('every <mode name> an agent defines is passed by a workflow or command (no orphan modes)', () => {
    const passed = new Set(allModeUses().map((u) => `${u.agent}:${u.mode}`));
    const orphans = [];
    for (const file of fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith('.md')).sort()) {
      const agent = file.replace('.compact.md', '').replace('.md', '');
      for (const mode of agentModes(path.join(AGENTS_DIR, file))) {
        if (!passed.has(`${agent}:${mode}`)) orphans.push(`${file}: <mode name="${mode}"> has no caller`);
      }
    }
    assert.deepEqual(orphans, []);
  });

  test('every Mode line a caller passes sits in the block the receiving agent\'s <modes> selector reads (full and compact)', () => {
    const misplaced = [];
    for (const { workflow, agent, prompt } of modePrompts()) {
      if (modeLineTags(prompt).length === 0) continue;
      for (const file of agentVariants(agent)) {
        misplaced.push(...misplacedModeLines(workflow, path.relative(ROOT, file), prompt, fs.readFileSync(file, 'utf8')));
      }
    }
    assert.deepEqual(misplaced, []);
  });

  test('a self-closing tag in a <modes> selector sentence names no block', () => {
    assert.deepEqual(selectorTags('<modes>\nA `Mode:` line after `<hr class="a"/>` selects a block.\n</modes>'), []);
  });

  test('every line-leading Mode: <name> in a caller file is attributed to a parsed delegation', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const remaining = parseModeUses(text).map((u) => u.mode);
      remaining.push(...boundFenceReads(text, rel, modeLines));
      const skipped = NOT_A_DELEGATION.filter((n) => n.workflow === rel).map((n) => n.mode);
      for (const mode of modeLines(text)) {
        const at = remaining.indexOf(mode);
        if (at !== -1) remaining.splice(at, 1);
        else if (!skipped.includes(mode)) unattributed.push(`${rel}: Mode: ${mode} is not inside a parsed gsd-* delegation`);
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every `mode:` line in a <doc_assignment> block of a caller file is attributed to a parsed gsd-* delegation', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const remaining = parseDelegations(text).flatMap((d) => docAssignmentModes(d.prompt));
      remaining.push(...boundFenceReads(text, rel, docAssignmentModes));
      for (const mode of docAssignmentModes(text)) {
        const at = remaining.indexOf(mode);
        if (at !== -1) remaining.splice(at, 1);
        else unattributed.push(`${rel}: <doc_assignment> mode: ${mode} is not inside a parsed gsd-* delegation`);
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every `goal:` line in a <mode> or <session_params> block of a caller file is attributed to a parsed gsd-* delegation or a bound prompt', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const remaining = parseDelegations(text).flatMap((d) => goalModes(d.prompt));
      remaining.push(...boundFenceReads(text, rel, goalModes));
      for (const mode of goalModes(text)) {
        const at = remaining.indexOf(mode);
        if (at !== -1) remaining.splice(at, 1);
        else unattributed.push(`${rel}: goal: ${mode} is not inside a parsed gsd-* delegation`);
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every line-leading `MODE:` line of a caller file is attributed to a parsed gsd-* delegation', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const remaining = parseDelegations(text).flatMap((d) => labelValues(d.prompt, 'MODE:'));
      remaining.push(...boundFenceReads(text, rel, (fence) => labelValues(fence, 'MODE:')));
      for (const value of labelValues(text, 'MODE:')) {
        const at = remaining.indexOf(value);
        if (at !== -1) remaining.splice(at, 1);
        else unattributed.push(`${rel}: MODE: ${value} is not inside a parsed gsd-* delegation`);
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every line-leading `**Chunked mode: <name>.**` line of a caller file is attributed to a parsed gsd-* delegation', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const remaining = parseDelegations(text).flatMap((d) => chunkedModeLines(d.prompt));
      remaining.push(...boundFenceReads(text, rel, chunkedModeLines));
      for (const mode of chunkedModeLines(text)) {
        const at = remaining.indexOf(mode);
        if (at !== -1) remaining.splice(at, 1);
        else unattributed.push(`${rel}: Chunked mode: ${mode} is not inside a parsed gsd-* delegation`);
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every line-leading `preservation_mode:` line in a <doc_assignment> block of a caller file is attributed to a parsed gsd-* delegation', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const remaining = parseDelegations(text).flatMap((d) => docAssignmentFieldValues(d.prompt, 'preservation_mode'));
      remaining.push(...boundFenceReads(text, rel, (fence) => docAssignmentFieldValues(fence, 'preservation_mode')));
      for (const value of docAssignmentFieldValues(text, 'preservation_mode')) {
        const at = remaining.indexOf(value);
        if (at !== -1) remaining.splice(at, 1);
        else unattributed.push(`${rel}: preservation_mode: ${value} is not inside a parsed gsd-* delegation`);
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every flag-bound row names a delegation to that agent with its label line and a flag with choices', () => {
    const stale = [];
    for (const bound of FLAG_BOUND_MODE_USES) {
      const text = readRepo(...bound.workflow.split('/'));
      const delegation = parseDelegations(text).find(
        (d) => d.agent === bound.agent && labelValues(d.prompt, bound.label).length > 0,
      );
      if (!delegation) stale.push(`${bound.workflow}: no delegation to ${bound.agent} with a ${bound.label} line`);
      if (flagChoices(text, bound.flag).length === 0) stale.push(`${bound.workflow}: no \`${bound.flag} a|b\` choices`);
    }
    assert.deepEqual(stale, []);
  });

  test('the ingest workflow passes gsd-doc-synthesizer exactly the MODE values the agent defines', () => {
    const passed = allModeUses()
      .filter((u) => u.agent === 'gsd-doc-synthesizer')
      .map((u) => u.mode)
      .sort();
    assert.deepEqual(passed, ['merge', 'new']);
    for (const variant of agentVariants('gsd-doc-synthesizer')) {
      assert.deepEqual(fieldDefinitions(fs.readFileSync(variant, 'utf8'), 'MODE').sort(), ['merge', 'new'], variant);
    }
  });

  test('the planner chunked modes are defined in a reference the planner loads, and the planner points at it', () => {
    const planner = fs.readFileSync(path.join(AGENTS_DIR, 'gsd-planner.md'), 'utf8');
    assert.ok(referencedFiles(planner).includes('planner-chunked.md'));
    assert.deepEqual(
      referenceModes(fs.readFileSync(path.join(REFERENCES_DIR, 'planner-chunked.md'), 'utf8')).sort(),
      ['outline-only', 'single-plan'],
    );
    const chunked = parseDelegations(readRepo('gsd-core', 'workflows', 'plan-phase', 'steps', 'chunked-planning-mode.md'))
      .filter((d) => d.agent === 'gsd-planner')
      .flatMap((d) => chunkedModeLines(d.prompt))
      .sort();
    assert.deepEqual(chunked, ['outline-only', 'single-plan']);
  });

  test('every preservation_mode value a gsd-doc-writer delegation passes (any caller file) is defined by gsd-doc-writer (full and compact), and no defined value is unused', () => {
    const passed = new Set();
    for (const file of callerFiles()) {
      for (const d of parseDelegations(fs.readFileSync(file, 'utf8'))) {
        if (d.agent !== 'gsd-doc-writer') continue;
        for (const value of docAssignmentFieldValues(d.prompt, 'preservation_mode')) passed.add(value);
      }
    }
    // A bound fenced prompt to gsd-doc-writer passes its preservation_mode too.
    for (const bound of BOUND_MODE_USES) {
      if (bound.agent !== 'gsd-doc-writer') continue;
      const fence = fencedPromptAfter(readRepo(...bound.workflow.split('/')), bound.anchor, bound.fence);
      if (fence !== null) for (const value of docAssignmentFieldValues(fence, 'preservation_mode')) passed.add(value);
    }
    assert.deepEqual([...passed].sort(), ['null', 'preserve', 'regenerate', 'supplement']);
    for (const variant of agentVariants('gsd-doc-writer')) {
      const defined = fieldDefinitions(fs.readFileSync(variant, 'utf8'), 'preservation_mode');
      assert.deepEqual([...new Set(defined)].sort(), [...passed].sort(), path.relative(ROOT, variant));
    }
  });

  test('the debug-session goal values passed to gsd-debugger and gsd-debug-session-manager are all defined by them', () => {
    const passed = allModeUses().filter((u) => u.agent === 'gsd-debugger' || u.agent === 'gsd-debug-session-manager');
    assert.deepEqual(
      [...new Set(passed.map((u) => `${u.agent}:${u.mode}`))].sort(),
      [
        'gsd-debug-session-manager:find_and_fix',
        'gsd-debug-session-manager:find_root_cause_only',
        'gsd-debugger:find_and_fix',
        'gsd-debugger:find_root_cause_only',
      ],
    );
  });

  test('every bound delegation row names a delegation to that agent and a Mode line in its anchored prompt', () => {
    const stale = [];
    for (const bound of BOUND_MODE_USES) {
      const text = readRepo(...bound.workflow.split('/'));
      if (bound.promptVar !== undefined) {
        // The call that consumes the fence must target the row's agent.
        const consumers = parseDelegations(text).filter((d) => d.promptVar === bound.promptVar);
        if (consumers.length === 0) stale.push(`${bound.workflow}: no gsd-* delegation passes prompt=${bound.promptVar}`);
        for (const consumer of consumers) {
          if (consumer.agent !== bound.agent) {
            stale.push(`${bound.workflow}: prompt=${bound.promptVar} is passed to ${consumer.agent}, the row says ${bound.agent}`);
          }
        }
      } else if (/\b(?:Agent|Task)\(/.test(text)) {
        if (!parseDelegations(text).some((d) => d.agent === bound.agent)) {
          stale.push(`${bound.workflow}: no delegation to ${bound.agent}`);
        }
      } else {
        // A prose-only delegation (no Agent(/Task( call in the file): the
        // anchor line itself must name the bound agent.
        const anchorLine = text.split('\n').find((line) => line.includes(bound.anchor)) ?? '';
        if (!anchorLine.includes(bound.agent)) {
          stale.push(`${bound.workflow}: anchor line "${bound.anchor}" does not name ${bound.agent}`);
        }
      }
      const prompt = fencedPromptAfter(text, bound.anchor, bound.fence);
      if (prompt === null) {
        stale.push(`${bound.workflow}: no fenced prompt after "${bound.anchor}"`);
        continue;
      }
      const named = boundPromptNames(prompt);
      for (const mode of bound.modes) {
        if (!named.includes(mode)) {
          stale.push(`${bound.workflow}: prompt after "${bound.anchor}" has no Mode line naming ${mode}`);
        }
      }
      for (const extra of unlistedBoundNames(text, bound)) {
        stale.push(`${bound.workflow}: prompt after "${bound.anchor}" names ${extra}, which the row does not list in modes`);
      }
    }
    for (const skip of NOT_A_DELEGATION) {
      if (!modeLines(readRepo(...skip.workflow.split('/'))).includes(skip.mode)) {
        stale.push(`${skip.workflow}: no Mode line naming ${skip.mode}`);
      }
    }
    for (const prose of PROSE_GOAL_USES) {
      const spans = proseSpansOf(readRepo(...prose.workflow.split('/')), prose);
      if (spans.length === 0) stale.push(`${prose.workflow}: no line with "${prose.phrase}" and a \`goal: <name>\` span`);
      for (const span of spans) {
        // A line that names another gsd-* agent hands the goal to that agent.
        for (const named of span.line.match(/gsd-[a-z][a-z-]*/g) ?? []) {
          if (named !== prose.agent) {
            stale.push(`${prose.workflow}: span line names ${named}, the row says ${prose.agent}: ${span.line}`);
          }
        }
      }
    }
    for (const other of PROSE_GOAL_NOT_A_DELEGATION) {
      if (classifiedSpansOf(readRepo(...other.workflow.split('/')), other).length === 0) {
        stale.push(
          `${other.workflow}: no \`goal:\` span yielding [${other.names.join(', ')}] on a line with "${other.phrase}" that names no gsd-* agent`,
        );
      }
    }
    for (const forward of FORWARDED_GOAL_USES) {
      const text = readRepo(...forward.workflow.split('/'));
      if (!text.split('\n').some((line) => line.trim() === forward.line)) {
        stale.push(`${forward.workflow}: no \`${forward.line}\` line the forwarding row models`);
      }
      if (!parseDelegations(text).some((d) => d.agent === forward.to)) {
        stale.push(`${forward.workflow}: no spawn of ${forward.to} the forwarding row models`);
      }
    }
    for (const stray of STRAY_GOAL_NOT_A_DELEGATION) {
      if (!strayGoalLines(readRepo(...stray.workflow.split('/'))).some((line) => line.trim() === stray.line)) {
        stale.push(`${stray.workflow}: no goal line outside a <mode> / <session_params> block reading "${stray.line}"`);
      }
    }
    for (const allowed of UNREAD_CHANNEL_ALLOWED) {
      const entries = unreadChannelEntriesOf(readRepo(...allowed.workflow.split('/')));
      if (!entries.some((entry) => allowsUnreadLine(allowed, allowed.workflow, entry))) {
        stale.push(`${allowed.workflow}: no unread channel line "${allowed.line}" in a region containing "${allowed.anchor}"`);
      }
    }
    assert.deepEqual(stale, []);
  });

  test('every mode-channel line of a caller file (fenced block, parsed gsd-* prompt or unfenced prose) yields a name some reader reads, or is allowlisted in its own region', () => {
    const unread = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      for (const entry of unreadChannelEntriesOf(text)) {
        if (!UNREAD_CHANNEL_ALLOWED.some((row) => allowsUnreadLine(row, rel, entry))) {
          unread.push(`${rel}: ${entry.source.kind} channel line yields no mode name: ${entry.line}`);
        }
      }
      for (const prose of PROSE_GOAL_USES) {
        if (prose.workflow !== rel) continue;
        for (const span of proseSpansOf(text, prose)) {
          if (span.names.length === 0) unread.push(`${rel}: goal span yields no name: ${span.line}`);
        }
      }
      for (const line of strayGoalLines(text)) {
        if (STRAY_GOAL_NOT_A_DELEGATION.some((row) => row.workflow === rel && row.line === line.trim())) continue;
        unread.push(`${rel}: goal line outside a <mode> / <session_params> block: ${line}`);
      }
    }
    assert.deepEqual(unread, []);
  });

  test('every gsd-* delegation whose prompt is a variable is bound by a BOUND_MODE_USES row (workflow, promptVar and agent) or listed in MODELESS_PROMPT_VARS', () => {
    const unbound = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      for (const d of parseDelegations(fs.readFileSync(file, 'utf8'))) {
        if (d.promptVar === null) continue;
        const binds = (row) => row.workflow === rel && row.promptVar === d.promptVar && row.agent === d.agent;
        if (!BOUND_MODE_USES.some(binds) && !MODELESS_PROMPT_VARS.some(binds)) {
          unbound.push(`${rel}: ${d.agent} gets prompt=${d.promptVar}, which no BOUND_MODE_USES row binds`);
        }
      }
    }
    assert.deepEqual(unbound, []);
  });

  test('every MODELESS_PROMPT_VARS row names a live delegation to an agent that defines no mode (full and compact)', () => {
    const stale = [];
    for (const row of MODELESS_PROMPT_VARS) {
      const text = readRepo(...row.workflow.split('/'));
      if (!parseDelegations(text).some((d) => d.promptVar === row.promptVar && d.agent === row.agent)) {
        stale.push(`${row.workflow}: no delegation to ${row.agent} with prompt=${row.promptVar}`);
      }
      if (!text.includes(row.anchor)) stale.push(`${row.workflow}: no "${row.anchor}"`);
      if (typeof row.why !== 'string' || row.why.trim() === '') stale.push(`${row.workflow}: ${row.promptVar} has no why`);
      for (const variant of agentVariants(row.agent)) {
        const modes = agentModes(variant);
        if (modes.length > 0) stale.push(`${path.relative(ROOT, variant)} defines ${modes.join(', ')}: bind prompt=${row.promptVar} in BOUND_MODE_USES`);
      }
    }
    assert.deepEqual(stale, []);
  });

  test('every `goal:` code span of a caller file, on any line, is a listed prose goal use or a classified non-delegation', () => {
    const unattributed = [];
    for (const file of callerFiles()) {
      const rel = path.relative(ROOT, file);
      const uses = PROSE_GOAL_USES.filter((row) => row.workflow === rel);
      const others = PROSE_GOAL_NOT_A_DELEGATION.filter((row) => row.workflow === rel);
      for (const span of proseGoalSpans(fs.readFileSync(file, 'utf8'))) {
        const listed = uses.some((row) => span.line.includes(row.phrase));
        if (!listed && !others.some((row) => classifies(row, span))) {
          unattributed.push(`${rel}: \`goal:\` span is in neither PROSE_GOAL_USES nor PROSE_GOAL_NOT_A_DELEGATION: ${span.line}`);
        }
      }
    }
    assert.deepEqual(unattributed, []);
  });

  test('every allowlist row says why no name is read from its line or span (no mode passed to an agent, or the modes are bound by another row)', () => {
    const missing = [...UNREAD_CHANNEL_ALLOWED, ...PROSE_GOAL_NOT_A_DELEGATION].filter(
      (row) => typeof row.why !== 'string' || row.why.trim() === '',
    );
    assert.deepEqual(missing, []);
  });

  test('every allowlist row is pinned: an UNREAD_CHANNEL_ALLOWED row has an anchor, a PROSE_GOAL_NOT_A_DELEGATION row its span names', () => {
    const unpinned = [
      ...UNREAD_CHANNEL_ALLOWED.filter((row) => typeof row.anchor !== 'string' || row.anchor === '').map((row) => `${row.workflow}: ${row.line}`),
      ...PROSE_GOAL_NOT_A_DELEGATION.filter((row) => !Array.isArray(row.names)).map((row) => `${row.workflow}: ${row.phrase}`),
    ];
    assert.deepEqual(unpinned, []);
  });

  test('the ingest workflow delegates to gsd-roadmapper in new-project-from-ingest mode', () => {
    const uses = parseModeUses(readRepo('gsd-core', 'workflows', 'ingest-docs.md'));
    assert.deepEqual(uses, [{ agent: 'gsd-roadmapper', mode: INGEST_MODE }]);
  });
});

describe('#6696 bound fenced prompt names', () => {
  const row = { workflow: 'fixture.md', anchor: 'Spawn with:', agent: 'gsd-debugger', modes: ['find_and_fix'] };
  const fixture = (body) => ['Spawn with:', '', '```markdown', body, '```', ''].join('\n');

  test('a fence naming only the row modes has no unlisted name', () => {
    assert.deepEqual(unlistedBoundNames(fixture('<mode>\ngoal: find_and_fix\n</mode>'), row), []);
  });

  test('an extra goal in the fence that the row does not list is reported', () => {
    const text = fixture('<mode>\ngoal: find_and_fix\ngoal: totally_undefined_goal\n</mode>');
    assert.deepEqual(unlistedBoundNames(text, row), ['totally_undefined_goal']);
  });

  test('an extra Mode line in the fence that the row does not list is reported', () => {
    const text = fixture('Mode: totally_undefined_mode\n<mode>\ngoal: find_and_fix\n</mode>');
    assert.deepEqual(unlistedBoundNames(text, row), ['totally_undefined_mode']);
  });
});

describe('#6696 delegation parser', () => {
  test('reads the Agent({...}) form', () => {
    const text = [
      'Delegate:',
      'Agent({',
      '  subagent_type: "gsd-x",',
      '  prompt: "',
      '    Mode: m',
      '  "',
      '})',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), [{ agent: 'gsd-x', mode: 'm' }]);
  });

  test('reads the Task(prompt=..., subagent_type=...) form', () => {
    const text = 'Task(prompt="Mode: m\\nRead the intel.", subagent_type="gsd-x", model="inherit")';
    assert.deepEqual(parseModeUses(text), [{ agent: 'gsd-x', mode: 'm' }]);
  });

  test('a delegation with no Mode line yields no mode; both delegations are reported', () => {
    const text = [
      'Agent({ subagent_type: "gsd-a", prompt: "Do the thing." })',
      'Agent({ subagent_type: "gsd-b", prompt: "Mode: other" })',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), [{ agent: 'gsd-b', mode: 'other' }]);
    assert.deepEqual(
      parseDelegations(text).map((d) => [d.agent, d.modes]),
      [['gsd-a', []], ['gsd-b', ['other']]],
    );
  });

  test('reads the bold **Mode:** <name> line as well as the plain one', () => {
    const text = 'Agent({ subagent_type: "gsd-x", prompt: "<ctx>\\n**Mode:** bold-mode\\n</ctx>\\nMode: plain-mode" })';
    assert.deepEqual(parseModeUses(text), [
      { agent: 'gsd-x', mode: 'bold-mode' },
      { agent: 'gsd-x', mode: 'plain-mode' },
    ]);
    assert.deepEqual(modeLines('**Mode:** Auto-generated\n**Mode:** {PR_MODE}\n**Mode:** {a/b/c}'), []);
  });

  test('a `{a | b | c}` choice placeholder yields every alternative as a mode', () => {
    assert.deepEqual(modeLines('**Mode:** {standard | revision}'), ['standard', 'revision']);
    assert.deepEqual(modeLines('  **Mode:** {standard | gap_closure | reviews}'), ['standard', 'gap_closure', 'reviews']);
    assert.deepEqual(modeLines('Mode: {one|two}'), ['one', 'two']);
  });

  test('a choice placeholder with a non-name alternative or no closing brace yields nothing', () => {
    assert.deepEqual(modeLines('**Mode:** {standard | Not A Name}'), []);
    assert.deepEqual(modeLines('**Mode:** {standard | revision'), []);
  });

  test('a `${cond ? \'a\' : \'b\'}` expression yields both quoted names', () => {
    assert.deepEqual(modeLines("**Mode:** ${VALIDATE_MODE ? 'quick-full' : 'quick'}"), ['quick-full', 'quick']);
  });

  test('an expression with an unquoted branch or a non-name string yields nothing', () => {
    assert.deepEqual(modeLines("**Mode:** ${C ? 'quick' : QUICK_ALT}"), []);
    assert.deepEqual(modeLines("**Mode:** ${C ? 'quick' : 'Not A Name'}"), []);
    assert.deepEqual(goalModes('<mode>\ngoal: {if d: find_a, else: find_b}\n</mode>'), []);
    assert.deepEqual(goalModes('<mode>\ngoal: {if d: "find_a", else: "find_b"}\n</mode>'), ['find_a', 'find_b']);
  });

  test('unreadChannelLines reports a channel line no reader turns into a name, in every spelling', () => {
    const unread = (line) => unreadChannelLines(line);
    assert.deepEqual(unread('Mode: ok-mode\n**Mode:** {a | b}\nMODE: merge'), []);
    for (const line of [
      'Mode: `ticked`',
      "Mode: 'quoted'",
      'Mode: Capitalised',
      '**Mode:** {a | Not Name}',
      '- Mode: bullet',
      '1. Mode: numbered',
      '2) Mode: numbered-paren',
      '> Mode: quoted-line',
      '>Mode: quoted-tight',
      '### Mode: heading',
      '> - Mode: nested-prefix',
      '- goal: bullet-goal',
      '**Mode**: outside-bold',
      '_Mode:_ italic',
      'mode: lowercase-outside-block',
      'goal: goal-outside-block',
      'MODE: {MODE}',
      'Mode:',
    ]) {
      assert.deepEqual(unread(line), [line], line);
    }
    assert.deepEqual(unread('Goal: prose\nthe mode: is prose\n**Chunked mode: a.**'), []);
    assert.deepEqual(unread('<doc_assignment>\nmode: fix\n</doc_assignment>\nmode: fix'), ['mode: fix']);
    assert.deepEqual(unread('<mode>\ngoal: `x`\n</mode>\n<session_params>\ngoal: find_it\n</session_params>'), ['goal: `x`']);
  });

  test('strayGoalLines reports a `goal:` line outside every goal block, not one inside', () => {
    assert.deepEqual(strayGoalLines('goal: a\n<mode>\ngoal: b\n</mode>\ngoal: c\n<session_params>\ngoal: d\n</session_params>'), ['goal: a', 'goal: c']);
    assert.deepEqual(strayGoalLines('the `goal: x` span\nGoal: prose'), []);
    assert.deepEqual(
      strayGoalLines('- goal: a\n1. goal: b\n> goal: c\n### goal: d\n<mode>\n- goal: e\n</mode>\n**goal: f**'),
      ['- goal: a', '1. goal: b', '> goal: c', '### goal: d'],
    );
  });

  test('fencedBlocks reads ``` and ~~~ blocks, a longer fence holds a shorter one, an unclosed block runs to the end', () => {
    const text = 'a\n```markdown\nMode: x\n```\nb\n~~~\nq\n~~~\n````\n```\nin\n```\n````\n  ```\nopen';
    assert.deepEqual(fencedBlocks(text), ['Mode: x', 'q', '```\nin\n```', 'open']);
    assert.deepEqual(fencedBlocks('no fence here\nMode: x'), []);
  });

  test('a delegation reports where its prompt literal sits, and null for a prompt variable', () => {
    const text = 'x Agent(subagent_type="gsd-a", prompt="Mode: m") y Agent(subagent_type="gsd-b", prompt=p)';
    const [a, b] = parseDelegations(text);
    assert.equal(text.slice(...a.promptRange), '"Mode: m"');
    assert.equal(b.promptRange, null);
  });

  test('channelSources reads a parsed prompt once, as its value, and the fence and prose around it as text', () => {
    const text = [
      '```',
      'Agent(',
      '  subagent_type="gsd-doc-writer",',
      '  prompt="<doc_assignment>',
      'mode: {create|update}',
      '</doc_assignment>"',
      ')',
      'Mode: Banner',
      '```',
      'prose',
      'Mode: Prose',
    ].join('\n');
    const sources = channelSources(text);
    assert.deepEqual(sources.map((source) => source.kind), ['prompt', 'fence', 'prose']);
    assert.deepEqual(unreadChannelLines(sources[0].text), []);
    assert.deepEqual(unreadChannelLines(sources[1].text), ['Mode: Banner']);
    assert.deepEqual(unreadChannelLines(sources[2].text), ['Mode: Prose']);
    assert.equal(channelSources('a\n```\nMode: x\n```\nMode: Y').at(-1).text, 'a\n\n\n\nMode: Y');
  });

  test('an allowlist row covers the region holding its anchor only: a second block repeating the line is not covered', () => {
    const row = { workflow: 'w.md', line: 'Mode: Banner', anchor: 'Done' };
    const text = ['```', 'Done', 'Mode: Banner', '```', '', '```', 'Mode: Banner', '```'].join('\n');
    const entries = unreadChannelEntriesOf(text);
    assert.deepEqual(entries.map((entry) => allowsUnreadLine(row, 'w.md', entry)), [true, false]);
    assert.equal(allowsUnreadLine(row, 'other.md', entries[0]), false);
  });

  test('an allowlist anchor binds the channel line within ANCHOR_WINDOW lines only: a copy of the line further from the anchor is not covered', () => {
    const row = { workflow: 'w.md', line: 'Mode: Banner', anchor: 'Done' };
    const gap = (n) => Array(n).fill('filler');
    const near = ['Done', ...gap(ANCHOR_WINDOW - 1), 'Mode: Banner'];
    const far = ['Done', ...gap(ANCHOR_WINDOW), 'Mode: Banner'];
    const verdict = (lines) => unreadChannelEntriesOf(lines.join('\n')).map((entry) => allowsUnreadLine(row, 'w.md', entry));
    assert.deepEqual(verdict(near), [true]);
    assert.deepEqual(verdict(far), [false]);
    assert.deepEqual(verdict([...near, ...gap(ANCHOR_WINDOW + 1), 'Mode: Banner']), [true, false]);
    assert.deepEqual(verdict(['Mode: Banner', ...gap(ANCHOR_WINDOW - 1), 'Done']), [true]);
    assert.deepEqual(verdict(['Done', ...gap(ANCHOR_WINDOW - 2), 'Mode: Banner']), [true]);
  });

  test('table-cell and HTML-comment spellings of a channel line are channel lines no reader reads', () => {
    for (const line of ['| Mode | zzz-mode |', '| Mode: zzz-mode |', '<!-- Mode: zzz-mode -->', '`Mode: zzz-mode`', '"Mode: zzz-mode"', '| `Mode: zzz-mode` |', '<!-- "Mode: zzz-mode" -->', '| Mode: zzz-mode | x |', '- | mode | zzz-mode |']) {
      assert.deepEqual(unreadChannelLines(line), [line], line);
    }
    assert.deepEqual(unreadChannelLines('Mode: zzz-mode\n**Mode:** zzz-mode'), []);
    assert.deepEqual(unreadChannelLines('| Field | Mode of travel |\n| Goal | x |'), []);
  });

  test('a variable prompt that no row binds is reported by its variable, not read as a literal', () => {
    const text = 'Agent(\n  subagent_type="gsd-planner",\n  prompt=f"Mode: zzz-mode"\n)';
    assert.deepEqual(parseDelegations(text).map((d) => [d.agent, d.promptVar]), [['gsd-planner', 'f']]);
    assert.equal(BOUND_MODE_USES.some((row) => row.promptVar === 'f'), false);
    assert.equal(MODELESS_PROMPT_VARS.some((row) => row.promptVar === 'f'), false);
  });

  test('a classified goal span is pinned to its names and to a line that names no gsd-* agent', () => {
    const row = { phrase: 'If `goal: a` ->', names: ['a'] };
    const verdicts = (line) => proseGoalSpans(line).map((span) => classifies(row, span));
    assert.deepEqual(verdicts('If `goal: a` -> go'), [true]);
    assert.deepEqual(verdicts('If `goal: a` -> go; then `goal: zzz`'), [true, false]);
    assert.deepEqual(verdicts('If `goal: a` -> go; spawn gsd-x with `goal: zzz`'), [false, false]);
  });

  test('a forwarded goal is credited to the agent the forwarding row names', () => {
    const forwarded = allModeUses().filter((u) => u.agent === 'gsd-debugger' && u.workflow === FORWARDED_GOAL_USES[0].workflow);
    assert.deepEqual(
      [...new Set(forwarded.map((u) => u.mode))].sort(),
      ['find_and_fix', 'find_root_cause_only'],
    );
  });

  test('a preservation_mode line in a <doc_assignment> block is a channel line too', () => {
    assert.deepEqual(unreadChannelLines('<doc_assignment>\npreservation_mode: {preserve|null}\n</doc_assignment>'), []);
    assert.deepEqual(
      unreadChannelLines('<doc_assignment>\npreservation_mode: {preserve|Zzz}\n</doc_assignment>'),
      ['preservation_mode: {preserve|Zzz}'],
    );
  });

  test('proseGoalSpans reads every `goal:` span whatever the verb, and a span with no name yields none', () => {
    const text = [
      '1 → spawn continuation with `goal: fix_it` now',
      'the `goal: other` field',
      'Spawn with `goal: Bad Name`',
      'launch it with `goal: a_b` and `goal: c_d`',
      'the `goal:` field of ROADMAP.md',
      'no span here',
    ].join('\n');
    assert.deepEqual(proseGoalSpans(text), [
      { line: '1 → spawn continuation with `goal: fix_it` now', names: ['fix_it'] },
      { line: 'the `goal: other` field', names: ['other'] },
      { line: 'Spawn with `goal: Bad Name`', names: [] },
      { line: 'launch it with `goal: a_b` and `goal: c_d`', names: ['a_b'] },
      { line: 'launch it with `goal: a_b` and `goal: c_d`', names: ['c_d'] },
      { line: 'the `goal:` field of ROADMAP.md', names: [] },
    ]);
  });

  test('a delegation whose prompt is a variable reports that variable as promptVar', () => {
    const text = [
      'Agent(\n  prompt=revision_prompt,\n  subagent_type="gsd-planner")',
      'Agent(prompt=filled_debug_prompt + "\\n\\nx", subagent_type="gsd-debugger")',
      'Agent({ subagent_type: "gsd-x", prompt: "Mode: m" })',
    ].join('\n');
    assert.deepEqual(
      parseDelegations(text).map((d) => [d.agent, d.promptVar]),
      [['gsd-planner', 'revision_prompt'], ['gsd-debugger', 'filled_debug_prompt'], ['gsd-x', null]],
    );
  });

  test('a choice placeholder inside a delegation prompt is attributed to that agent', () => {
    const text = 'Agent({ subagent_type: "gsd-x", prompt: "<ctx>\\n**Mode:** {standard | reviews}\\n</ctx>" })';
    assert.deepEqual(parseModeUses(text), [
      { agent: 'gsd-x', mode: 'standard' },
      { agent: 'gsd-x', mode: 'reviews' },
    ]);
  });

  test('a choice whose first name is `if` is not read as a condition', () => {
    assert.deepEqual(modeLines('**Mode:** {if | a}'), ['if', 'a']);
    assert.deepEqual(modeLines('**Mode:** {if|a}'), ['if', 'a']);
  });

  test('property: a choice placeholder of any kebab-case names yields exactly those names, in order', () => {
    const modeName = fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/);
    fc.assert(
      fc.property(fc.array(modeName, { minLength: 2, maxLength: 5 }), (names) => {
        assert.deepEqual(modeLines(`**Mode:** {${names.join(' | ')}}`), names);
      }),
      { numRuns: 100 },
    );
  });

  test('an unescaped double quote inside the prompt ends it there (the #6696 ingest-docs shape)', () => {
    const text = 'Agent({ subagent_type: "gsd-x", prompt: "Mode: m\\nwith "marker" in the Outcome\\n<required_reading>r</required_reading>" })';
    const [delegation] = parseDelegations(text);
    assert.deepEqual(delegation.modes, ['m']);
    assert.equal(delegation.prompt.includes('<required_reading>'), false);
  });

  test('reads `mode:` inside a <doc_assignment> block (the gsd-doc-writer channel), with {a|b} expansion', () => {
    const text = [
      'Agent({ subagent_type: "gsd-doc-writer", prompt: "<doc_assignment>\\ntype: readme\\nmode: {create|update|supplement}\\npreservation_mode: {preserve|supplement}\\n</doc_assignment>\\nmode: outside" })',
      'Task(prompt="<doc_assignment>\\nmode: fix\\n</doc_assignment>", subagent_type="gsd-doc-writer")',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), [
      { agent: 'gsd-doc-writer', mode: 'create' },
      { agent: 'gsd-doc-writer', mode: 'update' },
      { agent: 'gsd-doc-writer', mode: 'supplement' },
      { agent: 'gsd-doc-writer', mode: 'fix' },
    ]);
    assert.deepEqual(docAssignmentModes('mode: loose\n<doc_assignment>\nmode: a\n</doc_assignment>\nmode: b'), ['a']);
  });

  test('reads `goal:` inside a <mode> or <session_params> block (the debug-session channel), with {if} expansion', () => {
    const text = [
      'Agent({ subagent_type: "gsd-debug-session-manager", prompt: "<session_params>\\nslug: s\\ngoal: {if d: \\"root_a\\", else: \\"fix_b\\"}\\n</session_params>\\ngoal: outside" })',
      'Task(prompt="<mode>\\nsymptoms_prefilled: true\\ngoal: {goal}\\ngoal: fix_b\\n</mode>", subagent_type="gsd-debugger")',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), [
      { agent: 'gsd-debug-session-manager', mode: 'root_a' },
      { agent: 'gsd-debug-session-manager', mode: 'fix_b' },
      { agent: 'gsd-debugger', mode: 'fix_b' },
    ]);
    assert.deepEqual(goalModes('goal: loose\n<mode>\ngoal: a\n</mode>\ngoal: b'), ['a']);
  });

  test('goalDefinitions reads the `**goal: x**` heading and the `- `goal` — `a` | `b`` input bullet, not prose', () => {
    const text = '**goal: find_it**\n**goal: fix_it** (default)\n- `goal` — `find_it` | `fix_it`\n- `slug` — `x`\nspawn with `goal: fix_it` here';
    assert.deepEqual(goalDefinitions(text), ['find_it', 'fix_it', 'find_it', 'fix_it']);
  });

  test('a Mode line in a block the agent selector does not read is reported (fail-first fixture)', () => {
    const agent = '<modes>\n\nA `**Mode:** <name>` line in `<planning_context>` or `<revision_context>` selects a block.\n\n</modes>';
    const inWrongBlock = '<verification_context>\n**Mode:** standard\n</verification_context>';
    const inRightBlock = '<planning_context>\n**Mode:** standard\n</planning_context>';
    const inSecondBlock = '<downstream_consumer>\nx\n</downstream_consumer>\n<revision_context>\n**Mode:** revision\n</revision_context>';
    assert.deepEqual(selectorTags(agent), ['planning_context', 'revision_context']);
    assert.deepEqual(misplacedModeLines('w', 'gsd-planner', inWrongBlock, agent), [
      'w: "**Mode:** standard" sits in <verification_context>, gsd-planner reads <planning_context> or <revision_context>',
    ]);
    assert.deepEqual(misplacedModeLines('w', 'gsd-planner', inRightBlock, agent), []);
    assert.deepEqual(misplacedModeLines('w', 'gsd-planner', inSecondBlock, agent), []);
    assert.equal(misplacedModeLines('w', 'gsd-planner', '**Mode:** standard', agent).length, 1);
  });

  test('a selector that names no block reads a Mode line outside every block only; an agent with no selector sentence is reported', () => {
    const open = '<modes>\n\nThe prompt may open with a `Mode: <name>` line.\n\n</modes>';
    assert.deepEqual(selectorTags(open), []);
    assert.deepEqual(misplacedModeLines('w', 'a', 'Mode: x\n<context>\nbody\n</context>', open), []);
    assert.equal(misplacedModeLines('w', 'a', '<context>\nMode: x\n</context>', open).length, 1);
    assert.equal(selectorTags('no modes section'), null);
    assert.equal(selectorTags('<modes>\nno label here\n</modes>'), null);
    assert.equal(misplacedModeLines('w', 'a', 'Mode: x', 'no modes section').length, 1);
  });

  test('modeLineTags reports the innermost block, ignores inline tags and closing tags pop to their opener', () => {
    const prompt = '<a>\n<b>\nMode: one\n</b>\nMode: two\n</a>\nMode: three\nsee <c> inline\nMode: four';
    assert.deepEqual(modeLineTags(prompt).map((e) => [e.names[0], e.tag]), [['one', 'b'], ['two', 'a'], ['three', null], ['four', null]]);
  });

  test('a Mode line inside a hyphenated, attributed or uppercase block is reported under an open ([]) selector (fail-first fixture)', () => {
    const open = '<modes>\n\nThe prompt may open with a `Mode: <name>` line.\n\n</modes>';
    const rows = [
      ['hyphenated', '<files-to-read>\nMode: x\n</files-to-read>', 'files-to-read'],
      ['attributed', '<context kind="x">\nMode: x\n</context>', 'context'],
      ['uppercase', '<Context>\nMode: x\n</Context>', 'Context'],
    ];
    for (const [label, prompt, tag] of rows) {
      assert.deepEqual(modeLineTags(prompt).map((e) => e.tag), [tag], label);
      assert.equal(misplacedModeLines('w', 'a', prompt, open).length, 1, label);
    }
    assert.deepEqual(modeLineTags('<files-to-read>\nx\n</files-to-read>\nMode: x\n<br/>\n<hr class="a"/>\nMode: y').map((e) => e.tag), [null, null]);
  });

  test('selectorTags reads the same tag grammar modeLineTags does: a hyphenated, attributed or upper-case selector span is a block name (fail-first fixture)', () => {
    const hyphenated = '<modes>\n\nA `**Mode:** <name>` line in `<files-to-read>` selects a block.\n\n</modes>';
    assert.deepEqual(selectorTags(hyphenated), ['files-to-read']);
    assert.deepEqual(misplacedModeLines('w', 'a', '<files-to-read>\n**Mode:** x\n</files-to-read>', hyphenated), []);
    assert.equal(misplacedModeLines('w', 'a', '<other>\n**Mode:** x\n</other>', hyphenated).length, 1);
    const upper = '<modes>\n\nA `Mode: <name>` line in `<Context>` or `<a_b-c>` selects a block.\n\n</modes>';
    assert.deepEqual(selectorTags(upper), ['Context', 'a_b-c']);
    // A closing tag or a self-closing tag in backticks is no block name.
    assert.deepEqual(selectorTags('<modes>\n\nA `Mode: x` line, not `</context>` or `<br/>`.\n\n</modes>'), []);
  });

  test('modeLineTags opens or closes a block only on a line that is the tag alone, and reads no tag inside a fence of the prompt (fail-first fixture)', () => {
    const prose = '<planning_context> is described below\nMode: one';
    assert.deepEqual(modeLineTags(prose).map((e) => e.tag), [null]);
    const fenced = 'Mode: one\n```xml\n<planning_context>\n```\nMode: two';
    assert.deepEqual(modeLineTags(fenced).map((e) => [e.names[0], e.tag]), [['one', null], ['two', null]]);
    const real = '<planning_context>\n```\nexample </planning_context>\n<x>\n```\nMode: one\n</planning_context>';
    assert.deepEqual(modeLineTags(real).map((e) => e.tag), ['planning_context']);
    // A bound prompt opens with the fence that introduced it: that wrapper is not an inner fence.
    assert.deepEqual(modeLineTags('```markdown\n<planning_context>\nMode: one\n</planning_context>').map((e) => e.tag), ['planning_context']);
  });

  test('a goal passed to gsd-debugger that it does not define is reported (fail-first fixture)', () => {
    const agent = '**goal: find_and_fix** (default)';
    const caller = 'Task(prompt="<mode>\\ngoal: find_root_cause_only\\n</mode>", subagent_type="gsd-debugger")';
    const defined = definedModes(agent);
    assert.deepEqual(parseModeUses(caller).filter((u) => !defined.includes(u.mode)), [{ agent: 'gsd-debugger', mode: 'find_root_cause_only' }]);
  });

  test('definedModes reads both <mode name="x"> and the <x_mode> block form, not closing tags or prose', () => {
    const text = '<mode name="a">x</mode>\n<create_mode>\nbody\n</create_mode>\n<fix_mode>y</fix_mode>\nthe preservation_mode> field and a_mode> without opener';
    assert.deepEqual(definedModes(text).sort(), ['a', 'create', 'fix']);
  });

  test('a delegation passing a mode the agent does not define is reported (fail-first fixture, doc_assignment form)', () => {
    const agent = '<create_mode>c</create_mode>\n<update_mode>u</update_mode>';
    const caller = 'Agent({ subagent_type: "gsd-doc-writer", prompt: "<doc_assignment>\\nmode: {create|regenerate}\\n</doc_assignment>" })';
    const defined = definedModes(agent);
    const undefinedUses = parseModeUses(caller).filter((u) => !defined.includes(u.mode));
    assert.deepEqual(undefinedUses, [{ agent: 'gsd-doc-writer', mode: 'regenerate' }]);
  });

  test('reads the line-leading uppercase `MODE:` label and the `- `MODE` — `a` or `b`` input bullet', () => {
    assert.deepEqual(upperModeLines('CONFLICTS_PATH: p\nMODE: merge\n  MODE: {MODE}\nMode: no\nXMODE: no'), ['merge']);
    const agent = '- `INTEL_DIR` — where\n- `MODE` — `new` or `merge`. Not `prose`\n- `mode` — `create`';
    assert.deepEqual(fieldDefinitions(agent, 'MODE'), ['new', 'merge']);
    assert.deepEqual(definedModes(agent), ['new', 'merge']);
  });

  test('flagChoices reads the first `--flag a|b` span and nothing for prose or a non-name alternative', () => {
    assert.deepEqual(flagChoices('- `--mode new|merge` → `MODE` (default: auto-detect)', '--mode'), ['new', 'merge']);
    assert.deepEqual(flagChoices('- `--mode New Thing|x`', '--mode'), []);
    assert.deepEqual(flagChoices('no flag here', '--mode'), []);
    assert.deepEqual(flagChoices('- `--mode new|merge', '--mode'), []);
  });

  test('a MODE value the synthesizer-style agent does not define is reported (fail-first fixture, MODE channel)', () => {
    const agent = '- `MODE` — `new` or `merge`';
    const caller = ['- `--mode new|merge|rebase`', 'Agent({ subagent_type: "gsd-doc-synthesizer", prompt: "MODE: {MODE}" })'].join('\n');
    assert.deepEqual(parseDelegations(caller).map((d) => d.modes), [[]]);
    assert.deepEqual(flagChoices(caller, '--mode').filter((m) => !definedModes(agent).includes(m)), ['rebase']);
  });

  test('reads the bold `**Chunked mode: <name>.**` label, not a status line or a `**Mode:**` line', () => {
    assert.deepEqual(chunkedModeLines('  **Chunked mode: outline-only.**\n**Chunked mode: single-plan.**\n**Mode:** x'), ['outline-only', 'single-plan']);
    assert.deepEqual(chunkedModeLines('◆ Chunked mode: spawning outline planner...\nChunked mode splits'), []);
    const text = 'Agent(\n  prompt="{ctx}\\n\\n  **Chunked mode: outline-only.**\\n  Write only X",\n  subagent_type="gsd-planner")';
    assert.deepEqual(parseModeUses(text), [{ agent: 'gsd-planner', mode: 'outline-only' }]);
  });

  test('referenceModes reads `### name` headings under `## Modes` only; referencedFiles reads references/<file>.md', () => {
    const ref = '# T\n### outside\n## Modes\n### outline-only\n```markdown\n## DONE\n### in-fence\n```\n### single-plan\n## Resume\n### not-a-mode';
    assert.deepEqual(referenceModes(ref), ['outline-only', 'single-plan']);
    assert.deepEqual(
      referencedFiles('See @~/.claude/gsd-core/references/planner-chunked.md for it. Also `gsd-core/references/a-b.md`, references/x.md.'),
      ['planner-chunked.md', 'a-b.md', 'x.md'],
    );
  });

  test('loadedModes adds the modes of an existing referenced file and ignores a missing one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-ref-'));
    try {
      fs.writeFileSync(path.join(dir, 'planner-chunked.md'), '## Modes\n### outline-only\n');
      const agent = '<mode name="a">x</mode>\nSee references/planner-chunked.md and references/missing.md.';
      assert.deepEqual(loadedModes(agent, dir), ['a', 'outline-only']);
    } finally {
      cleanup(dir);
    }
  });

  test('docAssignmentFieldValues reads a field inside the block only, with {a|b} expansion', () => {
    const text = 'preservation_mode: x\n<doc_assignment>\nmode: create\npreservation_mode: {preserve|null}\n</doc_assignment>';
    assert.deepEqual(docAssignmentFieldValues(text, 'preservation_mode'), ['preserve', 'null']);
    const agent = '- `preservation_mode`: (hand-written) one of `preserve`, `null`. `supplement` goes with mode.';
    assert.deepEqual(fieldDefinitions(agent, 'preservation_mode'), ['preserve', 'null']);
  });

  test('a Mode line outside any delegation (display banner) is ignored', () => {
    const text = [
      'Display: `Mode: Interactive (discuss inline)`',
      'Mode: standalone',
      'Mode:    {PR_MODE}  (planning.pr_strict={PR_STRICT})',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), []);
  });

  test('two Mode lines in one prompt are both reported', () => {
    const text = 'Agent({ subagent_type: "gsd-x", prompt: "Mode: one\\nMode: two" })';
    assert.deepEqual(parseModeUses(text), [
      { agent: 'gsd-x', mode: 'one' },
      { agent: 'gsd-x', mode: 'two' },
    ]);
  });

  test('braces, parens and quotes inside the prompt do not end the delegation early', () => {
    const text = [
      'Agent({',
      '  subagent_type: "gsd-x",',
      '  prompt: "Say \\"hi\\" {a: (b} ] then',
      "    Mode: deep-mode",
      '    it\'s fine"',
      '})',
      'Agent({ subagent_type: "gsd-y", prompt: "Mode: after" })',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), [
      { agent: 'gsd-x', mode: 'deep-mode' },
      { agent: 'gsd-y', mode: 'after' },
    ]);
  });

  test('an unterminated call does not hide a later delegation', () => {
    const text = [
      'Agent({ subagent_type: "gsd-a", prompt: "Mode: lost',
      'Agent({ subagent_type: "gsd-b", prompt: "Mode: found" })',
    ].join('\n');
    assert.ok(parseModeUses(text).some((u) => u.agent === 'gsd-b' && u.mode === 'found'));
  });

  test('a dynamic or non-gsd subagent_type is ignored', () => {
    const text = [
      'Agent(subagent_type=ref.agent, prompt="Mode: m")',
      'Agent({ subagent_type: "general-purpose", prompt: "Mode: m" })',
    ].join('\n');
    assert.deepEqual(parseModeUses(text), []);
  });

  test('property: any kebab-case mode in a generated delegation is found, in both call forms', () => {
    const modeName = fc
      .stringMatching(/^[a-z][a-z0-9-]{0,20}$/)
      .filter((s) => !s.endsWith('-'));
    // The delimiter `"` is escaped before embedding, as a real prompt must; `'`
    // and a backtick stay unescaped inside the string, as prompts write them.
    const filler = fc.stringMatching(/^[A-Za-z0-9 .,{}()[\]"'`]{0,30}$/);
    fc.assert(
      fc.property(modeName, filler, filler, (mode, before, after) => {
        const prompt = JSON.stringify(`${before}\nMode: ${mode}\n${after}`).slice(1, -1);
        const objectForm = `Agent({ subagent_type: "gsd-x", prompt: "${prompt}" })`;
        const kwargForm = `Task(prompt="${prompt}", subagent_type="gsd-x")`;
        assert.deepEqual(parseModeUses(objectForm), [{ agent: 'gsd-x', mode }]);
        assert.deepEqual(parseModeUses(kwargForm), [{ agent: 'gsd-x', mode }]);
      }),
      { numRuns: 100 },
    );
  });
});

describe('#6696 roadmapper new-project-from-ingest mode contract', () => {
  const INPUTS = [
    '{intel_dir}/SYNTHESIS.md',
    '{intel_dir}/decisions.md',
    '{intel_dir}/requirements.md',
    '{intel_dir}/constraints.md',
    '{intel_dir}/context.md',
    '{conflicts_path}',
    '{codebase_dir}',
  ];
  const OUTPUTS = ['{project_path}', '{requirements_path}', '{roadmap_path}', '{state_path}'];

  for (const variant of ['gsd-roadmapper.md', 'gsd-roadmapper.compact.md']) {
    test(`${variant}: the mode block names its inputs, outputs and both templates`, () => {
      const block = modeBlock(readRepo('agents', variant), INGEST_MODE);
      assert.notEqual(block, '', `${variant} must define <mode name="${INGEST_MODE}">`);
      for (const token of [...INPUTS, ...OUTPUTS]) {
        assert.ok(block.includes(token), `${variant} mode block must name ${token}`);
      }
      assert.ok(block.includes('~/.claude/gsd-core/templates/project.md'));
      assert.ok(block.includes('~/.claude/gsd-core/templates/requirements.md'));
    });
  }

  test('the ingest workflow prompt names the same inputs and outputs as the mode block', () => {
    const delegations = parseDelegations(readRepo('gsd-core', 'workflows', 'ingest-docs.md'));
    const ingest = delegations.find((d) => d.modes.includes(INGEST_MODE));
    assert.ok(ingest, 'ingest-docs.md must delegate with the ingest mode');
    const block = modeBlock(readRepo('agents', 'gsd-roadmapper.md'), INGEST_MODE);
    assert.deepEqual(placeholderTokens(ingest.prompt), placeholderTokens(block));
    assert.deepEqual(placeholderTokens(ingest.prompt), [...INPUTS, ...OUTPUTS].sort());
  });

  test('the ingest workflow prompt loads both templates as required reading', () => {
    const ingest = parseDelegations(readRepo('gsd-core', 'workflows', 'ingest-docs.md')).find((d) =>
      d.modes.includes(INGEST_MODE),
    );
    assert.ok(ingest.prompt.includes('<required_reading>'));
    assert.ok(ingest.prompt.includes('~/.claude/gsd-core/templates/project.md'));
    assert.ok(ingest.prompt.includes('~/.claude/gsd-core/templates/requirements.md'));
  });

  test('new-project and new-milestone roadmapper delegations carry no Mode line (default flow)', () => {
    for (const workflow of ['new-project.md', 'new-milestone.md']) {
      const roadmapper = parseDelegations(readRepo('gsd-core', 'workflows', workflow)).filter(
        (d) => d.agent === 'gsd-roadmapper',
      );
      assert.ok(roadmapper.length >= 1, `${workflow} must delegate to gsd-roadmapper`);
      for (const d of roadmapper) assert.deepEqual(d.modes, [], `${workflow} must not pass a Mode line`);
    }
  });

  test('the pi package-agents roadmapper copy defines the ingest mode (generated copy in sync)', () => {
    const pi = readRepo('pi', 'package-agents', 'gsd-roadmapper.md');
    assert.ok(definedModes(pi).includes(INGEST_MODE));
  });
});
