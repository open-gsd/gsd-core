"use strict";
/**
 * Claude orchestration command router — CLI dispatcher for
 * `gsd-tools claude-orchestration <subcommand>`.
 *
 * #1143 — thin CLI adapter over the pure `claude-orchestration.cjs` module.
 * Lets execute-phase (or any orchestrator) invoke the Workflow-backend
 * detection and the Workflow-script emitter through the standard capability
 * command surface (ADR-959) instead of a bare `require()`.
 *
 * Router signature: { args, cwd, raw, error } — identical to the other host
 * routers; discovered by dispatchCapabilityCommand via the registry's
 * commandFamilies index.
 *
 * Subcommands:
 *   detect-backend [--runtime <id>] [--agent-sdk-version <ver>] [--no-nested-dispatch]
 *       Resolves whether the Workflow backend should activate. `--runtime` is
 *       OPTIONAL (#2590): it falls back to the canonical
 *       `GSD_RUNTIME > config.runtime > 'claude'` chain. `--agent-sdk-version`
 *       (and GSD_AGENT_SDK_VERSION) is accepted and ignored — deprecated, #4747.
 *       Reads the `claude_orchestration.*` keys from .planning/config.json and
 *       Claude Code's workflow kill switches: the CLAUDE_CODE_DISABLE_WORKFLOWS
 *       env var and `disableWorkflows` / `enableWorkflows` in managed, project
 *       local, project and user settings files. Emits { available, backend, reason }.
 *
 *   emit-workflow --waves <path> --run-id <id> [--phase-dir <dir>] [--budget <n>] [--executor-model <id>]
 *       Reads a wave/plan manifest JSON file and emits the generated Workflow
 *       script + summary. The manifest shape matches emitWorkflowScript's input:
 *       { waves: [{ id, plans: [{ id, brief, files_modified: string[], use_worktree?: boolean }] }] }.
 *       `use_worktree` defaults to true; pass `false` for a plan the inline path
 *       (execute-phase.md step 2.5) would also keep out of worktree isolation
 *       (submodule-touching plans — #2772 / #2285 finding 1).
 *
 *   resolve-wave-dispatch --waves <path> --run-id <id> [--runtime <id>]
 *       [--agent-sdk-version <ignored, deprecated>] [--no-nested-dispatch] [--phase-dir <dir>]
 *       [--budget <n>] [--executor-model <id>]
 *       #2285 — the single composed seam a PRE-wave dispatch-backend selector
 *       (`execute:wave:pre`) uses: resolves detect-backend + emit-workflow in
 *       ONE call. Emits { backend: 'inline'|'workflow', reason, script?, summary? }.
 *       Fail-closed identically to detect-backend/emit-workflow individually —
 *       any gate miss, or an emit failure on a malformed --waves manifest,
 *       resolves to 'inline' with no script.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const io = require("./io.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const core = require("./claude-orchestration.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const configLoader = require("./config-loader.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtimeSlash = require("./runtime-slash.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- model-resolver.cjs is an export= CommonJS module
const modelResolver = require("./model-resolver.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shellProjection = require("./shell-command-projection.cjs");
const settingsSources = __importStar(require("./claude-settings-sources.cjs"));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: command-arg-projection.cts is an export= CommonJS module
const projection = require("./command-arg-projection.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: cli-surface.cts is an export= CommonJS module
const cliSurface = require("./cli-surface.cjs");
const { output } = io;
const { parseNamedArgsOrExit } = projection;
const { specFor } = cliSurface;
const { readClaudeSettingsSources, managedSettingsDir } = settingsSources;
// #4747 exports kept under their original name, bound to the shared reader (#6208).
const readWorkflowSettingsSources = readClaudeSettingsSources;
const { detectWorkflowBackend, emitWorkflowScript, resolveWaveDispatch } = core;
const CAPABLE_HOST = { dispatch: { nested: true, background: true } };
function usage(error, reason = io.ERROR_REASON.USAGE) {
    error('Usage: gsd-tools claude-orchestration <detect-backend|emit-workflow|resolve-wave-dispatch> [...]\n' +
        '  detect-backend [--runtime <id>] [--no-nested-dispatch]\n' +
        '  emit-workflow --waves <path> --run-id <id> [--phase-dir <dir>] [--budget <n>] [--executor-model <id>]\n' +
        '  resolve-wave-dispatch --waves <path> --run-id <id> [--runtime <id>] [--no-nested-dispatch] [--phase-dir <dir>] [--budget <n>] [--executor-model <id>]', reason);
}
/** A value flag's value; undefined when the flag is absent or carries none. */
function given(value) {
    return typeof value === 'string' ? value : undefined;
}
/**
 * Resolve the `claude_orchestration.*` config slice from the project config
 * (federated keys are merged by loadConfig as a nested object), flattened into
 * the dotted-key shape `detectWorkflowBackend`/`resolveWaveDispatch` expect. A
 * config read failure degrades to an empty slice — it must not break the core
 * loop. Shared by `detect-backend` and `resolve-wave-dispatch`.
 */
