/**
 * Config — Planning config CRUD operations
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/config.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { output, error, ERROR_REASON, serializeForOutput, refuseShellUnsafeText, refuseBranchNameText } = io;
type ErrorReasonValue = typeof ERROR_REASON[keyof typeof ERROR_REASON];
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cliExitMod = require('./cli-exit.cjs');
const { ExitError } = cliExitMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoader = require('./config-loader.cjs');
const {
  CONFIG_DEFAULTS, CONFIG_KEY_ALIASES, NESTED_TWINS, TEMPLATE_FLAT_KEYS, FLAT_WRITTEN_TWIN_KEYS, resolvePlannerStallDetectionEnabled,
  _getGlobalTwinValue, _getConfigNested, isUnreadGlobalDefault,
} = configLoader;
import { platformWriteSync, platformEnsureDir, retryRenameSync, openExclusiveTempSync } from './shell-command-projection.cjs';
import { resolveGsdHome } from './runtime-homes.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5681 installer-migrations.cts is an `export =` module, which only `import x = require` can name
import installerMigrations = require('./installer-migrations.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7417: config-file-read exports through `export =`
import configFileRead = require('./config-file-read.cjs');
const { jsonErrorMessage, configShapeError, printablePath, readFailureReason } = configFileRead;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, resolveEnvWorkstream, withConfigFileLock } = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import modelProfiles = require('./model-profiles.cjs');
const { VALID_PROFILES, getAgentToModelMapForProfile, formatAgentToModelMapAsTable } = modelProfiles;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5096 CJS interop import, as in the sibling config modules
import schemaDefaults = require('./config-schema-defaults.cjs');
const { resolveSchemaDefault } = schemaDefaults;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6030 CJS interop import, as in the sibling config modules
import configValueResolver = require('./config-value-resolver.cjs');
const { resolveConfigValue } = configValueResolver;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configSchema = require('./config-schema.cjs');
const { VALID_CONFIG_KEYS, DYNAMIC_KEY_PATTERNS, isValidConfigKey, getCapabilityConfigSchema } = configSchema;
import { isSecretKey, maskIfSecret, maskConfigSecrets, splitGlobalKeys } from './secrets.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- model-resolver exports through `export =` (#5329)
import modelResolver = require('./model-resolver.cjs');
const { hasNativeModelAliases } = modelResolver;
import { resolveActiveRuntime, resolveRuntime } from './runtime-slash.cjs';
import { normalizeConfiguredDefaultReviewers, INSTANCE_NAME_PATTERN, KNOWN_REVIEWER_SLUGS } from './review-reviewer-selection.cjs';
import {
  COMMAND_CONFIG_KEYS, commandSettingsIn, isCommandConfigKey, migrateOnDisk, normalizeLegacyKeys, granularityForDepth,
} from './configuration.cjs';
import { COMMIT_TIMEOUT_MAX_MS, isValidCommitTimeoutMs } from './git-commit-timeout.cjs';
// #3760: the ADR-1411 out-of-band diagnostic. It lives here rather than inside
// `migrateOnDisk` because `configuration.cjs` must stay loadable from an install
// layout holding only itself plus its manifests (#3571) — see the note at the top
// of configuration.cts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import unusableInputModule = require('./unusable-input.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7976: phase-id.cjs is an export= CommonJS module
import phaseId = require('./phase-id.cjs');
const { UNUSABLE_REASON, warnUnusableInput } = unusableInputModule;
const { projectCodeRefusal } = phaseId;

// ─── Types ────────────────────────────────────────────────────────────────────

interface SetConfigValueResult {
  updated: boolean;
  key: string;
  value: unknown;
  previousValue: unknown;
}

interface UnsetConfigValueResult {
  updated: boolean;
  unset: true;
  key: string;
  value: null;
  previousValue: unknown;
}

interface WorkstreamContext {
  configPath?: string;
  [key: string]: unknown;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const CONFIG_KEY_SUGGESTIONS: Record<string, string> = {
  'workflow.nyquist_validation_enabled': 'workflow.nyquist_validation',
  'agents.nyquist_validation_enabled': 'workflow.nyquist_validation',
  'nyquist.validation_enabled': 'workflow.nyquist_validation',
  'hooks.research_questions': 'workflow.research_before_questions',
  'workflow.research_questions': 'workflow.research_before_questions',
  'workflow.codereview': 'workflow.code_review',
  'workflow.review_command': 'workflow.code_review_command',
  'workflow.review': 'workflow.code_review',
  'workflow.code_review_level': 'workflow.code_review_depth',
  'workflow.review_depth': 'workflow.code_review_depth',
  'review.model': 'review.models.<cli-name>',
  'sub_repos': 'planning.sub_repos',
  'plan_checker': 'workflow.plan_check',
};

const SHIP_PR_BODY_SECTION_KEYS = new Set(['heading', 'enabled', 'source', 'fallback', 'template']);
const SHIP_PR_BODY_TEMPLATE_TOKENS = new Set([
  'phase_number',
  'phase_name',
  'phase_dir',
  'base_branch',
  'padded_phase',
]);
const SHIP_PR_BODY_SOURCE_RE = /^(ROADMAP|PLAN|SUMMARY|VERIFICATION|STATE|REQUIREMENTS|CONTEXT)\.md\s+##\s+[^\r\n#][^\r\n]*$/;

/** Allowed values of `git.repo_tagging` (#5706): `single` is the default. */
const VALID_REPO_TAGGING_MODES: readonly string[] = Object.freeze(['single', 'per_repo']);

/** Allowed values of `workflow.post_merge_gate` (#5822): `always` is the default. */
const VALID_POST_MERGE_GATE_MODES: readonly string[] = Object.freeze(['always', 'on_merge']);

// ADR-612 PR-5: configuration accepts every convention the runtime can read.
// Keep this distinct from roadmap-upgrade's supported target set: sequential
// is valid project configuration but is not a migration destination.
const VALID_PHASE_ID_CONVENTIONS: readonly string[] = Object.freeze([
  'sequential',
  'milestone-prefixed',
  'bracket',
]);

/**
 * A decimal number literal as a person types it: optional sign, digits with an optional
 * fraction (`5`, `5.`, `.5`, `5.0`, `007`), optional exponent. No surrounding whitespace and
 * no `0x`/`0b`/`0o` prefix, so `' '`, `' 5'` and `'0x10'` stay strings (#6029, owner ruling
 * 2026-11-08). `Number()` alone accepted all three.
 */
const DECIMAL_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * #6029 (ADR-1411 Decision 3): the single argv value parser at the config CLI
 * boundary, shared by `config-set` and `config-get --default`. Type-directed
 * only: per-key setter policy (project_code verbatim, validators) and the
 * setter's `null` = unset action (#2046) stay in cmdConfigSet. The numeric
 * branch is the DECIMAL_LITERAL rule above (the one deliberate change from the
 * pre-#6029 setter parser).
 */
function parseConfigArgValue(val: string): unknown {
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val === 'null') return null;
  // #1581: Number.isFinite (not !isNaN) so 'Infinity' and an overflowing literal such as
  // '1e400' are NOT coerced to non-finite numbers that JSON.stringify later renders as
  // `null` (disk=null while the CLI echoed 'Infinity'). They stay strings, and in
  // config-set the per-key validators then reject them with a non-zero exit.
  if (DECIMAL_LITERAL.test(val) && Number.isFinite(Number(val))) return Number(val);
  if (val.startsWith('[') || val.startsWith('{')) {
    try { return JSON.parse(val); } catch { /* keep as string */ }
  }
  return val;
}

/**
 * #6029 (ADR-1411 Decisions 3-4): the single emission projection for every
 * `cmdConfigGet` arm. Order: the #4570 planner-watchdog resolver, then secret
 * masking (the encoder never sees plaintext; getCapabilityConfigSchema is a
 * federated, third-party-extensible surface (ADR-1244), so centralizing the
 * masking here means it cannot be missed at a call site), then encoding.
 * `json` is what JSON mode emits; `text` is what `--raw` emits. Raw is frozen:
 * it is `sourceText` (the verbatim argv of `--default`) when the value reached
 * here untransformed, else `String(value)`.
 */
function encodeConfigValue(kp: string, value: unknown, sourceText?: string): { json: unknown; text: string } {
  const resolved = kp === 'planner.stall_detection_enabled'
    ? resolvePlannerStallDetectionEnabled(value)
    : value;
  const masked = maskIfSecret(kp, resolved);
  const transformed = resolved !== value || masked !== resolved;
  const text = sourceText !== undefined && !transformed && !isSecretKey(kp) ? sourceText : String(masked);
  return { json: masked, text };
}

/**
 * The command settings a workflow reads with `config-get <key> --raw` into a shell variable and
 * runs. That read prints the command as stored: a masked flag or URL password would not work.
 */
const RUN_BY_WORKFLOWS: ReadonlySet<string> = new Set(COMMAND_CONFIG_KEYS.filter((key) => key.startsWith('workflow.')));

function emitConfigValue(kp: string, value: unknown, raw: boolean, sourceText?: string): void {
  if (raw && RUN_BY_WORKFLOWS.has(kp) && typeof value === 'string') {
    output(maskIfSecret(kp, value), raw, value);
    return;
  }
  const { json, text } = encodeConfigValue(kp, value, sourceText);
  output(json, raw, text);
}

// ─── Validation helpers ───────────────────────────────────────────────────────

function validateKnownConfigKeyPath(keyPath: string): void {
  // Own keys only: `__proto__` and `constructor` would otherwise read
  // Object.prototype members and suggest them (#5681).
  const suggested = Object.prototype.hasOwnProperty.call(CONFIG_KEY_SUGGESTIONS, keyPath)
    ? CONFIG_KEY_SUGGESTIONS[keyPath]
    : undefined;
  if (suggested) {
    error(`Unknown config key: ${keyPath}. Did you mean ${suggested}?`, ERROR_REASON.CONFIG_INVALID_KEY, { key: keyPath, suggestion: suggested });
  }
}

/**
 * The key gate `config-set` and `config-new-project` share (#5268): a known
 * misspelling gets its suggestion, and anything else outside the schema is
 * refused with the valid-key list. One function, so the two verbs cannot
 * disagree about which keys they accept or about the error text.
 */
function assertKnownConfigKey(ctx: ProjectContext, kp: string): void {
  validateKnownConfigKeyPath(kp);

  if (!isValidConfigKey(kp, ctx)) {
    // #7525: a setting name can be written as `NAME=value`.
    const shown = String(maskIfSecret('', kp));
    error(`Unknown config key: "${shown}". Valid keys: ${[...VALID_CONFIG_KEYS].sort().join(', ')}, agent_skills.<agent-type>, features.<feature_name>, phase_commit_docs.<phase-id>`, ERROR_REASON.CONFIG_INVALID_KEY, { key: shown });
  }
}

/**
 * Is `value` an acceptable `git.protected_branches` list (#3552)?
 *
 * A non-empty array whose every element is a string with non-whitespace
 * content. Exported so a property test can pin this predicate against the
 * resolver's own per-entry filter in `git-base-branch.cts` — `config-set` must
 * only accept lists the resolver will honour in full, with nothing rejected.
 * The two are deliberately different shapes (all-or-nothing here, per-entry
 * there, because a direct file edit bypasses this check), so nothing keeps them
 * agreeing except a test that asks both.
 */
function isValidProtectedBranches(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  const entries = value as unknown[];
  // Index, do NOT use `.every()`. `.every()` SKIPS holes, so a sparse array
  // (`["main", , "develop"]`) passed this check while the resolver's `for...of`
  // — which yields `undefined` for a hole — rejected that element. The two
  // surfaces then disagreed about the same value. JSON cannot express a hole,
  // so neither surface meets one in production, but "unreachable" is not a
  // reason to leave two definitions of the same predicate contradicting each
  // other (round-4 external review).
  for (let i = 0; i < entries.length; i += 1) {
    const branch = entries[i];
    if (typeof branch !== 'string' || branch.trim().length === 0) return false;
  }
  return true;
}

function validateShipPrBodySections(value: unknown): void {
  if (!Array.isArray(value)) {
    error('Invalid ship.pr_body_sections value. Expected a JSON array of section objects.');
  }

  (value as unknown[]).forEach((section: unknown, index: number) => {
    const prefix = `Invalid ship.pr_body_sections[${index}]`;
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      error(`${prefix}. Expected an object.`);
    }

    const sectionObj = section as Record<string, unknown>;
    const unknownKeys = Object.keys(sectionObj).filter((key) => !SHIP_PR_BODY_SECTION_KEYS.has(key));
    if (unknownKeys.length > 0) {
      error(`${prefix}. Unknown field(s): ${unknownKeys.map((key) => String(maskIfSecret('', key))).join(', ')}.`);
    }

    if (typeof sectionObj['heading'] !== 'string' || sectionObj['heading'].trim() === '') {
      error(`${prefix}. heading must be a non-empty string.`);
    }
    if (/[\r\n]/.test(sectionObj['heading'] as string)) {
      error(`${prefix}. heading must be a single line.`);
    }

    if ('enabled' in sectionObj && typeof sectionObj['enabled'] !== 'boolean') {
      error(`${prefix}. enabled must be true or false.`);
    }

    for (const field of ['source', 'fallback', 'template']) {
      if (field in sectionObj && typeof sectionObj[field] !== 'string') {
        error(`${prefix}. ${field} must be a string.`);
      }
    }

    const hasContent = ['source', 'fallback', 'template'].some((field) => {
      const v = sectionObj[field];
      return typeof v === 'string' && v.trim() !== '';
    });
    if (!hasContent) {
      error(`${prefix}. Provide at least one of source, fallback, or template.`);
    }

    if (typeof sectionObj['source'] === 'string' && sectionObj['source'].trim() !== '') {
      const selectors = sectionObj['source'].split('||').map((selector) => selector.trim()).filter(Boolean);
      if (selectors.length === 0 || selectors.some((selector) => !SHIP_PR_BODY_SOURCE_RE.test(selector))) {
        error(`${prefix}. source must use selectors like "PLAN.md ## Risks", separated with "||".`);
      }
    }

    if (typeof sectionObj['template'] === 'string') {
      const tokens = sectionObj['template'].matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g);
      for (const match of tokens) {
        if (!SHIP_PR_BODY_TEMPLATE_TOKENS.has(match[1])) {
          error(`${prefix}. Unsupported template token: {${match[1]}}.`);
        }
      }
    }
  });
}

// ─── Core config operations ───────────────────────────────────────────────────

/**
 * A new project's config, and the one write building it can owe: the user
 * defaults file rewritten with its deprecated `depth` migrated to
 * `granularity` (null when the file needs no rewrite).
 */
interface NewProjectConfigPlan {
  config: Record<string, unknown>;
  /** The store to migrate `depth` in, when the plan migrated it in memory. */
  defaultsRewrite: { path: string } | null;
  /** The API keys the global defaults file holds and the config does not: their setting names. */
  keysLeft: string[];
}

