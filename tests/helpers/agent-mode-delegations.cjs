'use strict';

/**
 * Delegation parser for #6696: finds every `Agent({...})` / `Task(...)` call in
 * runtime-loaded workflow/command Markdown that targets a literal `gsd-*`
 * subagent and reports the `Mode: <name>` lines inside its prompt, so a test
 * can bind each mode a caller passes to the `<mode name="...">` block the
 * receiving agent defines.
 *
 * Both call syntaxes are read:
 *   Agent({ subagent_type: "gsd-x", prompt: "..." })
 *   Task(prompt="...", subagent_type="gsd-x")
 * Strings are skipped quote-aware (single, double, backtick, triple-quoted), so
 * braces, parens and quotes inside a prompt never end the call early. A
 * `subagent_type` that is not a string literal starting with `gsd-` is dynamic
 * and is ignored.
 */

const fs = require('node:fs');
const path = require('node:path');

const CALL_NAMES = ['Agent', 'Task'];
const QUOTES = ['"', "'", '`'];

function isIdentChar(ch) {
  if (ch === undefined) return false;
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Read a quoted string starting at text[start] (a quote char).
 * @returns {{ value: string, end: number }} end = index just past the closing quote
 */
function readString(text, start) {
  const quote = text[start];
  const triple = text.startsWith(quote.repeat(3), start);
  const open = triple ? 3 : 1;
  let value = '';
  let i = start + open;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      value += text[i + 1] === 'n' ? '\n' : text[i + 1];
      i += 2;
      continue;
    }
    if (triple ? text.startsWith(quote.repeat(3), i) : ch === quote) {
      return { value, end: i + open };
    }
    value += ch;
    i += 1;
  }
  return { value, end: text.length };
}

/** Index of the bracket that closes the one at text[open], or -1 when unterminated. */
function findCallEnd(text, open) {
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i];
    if (QUOTES.includes(ch)) {
      i = readString(text, i).end;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Index where the value of the `key` argument starts in a call body (just past
 * the `:` or `=` and any spaces), or -1 when the key is absent. Strings are
 * skipped as units, so a `key` inside a prompt is never matched.
 */
function argValueStart(body, key) {
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (QUOTES.includes(ch)) {
      i = readString(body, i).end;
      continue;
    }
    if (body.startsWith(key, i) && !isIdentChar(body[i - 1]) && !isIdentChar(body[i + key.length])) {
      let j = i + key.length;
      while (isSpace(body[j])) j += 1;
      if (body[j] === ':' || body[j] === '=') {
        j += 1;
        while (isSpace(body[j])) j += 1;
        return j;
      }
    }
    i += 1;
  }
  return -1;
}

/**
 * Value of the `key` argument in a call body: a string literal after `:` or `=`.
 * @returns {string | null} null when the key is absent or its value is not a literal
 */
function readLiteralArg(body, key) {
  const at = argValueStart(body, key);
  if (at === -1 || !QUOTES.includes(body[at])) return null;
  return readString(body, at).value;
}

/**
 * Bare identifier the `key` argument starts with (`prompt=revision_prompt`, or
 * `prompt=filled_debug_prompt + "..."`): the variable a prompt built in a fenced
 * block is passed through.
 * @returns {string | null} null when the key is absent or its value is a literal
 */
function readIdentArg(body, key) {
  const at = argValueStart(body, key);
  if (at === -1 || QUOTES.includes(body[at])) return null;
  let end = at;
  while (isIdentChar(body[end])) end += 1;
  return end > at ? body.slice(at, end) : null;
}

function isModeName(token) {
  if (token.length === 0) return false;
  const first = token[0];
  if (!(first >= 'a' && first <= 'z')) return false;
  for (const ch of token) {
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === '_';
    if (!ok) return false;
  }
  return true;
}

/**
 * Names a mode value can take. A `{a | b | c}` choice placeholder expands to
 * its names (every alternative must be a name, so `{PR_MODE}` and prose stay
 * out), and a `${cond ? 'a' : 'b'}` expression expands to its quoted names.
 * @returns {string[] | null} null when `rest` is neither form
 */
