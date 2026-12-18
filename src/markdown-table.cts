/**
 * Markdown Table Model — canonical GFM table parsing + schema registry seam
 * (ADR-2143, epic #2143). Pure functions, Node built-ins only, string-in/value-out,
 * no I/O. Compiled by tsc to gsd-core/bin/lib/markdown-table.cjs.
 *
 * NOTE: the `Result<T>` here is the ADR-2143 §5 parse-result shape {ok,value|reason},
 * now defined once in `./write-set.cjs` (the shared fail-loud + write-set seam) and
 * re-exported here so existing importers of `Result` from this module keep working
 * unchanged — deliberately distinct from command-routing-hub's dispatch `Result`
 * {ok,data|kind}; the two never mix (different modules).
 */

import { collectSection, collectSections, replaceSection, tokenizeHeadings, headingSliceRange, editHeadingSlice } from './markdown-sectionizer.cjs';
import type { HeadingToken, Section } from './markdown-sectionizer.cjs';
import type { Result } from './write-set.cjs';
import { STATE_MD_ENTRY_MAX_CHARS } from './state-md-schema.cjs';
export type { Result } from './write-set.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

/** A parsed GFM pipe table: header column names + rows addressed by column name. */
export interface MarkdownTable {
  columns: string[];
  rows: Record<string, string>[];
}

/** One recognised header-shape variant of a canonical table kind. */
export interface CanonicalTableVariant {
  label: string;
  columns: string[];
}

// ─── Schema registry ──────────────────────────────────────────────────────────

/**
 * Canonical column-header shapes for every GFM table GSD parses or generates.
 * Each entry in `TABLE_SCHEMAS[id]` is one accepted variant (exact column names,
 * in order); `matchTableSchema` resolves a parsed header back to `{id, label}`.
 *
 * This registry is the single source of truth — a parity test
 * (tests/markdown-table.test.cjs) asserts every variant's header appears
 * verbatim in the template/workflow file that generates it, so the registry
 * and the templates can never silently drift (ADR-2143 §3 Generative-Fix-
 * Divergence guard).
 */
export const TABLE_SCHEMAS: Record<string, CanonicalTableVariant[]> = {
  RoadmapProgress: [
    { label: 'flat', columns: ['Phase', 'Plans Complete', 'Status', 'Completed'] },
    {
      label: 'milestone-grouped',
      columns: ['Phase', 'Milestone', 'Plans Complete', 'Status', 'Completed'],
    },
  ],
  RequirementsTraceability: [
    { label: 'default', columns: ['Requirement', 'Phase', 'Status'] },
  ],
  QuickTasks: [
    { label: 'no-status', columns: ['#', 'Description', 'Date', 'Commit', 'Directory'] },
    {
      label: 'with-status',
      columns: ['#', 'Description', 'Date', 'Commit', 'Status', 'Directory'],
    },
  ],
  Security: [
    { label: 'trust-boundaries', columns: ['Boundary', 'Description', 'Data Crossing'] },
    {
      label: 'threat-register',
      columns: [
        'Threat ID',
        'Category',
        'Component',
        'Severity',
        'Disposition',
        'Mitigation',
        'Status',
      ],
    },
    {
      label: 'accepted-risks',
      columns: ['Risk ID', 'Threat Ref', 'Rationale', 'Accepted By', 'Date'],
    },
    {
      label: 'audit-trail',
      columns: ['Audit Date', 'Threats Total', 'Closed', 'Open', 'Run By'],
    },
  ],
};

/**
 * Resolve a parsed table's header columns to the canonical schema it matches
 * (exact column names, same length, same order), else `null`.
 */
export function matchTableSchema(columns: string[]): { id: string; label: string } | null {
  for (const [id, variants] of Object.entries(TABLE_SCHEMAS)) {
    for (const variant of variants) {
      if (
        variant.columns.length === columns.length
        && variant.columns.every((col, idx) => col === columns[idx])
      ) {
        return { id, label: variant.label };
      }
    }
  }
  return null;
}

// ─── Parsing ──────────────────────────────────────────────────────────────────

/**
 * Split one GFM table row line into trimmed cell strings.
 * Strips one leading and one trailing `|`, splits on unescaped `|`, trims
 * each cell, and unescapes `\\` back to `\` and `\|` back to `|` (the exact
 * reverse of `escapeCell`'s `\`->`\\` then `|`->`\|` order below), so cell
 * values round-trip exactly — including literal backslashes.
 */
export function splitTableRow(line: string): string[] {
  let stripped = line.trim();
  if (stripped.startsWith('|')) stripped = stripped.slice(1);
  if (stripped.endsWith('|')) stripped = stripped.slice(0, -1);
  return stripped.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\([\\|])/g, '$1'));
}

/**
 * True when every delimiter cell matches GFM's `:?-{1,}:?` shape (spaces
 * removed). Exported (alongside `splitTableRow`) so callers that need their
 * own ragged-tolerant header/delimiter detection — e.g. state.cts's
 * `cmdStateRecordMetric` row-append, which must recognize an existing table
 * without requiring every DATA row to also parse cleanly (#2245 Blocker 2) —
 * reuse the exact same header/delimiter-shape check `parseMarkdownTable` uses,
 * instead of re-deriving it and risking divergence.
 */
export function isDelimiterRow(cells: string[]): boolean {
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell.replace(/\s+/g, '')));
}

/**
 * True when `line` can be a table's header row: it starts with `|` and has a second `|` (whitespace around it
 * ignored). The ONE header test: `parseMarkdownTable` takes the first such line as the header, and every reader and
 * writer that locates a table (the Quick Tasks writers `appendQuickTaskRow`, `resetQuickTaskRows`,
 * `migrateQuickTasksTable` and `pruneQuickTaskRows`, the cell and row editors, phase.cts's row lookup) finds the
 * header with it too, so a one-pipe prose line before the table (`| note`, a lone `|`) is prose to all of them
 * (review of #6561). Data rows are a different test: any line starting with `|` continues the table, so a one-pipe
 * line after the header is a ragged row, not the end of the table.
 */
export function isTableHeaderLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.indexOf('|', 1) !== -1;
}

/**
 * Parse the FIRST GFM pipe table found in `sectionText`.
 *
 * Defensive by design: never throws — every malformed shape (no table,
 * missing/misaligned delimiter row, ragged data row) returns a typed
 * `{ok:false, reason}` instead of silently coercing or dropping data
 * (ADR-2143 §3 — ragged rows are errors, not silent).
 *
 * Scope note: GSD planning tables (STATE.md/ROADMAP.md/requirements.md/
 * SECURITY.md) are always fully-piped (leading + trailing `|` on every row)
 * and non-indented — this parser targets THAT shape, not arbitrary
 * CommonMark (which also allows non-piped rows and up to 3 leading spaces).
 */
export function parseMarkdownTable(sectionText: string): Result<MarkdownTable> {
  if (typeof sectionText !== 'string' || sectionText.trim() === '') {
    return { ok: false, reason: 'empty or non-string input' };
  }

  const lines = sectionText.split(/\r?\n/);

  const headerIdx = lines.findIndex(isTableHeaderLine);
  if (headerIdx === -1) {
    return { ok: false, reason: 'no table found' };
  }

  const columns = splitTableRow(lines[headerIdx]);

  const delimiterLine = lines[headerIdx + 1];
  if (delimiterLine === undefined || !delimiterLine.trim().startsWith('|')) {
    return { ok: false, reason: 'missing delimiter row' };
  }
  const delimiterCells = splitTableRow(delimiterLine);
  if (!isDelimiterRow(delimiterCells)) {
    return { ok: false, reason: 'missing delimiter row' };
  }
  if (delimiterCells.length !== columns.length) {
    return { ok: false, reason: 'delimiter/header column count mismatch' };
  }

  const rows: Record<string, string>[] = [];
  let rowNum = 0;
  for (let i = headerIdx + 2; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('|')) break;

    rowNum += 1;
    const cells = splitTableRow(lines[i]);
    if (cells.length !== columns.length) {
      return {
        ok: false,
        reason: `row ${rowNum} has ${cells.length} cells, expected ${columns.length}`,
      };
    }

    const row: Record<string, string> = {};
    columns.forEach((col, idx) => {
      row[col] = cells[idx];
    });
    rows.push(row);
  }

  return { ok: true, value: { columns, rows } };
}