/**
 * Search integrations a new project detects from this machine: the flag is on
 * when the env var is set or the key file exists under `$GSD_HOME/.gsd`.
 * `config-save-defaults` never copies these flags to the global store, where
 * they would override the detection in every new project (#5681).
 */
const DETECTED_SEARCH_INTEGRATIONS: readonly { key: string; envVar: string; keyFile: string }[] = [
  { key: 'brave_search', envVar: 'BRAVE_API_KEY', keyFile: 'brave_api_key' },
  { key: 'firecrawl', envVar: 'FIRECRAWL_API_KEY', keyFile: 'firecrawl_api_key' },
  { key: 'exa_search', envVar: 'EXA_API_KEY', keyFile: 'exa_api_key' },
  { key: 'tavily_search', envVar: 'TAVILY_API_KEY', keyFile: 'tavily_api_key' },
  { key: 'ref_search', envVar: 'REF_API_KEY', keyFile: 'ref_api_key' },
  { key: 'perplexity', envVar: 'PERPLEXITY_API_KEY', keyFile: 'perplexity_api_key' },
  { key: 'jina', envVar: 'JINA_API_KEY', keyFile: 'jina_api_key' },
  { key: 'serply_search', envVar: 'SERPLY_API_KEY', keyFile: 'serply_api_key' },
  { key: 'keenable_search', envVar: 'KEENABLE_API_KEY', keyFile: 'keenable_api_key' },
];

/**
 * `store` with a legacy `depth` migrated to `granularity`, or null when there is
 * nothing to migrate (no `depth`, or a `granularity` beside it).
 */
function migrateDepthToGranularity(store: Record<string, unknown>): Record<string, unknown> | null {
  if (!Object.prototype.hasOwnProperty.call(store, 'depth') || Object.prototype.hasOwnProperty.call(store, 'granularity')) return null;
  const migrated: Record<string, unknown> = { ...store, granularity: granularityForDepth(store['depth']) };
  delete migrated['depth'];
  return migrated;
}

/**
 * The flat top-level settings a new project's template starts from
 * (config-loader's TEMPLATE_FLAT_KEYS, each at its default). Those with a
 * nested twin are TEMPLATE_FLAT_TWINS.
 */
const TEMPLATE_FLAT_SETTINGS: Readonly<Record<string, unknown>> = Object.freeze(Object.fromEntries(
  TEMPLATE_FLAT_KEYS.map((key) => [key, (CONFIG_DEFAULTS as Record<string, unknown>)[key]]),
));

/**
 * The twins whose flat key the template writes (config-loader's
 * FLAT_WRITTEN_TWIN_KEYS, derived from TEMPLATE_FLAT_KEYS). The loader reads
 * a flat key before its nested twin, so new-project creation reads each layer's
 * nested spelling into the flat key itself (#5681).
 */
const TEMPLATE_FLAT_TWINS = NESTED_TWINS.filter(({ key }) => FLAT_WRITTEN_TWIN_KEYS.includes(key));

/**
 * The executor isolation `runtime` negotiates, as the installer computes it.
 * The converter module that owns it is loaded only when a stored value needs it.
 */
