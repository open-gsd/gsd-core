/**
 * Quick-Batch Core Primitives (#3675, part of epic #3344 / ADR-1239
 * "Quick-batch binding").
 *
 * Pure/state primitives and CLI-testable core operations for batching
 * several `/gsd:quick`-shaped tasks together: task-list parsing, collision-safe
 * quick-ID preallocation, `BATCH.json` schema/validation/resume, deterministic
 * dependency-DAG + file-overlap wave construction, and exactly-once STATE.md
 * completion. NO agent dispatch, NO worktree creation, NO user-facing command —
 * those are Phase 4 (#3676)'s job. This module only ADDS new call sites onto
 * existing, unmodified primitives:
 *
 *   - `cmdInitQuick`'s quick-ID grammar (src/init.cts) — replicated here (NOT
 *     delegated to per-item, since that function's own 2-second granularity is
 *     not collision-safe under batch allocation; see `allocateQuickIds`).
 *   - `appendQuickTaskRow` (src/markdown-table.cts) — reused as-is, called at
 *     most once per quick id, gated by our own idempotency check (see
 *     `hasQuickTaskRow`) since the function itself carries no idempotency.
 *   - `withPlanningLock` (src/planning-workspace.cts) — reused as-is; every
 *     durable, cross-call collision-sensitive operation here
 *     (`createBatch`/`completeQuickItem`/`resumeBatch`) runs inside exactly
 *     ONE (never nested) `withPlanningLock` transaction.
 *   - `readModifyWriteStateMd` (src/state.cts) — reused as-is; `completeQuickItem`
 *     appends its STATE.md row through it, under the STATE.md lock (#5120).
 *   - `partitionByFileOverlap` (src/file-overlap-partitioner.cts, #3674) —
 *     reused as-is, called per dependency-DAG layer in `computeWaves`, over
 *     PRE-NORMALIZED `planned_files` (normalization happens at THIS module's
 *     boundary, never inside the Phase 2 helper — its own design lock).
 *
 * `BATCH.json` lives at `.planning/quick-batches/<batch-id>/BATCH.json` — a
 * SIBLING of `.planning/quick/`, never inside it, so `scanQuickTasks`
 * (src/audit.cts) never misreads a batch manifest as a broken quick task.
 *
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/quick-batch.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { requireSafePath, safeJsonParse, PathAcceptance } from './security.cjs';
import {
  appendQuickTaskRow,
  ensureQuickTasksSection,
  parseMarkdownTable,
  matchTableSchema,
  shownQuickTasksSections,
} from './markdown-table.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7888: an export= CommonJS module
import coreUtils = require('./core-utils.cjs');
const { generateSlugInternal } = coreUtils;
import type { Result } from './write-set.cjs';
import { posixNormalize, platformWriteSync } from './shell-command-projection.cjs';
import {
  checkoutRepository, commitRepositories, headCommit, isSafeRefArgument, isShallowCheckout,
  otherCheckout, otherText, silentCheckout, silentText, subReposProblem, type SilentRepository,
} from './gate-evaluation-scope.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7888: an export= CommonJS module
import io = require('./io.cjs');
const { printableArg, formatDiagnosticToken } = io;
import { realClock } from './clock.cjs';
import type { Clock } from './clock.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { withPlanningLock, planningDir, planningRoot, planningPaths, quickDirFrom } = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5120: an export= CommonJS module (readModifyWriteStateMd)
import stateMod = require('./state.cjs');
const { readModifyWriteStateMd } = stateMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import fileOverlapPartitioner = require('./file-overlap-partitioner.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { partitionByFileOverlap } = fileOverlapPartitioner;
// `verifier_status` holds the verifier's own vocabulary; src/verification.cts owns that set (#5118).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6531: `export =` module, as above
import verificationMod = require('./verification.cjs');
const { VERIFIER_STATUSES } = verificationMod;
type VerifierStatus = verificationMod.VerifierStatus;

// ─── Batch modes (#7888; this module is their only owner) ─────────────────────

/** The modes a batch stores, in the order they are stored. */
const QUICK_BATCH_MODES: readonly string[] = Object.freeze(['research', 'validate']);
const MODES_FIELD = 'options.modes';
const WORKSTREAM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A refusal with its typed reason (`code`) and the fields that go with it. */
interface BatchFailure {
  ok: false;
  reason: string;
  code?: 'invalid_batch_modes' | 'batch_corrupt' | 'batch_modes_conflict' | 'batch_scope_conflict' | 'batch_not_found' | 'batch_exists'
    | 'lock_unavailable';
  /** The id of the batch that is there already (`batch_exists`). */
  batchId?: string;
  field?: string;
  modes?: string[];
  places?: string[];
}

/** `options.modes`: a list of distinct known modes in the order of `QUICK_BATCH_MODES`. */
function validateBatchModes(value: unknown): { ok: true; value: string[] } | BatchFailure {
  const at = Array.isArray(value) ? value.map((mode) => QUICK_BATCH_MODES.indexOf(mode as string)) : null;
  if (at === null || at.some((position, i) => position === -1 || (i > 0 && position <= at[i - 1]))) {
    return {
      ok: false,
      code: 'invalid_batch_modes',
      field: MODES_FIELD,
      reason: `${MODES_FIELD} must be a list of distinct modes in the order ${QUICK_BATCH_MODES.join(', ')}`,
    };
  }
  return { ok: true, value: [...(value as string[])] };
}

/**
 * The modes one call of a batch runs with. A batch with stored modes keeps them: a call names none or the same set. A
 * batch without them takes the modes of the call, and nothing stores them later.
 */
function resolveBatchModes(
  batch: { options: Record<string, unknown> },
  flagModes: readonly string[],
): { ok: true; value: string[] } | BatchFailure {
  const given = QUICK_BATCH_MODES.filter((mode) => flagModes.includes(mode));
  if (batch.options['modes'] === undefined) return { ok: true, value: given };
  const stored = validateBatchModes(batch.options['modes']);
  if (!stored.ok || given.length === 0 || given.join() === stored.value.join()) return stored;
  return {
    ok: false,
    code: 'batch_modes_conflict',
    modes: stored.value,
    reason: `the batch was created with the modes [${stored.value.join(', ')}]; resume it without a mode flag or with the same set`,
  };
}

// ─── Types ────────────────────────────────────────────────────────────────────

/** One parsed task-list entry (inline or `--file`). */
interface QuickBatchTaskItem {
  description: string;
}

/** Caller-supplied shape for one item going into `createBatch`. */
interface QuickBatchItemInput {
  description: string;
  /**
   * Dependency references, resolved against THIS batch's own item list only
   * (cross-batch dependencies are out of scope, per the #3675 design lock).
   * A numeric entry is a 0-based index into the `items` array passed to
   * `createBatch`; a string entry matches another item's own `clientId`.
   */
  dependsOn?: (number | string)[];
  /** Caller-chosen stable identifier, usable as a `dependsOn` string target. */
  clientId?: string;
  plannedFiles?: string[];
  directory?: string | null;
  worktree?: string | null;
  /** #3677: the item's dispatched worktree path, when known at creation (normally set later via `updateBatchItems`). */
  dispatchedWorktree?: string | null;
  /** #3677: the item's dispatched worktree branch, when known at creation (normally set later via `updateBatchItems`). */
  dispatchedBranch?: string | null;
  /** #3677: the merge-base `dispatchedBranch` forked from, when known at creation (normally set later via `updateBatchItems`). */
  dispatchedBase?: string | null;
}

type QuickBatchItemStatus = 'pending' | 'complete' | 'failed' | 'blocked';

/** One item as persisted in `BATCH.json`. */
interface QuickBatchItem {
  quick_id: string;
  client_id: string | null;
  description: string;
  status: QuickBatchItemStatus;
  /** Quick ids of this item's dependencies (resolved, canonical form). */
  depends_on: string[];
  /** Normalized (forward-slash) file paths. */
  planned_files: string[];
  directory: string | null;
  worktree: string | null;
  /**
   * #3677: this item's dispatched worktree path, persisted durably (via
   * `updateBatchItems`) once `worktree.create` succeeds — the crash-window
   * duplicate-dispatch guard's recovery path. It outlives the coordinator
   * process: `quick-batch merge-manifest` builds each entry from these three
   * fields, so a RESUMED coordinator merges an item that a PRIOR process
   * dispatched (see the #3677 design, PR #4240, §1).
   *
   * Deliberately a SEPARATE field from the pre-existing `worktree` above,
   * not a reuse of it: `worktree`'s own `loadBatch` validation requires the
   * path to exist on disk, which is fatal here — a successful merge
   * legitimately REMOVES the worktree, and this field's whole purpose is to
   * keep being readable (and clearable) after that removal. No existence
   * check applies to this field or the two below.
   */
  dispatched_worktree: string | null;
  /** #3677: this item's dispatched worktree branch — same durable-fallback purpose as `dispatched_worktree` above. */
  dispatched_branch: string | null;
  /** #3677: the merge-base `dispatched_branch` forked from — same durable-fallback purpose as `dispatched_worktree` above. */
  dispatched_base: string | null;
  /** Dependency-DAG + file-overlap wave index, assigned once at `createBatch` time. */
  wave: number;
  /** Set by `completeQuickItem` alongside the STATE.md row it records. */
  commit: string | null;
  /** Free-text diagnostic for a `failed` item. Written by a future dispatcher (Phase 4); this phase only carries the field through validation/resume. */
  failure_reason: string | null;
  // ── #6531: the schema-2 recovery records (ADR-1239 amendment of 2026-11-24). ──
  // Present on every item of a schema-2 manifest and absent from a schema-1 one:
  // a schema-1 loader rebuilds items from the fields it knows, so a record stored
  // under schema 1 would vanish on its next rewrite. They are always the last
  // four keys of an item, in this order, so an in-place upgrade writes the same
  // bytes the loader would.
  /** Set once the `quick-batch update` that persists this item's `depends_on` and `planned_files` lands. */
  planned?: boolean;
  /** The merged record: the item's work is in the checkout and `commit` holds the commit that brought it in. */
  merged?: boolean;
  /** Set before a merge call (the item's branch tip and the HEAD at the call); cleared by the write that resolves it. */
  merge_in_flight?: QuickBatchMergeInFlight | null;
  /** The verifier's status for this item (`--validate`), in the verifier's own vocabulary. */
  verifier_status?: VerifierStatus | null;
}

