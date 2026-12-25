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

import os from 'node:os';
import path from 'node:path';

/** The keys of a settings hook that say what it runs. */
export interface HookCall {
  command?: unknown;
  args?: unknown;
}

export interface HookCallOptions {
  /**
   * The install's config folder. Exactly what GSD's builders write for a path under its hooks folder is read as that
   * path, whatever the folder's name holds (a space, `$`, a backtick, a quote), and so is the unquoted
   * `node|bash <path>` older installers wrote.
   */
  installDir?: string | null;
}

// The text of the node runner chain around the baked path; afterNodeChain matches it whole. `${…}` in the tail is
// shell parameter expansion, not interpolation.
export const NODE_CHAIN_HEAD = '"$(for n in "';
export const NODE_CHAIN_TAIL = '" "$(command -v node)" /usr/local/bin/node /usr/bin/node; do [ -x "$n" ] && { [ "${n#/}" != "$n" ] || [ "${n#?:}" != "$n" ]; } && printf \'%s\' "$n" && break; done)"';

// The text of the PowerShell runner around the baked path and the script argument; powerShellRunnerArg matches it
// whole. This is the only form the installer has written (#5850).
export const PS_RUNNER_HEAD = '((@(';
export const PS_RUNNER_MIDDLE = ") + @(Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -like '*.exe' } | ForEach-Object { $_.Source })) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1) ";
export const PS_RUNNER_TAIL = '; exit $(if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 })';
// The inside of a PowerShell single-quoted literal, where every quote character is doubled (powerShellQuote).
const PS_LITERAL_BODY = "(?:[^'\\u2018-\\u201B]|''|\\u2018\\u2018|\\u2019\\u2019|\\u201A\\u201A|\\u201B\\u201B)*";
export const PS_LITERAL = new RegExp(`^'(${PS_LITERAL_BODY})'$`);
export const PS_PROJECT_EXPR = new RegExp(`^\\(\\$env:CLAUDE_PROJECT_DIR \\+ '(${PS_LITERAL_BODY})'\\)$`);
export const PS_HOME_EXPR = new RegExp(`^\\(\\$HOME \\+ '(${PS_LITERAL_BODY})'\\)$`);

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
  // Native separators only: a backslash is a legal POSIX file name character.
  const normalizedConfigDir = String(configDir || '').split(path.sep).join('/');
  const normalizedHome = String(homeDir || '').split(path.sep).join('/');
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
const RESOLVER_CALL_SHAPE = new RegExp(`^((?:"[^"]*bash(?:\\.exe)?"|bash)[ \\t]+"[^"]*gsd-node-runner\\.sh"[ \\t]+"[^"]*")[ \\t]+${SHELL_WORD}$`);
const PLAIN_CALL_SHAPE = new RegExp(`^(?:${SHELL_WORD}[ \\t]+)?${SHELL_WORD}$`);
const ONLY_WORD_SHAPE = new RegExp(`^(?:&[ \\t]+)?${SHELL_WORD}$`);
// #1693: a Windows rewrite JSON-encoded a `"$CLAUDE_PROJECT_DIR"/…` token, quotes and all.
const ENCODED_PROJECT_CALL_SHAPE = new RegExp(`^${SHELL_WORD}[ \\t]+"\\\\"\\$CLAUDE_PROJECT_DIR\\\\"(/[^"\\\\$\`]+)"$`);

/**
 * #7329: a shell word without its quotes; null when a shell would not run it as that path. It may expand only the
 * variable its path starts from (`$NAME/`, `${NAME}/`); single-quoted text and `\$` are taken as written. #7539: also
 * null for a comment, an option, an assignment, a glob or brace pattern, a quote escaped outside quotes or by the
 * closing one, another user's `~name`, a `~` or `$` that quoting keeps literal at the start, a cmd `%VAR%`, and a
 * leading `!`, `@` or `^`, which a shell or PowerShell reads as its own.
 */
