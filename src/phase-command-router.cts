/**
 * Manifest-backed phase subcommand router.
 * Keeps gsd-tools.cjs thin while preserving existing command semantics.
 *
 * Unsupported in this router:
 * - scaffold: routed through top-level scaffold command.
 *
 * CJS-only subcommands: mvp-mode, tdd-applicable (dispatched directly, before hub).
 *
 * #3788: dispatch is mediated by CommandRoutingHub. The public entry point
 * and observable CLI behaviour are unchanged.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/phase-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { PHASE_SUBCOMMANDS } from './command-aliases.cjs';
import { parseNamedArgs, phaseArg, positionalWords } from './command-arg-projection.cjs';
import { readVerbArgs, specFor } from './cli-surface.cjs';

// ─── CommandRoutingHub (issue #3788, simplified in #175, typed in #176) ───────
// eslint-disable-next-line @typescript-eslint/no-require-imports
import commandRoutingHub = require('./command-routing-hub.cjs');
const { createHub, ERROR_KINDS, makeInvalidArgs } = commandRoutingHub;
// #2620 (ADR-0174 §6): inject the reference DispatchLogger on the live phase
// dispatch path, but only when observability is opt-in enabled; otherwise the
// Hub stays byte-for-byte silent via its no-op fallback. #4975: the opt-in is
// GSD_AUDIT=1 or `audit.enabled` in the project config — resolveDispatchLogger
// owns that whole decision for every live seam.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import observabilityLogger = require('./observability/logger.cjs');
const { resolveDispatchLogger } = observabilityLogger;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5178: io.cjs is an export= CommonJS module
import io = require('./io.cjs');
const { ERROR_REASON } = io;

// ─── Types ────────────────────────────────────────────────────────────────────

interface PhaseHandlers {
  cmdPhaseMvpMode: (ctx: unknown, phaseNum: string | undefined, cliFlag: boolean, raw: boolean) => void;
  cmdPhaseTddApplicable: (ctx: unknown, planPath: string | undefined, cliFlag: boolean, raw: boolean, runTdd?: boolean) => void;
  cmdPhaseNextDecimal: (ctx: unknown, arg: string | undefined, raw: boolean) => void;
  cmdPhaseAdd: (ctx: unknown, desc: string, raw: boolean, customId: string | null) => void;
  cmdPhaseAddBatch: (ctx: unknown, descriptions: string[], raw: boolean) => void;
  refusePhaseAddBatchId: (ctx: unknown) => void;
  cmdPhaseInsert: (
    ctx: unknown,
    pos: string | undefined,
    desc: string,
    raw: boolean,
    allocation?: 'nested' | 'sibling',
  ) => void;
  cmdPhaseRemove: (ctx: unknown, phaseNum: string, opts: { force: boolean; startedAt?: number }, raw: boolean) => void;
  cmdPhaseComplete: (ctx: unknown, phaseNum: string | undefined, raw: boolean) => void;
  cmdPhaseUatPassed: (ctx: unknown, phaseNum: string | undefined, raw: boolean, opts?: { policy?: { requireVerification?: boolean; uatOnly?: boolean } }) => void;
  cmdPhaseListPlans: (ctx: unknown, phaseNum: string | undefined, raw: boolean) => void;
}

interface RoutePhaseCommandOptions {
  phase: PhaseHandlers;
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
  /** When the command started, in ms since the epoch (#7521). */
  commandStartedAt?: number;
  /** `run` is set when the command took `--run` (#7877). */
  workstreamContext?: { run?: { record: { values: Record<string, unknown> } } } | null;
}

// ─── Implementation ───────────────────────────────────────────────────────────

