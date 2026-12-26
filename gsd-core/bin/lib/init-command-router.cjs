"use strict";
/**
 * Manifest-backed init subcommand router.
 * Keeps gsd-tools.cjs thin while preserving existing command semantics.
 *
 * Phase 6: all init.* subcommands have SDK equivalents and are dispatched
 * via executeForCjs (the sync bridge). CJS fallback retained when:
 * - GSD_WORKSTREAM is active (workstream-scoped requests fall through to CJS).
 * - SDK is unavailable (build not present).
 *
 * CJS-only subcommands: none.
 * SDK-only (unsupported in CJS router): none.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/init-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */
const command_aliases_cjs_1 = require("./command-aliases.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cjsCommandRouterAdapter = require("./cjs-command-router-adapter.cjs");
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
const command_arg_projection_cjs_1 = require("./command-arg-projection.cjs");
const cli_surface_cjs_1 = require("./cli-surface.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
const quickResume = require("./quick-resume.cjs");
const { splitQuickResumeArgs, assertQuickResumeArgs } = quickResume;
function routeInitCommand({ init, args, raw, error, ctx }) {
    const read = (verb) => {
        const { flags, words } = (0, cli_surface_cjs_1.readVerbArgs)(args, verb, error);
        return { flags: flags, words };
    };
    // #3865: the phase-taking init.* queries accept the phase as a word or as `--phase <N>` / `--phase=<N>`, so
    // a valueless --phase is a usage error naming the flag and never a silent `phase_found:false`. No phase at
    // all stays `undefined`, the commands' no-position-given input.
    const readPhase = (verb, compare) => {
        const { flags } = read(verb);
        const named = (0, command_arg_projection_cjs_1.phaseArg)(args, (0, cli_surface_cjs_1.specFor)(verb), 2, compare);
        if (!named.ok) {
            error(named.reason, named.exitReason);
            throw new Error(`${verb}: error() returned instead of exiting`);
        }
        return { flags, phase: named.phase ?? undefined };
    };
    routeCjsCommandFamily({
        args,
        subcommands: command_aliases_cjs_1.INIT_SUBCOMMANDS,
        unsupported: {},
        error,
        unknownMessage: (_subcommand, available) => `Unknown init workflow: ${_subcommand}\nAvailable: ${available.join(', ')}`,
        handlers: {
            // #2932/#2992: `parseNamedArgs` never yields `undefined` for an absent
            // flag (value-flags default to `null`, booleanFlags default to `false`);
            // `buildSectionManifestField`'s flags-Set builder (src/init.cts) is the
            // single source of truth for flag ABSENCE and gates on value truthiness,
            // so the values are passed through here uncoerced.
            'execute-phase': () => {
                // `wave` is an optionalValueFlags entry, not a booleanFlags entry:
                // `--wave N` is a documented, shipped form (commands/gsd/execute-phase.md:4,48)
                // whose value is consumed by the workflow layer
                // (gsd-core/workflows/execute-phase.md:84), not by this CLI seam — see
                // NamedArgSpec.optionalValueFlags in command-arg-projection.cts.
                const { flags, phase } = readPhase('init.execute-phase');
                init.cmdInitExecutePhase(ctx, phase, raw, {
                    validate: flags['validate'],
                    tdd: flags['tdd'],
                    wave: flags['wave'],
                });
            },
            'plan-phase': () => {
                const { flags, phase } = readPhase('init.plan-phase');
                init.cmdInitPlanPhase(ctx, phase, raw, {
                    validate: flags['validate'],
                    tdd: flags['tdd'],
                    granularity: flags['granularity'],
                    prd: flags['prd'],
                    ingest: flags['ingest'],
                    'research-phase': flags['research-phase'],
                    reviews: flags['reviews'],
                    chunked: flags['chunked'],
                    'skip-prior-verify-commands': flags['skip-prior-verify-commands'],
                });
            },
            'new-project': () => {
                const { flags } = read('init.new-project');
                init.cmdInitNewProject(ctx, raw, { auto: flags['auto'] });
            },
            'new-milestone': () => {
                const { flags } = read('init.new-milestone');
                init.cmdInitNewMilestone(ctx, raw, {
                    'reset-phase-numbers': flags['reset-phase-numbers'],
                });
            },
            onboard: () => {
                const { flags } = read('init.onboard');
                init.cmdInitOnboard(ctx, raw, { fast: flags['fast'], text: flags['text'] });
            },
            quick: () => {
                // #3180 Decision 4a / L2 (ADR-3473 §8.4): `positionals: 'rest'` because
                // everything after `init quick` is a free-text description — strict
                // undeclared-flag rejection would break
                // `/gsd-quick add a --dry-run option`, which works today.
                // #6530: `--resume <slug>` / `--resume=<slug>` names an existing task (src/quick-resume.cts).
                const { flags } = read('init.quick');
                const split = splitQuickResumeArgs(args.slice(2));
                // #2994: `args.slice(2)` is the free-text description, but section-manifest
                // gating (buildSectionManifestField, src/init.cts) now requires forwarding
                // --discuss/--research/--validate/--full alongside it — a plain `.join(' ')`
                // would otherwise fold those recognized flag tokens straight into the
                // description text. Strip them before joining so the description stays
                // exactly what it was before this workflow started forwarding flags.
                const quickFlagTokens = new Set(((0, cli_surface_cjs_1.specFor)('init.quick').booleanFlags ?? []).map((flag) => `--${flag}`));
                const description = split.descriptionTokens
                    .filter((token) => !quickFlagTokens.has(token))
                    .join(' ');
                assertQuickResumeArgs(split.resumeCount, description);
                init.cmdInitQuick(ctx, description, raw, {
                    resume: flags['resume'],
                    discuss: flags['discuss'],
                    research: flags['research'],
                    validate: flags['validate'],
                    full: flags['full'],
                });
            },
            // #3676 (Phase 4, epic #3344): `init.quick-batch` supplies model
            // profiles/commit_docs/roadmap-existence/section_manifest — batch
            // creation itself is the `quick-batch create` verb's job (wraps
            // `createBatch`, src/quick-batch.cts). No free-text description to
            // strip: `--research`/`--validate` are the only recognized flags
            // (`--discuss`/`--full` are rejected upstream by `parseQuickBatchArgs`
            // before this init bundle is ever reached).
            'quick-batch': () => {
                const { flags } = read('init.quick-batch');
                init.cmdInitQuickBatch(ctx, raw, {
                    research: flags['research'],
                    validate: flags['validate'],
                });
            },
            // A verb that takes no flag is still read, so a flag or stray word is refused (ADR-3473 §8.4).
            'ingest-docs': () => {
                read('init.ingest-docs');
                init.cmdInitIngestDocs(ctx, raw);
            },
            resume: () => {
                read('init.resume');
                init.cmdInitResume(ctx, raw);
            },
            'verify-work': () => init.cmdInitVerifyWork(ctx, readPhase('init.verify-work').phase, raw),
            'phase-op': () => init.cmdInitPhaseOp(ctx, readPhase('init.phase-op').phase, raw),
            'code-review': () => {
                const { flags, phase } = readPhase('init.code-review');
                init.cmdInitCodeReview(ctx, phase, raw, { fix: flags['fix'] });
            },
            review: () => init.cmdInitReview(ctx, readPhase('init.review').phase, raw, {}),
            'discuss-phase-assumptions': () => {
                const { flags, phase } = readPhase('init.discuss-phase-assumptions');
                init.cmdInitDiscussPhaseAssumptions(ctx, phase, raw, { auto: flags['auto'] });
            },
            // `init todos` takes an area, not a phase: its two values are compared as text.
            todos: () => init.cmdInitTodos(ctx, readPhase('init.todos', { noun: 'areas', same: (a, b) => a === b }).phase, raw),
            'milestone-op': () => {
                read('init.milestone-op');
                init.cmdInitMilestoneOp(ctx, raw);
            },
            'map-codebase': () => {
                read('init.map-codebase');
                init.cmdInitMapCodebase(ctx, raw);
            },
            progress: () => {
                const { flags } = read('init.progress');
                init.cmdInitProgress(ctx, raw, { forensic: flags['forensic'] });
            },
            // Keep manager on CJS for now so runtime-specific command rendering
            // (e.g. $gsd-* for codex) stays consistent with runtime-slash helpers.
            manager: () => {
                read('init.manager');
                init.cmdInitManager(ctx, raw);
            },
            'complete-milestone': () => {
                read('init.complete-milestone');
                init.cmdInitCompleteMilestone(ctx, raw);
            },
            autonomous: () => {
                const { flags } = read('init.autonomous');
                init.cmdInitAutonomous(ctx, raw, {
                    converge: flags['converge'],
                    'cross-ai': flags['cross-ai'],
                });
            },
            'docs-update': () => {
                read('init.docs-update');
                init.cmdInitDocsUpdate(ctx, raw, {});
            },
            update: () => {
                const { flags } = read('init.update');
                init.cmdInitUpdate(ctx, raw, { next: flags['next'], rc: flags['rc'] });
            },
            transition: () => {
                read('init.transition');
                init.cmdInitTransition(ctx, raw, {});
            },
            debug: () => {
                const { flags } = read('init.debug');
                init.cmdInitDebug(ctx, raw, { diagnose: flags['diagnose'] });
            },
            'new-workspace': () => {
                read('init.new-workspace');
                init.cmdInitNewWorkspace(ctx, raw);
            },
            'list-workspaces': () => {
                read('init.list-workspaces');
                init.cmdInitListWorkspaces(ctx, raw);
            },
            'remove-workspace': () => init.cmdInitRemoveWorkspace(ctx, read('init.remove-workspace').words[0], raw),
        },
    });
}
module.exports = {
    routeInitCommand,
};
