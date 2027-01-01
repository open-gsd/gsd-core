/**
 * Loop Resolver — ADR-857 phase 3c registry-consuming query
 *
 * Given a loop point (one of the 13 canonical points from loop-host-contract.cjs),
 * filters the materialized Capability Registry by config activation and returns
 * the active hooks as a JSON envelope with a rendered-markdown field.
 *
 * Consumed live by the landed phase-6 loop-hook cutovers: plan-phase.md / autonomous.md
 * at plan:pre (ui-phase) and autonomous.md at verify:post (ui-review). Further per-feature
 * cutovers are ongoing.
 *
 * Command surface: gsd-tools loop render-hooks <point>
 *
 * Exports (three things):
 *   resolveLoopHooks({ point, registry, config }) → { point, activeHooks }
 *   renderLoopHooks(resolved) → markdown string
 *   cmdLoopRenderHooks(cwd, point, raw, options) — I/O entry point
 *
 * Both pure functions (resolveLoopHooks, renderLoopHooks) take explicit
 * registry/config arguments so they are trivially testable without I/O.
 *
 * Dependencies (leaf modules only — no circular risk):
 *   - ./config-loader.cjs  (loadConfig)
 *   - ./io.cjs             (output, error)
 *   - ./capability-activation.cjs (resolveConfigKey, _resolveActivationValue, _getNestedConfigValue)
 *   - loop-host-contract.cjs (CANONICAL_POINTS via LOOP_HOST_CONTRACT)
 *   - capability-registry.cjs (byLoopPoint, consumed at call time)
 *   - capability-state.cjs (resolveCapabilityRuntimeState — for capabilities list)
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import ioMod = require('./io.cjs');
const { output: coreOutput, error: coreError, printableArg } = ioMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');
const { resolvePhaseArtifactFile } = verificationMod;
import { PathAcceptance } from './security.cjs';
import { formatCommandsInText, readInstallRuntimeMarker, resolveRuntime } from './runtime-slash.cjs';
import { launcherReference, nameLaunchers } from './launcher-text.cjs';
import { requirePlanningArtifactPath, resolveProjectContext, requireProjectContext, type ProjectContext } from './project-context.cjs';
import { platformWriteSync, toPosixPath } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6533: CJS module without typed exports
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7888: CJS interop import, as in the sibling modules
import quickResume = require('./quick-resume.cjs');

// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoaderModule = require('./config-loader.cjs');
const { loadConfig } = configLoaderModule;

// eslint-disable-next-line @typescript-eslint/no-require-imports
import capabilityStateModule = require('./capability-state.cjs');
const { resolveCapabilityRuntimeState } = capabilityStateModule;

// ─── Capability-activation engine (single owner for config-key precedence) ────
// eslint-disable-next-line @typescript-eslint/no-require-imports
import capabilityActivationModule = require('./capability-activation.cjs');
const { _getNestedConfigValue, _resolveActivationValue, _resolvePointGate, resolveConfigKey } = capabilityActivationModule;

// ─── Canonical points (derived from LOOP_HOST_CONTRACT — authoritative 12) ───

// FIX 2: Derive the authoritative canonical set from LOOP_HOST_CONTRACT so it
// cannot drift from the host contract. CANONICAL_POINTS_FALLBACK is kept as an
// alias for backward compatibility in tests and exports.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const _loopHostContract = require('./loop-host-contract.cjs') as { LOOP_HOST_CONTRACT: Array<{ points: string[] }> };
const CANONICAL_POINTS: ReadonlyArray<string> = (() => {
  try {
    const contract = _loopHostContract.LOOP_HOST_CONTRACT;
    if (Array.isArray(contract)) {
      const pts: string[] = [];
      for (const step of contract) {
        if (step && Array.isArray(step.points)) {
          for (const p of step.points) {
            if (typeof p === 'string') pts.push(p);
          }
        }
      }
      if (pts.length > 0) return pts;
    }
  } catch { /* fall through to hardcoded fallback */ }
  return [
    'discuss:pre',
    'discuss:post',
    'plan:pre',
    'plan:post',
    'execute:pre',
    'execute:wave:pre',
    'execute:wave:post',
    'execute:post',
    'verify:pre',
    'verify:post',
    'ship:pre',
    'ship:post',
    'review:pre',
  ];
})();

// Alias for backward compatibility (tests import this name)
const CANONICAL_POINTS_FALLBACK: ReadonlyArray<string> = CANONICAL_POINTS;

// FIX 2: _getCanonicalPoints now returns the authoritative CANONICAL_POINTS set
// derived from LOOP_HOST_CONTRACT — not the registry's byLoopPoint keys.
// The registry's byLoopPoint is only used to READ hooks, not to define valid points.
function _getCanonicalPoints(_registry: Record<string, unknown>): ReadonlyArray<string> {
  return CANONICAL_POINTS;
}

// ─── (Precedence engine imported from capability-activation.cjs above) ────────

// ─── Types ────────────────────────────────────────────────────────────────────

interface HookRef {
  skill?: string;
  agent?: string;
  [key: string]: unknown;
}

interface RawHook {
  capId?: unknown;
  point?: unknown;
  ref?: unknown;
  into?: unknown;
  fragment?: unknown;
  produces?: unknown;
  consumes?: unknown;
  when?: unknown;
  onError?: unknown;
  blocking?: unknown;
  check?: unknown;
  /** #4209 DISP-02: step-only reviewer-lane opt-in trait; validated boolean upstream. */
  supportsReviewerLanes?: unknown;
  /** #6533 (ADR-6178 D1): the execution contexts the hook runs in; absent = unannotated. */
  executionContexts?: unknown;
}

type HookKind = 'step' | 'contribution' | 'gate';

interface ActiveHook {
  capId: string;
  kind: HookKind;
  ref?: HookRef;
  into?: string;
  fragment?: { inline?: string; path?: string };
  when?: string;
  produces?: string[];
  consumes?: string[];
  blocking?: boolean;
  check?: unknown;
  onError?: string;
  /** Resolved capability-owned config values declared in the contribution's configValues map. */
  configValues?: Record<string, unknown>;
  /**
   * #4209 DISP-02: step-only reviewer-lane opt-in trait. Only present (and only
   * ever `true`) when the source step declared a literal `true`; omitted or
   * `false` never reach the active hook — the field is inert by absence, not
   * by carrying `false`.
   */
  supportsReviewerLanes?: true;
}

interface ResolveLoopHooksInput {
  point: string;
  registry: Record<string, unknown>;
  config: Record<string, unknown>;
  /** Optional cwd — enables raw config.json fallback reads (FIX 1 precedence level 2). */
  cwd?: string;
  /**
   * Optional capability-state map; when present, inactive capabilities do not render hooks.
   * Each entry carries both `enabled` (installed+surfaced) and `active` (enabled+configActivation).
   * The resolver gates on `active` so that the config activation key (activationKey) is
   * honoured even when no per-hook `when` guard is present (Phase 4 tri-state alignment).
   *
   * `active` is REQUIRED (not optional) so the gate is fail-closed: a missing or undefined
   * `active` field is a compile error, never silently treated as truthy.
   */
  capabilityStatesById?: Map<string, { enabled?: boolean; active: boolean }> | Record<string, { enabled?: boolean; active: boolean }>;
  /**
   * #6533 (ADR-6178 D1): the execution context to filter by, after the activation filters. Default `phase`: hooks
   * with no `executionContexts` or one listing "phase". `quick`: hooks listing "quick". `quick-legacy`: hooks with
   * no field. `quick-batch-legacy`: hooks with no field or one listing "quick".
   */
  context?: string;
}

