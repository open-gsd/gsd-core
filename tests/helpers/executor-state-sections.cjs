'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

/**
 * #6388: the STATE.md section-read block plan execution ships once, in
 * gsd-core/references/executor-state-sections.md, as the real-bash integration test reads it.
 * What the Markdown must say around it (the include sites, the rules, the spawn prompts) is the
 * `executor-state-sections` text contract in scripts/static-checks/text-contracts/.
 */

/** The reference that holds the block. */
const REFERENCE_PATH = 'gsd-core/references/executor-state-sections.md';

/** The block's first line: its opening comment. */
const BLOCK_START = '# #6388: load only the STATE.md sections execution uses (Current Position, Decisions, Blockers), never the whole file.';
/** The block's last line: the continuation of its printf. */
const BLOCK_END_PREFIX = '  "$STATE_STATUS" ';

/**
 * The read block as shipped: from its opening comment through the line that ends its printf.
 * Returns null when the file does not carry exactly one such block.
 */
function stateSectionBlock(content) {
  const lines = content.split('\n');
  const starts = lines.flatMap((l, i) => (l === BLOCK_START ? [i] : []));
  if (starts.length !== 1) return null;
  const end = lines.findIndex((l, i) => i > starts[0] && l.startsWith(BLOCK_END_PREFIX));
  if (end === -1) return null;
  return lines.slice(starts[0], end + 1).join('\n');
}

/** The workstream line as a spawn prompt carries it, before the orchestrator substitutes {GSD_WS} (#6388). */
const WORKSTREAM_LINE = '<workstream>GSD_WS="{GSD_WS}"</workstream>';

/** Where executor spawn routes live. */
const SCAN_ROOTS = ['gsd-core/workflows', 'gsd-core/references', 'capabilities'];

/** An Agent() call, however it is spaced: `Agent(`, `Agent (`. Each one is a call of its own. */
const AGENT_CALL_RE = /\bAgent\s*\(/g;
/** The executor type an Agent() call names: either quote style, any spacing around `=` or `:`. */
const EXECUTOR_TYPE_RE = /\bsubagent_type\s*[=:]\s*(["'])(?:gsd-executor|\{EXECUTOR_TYPE\})\1/i;
/**
 * A spawn that is not an Agent() call: the executor type named outside one (another call form), a
 * Workflow agent() brief, a prose instruction to spawn one, or a process-spawn prompt that makes the
 * child "the gsd-executor agent". Outside a fence, the same text inside `inline code` is a mention.
 */
const OTHER_SPAWN_RE = /\bsubagent_type\s*[=:]\s*(["'])(?:gsd-executor|\{EXECUTOR_TYPE\})\1|\bagentType\s*[=:]\s*(["'])gsd-executor\2|\bspawn\s+gsd-executor\b|You are the gsd-executor agent/gi;
/** Where an Agent() call's prompt argument starts. */
const PROMPT_ARG_RE = /\bprompt\s*[=:]\s*/;
/** Where it ends: the call's next argument (comma- or line-separated), or the call's own end. */
const NEXT_ARG_RE = /[,\n]\s*(?:subagent_type|description|model|isolation|run_in_background|name|mode|cwd|team_name)\s*[=:]|\n\s*\{harnessFlag\}/;

/**
 * Matches that are not a spawn route of their own, each with the reason. Keyed by file and a text the
 * matched call or prose holds, never by line number. A key that no longer matches anything is stale.
 */
const NOT_A_ROUTE = [
  { file: 'gsd-core/workflows/execute-phase.md', text: 'Agent(subagent_type="gsd-executor", ...)` — backgrounded by default', reason: 'the runtime note naming the Claude Code spawn API; the spawn itself is the Agent() call in step 3' },
  { file: 'gsd-core/workflows/execute-phase.md', text: 'you MUST spawn gsd-executor agents', reason: 'the runtime rule that execution must spawn executors; the spawn itself is the Agent() call in step 3' },
  { file: 'gsd-core/workflows/quick.md', text: 'Spawn gsd-executor with plan reference:', reason: 'the lead-in to the Agent() block right below it, which is the route' },
  { file: 'gsd-core/workflows/audit-fix.md', text: 'Fix finding {ID}', reason: 'audit-fix is not workstream-scoped: it parses no --ws and runs its own queries unscoped, so it has no --ws to forward, and its executor resolves scope as the orchestrator does; it fixes an audit finding, so no plan or STATE.md @-reference is involved' },
];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, out);
    else if (entry.name.endsWith('.md')) out.push(abs);
  }
  return out;
}

/** The text with every `inline code` span blanked to spaces, so positions still line up. */
function blankInlineCode(text) {
  let out = '';
  let open = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '`') { if (open === -1) out += text[i]; continue; }
    if (open === -1) { open = i; continue; }
    out += ' '.repeat(i - open + 1);
    open = -1;
  }
  return open === -1 ? out : out + text.slice(open);
}

