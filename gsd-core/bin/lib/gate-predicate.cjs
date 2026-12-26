"use strict";
/**
 * `check predicate` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet): generic
 * evaluator for capability gate `check.predicate` blocks (#2008). It returns a `GateResult`; the
 * command router formats it. Imports no io module and performs no direct console/stdout/stderr
 * write (ESLint-enforced).
 *
 * The workflow gate-dispatch invokes this for any gate whose `check` carries a `predicate` (instead
 * of a `query`); the predicate object is passed as `--predicate '<json>'`. The standard `{ block,
 * message, details? }` gate contract is the payload. A malformed predicate / unknown kind THROWS
 * inside the evaluator and is mapped here to a `usage` failure (non-zero exit at the router), which
 * the workflow's two-step gate contract treats as a step-1 command failure routed per the gate's
 * `onError`.
 *
 * Invocation (argv after the verb):
 *   --predicate '<json>' [--phase-dir <dir>] [--phase-number <n>] [--phase-req-ids <ids>]
 *
 * The subprocess runs at the runtime project root (`projectDir`), inheriting the process env.
 * Phase flags are passed as GSD_GATE_PHASE_NUMBER / GSD_GATE_PHASE_DIR / GSD_GATE_PHASE_REQ_IDS
 * environment data, overriding inherited values; command text is never rewritten.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildPredicateDeps = buildPredicateDeps;
exports.evaluateCheckPredicate = evaluateCheckPredicate;
const node_path_1 = __importDefault(require("node:path"));
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_evidence_cjs_1 = require("./gate-evidence.cjs");
const gate_phase_context_cjs_1 = require("./gate-phase-context.cjs");
const gate_args_cjs_1 = require("./gate-args.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const frontmatterMod = require("./frontmatter.cjs");
const { extractFrontmatter } = frontmatterMod;
const security_cjs_1 = require("./security.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gatePredicateEval = require("./gate-predicate-evaluator.cjs");
const { evaluatePredicate } = gatePredicateEval;
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
/**
 * Production subprocess binding for the gate-predicate evaluator. Wraps the
 * bounded `execTool` seam (shell-command-projection) as a `runBoundedShell`
 * the pure evaluator consumes. `sh -c` receives the capability-authored command
 * unchanged. `execTool` merges the evaluator's context env over the inherited
 * process env and kills the direct subprocess (SIGTERM) on timeout.
 *
 * `timedOut` comes from execTool's ETIMEDOUT classification, not from a signal:
 * a command that self-terminates with SIGTERM blocks as a non-zero result but is
 * not misreported as a timeout. See ADR-2008 and the Shell Command Projection Module.
 */