function runtimeIsolation(runtime: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy (#5681): no other config command needs this module
  const conversion = require('./runtime-artifact-conversion.cjs') as typeof import('./runtime-artifact-conversion.cjs');
  return conversion._negotiatedDispatchIsolation(runtime);
}

/**
 * Plan a fully-materialized config object for a new project. Writes nothing:
 * the user defaults rewrite comes back as data, for the caller to persist once
 * it has decided to write at all (#5268: a `--dry-run` never does, and a
 * refused build never gets that far).
 *
 * Merges (increasing priority):
 *   1. Hardcoded defaults — every key that loadConfig() resolves, plus mode/granularity
 *   2. User-level defaults from $GSD_HOME/.gsd/defaults.json (if present;
 *      GSD_HOME defaults to the home directory, as in the config loader)
 *   3. userChoices — the settings the user explicitly selected during /gsd:new-project
 *
 * Uses the canonical `git` namespace for branching keys (consistent with VALID_CONFIG_KEYS
 * and the settings workflow). loadConfig() handles both flat and nested formats, so this
 * is backward-compatible with existing projects that have flat keys.
 *
 * The project of `ctx` is where a config that already sets `runtime` is read from. `explicit` holds the choices as
 * the user gave them, a null included.
 */
function planNewProjectConfig(
  userChoices: Record<string, unknown>,
  ctx: ProjectContext,
  explicit: Record<string, unknown> = userChoices,
): NewProjectConfigPlan {
  const projectRoot = ctx.projectRoot;
  const choices = userChoices || {};
  let defaultsRewrite: NewProjectConfigPlan['defaultsRewrite'] = null;
  // #4976: the GSD-owned store resolves exactly as the config loader resolves
  // it (`GSD_HOME || homedir()`), so the defaults.json seeding this project is
  // the one the loader and its #3532 shadow warning read in the same run.
  const gsdHome = process.env['GSD_HOME'] || os.homedir();

  // Detect API key availability
  const detectedSearch: Record<string, boolean> = {};
  for (const { key, envVar, keyFile } of DETECTED_SEARCH_INTEGRATIONS) {
    detectedSearch[key] = !!(process.env[envVar] || fs.existsSync(path.join(gsdHome, '.gsd', keyFile)));
  }

  // Load user-level defaults from $GSD_HOME/.gsd/defaults.json if available
  const globalDefaultsPath = configLoader.globalDefaultsPath(gsdHome);
  let userDefaults: Record<string, unknown> = {};
  try {
    // Read through the loader's own reader (#5759, #5681): a bounded regular
    // file holding a JSON object. A store it cannot use (a FIFO, a file over
    // CONFIG_MAX_BYTES, invalid JSON, a JSON value that is not an object)
    // seeds nothing and gets the loader's warning, as it does outside a project.
    const read = configLoader._readConfigFile(globalDefaultsPath);
    if (read.kind === 'fault') configLoader._warnUnusableConfig(read.fault);
    if (read.kind === 'ok') {
      userDefaults = read.data;
      // Migrate deprecated "depth" key to "granularity". The migrated value is
      // used for this build whether or not the rewrite is ever persisted.
      const migrated = migrateDepthToGranularity(userDefaults);
      if (migrated !== null) {
        userDefaults = migrated;
        defaultsRewrite = { path: globalDefaultsPath };
      }
    }
  } catch {
    // Best effort: a throw here keeps what was read before it.
  }

  const hardcoded: Record<string, unknown> = {
    ...TEMPLATE_FLAT_SETTINGS,
    ...detectedSearch,
    // WebRouter runs without an API key, so there is no key to detect: it is
    // off for every new project until the user sets webrouter_search: true.
    webrouter_search: false,
    git: {
      branching_strategy: CONFIG_DEFAULTS.branching_strategy,
      create_tag: true,
      repo_tagging: 'single',
      phase_branch_template: CONFIG_DEFAULTS.phase_branch_template,
      milestone_branch_template: CONFIG_DEFAULTS.milestone_branch_template,
      quick_branch_template: CONFIG_DEFAULTS.quick_branch_template,
    },
    workflow: {
      research: true,
      plan_check: true,
      verifier: true,
      nyquist_validation: true,
      auto_advance: false,
      node_repair: true,
      node_repair_budget: 2,
      ui_phase: true,
      ui_safety_gate: true,
      ai_integration_phase: true,
      api_coverage_gate: true,
      human_verify_mode: 'end-of-phase',
      context_guard_mode: 'warn',
      text_mode: false,
      compact_content: false,
      agent_hint_routing: true, // #6211: parity with the defaults manifest is tested
      research_before_questions: false,
      discuss_mode: 'discuss',
      skip_discuss: false,
      code_review: true,
      code_review_depth: 'standard',
      code_review_command: null,
      pattern_mapper: true,
      plan_bounce: false,
      plan_bounce_script: null,
      plan_bounce_passes: 2,
      auto_prune_state: false,
      post_planning_gaps: CONFIG_DEFAULTS.post_planning_gaps,
      security_enforcement: CONFIG_DEFAULTS.security_enforcement,
      security_asvs_level: CONFIG_DEFAULTS.security_asvs_level,
      security_block_on: CONFIG_DEFAULTS.security_block_on,
    },
    ship: {
      pr_body_sections: [],
    },
    hooks: {
      context_warnings: true,
    },
    project_code: null,
    phase_naming: 'sequential',
    agent_skills: {},
    claude_md_path: './.claude/CLAUDE.md',
    plan_review: {
      source_grounding: true,
      source_grounding_authority: 'grep',
    },
  };

  // #7525: no API key is copied into a project, whose config.json is committed. The lookups fall
  // back to the global file for them. A key the choices name is the user's to write.
  const { rest: copyable, names: keyNames } = splitGlobalKeys(userDefaults);
  const ud = copyable as Record<string, Record<string, unknown>>;
  const ch = choices as Record<string, Record<string, unknown>>;
  const hd = hardcoded as Record<string, Record<string, unknown>>;

  // #2840: `runtime` is host-specific (written by the installer for whichever
  // runtime's install ran last). On a machine with 2+ runtimes, it poisons every
  // new project config — e.g. a Codex install's `runtime:"codex"` leaks into
  // Claude Code projects, resolving agents to wrong model IDs. Shared
  // `resolve_model_ids:"omit"` is excluded only when the ACTIVE runtime has
  // native model aliases (#5329): copying it into a Claude project
  // makes the resolver treat it as explicit project intent, bypassing the #2297
  // shared-defaults guard. Every non-native runtime still needs the shared omit
  // to avoid receiving a Claude alias it cannot resolve. Preserve boolean defaults
  // and every explicit choice.
  // Projects detect the runtime from the install path / .gsd-runtime marker.
  const safeDefaults = { ...copyable };
  delete safeDefaults['runtime'];
  const activeRuntime = resolveActiveRuntime(choices);
  if (safeDefaults['resolve_model_ids'] === 'omit' && hasNativeModelAliases(activeRuntime)) {
    delete safeDefaults['resolve_model_ids'];
  }

  // #5681: the store is shared by every runtime on the machine, and a
  // `use_worktrees` saved from one that can isolate executors must not reach a
  // project created on one that cannot: there the dispatch isolation gate stops
  // on `true`. Left out, the key resolves as one that was never set, and an explicit
  // choice below still sets it. The runtime is the one the gate will read: a
  // workstream's config takes the root config's `runtime` unless it is given one.
  const defaultsWorkflow: Record<string, unknown> = { ...(ud['workflow'] || {}) };
  const storedWorktrees = defaultsWorkflow['use_worktrees'];
  if (storedWorktrees !== undefined && storedWorktrees !== false) {
    const dispatchRuntime = choices['runtime'] === undefined ? resolveRuntime(projectRoot) : activeRuntime;
    if (runtimeIsolation(dispatchRuntime) === 'none') delete defaultsWorkflow['use_worktrees'];
  }

  // Three-level deep merge: hardcoded <- userDefaults <- choices
  const config: Record<string, unknown> = {
    ...hardcoded,
    ...safeDefaults,
    ...choices,
    git: {
      ...hd['git'],
      ...(ud['git'] || {}),
      ...(ch['git'] || {}),
    },
    workflow: {
      ...hd['workflow'],
      ...defaultsWorkflow,
      ...(ch['workflow'] || {}),
    },
    ship: {
      ...hd['ship'],
      ...(ud['ship'] || {}),
      ...(ch['ship'] || {}),
    },
    hooks: {
      ...hd['hooks'],
      ...(ud['hooks'] || {}),
      ...(ch['hooks'] || {}),
    },
    agent_skills: {
      ...hd['agent_skills'],
      ...(ud['agent_skills'] || {}),
      ...(ch['agent_skills'] || {}),
    },
    plan_review: {
      ...hd['plan_review'],
      ...(ud['plan_review'] || {}),
      ...(ch['plan_review'] || {}),
    },
  };

  // The template writes `commit_docs` and `search_gitignored` flat, and the
  // loader reads a flat key before its nested twin, so a layer that sets only
  // the nested spelling (`planning.commit_docs`, the spelling
  // config-save-defaults keeps) would lose to the template's default. Each such
  // key is read as the loader's global-defaults branch reads the store
  // (_getGlobalTwinValue) from the highest layer that holds it: the choices,
  // then the user defaults. A flat null leaves the template's default, as the
  // loader resolves a null to its default. The flat key stays, as the template
  // always writes it: a workstream config needs it to override the root's. A
  // nested twin in the new project is given the same value, so the two
  // spellings agree (#5681).
  for (const twin of TEMPLATE_FLAT_TWINS) {
    const { key, section, field } = twin;
    let resolved: unknown = hardcoded[key];
    for (const layer of [choices, safeDefaults] as Record<string, unknown>[]) {
      const value = _getGlobalTwinValue(layer, twin);
      if (value === undefined) continue;
      if (value !== null) resolved = value;
      break;
    }
    config[key] = resolved;
    const projectSection = config[section];
    if (isPlainObject(projectSection) && Object.prototype.hasOwnProperty.call(projectSection, field)) {
      config[section] = { ...projectSection, [field]: resolved };
    }
  }

  validateShipPrBodySections((config['ship'] as Record<string, unknown>)['pr_body_sections']);
  // Chosen under either spelling, or decided by a chosen value that stands in place of its section.
  const chosen = (name: string): boolean => name.split('.').some((_, i, path) => {
    const value = readDeep(choices, path.slice(0, i + 1).join('.'));
    return value !== undefined && (i === path.length - 1 || !isPlainObject(value));
  });
  const keysLeft = keyNames.filter((name) => !spellingsOf(name).some(chosen));
  // A built-in default or a detected search flag written over a setting that stays in the global
  // file would hide it from the lookups.
  // The other spelling goes only when it holds a built-in value: a good one that was copied stays.
  for (const name of keysLeft) {
    for (const spelling of spellingsOf(name)) {
      if (readDeep(copyable, spelling) === undefined) deleteDeep(config, spelling);
    }
  }
  leaveOutHiddenCommands(config, ctx, explicit);
  writeChosenCommandNulls(config, explicit);
  return { config, defaultsRewrite, keysLeft };
}

/**
 * #7948: a chosen null turns a command setting off. The checked choices leave a null out, so a default or the root
 * config of a workstream would set the command again. Each one is written back as null.
 */
function writeChosenCommandNulls(config: Record<string, unknown>, explicit: Record<string, unknown>): void {
  for (const [name, value] of heldCommandSettings(explicit)) {
    if (value !== null) continue;
    const sections = name.split('.');
    const field = sections.pop()!;
    let current = config;
    for (const section of sections) {
      const next = current[section];
      // A section is copied, so no source layer is changed.
      const copy = isPlainObject(next) ? { ...next } : {};
      current[section] = copy;
      current = copy;
    }
    current[field] = null;
  }
}

/** The command settings that `config` holds, by name; a literal dotted key names no setting here. */
function heldCommandSettings(config: Record<string, unknown>): Array<[string, unknown]> {
  // With no depth limit, the search gives no `null`.
  const found = commandSettingsIn(config, { maxDepth: Infinity, dottedKeys: false }) ?? [];
  // A value at a section of a command setting is not a command setting.
  return found.filter(([name]) => isCommandConfigKey(name));
}

/**
 * #7948: a value in the config of a workstream, also a null, hides the value of the root config. The file of a new
 * workstream holds no command setting as null, so a value that the root config gets later stays visible. It also
 * leaves out a command of the user defaults that the root config holds, also as null: that setting is off in the
 * root. A setting that the user chose is written as chosen.
 */
function leaveOutHiddenCommands(config: Record<string, unknown>, ctx: ProjectContext, explicit: Record<string, unknown>): void {
  if (!planningWorkspace.resolveEnvWorkstream()) return;
  // A root config that is absent or cannot be used sets nothing.
  const root = configLoader._readConfigFile(planningWorkspace.rootConfigPath(ctx));
  for (const [name, value] of heldCommandSettings(config)) {
    if (readDeep(explicit, name) !== undefined) continue;
    const inherited = root.kind === 'ok' ? readDeep(root.data, name) : undefined;
    if (value === null || inherited !== undefined) deleteDeep(config, name);
  }
}

/** The text of a project or workstream config.json that holds `config`. An MCP call refuses a text too large. */
function configText(config: unknown): string {
  const { text, refusal } = configFileRead.configJsonText(config, '\n');
  if (refusal !== null) error(refusal);
  return text;
}

/** How long the best-effort depth rewrite waits for the installer lock: not at all. */
const DEPTH_REWRITE_LOCK_WAIT_MS = 0;

/**
 * Persist the `depth` -> `granularity` migration the plan applied in memory.
 * The store is the one config-save-defaults writes, so this is written the same
 * way: under the installer's lock on `.gsd/`, re-read and migrated as it is now
 * (a save that landed after the plan read the store is kept, #5681), through an
 * exclusive temp file renamed over it. Best effort, as before: the migration is
 * redone on every read, so a lock that is not free at once or a store that is
 * refused leaves the store as it is.
 */
function persistDefaultsRewrite(plan: NewProjectConfigPlan): void {
  if (plan.defaultsRewrite === null) return;
  const defaultsPath = plan.defaultsRewrite.path;
  // Taking the lock creates `.gsd/`; a store whose directory is gone has
  // nothing to migrate.
  if (!fs.existsSync(path.dirname(defaultsPath))) return;
  let release: () => void;
  try {
    // No wait: a held lock, or one a crash left naming no owner (never
    // reclaimed), skips the rewrite instead of holding up project creation.
    release = installerMigrations.acquireInstallMigrationLock(path.dirname(defaultsPath), { timeoutMs: DEPTH_REWRITE_LOCK_WAIT_MS });
  } catch {
    return;
  }
  try {
    updateDefaultsStore(defaultsPath, migrateDepthToGranularity, { createMissing: false });
  } catch {
    // best effort: the store is left as it was
  } finally {
    try { release(); } catch { /* best effort */ }
  }
}

/** The flat and the nested spelling of a setting that has both; otherwise the name alone. */
function spellingsOf(name: string): string[] {
  const alias = configLoader.configKeyAliasFor(name);
  // `parallelization` is a value of its own as well as a section, not a second spelling of `enabled`.
  return alias && alias.key !== alias.section ? [alias.key, `${alias.section}.${alias.field}`] : [name];
}

/** Drop the value at a dot path, copying each section on the way so no source layer is changed. */
function deleteDeep(obj: Record<string, unknown>, dotted: string): void {
  const path = dotted.split('.');
  const last = path.pop()!;
  let current = obj;
  for (const key of path) {
    const next = Object.prototype.hasOwnProperty.call(current, key) ? current[key] : undefined;
    if (!isPlainObject(next)) return;
    const copy = { ...next };
    current[key] = copy;
    current = copy;
  }
  delete current[last];
}

/** The own value at a dot path of any depth, or undefined. */
function readDeep(obj: unknown, dotted: string): unknown {
  let current = obj;
  for (const key of dotted.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = Object.prototype.hasOwnProperty.call(current, key) ? (current as Record<string, unknown>)[key] : undefined;
  }
  return current;
}

/** The one line that says which keys a new project did not take, by setting name only. */
function keysLeftNote(keysLeft: readonly string[]): { left_in_global_defaults?: string } {
  if (keysLeft.length === 0) return {};
  return { left_in_global_defaults: `These settings may hold an API key, so they stay in .gsd/defaults.json and were not copied into the project (config-set puts one there): ${keysLeft.join(', ')}` };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Does any schema key live under `keyPath`? True for a section (`workflow`),
 * for the top level of a dynamic key family (`agent_skills`, whose keys are
 * `agent_skills.<agent-type>`), and for the settings that are also parents
 * (`review.max_prompt_tokens_per_reviewer` and its per-reviewer keys;
 * `agent_tools`, a setting whose entries are the `agent_tools.<selector>`
 * family).
 */
function hasChildConfigKeys(ctx: ProjectContext, keyPath: string): boolean {
  const childPrefix = `${keyPath}.`;
  for (const known of VALID_CONFIG_KEYS) {
    if (known.startsWith(childPrefix)) return true;
  }
  if (DYNAMIC_KEY_PATTERNS.some((family) => family['topLevel'] === keyPath)) return true;
  return Object.keys(getCapabilityConfigSchema(ctx)).some((known) => known.startsWith(childPrefix));
}

/**
 * Is `keyPath` a section a choice may nest settings under? The same test as
 * `hasChildConfigKeys`. A dynamic family's deeper levels
 * (`model_profile_overrides.<runtime>`) are not recognised; an empty object
 * there is refused as an unknown key, and it would set nothing anyway.
 */
function isConfigSection(ctx: ProjectContext, keyPath: string): boolean {
  return hasChildConfigKeys(ctx, keyPath);
}

/** Which command is checking its settings, and how it reads a null. */
interface ConfigChoicesOptions {
  /** The command named in a refusal. */
  verb: 'config-new-project' | 'config-save-defaults';
  /** Keep a null as the request to clear its key, instead of leaving it out. */
  keepNull: boolean;
}

/**
 * Hold a command's settings to the rules `config-set` applies: the choices of
 * `config-new-project` (#5268) and the settings of `config-save-defaults` (#5681).
 *
 * Choices arrive nested (`{"workflow":{"research":true}}`) while the schema
 * and `config-set` address dotted leaf paths (`workflow.research`), so the
 * walk descends through section objects and checks each leaf under its dotted
 * path: the key through `assertKnownConfigKey`, the value through
 * `validateConfigValue`. An object whose own path is a settable key with
 * nothing under it (`model_overrides.<agent>`) is a leaf, as it is for
 * `config-set`.
 *
 * Returns the checked choices as a new object and leaves `choices` as given:
 * each value is the one `config-set` would persist (a normalizing rule's
 * result where one applies). An empty object is a section with nothing set:
 * refused as an unknown key unless its name is a real section, and left out
 * of the result either way. A null choice is left out too, unless
 * `options.keepNull` keeps it as the request to clear the key.
 */
function validateConfigChoices(
  ctx: ProjectContext,
  choices: Record<string, unknown>,
  options: ConfigChoicesOptions,
  prefix = '',
): Record<string, unknown> {
  const { verb, keepNull } = options;
  const checked: Record<string, unknown> = {};
  for (const key of Object.keys(choices)) {
    const kp = prefix ? `${prefix}.${key}` : key;

    // An empty key names no setting. Refused here because an empty section
    // name would otherwise be walked as if its contents sat one level up.
    if (key === '') assertKnownConfigKey(ctx, kp);

    // A key is one path segment. A dot inside it spells a deeper path, which
    // would pass the key gate while the merge wrote it as one literal key no
    // reader resolves. The exception is a dot inside an id: one dynamic key
    // family admits both the path cut at the dot and the whole path, so the
    // dot is part of what that family calls a single key (`phase_commit_docs`
    // is a map keyed by phase id, and "2.1" is a phase id).
    const dot = key.indexOf('.');
    if (dot !== -1) {
      const head = prefix ? `${prefix}.${key.slice(0, dot)}` : key.slice(0, dot);
      const dotIsInsideAnId = prefix !== '' && DYNAMIC_KEY_PATTERNS.some((family) => family.test(head) && family.test(kp));
      if (!dotIsInsideAnId) {
        error(
          `Invalid choice key "${String(maskIfSecret('', key))}" for ${verb}. Nest it instead of using a dotted key, e.g. {"workflow":{"research":true}}.`,
          ERROR_REASON.CONFIG_INVALID_KEY,
          { key: String(maskIfSecret('', kp)), verb },
        );
      }
    }
    const value = choices[key];

    if (isPlainObject(value) && (!isValidConfigKey(kp, ctx) || hasChildConfigKeys(ctx, kp))) {
      // A non-empty section has its name checked through its leaves. An empty
      // one has no leaves, so its name is checked here: config-set refuses
      // `bogus '{}'` as an unknown key, and so does this.
      if (Object.keys(value).length === 0 && !isValidConfigKey(kp, ctx) && !isConfigSection(ctx, kp)) {
        assertKnownConfigKey(ctx, kp);
      }
      const section = validateConfigChoices(ctx, value, options, kp);
      // Empty as given, or emptied by null choices: it sets nothing.
      if (Object.keys(section).length > 0) checked[key] = section;
      continue;
    }

    // A section given a value that is not an object. config-set would call
    // the name unknown, which misdescribes a real section; say what is wrong.
    if (!isValidConfigKey(kp, ctx) && isConfigSection(ctx, kp)) {
      error(
        `Invalid choice "${kp}" for ${verb}: it is a section, so its value must be an object of settings, e.g. {"workflow":{"research":true}}.`,
        ERROR_REASON.CONFIG_INVALID_KEY,
        { key: kp, verb, expected: ['object'] },
      );
    }

    assertKnownConfigKey(ctx, kp);
    // `config-set <key> null` clears the key: it skips the typed rules and
    // leaves the key to its default. A null choice is the same request, so it
    // skips them too and is left unchosen, where it used to be written as a
    // literal null that config-set can never store.
    const checkedValue = value === null
      ? null
      : validateConfigValue(ctx, kp, value, typeof value === 'string' ? value : JSON.stringify(value));
    // config-set's setter refuses these segments after the key and value
    // rules have run (`_setNestedValue`); same refusal, same place in the order.
    // It also runs before the assignment below, so no such key reaches `checked`.
    if (kp.split('.').some((segment) => segment === '__proto__' || segment === 'prototype' || segment === 'constructor')) {
      error('Invalid config key (prototype pollution guard): ' + kp, ERROR_REASON.CONFIG_PARSE_FAILED);
    }
    if (value === null && !keepNull) continue;
    checked[key] = checkedValue;
  }
  return checked;
}

interface ConfigNewProjectOptions {
  dryRun?: boolean;
}

/**
 * Command: create a fully-materialized .planning/config.json for a new project.
 *
 * Accepts user-chosen settings as a JSON string (the keys the user explicitly
 * configured during /gsd:new-project). All remaining keys are filled from
 * hardcoded defaults and optional $GSD_HOME/.gsd/defaults.json.
 *
 * Choices are validated with `config-set`'s key and value rules before
 * anything is written (#5268). With `dryRun`, prints the config that would be
 * created and writes nothing.
 *
 * Idempotent: if config.json already exists, returns { created: false } once
 * the choices have been checked; a refused choice is refused either way.
 */
function cmdConfigNewProject(ctx: ProjectContext, choicesJson: string | undefined, raw: boolean, options: ConfigNewProjectOptions = {}): void {
  requireProjectContext(ctx, 'cmdConfigNewProject');
  const dryRun = options.dryRun === true;
  const planningBase = planningDir(ctx);
  const configPath = path.join(planningBase, 'config.json');

  // Parse user choices
  let userChoices: Record<string, unknown> = {};
  if (choicesJson && choicesJson.trim() !== '') {
    let parsedChoices: unknown;
    try {
      parsedChoices = JSON.parse(choicesJson);
    } catch (err) {
      error('Invalid JSON for config-new-project: ' + jsonErrorMessage(err, 'argument'));
    }
    // #5268: an array or a string parses as JSON and was then spread into the
    // config as index keys.
    if (!isPlainObject(parsedChoices)) {
      error('Invalid choices for config-new-project: expected a JSON object of config keys.', ERROR_REASON.USAGE);
    }
    userChoices = parsedChoices as Record<string, unknown>;
  }

  // #5268: refuse what config-set refuses, before the first write — and
  // before the existing-config check, so a refused choice is reported
  // whether or not the project already has a config.
  const checkedChoices = validateConfigChoices(ctx, userChoices, { verb: 'config-new-project', keepNull: false });

  // Idempotent: don't overwrite existing config
  if (configExists(configPath)) {
    output({ created: false, reason: 'already_exists' }, raw, 'exists');
    return;
  }

  const plan = planNewProjectConfig(checkedChoices, ctx, userChoices);
  const config = plan.config;

  if (dryRun) {
    // The preview is CLI output, so secret keys are masked exactly as
    // config-set and config-get mask them. See lib/secrets.cjs.
    output({ dry_run: true, would_create: true, path: '.planning/config.json', config: maskConfigSecrets(config), ...keysLeftNote(plan.keysLeft) }, raw, 'would create (dry run)');
    return;
  }

  // Ensure .planning directory exists
  try {
    platformEnsureDir(planningBase);
  } catch (err) {
    error('Failed to create .planning directory: ' + (err as Error).message);
  }

  // #7517: checked again under the file's lock, so a config another command made meanwhile is not replaced.
  const written = withConfigFileLock(configPath, () => {
    if (configExists(configPath)) return false;
    const text = configText(config);
    try {
      platformWriteSync(configPath, text);
    } catch (err) {
      error('Failed to write config.json: ' + (err as Error).message);
    }
    return true;
  });
  if (!written) {
    output({ created: false, reason: 'already_exists' }, raw, 'exists');
    return;
  }
  // The user defaults rewrite follows the config it was planned for: a
  // creation that fails before here leaves the defaults file as it was.
  persistDefaultsRewrite(plan);
  output({ created: true, path: '.planning/config.json', ...keysLeftNote(plan.keysLeft) }, raw, 'created');
}

/**
 * Settings with two spellings, as [legacy, canonical]: each flat key the loader
 * reads ahead of its nested twin (config-loader's NESTED_TWINS). A save of
 * either spelling removes the other.
 */
const SPELLING_TWINS: readonly (readonly [string, string])[] =
  NESTED_TWINS.map(({ key, section, field }) => [key, `${section}.${field}`] as const);

/**
 * Retired keys, as [retired, replacement]: `depth`, which the loader and
 * new-project creation read only when `granularity` is absent. A save of the
 * replacement removes the retired key; the `config-set` rules refuse a save of
 * the retired key itself.
 */
const RETIRED_SPELLINGS: readonly (readonly [string, string])[] = [['depth', 'granularity']];

/** The value at a one- or two-segment config path, or undefined: the loader's nested lookup. */
function readPath(obj: Record<string, unknown>, dotted: string): unknown {
  const [head, field] = dotted.split('.');
  return field === undefined ? obj[head] : _getConfigNested(obj, head, field);
}

/** `obj` without the value at a one- or two-segment config path; a section left empty is dropped. */
function withoutPath(obj: Record<string, unknown>, dotted: string): Record<string, unknown> {
  const [head, field] = dotted.split('.');
  const result: Record<string, unknown> = { ...obj };
  if (field === undefined) {
    delete result[head];
  } else if (isPlainObject(result[head])) {
    const section: Record<string, unknown> = { ...result[head] };
    delete section[field];
    if (Object.keys(section).length === 0) delete result[head];
    else result[head] = section;
  }
  return result;
}

/**
 * Remove from `store` the other spelling of every setting `patch` sets or
 * clears; one it gives only an empty object leaves both spellings as stored. A stale
 * legacy value keeps winning over a saved canonical one, and a stale canonical
 * value is copied into every new project beside a saved legacy one. `patch` has
 * passed the `config-set` key rules, which accept the canonical spellings and a
 * few legacy ones (`commit_docs`).
 */
function dropShadowedSpellings(store: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  let result: Record<string, unknown> = { ...store };
  for (const [legacy, canonical] of SPELLING_TWINS) {
    if (setsValue(readPath(patch, canonical))) result = withoutPath(result, legacy);
    if (setsValue(readPath(patch, legacy))) result = withoutPath(result, canonical);
  }
  for (const [retired, replacement] of RETIRED_SPELLINGS) {
    if (setsValue(readPath(patch, replacement))) result = withoutPath(result, retired);
  }
  return result;
}

/** An object whose leaves are all empty objects (`{}` included): a patch that sets nothing. */
function isHollowPatch(value: unknown): boolean {
  return isPlainObject(value) && Object.values(value).every(isHollowPatch);
}

/** Whether a patch value sets or clears its key: present (a null clears) and not hollow. */
function setsValue(value: unknown): boolean {
  return value !== undefined && !isHollowPatch(value);
}

/**
 * Settings that are a scalar or a section: the CONFIG_KEY_ALIASES entries whose
 * field lives under the flat key itself. `parallelization` is a boolean, or an
 * object whose `enabled` field holds it.
 */
const SCALAR_OR_SECTION = CONFIG_KEY_ALIASES
  .filter(({ key, section }) => section === key)
  .map(({ key, field }) => ({ key, field }));

/**
 * `store` and `patch` with each scalar-or-section setting in one shape where
 * they differ, so the merge keeps what a boolean meant: a stored boolean under a
 * patch that sets a section field is read as `{ <field>: boolean }`, and a saved
 * boolean over a stored section is saved as its `<field>`. A stored
 * `parallelization: false` then stays `enabled: false` beside a saved
 * `max_concurrent_agents`, `{"enabled":null}` clears it, and a saved `true`
 * keeps a stored section's other fields (#5681). Only a boolean is carried: the
 * loader reads a top-level non-boolean as the default, and carried into
 * `enabled` it would be read as itself (a stored `0` would turn the setting off).
 */
function alignScalarSections(
  store: Record<string, unknown>,
  patch: Record<string, unknown>,
): { store: Record<string, unknown>; patch: Record<string, unknown> } {
  let alignedStore = store;
  let alignedPatch = patch;
  for (const { key, field } of SCALAR_OR_SECTION) {
    const stored = store[key];
    const given = patch[key];
    if (typeof stored === 'boolean' && isPlainObject(given) && setsValue(given)) {
      alignedStore = { ...alignedStore, [key]: { [field]: stored } };
    } else if (isPlainObject(stored) && typeof given === 'boolean') {
      alignedPatch = { ...alignedPatch, [key]: { [field]: given } };
    }
  }
  return { store: alignedStore, patch: alignedPatch };
}

/**
 * Deep-merge `patch` into the global defaults `base`: objects merge key by key,
 * a null removes the key (as `config-set <key> null` clears one), and anything
 * else replaces. A patch that sets nothing under a key leaves what is stored
 * there as it was: an empty object, at any depth, sets nothing (it merges into
 * a copy of what is stored, or into nothing), and neither does a null for a key
 * the stored value does not hold. A stored section the patch empties is dropped.
 */
function mergeIntoGlobalDefaults(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else if (isPlainObject(value)) {
      // A section patch. Over a stored non-object it is merged into nothing,
      // and replaces the stored value only if it sets something. A stored
      // scalar-or-section setting reaches here already in section form
      // (alignScalarSections), so its scalar is kept as the section's field.
      const stored = merged[key];
      const section = mergeIntoGlobalDefaults(isPlainObject(stored) ? stored : {}, value);
      if (Object.keys(section).length > 0) merged[key] = section;
      else if (isPlainObject(stored) && Object.keys(stored).length > 0) delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Save settings as global defaults (#5681): merge them into
 * `$GSD_HOME/.gsd/defaults.json` instead of replacing the file, so keys the
 * settings flow does not manage (`model_overrides`, `effort`, `runtime`,
 * `resolve_model_ids`, unlisted `workflow` keys …) survive. The settings are held
 * to the `config-set` rules first, as `config-new-project` holds its choices,
 * since this store seeds every new project; a null clears its key. A saved
 * setting removes its other spelling (SPELLING_TWINS). A missing file is
 * created; an unreadable or non-object one is refused rather than overwritten.
 * A symlinked store is written through, so the link survives; a dangling link
 * is refused. The read-modify-write holds the installer's lock on `.gsd/`.
 */
function cmdConfigSaveDefaults(ctx: ProjectContext, settingsJson: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdConfigSaveDefaults');
  let settings: unknown;
  try {
    settings = JSON.parse(settingsJson ?? '');
  } catch (err) {
    // #7417: the parse message quotes the argument, which can hold an API key.
    error('Invalid JSON for config-save-defaults: ' + jsonErrorMessage(err, 'argument'), ERROR_REASON.USAGE);
  }
  if (!isPlainObject(settings)) {
    error('Invalid settings for config-save-defaults: expected a JSON object of config keys.', ERROR_REASON.USAGE);
  }
  const unchecked: Record<string, unknown> = { ...(settings as Record<string, unknown>) };
  // The detected search flags are never saved; the result lists the ones given
  // so a caller can tell they were dropped (#5681).
  const skipped = DETECTED_SEARCH_INTEGRATIONS
    .map(({ key }) => key)
    .filter((key) => Object.prototype.hasOwnProperty.call(unchecked, key));
  for (const key of skipped) delete unchecked[key];
  const patch = validateConfigChoices(ctx, unchecked, { verb: 'config-save-defaults', keepNull: true });
  // Both spellings of one setting would both be stored, and the loader and
  // new-project creation each read a different one first.
  const twin = SPELLING_TWINS.find(([legacy, canonical]) => setsValue(readPath(patch, legacy)) && setsValue(readPath(patch, canonical)));
  if (twin) {
    error(`Invalid settings for config-save-defaults: "${twin[0]}" and "${twin[1]}" are one setting; give only one of them.`, ERROR_REASON.USAGE);
  }
  // Under the nested spelling the loader and new-project creation skip a twin
  // the template writes flat when its value lacks the template's type, so a
  // non-boolean would be stored and read by neither; the flat spelling is held
  // to the same type.
  for (const { key, section, field } of TEMPLATE_FLAT_TWINS) {
    const want = typeof TEMPLATE_FLAT_SETTINGS[key];
    for (const spelling of [key, `${section}.${field}`]) {
      const value = readPath(patch, spelling);
      if (setsValue(value) && value !== null && typeof value !== want) {
        const masked = maskIfSecret(spelling, value);
        const shown = typeof masked === 'number' ? String(masked) : JSON.stringify(masked);
        error(`Invalid settings for config-save-defaults: "${spelling}" must be a ${want}, got ${shown}.`, ERROR_REASON.USAGE, { key: spelling, expected: [want], got: shown });
      }
    }
  }
  // The loader reads a `parallelization` that is neither a boolean nor an object
  // as no setting, so saving one would report a save that sets nothing. A null
  // still clears the key.
  const parallelization = readPath(patch, 'parallelization');
  if (parallelization !== null && isUnreadGlobalDefault('parallelization', parallelization)) {
    const masked = maskIfSecret('parallelization', parallelization);
    const shown = typeof masked === 'number' ? String(masked) : JSON.stringify(masked);
    error(`Invalid settings for config-save-defaults: "parallelization" must be a boolean or an object, got ${shown}.`, ERROR_REASON.USAGE,
      { key: 'parallelization', expected: ['boolean', 'object'], got: shown });
  }

  const defaultsPath = configLoader.globalDefaultsPath(resolveGsdHome());
  const gsdDir = path.dirname(defaultsPath);
  // The installer's defaults writers take this lock for their read-modify-write
  // (bin/install.js); holding it too serializes a save with them and with
  // another save, so none of them drops a key the other wrote.
  let release: () => void;
  try {
    // Called through the module, not a destructured copy, so a test can hold the
    // lock with a zero timeout instead of the 30 s default.
    release = installerMigrations.acquireInstallMigrationLock(gsdDir);
  } catch (err) {
    // A lock that was waited on carries `lockHolder`: the owner it names, or null
    // when its contents name none. The installer reclaims a lock whose owner has
    // exited when it can remove the file, never one it cannot read, so the
    // refusal says when the user should remove it (#5681).
    const lockPath = path.join(gsdDir, installerMigrations.INSTALL_MIGRATION_LOCK_NAME);
    const waited = Object.prototype.hasOwnProperty.call(err, 'lockHolder');
    const holder = (err as { lockHolder?: { pid: number; acquiredAt?: unknown } | null }).lockHolder;
    let message = `Cannot save ${defaultsPath}: ${(err as Error).message}.`;
    const fields: Record<string, unknown> = { lock_path: lockPath };
    if (holder) {
      message = `Cannot save ${defaultsPath}: ${lockPath} is held by pid ${holder.pid}. Save again when that GSD install or settings save has finished; if pid ${holder.pid} is not running, remove ${lockPath} and save again.`;
      fields['holder_pid'] = holder.pid;
      if (typeof holder.acquiredAt === 'string') fields['holder_since'] = holder.acquiredAt;
    } else if (waited) {
      message = `Cannot save ${defaultsPath}: ${lockPath} names no owner, so it is never reclaimed. If no GSD install or settings save is running, remove ${lockPath} and save again.`;
    }
    return error(message, ERROR_REASON.CONFIG_DEFAULTS_LOCK_UNAVAILABLE, fields);
  }
  // The store is read and written under the lock, and the lock is released
  // before anything is reported, so a release failure cannot replace the save's
  // own result: it is added to that result's one error line.
  let outcome: { created: boolean } | { message: string; reason: ErrorReasonValue };
  try {
    outcome = updateDefaultsStore(defaultsPath, (existing) => {
      const aligned = alignScalarSections(existing, patch);
      return mergeIntoGlobalDefaults(dropShadowedSpellings(aligned.store, aligned.patch), aligned.patch);
    });
  } catch (err) {
    try {
      release();
    } catch {
      // the unexpected error is the one to surface
    }
    throw err;
  }
  let releaseFailure = '';
  try {
    release();
  } catch (err) {
    releaseFailure = (err as Error).message;
  }
  if ('reason' in outcome) {
    return error(releaseFailure ? `${outcome.message} Also: ${releaseFailure}.` : outcome.message, outcome.reason);
  }
  const result = { saved: true, created: outcome.created, path: defaultsPath, skipped };
  if (releaseFailure) {
    error(`Saved ${defaultsPath}, but: ${releaseFailure}.`, ERROR_REASON.CONFIG_DEFAULTS_LOCK_RELEASE_FAILED, result);
  }
  output(result, raw, 'saved');
}

/**
 * The read-modify-write of the global defaults store, run while the caller holds
 * the installer's lock on `.gsd/`: read and check the store, pass it to `update`,
 * and write what it returns. A null from `update` writes nothing. A missing store
 * is read as `{}` and created, unless `createMissing` is false, when nothing is
 * written. Used by config-save-defaults and by new-project creation's `depth`
 * migration, the two writers of the store outside the installer.
 */
function updateDefaultsStore(
  defaultsPath: string,
  update: (existing: Record<string, unknown>) => Record<string, unknown> | null,
  { createMissing = true }: { createMissing?: boolean } = {},
): { created: boolean } | { message: string; reason: ErrorReasonValue } {
  // A dangling link is not a missing store: writing would replace the link.
  let isLink = false;
  try {
    isLink = fs.lstatSync(defaultsPath).isSymbolicLink();
  } catch {
    // absent
  }
  const created = !isLink && !fs.existsSync(defaultsPath);
  if (created && !createMissing) return { created: false };
  let existing: Record<string, unknown> = {};
  // A store kept as a symlink (into a dotfiles repo) is read and written at its
  // target: the atomic write renames over its path, which would replace the link.
  let storePath = defaultsPath;
  let storeMode = 0o666; // openExclusiveTempSync's creation default, narrowed by the umask
  if (!created) {
    const invalid = ERROR_REASON.CONFIG_DEFAULTS_INVALID;
    try {
      storePath = fs.realpathSync(defaultsPath);
    } catch (err) {
      return { message: `Refusing to overwrite ${defaultsPath}: its path cannot be resolved (${(err as Error).message}).`, reason: invalid };
    }
    // Read as a bounded regular file, as the loader reads it (#5759): a FIFO or
    // device cannot block the save, and a store the loader would refuse (not a
    // regular file, or over CONFIG_MAX_BYTES) is refused rather than merged into.
    let text: string | null;
    try {
      text = configLoader.readConfigFileBounded(storePath);
    } catch (err) {
      return { message: `Refusing to overwrite ${defaultsPath}: it cannot be read as a config file (${(err as Error).message}).`, reason: invalid };
    }
    if (text === null) {
      return { message: `Refusing to overwrite ${defaultsPath}: it disappeared while being read. Save again.`, reason: invalid };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // #7417: no parse message here, it quotes the store, which can hold an API key.
      return { message: `Refusing to overwrite ${defaultsPath}: it is not valid JSON. Fix or remove it, then save again.`, reason: invalid };
    }
    if (!isPlainObject(parsed)) {
      return { message: `Refusing to overwrite ${defaultsPath}: it does not hold a JSON object. Fix or remove it, then save again.`, reason: invalid };
    }
    existing = parsed;
    // The rename gives the store the replacement's mode, so a private store
    // (0600) is replaced by a file created with its mode, never a wider one.
    // If the mode cannot be read, the replacement is private: narrowing an
    // existing store is safe, widening one is not.
    try {
      storeMode = fs.statSync(storePath).mode & 0o777;
    } catch {
      storeMode = 0o600;
    }
  }

  // The merge and the serializer recurse, so a store the loader reads (JSON.parse
  // is iterative) can still be nested too deeply for them: refuse that store with
  // its own reason rather than letting the stack overflow reach the command.
  let data: string;
  try {
    const updated = update(existing);
    if (updated === null) return { created: false };
    data = JSON.stringify(updated, null, 2) + '\n';
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return { message: `Refusing to overwrite ${defaultsPath}: it is nested too deeply to merge into (${err.message}). Flatten it, then save again.`, reason: ERROR_REASON.CONFIG_DEFAULTS_INVALID };
  }
  // The cap holds for what is written as well as for what is read: a store over
  // CONFIG_MAX_BYTES is one the loader and the next save both refuse, so a save
  // that would grow the store past it writes nothing.
  const size = Buffer.byteLength(data, 'utf8');
  if (size > configLoader.CONFIG_MAX_BYTES) {
    return { message: `Refusing to save ${defaultsPath}: the saved store would be ${size} bytes, over the ${configLoader.CONFIG_MAX_BYTES}-byte limit a config file is read under. Nothing was written.`, reason: ERROR_REASON.CONFIG_DEFAULTS_WRITE_FAILED };
  }

  // Written to a temp file and renamed over the store, never written in place:
  // when platformWriteSync cannot use its temp file it falls back to rewriting
  // the target in place, which leaves the store half-written until its restore
  // runs, and lost if the restore fails too. Same pattern as
  // installer-migrations' atomicWriteInstallState. The temp file is
  // created exclusively under a random name (#5759), so an entry already at a
  // temp-file name, a link or a FIFO, is never opened, written through or blocked on.
  let tmpPath: string | null = null;
  try {
    const temp = openExclusiveTempSync(storePath, undefined, storeMode);
    tmpPath = temp.tmpPath;
    try {
      fs.writeFileSync(temp.fd, data, 'utf8');
    } finally {
      fs.closeSync(temp.fd);
    }
    retryRenameSync(tmpPath, storePath);
  } catch (err) {
    // Only a temp file this call created exclusively is removed.
    if (tmpPath !== null) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort */ }
    }
    return { message: 'Failed to write defaults.json: ' + (err as Error).message, reason: ERROR_REASON.CONFIG_DEFAULTS_WRITE_FAILED };
  }
  return { created };
}

/**
 * Ensures the config file exists (creates it if needed).
 *
 * Does not call `output()`, so can be used as one step in a command without triggering `exit(0)` in
 * the happy path. But note that `error()` will still `exit(1)` out of the process.
 */
function ensureConfigFile(ctx: ProjectContext): { created: boolean; reason?: string; path?: string; left_in_global_defaults?: string } | undefined {
  const planningBase = planningDir(ctx);
  const configPath = path.join(planningBase, 'config.json');

  // Ensure .planning directory exists
  try {
    platformEnsureDir(planningBase);
  } catch (err) {
    error('Failed to create .planning directory: ' + (err as Error).message);
  }

  // #7517: looked at without the lock first, so a command with nothing to write needs none.
  if (configExists(configPath)) {
    return { created: false, reason: 'already_exists' };
  }
  // Checked again and written under the file's lock.
  return withConfigFileLock(configPath, () => {
    // Check if config already exists
    if (configExists(configPath)) {
      return { created: false, reason: 'already_exists' };
    }

    const plan = planNewProjectConfig({}, ctx);
    const text = configText(plan.config);
    persistDefaultsRewrite(plan);

    try {
      platformWriteSync(configPath, text);
      return { created: true, path: '.planning/config.json', ...keysLeftNote(plan.keysLeft) };
    } catch (err) {
      error('Failed to create config.json: ' + (err as Error).message);
    }
  });
}

/**
 * Command to ensure the config file exists (creates it if needed).
 *
 * Note that this exits the process (via `output()`) even in the happy path; use
 * `ensureConfigFile()` directly if you need to avoid this.
 */
function cmdConfigEnsureSection(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdConfigEnsureSection');
  const ensureConfigFileResult = ensureConfigFile(ctx);
  if (ensureConfigFileResult && ensureConfigFileResult.created) {
    output(ensureConfigFileResult, raw, 'created');
  } else {
    output(ensureConfigFileResult, raw, 'exists');
  }
}

/**
 * Shared helper: write a single key-path into an in-memory config object.
 *
 * Prototype-pollution guard: reject dangerous segments via inline literal
 * comparisons on the exact key used to index `current`, immediately before
 * each write. The inline comparison is the barrier CodeQL's
 * js/prototype-pollution-utility query recognises — the previous Set-based
 * pre-loop check was functionally correct but not traced through, so
 * code-scanning alert #26 kept firing. Behaviour is unchanged from #663.
 *
 * Returns the previous value at the leaf key (undefined if absent).
 * Never writes to disk — callers handle persistence.
 * Calls error() (process.exit(1)) on prototype-pollution attempts.
 */
function _setNestedValue(
  config: Record<string, unknown>,
  keyPath: string,
  parsedValue: unknown,
): unknown {
  const keys = keyPath.split('.');
  let current: Record<string, unknown> = config;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      error('Invalid config key (prototype pollution guard): ' + keyPath, ERROR_REASON.CONFIG_PARSE_FAILED);
    }
    const existingChild = current[key];
    if (existingChild === undefined || existingChild === null || typeof existingChild !== 'object' || Array.isArray(existingChild)) {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }
  const lastKey = keys[keys.length - 1];
  if (lastKey === '__proto__' || lastKey === 'prototype' || lastKey === 'constructor') {
    error('Invalid config key (prototype pollution guard): ' + keyPath, ERROR_REASON.CONFIG_PARSE_FAILED);
  }
  const previousValue = current[lastKey];
  current[lastKey] = parsedValue;
  return previousValue;
}

/**
 * Deletes a value from the config object, allowing nested values via dot
 * notation (e.g., "review.models.codex"). Mirrors `_setNestedValue`'s
 * prototype-pollution guard on every path segment (including intermediates).
 *
 * Unlike `_setNestedValue`, this NEVER creates missing intermediate objects —
 * if any segment along the path is missing (or not a plain, non-array
 * object), the key doesn't exist and we return early without mutating
 * `config` at all.
 *
 * Does not prune now-empty parent objects after deletion (matches the
 * conservative, structure-preserving behaviour callers expect from a bare
 * unset).
 *
 * Returns { previousValue, existed } — existed is false when the leaf key
 * (or an intermediate segment) was never present.
 * Calls error() (process.exit(1)) on prototype-pollution attempts.
 */
function _unsetNestedValue(
  config: Record<string, unknown>,
  keyPath: string,
): { previousValue: unknown; existed: boolean } {
  const keys = keyPath.split('.');
  let current: Record<string, unknown> = config;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      error('Invalid config key (prototype pollution guard): ' + keyPath, ERROR_REASON.CONFIG_PARSE_FAILED);
    }
    const existingChild = current[key];
    if (existingChild === undefined || existingChild === null || typeof existingChild !== 'object' || Array.isArray(existingChild)) {
      // Path doesn't exist — nothing to unset, and we must not create it.
      return { previousValue: undefined, existed: false };
    }
    current = existingChild as Record<string, unknown>;
  }
  const lastKey = keys[keys.length - 1];
  if (lastKey === '__proto__' || lastKey === 'prototype' || lastKey === 'constructor') {
    error('Invalid config key (prototype pollution guard): ' + keyPath, ERROR_REASON.CONFIG_PARSE_FAILED);
  }
  const existed = Object.prototype.hasOwnProperty.call(current, lastKey);
  const previousValue = current[lastKey];
  if (existed) {
    delete current[lastKey];
  }
  return { previousValue, existed };
}