interface ResolveLoopHooksResult {
  point: string;
  activeHooks: ActiveHook[];
}

// ─── Execution contexts (#6533, ADR-6178 D1) ──────────────────────────────────

/** The `--context` values a render accepts; the phase context is the absence of the flag. */
const RENDER_CONTEXT_VALUES: ReadonlyArray<string> = ['quick', 'quick-legacy', 'quick-batch-legacy'];
/** The contexts a resolution filters by; `phase` is the default. */
const RESOLVE_CONTEXTS: ReadonlyArray<string> = ['phase', ...RENDER_CONTEXT_VALUES];

/**
 * Whether a hook belongs to `context`. A present field that is not an array (a manifest the validator refuses)
 * matches no context.
 */
function matchesExecutionContext(hook: RawHook, context: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(hook, 'executionContexts')) return context !== 'quick';
  const value = hook['executionContexts'];
  if (!Array.isArray(value)) return false;
  if (context === 'phase') return value.includes('phase');
  if (context === 'quick' || context === 'quick-batch-legacy') return value.includes('quick');
  return false;
}

// ─── Pure resolver ─────────────────────────────────────────────────────────────

/**
 * Pure resolver: given a point, registry, and config, returns the active hooks.
 *
 * Throws if `point` is not one of the 13 canonical points (caller converts to
 * io.error). Never throws for malformed registry/hook entries — skips and
 * continues.
 *
 * Ordering: steps first, then contributions, then gates. Within each array,
 * the materialized registry order is preserved.
 *
 * Activation: a hook with no `when` is always active. With `when` (dotted key),
 * resolved against `config`; active iff truthy. Inactive hooks are filtered out.
 */
function resolveLoopHooks(input: ResolveLoopHooksInput): ResolveLoopHooksResult {
  const { point, registry, config, cwd, capabilityStatesById } = input;
  const context = input.context === undefined ? 'phase' : input.context;
  if (!RESOLVE_CONTEXTS.includes(context)) {
    throw new Error(`Invalid execution context: "${context}". Valid contexts: ${RESOLVE_CONTEXTS.join(', ')}`);
  }

  // Validate point
  const canonicalPoints = _getCanonicalPoints(registry);
  if (!canonicalPoints.includes(point)) {
    throw new Error(
      `Invalid loop point: "${point}". Valid points: ${canonicalPoints.join(', ')}`,
    );
  }

  // Guard: registry missing byLoopPoint
  const byLoopPoint = registry['byLoopPoint'];
  if (!byLoopPoint || typeof byLoopPoint !== 'object' || Array.isArray(byLoopPoint)) {
    return { point, activeHooks: [] };
  }
  const byLoopPointMap = byLoopPoint as Record<string, unknown>;

  // Guard: point missing in registry
  const entry = byLoopPointMap[point];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { point, activeHooks: [] };
  }
  const entryMap = entry as Record<string, unknown>;

  const activeHooks: ActiveHook[] = [];

  // Helper: check activation using single-key precedence resolver (FIX 1 + FIX 3)
  function isActive(hook: RawHook): boolean {
    const when = hook['when'];
    if (when !== undefined && when !== null) {
      // FIX 3: `when` present but not a non-empty string → malformed registry data → INACTIVE
      if (typeof when !== 'string' || when.length === 0) return false;
      if (!_resolveActivationValue(when, config, cwd, registry)) return false;
    }
    // #3661: optional point-selection gate — see capability-activation.cts.
    return _resolvePointGate((hook as Record<string, unknown>)['pointFrom'], point, config, cwd, registry);
  }

  function isCapabilityActive(capId: string): boolean {
    if (!capabilityStatesById) return true;
    const state = capabilityStatesById instanceof Map
      ? capabilityStatesById.get(capId)
      : capabilityStatesById[capId];
    if (!state) return false;
    // Fail-closed gate: only render the hook when active is explicitly true.
    // A capability can be installed and surfaced (enabled=true) but config-disabled
    // (active=false); in that case the hook must not render.
    // Phase 4 tri-state alignment: `active` is now required (not optional), so
    // `=== true` is the correct fail-closed check (not `!== false`).
    return state.active === true;
  }

  // Helper: safe string array
  function toStringArray(v: unknown): string[] {
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is string => typeof x === 'string');
  }

  function toFragment(v: unknown): { inline?: string; path?: string } | undefined {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const raw = v as Record<string, unknown>;
    const fragment: { inline?: string; path?: string } = {};
    if (typeof raw.inline === 'string') fragment.inline = raw.inline;
    if (typeof raw.path === 'string') fragment.path = raw.path;
    return Object.keys(fragment).length > 0 ? fragment : undefined;
  }

  /**
   * Resolve declared configValues for a contribution hook.
   * The hook may carry `configValues: { alias: "dotted.key", ... }`.
   * Each key is resolved using the same four-level precedence as activation resolution,
   * but returning the raw value (not coerced to boolean) so numeric/string config values
   * are preserved (e.g. security_asvs_level: 2, security_block_on: "medium").
   */
  function resolveConfigValues(hook: RawHook): Record<string, unknown> | undefined {
    const raw = (hook as Record<string, unknown>)['configValues'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const rawMap = raw as Record<string, unknown>;
    const resolved: Record<string, unknown> = {};
    for (const [alias, dotKey] of Object.entries(rawMap)) {
      // Prototype-pollution guard (inline literal, CodeQL barrier)
      if (alias === '__proto__' || alias === 'constructor' || alias === 'prototype') continue;
      if (typeof dotKey !== 'string') continue;
      const r = resolveConfigKey(dotKey, { config, cwd, registry });
      if (r.found) resolved[alias] = r.value;
    }
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  }

  // Process steps
  const stepsRaw = entryMap['steps'];
  const steps: RawHook[] = Array.isArray(stepsRaw) ? (stepsRaw as RawHook[]) : [];
  for (const hook of steps) {
    if (!hook || typeof hook !== 'object') continue;
    const capId = typeof hook['capId'] === 'string' ? hook['capId'] : '';
    if (!isCapabilityActive(capId)) continue;
    if (!isActive(hook)) continue;
    if (!matchesExecutionContext(hook, context)) continue;
    const ref = (typeof hook['ref'] === 'object' && hook['ref'] !== null)
      ? (hook['ref'] as HookRef)
      : undefined;
    const when = typeof hook['when'] === 'string' ? hook['when'] : undefined;
    const fragment = toFragment(hook['fragment']);
    const produces = toStringArray(hook['produces']);
    const consumes = toStringArray(hook['consumes']);
    const onError = typeof hook['onError'] === 'string' ? hook['onError'] : undefined;
    const active: ActiveHook = { capId, kind: 'step' };
    if (ref !== undefined) active.ref = ref;
    if (fragment !== undefined) active.fragment = fragment;
    if (when !== undefined) active.when = when;
    if (produces.length > 0) active.produces = produces;
    if (consumes.length > 0) active.consumes = consumes;
    if (onError !== undefined) active.onError = onError;
    // #4209 DISP-02: only a literal `true` projects; absent/false stay inert.
    if (hook['supportsReviewerLanes'] === true) active.supportsReviewerLanes = true;
    activeHooks.push(active);
  }

  // Process contributions
  const contributionsRaw = entryMap['contributions'];
  const contributions: RawHook[] = Array.isArray(contributionsRaw) ? (contributionsRaw as RawHook[]) : [];
  for (const hook of contributions) {
    if (!hook || typeof hook !== 'object') continue;
    const capId = typeof hook['capId'] === 'string' ? hook['capId'] : '';
    if (!isCapabilityActive(capId)) continue;
    if (!isActive(hook)) continue;
    if (!matchesExecutionContext(hook, context)) continue;
    const into = typeof hook['into'] === 'string' ? hook['into'] : undefined;
    const fragment = toFragment(hook['fragment']);
    const when = typeof hook['when'] === 'string' ? hook['when'] : undefined;
    const produces = toStringArray(hook['produces']);
    const consumes = toStringArray(hook['consumes']);
    const onError = typeof hook['onError'] === 'string' ? hook['onError'] : undefined;
    const configValuesResolved = resolveConfigValues(hook);
    const active: ActiveHook = { capId, kind: 'contribution' };
    if (into !== undefined) active.into = into;
    if (fragment !== undefined) active.fragment = fragment;
    if (when !== undefined) active.when = when;
    if (produces.length > 0) active.produces = produces;
    if (consumes.length > 0) active.consumes = consumes;
    if (onError !== undefined) active.onError = onError;
    if (configValuesResolved !== undefined) active.configValues = configValuesResolved;
    activeHooks.push(active);
  }

  // Process gates
  const gatesRaw = entryMap['gates'];
  const gates: RawHook[] = Array.isArray(gatesRaw) ? (gatesRaw as RawHook[]) : [];
  for (const hook of gates) {
    if (!hook || typeof hook !== 'object') continue;
    const capId = typeof hook['capId'] === 'string' ? hook['capId'] : '';
    if (!isCapabilityActive(capId)) continue;
    if (!isActive(hook)) continue;
    if (!matchesExecutionContext(hook, context)) continue;
    const when = typeof hook['when'] === 'string' ? hook['when'] : undefined;
    const check = hook['check'] !== undefined ? hook['check'] : undefined;
    const blocking = typeof hook['blocking'] === 'boolean' ? hook['blocking'] : undefined;
    const onError = typeof hook['onError'] === 'string' ? hook['onError'] : undefined;
    const active: ActiveHook = { capId, kind: 'gate' };
    if (when !== undefined) active.when = when;
    if (check !== undefined) active.check = check;
    if (blocking !== undefined) active.blocking = blocking;
    if (onError !== undefined) active.onError = onError;
    activeHooks.push(active);
  }

  return { point, activeHooks };
}