// ─── updateTableCell (ADR-2143 §7 formatting-preserving cell write) ──────────

/** One line of `text`, with its absolute start offset and original EOL length. */
interface LineOffset {
  line: string;
  start: number;
}

/**
 * Split `text` into lines exactly like `.split(/\r?\n/)` (bare `\r` is NOT a
 * line break, matching `parseMarkdownTable`), tracking each line's absolute
 * start offset in `text` so cell ranges can be computed relative to the
 * ORIGINAL string, not the trimmed/relative line.
 */
function splitLinesWithOffsets(text: string): LineOffset[] {
  const result: LineOffset[] = [];
  let start = 0;
  const re = /\r\n|\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    result.push({ line: text.slice(start, m.index), start });
    start = m.index + m[0].length;
  }
  result.push({ line: text.slice(start), start });
  return result;
}

/**
 * Cell range within one row: `text.slice(start, end)` is the RAW cell text
 * (untrimmed, still `\`-escaped) between its two delimiting `|` characters.
 */
interface CellRange {
  start: number;
  end: number;
}

/**
 * Split one GFM table row LINE into raw cell ranges, absolute to the original
 * `text` the line was sliced from (`lineStart` = that line's start offset).
 * Mirrors `splitTableRow`'s trim + strip-leading/trailing-pipe + unescaped-pipe
 * split EXACTLY, but returns character ranges instead of trimmed values, so a
 * caller can splice a replacement into the original string byte-for-byte.
 */
function splitTableRowRanges(line: string, lineStart: number): CellRange[] {
  const leftTrim = /^\s*/.exec(line)![0].length;
  const rightTrim = /\s*$/.exec(line)![0].length;
  let stripped = line.slice(leftTrim, line.length - rightTrim);
  let strippedStart = lineStart + leftTrim;

  if (stripped.startsWith('|')) {
    stripped = stripped.slice(1);
    strippedStart += 1;
  }
  if (stripped.endsWith('|')) {
    stripped = stripped.slice(0, -1);
  }

  const cells: CellRange[] = [];
  const re = /(?<!\\)\|/g;
  let cellStartRel = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    cells.push({ start: strippedStart + cellStartRel, end: strippedStart + m.index });
    cellStartRel = m.index + 1;
  }
  cells.push({ start: strippedStart + cellStartRel, end: strippedStart + stripped.length });
  return cells;
}

/** Unescape one raw (still-`\`-escaped) cell/column-name span exactly like
 * `splitTableRow`: trim, then reverse `\\` -> `\` and `\|` -> `|`. */
function unescapeCellText(raw: string): string {
  return raw.trim().replace(/\\([\\|])/g, '$1');
}

/**
 * Surgically edit ONE table cell while preserving the table's exact byte
 * formatting (ADR-2143 §7). Locates the first GFM table's header + delimiter
 * row in `tableText` (own header/delimiter detection — deliberately does NOT
 * gate on `parseMarkdownTable(tableText).ok`), finds the first DATA row where
 * `match(row, index)` is true, and replaces ONLY that row's `column` cell's
 * raw inner text (the span between its two delimiting `|` characters) — every
 * other byte of `tableText` (other cells, padding, alignment, EOL style) is
 * left BYTE-IDENTICAL. This is deliberately NOT a parse-then-render: a
 * render pass would reformat padding/alignment/dates that mutation sites
 * (e.g. `status.padEnd(11)`) depend on staying pinned.
 *
 * Ragged-tolerant by design (#2245 review Fix 2): each data row's
 * `{colName:cellText}` record is built ONLY from the columns physically
 * present in THAT row — a short row simply omits its trailing column names;
 * an over-long row's extra trailing cells are ignored — so `match` is called
 * with whatever partial record a ragged row yields. A single sibling row
 * whose cell count doesn't match the header must never silently no-op the
 * whole write (the prior `parseMarkdownTable(tableText).ok` gate failed the
 * ENTIRE table — including an otherwise-well-formed target row — the moment
 * ANY other row in the same table was ragged). A row that matches on content
 * but is too short to physically contain `column` has no cell to splice
 * into, so it cannot be selected; the scan continues past it.
 *
 * `newValue` is spliced in VERBATIM as the new raw cell span — it is the
 * caller's responsibility to supply the fully-formatted text (including any
 * leading/trailing padding needed to reproduce the table's existing column
 * alignment, and to escape a literal `|` or `\` the value might contain via
 * the same convention `splitTableRow`/`escapeCell` use elsewhere in this
 * module). When `newValue` is a function, it receives the CURRENT (trimmed,
 * unescaped) cell value — the same value that appears in `match`'s `row`
 * argument — and must return the full literal replacement text. Returning
 * the current value unchanged is a supported no-op-probe pattern for callers
 * that need to know whether (and to what current value) a row matched
 * without necessarily writing a new value.
 *
 * Returns `{ok:false, reason}` only for a genuinely absent/malformed table
 * (no header line, or no valid delimiter row immediately below it), an
 * unknown `column`, or zero rows satisfying `match` while physically
 * containing `column` — never for a ragged sibling row.
 */
