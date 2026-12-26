"use strict";
/**
 * Verification-status subcommand router.
 * Routes `verification.status <phaseDir>` to verification.cmdVerificationStatus.
 *
 * Note: `verification` (reads verifier-emitted status) is distinct from `verify`
 * (runs verification checks like plan-structure/artifacts). Keep them separate.
 *
 * ADR-457 build-at-publish: source in src/verification-command-router.cts,
 * compiled to gsd-core/bin/lib/verification-command-router.cjs (gitignored).
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cjsCommandRouterAdapter = require("./cjs-command-router-adapter.cjs");
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
const cli_surface_cjs_1 = require("./cli-surface.cjs");
// ─── Implementation ───────────────────────────────────────────────────────────
const VERIFICATION_SUBCOMMANDS = ['status', 'all-summarized', 'resolve-file', 'fingerprint', 'append-audit'];
function routeVerificationCommand({ verification, args, ctx, raw, error, }) {
    const word = (verb) => (0, cli_surface_cjs_1.readVerbArgs)(args, verb, error).words[0];
    // The verbs with flags take the whole argv and read it through their spec (src/verification.cts).
    routeCjsCommandFamily({
        args,
        subcommands: VERIFICATION_SUBCOMMANDS,
        unsupported: {},
        error,
        unknownMessage: (_subcommand, available) => `Unknown verification subcommand. Available: ${available.join(', ')}`,
        handlers: {
            status: () => verification.cmdVerificationStatus(ctx, word('verification.status'), raw),
            'all-summarized': () => verification.cmdVerificationAllSummarized(ctx, args, raw),
            'resolve-file': () => verification.cmdVerificationResolveFile(ctx, word('verification.resolve-file'), raw),
            fingerprint: () => verification.cmdVerificationFingerprint(ctx, args, raw),
            'append-audit': () => verification.cmdVerificationAppendAudit(ctx, args, raw),
        },
    });
}
module.exports = {
    routeVerificationCommand,
};
