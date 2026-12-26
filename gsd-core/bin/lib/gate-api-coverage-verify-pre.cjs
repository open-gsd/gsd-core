"use strict";
/**
 * `check api-coverage.verify-pre` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet):
 * it returns a `GateResult`; the command router formats it. Imports no io module and performs no
 * direct console/stdout/stderr write (ESLint-enforced).
 *
 * BLOCKING seal-time gate for the ai-integration capability (#1562). Enforces "Full API Coverage by
 * Default — Opt Out, Never Opt In." A phase that integrates an external API/SDK/service may not seal
 * until a COVERAGE.md matrix enumerates the surface and every non-integrated capability is an
 * explicit, reasoned opt-out.
 *
 * Contract (two touch points composed into one check):
 *   1. If COVERAGE.md exists in the phase dir → validate it (acceptance #2).
 *      Block on any validation error (empty matrix, OPT-OUT without reason,
 *      duplicate/empty capability).
 *   2. If COVERAGE.md is absent → run detectApiIntegration over the phase scope
 *      (PLAN.md body, then ROADMAP phase section as fallback). If a strong
 *      external-API-integration signal is detected → BLOCK ("integration
 *      detected without coverage matrix"). If no signal → PASS (treat as a
 *      non-API phase; acceptance #4 — low false positives).
 *
 * The detector is the FALLBACK for the "nobody decided / forgot the matrix" case; the primary path
 * is the plan:pre contribution prompting COVERAGE.md.
 *
 * Argv after the verb: `<phase-dir-or-token>`. Payload: the uniform gate contract
 * `{ block, passed, message, ...details }`.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.readPhaseScope = readPhaseScope;
exports.evaluateApiCoverageVerifyPre = evaluateApiCoverageVerifyPre;
const node_path_1 = __importDefault(require("node:path"));
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_args_cjs_1 = require("./gate-args.cjs");
const gate_evidence_cjs_1 = require("./gate-evidence.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningWorkspaceMod = require("./planning-workspace.cjs");
const { planningDir } = planningWorkspaceMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseLocatorMod = require("./phase-locator.cjs");
const { phaseDirectoryOptions, findPhaseInternal } = phaseLocatorMod;
const security_cjs_1 = require("./security.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const roadmapModule = require("./roadmap.cjs");
const { getRoadmapPhaseWithFallback } = roadmapModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const apiCoverageMod = require("./api-coverage.cjs");
const { detectApiIntegration, validateCoverageMatrix } = apiCoverageMod;
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planScanMod = require("./plan-scan.cjs");
const { scanPhasePlans } = planScanMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningScopeMod = require("./planning-scope.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { SCOPE } = planningScopeMod;
// NOTE: `fs` is used as a namespace object at call time (never destructured at load) so tests can
// monkeypatch its methods for failure injection.
function readPhaseScope(ctx, phaseDir, phaseNumber) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'readPhaseScope');
    const chunks = [];
    let readError = null;
    // A MISSING phase directory is fine (no plans yet → fall through to the
    // roadmap). Checked up front (rather than via a readdirSync catch) because
    // #3183 (lint-plan-count-drift) now sources the plan-file list from the
    // single owner (scanPhasePlans) instead of a local `-PLAN\.md$` readdirSync
    // filter — picks up bare PLAN.md and nested plans/, and excludes
    // superseded plans, none of which the prior root-only exact-suffix filter
    // did.
    // `fs.existsSync` answered `false` for an EACCES on a parent, skipping plans the gate never saw and
    // letting detection run over a roadmap fallback; the stat keeps that case an unreadable scope (#5170).
    const phaseDirStat = (0, gate_evidence_cjs_1.statEvidence)(phaseDir);
    if (phaseDirStat.kind === 'unreadable') {
        return {
            text: '',
            readError: `could not read the phase directory: ${phaseDirStat.reason}`,
        };
    }
    if (phaseDirStat.kind === 'found') {
        const scan = scanPhasePlans(phaseDir);
        if (scan.scope !== SCOPE.COMPLETE) {
            // Directory exists but scanPhasePlans could not see all of it: its own readdirSync(phaseDir)
            // failed (UNREADABLE) or the nested plans/ directory exists and could not be read
            // (TRUNCATED). Only COMPLETE is a real answer; a short plan set is never evidence of "no
            // plans" (#2365 review, #5170), so the gate must not pass over it.
            return {
                text: '',
                readError: `could not read the phase directory: scanPhasePlans reported scope ${scan.scope.toUpperCase()}`,
            };
        }
        const plans = [...scan.planFiles].sort();
        for (const p of plans) {
            const plan = (0, gate_evidence_cjs_1.readTextEvidence)(node_path_1.default.join(phaseDir, p));
            if (plan.kind === 'found') {
                chunks.push(plan.value);
            }
            else if (!readError) {
                // A plan file the scan listed that cannot be read (or vanished since) — record it and keep
                // reading the rest so the message names the first failure.
                readError = `could not read ${p}: ${plan.kind === 'unreadable' ? plan.reason : 'it disappeared since the scan'}`;
            }
        }
    }
    if (readError)
        return { text: chunks.join('\n\n'), readError };
    if (chunks.join('').trim().length > 0)
        return { text: chunks.join('\n\n'), readError: null };
    // Fallback: ONLY this phase's ROADMAP section (not the whole file, which
    // would pollute detection with sibling-phase prose). A MISSING roadmap/section
    // is non-fatal; a roadmap that exists but cannot be read is a real failure.
    if (phaseNumber) {
        try {
            const section = getRoadmapPhaseWithFallback(ctx, phaseNumber);
            if (section)
                return { text: section, readError: null };
        }
        catch (err) {
            // An absent roadmap/section is "not there yet"; any other failure is a real read failure.
            if ((0, gate_evidence_cjs_1.evidenceFromError)(err, 'ROADMAP.md').kind === 'unreadable') {
                return {
                    text: '',
                    readError: `could not read the roadmap fallback: ${err instanceof Error ? err.message : String(err)}`,
                };
            }
        }
    }
    return { text: '', readError: null };
}
function evaluateApiCoverageVerifyPre(input) {
    (0, project_context_cjs_1.requireProjectContext)(input.ctx, 'evaluateApiCoverageVerifyPre');
    const ctx = input.ctx;
    const projectDir = ctx.projectRoot;
    const read = (0, gate_args_cjs_1.readGateArgs)('api-coverage-verify-pre', input.args);
    if ('failure' in read)
        return read;
    const phaseArg = read.words[0] ?? '';
    if (!phaseArg) {
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.SDK_MISSING_ARG, 'api-coverage.verify-pre requires a phase argument: check api-coverage.verify-pre <phase-dir-or-token>');
    }
    const pDir = planningDir(ctx);
    const phasesRoot = node_path_1.default.join(pDir, 'phases');
    // SECURITY (path traversal): the phase argument is taken ONLY as a phase
    // token — its basename — and resolved by findPhaseInternal strictly under
    // .planning/phases/ (or a milestone archive). The raw arg is never used as a
    // path, so `..`, absolute paths, and arbitrary directories cannot reach a
    // file read. Mirrors the schema-drift gate's (gate-schema-drift.cts) token-match approach.
    let token = (0, shell_command_projection_cjs_1.posixNormalize)(phaseArg).split('/').filter(Boolean).pop() || '';
    // A token like ".." or "." carries no phase identity → unresolvable.
    if (token === '.' || token === '..')
        token = '';
    // Not a GSD project (no phases tree at all) → fail-open: nothing to gate. Only an ABSENT tree
    // (`none`) is that answer; one that exists but cannot be examined (an EACCES on a parent) is
    // `unreadable` — `fs.existsSync` said `false` for it and certified "not a GSD project" (#5170).
    const phasesRootStat = (0, gate_evidence_cjs_1.statEvidence)(phasesRoot);
    if (phasesRootStat.kind === 'unreadable') {
        return (0, gate_verdict_cjs_1.gateUnreadable)(true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: false,
            read_error: phasesRootStat.reason,
            message: `api-coverage: could not examine .planning/phases (${phasesRootStat.reason}) — ` +
                'refusing to treat an unreadable phases tree as "not a GSD project". ' +
                'Fix the directory permissions before sealing.',
        });
    }
    if (phasesRootStat.kind === 'none') {
        return (0, gate_verdict_cjs_1.gateVerdict)('pass', false, {
            block: false,
            passed: true,
            coverage_present: false,
            detected: false,
            message: 'api-coverage: no .planning/phases directory; gate skipped (not a GSD project layout)',
        });
    }
    // Resolve the phase dir under the contained phases root.
    let resolvedDir = null;
    let phaseNumber = '';
    if (token) {
        const rootCtx = ctx;
        const found = findPhaseInternal(rootCtx, token, undefined, phaseDirectoryOptions(rootCtx));
        if (found && found.directory) {
            // findPhaseInternal's `directory` is relative to the project root; anchor it to `projectDir`
            // (not the process cwd) so the gate reads the same files in-process as it does from the CLI.
            resolvedDir = node_path_1.default.resolve(projectDir, found.directory);
            phaseNumber = found.phase_number || '';
        }
    }
    if (!resolvedDir) {
        // The phases tree EXISTS but THIS phase could not be resolved. For a
        // BLOCKING gate, fail-closed: a missing phase dir must not silently bypass
        // the coverage requirement. (Distinguished from "no .planning at all"
        // above, which is a genuine non-GSD-project → pass.)
        return (0, gate_verdict_cjs_1.gateVerdict)('block', true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: false,
            phase_lookup_failed: true,
            message: `api-coverage: could not resolve phase "${phaseArg}" under .planning/phases/. ` +
                'Resolve the phase directory (or produce COVERAGE.md) before sealing.',
        });
    }
    // Defense-in-depth: the resolved dir must be inside the phases root (or a
    // milestone archive under .planning/milestones).
    const milestonesRoot = node_path_1.default.join(pDir, 'milestones');
    // Lexical containment (ADR-4650): resolvedDir is a directory path, not read
    // through here — mirrors the prior path.resolve(root, candidate)-based check
    // without introducing a filesystem/realpath dependency this defense-in-depth
    // recheck never had.
    if ((0, security_cjs_1.tryWithinRootLexical)(resolvedDir, phasesRoot) === null &&
        (0, security_cjs_1.tryWithinRootLexical)(resolvedDir, milestonesRoot) === null) {
        return (0, gate_verdict_cjs_1.gateVerdict)('block', true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: false,
            message: 'api-coverage: resolved phase dir escapes .planning/ — refusing to evaluate',
        });
    }
    // (1) locate COVERAGE.md — prefer the exact name, then a single *-COVERAGE.md.
    let coverageFile = '';
    let suffixed = [];
    // #5170 (ADR-5057 §4): a phase directory that EXISTS but cannot be listed is `unreadable` —
    // a COVERAGE.md may be in it — and never falls through to the detector, whose pass would be
    // certified from a directory the gate never saw. An ABSENT directory (`none`) has no matrix and
    // proceeds to detection, as before. The blocking policy is unchanged (fail-closed).
    const listing = (0, gate_evidence_cjs_1.readDirEntriesEvidence)(resolvedDir);
    if (listing.kind === 'unreadable') {
        return (0, gate_verdict_cjs_1.gateUnreadable)(true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: false,
            read_error: listing.reason,
            message: `api-coverage: could not read the phase directory (${listing.reason}) — ` +
                'refusing to certify the coverage matrix from a directory that could not be listed. ' +
                'Fix the directory permissions before sealing.',
        });
    }
    if (listing.kind === 'found') {
        const files = listing.value.filter((e) => e.isFile()).map((e) => e.name);
        const exact = files.find((f) => /^COVERAGE\.md$/i.test(f));
        if (exact) {
            coverageFile = exact;
        }
        else {
            suffixed = files.filter((f) => /-COVERAGE\.md$/i.test(f)).sort();
            if (suffixed.length === 1)
                coverageFile = suffixed[0];
        }
    }
    if (coverageFile) {
        const matrix = (0, gate_evidence_cjs_1.readTextEvidence)(node_path_1.default.join(resolvedDir, coverageFile));
        if (matrix.kind !== 'found') {
            // COVERAGE.md exists but is unreadable (EACCES/EIO/encoding), or vanished between the
            // listing and the read. Fail-closed (policy unchanged) and `unreadable` (outcome).
            return (0, gate_verdict_cjs_1.gateUnreadable)(true, {
                block: true,
                passed: false,
                coverage_present: true,
                message: `api-coverage: COVERAGE.md exists but is unreadable — fix file permissions/encoding before sealing`,
            });
        }
        const matrixText = matrix.value;
        const v = validateCoverageMatrix(matrixText);
        if (v.valid) {
            if (v.none_declared) {
                // The declaration is the human override for the detector — it PASSES
                // even when detection fires (that is acceptance #5's point: the
                // detector is fallible and the declaration is the reasoned overrule).
                // But a contradiction must be VISIBLE, not silent: re-run detection
                // over the phase scope and surface any signals it still finds
                // (#2365 review S-1).
                const declScope = readPhaseScope(ctx, resolvedDir, phaseNumber);
                const declDetection = detectApiIntegration(declScope.text);
                const declSignals = declDetection.signals.map((s) => ({ verb: s.verb, noun: s.noun }));
                // The declaration legitimately wins even over a read error (it is the
                // human overrule), but if scope was incomplete we say so — the contract
                // is that contradictions stay visible, not silent (#2365 review).
                const baseMsg = declDetection.detected
                    ? `api-coverage: COVERAGE.md declares no external API integration, overriding ${declSignals.length} detected signal(s) — confirm the declaration is accurate`
                    : 'api-coverage: COVERAGE.md declares no external API integration — matrix not required';
                return (0, gate_verdict_cjs_1.gateVerdict)('pass', false, {
                    block: false,
                    passed: true,
                    coverage_present: true,
                    matrix: coverageFile,
                    counts: v.counts,
                    none_declared: true,
                    detected: declDetection.detected,
                    ...(declDetection.detected ? { signals: declSignals } : {}),
                    ...(declScope.readError ? { scope_read_error: declScope.readError } : {}),
                    message: declScope.readError
                        ? `${baseMsg} (note: phase scope was incompletely read — ${declScope.readError})`
                        : baseMsg,
                });
            }
            return (0, gate_verdict_cjs_1.gateVerdict)('pass', false, {
                block: false,
                passed: true,
                coverage_present: true,
                matrix: coverageFile,
                counts: v.counts,
                message: `api-coverage: matrix present (${v.counts.surface} capabilities, ${v.counts.optout} opt-out)`,
            });
        }
        // Fixed-template message (no raw cell content echoed into the LLM-facing
        // message). The structured `errors` array is safe (row-indexed, no cell
        // values) and travels as data for tooling that wants detail.
        return (0, gate_verdict_cjs_1.gateVerdict)('block', true, {
            block: true,
            passed: false,
            coverage_present: true,
            matrix: coverageFile,
            error_count: v.errors.length,
            errors: v.errors,
            message: `api-coverage: COVERAGE.md has ${v.errors.length} problem(s) — fix the matrix (every capability INTEGRATE or OPT-OUT with a reason) before sealing`,
        });
    }
    if (suffixed.length > 1) {
        return (0, gate_verdict_cjs_1.gateVerdict)('block', true, {
            block: true,
            passed: false,
            coverage_present: false,
            message: `api-coverage: multiple *-COVERAGE.md files found (${suffixed.length}) — consolidate into one COVERAGE.md before sealing`,
        });
    }
    // (2) no matrix — detect whether this phase integrates an external API.
    const scope = readPhaseScope(ctx, resolvedDir, phaseNumber);
    if (scope.readError) {
        // Fail-closed: an unreadable plan could be the one describing the
        // integration, so we cannot certify "no integration" — block and surface it. The blocking
        // policy is unchanged; the outcome is `unreadable` (exit UNAVAILABLE, #5170).
        return (0, gate_verdict_cjs_1.gateUnreadable)(true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: false,
            message: `api-coverage: could not read the phase scope (${scope.readError}); ` +
                'refusing to certify no external-API integration from incomplete scope. ' +
                'Fix the unreadable plan file, or add a COVERAGE.md declaration.',
        });
    }
    // An EMPTY scope is not a negative verdict. This gate's neighbouring arms
    // already fail closed (unresolvable phase → block; unreadable plan → block),
    // but a phase with no plan body AND no roadmap section fell through to
    // detection over zero bytes and CERTIFIED "no external-API integration" —
    // clearing a blocking seal gate on a probe that examined nothing
    // (ADR-3889 failure class (c), #3909). The discriminator is BYTES EXAMINED,
    // never SIGNALS FOUND: a phase with real plans and no API vocabulary still
    // reaches the pass below unchanged.
    if (scope.text.trim() === '') {
        return (0, gate_verdict_cjs_1.gateVerdict)('block', true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: false,
            scope_unavailable: true,
            message: 'api-coverage: the phase scope is empty — no plan body and no roadmap section were ' +
                'found, so nothing was examined. Refusing to certify no external-API integration ' +
                'from an unestablished scope. Add the phase plan, or add a COVERAGE.md declaration.',
        });
    }
    const detection = detectApiIntegration(scope.text);
    if (detection.detected) {
        // Surface only verb/noun (typed, bounded) — NOT raw prose snippets — so the
        // gate output cannot relay injected PLAN.md instructions to the orchestrator.
        const signals = detection.signals.map((s) => ({ verb: s.verb, noun: s.noun }));
        return (0, gate_verdict_cjs_1.gateVerdict)('block', true, {
            block: true,
            passed: false,
            coverage_present: false,
            detected: true,
            signals,
            message: 'api-coverage: external-API integration detected without a coverage matrix. ' +
                'Produce COVERAGE.md enumerating the API surface (every capability INTEGRATE or ' +
                'OPT-OUT with a reason) before sealing. Full coverage is the default.',
        });
    }
    return (0, gate_verdict_cjs_1.gateVerdict)('pass', false, {
        block: false,
        passed: true,
        coverage_present: false,
        detected: false,
        message: 'api-coverage: no external-API integration detected; coverage matrix not required',
    });
}