function resolveFlatClaudeOrchestrationConfig(ctx) {
    let claudeSlice = {};
    try {
        const loaded = configLoader.loadConfig(ctx);
        const slice = loaded['claude_orchestration'];
        if (slice && typeof slice === 'object' && !Array.isArray(slice)) {
            claudeSlice = slice;
        }
    }
    catch {
        claudeSlice = {};
    }
    const flatConfig = {};
    for (const k of Object.keys(claudeSlice)) {
        flatConfig['claude_orchestration.' + k] = claudeSlice[k];
    }
    return flatConfig;
}
/**
 * Resolve `--runtime`/`--no-nested-dispatch` and the Claude Code workflow kill
 * switches into the `{ runtimeId, hostIntegration, workflowAvailability }` triple
 * both `detect-backend` and `resolve-wave-dispatch` pass to the pure detection
 * seam. `--agent-sdk-version` / GSD_AGENT_SDK_VERSION are ignored (#4747).
 */
function resolveDetectionArgs(flags, ctx) {
    const cwd = ctx.projectRoot;
    // #2590: the old fallback chain was `--runtime > GSD_RUNTIME > 'unknown'`,
    // diverging from the canonical `GSD_RUNTIME > config.runtime > 'claude'` used
    // by runtime-slash.resolveRuntime — so ANY manual invocation without
    // --runtime reported `runtime_not_claude` on a perfectly ordinary Claude
    // project. Delegate to the canonical resolver instead of re-deriving it.
    const runtimeId = given(flags['runtime']) || runtimeSlash.resolveRuntime(cwd);
    const workflowAvailability = core.resolveWorkflowAvailability({
        env: { CLAUDE_CODE_DISABLE_WORKFLOWS: shellProjection.envGet(process.env, 'CLAUDE_CODE_DISABLE_WORKFLOWS') },
        sources: settingsSources.resolveClaudeSettingsSources(ctx, process.env),
    });
    const noNested = flags['no-nested-dispatch'] === true;
    const hostIntegration = noNested ? { dispatch: { nested: false, background: true } } : CAPABLE_HOST;
    return { runtimeId, hostIntegration, workflowAvailability };
}
/**
 * #2686 — resolve the `gsd-executor` model this dispatch should carry.
 *
 * Defaults from the project config rather than requiring a flag. The Workflow
 * backend previously emitted no model at all, so `model_overrides` /
 * `model_policy` / `model_profile` were silently inert on that path while the
 * inline path honored them. Reading the same source the inline path reads is
 * what makes the two backends agree by construction: an orchestrator that never
 * learns about a new flag would otherwise silently keep the old bug.
 *
 * `--executor-model` exists only to pin/override. Resolution is side-effect-free
 * and fails closed to `undefined` (emission then omits the key, i.e. exactly the
 * pre-#2686 output) rather than guessing a model.
 */
