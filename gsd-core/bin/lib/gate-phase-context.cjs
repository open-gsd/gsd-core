"use strict";
/**
 * Gate phase context — path/phase resolution shared by the gate modules (#5139, epic #5056,
 * ADR-5057 §4 first bullet, design D3).
 *
 * Owns the containment helper (a caller-supplied path argument is resolved against the project
 * directory and must stay inside it; it RETURNS a `GateUsageFailure` on an escape — a gate module
 * never calls `error()` — and the router turns that failure into the same `error(message,
 * 'usage')` the pre-move router raised), the phase-directory / ROADMAP lookups and the degraded
 * verdict of the two verify probes.
 *
 * Every lookup answers with typed evidence (#5170, ADR-5057 §4): an absent thing is `none`, a thing
 * that exists but could not be read is `unreadable`, and nothing here collapses either into `''`.
 * The tolerant `readIfExists` reader is deleted; a gate reads through `gate-evidence.cts`.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveContainedPath = resolveContainedPath;
exports.unresolvableProbeVerdict = unresolvableProbeVerdict;
exports.resolvePhaseDir = resolvePhaseDir;
exports.resolvePhaseDirByToken = resolvePhaseDirByToken;
exports.findUiSpecInDir = findUiSpecInDir;
exports.locateUiSpec = locateUiSpec;
exports.lookupRoadmapPhase = lookupRoadmapPhase;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const security_cjs_1 = require("./security.cjs");
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_evidence_cjs_1 = require("./gate-evidence.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningWorkspaceMod = require("./planning-workspace.cjs");
const { planningDir, planningRoot } = planningWorkspaceMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseLocatorMod = require("./phase-locator.cjs");
const { phaseDirectoryOptions, findPhaseInternal, resolvePhaseDirectoryLookup, matchPhaseDirsForLookup } = phaseLocatorMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const roadmapModule = require("./roadmap.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { getRoadmapPhaseWithFallback } = roadmapModule;
/**
 * Resolve a caller-supplied path (absolute, or relative to `projectDir`) and require the result to
 * stay inside `projectDir` or inside the realpath of the project's OWN `.planning` (#5474: it may be
 * a symlink to an out-of-repo store, so its phases realpath outside `projectDir`; ADR-5057 "Two
 * containment roots"). Both decisions go through `tryWithinRoot` (realpath containment, ADR-4650);
 * a symlink inside the store that leaves it, `..` traversal and a name-prefix sibling of the store
 * still fail both. Returns the contained path the predicate produced, or a `GateUsageFailure`
 * (`usage`, `path escapes its allowed directory: <arg>`).
 *
 * Trust assumption: the `.planning` link is trusted like the rest of the project tree. Whatever it
 * resolves to becomes a containment root, so a `.planning` linked to a broad directory (a home
 * directory, `/etc`) makes every path under that directory contained. This is accepted by design
 * (#5474 scope): the link is part of the checkout the user chose to run gates on, and the gates
 * read paths, they do not grant access the user's own shell lacks. Only the project's own
 * `.planning` is honoured; any other symlink target is still refused.
 */
function resolveContainedPath(inputPath, ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolveContainedPath');
    const projectDir = ctx.projectRoot;
    const candidate = node_path_1.default.isAbsolute(inputPath) ? inputPath : node_path_1.default.join(projectDir, inputPath);
    const contained = (0, security_cjs_1.tryWithinRoot)(candidate, projectDir, security_cjs_1.PathAcceptance.AbsoluteInsideRoot) ??
        (0, security_cjs_1.tryWithinRoot)(candidate, planningRoot(ctx), security_cjs_1.PathAcceptance.AbsoluteInsideRoot);
    if (contained === null) {
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.USAGE, `path escapes its allowed directory: ${inputPath}`);
    }
    return contained;
}
/**
 * The verdict of the two verify probes (`verify-command-paths`, `verify-failure-directions`) when
 * they cannot look: status/commands/counts zeroed, `readError` naming why. The payload is what the
 * plan-checker parses and must tell "nothing to report" from "could not look" by; the OUTCOME is
 * `unreadable` (#5170), so the exit status is `UNAVAILABLE` — "could not look" is never a pass and
 * never exit 0. `block` stays false (the probe's documented policy is unchanged).
 */
function unresolvableProbeVerdict(readError) {
    return (0, gate_verdict_cjs_1.gateUnreadable)(false, {
        status: 'unresolvable',
        commands: [],
        counts: { blocker: 0, warning: 0, total: 0 },
        readError,
    });
}
/**
 * Resolve a phase argument to an absolute phase directory. The ONE owner of what three gates
 * (`ui-plan-gate`, `ui-safety-gate`, `tdd-review-checkpoint`) and the two verify probes each
 * inlined before #5139. `found` is the absolute directory; `none` is "no such phase"; `unreadable`
 * is a locator that failed while looking (a gate must not read that as "no phase").
 */
