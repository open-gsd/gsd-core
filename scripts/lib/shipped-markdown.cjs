'use strict';

/**
 * Reads shipped markdown for lint-shipped-contract (ADR-4909 D4, #7473): the
 * files of the five authored surfaces, their shell fences, and the command
 * words those fences run.
 *
 * Limits of the reader: a command name built at run time is not followed. Not
 * read: a script that reaches a shell through a pipe (`echo '…' | sh`) or a
 * process substitution (`source <(…)`), a heredoc or here-string written before
 * the shell's name, the words of `eval` or `trap` that hold a `$(…)`, and a
 * child's `\$X` where the same script also expands `$X` outside.
 */

const fs = require('node:fs');
const path = require('node:path');

const { tokenize, bareCommandName, shellDashCPayloads, SHELL_INVOKER_RE } = require('./shipped-command-scan.cjs');
const { scanFencedBlocks } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { REFUSED, ALIASES, EXTERNAL } = require('./shipped-shell-table.cjs');

const SURFACES = Object.freeze(['gsd-core/workflows', 'gsd-core/references', 'agents', 'commands', 'skills']);
const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh']);

/** Markdown files under `dir`, as `/`-separated paths relative to `root`. */
function markdownFiles(root, dir) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return markdownFiles(root, rel);
      return entry.isFile() && entry.name.endsWith('.md') ? [rel] : [];
    })
    .sort();
}

const shippedFiles = (root) => SURFACES.flatMap((dir) => markdownFiles(root, dir));

