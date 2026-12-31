/**
 * GSD plugin for OpenCode.ai  (CommonJS)
 *
 * Architecture: SUBPROCESS REUSE. Instead of re-implementing hook logic inside
 * the plugin, this file is a thin adapter that spawns the existing Claude Code
 * hook scripts under hooks/ as child processes. The hooks speak a stable
 * protocol (JSON on stdin, JSON + exit code on stdout); this adapter:
 *   1. Translates OpenCode plugin events into Claude Code hook payloads
 *   2. Spawns `node <HOOKS_DIR>/<hook>.js` with the payload on stdin
 *   3. Translates hook output back into OpenCode semantics
 *      - block  → throw Error (OpenCode returns the error to the model)
 *      - advisory → output.metadata + console.error (best-effort surfacing)
 *
 * Namespace conversion (/gsd:xxx → /gsd-xxx) reuses scripts/fix-slash-commands.cjs
 * via require(), keeping the single source of truth.
 *
 * ── Two distribution shapes, one adapter (issue #1914) ─────────────────────
 * This single file serves both distribution paths, distinguished at load time
 * by REPO_ROOT (path.resolve(__dirname, "../..")):
 *
 *   • Option 1 — file copy (the supported GSD path). `bin/install.js` copies
 *     this file to <opencodeConfigDir>/plugins/gsd-core.js, so REPO_ROOT is the
 *     OpenCode config dir. GSD's own install already stages `hooks/*.js` and
 *     `gsd-core/` there (ADR-857 skips hook *registration* for OpenCode, not the
 *     file copy), so the hook bridge and content rewriting resolve natively.
 *     Commands/agents/skills are ALREADY registered by GSD's native file copy in
 *     this mode, so the plugin's own config-hook registration is redundant and is
 *     SKIPPED (see IS_PACKAGE_TREE) to avoid double-registration.
 *
 *   • Option 2 — package / git-spec. When loaded from the package tree (npm
 *     `main`, or an OpenCode git-spec install), REPO_ROOT is the package root and
 *     the source layout (commands/gsd/, agents/, skills/) is present. Here the
 *     plugin IS the sole registrar, so it registers commands/agents/skills too.
 *
 * IS_PACKAGE_TREE keys off the presence of the SOURCE command layout
 * (commands/gsd/), which only exists in the package tree — never in an installed
 * config dir (that uses the flattened command/ layout). The hook bridge and
 * Read-time content rewriting run in BOTH modes; only the config-hook
 * registration of commands/agents/skills is gated.
 *
 * Runtime-specific hooks are deliberately excluded:
 *   - gsd-statusline.js / gsd-update-banner.js (Claude Code statusline)
 *   - gsd-cursor-*.js (Cursor-specific)
 *   - *.sh scripts (invoked directly by commands/agents, not hook events)
 */

"use strict";

const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

