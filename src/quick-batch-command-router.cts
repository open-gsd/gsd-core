/**
 * Quick-Batch command router — CLI subcommand dispatcher for
 * `gsd-tools quick-batch` (#3676, Phase 4 of epic #3344 / ADR-1239).
 *
 * Quick-batch is a first-party, always-on command family (like `/gsd:quick`,
 * which has no capability-registry entry), so this router is wired directly
 * into `HOST_COMMAND_ROUTERS` (`gsd-core/bin/gsd-tools.cjs`) — NOT the opt-in
 * capability-registry/`activationKey` path `graphify` uses. Shape follows
 * `graphify-command-router.cts` (thin `routeHubCommandFamily` wrapper), which
 * gives the Hub's `makeUnknownCommand` handling for free on an unknown
 * subcommand (test-matrix row 47).
 *
 * Verbs wrap `src/quick-batch.cts` (durable manifest read/write — reused
 * as-is) and `src/quick-batch-dispatch.cts` (pure decision logic, #3676's
 * own new module). This router performs NO decision logic of its own beyond
 * argument shaping — every behavioral rule lives in one of those two
 * modules, per the design doc's "Do the simplest thing" law.
 *
 * Test seam: pass `_quickBatch`/`_quickBatchDispatch` in the options object
 * to inject recording mocks instead of the real modules — same `_`-prefix
 * convention `graphify-command-router.cts` uses.
 *
 * ADR-457 build-at-publish: compiled by tsc to
 * gsd-core/bin/lib/quick-batch-command-router.cjs.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import quickBatch = require('./quick-batch.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import quickBatchDispatch = require('./quick-batch-dispatch.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import commandRoutingHub = require('./command-routing-hub.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
import { safeJsonParse } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: command-arg-projection.cts is an export= CommonJS module
import projection = require('./command-arg-projection.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6089: cli-surface.cts is an export= CommonJS module
import cliSurface = require('./cli-surface.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import nodeFs = require('node:fs');
import nodePath from 'node:path';
import nodeOs from 'node:os';
import { platformEnsureDir, platformWriteSync } from './shell-command-projection.cjs';
import { headCommit } from './gate-evaluation-scope.cjs';
import { realClock } from './clock.cjs';
// #5118: the writer set is owned by src/verification.cts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');

const { output, ERROR_REASON, printableArg, printableMessage } = io;
const { VERIFIER_STATUSES } = verificationMod;
const { makeInvalidArgs } = commandRoutingHub;
const { routeHubCommandFamily } = cjsCommandRouterAdapter;
const { parseNamedArgsOrExit } = projection;
const { specFor } = cliSurface;

// ─── Types ────────────────────────────────────────────────────────────────────

interface QuickBatchModule {
  parseTaskList(text: string): unknown;
  parseTaskListFromFile(ctx: unknown, filePath: string): unknown;
  createBatch(ctx: unknown, items: unknown[], options?: Record<string, unknown>): unknown;
  loadBatch(ctx: unknown, batchId: string): unknown;
  resumeBatch(ctx: unknown, batchId: string, options?: Record<string, unknown>): unknown;
  completeQuickItem(ctx: unknown, batchId: string, quickId: string, fields: Record<string, unknown>): unknown;
  updateBatchItems(ctx: unknown, batchId: string, updates: unknown[], options?: Record<string, unknown>): unknown;
}

interface QuickBatchDispatchModule {
  parseQuickBatchArgs(args: string[]): unknown;
  computeEffectiveConcurrency(input: Record<string, unknown>): number;
  computeMergeOrder(waveOrder: string[], readyIds: Set<string>): string[];
  computeSpawnPlan(input: Record<string, unknown>): unknown;
  routeVerificationOutcome(status: string): unknown;
  routeMergeOutcome(outcome: Record<string, unknown>): unknown;
  buildCleanupManifestEntry(input: Record<string, unknown>): unknown;
  filterAlreadyExecuted(eligibleIds: string[], executedIds: string[]): unknown;
}

/** A run record as this router reads it, and the writer of its step values. */
interface RunInput {
  values: Record<string, unknown>;
  steps: Record<string, string>;
  /** The path of the run record. */
  file?: string;
  store(key: string, value: string): void;
  /** As `store`, but a value that cannot be stored is the returned failure and ends nothing (#7888). */
  tryStore(key: string, value: string): { ok: false; reason: string; code: string } | null;
  /** The step value as the record holds it now, which another call of the run can have written (#7888). */
  stored?(key: string): string | undefined;
}

