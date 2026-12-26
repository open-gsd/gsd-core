"use strict";
/**
 * Estimate CLI — the I/O seam over the pure phase-estimation module.
 *
 * Epic #1952 Phase 1 (#2630). Design lock: docs/adr/2629-phase-effort-estimation-calibration.md.
 *
 * `phase-estimation.cts` is pure policy; everything that touches disk or config
 * lives here. Two leaf verbs (a pair, so leaves rather than a family per
 * ADR-2346's ">=3 subcommands" rule):
 *
 *   gsd-tools query estimate-check --tokens <n>
 *   gsd-tools query estimate-calibration
 *
 * Both degrade rather than fail. A missing or corrupt
 * `.planning/estimation-calibration.json` yields an inert calibration
 * (factor 1, applied false) instead of breaking planning — the file is a disk
 * trust boundary that steers planning output, so it is parsed defensively and
 * never trusted structurally.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PhasesUnreadableError = exports.CALIBRATION_FILENAME = void 0;
exports.readSmartZoneBudget = readSmartZoneBudget;
exports.readCalibrationSamples = readCalibrationSamples;
exports.parseTokensFlag = parseTokensFlag;
exports.cmdEstimateCheck = cmdEstimateCheck;
exports.collectCalibrationSamples = collectCalibrationSamples;
exports.cmdEstimateCalibrate = cmdEstimateCalibrate;
exports.cmdEstimateCalibration = cmdEstimateCalibration;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
const io = require("./io.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-estimation.cjs is an export= CommonJS module
const estimation = require("./phase-estimation.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
const planningWorkspace = require("./planning-workspace.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-loader.cjs is an export= CommonJS module
const configLoader = require("./config-loader.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6030 config-value-resolver.cjs is an export= CommonJS module
const configValueResolver = require("./config-value-resolver.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-locator.cjs is an export= CommonJS module
const phaseLocator = require("./phase-locator.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-scope.cjs is an export= CommonJS module
const planningScopeMod = require("./planning-scope.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6090: cli-surface.cjs is an export= CommonJS module
const cliSurface = require("./cli-surface.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { output, error, ERROR_REASON } = io;
/** The flags of `estimate-check`; `args` is what follows the verb. */
function readEstimateCheck(args) {
    return cliSurface.readVerbArgs(['estimate-check', ...args], 'estimate-check', error, 1).flags;
}
const { planningDir } = planningWorkspace;
const { CONFIG_DEFAULTS } = configLoader;
const { resolveConfigValue } = configValueResolver;
const { listMilestonePhaseDirs } = phaseLocator;
const { SCOPE } = planningScopeMod;
// WIN-1 parity (DEFECT.WINDOWS-FS-OPS): on Windows a concurrent reader, indexer,
// or AV scanner can transiently hold the rename target open. Retry the transient
// errnos with backoff, matching the writeLedger / writeConsentStore idiom.
const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_MAX_ATTEMPTS = 3;
const RENAME_RETRY_BACKOFF_MS = 50;
let _renameSleepBuf = null;
function renameBackoff() {
    if (_renameSleepBuf === null)
        _renameSleepBuf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(_renameSleepBuf, 0, 0, RENAME_RETRY_BACKOFF_MS);
}
/** Rename with a bounded retry on the transient Windows errnos. Rethrows anything else. */
function renameWithRetry(from, to) {
    for (let attempt = 1;; attempt += 1) {
        try {
            node_fs_1.default.renameSync(from, to);
            return;
        }
        catch (err) {
            const code = err.code ?? '';
            if (attempt < RENAME_MAX_ATTEMPTS && RENAME_RETRY_ERRNOS.has(code)) {
                renameBackoff();
                continue;
            }
            throw err;
        }
    }
}
/** Filename of the persisted calibration document, written by extract-learnings (Phase 3). */
exports.CALIBRATION_FILENAME = 'estimation-calibration.json';
function defaultBudget() {
    const fromManifest = Number(CONFIG_DEFAULTS.smart_zone_tokens);
    return Number.isSafeInteger(fromManifest) && fromManifest > 0 ? fromManifest : 100000;
}
/**
 * Read the configured smart-zone budget, degrading to the manifest default.
 *
 * Reads config.json directly rather than through the flat loadConfig
 * projection: a hand-edited config can hold any value, and this seam must
 * validate rather than assume. An out-of-shape value falls back to the default
 * instead of propagating NaN into the comparison.
 */
