/**
 * Plan scope for `/gsd-review` (#4863): review a subset of a phase's plans.
 * `parseReviewScopeArgs` reads only `--plans`, `--gaps` and `--unexecuted` from the review argv,
 * `collectReviewPlanCandidates` lists the live canonical plans (the set phase-plan-index
 * schedules, with the same executed and gap_closure rules) and `selectReviewPlans` picks the
 * subset. `buildPriorReviewBlock` and `parsePriorReviewEntries` carry the previous REVIEWS.md
 * forward as one marked block, so findings for plans outside a scoped run are not lost.
 * Read-only; never writes.
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/review-scope.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import frontmatter from './frontmatter.cjs';
import planScan from './plan-scan.cjs';
import { scanFencedBlocks } from './markdown-sectionizer.cjs';
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
import { tryWithinRoot, PathAcceptance } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4863 CJS interop import, as in the sibling modules
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4863 CJS interop import, as in the sibling modules
import coreUtils = require('./core-utils.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4863 CJS interop import, as in the sibling modules
import planDocument = require('./plan-document.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4863 CJS interop import, as in the sibling modules
import planDependencyGraph = require('./plan-dependency-graph.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4863 CJS interop import, as in the sibling modules
import planningScope = require('./planning-scope.cjs');

const { formatDiagnosticToken } = io;
const { findUnsummarizedPlans } = coreUtils;
const { parsePlanDocument, planIdFromFile } = planDocument;
const { isSummaryFileBlocked } = planDependencyGraph;
const { SCOPE } = planningScope;

export const PRIOR_REVIEW_BEGIN = '<!-- gsd:prior-review:begin -->';
export const PRIOR_REVIEW_ENTRIES = '<!-- gsd:prior-review:entries -->';
export const PRIOR_REVIEW_END = '<!-- gsd:prior-review:end -->';
const CONFLICTS_BEGIN = '<!-- gsd:plan-revision-conflicts:begin -->';
const CONFLICTS_END = '<!-- gsd:plan-revision-conflicts:end -->';

const LABEL_FIELD_CAP = 200;

/** The review flags `parseReviewScopeArgs` reads; `commands/gsd/review.md` must list each in its argument-hint. */
export const REVIEW_SCOPE_FLAGS = Object.freeze(['--plans', '--gaps', '--unexecuted'] as const);
const [PLANS_FLAG, GAPS_FLAG, UNEXECUTED_FLAG] = REVIEW_SCOPE_FLAGS;

/** The most bytes of one plan file or REVIEWS.md this module reads. */
export const REVIEW_SCOPE_READ_CAP_BYTES = 4 * 1024 * 1024;

/** A plan id is written into YAML flow sequences, `while read` loops and `####` headers: letters, digits and `. _ / -` only. */
const SAFE_PLAN_ID = /^[\p{L}\p{N}._/-]+$/u;

const SCOPE_FLAG_TEXT: Readonly<Record<'gaps' | 'unexecuted' | 'gaps+unexecuted', string>> = {
  gaps: GAPS_FLAG,
  unexecuted: UNEXECUTED_FLAG,
  'gaps+unexecuted': `${GAPS_FLAG} ${UNEXECUTED_FLAG}`,
};

export interface ReviewScopeRequest {
  plans: string[] | null;
  gaps: boolean;
  unexecuted: boolean;
}

export type ParseReviewScopeResult =
  | { ok: true; request: ReviewScopeRequest }
  | { ok: false; reason: 'usage'; detail: string };

export interface ReviewPlanCandidate {
  id: string;
  file: string;
  gapClosure: boolean;
  executed: boolean;
}

export type ReviewScopeName = 'full' | 'plans' | 'gaps' | 'unexecuted' | 'gaps+unexecuted';

export interface ExcludedPlan {
  id: string;
  reason: string;
}

export type SelectReviewPlansResult =
  | { ok: true; scope: ReviewScopeName; plans: ReviewPlanCandidate[]; excluded: ExcludedPlan[] }
  | { ok: false; reason: 'plan_not_found'; missing: string[]; available: string[] }
  | { ok: false; reason: 'plan_ambiguous'; token: string; matches: string[] }
  | { ok: false; reason: 'empty'; scope: ReviewScopeName; detail: string };

export type CollectReviewPlanCandidatesResult =
  | { ok: true; candidates: ReviewPlanCandidate[] }
  | { ok: false; reason: 'unreadable'; detail: string; file?: string };

