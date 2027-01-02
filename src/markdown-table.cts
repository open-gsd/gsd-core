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

import { collectSection, collectSections, replaceSection, tokenizeHeadings, headingSliceRange, editHeadingSlice, scanFencedBlocks, matchFenceDelimiter, listFenceStart } from './markdown-sectionizer.cjs';
import type { HeadingToken, Section, FenceDelimiter } from './markdown-sectionizer.cjs';
import type { Result } from './write-set.cjs';
import { STATE_MD_ENTRY_MAX_CHARS } from './state-md-schema.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7976: `export =` module
import ioMod = require('./io.cjs');
const { printableArg } = ioMod;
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
 * ignored). The one header test of this module and of phase.cts: `parseMarkdownTable` takes the first such line as
 * the header, and the Quick Tasks writers, the cell and row editors, the table scan (`scanTables`) and phase.cts's row
 * lookup find a header with it too, so a one-pipe prose line before the table (`| note`, a lone `|`) is prose to all
 * of them. The Quick Tasks readers and writers ask it of the lines that are not hidden (`visibleLines`). Data rows are
 * a different test: any line starting with `|` continues the table, so a one-pipe line after the header is a ragged
 * row, not the end of the table.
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

    // Own properties whatever the header says: assigning `__proto__` would set the prototype instead.
    rows.push(Object.fromEntries(columns.map((col, idx) => [col, cells[idx]])));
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
  match: (row: Record<string, string>, index: number, cells: string[]) => boolean,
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

    // The row's cells by POSITION (a record keeps one value per header name, so a duplicated header keeps only its last column).
    const positional = cellRanges.map((r) => unescapeCellText(tableText.slice(r.start, r.end)));
    if (targetColIdx < cellRanges.length && match(record, dataRowIndex, positional)) {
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
    // #7420: a lone CR, U+2028 or U+2029 ends a line too, and no control character belongs in a cell.
    // TAB stays: a writer looks a raw cell up by `escapeCell(current)`.
    .replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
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
 * #6389: the lines of `sectionText`, with `''` for each line in fenced code or an HTML comment (`hiddenLineStarts`: an
 * opener that never closes hides no table below it). A table there is an example, so the Quick Tasks table is the first
 * one in these lines; line numbers are those of `sectionText`.
 */
function visibleLines(sectionText: string): string[] {
  const hidden = hiddenLineStarts(sectionText);
  return splitLinesWithOffsets(sectionText).map(({ line, start }) => (hidden.has(start) ? '' : line));
}

/**
 * #3860: among ALL heading-matching sections, pick the first whose body is a
 * table with a recognized Quick Tasks schema — a legacy/unparseable table
 * first in document order no longer shadows a usable one further down, and
 * neither does an example table (`visibleLines`, #6389). When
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
function selectQuickTasksSection(stateContent: string, sections: Section[] = quickTasksSections(stateContent)): Section | null {
  return sections.find((section) => isQuickTasksTable(parseMarkdownTable(visibleLines(section.body).join('\n')))) ?? sections[0] ?? null;
}

/**
 * Every heading-matching section in document order, bounded as above. Headings are looked up with the hidden lines
 * (`hiddenLineStarts`) blanked at their length, so a commented-out section is none and a commented-out heading ends none.
 */
function quickTasksSections(stateContent: string): Section[] {
  const hidden = hiddenLineStarts(stateContent);
  let shown = '';
  for (const { line, start } of splitLinesWithOffsets(stateContent)) {
    shown += stateContent.slice(shown.length, start) + (hidden.has(start) ? ' '.repeat(line.length) : line);
  }
  shown += stateContent.slice(shown.length);
  return collectSections(shown, isQuickTasksHeading)
    .map((cand) => collectSection(shown, (h: HeadingToken) => h.offset === cand.heading.offset))
    .filter((section): section is Section => section !== null)
    .map((section) => ({ ...section, body: stateContent.slice(section.bodyStart, section.bodyEnd) }));
}

const isQuickTasksTable = (parsed: Result<MarkdownTable>): boolean =>
  parsed.ok && matchTableSchema(parsed.value.columns)?.id === 'QuickTasks';

/** True when one of the `visibleLines` is a Quick Tasks header, whether or not the table below it parses. */
const holdsQuickTasksHeader = (lines: string[]): boolean =>
  lines.some((line) => isTableHeaderLine(line) && matchTableSchema(splitTableRow(line))?.id === 'QuickTasks');

/**
 * `selectQuickTasksSection` for the two that take rows out of the table (`resetQuickTaskRows`, `pruneQuickTaskRows`).
 * The newest table stands on top, so when a Quick Tasks header above the selected section belongs to a table that cannot
 * be read, the selected one is an older milestone's and its rows are not the ones to take: refused, with both headings
 * in the reason. One header line is enough, also with no table left below it or as a row of another table.
 */
function selectSectionToRemoveRowsFrom(stateContent: string): Result<Section> {
  const sections = quickTasksSections(stateContent);
  const section = selectQuickTasksSection(stateContent, sections);
  if (!section) {
    return { ok: false, reason: QUICK_TASKS_SECTION_ABSENT };
  }
  // Each section above, up to the next one: a parent heading's body also holds the sections nested in it.
  const passedOver = sections.slice(0, sections.indexOf(section))
    .map((s, k) => ({ heading: s.heading, lines: visibleLines(stateContent.slice(s.bodyStart, Math.min(s.bodyEnd, sections[k + 1].heading.offset))) }))
    .find((s) => holdsQuickTasksHeader(s.lines));
  if (passedOver) {
    const unread = parseMarkdownTable(passedOver.lines.join('\n'));
    return {
      ok: false,
      reason: `quick-tasks table: the one under "${printableArg(passedOver.heading.text)}" cannot be read (${unread.ok ? 'another table stands before it' : unread.reason}), and the next readable one, under "${printableArg(section.heading.text)}", is not the newest`,
    };
  }
  return { ok: true, value: section };
}

/**
 * #6389: the rows of every recognized Quick Tasks table, an older milestone's section included: what "this task's row
 * is already there" is judged on. The sections are the writers' own, so a pipe row in a later section is no row.
 */
export function quickTaskRows(stateContent: string): Record<string, string>[] {
  return quickTasksSections(stateContent).flatMap((section) => {
    const parsed = parseSplitTable(section.body);
    return parsed.ok && isQuickTasksTable(parsed) ? parsed.value.rows : [];
  });
}

/** A Quick Tasks table read across the gaps in it (`parseSplitTable`). */
interface SplitTable extends MarkdownTable {
  /** The text it was read from, one entry per line. */
  lines: string[];
  headerIdx: number;
  /** The line of each entry of `rows`. */
  rowLines: number[];
  /** The line a new row goes below: the end of the last run of rows, or the delimiter when there is no row. */
  lastLine: number;
  /** True when a gap (a blank line, prose, a comment, fenced code) cuts rows off from the ones above it. */
  split: boolean;
}