export function updateTableCell(
  tableText: string,
  match: (row: Record<string, string>, index: number) => boolean,
  column: string,
  newValue: string | ((current: string) => string),
): Result<string> {
  const lines = splitLinesWithOffsets(tableText);

  // #3255: pick the first VALID table whose columns include `column`. The prior
  // code bound to the FIRST table of any shape and returned 'unknown column' if
  // that one lacked the column — so a section holding a summary table above the
  // target (e.g. ## Traceability: a phase-summary table, then the requirement
  // rows) never reached the target table. Scan for the first valid table that
  // carries the column; if none does but a valid table exists, still return
  // 'unknown column' (single-table behaviour unchanged). Track the first
  // malformation reason so a lone malformed table keeps its specific error.
  let headerIdx = -1;
  let columns: string[] = [];
  let firstValidIdx = -1;
  let firstMalformedReason: string | null = null;
  const recordMalformed = (reason: string): void => {
    if (firstMalformedReason === null && firstValidIdx === -1) firstMalformedReason = reason;
  };
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].line.trim();
    if (!isTableHeaderLine(trimmed)) continue;
    const delimiterLine = lines[i + 1]?.line;
    if (delimiterLine === undefined || !delimiterLine.trim().startsWith('|')) {
      recordMalformed('missing delimiter row');
      continue;
    }
    const candidateRanges = splitTableRowRanges(lines[i].line, lines[i].start);
    const candidateColumns = candidateRanges.map((r) => unescapeCellText(tableText.slice(r.start, r.end)));
    const delimiterCells = splitTableRow(delimiterLine);
    if (!isDelimiterRow(delimiterCells)) {
      recordMalformed('missing delimiter row');
      continue;
    }
    if (delimiterCells.length !== candidateColumns.length) {
      recordMalformed('delimiter/header column count mismatch');
      continue;
    }
    if (firstValidIdx === -1) firstValidIdx = i;
    if (candidateColumns.includes(column)) {
      headerIdx = i;
      columns = candidateColumns;
      break;
    }
  }
  if (headerIdx === -1) {
    if (firstValidIdx !== -1) return { ok: false, reason: `unknown column: ${column}` };
    return { ok: false, reason: firstMalformedReason ?? 'no table found' };
  }
  const targetColIdx = columns.indexOf(column);

  let selectedRange: CellRange | undefined;
  let dataRowIndex = 0;
  for (let i = headerIdx + 2; i < lines.length; i++) {
    const trimmed = lines[i].line.trim();
    if (!trimmed.startsWith('|')) break;

    const cellRanges = splitTableRowRanges(lines[i].line, lines[i].start);
    const record: Record<string, string> = {};
    const presentCount = Math.min(cellRanges.length, columns.length);
    for (let c = 0; c < presentCount; c++) {
      record[columns[c]] = unescapeCellText(tableText.slice(cellRanges[c].start, cellRanges[c].end));
    }

    if (targetColIdx < cellRanges.length && match(record, dataRowIndex)) {
      selectedRange = cellRanges[targetColIdx];
      break;
    }
    dataRowIndex += 1;
  }

  if (!selectedRange) {
    return { ok: false, reason: 'no matching row' };
  }

  const currentValue = unescapeCellText(tableText.slice(selectedRange.start, selectedRange.end));
  const replacement = typeof newValue === 'function' ? newValue(currentValue) : newValue;

  // True no-op guard: a function `newValue` that returns `current` UNCHANGED
  // (the documented no-op-probe pattern) must leave `tableText` genuinely
  // byte-identical, padding included. `current` is already trimmed/unescaped,
  // so naively splicing it back in would strip the raw cell's original
  // leading/trailing padding — this returns the ORIGINAL text untouched
  // instead whenever the callback's answer is "no change".
  if (typeof newValue === 'function' && replacement === currentValue) {
    return { ok: true, value: tableText };
  }

  return {
    ok: true,
    value: tableText.slice(0, selectedRange.start) + replacement + tableText.slice(selectedRange.end),
  };
}

// ─── deleteTableRow (ADR-2143 §7 row-removal sibling of updateTableCell) ─────

/**
 * Surgically delete ONE whole table row while preserving every other byte of
 * `tableText` (ADR-2143 §7, row-removal sibling of `updateTableCell`). Locates
 * the first GFM table's header + delimiter row in `tableText` using the exact
 * same self-contained, ragged-tolerant scan `updateTableCell` uses (own
 * header/delimiter detection — does NOT gate on `parseMarkdownTable(tableText).ok`),
 * finds the FIRST data row where `match(row, index)` is true, and splices out
 * that row's entire LINE — including its trailing newline (`\r\n` or `\n`,
 * whichever terminates it) — from `tableText`. Every other byte (header,
 * delimiter, other rows, surrounding prose before/after the table, EOL style)
 * is left BYTE-IDENTICAL.
 *
 * Ragged-tolerant by design, mirroring `updateTableCell` (#2245 review Fix 2):
 * each data row's `{colName:cellText}` record is built ONLY from the columns
 * physically present in THAT row — a sibling row whose cell count doesn't
 * match the header must never abort the whole scan; `match` is simply called
 * with whatever partial record a ragged row yields.
 *
 * Returns `{ok:false, reason}` for a genuinely absent/malformed table (no
 * header line, or no valid delimiter row immediately below it) or zero rows
 * satisfying `match` — never for a ragged sibling row.
 */
export function deleteTableRow(
  tableText: string,
  match: (row: Record<string, string>, index: number) => boolean,
): Result<string> {
  const lines = splitLinesWithOffsets(tableText);

  const headerIdx = lines.findIndex((l) => isTableHeaderLine(l.line));
  if (headerIdx === -1) {
    return { ok: false, reason: 'no table found' };
  }

  const delimiterLine = lines[headerIdx + 1]?.line;
  if (delimiterLine === undefined || !delimiterLine.trim().startsWith('|')) {
    return { ok: false, reason: 'missing delimiter row' };
  }

  const headerRanges = splitTableRowRanges(lines[headerIdx].line, lines[headerIdx].start);
  const columns = headerRanges.map((r) => unescapeCellText(tableText.slice(r.start, r.end)));

  const delimiterCells = splitTableRow(delimiterLine);
  if (!isDelimiterRow(delimiterCells)) {
    return { ok: false, reason: 'missing delimiter row' };
  }
  if (delimiterCells.length !== columns.length) {
    return { ok: false, reason: 'delimiter/header column count mismatch' };
  }

  let selectedLineIdx = -1;
  let dataRowIndex = 0;
  for (let i = headerIdx + 2; i < lines.length; i++) {
    const trimmed = lines[i].line.trim();
    if (!trimmed.startsWith('|')) break;

    const cellRanges = splitTableRowRanges(lines[i].line, lines[i].start);
    const record: Record<string, string> = {};
    const presentCount = Math.min(cellRanges.length, columns.length);
    for (let c = 0; c < presentCount; c++) {
      record[columns[c]] = unescapeCellText(tableText.slice(cellRanges[c].start, cellRanges[c].end));
    }

    if (match(record, dataRowIndex)) {
      selectedLineIdx = i;
      break;
    }
    dataRowIndex += 1;
  }

  if (selectedLineIdx === -1) {
    return { ok: false, reason: 'no matching row' };
  }

  // Splice out the whole LINE including its trailing EOL: the next line's
  // recorded `start` offset is already positioned right after whatever EOL
  // (`\r\n` or `\n`) terminated the selected line (see `splitLinesWithOffsets`
  // above) — when the selected row is the LAST line in `tableText` (no
  // trailing EOL to preserve), fall back to the end of the string.
  let rowStart = lines[selectedLineIdx].start;
  let rowEnd: number;
  if (selectedLineIdx + 1 < lines.length) {
    rowEnd = lines[selectedLineIdx + 1].start;
  } else {
    // The selected row is the LAST line and has no trailing EOL: deleting from
    // its `start` to end-of-string would strand the EOL that terminated the
    // PREVIOUS line as a dangling newline. Back `rowStart` up over that
    // preceding `\n` (and its `\r`, if any) so the table ends cleanly after the
    // new last row.
    rowEnd = tableText.length;
    if (rowStart > 0 && tableText[rowStart - 1] === '\n') {
      rowStart -= 1;
      if (rowStart > 0 && tableText[rowStart - 1] === '\r') rowStart -= 1;
    }
  }

  return {
    ok: true,
    value: tableText.slice(0, rowStart) + tableText.slice(rowEnd),
  };
}

// ─── insertTableRow (ADR-2143 §7 row-insertion sibling of updateTableCell) ───

