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
 * - a marker in a double-quoted position outside the allowed ones (`allowedPosition`, the one allow rule below);
 * - a text that holds a marker anywhere and also holds a form that can hand a word to another command or that the walk
 *   cannot read (`isRefusedForm`): a pipe, `(`, a standalone `{` or `}`, `$(`, a backtick, `<<`, `$'`, a quote inside `${...}`.
 *   The check keeps no state: a reader that a command reaches only through such a form is never judged, so no list of readers exists.
 *   A `#` that starts a word ends the line for the walk; a marker in that comment is refused.
 * A text without a marker is never refused.
 */
export function firstUnprovenMarker(raw: string, marker: RegExp): string | undefined {
  // `sh` deletes an unescaped backslash-newline pair before it tokenizes, so `$\<nl>(` is `$(` and `$\<nl>NAME` is a marker.
  const command = withoutLineContinuations(raw);
  const markerAt = (i: number): string | undefined => {
    const found = marker.exec(command.slice(i));
    return found?.index === 0 ? found[1] : undefined;
  };
  const holds = marker.exec(command)?.[1];
  if (holds === undefined) return undefined;
  let quote = '';
  let depth = 0;
  let wordStart = 0;
  let commandStart = 0;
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
    } else if (here && quote === '"' && (command.startsWith('${!', i) || (depth > 0 && !/^:[-=?+]$/.test(command.slice(i - 2, i))) || !allowedPosition(command.slice(commandStart, wordStart), command.slice(wordStart, i)))) {
      return here;
    } else if (isComment(command, i, quote, depth)) {
      const end = command.indexOf('\n', i);
      const comment = command.slice(i, end < 0 ? undefined : end);
      if (marker.test(comment)) return marker.exec(comment)?.[1];
      i = end < 0 ? command.length : end - 1;
    } else if (isRefusedForm(command, i, quote, depth)) {
      return holds;
    } else if (command.startsWith('${', i)) {
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
    } else if (quote === '"') {
      if (c === '"') quote = '';
    } else if (c === "'" && isScriptWord(command.slice(commandStart, wordStart))) {
      const end = command.indexOf("'", i + 1);
      const unproven = firstUnprovenMarker(command.slice(i + 1, end < 0 ? undefined : end), marker);
      if (unproven) return unproven;
      i = end < 0 ? command.length : end;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (depth === 0 && /[\s;&|)]/.test(c)) {
      wordStart = i + 1;
      // The `&` of `2>&1`, `>&2` and `&>` is part of a redirection, not the end of a command.
      if (/[;&|)\n]/.test(c) && !(c === '&' && (/[<>]/.test(command[i - 1] ?? '') || command[i + 1] === '>'))) commandStart = i + 1;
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

/** A quoted or escaped `<` or `>` is a literal character, not a redirection: the word keeps a NUL in its place, so `REDIRECTION_WORD` never reads it. */
const literalWord = (c: string): string => (c === '<' || c === '>' ? '\0' : c);

/**
 * The words of one command text: split at blanks outside quotes, with quotes and backslashes dropped (`"eval"`, `\sh`, `A="x y"` is the word `A=x y`).
 * A quoted or escaped `<` or `>` is a literal character of the word (`literalWord`). The text holds no unquoted separator: the walk starts a command at each one.
 */
function shellWords(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote = '';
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
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** A redirection word (`2>&1`, `>out`, `&>`): not an argument of the command; one that ends in its operator (`>`, `2>`, `>|`) takes the next word as its target. */
const REDIRECTION_WORD = /^(?:\d{0,9}|&)[<>]/;
const redirectionSkip = (word: string): number => 1 + Number(/[<>|]$/.test(word));
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}\+?=/;
export const KEYWORDS: readonly string[] = ['!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'exec'];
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
 * A text that holds a placeholder holds no form that hands a word to another command (`isRefusedForm`): the placeholder is refused, whatever reads it.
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

/** The positional parameters of a `sh -c` script: the words after the script reach it as these. */
const POSITIONAL = /\$\{?([1-9@*#])/;

/** True when `args` (the words of a command) hold a script runner and its script word: `node check.js`, `sh -c 'x'`. */
function pastScript(args: string[]): boolean {
  const name = baseName(args[0]);
  // The script of `sh -c` is judged like the command text, with its `$1` as the marker: `sh -c 'echo "$1" | sh' sh "${X}"` is refused.
  if (SHELL_COMMANDS.includes(name) && args[1] === '-c') return args.length >= 3 && !/^[-+]/.test(args[2]) && firstUnprovenMarker(args[2], POSITIONAL) === undefined;
  if (!SCRIPT_COMMANDS.includes(name)) return false;
  let script = 1;
  while (name.startsWith('python') && PYTHON_FLAGS.includes(args[script])) script++;
  return args.length > script && !/^[-+]/.test(args[script]);
}

/** True when a double-quoted placeholder in the word `current`, after the words of `head` (the text of its command), sits in an allowed position. */
function allowedPosition(head: string, current: string): boolean {
  const words = shellWords(head);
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
  const args = commandWords(shellWords(head));
  const name = baseName(args[0] ?? '');
  return (args.length === 1 && (name === 'eval' || name === 'trap')) || (args.length === 2 && args[1] === '-c' && SHELL_COMMANDS.includes(name));
}

/** A `#` that starts a word, outside quotes and `${...}`: the rest of the line is a comment. */
function isComment(command: string, i: number, quote: string, depth: number): boolean {
  return command[i] === '#' && quote === '' && depth === 0 && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]));
}

/**
 * A form at `i` that the check refuses in a text that holds a marker: one that can hand a word to another command or run it (a pipe, `(`
 * of `(...)`, `<(`, `>(`, `$(` and `((`; a standalone `{` or `}`; a backtick), or whose quoting the walk does not follow (`<<`, `$'`, a quote inside `${...}`).
 * `||` and `&&` stay: no command word reads the output of the one before it. A `)` alone is the end of a `case` pattern, since every opener is refused.
 */
function isRefusedForm(command: string, i: number, quote: string, depth: number): boolean {
  const c = command[i];
  const two = command.slice(i, i + 2);
  if (two === '$(' || c === '`') return true;
  if (quote === '') {
    const prev = command[i - 1] ?? '';
    const next = command[i + 1] ?? '';
    if (two === "$'" || two === '<<' || c === '(') return true;
    if (c === '|' && prev !== '|' && next !== '|') return true;
    if ((c === '{' || c === '}') && /^[\s;&|]?$/.test(prev) && /^[\s;&|]?$/.test(next)) return true;
  }
  return depth > 0 && (c === "'" || c === '"');
}
