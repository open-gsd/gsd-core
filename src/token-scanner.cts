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
 * - a marker in a command that feeds a pipe, `>(` or is itself inside `<(...)` (`echo "${X}" | sh`, `source <(echo "${X}")`): the reader is
 *   never judged, so no list of consumers exists. A quoted or escaped `>` or `<` is a literal word, not a redirection.
 * A `&` or `|` of a redirection (`2>&1`, `&>`) does not end the command; the `(` of `<(` or `>(` starts a command that the matching `)` ends.
 */
export function firstUnprovenMarker(raw: string, marker: RegExp): string | undefined {
  // `sh` deletes an unescaped backslash-newline pair before it tokenizes, so `$\<nl>(` is `$(` and `$\<nl>NAME` is a marker.
  const command = withoutLineContinuations(raw);
  const markerAt = (i: number): string | undefined => {
    const found = marker.exec(command.slice(i));
    return found?.index === 0 ? found[1] : undefined;
  };
  let quote = '';
  let depth = 0;
  let wordStart = 0;
  let commandStart = 0;
  const isRedirectionChar = redirectionTracker();
  // The marker that the command in progress carries, and the open `<(` and `>(` texts with the command that holds each.
  let carried: string | undefined;
  const procs: { outer: number; carried: string | undefined; reads: boolean }[] = [];
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const here = markerAt(i);
    if (here && quote === '"') carried ??= here;
    if (quote === "'") {
      if (here) return here;
      if (c === "'") quote = '';
    } else if (c === '\\') {
      const escaped = markerAt(i + 1);
      if (escaped) return escaped;
      i++;
    } else if (here && (quote !== '"' || command[i - 1] === '$')) {
      return here;
    } else if (here && quote === '"' && (procs.some((p) => p.reads) || command.startsWith('${!', i) || (depth > 0 && !/^:[-=?+]$/.test(command.slice(i - 2, i))) || !allowedPosition(command.slice(commandStart, wordStart), command.slice(wordStart, i)))) {
      return here;
    } else if (isUnreadConstruct(command, i, quote, depth)) {
      return marker.exec(command.slice(i))?.[1];
    } else if (command.startsWith('${', i)) {
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
    } else if (quote === '"') {
      if (c === '"') quote = '';
    } else if (c === "'" && !procs.some((p) => p.reads) && isScriptWord(command.slice(commandStart, wordStart))) {
      const end = command.indexOf("'", i + 1);
      const script = command.slice(i + 1, end < 0 ? undefined : end);
      const unproven = firstUnprovenMarker(script, marker);
      if (unproven) return unproven;
      // The script's marker is the command's own: a pipe after this command carries it on.
      carried ??= marker.exec(script)?.[1];
      i = end < 0 ? command.length : end;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (depth === 0 && /[\s;&|()]/.test(c)) {
      wordStart = i + 1;
      const redirects = isRedirectionChar(command, i);
      // The command that carries the marker feeds a pipe, or `>(`: whatever reads it is never judged.
      const feeds = (c === '|' && !redirects && command[i - 1] !== '|' && command[i + 1] !== '|') || (c === '(' && redirects && command[i - 1] === '>');
      if (feeds && carried) return carried;
      // The text inside `<(...)` or `>(...)` is a command of its own; the `)` returns to the outer command.
      if (redirects && c === '(') {
        procs.push({ outer: commandStart, carried, reads: command[i - 1] === '<' });
        commandStart = i + 1;
        carried = undefined;
      } else if (redirects && c === ')') {
        const open = procs.pop();
        if (open) ({ outer: commandStart, carried } = open);
      } else if (/[;&|()\n]/.test(c) && !redirects) {
        commandStart = i + 1;
        carried = undefined;
      }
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

/** A quoted or escaped `<` or `>` is a literal character, not a redirection: the word keeps a NUL in its place, so `REDIRECTION_WORD` never reads it. */
const literalWord = (c: string): string => (c === '<' || c === '>' ? '\0' : c);

/**
 * The commands of a shell text, each as its words: split at command separators (`;`, `&`, `|`, parentheses, newline;
 * not the ones of a redirection, except the `(` of `<(` and `>(`) and at blanks outside quotes, with quotes and backslashes dropped (`"eval"`, `\sh`, `A="x y"` is the word `A=x y`).
 * `fed` marks a command that reads input: one that a `|` starts, and the one that `<(` or `>(` hands its text to.
 * A quoted or escaped `<` or `>` is a literal character of the word (`literalWord`).
 */
function shellCommands(text: string): { words: string[]; fed: boolean }[] {
  const commands: { words: string[]; fed: boolean }[] = [{ words: [], fed: false }];
  // `cur` is the command that takes the next word; the words after a `)` that closes `<(` or `>(` go back to the command that holds it.
  let cur = 0;
  const holders: number[] = [];
  let word = '';
  let inWord = false;
  let quote = '';
  const isRedirectionChar = redirectionTracker();
  const endWord = (): void => {
    if (inWord) commands[cur].words.push(word);
    word = '';
    inWord = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'" || (c !== '\\' && quote === '"')) {
      if (c === quote) quote = '';
      else word += literalWord(c);
    } else if (c === '\\') {
      word += literalWord(text[++i] ?? '');
      inWord = true;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (/[\s;&|()]/.test(c)) {
      const redirects = isRedirectionChar(text, i);
      if (redirects && c !== '(' && c !== ')') {
        word += c;
        inWord = true;
        continue;
      }
      // The `<` or `>` of `<(` and `>(` is no redirection word; the `(` still starts a command: the text inside runs as one.
      const opens = redirects && c === '(';
      if (opens) {
        word = word.slice(0, -1);
        inWord = word !== '';
      }
      endWord();
      if (redirects && c === ')') {
        cur = holders.pop() ?? cur;
        continue;
      }
      const prev = text[i - 1] ?? '';
      if (c === ' ' || c === '\t') continue;
      // `cmd <(...)` reads the text inside; `>(...)` is the command that reads what goes out.
      if (opens && prev === '<') commands[cur].fed = true;
      if (opens) holders.push(cur);
      const reads = (c === '|' && prev !== '|' && text[i + 1] !== '|') || (c === '&' && prev === '|') || (opens && prev === '>');
      commands.push({ words: [], fed: reads });
      cur = commands.length - 1;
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
export const KEYWORDS: readonly string[] = ['!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'exec'];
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
 * A command that carries a placeholder never feeds a pipe, `>(` or `<(...)`: the placeholder is refused there, whatever reads it.
 */
export const DATA_COMMANDS: readonly string[] = ['test', '[', 'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'stat', 'cd', 'touch', 'grep', 'diff', 'cmp'];
/** The flags of `python` that take no argument and run no code, so a script word may follow them (`python3 -I check.py`). */
export const PYTHON_FLAGS: readonly string[] = ['-I', '-E', '-s', '-B', '-u', '-S', '-O'];
export const SHELL_COMMANDS: readonly string[] = ['sh', 'bash', 'dash', 'ksh', 'zsh'];
export const SCRIPT_COMMANDS: readonly string[] = [...SHELL_COMMANDS, 'node', 'python', 'python3', 'perl', 'ruby', 'php', 'Rscript'];
export const BLOCKED_DATA_OPTIONS: Readonly<Record<string, readonly string[]>> = { test: ['-v', '-R'], '[': ['-v', '-R'], printf: ['-v'] };

/** The options of `find` that may stand before its path operand. */
export const FIND_PATH_FLAGS: readonly string[] = ['-H', '-L', '-P'];

/** The words of a command that are arguments: leading assignments and reserved words, and every redirection with its target, dropped. */
function commandWords(words: string[]): string[] {
  const out: string[] = [];
  for (let j = 0; j < words.length; j += REDIRECTION_WORD.test(words[j]) ? redirectionSkip(words[j]) : 1) {
    if (REDIRECTION_WORD.test(words[j])) continue;
    if (out.length === 0 && (ASSIGNMENT.test(words[j]) || KEYWORDS.includes(words[j]))) continue;
    out.push(words[j]);
  }
  return out;
}

/** True when `args` (the words of a command) hold a script runner and its script word: `node check.js`, `sh -c 'x'`. */
function pastScript(args: string[]): boolean {
  const name = baseName(args[0]);
  // The script of `sh -c` sees the later words as `$1`...: its own pipes would carry them (`sh -c 'echo "$1" | sh' sh "${X}"`).
  if (SHELL_COMMANDS.includes(name) && args[1] === '-c') return args.length >= 3 && !/^[-+]/.test(args[2]) && !feedsAny(args[2]);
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

/** True when a command of `text` reads a pipe or `<(...)`. */
const feedsAny = (text: string): boolean => shellCommands(text).some(({ fed }) => fed);

/** A construct at `i` whose quoting `firstUnprovenMarker` does not follow: a marker after it is unprovable. */
function isUnreadConstruct(command: string, i: number, quote: string, depth: number): boolean {
  const c = command[i];
  const two = command.slice(i, i + 2);
  if (two === '$(' || c === '`') return true;
  if (quote === '' && (two === "$'" || two === '<<' || two === '((')) return true;
  if (depth > 0) return c === "'" || c === '"';
  return c === '#' && quote === '' && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]));
}
