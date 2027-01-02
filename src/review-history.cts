/**
 * Review pass history for `/gsd-code-review` (#6699).
 * Every review pass rewrites the phase's single `<NN>-REVIEW.md`, and a re-review is narrowed to the
 * files changed since the last one, so the earlier findings leave the report, later passes number from
 * `CR-01` again, and the fixer reads only the latest pass. This module keeps that history readable:
 *   - `archivePass` copies the report to `<NN>-REVIEW.pass-<k>.md` before a pass overwrites it.
 *   - `computeIdSeed` returns the highest finding number per prefix over every review artifact, so a
 *     later pass can continue numbering instead of reusing an id the disposition ledger already keys on.
 *   - `checkReviewIds` confirms, after a pass wrote the report, that its ids continue past that seed.
 *   - `computeOpenFindings` lists the open findings in fix scope absent from the current report, with
 *     their full text: the ledger's open rows, or with no ledger the earlier passes' findings it lacks.
 * Read-only except `archivePass`, which only ever creates a new file. Subprocess-free; every failure is
 * returned as `{ ok: false, error }`, never thrown. Artifacts are opened without following a link; the CLI
 * refuses a phase directory outside the project's phases tree. ADR-457: compiled to bin/lib/review-history.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { scanFencedBlocks } from './markdown-sectionizer.cjs';
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import { checkPhaseDirPath } from './review-scope.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6699 CJS interop import, as in the sibling modules
import ioMod = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6699 CJS interop import, as in the sibling modules
import phaseLocatorMod = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6699 phase-id.cjs is an export= CommonJS module
import phaseIdMod = require('./phase-id.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7888: cli-exit.cts is an `export =` module
import cliExit = require('./cli-exit.cjs');

const { output, error: cliError } = ioMod;
const { resolvePhase } = phaseLocatorMod;
const { phaseNumberTokenSource } = phaseIdMod;

export const ID_PREFIXES = ['CR', 'BL', 'WR', 'IN'] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];
export type IdSeed = Record<IdPrefix, number>;

export interface Failure {
  ok: false;
  error: string;
}

export interface OpenFinding {
  id: string;
  severity: string;
  title: string | null;
  text: string | null;
  /** The review file `text` came from; null when it could not be resolved. */
  source: string | null;
  /** Why `text` is null; absent when it resolved. */
  reason?: string;
}

export type FixScope = 'critical_warning' | 'all';

/** The most bytes of one review artifact that is read; a larger file is refused, never truncated. */
export const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;

/** A finding number with more digits than this is not an id a reviewer wrote; it never raises the seed. */
const MAX_ID_DIGITS = 6;