// ─── Pure renderer ─────────────────────────────────────────────────────────────

/**
 * Pure renderer: given a resolved result, returns a deterministic markdown string.
 *
 * Empty active set → returns a "no active hooks" placeholder line.
 * Steps: heading with ordinal + invocable skill id + capId, produces/consumes lines.
 * Contributions: labeled block.
 * Gates: check name, blocking flag, onError.
 */
function renderLoopHooks(resolved: ResolveLoopHooksResult): string {
  const { point, activeHooks } = resolved;

  if (activeHooks.length === 0) {
    return `_No active hooks at ${point}._`;
  }

  const lines: string[] = [];
  let stepOrdinal = 0;

  for (const hook of activeHooks) {
    if (hook.kind === 'step') {
      stepOrdinal += 1;
      const refStr = hook.ref?.skill
        ? `skill:gsd-${hook.ref.skill}`
        : hook.ref?.agent
          ? `agent:${hook.ref.agent}`
          : JSON.stringify(hook.ref ?? {});
      lines.push(`### Step ${stepOrdinal}: ${refStr} (${hook.capId})`);
      if (hook.produces && hook.produces.length > 0) {
        lines.push(`- produces: ${hook.produces.join(', ')}`);
      }
      if (hook.consumes && hook.consumes.length > 0) {
        lines.push(`- consumes: ${hook.consumes.join(', ')}`);
      }
      if (hook.when) {
        lines.push(`- when: \`${hook.when}\``);
      }
      if (hook.onError) {
        lines.push(`- onError: ${hook.onError}`);
      }
      if (hook.fragment?.inline) {
        lines.push('');
        lines.push(hook.fragment.inline);
      } else if (hook.fragment?.path) {
        lines.push('');
        lines.push(`_Step fragment path is declared but not rendered by loop-resolver: ${hook.fragment.path}_`);
      }
      lines.push('');
    } else if (hook.kind === 'contribution') {
      lines.push(`<contribution from="${hook.capId}" into="${hook.into ?? '(unset)'}">`);
      if (hook.fragment?.inline) {
        lines.push(hook.fragment.inline);
      } else if (hook.fragment?.path) {
        lines.push(`_Contribution fragment path is declared but not rendered by loop-resolver: ${hook.fragment.path}_`);
      }
      if (hook.produces && hook.produces.length > 0) {
        lines.push(`- produces: ${hook.produces.join(', ')}`);
      }
      if (hook.consumes && hook.consumes.length > 0) {
        lines.push(`- consumes: ${hook.consumes.join(', ')}`);
      }
      if (hook.when) {
        lines.push(`- when: \`${hook.when}\``);
      }
      if (hook.onError) {
        lines.push(`- onError: ${hook.onError}`);
      }
      lines.push('</contribution>');
      lines.push('');
    } else if (hook.kind === 'gate') {
      let checkStr = '(none)';
      if (hook.check !== undefined && hook.check !== null) {
        checkStr = typeof hook.check === 'object'
          ? JSON.stringify(hook.check)
          : typeof hook.check === 'string' || typeof hook.check === 'number' || typeof hook.check === 'boolean'
            ? String(hook.check)
            : '(complex)';
      }
      lines.push(`**Gate** (${hook.capId}): check=${checkStr}, blocking=${String(hook.blocking ?? false)}, onError=${hook.onError ?? 'skip'}`);
      if (hook.when) {
        lines.push(`- when: \`${hook.when}\``);
      }
      lines.push('');
    }
  }

  // Trim trailing blank line
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  return lines.join('\n');
}

// ─── I/O command handler ───────────────────────────────────────────────────────

