/**
 * #7879: `review disposition --phase-dir <dir> --phase-number <n>`, the code review report of execute-phase and the
 * per-finding disposition ledger beside the review. It is the shell of the old `code-review-disposition` step, so its
 * standard output, exit code and ledger bytes are those of that step.
 *
 * The counts say how many findings there were, not what happened to any of them. The ledger is a sibling of REVIEW.md
 * because `--auto` rewrites REVIEW.md on each iteration and `gsd-code-reviewer` is its single writer. The verb is
 * advisory: every failure path reports and goes on, and the exit code is 0.
 */

import fs from 'node:fs';
import path from 'node:path';
import { commitAnswer, execTool, platformWriteSync, resolveGsdToolsPath } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
import { runtimeCommand } from './runtime-slash.cjs';
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
import { checkPhaseDirPath } from './review-scope.cjs';

type Severity = 'critical' | 'warning' | 'info';
type Disposition = 'open' | 'fixed' | 'skipped' | 'deferred';
interface Heading { fence?: true; skip?: true; line?: string; id?: string; title?: string; prefixed?: string }
interface Decision { d: Disposition; src: string }
interface Applied extends Decision { t: string }
interface Row { id: string; sev: string; d: Disposition; src: string; t: string | undefined; carried?: true }
type Say = (line: string) => void;

const SEVERITIES: readonly string[] = ['critical', 'warning', 'info'];
const DISPOSITIONS: readonly string[] = ['open', 'fixed', 'skipped', 'deferred'];
/** The C locale's `[[:space:]]`, which the shell trimmed scalars with. */
const EDGE_SPACE = /^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g;
/** A count of at most 8 digits: a longer one is not a count. */
const isCount = (value: string): boolean => /^[0-9]{1,8}$/.test(value);

/**
 * The phase number as the file names hold it, or '' when it is not usable. The WHOLE value is checked before any path
 * is built from it: it is digits, at most one uppercase letter (#4744, #4660) and dotted digit segments (#4568, #2128), each segment
 * of at most 8 digits, so no `..`, separator or empty segment reaches a path. The bound is for each segment, not for the
 * joined name. The folder is only checked for presence: it comes from an init answer, and a parent may be a link. The pad is a string pad of the integer
 * part, as `normalizePhaseName` does it: arithmetic read `08` as octal and changed a run of leading zeros.
 */