// Resolve REPO_ROOT to the directory that actually holds the GSD payload
// (hooks/ + gsd-core/). This must work across three physical layouts because a
// single adapter file serves both distribution shapes (see header):
//   • package/git-spec tree:  <root>/.opencode/plugins/gsd-core.js   → <root>
//   • global file-copy:       ~/.config/opencode/plugins/gsd-core.js → ~/.config/opencode
//   • local file-copy:        <proj>/.opencode/plugins/gsd-core.js   → <proj>/.opencode
// A fixed "../.." only works for the first; the copied layouts sit one level
// shallower. Walking up to the first ancestor containing BOTH payload markers
// resolves all three deterministically. Falls back to the package-tree
// assumption ("../..") if no ancestor matches (keeps graceful degradation).
function resolveRepoRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    if (
      fs.existsSync(path.join(dir, "hooks")) &&
      fs.existsSync(path.join(dir, "gsd-core"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root
    dir = parent;
  }
  // No ancestor carried both markers (broken/partial layout — the plugin can't
  // function regardless). Fall back to the package-tree assumption ("../.."),
  // matching the historical fixed-depth behavior and the .opencode/plugins/
  // source layout.
  return path.resolve(startDir, "../..");
}

// CJS: __dirname is a global, no need to derive from import.meta.url
const REPO_ROOT = resolveRepoRoot(__dirname);
const HOOKS_DIR = path.join(REPO_ROOT, "hooks");
const COMMANDS = path.join(REPO_ROOT, "commands", "gsd");
const AGENTS = path.join(REPO_ROOT, "agents");
const SKILLS = path.join(REPO_ROOT, "skills");
const GSD_CORE = path.join(REPO_ROOT, "gsd-core");
const GSD_BIN = path.join(GSD_CORE, "bin");

// True only when loaded from the package/source tree (Option 2), detected by the
// presence of the SOURCE command layout (commands/gsd/). In an installed OpenCode
// config dir (Option 1) this directory is absent — the flattened command/ layout
// is used instead — so the plugin skips its own command/agent/skill registration
// and lets GSD's native file copy own that surface (avoids double-registration).
const IS_PACKAGE_TREE = fs.existsSync(COMMANDS);

// ---------------------------------------------------------------------------
// Namespace conversion — reuse the single source of truth
// ---------------------------------------------------------------------------

let _cmdNames = null;
let _transformFn = null;
let warnedNoConverter = false;

/**
 * Lazily load scripts/fix-slash-commands.cjs and cache the transform function
 * + the shipped command name list (#6054: it also names the commands written at
 * run time, which have no command file). Returns null if either is unavailable
 * (the plugin still works, just without namespace conversion).
 */
function getNamespaceConverter() {
  if (_transformFn) return _transformFn;
  let file = "fix-slash-commands.cjs";
  try {
    const mod = require(path.join(REPO_ROOT, "scripts", file));
    file = "command-names.generated.cjs";
    const names = require(path.join(GSD_CORE, "bin", "lib", file)).COMMAND_NAMES;
    if (!Array.isArray(names)) throw new TypeError("no COMMAND_NAMES");
    _cmdNames = names;
    _transformFn = mod.transformContentToHyphen;
    return _transformFn;
  } catch (e) {
    if (!warnedNoConverter) {
      warnedNoConverter = true;
      console.error(`[gsd-core] command names not converted: ${e.code || e.name} (${file})`);
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session state — tracked across plugin hook invocations
// ---------------------------------------------------------------------------

let currentSessionId = null;
let currentCwd = process.cwd();

// ---------------------------------------------------------------------------
// Tool name / argument mapping  (OpenCode ↔ Claude Code)
// ---------------------------------------------------------------------------

const TOOL_NAME_MAP = {
  read: "Read",
  grep: "Grep",
  write: "Write",
  edit: "Edit",
  apply_patch: "MultiEdit",
  multi_edit: "MultiEdit",
  bash: "Bash",
  webfetch: "WebFetch",
  web_search: "WebSearch",
  websearch: "WebSearch",
  task: "Task",
  subagent: "Task",
  // >>> gsd:opencode-v2
  // OpenCode 2.x tool ids (ADR-5331 E4): `shell` replaces `bash`, `patch` replaces `apply_patch`.
  shell: "Bash",
  patch: "MultiEdit",
  // <<< gsd:opencode-v2
};

function mapToolName(tool) {
  if (!tool) return "";
  return TOOL_NAME_MAP[String(tool).toLowerCase()] || tool;
}

// Build a Claude-style `tool_input` object from OpenCode's `output.args`.
function mapToolInput(args) {
  const input = {};
  if (!args || typeof args !== "object") return input;

  // File-path keys (OpenCode uses filePath/path; Claude uses file_path)
  const filePath = args.filePath || args.path || args.file_path;
  if (filePath) input.file_path = filePath;

  // Content for Write
  if (args.content !== undefined) input.content = args.content;

  // Edit patch fields
  if (args.new_string !== undefined) input.new_string = args.new_string;
  if (args.newString !== undefined) input.new_string = args.newString;
  if (args.old_string !== undefined) input.old_string = args.old_string;
  if (args.oldString !== undefined) input.old_string = args.oldString;

  // Bash command
  if (args.command !== undefined) input.command = args.command;

  // Grep file filter (OpenCode uses include; Claude uses glob)
  const glob = args.glob ?? args.include;
  if (glob !== undefined) input.glob = glob;

  // Web
  if (args.url !== undefined) input.url = args.url;
  if (args.query !== undefined) input.query = args.query;

  return input;
}

// ---------------------------------------------------------------------------
// Hook subprocess runner
// ---------------------------------------------------------------------------

/**
 * Spawn a Claude Code hook script and pipe a JSON payload to its stdin.
 *
 * Hooks follow the convention:
 *   - stdout: JSON object (decision/advisory) or empty
 *   - exit 0: allow (with optional advisory JSON on stdout)
 *   - exit 2: block (Claude convention; reason in stdout JSON)
 *   - any error: exit 0 silently (hooks swallow their own errors)
 *
 * @param {string} hookFile  filename under hooks/, e.g. "gsd-prompt-guard.js"
 * @param {object} payload   stdin JSON (hook_event_name, tool_name, ...)
 * @param {object} [opts]
 * @param {number} [opts.timeout=8000] spawn timeout in ms
 * @param {string} [opts.cwd]         working directory for the child
 * @returns {{ stdout: string, exitCode: number, timedOut: boolean }}
 */
const warnedMissingHooks = new Set();

// A hook this adapter kills on timeout has no exit status, so runHook below
// reports it as exit 0 — an ALLOW. For a guard that blocks, a bound shorter
// than the guard's own worst case therefore silently disables the gate. The
// two guards that probe git (worktree path, workflow force-add) run up to
// BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES sequential probes of
// BLOCKING_GUARD_PROBE_TIMEOUT_MS each (hooks/lib/git-probe.js, #5180), so
// their bound is that product plus a margin for node start/kill/reap. Read
// from the staged hooks/lib so it can never drift from the guards' own budget;
// the fallback is used only when that lib is missing from a partial install,
// and is sized for the same worst case.
const GIT_PROBING_GUARDS = new Set([
  "gsd-worktree-path-guard.js",
  "gsd-workflow-guard.js",
]);
const GIT_PROBING_GUARD_MARGIN_MS = 5000;
const GIT_PROBING_GUARD_FALLBACK_TIMEOUT_MS = 20000;

function gitProbingGuardTimeoutMs() {
  try {
    const probe = require(path.join(HOOKS_DIR, "lib", "git-probe.js"));
    const worstCaseMs =
      probe.BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES *
      probe.BLOCKING_GUARD_PROBE_TIMEOUT_MS;
    if (Number.isFinite(worstCaseMs) && worstCaseMs > 0) {
      return worstCaseMs + GIT_PROBING_GUARD_MARGIN_MS;
    }
  } catch {
    // hooks/lib/git-probe.js unavailable — use the fallback below.
  }
  return GIT_PROBING_GUARD_FALLBACK_TIMEOUT_MS;
}

// Hooks are Node scripts. `process.execPath` is only a JS runtime when the host is Node or Bun
// itself; inside OpenCode's single-file binary (1.x and 2.x) spawning it with a .js path boots
// OpenCode instead and exits 0, silently disabling every guard (#4849). So: an explicit
// GSD_HOOK_RUNTIME wins, then a Node/Bun host's own executable, else `node` from PATH.
// Returns null when there is no program to start (see resolveHookProgram).
let warnedMissingRuntime = false;
function hookRuntime() {
  const fromEnv = process.env.GSD_HOOK_RUNTIME;
  if (typeof fromEnv === "string" && fromEnv.length > 0) return resolveHookProgram(fromEnv);
  const base = path.basename(process.execPath).toLowerCase().replace(/\.exe$/, "");
  return base === "node" || base === "bun" ? process.execPath : resolveHookProgram("node");
}

// What is started for a program name. Off Windows: the value as given. On Windows a hook starts only
// by a full program path, because a bare name is searched in the spawn cwd (the project) first: a
// drive-letter or UNC path as given, a name with no separator from a drive-letter PATH entry, and
// null for all else. Kept equal in the OpenCode and Kilo plugins, which are copied alone.
function resolveHookProgram(value, env = process.env, platform = process.platform, exists = isProgramFile) {
  if (platform !== "win32") return value;
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(value)) return value;
  if (/[\\/:]/.test(value)) return null;
  const file = `${value.replace(/\.exe$/i, "")}.exe`;
  // A quoted entry can hold a `;`, so it is read as one entry; its pair of quotation marks is removed.
  for (const entry of String(env.Path || env.PATH || "").match(/(?:"[^"]*"|[^;"]|")+/g) || []) {
    const dir = entry.replace(/^"([^"]*)"$/, "$1");
    if (!/^[A-Za-z]:[\\/]/.test(dir)) continue;
    const candidate = path.win32.join(dir, file);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function isProgramFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

const warnedHooksNotRun = new Set();
function reportHookNotRun(hookFile, cause) {
  if (warnedHooksNotRun.has(hookFile)) return;
  warnedHooksNotRun.add(hookFile);
  const remedy = hookFile.endsWith(".sh") ? "Install bash or set GSD_HOOK_SHELL to a full path." : "Install Node.js or set GSD_HOOK_RUNTIME to a full path.";
  console.error(`[gsd-core] cannot run hook ${hookFile} (${cause}) — that guard is NOT enforced. ${remedy}`);
}

// Largest hook stdout kept, as in pi/gsd.cjs. A guard echoes the offending path, which a model controls.
const HOOK_MAX_BUFFER = 8 * 1024 * 1024;

// The hook result of a spawn result, for each runner. Too much output refuses the call, because the
// verdict cannot be read. An answer is a status 2, a status 0 with no time limit, or a printed block,
// whatever `error` says. All else is no answer: the result keeps stdout, the status and `timedOut`,
// and the user gets one report for each hook file. `opts.callerShowsTimeout` says that the caller
// shows a time limit itself. `reportNotStarted` gets the cause when the program did not start.
function toHookResult(result, hookFile, opts, reportNotStarted) {
  const err = result.error;
  const code = err && err.code;
  if (code === "ENOBUFS") {
    const reason = `${hookFile} produced more output than GSD will read, so the call is refused.`;
    return { stdout: JSON.stringify({ decision: "block", reason }), exitCode: 2, timedOut: false };
  }
  const stdout = (result.stdout || "").trim();
  const hasStatus = typeof result.status === "number";
  const timedOut = code === "ETIMEDOUT" || result.signal === "SIGTERM";
  const answer = { stdout, exitCode: hasStatus ? result.status : 0, timedOut };
  if (result.status === 2 || (result.status === 0 && !timedOut) || printsBlock(stdout)) return answer;
  if (timedOut && opts.callerShowsTimeout) return answer;
  // No process id, no status and no time limit: the program did not start.
  if (err && !result.pid && !hasStatus && !timedOut) {
    reportNotStarted(code || err.message);
    return answer;
  }
  let cause = code || `signal ${result.signal}`;
  if (code === "ETIMEDOUT") cause = "the time limit";
  else if (hasStatus && !timedOut) cause = `exit status ${result.status}`;
  reportNotFinished(hookFile, cause);
  return answer;
}

function printsBlock(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return !!parsed && parsed.decision === "block";
  } catch {
    return false;
  }
}

function reportNotFinished(hookFile, cause) {
  if (warnedHooksNotRun.has(hookFile)) return;
  warnedHooksNotRun.add(hookFile);
  console.error(`[gsd-core] hook ${hookFile} did not finish (${cause}), so its check is not complete.`);
}

// The result of a call that threw: no answer. Only the error code or a fixed text is reported.
function notCalled(hookFile, err) {
  reportNotFinished(hookFile, err && typeof err.code === "string" ? err.code : "the call could not be made");
  return { stdout: "", exitCode: 0, timedOut: false };
}

function runHook(hookFile, payload, opts = {}) {
  const hookPath = path.join(HOOKS_DIR, hookFile);
  if (!fs.existsSync(hookPath)) {
    // A missing guard script means the guard is silently NOT enforced — the
    // exact failure mode of #2305 (plugin staged, hooks bundle not). Never
    // break the tool call (the adapter's design contract), but never be
    // silent about it either: warn loudly, once per hook file.
    if (!warnedMissingHooks.has(hookFile)) {
      warnedMissingHooks.add(hookFile);
      console.error(
        `[gsd-core] hook script missing: ${hookPath} — ${hookFile} is NOT ` +
          "enforced. The GSD install may be incomplete; reinstall (or run " +
          "/gsd-update) to restage the hooks/ bundle.",
      );
    }
    return { stdout: "", exitCode: 0, timedOut: false };
  }
  const timeout =
    opts.timeout ??
    (GIT_PROBING_GUARDS.has(hookFile) ? gitProbingGuardTimeoutMs() : 8000);
  const runtime = hookRuntime();
  if (!runtime) {
    reportHookNotRun(hookFile, "no full program path was found");
    return { stdout: "", exitCode: 0, timedOut: false };
  }
  let result;
  try {
    result = spawnSync(runtime, [hookPath], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout,
      maxBuffer: HOOK_MAX_BUFFER,
      cwd: opts.cwd || currentCwd,
      windowsHide: true,
    });
  } catch (err) {
    // Spawn failure — never break the tool call
    return notCalled(hookFile, err);
  }

  return toHookResult(result, hookFile, opts, (cause) => {
    // The runtime could not be started: the guard did not run. Fail open (adapter contract) but
    // never silently (#4849).
    if (warnedMissingRuntime) return;
    warnedMissingRuntime = true;
    console.error(
      `[gsd-core] cannot start hook runtime '${runtime}' (${cause}) — ` +
        "GSD hooks are NOT enforced. Install Node.js or set GSD_HOOK_RUNTIME to a node/bun executable.",
    );
  });
}

/**
 * In-process check for whether context-usage warnings are disabled in project
 * config. Mirrors the exact semantics of the same check inside
 * hooks/gsd-context-monitor.js (introduced by #1073): an explicit
 * `config.hooks.context_warnings === false` disables them; a missing or
 * unparseable .planning/config.json keeps them enabled (the default).
 *
 * #2697: hoisting this check in-process lets the adapter SKIP the context-monitor
 * spawn entirely when the user has opted out, instead of paying a full Node boot
 * inside the child only to read the boolean and exit. Missing/unparseable config
 * MUST behave identically to the hook (enabled) so the default path is unchanged.
 *
 * @param {string} cwd  project working directory (the plugin's currentCwd)
 * @returns {boolean} true when context warnings are explicitly disabled
 */
function contextWarningsDisabled(cwd) {
  try {
    const configPath = path.join(cwd, '.planning', 'config.json');
    const config = JSON.parse(readConfigBounded(configPath, { required: true }));
    return config.hooks?.context_warnings === false;
  } catch {
    // Missing or unparseable config → proceed with defaults (context warnings enabled).
    return false;
  }
}

/**
 * UTF-8 text of a project config.json, read as a bounded regular file (#5759): a FIFO or device
 * planted at the path would block a plain readFileSync, and this runs inside the editor process.
 * Throws for an absent, non-regular or oversized (> 1 MiB) file. Mirrors hooks/lib/config-read.js;
 * inlined because the plugin is copied on its own and cannot rely on hooks/lib being beside it.
 */
function readConfigBounded(file, options) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0));
  } catch (err) {
    if (err && err.code === "ENOENT" && !(options && options.required)) return null;
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error(file + " is not a regular file"), { code: st.isDirectory() ? "EISDIR" : "ENXIO" });
    if (st.size > 1024 * 1024) throw Object.assign(new Error(file + " exceeds 1048576 bytes"), { code: "EFBIG" });
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.toString("utf8", 0, off);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

