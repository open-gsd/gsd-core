/**
 * STATE.md Document Module — pure transforms for STATE.md text.
 * This module does not read the filesystem and does not own persistence or locking.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/state-document.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { splitTableRow, parseMarkdownTable, isDelimiterRow, escapeCell } from './markdown-table.cjs';
import { clampPercentFromFraction } from './phase-lifecycle.cjs';
import { collectSection, withSection, scanFencedBlocks, tokenizeHeadings } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { escapeRegex } from './pattern.cjs';
import { parsePlanningDoc, FIELD_LINE_BREAK_RE } from './planning-document.cjs';
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
import frontmatterModule from './frontmatter.cjs';
import { STATE_FIELD_SCHEMA } from './state-md-schema.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-scope.cjs is an export= CommonJS module
import planningScopeMod = require('./planning-scope.cjs');
const { SCOPE } = planningScopeMod;
type Scope = planningScopeMod.Scope;

/**
 * Coerce an arbitrary frontmatter scalar to a finite number, or `null` if it
 * is not one. Exported per ADR-3473 §8.6: `state-transition.cts`'s
 * progress-ratchet unmeasured-scan check ("is this derived total a real
 * measurement?") must ask through the SAME coercion this module already uses
 * for `existingProgressExceedsDerived`, rather than growing a second private
 * copy. This matters because frontmatter scalars arrive as STRINGS
 * (`"0"`, not `0`) — a raw `=== 0` test is wrong at both call sites.
 */
export function toFiniteNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** What a disk scan and the ROADMAP say about which phases are complete. */
export interface OpenPhases {
  /** Phases the disk or the ROADMAP calls complete, each counted once. */
  completed: number;
  /** Plan fraction of every folder whose phase is not among them. */
  openFractions: readonly number[];
  /** Folders finished and then reopened, not counted in `completed`: they give no fraction. */
  reopened: number;
  /** How many phase folders the scan saw; 0 or absent: none. */
  phaseFolders?: number;
}

/**
 * Join the scanned folders and the ROADMAP's completed phases, one phase at a
 * time: a phase is complete when either side says so. Both sides name a phase by
 * the same key. A complete phase gives no fraction. A ROADMAP key counts when
 * the milestone declares it or has a folder for it, so a shipped milestone's row
 * does not; with no declared phases named, only a folder's key counts.
 * An open folder without a plan (`fraction` null) is no evidence.
 */
export function collectOpenPhases(
  folders: readonly { key: string; complete: boolean; reopened?: boolean; fraction: number | null }[],
  roadmapCompleteKeys: Iterable<string>,
  declaredKeys: ReadonlySet<string> | null = null
): OpenPhases {
  const scanned = new Set(folders.map((f) => f.key));
  const completed = new Set([...roadmapCompleteKeys]
    .filter((key) => declaredKeys?.has(key) === true || scanned.has(key)));
  for (const f of folders) if (f.complete) completed.add(f.key);
  const open = folders.filter((f) => !completed.has(f.key));
  return {
    completed: completed.size,
    openFractions: open.flatMap((f) => (f.reopened || f.fraction === null ? [] : [f.fraction])),
    reopened: open.filter((f) => f.reopened).length,
    phaseFolders: folders.length,
  };
}

// #7455: the percent of a line: an optional bar, then the number before `%` (a decimal
// comma counts). A version run such as `v1.2-` is not part of it. The line is scanned once;
// each character is visited a constant number of times.
const PERCENT_NUMBER_RE = /(?:(?<![^ \t\]])-)?(?:(?<!\d)\d+(?:[.,]\d+)?|[.,]\d+)(?=%$)/;
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
const isNumberRun = (c: string | undefined): boolean => isDigit(c) || c === '-' || c === '+' || c === '.' || c === ',';

function runEndFrom(line: string, from: number): number {
  let i = from;
  while (isNumberRun(line[i])) i++;
  return i;
}

/** The end of the percent that the run ending at `at` leads to, through a `[bar]` if one is there; -1 without. */
function percentEnd(line: string, from: number, at: number): number {
  if (line[at] !== '[') return at > from && isDigit(line[at - 1]) && line[at] === '%' ? at + 1 : -1;
  let close = at + 1;
  while (close < line.length && !'[]\r\n'.includes(line[close])) close++;
  if (line[close] !== ']') return -1;
  let after = close + 1;
  while (line[after] === ' ' || line[after] === '\t') after++;
  const end = runEndFrom(line, after);
  return end > after && isDigit(line[end - 1]) && line[end] === '%' ? end + 1 : -1;
}

/** Where the replaced span begins within the run `[from, at]`; -1 when none of it can begin one. */
function percentStart(line: string, from: number, at: number): number {
  const begins = (i: number): boolean => line[i] === '-' || line[i] === '+' || line[i] === '['
    || isDigit(line[i]) || (line[i] === '.' && isDigit(line[i + 1]));
  // After a letter, the signed run is a version: the span begins after its last usable sign.
  if (/\p{L}$/u.test(line.slice(Math.max(0, from - 2), from))) {
    for (let i = at; i > from; i--) {
      if ((line[i - 1] === '-' || line[i - 1] === '+') && begins(i)) return i;
    }
  }
  for (let i = from; i <= at; i++) {
    const before = line[i - 1];
    const inside = isDigit(before) || before === '-' || before === '+' || before === '.'
      || (before === ',' && (isDigit(line[i - 2]) || line[i - 2] === ','));
    if (!inside && begins(i)) return i;
  }
  return -1;
}

/** The span a progress bar replaces in `line`, and the percent it names; null without one. */
export function findProgressPercent(line: string): { start: number; end: number; percent: number } | null {
  for (let from = 0; from < line.length; from++) {
    if (line[from] !== '[' && !isNumberRun(line[from])) continue;
    const at = runEndFrom(line, from);
    const end = percentEnd(line, from, at);
    const start = end < 0 ? -1 : percentStart(line, from, at);
    if (start >= 0) {
      const number = PERCENT_NUMBER_RE.exec(line.slice(start, end)) as RegExpExecArray;
      return { start, end, percent: Number(number[0].replace(',', '.')) };
    }
    // Go on at the character after the run; a `[` there is read on its own.
    if (at > from) from = at - 1;
  }
  return null;
}

/** #7455: a percent someone wrote, rounded and held to 0..100; null when it is not finite. */
export function holdStatedPercent(percent: number): number | null {
  return Number.isFinite(percent) ? Math.max(0, clampPercentFromFraction(percent / 100)) : null;
}

/**
 * #7455: what a progress value reads as: its percent by the rule above, else the integer it starts
 * with, rounded and held to 0..100; null when neither gives a finite number.
 */
export function readProgressPercent(value: string | null): number | null {
  if (value === null) return null;
  const percent = findProgressPercent(value)?.percent ?? Number.parseInt(value, 10);
  return holdStatedPercent(percent);
}

/** #7455: completed and declared phases as the frontmatter scan counts them. */
export interface PhasesOnRecord {
  completed: number;
  total: number;
  /** The completed count holds only declared phases, so it replaces the table's. */
  named: boolean;
}

/**
 * The counts a transition writes: the ROADMAP table's, or the record's when the
 * disk knows a completed phase the table does not. The record brings its own
 * declared total, as that table may lack the row.
 */
export function raiseToRecord(
  completed: number,
  total: number | null,
  record: PhasesOnRecord | null | undefined
): { completed: number; total: number | null } {
  if (!record || !(record.completed > completed)) return { completed, total };
  return { completed: record.completed, total: Math.max(total ?? 0, record.total) };
}

/** #7455: a record that names its phases replaces the table's counts; any other can only raise them. */
export function countsToWrite(
  completed: number,
  total: number | null,
  record: PhasesOnRecord | null | undefined
): { completed: number; total: number | null } {
  return record?.named ? { completed: record.completed, total: record.total } : raiseToRecord(completed, total, record);
}

interface ProgressRecord {
  total_phases?: unknown;
  completed_phases?: unknown;
  total_plans?: unknown;
  completed_plans?: unknown;
  percent?: unknown;
  [key: string]: unknown;
}

function existingProgressExceedsDerived(existingProgress: ProgressRecord, derivedProgress: ProgressRecord, key: string): boolean {
  const existing = toFiniteNumber(existingProgress[key]);
  const derived = toFiniteNumber(derivedProgress[key]);
  return existing !== null && derived !== null && existing > derived;
}

/**
 * Return true if a pipe-table row's first cell is a separator cell (`---`
 * variants) rather than a field name.  Prevents the separator row
 * `| --- | --- |` from being treated as a field named "---".
 */
function isTableSeparatorRow(firstCell: string): boolean {
  // A separator cell contains only dashes, colons (alignment hints), and whitespace.
  return /^[\s\-:]+$/.test(firstCell.trim());
}

function countLeading(str: string): number {
  const match = /^[ \t]*/.exec(str);
  return match ? match[0].length : 0;
}

/**
 * Canonicalize one UTF-16 code unit per the ECMAScript non-unicode
 * `Canonicalize` abstract operation, which governs how a case-insensitive
 * (`/i`, no `u` flag) RegExp compares characters: take `ch.toUpperCase()`.
 * The uppercasing is REJECTED (the original character is kept as-is) in
 * either of two cases: (1) `ch.toUpperCase()` does not produce exactly one
 * character (e.g. "ß" -> "SS" — a multi-character case-fold can never be a
 * per-character regex match, so Canonicalize leaves it alone), or (2) it
 * produces exactly one character but the original character's code point is
 * >= 128 while the uppercased character's code point is < 128 (this is what
 * stops a non-ASCII character from folding onto an ASCII one under `/i` —
 * e.g. KELVIN SIGN U+212A uppercases to ASCII "K" (U+004B), so this rule
 * rejects the fold and keeps U+212A, meaning `/k/i`/`/K/i` do NOT match
 * U+212A). Otherwise, the uppercased character is used. Plain
 * `.toLowerCase()`/`.toUpperCase()` folds both of these cases, which is
 * exactly why they diverge from real regex `/i` semantics.
 */
function canonicalizeCharForCaselessCompare(ch: string): string {
  const upper = ch.toUpperCase();
  if (upper.length !== 1) {
    return ch;
  }
  if (ch.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) {
    return ch;
  }
  return upper;
}

/**
 * Canonicalize a whole string, one UTF-16 code unit at a time, per the
 * ECMAScript non-unicode `Canonicalize` rule (see
 * canonicalizeCharForCaselessCompare) so that two strings compare equal
 * under this function iff a non-`u`-flag `/i` RegExp would treat them as
 * the same literal text. This is the correct replacement for
 * `.toLowerCase()` when replicating a non-`u` `/i` regex: `.toLowerCase()`
 * folds some non-ASCII characters (e.g. KELVIN SIGN U+212A) onto their
 * ASCII counterparts, which real `/i` regex semantics do not. Iteration is
 * by UTF-16 code unit (not code point) to match how a non-`u` regex engine
 * itself operates on surrogate halves individually.
 */
function canonicalizeForCaselessCompare(str: string): string {
  let result = '';
  for (let i = 0; i < str.length; i++) {
    result += canonicalizeCharForCaselessCompare(str[i]);
  }
  return result;
}

/**
 * Return true when the caller's raw (untrimmed) `fieldName` may be considered
 * to match a row's raw (untrimmed) field cell text. Faithfully replicates the
 * backtracking of the regex this function replaced: `^(\|[ \t]*)(FieldName)
 * ([ \t]*\|...)`. Group 1 (`\|[ \t]*`, greedy but backtrackable) can hand any
 * PREFIX of the cell's leading `[ \t]` run over to group 2 (the literal,
 * case-insensitive `fieldName` text) — so `fieldName` is tried at every offset
 * `j` from 0 up to the length of that leading run. For a given `j` to be a
 * genuine match, two things must hold: `rawCell.slice(j, j + fieldName.length)`
 * must equal `fieldName` case-insensitively (group 2), AND everything left
 * over after it — `rawCell.slice(j + fieldName.length)` — must be entirely
 * `[ \t]` characters, because group 3 (`[ \t]*\|`) must consume that leftover
 * as whitespace before it can reach the delimiter pipe.
 *
 * A simple count-of-leading/trailing-whitespace comparison is NOT equivalent:
 * it ignores that group 2 is a literal-character match, not a whitespace-
 * class match, so it can produce false positives whenever `fieldName`'s own
 * padding is a different run of `[ \t]` characters than the cell's (e.g.
 * `fieldName` padded with spaces against a cell padded with tabs) — caught by
 * differential fuzzing against the regex this replaces.
 *
 * The case-insensitive comparison itself is done via
 * canonicalizeForCaselessCompare, NOT `.toLowerCase()`: the replaced regex
 * used `/i` WITHOUT the `u` flag, whose case-folding is the ECMAScript
 * non-unicode `Canonicalize` operation. `.toLowerCase()` folds some non-ASCII
 * characters onto ASCII ones (e.g. KELVIN SIGN U+212A -> "k") that `/i`
 * (no `u`) does NOT fold, so `.toLowerCase()` alone would NOT faithfully
 * replicate the old regex's semantics; canonicalizeForCaselessCompare does.
 */
function fieldNameMatchesRawCell(fieldName: string, rawCell: string): boolean {
  const n = fieldName.length;
  const cellLength = rawCell.length;
  if (n > cellLength)
    return false;
  const leadingRun = countLeading(rawCell);
  const maxOffset = Math.min(leadingRun, cellLength - n);
  const canonicalFieldName = canonicalizeForCaselessCompare(fieldName);
  for (let j = 0; j <= maxOffset; j++) {
    if (canonicalizeForCaselessCompare(rawCell.slice(j, j + n)) !== canonicalFieldName)
      continue;
    if (/^[ \t]*$/.test(rawCell.slice(j + n)))
      return true;
  }
  return false;
}

/**
 * Locate the value cell of a pipe-table row `| FieldName | value |` for the
 * given field name, by scanning `content` line by line (no whole-document
 * regex). Only a strict two-column row (exactly 3 `|` chars, starting the
 * line, ending the line after trailing space/tab is stripped) is considered;
 * this is what makes a 3-column row or an unescaped-pipe-bearing value cell
 * fail to match, mirroring the previous regex's behaviour. Separator rows
 * (`| --- | --- |`) are skipped, not matched. The match is case-insensitive.
 * A line terminator is `\r\n`, a lone `\r`, or a lone `\n` — matching the `m`
 * flag semantics of the regex this function replaced. Returns the byte range
 * of the value cell (after trimming surrounding space/tab) so the caller can
 * splice it directly.
 */