/** #6531: an item's merge-in-flight record. Both are commit ids, opaque to this module. */
interface QuickBatchMergeInFlight {
  tip: string;
  head: string;
}

/**
 * #6531: the `BATCH.json` schema versions this core reads. It writes only the
 * newest: a schema-1 manifest is upgraded in place by its first write.
 */
type QuickBatchSchemaVersion = 1 | 2;
const BATCH_SCHEMA_VERSION = 2;

/**
 * The largest `BATCH.json` text, in UTF-16 code units, the loader and the
 * sibling-manifest scan read (`safeJsonParse`'s `maxLength`). #6531: every
 * writer refuses a manifest whose serialization is longer, so a write never
 * leaves a batch it cannot read.
 */
const BATCH_JSON_MAX_LENGTH = 1048576;

/** The full `BATCH.json` document. */
interface QuickBatchManifest {
  schema_version: QuickBatchSchemaVersion;
  batch_id: string;
  created_at: string;
  /** Batch-level options of the caller, round-tripped verbatim. This module reads `modes` of them (#7888). */
  options: Record<string, unknown>;
  /** The git revision this batch was created against, when the caller supplies one (see `createBatch`'s `baseRevision` option). Null when not tracked. */
  base_revision: string | null;
  /**
   * #6203: the git HEAD the batch itself last recorded (`quick-batch update
   * --head-revision`) after one of its own HEAD-moving steps (an executor
   * commit, a wave merge, the final docs commit). `resumeBatch` accepts a
   * live HEAD that is this commit or descends from it, falling back to
   * `base_revision` when the batch never recorded one, and refuses a HEAD that
   * does not (ADR-1239, amendment of 2026-11-24). Null (or absent in a manifest
   * written before this field existed) means "the batch has not moved HEAD".
   */
  head_revision: string | null;
  items: QuickBatchItem[];
}

// ─── Quick-id grammar (QUICK_ID_RE is owned by planning-workspace) ────────────

const { QUICK_ID_RE } = planningWorkspace;
const QUICK_ID_LENGTH = 10;
const MAX_TIME_BLOCK = 36 * 36 * 36 - 1; // 3-char base36 ceiling (46655)

function idFromDateAndBlock(dateStr: string, block: number): string {
  return dateStr + '-' + block.toString(36).padStart(3, '0');
}

/** yyMMdd + starting time-block (floor(secondsSinceMidnight/2)) for `instant`. */
function dateAndStartBlock(instant: Date): { dateStr: string; startBlock: number } {
  const yy = String(instant.getFullYear()).slice(-2);
  const mm = String(instant.getMonth() + 1).padStart(2, '0');
  const dd = String(instant.getDate()).padStart(2, '0');
  const dateStr = yy + mm + dd;
  const secondsSinceMidnight = instant.getHours() * 3600 + instant.getMinutes() * 60 + instant.getSeconds();
  const startBlock = Math.floor(secondsSinceMidnight / 2);
  return { dateStr, startBlock };
}

/**
 * Generate `count` distinct `YYMMDD-xxx` ids starting at `startBlock`,
 * advancing past any id already in `used` (mutated in place with the newly
 * allocated ids too, so a second call sharing the same `used` set never
 * re-issues one of them). Throws if the day's block space is exhausted
 * (46656 ids/day — never reachable in practice, but a real fail-closed ceiling
 * rather than an infinite loop).
 */
function allocateIdsGivenUsed(dateStr: string, startBlock: number, count: number, used: Set<string>): string[] {
  const result: string[] = [];
  let block = startBlock;
  while (result.length < count) {
    if (block > MAX_TIME_BLOCK) {
      throw new Error(`quick-batch: exhausted collision-free quick ids for ${dateStr} (advanced past block ${MAX_TIME_BLOCK})`);
    }
    const candidate = idFromDateAndBlock(dateStr, block);
    if (!used.has(candidate)) {
      used.add(candidate);
      result.push(candidate);
    }
    block++;
  }
  return result;
}

/** Existing quick ids already claimed on disk under `.planning/quick/`. */
function collectExistingQuickIds(quickDir: string): Set<string> {
  const usedIds = new Set<string>();
  let entries: string[];
  try {
    entries = fs.readdirSync(quickDir);
  } catch {
    return usedIds;
  }
  for (const name of entries) {
    const id = name.slice(0, QUICK_ID_LENGTH);
    if (QUICK_ID_RE.test(id) && (name.length === QUICK_ID_LENGTH || name[QUICK_ID_LENGTH] === '-')) usedIds.add(id);
  }
  return usedIds;
}

/**
 * Existing quick ids (and batch ids) already claimed by SIBLING batches under
 * `.planning/quick-batches/*` — mutates `used` in place. This is what makes
 * two concurrent (lock-serialized) `createBatch` calls collision-free even
 * before either batch has dispatched any real `.planning/quick/<id>-<slug>`
 * directory (#3675 design lock row 8/15): the second call's allocation scan
 * sees the first call's already-PERSISTED `BATCH.json`, not just real
 * dispatched directories. A corrupt/unreadable sibling manifest is skipped,
 * never allowed to block a DIFFERENT batch's allocation.
 */
function collectExistingBatchQuickIds(ctx: ProjectContext, used: Set<string>): void {
  const batchesDir = path.join(planningDir(ctx), 'quick-batches');
  let entries: string[];
  try {
    entries = fs.readdirSync(batchesDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const manifestPath = path.join(batchesDir, name, 'BATCH.json');
    let raw: string;
    try {
      raw = fs.readFileSync(manifestPath, 'utf-8');
    } catch {
      continue;
    }
    const parsed = safeJsonParse(raw, { maxLength: BATCH_JSON_MAX_LENGTH, label: 'sibling BATCH.json' });
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue;
    const obj = parsed.value as Record<string, unknown>;
    if (typeof obj.batch_id === 'string') used.add(obj.batch_id);
    if (Array.isArray(obj.items)) {
      for (const it of obj.items) {
        if (it && typeof it === 'object' && typeof (it as Record<string, unknown>).quick_id === 'string') {
          used.add((it as Record<string, unknown>).quick_id as string);
        }
      }
    }
  }
}

/**
 * Allocate `count` distinct, collision-free `YYMMDD-xxx` quick ids under
 * `withPlanningLock`, checked against on-disk `.planning/quick/` entries.
 *
 * NOTE: this primitive does NOT persist anything — it only reserves ids in
 * memory for the duration of one call. Cross-call collision-freedom (#3675
 * design lock row 8/15) is a property of `createBatch`, which allocates AND
 * durably writes `BATCH.json` inside the SAME lock transaction; two bare
 * `allocateQuickIds` calls with no intervening persistence can still overlap.
 * Exposed standalone for direct grammar-level testability (rows 7/13/14).
 */
function allocateQuickIds(ctx: ProjectContext, count: number, options: { clock?: Clock } = {}): Result<string[]> {
  requireProjectContext(ctx, 'allocateQuickIds');
  if (!Number.isInteger(count) || count < 1) {
    return { ok: false, reason: `count must be a positive integer, got ${String(count)}` };
  }
  const clock = options.clock ?? realClock;
  try {
    const ids = withPlanningLock(ctx, (): string[] => {
      const quickDir = quickDirFrom(planningDir(ctx));
      const used = collectExistingQuickIds(quickDir);
      collectExistingBatchQuickIds(ctx, used);
      const { dateStr, startBlock } = dateAndStartBlock(new Date(clock.now()));
      return allocateIdsGivenUsed(dateStr, startBlock, count, used);
    }, clock);
    return { ok: true, value: ids };
  } catch (err) {
    return thrownFailure(err);
  }
}

// ─── Task-list parsing ──────────────────────────────────────────────────────────

const BULLET_OR_NUMBER_RE = /^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/;

/**
 * Parse an inline bulleted (`-`/`*`) or numbered (`1.`/`1)`) task list.
 * Non-matching lines (blank lines, prose) are ignored. Order is preserved;
 * duplicate descriptions are preserved as distinct entries (never deduped).
 * Requires at least 2 items (#3675/#3344 AC minimum for a "batch").
 */
function parseTaskList(text: string): Result<QuickBatchTaskItem[]> {
  if (typeof text !== 'string') {
    return { ok: false, reason: 'task list input must be a string' };
  }
  const items: QuickBatchTaskItem[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = BULLET_OR_NUMBER_RE.exec(line);
    if (m) items.push({ description: m[1] });
  }
  if (items.length < 2) {
    return { ok: false, reason: `quick-batch requires at least 2 explicit tasks, found ${items.length}` };
  }
  return { ok: true, value: items };
}

/**
 * The text of a file that a flag names, strictly confined to the planning
 * workspace root (`.planning/`) — traversal, symlink escape, and
 * non-regular-file targets (directory, socket, device, FIFO) are all rejected.
 */
function readPlanningFile(ctx: ProjectContext, filePath: string, flag: string): Result<{ path: string; content: string }> {
  requireProjectContext(ctx, 'readPlanningFile');
  const root = planningRoot(ctx);
  // #7474: a relative path is read below .planning/ first, then below the project root; the check below confines both.
  const fromProject = path.resolve(ctx.projectRoot, filePath);
  const typed = !path.isAbsolute(filePath) && !fs.existsSync(path.resolve(root, filePath)) && fs.existsSync(fromProject)
    ? fromProject
    : filePath;
  let safePath: string;
  try {
    safePath = requireSafePath(typed, root, `quick-batch ${flag}`, PathAcceptance.AbsoluteInsideRoot);
  } catch (err) {
    return thrownFailure(err);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(safePath);
  } catch (err) {
    return { ok: false, reason: `unable to stat ${flag} path: ${thrownText(err)}` };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: `${flag} path is not a regular file: ${printableArg(filePath)}` };
  }
  try {
    return { ok: true, value: { path: safePath, content: fs.readFileSync(safePath, 'utf-8') } };
  } catch (err) {
    return { ok: false, reason: `unable to read ${flag} path: ${thrownText(err)}` };
  }
}

