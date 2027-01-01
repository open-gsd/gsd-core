/**
 * GSD Hook Call Module (#7329, #7539, #7540)
 *
 * Answers one question for every surface: is this hook command nothing but a call of a GSD hook script, in a shape
 * GSD has written? A command that only names the script (`sha256sum hooks/gsd-write-guard.js`) is the user's.
 *
 * A leaf: it imports only Node built-ins, so the command projection and the hooks surface can both use it. The text
 * constants and the quoting the command builders write around a path live here too, so that writer and reader cannot
 * drift.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The keys of a settings hook that say what it runs. */
export interface HookCall {
  command?: unknown;
  args?: unknown;
  shell?: unknown;
}

export interface HookCallOptions {
  /**
   * The install's config folder. Exactly what GSD's builders write for a path under its hooks folder is read as that
   * path, whatever the folder's name holds (a space, `$`, a backtick, a quote), and so is the unquoted
   * `node|bash <path>` older installers wrote.
   */
  installDir?: string | null;
}

// The text of the node runner chain around the baked path; afterNodeChain matches it whole. `${…}` in its parts is
// shell parameter expansion, not interpolation. The rule is the one of hooks/gsd-node-runner.sh (#7974). The text has no
// `case`: bash 3.2 reads the `)` of a pattern as the end of a command substitution.
export const NODE_CHAIN_HEAD = '"$(for n in "';
// The candidates after the baked path, in the order of the runner script. The bare word PATH stands for the walk.
const CHAIN_CANDIDATES = 'PATH "${HOME-}/.local/share/mise/shims/node" "${HOME-}/.volta/bin/node" '
  + '/opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node';
// The first `node` in an absolute PATH entry, found only when the loop reaches the word PATH, so that a hook with a good
// baked path does not walk PATH. The walk copies the rest of PATH at each step; this cost is accepted, because it is
// paid only when the baked path fails. It splits by parameter expansion, because zsh does not split an unquoted one, and
// does not ask `command -v`, whose answer can be a relative entry and differs between shells.
const CHAIN_PATH_WALK = '[ "$n" = PATH ] && n="$(p="${PATH-}:"; while [ -n "$p" ]; do d="${p%%:*}"; p="${p#*:}"; '
  + '[ "${d#/}" != "$d" ] && [ -f "$d/node" ] && [ -x "$d/node" ] && printf \'%s\' "$d/node" && break; done)";';
// A candidate is a regular file that can run, not a folder.
const CHAIN_RUNNABLE = '[ -f "$n" ] && [ -x "$n" ]';
// Absolute: a `/` root, or a drive letter with its `/`. A drive path counts only when `./` before it names no file: on
// Linux and macOS `D:/x/node` is a path below the start folder, and on Windows the second path cannot be there.
const CHAIN_ABSOLUTE = '{ [ "${n#/}" != "$n" ] || { [ "${n#[A-Za-z]:/}" != "$n" ] && [ ! -f "./$n" ]; }; }';
export const NODE_CHAIN_TAIL = `" ${CHAIN_CANDIDATES}; `
  + `do ${CHAIN_PATH_WALK} ${CHAIN_RUNNABLE} && ${CHAIN_ABSOLUTE} && printf '%s' "$n" && break; done)"`;
// The tail that releases wrote from PR #3790 up to #7974. It is read, so that such a command stays GSD's own, and it
// is not written.
const OLDER_NODE_CHAIN_TAIL = '" "$(command -v node)" /usr/local/bin/node /usr/bin/node; do [ -x "$n" ] && { [ "${n#/}" != "$n" ] || [ "${n#?:}" != "$n" ]; } && printf \'%s\' "$n" && break; done)"';

// The text of the PowerShell runner around the baked path and the script argument; powerShellRunnerArg matches it
// whole. This is the only form the installer has written (#5850).
export const PS_RUNNER_HEAD = '((@(';
export const PS_RUNNER_MIDDLE = ") + @(Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -like '*.exe' } | ForEach-Object { $_.Source })) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1) ";
export const PS_RUNNER_TAIL = '; exit $(if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 })';
// The inside of a PowerShell single-quoted literal, where every quote character is doubled (powerShellQuote).
const PS_LITERAL_BODY = "(?:[^'\\u2018-\\u201B]|''|\\u2018\\u2018|\\u2019\\u2019|\\u201A\\u201A|\\u201B\\u201B)*";
export const PS_LITERAL = new RegExp(`^'(${PS_LITERAL_BODY})'$`);
// The script argument under a variable, in double quotes or joined to a literal. GSD writes these two variables, in this
// letter case and without braces; the reader and parsePowerShellScript take the spellings from here.
const psQuoted = (variable: string) => new RegExp(`^"\\$${variable}(\\/[^"\\u201C-\\u201E]*)"$`);
const psJoined = (variable: string) => new RegExp(`^\\(\\$${variable} \\+ '(${PS_LITERAL_BODY})'\\)$`);
export const PS_PROJECT_QUOTED = psQuoted('env:CLAUDE_PROJECT_DIR');
export const PS_HOME_QUOTED = psQuoted('HOME');
export const PS_PROJECT_EXPR = psJoined('env:CLAUDE_PROJECT_DIR');
export const PS_HOME_EXPR = psJoined('HOME');
// [quoted, joined, the variable as read, whether PowerShell leaves it unset]. The last two are the mirror images:
// PowerShell sets neither `$CLAUDE_PROJECT_DIR` nor, on Windows, `$env:HOME`.
const PS_VARIABLES: ReadonlyArray<readonly [RegExp, RegExp, string, boolean]> = [
  [PS_HOME_QUOTED, PS_HOME_EXPR, '$HOME', false],
  [PS_PROJECT_QUOTED, PS_PROJECT_EXPR, '$CLAUDE_PROJECT_DIR', false],
  [psQuoted('env:HOME'), psJoined('env:HOME'), '$HOME', true],
  [psQuoted('CLAUDE_PROJECT_DIR'), psJoined('CLAUDE_PROJECT_DIR'), '$CLAUDE_PROJECT_DIR', true],
];

