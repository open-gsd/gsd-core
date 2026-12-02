/**
 * token-scanner.cts — the tokenizer-first seam for stateful grammars (ADR-3212
 * §4, epic #3212 Phase 3, #3414).
 *
 * Source in src/token-scanner.cts, compiled to gsd-core/bin/lib/token-scanner.cjs
 * (gitignored), per the repo's ADR-457 build-at-publish convention.
 *
 * Generalizes the proven `hooks/lib/git-cmd.js` token-walk (#3129 — "has not
 * re-opened") into a primitive other stateful-grammar consumers can share.
 * `git-cmd.js` migrates onto `tokenizeShellLike` with zero behavior change
 * (ADR §6); its own env-prefix/flag/subcommand walk logic stays put — only
 * the character-level tokenizer moves here.
 *
 * `indentWidth` is the primitive `src/decisions.cts`'s #3169 fix needs: a
 * decision-bullet list can NEST (a bullet elaborating on an already-open
 * decision, indented deeper than it), and a per-line regex cannot see that
 * nesting — only tracking indentation relative to the currently-open
 * decision can (ADR §4 criterion 1). See
 * .gsd/phase/chore-3414-tokenizer-first-seam/40-design.md §1.3 for the
 * disproven bold-run-content-classification alternative and why nesting
 * depth, not bullet content, is the actual distinguishing signal.
 */

/**
 * Tokenize a shell-like command string: whitespace-split, with single- and
 * double-quoted spans taken as one token each. No escape handling, no
 * brace/variable expansion — matches `hooks/lib/git-cmd.js`'s original
 * `tokenize()` exactly (parity-asserted in tests/token-scanner.test.cjs).
 */
export function tokenizeShellLike(cmd: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = cmd.length;

  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) i++;
    if (i >= len) break;

    let token = '';
    while (i < len && !/\s/.test(cmd[i])) {
      if (cmd[i] === "'") {
        i++;
        while (i < len && cmd[i] !== "'") token += cmd[i++];
        if (i < len) i++;
      } else if (cmd[i] === '"') {
        i++;
        while (i < len && cmd[i] !== '"') token += cmd[i++];
        if (i < len) i++;
      } else {
        token += cmd[i++];
      }
    }
    if (token) tokens.push(token);
  }

  return tokens;
}

/**
 * Count a line's leading whitespace width. Tabs count as one column each
 * (not expanded) — matches `src/decisions.cts`'s existing continuation-line
 * check (`/^[ \t]/`), which never expanded tabs either; this function does
 * not introduce a new tab-width policy.
 */
export function indentWidth(line: string): number {
  const match = line.match(/^[ \t]*/);
  return match ? match[0].length : 0;
}

/**
 * The name of the first `marker` (a `$name` or `${name`; capture group 1 is the name) that the walk cannot
 * prove `sh` expands, or `undefined` when every marker sits in plain double quotes. A conservative refusal,
 * not a shell parser (ADR-3212 §4). The walk follows only `'`, `"`, a backslash and `${...}` depth. It refuses:
 * - a marker outside plain double quotes (unquoted, single-quoted, escaped, or after `$`). The one single-quoted
 *   text read instead is the script word of `sh -c`, `eval` or `trap`; the walk checks that text on its own;
 * - a marker after a construct whose quoting the walk does not follow: `$(`, a backtick, `<<`, `((`, `$'`, a quote
 *   inside `${...}`, or a `#` that starts a word;
 * - a double-quoted marker outside the allowed positions (`allowedPosition`, the one allow rule below);
 * - any marker in a text with an unsafe consumer: a command that reads a pipe or `<(...)` and is no data command, script runner or
 *   `xargs` with a delimiter option (`echo "${X}" | sh`, `source <(...)`; `safeConsumer`).
 * A `&` or `|` of a redirection (`2>&1`, `&>`) does not end the command; the `(` of `<(` or `>(` starts a command that the matching `)` ends.
 */