/**
 * Command entry point: load registry + config, resolve + render, emit envelope.
 *
 * Envelope: { point, activeHooks, rendered }
 * On invalid point, emits io.error instead of throwing.
 *
 * Config note: FIX 1 replaced _loadMergedConfig (whole-config deep-merge) with a
 * per-hook single-key activation resolver (_resolveActivationValue). The resolver
 * checks loadConfig result first, then raw config.json files directly (workstream
 * then root), then the registry's configSchema default. This eliminates the
 * merged-object-from-untrusted-keys security concern and correctly handles
 * pre-cutover keys like `workflow.ui_phase` that live in config.json but are not
 * yet exposed through loadConfig's whitelist.
 *
 * --active-cap <capId>: when present, resolves hooks for <point> exactly as the
 * normal path does, then prints exactly `true` (if any resolved activeHook has
 * capId === <capId>) or `false` followed by a single newline, and exits 0.
 * No JSON envelope is emitted — output is clean for shell $(…) capture.
 * Missing <capId> value → coreError + non-zero exit.
 * Unknown/inactive capId → `false` (not an error).
 */
// #2009: a capability id surfaced inside the runnable `gsd capability remove <id>`
// remediation must match the canonical kebab-case id shape (identical to
// capability-consent.cts / capability-ledger.cts) before it is embedded — a raw
// overlay directory name is attacker-controlled and can carry shell/markdown
// metacharacters (backticks, ';', '|', '$()'). An id that fails this check is
// withheld and no runnable command is rendered for it.
const LOAD_FAIL_CAP_ID_RE = /^[a-z][a-z0-9-]*$/;

// #2009: neutralize control chars, newlines, and backticks from a third-party
// load-failure reason so a malicious manifest cannot break out of the warning
// line or inject markdown / prompt content into the surfaced message.
function sanitizeLoadFailReason(reason: unknown): string {
  const cleaned = String(reason)
    // Strip C0 control chars, DEL, and backticks; collapse remaining whitespace.
    .replace(/[\x00-\x1F\x7F`]/g, ' ')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return cleaned || '(no reason given)';
}

interface ResolvedActiveHooks {
  point: string;
  activeHooks: ActiveHook[];
  warnings: string[];
}

/**
 * The full config/registry/capability-state resolution `cmdLoopRenderHooks` performs, minus its
 * CLI-only output formatting — extracted so an in-process caller (e.g. `review-lane dispatch-step`
 * self-verifying a `supportsReviewerLanes` trait) can reach the SAME resolution `gsd_run loop
 * render-hooks <point> --raw` would give it, without spawning a subprocess and re-parsing its
 * stdout (which was subject to `io.cjs`'s `@file:` overflow protocol on the rendered-string
 * envelope — a bug class this in-process call cannot hit, since it never touches that envelope
 * or its rendering at all).
 *
 * Throws on an invalid `point` (mirrors `resolveLoopHooks`); callers convert to their own error
 * channel. Emits the same loud stderr load-failure warnings `cmdLoopRenderHooks` always has,
 * regardless of caller — a skipped gate must never be silently invisible.
 */
function resolveActiveHooksForPoint(
  ctx: ProjectContext,
  point: string,
  options: Record<string, unknown> = {},
): ResolvedActiveHooks {
  requireProjectContext(ctx, 'resolveActiveHooksForPoint');
  const cwd = ctx.projectRoot;
  const runtimeConfigDir = typeof options['configDir'] === 'string'
    ? options['configDir']
    : undefined;
  // #2003: thread an explicit --runtime override into the capability-state
  // resolver so the config-dir resolution bypasses the persisted-runtime
  // fallback (GSD_RUNTIME → config.runtime). Without this, a repo with persisted
  // runtime:"codex" resolves the config dir to ~/.codex and execute:post /
  // verify:post hooks silently no-op when the operator drives from Claude Code.
  const runtimeOverride = typeof options['runtime'] === 'string' ? options['runtime'] : undefined;
  // Load the config snapshot ONCE and share it with both the capability-state
  // resolver (via configOverride) and loop-hook resolution, so federated keys
  // present in loadConfig resolve identically for `active` and for hook when/
  // configValues — eliminating the previous double loadConfig() call. Note: keys
  // absent from loadConfig still fall through to raw .planning/config.json reads
  // (precedence levels 2-3) in each pass; that residual re-read window is
  // pre-existing (unchanged by this consolidation), not introduced here.
  let config: Record<string, unknown>;
  try {
    config = loadConfig(ctx);
  } catch {
    config = {};
  }
  const state = resolveCapabilityRuntimeState(ctx, runtimeConfigDir, config, runtimeOverride) as {
    warnings?: string[];
    capabilities: Array<{ id: string; enabled?: boolean; active: boolean }>;
  };
  // Load overlay-aware registry (ADR-1244 D2 wiring) so installed third-party
  // capabilities are visible to loop rendering exactly like first-party ones.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { loadRegistry } = require('./capability-loader.cjs') as { loadRegistry: (opts?: Record<string, unknown>) => Record<string, unknown> };
  // #1459 IC-04: thread the consent home (process.env.GSD_HOME) EXPLICITLY so a consented project cap's
  // loop surfaces (steps/gates/contributions) render here at the SAME home that gated its activation.
  const registry = loadRegistry({ includeInstalled: true, cwd, gsdHome: process.env['GSD_HOME'] });
  const capabilityStatesById = new Map<string, { enabled?: boolean; active: boolean }>();
  for (const cap of state.capabilities || []) {
    capabilityStatesById.set(cap.id, cap);
  }

  // #6533 (ADR-6178 D1): the context filter; the default (phase) keeps every existing caller's result.
  const context = typeof options['context'] === 'string' ? options['context'] : 'phase';
  const resolved: ResolveLoopHooksResult = resolveLoopHooks({ point, registry, config, cwd, capabilityStatesById, context });

  // ── ADR-1244 D2: load-failed capability gates FAIL OPEN with a loud warning ────
  // Decision (#2009): a capability that failed to LOAD must not block the loop.
  // The prior behavior injected a BLOCKING synthetic gate (blocking:true,
  // onError:'halt') at every point where the skipped cap declared a gate, so a
  // single incompatible capability halted every ship:pre / verify:post
  // project-wide for a load error unrelated to what the gate checked — with no
  // remediation surfaced. We now fail OPEN: no gate is injected (the loop proceeds
  // and `--active-cap <failed-cap>` correctly reports it inactive), and a loud
  // warning is emitted instead — to STDERR (which the operator, or the agent
  // running the command, actually sees regardless of how the host workflow
  // consumes stdout) AND in the envelope's `warnings` channel for structured
  // consumers. The warning names the load reason and the exact
  // `gsd capability remove <id>` remediation so the operator can clear the broken
  // capability. blockedGates is still recorded by the loader; only the consequence
  // changes from block to warn. step/contribution overlays were already skip-open.
  //
  // The gate injection was dropped rather than made non-blocking because no host
  // workflow generically surfaces an arbitrary gate's message at ship:pre /
  // verify:post (consumers dispatch on specific capIds / ref.skills), and the
  // generic gate consumers expect an object-shaped `check`, not a prose string —
  // so an injected advisory gate would be silently dropped or mis-dispatched. A
  // stderr warning is the channel that is actually surfaced. (See #2009 review.)
  const overlayMeta = (registry as { _overlay?: { blockedGates?: Array<{ point: string; capId: string; reason: string }> } })['_overlay'];
  const loadFailWarnings: string[] = [];
  if (overlayMeta && Array.isArray(overlayMeta.blockedGates)) {
    for (const blocked of overlayMeta.blockedGates) {
      if (blocked.point !== point) continue;
      // Security (#2009 review): capId/reason come from a third-party manifest or
      // directory name. Validate capId before embedding it in the runnable
      // remediation command; withhold it (no runnable command) if it is not a
      // canonical id. Strip control chars/backticks from reason.
      const idValid = LOAD_FAIL_CAP_ID_RE.test(String(blocked.capId));
      const capLabel = idValid
        ? `"${blocked.capId}"`
        : 'with an invalid id (withheld) under .gsd/capabilities/';
      const remediation = idValid
        ? `Run \`gsd capability remove ${blocked.capId}\` to remove it, or fix the load error.`
        : 'Remove the offending capability directory under .gsd/capabilities/, or fix the load error.';
      loadFailWarnings.push(
        `capability ${capLabel} failed to load (${sanitizeLoadFailReason(blocked.reason)}); ` +
        `its gate at ${point} is SKIPPED and NOT enforced (failing open). ${remediation}`,
      );
    }
  }
  // Emit loudly to stderr in EVERY output mode (including --active-cap), so a
  // skipped gate is never silently invisible to the operator/agent.
  for (const w of loadFailWarnings) {
    process.stderr.write(`gsd: warning — ${w}\n`);
  }

  // Surface capability-state warnings and the #2009 load-failure fail-open warnings together
  // (in addition to the stderr emission above, which is the channel host workflows actually see).
  const combinedWarnings = [...(state.warnings || []), ...loadFailWarnings];

  return { point: resolved.point, activeHooks: resolved.activeHooks, warnings: combinedWarnings };
}