export type ReadReviewsFileResult =
  | { ok: true; text: string }
  | { ok: false; detail: string };

export interface PriorReviewEntry {
  label: string;
  body: string;
}

function usage(detail: string): { ok: false; reason: 'usage'; detail: string } {
  return { ok: false, reason: 'usage', detail };
}

/** Split a `--plans` value into trimmed ids, or the usage refusal. */
function splitPlanList(value: string): string[] | null {
  const parts = value.split(',').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => p === '' || p.startsWith('-'))) return null;
  return [...new Set(parts)];
}

const PLANS_NEEDS_LIST = `${PLANS_FLAG} needs a comma-separated list of plan ids`;

export function parseReviewScopeArgs(tokens: readonly string[]): ParseReviewScopeResult {
  let plans: string[] | null = null;
  let gaps = false;
  let unexecuted = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i]);
    if (tok === GAPS_FLAG) {
      gaps = true;
    } else if (tok === UNEXECUTED_FLAG) {
      unexecuted = true;
    } else if (tok.startsWith(`${GAPS_FLAG}=`) || tok.startsWith(`${UNEXECUTED_FLAG}=`)) {
      return usage(`${formatDiagnosticToken(tok)}: ${tok.startsWith(`${GAPS_FLAG}=`) ? GAPS_FLAG : UNEXECUTED_FLAG} takes no value`);
    } else if (tok === PLANS_FLAG || tok.startsWith(`${PLANS_FLAG}=`)) {
      if (plans !== null) return usage(`${PLANS_FLAG} given more than once`);
      let value: string | undefined;
      if (tok === PLANS_FLAG) {
        value = i + 1 < tokens.length ? String(tokens[i + 1]) : undefined;
        i++;
        if (value === undefined || value.startsWith('-')) {
          return usage(value === undefined ? PLANS_NEEDS_LIST : `${PLANS_NEEDS_LIST}, got ${formatDiagnosticToken(value)}`);
        }
      } else {
        value = tok.slice(`${PLANS_FLAG}=`.length);
      }
      const list = splitPlanList(value);
      if (list === null) return usage(`${PLANS_NEEDS_LIST}, got ${formatDiagnosticToken(value)}`);
      plans = list;
    } else if (tok.startsWith(',')) {
      return usage(`stray plan id list fragment ${formatDiagnosticToken(tok)}: write the whole list as one token, ${PLANS_FLAG} 20,21`);
    }
  }
  if (plans !== null && (gaps || unexecuted)) return usage(`${PLANS_FLAG} cannot be combined with ${GAPS_FLAG} or ${UNEXECUTED_FLAG}`);
  return { ok: true, request: { plans, gaps, unexecuted } };
}

function isControlCode(c: number): boolean {
  return c < 0x20 || c === 0x7f;
}

/** Why a plan id cannot be written into a review prompt, or null when it is safe. */
function planIdProblem(id: string): string | null {
  const bad = !SAFE_PLAN_ID.test(id) || id.startsWith('/') || id.split('/').includes('..');
  return bad ? 'its id holds a character a plan id may not contain' : null;
}

/** The short id of a plan id: the text after its last `-`, minus a trailing `.md`; none without a `-`. */
function shortId(id: string): string | null {
  const at = id.lastIndexOf('-');
  if (at === -1) return null;
  const tail = id.slice(at + 1).replace(/\.md$/, '');
  return tail === '' ? null : tail;
}