export const POWERSHELL_STATUSLINE_COMMAND = /^powershell -NoProfile -Command "if \(Test-Path -LiteralPath '(?:[^']|'')*'\) \{ & '(?:[^']|'')*' '((?:[^']|'')*)' \} else \{ & node '((?:[^']|'')*)' \}"$/;

/**
 * A PowerShell single-quoted string literal. PowerShell treats U+2018..U+201B
 * as single-quote delimiters as well as the ASCII quote, and each is escaped by
 * doubling itself.
 */
export function powerShellQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
}

/** The base folder of a `--portable-hooks` command: `$HOME/…` for a config folder under the home folder. */
export function projectPortableHookBaseDir({ configDir, homeDir }: { configDir?: string | null; homeDir?: string | null }): string {
  // A backslash is a legal POSIX file name character, so it separates only in a drive-letter or UNC path.
  const slashed = (text: string) => (/^(?:[A-Za-z]:|\\\\)/.test(text) ? text.replace(/\\/g, '/') : text.split(path.sep).join('/'));
  const normalizedConfigDir = slashed(String(configDir || ''));
  const normalizedHome = slashed(String(homeDir || ''));
  if (!normalizedConfigDir || !normalizedHome) return normalizedConfigDir;
  // Boundary-checked: `/home/ux` is not under `/home/u`.
  return (normalizedConfigDir.startsWith(normalizedHome) && (normalizedConfigDir.length === normalizedHome.length || normalizedConfigDir[normalizedHome.length] === '/'))
    ? '$HOME' + normalizedConfigDir.slice(normalizedHome.length)
    : normalizedConfigDir;
}