function locateFieldRow(content: string, fieldName: string): { valueStart: number; valueEnd: number; rawValue: string } | null {
  let lineStart = 0;
  while (lineStart <= content.length) {
    // A line terminator is `\r\n`, a lone `\r`, or a lone `\n` (JS treats a
    // bare `\r` as a line terminator too — the regex this replaced used the
    // `m` flag, which honors all three). Scan for whichever of `\r`/`\n`
    // occurs first; if it's `\r` immediately followed by `\n`, the terminator
    // is 2 chars wide, otherwise 1.
    let terminatorIndex = -1;
    let terminatorLength = 0;
    for (let i = lineStart; i < content.length; i++) {
      const ch = content[i];
      if (ch === '\n') {
        terminatorIndex = i;
        terminatorLength = 1;
        break;
      }
      if (ch === '\r') {
        terminatorIndex = i;
        terminatorLength = content[i + 1] === '\n' ? 2 : 1;
        break;
      }
    }
    const lineEnd = terminatorIndex === -1 ? content.length : terminatorIndex;
    const line = content.slice(lineStart, lineEnd);
    if (line.startsWith('|')) {
      const pipeCount = (line.match(/\|/g) || []).length;
      const trimmedEnd = line.replace(/[ \t]+$/, '');
      if (pipeCount === 3 && trimmedEnd.endsWith('|')) {
        const cells = splitTableRow(line);
        if (cells.length === 2 && !isTableSeparatorRow(cells[0])) {
          // Line has exactly 3 pipes (enforced above): opening pipe, the
          // field/value separator pipe, and the row-closing pipe.
          const fieldValueSeparatorPipe = line.indexOf('|', line.indexOf('|') + 1);
          const rawCell = line.slice(1, fieldValueSeparatorPipe);
          if (fieldNameMatchesRawCell(fieldName, rawCell)) {
            const rowClosingPipe = line.indexOf('|', fieldValueSeparatorPipe + 1);
            let valueStart = lineStart + fieldValueSeparatorPipe + 1;
            while (content[valueStart] === ' ' || content[valueStart] === '\t')
              valueStart++;
            let valueEnd = lineStart + rowClosingPipe;
            while (valueEnd - 1 >= valueStart && (content[valueEnd - 1] === ' ' || content[valueEnd - 1] === '\t'))
              valueEnd--;
            return { valueStart, valueEnd, rawValue: content.slice(valueStart, valueEnd) };
          }
        }
      }
    }
    if (terminatorIndex === -1)
      break;
    lineStart = terminatorIndex + terminatorLength;
  }
  return null;
}

/**
 * True only when y/m/d name a date that actually exists on the calendar.
 *
 * `Date.parse` validates shape but not value: it rolls an out-of-range day
 * FORWARD rather than rejecting it (`2026-02-30` -> `2026-03-02`,
 * `2026-04-31` -> `2026-05-01`). Shape-only validation would therefore
 * propagate a different, wrong instant instead of failing safe — precisely
 * what ADR-227 ("validate shape AND value; on failure of either layer coerce
 * to the contract's safe default, never propagate") exists to prevent. A
 * round-trip through Date.UTC detects the rollover: any component the
 * constructor normalised comes back changed.
 *
 * #3696: this predicate previously lived privately inside `smart-entry.cts`,
 * where it gated `parseActivityTimestamp`. `state validate` needed the same
 * answer to assert the `last_activity` invariant (S008), and a second copy is
 * the "generative fix divergence" class outright — two surfaces that disagree
 * about whether a STATE.md is usable is the defect #3696 opens with, so a
 * parity test over two copies would be codifying the bug rather than fixing
 * it. It moves here because this module is already the designated owner of
 * STATE.md field semantics (ADR-3180 §7.7) and `smart-entry.cts` imports no
 * peer that would make the reverse direction a cycle.
 */
/**
 * True when a field carries no value a writer ever supplied: absent, blank, or
 * still holding the shipped template's bracket placeholder.
 *
 * `templates/state.md:35` ships `Last activity: [YYYY-MM-DD] — [What happened]`,
 * so EVERY freshly-initialized project has this exact string until something
 * records activity. #3696's first cut only spared the ABSENT form, which made
 * S008 fire on the shipped template itself — caught by the pre-existing
 * "template-equivalent phase identities remain clean without disk drift" test,
 * which is precisely what it is there for.
 *
 * The placeholder test is anchored at the START rather than "contains a bracket
 * anywhere", so a real description that happens to cite one — `2026-08-19 — fixed
 * [#123] parsing` — is still a filled-in value. That keeps the rule from
 * silently swallowing genuine drift.
 *
 * Distinct from `isStateTemplateDefault`, which answers a different question
 * ("may a later handler overwrite this?") and deliberately returns true for a
 * bare ISO date — a perfectly valid value here.
 */
export function isUnfilledFieldValue(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  const trimmed = value.trim();
  return trimmed === '' || trimmed.startsWith('[');
}

/**
 * The `YYYY-MM-DD` prefix of `value`, but only when it names a date that
 * actually exists. `null` for anything else — no leading date token at all, or
 * a token that is shape-valid and calendar-impossible.
 *
 * #3696 review: this is deliberately a LEADING-TOKEN test, not the fully
 * anchored prose grammar `parseProseLastActivityField` uses. That function
 * requires the whole value to be `date` or `date <separator> description`, and
 * returns `{date: <the entire raw string>}` when it does not match — a shape
 * that reads like success. Asserting the S008 invariant through it therefore
 * rejected values the real reader accepts: `smart-entry`'s
 * `parseActivityTimestamp` needs only a leading date and reconstructs the
 * instant even when the suffix carries no dash, so
 * `Last activity: 2026-08-24 Shipped feature X` parses fine there while S008
 * called it unreadable. That is the same two-surfaces-disagree defect #3696
 * exists to close, merely pointing the other way.
 *
 * So the invariant asserted is the one the readers actually share: a leading
 * ISO date token that is a real calendar date.
 */
export function leadingCalendarDate(value: string | null): string | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?![\d-])/.exec(value.trim());
  if (!match) return null;
  return isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
    ? `${match[1]}-${match[2]}-${match[3]}`
    : null;
}

export function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Markdown structure that can legitimately follow a single-line field. A line
 * matching any of these is the NEXT construct, never a continuation of the
 * field above it.
 *
 * BREADTH IS THE POINT, and the failure direction is deliberate: a missed
 * truncation costs a diagnostic nobody sees, while a false S009 reports drift on
 * a well-formed STATE.md — a gate that fires on valid documents is worse than no
 * gate. When a shape is ambiguous, it belongs here.
 *
 * #3696 review round 2 added the last three arms after all three were shown to
 * produce false S009 fires on well-formed content: an indented code block, an
 * HTML block, and a setext underline (`===`, which the `[-*_]{3,}` rule does not
 * cover — it only knows `-`, `*` and `_`).
 *
 * #4998: a fence, an ATX heading (an empty `##` included), a blockquote or a
 * thematic break opens with up to three leading spaces, as Markdown allows —
 * such a line directly below a field was read as its continuation, so
 * record-session skipped a field that does not wrap. Four spaces or a tab is
 * the indented-code arm. Other indented structure (an indented bullet) stays a
 * continuation on purpose: it fails toward skipping the field, never toward
 * splitting a note from the field it annotates.
 */
