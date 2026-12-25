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
// #5118: the writer set is owned by src/verification.cts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');

const { output, ERROR_REASON } = io;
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

interface RouteQuickBatchCommandOptions {
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string, extra?: Record<string, unknown>) => void;
  _quickBatch?: QuickBatchModule;
  _quickBatchDispatch?: QuickBatchDispatchModule;
  /** Test seam: replaces the default read of the process's standard input. */
  _readStdin?: () => string;
  /** The resolved ProjectContext (ADR-4908); `unknown` here because lint forbids importing project-context in a router, and the verb checks it. */
  ctx?: unknown;
}

/** Default stdin reader for `parse-args --stdin` (fd 0, UTF-8, whole stream). */
function readProcessStdin(): string {
  return nodeFs.readFileSync(0, 'utf8');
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
    return { ok: false, reason: `${label} is not valid JSON: ${parsed.error ?? 'unknown parse error'}` };
  }
  return { ok: true, value: parsed.value as T };
}

// ─── Implementation ───────────────────────────────────────────────────────────

function routeQuickBatchCommand({ args, cwd, raw, error, _quickBatch, _quickBatchDispatch, _readStdin, ctx }: RouteQuickBatchCommandOptions): void {
  const qb: QuickBatchModule = _quickBatch ?? (quickBatch as unknown as QuickBatchModule);
  const dispatch: QuickBatchDispatchModule = _quickBatchDispatch ?? (quickBatchDispatch as unknown as QuickBatchDispatchModule);

  /** The flags of one verb, read through its declared spec (#6089); a rejected call goes to `error`. */
  const read = (verb: string) => parseNamedArgsOrExit(args, specFor(`quick-batch.${verb}`), error);

  /** Forward a `Result<T>` from either module straight to output()/error(). */
  function emit(result: unknown): void {
    if (result && typeof result === 'object' && 'ok' in result) {
      const { ok, reason, value, ...facts } = result as { ok: boolean; reason?: string; value?: unknown; [fact: string]: unknown };
      if (!ok) {
        // #6532: the typed facts of a failure (`field`, `batch_locations`,
        // `repair_argv`) go to `--json-errors` callers beside its text.
        const message = reason ?? 'quick-batch command failed';
        if (Object.keys(facts).length > 0) error(message, ERROR_REASON.USAGE, facts);
        else error(message, ERROR_REASON.USAGE);
        return;
      }
      output(value, raw);
      return;
    }
    output(result, raw);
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
    ],
    handlers: {
      // `quick-batch create --file <path> [--base-revision <sha>] [--options <json>]`
      create: () => {
        const flags = read('create');
        const filePath = given(flags['file']);
        if (!filePath) {
          return makeInvalidArgs('--file', 'Usage: gsd-tools quick-batch create --file <path> [--base-revision <sha>] [--options <json>]', ERROR_REASON.USAGE);
        }
        const parsed = qb.parseTaskListFromFile(ctx, filePath) as { ok: boolean; reason?: string; value?: Array<{ description: string }> };
        if (!parsed.ok) {
          return makeInvalidArgs('--file', parsed.reason ?? 'unable to parse task list', ERROR_REASON.USAGE);
        }
        const baseRevision = given(flags['base-revision']);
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
        emit(qb.createBatch(ctx, items, { baseRevision, batchOptions }));
      },
      // `quick-batch update --batch <id> [--updates <json>] [--head-revision <sha>]`
      // `--head-revision` records the HEAD the batch itself left behind (#6203);
      // `--updates` defaults to `[]` when only a head revision is recorded.
      update: () => {
        const flags = read('update');
        const batchId = given(flags['batch']);
        // '' is a --head-revision given without a revision (bare, or before a flag).
        const headRaw = given(flags['head-revision']);
        const headRevision = headRaw || undefined;
        if (!batchId || (headRaw !== undefined && !headRevision)) {
          return makeInvalidArgs('--batch', 'Usage: gsd-tools quick-batch update --batch <id> [--updates <json>] [--head-revision <sha>]', ERROR_REASON.USAGE);
        }
        let updates: unknown[] = [];
        const updatesRaw = given(flags['updates']);
        if (updatesRaw !== undefined || headRevision === undefined) {
          const updatesResult = parseJsonArg<unknown[]>(updatesRaw, '--updates');
          if (!updatesResult.ok) return makeInvalidArgs('--updates', updatesResult.reason, ERROR_REASON.USAGE);
          updates = updatesResult.value;
        }
        emit(headRevision !== undefined
          ? qb.updateBatchItems(ctx, batchId, updates, { headRevision })
          : qb.updateBatchItems(ctx, batchId, updates));
      },
      // `quick-batch resume --batch <id> [--current-base-revision <sha>]`
      resume: () => {
        const flags = read('resume');
        const batchId = given(flags['batch']);
        if (!batchId) {
          return makeInvalidArgs('--batch', 'Usage: gsd-tools quick-batch resume --batch <id> [--current-base-revision <sha>]', ERROR_REASON.USAGE);
        }
        const currentBaseRevision = given(flags['current-base-revision']);
        emit(qb.resumeBatch(ctx, batchId, currentBaseRevision !== undefined ? { currentBaseRevision } : {}));
      },
      // `quick-batch complete --batch <id> --quick-id <id> --description <t> --date <d> --commit <sha> [--directory <dir>]`
      complete: () => {
        const flags = read('complete');
        const batchId = given(flags['batch']);
        const quickId = given(flags['quick-id']);
        const description = given(flags['description']);
        const date = given(flags['date']);
        const commit = given(flags['commit']);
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
        const jobsRaw = given(flags['jobs']);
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
