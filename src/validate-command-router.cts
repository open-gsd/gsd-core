/**
 * Manifest-backed validate subcommand router.
 * Keeps gsd-tools.cjs thin while preserving existing command semantics.
 *
 * Phase 6: validate.consistency, validate.health, validate.agents are
 * dispatched via executeForCjs when the SDK is available. CJS fallback
 * retained when:
 * - GSD_WORKSTREAM is active (workstream-scoped requests fall through to CJS).
 * - SDK is unavailable (build not present).
 *
 * CJS-only subcommands:
 * - context: complex inline logic using classifyContextUtilization and
 *   output formatting that has no direct SDK counterpart. Remains CJS-native.
 *
 * SDK-only (unsupported in CJS router): none.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/validate-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { VALIDATE_SUBCOMMANDS } from './command-aliases.cjs';
import { formatGsdSlash, resolveRuntime } from './runtime-slash.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
import { readVerbArgs } from './cli-surface.cjs';
import { classifyContextUtilization, STATES } from './context-utilization.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

interface VerifyModule {
  cmdValidateConsistency(ctx: unknown, raw: boolean): void;
  cmdValidateHealth(ctx: unknown, opts: { repair: boolean; backfill: boolean }, raw: boolean): void;
  cmdValidateAgents(ctx: unknown, raw: boolean): void;
}

interface RouteValidateCommandOptions {
  verify: VerifyModule;
  args: string[];
  cwd: string;
  raw: boolean;
  output: (result: unknown, raw: boolean, rawValue?: unknown) => void;
  error: (message: string) => void;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
}

// ─── Implementation ───────────────────────────────────────────────────────────

function routeValidateCommand({ verify, args, cwd, raw, output: outputFn, error, ctx }: RouteValidateCommandOptions): void {
  const read = (verb: string) => readVerbArgs(args, verb, error);

  routeCjsCommandFamily({
    args,
    cwd,
    subcommands: VALIDATE_SUBCOMMANDS,
    unsupported: {},
    error,
    unknownMessage: (_subcommand: string, available: string[]) => `Unknown validate subcommand. Available: ${available.join(', ')}`,
    handlers: {
      consistency: () => {
        read('validate.consistency');
        verify.cmdValidateConsistency(ctx, raw);
      },
      // Keep health on CJS for now so fix hints are rendered via runtime-slash
      // helpers (codex expects $gsd-* command shape).
      health: () => {
        const { flags } = read('validate.health');
        verify.cmdValidateHealth(ctx, { repair: flags['repair'] === true, backfill: flags['backfill'] === true }, raw);
      },
      agents: () => {
        read('validate.agents');
        verify.cmdValidateAgents(ctx, raw);
      },
      // context: CJS-only — complex inline logic using classifyContextUtilization
      // with custom output formatting that has no direct SDK counterpart.
      context: () => {
        const opts = read('validate.context').flags;
        const threadCmd = String(formatGsdSlash('thread', resolveRuntime(cwd)));
        const RECOMMENDATIONS: Record<string, string | null> = {
          [STATES.HEALTHY]: null,
          [STATES.WARNING]: `Context is approaching the fracture zone — consider ${threadCmd} to continue in a fresh window.`,
          [STATES.CRITICAL]: `Reasoning quality may degrade past 70% utilization (fracture point). Run ${threadCmd} now to preserve output quality.`,
        };
        let classified: ReturnType<typeof classifyContextUtilization>;
        try {
          classified = classifyContextUtilization(Number(opts['tokens-used']), Number(opts['context-window']));
        } catch (e) {
          const msg = (e as Error).message;
          const flag = /tokensUsed/.test(msg) ? '--tokens-used' : '--context-window';
          error(`${flag} must be a non-negative integer (window > 0), got the values supplied`);
          return;
        }
        const result = { ...classified, recommendation: RECOMMENDATIONS[classified.state] };
        if (opts['json'] === true) {
          outputFn(result, raw);
        } else {
          const lines = [`Context utilization: ${result.percent}% (${result.state})`];
          if (result.recommendation) lines.push(result.recommendation);
          outputFn(result, true, lines.join('\n'));
        }
      },
    },
  });
}

export = {
  routeValidateCommand,
};