/**
 * Deletes a key from the config file, allowing nested values via dot
 * notation. Mirrors `setConfigValue`'s load/lock/write cycle.
 *
 * Does not call `output()`, so can be used as one step in a command without triggering `exit(0)` in
 * the happy path. But note that `error()` will still `exit(1)` out of the process.
 */
/**
 * #7517: refuse a config.json that could not be read or parsed. A read error's own message repeats the path unescaped,
 * so it is named by its path, escaped, and its code. `name` prefixes a parse error's text.
 */
function failConfigRead(configPath: string, err: unknown, name = ''): void {
  const unread = readFailureReason(err);
  const why = unread === null ? `${name}${jsonErrorMessage(err, 'file')}` : `${printablePath(configPath)}: ${unread}`;
  error(`Failed to read config.json: ${why}`, ERROR_REASON.CONFIG_PARSE_FAILED);
}

/** #7517: whether there is a config.json. A link to nothing is refused: a write through it would create its target. */
function configExists(configPath: string): boolean {
  if (fs.existsSync(configPath)) return true;
  try {
    configFileRead.readConfigFileForWrite(configPath);
  } catch (err) {
    failConfigRead(configPath, err);
  }
  return false;
}

/**
 * Loads `.planning/config.json` as a plain object, or `{}` if the file does
 * not exist. A parse failure calls `error()` (process-exiting) rather than
 * throwing, matching every caller's existing behavior.
 *
 * Single source for this load+parse step — `setConfigValue`,
 * `unsetConfigValue`, `setConfigValues`, `previewConfigValue`, and
 * `previewUnsetConfigValue` all delegate here instead of each repeating the
 * same try/catch (CLAUDE.md's "Generative Fix Divergence" known-defect
 * pattern: independently-guessed copies of the same logic can silently
 * drift apart).
 */
