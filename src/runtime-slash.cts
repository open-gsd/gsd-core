/**
 * runtime-slash.cts — single source of truth for emitting GSD slash-command
 * references in user-facing runtime output (recommended-actions JSON, persisted
 * ROADMAP.md entries, verify/validate fix hints, error messages, etc.).
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/runtime-slash.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour from
 * the prior hand-written .cjs; only types are added.
 *
 * Background: #2808 unified all GSD skill installs to register under the hyphen
 * form (`name: gsd-<cmd>`). The legacy colon form `/gsd:<cmd>` is no longer
 * routable by Claude Code skill installs, but ~50 runtime emissions in
 * bin/lib/*.cjs still hardcoded it (#3584). Codex installs need the shell-var
 * `$gsd-<cmd>` form. This module is the only place the runtime should decide
 * which shape to emit.
 *
 *   - codex:                                   $gsd-<cmd>   (shell-var syntax)
 *   - pi, kimi:                                /skill:gsd-<cmd>   (skill-slash)
 *   - claude, cursor, opencode, kilo, etc.:    /gsd-<cmd>
 *
 * The colon form is never emitted.
 *
 * Cross-import proof candidate (ADR-457): this is the first TS source that
 * imports a sibling TS-migrated module. The import specifier uses the .cjs
 * extension per nodenext convention; tsc resolves it to src/runtime-name-policy.cts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { escapeRegex } from './pattern.cjs';
import { canonicalizeRuntimeName, resolveRuntimeNameFromCandidates } from './runtime-name-policy.cjs';

export function formatGsdSlash(commandName: unknown, runtime: unknown): unknown {
  if (typeof commandName !== 'string') return commandName;
  if (commandName === '') return commandName;

  // Strip any existing leading prefix so the helper is idempotent and accepts
  // both legacy `/gsd:<name>` and canonical hyphen-form input (plus the bare
  // `gsd:<name>` shorthand, codex `$gsd-<name>` and `/skill:gsd-<name>`).
  const stripped = commandName.replace(/^(?:\/skill:|[/$])?gsd[-:]/i, '');
  // If the regex matched nothing (no prefix), the input is already a bare name.
  const bare = stripped === commandName ? commandName : stripped;
  // Defensive: a degenerate input like `/gsd:`, `gsd-`, or whitespace-only
  // normalizes to empty. Returning the original colon-form would re-emit the
  // deprecated shape that this module exists to suppress (#3584). Return an
  // empty string so callers see "no command" rather than the broken input.
  if (bare === '' || bare.trim() === '') return '';

  // Split on the first whitespace so only the command token is rewritten —
  // anything after the first space is caller-supplied arguments (phase
  // numbers, --flags, --paths C:\\Users\\Me, etc.) that must round-trip
  // untouched. Codex lowercases only the command token; preserving the
  // argument tail prevents path/flag corruption on case-sensitive systems.
  const wsMatch = bare.match(/^(\S+)(\s[\s\S]*)?$/);
  const token = wsMatch ? wsMatch[1] : bare;
  const tail = wsMatch && wsMatch[2] ? wsMatch[2] : '';

  const runtimeText = (typeof runtime === 'string' && runtime ? runtime : 'claude').toLowerCase();
  const rt = canonicalizeRuntimeName(runtimeText) || runtimeText;

  // Descriptor-driven: look up commandStyle from the capability registry.
  // Mirrors the lazy-require pattern from runtime-homes.cts §getGlobalConfigDir.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { runtimes } = require('./capability-registry.cjs') as {
    runtimes: Record<string, { runtime?: { commandStyle?: string } }>;
  };
  const style = runtimes[rt]?.runtime?.commandStyle;

  if (style === 'shell-var') {
    // shell-var runtimes (currently: codex) use $gsd-<cmd> syntax. The command
    // token is lowercased because shell-var identifiers are conventionally
    // lowercase; matches the convertCodexSlash() projection in bin/install.js.
    return `$gsd-${token.toLowerCase()}${tail}`;
  }
  // skill-slash hosts (pi, kimi) start an Agent Skill as `/skill:<name>` and register no `/<name>` for it.
  if (style === 'skill-slash') return `/skill:gsd-${token}${tail}`;
  return `/gsd-${token}${tail}`;
}

/** The known command names, read when first needed: command-roster.cjs walks the package tree. */
function rosterNames(): string[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6054 lazy: this module is a leaf of the load order
  const roster = require('./command-roster.cjs') as { readGsdCommandNames: () => string[] };
  return roster.readGsdCommandNames();
}

