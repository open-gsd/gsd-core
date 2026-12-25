/**
 * Phase Lifecycle Pure Helpers — pure-computation functions extracted from
 * the phase-lifecycle SDK handler (ADR-457 build-at-publish: the hand-written
 * bin/lib/phase-lifecycle.cjs collapsed to a TypeScript source of truth).
 * Behaviour is preserved byte-for-behaviour from the prior hand-written .cjs;
 * only types are added.
 *
 * I/O adapter pattern (ADR-3524 Section 4): each side supplies its own I/O
 * (sync readFileSync for CJS, async readFile for SDK); the pure computation
 * logic is shared via this generated artifact.
 *
 * Scope:
 *   - deriveProgressFromRoadmap(roadmapContent): count Complete rows => idempotent
 *   - clampPercent(completed, total): percent with 100 ceiling
 *
 * These two functions are the root-cause fix for issue #4.
 *
 * References:
 *   - ADR-3524 (docs/adr/3524-cjs-sdk-hard-seam.md)
 *   - Issue #4 (open-gsd/gsd-core)
 */

// #5761: the Progress table and its milestone slice have one owner.
import { locateRoadmapProgress, parseProgressPhaseCell } from './roadmap-progress.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-id.cjs is an export= CommonJS module
import phaseIdMod = require('./phase-id.cjs');
const { isSentinelPhaseId, phaseNumberTokenSource } = phaseIdMod;
// #5060: `phase-status.cjs` is a load-time leaf (no top-level requires), safe
// to import here for the ROADMAP Status-cell reader.
import { WIRE_STATUS, parseRoadmapStatusCell } from './phase-status.cjs';

/** Result of deriveProgressFromRoadmap. */
export interface RoadmapProgress {
  completedPhases: number | null;
  totalPhases: number | null;
  totalPlans: number | null;
}

type ProgressRows = ReturnType<typeof locateRoadmapProgress>['rows'];

/**
 * The phase rows of a Progress table slice, each with its parsed id. Sentinel
 * phases 0 and 999.x are excluded through the canonical predicate (#3185). The
 * cell grammar is the Progress owner's (#6643), so a `Phase 3: C` row counts like
 * `3. C`, read under the project's `phase_id_convention`. `leadingInteger`
 * false reads only rows that name a phase itself: a `1-01` plan row, which is
 * otherwise read as phase 1, is then left out.
 */
function phaseRows(
  rows: ProgressRows,
  convention?: string | null,
  leadingInteger = true,
): { row: ProgressRows[number]; id: string }[] {
  return rows.flatMap((row) => {
    const parsed = parseProgressPhaseCell(row['Phase'] ?? '', { convention, leadingInteger });
    return parsed !== null && !isSentinelPhaseId(parsed.id) ? [{ row, id: parsed.id }] : [];
  });
}

/**
 * The ids of the phase rows marked complete, read through the Phase Status
 * Module's owner (#5060). A sentinel row never contributes.
 */
function completeIds(rows: ProgressRows, convention?: string | null): string[] {
  return phaseRows(rows, convention)
    .filter(({ row }) => isCompleteRow(row))
    .map(({ id }) => id);
}

function isCompleteRow(row: ProgressRows[number]): boolean {
  return parseRoadmapStatusCell(row['Status']) === WIRE_STATUS.COMPLETE;
}

/**
 * A Progress-table cell that names a plan: a phase number, a dash, a plan number (`1-01`). The
 * convention's longest id is read first and never given back (the lookahead with its back
 * reference), so under milestone-prefixed ids `3-01` is a phase and `3-01-02` a plan.
 */
function planRowPattern(convention: string | null | undefined): RegExp {
  return new RegExp(`^[^\\p{L}\\p{N}]*(?:Phase\\s+)?(?=(?<id>${phaseNumberTokenSource(convention)}))\\k<id>\\s*\\p{Pd}\\d`, 'iu');
}

/**
 * #7455: the ids of the phases the Progress table marks complete. A phase with
 * more than one row naming it (numbering restarted in a new milestone) is
 * complete only when all of them are; `keyOf` says which ids name the same phase.
 */