function loadConfigJson(ctx: ProjectContext, namedPath?: string): Record<string, unknown> {
  const configPath = namedPath ?? planningWorkspace.projectConfigPath(ctx);
  // A caller that passes its own path (migrate-config, which may target a workstream's file) has it named.
  const name = namedPath === undefined ? '' : `${printablePath(namedPath)}: `;
  let config: Record<string, unknown> = {};
  try {
    // Bounded read (#5759): null is an absent file; a FIFO/device/oversized file throws, and so does one that is
    // not valid UTF-8 (#7517).
    const raw = configFileRead.readConfigFileForWrite(configPath);
    if (raw !== null) {
      config = JSON.parse(raw) as Record<string, unknown>;
    }
  } catch (err) {
    failConfigRead(configPath, err, name);
  }
  // #7517: after the try, so the refusal is not caught and reported twice.
  const shapeError = configShapeError(config);
  if (shapeError !== null) error(`Failed to read config.json: ${name}${shapeError}`, ERROR_REASON.CONFIG_PARSE_FAILED);
  return config;
}

function unsetConfigValue(ctx: ProjectContext, keyPath: string): UnsetConfigValueResult {
  const configPath = planningWorkspace.projectConfigPath(ctx);

  return withConfigFileLock(configPath, () => {
    const config = loadConfigJson(ctx);

    const { previousValue, existed } = _unsetNestedValue(config, keyPath);
    const text = configText(config);

    // Write back
    try {
      platformWriteSync(configPath, text);
      return { updated: existed, unset: true, key: keyPath, value: null, previousValue };
    } catch (err) {
      error('Failed to write config.json: ' + (err as Error).message);
    }
  }) as UnsetConfigValueResult;
}

/**
 * Runtime-state flags whose absence already reads as `false` (config-loader.cts, init.cts). Clearing one of them
 * when the key is absent changes nothing a reader can see, so it must not touch the committed config (#6124):
 * the workflows clear `workflow._auto_chain_active` on every plan-phase, execute-phase and transition run, and the
 * write left `.planning/config.json` modified in every project created without `--auto`.
 *
 * An absent key is not `false` in a workstream whose project config sets it (#6053): the workstream inherits that
 * value, so the clear writes an explicit `false` into the workstream's own file.
 */
const ABSENT_MEANS_FALSE_FLAGS: ReadonlySet<string> = new Set(['workflow._auto_chain_active']);

function isNoopFlagClear(ctx: ProjectContext, config: Record<string, unknown>, keyPath: string, parsedValue: unknown): boolean {
  if (parsedValue !== false || !ABSENT_MEANS_FALSE_FLAGS.has(keyPath)) return false;
  let current: unknown = config;
  for (const key of keyPath.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return false;
    if (!Object.prototype.hasOwnProperty.call(current, key)) return readsFalse(ctx, keyPath);
    current = (current as Record<string, unknown>)[key];
  }
  return current === undefined;
}

/** Whether a reader of the active scope sees `false` at `keyPath`: the scope's own file, then what it inherits. */
function readsFalse(ctx: ProjectContext, keyPath: string): boolean {
  const { present, value } = planningWorkspace.readScopedConfigValue(ctx, keyPath.split('.') as [string, ...string[]]);
  return !present || value === false;
}

/**
 * Sets a value in the config file, allowing nested values via dot notation (e.g.,
 * "workflow.research").
 *
 * Does not call `output()`, so can be used as one step in a command without triggering `exit(0)` in
 * the happy path. But note that `error()` will still `exit(1)` out of the process.
 */
function setConfigValue(ctx: ProjectContext, keyPath: string, parsedValue: unknown): SetConfigValueResult {
  requireProjectContext(ctx, 'setConfigValue');
  const configPath = planningWorkspace.projectConfigPath(ctx);

  return withConfigFileLock(configPath, () => {
    const config = loadConfigJson(ctx);

    if (isNoopFlagClear(ctx, config, keyPath, parsedValue)) {
      return { updated: false, key: keyPath, value: parsedValue, previousValue: undefined };
    }

    const previousValue = _setNestedValue(config, keyPath, parsedValue);
    const text = configText(config);

    // Write back
    try {
      platformWriteSync(configPath, text);
      return { updated: true, key: keyPath, value: parsedValue, previousValue };
    } catch (err) {
      error('Failed to write config.json: ' + (err as Error).message);
    }
  }) as SetConfigValueResult;
}

/**
 * #4444: read-only preview counterpart to `setConfigValue` — loads config
 * exactly like the real setter and reuses `_setNestedValue` (the SAME
 * traversal/creation logic, including its prototype-pollution guards) on a
 * throwaway in-memory copy that is NEVER written back to disk. This is what
 * makes the dry-run preview provably identical to what the real write would
 * compute, rather than a second, hand-maintained traversal that could drift
 * from the real one.
 */
function previewConfigValue(ctx: ProjectContext, keyPath: string, parsedValue: unknown): { key: string; value: unknown; previousValue: unknown; wouldWrite: boolean } {
  const config = loadConfigJson(ctx);
  // The preview states exactly what the write would do (#4444), so it asks the write's own predicate.
  if (isNoopFlagClear(ctx, config, keyPath, parsedValue)) {
    return { key: keyPath, value: parsedValue, previousValue: undefined, wouldWrite: false };
  }
  const previousValue = _setNestedValue(config, keyPath, parsedValue);
  return { key: keyPath, value: parsedValue, previousValue, wouldWrite: true };
}

/**
 * #4444: read-only preview counterpart to `unsetConfigValue` — same pattern
 * as `previewConfigValue`, reusing `_unsetNestedValue` on a throwaway copy.
 */
function previewUnsetConfigValue(ctx: ProjectContext, keyPath: string): { key: string; value: null; previousValue: unknown; existed: boolean } {
  const config = loadConfigJson(ctx);
  const { previousValue, existed } = _unsetNestedValue(config, keyPath);
  return { key: keyPath, value: null, previousValue, existed };
}

/**
 * Batched sibling of setConfigValue: apply multiple key-path writes in a
 * single load → set-all → write cycle inside ONE withPlanningLock call.
 *
 * Returns { updated: true, results: SetConfigValueResult[] } on success.
 * An empty entries array is a no-op and returns { updated: false, results: [] }.
 *
 * Prototype-pollution guards are enforced per entry (identical inline-literal
 * guards as setConfigValue — CodeQL barrier requirement).
 */