export function unquotePowerShell(value: string): string {
  return value.replace(/(['\u2018\u2019\u201A\u201B])\1/g, '$1');
}

/**
 * The script argument of a PowerShell runner command, as written; null for any other command. #7329: the text around
 * it is matched whole, so a command with a statement of its own is no runner, and reading takes linear time.
 */
export function powerShellRunnerArg(command: string): string | null {
  const body = command.replace(/^&\s+/, '').trim();
  if (!body.startsWith(PS_RUNNER_HEAD) || !body.endsWith(PS_RUNNER_TAIL)) return null;
  const end = body.indexOf(PS_RUNNER_MIDDLE, PS_RUNNER_HEAD.length);
  if (end < 0 || !PS_LITERAL.test(body.slice(PS_RUNNER_HEAD.length, end))) return null;
  return body.slice(end + PS_RUNNER_MIDDLE.length, body.length - PS_RUNNER_TAIL.length);
}

// An installer baked its own process.execPath, so: node under any of its names, or bun.
export const JS_RUNNER_NAME = '(?:node(?:js|-?\\d+(?:\\.\\d+)*)?|bun)';
// #7329: the only runners a pure hook call may name: those of a JS hook, and the shells.
const HOOK_RUNNER_BASENAME = new RegExp(`^(?:${JS_RUNNER_NAME}|bash|sh|zsh|pwsh|powershell)(?:\\.exe)?$`, 'i');
const JS_RUNNER_FILE = new RegExp(`^${JS_RUNNER_NAME}(?:\\.exe)?$`, 'i');
const SHELL_RUNNER_FILE = /^(?:bash|sh|zsh)(?:\.exe)?$/i;
// One shell word, quoted parts and all; no operator or substitution outside the quotes. Words are parted by spaces and
// tabs only: a newline ends a command. readShellWord says what a word may hold.
const SHELL_WORD = '((?:"[^"]*"|\'[^\']*\'|[^\\s"\';&|<>()`])+)';
const CHAIN_CALL_REST = new RegExp(`^[ \\t]+${SHELL_WORD}$`);
// Each quoted word is a whole double-quoted shell word, `\"` and all: a baked node path or config folder may hold one.
const RESOLVER_CALL_SHAPE = new RegExp(`^((?:"(?:\\\\.|[^"\\\\])*bash(?:\\.exe)?"|bash)[ \\t]+"(?:\\\\.|[^"\\\\])*gsd-node-runner\\.sh"[ \\t]+"(?:\\\\.|[^"\\\\])*")[ \\t]+${SHELL_WORD}$`);
const PLAIN_CALL_SHAPE = new RegExp(`^(?:${SHELL_WORD}[ \\t]+)?${SHELL_WORD}$`);
// #1693: a Windows rewrite JSON-encoded a `"$CLAUDE_PROJECT_DIR"/…` token, quotes and all.
const ENCODED_PROJECT_CALL_SHAPE = new RegExp(`^${SHELL_WORD}[ \\t]+"\\\\"\\$CLAUDE_PROJECT_DIR\\\\"(/[^"\\\\$\`]+)"$`);

/** A word that a shell reads as a comment, an option or an assignment, never as the file it runs. */
const NOT_A_FILE_WORD = /^(?:[#-]|[A-Za-z_]\w*\+?=)/;

/**
 * Whether a word escapes a quote, outside quotes or with the `\` that would close a double-quoted part, or ends in a
 * `\`: a shell does not part it where the quotes seem to.
 */
function escapesAQuote(word: string): boolean {
  let bare = ''; // the word with each quoted part as one `"`
  for (const [piece, double, single] of word.matchAll(/"([^"]*)"|'([^']*)'|\\\$|[^]/g)) {
    if (double !== undefined) {
      let backslashes = 0;
      while (double[double.length - 1 - backslashes] === '\\') backslashes += 1;
      if (backslashes % 2 === 1) return true; // `"…\"` does not end there
    }
    bare += double === undefined && single === undefined ? piece.replace('\\$', '_') : '"';
  }
  return /\\"|\\$/.test(bare);
}

/**
 * #7329: a path word without its quotes; null when it is not one path. It may expand only the variable it starts from
 * (`$NAME/`, `${NAME}/`); single-quoted text and `\$` are taken as written. #7539: also null for a comment, an option,
 * an assignment, and a quote escaped outside quotes or by the closing one. `literal` marks a leading `~` or `$` that
 * the quoting keeps from expanding: GSD's to rewrite, but the shell does not find the file there.
 */
function readPathWord(word: string): { value: string; literal: boolean } | null {
  if (escapesAQuote(word)) return null;
  let value = '';
  let expanding = '';
  for (const [piece, double, single] of word.matchAll(/"([^"]*)"|'([^']*)'|\\\$|[^]/g)) {
    const text = double ?? single ?? piece.slice(-1);
    value += text.replace(/\\\$/g, '$');
    expanding += single === undefined && piece !== '\\$' ? text.replace(/\\\$/g, '_') : '_';
  }
  if (/[$`]/.test(expanding.replace(/^\$(?:\{\w+\}|\w+)(?=[\\/])/, ''))) return null;
  if (NOT_A_FILE_WORD.test(value)) return null;
  // A quoted `~` or `$` is not the word's own first character.
  const literal = (value.startsWith('~') && !word.startsWith('~')) || (value.startsWith('$') && !expanding.startsWith('$'));
  return { value, literal };
}

/**
 * The file name of a runner a hook may name, however its folder is spelled or quoted (#7539: node may live under a
 * folder with `$`, a backtick or `%X%`); null for any other program, and for a word that runs a command of its own.
 */
function runnerName(word: string): string | null {
  if (substitutes(word) || escapesAQuote(word)) return null;
  const bare = word.replace(/["']/g, '');
  if (NOT_A_FILE_WORD.test(bare)) return null;
  const base = bare.split(/[\\/]/).pop() || '';
  return HOOK_RUNNER_BASENAME.test(base) ? base : null;
}

/**
 * The script a PowerShell runner or statusLine command names; undefined when the command is neither, null when its
 * argument is none this can read. `literal` as in readPathWord: PowerShell does not expand the path's start. A path
 * may hold a `$`, which parsePowerShellScript cannot spell for bash.
 */
function powerShellCallPath(command: string): { value: string; literal: boolean } | null | undefined {
  const status = command.match(POWERSHELL_STATUSLINE_COMMAND);
  if (status) return { value: unquotePowerShell(status[2]), literal: false };
  const arg = powerShellRunnerArg(command);
  if (arg === null) return undefined;
  const quoted = arg.match(PS_LITERAL);
  if (quoted) {
    // In single quotes a `$` or `~` is a plain character.
    const value = unquotePowerShell(quoted[1]);
    return { value, literal: /^[$~]/.test(value) };
  }
  for (const [doubleQuoted, joined, variable, literal] of PS_VARIABLES) {
    const sum = arg.match(joined);
    if (sum) return { value: variable + unquotePowerShell(sum[1]), literal };
    const plain = arg.match(doubleQuoted);
    // In double quotes a further `$` or a backtick is not the character it looks like.
    if (plain) return /[$`]/.test(plain[1]) ? null : { value: variable + plain[1], literal };
  }
  return null;
}

/** Whether shell text runs a command of its own: an unescaped `$(` or pair of backticks. One backtick is a name. */
export function substitutes(text: string): boolean {
  return /\$\(|`[^`]*`/.test(text.replace(/\\./g, ''));
}

/** The parts of a command that starts with exactly the installer's node runner chain, of this or an older release. */
function readNodeChain(command: string): { baked: string; rest: string; older: boolean } | null {
  if (!command.startsWith(NODE_CHAIN_HEAD)) return null;
  for (const tail of [NODE_CHAIN_TAIL, OLDER_NODE_CHAIN_TAIL]) {
    const end = command.indexOf(tail, NODE_CHAIN_HEAD.length);
    if (end < 0) continue;
    const baked = command.slice(NODE_CHAIN_HEAD.length, end);
    if (/^(?:\\.|[^"\\`$])*$/.test(baked)) return { baked, rest: command.slice(end + tail.length), older: tail !== NODE_CHAIN_TAIL };
  }
  return null;
}

