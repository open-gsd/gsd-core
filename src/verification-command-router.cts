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

import type { ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
import { readVerbArgs } from './cli-surface.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: execute-run.cjs is an export= CommonJS module
import executeRun = require('./execute-run.cjs');

// ─── Types ────────────────────────────────────────────────────────────────────

interface VerificationModule {
  cmdVerificationStatus(ctx: ProjectContext, phaseDirArg: string | undefined, raw: boolean): void;
  cmdVerificationAllSummarized(ctx: ProjectContext, args: string[], raw: boolean): void;
  cmdVerificationResolveFile(ctx: ProjectContext, phaseDirArg: string | undefined, raw: boolean): void;
  cmdVerificationFingerprint(ctx: ProjectContext, args: string[], raw: boolean): void;
  cmdVerificationAppendAudit(ctx: ProjectContext, args: string[], raw: boolean): void;
}

interface RouteVerificationCommandOptions {
  verification: VerificationModule;
  args: string[];
  cwd: string;
  /** #6820: the ProjectContext the dispatcher resolved once for this process. */
  ctx: ProjectContext;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** #7879: set when the call took `--run`. */
  runId?: string;
}

// ─── Implementation ───────────────────────────────────────────────────────────

const VERIFICATION_SUBCOMMANDS = ['status', 'all-summarized', 'resolve-file', 'fingerprint', 'append-audit'];

function routeVerificationCommand({
  verification,
  args,
  ctx,
  raw,
  error,
  runId,
}: RouteVerificationCommandOptions): void {
  const word = (verb: string) => readVerbArgs(args, verb, error).words[0];
  // #7879: the run gives the phase folder, the filters, the plan index and the roadmap checkbox.
  const allSummarizedOfRun = (id: string): void => {
    if (args.length > 2) {
      error('verification all-summarized takes no other argument with --run', io.ERROR_REASON.FLAG_CONFLICT);
      return;
    }
    const answered = executeRun.allSummarized(ctx, id);
    if (!answered.ok) error(answered.message, answered.reason);
    else io.output(answered.value, raw);
  };

  // The verbs with flags take the whole argv and read it through their spec (src/verification.cts).
  routeCjsCommandFamily({
    args,
    cwd: ctx.projectRoot,
    subcommands: VERIFICATION_SUBCOMMANDS,
    unsupported: {},
    error,
    unknownMessage: (_subcommand: string, available: string[]) =>
      `Unknown verification subcommand. Available: ${available.join(', ')}`,
    handlers: {
      status: () => verification.cmdVerificationStatus(ctx, word('verification.status'), raw),
      'all-summarized': () => (runId === undefined
        ? verification.cmdVerificationAllSummarized(ctx, args, raw)
        : allSummarizedOfRun(runId)),
      'resolve-file': () => verification.cmdVerificationResolveFile(ctx, word('verification.resolve-file'), raw),
      fingerprint: () => verification.cmdVerificationFingerprint(ctx, args, raw),
      'append-audit': () => verification.cmdVerificationAppendAudit(ctx, args, raw),
    },
  });
}

export = {
  routeVerificationCommand,
};