// The backtick fence is spelled `\x60{3}`: a literal run of backticks in a
// regex literal opens a template string for the source scanners in
// scripts/ (lint-state-field-drift), which then misread the rest of the file.
const MD_STRUCTURE_LINE_RE =
  /^(?:\||>| {0,3}(?:#{1,6}(?:\s|$)|\x60{3}|~~~|>|[-*_]{3,}\s*$)|[-*_]{3,}\s*$|=+\s*$|[-*+]\s|\d+[.)]\s|\[[^\]]+\]:|<|(?: {4}|\t))/;

/**
 * A setext heading's underline — `===` or `---` on its own line. The line ABOVE
 * one of these is a heading TITLE, which is indistinguishable from prose on its
 * own, so the scan must look ahead by one line rather than consume it. Without
 * this, `Last activity: …\nMy Heading\n===` reported "My Heading ===" as dropped
 * continuation text (#3696 review round 2).
 */
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)\s*$/;

// #4998: a sibling field may be indented as the field above it may be
// (`stateExtractField`'s bold rung tolerates leading whitespace); up to three
// spaces, as for MD_STRUCTURE_LINE_RE — four is indented code either way. The
// label admits `.`, `(`, `)` and `/` as well (`Phase 3.1 status:`,
// `Next (planned):`): a sibling read as a continuation made record-session
// refuse a field that does not wrap.
const STATE_SIBLING_FIELD_LINE_RE = /^ {0,3}\*{0,2}[A-Za-z][A-Za-z0-9 _.()/-]*\*{0,2}:{1,2}\*{0,2}(?:\s|$)/;

/**
 * #4998 review (trek-e 5638530738, Minor 2): the labels STATE.md defines —
 * every body source the frontmatter sync reads, plus the session and position
 * fields the template writes. Lower-cased.
 */
const STATE_FIELD_LABELS: ReadonlySet<string> = new Set([
  ...Object.values(STATE_FIELD_SCHEMA).flatMap((row) => row.bodySource ?? []),
  'Last session', 'Last Date', 'Resume file', 'Phase', 'Plan', 'Progress', 'Current focus',
].map((label) => label.toLowerCase()));

/**
 * A plain `words: text` line below a field is a sibling field or a wrapped
 * tail (`records and verified: all good`); its shape cannot tell which. A
 * line is a sibling beyond doubt only when its label is bold or one STATE.md
 * defines. Each caller resolves the ambiguous rest toward its own safe side:
 * the record-session wrap check (`editedLineContinuation`) reads it as a
 * continuation and leaves the field whole; the validator and the writer that
 * removes a continuation (`fieldContinuationEnd`) end the value there, so a
 * sibling is never deleted.
 */
function isUnambiguousSiblingLine(line: string): boolean {
  const m = /^ {0,3}(\*\*)?([A-Za-z][A-Za-z0-9 _.()/-]*?)(?:\*\*)?:{1,2}(?:\*\*)?(?:\s|$)/.exec(line);
  return m !== null && (m[1] !== undefined || STATE_FIELD_LABELS.has(m[2].trim().toLowerCase()));
}

// #4998: defined at the ADR-4910 seam (`planning-document.cts`) so its writers
// and this module's refuse one line-break set; re-exported for existing callers.
export { FIELD_LINE_BREAK_RE };

/**
 * Return the prose that FOLLOWS a single-line field but plainly belongs to it —
 * i.e. the remainder `stateExtractField` silently drops when a writer emits a
 * value long enough to wrap.
 *
 * `stateExtractField`'s `(.+)` is newline-excluding, so
 *
 *     Last activity: 2026-08-19 — Project initialized from ingest; PROJECT.md,
 *     REQUIREMENTS.md, ROADMAP.md written
 *
 * yields only the first line and the rest is lost with no diagnostic (#3696).
 * `templates/state.md` prescribes a single-line field, so the DOCUMENT is what
 * is wrong here, not the reader — this function exists so `state validate` can
 * SAY so, not so the reader can start guessing at a multi-line grammar the
 * template does not sanction.
 *
 * That is also why the fix is not in `stateExtractField` itself: it has 20
 * direct callers and a CRITICAL blast radius (ADR-3180 §7.7, Rejected #1), and
 * joining continuations there would apply to every field — `Status:` would
 * swallow the line beneath it.
 *
 * Returns `null` when the field is absent, is a pipe-table row (a table cell
 * cannot wrap), or is followed by end-of-file, a blank line, Markdown
 * structure, or a sibling field.
 */
/** The line terminators the STATE.md readers (JS `m`-flag `^`/`$`) treat as a line boundary. */
const LINE_SEPARATOR_RE = /[\n\u2028\u2029]/;

export function stateFieldContinuation(content: string, fieldName: string): string | null {
  const escaped = escapeRegex(fieldName);
  // Same two single-line grammars stateExtractField uses, in the same order, so
  // this locates exactly the line whose value it returned. The pipe-table rung
  // is deliberately absent: a `| Field | value |` row is bounded by its closing
  // pipe and cannot wrap.
  const match =
    new RegExp(`^[ \\t]*\\*\\*${escaped}:\\*\\*[ \\t]*(.+)`, 'im').exec(content) ??
    new RegExp(`^${escaped}:[ \\t]*(.+)`, 'im').exec(content);
  if (!match) return null;

  // `(.+)` stops at the line terminator, so the field's line ends where the
  // match does.
  return continuationAfter(content, match.index + match[0].length);
}

/**
 * #4998: where the line a single-line field write changed starts — found from
 * the edit itself, the first byte where `before` and `after` differ, so it is
 * always the occurrence the writer touched, whichever label grammar or
 * occurrence it matched. The bytes before that point are common to both, so
 * the offset holds in either string. Callers handle `before === after`.
 */
function editedLineStart(before: string, after: string): number {
  const limit = Math.min(before.length, after.length);
  let i = 0;
  while (i < limit && before.charCodeAt(i) === after.charCodeAt(i)) i++;
  // `lastIndexOf` clamps a negative start to 0, so i = 0 would find a
  // newline AT byte 0 and misplace the edited line onto the next one.
  return i === 0 ? 0 : before.lastIndexOf('\n', i - 1) + 1;
}

/**
 * #4998: the continuation (as `stateFieldContinuation` defines it) of the line
 * a single-line field write CHANGED (`editedLineStart`). `null` when nothing
 * changed — an identical-value write leaves every byte, the continuation
 * included, where it was — when the edited line is the last line, or when it
 * is a pipe-table row (a table cell cannot wrap).
 */
export function editedLineContinuation(before: string, after: string): string | null {
  if (before === after) return null;
  const lineStart = editedLineStart(before, after);
  const lineEnd = before.indexOf('\n', lineStart);
  // The edited line only: trimming the rest of the document would let a blank
  // edited line borrow a later table row's pipe.
  const line = before.slice(lineStart, lineEnd === -1 ? before.length : lineEnd).replace(/\r$/, '');
  if (line.trimStart().startsWith('|')) return null;
  // A line break INSIDE the edited line (a bare CR, U+2028, U+2029) already
  // wraps the value for the `m`-flag readers, which stop there: the text after
  // it is a continuation, exactly as a following LF line is (Codex review round 3).
  const inner = line.search(FIELD_LINE_BREAK_RE);
  if (inner !== -1) return line.slice(inner + 1).split(FIELD_LINE_BREAK_RE).map((part) => part.trim()).join(' ').trim();
  return lineEnd === -1 ? null : continuationAfter(before, lineEnd, false);
}

/**
 * #4998: `after` with the line a single-line write changed respelled from
 * `**Label**:` to `**Label:**` — the spelling `stateExtractField` reads — so a
 * value `state record-session` just wrote reads back into the frontmatter
 * sync. `stateReplaceField` keeps the author's spelling by contract (#5007),
 * and that contract stands for every other caller: this is applied only by
 * the one writer whose lines the sync must read back, and only to the one
 * line it wrote. Widening the reader to `**Label**:` instead was tried and
 * reverted — it made the sync read fenced examples. Any other line is
 * untouched.
 */
export function readableEditedBoldLabel(before: string, after: string): string {
  if (before === after) return after;
  const lineStart = editedLineStart(before, after);
  const lineEnd = after.indexOf('\n', lineStart);
  const end = lineEnd === -1 ? after.length : lineEnd;
  const line = after.slice(lineStart, end).replace(/^([ \t]*)\*\*([^*\r\n]+)\*\*:/, '$1**$2:**');
  return after.slice(0, lineStart) + line + after.slice(end);
}

/**
 * #4998: which text a fence helper is given. `document`: a whole STATE.md,
 * which may open with a frontmatter block. Otherwise a section or body, where
 * a leading `---` is a Markdown horizontal rule, never frontmatter (Codex
 * review round 3: a session body opening with two rules was read as YAML).
 */
export interface FenceScope {
  document?: boolean;
}

/**
 * Index of the closing `---` of a closed frontmatter block at the top of a
 * whole document, or -1 (always -1 outside `document` scope).
 */
function lastFrontmatterLine(lines: string[], scope: FenceScope): number {
  if (!scope.document) return -1;
  const text = lines.join('\n');
  const fm = locateFrontmatterFence(text);
  return fm && fm.closed ? text.slice(0, fm.closingStart).split('\n').length - 1 : -1;
}

/**
 * #4998: `scanFencedBlocks` over the Markdown of `lines` only. In a whole
 * document the frontmatter block is YAML, where a ``` line is data (a block
 * scalar), not a fence; its lines are blanked for the scan, so they never open
 * a fence that shifts every boundary after them (Codex review). Line indices
 * are those of `lines`.
 */
export function markdownFencedBlocks(lines: string[], scope: FenceScope = {}): ReturnType<typeof scanFencedBlocks> {
  const last = lastFrontmatterLine(lines, scope);
  return last === -1 ? scanFencedBlocks(lines) : scanFencedBlocks(lines.map((line, i) => (i <= last ? '' : line)));
}

/**
 * Per line of `lines`: whether a field reader or writer must not see it — a
 * fenced block's line (delimiters included) or, in a whole document, a line
 * of frontmatter between its `---` delimiters (YAML data that a Markdown
 * scanner would otherwise read as a heading, a fence or a field).
 */
function maskedLineFlags(lines: string[], scope: FenceScope): boolean[] {
  const masked = lines.map(() => false);
  for (const block of markdownFencedBlocks(lines, scope)) {
    const end = block.closeLineIdx === -1 ? lines.length - 1 : block.closeLineIdx;
    for (let i = block.openLineIdx; i <= end; i++) masked[i] = true;
  }
  const last = lastFrontmatterLine(lines, scope);
  for (let i = 1; i < last; i++) masked[i] = true;
  return masked;
}

/**
 * #4998: `content` with every fenced line blanked to spaces — same length,
 * same line terminators — for reading a field the way `writeOutsideFences`
 * writes it: an example line in a fence is not a field. With
 * `{ document: true }` the frontmatter's content lines are blanked too (its
 * `---` delimiters kept), so scanners that do not know frontmatter — the
 * heading tokenizer behind `collectSection`, `parsePlanningDoc` — see only
 * the Markdown body (Codex review rounds 2 and 3).
 */
export function maskFencedLines(content: string, scope: FenceScope = {}): string {
  const lines = content.split('\n');
  const masked = maskedLineFlags(lines, scope);
  return lines.map((line, i) => (masked[i] ? line.replace(/[^\r]/g, ' ') : line)).join('\n');
}

/**
 * #7459: a body with the lines of its closed fenced blocks blanked, for the
 * frontmatter readers: an example line is not the field. A fence that is never
 * closed hides nothing here; the field writers refuse it on their own.
 */
export function maskClosedFences(body: string): string {
  const lines = body.split('\n');
  for (const block of markdownFencedBlocks(lines, {})) {
    for (let i = block.openLineIdx; i <= block.closeLineIdx; i++) lines[i] = lines[i].replace(/[^\r]/g, ' ');
  }
  return lines.join('\n');
}

/**
 * #4998: apply a single-line field write (`stateReplaceField` and kin) to
 * `content` as if its fenced blocks were absent, so a fenced example line is
 * never the occurrence a write replaces — the same rule
 * `insertMissingSessionFields` follows, through the same scanner. `write` runs
 * against a masked copy (`maskFencedLines`); its one edit is then spliced into
 * the real text at the same offsets. Returns what `write` returns for "no
 * match" (`null`, or the input unchanged as `content`), and `null` if the
 * edit cannot be carried back exactly (it touched a fenced line or changed
 * the line structure) — the stateReplaceField no-match contract, never a
 * partial write.
 */
export function writeOutsideFences(
  content: string,
  write: (masked: string) => string | null,
  scope: FenceScope = {},
): string | null {
  // Outside a whole document a leading `---` is a horizontal rule
  // (`FenceScope`), but the field writers parse what they are given as a
  // document, where it opens frontmatter and hides the fields below it: a
  // section starting with a rule got a duplicate field inserted (Codex
  // review). They are handed the text after a line break, which is removed again.
  const run = (text: string): string | null => {
    if (scope.document) return write(text);
    const out = write(`\n${text}`);
    return out !== null && out.startsWith('\n') ? out.slice(1) : null;
  };
  const masked = maskFencedLines(content, scope);
  if (masked === content) return run(content);
  const result = run(masked);
  if (result === null) return null;
  if (result === masked) return content;
  const limit = Math.min(masked.length, result.length);
  let p = 0;
  while (p < limit && masked.charCodeAt(p) === result.charCodeAt(p)) p++;
  let s = 0;
  while (s < limit - p && masked.charCodeAt(masked.length - 1 - s) === result.charCodeAt(result.length - 1 - s)) s++;
  // The span the write replaced must lie on unfenced lines — an edit that
  // touched a fenced line cannot be carried back, even when the masked and
  // real bytes there happen to agree (a whitespace-only fenced line).
  const lineOf = (offset: number): number => content.slice(0, offset).split('\n').length - 1;
  const fenced = maskedLineFlags(content.split('\n'), scope);
  for (let line = lineOf(p); line <= lineOf(content.length - s); line++) if (fenced[line]) return null;
  const spliced = content.slice(0, p) + result.slice(p, result.length - s) + content.slice(content.length - s);
  return maskFencedLines(spliced, scope) === result ? spliced : null;
}

/**
 * #4998: `content` with every `**Label**:` line respelled `**Label:**`, for
 * READING a field the way the writer finds it: `stateReplaceField` matches
 * both spellings, `stateExtractField` only the second, so a `**Resume
 * file**: plan.md` read as absent while the writer could still replace it.
 * Never written back.
 */
export function readableBoldLabels(content: string): string {
  // allow-adhoc-markdown: a read-only copy for stateExtractField, never written back — not a document mutation
  return content.replace(/^([ \t]*)\*\*([^*\r\n]+)\*\*:/gm, '$1**$2:**');
}

/** The continuation lines following the line that ends at `afterValue`. */
function continuationAfter(content: string, afterValue: number, ambiguousLabelEnds = true): string | null {
  // JS `.` excludes \r as well as \n, so on a CRLF document the \r sits just
  // AFTER a `(.+)` match rather than inside it — hence the strip below before
  // testing for the newline.
  const rest = content.slice(afterValue).replace(/^\r/, '');
  // #5460: U+2028 / U+2029 are line starts to the `m`-flag readers (and stop `(.+)`), so they end
  // the value's line exactly as `\n` does.
  if (!/^[\n\u2028\u2029]/.test(rest)) return null; // end of file: nothing follows

  const lines = rest.slice(1).split(LINE_SEPARATOR_RE).map((line) => line.replace(/\r$/, ''));
  const continuation = lines.slice(0, continuationLineCount(lines, ambiguousLabelEnds)).map((line) => line.trim());
  return continuation.length ? continuation.join(' ') : null;
}

/**
 * How many of the lines directly below a single-line field belong to its value: the scan
 * `stateFieldContinuation` reports on, shared so a writer that replaces the value removes exactly
 * the lines a validator would call its continuation (#4945). `lines` are CR-free.
 */
function continuationLineCount(lines: readonly string[], ambiguousLabelEnds = true): number {
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) break;
    if (MD_STRUCTURE_LINE_RE.test(line)) break;
    // A label line the shape cannot place is a sibling only where the caller
    // fails safe that way (`isUnambiguousSiblingLine`).
    if (STATE_SIBLING_FIELD_LINE_RE.test(line) && (ambiguousLabelEnds || isUnambiguousSiblingLine(line))) break;
    // Look ahead one line: a setext underline below makes THIS line a heading
    // title, so stop before consuming it rather than after.
    if (i + 1 < lines.length && SETEXT_UNDERLINE_RE.test(lines[i + 1])) break;
    count++;
  }
  return count;
}

/**
 * The index just past a single-line field's value AND the continuation lines that wrap it
 * (#4945). `valueEnd` is where the field's own line ends (before its line terminator). Replacing
 * `content.slice(valueEnd, result)` with nothing removes every continuation line and the
 * terminator in front of each, so the terminator after the last one stays. Returns `valueEnd`
 * when nothing continues the value.
 */
export function fieldContinuationEnd(content: string, valueEnd: number): number {
  const tail = content.slice(valueEnd);
  // #5460: the readers' `m`-flag `^` also starts a line after U+2028 / U+2029, so a continuation
  // scan that split on `\n` alone swallowed `...tail<U+2028>Stopped at: x` as ONE continuation line
  // and deleted the sibling field with it. Each separator is one UTF-16 unit, like `\n`, so the
  // removal arithmetic below is unchanged.
  const first = /^(?:\r?\n|[\u2028\u2029])/.exec(tail);
  if (!first) return valueEnd;
  const rawLines = tail.slice(first[0].length).split(LINE_SEPARATOR_RE);
  const count = continuationLineCount(rawLines.map((line) => line.replace(/\r$/, '')));
  if (count === 0) return valueEnd;
  let removed = first[0].length + (count - 1);
  for (let i = 0; i < count; i++) removed += rawLines[i].length;
  // The terminator after the last continuation line stays; on a CRLF document that includes its CR.
  if (rawLines[count - 1].endsWith('\r')) removed -= 1;
  return valueEnd + removed;
}

/** A session field `insertMissingSessionFields` may add. */
export interface SessionFieldInsert {
  readonly label: string;
  /** Whether the field is missing and should be inserted. */
  readonly needed: boolean;
  readonly value: string;
}

/**
 * #4998: insert each needed field of `fields` — given in template order — into
 * `body`, beside the sibling it follows in that order (below the sibling's own
 * wrapped lines, never between them), else before the sibling it precedes,
 * else at the top in bold. Plain beside a plain sibling, else bold, in the
 * spellings `stateExtractField` reads back. Every existing line is kept, in
 * order, and lines inside a fenced block are examples: never an anchor, never
 * an insertion point. An inserted line ends as the body's lines do (CRLF when
 * the body uses CRLF).
 */
export function insertMissingSessionFields(body: string, fields: readonly SessionFieldInsert[]): string {
  const lines = body.split('\n');
  const fenced = maskedLineFlags(lines, {});
  const cr = body.includes('\r\n') ? '\r' : '';
  // The spellings stateReplaceField writes: `**Label:**`, `**Label**:`, `Label:`.
  const lineOf = (label: string): number => {
    const re = new RegExp(`^[ \\t]*(?:\\*\\*)?${escapeRegex(label)}(?::\\*\\*|\\*\\*:|:)(?:\\s|$)`, 'i');
    return lines.findIndex((l, i) => !fenced[i] && re.test(l));
  };
  // Where field k goes: below the nearest earlier sibling present (past its
  // wrapped lines, stopping before a fence the continuation scan does not
  // recognize), else above the nearest later one, else the top.
  const placement = (k: number): { at: number; anchor: number } => {
    for (let j = k - 1; j >= 0; j--) {
      const anchor = lineOf(fields[j].label);
      if (anchor === -1) continue;
      // An ambiguous `words: text` line is taken as the anchor's tail, as the
      // wrap check takes it: inserting inside a wrapped value splits it
      // (Codex review); inserting below a sibling only moves the new line.
      const tailEnd = anchor + 1 + continuationLineCount(lines.slice(anchor + 1).map((l) => l.replace(/\r$/, '')), false);
      let at = anchor + 1;
      while (at < tailEnd && !fenced[at]) at++;
      return { at, anchor };
    }
    for (let j = k + 1; j < fields.length; j++) {
      const anchor = lineOf(fields[j].label);
      if (anchor !== -1) return { at: anchor, anchor };
    }
    return { at: 0, anchor: -1 };
  };
  fields.forEach(({ label, needed, value }, k) => {
    if (!needed) return;
    const { at, anchor } = placement(k);
    const bold = anchor === -1 || lines[anchor].trimStart().startsWith('**');
    const line = (bold ? `**${label}:** ` : `${label}: `) + value;
    // Appended after an unterminated last line: that line gains the CR.
    if (at === lines.length) lines[at - 1] += cr;
    lines.splice(at, 0, at === lines.length ? line : line + cr);
    fenced.splice(at, 0, false);
  });
  return lines.join('\n');
}