/** Parse a task list from a file under the rule of `readPlanningFile`. */
function parseTaskListFromFile(ctx: ProjectContext, filePath: string): Result<QuickBatchTaskItem[]> {
  requireProjectContext(ctx, 'parseTaskListFromFile');
  const read = readPlanningFile(ctx, filePath, '--file');
  return read.ok ? parseTaskList(read.value.content) : read;
}

// ─── Dependency-DAG validation ──────────────────────────────────────────────────

function resolveDependencyIndex(ref: number | string, items: QuickBatchItemInput[]): number | null {
  if (typeof ref === 'number') {
    return Number.isInteger(ref) && ref >= 0 && ref < items.length ? ref : null;
  }
  if (typeof ref === 'string') {
    const idx = items.findIndex((it) => it.clientId === ref);
    return idx === -1 ? null : idx;
  }
  return null;
}

/**
 * Validate that every `dependsOn` reference resolves to another item WITHIN
 * this same input array (never an unknown/cross-batch reference), and that
 * the resulting dependency graph is acyclic. Fails closed before any wave is
 * built, per the #3675 design lock.
 */
function validateDag(items: QuickBatchItemInput[]): Result<number[][]> {
  const adj: number[][] = items.map(() => []);
  for (let i = 0; i < items.length; i++) {
    const deps = items[i].dependsOn ?? [];
    for (const ref of deps) {
      const idx = resolveDependencyIndex(ref, items);
      if (idx === null) {
        return { ok: false, reason: `item ${i} (${shownValue(String(items[i].description))}) declares an unknown dependency reference: "${shownValue(String(ref))}"` };
      }
      if (idx === i) {
        return { ok: false, reason: `item ${i} (${shownValue(String(items[i].description))}) declares a dependency on itself` };
      }
      adj[i].push(idx);
    }
  }

  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color: number[] = new Array<number>(items.length).fill(WHITE);
  const stack: number[] = [];
  let cycleDiagnostic: string | null = null;

  const dfs = (u: number): boolean => {
    color[u] = GRAY;
    stack.push(u);
    for (const v of adj[u]) {
      if (color[v] === GRAY) {
        const idx = stack.indexOf(v);
        cycleDiagnostic = `dependency cycle detected: ${stack.slice(idx).concat(v).join(' -> ')}`;
        return true;
      }
      if (color[v] === WHITE && dfs(v)) return true;
    }
    stack.pop();
    color[u] = BLACK;
    return false;
  };

  for (let i = 0; i < items.length; i++) {
    if (color[i] === WHITE && dfs(i)) {
      return { ok: false, reason: cycleDiagnostic ?? 'dependency cycle detected' };
    }
  }
  return { ok: true, value: adj };
}

// ─── Wave construction (DAG readiness + partitionByFileOverlap) ────────────────

interface WaveInputItem {
  quickId: string;
  dependsOn: string[];
  plannedFiles: string[];
}

/** Reshape persisted `QuickBatchItem`s into `computeWaves`' input shape. */
function toWaveInput(items: QuickBatchItem[]): WaveInputItem[] {
  return items.map((it) => ({ quickId: it.quick_id, dependsOn: it.depends_on, plannedFiles: it.planned_files }));
}

/**
 * Deterministic wave construction: an item's wave is strictly after every one
 * of its dependencies' waves (DAG readiness), and no two items in the same
 * wave share a (normalized) file — reusing `partitionByFileOverlap` per
 * dependency-DAG layer, over path-separator-normalized `plannedFiles`
 * (normalization happens HERE, never inside `partitionByFileOverlap` itself,
 * per Phase 2's own design lock). Same input order always yields the same
 * waves. Fails closed on an unknown dependency or a cycle.
 */
function computeWaves(items: WaveInputItem[]): Result<string[][]> {
  const byId = new Map(items.map((it) => [it.quickId, it]));
  for (const it of items) {
    for (const dep of it.dependsOn) {
      if (!byId.has(dep)) {
        return { ok: false, reason: `item ${it.quickId} depends on unknown item ${shownValue(String(dep))}` };
      }
    }
  }

  const layer = new Map<string, number>();
  const state = new Map<string, 0 | 1 | 2>();
  let cycleDiagnostic: string | null = null;

  const visit = (id: string, pathStack: string[]): number => {
    const st = state.get(id) ?? 0;
    if (st === 1) {
      const idx = pathStack.indexOf(id);
      cycleDiagnostic = `dependency cycle detected: ${pathStack.slice(idx).concat(id).join(' -> ')}`;
      return -1;
    }
    if (st === 2) return layer.get(id) as number;
    state.set(id, 1);
    const it = byId.get(id) as WaveInputItem;
    let maxDepLayer = -1;
    for (const dep of it.dependsOn) {
      const depLayer = visit(dep, [...pathStack, id]);
      if (depLayer === -1) return -1;
      if (depLayer > maxDepLayer) maxDepLayer = depLayer;
    }
    const l = maxDepLayer + 1;
    layer.set(id, l);
    state.set(id, 2);
    return l;
  };

  for (const it of items) {
    if (visit(it.quickId, []) === -1) {
      return { ok: false, reason: cycleDiagnostic ?? 'dependency cycle detected' };
    }
  }

  const maxLayer = items.length ? Math.max(...items.map((it) => layer.get(it.quickId) as number)) : -1;
  const waves: string[][] = [];
  for (let l = 0; l <= maxLayer; l++) {
    const layerItems = items.filter((it) => layer.get(it.quickId) === l);
    const overlapInput = layerItems.map((it) => ({
      id: it.quickId,
      files: it.plannedFiles.map(posixNormalize),
    }));
    const stages = partitionByFileOverlap(overlapInput);
    for (const stage of stages) waves.push(stage);
  }
  return { ok: true, value: waves };
}

// ─── BATCH.json creation ────────────────────────────────────────────────────────

function batchManifestPath(ctx: ProjectContext, batchId: string): string {
  return path.join(planningDir(ctx), 'quick-batches', batchId, 'BATCH.json');
}

/**
 * The first folder below the planning folder of the project, on the way down to `folder`, that is a link, or null. The
 * planning folder itself can be a link. The start is spelled as `batchManifestPath` spells `folder`:
 * `ctx.planningRoot` is the real path, which differs from it under such a link.
 */