interface Failed {
  reason?: string;
  code?: string;
  field?: string;
  modes?: string[];
  places?: string[];
  batchId?: string;
}

interface LoadedManifest {
  options?: { modes?: string[] };
  items: Array<{
    quick_id: string;
    description?: string;
    dispatched_worktree: string | null;
    dispatched_branch: string | null;
    dispatched_base: string | null;
  }>;
}

interface RouteQuickBatchCommandOptions {
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string, extra?: Record<string, unknown>) => void;
  /** The record of `--run <id>`, when the call gave one (#7888). */
  run?: RunInput;
  _quickBatch?: QuickBatchModule;
  _quickBatchDispatch?: QuickBatchDispatchModule;
  /** Test seam: replaces the default read of the process's standard input. */
  _readStdin?: () => string;
  /** Test seam: replaces the git lookup of the commit id that a revision flag names. */
  _commitId?: (context: unknown, revision: string) => string | null;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
}

/** Default stdin reader for `parse-args --stdin` (fd 0, UTF-8, whole stream). */
function readProcessStdin(): string {
  return nodeFs.readFileSync(0).toString('utf8');
}

// ─── Small arg-parsing helpers (local — no new shared convention needed) ────

/** A value flag's value; undefined when the flag is absent or carries none. */
function given(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseJsonArg<T>(raw: string | undefined, label: string): { ok: true; value: T } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: false, reason: `${label} requires a JSON value` };
  }
  const parsed = safeJsonParse(raw, { maxLength: 1048576, label });
  if (!parsed.ok) {
    // The parser quotes the text, which can be the content of a file.
    return { ok: false, reason: `${label} is not valid JSON: ${printableArg(parsed.error ?? 'unknown parse error')}` };
  }
  return { ok: true, value: parsed.value as T };
}

// ─── Implementation ───────────────────────────────────────────────────────────

/** A failed result of src/quick-batch.cts goes out with its typed reason and its fields; without one it is `usage`. */
function refuse(error: RouteQuickBatchCommandOptions['error'], failure: Failed): void {
  const extra = Object.fromEntries(
    (['field', 'modes', 'places'] as const).filter((key) => failure[key] !== undefined).map((key) => [key, failure[key]]),
  );
  if (failure.code === undefined) error(failure.reason ?? 'quick-batch command failed', ERROR_REASON.USAGE);
  else error(failure.reason ?? failure.code, failure.code, extra);
}

/** `quick-batch merge-manifest`: the cleanup manifest of one merge wave, and the items that have no worktree record. */
function mergeManifest(
  ctx: unknown,
  manifest: LoadedManifest,
  eligible: string[],
  dispatch: QuickBatchDispatchModule,
  runFile: string | undefined,
): { manifest_path: string; missing: string[] } {
  const worktrees: unknown[] = [];
  const missing: string[] = [];
  for (const quickId of eligible) {
    const item = manifest.items.find((it) => it.quick_id === quickId);
    const described = quickBatch.describeItem(ctx as never, manifest as never, quickId) as { ok: boolean; value?: { item_dir: string } };
    let planContent: string | null = null;
    if (described.ok && described.value) {
      try {
        planContent = nodeFs.readFileSync(nodePath.join(described.value.item_dir, `${quickId}-PLAN.md`), 'utf8');
      } catch {
        planContent = null;
      }
    }
    if (!item?.dispatched_worktree || !item.dispatched_branch || !item.dispatched_base || planContent === null) {
      missing.push(quickId);
      continue;
    }
    worktrees.push(dispatch.buildCleanupManifestEntry({
      agentId: `agent-${quickId}`,
      worktreePath: item.dispatched_worktree,
      branch: item.dispatched_branch,
      expectedBase: item.dispatched_base,
      allowedBases: [item.dispatched_base],
      planContent,
    }));
  }
  // Beside the run record, which git ignores, so the workflow leaves no folder behind. Without a run there is no
  // such place: the file gets a private folder, and the caller removes both.
  const file = runFile === undefined
    ? nodePath.join(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'gsd-qb-merge.')), 'manifest.json')
    : runFile.replace(/\.json$/, '-merge.json');
  if (runFile !== undefined) {
    // Made private while it is empty: the replace below keeps the mode of the file that it replaces.
    platformWriteSync(file, '');
    nodeFs.chmodSync(file, 0o600);
  }
  platformWriteSync(file, `${JSON.stringify({ worktrees })}\n`);
  return { manifest_path: file, missing };
}

