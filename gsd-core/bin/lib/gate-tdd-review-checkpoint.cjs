"use strict";
/**
 * `check tdd-review-checkpoint` as a gate module (#5139, epic #5056, ADR-5057 §4 first bullet): it
 * returns a `GateResult`; the command router formats it. Imports no io module and performs no
 * direct console/stdout/stderr write (ESLint-enforced).
 *
 * End-of-phase advisory check: scans `type: tdd` plans for RED/GREEN/REFACTOR gate-sequence
 * compliance (`test(<plan>):` / `feat(<plan>):` or `fix(<plan>):` / `refactor(<plan>):` commits) and builds a review
 * table. The review is advisory: `passed` is true on every verdict but `unreadable`, and `block` is
 * `violations > 0` so the host loop can read one uniform field.
 *
 * `type: tdd` is detected by the Frontmatter Module's `frontmatterKeyHasValue` (the old
 * `^type:\s*tdd\s*$` multiline test over the fence owner's block, key and value escaped).
 *
 * A plan's commits come from the evaluation-scope resolver (#5164, ADR-5057 §4): the commits
 * reachable from HEAD whose SUBJECT is `<type>(<phase>-<plan>):`, anchored and zero-padding
 * tolerant. An id the resolver does not look up (`invalid-plan-id`) has no commits. A lookup
 * that failed (a git timeout, a missing git, no repository, a repository without a commit) is not
 * "no commits": the review is `unreadable` and names it (#7317).
 *
 * Cross-plan GREEN (#4867): a gap closure is planned as a RED-only probe plan plus the plan that
 * `depends_on` it and carries the fix. A `type: tdd` plan with its own RED but no GREEN is credited
 * with a `feat(...)` or `fix(...)` commit under any plan that lists it in `depends_on`, directly or through a
 * chain; the row carries `greenFrom` and the report names the supplier. Its own RED is still
 * required, and a plan nothing depends on is scored on its own commits alone.
 *
 * Argv after the verb: `<phase>` (a number; an unresolvable phase reports zero plans).
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TDD_ROW_REASON = void 0;
exports.evaluateTddReviewCheckpoint = evaluateTddReviewCheckpoint;
const node_path_1 = __importDefault(require("node:path"));
const gate_verdict_cjs_1 = require("./gate-verdict.cjs");
const gate_args_cjs_1 = require("./gate-args.cjs");
const gate_phase_context_cjs_1 = require("./gate-phase-context.cjs");
const gate_evidence_cjs_1 = require("./gate-evidence.cjs");
const gate_evaluation_scope_cjs_1 = require("./gate-evaluation-scope.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const frontmatterMod = require("./frontmatter.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { frontmatterKeyHasValue, extractFrontmatter, rawFrontmatterMapping } = frontmatterMod;
exports.TDD_ROW_REASON = {
    GREEN_BEFORE_RED: 'green_before_red',
};
/**
 * True when the plan's frontmatter declares `type: tdd` (CRLF included, #2449). The block is the
 * one fence owner's, read as RAW text — not through the YAML parser — so a block the parser refuses
 * (a `--- x` line before `type:`) still classifies, exactly as under the old `^type:\s*tdd\s*$`
 * multiline regex, whose edge behaviour (a duplicate `type:` key, a value on the next line,
 * `type : tdd` NOT matching, `type: "tdd"` / `type: tdd # note` NOT matching) is preserved.
 */
function isTddPlan(content) {
    return frontmatterKeyHasValue(content, 'type', 'tdd');
}
/** A `depends_on` token as a plan id: `01.1-20`, `01.1-20-PLAN` and `01.1-20-PLAN.md` all name plan `01.1-20`. */
function toPlanId(token) {
    return token.trim().replace(/-PLAN(?:\.md)?$/i, '');
}
/**
 * The plan ids a plan lists in `depends_on` (#4867). A plan whose frontmatter does not parse, or has
 * no `depends_on`, depends on nothing: the pairing below only ever ADDS credit, so an unreadable
 * link can never turn a failing plan into a passing one.
 */