function linkBelowPlanning(ctx: ProjectContext, folder: string): string | null {
  let at = planningRoot(ctx);
  for (const part of path.relative(at, folder).split(path.sep)) {
    at = path.join(at, part);
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return at;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Create a new quick-batch: validates the dependency DAG, allocates N+1
 * collision-free quick ids (one for the batch itself, one per item) and
 * durably writes `BATCH.json` — all inside ONE `withPlanningLock` transaction,
 * so concurrent `createBatch` calls can never collide (#3675 design lock).
 * `BATCH.json` lives at `.planning/quick-batches/<batch-id>/BATCH.json`, a
 * SIBLING of `.planning/quick/` — never inside it (scanQuickTasks safety).
 */
function createBatch(
  ctx: ProjectContext,
  itemsInput: QuickBatchItemInput[],
  options: {
    clock?: Clock;
    batchOptions?: Record<string, unknown>;
    baseRevision?: string;
    /**
     * The id that the run of the call holds, read inside the planning lock: a batch that is there under it is never
     * replaced, and a run that wrote none yet writes it under that id (#7888).
     */
    reserved?: () => string | undefined;
    /** Called with the id before the batch is written; a failure it returns stops the write (#7888). */
    beforeWrite?: (batchId: string) => BatchFailure | null;
  } = {},
): Result<{ batchId: string; manifestPath: string; manifest: QuickBatchManifest }> {
  requireProjectContext(ctx, 'createBatch');
  if (!Array.isArray(itemsInput) || itemsInput.length === 0) {
    return { ok: false, reason: 'createBatch requires at least one item' };
  }
  const dagResult = validateDag(itemsInput);
  if (!dagResult.ok) return dagResult;
  // #7888: refused before any id is allocated.
  if (options.batchOptions !== undefined && options.batchOptions !== null && Object.hasOwn(options.batchOptions, 'modes')) {
    const modes = validateBatchModes(options.batchOptions['modes']);
    if (!modes.ok) return modes;
  }
  const refused = checkoutRefusal(ctx);
  if (refused !== null) return refused;

  const clock = options.clock ?? realClock;
  try {
    return withPlanningLock(ctx, (): Result<{ batchId: string; manifestPath: string; manifest: QuickBatchManifest }> => {
      const quickDir = quickDirFrom(planningDir(ctx));
      const used = collectExistingQuickIds(quickDir);
      collectExistingBatchQuickIds(ctx, used);

      const { dateStr, startBlock } = dateAndStartBlock(new Date(clock.now()));
      const reserved = options.reserved?.();
      if (reserved !== undefined) {
        // A run record is not trusted input, and the id names a folder.
        if (!QUICK_ID_RE.test(reserved)) {
          return { ok: false, reason: `the run holds a batch id that is not a quick id: ${shownValue(reserved)}` };
        }
        if (fs.existsSync(batchManifestPath(ctx, reserved))) {
          return { ok: false, code: 'batch_exists', batchId: reserved, reason: `batch ${reserved} is there already` } as BatchFailure;
        }
        used.add(reserved);
      }
      const allocated = allocateIdsGivenUsed(dateStr, startBlock, itemsInput.length + (reserved === undefined ? 1 : 0), used);
      const batchId = reserved ?? allocated[0];
      const quickIds = allocated.slice(reserved === undefined ? 1 : 0);

      const items: QuickBatchItem[] = itemsInput.map((input, i) => ({
        quick_id: quickIds[i],
        client_id: input.clientId ?? null,
        description: input.description,
        status: 'pending',
        depends_on: (input.dependsOn ?? []).map((ref) => {
          const idx = resolveDependencyIndex(ref, itemsInput) as number;
          return quickIds[idx];
        }),
        planned_files: (input.plannedFiles ?? []).map(posixNormalize),
        directory: input.directory ?? null,
        worktree: input.worktree ?? null,
        dispatched_worktree: input.dispatchedWorktree ?? null,
        dispatched_branch: input.dispatchedBranch ?? null,
        dispatched_base: input.dispatchedBase ?? null,
        wave: -1,
        commit: null,
        failure_reason: null,
        planned: false,
        merged: false,
        merge_in_flight: null,
        verifier_status: null,
      }));

      const wavesResult = computeWaves(toWaveInput(items));
      if (!wavesResult.ok) return wavesResult;
      const waveOf = new Map<string, number>();
      wavesResult.value.forEach((wave, idx) => {
        for (const quickId of wave) waveOf.set(quickId, idx);
      });
      for (const it of items) it.wave = waveOf.get(it.quick_id) as number;

      const manifest: QuickBatchManifest = {
        schema_version: BATCH_SCHEMA_VERSION,
        batch_id: batchId,
        created_at: clock.nowIso(),
        options: options.batchOptions ?? {},
        base_revision: options.baseRevision ?? null,
        head_revision: null,
        items,
      };

      const manifestPath = batchManifestPath(ctx, batchId);
      const linked = linkBelowPlanning(ctx, path.dirname(manifestPath));
      if (linked !== null) return { ok: false, reason: `${linked} is a link, so no batch is written through it` };
      const text = serializeManifest(manifest);
      if (!text.ok) return text;
      const stopped = options.beforeWrite?.(batchId) ?? null;
      if (stopped !== null) return stopped;
      platformWriteSync(manifestPath, text.value);

      return { ok: true, value: { batchId, manifestPath, manifest } };
    }, clock);
  } catch (err) {
    return thrownFailure(err);
  }
}

// ─── BATCH.json loading + schema validation ─────────────────────────────────────

const VALID_STATUSES: ReadonlySet<string> = new Set(['pending', 'complete', 'failed', 'blocked']);
const SAFE_BATCH_ID_RE = /^[0-9a-zA-Z-]+$/;

const isTextList = (value: unknown): boolean => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const isOptionalText = (value: unknown): boolean => value === null || value === undefined || typeof value === 'string';

/** What each item field of BATCH.json can hold. The loader and `updateBatchItems` check against this one table. */
const ITEM_FIELD_CHECKS = {
  description: [(value: unknown) => typeof value === 'string', 'is missing description'],
  status: [(value: unknown) => typeof value === 'string' && VALID_STATUSES.has(value), 'has an invalid or missing status'],
  depends_on: [isTextList, 'has a malformed depends_on'],
  planned_files: [isTextList, 'has a malformed planned_files'],
  directory: [isOptionalText, 'has an invalid directory field'],
  worktree: [isOptionalText, 'has an invalid worktree field'],
  dispatched_worktree: [isOptionalText, 'has an invalid dispatched_worktree field'],
  dispatched_branch: [isOptionalText, 'has an invalid dispatched_branch field'],
  dispatched_base: [isOptionalText, 'has an invalid dispatched_base field'],
  wave: [(value: unknown) => value === undefined || (Number.isInteger(value) && (value as number) >= 0), 'has an invalid wave field'],
  commit: [isOptionalText, 'has an invalid commit field'],
  failure_reason: [isOptionalText, 'has an invalid failure_reason field'],
} as const;

type ItemField = keyof typeof ITEM_FIELD_CHECKS;

function itemFieldFault(quickId: string, field: ItemField, value: unknown): string | null {
  const [fits, fault] = ITEM_FIELD_CHECKS[field];
  return fits(value) ? null : `item ${quickId} ${fault}`;
}

/** The fields of an update and the item fields that they write. */
const UPDATE_FIELDS = [
  ['dependsOn', 'depends_on'],
  ['plannedFiles', 'planned_files'],
  ['dispatchedWorktree', 'dispatched_worktree'],
  ['dispatchedBranch', 'dispatched_branch'],
  ['dispatchedBase', 'dispatched_base'],
] as const;

/** Every field that an update entry can hold. */
const UPDATE_KEYS: readonly string[] = ['quickId', ...UPDATE_FIELDS.map(([from]) => from)];

function validateBatchSchema(parsed: unknown, batchId: string): Result<QuickBatchManifest> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: `BATCH.json for batch ${batchId} is not a JSON object` };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 1 && obj.schema_version !== 2) {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has an unsupported or missing schema_version` };
  }
  const schemaVersion: QuickBatchSchemaVersion = obj.schema_version;
  if (typeof obj.batch_id !== 'string' || obj.batch_id !== batchId) {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has a mismatched or missing batch_id` };
  }
  if (typeof obj.created_at !== 'string') {
    return { ok: false, reason: `BATCH.json for batch ${batchId} is missing created_at` };
  }
  if (obj.options !== undefined && (typeof obj.options !== 'object' || obj.options === null || Array.isArray(obj.options))) {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has an invalid options field` };
  }
  const optionsValue = (obj.options as Record<string, unknown> | undefined) ?? {};
  if (optionsValue['modes'] !== undefined) {
    const modes = validateBatchModes(optionsValue['modes']);
    if (!modes.ok) {
      return { ...modes, code: 'batch_corrupt', reason: `BATCH.json for batch ${batchId}: ${modes.reason}` } as BatchFailure;
    }
  }
  if (obj.base_revision !== null && obj.base_revision !== undefined && typeof obj.base_revision !== 'string') {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has an invalid base_revision field` };
  }
  // #7888: an empty text is no revision. A release recorded `$(git rev-parse HEAD)`, which is empty outside a repository.
  const baseRevisionValue = typeof obj.base_revision === 'string' && obj.base_revision !== '' ? obj.base_revision : null;
  // #6203: optional; a manifest written before the field existed has none.
  if (obj.head_revision !== null && obj.head_revision !== undefined && typeof obj.head_revision !== 'string') {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has an invalid head_revision field` };
  }
  const headRevisionValue = typeof obj.head_revision === 'string' && obj.head_revision !== '' ? obj.head_revision : null;
  if (!Array.isArray(obj.items) || obj.items.length === 0) {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has no items` };
  }

  const items: QuickBatchItem[] = [];
  const seenIds = new Set<string>();
  for (const raw of obj.items) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, reason: `BATCH.json for batch ${batchId} has a malformed item` };
    }
    const it = raw as Record<string, unknown>;
    if (typeof it.quick_id !== 'string' || !QUICK_ID_RE.test(it.quick_id)) {
      return { ok: false, reason: `BATCH.json for batch ${batchId} has an item with an invalid quick_id` };
    }
    if (seenIds.has(it.quick_id)) {
      return { ok: false, reason: `BATCH.json for batch ${batchId} has a duplicate quick_id: ${it.quick_id}` };
    }
    seenIds.add(it.quick_id);
    for (const field of Object.keys(ITEM_FIELD_CHECKS) as ItemField[]) {
      const fault = itemFieldFault(it.quick_id, field, it[field]);
      if (fault !== null) return { ok: false, reason: fault };
    }
    // #3677: dispatched_worktree/branch/base deliberately carry NO
    // existence check (unlike `worktree`) — they must stay readable
    // after a legitimate post-merge worktree removal.
    if (typeof it.worktree === 'string' && it.worktree !== '' && !fs.existsSync(it.worktree)) {
      return { ok: false, reason: `item ${it.quick_id} references a worktree that does not exist on disk: ${printableArg(it.worktree)}` };
    }
    // #6531: a schema-1 item keeps today's shape (unknown fields are dropped, as
    // a v1.21.0 loader drops them); a schema-2 item carries its recovery records.
    let records: Result<SchemaTwoRecords> | null = null;
    if (schemaVersion === 2) {
      records = validateSchemaTwoRecords(it, it.quick_id);
      if (!records.ok) return records;
    }
    items.push({
      quick_id: it.quick_id,
      client_id: typeof it.client_id === 'string' ? it.client_id : null,
      description: it.description as string,
      status: it.status as QuickBatchItemStatus,
      depends_on: it.depends_on as string[],
      planned_files: it.planned_files as string[],
      directory: typeof it.directory === 'string' ? it.directory : null,
      worktree: typeof it.worktree === 'string' ? it.worktree : null,
      dispatched_worktree: typeof it.dispatched_worktree === 'string' ? it.dispatched_worktree : null,
      dispatched_branch: typeof it.dispatched_branch === 'string' ? it.dispatched_branch : null,
      dispatched_base: typeof it.dispatched_base === 'string' ? it.dispatched_base : null,
      wave: typeof it.wave === 'number' ? it.wave : -1,
      commit: typeof it.commit === 'string' ? it.commit : null,
      failure_reason: typeof it.failure_reason === 'string' ? it.failure_reason : null,
      ...(records ? records.value : {}),
    });
  }

  for (const it of items) {
    for (const dep of it.depends_on) {
      if (!seenIds.has(dep)) {
        return { ok: false, reason: `item ${it.quick_id} depends on ${shownValue(String(dep))}, which is not present in this batch` };
      }
    }
  }

  const cycleCheck = computeWaves(toWaveInput(items));
  if (!cycleCheck.ok) return cycleCheck;

  return {
    ok: true,
    value: {
      schema_version: schemaVersion,
      batch_id: batchId,
      created_at: obj.created_at,
      options: optionsValue,
      base_revision: baseRevisionValue,
      head_revision: headRevisionValue,
      items,
    },
  };
}