function buildPredicateDeps() {
    return {
        runBoundedShell(opts) {
            const r = (0, shell_command_projection_cjs_1.execTool)('sh', ['-c', opts.command], { cwd: opts.cwd, timeout: opts.timeoutMs, env: opts.env });
            return {
                exitCode: r.exitCode,
                stdout: r.stdout,
                stderr: r.stderr,
                signal: r.signal,
                timedOut: r.timedOut,
            };
        },
        findPhaseArtifact(phaseDir, artifactSuffix) {
            // #5170 (ADR-5057 §4): an ABSENT directory or artifact is `none` (the artifact is not there);
            // one that exists but cannot be examined is `unreadable` and THROWS — `evaluateCheckPredicate`
            // maps a throw to the usage failure the dispatch contract routes by `onError`. It is never
            // folded into "artifact not found", which a predicate may read as a clean answer.
            const unreadable = (target, reason) => {
                throw new Error(`predicate artifact could not be examined: ${target} (${reason})`);
            };
            const regularFileOrNull = (candidate) => {
                const st = (0, gate_evidence_cjs_1.statEvidence)(candidate);
                if (st.kind === 'unreadable')
                    return unreadable(candidate, st.reason);
                return st.kind === 'found' && st.value.isFile() ? candidate : null;
            };
            const phaseDirStat = (0, gate_evidence_cjs_1.statEvidence)(phaseDir);
            if (phaseDirStat.kind === 'unreadable')
                return unreadable(phaseDir, phaseDirStat.reason);
            if (phaseDirStat.kind === 'none')
                return [];
            if (artifactSuffix === '.' ||
                artifactSuffix === '..' ||
                artifactSuffix.includes('\0') ||
                node_path_1.default.basename(artifactSuffix) !== artifactSuffix ||
                node_path_1.default.win32.basename(artifactSuffix) !== artifactSuffix) {
                return [];
            }
            // #5313: collect EVERY distinct match; the evaluator fails closed on >1 instead of trusting listing order.
            const found = [];
            const planningContained = (0, security_cjs_1.tryWithinRoot)(node_path_1.default.join('.planning', artifactSuffix), phaseDir);
            if (planningContained !== null) {
                const planning = regularFileOrNull(planningContained);
                if (planning !== null)
                    found.push(planning);
            }
            const listing = (0, gate_evidence_cjs_1.readDirEvidence)(phaseDir);
            if (listing.kind === 'unreadable')
                return unreadable(phaseDir, listing.reason);
            if (listing.kind === 'none')
                return [];
            for (const f of listing.value) {
                if (f.endsWith('-' + artifactSuffix) || f === artifactSuffix) {
                    const candidateContained = (0, security_cjs_1.tryWithinRoot)(f, phaseDir);
                    if (candidateContained === null)
                        continue;
                    const candidate = regularFileOrNull(candidateContained);
                    if (candidate !== null)
                        found.push(candidate);
                }
            }
            return found;
        },
        readFrontmatter(filePath) {
            const content = (0, shell_command_projection_cjs_1.platformReadSync)(filePath);
            if (content === null)
                throw new Error(`predicate artifact disappeared before it could be read: ${filePath}`);
            const parsed = extractFrontmatter(content, filePath);
            return parsed;
        },
    };
}
function evaluateCheckPredicate(input) {
    (0, project_context_cjs_1.requireProjectContext)(input.ctx, 'evaluateCheckPredicate');
    const ctx = input.ctx;
    const projectDir = ctx.projectRoot;
    const read = (0, gate_args_cjs_1.readGateArgs)('predicate', input.args);
    if ('failure' in read)
        return read;
    const predicateJson = (0, gate_args_cjs_1.lastValue)(read.flags, 'predicate');
    if (!predicateJson) {
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.SDK_MISSING_ARG, 'predicate requires --predicate <json> (the gate hook check.predicate object)');
    }
    let predicate;
    try {
        predicate = JSON.parse(predicateJson);
    }
    catch {
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.USAGE, 'predicate --predicate value must be valid JSON');
    }
    const rawPhaseDir = (0, gate_args_cjs_1.lastValue)(read.flags, 'phase-dir');
    let resolvedPhaseDir = rawPhaseDir;
    if (typeof rawPhaseDir === 'string' && rawPhaseDir !== '') {
        const resolved = (0, gate_phase_context_cjs_1.resolveContainedPath)(rawPhaseDir, ctx);
        if ((0, gate_verdict_cjs_1.isGateUsageFailure)(resolved))
            return resolved;
        resolvedPhaseDir = resolved;
    }
    const predicateCtx = {
        cwd: projectDir,
        phaseNumber: (0, gate_args_cjs_1.lastValue)(read.flags, 'phase-number'),
        phaseDir: resolvedPhaseDir,
        phaseReqIds: (0, gate_args_cjs_1.lastValue)(read.flags, 'phase-req-ids'),
    };
    let result;
    try {
        result = evaluatePredicate(predicate, predicateCtx, buildPredicateDeps());
    }
    catch (e) {
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.USAGE, `gate predicate evaluation failed: ${e.message}`);
    }
    return (0, gate_verdict_cjs_1.gateVerdict)(result.block ? 'block' : 'pass', result.block === true, { ...result });
}
