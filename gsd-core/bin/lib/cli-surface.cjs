"use strict";
/**
 * CLI surface registry (ADR-4909 D1, #6087, P1a of #6051).
 *
 * One declaration of every flag a `gsd-tools` verb accepts. Routers read their
 * spec through `specFor(verb)`; `scripts/gen-cli-surface-manifest.cjs` emits
 * `docs/CLI-SURFACE-MANIFEST.json` from this module (ADR-4909 D2).
 *
 * Hyrum's Law: each spec states the flags the router reads TODAY (the declared
 * surface equals the observed surface) and `requiredFlags` only where the
 * handler already fails without the flag. Conditional requirements (one-of,
 * required-when-another-is-present) stay in the handler.
 *
 * Keys are the canonical verb: the `command-aliases` canonical where one
 * exists, else the `HOST_COMMAND_ROUTERS` key, else `<host>.<sub>` for a router
 * that switches on a subcommand. `positionals` counts the leading argv slots
 * the router owns, INCLUDING the verb tokens (`frontmatter get <file>` is 3).
 * Global flags (`GLOBAL_FLAGS`) are stripped by `main()` before dispatch and are
 * never redeclared by a verb (`--raw` is therefore absent from every spec).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.REFUSED_VERBS = exports.CLI_SURFACE = exports.GLOBAL_FLAGS = void 0;
exports.withoutIgnoredFlags = withoutIgnoredFlags;
exports.specFor = specFor;
exports.isCovered = isCovered;
exports.verbUniverse = verbUniverse;
exports.readVerbArgs = readVerbArgs;
exports.readHandlerFlags = readHandlerFlags;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const projection = require("./command-arg-projection.cjs");
function deepFreeze(value) {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value))
            deepFreeze(child);
    }
    return value;
}
/**
 * What `main()` consumes before dispatch (gsd-tools.cjs 5459-5680): `--cwd`,
 * `--project-dir` (also `=`-form), `--ws`, `--pick`, `--default`, `--raw`,
 * `--json-errors`, and the `=`-form-only `--exit-contract`. Help tokens are
 * honored at any position; `--version`/`-v` are always rejected.
 */