/** #6531: one schema-2 item's recovery records, in the key order they are written. */
interface SchemaTwoRecords {
  planned: boolean;
  merged: boolean;
  merge_in_flight: QuickBatchMergeInFlight | null;
  verifier_status: VerifierStatus | null;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * #6531: validate one schema-2 item's recovery records. An absent field is its
 * empty value (`false` or `null`). A merged record holds the item's `commit`
 * and no merge-in-flight record, since the one write that records an item as
 * merged sets the first and clears the second; anything else fails closed.
 */
function validateSchemaTwoRecords(it: Record<string, unknown>, quickId: string): Result<SchemaTwoRecords> {
  if (it.planned !== undefined && typeof it.planned !== 'boolean') {
    return { ok: false, reason: `item ${quickId} has an invalid planned field` };
  }
  if (it.merged !== undefined && typeof it.merged !== 'boolean') {
    return { ok: false, reason: `item ${quickId} has an invalid merged field` };
  }
  let mergeInFlight: QuickBatchMergeInFlight | null = null;
  if (it.merge_in_flight !== undefined && it.merge_in_flight !== null) {
    const rec = it.merge_in_flight;
    if (typeof rec !== 'object' || Array.isArray(rec)
      || !isNonEmptyString((rec as Record<string, unknown>).tip)
      || !isNonEmptyString((rec as Record<string, unknown>).head)) {
      return { ok: false, reason: `item ${quickId} has an invalid merge_in_flight field` };
    }
    const { tip, head } = rec as { tip: string; head: string };
    mergeInFlight = { tip, head };
  }
  if (it.verifier_status !== undefined && it.verifier_status !== null
    && (typeof it.verifier_status !== 'string' || !(VERIFIER_STATUSES as ReadonlySet<string>).has(it.verifier_status))) {
    return { ok: false, reason: `item ${quickId} has an invalid verifier_status field` };
  }
  const merged = it.merged === true;
  if (merged && typeof it.commit !== 'string') {
    return { ok: false, reason: `item ${quickId} is recorded as merged without a commit` };
  }
  if (merged && mergeInFlight !== null) {
    return { ok: false, reason: `item ${quickId} is recorded as merged with a merge still in flight` };
  }
  return {
    ok: true,
    value: {
      planned: it.planned === true,
      merged,
      merge_in_flight: mergeInFlight,
      verifier_status: (it.verifier_status as VerifierStatus | null | undefined) ?? null,
    },
  };
}

/**
 * #6531: the items a schema-1 manifest counts as planned when it is upgraded:
 * every item that is not `pending`, or that has a `commit` or any
 * `dispatched_*` field. Judged on the manifest as loaded, before the write
 * that upgrades it changes anything; a writer that completes an item in the
 * upgrading write adds that item itself, since a complete item is past `pending`.
 */
function plannedAtUpgrade(manifest: QuickBatchManifest): Set<string> {
  return new Set(manifest.items
    .filter((it) => it.status !== 'pending' || it.commit !== null
      || it.dispatched_worktree !== null || it.dispatched_branch !== null || it.dispatched_base !== null)
    .map((it) => it.quick_id));
}

/**
 * #6531: upgrade a schema-1 manifest to schema 2 in place, ahead of its first
 * write. Each item gains its recovery records at their empty values, except
 * `planned`, which follows the upgrade rule (`plannedAtUpgrade`, computed by
 * default on the manifest as it stands). A schema-2 manifest is left as it is.
 */
function upgradeToSchemaTwo(manifest: QuickBatchManifest, planned: Set<string> = plannedAtUpgrade(manifest)): void {
  if (manifest.schema_version === BATCH_SCHEMA_VERSION) return;
  manifest.schema_version = BATCH_SCHEMA_VERSION;
  for (const it of manifest.items) {
    it.planned = planned.has(it.quick_id);
    it.merged = false;
    it.merge_in_flight = null;
    it.verifier_status = null;
  }
}

/**
 * #6531: the write guard. Serializes `manifest` exactly as every writer writes
 * it and refuses a text the loader could not read back (over
 * `BATCH_JSON_MAX_LENGTH` code units), so the caller writes nothing and the
 * previous `BATCH.json` stays intact.
 */
function serializeManifest(manifest: QuickBatchManifest): Result<string> {
  const text = JSON.stringify(manifest, null, 2) + '\n';
  if (text.length > BATCH_JSON_MAX_LENGTH) {
    return {
      ok: false,
      reason: `BATCH.json for batch ${manifest.batch_id} would be ${text.length} characters, over the ${BATCH_JSON_MAX_LENGTH} the loader reads; nothing was written`,
    };
  }
  return { ok: true, value: text };
}

/**
 * Load and schema-validate `BATCH.json` for `batchId`. Fails closed —
 * never guesses partial state — on: missing file, corrupt/truncated JSON,
 * a schema violation, an out-of-batch dependency reference, a dependency
 * cycle, or an item referencing a worktree path absent from disk.
 */
/** `loadBatch` in the run's own scope. */
function loadBatchHere(ctx: ProjectContext, batchId: string): { ok: true; value: QuickBatchManifest } | BatchFailure {
  requireProjectContext(ctx, 'loadBatch');
  if (typeof batchId !== 'string' || batchId === '' || !SAFE_BATCH_ID_RE.test(batchId)) {
    return { ok: false, reason: `invalid batch id: ${shownValue(String(batchId))}` };
  }
  const manifestPath = batchManifestPath(ctx, batchId);
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf-8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return {
      ok: false,
      ...(e.code === 'ENOENT' ? { code: 'batch_not_found' as const } : {}),
      reason: e.code === 'ENOENT'
        ? `no BATCH.json found for batch ${batchId}`
        : `unable to read BATCH.json for batch ${batchId}: ${thrownText(e)}`,
    };
  }
  const parsed = safeJsonParse(raw, { maxLength: BATCH_JSON_MAX_LENGTH });
  if (!parsed.ok) {
    return { ok: false, reason: `BATCH.json for batch ${batchId} is not valid JSON: ${printableArg(parsed.error ?? 'unknown parse error')}` };
  }
  return validateBatchSchema(parsed.value, batchId);
}

// ─── Exactly-once STATE.md completion ───────────────────────────────────────────

/**
 * Idempotency check backing exactly-once STATE completion: does a "Quick
 * Tasks Completed" table row already carry this `quickId` in its `#` column?
 * It reads the sections that the writers of the rows take.
 */
function hasQuickTaskRow(stateContent: string, quickId: string): boolean {
  if (!stateContent) return false;
  for (const section of shownQuickTasksSections(stateContent)) {
    const parsed = parseMarkdownTable(section.shown);
    if (!parsed.ok) continue;
    const match = matchTableSchema(parsed.value.columns);
    if (!match || match.id !== 'QuickTasks') continue;
    for (const row of parsed.value.rows) {
      if (row['#'] === quickId) return true;
    }
  }
  return false;
}

interface CompleteQuickItemFields {
  description: string;
  date: string;
  commit: string;
  directory?: string;
}

/**
 * Mark one batch item complete: appends exactly one STATE.md "Quick Tasks
 * Completed" row (idempotency key = `quickId`, checked via `hasQuickTaskRow`
 * BEFORE calling `appendQuickTaskRow` — that function itself has no
 * idempotency of its own), then marks the item `complete` in `BATCH.json`.
 * Both steps run inside ONE `withPlanningLock` transaction; the row is read, checked and appended
 * in `readModifyWriteStateMd` under the STATE.md lock inside it (#5120; `quick-tasks-append`'s
 * route). A repeat call for an already-complete item is a no-op (no re-append, no re-write).
 *
 * `warnings` passes through `appendQuickTaskRow`'s advisory warnings (#5830:
 * a description over `QUICK_TASK_DESCRIPTION_MAX_CHARS` is written in full
 * but reported), so the `quick-batch complete` JSON carries them the same way
 * `quick-tasks-append`'s does. Empty when no row was appended.
 */
function completeQuickItem(
  ctx: ProjectContext,
  batchId: string,
  quickId: string,
  fields: CompleteQuickItemFields,
  options: { clock?: Clock } = {},
): Result<{ appended: boolean; manifest: QuickBatchManifest; warnings: string[] }> {
  requireProjectContext(ctx, 'completeQuickItem');
  // #7888: refused before the first write, as `update` refuses it.
  const unreadable = subReposRefusal(ctx);
  if (unreadable !== null) return unreadable;
  const clock = options.clock ?? realClock;
  try {
    return withPlanningLock(ctx, (): Result<{ appended: boolean; manifest: QuickBatchManifest; warnings: string[] }> => {
      const loaded = loadBatchHere(ctx, batchId);
      if (!loaded.ok) return loaded;
      const manifest = loaded.value;
      const item = manifest.items.find((it) => it.quick_id === quickId);
      if (!item) return { ok: false, reason: `batch ${batchId} has no item ${shownValue(String(quickId))}` };

      // #6531: the manifest write is prepared (upgraded and size-checked) before
      // the STATE row is appended, so a refused write leaves both files as they were.
      let manifestText: string | null = null;
      if (item.status !== 'complete') {
        // The item this write completes counts as planned if the write upgrades.
        if (manifest.schema_version === 1) upgradeToSchemaTwo(manifest, plannedAtUpgrade(manifest).add(quickId));
        item.status = 'complete';
        item.commit = fields.commit;
        const text = serializeManifest(manifest);
        if (!text.ok) return text;
        manifestText = text.value;
      }

      const statePath = planningPaths(ctx).state;
      let appended = false;
      let warnings: string[] = [];
      let refused: { ok: false; reason: string } | null = null;
      let keepCrlf = false;
      readModifyWriteStateMd(statePath, (stateContent: string): string => {
        if (hasQuickTaskRow(stateContent, quickId)) return stateContent;
        // #7888: a STATE.md without the section gets it here; an absent STATE.md is refused as before.
        const withSection = fs.existsSync(statePath) ? ensureQuickTasksSection(stateContent) : stateContent;
        // The state writer ends Markdown lines with LF; a file that gets the section keeps its own line ends.
        keepCrlf = withSection !== stateContent && stateContent.includes('\r\n');
        const appendResult = appendQuickTaskRow(withSection, {
          description: fields.description,
          date: fields.date,
          commit: fields.commit,
          directory: fields.directory,
          quickId,
        });
        if (!appendResult.ok) {
          refused = appendResult;
          return stateContent;
        }
        appended = true;
        warnings = appendResult.value.warnings;
        return appendResult.value.content;
      }, ctx, {
        resync: false,
        // Still under the STATE.md lock.
        onWritten: (written: Buffer | null): void => {
          if (keepCrlf && written !== null) {
            platformWriteSync(statePath, written.toString('utf-8').replace(/\r?\n/g, '\r\n'), { verbatim: true });
          }
        },
      });
      // Assigned inside the transform, which TypeScript's narrowing does not follow.
      const refusal = refused as { ok: false; reason: string } | null;
      // The reason of the table writer quotes the column names of STATE.md.
      if (refusal) return { ok: false, reason: printableArg(refusal.reason) };

      if (manifestText !== null) {
        platformWriteSync(batchManifestPath(ctx, batchId), manifestText);
      }

      return { ok: true, value: { appended, manifest, warnings } };
    }, clock);
  } catch (err) {
    return thrownFailure(err);
  }
}