/**
 * Insert ONE new row into a GFM table while preserving every other byte of
 * `tableText` (ADR-2143 §7, row-insertion sibling of `updateTableCell` /
 * `deleteTableRow`). Locates the first table's header + delimiter row using
 * the exact same self-contained, ragged-tolerant scan the other two use (own
 * header/delimiter detection — does NOT gate on `parseMarkdownTable(tableText).ok`),
 * builds the new row's cells in the table's ACTUAL header order — each column
 * name is passed through `valueFor(column)`; a column for which `valueFor`
 * returns `undefined` gets `fallback` (default `'-'`) — and splices it in
 * immediately after the table's LAST existing data row (or immediately after
 * the delimiter row when the table has zero data rows).
 *
 * Name-addressed and header-order-agnostic by construction: unlike a
 * hardcoded positional literal (`| ${a} | ${b} | - | - |`), this never
 * silently no-ops or mis-maps a value onto the wrong column when the header
 * is reordered or a superset of the columns `valueFor` knows about (#2245
 * audit sibling finding — the bug this helper replaces).
 *
 * EOL-preserving: the new row reuses whatever exact EOL bytes (`\r\n` or
 * `\n`) already terminate the line it's inserted after, so a CRLF document
 * stays CRLF and an LF document stays LF — never guessed or hardcoded. When
 * the insertion point is at the very end of `tableText` with no following
 * line (the table's last row has no trailing EOL of its own), the existing
 * last row is terminated with the header/delimiter boundary's own EOL (so it
 * gains a terminator, since it is no longer the last line) and the new row
 * becomes the new EOL-less tail — mirroring `tableText`'s own convention of
 * not forcing a trailing newline that wasn't already there.
 *
 * Escaping (F4 #2245 review): unlike `updateTableCell`, whose `newValue` is
 * spliced in VERBATIM (caller-must-escape — see its doc comment above), every
 * value returned by `valueFor` (and `fallback`) IS escaped internally here via
 * `escapeCell` before being joined into the new row, exactly like
 * `appendQuickTaskRow` below — a caller-supplied name containing a literal
 * `|` or `\` cannot silently split the new row into extra columns. Callers do
 * NOT need to pre-escape their values.
 *
 * Returns `{ok:false, reason}` only for a genuinely absent/malformed table
 * (no header line, or no valid delimiter row immediately below it) — never
 * for a ragged data row (mirrors `updateTableCell`/`deleteTableRow`).
 */
export function insertTableRow(
  tableText: string,
  valueFor: (column: string) => string | undefined,
  fallback = '-',
): Result<string> {
  const lines = splitLinesWithOffsets(tableText);

  const headerIdx = lines.findIndex((l) => isTableHeaderLine(l.line));
  if (headerIdx === -1) {
    return { ok: false, reason: 'no table found' };
  }

  const delimiterLine = lines[headerIdx + 1]?.line;
  if (delimiterLine === undefined || !delimiterLine.trim().startsWith('|')) {
    return { ok: false, reason: 'missing delimiter row' };
  }
  const delimiterCells = splitTableRow(delimiterLine);
  if (!isDelimiterRow(delimiterCells)) {
    return { ok: false, reason: 'missing delimiter row' };
  }

  const headerRanges = splitTableRowRanges(lines[headerIdx].line, lines[headerIdx].start);
  const columns = headerRanges.map((r) => unescapeCellText(tableText.slice(r.start, r.end)));

  // Header -> delimiter EOL, reused as the fallback terminator for the "insert
  // point is at the absolute end of tableText" edge case below.
  const headerToDelimiterEol = tableText.slice(
    lines[headerIdx].start + lines[headerIdx].line.length,
    lines[headerIdx + 1].start,
  ) || '\n';

  let lastLineIdx = headerIdx + 1; // delimiter row, when the table has zero data rows
  for (let i = headerIdx + 2; i < lines.length; i++) {
    if (!lines[i].line.trim().startsWith('|')) break;
    lastLineIdx = i;
  }

  const newRow = `| ${columns.map((col) => escapeCell(valueFor(col) ?? fallback)).join(' | ')} |`;

  if (lastLineIdx + 1 < lines.length) {
    // A following line exists — insert the new row, reusing the EXACT EOL
    // that already terminates the current last table line, so every other
    // byte (including everything after the table) stays untouched.
    const insertAt = lines[lastLineIdx + 1].start;
    const eol = tableText.slice(lines[lastLineIdx].start + lines[lastLineIdx].line.length, insertAt);
    return { ok: true, value: tableText.slice(0, insertAt) + newRow + eol + tableText.slice(insertAt) };
  }

  // The table's last row is also the last line of `tableText` (no trailing
  // EOL). Terminate it now — it needs one, since it is no longer last — and
  // append the new row as the new EOL-less tail.
  return { ok: true, value: tableText + headerToDelimiterEol + newRow };
}

/**
 * Find the first table in `text` whose header matches `TABLE_SCHEMAS[schemaId]`,
 * scanning the WHOLE document (not just a named section). Returns `null` when
 * no table with that schema is found.
 *
 * Fixes the regression where callers first located a named heading (e.g.
 * `## Progress`) via `collectSection` and only then parsed a table inside it —
 * a schema-matching table that lives under a differently-named heading (or no
 * heading at all), or that isn't the first table in the document, was
 * invisible to that approach. Scanning the whole document by schema restores
 * the old "find the progress table anywhere" behaviour while staying
 * seam-based (ADR-2143).
 */
export function findTableBySchema(text: string, schemaId: string): MarkdownTable | null {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!isTableHeaderLine(t)) continue;
    const cols = splitTableRow(lines[i]);
    const m = matchTableSchema(cols);
    if (m && m.id === schemaId) {
      const parsed = parseMarkdownTable(lines.slice(i).join('\n'));
      if (parsed.ok) return parsed.value;
    }
  }
  return null;
}

/**
 * Find the first GFM table in `text` whose header contains ALL of `required`
 * column names (order-independent; extra/injected columns allowed). Returns
 * the parsed `MarkdownTable`, or `null` when no table's header is a superset
 * of `required`.
 *
 * Column-NAME/order/count-invariant counterpart to `findTableBySchema` (ADR-2143
 * §3 "addressed by NAME, never ordinal"): where `findTableBySchema` requires an
 * EXACT canonical column set+order registered in `TABLE_SCHEMAS`, this scans
 * for any header that names the required columns, in any order, tolerating
 * extra/unrelated injected columns. Cells remain addressable by column NAME
 * via the returned `MarkdownTable`.
 */
export function findTableWithColumns(text: string, required: string[]): MarkdownTable | null {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!isTableHeaderLine(t)) continue;
    const cols = splitTableRow(lines[i]);
    if (required.every((rq) => cols.includes(rq))) {
      const parsed = parseMarkdownTable(lines.slice(i).join('\n'));
      if (parsed.ok) return parsed.value;
    }
  }
  return null;
}

// ─── Quick Tasks row append (#2133) ────────────────────────────────────────────

/**
 * Escape one dynamic cell value for insertion into a GFM pipe-table row.
 *
 * Escapes `\` -> `\\` FIRST, then `|` -> `\|` (in that order, so a literal
 * backslash already in the value is never mistaken for part of an escape
 * sequence introduced by this function — CodeQL js/incomplete-sanitization).
 * `splitTableRow` reverses both in the opposite order (`\\` -> `\` then
 * `\|` -> `|`, see line ~114 above), so escaping/unescaping round-trips
 * exactly, including literal backslashes. Newlines are collapsed to a
 * single space — a raw `|` or embedded newline in a cell value (e.g. a task
 * `description`) would otherwise corrupt the table (extra column / a fake
 * extra row) and get rejected by the now-fail-loud `parseMarkdownTable` as a
 * ragged row.
 *
 * Exported (F3/#2245 review) so callers of `updateTableCell` that build a
 * replacement value by transforming the CURRENT (already-unescaped) cell
 * text — e.g. phase.cts's Progress-ordinal renumber, which decrements the
 * leading digit of a `Phase` cell like `3. Parser | Lexer` and splices the
 * rest of the cell text back verbatim — can re-escape that value before
 * returning it from the `newValue` callback, honoring `updateTableCell`'s
 * caller-must-re-escape contract (see its doc comment above) instead of
 * spliceing a raw, unescaped `|` back into the table and silently splitting
 * the cell.
 */