export function completedRoadmapPhaseIds(
  roadmapContent: string,
  milestoneFilter: string | null | undefined,
  convention: string | null | undefined,
  keyOf: (id: string) => string,
): string[] {
  const { table, rows } = locateRoadmapProgress(roadmapContent, { milestone: milestoneFilter });
  if (!table) return [];
  // The rows that name a phase judge it; only a phase with none is judged by
  // the rows read by their leading number.
  // A plan row (`1-01`) never decides about its phase, also where it reads as a name.
  const planRow = planRowPattern(convention);
  const isPhaseRow = ({ row }: { row: ProgressRows[number] }): boolean => !planRow.test(row['Phase'] ?? '');
  const named = phaseRows(rows, convention, false).filter(isPhaseRow);
  const namedKeys = new Set(named.map(({ id }) => keyOf(id)));
  const judged = [...named, ...phaseRows(rows, convention).filter(isPhaseRow)
    .filter(({ id }) => !namedKeys.has(keyOf(id)))];
  const unfinished = new Set(judged.filter(({ row }) => !isCompleteRow(row)).map(({ id }) => keyOf(id)));
  return judged.filter(({ id }) => !unfinished.has(keyOf(id))).map(({ id }) => id);
}

/**
 * Derive completed_phases, total_phases, and total_plans from ROADMAP content.
 * Root cause fix for issue #4 — see gen-phase-lifecycle.mjs for full documentation.
 *
 * The Progress table itself is located by `locateRoadmapProgress` (the Roadmap
 * Progress Module, ADR-2143 §3) — this function consumes that table's slice.
 *
 * Cells are read by column NAME (`r['Status']`, `r['Plans Complete']`,
 * `r['Phase']`), fixing #2137 (the old position-based regex assumed "Status"
 * was always the 3rd cell and "Plans Complete" the 2nd, which broke for the
 * 5-column milestone-grouped variant that inserts a `Milestone` column ahead
 * of them).
 */
export function deriveProgressFromRoadmap(roadmapContent: string, milestoneFilter?: string | null, convention?: string | null): RoadmapProgress {
  let completedPhases: number | null = null;
  let totalPhases: number | null = null;
  let totalPlans: number | null = null;

  // ADR-2143 §5 (fail-loud, no null-swallow): this used to be wrapped in a
  // try/catch that silently fell through to the existing (null) values on any
  // thrown error. `findTableWithColumns`/`parseMarkdownTable` never throw —
  // an unparseable or absent table resolves to `null` /
  // `{ ok: false, reason }`, not an exception — so the catch was masking
  // nothing but dead code paths. Removed per ADR-2143 §5; the public
  // `RoadmapProgress` contract (nulls = absent) is unchanged.
  // #5165: the milestone-grouped Progress table keeps every milestone's rows,
  // shipped ones included; the owner returns only the named milestone's slice.
  // A named milestone that matches no row yields nulls (nothing countable)
  // rather than a foreign count.
  const { table, rows: scopedRows } = locateRoadmapProgress(roadmapContent, { milestone: milestoneFilter });

  if (table) {
    const dataRows = phaseRows(scopedRows, convention);
    totalPhases = dataRows.length > 0 ? dataRows.length : null;

    const completed = completeIds(scopedRows, convention).length;
    completedPhases = completed > 0 ? completed : null;

    let totalPlansSum = 0;
    for (const r of scopedRows) {
      const cell = (r['Plans Complete'] ?? '').trim();
      const m = /(\d+)\s*\/\s*(\d+)/.exec(cell);
      if (m) totalPlansSum += parseInt(m[2], 10);
    }
    totalPlans = totalPlansSum > 0 ? totalPlansSum : null;
  }

  return { completedPhases, totalPhases, totalPlans };
}

/**
 * Compute progress percent clamped to 100 from an already-computed FRACTION.
 *
 * ADR-3180 Decision 7 (#3180): the completion-RATIO derivation has exactly one
 * owner, and this is its kernel — the single place the `fraction -> integer
 * percent` rounding and the 100 ceiling are expressed. `clampPercent` below is
 * the count-shaped entry point and delegates here; a caller that already holds a
 * fraction (rather than a completed/total pair) calls this directly instead of
 * re-deriving `Math.min(100, Math.round(f * 100))` locally.
 *
 * Enforced by `scripts/lint-completion-ratio-drift.cjs`.
 */
