'use strict';

/**
 * The declared tables of rule R4 (ADR-4909 D4, #7474): how a shipped text gives
 * a shell variable a value other than by assigning it in a fence, and which
 * variables exist before any of its commands runs. Every table is keyed by form,
 * never by variable name. CONTRIBUTING.md describes each form for authors.
 */

/**
 * The only accepted spellings of a PHASE_ARG assignment, keyed by grammar
 * (#4831); rule R4 of lint-shipped-contract pins the text. Compared after collapsing
 * runs of whitespace, so indentation inside a block is free but the pipeline
 * itself is not.
 *
 * Known limitation (#4777 review): `phaseFlag` does not strip a surrounding
 * quote — `phaseFlag('--phase "4"')` yields an empty PHASE_ARG, reproducing
 * this issue's own defect for that input shape. Every `argument-hint` in the
 * repo documents unquoted usage as primary. `positional` reads the text that
 * TEXT_FORM has already freed of flags and their values, a quoted `--ws` value
 * among them (#6218). See tests/phase-arg-derivation.test.cjs.
 */
const CANONICAL_FORMS = Object.freeze({
  /**
   * The secure-phase command with `4`: the phase is the first word of the typed text that is neither a flag nor
   * the word "phase". Later words and lines are ignored (#6684): joining them made `4\nnext step` one argument.
   */
  positional: String.raw`PHASE_ARG=$(printf '%s\n' "$_GSD_TXT" | tr -s ' ' '\n' | grep -viE '^(-.*|phase)?$' | head -n 1)`,
  /**
   * The new-milestone command with `v1.1 Notifications`: the milestone name is the first non-empty line of the typed
   * text, minus a --ws flag and its name in every spelling the workstream line reads; its words stay together and
   * later lines are ignored (#6684, #7474).
   * tests/phase-arg-derivation.test.cjs pins it.
   */
  milestoneLine: String.raw`MILESTONE_ARG=$(printf '%s\n' "$GSD_ARGS" | tr -d '\r' | sed -E 's/^[[:space:]]*"([^"]*)[[:space:]]--ws(=|[[:space:]]+)[A-Za-z0-9._-]+"[[:space:]]*$/\1/;s/^[[:space:]]*'\''([^'\'']*)[[:space:]]--ws(=|[[:space:]]+)[A-Za-z0-9._-]+'\''[[:space:]]*$/\1/;s/(^|[[:space:]])["'\'']--ws(=|[[:space:]]+)[A-Za-z0-9._-]+["'\'']/\1 /g;s/(^|[[:space:]])["'\'']?--ws["'\'']?(=|[[:space:]]+)("[^"]*"|'\''[^'\'']*'\''|[A-Za-z0-9._-]+)/\1 /g' | awk 'NF{$1=$1; print; exit}')`,
  /**
   * The review command with `--phase 4 --codex` or `--phase=4`: the phase is the value of a named flag, in either spelling.
   * The value starts with a letter or digit, so `--phase --codex` yields no phase, and exactly one `=` or a run of
   * blanks separates it from the flag, so `--phase==4` and `--phase = 4` yield none (#4863).
   */
  phaseFlag:
    'PHASE_ARG=$(echo "$GSD_ARGS" | sed -nE \'s/.*--phase(=|[[:space:]]+)([A-Za-z0-9][A-Za-z0-9._-]*).*/\\2/p\')',
  /** Skill dispatch passes the phase as `$1` (`Skill(skill="gsd-code-review", args="4")`). */
  firstPositional: 'PHASE_ARG="${1}"',
});

/**
 * The one-line notice each workflow prints when the typed text held more than the argument (#6684). Pinned
 * beside CANONICAL_FORMS so the derivation and its notice change together.
 */
const NOTICE_FORMS = Object.freeze({
  phase: 'if [ "$(printf \'%s\\n\' "$_GSD_TXT" | tr -s \' \' \'\\n\' | grep -civE \'^(phase)?$\')" -gt 1 ]; then echo "Extra text after the phase argument was ignored."; fi',
  milestone: String.raw`if [ "$(printf '%s\n' "$GSD_ARGS" | tr -d '\r' | sed -E 's/^[[:space:]]*"([^"]*)[[:space:]]--ws(=|[[:space:]]+)[A-Za-z0-9._-]+"[[:space:]]*$/\1/;s/^[[:space:]]*'\''([^'\'']*)[[:space:]]--ws(=|[[:space:]]+)[A-Za-z0-9._-]+'\''[[:space:]]*$/\1/;s/(^|[[:space:]])["'\'']--ws(=|[[:space:]]+)[A-Za-z0-9._-]+["'\'']/\1 /g;s/(^|[[:space:]])["'\'']?--ws["'\'']?(=|[[:space:]]+)("[^"]*"|'\''[^'\'']*'\''|[A-Za-z0-9._-]+)/\1 /g' | awk 'NF' | wc -l)" -gt 1 ]; then echo "Extra lines after the milestone name were ignored."; fi`,
});