export function selectReviewPlans(candidates: readonly ReviewPlanCandidate[], request: ReviewScopeRequest): SelectReviewPlansResult {
  const excluded: ExcludedPlan[] = [];

  if (request.plans !== null) {
    const chosen = new Set<ReviewPlanCandidate>();
    const missing: string[] = [];
    for (const token of request.plans) {
      const exact = candidates.find((c) => c.id === token);
      if (exact) {
        chosen.add(exact);
        continue;
      }
      const matches = candidates.filter((c) => shortId(c.id) === token);
      if (matches.length === 0) missing.push(token);
      else if (matches.length > 1) return { ok: false, reason: 'plan_ambiguous', token, matches: matches.map((c) => c.id) };
      else chosen.add(matches[0]);
    }
    if (missing.length > 0) return { ok: false, reason: 'plan_not_found', missing, available: candidates.map((c) => c.id) };
    const plans: ReviewPlanCandidate[] = [];
    for (const c of candidates) {
      if (chosen.has(c)) plans.push(c);
      else excluded.push({ id: c.id, reason: 'not-named' });
    }
    return { ok: true, scope: 'plans', plans, excluded };
  }

  if (request.gaps || request.unexecuted) {
    const scope: 'gaps' | 'unexecuted' | 'gaps+unexecuted' = request.gaps && request.unexecuted ? 'gaps+unexecuted' : request.gaps ? 'gaps' : 'unexecuted';
    const plans: ReviewPlanCandidate[] = [];
    for (const c of candidates) {
      if (request.gaps && !c.gapClosure) excluded.push({ id: c.id, reason: 'not-gap-closure' });
      else if (request.unexecuted && c.executed) excluded.push({ id: c.id, reason: 'executed' });
      else plans.push(c);
    }
    if (plans.length === 0) {
      const filter = request.gaps && request.unexecuted
        ? 'gap-closure plans with no completion record'
        : request.gaps ? 'gap-closure plans' : 'plans with no completion record';
      return { ok: false, reason: 'empty', scope, detail: `${SCOPE_FLAG_TEXT[scope]} selects no plan: this phase has no ${filter}` };
    }
    return { ok: true, scope, plans, excluded };
  }

  return { ok: true, scope: 'full', plans: [...candidates], excluded };
}

/**
 * Read `file` through one fd bounded to `maxBytes + 1` bytes, so a file that grows or is a device
 * cannot be read whole. Throws `RangeError` past the cap; any fs error propagates.
 */
function readBounded(file: string, maxBytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, total);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) throw new RangeError(`is larger than ${maxBytes} bytes`);
    return buf.toString('utf8', 0, total);
  } finally {
    fs.closeSync(fd);
  }
}

/** Why `file` is not a regular, in-tree, capped file, or null when it is. `root` is the realpath of the allowed tree, or null for none. */
function notReadableFile(file: string, root: string | null, maxBytes: number): string | null {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return 'is a symbolic link';
  if (root !== null && tryWithinRoot(file, root, PathAcceptance.AbsoluteInsideRoot) === null) return 'resolves outside the phase directory';
  if (!st.isFile()) return 'is not a regular file';
  if (st.size > maxBytes) return `is larger than ${maxBytes} bytes`;
  return null;
}

export function collectReviewPlanCandidates(
  phaseDir: string,
  { maxBytes = REVIEW_SCOPE_READ_CAP_BYTES }: { maxBytes?: number } = {},
): CollectReviewPlanCandidatesResult {
  try {
    const scan = planScan.scanPhasePlans(phaseDir);
    if (scan.scope !== SCOPE.COMPLETE) {
      return { ok: false, reason: 'unreadable', detail: `the plan scan is ${scan.scope}, so it cannot list every plan` };
    }
    // The same rule as phase-plan-index (cmdPhasePlanIndex): canonical live plans, countable summaries.
    const planFiles = scan.planFiles.filter(planScan.isCanonicalPlanFile).sort();
    const countable = scan.summaryFiles.filter((f) => !isSummaryFileBlocked(path.join(phaseDir, f)));
    const unsummarized = new Set(findUnsummarizedPlans(planFiles, countable));
    const root = fs.realpathSync(phaseDir);
    const refuse = (file: string, why: string): CollectReviewPlanCandidatesResult => ({
      ok: false,
      reason: 'unreadable',
      detail: `plan ${formatDiagnosticToken(file)} ${why}, so it cannot be scoped`,
      file,
    });
    const candidates: ReviewPlanCandidate[] = [];
    for (const file of planFiles) {
      const id = planIdFromFile(file) || file;
      if (planIdProblem(id) !== null) return refuse(file, 'has an id holding a character a plan id may not contain');
      const planPath = path.join(phaseDir, file);
      const why = notReadableFile(planPath, root, maxBytes);
      if (why !== null) return refuse(file, why);
      let text: string;
      try {
        text = readBounded(planPath, maxBytes);
      } catch (e) {
        if (e instanceof RangeError) return refuse(file, e.message);
        throw e;
      }
      const doc = parsePlanDocument(text, planPath);
      candidates.push({ id, file, gapClosure: doc.gapClosure, executed: !unsummarized.has(file) });
    }
    return { ok: true, candidates };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, reason: 'unreadable', detail: String(err.code || err.message || e) };
  }
}

