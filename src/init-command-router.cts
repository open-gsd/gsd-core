/**
 * Manifest-backed init subcommand router.
 * Keeps gsd-tools.cjs thin while preserving existing command semantics.
 *
 * Phase 6: all init.* subcommands have SDK equivalents and are dispatched
 * via executeForCjs (the sync bridge). CJS fallback retained when:
 * - GSD_WORKSTREAM is active (workstream-scoped requests fall through to CJS).
 * - SDK is unavailable (build not present).
 *
 * CJS-only subcommands: none.
 * SDK-only (unsupported in CJS router): none.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/init-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { INIT_SUBCOMMANDS } from './command-aliases.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
const { routeCjsCommandFamily } = cjsCommandRouterAdapter;
import { phaseArg, type ArgComparison } from './command-arg-projection.cjs';
import { readVerbArgs, specFor } from './cli-surface.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6530 CJS interop import, as in the sibling modules
import quickResume = require('./quick-resume.cjs');
const { splitQuickResumeArgs, assertQuickResumeArgs } = quickResume;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7876 io.cjs is a CommonJS module
import ioMod = require('./io.cjs');
const { printableArg } = ioMod;

// ─── Types ────────────────────────────────────────────────────────────────────

interface InitModule {
  cmdInitExecutePhase(ctx: unknown, phase: string | undefined, raw: boolean, opts: Record<string, string | boolean | null | undefined>): void;
  cmdInitPlanPhase(ctx: unknown, phase: string | undefined, raw: boolean, opts: Record<string, string | boolean | null | undefined>): void;
  cmdInitNewProject(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitNewMilestone(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitOnboard(ctx: unknown, raw: boolean, opts?: Record<string, string | boolean | null>): void;
  cmdInitQuick(ctx: unknown, name: string, raw: boolean, options?: Record<string, unknown>): void;
  cmdInitQuickBatch(ctx: unknown, raw: boolean, options?: Record<string, unknown>): void;
  cmdInitIngestDocs(ctx: unknown, raw: boolean): void;
  cmdInitResume(ctx: unknown, raw: boolean): void;
  cmdInitVerifyWork(ctx: unknown, phase: string | undefined, raw: boolean): void;
  cmdInitPhaseOp(ctx: unknown, phase: string | undefined, raw: boolean): void;
  cmdInitCodeReview(ctx: unknown, phase: string | undefined, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitReview(ctx: unknown, phase: string | undefined, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitDiscussPhaseAssumptions(ctx: unknown, phase: string | undefined, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitTodos(ctx: unknown, phase: string | undefined, raw: boolean): void;
  cmdInitMilestoneOp(ctx: unknown, raw: boolean): void;
  cmdInitMapCodebase(ctx: unknown, raw: boolean): void;
  cmdInitProgress(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitManager(ctx: unknown, raw: boolean): void;
  cmdInitCompleteMilestone(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitAutonomous(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitDocsUpdate(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitUpdate(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitTransition(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitDebug(ctx: unknown, raw: boolean, options?: Record<string, string | boolean | null | undefined>): void;
  cmdInitNewWorkspace(ctx: unknown, raw: boolean): void;
  cmdInitListWorkspaces(ctx: unknown, raw: boolean): void;
  cmdInitRemoveWorkspace(ctx: unknown, name: string | undefined, raw: boolean): void;
}

interface RouteInitCommandOptions {
  init: InitModule;
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  /** The resolved ProjectContext (ADR-4908). Only `projectRoot` is typed here: lint forbids importing project-context in a router, and the verbs check the rest. */
  ctx: { readonly projectRoot: string };
  /** The record of `--run <id>` for the quick and quick-batch verbs, and the dispatch capacity they print (#7888). */
  run?: { values: Record<string, unknown>; steps: Record<string, string>; store(key: string, value: string): void };
  dispatchCapacity?: (cwd: string) => unknown;
  /** The run that `--run` named, when there is one. */
  workstreamContext?: { run?: { record: { run: string } } | null } | null;
}

// ─── Implementation ───────────────────────────────────────────────────────────

/** A verb of this router takes no repeatable flag but `--phase`, which `phaseArg` reads. */
type Flags = Record<string, string | boolean | null>;