function readShellWord(word: string): string | null {
  let value = '';
  let expanding = '';
  let bare = ''; // the word with each quoted part as one `"`
  for (const [piece, double, single] of word.matchAll(/"([^"]*)"|'([^']*)'|\\\$|[^]/g)) {
    if (double !== undefined) {
      let backslashes = 0;
      while (double[double.length - 1 - backslashes] === '\\') backslashes += 1;
      if (backslashes % 2 === 1) return null; // `"…\"` does not end there
    }
    const text = double ?? single ?? piece.slice(-1);
    value += text.replace(/\\\$/g, '$');
    expanding += single === undefined && piece !== '\\$' ? text.replace(/\\\$/g, '_') : '_';
    bare += double === undefined && single === undefined ? piece.replace('\\$', '_') : '"';
  }
  if (/[$`]/.test(expanding.replace(/^\$(?:\{\w+\}|\w+)(?=[\\/])/, ''))) return null;
  if (/[*?[{]|\\"|\\$/.test(bare.replace(/^\$\{\w+\}/, '')) || /^~(?![\\/])/.test(bare)) return null;
  if ((value.startsWith('~') && !bare.startsWith('~')) || (value.startsWith('$') && !expanding.startsWith('$'))) return null;
  return /^(?:[#!@^-]|[A-Za-z_]\w*\+?=)|%\w+%/.test(value) ? null : value;
}

/**
 * The script a PowerShell runner or statusLine command names; undefined when the command is neither, null when its
 * argument is none this can read. A literal may hold a `$`, which parsePowerShellScript cannot spell for bash.
 */
function powerShellCallPath(command: string): string | null | undefined {
  const status = command.match(POWERSHELL_STATUSLINE_COMMAND);
  if (status) return unquotePowerShell(status[2]);
  const arg = powerShellRunnerArg(command);
  if (arg === null) return undefined;
  const literal = arg.match(PS_LITERAL);
  if (literal) return unquotePowerShell(literal[1]);
  const anchored = arg.match(/^"\$(?:env:)?(CLAUDE_PROJECT_DIR|HOME)(\/[^"\u201C-\u201E$`]*)"$/);
  if (anchored) return `$${anchored[1]}${anchored[2]}`;
  const project = arg.match(PS_PROJECT_EXPR);
  if (project) return `$CLAUDE_PROJECT_DIR${unquotePowerShell(project[1])}`;
  const home = arg.match(PS_HOME_EXPR);
  return home ? `$HOME${unquotePowerShell(home[1])}` : null;
}

/** Whether shell text runs a command of its own: an unescaped `$(` or backtick. */
export function substitutes(text: string): boolean {
  return /\$\(|`/.test(text.replace(/\\./g, ''));
}

/** The text after the installer's node runner chain, when `command` starts with exactly that chain; else null. */
function afterNodeChain(command: string): string | null {
  if (!command.startsWith(NODE_CHAIN_HEAD)) return null;
  const end = command.indexOf(NODE_CHAIN_TAIL, NODE_CHAIN_HEAD.length);
  if (end < 0 || !/^(?:\\.|[^"\\`$])*$/.test(command.slice(NODE_CHAIN_HEAD.length, end))) return null;
  return command.slice(end + NODE_CHAIN_TAIL.length);
}

/** A path with `/` for each run of separators: a JSON-escaped Windows path reaches the command with `\\` doubled. */
export function forwardSlashes(text: string): string {
  return text.replace(/[\\/]+/g, '/');
}