function paddedPhase(phaseDir: string, phaseNumber: string): string {
  if (!phaseDir) return '';
  // A custom id or a milestone id is the file part as `init` gives it (#7878). No dot or separator reaches a path.
  if (/^(?:[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*|[0-9]{2,8}(?:-[0-9]{2,8})+)$/.test(phaseNumber)) return phaseNumber;
  const shape = /^([0-9]+)([A-Z]?)((?:\.[0-9]+[A-Z]?)*)$/.exec(phaseNumber);
  if (shape === null) return '';
  const [, digits = '', letter = '', rest = ''] = shape;
  if (/[A-Z]/.test(rest)) return '';
  if (phaseNumber.split('.').some((segment) => segment.replace(/[A-Z]$/, '').length > 8)) return '';
  return `${digits.length === 1 ? '0' : ''}${digits}${letter}${rest}`;
}

const isFile = (file: string): boolean => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;

interface ReviewCounts {
  /** The file was opened. An absent review and one whose frontmatter does not parse must not read the same. */
  read: boolean;
  status: string;
  critical: string;
  warning: string;
  info: string;
  total: string;
}

/**
 * The status and counts of REVIEW.md. Only a frontmatter block with its closing delimiter is read: an unterminated one
 * would hand the whole body to the reads (DEFECT.FRONTMATTER-SCALAR-BROAD-GREP). The counts belong to the `findings:`
 * mapping, so a top-level key of the same name is not one of them; `blocker:` is the tier of `critical:`. A scalar is
 * everything after the first colon, so `clean:junk` is not `clean` and `1 0` is not a number.
 */
function reviewCounts(file: string): ReviewCounts {
  const counts: ReviewCounts = { read: false, status: '', critical: '', warning: '', info: '', total: '' };
  let text: string;
  try {
    if (!isFile(file)) return counts;
    text = fs.readFileSync(file, 'utf-8').replace(/\r/g, '');
  } catch {
    return counts;
  }
  counts.read = true;
  const fence = locateFrontmatterFence(text);
  const frontmatter = fence?.closed ? text.slice(fence.openEnd, fence.bodyEnd).split('\n') : [];
  const findings: string[] = [];
  let inside = false;
  for (const line of frontmatter) {
    if (/^findings:[ \t\v\f]*$/.test(line)) { inside = true; continue; }
    if (inside && /^[^ \t\v\f]/.test(line)) break;
    if (inside) findings.push(line);
  }
  const scalar = (from: string[], key: RegExp): string => {
    const line = from.find((l) => key.test(l));
    return line === undefined ? '' : line.slice(line.indexOf(':') + 1).replace(EDGE_SPACE, '');
  };
  counts.status = scalar(frontmatter, /^status:/);
  counts.critical = scalar(findings, /^[ \t\v\f]*(critical|blocker):/);
  counts.warning = scalar(findings, /^[ \t\v\f]*warning:/);
  counts.info = scalar(findings, /^[ \t\v\f]*info:/);
  counts.total = scalar(findings, /^[ \t\v\f]*total:/);
  return counts;
}

/** The report lines: the breakdown when all four counts are numbers that add up, else the countless form. */
function report(counts: ReviewCounts, command: string, phaseNumber: string, say: Say): void {
  const { status, critical, warning, info, total } = counts;
  if (status === 'clean' || status === 'skipped') return;
  if (status === '') {
    if (counts.read) say('Code review status unparsed: REVIEW.md is present but its frontmatter has no parseable status; severity counts unavailable.');
    return;
  }
  const consistent = [total, critical, warning, info].every(isCount)
    && Number(critical) + Number(warning) + Number(info) === Number(total);
  say(consistent
    ? `Code review: ${total} findings — ${critical} critical, ${warning} warning, ${info} info.`
    : 'Code review found issues.');
  say(`Consider running: ${command} ${phaseNumber} --fix`);
}

/**
 * The total that the ledger may hold the review to, or '' when the frontmatter contradicts itself: the severities that
 * parse are more than the total, or all three parse and do not add up to it.
 */
function declaredTotalOf(counts: ReviewCounts): string {
  if (!isCount(counts.total)) return '';
  const severities = [counts.critical, counts.warning, counts.info];
  const sum = severities.filter(isCount).reduce((all, value) => all + Number(value), 0);
  const all = severities.every(isCount);
  return (all ? sum !== Number(counts.total) : sum > Number(counts.total)) ? '' : counts.total;
}

/** True when a fix report, or a backup of one that `--auto` kept, is there. */
function hasFixReport(dir: string, padded: string): boolean {
  if (isFile(path.join(dir, `${padded}-REVIEW-FIX.md`))) return true;
  const stem = `${padded}-REVIEW-FIX.iter`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  return names.some((name) => name.startsWith(stem) && name.endsWith('.md')
    && /^[0-9]+$/.test(name.slice(stem.length, -3)) && isFile(path.join(dir, name)));
}

// The id and the title: the title tells a stale fix report from a current one, because ids are reused across reviews.
const ID_RE = /^###\s+((?:CR|BL|WR|IN)-\d+)\s*:\s*(.*)$/;
// Severity comes from the section first: it is the reviewer's own statement. Matched whole, so that
// `## Critical Issues Verification` does not re-tier what stands under it.
const SECTION_SEVERITY: ReadonlyArray<readonly [RegExp, Severity]> = [
  [/^##\s+Critical Issues\s*$/, 'critical'], [/^##\s+Warnings\s*$/, 'warning'], [/^##\s+Info\s*$/, 'info'],
];
// The last resort, an inference from the id. BL- is of the Critical tier, as CR- is.
const prefixSeverity = (id: string): Severity => (
  ({ CR: 'critical', BL: 'critical', WR: 'warning' } as Record<string, Severity>)[id.split('-')[0]] || 'info'
);

/**
 * The finding headings of a review or fix report. A heading inside a fence is an illustration. A fence closes only on
 * the character that opened it, at least as long, with nothing but space after it: a `~~~` line inside a backtick fence
 * once swapped a quoted example for the real findings around it.
 */
function headings(text: string): Heading[] {
  const out: Heading[] = [];
  let fence: { ch: string; len: number } | null = null;
  for (const l of text.replace(/\r\n/g, '\n').split('\n')) {
    const f = l.match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) {
      const marker = f[1];
      const ch = marker[0];
      if (!fence) { fence = { ch, len: marker.length }; out.push({ fence: true }); continue; }
      if (ch === fence.ch && marker.length >= fence.len && /^\s*$/.test(l.slice(l.indexOf(marker) + marker.length))) {
        fence = null; out.push({ fence: true }); continue;
      }
      out.push({ skip: true, line: l }); continue;
    }
    if (fence) { out.push({ skip: true, line: l }); continue; }
    const m = l.match(ID_RE);
    const prefixed = m ? null : l.match(/^###\s+([A-Za-z0-9_.-]+?-(?:CR|BL|WR|IN)-\d+)\s*:/);
    out.push(m
      ? { id: m[1], title: m[2].trim(), line: l }
      : prefixed ? { prefixed: prefixed[1], line: l } : { line: l });
  }
  return out;
}

// Runs of space carry no information. Case and truncation stay strict: they are the shapes of a different finding. The
// fixer is told to copy the title whole (#7064), so a title that it changed shows as a note, never as `fixed`.
const sameTitle = (a: string | undefined, b: string | undefined): boolean =>
  String(a ?? '').replace(/\s+/g, ' ').trim() === String(b ?? '').replace(/\s+/g, ' ').trim();

/**
 * Writes the ledger: one row per finding id, `open` by default, reconciled with the fix reports, with every recorded
 * disposition and its reason kept. `ledgerLines` in src/review-history.cts reads by the same rule.
 */
function record(
  files: { review: string; ledger: string; shown: string; fixFinal: string },
  padded: string,
  declared: string,
  say: Say,
): void {
  // An existing ledger that is not a regular file is not a ledger, and this is checked before any read or write: a
  // write follows a symbolic link, and a read of a FIFO blocks. lstat sees the link itself, one that points at nothing
  // too (#7394). It is a check before the write, not a security boundary.
  const at = fs.lstatSync(files.ledger, { throwIfNoEntry: false });
  if (at && !at.isFile()) {
    say(`Code review disposition skipped: ${files.shown} exists and is not a regular file; refusing to read or write through it.`);
    return;
  }

  const order: string[] = [];
  const title = new Map<string, string>();
  const prefixedIds: string[] = [];
  const sectionSeverity = new Map<string, Severity>();
  // An absent review still has a ledger to reconcile.
  const reviewText = fs.existsSync(files.review) ? fs.readFileSync(files.review, 'utf-8') : '';
  let section: Severity | null = null;
  for (const h of headings(reviewText)) {
    if (h.fence || h.skip) continue;
    if (h.line !== undefined && /^##\s+/.test(h.line)) {
      const line = h.line;
      section = SECTION_SEVERITY.find(([re]) => re.test(line))?.[1] ?? null;
    }
    if (h.prefixed && !prefixedIds.includes(h.prefixed)) prefixedIds.push(h.prefixed);
    if (h.id && !order.includes(h.id)) {
      order.push(h.id);
      title.set(h.id, h.title as string);
      if (section) sectionSeverity.set(h.id, section);
    }
  }

  // The fix reports, the current one first and then the backups, newest first: `--auto` overwrites REVIEW-FIX.md on
  // each iteration, so a fix of iteration 1 is in neither final artifact. A backup decides only a finding that the
  // current review no longer lists (#7304).
  const stem = `${path.basename(files.fixFinal).slice(0, -3)}.iter`;
  const iterationOf = (name: string): number | null => {
    const digits = name.startsWith(stem) && name.endsWith('.md') ? name.slice(stem.length, -3) : '';
    return /^[0-9]+$/.test(digits) ? Number(digits) : null;
  };
  const fixReports: string[] = fs.existsSync(files.fixFinal) ? [files.fixFinal] : [];
  let backups: Array<[number, string]> = [];
  try {
    backups = fs.readdirSync(path.dirname(files.fixFinal))
      .flatMap((name): Array<[number, string]> => { const n = iterationOf(name); return n === null ? [] : [[n, name]]; });
  } catch {
    backups = [];
  }
  backups.sort((a, b) => b[0] - a[0]);
  for (const [, name] of backups) fixReports.push(path.join(path.dirname(files.fixFinal), name));

  // The counts come from the frontmatter and the rows from the headings. A finding that the heading rule does not read
  // (a review-scoped prefix, a missing colon, a deeper heading) is named and counted: it is the one a person most
  // needs to see. Measured against the current review's findings, never against the rows, which hold carried ones too.
  const declaredTotal = /^[0-9]+$/.test(declared) ? Number(declared) : null;
  const shortfall = declaredTotal !== null && declaredTotal > order.length ? declaredTotal - order.length : 0;
  const unparsed = Math.max(shortfall, prefixedIds.length);
  const unparsedNote = unparsed
    ? ' (' + unparsed + ' finding(s) recorded NOWHERE: '
      + (shortfall ? 'the review reports ' + declaredTotal + ', but only ' + order.length + ' matched the expected heading shape `### <CR|BL|WR|IN>-NN: <title>`' : '')
      + (shortfall && prefixedIds.length ? '; ' : '')
      + (prefixedIds.length ? prefixedIds.length + ' heading(s) carry a prefix before the id (' + prefixedIds.slice(0, 3).join(', ') + (prefixedIds.length > 3 ? ', ...' : '') + ') and are not recognised, so write the id with no prefix' : '')
      + ')'
    : '';
  // A review that reports nothing still reconciles an existing ledger, a fix report without a ledger is still recorded
  // (a converged `--auto` run), and so is a review none of whose findings was read.
  if (order.length === 0 && !unparsed && !at && fixReports.length === 0) return;

  const prior = new Map<string, Decision>();
  const priorTitle = new Map<string, string>();
  const priorSeverity = new Map<string, string>();
  const reused: string[] = [];
  const badRows: string[] = [];
  const duplicateIds = new Set<string>();
  let fmId: string | null = null;
  let fmSection: string | null = null;
  let fmJson = false;

  // Only the frontmatter, title, table and legend are generated; every other line is a person's and is written back
  // as raw slices of the old text (#7394). A line outside a closed fence wins over a fenced one for each of them.
  //  - The title is chosen first: one with a ledger header somewhere below it, after the first frontmatter block if one
  //    is there; in a file with no ledger header, one outside a fence.
  //  - The frontmatter is a `---` directly followed by `phase: `, up to the next `---` line, with a `recorded: ` or
  //    `titles: ` line in it: the last such block above the title (without a title, above the first header with rows).
  //  - The table is under the ledger's four-column header and a separator line, before the first legend after the
  //    title. A header with no row under it is passed over while a later one has rows.
  //  - The legend is the first "Dispositions: `open` (" line below that header, with its second and third line.
  // A line of the ledger's shape between title and legend is a row whatever header stands above it; a table with a
  // header of its own and no such line stays whole. A ledger-shaped row that was not read is named on the console.
  // A file that is not UTF-8 is left as it is, because writing it back would replace bytes.
  const buf = at ? fs.readFileSync(files.ledger) : Buffer.alloc(0);
  const text = buf.toString('utf-8');
  if (!Buffer.from(text).equals(buf)) {
    say(`Code review disposition skipped: ${files.shown} is not UTF-8; it is left as it is.`);
    return;
  }
  const old = text.replace(/^\uFEFF/, '');
  const raw = old ? old.split('\n') : [];
  const txt = raw.map((l) => l.replace(/\r$/, ''));
  type Test = (l: string, i: number) => boolean;
  const find = (from: number, test: Test): number => txt.findIndex((l, i) => i >= from && test(l, i));
  const PIPE = /^\s*\|/;
  const isSeparator = (i: number): boolean => /^\s*\|[-:|\s]*$/.test(txt[i] || '') && txt[i].includes('-');
  const header: Test = (l, i) => /^\s*\|\s*Finding\s*\|\s*Severity\s*\|\s*Disposition\s*\|\s*Source\s*(\|\s*)?$/.test(l) && isSeparator(i + 1);
  const rowed: Test = (l, i) => header(l, i) && PIPE.test(txt[i + 2] || '');
  const fence = (from: number, to: number, set: Set<number>): void => {
    let open: { m: string; i: number } | null = null;
    for (let i = from; i < to; i++) {
      const f = txt[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (!f) continue;
      const marker = f[1];
      const rest = f[2];
      if (!open) {
        if (marker[0] === '~' || !rest.includes('`')) open = { m: marker, i };
      } else if (marker.startsWith(open.m) && !rest.trim()) {
        for (let k = open.i; k <= i; k++) set.add(k);
        open = null;
      }
    }
  };
  const quoted = new Set<number>();
  fence(0, txt.length, quoted);
  const unfenced = (test: Test): Test => (l, i) => !quoted.has(i) && test(l, i);
  const pick = (from: number, test: Test): number => {
    const i = find(from, unfenced(test));
    return i < 0 ? find(from, test) : i;
  };
  // The ledger's own blocks, anywhere in the file. The closing line of one block can open the next.
  const blocks: Array<[number, number]> = [];
  let openFrom = 0;
  txt.forEach((_l, i) => {
    if (i < openFrom || !/^phase: /.test(txt[i + 1] || '')) return;
    const rest = txt.slice(i).join('\n');
    const fence = locateFrontmatterFence(rest);
    if (!fence || !fence.closed) return;
    const end = i + rest.slice(0, fence.closingStart).split('\n').length - 1;
    // A run of four or more dashes does not close a ledger block.
    if (txt[end].startsWith('----')) return;
    openFrom = end;
    if (txt.slice(i + 1, end).some((line) => /^(recorded|titles): /.test(line))) blocks.push([i, end]);
  });
  let lastHeader = -1;
  txt.forEach((l, i) => { if (header(l, i)) lastHeader = i; });
  const titled: Test = (l, i) => /^# Phase .*: Code Review Disposition\s*$/.test(l) && (lastHeader < 0 ? !quoted.has(i) : i < lastHeader);
  const first = blocks.find((b) => !quoted.has(b[0])) || blocks[0];
  let ti = first ? pick(first[1] + 1, titled) : -1;
  if (ti < 0) ti = pick(0, titled);
  const hh = find(0, unfenced(rowed));
  const near = blocks.filter((b) => b[1] < (ti >= 0 ? ti : hh >= 0 ? hh : txt.length));
  const plain = near.filter((b) => !quoted.has(b[0]));
  const [top, fe] = (plain.length ? plain : near).at(-1) || [-1, -1];
  const start = (ti < 0 ? fe : ti) + 1;
  // The disposition column is an enum (ADR-227): a person edits this file, and a mistyped `opne` must not read as a
  // decision. It is read without regard to case: a hand-set `Deferred` is a decision.
  const cells = (l: string): RegExpMatchArray | null => {
    const m = l.match(/^\|\s*((?:CR|BL|WR|IN)-\d+)\s*\|([^|]*)\|\s*([A-Za-z]+)\s*\|(.*)$/); // allow-adhoc-markdown: the Source cell is read to the end of the line, a bare pipe included, which a table parser would split
    return m && DISPOSITIONS.includes(m[3].toLowerCase()) ? m : null;
  };
  const isLegend = (l: string): boolean => l.startsWith('Dispositions: `open` (');
  const l0 = pick(start, isLegend);
  const search = (to: number): number => {
    for (const test of [unfenced(rowed), unfenced(header), header]) {
      const i = find(start, test);
      if (i >= 0 && i < to) return i;
    }
    return -1;
  };
  const z = l0 < 0 ? txt.length : l0;
  let hi = search(z);
  if (hi < 0 && !txt.slice(start, z).some(cells)) hi = search(txt.length);
  const li = hi < 0 ? l0 : pick(hi + 2, isLegend);
  const end = li < 0 ? txt.length : li;
  let le = li + 1;
  if (li >= 0) {
    for (const s of ['Set `deferred` by hand', 'Re-running the gate keeps']) {
      let j = le;
      while (j < txt.length && !txt[j].trim()) j++;
      if ((txt[j] || '').startsWith(s)) le = j + 1;
    }
  }
  const taken = new Set<number>();
  const fenced = new Set<number>();
  const place = (from: number, to: number): void => {
    fence(from, to, fenced);
    const pipe = (i: number): boolean => i < to && PIPE.test(txt[i]) && !fenced.has(i);
    for (let i = from, j: number; i < to; i = j + 1) {
      for (j = i; pipe(j); j++);
      const own = j - i > 1 && isSeparator(i + 1);
      if (own && !txt.slice(i, j).some(cells)) continue;
      for (let k = i; k < j; k++) {
        const line = txt[k];
        if (cells(line) || (!(own && k === i) && !isSeparator(k) && !/^\s*\|\s*Finding\s*\|/.test(line))) taken.add(k);
      }
    }
  };
  if (hi < 0) place(start, end);
  else {
    place(start, hi);
    place(hi + 2, end);
  }

  for (let i = 0; i < txt.length; i++) {
    const l = txt[i];
    if (taken.has(i)) {
      const m = cells(l);
      if (m) {
        const id = m[1];
        // Two rows for one id: the last wins, and the loss is named below.
        if (prior.has(id)) duplicateIds.add(id);
        // The source cell is where a person writes why a finding was deferred, a bare `|` included. At most one
        // carried marker is stripped: the render puts it back on a carried row, and a kept one would say "not in the
        // current review" of a finding that came back.
        const mark = '(not in the current review)';
        let src = m[4].trim();
        if (src.endsWith('|')) src = src.slice(0, -1).trim();
        if (src.endsWith(mark)) src = src.slice(0, -mark.length).trim();
        prior.set(id, { d: m[3].toLowerCase() as Disposition, src });
        // Severity is read back, or a carried row fell to the tier of its id prefix on the next run. The table cell
        // wins over the frontmatter, in whichever order the two stand.
        const cell = m[2].trim();
        if (SEVERITIES.includes(cell)) priorSeverity.set(id, cell);
      } else badRows.push(l);
    }
    // Keys: the frontmatter's; without one, the unfenced lines before the legend.
    if (top < 0 ? i < end && !fenced.has(i) : i > top && i < fe) {
      // `titles: json` says that the titles are JSON scalars; a legacy title that only looks like JSON stays bare.
      if (/^titles: json\s*$/.test(l)) { fmJson = true; continue; }
      const sectionLine = l.match(/^(findings):\s*$/);
      if (sectionLine) { fmSection = sectionLine[1]; fmId = null; continue; }
      // An id outside the grammar still ends the entry before it, so that its title is not taken over.
      const idLine = l.match(/^ {2}- id: (.*)$/);
      if (idLine && fmSection) {
        const value = idLine[1].trim();
        fmId = /^(?:CR|BL|WR|IN)-\d+$/.test(value) ? value : null;
        continue;
      }
      const severityLine = l.match(/^ {4}severity: (critical|warning|info)\s*$/);
      if (severityLine && fmId && fmSection === 'findings') {
        if (!priorSeverity.has(fmId)) priorSeverity.set(fmId, severityLine[1]);
        continue;
      }
      // Ids are reused across reviews, so an id alone does not name a finding: the title is kept here.
      const titleLine = l.match(/^ {4}title: (.*)$/);
      if (titleLine && fmId && fmSection === 'findings') {
        let value = titleLine[1];
        if (fmJson) {
          try { value = JSON.parse(value) as string; } catch { /* keep the raw scalar */ }
        }
        priorTitle.set(fmId, value);
        continue;
      }
    }
  }

  const applied = new Map<string, Applied>();
  const staleFix: string[] = [];
  const orphaned: Array<{ id: string; src: string }> = [];
  const fixPrefixed: string[] = [];
  for (const fixPath of fixReports) {
    let sect: 'fixed' | 'skipped' | null = null;
    for (const h of headings(fs.readFileSync(fixPath, 'utf-8'))) {
      if (h.fence || h.skip) continue;
      const line = h.line as string;
      if (h.prefixed && !fixPrefixed.includes(h.prefixed)) fixPrefixed.push(h.prefixed);
      // Section headings are matched whole: `## Fixed Issues Verification` fixes nothing.
      if (/^##\s+Fixed(\s+Issues)?\s*$/.test(line)) { sect = 'fixed'; continue; }
      if (/^##\s+Skipped(\s+Issues)?\s*$/.test(line)) { sect = 'skipped'; continue; }
      if (/^##\s+/.test(line)) { sect = null; continue; }
      // A finding heading under no recognised section is named on the verdict line (#6126).
      if (h.id && !sect) orphaned.push({ id: h.id, src: path.basename(fixPath) });
      if (h.id && sect && !applied.has(h.id)) {
        const acted: Applied = { d: sect, src: path.basename(fixPath), t: h.title as string };
        // The first occurrence wins. The report must name the same finding: a stale one must not mark a new CR-01
        // as fixed, and that mismatch is reported.
        if (!title.has(h.id)) applied.set(h.id, acted);
        else if (!sameTitle(title.get(h.id), h.title)) {
          if (!staleFix.includes(h.id)) staleFix.push(h.id);
        } else if (fixPath === files.fixFinal) applied.set(h.id, acted);
      }
    }
  }

  // An applied outcome is an action on code and wins; a recorded decision other than `open` wins over the default.
  // Both are inherited only while the id names the same finding. A ledger without titles inherits.
  const sameFinding = (id: string): boolean => !priorTitle.has(id) || !title.has(id) || sameTitle(priorTitle.get(id), title.get(id));
  // Severity: the section of the current review, then the recorded value of the same finding, then the id prefix.
  const severityOf = (id: string): string => sectionSeverity.get(id)
    || (priorSeverity.has(id) && sameFinding(id) ? priorSeverity.get(id) as string : prefixSeverity(id));
  const drop = (id: string, d: string): void => { if (!reused.includes(`${id}=${d}`)) reused.push(`${id}=${d}`); };
  const rows: Row[] = order.map((id): Row => {
    const act = applied.get(id);
    const was = prior.get(id);
    if (act) {
      if (was && was.d !== 'open' && !sameFinding(id)) drop(id, was.d);
      return { id, sev: severityOf(id), d: act.d, src: act.src, t: title.has(id) ? title.get(id) : act.t };
    }
    if (was && was.d !== 'open' && sameFinding(id)) return { id, sev: severityOf(id), d: was.d, src: was.src || 'recorded', t: title.get(id) };
    // A reused id: the new finding is `open`, and the decision that loses its row is reported.
    if (was && was.d !== 'open') drop(id, was.d);
    return { id, sev: severityOf(id), d: 'open', src: '-', t: title.get(id) };
  });
  const orphanedLeft = orphaned.filter((o, i) => !applied.has(o.id) && orphaned.findIndex((q) => q.id === o.id && q.src === o.src) === i);
  const orphanNote = orphanedLeft.length ? ' (' + orphanedLeft.length + ' fix-report finding heading(s) sit under no recognised section (## Fixed Issues, ## Skipped Issues, ## Fixed, ## Skipped), so they were not reconciled: ' + orphanedLeft.map((o) => o.id + ' in ' + o.src).join(', ') + ')' : '';
  const prefixedNote = fixPrefixed.length ? ' (' + fixPrefixed.length + ' fix-report heading(s) carry a prefix before the id (' + fixPrefixed.slice(0, 3).join(', ') + (fixPrefixed.length > 3 ? ', ...' : '') + ') and were not reconciled)' : '';
  // A prior finding that the review no longer reports is carried, never dropped, the untriaged ones too: a re-review
  // that renumbers must not delete the record (#3829). So is a finding that only a fix report decided.
  const carriedIds = new Set([...prior.keys(), ...applied.keys()].filter((id) => !order.includes(id)));
  for (const id of carriedIds) {
    const act = applied.get(id);
    const was = prior.get(id);
    if (act && was && was.d !== 'open' && priorTitle.has(id) && !sameTitle(priorTitle.get(id), act.t)) drop(id, was.d);
    const d: Disposition = act ? act.d : (was ? was.d : 'open');
    const src = act ? act.src : (was && was.src) || (d === 'open' ? '-' : 'recorded');
    // The title of the report that decided it, else the ledger's. An empty title is known, so not `||`.
    const kt = act && typeof act.t === 'string' ? act.t : priorTitle.get(id);
    rows.push({ id, sev: severityOf(id), d, src, t: kt, carried: true });
  }

  const open = rows.filter((r) => r.d === 'open').length;
  const cell0 = (l: string): string => (l.split('|')[1] || '').trim();
  // Ledger text reaches the console: control characters are masked and the list is capped.
  const mask = (x: unknown): string => String(x).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/g, '?').slice(0, 40);
  const nameOf = (l: string): string => mask(cell0(l)) || '?';
  const names = (a: string[]): string => a.slice(0, 3).join(', ') + (a.length > 3 ? ', ...' : '');
  // A row outside the grammar whose id a new row owns is reset to open and named with what it held.
  const ids = new Set(rows.map((r) => r.id));
  const resetRows = badRows.filter((l) => ids.has(cell0(l)));
  const keptBad = badRows.filter((l) => !ids.has(cell0(l)));
  const cellAt = (l: string, i: number): string => mask((l.split('|')[i] || '').trim());
  const resetNote = resetRows.length ? ' (' + resetRows.length + ' ledger row(s) not in the id | severity | disposition | source shape were reset to open and their text is not kept: ' + names(resetRows.map((l) => nameOf(l) + ' was ' + cellAt(l, 3) + ' / ' + cellAt(l, 4))) + ')' : '';
  const badNote = keptBad.length ? ' (' + keptBad.length + ' ledger row(s) not in the id | severity | disposition | source shape: ' + names(keptBad.map(nameOf)) + '; kept verbatim, not counted)' : '';
  const duplicateNote = duplicateIds.size ? ' (' + duplicateIds.size + ' finding id(s) have more than one ledger row, and the last row of each was used: ' + names([...duplicateIds]) + ')' : '';
  const reusedNote = reused.length ? ' (' + reused.length + ' recorded decision(s) DROPPED -- the id now names a different finding, so the decision no longer has a row: ' + reused.join(', ') + ')' : '';
  const staleNote = staleFix.length ? ' (' + staleFix.length + ' fix-report entr' + (staleFix.length === 1 ? 'y titles its' : 'ies title their') + ' finding differently from the review, so ' + (staleFix.length === 1 ? 'it was' : 'they were') + ' not reconciled -- a stale report, or a re-titled one: ' + staleFix.join(', ') + ')' : '';
  const unread = txt.flatMap((l, i): Array<[string, number]> => {
    const m = !taken.has(i) && cells(l);
    return m && prior.get(m[1])?.d !== m[3].toLowerCase() ? [[m[1], i]] : [];
  });
  const lost = [...new Set(unread.map((u) => u[0]))].sort((a, b) => Number(prior.has(b)) - Number(prior.has(a)));
  const lostNote = lost.length ? ' (' + lost.length + ' finding row(s) ' + (unread.every((u) => li >= 0 && u[1] >= le) ? 'below the legend' : 'outside the ledger table') + ' are notes and are not counted: ' + names(lost.map(mask)) + ') (compare them with the table: a row that was not read may be the current one)' : '';
  const used: string[] = [];
  if (blocks.length > Number(top >= 0 && !quoted.has(top))) {
    used.push(top < 0 ? 'no frontmatter, none stands above the ' + (ti < 0 ? 'table' : 'title') : 'the frontmatter at line ' + (top + 1));
  }
  if (hi >= 0 && txt.filter((l, i) => i > hi && !quoted.has(i) && isLegend(l)).length > 1) used.push('the legend at line ' + (li + 1));
  const usedNote = used.length ? ' (used ' + used.join('; ') + ')' : '';
  if (rows.length === 0 && !unparsed && !orphanedLeft.length && !fixPrefixed.length && !at) return;

  // Scanned as pairs: an escaped pair stays, and only a pipe outside one is escaped.
  const escapePipes = (t: string): string => t.replace(/\\.|\|/g, (m) => (m === '|' ? '\\|' : m));
  const table = ['| Finding | Severity | Disposition | Source |', '|---------|----------|-------------|--------|']
    .concat(rows.map((r) => {
      const src = escapePipes(r.src || '-');
      const mark = r.carried && !/\(not in the current review\)\s*$/.test(src) ? ' (not in the current review)' : '';
      return '| ' + r.id + ' | ' + r.sev + ' | ' + r.d + ' | ' + src + mark + ' |';
    }))
    .concat(keptBad);
  const legend = ['Dispositions: `open` (recorded, not yet triaged), `fixed`, `skipped`, `deferred`.', 'Set `deferred` by hand and put the reason in the Source cell; both are preserved. A `|` in the reason is kept as prose and escaped on the next run.', 'Re-running the gate keeps every row it can. A row the current review no longer reports is kept and its Source cell flagged, so a finding does not leave this record silently. ONE exception: when a finding id is REUSED by a different finding, the earlier decision cannot keep a row — the id is taken — and it is dropped. A RECORDED decision (anything but `open`) is named on the console when that happens; a row still at `open` is replaced silently, because `open` records no decision to lose.'];
  // The person's lines stay where they were, byte for byte; an empty place gets the one blank line.
  const cr = raw.filter((l) => l.endsWith('\r')).length * 2 > raw.length ? '\r' : '';
  const generated = (a: string[]): string[] => a.join('\n').split('\n').map((l) => l + cr);
  const kept = (from: number, to: number, otherwise: string[]): string[] => {
    const s = raw.slice(from, to).filter((_, k) => !taken.has(from + k));
    return s.some((l) => l.trim()) ? s : otherwise;
  };
  const above = top > 0 ? kept(0, top, []) : [];
  const beforeTitle = ti >= 0 ? kept(fe + 1, ti, [cr]) : [cr];
  const beforeTable = hi >= 0 ? kept(start, hi, [cr]) : [cr];
  const beforeLegend = kept(hi < 0 ? start : hi + 2, end, [cr]);
  if (li < 0 && beforeLegend.some((l) => l.trim())) {
    const last = beforeLegend.pop();
    if (last) beforeLegend.push(last.endsWith('\r') ? last : last + cr);
    beforeLegend.push(cr);
  }
  const after = li >= 0 && le < raw.length ? raw.slice(le) : [''];
  const body = ([] as string[]).concat(beforeTitle, generated(['# Phase ' + padded + ': Code Review Disposition']), beforeTable, generated(table), beforeLegend, generated(legend), after);
  // A title is one line, written as a JSON scalar (YAML 1.2 holds JSON), so a colon, quote or `#` survives.
  const oneLine = (t: string): string => t.replace(/[\r\n]+/g, ' ').trim();
  const head = ['---', 'phase: ' + padded, 'review: ' + path.basename(files.review), 'titles: json', 'findings:']
    .concat(rows.map((r) => '  - id: ' + r.id + '\n    severity: ' + r.sev + '\n    disposition: ' + r.d
      // Written whenever known, an empty title too; unknown stays absent.
      + (typeof r.t === 'string' ? '\n    title: ' + JSON.stringify(oneLine(r.t)) : '')))
    .concat(['open: ' + open, 'total: ' + rows.length])
    .concat(unparsed ? ['unparsed: ' + unparsed] : [])
    .join('\n');
  const render = (stamp: string): string => ([] as string[]).concat(above, generated([head, 'recorded: ' + stamp, '---']), body).join('\n');
  const stamped = txt.slice(top, fe).find((l) => l.startsWith('recorded: ')) || '';
  const notes = staleNote + unparsedNote + reusedNote + orphanNote + prefixedNote + duplicateNote + resetNote + badNote + lostNote + usedNote;
  // Rewritten only on a real change: the timestamp alone would dirty the tree on every run.
  const norm = (s: string): string => s.replace(/\r\n/g, '\n');
  if (old && norm(old) === norm(render(stamped.slice(10)))) {
    say('Code review disposition unchanged: ' + open + ' of ' + rows.length + ' finding(s) open' + notes);
    return;
  }
  // Read-modify-write without a lock: two writers can lose an update (stated in docs/features/code-review-pipeline.md).
  // It is the shape of #3780, which #4681 closed with a lock elsewhere; this ledger has not taken that lock.
  platformWriteSync(files.ledger, render(new Date().toISOString()), { verbatim: true });
  say('Code review disposition recorded: ' + open + ' of ' + rows.length + ' finding(s) open' + notes + ' — ' + files.shown);
}

/** Commits the ledger through the commit verb, which honours `commit_docs`. A link is never handed to it. */
function commitLedger(cwd: string, ledger: string, padded: string): void {
  if (fs.lstatSync(ledger, { throwIfNoEntry: false })?.isFile() !== true) return;
  const committed = execTool(
    process.execPath,
    [resolveGsdToolsPath(), 'query', 'commit', `docs(${padded}): record code review disposition`, '--files', ledger],
    { cwd },
  );
  const { done, why } = commitAnswer(committed);
  if (done) return;
  process.stderr.write(`⚠ The disposition record was not committed${ioMod.printableArg(why)}; the step goes on without the commit\n`);
}

/**
 * The folder to read and write, or why there is none. A folder that exists is a phase folder of this project, and no
 * review file in it is a link, so that nothing is read or written outside it.
 */
function containedDir(typed: string, padded: string, projectRoot: string): { dir: string } | { refused: string } {
  if (!fs.existsSync(typed)) return { dir: typed };
  const checked = checkPhaseDirPath(typed, projectRoot);
  if (!checked.ok) return { refused: checked.detail };
  // The listed names, and the names that the step opens: some disks open a name in another letter case.
  const opened = ['REVIEW.md', 'REVIEW-DISPOSITION.md', 'REVIEW-FIX.md'].map((end) => `${padded}-${end}`);
  const linked = [...fs.readdirSync(checked.path).filter((name) => name.startsWith(`${padded}-REVIEW`)), ...opened]
    .find((name) => fs.lstatSync(path.join(checked.path, name), { throwIfNoEntry: false })?.isSymbolicLink() === true);
  return linked === undefined ? { dir: checked.path } : { refused: `${linked} is a symbolic link` };
}

/** The whole step. Returns what goes to standard output: the report lines first, then the lines about the ledger. */
function disposition(cwd: string, projectRoot: string, phaseDir: string, phaseNumber: string): string {
  const lines: string[] = [];
  const say: Say = (line) => { lines.push(line); };
  const printed = (): string => lines.map((line) => `${line}\n`).join('');
  const padded = paddedPhase(phaseDir, phaseNumber);
  if (!padded) {
    const shown = ioMod.printableArg(phaseNumber);
    say(`Code review reporting skipped (unusable phase number or directory: '${shown}')`);
    say(`Code review disposition skipped (unusable phase number or directory: '${shown}')`);
    return printed();
  }
  const contained = containedDir(path.resolve(cwd, phaseDir), padded, projectRoot);
  if ('refused' in contained) {
    const why = ioMod.printableArg(contained.refused);
    say(`Code review reporting skipped (${why})`);
    say(`Code review disposition skipped (${why})`);
    return printed();
  }
  const { dir } = contained;
  const review = path.join(dir, `${padded}-REVIEW.md`);
  const ledger = path.join(dir, `${padded}-REVIEW-DISPOSITION.md`);
  const counts = reviewCounts(review);
  report(counts, runtimeCommand(projectRoot, 'code-review'), phaseNumber, say);

  const status = counts.status || (counts.read ? 'unparsed' : 'none');
  if (counts.status === '' || counts.status === 'clean' || counts.status === 'skipped') {
    if (!isFile(ledger) && !hasFixReport(dir, padded)) {
      say(`Code review disposition skipped (status: ${status})`);
      return printed();
    }
    say(`Code review status ${status}; reconciling the fix report and any existing disposition ledger.`);
  }
  try {
    record({ review, ledger, shown: `${phaseDir}/${padded}-REVIEW-DISPOSITION.md`, fixFinal: path.join(dir, `${padded}-REVIEW-FIX.md`) },
      padded, declaredTotalOf(counts), say);
  } catch {
    say('Code review disposition record skipped (non-blocking).');
  }
  commitLedger(cwd, ledger, padded);
  return printed();
}

export = { disposition };
