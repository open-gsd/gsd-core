"use strict";
/**
 * Manifest-backed phases subcommand router.
 * Keeps gsd-tools.cjs thin while preserving current CJS semantics.
 *
 * Unsupported in this router (treated as unknown):
 * - archive: `phases archive` is excluded (#2684) — it is an internal
 *   subcommand that milestone.complete forwards to, not a public surface.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/phases-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */
const command_aliases_cjs_1 = require("./command-aliases.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cjsCommandRouterAdapter = require("./cjs-command-router-adapter.cjs");
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
const cli_surface_cjs_1 = require("./cli-surface.cjs");
const command_arg_projection_cjs_1 = require("./command-arg-projection.cjs");
// ─── Implementation ───────────────────────────────────────────────────────────
function routePhasesCommand({ phase, milestone, args, raw, error, ctx }) {
    routeCjsCommandFamily({
        args,
        // #2684: `phases archive` is deliberately excluded — it is an internal
        // subcommand that milestone.complete forwards to, not a public surface.
        subcommands: command_aliases_cjs_1.PHASES_SUBCOMMANDS.filter((s) => s !== 'archive'),
        error,
        unknownMessage: (_subcommand, available) => `Unknown phases subcommand. Available: ${available.join(', ')}`,
        handlers: {
            list: () => {
                const { flags } = (0, cli_surface_cjs_1.readVerbArgs)(args, 'phases.list', error);
                // Two different --phase values are refused, not read as the first.
                const named = (0, command_arg_projection_cjs_1.phaseFlagArg)(args, (0, cli_surface_cjs_1.specFor)('phases.list'), 'phase');
                if (!named.ok) {
                    error(named.reason, named.exitReason);
                    return;
                }
                const options = {
                    type: flags['type'],
                    phase: named.phase,
                    includeArchived: flags['include-archived'] === true,
                };
                phase.cmdPhasesList(ctx, options, raw);
            },
            clear: () => milestone.cmdPhasesClear(ctx, raw, (0, cli_surface_cjs_1.readVerbArgs)(args, 'phases.clear', error).flags),
        },
    });
}
module.exports = {
    routePhasesCommand,
};