export function stateExtractField(content: string, fieldName: string): string | null {
  return stateFieldRead(content, fieldName)?.value ?? null;
}

/** What `stateExtractField` reads, with an offset on the line it takes it from. */
export function stateFieldRead(content: string, fieldName: string): { value: string; at: number } | null {
  const escaped = escapeRegex(fieldName);
  // Bold line-start format: **FieldName:** value. Leading same-line whitespace
  // matches the writer's established indented-field tolerance.
  const boldPattern = new RegExp(`^[ \\t]*\\*\\*${escaped}:\\*\\*[ \\t]*(.+)`, 'im');
  const boldMatch = content.match(boldPattern);
  if (boldMatch)
    return { value: boldMatch[1].trim(), at: boldMatch.index ?? 0 };
  // Plain line-start format: FieldName: value
  const plainPattern = new RegExp(`^${escaped}:[ \\t]*(.+)`, 'im');
  const plainMatch = content.match(plainPattern);
  if (plainMatch)
    return { value: plainMatch[1].trim(), at: plainMatch.index ?? 0 };
  // Pipe-table format: | FieldName | value |
  // (Separator rows such as `| --- | --- |` are excluded.)
  const hit = locateFieldRow(content, fieldName);
  if (hit)
    return { value: hit.rawValue.trim(), at: hit.valueStart };
  return null;
}

/**
 * Single owner of the #1760 STATE.md field-extraction fallback chain: "read
 * field F, preferring the YAML frontmatter scalar, falling back to the body
 * field." Added for #3187 (epic #3180, ADR-3180 §7.7) to collapse three
 * independent re-derivations of this chain — `src/smart-entry.cts`'s
 * `fmScalar` closure, and `src/state.cts`'s `cmdStateSnapshot` and
 * `cmdStatePrune` — onto one function, per ADR-3180 Decision 1 ("keep N
 * copies with a parity test" is rejected: a parity test proves today's
 * agreement, not that copy N+1 won't happen).
 *
 * Takes ALREADY-PARSED `fm` and `body` rather than raw STATE.md content: the
 * heaviest caller, `cmdStateSnapshot`, reads roughly ten fields off one parse
 * and must not re-parse frontmatter per field.
 *
 * `stateExtractField` (above) is deliberately left untouched — it has 20
 * direct callers and a CRITICAL blast radius (ADR-3180 §7.7's Rejected #1) —
 * so this function is additive: it calls `stateExtractField` rather than
 * replacing it or changing its signature.
 *
 * Fallback ladder (unchanged from every prior copy this replaces):
 *   1. `fm[fmKey]` is a non-empty (post-`.trim()`) string → that trimmed
 *      string (except on `current_phase`, where YAML Core Schema null
 *      spellings `null`/`Null`/`NULL`/`~` — bare or quoted, since
 *      `extractFrontmatter` decodes scalars under `FAILSAFE_SCHEMA` — count as
 *      absent via `frontmatter.cts`'s `isYamlNullScalar`, shared with
 *      `classifyMilestoneScalar`, #7010).
 *   2. `fm[fmKey]` is a `number` or `boolean` → `String(fm[fmKey])`, so `0`
 *      and `false` are VALUES, not absence.
 *   3. Anything else (`null`, `undefined`, an object, an array, or an
 *      empty/whitespace-only string) → fall through to
 *      `stateExtractField(body, bodyField)`.
 *
 * `fmKey === null` skips steps 1–2 outright: for a caller whose chain has no
 * frontmatter side for this particular field (e.g. `state.cts`'s body-only
 * `Last Activity` / `Last activity` case-variant pair, which sits inside a
 * function that DOES own a ladder for its other fields, so per this phase's
 * function-scoped guard it must still route through this owner).
 * `bodyField === null` skips step 3: for a caller whose "no frontmatter
 * value" case falls through to an already-computed value instead of a fresh
 * extractor call (e.g. `cmdStateSnapshot`'s `last_activity`, which falls to
 * its already-parsed prose date rather than re-extracting the body).
 *
 * `scope` reports whether the chain ran over inputs it could actually
 * consult (ADR-3180 Decision 2/§7.7 — mirrors `scanPhasePlans`'s
 * scope-carrying result in `plan-scan.cts`; see `planning-scope.cjs`). This
 * function's own ladder always runs to completion on whatever `fm`/`body` it
 * is given, INCLUDING when the answer is `null` — a genuinely absent field is
 * a real answer, not a failure to look (§7.7 behavior table row 4). So
 * `scope` defaults to `SCOPE.COMPLETE` and is only ever something else when
 * the CALLER passes `opts.scope`, because only the caller knows whether an
 * input it handed in was itself degraded — e.g. `fm` came back `{}` from an
 * unterminated frontmatter fence (`extractFrontmatter` swallows that parse
 * failure), or `body` is an unscoped whole-document fallback because a
 * required `## Current Position` section was not found (#2956). This
 * function never invents a new `SCOPE` member — the enum is frozen at
 * COMPLETE/TRUNCATED/UNSCOPED/UNREADABLE (`planning-scope.cjs`).
 *
 * #1760 is the fallback chain's origin.
 */
export function stateFieldValue(
  fm: Record<string, unknown>,
  body: string,
  fmKey: string | null,
  bodyField: string | null,
  opts?: { scope?: Scope },
): { value: string | null; scope: Scope } {
  const v = fmKey === null ? undefined : fm[fmKey];
  const trimmed = typeof v === 'string' ? v.trim() : '';
  let value: string | null;
  if (trimmed && !(fmKey === 'current_phase' && frontmatterModule.isYamlNullScalar(trimmed))) {
    value = trimmed;
  } else if (typeof v === 'number' || typeof v === 'boolean') {
    value = String(v);
  } else {
    value = bodyField === null ? null : stateExtractField(body, bodyField);
  }
  return { value, scope: opts?.scope ?? SCOPE.COMPLETE };
}

/**
 * Match the "Current Position" section body from a STATE.md body. #2956: this
 * is the Phase analogue of state.cts's matchSessionSection. `Phase` canonically
 * lives under `## Current Position` (gsd-core/templates/state.md), so — like
 * Stopped At / Paused At under `## Session` — it must be extracted from THAT
 * section, not from the first `Phase:` / `**Phase:**` line anywhere in the
 * body. Without the scope, a historical `Phase:` line in an archive section
 * silently shadows the real one on every read/write, and because callers use
 * this for routing (state.cts's current_phase) and for drift detection
 * (gsd-tools.cjs's `drift-guard phase-status` CLI seam), a stale match either
 * routes work to the wrong phase or fabricates a drift finding.
 *
 * Level-flexible: the canonical template uses an h2 `## Current Position`, the
 * bootstrap template an h3 `### Current Position` (templates/state.md). Both
 * must match — mirroring how matchSessionSection recognises `## Session` and
 * `## Session Continuity`. Exact 'current position' text match (case-
 * insensitive) excludes unrelated headings. Built on the `collectSection`
 * seam, so it inherits that seam's CRLF tolerance (#2444 fix).
 *
 * This is the single owner of the scope — state.cts's private
 * `matchCurrentPositionSection` delegates here rather than duplicating the
 * logic, so the two consumers cannot drift apart.
 *
 * Returns the section body, or null (caller falls back to full-body search).
 */
export function stateCurrentPositionSlice(body: string): string | null {
  return stateCurrentPositionSection(body)?.body ?? null;
}

/** A heading that opens Current Position, for the readers and the writers alike: the first one wins. */
export function isCurrentPositionHeading(h: HeadingToken): boolean {
  return (h.level === 2 || h.level === 3) && h.text.trim().replace(/\s+/g, ' ').toLowerCase() === 'current position';
}

/** The Current Position section with its place in `body`. */
export function stateCurrentPositionSection(body: string): ReturnType<typeof collectSection> {
  return collectSection(body, isCurrentPositionHeading, { levelBounded: true });
}

/**
 * Join a matched `**Field:**`/`Field:` label prefix to its new value, inserting a
 * single space when the prefix does not already end in same-line whitespace.
 *
 * On an empty field the same-line `[ \t]*` gap (below) captures nothing, so the
 * bare `prefix + value` would glue the value to the label (`**Status:**value`);
 * this inserts the missing separator. A non-empty field whose label-to-value
 * separator is ordinary space/tab keeps that separator in the prefix, so `[ \t]$`
 * is true and the output stays byte-identical to prior behaviour. The one
 * exception is a non-empty field written with NO separator at all (a hand-edited
 * `**Status:**value`): the narrowed gap captures nothing, `[ \t]$` is false, and a
 * single space is inserted — an intentional normalization, not byte-identical, and
 * with no GSD-template trigger. An empty new value inserts no separator, avoiding a
 * dangling trailing space. See #4010.
 */
function joinFieldReplacement(prefix: string, newValue: string): string {
  const value = `${newValue}`;
  const needsSeparator = value.length > 0 && !/[ \t]$/.test(prefix);
  return `${prefix}${needsSeparator ? ' ' : ''}${value}`;
}

/**
 * The place `stateReplaceField` writes `fieldName`: the first bold line, else
 * the first plain line, else the first table row. `at` is an offset on that line.
 */
export function stateFieldWriteTarget(content: string, fieldName: string) {
  const parsed = parsePlanningDoc(content, 'STATE.md');
  if (parsed.ok) {
    for (const node of parsed.value.nodes) {
      if (node.kind !== 'boldField' || node.label.toLowerCase() !== fieldName.toLowerCase()) continue;
      return { kind: 'bold' as const, at: node.labelSpan.start, field: node, source: parsed.value.source };
    }
  }
  const plain = new RegExp(`^${escapeRegex(fieldName)}:[ \\t]*`, 'im').exec(content);
  if (plain) return { kind: 'plain' as const, at: plain.index };
  const row = locateFieldRow(content, fieldName);
  return row ? { kind: 'table' as const, at: row.valueStart, row } : null;
}

export function stateReplaceField(content: string, fieldName: string, newValue: string): string | null {
  const escaped = escapeRegex(fieldName);
  // Bold inline format: **FieldName:** value
  //
  // #5007 (Phase 6 / ADR-4910 amendment): migrated off the hand-rolled
  // `^([ \t]*\*\*${escaped}:\*\*[ \t]*)(.*)$` regex (which, per #4010/#4243
  // below, already existed to fix real same-line-confinement and mid-prose
  // data-loss bugs) onto `parsePlanningDoc` for LOCATING the field — same-
  // line confinement AND fence/frontmatter exclusion (parseBoldFieldLine
  // never matches inside a fenced block or frontmatter, which the removed
  // regex could not tell apart from prose) — so this migration keeps
  // #4010/#4243's fix and extends it, rather than replacing it with a
  // weaker check.
  //
  // This does NOT go through the seam's `setFieldValue`/`serialize` write
  // path. An earlier version of this migration did, via a since-removed
  // `setFieldValue({ allowSeparator: true })` option (#5007) — that option
  // spliced the caller's value across the FULL rest-of-line span
  // (`valueSpan.start`..`trailingSpan.end`) to permit a value containing the
  // grammar's ` — ` trailing-separator token (needed here: see the
  // `${currentPhase} — COMPLETE` value below). It was removed after a
  // failing-first reproduction proved it only avoided the write-time
  // refusal: the bytes it writes are correct, but `parseBoldFieldLine`
  // splits on ` — ` unconditionally on every read, with no escaping
  // convention in this grammar to tell "atomic value containing the token"
  // apart from "value plus hand-annotation". So the NEXT fresh
  // `parsePlanningDoc` of that exact text — not the in-memory doc the
  // option's own tests checked — silently re-truncates the value and
  // demotes the rest to `trailingSpan`, with `findField`/`readNode`
  // reporting a confident, wrong `ok: true` and no error. That is exactly
  // the #4917 finding-2 corruption `setFieldValue`'s round-trip check
  // exists to prevent, just moved one parse cycle downstream. This call
  // site never reads STATE.md fields back through `parsePlanningDoc`/
  // `findField` (reads go through `stateExtractField`'s own non-splitting
  // regex, below), so it is safe HERE — but making that a shared, public
  // option on the seam's `setFieldValue` was an attractive nuisance for any
  // future `findField`/`readNode` caller (this same module already serves
  // ROADMAP.md's `Plans`/`Depends on` fields that way). The full-rest-of-
  // line splice is done locally, directly against `content`, instead —
  // `parsePlanningDoc` is used only to locate the field's spans.
  //
  // Two deliberate deviations from a bare findField() call, both
  // PRESERVING this function's own prior contract rather than adopting the
  // seam's stricter defaults:
  //
  //  1. Label lookup here is case-INSENSITIVE (not findField's exact
  //     match), mirroring the removed regex's `i` flag: callers in
  //     state.cts/state-transition.cts pass a fieldName spelling that can
  //     differ only in case from what a given template actually has (the
  //     explicit 'Last Activity' / 'Last activity' fallback-call pairs at
  //     those call sites), so a case-sensitive lookup would silently miss
  //     matches the removed regex used to find.
  //  2. Every write below replaces the FULL rest-of-line span
  //     (`valueSpan.start`..`trailingSpan.end`) UNCONDITIONALLY, not only
  //     when `newValue` contains the grammar's ` — ` separator token,
  //     because `joinFieldReplacement` always discarded the OLD regex's
  //     entire captured tail (`(.*)$` — both what the seam calls
  //     `valueSpan` AND `trailingSpan`) and replaced it wholesale with the
  //     new value. This call site never had a "preserve a hand-written
  //     trailing annotation" contract, so writing anything narrower than
  //     the full rest-of-line span here would be a NEW, untested behavior
  //     this migration must not introduce as a side effect.
  //
  // Matching BOTH bold-placement spellings (`**Label:**` and `**Label**:`,
  // `BOLD_FIELD_RE`) where the removed regex recognized only `**Label:**`
  // is the same, already-precedented widening as the "Depends on"
  // migration (src/phase.cts) — intentional, not scope creep.
  //
  // A parse failure or an absent/case-mismatched label falls through to the
  // plain/pipe-table branches below unchanged — the same silent
  // per-occurrence no-op-on-no-match contract the removed regex had for any
  // input it didn't match. A value containing a line break
  // (`FIELD_LINE_BREAK_RE` — would forge sibling structure on splice, the
  // same hazard `setFieldValue` refuses at #4917/ADR-4910 Decision 2 & 4)
  // is refused by every rung (#4998): the function returns null.
  const target = stateFieldWriteTarget(content, fieldName);
  if (target?.kind === 'bold') {
    const boldField = target.field;
    // Replicates joinFieldReplacement's own `` `${newValue}` `` coercion
    // (a caller may pass a non-string, e.g. a number, at the JS boundary
    // even though the type signature says `string`) before the
    // missing-separator normalization below: insert a single space when
    // the existing label-to-value gap has none, so `**Status:**value`
    // still becomes `**Status:** value` rather than gluing the two
    // together.
    const spacingText = target.source.slice(boldField.labelSpan.end, boldField.valueSpan.start);
    const newValueStr = `${newValue}`;
    const needsSeparator = newValueStr.length > 0 && !/[ \t]$/.test(spacingText);
    const writeValue = `${needsSeparator ? ' ' : ''}${newValueStr}`;
    if (!FIELD_LINE_BREAK_RE.test(writeValue)) {
      return (
        content.slice(0, boldField.valueSpan.start) + writeValue + content.slice(boldField.trailingSpan.end)
      );
    }
  }
  // #4998: the plain and table rungs refuse a line break too. Spliced in, it
  // forges sibling lines exactly as the bold rung's refusal above prevents;
  // falling through to them only moved the forgery one rung down.
  if (FIELD_LINE_BREAK_RE.test(`${newValue}`)) return null;
  // Plain line-start format: FieldName: value (same same-line confinement as above)
  const plainPattern = new RegExp(`(^${escaped}:[ \\t]*)(.*)`, 'im');
  if (plainPattern.test(content)) {
    return content.replace(plainPattern, (_match, prefix: string) => joinFieldReplacement(prefix, newValue));
  }
  // Pipe-table format: | FieldName | value |
  // Preserve the surrounding pipe/whitespace structure; only swap the value cell.
  if (target?.kind === 'table') {
    return content.slice(0, target.row.valueStart) + newValue + content.slice(target.row.valueEnd);
  }
  return null;
}