/**
 * #6389: `parseMarkdownTable`, plus the rows a gap cuts off from the table: the ONE answer to "which rows does this
 * Quick Tasks table hold", asked by `quickTaskRows` (every reader) and by the append, the
 * migration and the prune. The table is the first one outside fenced code and HTML comments (`visibleLines`).
 * `parseMarkdownTable` stops at the first line that does not start with `|`, so a hand-made
 * blank line hides every row below it. A later run of pipe lines belongs to the table when it is outside fenced code
 * and HTML comments, has no delimiter row of its own (that is another table) and holds a line of the header's width (a
 * `|` note does not); its lines of that width are rows. Rows below another table of the same width are that table's.
 */
function parseSplitTable(sectionText: string): Result<SplitTable> {
  const visible = visibleLines(sectionText);
  const parsed = parseMarkdownTable(visible.join('\n'));
  if (!parsed.ok) return parsed;
  const width = parsed.value.columns.length;
  const lines = sectionText.split(/\r?\n/);
  const headerIdx = visible.findIndex(isTableHeaderLine);
  const tableEnd = headerIdx + 1 + parsed.value.rows.length;
  const rowLines = parsed.value.rows.map((_, k) => headerIdx + 2 + k);
  let lastLine = tableEnd;

  const isPipeLine = (i: number): boolean => visible[i].trim().startsWith('|');

  for (let i = tableEnd + 1; i < lines.length; i++) {
    if (!isPipeLine(i)) continue;
    const start = i;
    while (i + 1 < lines.length && isPipeLine(i + 1)) i++;
    const run = lines.slice(start, i + 1).map(splitTableRow);
    if (run.length > 1 && isDelimiterRow(run[1])) {
      if (run[0].length === width) break;
      continue;
    }
    const found = run.flatMap((cells, k) => (cells.length === width && !isDelimiterRow(cells) ? [start + k] : []));
    if (found.length === 0) continue;
    for (const line of found) rowLines.push(line);
    lastLine = i;
  }

  const split = rowLines.length > parsed.value.rows.length;
  if (!split) return { ok: true, value: { ...parsed.value, lines, headerIdx, rowLines, lastLine, split } };
  const joined = parseMarkdownTable([headerIdx, headerIdx + 1, ...rowLines].map((i) => lines[i]).join('\n'));
  if (!joined.ok) return joined;
  return { ok: true, value: { ...joined.value, lines, headerIdx, rowLines, lastLine, split } };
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
 * and the highest numeric `#` in the table, rows below a gap included (`parseSplitTable`), so the next number skips
 * every numeric `#` the table already holds, pruned or not: a table whose older rows were moved to STATE-ARCHIVE.md by `state prune --keep-recent-quick`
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
 * Rows below a gap count (#6389, `parseSplitTable`): the row goes below the last
 * of them, so table order stays append order and a later
 * `state prune --keep-recent-quick` archives the oldest rows, never this one.
 */
export function appendQuickTaskRow(
  stateContent: string,
  fields: QuickTaskFields,
): Result<{ content: string; row: string; variant: string; warnings: string[] }> {
  const section = selectQuickTasksSection(stateContent);
  if (!section) {
    return { ok: false, reason: QUICK_TASKS_SECTION_ABSENT };
  }

  const parsed = parseSplitTable(section.body);
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }

  const match = matchTableSchema(parsed.value.columns);
  if (!match || match.id !== 'QuickTasks') {
    return {
      ok: false,
      reason: `unrecognized Quick Tasks schema (columns: ${printableArg(parsed.value.columns.join(' | '))})`,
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
  // A later pipe line that is no row of this table (a second table, a one-pipe
  // note) is left below the new row (review of #6561).
  const { lines, lastLine } = parsed.value;
  const newLines = [
    ...lines.slice(0, lastLine + 1),
    row,
    ...lines.slice(lastLine + 1),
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

  const parsed = parseSplitTable(section.body);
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
  // Only the lines of the table that was parsed are replaced, each in place: a
  // SECOND table in the section (a `#### Notes` subsection or a trailing table
  // after a blank line) is not this table (#3730 review). Rows below a gap are
  // (#6389), so they migrate too: left in the old shape, no later append or
  // prune would count them.
  const newLines = [...parsed.value.lines];
  const { headerIdx, rowLines } = parsed.value;
  const header = `| ${canonical.join(' | ')} |`;
  // Widths match workflows/quick.md's canonical template byte-for-byte
  // (#3730 review): its delimiter is max(3, len+2) per column.
  const delimiter = `| ${canonical.map((c) => '-'.repeat(Math.max(3, c.length + 2))).join(' | ')} |`;
  newLines[headerIdx] = header;
  newLines[headerIdx + 1] = delimiter;
  rowLines.forEach((line, k) => { newLines[line] = rows[k]; });
  const newBody = newLines.join(eol);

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
 * Mirrors `appendQuickTaskRow`'s contract (`selectSectionToRemoveRowsFrom` ->
 * `parseMarkdownTable` of the `visibleLines` -> `matchTableSchema` pipeline, same fail-loud posture,
 * same EOL-detect-before-split handling) rather than inventing a second one:
 *   - no "Quick Tasks Completed" heading -> `{ok:false, reason:
 *     QUICK_TASKS_SECTION_ABSENT}` (no-op; a STATE.md without the section has
 *     nothing to reset — per #2142 design doc §40, behavior table row 5, the
 *     section is created lazily by quick.md Step 7b and is absent from
 *     templates/state.md, so absence is the common path, not an anomaly.
 *     Callers MUST treat this sentinel as silent — never surface it as a
 *     `preservation_warnings` entry).
 *   - the section body doesn't parse as a GFM table -> `{ok:false, reason}`.
 *   - a Quick Tasks table above the selected one cannot be read ->
 *     `{ok:false, reason}`: the cleared rows would be an older milestone's.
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

  const selected = selectSectionToRemoveRowsFrom(stateContent);
  if (!selected.ok) return selected;
  const section = selected.value;

  const visible = visibleLines(section.body);
  const parsed = parseMarkdownTable(visible.join('\n'));
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }

  const match = matchTableSchema(parsed.value.columns);
  if (!match || match.id !== 'QuickTasks') {
    // Refuse the reset — keep every row, caller-owned content is untouched.
    return {
      ok: false,
      reason: `unrecognized Quick Tasks schema (columns: ${printableArg(parsed.value.columns.join(' | '))})`,
    };
  }

  const cleared = parsed.value.rows.length;

  // Detect the section's EOL BEFORE splitting on /\r?\n/ (which discards it) —
  // exactly `appendQuickTaskRow`'s convention — so a CRLF document is not
  // downgraded to mixed EOL by the rejoin below.
  const eol = /\r\n/.test(section.body) ? '\r\n' : '\n';
  const lines = section.body.split(/\r?\n/);

  // The header parseMarkdownTable took (same predicate, same visible lines), so it
  // is always found and is followed by the delimiter row.
  const headerIdx = visible.findIndex(isTableHeaderLine);

  let lastTableLineIdx = headerIdx + 1; // delimiter row, when there are zero data rows
  for (let i = headerIdx + 2; i < lines.length; i++) {
    if (!visible[i].trim().startsWith('|')) break;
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
 * `appendQuickTaskRow`'s (`selectSectionToRemoveRowsFrom`), with its fail-loud posture and nothing modified on failure:
 * no section, also in an empty or whitespace-only document -> `QUICK_TASKS_SECTION_ABSENT` (`pruneCore` reads it as
 * nothing to prune); not a table, a ragged row, or rows below a gap (`parseSplitTable`) -> `quick-tasks table: ...`,
 * and so is an unreadable Quick Tasks table above the selected one, which is then an older milestone's (the newest
 * stands on top) and does not hold the oldest live rows; an unknown header -> `unrecognized Quick Tasks schema (...)`;
 * also non-string input or a `keepRecent` that is not a whole number >= 0. Only the removed row lines leave the
 * document: a row is its text plus its own `\r` (CRLF), and its `\n` goes with it, except that an unterminated last
 * line of the document goes alone so the line before keeps its terminator. Header, delimiter, kept rows, EOLs and prose
 * are untouched. Returns the new content (the same string when nothing moves), the moved rows (`archived`), the header
 * and delimiter lines (all split on `\n` only, `\r` kept), the variant label and the number of rows kept.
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

  const selected = selectSectionToRemoveRowsFrom(stateContent);
  if (!selected.ok) return selected;
  const section = selected.value;
  const parsed = parseSplitTable(section.body);
  if (!parsed.ok) {
    return { ok: false, reason: `quick-tasks table: ${parsed.reason}` };
  }
  const match = matchTableSchema(parsed.value.columns);
  if (!match || match.id !== 'QuickTasks') {
    return {
      ok: false,
      reason: `unrecognized Quick Tasks schema (columns: ${printableArg(parsed.value.columns.join(' | '))})`,
    };
  }

  // The parsed table's lines: its header (found with the parser's own test), delimiter and rows. They are cut from
  // `stateContent`, not from `section.body`, which is trimEnd()-ed and could drop the last row's own ending.
  const { headerIdx, split } = parsed.value;
  if (split) {
    return { ok: false, reason: 'quick-tasks table: a blank line or other text splits its rows' };
  }
  const starts = splitLinesWithOffsets(stateContent.slice(section.bodyStart)).map((l) => section.bodyStart + l.start);
  const lineAt = (i: number): string => stateContent.slice(starts[i], starts[i + 1]).replace(/\n$/, '');
  const rows = parsed.value.rows.map((_, k) => lineAt(headerIdx + 2 + k));
  const header = lineAt(headerIdx);
  const delimiter = lineAt(headerIdx + 1);

  const moveCount = Math.max(0, rows.length - keepRecent);
  const kept = rows.length - moveCount;
  if (moveCount === 0) {
    return { ok: true, value: { content: stateContent, archived: [], header, delimiter, variant: match.label, kept } };
  }
  return {
    ok: true,
    value: {
      content: stateContent.slice(0, starts[headerIdx + 2]) + stateContent.slice(starts[headerIdx + 2 + moveCount] ?? stateContent.length),
      archived: rows.slice(0, moveCount),
      header,
      delimiter,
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

/** Header names that identify a table's requirement-ID column, in any position. */
const REQUIREMENT_ID_HEADER_RE = /^(?:requirement(?:[-\t ]*id)?|req[-\t ]?id|req(?:uirement)?[\t ]*#|id|req)$/i;

/**
 * `#` and `Key` head row counters, question lists and decision registers as often
 * as requirement tables, so they name an ID column only weakly (`weakIdIndex`):
 * beside a Status column, and only when a cell of that column is a requirement ID
 * (`REQ-02`), never a bare row number.
 */
const WEAK_ID_HEADER_RE = /^(?:#|key)$/i;

/**
 * Per-line "inside fenced code" flags, over the sectionizer's one fence grammar
 * (`scanFencedBlocks`, the one `tokenizeHeadings` applies): a line of inline code
 * such as ` ```npm test``` ` opens nothing. A table inside a fence is example
 * text, never a document table. An unclosed fence runs to the end of the text.
 * Exported for the parity test.
 */
export function fencedLineFlags(lines: LineOffset[]): boolean[] {
  const flags = lines.map(() => false);
  for (const { openLineIdx, closeLineIdx } of scanFencedBlocks(lines.map((l) => l.line))) {
    flags.fill(true, openLineIdx, closeLineIdx === -1 ? lines.length : closeLineIdx + 1);
  }
  return flags;
}

/**
 * Per-line "inside an HTML comment" flags: a line that starts inside a
 * `<!-- ... -->` span, or whose first non-blank text opens one. A table there is
 * commented-out text, never a document table. Fenced lines never open or close a
 * comment (a `<!--` inside a code fence is example text), and a `<!--` in the
 * middle of a prose or table-cell line opens nothing (#6651): only a line whose
 * first non-blank text is `<!--` starts a comment, so an unclosed `<!--` quoted
 * in prose cannot hide every later table.
 */
function htmlCommentLineFlags(lines: LineOffset[], fenced: boolean[]): boolean[] {
  const flags: boolean[] = [];
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) {
      flags.push(false);
      continue;
    }
    const step = scanCommentLine(lines[i].line, inComment);
    flags.push(step.commentLine);
    inComment = step.inComment;
  }
  return flags;
}

/**
 * The comment rule for one line outside a fence: whether it is a comment line, and whether a comment is still open
 * after it. Shared by `htmlCommentLineFlags` and `hiddenLineStarts`.
 */
function scanCommentLine(line: string, inComment: boolean): { commentLine: boolean; inComment: boolean } {
  const commentLine = inComment || line.trim().startsWith('<!--');
  if (!commentLine) return { commentLine, inComment };
  let open = inComment;
  let pos = 0;
  while (pos < line.length) {
    const at = line.indexOf(open ? '-->' : '<!--', pos);
    if (at === -1) break;
    open = !open;
    pos = at + (open ? 4 : 3);
  }
  return { commentLine, inComment: open };
}

/**
 * #6643: the start offset of every line of `text` that is inside an HTML comment or a CLOSED code fence: example or
 * removed text. One pass, so a fence delimiter inside a comment and a comment marker inside a fence mean nothing.
 * A stray opener must not hide a real table below it: an unclosed fence ends the pass, and a comment that is never
 * closed covers its own line only, so closed fences below it still count.
 */
export function hiddenLineStarts(text: string): Set<number> {
  return readHiddenLines(text).hidden;
}

/**
 * #7265: `hiddenLineStarts`, and whether the pass ended at a fence line outside comments that no line closes.
 * `listMarkerOpeners`: a fence may also open after a list marker, as in `scanFencedBlocks`.
 */
export function readHiddenLines(text: string, { listMarkerOpeners = false }: { listMarkerOpeners?: boolean } = {}): { hidden: Set<number>; openFence: boolean } {
  const lines = splitLinesWithOffsets(text);
  const hidden = new Set<number>();
  let inComment = false;
  const lastCommentEnd = lines.reduce((last, { line }, i) => (line.includes('-->') ? i : last), -1);
  for (let i = 0; i < lines.length; i++) {
    const step = scanCommentLine(lines[i].line, inComment);
    inComment = step.inComment && i < lastCommentEnd;
    if (step.commentLine) {
      hidden.add(lines[i].start);
      continue;
    }
    const width = listMarkerOpeners ? listFenceStart(lines[i].line, null) : 0;
    const opener = matchFenceDelimiter(lines[i].line.slice(width));
    if (opener === null || !opener.canOpen) continue;
    const closes = (line: string): boolean => matchFenceDelimiter(line.slice(listFenceStart(line, width)))?.closes(opener) === true;
    let close = i + 1;
    while (close < lines.length && !closes(lines[close].line)) close++;
    if (close === lines.length) return { hidden, openFence: true };
    for (; i < close; i++) hidden.add(lines[i].start);
    hidden.add(lines[close].start);
  }
  return { hidden, openFence: false };
}

/**
 * #7265: the view that `roadmap analyze` reads; the phase-table writers (`roadmap update-plan-progress`,
 * `phase complete`, `phase add`, `phase add-batch`, `phase insert`) pass over the same examples (`exampleRanges`). A copy of `content` of the same length in which the lines of each
 * example (see `exampleCloser`) are spaces and every other fence delimiter run is the letter `x`; `\r` and `\n` stay,
 * so an offset in the view is an offset in `content`. No delimiter is left, so the heading reader hides nothing on
 * the view. Only the run of a stray delimiter is replaced, so a `-->` or `<!--` beside it stays, and not by spaces,
 * so the text after it does not become a heading, a list entry or a table row.
 */
export function blankFencedCode(content: string): string {
  return typeof content === 'string' ? scanExamples(content).view : '';
}

/** The character range of each example in `content`, in order: from the opener's line to the end of the closer's. */
export function exampleRanges(content: string): { start: number; end: number }[] {
  const lines = content.split('\n');
  const starts: number[] = [];
  lines.reduce((at, line) => { starts.push(at); return at + line.length + 1; }, 0);
  // The closer's line break (`\r\n` or `\n`) is not part of the range.
  return scanExamples(content).examples.map(([first, last]) => ({ start: starts[first], end: starts[last] + lines[last].replace(/\r$/, '').length }));
}

/** The one scan for examples: the view, and the first and last line of each example. */
function scanExamples(content: string): { view: string; examples: [number, number][] } {
  const lines = content.split('\n');
  const examples: [number, number][] = [];
  const blank = (text: string): string => text.replace(/[^\r]/g, ' ');
  const lastCommentEnd = lines.reduce((last, line, i) => (line.includes('-->') ? i : last), -1);
  const fences: FenceLine[] = lines.flatMap((text, line) => {
    const delimiter = matchFenceDelimiter(text);
    return delimiter === null ? [] : [{ line, indent: text.search(/\S/), delimiter }];
  });
  const commentEndAfter = firstLineAfter(lines, (line) => line.includes('-->'));
  // One finder per indent an opener has: the next line that starts left of it.
  const dedentAfter = new Map<number, (at: number) => number>();
  let inComment = false;
  let k = 0;
  for (let i = 0; i < lines.length; i++) {
    while (k < fences.length && fences[k].line < i) k++;
    const fence = fences[k]?.line === i ? fences[k] : null;
    let close = -1;
    if (fence?.delimiter.canOpen && !(inComment && lines[i].includes('-->'))) {
      const { indent } = fence;
      let dedent = dedentAfter.get(indent);
      if (dedent === undefined) {
        dedent = firstLineAfter(lines, (line) => { const left = line.search(/\S/); return left !== -1 && left < indent; });
        dedentAfter.set(indent, dedent);
      }
      close = exampleCloser(fences, k, Math.min(dedent(i), inComment ? commentEndAfter(i) : lines.length));
    }
    if (close === -1) {
      inComment = scanCommentLine(lines[i], inComment).inComment && i < lastCommentEnd;
      if (fence !== null) lines[i] = lines[i].replace(/`{3,}|~{3,}/, (run) => 'x'.repeat(run.length));
      continue;
    }
    examples.push([i, close]);
    // Comment markers inside an example mean nothing, so `inComment` stands.
    for (; i < close; i++) lines[i] = blank(lines[i]);
    lines[close] = blank(lines[close]);
  }
  return { view: lines.join('\n'), examples };
}

/**
 * #7265, what an example is: a pair of delimiter lines that is one block beyond doubt. The opener is indented 0 to
 * 3 spaces; the closer is the next line that closes it at the same indent; no non-blank line between them starts
 * left of that indent, and none is an opener with an info string of the same character and at least the same
 * length. Both are outside HTML comments, or both inside the same one. In doubt (-1) the opener is no opener.
 */
function exampleCloser(fences: FenceLine[], k: number, stop: number): number {
  const { indent, delimiter: opener } = fences[k];
  // Only delimiter lines are looked at; `stop` is the first line left of the indent or, in a comment, ending it.
  for (let j = k + 1; j < fences.length && fences[j].line < stop; j++) {
    const { line, indent: left, delimiter } = fences[j];
    if (left === indent && delimiter.closes(opener)) return line;
    if (delimiter.canOpen && delimiter.trailing.trim() !== '' && delimiter.char === opener.char && delimiter.len >= opener.len) return -1;
  }
  return -1;
}

/** A delimiter line of a fence: its index, the column it starts at, and the delimiter. */
interface FenceLine { line: number; indent: number; delimiter: FenceDelimiter }

/** The first index after `at` whose line `matches`, else the line count. `at` must not decrease between calls. */
function firstLineAfter(lines: string[], matches: (line: string) => boolean): (at: number) => number {
  let found = -1;
  return (at) => {
    if (found <= at) {
      found = at + 1;
      while (found < lines.length && !matches(lines[found])) found++;
    }
    return found;
  };
}

/** A requirement ID cell: one token with a digit (`REQ-02`, `AUTH-1`, `R2.1`), never a sentence. */
const REQUIREMENT_ID_CELL_RE = /^(?=[^\s]*\d)[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A requirement-ID cell as the readers compare it: trimmed, with the emphasis
 * and code marks a hand-written table wraps an ID in (`**REQ-02**`, `` `REQ-02` ``)
 * stripped. The ONE normalisation behind ID-shape detection, the row matchers
 * of every `updateTraceabilityCell` caller and `traceabilityRowExists` (#6651),
 * so a cell that binds a table also matches its row.
 */
export function normalizeRequirementIdCell(cell: string): string {
  return stripEdgeMarks(String(cell).trim()).trim();
}

/**
 * `text` without its leading and trailing runs of `*`, `_` and backtick, by two
 * index scans (the alternation regex `/^[*_`]+|[*_`]+$/g` retries the trailing
 * run from every start of a long mark run: quadratic, #6651). `onProbe`, when
 * given, is called once per character inspected, so a test can count the work.
 */
export function stripEdgeMarks(text: string, onProbe?: () => void): string {
  const isMark = (code: number): boolean => code === 42 || code === 95 || code === 96;
  let from = 0;
  let to = text.length;
  while (from < to) {
    onProbe?.();
    if (!isMark(text.charCodeAt(from))) break;
    from++;
  }
  while (to > from) {
    onProbe?.();
    if (!isMark(text.charCodeAt(to - 1))) break;
    to--;
  }
  return text.slice(from, to);
}

/**
 * The `updateTraceabilityCell` failure reason when the ID matches more than one row of a table whose column 0
 * competes with its requirement-ID column (#6651): nothing is written and callers report the requirement as refused.
 */
export const AMBIGUOUS_REQUIREMENT_ROW = 'ambiguous requirement row';

/** True when the traceability ID cell `cell` names requirement `id` (case-insensitive, marks stripped). */
export function requirementIdMatches(cell: string, id: string): boolean {
  return normalizeRequirementIdCell(cell).toLowerCase() === normalizeRequirementIdCell(id).toLowerCase();
}

/** True when `cell` (trimmed, emphasis/code marks stripped) is shaped like a requirement ID. */
function isRequirementIdCell(cell: string): boolean {
  return REQUIREMENT_ID_CELL_RE.test(normalizeRequirementIdCell(cell));
}

interface RequirementTable {
  /** Char range of the table: header line start .. end of its last row line (incl. EOL). */
  start: number;
  end: number;
  /** Header text of the requirement-ID column and its 0-based position. */
  idColumn: string;
  idIndex: number;
  /** The columns, besides `idIndex`, that may hold the ID in a descriptive-only table (column 0 plus every bare `Requirement` / `Req` column, see `idColumnOf`): a row matches by any of these cells. Unset otherwise. */
  altIdIndexes?: number[];
  /** The ranking tier that bound the table (1 specific header, 2 generic header, 3 the column whose cells score highest as requirement IDs, the first column on a tie); set by `rankedRequirementTables`. */
  tier?: 1 | 2 | 3;
  /** The scanned table this range came from, so a reader never searches the scan for it again. */
  scanned: ScannedTable;
}

/** A bare `ID` header names no domain: decision logs and risk registers carry it too. */
const BARE_ID_HEADER_RE = /^id$/i;

/** Requirement-ID headers that name no requirement domain (`ID`, `Req`): risk registers and decision logs use them too. */
const GENERIC_ID_HEADER_RE = /^(?:id|req)$/i;

/** One GFM table found outside fenced code and HTML comments, with its body rows read lazily. */
interface ScannedTable {
  start: number;
  end: number;
  columns: string[];
  /** Body-row line range `[bodyFrom, bodyTo)` in the scan's `lines`. */
  bodyFrom: number;
  bodyTo: number;
  rows?: string[][];
  /** The requirement-ID column among the table's named candidates; -1 when it has none. Computed once. */
  idIndex?: number;
  /** The `#` / `Key` column that holds a requirement ID, -1 when none does. Computed once. */
  weakIdIndex?: number;
  /** The columns, besides the primary, that also claim the ID in a descriptive-only table (see `idColumnOf`); unset otherwise. */
  altIdIndexes?: number[];
}

interface TableScan {
  text: string;
  lines: LineOffset[];
  tables: ScannedTable[];
}

/**
 * Every table OUTSIDE fenced code and HTML comments in `text`, in document
 * order. Pure in `text`: each public entry scans once and passes the scan down
 * to the rankers and readers, so one call never re-derives the line split,
 * fence and comment flags or table discovery.
 */
function scanTables(text: string): TableScan {
  const lines = splitLinesWithOffsets(text);
  const fencedOnly = fencedLineFlags(lines);
  const commented = htmlCommentLineFlags(lines, fencedOnly);
  const fenced = fencedOnly.map((f, k) => f || commented[k]);
  const tables: ScannedTable[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    if (!isTableHeaderLine(lines[i].line)) continue;
    const next = lines[i + 1];
    if (next === undefined || fenced[i + 1] || !next.line.trim().startsWith('|')) continue;
    const columns = splitTableRowRanges(lines[i].line, lines[i].start).map((r) => unescapeCellText(text.slice(r.start, r.end)));
    const delimiterCells = splitTableRow(next.line);
    if (!isDelimiterRow(delimiterCells) || delimiterCells.length !== columns.length) continue;
    let j = i + 2;
    while (j < lines.length && !fenced[j] && lines[j].line.trim().startsWith('|')) j++;
    tables.push({ start: lines[i].start, end: j < lines.length ? lines[j].start : text.length, columns, bodyFrom: i + 2, bodyTo: j });
    // The body rows belong to this table; none of them opens another.
    i = j - 1;
  }
  return { text, lines, tables };
}

/** The table's body rows as cell arrays (a repeated delimiter row is not data). */
function bodyRowsOf(scan: TableScan, table: ScannedTable): string[][] {
  if (table.rows === undefined) {
    table.rows = scan.lines
      .slice(table.bodyFrom, table.bodyTo)
      .map((l) => splitTableRow(l.line))
      .filter((cells) => !isDelimiterRow(cells));
  }
  return table.rows;
}

/**
 * How much a cell looks like a requirement ID: a cell with a letter and a digit
 * (`KNOWN-01`) scores 2, a bare number (a row counter) 1, anything else (`TBD`,
 * `[REQ-ID]`, `—`, a sentence) 0.
 */
function requirementIdCellScore(cell: string): number {
  if (!isRequirementIdCell(cell)) return 0;
  return /[A-Za-z]/.test(normalizeRequirementIdCell(cell)) ? 2 : 1;
}

/** A candidate ID column's body cells: how many score 2 (`REQ-02`) and how many score 1 (a bare row number). */
function idCellCounts(rows: string[][], i: number): [number, number] {
  let strong = 0;
  let bare = 0;
  for (const r of rows) {
    const score = requirementIdCellScore(r[i] ?? '');
    if (score === 2) strong++;
    else if (score === 1) bare++;
  }
  return [strong, bare];
}

/** A bare `Requirement` / `Req` header may head a description column; every other named header (`ID`, `REQ-ID`, `Req #`, `#`, `Key`) heads the ID itself. */
const DESCRIPTIVE_ID_HEADER_RE = /^(?:requirement|req)$/i;

/** How strongly a header names the ID, lower first: `ID` / `REQ-ID` 0, bare `Requirement` / `Req` 1, `#` / `Key` 2, no name 3. */
function idHeaderRank(table: ScannedTable, i: number): number {
  const header = table.columns[i].trim();
  if (WEAK_ID_HEADER_RE.test(header)) return 2;
  if (DESCRIPTIVE_ID_HEADER_RE.test(header)) return 1;
  return REQUIREMENT_ID_HEADER_RE.test(header) ? 0 : 3;
}

/**
 * The best ID column among `candidates` (#6651): the one with the most
 * requirement-ID cells (`REQ-02`), then the most bare row numbers, then the
 * strongest naming header (`idHeaderRank`), then the leftmost. Real IDs rank
 * before any count of row numbers, so a row counter never outranks them.
 */
function bestIdColumn(table: ScannedTable, rows: string[][], candidates: number[]): number {
  let best = -1;
  let bestKey: number[] = [];
  for (const i of [...candidates].sort((a, b) => a - b)) {
    const [strong, bare] = idCellCounts(rows, i);
    const key = [strong, bare, -idHeaderRank(table, i)];
    const at = key.findIndex((v, k) => v !== bestKey[k]);
    if (best === -1 || key[at] > bestKey[at]) {
      best = i;
      bestKey = key;
    }
  }
  return best;
}

/**
 * The `#` / `Key` column of `table` that holds requirement IDs: of its `#` /
 * `Key` columns with a requirement ID cell (`REQ-02`; a bare row number is not
 * one), the `bestIdColumn`; -1 when none has one. The one choice `weakIdIndex`
 * and `idColumnOf` share.
 */
function weakColumnOf(scan: TableScan, table: ScannedTable): number {
  if (table.weakIdIndex === undefined) {
    const rows = bodyRowsOf(scan, table);
    const weak = table.columns.map((_, i) => i).filter((i) => WEAK_ID_HEADER_RE.test(table.columns[i].trim()) && idCellCounts(rows, i)[0] > 0);
    table.weakIdIndex = weak.length === 0 ? -1 : bestIdColumn(table, rows, weak);
  }
  return table.weakIdIndex;
}

/**
 * The `#` / `Key` ID column of a table with no named requirement-ID header and
 * a `column` (`Status`) column (`weakColumnOf`): a numbered question list or
 * decision log is not a requirement table (#6651). -1 otherwise, and always -1
 * when the caller reads tables without a Status column (`column` null).
 */
function weakIdIndex(scan: TableScan, table: ScannedTable, column: string | null): number {
  if (column === null || !table.columns.includes(column)) return -1;
  return weakColumnOf(scan, table);
}

/**
 * The requirement-ID column of `table` among its named candidates (header
 * matches `REQUIREMENT_ID_HEADER_RE`), or -1: `bestIdColumn` of the named
 * columns, so one placeholder row cannot push the choice onto a description
 * column and row numbers never outrank real IDs (#6651). The `#` / `Key`
 * column `weakColumnOf` picks competes too, and so does an unnamed column 0
 * holding a requirement ID (`| | ID | Status |`), last on ties.
 * When every named column is a bare `Requirement` / `Req` (which may head a
 * description), no score can say which cell holds the ID: the claimants are
 * column 0 (named or not: `Ref`, `Code`, `Phase`) and every named column,
 * `table.altIdIndexes` is those minus the column the score picks as
 * primary (a `#` / `Key` column between them can win, then all are alternates),
 * and a row belongs to a requirement when ANY of those cells holds the ID
 * (`rowIdCells`), decided per row; more than one such row is ambiguous.
 */
function idColumnOf(scan: TableScan, table: ScannedTable): number {
  if (table.idIndex !== undefined) return table.idIndex;
  const allIndexes = table.columns.map((_, i) => i);
  const named = allIndexes.filter((i) => REQUIREMENT_ID_HEADER_RE.test(table.columns[i].trim()));
  if (named.length === 0) {
    table.idIndex = -1;
    return -1;
  }
  const descriptiveOnly = named.every((i) => DESCRIPTIVE_ID_HEADER_RE.test(table.columns[i].trim()));
  const rows = bodyRowsOf(scan, table);
  const weak = weakColumnOf(scan, table);
  const unnamedFirst = !named.includes(0) && weak !== 0 && idCellCounts(rows, 0)[0] > 0;
  // One column that names the ID and nothing else shaped like one beside it: nothing to choose between.
  const candidates = [...named, ...(weak !== -1 ? [weak] : []), ...(unnamedFirst ? [0] : [])];
  const best = candidates.length === 1 ? candidates[0] : bestIdColumn(table, rows, candidates);
  // The claimants (column 0 and every bare `Requirement` / `Req` column, column 0 included when it is one) minus the
  // winner are the alternates, so the any-cell rule holds per row whichever column the score picks (a score decides
  // nothing about which cell carries the ID, #6651 r25, r27, r29).
  if (descriptiveOnly) {
    const alts = [...new Set([0, ...named])].filter((i) => i !== best);
    if (alts.length > 0) table.altIdIndexes = alts;
  }
  table.idIndex = best;
  return best;
}

/**
 * The cells of `cells` that may hold the row's requirement ID: the primary ID column, then each alternate column
 * whose cell is itself shaped like an ID (`Phase 1` in a `Phase | Requirement` table is not one, #6651 r17).
 */
function rowIdCells(cells: string[], table: RequirementTable): string[] {
  const out = [cells[table.idIndex] ?? ''];
  for (const alt of table.altIdIndexes ?? []) if (isRequirementIdCell(cells[alt] ?? '')) out.push(cells[alt] ?? '');
  return out;
}

/**
 * Whether a row of a ranked table may supply a requirement's row (#6651 r17), the ONE rule the write and the
 * reads share: while a specific-header (tier 1) table with a Status column exists in the scope, a generic-header
 * (tier 2) `ID` / `Req` table (a risk or decisions register) supplies a row only under an explicit Traceability
 * heading and only for an ID the document lists as a `- [ ] **ID**` checkbox requirement (`text` is the whole
 * document: the checkboxes sit outside the heading's slice). With no tier-1 table, every ranked row counts.
 */
function rowAdmission(ranked: RequirementTable[], headed: boolean, text: string): (table: RequirementTable, idCells: string[]) => boolean {
  if (!ranked.some((t) => t.tier === 1)) return () => true;
  let known: Set<string> | null = null;
  return (table, idCells) => {
    if (table.tier !== 2) return true;
    if (!headed) return false;
    known ??= checkboxRequirementIds(text);
    const ids = known;
    return idCells.some((cell) => ids.has(normalizeRequirementIdCell(cell).toLowerCase()));
  };
}

/**
 * Tiers (1) (`generic: false`) and (2) (`generic: true`) of the ranking: the
 * table's ID column when it has a named requirement-ID header of that tier (a
 * table with any SPECIFIC header is tier 1, else tier 2), and `column` when one
 * is required; -1 otherwise.
 */
function namedIdIndex(scan: TableScan, table: ScannedTable, column: string | null, headed: boolean, generic: boolean): number {
  const named = table.columns.filter((c) => REQUIREMENT_ID_HEADER_RE.test(c.trim()));
  if (named.length === 0) return generic ? weakIdIndex(scan, table, column) : -1;
  if (named.every((c) => GENERIC_ID_HEADER_RE.test(c.trim())) !== generic) return -1;
  if (column !== null && !table.columns.includes(column)) return -1;
  const idIndex = idColumnOf(scan, table);
  if (generic && !headed && BARE_ID_HEADER_RE.test(table.columns[idIndex].trim()) && !table.columns.includes(column ?? 'Status')) return -1;
  return idIndex;
}

/**
 * The ID column of a table under `## Traceability` with no named requirement-ID
 * header (tier 3): the column whose body cells score highest as IDs
 * (`requirementIdCellScore`), column 0 on a tie (including no ID-shaped cell at
 * all). A `| Done | Item | Phase | Status |` table with `☐ | REQ-01 |` rows binds
 * `Item`, not the checkbox column (#2203). The one choice every read and write shares.
 */
function unnamedIdIndex(scan: TableScan, table: ScannedTable): number {
  const rows = bodyRowsOf(scan, table);
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < table.columns.length; i++) {
    const score = rows.reduce((n, r) => n + requirementIdCellScore(r[i] ?? ''), 0);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

function asRequirementTable(table: ScannedTable, idIndex: number): RequirementTable {
  const alts = table.altIdIndexes;
  return { start: table.start, end: table.end, idColumn: table.columns[idIndex], idIndex, ...(alts !== undefined ? { altIdIndexes: alts } : {}), scanned: table };
}

/**
 * The ONE traceability-table ranking every read and write goes through (#6651),
 * best first, outside fenced code and HTML comments, for tables with `column`
 * (`Status`): (1) a SPECIFIC requirement-ID header (Requirement / Requirement-ID /
 * REQ-ID / Req #, any position); (2) a generic `ID` / `Req` header (a bare `ID`
 * unheaded counts only beside `column`), or a `#` / `Key` header beside `column`
 * whose cells include a requirement ID (`weakIdIndex`); (3) only when `headed` (the
 * text is the slice under an explicit `## Traceability` heading), any table with
 * `column`, the ID in the column whose cells score highest as IDs, the first
 * column on a tie (`unnamedIdIndex`: `Item`, `Feature`). The ID column within a
 * named table is `idColumnOf`'s pick. A caller holding a requirement ID binds the FIRST ranked
 * table admitted by `rowAdmission` whose ID column holds it, so a Status-less `| Requirement | Description |`
 * catalog above the `| ID | Phase | Status |` table cannot take the write away.
 */
function rankedRequirementTables(scan: TableScan, column: string, headed: boolean): RequirementTable[] {
  const ranked: RequirementTable[] = [];
  for (const generic of [false, true]) {
    for (const table of scan.tables) {
      const idIndex = namedIdIndex(scan, table, column, headed, generic);
      if (idIndex !== -1) ranked.push({ ...asRequirementTable(table, idIndex), tier: generic ? 2 : 1 });
    }
  }
  if (headed) {
    const rankedStarts = new Set(ranked.map((r) => r.start));
    for (const table of scan.tables) {
      if (table.columns.includes(column) && !rankedStarts.has(table.start)) ranked.push({ ...asRequirementTable(table, unnamedIdIndex(scan, table)), tier: 3 });
    }
  }
  return ranked;
}

/**
 * The tables `hasRequirementTable` (its only consumer) looks in: the ranked
 * tables WITH a Status column of the best tier present (a lower-tier `ID` /
 * `Req` risk or decision register does not make the document "have a table"
 * while a better-tier requirement table exists); else, when the text has
 * none, the first named requirement-ID table without one (#5844: a row there is
 * still a row). A Status-less catalog is NOT consulted once a Status table
 * exists: it does not make the document "have a table" and does not stand in
 * for a Status table. The row reads (`traceabilityRowExists`,
 * `traceabilityRowIds`) go through `traceabilityRowIdCells`, which walks the
 * ranked tables through `rowAdmission` and then the first Status-less table.
 */
function traceabilityTables(scan: TableScan, headed: boolean, admit?: (table: RequirementTable) => boolean): RequirementTable[] {
  const withStatus = rankedRequirementTables(scan, 'Status', headed).filter((t) => admit === undefined || admit(t));
  if (withStatus.length > 0) return withStatus.filter((t) => t.tier === withStatus[0].tier);
  return statuslessRequirementTables(scan, headed).filter((t) => admit === undefined || admit(t)).slice(0, 1);
}

/**
 * The lower-cased IDs of the `- [ ] **ID**` / `- [x] **ID**` checkbox
 * requirements in `text`: the requirement evidence a generic-header table needs
 * outside a `## Traceability` section. Lines inside fenced code or HTML comments
 * are example or commented-out text and name nothing.
 */
function checkboxRequirementIds(text: string): Set<string> {
  const ids = new Set<string>();
  const lines = splitLinesWithOffsets(text);
  const fenced = fencedLineFlags(lines);
  const commented = htmlCommentLineFlags(lines, fenced);
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i] || commented[i]) continue;
    const m = /^[ \t]*-[ \t]*\[[ xX]\][ \t]*\*\*([^*\n]+)\*\*/.exec(lines[i].line);
    if (m !== null) ids.add(normalizeRequirementIdCell(m[1]).toLowerCase());
  }
  return ids;
}

/** The named requirement-ID tables WITHOUT a Status column, tier 1 before tier 2, in document order. */
function statuslessRequirementTables(scan: TableScan, headed: boolean): RequirementTable[] {
  const found: RequirementTable[] = [];
  for (const generic of [false, true]) {
    for (const table of scan.tables) {
      if (table.columns.includes('Status')) continue;
      const idIndex = namedIdIndex(scan, table, null, headed, generic);
      if (idIndex !== -1) found.push({ ...asRequirementTable(table, idIndex), tier: generic ? 2 : 1 });
    }
  }
  return found;
}

/**
 * The text a traceability read or write is scoped to: the slice under
 * REQUIREMENTS.md's first `## Traceability` (or `## Traceability Status`)
 * heading when there is one, else the whole text.
 */
function traceabilityScope(text: string): { headed: boolean; scoped: string; rewrite: (edit: (slice: string) => string) => string } {
  const headings = tokenizeHeadings(text);
  const index = headings.findIndex((h) => h.level === 2 && TRACEABILITY_HEADING_RE.test(h.text));
  if (index === -1) return { headed: false, scoped: text, rewrite: (edit) => edit(text) };
  const range = headingSliceRange(text, headings, index, 2);
  let scoped = text;
  editHeadingSlice(text, range, (slice) => {
    scoped = slice;
    return slice;
  });
  return { headed: true, scoped, rewrite: (edit) => editHeadingSlice(text, range, edit) };
}

/**
 * True when `text` has a traceability table: the binding `updateTraceabilityCell`
 * and `traceabilityRowExists` use, scoped by the same Traceability heading rule.
 * Requirement evidence (#6651, so a document that never had a requirement table
 * keeps the answer it had): under a `## Traceability` heading the heading is the
 * evidence; elsewhere a table headed by a SPECIFIC requirement-ID header counts,
 * and a generic one (`ID`, `Req`, `#`, `Key`) counts only when one of its ID
 * cells names a `- [ ] **ID**` checkbox requirement in the same text, so a
 * decisions, risk or question table with a Status column is not a requirement table.
 */
export function hasRequirementTable(text: string): boolean {
  const { headed, scoped } = traceabilityScope(text);
  const scan = scanTables(scoped);
  if (headed) return traceabilityTables(scan, true).length > 0;
  let checkboxIds: Set<string> | null = null;
  const evidenced = (table: RequirementTable): boolean => {
    if (table.tier === 1) return true;
    checkboxIds ??= checkboxRequirementIds(scoped);
    const known = checkboxIds;
    return bodyRowsOf(scan, table.scanned).some((cells) => rowIdCells(cells, table).some((cell) => known.has(normalizeRequirementIdCell(cell).toLowerCase())));
  };
  return traceabilityTables(scan, false, evidenced).length > 0;
}

/**
 * `updateTableCell` scoped to REQUIREMENTS.md's `## Traceability` (or
 * `## Traceability Status`) section (#2245 F1, #5762): the shipped template puts
 * an `## Out of Scope` table (no `Status` column) before Traceability, so an
 * unscoped call never reaches the real rows. The ONE copy of this slice; the
 * heading rule is the Progress owner's (first level-2 heading outside fenced
 * code, to the next level-1/2 heading). No such heading: the whole text.
 * #6651: the write takes the first `rankedRequirementTables` table, admitted by
 * `rowAdmission`, with a row `match` accepts (a risk register, summary or fenced example never does; a
 * Status-less catalog above it does not block); none with `column` fails with
 * `no requirement table with column: <column>`. `match` gets each row with its
 * candidate ID cell as the third argument; compare it with `requirementIdMatches`. When column 0 or a named column competes
 * with the ID column (`altIdIndexes`), a `match` accepting more than one row
 * writes nothing and fails with `AMBIGUOUS_REQUIREMENT_ROW`.
 */
export function updateTraceabilityCell(
  text: string,
  match: (row: Record<string, string>, index: number, idCell: string) => boolean,
  column: string,
  newValue: string | ((current: string) => string),
): Result<string> {
  const apply = (scoped: string, headed: boolean): Result<string> => {
    const tables = rankedRequirementTables(scanTables(scoped), column, headed);
    if (tables.length === 0) return { ok: false, reason: `no requirement table with column: ${column}` };
    const admitted = rowAdmission(tables, headed, text);
    let firstFailure: Result<string> | null = null;
    // The first ranked table, admitted by `rowAdmission`, whose ID column holds a row `match` accepts takes the write.
    for (const table of tables) {
      // `match` gets the candidate ID cell as its third argument, read by cell POSITION (the same `rowIdCells` the
      // reads use, so a duplicated header cannot make the write and the reads disagree): the primary ID column's cell
      // first, then each ID-shaped alternate's (column 0 / a bare `Requirement` or `Req` column).
      const hasAlternates = (table.altIdIndexes ?? []).some((a) => a !== table.idIndex);
      const matchesRow = (row: Record<string, string>, i: number, cells: string[]): boolean => {
        const idCells = rowIdCells(cells, table);
        if (!admitted(table, idCells)) return false;
        return idCells.some((cell) => match(row, i, cell));
      };
      const slice = scoped.slice(table.start, table.end);
      if (hasAlternates) {
        // Column 0 competes with the requirement-ID column in this table: more than one row the ID could belong to
        // (two rows by either cell, or one by the ID column and another by column 0) is ambiguous and writes nothing (#6651).
        let matched = 0;
        updateTableCell(slice, (row, i, cells) => { if (matchesRow(row, i, cells)) matched += 1; return false; }, column, newValue);
        if (matched > 1) return { ok: false, reason: AMBIGUOUS_REQUIREMENT_ROW };
      }
      const result = updateTableCell(slice, matchesRow, column, newValue);
      if (result.ok) return { ok: true, value: scoped.slice(0, table.start) + result.value + scoped.slice(table.end) };
      firstFailure ??= result;
    }
    return firstFailure ?? { ok: false, reason: 'no matching row' };
  };
  const scope = traceabilityScope(text);
  if (!scope.headed) return apply(text, false);
  let result: Result<string> = { ok: false, reason: 'no matching row' };
  const edited = scope.rewrite((scoped) => {
    result = apply(scoped, true);
    return result.ok ? result.value : scoped;
  });
  return result.ok ? { ok: true, value: edited } : result;
}

/**
 * Row-existence READ for REQUIREMENTS.md's Traceability section (#5844): true
 * when any row of the traceability table has `id` (case-insensitive) in its
 * requirement-ID column, whatever the table's other columns. The Status write
 * answers "is there a row" only for tables with a Status column; this answers
 * it for every table. Scoping mirrors `updateTraceabilityCell` (#6651): the
 * same heading rule, the same ranked rows (`rowAdmission`: beside a tier-1
 * table a generic `ID` / `Req` table counts only for a checkbox requirement,
 * under the heading), then the first table without a Status column (a named
 * one, else under the heading the first at tier 3), and the same ID-cell
 * comparison (`requirementIdMatches`), so a table elsewhere that merely mentions
 * the ID is not a row. An ID matching several rows of a column-0-competing
 * table (`AMBIGUOUS_REQUIREMENT_ROW`) still has rows: true.
 */
export function traceabilityRowExists(text: string, id: string): boolean {
  return traceabilityRowIdCells(text).some((cell) => requirementIdMatches(cell, id));
}

/**
 * The ID-column cells of the Traceability section's rows (marks stripped, case as written, empty cells dropped),
 * read through the same ranking as `traceabilityRowExists` and the Status write (#6651): the tables a row for an
 * ID can bind, and in each the primary ID column and the alternate first column of a column-0-competing table.
 * A cell is returned as written whether or not it is shaped like a requirement ID: a table whose ID column is
 * a description column (the either-cell case) contributes its descriptions. A table elsewhere that merely
 * mentions an ID contributes nothing.
 */
export function traceabilityRowIds(text: string): Set<string> {
  return new Set(traceabilityRowIdCells(text).map((cell) => normalizeRequirementIdCell(cell)).filter((cell) => cell !== ''));
}

/** The ID cells (as written) of every row of the tables `traceabilityRowExists` and `traceabilityRowIds` read. */
function traceabilityRowIdCells(text: string): string[] {
  const { headed, scoped } = traceabilityScope(text);
  const scan = scanTables(scoped);
  const found: string[] = [];
  // Every ranked table row the Status write can bind (`rankedRequirementTables` through `rowAdmission`, the same list, in the same order),
  // then the FIRST Status-less table: a named requirement-ID one, else (under a Traceability heading) the first one at tier 3.
  const ranked = rankedRequirementTables(scan, 'Status', headed);
  const admitted = rowAdmission(ranked, headed, text);
  const statusless = statuslessRequirementTables(scan, headed).slice(0, 1);
  if (statusless.length === 0 && headed) {
    const first = scan.tables.find((table) => !table.columns.includes('Status'));
    if (first !== undefined) statusless.push({ ...asRequirementTable(first, 0), tier: 3 });
  }
  for (const [tables, admit] of [[ranked, admitted], [statusless, () => true]] as const) {
    for (const table of tables) {
      for (const cells of bodyRowsOf(scan, table.scanned)) {
        if (cells.length <= table.idIndex) continue;
        const idCells = rowIdCells(cells, table);
        if (admit(table, idCells)) found.push(...idCells);
      }
    }
  }
  return found;
}

// Consumers: require('../gsd-core/bin/lib/markdown-table.cjs')
// Named CJS exports are the canonical surface (ADR-457 .cts → .cjs build-at-publish).