/** Read the previous REVIEWS.md: `''` when absent; refused for a symlink, a non-regular file, a file over the cap or a read error. */
export function readReviewsFile(
  file: string,
  { maxBytes = REVIEW_SCOPE_READ_CAP_BYTES }: { maxBytes?: number } = {},
): ReadReviewsFileResult {
  const named = formatDiagnosticToken(file);
  try {
    const why = notReadableFile(file, null, maxBytes);
    if (why !== null) return { ok: false, detail: `cannot read ${named}: it ${why}` };
    return { ok: true, text: readBounded(file, maxBytes) };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { ok: true, text: '' };
    if (e instanceof RangeError) return { ok: false, detail: `cannot read ${named}: it ${err.message}` };
    return { ok: false, detail: `cannot read ${named}: ${String(err.code || err.message || e)}` };
  }
}

// ── prior-review carry ──────────────────────────────────────────────────────

interface Located {
  raw: string[];
  bare: string[];
  fenced: Uint8Array;
  blocks: ReturnType<typeof scanFencedBlocks>;
  prior: { begin: number; entries: number; end: number } | null;
}

const PRIOR_REVIEW_HEADING = '## Prior Review Cycles';
const PRIOR_REVIEW_PARAGRAPH =
  'Earlier review cycles of this phase, newest first, carried forward by scoped `/gsd-review` runs. ' +
  'A finding here is superseded for every plan the current cycle lists in `plans_reviewed`; for any other plan it is still current.';
const CYCLE_HEADING = '### Cycle ';

function markerLine(doc: Pick<Located, 'bare' | 'fenced'>, i: number, marker: string): boolean {
  return !doc.fenced[i] && doc.bare[i].trim() === marker;
}

/**
 * True when begin..entries holds only the fixed preamble (heading and paragraph, blanks aside) and
 * entries..end holds only `### Cycle` headings, each followed by one closed fenced block, blanks aside.
 * Anything else means the markers were typed into the text rather than written by `buildPriorReviewBlock`.
 */
function priorRegionsExact(doc: Located, begin: number, entries: number, end: number): boolean {
  const preamble = doc.bare.slice(begin + 1, entries).filter((l) => l.trim() !== '').map((l) => l.trim());
  if (preamble.length !== 2 || preamble[0] !== PRIOR_REVIEW_HEADING || preamble[1] !== PRIOR_REVIEW_PARAGRAPH) return false;
  for (let k = begin + 1; k < entries; k++) if (doc.fenced[k]) return false;
  let pending = false;
  for (let i = entries + 1; i < end; i++) {
    if (doc.fenced[i]) {
      const block = doc.blocks.find((b) => b.openLineIdx === i);
      if (!block || !pending || block.closeLineIdx === -1 || block.closeLineIdx >= end) return false;
      pending = false;
      i = block.closeLineIdx;
    } else if (doc.bare[i].trim() === '') {
      continue;
    } else if (doc.bare[i].startsWith(CYCLE_HEADING)) {
      if (pending) return false;
      pending = true;
    } else {
      return false;
    }
  }
  return !pending;
}

function locate(text: string): Located {
  const raw = text.split('\n');
  const bare = raw.map((l) => l.replace(/\r$/, ''));
  const blocks = scanFencedBlocks(bare);
  const fenced = new Uint8Array(bare.length);
  for (const b of blocks) fenced.fill(1, b.openLineIdx, b.closeLineIdx === -1 ? bare.length : b.closeLineIdx + 1);
  const doc: Located = { raw, bare, fenced, blocks, prior: null };

  let end = bare.length - 1;
  while (end >= 0 && bare[end].trim() === '') end--;
  if (end < 0 || !markerLine(doc, end, PRIOR_REVIEW_END)) return doc;
  let begin = end - 1;
  while (begin >= 0 && !markerLine(doc, begin, PRIOR_REVIEW_BEGIN)) begin--;
  if (begin < 0) return doc;
  let entries = begin + 1;
  while (entries < end && !markerLine(doc, entries, PRIOR_REVIEW_ENTRIES)) entries++;
  if (entries >= end) return doc;
  if (!priorRegionsExact(doc, begin, entries, end)) return doc;
  doc.prior = { begin, entries, end };
  return doc;
}