exports.GLOBAL_FLAGS = deepFreeze({
    valueFlags: ['cwd', 'default', 'pick', 'project-dir', 'ws'],
    booleanFlags: ['json-errors', 'raw'],
    eqFlags: ['cwd', 'exit-contract', 'project-dir'],
    helpTokens: ['-h', '--help', '-?', '--h', '--usage'],
    rejectedTokens: ['--version', '-v'],
});
const DRY_RUN = ['dry-run'];
const JSON_FLAG = ['json'];
const RUN_LANE_COMMON = ['run-dir', 'repo-root', 'selected'];
// One word after the verb tokens (`roadmap get-phase <n>`).
const WORD_SLOT = { positionals: 3, interleavedPositionals: true };
// `state begin-phase` / `planned-phase` refuse a repeated or valueless --plans (#7011).
const STATE_PHASE_START = {
    positionals: 2,
    valueFlags: ['phase', 'name', 'plans'],
    singleFlags: ['plans'],
    nonEmptyFlags: ['plans'],
    missingValueMessage: 'Invalid {flag} value. Expected a non-negative integer.',
};
/** An `init` verb that takes its phase as a word or as `--phase` (#3865). */
function initPhaseVerb(more) {
    return {
        positionals: 3,
        interleavedPositionals: true,
        ...more,
        valueFlags: ['phase', ...(more.valueFlags ?? [])],
        eqFlags: ['phase'],
        repeatableFlags: ['phase'],
        // `phaseArg` refuses a second value that names a different phase.
        refusedIfRepeatedFlags: ['phase'],
        nonEmptyFlags: ['phase'],
        everyValueFlags: ['phase'],
        emptyValueFlags: ['phase'],
        missingValueMessage: '{flag} requires a value: use --phase <N> (or the positional form <N>)',
    };
}
/** `phase complete` / `list-plans` (#2201). Two words are allowed so two phases are named as such. */
function phaseNumberVerb(sub) {
    return {
        positionals: 4,
        interleavedPositionals: true,
        valueFlags: ['phase'],
        eqFlags: ['phase'],
        repeatableFlags: ['phase'],
        refusedIfRepeatedFlags: ['phase'],
        nonEmptyFlags: ['phase'],
        everyValueFlags: ['phase'],
        emptyEqFlags: ['phase'],
        missingValueMessage: '{flag} requires a value',
        unknownFlagMessage: `phase ${sub} does not support {flag}`,
    };
}
/** A verb of two tokens that takes no word of its own (#6089). */
function noWord(more) {
    return { positionals: 2, interleavedPositionals: true, ...more };
}
/** A verb of one token that takes no word of its own (#6090). */
function oneWord(more) {
    return { positionals: 1, interleavedPositionals: true, ...more };
}
/** A `capability` verb of three tokens: its id or spec, or (`trust list`) its second verb word (#6090). */
function capabilityIdVerb(more) {
    return { positionals: 3, interleavedPositionals: true, ...more };
}
/** A `check` gate: up to two words, for the generic gate dispatch (#6089). */
function gateVerb(more = {}) {
    return { positionals: 4, interleavedPositionals: true, ...more };
}
/** Value flags read as "the last one wins": a bare occurrence is dropped, an empty value is kept. */
function lastWins(flags) {
    return { valueFlags: flags, repeatableFlags: flags, emptyValueFlags: flags, lastWinsFlags: flags };
}
/** Optional value flags: one given without a value is refused, an empty one (`"$UNSET"`) is a value (#6089). */
function valueIfGiven(flags) {
    return { nonEmptyFlags: flags, emptyValueFlags: flags };
}
/** Optional flags that take the next token whatever it looks like; bare at the end reads as not given (#2596). */
function takesNextToken(flags) {
    return { verbatimFlags: flags, bareEmptyFlags: flags };
}
/** A `refactor` sub-verb: every occurrence of each flag surfaces, in both forms. */
function refactorVerb(flags) {
    return noWord({
        lastWinsFlags: flags.filter((f) => f !== 'phase'),
        refusedIfRepeatedFlags: ['phase'],
        valueFlags: flags,
        eqFlags: flags,
        repeatableFlags: flags,
        bareEmptyFlags: flags,
        emptyValueFlags: flags,
        emptyEqFlags: flags,
    });
}
const EMIT_OPTIONAL_FLAGS = ['phase-dir', 'budget', 'executor-model'];
const EMIT_FLAGS = ['waves', 'run-id', ...EMIT_OPTIONAL_FLAGS];
// Of several flags without a value, the first in this order is named; `--since` leads `--plan`
// so that `--since --plan` is refused for --since.
const SCOPE_VALUE_FLAGS = [
    'phase', 'phase-dir', 'since', 'ref', 'plan', 'quick', 'pathspec', 'committed-since', 'max-commits',
];
const DECLARED_VERBS = {
    // ─── resolve / config ──────────────────────────────────────────────────────
    // #6213: `--fallback-agent` resolves a hinted agent with no model_overrides entry and no catalog tier as that agent.
    // A flag without a value (last token, flag-shaped next token, or an empty value) is `Missing value`, never ignored.
    'resolve-model': { positionals: 1, freePositionals: true, valueFlags: ['fallback-agent'], nonEmptyFlags: ['fallback-agent'] },
    // The phase-type positional may sit before or after --granularity, so words past the boundary are free.
    'resolve-granularity': { positionals: 1, freePositionals: true, valueFlags: ['granularity'] },
    // Positional agent type may interleave with the hand-parsed flags. A flag without a next token (or with a
    // flag-shaped one) is `Missing value`; a literal empty value (`--effort ''`, `--effort=`) was always a value,
    // and the handler judges it (`--attempt ''` is "requires a non-negative integer").
    'resolve-execution': {
        positionals: 1,
        freePositionals: true,
        valueFlags: ['attempt', 'effort', 'failure-class', 'fast-mode', 'host'],
        eqFlags: ['attempt', 'effort', 'failure-class', 'fast-mode'],
        nonEmptyFlags: ['attempt', 'effort', 'failure-class', 'fast-mode', 'host'],
        emptyValueFlags: ['attempt', 'effort', 'failure-class', 'fast-mode', 'host'],
        emptyEqFlags: ['attempt', 'effort', 'failure-class', 'fast-mode'],
        // Any dash-led token that is not a declared flag was `Unknown flag for resolve-execution`.
        rejectShortFlags: true,
        unknownFlagMessage: 'Unknown flag for resolve-execution: {flag}',
    },
    'config-set': { positionals: 3, booleanFlags: DRY_RUN },
    // The choices JSON is the one positional, wherever --dry-run sits; the handler refuses a second one.
    // A dash+letter token is a flag, not choices JSON (`-1` and `-` stay choices); the shipped wording is kept (#5268).
    'config-new-project': {
        positionals: 1,
        freePositionals: true,
        booleanFlags: DRY_RUN,
        rejectShortFlags: true,
        unknownFlagMessage: 'Unknown flag for config-new-project: {flag}',
    },
    // The settings JSON is the one positional (#5681); a second one is refused.
    'config-save-defaults': { positionals: 2 },
    // #7417: only `--all` is read here; the key and any other token stay as config-get always took them.
    'config-get': { positionals: 'rest', booleanFlags: ['all'] },
    'config-path': { positionals: 1 },
    'config-ensure-section': { positionals: 1, rejectShortFlags: true, unknownFlagMessage: 'Unknown flag for config-ensure-section: {flag}', rejectedGlobalFlags: ['pick', 'default'] },
    'config-set-model-profile': { positionals: 2, rejectShortFlags: true, unknownFlagMessage: 'Unknown flag for config-set-model-profile: {flag}', rejectedGlobalFlags: ['pick', 'default'] },
    'migrate-config': { positionals: 1, rejectShortFlags: true, unknownFlagMessage: 'Unknown flag for migrate-config: {flag}', rejectedGlobalFlags: ['pick', 'default'] },
    // ─── research ──────────────────────────────────────────────────────────────
    // The usage line names `[--kind <k>]` for get; the handler never reads it but callers pass it (research-cli tests).
    'research-store.get': { positionals: 3, valueFlags: ['kind'] },
    'research-store.put': {
        positionals: 3,
        valueFlags: ['confidence', 'content', 'kind', 'provider', 'source'],
        requiredFlags: ['confidence', 'content', 'kind', 'provider', 'source'],
    },
    'research-plan': { positionals: 1, valueFlags: ['input'], requiredFlags: ['input'] },
    // ─── codebase map / revert / commit ────────────────────────────────────────
    'stamp-codebase-map': { positionals: 1, valueFlags: ['files'], bareEmptyFlags: ['files'] },
    // phase xor plan is conditional and stays in the handler.
    'select-revert-commits': {
        positionals: 1,
        valueFlags: ['phase', 'plan', 'range'],
        requiredFlags: ['range'],
    },
    // Message tokens are variadic and precede the first list flag, so words past the verb are free.
    commit: {
        positionals: 1,
        freePositionals: true,
        booleanFlags: ['amend', 'no-verify'],
        listFlags: ['files', 'files-removed'],
    },
    'check-commit': { positionals: 1 },
    // #6043: prints the ProjectContext main() resolved; it reads no flags of its own.
    'project-context': { positionals: 1 },
    'commit-docs-guard.disable': { positionals: 2 },
    'commit-docs-guard.enable': { positionals: 2 },
    'commit-to-subrepo': { positionals: 2, listFlags: ['files'] },
    // The message slot is optional, so the boundary moves (routePrSubrepo: messagePresent ? 2 : 1).
    'pr-subrepo': { positionals: 1, freePositionals: true, valueFlags: ['branch', 'repo'] },
    'verify-summary': { positionals: 2, valueFlags: ['check-count'] },
    // ─── template / frontmatter ────────────────────────────────────────────────
    'template.select': { positionals: 3 },
    'template.fill': {
        positionals: 3,
        valueFlags: ['fields', 'name', 'phase', 'plan', 'type', 'wave'],
    },
    // The field is `--field <k>` or one free word after the file (`frontmatter.get <file> <field>` is the shipped form).
    'frontmatter.get': { positionals: 3, freePositionals: true, valueFlags: ['field'] },
    'frontmatter.set': { positionals: 3, valueFlags: ['field', 'value'] },
    'frontmatter.merge': { positionals: 3, valueFlags: ['data'] },
    'frontmatter.validate': { positionals: 3, valueFlags: ['schema'] },
    // ─── small readers ─────────────────────────────────────────────────────────
    'current-timestamp': { positionals: 2 },
    'runtime-identity': { positionals: 1 },
    // #5019: lane evidence verbs; the router reads --keep-auto here, not the module.
    'lane-evidence-persist': { positionals: 4 },
    'lane-evidence-read': { positionals: 2 },
    'lane-evidence-clear': { positionals: 2, booleanFlags: ['keep-auto'] },
    // The runtime is a bare token OR a flag, in either order, so the bare token is a free word.
    'project-instruction-file': { positionals: 1, freePositionals: true, valueFlags: ['runtime'], eqFlags: ['runtime'] },
    'list-todos': { positionals: 2 },
    'list-seeds': { positionals: 2 },
    'verify-path-exists': { positionals: 2 },
    // `--task` falls back to a bare positional, so it is not unconditionally required.
    'quick-tasks-append': {
        positionals: 1,
        freePositionals: true,
        valueFlags: ['directory', 'quick-id', 'slug', 'status', 'task'],
    },
    'quick-tasks-migrate': { positionals: 1 },
    'normalize-test-command': { positionals: 2 },
    'resolve-package-manager': { positionals: 2 },
    // ─── dispatch ──────────────────────────────────────────────────────────────
    'dispatch-should-flatten': { positionals: 1, booleanFlags: JSON_FLAG },
    // `--renew-held <ms>` carries a held answer's `decidedAt` (#4904). `plan` reads '' when bare,
    // because the #4222 base check treats any `--plan`, empty or not, as a plan-scoped write.
    'dispatch-isolation': {
        positionals: 1,
        valueFlags: ['cwd-target', 'force-isolation', 'phase', 'plan', 'prompt', 'prompt-file', 'renew-held'],
        bareEmptyFlags: ['plan', 'prompt-file'],
        booleanFlags: JSON_FLAG,
    },
    'dispatch-capacity': { positionals: 1, booleanFlags: JSON_FLAG },
    // --force-isolation, --phase and --plan are read by the router only to refuse them with the
    // "recording-only" message, so they are declared to reach it; bareEmptyFlags makes a bare flag read as '' (present).
    'inspect-dispatch-isolation': {
        positionals: 1,
        valueFlags: ['cwd-target', 'force-isolation', 'phase', 'plan', 'prompt', 'prompt-file'],
        bareEmptyFlags: ['force-isolation', 'phase', 'plan', 'prompt-file'],
        booleanFlags: JSON_FLAG,
    },
    // A missing or invalid --isolation prints the verb's usage line, so it is not a requiredFlag.
    // `--json` is accepted and ignored. `--worktree` is Cursor's bare harness flag: the legacy space
    // form `--harness-flag --worktree` reads no value and the stray `--worktree` is tolerated.
    'record-dispatch-isolation': {
        positionals: 1,
        valueFlags: ['executor-type', 'harness-flag', 'isolation', 'phase', 'plan'],
        eqFlags: ['harness-flag'],
        booleanFlags: ['json', 'worktree'],
    },
    'resolve-dispatch-type': { positionals: 1, valueFlags: ['requested'], booleanFlags: JSON_FLAG },
    // #6213: `--plan` (with an optional `--phase`) resolves the plan's own agent_hint, the resolution the dispatch-isolation record uses.
    'resolve-agent': { positionals: 1, valueFlags: ['name', 'phase', 'plan'], booleanFlags: JSON_FLAG },
    // The agent type is a free word: `agent-skills --json <type>` and `agent-skills <type> --json` both work.
    'agent-skills': {
        positionals: 1,
        freePositionals: true,
        booleanFlags: ['json', 'skills-only'],
        workstreamScoped: true,
    },
    'history-digest': { positionals: 1 },
    // ─── milestone / progress / uat / todo ─────────────────────────────────────
    // `scan --terms a,b <phase>` exits sdk_unknown_command from the handler's phase check today; free words keep that reason.
    // `--json` is passed by the shipped plan-pre probe (capabilities/assumption-delta/fragments/plan-pre.md); the output is JSON either way.
    'assumption-delta.scan': { positionals: 2, freePositionals: true, valueFlags: ['terms'], booleanFlags: JSON_FLAG },
    // `interleavedPositionals`: a flag is checked in the version's slot too, so `complete --zz` is an unknown flag (#6088).
    'milestone.archive-quick': { positionals: 3, interleavedPositionals: true, booleanFlags: DRY_RUN },
    // #6724: `milestone next-step <version>` routes the milestone-end step (audit | gap-closure | close); `--ws` is a global flag.
    'milestone.next-step': { positionals: 3, interleavedPositionals: true, workstreamScoped: true },
    'milestone.complete': {
        positionals: 3,
        interleavedPositionals: true,
        // `--archive-phases` is the documented default spelled out; nothing reads it, callers pass it (milestone tests).
        booleanFlags: ['archive-phases', 'archive-quick', 'confirm', 'dry-run', 'force', 'no-archive-phases'],
        // A bare --release-map reads as '' (not null) so the handler can refuse it with today's exit reason.
        valueFlags: ['release-map'],
        bareEmptyFlags: ['release-map'],
        multiwordFlags: ['name'],
    },
    'progress.bar': { positionals: 2 },
    // #6693: the classifications directory is read as given (--dir); the project root for root-relative entries is resolveCycleRoot's, taken from --dir with the dispatcher's resolved root as the fallback.
    'ingest-docs.cycle-check': { positionals: 2, valueFlags: ['dir'], requiredFlags: ['dir'] },
    'stats.json': { positionals: 2 },
    'uat.classify-coverage': { positionals: 2, valueFlags: ['file', 'summary'] },
    'uat.complete-session': { positionals: 3, valueFlags: ['message'] },
    'uat.render-checkpoint': { positionals: 2, valueFlags: ['file'] },
    // The router refuses any dash-led token other than --dry-run itself (#4096); extra bare words were always ignored.
    // #4096: an accepted-but-ignored short flag (`-n`) would turn a preview into the mutation, so short flags are refused too.
    'todo.complete': {
        positionals: 3,
        freePositionals: true,
        booleanFlags: DRY_RUN,
        rejectShortFlags: true,
        unknownFlagMessage: 'Unknown flag for todo complete: {flag}',
    },
    'todo.match-phase': { positionals: 3 },
    // `--phase` is value; `--name` swallows the words up to the next flag.
    scaffold: { positionals: 2, valueFlags: ['phase'], multiwordFlags: ['name'] },
    'loop.render-hooks': {
        positionals: 3,
        valueFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'runtime'],
        eqFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'runtime'],
        nonEmptyFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'runtime'],
        // Only the `=` form was ever trimmed; a space-form value reaches the handler as typed.
        trimEqFlags: ['active-cap', 'after-fingerprint', 'config-dir', 'runtime'],
    },
    // `--json` is accepted and ignored: the index is JSON either way and callers pass it.
    'phase-plan-index': { positionals: 2, booleanFlags: JSON_FLAG },
    // #6978: `--milestone` (or `--milestone=`) scopes the lookup to one milestone; a second one is refused. Tokens past
    // the phase were always ignored, so `rest` keeps that (Hyrum's Law); only `--milestone` is read from them.
    'find-phase': {
        positionals: 'rest',
        valueFlags: ['milestone'],
        eqFlags: ['milestone'],
        nonEmptyFlags: ['milestone'],
        singleFlags: ['milestone'],
        workstreamScoped: true,
    },
    'state-snapshot': { positionals: 1 },
    'summary-extract': { positionals: 2, valueFlags: ['fields'] },
    websearch: { positionals: 2, valueFlags: ['freshness', 'limit'] },
    // ─── workstream / learnings ────────────────────────────────────────────────
    'workstream.complete': { positionals: 3 },
    'workstream.create': { positionals: 3, valueFlags: ['migrate-name'], booleanFlags: ['no-migrate'] },
    'workstream.get': { positionals: 2 },
    'workstream.list': { positionals: 2 },
    'workstream.progress': { positionals: 2 },
    'workstream.set': { positionals: 3, booleanFlags: ['clear'] },
    'workstream.status': { positionals: 3 },
    'learnings.copy': { positionals: 2 },
    'learnings.delete': { positionals: 3 },
    'learnings.list': { positionals: 2 },
    'learnings.prune': { positionals: 2, valueFlags: ['older-than'], requiredFlags: ['older-than'] },
    'learnings.query': { positionals: 2, valueFlags: ['tag'], requiredFlags: ['tag'] },
    'teams-status': { positionals: 1, booleanFlags: ['active'] },
    // ─── custom files / prompt budget ──────────────────────────────────────────
    'detect-custom-files': {
        positionals: 1,
        valueFlags: ['config-dir'],
        requiredFlags: ['config-dir'],
    },
    // Last --config-dir wins today; repeatable keeps every occurrence so the handler takes the last, and
    // nonEmptyFlags checks that last occurrence (a trailing `--config-dir` with no value is a usage error).
    'restore-custom-files': {
        positionals: 1,
        valueFlags: ['config-dir'],
        repeatableFlags: ['config-dir'],
        lastWinsFlags: ['config-dir'],
        nonEmptyFlags: ['config-dir'],
        requiredFlags: ['config-dir'],
        booleanFlags: ['apply'],
    },
    'prompt-budget': {
        positionals: 1,
        valueFlags: [
            'budget',
            'context-file',
            'instructions-file',
            'output-metadata',
            'output-prompt',
            'plan-file',
            'project-file',
            'project-md-head-lines',
            'requirements-file',
            'research-file',
            'roadmap-file',
            'safety-margin-pct',
        ],
        repeatableFlags: ['plan-file'],
        // An empty --plan-file list counts as missing; --budget's value validation stays in the handler.
        // Declaration order is the order a run missing several reports them; it mirrors the handler's old checks.
        requiredFlags: [
            'budget',
            'instructions-file',
            'roadmap-file',
            'plan-file',
            'output-prompt',
            'output-metadata',
        ],
    },
    // ─── context / confidence / legitimacy / effort / stories / drift ──────────
    // "At least one of class/prefix/contains" is conditional and stays in the handler.
    'context-predicates': {
        positionals: 1,
        valueFlags: ['class', 'contains', 'prefix'],
        eqFlags: ['class', 'contains', 'prefix'],
        nonEmptyFlags: ['class', 'contains', 'prefix'],
        // A whitespace-only value (`--class '  '`) is as missing as `--class=`.
        blankIsMissingFlags: ['class', 'contains', 'prefix'],
        // `--class==A` is a typo shape, never the literal `=A`; the space form `--class =A` is a value.
        eqRejectPrefix: { class: '=', contains: '=', prefix: '=' },
        missingValueMessage: 'context-predicates: {flag} requires a non-empty value',
    },
    'update-context': {
        positionals: 1,
        valueFlags: ['config-dir', 'runtime'],
        eqFlags: ['config-dir', 'runtime'],
        // The workflow passes empty hints (`--runtime ""`, `--config-dir=`) when it has none; only a flag with
        // no value token at all is refused.
        nonEmptyFlags: ['config-dir', 'runtime'],
        emptyValueFlags: ['config-dir', 'runtime'],
        emptyEqFlags: ['config-dir', 'runtime'],
        booleanFlags: JSON_FLAG,
    },
    // `--ecosystem` is required only when `--package` is given and stays in the handler.
    'classify-confidence': {
        positionals: 1,
        valueFlags: ['ecosystem', 'package', 'provider'],
        requiredFlags: ['provider'],
        booleanFlags: ['verified'],
    },
    // Package names are the variadic positionals.
    'package-legitimacy.check': {
        positionals: 2,
        freePositionals: true,
        valueFlags: ['ecosystem'],
        requiredFlags: ['ecosystem'],
    },
    'effort.sync': {
        positionals: 2,
        booleanFlags: ['apply', 'dry-run'],
        valueFlags: ['config-dir', 'runtime'],
        eqFlags: ['config-dir', 'runtime'],
        // `--config-dir ''` is refused but `--config-dir=` was accepted (and means "no override").
        nonEmptyFlags: ['config-dir', 'runtime'],
        emptyEqFlags: ['config-dir', 'runtime'],
    },
    'user-story.validate': { positionals: 2, valueFlags: ['story'] },
    'drift-guard.authority': { positionals: 2 },
    'drift-guard.phase-status': { positionals: 2, valueFlags: ['phase'] },
    'drift-guard.severity': {
        positionals: 2,
        valueFlags: ['authority', 'status'],
        requiredFlags: ['status'],
    },
    'skills-root': { positionals: 2 },
    // ─── review-lane ───────────────────────────────────────────────────────────
    // Every sub reads --run-dir, --repo-root and --selected before branching (gsd-tools.cjs 1673-1799).
    'review-lane.availability': { positionals: 2, valueFlags: RUN_LANE_COMMON },
    'review-lane.dispatch-step': {
        positionals: 2,
        valueFlags: [...RUN_LANE_COMMON, 'base-sha', 'cap-id', 'depth', 'explicit', 'point'],
    },
    // Tokens after a literal `--` are candidate flags, matched against lane descriptors.
    'review-lane.explicit-from-argv': {
        positionals: 2,
        valueFlags: RUN_LANE_COMMON,
        passthroughAfter: '--',
    },
    'review-lane.flags': { positionals: 2, valueFlags: RUN_LANE_COMMON },
    'review-lane.invoke': {
        positionals: 2,
        valueFlags: [...RUN_LANE_COMMON, 'agent', 'as', 'model', 'prompt-file', 'slug'],
        // `--json` is documented for this verb (docs/how-to/fix-a-refused-reviewer-lane.md) and always passed by callers; the result is JSON either way.
        booleanFlags: ['explicit', 'json'],
        requiredFlags: ['slug'],
    },
    'review-lane.plan': { positionals: 2, valueFlags: RUN_LANE_COMMON },
    'review-lane.sections': { positionals: 2, valueFlags: RUN_LANE_COMMON },
    // ─── review-scope (#4863) ──────────────────────────────────────────────────
    // Tokens after `--` are the raw /gsd-review argv; review-scope reads only its scope flags from them.
    'review-scope.select': { positionals: 2, valueFlags: ['phase-dir'], requiredFlags: ['phase-dir'], nonEmptyFlags: ['phase-dir'], passthroughAfter: '--' },
    'review-scope.carry': { positionals: 2, valueFlags: ['reviews-file', 'phase-dir'], requiredFlags: ['reviews-file', 'phase-dir'], nonEmptyFlags: ['reviews-file', 'phase-dir'] },
    'review-scope.append': { positionals: 2, valueFlags: ['reviews-file', 'block-file', 'phase-dir'], requiredFlags: ['reviews-file', 'block-file', 'phase-dir'], nonEmptyFlags: ['reviews-file', 'block-file', 'phase-dir'] },
    // ─── review pass history (#6699) ───────────────────────────────────────────
    // `--phase <N>` resolves the phase like every phase verb; `--phase-dir <dir>` names the directory outright.
    'review.id-seed': { positionals: 2, valueFlags: ['phase', 'phase-dir'] },
    'review.check-ids': { positionals: 2, valueFlags: ['phase', 'phase-dir'] },
    'review.open-findings': { positionals: 2, valueFlags: ['phase', 'phase-dir', 'scope', 'format', 'fix-report', 'carried-out'] },
    'review.archive-pass': { positionals: 2, valueFlags: ['phase', 'phase-dir'] },
    // ─── per-session pause (#6796, ADR-4962) ───────────────────────────
    // The session id comes from --session or a runtime key, never a terminal token; with neither, both verbs write and delete nothing.
    'state.session-resume': {
        positionals: 2,
        valueFlags: ['session', 'role', 'role-id', 'handoff', 'action'],
        booleanFlags: ['keep-handoff'],
    },
    'state.sessions': { positionals: 2, valueFlags: ['session', 'role', 'role-id'] },
    // ─── core command families (#6088) ─────────────────────────────────
    // A verb that owns word slots sets interleavedPositionals, so a flag is checked wherever it stands.
    // init: the phase verbs take the phase as a word or as --phase (`phaseArg`).
    'init.execute-phase': initPhaseVerb({ booleanFlags: ['validate', 'tdd'], optionalValueFlags: ['wave'] }),
    'init.plan-phase': initPhaseVerb({
        valueFlags: ['granularity', 'prd', 'ingest', 'research-phase'],
        booleanFlags: ['validate', 'tdd', 'reviews', 'chunked', 'skip-prior-verify-commands'],
    }),
    'init.verify-work': initPhaseVerb({}),
    'init.phase-op': initPhaseVerb({}),
    'init.code-review': initPhaseVerb({ booleanFlags: ['fix'] }),
    'init.review': initPhaseVerb({}),
    'init.discuss-phase-assumptions': initPhaseVerb({ booleanFlags: ['auto'] }),
    'init.todos': initPhaseVerb({}),
    'init.new-project': { positionals: 2, booleanFlags: ['auto'] },
    'init.new-milestone': { positionals: 2, booleanFlags: ['reset-phase-numbers'] },
    'init.onboard': { positionals: 2, booleanFlags: ['fast', 'text'] },
    // Everything after `init quick` is a free-text description (#3180), so no token there is an unknown flag.
    'init.quick': {
        positionals: 'rest',
        valueFlags: ['resume'],
        eqFlags: ['resume'],
        nonEmptyFlags: ['resume'],
        blankIsMissingFlags: ['resume'],
        booleanFlags: ['discuss', 'research', 'validate', 'full'],
    },
    'init.quick-batch': { positionals: 2, booleanFlags: ['research', 'validate'] },
    'init.ingest-docs': { positionals: 2 },
    'init.resume': { positionals: 2 },
    'init.milestone-op': { positionals: 2 },
    'init.map-codebase': { positionals: 2 },
    'init.progress': { positionals: 2, booleanFlags: ['forensic'] },
    'init.manager': { positionals: 2 },
    'init.complete-milestone': { positionals: 2 },
    'init.autonomous': { positionals: 2, booleanFlags: ['converge', 'cross-ai'] },
    'init.docs-update': { positionals: 2 },
    'init.update': { positionals: 2, booleanFlags: ['next', 'rc'] },
    'init.transition': { positionals: 2 },
    'init.debug': { positionals: 2, booleanFlags: ['diagnose'] },
    'init.new-workspace': { positionals: 2 },
    'init.list-workspaces': { positionals: 2 },
    'init.remove-workspace': WORD_SLOT,
    // state
    'state.load': { positionals: 2 },
    'state.json': { positionals: 2 },
    'state.get': WORD_SLOT,
    // Not interleaved: the value slot may look like a flag.
    'state.update': { positionals: 4 },
    // Any field name is a flag here.
    'state.patch': { positionals: 'rest', openFields: true },
    'state.advance-plan': { positionals: 2 },
    'state.record-metric': { positionals: 2, valueFlags: ['phase', 'plan', 'duration', 'tasks', 'files'] },
    'state.update-progress': { positionals: 2 },
    'state.add-decision': { positionals: 2, valueFlags: ['phase', 'summary', 'summary-file', 'rationale', 'rationale-file'] },
    'state.add-blocker': { positionals: 2, valueFlags: ['text', 'text-file'] },
    'state.add-roadmap-evolution': {
        positionals: 2,
        valueFlags: ['phase', 'action', 'after', 'note', 'note-file'],
        booleanFlags: ['urgent'],
    },
    'state.resolve-blocker': { positionals: 2, valueFlags: ['text'] },
    'state.record-session': { positionals: 2, valueFlags: ['stopped-at', 'resume-file', 'session', 'role', 'role-id'] },
    'state.begin-phase': STATE_PHASE_START,
    'state.planned-phase': STATE_PHASE_START,
    'state.signal-waiting': { positionals: 2, valueFlags: ['type', 'question', 'options', 'phase'] },
    'state.signal-resume': { positionals: 2 },
    'state.validate': { positionals: 2, booleanFlags: ['strict'] },
    'state.sync': { positionals: 2, booleanFlags: ['verify'] },
    // Repeatable so the router can refuse a second --keep-recent in its own words (#6542).
    'state.prune': {
        positionals: 2,
        valueFlags: ['keep-recent'],
        repeatableFlags: ['keep-recent'],
        refusedIfRepeatedFlags: ['keep-recent'],
        nonEmptyFlags: ['keep-recent'],
        everyValueFlags: ['keep-recent'],
        booleanFlags: DRY_RUN,
    },
    'state.rebuild': { positionals: 2, booleanFlags: ['dry-run', 'verbose'] },
    // `complete-phase <N>` and `--phase <N>` (`phaseArg`); two words are allowed so two phases are named as such.
    'state.complete-phase': {
        positionals: 4,
        interleavedPositionals: true,
        valueFlags: ['phase'],
        eqFlags: ['phase'],
        nonEmptyFlags: ['phase'],
        missingValueMessage: '{flag} requires a value',
    },
    'state.milestone-switch': { positionals: 2, valueFlags: ['milestone', 'name'] },
    // phase
    'phase.mvp-mode': { positionals: 3, interleavedPositionals: true, booleanFlags: ['cli-flag'] },
    'phase.tdd-applicable': { positionals: 3, interleavedPositionals: true, booleanFlags: ['cli-flag'] },
    'phase.next-decimal': WORD_SLOT,
    // The description is any number of words.
    'phase.add': {
        positionals: 0,
        freePositionals: true,
        valueFlags: ['id'],
        repeatableFlags: ['id'],
        lastWinsFlags: ['id'],
        nonEmptyFlags: ['id'],
        everyValueFlags: ['id'],
        missingValueMessage: '{flag} requires a value',
        unknownFlagMessage: 'phase add does not support {flag}',
    },
    'phase.add-batch': {
        positionals: 0,
        freePositionals: true,
        valueFlags: ['descriptions'],
        singleFlags: ['descriptions'],
        nonEmptyFlags: ['descriptions'],
        missingValueMessage: '{flag} must be a JSON array',
        unknownFlagMessage: 'phase add-batch does not support {flag}',
    },
    'phase.insert': {
        positionals: 0,
        freePositionals: true,
        booleanFlags: ['sibling'],
        unknownFlagMessage: 'phase insert does not support {flag}',
    },
    // The router refuses zero or two phase numbers in its own words.
    'phase.remove': {
        positionals: 0,
        freePositionals: true,
        booleanFlags: ['force'],
        unknownFlagMessage: 'phase remove does not support {flag}',
    },
    'phase.complete': phaseNumberVerb('complete'),
    'phase.list-plans': phaseNumberVerb('list-plans'),
    'phase.uat-passed': {
        positionals: 3,
        interleavedPositionals: true,
        booleanFlags: ['require-verification', 'uat-only'],
        unknownFlagMessage: 'phase uat-passed does not support {flag}',
    },
    // phases
    // A filter needs a value: a bare one would list everything. A literal empty one still does, as
    // a caller may pass an unset shell variable that way.
    'phases.list': {
        positionals: 2,
        valueFlags: ['type', 'phase'],
        eqFlags: ['type', 'phase'],
        nonEmptyFlags: ['type', 'phase'],
        emptyValueFlags: ['type', 'phase'],
        emptyEqFlags: ['type', 'phase'],
        booleanFlags: ['include-archived'],
        missingValueMessage: '{flag} requires a value',
    },
    'phases.clear': {
        positionals: 2,
        booleanFlags: ['confirm', 'force'],
        valueFlags: ['archive-version'],
        singleFlags: ['archive-version'],
        nonEmptyFlags: ['archive-version'],
        blankIsMissingFlags: ['archive-version'],
        missingValueMessage: '{flag} requires a value (a milestone version token, e.g. v1.0)',
    },
    // roadmap
    'roadmap.get-phase': WORD_SLOT,
    'roadmap.analyze': { positionals: 2 },
    'roadmap.milestone-scope': { positionals: 2 },
    // execute-phase.md passes the phase, the plan id and `complete`; only the phase is read.
    'roadmap.update-plan-progress': { positionals: 5, interleavedPositionals: true },
    'roadmap.annotate-dependencies': WORD_SLOT,
    'roadmap.validate': { positionals: 2 },
    // A --convention without a usable value is refused, never read as the default.
    'roadmap.upgrade': {
        positionals: 2,
        booleanFlags: ['apply'],
        valueFlags: ['convention'],
        eqFlags: ['convention'],
        nonEmptyFlags: ['convention'],
        missingValueMessage: 'Only {flag} milestone-prefixed or bracket is supported',
    },
    // verify
    'verify.plan-structure': { positionals: 3, interleavedPositionals: true, booleanFlags: ['replay'] },
    'verify.phase-completeness': WORD_SLOT,
    'verify.references': WORD_SLOT,
    'verify.commits': { positionals: 0, freePositionals: true },
    'verify.artifacts': WORD_SLOT,
    'verify.key-links': WORD_SLOT,
    'verify.schema-drift': { positionals: 3, interleavedPositionals: true, booleanFlags: ['skip'] },
    'verify.codebase-drift': { positionals: 2 },
    'verify.context-drift': WORD_SLOT,
    // validate
    'validate.consistency': { positionals: 2 },
    'validate.health': { positionals: 2, booleanFlags: ['repair', 'backfill'] },
    'validate.agents': { positionals: 2 },
    'validate.context': {
        positionals: 2,
        valueFlags: ['tokens-used', 'context-window'],
        requiredFlags: ['tokens-used', 'context-window'],
        booleanFlags: JSON_FLAG,
    },
    // verification
    'verification.status': WORD_SLOT,
    'verification.resolve-file': WORD_SLOT,
    // An empty value is a value: `jq` prints nothing for an unknown phase, which reads as not marked.
    'verification.all-summarized': {
        positionals: 3,
        interleavedPositionals: true,
        booleanFlags: ['filter-active'],
        valueFlags: ['plan-index', 'phase-marked'],
        repeatableFlags: ['plan-index', 'phase-marked'],
        lastWinsFlags: ['plan-index', 'phase-marked'],
        nonEmptyFlags: ['plan-index', 'phase-marked'],
        everyValueFlags: ['plan-index', 'phase-marked'],
        emptyValueFlags: ['plan-index', 'phase-marked'],
        missingValueMessage: '{flag} needs a value',
    },
    // The phase directory, then covered files as words or comma-separated --files values (#4623).
    'verification.fingerprint': {
        positionals: 0,
        freePositionals: true,
        valueFlags: ['files'],
        eqFlags: ['files'],
        repeatableFlags: ['files'],
        nonEmptyFlags: ['files'],
        everyValueFlags: ['files'],
        emptyValueFlags: ['files'],
        emptyEqFlags: ['files'],
        missingValueMessage: '{flag} requires a value for verification.fingerprint (a path, or a comma-separated list)',
        unknownFlagMessage: 'unknown flag {flag} for verification.fingerprint (covered files are bare positionals or --files <a[,b]>, repeatable)',
    },
    'verification.append-audit': {
        positionals: 3,
        interleavedPositionals: true,
        valueFlags: ['heading', 'rows', 'date'],
        requiredFlags: ['heading', 'rows'],
    },
    // milestone (complete, archive-quick and next-step are declared above)
    'milestone.release-tags': { positionals: 2, valueFlags: ['map'], requiredFlags: ['map'], booleanFlags: DRY_RUN },
    // audit: the one word is the subcommand, so the hub still names an unknown one; a second is stray.
    'audit-uat': { positionals: 2, interleavedPositionals: true },
    'audit-open': { positionals: 2, interleavedPositionals: true, booleanFlags: JSON_FLAG },
    'audit-open.acknowledge': {
        positionals: 2,
        interleavedPositionals: true,
        booleanFlags: JSON_FLAG,
        valueFlags: [
            'category', 'milestone', 'at',
            'phase', 'file', 'archived-milestone',
            'slug', 'seed-id', 'dir', 'filename', 'text',
        ],
        requiredFlags: ['category', 'milestone'],
    },
    // ─── orchestration and gate families (#6089) ───────────────────────────────
    // quick-batch: no verb takes a word. The handlers own what is required.
    'quick-batch.create': noWord({
        valueFlags: ['file', 'base-revision', 'options'],
        ...valueIfGiven(['base-revision', 'options']),
    }),
    // A bare or flag-shaped --head-revision surfaces as '', so the handler still sees that it was given;
    // a --updates without a value is refused in the handler's own words.
    'quick-batch.update': noWord({
        valueFlags: ['batch', 'head-revision', 'updates'],
        bareEmptyFlags: ['head-revision'],
        nonEmptyFlags: ['updates'],
        emptyValueFlags: ['updates'],
        missingValueMessage: '{flag} requires a JSON value',
    }),
    'quick-batch.resume': noWord({
        valueFlags: ['batch', 'current-base-revision'],
        ...valueIfGiven(['current-base-revision']),
    }),
    'quick-batch.complete': noWord({
        valueFlags: ['batch', 'quick-id', 'description', 'date', 'commit', 'directory'],
        verbatimFlags: ['description'],
        ...valueIfGiven(['directory']),
    }),
    'quick-batch.effective-concurrency': noWord({
        valueFlags: ['jobs', 'task-count', 'capacity', 'isolation'],
        booleanFlags: ['mutating'],
        ...valueIfGiven(['isolation']),
    }),
    'quick-batch.merge-eligible': noWord({ valueFlags: ['wave-order', 'ready'] }),
    'quick-batch.spawn-plan': noWord({
        valueFlags: ['eligible', 'capacity', 'in-flight', 'refused'],
        ...valueIfGiven(['refused']),
    }),
    'quick-batch.filter-executed': noWord({ valueFlags: ['eligible', 'executed'] }),
    'quick-batch.verification-routing': noWord({ valueFlags: ['status'] }),
    'quick-batch.merge-routing': noWord({
        valueFlags: ['kind', 'detail'],
        verbatimFlags: ['detail'],
        ...valueIfGiven(['detail']),
    }),
    'quick-batch.cleanup-entry': noWord({
        valueFlags: ['agent-id', 'worktree-path', 'branch', 'expected-base', 'allowed-bases', 'plan-content'],
        verbatimFlags: ['plan-content'],
        ...valueIfGiven(['agent-id', 'allowed-bases']),
    }),
    // The words after `--` are the user's own text, as are the words of --text.
    'quick-batch.parse-args': noWord({
        booleanFlags: ['stdin'],
        valueFlags: ['text'],
        verbatimFlags: ['text'],
        ...valueIfGiven(['text']),
        passthroughAfter: '--',
    }),
    // claude-orchestration. --agent-sdk-version is accepted and unused.
    'claude-orchestration.detect-backend': noWord({
        valueFlags: ['runtime', 'agent-sdk-version'],
        booleanFlags: ['no-nested-dispatch'],
        ...valueIfGiven(['runtime', 'agent-sdk-version']),
    }),
    'claude-orchestration.emit-workflow': noWord({ valueFlags: EMIT_FLAGS, ...valueIfGiven(EMIT_OPTIONAL_FLAGS) }),
    'claude-orchestration.resolve-wave-dispatch': noWord({
        valueFlags: ['runtime', 'agent-sdk-version', ...EMIT_FLAGS],
        booleanFlags: ['no-nested-dispatch'],
        ...valueIfGiven(['runtime', 'agent-sdk-version', ...EMIT_OPTIONAL_FLAGS]),
    }),
    // refactor. Every occurrence surfaces, a bare or flag-shaped one as '', so the router can
    // refuse a second --phase and take the last --since and --reason.
    // `evaluate --since` is optional: every occurrence needs a value, and `--since=` stays one.
    'refactor.evaluate': { ...refactorVerb(['phase', 'since']), bareEmptyFlags: ['phase'], nonEmptyFlags: ['since'], everyValueFlags: ['since'] },
    'refactor.status': refactorVerb(['phase']),
    'refactor.accept': refactorVerb(['phase']),
    'refactor.decline': refactorVerb(['phase', 'reason']),
    // graphify. `query` takes one word, the term; `build` takes `snapshot`, which the handler checks.
    'graphify.query': { positionals: 3, interleavedPositionals: true, valueFlags: ['budget'], bareEmptyFlags: ['budget'] },
    'graphify.status': noWord({}),
    'graphify.diff': noWord({}),
    'graphify.build': { positionals: 3, interleavedPositionals: true },
    // check. The generic dispatch `check <gate> <phase> <req-ids>` passes two words to any gate a hook
    // can name, so a gate takes up to two, whatever it reads. evaluation-scope and predicate take none.
    'check.api-coverage-verify-pre': gateVerb(),
    'check.auto-mode': gateVerb(),
    'check.decision-coverage-plan': gateVerb(lastWins(['context'])),
    'check.decision-coverage-verify': gateVerb(),
    'check.decision-format': gateVerb(lastWins(['context'])),
    'check.evaluation-scope': noWord({
        valueFlags: SCOPE_VALUE_FLAGS,
        booleanFlags: ['milestone-bound', 'include-body', 'include-files', 'commits-only', 'all-branches'],
        repeatableFlags: ['pathspec'],
        nonEmptyFlags: SCOPE_VALUE_FLAGS,
        everyValueFlags: SCOPE_VALUE_FLAGS,
        emptyValueFlags: SCOPE_VALUE_FLAGS,
        missingValueMessage: '{flag} requires a value',
        unknownFlagMessage: 'unknown argument: {flag}',
    }),
    'check.gap-analysis-plan-post': gateVerb(),
    'check.predicate': noWord(lastWins(['predicate', 'phase-dir', 'phase-number', 'phase-req-ids'])),
    'check.prohibition-enforcement': gateVerb({ valueFlags: ['json'], ...valueIfGiven(['json']) }),
    'check.tdd-red-evidence': gateVerb(),
    'check.tdd-review-checkpoint': gateVerb(),
    'check.ui-plan-gate': gateVerb(),
    'check.ui-safety-gate': gateVerb(),
    'check.verify-codebase-drift': gateVerb(),
    'check.verify-command-paths': gateVerb(lastWins(['dir'])),
    'check.verify-context-drift': gateVerb(),
    'check.verify-failure-directions': gateVerb(),
    'check.verify-schema-drift': gateVerb(),
    // ─── #6090: one-word commands ───────────────────────────────────────────────
    'docs-init': oneWord({}),
    'estimate-calibrate': oneWord({}),
    'estimate-calibration': oneWord({}),
    // A bare --tokens reads as '' so the handler words it as it always has.
    'estimate-check': oneWord({ valueFlags: ['tokens'], booleanFlags: ['calibrated'], bareEmptyFlags: ['tokens'] }),
    // An empty --path (`--path "$UNSET" --force`) would import into the current project.
    'from-gsd2': oneWord({ booleanFlags: ['force', 'dry-run'], valueFlags: ['path'], nonEmptyFlags: ['path'] }),
    'gap-analysis': oneWord({
        valueFlags: ['phase-dir', 'phase-req-ids'],
        bareEmptyFlags: ['phase-dir', 'phase-req-ids'],
        handlerRequiredFlags: ['phase-dir'],
    }),
    // Not interleaved: the text slot takes a word that starts with `--`.
    'generate-slug': { positionals: 2 },
    // Every token belongs to the command it runs. `passthroughAfter` is not declared on purpose: it
    // would move main()'s argv split, and --json-errors and --exit-contract after `--` would reach the child.
    'run-with-timeout': { positionals: 'rest' },
    'skill-manifest': oneWord({ valueFlags: ['skills-dir'], booleanFlags: ['write'], ...valueIfGiven(['skills-dir']) }),
    'smart-entry': oneWord({ booleanFlags: ['json'] }),
    // ─── #6090: the profile pipeline ────────────────────────────────────────────
    // The profile workflow passes `--json` to verbs that answer in JSON either way, so six of them
    // accept and ignore it. A required flag given bare reads as '', which the router words itself.
    'scan-sessions': oneWord({ valueFlags: ['path'], booleanFlags: ['verbose', 'json'], ...valueIfGiven(['path']) }),
    // Two words: the project, which the router requires and checks.
    'extract-messages': {
        positionals: 2,
        interleavedPositionals: true,
        valueFlags: ['limit', 'session', 'path'],
        ...valueIfGiven(['limit', 'session', 'path']),
    },
    'profile-sample': oneWord({
        valueFlags: ['limit', 'path', 'max-per-project', 'max-chars'],
        ...valueIfGiven(['limit', 'path', 'max-per-project', 'max-chars']),
        ignoredFlags: JSON_FLAG,
    }),
    'write-profile': oneWord({
        valueFlags: ['input', 'output', 'profile-path'],
        bareEmptyFlags: ['input', 'profile-path'],
        ...valueIfGiven(['output']),
        handlerRequiredFlags: ['input'],
        ignoredFlags: JSON_FLAG,
    }),
    'profile-questionnaire': oneWord({ valueFlags: ['answers'], ...valueIfGiven(['answers']), ignoredFlags: JSON_FLAG }),
    'generate-dev-preferences': oneWord({
        valueFlags: ['analysis', 'output', 'stack'],
        ...valueIfGiven(['output', 'stack']),
        handlerRequiredFlags: ['analysis'],
        ignoredFlags: JSON_FLAG,
    }),
    'generate-claude-profile': oneWord({
        valueFlags: ['analysis', 'output'],
        booleanFlags: ['global'],
        ...valueIfGiven(['output']),
        handlerRequiredFlags: ['analysis'],
        ignoredFlags: JSON_FLAG,
    }),
    'generate-claude-md': oneWord({
        valueFlags: ['output'],
        booleanFlags: ['auto', 'force'],
        ...valueIfGiven(['output']),
        ignoredFlags: JSON_FLAG,
    }),
    // ─── #6090: capability ──────────────────────────────────────────────────────
    'capability.state': noWord({
        valueFlags: ['config-dir', 'runtime'],
        eqFlags: ['runtime'],
        trimEqFlags: ['runtime'],
        nonEmptyFlags: ['config-dir', 'runtime'],
    }),
    // Every --gate occurrence surfaces, a bare one as '', so the router words its refusal itself.
    'capability.set': capabilityIdVerb({
        valueFlags: ['config-dir', 'gate', 'runtime', 'scope'],
        booleanFlags: ['on', 'off', 'enable', 'disable'],
        repeatableFlags: ['gate'],
        bareEmptyFlags: ['gate'],
        emptyValueFlags: ['gate'],
        nonEmptyFlags: ['config-dir', 'runtime', 'scope'],
    }),
    'capability.install': capabilityIdVerb({
        valueFlags: ['scope', 'shared-file', 'integrity'],
        booleanFlags: ['yes'],
        repeatableFlags: ['shared-file'],
        nonEmptyFlags: ['scope', 'shared-file', 'integrity'],
        everyValueFlags: ['shared-file'],
    }),
    'capability.update': capabilityIdVerb({
        valueFlags: ['scope', 'shared-file'],
        booleanFlags: ['all', 'yes'],
        repeatableFlags: ['shared-file'],
        nonEmptyFlags: ['scope', 'shared-file'],
        everyValueFlags: ['shared-file'],
    }),
    'capability.remove': capabilityIdVerb({ valueFlags: ['scope'], booleanFlags: ['purge-data'], nonEmptyFlags: ['scope'] }),
    'capability.list': noWord({ valueFlags: ['scope'], booleanFlags: ['json'], nonEmptyFlags: ['scope'] }),
    'capability.disable': capabilityIdVerb({ valueFlags: ['config-dir', 'runtime', 'scope'], nonEmptyFlags: ['config-dir', 'runtime', 'scope'] }),
    'capability.enable': capabilityIdVerb({ valueFlags: ['config-dir', 'runtime', 'scope'], nonEmptyFlags: ['config-dir', 'runtime', 'scope'] }),
    'capability.outdated': noWord({ valueFlags: ['scope'], booleanFlags: ['json'], nonEmptyFlags: ['scope'] }),
    // The head of the two `trust` verbs below; the router refuses any other second word itself.
    'capability.trust': { positionals: 'rest' },
    'capability.trust.list': capabilityIdVerb({ valueFlags: ['scope'], booleanFlags: ['json'], nonEmptyFlags: ['scope'] }),
    'capability.trust.revoke': { positionals: 4, interleavedPositionals: true, valueFlags: ['project'], nonEmptyFlags: ['project'] },
    // ─── #6090: worktree ────────────────────────────────────────────────────────
    // The handlers parse these (they exit 2 on a refusal); a required flag they check in words of their own.
    'worktree.base-check': noWord({
        valueFlags: ['mode', 'observed-fork-base'],
        bareEmptyFlags: ['mode', 'observed-fork-base'],
    }),
    'worktree.cleanup-wave': noWord({ valueFlags: ['manifest'], handlerRequiredFlags: ['manifest'] }),
    'worktree.create': noWord({
        valueFlags: ['manifest', 'agent-id', 'path', 'branch', 'base', 'root', 'deletions', 'files'],
        ...takesNextToken(['deletions', 'files']),
        handlerRequiredFlags: ['manifest', 'agent-id', 'path', 'branch', 'base', 'root'],
    }),
    'worktree.reap-orphans': noWord({}),
    'worktree.record-agent': noWord({
        valueFlags: ['manifest', 'agent-id', 'path', 'branch', 'base', 'files', 'deletions'],
        ...takesNextToken(['files', 'deletions']),
        handlerRequiredFlags: ['manifest', 'agent-id', 'path', 'branch', 'base'],
    }),
    'worktree.set-baseref': noWord({}),
    'worktree.worker-complete': noWord({
        valueFlags: ['path', 'exit-code', 'note'],
        ...takesNextToken(['note']),
        handlerRequiredFlags: ['path', 'exit-code'],
    }),
    'worktree.worker-record': noWord({
        valueFlags: ['path', 'pid', 'plan', 'summary-path', 'log-file', 'executor-runtime'],
        ...takesNextToken(['log-file', 'executor-runtime']),
        handlerRequiredFlags: ['path', 'pid', 'plan', 'summary-path'],
    }),
    // One of the two: the handler checks.
    'worktree.worker-status': noWord({ valueFlags: ['path', 'root'], ...valueIfGiven(['path', 'root']) }),
    // ─── #6090: windows ─────────────────────────────────────────────────────────
    // Each flag takes `--f v` or `--f=v`; the last occurrence wins.
    'windows.append': noWord({
        ...lastWins(['kind', 'phase', 'file', 'line', 'description']),
        eqFlags: ['kind', 'phase', 'file', 'line', 'description'],
        emptyEqFlags: ['kind', 'phase', 'file', 'line', 'description'],
        nonEmptyFlags: ['file', 'line'],
        handlerRequiredFlags: ['kind', 'phase', 'description'],
        unknownFlagMessage: 'Unknown flag: {flag}',
    }),
    'windows.fixed': { positionals: 3, interleavedPositionals: true, unknownFlagMessage: 'Unknown flag: {flag}' },
    'windows.status': noWord({ unknownFlagMessage: 'Unknown flag: {flag}' }),
    'windows.waive': { positionals: 4, interleavedPositionals: true, unknownFlagMessage: 'Unknown flag: {flag}' },
    // ─── #6090: intel ───────────────────────────────────────────────────────────
    // The term or file of `query`, `patch-meta` and `extract-exports` is text whatever it starts with.
    'intel.api-surface': noWord({}),
    'intel.diff': noWord({}),
    'intel.extract-exports': { positionals: 3 },
    'intel.patch-meta': { positionals: 3 },
    'intel.query': { positionals: 3 },
    'intel.snapshot': noWord({}),
    'intel.status': noWord({}),
    'intel.update': noWord({}),
    'intel.validate': noWord({}),
    // ─── #6090: eval, agent, task, requirements, git, planning ──────────────────
    'eval.score': noWord({
        valueFlags: ['covered', 'total', 'infra'],
        bareEmptyFlags: ['covered', 'total', 'infra'],
        handlerRequiredFlags: ['covered', 'total', 'infra'],
    }),
    // Every word is text to classify, `--` ones included, so there is no `passthroughAfter`.
    'agent.classify-failure': { positionals: 'rest' },
    'task.is-behavior-adding': {
        positionals: 3,
        interleavedPositionals: true,
        valueFlags: ['task-content'],
        // The task's XML is the user's own text.
        verbatimFlags: ['task-content'],
        // Bare, it reads as '' and the handler answers with its usage.
        bareEmptyFlags: ['task-content'],
    },
    'task.resolve-content': noWord({
        ...lastWins(['plan', 'task-id']),
        handlerRequiredFlags: ['plan', 'task-id'],
    }),
    // Any number of requirement ids.
    'requirements.mark-complete': { positionals: 2, freePositionals: true },
    'requirements.ready-ids': { positionals: 2, freePositionals: true },
    'requirements.revert-phase': { positionals: 2, freePositionals: true },
    // The handler words the refusal of a stray word itself.
    'git.base-branch': {
        positionals: 2,
        freePositionals: true,
        valueFlags: ['is-protected'],
        verbatimFlags: ['is-protected'],
        // Bare, it reads as ''; the handler tells that from an empty value and says so.
        bareEmptyFlags: ['is-protected'],
        unknownFlagMessage: 'Unknown flag for git.base-branch: {flag}',
    },
    // Declared only: the router already refuses anything after the subcommand, in words of its own.
    'planning.inspect': noWord({}),
};
// The verbs that ignored a trailing `--json` before they declared their flags, their output being
// JSON anyway (ADR-4909 D1.3). A `--json` in a word slot was read there (`roadmap
// annotate-dependencies --json 3` and `roadmap update-plan-progress --json 3` took it as the phase
// and failed); it is dropped now, so those work on phase 3.
// The list is closed: a new verb takes `--json` only if it declares it.
// `state patch` is not on it: it reads bare pairs, so a `--json` is one of its fields or values.
for (const verb of [
    'init.complete-milestone', 'init.docs-update', 'init.ingest-docs', 'init.list-workspaces', 'init.manager',
    'init.map-codebase', 'init.milestone-op', 'init.new-workspace', 'init.resume', 'init.todos', 'init.transition',
    'phase.mvp-mode', 'phase.next-decimal', 'phase.tdd-applicable', 'phases.clear', 'phases.list',
    'roadmap.analyze', 'roadmap.annotate-dependencies', 'roadmap.get-phase', 'roadmap.milestone-scope',
    'roadmap.update-plan-progress', 'roadmap.upgrade', 'roadmap.validate',
    'state.advance-plan', 'state.json', 'state.load', 'state.signal-resume', 'state.update-progress',
    'validate.agents', 'validate.consistency', 'validate.health', 'verification.resolve-file', 'verification.status',
    'verify.artifacts', 'verify.codebase-drift', 'verify.context-drift', 'verify.key-links', 'verify.phase-completeness',
    'verify.plan-structure', 'verify.references', 'verify.schema-drift',
    // #6089: every verb of the five families but `check evaluation-scope` (strict before) and
    // `check prohibition-enforcement` (a real flag).
    'claude-orchestration.detect-backend', 'claude-orchestration.emit-workflow',
    'claude-orchestration.resolve-wave-dispatch',
    'graphify.build', 'graphify.diff', 'graphify.query', 'graphify.status',
    'quick-batch.cleanup-entry', 'quick-batch.complete', 'quick-batch.create', 'quick-batch.effective-concurrency',
    'quick-batch.filter-executed', 'quick-batch.merge-eligible', 'quick-batch.merge-routing', 'quick-batch.parse-args',
    'quick-batch.resume', 'quick-batch.spawn-plan', 'quick-batch.update', 'quick-batch.verification-routing',
    'refactor.accept', 'refactor.decline', 'refactor.evaluate', 'refactor.status',
    'check.api-coverage-verify-pre', 'check.auto-mode', 'check.decision-coverage-plan',
    'check.decision-coverage-verify', 'check.decision-format', 'check.gap-analysis-plan-post', 'check.predicate',
    'check.tdd-red-evidence', 'check.tdd-review-checkpoint', 'check.ui-plan-gate', 'check.ui-safety-gate',
    'check.verify-codebase-drift', 'check.verify-command-paths', 'check.verify-context-drift',
    'check.verify-failure-directions', 'check.verify-schema-drift',
]) {
    DECLARED_VERBS[verb] = { ...DECLARED_VERBS[verb], ignoredFlags: JSON_FLAG };
}
exports.CLI_SURFACE = deepFreeze(DECLARED_VERBS);
/**
 * `args` without the flags its verb accepts and ignores, dropped after the subcommand (`args[1]`)
 * unless it sits in the value slot of a `valueFlags` member (repeatable ones included); elsewhere the
 * token stays, for the verb to read or refuse. A dropped token in a word slot moves the later words up.
 * The token after a `verbatimFlags` member is its value and opens no value slot of its own, and the
 * words from a bare `--` on are the user's own.
 * The value-slot check does not cover `listFlags`, `multiwordFlags` or `optionalValueFlags`: no
 * verb on the list has one, and a later verb with one must extend it.
 */
