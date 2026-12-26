"use strict";
/**
 * `check verify-failure-directions` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet,
 * #3172): it returns a `GateResult`; the command router formats it. Imports no io module and
 * performs no direct console/stdout/stderr write (ESLint-enforced).
 *
 * Probes every `<automated>` verify command of a phase's scheduled plans, tracker-held tasks
 * included, for a stated `<fails_when>` failing direction — see `verify-command-grounding.cts` for
 * the recognizer contract. A plan or tracker task that could not be read makes the verdict
 * unreadable, unless a command already blocks (#7291).
 *
 * Argv after the verb: `<phase>`. When the phase is missing or cannot be resolved to a directory
 * the gate returns a non-throwing degraded payload (status/commands/counts zeroed, `readError`
 * populated) rather than a usage failure — the plan-checker parses this result and must be able to
 * tell "nothing to report" from "could not look".
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateVerifyFailureDirections = evaluateVerifyFailureDirections;
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_args_cjs_1 = require("./gate-args.cjs");
const gate_phase_context_cjs_1 = require("./gate-phase-context.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const verifyCommandGroundingMod = require("./verify-command-grounding.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7291: task-content-resolution.cjs is an export= CommonJS module
const taskContentResolutionMod = require("./task-content-resolution.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { probePhaseFailingDirections } = verifyCommandGroundingMod;
const { createTrackerResolver } = taskContentResolutionMod;
function evaluateVerifyFailureDirections(input) {
    (0, project_context_cjs_1.requireProjectContext)(input.ctx, 'evaluateVerifyFailureDirections');
    const ctx = input.ctx;
    const read = (0, gate_args_cjs_1.readGateArgs)('verify-failure-directions', input.args);
    if ('failure' in read)
        return read;
    const phase = read.words[0] ?? '';
    if (!phase) {
        return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)('verify-failure-directions requires a phase argument: check verify-failure-directions <phase>');
    }
    const located = (0, gate_phase_context_cjs_1.resolvePhaseDir)(ctx, phase);
    if (located.kind === 'unreadable') {
        return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)(`could not read the phase directory for phase ${phase}: ${located.reason}`);
    }
    if (located.kind === 'none') {
        return (0, gate_phase_context_cjs_1.unresolvableProbeVerdict)(`could not resolve phase directory for phase ${phase}`);
    }
    const probed = probePhaseFailingDirections({ phaseDir: located.value, tracker: createTrackerResolver(ctx) });
    const blocked = probed.counts.blocker > 0;
    // A probe that could not look (`unresolvable`) is `unreadable`: never a pass, exit UNAVAILABLE (#5170).
    if (!blocked && probed.status === 'unresolvable')
        return (0, gate_verdict_cjs_1.gateUnreadable)(false, { ...probed });
    return (0, gate_verdict_cjs_1.gateVerdict)(blocked ? 'block' : 'pass', blocked, { ...probed });
}