function expandModeValue(rest) {
  // `{if | a}` is a choice whose first name is `if`, not a condition.
  if (rest.startsWith('${') || /^\{if (?!\s*\|)/.test(rest)) {
    const close = rest.indexOf('}');
    const inner = rest.slice(rest.startsWith('${') ? 2 : 1, close === -1 ? rest.length : close);
    // The branches follow the condition: after the `?` of a ternary, after the
    // `:` that ends an `if <cond>` clause. Every branch must be a quoted name;
    // an unquoted branch or a non-name string makes the whole value unreadable.
    const branches = inner.slice(inner.indexOf(rest.startsWith('${') ? '?' : ':') + 1);
    const names = [];
    let outside = '';
    let i = 0;
    while (i < branches.length) {
      if (branches[i] === "'" || branches[i] === '"') {
        const str = readString(branches, i);
        if (!isModeName(str.value)) return [];
        names.push(str.value);
        i = str.end;
      } else {
        outside += branches[i];
        i += 1;
      }
    }
    const residue = outside.split(/[\s,:]+/).filter((word) => word !== '' && word !== 'else');
    return residue.length === 0 ? names : [];
  }
  if (rest.startsWith('{') && rest.includes('|')) {
    const close = rest.indexOf('}');
    if (close === -1) return [];
    const names = rest.slice(1, close).split('|').map((s) => s.trim());
    return names.every(isModeName) ? names : [];
  }
  return null;
}

/**
 * `Mode: <name>` and `**Mode:** <name>` line names in a prompt (line-leading
 * only). A `{a | b}` choice placeholder or `${x ? 'a' : 'b'}` expression
 * contributes each name it can take; any other placeholder like `{X}` is not
 * a name.
 */
function modeLines(prompt) {
  const modes = [];
  for (const raw of prompt.split('\n')) {
    const line = raw.trim();
    let label = '';
    if (line.startsWith('Mode:')) label = 'Mode:';
    else if (line.startsWith('**Mode:**')) label = '**Mode:**';
    else continue;
    modes.push(...modeNamesIn(line.slice(label.length).trim()));
  }
  return modes;
}

/**
 * The one block-tag grammar modeLineTags (a prompt's blocks) and selectorTags
 * (the blocks an agent reads) share: an optional `/`, a name that may be
 * hyphenated or upper-case, and optional attributes. Group 1 is `/` or '', group
 * 2 the name.
 */
const BLOCK_TAG = /^<(\/?)([A-Za-z_][\w-]*)(?:\s[^>]*)?>/;

/**
 * Every line-leading `Mode:` / `**Mode:**` line of a prompt that yields a name,
 * with the block tag that encloses it inside the prompt: the innermost
 * `<tag>` opened at the start of a line and not yet closed, or `null` when the
 * line sits outside every block. A receiving agent reads its mode selector in
 * one named block (`<planning_context>`, `<verification_context>`, ...), so a
 * line in another block is never read.
 * @returns {{ line: string, names: string[], tag: string | null }[]}
 */
function modeLineTags(prompt) {
  const entries = [];
  const stack = [];
  let fenced = false;
  for (const [index, raw] of prompt.split('\n').entries()) {
    const line = raw.trim();
    // A bound prompt opens with the fence that introduced it: that wrapper is not
    // an inner fence. Every later fence line toggles a fenced region whose tags
    // are example text, never a block the receiving agent reads.
    if (line.startsWith('```')) {
      if (index !== 0) fenced = !fenced;
      continue;
    }
    let label = '';
    if (line.startsWith('Mode:')) label = 'Mode:';
    else if (line.startsWith('**Mode:**')) label = '**Mode:**';
    if (label !== '') {
      const names = modeNamesIn(line.slice(label.length).trim());
      if (names.length > 0) entries.push({ line, names, tag: stack.length === 0 ? null : stack[stack.length - 1] });
      continue;
    }
    if (fenced) continue;
    const tag = BLOCK_TAG.exec(line);
    // Only a line that is the tag and nothing else opens or closes a block.
    if (tag === null || tag[0] !== line || tag[0].endsWith('/>')) continue;
    if (tag[1] === '/') {
      const at = stack.lastIndexOf(tag[2]);
      if (at !== -1) stack.splice(at);
    } else if (!line.includes('</' + tag[2] + '>')) {
      stack.push(tag[2]);
    }
  }
  return entries;
}

/**
 * Block tags an agent's `<modes>` selector sentence names: the backticked
 * `<tag>` spans on the first line of the `<modes>` section that mentions a
 * `Mode:` label in backticks (``A `**Mode:** <name>` line in `<planning_context>`
 * or `<revision_context>` selects a block``). `[]` when that sentence names no
 * block (the prompt opens with the line), `null` when the agent has no such
 * sentence.
 * @returns {string[] | null}
 */
function selectorTags(agentText) {
  const open = agentText.indexOf('<modes>');
  if (open === -1) return null;
  const close = agentText.indexOf('</modes>', open);
  const section = agentText.slice(open, close === -1 ? agentText.length : close);
  for (const raw of section.split('\n')) {
    if (!raw.includes('`**Mode:**') && !raw.includes('`Mode:')) continue;
    const parts = raw.split('`');
    const tags = [];
    for (let k = 1; k < parts.length; k += 2) {
      const span = BLOCK_TAG.exec(parts[k]);
      if (span !== null && span[1] === '' && span[0] === parts[k] && !span[0].endsWith('/>')) tags.push(span[2]);
    }
    return tags;
  }
  return null;
}

/** Mode names in the value after a `Mode:` / `mode:` label (see modeLines). */
function modeNamesIn(rest) {
  const expanded = expandModeValue(rest);
  if (expanded !== null) return expanded;
  let token = '';
  for (const ch of rest) {
    if (isSpace(ch)) break;
    token += ch;
  }
  return isModeName(token) ? [token] : [];
}

/**
 * `mode: <name>` lines inside a `<doc_assignment>` block of a prompt: the
 * gsd-doc-writer delegation channel, which carries its mode as a lowercase
 * field of the assignment block instead of a `Mode:` line. The same `{a | b}`
 * expansion applies. Lines outside the block, and `preservation_mode:`-style
 * fields, are not modes.
 */
function docAssignmentModes(prompt) {
  const modes = [];
  let inBlock = false;
  for (const raw of prompt.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('<doc_assignment>')) {
      inBlock = true;
      continue;
    }
    if (line.startsWith('</doc_assignment>')) {
      inBlock = false;
      continue;
    }
    if (inBlock && line.startsWith('mode:')) modes.push(...modeNamesIn(line.slice('mode:'.length).trim()));
  }
  return modes;
}