function positions(re, text) {
  re.lastIndex = 0;
  const found = [];
  for (let m = re.exec(text); m; m = re.exec(text)) found.push(m.index);
  return found;
}

/**
 * The spawns in one container (a fenced block, or one line outside a fence), each with the text its
 * workstream line must sit in. An Agent() call runs to the next Agent() call or spawn in the
 * container, and the text checked is its own prompt argument. Any other spawn runs to the next one;
 * the container's first spawn also takes in the text before it (a prompt template opens with the
 * line, above "You are the gsd-executor agent").
 */
function containerSpawns(text, inFence) {
  const calls = positions(AGENT_CALL_RE, text);
  const nextIn = (list, pos) => list.find((b) => b > pos) ?? text.length;
  // An Agent() call names the executor type somewhere before the next call.
  const executorCalls = calls.filter((pos) => EXECUTOR_TYPE_RE.test(text.slice(pos, nextIn(calls, pos))));
  // A spawn of another form inside an executor Agent() call (its subagent_type, its prompt) is that call.
  const others = positions(OTHER_SPAWN_RE, inFence ? text : blankInlineCode(text))
    .filter((pos) => !executorCalls.some((c) => c < pos && pos < nextIn(calls, c)));
  const bounds = [...calls, ...others].sort((a, b) => a - b);
  const spawns = executorCalls.map((pos) => {
    const call = text.slice(pos, nextIn(bounds, pos));
    const arg = PROMPT_ARG_RE.exec(call);
    let prompt = '';
    if (arg) {
      const rest = call.slice(arg.index + arg[0].length);
      const next = NEXT_ARG_RE.exec(rest);
      prompt = next ? rest.slice(0, next.index) : rest;
    }
    return { pos, context: call, prompt };
  });
  for (const pos of others) {
    const segment = text.slice(bounds[0] === pos ? 0 : pos, nextIn(bounds, pos));
    spawns.push({ pos, context: segment, prompt: segment });
  }
  return spawns.sort((a, b) => a.pos - b.pos);
}

/**
 * The gsd-executor spawn sites in one Markdown file's content: `{ file, line, text, context, exempt }`,
 * one per spawn. `text` is what must carry the workstream line: an Agent() call's own prompt argument,
 * or a prose or prompt-template spawn's own span. `context` is the whole call or span, which
 * NOT_A_ROUTE keys match against.
 */
function spawnSitesIn(file, content) {
  const lines = splitLines(content);
  const containers = [];
  let fenceStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      if (fenceStart === -1) { fenceStart = i; continue; }
      containers.push({ start: fenceStart, text: lines.slice(fenceStart, i + 1).join('\n'), inFence: true });
      fenceStart = -1;
      continue;
    }
    if (fenceStart === -1) containers.push({ start: i, text: lines[i], inFence: false });
  }
  const sites = [];
  for (const { start, text, inFence } of containers) {
    for (const spawn of containerSpawns(text, inFence)) {
      const line = start + 1 + text.slice(0, spawn.pos).split('\n').length - 1;
      const rule = NOT_A_ROUTE.find((r) => r.file === file && spawn.context.includes(r.text));
      sites.push({ file, line, text: spawn.prompt, context: spawn.context, exempt: rule ? rule.reason : null });
    }
  }
  return sites;
}

/** Every gsd-executor spawn site under SCAN_ROOTS (see spawnSitesIn). */
function executorSpawnSites(root) {
  const sites = [];
  for (const scan of SCAN_ROOTS) {
    const base = path.join(root, scan);
    if (!fs.existsSync(base)) continue;
    for (const abs of walk(base, []).sort()) {
      const file = path.relative(root, abs).split(path.sep).join('/');
      sites.push(...spawnSitesIn(file, fs.readFileSync(abs, 'utf8')));
    }
  }
  return sites;
}

/**
 * What a spawned executor runs from its prompt: the site's one workstream line with {GSD_WS}
 * substituted by the orchestrator's own GSD_WS value (`--ws <name>`, or empty), as the shell
 * assignment the line carries. Returns null when the site does not carry exactly one such line.
 */
function spawnPromptBinding(text, gsdWs) {
  if (text.split(WORKSTREAM_LINE).length !== 2) return null;
  if (gsdWs.includes('"')) return null;
  // The tag's content, with the orchestrator's value in place of {GSD_WS}.
  const open = '<workstream>';
  const close = '</workstream>';
  return WORKSTREAM_LINE.split('{GSD_WS}').join(gsdWs).slice(open.length, -close.length);
}

module.exports = { REFERENCE_PATH, stateSectionBlock, WORKSTREAM_LINE, NOT_A_ROUTE, executorSpawnSites, spawnPromptBinding };
