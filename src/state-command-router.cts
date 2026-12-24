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
import { parseNamedArgsOrExit } from './command-arg-projection.cjs';
import { specFor } from './cli-surface.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6542 io.cjs is a CommonJS module
import ioMod = require('./io.cjs');
const { ERROR_REASON } = ioMod;

// ─── Types ────────────────────────────────────────────────────────────────────

// Helper: extract string-only named arg value (value flags never return boolean).
// A registry spec may declare a repeatable flag (a list), which no state verb uses: undefined, like a switch.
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
  // #7011: the two phase verbs refuse a repeated or valueless --plans; other verbs' parsing is unchanged.
  const phaseSpec = {
    valueFlags: ['phase', 'name', 'plans'],
    singleFlags: ['plans'],
    nonEmptyFlags: ['plans'],
    missingValueMessage: 'Invalid {flag} value. Expected a non-negative integer.',
    positionals: 2,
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
    unknownMessage: (subcommand: string, available: string[]) => `Unknown state subcommand: "${subcommand}". Available: ${available.join(', ')}`,
    handlers: {
      load: () => state.cmdStateLoad(ctx, raw),
      json: () => state.cmdStateJson(ctx, raw),
      // ADR-3473 §8.4 / #3358 gap: these two read args[2]/args[3] positionally
      // without ever calling parseNamedArgsOrExit, so an unrecognized flag or
      // stray positional was silently dropped instead of rejected. No flags
      // are declared — none are documented for these subcommands
      // (docs/CLI-TOOLS.md:86,89) and no shipped workflow passes any.
      get: () => {
        parseNamedArgsOrExit(args, { positionals: 3 }, error);
        state.cmdStateGet(ctx, args[2], raw);
      },
      update: () => {
        parseNamedArgsOrExit(args, { positionals: 4 }, error);
        state.cmdStateUpdate(ctx, args[2], args[3]);
      },
      patch: () => {
        const patches: Record<string, string> = {};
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
          for (let i = 2; i < args.length; i += 2) {
            const key = args[i].replace(/^--/, '');
            const value = args[i + 1];
            if (key && value !== undefined) {
              patches[key] = value;
            }
          }
        }
        state.cmdStatePatch(ctx, patches, raw);
      },
      'advance-plan': () => state.cmdStateAdvancePlan(ctx, raw),
      'record-metric': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['phase', 'plan', 'duration', 'tasks', 'files'], positionals: 2 }, error);
        state.cmdStateRecordMetric(ctx, {
          phase: strArg(a, 'phase'),
          plan: strArg(a, 'plan'),
          duration: strArg(a, 'duration'),
          tasks: strArg(a, 'tasks'),
          files: strArg(a, 'files'),
        }, raw);
      },
      'update-progress': () => state.cmdStateUpdateProgress(ctx, raw),
      'add-decision': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['phase', 'summary', 'summary-file', 'rationale', 'rationale-file'], positionals: 2 }, error);
        state.cmdStateAddDecision(ctx, {
          phase: strArg(a, 'phase'),
          summary: strArg(a, 'summary'),
          summary_file: strArg(a, 'summary-file'),
          rationale: strArg(a, 'rationale') || '',
          rationale_file: strArg(a, 'rationale-file'),
        }, raw);
      },
      'add-blocker': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['text', 'text-file'], positionals: 2 }, error);
        state.cmdStateAddBlocker(ctx, { text: strArg(a, 'text'), text_file: strArg(a, 'text-file') }, raw);
      },
      'add-roadmap-evolution': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['phase', 'action', 'after', 'note', 'note-file'], booleanFlags: ['urgent'], positionals: 2 }, error);
        state.cmdStateAddRoadmapEvolution(ctx, {
          phase: strArg(a, 'phase'),
          action: strArg(a, 'action'),
          after: strArg(a, 'after'),
          note: strArg(a, 'note'),
          note_file: strArg(a, 'note-file'),
          urgent: a['urgent'] === true,
        }, raw);
      },
      'resolve-blocker': () => state.cmdStateResolveBlocker(ctx, strArg(parseNamedArgsOrExit(args, { valueFlags: ['text'], positionals: 2 }, error), 'text'), raw),
      'record-session': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['stopped-at', 'resume-file', 'session', 'role', 'role-id'], positionals: 2 }, error);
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
        const a = parseNamedArgsOrExit(args, specFor('state.session-resume'), error);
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
        const a = parseNamedArgsOrExit(args, specFor('state.sessions'), error);
        state.cmdStateSessions(ctx, { session: strArg(a, 'session'), role: strArg(a, 'role'), role_id: strArg(a, 'role-id') }, raw);
      },
      'begin-phase': () => {
        const a = parseNamedArgsOrExit(args, phaseSpec, error);
        state.cmdStateBeginPhase(ctx, strArg(a, 'phase'), strArg(a, 'name'), parsePlans(strArg(a, 'plans')), raw);
      },
      'signal-waiting': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['type', 'question', 'options', 'phase'], positionals: 2 }, error);
        state.cmdSignalWaiting(ctx, strArg(a, 'type'), strArg(a, 'question'), strArg(a, 'options'), strArg(a, 'phase'), raw);
      },
      'signal-resume': () => state.cmdSignalResume(ctx, raw),
      'planned-phase': () => {
        const a = parseNamedArgsOrExit(args, phaseSpec, error);
        // #3395: --name was parsed here but never forwarded (the StateModule
        // signature had no channel for it), so the argument was silently
        // dropped. It now persists into the Current Position `Phase:` line and
        // the authoritative current_phase_name, mirroring begin-phase.
        state.cmdStatePlannedPhase(ctx, strArg(a, 'phase'), strArg(a, 'name'), parsePlans(strArg(a, 'plans')), raw);
      },
      validate: () => {
        // #3696: --strict makes the verdict gateable by exit status. The
        // default stays exit 0 — the exit code is Tier-2 observable output
        // reaching unenumerable downstream consumers (ADR-3180 Decision 3).
        const a = parseNamedArgsOrExit(args, { booleanFlags: ['strict'], positionals: 2 }, error);
        state.cmdStateValidate(ctx, raw, { strict: a['strict'] === true });
      },
      sync: () => {
        const a = parseNamedArgsOrExit(args, { booleanFlags: ['verify'], positionals: 2 }, error);
        state.cmdStateSync(ctx, { verify: a['verify'] }, raw);
      },
      prune: () => {
        const a = parseNamedArgsOrExit(
          args,
          {
            valueFlags: ['keep-recent', 'keep-recent-quick'],
            nonEmptyFlags: ['keep-recent', 'keep-recent-quick'],
            booleanFlags: ['dry-run'],
            positionals: 2,
          },
          error,
        );
        // #6542: --keep-recent is a whole number >= 0 in ASCII digits (0 keeps no recent phase). Anything else,
        // and a repeated flag, is a usage error; an absent flag keeps the default of 3. The rule has one owner,
        // `state.parseKeepRecent`, which `cmdStatePrune` applies again for programmatic callers: its TypeError is
        // reported here as a usage error before anything is read or written.
        // #6389: --keep-recent-quick N follows the same rule (0 archives every Quick Tasks row) through
        // `state.parseKeepRecentQuick`, which shares parseKeepRecent's rule and has no default.
        const keepRecent = strArg(a, 'keep-recent');
        const keepRecentQuick = strArg(a, 'keep-recent-quick');
        const checks: Array<[string, string | null | undefined, (value: unknown) => number]> = [
          ['--keep-recent', keepRecent, (v) => state.parseKeepRecent(v)],
          ['--keep-recent-quick', keepRecentQuick, (v) => state.parseKeepRecentQuick(v)],
        ];
        for (const [flag, value, parse] of checks) {
          if (value === null || value === undefined) continue;
          if (args.slice(2).filter((t) => t === flag).length > 1) {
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
        if (keepRecentQuick === null || keepRecentQuick === undefined) {
          // Without --keep-recent-quick: exactly the phase prune.
          state.cmdStatePrune(ctx, { keepRecent: keepRecent ?? '3', dryRun: a['dry-run'] === true }, raw);
          return;
        }
        // With --keep-recent-quick the phase part runs only when --keep-recent is given.
        state.cmdStatePrune(ctx, { keepRecent: keepRecent ?? undefined, keepRecentQuick, dryRun: a['dry-run'] === true }, raw);
      },
      rebuild: () => {
        const a = parseNamedArgsOrExit(args, { booleanFlags: ['dry-run', 'verbose'], positionals: 2 }, error);
        state.cmdStateRebuild(ctx, { dryRun: a['dry-run'] === true, verbose: a['verbose'] === true }, raw);
      },
      // complete-phase: CJS-only — no SDK counterpart. Supports two shapes:
      // the documented `--phase N` flag (docs/COMMANDS.md:2207) and an
      // undocumented-but-preserved bare positional `state complete-phase N`
      // (N3). A single static `positionals` count cannot represent both: if
      // args[2] is the flag `--phase`, the boundary must be 2 so the generic
      // flag/value walk (which starts at the boundary) recognizes `--phase`
      // and consumes its value; only when args[2] is itself a bare, non-flag
      // token does the boundary widen to 3 to accept it as the positional
      // phase. Getting this wrong either breaks the documented flag form
      // (boundary 3 treats `--phase`'s value as an unexpected trailing
      // positional) or silently re-admits unknown flags (a static boundary
      // of 3 with an empty args[2] never validates anything past it).
      'complete-phase': () => {
        const bareTrailingPositional = args[2] !== undefined && !args[2].startsWith('--');
        const a = parseNamedArgsOrExit(
          args,
          { valueFlags: ['phase'], positionals: bareTrailingPositional ? 3 : 2 },
          error,
        );
        state.cmdStateCompletePhase(ctx, raw, strArg(a, 'phase') || args[2]);
      },
      'milestone-switch': () => {
        const a = parseNamedArgsOrExit(args, { valueFlags: ['milestone', 'name'], positionals: 2 }, error);
        state.cmdStateMilestoneSwitch(ctx, strArg(a, 'milestone'), strArg(a, 'name'), raw);
      },
    },
  });
}

export = {
  routeStateCommand,
};
