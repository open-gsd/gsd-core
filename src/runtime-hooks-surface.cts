'use strict';

/**
 * Runtime Hooks Surface Module — hook-surface writer functions extracted from
 * bin/install.js (ADR-857 phase 5f-1).
 *
 * Owns the lifecycle writer functions for hook surfaces managed by GSD on four
 * runtimes:
 *   Cline:   writeClineArtifacts + supporting helpers/constants
 *   Cursor:  buildCursorHookEntry, isManagedCursorHookEntry,
 *            reconcileCursorHooksJson, writeCursorHooksJson, removeCursorHooksJson
 *   Copilot: buildCopilotHookConfig, writeCopilotHookConfig
 *   Codex hooks.json: ensureCodexHooksJsonSessionStart, ensureCodexHooksJsonEvent,
 *            reconcileCodexHooksJsonEvent, reconcileCodexHooksJsonSessionStart,
 *            removeCodexHooksJsonEvent, removeCodexHooksJsonSessionStart,
 *            buildCodexHookWindowsShimIR, buildCodexHookBlock, rewriteLegacyCodexHookBlock
 *   Shared:  buildHookCommand, rewriteLegacyManagedNodeHookCommands
 *
 * BEHAVIOR-PRESERVING RELOCATION: all logic is copied verbatim from
 * bin/install.js. No behavior change, no descriptor reads, no new IO.
 *
 * #2876 (epic #2866 Phase 7): bin/install.js previously re-exported every
 * symbol from this module, but a repo-wide audit found zero production
 * consumers of those re-exports — no `require('../bin/install.js').
 * writeCursorHooksJson` (or any sibling) exists outside a doc comment
 * anywhere in the tree. The re-exports were test-suite-only pass-throughs;
 * tests now require this module directly instead.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { hostBehaviorsFor } from './runtime-name-policy.cjs';
import { formatGsdSlash } from './runtime-slash.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6054: export= CommonJS module
import runtimeArtifactConversion = require('./runtime-artifact-conversion.cjs');
const { rewriteCommandForms } = runtimeArtifactConversion;
// #2544: the single source of truth for the CommonJS module-type marker. The
// two helpers below are thin boolean-returning shims over these — see the
// marker section for why this file no longer carries its own copy.
import {
  ensureCommonJsMarker as ensureCommonJsMarkerOwned,
  removeCommonJsMarker as removeCommonJsMarkerOwned,
} from './commonjs-marker.cjs';
import {
  CURSOR_HOOK_EVENTS,
  CURSOR_EVENT_SCRIPT_MAP,
  resolveManagedHookEvents,
  resolveHookScripts,
  buildHookBusEntries,
} from './host-integration-adapters/imperative-hook-bus.cjs';
import { escapeRegex } from './pattern.cjs';
// The reader of hook calls, and the text constants the builders below share with it.
import {
  gsdHookCallPath,
  gsdHookCallFile,
  forwardSlashes,
  substitutes,
  unquotePowerShell,
  powerShellRunnerArg,
  NODE_CHAIN_HEAD,
  NODE_CHAIN_TAIL,
  PS_RUNNER_HEAD,
  PS_RUNNER_MIDDLE,
  PS_RUNNER_TAIL,
  PS_LITERAL,
  PS_PROJECT_EXPR,
  PS_PROJECT_QUOTED,
  PS_HOME_QUOTED,
  PS_HOME_EXPR,
  POWERSHELL_STATUSLINE_COMMAND,
  JS_RUNNER_NAME,
  powerShellQuote,
  installHookFile,
  gsdHookWorks, gsdHookStandsIn, NODE_PATH_MARK,
  gsdScriptPlace,
  isThisInstallsHook,
  hookScriptFile,
  comparedByScript,
  mayStandInFor,
  MAX_HOOK_TIMEOUT_S,
  keyOf,
  type HookCall,
} from './gsd-hook-call.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import shellCmdProjection = require('./shell-command-projection.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7539: CommonJS export= module
import configFileRead = require('./config-file-read.cjs');
// The install file plan requires this module only inside its planners, so no load cycle.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7472: CommonJS export= module
import installFilePlan = require('./install-file-plan.cjs');
const {
  isManagedHookBasename,
  isManagedHookCommand,
  projectLegacySettingsHookCommand,
  projectManagedHookCommand,
  projectPortableHookBaseDir,
  projectCodexHookTomlCommand,
  shellHookOmitsBashRunner,
  escapeTomlDoubleQuotedString,
  escapePosixDoubleQuoted,
  resolveExecutableBinary,
} = shellCmdProjection as {
  isManagedHookBasename: (scriptPath: string, opts?: { surface?: string }) => boolean;
  isManagedHookCommand: (cmd: string | null | undefined, opts?: { surface?: string; includeLegacyAliases?: boolean; configDir?: string; installDir?: string; args?: unknown[] }) => boolean;
  projectLegacySettingsHookCommand: (opts: { runnerToken: string; scriptPath: string; scriptToken: string; runtime: string; platform: string }) => string | null;
  projectManagedHookCommand: (opts: { absoluteRunner: string; scriptPath: string; runtime: string; platform: string; hookShell?: string }) => string | null;
  projectPortableHookBaseDir: (opts: { configDir: string; homeDir: string }) => string;
  projectCodexHookTomlCommand: (opts: { absoluteRunner: string; scriptPath: string; platform: string }) => string;
  shellHookOmitsBashRunner: (opts: { platform: string; runtime: string; isShellHook: boolean }) => boolean;
  escapeTomlDoubleQuotedString: (value: unknown) => string;
  escapePosixDoubleQuoted: (value: unknown) => string;
  resolveExecutableBinary: (name: string, opts?: { platform?: string; requireExecutable?: boolean }) => string | null;
};

// ---------------------------------------------------------------------------
// Terminal color constants (mirrors install.js for console output parity)
// ---------------------------------------------------------------------------
const green = '\x1b[32m';
const yellow = '\x1b[33m';
const reset = '\x1b[0m';

// ---------------------------------------------------------------------------
// Codex config.toml constants (subset needed by this module)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Copilot hook constants
// ---------------------------------------------------------------------------
const GSD_COPILOT_HOOK_FILE = 'gsd-session.json';
const GSD_COPILOT_SESSION_MSG_PRESENT =
  'GSD: .planning/STATE.md present - review the current phase and any blockers before acting.';
const GSD_COPILOT_SESSION_MSG_ABSENT =
  `GSD: no .planning/ workflow found - run ${formatGsdSlash('new-project', 'copilot') as string} to start a tracked workflow.`;
const GSD_COPILOT_SESSION_HOOK_BASH =
  'if [ -f .planning/STATE.md ]; then ' +
  `printf '%s' '{"additionalContext":"${GSD_COPILOT_SESSION_MSG_PRESENT}"}'; else ` +
  `printf '%s' '{"additionalContext":"${GSD_COPILOT_SESSION_MSG_ABSENT}"}'; fi`;
const GSD_COPILOT_SESSION_HOOK_PWSH =
  'if (Test-Path .planning/STATE.md) ' +
  `{ '{"additionalContext":"${GSD_COPILOT_SESSION_MSG_PRESENT}"}' } ` +
  `else { '{"additionalContext":"${GSD_COPILOT_SESSION_MSG_ABSENT}"}' }`;

// #2099 UPGRADE 1: multi-event hook bus. Each additional event is a static,
// deterministic advisory (no branching/no-op-style, matching sessionStart's
// tone) so the emitted hooks/gsd-session.json stays golden-trackable — no
// node-runner invocation, no filesystem probing beyond what sessionStart
// already does.
const GSD_COPILOT_PRE_TOOL_MSG =
  'GSD: confirm this tool use is in scope for the active phase before proceeding.';
const GSD_COPILOT_PRE_TOOL_HOOK_BASH =
  `printf '%s' '{"additionalContext":"${GSD_COPILOT_PRE_TOOL_MSG}"}'`;
const GSD_COPILOT_PRE_TOOL_HOOK_PWSH =
  `'{"additionalContext":"${GSD_COPILOT_PRE_TOOL_MSG}"}'`;

const GSD_COPILOT_POST_TOOL_MSG =
  'GSD: review the tool result against the active phase before continuing.';
const GSD_COPILOT_POST_TOOL_HOOK_BASH =
  `printf '%s' '{"additionalContext":"${GSD_COPILOT_POST_TOOL_MSG}"}'`;
const GSD_COPILOT_POST_TOOL_HOOK_PWSH =
  `'{"additionalContext":"${GSD_COPILOT_POST_TOOL_MSG}"}'`;

const GSD_COPILOT_PROMPT_SUBMIT_MSG =
  'GSD: check this request against .planning/STATE.md scope before acting.';
const GSD_COPILOT_PROMPT_SUBMIT_HOOK_BASH =
  `printf '%s' '{"additionalContext":"${GSD_COPILOT_PROMPT_SUBMIT_MSG}"}'`;
const GSD_COPILOT_PROMPT_SUBMIT_HOOK_PWSH =
  `'{"additionalContext":"${GSD_COPILOT_PROMPT_SUBMIT_MSG}"}'`;

const GSD_COPILOT_SESSION_END_MSG =
  'GSD: update .planning/STATE.md with the session outcome before ending.';
const GSD_COPILOT_SESSION_END_HOOK_BASH =
  `printf '%s' '{"additionalContext":"${GSD_COPILOT_SESSION_END_MSG}"}'`;
const GSD_COPILOT_SESSION_END_HOOK_PWSH =
  `'{"additionalContext":"${GSD_COPILOT_SESSION_END_MSG}"}'`;

// ---------------------------------------------------------------------------
// Cursor hook constants
// ---------------------------------------------------------------------------
const GSD_CURSOR_SESSION_HOOK_SCRIPT = 'gsd-cursor-session-start.js';
const GSD_CURSOR_POST_TOOL_HOOK_SCRIPT = 'gsd-cursor-post-tool.js';
const GSD_CURSOR_PRE_TOOL_HOOK_SCRIPT = 'gsd-cursor-pre-tool.js';
const GSD_CURSOR_STOP_HOOK_SCRIPT = 'gsd-cursor-stop.js';
const GSD_CURSOR_SUBAGENT_START_HOOK_SCRIPT = 'gsd-cursor-subagent-start.js';
const GSD_CURSOR_SUBAGENT_STOP_HOOK_SCRIPT = 'gsd-cursor-subagent-stop.js';
const GSD_CURSOR_HOOK_MARKER = 'gsd-managed';

// The full set of Cursor hook events GSD manages — sourced from the adapter
// (src/host-integration-adapters/imperative-hook-bus.cts) so the vocabulary
// stays closed and first-party. Used by reconcileCursorHooksJson (the
// reconciliation scope is always the full set). The install path
// (writeCursorHooksJson) resolves a descriptor-driven subset via
// resolveManagedHookEvents(opts.managedHookEvents).
const CURSOR_MANAGED_EVENTS = CURSOR_HOOK_EVENTS;

// ---------------------------------------------------------------------------
// Cline / AGENTS.md constants
// ---------------------------------------------------------------------------
const GSD_AGENTS_MD_MARKER = '<!-- GSD Configuration — managed by gsd-core installer -->';
const GSD_AGENTS_MD_CLOSE_MARKER = '<!-- End GSD Configuration -->';

// ---------------------------------------------------------------------------
// Descriptor-driven runtime title lookup (ADR-1239 / #2092)
// ---------------------------------------------------------------------------

/**
 * Console-log label for a runtime, sourced from the capability registry's
 * `title` field (capabilities/<runtime>/capability.json). Folded from a
 * hardcoded `runtime === 'qwen' ? 'Qwen Code' : runtime === 'claude' ?
 * 'Claude Code' : runtime` ternary — cosmetic (log text) only, but resolves
 * to the same 'Qwen Code' / 'Claude Code' values for those two runtimes.
 * Falls back to the raw runtime id if the registry can't be loaded or the
 * runtime has no title.
 */
function _capabilityTitle(runtime: string): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const reg = require('./capability-registry.cjs') as {
      runtimes?: Record<string, { title?: string } | undefined>;
    };
    return reg?.runtimes?.[runtime]?.title || runtime;
  } catch {
    return runtime;
  }
}

// ---------------------------------------------------------------------------
// atomicWriteFileSync — shared canonical implementation.
//
// __atomicWrittenTmps is exported so bin/install.js can merge it into its
// _cleanTmpFiles() scan, ensuring that atomic writes performed by this
// module (Cursor hooks.json, Codex hooks.json shims) participate in the
// same temp-file cleanup as writes performed directly by install.js.
//
// Every temp path written is recorded in the Set so _cleanTmpFiles() can
// scope cleanup to files this installer process actually created, avoiding
// accidental deletion of unrelated tools' temp files.
// ---------------------------------------------------------------------------
let __atomicWriteCounter = 0;
// Set<string> — absolute paths of .tmp-<pid>-<n> files this process created.
const __atomicWrittenTmps: Set<string> = new Set();
// Retry budget for the EEXIST (squatted temp path) branch in atomicWriteFileSync.
const MAX_TEMP_FILE_ATTEMPTS = 4;

