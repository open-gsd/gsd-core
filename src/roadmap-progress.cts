/**
 * Roadmap Progress Module (#5761, Phase 1 of epic #5692): the single owner of
 * "which table is this ROADMAP's Progress table, and what is its milestone
 * slice".
 *
 * Before this module the question was answered by six locators/scopers that
 * disagreed on `## Progress Tracker`, on a `## Progress` inside a fenced block,
 * and on the headingless fallback. Every READER now asks `locateRoadmapProgress`
 * (or, for the "does this span hold the Progress section" probe,
 * `findProgressSection`); a second hand-written `## Progress` regex or
 * table-locating call in a reader is the DEFECT.GENERATIVE-FIX shape.
 *
 * The rule, defined once:
 *   - The Progress section is the first level-2 ATX heading, outside fenced
 *     code, whose text starts with the word `Progress` (`## Progress`,
 *     `## Progress Tracker`). It runs to the next level-1/2 heading outside
 *     fenced code.
 *   - The table is the first table in that section whose header is a SUPERSET
 *     of the requested column set (ADR-2143 §3: addressed by NAME, never
 *     ordinal). A section with no matching table yields no table; it does not
 *     fall through to the rest of the document (#2012 decoy avoidance).
 *   - A document with no Progress heading is scanned whole (a headingless
 *     milestone slice, #1445, keeps resolving).
 *   - Two readers had a wider pre-owner reach and ask for it by name, so the
 *     rule stays single (#5692: no behavior change for existing ROADMAP.md
 *     files): `levels: [1, 2]` for the archive-span probe, which always took a
 *     level-1 `# Progress`, and `sectionMiss: 'document'` for the workstream
 *     inventory, which always read a table outside a table-less section.
 *   - The milestone slice (#5165): when the caller names a milestone and the
 *     table carries a `Milestone` column, only that milestone's rows.
 *
 * The writers (`roadmap.cts` update-plan-progress / phase add, `phase.cts`
 * complete / remove) cut their slice with `editRoadmapProgress` (#5762), the
 * write side of the same rule, so a writer edits only the section the readers
 * read. `phase.cts`'s `cmdPhaseComplete` already-complete check still slices
 * the Milestone column itself, with a blank-milestone-matches-nothing rule this
 * owner deliberately does not share.
 */

import { findTableWithColumns } from './markdown-table.cjs';
import type { MarkdownTable } from './markdown-table.cjs';
import { tokenizeHeadings, headingSliceRange, editHeadingSlice } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';

/** The canonical column set both RoadmapProgress variants carry. */
const CANONICAL_COLUMNS: readonly string[] = ['Phase', 'Plans Complete', 'Status', 'Completed'];

/** Character range of the Progress section in the searched content. */
export interface ProgressSectionRange {
  /** Offset of the heading's `#`. */
  start: number;
  /** Exclusive end: the next level-1/2 heading, or the end of the content. */
  end: number;
}

/**
 * The ONE textual expression of "this heading is titled Progress": the title
 * starts with the word `Progress`, any suffix admitted (`Progress`,
 * `Progress Tracker`, `Progress (v2.1)`), case-insensitive. `findProgressSection`
 * adds the level-2 anchor; the bracket writers (`phase.cts`) reuse the title
 * test at their own levels (#4304).
 */
export function isProgressHeadingTitle(text: string): boolean {
  return /^Progress\b/i.test(text.trim());
}

export interface FindProgressSectionOptions {
  /** Heading offsets that are not candidates (the bracket remover's archived/closed milestone headings). */
  exclude?: ((offset: number) => boolean) | null;
  /** Active-milestone character range (`maskArchivedDetails().activeRange`): a Progress heading inside it wins. */
  active?: { start: number; end: number } | null;
  /**
   * Heading levels that count as a Progress heading. Default `[2]`. The archive-span probe
   * (`scanArchiveSpans`) passes `[1, 2]`: it always took a level-1 `# Progress` too, and epic
   * #5692 promises no behavior change for existing ROADMAP.md files.
   */
  levels?: readonly number[];
}

export interface EditRoadmapProgressOptions {
  /** Active-milestone character range (see `FindProgressSectionOptions.active`). */
  active?: { start: number; end: number } | null;
  /** No Progress heading: `'whole'` (default) edits the whole document, `'skip'` leaves it untouched. */
  headingless?: 'whole' | 'skip';
}

export interface LocateRoadmapProgressOptions {
  /**
   * Column sets probed in order; the first set with a matching table wins.
   * Default: the canonical `Phase`/`Plans Complete`/`Status`/`Completed` set.
   */
  columns?: ReadonlyArray<readonly string[]>;
  /** Milestone to slice rows to (#5165). Absent/blank keeps every row. */
  milestone?: string | null;
  /**
   * What a Progress section that holds no matching table does. `'none'` (default) yields no
   * table: it never falls through to the rest of the document (#2012 decoy avoidance, and what
   * `deriveProgressFromRoadmap` and the state contract always did). `'document'` widens each
   * column set's probe from the section to the whole document, set by set, which is what the
   * workstream inventory did before the owner existed. A section that holds a table for the
   * same column set always wins, so a decoy table before the section is still never picked.
   */
  sectionMiss?: 'none' | 'document';
}