function readSmartZoneBudget(ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'readSmartZoneBudget');
    const cwd = ctx.projectRoot;
    try {
        // #6030: the resolver owns the layers, so a budget set in the root config is honored under a
        // workstream like any other key (the global file supplies only the loader's own key set). A
        // quiet read: an unusable layer is simply "not set" here, as before.
        const resolved = resolveConfigValue('workflow.smart_zone_tokens', {
            cwd, family: 'A', quiet: true, honorGlobal: configLoader.honorsGlobalDefaults,
        });
        if (resolved.found && typeof resolved.value === 'number' && Number.isSafeInteger(resolved.value) && resolved.value > 0) {
            return resolved.value;
        }
    }
    catch {
        // Absent, unreadable, or malformed config — the default is the answer.
    }
    return defaultBudget();
}
/** Read and defensively parse the calibration history. Never throws. */
function readCalibrationSamples(ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'readCalibrationSamples');
    let raw;
    try {
        raw = node_fs_1.default.readFileSync(node_path_1.default.join(planningDir(ctx), exports.CALIBRATION_FILENAME), 'utf-8');
    }
    catch {
        return [];
    }
    return estimation.parseCalibrationDocument(raw);
}
/**
 * Parse `--tokens <n>`.
 *
 * Rejects a missing value, an empty/whitespace value, a value that is really
 * the next flag, and anything that is not a positive integer. Uses an exact
 * digit match rather than Number()/parseInt so that "1; touch x", "1e5",
 * "0x10", and " 1 " are all refused — the value reaches us as argv, is never
 * shell-interpolated, and must not be coerced into looking valid.
 *
 * Returns a PLAIN number, deliberately (#2671). This function validates the
 * magnitude of `--tokens`; it cannot know the figure's basis, because that is
 * decided by a DIFFERENT flag (`--calibrated`). Branding here would force it to
 * pick RawTokens or CalibratedTokens for every caller, and it would be wrong
 * half the time — a type that lies is worse than no type. The basis assertion
 * therefore belongs to the caller that reads both flags; today that is
 * `cmdEstimateCheck`, which is this function's only caller. A future second
 * caller must make the same assertion explicitly rather than inherit a guess.
 */
function parseTokensFlag(args) {
    const value = readEstimateCheck(args).tokens;
    if (value === null) {
        error('Usage: estimate-check --tokens <positive integer> [--calibrated]', ERROR_REASON.USAGE);
    }
    if (!/^[0-9]+$/.test(value)) {
        error(`Invalid --tokens ${JSON.stringify(value)}. Must be a positive integer (token count).`, ERROR_REASON.USAGE);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        error(`Invalid --tokens ${JSON.stringify(value)}. Must be a positive integer (token count).`, ERROR_REASON.USAGE);
    }
    return parsed;
}
/**
 * `estimate-check --tokens <n>` — classify an estimate against the configured
 * smart-zone budget, with the current calibration applied.
 *
 * The advisory contract (ADR-2629 Decision 5): this reports, it never blocks.
 * Exit status is 0 whether or not the estimate is over budget; `over_budget`
 * in the payload is the signal.
 */