// ─── Post-planning update (Phase 4, #3676) ──────────────────────────────────────

/**
 * One item's post-planning/post-dispatch update: `dependsOn` (already-
 * canonical `quick_id` strings — planning happens after allocation, so
 * these are never indices or `clientId`s), `plannedFiles` (normalized here,
 * same as `createBatch`), and/or the #3677 durable worktree-recovery triple
 * `dispatchedWorktree`/`dispatchedBranch`/`dispatchedBase` (persisted once
 * `worktree.create` succeeds in Step 6, and explicitly cleared back to
 * `null` once Step 7 removes the worktree on a successful merge — the
 * crash-window duplicate-dispatch guard's fallback for a coordinator
 * process that resumes without the prior process's ephemeral
 * `$QUICK_BATCH_WORKTREE_MANIFEST`). Any field may be omitted to leave that
 * item's existing value untouched; pass `null` explicitly to clear one.
 */
interface QuickBatchItemUpdate {
  quickId: string;
  dependsOn?: string[];
  plannedFiles?: string[];
  dispatchedWorktree?: string | null;
  dispatchedBranch?: string | null;
  dispatchedBase?: string | null;
}

/**
 * Persist post-planning `depends_on`/`planned_files` updates and recompute
 * `wave` for every item (Phase 4 / #3676, resolving design doc Open
 * Question 1's "no mutator exists" gap as ONE additive export on this
 * module — never a second, independent writer against the same
 * `BATCH.json`). Runs inside ONE `withPlanningLock` transaction, reusing
 * the exact `loadBatch` -> mutate -> `computeWaves` -> `platformWriteSync`
 * shape `resumeBatch`/`completeQuickItem` already use.
 *
 * Fails closed WITHOUT persisting anything when an update references an
 * unknown `quickId`, an unknown/self dependency, or the resulting graph has
 * a cycle — `computeWaves` (reused, not duplicated) is the single source of
 * truth for that validation, exactly as it is at `createBatch` time.
 */
function updateBatchItems(
  ctx: ProjectContext,
  batchId: string,
  updates: QuickBatchItemUpdate[],
  options: { clock?: Clock; headRevision?: string } = {},
): Result<{ manifest: QuickBatchManifest }> {
  requireProjectContext(ctx, 'updateBatchItems');
  const refused = checkoutRefusal(ctx);
  if (refused !== null) return refused;
  const clock = options.clock ?? realClock;
  try {
    return withPlanningLock(ctx, (): Result<{ manifest: QuickBatchManifest }> => {
      const loaded = loadBatchHere(ctx, batchId);
      if (!loaded.ok) return loaded;
      const manifest = loaded.value;
      upgradeToSchemaTwo(manifest);
      const byId = new Map(manifest.items.map((it) => [it.quick_id, it]));
      // #6203: the batch records the HEAD it left behind after each of its own
      // HEAD-moving steps; `resumeBatch` asks that the live HEAD is it or descends from it. An opaque
      // identifier this module never interprets (same as `commit`); `undefined`
      // leaves the recorded value untouched.
      if (options.headRevision !== undefined) {
        manifest.head_revision = options.headRevision;
      }

      // #7888: the list and its entries come from a flag or a file.
      if (!Array.isArray(updates)) return { ok: false, reason: 'the updates must be a list of entries' };
      for (const update of updates) {
        if (update === null || typeof update !== 'object' || Array.isArray(update)) {
          return { ok: false, reason: 'each entry of the updates must be an object with a quickId' };
        }
        const item = byId.get(update.quickId);
        if (!item) {
          return { ok: false, reason: `batch ${batchId} has no item ${shownValue(String(update.quickId))}` };
        }
        // #7888: a field that the verb does not know is refused, never dropped.
        const unknown = Object.keys(update).find((key) => !UPDATE_KEYS.includes(key));
        if (unknown !== undefined) {
          return {
            ok: false,
            reason: `update of item ${update.quickId} has an unknown field "${shownValue(unknown)}". Known fields: ${UPDATE_KEYS.join(', ')}.`,
          };
        }
        // A value that the loader refuses is not written: the batch could not be loaded again.
        for (const [from, field] of UPDATE_FIELDS) {
          const fault = update[from] === undefined ? null : itemFieldFault(update.quickId, field, update[from]);
          if (fault !== null) return { ok: false, reason: fault };
        }
        if (update.dependsOn !== undefined) {
          for (const dep of update.dependsOn) {
            if (dep === update.quickId) {
              return { ok: false, reason: `item ${update.quickId} declares a dependency on itself` };
            }
            if (!byId.has(dep)) {
              return { ok: false, reason: `item ${update.quickId} declares an unknown dependency reference: "${shownValue(String(dep))}"` };
            }
          }
          item.depends_on = [...update.dependsOn];
        }
        if (update.plannedFiles !== undefined) {
          item.planned_files = update.plannedFiles.map(posixNormalize);
        }
        // #6531: the update that persists an item's plan (its `depends_on` and
        // `planned_files` together, planner-wave.md step 8) is the only write that
        // marks it planned outside the schema-1 upgrade; nothing clears the mark.
        if (update.dependsOn !== undefined && update.plannedFiles !== undefined) {
          item.planned = true;
        }
        // #3677: durable worktree-recovery fields — persisted verbatim, no
        // existence check (opaque identifiers this module never
        // interprets, same as `commit`). Explicit `null` clears a field
        // (post-merge); `undefined` leaves it untouched, same convention
        // `dependsOn`/`plannedFiles` above already use.
        if (update.dispatchedWorktree !== undefined) {
          item.dispatched_worktree = update.dispatchedWorktree;
        }
        if (update.dispatchedBranch !== undefined) {
          item.dispatched_branch = update.dispatchedBranch;
        }
        if (update.dispatchedBase !== undefined) {
          item.dispatched_base = update.dispatchedBase;
        }
      }

      const wavesResult = computeWaves(toWaveInput(manifest.items));
      if (!wavesResult.ok) return wavesResult;
      const waveOf = new Map<string, number>();
      wavesResult.value.forEach((wave, idx) => {
        for (const quickId of wave) waveOf.set(quickId, idx);
      });
      for (const it of manifest.items) it.wave = waveOf.get(it.quick_id) as number;

      const text = serializeManifest(manifest);
      if (!text.ok) return text;
      platformWriteSync(batchManifestPath(ctx, batchId), text.value);

      return { ok: true, value: { manifest } };
    }, clock);
  } catch (err) {
    return thrownFailure(err);
  }
}

// ─── Resume ──────────────────────────────────────────────────────────────────────

interface QuickBatchTransition {
  quickId: string;
  from: QuickBatchItemStatus;
  to: QuickBatchItemStatus;
}

/** A full commit id: the only recorded value that the base check compares. A name such as `HEAD` moves. */
const COMMIT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SHOWN_LIMIT = 80;

/** A value from BATCH.json, an updates file or a flag, as a message shows it. */
function shownValue(value: string): string {
  return printableArg(value.length > SHOWN_LIMIT ? `${value.slice(0, SHOWN_LIMIT)}...` : value);
}

/** The text of a thrown error, which can quote a path or the content of a file. A path is not cut. */
function thrownText(err: unknown): string {
  return printableArg(err instanceof Error ? err.message : String(err));
}

/** A thrown error as a failure. A lock that could not be taken keeps its typed reason (#7888). */
function thrownFailure(err: unknown): BatchFailure {
  const failure: BatchFailure = { ok: false, reason: thrownText(err) };
  return err instanceof planningWorkspace.LockUnavailableError ? { ...failure, code: 'lock_unavailable' } : failure;
}

/**
 * The refusal of a `planning.sub_repos` list that cannot be read, or null. The checkout of a batch depends on the whole
 * list, so each write of a batch asks here before it touches the store.
 */
function subReposRefusal(ctx: ProjectContext): { ok: false; reason: string } | null {
  const problem = subReposProblem(ctx);
  return problem === null ? null : { ok: false, reason: `planning.sub_repos cannot be read: ${printableArg(problem)}` };
}

/**
 * The commit id that `revision` names in the project, or null when git gives none. A name is read in the project folder;
 * a full commit id can also be a commit of a `planning.sub_repos` folder, as resume reads it (`commitIsAncestor`).
 * With a list that cannot be read the name comes back as it is: the write that takes it is refused for the list.
 */
function commitId(ctx: ProjectContext, revision: string): string | null {
  requireProjectContext(ctx, 'commitId');
  if (!isSafeRefArgument(revision)) return null;
  if (subReposProblem(ctx) !== null) return revision;
  const checkout = checkoutRepository(ctx);
  if (checkout === null) return null;
  for (const repo of COMMIT_ID_RE.test(revision) ? [checkout, ...commitRepositories(ctx).repositories] : [checkout]) {
    const found = repo.git(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);
    // `rev-parse --verify` also answers `^<id>` for `^<name>`, which is no commit id.
    if (found.exitCode === 0 && COMMIT_ID_RE.test(found.stdout.trim())) return found.stdout.trim();
  }
  return null;
}