/** Remove the live Plan-Revision Conflicts block that follows the title of `head`, if there is one. */
function dropConflictsBlock(doc: Located, headLen: number): string[] {
  const head = doc.raw.slice(0, headLen);
  // The frontmatter's closing fence line, as the shared fence locator finds it; -1 without one.
  const text = doc.raw.join('\n');
  const fence = locateFrontmatterFence(text);
  let fmEnd = -1;
  if (fence && fence.closed) {
    fmEnd = text.slice(0, fence.closingStart).split('\n').length - 1;
    if (fmEnd >= headLen) fmEnd = -1;
  }
  let title = -1;
  for (let i = fmEnd + 1; i < headLen; i++) {
    if (!doc.fenced[i] && doc.bare[i].startsWith('# ')) {
      title = i;
      break;
    }
  }
  if (title === -1) return head;
  let next = title + 1;
  while (next < headLen && doc.bare[next].trim() === '') next++;
  if (next >= headLen || !markerLine(doc, next, CONFLICTS_BEGIN)) return head;
  let close = next + 1;
  while (close < headLen && !markerLine(doc, close, CONFLICTS_END)) close++;
  if (close >= headLen) return head;
  return head.slice(0, next).concat(head.slice(close + 1));
}

function labelField(value: unknown): string {
  let text = '';
  if (Array.isArray(value)) text = value.map((v) => String(v)).join(', ');
  else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') text = String(value);
  let kept = '';
  for (let i = 0; i < text.length; i++) {
    if (!isControlCode(text.charCodeAt(i))) kept += text[i];
  }
  const clean = kept.replace(/\s+/g, ' ').trim().slice(0, LABEL_FIELD_CAP);
  return clean === '' ? 'unknown' : clean;
}

function cycleLabel(body: string): string {
  let fm: Record<string, unknown> = {};
  try {
    fm = frontmatter.extractFrontmatter(body);
  } catch {
    fm = {};
  }
  return `reviewed_at ${labelField(fm['reviewed_at'])} · scope ${labelField(fm['scope'])} · plans ${labelField(fm['plans_reviewed'])}`;
}

function longestBacktickRun(text: string): number {
  let best = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      run++;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best;
}

export function buildPriorReviewBlock(previous: unknown): string {
  if (typeof previous !== 'string' || previous.trim() === '') return '';
  const doc = locate(previous);
  let older: string[] = [];
  let headLen = doc.raw.length;
  if (doc.prior) {
    older = doc.raw.slice(doc.prior.entries + 1, doc.prior.end);
    while (older.length > 0 && older[0].trim() === '') older.shift();
    while (older.length > 0 && older[older.length - 1].trim() === '') older.pop();
    headLen = doc.prior.begin;
  }
  const body = dropConflictsBlock(doc, headLen).join('\n').replace(/\s+$/, '');
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1));
  const lines = [
    PRIOR_REVIEW_BEGIN,
    PRIOR_REVIEW_HEADING,
    '',
    PRIOR_REVIEW_PARAGRAPH,
    '',
    PRIOR_REVIEW_ENTRIES,
    `${CYCLE_HEADING}${cycleLabel(body)}`,
    '',
    `${fence}markdown`,
    body,
    fence,
  ];
  if (older.length > 0) lines.push('', ...older);
  lines.push(PRIOR_REVIEW_END);
  return `${lines.join('\n')}\n`;
}

export function parsePriorReviewEntries(text: unknown): PriorReviewEntry[] {
  if (typeof text !== 'string') return [];
  const doc = locate(text);
  if (!doc.prior) return [];
  const { entries, end } = doc.prior;
  const headings: number[] = [];
  for (let i = entries + 1; i < end; i++) {
    if (!doc.fenced[i] && doc.bare[i].startsWith(CYCLE_HEADING)) headings.push(i);
  }
  return headings.map((i, n) => {
    const nextHeading = n + 1 < headings.length ? headings[n + 1] : end;
    // The body is the first closed fence that opens after this heading and before the next one.
    const block = doc.blocks.find((b) => b.openLineIdx > i);
    const owns = block !== undefined && block.openLineIdx < nextHeading && block.closeLineIdx !== -1 && block.closeLineIdx < end;
    return {
      label: doc.bare[i].slice(CYCLE_HEADING.length),
      body: owns ? doc.raw.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n') : '',
    };
  });
}