export function stateReplaceFieldWithFallback(content: string, primary: string, fallback: string | null | undefined, value: string): string {
  let result = stateReplaceField(content, primary, value);
  if (result)
    return result;
  if (fallback) {
    result = stateReplaceField(content, fallback, value);
    if (result)
      return result;
  }
  return content;
}

/**
 * #3374: session-scoped variant of stateReplaceFieldWithFallback for the
 * `## Session` continuity fields. The post-sync harvest (state.cts's
 * matchSessionSection → buildStateFrontmatter) reads these fields ONLY from
 * the session section, so a writer that refreshes one must target the same
 * scope — a whole-body replace lets a decoy `**Stopped at:**` line in an
 * unrelated (e.g. archive) section absorb the refresh while the harvested
 * session value stays stale.
 *
 * Section preference mirrors the reader exactly: the normalized `## Session`
 * block wins over the bootstrap `## Session Continuity` heading when both
 * exist (legacy duplicate files); the continuity heading is only consulted
 * when no canonical `## Session` section exists. `levelBounded` heading
 * matching also excludes `## Session Continuity Archive` (the #2444 scoping).
 *
 * Replace-only (no insertion): returns `content` unchanged when no session
 * section exists or the field is absent from it, so a STATE.md layout without
 * the line keeps its shape and the post-sync preservation pass decides the
 * frontmatter value (see #3374). Lines inside a fenced block are examples and
 * are never the occurrence replaced (#4998, `writeOutsideFences`).
 */
export function stateReplaceFieldInSession(content: string, primary: string, fallback: string | null | undefined, value: string): string {
  const hasCanonicalSession = collectSection(content, isSessionHeading, { levelBounded: true }) !== null;
  const target = hasCanonicalSession ? isSessionHeading : isSessionContinuityHeading;
  // #4998: a fenced example line is never the field written, as the session
  // readers (state.cts sessionFieldScope) never read one.
  return withSection(content, target, (sectionBody) =>
    writeOutsideFences(sectionBody, (visible) => stateReplaceFieldWithFallback(visible, primary, fallback, value)) ?? sectionBody);
}

/**
 * The two session headings, as every session reader and writer recognises
 * them: one grammar (the `collectSection` tokenizer), so a heading the readers
 * take is never one a writer misses. #4998 review: `state record-session`
 * detected the section with its own regex, which rejected `##  Session`, and
 * appended a duplicate section.
 */
export function isSessionHeading(h: HeadingToken): boolean {
  return h.level === 2 && h.text.trim().toLowerCase() === 'session';
}
export function isSessionContinuityHeading(h: HeadingToken): boolean {
  return h.level === 2 && h.text.trim().toLowerCase() === 'session continuity';
}

/** The session section (`## Session`, else `## Session Continuity`) with its place in `body`. */
export function stateSessionSpan(body: string): ReturnType<typeof collectSection> {
  return collectSection(body, isSessionHeading, { levelBounded: true })
    ?? collectSection(body, isSessionContinuityHeading, { levelBounded: true });
}

/**
 * #4998: where the session fields (Stopped At, Paused At) are read from — the
 * session section, else the whole body — with fenced blocks blanked, because
 * `state record-session` writes them outside fences (`writeOutsideFences`).
 * A reader that still took a fenced example would sync it into frontmatter
 * over the field the writer just wrote.
 */
export function sessionFieldScope(body: string): string {
  return maskFencedLines(stateSessionSpan(body)?.body ?? body);
}

export type StateEntryKind = 'decisions' | 'blockers';

const ENTRY_HEADING_RE: Record<StateEntryKind, RegExp> = {
  decisions: /^(?:Decisions|Decisions Made|Accumulated.*Decisions)$/i,
  blockers: /^(?:Blockers|Blockers\/Concerns|Concerns)$/i,
};

/** The headings that hold decisions or blockers, for readers and writers alike. */
export function isStateEntryHeading(kind: StateEntryKind, h: HeadingToken): boolean {
  return (h.level === 2 || h.level === 3) && ENTRY_HEADING_RE[kind].test(h.text);
}

/** Where the readers end such a section: at a level 1-3 heading, or one of its own level or higher. */
function endsStateEntrySection(sectionLevel: number, headingLevel: number): boolean {
  return headingLevel <= Math.max(3, sectionLevel);
}

/** Readers also take `Decisions Made` at any level, as they always have; writers do not. */
function isReadEntryHeading(kind: StateEntryKind, h: HeadingToken): boolean {
  return isStateEntryHeading(kind, h) || (kind === 'decisions' && /^Decisions Made$/i.test(h.text));
}

export interface StateDecision {
  phase: string;
  summary: string;
  rationale: string;
}

export interface StateSectionEntries<T> {
  /** In document order, over every section of the kind. */
  entries: T[];
  /** When nothing was read: the heading of the first section with content that is not a placeholder. */
  unreadable: string | null;
}

/** What `templates/state.md` and the GSD-2 importer put under these headings. */
const SHIPPED_ENTRY_SECTION_TEXTS: ReadonlySet<string> = new Set([
  'Decisions are logged in PROJECT.md Key Decisions table.',
  'Recent decisions affecting current work:',
  '[Phase X]: [Decision summary]',
  '[Phase Y]: [Decision summary]',
  '[Issues that affect future work]',
  'Migrated from GSD-2. Review PROJECT.md for key decisions.',
]);

/** The one list of "nothing here" wordings, for readers and writers. */
export const NOTHING_WORDINGS: ReadonlySet<string> = new Set([
  'none', 'none yet', 'none active', 'n/a', 'nothing', 'no blockers', 'no blockers yet', 'no decisions', 'no decisions yet',
]);

/** A "nothing here" wording, with an optional period and `()`, `_` or `*` around it. By index: linear. */
export function isNothingWording(text: string): boolean {
  let start = 0;
  let end = text.length;
  while (end > start && '()_*.'.includes(text[end - 1])) end--;
  while (start < end && '()_*'.includes(text[start])) start++;
  return NOTHING_WORDINGS.has(text.slice(start, end).toLowerCase());
}

function isEntryPlaceholder(text: string): boolean {
  if (SHIPPED_ENTRY_SECTION_TEXTS.has(text)) return true;
  // A text that is one comment and nothing else.
  if (text.startsWith('<!--') && text.indexOf('-->', 2) === text.length - 3) return true;
  return isNothingWording(text);
}

/**
 * Blanks block comments: a line that starts with `<!--`, through the line that
 * holds the next `-->`. With a heading before that `-->`, or none at all, the
 * mark is text, and so is one inside a line. Linear.
 */
export function blankBlockComments(lines: string[], headings: ReadonlyMap<number, unknown>): string[] {
  for (const [from, to] of blockCommentRanges(lines, headings)) lines.fill('', from, to + 1);
  return lines;
}

/** First and last line of each block comment, as `blankBlockComments` takes them. */
export function blockCommentRanges(lines: string[], headings: ReadonlyMap<number, unknown>): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let close = 0;
  let heading = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/^[ \t]*<!--/.test(lines[i])) continue;
    let end = i;
    if (!lines[i].includes('-->', lines[i].indexOf('<!--') + 2)) {
      close = Math.max(close, i + 1);
      while (close < lines.length && !lines[close].includes('-->')) close++;
      end = close;
    }
    heading = Math.max(heading, i + 1);
    while (heading < lines.length && !headings.has(heading + 1)) heading++;
    if (end >= lines.length || heading <= end) continue;
    ranges.push([i, end]);
    i = end;
  }
  return ranges;
}

// Where a list entry ends. The readers and `removeStateEntries` share these.

/** Any whitespace may follow the mark; `[\s\S]` keeps U+2028 and a lone CR in the entry. */
const STATE_ITEM_RE = /^([ \t]*)[-*+](?:\s+([\s\S]*))?$/;
/** As in CommonMark, only a numbered list that starts at 1 interrupts. */
const STATE_LIST_FROM_ONE_RE = /^[ \t]*0{0,8}1[.)](?:\s|$)/;

/** A thematic break, or a mark of a comment that closes after a heading. `text` is trimmed. */
function isStateEntryBreak(text: string, commentClosesLater: boolean): boolean {
  return text === '-->' || (text === '<!--' && commentClosesLater) || /^([-*_])(?:[ \t]*\1){2,}$/.test(text);
}

/**
 * Whether a line with text goes on the entry above it. `gap`: a blank line stands
 * between them. A placeholder wording that goes on over an indented line is an entry.
 */
function continuesStateEntry(item: { indent: number; gap: boolean; placeholder: boolean }, line: string): boolean {
  const bullet = STATE_ITEM_RE.exec(line);
  if (bullet) return !item.placeholder && bullet[1].length > item.indent;
  const indented = /^[ \t]/.test(line);
  return item.placeholder ? indented && !item.gap : indented || !item.gap;
}

/** The dash between a decision's summary and its rationale. Entry text is trimmed, so a space after it means a rationale follows. */
const RATIONALE_DASH_RE = /\s—\s/;

function readStateSectionEntries<T>(
  body: string,
  kind: StateEntryKind,
  fromItem: (text: string) => T,
  fromRow: (cells: string[]) => T | null,
): StateSectionEntries<T> {
  // Headings come from the raw text, as in the writers. Fences are masked first, so a comment
  // mark in one is text; both keep the line numbers.
  const headings = new Map(tokenizeHeadings(body).map((h) => [h.line, h]));
  const masked = maskFencedLines(body).split('\n');
  const lastClose = masked.map((line) => line.includes('-->')).lastIndexOf(true);
  const visible = blankBlockComments(masked, headings);
  const otherKind: StateEntryKind = kind === 'decisions' ? 'blockers' : 'decisions';
  const entries: T[] = [];
  let unreadable: string | null = null;
  let section: HeadingToken | null = null;
  let other: HeadingToken | null = null;
  let outer: HeadingToken | null = null;
  let item: { indent: number; parts: string[]; gap: boolean; placeholder: boolean } | null = null;
  let table: string[] = [];
  let inTable = false;
  let skipTable = false;
  let hadTable = false;
  // A subheading of `outer` has been passed.
  let under = false;

  const stray = (): void => { unreadable ??= section?.text ?? null; };
  const flush = (): void => {
    if (item !== null) {
      const text = item.parts.map((part) => part.trim()).filter(Boolean).join(' ');
      if (text && !isEntryPlaceholder(text)) entries.push(fromItem(text));
      item = null;
    }
    if (table.length > 0) {
      const parsed = parseMarkdownTable(table.join('\n'));
      if (!parsed.ok) stray();
      else {
        for (const row of parsed.value.rows) {
          const cells = parsed.value.columns.map((c) => (row[c] ?? '').trim()).filter(Boolean);
          if (cells.every((c) => c === '-' || c === '—' || isEntryPlaceholder(c))) continue;
          const entry = fromRow(cells);
          if (entry !== null) entries.push(entry);
          else stray();
        }
      }
      table = [];
    }
  };

  visible.forEach((line, index) => {
    const text = line.trim();
    const heading = headings.get(index + 1);
    if (heading) {
      flush();
      inTable = false;
      if (outer && heading.level <= outer.level) outer = null;
      if (section && (endsStateEntrySection(section.level, heading.level) || isReadEntryHeading(otherKind, heading))) section = null;
      if (other && (endsStateEntrySection(other.level, heading.level) || isReadEntryHeading(kind, heading))) other = null;
      if (!section && isReadEntryHeading(kind, heading)) section = heading;
      if (!other && isReadEntryHeading(otherKind, heading)) other = heading;
      if (outer) under = true;
      // Level-2 `Blockers` takes its subheadings in; so does `Decisions Made`, at any level.
      else if (kind === 'decisions' ? /^Decisions Made$/i.test(heading.text) : heading.level === 2 && /^Blockers$/i.test(heading.text)) {
        outer = heading;
        under = false;
        hadTable = false;
      }
      return;
    }
    // Under a subheading of `outer` that is no decisions or blockers heading.
    const carried = !section && !other && outer !== null;
    const pipe = text.startsWith('|');
    if (pipe && !inTable) {
      // Under a subheading, `Decisions Made` reads a table only as the section's first.
      skipTable = kind === 'decisions' && hadTable && under && (carried || section === outer);
      hadTable = true;
    }
    inTable = pipe;
    // Carried content never counts as unreadable: `section` is null there.
    if (!section && !carried) return;
    if (pipe) {
      if (item !== null) flush();
      if (!skipTable) table.push(text);
      return;
    }
    if (table.length > 0) flush();
    if (carried && kind === 'decisions') return;
    if (!text) {
      // A blank line: only an indented line can still continue the entry.
      if (item !== null) item.gap = true;
      return;
    }
    if (isStateEntryBreak(text, index < lastClose)) {
      flush();
      return;
    }
    if (STATE_LIST_FROM_ONE_RE.test(line)) {
      flush();
      stray();
      return;
    }
    const bullet = STATE_ITEM_RE.exec(line);
    if (item && continuesStateEntry(item, line)) {
      item.parts.push(bullet ? bullet[2] ?? '' : text);
      item.gap = false;
      item.placeholder = false;
    } else if (bullet) {
      flush();
      const first = bullet[2] ?? '';
      item = { indent: bullet[1].length, parts: [first], gap: false, placeholder: isEntryPlaceholder(first.trim()) };
    } else {
      flush();
      if (!isEntryPlaceholder(text)) stray();
    }
  });
  flush();

  return { entries, unreadable: entries.length === 0 ? unreadable : null };
}