// ---------------------------------------------------------------------------
// Hook output translation → OpenCode semantics
// ---------------------------------------------------------------------------

/**
 * Parse a hook's stdout and apply its effect to the OpenCode output object.
 *
 * - Block   → throw Error(parsed.reason) so OpenCode aborts the tool call
 * - Advisory→ append to output.metadata._gsdAdvisory[] and log to stderr
 * - Silent  → no-op
 *
 * @param {{ stdout: string, exitCode: number }} hookResult
 * @param {object} [output]  OpenCode mutable output object (optional)
 */
function handleHookResult(hookResult, output) {
  const { stdout, exitCode } = hookResult;
  if (!stdout && exitCode !== 2) return; // silent allow

  let parsed = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      // Non-JSON stdout (e.g. a stray log) — treat exit 2 as hard block, else allow
    }
  }

  // Block: explicit decision OR Claude exit-code-2 convention
  const isBlock = exitCode === 2 || (parsed && parsed.decision === "block");
  if (isBlock) {
    const reason =
      (parsed && parsed.reason) || "Blocked by GSD hook (no reason provided).";
    throw new Error(reason);
  }

  // Advisory: inject additionalContext into metadata
  const advisory =
    parsed &&
    parsed.hookSpecificOutput &&
    parsed.hookSpecificOutput.additionalContext;
  if (advisory) {
    if (output) {
      output.metadata = output.metadata || {};
      // Accumulate: a single tool call can run several advisory hooks in
      // sequence (prompt guard, read guard, worktree guard, workflow guard).
      // Storing a scalar would let a later advisory clobber an earlier one, so
      // collect them all.
      if (!Array.isArray(output.metadata._gsdAdvisory)) {
        output.metadata._gsdAdvisory = [];
      }
      output.metadata._gsdAdvisory.push(advisory);
    }
    // Not written to stderr: the OpenCode TUI draws a plugin's stderr over the prompt input (#5648).
    // >>> gsd:opencode-parity
    deliverAdvisory(advisory, output);
    // <<< gsd:opencode-parity
  }
}
// >>> gsd:opencode-parity (ADR-5331 Phase 3; OpenCode-only — the Kilo mirror omits this block)
// The four opt-in community hooks are bash scripts. Their gates (hooks.community, graphify.*) are
// re-checked here in-process so a project that has not opted in never pays a bash spawn per tool call.
function readProjectConfig(cwd) {
  try {
    return JSON.parse(readConfigBounded(path.join(cwd, ".planning", "config.json"), { required: true }));
  } catch {
    return null;
  }
}

