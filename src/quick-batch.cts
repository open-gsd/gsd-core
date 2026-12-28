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
 * `BATCH.json` lives at `.planning/quick-batches/<batch-id>/BATCH.json`, or
 * for a run in a workstream under `.planning/workstreams/<name>/` (ADR-1239) — a
 * SIBLING of that scope's `quick/`, never inside it, so `scanQuickTasks`
 * (src/audit.cts) never misreads a batch manifest as a broken quick task.
 *
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/quick-batch.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { requireSafePath, safeJsonParse, PathAcceptance } from './security.cjs';
import {
  appendQuickTaskRow,
  quickTaskRows,
  ensureQuickTasksSection,
} from './markdown-table.cjs';
import type { Result } from './write-set.cjs';
import { posixNormalize, platformWriteSync, platformReadBytesSync, toPosixPath } from './shell-command-projection.cjs';
import { realClock } from './clock.cjs';
import type { Clock } from './clock.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const {
  withPlanningLock, planningDir, planningRoot, planningPaths, quickDirFrom, resolveEnvWorkstream, listAvailableWorkstreams, isPlanningSegment,
} = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6532: `export =` module, as above
import activeWorkstreamStore = require('./active-workstream-store.cjs');
const { rootAccess } = activeWorkstreamStore;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6532: `export =` module, as above
import ioMod = require('./io.cjs');
const { formatDiagnosticToken, printableArg } = ioMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5120: an export= CommonJS module (readModifyWriteStateMd)
import stateMod = require('./state.cjs');
const { readModifyWriteStateMd, withStateLock } = stateMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import fileOverlapPartitioner = require('./file-overlap-partitioner.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { partitionByFileOverlap } = fileOverlapPartitioner;
// `verifier_status` holds the verifier's own vocabulary; src/verification.cts owns that set (#5118).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6531: `export =` module, as above
import verificationMod = require('./verification.cjs');
const { VERIFIER_STATUSES } = verificationMod;
type VerifierStatus = verificationMod.VerifierStatus;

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
   * duplicate-dispatch guard's recovery path. The ephemeral, per-process
   * `$QUICK_BATCH_WORKTREE_MANIFEST` (a `mktemp` file, same shape
   * `/gsd:quick`'s own `QUICK_WORKTREE_MANIFEST` uses) does NOT survive a
   * coordinator crash/restart; this field is the durable fallback a
   * RESUMED coordinator process reads when its own fresh ephemeral
   * manifest has no entry for an item that finished executing in a PRIOR
   * process (see the #3677 design, PR #4240, §1).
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
  /**
   * Caller-supplied batch-level options, round-tripped verbatim. #6532: only
   * `options.modes` is interpreted (see `validateBatchModes`); every other key
   * stays opaque.
   */
  options: Record<string, unknown>;
  /** The git revision this batch was created against, when the caller supplies one (see `createBatch`'s `baseRevision` option). Null when not tracked. */
  base_revision: string | null;
  /**
   * #6203: the git HEAD the batch itself last recorded (`quick-batch update
   * --head-revision`) after one of its own HEAD-moving steps (an executor
   * commit, a wave merge, the final docs commit). `resumeBatch` compares the
   * live HEAD to this, falling back to `base_revision` when the batch never
   * recorded one, so the batch's own commits are not read as divergence while
   * a HEAD moved by anything else still is. Null (or absent in a manifest
   * written before this field existed) means "the batch has not moved HEAD".
   */
  head_revision: string | null;
  items: QuickBatchItem[];
}

// ─── Quick-id grammar (replicated from cmdInitQuick, unchanged) ───────────────

const QUICK_ID_RE = /^\d{6}-[0-9a-z]{3}$/;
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
    const m = /^(\d{6}-[0-9a-z]{3})(?:-|$)/.exec(name);
    if (m) usedIds.add(m[1]);
  }
  return usedIds;
}

/**
 * Existing quick ids (and batch ids) already claimed by SIBLING batches under
 * `quick-batches/*` of the run's own scope — mutates `used` in place. Another
 * scope can hold the same id: item directories and STATE.md rows are per scope,
 * and `findBatchScope` never guesses between scopes. This is what makes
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
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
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
 * Parse a task list from a file, strictly confined to the planning workspace
 * root (`.planning/`) — traversal, symlink escape, and non-regular-file
 * targets (directory, socket, device, FIFO) are all rejected.
 */