/** An alternation of the names, longest first, so `quick-batch` is not read as `quick`. */
function nameAlternation(cmdNames: string[]): string {
  // An empty alternation matches a bare `gsd:`, which names no command (#6054).
  if (cmdNames.length === 0) throw new Error('runtime-slash: the command list is empty');
  return [...cmdNames].sort((a, b) => b.length - a.length).map(escapeRegex).join('|');
}

/**
 * The one rewrite of installed text (ADR-4909 D5, #6054). Sources name a command
 * as `/gsd:<cmd>`; every installed artifact of every runtime names it in the form
 * that runtime registers. `/gsd:<cmd>` becomes `formatGsdSlash`'s answer, and the
 * bare `gsd:<cmd>` (a `name:` field, `Skill(skill="gsd:x")`) becomes the skill
 * name `gsd-<cmd>`. Known command names only, longest first, so a mark such as
 * `[gsd:dispatch` or `<!-- gsd:section` keeps its colon. Idempotent.
 */
export function rewriteCommandForms(content: string, runtime: string, cmdNames: string[] = rosterNames()): string {
  const authored = new RegExp(`(?<![A-Za-z0-9_-])(/?)gsd:(${nameAlternation(cmdNames)})(?![A-Za-z0-9_-])`, 'g');
  return content.replace(authored, (_, slash: string, cmd: string) =>
    slash ? (formatGsdSlash(cmd, runtime) as string) : `gsd-${cmd}`);
}

/** Elements after whose tag a name is still a command; any other `<name>` is a path placeholder. */
export const HTML_ELEMENTS = 'b|i|u|em|strong|code|kbd|p|li|td|th|br|sub|sup|summary|details|span|div|h[1-6]';
const PATH_BEFORE = 'A-Za-z0-9_./~}$@)\\]%?\\\\-';
/**
 * The boundaries of a command name in text, for the rewrite below and the install check
 * (scripts/lint-install-rewrite.cjs). Not directly after path text or a placeholder, with or
 * without a quote; not before a file name, a glob or a brace. Each user decides about a `/`
 * behind the name, and about a `*` before it.
 */
export const COMMAND_START =
  `(?<![${PATH_BEFORE}])(?<![${PATH_BEFORE}]["'])`
  + `(?<!>(?<!(?:<\\/[a-z][a-z0-9-]*|<(?:${HTML_ELEMENTS}))>)["']?)`;
export const COMMAND_END = '(?![A-Za-z0-9_{-]|\\.[A-Za-z0-9*]|\\*(?=[/A-Za-z0-9]|\\.[A-Za-z0-9*{?$\\[]))';

/**
 * A position behind a `*` that stands behind path text (`skills/<star>`), so the star is a glob.
 * Fixed widths: a longer run of stars counts as one, and no search grows with the text.
 */
export const BEHIND_PATH_STAR = `(?<=[${PATH_BEFORE}]["']?\\*{1,3}["']?|\\*{4}["']?)`;

/**
 * Name every command in authored text (capability fragments, the codex, kimi and pi
 * converters) in the runtime's form (#6054): the authoring token, the `/gsd-<cmd>` such
 * text may also hold, and for a `/skill:` runtime the `$gsd-<cmd>` too. Known command
 * names only, so `gsd-tools` and a folder such as `/gsd-data` stay; so does a `/gsd-x`
 * directly after path text (`"$X"/gsd-x` included), or before an extension, a glob or `/`.
 * A `*` may be a glob, so directly behind one, quoted or not, only `**<name>**` converts.
 */
