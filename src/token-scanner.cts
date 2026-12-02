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
 * - a marker after a construct whose quoting the walk does not follow: `$(`, a backtick, `<<`, `$'`, a quote
 *   inside `${...}`, or a `#` that starts a word;
 * - a double-quoted marker in a word a consumer parses again (`eval`, `trap`, the script word of `sh -c`);
 * - any marker in a command line that runs `xargs` without a delimiter option (`-0`, `-d`, `--null`, `--delimiter`).
 * A `&` or `|` of a redirection (`2>&1`, `&>`) does not end the command; the `(` of `<(` or `>(` starts a command that the matching `)` ends.
 */
export function firstUnprovenMarker(raw: string, marker: RegExp): string | undefined {
  // `sh` deletes an unescaped backslash-newline pair before it tokenizes, so `$\<nl>(` is `$(` and `$\<nl>NAME` is a marker.
  const command = withoutLineContinuations(raw);
  const markerAt = (i: number): string | undefined => {
    const found = marker.exec(command.slice(i));
    return found?.index === 0 ? found[1] : undefined;
  };
  const splitsArgs = splitsWithXargs(command);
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
    } else if (here && quote === '"' && (splitsArgs || isReparsedWord(command.slice(commandStart, wordStart)))) {
      return here;
    } else if (isUnreadConstruct(command, i, quote, depth)) {
      return marker.exec(command.slice(i))?.[1];
    } else if (command.startsWith('${', i)) {
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
    } else if (quote === '"') {
      if (c === '"') quote = '';
    } else if (c === "'" && !splitsArgs && isReparsedWord(command.slice(commandStart, wordStart))) {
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

const SHELL_WORD = /(?:^|\/)(?:ba|da|k|mk|z|a|c|tc|fi|rba)?sh$/;
const isAsciiLetter = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
/**
 * The `-c` option of a shell, alone or grouped (`-ec`, `-ce`): one dash, then letters only, at least one of them `c`.
 * The check reads the word one character at a time, so a cluster of any length (`-eeeeeeeeeeeeeeeeec`) is read the same.
 */
const isCOption = (word: string): boolean =>
  word.length > 1 && word.startsWith('-') && [...word.slice(1)].every(isAsciiLetter) && word.includes('c');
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
const REDIRECTION_WORD = /^(?:\d*|&)[<>]/;
/** `NAME=value`, `NAME+=value`, `NAME[sub]=value`: a scan, not a regex, so no quantifier reads the word (ADR-3212 §5). */
function isAssignment(word: string): boolean {
  const eq = word.indexOf('=');
  let end = eq > 0 && word[eq - 1] === '+' ? eq - 1 : eq;
  if (end < 1) return false;
  if (word[end - 1] === ']') {
    const open = word.indexOf('[');
    if (open < 1 || word.indexOf(']') !== end - 1) return false;
    end = open;
  }
  return [...word.slice(0, end)].every((ch, k) => ch === '_' || isAsciiLetter(ch) || (k > 0 && ch >= '0' && ch <= '9'));
}
/** Words that start a command without being its command word: `if true; then eval ...`, `{ trap ...; }`, `! eval ...`. */
const RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!']);
/**
 * Commands that run another command given in their arguments, whatever options and positional words (`timeout 5`, `flock f`,
 * `nice -n 5`) stand between: the consumer behind one is found by scanning on, so no option table per wrapper is needed.
 */
export const WRAPPER_WORDS = new Set([
  'command', 'builtin', 'exec', 'nohup', 'nice', 'env', 'sudo', 'doas', 'time', 'timeout', 'stdbuf', 'ionice', 'setsid', 'flock', 'chrt', 'taskset',
  'unbuffer', 'strace', 'ltrace', 'nsenter', 'unshare', 'chroot', 'runuser', 'setarch', 'numactl', 'systemd-run', 'xvfb-run', 'caffeinate', 'watch', 'parallel',
]);
/**
 * The words that introduce a command string, by where the code stands: `eval`, `trap`, `watch` and `parallel` read every
 * word of their command as code; an interpreter or command runner (`python3 -c`, `node -e`, `su -c`, `flock f -c`) reads the word after a code option;
 * `awk` reads its program word (the first one that is no option or option argument); `ssh` reads the words after its host.
 */
const REPARSING_WORD = /^(?:eval|trap)$|(?:^|\/)(?:watch|parallel)$/;
const INTERPRETER_WORD = /(?:^|\/)(?:su|runuser|script|flock|python[0-9.]*|node|nodejs|perl|ruby|php|Rscript|R|julia|lua|pwsh|deno|bun)$/;
const AWK_WORD = /(?:^|\/)(?:g?awk|mawk)$/;
const SSH_WORD = /(?:^|\/)ssh$/;
const isCodeCommandWord = (word: string): boolean => REPARSING_WORD.test(word) || INTERPRETER_WORD.test(word) || AWK_WORD.test(word) || SSH_WORD.test(word);
const isConsumerWord = (word: string): boolean => isCodeCommandWord(word) || XARGS_WORD.test(word);
const CODE_OPTION_WORD = /^(?:--?(?:[Cc]ommand|eval|print)|eval)$/;
/** An option word whose next word is code: `-c`, `-e`, `-r`, `-p`, a cluster ending in one (`-ne`, `-qc`), `--eval`, `-Command`, or the `deno eval` subcommand. */
const isCodeOption = (word: string): boolean =>
  CODE_OPTION_WORD.test(word) || (word.length > 1 && word.startsWith('-') && [...word.slice(1)].every(isAsciiLetter) && 'cCeErp'.includes(word[word.length - 1]));
const AWK_ARG_OPTION = /^-[vFfilE]$/;
/** True when the next word of `awk` (`rest` are the words after it) is its program: no program word, `-f` or `-E` yet. */
function awkNextIsProgram(rest: string[]): boolean {
  let j = 0;
  while (j < rest.length && rest[j].startsWith('-')) {
    if (rest[j] === '-f' || rest[j] === '-E') return false;
    j += 1 + Number(AWK_ARG_OPTION.test(rest[j]));
  }
  return j === rest.length;
}
const SSH_ARG_OPTION = /^-[BbcDEeFIiJLlmOopQRSWw]$/;
/** True when `ssh` already has its host among `rest` (the words after it): every later word is the remote command. */
function sshHostSeen(rest: string[]): boolean {
  let j = 0;
  while (j < rest.length && rest[j].startsWith('-')) j += 1 + Number(SSH_ARG_OPTION.test(rest[j]));
  return j < rest.length;
}
/**
 * The index of the command word of a command's words: the first word that is no redirection, no `NAME=value` and no reserved word.
 * Behind a wrapper word it is the first consumer word (`eval`, `trap`, `xargs`) of the rest, whatever stands between: a wrapper's
 * own options and positional words are skipped unread, and a consumer named later (`timeout 5 echo eval`) is read as the command: refused, never missed. -1 when none.
 */
function commandWordIndex(words: string[]): number {
  let i = 0;
  while (i < words.length) {
    if (REDIRECTION_WORD.test(words[i])) i += 1 + Number(/[<>|]$/.test(words[i]));
    else if (isAssignment(words[i]) || RESERVED_WORDS.has(words[i])) i++;
    else break;
  }
  if (i < words.length && WRAPPER_WORDS.has(words[i])) {
    const consumer = words.findIndex((w, j) => j > i && isConsumerWord(w));
    return consumer < 0 ? i : consumer;
  }
  return i < words.length ? i : -1;
}

/**
 * The index of the script word of a shell `-c` command (`sh -c '<script>' ...`): the first word after the first shell word
 * that is no option word (`-x`, `+x`, `-o name`, `-eo name`, a redirection), provided a `-c` option stands before it. The script word
 * is the text the shell parses again; `bash scripts/check.sh -c "$x"` has none (the `-c` belongs to the script). Returns
 * `words.length` when the option words run to the end (the next word is the script word) and -1 when there is no `-c` shell.
 */
function scriptWordIndex(words: string[]): number {
  const shell = words.findIndex((w) => SHELL_WORD.test(w));
  if (shell < 0) return -1;
  let k = shell + 1;
  while (k < words.length && (/^[-+]/.test(words[k]) || REDIRECTION_WORD.test(words[k]))) {
    k += 1 + (REDIRECTION_WORD.test(words[k]) ? Number(/[<>|]$/.test(words[k])) : optionArgCount(words[k]));
  }
  return words.slice(shell + 1, k).some(isCOption) ? Math.min(k, words.length) : -1;
}

/**
 * True when the word that starts right after `head` (the text of its command up to that word) is text a consumer
 * parses again as code: the code word of the command word's kind (see REPARSING_WORD), or the script word of `sh -c`.
 */
function isReparsedWord(head: string): boolean {
  const commands = shellCommands(head);
  const words = commands.flat();
  if (scriptWordIndex(words) === words.length) return true;
  const at = commandWordIndex(commands[0]);
  if (at < 0) return false;
  const word = commands[0][at];
  const rest = commands[0].slice(at + 1);
  if (REPARSING_WORD.test(word)) return true;
  if (AWK_WORD.test(word)) return awkNextIsProgram(rest) || isCodeOption(rest[rest.length - 1] ?? '');
  if (SSH_WORD.test(word)) return sshHostSeen(rest);
  return INTERPRETER_WORD.test(word) && isCodeOption(rest[rest.length - 1] ?? '');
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
 * True when a command of the text runs `xargs` (as its command word) with no delimiter option among its option words:
 * `xargs` then splits and unquotes its input. The script word of a shell `-c` (`sh -c '... | xargs ls'`) is read as a text too.
 */
export function splitsWithXargs(command: string): boolean {
  return shellCommands(command).some((words) => {
    const i = commandWordIndex(words);
    if (i < 0 || !XARGS_WORD.test(words[i])) {
      const script = scriptWordIndex(words);
      return script >= 0 && script < words.length && splitsWithXargs(words[script]);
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

/** A construct at `i` whose quoting `firstUnprovenMarker` does not follow: a marker after it is unprovable. */
function isUnreadConstruct(command: string, i: number, quote: string, depth: number): boolean {
  const c = command[i];
  const two = command.slice(i, i + 2);
  if (two === '$(' || c === '`') return true;
  if (quote === '' && (two === "$'" || two === '<<')) return true;
  if (depth > 0) return c === "'" || c === '"';
  return c === '#' && quote === '' && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]));
}