function atomicWriteFileSync(target: string, data: string, options: fs.WriteFileOptions): void {
  // A pre-existing target's permission bits must survive the rewrite:
  // rename() swaps the temp file's inode into place, so without an explicit
  // carry a user-hardened chmod (e.g. 600 on a secrets-bearing settings.json)
  // would silently reset to the umask default.
  let priorMode: number | undefined;
  try {
    const st = fs.statSync(target);
    if (st.isFile()) priorMode = st.mode & 0o7777;
  } catch { /* no pre-existing target: default creation mode applies */ }

  // 'wx' (O_EXCL) refuses to follow a symlink pre-planted at the predictable
  // temp path and refuses to reuse a foreign file already sitting there; on
  // EEXIST the write retries under a fresh counter value.
  const exclusiveOptions: fs.WriteFileOptions =
    typeof options === 'string' || options == null
      ? { encoding: options ?? null, flag: 'wx' }
      : { ...options, flag: 'wx' };

  for (let attempt = 0; ; attempt++) {
    __atomicWriteCounter += 1;
    const tmp = `${target}.tmp-${process.pid}-${__atomicWriteCounter}`;
    __atomicWrittenTmps.add(tmp);
    try {
      fs.writeFileSync(tmp, data, exclusiveOptions);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        // The file at tmp is not ours — never rmSync it.
        if (attempt < MAX_TEMP_FILE_ATTEMPTS) continue;
        throw e;
      }
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
    try {
      // chmod rather than options.mode: open(2) masks mode with the process
      // umask, chmod applies the preserved bits exactly.
      if (priorMode !== undefined) fs.chmodSync(tmp, priorMode);
      shellCmdProjection.retryRenameSync(tmp, target);
      // Successful rename: the tmp path no longer exists, but leave it in the
      // Set so _cleanTmpFiles can recognise it as installer-owned if it somehow
      // lingers (e.g. a rename succeeded but left a stale entry on some FS).
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
    return;
  }
}

// ---------------------------------------------------------------------------
// CommonJS package.json marker for staged .js hook scripts (#2717)
//
// Node resolves the nearest package.json walking up from a .js file. When a
// runtime's config root (e.g. ~/.cursor, ~/.codeium/windsurf, ~/.codex) — or any
// parent — declares {"type":"module"}, Node loads GSD's staged CommonJS hook
// scripts as ESM and every require() fails with "require is not defined",
// silently disabling that runtime's lifecycle hooks.
//
// installSharedHooksBundle writes this marker for the 12 runtimes that go
// through the shared hooks bundle, but cursor/windsurf (skipSharedHooksInstall)
// and codex (the !isCodex gate) stage their .js hooks via the dedicated paths
// below and never reached it. These helpers decouple the marker write from the
// shared bundle so any code path that stages .js hooks can ensure the marker
// lands in the SAME directory as the scripts (#2717).
//
// The marker content is byte-identical to installSharedHooksBundle's
// (bin/install.js installSharedHooksBundle): {"type":"commonjs"}\n.
//
// #2544: the two helpers below no longer carry their own copy of the write and
// remove rules — they DELEGATE to src/commonjs-marker.cts, which #2544 makes the
// single place both rules are enforced. Keeping a second copy here was not
// merely redundant; the copies had drifted apart on exactly the two properties
// that matter:
//
//   - ownership probe: `fs.existsSync` FOLLOWS symlinks and reports `false` for
//     a DANGLING one, so a dangling `package.json` symlink classified as absent
//     and the write below followed the link outside the directory GSD owns.
//     `classifyMarker` uses `lstat` + `isFile()`, so a symlink or a directory at
//     the marker path is classified `foreign` and left strictly alone.
//   - create: a plain `writeFileSync` leaves the classify->write window open.
//     `ensureCommonJsMarker` creates with `flag: 'wx'` (O_EXCL), so anything
//     that appears at the path in between fails with EEXIST instead of being
//     followed or overwritten.
//
// The exported signatures are unchanged (both still return a boolean), so every
// caller and the #2717 tests are unaffected.
// ---------------------------------------------------------------------------

/**
 * Ensure a `package.json` forcing CommonJS mode exists in `dir` (the directory
 * holding GSD-staged `.js` hook scripts). Idempotent: a no-op if the marker is
 * already present with GSD's content. Never clobbers a distinct user-authored
 * package.json (it leaves such a file in place; the user owns it).
 *
 * @param dir - absolute path to the directory holding the staged .js hooks
 * @returns `true` if GSD's marker is present after the call (written or already there)
 */
function ensureCommonJsMarker(dir: string): boolean {
  // 'written' | 'unchanged' -> the marker is ours and present.
  // 'preserved-foreign'     -> a file GSD does not own is there; left untouched.
  // 'failed'                -> environmental (EACCES/EROFS/ENOSPC); best-effort.
  const outcome = ensureCommonJsMarkerOwned(dir);
  return outcome === 'written' || outcome === 'unchanged';
}

/**
 * Remove the CommonJS marker from `dir` on uninstall — but ONLY if it carries
 * GSD's exact marker content. A user-authored package.json is never deleted.
 *
 * @param dir - absolute path to the directory that held the staged .js hooks
 * @returns `true` if a GSD-owned marker was removed
 */
function removeCommonJsMarkerIfGsdOwned(dir: string): boolean {
  return removeCommonJsMarkerOwned(dir);
}

// ---------------------------------------------------------------------------
// parseTomlValue + findMultilineBasicStringClose
// (needed by rewriteLegacyCodexHookBlock — pure TOML helpers, no state)
// ---------------------------------------------------------------------------

function findMultilineBasicStringClose(line: string, startIndex: number): number {
  let i = startIndex;
  while (i < line.length) {
    if (line.startsWith('"""', i) && (i === 0 || line[i - 1] !== '\\')) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseTomlValue(text: string, i: number): { value: unknown; end: number } {
  // Skip leading whitespace.
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
    i += 1;
  }
  if (i >= text.length) {
    throw new Error('expected value, got end of input');
  }

  const ch = text[i];

  // Basic string
  if (ch === '"') {
    if (text.startsWith('"""', i)) {
      const close = findMultilineBasicStringClose(text, i + 3);
      if (close === -1) {
        throw new Error('unterminated multi-line basic string');
      }
      const raw = text.slice(i + 3, close);
      return { value: raw.replace(/^\r?\n/, ''), end: close + 3 };
    }
    let j = i + 1;
    let out = '';
    while (j < text.length) {
      const c = text[j];
      if (c === '\\') {
        const next = text[j + 1];
        if (next === 'n') { out += '\n'; j += 2; continue; }
        if (next === 't') { out += '\t'; j += 2; continue; }
        if (next === 'r') { out += '\r'; j += 2; continue; }
        if (next === '\\') { out += '\\'; j += 2; continue; }
        if (next === '"') { out += '"'; j += 2; continue; }
        if (next === '/') { out += '/'; j += 2; continue; }
        out += next === undefined ? '' : next;
        j += 2;
        continue;
      }
      if (c === '"') {
        return { value: out, end: j + 1 };
      }
      out += c;
      j += 1;
    }
    throw new Error('unterminated basic string');
  }

  // Literal string
  if (ch === '\'') {
    if (text.startsWith("'''", i)) {
      const close = text.indexOf("'''", i + 3);
      if (close === -1) throw new Error('unterminated multi-line literal string');
      return { value: text.slice(i + 3, close).replace(/^\r?\n/, ''), end: close + 3 };
    }
    const close = text.indexOf('\'', i + 1);
    if (close === -1) throw new Error('unterminated literal string');
    return { value: text.slice(i + 1, close), end: close + 1 };
  }

  // Boolean
  if (text.startsWith('true', i)) return { value: true, end: i + 4 };
  if (text.startsWith('false', i)) return { value: false, end: i + 5 };

  // Number (integer or float, simplified)
  const numMatch = text.slice(i).match(/^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?|inf|nan)/);
  if (numMatch) {
    const raw = numMatch[0];
    const cleaned = raw.replace(/_/g, '');
    const num = Number(cleaned);
    return { value: isNaN(num) ? cleaned : num, end: i + raw.length };
  }

  // Datetime (simplified passthrough)
  const dtMatch = text.slice(i).match(/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?/);
  if (dtMatch) {
    return { value: dtMatch[0], end: i + dtMatch[0].length };
  }

  throw new Error(`parseTomlValue: unexpected character '${ch}' at position ${i}`);
}

// ---------------------------------------------------------------------------
// normalizeNodePath / resolveNodeRunner / resolveBashRunner
// (needed by buildHookCommand — verbatim from install.js)
// ---------------------------------------------------------------------------

interface NodeNormOpts {
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  /**
   * #3662: the process path to normalize instead of `process.execPath`.
   * Production callers omit it; tests use it to simulate an install baked by
   * a different environment (a foreign absolute node path).
   */
  execPath?: string;
}

/**
 * Normalize a directory that will be joined with `/…` — posix separators, no
 * trailing slash. `FNM_DIR=/custom/fnm/` would otherwise bake
 * `/custom/fnm//aliases/default/bin/node` (#3704 review). Cosmetic — `existsSync`
 * resolves the doubled separator and every shell collapses it — but the value is
 * written into a user's settings.json and read by humans.
 *
 * Shared by both fnm branches deliberately: they build the same alias paths from
 * different roots, and a trim applied to only one is a difference with no reason
 * behind it.
 */
function normalizeRootDir(dir: string): string {
  return shellCmdProjection.posixNormalize(dir).replace(/\/+$/, '');
}

function normalizeNodePath(execPath: string, opts?: NodeNormOpts): string {
  if (!execPath) return execPath;
  const env = (opts && opts.env) || process.env;
  const existsSync = (opts && opts.existsSync) || fs.existsSync;

  const normalizedForMatch = shellCmdProjection.posixNormalize(execPath);
  // #977: fnm's Windows shim IS `process.execPath` there — Windows does not
  // realpath through it — so this branch stays. #3704 adds `(?:bin\/)?`: fnm's
  // POSIX shim is `<multishell>/bin/node`, so the original pattern could not match
  // it even when a caller hands one in explicitly (#3662's `execPath` option
  // exists to do exactly that, normalizing a path from another environment).
  if (/\/fnm_multishells\/[0-9]+_[0-9]+\/(?:bin\/)?node(\.exe)?$/i.test(normalizedForMatch)) {
    const candidates: string[] = [];
    if (env.FNM_DIR) {
      const fnmRoot = normalizeRootDir(env.FNM_DIR);
      candidates.push(`${fnmRoot}/aliases/default/node.exe`);
      candidates.push(`${fnmRoot}/aliases/default/bin/node`);
    }
    const appdata = shellCmdProjection.envGet(env, 'APPDATA');
    if (appdata) {
      candidates.push(`${normalizeRootDir(appdata)}/fnm/aliases/default/node.exe`);
    }
    for (const candidate of candidates) {
      if (candidate && existsSync(candidate)) return candidate;
    }
    return execPath;
  }

  // #3704: fnm pins a concrete version at
  // <FNM_DIR>/node-versions/<ver>/installation/bin/node (Windows:
  // .../installation/node.exe). On macOS/Linux this — not the shim above — is what
  // `process.execPath` reports, because Node realpaths through
  // `fnm_multishells`. So the shim branch above is unreachable on POSIX and the
  // raw versioned path was baked into every managed hook: `fnm uninstall <ver>`,
  // or fnm's own pruning, then 404s every hook — the ephemeral-path failure #977
  // exists to prevent, and the same one #1619 (mise) and #2185 (Homebrew) fixed
  // for their managers by matching the VERSIONED path rather than a shim.
  //
  // The stable alias is <FNM_DIR>/aliases/default/..., which fnm repoints on
  // `fnm default`. Derive <FNM_DIR> from execPath first (#2185's rule — the path
  // IS the install location, and FNM_DIR may be unset or point at a different
  // install), keeping the env as a secondary candidate. Rewrite only when the
  // alias exists; otherwise fall through to the raw execPath, exactly like the
  // mise and volta branches, so a rewrite never turns a stale-but-working pin
  // into an immediately broken one.
  const fnmVersioned = normalizedForMatch.match(
    /^(.*)\/node-versions\/[^/]+\/installation\/(?:bin\/)?node(\.exe)?$/i,
  );
  if (fnmVersioned) {
    const isExe = Boolean(fnmVersioned[2]);
    const roots = [fnmVersioned[1]];
    if (env.FNM_DIR) roots.push(normalizeRootDir(env.FNM_DIR));
    const fnmAliasCandidates: string[] = [];
    for (const root of roots) {
      // Probe the spelling matching the input first, then the other — a layout
      // is one or the other, and guessing wrong would skip a real alias.
      const leaf = isExe ? ['node.exe', 'bin/node'] : ['bin/node', 'node.exe'];
      for (const tail of leaf) fnmAliasCandidates.push(`${root}/aliases/default/${tail}`);
    }
    for (const candidate of fnmAliasCandidates) {
      if (existsSync(candidate)) return candidate;
    }
  }

  // Homebrew (macOS Intel /usr/local, Apple Silicon /opt/homebrew, Linuxbrew
  // /home/linuxbrew/.linuxbrew, and any custom HOMEBREW_PREFIX) pins node at
  // <prefix>/Cellar/node(<@ver>)?/<ver>/bin/node, then deletes prior versions on
  // `brew upgrade node`. Rewrite to the stable <prefix>/bin/node symlink, which
  // survives the upgrade. Derive <prefix> from the path itself (more reliable
  // than HOMEBREW_PREFIX env — the path IS the install location) so every layout
  // is covered by one branch instead of one per known prefix (#2185).
  //
  // #4137: rewrite only when the symlink exists; otherwise fall through to the
  // raw execPath, exactly like the mise and volta branches. A keg-only/versioned
  // formula (node@24 installed but never `brew link`ed) has no <prefix>/bin/node
  // at all, so the unconditional rewrite handed every managed hook a path that
  // fails at invocation — a rewrite must never turn a working keg path into an
  // immediately broken one.
  const homebrewMatch = normalizedForMatch.match(
    /^(.+)\/Cellar\/node(@\d+)?\/[^/]+\/bin\/node(\.exe)?$/i,
  );
  if (homebrewMatch) {
    const homebrewStable = `${homebrewMatch[1]}/bin/node${homebrewMatch[3] || ''}`;
    if (existsSync(homebrewStable)) return homebrewStable;
  }

  // mise pins a concrete node version at <data>/installs/node/<ver>/bin/node
  // (Windows: <data>/installs/node/<ver>/node.exe). Node realpaths
  // process.execPath to that versioned path, and `mise up` prunes old versions,
  // so a baked hook command 404s after any node bump — the same ephemeral-path
  // failure #977 fixed for fnm. The stable alias is the sibling shim
  // (<data>/shims/node), which always resolves to the active version, like the
  // Homebrew symlink survives `brew upgrade node`. Derive <data> from execPath
  // so a custom MISE_DATA_DIR layout still works, and only rewrite when the shim
  // exists — otherwise fall back to the raw execPath unchanged.
  const miseMatch = normalizedForMatch.match(
    /^(.*)\/installs\/node\/[^/]+\/(?:bin\/)?node(\.exe)?$/,
  );
  if (miseMatch) {
    const shim = `${miseMatch[1]}/shims/node${miseMatch[2] || ''}`;
    if (existsSync(shim)) return shim;
  }

  // volta pins a concrete node image at <VOLTA_HOME>/tools/image/node/<ver>/bin/node
  // (Windows: <VOLTA_HOME>/tools/image/node/<ver>/node.exe — volta's own layout
  // puts node.exe at the image root, no bin/). `volta uninstall node@<ver>` prunes
  // that image, so a baked hook command 404s — the same ephemeral-path failure
  // #977 fixed for fnm and #1619 for mise. The stable alias is the shim
  // <VOLTA_HOME>/bin/node, a symlink to volta-shim that always resolves to the
  // active pin. Derive <VOLTA_HOME> from execPath rather than the env so a custom
  // VOLTA_HOME and the Windows %LOCALAPPDATA%\Volta default both work (#2185's
  // reasoning), and only rewrite when the shim exists — otherwise fall back to
  // the raw execPath unchanged.
  const voltaMatch = normalizedForMatch.match(
    /^(.*)\/tools\/image\/node\/[^/]+\/(?:bin\/)?node(\.exe)?$/,
  );
  if (voltaMatch) {
    const shim = `${voltaMatch[1]}/bin/node${voltaMatch[2] || ''}`;
    if (existsSync(shim)) return shim;
  }
  return execPath;
}

function resolveNodeRunner(opts?: NodeNormOpts): string | null {
  const execPath = (opts && opts.execPath) || (typeof process.execPath === 'string' ? process.execPath : '');
  if (!execPath) return null;
  const stablePath = normalizeNodePath(execPath, opts);
  return JSON.stringify(shellCmdProjection.posixNormalize(stablePath));
}

/**
 * #3662 — the runtime-resolving node runner token for managed JS hooks.
 *
 * A bake-time absolute runner (`resolveNodeRunner`) only works in the
 * environment that ran the installer; a config root shared across
 * environments (the `--portable-hooks` scenario, or any settings.json under a
 * mounted `$HOME`) carries a path that 404s with exit 127 everywhere else.
 * This token is a POSIX `sh` command substitution that resolves node at
 * hook-fire time, trying IN ORDER:
 *
 *   1. the baked installer path (absolute — keeps the #2979/#3002/#3017/#3022
 *      minimal-PATH guarantee: where the baked path exists it still wins,
 *      under any PATH, GUI launch included);
 *   2. `command -v node` (quoted — one word even with spaces in the result);
 *   3. the well-known stable layouts (`/usr/local/bin/node`, `/usr/bin/node`).
 *
 * The FIRST executable candidate wins; if none resolves the substitution
 * yields an empty word and the hook fails exactly as a stale absolute path
 * does today — no bare `node` token is ever emitted or depended on.
 *
 * One shape for every platform: emitted hook commands execute via POSIX `sh`
 * (Claude-on-win32 runs Git Bash per #166/#580; `hookCommandNeedsPowerShellCallOperator`
 * is an unused opt-in), and the baked path is posixNormalize'd before escaping
 * (escapePosixDoubleQuoted — the Shell Command Projection seam owns quoting).
 * The portable resolver script (hooks/gsd-node-runner.sh) resolves through a
 * SUPERSET of this candidate list — keep the two lists consistent.
 */
function buildNodeRunnerChainToken(opts?: NodeNormOpts): string | null {
  const execPath = (opts && opts.execPath) || (typeof process.execPath === 'string' ? process.execPath : '');
  if (!execPath) return null;
  const stablePath = shellCmdProjection.posixNormalize(normalizeNodePath(execPath, opts));
  const baked = escapePosixDoubleQuoted(stablePath);
  // Absolute candidates only (leading / or a win32 drive letter): a relative
  // `command -v node` hit (legal under a relative PATH entry) must never
  // promote repo-cwd content into the runner slot. The gate uses parameter
  // expansion + [ ] — deliberately NO `case` (its `)` terminates the command
  // substitution under macOS's stock bash 3.2 /bin/sh, breaking the hook).
  // \${…} below stays a literal shell parameter expansion, not TS interpolation.
  return `${NODE_CHAIN_HEAD}${baked}${NODE_CHAIN_TAIL}`;
}

/**
 * #3662 — the install-time node path as a shell-safe QUOTED token, carrying
 * the same double-quote escaping as the chain token (`escapePosixDoubleQuoted`
 * — $ ` " \), NOT bare JSON quoting. The portable resolver's first argument
 * is executed by the host shell before the resolver sees argv, so a path
 * containing shell metacharacters must arrive escaped.
 */
function buildBakedNodeToken(opts?: NodeNormOpts): string | null {
  const execPath = (opts && opts.execPath) || (typeof process.execPath === 'string' ? process.execPath : '');
  if (!execPath) return null;
  const stablePath = shellCmdProjection.posixNormalize(normalizeNodePath(execPath, opts));
  return `"${escapePosixDoubleQuoted(stablePath)}"`;
}

/**
 * #3662 — basename of the portable node resolver staged into the install's
 * hooks/ directory. Under `--portable-hooks`, managed JS hook commands route
 * through it (`bash "<hooks>/gsd-node-runner.sh" "<baked-node>" "<script>.js"`)
 * so the SAME staged file works for every install: the install-time node path
 * travels as the resolver's first argument (tried first — the minimal-PATH
 * guarantee), ahead of `command -v node` and the well-known fallback list.
 */
const NODE_RUNNER_RESOLVER_HOOK = 'gsd-node-runner.sh';

interface BashRunnerOpts {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
}

/**
 * The one Git Bash policy: `bash` off win32; on win32 GSD_BASH_PATH, then the
 * well-known Git for Windows install locations, never a PATH lookup (which
 * can reach WSL's System32 launcher). null when win32 has no Git Bash.
 * #5082: the test process seam (tests/helpers/process-seam.cjs) resolves
 * `bash` through this too, so hooks and bash-driven tests run under the same
 * bash.
 */
function resolveBashExecutable(opts?: BashRunnerOpts): string | null {
  const platform = (opts && opts.platform) || process.platform;
  if (platform !== 'win32') return 'bash';

  const env = (opts && opts.env) || process.env;
  const exists = (opts && opts.existsSync) || fs.existsSync;
  const candidates: string[] = [];
  if (env.GSD_BASH_PATH) candidates.push(env.GSD_BASH_PATH);
  if (env.ProgramFiles) candidates.push(path.win32.join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'));
  if (env['ProgramFiles(x86)']) candidates.push(path.win32.join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'));
  if (env.SystemDrive) {
    candidates.push(path.win32.join(env.SystemDrive, 'Program Files', 'Git', 'bin', 'bash.exe'));
    candidates.push(path.win32.join(env.SystemDrive, 'Program Files (x86)', 'Git', 'bin', 'bash.exe'));
  }

  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return shellCmdProjection.posixNormalize(candidate);
  }
  return null;
}

function resolveBashRunner(opts?: BashRunnerOpts): string | null {
  const executable = resolveBashExecutable(opts);
  if (executable === null) return null;
  return ((opts && opts.platform) || process.platform) === 'win32'
    ? JSON.stringify(executable)
    : executable;
}

// ---------------------------------------------------------------------------
// #5850 — PowerShell hook runner (Claude Code on Windows)
// ---------------------------------------------------------------------------

/**
 * #5850 (owner ruling: always PowerShell on win32): every managed JS hook command
 * Claude gets on Windows is a PowerShell command carrying an explicit
 * `shell: "powershell"` (see projectPowerShellHookShell), whether or not Git Bash
 * is discoverable. The POSIX `$(for ... done)` runner chain does not parse when
 * Claude Code hosts the hook in PowerShell, and a blocking PreToolUse guard that
 * cannot start blocks every tool call. An explicit `hookShell: 'bash'` still
 * selects the chain (a test/projection seam, never set by the installer).
 */
function usesPowerShellHookShell(opts?: { platform?: string; runtime?: string; hookShell?: string }): boolean {
  if (opts && opts.hookShell === 'bash') return false;
  const platform = (opts && opts.platform) || process.platform;
  const runtime = (opts && opts.runtime) || 'generic';
  return platform === 'win32' && hostBehaviorsFor(runtime).powershellHooksOnWindows === true;
}

/**
 * A hook script path as a PowerShell argument. A path anchored on
 * `"$CLAUDE_PROJECT_DIR"/...` (local installs) or `$HOME/...` (portable installs)
 * becomes an expanding PowerShell expression; any other path is a single-quoted
 * literal. A path carrying some OTHER shell variable (`$FOO`) is a POSIX token
 * with no PowerShell spelling here: null, and the caller leaves the entry alone.
 */
function powerShellScriptArg(scriptPath: string, opts: { literal?: boolean } = {}): string | null {
  const projectDir = scriptPath.match(/^"\$CLAUDE_PROJECT_DIR"(\/.*)$/);
  const homeDir = scriptPath.match(/^\$HOME(\/.*)$/);
  const anchored = projectDir || homeDir;
  if (anchored) {
    const variable = projectDir ? '$env:CLAUDE_PROJECT_DIR' : '$HOME';
    const suffix = anchored[1];
    // Plain suffixes keep the readable double-quoted expansion; any character
    // PowerShell treats specially inside double quotes (including the curly
    // double quotes) moves the suffix into a single-quoted literal.
    if (!/["`$\u201C\u201D\u201E]/.test(suffix)) return `"${variable}${suffix}"`;
    return `(${variable} + ${powerShellQuote(suffix)})`;
  }
  // A real filesystem path (the installer's own configDir) may contain `$`; a
  // token read back from settings.json may not (it would never expand).
  if (!opts.literal && scriptPath.includes('$')) return null;
  return powerShellQuote(shellCmdProjection.posixNormalize(scriptPath));
}

/**
 * The PowerShell counterpart of buildNodeRunnerChainToken: the baked install-time
 * node first (the minimal-PATH guarantee), then node on PATH, resolved when the
 * hook fires. `scriptToken` is an already-quoted PowerShell argument.
 */
function buildPowerShellHookCommand(scriptToken: string, opts?: NodeNormOpts): string | null {
  const execPath = (opts && opts.execPath) || (typeof process.execPath === 'string' ? process.execPath : '');
  if (!execPath) return null;
  const baked = powerShellQuote(shellCmdProjection.posixNormalize(normalizeNodePath(execPath, opts)));
  // The `exit` tail: `powershell -Command` collapses a native exit code to 0/1
  // unless the script exits with it, and a blocking guard denies with exit 2. A
  // runner that never started leaves $LASTEXITCODE null and exits 1, not 0.
  return `& ${PS_RUNNER_HEAD}${baked}${PS_RUNNER_MIDDLE}${scriptToken}${PS_RUNNER_TAIL}`;
}

/**
 * Local installs anchor the script under `"$CLAUDE_PROJECT_DIR"/<dir>`; the
 * PowerShell spelling of that variable is `$env:CLAUDE_PROJECT_DIR`.
 */
function buildPowerShellLocalHookCommand(
  opts: { localPrefix?: string | null; hookFile?: string | null } & NodeNormOpts,
): string | null {
  if (!opts.localPrefix || !opts.hookFile) return null;
  const arg = powerShellScriptArg(`${opts.localPrefix}/hooks/${opts.hookFile}`);
  return arg === null ? null : buildPowerShellHookCommand(arg, opts);
}

/**
 * The statusLine spelling. Claude Code runs a statusLine command through Git Bash
 * when it is installed and through PowerShell when it is not, and a statusLine has
 * no `shell` key to pin that. One command line that both hosts run is
 * `powershell -NoProfile -Command "..."` with a body free of `$`, backticks and
 * backslashes (all special inside bash double quotes). null when a path carries
 * one of those, so the statusLine is skipped rather than written broken.
 */
function buildPowerShellStatusLineCommand(scriptPath: string, opts?: NodeNormOpts): string | null {
  const execPath = (opts && opts.execPath) || (typeof process.execPath === 'string' ? process.execPath : '');
  if (!execPath) return null;
  const baked = shellCmdProjection.posixNormalize(normalizeNodePath(execPath, opts));
  const script = shellCmdProjection.posixNormalize(scriptPath);
  if ([baked, script].some((p) => /["`$\\]/.test(p))) return null;
  const b = powerShellQuote(baked);
  const sc = powerShellQuote(script);
  return `powershell -NoProfile -Command "if (Test-Path -LiteralPath ${b}) { & ${b} ${sc} } else { & node ${sc} }"`;
}

/**
 * Read the script back out of a PowerShell runner or statusLine command, as the
 * POSIX path/token pair projectLegacySettingsHookCommand takes. null when the
 * command is not one of GSD's PowerShell shapes. A command this refuses stays in the file as written; on a host that
 * writes no PowerShell it does not stand in for GSD's (standsInFor), so GSD's own call is added beside it (#7539).
 */
function parsePowerShellScript(command: string): { scriptPath: string; scriptToken: string } | null {
  // A path bash would expand or re-quote (`$`, backtick, `"`) has no faithful POSIX
  // spelling here: refuse, and the entry stays as written. (A portable install under
  // a directory named with one of them therefore stays PowerShell on a POSIX host.)
  const posixUnsafe = /["`$]/;
  const status = command.match(POWERSHELL_STATUSLINE_COMMAND);
  if (status) {
    const scriptPath = unquotePowerShell(status[2]);
    return posixUnsafe.test(scriptPath) ? null : { scriptPath, scriptToken: JSON.stringify(scriptPath) };
  }
  const arg = powerShellRunnerArg(command);
  if (arg === null) return null;
  let m = arg.match(PS_LITERAL);
  if (m) {
    const scriptPath = unquotePowerShell(m[1]);
    return posixUnsafe.test(scriptPath) ? null : { scriptPath, scriptToken: JSON.stringify(scriptPath) };
  }
  m = arg.match(PS_PROJECT_QUOTED) || arg.match(PS_PROJECT_EXPR);
  if (m) {
    const rel = unquotePowerShell(m[1]);
    if (!isPlainHookPath(rel)) return null;
    const token = `"$CLAUDE_PROJECT_DIR"${rel}`;
    return { scriptPath: token, scriptToken: token };
  }
  m = arg.match(PS_HOME_QUOTED) || arg.match(PS_HOME_EXPR);
  if (m) {
    const rel = unquotePowerShell(m[1]);
    if (posixUnsafe.test(rel)) return null;
    return { scriptPath: `$HOME${rel}`, scriptToken: `"$HOME${rel}"` };
  }
  return null;
}

// Recognizes buildPowerShellHookCommand's output once the `& ` call operator is stripped.
const POWERSHELL_RUNNER_COMMAND = /^\(\(@\('(?:[^']|'')*'\) \+ @\(Get-Command node [\s\S]*?Select-Object -First 1\)\s+\S/;

function isPowerShellRunnerCommand(command: unknown): boolean {
  return typeof command === 'string' && /^&\s+/.test(command) && POWERSHELL_RUNNER_COMMAND.test(command.replace(/^&\s+/, '').trim());
}

/**
 * Set the explicit `shell: "powershell"` on every hook whose command is the
 * PowerShell runner, so Claude Code does not depend on its own Git Bash
 * detection to pick the shell. Returns true when a hook changed. Idempotent.
 *
 * #7539: deliberately not limited to this install's hooks (isThisInstallsHook): the key only names the shell the
 * command is already written in, whichever script it calls.
 */
function projectPowerShellHookShell(settings: Settings, installDir?: string): boolean {
  if (!settings || !settings.hooks) return false;
  let changed = false;
  for (const entries of Object.values(settings.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) {
        if (!h || !isPowerShellRunnerCommand(h.command)
          // `installDir` lets the reader take this install's own folder name, which may hold a backtick or `$(`.
          || !isManagedHookCommand(h.command, { surface: 'settings-json', args: h.args, installDir })) continue;
        if (h.shell === 'powershell') continue;
        h.shell = 'powershell';
        changed = true;
      }
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Shared: rewriteLegacyManagedNodeHookCommands
// ---------------------------------------------------------------------------

interface HookEntry {
  command?: string;
  args?: unknown[];
  timeout?: number;
  shell?: string;
}

interface HookGroup {
  hooks?: HookEntry[];
}

interface SettingsHooks {
  [event: string]: HookGroup[];
}

interface Settings {
  hooks?: SettingsHooks;
}

interface RewriteOpts {
  platform?: string;
  runtime?: string;
  // #5850: the baked node path (a test seam; Git Bash discovery plays no part).
  execPath?: string;
  // #7539: the install's config folder, so that its own commands are read whatever the folder's name holds.
  installDir?: string;
  // #7539: the install's scope, which says where `$CLAUDE_PROJECT_DIR` is.
  isGlobal?: boolean;
  // What Git Bash is looked for in (a test seam).
  env?: Record<string, string | undefined>;
  existsSync?: (file: string) => boolean;
}

// #3662 — recognize the two runtime-resolving command shapes the installer
// emits, so the rewriter never churns (or un-does) an entry that already
// works in every environment sharing the config root.
const CHAIN_RUNNER_COMMAND = /^"\$\(for n in [\s\S]*?printf '%s' "\$n" && break; done\)"\s+\S/;
const RESOLVER_RUNNER_COMMAND = /^(?:"[^"]*bash(\.exe)?"|bash)\s+"[^"]*gsd-node-runner\.sh"\s+"[^"]*"\s+\S/;
// #7329: the first word of a `<runner> <script>` command an older installer wrote for a JS hook. Any other word
// (`sha256sum hooks/gsd-write-guard.js`) is a command of the user's own.
const LEGACY_NODE_RUNNER = new RegExp(`(?:^|/)${JS_RUNNER_NAME}(?:\\.exe)?$`, 'i');
// The same for a `.sh` hook: an older installer wrote bare `bash` or the resolved Git Bash path.
const LEGACY_BASH_RUNNER = /(?:^|\/)(?:ba)?sh(?:\.exe)?$/i;

/**
 * #7539: whether `rel`, the part after a project's quoted `$CLAUDE_PROJECT_DIR`, may stand bare in a command: a hook in
 * a dot folder's `hooks/`, in characters no shell reads.
 */
function isPlainHookPath(rel: string): boolean {
  return /^\/\.[\w.-]+\/hooks\/[\w.-]+$/.test(rel) && !rel.includes('..');
}

/**
 * #7539: a `.sh` call older installers wrote for a script of this install, written as today: the script in the builders'
 * spelling, behind the runner of this host. The path alone is how Claude on Windows calls it; off win32 it goes through
 * bash. Unlike the node chain a command does not skip a dead bash path, so on win32 today's Git Bash is written. A call
 * through another shell, and one for which no Git Bash is found, stay as they are here; where the runner is omitted,
 * reconcileManagedShellHookCommands still takes a `sh` call (LEGACY_BASH_RUNNER).
 */
function todaysShellCall(command: string, opts: RewriteOpts): string {
  const platform = opts.platform || process.platform;
  const script = gsdHookCallPath({ command }, { installDir: opts.installDir });
  const today = script === null ? null : todaysSpelling(script, opts);
  if (!today) return command;
  const runner = command.match(/^("[^"]*"|[^\s"']+)(?=[ \t])/)?.[1];
  if (runner === undefined) {
    return platform !== 'win32' && /^(?:"[^"]+"|"\$CLAUDE_PROJECT_DIR"[^\s"']+)$/.test(command)
      ? `bash ${today.scriptToken}` : command;
  }
  if (!/^(?:bash|"[^"]*bash\.exe")$/i.test(runner)) return command;
  let written: string | null = 'bash';
  if (platform === 'win32') {
    // Where the runner is omitted, the reconcile below writes the path alone.
    written = shellHookOmitsBashRunner({ platform, runtime: opts.runtime || 'generic', isShellHook: true })
      ? runner : resolveBashRunner(opts);
  }
  return written === null ? command : `${written} ${today.scriptToken}`;
}

/** #7539: a script token of a variable path, quoted where an older command left it bare. */
function quotedVariableToken(token: string): string {
  const project = token.match(/^\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})(\/.*)$/);
  if (project) return isPlainHookPath(project[1]) ? `"$CLAUDE_PROJECT_DIR"${project[1]}` : token;
  return /^\$(?:HOME|\{HOME\})\/[\w./-]+$/.test(token) ? `"${token}"` : token;
}

/**
 * #7539: a call an older installer wrote for a project, spelled as written today. #1693: its token JSON-encoded, quotes
 * and all. Before #1906: a path relative to the project folder.
 */
function anchoredOlderCall(command: string, { isGlobal }: RewriteOpts): string {
  const decoded = command.replace(/"\\"\$CLAUDE_PROJECT_DIR\\"(\/[^"\\$`\s]+)"$/,
    (whole, rel: string) => (isPlainHookPath(rel) ? `"$CLAUDE_PROJECT_DIR"${rel}` : whole));
  if (isGlobal !== false) return decoded;
  return decoded.replace(/^((?:node|bash)[ \t]+)(?:\.\/)?(\.[\w-]+\/hooks\/[\w.-]+)$/, '$1"$$CLAUDE_PROJECT_DIR"/$2');
}

/**
 * #7539: the script a rewrite names, spelled as GSD's builders spell it, for a script in this install's hooks folder:
 * `$HOME/…` stays portable in a global install, a local install's project path and `$HOME` path go through
 * `$CLAUDE_PROJECT_DIR`, and every other path is the absolute one. null for any other script.
 */
function todaysSpelling(scriptPath: string, { installDir, isGlobal, runtime = 'generic' }: RewriteOpts):
  { scriptPath: string; scriptToken: string } | null {
  if (!installDir) return null;
  const clean = scriptPath.replace(/"/g, '');
  const file = installHookFile(clean, installDir, { isGlobal: Boolean(isGlobal), relative: true });
  if (file === null) return null;
  const spelled = (dir: string) => ({ scriptPath: `${dir}/hooks/${file}`, scriptToken: JSON.stringify(`${dir}/hooks/${file}`) });
  const home = /^(?:\$HOME|\$\{HOME\}|~)[\\/]/.test(clean);
  if (isGlobal && home) return spelled(projectPortableHookBaseDir({ configDir: installDir, homeDir: os.homedir() }));
  if (isGlobal === false && !path.isAbsolute(clean)) {
    const token = `${localHookPrefix(installDir, runtime)}/hooks/${file}`;
    return { scriptPath: token, scriptToken: token };
  }
  return spelled(shellCmdProjection.posixNormalize(installDir));
}

function localHookPrefix(installDir: string, runtime: string): string {
  return shellCmdProjection.projectLocalHookPrefix({
    runtime, dirName: path.basename(installDir), hookPathStyle: hostBehaviorsFor(runtime).hookPathStyle as string | undefined,
  }) as string;
}

/** A local install's command for a JS hook. */
function buildLocalJsHookCommand(opts: { localPrefix: string; hookFile: string; runnerToken: string | null; runtime?: string;
  platform?: string; hookShell?: string } & NodeNormOpts): string | null {
  const { localPrefix, hookFile, runnerToken, runtime = 'generic', platform = process.platform, hookShell } = opts;
  return usesPowerShellHookShell({ platform, runtime, hookShell })
    ? buildPowerShellLocalHookCommand(opts)
    : shellCmdProjection.projectShellCommandText({
      runnerToken, argTokens: [`${localPrefix}/hooks/${hookFile}`], runtime, platform,
    });
}

/** The host an install writes its commands for. */
interface HookHost { platform?: string; runtime?: string; hookShell?: string }

/** #7539: every command GSD's builders write today for the hook `file` of this install, the node path left open. */
function todaysCommands(file: string, installDir: string, isGlobal: boolean, host: HookHost):
  { command: string; shell: 'bash' | 'powershell' }[] {
  if (!/\.(?:js|sh)$/.test(file)) return [];
  const opts = { platform: host.platform || process.platform, runtime: host.runtime || 'generic', hookShell: host.hookShell,
    execPath: NODE_PATH_MARK };
  const commands = [buildHookCommand(installDir, file, opts)];
  if (isGlobal) {
    commands.push(buildHookCommand(installDir, file, { ...opts, portableHooks: true }));
    if (file === 'gsd-statusline.js') commands.push(buildHookCommand(installDir, file, { ...opts, statusLine: true }));
  } else {
    const localPrefix = localHookPrefix(installDir, opts.runtime);
    commands.push(file.endsWith('.sh')
      ? shellCmdProjection.buildLocalShellHookCommand({
        localPrefix, hookFile: file, bashRunner: resolveBashRunner(opts), runtime: opts.runtime, platform: opts.platform,
      })
      : buildLocalJsHookCommand({ ...opts, localPrefix, hookFile: file, runnerToken: buildNodeRunnerChainToken(opts) }));
  }
  return commands.filter((command): command is string => Boolean(command))
    .map((command) => ({ command, shell: isPowerShellRunnerCommand(command) ? 'powershell' : 'bash' }));
}

/** #7539: gsdHookStandsIn for one install, its builders asked once per script. */
function standsInFor(installDir: string | undefined, isGlobal: boolean, host: HookHost): (h: HookCall) => boolean {
  const built = new Map<string, ReturnType<typeof todaysCommands>>();
  const todays = (file: string): ReturnType<typeof todaysCommands> => {
    const commands = built.get(file) ?? (installDir ? todaysCommands(file, installDir, isGlobal, host) : []);
    built.set(file, commands);
    return commands;
  };
  return (h) => gsdHookStandsIn(h, { installDir, todays });
}

function rewriteLegacyManagedNodeHookCommands(settings: Settings, runnerToken: string, opts?: RewriteOpts): boolean {
  if (!settings || !settings.hooks || !runnerToken) return false;
  if (!opts) opts = {};
  const platform = opts.platform || process.platform;
  const usePowerShell = usesPowerShellHookShell({ platform, runtime: opts.runtime });
  let changed = false;
  // #5850: the managed statusLine is a command like a hook. It is converted to the
  // shell-neutral PowerShell spelling on the PowerShell path, and back to the POSIX
  // chain when a PowerShell statusLine reaches a POSIX host (shared config root).
  const statusLine = (settings as { statusLine?: HookEntry }).statusLine;
  const statusLineGroups: HookGroup[] = statusLine && typeof statusLine.command === 'string'
    && (usePowerShell || POWERSHELL_STATUSLINE_COMMAND.test(statusLine.command))
    ? [{ hooks: [statusLine] }]
    : [];
  const toPowerShell = (h: HookEntry, scriptPath: string): string | null => {
    const today = todaysSpelling(scriptPath, opts);
    if (h === statusLine) return buildPowerShellStatusLineCommand(today ? today.scriptPath : scriptPath, opts);
    // A path PowerShell has no spelling for stays; every other one is written as the builders write it.
    if (powerShellScriptArg(scriptPath) === null) return null;
    const arg = powerShellScriptArg(today ? today.scriptPath : scriptPath, { literal: today !== null });
    return arg === null ? null : buildPowerShellHookCommand(arg, opts);
  };
  // The POSIX command for a script; in this install's hooks folder, in the spelling the builders write. A `$HOME` path
  // stays one: the portable decision reads it, and applySettingsJsonHooks then writes the install's form (writeTodaysCalls).
  const toPosix = (scriptPath: string, scriptToken: string | undefined): string | null => {
    const today = todaysSpelling(scriptPath, opts);
    return projectLegacySettingsHookCommand({
      runnerToken,
      scriptPath: today ? today.scriptPath : scriptPath,
      scriptToken: (today ? today.scriptToken : scriptToken) as string,
      runtime: opts.runtime || 'generic',
      platform,
    });
  };
  const assign = (h: HookEntry, command: string | null): void => {
    if (!command || h.command === command) return;
    h.command = command;
    if (h.shell === 'powershell' && !usePowerShell) delete h.shell;
    changed = true;
  };
  for (const entries of [...Object.values(settings.hooks), statusLineGroups]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) {
        if (!h || typeof h.command !== 'string') continue;
        if (Array.isArray(h.args) && h.args.length > 0) continue;
        // #7329: the question the move and the prune ask. A command that does more than call a GSD script
        // (`team-audit;node hooks/gsd-write-guard.js`) stays as written.
        if (gsdHookCallFile(h, { installDir: opts.installDir }) === null) continue;
        // #7539: a team's script, another install's and a path that cannot be resolved here keep their runner.
        if (opts.installDir && !isThisInstallsHook(h, opts.installDir, Boolean(opts.isGlobal))) continue;
        if (isGoneCall(h, opts.installDir, Boolean(opts.isGlobal))) continue;

        if (!usePowerShell && platform !== 'win32') {
          // #5850: a PowerShell entry on a POSIX host (a config root shared with
          // Windows) is a syntax error in bash; converge it back to the POSIX chain.
          const ps = parsePowerShellScript(h.command);
          if (ps) {
            if (!isManagedHookBasename(ps.scriptPath, { surface: 'settings-json' })) continue;
            assign(h, toPosix(ps.scriptPath, ps.scriptToken));
            continue;
          }
        }

        let trimmed = h.command.trim();
        // #7539: the `& ` older installers wrote is a syntax error in bash. On the PowerShell path it leads the runner.
        const called = !usePowerShell && /^&\s+/.test(trimmed);
        if (called || platform === 'win32') trimmed = trimmed.replace(/^&\s+/, '').trim();
        const anchored = anchoredOlderCall(trimmed, opts);
        const isShellScript = (gsdHookCallFile(h, { installDir: opts.installDir }) as string).endsWith('.sh');
        // A `.sh` call has no node runner to re-project.
        if (isShellScript) {
          const written = todaysShellCall(anchored, opts);
          if (written !== trimmed || called) {
            assign(h, written);
            continue;
          }
        }
        trimmed = anchored;
        if (usePowerShell) {
          // #5850: already the PowerShell runner: nothing to do. A POSIX chain
          // (or a legacy bare/foreign-node entry) is re-projected below.
          if (POWERSHELL_RUNNER_COMMAND.test(trimmed) || POWERSHELL_STATUSLINE_COMMAND.test(trimmed)) continue;
          const chain = trimmed.match(/^"\$\(for n in [\s\S]*?printf '%s' "\$n" && break; done\)"\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/);
          if (chain) {
            const chainScript = chain[1] || chain[2] || chain[3] || '';
            if (!isManagedHookBasename(chainScript, { surface: 'settings-json' })) continue;
            assign(h, toPowerShell(h, chainScript));
            continue;
          }
          // The #3662 bash resolver shape needs bash too; its script is a plain
          // or `$HOME`-relative path, both spelled for PowerShell.
          const resolver = trimmed.match(/^(?:"[^"]*bash(?:\.exe)?"|bash)\s+"[^"]*gsd-node-runner\.sh"\s+"[^"]*"\s+(?:"([^"]+)"|(\S+))\s*$/);
          if (resolver) {
            const resolverScript = resolver[1] || resolver[2] || '';
            if (!isManagedHookBasename(resolverScript, { surface: 'settings-json' })) continue;
            assign(h, toPowerShell(h, resolverScript));
            continue;
          }
        }
        if (CHAIN_RUNNER_COMMAND.test(trimmed) || RESOLVER_RUNNER_COMMAND.test(trimmed) || POWERSHELL_RUNNER_COMMAND.test(trimmed)) continue;

        const m = trimmed.match(/^node\s+("([^"]+)"|'([^']+)'|(\S+))\s*$/) ||
                  trimmed.match(/^("([^"]+)"|'([^']+)'|(\S+))\s+("([^"]+)"|'([^']+)'|(\S+))\s*$/);
        if (!m) continue;

        let scriptToken: string, scriptPath: string;
        if (/^node\s+/.test(trimmed)) {
          scriptToken = quotedVariableToken(m[1]);
          scriptPath = m[2] || m[3] || m[4] || '';
        } else {
          const runner = m[2] || m[3] || m[4] || '';
          if (substitutes(runner) || !LEGACY_NODE_RUNNER.test(runner.replace(/\\/g, '/'))) continue;
          // #3662: the pre-fix two-token shape baked an absolute node path at
          // install time. A foreign-but-stable runner (valid in the
          // environment that wrote it, absent here) used to be SKIPPED — the
          // exact mechanism behind the mixed state where no environment can
          // run all hooks. Every two-token node entry now re-projects onto
          // the runtime-resolving runner, whatever environment baked it.
          scriptToken = quotedVariableToken(m[5]);
          scriptPath = m[6] || m[7] || m[8] || '';
        }

        if (!isManagedHookBasename(scriptPath, { surface: 'settings-json' })) continue;

        if (usePowerShell) {
          assign(h, toPowerShell(h, scriptPath));
          continue;
        }

        assign(h, toPosix(scriptPath, scriptToken));
      }
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Shared: reconcileManagedShellHookCommands (#3329)
// ---------------------------------------------------------------------------

/**
 * Rewrite already-registered managed `.sh` hook `command` strings to the shape
 * the current installer would generate (#3329).
 *
 * applySettingsJsonHooks registers the four `.sh` managed hooks only-if-absent,
 * so an entry registered by an older installer keeps its old command forever —
 * `/gsd-update` (which re-invokes the installer) never re-derived it. On
 * Claude/win32 that left the pre-#580/#3393 bash-runner-prefixed commands
 * (`bash "<script>.sh"`, `"<git>/bash.exe" "<script>.sh"`) in place, spawning a
 * nested bash on every hook fire. The #2979 rewriter above cannot help: it is
 * Node-only by design (its basename gate contains only `.js` filenames).
 *
 * Scoping / safety:
 * - Inert unless `shellHookOmitsBashRunner({ platform, runtime, isShellHook:
 *   true })` — the exact combination whose correct command shape changed. Where
 *   the bash runner is still correct (non-Windows, non-claude), nothing is
 *   rewritten, so the reconcile cannot churn unrelated installs.
 * - Only entries whose parsed script token's basename exactly equals one of the
 *   expected managed `.sh` filenames are touched. A user hook would have to
 *   live at a path ending in exactly `gsd-session-state.sh` etc. — i.e. the
 *   GSD-installed file — to match. Extra-token commands (env prefixes, extra
 *   args) and args-form launcher entries (#976) never match the strict
 *   `[runner ]<script>` two-token shape and are left alone.
 * - A null/empty expected command disables rewriting for that hook (a
 *   bash-runner-unavailable install must not have its entry nulled).
 *
 * @param settings settings.json-shaped object; mutated in place
 * @param expected map of managed `.sh` filename → the command this install
 *   would register today (from buildHookCommand / buildLocalShellHookCommand)
 * @param opts platform/runtime override (default: current process)
 * @returns true when any command was rewritten
 */
function reconcileManagedShellHookCommands(
  settings: Settings,
  expected: Record<string, string | null | undefined>,
  opts?: RewriteOpts
): boolean {
  if (!settings || !settings.hooks || !expected) return false;
  if (!opts) opts = {};
  const platform = opts.platform || process.platform;
  const runtime = opts.runtime || 'generic';
  if (!shellHookOmitsBashRunner({ platform, runtime, isShellHook: true })) return false;

  const expectedByBasename = new Map<string, string>();
  for (const [hookFile, command] of Object.entries(expected)) {
    if (typeof command === 'string' && command.length > 0) {
      expectedByBasename.set(hookFile, command);
    }
  }
  if (expectedByBasename.size === 0) return false;

  let changed = false;
  for (const entries of Object.values(settings.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of [...entries]) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      for (const h of [...entry.hooks]) {
        if (!h || typeof h.command !== 'string') continue;
        if (Array.isArray(h.args) && h.args.length > 0) continue;
        let trimmed = h.command.trim();
        const hadPowerShellCallOperator = platform === 'win32' && /^&\s+/.test(trimmed);
        if (hadPowerShellCallOperator) {
          trimmed = trimmed.replace(/^&\s+/, '').trim();
        }
        // #7329: a call of a GSD script and nothing more, the question the move and the prune ask.
        if (gsdHookCallFile(h, { installDir: opts.installDir }) === null) continue;
        // #7539: a script of another folder stays as written: it is that install's, or the user's.
        if (opts.installDir && !isThisInstallsHook(h, opts.installDir, Boolean(opts.isGlobal))) continue;
        if (isGoneCall(h, opts.installDir, Boolean(opts.isGlobal))) continue;
        // Strict `[runner ]<script>` shape: an optional single runner token
        // (bare, 'single-quoted', or "double-quoted") followed by the script
        // token. Anything else (env prefixes, extra flags, pipelines) does not
        // match and is left untouched.
        const m = trimmed.match(/^(?:(?:"([^"]+)"|'([^']+)'|(\S+))\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/);
        if (!m) continue;
        // #7329: the runner, when there is one, is bash. `cat <script>` is a command of the user's own.
        const runner = m[1] || m[2] || m[3];
        if (runner !== undefined && (substitutes(runner) || !LEGACY_BASH_RUNNER.test(shellCmdProjection.posixNormalize(runner)))) continue;
        const scriptToken = m[4] || m[5] || m[6] || '';
        if (!scriptToken) continue;
        const basename = shellCmdProjection.posixNormalize(scriptToken).split('/').pop() || '';
        const expectedCommand = expectedByBasename.get(basename);
        if (!expectedCommand) continue;
        if (h.command === expectedCommand) continue;

        // Never two equal commands of GSD's on one event and matcher: the one that is there stands for this one.
        const matcher = keyOf((entry as { matcher?: unknown }).matcher);
        const groups = entries as unknown as { matcher?: unknown; hooks: HookEntry[] }[];
        const twin = groups.filter((e) => e && Array.isArray(e.hooks) && keyOf(e.matcher) === matcher)
          .flatMap((e) => e.hooks)
          .find((other) => other && other !== h && other.command === expectedCommand);
        if (!twin) {
          h.command = expectedCommand;
          if (h.shell === 'powershell' && !isPowerShellRunnerCommand(expectedCommand)) delete h.shell;
        } else if (!runsEveryTime(twin)) {
          continue; // a conditional twin does not replace it, so it stays as written
        } else {
          if (typeof h.timeout === 'number' && typeof twin.timeout === 'number' && h.timeout > twin.timeout) twin.timeout = h.timeout;
          entry.hooks.splice(entry.hooks.indexOf(h), 1);
          if (entry.hooks.length === 0) entries.splice(entries.indexOf(entry), 1);
        }
        changed = true;
      }
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Codex TOML hook block builder
// ---------------------------------------------------------------------------

interface BuildCodexHookBlockOpts {
  absoluteRunner?: string | null;
  eol?: string;
  platform?: string;
}

function buildCodexHookBlock(targetDir: string, opts?: BuildCodexHookBlockOpts): string | null {
  const absoluteRunner = opts && opts.absoluteRunner;
  if (!absoluteRunner) return null;
  const eol = (opts && opts.eol) || '\n';
  const platform = (opts && opts.platform) || process.platform;
  const updateCheckScript = path.resolve(targetDir, 'hooks', 'gsd-check-update.js');
  const commandValue = projectCodexHookTomlCommand({
    absoluteRunner,
    scriptPath: updateCheckScript,
    platform,
  });
  return `${eol}# GSD Hooks${eol}` +
    `[[hooks.SessionStart]]${eol}` +
    `${eol}` +
    `[[hooks.SessionStart.hooks]]${eol}` +
    `type = "command"${eol}` +
    `command = "${commandValue}"${eol}`;
}

// ---------------------------------------------------------------------------
// Codex TOML legacy-hook rewriter
// ---------------------------------------------------------------------------

interface RewriteLegacyResult {
  content: string;
  changed: boolean;
}

// #7539: deliberately not limited to this install's hooks: no installer path calls this.
function rewriteLegacyCodexHookBlock(content: string, absoluteRunner: string | null, opts?: { platform?: string }): RewriteLegacyResult {
  if (!content || !absoluteRunner) return { content, changed: false };
  const platform = (opts && opts.platform) || process.platform;
  let changed = false;
  const updated = content.replace(
    /^(command\s*=\s*")node\s+((?:\\"[^"]+\\"|\S+))("\s*)$/gm,
    (full: string, prefix: string, scriptToken: string, suffix: string) => {
      const quoted = scriptToken.match(/^\\"([\s\S]+)\\"$/);
      let scriptPath = scriptToken;
      if (quoted) {
        try {
          scriptPath = String(parseTomlValue(`"${quoted[1]}"`, 0).value);
        } catch {
          scriptPath = quoted[1];
        }
      }
      if (!isManagedHookBasename(scriptPath, { surface: 'codex-toml' })) return full;
      const desiredCommand = projectCodexHookTomlCommand({
        absoluteRunner,
        scriptPath,
        platform,
      });
      const currentCommand = `${prefix}${scriptToken}${suffix}`.replace(/^(command\s*=\s*")|("\s*)$/g, '');
      if (currentCommand === desiredCommand) return full;
      changed = true;
      return `${prefix}${desiredCommand}${suffix}`;
    },
  );
  return { content: updated, changed };
}

// ---------------------------------------------------------------------------
// Codex hooks.json: reconcileCodexHooksJsonEvent
// ---------------------------------------------------------------------------

interface ReconcileCodexOpts {
  managedCommand?: string | null;
  commandWindows?: string | null;
  matcher?: string | null;
  timeout?: number | null;
}

interface ReconcileResult {
  changed: boolean;
  wrote: boolean;
  path: string;
  configuredEntrypoints?: ConfiguredEntrypoint[];
}

/**
 * Lazily require install-engine.cjs's `hasExistingSymlinkBetween` /
 * `isSymlinkedDestOptIn` — mirrors user-artifact-staging.cts's
 * `_installEngineSymlinkGuard` (same call-time-require rationale: avoid a
 * static circular require between install-engine.cts and this module).
 */
interface InstallEngineSymlinkGuard {
  hasExistingSymlinkBetween: (root: string, fullPath: string, options?: { allowOptInFollow?: boolean }) => boolean;
  isSymlinkedDestOptIn: () => boolean;
}

function _installEngineSymlinkGuard(): InstallEngineSymlinkGuard {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
  const mod: InstallEngineSymlinkGuard = require('./install-engine.cjs');
  return mod;
}

// #5940: typed codes for the two refusals below, so callers and tests branch on the code, not the message.
const CODEX_HOOKS_JSON_SYMLINK_REFUSAL = Object.freeze({
  REFUSED: 'codex_hooks_json_symlink_refused',
  DANGLING: 'codex_hooks_json_symlink_dangling',
} as const);

// #7671: typed code for a hooks.json whose valid JSON holds a shape GSD cannot read in full
// (a top-level value that is not an object, a "hooks" value that is not an object, or a GSD
// event that is not a list). The plans below used to coerce each of those to an empty
// object/table/list and write the coercion over the user's file, losing content silently.
const HOOKS_JSON_SHAPE_REFUSAL = Object.freeze({
  UNRECOGNIZED: 'hooks_json_unrecognized_shape',
} as const);

function isJsonObjectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * #7671: why a parsed hooks.json cannot be rewritten without losing content GSD did not
 * write, or null when it can. `prefix` names the file the way the surrounding refusals do
 * (`Cursor hooks.json at "<path>"`, `hooks.json at "<path>"`). A managed event is checked
 * in the nested "hooks" table and, where the legacy top-level form is read, at the top
 * level too; events GSD does not manage are never a reason to refuse.
 */
function hooksJsonShapeError(
  prefix: string,
  parsed: unknown,
  managedEvents: readonly string[],
  checkTopLevelEvents: boolean,
): string | null {
  if (!isJsonObjectValue(parsed)) {
    return `${prefix} does not hold a JSON object — refusing to change it, so no content is lost. Fix the file (or remove it), then re-run.`;
  }
  if ('hooks' in parsed && !isJsonObjectValue(parsed['hooks'])) {
    return `${prefix} holds a "hooks" value that is not a JSON object — refusing to change it, so no content is lost. Fix the file (or remove it), then re-run.`;
  }
  const tables: Record<string, unknown>[] = [];
  if (isJsonObjectValue(parsed['hooks'])) tables.push(parsed['hooks']);
  if (checkTopLevelEvents) tables.push(parsed);
  for (const table of tables) {
    for (const event of managedEvents) {
      if (event in table && !Array.isArray(table[event])) {
        return `${prefix} holds its "${event}" event in a form that is not a list — refusing to change it, so no content is lost. Fix the file (or remove it), then re-run.`;
      }
    }
  }
  return null;
}

function assertHooksJsonShape(
  prefix: string,
  parsed: unknown,
  managedEvents: readonly string[],
  checkTopLevelEvents: boolean,
): void {
  const shapeError = hooksJsonShapeError(prefix, parsed, managedEvents, checkTopLevelEvents);
  if (shapeError !== null) {
    throw Object.assign(new Error(shapeError), { code: HOOKS_JSON_SHAPE_REFUSAL.UNRECOGNIZED });
  }
}

/**
 * #7671: whether a hooks.json left behind by a removal still holds content that is not
 * GSD's. The removals delete the file only when this is false: every top-level key is one
 * GSD/Cursor itself writes (`allowedTopLevelKeys`) and no event key remains (the plans
 * delete the managed events they empty, so any event key left is the user's). Anything
 * unclassifiable counts as content, so the file is kept. Cursor's own "version" is passed
 * as allowed: GSD writes it, so it alone is not the user's content.
 */
function hooksJsonHasUserContent(parsed: unknown, allowedTopLevelKeys: readonly string[]): boolean {
  if (!isJsonObjectValue(parsed)) return true;
  if (Object.keys(parsed).some((key) => !allowedTopLevelKeys.includes(key))) return true;
  const hookTable = parsed['hooks'];
  return isJsonObjectValue(hookTable) && Object.keys(hookTable).length > 0;
}

// Shared by install preflight and the hooks writer; resolving never writes.
function resolveCodexHooksJsonDestination(targetDir: string): string {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  // #2586 Major 2: every Codex hooks.json writer funnels through this one
  // function, and atomicWriteFileSync's final step is a rename(2) onto
  // `hooksJsonPath` — which, when that path is a symlink, REPLACES the
  // symlink with a plain file rather than writing through it. Refuse (with
  // the same GSD_ALLOW_SYMLINKED_DEST opt-in every other install call site
  // honors) before reading or writing, so a symlinked hooks.json is neither
  // silently destroyed nor left the caller no escape hatch.
  // #5940: the leaf is classified with lstat, never existsSync. existsSync
  // follows a link, so a dangling hooks.json symlink read as absent, skipped
  // this guard, and the rename replaced the link with a regular file.
  const symlinkGuard = _installEngineSymlinkGuard();
  // The path this function actually reads/writes. Defaults to the nominal
  // hooks.json path; reassigned below to the symlink's real target when the
  // opt-in is active, so the write lands on the file the user's symlink
  // points at instead of clobbering the symlink itself (see note below).
  let effectiveHooksJsonPath = hooksJsonPath;
  let leafIsSymlink = false;
  try {
    leafIsSymlink = fs.lstatSync(hooksJsonPath).isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (leafIsSymlink) {
    // Read the target before the existence check: a link removed or replaced
    // in between must still surface the typed code, not a raw ENOENT/EINVAL.
    let linkTarget = '(unreadable)';
    try {
      linkTarget = fs.readlinkSync(hooksJsonPath);
    } catch {
      // keep the placeholder; the existence check below decides the outcome
    }
    if (!fs.existsSync(hooksJsonPath)) {
      throw Object.assign(
        new Error(
          `hooks.json at "${hooksJsonPath}" is a symlink to "${linkTarget}", which does not exist — ` +
            'refusing to replace the link or write through it, so nothing was written.',
        ),
        { code: CODEX_HOOKS_JSON_SYMLINK_REFUSAL.DANGLING },
      );
    }
    if (
      symlinkGuard.hasExistingSymlinkBetween(targetDir, hooksJsonPath, {
        allowOptInFollow: symlinkGuard.isSymlinkedDestOptIn(),
      })
    ) {
      throw Object.assign(
        new Error(
          `hooks.json at "${hooksJsonPath}" contains a symlink the install root "${targetDir}" does not trust — ` +
            'refusing to read or write it. If this is an intentional user-owned symlink layout, re-run with ' +
            'GSD_ALLOW_SYMLINKED_DEST=1.',
        ),
        { code: CODEX_HOOKS_JSON_SYMLINK_REFUSAL.REFUSED },
      );
    }
    // hasExistingSymlinkBetween returned false only because the opt-in is
    // active (a symlinked leaf always trips it otherwise) — so this IS a
    // symlink and we are cleared to follow it. atomicWriteFileSync's final
    // step is a rename(2) onto its target, which REPLACES an existing
    // symlink at that path rather than writing through it; resolving to the
    // real path here makes the read AND the write operate on the symlink's
    // target, leaving the symlink itself untouched, matching what "follow"
    // is supposed to mean.
    effectiveHooksJsonPath = fs.realpathSync(hooksJsonPath);
  }
  return effectiveHooksJsonPath;
}

type CodexHooksJsonRead =
  | { ok: true; raw: string; parsed: Record<string, unknown> }
  | { ok: false; error: string; stage: 'read'; code: string }
  | { ok: false; error: string; stage: 'parse' };

/**
 * #5953: the one reader of a Codex hooks.json, shared by the strip (planCodexHooksJsonEvent) and
 * the uninstall preflight (codexHooksJsonRemovalRefusal) so they cannot disagree on what is
 * unparseable. Never throws: a read failure carries the raw fs message and code, a parse failure the
 * "hooks.json parse failed" message; blank content parses to {}. A parse message quotes the file,
 * so the preflight prints its own instead.
 */
function readCodexHooksJson(filePath: string): CodexHooksJsonRead {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, error: (err as Error).message, stage: 'read', code: String((err as NodeJS.ErrnoException).code) };
  }
  if (!raw.trim()) return { ok: true, raw, parsed: {} };
  try {
    return { ok: true, raw, parsed: JSON.parse(raw) as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `hooks.json parse failed: ${err && (err as Error).message ? (err as Error).message : String(err)}`, stage: 'parse' };
  }
}

interface CodexHooksJsonPlan {
  destination: string;
  nextContent: string;
  changed: boolean;
  shouldWrite: boolean;
}

/**
 * Decide what reconcileCodexHooksJsonEvent would do to hooks.json without writing it, so the
 * uninstall preflight (#5953) asks the writer's own code whether a removal changes the file.
 */
function planCodexHooksJsonEvent(targetDir: string, eventName: string, opts: ReconcileCodexOpts = {}): CodexHooksJsonPlan {
  const managedCommand = typeof opts.managedCommand === 'string' ? opts.managedCommand : null;
  const commandWindows = typeof opts.commandWindows === 'string' ? opts.commandWindows : null;
  const matcher = typeof opts.matcher === 'string' ? opts.matcher : undefined;
  const timeout = typeof opts.timeout === 'number' ? opts.timeout : undefined;
  const effectiveHooksJsonPath = resolveCodexHooksJsonDestination(targetDir);
  let parsed: Record<string, unknown> = {};
  let currentContent: string | null = null;
  if (fs.existsSync(effectiveHooksJsonPath)) {
    const read = readCodexHooksJson(effectiveHooksJsonPath);
    if (!read.ok) throw new Error(read.error);
    currentContent = read.raw;
    parsed = read.parsed;
  }
  // #7671: refuse a shape GSD cannot read in full instead of coercing it to {} / an empty
  // table / an empty list and writing the coercion over the user's content. The defensive
  // coercion after the assert only ever sees the {} of an absent or blank file.
  assertHooksJsonShape(
    `hooks.json at "${path.join(targetDir, 'hooks.json')}"`,
    parsed,
    [eventName],
    true,
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};

  const usesNestedHooksObject =
    parsed['hooks'] && typeof parsed['hooks'] === 'object' && !Array.isArray(parsed['hooks']);
  // #1348: canonicalize every write to the nested { hooks: { <Event>: [...] } }
  // shape. Lift ANY top-level event array (legacy, empty, OR mixed nested+top-level)
  // into the nested table — merging when the same event exists in both — so
  // user/legacy entries are preserved under `hooks` and no stray top-level event
  // key survives (Codex deny_unknown_fields rejects them). Mirrors reconcileCursorHooksJson.
  const hookTable: Record<string, unknown> = usesNestedHooksObject
    ? (parsed['hooks'] as Record<string, unknown>)
    : {};
  for (const key of Object.keys(parsed)) {
    if (key === 'hooks') continue;
    if (Array.isArray(parsed[key])) {
      const lifted = parsed[key] as unknown[];
      const existing = Array.isArray(hookTable[key]) ? (hookTable[key] as unknown[]) : [];
      hookTable[key] = [...lifted, ...existing];
      delete parsed[key];
    }
  }
  parsed['hooks'] = hookTable;
  const eventEntries = Array.isArray(hookTable[eventName]) ? (hookTable[eventName] as unknown[]) : [];
  // Minor 5 (#2586 review): an event key the user already had, already
  // holding an empty array, must survive removal as an empty array — not be
  // deleted outright. Deleting is only correct when OUR removal is what
  // emptied a previously non-empty array. Tracked before the loop below can
  // mutate anything.
  const wasArrayEmpty = Array.isArray(hookTable[eventName]) && eventEntries.length === 0;

  let removedLegacy = false;
  const sanitizedEntries: unknown[] = [];
  for (const entry of eventEntries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const entryObj = entry as Record<string, unknown>;
    const originalHooks = Array.isArray(entryObj['hooks']) ? (entryObj['hooks'] as unknown[]) : [];
    if (originalHooks.length === 0) {
      sanitizedEntries.push(entry);
      continue;
    }
    // #7539: deliberately narrower than isThisInstallsHook: `configDir` takes only a call whose path lies in this
    // install's hooks folder, so another folder's script, dead or not, and an unreadable path always stay.
    const keptHooks = originalHooks.filter((hook) => {
      const cmd = hook && typeof hook === 'object' ? (hook as Record<string, unknown>)['command'] : null;
      const managed = isManagedHookCommand(cmd as string | null | undefined, {
        surface: 'codex-hooks-json',
        includeLegacyAliases: true,
        configDir: targetDir,
        args: (hook as { args?: unknown[] } | null)?.args,
      });
      if (managed) removedLegacy = true;
      return !managed;
    });
    if (keptHooks.length === 0) continue;
    const nextEntry = { ...entryObj, hooks: keptHooks };
    sanitizedEntries.push(nextEntry);
  }

  if (managedCommand) {
    const hookEntry: Record<string, unknown> = { type: 'command', command: managedCommand };
    if (commandWindows) hookEntry['commandWindows'] = commandWindows;
    if (timeout !== undefined) hookEntry['timeout'] = timeout;
    const newEntry: Record<string, unknown> = { hooks: [hookEntry] };
    if (matcher !== undefined) newEntry['matcher'] = matcher;
    sanitizedEntries.push(newEntry);
  }

  if (sanitizedEntries.length > 0) {
    hookTable[eventName] = sanitizedEntries;
  } else if (wasArrayEmpty) {
    // Nothing of ours was ever here to remove — preserve the user's own
    // empty array exactly as found (Minor 5).
    hookTable[eventName] = [];
  } else {
    delete hookTable[eventName];
  }

  // Avoid writing an empty `{ "hooks": {} }` artifact (e.g. removal on an absent
  // file): collapse an empty hook table back to `{}` so the existing
  // shouldWrite/no-write-on-empty behavior is preserved.
  if (Object.keys(hookTable).length === 0) delete parsed['hooks'];

  const nextContent = `${JSON.stringify(parsed, null, 2)}\n`;
  // A removal that found no managed hook leaves the file as it is: reformatting a user's file
  // is not a removal, and it would make uninstall need write access for nothing (#5953).
  const changed = (managedCommand !== null || removedLegacy) && currentContent !== nextContent;
  const shouldWrite = changed && (currentContent !== null || Object.keys(parsed).length > 0);

  return { destination: effectiveHooksJsonPath, nextContent, changed, shouldWrite };
}

function reconcileCodexHooksJsonEvent(targetDir: string, eventName: string, opts: ReconcileCodexOpts = {}): ReconcileResult {
  const { destination, nextContent, changed, shouldWrite } = planCodexHooksJsonEvent(targetDir, eventName, opts);
  if (shouldWrite) {
    atomicWriteFileSync(destination, nextContent, 'utf8');
  }

  return { changed, wrote: shouldWrite, path: path.join(targetDir, 'hooks.json') };
}

// ---------------------------------------------------------------------------
// reconcileCodexHooksJsonSessionStart
// ---------------------------------------------------------------------------

interface ReconcileSessionStartOpts {
  managedCommand?: string | null;
  commandWindows?: string | null;
}

function reconcileCodexHooksJsonSessionStart(targetDir: string, opts: ReconcileSessionStartOpts = {}): ReconcileResult {
  return reconcileCodexHooksJsonEvent(targetDir, 'SessionStart', opts);
}

// ---------------------------------------------------------------------------
// buildCodexHookWindowsShimIR
// ---------------------------------------------------------------------------

interface ShimIR {
  invocation: { interpreter: string; target: string };
  cmdPath: string;
  hookCommand: string;
  eol: { cmd: string };
  passthroughArgs: boolean;
  render: { cmd: () => string };
}

function parseAbsoluteRunnerToken(absoluteRunnerToken: string): string {
  try {
    return JSON.parse(absoluteRunnerToken) as string;
  } catch {
    return absoluteRunnerToken;
  }
}

function buildCodexHookWindowsShimIR(scriptAbsPath: string, absoluteRunnerToken: string | null): ShimIR | null {
  if (!absoluteRunnerToken) return null;
  const interpreter = parseAbsoluteRunnerToken(absoluteRunnerToken);
  const targetAbs = shellCmdProjection.posixNormalize(scriptAbsPath);
  const scriptQuoted = JSON.stringify(targetAbs);
  const cmdPath = scriptAbsPath.replace(/\.js$/, '.cmd');
  const hookCommand = JSON.stringify(shellCmdProjection.posixNormalize(cmdPath));
  // #4838: node is resolved when the hook fires. The install-time path dies when a
  // version manager (WinGet) removes the versioned directory on upgrade, and a
  // shim that only knew that path failed silently until the installer re-ran.
  // Order: explicit GSD_NODE_PATH; the install-time path while it still exists
  // (keeps the #3662 minimal-PATH guarantee); node.exe on PATH. `where $PATH:`
  // searches PATH only, never the current directory, so repo content cannot
  // become the runner. `%` is doubled so cmd.exe cannot expand a variable out
  // of an install path.
  const bakedBat = JSON.stringify(interpreter).slice(1, -1).replace(/%/g, '%%');
  const scriptBat = scriptQuoted.replace(/%/g, '%%');
  return {
    invocation: { interpreter, target: scriptAbsPath },
    cmdPath,
    hookCommand,
    eol: { cmd: '\r\n' },
    passthroughArgs: true,
    render: {
      cmd: () => [
        '@ECHO OFF',
        '@SETLOCAL',
        '@SET "GSD_NODE="',
        '@IF DEFINED GSD_NODE_PATH IF EXIST "%GSD_NODE_PATH%" SET "GSD_NODE=%GSD_NODE_PATH%"',
        `@IF NOT DEFINED GSD_NODE IF EXIST "${bakedBat}" SET "GSD_NODE=${bakedBat}"`,
        '@IF NOT DEFINED GSD_NODE FOR /F "delims=" %%N IN (\'where $PATH:node.exe 2^>NUL\') DO @IF NOT DEFINED GSD_NODE SET "GSD_NODE=%%N"',
        `@"%GSD_NODE%" ${scriptBat} %*`,
        '',
      ].join('\r\n'),
    },
  };
}

// ---------------------------------------------------------------------------
// ensureCodexHooksJsonSessionStart
// ---------------------------------------------------------------------------

interface EnsureCodexSessionStartOpts {
  absoluteRunner?: string | null;
  platform?: NodeJS.Platform;
}

function ensureCodexHooksJsonSessionStart(targetDir: string, opts: EnsureCodexSessionStartOpts = {}): ReconcileResult {
  const platform = opts.platform || process.platform;
  const absoluteRunner = opts.absoluteRunner || null;
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!absoluteRunner) return { changed: false, wrote: false, path: hooksJsonPath };

  const scriptPath = shellCmdProjection.posixNormalize(path.resolve(targetDir, 'hooks', 'gsd-check-update.js'));
  const cmdShimPath = scriptPath.replace(/\.js$/, '.cmd');
  const configuredEntrypoints: ConfiguredEntrypoint[] = [];
  let managedCommand: string | undefined;

  if (platform === 'win32') {
    const shimIR = buildCodexHookWindowsShimIR(scriptPath, absoluteRunner);
    if (!shimIR) return { changed: false, wrote: false, path: hooksJsonPath };
    try {
      atomicWriteFileSync(shimIR.cmdPath, shimIR.render.cmd(), 'utf8');
    } catch (shimWriteErr) {
      const reason = shimWriteErr && (shimWriteErr as Error).message ? (shimWriteErr as Error).message : String(shimWriteErr);
      console.warn(
        `  ${yellow}⚠${reset}  Codex Windows hook NOT installed — .cmd shim write failed: ${reason}. ` +
          `Fix the write error (permissions? disk full?) and re-run the installer. ` +
          `Do NOT use the legacy node.exe command path — it triggers the #3426 bash.exe POSIX-exec failure.`,
      );
      return { changed: false, wrote: false, path: hooksJsonPath };
    }
    managedCommand = shimIR.hookCommand;
    configuredEntrypoints.push(
      { runtime: 'codex', configPath: hooksJsonPath, scriptPath: shimIR.cmdPath, platform, selfExecutable: true },
      { runtime: 'codex', configPath: hooksJsonPath, scriptPath, interpreterCandidates: [parseAbsoluteRunnerToken(absoluteRunner)], platform },
    );
  } else {
    managedCommand = projectManagedHookCommand({
      absoluteRunner,
      scriptPath,
      runtime: 'codex',
      platform,
    }) ?? undefined;
    if (managedCommand) {
      configuredEntrypoints.push({
        runtime: 'codex',
        configPath: hooksJsonPath,
        scriptPath,
        interpreterCandidates: [parseAbsoluteRunnerToken(absoluteRunner)],
        platform,
      });
    }
  }

  if (!managedCommand) return { changed: false, wrote: false, path: hooksJsonPath };
  const commandWindows = platform === 'win32'
    ? JSON.stringify(shellCmdProjection.posixNormalize(cmdShimPath))
    : undefined;
  const result = reconcileCodexHooksJsonSessionStart(targetDir, { managedCommand, commandWindows });
  return { ...result, configuredEntrypoints };
}

// ---------------------------------------------------------------------------
// ensureCodexHooksJsonEvent
// ---------------------------------------------------------------------------

interface EnsureCodexEventOpts {
  absoluteRunner?: string | null;
  platform?: NodeJS.Platform;
}

function ensureCodexHooksJsonEvent(targetDir: string, eventName: string, opts: EnsureCodexEventOpts = {}): ReconcileResult {
  const platform = opts.platform || process.platform;
  const absoluteRunner = opts.absoluteRunner || null;
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!absoluteRunner) return { changed: false, wrote: false, path: hooksJsonPath };

  const scriptPath = shellCmdProjection.posixNormalize(path.resolve(targetDir, 'hooks', 'gsd-context-monitor.js'));

  let managedCommand: string | undefined;
  if (platform === 'win32') {
    const shimIR = buildCodexHookWindowsShimIR(scriptPath, absoluteRunner);
    if (!shimIR) return { changed: false, wrote: false, path: hooksJsonPath };
    try {
      atomicWriteFileSync(shimIR.cmdPath, shimIR.render.cmd(), 'utf8');
    } catch (shimWriteErr) {
      const reason = shimWriteErr && (shimWriteErr as Error).message ? (shimWriteErr as Error).message : String(shimWriteErr);
      console.warn(
        `  ${yellow}⚠${reset}  Codex Windows hook NOT installed — .cmd shim write failed for ${eventName}: ${reason}. ` +
          `Fix the write error (permissions? disk full?) and re-run the installer.`,
      );
      return { changed: false, wrote: false, path: hooksJsonPath };
    }
    managedCommand = shimIR.hookCommand;
  } else {
    managedCommand = projectManagedHookCommand({
      absoluteRunner,
      scriptPath,
      runtime: 'codex',
      platform,
    }) ?? undefined;
  }

  if (!managedCommand) return { changed: false, wrote: false, path: hooksJsonPath };
  return reconcileCodexHooksJsonEvent(targetDir, eventName, { managedCommand, timeout: 10 });
}

// ---------------------------------------------------------------------------
// removeCodexHooksJsonEvent / removeCodexHooksJsonSessionStart
// ---------------------------------------------------------------------------

function removeCodexHooksJsonEvent(targetDir: string, eventName: string): ReconcileResult {
  return reconcileCodexHooksJsonEvent(targetDir, eventName, { managedCommand: null });
}

function removeCodexHooksJsonSessionStart(targetDir: string): ReconcileResult {
  return reconcileCodexHooksJsonSessionStart(targetDir, { managedCommand: null });
}

// ---------------------------------------------------------------------------
// #2586: cleanupOrphanedCodexContextMonitorScript
// ---------------------------------------------------------------------------

interface CleanupCodexContextMonitorResult {
  /** Absolute paths of files actually deleted this call. */
  deleted: string[];
  /** {path, reason} for a file that could NOT be deleted (still present). */
  warnings: { path: string; reason: string }[];
  /** True if a surviving hooks.json registration still references the
   *  script (or its .cmd shim) — in which case nothing was deleted. */
  stillReferenced: boolean;
}

// Literal, version-stable markers every shipped gsd-context-monitor.js
// carries. Stable across the {{GSD_VERSION}} and runtime-path substitutions
// the Codex copy step applies (#2586 design doc "Ownership check" — a raw
// content hash would differ per runtime/version by construction, so a marker
// check is used instead of manifest-membership, which has a bootstrap gap on
// the exact case that matters most: a pre-#2586 install's manifest never
// recorded this file at all).
const CODEX_CONTEXT_MONITOR_OWNERSHIP_MARKERS = [
  '#!/usr/bin/env node',
  '// gsd-hook-version:',
  '// Context Monitor - PostToolUse/AfterTool hook',
];

function isGsdOwnedCodexContextMonitorScript(filePath: string): boolean {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  // The .cmd shim (buildCodexHookWindowsShimIR) is a tiny generated batch
  // wrapper, not the JS file itself — it never carries the JS markers above,
  // so it gets its own narrower, still-specific signature: the exact
  // "@ECHO OFF" / "@SETLOCAL" preamble the shim generator emits, invoking a
  // script path that ends in gsd-context-monitor.js.
  if (filePath.endsWith('.cmd')) {
    return content.startsWith('@ECHO OFF') && content.includes('@SETLOCAL')
      && /gsd-context-monitor\.js/.test(content);
  }
  return CODEX_CONTEXT_MONITOR_OWNERSHIP_MARKERS.every((marker) => content.includes(marker));
}

/**
 * #7539: each event's groups in a Codex hooks.json, the nested `{ hooks: … }` shape or the older flat one, to say which
 * of the user's hooks name a GSD script. Empty for a file that is absent or cannot be read.
 */
function codexHooksJsonGroups(targetDir: string): [string, unknown[]][] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(targetDir, 'hooks.json'), 'utf8'));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const nested = (parsed as Record<string, unknown>)['hooks'];
  const table = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : parsed;
  return Object.entries(table as Record<string, unknown>)
    .flatMap(([event, entries]): [string, unknown[]][] => (Array.isArray(entries) ? [[event, entries as unknown[]]] : []));
}

/**
 * Scan every event in hooks.json for a surviving reference to the
 * context-monitor script or its Windows .cmd shim, by basename — not scoped
 * to CODEX_EXTENDED_HOOK_EVENTS, so a user who hand-registered it under an
 * unrelated event key is still detected as "referenced" and the script is
 * preserved.
 */
function hooksJsonReferencesCodexContextMonitor(targetDir: string): boolean {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) {
    // #5940: existsSync follows links, so a dangling hooks.json link reads as
    // absent here. Its contents are unknowable, so treat it as referenced and
    // never delete the script on that basis.
    try {
      return fs.lstatSync(hooksJsonPath).isSymbolicLink();
    } catch {
      return false;
    }
  }
  let raw: string;
  try {
    raw = fs.readFileSync(hooksJsonPath, 'utf8');
  } catch {
    return true; // unreadable — conservatively assume referenced, never delete
  }
  if (!raw.trim()) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true; // unparseable — conservatively assume referenced
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const hooks = (parsed as Record<string, unknown>)['hooks'];
  const table = hooks && typeof hooks === 'object' && !Array.isArray(hooks)
    ? (hooks as Record<string, unknown>)
    : (parsed as Record<string, unknown>);
  for (const key of Object.keys(table)) {
    const entries = table[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const entryHooks = (entry as Record<string, unknown>)['hooks'];
      const hookList = Array.isArray(entryHooks) ? entryHooks : [entry];
      for (const hook of hookList) {
        if (!hook || typeof hook !== 'object') continue;
        const values = [
          (hook as Record<string, unknown>)['command'],
          (hook as Record<string, unknown>)['commandWindows'],
        ];
        for (const value of values) {
          if (typeof value === 'string' && /gsd-context-monitor(\.js|\.cmd)?/.test(value)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * #2586 must-have #4/#8: after hooks.json registrations for
 * CODEX_EXTENDED_HOOK_EVENTS have been reconciled away (by the caller, via
 * removeCodexHooksJsonEvent), delete `hooks/gsd-context-monitor.js` and its
 * `.cmd` shim ONLY when (a) no surviving hooks.json registration under ANY
 * event still references either basename, and (b) the on-disk file carries
 * GSD's own ownership markers (a user's hand-edited or unrelated file at that
 * path is left alone). Each file is deleted independently — a failure
 * deleting one is reported as a warning and never rolls back the (already
 * safe, already-written) hooks.json deregistration the caller performed
 * first.
 */
function cleanupOrphanedCodexContextMonitorScript(targetDir: string): CleanupCodexContextMonitorResult {
  const result: CleanupCodexContextMonitorResult = { deleted: [], warnings: [], stillReferenced: false };
  if (hooksJsonReferencesCodexContextMonitor(targetDir)) {
    result.stillReferenced = true;
    return result;
  }
  const candidates = [
    path.join(targetDir, 'hooks', 'gsd-context-monitor.js'),
    path.join(targetDir, 'hooks', 'gsd-context-monitor.cmd'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (!isGsdOwnedCodexContextMonitorScript(candidate)) continue;
    try {
      fs.unlinkSync(candidate);
      result.deleted.push(candidate);
    } catch (err) {
      result.warnings.push({
        path: candidate,
        reason: err && (err as Error).message ? (err as Error).message : String(err),
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Shared: buildHookCommand
// ---------------------------------------------------------------------------

interface BuildHookCommandOpts {
  /** #5850: the command is for settings.json `statusLine` (shell-neutral PowerShell spelling). */
  statusLine?: boolean;
  portableHooks?: boolean;
  platform?: string;
  runtime?: string;
  hookShell?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  existsSync?: (p: string) => boolean;
  configPath?: string;
  configuredEntrypoints?: ConfiguredEntrypoint[];
}

function configuredEntrypointsForHook(
  configDir: string,
  hookName: string,
  opts: BuildHookCommandOpts,
): ConfiguredEntrypoint[] {
  const platform = opts.platform || process.platform;
  const runtime = opts.runtime || 'generic';
  const configPath = opts.configPath || configDir;
  const target: ConfiguredEntrypoint = {
    runtime,
    configPath,
    scriptPath: path.join(configDir, 'hooks', hookName),
    platform,
  };
  const isShellHook = hookName.endsWith('.sh');

  if (shellHookOmitsBashRunner({ platform, runtime, isShellHook })) return [{ ...target, selfExecutable: true }];

  const bash = resolveBashExecutable(opts);
  if (isShellHook) {
    // An unresolved bash must still surface as an interpreterCandidates entry
    // (the sentinel token, same as the portableHooks runner below) so
    // validateConfiguredEntrypoints reports 'unresolved-interpreter' instead
    // of silently skipping the check because the field is absent.
    return [{ ...target, interpreterCandidates: [bash === null ? UNRESOLVED_BASH_SENTINEL : bash] }];
  }

  // #4249: check the SAME stable alias buildNodeRunnerChainToken bakes as its
  // first candidate (normalizeNodePath rewrites a version-manager shim like
  // fnm/nvm/mise/volta into its persistent path), not the raw, currently-
  // running process.execPath — which always trivially resolves regardless of
  // whether the alias actually baked into the persisted command still does.
  const nodeCandidates = [
    normalizeNodePath(opts.execPath || process.execPath, opts),
    'node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ].filter((candidate): candidate is string => Boolean(candidate));

  // #5850: the PowerShell runner needs no bash resolver, portable or not.
  if (!opts.portableHooks || usesPowerShellHookShell({ platform, runtime, hookShell: opts.hookShell })) {
    return [{ ...target, interpreterCandidates: nodeCandidates }];
  }

  const runner: ConfiguredEntrypoint = {
    runtime,
    configPath,
    scriptPath: path.join(configDir, 'hooks', NODE_RUNNER_RESOLVER_HOOK),
    interpreterCandidates: bash === null ? [UNRESOLVED_BASH_SENTINEL] : [bash],
    platform,
  };
  return [runner, { ...target, interpreterCandidates: nodeCandidates }];
}

function recordConfiguredHookCommand(
  command: string | null,
  configDir: string,
  hookName: string,
  opts: BuildHookCommandOpts,
): string | null {
  if (command && opts.configuredEntrypoints) {
    opts.configuredEntrypoints.push(
      ...configuredEntrypointsForHook(configDir, hookName, opts).map(entry => ({ ...entry, command })),
    );
  }
  return command;
}

// #5100: the two null-runner branches of buildHookCommand share this. No
// command was ever built, so track() (which needs one) cannot record the
// hook — push the entry directly instead, so the gate sees it rather than
// the hook going silently unregistered.
function recordUnresolvedBashEntrypoint(
  configDir: string,
  hookName: string,
  opts: BuildHookCommandOpts,
): void {
  if (opts.configuredEntrypoints) {
    opts.configuredEntrypoints.push(...configuredEntrypointsForHook(configDir, hookName, opts));
  }
}

// #7539: only this text, the node path apart, counts as GSD's (todaysCommands): a change to it doubles every row unless
// the rewrite learns the old text.
function buildHookCommand(configDir: string, hookName: string, opts?: BuildHookCommandOpts): string | null {
  if (!opts) opts = {};
  const platform = opts.platform || process.platform;
  const runtime = opts.runtime || 'generic';
  const hookShell = opts.hookShell;
  const isShellHook = hookName.endsWith('.sh');
  const track = (command: string | null): string | null =>
    recordConfiguredHookCommand(command, configDir, hookName, opts);

  if (shellHookOmitsBashRunner({ platform, runtime, isShellHook })) {
    if (opts.portableHooks) {
      const portableBaseDir = projectPortableHookBaseDir({
        configDir,
        homeDir: os.homedir(),
      });
      return track(JSON.stringify(`${portableBaseDir}/hooks/${hookName}`));
    }
    return track(JSON.stringify(shellCmdProjection.posixNormalize(configDir) + '/hooks/' + hookName));
  }

  // .sh hooks keep the pre-#3662 shape everywhere: the bash runner resolves
  // at install time like today, and `bash` itself is a PATH-stable binary
  // (the absolute Git-Bash discovery covers win32 — #580/#3393).
  if (isShellHook) {
    const runner = resolveBashRunner(opts);
    if (runner === null) {
      // #4249 (antigravity review): this early return skips `track()` below,
      // which needs a command that was never built — record the entry
      // directly so the gate can reject it.
      recordUnresolvedBashEntrypoint(configDir, hookName, opts);
      return null;
    }

    if (opts.portableHooks) {
      const portableBaseDir = projectPortableHookBaseDir({
        configDir,
        homeDir: os.homedir(),
      });
      return track(projectManagedHookCommand({
        absoluteRunner: runner,
        scriptPath: `${portableBaseDir}/hooks/${hookName}`,
        runtime: opts.runtime || 'generic',
        platform,
        hookShell,
      }));
    }

    const hooksPath = shellCmdProjection.posixNormalize(configDir) + '/hooks/' + hookName;
    return track(projectManagedHookCommand({
      absoluteRunner: runner,
      scriptPath: hooksPath,
      runtime,
      platform,
      hookShell,
    }));
  }

  // JS hooks (#3662): the node runner is resolved at hook-fire time, never
  // baked as a bare absolute path — an install-environment absolute path is
  // exactly what breaks with exit 127 when the config root is shared across
  // environments with different node layouts.

  // #5850: Claude on win32 always gets the PowerShell runner (owner ruling),
  // portable installs included: the `$HOME`-relative script path is spelled for
  // PowerShell and needs no bash resolver.
  if (usesPowerShellHookShell({ platform, runtime, hookShell })) {
    const scriptPath = opts.portableHooks
      ? `${projectPortableHookBaseDir({ configDir, homeDir: os.homedir() })}/hooks/${hookName}`
      : shellCmdProjection.posixNormalize(configDir) + '/hooks/' + hookName;
    // A statusLine is not shared across hosts and has no `$`-free `$HOME` spelling:
    // it always carries the real absolute path, portable or not.
    if (opts.statusLine) {
      return track(buildPowerShellStatusLineCommand(shellCmdProjection.posixNormalize(configDir) + '/hooks/' + hookName, opts));
    }
    return track(buildPowerShellHookCommand(powerShellScriptArg(scriptPath, { literal: true }) as string, opts));
  }

  if (opts.portableHooks) {
    // Portable installs route through the staged resolver: the baked absolute
    // path travels as the resolver's FIRST argument (tried first, so the
    // minimal-PATH guarantee holds), then `command -v node`, then the
    // well-known list — one staged file, no per-install templating. The
    // token is shell-escaped like the chain (the host shell expands the
    // argument before bash sees argv), not merely JSON-quoted.
    const bakedToken = buildBakedNodeToken(opts);
    if (bakedToken === null) return null;
    const portableBaseDir = projectPortableHookBaseDir({
      configDir,
      homeDir: os.homedir(),
    });
    // #5100: same contract as the .sh early return. A bare `bash` is how
    // win32 reaches WSL's System32 launcher, and the gate used to accept it.
    const resolverRunner = resolveBashRunner(opts);
    if (resolverRunner === null) {
      recordUnresolvedBashEntrypoint(configDir, hookName, opts);
      return null;
    }
    return track(shellCmdProjection.projectShellCommandText({
      runnerToken: resolverRunner,
      argTokens: [
        JSON.stringify(`${portableBaseDir}/hooks/${NODE_RUNNER_RESOLVER_HOOK}`),
        bakedToken,
        JSON.stringify(`${portableBaseDir}/hooks/${hookName}`),
      ],
      runtime,
      platform,
      hookShell,
    }));
  }

  const chainRunner = buildNodeRunnerChainToken(opts);
  if (chainRunner === null) return null;
  const hooksPath = shellCmdProjection.posixNormalize(configDir) + '/hooks/' + hookName;
  return track(shellCmdProjection.projectShellCommandText({
    runnerToken: chainRunner,
    argTokens: [JSON.stringify(hooksPath)],
    runtime,
    platform,
    hookShell,
  }));
}

// ---------------------------------------------------------------------------
// Cline helpers
// ---------------------------------------------------------------------------

function buildClineRulesBody(): string {
  return [
    '# GSD Core — Git. Ship. Done.',
    '',
    '- GSD workflows live in `gsd-core/workflows/`. Load the relevant workflow when',
    '  the user runs a `/gsd-*` command.',
    '- GSD agents live in `agents/`. Use the matching agent when spawning subagents.',
    '- GSD tools are at `gsd-core/bin/gsd-tools.cjs`. Run with `node`.',
    '- Planning artifacts live in `.planning/`. Never edit them outside a GSD workflow.',
    '- Do not apply GSD workflows unless the user explicitly asks for them.',
    '- When a GSD command triggers a deliverable (feature, fix, docs), offer the next',
    '  step to the user using Cline\'s ask_user tool after completing it.',
  ].join('\n') + '\n';
}

function buildClineAgentsMdBody(): string {
  return buildClineRulesBody();
}

function buildClinePreToolUseHook(): string {
  return `#!/usr/bin/env node
'use strict';
/* GSD-managed Cline PreToolUse hook — gsd-core issue #787.
 * Protocol: JSON on stdin -> JSON decision on stdout.
 * Honored fields: { cancel, errorMessage, contextModification }.
 * Fails open: any error allows the operation. */
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const allow = () => process.stdout.write(JSON.stringify({ cancel: false }));
  let input;
  try { input = JSON.parse(raw || '{}'); } catch { return allow(); }
  try {
    const tool = String(
      input.toolName || input.tool_name || input.tool ||
      (input.toolInput && input.toolInput.name) || (input.tool_input && input.tool_input.name) || ''
    ).toLowerCase();
    const isWrite = /write|edit|replace|create|delete|remove|append|apply|patch|insert|mkdir/.test(tool);
    // Collect only PATH-bearing field values (not free-form content), so a doc
    // that merely mentions ".planning/" in its body is never falsely blocked.
    const paths = [];
    const PATH_KEY = /^(path|file|file_?path|filepath|target_?path|target|dir|directory|uri|filename)$/i;
    const walk = (v, depth) => {
      if (depth > 5 || paths.length > 64) return;
      if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
      if (v && typeof v === 'object') {
        for (const k of Object.keys(v)) {
          const val = v[k];
          if (typeof val === 'string' && PATH_KEY.test(k)) paths.push(val);
          else walk(val, depth + 1);
        }
      }
    };
    walk(input, 0);
    const isPlanningPath = (s) => /(^|[\\\\/])\\.planning([\\\\/]|$)/.test(s);
    if (isWrite && paths.some(isPlanningPath)) {
      return process.stdout.write(JSON.stringify({
        cancel: true,
        errorMessage:
          'GSD: .planning/ artifacts are managed by GSD workflows. Edit them only through a /gsd-* command, not directly.',
      }));
    }
  } catch { /* fall through to allow */ }
  return allow();
});
`;
}

function mergeGsdAgentsMd(filePath: string, gsdContent: string): void {
  const gsdBlock = GSD_AGENTS_MD_MARKER + '\n' + gsdContent.trim() + '\n' + GSD_AGENTS_MD_CLOSE_MARKER;

  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, gsdBlock + '\n');
    return;
  }

  const existing = fs.readFileSync(filePath, 'utf8');
  const openIndex = existing.indexOf(GSD_AGENTS_MD_MARKER);
  const closeIndex = existing.indexOf(GSD_AGENTS_MD_CLOSE_MARKER);

  if (openIndex !== -1 && closeIndex !== -1) {
    const before = existing.substring(0, openIndex).trimEnd();
    const after = existing.substring(closeIndex + GSD_AGENTS_MD_CLOSE_MARKER.length).trimStart();
    let newContent = '';
    if (before) newContent += before + '\n\n';
    newContent += gsdBlock;
    if (after) newContent += '\n\n' + after;
    newContent += '\n';
    fs.writeFileSync(filePath, newContent);
    return;
  }

  fs.writeFileSync(filePath, existing.trimEnd() + '\n\n' + gsdBlock + '\n');
}

// ---------------------------------------------------------------------------
// writeClineArtifacts
// ---------------------------------------------------------------------------

/** Copy the scripts a hook bus runs itself, through the install plan; returns the ones copied. */
function copyHookBusScripts(targetDir: string, srcHooksDir: string, scripts: readonly string[], runtime: string): Set<string> {
  const { applyPlannedFiles, planHookScripts } = installFilePlan;
  const files = planHookScripts('runtime-config', path.join(targetDir, 'hooks'), srcHooksDir, scripts);
  applyPlannedFiles(files, {
    rootDir: targetDir,
    transforms: { 'hook-script': (content) => rewriteCommandForms(content, runtime) },
  });
  return new Set(files.map((file) => path.basename(file.dest)));
}

function writeClineArtifacts(targetDir: string, isGlobalInstall: boolean): { written: string[]; configuredEntrypoints: ConfiguredEntrypoint[] } {
  const written: string[] = [];
  const configuredEntrypoints: ConfiguredEntrypoint[] = [];
  const clinerulesDir = path.join(targetDir, '.clinerules');

  try {
    if (fs.existsSync(clinerulesDir)) {
      const st = fs.lstatSync(clinerulesDir);
      if (st.isFile() || st.isSymbolicLink()) {
        fs.unlinkSync(clinerulesDir);
        console.log(`  ${green}✓${reset} Migrated legacy .clinerules to directory form`);
      }
    }
  } catch { /* best-effort migration */ }

  const { clineEntries } = installFilePlan;
  const entries = clineEntries(targetDir, isGlobalInstall ? os.homedir() : undefined);

  fs.mkdirSync(clinerulesDir, { recursive: true });
  fs.writeFileSync(entries.rules.dest, buildClineRulesBody());
  written.push('.clinerules/gsd.md');
  console.log(`  ${green}✓${reset} Wrote .clinerules/gsd.md`);

  const hooksDir = path.join(clinerulesDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = entries.hook.dest;
  fs.writeFileSync(hookPath, buildClinePreToolUseHook());
  try { fs.chmodSync(hookPath, 0o755); } catch { /* Windows: hooks unsupported anyway */ }
  written.push('.clinerules/hooks/PreToolUse');
  console.log(`  ${green}✓${reset} Wrote .clinerules/hooks/PreToolUse`);
  // #4249 (CodeRabbit): Cline invokes this file directly via its own
  // `#!/usr/bin/env node` shebang — a hybrid case. The script itself still
  // needs the execute bit (selfExecutable), but unlike GSD's other JS hooks
  // (which bake an absolute, install-time-resolved node path specifically to
  // avoid this) its interpreter is looked up on PATH by `env` at hook-fire
  // time, so `node` must also resolve or the hook can never run.
  configuredEntrypoints.push({
    runtime: 'cline',
    configPath: hookPath,
    scriptPath: hookPath,
    interpreterCandidates: ['node'],
    selfExecutable: true,
    platform: process.platform,
  });

  if (entries.agentsMd) {
    try {
      const agentsPath = entries.agentsMd.dest;
      mergeGsdAgentsMd(agentsPath, buildClineAgentsMdBody());
      console.log(`  ${green}✓${reset} Merged GSD instructions into ~/.agents/AGENTS.md`);
    } catch (err) {
      console.warn(`  ${yellow}⚠${reset} Could not write ~/.agents/AGENTS.md: ${(err as Error).message}`);
    }
  }

  return { written, configuredEntrypoints };
}

// ---------------------------------------------------------------------------
// Cursor hook functions
// ---------------------------------------------------------------------------

function buildCursorHookEntry(scriptPath: string): Record<string, unknown> {
  return {
    type: 'command',
    command: shellCmdProjection.posixNormalize(scriptPath),
    [GSD_CURSOR_HOOK_MARKER]: true,
  };
}

// #7539: these three surfaces own an entry by a marker or a name GSD wrote, not by the path it calls, so
// isThisInstallsHook is deliberately not asked (Cursor here, Windsurf and Antigravity below).
function isManagedCursorHookEntry(entry: unknown): boolean {
  return Boolean(entry && typeof entry === 'object' && (entry as Record<string, unknown>)[GSD_CURSOR_HOOK_MARKER]);
}

interface CursorManagedEntries {
  sessionStart?: Record<string, unknown> | null;
  postToolUse?: Record<string, unknown> | null;
  [event: string]: Record<string, unknown> | null | undefined;
}

function planCursorHooksJson(
  hooksJsonPath: string,
  managedEntries: CursorManagedEntries | null,
): { nextContent: string; changed: boolean; shouldWrite: boolean } {
  let parsed: Record<string, unknown> = {};
  let currentContent: string | null = null;

  if (fs.existsSync(hooksJsonPath)) {
    const raw = fs.readFileSync(hooksJsonPath, 'utf8');
    currentContent = raw;
    if (raw.trim()) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch (err) {
        throw new Error(`Cursor hooks.json parse failed: ${err && (err as Error).message ? (err as Error).message : String(err)}`);
      }
    }
  }
  // #7671: refuse a shape GSD cannot read in full instead of coercing it (see the Codex plan).
  assertHooksJsonShape(
    `Cursor hooks.json at "${hooksJsonPath}"`,
    parsed,
    CURSOR_MANAGED_EVENTS,
    true,
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};

  const hasNestedHooksObject =
    parsed['hooks'] && typeof parsed['hooks'] === 'object' && !Array.isArray(parsed['hooks']);
  if (!hasNestedHooksObject) {
    const lifted: Record<string, unknown> = {};
    for (const k of CURSOR_MANAGED_EVENTS) {
      if (Array.isArray(parsed[k])) {
        lifted[k] = parsed[k];
        delete parsed[k];
      }
    }
    parsed['hooks'] = lifted;
  }
  if (!parsed['version']) parsed['version'] = 1;
  const hookTable = parsed['hooks'] as Record<string, unknown>;

  const entries = managedEntries || {};

  for (const event of CURSOR_MANAGED_EVENTS) {
    const existing = Array.isArray(hookTable[event]) ? (hookTable[event] as unknown[]) : [];
    const userOwned = existing.filter((e) => !isManagedCursorHookEntry(e));
    const newEntry = entries[event] || null;
    if (newEntry) {
      hookTable[event] = [...userOwned, newEntry];
    } else {
      if (userOwned.length > 0) {
        hookTable[event] = userOwned;
      } else {
        delete hookTable[event];
      }
    }
  }

  const nextContent = `${JSON.stringify(parsed, null, 2)}\n`;
  const changed = currentContent !== nextContent;
  const shouldWrite = changed && (currentContent !== null || Object.keys(parsed).length > 0);
  return { nextContent, changed, shouldWrite };
}

/**
 * #6524: `atomicWriteFileSync` stages its temp file beside the file it writes, so that file's directory
 * must accept a new entry. Checked here, where both the install and the uninstall preflight already
 * resolve the destination, so a read-only directory (a Nix home-manager link into /nix/store) is refused
 * before the first change instead of failing with EACCES after the removals. Returns `writePath`.
 */
function assertHooksJsonDirWritable(writePath: string, label: string): string {
  const dir = path.dirname(writePath);
  try {
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  } catch (cause) {
    throw new Error(
      `${label} hooks.json at "${writePath}" cannot be rewritten: GSD cannot create its temporary file in "${dir}" ` +
        `(${(cause as NodeJS.ErrnoException).code}). Make that directory writable, then re-run.`,
    );
  }
  return writePath;
}

/**
 * #5950 / #5978: the path a Cursor or Windsurf hooks.json write (`label`) must target.
 * `atomicWriteFileSync` ends in a rename(2) that REPLACES a symlink at the destination and the
 * empty-file removal `unlinkSync`s it, so a dotfiles-managed `hooks.json -> ~/dotfiles/<x>-hooks.json`
 * was replaced or deleted unasked. Same policy as the Kimi config.toml (`resolveKimiConfigDestination`)
 * and the Codex hooks.json writer: refuse a symlink without GSD_ALLOW_SYMLINKED_DEST, with it resolve
 * to the real target so the link is kept. A dangling link has no target to follow, so it is refused
 * whatever the opt-in says. The write's directory must also accept the temp file (#6524).
 */
function resolveHooksJsonDestination(hooksJsonPath: string, label: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(hooksJsonPath);
  } catch (err) {
    // Nothing at the path yet: a fresh install creates the file. Any other failure (EACCES, ELOOP)
    // cannot be classified as "not a link", so it is not written through.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return hooksJsonPath;
    throw err;
  }
  if (!stat.isSymbolicLink()) return assertHooksJsonDirWritable(hooksJsonPath, label);
  if (!_installEngineSymlinkGuard().isSymlinkedDestOptIn()) {
    throw new Error(
      `${label} hooks.json at "${hooksJsonPath}" is a symlink, refusing to change it. ` +
        'If this is an intentional user-owned symlink layout, re-run with GSD_ALLOW_SYMLINKED_DEST=1 (the link is kept).',
    );
  }
  if (!fs.existsSync(hooksJsonPath)) {
    throw new Error(
      `${label} hooks.json at "${hooksJsonPath}" is a dangling symlink, refusing to replace it or write through it.`,
    );
  }
  return assertHooksJsonDirWritable(fs.realpathSync(hooksJsonPath), label);
}

function reconcileCursorHooksJson(hooksJsonPath: string, managedEntries: CursorManagedEntries | null): ReconcileResult {
  const { nextContent, changed, shouldWrite } = planCursorHooksJson(hooksJsonPath, managedEntries);
  if (shouldWrite) {
    // Reading followed the link harmlessly; the policy applies where the write lands.
    atomicWriteFileSync(resolveHooksJsonDestination(hooksJsonPath, 'Cursor'), nextContent, 'utf8');
  }
  return { changed: changed, wrote: shouldWrite, path: hooksJsonPath };
}

/**
 * #5950: the refusal message when removing GSD's entries would change a symlinked Cursor
 * hooks.json without GSD_ALLOW_SYMLINKED_DEST (or whose directory cannot take the temp file), or
 * when hooks.json does not parse, else null. Uninstall runs it before its first removal so a
 * refused run leaves the install, the link and its target as they were.
 */
function cursorHooksJsonRemovalRefusal(targetDir: string): string | null {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return null;
  try {
    if (!planCursorHooksJson(hooksJsonPath, null).shouldWrite) return null;
    resolveHooksJsonDestination(hooksJsonPath, 'Cursor');
    return null;
  } catch (err) {
    // An unparseable hooks.json would fail the removal partway through; report it before any removal.
    return (err as Error).message;
  }
}

interface WriteCursorHooksJsonOpts {
  absoluteRunner?: string | null;
  platform?: string;
  managedHookEvents?: readonly string[];
}

/**
 * Stage the `hooks/lib/` helpers a set of staged hook scripts require, walking
 * the require graph TRANSITIVELY to a fixed point.
 *
 * Extracted from writeCursorHooksJson (#3911 review, commit 704859e9c) so the
 * reduced Codex hook bundle can share one implementation instead of growing a
 * second, divergent copy (#4087 / #4098). Both reduced bundles hand-pick which
 * hook SCRIPTS they ship, and neither can hand-pick their helpers correctly for
 * long: `hooks/lib/hook-exit.js` requires `./cli-exit.js`, which requires
 * `./exit-code-registry.js` — with NO `./lib/` prefix, because from inside
 * `lib/` the sibling is already local. A single-pass scan for the `./lib/…`
 * spelling used FROM a hook script stages hook-exit.js and stops, and the
 * installed hook then dies on MODULE_NOT_FOUND at load, before its own
 * try/catch, on every event it is registered for.
 *
 * Scans CONTENT rather than paths so a caller can seed from whatever it staged,
 * transformed or not, without this helper knowing the caller's layout.
 *
 * @returns the lib filenames actually staged, in staging order.
 */
function stageTransitiveHookLibs(opts: {
  seedSources: string[];
  srcLibDir: string;
  destLibDir: string;
  runtimeLabel: string;
  transform?: (content: string) => string;
  /** The config dir every helper is confined to; without it, the parent of `destLibDir`. */
  configDir?: string;
}): string[] {
  const { destLibDir, transform, configDir = path.dirname(destLibDir) } = opts;
  const staged: string[] = [];
  const { applyPlannedFiles, hookLibEntry } = installFilePlan;
  walkTransitiveHookLibs(opts, (name, source) => {
    fs.mkdirSync(destLibDir, { recursive: true });
    applyPlannedFiles([hookLibEntry('runtime-config', source, path.join(destLibDir, name))], {
      rootDir: configDir,
      transforms: { 'hook-script': (content) => (transform ? transform(content) : content) },
    });
    staged.push(name);
  });
  return staged;
}

/**
 * The walk behind `stageTransitiveHookLibs`: `visit` receives each required helper, in
 * the order it is staged. The install plan lists the same helpers through it.
 */
function walkTransitiveHookLibs(
  opts: { seedSources: string[]; srcLibDir: string; runtimeLabel: string; transform?: (content: string) => string },
  visit: (name: string, source: string) => void,
): void {
  const { seedSources, srcLibDir, runtimeLabel, transform } = opts;
  const requiredLibFiles = new Set<string>();
  const scannedLibFiles = new Set<string>();
  // `./X` means DIFFERENT things depending on where the scanned file lives, and
  // conflating them stages the wrong file. From a hook SCRIPT in hooks/, a bare
  // `./X` is a sibling hook-level artifact — Codex's gsd-check-update-worker.js
  // requires `./managed-hooks-registry.cjs`, which lives in hooks/, not
  // hooks/lib/ — so only the explicit `./lib/X` spelling is a lib requirement.
  // From inside a LIB file, the sibling is already local, so `./X` IS a lib
  // requirement (hook-exit.js -> ./cli-exit.js -> ./exit-code-registry.js); that
  // is the case 704859e9c added and it must keep working. Cursor never exposed
  // the difference because none of its staged scripts has a bare sibling
  // require; Codex's does, and the fail-loud guard below caught it immediately
  // by demanding managed-hooks-registry.cjs out of hooks/dist/lib.
  // Fresh per call: a module-level /g regex carries lastIndex across calls and
  // would silently skip matches on the second install in one process.
  const seedRequireRe = /require\(\s*['"]\.\/lib\/([A-Za-z0-9._-]+)['"]\s*\)/g;
  const libRequireRe = /require\(\s*['"]\.\/(?:lib\/)?([A-Za-z0-9._-]+)['"]\s*\)/g;
  // A NESTED helper path is outside the flat layout hooks/lib/ has and the
  // build emits, and the character classes above cannot express it — so it
  // would be a SILENT miss, staging nothing and shipping a hook that dies at
  // load. Detected separately and refused loudly instead: a silent miss is the
  // failure mode this whole function exists to remove (review of #4087).
  const nestedRequireRe = /require\(\s*['"]\.\/lib\/[A-Za-z0-9._-]+\/[^'"]*['"]\s*\)/;

  const scanForLibRequires = (source: string, fromLib: boolean): void => {
    if (nestedRequireRe.test(source)) {
      throw new Error(
        `A staged ${runtimeLabel} hook requires a NESTED hooks/lib path. hooks/lib/ is flat and `
        + 'this stager only resolves flat helper names, so the nested helper would never be '
        + 'staged and the hook would throw MODULE_NOT_FOUND at load. Flatten the helper or '
        + 'extend this stager deliberately.',
      );
    }
    const re = fromLib ? libRequireRe : seedRequireRe;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      const candidate = m[1];
      // A capture with no alphanumeric character is not a module name — it is
      // prose. This scan reads whole file text, comments included, and
      // hooks/lib/injection-patterns.js's own header documents this mechanism
      // with the literal string `require('./lib/...')`, which captures `...`
      // and would send the resolver hunting for `hooks/lib/...` and fail the
      // install (measured; that helper is not staged for either reduced bundle
      // today, so it is latent rather than live).
      //
      // KNOWN LIMIT, disclosed rather than papered over: this does NOT make the
      // scan comment-aware. A comment naming a REAL helper — `require(
      // './lib/git-cmd.js')` in prose — still registers it and would over-stage
      // that helper. Closing that needs a comment-stripping pass; the
      // line-based stripper in scripts/lint-hooks-runtime-build-seam.cjs is the
      // precedent (its header explains why the naive two-regex strip corrupts
      // these very files), but promoting a lint-script helper into installer
      // runtime code is a larger change than this fix.
      if (!/[A-Za-z0-9]/.test(candidate)) continue;
      requiredLibFiles.add(candidate);
    }
  };

  for (const source of seedSources) scanForLibRequires(source, false);

  // Iterate to a fixed point: staging a lib file can add MORE required lib
  // files (its own requires), which must themselves be staged and scanned.
  let libFile: string | undefined = [...requiredLibFiles].find((f) => !scannedLibFiles.has(f));
  while (libFile !== undefined) {
    scannedLibFiles.add(libFile);
    // Node's own extension resolution: `require('./lib/x')` is a valid, working
    // CommonJS spelling today, and matching only the extension-bearing form
    // resolved `x` literally, found nothing, and failed the install on a
    // legitimate require (review of #4087). Try the bare name first so an
    // extension-bearing capture still wins, then .js/.cjs.
    let resolvedName: string | undefined;
    for (const candidate of [libFile, `${libFile}.js`, `${libFile}.cjs`]) {
      if (fs.existsSync(path.join(srcLibDir, candidate))) { resolvedName = candidate; break; }
    }
    const libSrc = path.join(srcLibDir, resolvedName ?? libFile);
    if (resolvedName === undefined) {
      // FAIL LOUD. Skipping here would ship hook scripts whose top-level
      // require() throws before their own try/catch, wedging every session —
      // and the install would still exit 0, so nobody would know until a user
      // hit it. A missing helper source is a packaging bug; surface it.
      throw new Error(
        `hooks/lib/${libFile} is required by a staged ${runtimeLabel} hook but is missing from ${srcLibDir}. `
        + 'Installing would ship a hook that throws MODULE_NOT_FOUND at load.',
      );
    }
    let libContent = fs.readFileSync(libSrc, 'utf8');
    if (transform) libContent = transform(libContent);
    // Written under its RESOLVED name so an extensionless require still lands a
    // file Node can resolve at the destination.
    visit(resolvedName, libSrc);
    scanForLibRequires(libContent, true);
    libFile = [...requiredLibFiles].find((f) => !scannedLibFiles.has(f));
  }
}

/**
 * #5950: decide, before anything is written, whether hooks.json would change, and refuse a symlinked
 * one that would (without GSD_ALLOW_SYMLINKED_DEST) or a dangling one. install() calls this at its
 * start so a refusal leaves the install untouched; the writer calls it again so a direct call is
 * guarded too. A reinstall that changes nothing is never refused. Throws; returns nothing.
 */
function cursorHooksJsonInstallPreflight(targetDir: string, src: string, opts?: WriteCursorHooksJsonOpts): void {
  opts = opts || {};
  const events = resolveManagedHookEvents(opts.managedHookEvents);
  const wouldInstall = new Set(
    resolveHookScripts(events).filter((script) => fs.existsSync(path.join(src, 'hooks', script))),
  );
  const hookOpts: BuildHookCommandOpts = {
    runtime: 'cursor',
    platform: opts.platform || process.platform,
    configPath: path.join(targetDir, 'hooks.json'),
    configuredEntrypoints: [],
  };
  const commands: Record<string, string | null> = {};
  for (const ev of events) {
    const script = CURSOR_EVENT_SCRIPT_MAP[ev];
    commands[ev] = script && wouldInstall.has(script) ? buildHookCommand(targetDir, script, hookOpts) : null;
  }
  const preEntries = buildHookBusEntries(events, commands) as CursorManagedEntries;
  const preHooksJson = path.join(targetDir, 'hooks.json');
  if (planCursorHooksJson(preHooksJson, preEntries).shouldWrite) resolveHooksJsonDestination(preHooksJson, 'Cursor');
}

function writeCursorHooksJson(targetDir: string, src: string, opts?: WriteCursorHooksJsonOpts): { hooksJsonPath: string; changed: boolean; configuredEntrypoints: ConfiguredEntrypoint[] } {
  opts = opts || {};
  const hooksDir = path.join(targetDir, 'hooks');

  // #5950 preflight: refuse before anything is written (see cursorHooksJsonInstallPreflight).
  cursorHooksJsonInstallPreflight(targetDir, src, opts);

  fs.mkdirSync(hooksDir, { recursive: true });

  // Descriptor-driven event resolution (#2089): the managed event set comes
  // from the host descriptor's hostBehaviors.managedHookEvents via the pure
  // adapter (resolveManagedHookEvents), NOT a hardcoded constant.
  const events = resolveManagedHookEvents(opts.managedHookEvents);
  const hookScripts = resolveHookScripts(events);
  const srcHooksDir = path.join(src, 'hooks');
  const installedScripts = copyHookBusScripts(targetDir, srcHooksDir, hookScripts, 'cursor');

  // Stage the hooks/lib/ helpers the staged scripts require (#2587), TRANSITIVELY
  // (#3911 review): a lib helper can itself require a sibling under lib/ (e.g.
  // hooks/lib/hook-exit.js requires './cli-exit.js', which requires
  // './exit-code-registry.js') — a require with NO './lib/' prefix, because from
  // inside lib/ the sibling is already local. The original single-pass scan only
  // ever matched the "./lib/…" spelling used FROM a hook script, so it staged
  // hook-exit.js but never walked hook-exit.js's own requires, and an installed
  // Cursor hook wedged on MODULE_NOT_FOUND for './cli-exit.js' at load — before
  // its own try/catch. This walks a worklist: hook scripts seed it with their
  // "./lib/X" requires, and every lib file staged is itself scanned for further
  // "./lib/X" OR bare "./X" (sibling-within-lib) requires, so the requirement
  // graph is derived to a fixed point instead of one hand-tuned level deep.
  stageTransitiveHookLibs({
    seedSources: [...installedScripts].map((script) => fs.readFileSync(path.join(hooksDir, script), 'utf8')),
    srcLibDir: path.join(srcHooksDir, 'lib'),
    destLibDir: path.join(hooksDir, 'lib'),
    runtimeLabel: 'Cursor',
    transform: (content) => rewriteCommandForms(content, 'cursor'),
    configDir: targetDir,
  });

  // #2717: write the CommonJS marker into hooks/ alongside the staged .js
  // scripts. Cursor sets skipSharedHooksInstall, so it never reaches
  // installSharedHooksBundle (the only other writer of this marker); without
  // it, a ~/.cursor/package.json declaring {"type":"module"} makes Node load
  // these require()-using scripts as ESM and every Cursor hook fails silently.
  //
  // #2544: gated on having actually staged a script, mirroring
  // installSharedHooksBundle's `stagedHooks` gate. hooks/ is shared space, and
  // this function mkdirs it unconditionally — so an ungated write drops a GSD
  // marker into a directory GSD created but did not fill, which is the same
  // write-into-someone-else's-territory this issue is about.
  if (installedScripts.size > 0) {
    ensureCommonJsMarker(hooksDir);
  }

  const configuredEntrypoints: ConfiguredEntrypoint[] = [];
  const hookOpts: BuildHookCommandOpts = {
    runtime: 'cursor',
    platform: opts.platform || process.platform,
    configPath: path.join(targetDir, 'hooks.json'),
    configuredEntrypoints,
  };
  const commands: Record<string, string | null> = {};
  for (const ev of events) {
    const script = CURSOR_EVENT_SCRIPT_MAP[ev];
    if (script && installedScripts.has(script)) {
      commands[ev] = buildHookCommand(targetDir, script, hookOpts);
    } else {
      commands[ev] = null;
    }
  }
  const managedEntries = buildHookBusEntries(events, commands) as CursorManagedEntries;

  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  const result = reconcileCursorHooksJson(hooksJsonPath, managedEntries);
  return { hooksJsonPath, changed: result.changed, configuredEntrypoints };
}

function removeCursorHooksJson(targetDir: string): { changed: boolean } {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return { changed: false };
  const result = reconcileCursorHooksJson(hooksJsonPath, null);
  if (result.changed) {
    try {
      const contentRaw = fs.readFileSync(hooksJsonPath, 'utf8');
      const parsed = JSON.parse(contentRaw) as Record<string, unknown>;
      // #7671: the file goes only when nothing of the user's remains — no other top-level
      // key and no event left. "version" is Cursor's own key (the plan writes it), so it
      // alone never keeps the file.
      if (!hooksJsonHasUserContent(parsed, ['version', 'hooks'])) {
        // #5950: behind a symlink the reconcile above already rewrote the file the link points
        // at; unlinking the link path would delete the user's link, so it is kept.
        if (!fs.lstatSync(hooksJsonPath).isSymbolicLink()) fs.unlinkSync(hooksJsonPath);
        // #2717: also remove the CommonJS marker GSD wrote into hooks/ — but
        // only if it still carries GSD's exact content (a user-authored
        // package.json is never deleted). Best-effort: a failure here must not
        // mask the hooks.json removal above.
        try { removeCommonJsMarkerIfGsdOwned(path.join(targetDir, 'hooks')); } catch { /* leave it */ }
        return { changed: true };
      }
    } catch { /* best-effort: leave the file */ }
  }
  return { changed: result.changed };
}

// ---------------------------------------------------------------------------
// Windsurf/Cascade hook functions (ADR-1239 / #2100 Stage 2 — HOOK-BRIDGE)
//
// Cascade (Windsurf's agent) hooks.json format is DISTINCT from Cursor's:
//   { "hooks": { "<event>": [ { "command": "<shell cmd>", ... } ] } }
// Each entry carries a bare `command` STRING (a shell command line) — not
// Cursor's `{ type: 'command', command: <cmd> }` wrapper — and there is no
// top-level `version` field. Docs (reference): https://docs.windsurf.com/llms-full.txt ,
// https://docs.devin.ai/desktop/cascade/hooks
//
// Cascade blocks via EXIT CODE 2 (+ a stderr reason), not Cursor's stdout-JSON
// `{ block: true, reason }` form — so the two hook scripts installed here
// (hooks/gsd-windsurf-pre-write.js, hooks/gsd-windsurf-pre-command.js) speak a
// different protocol than the Cursor scripts, even though the surrounding
// install/reconcile infra mirrors writeCursorHooksJson/removeCursorHooksJson.
//
// Only 2 of GSD's 6 Cursor-parity hook events have a Cascade counterpart with
// BLOCKING semantics: pre_write_code and pre_run_command. Cascade has no
// context-injection channel (no `additional_context`-style advisory
// response), so the 4 advisory events GSD registers on Cursor (sessionStart,
// postToolUse, stop, subagentStart/subagentStop) are deliberately NOT ported.
// ---------------------------------------------------------------------------

const GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT = 'gsd-windsurf-pre-write.js';
const GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT = 'gsd-windsurf-pre-command.js';
const GSD_WINDSURF_HOOK_MARKER = 'gsd-managed';

/** The 2 Cascade hook events GSD wires with blocking (exit-code-2) guards. */
const WINDSURF_HOOK_EVENTS = Object.freeze(['pre_write_code', 'pre_run_command'] as const);

/** Event → hook-script mapping (mirrors CURSOR_EVENT_SCRIPT_MAP's convention). */
const WINDSURF_EVENT_SCRIPT_MAP: Readonly<Record<string, string>> = Object.freeze({
  pre_write_code: GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT,
  pre_run_command: GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT,
});

/** All GSD-managed Windsurf hook scripts (used by uninstall cleanup). */
const GSD_WINDSURF_HOOK_SCRIPTS = [
  GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT,
  GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT,
];

/**
 * Build a single Cascade hooks.json managed entry. Cascade's entry shape has
 * no `type` field (unlike Cursor's `{ type: 'command', command }`) — just a
 * bare `command` shell string plus the GSD marker.
 */
function buildWindsurfHookEntry(command: string): Record<string, unknown> {
  return {
    command,
    [GSD_WINDSURF_HOOK_MARKER]: true,
  };
}

function isManagedWindsurfHookEntry(entry: unknown): boolean {
  return Boolean(entry && typeof entry === 'object' && (entry as Record<string, unknown>)[GSD_WINDSURF_HOOK_MARKER]);
}

interface WindsurfManagedEntries {
  pre_write_code?: Record<string, unknown> | null;
  pre_run_command?: Record<string, unknown> | null;
  [event: string]: Record<string, unknown> | null | undefined;
}

/**
 * Reconcile GSD's managed Cascade hook entries into `<targetDir>/hooks.json`,
 * preserving any user-owned entries. Mirrors reconcileCursorHooksJson's
 * merge/no-write-when-unchanged semantics, adapted to Cascade's flatter
 * `{ hooks: { <event>: [...] } }` shape (no `version` field, no legacy
 * top-level-array lift — Cascade's hooks.json is a brand-new surface with no
 * prior shape to migrate from).
 */
function planWindsurfHooksJson(
  hooksJsonPath: string,
  managedEntries: WindsurfManagedEntries | null,
): { nextContent: string; changed: boolean; shouldWrite: boolean } {
  let parsed: Record<string, unknown> = {};
  let currentContent: string | null = null;

  if (fs.existsSync(hooksJsonPath)) {
    const raw = fs.readFileSync(hooksJsonPath, 'utf8');
    currentContent = raw;
    if (raw.trim()) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch (err) {
        throw new Error(`Windsurf hooks.json parse failed: ${err && (err as Error).message ? (err as Error).message : String(err)}`);
      }
    }
  }
  // #7671: refuse a shape GSD cannot read in full instead of coercing it (see the Codex plan).
  assertHooksJsonShape(
    `Windsurf hooks.json at "${hooksJsonPath}"`,
    parsed,
    WINDSURF_HOOK_EVENTS,
    true,
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};

  const hasNestedHooksObject =
    parsed['hooks'] && typeof parsed['hooks'] === 'object' && !Array.isArray(parsed['hooks']);
  if (!hasNestedHooksObject) parsed['hooks'] = {};
  const hookTable = parsed['hooks'] as Record<string, unknown>;

  const entries = managedEntries || {};

  for (const event of WINDSURF_HOOK_EVENTS) {
    const existing = Array.isArray(hookTable[event]) ? (hookTable[event] as unknown[]) : [];
    const userOwned = existing.filter((e) => !isManagedWindsurfHookEntry(e));
    const newEntry = entries[event] || null;
    if (newEntry) {
      hookTable[event] = [...userOwned, newEntry];
    } else if (userOwned.length > 0) {
      hookTable[event] = userOwned;
    } else {
      delete hookTable[event];
    }
  }

  // Avoid writing an empty `{ "hooks": {} }` artifact.
  if (Object.keys(hookTable).length === 0) delete parsed['hooks'];

  const nextContent = `${JSON.stringify(parsed, null, 2)}\n`;
  const changed = currentContent !== nextContent;
  const shouldWrite = changed && (currentContent !== null || Object.keys(parsed).length > 0);
  return { nextContent, changed, shouldWrite };
}

/**
 * #5978: the refusal message when removing GSD's entries would change a symlinked Windsurf
 * hooks.json without GSD_ALLOW_SYMLINKED_DEST, else null. The uninstall runs it before its first
 * removal so a refused run leaves the whole install, the link and its target as they were. A link
 * the removal would leave unchanged (no GSD entries) is not refused.
 */
function windsurfHooksJsonRemovalRefusal(targetDir: string): string | null {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return null;
  try {
    if (!planWindsurfHooksJson(hooksJsonPath, null).shouldWrite) return null;
    resolveHooksJsonDestination(hooksJsonPath, 'Windsurf');
    return null;
  } catch (err) {
    // An unparseable hooks.json would fail the removal partway through; report it before any removal.
    return (err as Error).message;
  }
}

/**
 * #7671: the refusal message when a Codex hooks.json holds a shape GSD cannot read in full for
 * any of `eventNames` (see hooksJsonShapeError), else null. Install preflight runs this beside
 * `resolveCodexHooksJsonDestination`, before the first write, so a refused install changes
 * nothing. Read and parse failures are not this function's to report (null): their existing
 * paths name them.
 */
function codexHooksJsonShapeRefusal(targetDir: string, eventNames: readonly string[]): string | null {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  try {
    const destination = resolveCodexHooksJsonDestination(targetDir);
    if (!fs.existsSync(destination)) return null;
    const read = readCodexHooksJson(destination);
    if (!read.ok) return null;
    return hooksJsonShapeError(`hooks.json at "${hooksJsonPath}"`, read.parsed, eventNames, true);
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    const isLinkRefusal = Object.values(CODEX_HOOKS_JSON_SYMLINK_REFUSAL).some((known) => known === code);
    return isLinkRefusal ? String(message) : null;
  }
}

/**
 * #5953: the refusal message when stripping `eventNames` from the Codex hooks.json would throw, else
 * null. The strip runs after skills, agent .toml files and config.toml are already removed, so the
 * uninstall runs this before its first removal. Mirrors the strip's own steps: resolve the
 * destination through the one resolver, read and parse it, then, only if the strip's own plan would
 * rewrite it, check that the directory can take atomicWriteFileSync's temp file. As in
 * kimiHooksTomlRemovalRefusal, the check is on the directory, not on whether the file itself can be
 * replaced (an immutable file, a sticky directory with another owner).
 */
function codexHooksJsonRemovalRefusal(targetDir: string, eventNames: readonly string[]): string | null {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  const unreadable = (code: string | undefined): string => `hooks.json at "${hooksJsonPath}" cannot be read (${code}).`;
  try {
    fs.lstatSync(hooksJsonPath);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code === 'ENOENT' ? null : unreadable(code);
  }
  try {
    const destination = resolveCodexHooksJsonDestination(targetDir);
    if (!fs.existsSync(destination)) return null;
    const read = readCodexHooksJson(destination);
    if (!read.ok) {
      return read.stage === 'read' ? unreadable(read.code) : `hooks.json at "${hooksJsonPath}" is not valid JSON.`;
    }
    const wouldWrite = eventNames.some(
      (eventName) => planCodexHooksJsonEvent(targetDir, eventName, { managedCommand: null }).shouldWrite,
    );
    if (!wouldWrite) return null;
    const writeDir = path.dirname(destination);
    try {
      fs.accessSync(writeDir, fs.constants.W_OK | fs.constants.X_OK);
    } catch (cause) {
      return (
        `hooks.json at "${hooksJsonPath}" cannot be rewritten: GSD cannot create its temporary file in "${writeDir}" ` +
        `(${(cause as NodeJS.ErrnoException).code}). Make that directory writable, then re-run.`
      );
    }
    return null;
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    const isLinkRefusal = Object.values(CODEX_HOOKS_JSON_SYMLINK_REFUSAL).some((known) => known === code);
    // #7671: a shape refusal already names the file and the reason; do not flatten it into
    // "cannot be read (undefined)".
    const isShapeRefusal = code === HOOKS_JSON_SHAPE_REFUSAL.UNRECOGNIZED;
    return isLinkRefusal || isShapeRefusal ? message : unreadable(code);
  }
}

function reconcileWindsurfHooksJson(hooksJsonPath: string, managedEntries: WindsurfManagedEntries | null): ReconcileResult {
  const { nextContent, changed, shouldWrite } = planWindsurfHooksJson(hooksJsonPath, managedEntries);
  if (shouldWrite) {
    // Reading followed the link harmlessly; the policy applies where the write lands.
    atomicWriteFileSync(resolveHooksJsonDestination(hooksJsonPath, 'Windsurf'), nextContent, 'utf8');
  }

  return { changed: changed, wrote: shouldWrite, path: hooksJsonPath };
}

interface WriteWindsurfHooksJsonOpts {
  platform?: string;
}

/**
 * #5978 / #6524: decide, before anything is written, whether hooks.json would change, and refuse a
 * symlinked one that would (without GSD_ALLOW_SYMLINKED_DEST) or one whose directory cannot take the
 * temp file. install() calls this at its start so a refusal leaves the install untouched; the writer
 * calls it again so a direct call is guarded too. Throws; returns nothing.
 */
function windsurfHooksJsonInstallPreflight(targetDir: string, src: string, opts?: WriteWindsurfHooksJsonOpts): void {
  opts = opts || {};
  const wouldInstall = new Set(
    GSD_WINDSURF_HOOK_SCRIPTS.filter((script) => fs.existsSync(path.join(src, 'hooks', script))),
  );
  const preCommands: Record<string, string | null> = {};
  for (const ev of WINDSURF_HOOK_EVENTS) {
    const script = WINDSURF_EVENT_SCRIPT_MAP[ev];
    preCommands[ev] = (script && wouldInstall.has(script))
      ? buildHookCommand(targetDir, script, {
          runtime: 'windsurf',
          platform: opts.platform || process.platform,
          configPath: path.join(targetDir, 'hooks.json'),
          configuredEntrypoints: [],
        })
      : null;
  }
  const preEntries: WindsurfManagedEntries = {};
  for (const ev of WINDSURF_HOOK_EVENTS) {
    const cmd = preCommands[ev];
    if (cmd) preEntries[ev] = buildWindsurfHookEntry(cmd);
  }
  const preHooksJson = path.join(targetDir, 'hooks.json');
  if (planWindsurfHooksJson(preHooksJson, preEntries).shouldWrite) resolveHooksJsonDestination(preHooksJson, 'Windsurf');
}

/**
 * Write GSD-managed Cascade lifecycle hooks into `<targetDir>/hooks.json`.
 * Both managed hook scripts (gsd-windsurf-pre-write.js,
 * gsd-windsurf-pre-command.js) are copied from the GSD hooks/ source to
 * `<targetDir>/hooks/` first, so the hooks.json entries never reference a
 * script that wasn't installed. Mirrors writeCursorHooksJson's structure;
 * `buildHookCommand` is runtime-agnostic (it already returns a plain shell
 * command string), so it is reused as-is with `runtime: 'windsurf'` — only
 * the hooks.json ENTRY shape (buildWindsurfHookEntry) and the reconcile
 * function differ from Cursor's.
 *
 * @param targetDir - The Windsurf config dir (global: ~/.codeium/windsurf; local: .windsurf)
 * @param src       - The GSD install source root (for copying hook scripts)
 * @param opts      - `{ platform? }`
 * @returns `{ hooksJsonPath, changed }`
 */
function writeWindsurfHooksJson(targetDir: string, src: string, opts?: WriteWindsurfHooksJsonOpts): { hooksJsonPath: string; changed: boolean; configuredEntrypoints: ConfiguredEntrypoint[] } {
  opts = opts || {};
  const hooksDir = path.join(targetDir, 'hooks');

  // #5978 / #6524 preflight: refuse before anything is written (see windsurfHooksJsonInstallPreflight).
  windsurfHooksJsonInstallPreflight(targetDir, src, opts);

  fs.mkdirSync(hooksDir, { recursive: true });

  const srcHooksDir = path.join(src, 'hooks');
  const installedScripts = copyHookBusScripts(targetDir, srcHooksDir, GSD_WINDSURF_HOOK_SCRIPTS, 'windsurf');

  // Stage the hooks/lib/ helpers these scripts require (#4087 review). Windsurf
  // sets hostBehaviors.skipSharedHooksInstall, so like Cursor it never reaches
  // installSharedHooksBundle — the only other stager of hooks/lib — and it was
  // staging neither. Both Cascade guards require helpers at module load:
  // gsd-windsurf-pre-write.js requires ./lib/hook-exit.js and ./lib/git-probe.js,
  // gsd-windsurf-pre-command.js requires ./lib/hook-exit.js. Measured against a
  // real `--windsurf --global` install before this call existed: the installer
  // exited 0, hooks/ held only the two scripts, and running either one exited 1
  // with "Cannot find module './lib/hook-exit.js'" — the same failure #4087
  // reports for Codex, on every pre_write_code / pre_run_command event.
  //
  // The transform matches the one applied to the scripts above: a helper must be
  // rewritten the same way as its caller or the two disagree on the spelling.
  stageTransitiveHookLibs({
    seedSources: [...installedScripts].map((script) => fs.readFileSync(path.join(hooksDir, script), 'utf8')),
    srcLibDir: path.join(srcHooksDir, 'lib'),
    destLibDir: path.join(hooksDir, 'lib'),
    runtimeLabel: 'Windsurf',
    transform: (content) => rewriteCommandForms(content, 'windsurf'),
    configDir: targetDir,
  });

  // #2717: write the CommonJS marker into hooks/ alongside the staged .js
  // scripts. Windsurf sets skipSharedHooksInstall, so it never reaches
  // installSharedHooksBundle (the only other writer of this marker); without
  // it, a config-root package.json declaring {"type":"module"} makes Node load
  // these require()-using scripts as ESM and the Windsurf hooks fail silently.
  //
  // #2544: gated on having actually staged a script — see the identical gate in
  // the Cursor writer above and `stagedHooks` in installSharedHooksBundle.
  if (installedScripts.size > 0) {
    ensureCommonJsMarker(hooksDir);
  }

  const configuredEntrypoints: ConfiguredEntrypoint[] = [];
  const hookOpts: BuildHookCommandOpts = {
    runtime: 'windsurf',
    platform: opts.platform || process.platform,
    configPath: path.join(targetDir, 'hooks.json'),
    configuredEntrypoints,
  };
  const commands: Record<string, string | null> = {};
  for (const ev of WINDSURF_HOOK_EVENTS) {
    const script = WINDSURF_EVENT_SCRIPT_MAP[ev];
    commands[ev] = (script && installedScripts.has(script)) ? buildHookCommand(targetDir, script, hookOpts) : null;
  }

  const managedEntries: WindsurfManagedEntries = {};
  for (const ev of WINDSURF_HOOK_EVENTS) {
    const cmd = commands[ev];
    if (cmd) managedEntries[ev] = buildWindsurfHookEntry(cmd);
  }

  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  const result = reconcileWindsurfHooksJson(hooksJsonPath, managedEntries);
  return { hooksJsonPath, changed: result.changed, configuredEntrypoints };
}

/**
 * Remove all GSD-managed Cascade hook entries from hooks.json. User-owned
 * entries are preserved. If the file becomes empty, it is removed.
 *
 * @param targetDir - The Windsurf config dir
 * @returns `{ changed }`
 */
function removeWindsurfHooksJson(targetDir: string): { changed: boolean } {
  const hooksJsonPath = path.join(targetDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return { changed: false };
  const result = reconcileWindsurfHooksJson(hooksJsonPath, null);
  if (result.changed) {
    try {
      const contentRaw = fs.readFileSync(hooksJsonPath, 'utf8');
      const parsed = JSON.parse(contentRaw) as Record<string, unknown>;
      // #7671: the file goes only when nothing of the user's remains — no other top-level
      // key and no event left (see hooksJsonHasUserContent).
      if (!hooksJsonHasUserContent(parsed, ['hooks'])) {
        // #5978: behind a symlink the reconcile above already emptied the file the link points
        // at; unlinking the link path would delete the user's link, so it is kept.
        if (!fs.lstatSync(hooksJsonPath).isSymbolicLink()) fs.unlinkSync(hooksJsonPath);
        // #2717: also remove the CommonJS marker GSD wrote into hooks/ — but
        // only if it still carries GSD's exact content (a user-authored
        // package.json is never deleted). Best-effort.
        try { removeCommonJsMarkerIfGsdOwned(path.join(targetDir, 'hooks')); } catch { /* leave it */ }
        return { changed: true };
      }
    } catch { /* best-effort: leave the file */ }
  }
  return { changed: result.changed };
}

// ---------------------------------------------------------------------------
// Antigravity native hooks.json (#6648)
//
// Antigravity never loads the `hooks` key of its settings.json; it reads a
// NAMED-HOOK MAP from ~/.gemini/config/hooks.json (global) or
// <project>/.agents/hooks.json (local):
//   { "<hookName>": { "enabled"?: bool, "SessionStart": [handler, ...],
//                     "PreToolUse"|"PostToolUse": [{ matcher, hooks: [handler] }] } }
// with handler = { type: 'command', command, timeout? }. GSD writes one named hook per managed
// settings-json row, keyed by the script stem (`gsd-<name>`), whose command runs the protocol adapter
// (hooks/gsd-antigravity-adapter.js) so every shared guard keeps its Claude-shaped contract.
// The rows, their gating, their timeouts and their blocking-ness are SETTINGS_JSON_HOOK_ROWS' own;
// only the tool-name vocabulary below and the adapter command differ.
// ---------------------------------------------------------------------------

const GSD_ANTIGRAVITY_ADAPTER_SCRIPT = 'gsd-antigravity-adapter.js';
const ANTIGRAVITY_HOOK_KEY_PREFIX = 'gsd-';

/** Claude Code tool token -> Antigravity tool name (antigravity.google/docs/hooks.md, matcher is a regex on the tool name). */
const ANTIGRAVITY_TOOL_BY_CLAUDE_TOKEN: Readonly<Record<string, string>> = Object.freeze({
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
  Bash: 'run_command',
  SHELL: 'run_command',
  Agent: 'invoke_subagent',
  Task: 'invoke_subagent',
});

/**
 * Map a Claude `A|B|C` matcher to an anchored Antigravity alternation `^(?:x|y)$`. Tokens without an
 * Antigravity tool (Grep, the lean-ctx MCP tools) are dropped; null when none maps, so the row is not registered.
 */
function mapClaudeMatcherToAntigravity(claudeMatcher: string): string | null {
  const names: string[] = [];
  for (const token of claudeMatcher.split('|')) {
    const name = Object.prototype.hasOwnProperty.call(ANTIGRAVITY_TOOL_BY_CLAUDE_TOKEN, token)
      ? ANTIGRAVITY_TOOL_BY_CLAUDE_TOKEN[token]
      : undefined;
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names.length === 0 ? null : `^(?:${names.join('|')})$`;
}

type AntigravityHookEvent = 'SessionStart' | 'PreToolUse' | 'PostToolUse';

interface AntigravityHookSpec {
  readonly key: string;
  readonly script: string;
  readonly event: AntigravityHookEvent;
  readonly matcher?: string;
  readonly timeout?: number;
  readonly command: string;
}

interface AntigravityHookPlan {
  readonly specs: AntigravityHookSpec[];
  /** Rows not registered, with why (script not staged, or no Antigravity tool in the matcher). */
  readonly skipped: Array<{ file: string; reason: string }>;
  readonly configuredEntrypoints: ConfiguredEntrypoint[];
}

interface AntigravityHooksJsonOpts {
  platform?: string;
  /** #4840: false drops the context monitor row (no statusline metrics writer). */
  contextWarnings?: boolean;
  portableHooks?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** The registrations GSD would write, from SETTINGS_JSON_HOOK_ROWS. `exists(file)` says whether a script is (or will be) staged. */
function planAntigravityHookSpecs(
  targetDir: string,
  hooksJsonPath: string,
  exists: (file: string) => boolean,
  opts: AntigravityHooksJsonOpts,
): AntigravityHookPlan {
  const configuredEntrypoints: ConfiguredEntrypoint[] = [];
  const plan: AntigravityHookPlan = { specs: [], skipped: [], configuredEntrypoints };
  if (!exists(GSD_ANTIGRAVITY_ADAPTER_SCRIPT)) {
    plan.skipped.push({ file: GSD_ANTIGRAVITY_ADAPTER_SCRIPT, reason: 'adapter not staged' });
    return plan;
  }
  const platform = opts.platform || process.platform;
  const win32 = platform === 'win32';
  let base: string | null;
  if (win32) {
    // Windows hooks run through cmd.exe: no POSIX runner substitution, and no `$HOME`, so the path is absolute
    // even for a portable install. Bare `node` first, so cmd.exe does not strip an outer quote pair.
    base = `node "${shellCmdProjection.posixNormalize(targetDir)}/hooks/${GSD_ANTIGRAVITY_ADAPTER_SCRIPT}"`;
    configuredEntrypoints.push({
      runtime: 'antigravity',
      configPath: hooksJsonPath,
      scriptPath: path.join(targetDir, 'hooks', GSD_ANTIGRAVITY_ADAPTER_SCRIPT),
      platform,
      interpreterCandidates: ['node'],
      command: base,
    });
  } else {
    base = buildHookCommand(targetDir, GSD_ANTIGRAVITY_ADAPTER_SCRIPT, {
      runtime: 'antigravity',
      platform,
      portableHooks: opts.portableHooks === true,
      configPath: hooksJsonPath,
      configuredEntrypoints,
    });
  }
  const bash = resolveBashExecutable({ platform, env: opts.env });
  if (base === null) {
    plan.skipped.push({ file: GSD_ANTIGRAVITY_ADAPTER_SCRIPT, reason: 'node executable path unavailable' });
    return plan;
  }
  for (const row of SETTINGS_JSON_HOOK_ROWS) {
    // Claude-only rows (autopause) are never registered on another runtime.
    if ('opts' in row.command && OPTIONAL_COMMAND_KEYS.has(row.command.opts)) continue;
    if (row.file === CONTEXT_MONITOR_HOOK && opts.contextWarnings === false) continue;
    if (!exists(row.file)) {
      plan.skipped.push({ file: row.file, reason: 'script not staged' });
      continue;
    }
    const event: AntigravityHookEvent = row.event === 'SessionStart' ? 'SessionStart' : row.event === 'post' ? 'PostToolUse' : 'PreToolUse';
    let matcher: string | undefined;
    if (event !== 'SessionStart') {
      const mapped = row.matcher === undefined ? null : mapClaudeMatcherToAntigravity(row.matcher);
      if (mapped === null) {
        plan.skipped.push({ file: row.file, reason: 'no Antigravity tool matches' });
        continue;
      }
      matcher = mapped;
    }
    const isShell = row.file.endsWith('.sh');
    if (isShell && bash === null) {
      plan.skipped.push({ file: row.file, reason: BASH_UNAVAILABLE_MESSAGE });
      continue;
    }
    const blocking = event === 'PreToolUse' && row.timeout === 'blocking';
    const timeout = resolveRowTimeout(row.timeout);
    plan.specs.push({
      key: hookStem(row.file),
      script: row.file,
      event,
      ...(matcher === undefined ? {} : { matcher }),
      ...(timeout === undefined ? {} : { timeout }),
      // win32: the adapter is told which bash to start, or PATH could give it the System32 WSL launcher.
      command: `${base} ${event} ${row.file}${blocking ? ' --blocking' : ''}${isShell && win32 ? ` "--bash=${bash}"` : ''}`,
    });
  }
  return plan;
}

function buildAntigravityHookValue(spec: AntigravityHookSpec): Record<string, unknown> {
  const handler: Record<string, unknown> = { type: 'command', command: spec.command };
  if (spec.timeout !== undefined) handler['timeout'] = spec.timeout;
  return {
    [spec.event]: spec.event === 'SessionStart'
      ? [handler]
      : [{ matcher: spec.matcher, hooks: [handler] }],
  };
}

function antigravityHandlerCommands(value: unknown): string[] {
  const commands: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return commands;
  for (const groups of Object.values(value as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups as unknown[]) {
      if (!group || typeof group !== 'object') continue;
      const g = group as Record<string, unknown>;
      if (typeof g['command'] === 'string') commands.push(g['command']);
      if (Array.isArray(g['hooks'])) {
        for (const h of g['hooks'] as unknown[]) {
          if (h && typeof h === 'object' && typeof (h as Record<string, unknown>)['command'] === 'string') {
            commands.push((h as Record<string, string>)['command']);
          }
        }
      }
    }
  }
  return commands;
}

/** A named hook GSD wrote: a `gsd-` key whose handler command runs the GSD adapter. `hooksDir` narrows it to one install. */
function isManagedAntigravityHook(key: string, value: unknown, hooksDir?: string): boolean {
  if (!key.startsWith(ANTIGRAVITY_HOOK_KEY_PREFIX)) return false;
  const needles = hooksDir === undefined
    ? [`/${GSD_ANTIGRAVITY_ADAPTER_SCRIPT}`]
    : [
        `${shellCmdProjection.posixNormalize(hooksDir)}/${GSD_ANTIGRAVITY_ADAPTER_SCRIPT}`,
        `${projectPortableHookBaseDir({ configDir: path.dirname(hooksDir), homeDir: os.homedir() })}/hooks/${GSD_ANTIGRAVITY_ADAPTER_SCRIPT}`,
      ];
  return antigravityHandlerCommands(value).some((command) => needles.some((needle) => command.includes(needle)));
}

/**
 * The hooks.json content after reconciling GSD's named hooks: every entry GSD does not own keeps its place and bytes;
 * GSD's follow in row order. `specs === null` removes this install's hooks. A same-named hook GSD does not own is kept and
 * reported in `foreign` (the GSD one is not written over it).
 */
function planAntigravityHooksJson(
  hooksJsonPath: string,
  specs: readonly AntigravityHookSpec[] | null,
  hooksDir: string,
): { nextContent: string; changed: boolean; shouldWrite: boolean; foreign: string[]; empty: boolean } {
  let current: Record<string, unknown> = {};
  let currentContent: string | null = null;
  if (fs.existsSync(hooksJsonPath)) {
    currentContent = fs.readFileSync(hooksJsonPath, 'utf8');
    if (currentContent.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(currentContent);
      } catch {
        // The parser's own message quotes the file, which is not ours to print.
        throw new Error(`Antigravity hooks.json at "${hooksJsonPath}" is not valid JSON, refusing to change it.`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Antigravity hooks.json at "${hooksJsonPath}" is not a JSON object, refusing to change it.`);
      }
      current = parsed as Record<string, unknown>;
    }
  }
  // Null prototype: a `__proto__` key in the user's file stays an ordinary own key.
  const next = Object.create(null) as Record<string, unknown>;
  // A user's `enabled` on a GSD hook outlives the rewrite.
  const enabled = new Map<string, unknown>();
  for (const [key, value] of Object.entries(current)) {
    const replaceable = specs === null ? isManagedAntigravityHook(key, value, hooksDir) : isManagedAntigravityHook(key, value);
    if (!replaceable) next[key] = value;
    else if (Object.prototype.hasOwnProperty.call(value, 'enabled')) enabled.set(key, (value as Record<string, unknown>)['enabled']);
  }
  const foreign: string[] = [];
  for (const spec of specs || []) {
    if (Object.prototype.hasOwnProperty.call(next, spec.key)) {
      foreign.push(spec.key);
      continue;
    }
    const value = buildAntigravityHookValue(spec);
    next[spec.key] = enabled.has(spec.key) ? { enabled: enabled.get(spec.key), ...value } : value;
  }
  const nextContent = `${JSON.stringify(next, null, 2)}\n`;
  const changed = currentContent !== nextContent;
  const empty = Object.keys(next).length === 0;
  return { nextContent, changed, shouldWrite: changed && (currentContent !== null || !empty), foreign, empty };
}

function antigravityStagedPredicate(targetDir: string): (file: string) => boolean {
  return (file) => fs.existsSync(path.join(targetDir, 'hooks', file));
}

/**
 * #5978 / #6524 parity: refuse, before anything is written, a symlinked hooks.json that would change (without
 * GSD_ALLOW_SYMLINKED_DEST) or a directory that cannot take the temp file. `src` is the install source: the scripts are
 * not staged yet when install() calls this at its start. Throws; returns nothing.
 */
function antigravityHooksJsonInstallPreflight(
  hooksJsonDir: string,
  targetDir: string,
  src: string,
  opts?: AntigravityHooksJsonOpts,
): void {
  const o = opts || {};
  const hooksJsonPath = path.join(hooksJsonDir, 'hooks.json');
  const inSource = (file: string): boolean =>
    fs.existsSync(path.join(src, 'hooks', 'dist', file)) || fs.existsSync(path.join(src, 'hooks', file));
  const plan = planAntigravityHookSpecs(targetDir, hooksJsonPath, inSource, o);
  try {
    if (!planAntigravityHooksJson(hooksJsonPath, plan.specs, path.join(targetDir, 'hooks')).shouldWrite) return;
    resolveHooksJsonDestination(hooksJsonPath, 'Antigravity');
    if (fs.existsSync(hooksJsonPath)) return;
    // Nothing there yet: the nearest directory that exists has to take the new entries.
    let dir = hooksJsonDir;
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  } catch (err) {
    const message = (err as Error).message;
    // `cleanRefusal`: the installer prints the message alone, without a stack trace.
    throw Object.assign(
      new Error(message.includes(hooksJsonPath) ? message : `Antigravity hooks.json at "${hooksJsonPath}" cannot be written: ${message}`),
      { cleanRefusal: true },
    );
  }
}

/** The refusal message when removing GSD's named hooks would change a symlinked hooks.json without the opt-in, else null. */
function antigravityHooksJsonRemovalRefusal(hooksJsonDir: string, targetDir: string): string | null {
  const hooksJsonPath = path.join(hooksJsonDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return null;
  try {
    if (!planAntigravityHooksJson(hooksJsonPath, null, path.join(targetDir, 'hooks')).shouldWrite) return null;
    resolveHooksJsonDestination(hooksJsonPath, 'Antigravity');
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/**
 * Write GSD's named hooks into `<hooksJsonDir>/hooks.json`. The scripts and the adapter are already staged under
 * `<targetDir>/hooks/` by the shared hooks bundle; a row whose script is not there is skipped and reported.
 */
function writeAntigravityHooksJson(
  hooksJsonDir: string,
  targetDir: string,
  src: string,
  opts?: AntigravityHooksJsonOpts,
): { hooksJsonPath: string; changed: boolean; registered: string[]; skipped: Array<{ file: string; reason: string }>; foreign: string[]; configuredEntrypoints: ConfiguredEntrypoint[] } {
  const o = opts || {};
  const hooksJsonPath = path.join(hooksJsonDir, 'hooks.json');
  antigravityHooksJsonInstallPreflight(hooksJsonDir, targetDir, src, o);
  const plan = planAntigravityHookSpecs(targetDir, hooksJsonPath, antigravityStagedPredicate(targetDir), o);
  const result = planAntigravityHooksJson(hooksJsonPath, plan.specs, path.join(targetDir, 'hooks'));
  if (result.shouldWrite) {
    fs.mkdirSync(hooksJsonDir, { recursive: true });
    atomicWriteFileSync(resolveHooksJsonDestination(hooksJsonPath, 'Antigravity'), result.nextContent, 'utf8');
  }
  return {
    hooksJsonPath,
    changed: result.changed,
    registered: plan.specs.map((s) => s.key).filter((k) => !result.foreign.includes(k)),
    skipped: plan.skipped,
    foreign: result.foreign,
    configuredEntrypoints: plan.configuredEntrypoints,
  };
}

/** Remove this install's GSD named hooks; the file goes only when nothing else remains (a symlink is emptied, never unlinked). */
function removeAntigravityHooksJson(hooksJsonDir: string, targetDir: string): { changed: boolean } {
  const hooksJsonPath = path.join(hooksJsonDir, 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return { changed: false };
  const result = planAntigravityHooksJson(hooksJsonPath, null, path.join(targetDir, 'hooks'));
  if (!result.changed) return { changed: false };
  atomicWriteFileSync(resolveHooksJsonDestination(hooksJsonPath, 'Antigravity'), result.nextContent, 'utf8');
  if (result.empty && !fs.lstatSync(hooksJsonPath).isSymbolicLink()) fs.unlinkSync(hooksJsonPath);
  return { changed: true };
}

// ---------------------------------------------------------------------------
// Copilot hook functions
// ---------------------------------------------------------------------------

function buildCopilotHookConfig(): Record<string, unknown> {
  return {
    version: 1,
    hooks: {
      sessionStart: [
        {
          type: 'command',
          bash: GSD_COPILOT_SESSION_HOOK_BASH,
          powershell: GSD_COPILOT_SESSION_HOOK_PWSH,
          timeoutSec: 10,
        },
      ],
      // #2099 UPGRADE 1: multi-event hook bus — preToolUse (worktree/read-safety
      // advisory), postToolUse (context-monitor advisory), userPromptSubmitted
      // (prompt-guard advisory), sessionEnd (session-finalize advisory).
      preToolUse: [
        {
          type: 'command',
          bash: GSD_COPILOT_PRE_TOOL_HOOK_BASH,
          powershell: GSD_COPILOT_PRE_TOOL_HOOK_PWSH,
          timeoutSec: 10,
        },
      ],
      postToolUse: [
        {
          type: 'command',
          bash: GSD_COPILOT_POST_TOOL_HOOK_BASH,
          powershell: GSD_COPILOT_POST_TOOL_HOOK_PWSH,
          timeoutSec: 10,
        },
      ],
      userPromptSubmitted: [
        {
          type: 'command',
          bash: GSD_COPILOT_PROMPT_SUBMIT_HOOK_BASH,
          powershell: GSD_COPILOT_PROMPT_SUBMIT_HOOK_PWSH,
          timeoutSec: 10,
        },
      ],
      sessionEnd: [
        {
          type: 'command',
          bash: GSD_COPILOT_SESSION_END_HOOK_BASH,
          powershell: GSD_COPILOT_SESSION_END_HOOK_PWSH,
          timeoutSec: 10,
        },
      ],
    },
  };
}

function writeCopilotHookConfig(targetDir: string): string {
  const hooksDir = path.join(targetDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = installFilePlan.copilotHookEntry(targetDir).dest;
  fs.writeFileSync(hookPath, JSON.stringify(buildCopilotHookConfig(), null, 2) + '\n');
  return hookPath;
}

// ---------------------------------------------------------------------------
// applySettingsJsonHooks
//
// MUTATES `settings` by reference — registers all GSD-managed hook entries
// into settings.hooks.* for runtimes that use a settings.json hook surface
// (Claude Code, Antigravity, Qwen Code, and others).
// Skipped entirely for runtimes whose hooksSurface descriptor field is 'none'
// (opencode and kilo, which have their own hook surface).
//
// Extracted from the `if (!isOpencode && !isKilo) { … }` block inside
// install() (ADR-857 phase 5f-1b).  The hook-skip guard is now descriptor-driven
// (ADR-857 phase 5g drive 3): pass opts.hooksSurface from the runtime descriptor
// instead of deriving isOpencode/isKilo from the runtime name.
//
// @param settings  - The settings object already read from disk. Mutated in place.
// @param opts      - Closure values the block read from install()'s scope.
//   runtime                   - runtime ID string (e.g. 'claude', 'antigravity', 'qwen')
//   hooksSurface              - descriptor hooksSurface field ('settings-json'|'none'|…); if !== 'none', hooks are written
//   isGlobal                  - true for global installs
//   targetDir                 - absolute path to the runtime config dir
//   postToolEvent             - 'PostToolUse' | 'AfterTool' (pre-computed by caller from descriptor)
//   hookEvents                - registry hookEvents dialect ('gemini'|'claude'|undefined)
//   updateCheckCommand        - command string or null
//   contextMonitorCommand     - command string or null
//   promptGuardCommand        - command string or null
//   readGuardCommand          - command string or null
//   readInjectionScannerCommand - command string or null
//   configReloadCommand       - command string or null
//   pauseHookCommand          - autopause Stop hook command string or null (optional; absent registers nothing)
//   resumeHookCommand         - autopause SessionStart(clear) resume hook command string or null (optional; absent registers nothing)
//   hookOpts                  - { portableHooks, runtime } passed to buildHookCommand
//   localCmd                  - (hookFile: string) => string|null
//   localShellCmd             - (hookFile: string) => string|null
// ---------------------------------------------------------------------------

interface ApplySettingsJsonHooksOpts {
  runtime: string;
  isGlobal: boolean;
  targetDir: string;
  postToolEvent: string;
  /** ADR-857 phase 5f-2: hookEvents dialect from the registry descriptor ('gemini'|'claude'|undefined). */
  hookEvents?: string;
  /** ADR-857 phase 5f-3: extended hook event names from the registry descriptor. */
  extendedHookEvents?: string[];
  /** ADR-857 phase 5g drive 3: hooksSurface from the runtime descriptor ('settings-json'|'none'|…). */
  hooksSurface?: string;
  updateCheckCommand: string | null;
  contextMonitorCommand: string | null;
  promptGuardCommand: string | null;
  readGuardCommand: string | null;
  readInjectionScannerCommand: string | null;
  configReloadCommand: string | null;
  /** #7027: the autopause Stop hook command. Optional so an installer that predates the key registers nothing. */
  pauseHookCommand?: string | null;
  /** #7028: the autopause SessionStart(clear) resume hook command. Optional for the same reason. */
  resumeHookCommand?: string | null;
  hookOpts: BuildHookCommandOpts;
  localCmd: (hookFile: string) => string | null;
  localShellCmd: (hookFile: string) => string | null;
  /** #7539: the hooks of the shared settings.json, when the written file is another one; only read, for the lines. */
  sharedHooks?: Record<string, unknown>;
  /**
   * #4840: false when the runtime declares `context-warnings` unsupported
   * (`hostBehaviors.unsupportedFeatures`) — it has no statusline writer for the
   * metrics bridge file `gsd-context-monitor.js` reads, so the hook could never
   * warn. The monitor is then not registered, and a registration left by an
   * earlier install is stripped. Absent means supported.
   */
  contextWarnings?: boolean;
}

// ---------------------------------------------------------------------------
// The settings-json hook registration tables (#5207, ADR-5057 §5).
//
// Hook registration inside the `settings-json` hooksSurface adapter is data:
// one row per managed hook, consumed by ONE loop (applySettingsJsonHookTables).
// A hook is added by adding a row; there is no per-hook branch to copy. Rows
// are listed in registration order — SessionStart / post-tool / pre-tool event
// arrays are created, and entries pushed, in this order, which is observable
// in the settings.json users diff.
// ---------------------------------------------------------------------------

type SettingsJsonHookEvent = 'SessionStart' | 'post' | 'pre';

type SettingsJsonCommandKey =
  | 'updateCheckCommand'
  | 'contextMonitorCommand'
  | 'promptGuardCommand'
  | 'readGuardCommand'
  | 'readInjectionScannerCommand'
  | 'configReloadCommand'
  | 'pauseHookCommand'
  | 'resumeHookCommand';

interface SettingsJsonHookRow {
  /** Hook script basename under <targetDir>/hooks/; its extension-less stem is what `registersHook` matches. */
  readonly file: string;
  /** `post`/`pre` resolve to the descriptor's PostToolUse/AfterTool and PreToolUse/BeforeTool dialect. */
  readonly event: SettingsJsonHookEvent;
  readonly matcher?: string;
  /** Seconds, or 'blocking' for BLOCKING_GUARD_TIMEOUT_S (#3981). Omitted → no timeout key. */
  readonly timeout?: number | 'blocking';
  /** `opts`: a command the caller pre-built; `build`: built here (global → buildHookCommand, local → localCmd / localShellCmd). */
  readonly command: { readonly opts: SettingsJsonCommandKey } | { readonly build: 'js' | 'sh' };
  readonly configuredMessage: string;
  readonly skipLabel: string;
  /** What to do when the hook is already registered. */
  readonly onPresent?: { readonly kind: 'migrate-matcher-timeout' | 'repair-matcher'; readonly message: string };
  /** Warning appended after "Skipped <label> —" when the file exists but no command could be built. */
  readonly noCommandMessage?: string;
}

interface SettingsJsonExtendedRow {
  readonly event: string;
  readonly file: string;
  readonly command: { readonly opts: SettingsJsonCommandKey };
  readonly matcher?: string;
  readonly timeout: number;
  readonly configuredMessage: string;
  /** Append "(<runtime capability title>)" to the configured message. */
  readonly runtimeLabelSuffix?: boolean;
  readonly noCommandMessage?: string;
}

interface SettingsJsonHookTables {
  readonly rows: readonly SettingsJsonHookRow[];
  readonly extendedRows: readonly SettingsJsonExtendedRow[];
}

const BASH_UNAVAILABLE_MESSAGE = 'Bash executable path unavailable (#3393)';

// #6982: the tools whose payload is a shell command, as one matcher segment. `Bash`, then the tools hooks/lib/shell-tool-command.js maps to
// the Bash payload (lean-ctx's ctx_shell, ctx_execute and ctx_call); tests/shell-tool-guard-coverage.test.cjs binds this list to that module.
const SHELL_TOOL_MATCHER = ['Bash', 'mcp__lean-ctx__ctx_shell', 'mcp__lean-ctx__ctx_execute', 'mcp__lean-ctx__ctx_call'].join('|');

// The tables are exported as a contract; freeze every row (and its nested
// objects) so no consumer can mutate a matcher or timeout at runtime.
function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') deepFreeze(child as object);
  }
  return Object.freeze(value);
}

const SETTINGS_JSON_HOOK_ROWS: readonly SettingsJsonHookRow[] = deepFreeze([
  // Guard: only register if the hook file was actually installed (#1754, #1817).
  { file: 'gsd-check-update.js', event: 'SessionStart', command: { opts: 'updateCheckCommand' },
    configuredMessage: 'Configured update check hook', skipLabel: 'update check hook' },
  // #5465: persists the gsd-core bin directory on PATH through $CLAUDE_ENV_FILE (SessionStart-only).
  { file: 'gsd-path-export.js', event: 'SessionStart', timeout: 5, command: { build: 'js' },
    configuredMessage: 'Configured PATH persistence hook', skipLabel: 'PATH persistence hook' },
  // #7028: the autopause resume hook. SessionStart(clear) only; Claude-only (the installer omits the key elsewhere).
  { file: 'gsd-resume-hook.js', event: 'SessionStart', matcher: 'clear', timeout: 30, command: { opts: 'resumeHookCommand' },
    configuredMessage: 'Configured SessionStart(clear) autopause resume hook (inert unless autopause.enabled)', skipLabel: 'autopause resume hook' },
  { file: 'gsd-context-monitor.js', event: 'post', matcher: 'Bash|Edit|Write|MultiEdit|Agent|Task', timeout: 10,
    command: { opts: 'contextMonitorCommand' },
    configuredMessage: 'Configured context window monitor hook', skipLabel: 'context monitor hook',
    onPresent: { kind: 'migrate-matcher-timeout', message: 'Updated context monitor hook (added matcher + timeout)' } },
  { file: 'gsd-prompt-guard.js', event: 'pre', matcher: 'Write|Edit', timeout: 'blocking',
    command: { opts: 'promptGuardCommand' },
    configuredMessage: 'Configured prompt injection guard hook', skipLabel: 'prompt guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated prompt injection guard registration (#7539)' } },
  // Read-before-edit guidance (#1628): advisory-only, does not block.
  { file: 'gsd-read-guard.js', event: 'pre', matcher: 'Write|Edit', timeout: 5,
    command: { opts: 'readGuardCommand' },
    configuredMessage: 'Configured read-before-edit guard hook', skipLabel: 'read guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated read-before-edit guard registration (#7539)' } },
  // Read-time prompt injection scanning (#2201).
  { file: 'gsd-read-injection-scanner.js', event: 'post', matcher: 'Read', timeout: 5,
    command: { opts: 'readInjectionScannerCommand' },
    configuredMessage: 'Configured read injection scanner hook', skipLabel: 'read injection scanner hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated read injection scanner registration (#7539)' } },
  // Community hooks — registered on install but opt-in at runtime via .planning/config.json.
  { file: 'gsd-workflow-guard.js', event: 'pre', matcher: `${SHELL_TOOL_MATCHER}|Edit|Write|MultiEdit`, timeout: 'blocking',
    command: { build: 'js' },
    configuredMessage: 'Configured workflow guard hook (opt-in via hooks.workflow_guard)', skipLabel: 'workflow guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated workflow guard hook matcher' } },
  // Worktree absolute-path safety (#260).
  { file: 'gsd-worktree-path-guard.js', event: 'pre', matcher: 'Write|Edit|MultiEdit', timeout: 'blocking',
    command: { build: 'js' },
    configuredMessage: 'Configured worktree path guard hook', skipLabel: 'worktree path guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated worktree path guard registration (#7539)' } },
  // Agent-dispatch isolation (#3045); matcher widened to Agent|Task (#3045 MAJOR 1).
  { file: 'gsd-agent-isolation-guard.js', event: 'pre', matcher: 'Agent|Task', timeout: 'blocking',
    command: { build: 'js' },
    configuredMessage: 'Configured agent isolation dispatch guard hook', skipLabel: 'agent isolation guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated agent isolation guard registration (#7539)' } },
  // Catastrophic-shrink protection (#2255, fix 3 of #973).
  { file: 'gsd-write-guard.js', event: 'pre', matcher: 'Write', timeout: 'blocking',
    command: { build: 'js' },
    configuredMessage: 'Configured write guard hook (catastrophic-shrink protection)', skipLabel: 'write guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated write guard registration (#7539)' } },
  // Secret-file read protection (#4221).
  { file: 'gsd-secret-read-guard.js', event: 'pre', matcher: `Read|Grep|${SHELL_TOOL_MATCHER}`, timeout: 'blocking',
    command: { build: 'js' },
    configuredMessage: 'Configured secret read guard hook (.env / .secrets read protection)', skipLabel: 'secret read guard hook',
    onPresent: { kind: 'repair-matcher', message: 'Updated secret read guard hook matcher (#6982)' } },
  // The four `.sh` rows: their built commands also feed the #3329 reconcile.
  { file: 'gsd-validate-commit.sh', event: 'pre', matcher: SHELL_TOOL_MATCHER, timeout: 'blocking',
    command: { build: 'sh' },
    configuredMessage: 'Configured commit validation hook (opt-in via config)', skipLabel: 'commit validation hook',
    noCommandMessage: BASH_UNAVAILABLE_MESSAGE,
    onPresent: { kind: 'repair-matcher', message: 'Updated commit validation hook matcher (#6982)' } },
  { file: 'gsd-graphify-update.sh', event: 'post', matcher: 'Bash', timeout: 5,
    command: { build: 'sh' },
    configuredMessage: 'Configured graphify auto-update hook (opt-in via graphify.auto_update)', skipLabel: 'graphify auto-update hook',
    noCommandMessage: BASH_UNAVAILABLE_MESSAGE },
  { file: 'gsd-session-state.sh', event: 'SessionStart',
    command: { build: 'sh' },
    configuredMessage: 'Configured session state orientation hook (opt-in via config)', skipLabel: 'session state hook',
    noCommandMessage: BASH_UNAVAILABLE_MESSAGE },
  { file: 'gsd-phase-boundary.sh', event: 'post', matcher: 'Write|Edit', timeout: 5,
    command: { build: 'sh' },
    configuredMessage: 'Configured phase boundary detection hook (opt-in via config)', skipLabel: 'phase boundary hook',
    noCommandMessage: BASH_UNAVAILABLE_MESSAGE },
]);

// Extended lifecycle events are descriptor-gated (`extendedHookEvents`): a row
// registers only for runtimes whose descriptor lists its event. SubagentStart
// is qwen/codebuddy-only today; the Before/After Agent/Model rows are an inert
// seam (no runtime declares them) that re-activates if one does (#776, #1928).
// FileChanged hot-reloads the gsd config on .planning/config.json edits.
function contextMonitorRow(event: string, runtimeLabelSuffix: boolean): SettingsJsonExtendedRow {
  return {
    event,
    file: 'gsd-context-monitor.js',
    command: { opts: 'contextMonitorCommand' },
    timeout: 10,
    configuredMessage: `Configured ${event} context monitor hook`,
    ...(runtimeLabelSuffix ? { runtimeLabelSuffix } : {}),
  };
}

const SETTINGS_JSON_EXTENDED_ROWS: readonly SettingsJsonExtendedRow[] = deepFreeze([
  contextMonitorRow('SubagentStop', true),
  contextMonitorRow('Stop', true),
  contextMonitorRow('PreCompact', true),
  contextMonitorRow('SubagentStart', true),
  contextMonitorRow('BeforeAgent', false),
  contextMonitorRow('AfterAgent', false),
  contextMonitorRow('BeforeModel', false),
  { event: 'Stop', file: 'gsd-pause-hook.js', command: { opts: 'pauseHookCommand' }, timeout: 10,
    configuredMessage: 'Configured Stop autopause hook (inert unless autopause.enabled)', runtimeLabelSuffix: true },
  { event: 'FileChanged', file: 'gsd-config-reload.js', command: { opts: 'configReloadCommand' }, matcher: 'config.json', timeout: 8,
    configuredMessage: 'Configured FileChanged config-reload hook (Claude Code)',
    noCommandMessage: 'Node executable path unavailable' },
]);

function hookStem(file: string): string {
  return file.replace(/\.(?:js|sh)$/, '');
}

/* eslint-disable @typescript-eslint/no-unsafe-member-access,
                  @typescript-eslint/no-unsafe-call,
                  @typescript-eslint/no-unsafe-assignment,
                  @typescript-eslint/no-explicit-any */
function resolveRowTimeout(timeout: number | 'blocking' | undefined): number | undefined {
  return timeout === 'blocking' ? BLOCKING_GUARD_TIMEOUT_S : timeout;
}

/** Command keys an installer may omit entirely: a row for one registers nothing and warns about nothing (#7027). */
const OPTIONAL_COMMAND_KEYS: ReadonlySet<SettingsJsonCommandKey> = new Set<SettingsJsonCommandKey>(['pauseHookCommand', 'resumeHookCommand']);

function resolveRowCommand(row: SettingsJsonHookRow, opts: ApplySettingsJsonHooksOpts): string | null {
  if ('opts' in row.command) return opts[row.command.opts] ?? null;
  if (opts.isGlobal) return buildHookCommand(opts.targetDir, row.file, opts.hookOpts);
  return row.command.build === 'sh' ? opts.localShellCmd(row.file) : opts.localCmd(row.file);
}

/** #7329: a matcher that names tools only, so what it runs on can be compared. */
const TOOL_LIST_MATCHER = /^[\w-]+(?:\|[\w-]+)*$/;

/** Whether a group under `have` runs for every call a group under `need` runs for. */
function matcherCovers(have: unknown, need: unknown): boolean {
  const normalize = (matcher: unknown) => (matcher === undefined || matcher === '*' ? '' : matcher);
  const wide = normalize(have);
  const narrow = normalize(need);
  if (wide === '' || wide === narrow) return true;
  if (typeof wide !== 'string' || typeof narrow !== 'string'
    || !TOOL_LIST_MATCHER.test(wide) || !TOOL_LIST_MATCHER.test(narrow)) return false;
  const tools = new Set(wide.split('|'));
  return narrow.split('|').every((tool) => tools.has(tool));
}

/** A hook by every field but `timeout` and `statusMessage`. */
function hookIdentity(h: HookEntry): unknown {
  return keyOf({ ...h, timeout: undefined, statusMessage: undefined }, h);
}

/**
 * #7329: the hooks of one event, each identity with the matchers that hold it and the timeouts held there, so that
 * asking whether a hook is held does not search every group again. Commands are compared as given: a caller that takes
 * two spellings of a call for one hook passes both through comparedByScript.
 */
function indexHooks(groups: any[]) {
  const held = new Map<unknown, Map<unknown, unknown[]>>();
  const count = (matcher: unknown, h: HookEntry, by: 1 | -1): void => {
    const identity = hookIdentity(h);
    const matchers = held.get(identity) ?? new Map<unknown, unknown[]>();
    held.set(identity, matchers);
    const timeouts = matchers.get(matcher) ?? [];
    matchers.set(matcher, timeouts);
    if (by > 0) timeouts.push(h.timeout);
    else timeouts.splice(timeouts.indexOf(h.timeout), 1);
    if (timeouts.length === 0) matchers.delete(matcher);
  };
  const index = {
    add: (matcher: unknown, h: HookEntry): void => count(matcher, h, 1),
    remove: (matcher: unknown, h: HookEntry): void => count(matcher, h, -1),
    /**
     * Whether this very hook is held, under a matcher that covers `matcher`, with a timeout that may stand in for its
     * own (mayStandInFor, given the row's `rowTimeout`).
     */
    covers: (matcher: unknown, h: HookEntry, rowTimeout: number | undefined): boolean => {
      for (const [have, timeouts] of held.get(hookIdentity(h)) ?? []) {
        if (matcherCovers(have, matcher) && timeouts.some((timeout) => mayStandInFor({ timeout }, h, rowTimeout))) return true;
      }
      return false;
    },
  };
  for (const group of groups) {
    if (group && Array.isArray(group.hooks)) for (const h of group.hooks as HookEntry[]) index.add(group.matcher, h);
  }
  return index;
}

/** Hook fields under which a hook does not run, or does not block, every time its group matches. */
const LIMITING_HOOK_FIELDS = ['if', 'async', 'asyncRewake', 'once'] as const;

/** #7329: whether a hook runs, and blocks, every time its group matches. */
function runsEveryTime(h: HookEntry): boolean {
  const fields = h as Record<string, unknown>;
  return fields['type'] === 'command' && h.args === undefined && !LIMITING_HOOK_FIELDS.some((field) => fields[field]);
}

/**
 * #7329: where a script is, loosely: it only picks the calls that are rewritten to the command this install writes, so a
 * wrong match replaces that call with this install's working command. `projectDir` is set for a local install, whose
 * paths are then relative.
 */
function looseScriptPath(scriptPath: string, projectDir: string | null): string {
  const slashed = (text: string) => forwardSlashes(text.replace(/["']/g, ''));
  const full = slashed(scriptPath).replace(/^(?:\$\{?HOME\}?|~)(?=\/)/, () => slashed(os.homedir()));
  if (projectDir === null) return full;
  const root = `${slashed(projectDir)}/`;
  const relative = full.startsWith(root) ? full.slice(root.length) : full;
  return path.posix.normalize(relative.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?\//, ''));
}

/** #7329: whether a hook is nothing but a call of the row's script. */
function callsRowScript(h: HookEntry, stem: string, installDir: string): boolean {
  return Boolean(h) && gsdHookCallFile(h, { installDir })?.replace(/\.(?:js|sh|cmd)$/, '') === stem;
}

/**
 * #7539: whether a hook may stand in for the row's own registration: it is the command this install writes, a working
 * call of the script, or an args or url entry of it. `ownScript` also asks that a call names this install's script,
 * for the rows nothing later repairs: a call of another path may be dead, and only this install's is known to work.
 */
function countsAsRegistered(h: Record<string, unknown>, stem: string, installDir: string,
  { isGlobal, standsIn, command = null, ownScript = false }:
    { isGlobal: boolean; standsIn: (h: HookCall) => boolean; command?: string | null; ownScript?: boolean }): boolean {
  if (!registersHook(h, stem, installDir, isGlobal)) return Boolean(h) && command !== null && h['command'] === command;
  if (hasArgs(h) || !callsRowScript(h, stem, installDir)) return true;
  // Where there is no command to write (none can be built, or the script is missing) nothing would be added.
  if (command === null && ownScript && gsdHookWorks(h, { installDir }) && callsOwnScript(h, installDir, isGlobal)) return true;
  if (h['command'] === command) {
    return h['shell'] === undefined || h['shell'] === (isPowerShellRunnerCommand(command) ? 'powershell' : 'bash');
  }
  return standsIn(h) && (!ownScript || callsOwnScript(h, installDir, isGlobal));
}

/** #7539: whether a hook that calls a script calls one in this install's hooks folder. */
function callsOwnScript(h: Record<string, unknown>, installDir: string, isGlobal: boolean): boolean {
  return installHookFile(gsdHookCallPath(h, { installDir }) as string, installDir, { isGlobal, relative: true }) !== null;
}

/** Whether `text` holds the script name `stem` as a word of its own. */
function namesScript(text: unknown, stem: string): boolean {
  return typeof text === 'string' && new RegExp(`(?<![\\w-])${escapeRegex(stem)}(?![\\w-])`).test(text);
}

/** The hooks of one event's groups. */
function hooksOfGroups(entries: unknown): Record<string, unknown>[] {
  return (Array.isArray(entries) ? entries as ({ hooks?: unknown } | null)[] : [])
    .flatMap((entry) => (entry && Array.isArray(entry.hooks) ? entry.hooks as Record<string, unknown>[] : []));
}

/**
 * #7539: after uninstall removed the scripts `removedFiles`, say which hooks and statusLine stay although they name
 * one. Never the command text: it can hold secrets. The event name is the file's, so it is printed escaped.
 */
function noteKeptHooks(settings: any, removedFiles: readonly string[], installDir: string, isGlobal: boolean): void {
  const events = Object.entries((settings.hooks || {}) as Record<string, unknown>).flatMap(([event, entries]) =>
    hooksOfGroups(entries).map((h) => [event, h] as const));
  for (const [where, h] of [['statusLine', settings.statusLine] as const, ...events]) {
    if (!h || typeof h !== 'object') continue;
    const hook = h as Record<string, unknown>;
    const place = gsdScriptPlace(hook, installDir, isGlobal);
    if (place === 'other' || place === 'unresolved' || place === 'gone') {
      console.log(`  ${yellow}i${reset}  ${configFileRead.printablePath(where)}: kept an entry that calls ${gsdHookCallFile(hook, { installDir })} ${PLACE_WORDS[place]}`);
      continue;
    }
    const texts = [hook['command'], hook['url'], ...(Array.isArray(hook['args']) ? hook['args'] as unknown[] : [])];
    const named = removedFiles.filter((file) => texts.some((t) => typeof t === 'string'
      && new RegExp(`(?<![\\w.-])${escapeRegex(file)}(?![\\w-]|\\.\\w)`).test(t)));
    if (named.length > 0) {
      console.log(`  ${yellow}i${reset}  ${configFileRead.printablePath(where)}: kept an entry that names ${named.join(', ')} — GSD removed that script, so check the entry`);
    }
  }
}

const PLACE_WORDS = {
  other: 'in another folder', unresolved: 'at a path GSD cannot resolve here', gone: 'at a path where there is no file',
} as const;

/**
 * #7540, #7539: GSD registered its own hook for `file` in this event. Say for every other entry that names it, passes
 * it, or calls it elsewhere, in the written file and in the shared one, without its command text. Calls of a missing
 * script get one line per file instead (noteMissingScriptCalls).
 */
function noteMentioningHooks(entries: any[], event: string, file: string,
  { installDir, isGlobal, sharedHooks }: { installDir: string; isGlobal: boolean; sharedHooks?: Record<string, unknown> }): void {
  const stem = hookStem(file);
  const note = (h: Record<string, unknown>, shared: boolean): void => {
    const hook = shared ? 'a hook in settings.json' : 'a hook';
    const say = (what: string): void => console.log(`  ${yellow}⚠${reset}  ${configFileRead.printablePath(event)}: ${hook} ${what} — GSD registered its own beside it and left that hook unchanged, so the script may run twice`);
    const place = installDir && callsRowScript(h, stem, installDir) ? gsdScriptPlace(h, installDir, isGlobal) : null;
    if (place === 'gone') return;
    if (!registersHook(h, stem, installDir, isGlobal)) {
      if ([h['command'], h['url'], ...(Array.isArray(h['args']) ? h['args'] as unknown[] : [])].some((t) => namesScript(t, stem))) {
        say(`names ${file} but is not a plain call of it`);
      }
    } else if (hasArgs(h) || !callsRowScript(h, stem, installDir)) {
      say(`passes ${file} in args or url`);
    } else if (place === 'other' || place === 'unresolved') {
      say(`calls ${file} ${PLACE_WORDS[place]}`);
    } else if (!runsEveryTime(h)) {
      say(`runs ${file} only under a condition or in the background`);
    } else if (shared) {
      say(`calls ${file}`);
    }
  };
  for (const h of hooksOfGroups(entries)) if (h) note(h, false);
  for (const h of hooksOfGroups(sharedHooks?.[event])) if (h) note(h, true);
}

/**
 * #7539: one line for the calls of GSD scripts in a settings file that have no file on this machine, and one for such a
 * statusLine. They stay: the folder may have been renamed, or another machine may use it under that path.
 */
function noteMissingScriptCalls(settings: any, fileName: string,
  { installDir, isGlobal }: { installDir: string; isGlobal: boolean }): void {
  const gone = (h: unknown): boolean => Boolean(h) && typeof h === 'object'
    && gsdScriptPlace(h as Record<string, unknown>, installDir, isGlobal) === 'gone';
  const say = (what: string, left: 'it' | 'them'): void => {
    const advice = isGlobal
      ? `remove ${left} from the file; if another machine uses this folder under that path, then reinstall with --portable-hooks`
      : `remove ${left} from the file if the folder was renamed or moved`;
    console.log(`  ${yellow}⚠${reset}  ${fileName}: ${what} at a path where there is no file here — left as ${left === 'it' ? 'it is' : 'they are'}; ${advice}`);
  };
  const count = Object.values((settings?.hooks || {}) as Record<string, unknown>)
    .reduce<number>((n, entries) => n + hooksOfGroups(entries).filter(gone).length, 0);
  if (count === 1) say('1 hook calls a GSD script', 'it');
  else if (count > 1) say(`${count} hooks call GSD scripts`, 'them');
  const statusLine = settings?.statusLine as Record<string, unknown> | undefined;
  if (gone(statusLine)) say(`the statusLine calls ${gsdHookCallFile(statusLine as Record<string, unknown>, { installDir })}`, 'it');
}

/**
 * #7539: a call with no file on this machine is left exactly as written: another machine that shares the file may run
 * it, so nothing here changes its command, timeout or matcher.
 */
function isGoneCall(h: HookEntry | undefined, installDir: string | undefined, isGlobal: boolean): boolean {
  return Boolean(h) && Boolean(installDir)
    && gsdScriptPlace(h as unknown as Record<string, unknown>, installDir as string, isGlobal) === 'gone';
}

/** The hooks of every event, and the statusLine. */
function settingsCalls(settings: any): HookEntry[] {
  const hooks = Object.values((settings?.hooks || {}) as Record<string, unknown>).flatMap(hooksOfGroups);
  return [...hooks, settings?.statusLine].filter((h) => Boolean(h) && typeof h === 'object') as HookEntry[];
}

/** A plain, unconditional, working call of a GSD script of this global install: the file it calls, else null. */
function ownWorkingCall(h: HookEntry, installDir: string, isGlobal = true): string | null {
  if (!runsEveryTime(h) || hasArgs(h as unknown as Record<string, unknown>) || !gsdHookWorks(h, { installDir })
    || gsdScriptPlace(h, installDir, isGlobal) !== 'own') return null;
  return gsdHookCallFile(h, { installDir });
}

/**
 * #7539, #3662: whether the settings already hold a --portable-hooks install. The calls counted are GSD's own plain,
 * working ones, without a statusLine that has no `$HOME` path: Claude's on Windows is always absolute. It does when one
 * is the gsd-node-runner.sh resolver, which only GSD writes; or when the PowerShell calls with a `$HOME` path are more
 * than half of them; or when there are at least two and every one is a `$HOME` path, as older versions wrote it. A
 * PowerShell `$HOME` call alone says nothing: on Windows the runner rewrite gives a hand-written `$HOME` call that
 * form. Asked once per install, so that a reinstall without the flag keeps every command portable.
 */
function keepsPortableHooks(settings: any, installDir: string): boolean {
  const calls = settingsCalls(settings).filter((h) => ownWorkingCall(h, installDir) !== null).map((h) => {
    const command = String(h.command).trim();
    const spelled = (gsdHookCallPath(h, { installDir }) as string).startsWith('$HOME/');
    return { h, spelled, resolver: RESOLVER_RUNNER_COMMAND.test(command), powerShell: spelled && isPowerShellRunnerCommand(command) };
  }).filter((call) => call.spelled || call.h !== settings.statusLine);
  return calls.some((call) => call.resolver) || calls.filter((call) => call.powerShell).length * 2 > calls.length
    || (calls.length > 1 && calls.every((call) => call.spelled));
}

/** keepsPortableHooks for Antigravity's hooks.json, whose commands run the adapter with arguments. */
function keepsPortableAntigravityHooks(hooksJsonDir: string, targetDir: string): boolean {
  let current: unknown;
  try {
    current = JSON.parse(fs.readFileSync(path.join(hooksJsonDir, 'hooks.json'), 'utf8'));
  } catch {
    return false; // no file, or one the preflight refuses
  }
  if (!current || typeof current !== 'object') return false;
  return Object.entries(current as Record<string, unknown>).some(([key, value]) =>
    isManagedAntigravityHook(key, value, path.join(targetDir, 'hooks'))
    && antigravityHandlerCommands(value).some((command) => RESOLVER_RUNNER_COMMAND.test(command.trim())));
}

/** keepsPortableHooks for Kimi's config.toml: the commands of GSD's own block. */
function keepsPortableKimiHooks(configPath: string, hooksRoot: string): boolean {
  let content: string;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return false;
  }
  const begin = content.indexOf(KIMI_HOOKS_TOML_MARKER_BEGIN);
  const end = content.indexOf(KIMI_HOOKS_TOML_MARKER_END, begin);
  if (begin === -1 || end === -1) return false;
  const hooks = [...content.slice(begin, end).matchAll(/^command = (".*")\r?$/gm)].flatMap((found) => {
    try {
      return [{ type: 'command', command: JSON.parse(found[1]) as string }]; // the escapes GSD writes are JSON's
    } catch {
      return [];
    }
  });
  return keepsPortableHooks({ hooks: { kimi: [{ hooks }] } }, hooksRoot);
}

/**
 * #7539: a portable install is portable throughout. Every own, unconditional, working call of a GSD script gets the
 * command this install writes for it (`build`); timeout, matcher and position stay. Returns whether anything changed.
 */
function makeHooksPortable(settings: any, installDir: string,
  build: (file: string, statusLine: boolean) => string | null): boolean {
  let changed = false;
  for (const h of settingsCalls(settings)) {
    const file = ownWorkingCall(h, installDir);
    if (file === null || !fs.existsSync(path.join(installDir, 'hooks', file))) continue;
    const command = build(file, h === settings.statusLine);
    if (!command) continue;
    const shell = isPowerShellRunnerCommand(command) ? 'powershell' : undefined;
    if (h.command === command && h.shell === shell) continue;
    h.command = command;
    if (shell) h.shell = shell;
    else delete h.shell;
    changed = true;
  }
  return changed;
}

/**
 * #7539: a working call of this install's own script that is not today's command becomes it, so that what an older
 * installer or the user wrote is not joined by a second call. Today's command with another node path stays (#3662), and
 * so does a call through `sh` or `zsh`, one whose `shell` key names another shell, and whatever ownWorkingCall does not
 * take (a condition, args, a script that is not there). Returns the hooks it changed.
 */
function writeTodaysCalls(settings: unknown, installDir: string, isGlobal: boolean,
  standsIn: (h: HookCall) => boolean,
  commandFor: (file: string, statusLine: boolean) => string | null | undefined): Set<HookEntry> {
  const changed = new Set<HookEntry>();
  const statusLine = (settings as { statusLine?: HookEntry }).statusLine;
  for (const h of settingsCalls(settings)) {
    if (!isThisInstallsHook(h, installDir, isGlobal) || standsIn({ ...h, shell: undefined })) continue;
    const file = ownWorkingCall(h, installDir, isGlobal);
    if (file === null || !fs.existsSync(path.join(installDir, 'hooks', file))) continue;
    const command = commandFor(file, h === statusLine);
    if (!command || h.command === command) continue;
    if (h.shell !== undefined && h.shell !== (isPowerShellRunnerCommand(command) ? 'powershell' : 'bash')) continue;
    const runner = String(h.command).match(/^[ \t]*("[^"]*"|[^\s"']+)[ \t]/)?.[1];
    if (runner !== undefined && /(?:^|[\\/"])z?sh(?:\.exe)?"?$/i.test(runner)) continue;
    h.command = command;
    changed.add(h);
  }
  return changed;
}

function hasArgs(h: Record<string, unknown>): boolean {
  return Array.isArray(h['args']) && h['args'].length > 0;
}

/**
 * #7539: GSD writes neither an args nor a url entry, so a row left to one rests on the user's entry: say so, on every
 * install, without the entry's text.
 */
function noteReliedOnEntry(entries: any[], event: string, file: string, installDir: string, isGlobal: boolean,
  standsIn: (h: HookCall) => boolean, command: string | null): void {
  const stem = hookStem(file);
  // The hooks that stand for the row, by the answer that registered none of GSD's own.
  const counting = hooksOfGroups(entries).filter((h) => h
    && countsAsRegistered(h, stem, installDir, { isGlobal, standsIn, command, ownScript: true }));
  if (counting.length > 0 && counting.every((h) => hasArgs(h) || typeof h.url === 'string')) {
    console.log(`  ${yellow}i${reset}  ${configFileRead.printablePath(event)}: a hook passes ${file} in args or url — GSD relies on that entry and registered none of its own`);
  }
}

/**
 * Give the row's hook the row's matcher. #7329: the group's matcher changes only when every hook in it calls this
 * row's script; otherwise this row's hook moves to a group of its own and the others keep their matcher. A hook that
 * already stands under that matcher elsewhere in the event is removed instead of being registered twice. A command
 * that does more than call the script is left where it is, and so is a call that is not this install's to change.
 * Returns whether anything changed.
 */
function setGsdMatcher(entries: any[], entry: any, stem: string, matcher: string | undefined,
  indexOfEntries: () => ReturnType<typeof indexHooks>, installDir: string, isGlobal: boolean): boolean {
  const mine: HookEntry[] = entry.hooks.filter((h: HookEntry) => callsRowScript(h, stem, installDir)
    && isThisInstallsHook(h, installDir, isGlobal) && !isGoneCall(h, installDir, isGlobal));
  if (mine.length === 0) return false;
  const rest = entry.hooks.filter((h: HookEntry) => !mine.includes(h));
  const index = indexOfEntries();
  // The group's own hooks do not count as held elsewhere; what stays is put back.
  for (const h of entry.hooks as HookEntry[]) index.remove(entry.matcher, h);
  for (const h of rest as HookEntry[]) index.add(entry.matcher, h);
  const moved = { matcher, hooks: [] as HookEntry[] };
  for (const h of mine) {
    if (index.covers(matcher, h, rowTimeoutOf(h, installDir))) continue;
    index.add(matcher, h);
    moved.hooks.push(h);
  }
  if (rest.length === 0 && moved.hooks.length > 0) {
    entry.matcher = matcher;
    entry.hooks = moved.hooks;
    return true;
  }
  entry.hooks = rest;
  if (moved.hooks.length > 0) entries.push(moved);
  if (rest.length === 0) entries.splice(entries.indexOf(entry), 1);
  return true;
}

/** `command` is what this install would register for the row, null when it can register none. */
function reconcilePresentHook(row: SettingsJsonHookRow, entries: any[], command: string | null, projectDir: string | null,
  { event, installDir, isGlobal, standsIn, sharedHooks }: {
    event: string; installDir: string; isGlobal: boolean; standsIn: (h: HookCall) => boolean;
    sharedHooks?: Record<string, unknown>;
  }): void {
  const present = row.onPresent;
  if (!present) return;
  // Built at the first matcher change, after the rewrite below, and kept up to date by setGsdMatcher.
  let index: ReturnType<typeof indexHooks> | undefined;
  const held = () => (index ??= indexHooks(entries));
  if (present.kind === 'repair-matcher') {
    const stem = hookStem(row.file);
    let repaired = false;
    // #7329: nobody judges whether an older or hand-made call still works. A call of this install's script is rewritten
    // to the command written today, and only that exact command guards the row. #7539: isThisInstallsHook is not asked
    // here: a call is rewritten only when it names the very file the written command names, however it spells it.
    const written = command === null ? null : gsdHookCallPath({ command }, { installDir });
    if (command !== null && written !== null) {
      const shell = isPowerShellRunnerCommand(command) ? 'powershell' : undefined;
      const script = looseScriptPath(written, projectDir);
      const scriptFile = hookScriptFile({ command }, installDir, isGlobal);
      const sameScript = (h: HookEntry): boolean => looseScriptPath(gsdHookCallPath(h, { installDir }) as string, projectDir) === script
        || (scriptFile !== null && hookScriptFile(h, installDir, isGlobal) === scriptFile);
      for (const h of entries.flatMap((entry) => (entry && Array.isArray(entry.hooks) ? entry.hooks : []) as HookEntry[])) {
        if (!h || !runsEveryTime(h) || gsdHookCallFile(h, { installDir }) !== row.file
          || (h.command === command && h.shell === shell) || !sameScript(h)) continue;
        h.command = command;
        if (shell) h.shell = shell;
        else delete h.shell;
        repaired = true;
      }
    }
    // Only a group that runs on part of the row's tools is outdated. One that names other tools, or is a regular
    // expression, is the user's. A copy: setGsdMatcher removes and appends groups.
    for (const entry of [...entries]) {
      if (!entry || !Array.isArray(entry.hooks) || matcherCovers(entry.matcher, row.matcher)
        || !matcherCovers(row.matcher, entry.matcher)) continue;
      if (setGsdMatcher(entries, entry, stem, row.matcher, held, installDir, isGlobal)) repaired = true;
    }
    // Otherwise the row is unguarded (a user's matcher, a condition, another install's path): add what a fresh
    // install adds. A command this cannot read back is left alone. Only the command written today guards: not a call
    // by another runner or path, and not an args or url entry.
    const guards = (h: HookEntry): boolean => Boolean(h) && runsEveryTime(h) && h.command === command;
    if (command !== null && written !== null && !entries.some((entry) => entry && Array.isArray(entry.hooks)
      && matcherCovers(entry.matcher, row.matcher) && (entry.hooks as HookEntry[]).some(guards))) {
      pushHookGroup(entries, row.matcher, command, resolveRowTimeout(row.timeout));
      // One entry per matcher for a script: the new call joins a group that already holds a call of it.
      const home = entries.find((entry) => entry && entry.matcher === row.matcher && Array.isArray(entry.hooks)
        && (entry.hooks as HookEntry[]).some((h) => callsRowScript(h, stem, installDir)));
      if (home !== entries[entries.length - 1]) home.hooks.push(...entries.pop().hooks);
      repaired = true;
      noteMentioningHooks(entries, event, row.file, { installDir, isGlobal, sharedHooks });
    }
    if (repaired) console.log(`  ${green}✓${reset} ${present.message}`);
    return;
  }
  // migrate-matcher-timeout: add the matcher and timeout an older installer omitted.
  const stem = hookStem(row.file);
  const timeout = resolveRowTimeout(row.timeout);
  // A copy: setGsdMatcher may remove a group from `entries`.
  for (const entry of [...entries]) {
    const counts = (h: Record<string, unknown>): boolean => countsAsRegistered(h, stem, installDir, { isGlobal, standsIn, command, ownScript: true });
    if (!hooksOfGroups([entry]).some(counts)) continue;
    let migrated = false;
    for (const h of entry.hooks) {
      // `counts` takes only a call of this install's own script (ownScript).
      if (callsRowScript(h as HookEntry, stem, installDir) && counts(h as Record<string, unknown>) && !h.timeout
        && !isGoneCall(h as HookEntry, installDir, isGlobal)) {
        h.timeout = timeout;
        migrated = true;
      }
    }
    if (!entry.matcher && setGsdMatcher(entries, entry, stem, row.matcher, held, installDir, isGlobal)) migrated = true;
    if (migrated) console.log(`  ${green}✓${reset} ${present.message}`);
  }
}

/** #7539: GSD's own guard under a timeout shorter than the row's or longer than a timer holds keeps it; say so. */
function noteShortTimeout(row: SettingsJsonHookRow, entries: any[], command: string | null, event: string): void {
  const own = resolveRowTimeout(row.timeout);
  if (command === null || own === undefined) return;
  for (const h of hooksOfGroups(entries)) {
    const set = h?.['timeout'];
    if (h?.['command'] !== command || set === undefined
      || (typeof set === 'number' && set >= own && set <= MAX_HOOK_TIMEOUT_S)) continue;
    // A value that is not a number is not printed: it can hold anything.
    const has = typeof set !== 'number' ? `a timeout that is not a number (GSD writes ${own} s)`
      : set > MAX_HOOK_TIMEOUT_S ? `a timeout of ${set} s, above ${MAX_HOOK_TIMEOUT_S} s, which a host may not honor`
        : `a timeout of ${set} s, below GSD's ${own} s`;
    console.log(`  ${yellow}⚠${reset}  ${configFileRead.printablePath(event)}: the ${row.file} entry has ${has} — left as it is`);
  }
}

/** The timeout of its own that the row of the script a hook calls writes; undefined when the row has none. */
function rowTimeoutOf(h: HookEntry, installDir?: string, tables: SettingsJsonHookTables =
  { rows: SETTINGS_JSON_HOOK_ROWS, extendedRows: SETTINGS_JSON_EXTENDED_ROWS }): number | undefined {
  const file = gsdHookCallFile(h, { installDir });
  const row = [...tables.rows, ...tables.extendedRows].find((r) => r.file === file && r.timeout !== undefined);
  return resolveRowTimeout(row?.timeout);
}

function pushHookGroup(entries: any[], matcher: string | undefined, command: string, timeout: number | undefined): void {
  const hook: Record<string, unknown> = { type: 'command', command };
  if (timeout !== undefined) hook['timeout'] = timeout;
  entries.push(matcher === undefined ? { hooks: [hook] } : { matcher, hooks: [hook] });
}

/**
 * #7329/#7539: under one event and matcher, one call of a script of this install where several are equal in every
 * other field, however each spells the path. Only an untimed or equally timed call goes, and only where the one that
 * stays may stand in for it (mayStandInFor). That one is the call in a spelling this install writes (`written`), else
 * the first. Every other hook, and everything of the user's, stays.
 */
function dropRepeatedGsdHooks(hooks: Record<string, unknown>, installDir: string, isGlobal: boolean,
  { written, rewritten }: { written: ReadonlySet<unknown>; rewritten: ReadonlySet<HookEntry> }, tables: SettingsJsonHookTables, standsIn: (h: HookCall) => boolean): void {
  type Group = HookGroup & { matcher?: unknown };
  type Call = { entry: Group; at: number; h: HookEntry };
  // Compared as written: the installer adds the `shell` key afterwards, so a copy without it is the same hook.
  const asWritten = (h: HookEntry): HookEntry => {
    const copy = { ...h };
    projectPowerShellHookShell({ hooks: { PreToolUse: [{ hooks: [copy] }] } }, installDir);
    return copy;
  };
  for (const entries of Object.values(hooks)) {
    if (!Array.isArray(entries)) continue;
    const calls = new Map<unknown, Call[]>();
    for (const entry of entries as Group[]) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      // No matcher gives no JSON text at all (undefined), so it is not the same as `null` or `""`.
      const matcher = keyOf(entry.matcher);
      entry.hooks.forEach((h, at) => {
        if (!h || !isThisInstallsHook(h, installDir, isGlobal)) return;
        const key = keyOf([matcher, { ...comparedByScript(asWritten(h), installDir, isGlobal, standsIn), timeout: undefined }], h);
        const same = calls.get(key);
        if (same) same.push({ entry, at, h });
        else calls.set(key, [{ entry, at, h }]);
      });
    }
    const repeats = new Map<Group, Set<number>>();
    const drop = ({ entry, at }: Call): void => { repeats.set(entry, (repeats.get(entry) ?? new Set<number>()).add(at)); };
    for (const same of calls.values()) {
      if (same.length < 2) continue;
      const rowTimeout = rowTimeoutOf(same[0].h, installDir, tables);
      const replaces = (stays: HookEntry, other: HookEntry): boolean =>
        (other.timeout === undefined || keyOf(other.timeout, other) === keyOf(stays.timeout, stays))
          && mayStandInFor(stays, other, rowTimeout);
      const kept: Call[] = [];
      // A stable sort: the calls that were already spelled as this install writes first, the file's order otherwise.
      const asThere = ({ h }: Call): number => Number(written.has(h.command) && !rewritten.has(h));
      for (const call of [...same].sort((a, b) => asThere(b) - asThere(a))) {
        if (kept.some((k) => replaces(k.h, call.h))) { drop(call); continue; }
        for (let i = kept.length - 1; i >= 0; i--) {
          if (!replaces(call.h, kept[i].h)) continue;
          drop(kept[i]);
          kept.splice(i, 1);
        }
        kept.push(call);
      }
    }
    for (const [entry, at] of repeats) {
      entry.hooks = (entry.hooks as HookEntry[]).filter((_h, i) => !at.has(i));
      if (entry.hooks.length === 0) entries.splice(entries.indexOf(entry), 1);
    }
  }
}

/** #4840: the hook that reads the statusline's metrics bridge file. */
const CONTEXT_MONITOR_HOOK = 'gsd-context-monitor.js';

/**
 * #4840: remove GSD-managed registrations of `stem` from one event's groups,
 * leaving user-authored hooks (even in the same group) untouched. Returns
 * whether anything was removed. A group left with no hooks is dropped.
 */
function stripManagedHookRegistrations(entries: any[], stem: string, installDir: string, isGlobal: boolean): boolean {
  let removed = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || !Array.isArray(entry.hooks)) continue;
    const kept = entry.hooks.filter((h: HookEntry) => {
      const managed = registersHook(h as Record<string, unknown>, stem, installDir, isGlobal)
        && isThisInstallsHook(h, installDir, isGlobal)
        && isManagedHookCommand(h.command, { surface: 'settings-json', includeLegacyAliases: true, installDir, args: h.args });
      if (managed) removed = true;
      return !managed;
    });
    if (kept.length === entry.hooks.length) continue;
    if (kept.length === 0) entries.splice(i, 1);
    else entry.hooks = kept;
  }
  return removed;
}

function applySettingsJsonHookTables(settings: any, opts: ApplySettingsJsonHooksOpts, tables: SettingsJsonHookTables): void {
  const { runtime, postToolEvent, hookEvents, extendedHookEvents, hooksSurface, targetDir, hookOpts } = opts;
  // Only a command this install's builders write today keeps GSD's own out (#7539).
  const standsIn = standsInFor(targetDir, opts.isGlobal,
    { platform: hookOpts.platform, runtime, hookShell: hookOpts.hookShell });

  // ADR-857 phase 5f-3: extended hook events are driven by the registry
  // descriptor field rather than hardcoded runtime-name checks.
  const extendedEvents = Array.isArray(extendedHookEvents) ? extendedHookEvents : [];

  // ADR-857 phase 5g drive 3: hook-skip guard is driven by the hooksSurface
  // descriptor field. Only runtimes with hooksSurface === 'settings-json'
  // register settings.json hooks; 'none' (opencode, kilo) is skipped.
  // #2095: kimi's hooksSurface is 'kimi-hooks-toml' — it registers hooks into
  // its own native config.toml via writeKimiHooksToml and never writes
  // settings.json, so this guard must skip it too, or the console would log
  // "Configured ..." for a settings object finishInstall() never persists.
  // #6648: antigravity never loads settings.json's `hooks` key; its registrations go to the native hooks.json
  // (writeAntigravityHooksJson), so this guard skips it too.
  if (hooksSurface === 'none' || hooksSurface === 'kimi-hooks-toml' || hooksSurface === 'antigravity-hooks-json') return;

  if (!settings.hooks) {
    settings.hooks = {};
  }
  // #7329: a value that is not an array cannot be searched or appended to; replace it.
  if (!Array.isArray(settings.hooks.SessionStart)) {
    settings.hooks.SessionStart = [];
  }

  // The command this install writes for each script.
  const commands = new Map<string, string | null | undefined>([
    ...tables.rows.filter((row) => !('opts' in row.command) || opts[row.command.opts] !== undefined)
      .map((row): [string, string | null] => [row.file, resolveRowCommand(row, opts)]),
    ...tables.extendedRows.map((row): [string, string | null | undefined] => [row.file, opts[row.command.opts]]),
  ]);
  const rewritten = writeTodaysCalls(settings, targetDir, opts.isGlobal, standsIn, (file, statusLine) => (
    statusLine && opts.isGlobal && file === 'gsd-statusline.js'
      ? buildHookCommand(targetDir, file, { ...hookOpts, runtime, statusLine }) : commands.get(file)));

  // #3981: raise existing managed blocking-guard entries still on the old
  // 5 s budget to BLOCKING_GUARD_TIMEOUT_S (module-level; rationale there).
  for (const entries of Object.values(settings.hooks as Record<string, HookGroup[]>)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) {
        if (
          BLOCKING_GUARD_NAMES.some((name) => callsRowScript(h, name, targetDir)) &&
          isThisInstallsHook(h, targetDir, opts.isGlobal) &&
          !isGoneCall(h, targetDir, opts.isGlobal) &&
          h.timeout === 5
        ) {
          h.timeout = BLOCKING_GUARD_TIMEOUT_S;
        }
      }
    }
  }

  // hookEvents='gemini' → BeforeTool/AfterTool; all others → PreToolUse/PostToolUse.
  const preToolEvent = hookEvents === 'gemini' ? 'BeforeTool' : 'PreToolUse';
  const eventKey = (event: SettingsJsonHookEvent): string =>
    event === 'SessionStart' ? 'SessionStart' : event === 'post' ? postToolEvent : preToolEvent;

  // Built `.sh` commands, in row order, feed the #3329 reconcile below.
  const shellCommands: Record<string, string | null> = {};
  const projectDir = opts.isGlobal ? null : path.dirname(targetDir);

  for (const row of tables.rows) {
    if ('opts' in row.command && OPTIONAL_COMMAND_KEYS.has(row.command.opts) && opts[row.command.opts] === undefined) continue;
    const key = eventKey(row.event);
    if (!Array.isArray(settings.hooks[key])) {
      settings.hooks[key] = [];
    }
    const entries: any[] = settings.hooks[key];
    if (row.file === CONTEXT_MONITOR_HOOK && opts.contextWarnings === false) {
      if (stripManagedHookRegistrations(entries, hookStem(row.file), targetDir, opts.isGlobal)) {
        console.log(`  ${green}✓${reset} Removed stale context monitor hook (${_capabilityTitle(runtime)} has no context metrics writer, #4840)`);
      }
      continue;
    }
    const command = resolveRowCommand(row, opts);
    // #7329: a repair row rewrites this install's own calls itself and leaves every other one as written, so the
    // reconcile, which goes by file name, gets such a row only when the command cannot be read back.
    if ('build' in row.command && row.command.build === 'sh'
      && !(row.onPresent?.kind === 'repair-matcher' && command !== null && gsdHookCallPath({ command }, { installDir: targetDir }) !== null)) {
      shellCommands[row.file] = command;
    }

    const stem = hookStem(row.file);
    // A repair row takes up every entry of its script, since its reconcile rewrites them or adds its own beside them.
    const repairs = row.onPresent?.kind === 'repair-matcher';
    // A call of another path counts for no other row: it may be dead, and nothing repairs its path.
    const present = fs.existsSync(path.join(targetDir, 'hooks', row.file));
    const registrable = present ? command : null;
    const existing = hooksOfGroups(entries).some((h) => (repairs
      ? registersHook(h, stem, targetDir, opts.isGlobal)
      : countsAsRegistered(h, stem, targetDir, { isGlobal: opts.isGlobal, standsIn, command: registrable, ownScript: true })));
    if (existing) {
      reconcilePresentHook(row, entries, present ? command : null, projectDir,
        { event: key, installDir: targetDir, isGlobal: opts.isGlobal, standsIn, sharedHooks: opts.sharedHooks });
      if (!repairs) noteReliedOnEntry(entries, key, row.file, targetDir, opts.isGlobal, standsIn, registrable);
      if (repairs || row.timeout === 'blocking') {
        if (!present || !command) {
          const why = present ? 'cannot build its command' : 'did not find the script';
          console.warn(`  ${yellow}⚠${reset}  ${configFileRead.printablePath(key)}: an entry for ${row.file} is there, but GSD ${why} — the entry is left as it is and may not run`);
        }
        noteShortTimeout(row, entries, command, key);
      }
      continue;
    }
    if (!present) {
      console.warn(`  ${yellow}⚠${reset}  Skipped ${row.skipLabel} — ${row.file} not found at target`);
    } else if (command) {
      pushHookGroup(entries, row.matcher, command, resolveRowTimeout(row.timeout));
      console.log(`  ${green}✓${reset} ${row.configuredMessage}`);
      noteMentioningHooks(entries, key, row.file, { installDir: targetDir, isGlobal: opts.isGlobal, sharedHooks: opts.sharedHooks });
    } else if (row.noCommandMessage) {
      console.warn(`  ${yellow}⚠${reset}  Skipped ${row.skipLabel} — ${row.noCommandMessage}`);
    }
  }

  // #3329: `.sh` rows register only-if-absent, so an entry registered by an
  // older installer keeps its old command forever — /gsd-update (which
  // re-invokes the installer) never re-derived it. On Claude/win32 that left
  // the pre-#580/#3393 bash-runner-prefixed commands in settings.json
  // indefinitely. Reconcile existing managed `.sh` entries to the command this
  // install would generate today. Inert wherever the bash runner is still the
  // correct shape; scoped to exact managed basenames so user-authored hooks
  // are never touched.
  const reconciled = reconcileManagedShellHookCommands(settings as Settings, shellCommands,
    { platform: hookOpts.platform, runtime, installDir: targetDir, isGlobal: opts.isGlobal });
  // Where a `.sh` script is called by its path alone, writeTodaysCalls has done this reconcile's work already.
  if (reconciled || (shellHookOmitsBashRunner({ platform: hookOpts.platform || process.platform, runtime, isShellHook: true })
    && [...rewritten].some((h) => String(h.command).includes('.sh')))) {
    console.log(`  ${green}✓${reset} Reconciled managed .sh hook commands to current format (#3329)`);
  }
  dropRepeatedGsdHooks((settings.hooks || {}) as Record<string, unknown>, targetDir, opts.isGlobal,
    { written: new Set<unknown>(commands.values()), rewritten }, tables, standsIn);

  // Descriptor-driven (ADR-1239 / #2092): the runtime's capability title.
  const runtimeLabel = _capabilityTitle(runtime);
  for (const row of tables.extendedRows) {
    if (!extendedEvents.includes(row.event)) continue;
    if (OPTIONAL_COMMAND_KEYS.has(row.command.opts) && opts[row.command.opts] === undefined) continue;
    if (!Array.isArray(settings.hooks[row.event])) {
      settings.hooks[row.event] = [];
    }
    const entries: any[] = settings.hooks[row.event];
    const command = opts[row.command.opts];
    const present = fs.existsSync(path.join(targetDir, 'hooks', row.file));
    const registrable = present ? command ?? null : null;
    if (hooksOfGroups(entries).some((h) => countsAsRegistered(h, hookStem(row.file), targetDir,
      { isGlobal: opts.isGlobal, standsIn, command: registrable, ownScript: true }))) {
      noteReliedOnEntry(entries, row.event, row.file, targetDir, opts.isGlobal, standsIn, registrable);
      continue;
    }
    if (!present) {
      console.warn(`  ${yellow}⚠${reset}  Skipped ${row.event} hook — ${row.file} not found at target`);
    } else if (command) {
      pushHookGroup(entries, row.matcher, command, row.timeout);
      console.log(`  ${green}✓${reset} ${row.configuredMessage}${row.runtimeLabelSuffix ? ` (${runtimeLabel})` : ''}`);
      noteMentioningHooks(entries, row.event, row.file, { installDir: targetDir, isGlobal: opts.isGlobal, sharedHooks: opts.sharedHooks });
    } else if (row.noCommandMessage) {
      console.warn(`  ${yellow}⚠${reset}  Skipped ${row.event} hook — ${row.noCommandMessage}`);
    }
  }
}

function applySettingsJsonHooks(settings: any, opts: ApplySettingsJsonHooksOpts): void {
  applySettingsJsonHookTables(settings, opts, { rows: SETTINGS_JSON_HOOK_ROWS, extendedRows: SETTINGS_JSON_EXTENDED_ROWS });
}
/* eslint-enable @typescript-eslint/no-unsafe-member-access,
                 @typescript-eslint/no-unsafe-call,
                 @typescript-eslint/no-unsafe-assignment,
                 @typescript-eslint/no-explicit-any */


// ---------------------------------------------------------------------------
// Kimi hooks.toml (#2095 EoS/kimi Upgrade 1 — native hook bus)
//
// Kimi CLI reads lifecycle hooks from a flat `[[hooks]]` array in its own
// config.toml (moonshotai.github.io/kimi-cli/en/customization/hooks.html),
// not from settings.json. Unlike every other hooksSurface writer above, this
// file lives OUTSIDE the runtime's GSD configDir: kimi's configDir is the
// generic Agent-Skills root (~/.config/agents by default), while config.toml
// is a sibling at ~/.kimi (KIMI_SHARE_DIR override), resolved by
// resolveKimiHooksTomlDir in runtime-homes.cts. Callers resolve that path and
// pass it in explicitly — this module never reaches into runtime-homes.cjs
// itself, keeping the same configDir/targetDir-passed-in shape every other
// writer in this file uses.
//
// GSD-owned [[hooks]] entries are wrapped in marker comments so a reinstall
// can find-and-replace only GSD's own block, leaving any user-authored
// [[hooks]] entries elsewhere in the file untouched — mirrors the marker
// approach stripStaleGsdHookBlocks uses for Codex's config.toml, simplified
// to plain string slicing since this block is a flat, self-contained span
// (no nested per-key structural TOML parsing is needed).
// ---------------------------------------------------------------------------

const KIMI_HOOKS_TOML_MARKER_BEGIN = '# GSD Hooks BEGIN — managed by GSD, do not edit between these markers';
const KIMI_HOOKS_TOML_MARKER_END = '# GSD Hooks END';

interface KimiHookEntrySpec {
  event: string;
  command: string | null;
  matcher?: string;
  timeout?: number;
}

function buildKimiHookEntryToml(spec: KimiHookEntrySpec): string | null {
  if (!spec.command) return null;
  const lines = ['[[hooks]]', `event = "${spec.event}"`];
  if (spec.matcher) {
    lines.push(`matcher = "${escapeTomlDoubleQuotedString(spec.matcher)}"`);
  }
  lines.push(`command = "${escapeTomlDoubleQuotedString(spec.command)}"`);
  if (typeof spec.timeout === 'number') {
    lines.push(`timeout = ${spec.timeout}`);
  }
  return lines.join('\n');
}

/**
 * Build the full marker-delimited GSD [[hooks]] block for kimi's config.toml,
 * or null when no GSD hook resolved to a usable command (hooks/ missing, or
 * the node/bash runner could not be resolved — mirrors the #1754/#3002
 * defensive guards applySettingsJsonHooks applies per-hook above).
 *
 * Event -> hook mapping mirrors applySettingsJsonHooks' settings.json wiring
 * 1:1 by GSD hook script (update check, session-state, phase-boundary,
 * graphify, context monitor, prompt/read/workflow/worktree guards, commit
 * validation). Kimi's 13 lifecycle events include exact-name equivalents for
 * every Claude-dialect event GSD currently wires (SessionStart, PreToolUse,
 * PostToolUse, Stop, PreCompact, SubagentStart, SubagentStop) — see
 * moonshotai.github.io/kimi-cli/en/customization/hooks.html.
 *
 * Matcher translation (best-effort — Kimi's tool-name vocabulary is
 * confirmed distinct from Claude's by the upstream hooks doc's own examples):
 *   Bash -> Shell, Write -> WriteFile, Edit/MultiEdit -> StrReplaceFile.
 * Read -> ReadFile follows the same WriteFile/StrReplaceFile naming
 * convention but is not independently doc-confirmed. Claude's Agent|Task
 * (subagent-dispatch) matcher segment has no confirmed Kimi tool name and is
 * dropped rather than guessed — gsd-context-monitor's PostToolUse entry runs
 * unmatched (all tools) instead, which only widens when it fires, it never
 * narrows incorrectly.
 */
function buildKimiHooksTomlBlock(targetDir: string, opts: { hookOpts: BuildHookCommandOpts; contextWarnings?: boolean }): string | null {
  const { hookOpts } = opts;
  const cmd = (hookName: string): string | null => {
    if (!fs.existsSync(path.join(targetDir, 'hooks', hookName))) return null;
    return buildHookCommand(targetDir, hookName, hookOpts);
  };

  const specs: KimiHookEntrySpec[] = [
    // SessionStart — unmatched (session-level; no tool_name to filter on).
    { event: 'SessionStart', command: cmd('gsd-check-update.js') },
    { event: 'SessionStart', command: cmd('gsd-session-state.sh') },

    // PreToolUse
    { event: 'PreToolUse', command: cmd('gsd-prompt-guard.js'), matcher: 'WriteFile|StrReplaceFile', timeout: kimiBlockingGuardTimeout('gsd-prompt-guard.js') },
    { event: 'PreToolUse', command: cmd('gsd-read-guard.js'), matcher: 'WriteFile|StrReplaceFile', timeout: 5 },
    { event: 'PreToolUse', command: cmd('gsd-worktree-path-guard.js'), matcher: 'WriteFile|StrReplaceFile', timeout: kimiBlockingGuardTimeout('gsd-worktree-path-guard.js') },
    { event: 'PreToolUse', command: cmd('gsd-write-guard.js'), matcher: 'WriteFile', timeout: kimiBlockingGuardTimeout('gsd-write-guard.js') },
    { event: 'PreToolUse', command: cmd('gsd-secret-read-guard.js'), matcher: 'ReadFile|Grep|Shell', timeout: kimiBlockingGuardTimeout('gsd-secret-read-guard.js') },
    { event: 'PreToolUse', command: cmd('gsd-workflow-guard.js'), matcher: 'Shell|WriteFile|StrReplaceFile', timeout: kimiBlockingGuardTimeout('gsd-workflow-guard.js') },
    { event: 'PreToolUse', command: cmd('gsd-validate-commit.sh'), matcher: 'Shell', timeout: kimiBlockingGuardTimeout('gsd-validate-commit.sh') },

    // PostToolUse
    // #4840: no metrics writer on kimi, so the warning registration is skipped (a block from an earlier install is replaced wholesale).
    { event: 'PostToolUse', command: opts.contextWarnings === false ? null : cmd('gsd-context-monitor.js'), timeout: 10 },
    { event: 'PostToolUse', command: cmd('gsd-phase-boundary.sh'), matcher: 'WriteFile|StrReplaceFile', timeout: 5 },
    { event: 'PostToolUse', command: cmd('gsd-read-injection-scanner.js'), matcher: 'ReadFile', timeout: 5 },
    { event: 'PostToolUse', command: cmd('gsd-graphify-update.sh'), matcher: 'Shell', timeout: 5 },

    // Extended lifecycle events — context-headroom tracking (unmatched).
    { event: 'Stop', command: cmd('gsd-context-monitor.js'), timeout: 10 },
    { event: 'PreCompact', command: cmd('gsd-context-monitor.js'), timeout: 10 },
    { event: 'SubagentStart', command: cmd('gsd-context-monitor.js'), timeout: 10 },
    { event: 'SubagentStop', command: cmd('gsd-context-monitor.js'), timeout: 10 },
  ];

  const entries = specs
    .map(buildKimiHookEntryToml)
    .filter((entry): entry is string => entry !== null);
  if (entries.length === 0) return null;
  return [KIMI_HOOKS_TOML_MARKER_BEGIN, '', entries.join('\n\n'), '', KIMI_HOOKS_TOML_MARKER_END].join('\n');
}

/**
 * Strip a previously-written GSD [[hooks]] block from kimi's config.toml
 * content. Pure string function (no fs access) so install, uninstall, and
 * tests share one strip implementation. Returns null when stripping leaves
 * nothing but whitespace (the file was GSD-only), so the caller can unlink
 * it instead of writing an empty file.
 */
function stripKimiHooksTomlBlock(content: string): string | null {
  const beginIdx = content.indexOf(KIMI_HOOKS_TOML_MARKER_BEGIN);
  if (beginIdx === -1) {
    return content.trim() === '' ? null : content;
  }
  const endMarkerIdx = content.indexOf(KIMI_HOOKS_TOML_MARKER_END, beginIdx);
  if (endMarkerIdx === -1) {
    // Malformed marker pair — BEGIN present but no END after it (missing END,
    // or an END that only appears earlier in the file, before BEGIN). Never
    // fall back to content.length here: that would slice to EOF and destroy
    // every user section that follows. Leave the content untouched instead;
    // a subsequent writeKimiHooksToml call will append a fresh, well-formed
    // block rather than silently deleting user data.
    return content;
  }
  const endIdx = endMarkerIdx + KIMI_HOOKS_TOML_MARKER_END.length;

  // Swallow blank lines immediately surrounding the block so repeated
  // strip+rewrite cycles never accumulate blank lines.
  let sliceStart = beginIdx;
  while (sliceStart > 0 && (content[sliceStart - 1] === '\n' || content[sliceStart - 1] === '\r')) sliceStart -= 1;
  let sliceEnd = endIdx;
  while (sliceEnd < content.length && (content[sliceEnd] === '\n' || content[sliceEnd] === '\r')) sliceEnd += 1;

  const before = content.slice(0, sliceStart);
  const after = content.slice(sliceEnd);
  // Blank-line swallowing above consumes every newline flanking the block,
  // including the one required to keep the surrounding user sections on
  // separate lines. If the block sat BETWEEN two user sections (content
  // survives on both sides), concatenating `before` + `after` directly would
  // glue the last line of the earlier section onto the first line of the
  // later one. Reinsert a blank-line separator in that case; when only one
  // side has content (block at file start or EOF), no separator is needed —
  // that matches the pre-existing idempotent behavior for those shapes.
  const result = before.trim() !== '' && after.trim() !== ''
    ? `${before}\n\n${after}`
    : before + after;
  return result.trim() === '' ? null : result;
}

/**
 * #5949: the path a Kimi config.toml read or write must target. `atomicWriteFileSync` ends in
 * a rename(2) that REPLACES a symlink at the destination and `unlinkSync` removes it, so a
 * dotfiles-managed `config.toml -> ~/dotfiles/kimi.toml` was destroyed unasked. Same policy as
 * the Codex hooks.json writer (`resolveCodexHooksJsonDestination`): refuse a symlink without
 * GSD_ALLOW_SYMLINKED_DEST, with it resolve to the real target. A dangling link has no target
 * to follow, so it is refused whatever the opt-in says rather than replaced or created through.
 */
function resolveKimiConfigDestination(configPath: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(configPath);
  } catch {
    return configPath;
  }
  if (!stat.isSymbolicLink()) return configPath;
  if (!_installEngineSymlinkGuard().isSymlinkedDestOptIn()) {
    throw new Error(
      `Kimi config.toml at "${configPath}" is a symlink — refusing to read or write it. ` +
        'If this is an intentional user-owned symlink layout, re-run with GSD_ALLOW_SYMLINKED_DEST=1.',
    );
  }
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Kimi config.toml at "${configPath}" is a dangling symlink — refusing to replace it or write through it.`,
    );
  }
  return fs.realpathSync(configPath);
}

/**
 * A GSD-only config.toml is removed when it is a regular file; behind a symlink its target is
 * emptied instead, because unlinking the link path would delete the user's link (#5949).
 */
function removeOrEmptyKimiConfig(configPath: string, writePath: string): void {
  if (writePath !== configPath) {
    atomicWriteFileSync(writePath, '', 'utf8');
  } else if (fs.existsSync(configPath)) {
    fs.unlinkSync(configPath);
  }
}

/**
 * Idempotently (re)write kimi's GSD-owned [[hooks]] block into its native
 * config.toml at `configPath` (resolved by the caller via
 * resolveKimiHooksTomlDir). No-ops (`{changed:false}`) when the computed
 * block is byte-identical to what's already on disk, so reinstalls don't
 * touch the file's mtime for no reason.
 */
function writeKimiHooksToml(
  configPath: string,
  targetDir: string,
  opts: { hookOpts: BuildHookCommandOpts; contextWarnings?: boolean },
): { changed: boolean; path: string; entryCount: number; configuredEntrypoints: ConfiguredEntrypoint[] } {
  const configuredEntrypoints: ConfiguredEntrypoint[] = [];
  const trackedOpts = {
    contextWarnings: opts.contextWarnings,
    hookOpts: {
      ...opts.hookOpts,
      configPath,
      configuredEntrypoints,
    },
  };
  // #5949: reading follows a link harmlessly; the policy applies where a write would land. A
  // symlinked config.toml is refused (resolveKimiConfigDestination) only when a write is needed,
  // and with the opt-in the write lands on the link's real target, never replacing the link.
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const strippedOrNull = stripKimiHooksTomlBlock(existing);
  const stripped = strippedOrNull ?? '';
  const block = buildKimiHooksTomlBlock(targetDir, trackedOpts);
  const entryCount = block ? (block.match(/\[\[hooks\]\]/g) || []).length : 0;

  if (!block) {
    // #6523: the same no-op rule uninstall uses, so a link to a blank target is never refused, emptied or rewritten here.
    if (stripped === existing || kimiStripIsNoop(configPath, existing, strippedOrNull)) return { changed: false, path: configPath, entryCount: 0, configuredEntrypoints };
    const writePath = resolveKimiConfigDestination(configPath);
    if (stripped.trim() === '') {
      removeOrEmptyKimiConfig(configPath, writePath);
    } else {
      fs.mkdirSync(path.dirname(writePath), { recursive: true });
      atomicWriteFileSync(writePath, stripped, 'utf8');
    }
    return { changed: true, path: configPath, entryCount: 0, configuredEntrypoints };
  }

  const separator = stripped.trim() === '' ? '' : (stripped.endsWith('\n') ? '\n' : '\n\n');
  const next = stripped.trim() === '' ? `${block}\n` : `${stripped}${separator}${block}\n`;
  if (next === existing) return { changed: false, path: configPath, entryCount, configuredEntrypoints };

  const writePath = resolveKimiConfigDestination(configPath);
  fs.mkdirSync(path.dirname(writePath), { recursive: true });
  atomicWriteFileSync(writePath, next, 'utf8');
  return { changed: true, path: configPath, entryCount, configuredEntrypoints };
}

/**
 * Whether stripping `existing` leaves the file as it is. The ONE rule removeKimiHooksToml and
 * kimiHooksTomlRemovalRefusal share, so the refusal can never fire for a strip the uninstall would not perform.
 * #6523: a symlinked config.toml with no GSD block is left alone even when blank (the strip reports a blank
 * file as removable), so a link to an empty or newline-only target is never refused, emptied or rewritten.
 */
function kimiStripIsNoop(configPath: string, existing: string, stripped: string | null): boolean {
  if (stripped === existing) return true;
  if (existing.includes(KIMI_HOOKS_TOML_MARKER_BEGIN)) return false;
  try {
    return fs.lstatSync(configPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Uninstall-time counterpart to writeKimiHooksToml: strips the GSD block and
 * deletes the file if nothing but GSD's own block was ever in it.
 */
function removeKimiHooksToml(configPath: string): { changed: boolean } {
  // A dangling link has no content to strip: existsSync follows links and is false for it.
  if (!fs.existsSync(configPath)) return { changed: false };
  const existing = fs.readFileSync(configPath, 'utf8');
  const stripped = stripKimiHooksTomlBlock(existing);
  if (kimiStripIsNoop(configPath, existing, stripped)) return { changed: false };
  // #5949: a symlinked config.toml holding a GSD block is refused without the opt-in; with it the
  // strip lands on the link's real target and the link is kept (a GSD-only target is emptied).
  const writePath = resolveKimiConfigDestination(configPath);
  if (stripped === null || stripped.trim() === '') {
    removeOrEmptyKimiConfig(configPath, writePath);
  } else {
    atomicWriteFileSync(writePath, stripped, 'utf8');
  }
  return { changed: true };
}

/**
 * #6522: the reason removeKimiHooksToml could not finish the strip it would perform, or null when it
 * can (or has nothing to strip). Uninstall asks this before its first removal, so a refusal leaves the
 * install whole instead of surfacing as an uncaught throw after the skills, agents and hooks are gone
 * (as windsurfHooksJsonRemovalRefusal does for #5978). Mirrors the strip's own steps: a symlink
 * without the opt-in or a dangling one is refused by resolveKimiConfigDestination, and
 * atomicWriteFileSync stages its temp file beside the file it writes, so that directory must accept it.
 */
function kimiHooksTomlRemovalRefusal(configPath: string): string | null {
  if (!fs.existsSync(configPath)) return null;
  try {
    const existing = fs.readFileSync(configPath, 'utf8');
    if (kimiStripIsNoop(configPath, existing, stripKimiHooksTomlBlock(existing))) return null;
    const writePath = resolveKimiConfigDestination(configPath);
    const writeDir = path.dirname(writePath);
    try {
      fs.accessSync(writeDir, fs.constants.W_OK | fs.constants.X_OK);
    } catch (cause) {
      return (
        `Kimi config.toml at "${configPath}" cannot be rewritten: GSD cannot create its temporary file in "${writeDir}" ` +
        `(${(cause as NodeJS.ErrnoException).code}). Make that directory writable, then re-run.`
      );
    }
    return null;
  } catch (err) {
    const message = (err as Error).message;
    return message.includes(configPath) ? message : `Kimi config.toml at "${configPath}" cannot be read: ${message}`;
  }
}

// ---------------------------------------------------------------------------
// Blocking-guard host budget (#3981, #5180)
//
// Claude Code treats a timed-out hook as NON-blocking — the tool call
// continues through the normal permission flow. The blocking PreToolUse
// guards therefore need a budget a host stall cannot exceed, not one sized to
// the hook's own ~0.1 s runtime. Observed stalls reached 84.3 s; 120 s is the
// top of the issue's prescribed 60–120 range and returns every observed
// verdict. ONE constant and ONE name list, shared by every registration
// surface that carries a host timeout (settings.json install + migration,
// Kimi config.toml) so a future change cannot diverge between them.
// ---------------------------------------------------------------------------

const BLOCKING_GUARD_TIMEOUT_S = 120;

const BLOCKING_GUARD_NAMES: readonly string[] = [
  'gsd-prompt-guard',
  'gsd-workflow-guard',
  'gsd-worktree-path-guard',
  'gsd-agent-isolation-guard',
  'gsd-write-guard',
  'gsd-secret-read-guard',
  'gsd-validate-commit',
];

// Kimi registers every blocking guard EXCEPT the ones named here: Claude's
// Agent|Task (subagent-dispatch) matcher segment has no confirmed Kimi tool
// name, so gsd-agent-isolation-guard has nothing to attach to there (see the
// buildKimiHooksTomlBlock doc). The divergence from the installer's set is
// intentional and explicit, not an accident of two hand-kept lists.
const KIMI_UNREGISTERED_BLOCKING_GUARDS: readonly string[] = ['gsd-agent-isolation-guard'];

const KIMI_BLOCKING_GUARD_NAMES: readonly string[] = BLOCKING_GUARD_NAMES.filter(
  (name) => !KIMI_UNREGISTERED_BLOCKING_GUARDS.includes(name),
);

// Host budget for a Kimi blocking-guard entry, by script file name. Throws for
// a script outside KIMI_BLOCKING_GUARD_NAMES so a spec cannot claim the
// blocking budget for a hook the shared list does not name.
function kimiBlockingGuardTimeout(scriptFile: string): number {
  const name = scriptFile.replace(/\.(?:js|sh)$/, '');
  if (!KIMI_BLOCKING_GUARD_NAMES.includes(name)) {
    throw new Error(`runtime-hooks-surface: ${scriptFile} is not a Kimi blocking guard (KIMI_BLOCKING_GUARD_NAMES)`);
  }
  return BLOCKING_GUARD_TIMEOUT_S;
}

// ---------------------------------------------------------------------------
// registersHook
//
// Whether a hook entry already is the registration of the script `stem` (#7540: naming it is not enough):
//   • a command without args that is nothing but a call of the script
//   • args whose last element is this install's own script path, whatever the launcher (windowless launchers on
//     Windows and custom PATH-less environments) (#976)
//   • a url whose path ends in the script's name, with or without its extension (type:"http" local-server routing
//     form) (#1004); a query or a fragment does not count
// Without the last two, a user's args-form or http-form registration gets a second, stock one that runs the hook
// twice.
// ---------------------------------------------------------------------------

function urlEndsIn(url: unknown, stem: string): boolean {
  if (typeof url !== 'string') return false;
  let pathname: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    pathname = parsed.pathname;
  } catch {
    return false;
  }
  return pathname.split('/').filter(Boolean).pop()?.replace(/\.(?:js|sh|cmd)$/, '') === stem;
}

function registersHook(h: Record<string, unknown>, stem: string, installDir: string, isGlobal: boolean): boolean {
  if (!h) return false;
  if (!hasArgs(h)) return callsRowScript(h, stem, installDir) || urlEndsIn(h['url'], stem);
  const args = h['args'] as unknown[];
  const last = args[args.length - 1];
  const file = typeof last === 'string' ? installHookFile(last, installDir, { isGlobal }) : null;
  return file !== null && hookStem(file) === stem;
}

type ConfiguredEntrypointFailureReason = 'missing' | 'unreadable' | 'wrong-file-type' | 'unresolved-interpreter' | 'not-executable';

interface ConfiguredEntrypoint {
  runtime: string;
  configPath: string;
  scriptPath: string;
  interpreterCandidates?: string[];
  // #4249 (CodeRabbit): true when the OS execs scriptPath directly (via a
  // shebang, or Windows' own .cmd extension dispatch) — orthogonal to
  // interpreterCandidates, which every producer that needs both sets
  // alongside this rather than relying on their absence. Most self-executable
  // entries have no candidates (a Windows-Claude .sh hook, Codex's .cmd shim);
  // Cline's `#!/usr/bin/env node` is a hybrid needing both: the execute bit
  // AND `node` resolving on PATH.
  selfExecutable?: boolean;
  platform?: string;
  command?: string;
}

interface ConfiguredEntrypointInvalid {
  runtime: string;
  configPath: string;
  role: 'script' | 'interpreter';
  path: string;
  reason: ConfiguredEntrypointFailureReason;
}

type ConfiguredEntrypointValidationResult =
  | { ok: true }
  | { ok: false; invalid: ConfiguredEntrypointInvalid[] };

// #5100: the writer emits the bare `bash` token when the Git Bash policy
// finds nothing, and the gate resolves that token through the same policy —
// never a PATH scan. One shared definition so the two sides cannot drift.
const UNRESOLVED_BASH_SENTINEL = 'bash';
const WIN32_BARE_BASH_TOKENS = [UNRESOLVED_BASH_SENTINEL, 'bash.exe'];

function isWin32BareBashToken(candidate: string, platform?: string): boolean {
  if ((platform || process.platform) !== 'win32') return false;
  // Equality already rejects any path: a string holding a separator can never
  // equal a bare token, so no explicit separator guard is needed here.
  return WIN32_BARE_BASH_TOKENS.includes(candidate.trim().toLowerCase());
}

// #5100: the literal `bash` sentinel means "Git Bash policy found nothing"
// (#4249). Resolve that token through resolveBashExecutable, never a PATH
// scan — WSL's System32\bash.exe is on PATH and cannot see Windows paths.
function win32BareBashResolves(
  candidate: string,
  platform: string | undefined,
  deps: { env?: NodeJS.ProcessEnv; existsSync?: (p: string) => boolean },
): boolean | null {
  if (!isWin32BareBashToken(candidate, platform)) return null;
  return resolveBashExecutable({
    platform: 'win32',
    env: deps.env,
    existsSync: deps.existsSync,
  }) !== null;
}

function validateConfiguredEntrypoints(
  entries: ConfiguredEntrypoint[],
  deps: {
    statSync?: typeof fs.statSync;
    accessSync?: typeof fs.accessSync;
    resolveExecutableBinary?: typeof resolveExecutableBinary;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
  } = {},
): ConfiguredEntrypointValidationResult {
  const statSync = deps.statSync ?? fs.statSync;
  const accessSync = deps.accessSync ?? fs.accessSync;
  const resolve = deps.resolveExecutableBinary ?? resolveExecutableBinary;
  const invalid: ConfiguredEntrypointInvalid[] = [];
  for (const entry of entries) {
    let scriptOk = false;
    try {
      scriptOk = statSync(entry.scriptPath).isFile();
      if (!scriptOk) {
        invalid.push({ runtime: entry.runtime, configPath: entry.configPath, role: 'script', path: entry.scriptPath, reason: 'wrong-file-type' });
      } else {
        // #4249: statSync only needs search permission on the parent dirs, so
        // it succeeds even for a chmod-000 file — the EACCES catch below
        // never fires for that case. Read permission on the file itself must
        // be checked explicitly: an interpreter opens the script directly,
        // and even a self-executable shebang script is opened and read by
        // its kernel-invoked interpreter, not just exec'd — X_OK alone does
        // not prove it's readable.
        try {
          accessSync(entry.scriptPath, fs.constants.R_OK);
        } catch {
          scriptOk = false;
          invalid.push({ runtime: entry.runtime, configPath: entry.configPath, role: 'script', path: entry.scriptPath, reason: 'unreadable' });
        }
      }
    } catch (statErr) {
      // #4249 Nit: EACCES means a parent directory couldn't be searched —
      // a real (if rare) permission problem, distinct from ENOENT's "missing".
      // EPERM: Windows' equivalent permission-denied code for a directory a
      // parent path couldn't be traversed into.
      const code = (statErr as NodeJS.ErrnoException)?.code;
      const reason = code === 'EACCES' || code === 'EPERM' ? 'unreadable' : 'missing';
      invalid.push({ runtime: entry.runtime, configPath: entry.configPath, role: 'script', path: entry.scriptPath, reason });
    }
    // #4249: selfExecutable is the sole source of truth for whether the OS
    // execs scriptPath directly via its own shebang (set explicitly by every
    // producer that needs it — a Windows-Claude .sh hook, Codex's Windows
    // .cmd shim, Cline's hybrid `env node` hook — rather than inferred from
    // the absence of interpreterCandidates, which Cline's hybrid case also
    // carries). Skip on win32 like resolveExecutableBinary's own X_OK
    // carve-out does: POSIX mode bits don't mean executable on Windows, and a
    // real accessSync(X_OK) there would fail a .cmd shim under a test that
    // simulates win32 on a POSIX runner (Node's own no-op only protects an
    // actual Windows machine). Cline is the only producer where this runs.
    if (scriptOk && entry.selfExecutable && (entry.platform ?? process.platform) !== 'win32') {
      try {
        accessSync(entry.scriptPath, fs.constants.X_OK);
      } catch {
        invalid.push({ runtime: entry.runtime, configPath: entry.configPath, role: 'script', path: entry.scriptPath, reason: 'not-executable' });
      }
    }
    if (entry.interpreterCandidates && !entry.interpreterCandidates.some(candidate => {
      const bareBash = win32BareBashResolves(candidate, entry.platform, deps);
      if (bareBash !== null) return bareBash;
      return resolve(candidate, { platform: entry.platform, requireExecutable: true }) !== null;
    })) {
      invalid.push({ runtime: entry.runtime, configPath: entry.configPath, role: 'interpreter', path: entry.interpreterCandidates.join(' | '), reason: 'unresolved-interpreter' });
    }
  }
  return invalid.length === 0 ? { ok: true } : { ok: false, invalid };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export = {
  // Cline
  buildClineRulesBody,
  buildClineAgentsMdBody,
  buildClinePreToolUseHook,
  mergeGsdAgentsMd,
  writeClineArtifacts,
  GSD_AGENTS_MD_MARKER,
  GSD_AGENTS_MD_CLOSE_MARKER,

  // Cursor
  buildCursorHookEntry,
  isManagedCursorHookEntry,
  reconcileCursorHooksJson,
  writeCursorHooksJson,
  removeCursorHooksJson,
  cursorHooksJsonRemovalRefusal,
  cursorHooksJsonInstallPreflight,
  GSD_CURSOR_SESSION_HOOK_SCRIPT,
  GSD_CURSOR_POST_TOOL_HOOK_SCRIPT,
  GSD_CURSOR_PRE_TOOL_HOOK_SCRIPT,
  GSD_CURSOR_STOP_HOOK_SCRIPT,
  GSD_CURSOR_SUBAGENT_START_HOOK_SCRIPT,
  GSD_CURSOR_SUBAGENT_STOP_HOOK_SCRIPT,
  GSD_CURSOR_HOOK_MARKER,

  // Windsurf/Cascade
  buildWindsurfHookEntry,
  isManagedWindsurfHookEntry,
  reconcileWindsurfHooksJson,
  writeWindsurfHooksJson,
  removeWindsurfHooksJson,
  windsurfHooksJsonRemovalRefusal,
  codexHooksJsonRemovalRefusal,
  codexHooksJsonShapeRefusal,
  windsurfHooksJsonInstallPreflight,
  WINDSURF_HOOK_EVENTS,
  WINDSURF_EVENT_SCRIPT_MAP,
  GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT,
  GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT,
  GSD_WINDSURF_HOOK_SCRIPTS,
  ensureCommonJsMarker,
  removeCommonJsMarkerIfGsdOwned,
  GSD_WINDSURF_HOOK_MARKER,

  // Antigravity native hooks.json (#6648)
  mapClaudeMatcherToAntigravity,
  planAntigravityHookSpecs,
  planAntigravityHooksJson,
  writeAntigravityHooksJson,
  removeAntigravityHooksJson,
  antigravityHooksJsonRemovalRefusal,
  antigravityHooksJsonInstallPreflight,
  isManagedAntigravityHook,
  ANTIGRAVITY_TOOL_BY_CLAUDE_TOKEN,
  GSD_ANTIGRAVITY_ADAPTER_SCRIPT,

  // Copilot
  buildCopilotHookConfig,
  writeCopilotHookConfig,
  GSD_COPILOT_HOOK_FILE,

  // Codex hooks.json
  resolveCodexHooksJsonDestination,
  readCodexHooksJson,
  CODEX_HOOKS_JSON_SYMLINK_REFUSAL,
  reconcileCodexHooksJsonEvent,
  reconcileCodexHooksJsonSessionStart,
  ensureCodexHooksJsonSessionStart,
  ensureCodexHooksJsonEvent,
  removeCodexHooksJsonEvent,
  removeCodexHooksJsonSessionStart,
  buildCodexHookWindowsShimIR,
  cleanupOrphanedCodexContextMonitorScript,
  isGsdOwnedCodexContextMonitorScript,
  hooksJsonReferencesCodexContextMonitor,
  codexHooksJsonGroups,

  // Codex TOML
  buildCodexHookBlock,
  rewriteLegacyCodexHookBlock,

  // Kimi hooks.toml
  buildKimiHooksTomlBlock,
  stripKimiHooksTomlBlock,
  resolveKimiConfigDestination,
  writeKimiHooksToml,
  removeKimiHooksToml,
  kimiHooksTomlRemovalRefusal,
  KIMI_HOOKS_TOML_MARKER_BEGIN,
  KIMI_HOOKS_TOML_MARKER_END,

  // Blocking-guard host budget (#3981, #5180)
  BLOCKING_GUARD_TIMEOUT_S,
  BLOCKING_GUARD_NAMES,
  KIMI_UNREGISTERED_BLOCKING_GUARDS,
  KIMI_BLOCKING_GUARD_NAMES,

  // Shared
  stageTransitiveHookLibs,
  walkTransitiveHookLibs,
  buildHookCommand,
  recordConfiguredHookCommand,
  applySettingsJsonHooks,
  applySettingsJsonHookTables,
  SETTINGS_JSON_HOOK_ROWS,
  SETTINGS_JSON_EXTENDED_ROWS,
  validateConfiguredEntrypoints,
  registersHook,
  countsAsRegistered,
  standsInFor,
  buildLocalJsHookCommand,
  noteMentioningHooks,
  noteMissingScriptCalls,
  keepsPortableHooks,
  keepsPortableAntigravityHooks,
  keepsPortableKimiHooks,
  makeHooksPortable,
  noteReliedOnEntry,
  noteKeptHooks,
  rewriteLegacyManagedNodeHookCommands,
  reconcileManagedShellHookCommands,
  gsdHookCallFile,
  indexHooks,
  rowTimeoutOf,
  normalizeNodePath,
  resolveNodeRunner,
  buildNodeRunnerChainToken,
  usesPowerShellHookShell,
  buildPowerShellHookCommand,
  buildPowerShellLocalHookCommand,
  projectPowerShellHookShell,
  resolveBashExecutable,
  resolveBashRunner,
  NODE_RUNNER_RESOLVER_HOOK,
  // #5100: the literal the writer records for an unresolved Git Bash and the
  // gate resolves through the Git Bash policy. Exported so a consumer that
  // needs to recognise that entry imports it rather than respelling it;
  // bin/install.js keys on the entry having no command instead.
  UNRESOLVED_BASH_SENTINEL,

  // Atomic write seam (shared with bin/install.js so all writes participate
  // in install.js's _cleanTmpFiles() scoped temp-cleanup).
  atomicWriteFileSync,
  __atomicWrittenTmps,
};