/** A leading `[Phase N]:`, found by index: a pattern for it backtracks over long runs. */
function splitPhaseLabel(text: string): { phase: string; rest: string } {
  const close = /^\[Phase\s/i.test(text) ? text.indexOf(']') : -1;
  const after = close === -1 ? '' : text.slice(close + 1).trimStart();
  if (!after.startsWith(':')) return { phase: '', rest: text };
  return { phase: text.slice('[Phase'.length, close).trim(), rest: after.slice(1).trimStart() };
}

/** `- [Phase N]: summary — rationale` bullets (label and rationale optional) and three-column table rows. */
export function readStateDecisions(body: string): StateSectionEntries<StateDecision> {
  return readStateSectionEntries<StateDecision>(body, 'decisions', (text) => {
    const { phase, rest } = splitPhaseLabel(text);
    const dash = RATIONALE_DASH_RE.exec(rest);
    return {
      phase,
      summary: (dash ? rest.slice(0, dash.index) : rest).trim(),
      rationale: dash ? rest.slice(dash.index + dash[0].length).trim() : '',
    };
  }, (cells) => (cells.length >= 3 ? { phase: cells[0], summary: cells[1], rationale: cells[2] } : null));
}

export function readStateBlockers(body: string): StateSectionEntries<string> {
  return readStateSectionEntries<string>(body, 'blockers', (text) => text, () => null);
}

/**
 * #4186: the DECLARED raw-status vocabulary `normalizeStateStatus` recognizes.
 * Keys are whole-field values, compared against the caller's input after
 * lowercasing, trimming, and collapsing internal whitespace runs to single
 * spaces — so case and whitespace variants the vocabulary documents
 * (`EXECUTING PHASE 5`, `  Paused  `, `In   progress`) keep normalizing.
 * Values are members of `STATUS_LIFECYCLE_ENUM` (`src/state-md-schema.cts`)
 * — the set the normalizer maps recognized input ONTO.
 *
 * The mapping preserves the PRE-#4186 branch ORDER's observable artifacts for
 * every value the old substring chain recognized: `Planning complete` →
 * `planning` (the `planning` branch outranked `complete`) and
 * `Phase complete — ready for verification` → `verifying` (`verif` outranked
 * `complete`; pinned by tests/state.test.cjs's advance-plan case-5 comment).
 *
 * Everything else — prose that merely CONTAINS a status word — falls through
 * to the caller's raw value (the recorded lenient fallback, #3873 phase-3
 * row 26). A token guessed from a substring inside a sentence is worse than
 * a visible paragraph: the paragraph is visibly prose, the wrong token is
 * not (a `.planning/` path in Italian prose silently produced
 * `status: planning`; `verificata` produced `verifying`; `completezza`
 * produced `completed`).
 */
export const STATUS_EXACT_TOKENS: Readonly<Record<string, string>> = Object.freeze({
  paused: 'paused',
  stopped: 'paused',
  executing: 'executing',
  'in progress': 'executing',
  // #7130: planned, no plan started yet. A phase with work begun is written `Executing Phase N` or `In progress`.
  'ready to execute': 'planned',
  planned: 'planned',
  planning: 'planning',
  'ready to plan': 'planning',
  'planning complete': 'planning',
  discussing: 'discussing',
  verifying: 'verifying',
  completed: 'completed',
  done: 'completed',
  complete: 'completed',
  'phase complete': 'completed',
  // advance-plan's phase-complete write (state-transition.cts:1812) — maps
  // to `verifying`, preserving the pre-#4186 branch order where `verif`
  // outranked `complete`.
  'phase complete — ready for verification': 'verifying',
  'all phases complete': 'completed',
  // Legacy bare terminal form. ADR-2207/#2204 removed it from every WRITER
  // (phase verbs write `All phases complete`; milestone close writes
  // `<version> milestone complete`) — kept here as READER recognition so a
  // legacy STATE.md still normalizes, exactly the way KNOWN_TEMPLATE_DEFAULTS
  // keeps the other legacy Status strings.
  'milestone complete': 'completed',
  // #6176: the terminal ARCHIVED state (ADR-2207 lifecycle). `milestoneCompleteCore`
  // writes it to `## Current Position`'s `Status:` after `<version> milestone
  // complete`; without an entry it passed through verbatim, so smart-entry
  // read it as `unknown` and the statusline showed its first word.
  'awaiting next milestone': 'completed',
  unknown: 'unknown',
} as const);

/**
 * #7461: the statuses the phase commands write, the whole value, for every id
 * shape. Both lists below take them from here.
 */
const PHASE_STATUS_SHAPES: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  // begin-phase / planned transitions write `Executing Phase ${N}`.
  [/^executing phase\s+\S+$/, 'executing'],
  [/^planning phase\s+\S+$/, 'planning'],
  [/^verifying phase\s+\S+$/, 'verifying'],
  // phase-complete verbs write `Phase ${N} complete` (state.cts) — the exact
  // shape the #3578 demote guard then re-checks against the disk counters.
  [/^phase\s+\S+\s+complete$/, 'completed'],
] as const);

/**
 * #4186: ANCHORED patterns for handler-written raw statuses whose text
 * carries a variable component (a phase number, a milestone version, a
 * #1070 completion glyph). Each pattern is matched against the same
 * normalized key as `STATUS_EXACT_TOKENS` (lowercased, trimmed,
 * whitespace-collapsed) and must match the WHOLE value — never a substring —
 * mirroring how `KNOWN_STATUS_PATTERNS` anchors its template-default checks.
 * `Executing Phase 5 — final stretch` (executor-appended prose) matches
 * NOTHING and passes through verbatim, the same discipline #1070 applies to
 * "Complete but needs manual QA".
 */
export const STATUS_ANCHORED_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  ...PHASE_STATUS_SHAPES,
  // milestoneCompleteCore writes `${version} milestone complete` (terminal,
  // ADR-2207); the version label is a single token (milestone.cts's charset
  // validation admits letters, digits, '.', '-', '_').
  [/^\S+\s+milestone complete$/, 'completed'],
  // #1070: LLM executors may write "Complete ✓" or bare "Complete" when
  // finishing a phase.
  [/^complete\s*[✓✔✅☑]?$/, 'completed'],
] as const);