// ─── #5105 R2: post-fingerprint hook gating ────────────────────────────────

interface SkippedHook {
  capId: string;
  kind: 'step';
  ref?: HookRef;
  reason: 'produces-present';
  artifacts: string[];
}

/**
 * #5105 R2: a `produces` entry `p` "exists" in `phaseDir` when it resolves via
 * the SAME phase-artifact selection core `resolveVerificationFile`/
 * `resolveUatFile` delegate to (`resolvePhaseArtifactFile`, `verification.cts`)
 * — no second derivation of "which file counts as this phase's artifact"
 * (#3473 F2's generative-divergence class). That core is pure and takes an
 * already-read directory listing of REGULAR-file names only, so a directory
 * of the same name, or a suffixed near-miss (`p.bak`, `p.tmp`), never counts,
 * and `phaseDirName` scoping rejects a stray cross-phase file (`02-SECURITY.md`
 * inside a `01-foo` phase dir) exactly as the aggregate scans do.
 */
function producesEntryPresent(fileNames: readonly string[], phaseDirName: string, p: string): boolean {
  return resolvePhaseArtifactFile([...fileNames], p, { phaseDirName, allowBare: true }) !== null;
}

/**
 * #5105 R2: partition `activeHooks` by whether every one of a `kind:"step"`
 * hook's declared `produces` artifacts already exists (as a regular file)
 * directly in `phaseDir`. A hook with `produces: []` (e.g. mempalace-capture),
 * and every gate/contribution, passes through unchanged in `activeHooks`.
 *
 * Throws when `phaseDir` cannot be read (fail closed — the caller converts
 * this to a `coreError` exit, never a silent pass-everything-through).
 */
function partitionHooksByFingerprint(
  activeHooks: readonly ActiveHook[],
  phaseDir: string,
): { activeHooks: ActiveHook[]; skippedHooks: SkippedHook[] } {
  const entries = fs.readdirSync(phaseDir, { withFileTypes: true });
  const fileNames = entries.filter((e) => e.isFile()).map((e) => e.name);
  const phaseDirName = path.basename(phaseDir);

  const kept: ActiveHook[] = [];
  const skipped: SkippedHook[] = [];
  for (const hook of activeHooks) {
    if (hook.kind !== 'step' || !hook.produces || hook.produces.length === 0) {
      kept.push(hook);
      continue;
    }
    const everyProduced = hook.produces.every((p) => producesEntryPresent(fileNames, phaseDirName, p));
    if (everyProduced) {
      skipped.push({
        capId: hook.capId,
        kind: 'step',
        ref: hook.ref,
        reason: 'produces-present',
        artifacts: [...hook.produces],
      });
    } else {
      kept.push(hook);
    }
  }
  return { activeHooks: kept, skippedHooks: skipped };
}

// ─── The quick invocation contract (#6533, ADR-6178 D3) ──────────────────────

const { QUICK_ID_RE } = planningWorkspace;
const QUICK_MODES_RE = /^(none|discuss(,research)?(,validate)?|research(,validate)?|validate)$/;
/** The most UTF-8 bytes `description` holds in `<quick_id>-TASK.json`; the full text then goes to DESCRIPTION.md. */
const TASK_DESCRIPTION_MAX_BYTES = 16 * 1024;

/** One cell of a quick host, as the generated QUICK_HOST_CONTRACT declares it. */
interface QuickCell {
  host: string;
  point: string;
  kind: string;
  into: string | null;
  mode: string;
}

interface QuickContext {
  quick_id: string;
  task_dir: string;
  task_file: string | null;
  cwd: string;
  modes: string[];
  batch_id: null;
  planning: null;
  items: null;
}

type ErrorReason = NonNullable<Parameters<typeof coreError>[1]>;
const { ERROR_REASON } = ioMod;

/** An error that carries its typed `reason`, and a filesystem `code` when it has one, for `quickError`. */
function quickRefusal(reason: ErrorReason, message: string, code?: string): Error {
  return Object.assign(new Error(message), { reason }, code === undefined ? {} : { code });
}

/** Throw unless `quickId` and `modes` follow the D3 grammars (validated before any use). */
function validateQuickArgs(quickId: unknown, modes: unknown): void {
  if (typeof quickId !== 'string' || !QUICK_ID_RE.test(quickId)) {
    throw quickRefusal(ERROR_REASON.USAGE, `invalid quick id ${JSON.stringify(quickId)}: expected ${QUICK_ID_RE.source}`);
  }
  if (typeof modes !== 'string' || !QUICK_MODES_RE.test(modes)) {
    throw quickRefusal(ERROR_REASON.USAGE, `invalid quick mode set ${JSON.stringify(modes)}: expected discuss, research and validate in that order, comma-separated, or none`);
  }
}

const modesArray = (modes: string): string[] => (modes === 'none' ? [] : modes.split(','));

/** The refusal for a failed read of `what`; its message shows the path escaped, never the error's own text. */
function unreadable(what: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
  return quickRefusal(ERROR_REASON.QUICK_TASK_UNREADABLE, `cannot read ${printableArg(toPosixPath(what))} (${code})`, code);
}

/** `read()`, or `absent` when the path does not exist; any other failure is thrown with its code (#6533). */
function readUnlessAbsent<T>(what: string, absent: T, read: () => T): T {
  try {
    return read();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return absent;
    throw unreadable(what, err);
  }
}