function setConfigValues(
  ctx: ProjectContext,
  entries: Array<{ keyPath: string; value: unknown }>,
): { updated: boolean; results: SetConfigValueResult[] } {
  requireProjectContext(ctx, 'setConfigValues');
  if (entries.length === 0) {
    return { updated: false, results: [] };
  }

  const configPath = planningWorkspace.projectConfigPath(ctx);

  return withConfigFileLock(configPath, () => {
    const config = loadConfigJson(ctx);

    const results: SetConfigValueResult[] = [];
    for (const entry of entries) {
      const previousValue = _setNestedValue(config, entry.keyPath, entry.value);
      results.push({ updated: true, key: entry.keyPath, value: entry.value, previousValue });
    }

    // Write back once for all entries
    const text = configText(config);
    try {
      platformWriteSync(configPath, text);
      return { updated: true, results };
    } catch (err) {
      error('Failed to write config.json: ' + (err as Error).message);
    }
  }) as { updated: boolean; results: SetConfigValueResult[] };
}

/**
 * Type-safe enum guard for config-set string-enum keys.
 *
 * Rejects any parsedValue that is not a plain string AND a member of `allowed`.
 * This closes the JSON-array coercion bypass: String(["val"]) === "val" satisfies
 * a bare .includes(String(parsedValue)) check, but typeof parsedValue !== 'string'
 * catches the array before the includes test.
 *
 * The `label` parameter is used verbatim in the error message so callers can
 * preserve existing message text byte-for-byte.
 */
function assertEnumValue(parsedValue: unknown, rawVal: string, allowed: readonly string[], label: string): void {
  if (typeof parsedValue !== 'string' || !allowed.includes(parsedValue)) {
    error(`Invalid ${label} '${rawVal}'. Valid values: ${allowed.join(', ')}`);
  }
}

/**
 * Command to set a value in the config file, allowing nested values via dot notation (e.g.,
 * "workflow.research").
 *
 * Note that this exits the process (via `output()`) even in the happy path; use `setConfigValue()`
 * directly if you need to avoid this.
 */
interface ConfigSetOptions {
  dryRun?: boolean;
}

function cmdConfigSet(ctx: ProjectContext, keyPath: string | undefined, value: string | undefined, raw: boolean, options: ConfigSetOptions = {}): void {
  requireProjectContext(ctx, 'cmdConfigSet');
  const dryRun = options.dryRun === true;
  if (!keyPath) {
    error('Usage: config-set <key.path> <value>', ERROR_REASON.USAGE);
  }
  // #3593: reject the "key without value" form (e.g. `config-set
  // model_profile` with args[2] === undefined). Without this guard the
  // value passes through as undefined, the number/boolean/json branches
  // all fall through, and the write either silently strips the key
  // (JSON.stringify drops undefined values) or writes a corrupt entry.
  // Typed reason so the negative-matrix test can assert on it instead
  // of greppinng prose.
  if (value === undefined) {
    error('Usage: config-set <key.path> <value>', ERROR_REASON.USAGE);
  }

  // After the two error() guards above, keyPath and value are narrowed to string.
  // TypeScript doesn't always infer never-return narrowing through error(), so we assert.
  const kp = keyPath!;
  const val = value!;

  assertKnownConfigKey(ctx, kp);

  // Parse value (handle booleans, numbers, and JSON arrays/objects) — #6029: shared with config-get --default.
  let parsedValue: unknown = parseConfigArgValue(val);

  // #2046: a bare `null` unsets (deletes) the key — the documented "Clear" action.
  // Short-circuits before every typed per-key validator so clearing a typed key
  // (enum/boolean/number) removes it rather than being rejected. Deleting (not
  // persisting JSON null) is the correct "clear": a persisted null is still a
  // present, truthy-adjacent value that consumers must special-case — worst for
  // secret keys where a leftover value can be passed as a real credential.
  if (parsedValue === null) {
    if (dryRun) {
      const preview = previewUnsetConfigValue(ctx, kp);
      const previous = maskPrevious(kp, preview.previousValue);
      output({ dry_run: true, would_unset: true, key: kp, value: null, ...previous }, raw, `${kp} unset (dry run)`);
      return;
    }
    const unsetResult = unsetConfigValue(ctx, kp);
    const previous = maskPrevious(kp, unsetResult.previousValue);
    output({ ...unsetResult, ...(previous.masked ? { value: null } : {}), ...previous }, raw, `${kp} unset`);
    return;
  }

  // #1581: project_code is an identifier string — never number-coerce it. A
  // leading-zero code like '007' must persist verbatim (not collapse to 7).
  if (kp === 'project_code') {
    parsedValue = val;
  }

  parsedValue = validateConfigValue(ctx, kp, parsedValue, val);

  // Secrets are masked in both JSON and text output. The plaintext is written to config.json
  // (that's where secrets live on disk); the CLI output must never echo it. See lib/secrets.cjs.
  const shown = maskIfSecret(kp, parsedValue);
  const maskedValue = shown !== parsedValue || isSecretKey(kp);

  if (dryRun) {
    const preview = previewConfigValue(ctx, kp, parsedValue);
    const previous = maskPrevious(kp, preview.previousValue);
    output({
      dry_run: true,
      would_update: maskedValue || preview.wouldWrite,
      key: kp,
      value: shown,
      ...previous,
      ...(maskedValue ? { masked: true } : {}),
    }, raw, `${kp}=${String(shown)} (dry run)`);
    return;
  }

  const setConfigValueResult = setConfigValue(ctx, kp, parsedValue);
  const previous = maskPrevious(kp, setConfigValueResult.previousValue);
  output({
    ...setConfigValueResult,
    ...(maskedValue ? { value: shown, masked: true } : {}),
    ...previous,
  }, raw, `${kp}=${String(shown)}`);
}

/** A replaced value as config-set reports it: masked, and flagged, when it is a key. */
function maskPrevious(kp: string, previousValue: unknown): { previousValue: unknown; masked?: true } {
  if (previousValue === undefined) return isSecretKey(kp) ? { previousValue, masked: true } : { previousValue };
  const shown = maskIfSecret(kp, previousValue);
  return shown !== previousValue || isSecretKey(kp) ? { previousValue: shown, masked: true } : { previousValue };
}

/**
 * #4432: one `hooks.secret_read_exempt` entry as a POSIX repo-relative file
 * path, or null when it is not one. The secret-read guard
 * (hooks/lib/secret-read-exemptions.js `normalizeExemptEntry`) applies the SAME
 * rules when it reads the list, and is standalone because an installed hook
 * cannot require `src/`. The duplication is deliberate and pinned: a parity test
 * (tests/secret-read-exemptions.test.cjs) drives one corpus and a seeded
 * property through both, so a value accepted here is a value the hook honors.
 */
function normalizeSecretReadExemptEntry(entry: unknown): string | null {
  if (typeof entry !== 'string') return null;
  let s = entry.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  if (s === '' || s === '.') return null;
  if (s.startsWith('/') || s.endsWith('/')) return null;
  if (/^[A-Za-z]:/.test(s)) return null;
  if (s.includes('\0')) return null;
  if (s.split('/').includes('..')) return null;
  return s;
}

/**
 * The per-key VALUE rules, shared by `config-set` and `config-new-project`
 * (#5268). They were inline in `cmdConfigSet`, so `config-new-project` had no
 * way to apply them and wrote values `config-set` refuses for the same key.
 *
 * `parsedValue` is the typed value about to be persisted and `val` its text
 * form, used only in error messages. Returns the value to persist for `kp`:
 * the input itself, or its normalized form where a rule normalizes
 * (`review.default_reviewers`). A value the key does not accept has no value
 * to persist, so it is refused through `error()` instead.
 */