export function escapeCell(value: string): string {
  return String(value)
    .replace(/\r?\n+/g, ' ')
    .replace(/\\/g, '\\\\') // escape the escape char FIRST (CodeQL js/incomplete-sanitization)
    .replace(/\|/g, '\\|')
    .trim();
}

/**
 * Shared sentinel `reason` returned by both `appendQuickTaskRow` and
 * `resetQuickTaskRows` when the "Quick Tasks Completed" heading is absent
 * from `stateContent` (#2142). The section is created lazily by
 * `gsd-core/workflows/quick.md` Step 7b and is absent from
 * `gsd-core/templates/state.md`, so an absent section is the common case,
 * not an anomaly — callers compare against this constant rather than
 * matching on the free-form reason string (CONTRIBUTING.md "Prohibited:
 * Raw Text Matching").
 */
export const QUICK_TASKS_SECTION_ABSENT = 'no Quick Tasks Completed section';

/**
 * #3860: heading predicate for STATE.md's Quick Tasks Completed section(s).
 * The heading is a section LABEL, not data — milestone-scoped files
 * legitimately carry suffixed headings (`### Quick Tasks Completed (v1.1+)`
 * beside an archived `(v1.0)`), so the match is prefix-anchored with a word
 * boundary, never exact: `Quick Tasks Completedness` must NOT match. Hoisted
 * beside QUICK_TASKS_SECTION_ABSENT so `appendQuickTaskRow` and
 * `resetQuickTaskRows` cannot drift apart again.
 */
const isQuickTasksHeading = (h: HeadingToken): boolean =>
  /^quick tasks completed\b/i.test(h.text.trim());

/**
 * #3860: among ALL heading-matching sections, pick the first whose body is a
 * table with a recognized Quick Tasks schema — a legacy/unparseable table
 * first in document order no longer shadows a usable one further down. When
 * NO section is usable, return the FIRST match so the caller's downstream
 * error describes the real problem (unparseable/legacy table) instead of a
 * false QUICK_TASKS_SECTION_ABSENT.
 *
 * Bounding: `collectSections` ends a candidate's body only at the NEXT
 * matching heading — far too wide for splicing (it would swallow an
 * intervening `## Deferred Items` table into the Quick Tasks body, and
 * `appendQuickTaskRow`'s last-table-line scan would then splice the new row
 * into that WRONG table). Each candidate is therefore re-collected through
 * `collectSection` with an offset-precise predicate, whose default
 * level-bounded stop (next heading of the same or higher level) is exactly
 * the semantics the pre-#3860 single-section lookup had.
 *
 * Convention: "first" is document order — the newest-on-top layout the issue
 * itself demonstrates (`(v1.1+)` above an archived `(v1.0)`). When several
 * suffixed sections all carry recognized schemas, this layer has no signal
 * for which milestone is active, so document order is the pinned tie-break.
 */
function selectQuickTasksSection(stateContent: string): Section | null {
  const candidates = collectSections(stateContent, isQuickTasksHeading);
  if (candidates.length === 0) return null;

  const boundedOf = (cand: Section): Section | null =>
    collectSection(stateContent, (h: HeadingToken) => h.offset === cand.heading.offset);

  const firstBounded = boundedOf(candidates[0]);
  for (const cand of candidates) {
    const bounded = boundedOf(cand);
    if (!bounded) continue;
    const parsed = parseMarkdownTable(bounded.body);
    if (parsed.ok && matchTableSchema(parsed.value.columns)?.id === 'QuickTasks') return bounded;
  }
  return firstBounded;
}

/** Fields needed to render one "Quick Tasks Completed" row (schema-driven). */
export interface QuickTaskFields {
  description: string;
  date: string;
  commit: string;
  status?: string;
  directory?: string;
  /**
   * The canonical `${quick_id}` cell (#3356 defect 1). When supplied, the `#`
   * cell renders this value verbatim instead of the ordinal
   * `nextQuickTaskOrdinal` computes — matching `workflows/quick.md`'s Step 7c row shape for
   * callers that actually have a quick id and task directory (e.g. a
   * `--quick-id`-bearing `gsd-tools quick-tasks-append` invocation). Omitted
   * (the `fast.md` caller, which has neither a quick id nor a task
   * directory — #2133), the row gets that ordinal: one more than the larger of
   * the row count and the highest numeric `#` (#6389; see `nextQuickTaskOrdinal`).
   */
  quickId?: string;
}

/**
 * Advisory length bound for a Quick Tasks `Description` cell (#5830), in
 * UTF-16 code units (`string.length`). It is `STATE_MD_ENTRY_MAX_CHARS`
 * (`src/state-md-schema.cts`), the same 240 bound #2618 set for pending-todo
 * bullets (`PENDING_TODO_BULLET_MAX_CHARS`, `src/init.cts`): one table row is
 * one line of STATE.md, which is a digest, so a row should name the task, not
 * narrate it — the detail belongs in the task's SUMMARY. Exceeding it never
 * shortens or rejects the row; `appendQuickTaskRow` only reports a warning.
 */
export const QUICK_TASK_DESCRIPTION_MAX_CHARS = STATE_MD_ENTRY_MAX_CHARS;

/**
 * #6389: the `#` for a row appended without a quick id (`/gsd-fast`). One more than the larger of the row count
 * and the highest numeric `#` in the table, so the next number skips every numeric `#` the table already holds,
 * pruned or not: a table whose older rows were moved to STATE-ARCHIVE.md by `state prune --keep-recent-quick`
 * (rows 11-30 kept: the next is 31, not 21), and equally a table that never lost a row but holds a `#` above its
 * row count, such as a legacy table migrated by `quick-tasks-migrate` with date-numbered `#` cells (260101, 260102:
 * the next is 260103, where the plain `rows.length + 1` gave 3). Only when no numeric `#` exceeds the row count is
 * this `rows.length + 1`. A `#` is numeric only when it is ASCII digits and nothing else (quick ids such as
 * `260101-abc` only count toward the row count). BigInt keeps the result exact past Number.MAX_SAFE_INTEGER.
 */
function nextQuickTaskOrdinal(rows: Record<string, string>[]): string {
  let highest = BigInt(rows.length);
  for (const row of rows) {
    const cell = (row['#'] ?? '').trim();
    if (/^[0-9]+$/.test(cell)) {
      const n = BigInt(cell);
      if (n > highest) highest = n;
    }
  }
  return String(highest + 1n);
}

/**
 * Append one row to STATE.md's "Quick Tasks Completed" table.
 *
 * A description longer than `QUICK_TASK_DESCRIPTION_MAX_CHARS` (measured on
 * the raw description, before cell escaping) is still written verbatim; the
 * result's `warnings` carries one prose entry saying so (#5830).
 *
 * Pure, schema-driven replacement for fast.md's inline `awk NF-2` column-count
 * guess (#2133, ADR-2143 §3 schema registry / §7 fail-loud unrecognized-schema
 * guard). Never touches disk, git, or the clock — callers (the `gsd-tools
 * quick-tasks-append` subcommand) compute `date`/`commit` and pass them in.
 *
 * Fails loud (`{ok:false, reason}`, never a silent skip) when:
 *   - no "Quick Tasks Completed" heading exists in `stateContent`
 *   - the section's body doesn't parse as a GFM table (parseMarkdownTable failure)
 *   - the table's header doesn't match a known `TABLE_SCHEMAS.QuickTasks` variant
 *     (the old awk arithmetic silently skipped here instead — that silent-skip
 *     branch is the bug this replaces).
 *
 * The new row is inserted immediately after the LAST existing table row line
 * (or immediately after the header/delimiter when the table has zero data
 * rows), preserving any surrounding blank lines/trailing content in the section.
 */