/** The vocabulary's lookup key: lowercased, trimmed, whitespace runs collapsed. */
export function statusKey(status: string): string {
  return status.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Normalize a raw `Status` body-field value to the canonical status token.
 *
 * #4186: recognition is ANCHORED — the whole field value (lowercased,
 * trimmed, whitespace-collapsed) must be a member of the declared vocabulary
 * (`STATUS_EXACT_TOKENS` / `STATUS_ANCHORED_PATTERNS` above). The pre-#4186
 * implementation ran a first-match-wins chain of SUBSTRING tests over the
 * free-prose field, so any prose merely CONTAINING a trigger word was
 * silently rewritten to a credible wrong token: a `.planning/...` path
 * mentioned in a non-English status line landed on `planning` (the trigger
 * word lives in the directory name and outranked the `verif`/`complete`
 * branches), Italian `verifica*` landed on `verifying`, `completezza` and
 * `fasi complete` landed on `completed`. The lenient FALLBACK is unchanged
 * and recorded (#3873 phase-3 row 26): an unrecognized value passes through
 * verbatim — visible prose, never a guessed token.
 *
 * `pausedAt` keeps its documented force (issue #4186: intended behavior): a
 * truthy value yields `paused` regardless of the prose.
 */
export function normalizeStateStatus(status: string | null | undefined, pausedAt: unknown): string {
  if (pausedAt) return 'paused';
  if (!status) return 'unknown';
  const key = statusKey(status);
  const exact = STATUS_EXACT_TOKENS[key];
  if (exact) return exact;
  for (const [pattern, token] of STATUS_ANCHORED_PATTERNS) {
    if (pattern.test(key)) return token;
  }
  return status;
}

/**
 * ADR-3180 §7.6 rule 4 (#3217): `scope` is the `listMilestonePhaseDirs`-owner
 * discriminator for the phase/plan set these four counts were derived from.
 * A caller that cannot vouch for `scope === SCOPE.COMPLETE` must pass the
 * scope it actually has: an untrusted scope returns `null` (never `0`), like
 * the "no data" case below. `scope` is REQUIRED (no default) so a caller
 * cannot silently opt out of rule 4 by omission.
 *
 * ADR-4629 §8.5 (#7455): every phase counts equally. `openPhases` is what disk
 * and ROADMAP show about each phase; where they show anything, the percent comes
 * from that alone and `completedPhases` gives no credit (a phase finished and
 * then reopened counts as finished). Where they show nothing, the stored count
 * decides. At most 99 while `completedPhases` is below the total or a phase is
 * open. Without phase data the plan fraction is used. Only this composes it.
 */
export function computeProgressPercent(
  completedPlans: number | null,
  totalPlans: number | null,
  completedPhases: number | null,
  totalPhases: number | null,
  scope: Scope,
  openPhases?: OpenPhases
): number | null {
  if (scope !== SCOPE.COMPLETE) return null;
  const hasPlanData = totalPlans !== null && totalPlans > 0 && completedPlans !== null;
  const hasPhaseData = totalPhases !== null && totalPhases > 0 && completedPhases !== null;
  if (!hasPlanData && !hasPhaseData)
    return null;
  // Use nullish coalescing to avoid non-null assertion operators (flow narrowing
  // cannot track through intermediate boolean variables).
  if (!hasPhaseData) return clampPercentFromFraction((completedPlans ?? 0) / (totalPlans ?? 1));
  const done = completedPhases ?? 0;
  const total = totalPhases ?? 1;
  const fractions = openPhases?.openFractions ?? [];
  const finished = openPhases ? openPhases.completed + (openPhases.reopened ?? 0) : 0;
  // With no folder and no counted mark there is no evidence, only the counter.
  const earned = finished + fractions.length > 0
    ? finished + fractions.reduce((sum, f) => sum + Math.min(1, Math.max(0, f)), 0)
    : done;
  const percent = clampPercentFromFraction(earned / total);
  return done < total || fractions.length > 0 ? Math.min(99, percent) : percent;
}

export function shouldPreserveExistingProgress(existingProgress: unknown, derivedProgress: unknown): boolean {
  if (!existingProgress || typeof existingProgress !== 'object')
    return false;
  if (!derivedProgress || typeof derivedProgress !== 'object')
    return false;
  const existing = existingProgress as ProgressRecord;
  const derived = derivedProgress as ProgressRecord;
  // total_phases (#1446) and total_plans (#2440) are intentionally excluded
  // from the ratchet: both must always take the freshly derived value so they
  // can correct in BOTH directions. total_plans legitimately moves up (a new
  // phase adds plans) and down (milestone reorganization removes phases).
  // Ratcheting it freezes stale values. Only completed_phases and
  // completed_plans keep ratchet behaviour — they are monotonic (once a
  // phase/plan is complete, it stays complete).
  return (
    existingProgressExceedsDerived(existing, derived, 'completed_phases') ||
    existingProgressExceedsDerived(existing, derived, 'completed_plans')
  );
}

export function normalizeProgressNumbers(progress: unknown): unknown {
  if (!progress || typeof progress !== 'object')
    return progress;
  const normalized: ProgressRecord = { ...(progress as ProgressRecord) };
  for (const key of ['total_phases', 'completed_phases', 'total_plans', 'completed_plans', 'percent']) {
    const number = toFiniteNumber(normalized[key]);
    if (number !== null)
      normalized[key] = number;
  }
  return normalized;
}

/**
 * KNOWN_TEMPLATE_DEFAULTS — per-field table of string values that were written
 * by a GSD handler (not by an executor / human).  A value that appears in this
 * list is safe to overwrite on the next handler call.  Any other value was
 * authored by the executor and must be preserved (Knuth invariant:
 * handler-owns-transition-between-known-template-defaults).
 *
 * Keys must match the canonical field name as it appears in STATE.md.
 * Comparison is case-insensitive so "None" and "none" both match.
 *
 * For Status, exact strings are supplemented by a pattern list
 * (KNOWN_STATUS_PATTERNS) that matches handler-generated values whose exact
 * text is variable (e.g. "Executing Phase 5").
 */
export const KNOWN_TEMPLATE_DEFAULTS: Record<string, string[]> = {
  'Resume File': ['None'],
  'Status': [
    'Ready to execute',
    'Phase complete — ready for verification',
    'Ready to plan',
    'Defining requirements',
    'Planning complete',
    // Legacy / abbreviated handler values present in older STATE.md files
    'Executing',
    'In progress',
    'Planning',
    'Verifying',
    'Completed',
    'Done',
    'Active',
    'Paused',
    'unknown',
  ],
  // Last Activity is a date field; ISO date-only strings (YYYY-MM-DD) are the
  // handler-generated form.  We detect them by shape rather than an exhaustive
  // list because the date changes every day.
  // NOTE: entries here are matched by isStateTemplateDefault using the date regex
  // in addition to exact string equality.
  'Last Activity': [],
  'Last activity': [],
};

/**
 * Regex patterns that match handler-generated Status values whose text includes
 * a variable component (e.g. phase number).  Checked after the KNOWN_TEMPLATE_DEFAULTS
 * exact-match list in isStateTemplateDefault.
 */
export const KNOWN_STATUS_PATTERNS: RegExp[] = [
  /^Executing Phase\s+\d+/i,
  /^Planning Phase\s+\d+/i,
  /^Phase\s+\d+\s+complete/i,
  /^Verifying Phase\s+\d+/i,
  // The same for an id that is not a plain number (`11-01`, `AB-29`, `AUTH`).
  ...PHASE_STATUS_SHAPES.map(([pattern]) => new RegExp(pattern.source, 'i')),
  /^Phase complete/i,
  // #1070: LLM executors (e.g. OpenCode) may write "Complete ✓" or bare "Complete"
  // when finishing a phase.  Only bare terminal markers yield to the next phase's
  // "Ready to execute" during planned-phase.  The pattern is anchored at both ends
  // so that statuses with trailing prose (e.g. "Complete but needs manual QA",
  // "Complete — ready for verification") are NOT matched and are preserved as
  // executor-authored values.  Only exact forms like "Complete", "Complete ✓",
  // "Complete✓", or "Complete ☑ " (trailing whitespace) match.
  /^Complete\s*[✓✔✅☑]?\s*$/i,
];

/**
 * Returns true when the given value is a known template default for the field,
 * meaning a GSD handler wrote it and a subsequent handler may replace it.
 *
 * A value is considered a template default when:
 *   (a) it appears in KNOWN_TEMPLATE_DEFAULTS[field] (exact, case-insensitive), OR
 *   (b) it matches the ISO date-only shape (YYYY-MM-DD) for Last Activity fields
 *       (handlers always write bare dates; executors write narrative prose).
 *
 * @param field  - Canonical field name (case-sensitive key lookup attempted
 *                  first, then case-insensitive fallback).
 * @param value  - The current value extracted from STATE.md.
 * @returns boolean
 */
export function isStateTemplateDefault(field: string, value: unknown): boolean {
  if (value === null || value === undefined) return true; // absent → initial write
  // Narrow to string: callers pass string values extracted from STATE.md.
  const v = (typeof value === 'string' ? value : `${value as boolean | number}`).trim();
  if (v === '') return true; // blank → treat as absent

  // Look up the defaults list, trying exact key first then case-insensitive.
  let defaults: string[] | null | undefined = KNOWN_TEMPLATE_DEFAULTS[field];
  if (!defaults) {
    const fieldLower = field.toLowerCase();
    const matchKey = Object.keys(KNOWN_TEMPLATE_DEFAULTS).find(k => k.toLowerCase() === fieldLower);
    defaults = matchKey ? KNOWN_TEMPLATE_DEFAULTS[matchKey] : null;
  }

  if (defaults && defaults.some(d => d.toLowerCase() === v.toLowerCase())) {
    return true;
  }

  const fieldLower = field.toLowerCase();

  // Status: also check pattern list for variable handler-generated values
  // (e.g. "Executing Phase 5", "Planning Phase 3").
  if (fieldLower === 'status') {
    if (KNOWN_STATUS_PATTERNS.some(p => p.test(v))) return true;
  }

  // Last Activity / Last activity: bare ISO date (YYYY-MM-DD) is handler-generated.
  if (fieldLower === 'last activity') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return true;
  }

  return false;
}

/**
 * Replaces a field in STATE.md content only when the existing value is a known
 * template default (or the field is absent).  If the existing value is
 * executor-authored, the content is returned unchanged.
 *
 * When `newValue` is null or undefined the function is a no-op (returns content).
 *
 * @param content       - Full STATE.md text.
 * @param field         - Field name as it appears in STATE.md.
 * @param knownDefaults - The defaults list to check against (typically
 *                         KNOWN_TEMPLATE_DEFAULTS[field]).
 * @param newValue      - Value to write when replacement is permitted.
 * @returns Updated content (or original if skipped).
 */
export function stateReplaceFieldIfTemplate(content: string, field: string, knownDefaults: string[] | null | undefined, newValue: string | null | undefined): string {
  if (newValue === null || newValue === undefined) return content;
  const existing = stateExtractField(content, field);
  // Inline check: absent/blank → always write; in list → write; else → skip.
  if (existing === null || existing === undefined || existing.trim() === '') {
    return stateReplaceField(content, field, newValue) || content;
  }
  const v = existing.trim();
  const inList = (knownDefaults || []).some(d => d.toLowerCase() === v.toLowerCase());
  const fieldLower = field.toLowerCase();
  // Special-case: Status pattern list for variable handler-generated values.
  const matchesStatusPattern = (fieldLower === 'status') && KNOWN_STATUS_PATTERNS.some(p => p.test(v));
  // Special-case: Last Activity bare ISO date (YYYY-MM-DD) is handler-generated.
  const isDateShape = (fieldLower === 'last activity') && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (inList || matchesStatusPattern || isDateShape) {
    return stateReplaceField(content, field, newValue) || content;
  }
  // Executor-authored — preserve.
  return content;
}

// ----------------------------------------------------------------------------
// Sections a write declares (ADR-4629 §8.6): one resolver, and the operations
// that add or remove entries. Text in, text out.
// ----------------------------------------------------------------------------

/** A body section: a list the readers know, the session record, or a heading by its text. */
export type StateSectionTarget =
  | { readonly kind: 'decisions' | 'blockers' | 'session' }
  | { readonly heading: string; readonly level?: number; readonly within?: string };

/** One resolved section; the offsets are into the text it was resolved on. */
export interface StateSectionSpan {
  /** The heading text as the file has it. */
  readonly heading: string;
  readonly level: number;
  /** The heading line. */
  readonly start: number;
  readonly bodyStart: number;
  /** The heading that ends the section, or the end of the text. */
  readonly end: number;
}

const SECTION_KIND_NAMES = Object.freeze({ decisions: 'Decisions', blockers: 'Blockers/Concerns', session: 'Session' });

export function isStateSectionTarget(target: unknown): target is StateSectionTarget {
  if (typeof target !== 'object' || target === null) return false;
  const t = target as Record<string, unknown>;
  const named = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';
  if (t['kind'] !== undefined) {
    const kind = t['kind'];
    return t['heading'] === undefined && typeof kind === 'string' && Object.prototype.hasOwnProperty.call(SECTION_KIND_NAMES, kind);
  }
  const level = t['level'];
  return named(t['heading'])
    && (level === undefined || (typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 6))
    // No heading stands above level 1, so a section there has no parent.
    && (t['within'] === undefined || (named(t['within']) && level !== 1));
}

/** The name a section goes by in assertions and reports, before its heading is known. */
export function stateSectionName(target: StateSectionTarget): string {
  return 'kind' in target ? SECTION_KIND_NAMES[target.kind] : target.heading;
}

/** The level a `within` parent stands at: one above the section inside it. */
export function stateParentLevel(target: { readonly level?: number }): number {
  return (target.level ?? 3) - 1;
}

type StateHeadings = ReturnType<typeof tokenizeHeadings>;

/** A section name as it is compared: with a parent, a run of whitespace counts as one space. */
function stateNameKey(value: string, collapse: boolean): string {
  return (collapse ? value.trim().replace(/\s+/g, ' ') : value.trim()).toLowerCase();
}

/** The index of the heading `target` names as its `within` parent, or -1. */
function stateParentIndex(headings: StateHeadings, target: StateSectionTarget): number {
  if ('kind' in target || target.within === undefined) return -1;
  const level = stateParentLevel(target);
  const parent = stateNameKey(target.within, true);
  return headings.findIndex((h) => h.level === level && stateNameKey(h.text, true) === parent);
}

/** The section of heading `index`, which ends at the first later heading that `ends` accepts. */
function stateSpanAt(text: string, headings: StateHeadings, index: number, ends: (level: number) => boolean): StateSectionSpan {
  const heading = headings[index];
  const next = headings.slice(index + 1).find((h) => ends(h.level));
  return {
    heading: heading.text,
    level: heading.level,
    start: heading.offset,
    bodyStart: heading.offset + text.split('\n')[heading.line - 1].length + 1,
    end: next ? next.offset : text.length,
  };
}

/** The `within` parent of a target, found as `resolveStateSection` finds it; `null` when it is missing or not named. */
export function resolveStateParent(text: string, target: StateSectionTarget): StateSectionSpan | null {
  const headings = tokenizeHeadings(text);
  const index = stateParentIndex(headings, target);
  return index < 0 ? null : stateSpanAt(text, headings, index, (level) => level <= headings[index].level);
}

/**
 * The one rule for where a declared section is. A list section (`kind`) ends at
 * the next heading of level 1-3 or of its own level, as the readers end it. A
 * heading named by text, and the session section (which its writer treats so),
 * end at the next heading of the same or a higher level.
 */
export function resolveStateSection(text: string, target: StateSectionTarget): StateSectionSpan | null {
  if (!isStateSectionTarget(target)) return null;
  const headings = tokenizeHeadings(text);
  let index = -1;
  if ('kind' in target) {
    const kind = target.kind;
    if (kind === 'session') {
      index = headings.findIndex(isSessionHeading);
      if (index < 0) index = headings.findIndex(isSessionContinuityHeading);
    } else {
      index = headings.findIndex((h) => isStateEntryHeading(kind, h));
    }
  } else {
    const within = target.within;
    const name = (value: string): string => stateNameKey(value, within !== undefined);
    let from = 0;
    let to = headings.length;
    if (within !== undefined) {
      const parent = stateParentIndex(headings, target);
      if (parent < 0) return null;
      from = parent + 1;
      const after = headings.findIndex((h, i) => i > parent && h.level <= headings[parent].level);
      if (after >= 0) to = after;
    }
    index = headings.findIndex((h, i) => i >= from && i < to
      && name(h.text) === name(target.heading) && (target.level === undefined || h.level === target.level));
  }
  if (index < 0) return null;
  const heading = headings[index];
  const listSection = 'kind' in target && target.kind !== 'session';
  return stateSpanAt(text, headings, index, (level) => (
    listSection ? endsStateEntrySection(heading.level, level) : level <= heading.level
  ));
}

const STATE_LIST_ITEM_OR_TABLE_ROW_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s|\|)/;

/**
 * `body` without the placeholder lines an entry takes the place of: each a
 * "nothing here" wording (`isNothingWording`) that is a paragraph of its own,
 * with no list item and no table row before the first child heading. A
 * description paragraph or a comment stays, and so does a wording that answers
 * a line ending in `:` or `?` (one ending in `yet` never answers), one in a
 * code fence, and a child section's placeholder.
 */