const GOAL_BLOCKS = ['mode', 'session_params'];

/**
 * `goal: <name>` lines inside a `<mode>` block (sent to gsd-debugger) or a
 * `<session_params>` block (sent to gsd-debug-session-manager) of a prompt:
 * the debug-session delegation channel, which carries its mode as a `goal:`
 * field. A `{if x: "a", else: "b"}` expression contributes each quoted name;
 * a bare `{goal}` placeholder is not a name.
 */
function goalModes(prompt) {
  const modes = [];
  let block = null;
  for (const raw of prompt.split('\n')) {
    const line = raw.trim();
    const opened = GOAL_BLOCKS.find((tag) => line.startsWith('<' + tag + '>'));
    if (opened !== undefined) {
      block = opened;
      continue;
    }
    if (block !== null && line.startsWith('</' + block + '>')) {
      block = null;
      continue;
    }
    if (block !== null && line.startsWith('goal:')) modes.push(...modeNamesIn(line.slice('goal:'.length).trim()));
  }
  return modes;
}

// Markdown line prefixes a channel line can hide behind: bullets (`- `, `* `,
// `+ `), numbered items (`1. `, `1) `), blockquotes (`> `) and headings (`### `),
// alone or nested (`> - `). The readers read none of them.
const LINE_PREFIX = '(?:(?:[-*+]|\\d+[.)]|#{1,6})\\s+|>\\s*)*';

// A line that looks like a mode-channel line in any spelling: an optional
// prefix (see LINE_PREFIX), a table-cell pipe (`| Mode: x |`) or an HTML comment
// opener (`<!-- Mode: x -->`) before the label, an opening backtick or quote
// (`` `Mode: x` ``, `"Mode: x"`), emphasis around the label
// (`**Mode:**`, `**Mode**:`, `_Mode:_`), a `Mode` / `mode` / `MODE` /
// `preservation_mode` / `goal` label and a `:` or a table-cell `|` after it
// (`| Mode | x |`). `goal` is only a channel label in lowercase (a `Goal:` line
// is prose).
const CHANNEL_LINE = new RegExp(
  '^' + LINE_PREFIX + '(?:\\|\\s*|<!--\\s*)?[`"\']?[*_]{0,2}(preservation_mode|mode|goal)[*_]{0,2}\\s*(?::[*_]{0,2}|\\|)\\s*(.*)$',
  'i',
);