export function formatCommandsInText(text: string, runtime: string, cmdNames: string[] = rosterNames()): string {
  const prefix = String(formatGsdSlash('help', runtime)).startsWith('/skill:') ? '[/$]' : '/';
  const names = nameAlternation(cmdNames);
  const noStar = '(?<!\\*["\']?)';
  const betweenTwoStars = `(?<=(?<![*${PATH_BEFORE}])(?<![${PATH_BEFORE}]["'])\\*\\*)(?=${prefix}gsd-(?:${names})\\*\\*(?![*A-Za-z0-9_/{-]|\\.[A-Za-z0-9*{?$\\[]))`;
  const hyphen = new RegExp(
    `${COMMAND_START}(?:${noStar}|${betweenTwoStars})${prefix}gsd-(${names})(?!\\/)${COMMAND_END}`,
    'g',
  );
  return rewriteCommandForms(text, runtime, cmdNames)
    .replace(hyphen, (_, name: string) => formatGsdSlash(name, runtime) as string);
}

// ─── #3897 rung 2: the per-install `.gsd-runtime` marker, promoted from ──────
// model-resolver.cts (#2297) to this module — the canonical owner of runtime
// identity (resolveRuntime, formatGsdSlash). `bin/install.js` writes
// `<install>/gsd-core/.gsd-runtime` beside VERSION for every runtime install
// (#2297). This module compiles to `gsd-core/bin/lib/runtime-slash.cjs`
// (ADR-457) — the SAME directory `model-resolver.cjs` compiles to — so the
// `__dirname`-relative path below is unchanged from the promoted original.
//
// Cache + test-seam shape, byte-for-behaviour preserved from
// model-resolver.cts:65-77 (N5): module-level `let`, `try/catch -> null`,
// `_setInstallRuntimeMarkerForTests` / `_resetInstallRuntimeMarkerCacheForTests`.
// `model-resolver.cts` now imports this implementation instead of holding its
// own copy; the two `hooks/*.js` marker readers delegate here too (through
// `ensureRuntimeBuild()`, per `scripts/lint-hooks-runtime-build-seam.cjs`).
let _installMarkerCache: string | null | undefined;

/**
 * Read the per-install runtime marker, cached for the process lifetime.
 * Never throws (N4) — an absent/unreadable marker (dev/source tree, an
 * install predating #2297, EACCES, hostile content, ...) is "no signal",
 * never a resolution failure; a throw here would break a session in
 * `gsd-agent-isolation-guard.js`, which is worse than resolving the wrong
 * runtime.
 *
 * The raw marker string is returned as-is (trimmed) — callers MUST route it
 * through `resolveRuntimeNameFromCandidates` before trusting it (N1); this
 * function itself does not normalize so its cached value matches exactly
 * what #2297's tests already assert about the underlying file read.
 */
export function readInstallRuntimeMarker(): string | null {
  if (_installMarkerCache !== undefined) return _installMarkerCache;
  try {
    const markerPath = path.join(__dirname, '..', '..', '.gsd-runtime');
    const raw = fs.readFileSync(markerPath, 'utf8').trim();
    _installMarkerCache = raw || null;
  } catch {
    // No marker: dev/source tree, or an install predating #2297. Fall through
    // to the 'claude' default (keeps tier aliases — never worse than the bug).
    _installMarkerCache = null;
  }
  return _installMarkerCache;
}

// Test seams for the install-marker rung (the dev/source tree has no marker,
// so the file read always bottoms out at 'claude' — these let tests exercise
// the third precedence rung and reset the module-level cache between cases).
export function _setInstallRuntimeMarkerForTests(value: string | null): void {
  _installMarkerCache = value;
}
export function _resetInstallRuntimeMarkerCacheForTests(): void {
  _installMarkerCache = undefined;
}

/**
 * Resolve the explicit runtime for a project directory, from the two
 * explicit sources only — no default is applied.
 *
 *   env.GSD_RUNTIME  >  config.runtime  >  null
 *
 * Returns null when neither explicit source is set, so a caller can
 * distinguish "config said claude" from "nothing was set" (needed by
 * #3245's host-detection rung, which must only run when this returns null).
 *
 * @param projectDir - path to the project directory, or null/undefined
 * @param env - environment variables to read GSD_RUNTIME from; defaults to process.env
 * @returns the resolved runtime name, or null if neither source is set
 */
export function resolveExplicitRuntime(
  projectDir: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const envRuntime = resolveRuntimeNameFromCandidates(env['GSD_RUNTIME']);
  if (envRuntime) return envRuntime;
  const configRuntime = resolveRuntimeNameFromCandidates(readProjectRuntime(projectDir));
  if (configRuntime) return configRuntime;
  return null;
}