export function stripPlaceholderLines(body: string): string {
  const lines = body.split('\n');
  const unfenced = maskFencedLines(body).split('\n');
  const child = unfenced.findIndex((line) => /^ {0,3}#{1,6}\s/.test(line));
  const end = child < 0 ? lines.length : child;
  // What the readers see: a line inside a block comment is no entry and no placeholder.
  const visible = blankBlockComments([...unfenced], new Map(tokenizeHeadings(body).map((h) => [h.line, h])));
  if (visible.slice(0, end).some((line) => STATE_LIST_ITEM_OR_TABLE_ROW_RE.test(line))) return body;
  const blank = (i: number): boolean => i < 0 || i >= end || lines[i].trim() === '';
  // The last line with text above each line.
  let last = '';
  const above = lines.map((line) => {
    const before = last;
    if (line.trim() !== '') last = line.trimEnd();
    return before;
  });
  const answers = (i: number): boolean => !/yet[\s()_*.]*$/i.test(lines[i]) && /[:?][*_]*$/.test(above[i]);
  return lines
    .filter((_, i) => !(i < end && isNothingWording(visible[i].trim()) && blank(i - 1) && blank(i + 1) && !answers(i)))
    .join('\n');
}

/** `content` with a new section holding `entry` at its end. */
export function scaffoldStateListSection(content: string, heading: string, entry: string): string {
  return content.trimEnd() + '\n' + ['', heading, '', entry, ''].join('\n');
}

export type StateSectionOperation =
  | {
      readonly op: 'append-entry';
      readonly target: StateSectionTarget;
      readonly entry: string;
      /** Add the section (inside `within`, the subsection) when the file has none. */
      readonly create?: boolean;
      /** Leave the file as it is when the section already holds the entry's line. */
      readonly ifPresent?: 'skip';
    }
  | { readonly op: 'remove-entries'; readonly target: StateSectionTarget; readonly containing: string }
  | {
      readonly op: 'insert-table-row';
      readonly target: StateSectionTarget;
      readonly columns: ReadonlyArray<string>;
      readonly cells: ReadonlyArray<string>;
      /** The line above a table that is added to an existing section. */
      readonly title?: string;
      readonly create?: boolean;
    };

export interface StateSectionOperationResult {
  content: string;
  /** The heading of the section that was changed, as the file has it. */
  updated: string[];
  /** What was asked for and left alone. */
  skipped: Array<{ field: string; reason: string }>;
  data: Record<string, unknown>;
  /** The lines the caller declared, and the one of them that speaks for all. */
  entry?: { lines: string[]; by: string };
  /** The addition stands inside a code fence that is never closed, so no reader sees it. */
  unreadable?: boolean;
}

/** The body of a document, and where it starts in the document. */
function stateBodyOf(content: string): { body: string; base: number } {
  const body = frontmatterModule.stripFrontmatter(content);
  return { body, base: content.length - body.length };
}

/**
 * The part of `content` a span's entries live in: from the line after the
 * heading, without the line break before the heading that follows.
 */
function stateSectionBounds(content: string, body: string, base: number, span: StateSectionSpan): { from: number; to: number } {
  return { from: base + span.bodyStart, to: span.end < body.length ? base + span.end - 1 : content.length };
}

/** True when `offset` of the document lies in a code fence that is never closed. */
function insideUnclosedFence(content: string, offset: number): boolean {
  const { body, base } = stateBodyOf(content);
  const line = body.slice(0, Math.max(0, offset - base)).split('\n').length - 1;
  return markdownFencedBlocks(body.split('\n')).some((b) => b.closeLineIdx === -1 && line >= b.openLineIdx);
}

/** `content` changed by an addition that ends at `insertedUpTo`. */
function stateAddition(
  content: string,
  target: StateSectionTarget,
  insertedUpTo: number,
  lines: string[],
  by: string,
  data: Record<string, unknown> = {},
): StateSectionOperationResult {
  const span = resolveStateSection(stateBodyOf(content).body, target);
  return {
    content,
    updated: span ? [span.heading] : [],
    skipped: [],
    data,
    entry: { lines, by },
    ...(insideUnclosedFence(content, insertedUpTo) ? { unreadable: true } : {}),
  };
}

function stateNothingDone(content: string, field: string, reason: string, data: Record<string, unknown> = {}): StateSectionOperationResult {
  return { content, updated: [], skipped: [{ field, reason }], data };
}

/** The heading a missing list section is created with. */
const SECTION_KIND_SCAFFOLDS = Object.freeze({ decisions: '## Decisions', blockers: '### Blockers', session: '## Session' });

/** What a new section holds: its text as it is written, and the lines an operation reports as added. */
interface StateNewSectionText {
  readonly written: string;
  readonly lines: string[];
  readonly by: string;
}

/** A missing section added at the end of the document, under `headings`. */
function addStateSectionAtEnd(
  content: string,
  target: StateSectionTarget,
  headings: string,
  { written, lines, by }: StateNewSectionText,
  data: Record<string, unknown> = { created: true },
): StateSectionOperationResult {
  const next = scaffoldStateListSection(content, headings, written);
  return stateAddition(next, target, next.length - 2, lines, by, data);
}

/**
 * The one rule for where a missing section named by its heading is created: at
 * the end of its `within` parent, which is created too when it is missing, or at
 * the end of the document. With no level given it stands one below the parent,
 * or at level 2 without one.
 */
function addStateNamedSection(
  content: string,
  target: Extract<StateSectionTarget, { readonly heading: string }>,
  text: StateNewSectionText,
): StateSectionOperationResult {
  if (target.within === undefined) {
    return addStateSectionAtEnd(content, target, `${'#'.repeat(target.level ?? 2)} ${target.heading}`, text);
  }
  const parentLevel = stateParentLevel(target);
  const heading = `${'#'.repeat(parentLevel + 1)} ${target.heading}`;
  const { body, base } = stateBodyOf(content);
  const parent = resolveStateParent(body, target);
  if (parent === null) {
    return addStateSectionAtEnd(content, target, `${'#'.repeat(parentLevel)} ${target.within}\n\n${heading}`, text,
      { created: true, subsectionCreated: true });
  }
  const { from, to } = stateSectionBounds(content, body, base, parent);
  const kept = content.slice(from, to).trimEnd();
  const above = content.slice(0, from);
  // The parent heading can be the last line of a file that has no final line break.
  const start = above.endsWith('\n') ? above : `${above}\n`;
  const head = `${start}${kept ? `${kept}\n\n` : ''}${heading}\n\n${text.written}`;
  return stateAddition(`${head}\n${content.slice(to)}`, target, head.length - 1, text.lines, text.by, { subsectionCreated: true });
}

/** Add one entry at the end of its section, taking the place of the placeholder lines there. */
export function appendStateEntry(
  content: string,
  change: Extract<StateSectionOperation, { op: 'append-entry' }>,
): StateSectionOperationResult {
  const { target, entry } = change;
  const lines = entry.split(/\r?\n/);
  const name = stateSectionName(target);
  const { body, base } = stateBodyOf(content);
  const span = resolveStateSection(body, target);
  if (span) {
    const { from, to } = stateSectionBounds(content, body, base, span);
    const section = content.slice(from, to);
    if (change.ifPresent === 'skip' && section.split('\n').some((line) => line.trim() === entry.trim())) {
      return stateNothingDone(content, name, 'duplicate');
    }
    const head = content.slice(0, from) + stripPlaceholderLines(section).trimEnd() + '\n' + entry;
    return stateAddition(`${head}\n${content.slice(to)}`, target, head.length - 1, lines, lines[0]);
  }
  if (!change.create || !isStateSectionTarget(target)) return stateNothingDone(content, name, 'no_section');
  const text = { written: entry, lines, by: lines[0] };
  return 'kind' in target
    ? addStateSectionAtEnd(content, target, SECTION_KIND_SCAFFOLDS[target.kind], text)
    : addStateNamedSection(content, target, text);
}

const STATE_BULLET_RE = /^([ \t]*)[-*+](?:\s|$)/;
const STATE_THEMATIC_BREAK_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** True when a section's visible lines still hold a list entry or a table row. */
function holdsStateEntry(visible: string[]): boolean {
  let rows = false;
  return visible.some((line, i) => {
    const text = line.trim();
    if (!text.startsWith('|')) rows = false;
    else if (rows) return true;
    else rows = i > 0 && visible[i - 1].trim().startsWith('|') && isDelimiterRow(splitTableRow(text));
    return (STATE_BULLET_RE.test(line) && !STATE_THEMATIC_BREAK_RE.test(line)) || /^[ \t]*\d+[.)]\s/.test(line);
  });
}

const STATE_COMMENT_OPEN_RE = /^[ \t]*<!--/;

/**
 * The line after the entry that starts at `start`: where the readers end it, plus
 * a unit of `closingLine` that opens indented under it, through its closing line;
 * one at or left of the entry's indent ends it. For the entry that is removed
 * (`removed`), a block quote there and a comment that never closes end it too,
 * and stay.
 */
function stateEntryEnd(
  lines: string[],
  visible: string[],
  headings: ReadonlyMap<number, unknown>,
  closingLine: ReadonlyMap<number, number>,
  lastClose: number,
  start: number,
  removed = false,
  lastRawClose = -1,
): number {
  const opening = STATE_ITEM_RE.exec(visible[start]);
  const indent = opening ? opening[1].length : 0;
  const item = { indent, gap: false, placeholder: isEntryPlaceholder((opening?.[2] ?? '').trim()) };
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const close = closingLine.get(i);
    const indented = lines[i].length - lines[i].trimStart().length > indent;
    if (close !== undefined) {
      if (!indented) break;
      end = close + 1;
      i = close;
      item.gap = true;
      continue;
    }
    const text = visible[i].trim();
    if (headings.has(i + 1) || text.startsWith('|')) break;
    if (removed && text.startsWith('>') && !indented) break;
    // A mark the readers take for text: under the entry, with nothing that
    // closes it further down, it is the entry's; otherwise it stays.
    if (removed && STATE_COMMENT_OPEN_RE.test(visible[i]) && !(indented && i >= lastRawClose)) break;
    if (text === '') {
      item.gap = true;
      continue;
    }
    if (isStateEntryBreak(text, i < lastClose) || STATE_LIST_FROM_ONE_RE.test(visible[i])
      || !continuesStateEntry(item, visible[i])) break;
    item.gap = false;
    item.placeholder = false;
    end = i + 1;
  }
  return end;
}

/**
 * Remove each list entry whose first line holds the text after its bullet, as far
 * as the readers take the entry to run. A bullet in front of the text is dropped.
 * A section left without entries gets one `None`.
 */
export function removeStateEntries(
  content: string,
  change: Extract<StateSectionOperation, { op: 'remove-entries' }>,
): StateSectionOperationResult {
  const name = stateSectionName(change.target);
  const { body, base } = stateBodyOf(content);
  const span = resolveStateSection(body, change.target);
  if (!span) return stateNothingDone(content, name, 'no_section', { sectionFound: false, matched: false });
  const { from, to } = stateSectionBounds(content, body, base, span);
  const section = content.slice(from, to);
  const visibleOf = (text: string): string[] =>
    blankBlockComments(maskFencedLines(text).split('\n'), new Map(tokenizeHeadings(text).map((h) => [h.line, h])));
  const lines = section.split('\n');
  const visible = visibleOf(section);
  const pasted = STATE_BULLET_RE.exec(change.containing);
  const needle = (pasted ? change.containing.slice(pasted[0].length).trim() : change.containing).toLowerCase();
  const headings = new Map(tokenizeHeadings(section).map((h) => [h.line, h]));
  // An entry that stays runs as the readers have it, fences and all, so no line
  // under it is taken for an entry of its own; the removed one stops short of
  // what is not its own.
  const fences = new Map(markdownFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1)
    .map((b) => [b.openLineIdx, b.closeLineIdx]));
  // The fences and comments as the readers have them: fences first, then the
  // comments of what is left.
  const units = new Map([...fences, ...blockCommentRanges(maskFencedLines(section).split('\n'), headings)]);
  const closingLines = new Set(units.values());
  const lastRawClose = lines.map((line) => line.includes('-->')).lastIndexOf(true);
  // Found once, not per entry: a list may run to many thousands of lines.
  const lastClose = visible.map((line) => line.includes('-->')).lastIndexOf(true);
  const kept: string[] = [];
  let matched = false;
  for (let i = 0; i < lines.length;) {
    const bullet = STATE_THEMATIC_BREAK_RE.test(visible[i]) ? null : STATE_BULLET_RE.exec(visible[i]);
    if (!bullet) {
      kept.push(lines[i++]);
      continue;
    }
    const match = needle !== '' && lines[i].slice(bullet[0].length).toLowerCase().includes(needle);
    const end = stateEntryEnd(lines, visible, headings, match ? units : fences, lastClose, i, match, lastRawClose);
    if (match) {
      matched = true;
      // What stays directly below must not attach to the entry above: a fence or
      // comment that goes may be all that parts them, and a quote or an unclosed
      // mark is read as its next line. A blank line keeps the two apart.
      if ((kept[kept.length - 1] ?? '').trim() !== '' && (visible[end] ?? '').trim() !== '' && !STATE_ITEM_RE.test(visible[end])
        && (closingLines.has(end - 1) || /^[ \t]*(?:>|<!--)/.test(lines[end]))) kept.push('');
      i = end;
    }
    // Line by line: spreading a long entry into one call overflows the stack.
    while (i < end) kept.push(lines[i++]);
  }
  if (!matched) return stateNothingDone(content, name, 'no_match', { sectionFound: true, matched: false });

  let next = kept.join('\n');
  const left = visibleOf(next);
  if (!holdsStateEntry(left)) {
    const child = left.findIndex((line) => /^ {0,3}#{1,6}\s/.test(line));
    const own = child < 0 ? kept : kept.slice(0, child);
    const rest = child < 0 ? [] : kept.slice(child);
    // Behind a fence that is never closed, a `None` would be a line of its code.
    const open = markdownFencedBlocks(own).some((b) => b.closeLineIdx === -1);
    if (!open && !own.some((line) => isNothingWording(line.trim()) && line.trim() !== '')) {
      const above = own.join('\n').trimEnd();
      next = `${above ? `${above}\n` : ''}\nNone\n${rest.length > 0 ? `\n${rest.join('\n')}` : ''}`;
    }
  }
  return {
    content: content.slice(0, from) + next + content.slice(to),
    updated: [span.heading],
    skipped: [],
    data: { sectionFound: true, matched: true },
  };
}

/** Add one row to the section's table of these columns, or add the table. */
export function insertStateTableRow(
  content: string,
  change: Extract<StateSectionOperation, { op: 'insert-table-row' }>,
): StateSectionOperationResult {
  const { target, columns, title } = change;
  const row = `| ${change.cells.map((cell) => escapeCell(cell.split(FIELD_LINE_BREAK_RE).join(' '))).join(' | ')} |`;
  const header = `| ${columns.join(' | ')} |`;
  const delimiter = `|${columns.map((column) => '-'.repeat(column.length + 2)).join('|')}|`;
  const { body, base } = stateBodyOf(content);
  const name = stateSectionName(target);
  const span = resolveStateSection(body, target);

  if (!span) {
    if (!change.create || !isStateSectionTarget(target)) return stateNothingDone(content, name, 'no_section');
    const table = [header, delimiter, row];
    const text = { written: table.join('\n'), lines: table, by: row };
    return 'kind' in target
      ? addStateSectionAtEnd(content, target, `## ${name}`, text)
      : addStateNamedSection(content, target, text);
  }

  const from = base + span.bodyStart;
  const section = content.slice(from, base + span.end).trimEnd();
  const eol = /\r\n/.test(section) ? '\r\n' : '\n';
  const lines = section.split(/\r?\n/);
  // This table by its header cells: another table may share the section (#2245).
  const headerIndex = lines.findIndex((line, i) => {
    const next = lines[i + 1]?.trim();
    if (!line.trim().startsWith('|') || line.trim().indexOf('|', 1) === -1 || !next?.startsWith('|')) return false;
    const cells = splitTableRow(line);
    const under = splitTableRow(lines[i + 1]);
    return isDelimiterRow(under) && under.length === cells.length && cells.length === columns.length
      && cells.every((cell, c) => cell.trim().toLowerCase() === columns[c].toLowerCase());
  });
  const spliced = (next: string, endOfRow: number, added: string[]): StateSectionOperationResult => stateAddition(
    content.slice(0, from) + next + content.slice(from + section.length), target, from + endOfRow, added, row,
  );

  if (headerIndex < 0) {
    const added = [...(title === undefined ? [] : [title]), header, delimiter, row];
    const next = [section, ...(title === undefined ? [] : [title, '']), header, delimiter, row, ''].join(eol);
    return spliced(next, next.length - eol.length - 1, added);
  }
  const delimiterIndex = headerIndex + 1;
  // Every `|` line after the delimiter is a row, ragged ones included.
  let last = delimiterIndex;
  while (lines[last + 1]?.trim().startsWith('|')) last++;
  if (last === delimiterIndex) {
    // An empty table: its own "nothing here" line gives way to the row.
    const first = lines.findIndex((line, i) => i > delimiterIndex && line.trim() !== '');
    if (first > 0 && isNothingWording(lines[first].trim())) lines.splice(first, 1);
  }
  lines.splice(last + 1, 0, row);
  return spliced(lines.join(eol), lines.slice(0, last + 2).join(eol).length - 1, [row]);
}