// A line-leading lowercase `goal:` label behind an optional prefix.
const GOAL_LINE = new RegExp('^' + LINE_PREFIX + 'goal\\s*:');

/**
 * Names the strict readers take from one channel line, or `null` when no
 * reader reads that spelling (a bullet, `**Mode**:`, `_Mode:_`, a `mode:` line
 * outside a `<doc_assignment>` block, a `goal:` line outside a goal block).
 */
function readChannelLine(line, inDocAssignment, goalBlock) {
  if (line.startsWith('Mode:')) return modeNamesIn(line.slice('Mode:'.length).trim());
  if (line.startsWith('**Mode:**')) return modeNamesIn(line.slice('**Mode:**'.length).trim());
  if (line.startsWith('MODE:')) return modeNamesIn(line.slice('MODE:'.length).trim());
  if (inDocAssignment && line.startsWith('mode:')) return modeNamesIn(line.slice('mode:'.length).trim());
  if (inDocAssignment && line.startsWith('preservation_mode:')) {
    return modeNamesIn(line.slice('preservation_mode:'.length).trim());
  }
  if (goalBlock !== null && line.startsWith('goal:')) return modeNamesIn(line.slice('goal:'.length).trim());
  return null;
}

/**
 * Mode-channel lines of a prompt that no reader turns into a name: the value is
 * backticked, quoted, capitalised, an unreadable `{a | b}` / `${...}` form or
 * empty, or the line is spelled in a way no reader reads. Each is a mode the
 * agent may be handed that the parity test would never check.
 * @returns {string[]} the trimmed lines
 */
function unreadChannelLines(prompt) {
  return unreadChannelLineEntries(prompt).map((entry) => entry.line);
}

/** unreadChannelLines with the 0-based line index of each trimmed line in `prompt`. */
function unreadChannelLineEntries(prompt) {
  const problems = [];
  let inDocAssignment = false;
  let goalBlock = null;
  const rawLines = prompt.split('\n');
  for (const [index, raw] of rawLines.entries()) {
    const line = raw.trim();
    if (line.startsWith('<doc_assignment>')) inDocAssignment = true;
    else if (line.startsWith('</doc_assignment>')) inDocAssignment = false;
    const opened = GOAL_BLOCKS.find((tag) => line.startsWith('<' + tag + '>'));
    if (opened !== undefined) goalBlock = opened;
    else if (goalBlock !== null && line.startsWith('</' + goalBlock + '>')) goalBlock = null;
    const match = CHANNEL_LINE.exec(line);
    if (match === null || (match[1].toLowerCase() === 'goal' && match[1] !== 'goal')) continue;
    const names = readChannelLine(line, inDocAssignment, goalBlock);
    if (names === null || names.length === 0) problems.push({ line, index });
  }
  return problems;
}

/**
 * Line-leading `goal:` lines (also behind a bullet, number, quote or heading
 * prefix) of a text that sit outside every `<mode>` /
 * `<session_params>` block: a goal the debug-session reader never sees, so a
 * name there would reach an agent unchecked.
 * @returns {string[]} the trimmed lines
 */
function strayGoalLines(text) {
  const stray = [];
  let block = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const opened = GOAL_BLOCKS.find((tag) => line.startsWith('<' + tag + '>'));
    if (opened !== undefined) block = opened;
    else if (block !== null && line.startsWith('</' + block + '>')) block = null;
    else if (block === null && GOAL_LINE.test(line)) stray.push(line);
  }
  return stray;
}

/**
 * Every inline `` `goal: <value>` `` code span of a text, whatever verb (or
 * none) the line uses (``spawn continuation agent with `goal: find_and_fix` ``,
 * ``If `goal: x` -> ...``): one entry per span with its line and the names the
 * value yields. A prose span is a goal handed to an agent only when a caller
 * lists it, so every span must be listed or classified by the test.
 * @returns {{ line: string, names: string[] }[]}
 */