export function appendQuickTaskRow(
  stateContent: string,
  fields: QuickTaskFields,
): Result<{ content: string; row: string; variant: string; warnings: string[] }> {
  const section = selectQuickTasksSection(stateContent);
  if (!section) {
    return { ok: false, reason: QUICK_TASKS_SECTION_ABSENT };
  }

  const parsed = parseMarkdownTable(section.body);
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }

  const match = matchTableSchema(parsed.value.columns);
  if (!match || match.id !== 'QuickTasks') {
    return {
      ok: false,
      reason: `unrecognized Quick Tasks schema (columns: ${parsed.value.columns.join(' | ')})`,
    };
  }

  const variant = TABLE_SCHEMAS.QuickTasks.find((v) => v.label === match.label);
  const columns = variant ? variant.columns : parsed.value.columns;

  const rowNumber = nextQuickTaskOrdinal(parsed.value.rows);
  const cellFor = (col: string): string => {
    switch (col) {
      case '#': return escapeCell(fields.quickId ?? rowNumber);
      case 'Description': return escapeCell(fields.description);
      case 'Date': return escapeCell(fields.date);
      case 'Commit': return escapeCell(fields.commit);
      case 'Status': return escapeCell(fields.status ?? '—');
      case 'Directory': return escapeCell(fields.directory ?? '—');
      default: return '—';
    }
  };
  const row = `| ${columns.map(cellFor).join(' | ')} |`;

  // Detect the section's EOL BEFORE splitting on /\r?\n/ (which discards it) so
  // the rejoin below preserves CRLF instead of downgrading a CRLF section to
  // mixed EOL (the inserted `row` itself never contains a newline).
  const eol = /\r\n/.test(section.body) ? '\r\n' : '\n';
  const lines = section.body.split(/\r?\n/);
  // The row goes after the table parseMarkdownTable read: its header (same
  // predicate, same `section.body`, so always found and followed by the
  // delimiter) and the contiguous run of pipe lines below it. A later pipe line
  // in the section (a second table, a one-pipe note) is not this table (review
  // of #6561).
  let lastTableLineIdx = lines.findIndex(isTableHeaderLine) + 1;
  while (lastTableLineIdx + 1 < lines.length && lines[lastTableLineIdx + 1].trim().startsWith('|')) {
    lastTableLineIdx++;
  }
  const newLines = [
    ...lines.slice(0, lastTableLineIdx + 1),
    row,
    ...lines.slice(lastTableLineIdx + 1),
  ];
  const newBody = newLines.join(eol);

  const content = replaceSection(stateContent, section, newBody);

  const warnings: string[] = [];
  if (fields.description.length > QUICK_TASK_DESCRIPTION_MAX_CHARS) {
    warnings.push(
      `description is ${fields.description.length} characters (limit ${QUICK_TASK_DESCRIPTION_MAX_CHARS}); ` +
      'the row was written in full, but STATE.md is a digest — pass a one-line title and keep the detail in the task\'s SUMMARY',
    );
  }

  return { ok: true, value: { content, row, variant: match.label, warnings } };
}


// ─── migrateQuickTasksTable (#3730 option b) ───────────────────────────────

/**
 * Column-name → canonical-cell mapping for migrating a legacy Quick Tasks table
 * (#3730). Name-based, case-insensitive; every column NOT in this map lands in
 * the Description bucket (joined with ' · ' in original column order, unknown
 * names kept as `name: value`) so no historical datum is dropped.
 */
const QUICK_TASKS_COLUMN_ALIASES: Record<string, string> = {
  '#': '#', id: '#',
  date: 'Date', when: 'Date',
  commit: 'Commit', sha: 'Commit',
  status: 'Status',
  directory: 'Directory', artifacts: 'Directory', path: 'Directory', dir: 'Directory',
  description: 'Description', task: 'Description', summary: 'Description',
  slug: 'Description', scope: 'Description', title: 'Description',
};

/**
 * Migrate STATE.md's "Quick Tasks Completed" table onto the canonical
 * `with-status` schema (#3730, maintainer decision 2026-09-02: option b).
 *
 * The pre-registry prose template licensed arbitrary column shapes GSD itself
 * emitted, and `appendQuickTaskRow` fails loud on every one of them — leaving a
 * project permanently unappendable. This is the supported repair path: the
 * `gsd-tools quick-tasks-migrate` subcommand, plus an automatic check on the
 * first `quick`/`fast` run (the workflow calls this before appending), which is
 * a silent no-op when the section is absent, the table is already canonical, or
 * the user never runs quick at all.
 *
 * Same section-selection, parse, and fail-loud posture as `appendQuickTaskRow`
 * (ADR-2143 §7 upheld — append still rejects; this REPAIRS). Returns
 * `{ok:true, value:{content, migrated:false}}` for the no-op cases so callers
 * can stay silent, and `{migrated:true, from, rows}` when a rewrite happened so
 * the CLI can report exactly what moved.
 */
export function migrateQuickTasksTable(
  stateContent: string,
): Result<{ content: string; migrated: boolean; from?: string[]; rows?: number }> {
  const section = selectQuickTasksSection(stateContent);
  if (!section) {
    return { ok: true, value: { content: stateContent, migrated: false } };
  }

  const parsed = parseMarkdownTable(section.body);
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }

  const match = matchTableSchema(parsed.value.columns);
  if (match && match.id === 'QuickTasks') {
    return { ok: true, value: { content: stateContent, migrated: false } };
  }

  const canonical = TABLE_SCHEMAS.QuickTasks.find((v) => v.label === 'with-status')!.columns;
  // Map each legacy column to its canonical target; unmapped names keep their
  // identity so the Description bucket can render them losslessly.
  const targets = parsed.value.columns.map((c) => QUICK_TASKS_COLUMN_ALIASES[c.trim().toLowerCase()] ?? null);

  const rows = parsed.value.rows.map((row, rowIdx) => {
    const bucket: Record<string, string> = {
      '#': '', Description: '', Date: '', Commit: '', Status: '', Directory: '',
    };
    const descriptionParts: string[] = [];
    // parseMarkdownTable hands back name-keyed records (rows[i][columnName]).
    parsed.value.columns.forEach((col, i) => {
      const raw = (row[col] ?? '').trim();
      const target = targets[i];
      if (target === 'Description') {
        if (raw) descriptionParts.push(raw);
      } else if (target) {
        // Collision-safe (#3730 review): two legacy columns aliasing the same
        // canonical target must not silently overwrite — the displaced value
        // joins the Description bucket under its own name, same convention as
        // an unknown column, so no historical datum is dropped.
        if (raw && bucket[target]) {
          descriptionParts.push(`${col.trim()}: ${raw}`);
        } else if (raw) {
          bucket[target] = raw;
        }
      } else if (raw) {
        descriptionParts.push(`${col.trim()}: ${raw}`);
      }
    });
    bucket['#'] = bucket['#'] || String(rowIdx + 1);
    bucket.Description = descriptionParts.join(' · ');
    bucket.Date = bucket.Date || '—';
    bucket.Commit = bucket.Commit || '—';
    bucket.Status = bucket.Status || '—';
    bucket.Directory = bucket.Directory || '—';
    return `| ${canonical.map((c) => escapeCell(bucket[c])).join(' | ')} |`;
  });

  const eol = /\r\n/.test(section.body) ? '\r\n' : '\n';
  const lines = section.body.split(/\r?\n/);
  // CONTIGUOUS-run bound (#3730 review), mirroring resetQuickTaskRows: the
  // section body may carry a SECOND table (a `#### Notes` subsection or a
  // trailing table after a blank line) that parseMarkdownTable never read —
  // scanning for the last pipe line anywhere in the body would splice the
  // rewrite across it and silently destroy it. Only the first CONTIGUOUS run
  // of pipe lines — the table that was parsed — is replaced.
  const firstTableLineIdx = lines.findIndex(isTableHeaderLine);
  let lastTableLineIdx = firstTableLineIdx;
  while (lastTableLineIdx + 1 < lines.length && lines[lastTableLineIdx + 1].trim().startsWith('|')) {
    lastTableLineIdx++;
  }
  const header = `| ${canonical.join(' | ')} |`;
  // Widths match workflows/quick.md's canonical template byte-for-byte
  // (#3730 review): its delimiter is max(3, len+2) per column.
  const delimiter = `| ${canonical.map((c) => '-'.repeat(Math.max(3, c.length + 2))).join(' | ')} |`;
  const newBody = [
    ...lines.slice(0, firstTableLineIdx),
    header,
    delimiter,
    ...rows,
    ...lines.slice(lastTableLineIdx + 1),
  ].join(eol);

  return {
    ok: true,
    value: {
      content: replaceSection(stateContent, section, newBody),
      migrated: true,
      from: parsed.value.columns,
      rows: rows.length,
    },
  };
}