function parseTaskListFromFile(ctx: ProjectContext, filePath: string): Result<QuickBatchTaskItem[]> {
  requireProjectContext(ctx, 'parseTaskListFromFile');
  const root = planningRoot(ctx);
  let safePath: string;
  try {
    safePath = requireSafePath(filePath, root, 'quick-batch --file', PathAcceptance.AbsoluteInsideRoot);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(safePath);
  } catch (err) {
    return { ok: false, reason: `unable to stat --file path: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: `--file path is not a regular file: ${filePath}` };
  }
  let content: string;
  try {
    content = fs.readFileSync(safePath, 'utf-8');
  } catch (err) {
    return { ok: false, reason: `unable to read --file path: ${err instanceof Error ? err.message : String(err)}` };
  }
  return parseTaskList(content);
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
        return { ok: false, reason: `item ${i} (${items[i].description}) declares an unknown dependency reference: ${JSON.stringify(ref)}` };
      }
      if (idx === i) {
        return { ok: false, reason: `item ${i} (${items[i].description}) declares a dependency on itself` };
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
        return { ok: false, reason: `item ${it.quickId} depends on unknown item ${dep}` };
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

// ─── Batch modes (#6532) ────────────────────────────────────────────────────────

/** The modes a batch can run with, in their canonical order. */
const QUICK_BATCH_MODES: readonly string[] = Object.freeze(['research', 'validate']);

/** The one `options` key core interprets; failures about it carry this as `field`. */
const MODES_FIELD = 'options.modes';

/** The field a failure about the shape of `options` itself names. */
const OPTIONS_FIELD = 'options';

/** A failure with typed facts beside its text; the CLI adds them to the `--json-errors` payload. */
type DetailedFailure = { ok: false; reason: string; [extra: string]: unknown };

/** A failure that names the field it is about. */
type FieldFailure = DetailedFailure & { field: string };

/**
 * `options.modes` is a JSON array of distinct strings from `QUICK_BATCH_MODES`,
 * in that order; `[]` is the empty set. Anything else is invalid.
 */
function validateBatchModes(value: unknown): Result<string[]> {
  if (!Array.isArray(value)) {
    return { ok: false, reason: `${MODES_FIELD} must be an array of modes (${QUICK_BATCH_MODES.join(', ')})` };
  }
  let last = -1;
  for (const entry of value) {
    const idx = typeof entry === 'string' ? QUICK_BATCH_MODES.indexOf(entry) : -1;
    if (idx === -1) {
      return { ok: false, reason: `${MODES_FIELD} holds an unknown mode; allowed: ${QUICK_BATCH_MODES.join(', ')}` };
    }
    if (idx <= last) {
      return { ok: false, reason: `${MODES_FIELD} must list distinct modes in the order ${QUICK_BATCH_MODES.join(', ')}` };
    }
    last = idx;
  }
  return { ok: true, value: value as string[] };
}

/** A JSON object: not null, not an array, and no prototype other than Object's (or none). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The `options` a new BATCH.json holds: `{}` for none (undefined or null),
 * otherwise the JSON round trip of a plain object, which must itself be an
 * object. Anything else fails naming `options`.
 */
function storedBatchOptions(value: unknown): Result<Record<string, unknown>> | FieldFailure {
  if (value === undefined || value === null) return { ok: true, value: {} };
  const refused: FieldFailure = { ok: false, reason: 'options must be a JSON object', field: OPTIONS_FIELD };
  if (!isPlainObject(value)) return refused;
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(value));
  } catch {
    return refused; // a BigInt or a cycle: not JSON
  }
  return isPlainObject(copy) ? { ok: true, value: copy } : refused;
}

function hasModes(options: unknown): options is Record<string, unknown> {
  return !!options && typeof options === 'object' && !Array.isArray(options)
    && Object.prototype.hasOwnProperty.call(options, 'modes');
}

/** The batch's stored modes, or `null` when it has none (a batch created before #6532). */
function readBatchModes(manifest: QuickBatchManifest): string[] | null {
  return hasModes(manifest.options) ? (manifest.options.modes as string[]) : null;
}

/**
 * The modes a run of batch `batchId` uses (#6532 items 3-4 and 8). Loads the
 * batch first (fails closed like `loadBatch`). With stored modes, `flagModes`
 * (canonical order) must be empty or equal to them; any other set is refused
 * with a failure naming the stored set. Without stored modes the flags decide.
 */
function resolveBatchModes(
  ctx: ProjectContext,
  batchId: string,
  flagModes: string[],
): Result<{ modes: string[]; stored: boolean; scope: string | null }> | DetailedFailure {
  requireProjectContext(ctx, 'resolveBatchModes');
  const found = findBatchScope(ctx, batchId);
  if (!found.ok) return found;
  const scope = found.value;
  const loaded = loadBatchIn(ctx, batchId, scope);
  if (!loaded.ok) return loaded;
  const stored = readBatchModes(loaded.value);
  if (stored === null) return { ok: true, value: { modes: flagModes, stored: false, scope } };
  if (flagModes.length > 0 && flagModes.join(',') !== stored.join(',')) {
    return {
      ok: false,
      reason: `batch ${batchId} was created with modes [${stored.join(', ')}]; a resume takes no mode flags or exactly those, `
        + `not [${flagModes.join(', ')}]`,
      field: MODES_FIELD,
      stored_modes: stored,
      given_modes: flagModes,
    };
  }
  return { ok: true, value: { modes: stored, stored: true, scope } };
}

// ─── BATCH.json creation ────────────────────────────────────────────────────────

/** `ws` as in `planningDir`: omitted is the run's scope, null the root. */
function batchManifestPath(ctx: ProjectContext, batchId: string, ws?: string | null): string {
  return path.join(planningDir(ctx, ws), 'quick-batches', batchId, 'BATCH.json');
}

/**
 * Create a new quick-batch: validates the dependency DAG, allocates N+1
 * collision-free quick ids (one for the batch itself, one per item) and
 * durably writes `BATCH.json` — all inside ONE `withPlanningLock` transaction,
 * so concurrent `createBatch` calls can never collide (#3675 design lock).
 * `BATCH.json` lives at `quick-batches/<batch-id>/BATCH.json` in the run's
 * scope (the root `.planning/`, or its workstream), a SIBLING of that scope's
 * `quick/` — never inside it (scanQuickTasks safety).
 */
function createBatch(
  ctx: ProjectContext,
  itemsInput: QuickBatchItemInput[],
  options: { clock?: Clock; batchOptions?: Record<string, unknown>; baseRevision?: string } = {},
): Result<{ batchId: string; manifestPath: string; manifest: QuickBatchManifest }> | FieldFailure {
  requireProjectContext(ctx, 'createBatch');
  if (!Array.isArray(itemsInput) || itemsInput.length === 0) {
    return { ok: false, reason: 'createBatch requires at least one item' };
  }
  // The loader (`validateBatchSchema`) accepts only an object `options`, so any
  // other value is refused here, before ids are allocated or BATCH.json is
  // written. The value is judged as BATCH.json would hold it (a JSON round
  // trip, so a `toJSON` cannot change it after the check) and that copy is what
  // gets written. A class instance (a Date, a Map) is refused too: it does not
  // serialize to the object it holds. No options (undefined or null) is stored as `{}`.
  const stored = storedBatchOptions(options.batchOptions);
  if (!stored.ok) return stored;
  // #6532: an invalid `options.modes` is refused before anything is written.
  if (hasModes(stored.value)) {
    const modes = validateBatchModes(stored.value.modes);
    if (!modes.ok) return { ok: false, reason: modes.reason, field: MODES_FIELD };
  }
  const dagResult = validateDag(itemsInput);
  if (!dagResult.ok) return dagResult;

  const clock = options.clock ?? realClock;
  try {
    return withPlanningLock(ctx, (): Result<{ batchId: string; manifestPath: string; manifest: QuickBatchManifest }> => {
      const quickDir = quickDirFrom(planningDir(ctx));
      const used = collectExistingQuickIds(quickDir);
      collectExistingBatchQuickIds(ctx, used);

      const { dateStr, startBlock } = dateAndStartBlock(new Date(clock.now()));
      const allocated = allocateIdsGivenUsed(dateStr, startBlock, itemsInput.length + 1, used);
      const batchId = allocated[0];
      const quickIds = allocated.slice(1);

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
        options: stored.value,
        base_revision: options.baseRevision ?? null,
        head_revision: null,
        items,
      };

      const manifestPath = batchManifestPath(ctx, batchId);
      const text = serializeManifest(manifest);
      if (!text.ok) return text;
      platformWriteSync(manifestPath, text.value);

      return { ok: true, value: { batchId, manifestPath, manifest } };
    }, clock);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

// ─── BATCH.json loading + schema validation ─────────────────────────────────────

const VALID_STATUSES: ReadonlySet<string> = new Set(['pending', 'complete', 'failed', 'blocked']);
const SAFE_BATCH_ID_RE = /^[0-9a-zA-Z-]+$/;

function validateBatchSchema(parsed: unknown, batchId: string): Result<QuickBatchManifest> | FieldFailure {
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
  // #6532: a present but invalid `options.modes` (a hand edit) is a corrupt
  // manifest. Never repaired or dropped here; other `options` keys stay opaque.
  if (hasModes(optionsValue)) {
    const modes = validateBatchModes(optionsValue.modes);
    if (!modes.ok) {
      return { ok: false, reason: `BATCH.json for batch ${batchId} has an invalid ${MODES_FIELD} field: ${modes.reason}`, field: MODES_FIELD };
    }
  }
  if (obj.base_revision !== null && obj.base_revision !== undefined && typeof obj.base_revision !== 'string') {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has an invalid base_revision field` };
  }
  const baseRevisionValue = typeof obj.base_revision === 'string' ? obj.base_revision : null;
  // #6203: optional; a manifest written before the field existed has none.
  if (obj.head_revision !== null && obj.head_revision !== undefined && typeof obj.head_revision !== 'string') {
    return { ok: false, reason: `BATCH.json for batch ${batchId} has an invalid head_revision field` };
  }
  const headRevisionValue = typeof obj.head_revision === 'string' ? obj.head_revision : null;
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
    if (typeof it.description !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} is missing description` };
    }
    if (typeof it.status !== 'string' || !VALID_STATUSES.has(it.status)) {
      return { ok: false, reason: `item ${it.quick_id} has an invalid or missing status` };
    }
    if (!Array.isArray(it.depends_on) || !it.depends_on.every((d) => typeof d === 'string')) {
      return { ok: false, reason: `item ${it.quick_id} has a malformed depends_on` };
    }
    if (!Array.isArray(it.planned_files) || !it.planned_files.every((f) => typeof f === 'string')) {
      return { ok: false, reason: `item ${it.quick_id} has a malformed planned_files` };
    }
    if (it.directory !== null && it.directory !== undefined && typeof it.directory !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid directory field` };
    }
    if (it.worktree !== null && it.worktree !== undefined && typeof it.worktree !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid worktree field` };
    }
    if (typeof it.worktree === 'string' && it.worktree !== '' && !fs.existsSync(it.worktree)) {
      return { ok: false, reason: `item ${it.quick_id} references a worktree that does not exist on disk: ${formatDiagnosticToken(it.worktree)}` };
    }
    // #3677: dispatched_worktree/branch/base deliberately carry NO
    // existence check (unlike `worktree` above) — they must stay readable
    // after a legitimate post-merge worktree removal.
    if (it.dispatched_worktree !== null && it.dispatched_worktree !== undefined && typeof it.dispatched_worktree !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid dispatched_worktree field` };
    }
    if (it.dispatched_branch !== null && it.dispatched_branch !== undefined && typeof it.dispatched_branch !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid dispatched_branch field` };
    }
    if (it.dispatched_base !== null && it.dispatched_base !== undefined && typeof it.dispatched_base !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid dispatched_base field` };
    }
    if (it.wave !== undefined && (typeof it.wave !== 'number' || !Number.isInteger(it.wave) || it.wave < 0)) {
      return { ok: false, reason: `item ${it.quick_id} has an invalid wave field` };
    }
    if (it.commit !== null && it.commit !== undefined && typeof it.commit !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid commit field` };
    }
    if (it.failure_reason !== null && it.failure_reason !== undefined && typeof it.failure_reason !== 'string') {
      return { ok: false, reason: `item ${it.quick_id} has an invalid failure_reason field` };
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
      description: it.description,
      status: it.status as QuickBatchItemStatus,
      depends_on: it.depends_on,
      planned_files: it.planned_files,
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
        return { ok: false, reason: `item ${it.quick_id} depends on ${formatDiagnosticToken(dep)}, which is not present in this batch` };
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
function loadBatch(ctx: ProjectContext, batchId: string): Result<QuickBatchManifest> | DetailedFailure {
  requireProjectContext(ctx, 'loadBatch');
  const scope = findBatchScope(ctx, batchId);
  return scope.ok ? loadBatchIn(ctx, batchId, scope.value) : scope;
}

/**
 * How an error names a scope and the way there: `--ws` for a workstream. The
 * root has no flag, and a run without `--ws` still takes its workstream from
 * GSD_WORKSTREAM or a stored pointer, so `access` names what is in the way.
 */
function scopeLabel(ws: string | null, access: ReturnType<typeof rootAccess>): string {
  if (ws !== null) return `workstream ${formatDiagnosticToken(ws)} (run with --ws ${printableArg(ws)})`;
  const first: string[] = [];
  if (access.clear_argv) first.push(`run \`${access.clear_argv.join(' ')}\``);
  if (access.remove_file) first.push(`delete ${formatDiagnosticToken(access.remove_file)}, the marker that sessions without a workstream of their own inherit`);
  return `the root .planning/ (${first.map((step) => `${step}; `).join('')}`
    + `${first.length > 0 ? 'then ' : ''}run without --ws and with ${access.unset_env.join(', ')} unset)`;
}