function resolveExecutorModel(flags, ctx) {
    const pinned = given(flags['executor-model']);
    if (pinned !== undefined)
        return pinned;
    try {
        const resolved = modelResolver.resolveModelInternal(ctx, 'gsd-executor');
        return typeof resolved === 'string' ? resolved : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Read and parse a `--waves <path>` manifest file.
 *
 * #2285 finding 2: a real read/parse failure (`ok:false`) is DISTINCT from a
 * manifest that parsed fine but has no top-level `waves` key (`ok:true, waves:
 * undefined`) — collapsing both into the same sentinel made the missing-key
 * case exit 0 with ZERO output (fail-silent), breaking the "exit 0 => parseable
 * JSON verdict" contract callers rely on. Only the `ok:false` (read/parse threw)
 * case calls `error(...)` and should short-circuit the caller; `ok:true` with a
 * missing/malformed `waves` value must flow through to `emitWorkflowScript`'s
 * own validation (matching how `{"waves": null}` already behaves) so the caller
 * emits an explicit, non-empty verdict instead of silently doing nothing.
 */
function readWavesManifest(wavesPath, error) {
    try {
        const content = node_fs_1.default.readFileSync(node_path_1.default.resolve(wavesPath), 'utf8');
        const parsed = JSON.parse(content);
        return { ok: true, waves: parsed['waves'] };
    }
    catch (e) {
        error('could not read/parse --waves file "' + wavesPath + '": ' + (e instanceof Error ? e.message : String(e)));
        return { ok: false };
    }
}
/**
 * Detect whether the Workflow backend should activate for the current/given
 * runtime. Reads `claude_orchestration.*` from the project config; runtime and
 * SDK version come from flags (the orchestrator already knows these) or env.
 */
function cmdDetectBackend(flags, ctx, raw) {
    const { runtimeId, hostIntegration, workflowAvailability } = resolveDetectionArgs(flags, ctx);
    const flatConfig = resolveFlatClaudeOrchestrationConfig(ctx);
    const result = detectWorkflowBackend({ runtimeId, hostIntegration, config: flatConfig, workflowAvailability });
    output(result, raw);
}
/**
 * Emit a Workflow script from a wave/plan manifest file.
 */
function cmdEmitWorkflow(flags, ctx, raw, error) {
    const wavesPath = given(flags['waves']);
    const runId = given(flags['run-id']);
    const phaseDir = given(flags['phase-dir']) || '.planning/phases/current';
    const budgetRaw = given(flags['budget']);
    if (!wavesPath) {
        error('emit-workflow requires --waves <path>');
        return;
    }
    if (!runId) {
        error('emit-workflow requires --run-id <id>');
        return;
    }
    const read = readWavesManifest(wavesPath, (msg) => error('emit-workflow: ' + msg));
    if (!read.ok)
        return; // read/parse failure — error() already surfaced it loudly above
    const budgetTokens = budgetRaw !== undefined ? parseInt(budgetRaw, 10) : undefined;
    const budget = (typeof budgetTokens === 'number' && !Number.isNaN(budgetTokens)) ? budgetTokens : undefined;
    const result = emitWorkflowScript({
        phaseDir,
        runId,
        waves: read.waves,
        budgetTokens: budget,
        executorModel: resolveExecutorModel(flags, ctx),
    });
    if (!result.ok) {
        error('emit-workflow: ' + result.reason);
        return;
    }
    output({ script: result.script, summary: result.summary }, raw);
}
/**
 * #2285 — the single composed seam a PRE-wave dispatch-backend selector
 * (`execute:wave:pre`) uses: resolves `detect-backend` + `emit-workflow` in
 * ONE call via `resolveWaveDispatch`. Emits
 * `{ backend: 'inline'|'workflow', reason, script?, summary? }`.
 */
function cmdResolveWaveDispatch(flags, ctx, raw, error) {
    const wavesPath = given(flags['waves']);
    const runId = given(flags['run-id']);
    const phaseDir = given(flags['phase-dir']) || '.planning/phases/current';
    const budgetRaw = given(flags['budget']);
    if (!wavesPath) {
        error('resolve-wave-dispatch requires --waves <path>');
        return;
    }
    if (!runId) {
        error('resolve-wave-dispatch requires --run-id <id>');
        return;
    }
    const read = readWavesManifest(wavesPath, (msg) => error('resolve-wave-dispatch: ' + msg));
    if (!read.ok)
        return; // read/parse failure — error() already surfaced it loudly above
    const { runtimeId, hostIntegration, workflowAvailability } = resolveDetectionArgs(flags, ctx);
    const flatConfig = resolveFlatClaudeOrchestrationConfig(ctx);
    const budgetTokens = budgetRaw !== undefined ? parseInt(budgetRaw, 10) : undefined;
    const budget = (typeof budgetTokens === 'number' && !Number.isNaN(budgetTokens)) ? budgetTokens : undefined;
    const result = resolveWaveDispatch({
        runtimeId,
        hostIntegration,
        config: flatConfig,
        workflowAvailability,
        phaseDir,
        runId,
        waves: read.waves,
        budgetTokens: budget,
        executorModel: resolveExecutorModel(flags, ctx),
    });
    output(result, raw);
}
function routeClaudeOrchestrationCommand(opts) {
    const { args, ctx, raw, error } = opts;
    // args[0] is the family ('claude-orchestration'); the subcommand is args[1].
    const subcommand = args[1];
    const read = (verb) => parseNamedArgsOrExit(args, specFor(`claude-orchestration.${verb}`), error);
    if (subcommand === 'detect-backend') {
        cmdDetectBackend(read(subcommand), ctx, raw);
    }
    else if (subcommand === 'emit-workflow') {
        cmdEmitWorkflow(read(subcommand), ctx, raw, error);
    }
    else if (subcommand === 'resolve-wave-dispatch') {
        cmdResolveWaveDispatch(read(subcommand), ctx, raw, error);
    }
    else if (subcommand === undefined) {
        usage(error);
    }
    else {
        usage(error, io.ERROR_REASON.SDK_UNKNOWN_COMMAND);
    }
}
module.exports = { routeClaudeOrchestrationCommand, readWorkflowSettingsSources, managedSettingsDir };