function withoutIgnoredFlags(args) {
    // `check` reads a dotted gate name as the hyphenated one.
    const sub = args[0] === 'check' ? String(args[1]).replaceAll('.', '-') : args[1];
    const verb = `${args[0]}.${sub}`;
    const spec = Object.hasOwn(exports.CLI_SURFACE, verb) ? exports.CLI_SURFACE[verb] : undefined;
    if (spec?.ignoredFlags === undefined)
        return args;
    const { ignoredFlags, valueFlags = [], verbatimFlags = [] } = spec;
    const named = (token, flags) => token.startsWith('--') && flags.includes(token.slice(2));
    const kept = args.slice(0, 2);
    let inValueSlot = false;
    for (let i = 2; i < args.length; i++) {
        const token = args[i];
        if (token === '--')
            return [...kept, ...args.slice(i)];
        if (!inValueSlot && named(token, ignoredFlags))
            continue;
        kept.push(token);
        const takesAny = named(token, verbatimFlags) && i + 1 < args.length;
        if (takesAny)
            kept.push(args[++i]);
        inValueSlot = !takesAny && named(token, valueFlags);
    }
    return kept;
}
/** Canonicals a router refuses on purpose: not dispatchable, so in neither `verbUniverse()` nor `CLI_SURFACE`. */
exports.REFUSED_VERBS = deepFreeze(['phase.scaffold', 'phases.archive']);
function specFor(verb) {
    const spec = Object.prototype.hasOwnProperty.call(exports.CLI_SURFACE, verb) ? exports.CLI_SURFACE[verb] : undefined;
    if (spec === undefined) {
        throw new Error(`cli-surface: verb "${verb}" has no declared flag spec. Declare it in src/cli-surface.cts ` +
            '(CLI_SURFACE) before reading it through specFor().');
    }
    return spec;
}
/** True when `verb` is declared, or a declared key is one of its sub-verbs (`verb.<sub>`). */
function isCovered(verb) {
    const prefix = `${verb}.`;
    const keys = Object.keys(exports.CLI_SURFACE);
    return keys.some((k) => k === verb || k.startsWith(prefix));
}
/**
 * The dispatchable verb universe: gsd-tools `HOST_COMMAND_ROUTERS` keys, the
 * capability-registry `commandFamilies` keys, and the command-aliases
 * canonicals. `gsd-tools.cjs` is required lazily, from the compiled location
 * (`gsd-core/bin/lib/`), because it is the CLI entry module.
 */