/** The path of `file` with its links resolved; a failure is thrown as `unreadable`. */
function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch (err: unknown) {
    throw unreadable(file, err);
  }
}

/** Fail with `err`'s message under `verb` and its typed reason; a filesystem error's code is also the payload's `code` (--json-errors). */
function quickError(verb: string, err: unknown): void {
  const { code, reason } = (err ?? {}) as { code?: string; reason?: ErrorReason };
  coreError(`${verb}: ${err instanceof Error ? err.message : String(err)}`, reason ?? ERROR_REASON.UNKNOWN, code === undefined ? undefined : { code });
}

/**
 * The one task directory `<planning_root>/quick/<quick_id>-<slug>/`; throws when there is none or more than one, and
 * when the quick directory exists but cannot be read. `dir` is resolved. A write goes to `writeDir`, the unresolved path:
 * the write guard of `gsd_run` sees no link in a resolved one.
 */
function findQuickTaskDir(ctx: ProjectContext, quickId: string): { dir: string; writeDir: string; slug: string } {
  const quickRoot = path.join(planningWorkspace.planningDir(ctx), 'quick');
  const entries = readUnlessAbsent<fs.Dirent[]>(quickRoot, [], () => fs.readdirSync(quickRoot, { withFileTypes: true }));
  const prefix = `${quickId}-`;
  const matches = entries.filter((e) => e.isDirectory() && e.name.startsWith(prefix) && e.name.length > prefix.length);
  if (matches.length !== 1) {
    throw quickRefusal(matches.length === 0 ? ERROR_REASON.QUICK_TASK_DIR_NOT_FOUND : ERROR_REASON.QUICK_TASK_DIR_AMBIGUOUS,
      `quick task ${quickId}: expected exactly one directory ${printableArg(toPosixPath(path.join(quickRoot, prefix)))}*/, found ${matches.length}`);
  }
  const writeDir = path.join(quickRoot, matches[0].name);
  return { dir: realPath(writeDir), writeDir, slug: matches[0].name.slice(prefix.length) };
}

/**
 * Whether the task file is there; throws when anything but a regular file is at its path. lstat: a link is what stands
 * at the path, whatever it points to. The renders and `quick-tasks-task-json` answer alike through it.
 */
function hasQuickTaskFile(taskFile: string): boolean {
  const stats = readUnlessAbsent<fs.Stats | null>(taskFile, null, () => fs.lstatSync(taskFile));
  if (stats && !stats.isFile()) {
    throw quickRefusal(ERROR_REASON.QUICK_TASK_UNREADABLE, `${printableArg(toPosixPath(taskFile))} is not a regular file`);
  }
  return stats !== null;
}

/** The quick context object a D2 call site hands its annotated hooks (built by core, never by the workflow). */
function buildQuickContext(ctx: ProjectContext, quickId: string, modes: string): QuickContext {
  const { dir } = findQuickTaskDir(ctx, quickId);
  const taskFile = path.join(dir, `${quickId}-TASK.json`);
  const hasTaskFile = hasQuickTaskFile(taskFile);
  return {
    quick_id: quickId,
    task_dir: toPosixPath(dir),
    task_file: hasTaskFile ? toPosixPath(taskFile) : null,
    cwd: toPosixPath(realPath(ctx.projectRoot)),
    modes: modesArray(modes),
    batch_id: null,
    planning: null,
    items: null,
  };
}

/** The longest prefix of `text` within `maxBytes` UTF-8 bytes, cut at a character boundary. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Every quick-host cell of the generated contract, each with its host. */
function quickHostCells(): QuickCell[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6533: generated CJS contract, loaded on use
  const { QUICK_HOST_CONTRACT = [] } = require('./loop-host-contract.cjs') as { QUICK_HOST_CONTRACT?: Array<{ host: string; cells: Array<Omit<QuickCell, 'host'>> }> };
  return QUICK_HOST_CONTRACT.flatMap(({ host, cells }) => cells.map((c) => ({ ...c, host })));
}

/** The record of `--run` as the two quick verbs read it (#7888). `modes` is the run's mode set as `--quick-modes` takes it. */
interface QuickRunInput {
  workflow: string;
  steps: Record<string, string>;
  values: Record<string, unknown>;
  modes: string;
}

const RESUMED_RUN = 'resumed-run';
const NOT_EVALUATED_NOTE = 'NOTE: this task scheduled annotated capability hooks. The resumed run does not evaluate its annotated hooks and gates again, not even a gate that stopped the task.';

/**
 * Whether the run skips annotated hooks (ADR-6178 D2); throws for another or an unready run. The record is not trusted:
 * the stored `annotated_hooks=false` counts only with a typed `resume`, or a plan in the task folder, which a continued
 * run had at its `init.quick`. These facts do not tell a continued run from one whose planner wrote the plan since, so
 * the answer says `skipped` and the workflow shows it.
 */
function runSkipsHooks(ctx: ProjectContext, run: QuickRunInput): boolean {
  if (run.workflow !== 'quick') {
    throw quickRefusal(ERROR_REASON.USAGE, `the run is a ${run.workflow} run, not a quick run`);
  }
  const hooks = run.steps['annotated_hooks'];
  if (hooks === undefined) {
    throw quickRefusal(ERROR_REASON.USAGE, 'the run has no annotated_hooks yet; run init.quick with this run first');
  }
  if (hooks !== 'false') return false;
  if (run.values['resume']) return true;
  const name = run.steps['task_dir_name'] ?? '';
  const quickId = quickIdOfRun(run);
  if (!QUICK_ID_RE.test(quickId) || path.basename(name) !== name) return false;
  const taskDir = path.join(planningWorkspace.planningDir(ctx), 'quick', name);
  return quickResume.taskResumeFacts(ctx, taskDir, name, quickId, name.slice(quickId.length + 1)).has_plan;
}

/** The quick id of the run's task folder; `validateQuickArgs` refuses a folder without one. */
const quickIdOfRun = (run: QuickRunInput): string => (run.steps['task_dir_name'] ?? '').slice(0, 10);

/** The answer of `quick-tasks-task-json --run` for a run that skips annotated hooks: nothing is written. */
function skippedTaskJson(ctx: ProjectContext, run: QuickRunInput): Record<string, unknown> {
  const quickId = quickIdOfRun(run);
  const taskFile = QUICK_ID_RE.test(quickId)
    ? path.join(planningWorkspace.planningDir(ctx), 'quick', run.steps['task_dir_name'], `${quickId}-TASK.json`)
    : null;
  const found = taskFile !== null && readUnlessAbsent(taskFile, false, () => fs.statSync(taskFile).isFile());
  return {
    written: false,
    task_file: found ? toPosixPath(taskFile) : null,
    scheduled: 0,
    skipped: RESUMED_RUN,
    ...(found ? { note: NOT_EVALUATED_NOTE } : {}),
  };
}