function proseGoalSpans(text) {
  const spans = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const lower = line.toLowerCase();
    let from = 0;
    for (;;) {
      const open = lower.indexOf('`goal:', from);
      if (open === -1) break;
      const close = line.indexOf('`', open + 1);
      const value = line.slice(open + '`goal:'.length, close === -1 ? line.length : close).trim();
      spans.push({ line, names: modeNamesIn(value) });
      from = close === -1 ? line.length : close + 1;
    }
  }
  return spans;
}

/**
 * Split a text at its fenced code blocks (``` or ~~~, closed by a fence of the
 * same character at least as long). `blocks` holds the content of every block,
 * one string per block, without the fence lines (an unclosed block runs to the
 * end of the text); `prose` is the text with every fenced line, fence lines
 * included, emptied, so the lines that sit outside every fence keep their
 * place.
 * @returns {{ blocks: string[], prose: string }}
 */
function scanFences(text) {
  const blocks = [];
  const prose = [];
  let open = null;
  let lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const marker = /^(`{3,}|~{3,})/.exec(line);
    if (open === null) {
      if (marker !== null) {
        open = marker[1];
        lines = [];
        prose.push('');
      } else {
        prose.push(raw);
      }
    } else if (marker !== null && marker[1][0] === open[0] && marker[1].length >= open.length && line === marker[1]) {
      blocks.push(lines.join('\n'));
      open = null;
      prose.push('');
    } else {
      lines.push(raw);
      prose.push('');
    }
  }
  if (open !== null) blocks.push(lines.join('\n'));
  return { blocks, prose: prose.join('\n') };
}

/**
 * The content of every fenced code block of a text, one string per block,
 * without the fence lines (see scanFences).
 * @returns {string[]}
 */
function fencedBlocks(text) {
  return scanFences(text).blocks;
}

/** `text` with every character inside the `[start, end)` ranges blanked, newlines kept. */
function blankRanges(text, ranges) {
  const chars = text.split('');
  for (const [start, end] of ranges) {
    for (let k = start; k < end && k < chars.length; k += 1) if (chars[k] !== '\n') chars[k] = ' ';
  }
  return chars.join('');
}

/**
 * Every region of a caller file whose mode-channel lines a reader reads, each
 * scanned once: the value of every parsed gsd-* delegation prompt (`prompt`),
 * every fenced block with the parsed prompt literals blanked out of it
 * (`fence`), and the prose outside every fence and every parsed prompt
 * (`prose`). A prompt literal is read as the parsed value only, so the
 * `<doc_assignment>` that opens after `prompt="` is not misread as fence text.
 * @returns {{ kind: 'prompt' | 'fence' | 'prose', text: string }[]}
 */
function channelSources(text) {
  const delegations = parseDelegations(text);
  const masked = blankRanges(
    text,
    delegations.filter((d) => d.promptRange !== null).map((d) => d.promptRange),
  );
  const { blocks, prose } = scanFences(masked);
  return [
    ...delegations.map((d) => ({ kind: 'prompt', text: d.prompt })),
    ...blocks.map((block) => ({ kind: 'fence', text: block })),
    { kind: 'prose', text: prose },
  ];
}

/** Values after a line-leading `label` (for example `MODE:`) in a prompt, trimmed, one per matching line. */
function labelValues(prompt, label) {
  const values = [];
  for (const raw of prompt.split('\n')) {
    const line = raw.trim();
    if (line.startsWith(label)) values.push(line.slice(label.length).trim());
  }
  return values;
}

/**
 * Names on a line-leading uppercase `MODE: <name>` line (the gsd-doc-synthesizer
 * channel). A `MODE: {MODE}` placeholder carries no name: its values come from
 * the workflow flag it is filled from (see flagChoices).
 */
function upperModeLines(prompt) {
  return labelValues(prompt, 'MODE:').flatMap(modeNamesIn);
}

/**
 * Names on a line-leading `**Chunked mode: <name>.**` line (the gsd-planner
 * chunked-planning channel, defined in a reference the planner loads).
 */
function chunkedModeLines(prompt) {
  const modes = [];
  for (const rest of labelValues(prompt, '**Chunked mode:')) {
    let token = '';
    for (const ch of rest) {
      if (isSpace(ch) || ch === '*') break;
      token += ch;
    }
    if (token.endsWith('.')) token = token.slice(0, -1);
    if (isModeName(token)) modes.push(token);
  }
  return modes;
}

/**
 * Names a workflow's `--flag a|b` option takes, from the first `` `--flag a|b` ``
 * span in `text`; `[]` when the flag is absent or an alternative is not a name.
 */
function flagChoices(text, flag) {
  const open = text.indexOf('`' + flag + ' ');
  if (open === -1) return [];
  const close = text.indexOf('`', open + 1);
  if (close === -1) return [];
  const names = text.slice(open + flag.length + 2, close).split('|').map((s) => s.trim());
  return names.every(isModeName) ? names : [];
}

/**
 * Names of a `field:` line inside a `<doc_assignment>` block of a prompt, for a
 * field other than `mode` (for example `preservation_mode`). The same
 * `{a | b}` expansion applies.
 */
function docAssignmentFieldValues(prompt, field) {
  const values = [];
  let inBlock = false;
  for (const raw of prompt.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('<doc_assignment>')) {
      inBlock = true;
      continue;
    }
    if (line.startsWith('</doc_assignment>')) {
      inBlock = false;
      continue;
    }
    if (inBlock && line.startsWith(field + ':')) values.push(...modeNamesIn(line.slice(field.length + 1).trim()));
  }
  return values;
}

/**
 * Values an agent file defines for an input field: the backticked names in the
 * first sentence of its ``- `field` `` bullet, after the field name itself.
 */
function fieldDefinitions(agentText, field) {
  const names = [];
  for (const raw of agentText.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('- `' + field + '`')) continue;
    const sentenceEnd = line.indexOf('. ');
    const sentence = line.slice('- `'.length + field.length + 1, sentenceEnd === -1 ? line.length : sentenceEnd);
    const parts = sentence.split('`');
    for (let k = 1; k < parts.length; k += 2) if (isModeName(parts[k])) names.push(parts[k]);
  }
  return names;
}