export function clampPercentFromFraction(fraction: number): number {
  return Math.min(100, Math.round(fraction * 100));
}

/**
 * Compute progress percent clamped to 100.
 * Root cause fix for issue #4 — see gen-phase-lifecycle.mjs for full documentation.
 *
 * A non-positive (or absent) denominator yields `0` — "nothing to complete" is
 * reported as 0%, never as 100%. Every `.planning/` completion percentage in this
 * codebase routes through here (ADR-3180 Decision 7); the `total > 0 ? ... : 0`
 * ternary that used to precede each inline copy IS this function's first line.
 */
export function clampPercent(completed: number, total: number): number {
  if (!total || total <= 0) return 0;
  return clampPercentFromFraction(completed / total);
}

/**
 * How many cells of a `width`-cell progress bar are filled for `percent`.
 *
 * #4294: the RENDER half's kernel — the counterpart of `clampPercentFromFraction`
 * one layer down. That function owns `fraction -> integer percent`; this one
 * owns `integer percent -> filled cells`, and is the single place that rounding
 * is expressed. Five inline copies of the rounding carried it before this
 * change — three in `commands.cts`, and one each in `gsd2-import.cts` and
 * `formatProgressMachineSegment` here; the latter two used `/ 10` with the
 * width already substituted (`pct` in `gsd2-import.cts`, `clamped` in the
 * formatter). (#4294 counts SIX call sites because it counts
 * `cmdStateUpdateProgress` and `syncCore` separately; #4231 had already routed
 * both through `formatProgressMachineSegment` — as it does
 * `applyPostSyncPreservation` — so by this branch's base they share one copy.)
 * Every copy saturated: at width 10 that rounds to a full bar from 95 up, at
 * width 20 from 98 up, so a project at 19/20 plans drew the same bar as a
 * shipped one beside a number that said otherwise.
 *
 * Contract:
 *   - A FULL bar is reserved for an actual 100. Below 100 the fill is held one
 *     cell short of the width. This is the only departure from the old formula:
 *     at width 10 exactly 95-99 move (10 -> 9), at width 20 exactly 98-99
 *     (20 -> 19); every other percent in 0-100 rounds as before.
 *   - `null` / `undefined` / non-finite renders an empty bar, matching the
 *     `percent === null ? 0 : ...` guard the `progress` renderers already carried.
 *   - Out-of-range input is clamped to 0-100 before rounding, so the count is
 *     always within `[0, width]` and a `'░'.repeat(width - filled)` can never
 *     be handed a negative count (the old inline form threw `RangeError` at
 *     120%). A non-positive width yields 0.
 *
 * Callers wanting the glyph run call `renderProgressBar`; this is exported so
 * the rounding rule can be pinned directly against the legacy curve.
 */
export function progressBarFilledCells(percent: number | null | undefined, width: number): number {
  const cells = Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
  if (cells === 0) return 0;
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 0;
  const clamped = Math.max(0, Math.min(100, percent));
  if (clamped >= 100) return cells;
  // Scale by the WIDTH, not by 100 — this is cells-from-percent, not the
  // completion-ratio derivation lint-completion-ratio-drift.cjs guards.
  const rounded = Math.round((clamped / 100) * cells);
  return Math.min(rounded, cells - 1);
}

/**
 * Render the glyph run of a `width`-cell progress bar for `percent` —
 * `'█'` for each filled cell, `'░'` for the rest, always exactly `width`
 * glyphs (an empty string for a non-positive width). Brackets, the printed
 * percent and any suffix stay with the caller; the fill rule is
 * `progressBarFilledCells` (#4294).
 */
export function renderProgressBar(percent: number | null | undefined, width: number): string {
  const filled = progressBarFilledCells(percent, width);
  const cells = Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
  return '█'.repeat(filled) + '░'.repeat(cells - filled);
}