function cmdEstimateCheck(ctx, args, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdEstimateCheck');
    const preCalibrated = readEstimateCheck(args).calibrated;
    const inputTokens = parseTokensFlag(args);
    const budget = readSmartZoneBudget(ctx);
    const calibration = estimation.computeCalibration(readCalibrationSamples(ctx));
    // `--calibrated` says the caller already applied the factor. Without it we
    // would apply the correction a SECOND time and compare factor^2 against the
    // budget — with the [0.5, 3.0] clamp that is anywhere from 4x under to 9x
    // over, and it is invisible until a project reaches 3 samples (below that
    // factor === 1, and 1^2 === 1). A plan's recorded `estimate.tokens` is
    // calibrated at emission time per ADR-2629 Decision 1, so the plan-checker
    // MUST pass this flag.
    //
    // `--calibrated` is the whole basis question, and argv cannot answer it for
    // the type system — so this is where the caller's claim is turned into a type
    // (#2671). Past this expression the basis is carried by RawTokens /
    // CalibratedTokens and the wrong composition stops compiling; the ambiguity
    // is confined to these two lines instead of running the length of the seam.
    const calibratedTokens = preCalibrated
        ? estimation.asCalibratedTokens(inputTokens)
        : estimation.applyCalibration(estimation.asRawTokens(inputTokens), calibration.factor);
    const classification = estimation.classifyAgainstBudget(calibratedTokens, budget);
    output({
        raw_tokens: inputTokens,
        calibrated_tokens: calibratedTokens,
        pre_calibrated: preCalibrated,
        budget,
        over_budget: classification.overBudget,
        budget_valid: classification.budgetValid,
        ratio: Number(classification.ratio.toFixed(4)),
        recommendation: classification.recommendation,
        confidence: calibration.confidence,
        calibration_applied: calibration.applied,
        calibration_factor: calibration.factor,
        sample_count: calibration.sampleCount,
    }, raw);
}
/**
 * Thrown by `collectCalibrationSamples` when the phases directory EXISTS but
 * could not be read (EACCES/EIO, `scope: SCOPE.UNREADABLE`). #3882/ADR-3473
 * §8.5: that is a NON-answer, not "zero completed phases" — silently
 * returning `[]` here would make an unreadable directory output-identical to
 * a genuinely empty one, which is exactly the defect class §8.5 exists to
 * end. `cmdEstimateCalibrate` catches this and refuses the rebuild instead
 * of persisting a phantom empty calibration.
 */
class PhasesUnreadableError extends Error {
    phasesRoot;
    constructor(phasesRoot) {
        super(`phases directory exists but could not be read: ${phasesRoot}`);
        this.phasesRoot = phasesRoot;
        this.name = 'PhasesUnreadableError';
    }
}
exports.PhasesUnreadableError = PhasesUnreadableError;
/**
 * Pair each completed phase's PLAN estimate with its SUMMARY actuals.
 *
 * A phase contributes a sample only when BOTH sides are present and well-formed.
 * A plan with no `estimate` block, a summary with no `actuals`, actuals without
 * `basis: touched` (#7268), or a malformed value is skipped rather than guessed —
 * a fabricated sample would silently steer every future estimate.
 *
 * #3882 (ADR-3473 §8.2): this used to hand-roll a raw `readdirSync` over the
 * phases directory, treating every directory (including sentinel phases —
 * milestone 0 / 999, SENTINEL_RANGES) as a completed phase. A sentinel's
 * PLAN/SUMMARY pair then silently contributed a phantom sample to the
 * CALIBRATION FACTOR applied to every future estimate. Routed through the
 * canonical owner (`listMilestonePhaseDirs`, `src/phase-locator.cts`) called
 * with NO `cwd` — that combination is already "all milestone windows,
 * sentinels excluded", exactly what this caller needs; no new API was
 * required for this half (see the design doc's §3, corrected after
 * measurement). It also inherits the `scope` discriminator for free, so an
 * unreadable phases directory is no longer indistinguishable from a real
 * empty one.
 */
