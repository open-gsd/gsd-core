/**
 * Manifest-backed state subcommand router.
 * Keeps gsd-tools.cjs thin while preserving existing command semantics.
 *
 * Every subcommand runs the `state.*` handlers directly (no SDK bridge remains in this router). #6896
 * (ADR-4908 section 3): each handler takes the resolved ProjectContext, which the router receives as `ctx` and
 * forwards untouched.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/state-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { STATE_SUBCOMMANDS } from './command-aliases.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
const { routeHubCommandFamily } = cjsCommandRouterAdapter;
import { fieldPairs, phaseArg, phaseFlagArg } from './command-arg-projection.cjs';
import type { PhaseArgResult } from './command-arg-projection.cjs';
import { readVerbArgs, specFor } from './cli-surface.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6542 io.cjs is a CommonJS module
import ioMod = require('./io.cjs');
const { ERROR_REASON } = ioMod;

// ─── Types ────────────────────────────────────────────────────────────────────

// Helper: extract string-only named arg value (value flags never return boolean).
// A repeatable flag is a list (only `state prune`'s keep flags, read directly): undefined, like a switch.
function strArg(opts: Record<string, string | boolean | string[] | null>, key: string): string | null | undefined {
  const v = opts[key];
  if (typeof v === 'boolean' || Array.isArray(v)) return undefined;
  return v;
}

interface StateModule {
  cmdStateLoad(ctx: unknown, raw: boolean): void;
  cmdStateJson(ctx: unknown, raw: boolean): void;
  cmdStateGet(ctx: unknown, field: string | undefined, raw: boolean): void;
  cmdStateUpdate(ctx: unknown, field: string | undefined, value: string | undefined): void;
  cmdStatePatch(ctx: unknown, patches: Record<string, string>, raw: boolean): void;
  cmdStateAdvancePlan(ctx: unknown, raw: boolean): void;
  cmdStateRecordMetric(ctx: unknown, opts: Record<string, string | null | undefined>, raw: boolean): void;
  cmdStateUpdateProgress(ctx: unknown, raw: boolean): void;
  cmdStateAddDecision(ctx: unknown, opts: Record<string, string | null | undefined>, raw: boolean): void;
  cmdStateAddBlocker(ctx: unknown, opts: Record<string, string | null | undefined>, raw: boolean): void;
  cmdStateAddRoadmapEvolution(ctx: unknown, opts: Record<string, string | boolean | null | undefined>, raw: boolean): void;
  cmdStateResolveBlocker(ctx: unknown, text: string | null | undefined, raw: boolean): void;
  cmdStateRecordSession(ctx: unknown, opts: Record<string, string | null | undefined>, raw: boolean): void;
  cmdStateSessionResume(ctx: unknown, opts: Record<string, string | boolean | null | undefined>, raw: boolean): void;
  cmdStateSessions(ctx: unknown, opts: Record<string, string | null | undefined>, raw: boolean): void;
  cmdStateBeginPhase(ctx: unknown, phase: string | null | undefined, name: string | null | undefined, plans: number | null, raw: boolean): void;
  cmdSignalWaiting(ctx: unknown, type: string | null | undefined, question: string | null | undefined, options: string | null | undefined, phase: string | null | undefined, raw: boolean): void;
  cmdSignalResume(ctx: unknown, raw: boolean): void;
  cmdStatePlannedPhase(ctx: unknown, phase: string | null | undefined, name: string | null | undefined, plans: number | null, raw: boolean): void;
  cmdStateValidate(ctx: unknown, raw: boolean, opts?: { strict?: boolean }): void;
  cmdStateSync(ctx: unknown, opts: { verify: string | boolean | null | undefined }, raw: boolean): void;
  cmdStatePrune(ctx: unknown, opts: { keepRecent: string | undefined; keepRecentQuick?: string; dryRun: boolean }, raw: boolean): void;
  /** #6542: the --keep-recent rule's one owner; throws a TypeError for a value it refuses. */
  parseKeepRecent(value: unknown): number;
  /** #6389: --keep-recent-quick under the same rule as parseKeepRecent (no default); throws a TypeError for a refused value. */
  parseKeepRecentQuick(value: unknown): number;
  cmdStateRebuild(ctx: unknown, opts: { dryRun: boolean; verbose: boolean }, raw: boolean): void;
  cmdStateCompletePhase(ctx: unknown, raw: boolean, phase: string | null | undefined): void;
  cmdStateMilestoneSwitch(ctx: unknown, milestone: string | null | undefined, name: string | null | undefined, raw: boolean): void;
}