// ─── resetQuickTaskRows (#2142) ────────────────────────────────────────────

/**
 * Clear every DATA row from STATE.md's "Quick Tasks Completed" table, leaving
 * the header + delimiter lines byte-identical, for use at milestone close when
 * `--archive-quick` has actually moved the underlying `.planning/quick/*`
 * directories out from under the table (see `src/milestone.cts`'s
 * `archiveQuickTaskDirectories` / `cmdMilestoneComplete` wiring).
 *
 * Mirrors `appendQuickTaskRow`'s exact contract (same `selectQuickTasksSection` ->
 * `parseMarkdownTable` -> `matchTableSchema` pipeline, same fail-loud posture,
 * same EOL-detect-before-split handling) rather than inventing a second one:
 *   - no "Quick Tasks Completed" heading -> `{ok:false, reason:
 *     QUICK_TASKS_SECTION_ABSENT}` (no-op; a STATE.md without the section has
 *     nothing to reset — per #2142 design doc §40, behavior table row 5, the
 *     section is created lazily by quick.md Step 7b and is absent from
 *     templates/state.md, so absence is the common path, not an anomaly.
 *     Callers MUST treat this sentinel as silent — never surface it as a
 *     `preservation_warnings` entry).
 *   - the section body doesn't parse as a GFM table -> `{ok:false, reason}`.
 *   - the table's header doesn't match a known `TABLE_SCHEMAS.QuickTasks`
 *     variant -> `{ok:false, reason}` and — CRITICAL — no modification at
 *     all. A user-added column means the data can't be safely addressed by
 *     name, so clearing it would destroy rows under a schema we don't
 *     understand (Postel's Law: liberal in accepting known shapes,
 *     conservative about destroying what we don't).
 */
export function resetQuickTaskRows(
  stateContent: string,
): Result<{ content: string; cleared: number; variant: string }> {
  if (typeof stateContent !== 'string' || stateContent.trim() === '') {
    return { ok: false, reason: 'empty or non-string input' };
  }

  const section = selectQuickTasksSection(stateContent);
  if (!section) {
    return { ok: false, reason: QUICK_TASKS_SECTION_ABSENT };
  }

  const parsed = parseMarkdownTable(section.body);
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }

  const match = matchTableSchema(parsed.value.columns);
  if (!match || match.id !== 'QuickTasks') {
    // Refuse the reset — keep every row, caller-owned content is untouched.
    return {
      ok: false,
      reason: `unrecognized Quick Tasks schema (columns: ${parsed.value.columns.join(' | ')})`,
    };
  }

  const cleared = parsed.value.rows.length;

  // Detect the section's EOL BEFORE splitting on /\r?\n/ (which discards it) —
  // exactly `appendQuickTaskRow`'s convention — so a CRLF document is not
  // downgraded to mixed EOL by the rejoin below.
  const eol = /\r\n/.test(section.body) ? '\r\n' : '\n';
  const lines = section.body.split(/\r?\n/);

  // The header parseMarkdownTable took (same predicate, same `section.body`), so it
  // is always found and is followed by the delimiter row.
  const headerIdx = lines.findIndex(isTableHeaderLine);

  let lastTableLineIdx = headerIdx + 1; // delimiter row, when there are zero data rows
  for (let i = headerIdx + 2; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|')) break;
    lastTableLineIdx = i;
  }

  // Keep the header + delimiter lines [0 .. headerIdx+1] plus everything
  // after the contiguous run of `|`-prefixed data rows — dropping only the
  // data rows themselves. Non-table content before/after the table inside
  // the section is preserved untouched.
  const newLines = [
    ...lines.slice(0, headerIdx + 2),
    ...lines.slice(lastTableLineIdx + 1),
  ];
  const newBody = newLines.join(eol);

  const content = replaceSection(stateContent, section, newBody);

  return { ok: true, value: { content, cleared, variant: match.label } };
}

// ─── pruneQuickTaskRows (#6389) ────────────────────────────────────────────

/**
 * #6389 (`state prune --keep-recent-quick N`): keep the last `keepRecent` data rows of the Quick Tasks table (table
 * order = append order) and remove the older ones; `resetQuickTaskRows` keeps its clear-all contract. The table is
 * `appendQuickTaskRow`'s (`selectQuickTasksSection`), with its fail-loud posture and nothing modified on failure:
 * no section, which includes a document that is empty or only whitespace -> `QUICK_TASKS_SECTION_ABSENT` (the one
 * reason `pruneCore` treats as nothing to prune, so the empty case needs no second sentinel there); not a table, a
 * ragged row, or table lines that do not match the parse -> `quick-tasks table: ...`; an unknown
 * header -> `unrecognized Quick Tasks schema (...)`; also non-string input or a `keepRecent` that is not a whole
 * number >= 0. Only the removed row lines leave the document: a row is its text plus its own `\r` (CRLF), and its
 * `\n` goes with it, except that an unterminated last line of the document goes alone so the line before keeps its
 * terminator. Header, delimiter, kept rows, EOLs and prose are untouched. Returns the new content (the same string
 * when nothing moves), the moved rows (`archived`), the header and delimiter lines (all split on `\n` only, `\r`
 * kept), the variant label and the number of rows kept.
 */