function collectCalibrationSamples(ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'collectCalibrationSamples');
    const phasesRoot = node_path_1.default.join(planningDir(ctx), 'phases');
    const { value: phases, scope } = listMilestonePhaseDirs(phasesRoot);
    if (scope === SCOPE.UNREADABLE) {
        throw new PhasesUnreadableError(phasesRoot);
    }
    const readBlock = (file, key) => {
        let text;
        try {
            text = node_fs_1.default.readFileSync(file, 'utf-8');
        }
        catch {
            return null;
        }
        return estimation.extractFrontmatterBlock(text, key);
    };
    const samples = [];
    for (const phase of phases) {
        const dir = node_path_1.default.join(phasesRoot, phase);
        let files;
        try {
            files = node_fs_1.default.readdirSync(dir).sort();
        }
        catch {
            continue;
        }
        // Pair PER PLAN, keyed on the `<NN>-<PP>` stem, NOT per phase directory.
        // A phase routinely holds several plans (docs/reference/planning-artifacts.md:
        // "one file per plan"). Taking the first plan with an estimate and the first
        // summary with actuals independently cross-pairs one plan's projection with
        // another's cost — a fabricated sample — and discards every later plan.
        const stems = new Map();
        for (const f of files) {
            const m = /^(.*?)-(PLAN|SUMMARY)\.md$/.exec(f);
            if (m === null)
                continue;
            const stem = m[1];
            const entry = stems.get(stem) ?? {};
            if (m[2] === 'PLAN')
                entry.plan = node_path_1.default.join(dir, f);
            else
                entry.summary = node_path_1.default.join(dir, f);
            stems.set(stem, entry);
        }
        for (const stem of [...stems.keys()].sort()) {
            const { plan, summary } = stems.get(stem);
            if (plan === undefined || summary === undefined)
                continue;
            const estimate = estimation.parseEstimate(readBlock(plan, 'estimate'));
            const actuals = estimation.parseActuals(readBlock(summary, 'actuals'));
            if (estimate === null || actuals === null)
                continue;
            // #7268: unmarked actuals cover the diff alone, so their ratio to an estimate that also counts
            // the files read and the verification output pins the factor low.
            if (actuals.basis !== estimation.ACTUALS_BASIS_TOUCHED)
                continue;
            // Measure against the RAW projection — see PhaseEstimate.rawTokens for why
            // measuring against the calibrated figure makes the loop self-defeating.
            samples.push({
                estimateTokens: estimation.calibrationBasis(estimate),
                actualTokens: actuals.tokens,
            });
        }
    }
    return samples;
}
/**
 * `estimate-calibrate` — rebuild the calibration document from completed phases.
 *
 * Rebuilds from scratch every run rather than appending, so it is idempotent and
 * a corrupt prior document is replaced rather than merged. This is the verb that
 * closes the loop (#1952 AC4): extract-learnings invokes it, and the planner's
 * next estimate reads the result.
 */
function cmdEstimateCalibrate(ctx, _args, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdEstimateCalibrate');
    let samples;
    try {
        samples = collectCalibrationSamples(ctx);
    }
    catch (err) {
        if (err instanceof PhasesUnreadableError) {
            // #3882/ADR-3473 §8.5: refuse rather than silently rebuild the
            // calibration document from a phantom empty sample set — an
            // unreadable phases directory must never look output-identical to a
            // project with genuinely zero completed phases.
            error(err.message, ERROR_REASON.ESTIMATE_PHASES_UNREADABLE);
        }
        throw err;
    }
    const calibration = estimation.computeCalibration(samples);
    const target = node_path_1.default.join(planningDir(ctx), exports.CALIBRATION_FILENAME);
    let written = true;
    let writeError = null;
    try {
        // Write-then-rename: a direct writeFileSync can leave a truncated file if
        // interrupted, and parseCalibrationDocument treats malformed JSON exactly
        // like "no history yet" — so a torn write would silently erase the
        // calibration instead of surfacing.
        const tmp = `${target}.tmp-${String(process.pid)}`;
        try {
            node_fs_1.default.writeFileSync(tmp, estimation.renderCalibrationDocument(samples), 'utf-8');
            renameWithRetry(tmp, target);
        }
        catch (err) {
            // Never leave the temp behind for a later run to trip over.
            try {
                node_fs_1.default.rmSync(tmp, { force: true });
            }
            catch { /* best effort */ }
            throw err;
        }
    }
    catch (err) {
        // Persisting is best-effort: a read-only .planning must not fail the phase.
        // But report WHY — a genuine bug and a benign permission issue are otherwise
        // indistinguishable to both the caller and the workflow.
        written = false;
        writeError = err instanceof Error ? (err.message || String(err)) : String(err);
    }
    output({
        factor: calibration.factor,
        applied: calibration.applied,
        sample_count: calibration.sampleCount,
        confidence: calibration.confidence,
        clamped: calibration.clamped,
        min_samples: estimation.MIN_CALIBRATION_SAMPLES,
        written,
        write_error: writeError,
    }, raw);
}
/**
 * `estimate-calibration` — report the current correction factor and the
 * history behind it.
 */
function cmdEstimateCalibration(ctx, _args, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdEstimateCalibration');
    const calibration = estimation.computeCalibration(readCalibrationSamples(ctx));
    output({
        factor: calibration.factor,
        applied: calibration.applied,
        sample_count: calibration.sampleCount,
        confidence: calibration.confidence,
        clamped: calibration.clamped,
        min_samples: estimation.MIN_CALIBRATION_SAMPLES,
    }, raw);
}