export function firstUnprovenMarker(raw: string, marker: RegExp): string | undefined {
  // `sh` deletes an unescaped backslash-newline pair before it tokenizes, so `$\<nl>(` is `$(` and `$\<nl>NAME` is a marker.
  const command = withoutLineContinuations(raw);
  const markerAt = (i: number): string | undefined => {
    const found = marker.exec(command.slice(i));
    return found?.index === 0 ? found[1] : undefined;
  };
  const unsafeConsumer = hasUnsafeConsumer(command);
  let quote = '';
  let depth = 0;
  let wordStart = 0;
  let commandStart = 0;
  const isRedirectionChar = redirectionTracker();
  const outerStarts: number[] = [];
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const here = markerAt(i);
    if (quote === "'") {
      if (here) return here;
      if (c === "'") quote = '';
    } else if (c === '\\') {
      const escaped = markerAt(i + 1);
      if (escaped) return escaped;
      i++;
    } else if (here && (quote !== '"' || command[i - 1] === '$')) {
      return here;
    } else if (here && quote === '"' && (unsafeConsumer || command.startsWith('${!', i) || (depth > 0 && !/^:[-=?+]$/.test(command.slice(i - 2, i))) || !allowedPosition(command.slice(commandStart, wordStart), command.slice(wordStart, i)))) {
      return here;
    } else if (isUnreadConstruct(command, i, quote, depth)) {
      return marker.exec(command.slice(i))?.[1];
    } else if (command.startsWith('${', i)) {
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
    } else if (quote === '"') {
      if (c === '"') quote = '';
    } else if (c === "'" && !unsafeConsumer && isScriptWord(command.slice(commandStart, wordStart))) {
      const end = command.indexOf("'", i + 1);
      const unproven = firstUnprovenMarker(command.slice(i + 1, end < 0 ? undefined : end), marker);
      if (unproven) return unproven;
      i = end < 0 ? command.length : end;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (depth === 0 && /[\s;&|()]/.test(c)) {
      wordStart = i + 1;
      const redirects = isRedirectionChar(command, i);
      // The text inside `<(...)` or `>(...)` is a command of its own; the `)` returns to the outer command.
      if (redirects && c === '(') {
        outerStarts.push(commandStart);
        commandStart = i + 1;
      } else if (redirects && c === ')') commandStart = outerStarts.pop() ?? commandStart;
      else if (/[;&|()\n]/.test(c) && !redirects) commandStart = i + 1;
    }
  }
  return undefined;
}

/**
 * `raw` without its line continuations: `sh` deletes a backslash-newline pair, unless the backslash is itself escaped
 * (an even run of backslashes before the newline keeps the newline). A scan, not a regex: no quantifier reads the text.
 */
function withoutLineContinuations(raw: string): string {
  const out: string[] = [];
  let run = 0;
  for (const c of raw) {
    if (c === '\n' && run % 2 === 1) out.pop();
    else out.push(c);
    run = c === '\\' ? run + 1 : 0;
  }
  return out.join('');
}

/**
 * A walk's test for a separator character that is part of a redirection, not the end of a command: the `&`, `|` or `(` of
 * `2>&1`, `>&2`, `&>`, `>|`, `<(`, `>(`, and the `)` that closes `<(` or `>(`. The walks then start a command at that `(`. Call it for each separator of one text, in order.
 */
function redirectionTracker(): (text: string, i: number) => boolean {
  let procSubst = 0;
  return (text, i) => {
    const c = text[i];
    const prev = text[i - 1] ?? '';
    const opens = c === '(' && /[<>]/.test(prev);
    const redirects = (c === '&' && (/[<>]/.test(prev) || text[i + 1] === '>')) || (c === '|' && prev === '>') || opens || (c === ')' && procSubst > 0);
    if (opens) procSubst++;
    else if (redirects && c === ')') procSubst--;
    return redirects;
  };
}

const XARGS_WORD = /(?:^|\/)xargs$/;
/** `xargs` short options whose argument is the rest of the group (`-n1`) or, when the group ends there, the next word (`-n 1`). */
const XARGS_ARG_OPTIONS = 'nPILsEa';
/** `xargs` short options whose optional argument is always attached (`-eEOF`, `-i{}`, `-l2`). */
const XARGS_ATTACHED_OPTIONS = 'eil';
/** `xargs` long options that take their argument as the next word (`--max-args 1`) unless it follows `=`. */
const XARGS_LONG_ARG_OPTIONS = new Set(['--max-args', '--max-procs', '--max-lines', '--max-chars', '--arg-file', '--process-slot-var']);

/**
 * The commands of a shell text, each as its words: split at command separators (`;`, `&`, `|`, parentheses, newline;
 * not the ones of a redirection, except the `(` of `<(` and `>(`) and at blanks outside quotes, with quotes and backslashes dropped (`"eval"`, `\sh`, `A="x y"` is the word `A=x y`).
 * `fed` marks a command that reads input: one that a `|` starts, and the one that `<(` or `>(` hands its text to.
 */