/**
 * Mode names a reference defines as `### <name>` headings under its `## Modes`
 * section (the planner-chunked.md form); lines inside a code fence (a return
 * format's own `## ` heading) are skipped.
 */
function referenceModes(refText) {
  const names = [];
  let inModes = false;
  let fenced = false;
  for (const raw of refText.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) fenced = !fenced;
    else if (fenced) continue;
    else if (line.startsWith('## ')) inModes = line === '## Modes';
    else if (inModes && line.startsWith('### ') && isModeName(line.slice(4).trim())) names.push(line.slice(4).trim());
  }
  return names;
}

/** `references/<file>.md` names an agent file points at, de-duplicated. */
function referencedFiles(agentText) {
  const marker = 'references/';
  const files = new Set();
  let from = 0;
  for (;;) {
    const at = agentText.indexOf(marker, from);
    if (at === -1) return [...files];
    let end = at + marker.length;
    while (end < agentText.length && (isModeNameChar(agentText[end]) || agentText[end] === '-' || agentText[end] === '.')) end += 1;
    let name = agentText.slice(at + marker.length, end);
    while (name.endsWith('.')) name = name.slice(0, -1);
    if (name.endsWith('.md')) files.add(name);
    from = end;
  }
}

/**
 * Every delegation to a literal `gsd-*` agent in `text`.
 * @param {string} text
 * @returns {{ agent: string, modes: string[], prompt: string, promptVar: string | null, promptRange: [number, number] | null }[]}
 */
