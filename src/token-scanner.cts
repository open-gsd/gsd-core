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
 * - a double-quoted marker in text a command runs as code, by the one rule of `codePosition`;
 * - any marker in a command line that runs `xargs` without a delimiter option (`-0`, `-d`, `--null`, `--delimiter`), or that
 *   feeds a shell or an interpreter from its input (`echo "${X}" | sh`, `source <(...)`; `readsStdin`).
 * A `&` or `|` of a redirection (`2>&1`, `&>`) does not end the command; the `(` of `<(` or `>(` starts a command that the matching `)` ends.
 */
export function firstUnprovenMarker(raw: string, marker: RegExp): string | undefined {
  // `sh` deletes an unescaped backslash-newline pair before it tokenizes, so `$\<nl>(` is `$(` and `$\<nl>NAME` is a marker.
  const command = withoutLineContinuations(raw);
  const markerAt = (i: number): string | undefined => {
    const found = marker.exec(command.slice(i));
    return found?.index === 0 ? found[1] : undefined;
  };
  const splitsArgs = splitsWithXargs(command) || readsStdin(command);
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
    } else if (here && quote === '"' && (splitsArgs || codeKind(command.slice(commandStart, wordStart)) !== NO_CODE)) {
      return here;
    } else if (isUnreadConstruct(command, i, quote, depth)) {
      return marker.exec(command.slice(i))?.[1];
    } else if (command.startsWith('${', i)) {
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
    } else if (quote === '"') {
      if (c === '"') quote = '';
    } else if (c === "'" && !splitsArgs && codeKind(command.slice(commandStart, wordStart)) === RECURSE) {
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

const isAsciiLetter = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
/**
 * How many following words the option word `word` takes as arguments: one per `o` or `O` of a `-`/`+` group of letters
 * (`-o pipefail`, `+o errexit`, `-O extglob`, `-eo pipefail`, `-oo pipefail errexit`), as the shell reads the group letter by letter.
 * A long option (`--noprofile`) has no such letter.
 */
function optionArgCount(word: string): number {
  if (SHELL_LONG_ARG_OPTIONS.has(word)) return 1;
  const letters = [...word.slice(1)];
  return (word[0] === '-' || word[0] === '+') && letters.every(isAsciiLetter) ? letters.filter((ch) => ch === 'o' || ch === 'O').length : 0;
}
/** Long shell options that take the next word as their argument (`bash --rcfile f -c ...`). */
const SHELL_LONG_ARG_OPTIONS = new Set(['--rcfile', '--init-file']);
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
 */
function shellCommands(text: string): string[][] {
  const commands: string[][] = [[]];
  let word = '';
  let inWord = false;
  let quote = '';
  const isRedirectionChar = redirectionTracker();
  const endWord = (): void => {
    if (inWord) commands[commands.length - 1].push(word);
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
        if (c !== ' ' && c !== '\t') commands.push([]);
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

/**
 * What each command runs (the one rule). A command runs text when one of its words names a runner, whatever stands before it
 * (`timeout 5 eval`, `env A=1 sh -c`, `>/dev/null eval`): the first runner with a code position counts, so no wrapper table is needed.
 * The code position is
 * - `eval` or `trap`: every word after it (the shell parses them again);
 * - a shell or an interpreter (`sh -c`, `python3 -c`, `su -c`, `flock f -c`): the first word that is no option, redirection or option argument,
 *   provided a code option stands before it (`-c` for a shell; `-c`, `-C`, `-e`, `-E`, `-r`, `-p` or a cluster of letters with one of them, `--eval`, `--print`, `--command`, `-Command` or `eval` for the others).
 *   A script path or an argument after the code (`python3 check.py "$x"`, `sh -c 'x' sh "$1"`) is not code;
 * - `watch`, `parallel`, `awk`, `gawk`, `mawk` and `ssh`: every word after it. So do the builtins that read a word as arithmetic
 *   or as a variable name with a subscript (`let`, `unset`, `[[`, `test -v` and `[ -v`): bash runs `a[$(cmd)]` there. The `((` of `(( ... ))` is an unread construct.
 * Only text the shell itself runs is read again (RECURSE): the script of `sh -c` and the words of `eval` and `trap`.
 */
const NO_CODE = 0;
const CODE = 1;
const RECURSE = 2;
const SHELL_WORD = /^(?:ba|da|k|mk|z|a|c|tc|fi|rba)?sh$/;
const TEXT_RUNNERS = new Set(['eval', 'trap']);
const WIDE_RUNNERS = new Set(['watch', 'parallel', 'awk', 'gawk', 'mawk', 'ssh', 'let', 'unset', '[[']);
const OPTION_RUNNERS = new Set(['su', 'runuser', 'script', 'flock', 'node', 'nodejs', 'perl', 'ruby', 'php', 'Rscript', 'R', 'julia', 'lua', 'pwsh', 'deno', 'bun']);
const PYTHON_WORD = /^python[0-9.]{0,6}$/;
const CODE_OPTION_WORD = /^(?:--?(?:[Cc]ommand|eval|print)|eval)$/;
/** An option word whose next word is code: a long form or a cluster of letters (`-ec`, `-ne`, `-qc`) that holds one of `letters`. */
const isCodeOption = (word: string, letters: string): boolean =>
  CODE_OPTION_WORD.test(word) || (word.length > 1 && word.startsWith('-') && [...word.slice(1)].every(isAsciiLetter) && [...word.slice(1)].some((ch) => letters.includes(ch)));
const baseName = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

/**
 * The index of the code word of the runner at `k` (`words.length` when the options run to the end), or -1 when no code option stands before it.
 * A shell (`strict`) stops at its first positional word, a script whose own `-c` is its business; another runner reads on to a later code option (`flock f -c`).
 */
function codeWordIndex(words: string[], k: number, letters: string, strict: boolean): number {
  let j = k + 1;
  let seen = false;
  while (j < words.length) {
    const word = words[j];
    if (isCodeOption(word, letters)) seen = true;
    else if (!/^[-+]/.test(word) && !REDIRECTION_WORD.test(word) && (seen || strict)) break;
    j += REDIRECTION_WORD.test(word) ? redirectionSkip(word) : 1 + optionArgCount(word);
  }
  return seen ? Math.min(j, words.length) : -1;
}

/** Where the text of a command starts (`from`), whether only the word at `from` is text (`only`) or every word after it, and whether the shell reads it again (`recurse`). */
function codePosition(words: string[]): { from: number; only: boolean; recurse: boolean } | undefined {
  for (let k = 0; k < words.length; k++) {
    const name = baseName(words[k]);
    if (TEXT_RUNNERS.has(words[k])) return { from: k + 1, only: false, recurse: true };
    if (WIDE_RUNNERS.has(name)) return { from: k + 1, only: false, recurse: false };
    if ((name === 'test' || name === '[') && /^-[vR]$/.test(words[k + 1] ?? '')) return { from: k + 2, only: false, recurse: false };
    const letters = SHELL_WORD.test(name) ? 'c' : OPTION_RUNNERS.has(name) || PYTHON_WORD.test(name) ? 'cCeErp' : '';
    const at = letters === '' ? -1 : codeWordIndex(words, k, letters, letters === 'c');
    if (at >= 0) return { from: at, only: true, recurse: letters === 'c' };
  }
  return undefined;
}

/** NO_CODE, CODE or RECURSE for the word that starts right after `head` (the text of its command up to that word). */
function codeKind(head: string): number {
  const words = shellCommands(head)[0];
  const position = codePosition(words);
  if (!position || words.length < position.from || (position.only && words.length > position.from)) return NO_CODE;
  return position.recurse ? RECURSE : CODE;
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
    if (word[k] === '0' || word[k] === 'd') return { delimited: true, skip: 0 };
    if (XARGS_ATTACHED_OPTIONS.includes(word[k])) return { delimited: false, skip: 0 };
    if (XARGS_ARG_OPTIONS.includes(word[k])) return { delimited: false, skip: k === word.length - 1 ? 1 : 0 };
  }
  return { delimited: false, skip: 0 };
}

/**
 * True when a command of the text runs `xargs` (a word of the command, behind any wrapper) with no delimiter option among its option words:
 * `xargs` then splits and unquotes its input. The script word of a shell `-c` (`sh -c '... | xargs ls'`) is read as a text too.
 */
export function splitsWithXargs(command: string): boolean {
  return shellCommands(command).some((words) => {
    const i = words.findIndex((w) => XARGS_WORD.test(w));
    if (i < 0) {
      const position = codePosition(words);
      return position?.recurse === true && position.only && position.from < words.length && splitsWithXargs(words[position.from]);
    }
    let j = i + 1;
    while (j < words.length && words[j].startsWith('-') && words[j] !== '--') {
      const option = xargsOption(words, j);
      if (option.delimited) return false;
      j += 1 + option.skip;
    }
    return true;
  });
}

/**
 * True when a command of the text takes the text of a shell or interpreter from its input, so the value that a pipe or `<(...)` feeds it
 * runs as code: a runner word with no code option and no script word (`echo "${X}" | sh`, `| python3 -`, `| sh -s -- a`), or `source`/`.` of `<(...)` or a `/dev/` path.
 * It is the rule of `codePosition` for a text that comes from input instead of from a word.
 */
function readsStdin(command: string): boolean {
  return shellCommands(command).some((words) => {
    const first = words.findIndex((w) => !/^\w+=/.test(w));
    if (first >= 0 && ['source', '.'].includes(baseName(words[first]))) return words.slice(first + 1).some((w) => /^(?:<|\/dev\/)/.test(w));
    return words.some((word, k) => {
      const name = baseName(word);
      const shell = SHELL_WORD.test(name);
      if (!shell && !OPTION_RUNNERS.has(name) && !PYTHON_WORD.test(name)) return false;
      let stdin = false;
      for (let j = k + 1; j < words.length; j += REDIRECTION_WORD.test(words[j]) ? redirectionSkip(words[j]) : 1 + optionArgCount(words[j])) {
        if (isCodeOption(words[j], shell ? 'c' : 'cCeErp')) return false;
        if (shell && /^-[a-zA-Z]*s/.test(words[j])) stdin = true;
        else if (!/^[-+]/.test(words[j]) && !REDIRECTION_WORD.test(words[j])) return stdin;
      }
      return true;
    });
  });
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