/**
 * Why `commitId` cannot tell that no commit `revision` exists: the repositories that did not answer. The one in which
 * the user works counts for a name and for an id, the others for an id only. Null when each one answered.
 */
function noAnswerCause(ctx: ProjectContext, revision: string): string | null {
  requireProjectContext(ctx, 'noAnswerCause');
  if (subReposProblem(ctx) !== null) return null;
  const cause = shellCause(ctx);
  if (cause !== null) return cause;
  return COMMIT_ID_RE.test(revision) ? unansweredText(commitRepositories(ctx).unanswered) : null;
}

/** `git did not answer in "a" and "b"`, or null for none. */
const unansweredText = (silent: readonly SilentRepository[]): string | null => silentText(silent, shownFolder);

/**
 * Why a batch command cannot read or record a commit in the checkout of the shell: its repository does not answer, or
 * it is not one of the project (`otherCheckout`). Null when it can.
 */
function shellCause(ctx: ProjectContext): string | null {
  const silent = silentCheckout(ctx);
  if (silent !== null) return unansweredText([silent]);
  const other = otherCheckout(ctx);
  return other === null ? null : otherText(other, shownFolder);
}

/**
 * The refusal of `create`, `update` and `resume` before they touch the store: a `planning.sub_repos` list that cannot
 * be read, or a checkout of the shell that gives no commit of the batch (`shellCause`). Null when neither.
 */
function checkoutRefusal(ctx: ProjectContext): { ok: false; reason: string } | null {
  const unreadable = subReposRefusal(ctx);
  if (unreadable !== null) return unreadable;
  const cause = shellCause(ctx);
  return cause === null
    ? null
    : { ok: false, reason: `${cause}, so the checkout of the batch cannot be read; nothing was written` };
}

/**
 * The checkouts of the repository that have `commit` as their HEAD. One whose folder is gone is left out; git calls it
 * `prunable`, but not when it is locked.
 */
function checkoutsAt(repo: ReturnType<typeof commitRepositories>['repositories'][number], commit: string): string[] {
  const listed = repo.git(['worktree', 'list', '--porcelain']);
  if (listed.exitCode !== 0) return [];
  return listed.stdout.split(/\r?\n\r?\n/).flatMap((entry) => {
    const lines = entry.split(/\r?\n/);
    const folder = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const gone = lines.some((line) => line === 'prunable' || line.startsWith('prunable '));
    return folder !== undefined && !gone && fs.existsSync(folder) && lines.includes(`HEAD ${commit}`) ? [path.resolve(folder)] : [];
  });
}

/** A folder name in a message: in quotes, so that it reads as one name, and escaped, a quote in the name too. */
const shownFolder = (dir: string): string => formatDiagnosticToken(dir);

/**
 * Why git cannot say whether `current` descends from `expected`; `lost` when a record of the present HEAD helps.
 * `folders` when the two commits are in two repositories: where the recorded one is (each checkout at it, else each
 * repository that holds it), then where the present one is.
 */
function ancestryCause(ctx: ProjectContext, expected: string, current: string): { text: string; lost: boolean; folders?: [string, string]; silent?: boolean } {
  const { repositories: repos, unanswered } = commitRepositories(ctx);
  const holders: Array<typeof repos> = [];
  for (const revision of [expected, current]) {
    if (!isSafeRefArgument(revision)) return { text: `"${shownValue(revision)}" is not a revision`, lost: false };
    const holding: typeof repos = [];
    for (const repo of repos) {
      const found = repo.git(['cat-file', '-e', `${revision}^{commit}`]);
      if (found.exitCode === 127) return { text: 'git is not available', lost: false };
      if (found.error || found.signal) return { text: 'git did not answer', lost: false };
      if (found.exitCode === 0) holding.push(repo);
    }
    if (holding.length === 0) {
      // A folder that did not answer may hold it, so the commit is not reported as absent (#8113).
      const silent = unansweredText(unanswered);
      if (silent !== null) return { text: silent, lost: false };
      return { text: `git has no commit ${shownValue(revision)} in this repository`, lost: revision === expected };
    }
    holders.push(holding);
  }
  if (holders[0].some((repo) => holders[1].includes(repo))) return { text: 'git did not answer', lost: false };
  const at = holders[0].flatMap((repo) => checkoutsAt(repo, expected));
  const recordedIn = at.length > 0 ? at : holders[0].map((repo) => repo.dir);
  const shell = checkoutRepository(ctx);
  const presentIn = shell?.git(['cat-file', '-e', `${current}^{commit}`]).exitCode === 0 ? shell.dir : holders[1][0].dir;
  const folders: [string, string] = [recordedIn.map(shownFolder).join(' or '), shownFolder(presentIn)];
  const text = `the recorded commit is in ${folders[0]} and the present commit is in ${folders[1]}`;
  return { text, lost: false, folders, silent: unanswered.length > 0 };
}

/**
 * Whether `present` descends from `expected`, asked of the repository that `headCommit` reads, which gave the recorded
 * commit. Null when git gives neither yes nor no.
 */
function descends(ctx: ProjectContext, expected: string, present: string): boolean | null {
  if (!isSafeRefArgument(present)) return null;
  const answer = checkoutRepository(ctx)?.git(['merge-base', '--is-ancestor', expected, present]);
  if (!answer || answer.error || answer.signal) return null;
  return answer.exitCode === 0 ? true : answer.exitCode === 1 ? false : null;
}

/**
 * Why resume refuses the present HEAD, or null when it accepts it: HEAD is `head_revision ?? base_revision` or
 * descends from it (ADR-1239, amendment of 2026-11-24). An answer of git that is neither yes nor no refuses.
 */
function headRefusal(
  ctx: ProjectContext,
  batchId: string,
  manifest: QuickBatchManifest,
  current: string | undefined,
): string | null {
  const { base_revision: base, head_revision: recordedHead } = manifest;
  const expected = recordedHead ?? base;
  if (current === undefined || expected === null) return null;
  // A name is read in the checkout of the batch, as create reads it.
  const present = current === '' || COMMIT_ID_RE.test(current) ? current : commitId(ctx, current) ?? current;
  const full = COMMIT_ID_RE.test(expected);
  if (full && present === expected) return null;
  const state = present === '' || present === 'HEAD' ? headCommit(ctx) : null;
  // The release recorded the text `HEAD` in a repository without a commit; while there is none, nothing has changed.
  if (expected === 'HEAD' && !(base !== null && COMMIT_ID_RE.test(base)) && state === 'no-commit') return null;
  const ancestor = full && present !== '' ? descends(ctx, expected, present) : null;
  if (ancestor === true) return null;
  const workstream = process.env.GSD_WORKSTREAM?.trim();
  const scope = workstream ? ` --ws ${printableArg(workstream)}` : '';
  const recorded = base === null
    ? `recorded with the head ${shownValue(expected)} and no base revision, `
    : `created against ${shownValue(base)}, ${recordedHead === null ? '' : `last recorded batch head is ${shownValue(recordedHead)}, `}`;
  const head = present === '' ? null : commitId(ctx, present);
  // The command takes the commit id of the present HEAD, so it is printed only when git gives one.
  const command = head === null ? null : `\`quick-batch update --batch ${batchId} --head-revision ${head}${scope}\``;
  const wayOut = command === null ? null
    : `If the present history holds the work of this batch (after a rebase), record the current head with ${command} `
      + 'and resume again; otherwise start a fresh batch.';
  if (ancestor === null) {
    const cause = state === 'no-answer'
      ? { text: 'git did not answer', lost: false }
      : !full
        ? { text: `the recorded value "${shownValue(expected)}" is not a full commit id`, lost: true }
        : present === '' ? { text: 'git cannot report the present HEAD', lost: false } : ancestryCause(ctx, expected, present);
    // A recorded name is no revision that HEAD can descend from, so it is not asked for.
    const needed = full ? `HEAD must be ${shownValue(expected)} or a descendant of it. ` : '';
    let next = cause.lost && wayOut !== null ? wayOut : `${needed}Correct the cause and resume again.`;
    // A record of another repository's HEAD moves the batch there, so the message says that it does.
    if ('folders' in cause && cause.folders !== undefined) {
      const [recordedIn, presentIn] = cause.folders;
      next = `Resume from ${recordedIn}.`
        // A repository that does not answer can be the one of the batch, so no command moves the batch then.
        + (command === null || ('silent' in cause && cause.silent) ? '' : ` To move the batch to the repository in ${presentIn} instead, record its commit with ${command} and resume again.`);
    }
    return `batch ${batchId} base revision cannot be checked: ${cause.text}. The batch was ${recorded}`
      + `current is ${present === '' ? 'unknown' : shownValue(present)}. ${next}`;
  }
  const shallow = isShallowCheckout(ctx);
  return `batch ${batchId} base revision diverged: ${recorded}current is ${shownValue(present)}, which does not descend from ${expected}`
    + `${shallow ? ' in the history that this shallow clone holds (fetch the full history and resume again)' : ''}. `
    + `Check out a commit that descends from ${expected}. ${wayOut ?? 'Otherwise start a fresh batch.'}`;
}

