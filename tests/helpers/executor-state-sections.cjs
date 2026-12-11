'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

/**
 * #6388: the STATE.md section-read block plan execution ships once, in
 * gsd-core/references/executor-state-sections.md, as the real-bash integration test reads it.
 * What the Markdown must say around it (the include sites, the rules, the spawn prompts) is the
 * `executor-state-sections` text contract in scripts/static-checks/text-contracts/.
 *
 * Spawn-route discovery (executorSpawnSites) parses each Agent() / Task() call to its closing paren
 * and checks the workstream line inside the call's own prompt argument. Known limits, accepted
 * because no workflow writes these forms today:
 * - A multi-line prompt block (an opening quote that ends its line) closes at the first later line
 *   that starts with that quote, so a prompt line starting with that quote would end it early.
 * - `${…}` inside a single-line template literal is not tracked: a backtick inside it ends the string.
 * - Only `# ` comments are skipped inside a call; `//` comments are read as code.
 * - The line must appear verbatim: written with escaped quotes (`\"`) inside a string, it is not found.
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

/** An Agent() or Task() call, however it is spaced: `Agent(`, `Task (`. */
const CALL_RE = /\b(?:Agent|Task)\s*\(/g;
/** A call argument that names the executor type: either quote style, any spacing around `=` or `:`. */
const EXECUTOR_TYPE_ARG_RE = /^subagent_type\s*[=:]\s*(["'])(?:gsd-executor|\{EXECUTOR_TYPE\})\1/i;
/** A call argument's key and the `=` or `:` after it. */
const ARG_KEY_RE = /^(\w+)\s*[=:]\s*/;
/** A prose call with no prompt argument, whose prompt the prose gives right after it: `) with prompt: …`. */
const PROSE_PROMPT_RE = /^[^\S\n]{0,4}(?:with[^\S\n]{1,4})?prompt[^\S\n]{0,4}:/;
/**
 * A spawn that is not an Agent() call: the executor type named outside one (another call form), a
 * Workflow agent() brief, a prose instruction to spawn one, or a process-spawn prompt that makes the
 * child "the gsd-executor agent". Outside a fence, the same text inside `inline code` is a mention.
 */
const OTHER_SPAWN_RE = /\bsubagent_type\s*[=:]\s*(["'])(?:gsd-executor|\{EXECUTOR_TYPE\})\1|\bagentType\s*[=:]\s*(["'])gsd-executor\2|\bspawn\s+gsd-executor\b|You are the gsd-executor agent/gi;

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
 * Where the string literal opened by the quote at `i` ends (the index of its closing quote), or -1 when
 * the quote opens no string (an apostrophe in prose). A triple quote runs to the matching triple. A
 * quote that ends its line opens a multi-line prompt block, the form the workflows write prompts in:
 * it runs to the first later line that starts with the same quote (`"`, `",`, `")`), and quotes inside
 * it are prompt text. Any other string ends at the next unescaped same quote on its line.
 */
function stringEnd(text, i) {
  const q = text[i];
  if (text.startsWith(q.repeat(3), i)) {
    const close = text.indexOf(q.repeat(3), i + 3);
    return close === -1 ? -1 : close + 2;
  }
  const eol = text.indexOf('\n', i);
  const lineEnd = eol === -1 ? text.length : eol;
  if (text.slice(i + 1, lineEnd).trim() === '') {
    for (let at = lineEnd; at !== -1 && at < text.length; at = text.indexOf('\n', at + 1)) {
      const lineStart = at + 1;
      const offset = text.slice(lineStart).search(/\S/);
      if (offset !== -1 && text[lineStart + offset] === q) return lineStart + offset;
    }
    return -1;
  }
  for (let j = i + 1; j < lineEnd; j += 1) {
    if (text[j] === '\\') { j += 1; continue; }
    if (text[j] === q) return j;
  }
  return -1;
}

const CLOSER = { '(': ')', '[': ']', '{': '}' };

/**
 * The call whose `(` is at `open`: `{ end, args }`. `end` is the index just past its closing paren
 * (the container's end when it never closes); `args` are its top-level arguments, split at commas
 * outside strings, comments and nested (), [] and {}. A `# ` comment runs to the end of its line.
 */
function parseCall(text, open) {
  const stack = [')'];
  const commas = [];
  let i = open + 1;
  for (; i < text.length && stack.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i);
      if (close !== -1) i = close;
      continue;
    }
    if (c === '#' && text[i + 1] === ' ' && (i === 0 || /\s/.test(text[i - 1]))) {
      const eol = text.indexOf('\n', i);
      i = eol === -1 ? text.length : eol - 1;
      continue;
    }
    if (CLOSER[c]) stack.push(CLOSER[c]);
    else if (c === stack[stack.length - 1]) stack.pop();
    else if (c === ',' && stack.length === 1) commas.push(i);
  }
  const end = stack.length ? text.length : i;
  const bounds = [open, ...commas, stack.length ? text.length : end - 1];
  const args = bounds.slice(0, -1).map((b, k) => text.slice(b + 1, bounds[k + 1]));
  return { end, args };
}

/** An argument without its leading whitespace and `# ` comment lines: what its key is read from. */
function argBody(arg) {
  let rest = arg.trimStart();
  while (rest.startsWith('# ')) {
    const eol = rest.indexOf('\n');
    rest = eol === -1 ? '' : rest.slice(eol + 1).trimStart();
  }
  return rest;
}

/**
 * The spawns in one container (a fenced block, or one line outside a fence), each with the text its
 * workstream line must sit in. An executor Agent() or Task() call is parsed to its real closing paren,
 * and the text checked is its own `prompt` argument. A prose call with no prompt argument takes the
 * prompt its line gives right after it (`) with prompt: …`, up to the next `→` step). Any other spawn
 * runs to the next call or spawn; the container's first spawn also takes in the text before it (a
 * prompt template opens with the line, above "You are the gsd-executor agent").
 */
function containerSpawns(text, inFence) {
  const calls = [];
  for (const pos of positions(CALL_RE, text)) {
    // A call written inside another call (a mention in its prompt) is part of that call.
    if (calls.some((c) => c.pos < pos && pos < c.end)) continue;
    const open = text.indexOf('(', pos);
    const { end, args } = parseCall(text, open);
    const bodies = args.map(argBody);
    const executor = bodies.some((b) => EXECUTOR_TYPE_ARG_RE.test(b));
    let prompt = '';
    const promptArg = bodies.find((b) => ARG_KEY_RE.exec(b)?.[1] === 'prompt');
    if (promptArg !== undefined) {
      prompt = promptArg.slice(ARG_KEY_RE.exec(promptArg)[0].length);
    } else if (!inFence) {
      const after = text.slice(end);
      const lead = PROSE_PROMPT_RE.exec(after);
      if (lead) {
        const rest = after.slice(lead[0].length);
        const step = rest.indexOf('→');
        prompt = step === -1 ? rest : rest.slice(0, step);
      }
    }
    calls.push({ pos, end, executor, prompt });
  }
  const executorCalls = calls.filter((c) => c.executor);
  // A spawn of another form inside an executor call (its subagent_type, its prompt) is that call.
  const others = positions(OTHER_SPAWN_RE, inFence ? text : blankInlineCode(text))
    .filter((pos) => !executorCalls.some((c) => c.pos <= pos && pos < c.end));
  const bounds = [...calls.map((c) => c.pos), ...others].sort((a, b) => a - b);
  const nextBound = (pos) => bounds.find((b) => b > pos) ?? text.length;
  const spawns = executorCalls.map((c) => ({
    pos: c.pos,
    // Outside a fence the call's line is its context, so a NOT_A_ROUTE key can name the prose around it.
    context: text.slice(c.pos, inFence ? c.end : text.length),
    prompt: c.prompt,
  }));
  for (const pos of others) {
    const segment = text.slice(bounds[0] === pos ? 0 : pos, nextBound(pos));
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