function validateConfigValue(ctx: ProjectContext, kp: string, parsedValue: unknown, val: string): unknown {
  // #1581: project_code is an identifier, and config-set stores it as the text
  // typed. Through config-set this never fires; it holds a JSON choice (#5268)
  // to the type config-set stores, rather than writing a number readers cast
  // to string.
  if (kp === 'project_code' && typeof parsedValue !== 'string') {
    error(`Invalid project_code '${val}'. Must be a string identifier, e.g. "PROJ".`);
  }

  // #7976: these values go into shell text in workflows.
  const SHELL_TEXT_KEYS = ['git.base_branch', 'git.phase_branch_template', 'git.milestone_branch_template', 'git.quick_branch_template', 'project_code'];
  if (SHELL_TEXT_KEYS.includes(kp) && typeof parsedValue === 'string') {
    const remedy = 'Use a value without these characters.';
    if (kp === 'project_code') {
      const refusal = projectCodeRefusal(parsedValue, remedy);
      if (refusal !== null) error(refusal, ERROR_REASON.USAGE);
    } else {
      refuseShellUnsafeText(`The setting ${kp}`, parsedValue, remedy);
    }
    if (kp === 'git.base_branch') {
      if (parsedValue.trim().startsWith('-')) error(`The setting git.base_branch must not start with "-". Use the name of a branch.`, ERROR_REASON.USAGE);
      // The reader trims the setting, so spaces at the start and the end are permitted.
      refuseBranchNameText(`The setting ${kp}`, parsedValue.trim(), 'Use the name of a branch.');
    }
  }

  // #7525: the refusals below quote the value, which must not show a key held in it.
  const printable = maskIfSecret(kp, parsedValue);
  if (printable !== parsedValue) val = typeof printable === 'string' ? printable : JSON.stringify(printable);

  const VALID_CONTEXT_VALUES = ['dev', 'research', 'review'];
  if (kp === 'context') assertEnumValue(parsedValue, val, VALID_CONTEXT_VALUES, 'context value');

  // #4974: `mode` was never enum-validated — `config-set mode custom` (or any
  // other string) silently succeeded, even though only "interactive" and
  // "yolo" are documented/read values (gsd-core/references/planning-config.md,
  // docs/CONFIGURATION.md, pinned by tests/config-field-docs.test.cjs).
  const VALID_MODE_VALUES = ['interactive', 'yolo'];
  if (kp === 'mode') assertEnumValue(parsedValue, val, VALID_MODE_VALUES, 'mode');

  if (kp === 'phase_id_convention') {
    assertEnumValue(parsedValue, val, VALID_PHASE_ID_CONVENTIONS, 'phase_id_convention');
  }

  // Codebase drift detector (#2003)
  const VALID_DRIFT_ACTIONS = ['warn', 'auto-remap'];
  if (kp === 'workflow.drift_action') assertEnumValue(parsedValue, val, VALID_DRIFT_ACTIONS, 'workflow.drift_action');
  if (kp === 'workflow.drift_threshold') {
    if (typeof parsedValue !== 'number' || !Number.isInteger(parsedValue) || parsedValue < 1) {
      error(`Invalid workflow.drift_threshold '${val}'. Must be a positive integer.`);
    }
  }

  // #1581: context_window must be a finite positive integer. 'Infinity' is no
  // longer number-coerced (see the parse block above) so it reaches here as a
  // string and is rejected; '0', negatives, and non-integers are also rejected.
  if (kp === 'context_window') {
    if (typeof parsedValue !== 'number' || !Number.isFinite(parsedValue) || !Number.isInteger(parsedValue) || parsedValue < 1) {
      error(`Invalid context_window '${val}'. Must be a positive integer (token count).`, ERROR_REASON.USAGE);
    }
  }

  // Smart-zone token budget (#2630, ADR-2629). Same shape as context_window:
  // a positive integer token count. A POLICY default, not a benchmark constant.
  // Number.isSafeInteger, NOT Number.isInteger: the read side
  // (estimate-cli readSmartZoneBudget) accepts only safe integers, so an
  // isInteger-only gate would let config-set 'succeed' on a value past 2^53
  // that estimate-check then silently ignores in favour of the default.
  // Accept and honour must agree.
  if (kp === 'workflow.smart_zone_tokens') {
    if (typeof parsedValue !== 'number' || !Number.isSafeInteger(parsedValue) || parsedValue < 1) {
      error(`Invalid workflow.smart_zone_tokens '${val}'. Must be a positive integer (token count).`, ERROR_REASON.USAGE);
    }
  }

  // Post-planning gap checker (#2493)
  if (kp === 'workflow.post_planning_gaps') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid workflow.post_planning_gaps '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Compact Content mode gate (#4139)
  if (kp === 'workflow.compact_content') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid workflow.compact_content '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Validation of quick tasks by default (#7297) — boolean only. Init honours only a real
  // `true`, so any other stored value would be silently ignored.
  if (kp === 'workflow.quick_validate') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid workflow.quick_validate '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Per-plan executor routing via agent_hint frontmatter (#1689)
  if (kp === 'workflow.agent_hint_routing') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid workflow.agent_hint_routing '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Planner watchdog opt-out (#4570) — only a real boolean may change the
  // default-on policy. In particular, string "false" must not disable it.
  if (kp === 'planner.stall_detection_enabled') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid planner.stall_detection_enabled '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Dispatch audit-trail opt-in (#4975) — boolean only. The live seams honour
  // only a real `true`, so any other stored value would be silently ignored.
  if (kp === 'audit.enabled') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid audit.enabled '${val}'. Must be a boolean (true or false).`);
    }
  }

  // #3086 — git.create_tag: boolean only
  if (kp === 'git.create_tag') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid git.create_tag '${val}'. Must be a boolean (true or false).`);
    }
  }

  if (kp === 'git.commit_timeout_ms') {
    if (!isValidCommitTimeoutMs(parsedValue)) {
      error(`Invalid git.commit_timeout_ms '${val}'. Must be a positive integer (milliseconds) up to ${COMMIT_TIMEOUT_MAX_MS}.`, ERROR_REASON.USAGE);
    }
  }

  // #5706 (epic #3628): per-repository milestone tagging mode, enum only.
  if (kp === 'git.repo_tagging') assertEnumValue(parsedValue, val, VALID_REPO_TAGGING_MODES, 'git.repo_tagging');

  // #5822: post-merge gate cadence, enum only. A misspelt value would otherwise run the gate with no warning.
  if (kp === 'workflow.post_merge_gate') assertEnumValue(parsedValue, val, VALID_POST_MERGE_GATE_MODES, 'workflow.post_merge_gate');

  if (kp === 'git.protected_branches') {
    if (!isValidProtectedBranches(parsedValue)) {
      error(`Invalid git.protected_branches '${val}'. Must be a non-empty array of non-empty branch names.`);
    }
  }

  if (kp === 'ship.pr_body_sections') {
    validateShipPrBodySections(parsedValue);
  }

  // Human verification checkpoint mode (#3309)
  const VALID_HUMAN_VERIFY_MODES = ['mid-flight', 'end-of-phase'];
  if (kp === 'workflow.human_verify_mode') assertEnumValue(parsedValue, val, VALID_HUMAN_VERIFY_MODES, 'workflow.human_verify_mode');

  // Context exhaustion guard mode (#1452)
  const VALID_CONTEXT_GUARD_MODES = ['auto', 'warn', 'off'];
  if (kp === 'workflow.context_guard_mode') assertEnumValue(parsedValue, val, VALID_CONTEXT_GUARD_MODES, 'workflow.context_guard_mode');

  // Context position enum validation (#2937)
  const VALID_CONTEXT_POSITIONS = ['front', 'end'];
  if (kp === 'statusline.context_position') assertEnumValue(parsedValue, val, VALID_CONTEXT_POSITIONS, 'statusline.context_position');

  // statusline.show_context_tokens — boolean only
  if (kp === 'statusline.show_context_tokens') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid statusline.show_context_tokens '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Statusline GSD-state format enum validation
  const VALID_STATE_FORMATS = ['full', 'compact'];
  if (kp === 'statusline.state_format') assertEnumValue(parsedValue, val, VALID_STATE_FORMATS, 'statusline.state_format');

  // statusline.show_git — boolean only
  if (kp === 'statusline.show_git') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid statusline.show_git '${val}'. Must be a boolean (true or false).`);
    }
  }

  // Context-monitor fire-points (#4285) — a percentage of the context window
  // REMAINING, so the domain is 0-100 and the hook compares them against
  // `remaining_percentage`. Rejecting an out-of-domain value here keeps accept
  // and honour in agreement ON THE DOMAIN: the hook falls back to its default
  // for a value outside it, so reporting success would be a lie. That agreement
  // is per-key and no wider — a value accepted here can still be superseded at
  // read time by the hook's pair check, and a scoped write (GSD_PROJECT /
  // GSD_WORKSTREAM) lands in a config the hook does not read at all. The PAIR
  // (critical < warning) is deliberately NOT enforced here: config-set writes
  // one key per call, so a two-step retune can be transiently inconsistent on
  // disk and a check here would reject that intermediate write.
  if (kp === 'hooks.context_warning_threshold' || kp === 'hooks.context_critical_threshold') {
    if (typeof parsedValue !== 'number' || !Number.isFinite(parsedValue) || parsedValue < 0 || parsedValue > 100) {
      error(`Invalid ${kp} '${val}'. Must be a number between 0 and 100 (percent of context window remaining).`);
    }
    // The two ENDPOINTS that are in range but can never form a valid pair are
    // refused here rather than stored (#4285 review). `critical < warning` must
    // hold at read time and BOTH sides are clamped to 0-100, so `warning: 0`
    // has no legal partner (nothing is below 0) and `critical: 100` has none
    // either (nothing above 100). Either one is silently discarded by the hook
    // for EVERY value of the other key — verified: both resolve to the 35/25
    // defaults against a present, absent, or extreme partner, while 0.001 and
    // 99.999 are honoured.
    //
    // Storing a value the reader can never honour is exactly the
    // accept-then-discard shape this codebase refuses elsewhere, so this fails
    // at write time where the operator can see it. The pair itself is still NOT
    // checked here — config-set writes one key per call, so a two-step retune
    // is legitimately inconsistent on disk in between.
    if (kp === 'hooks.context_warning_threshold' && parsedValue === 0) {
      error(`Invalid ${kp} '${val}'. 0 is in range but unusable: the monitor requires `
        + `hooks.context_critical_threshold < hooks.context_warning_threshold, and no valid `
        + `critical value is below 0, so a warning of 0 would always fall back to the 35/25 `
        + `defaults. Use a value above 0.`);
    }
    if (kp === 'hooks.context_critical_threshold' && parsedValue === 100) {
      error(`Invalid ${kp} '${val}'. 100 is in range but unusable: the monitor requires `
        + `hooks.context_critical_threshold < hooks.context_warning_threshold, and no valid `
        + `warning value is above 100, so a critical of 100 would always fall back to the `
        + `35/25 defaults. Use a value below 100.`);
    }
  }

  // #4432: files the secret-read guard may let agents read. Every entry must be
  // a repo-relative file path; the guard drops anything else when it reads the
  // list, so storing it would be accept-then-discard.
  if (kp === 'hooks.secret_read_exempt') {
    if (!Array.isArray(parsedValue) || parsedValue.some((entry) => normalizeSecretReadExemptEntry(entry) === null)) {
      error(`Invalid hooks.secret_read_exempt '${val}'. Must be an array of repo-relative file paths `
        + `(no leading '/', drive prefix, '..' segment or trailing '/'), e.g. [".env.production"].`);
    }
  }

  // Fallow scope + profile enum validation (#3424)
  const VALID_FALLOW_SCOPES = ['phase', 'repo'];
  if (kp === 'code_quality.fallow.scope') assertEnumValue(parsedValue, val, VALID_FALLOW_SCOPES, 'code_quality.fallow.scope');
  const VALID_FALLOW_PROFILES = ['minimal', 'standard', 'strict'];
  if (kp === 'code_quality.fallow.profile') assertEnumValue(parsedValue, val, VALID_FALLOW_PROFILES, 'code_quality.fallow.profile');

  // plan_review.source_grounding (#22) — boolean only
  if (kp === 'plan_review.source_grounding') {
    if (typeof parsedValue !== 'boolean') {
      error(`Invalid plan_review.source_grounding '${val}'. Must be a boolean (true or false).`);
    }
  }

  // plan_review.source_grounding_authority (#22) — enum
  const VALID_SOURCE_GROUNDING_AUTHORITIES = ['grep', 'intel', 'treesitter', 'lsp', 'scip'];
  if (kp === 'plan_review.source_grounding_authority') assertEnumValue(parsedValue, val, VALID_SOURCE_GROUNDING_AUTHORITIES, 'plan_review.source_grounding_authority');

  // Generic capability-registry validation (#1628). Capability-owned keys declare
  // their type/values in the registry but most lack a hardcoded guard, so out-of-
  // domain values (including JSON array/object coercion) were stored silently.
  const capDef = getCapabilityConfigSchema(ctx)[kp] as { type?: string; values?: unknown[] } | undefined;
  if (capDef && typeof capDef.type === 'string') {
    switch (capDef.type) {
      case 'enum':
        if (Array.isArray(capDef.values)) {
          assertEnumValue(parsedValue, val, capDef.values.map((v) => String(v)), kp);
        }
        break;
      case 'boolean':
        if (typeof parsedValue !== 'boolean') {
          error(`Invalid ${kp} '${val}'. Must be a boolean (true or false).`);
        }
        break;
      case 'number':
        if (typeof parsedValue !== 'number' || !Number.isFinite(parsedValue)) {
          error(`Invalid ${kp} '${val}'. Must be a number.`);
        }
        break;
      case 'string':
        if (typeof parsedValue !== 'string') {
          error(`Invalid ${kp} '${val}'. Must be a string.`);
        }
        break;
    }
  }

  // Security — ASVS level range (#1628)
  // Must be an integer in {1, 2, 3} (OWASP ASVS levels).
  if (kp === 'workflow.security_asvs_level') {
    if (typeof parsedValue !== 'number' || !Number.isInteger(parsedValue) || parsedValue < 1 || parsedValue > 3) {
      error(`Invalid workflow.security_asvs_level '${val}'. Must be an integer 1, 2, or 3.`);
    }
  }

  if (kp === 'review.default_reviewers') {
    const normalized = normalizeConfiguredDefaultReviewers(parsedValue);
    if (normalized.errors.length > 0) {
      // A refused slug is quoted, which must not show a key written there.
      error(String(maskIfSecret(kp, normalized.errors[0])));
    }
    parsedValue = normalized.values;
  }

  // #1517: validate review.reviewer_instances.<name>.<field> leaves at the
  // invocation boundary (Postel/Kerckhoffs — strict at accept). The config
  // schema dynamic pattern admits the path; this block validates the name + the
  // field value so a misconfigured instance is rejected at config-set time, not
  // silently at review time. Single-source validators live in
  // review-reviewer-selection.cjs (INSTANCE_NAME_PATTERN, KNOWN_REVIEWER_SLUGS).
  const instanceLeaf = kp.match(/^review\.reviewer_instances\.([a-zA-Z0-9_-]+)\.(cli|model|agent)$/);
  if (instanceLeaf) {
    const [, instanceName, field] = instanceLeaf;
    if (!INSTANCE_NAME_PATTERN.test(instanceName)) {
      error(`Invalid reviewer instance name '${instanceName}'. Must match ^[a-z0-9][a-z0-9-]*$.`);
    }
    if (KNOWN_REVIEWER_SLUGS.includes(instanceName)) {
      error(`Reviewer instance name '${instanceName}' must not equal a built-in reviewer slug.`);
    }
    if (field === 'cli') {
      if (typeof parsedValue !== 'string' || !KNOWN_REVIEWER_SLUGS.includes(parsedValue)) {
        error(`Invalid reviewer_instances.${instanceName}.cli '${val}'. Must be a known reviewer adapter: ${KNOWN_REVIEWER_SLUGS.join(', ')}.`);
      }
    } else {
      // model | agent — opaque pass-through strings (never interpolated into shell).
      if (typeof parsedValue !== 'string') {
        error(`Invalid reviewer_instances.${instanceName}.${field} '${val}'. Must be a string.`);
      }
    }
  }

  return parsedValue;
}

function cmdConfigGet(ctx: ProjectContext, keyPath: string | undefined, raw: boolean, defaultValue: string | undefined): void {
  requireProjectContext(ctx, 'cmdConfigGet');
  const configPath = planningWorkspace.projectConfigPath(ctx);

  if (!keyPath) {
    error('Usage: config-get <key.path> [--default <value>] | config-get --all');
  }

  // After the error() guard, keyPath is narrowed to string.
  const kp = keyPath!;
  /**
   * #2702 / #1893 / #2256: an absent key resolves root config first (a present root key wins
   * over --default), then --default (parsed by the config-set parser, raw bytes kept), then the
   * schema default. With none of them, fail with the caller's reason.
   */
  let config: Record<string, unknown> = {};
  // #7525: a new project takes no setting that holds an API key from the global file, so those are
  // looked up there, under their nested spelling.
  const spellings = spellingsOf(kp);
  const nested = spellings[spellings.length - 1];
  /** A value of the project, or of the root config it inherits from. */
  const ownValue = (path: string): unknown => {
    const own = readDeep(config, path);
    if (own !== undefined) return own;
    const root = resolveInheritedValue(ctx, path);
    return root.found ? root.value : undefined;
  };
  /** The value kept in the global file, unless a section above it is present here but is no object. */
  const globalValue = (): unknown => {
    const segments = nested.split('.');
    const blocked = segments.slice(0, -1).some((_, i) => {
      const section = ownValue(segments.slice(0, i + 1).join('.'));
      return section !== undefined && !isPlainObject(section);
    });
    return blocked ? undefined : readDeep(configLoader.readGlobalKeys(), nested);
  };
  const emitAbsentKey = (message: string, reason: Parameters<typeof error>[1]): void => {
    const rootVal = resolveInheritedValue(ctx, kp);
    if (rootVal.found) { emitConfigValue(kp, rootVal.value, raw); return; }
    const globalKey = globalValue();
    if (globalKey !== undefined) {
      // The project's value under the other spelling of this setting outranks it.
      const other = spellings.find((spelling) => spelling !== kp);
      const own = other === undefined ? undefined : ownValue(other);
      emitConfigValue(kp, own !== undefined ? own : globalKey, raw);
      return;
    }
    if (defaultValue !== undefined) { emitConfigValue(kp, parseConfigArgValue(defaultValue), raw, defaultValue); return; }
    const sd = resolveSchemaDefault(ctx, kp);
    if (sd.found) { emitConfigValue(kp, sd.value, raw); return; }
    error(message, reason);
  };

  // #5470: `commit_docs` and `search_gitignored` answer, under either
  // spelling, with the value the runtime resolves, not a literal path walk
  // (their CONFIG_KEY_ALIASES entries say `configGet: 'loader'`). Shipped
  // workflows read both through the flat key while the docs write the nested
  // one, so after `config-set planning.commit_docs false` (the
  // keep-planning-docs-private how-to) a `config-get commit_docs` read was
  // "Key not found", and every workflow gate's `|| echo "true"` fallback
  // committed `.planning/`. The loader also derives values the walk cannot
  // (a gitignored `.planning/` resolves `commit_docs` to false). Same
  // invariant as #2256: config-get must not disagree with the runtime. A value
  // the loader resolves, null included, is printed and `--default` does not
  // apply. The other loader aliases stay on the walk below, which ADR-5057
  // makes the authority for gate config. `persist: false` because a read must
  // not rewrite config.json (#3648).
  // A config file the loader reports unusable (CONFIG_UNPARSEABLE /
  // CONFIG_UNREADABLE) is not reported as a value: the loader discards it and
  // resolves defaults, so `true` would read as the user's setting. config-get
  // fails with CONFIG_PARSE_FAILED instead (ADR-1411: corrupt is not absent).
  // The file can be, for example, the scoped config.json, the root config.json
  // a workstream inherits from, or ~/.gsd/defaults.json when there is no
  // .planning/; the loader has already named it on stderr. The loader's
  // workstream fallback (GSD_PROJECT and GSD_WORKSTREAM both set, a usable
  // root) reports no fault in what it falls back to (the GSD_PROJECT
  // config.json, or ~/.gsd/defaults.json when that project has no directory),
  // so there config-get prints the defaults the runtime resolves.
  const loaderAlias = configLoader.configKeyAliasFor(kp);
  if (loaderAlias?.configGet === 'loader') {
    const resolution = configLoader.loadConfigResolved(ctx, { persist: false });
    if (resolution.reason === configLoader.CONFIG_REASON.CONFIG_UNPARSEABLE
      || resolution.reason === configLoader.CONFIG_REASON.CONFIG_UNREADABLE) {
      error(`Failed to read config: ${resolution.reason} (the file named in the warning above)`, ERROR_REASON.CONFIG_PARSE_FAILED);
    }
    const resolved = configLoader.readResolvedAlias(resolution.config, loaderAlias);
    if (resolved !== undefined) {
      emitConfigValue(kp, resolved, raw);
      return;
    }
  }

  try {
    // Bounded read (#5759): null is an absent file; a FIFO/device/oversized file throws and
    // is reported as an unreadable config below, never waited on.
    const rawConfig = configLoader.readConfigFileBounded(configPath);
    if (rawConfig !== null) {
      config = JSON.parse(rawConfig) as Record<string, unknown>;
    } else {
      emitAbsentKey('No config.json found at ' + configPath, ERROR_REASON.CONFIG_NO_FILE);
      return;
    }
  } catch (err) {
    // ADR-3889: error() now throws ExitError (carries no message) instead of
    // calling process.exit() directly. The message-sniffing check below
    // (`.startsWith('No config.json')`) can never match an ExitError raised
    // by the "no config.json" error() call above it — ExitError.message
    // defaults to `process exit ${code}` when no message is passed — so
    // without this unconditional guard that ExitError falls through and gets
    // re-wrapped as a WRONG reason (CONFIG_PARSE_FAILED instead of
    // CONFIG_NO_FILE) with a nonsense message, plus a duplicate stderr write.
    if (err instanceof ExitError) throw err;
    if ((err as Error).message.startsWith('No config.json')) throw err;
    error('Failed to read config.json: ' + jsonErrorMessage(err, 'file'), ERROR_REASON.CONFIG_PARSE_FAILED);
  }

  // Traverse dot-notation path (e.g., "workflow.auto_advance")
  const keys = kp.split('.');
  let current: unknown = config;
  for (const key of keys) {
    if (current === undefined || current === null || typeof current !== 'object') {
      emitAbsentKey(`Key not found: ${kp}`, ERROR_REASON.CONFIG_KEY_NOT_FOUND);
      return;
    }
    // Own-property gate: bracket access on a plain object walks the
    // prototype chain, so an unqualified `current[key]` would resolve
    // '__proto__' / 'constructor' / 'hasOwnProperty' (and other
    // Object.prototype members) to their inherited values instead of
    // correctly reporting them as absent. hasOwnProperty.call only
    // returns true for a key JSON.parse actually assigned as data on
    // this object (including a literal "__proto__" JSON key, which
    // JSON.parse defines as an own data property, not the accessor) —
    // never for something inherited from the prototype chain.
    current = Object.prototype.hasOwnProperty.call(current, key)
      ? (current as Record<string, unknown>)[key]
      : undefined;
  }

  if (current === undefined) {
    emitAbsentKey(`Key not found: ${kp}`, ERROR_REASON.CONFIG_KEY_NOT_FOUND);
    return;
  }

  // #7525: a section read shows the settings kept in the global file too.
  const kept = isPlainObject(current) ? globalValue() : undefined;
  if (isPlainObject(current) && isPlainObject(kept)) {
    const inherited = ownValue(nested);
    const under = { ...kept };
    for (const name of Object.keys(under)) {
      if (isPlainObject(inherited) && Object.prototype.hasOwnProperty.call(inherited, name)) under[name] = inherited[name];
    }
    current = configLoader._deepMergeConfig(under, current);
  }

  // #6029: the present-key arm uses the same projection as every other arm
  // (planner resolver and secret masking included).
  emitConfigValue(kp, current, raw);
}

/** The project config file `config-path` names: the workstream's when one is active. */
function resolvedConfigPath(ctx: ProjectContext, workstreamContext: WorkstreamContext | null): string {
  return workstreamContext && workstreamContext.configPath
    ? workstreamContext.configPath
    : planningWorkspace.projectConfigPath(ctx);
}

/**
 * #7417: `config-get --all` prints the stored config with every search API key masked, so a
 * workflow never has to print the file itself. No defaults and no root inheritance are applied.
 */
function cmdConfigGetAll(ctx: ProjectContext, _raw: boolean, workstreamContext: WorkstreamContext | null = null): void {
  requireProjectContext(ctx, 'cmdConfigGetAll');
  const configPath = resolvedConfigPath(ctx, workstreamContext);

  let config: unknown;
  try {
    const rawConfig = configLoader.readConfigFileBounded(configPath);
    if (rawConfig === null) {
      error('No config.json found at ' + configPath, ERROR_REASON.CONFIG_NO_FILE);
    }
    config = JSON.parse(rawConfig!);
  } catch (err) {
    if (err instanceof ExitError) throw err;
    failConfigRead(configPath, err);
  }
  // A bare string or array has no key names to mask by, so it is never printed.
  const shapeError = configShapeError(config);
  if (shapeError !== null) error(`Failed to read config.json: ${shapeError}`, ERROR_REASON.CONFIG_PARSE_FAILED);
  const masked = maskConfigSecrets(config as Record<string, unknown>);
  // Always the JSON itself: a large payload would become an `@file:` path (io.cts), which the
  // workflows that print this do not follow.
  output(masked, true, serializeForOutput(masked));
}

/**
 * #2702: resolve a dot-notation key against the project ROOT config
 * (`.planning/config.json`), ignoring any active workstream scope. Returns
 * `{found:false}` when the root config is absent, unparseable, or does not
 * contain the key. This is the inheritance rung `cmdConfigGet` was missing —
 * when a workstream's own config doesn't set a key, the project root value
 * must show through (workstream overrides root; it never fully replaces it),
 * exactly as `loadConfigResolved`'s root+workstream merge already does for
 * every other config consumer. No-op (found:false) when no workstream is
 * active, because `planningDir === planningRoot` and the caller already read
 * that file directly.
 */
function resolveUndeclaredFromRoot(ctx: ProjectContext, kp: string): { found: boolean; value: unknown } {
  if (!resolveEnvWorkstream()) return { found: false, value: undefined };
  let current: unknown;
  try {
    // Bounded read (#5759): null is an absent root config; a FIFO/device/oversized one throws.
    const rawRoot = configLoader.readConfigFileBounded(planningWorkspace.rootConfigPath(ctx));
    if (rawRoot === null) return { found: false, value: undefined };
    current = JSON.parse(rawRoot) as unknown;
  } catch {
    // An unusable root config is not inherited: it must not change config-get's verdict.
    return { found: false, value: undefined };
  }
  for (const key of kp.split('.')) {
    if (current === undefined || current === null || typeof current !== 'object') return { found: false, value: undefined };
    current = Object.prototype.hasOwnProperty.call(current, key) ? (current as Record<string, unknown>)[key] : undefined;
  }
  return current === undefined ? { found: false, value: undefined } : { found: true, value: current };
}

function resolveInheritedValue(ctx: ProjectContext, kp: string): { found: boolean; value: unknown } {
  const cwd = ctx.projectRoot;
  // #6030 (ADR-1411 Decision 5): the resolver owns the walk; this rung keeps only the layers
  // below the file `cmdConfigGet` already read. The root layer counts only when a workstream is
  // active (GSD_WORKSTREAM set): under GSD_PROJECT alone the loader does not inherit root, so
  // neither does config-get. The global defaults layer counts everywhere, as the documented
  // precedence says (#4071). An ineligible key reports not-configured, as before this rung read it.
  const resolved = resolveConfigValue(kp, { cwd, family: 'A', honorGlobal: configLoader.honorsGlobalDefaults });
  if (!resolved.found && resolved.reason === configLoader.CONFIG_REASON.NOT_CONFIGURED) {
    // A key the resolver does not declare keeps the root-config walk this rung always had.
    return resolveUndeclaredFromRoot(ctx, kp);
  }
  if (!resolved.found) return { found: false, value: undefined };
  const inherited = resolved.layer === 'global-defaults' || (resolved.layer === 'root' && Boolean(resolveEnvWorkstream()));
  return inherited ? { found: true, value: resolved.value } : { found: false, value: undefined };
}

/**
 * Command to set the model profile in the config file.
 *
 * Note that this exits the process (via `output()`) even in the happy path.
 */
function cmdConfigSetModelProfile(ctx: ProjectContext, profile: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdConfigSetModelProfile');
  if (!profile) {
    error(`Usage: config-set-model-profile <${VALID_PROFILES.join('|')}>`);
  }

  const normalizedProfile = profile!.toLowerCase().trim();
  if (!VALID_PROFILES.includes(normalizedProfile)) {
    error(`Invalid profile '${String(profile)}'. Valid profiles: ${VALID_PROFILES.join(', ')}`);
  }

  // Ensure config exists (create if needed)
  const note = ensureConfigFile(ctx)?.left_in_global_defaults;

  // Set the model profile in the config
  const { previousValue } = setConfigValue(ctx, 'model_profile', normalizedProfile);
  // Only shown, so a key stored under this setting is masked (#7525).
  const previousProfile = typeof previousValue === 'string' ? String(maskIfSecret('model_profile', previousValue)) : 'balanced';

  // Build result value / message and return
  const agentToModelMap = getAgentToModelMapForProfile(normalizedProfile);
  const result = {
    updated: true,
    profile: normalizedProfile,
    previousProfile,
    agentToModelMap,
    ...(note === undefined ? {} : { left_in_global_defaults: note }),
  };
  const rawValue = getCmdConfigSetModelProfileResultMessage(
    normalizedProfile,
    previousProfile,
    agentToModelMap
  );
  output(result, raw, note === undefined ? rawValue : `${rawValue}\n${note}`);
}

/**
 * Returns the message to display for the result of the `config-set-model-profile` command when
 * displaying raw output.
 */
function getCmdConfigSetModelProfileResultMessage(
  normalizedProfile: string,
  previousProfile: string,
  agentToModelMap: Record<string, string>
): string {
  const agentToModelTable = formatAgentToModelMapAsTable(agentToModelMap);
  const didChange = previousProfile !== normalizedProfile;
  const paragraphs = didChange
    ? [
        `✓ Model profile set to: ${normalizedProfile} (was: ${previousProfile})`,
        'Agents will now use:',
        agentToModelTable,
        'Next spawned agents will use the new profile.',
      ]
    : [
        `✓ Model profile is already set to: ${normalizedProfile}`,
        'Agents are using:',
        agentToModelTable,
      ];
  return paragraphs.join('\n\n');
}

/**
 * Print the resolved config.json path (workstream-aware). Used by settings.md
 * so the workflow writes/reads the correct file when a workstream is active (#2282).
 */
function cmdConfigPath(ctx: ProjectContext, _raw: boolean, workstreamContext: WorkstreamContext | null = null): void {
  requireProjectContext(ctx, 'cmdConfigPath');
  // Always emit as plain text — a file path is used via shell substitution,
  // never consumed as JSON. Passing raw=true forces plain-text output.
  const configPath = resolvedConfigPath(ctx, workstreamContext);
  output(configPath, true, configPath);
}

/**
 * Explicit on-disk migration of legacy config keys to canonical nested shape.
 *
 * Wraps the Configuration Module's migrateOnDisk() for the CLI surface. This
 * is the Phase 2 acceptance-criteria deliverable for opt-in migration (#3536):
 * users can run `gsd-tools migrate-config` to apply all four legacy-key
 * migrations to their .planning/config.json without having to load any config
 * implicitly via another command.
 *
 * Output: JSON object with { migrated, normalizations, wrote } or a human-readable
 * summary when --raw is set. Exits 0 on a migration, a refusal and a no-op (a missing file included); a config.json
 * that cannot be read, does not parse or does not hold a JSON object is a `config_parse_failed` error (#7517).
 *
 * Note: migrateOnDisk() is synchronous; the original CJS used async for
 * forward-compatibility but no await is needed. Dropped async per ADR-457 policy
 * (caller uses `await` which is safe on a sync return value).
 */
function cmdMigrateConfig(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdMigrateConfig');
  const ws = resolveEnvWorkstream();
  // #3749: resolve the migration target through the project-aware resolver so
  // GSD_PROJECT scopes the write; migrateOnDisk itself cannot (see its
  // configPathOverride note).
  const scopedConfigPath = planningWorkspace.projectConfigPath(ctx, ws || undefined);
  // #7517: migrateOnDisk would write U+FFFD over bytes that are not UTF-8, so those are refused before it. Every other
  // unusable file is left to the read after it.
  const readForMigration = (): string | null => {
    try {
      return configFileRead.readConfigFileForWrite(scopedConfigPath);
    } catch (err) {
      if ((err as Error).message === configFileRead.NOT_UTF8) {
        error(`Failed to read config.json: ${printablePath(scopedConfigPath)}: ${configFileRead.NOT_UTF8}`, ERROR_REASON.CONFIG_PARSE_FAILED);
      }
      return null;
    }
  };
  const migrate = (): ReturnType<typeof migrateOnDisk> => {
    readForMigration();
    const result = migrateOnDisk(ctx, scopedConfigPath);
    // #7517: migrateOnDisk reports a file it cannot use as nothing to migrate; this read refuses it. Not before the
    // migration: that one reads past a leading BOM and writes the file without it, which repairs it.
    if (!result.migrated) loadConfigJson(ctx, scopedConfigPath);
    return result;
  };
  // #7517: looked at without the lock first. With no legacy key to move there is nothing to write, so no lock is taken,
  // no folder is made and nothing is written: the file is only checked, as another writer may hold it by now. Otherwise
  // it is read again and written under its lock.
  const look = (): ReturnType<typeof normalizeLegacyKeys> | null => {
    const text = readForMigration();
    if (text === null) return null;
    try {
      return normalizeLegacyKeys(JSON.parse(text.trim()) as Record<string, unknown>);
    } catch {
      return null;
    }
  };
  const seen = look();
  let report: ReturnType<typeof migrateOnDisk>;
  if (seen !== null && seen.normalizations.length > 0) {
    report = withConfigFileLock(scopedConfigPath, migrate);
  } else {
    loadConfigJson(ctx, scopedConfigPath);
    report = { migrated: false, normalizations: [], wrote: null, skipped: seen?.skipped ?? [] };
  }

  // #3760: deduplicated on (path, reason), so a repeated invocation stays quiet.
  if (report.skipped.length > 0) {
    warnUnusableInput({
      reason: UNUSABLE_REASON.CONFIG_SECTION_NOT_OBJECT,
      source: planningWorkspace.projectConfigPath(ctx, ws || undefined),
    });
  }

  if (raw) {
    // #3760: a refused migration is NOT an already-canonical config. Reporting
    // "no legacy keys found" when a legacy key was found and declined would send
    // the user away believing there is nothing to fix — and the thing to fix is
    // the one thing only they can fix, by hand.
    const declined = (report.skipped as Array<{ from: string; to: string; section: string; sectionType: string }>);
    const declinedLines = declined.map(
      s => `  ${s.from} → ${s.to}  SKIPPED: '${s.section}' holds a ${s.sectionType}, not an object`,
    );
    if (!report.migrated && declined.length === 0) {
      const msg = 'No legacy keys found — config is already canonical.';
      output(msg, true, msg);
    } else if (!report.migrated) {
      const lines = [
        'Not migrated — every legacy key found was left in place:',
        ...declinedLines,
        'Fix the section by hand, then re-run. Nothing was written.',
      ].join('\n');
      output(lines, true, lines);
    } else {
      const lines = [
        `Migrated: ${String(report.wrote)}`,
        ...(report.normalizations as Array<{ from: string; to: string }>).map(n => `  ${n.from} → ${n.to}`),
        ...declinedLines,
      ].join('\n');
      output(lines, true, lines);
    }
  } else {
    // output() JSON.stringify's its first arg when raw=false; pass the report object.
    output(report, false, report);
  }
}

export = {
  VALID_CONFIG_KEYS,
  VALID_PHASE_ID_CONVENTIONS,
  cmdConfigEnsureSection,
  cmdConfigSet,
  cmdConfigGet,
  cmdConfigGetAll,
  parseConfigArgValue,
  encodeConfigValue,
  cmdConfigSetModelProfile,
  cmdConfigNewProject,
  cmdConfigSaveDefaults,
  DETECTED_SEARCH_INTEGRATIONS,
  mergeIntoGlobalDefaults,
  SPELLING_TWINS,
  RETIRED_SPELLINGS,
  cmdConfigPath,
  cmdMigrateConfig,
  // Exported for programmatic use by capability-writer and tests
  setConfigValue,
  setConfigValues,
  isValidProtectedBranches,
  normalizeSecretReadExemptEntry,
};
