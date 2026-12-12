'use strict';
/**
 * Graphify command router — CLI subcommand dispatcher for `gsd-tools graphify`.
 *
 * ADR-959 (phase 4d-impl-2) pilot: first real capability command cutover.
 * Extracted from the hardcoded `case 'graphify':` arm in gsd-tools.cjs.
 * Behaviour is preserved byte-for-behaviour from the prior inline case;
 * the dispatch path now flows: default → dispatchCapabilityCommand →
 * require(graphify-command-router.cjs) → routeGraphifyCommand.
 *
 * Router signature: { args, cwd, raw, error } — identical to the 12 existing
 * host routers. No new handler/arg convention; the capability registry
 * discovers this router by name.
 *
 * Arg indexing (preserved exactly from the original case):
 *   args[0] = 'graphify'  (family — matched by dispatchCapabilityCommand)
 *   args[1] = subcommand  (query | status | diff | build)
 *   args[2] = term (query) | 'snapshot' (build snapshot)
 *   args.indexOf('--budget') + 1 = budget value
 *
 * Test seam: pass `_graphify` in the options object to inject a recording mock
 * instead of the real graphify module. The `_`-prefix follows the repo's
 * established seam convention (see other routers). Production callers omit it.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const graphify = require("./graphify.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const io = require("./io.cjs");
// Phase 2 (#1646): route through the Hub per ADR-959 §III(B) line 75.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const commandRoutingHub = require("./command-routing-hub.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cjsCommandRouterAdapter = require("./cjs-command-router-adapter.cjs");
const { output, ERROR_REASON } = io;
const { makeInvalidArgs } = commandRoutingHub;
const { routeHubCommandFamily } = cjsCommandRouterAdapter;
// ─── Implementation ───────────────────────────────────────────────────────────
function routeGraphifyCommand({ args, raw, error, ctx, _graphify }) {
    const g = _graphify ?? graphify;
    // Phase 2 (#1646): routes through the Command Routing Hub per ADR-959 §III(B)
    // line 75. Validation handlers return `makeInvalidArgs(...)` Results (Q2=C,
    // Q4=ii); the Hub → adapter translation preserves ERROR_REASON granularity
    // via the exitReason field (Phase 1, #1644). Success handlers keep direct
    // `output()` calls (audit's formatAuditReport quirk sets this precedent).
    // The unknown-subcommand path is owned by the Hub's manifest check; the
    // adapter passes SDK_UNKNOWN_COMMAND for UnknownCommand Results.
    routeHubCommandFamily({
        family: 'graphify',
        args,
        // Alphabetical order produces a stable, byte-identical `Available:` list
        // in the unknown-subcommand message (matches the pre-conversion text).
        subcommands: ['build', 'diff', 'query', 'status'],
        handlers: {
            query: () => {
                const term = args[2];
                if (!term) {
                    return makeInvalidArgs('term', 'Usage: gsd-tools graphify query <term>', ERROR_REASON.USAGE);
                }
                const budgetIdx = args.indexOf('--budget');
                let budget = null;
                if (budgetIdx !== -1) {
                    const rawBudget = args[budgetIdx + 1];
                    if (rawBudget === undefined || Number.isNaN(parseInt(rawBudget, 10))) {
                        return makeInvalidArgs('--budget', 'Usage: gsd-tools graphify query <term> [--budget <N>]', ERROR_REASON.USAGE);
                    }
                    budget = parseInt(rawBudget, 10);
                }
                output(g.graphifyQuery(ctx, term, { budget }), raw);
            },
            status: () => output(g.graphifyStatus(ctx), raw),
            diff: () => output(g.graphifyDiff(ctx), raw),
            build: () => {
                if (args[2] === 'snapshot') {
                    output(g.writeSnapshot(ctx), raw);
                }
                else {
                    output(g.graphifyBuild(ctx), raw);
                }
            },
        },
        unknownMessage: (subcommand, available) => `Unknown graphify subcommand. Available: ${available.join(', ')}`,
        error,
        cwd: ctx.projectRoot,
        raw,
    });
}
module.exports = {
    routeGraphifyCommand,
};