function shellCommands(text: string): { words: string[]; fed: boolean }[] {
  const commands: { words: string[]; fed: boolean }[] = [{ words: [], fed: false }];
  let word = '';
  let inWord = false;
  let quote = '';
  const isRedirectionChar = redirectionTracker();
  const endWord = (): void => {
    if (inWord) commands[commands.length - 1].words.push(word);
    word = '';
    inWord = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'" || (c !== '\\' && quote === '"')) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '\\') {
      word += text[++i] ?? '';
      inWord = true;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (/[\s;&|()]/.test(c)) {
      // The `(` of `<(` and `>(` still starts a command: the text inside runs as one.
      if (isRedirectionChar(text, i) && c !== '(') {
        word += c;
        inWord = true;
      } else {
        endWord();
        const prev = text[i - 1] ?? '';
        // `cmd <(...)` reads the text inside; `>(...)` is the command that reads what goes out.
        if (c === '(' && prev === '<') commands[commands.length - 1].fed = true;
        const reads = (c === '|' && prev !== '|' && text[i + 1] !== '|') || (c === '&' && prev === '|') || (c === '(' && prev === '>');
        if (c !== ' ' && c !== '\t') commands.push({ words: [], fed: reads });
      }
    } else {
      word += c;
      inWord = true;
    }
  }
  endWord();
  return commands;
}

/** A redirection word (`2>&1`, `>out`, `&>`): not an argument of the command; one that ends in its operator (`>`, `2>`, `>|`) takes the next word as its target. */
const REDIRECTION_WORD = /^(?:\d{0,9}|&)[<>]/;
const redirectionSkip = (word: string): number => 1 + Number(/[<>|]$/.test(word));
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}\+?=/;
const KEYWORDS = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'exec']);
const baseName = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

/**
 * The ONE allow rule (docs/reference/gate-predicates.md, "Allowed positions", lists the same names; a parity test holds both).
 * A double-quoted placeholder is accepted only in these positions; every other position is refused:
 * - an assignment value (`d="${X}"`) or the target of a redirection (`> "${X}"`);
 * - an argument of a DATA command: `test` and `[` (not with `-v` or `-R`), `echo`, `printf` (not with `-v`), `cat`, `head`,
 *   `tail`, `wc`, `ls`, `stat`, `cd`, `touch`, `grep`, `diff`, `cmp`; or the path operand of `find` (no test or action before it);
 * - a command behind `exec` or a reserved word, and a marker inside `${...}` only as the word after `:-`, `:=`, `:?` or `:+`;
 * - an argument that follows the script of a script runner: `node check.js "${X}"`, `sh check.sh "${X}"`, `sh -c 'script' name "${X}"`
 *   (the runner takes no option before the script, and a shell only the exact `-c`).
 * A command that reads a pipe or `<(...)` is a consumer; a placeholder anywhere in a text with an unsafe consumer is refused.
 * A consumer is safe when it is a DATA command, a script runner with a script word, or `xargs` with a delimiter option whose utility is safe.
 */