/** The `gsd-*` file name when `scriptPath` is a path ending in `hooks/<that file>`, else null. */
export function gsdHookFileName(scriptPath: string): string | null {
  if (/\$\(|`/.test(scriptPath)) return null;
  const m = forwardSlashes(scriptPath).match(/(?:^|\/)hooks\/(gsd-[\w.-]+\.(?:js|sh|cmd))$/);
  return m ? m[1] : null;
}

/**
 * Whether the runner `name` runs a script of this kind: node and bun a `.js`, the shells a `.sh`, and nothing named
 * here a `.cmd`. A path with another ending only asks that the runner is one a hook may name.
 */
function runnerRuns(name: string, script: string): boolean {
  const base = name.replace(/\\/g, '/').split('/').pop() || '';
  const kind = /\.(js|sh|cmd)$/i.exec(script)?.[1].toLowerCase();
  if (kind === undefined) return HOOK_RUNNER_BASENAME.test(base);
  if (kind === 'js') return JS_RUNNER_FILE.test(base);
  return kind === 'sh' && SHELL_RUNNER_FILE.test(base);
}

/** runnerRuns for a runner as the command spells it. */
function wordRuns(word: string, script: string): boolean {
  const runner = readShellWord(word);
  return runner !== null && runnerRuns(runner, script);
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
  const swap = (written: string, opening: string, value: string): void => {
    if (!masked.includes(written)) return;
    masked = masked.split(written).join(`${opening}/__gsd${values.push(value) - 1}__/hooks/`);
  };
  for (const dir of installDirs(installDir)) {
    const portable = projectPortableHookBaseDir({ configDir: dir, homeDir: os.homedir() });
    for (const base of new Set([dir, portable])) {
      swap(JSON.stringify(`${base}/hooks/`).slice(0, -1), '"', base);
      swap(powerShellQuote(`${base}/hooks/`).slice(0, -1), "'", base);
    }
    // powerShellScriptArg's spelling of a `$HOME` path that a PowerShell double-quoted string cannot hold.
    if (portable.startsWith('$HOME/')) {
      const rest = portable.slice('$HOME'.length);
      swap(`($HOME + ${powerShellQuote(`${rest}/hooks/`).slice(0, -1)}`, "($HOME + '", rest);
    }
  }
  return { masked, restore: (text) => values.reduce((out, value, i) => out.split(`/__gsd${i}__`).join(value), text) };
}

/** The path of an unquoted `node|bash <installDir>/hooks/<file>` call, with the runner; null for any other command. */
function unquotedInstallPath(command: string, installDir: string): { runner: string; script: string; file: string } | null {
  const m = command.match(/^(node|bash)[ \t]+(.+)$/);
  if (!m) return null;
  const script = forwardSlashes(m[2]);
  for (const dir of installDirs(installDir)) {
    const root = forwardSlashes(dir).replace(/\/$/, '');
    for (const hooks of [`${root}/hooks/`, `${root}/get-shit-done/hooks/`]) { // gsd-allow-legacy-name: the path an old codex install wrote
      const file = script.slice(hooks.length);
      if (script.startsWith(hooks) && /^[\w.-]+\.(?:js|sh)$/.test(file)) return { runner: m[1], script, file };
    }
  }
  return null;
}

interface ReadCall {
  /** The path the hook calls. */
  script: string;
  /** The same path with the install folder's text swapped out, so that only what lies below it is judged. */
  inert: string;
  /** Whether the path is the whole command. */
  onlyWord: boolean;
}

/** gsdHookCallPath's reading. */
function readCall(hook: HookCall, opts: HookCallOptions): ReadCall | null {
  if (!hook || typeof hook.command !== 'string') return null;
  const command = hook.command.trim();
  const { installDir } = opts;
  if (Array.isArray(hook.args) && hook.args.length > 0) {
    const [script] = hook.args as unknown[];
    if (hook.args.length !== 1 || typeof script !== 'string') return null;
    const file = installHookFile(script, installDir);
    const inert = file === null ? script : `/hooks/${file}`;
    return wordRuns(command, inert) ? { script, inert, onlyWord: false } : null;
  }
  const trimmed = command.replace(/^&[ \t]+/, '');
  if (installDir) {
    const old = unquotedInstallPath(trimmed, installDir);
    if (old !== null) {
      const inert = `/hooks/${old.file}`;
      return runnerRuns(old.runner, inert) ? { script: old.script, inert, onlyWord: false } : null;
    }
  }
  const { masked, restore } = installDir ? maskInstallDir(command, installDir) : { masked: command, restore: (text: string) => text };
  const call = (inert: string | null | undefined, runner: string | null, onlyWord = false): ReadCall | null => {
    if (inert === null || inert === undefined || (runner !== null && !runnerRuns(runner, inert))) return null;
    return { script: restore(inert), inert, onlyWord };
  };

  const powerShell = powerShellCallPath(masked);
  if (powerShell !== undefined) return call(powerShell, 'node');
  const rest = masked.replace(/^&[ \t]+/, '');
  const chained = afterNodeChain(rest)?.match(CHAIN_CALL_REST);
  if (chained) return call(readShellWord(chained[1]), 'node');
  const resolved = rest.match(RESOLVER_CALL_SHAPE);
  if (resolved) return substitutes(resolved[1]) ? null : call(readShellWord(resolved[2]), 'node');
  const encoded = rest.match(ENCODED_PROJECT_CALL_SHAPE);
  if (encoded) return call(`$CLAUDE_PROJECT_DIR${encoded[2]}`, readShellWord(encoded[1]) ?? '');
  const m = rest.match(PLAIN_CALL_SHAPE);
  if (!m) return null;
  if (m[1] !== undefined) return call(readShellWord(m[2]), readShellWord(m[1]) ?? '');
  const onlyWord = call(readShellWord(m[2]), null, ONLY_WORD_SHAPE.test(masked));
  // `& <path>` with no runner runs a script file only for a `.cmd`.
  return rest !== masked && !onlyWord?.inert.endsWith('.cmd') ? null : onlyWord;
}

/**
 * The path a hook calls, quotes gone, when calling it is all the hook does: an optional runner that runs that kind of
 * file and one path, or the runner with that path as its only argument. null for every other command.
 */
export function gsdHookCallPath(hook: HookCall, opts: HookCallOptions = {}): string | null {
  return readCall(hook, opts)?.script ?? null;
}

/**
 * #7329: the GSD hook file a hook calls; null for every other command, among them one that only names the file
 * (`sha256sum hooks/gsd-write-guard.js >> log`). A `.cmd` shim is called only as the whole command (#3426).
 */
export function gsdHookCallFile(hook: HookCall, opts: HookCallOptions = {}): string | null {
  const call = readCall(hook, opts);
  const file = call === null ? null : gsdHookFileName(call.inert);
  return file !== null && file.endsWith('.cmd') && !call?.onlyWord ? null : file;
}

/**
 * The name of the file in this install's hooks folder that `scriptPath` is, as GSD or a user spells it: absolute,
 * `$HOME/…`, `~/…`, or under `$CLAUDE_PROJECT_DIR` for a project install; `relative` also reads a path from the project
 * folder. null for a path anywhere else.
 */
export function installHookFile(scriptPath: string, installDir: string | null | undefined,
  { relative = false }: { relative?: boolean } = {}): string | null {
  if (!installDir) return null;
  const home = os.homedir();
  const root = path.resolve(installDir);
  // A config folder directly under the home folder is the global install: no project is its parent.
  const project = path.dirname(root) === path.resolve(home) ? null : path.dirname(root);
  let script = scriptPath.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=[\\/])/, () => home);
  if (project !== null) {
    script = script.replace(/^(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\})(?=[\\/])/, () => project);
    if (relative && !/^(?:[\\/$~]|[A-Za-z]:)/.test(script)) script = `${project}/${script}`;
  }
  const normalize = (text: string): string => {
    const slashed = path.posix.normalize(forwardSlashes(text));
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const full = normalize(script);
  const inHooks = installDirs(installDir).some((dir) => {
    const hooks = `${normalize(dir).replace(/\/$/, '')}/hooks/`;
    return full.startsWith(hooks) && !full.slice(hooks.length).includes('/');
  });
  return inHooks ? forwardSlashes(script).split('/').pop() as string : null;
}
