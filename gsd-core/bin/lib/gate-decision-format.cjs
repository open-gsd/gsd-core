"use strict";
/**
 * `check decision-format` — the write-time check that the decisions discuss-phase just wrote to
 * CONTEXT.md can be read (#4882), as a gate module (ADR-5057 §4): it returns a `GateResult`; the
 * command router formats it. It is stricter than the plan gate: a section with content and no
 * readable `D-NN` decision fails.
 *
 * Invocation, argv after the verb: `<context-path>` or `--context <path>` (the flag wins).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateDecisionFormat = evaluateDecisionFormat;
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_evidence_cjs_1 = require("./gate-evidence.cjs");
const gate_args_cjs_1 = require("./gate-args.cjs");
const gate_phase_context_cjs_1 = require("./gate-phase-context.cjs");
const gate_config_cjs_1 = require("./gate-config.cjs");
const decisions_cjs_1 = require("./decisions.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const EXPECTED_FORM = '- **D-NN:** text';
const LISTED_IN_MESSAGE = 20;
const SECTION_LENGTH = 80;
/** The one payload shape of every arm, in key order. */
function payload(passed, skipped, reason, message, facts = {}) {
    return {
        passed,
        skipped,
        reason,
        section: facts.section ?? null,
        expected: EXPECTED_FORM,
        lines: facts.lines ?? [],
        unreadable: facts.unreadable ?? [],
        message,
    };
}
const blocked = (reason, message, facts) => (0, gate_verdict_cjs_1.gateVerdict)('block', true, payload(false, false, reason, message, facts));
const unreadable = (readError) => (0, gate_verdict_cjs_1.gateUnreadable)(true, payload(false, false, 'unreadable evidence', `Decision format check could not read CONTEXT.md (${readError}).`));
/** A heading is file text: drop control and format characters, and cap its length. */
const sectionName = (section) => section === null ? null : Array.from(section.replace(/[\p{Cc}\p{Cf}]/gu, '')).slice(0, SECTION_LENGTH).join('');
/** At most {@link LISTED_IN_MESSAGE} items, then how many more there are. */
function listed(items) {
    const more = items.length - LISTED_IN_MESSAGE;
    return items.slice(0, LISTED_IN_MESSAGE).join(', ') + (more > 0 ? ` and ${more} more` : '');
}
function failureMessage(found, section) {
    const { hidingFence, loneTag, unreadableIds } = found;
    const where = section === null ? 'No decisions section was found.' : `Section checked: ${section}.`;
    // A line with a sentence of its own is not listed again.
    const lines = found.lines.filter((line) => line !== hidingFence && line !== loneTag);
    return `CONTEXT.md decisions need a format fix. ${where}`
        + (hidingFence === null ? '' : ` The text in the code fence opened on line ${hidingFence} is not read; close the fence where the code ends, and take any decisions out of it.`)
        + (loneTag === null ? '' : ` The decisions tag on line ${loneTag} is not part of a <decisions> … </decisions> pair; write it as one.`)
        + ` Write each decision as "${EXPECTED_FORM}".`
        + (lines.length > 0 ? ` Lines not read as a decision: ${listed(lines)}.` : '')
        + (unreadableIds.length > 0 ? ` Unreadable ids: ${listed(unreadableIds)}.` : '')
        + ' Items the user left open go under "### Claude\'s Discretion".';
}
function evaluateDecisionFormat(input) {
    (0, project_context_cjs_1.requireProjectContext)(input.ctx, 'evaluateDecisionFormat');
    const { ctx } = input;
    const argv = (0, gate_args_cjs_1.readGateArgs)('decision-format', input.args);
    if ('failure' in argv)
        return argv;
    // A `--context` without a value falls through to the word.
    const contextArg = (0, gate_args_cjs_1.lastValue)(argv.flags, 'context') ?? argv.words[0] ?? '';
    let contextPath = '';
    if (contextArg) {
        const resolved = (0, gate_phase_context_cjs_1.resolveContainedPath)(contextArg, ctx);
        if ((0, gate_verdict_cjs_1.isGateUsageFailure)(resolved))
            return resolved;
        contextPath = resolved;
    }
    if (!(0, gate_config_cjs_1.isDecisionCoverageGateEnabled)(ctx)) {
        return (0, gate_verdict_cjs_1.gateVerdict)('skip', false, payload(true, true, 'workflow.context_coverage_gate is false', 'Decision format check disabled by config.'));
    }
    if (!contextPath) {
        return blocked('missing context path argument', 'Decision format check called without a context path argument. Pass the CONTEXT.md path.');
    }
    // The caller has just written the file, so an absent one is an error, unlike in the plan gate.
    const missing = () => blocked('context file not found', `Decision format check: no file at "${contextArg}".`);
    const stat = (0, gate_evidence_cjs_1.statEvidence)(contextPath);
    if (stat.kind === 'none')
        return missing();
    if (stat.kind === 'unreadable')
        return unreadable(stat.reason);
    if (!stat.value.isFile()) {
        return blocked('context path is not a file', `Decision format check: "${contextArg}" is not a file.`);
    }
    const read = (0, gate_evidence_cjs_1.readTextEvidence)(contextPath);
    if (read.kind === 'none')
        return missing();
    if (read.kind === 'unreadable')
        return unreadable(read.reason);
    const found = (0, decisions_cjs_1.inspectDecisionFormat)(read.value);
    const section = sectionName(found.section);
    const facts = { section, lines: found.lines, unreadable: found.unreadableIds };
    if (found.outcome === 'could-not-parse')
        return blocked('could-not-parse', failureMessage(found, section), facts);
    if (found.hasContent && !found.hasDecision)
        return blocked('no decision ids', failureMessage(found, section), facts);
    return (0, gate_verdict_cjs_1.gateVerdict)('pass', false, payload(true, false, 'format ok', 'Decision format check passed.', { section }));
}