export const DATA_COMMANDS: readonly string[] = ['test', '[', 'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'stat', 'cd', 'touch', 'grep', 'diff', 'cmp'];
/** The flags of `python` that take no argument and run no code, so a script word may follow them (`python3 -I check.py`). */
export const PYTHON_FLAGS: readonly string[] = ['-I', '-E', '-s', '-B', '-u', '-S', '-O'];
export const SHELL_COMMANDS: readonly string[] = ['sh', 'bash', 'dash', 'ksh', 'zsh'];
export const SCRIPT_COMMANDS: readonly string[] = [...SHELL_COMMANDS, 'node', 'python', 'python3', 'perl', 'ruby', 'php', 'Rscript'];
const BLOCKED_DATA_OPTIONS: Readonly<Record<string, readonly string[]>> = { test: ['-v', '-R'], '[': ['-v', '-R'], printf: ['-v'] };

/** The options of `find` that may stand before its path operand. */
const FIND_PATH_FLAGS: readonly string[] = ['-H', '-L', '-P'];

/** The words of a command that are arguments: leading assignments and reserved words, and every redirection with its target, dropped. */
function commandWords(words: string[]): string[] {
  const out: string[] = [];
  for (let j = 0; j < words.length; j += REDIRECTION_WORD.test(words[j]) ? redirectionSkip(words[j]) : 1) {
    if (REDIRECTION_WORD.test(words[j])) continue;
    if (out.length === 0 && (ASSIGNMENT.test(words[j]) || KEYWORDS.has(words[j]))) continue;
    out.push(words[j]);
  }
  return out;
}

/** True when `args` (the words of a command) hold a script runner and its script word: `node check.js`, `sh -c 'x'`. */
function pastScript(args: string[]): boolean {
  const name = baseName(args[0]);
  // The script of `sh -c` sees the later words as `$1`...: its own pipes must not split them (`sh -c 'echo "$1" | xargs ls' sh "${X}"`).
  if (SHELL_COMMANDS.includes(name) && args[1] === '-c') return args.length >= 3 && !/^[-+]/.test(args[2]) && !hasUnsafeConsumer(args[2]);
  if (!SCRIPT_COMMANDS.includes(name)) return false;
  let script = 1;
  while (name.startsWith('python') && PYTHON_FLAGS.includes(args[script])) script++;
  return args.length > script && !/^[-+]/.test(args[script]);
}

/** True when a double-quoted placeholder in the word `current`, after the words of `head` (the text of its command), sits in an allowed position. */
function allowedPosition(head: string, current: string): boolean {
  const words = shellCommands(head)[0].words;
  const last = words[words.length - 1] ?? '';
  if (REDIRECTION_WORD.test(current) || (REDIRECTION_WORD.test(last) && /[<>|]$/.test(last))) return true;
  const args = commandWords(words);
  if (args.length === 0) return ASSIGNMENT.test(current);
  const name = baseName(args[0]);
  if (DATA_COMMANDS.includes(name)) return !(BLOCKED_DATA_OPTIONS[name] ?? []).some((option) => args.includes(option));
  // `find` takes the placeholder only as a path operand, before any test or action (`-exec` runs a command).
  if (name === 'find') return args.slice(1).every((word) => FIND_PATH_FLAGS.includes(word));
  return pastScript(args);
}

/** True when the single-quoted word after `head` is the one script that a shell reads on its own: the script of `sh -c`, `eval` or `trap`. */
function isScriptWord(head: string): boolean {
  const args = commandWords(shellCommands(head)[0].words);
  const name = baseName(args[0] ?? '');
  return (args.length === 1 && (name === 'eval' || name === 'trap')) || (args.length === 2 && args[1] === '-c' && SHELL_COMMANDS.includes(name));
}

/**
 * True when the xargs option word at `words[j]` (starting with `-`) sets a null or custom delimiter. `skip` is how many
 * following words the option takes as its argument, so `xargs -n 1 -0` and `xargs -0r` read as `-0` is the option.
 */
function xargsOption(words: string[], j: number): { delimited: boolean; skip: number } {
  const word = words[j];
  if (word === '--null' || word.startsWith('--delimiter')) return { delimited: true, skip: 0 };
  if (word.startsWith('--')) return { delimited: false, skip: XARGS_LONG_ARG_OPTIONS.has(word) ? 1 : 0 };
  for (let k = 1; k < word.length; k++) {
    if (word[k] === '0') return { delimited: true, skip: 0 };
    if (word[k] === 'd') return { delimited: true, skip: k === word.length - 1 ? 1 : 0 };
    if (XARGS_ATTACHED_OPTIONS.includes(word[k])) return { delimited: false, skip: 0 };
    if (XARGS_ARG_OPTIONS.includes(word[k])) return { delimited: false, skip: k === word.length - 1 ? 1 : 0 };
  }
  return { delimited: false, skip: 0 };
}

/** True when a command that reads a pipe or `<(...)` takes that input as data (see the allow rule). */
function safeConsumer(words: string[]): boolean {
  const args = commandWords(words);
  if (args.length === 0) return true;
  if (DATA_COMMANDS.includes(baseName(args[0]))) return true;
  if (!XARGS_WORD.test(args[0])) return pastScript(args);
  let j = 1;
  let delimited = false;
  while (j < args.length && args[j].startsWith('-') && args[j] !== '--') {
    const option = xargsOption(args, j);
    delimited = delimited || option.delimited;
    j += 1 + option.skip;
  }
  if (args[j] === '--') j++;
  return delimited && (j >= args.length || safeConsumer(args.slice(j)));
}

/** True when a command of `text` reads a pipe or `<(...)` and is no safe consumer. */
function hasUnsafeConsumer(text: string): boolean {
  return shellCommands(text).some(({ words, fed }) => fed && !safeConsumer(words));
}

/** True when a command of the text runs `xargs` (a word of the command): the refusal message then names the `-0` spelling. */
export function runsXargs(command: string): boolean {
  return shellCommands(command).some(({ words }) => words.some((w) => XARGS_WORD.test(w)));
}

/** A construct at `i` whose quoting `firstUnprovenMarker` does not follow: a marker after it is unprovable. */
function isUnreadConstruct(command: string, i: number, quote: string, depth: number): boolean {
  const c = command[i];
  const two = command.slice(i, i + 2);
  if (two === '$(' || c === '`') return true;
  if (quote === '' && (two === "$'" || two === '<<' || two === '((')) return true;
  if (depth > 0) return c === "'" || c === '"';
  return c === '#' && quote === '' && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]));
}
