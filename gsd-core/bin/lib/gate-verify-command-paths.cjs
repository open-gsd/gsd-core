"use strict";
/**
 * `check verify-command-paths` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet,
 * #2401): it returns a `GateResult`; the command router formats it. Imports no io module and
 * performs no direct console/stdout/stderr write (ESLint-enforced).
 *
 * Probes every `<automated>` verify command declared in a phase's `-PLAN.md` files against the
 * filesystem WITHOUT executing anything — see `verify-command-grounding.cts` for the recognizer
 * contract.
 *
 * Argv after the verb: `<phase>` | `--dir <plan-dir>`.
 *
 * `--dir` (#4767) names a directory holding `-PLAN.md` files directly, for plans that live outside
 * `.planning/phases/` (quick mode's `.planning/quick/<id>/`). It is resolved against the project
 * root AND CONTAINED WITHIN IT — an absolute or climbing `--dir` that lands outside the root is
 * `unresolvable`, never read — then probed exactly as a phase directory is; `projectRoot` stays the
 * project root in both forms. `--dir <value>` is the only accepted spelling: `--dir=<value>`
 * yields no `dir` flag and falls through to the no-argument arm, as does an empty value (both are
 * `partitionPredicateArgs` behaviour, inherited and unchanged).
 *
 * When the phase cannot be resolved (or `--dir` escapes the root, or neither is given) the gate
 * returns a non-throwing degraded payload (status/commands/counts zeroed, `readError` populated)
 * rather than a usage failure — the plan-checker parses this result and must be able to tell
 * "nothing to report" from "could not look", which a thrown error would collapse.
 *
 * Containment is decided on the resolved target (ADR-4650: the probe's reads follow symlinks).
 * RESIDUAL, stated rather than left to be rediscovered: this is check-then-use, so a symlink
 * planted at the resolved path BETWEEN the containment check and the reads inside the probe would
 * be followed. A link already in place when the command runs IS refused. Closing the window needs
 * O_NOFOLLOW/dirfd semantics inside the ADR-4650 predicate — a wider change than this gate.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateVerifyCommandPaths = evaluateVerifyCommandPaths;
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_args_cjs_1 = require("./gate-args.cjs");
const gate_phase_context_cjs_1 = require("./gate-phase-context.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const verifyCommandGroundingMod = require("./verify-command-grounding.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { probePhaseVerifyCommands } = verifyCommandGroundingMod;
function evaluateVerifyCommandPaths(input) {
    (0, project_context_cjs_1.requireProjectContext)(input.ctx, 'evaluateVerifyCommandPaths');
    const ctx = input.ctx;
    const projectDir = ctx.projectRoot;
    const { flags, positionals } = (0, gate_args_cjs_1.partitionPredicateArgs)(input.args);
    const dirFlag = typeof flags['dir'] === 'string' ? flags['dir'] : '';
    // First non-flag positional: `--raw` (valueless) lands in positionals too, and its position
    // relative to the phase argument is the caller's choice.
    const phase = positionals.find(p => !p.startsWith('--')) ?? '';
    if (!phase && !dirFlag) {
        return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)('verify-command-paths requires a phase argument or --dir: check verify-command-paths <phase> | --dir <plan-dir>');
    }
    let phaseDir = '';
    if (dirFlag) {
        // `--dir` is CALLER-SUPPLIED: contain it before it reaches the reads in the probe. Read the
        // value the predicate RETURNED; never re-derive the path. An escape degrades to the same
        // non-throwing payload the unresolvable-phase arm emits.
        const contained = (0, gate_phase_context_cjs_1.resolveContainedPath)(dirFlag, ctx);
        if ((0, gate_verdict_cjs_1.isGateUsageFailure)(contained)) {
            return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)(`--dir resolves outside the project root: ${dirFlag}`);
        }
        phaseDir = contained;
    }
    else {
        const located = (0, gate_phase_context_cjs_1.resolvePhaseDir)(ctx, phase);
        if (located.kind === 'unreadable') {
            return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)(`could not read the phase directory for phase ${phase}: ${located.reason}`);
        }
        if (located.kind === 'found')
            phaseDir = located.value;
    }
    if (!phaseDir) {
        return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)(`could not resolve phase directory for phase ${phase}`);
    }
    // #6045 (ADR-4908 section 4): the command executes in the worktree, so its targets are contained against `ctx.worktreeRoot`.
    const probed = probePhaseVerifyCommands({ phaseDir, projectRoot: projectDir, worktreeRoot: ctx.worktreeRoot });
    const blocked = probed.counts.blocker > 0;
    // A probe that could not look (`unresolvable`) is `unreadable`: never a pass, exit UNAVAILABLE (#5170).
    if (!blocked && probed.status === 'unresolvable')
        return (0, gate_verdict_cjs_1.gateUnreadable)(false, { ...probed });
    return (0, gate_verdict_cjs_1.gateVerdict)(blocked ? 'block' : 'pass', blocked, { ...probed });
}