/**
 * The `runtime` a PROJECT config sets (workstream or root layer), or `undefined`.
 *
 * Read through the Config Value Resolution Module (#6030), which never rewrites a layer.
 * The global defaults layer is excluded on purpose: the installer stamps `runtime` into the
 * shared `~/.gsd/defaults.json` with whichever runtime installed first, an install identity
 * the marker rung below must outrank (#2840, #4717). A missing or broken config must not crash
 * runtime output formatting, so every failure degrades to `undefined`. The resolver is required
 * lazily because this module sits below the config modules in the load order.
 */
function readProjectRuntime(projectDir: string | null | undefined): unknown {
  if (!projectDir) return undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6030 lazy: the resolver imports modules that import this one
    const { resolveConfigValue } = require('./config-value-resolver.cjs') as typeof import('./config-value-resolver.cjs');
    const resolved = resolveConfigValue('runtime', { cwd: projectDir, family: 'A', quiet: true });
    return resolved.found && (resolved.layer === 'workstream' || resolved.layer === 'root') ? resolved.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective runtime for a project directory.
 *
 *   process.env.GSD_RUNTIME  >  config.runtime  >  install marker  >  'claude'
 *
 * Mirrors the precedence already used by profile-output.cjs and the rest of
 * the runtime resolution chain. Returns a lowercased string so downstream
 * comparisons can be case-blind.
 *
 * #3897 rung 2: the per-install `.gsd-runtime` marker is the THIRD rung,
 * between the two explicit sources and the 'claude' default — matching
 * model-resolver.cts's own description of it as "the third precedence rung"
 * before this reader was promoted here. The marker's raw contents are never
 * trusted verbatim (N1): they are routed through the SAME
 * `resolveRuntimeNameFromCandidates` normalization the env rung uses, so an
 * unknown or hostile marker value degrades exactly like an unknown
 * GSD_RUNTIME value would.
 *
 * @param projectDir - path to the project directory, or null/undefined
 * @returns the resolved runtime name
 */
export function resolveRuntime(projectDir: string | null | undefined): string {
  // The same chain `resolveActiveRuntime` owns, fed by a project directory:
  // one implementation, so the two entry points cannot drift (#5169).
  return resolveActiveRuntime({ runtime: readProjectRuntime(projectDir) });
}

/**
 * Resolve the effective runtime from an ALREADY-LOADED config object — the one
 * chain every consumer of "which runtime is this install" shares (#5169,
 * ADR-5057 §5, #4690):
 *
 *   env.GSD_RUNTIME  >  config.runtime  >  install marker  >  'claude'
 *
 * Canonicalized, so an alias or case variant (`claude-code`, `Claude`) cannot
 * defeat a downstream comparison. `resolveRuntime` above is the same chain for
 * callers that hold a project directory rather than a parsed config; the marker
 * is read through `readInstallRuntimeMarker` in both.
 */
export function resolveActiveRuntime(
  config: Record<string, unknown> | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  return resolveRuntimeNameFromCandidates(
    env['GSD_RUNTIME'],
    config ? config['runtime'] : undefined,
    readInstallRuntimeMarker(),
  ) || 'claude';
}

/**
 * Convenience: format using the runtime resolved from a project directory.
 * Equivalent to `formatGsdSlash(name, resolveRuntime(projectDir))`.
 */
export function formatGsdSlashFor(projectDir: string | null | undefined, commandName: unknown): unknown {
  return formatGsdSlash(commandName, resolveRuntime(projectDir));
}

/**
 * #4859: the command as the project's runtime registers it, typed as a string —
 * for runtime code that builds user-facing guidance. String literals in compiled
 * runtime code are printed verbatim (the install-time conversion only rewrites
 * markdown artifact bodies), so a hard-coded `/gsd:<cmd>` names a command no
 * install route registers. Route every such reference through here:
 * `runtimeCommand(cwd, 'plan-phase 3 --research')` → `/gsd-plan-phase 3 --research`
 * (`$gsd-plan-phase …` on Codex). `commandName` is the bare name plus any argument tail.
 */
export function runtimeCommand(projectDir: string | null | undefined, commandName: string): string {
  return String(formatGsdSlashFor(projectDir, commandName));
}
