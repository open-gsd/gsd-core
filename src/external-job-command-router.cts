'use strict';
/**
 * External-job command router (ADR-959 capability command, #7282): installed
 * projects reach the scheduler adapter here, not by a project-relative path.
 * Flags come from the argv seam (ADR-4909); the adapter parses none on this route.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import commandArgProjection = require('./command-arg-projection.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import cliSurface = require('./cli-surface.cjs');

const { ERROR_REASON } = io;
const { parseNamedArgsOrExit } = commandArgProjection;
const { specFor } = cliSurface;

interface SlurmAdapter {
  run(sub: string, flags: Record<string, unknown>, cwd: string): number;
  ExitError: new (code: number, message?: string) => Error;
}

interface RouteExternalJobCommandOptions {
  args: string[];
  cwd: string;
  error: (message: string, reason?: string) => void;
}

function routeExternalJobCommand({ args, cwd, error }: RouteExternalJobCommandOptions): void {
  const sub = args[1];
  if (sub !== 'submit' && sub !== 'poll' && sub !== 'show') {
    error('Usage: external-job <submit|poll|show> ...', sub === undefined ? ERROR_REASON.USAGE : ERROR_REASON.SDK_UNKNOWN_COMMAND);
    return;
  }
  const flags = parseNamedArgsOrExit(args, specFor(`external-job.${sub}`), error);
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
  const adapter = require('../../../scripts/slurm-adapter.cjs') as SlurmAdapter;
  try {
    adapter.run(sub, flags, cwd);
  } catch (e) {
    // The adapter throws its own ExitError class, which the dispatcher would print as a crash.
    if (!(e instanceof adapter.ExitError)) throw e;
    error(e.message, ERROR_REASON.USAGE);
  }
}

export = { routeExternalJobCommand };