function communityHooksEnabled(cwd) {
  const config = readProjectConfig(cwd);
  return !!config && config.hooks && config.hooks.community === true;
}

function graphifyAutoUpdateEnabled(cwd) {
  const config = readProjectConfig(cwd);
  return !!config && !process.env.CI && !!config.graphify &&
    config.graphify.enabled === true && config.graphify.auto_update === true;
}

/**
 * Run a GSD `.sh` hook under bash with the hook payload on stdin. Fails open: a missing script is the
 * same as the hook not being installed. A shell that is not found (a Windows host without Git Bash)
 * also allows the call, and is reported once for each hook file.
 */
function runShellHook(hookFile, payload, opts = {}) {
  const hookPath = path.join(HOOKS_DIR, hookFile);
  if (!fs.existsSync(hookPath)) return { stdout: "", exitCode: 0, timedOut: false };
  const shell = resolveHookProgram(process.env.GSD_HOOK_SHELL || "bash");
  if (!shell) {
    reportHookNotRun(hookFile, "no full program path was found");
    return { stdout: "", exitCode: 0, timedOut: false };
  }
  let result;
  try {
    result = spawnSync(shell, [hookPath], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: opts.timeout ?? 15000,
      maxBuffer: HOOK_MAX_BUFFER,
      cwd: opts.cwd || currentCwd,
      windowsHide: true,
    });
  } catch (err) {
    return notCalled(hookFile, err);
  }
  return toHookResult(result, hookFile, opts, (cause) => reportHookNotRun(hookFile, cause));
}

// The SessionStart orientation text, produced once per session and handed to the model with its next request.
let pendingSessionContext = null;

// Advisories (read-before-edit, injection findings, phase-boundary, context warnings) were logged to stderr
// only — OpenCode does not show a plugin's stderr or metadata to the model. They are appended to the tool's
// own output instead, which is the one channel the model reads on both generations. An advisory raised before
// the tool runs waits here for that tool's result.
const pendingAdvisories = [];
function deliverAdvisory(text, output) {
  if (output && typeof output.output === "string") {
    output.output += "\n\n[GSD advisory] " + text;
    return;
  }
  if (!pendingAdvisories.includes(text) && pendingAdvisories.length < 5) pendingAdvisories.push(text);
}
function flushPendingAdvisories(output) {
  if (!output || typeof output.output !== "string") return;
  while (pendingAdvisories.length > 0) output.output += "\n\n[GSD advisory] " + pendingAdvisories.shift();
}
// <<< gsd:opencode-parity

// ---------------------------------------------------------------------------
// Frontmatter helpers (for config registration)
// ---------------------------------------------------------------------------

// A self-contained copy of `locateFrontmatterFence` (src/frontmatter-fence.cts, the
// one frontmatter fence owner). Kept here, not required from the built
// gsd-core/bin/lib/frontmatter-fence.cjs, because this plugin must load in every
// layout it is copied to — including a package/git-spec tree, which may carry no
// built bin/lib. Found while implementing #5105: tests/frontmatter-fence.test.cjs
// ("kept frontmatter fence copies agree with the owner") pins this copy to the owner
// over a fixture corpus and a property test, and
// scripts/lint-frontmatter-fence-drift.cjs allowlists exactly this function.
function locateFrontmatterFence(text) {
  if (typeof text !== "string") {
    throw new TypeError(`locateFrontmatterFence: expected a string, got ${typeof text}`);
  }
  const closingFenceLine = /^---[ \t]*$/;
  const lenientClosingFenceLine = /^-{4,}[ \t]*$/;
  const bom = text.charCodeAt(0) === 0xfeff ? text.slice(0, 1) : "";
  const start = bom.length;
  let eol;
  if (text.startsWith("---\r\n", start)) eol = "\r\n";
  else if (text.startsWith("---\n", start)) eol = "\n";
  else return null;
  const openEnd = start + 3 + eol.length;
  const closedAt = (lineStart, lineEnd) => {
    let bodyEnd = openEnd;
    if (lineStart > openEnd) {
      bodyEnd = lineStart - 1;
      if (bodyEnd > openEnd && text[bodyEnd - 1] === "\r") bodyEnd -= 1;
    }
    return { bom, eol, openEnd, closed: true, closingStart: lineStart, closingFenceEnd: lineEnd, bodyEnd };
  };
  let lenient = null;
  let lineStart = openEnd;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline > lineStart && text[newline - 1] === "\r" ? newline - 1 : newline;
    const line = text.slice(lineStart, lineEnd);
    if (closingFenceLine.test(line)) return closedAt(lineStart, lineEnd);
    if (lenient === null && lenientClosingFenceLine.test(line)) lenient = [lineStart, lineEnd];
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (lenient !== null) return closedAt(lenient[0], lenient[1]);
  return { bom, eol, openEnd, closed: false, closingStart: -1, closingFenceEnd: -1, bodyEnd: text.length };
}