function routePhaseCommand({ phase, args, cwd, raw, error, ctx, commandStartedAt, workstreamContext }: RoutePhaseCommandOptions): void {
  // ── Unsupported subcommands ─────────────────────────────────────────────────
  // Resolved before dispatch so the error message stays deterministic.
  const UNSUPPORTED: Record<string, string> = {
    scaffold: 'phase scaffold is routed through the top-level scaffold command.',
  };

  const subcommand = args[1];

  if (subcommand && UNSUPPORTED[subcommand]) {
    error(UNSUPPORTED[subcommand], ERROR_REASON.SDK_UNKNOWN_COMMAND);
    return;
  }

  // ── No subcommand → reject early with helpful error ────────────────────────
  // Pre-#3788 code resolved unknown subcommands via routeCjsCommandFamily which
  // fell through to error() when no handler matched (including undefined).
  // Post-#3788 the hub's manifest check is skipped for falsy subcommand, so we
  // must guard here to preserve the deterministic "Available: ..." error message.
  if (!subcommand) {
    const available = PHASE_SUBCOMMANDS.filter(s => !UNSUPPORTED[s]).join(', ');
    error(`Unknown phase subcommand. Available: ${available}`, ERROR_REASON.SDK_MISSING_ARG);
    return;
  }

  // ── CJS-only subcommands (dispatched directly, before hub) ─────────────────
  // `mvp-mode` has a CJS-native implementation in phase.cmdPhaseMvpMode that
  // differs from the SDK query layer (different ROADMAP scan + error codes).
  // Dispatch it early to preserve pre-migration observable behaviour (correct
  // exit code, correct JSON error reason code, correct ROADMAP scan).
  if (subcommand === 'mvp-mode') {
    const { flags, words } = readVerbArgs(args, 'phase.mvp-mode', error);
    phase.cmdPhaseMvpMode(ctx, words[0], flags['cli-flag'] === true, raw);
    return;
  }

  // `tdd-applicable` (#4273): same CJS-native dispatch shape as `mvp-mode`
  // immediately above — a precedence cascade over plan/task/config sources
  // with its own typed JSON result, not routed through the SDK query layer.
  if (subcommand === 'tdd-applicable') {
    const { flags, words } = readVerbArgs(args, 'phase.tdd-applicable', error);
    phase.cmdPhaseTddApplicable(ctx, words[0], flags['cli-flag'] === true, raw, workstreamContext?.run?.record.values['tdd'] === true);
    return;
  }

  // A verb's argv through its spec; a refused argv is returned as the Hub's InvalidArgs result.
  const read = (verb: string) => {
    const spec = specFor(verb);
    const parsed = parseNamedArgs(args, spec);
    return parsed.ok
      ? { ok: true as const, flags: parsed.data, words: positionalWords(args, spec, 2) }
      : { ok: false as const, refused: makeInvalidArgs(parsed.arg, parsed.reason, parsed.exitReason) };
  };

  // `phase complete` and `phase list-plans` name the phase as a word or as --phase N (#2201).
  const readPhaseNumber = (verb: string) => {
    const parsed = read(verb);
    if (!parsed.ok) return parsed;
    const named = phaseArg(args, specFor(verb));
    if (!named.ok) return { ok: false as const, refused: makeInvalidArgs(named.arg, named.reason, named.exitReason) };
    if (!named.phase) {
      return { ok: false as const, refused: makeInvalidArgs('--phase', 'phase number required (positional or --phase N)') };
    }
    return { ok: true as const, phase: named.phase };
  };

  // ── Build the CJS registry ──────────────────────────────────────────────────
  // Each handler receives a ctx object from the hub and must return a HubResult.
  const cjsRegistry = {
    phase: {
      'next-decimal': (_ctx: Record<string, unknown>) => {
        const parsed = read('phase.next-decimal');
        if (!parsed.ok) return parsed.refused;
        phase.cmdPhaseNextDecimal(ctx, parsed.words[0], raw);
        return { ok: true as const, data: null };
      },
      add: (_ctx: Record<string, unknown>) => {
        const parsed = read('phase.add');
        if (!parsed.ok) return parsed.refused;
        // The last --id wins.
        const ids = parsed.flags['id'] as string[];
        phase.cmdPhaseAdd(ctx, parsed.words.join(' '), raw, ids[ids.length - 1] ?? null);
        return { ok: true as const, data: null };
      },
      'add-batch': (_ctx: Record<string, unknown>) => {
        // eslint-disable-next-line local/named-args-spec-from-registry -- #5186: the single add's --id is answered by the naming policy, not as an unknown flag
        if (args.includes('--id')) phase.refusePhaseAddBatchId(ctx);
        const parsed = read('phase.add-batch');
        if (!parsed.ok) return parsed.refused;
        const json = parsed.flags['descriptions'] as string | null;
        let descriptions: string[] = parsed.words;
        if (json !== null) {
          // Words beside --descriptions would be dropped, so they are refused.
          if (parsed.words.length > 0) {
            const word = io.formatDiagnosticToken(parsed.words[0]);
            return makeInvalidArgs(parsed.words[0], `unexpected positional argument ${word}`, ERROR_REASON.USAGE);
          }
          try {
            descriptions = JSON.parse(json) as string[];
          } catch {
            return makeInvalidArgs('--descriptions', '--descriptions must be a JSON array');
          }
          if (!Array.isArray(descriptions)) {
            return makeInvalidArgs('--descriptions', '--descriptions must be a JSON array');
          }
        }
        phase.cmdPhaseAddBatch(ctx, descriptions, raw);
        return { ok: true as const, data: null };
      },
      insert: (_ctx: Record<string, unknown>) => {
        const parsed = read('phase.insert');
        if (!parsed.ok) return parsed.refused;
        // #4569: --sibling opts into joining afterPhase's parent decimal level
        // instead of nesting one level deeper.
        phase.cmdPhaseInsert(
          ctx,
          parsed.words[0],
          parsed.words.slice(1).join(' '),
          raw,
          parsed.flags['sibling'] === true ? 'sibling' : 'nested',
        );
        return { ok: true as const, data: null };
      },
      remove: (_ctx: Record<string, unknown>) => {
        const parsed = read('phase.remove');
        if (!parsed.ok) return parsed.refused;
        if (parsed.words.length !== 1) {
          return makeInvalidArgs('<phase-number>', 'phase remove accepts exactly one phase number');
        }
        const startedAt = commandStartedAt === undefined ? {} : { startedAt: commandStartedAt };
        phase.cmdPhaseRemove(ctx, parsed.words[0], { force: parsed.flags['force'] === true, ...startedAt }, raw);
        return { ok: true as const, data: null };
      },
      complete: (_ctx: Record<string, unknown>) => {
        const parsed = readPhaseNumber('phase.complete');
        if (!parsed.ok) return parsed.refused;
        phase.cmdPhaseComplete(ctx, parsed.phase, raw);
        return { ok: true as const, data: null };
      },
      'uat-passed': (_ctx: Record<string, unknown>) => {
        const parsed = read('phase.uat-passed');
        if (!parsed.ok) return parsed.refused;
        const requireVerification = parsed.flags['require-verification'] === true;
        // #4663: evaluate UAT rows only (verification-status blockers skipped).
        const uatOnly = parsed.flags['uat-only'] === true;
        if (requireVerification && uatOnly) {
          return makeInvalidArgs('--uat-only', '--uat-only and --require-verification are mutually exclusive');
        }
        phase.cmdPhaseUatPassed(ctx, parsed.words[0], raw, { policy: { requireVerification, uatOnly } });
        return { ok: true as const, data: null };
      },
      // #1437 — list plan files for a phase
      'list-plans': (_ctx: Record<string, unknown>) => {
        const parsed = readPhaseNumber('phase.list-plans');
        if (!parsed.ok) return parsed.refused;
        phase.cmdPhaseListPlans(ctx, parsed.phase, raw);
        return { ok: true as const, data: null };
      },
    },
  };

  // ── Build manifest (available subcommands for UnknownCommand detection) ─────
  // `availableSubcommands` is what the error message shows. It excludes
  // unsupported commands (already handled above) but does NOT include 'mvp-mode'
  // or 'tdd-applicable' (#4273) because both are absent from PHASE_SUBCOMMANDS
  // and were not shown in the "Available:" list there either.
  //
  // `manifestSubcommands` is the full routing set for the hub — it includes
  // 'mvp-mode' and 'tdd-applicable' (both routed via a handler even without a
  // manifest entry) so the hub's UnknownCommand check passes for them.
  const availableSubcommands = PHASE_SUBCOMMANDS.filter(s => !UNSUPPORTED[s]);
  const manifestSubcommands = ['mvp-mode', 'tdd-applicable', ...availableSubcommands];
  const manifest = { phase: manifestSubcommands };

  // ── Construct hub ──────────────────────────────────────────────────────────
  // #175: Hub is CJS-only — no mode param, no sdkLoader.
  // #2620: wire the reference logger (ADR-0174 §6) only when observability is
  // opt-in enabled; otherwise leave it unset so the Hub stays byte-for-byte
  // silent via its no-op fallback. #4975: GSD_AUDIT=1 or `audit.enabled`.
  const hub = createHub({ cjsRegistry, manifest, logger: resolveDispatchLogger(cwd) });

  // ── Dispatch ────────────────────────────────────────────────────────────────
  const result = hub.dispatch({
    family: 'phase',
    subcommand,
    args: args.slice(2),
    cwd,
    raw,
  });

  // ── Translate result → CLI output / error (adapter responsibility) ──────────
  // CJS handlers call output() themselves (inside phase.cmdPhase*()).
  // No further output call is needed here.
  if (!result.ok) {
    if (result.kind === ERROR_KINDS.UnknownCommand) {
      const available = availableSubcommands.join(', ');
      error(`Unknown phase subcommand. Available: ${available}`, ERROR_REASON.SDK_UNKNOWN_COMMAND);
      return;
    }
    if (result.kind === ERROR_KINDS.InvalidArgs && result.exitReason) {
      error(result.reason, result.exitReason);
      return;
    }
    if (result.kind === ERROR_KINDS.InvalidArgs || result.kind === ERROR_KINDS.HandlerRefusal) {
      // #176: typed payload — reason holds the human-readable message
      error(result.reason);
      return;
    }
    if (result.kind === ERROR_KINDS.VerificationStatusInvalid || result.kind === ERROR_KINDS.LockUnavailable) {
      // #5118, #7517: typed reason survives to the CLI surface
      error(result.message, result.reason);
      return;
    }
    // HandlerFailure: message field
    error(result.message);
    return;
  }
}

export = {
  routePhaseCommand,
};
