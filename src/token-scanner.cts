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
 *
 * `{ splitOperators: true }` (#6242) additionally emits each UNQUOTED `;`, `&&`,
 * `||`, `|`, `&` as its own token, even when glued to a word, and a newline as
 * `;`. Operators inside quotes stay part of their word. Default behavior is
 * unchanged; only statement-level scanners (the force-add guard) opt in.
 */
export function tokenizeShellLike(cmd: string, opts?: { splitOperators?: boolean } | null): string[] {
  const splitOperators = opts?.splitOperators === true;
  // #6242: a backslash-newline is a line continuation, not a statement break.
  if (splitOperators) cmd = cmd.replace(/\\\r?\n/g, ' ');
  const tokens: string[] = [];
  let i = 0;
  const len = cmd.length;

  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) {
      // #6242: a newline ends a statement. Emitted as ';' so one separator set covers it.
      if (splitOperators && cmd[i] === '\n') tokens.push(';');
      i++;
    }
    if (i >= len) break;

    if (splitOperators && isOperatorChar(cmd[i])) {
      const two = cmd.slice(i, i + 2);
      const op = two === '&&' || two === '||' ? two : cmd[i];
      tokens.push(op);
      i += op.length;
      continue;
    }

    let token = '';
    while (i < len && !/\s/.test(cmd[i])) {
      if (splitOperators && isOperatorChar(cmd[i])) break;
      // #6242: an escaped operator (`\;`) is a literal character of the word.
      if (splitOperators && cmd[i] === '\\' && i + 1 < len && isOperatorChar(cmd[i + 1])) {
        token += cmd[i] + cmd[i + 1];
        i += 2;
        continue;
      }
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

/** Unquoted shell statement-operator characters: `;`, `|` (also `||`), `&` (also `&&`). */
function isOperatorChar(ch: string): boolean {
  return ch === ';' || ch === '|' || ch === '&';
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

/** The mark that stands for one cut placeholder; no allowed byte equals it. */
const CUT = '\u0001';
/**
 * The bytes that a gate text with a placeholder may hold outside its quoted placeholders (the commands of the repo's own gates use no other): word characters, blanks, `;`, `&`, `|`, `<`, `>` and a few path and test characters.
 * The quantifier bounds of the literals below are ADR-3212 §5 bounds: a text of 4096 characters after the cuts, a path run of 200 bytes, 200 placeholders in one quoted word and a name of 128 characters.
 */
const ALLOWED_TEXT = /^[\u0001\w \t\n./:=,+@%~![\]&;|<>-]{0,4096}$/;
/** A pipe of its own (`|` that is no part of `||`), `<<` and `&>`: they hand a word to another command or open a here-document (`dash` splits at `&>`). */
const REFUSED_OPERATOR = /<<|&>|(?<!\|)\|(?!\|)/;
/** A double-quoted word of path bytes and `$NAME` or `${NAME}` references (`"$X/checks/a.js"`); the bytes beside a placeholder are those of a path. */
const QUOTED_PLACEHOLDERS = /"(?:[\w./:=,+@%~-]{0,200}\$(?:\{\w{1,128}\}|\w{1,128}(?!\w))){1,200}[\w./:=,+@%~-]{0,200}"/g;
/** Where a command ends: `;`, a newline, `&&`, `||` and a lone `&` (the `&` of `2>&1` and `>&2` is part of a redirection). */
const COMMAND_END = /[;\n]|&&|\|\||(?<![<>])&/;

/**
 * The name of the first placeholder (`$NAME` or `${NAME`, `NAME` one of `names`) in `raw` that the check cannot prove `sh` expands as one word,
 * or `undefined` when every placeholder is provably safe. A conservative refusal, not a shell parser (ADR-3212 §4): it interprets no quote and no escape.
 * A name alone is a use too: `$((NAME))` reads the value by name.
 * 1. Each `"${NAME}"` (with path bytes beside it inside the quotes) is cut out of the text.
 * 2. What remains must hold only the bytes of `ALLOWED_TEXT`, no `<<`, no `&>` and no pipe of its own. So a backslash, a quote, a backtick, `$`,
 *    a parenthesis, a brace and any other byte refuse the text: no form can hand a word to another command or hide one from this check.
 *    No name is left in it, and `<` and `>` only start a word (`SHELL_WORD`).
 * 3. Each cut placeholder must sit in an allowed position (`allowedPosition`, the one allow rule below).
 * A text without a placeholder is never refused.
 */
export function firstUnprovenMarker(raw: string, names: readonly string[]): string | undefined {
  const firstHeld = (from: string): string | undefined => [...from.matchAll(/\$(?:\{[!#]?)?(\w{1,128})/g)].map((found) => found[1]).find((name) => names.includes(name));
  const firstNamed = (from: string): string | undefined => [...from.matchAll(/(?<!\w)\w{1,128}(?!\w)/g)].map((found) => found[0]).find((word) => names.includes(word));
  const holds = firstHeld(raw) ?? firstNamed(raw);
  if (holds === undefined) return undefined;
  const cuts: string[] = [];
  // The quoted words as written, without their quotes (`-v${X}` for `"-v${X}"`): the option test reads them, not the mark.
  const quoted: string[] = [];
  const text = raw.replace(QUOTED_PLACEHOLDERS, (word) => {
    const held = [...word.matchAll(/\$(?:\{(\w{1,128})\}|(\w{1,128}))/g)].map((found) => found[1] ?? found[2]);
    if (!held.every((name) => names.includes(name))) return word;
    cuts.push(held[0]);
    quoted.push(word.slice(1, -1));
    return CUT;
  });
  if (raw.includes(CUT)) return holds;
  // A placeholder left in the text (not cut) is the one that fails; otherwise the byte check refuses the text as a whole.
  const named = firstNamed(text);
  if (named !== undefined || !ALLOWED_TEXT.test(text) || REFUSED_OPERATOR.test(text)) return firstHeld(text) ?? named ?? cuts[0] ?? holds;
  let seen = 0;
  let assigned = false;
  let otherAssigned = false;
  for (const command of text.split(COMMAND_END)) {
    const words = command.split(/\s/).filter(Boolean);
    let next = seen;
    const written = words.map((word) => word.replaceAll(CUT, () => quoted[next++]));
    // `for NAME` and `select NAME` assign the name, and each word after `in` can be its value; bash allows `time` and `coproc` before the loop.
    const head = words.findIndex((word) => !KEYWORDS.includes(word) && !LOOP_PREFIXES.includes(word));
    if ((words[head] === 'for' || words[head] === 'select') && (!VALUE_ASSIGNMENT.test(`${words[head + 1]}=`) || words.some((word) => HOLDER.test(word)))) return cuts[0];
    for (const [i, word] of words.entries()) {
      if (!SHELL_WORD.test(word)) return cuts[seen] ?? holds;
      assigned ||= word.includes(CUT) && VALUE_ASSIGNMENT.test(word);
      if (ASSIGNMENT.test(word) && HOLDER.test(word.slice(word.indexOf('=') + 1))) return cuts[0];
      otherAssigned ||= ASSIGNMENT.test(word) && !VALUE_ASSIGNMENT.test(word);
      if (word.includes(CUT) && !allowedPosition(words.slice(0, i), word, written.slice(0, i + 1), words.slice(i + 1))) return cuts[seen];
      seen += word.split(CUT).length - 1;
    }
  }
  return ARITHMETIC.test(text) || (assigned && otherAssigned) ? cuts[0] : undefined;
}

/**
 * A word whose `<` or `>` the check reads as bash does: a leading operator with its glued target, or `>&` and `<&` with digits or `-`.
 * A shell splits at any other (`eval>./cat`, `>& cat`).
 */
const SHELL_WORD = /^(?:\d{0,9}[<>]&(?:\d{1,9}|-)|(?:\d{0,9}(?:>>|<>|>|<))?[^<>&]{0,4096})$/;
/** Where bash reads a name as arithmetic and runs code from the variable's value (`_` and `PWD` hold it without an assignment): `[[`, `let`, `declare`, `typeset`, `local`, `printf -v` and a subscript (`a[d]`). An assignment to an integer variable of bash (`OPTIND=d`) does too. */
const ARITHMETIC = /\[\[|(?<![\w./-])(?:(?:let|declare|typeset|local)(?![\w./-])|printf[ \t]+-v)|\w\[/;
/** The names that hold the last argument or a directory without an assignment: an assignment or loop that names one reads the value. */
const HOLDER = /(?<!\w)(?:_|PWD|OLDPWD)(?!\w)/;
/** The words bash allows before a loop word besides `KEYWORDS`. */
const LOOP_PREFIXES: readonly string[] = ['time', '-p', 'coproc'];
/** A redirection word (`2>&1`, `>out`): not an argument of the command; one that ends in its operator (`>`, `2>`, `>|`) takes the next word as its target. */
const REDIRECTION_WORD = /^\d{0,9}[<>]/;
/** True when a redirection word ends in its operator (`>`, `2>`): the next word is its target. A `>|` holds a lone pipe, which the byte check refuses first. */
const takesTarget = (word: string): boolean => REDIRECTION_WORD.test(word) && /[<>]$/.test(word);
const redirectionSkip = (word: string): number => 1 + Number(takesTarget(word));
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}\+?=/;
/** The names that take a placeholder: lowercase letters and digits, as the gates assign (`d`, `f`, `data`). Bash and its children read only uppercase or underscore names (`PS4`, `BASH_ENV`, `IFS`, `PATH`, `LD_PRELOAD`). */
const VALUE_ASSIGNMENT = /^[a-z][a-z0-9]{0,127}\+?=/;
export const KEYWORDS: readonly string[] = ['!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'exec'];
const baseName = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

/**
 * The ONE allow rule (docs/reference/gate-predicates.md, "Allowed positions", lists the same names; a parity test holds both).
 * A double-quoted placeholder is accepted only in these positions; every other position is refused:
 * - an assignment value to a lowercase name (`d="${X}"`; `PS4="${X}"` and `d="${X}" cmd` are refused) or the target of a redirection (`> "${X}"`);
 * - an argument of a DATA command: `test` and `[` (not with `-v` or `-R`), `echo`, `printf` (not with `-v`), `cat`, `head`,
 *   `tail`, `wc`, `ls`, `stat`, `cd`, `touch`, `grep`, `diff`, `cmp`; or the path operand of `find` (no test or action before it);
 * - a command behind `exec` or a reserved word;
 * - an argument that follows the script of a script runner: `node check.js "${X}"`, `sh check.sh "${X}"` (the runner takes no option before the script).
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

/** True when `args` (the words of a command) hold a script runner and its script word: `node check.js`, `sh check.sh`. */
function pastScript(args: string[]): boolean {
  const name = baseName(args[0]);
  if (!SCRIPT_COMMANDS.includes(name)) return false;
  let script = 1;
  while (name.startsWith('python') && PYTHON_FLAGS.includes(args[script])) script++;
  return args.length > script && !/^[-+]/.test(args[script]);
}

/** True when a placeholder in the word `current`, after the words `head` of its command, sits in an allowed position. `written` holds the same words with each cut placeholder put back. */
function allowedPosition(head: string[], current: string, written: string[], rest: string[]): boolean {
  const last = head[head.length - 1] ?? '';
  if (REDIRECTION_WORD.test(current) || takesTarget(last)) return true;
  const args = commandWords(head);
  // A prefix assignment hands the value to the command's environment, where Windows reads any case (`path=`, `home=`): only a bare assignment takes it.
  if (args.length === 0) return VALUE_ASSIGNMENT.test(current) && commandWords(rest).length === 0;
  const name = baseName(args[0]);
  // An option may hold the placeholder itself (`printf -v"${X}"`, `printf "-v${X}"`), so the words are tested as written.
  if (DATA_COMMANDS.includes(name)) return !commandWords(written).slice(1).some((word) => (BLOCKED_DATA_OPTIONS[name] ?? []).some((option) => word.startsWith(option)));
  // `find` takes the placeholder only as a path operand, before any test or action (`-exec` runs a command).
  if (name === 'find') return args.slice(1).every((word) => FIND_PATH_FLAGS.includes(word));
  return pastScript(args);
}