function parseFrontmatter(content) {
  const fence = locateFrontmatterFence(content);
  if (!fence || !fence.closed) return { frontmatter: {}, body: content };
  const fm = {};
  for (const line of content.slice(fence.openEnd, fence.bodyEnd).split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) {
      let v = line.slice(i + 1).trim();
      if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      fm[line.slice(0, i).trim()] = v;
    }
  }
  // The body is everything past the closing fence line and its line ending.
  return { frontmatter: fm, body: content.slice(fence.closingFenceEnd).replace(/^\r?\n/, "") };
}

// Rewrite @~/.claude/ includes to point at the repo root.
// Also applies /gsd:xxx → /gsd-xxx namespace conversion via the shared
// transform from scripts/fix-slash-commands.cjs (single source of truth).
function rewriteRefs(content) {
  let out = content.replace(/@~\/\.claude\//g, `@${REPO_ROOT}/`);
  const transform = getNamespaceConverter();
  if (transform && _cmdNames && _cmdNames.length) {
    out = transform(out, _cmdNames);
  }
  return out;
}

function loadDir(dir, keyFn, valFn) {
  const result = {};
  if (!fs.existsSync(dir)) return result;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    const { frontmatter, body } = parseFrontmatter(raw);
    result[keyFn(f)] = valFn(body, frontmatter, f);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Runtime content transform — for Read tool results on GSD-managed files
// ---------------------------------------------------------------------------

// Directories whose .md files may contain ~/.claude/ paths and gsd: namespace
// refs. When the model reads these via the Read tool, we transparently rewrite
// both so OpenCode sees correct paths and hyphen-form command names.
const GSD_MANAGED_DIRS = [
  path.join(GSD_CORE, "workflows"),
  path.join(GSD_CORE, "references"),
  path.join(GSD_CORE, "templates"),
  path.join(GSD_CORE, "contexts"),
  COMMANDS,
  AGENTS,
  SKILLS,
];

function isGsdManagedFile(filePath) {
  if (!filePath) return false;
  const resolved = path.resolve(filePath);
  return GSD_MANAGED_DIRS.some(
    (dir) => resolved === dir || resolved.startsWith(dir + path.sep),
  );
}

// Rewrite content for OpenCode consumption:
//   1. @-include paths:  @~/.claude/  →  @<REPO_ROOT>/
//   2. plain-text paths: ~/.claude/gsd-core/  →  <GSD_CORE>/
//   3. namespace:        gsd:xxx  →  gsd-xxx  (via fix-slash-commands.cjs)
function rewriteContent(content) {
  let out = content;
  out = out.replace(/@~\/\.claude\//g, `@${REPO_ROOT}/`);
  out = out.replace(/~\/\.claude\/gsd-core\//g, `${GSD_CORE}/`);
  const transform = getNamespaceConverter();
  if (transform && _cmdNames && _cmdNames.length) {
    out = transform(out, _cmdNames);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Skills cache — copy SKILL.md files with rewritten @-include paths
// ---------------------------------------------------------------------------
//
// OpenCode's skill loader reads SKILL.md files directly from disk and resolves
// @-includes internally — this bypasses our tool.execute hooks. To make
// @~/.claude/gsd-core/... includes resolve, we copy all SKILL.md files to a
// cache directory with paths rewritten to the actual GSD_CORE location.
//
// Only used in package-tree mode (Option 2). In an installed OpenCode config
// dir (Option 1) skills are already staged + registered by GSD's native file
// copy, so we never register skills from the plugin (see IS_PACKAGE_TREE).

const SKILLS_CACHE = path.join(
  os.homedir(),
  ".cache",
  "opencode",
  "gsd-skills",
);

function prepareSkillsCache() {
  if (!fs.existsSync(SKILLS)) return null;
  fs.mkdirSync(SKILLS_CACHE, { recursive: true });
  for (const dir of fs.readdirSync(SKILLS)) {
    const srcFile = path.join(SKILLS, dir, "SKILL.md");
    if (!fs.existsSync(srcFile)) continue;
    const raw = fs.readFileSync(srcFile, "utf8");
    // Rewrite @-include paths only; namespace conversion is handled at
    // Read-time via tool.execute.after for workflow/reference files.
    const rewritten = raw
      .replace(/@~\/\.claude\/gsd-core\//g, `@${GSD_CORE}/`)
      .replace(/~\/\.claude\/gsd-core\//g, `${GSD_CORE}/`);
    const destDir = path.join(SKILLS_CACHE, dir);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, "SKILL.md"), rewritten);
  }
  return SKILLS_CACHE;
}

function findPathKey(env) {
  if (!env || typeof env !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(env, "PATH") && env.PATH !== undefined) {
    return "PATH";
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path" && env[key] !== undefined) return key;
  }
  return null;
}

function applyShellEnv(env, fallbackEnv = process.env, binDir = GSD_BIN) {
  if (!env || typeof env !== "object") return;
  env.GSD_DIR = GSD_CORE;
  if (!binDir || binDir.includes(path.delimiter)) return;
  const ownKey = findPathKey(env);
  const fbKey = ownKey ? null : findPathKey(fallbackEnv);
  const key = ownKey || fbKey || "PATH";
  const raw = ownKey ? env[ownKey] : fbKey ? fallbackEnv[fbKey] : "";
  const parts = String(raw || "").split(path.delimiter).filter(Boolean);
  const filtered =
    process.platform === "win32"
      ? parts.filter((p) => p.toLowerCase() !== binDir.toLowerCase())
      : parts.filter((p) => p !== binDir);
  env[key] = [binDir, ...filtered].join(path.delimiter);
}

// ===========================================================================
// Plugin entry
// ===========================================================================

const GsdCorePlugin = async ({ directory } = {}) => {
  if (directory) currentCwd = directory;

  return {
    // ── Config: register commands / agents / skills paths ──────────────
    // Only in package-tree mode (Option 2). In an installed config dir
    // (Option 1) GSD's native file copy already registered these, so the
    // plugin stays out of registration to avoid double-registering.
    config: async (config) => {
      if (!IS_PACKAGE_TREE) return;

      // Commands (commands/gsd/*.md → gsd-<name>)
      config.command = config.command || {};
      const cmds = loadDir(
        COMMANDS,
        (f) => "gsd-" + f.slice(0, -3),
        (body, fm, name) => ({
          template: rewriteRefs(body.trim()),
          description: fm.description || `GSD ${name.slice(0, -3)} command`,
        }),
      );
      for (const [k, v] of Object.entries(cmds)) {
        if (!config.command[k]) config.command[k] = v;
      }

      // Agents (agents/*.md)
      config.agent = config.agent || {};
      const agents = loadDir(
        AGENTS,
        (f) => f.slice(0, -3),
        (body, fm, name) => ({
          prompt: rewriteRefs(body.trim()),
          description: fm.description || `GSD ${name.slice(0, -3)} agent`,
          mode: fm.mode || "subagent",
        }),
      );
      for (const [k, v] of Object.entries(agents)) {
        if (!config.agent[k]) config.agent[k] = v;
      }

      // Skills — copy SKILL.md files to cache with rewritten @-include paths,
      // then register the cache directory. OpenCode's skill loader reads
      // SKILL.md from disk and resolves @-includes internally (bypassing our
      // tool.execute hooks), so we must pre-process the files.
      const skillsCache = prepareSkillsCache();
      config.skills = config.skills || {};
      config.skills.paths = config.skills.paths || [];
      const skillsPath = skillsCache || SKILLS;
      if (!config.skills.paths.includes(skillsPath)) {
        config.skills.paths.push(skillsPath);
      }
    },

    // ── shell.env ───────────────────────────────────────────────────────
    "shell.env": async (input, output) => {
      output.env = output.env || {};
      const fallbackEnv =
        input && input.env && typeof input.env === "object" && findPathKey(input.env)
          ? input.env
          : process.env;
      applyShellEnv(output.env, fallbackEnv);
    },

    // ── tool.execute.before — PreToolUse hooks ─────────────────────────
    "tool.execute.before": async (input, output) => {
      const claudeTool = mapToolName(input.tool);
      const toolInput = mapToolInput(output.args || {});
      const cwd = currentCwd;

      // 0. Read path rewrite — redirect ~/.claude/gsd-core/ to actual GSD_CORE
      //    so the model can read workflow/reference/template files that SKILL.md
      //    and command templates reference via the canonical Claude path.
      if (claudeTool === "Read" && toolInput.file_path) {
        const original = toolInput.file_path;
        const rewritten = original
          .replace(/^~\/\.claude\/gsd-core\//, GSD_CORE + "/")
          .replace(/^.*\/\.claude\/gsd-core\//, GSD_CORE + "/");
        if (rewritten !== original) {
          const args = output.args || {};
          if (args.filePath) args.filePath = rewritten;
          else if (args.path) args.path = rewritten;
          else if (args.file_path) args.file_path = rewritten;
          else args.filePath = rewritten;
        }
      }

      const basePayload = {
        hook_event_name: "PreToolUse",
        cwd,
      };
      // NOTE: session_id intentionally omitted for PreToolUse hooks.
      // gsd-read-guard.js treats a non-empty session_id as a Claude Code
      // session and skips its advisory. On OpenCode we WANT the advisory.
      const prePayload = (overrides = {}) => ({
        ...basePayload,
        tool_name: claudeTool,
        tool_input: toolInput,
        ...overrides,
      });

      const isWriteLike = ["Write", "Edit", "MultiEdit"].includes(claudeTool);

      // 1. gsd-prompt-guard.js — injection scan on .planning/ writes
      if (claudeTool === "Write" || claudeTool === "Edit") {
        const r = runHook("gsd-prompt-guard.js", prePayload());
        handleHookResult(r, output);
      }

      // 2. gsd-read-guard.js — read-before-edit advisory
      if (claudeTool === "Write" || claudeTool === "Edit") {
        const r = runHook("gsd-read-guard.js", prePayload());
        handleHookResult(r, output);
      }

      // 3. gsd-worktree-path-guard.js — hard-block edits outside worktree
      if (isWriteLike) {
        const r = runHook("gsd-worktree-path-guard.js", prePayload());
        handleHookResult(r, output);
      }

      // 4. gsd-write-guard.js — hard-block catastrophic shrink of curated
      //    .planning/ artifacts (ROADMAP.md, milestones/*-ROADMAP.md, STATE.md)
      if (claudeTool === "Write") {
        const r = runHook("gsd-write-guard.js", prePayload());
        handleHookResult(r, output);
      }

      // 5. gsd-workflow-guard.js — workflow advisory + git-force-add block
      //    (covers Write/Edit/MultiEdit AND Bash force-add detection)
      if (isWriteLike || claudeTool === "Bash") {
        const r = runHook("gsd-workflow-guard.js", prePayload());
        handleHookResult(r, output);
      }

      // 6. gsd-secret-read-guard.js — hard-block reads of .env / .env.<suffix> /
      //    .secrets via Read (file_path), Grep (path or glob) and Bash (command)
      if (["Read", "Grep", "Bash"].includes(claudeTool)) {
        const r = runHook("gsd-secret-read-guard.js", prePayload(), { callerShowsTimeout: true });
        handleHookResult(r, output);
        // A guard stopped at its time limit did not finish the check. As on Pi, this one refuses.
        if (r.timedOut) throw new Error("gsd-secret-read-guard.js timed out, so the call is refused.");
      }
      // >>> gsd:opencode-parity
      // 7. gsd-validate-commit.sh — Conventional Commits gate (opt-in: hooks.community)
      if (claudeTool === "Bash" && communityHooksEnabled(cwd)) {
        const r = runShellHook("gsd-validate-commit.sh", prePayload());
        handleHookResult(r, output);
      }
      // <<< gsd:opencode-parity
    },

    // ── tool.execute.after — PostToolUse hooks ─────────────────────────
    "tool.execute.after": async (input, output) => {
      const claudeTool = mapToolName(input.tool);
      // NOTE: In the `after` hook, `args` lives on `input` (not `output`).
      // The `output` object only has { title, output, metadata }.
      const toolInput = mapToolInput(input.args || {});
      const cwd = currentCwd;

      // GSD content transform — rewrite paths + namespace in Read results
      // BEFORE injection scanning so the scanner sees the final content.
      if (
        claudeTool === "Read" &&
        output.output &&
        isGsdManagedFile(toolInput.file_path)
      ) {
        const content =
          typeof output.output === "string"
            ? output.output
            : String(output.output);
        output.output = rewriteContent(content);
      }
      // >>> gsd:opencode-parity
      flushPendingAdvisories(output);
      // gsd-phase-boundary.sh — reminder when .planning/ files change outside the workflow (opt-in)
      // gsd-graphify-update.sh — rebuild the knowledge graph after a HEAD-advancing git op (opt-in)
      {
        const postPayload = {
          hook_event_name: "PostToolUse",
          tool_name: claudeTool,
          tool_input: toolInput,
          cwd,
        };
        if ((claudeTool === "Write" || claudeTool === "Edit") && communityHooksEnabled(cwd)) {
          handleHookResult(runShellHook("gsd-phase-boundary.sh", postPayload), output);
        }
        if (claudeTool === "Bash" && graphifyAutoUpdateEnabled(cwd)) {
          handleHookResult(runShellHook("gsd-graphify-update.sh", postPayload, { timeout: 8000 }), output);
        }
      }
      // <<< gsd:opencode-parity

      // gsd-read-injection-scanner.js — scan Read/WebFetch/WebSearch results
      if (
        claudeTool === "Read" ||
        claudeTool === "WebFetch" ||
        claudeTool === "WebSearch"
      ) {
        const payload = {
          hook_event_name: "PostToolUse",
          tool_name: claudeTool,
          tool_input: toolInput,
          tool_response: output.output,
          cwd,
        };
        const r = runHook("gsd-read-injection-scanner.js", payload);
        handleHookResult(r, output);
        return;
      }

      // gsd-context-monitor.js — context usage warnings (Bash/Edit/Write/Task/...)
      // Only meaningful when a session_id is tracked (writes metrics sentinel).
      // #2697: skip the subprocess spawn entirely when context warnings are
      // explicitly disabled in project config — the hook would exit early anyway,
      // so hoisting the check in-process avoids paying a Node boot per tool call.
      // Missing/unparseable config = enabled (default), so the spawn still runs.
      if (currentSessionId && !contextWarningsDisabled(cwd)) {
        const payload = {
          hook_event_name: "PostToolUse",
          tool_name: claudeTool,
          tool_input: toolInput,
          session_id: currentSessionId,
          cwd,
        };
        const r = runHook("gsd-context-monitor.js", payload);
        handleHookResult(r, output);
      }
    },
    // >>> gsd:opencode-parity
    // ── experimental.chat.system.transform — SessionStart orientation (gsd-session-state.sh) ──
    "experimental.chat.system.transform": async (_input, output) => {
      if (!pendingSessionContext) return;
      const text = pendingSessionContext;
      pendingSessionContext = null;
      output.system = output.system || [];
      output.system.push(text);
    },
    // <<< gsd:opencode-parity

    // ── experimental.session.compacting — PreCompact ───────────────────
    "experimental.session.compacting": async (_input, output) => {
      if (!currentSessionId) return;
      const payload = {
        hook_event_name: "PreCompact",
        session_id: currentSessionId,
        cwd: currentCwd,
      };
      const r = runHook("gsd-context-monitor.js", payload);
      handleHookResult(r, output);

      // Also inject a GSD compaction breadcrumb (mirrors the original plugin)
      output.context = output.context || [];
      output.context.push(
        `[GSD] Active session: ${currentSessionId}. Preserve any in-flight phase/plan state.`,
      );
    },

    // ── General event subscriptions ─────────────────────────────────────
    event: async ({ event }) => {
      // session.created → SessionStart hooks
      if (event.type === "session.created") {
        // Track session for context-monitor payloads.
        // SDK type EventSessionCreated: { properties: { info: Session } }
        // Session has `id` and `directory` (not `cwd`).
        const info = event.properties?.info;
        currentSessionId =
          info?.id || event.sessionID || event.session_id || null;
        if (info?.directory) currentCwd = info.directory;

        // gsd-ensure-canonical-path.js — no stdin dependency; silent
        runHook("gsd-ensure-canonical-path.js", {
          hook_event_name: "SessionStart",
          session_id: currentSessionId,
          cwd: currentCwd,
        });
        // gsd-check-update.js — spawns its own background worker; no stdin
        runHook("gsd-check-update.js", {
          hook_event_name: "SessionStart",
          session_id: currentSessionId,
          cwd: currentCwd,
        });
        // >>> gsd:opencode-parity
        // gsd-session-state.sh — project state orientation for the session (opt-in: hooks.community)
        if (communityHooksEnabled(currentCwd)) {
          const r = runShellHook("gsd-session-state.sh", {
            hook_event_name: "SessionStart",
            session_id: currentSessionId,
            cwd: currentCwd,
          });
          try {
            const parsed = JSON.parse(r.stdout);
            const text = parsed && parsed.hookSpecificOutput && parsed.hookSpecificOutput.additionalContext;
            pendingSessionContext = typeof text === "string" && text ? text : null;
          } catch {
            pendingSessionContext = null;
          }
        }
        // <<< gsd:opencode-parity
        return;
      }

      // file.edited → FileChanged hook (config.json reload)
      if (event.type === "file.edited") {
        // SDK type EventFileEdited: { properties: { file: string } }
        const filePath = event.properties?.file || event.filePath || "";
        if (!filePath.endsWith("config.json")) return;
        const cwd = event.properties?.cwd || currentCwd;
        const expected = path.join(cwd, ".planning", "config.json");
        if (path.resolve(filePath) !== path.resolve(expected)) return;

        const payload = {
          hook_event_name: "FileChanged",
          file_path: filePath,
          event: "change",
          cwd,
        };
        const r = runHook("gsd-config-reload.js", payload);
        // Advisory-only (additionalContext); surface to logs
        handleHookResult(r);
        return;
      }

      // session.idle ↔ Claude Stop lifecycle point (#1682 Slice 1b/c).
      // OpenCode fires session.idle when the run quiesces. GSD maps it to the
      // Stop equivalent — the opencode-subset lifecycle peer of compaction
      // (compaction preserves state across context-window summarization; idle
      // marks end-of-turn). No-op sentinel today (GSD state is already
      // persisted to .planning/), but it MUST be recognized so the declared
      // opencode-subset surface is fully wired and a future Stop-class hook can
      // attach without a plugin change.
      if (event.type === "session.idle") {
        return;
      }

      // permission.asked / permission.replied — OpenCode permission lifecycle
      // (#2087, opencode.ai/docs/plugins). GSD gates tool INPUTS at
      // tool.execute.before (read-guard, injection-scanner); the permission
      // grant/deny decision itself carries no GSD workflow-phase contribution,
      // so these are recognized sentinels — wired so a future permission-aware
      // gate can attach without a plugin change (the engine owns phase
      // sequencing; this host bus is session/tool/permission-scoped, never
      // phase-scoped — ADR-1239 §OpenCode).
      if (event.type === "permission.asked" || event.type === "permission.replied") {
        return;
      }

      // session.error — OpenCode session-error lifecycle point (#2087). No GSD
      // hook fires here today (loop state is already persisted to .planning/);
      // recognized so the declared extension-event surface is fully wired and a
      // future error-class hook can attach without a plugin change.
      if (event.type === "session.error") {
        return;
      }
    },
  };
};

// Export shape — verified against OpenCode's plugin loader source
// (packages/opencode/src/plugin). The loader imports this module and runs
// `for (const entry of Object.values(mod)) { getServerPlugin(entry) }`, where
// `getServerPlugin` accepts a bare function OR an object exposing a `.server`
// function, and THROWS `TypeError("Plugin export is not a function")` for
// anything else. So EVERY enumerable value the loader iterates must be a
// function or an object with `.server`.
//
// The subtlety: depending on how OpenCode's runtime (Node or Bun) imports a
// CommonJS file, `mod` may be the raw `module.exports` OR an ESM namespace of
// the form `{ default: module.exports, ...syntheticNamedExports }`. A plain
// `module.exports = { id: "gsd-core", server }` literal risks a string `id`
// appearing in `Object.values(mod)` (as a raw property, or as a lexer-
// synthesized named export) — which would trip the throw. Two defenses:
//   1. `id` is defined NON-ENUMERABLE, so it never appears in Object.values yet
//      stays readable (via property access) for the loader's identity/dedup.
//   2. `module.exports` is assigned from a VARIABLE (not an object literal), so
//      cjs-module-lexer cannot statically synthesize named exports from it —
//      only `default` is exposed under ESM/Bun interop.
// Result: raw-CJS `Object.values` = `[server]`; ESM `Object.values` =
// `[{server, <id non-enum>}]` — both fully extractable. Test-only helpers hang
// off the `server` FUNCTION (`server._internals`), never as a sibling export.
GsdCorePlugin._internals = {
  REPO_ROOT,
  IS_PACKAGE_TREE,
  mapToolName,
  mapToolInput,
  locateFrontmatterFence,
  parseFrontmatter,
  rewriteContent,
  isGsdManagedFile,
  handleHookResult,
  resolveHookProgram,
  runHook,
  // >>> gsd:opencode-parity
  runShellHook,
  // <<< gsd:opencode-parity
  GsdCorePlugin,
};

// >>> gsd:opencode-v2 (ADR-5331 D2; OpenCode 2.x entrypoint — the Kilo mirror omits this block)
// OpenCode 2.x calls `setup(ctx)` with a `ctx` exposing `ctx.tool.hook(...)`; 1.x loads `server`
// and never calls `setup` with such a ctx. `setup` therefore returns at once unless it is
// handed a 2.x ctx. The 1.x hook handlers are reused through thin adapters so both generations
// run the same guards.
function v2ResultText(result) {
  const first = result && Array.isArray(result.content) ? result.content[0] : null;
  return first && typeof first.text === "string" ? first.text : null;
}

async function setupV2(ctx) {
  if (!(ctx && ctx.tool && typeof ctx.tool.hook === "function")) return undefined;
  const hooks = await GsdCorePlugin({ directory: ctx.directory });
  // A thrown error in a 2.x before-hook blocks the tool (verified on 2.0.27), as in 1.x.
  await ctx.tool.hook("execute.before", async (e) => {
    await hooks["tool.execute.before"]({ tool: e.tool }, { args: e.input || {} });
  });
  await ctx.tool.hook("execute.after", async (e) => {
    if (e.status !== "completed") return;
    const text = v2ResultText(e.result);
    const out = { output: text, metadata: {} };
    await hooks["tool.execute.after"]({ tool: e.tool, args: e.input || {} }, out);
    if (text !== null && typeof out.output === "string" && out.output !== text) {
      e.result.content[0].text = out.output;
    }
    // 2.x emits no file.edited event (observed on 2.0.27), so derive it from the edit tools: the
    // only consumer is the .planning/config.json reload hook.
    const claudeTool = mapToolName(e.tool);
    if (claudeTool === "Write" || claudeTool === "Edit" || claudeTool === "MultiEdit") {
      const edited = mapToolInput(e.input || {}).file_path;
      if (typeof edited === "string" && edited.endsWith("config.json")) {
        await hooks.event({
          event: { type: "file.edited", properties: { file: edited, cwd: path.dirname(path.dirname(edited)) } },
        });
      }
    }
  });
  if (ctx.session && typeof ctx.session.hook === "function") {
    // 2.x compaction event: { sessionID, system: [{ type: "text", text }], messages, … }; items added
    // to `system` reach the summarizer (observed on 2.0.27).
    // gsd:opencode-parity: SessionStart orientation reaches the model through the 2.x context hook.
    await ctx.session.hook("context", async (e) => {
      if (!e || !Array.isArray(e.system)) return;
      const out = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, out);
      for (const line of out.system) e.system.push({ type: "text", text: String(line) });
    });
    await ctx.session.hook("compaction", async (e) => {
      if (!e || !Array.isArray(e.system)) return;
      const out = { context: [] };
      await hooks["experimental.session.compacting"]({}, out);
      for (const line of out.context) e.system.push({ type: "text", text: String(line) });
    });
  }
  if (ctx.shell && typeof ctx.shell.hook === "function") {
    await ctx.shell.hook("create.before", async (e) => {
      if (e && e.env && typeof e.env === "object") applyShellEnv(e.env);
    });
  }
  let stop = null;
  const seenSessions = new Set();
  if (ctx.event && typeof ctx.event.subscribe === "function") {
    const ac = new AbortController();
    stop = () => ac.abort();
    (async () => {
      for await (const ev of ctx.event.subscribe({ signal: ac.signal })) {
        // 2.0.27 shape (observed): { type, location: { directory }, data: { sessionID, … } }.
        const d = (ev && ev.data) || {};
        const dir = (ev && ev.location && ev.location.directory) || (d.location && d.location.directory);
        try {
          // A 2.x `run` never emits `session.created` (observed on 2.0.27: the first event of a session is
          // `session.inbox.enqueued`). The first event that names a session is its SessionStart.
          if (ev.type !== "session.created" && typeof d.sessionID === "string" && !seenSessions.has(d.sessionID)) {
            seenSessions.add(d.sessionID);
            await hooks.event({
              event: { type: "session.created", properties: { info: { id: d.sessionID, directory: dir } }, sessionID: d.sessionID },
            });
          } else if (ev.type === "session.created" && typeof d.sessionID === "string") {
            seenSessions.add(d.sessionID);
          }
          await hooks.event({
            event: {
              type: ev.type,
              properties: { info: { id: d.sessionID, directory: dir }, file: d.file, cwd: dir },
              sessionID: d.sessionID,
            },
          });
        } catch {
          // one bad event must not end the subscription
        }
      }
    })().catch(() => {});
  }
  return stop || undefined;
}
// <<< gsd:opencode-v2
const gsdCorePluginExport = { server: GsdCorePlugin };
// >>> gsd:opencode-v2
Object.defineProperty(gsdCorePluginExport, "setup", { value: setupV2, enumerable: false });
// <<< gsd:opencode-v2
Object.defineProperty(gsdCorePluginExport, "id", {
  value: "gsd-core",
  enumerable: false,
  writable: false,
  configurable: false,
});
module.exports = gsdCorePluginExport;