/**
 * The line that drops one pair of quotes around the typed phase. It derives nothing, so it is no canonical form:
 * rule R4 accepts the text and takes no value for PHASE_ARG from it (#6055).
 */
const QUOTE_FORM = 'case "$PHASE_ARG" in \\"*\\"|\\\'*\\\') PHASE_ARG=${PHASE_ARG#?}; PHASE_ARG=${PHASE_ARG%?} ;; esac';

/**
 * The typed text on one line, with every flag that takes a value removed together with its value (quoted as a
 * whole), computed once per workflow so the phase argument and its notice read the same text (#6684, #7474).
 * Pinned here so the workflows keep one spelling.
 */
const TEXT_FORM = String.raw`_GSD_TXT=$(printf '%s' "$GSD_ARGS" | tr '\r\n\t' '   ' | sed -E -e 's/(^|[[:space:]])--batch[[:space:]]+[0-9]+([[:space:]]|$)/\1--batch\2/g' -e 's/(^|[[:space:]])["'\'']?--((ws["'\'']?|wave|force-mvp-gate|prd|ingest|ingest-format|granularity|max-cycles|on-escalation)(=|[[:space:]]+)|[A-Za-z-]+=)("([^"\\]|\\.)*"|'\''[^'\'']*'\''|[^[:space:]]+)/ /g')`;

const NAME = '[A-Za-z_][A-Za-z0-9_]*';
// A backticked name, with or without `$`.
const TICKED = `\`\\$?${NAME}\``;
const LIST = `${TICKED}(?:(?:, and |, | and )${TICKED})*`;
const namesIn = (text) => [...text.matchAll(new RegExp(`\`\\$?(${NAME})\``, 'g'))].map((m) => m[1]);