function parseDelegations(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    let matched = null;
    for (const name of CALL_NAMES) {
      if (text.startsWith(name + '(', i) && !isIdentChar(text[i - 1])) matched = name;
    }
    if (matched === null) {
      i += 1;
      continue;
    }
    const open = i + matched.length;
    const close = findCallEnd(text, open);
    const end = close === -1 ? text.length : close;
    const body = text.slice(open + 1, end);
    const agent = readLiteralArg(body, 'subagent_type');
    if (agent !== null && agent.startsWith('gsd-')) {
      const prompt = readLiteralArg(body, 'prompt');
      const promptText = prompt === null ? '' : prompt;
      // Where the prompt literal sits in `text` (quotes included): lets a caller
      // read the prompt once, from the parsed value, and not again as raw text.
      const promptAt = prompt === null ? -1 : argValueStart(body, 'prompt');
      const promptRange = prompt === null ? null : [open + 1 + promptAt, open + 1 + readString(body, promptAt).end];
      const modes = [
        ...modeLines(promptText),
        ...docAssignmentModes(promptText),
        ...goalModes(promptText),
        ...upperModeLines(promptText),
        ...chunkedModeLines(promptText),
      ];
      // `promptVar` names the variable a fence-built prompt is passed through
      // (`prompt=revision_prompt`); null when the prompt is a string literal.
      found.push({
        agent,
        modes,
        prompt: promptText,
        promptVar: prompt === null ? readIdentArg(body, 'prompt') : null,
        promptRange,
      });
    }
    // An unterminated call must not swallow the rest of the file: step past the
    // `Agent(` opener one character at a time so later delegations still parse.
    i = close === -1 ? i + 1 : close;
  }
  return found;
}

/** One `{ agent, mode }` row per `Mode:` line passed to a literal `gsd-*` agent. */
function parseModeUses(text) {
  const uses = [];
  for (const d of parseDelegations(text)) {
    for (const mode of d.modes) uses.push({ agent: d.agent, mode });
  }
  return uses;
}

/** Names of the `<mode name="...">` blocks an agent file defines. */
function namedModeBlocks(agentText) {
  const marker = '<mode name="';
  const names = [];
  let from = 0;
  for (;;) {
    const at = agentText.indexOf(marker, from);
    if (at === -1) return names;
    const nameStart = at + marker.length;
    const nameEnd = agentText.indexOf('"', nameStart);
    if (nameEnd === -1) return names;
    names.push(agentText.slice(nameStart, nameEnd));
    from = nameEnd;
  }
}

/** Names of the `<name_mode>` blocks an agent file defines (the gsd-doc-writer form). */
function suffixedModeBlocks(agentText) {
  const suffix = '_mode>';
  const names = [];
  let from = 0;
  for (;;) {
    const at = agentText.indexOf(suffix, from);
    if (at === -1) return names;
    from = at + suffix.length;
    let start = at;
    while (start > 0 && isModeNameChar(agentText[start - 1])) start -= 1;
    if (start > 0 && start < at && agentText[start - 1] === '<') names.push(agentText.slice(start, at));
  }
}

function isModeNameChar(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_';
}

/**
 * Names of the `goal` values an agent file defines: a `**goal: <name>**`
 * heading (gsd-debugger) or a ``- `goal` — `a` | `b` `` input bullet
 * (gsd-debug-session-manager).
 */
function goalDefinitions(agentText) {
  const names = [];
  for (const raw of agentText.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('**goal:')) {
      const end = line.indexOf('**', 2);
      const name = line.slice('**goal:'.length, end === -1 ? line.length : end).trim();
      if (isModeName(name)) names.push(name);
    } else if (line.startsWith('- `goal`')) {
      const parts = line.slice('- `goal`'.length).split('`');
      for (let k = 1; k < parts.length; k += 2) if (isModeName(parts[k])) names.push(parts[k]);
    }
  }
  return names;
}

/**
 * Names of the modes an agent file defines: `<mode name="x">`, `<x_mode>`
 * blocks, `goal` values and the ``- `MODE` — `a` or `b` `` input bullet
 * (gsd-doc-synthesizer).
 */
function definedModes(agentText) {
  return [
    ...namedModeBlocks(agentText),
    ...suffixedModeBlocks(agentText),
    ...goalDefinitions(agentText),
    ...fieldDefinitions(agentText, 'MODE'),
  ];
}

/**
 * definedModes plus the `### <name>` modes of every `references/<file>.md` the
 * agent text points at and that exists under `referencesDir` (the planner's
 * chunked modes live in planner-chunked.md, which the planner loads).
 */
function loadedModes(agentText, referencesDir) {
  const modes = definedModes(agentText);
  for (const file of referencedFiles(agentText)) {
    const full = path.join(referencesDir, file);
    if (fs.existsSync(full)) modes.push(...referenceModes(fs.readFileSync(full, 'utf8')));
  }
  return modes;
}

/** Absolute paths of every `.md` file under `dir`, sorted. */
function listMarkdown(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdown(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

module.exports = {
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
};