export interface RoadmapProgressLocation {
  /** The Progress table, or null when the document has none. */
  table: MarkdownTable | null;
  /** The table's rows narrowed to `milestone` (all rows when no slice applies). */
  rows: Record<string, string>[];
  /** The Progress section's range, or null for a headingless document. */
  section: ProgressSectionRange | null;
}

/**
 * #5165: a milestone token compared by identity, not spelling — `v1.1`, `V1.1`
 * and ` 1.1 ` name one milestone. A hand-decorated Progress cell
 * (`**v1.1**`, `` `v1.1` ``, `v1.1 (current)`) still names its first
 * whitespace-separated token. Absent/blank tokens normalize to `''`.
 */
export function normalizeMilestoneToken(value: unknown): string {
  // `[v1.1](ROADMAP.md#v11)` names its link text.
  const unlinked = (milestoneVersionOf(value) ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  const first = unlinked.split(/\s+/)[0] ?? '';
  return first.replace(/^[*_`]+|[*_`:,;]+$/g, '').replace(/^v/i, '').toLowerCase();
}

/**
 * #5165: a STATE.md `milestone:` frontmatter value as a trimmed version string,
 * or null when it is absent, blank or not scalar text.
 */
export function milestoneVersionOf(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/**
 * The Progress section of `content`: the first level-2 heading (`levels` widens
 * this) outside fenced code whose text starts with the word `Progress`, up to
 * the next level-1/2 heading. Null when the document has no such heading.
 */
export function findProgressSection(content: string, options: FindProgressSectionOptions = {}): ProgressSectionRange | null {
  const headings = tokenizeHeadings(content);
  const { active, exclude, levels = [2] } = options;
  const isProgress = (h: HeadingToken): boolean =>
    levels.includes(h.level) && isProgressHeadingTitle(h.text) && !(exclude && exclude(h.offset));
  // #5553: with an active-milestone range, the first Progress heading INSIDE it wins over an
  // earlier one (a shipped plain section's own table); with none in range, the first overall.
  const inActive = active ? headings.findIndex((h) => isProgress(h) && h.offset >= active.start && h.offset < active.end) : -1;
  const index = inActive !== -1 ? inActive : headings.findIndex(isProgress);
  if (index === -1) return null;
  return headingSliceRange(content, headings, index, headings[index].level);
}

/**
 * The WRITE side of the same rule (#5762): run `edit` on the Progress section
 * `findProgressSection` locates and splice the result back byte-exact, so a
 * writer can only ever edit the section the readers read.
 *
 * A document with no Progress heading is what the readers scan whole;
 * `headingless: 'whole'` (default) gives `edit` that same whole document,
 * `'skip'` leaves it untouched (a destructive writer that must not guess a
 * table by column names alone).
 */
export function editRoadmapProgress(
  content: string,
  edit: (scoped: string) => string,
  options: EditRoadmapProgressOptions = {},
): string {
  const section = findProgressSection(content, { active: options.active });
  if (!section) return options.headingless === 'skip' ? content : edit(content);
  return editHeadingSlice(content, section, edit);
}

/**
 * #6920: the text a milestone's row count reads: `window` when it holds its own Progress table,
 * else the first Progress section of `roadmap` whose table has a `Milestone` column with rows
 * for `milestone`, else `window`.
 */
export function milestoneProgressSource(roadmap: string, window: string, milestone: string | null | undefined): string {
  if (locateRoadmapProgress(window).table !== null) return window;
  if (normalizeMilestoneToken(milestone) === '') return window;
  for (const h of tokenizeHeadings(roadmap)) {
    if (h.level !== 2 || !isProgressHeadingTitle(h.text)) continue;
    const section = findProgressSection(roadmap, { active: { start: h.offset, end: h.offset + 1 } });
    if (!section) continue;
    const text = roadmap.slice(section.start, section.end);
    const { table, rows } = locateRoadmapProgress(text, { milestone });
    if (table?.columns.includes('Milestone') && rows.length > 0) return text;
  }
  return window;
}

/** Which table is the Progress table, and what is its milestone slice. */
export function locateRoadmapProgress(content: string, options: LocateRoadmapProgressOptions = {}): RoadmapProgressLocation {
  const section = findProgressSection(content);
  const scoped = section ? content.slice(section.start, section.end) : content;
  // `sectionMiss: 'document'` widens each column set's probe from the section to the whole
  // document, set by set, so an earlier set found anywhere still beats a later set in the section.
  const widen = section !== null && options.sectionMiss === 'document';
  let table: MarkdownTable | null = null;
  for (const columns of options.columns ?? [CANONICAL_COLUMNS]) {
    table = findTableWithColumns(scoped, [...columns]) ?? (widen ? findTableWithColumns(content, [...columns]) : null);
    if (table) break;
  }
  if (!table) return { table: null, rows: [], section };

  const want = normalizeMilestoneToken(options.milestone);
  const rows = want !== '' && table.columns.includes('Milestone')
    ? table.rows.filter((r) => normalizeMilestoneToken(r['Milestone']) === want)
    : table.rows;
  return { table, rows, section };
}