interface RouteStateCommandOptions {
  state: StateModule;
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
}

// ─── Implementation ───────────────────────────────────────────────────────────

function routeStateCommand({ state, args, cwd, raw, error, ctx }: RouteStateCommandOptions): void {
  const parsePlans = (plans: string | null | undefined): number | null => {
    if (plans == null) return null;
    // A digit string above Number.MAX_SAFE_INTEGER would be stored as a different number.
    const count = /^\d+$/.test(plans) ? Number(plans) : NaN;
    if (!Number.isSafeInteger(count)) {
      error('Invalid --plans value. Expected a non-negative integer.', ERROR_REASON.USAGE);
      return null;
    }
    return count;
  };
  const read = (verb: string) => readVerbArgs(args, verb, error);
  // A verb that takes --phase reads it through phaseArg, so two different values
  // are refused before anything is written, never one of them silently dropped.
  const accepted = (verb: string, named: PhaseArgResult) => {
    if (!named.ok) {
      error(named.reason, named.exitReason);
      throw new Error(`${verb}: error() returned instead of exiting`);
    }
    return named.phase;
  };
  const readWithPhase = (verb: string) => {
    const { flags } = read(verb);
    return { flags, phase: accepted(verb, phaseArg(args, specFor(verb))) };
  };

  routeHubCommandFamily({
    family: 'state',
    args,
    subcommands: ['load', 'complete-phase', ...STATE_SUBCOMMANDS.filter((s) => s !== 'load')],
    defaultSubcommand: 'load',
    // No SDK-only state subcommands remain: add-roadmap-evolution was the last
    // holdout after the SDK retirement (ADR-0174) and is now implemented in CJS
    // (handler below). See #1140.
    unsupported: {},
    error,
    cwd,
    raw,
    unknownMessage: (subcommand: string, available: string[]) => `Unknown state subcommand: "${ioMod.printableArg(subcommand)}". Available: ${available.join(', ')}`,
    handlers: {
      // A verb that takes no flag is still read, so a flag or stray word is refused (ADR-3473 §8.4).
      load: () => {
        read('state.load');
        state.cmdStateLoad(ctx, raw);
      },
      json: () => {
        read('state.json');
        state.cmdStateJson(ctx, raw);
      },
      get: () => state.cmdStateGet(ctx, read('state.get').words[0], raw),
      update: () => {
        read('state.update');
        state.cmdStateUpdate(ctx, args[2], args[3]);
      },
      patch: () => {
        // Takes any field name, so only the seam's own refusals apply: a leftover {GSD_WS} (#6053).
        read('state.patch');
        // No prototype, so a field named `__proto__` reaches the name validation.
        const patches = Object.create(null) as Record<string, string>;
        if (args.length === 3 && typeof args[2] === 'string' && args[2].trim().startsWith('{')) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(args[2]);
          } catch (err) {
            error(`state patch: invalid JSON object: ${(err as Error).message}`);
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            error('state patch: JSON input must be an object of field/value pairs.');
            return;
          }
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (key && value !== undefined) {
              // eslint-disable-next-line @typescript-eslint/no-base-to-string
              patches[key] = String(value);
            }
          }
        } else {
          Object.assign(patches, fieldPairs(args, 2));
        }
        state.cmdStatePatch(ctx, patches, raw);
      },
      'advance-plan': () => {
        read('state.advance-plan');
        state.cmdStateAdvancePlan(ctx, raw);
      },
      'record-metric': () => {
        const { flags: a, phase } = readWithPhase('state.record-metric');
        state.cmdStateRecordMetric(ctx, {
          phase,
          plan: strArg(a, 'plan'),
          duration: strArg(a, 'duration'),
          tasks: strArg(a, 'tasks'),
          files: strArg(a, 'files'),
        }, raw);
      },
      'update-progress': () => {
        read('state.update-progress');
        state.cmdStateUpdateProgress(ctx, raw);
      },
      'add-decision': () => {
        const { flags: a, phase } = readWithPhase('state.add-decision');
        state.cmdStateAddDecision(ctx, {
          phase,
          summary: strArg(a, 'summary'),
          summary_file: strArg(a, 'summary-file'),
          rationale: strArg(a, 'rationale') || '',
          rationale_file: strArg(a, 'rationale-file'),
        }, raw);
      },
      'add-blocker': () => {
        const a = read('state.add-blocker').flags;
        state.cmdStateAddBlocker(ctx, { text: strArg(a, 'text'), text_file: strArg(a, 'text-file') }, raw);
      },
      'add-roadmap-evolution': () => {
        const { flags: a, phase } = readWithPhase('state.add-roadmap-evolution');
        // --after names a phase too.
        const after = accepted('state.add-roadmap-evolution', phaseFlagArg(args, specFor('state.add-roadmap-evolution'), 'after'));
        state.cmdStateAddRoadmapEvolution(ctx, {
          phase,
          action: strArg(a, 'action'),
          after,
          note: strArg(a, 'note'),
          note_file: strArg(a, 'note-file'),
          urgent: a['urgent'] === true,
        }, raw);
      },
      'resolve-blocker': () => state.cmdStateResolveBlocker(ctx, strArg(read('state.resolve-blocker').flags, 'text'), raw),
      'record-session': () => {
        const a = read('state.record-session').flags;
        // Pass resume_file as-is (undefined when --resume-file was not provided) so
        // cmdStateRecordSession can distinguish "caller explicitly passed a value" from
        // "option was not supplied" and apply the template-default-only replacement guard.
        // #6796: session/role/role_id are likewise undefined unless passed; only an explicit
        // --session writes `.planning/sessions/<id>.json` (a runtime key alone never does).
        state.cmdStateRecordSession(ctx, {
          stopped_at: strArg(a, 'stopped-at'),
          resume_file: strArg(a, 'resume-file'),
          session: strArg(a, 'session'),
          role: strArg(a, 'role'),
          role_id: strArg(a, 'role-id'),
        }, raw);
      },
      // #6796 (ADR-4962): per-session pause. The session id comes from --session or a
      // runtime key, never a terminal token; with neither, both verbs write and delete nothing.
      'session-resume': () => {
        const a = read('state.session-resume').flags;
        state.cmdStateSessionResume(ctx, {
          session: strArg(a, 'session'),
          role: strArg(a, 'role'),
          role_id: strArg(a, 'role-id'),
          handoff: strArg(a, 'handoff'),
          action: strArg(a, 'action'),
          keep_handoff: a['keep-handoff'] === true,
        }, raw);
      },
      sessions: () => {
        const a = read('state.sessions').flags;
        state.cmdStateSessions(ctx, { session: strArg(a, 'session'), role: strArg(a, 'role'), role_id: strArg(a, 'role-id') }, raw);
      },
      'begin-phase': () => {
        const { flags: a, phase } = readWithPhase('state.begin-phase');
        state.cmdStateBeginPhase(ctx, phase, strArg(a, 'name'), parsePlans(strArg(a, 'plans')), raw);
      },
      'signal-waiting': () => {
        const { flags: a, phase } = readWithPhase('state.signal-waiting');
        state.cmdSignalWaiting(ctx, strArg(a, 'type'), strArg(a, 'question'), strArg(a, 'options'), phase, raw);
      },
      'signal-resume': () => {
        read('state.signal-resume');
        state.cmdSignalResume(ctx, raw);
      },
      'planned-phase': () => {
        const { flags: a, phase } = readWithPhase('state.planned-phase');
        // #3395: --name was parsed here but never forwarded (the StateModule
        // signature had no channel for it), so the argument was silently
        // dropped. It now persists into the Current Position `Phase:` line and
        // the authoritative current_phase_name, mirroring begin-phase.
        state.cmdStatePlannedPhase(ctx, phase, strArg(a, 'name'), parsePlans(strArg(a, 'plans')), raw);
      },
      validate: () => {
        // #3696: --strict makes the verdict gateable by exit status. The
        // default stays exit 0 — the exit code is Tier-2 observable output
        // reaching unenumerable downstream consumers (ADR-3180 Decision 3).
        const a = read('state.validate').flags;
        state.cmdStateValidate(ctx, raw, { strict: a['strict'] === true });
      },
      sync: () => {
        const a = read('state.sync').flags;
        state.cmdStateSync(ctx, { verify: a['verify'] as boolean }, raw);
      },
      prune: () => {
        const a = read('state.prune').flags;
        // #6542: --keep-recent is a whole number >= 0 in ASCII digits (0 keeps no recent phase). Anything else,
        // and a repeated flag, is a usage error; an absent flag keeps the default of 3. The rule has one owner,
        // `state.parseKeepRecent`, which `cmdStatePrune` applies again for programmatic callers: its TypeError is
        // reported here as a usage error before anything is read or written.
        // #6389: --keep-recent-quick N follows the same rule (0 archives every Quick Tasks row) through
        // `state.parseKeepRecentQuick`, which shares parseKeepRecent's rule and has no default.
        const [keepRecent, ...moreRecent] = a['keep-recent'] as string[];
        const [keepRecentQuick, ...moreQuick] = a['keep-recent-quick'] as string[];
        const checks: Array<[string, string | undefined, string[], (value: unknown) => number]> = [
          ['--keep-recent', keepRecent, moreRecent, (v) => state.parseKeepRecent(v)],
          ['--keep-recent-quick', keepRecentQuick, moreQuick, (v) => state.parseKeepRecentQuick(v)],
        ];
        for (const [flag, value, more, parse] of checks) {
          if (value === undefined) continue;
          if (more.length > 0) {
            error(`state prune: ${flag} was given more than once`, ERROR_REASON.USAGE);
            return;
          }
          try {
            parse(value);
          } catch (err) {
            error(err instanceof Error ? err.message : String(err), ERROR_REASON.USAGE);
            return;
          }
        }
        if (keepRecentQuick === undefined) {
          // Without --keep-recent-quick: exactly the phase prune.
          state.cmdStatePrune(ctx, { keepRecent: keepRecent ?? '3', dryRun: a['dry-run'] === true }, raw);
          return;
        }
        // With --keep-recent-quick the phase part runs only when --keep-recent is given.
        state.cmdStatePrune(ctx, { keepRecent, keepRecentQuick, dryRun: a['dry-run'] === true }, raw);
      },
      rebuild: () => {
        const a = read('state.rebuild').flags;
        state.cmdStateRebuild(ctx, { dryRun: a['dry-run'] === true, verbose: a['verbose'] === true }, raw);
      },
      // complete-phase: CJS-only — no SDK counterpart. The documented `--phase N`
      // (docs/COMMANDS.md) and the bare `state complete-phase N` (N3) both name the phase.
      'complete-phase': () => {
        read('state.complete-phase');
        const named = phaseArg(args, specFor('state.complete-phase'));
        if (!named.ok) {
          error(named.reason, named.exitReason);
          return;
        }
        state.cmdStateCompletePhase(ctx, raw, named.phase ?? undefined);
      },
      'milestone-switch': () => {
        const a = read('state.milestone-switch').flags;
        state.cmdStateMilestoneSwitch(ctx, strArg(a, 'milestone'), strArg(a, 'name'), raw);
      },
    },
  });
}

export = {
  routeStateCommand,
};