/** The text after the installer's node runner chain, when `command` starts with exactly that chain; else null. */
function afterNodeChain(command: string): string | null {
  return readNodeChain(command)?.rest ?? null;
}

/**
 * #7974: `command` with the chain of this release in place of an older one, the baked path and everything after the chain
 * as written; null for a command that does not start with an older chain.
 */
export function withCurrentNodeChain(command: string): string | null {
  const chain = readNodeChain(command);
  return chain?.older ? `${NODE_CHAIN_HEAD}${chain.baked}${NODE_CHAIN_TAIL}${chain.rest}` : null;
}

/** A path with `/` for each run of separators: a JSON-escaped Windows path reaches the command with `\\` doubled. */
export function forwardSlashes(text: string): string {
  return text.replace(/[\\/]+/g, '/');
}

// `forwardSlashes` for a path that goes to `fs`: the two separators that start a network path stay two.
const slashed = (text: string): string => text.replace(/\\/g, '/');

/** The `gsd-*` file name when `scriptPath` is a path ending in `hooks/<that file>`, else null. */
export function gsdHookFileName(scriptPath: string): string | null {
  if (/\$\(|`/.test(scriptPath)) return null;
  // The retired update check is known by its name alone: old installers put it outside a `hooks/` folder.
  const m = forwardSlashes(scriptPath).match(/(?:^|\/)hooks\/(gsd-[\w.-]+\.(?:js|sh|cmd))$|(?:^|\/)(gsd-update-check\.js)$/);
  return m ? m[1] ?? m[2] : null;
}

/**
 * #7539: the hook files GSD ships, and the Windows shims it generates. A `gsd-*` file of any other name is the user's.
 * This module is a leaf that runs from layouts without `scripts/` or `hooks/` beside it, so it cannot read the build's
 * list; a test holds this one to it, to the hook registry and to the files in `hooks/`.
 */
export const SHIPPED_HOOK_FILES: readonly string[] = [
  'gsd-agent-isolation-guard.js', 'gsd-antigravity-adapter.js', 'gsd-check-update-worker.js', 'gsd-check-update.js',
  'gsd-config-reload.js', 'gsd-context-monitor.js', 'gsd-cursor-post-tool.js', 'gsd-cursor-pre-tool.js',
  'gsd-cursor-session-start.js', 'gsd-cursor-stop.js', 'gsd-cursor-subagent-start.js', 'gsd-cursor-subagent-stop.js',
  'gsd-ensure-canonical-path.js', 'gsd-graphify-update.sh', 'gsd-node-runner.sh', 'gsd-path-export.js',
  'gsd-pause-hook.js', 'gsd-phase-boundary.sh', 'gsd-prompt-guard.js', 'gsd-read-guard.js',
  'gsd-read-injection-scanner.js', 'gsd-resume-hook.js', 'gsd-secret-read-guard.js', 'gsd-session-state.sh',
  'gsd-statusline.js', 'gsd-update-banner.js', 'gsd-validate-commit.sh', 'gsd-windsurf-pre-command.js',
  'gsd-windsurf-pre-write.js', 'gsd-workflow-guard.js', 'gsd-worktree-path-guard.js', 'gsd-write-guard.js',
  'gsd-check-update.cmd', 'gsd-context-monitor.cmd',
];

/** Removed features whose registrations the installer takes out of a settings file. */
export const REMOVED_HOOK_FILES: readonly string[] = [
  'gsd-notify.sh', 'gsd-intel-index.js', 'gsd-intel-session.js', 'gsd-intel-prune.js',
  'gsd-check-update.sh', // the update check before it was written in Node
];

// Old installers wrote this one to `<config>/get-shit-done/hooks/`, not to `<config>/hooks/`. // gsd-allow-legacy-name
const EARLIER_UPDATE_CHECK = 'gsd-update-check.js';

const GSD_HOOK_FILES = new Set<string>([
  ...SHIPPED_HOOK_FILES,
  ...REMOVED_HOOK_FILES,
  EARLIER_UPDATE_CHECK,
]);

/** #7539: whether `file` is the name of a hook GSD ships or has shipped. */
export function isGsdHookName(file: string): boolean {
  return GSD_HOOK_FILES.has(file);
}

/**
 * Whether the runner `name`, null for a command that is the path alone, runs a script of this kind: node and bun a
 * `.js`, the shells a `.sh`, and a `.cmd` runs by itself.
 */
function runnerRuns(name: string | null, script: string): boolean {
  const kind = /\.(js|sh|cmd)$/i.exec(script)?.[1].toLowerCase();
  if (name === null || kind === undefined) return true;
  if (kind === 'js') return JS_RUNNER_FILE.test(name);
  return kind === 'sh' && SHELL_RUNNER_FILE.test(name);
}

/** The install folder as given and resolved, each also with `/` separators. */
function installDirs(installDir: string): string[] {
  return [...new Set([installDir, path.resolve(installDir)].flatMap((dir) => [dir, dir.replace(/\\/g, '/')]))];
}

/**
 * #7539: GSD's builders write `<installDir>/hooks/<file>` as it is, JSON-escaped, or as a PowerShell literal, and the
 * folder's name may hold `$`, a backtick or a quote. Exactly the text they write for this install is swapped for an
 * inert `/__gsd<n>__` before the command is read, and `restore` swaps it back in the path the command gives.
 */
function maskInstallDir(command: string, installDir: string): { masked: string; restore: (text: string) => string } {
  const values: string[] = [];
  let masked = command;
  // One underscore more than any `__gsd…` of the command has: found in one pass, however long a run is.
  const taken = (command.match(/(?<=__gsd)_*/g) ?? []).reduce((most, run) => Math.max(most, run.length + 1), 0);
  const marker = `__gsd${'_'.repeat(taken)}`;
  const swap = (written: string, opening: string, value: string): void => {
    if (!masked.includes(written)) return;
    masked = masked.split(written).join(`${opening}/${marker}${values.push(value) - 1}__/hooks/`);
  };
  for (const dir of installDirs(installDir)) {
    const portable = projectPortableHookBaseDir({ configDir: dir, homeDir: os.homedir() });
    for (const base of new Set([dir, portable])) {
      swap(JSON.stringify(`${base}/hooks/`).slice(0, -1), '"', base);
      // GSD writes no `'$HOME/…'` literal: no shell would expand it.
      if (!base.startsWith('$')) swap(powerShellQuote(`${base}/hooks/`).slice(0, -1), "'", base);
    }
    // powerShellScriptArg's spelling of a `$HOME` path that a PowerShell double-quoted string cannot hold.
    if (portable.startsWith('$HOME/')) {
      const rest = portable.slice('$HOME'.length);
      swap(`($HOME + ${powerShellQuote(`${rest}/hooks/`).slice(0, -1)}`, "($HOME + '", rest);
    }
  }
  return { masked, restore: (text) => values.reduce((out, value, i) => out.split(`/${marker}${i}__`).join(value), text) };
}

/** The path of an unquoted `node|bash <installDir>/hooks/<file>` call, with the runner; null for any other command. */
function unquotedInstallPath(command: string, installDir: string): {
  runner: string; script: string; file: string; path: string;
} | null {
  const m = command.match(/^(node|bash)[ \t]+(.+)$/);
  if (!m) return null;
  const script = forwardSlashes(m[2]);
  for (const dir of installDirs(installDir)) {
    const root = forwardSlashes(dir).replace(/\/$/, '');
    for (const hooks of [`${root}/hooks/`, `${root}/get-shit-done/hooks/`]) { // gsd-allow-legacy-name: the path an old codex install wrote
      const file = script.slice(hooks.length);
      if (script.startsWith(hooks) && /^[\w.-]+\.(?:js|sh)$/.test(file)) return { runner: m[1], script, file, path: m[2] };
    }
  }
  return null;
}

interface ReadCall {
  /** The path the hook calls. */
  script: string;
  /** The same path with the install folder's text swapped out, so that only what lies below it is judged. */
  inert: string;
  /** Whether a shell runs the script: the runner fits the file, and the path's `~` or `$` expands. */
  works: boolean;
}

/** gsdHookCallPath's reading. */
function readCall(hook: HookCall, opts: HookCallOptions): ReadCall | null {
  if (!hook || typeof hook.command !== 'string') return null;
  const command = hook.command.trim();
  const { installDir } = opts;
  if (Array.isArray(hook.args) && hook.args.length > 0) {
    const [script] = hook.args as unknown[];
    if (hook.args.length !== 1 || typeof script !== 'string') return null;
    // Only the install folder's own text is swapped out here, so no project is assumed.
    const file = installHookFile(script, installDir, { isGlobal: true });
    const inert = file === null ? script : `/hooks/${file}`;
    const runner = runnerName(command);
    return runner === null ? null : { script, inert, works: runnerRuns(runner, inert) };
  }
  const trimmed = command.replace(/^&[ \t]+/, '');
  if (installDir) {
    const old = unquotedInstallPath(trimmed, installDir);
    if (old !== null) {
      const inert = `/hooks/${old.file}`;
      return { script: old.script, inert, works: runnerRuns(old.runner, inert) };
    }
  }
  const { masked, restore } = installDir ? maskInstallDir(command, installDir) : { masked: command, restore: (text: string) => text };
  // `runner` is undefined for a word that names no runner, null for a command that has none.
  const call = (word: { value: string; literal: boolean } | null, runner: string | null | undefined): ReadCall | null => {
    if (word === null || runner === undefined) return null;
    const script = restore(word.value);
    // A hooks folder that is a link may be spelled by its target, which need not be named `hooks`.
    const file = substitutes(word.value) ? null : installHookFile(script, installDir, { isGlobal: true });
    const inert = file === null ? word.value : `/hooks/${file}`;
    return { script, inert, works: !word.literal && runnerRuns(runner, inert) };
  };
  const runnerOf = (word: string): string | undefined => runnerName(word) ?? undefined;
  const asWritten = (value: string | null): { value: string; literal: boolean } | null =>
    (value === null ? null : { value, literal: false });

  const powerShell = powerShellCallPath(masked);
  // The mask also covers `"$HOME/…/hooks/`, which the anchored argument form reads only as written.
  if (powerShell !== undefined) return call(powerShell ?? powerShellCallPath(command) ?? null, 'node');
  const rest = masked.replace(/^&[ \t]+/, '');
  const chained = afterNodeChain(rest)?.match(CHAIN_CALL_REST);
  if (chained) return call(readPathWord(chained[1]), 'node');
  const resolved = rest.match(RESOLVER_CALL_SHAPE);
  if (resolved) return substitutes(resolved[1]) ? null : call(readPathWord(resolved[2]), 'node');
  const encoded = rest.match(ENCODED_PROJECT_CALL_SHAPE);
  if (encoded) return call(asWritten(`$CLAUDE_PROJECT_DIR${encoded[2]}`), runnerOf(encoded[1]));
  const m = rest.match(PLAIN_CALL_SHAPE);
  if (!m) return null;
  return call(readPathWord(m[2]), m[1] === undefined ? null : runnerOf(m[1]));
}

/**
 * The path a hook calls, quotes gone, when calling it is all the hook does: an optional runner and one path, or a
 * runner with that path as its only argument. null for every other command.
 */
export function gsdHookCallPath(hook: HookCall, opts: HookCallOptions = {}): string | null {
  return readCall(hook, opts)?.script ?? null;
}

/**
 * #7329: the GSD hook file a hook calls, and so GSD's own entry, whichever runner it names; null for every other
 * command, among them one that only names the file (`sha256sum hooks/gsd-write-guard.js >> log`).
 */
export function gsdHookCallFile(hook: HookCall, opts: HookCallOptions = {}): string | null {
  const call = readCall(hook, opts);
  return call === null ? null : gsdHookFileName(call.inert);
}

/**
 * #7539: whether a hook that calls a script also runs it; `bash x.js` and `node '$HOME/x.js'` do not. This judges the
 * spelling alone, on whichever host reads it; gsdHookStandsIn asks what this install writes.
 */
export function gsdHookWorks(hook: HookCall, opts: HookCallOptions = {}): boolean {
  return readCall(hook, opts)?.works === true;
}

/** A command GSD's builders write today, and the shell that runs it. */
export interface TodaysCommand {
  command: string;
  shell: 'bash' | 'powershell';
}

export interface TodaysCommands {
  /** Every command GSD's builders write today for the hook `file` on this host, with NODE_PATH_MARK for the node path. */
  todays: (file: string) => readonly TodaysCommand[];
}

/** Stands for the node path an installer bakes into a command. */
export const NODE_PATH_MARK = '/__gsd_node_path__';

// A path that cannot end the quoting around it: in double quotes, with the escapes the builders write; in a PowerShell
// literal. The statusLine's literals stand inside double quotes, so both hold there.
const IN_DOUBLE_QUOTES = /^(?:[^"$`\\\r\n]|\\[\\$`])+$/;
const IN_PS_LITERAL = new RegExp(`^(?:(?![\\r\\n])${PS_LITERAL_BODY.slice(3, -2)})+$`);

/** Whether `command` is `today`, word for word, but for the node path, which may be any path its quoting holds. */
function isTodaysCommand(command: string, today: string): boolean {
  const parts = today.split(NODE_PATH_MARK);
  const places = parts.length - 1;
  if (places === 0) return command === today;
  const length = (command.length - parts.join('').length) / places;
  if (!Number.isInteger(length) || length <= 0) return false;
  const node = command.slice(parts[0].length, parts[0].length + length);
  if (command !== parts.join(node)) return false;
  if (parts[0].endsWith('"')) return IN_DOUBLE_QUOTES.test(node);
  return IN_PS_LITERAL.test(node) && !(today.startsWith('powershell ') && /["$`\\]/.test(node));
}

/**
 * #7539: whether a call stands in for GSD's own: it is, word for word, a command GSD's builders write today for this
 * script on this host, but for the baked node path, which the command itself tests (#3662), and its `shell` key names no
 * other shell. An entry with `args` is not run through a shell (#976): it has to work and to name no other shell. Every
 * other command gets GSD's own beside it: at worst a script runs twice. Decided here alone.
 */
export function gsdHookStandsIn(hook: HookCall, opts: HookCallOptions & TodaysCommands): boolean {
  const call = readCall(hook, opts);
  const file = call === null ? null : gsdHookFileName(call.inert);
  if (call?.works !== true || file === null) return false;
  const todays = opts.todays(file);
  const shellFits = (today: TodaysCommand): boolean => hook.shell === undefined || hook.shell === today.shell;
  if (Array.isArray(hook.args) && hook.args.length > 0) return todays.length === 0 ? hook.shell === undefined : todays.some(shellFits);
  return todays.some((today) => shellFits(today) && isTodaysCommand(String(hook.command), today.command));
}

export interface ScriptScope {
  /** The install's scope, as the installer was run: a local install's project is the parent of its config folder. */
  isGlobal: boolean;
  /** Also read a path relative to the project folder. */
  relative?: boolean;
}

/**
 * `scriptPath` with `~`, `$HOME`, a variable that names the config folder here (`$CLAUDE_CONFIG_DIR`) and, for a local
 * install, `$CLAUDE_PROJECT_DIR` resolved. For a global install the project is not known.
 */
function expandScript(scriptPath: string, installDir: string, { isGlobal, relative = false }: ScriptScope): string {
  // Each is followed by a separator below: a home or project at `/` must not give `//…`, which names a server.
  const bare = (dir: string): string => dir.replace(/[\\/]+$/, '');
  const home = bare(os.homedir());
  const root = path.resolve(installDir);
  const project = isGlobal ? null : bare(path.dirname(root));
  let script = scriptPath.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=[\\/])/, () => home);
  if (project !== null) {
    script = script.replace(/^(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\})(?=[\\/])/, () => project);
    if (relative && !/^(?:[\\/$~]|[A-Za-z]:)/.test(script)) script = `${project}/${script}`;
  }
  return script.replace(/^\$(?:\{(\w+)\}|(\w+))(?=[\\/])/, (spelled, braced: string | undefined, plain: string | undefined) => {
    const value = process.env[(braced ?? plain) as string];
    return value && path.resolve(value) === root ? bare(root) : spelled;
  });
}

// The server and share of a path that starts with two separators, `\\?\UNC\server\share` read as the two it names.
const NETWORK_ROOT = /^[\\/]{2,}(?:[?.][\\/]+UNC[\\/]+)?([^\\/]+)(?:[\\/]+([^\\/]+))?/i;
function hostShare(file: string): string | null {
  const root = NETWORK_ROOT.exec(file);
  return root === null ? null : `${root[1]}/${root[2] ?? ''}`.toLowerCase();
}

/**
 * #7539: whether `file` may be handed to `fs`. A hook path is text from a settings file that a cloned repository may
 * carry, and one that starts with two separators makes Windows contact the server it names: such a path is looked up
 * only on the server and share of the install folder. The same on every platform, so that it is testable on each.
 */
function mayLookUp(file: string, installDir: string): boolean {
  // `fs` gets the path resolved, where `..` may lead to another server or share than the text starts with.
  return [file, path.win32.normalize(file)].every((spelled) => {
    if (!/^[\\/]{2}/.test(spelled)) return true;
    const named = hostShare(spelled);
    return named !== null && named === (hostShare(installDir) ?? hostShare(path.resolve(installDir)));
  });
}

// Links followed as far as the path exists, so that a removed file under a linked folder still reads as below it. Down
// from the root and without recursion: a path of any length costs one lookup per folder that exists, and one more.
const realPath = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch { /* a part of it is not there */ }
  const full = path.resolve(file);
  const { root } = path.parse(full);
  const parts = full.slice(root.length).split(path.sep).filter(Boolean);
  let real = root;
  let followed = 0;
  for (; followed < parts.length; followed++) {
    try {
      real = fs.realpathSync(path.join(real, parts[followed]));
    } catch {
      break;
    }
  }
  return path.join(real, parts.slice(followed).join(path.sep));
};

// Whether `file` stands directly in this install's hooks folder, as spelled or as resolved.
function isInHooksFolder(installDir: string, file: string): boolean {
  const hooks = path.join(path.resolve(installDir), 'hooks');
  const folder = path.dirname(path.resolve(file));
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  return same(folder, hooks) || same(realPath(folder), realPath(hooks));
}

// Whether `file` is where this install holds the hook `name`: directly in its hooks folder. The update check's earlier
// name was written elsewhere below the config folder, so for that name anywhere below it counts.
function isInstallsScript(installDir: string, file: string, name: string): boolean {
  if (isInHooksFolder(installDir, file)) return true;
  if (name !== EARLIER_UPDATE_CHECK) return false;
  return [[installDir, file], [realPath(installDir), realPath(file)]].some(([dir, target]) => {
    const below = path.relative(path.resolve(dir), path.resolve(target));
    return below !== '..' && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below); // allow-handrolled-containment: ownership of a hook entry, no file access is decided here
  });
}

/**
 * Where the GSD script that a hook calls is: in this install's hooks folder, elsewhere, nowhere (no such file), or at a
 * path that cannot be resolved here. null for a hook that calls no script of a name GSD ships or has shipped.
 */
export function gsdScriptPlace(hook: HookCall, installDir: string, isGlobal: boolean):
  'own' | 'other' | 'gone' | 'unresolved' | null {
  const name = gsdHookCallFile(hook, { installDir });
  if (name === null || !isGsdHookName(name)) return null;
  const script = expandScript(gsdHookCallPath(hook, { installDir }) as string, installDir, { isGlobal, relative: true });
  // A path that may not be looked up is this install's by its text, or it cannot be resolved.
  if (!mayLookUp(script, installDir)) return installHookFile(script, installDir, { isGlobal }) === null ? 'unresolved' : 'own';
  // A Windows command may write the path with backslashes, which a POSIX host does not read as separators.
  const spellings = [script, slashed(script)];
  if (/^[$%~]/.test(script) || !spellings.some((file) => path.isAbsolute(file) || /^[A-Za-z]:/.test(file))) return 'unresolved';
  const found = spellings.find((file) => fs.existsSync(file));
  if (found === undefined) return 'gone';
  // A hooks folder a user linked elsewhere is still this install's; a plugin's `hooks/` folder below it is not.
  return isInstallsScript(installDir, found, name) ? 'own' : 'other';
}

/**
 * #7539: the question before GSD moves, prunes, rewrites, re-matches, times, dedupes or removes a hook: is it this
 * install's to change? It is when it calls a script of a GSD name that is in this install's hooks folder or that no
 * longer exists. Any other existing file, and a path that cannot be resolved here, are another install's or the user's.
 * `goneOnlyInside`: a missing script counts only when its path lies in this install's hooks folder.
 */
export function isThisInstallsHook(hook: HookCall, installDir: string, isGlobal: boolean,
  { goneOnlyInside = false }: { goneOnlyInside?: boolean } = {}): boolean {
  const place = gsdScriptPlace(hook, installDir, isGlobal);
  if (place !== 'gone' || !goneOnlyInside) return place === 'own' || place === 'gone';
  const script = expandScript(gsdHookCallPath(hook, { installDir }) as string, installDir, { isGlobal, relative: true });
  return isInstallsScript(installDir, slashed(script), gsdHookCallFile(hook, { installDir }) as string);
}

/**
 * #7539: isThisInstallsHook for the shared settings.json of a runtime whose local install writes its own file (#338).
 * The file is the team's, so a missing script outside this install's folder stays.
 */
export function isThisInstallsSharedHook(hook: HookCall, installDir: string, isGlobal: boolean): boolean {
  return isThisInstallsHook(hook, installDir, isGlobal, { goneOnlyInside: true });
}

/**
 * The file that a hook's script path is on this machine, spelled one way: expanded as this install reads it, links
 * followed. null when the hook calls no script or the file is not there.
 */
export function hookScriptFile(hook: HookCall, installDir: string, isGlobal: boolean): string | null {
  const script = gsdHookCallPath(hook, { installDir });
  if (script === null) return null;
  const expanded = expandScript(script, installDir, { isGlobal, relative: true });
  if (!mayLookUp(expanded, installDir)) return null;
  const found = [expanded, slashed(expanded)].find((file) => path.isAbsolute(file) && fs.existsSync(file));
  if (found === undefined) return null;
  return process.platform === 'win32' ? realPath(found).toLowerCase() : realPath(found);
}

/**
 * A value as JSON with its object keys sorted, so that two equal hooks give one string.
 */
function sortedKeys(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
}

/** The key of a value: its sorted JSON, or `self` when it is nested too deeply to serialize, so it equals no other. */
export function keyOf(value: unknown, self: unknown = value): unknown {
  try {
    return sortedKeys(value);
  } catch {
    return self;
  }
}

/**
 * #7539: a hook as compared between two spellings: a call that runs its script with the script's name and file for its
 * command, every other hook as it is. Two scripts that are links to one file stay two.
 */
export function comparedByScript<T extends HookCall>(hook: T, installDir: string, isGlobal: boolean,
  standsIn: (call: HookCall) => boolean): T {
  if (!hook || typeof hook.command !== 'string' || hook.args) return hook;
  const call = { command: hook.command, shell: hook.shell };
  const script = standsIn(call) ? hookScriptFile(call, installDir, isGlobal) : null;
  if (script === null) return hook;
  const name = gsdHookCallFile(call, { installDir }) ?? '';
  return { ...hook, command: JSON.stringify([process.platform === 'win32' ? name.toLowerCase() : name, script]) };
}

/** A timer holds 2147483647 ms; a longer timeout may run out at once. */
export const MAX_HOOK_TIMEOUT_S = 2147483;

/**
 * #7539: whether the call that `stays` may stand in for another one of the same script: both have the same timeout, or
 * none, or the script's row has a timeout of its own and `stays` has a number from it up to MAX_HOOK_TIMEOUT_S.
 */
export function mayStandInFor(stays: { timeout?: unknown }, other: { timeout?: unknown }, rowTimeout: number | undefined): boolean {
  return keyOf(stays.timeout, stays) === keyOf(other.timeout, other)
    || (rowTimeout !== undefined && typeof stays.timeout === 'number'
      && stays.timeout >= rowTimeout && stays.timeout <= MAX_HOOK_TIMEOUT_S);
}

/**
 * The name of the file in this install's hooks folder that `scriptPath` is, as GSD or a user spells it: absolute,
 * `$HOME/…`, `~/…`, or under `$CLAUDE_PROJECT_DIR` for a local install; `relative` also reads a path from the project
 * folder. null for a path anywhere else. For a name of a GSD hook, or the retired `statusline.js`, a link on the way to
 * the folder is followed where the path may be looked up; every other name is the user's and is read by its text alone.
 */
export function installHookFile(scriptPath: string, installDir: string | null | undefined, scope: ScriptScope): string | null {
  if (!installDir) return null;
  const script = expandScript(scriptPath, installDir, scope);
  const normalize = (text: string): string => {
    const slashed = path.posix.normalize(forwardSlashes(text));
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const full = normalize(script);
  const file = forwardSlashes(script).split('/').pop() as string;
  // The text reads a Windows path on any host; a path of this host may also reach the folder through a link.
  const mayFollow = (isGsdHookName(file) || file === 'statusline.js') && path.isAbsolute(script)
    && mayLookUp(script, installDir);
  const inHooks = installDirs(installDir).some((dir) => {
    const hooks = `${normalize(dir).replace(/\/$/, '')}/hooks/`;
    return full.startsWith(hooks) && !full.slice(hooks.length).includes('/');
  }) || (mayFollow && isInHooksFolder(installDir, slashed(script)));
  return inHooks ? file : null;
}