/**
 * The scope that holds batch `batchId` for this run: null for the root, else a
 * workstream. It is the run's own scope whenever the batch is there.
 *
 * Before #6532 the workflow's step calls did not forward `--ws`, so a batch
 * started with `--ws foo` is in the root, or in the workstream that was active
 * then. Such a batch has no `options.modes`, which every create in the workflow
 * stores since. A run in a workstream therefore also finds a batch without
 * stored modes in the one other scope that has the id and keeps it, its lock and its STATE.md rows
 * there, as before. A batch with stored modes belongs to the scope it was
 * created in: a run in another one is refused, with the places that hold the id
 * as `batch_locations` and, when the root is one, the steps there as
 * `root_access`. A batch in one other scope that does not load is refused with
 * that failure as well (`load_error`), since the way there would only lead to it.
 */
function findBatchScope(ctx: ProjectContext, batchId: string): Result<string | null> | DetailedFailure {
  if (typeof batchId !== 'string' || batchId === '' || !SAFE_BATCH_ID_RE.test(batchId)) {
    return { ok: false, reason: `invalid batch id: ${formatDiagnosticToken(String(batchId))}` };
  }
  const own = resolveEnvWorkstream();
  if (fs.existsSync(batchManifestPath(ctx, batchId, own))) return { ok: true, value: own };

  // With GSD_PROJECT the other scopes are that project's: a batch is always written below the project it ran in, so one
  // in `.planning/workstreams/`, where `workstream create` works for every project, is the root project's.
  const others = [null, ...listAvailableWorkstreams(ctx, planningDir(ctx, null)).filter(isPlanningSegment).sort()]
    .filter((ws) => ws !== own && fs.existsSync(batchManifestPath(ctx, batchId, ws)));
  if (others.length === 0) return { ok: true, value: own }; // the load reports it as missing
  const access = rootAccess(ctx);
  const elsewhere: DetailedFailure = {
    ok: false,
    reason: `no BATCH.json found for batch ${batchId} in ${own === null ? 'the root .planning/' : `workstream ${formatDiagnosticToken(own)}`}; `
      + `it is in ${others.map((ws) => scopeLabel(ws, access)).join(' and in ')}`,
    batch_locations: others,
    ...(others.includes(null) ? { root_access: access } : {}),
  };
  // More than one place is never guessed between, whatever the copies hold.
  if (others.length > 1) return elsewhere;
  const loaded = loadBatchIn(ctx, batchId, others[0]);
  if (!loaded.ok) {
    return { ...loaded, ...elsewhere, reason: `${elsewhere.reason}, and does not load there: ${loaded.reason}`, load_error: loaded.reason };
  }
  return own !== null && readBatchModes(loaded.value) === null ? { ok: true, value: others[0] } : elsewhere;
}