const ID_SOURCE = '(CR|BL|WR|IN)-(\\d+)';
// `###` only: the disposition ledger's own ID_RE (execute-phase/steps/code-review-disposition.md) takes no other level, so an id the seed counts is an id the ledger keys on.
const HEADING_ID_RE = new RegExp(`^(###)[ \\t]+${ID_SOURCE}(?:[ \\t]*:[ \\t]*(.*))?[ \\t]*$`);
// allow-adhoc-markdown: the ledger row is the one this module's id-seed contract pins; it needs the id cell and the disposition cell only
const LEDGER_ROW_RE = /^\|\s*((?:CR|BL|WR|IN)-\d+)\s*\|([^|]*)\|\s*([A-Za-z]+)\s*\|/;
const LEDGER_FM_ID_RE = new RegExp(`^\\s*-\\s+id:\\s*${ID_SOURCE}\\s*$`);
const LEDGER_ROW_ID_RE = new RegExp(`^\\|\\s*${ID_SOURCE}\\s*\\|`);
const LEDGER_TITLE_RE = /^# Phase .*: Code Review Disposition\s*$/;
const LEDGER_LEGEND_RE = /^Dispositions: `open` \(/;
// allow-adhoc-markdown: the ledger's own header and separator, as the shipped ledger script reads them
const LEDGER_HEADER_RE = /^\s*\|\s*Finding\s*\|\s*Severity\s*\|\s*Disposition\s*\|\s*Source\s*(\|\s*)?$/;
/** With a `-` in the line, a table separator. */
const SEPARATOR_RE = /^\s*\|[-:|\s]*$/;
const PIPE_RE = /^\s*\|/;

// The padded phase the workflows validate (`^[0-9]+[A-Z]?(\.[0-9]+)*$`): a name must be exactly `<padded>-REVIEW...`, so
// `<padded>-UI-REVIEW.md` and `<padded>-EVAL-REVIEW.md` (the ui-review and eval-review reports) are never this phase's review.
const PADDED = phaseNumberTokenSource();
const REVIEW_NAME_RE = new RegExp(`^${PADDED}-REVIEW\\.md$`);
const PASS_NAME_RE = new RegExp(`^${PADDED}-REVIEW\\.pass-(\\d+)\\.md$`);
const ITER_NAME_RE = new RegExp(`^${PADDED}-REVIEW\\.iter(\\d+)\\.md$`);
const LEDGER_NAME_RE = new RegExp(`^${PADDED}-REVIEW-DISPOSITION\\.md$`);
const FIX_NAME_RE = new RegExp(`^${PADDED}-REVIEW-FIX\\.md$`);
const CARRIED_NAME_RE = new RegExp(`^${PADDED}-REVIEW-CARRIED\\.md$`);

/** A finding the fixer treats as out of `critical_warning` scope: it carries a `**Category:** necessity` line (agents/gsd-code-fixer.md). */
const NECESSITY_RE = /^[ \t]*(?:[-*][ \t]+)?\*\*Category:\*\*[ \t]*necessity\b/im;

const fail = (error: string): Failure => ({ ok: false, error });
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const emptySeed = (): IdSeed => ({ CR: 0, BL: 0, WR: 0, IN: 0 });
const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const SEVERITY_OF_PREFIX: Record<string, string> = { CR: 'critical', BL: 'critical', WR: 'warning', IN: 'info' };

/**
 * One review artifact read whole as bytes: a regular file, never a link, under the size bound. The file is opened with
 * `O_NOFOLLOW` and everything is read through that one descriptor, whose identity must be the one `lstat` saw, so a swap
 * between the check and the read is refused instead of followed. Both stats use `{ bigint: true }`, because a Windows
 * file id exceeds 2^53 and two files can share one Number (#7122).
 */
function readBytes(file: string): { ok: true; bytes: Buffer } | Failure {
  const name = path.basename(file);
  let fd = -1;
  try {
    const before = fs.lstatSync(file, { bigint: true });
    if (before.isSymbolicLink()) return fail(`${name} is a symbolic link`);
    if (!before.isFile()) return fail(`${name} is not a regular file`);
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOCTTY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    if (!st.isFile()) return fail(`${name} is not a regular file`);
    if (st.dev !== before.dev || st.ino !== before.ino) return fail(`${name} changed while it was being read`);
    if (size > MAX_ARTIFACT_BYTES) return fail(`${name} is larger than ${MAX_ARTIFACT_BYTES} bytes`);
    // One byte past the fstat size shows the file grew after the open.
    const buf = Buffer.alloc(size + 1);
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off > size) return fail(`${name} changed while it was being read`);
    return { ok: true, bytes: buf.subarray(0, off) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return fail(`${name} is a symbolic link`);
    return fail(`cannot read ${name}: ${errText(e)}`);
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

/** One review artifact read whole as text: see `readBytes`; a NUL byte is refused. */
function readArtifact(file: string): { ok: true; text: string } | Failure {
  const read = readBytes(file);
  if (!read.ok) return read;
  if (read.bytes.includes(0)) return fail(`${path.basename(file)} is not text (it holds a NUL byte)`);
  return { ok: true, text: read.bytes.toString('utf-8').replace(/\r\n/g, '\n') };
}

/** True for every line that sits inside a fenced code block, delimiters included. */
function fencedLines(lines: string[]): boolean[] {
  const mask: boolean[] = new Array<boolean>(lines.length).fill(false);
  for (const block of scanFencedBlocks(lines)) {
    const end = block.closeLineIdx === -1 ? lines.length - 1 : block.closeLineIdx;
    for (let i = block.openLineIdx; i <= end; i++) mask[i] = true;
  }
  return mask;
}

interface ArtifactFiles {
  review: string[];
  pass: Array<{ n: number; file: string }>;
  iter: Array<{ n: number; file: string }>;
  ledger: string[];
  fix: string[];
}

function listArtifacts(phaseDir: string): { ok: true; files: ArtifactFiles } | Failure {
  let names: string[];
  try {
    names = fs.readdirSync(phaseDir);
  } catch (e) {
    return fail(`cannot read the phase directory: ${errText(e)}`);
  }
  const files: ArtifactFiles = { review: [], pass: [], iter: [], ledger: [], fix: [] };
  for (const name of names.sort()) {
    const full = path.join(phaseDir, name);
    const pass = PASS_NAME_RE.exec(name);
    const iter = ITER_NAME_RE.exec(name);
    if (pass) files.pass.push({ n: Number(pass[1]), file: full });
    else if (iter) files.iter.push({ n: Number(iter[1]), file: full });
    else if (LEDGER_NAME_RE.test(name)) files.ledger.push(full);
    else if (FIX_NAME_RE.test(name)) files.fix.push(full);
    else if (REVIEW_NAME_RE.test(name)) files.review.push(full);
  }
  files.pass.sort((a, b) => b.n - a.n);
  files.iter.sort((a, b) => b.n - a.n);
  return { ok: true, files };
}

/** Raises `seed[prefix]` to `digits` when `digits` is a plausible finding number. */
function raise(seed: IdSeed, prefix: string, digits: string): void {
  if (digits.length > MAX_ID_DIGITS) return;
  const n = Number(digits);
  const p = prefix as IdPrefix;
  if (Number.isSafeInteger(n) && n > seed[p]) seed[p] = n;
}

/** Calls `visit(prefix, digits)` for every finding heading outside a fence. */
function forEachHeadingId(text: string, visit: (prefix: string, digits: string) => void): void {
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  lines.forEach((line, i) => {
    if (fenced[i]) return;
    const m = HEADING_ID_RE.exec(line);
    if (m) visit(m[2], m[3]);
  });
}

/** A ledger row whose disposition is one of the four. */
const isLedgerRow = (line: string): boolean => {
  const m = LEDGER_ROW_RE.exec(line);
  return m !== null && LEDGER_DISPOSITIONS.includes(m[3].toLowerCase());
};

/** The lines of `lines[from, to)` inside a fence that opens and closes there, delimiters included. */
function closedFences(lines: string[], from: number, to: number, into: Set<number>): void {
  for (const block of scanFencedBlocks(lines.slice(from, to))) {
    for (let i = block.openLineIdx; block.closeLineIdx >= 0 && i <= block.closeLineIdx; i++) into.add(from + i);
  }
}

/**
 * The lines of a disposition ledger that hold ledger data, by the rule of execute-phase/steps/code-review-disposition.md
 * (#7394). An unfenced line wins over a fenced one for each generated part. The title is chosen first: one with a ledger
 * header below it, or an unfenced one in a file with no ledger header. The frontmatter is the last block above it that
 * starts with `phase:` and holds a `recorded:` or `titles:` line; the table is under the ledger's four-column header,
 * before the first legend; the legend is the first one below it. Rows are the lines of the ledger's
 * shape between title and legend, and the table's other pipe lines; there a fence counts only when it opens and closes
 * between title and table, or between table and legend; a table with a header of its own and no ledger row is a person's
 * text. Keys are the frontmatter's, and without one, those of the unfenced lines before the legend.
 */
function ledgerLines(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split('\n').map((line) => line.replace(/\r$/, ''));
  const find = (from: number, test: (line: string, i: number) => boolean): number =>
    lines.findIndex((line, i) => i >= from && test(line, i));
  const separator = (i: number): boolean => SEPARATOR_RE.test(lines[i] ?? '') && lines[i].includes('-');
  const header = (line: string, i: number): boolean => LEDGER_HEADER_RE.test(line) && separator(i + 1);
  const rowed = (line: string, i: number): boolean => header(line, i) && PIPE_RE.test(lines[i + 2] ?? '');
  const quoted = new Set<number>();
  closedFences(lines, 0, lines.length, quoted);
  const bare = (test: (line: string, i: number) => boolean) => (line: string, i: number): boolean => !quoted.has(i) && test(line, i);
  const pick = (from: number, test: (line: string, i: number) => boolean): number => {
    const unfenced = find(from, bare(test));
    return unfenced < 0 ? find(from, test) : unfenced;
  };
  /** A frontmatter fence line: the opening form, which the fence owner reads, with any trailing blanks. */
  const delimiter = (line: string): boolean => {
    // A loop, not `[ \t]+$`: that expression is quadratic on a long run of blanks, and `trimEnd` strips more than these two.
    let end = line.length;
    while (line[end - 1] === ' ' || line[end - 1] === '\t') end--;
    return locateFrontmatterFence(`${line.slice(0, end)}\n`) !== null;
  };
  // The frontmatter candidates, in one pass over the lines.
  const blocks: Array<[number, number]> = [];
  let open = -1;
  let marked = false;
  lines.forEach((line, i) => {
    const fenceLine = delimiter(line);
    if (open >= 0 && fenceLine) {
      if (marked) blocks.push([open, i]);
      open = -1;
    }
    if (open < 0 && fenceLine && locateFrontmatterFence(`${line}\n`) !== null && /^phase: /.test(lines[i + 1] ?? '')) {
      open = i;
      marked = false;
    } else if (/^(recorded|titles): /.test(line)) marked = true;
  });
  const lastHeader = lines.reduce((last, line, i) => (header(line, i) ? i : last), -1);
  const titled = (line: string, i: number): boolean => LEDGER_TITLE_RE.test(line) && (lastHeader < 0 ? !quoted.has(i) : i < lastHeader);
  const firstBlock = blocks.find(([at]) => !quoted.has(at)) ?? blocks[0];
  let title = firstBlock ? pick(firstBlock[1] + 1, titled) : -1;
  if (title < 0) title = pick(0, titled);
  const ledgerAbove = find(0, bare(rowed));
  const near = blocks.filter(([, close]) => close < (title >= 0 ? title : ledgerAbove >= 0 ? ledgerAbove : lines.length));
  const plain = near.filter(([at]) => !quoted.has(at));
  const [top, fmEnd] = (plain.length ? plain : near).pop() ?? [-1, -1];
  const start = (title < 0 ? fmEnd : title) + 1;
  const isLegend = (line: string): boolean => LEDGER_LEGEND_RE.test(line);
  const firstLegend = pick(start, isLegend);
  const search = (before: number): number => {
    for (const test of [bare(rowed), bare(header), header]) {
      const i = find(start, test);
      if (i >= 0 && i < before) return i;
    }
    return -1;
  };
  const bound = firstLegend < 0 ? lines.length : firstLegend;
  let table = search(bound);
  if (table < 0 && !lines.slice(start, bound).some(isLedgerRow)) table = search(lines.length);
  const legend = table < 0 ? firstLegend : pick(table + 2, isLegend);
  const end = legend < 0 ? lines.length : legend;
  const rows = new Set<number>();
  const fenced = new Set<number>();
  const place = (from: number, to: number): void => {
    closedFences(lines, from, to, fenced);
    const pipe = (i: number): boolean => i < to && PIPE_RE.test(lines[i]) && !fenced.has(i);
    for (let i = from, j = from; i < to; i = j + 1) {
      for (j = i; pipe(j); j++);
      const own = j - i > 1 && separator(i + 1);
      if (own && !lines.slice(i, j).some(isLedgerRow)) continue;
      for (let k = i; k < j; k++) {
        if (isLedgerRow(lines[k]) || (!(own && k === i) && !separator(k) && !/^\s*\|\s*Finding\s*\|/.test(lines[k]))) rows.add(k);
      }
    }
  };
  if (table < 0) place(start, end);
  else {
    place(start, table);
    place(table + 2, end);
  }
  return lines.filter(
    (line, i) => rows.has(i) || (!PIPE_RE.test(line) && (top < 0 ? i < end && !fenced.has(i) : i > top && i < fmEnd))
  );
}

function scanLedgerIds(text: string, seed: IdSeed): void {
  for (const line of ledgerLines(text)) {
    const m = LEDGER_ROW_ID_RE.exec(line) ?? LEDGER_FM_ID_RE.exec(line);
    if (m) raise(seed, m[1], m[2]);
  }
}

/**
 * The highest finding number per prefix over the current review, every `.pass-<k>` archive, every
 * `.iter<N>` backup and the disposition ledger's id column and frontmatter ids. The maximum, not a
 * count: a gap in the numbering never lowers it. A missing source counts as 0; one that exists but
 * cannot be read as text fails the whole computation. `excludeCurrent` leaves the current review out:
 * the seed the pass that wrote it was given.
 */
export function computeIdSeed(phaseDir: string, options: { excludeCurrent?: boolean } = {}): IdSeed | Failure {
  const listed = listArtifacts(phaseDir);
  if (!listed.ok) return listed;
  const { files } = listed;
  const seed = emptySeed();
  const reviewFiles = [...(options.excludeCurrent === true ? [] : files.review), ...files.pass.map((p) => p.file), ...files.iter.map((p) => p.file)];
  for (const file of reviewFiles) {
    const read = readArtifact(file);
    if (!read.ok) return read;
    forEachHeadingId(read.text, (prefix, digits) => raise(seed, prefix, digits));
  }
  for (const file of files.ledger) {
    const read = readArtifact(file);
    if (!read.ok) return read;
    scanLedgerIds(read.text, seed);
  }
  return seed;
}

export interface ReusedId {
  prefix: IdPrefix;
  /** The lowest number the current review uses for the prefix. */
  first: number;
  /** The highest number earlier passes and the ledger reach for the prefix. */
  seed: number;
}

/**
 * After a pass wrote the current review: the prefixes whose lowest id is not above the seed computed from every earlier
 * artifact, that is, a pass that numbered from `01` again (or never ran, leaving an earlier report in place). Empty when
 * every id continues past the seed, or when there is nothing earlier or no review.
 */
export function checkReviewIds(phaseDir: string): { ok: true; reused: ReusedId[] } | Failure {
  const earlier = computeIdSeed(phaseDir, { excludeCurrent: true });
  if ('ok' in earlier) return earlier;
  const listed = listArtifacts(phaseDir);
  if (!listed.ok) return listed;
  const first: Partial<Record<IdPrefix, number>> = {};
  for (const file of listed.files.review) {
    const read = readArtifact(file);
    if (!read.ok) return read;
    forEachHeadingId(read.text, (prefix, digits) => {
      if (digits.length > MAX_ID_DIGITS) return;
      const p = prefix as IdPrefix;
      const n = Number(digits);
      if (first[p] === undefined || n < first[p]) first[p] = n;
    });
  }
  const reused: ReusedId[] = [];
  for (const prefix of ID_PREFIXES) {
    const low = first[prefix];
    if (low !== undefined && earlier[prefix] > 0 && low <= earlier[prefix]) reused.push({ prefix, first: low, seed: earlier[prefix] });
  }
  return { ok: true, reused };
}

/** The line the workflow prints when a pass reused ids. Empty when none. */
export function summarizeReusedIds(reused: ReusedId[]): string {
  if (reused.length === 0) return '';
  const id = (prefix: string, n: number): string => `${prefix}-${String(n).padStart(2, '0')}`;
  return `Warning: REVIEW.md reuses finding ids of earlier passes (${reused.map((r) => `${id(r.prefix, r.first)} is not above ${id(r.prefix, r.seed)}`).join('; ')}); the ledger keys on the id, so an earlier decision can be dropped.`;
}

/**
 * Copies the phase's REVIEW.md to `<stem>.pass-<k>.md` (k = 1 + the highest existing k), so the pass
 * about to overwrite it stays readable. Creates a new file only, holding the bytes just read; nothing
 * already on disk is replaced. A REVIEW.md identical to the newest archive (a pass that failed and left it
 * unchanged) is not archived again.
 */
export function archivePass(phaseDir: string): { ok: true; archived: string | null; k: number | null } | Failure {
  const listed = listArtifacts(phaseDir);
  if (!listed.ok) return listed;
  const { files } = listed;
  if (files.review.length === 0) return { ok: true, archived: null, k: null };
  if (files.review.length > 1) return fail('the phase directory holds more than one REVIEW.md');
  const source = files.review[0];
  const read = readBytes(source);
  if (!read.ok) return read;
  if (read.bytes.includes(0)) return fail(`${path.basename(source)} is not text (it holds a NUL byte)`);
  if (files.pass[0] !== undefined) {
    const newest = readBytes(files.pass[0].file);
    if (newest.ok && newest.bytes.equals(read.bytes)) return { ok: true, archived: null, k: null };
  }
  const k = (files.pass[0]?.n ?? 0) + 1;
  const name = `${path.basename(source).slice(0, -3)}.pass-${k}.md`;
  try {
    fs.writeFileSync(path.join(phaseDir, name), read.bytes, { flag: 'wx' });
  } catch (e) {
    return fail(`cannot archive ${path.basename(source)}: ${errText(e)}`);
  }
  return { ok: true, archived: name, k };
}

interface LedgerRow {
  id: string;
  severity: string;
  disposition: string;
  title: string | null;
}

const LEDGER_SEVERITIES = ['critical', 'warning', 'info'];
const LEDGER_DISPOSITIONS = ['open', 'fixed', 'skipped', 'deferred'];

/**
 * The ledger's own reading (execute-phase/steps/code-review-disposition.md): a row's disposition is one of four words, a
 * second row for an id replaces the first, and the severity is the table cell only when it is exactly critical|warning|info,
 * else the frontmatter `severity:` for that id, else the id's prefix.
 */
function parseLedger(text: string): LedgerRow[] {
  const byId = new Map<string, LedgerRow>();
  const cellSev = new Map<string, string>();
  const fmSev = new Map<string, string>();
  const titles = new Map<string, string>();
  let titlesJson = false;
  let inFindings = false;
  let fmId: string | null = null;
  for (const line of ledgerLines(text)) {
    const m = LEDGER_ROW_RE.exec(line);
    if (m && LEDGER_DISPOSITIONS.includes(m[3].toLowerCase())) {
      byId.set(m[1], { id: m[1], severity: '', disposition: m[3].toLowerCase(), title: null });
      if (LEDGER_SEVERITIES.includes(m[2].trim())) cellSev.set(m[1], m[2].trim());
      continue;
    }
    if (m) continue;
    if (/^titles: json\s*$/.test(line)) titlesJson = true;
    else if (/^findings:\s*$/.test(line)) { inFindings = true; fmId = null; }
    else if (inFindings) {
      const mi = /^ {2}- id: (.*?)\s*$/.exec(line);
      if (mi) { fmId = /^(?:CR|BL|WR|IN)-\d+$/.test(mi[1]) ? mi[1] : null; continue; }
      const ms = /^ {4}severity: (critical|warning|info)\s*$/.exec(line);
      if (ms && fmId) { if (!fmSev.has(fmId)) fmSev.set(fmId, ms[1]); continue; }
      const mt = /^ {4}title: (.*)$/.exec(line);
      if (mt && fmId) {
        let value = mt[1];
        if (titlesJson) {
          try { const parsed: unknown = JSON.parse(value); if (typeof parsed === 'string') value = parsed; } catch { /* keep the raw scalar */ }
        }
        titles.set(fmId, value);
      }
    }
  }
  const rows = [...byId.values()];
  for (const row of rows) {
    row.title = titles.get(row.id) ?? null;
    row.severity = cellSev.get(row.id) ?? fmSev.get(row.id) ?? SEVERITY_OF_PREFIX[row.id.slice(0, 2)] ?? '';
  }
  return rows;
}

interface Section {
  id: string;
  title: string;
  text: string;
}

/** Every finding section outside a fence: from its heading to the next heading of the same or a higher level. */
function parseSections(text: string): Section[] {
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const sections: Section[] = [];
  const state: { open: { id: string; title: string; level: number; start: number } | null } = { open: null };
  const close = (end: number): void => {
    const cur = state.open;
    if (!cur) return;
    const body = lines.slice(cur.start, end);
    while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
    sections.push({ id: cur.id, title: cur.title, text: body.join('\n') });
    state.open = null;
  };
  lines.forEach((line, i) => {
    if (fenced[i]) return;
    const h = /^(#{1,6})[ \t]+\S/.exec(line);
    if (!h) return;
    const level = h[1].length;
    if (state.open && level <= state.open.level) close(i);
    const m = HEADING_ID_RE.exec(line);
    if (m && m[4] !== undefined) state.open = { id: `${m[2]}-${m[3]}`, title: m[4].trim(), level, start: i };
  });
  close(lines.length);
  return sections;
}

function currentReviewIds(text: string): Set<string> {
  const ids = new Set<string>();
  for (const s of parseSections(text)) ids.add(s.id);
  return ids;
}

/**
 * Ids the fixer decided: under a `## Fixed`, `## Fixed Issues`, `## Skipped` or `## Skipped Issues` heading of a fix report,
 * the same section headings the disposition ledger reconciles (execute-phase/steps/code-review-disposition.md). A skipped
 * finding is decided, not open: it stays out of the carried document and the "remain open" line.
 */
function decidedIds(text: string): Map<string, string> {
  const decided = new Map<string, string>();
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  let inDecided = false;
  lines.forEach((line, i) => {
    if (fenced[i]) return;
    if (/^##\s+/.test(line) && !/^###/.test(line)) { inDecided = /^##\s+(?:Fixed|Skipped)(\s+Issues)?\s*$/.test(line); return; }
    if (!inDecided) return;
    const m = HEADING_ID_RE.exec(line);
    if (m && m[4] !== undefined) decided.set(`${m[2]}-${m[3]}`, m[4].trim());
  });
  return decided;
}

/**
 * Whether a finding is in the fixer's scope (agents/gsd-code-fixer.md, "Filter by fix_scope"): `all` takes everything;
 * `critical_warning` takes Critical and Warning, and a finding carrying `**Category:** necessity` is out of it whatever its
 * prefix. A finding whose text is unknown is judged by its severity alone.
 */
export function inFixScope(severity: string, text: string | null, scope: FixScope): boolean {
  if (scope === 'all') return true;
  if (severity !== 'critical' && severity !== 'warning') return false;
  return text === null || !NECESSITY_RE.test(text);
}

export interface OpenFindingsOptions {
  scope?: FixScope;
  /** A fix report whose Fixed and Skipped entries this run produced; those ids are decided, not reported as open. */
  fixReportPath?: string;
  /** Test seam, default none: receives the sections of each earlier pass or iteration copy (the current REVIEW.md is parsed without it) and returns the list the lookups read (a counting wrapper pins the indexed lookup). */
  viewSections?: <T extends { id: string; title: string; text: string }>(sections: T[]) => T[];
}

/**
 * Whether `name` is `<stem><suffix>` for the phase's own stem: the one its REVIEW.md carries, or with no REVIEW.md yet the
 * padded phase its directory name starts with. `99-REVIEW-FIX.md` is not phase 07's fix report.
 */
function isOwnArtifact(phaseDir: string, name: string, suffix: string): boolean {
  const stems = new Set<string>();
  const listed = listArtifacts(phaseDir);
  if (listed.ok) for (const file of listed.files.review) stems.add(path.basename(file).slice(0, -'-REVIEW.md'.length));
  if (stems.size === 0) {
    const own = new RegExp(`^${PADDED}(?=-|$)`).exec(path.basename(phaseDir));
    if (own) stems.add(own[0]);
  }
  return [...stems].some((stem) => name === `${stem}${suffix}`);
}

/** `file` as the phase's own `<padded>-REVIEW-FIX.md`: the path to read, or why it is refused. */
function checkFixReport(phaseDir: string, file: string): { ok: true; path: string } | Failure {
  const name = path.basename(file);
  if (!FIX_NAME_RE.test(name) || !isOwnArtifact(phaseDir, name, '-REVIEW-FIX.md')) return fail(`the fix report ${JSON.stringify(name)} is not named <phase>-REVIEW-FIX.md`);
  try {
    const dir = fs.realpathSync(path.dirname(file));
    const phase = fs.realpathSync(phaseDir);
    if (dir !== phase) return fail(`the fix report ${JSON.stringify(name)} is not directly inside the phase directory`);
    return { ok: true, path: path.join(phase, name) };
  } catch (e) {
    return fail(`cannot resolve the fix report ${JSON.stringify(name)}: ${errText(e)}`);
  }
}

/** A fix report and its `.iter<N>` backups: an --auto run overwrites the report each iteration, so what an earlier one fixed survives only in a backup. */
function fixReportFamily(report: string): string[] {
  const stem = path.basename(report).replace(/\.md$/, '');
  const dir = path.dirname(report);
  const family = [report];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`${stem}.iter`) && /\.iter\d+\.md$/.test(name)) family.push(path.join(dir, name));
    }
  } catch { /* the report's directory is unreadable: only the report itself is consulted */ }
  return family;
}

const SEVERITY_RANK: ReadonlyMap<string, number> = new Map([['critical', 0], ['warning', 1], ['info', 2]]);
/** A severity that is none of the three (a ledger cell is free text) sorts after them. */
const UNKNOWN_SEVERITY_RANK = 3;

/** Severity (critical, warning, info, anything else last), then prefix, then the finding number, which compares as a number whatever its padding. */
function compareFindings(a: OpenFinding, b: OpenFinding): number {
  const rank = (f: OpenFinding): number => SEVERITY_RANK.get(f.severity) ?? UNKNOWN_SEVERITY_RANK;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  const [pa = '', na = ''] = a.id.split('-');
  const [pb = '', nb = ''] = b.id.split('-');
  const byPrefix = ID_PREFIXES.indexOf(pa as IdPrefix) - ID_PREFIXES.indexOf(pb as IdPrefix);
  if (byPrefix !== 0) return byPrefix;
  const da = na.replace(/^0+(?=\d)/, '');
  const db = nb.replace(/^0+(?=\d)/, '');
  if (da.length !== db.length) return da.length - db.length;
  return da < db ? -1 : da > db ? 1 : 0;
}

interface Candidate {
  id: string;
  severity: string;
  title: string | null;
  /** The text and file when the finding came from an earlier review itself (no ledger). */
  found: { text: string; file: string } | null;
}

/**
 * The findings still open, in fix scope and absent from the current REVIEW.md, ordered by severity, prefix and finding number. With a disposition ledger
 * they are its `open` rows; with none (a manual re-review, no gate yet) they are the findings the `.pass-<k>` archives and
 * `.iter<N>` copies hold that the current report does not, the newest copy of an id winning. Each finding's text is
 * resolved from the newest `.pass-<k>` archive, then `.iter<N>` copy, that holds the id under the same title; an
 * unresolved row carries `text: null` and a reason.
 */
export function computeOpenFindings(phaseDir: string, options: OpenFindingsOptions = {}): { ok: true; findings: OpenFinding[] } | Failure {
  const scope = options.scope ?? 'critical_warning';
  if (scope !== 'critical_warning' && scope !== 'all') return fail(`unknown fix scope ${JSON.stringify(String(scope))}; expected critical_warning or all`);
  const listed = listArtifacts(phaseDir);
  if (!listed.ok) return listed;
  const { files } = listed;
  if (files.ledger.length > 1) return fail('the phase directory holds more than one disposition ledger');
  const ledgerRead = files.ledger.length === 1 ? readArtifact(files.ledger[0]) : null;
  if (ledgerRead !== null && !ledgerRead.ok) return ledgerRead;
  const current = new Set<string>();
  for (const file of files.review) {
    const read = readArtifact(file);
    if (!read.ok) return read;
    for (const id of currentReviewIds(read.text)) current.add(id);
  }
  const reports: string[] = [];
  if (options.fixReportPath !== undefined) {
    const checked = checkFixReport(phaseDir, options.fixReportPath);
    if (!checked.ok) return checked;
    reports.push(...fixReportFamily(checked.path));
  } else if (ledgerRead === null) {
    // No ledger records what an earlier --fix did, so the reports it left are the only trace of it.
    for (const report of files.fix) reports.push(...fixReportFamily(report));
  }
  const fixed = new Map<string, string>();
  for (const report of reports) {
    if (!fs.existsSync(report)) continue;
    const read = readArtifact(report);
    if (!read.ok) return read;
    for (const [id, title] of decidedIds(read.text)) if (!fixed.has(id)) fixed.set(id, title);
  }
  const isFixed = (id: string, title: string | null): boolean => {
    const fixedTitle = fixed.get(id);
    return fixedTitle !== undefined && (title === null || squash(title) === squash(fixedTitle));
  };
  const earlier = [...files.pass, ...files.iter];
  const sectionsByFile = new Map<string, Section[] | null>();
  const unreadable: string[] = [];
  const sectionsOf = (file: string): Section[] | null => {
    let sections = sectionsByFile.get(file);
    if (sections === undefined) {
      const read = readArtifact(file);
      if (!read.ok) { unreadable.push(read.error); sections = null; } else sections = parseSections(read.text);
      if (sections !== null && options.viewSections) sections = options.viewSections(sections);
      sectionsByFile.set(file, sections);
    }
    return sections;
  };
  // One id -> sections index per file, built once, so resolving a ledger row is a map lookup rather than a scan of the file.
  const indexByFile = new Map<string, Map<string, Section[]>>();
  const sectionsById = (file: string): Map<string, Section[]> | null => {
    const sections = sectionsOf(file);
    if (sections === null) return null;
    let index = indexByFile.get(file);
    if (index === undefined) {
      index = new Map<string, Section[]>();
      for (const s of sections) {
        const same = index.get(s.id);
        if (same) same.push(s); else index.set(s.id, [s]);
      }
      indexByFile.set(file, index);
    }
    return index;
  };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  if (ledgerRead !== null && ledgerRead.ok) {
    for (const row of parseLedger(ledgerRead.text)) {
      if (row.disposition !== 'open' || current.has(row.id) || isFixed(row.id, row.title) || seen.has(row.id)) continue;
      seen.add(row.id);
      candidates.push({ id: row.id, severity: row.severity, title: row.title, found: null });
    }
  } else {
    for (const { file } of earlier) {
      const sections = sectionsOf(file);
      if (sections === null) return fail(unreadable[unreadable.length - 1] ?? `cannot read ${path.basename(file)}`);
      for (const s of sections) {
        if (current.has(s.id) || seen.has(s.id)) continue;
        seen.add(s.id);
        if (isFixed(s.id, s.title)) continue;
        candidates.push({ id: s.id, severity: SEVERITY_OF_PREFIX[s.id.slice(0, 2)] ?? '', title: s.title, found: { text: s.text, file } });
      }
    }
  }
  const findings: OpenFinding[] = [];
  for (const row of candidates) {
    if (scope === 'critical_warning' && row.severity !== 'critical' && row.severity !== 'warning') continue;
    const finding: OpenFinding = { id: row.id, severity: row.severity, title: row.title, text: null, source: null };
    if (row.found) {
      finding.text = row.found.text;
      finding.source = path.basename(row.found.file);
    } else if (row.title === null) {
      finding.reason = 'the ledger row has no title to match an earlier review against';
    } else {
      let resolved: { text: string; file: string } | null = null;
      const wanted = squash(row.title);
      for (const { file } of earlier) {
        const hit = sectionsById(file)?.get(row.id)?.find((s) => squash(s.title) === wanted);
        if (hit) { resolved = { text: hit.text, file }; break; }
      }
      if (resolved) {
        finding.text = resolved.text;
        finding.source = path.basename(resolved.file);
      } else {
        finding.reason = unreadable.length > 0
          ? `no readable earlier review holds ${row.id} under that title (${unreadable[0]})`
          : `no earlier review pass or iteration copy holds ${row.id} under that title`;
      }
    }
    if (!inFixScope(row.severity, finding.text, scope)) continue;
    findings.push(finding);
  }
  // The ledger lists the current pass's rows before the carried ones; the fixer takes severity first, then id.
  return { ok: true, findings: findings.sort(compareFindings) };
}

/**
 * The document handed to the fixer: every open finding under its own id, its full text when resolved and otherwise its id,
 * title (when known) and `text unavailable: <reason>`, so an unresolved finding is never silently dropped. Empty when there are none.
 */
export function renderCarriedFindings(findings: OpenFinding[]): string {
  if (findings.length === 0) return '';
  const head = [
    '# Findings carried from earlier review passes',
    '',
    'Each finding below is still open and is not in the current REVIEW.md. Fix it under the same rules as REVIEW.md and report it in REVIEW-FIX.md under its own id. A finding marked `text unavailable` has no recorded text: report it skipped with that reason.',
    '',
  ];
  const entry = (f: OpenFinding): string => (f.text !== null
    ? `${f.text}\n`
    : `### ${f.id}${f.title !== null && f.title !== '' ? `: ${f.title}` : ''}\n\ntext unavailable: ${f.reason ?? 'the finding text could not be resolved'}\n`);
  return head.concat(findings.map(entry)).join('\n');
}

/**
 * Writes the carried-findings document to the phase's own `<padded>-REVIEW-CARRIED.md`. The destination is removed first
 * (a link there is unlinked, never written through) and recreated with `O_CREAT | O_EXCL | O_NOFOLLOW`, so nothing it pointed
 * at is touched. An empty document leaves no file. `written` says whether a file now exists.
 */
export function writeCarriedFile(phaseDir: string, file: string, doc: string): { ok: true; written: boolean; path: string } | Failure {
  const name = path.basename(file);
  if (!CARRIED_NAME_RE.test(name) || !isOwnArtifact(phaseDir, name, '-REVIEW-CARRIED.md')) return fail(`the carried file ${JSON.stringify(name)} is not named <phase>-REVIEW-CARRIED.md`);
  let target: string;
  try {
    const dir = fs.realpathSync(path.dirname(file));
    if (dir !== fs.realpathSync(phaseDir)) return fail(`the carried file ${JSON.stringify(name)} is not directly inside the phase directory`);
    target = path.join(dir, name);
  } catch (e) {
    return fail(`cannot resolve the carried file ${JSON.stringify(name)}: ${errText(e)}`);
  }
  let fd = -1;
  try {
    try {
      fs.unlinkSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (doc === '') return { ok: true, written: false, path: target };
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
    cliExit.writeAllSync(fd, doc);
    return { ok: true, written: true, path: target };
  } catch (e) {
    return fail(`cannot write ${name}: ${errText(e)}`);
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

/** The line a fix step prints instead of "All issues resolved." while earlier findings stay open. Empty when none. */
export function summarizeOpenFindings(findings: OpenFinding[]): string {
  if (findings.length === 0) return '';
  return `${findings.length} earlier finding(s) from previous review passes remain open: ${findings.map((f) => f.id).join(', ')}`;
}

// ─── CLI handlers ───────────────────────────────────────────────────────────

export interface PhaseOptions {
  phase?: string | null;
  'phase-dir'?: string | null;
  scope?: string | null;
  format?: string | null;
  'fix-report'?: string | null;
  'carried-out'?: string | null;
}

/**
 * The phase directory a verb works in, resolved and confined: a real directory directly inside a phases directory of the
 * project's `.planning` directory. A `--phase-dir` outside it, or a phase directory that is a symbolic link, is refused.
 */
function resolvePhaseDir(ctx: ProjectContext, options: PhaseOptions): { ok: true; dir: string } | Failure {
  requireProjectContext(ctx, 'review-history');
  let dir: string;
  const explicit = options['phase-dir'];
  if (typeof explicit === 'string' && explicit !== '') {
    dir = path.resolve(ctx.projectRoot, explicit);
  } else {
    const phase = options.phase;
    if (typeof phase !== 'string' || phase === '') return fail('--phase <N> (or --phase-dir <dir>) is required');
    try {
      const resolved = resolvePhase(ctx, phase);
      if (resolved.status === 'ambiguous') return fail(`phase ${phase} is ambiguous: ${resolved.candidates.join(', ')}`);
      const found = resolved.status === 'directory' ? resolved.phase : null;
      if (!found || !found.directory) return fail(`phase ${phase} was not found`);
      dir = path.resolve(ctx.projectRoot, found.directory);
    } catch (e) {
      return fail(`cannot resolve phase ${phase}: ${errText(e)}`);
    }
  }
  const checked = checkPhaseDirPath(dir, ctx.projectRoot);
  return checked.ok ? { ok: true, dir: checked.path } : fail(checked.detail);
}

/** A failure under a text format prints nothing on stdout and goes to stderr with a non-zero exit; under json it is the `{ ok: false, error }` payload. */
function emitFailure(failure: Failure, text: boolean, raw: boolean): void {
  if (text) cliError(failure.error);
  else output(failure, raw);
}

/** `review id-seed`: `{CR,BL,WR,IN}`; `--raw` prints the `CR=<n> BL=<n> WR=<n> IN=<n>` line the reviewer's `id_seed:` takes (a failure prints nothing there). */
export function cmdReviewIdSeed(ctx: ProjectContext, options: PhaseOptions, raw: boolean): void {
  const dir = resolvePhaseDir(ctx, options);
  if (!dir.ok) { emitFailure(dir, raw, raw); return; }
  const seed = computeIdSeed(dir.dir);
  if ('ok' in seed) { emitFailure(seed, raw, raw); return; }
  output(seed, raw, ID_PREFIXES.map((p) => `${p}=${seed[p]}`).join(' '));
}

/** `review check-ids`: `{reused}`; `--raw` prints the warning line (nothing when every id continues past the earlier passes; a failure prints nothing there). */
export function cmdReviewCheckIds(ctx: ProjectContext, options: PhaseOptions, raw: boolean): void {
  const dir = resolvePhaseDir(ctx, options);
  if (!dir.ok) { emitFailure(dir, raw, raw); return; }
  const checked = checkReviewIds(dir.dir);
  if (!checked.ok) { emitFailure(checked, raw, raw); return; }
  output({ reused: checked.reused }, raw, summarizeReusedIds(checked.reused));
}

/**
 * `review open-findings`: `{findings, count}`. `--format ids` prints the space-separated ids, `--format summary`
 * the "N earlier finding(s) ... remain open: <ids>" line (empty when none) and `--format carried` the document
 * handed to the fixer, each as-is whether or not `--raw` was given. A failure under any format but json prints
 * nothing on stdout: the error goes to stderr and the exit status is non-zero.
 */
export function cmdReviewOpenFindings(ctx: ProjectContext, options: PhaseOptions, raw: boolean): void {
  const format = options.format ?? 'json';
  const text = format !== 'json';
  // Usage checks first: they do not depend on the phase directory, so a bad one is refused whatever --phase-dir says.
  if (format !== 'json' && format !== 'ids' && format !== 'summary' && format !== 'carried') {
    emitFailure(fail(`unknown format ${JSON.stringify(format)}; expected json, ids, summary or carried`), true, raw);
    return;
  }
  const carriedOut = options['carried-out'];
  if (typeof carriedOut === 'string' && carriedOut !== '' && format !== 'carried') {
    emitFailure(fail('--carried-out is only for --format carried'), true, raw);
    return;
  }
  const dir = resolvePhaseDir(ctx, options);
  if (!dir.ok) { emitFailure(dir, text, raw); return; }
  // A carried file left by an earlier run (or a link planted there) is removed before anything can fail, so a caller that
  // treats a failure as "no carried findings" never hands the agent a stale one.
  const carriedTarget = typeof carriedOut === 'string' && carriedOut !== '' ? path.resolve(ctx.projectRoot, carriedOut) : null;
  if (carriedTarget !== null) {
    const cleared = writeCarriedFile(dir.dir, carriedTarget, '');
    if (!cleared.ok) { emitFailure(cleared, true, raw); return; }
  }
  const found = computeOpenFindings(dir.dir, {
    scope: (options.scope ?? 'critical_warning') as FixScope,
    ...(options['fix-report'] ? { fixReportPath: path.resolve(ctx.projectRoot, options['fix-report']) } : {}),
  });
  if (!found.ok) { emitFailure(found, text, raw); return; }
  const payload = { findings: found.findings, count: found.findings.length };
  if (format === 'ids') output(payload, true, found.findings.map((f) => f.id).join(' '));
  else if (format === 'summary') output(payload, true, summarizeOpenFindings(found.findings));
  else if (format === 'carried' && carriedTarget !== null) {
    const written = writeCarriedFile(dir.dir, carriedTarget, renderCarriedFindings(found.findings));
    if (!written.ok) emitFailure(written, true, raw);
    else output(payload, true, written.written ? written.path : '');
  } else if (format === 'carried') output(payload, true, renderCarriedFindings(found.findings));
  else output(payload, raw);
}

/**
 * `review archive-pass`: `{archived, k}`; `archived` is null when the phase has no REVIEW.md yet or it equals the newest
 * archive. A failure under `--raw` prints nothing on stdout: the error goes to stderr and the exit status is non-zero, so a
 * caller never reviews over a pass that was not archived; under the default output it is the `{ ok: false, error }` payload.
 */
export function cmdReviewArchivePass(ctx: ProjectContext, options: PhaseOptions, raw: boolean): void {
  const dir = resolvePhaseDir(ctx, options);
  if (!dir.ok) { emitFailure(dir, raw, raw); return; }
  const done = archivePass(dir.dir);
  if (!done.ok) { emitFailure(done, raw, raw); return; }
  output({ archived: done.archived, k: done.k }, raw);
}