/**
 * `quick-tasks-task-json --quick-id <id> --quick-modes <set>`, or `--run <id>` alone (ADR-6178 D3): decide whether this
 * quick task schedules an annotated hook and, when it does, write `<quick_id>-TASK.json` schema 1 (and `<quick_id>-DESCRIPTION.md` first,
 * when the description is cut). For every quick-host cell of QUICK_HOST_CONTRACT the mode set enables (`always`, plus
 * `discuss`/`validate` when set), the hooks the quick context resolves at its point that match the cell's kind and
 * target count as scheduled. With none, nothing past the grammar is checked: the task directory is not looked up, so
 * a second directory for the id never stops a task that has no annotated hook. `readDescription` is called only when
 * the file is written. With `run` the id, the modes and the description are the run's, a run that skips annotated hooks
 * writes nothing, and a file that exists is answered as nothing written.
 */
function cmdQuickTasksTaskJson(
  ctx: ProjectContext,
  options: { quickId?: unknown; quickModes?: unknown; run?: QuickRunInput; readDescription: () => string },
  raw: boolean,
  hostCells: ReadonlyArray<QuickCell> = quickHostCells(),
): void {
  requireProjectContext(ctx, 'cmdQuickTasksTaskJson');
  const { run } = options;
  if (run && (typeof options.quickId === 'string' || typeof options.quickModes === 'string')) {
    coreError('quick-tasks-task-json: --quick-id and --quick-modes conflict with --run, which holds the task', ERROR_REASON.FLAG_CONFLICT);
    return;
  }
  if (!run && (typeof options.quickId !== 'string' || typeof options.quickModes !== 'string')) {
    coreError('quick-tasks-task-json requires --run <id>, or --quick-id <id> and --quick-modes <set>', ERROR_REASON.USAGE);
    return;
  }
  let quickId = options.quickId as string;
  let modes = options.quickModes as string;
  let scheduled = 0;
  let taskDir: ReturnType<typeof findQuickTaskDir>;
  try {
    if (run) {
      if (runSkipsHooks(ctx, run)) {
        coreOutput(skippedTaskJson(ctx, run), raw);
        return;
      }
      quickId = quickIdOfRun(run);
      modes = run.modes;
    }
    validateQuickArgs(quickId, modes);
    const enabled = modesArray(modes);
    const cells = hostCells.filter((c) => c.host === 'quick' && (c.mode === 'always' || enabled.includes(c.mode)));
    for (const point of new Set(cells.map((c) => c.point))) {
      const { activeHooks } = resolveActiveHooksForPoint(ctx, point, { context: 'quick' });
      for (const hook of activeHooks) {
        if (cells.some((c) => c.point === point && c.kind === hook.kind && (c.kind !== 'contribution' || c.into === hook.into))) scheduled += 1;
      }
    }
    if (scheduled === 0) {
      coreOutput({ written: false, task_file: null, scheduled: 0 }, raw);
      return;
    }
    taskDir = findQuickTaskDir(ctx, quickId);
  } catch (err: unknown) {
    quickError('quick-tasks-task-json', err);
    return;
  }
  const taskFile = path.join(taskDir.dir, `${quickId}-TASK.json`);
  // ADR-6178 D3: no field changes after the write, so a second call never rewrites the file.
  let exists: boolean;
  try {
    exists = hasQuickTaskFile(taskFile);
  } catch (err: unknown) {
    quickError('quick-tasks-task-json', err);
    return;
  }
  if (exists) {
    // A run that goes on after it wrote the file calls again, so under --run this is no failure.
    if (run) {
      coreOutput({ written: false, task_file: toPosixPath(taskFile), scheduled }, raw);
      return;
    }
    coreError(`quick-tasks-task-json: ${printableArg(toPosixPath(taskFile))} already exists; the task file is written once`, ERROR_REASON.QUICK_TASK_FILE_EXISTS);
    return;
  }
  let description: string;
  try {
    // The task text of the run, without the line ends that the shell's `$(…)` also removed.
    const held = run ? run.steps['task_text'] || run.values['task'] : undefined;
    description = run
      ? (typeof held === 'string' ? held.replace(/\n+$/, '') : '')
      : options.readDescription();
  } catch (err: unknown) {
    quickError('quick-tasks-task-json', quickRefusal(ERROR_REASON.QUICK_TASK_UNREADABLE,
      `could not read the description from stdin: ${err instanceof Error ? err.message : String(err)}`, (err as NodeJS.ErrnoException | null)?.code));
    return;
  }
  if (description.trim() === '') {
    coreError(`quick-tasks-task-json: the description ${run ? 'of the run' : 'on stdin'} is empty`, ERROR_REASON.USAGE);
    return;
  }
  const kept = truncateUtf8(description, TASK_DESCRIPTION_MAX_BYTES);
  const truncated = kept !== description;
  try {
    // The full text, byte for byte: `verbatim` skips the Markdown normalization a .md write would apply.
    if (truncated) platformWriteSync(path.join(taskDir.writeDir, `${quickId}-DESCRIPTION.md`), description, { atomic: true, verbatim: true });
    const body = {
      schema_version: 1,
      quick_id: quickId,
      slug: taskDir.slug,
      batch_id: null,
      description: kept,
      description_truncated: truncated,
    };
    platformWriteSync(path.join(taskDir.writeDir, path.basename(taskFile)), JSON.stringify(body, null, 2) + '\n', { atomic: true });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const text = err instanceof Error ? err.message : String(err);
    // A file system error has a code and holds the path as it is. A refusal of the write guard has no code: it
    // escapes its own paths, and it has a line break before its command.
    quickError('quick-tasks-task-json', quickRefusal(ERROR_REASON.QUICK_TASK_WRITE_FAILED,
      `could not write ${printableArg(toPosixPath(taskFile))}: ${code === undefined ? text : printableArg(text)}`, code));
    return;
  }
  coreOutput({ written: true, task_file: toPosixPath(taskFile), scheduled }, raw);
}