function verbUniverse() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const gsdTools = require('../gsd-tools.cjs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const capabilityRegistry = require('./capability-registry.cjs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const aliases = require('./command-aliases.cjs');
    // main() runs run-with-timeout itself, before the host table (#6090).
    const universe = new Set([...gsdTools.hostCommandNames(), 'run-with-timeout']);
    for (const family of Object.keys(capabilityRegistry.commandFamilies))
        universe.add(family);
    for (const [name, list] of Object.entries(aliases)) {
        if (!name.endsWith('_COMMAND_ALIASES') || !Array.isArray(list))
            continue;
        for (const entry of list) {
            if (typeof entry.canonical === 'string')
                universe.add(entry.canonical);
        }
    }
    return [...universe].filter((verb) => !exports.REFUSED_VERBS.includes(verb)).sort();
}
/**
 * A declared verb's flags and its positional words from `args[from..]` (`from`
 * 2 skips the family and subcommand tokens). A rejected call goes to `fail`.
 */
function readVerbArgs(args, verb, fail, from = 2) {
    const spec = specFor(verb);
    const flags = projection.parseNamedArgsOrExit(args, spec, fail);
    return { flags, words: projection.positionalWords(args, spec, from) };
}
/** A refusal of `readVerbArgs`, held for a handler that words it in its own family's way. */
class VerbRefusal extends Error {
}
/**
 * The flags of a library handler, which receives the argv after the verb tokens and answers a refusal
 * itself (the `worktree` family exits 2 and writes through its injected stream).
 */
function readHandlerFlags(args, verb) {
    try {
        return readVerbArgs([...verb.split('.'), ...args], verb, (message) => { throw new VerbRefusal(message); });
    }
    catch (err) {
        if (err instanceof VerbRefusal)
            return { refusal: err.message };
        throw err;
    }
}
