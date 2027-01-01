/**
 * Manifest-backed verify subcommand router.
 * Keeps gsd-tools.cjs thin while preserving existing command semantics.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/verify-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { VERIFY_SUBCOMMANDS } from './command-aliases.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import checkCommandRouter = require('./check-command-router.cjs');
const { routeCheckCommand } = checkCommandRouter;
import { readVerbArgs } from './cli-surface.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

// ADR-4908: the context type comes through the check router, which re-exports it (lint forbids importing project-context here).
type VerifyCtx = Parameters<typeof routeCheckCommand>[0]['ctx'];

interface VerifyModule {
  cmdVerifyPlanStructure(ctx: VerifyCtx, phase: string | undefined, raw: boolean, opts?: { replay?: boolean }): void;
  cmdVerifyPhaseCompleteness(ctx: VerifyCtx, phase: string | undefined, raw: boolean): void;
  cmdVerifyReferences(ctx: VerifyCtx, phase: string | undefined, raw: boolean): void;
  cmdVerifyCommits(ctx: VerifyCtx, args: string[], raw: boolean): void;
  cmdVerifyArtifacts(ctx: VerifyCtx, phase: string | undefined, raw: boolean): void;
  cmdVerifyKeyLinks(ctx: VerifyCtx, phase: string | undefined, raw: boolean): void;
}

interface RouteVerifyCommandOptions {
  verify: VerifyModule;
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string) => void;
  /** The resolved ProjectContext (ADR-4908). */
  ctx: Parameters<typeof routeCheckCommand>[0]['ctx'];
}

// ─── Implementation ───────────────────────────────────────────────────────────

function routeVerifyCommand({ verify, args, raw, error, ctx }: RouteVerifyCommandOptions): void {
  const read = (verb: string) => readVerbArgs(args, verb, error);

  routeCjsCommandFamily({
    args,
    cwd: ctx.projectRoot,
    subcommands: VERIFY_SUBCOMMANDS,
    unsupported: {},
    error,
    unknownMessage: (_subcommand: string, available: string[]) => `Unknown verify subcommand. Available: ${available.join(', ')}`,
    handlers: {
      'plan-structure': () => {
        const { flags, words } = read('verify.plan-structure');
        verify.cmdVerifyPlanStructure(ctx, words[0], raw, { replay: flags['replay'] === true });
      },
      'phase-completeness': () => verify.cmdVerifyPhaseCompleteness(ctx, read('verify.phase-completeness').words[0], raw),
      references: () => verify.cmdVerifyReferences(ctx, read('verify.references').words[0], raw),
      commits: () => verify.cmdVerifyCommits(ctx, read('verify.commits').words, raw),
      artifacts: () => verify.cmdVerifyArtifacts(ctx, read('verify.artifacts').words[0], raw),
      'key-links': () => verify.cmdVerifyKeyLinks(ctx, read('verify.key-links').words[0], raw),
      // The three drift verbs are the `drift` capability's gates (#5219, ADR-5057 §4): each is one gate
      // module (src/gate-{schema,codebase,context}-drift.cts) that the check router formats; this
      // surface hands them to it. `--skip` is this surface's bypass of the schema gate (it reads no
      // GSD_SKIP_SCHEMA_CHECK), carried to the gate as the env flag the check router reads.
      'schema-drift': () => {
        const { flags, words } = read('verify.schema-drift');
        routeCheckCommand({
          args: ['check', 'verify-schema-drift', words[0] ?? ''],
          ctx,
          raw,
          env: flags['skip'] === true ? { GSD_SKIP_SCHEMA_CHECK: 'true' } : {},
        });
      },
      // verify codebase-drift and context-drift are the same gate modules `check verify-<name>`
      // runs (#5219, ADR-5057 §4): this surface hands them to the check router, which formats them.
      'codebase-drift': () => {
        read('verify.codebase-drift');
        routeCheckCommand({ args: ['check', 'verify-codebase-drift'], raw, ctx });
      },
      'context-drift': () =>
        routeCheckCommand({ args: ['check', 'verify-context-drift', read('verify.context-drift').words[0] ?? ''], ctx, raw }),
    },
  });
}

export = {
  routeVerifyCommand,
};