function routeInitCommand({ init, args, raw, error, ctx, run, dispatchCapacity, workstreamContext }: RouteInitCommandOptions): void {
  /** The first of these run values that is set: a stored step, else what the run was started with (#7888). */
  const fromRun = (...keys: string[]): string | undefined => keys
    .map((key) => run?.steps[key] ?? run?.values[key])
    .find((value): value is string => typeof value === 'string' && value !== '');
  const read = (verb: string): { flags: Flags; words: string[] } => {
    const { flags, words } = readVerbArgs(args, verb, error);
    return { flags: flags as Flags, words };
  };
  // #3865: the phase-taking init.* queries accept the phase as a word or as `--phase <N>` / `--phase=<N>`, so
  // a valueless --phase is a usage error naming the flag and never a silent `phase_found:false`. No phase at
  // all stays `undefined`, the commands' no-position-given input.
  const readPhase = (verb: string, compare?: ArgComparison): { flags: Flags; phase: string | undefined } => {
    const { flags } = read(verb);
    const named = phaseArg(args, specFor(verb), 2, compare);
    if (!named.ok) {
      error(named.reason, named.exitReason);
      throw new Error(`${verb}: error() returned instead of exiting`);
    }
    return { flags, phase: named.phase ?? undefined };
  };

  routeCjsCommandFamily({
    args,
    cwd: ctx.projectRoot,
    subcommands: INIT_SUBCOMMANDS,
    unsupported: {},
    error,
    unknownMessage: (_subcommand: string, available: string[]) => `Unknown init workflow: ${printableArg(_subcommand)}\nAvailable: ${available.join(', ')}`,
    handlers: {
      // #2932/#2992: `parseNamedArgs` never yields `undefined` for an absent
      // flag (value-flags default to `null`, booleanFlags default to `false`);
      // `buildSectionManifestField`'s flags-Set builder (src/init.cts) is the
      // single source of truth for flag ABSENCE and gates on value truthiness,
      // so the values are passed through here uncoerced.
      'execute-phase': () => {
        // `wave` is an optionalValueFlags entry, not a booleanFlags entry:
        // `--wave N` is a documented, shipped form (commands/gsd/execute-phase.md:4,48)
        // whose value is consumed by the workflow layer
        // (gsd-core/workflows/execute-phase.md:84), not by this CLI seam — see
        // NamedArgSpec.optionalValueFlags in command-arg-projection.cts.
        const { flags, phase } = readPhase('init.execute-phase');
        init.cmdInitExecutePhase(ctx, phase, raw, {
          validate: flags['validate'],
          tdd: flags['tdd'],
          wave: flags['wave'],
        });
      },
      'plan-phase': () => {
        const { flags, phase } = readPhase('init.plan-phase');
        init.cmdInitPlanPhase(ctx, phase, raw, {
          validate: flags['validate'],
          tdd: flags['tdd'],
          granularity: flags['granularity'],
          prd: flags['prd'],
          ingest: flags['ingest'],
          'research-phase': flags['research-phase'],
          reviews: flags['reviews'],
          chunked: flags['chunked'],
          'skip-prior-verify-commands': flags['skip-prior-verify-commands'],
        });
      },
      'new-project': () => {
        const { flags } = read('init.new-project');
        init.cmdInitNewProject(ctx, raw, { auto: flags['auto'] });
      },
      'new-milestone': () => {
        const { flags } = read('init.new-milestone');
        init.cmdInitNewMilestone(ctx, raw, {
          'reset-phase-numbers': flags['reset-phase-numbers'],
        });
      },
      onboard: () => {
        const { flags } = read('init.onboard');
        init.cmdInitOnboard(ctx, raw, { fast: flags['fast'], text: flags['text'] });
      },
      quick: () => {
        // #3180 Decision 4a / L2 (ADR-3473 §8.4): `positionals: 'rest'` because
        // everything after `init quick` is a free-text description — strict
        // undeclared-flag rejection would break
        // `/gsd-quick add a --dry-run option`, which works today.
        // #6530: `--resume <slug>` / `--resume=<slug>` names an existing task (src/quick-resume.cts).
        const { flags } = read('init.quick');
        const split = splitQuickResumeArgs(args.slice(2));
        // #2994: `args.slice(2)` is the free-text description, but section-manifest
        // gating (buildSectionManifestField, src/init.cts) now requires forwarding
        // --discuss/--research/--validate/--full alongside it — a plain `.join(' ')`
        // would otherwise fold those recognized flag tokens straight into the
        // description text. Strip them before joining so the description stays
        // exactly what it was before this workflow started forwarding flags.
        const quickFlagTokens = new Set((specFor('init.quick').booleanFlags ?? []).map((flag) => `--${flag}`));
        const description = split.descriptionTokens
          .filter((token) => !quickFlagTokens.has(token))
          .join(' ');
        assertQuickResumeArgs(split.resumeCount, description);
        // #7888: with a run, the task, the flags and the slug to resume are the run's.
        const flag = (name: string) => flags[name] === true || run?.values[name] === true;
        const resume = flags['resume'] ?? fromRun('resume');
        const text = description !== '' || resume ? description : fromRun('task_text', 'task') ?? '';
        init.cmdInitQuick(ctx, text, raw, {
          resume,
          discuss: flag('discuss'),
          research: flag('research'),
          validate: flag('validate'),
          full: flag('full'),
          run,
          // A call that names the task itself, in a run that was not started to resume one, only reads (`quick status`).
          // An absent value flag is null, not undefined.
          readOnly: typeof flags['resume'] === 'string' && !run?.values['resume'],
        });
      },
      // #3676 (Phase 4, epic #3344): `init.quick-batch` supplies model
      // profiles/commit_docs/roadmap-existence/section_manifest — batch
      // creation itself is the `quick-batch create` verb's job (wraps
      // `createBatch`, src/quick-batch.cts). No free-text description to
      // strip: `--research`/`--validate` are the only recognized flags
      // (`--discuss`/`--full` are rejected upstream by `parseQuickBatchArgs`
      // before this init bundle is ever reached).
      'quick-batch': () => {
        const { flags } = read('init.quick-batch');
        init.cmdInitQuickBatch(ctx, raw, {
          research: flags['research'] === true || run?.values['research'] === true,
          validate: flags['validate'] === true || run?.values['validate'] === true,
          // #7888: the batch the run made, else the one it or the call resumes.
          resume: flags['resume'] ?? fromRun('batch_id', 'resume'),
          run,
          capacity: dispatchCapacity,
        });
      },
      // A verb that takes no flag is still read, so a flag or stray word is refused (ADR-3473 §8.4).
      'ingest-docs': () => {
        read('init.ingest-docs');
        init.cmdInitIngestDocs(ctx, raw);
      },
      resume: () => {
        read('init.resume');
        init.cmdInitResume(ctx, raw);
      },
      'verify-work': () => init.cmdInitVerifyWork(ctx, readPhase('init.verify-work').phase, raw),
      'phase-op': () => init.cmdInitPhaseOp(ctx, readPhase('init.phase-op').phase, raw),
      'code-review': () => {
        const { flags, phase } = readPhase('init.code-review');
        // #7878: with a run and no phase, the record holds the phase and the flags, and the fields carry the values
        // of the reviewer and fixer prompts.
        const runId = workstreamContext?.run?.record.run;
        if (runId && phase === undefined) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7878 loaded only for a run
          (require('./review-run.cjs') as { cmdInitCodeReviewRun: (c: unknown, id: string, r: boolean) => void  }).cmdInitCodeReviewRun(ctx, runId, raw);
          return;
        }
        init.cmdInitCodeReview(ctx, phase, raw, { fix: flags['fix'] });
      },
      review: () => init.cmdInitReview(ctx, readPhase('init.review').phase, raw, {}),
      'discuss-phase-assumptions': () => {
        const { flags, phase } = readPhase('init.discuss-phase-assumptions');
        init.cmdInitDiscussPhaseAssumptions(ctx, phase, raw, { auto: flags['auto'] });
      },
      // `init todos` takes an area, not a phase: its two values are compared as text.
      todos: () => init.cmdInitTodos(ctx, readPhase('init.todos', { noun: 'areas', same: (a, b) => a === b }).phase, raw),
      'milestone-op': () => {
        read('init.milestone-op');
        init.cmdInitMilestoneOp(ctx, raw);
      },
      'map-codebase': () => {
        read('init.map-codebase');
        init.cmdInitMapCodebase(ctx, raw);
      },
      progress: () => {
        const { flags } = read('init.progress');
        init.cmdInitProgress(ctx, raw, { forensic: flags['forensic'] });
      },
      // Keep manager on CJS for now so runtime-specific command rendering
      // (e.g. $gsd-* for codex) stays consistent with runtime-slash helpers.
      manager: () => {
        read('init.manager');
        init.cmdInitManager(ctx, raw);
      },
      'complete-milestone': () => {
        read('init.complete-milestone');
        init.cmdInitCompleteMilestone(ctx, raw);
      },
      autonomous: () => {
        const { flags } = read('init.autonomous');
        init.cmdInitAutonomous(ctx, raw, {
          converge: flags['converge'],
          'cross-ai': flags['cross-ai'],
        });
      },
      'docs-update': () => {
        read('init.docs-update');
        init.cmdInitDocsUpdate(ctx, raw, {});
      },
      update: () => {
        const { flags } = read('init.update');
        init.cmdInitUpdate(ctx, raw, { next: flags['next'], rc: flags['rc'] });
      },
      transition: () => {
        read('init.transition');
        init.cmdInitTransition(ctx, raw, {});
      },
      debug: () => {
        const { flags } = read('init.debug');
        init.cmdInitDebug(ctx, raw, { diagnose: flags['diagnose'] });
      },
      'new-workspace': () => {
        read('init.new-workspace');
        init.cmdInitNewWorkspace(ctx, raw);
      },
      'list-workspaces': () => {
        read('init.list-workspaces');
        init.cmdInitListWorkspaces(ctx, raw);
      },
      'remove-workspace': () => init.cmdInitRemoveWorkspace(ctx, read('init.remove-workspace').words[0], raw),
    },
  });
}

export = {
  routeInitCommand,
};
