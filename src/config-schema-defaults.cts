/** Shared schema defaults for CLI queries and per-key resolution. */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5096 CJS interop import, as in the sibling config modules
import configLoader = require('./config-loader.cjs');
const { CONFIG_DEFAULTS } = configLoader;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5096 CJS interop import, as in the sibling config modules
import configSchema = require('./config-schema.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { getCapabilityConfigSchema } = configSchema;
import { COMMIT_TIMEOUT_DEFAULT_MS } from './git-commit-timeout.cjs';

/**
 * Schema-level defaults for well-known config keys.
 * When a key is absent from config.json and no --default flag was supplied,
 * cmdConfigGet checks here before emitting "Key not found".
 */
const SCHEMA_DEFAULTS: Record<string, unknown> = {
  'context_window': 200000,
  'executor.stall_detect_interval_minutes': 5,
  'executor.stall_threshold_minutes': 10,
  'planner.stall_detection_enabled': CONFIG_DEFAULTS.planner_stall_detection_enabled,
  'planner.stall_detect_interval_minutes': 5,
  'planner.stall_threshold_minutes': 10,
  'git.create_tag': true,
  'git.commit_timeout_ms': COMMIT_TIMEOUT_DEFAULT_MS,
  // #5706 (epic #3628): per-repository milestone tagging mode. `single` is
  // exactly the pre-existing behavior; `per_repo` is opt-in.
  'git.repo_tagging': 'single',
  // #1689: per-plan agent_hint executor routing — default-on. A no-op for plans
  // without an agent_hint field, so existing dispatch is byte-identical.
  'workflow.agent_hint_routing': true,
  // #6302 (ADR-3711 D1): the opt-in gate for dispatching a plan to a foreign executor; off unless set.
  'workflow.cross_runtime_execution': false,
  // #5080: how execute-phase delivers the executor's procedure files and the
  // sequential root-pin guard. `inline` is the verbatim build-time embed; `path`
  // is opt-in.
  'workflow.dispatch_embed': 'inline',
  // #5822: the post-merge gate runs after every wave unless a project opts into `on_merge`.
  'workflow.post_merge_gate': 'always',
  // #4401: Compact Content mode gate — derived from the defaults manifest via
  // CONFIG_DEFAULTS (added in config-loader.cts) so the manifest stays the
  // single source of truth, matching workflow.smart_zone_tokens /
  // planning.pr_strict / workflow.inline_plan_threshold below.
  'workflow.compact_content': CONFIG_DEFAULTS.compact_content,
  // Derived from the defaults manifest rather than restated, so the manifest
  // stays the single source of truth for the smart-zone budget (#2630).
  'workflow.smart_zone_tokens': CONFIG_DEFAULTS.smart_zone_tokens,
  // #2971: /gsd:pr-branch reads this key directly; an absent key must resolve to the
  // manifest default rather than "Key not found". Derived from the defaults manifest so
  // the manifest stays the single source of truth.
  'planning.pr_strict': CONFIG_DEFAULTS.pr_strict,
  // #3801: execute-plan reads this key on every run; an absent key must resolve
  // to the manifest default (2) rather than "Key not Found" — previously the
  // effective default existed only as the workflow's shell fallback and the
  // docs disagreed (settings-advanced said 3). Manifest stays the one owner.
  'workflow.inline_plan_threshold': CONFIG_DEFAULTS.inline_plan_threshold,
  // #4285 review: an absent threshold resolved to "Key not found" while the
  // hook silently used 35/25 — the query surface disagreeing with the reader.
  // Restated here rather than derived: `CONFIG_DEFAULTS` is re-exported with a
  // FLATTENED shape that drops the manifest's nested blocks, so
  // `CONFIG_DEFAULTS.hooks` is undefined at runtime.
  // Not added to `buildNewProjectConfig` on purpose: it writes a `hooks` object
  // into every NEW project's config.json, which would freeze today's fire-points
  // as an explicit per-project override, the opposite of an absent key tracking
  // the shipped default. That leaves ONE copy of 35/25 outside the hook (these
  // two rows), and `tests/config.test.cjs` pins them against the hook's exported
  // WARNING_THRESHOLD/CRITICAL_THRESHOLD so the copies cannot drift.
  'hooks.context_warning_threshold': 35,
  'hooks.context_critical_threshold': 25,
  // #4974: gates.* confirmation toggles — an absent key must resolve to the
  // documented default (true) rather than "Key not found", matching
  // config-defaults.manifest.json's `gates` block. Literal here (like
  // git.create_tag above) rather than derived from config-loader.cjs's flat
  // CONFIG_DEFAULTS: that flat projection is enumerated 1:1 against
  // gsd-core/references/planning-config.md by
  // tests/config-field-docs.test.cjs, and these 3 keys are internal workflow
  // wiring, not part of that public flat-key surface. Only the 3 keys
  // actually read by workflow conditions are registered — see
  // gsd-core/bin/shared/config-schema.manifest.json.
  'gates.execute_next_plan': true,
  'gates.confirm_transition': true,
  'gates.confirm_milestone_scope': true,
};

/**
 * Resolve a schema-level default for an absent key (#2256). Checks the legacy
 * hardcoded SCHEMA_DEFAULTS first, then the capability-registry configSchema
 * default — the same registry default the runtime's capability-activation
 * resolver (resolveConfigKey Level 4, capability-activation.cts) already honors,
 * so `query config-get` can no longer disagree with the runtime about an absent
 * key's effective value. The optional callback shares one registry snapshot with
 * per-key resolution; CLI callers keep their existing lazy lookup.
 */
function resolveSchemaDefault(
  ctx: ProjectContext,
  kp: string,
  capabilitySchema: () => Record<string, unknown> = () => getCapabilityConfigSchema(ctx),
): { found: boolean; value: unknown } {
  requireProjectContext(ctx, 'resolveSchemaDefault');
  if (Object.prototype.hasOwnProperty.call(SCHEMA_DEFAULTS, kp)) {
    return { found: true, value: SCHEMA_DEFAULTS[kp] };
  }
  const capSchema = capabilitySchema();
  if (capSchema && typeof capSchema === 'object'
      && Object.prototype.hasOwnProperty.call(capSchema, kp)) {
    const entry = capSchema[kp];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const def = (entry as Record<string, unknown>)['default'];
      if (def !== undefined) return { found: true, value: def };
    }
  }
  return { found: false, value: undefined };
}

export = { resolveSchemaDefault };