// An opening fence at any depth: indented, or after a list marker.
const OPENER_RE = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(?=```|~~~)/;

// Removes up to `width` leading characters of the opener's indent or marker.
function dedent(line, width) {
  let at = 0;
  while (at < width && (line[at] === ' ' || line[at] === '\t')) at += 1;
  return line.slice(at);
}

/**
 * Every fenced block of `text`, at any indent, as
 * `{ language, startLine, closed, body }`. The delimiter rules are
 * scanFencedBlocks'; this only removes the indent it does not tolerate.
 */
function fencedBlocks(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  for (let at = 0; at < lines.length; at += 1) {
    const opener = OPENER_RE.exec(lines[at]);
    if (!opener) continue;
    const width = opener[1].length;
    const rest = [lines[at].slice(width)];
    for (let i = at + 1; i < lines.length; i += 1) rest.push(dedent(lines[i], width));
    const [block] = scanFencedBlocks(rest);
    if (!block || block.openLineIdx !== 0) continue;
    const closed = block.closeLineIdx !== -1;
    const end = closed ? block.closeLineIdx : rest.length;
    blocks.push({
      language: block.infoString.split(/\s+/)[0].toLowerCase(),
      startLine: at + 1,
      closed,
      body: rest.slice(1, end).join('\n'),
    });
    at += end;
  }
  return blocks;
}

const shellFences = (text) => fencedBlocks(text).filter((block) => SHELL_LANGUAGES.has(block.language));

/** File line of a character offset in a fence body. */
function lineMap(fence) {
  const starts = [0];
  for (let i = fence.body.indexOf('\n'); i !== -1; i = fence.body.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return fence.startLine + 1 + low;
  };
}

/**
 * The logical lines of a fence: continuations and multi-line quotes joined,
 * heredoc bodies and comments gone. Each is `{ line, tokens }`.
 */
function logicalLines(fence) {
  const lineAt = lineMap(fence);
  const out = [];
  let tokens = [];
  const end = () => {
    if (tokens.length) out.push({ line: lineAt(tokens[0].start), tokens });
    tokens = [];
  };
  for (const token of tokenize(fence.body, { shell: true })) {
    if (token.op && token.value === '\n') end();
    else if (!(token.redir && token.value === '')) tokens.push(token);
  }
  end();
  return out;
}

const bare = (token) => !token.qmask.includes('1');
const isWord = (token, value) => Boolean(token) && !token.op && !token.redir && bare(token) && token.value === value;
const isOp = (token, value) => Boolean(token) && token.op === true && token.value === value;

const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'fi', 'done']);
const CASE_BREAKS = new Set([';;', ';&', ';;&']);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const isAssignment = (token) =>
  ASSIGNMENT_RE.test(token.value) && !token.qmask.slice(0, token.value.indexOf('=')).includes('1');

// A name built at run time, a path or a placeholder is not checked (row 11).
const isDynamic = (token) =>
  Boolean(token.subs) || /[$`/]/.test(token.value) || (token.value.length > 1 && /^[{<]/.test(token.value));

// Commands that run the command named by a later argument, with the options of
// theirs that take a value.
const WRAPPERS = Object.freeze({
  command: [],
  env: ['-u', '-C', '-S'],
  exec: ['-a'],
  nohup: [],
  time: [],
  xargs: ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s'],
});

// Index in `words` of the command that `words[0]`, known as `name`, runs, or -1.
function wrappedIndex(words, name) {
  const args = words.slice(1);
  if ((name === 'gsd_run' || name === 'gsd_exec' || name === 'gsd-tools') && args[0]?.value === 'run-with-timeout') {
    const dashes = words.findIndex((w) => w.value === '--');
    const at = dashes === -1 ? 3 : dashes + 1;
    return at < words.length ? at : -1;
  }
  const valued = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
  if (!valued) return -1;
  for (let i = 1; i < words.length; i += 1) {
    const { value } = words[i];
    if (name === 'command' && /^-[a-zA-Z]*[vV]/.test(value)) return -1;
    if (valued.includes(value)) i += 1;
    // `env A=1 cmd`, and `time A=1 cmd` as the shell reads it.
    else if (!value.startsWith('-') && !((name === 'env' || name === 'time') && ASSIGNMENT_RE.test(value))) return i;
  }
  return -1;
}

/** The words of the simple command at `at`, without redirections. */
function simpleCommand(tokens, at) {
  const words = [];
  let end = at;
  for (; end < tokens.length && !tokens[end].op; end += 1) {
    if (!tokens[end].redir) words.push(tokens[end]);
  }
  return { words, end };
}

// The command a literal path names (`/usr/bin/find` is `find`), or null.
function namedByPath(head) {
  if (head.subs || /[$`{<*]/.test(head.value)) return null;
  return head.value.slice(head.value.lastIndexOf('/') + 1);
}

// A call that can be a finding even where the table is not applied in full: a
// refused command, or one that has refused flags.
function isJudged(name) {
  if (Object.hasOwn(REFUSED, name)) return true;
  const row = Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
  return Object.hasOwn(EXTERNAL, row) && Boolean(EXTERNAL[row].bannedFlags);
}

// `pos` orders the calls and assignments of a fence by offset in its body, also
// those of a script that a word or a heredoc holds. Not enumerable: it is no part
// of what the script runs.
function placed(reading, record, offset) {
  const pos = reading.posAt ? reading.posAt(offset) : offset;
  return Object.defineProperty(record, 'pos', { value: pos, writable: true, configurable: true });
}

// Records the judged calls of a script the reader only partly trusts, and
// returns its problems: with `strict`, a text that does not parse records none.
function readJudged(reading, source, lineAt, { strict = false, deep = true, offset = 0 } = {}) {
  const inner = { calls: [], definitions: new Set(), problems: [], source: '', lineAt: null };
  readScript(inner, source, lineAt, deep);
  if (!strict || !inner.problems.length) {
    const calls = inner.calls.filter((call) => isJudged(call.name));
    // A script of its own runs where the fence hands it over.
    reading.calls.push(...calls.map((call) => placed(reading, call, offset)));
  }
  return inner.problems;
}

// Whether a shell given `args` reads its script from stdin: options only (`-o
// pipefail` takes a value), or `-s`, after which the operands are parameters.
function readsStdin(args) {
  for (let i = 0; i < args.length; i += 1) {
    const { value } = args[i];
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(value)) return true;
    if (/^[-+][a-zA-Z]*[oO]$/.test(value) || value === '--rcfile' || value === '--init-file') i += 1;
    else if (!/^[-+]/.test(value)) return false;
  }
  return true;
}

// Records the command that the wrapper `name` runs, if it runs one. `env X=1 cmd`
// gives the command X too, whether `env` is named by name or by path.
function emitWrapped(reading, words, name, heredocs, prefix) {
  const inner = wrappedIndex(words, name);
  if (inner === -1) return;
  const wrapped = words.slice(1, inner).filter((w) => ASSIGNMENT_RE.test(w.value));
  for (const word of wrapped) notePrefix(reading, word);
  emit(reading, words.slice(inner), heredocs, [...prefix, ...wrapped.map((w) => w.value)]);
}

// Records `words` as a call, then whatever it wraps or runs as a script.
// `prefix` holds the assignments before the command, which set them for it only.
function emit(reading, words, heredocs, prefix = []) {
  const [head] = words;
  const push = (name) => {
    const call = placed(reading,
      { name, args: words.slice(1).map((w) => w.value), line: reading.lineAt(head.start) }, head.start);
    // `raws` holds each argument as written, quotes and escapes included; `inChild`
    // tells that the call stands in the script of a child shell.
    const raws = words.slice(1).map((w) => reading.source.slice(w.start, w.end));
    reading.calls.push(Object.defineProperties(call,
      { prefix: { value: prefix }, raws: { value: raws }, inChild: { value: !reading.record } }));
  };
  if (head.value === '[' && /^-[nz]$/.test(words[1]?.value)) noteTest(reading, head, words[words.length - 1]);
  let name;
  if (isDynamic(head)) {
    const base = namedByPath(head);
    if (base && isJudged(base)) push(base);
    // A wrapper or a shell named by path still runs what it is given.
    if (base) emitWrapped(reading, words, base, heredocs, prefix);
    if (head.subs || !SHELL_INVOKER_RE.test(head.value)) return;
    readPayloads(reading, words, prefix);
    name = head.value;
  } else {
    name = bareCommandName(head);
    push(name);
    for (const bound of boundNames(name, words)) {
      // `export X=v` gives the value here; `read X` gives none that is written.
      const written = words.find((w) => w.value.startsWith(`${bound}=`));
      assign(reading, bound, words[words.length - 1].end, written?.value.slice(bound.length + 1));
    }
    emitWrapped(reading, words, name, heredocs, prefix);
    if (SHELL_INVOKER_RE.test(name)) readPayloads(reading, words, prefix);
  }
  if (name === 'eval') {
    const args = words.slice(1);
    // Substitutions inside the words are read with the words.
    if (args.length && !args.some((w) => w.subs)) {
      const line = reading.lineAt(args[0].start);
      const script = args.map((w) => w.value).join(' ');
      readJudged(reading, script, () => line, { offset: args[0].start });
      noteOwnScript(reading, script, line, args[0].start);
    }
  }
  if (name === 'trap') noteTrap(reading, words);
  if (SHELL_INVOKER_RE.test(name) && readsStdin(words.slice(1))) {
    for (const { body, at, quoted, to = at + body.length } of heredocs) {
      const first = reading.lineAt(at);
      // Substitutions of an unquoted body are read with the outer script.
      readJudged(reading, body, (offset) => first + body.slice(0, offset).split('\n').length - 1, { deep: quoted, offset: at });
      // In an unquoted body `\$X` is left for the child shell to expand.
      const script = quoted ? body : body.replace(/\\([$`\\])/g, '$1');
      noteChildScript(reading, script, { line: first, from: at, to, prefix });
    }
  }
}

/** The reads of a script that nothing in it assigns first; a `deferred` one runs after all of it. */
const unsetReads = (script) => script.reads
  .filter((read) => !script.assignments.some((a) => a.name === read.name && (read.deferred || a.at <= read.at)));

// `X=1 cmd` and `env X=1 cmd` give X to that command only: the script gets no
// value, but the text assigns the name all the same.
function notePrefix(reading, word) {
  if (!reading.record) return;
  const name = word.value.slice(0, word.value.search(/[[+=]/));
  reading.childAssignments.push({ name, line: reading.lineAt(word.start) });
}

// A script a child shell runs, written between `from` and `to`: it has what it
// sets itself, what its command is given, and what the file exported. What the
// outer shell expands into the text is not the child's read.
function noteChildScript(reading, script, { line, from, to, prefix }) {
  if (!reading.record) return;
  const child = readFence({ body: script, startLine: line - 1 });
  const given = new Set(prefix.map((assignment) => assignment.slice(0, assignment.search(/[[+=]/))));
  const expanded = new Set(reading.expansions.filter((read) => read.at >= from && read.at < to).map((read) => read.name));
  for (const { name, line: at, guarded, op } of [...unsetReads(child), ...child.childReads]) {
    if (!given.has(name) && !expanded.has(name)) reading.childReads.push({ name, line: at, at: from, guarded, op });
  }
  reading.childAssignments.push(...child.assignments.map((a) => ({ name: a.name, line: a.line })), ...child.childAssignments);
}

// `eval` and `trap` run their script in the block's own shell, so it reads the
// block's variables. `deferred`: it runs when the block ends.
function noteOwnScript(reading, script, line, at, deferred = false) {
  if (!reading.record) return;
  const own = readFence({ body: script, startLine: line - 1 });
  for (const { name, guarded, op, deferred: later } of unsetReads(own)) {
    reading.reads.push({ name, guarded, op, at, line, deferred: deferred || later });
  }
  // What a trap assigns, it assigns too late for the block.
  if (!deferred) for (const { name, value } of own.assignments) assign(reading, name, at, value);
  reading.childReads.push(...own.childReads.map((read) => ({ ...read, line, at })));
  reading.childAssignments.push(...own.childAssignments);
}

// `trap '…' EXIT`: the first operand is a script when a signal follows it.
function noteTrap(reading, words) {
  const at = words.findIndex((word, i) => i > 0 && !/^-/.test(word.value));
  if (at === -1 || at === words.length - 1 || words[at].subs) return;
  noteOwnScript(reading, words[at].value, reading.lineAt(words[at].start), words[at].start, true);
}

// `bash -c '…'`: the payload is a script of its own.
function readPayloads(reading, words, prefix) {
  const last = words[words.length - 1];
  const slice = reading.source.slice(words[0].start, last.end);
  for (const payload of shellDashCPayloads(slice)) {
    // shellDashCPayloads reads `$'…'` as `$` and a quoted word.
    const word = words.find((w) => w.value === payload) ?? words.find((w) => `$${w.value}` === payload);
    const token = word ?? words[0];
    const first = reading.lineAt(token.start);
    if (word) noteChildScript(reading, word.value, { line: first, from: word.start, to: word.end, prefix });
    // Substitutions already read with the outer word are not read again.
    const { record } = reading;
    reading.record = false;
    const { posAt } = reading;
    const here = posAt ? posAt(token.start) : token.start;
    reading.posAt = () => here;
    readScript(reading, payload, (offset) => first + payload.slice(0, offset).split('\n').length - 1, !token.subs);
    reading.posAt = posAt;
    reading.record = record;
  }
}

// Index after the `)` that matches the `(` at `open`.
function afterParen(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (isOp(tokens[i], '(')) depth += 1;
    else if (isOp(tokens[i], ')')) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

// Index of the next token from `at` for which `stop` holds, or the length.
function seek(tokens, at, stop) {
  let i = at;
  while (i < tokens.length && !stop(tokens[i])) i += 1;
  return i;
}

const NAME_ONLY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ARITHMETIC_RE = /^\(\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:[-+*/%|&^]|<<|>>)?=(?!=)/;

// A name the current shell gets a value for, at the offset it has it from. A
// script a child shell runs assigns nothing here.
function assign(reading, name, at, value) {
  if (reading.record) reading.assignments.push(placed(reading, { name, at, line: reading.lineAt(at), value }, at));
}

// The span of a test of values, from its first word to its last.
function noteTest(reading, first, last) {
  if (reading.record) reading.tests.push({ from: first.start, to: last.end });
}

function arithmeticAssignment(reading, token) {
  const match = ARITHMETIC_RE.exec(token.value);
  if (match) assign(reading, match[1], token.end);
}

// Builtins that bind the names among their words, and their options that take a
// value.
const DECLARERS = new Set(['declare', 'export', 'local', 'readonly', 'typeset']);
const READERS = Object.freeze({ mapfile: /[dnOsuCc]$/, readarray: /[dnOsuCc]$/, read: /[dinNptu]$/ });

function boundNames(name, words) {
  const args = words.slice(1);
  if (name === 'printf') {
    return args[0]?.value === '-v' && args[1] ? [args[1].value] : [];
  }
  const valued = Object.hasOwn(READERS, name) ? READERS[name] : null;
  if (!valued && !DECLARERS.has(name)) return [];
  const names = [];
  for (let i = 0; i < args.length; i += 1) {
    const { value } = args[i];
    if (value.startsWith('-')) {
      // `declare -p` and `export -f` print names or export functions.
      if (!valued && /[fp]/.test(value)) return [];
      if (valued && valued.test(value)) i += 1;
    } else {
      // `export X` and `readonly X` mark a name and give it no value.
      if ((name === 'export' || name === 'readonly') && !value.includes('=')) continue;
      names.push(value.replace(/(\[[^\]]*\])?\+?=[\s\S]*$/, ''));
    }
  }
  const bound = names.filter((n) => NAME_ONLY_RE.test(n));
  // `read` without a name fills REPLY.
  return name === 'read' && !bound.length ? ['REPLY'] : bound;
}

// `X=1 cmd` sets X for that command only.
function prefixesCommand(tokens, at) {
  let i = at + 1;
  while (i < tokens.length && (tokens[i].redir || isAssignment(tokens[i]))) i += 1;
  return i < tokens.length && !tokens[i].op;
}

// One step in command position: records what starts at `at` and returns the
// index of the last token it used.
function readCommand(reading, tokens, at, state) {
  const token = tokens[at];
  const value = bare(token) ? token.value : null;
  if (KEYWORDS.has(value)) return at;
  if (isAssignment(token)) {
    if (prefixesCommand(tokens, at)) {
      state.prefix.push(token.value);
      notePrefix(reading, token);
    } else {
      assign(reading, token.value.slice(0, token.value.search(/[[+=]/)), token.end, token.value.slice(token.value.indexOf('=') + 1));
    }
    return at;
  }
  // `time { …; }` and `time ( … )` time a group: the group is read on its own.
  if (value === 'time' && (isOp(tokens[at + 1], '(') || isWord(tokens[at + 1], '{'))) return at;
  state.command = false;
  const prefix = state.prefix.splice(0);
  if (value === '[[') {
    const end = seek(tokens, at + 1, (t) => isWord(t, ']]'));
    noteTest(reading, token, tokens[end] ?? tokens[tokens.length - 1]);
    return end;
  }
  if (value === 'for' || value === 'select') {
    const end = seek(tokens, at + 1, (t) => t.op);
    const name = tokens[at + 1];
    if (name && NAME_ONLY_RE.test(name.value)) assign(reading, name.value, tokens[end]?.start ?? name.end);
    else if (name) arithmeticAssignment(reading, name);
    return end - 1;
  }
  if (value === 'case') {
    state.cases += 1;
    state.pattern = true;
    return seek(tokens, at + 1, (t) => isWord(t, 'in'));
  }
  if (value === 'esac') {
    state.cases -= 1;
    return at;
  }
  if (value === 'function' && tokens[at + 1]) {
    reading.definitions.add(tokens[at + 1].value);
    state.command = true;
    return isOp(tokens[at + 2], '(') ? at + 3 : at + 1;
  }
  if (token.value.startsWith('((')) {
    arithmeticAssignment(reading, token);
    return at;
  }
  if (isOp(tokens[at + 1], '(')) {
    if (isOp(tokens[at + 2], ')')) {
      reading.definitions.add(token.value);
      state.command = true;
      return at + 2;
    }
    // A word before `(` is pseudo code, not shell.
    reading.problems.push({ reason: 'not_shell', line: reading.lineAt(token.start), detail: `${token.value}(…)` });
    return afterParen(tokens, at + 1) - 1;
  }
  const { words, end } = simpleCommand(tokens, at);
  emit(reading, words, inputTexts(reading, tokens.slice(at, end)), prefix);
  return end - 1;
}

/** The texts a command of `tokens` gets on stdin: its heredocs and here-strings, each as a heredoc. */
function inputTexts(reading, tokens) {
  return tokens.flatMap((token) => {
    if (token.heredoc) return [token.heredoc];
    if (!token.redir || !reading.source.slice(0, token.start).trimEnd().endsWith('<<<')) return [];
    return [{ body: token.value, at: token.start, to: token.end, quoted: !token.subs }];
  });
}

/** Walks one token list; substitutions inside its words are walked on their own. */
function walk(reading, tokens, deep) {
  const state = { command: true, pattern: false, cases: 0, deep, prefix: [] };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.redir) continue;
    if (state.pattern) {
      if (isOp(token, ')')) Object.assign(state, { pattern: false, command: true });
      else if (isWord(token, 'esac')) Object.assign(state, { pattern: false, command: false, cases: state.cases - 1 });
    } else if (token.op) {
      state.pattern = CASE_BREAKS.has(token.value) && state.cases > 0;
      state.command = true;
    } else if (state.command) {
      i = readCommand(reading, tokens, i, state);
    }
  }
  if (!deep) return;
  for (const token of tokens) {
    for (const sub of token.subs || []) walk(reading, sub, deep);
  }
}

function readScript(reading, source, lineAt, deep) {
  const outer = { source: reading.source, lineAt: reading.lineAt, expansions: reading.expansions };
  Object.assign(reading, { source, lineAt });
  const tokens = tokenize(source, { shell: true });
  // Where this script itself expands a variable.
  reading.expansions = tokens.reads;
  for (const error of tokens.errors) {
    const detail = error.what === 'nesting' ? 'nesting too deep to read' : `unterminated ${error.what}`;
    reading.problems.push({ reason: 'unparsed_shell', line: lineAt(error.at), detail });
  }
  walk(reading, tokens, deep);
  if (reading.record) {
    for (const read of tokens.reads) reading.reads.push({ ...read, line: lineAt(read.at) });
  }
  Object.assign(reading, outer);
}

/**
 * What a shell fence runs: `calls` (`{ name, args, line }`), the function names
 * it defines, and the problems that kept it from being read as shell. Also the
 * variables it expands, `reads` (`{ name, at, line, guarded, tested }`, `tested`
 * inside a `[ -n … ]`, `[ -z … ]` or `[[ … ]]`), and the ones it gives a value,
 * `assignments` (`{ name, at, line }`); `at` is an offset in the fence body
 * (#7474). `childReads` (`{ name, line, at, guarded, op }`) are the names that
 * a child shell's script (`-c`, a heredoc) reads and neither it nor its
 * command's prefix sets, `childAssignments` (`{ name, line }`) what it assigns.
 * The reads and assignments of `eval` and `trap` are the block's own (#6055).
 */
function readFence(fence) {
  const reading = {
    calls: [], definitions: new Set(), problems: [], reads: [], childReads: [], childAssignments: [], assignments: [],
    tests: [], expansions: [], record: true, source: '', lineAt: null,
  };
  readScript(reading, fence.body, lineMap(fence), true);
  for (const read of reading.reads) read.tested = reading.tests.some((t) => t.from <= read.at && read.at < t.to);
  // `${X:=v}` assigns where it stands.
  for (const { name, at, line, op } of reading.reads) {
    if (op === '=' || op === ':=') reading.assignments.push(placed(reading, { name, at, line }, at));
  }
  reading.calls.sort((a, b) => a.line - b.line);
  return reading;
}

const commandCalls = (fence) => readFence(fence).calls;

/** The judged calls a fence with no language would make, if it is shell. */
function refusedCallsOfUntagged(fence) {
  const reading = { calls: [] };
  const lineAt = lineMap(fence);
  const problems = readJudged(reading, fence.body, lineAt, { strict: true });
  // One unbalanced quote (`echo don't`) or pseudo code (`Agent(y)`) hides every
  // line: read them one by one. Such a fence may hold prose, so a refused
  // command counts only with arguments that fit it.
  if (problems.length) {
    let start = 0;
    for (const line of fence.body.split('\n')) {
      const at = start;
      const read = { calls: [] };
      readJudged(read, line, () => lineAt(at), { strict: true });
      reading.calls.push(...read.calls.filter(argumentsFit));
      start += line.length + 1;
    }
  }
  return reading.calls;
}

// Whether `args` are what the refused command takes: for find a path or an
// option, for timeout a duration (or a variable holding one) or an option
// first. A call of any other command fits.
function argumentsFit({ name, args }) {
  if (name === 'find') return args.some((arg) => /^[-.~$]/.test(arg) || arg.includes('/'));
  if (name === 'timeout' || name === 'gtimeout') return /^(-|\$|\d+(\.\d+)?[smhd]?$)/.test(args[0] ?? '');
  return true;
}

module.exports = {
  SURFACES,
  markdownFiles,
  shippedFiles,
  fencedBlocks,
  shellFences,
  logicalLines,
  readFence,
  commandCalls,
  refusedCallsOfUntagged,
};