function resolvePhaseDir(ctx, phase) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolvePhaseDir');
    const projectDir = ctx.projectRoot;
    let result;
    try {
        result = findPhaseInternal(ctx, phase, undefined, phaseDirectoryOptions(ctx));
    }
    catch (err) {
        return (0, gate_evidence_cjs_1.evidenceFromError)(err, `phase ${phase}`);
    }
    if (result && typeof result === 'object') {
        // findPhaseInternal returns { directory: '<relative-posix-path>', ... }
        // directory is relative to cwd — resolve it to absolute.
        const relDir = typeof result['directory'] === 'string' ? result['directory'] : '';
        if (relDir)
            return (0, gate_evidence_cjs_1.evidenceFound)(node_path_1.default.resolve(projectDir, relDir));
    }
    else if (typeof result === 'string' && result !== '') {
        return (0, gate_evidence_cjs_1.evidenceFound)(result);
    }
    return (0, gate_evidence_cjs_1.evidenceNone)();
}
/**
 * Resolve a phase argument to its directory DIRECTLY under a given `phasesDir`, for the two drift
 * gates (schema-drift, context-drift; #1571, #2528, #5219).
 *
 * It is NOT `resolvePhaseDir`: that one asks the phase locator (`findPhaseInternal`), which looks
 * through the current milestone's phases AND the milestone archives and reads the active workstream.
 * The drift gates are handed ONE phases directory and must look nowhere else, and they resolve
 * through the canonical phase-directory matcher (`matchPhaseDirs`, never a naive substring test: a
 * bare `.includes(phaseArg)` lets a non-existent phase match a different phase whose directory merely
 * contains the token, e.g. "1" matching "11-expansion"), then fall back to an exact directory name
 * contained in `phasesDir` (a name escaping it resolves to nothing). Folding it into
 * `resolvePhaseDir` would widen what those gates inspect, so the two stay apart and each states its
 * scope. Throws when `phasesDir` cannot be listed; both callers sit inside their non-blocking catch.
 */
function resolvePhaseDirByToken(ctx, phasesDir, phaseArg, directoryContext) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolvePhaseDirByToken');
    const dirCtx = directoryContext ?? phaseDirectoryOptions(ctx);
    const lookup = resolvePhaseDirectoryLookup(ctx, phaseArg, undefined, dirCtx);
    const dirEntries = node_fs_1.default.readdirSync(phasesDir, { withFileTypes: true });
    const dirNames = dirEntries.filter((e) => e.isDirectory()).map((e) => e.name);
    // #4304: both drift gates resolve a directory in the current checkout.
    // Bracket is the only opt-in grammar; all other conventions remain legacy.
    const matched = matchPhaseDirsForLookup(dirNames, lookup, undefined, dirCtx).matches[0];
    if (matched)
        return node_path_1.default.join(phasesDir, matched);
    const contained = (0, security_cjs_1.tryWithinRoot)(phaseArg, phasesDir);
    if (contained !== null && (0, gate_evidence_cjs_1.statEvidence)(contained).kind === 'found')
        return contained;
    return null;
}
/** The `*-UI-SPEC.md` inside `phaseDir` (absolute path): `none` when the directory or the spec is absent. */
function findUiSpecInDir(phaseDir) {
    const entries = (0, gate_evidence_cjs_1.readDirEvidence)(phaseDir);
    if (entries.kind !== 'found')
        return entries;
    const found = entries.value.find((f) => /-UI-SPEC\.md$/.test(f));
    return found ? (0, gate_evidence_cjs_1.evidenceFound)(node_path_1.default.join(phaseDir, found)) : (0, gate_evidence_cjs_1.evidenceNone)();
}
/**
 * The phase's `*-UI-SPEC.md`: `found` (absolute path), `none` (no phase directory, or no spec in
 * it), or `unreadable` (the phase lookup or the directory read failed — the spec may exist).
 */
function locateUiSpec(ctx, phase) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'locateUiSpec');
    const phaseDir = resolvePhaseDir(ctx, phase);
    if (phaseDir.kind !== 'found')
        return phaseDir;
    return findUiSpecInDir(phaseDir.value);
}
/**
 * The ROADMAP phase section for `phase`, through the same two-pass lookup as `roadmap.get-phase`
 * (current milestone, then the full roadmap). A missing ROADMAP.md means "no roadmap, cannot be
 * frontend" (`phaseLookupFailed` stays false); a present ROADMAP.md without the phase sets it. A
 * lookup that FAILED (the reader threw, or ROADMAP.md exists but cannot be read) carries `readError`
 * — "could not look" — instead of reading as an empty, non-frontend roadmap. Shared by
 * `ui-plan-gate` and `ui-safety-gate`.
 */
function lookupRoadmapPhase(ctx, phase) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'lookupRoadmapPhase');
    let section;
    try {
        section = getRoadmapPhaseWithFallback(ctx, phase);
    }
    catch (err) {
        const failure = (0, gate_evidence_cjs_1.evidenceFromError)(err, 'ROADMAP.md');
        if (failure.kind === 'unreadable') {
            return { phaseSection: '', phaseLookupFailed: false, readError: failure.reason };
        }
        return { phaseSection: '', phaseLookupFailed: false };
    }
    if (section !== null)
        return { phaseSection: section, phaseLookupFailed: false };
    // Distinguish: ROADMAP.md missing (no-roadmap project) vs phase not found in ROADMAP.
    const roadmap = (0, gate_evidence_cjs_1.readTextEvidence)(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md'));
    if (roadmap.kind === 'unreadable') {
        return { phaseSection: '', phaseLookupFailed: false, readError: roadmap.reason };
    }
    return { phaseSection: '', phaseLookupFailed: roadmap.kind === 'found' };
}
