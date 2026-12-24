'use strict';
/**
 * External-job command router (ADR-959 capability command, #7282): installed
 * projects reach the scheduler adapter here, not by a project-relative path.
 * Flags come from the argv seam (ADR-4909); the adapter parses none on this route.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import commandArgProjection = require('./command-arg-projection.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: CommonJS require, as in every router
import cliSurface = require('./cli-surface.cjs');

const { parseNamedArgsOrExit } = commandArgProjection;
const { specFor } = cliSurface;
const { ERROR_REASON } = io;
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;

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
  const run = (sub: string) => (): void => {
    const flags = parseNamedArgsOrExit(args, specFor(`external-job.${sub}`), error);
    // The spec cannot require tokens after `--` or a non-empty list, so both are refused here.
    if (sub === 'submit') {
      if ((flags['--'] as string[]).length === 0) error('submit requires an sbatch command after --', ERROR_REASON.USAGE);
      if (!/[^,\s]/.test(flags.expected as string)) error('submit requires --expected (comma-separated artifact paths)', ERROR_REASON.USAGE);
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7282: loaded only for a known subcommand
    const adapter = require('../../../scripts/slurm-adapter.cjs') as SlurmAdapter;
    try {
      adapter.run(sub, flags, cwd);
    } catch (e) {
      // The adapter throws its own ExitError class, which the dispatcher would print as a crash.
      if (!(e instanceof adapter.ExitError)) throw e;
      error(e.message);
    }
  };
  routeCjsCommandFamily({
    args,
    subcommands: ['poll', 'show', 'submit'],
    handlers: { poll: run('poll'), show: run('show'), submit: run('submit') },
    unknownMessage: (_sub: string, available: string[]) => `Usage: external-job <${available.join('|')}> ...`,
    error,
    cwd,
  });
}

export = { routeExternalJobCommand };