function cmdLoopRenderHooks(
  ctx: ProjectContext,
  point: string,
  raw: boolean,
  options: Record<string, unknown> = {},
): void {
  requireProjectContext(ctx, 'cmdLoopRenderHooks');
  const cwd = ctx.projectRoot;
  if (!point) {
    coreError('loop render-hooks requires a <point> argument. Valid points: ' + CANONICAL_POINTS.join(', '));
    return;
  }

  // #6533 (ADR-6178 D1, D3): --context names the render's context; --quick and --quick-modes come with, and only
  // with, --context quick, and are validated before any use. #7888: with --run the run holds both.
  const renderContext = typeof options['context'] === 'string' ? options['context'] : undefined;
  let quickId = typeof options['quick'] === 'string' ? options['quick'] : undefined;
  let quickModes = typeof options['quickModes'] === 'string' ? options['quickModes'] : undefined;
  const run = renderContext === 'quick' ? options['run'] as QuickRunInput | undefined : undefined;
  let skipped = false;
  if (renderContext !== undefined && !RENDER_CONTEXT_VALUES.includes(renderContext)) {
    coreError(`--context must be one of ${RENDER_CONTEXT_VALUES.join(', ')} (got ${JSON.stringify(renderContext)}); the phase context is the absence of --context`, ERROR_REASON.USAGE);
    return;
  }
  if (renderContext !== 'quick' && (quickId !== undefined || quickModes !== undefined)) {
    coreError('--quick and --quick-modes are accepted only with --context quick', ERROR_REASON.USAGE);
    return;
  }
  if (run && (quickId !== undefined || quickModes !== undefined)) {
    coreError('--quick and --quick-modes conflict with --run, which holds the task', ERROR_REASON.FLAG_CONFLICT);
    return;
  }
  if (renderContext === 'quick') {
    if (!run && (quickId === undefined || quickModes === undefined)) {
      coreError('--context quick requires --run <id>, or --quick <quick_id> and --quick-modes <set>', ERROR_REASON.USAGE);
      return;
    }
    try {
      if (run) {
        skipped = runSkipsHooks(ctx, run);
        if (!skipped) {
          quickId = quickIdOfRun(run);
          quickModes = run.modes;
        }
      }
      if (!skipped) validateQuickArgs(quickId, quickModes);
    } catch (err: unknown) {
      coreError(err instanceof Error ? err.message : String(err), ERROR_REASON.USAGE);
      return;
    }
  }

  // --active-cap <capId> mode: emit 'true' or 'false' only (scanner-safe, no JSON envelope)
  const activeCapId = typeof options['activeCap'] === 'string' ? options['activeCap'] : undefined;
  if (activeCapId !== undefined && activeCapId === '') {
    coreError('--active-cap requires a <capId> value (e.g. --active-cap tdd)');
    return;
  }

  // A run that skips annotated hooks resolves none, so no registry or config can stop it; the point is still checked.
  if (skipped && !CANONICAL_POINTS.includes(point)) {
    coreError(`unknown loop point ${JSON.stringify(point)}. Valid points: ${CANONICAL_POINTS.join(', ')}`, ERROR_REASON.USAGE);
    return;
  }
  let result: ResolvedActiveHooks;
  try {
    result = skipped
      ? { point, activeHooks: [], warnings: [] }
      : resolveActiveHooksForPoint(ctx, point, { ...options, context: renderContext === undefined ? 'phase' : renderContext });
  } catch (err: unknown) {
    const msg = (err instanceof Error) ? err.message : String(err);
    coreError(msg);
    return;
  }

  // #5105 R2: --after-fingerprint <phaseDir> — gate out verify:post steps
  // whose declared artifact(s) already exist in phaseDir (execute-phase
  // already dispatched them before its own fingerprint; a re-dispatch here
  // would write a post-fingerprint covered path for no reason, #4981/#4887).
  const afterFingerprintDir = typeof options['afterFingerprint'] === 'string' ? options['afterFingerprint'] : undefined;
  let skippedHooks: SkippedHook[] | undefined;
  if (afterFingerprintDir !== undefined) {
    // #5105 S10: resolve relative to the handler's own cwd (never the
    // process cwd) and fail closed if it escapes the project root — the same
    // `requireSafePath` seam `uat.cts`'s `cmdUatCompleteSession` uses for its
    // own path argument.
    let safePhaseDir: string;
    try {
      safePhaseDir = requirePlanningArtifactPath(resolveProjectContext(cwd), afterFingerprintDir, '--after-fingerprint directory', PathAcceptance.AbsoluteInsideRoot).resolved;
    } catch (err: unknown) {
      const msg = (err instanceof Error) ? err.message : String(err);
      coreError(`--after-fingerprint directory is unsafe: ${msg}`);
      return;
    }
    let partition: { activeHooks: ActiveHook[]; skippedHooks: SkippedHook[] };
    try {
      partition = partitionHooksByFingerprint(result.activeHooks, safePhaseDir);
    } catch (err: unknown) {
      const msg = (err instanceof Error) ? err.message : String(err);
      coreError(`--after-fingerprint phase directory not found or unreadable: ${afterFingerprintDir} (${msg})`);
      return;
    }
    result = { point: result.point, activeHooks: partition.activeHooks, warnings: result.warnings };
    skippedHooks = partition.skippedHooks;
  }

  if (activeCapId !== undefined) {
    const isActive = result.activeHooks.some((h) => h.capId === activeCapId);
    process.stdout.write(isActive ? 'true\n' : 'false\n');
    return;
  }

  // #6533 (ADR-6178 D3): with no annotated hook at the point the quick context is null and no file is read.
  let quickContext: QuickContext | null = null;
  if (renderContext === 'quick' && result.activeHooks.length > 0) {
    try {
      quickContext = buildQuickContext(ctx, quickId as string, quickModes as string);
    } catch (err: unknown) {
      quickError('loop render-hooks --context quick', err);
      return;
    }
  }

  // Capability fragments are authored once; the runtime's command form is filled in here (#6054).
  const runtime = typeof options['runtime'] === 'string' ? options['runtime'] : resolveRuntime(cwd);
  // #7875: the registry is copied verbatim into each install, so a fragment's launchers are named here, by
  // the install that holds these tools. No marker means a source checkout or the plugin: the text stays.
  const launchers = launcherReference({
    runtime: readInstallRuntimeMarker() ?? 'claude',
    pathPrefix: path.resolve(__dirname, '..', '..', '..').replace(/\\/g, '/'),
  });
  const activeHooks = result.activeHooks.map((hook) => (hook.fragment?.inline
    ? { ...hook, fragment: { ...hook.fragment, inline: nameLaunchers(formatCommandsInText(hook.fragment.inline, runtime), launchers) } }
    : hook));

  const rendered = renderLoopHooks({ point: result.point, activeHooks });
  const envelope: {
    point: string;
    activeHooks: ActiveHook[];
    rendered: string;
    quickContext?: QuickContext | null;
    skipped?: string;
    warnings?: string[];
    skippedHooks?: SkippedHook[];
  } = {
    point: result.point,
    activeHooks,
    rendered,
  };
  if (renderContext === 'quick') envelope.quickContext = quickContext;
  if (skipped) envelope.skipped = RESUMED_RUN;
  if (result.warnings.length > 0) {
    envelope.warnings = result.warnings;
  }
  if (skippedHooks !== undefined) {
    envelope.skippedHooks = skippedHooks;
  }

  coreOutput(envelope, raw);
}

export = {
  resolveLoopHooks,
  renderLoopHooks,
  cmdLoopRenderHooks,
  cmdQuickTasksTaskJson,
  resolveActiveHooksForPoint,
  RENDER_CONTEXT_VALUES,
  partitionHooksByFingerprint,
  // Exported for tests
  truncateUtf8,
  _getNestedConfigValue,
  _resolveActivationValue,
  // Re-exported for identity parity guard (FIX 2: resolveConfigValues in this module
  // calls resolveConfigKey; exporting it here makes the single-owner contract testable).
  resolveConfigKey,
  // #3661: re-exported for the same identity parity guard — isActive calls
  // _resolvePointGate; exporting it here makes the single-owner contract testable
  // (see tests/capability-precedence-parity.test.cjs's identity guard describe block).
  _resolvePointGate,
  CANONICAL_POINTS_FALLBACK,
  CANONICAL_POINTS,
};