/** `loadBatch` in one scope; `batchId` has passed `findBatchScope`. */
function loadBatchIn(ctx: ProjectContext, batchId: string, ws: string | null): Result<QuickBatchManifest> | FieldFailure {
  const manifestPath = batchManifestPath(ctx, batchId, ws);
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf-8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return {
      ok: false,
      reason: e.code === 'ENOENT'
        ? `no BATCH.json found for batch ${batchId}`
        : `unable to read BATCH.json for batch ${batchId}: ${printableArg(e.message)}`,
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
 * `quickTaskRows` and `appendQuickTaskRow` share one section rule
 * (src/markdown-table.cts), so the two cannot diverge on what counts as a
 * Quick Tasks table.
 */
function hasQuickTaskRow(stateContent: string, quickId: string): boolean {
  if (!stateContent) return false;
  return quickTaskRows(stateContent).some((row) => row['#'] === quickId);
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
): Result<{ appended: boolean; manifest: QuickBatchManifest; warnings: string[]; state_path: string }> | DetailedFailure {
  requireProjectContext(ctx, 'completeQuickItem');
  const clock = options.clock ?? realClock;
  try {
    const scope = findBatchScope(ctx, batchId);
    if (!scope.ok) return scope;
    const ws = scope.value;
    return withPlanningLock(ctx, (): Result<{ appended: boolean; manifest: QuickBatchManifest; warnings: string[]; state_path: string }> | DetailedFailure => {
      const loaded = loadBatchIn(ctx, batchId, ws);
      if (!loaded.ok) return loaded;
      const manifest = loaded.value;
      const item = manifest.items.find((it) => it.quick_id === quickId);
      if (!item) return { ok: false, reason: `batch ${batchId} has no item ${quickId}` };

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

      const statePath = planningPaths(ctx, ws).state;
      let appended = false;
      let warnings: string[] = [];
      let refused: { ok: false; reason: string } | null = null;
      const appendRow = (stateContent: string): string => {
        if (hasQuickTaskRow(stateContent, quickId)) return stateContent;
        // #6532: neither the STATE.md template nor `workstream create` has the
        // section, so the first row creates it. A missing or empty STATE.md is still refused.
        const appendResult = appendQuickTaskRow(stateContent === '' ? stateContent : ensureQuickTasksSection(stateContent), {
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
      };
      if (ws === resolveEnvWorkstream()) {
        readModifyWriteStateMd(statePath, appendRow, ctx, { resync: false });
      } else {
        // #6532: `readModifyWriteStateMd` syncs the frontmatter from the ROADMAP.md and phases of the active
        // scope, which are not those of this batch's STATE.md, so only the row is written here, under the same lock.
        // The frontmatter it would preserve is not touched: the row changes the body alone.
        withStateLock(statePath, () => {
          const before = platformReadBytesSync(statePath)?.toString('utf-8') ?? '';
          const after = appendRow(before);
          if (after !== before) platformWriteSync(statePath, after);
        });
      }
      // Assigned inside the transform, which TypeScript's narrowing does not follow.
      const refusal = refused as { ok: false; reason: string } | null;
      if (refusal) return refusal;

      if (manifestText !== null) {
        platformWriteSync(batchManifestPath(ctx, batchId, ws), manifestText);
      }

      return { ok: true, value: { appended, manifest, warnings, state_path: toPosixPath(statePath) } };
    }, clock, ws);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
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
): Result<{ manifest: QuickBatchManifest }> | DetailedFailure {
  requireProjectContext(ctx, 'updateBatchItems');
  const clock = options.clock ?? realClock;
  try {
    const scope = findBatchScope(ctx, batchId);
    if (!scope.ok) return scope;
    const ws = scope.value;
    return withPlanningLock(ctx, (): Result<{ manifest: QuickBatchManifest }> | DetailedFailure => {
      const loaded = loadBatchIn(ctx, batchId, ws);
      if (!loaded.ok) return loaded;
      const manifest = loaded.value;
      upgradeToSchemaTwo(manifest);
      const byId = new Map(manifest.items.map((it) => [it.quick_id, it]));
      // #6203: the batch records the HEAD it left behind after each of its own
      // HEAD-moving steps; `resumeBatch` compares the live HEAD to it. An opaque
      // identifier this module never interprets (same as `commit`); `undefined`
      // leaves the recorded value untouched.
      if (options.headRevision !== undefined) {
        manifest.head_revision = options.headRevision;
      }

      for (const update of updates) {
        const item = byId.get(update.quickId);
        if (!item) {
          return { ok: false, reason: `batch ${batchId} has no item ${update.quickId}` };
        }
        if (update.dependsOn !== undefined) {
          for (const dep of update.dependsOn) {
            if (dep === update.quickId) {
              return { ok: false, reason: `item ${update.quickId} declares a dependency on itself` };
            }
            if (!byId.has(dep)) {
              return { ok: false, reason: `item ${update.quickId} declares an unknown dependency reference: ${JSON.stringify(dep)}` };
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
        // existence/shape validation (opaque identifiers this module never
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
      platformWriteSync(batchManifestPath(ctx, batchId, ws), text.value);

      return { ok: true, value: { manifest } };
    }, clock, ws);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Resume ──────────────────────────────────────────────────────────────────────

interface QuickBatchTransition {
  quickId: string;
  from: QuickBatchItemStatus;
  to: QuickBatchItemStatus;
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
 * When `options.currentBaseRevision` is supplied and the manifest carries a
 * non-null `base_revision`, resume refuses with a recoverable diagnostic when
 * the live HEAD differs from the HEAD the batch expects: the last revision it
 * recorded for itself (`head_revision`, #6203) or, when it recorded none, the
 * one it was created against. It does not guess past the divergence (ADR-1239
 * "Quick-batch binding" § Base divergence). Reconciling the divergence — a
 * rebase, a fresh batch — is a caller (Phase 4) decision; this primitive only
 * detects and reports it. Omit the option to skip the check entirely.
 */
function resumeBatch(
  ctx: ProjectContext,
  batchId: string,
  options: { clock?: Clock; currentBaseRevision?: string } = {},
): Result<{ eligible: string[]; transitions: QuickBatchTransition[]; manifest: QuickBatchManifest }> | DetailedFailure {
  requireProjectContext(ctx, 'resumeBatch');
  const clock = options.clock ?? realClock;
  try {
    const scope = findBatchScope(ctx, batchId);
    if (!scope.ok) return scope;
    const ws = scope.value;
    return withPlanningLock(ctx, (): Result<{ eligible: string[]; transitions: QuickBatchTransition[]; manifest: QuickBatchManifest }> | DetailedFailure => {
    const loaded = loadBatchIn(ctx, batchId, ws);
    if (!loaded.ok) return loaded;
    const manifest = loaded.value;

    // #6203: the HEAD the batch expects is the last one it recorded for itself
    // (after an executor commit, a wave merge or its final docs commit), else
    // the one it was created against. The batch's own commits therefore do not
    // read as divergence; a HEAD moved by anything the batch did not record
    // still does.
    const expectedRevision = manifest.head_revision ?? manifest.base_revision;
    if (
      options.currentBaseRevision !== undefined
      && manifest.base_revision !== null
      && expectedRevision !== options.currentBaseRevision
    ) {
      // The command must reach this batch from a shell with no active workstream (#6532).
      const repairArgv = [
        'quick-batch', 'update', ...(ws === null ? [] : [`--ws=${ws}`]), '--batch', batchId, '--head-revision', options.currentBaseRevision,
      ];
      return {
        ok: false,
        reason: `batch ${batchId} base revision diverged: created against ${manifest.base_revision}, `
          + (manifest.head_revision !== null ? `last recorded batch head is ${manifest.head_revision}, ` : '')
          + `current is ${options.currentBaseRevision}. `
          + `If the commits since then are this batch's own (a step was interrupted before it recorded its head), `
          + `record the current head with \`${repairArgv.map(printableArg).join(' ')}\` and resume again; `
          + `otherwise start a fresh batch.`,
        repair_argv: repairArgv,
      };
    }

    // #6531: a schema-1 batch is upgraded only by a resume that writes; its
    // planned marks are judged on the batch as loaded, before any transition,
    // plus every item this resume completes (added below).
    const plannedIfUpgraded = manifest.schema_version === 1 ? plannedAtUpgrade(manifest) : null;

    const statePath = planningPaths(ctx, ws).state;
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
      platformWriteSync(batchManifestPath(ctx, batchId, ws), text.value);
    }

    return { ok: true, value: { eligible, transitions, manifest } };
    }, clock, ws);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export = {
  parseTaskList,
  parseTaskListFromFile,
  allocateQuickIds,
  allocateIdsGivenUsed,
  MAX_TIME_BLOCK,
  createBatch,
  loadBatch,
  computeWaves,
  resumeBatch,
  completeQuickItem,
  hasQuickTaskRow,
  updateBatchItems,
  QUICK_BATCH_MODES,
  validateBatchModes,
  resolveBatchModes,
};
