/**
 * GSD Hook Call Module (#7329, #7539, #7540)
 *
 * Answers one question for every surface: is this hook command nothing but a call of a GSD hook script, in a shape
 * GSD has written? A command that only names the script (`sha256sum hooks/gsd-write-guard.js`) is the user's.
 *
 * A leaf: it imports no other module, so the command projection and the hooks surface can both use it. The text
 * constants the command builders write around a path live here too, so that writer and reader cannot drift.
 */

/** The keys of a settings hook that say what it runs. */
export interface HookCall {
  command?: unknown;
  args?: unknown;
}

export interface HookCallOptions {
  /**
   * The install's config folder. Older installers wrote `node|bash <path>` without quotes, which reads back as
   * several words when that folder has a space in its name; only the exact path under this folder is read so.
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
 * #7329: a shell word without its quotes; null when the shell would expand more in it than the variable its path starts
 * from (`$NAME/`, `${NAME}/`). Single-quoted text and `\$` are taken as written.
 */
function readShellWord(word: string): string | null {
  let value = '';
  let expanding = '';
  for (const [piece, double, single] of word.matchAll(/"([^"]*)"|'([^']*)'|\\\$|[^]/g)) {
    const text = double ?? single ?? piece.slice(-1);
    value += text.replace(/\\\$/g, '$');
    expanding += single === undefined && piece !== '\\$' ? text.replace(/\\\$/g, '_') : '_';
  }
  return /[$`]/.test(expanding.replace(/^\$(?:\{\w+\}|\w+)(?=[\\/])/, '')) ? null : value;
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

function isHookRunner(word: string): boolean {
  const runner = readShellWord(word);
  return runner !== null && HOOK_RUNNER_BASENAME.test(runner.replace(/\\/g, '/').split('/').pop() || '');
}

/** The path of an unquoted `node|bash <installDir>/hooks/<file>` call; null for any other command. */
function unquotedInstallPath(command: string, installDir: string): string | null {
  const m = command.match(/^(?:node|bash)[ \t]+(.+)$/);
  if (!m) return null;
  const script = forwardSlashes(m[1]);
  const root = forwardSlashes(installDir).replace(/\/$/, '');
  return [`${root}/hooks/`, `${root}/get-shit-done/hooks/`] // gsd-allow-legacy-name: the path an old codex install wrote
    .some((dir) => script.startsWith(dir) && /^[\w.-]+\.(?:js|sh)$/.test(script.slice(dir.length))) ? script : null;
}

/**
 * The path a hook calls, quotes gone, when calling it is all the hook does: an optional runner and one path, or the
 * runner with that path as its only argument. null for every other command.
 */
export function gsdHookCallPath(hook: HookCall, opts: HookCallOptions = {}): string | null {
  if (!hook || typeof hook.command !== 'string') return null;
  const command = hook.command.trim();
  if (Array.isArray(hook.args) && hook.args.length > 0) {
    const [script] = hook.args as unknown[];
    return hook.args.length === 1 && typeof script === 'string' && isHookRunner(command) ? script : null;
  }
  const powerShell = powerShellCallPath(command);
  if (powerShell !== undefined) return powerShell;
  const trimmed = command.replace(/^&[ \t]+/, '');
  const chained = afterNodeChain(trimmed)?.match(CHAIN_CALL_REST);
  if (chained) return readShellWord(chained[1]);
  const resolved = trimmed.match(RESOLVER_CALL_SHAPE);
  if (resolved) return substitutes(resolved[1]) ? null : readShellWord(resolved[2]);
  const encoded = trimmed.match(ENCODED_PROJECT_CALL_SHAPE);
  if (encoded) return isHookRunner(encoded[1]) ? `$CLAUDE_PROJECT_DIR${encoded[2]}` : null;
  const m = trimmed.match(PLAIN_CALL_SHAPE);
  if (!m) return opts.installDir ? unquotedInstallPath(trimmed, opts.installDir) : null;
  if (m[1] !== undefined && !isHookRunner(m[1])) return null;
  return readShellWord(m[2]);
}

/**
 * #7329: the GSD hook file a hook calls; null for every other command, among them one that only names the file
 * (`sha256sum hooks/gsd-write-guard.js >> log`). A `.cmd` shim is called only as the whole command (#3426).
 */
export function gsdHookCallFile(hook: HookCall, opts: HookCallOptions = {}): string | null {
  const scriptPath = gsdHookCallPath(hook, opts);
  const file = scriptPath === null ? null : gsdHookFileName(scriptPath);
  if (file === null || !file.endsWith('.cmd')) return file;
  const onlyWord = !(Array.isArray(hook.args) && hook.args.length > 0) && ONLY_WORD_SHAPE.test(String(hook.command).trim());
  return onlyWord ? file : null;
}