export function pruneQuickTaskRows(
  stateContent: string,
  keepRecent: number,
): Result<{ content: string; archived: string[]; header: string; delimiter: string; variant: string; kept: number }> {
  if (typeof stateContent !== 'string') {
    return { ok: false, reason: 'non-string input' };
  }
  if (typeof keepRecent !== 'number' || !Number.isSafeInteger(keepRecent) || keepRecent < 0) {
    return { ok: false, reason: `the number of rows to keep must be a whole number >= 0 (got ${String(keepRecent)})` };
  }
  // #7006 review: an empty or whitespace-only STATE.md has no Quick Tasks section, so it is the absent case (nothing
  // to prune, exit 0), not an unrecognized table. After the keep-count check, so an invalid count is always refused.
  if (stateContent.trim() === '') {
    return { ok: false, reason: QUICK_TASKS_SECTION_ABSENT };
  }

  const section = selectQuickTasksSection(stateContent);
  if (!section) {
    return { ok: false, reason: QUICK_TASKS_SECTION_ABSENT };
  }
  const parsed = parseMarkdownTable(section.body);
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }
  const match = matchTableSchema(parsed.value.columns);
  if (!match || match.id !== 'QuickTasks') {
    return {
      ok: false,
      reason: `unrecognized Quick Tasks schema (columns: ${parsed.value.columns.join(' | ')})`,
    };
  }

  // Walk the document's own lines from the section body on (offsets into `stateContent`, so the splice below is
  // byte-exact and knows whether a line really has a terminator; `section.body` is trimEnd()-ed).
  interface Line { text: string; start: number; end: number; next: number; terminated: boolean }
  const lineAt = (start: number): Line => {
    const nl = stateContent.indexOf('\n', start);
    return nl === -1
      ? { text: stateContent.slice(start), start, end: stateContent.length, next: stateContent.length, terminated: false }
      : { text: stateContent.slice(start, nl), start, end: nl, next: nl + 1, terminated: true };
  };
  // The header is found with parseMarkdownTable's own test (`isTableHeaderLine`), so a one-pipe prose line before the
  // table is skipped here as it is there. The lines found are then checked against the parse: the same columns, a
  // delimiter row of the same width and the same number of data rows. Any difference refuses the prune.
  const mismatch = (what: string) => ({ ok: false as const, reason: `quick-tasks table: ${what} does not match the parsed table` });
  let line = lineAt(section.bodyStart);
  while (!isTableHeaderLine(line.text)) {
    if (!line.terminated) return mismatch('header row');
    line = lineAt(line.next);
  }
  const header = line;
  const headerCells = splitTableRow(header.text);
  if (headerCells.length !== parsed.value.columns.length || headerCells.some((c, i) => c !== parsed.value.columns[i])) {
    return mismatch('header row');
  }
  if (!header.terminated) return mismatch('delimiter row');
  const delimiter = lineAt(header.next);
  const delimiterCells = splitTableRow(delimiter.text);
  if (!delimiter.text.trim().startsWith('|') || !isDelimiterRow(delimiterCells) || delimiterCells.length !== headerCells.length) {
    return mismatch('delimiter row');
  }
  const rows: Line[] = [];
  let cursor = delimiter.terminated ? lineAt(delimiter.next) : null;
  while (cursor !== null && cursor.text.trim().startsWith('|')) {
    rows.push(cursor);
    cursor = cursor.terminated && cursor.next < stateContent.length ? lineAt(cursor.next) : null;
  }
  if (rows.length !== parsed.value.rows.length) return mismatch('data row count');

  const moveCount = Math.max(0, rows.length - keepRecent);
  const kept = rows.length - moveCount;
  if (moveCount === 0) {
    return { ok: true, value: { content: stateContent, archived: [], header: header.text, delimiter: delimiter.text, variant: match.label, kept } };
  }
  const lastMoved = rows[moveCount - 1];
  const spanStart = rows[0].start;
  const spanEnd = lastMoved.terminated ? lastMoved.next : lastMoved.end;
  return {
    ok: true,
    value: {
      content: stateContent.slice(0, spanStart) + stateContent.slice(spanEnd),
      archived: rows.slice(0, moveCount).map((r) => r.text),
      header: header.text,
      delimiter: delimiter.text,
      variant: match.label,
      kept,
    },
  };
}

// The status words a requirement traceability Status cell can lead with. A word
// is followed by a non-word character or the end of the cell, so `Pendingx` and
// `Completed` are not statuses; the two-word forms allow any whitespace run.
const REQUIREMENT_STATUS_WORD_RE = /^(pending|in\s+progress|gaps\s+found|complete)(?!\w)/i;

/**
 * #6238: the status word a traceability Status cell leads with, lower-cased and
 * single-spaced, when it is one of `accepted`; null otherwise. Operator prose
 * after the word (`Pending (blocked on an upstream decision)`) does not change
 * the status, the leading-token convention the ROADMAP Status reader follows
 * (#4925) over this vocabulary (requirement rows say `Pending`, not
 * `Not started`; the two vocabularies are deliberately separate). The ONE
 * reader behind every requirement-Status gate (`requirements mark-complete`,
 * `requirements revert-phase`, `phase complete`), so they cannot disagree on
 * what a cell says; each caller passes the words it acts on.
 */
export function leadingRequirementStatus(cell: string, accepted: readonly string[]): string | null {
  const m = REQUIREMENT_STATUS_WORD_RE.exec(String(cell).trim());
  if (m === null) return null;
  const word = m[1].toLowerCase().replace(/\s+/g, ' ');
  return accepted.includes(word) ? word : null;
}

/** The one Traceability heading rule shared by the write and the existence read. */
const TRACEABILITY_HEADING_RE = /^Traceability(?:[ \t]+Status)?\b/i;

/**
 * `updateTableCell` scoped to REQUIREMENTS.md's `## Traceability` (or
 * `## Traceability Status`) section (#2245 F1, #5762): `updateTableCell` binds
 * to the first table it finds, and the shipped template puts an `## Out of
 * Scope` table (`Feature | Reason`, no `Status` column) before Traceability, so
 * an unscoped call never reaches the real rows. The ONE copy of this slice
 * (it used to live in both milestone.cts and phase.cts); the heading rule is
 * the Progress owner's — first level-2 heading outside fenced code, running to
 * the next level-1/2 heading. No such heading: the whole text, as before.
 */
export function updateTraceabilityCell(
  text: string,
  match: (row: Record<string, string>, index: number) => boolean,
  column: string,
  newValue: string | ((current: string) => string),
): Result<string> {
  const headings = tokenizeHeadings(text);
  const index = headings.findIndex((h) => h.level === 2 && TRACEABILITY_HEADING_RE.test(h.text));
  if (index === -1) return updateTableCell(text, match, column, newValue);
  let result: Result<string> = { ok: false, reason: 'no matching row' };
  const edited = editHeadingSlice(text, headingSliceRange(text, headings, index, 2), (scoped) => {
    result = updateTableCell(scoped, match, column, newValue);
    return result.ok ? result.value : scoped;
  });
  return result.ok ? { ok: true, value: edited } : result;
}

/**
 * Row-existence READ for REQUIREMENTS.md's Traceability section (#5844): true
 * when any table row in the section has `id` (case-insensitive) as its first
 * cell, whatever the table's columns. `updateTraceabilityCell(..., 'Status', …)`
 * answers "is there a row" only for tables that HAVE a Status column; this
 * answers it for every table. Scoping mirrors `updateTraceabilityCell`: the
 * same heading rule, and only the FIRST table of the scoped text (with no
 * Traceability heading that is the first table in the file), so a table
 * elsewhere whose first cell equals the ID is not a Traceability row.
 */
export function traceabilityRowExists(text: string, id: string): boolean {
  const headings = tokenizeHeadings(text);
  const index = headings.findIndex((h) => h.level === 2 && TRACEABILITY_HEADING_RE.test(h.text));
  let scoped = text;
  if (index !== -1) {
    editHeadingSlice(text, headingSliceRange(text, headings, index, 2), (slice) => {
      scoped = slice;
      return slice;
    });
  }
  const wanted = id.trim().toLowerCase();
  let inTable = false;
  for (const line of scoped.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) {
      if (inTable) return false;
      continue;
    }
    inTable = true;
    const cells = splitTableRow(line);
    if (cells.length > 0 && cells[0].trim().toLowerCase() === wanted) return true;
  }
  return false;
}

// Consumers: require('../gsd-core/bin/lib/markdown-table.cjs')
// Named CJS exports are the canonical surface (ADR-457 .cts → .cjs build-at-publish).