// Indent, quote, heading and list markers, and bold, before the first word.
const LEAD_RE = /^[\s>#]*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?/;
const KEY_LINE_RE = /^(?:Parse|Extract|Use values from init:)(?![A-Za-z])/;

// The key list is the first sentence of its line, without what it puts in
// parentheses: those are values and fields of a key, not keys.
function keyNames(line) {
  const text = line.replace(LEAD_RE, '');
  if (!KEY_LINE_RE.test(text)) return [];
  let list = text;
  for (let next = ''; next !== list;) {
    next = list;
    list = list.replace(/\([^()]*\)/g, '');
  }
  // `Extract x from `INIT`` names its source, not a key.
  list = list.replace(/\bfrom +(?:the +)?`\$?[A-Za-z_]\w*`/g, '');
  return [...list.split(/\.\*{0,2}\s+(?=[A-Z`])/)[0].matchAll(new RegExp(`\`(${NAME})\``, 'g'))].map((m) => m[1]);
}

const VERB_RES = [
  new RegExp(`\\b(?:Set|Bind|Store)\\*{0,2} +(${LIST})`, 'g'),
  new RegExp(`\\bStore\\b[^.]*?\\bas +(${TICKED})`, 'g'),
];
// An arrow names a value only as `NAME=` or "store as": `→ `$X` alone may point at
// what a command prints.
const ARROW_RE = new RegExp(
  `(?:→|->) *(?:store +(?:it +)?as +(?=\`\\$?${NAME}\`)|(?=\`\\$?${NAME}=))(\`\\$?${NAME})`, 'g');
// "Never Set …" and "Do not Set …", up to the end of the clause.
const NEGATED_RE = /\b(?:[Nn]ever|NEVER|[Dd]o [Nn]ot|DO NOT)\b/;
// Only the last clause is read: a pattern anchored at the end takes quadratic time
// on a long line.
const negated = (before) =>
  NEGATED_RE.test(before.slice(Math.max(before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf(':')) + 1));
const instructionNames = (line) =>
  [
    ...VERB_RES.flatMap((re) => [...line.matchAll(re)]).filter((m) => !negated(line.slice(0, m.index))),
    ...line.matchAll(ARROW_RE),
  ].flatMap((m) => {
    const names = namesIn(m[1]);
    return names.length ? names : [m[1].replace(/^`\$?/, '')];
  });

const CALLER_RE = new RegExp(`^[\\s>*-]*From the caller:\\*{0,2} +(${LIST})\\.`);
const callerNames = (line) => {
  const match = CALLER_RE.exec(line);
  return match ? namesIn(match[1]) : [];
};

const PART = 'gsd-core/workflows/x/steps/part.md';
const sh = (body) => `\`\`\`bash\n${body}\n\`\`\`\n`;
const inOneFile = (text) => Object.freeze({ 'agents/example.md': text });
const loaded = (loader) => Object.freeze({
  [PART]: `From the caller: \`PHASE\`.\n\n${sh('echo "$PHASE"')}`,
  'gsd-core/workflows/x.md': loader,
});

/**
 * The binding forms. A `prose` row reads one line outside the shell fences (with
 * `outsideFences`, outside every fence) and returns the names it binds.
 * `example` and `counterexample` are files the tests run the rule over.
 */
const BINDING_FORMS = Object.freeze([
  Object.freeze({
    form: 'json-keys',
    prose: keyNames,
    example: inOneFile(`Parse from init JSON: \`phase_dir\`.\n\n${sh('ls "$phase_dir"')}`),
    counterexample: inOneFile(`The init JSON has \`phase_dir\`.\n\n${sh('ls "$phase_dir"')}`),
  }),
  Object.freeze({
    form: 'instruction',
    prose: instructionNames,
    outsideFences: true,
    example: inOneFile(`Set \`PHASE\` to the phase number.\n\n${sh('echo "$PHASE"')}`),
    counterexample: inOneFile(`If it is missing, \`PHASE=1\`.\n\n${sh('echo "$PHASE"')}`),
  }),
  Object.freeze({
    form: 'from-caller',
    prose: callerNames,
    fromCaller: true,
    example: loaded(`Set \`PHASE\`.\nRead and execute \`${PART}\`.\n`),
    counterexample: loaded(`Read and execute \`${PART}\`.\n`),
  }),
]);

/**
 * Variables that have a value before the first command of a shipped text runs:
 * the shell's own and the login environment's. A value GSD computes is never one
 * of them.
 */
const AMBIENT = Object.freeze({
  HOME: 'the user home directory, set by the login environment',
  PATH: 'the command search path, set by the login environment',
  PWD: 'the working directory, kept by the shell',
  BASH_REMATCH: 'the groups of the last [[ =~ ]] match, set by bash',
  RANDOM: 'a random number, set by the shell',
  PIPESTATUS: 'the exit statuses of the last pipeline, set by bash',
  BASH_SOURCE: 'the files of the running functions, set by bash',
  OLDPWD: 'the previous working directory, kept by the shell',
  EUID: 'the effective user id, set by the shell',
  IFS: 'the word separators, set by the shell at start',
  LINENO: 'the current line number, set by the shell',
  OPTIND: 'the next getopts index, set by the shell at start',
  PPID: "the parent's process id, set by the shell",
  SECONDS: 'the seconds since the shell started, set by the shell',
  SHLVL: 'the nesting depth of shells, set by the shell',
  UID: 'the user id, set by the shell',
  PROGRAMFILES: 'the program directory; always set on Windows, and only its Windows path reads it',
});

/**
 * Variables that a user, an operating system or an agent runtime may set, and
 * may not. A text reads one in a `[ -n … ]`, `[ -z … ]` or `[[ … ]]` test, and
 * freely after such a test of it in the same fence.
 */
const OPTIONAL = Object.freeze({
  TMPDIR: 'the temporary directory; unset on many Linux systems',
  XDG_CONFIG_HOME: 'the configuration base directory, set by some desktop environments',
  CLAUDECODE: 'set by the agent CLI in the shells it starts',
  CLAUDE_CODE_ENTRYPOINT: 'how the agent CLI was started, set by it',
  CLAUDE_ENV_FILE: 'the session environment file, set by the agent CLI',
  CURSOR_SESSION_ID: 'the session id, set by Cursor',
  ANTIGRAVITY_AGENT: 'set by Antigravity in the shells it starts',
  ANTIGRAVITY_CONFIG_DIR: 'the Antigravity configuration directory override',
  AUGMENT_CONFIG_DIR: 'the Augment configuration directory override',
  CLAUDE_CONFIG_DIR: 'the configuration directory override of that agent CLI',
  CLINE_CONFIG_DIR: 'the Cline configuration directory override',
  CODEBUDDY_CONFIG_DIR: 'the CodeBuddy configuration directory override',
  CODEX_HOME: 'the Codex configuration directory override',
  CURSOR_CONFIG_DIR: 'the Cursor configuration directory override',
  HERMES_HOME: 'the Hermes configuration directory override',
  KILO_CONFIG: 'the Kilo configuration file override',
  KILO_CONFIG_DIR: 'the Kilo configuration directory override',
  OPENCODE_CONFIG: 'the OpenCode configuration file override',
  OPENCODE_CONFIG_DIR: 'the OpenCode configuration directory override',
  QWEN_CONFIG_DIR: 'the Qwen configuration directory override',
  TRAE_CONFIG_DIR: 'the Trae configuration directory override',
  WINDSURF_CONFIG_DIR: 'the Windsurf configuration directory override',
});

/**
 * The sentence a file with the workstream guard holds (rule R3b, #6053): it tells
 * the model what to put in the variable. It counts only as a whole sentence in prose.
 */
const WORKSTREAM_SENTENCE = 'Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run\'s '
  + 'arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, '
  + 'empty only when neither names one; otherwise stop.';

/** The guard line at the top of a shell block that uses `GSD_WS` (#6053): it fails when the variable is not set. */
const WORKSTREAM_GUARD = ': "${GSD_WS?}"';

/** A longer line outside a fence is not read for bindings: the forms take quadratic time on it. */
const MAX_PROSE_LINE = 20000;

module.exports = {
  AMBIENT, BINDING_FORMS, CANONICAL_FORMS, MAX_PROSE_LINE, NOTICE_FORMS, OPTIONAL, QUOTE_FORM, TEXT_FORM,
  WORKSTREAM_GUARD, WORKSTREAM_SENTENCE, callerNames,
};