function routeQuickBatchCommand({ args, cwd, raw, error: fail, _quickBatch, _quickBatchDispatch, _readStdin, _commitId, ctx, run }: RouteQuickBatchCommandOptions): void {
  // Every refusal of a verb leaves through this function, so a value of the caller or of a file that it quotes is
  // shown with its control and invisible characters escaped (#7888). Paths and commands stay as they are.
  const error: RouteQuickBatchCommandOptions['error'] = (message, ...rest) => fail(printableMessage(message), ...rest);
  const resolveRevision = _commitId ?? (quickBatch.commitId as (context: unknown, revision: string) => string | null);
  const refuseRevision = (flag: string, revision: string) => {
    // A listed folder that did not answer may hold the commit, so it is not reported as unknown (#8113).
    const silent = quickBatch.noAnswerCause(ctx as never, revision);
    const shown = quickBatch.shownValue(revision);
    const text = silent === null ? `git knows no commit "${shown}"` : `${silent}, so "${shown}" cannot be checked`;
    return makeInvalidArgs(flag, `${flag}: ${text}`, ERROR_REASON.USAGE);
  };
  const qb: QuickBatchModule = _quickBatch ?? (quickBatch as unknown as QuickBatchModule);
  const dispatch: QuickBatchDispatchModule = _quickBatchDispatch ?? (quickBatchDispatch as unknown as QuickBatchDispatchModule);

  /** The flags of one verb, read through its declared spec (#6089); a rejected call goes to `error`. */
  const read = (verb: string) => parseNamedArgsOrExit(args, specFor(`quick-batch.${verb}`), error);

  /** Forward a `Result<T>` from either module straight to output()/error(). */
  function emit(result: unknown): void {
    if (result && typeof result === 'object' && 'ok' in result) {
      const r = result as Failed & { ok: boolean; value?: unknown };
      if (!r.ok) {
        // #7888: without a run, a missing batch stays the `usage` refusal that callers of these verbs read.
        const older = !run && r.code === 'batch_not_found' && ['resume', 'update', 'complete'].includes(args[1]);
        refuse(error, older ? { reason: r.reason } : r);
        return;
      }
      output(r.value, raw);
      return;
    }
    output(result, raw);
  }

  /** A value the call did not give, from its run (#7888). */
  const fromRun = (key: string): string | undefined => (run ? given(run.steps[key]) ?? given(run.values[key]) : undefined);
  /** The batch of a call: `--batch`, else the batch the run made, else the one it resumes. */
  const batchOf = (flag: unknown): string | undefined => given(flag) ?? fromRun('batch_id') ?? fromRun('resume');

  /** Load the batch of a call where it is, and run `fn` in that scope; a failure is refused. */
  function withBatch(batchId: string, fn: (manifest: LoadedManifest) => unknown): void {
    emit(quickBatch.inBatchScope(ctx as never, batchId, () => {
      const loaded = qb.loadBatch(ctx, batchId) as Failed & { ok: boolean; value?: LoadedManifest };
      return loaded.ok ? fn(loaded.value as LoadedManifest) : loaded;
    }));
  }

  /** The HEAD of the checkout of the batch, or undefined when it has none or git cannot say. */
  function presentHead(): string | undefined {
    const head = headCommit(ctx as never);
    return typeof head === 'object' ? head.id : undefined;
  }

  /** `resumeBatch` against `base`, or without the base check when there is none. */
  function resume(batchId: string, base: string | undefined): unknown {
    return qb.resumeBatch(ctx, batchId, base !== undefined ? { currentBaseRevision: base } : {});
  }

  /** The batch that another call wrote under the id of the run, when it is the batch of these tasks and modes. */
  function answerWritten(current: RunInput, batchId: string, asked: { descriptions: string[]; modes: readonly string[] }): void {
    const again = resume(batchId, presentHead() ?? '') as Failed & { ok: boolean; value?: { manifest: LoadedManifest } };
    if (!again.ok || !again.value) {
      emit(again);
      return;
    }
    const { manifest } = again.value;
    const same = JSON.stringify([manifest.items.map((item) => item.description), manifest.options?.modes ?? []])
      === JSON.stringify([asked.descriptions, asked.modes]);
    if (!same) {
      error(`batch ${batchId} is there with other tasks or modes than those of this run; nothing was written`, ERROR_REASON.USAGE);
      return;
    }
    current.tryStore('batch_written', 'yes');
    output({ batch_id: batchId, batchId, manifest }, raw);
  }

  /** `quick-batch create --run`: the tasks and modes of the run. A second call gives the batch of the first. */
  function createFromRun(current: RunInput): void {
    // The run holds the id before the batch is written. `batch_written` then says that the batch was there, so a
    // batch that the user removed is reported as missing and is not made again.
    const made = current.steps['batch_id'];
    if (made !== undefined) {
      // A second call resumes the batch, so a HEAD that does not continue the batch is refused (REQ-QB-12).
      const again = resume(made, presentHead() ?? '') as Failed & { ok: boolean; value?: { manifest: LoadedManifest } };
      const unrecorded = current.steps['batch_written'] === undefined;
      const neverWritten = !again.ok && again.code === 'batch_not_found' && unrecorded;
      // A batch that is there and not recorded as written goes on below: it is compared with the tasks of this run.
      if (!neverWritten && !(again.ok && unrecorded)) {
        emit(again.ok && again.value ? { ok: true, value: { batch_id: made, batchId: made, manifest: again.value.manifest } } : again);
        return;
      }
    }
    const file = given(current.values['file']);
    const parsed = (file !== undefined
      ? qb.parseTaskListFromFile(ctx, file)
      : qb.parseTaskList(given(current.values['tasks']) ?? '')) as Failed & { ok: boolean; value?: Array<{ description: string }> };
    if (!parsed.ok) {
      refuse(error, parsed);
      return;
    }
    const modes = quickBatch.QUICK_BATCH_MODES.filter((mode) => current.values[mode] === true);
    const descriptions = (parsed.value ?? []).map((it) => it.description);
    const created = qb.createBatch(ctx, descriptions.map((description) => ({ description })), {
      baseRevision: presentHead(),
      batchOptions: { modes },
      reserved: () => current.stored?.('batch_id') ?? made,
      beforeWrite: (batchId: string) => current.tryStore('batch_id', batchId),
    }) as Failed & { ok: boolean; value?: { batchId: string } };
    if (created.code === 'batch_exists' && created.batchId !== undefined) {
      answerWritten(current, created.batchId, { descriptions, modes });
      return;
    }
    if (!created.ok || !created.value) {
      refuse(error, created);
      return;
    }
    // The batch is written. A run that cannot store this now stores it at the next call.
    current.tryStore('batch_written', 'yes');
    output({ batch_id: created.value.batchId, ...created.value }, raw);
  }

  routeHubCommandFamily({
    family: 'quick-batch',
    args,
    subcommands: [
      'create',
      'update',
      'resume',
      'complete',
      'effective-concurrency',
      'merge-eligible',
      'spawn-plan',
      'filter-executed',
      'verification-routing',
      'merge-routing',
      'cleanup-entry',
      'parse-args',
      'item',
      'merge-manifest',
    ],
    handlers: {
      // `quick-batch item --batch <id>|--run <id> --quick-id <id>`
      item: () => {
        const flags = read('item');
        const batchId = batchOf(flags['batch']);
        const quickId = given(flags['quick-id']);
        if (!batchId || !quickId) {
          return makeInvalidArgs('--batch/--quick-id', 'Usage: gsd-tools quick-batch item (--batch <id> | --run <id>) --quick-id <id>', ERROR_REASON.USAGE);
        }
        // #7888: the verb makes the folder, so that no shell line holds its path.
        withBatch(batchId, (manifest) => {
          const described = quickBatch.describeItem(ctx as never, manifest as never, quickId) as { ok: boolean; value?: { item_dir: string } };
          if (described.ok && described.value) platformEnsureDir(described.value.item_dir);
          return described;
        });
      },
      // `quick-batch merge-manifest --batch <id>|--run <id> --eligible <json-array>`
      'merge-manifest': () => {
        const flags = read('merge-manifest');
        const batchId = batchOf(flags['batch']);
        const eligible = parseJsonArg<string[]>(given(flags['eligible']), '--eligible');
        if (!eligible.ok) return makeInvalidArgs('--eligible', eligible.reason, ERROR_REASON.USAGE);
        if (!batchId || !Array.isArray(eligible.value)) {
          return makeInvalidArgs('--batch/--eligible', 'Usage: gsd-tools quick-batch merge-manifest (--batch <id> | --run <id>) --eligible <json-array>', ERROR_REASON.USAGE);
        }
        withBatch(batchId, (manifest) => ({ ok: true, value: mergeManifest(ctx, manifest, eligible.value, dispatch, run?.file) }));
      },
      // `quick-batch create --file <path> [--base-revision <sha>] [--options <json>]`, or `create --run <id>`
      create: () => {
        const flags = read('create');
        const filePath = given(flags['file']);
        if (run && filePath === undefined) {
          createFromRun(run);
          return;
        }
        if (!filePath) {
          return makeInvalidArgs('--file', 'Usage: gsd-tools quick-batch create --file <path> [--base-revision <sha>] [--options <json>]', ERROR_REASON.USAGE);
        }
        const parsed = qb.parseTaskListFromFile(ctx, filePath) as { ok: boolean; reason?: string; value?: Array<{ description: string }> };
        if (!parsed.ok) {
          return makeInvalidArgs('--file', parsed.reason ?? 'unable to parse task list', ERROR_REASON.USAGE);
        }
        // #7888: the batch records a commit id, never a name that can move. '' is read as no revision.
        const baseName = given(flags['base-revision']);
        const baseRevision = baseName ? resolveRevision(ctx, baseName) : undefined;
        if (baseRevision === null) return refuseRevision('--base-revision', baseName as string);
        const optionsRaw = given(flags['options']);
        let batchOptions: Record<string, unknown> | undefined;
        if (optionsRaw !== undefined) {
          const optResult = parseJsonArg<Record<string, unknown>>(optionsRaw, '--options');
          if (!optResult.ok) return makeInvalidArgs('--options', optResult.reason, ERROR_REASON.USAGE);
          // #6655: the loader accepts only an object `options`, so refuse any
          // other JSON value before createBatch allocates ids or writes BATCH.json.
          // `null` still means "no options" and is stored as `{}`.
          const optValue: unknown = optResult.value;
          if (optValue !== null && (typeof optValue !== 'object' || Array.isArray(optValue))) {
            const got = Array.isArray(optValue) ? 'an array' : `a ${typeof optValue}`;
            return makeInvalidArgs('--options', `--options must be a JSON object, got ${got}`, ERROR_REASON.USAGE);
          }
          batchOptions = optResult.value;
        }
        const items = (parsed.value ?? []).map((it) => ({ description: it.description }));
        const created = qb.createBatch(ctx, items, { baseRevision, batchOptions }) as { ok?: boolean; value?: { batchId?: string } };
        emit(created.ok && created.value ? { ok: true, value: { batch_id: created.value.batchId, ...created.value } } : created);
      },
      // `quick-batch update --batch <id> [--updates <json> | --updates-file <path>] [--head-revision <sha> | --record-head]`
      // `--head-revision` records the HEAD the batch itself left behind (#6203), and `--record-head` takes it from the
      // checkout (#7888); `--updates` defaults to `[]` when only a head revision is recorded.
      update: () => {
        const flags = read('update');
        const batchId = batchOf(flags['batch']);
        // '' is a --head-revision given without a revision (bare, or before a flag).
        const headRaw = given(flags['head-revision']);
        const recordHead = flags['record-head'] === true;
        let headRevision = headRaw || (recordHead ? presentHead() : undefined);
        const file = given(flags['updates-file']);
        const twoHeads = recordHead && headRaw !== undefined;
        if (!batchId || twoHeads || (headRaw !== undefined && !headRaw) || (file !== undefined && given(flags['updates']) !== undefined)) {
          return makeInvalidArgs('--batch', 'Usage: gsd-tools quick-batch update --batch <id> [--updates <json> | --updates-file <path>] [--head-revision <sha> | --record-head]', ERROR_REASON.USAGE);
        }
        if (recordHead && !headRevision) {
          // git reports no HEAD when `planning.sub_repos` cannot be read or the repository does not answer, so that is
          // the reason to give.
          const refused = quickBatch.checkoutRefusal(ctx as never);
          if (refused !== null) return emit(refused);
          return makeInvalidArgs('--record-head', '--record-head: git cannot report HEAD', ERROR_REASON.USAGE);
        }
        if (headRaw) {
          const id = resolveRevision(ctx, headRaw);
          if (id === null) return refuseRevision('--head-revision', headRaw);
          headRevision = id;
        }
        let updates: unknown[] = [];
        let updatesRaw = given(flags['updates']);
        if (file !== undefined) {
          const read = quickBatch.readPlanningFile(ctx as never, file, '--updates-file');
          if (!read.ok) return makeInvalidArgs('--updates-file', read.reason, ERROR_REASON.USAGE);
          updatesRaw = read.value.content;
        }
        if (updatesRaw !== undefined || headRevision === undefined) {
          // The message names the flag that the call used.
          const source = file !== undefined ? '--updates-file' : '--updates';
          const updatesResult = parseJsonArg<unknown[]>(updatesRaw, source);
          if (!updatesResult.ok) return makeInvalidArgs(source, updatesResult.reason, ERROR_REASON.USAGE);
          updates = updatesResult.value;
        }
        emit(headRevision !== undefined
          ? qb.updateBatchItems(ctx, batchId, updates, { headRevision })
          : qb.updateBatchItems(ctx, batchId, updates));
      },
      // `quick-batch resume --batch <id> [--current-base-revision <sha>]`
      resume: () => {
        const flags = read('resume');
        const batchId = given(flags['batch']) ?? fromRun('resume') ?? fromRun('batch_id');
        if (!batchId) {
          return makeInvalidArgs('--batch', 'Usage: gsd-tools quick-batch resume --batch <id> [--current-base-revision <sha>]', ERROR_REASON.USAGE);
        }
        const currentBaseRevision = given(flags['current-base-revision']);
        if (currentBaseRevision === '') return makeInvalidArgs('--current-base-revision', '--current-base-revision needs a revision', ERROR_REASON.USAGE);
        // #7888: a run is checked against the present HEAD (REQ-QB-12).
        emit(resume(batchId, currentBaseRevision ?? (run ? presentHead() ?? '' : undefined)));
      },
      // `quick-batch complete --batch <id> --quick-id <id> --description <t> --date <d> --commit <sha> [--directory <dir>]`
      complete: () => {
        const flags = read('complete');
        const batchId = batchOf(flags['batch']);
        const quickId = given(flags['quick-id']);
        const description = given(flags['description']);
        const date = given(flags['date']);
        const commit = given(flags['commit']);
        // #7888: with a run, the description, date and folder come from the manifest.
        if (run && batchId && quickId && commit) {
          withBatch(batchId, (manifest) => {
            const described = quickBatch.describeItem(ctx as never, manifest as never, quickId) as Failed & {
              ok: boolean; value?: { description: string; item_dir: string };
            };
            if (!described.ok || !described.value) return described;
            return qb.completeQuickItem(ctx, batchId, quickId, {
              description: description ?? described.value.description,
              date: date ?? realClock.localToday(),
              commit,
              directory: given(flags['directory']) ?? described.value.item_dir,
            });
          });
          return;
        }
        if (!batchId || !quickId || !description || !date || !commit) {
          return makeInvalidArgs(
            '--batch/--quick-id/--description/--date/--commit',
            'Usage: gsd-tools quick-batch complete --batch <id> --quick-id <id> --description <t> --date <d> --commit <sha> [--directory <dir>]',
            ERROR_REASON.USAGE,
          );
        }
        const directory = given(flags['directory']);
        emit(qb.completeQuickItem(ctx, batchId, quickId, { description, date, commit, directory }));
      },
      // `quick-batch effective-concurrency --jobs <auto|N> --task-count <N> --capacity <N> --isolation <str> [--mutating]`
      'effective-concurrency': () => {
        const flags = read('effective-concurrency');
        const jobsRaw = given(flags['jobs']) ?? (run ? given(run.values['jobs']) ?? 'auto' : undefined);
        const taskCount = Number(given(flags['task-count']));
        const capacity = Number(given(flags['capacity']));
        const isolation = given(flags['isolation']) ?? '';
        if (jobsRaw === undefined || !Number.isFinite(taskCount) || !Number.isFinite(capacity)) {
          return makeInvalidArgs(
            '--jobs/--task-count/--capacity',
            'Usage: gsd-tools quick-batch effective-concurrency --jobs <auto|N> --task-count <N> --capacity <N> --isolation <str> [--mutating]',
            ERROR_REASON.USAGE,
          );
        }
        const jobs: 'auto' | number = jobsRaw === 'auto' ? 'auto' : Number(jobsRaw);
        const mutating = flags['mutating'] === true;
        output({
          concurrency: dispatch.computeEffectiveConcurrency({ jobs, taskCount, capacity, isolation, mutating }),
        }, raw);
      },
      // `quick-batch merge-eligible --wave-order <json-array> --ready <json-array>`
      'merge-eligible': () => {
        const flags = read('merge-eligible');
        const waveOrderResult = parseJsonArg<string[]>(given(flags['wave-order']), '--wave-order');
        if (!waveOrderResult.ok) return makeInvalidArgs('--wave-order', waveOrderResult.reason, ERROR_REASON.USAGE);
        const readyResult = parseJsonArg<string[]>(given(flags['ready']), '--ready');
        if (!readyResult.ok) return makeInvalidArgs('--ready', readyResult.reason, ERROR_REASON.USAGE);
        output({
          mergeable: dispatch.computeMergeOrder(waveOrderResult.value, new Set(readyResult.value)),
        }, raw);
      },
      // `quick-batch spawn-plan --eligible <json-array> --capacity <N> --in-flight <N> [--refused <json-array>]`
      'spawn-plan': () => {
        const flags = read('spawn-plan');
        const eligibleResult = parseJsonArg<string[]>(given(flags['eligible']), '--eligible');
        if (!eligibleResult.ok) return makeInvalidArgs('--eligible', eligibleResult.reason, ERROR_REASON.USAGE);
        const capacity = Number(given(flags['capacity']));
        const currentInFlight = Number(given(flags['in-flight']));
        if (!Number.isFinite(capacity) || !Number.isFinite(currentInFlight)) {
          return makeInvalidArgs(
            '--capacity/--in-flight',
            'Usage: gsd-tools quick-batch spawn-plan --eligible <json-array> --capacity <N> --in-flight <N> [--refused <json-array>]',
            ERROR_REASON.USAGE,
          );
        }
        let refused: string[] = [];
        const refusedRaw = given(flags['refused']);
        if (refusedRaw !== undefined) {
          const refusedResult = parseJsonArg<string[]>(refusedRaw, '--refused');
          if (!refusedResult.ok) return makeInvalidArgs('--refused', refusedResult.reason, ERROR_REASON.USAGE);
          refused = refusedResult.value;
        }
        output(dispatch.computeSpawnPlan({ eligibleIds: eligibleResult.value, capacity, currentInFlight, refused }), raw);
      },
      // `quick-batch filter-executed --eligible <json-array> --executed <json-array>`
      // Crash-window duplicate-dispatch guard (#3677): splits this round's
      // eligible ids into `spawnEligible` (safe to dispatch) and
      // `alreadyExecuted` (SUMMARY.md already exists on disk — caller
      // determines this via its own filesystem check; NEVER re-dispatch
      // these — merge-wave.md's own on-disk criterion picks them up).
      'filter-executed': () => {
        const flags = read('filter-executed');
        const eligibleResult = parseJsonArg<string[]>(given(flags['eligible']), '--eligible');
        if (!eligibleResult.ok) return makeInvalidArgs('--eligible', eligibleResult.reason, ERROR_REASON.USAGE);
        const executedResult = parseJsonArg<string[]>(given(flags['executed']), '--executed');
        if (!executedResult.ok) return makeInvalidArgs('--executed', executedResult.reason, ERROR_REASON.USAGE);
        output(dispatch.filterAlreadyExecuted(eligibleResult.value, executedResult.value), raw);
      },
      // `quick-batch verification-routing --status <passed|gaps_found|human_needed>`
      'verification-routing': () => {
        const status = given(read('verification-routing')['status']);
        if (typeof status !== 'string' || !(VERIFIER_STATUSES as ReadonlySet<string>).has(status)) {
          return makeInvalidArgs(
            '--status',
            'Usage: gsd-tools quick-batch verification-routing --status <passed|gaps_found|human_needed>',
            ERROR_REASON.USAGE,
          );
        }
        output(dispatch.routeVerificationOutcome(status), raw);
      },
      // `quick-batch merge-routing --kind <merged|merge_failed|scope_violation> [--detail <text>]`
      'merge-routing': () => {
        const flags = read('merge-routing');
        const kind = given(flags['kind']);
        if (kind !== 'merged' && kind !== 'merge_failed' && kind !== 'scope_violation') {
          return makeInvalidArgs(
            '--kind',
            'Usage: gsd-tools quick-batch merge-routing --kind <merged|merge_failed|scope_violation> [--detail <text>]',
            ERROR_REASON.USAGE,
          );
        }
        const detail = given(flags['detail']);
        output(dispatch.routeMergeOutcome(detail !== undefined ? { kind, detail } : { kind }), raw);
      },
      // `quick-batch cleanup-entry --agent-id <id|null> --worktree-path <p> --branch <b> --expected-base <b> [--allowed-bases <json-array>] --plan-content <text>`
      'cleanup-entry': () => {
        const flags = read('cleanup-entry');
        const agentIdRaw = given(flags['agent-id']);
        const worktreePath = given(flags['worktree-path']);
        const branch = given(flags['branch']);
        const expectedBase = given(flags['expected-base']);
        const planContent = given(flags['plan-content']);
        if (!worktreePath || !branch || !expectedBase || planContent === undefined) {
          return makeInvalidArgs(
            '--worktree-path/--branch/--expected-base/--plan-content',
            'Usage: gsd-tools quick-batch cleanup-entry --worktree-path <p> --branch <b> --expected-base <b> --plan-content <text> [--agent-id <id>] [--allowed-bases <json-array>]',
            ERROR_REASON.USAGE,
          );
        }
        let allowedBases: string[] | undefined;
        const allowedBasesRaw = given(flags['allowed-bases']);
        if (allowedBasesRaw !== undefined) {
          const allowedResult = parseJsonArg<string[]>(allowedBasesRaw, '--allowed-bases');
          if (!allowedResult.ok) return makeInvalidArgs('--allowed-bases', allowedResult.reason, ERROR_REASON.USAGE);
          allowedBases = allowedResult.value;
        }
        output(dispatch.buildCleanupManifestEntry({
          agentId: agentIdRaw ?? null,
          worktreePath,
          branch,
          expectedBase,
          allowedBases,
          planContent,
        }), raw);
      },
      // `quick-batch parse-args --stdin` (preferred, #4780 — the caller feeds
      // the typed text through a QUOTED heredoc, so the shell never parses it:
      // quotes, `$(...)`, backticks and newlines in attacker-influenced task
      // text cannot break out of any shell position, because there is no
      // shell position for the text to occupy).
      // `quick-batch parse-args --text "<raw string>"` (still supported for a
      // caller that already holds the text as ONE real argv element with no
      // shell quoting involved, e.g. a test harness; it is NOT safe to build
      // that argument by splicing user text into a shell command line).
      // In both forms this handler does the whitespace split itself, in Node,
      // so shell pathname expansion (globbing) never happens.
      // `quick-batch parse-args -- <already-tokenized args>` (legacy/direct
      // form — still supported for a caller that already has a real argv
      // array with no shell splitting involved, e.g. a test harness).
      'parse-args': () => {
        const flags = read('parse-args');
        if (flags['stdin'] === true) {
          let stdinText: string;
          try {
            stdinText = (_readStdin ?? readProcessStdin)();
          } catch (readError) {
            return makeInvalidArgs(
              '--stdin',
              `could not read standard input: ${readError instanceof Error ? readError.message : String(readError)}`,
              ERROR_REASON.USAGE,
            );
          }
          const stdinTokens = stdinText.trim().length === 0 ? [] : stdinText.trim().split(/\s+/);
          emit(dispatch.parseQuickBatchArgs(stdinTokens));
          return;
        }
        const textArg = given(flags['text']);
        if (textArg !== undefined) {
          const rawArgs = textArg.trim().length === 0 ? [] : textArg.trim().split(/\s+/);
          emit(dispatch.parseQuickBatchArgs(rawArgs));
          return;
        }
        emit(dispatch.parseQuickBatchArgs(flags['--'] as string[]));
      },
    },
    unknownMessage: (subcommand: string, available: string[]) =>
      `Unknown quick-batch subcommand. Available: ${available.join(', ')}`,
    error,
    cwd,
    raw,
  });
}

export = {
  routeQuickBatchCommand,
};