/**
 * Resume a batch: skips `complete` items, leaves `failed` items failed (no
 * auto-retry), leaves `blocked` items blocked unless their dependency's
 * outcome changed, and — crash-window safety — detects a STATE.md row that
 * already exists (by `quickId`, via `hasQuickTaskRow`) for a non-complete
 * item and marks it complete WITHOUT re-appending (the "STATE row written,
 * BATCH.json not yet updated" crash window). Idempotent: two calls in a row
 * on an unchanged manifest produce zero transitions the second time.
 *
 * Runs inside `withPlanningLock` — the same durable read-modify-write
 * `BATCH.json` uses — so a resume racing a concurrent `completeQuickItem` (or
 * another resume) can never lose an update.
 *
 * When `options.currentBaseRevision` is supplied and the manifest records a
 * head or a base revision, resume accepts a HEAD that is the revision the
 * batch expects or descends from it, and refuses every other HEAD with a
 * recoverable diagnostic (ADR-1239, amendment of 2026-11-24). The expected
 * revision is the last one the batch recorded for itself (`head_revision`,
 * #6203) or, when it recorded none, the one it was created against. An empty
 * value means that git reported no HEAD, which is refused. Reconciling a
 * divergence — a rebase, a fresh batch — is a caller decision; this primitive
 * only detects and reports it. Omit the option to skip the check entirely.
 */
function resumeBatch(
  ctx: ProjectContext,
  batchId: string,
  options: { clock?: Clock; currentBaseRevision?: string } = {},
): Result<{ eligible: string[]; transitions: QuickBatchTransition[]; manifest: QuickBatchManifest }> {
  requireProjectContext(ctx, 'resumeBatch');
  const refused = checkoutRefusal(ctx);
  if (refused !== null) return refused;
  const clock = options.clock ?? realClock;
  try {
    return withPlanningLock(ctx, (): Result<{ eligible: string[]; transitions: QuickBatchTransition[]; manifest: QuickBatchManifest }> => {
    const loaded = loadBatchHere(ctx, batchId);
    if (!loaded.ok) return loaded;
    const manifest = loaded.value;

    const refusal = headRefusal(ctx, batchId, manifest, options.currentBaseRevision);
    if (refusal !== null) return { ok: false, reason: refusal };

    // #6531: a schema-1 batch is upgraded only by a resume that writes; its
    // planned marks are judged on the batch as loaded, before any transition,
    // plus every item this resume completes (added below).
    const plannedIfUpgraded = manifest.schema_version === 1 ? plannedAtUpgrade(manifest) : null;

    const statePath = planningPaths(ctx).state;
    const stateContent = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf-8') : '';

    const transitions: QuickBatchTransition[] = [];
    const byId = new Map(manifest.items.map((it) => [it.quick_id, it]));

    // Crash-window detection: a non-complete item whose STATE row already
    // exists is completed without re-appending.
    for (const it of manifest.items) {
      if (it.status !== 'complete' && hasQuickTaskRow(stateContent, it.quick_id)) {
        transitions.push({ quickId: it.quick_id, from: it.status, to: 'complete' });
        it.status = 'complete';
        plannedIfUpgraded?.add(it.quick_id);
      }
    }

    // Propagate blocked/failed along the DAG to a fixed point (bounded by
    // item count) so transitive blocking resolves in one resume call. A
    // `blocked` item whose dependency outcome improved reverts to `pending`
    // (eligible for re-evaluation); a `failed` item is never touched (no
    // auto-retry).
    let changed = true;
    let iterations = 0;
    while (changed && iterations <= manifest.items.length) {
      changed = false;
      iterations++;
      for (const it of manifest.items) {
        if (it.status === 'complete' || it.status === 'failed') continue;
        const anyDepBad = it.depends_on.some((d) => {
          const dep = byId.get(d);
          return dep !== undefined && (dep.status === 'failed' || dep.status === 'blocked');
        });
        const nextStatus: QuickBatchItemStatus = anyDepBad ? 'blocked' : (it.status === 'blocked' ? 'pending' : it.status);
        if (nextStatus !== it.status) {
          transitions.push({ quickId: it.quick_id, from: it.status, to: nextStatus });
          it.status = nextStatus;
          changed = true;
        }
      }
    }

    const eligible = manifest.items
      .filter((it) => it.status === 'pending' && it.depends_on.every((d) => byId.get(d)?.status === 'complete'))
      .map((it) => it.quick_id);

    if (transitions.length > 0) {
      if (plannedIfUpgraded !== null) upgradeToSchemaTwo(manifest, plannedIfUpgraded);
      const text = serializeManifest(manifest);
      if (!text.ok) return text;
      platformWriteSync(batchManifestPath(ctx, batchId), text.value);
    }

    return { ok: true, value: { eligible, transitions, manifest } };
    }, clock);
  } catch (err) {
    return thrownFailure(err);
  }
}

// ─── The scope a batch lives in (#7888) ─────────────────────────────────────────

const toPosix = (p: string): string => p.split(path.sep).join('/');

/** The workstream names of the planning folder in which a batch of this run is looked for (`GSD_PROJECT`). */
function projectWorkstreams(ctx: ProjectContext): string[] {
  try {
    return fs.readdirSync(path.join(planningDir(ctx, null), 'workstreams'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && WORKSTREAM_NAME_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Where an existing batch is: the workstream of the run's own scope, or null for the planning root of the project. A
 * batch that is not in its own scope is looked for in the other scopes of the same project (never outside
 * `GSD_PROJECT`). A run of a workstream uses a batch without stored modes that is in exactly one other scope where it
 * is, which is where an older version put it. Any other find is refused with the places, never guessed between.
 */
function findBatchScope(ctx: ProjectContext, batchId: string): { ok: true; value: string | null } | BatchFailure {
  requireProjectContext(ctx, 'findBatchScope');
  if (typeof batchId !== 'string' || batchId === '' || !SAFE_BATCH_ID_RE.test(batchId)) {
    return { ok: false, reason: `invalid batch id: ${shownValue(String(batchId))}` };
  }
  const folderIn = (ws: string | null): string => path.join(planningDir(ctx, ws), 'quick-batches', batchId);
  const holds = (ws: string | null): boolean => fs.existsSync(path.join(folderIn(ws), 'BATCH.json'));
  const own = process.env.GSD_WORKSTREAM?.trim() || null;
  if (holds(own)) return { ok: true, value: own };

  const others = [null, ...projectWorkstreams(ctx)].filter((ws) => ws !== own && holds(ws));
  if (others.length === 0) return { ok: true, value: own }; // the load reports it as missing
  if (own !== null && others.length === 1) {
    const there = inWorkstream(others[0], () => loadBatchHere(ctx, batchId));
    if (!there.ok) return there;
    if (there.value.options['modes'] === undefined) return { ok: true, value: others[0] };
  }
  const places = others.map((ws) => toPosix(folderIn(ws)));
  return {
    ok: false,
    code: 'batch_scope_conflict',
    places,
    reason: `batch ${batchId} is not in ${own === null ? 'the planning root' : `workstream ${shownValue(own)}`}; it is in ${places.map((place) => printableArg(place)).join(' and ')}. Run it in the scope that holds it.`,
  };
}

/** Run `fn` with the planning paths of one workstream (null: the planning root). */
function inWorkstream<T>(ws: string | null, fn: () => T): T {
  const before = process.env.GSD_WORKSTREAM;
  if (ws === null) delete process.env.GSD_WORKSTREAM;
  else process.env.GSD_WORKSTREAM = ws;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.GSD_WORKSTREAM;
    else process.env.GSD_WORKSTREAM = before;
  }
}

/** Run one operation on an existing batch where the batch is: its manifest, lock and STATE.md. */
function inBatchScope<T>(ctx: ProjectContext, batchId: string, fn: () => T): T | BatchFailure {
  const scope = findBatchScope(ctx, batchId);
  return scope.ok ? inWorkstream(scope.value, fn) : scope;
}

/** The folder and fields of one item: the one place that derives an item's folder from its manifest entry. */
function describeItem(
  ctx: ProjectContext,
  manifest: QuickBatchManifest,
  quickId: string,
): Result<{ quick_id: string; description: string; slug: string; item_dir: string }> {
  requireProjectContext(ctx, 'describeItem');
  const item = manifest.items.find((it) => it.quick_id === quickId);
  if (!item) return { ok: false, reason: `batch ${manifest.batch_id} has no item ${shownValue(quickId)}` };
  // The blank counts towards the length limit, as in the folder names that batches on disk already have (they were
  // made with `generate-slug " <description>"`, so that a description starting with `-` was not read as a flag).
  const slug = generateSlugInternal(` ${item.description}`) ?? '';
  return {
    ok: true,
    value: {
      quick_id: quickId,
      description: item.description,
      slug,
      item_dir: toPosix(path.join(quickDirFrom(planningDir(ctx)), `${quickId}-${slug}`)),
    },
  };
}

export = {
  QUICK_BATCH_MODES,
  validateBatchModes,
  resolveBatchModes,
  findBatchScope,
  inBatchScope,
  describeItem,
  parseTaskList,
  parseTaskListFromFile,
  allocateQuickIds,
  allocateIdsGivenUsed,
  MAX_TIME_BLOCK,
  createBatch,
  readPlanningFile,
  loadBatch: (ctx: ProjectContext, batchId: string) => {
    requireProjectContext(ctx, 'loadBatch');
    return inBatchScope(ctx, batchId, () => loadBatchHere(ctx, batchId));
  },
  computeWaves,
  commitId,
  noAnswerCause,
  checkoutRefusal,
  shownValue,
  resumeBatch: (ctx: ProjectContext, batchId: string, options: { clock?: Clock; currentBaseRevision?: string } = {}) => {
    requireProjectContext(ctx, 'resumeBatch');
    return inBatchScope(ctx, batchId, () => resumeBatch(ctx, batchId, options));
  },
  completeQuickItem: (ctx: ProjectContext, batchId: string, quickId: string, fields: CompleteQuickItemFields, options: { clock?: Clock } = {}) => {
    requireProjectContext(ctx, 'completeQuickItem');
    return inBatchScope(ctx, batchId, () => completeQuickItem(ctx, batchId, quickId, fields, options));
  },
  hasQuickTaskRow,
  updateBatchItems: (ctx: ProjectContext, batchId: string, updates: QuickBatchItemUpdate[], options: { clock?: Clock; headRevision?: string } = {}) => {
    requireProjectContext(ctx, 'updateBatchItems');
    return inBatchScope(ctx, batchId, () => updateBatchItems(ctx, batchId, updates, options));
  },
};
