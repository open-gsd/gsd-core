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

import { PHASES_SUBCOMMANDS } from './command-aliases.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
import { readVerbArgs, specFor } from './cli-surface.cjs';
import { phaseFlagArg } from './command-arg-projection.cjs';
import type { ScalarNamedArgs } from './command-arg-projection.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

interface PhaseListOptions {
  type: string | null;
  phase: string | null;
  includeArchived: boolean;
}

interface PhaseModule {
  cmdPhasesList(ctx: unknown, options: PhaseListOptions, raw: boolean): void;
}

interface MilestoneModule {
  cmdPhasesClear(ctx: unknown, raw: boolean, flags: ScalarNamedArgs): void;
}

interface RoutePhasesCommandOptions {
  phase: PhaseModule;
  milestone: MilestoneModule;
  args: string[];
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** The resolved ProjectContext (ADR-4908). Only `projectRoot` is typed here: lint forbids importing project-context in a router, and the verb checks the rest. */
  ctx: { readonly projectRoot: string };
}

// ─── Implementation ───────────────────────────────────────────────────────────

function routePhasesCommand({ phase, milestone, args, raw, error, ctx }: RoutePhasesCommandOptions): void {
  routeCjsCommandFamily({
    args,
    cwd: ctx.projectRoot,
    // #2684: `phases archive` is deliberately excluded — it is an internal
    // subcommand that milestone.complete forwards to, not a public surface.
    subcommands: PHASES_SUBCOMMANDS.filter((s) => s !== 'archive'),
    error,
    unknownMessage: (_subcommand: string, available: string[]) => `Unknown phases subcommand. Available: ${available.join(', ')}`,
    handlers: {
      list: () => {
        const { flags } = readVerbArgs(args, 'phases.list', error);
        // Two different --phase values are refused, not read as the first.
        const named = phaseFlagArg(args, specFor('phases.list'), 'phase');
        if (!named.ok) {
          error(named.reason, named.exitReason);
          return;
        }
        const options: PhaseListOptions = {
          type: flags['type'] as string | null,
          phase: named.phase,
          includeArchived: flags['include-archived'] === true,
        };
        phase.cmdPhasesList(ctx, options, raw);
      },
      clear: () => milestone.cmdPhasesClear(ctx, raw, readVerbArgs(args, 'phases.clear', error).flags as ScalarNamedArgs),
    },
  });
}

export = {
  routePhasesCommand,
};
