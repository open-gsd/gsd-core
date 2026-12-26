'use strict';
/**
 * Audit command routers — CLI dispatchers for `gsd-tools audit-uat` and
 * `gsd-tools audit-open`.
 *
 * ADR-959 (phase 4d-impl-3): audit command family cutover.
 * Extracted from the hardcoded `case 'audit-uat':` and `case 'audit-open':`
 * arms in gsd-tools.cjs.  Behaviour is preserved byte-for-behaviour from the
 * prior inline cases; the dispatch path now flows:
 *   default → dispatchCapabilityCommand →
 *   require(audit-command-router.cjs) → routeAuditUat | routeAuditOpen.
 *
 * Router signatures: { args, cwd, raw, error } — identical to the existing
 * host routers.  No new handler/arg convention; the capability registry
 * discovers these routers by name.
 *
 * Test seam: pass `_uat` / `_audit` / `_core` in the options object to inject
 * recording mocks instead of the real modules.  The `_`-prefix follows the
 * repo's established seam convention (see graphify-command-router.cts).
 * Production callers omit them.
 *
 * Lazy requires: uat.cjs and audit.cjs are required INSIDE each route function
 * so the unneeded module is never loaded (preserves equivalence with the old
 * inline case arms which each required only their own module).
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const io = require("./io.cjs");
// Phase 2 (#1646): route through the Hub per ADR-959 §III(B) line 75.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cjsCommandRouterAdapter = require("./cjs-command-router-adapter.cjs");
const { routeHubCommandFamily } = cjsCommandRouterAdapter;
const cli_surface_cjs_1 = require("./cli-surface.cjs");
const command_arg_projection_cjs_1 = require("./command-arg-projection.cjs");
/**
 * A file system error message holds the raw path, so it is escaped before it
 * can reach the terminal (#7419).
 */
function withEscapedPathErrors(run) {
    try {
        run();
    }
    catch (err) {
        if (err instanceof Error && typeof err.path === 'string') {
            err.message = io.formatDiagnosticToken(err.message);
        }
        throw err;
    }
}
// ─── routeAuditUat ────────────────────────────────────────────────────────────
function routeAuditUat({ args, cwd, raw, error, ctx, _uat }) {
    // The verb takes no flag; its one word is the subcommand, so the Hub still names an unknown one.
    (0, cli_surface_cjs_1.readVerbArgs)(args, 'audit-uat', error, 1);
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
    const u = _uat ?? require('./uat.cjs');
    // Phase 2 (#1646): routes through the Hub for uniform observability and
    // HandlerFailure taxonomy. audit-uat has no subcommands — a synthetic 'run'
    // defaultSubcommand gives the Hub a single-handler manifest. The dispatch is
    // trivial but the observability seam (DispatchEvent, GSD_AUDIT=1 trace) is
    // now consistent with graphify/intel/host routers.
    routeHubCommandFamily({
        family: 'audit-uat',
        args,
        subcommands: ['run'],
        defaultSubcommand: 'run',
        handlers: {
            run: () => withEscapedPathErrors(() => u.cmdAuditUat(ctx, raw)),
        },
        unknownMessage: (subcommand) => `Unknown audit-uat subcommand: "${subcommand}". audit-uat takes no subcommands.`,
        error,
        cwd,
        raw,
    });
}
// ─── routeAuditOpen ──────────────────────────────────────────────────────────
function routeAuditOpen({ args, cwd, raw, error, _audit, _core, ctx }) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
    const a = _audit ?? require('./audit.cjs');
    const c = _core ?? io;
    // Phase 2 (#1646): routes through the Hub for uniform observability.
    // A flag is not a subcommand, so the Hub sees the words only and each verb reads its own flags from the
    // whole argv. `run` then branches on --json for the two output shapes (JSON object vs formatted report).
    const words = (0, command_arg_projection_cjs_1.positionalWords)(args, (0, cli_surface_cjs_1.specFor)('audit-open.acknowledge'), 1);
    // An undeclared flag is named before an unknown subcommand: its value may be the word the Hub would see.
    if (words[0] !== 'acknowledge')
        (0, cli_surface_cjs_1.readVerbArgs)(args, 'audit-open', error, 1);
    routeHubCommandFamily({
        family: 'audit-open',
        args: ['audit-open', ...words],
        subcommands: ['run', 'acknowledge'],
        defaultSubcommand: 'run',
        handlers: {
            run: () => {
                const { flags } = (0, cli_surface_cjs_1.readVerbArgs)(args, 'audit-open', error, 1);
                const result = a.auditOpenArtifacts(ctx);
                if (flags['json'] === true) {
                    // io.output JSON-stringifies its first arg; pass the object directly.
                    c.output(result, raw);
                }
                else {
                    // Human-readable report must bypass JSON encoding — use the rawValue
                    // form (third arg) which io.output emits verbatim.
                    c.output(null, true, a.formatAuditReport(result));
                }
            },
            // #3458 follow-up (design point A4): `audit-open acknowledge --category
            // ... --milestone ...` writes/refreshes an `audit_acknowledged`
            // suppression marker, reading the whole argv through its spec.
            acknowledge: () => withEscapedPathErrors(() => a.cmdAuditAcknowledge(ctx, args, raw)),
        },
        unknownMessage: (subcommand) => `Unknown audit-open subcommand: "${subcommand}". Available: run (default, use --json for JSON output), acknowledge.`,
        error,
        cwd,
        raw,
    });
}
module.exports = {
    routeAuditUat,
    routeAuditOpen,
};