function dependsOnOf(content) {
    // `extractFrontmatter` does not throw: an unparseable block is an empty result, so `depends_on` is absent.
    const value = extractFrontmatter(content)['depends_on'];
    const tokens = Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.split(',') : [];
    return tokens.map(toPlanId).filter((id) => id !== '');
}
/** Every plan that depends on `planId`, directly or through a chain (#4867); a cycle is walked once. */
function transitiveDependents(planId, dependents) {
    const seen = new Set();
    const queue = [planId];
    while (queue.length > 0) {
        for (const next of dependents.get(queue.shift()) ?? []) {
            if (next !== planId && !seen.has(next)) {
                seen.add(next);
                queue.push(next);
            }
        }
    }
    return [...seen].sort();
}
/**
 * The plan's own commits (`test`, `feat`, `refactor`, …) — those that touched at least one path
 * (`pathspecs: ['.']`, as the old `git log -- .` lookup did) — with the sha the ordering check needs.
 * An unresolvable scope is `unreadable` with its reason, so the caller cannot take "could not look"
 * for "no commits" (#7317). Only `invalid-plan-id` is an answer: an id the resolver does not look up.
 */
function planCommits(ctx, planId) {
    const scope = (0, gate_evaluation_scope_cjs_1.resolveEvaluationScope)(ctx, { kind: 'plan', planId }, { pathspecs: ['.'], commitsOnly: true });
    if (scope.status === 'unresolvable' && scope.reason !== 'invalid-plan-id') {
        return { kind: 'unreadable', reason: scope.reason ?? 'unresolvable' };
    }
    const commits = [];
    for (const commit of scope.commits) {
        const kind = /^([a-z]+)\(/.exec(commit.subject)?.[1];
        if (kind)
            commits.push({ sha: commit.sha, kind });
    }
    return (0, gate_evidence_cjs_1.evidenceFound)(commits);
}
const shasOfKind = (commits, kind) => commits.filter((c) => c.kind === kind).map((c) => c.sha);
/**
 * Whether some GREEN descends from some RED (#5275). Decided by ancestry only — never log position or
 * commit date — so a history merged from worktree branches is judged by what each commit descends from.
 * `true` as soon as one pair is in order; `null` when git could not answer for a pair and none was
 * in order (an environment fault is not a violation, so the caller keeps the credit); else `false`.
 */
function greenFollowsRed(ctx, reds, greens) {
    let unanswered = false;
    for (const red of reds) {
        for (const green of greens) {
            const redIsAncestor = (0, gate_evaluation_scope_cjs_1.commitIsAncestor)(ctx, red, green);
            if (redIsAncestor === true)
                return true;
            if (redIsAncestor === null)
                unanswered = true;
        }
    }
    return unanswered ? null : false;
}
/** GREEN is a `feat` or a `fix` commit (#5274); `refactor`/`chore`/`docs` never satisfy it. */
const GREEN_KINDS = ['feat', 'fix'];
const greenShas = (commits) => commits.filter((c) => GREEN_KINDS.includes(c.kind)).map((c) => c.sha);
/**
 * The verdict when the review could not read a plan, the phase directory, the deviation record or a
 * plan's commits. Advisory policy is
 * unchanged (`block: false`); the outcome is `unreadable` (exit UNAVAILABLE) and `passed` is false
 * because nothing was certified.
 */
function unreadableReview(phase, tddPlans, unreadable) {
    const names = unreadable.map((u) => `${(0, gate_evaluation_scope_cjs_1.toMessageText)(u.source)} (${(0, gate_evaluation_scope_cjs_1.toMessageText)(u.reason)})`).join(', ');
    return (0, gate_verdict_cjs_1.gateUnreadable)(false, {
        block: false,
        passed: false,
        tddPlans,
        violations: 0,
        table: '',
        rows: [],
        unreadable,
        message: `TDD review could not read: ${names}. Phase ${phase} was not reviewed.`,
    });
}
/** The review of `phase` ends at the first commit lookup that failed: every further one can wait as long again. */
function unreadableCommits(phase, tddPlans, planId, reason) {
    return unreadableReview(phase, tddPlans, [{ source: `commits of plan ${planId}`, reason }]);
}
function evaluateTddReviewCheckpoint(input) {
    (0, project_context_cjs_1.requireProjectContext)(input.ctx, 'evaluateTddReviewCheckpoint');
    const ctx = input.ctx;
    const read = (0, gate_args_cjs_1.readGateArgs)('tdd-review-checkpoint', input.args);
    if ('failure' in read)
        return read;
    const phase = read.words[0] ?? '';
    if (!phase) {
        return (0, gate_verdict_cjs_1.gateUsageFailure)(gate_verdict_cjs_1.GATE_FAILURE_CODE.SDK_MISSING_ARG, 'tdd.review-checkpoint requires a phase argument: check tdd.review-checkpoint <phase>');
    }
    // #5170 (ADR-5057 §4): an ABSENT phase directory is `none` (no plans, the skip below); anything
    // that exists but cannot be read is `unreadable` and the verdict says so — an unreadable plan is
    // never "not a TDD plan".
    const located = (0, gate_phase_context_cjs_1.resolvePhaseDir)(ctx, phase);
    if (located.kind === 'unreadable') {
        return unreadableReview(phase, 0, [{ source: `phase ${phase}`, reason: located.reason }]);
    }
    const phaseDir = located.kind === 'found' ? located.value : '';
    // Find all PLAN.md files with type: tdd in frontmatter
    const tddPlanFiles = [];
    // #4867: plan id -> the plans that list it in `depends_on`, over EVERY plan of the phase (a
    // dependent GREEN plan is usually `type: execute`, not `tdd`).
    const dependents = new Map();
    const unreadable = [];
    if (phaseDir) {
        const entries = (0, gate_evidence_cjs_1.readDirEvidence)(phaseDir);
        if (entries.kind === 'unreadable') {
            unreadable.push({ source: phaseDir, reason: entries.reason });
        }
        else if (entries.kind === 'found') {
            // #3183: canonical plan set (root+nested, superseded-excluded) from the single owner. A scan
            // that did not see every plan (an unreadable nested plans/) is `unreadable`, never a short list.
            const planSet = (0, gate_evidence_cjs_1.readPlanSetEvidence)(phaseDir);
            if (planSet.kind === 'unreadable') {
                unreadable.push({ source: planSet.span ?? phaseDir, reason: planSet.reason });
            }
            else {
                for (const file of planSet.value) {
                    const planPath = node_path_1.default.join(phaseDir, file);
                    const plan = (0, gate_evidence_cjs_1.readTextEvidence)(planPath);
                    if (plan.kind === 'unreadable')
                        unreadable.push({ source: planPath, reason: plan.reason });
                    else if (plan.kind === 'found') {
                        if (isTddPlan(plan.value))
                            tddPlanFiles.push(planPath);
                        const planId = node_path_1.default.basename(planPath, '-PLAN.md');
                        for (const dep of dependsOnOf(plan.value))
                            dependents.set(dep, [...(dependents.get(dep) ?? []), planId]);
                    }
                }
            }
        }
    }
    if (unreadable.length > 0)
        return unreadableReview(phase, tddPlanFiles.length, unreadable);
    if (tddPlanFiles.length === 0) {
        return (0, gate_verdict_cjs_1.gateVerdict)('skip', false, {
            // Uniform gate contract: block = violations > 0 (advisory; never truly blocks).
            block: false,
            passed: true,
            tddPlans: 0,
            violations: 0,
            table: '',
            rows: [],
            message: `No type:tdd plans found in phase ${phase}. TDD review skipped.`,
        });
    }
    // #6451: a recorded, attributed acceptance can release a FAIL row. The record is read
    // through the evidence envelope: ABSENT = today's behavior byte-identical; UNREADABLE or
    // an unparseable frontmatter block = fail-closed `unreadable` verdict (an unreadable
    // acceptance is never an acceptance — #5170); entries lacking a specific reason or an
    // author are NOT acceptances and change nothing (no unrecorded bypass).
    // Keyed by plan id: an acceptance releases that plan's FAIL row whatever its violation shape (the issue
    // words the criterion "for each violating plan"); the entry's violation field is recorded context, not a match key.
    const acceptedDeviations = new Map();
    if (phaseDir) {
        const recordPath = node_path_1.default.join(phaseDir, 'TDD-DEVIATIONS.md');
        const record = (0, gate_evidence_cjs_1.readTextEvidence)(recordPath);
        if (record.kind === 'unreadable') {
            return unreadableReview(phase, tddPlanFiles.length, [{ source: recordPath, reason: record.reason }]);
        }
        if (record.kind === 'found') {
            const mapping = rawFrontmatterMapping(record.value);
            if (mapping === null) {
                return unreadableReview(phase, tddPlanFiles.length, [{ source: recordPath, reason: 'unparseable deviation record' }]);
            }
            if (Object.prototype.hasOwnProperty.call(mapping, 'deviations')) {
                const entries = mapping['deviations'];
                if (!Array.isArray(entries)) {
                    return unreadableReview(phase, tddPlanFiles.length, [{ source: recordPath, reason: 'deviations is not a list' }]);
                }
                for (const entry of entries) {
                    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
                        continue;
                    const e = entry;
                    const plan = typeof e.plan === 'string' ? toPlanId(e.plan) : '';
                    const reason = typeof e.reason === 'string' ? e.reason.trim() : '';
                    const acceptedBy = typeof e.accepted_by === 'string' ? e.accepted_by.trim() : '';
                    if (plan === '' || reason === '' || acceptedBy === '')
                        continue;
                    // One acceptance per plan: the first attributed entry wins; later entries for the same plan add nothing.
                    if (!acceptedDeviations.has(plan))
                        acceptedDeviations.set(plan, { reason, acceptedBy });
                }
            }
        }
    }
    // For each TDD plan, extract the plan ID (e.g. "01-02-PLAN.md" → "01-02") and check git log
    const rows = [];
    for (const planPath of tddPlanFiles) {
        const planId = node_path_1.default.basename(planPath, '-PLAN.md');
        const own = planCommits(ctx, planId);
        if (own.kind === 'unreadable')
            return unreadableCommits(phase, tddPlanFiles.length, planId, own.reason);
        const commits = own.value;
        const reds = shasOfKind(commits, 'test');
        const red = reds.length > 0;
        const refactor = commits.some((c) => c.kind === 'refactor');
        // #5275: with a RED present, a GREEN counts only when it descends from a RED. Without one there is
        // nothing to order against and the plan is already missing RED, so a GREEN commit stays credited.
        const inOrder = (greens) => greens.length > 0 && (!red || greenFollowsRed(ctx, reds, greens) !== false);
        const ownGreens = greenShas(commits);
        const ownOk = inOrder(ownGreens);
        // #4867: a RED-only probe plan is satisfied by the GREEN of a plan that (transitively) declares
        // `depends_on` it. Only a real `feat(...)` or `fix(...)` commit under such a plan counts, and it must follow
        // the RED too (#5275); the plan's own RED is still required, and a plan nothing depends on is scored on its
        // own commits alone.
        const dependentGreens = [];
        for (const id of ownOk ? [] : transitiveDependents(planId, dependents)) {
            const looked = planCommits(ctx, id);
            if (looked.kind === 'unreadable')
                return unreadableCommits(phase, tddPlanFiles.length, id, looked.reason);
            dependentGreens.push({ id, greens: greenShas(looked.value) });
        }
        const greenFrom = dependentGreens.filter((d) => inOrder(d.greens)).map((d) => d.id);
        const green = ownOk || greenFrom.length > 0;
        const anyGreenCommit = ownGreens.length > 0 || dependentGreens.some((d) => d.greens.length > 0);
        const missing = [];
        if (!red)
            missing.push('RED');
        if (!anyGreenCommit)
            missing.push('GREEN');
        const status = missing.length === 0 && green ? 'Pass' : 'FAIL';
        // Both commit kinds exist but no GREEN follows a RED: its own reason. A row that fails for a
        // missing commit keeps the exact shape it always had (`missing` already says why).
        const reason = status === 'FAIL' && missing.length === 0
            ? exports.TDD_ROW_REASON.GREEN_BEFORE_RED
            : undefined;
        rows.push({
            planId, red, green, refactor, status, missing,
            ...(reason ? { reason } : {}),
            ...(greenFrom.length > 0 ? { greenFrom } : {}),
            ...(status === 'FAIL' && acceptedDeviations.has(planId) ? { deviationAccepted: true } : {}),
        });
    }
    const violations = rows.filter((r) => r.status === 'FAIL' && !r.deviationAccepted).length;
    // Build review table
    const tableHeader = '| Plan | RED | GREEN | REFACTOR | Status |';
    const tableDivider = '|------|-----|-------|----------|--------|';
    const tableRows = rows.map(r => `| ${r.planId.padEnd(4)} | ${r.red ? ' ✓ ' : ' ✗ '} | ${r.green ? '  ✓  ' : '  ✗  '} | ${r.refactor ? '   ✓    ' : '   —    '} | ${r.status.padEnd(6)} |`);
    let table = [
        `### TDD REVIEW — Phase ${phase}`,
        '',
        `TDD Plans: ${tddPlanFiles.length} | Gate violations: ${violations}`,
        '',
        tableHeader,
        tableDivider,
        ...tableRows,
    ].join('\n');
    for (const r of rows.filter(row => row.greenFrom)) {
        table += `\n\nPlan ${r.planId} GREEN is supplied by dependent plan ${(r.greenFrom ?? []).join(', ')}.`;
    }
    for (const r of rows.filter((row) => row.deviationAccepted)) {
        const a = acceptedDeviations.get(r.planId);
        if (a)
            table += `\n\nPlan ${r.planId} FAIL accepted as a recorded deviation (accepted_by ${a.acceptedBy}: "${a.reason}").`;
    }
    if (violations > 0) {
        table += '\n\n⚠ Gate violations are advisory — review before advancing.';
        for (const r of rows.filter((row) => row.status === 'FAIL' && !row.deviationAccepted)) {
            table += r.reason === exports.TDD_ROW_REASON.GREEN_BEFORE_RED
                ? `\n  Plan ${r.planId} GREEN precedes RED: no ${GREEN_KINDS.map((k) => `${k}(...)`).join(' or ')} commit descends from a test(...) commit.`
                : `\n  Plan ${r.planId} missing: ${r.missing.join(', ')} gate commit(s).`;
            table += `\n  Expected commit pattern: test(${r.planId}): ... → ${GREEN_KINDS.map((k) => `${k}(${r.planId}): ...`).join(' or ')}`;
        }
    }
    // Uniform gate contract: block = violations > 0. The gate is advisory (blocking:false in
    // capability.json), so block:true only surfaces as a warning, never halts. The human-readable
    // report is carried in `message` (and `table`) for the dispatch's advisory branch.
    return (0, gate_verdict_cjs_1.gateVerdict)(violations > 0 ? 'advisory' : 'pass', violations > 0, {
        block: violations > 0,
        passed: true,
        tddPlans: tddPlanFiles.length,
        violations,
        table,
        rows,
        message: table,
    });
}
