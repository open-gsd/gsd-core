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
import { platformWriteSync } from './shell-command-projection.cjs';
import { readPlanBounded, MAX_PLAN_BYTES } from './review-read-check.cjs';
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

/** The most bytes of REVIEWS.md or a carried block file this module reads; a plan is capped at `MAX_PLAN_BYTES`. */
export const REVIEWS_READ_CAP_BYTES = 4 * 1024 * 1024;

/**
 * A plan id is written into YAML flow sequences, `while read` loops and `####` headers: letters,
 * combining marks, digits and `. _ + / -` only. No space: a plan header `#### <path>` cannot hold one.
 */
const SAFE_PLAN_ID = /^[\p{L}\p{M}\p{N}._+/-]+$/u;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

const SCOPE_FLAG_TEXT: Readonly<Record<'gaps' | 'unexecuted' | 'gaps+unexecuted', string>> = {
  gaps: GAPS_FLAG,
  unexecuted: UNEXECUTED_FLAG,
  'gaps+unexecuted': `${GAPS_FLAG} ${UNEXECUTED_FLAG}`,
};

export interface ReviewScopeRequest {
  plans: string[] | null;
  gaps: boolean;
  unexecuted: boolean;
  /**
   * The bare words after the `--plans` value, when there are any: `02 03,04` may be a list written with spaces. Other flags
   * are passed over (a flag in `REVIEW_VALUE_FLAGS` together with its value word); a second `--plans` or a word starting
   * with `,` ends the scan.
   */
  plansTrailing?: string[];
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
  | { ok: false; reason: 'name_clash'; detail: string; plan: string; matches: string[] }
  | { ok: false; reason: 'usage'; detail: string }
  | { ok: false; reason: 'empty'; scope: ReviewScopeName; detail: string };

export type CollectReviewPlanCandidatesResult =
  | { ok: true; candidates: ReviewPlanCandidate[] }
  | { ok: false; reason: 'unreadable'; detail: string; file?: string }
  | { ok: false; reason: 'name_clash'; detail: string; plan: string; matches: string[] };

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

/**
 * The review flags that take a value (review.md `gather_context` reads `--phase N` and `--ws <name>`, each also as
 * `--flag=value`); the value word of the space form is not a plan id. A parity test holds this to the workflow's parsing.
 */
export const REVIEW_VALUE_FLAGS: readonly string[] = ['--phase', '--ws'];

const PLANS_NEEDS_LIST = `${PLANS_FLAG} needs a comma-separated list of plan ids`;

export function parseReviewScopeArgs(tokens: readonly string[]): ParseReviewScopeResult {
  let plans: string[] | null = null;
  let gaps = false;
  let unexecuted = false;
  let plansTrailing: string[] = [];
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
      // Whether a word is a plan id is for selectReviewPlans, which knows the plan ids.
      // The words after the value, across the other review flags: a value-less flag (`--codex`, `--all`) is skipped,
      // a flag that takes a value (`--phase 03`, `--ws name`) is skipped with its value, and a second `--plans` ends it.
      plansTrailing = [];
      for (let j = i + 1; j < tokens.length; j++) {
        const word = String(tokens[j]);
        if (word === PLANS_FLAG || word.startsWith(`${PLANS_FLAG}=`) || word.startsWith(',')) break;
        if (REVIEW_VALUE_FLAGS.includes(word)) j++;
        else if (!word.startsWith('-')) plansTrailing.push(word);
      }
    } else if (tok.startsWith(',')) {
      return usage(`stray plan id list fragment ${formatDiagnosticToken(tok)}: write the whole list as one token, ${PLANS_FLAG} 20,21`);
    }
  }
  if (plans !== null && (gaps || unexecuted)) return usage(`${PLANS_FLAG} cannot be combined with ${GAPS_FLAG} or ${UNEXECUTED_FLAG}`);
  return { ok: true, request: plansTrailing.length === 0 ? { plans, gaps, unexecuted } : { plans, gaps, unexecuted, plansTrailing } };
}

function isControlCode(c: number): boolean {
  return c < 0x20 || c === 0x7f;
}

/** Why a plan id cannot be written into a review prompt, or null when it is safe. */
function planIdProblem(id: string): string | null {
  // Default-ignorable code points (U+034F, U+FE0F, U+200B ...) render as nothing, so two ids could look alike.
  const bad = !SAFE_PLAN_ID.test(id) || DEFAULT_IGNORABLE.test(id) || id.startsWith('/') || id.split('/').includes('..');
  return bad ? 'has an id holding a character a plan id may not contain' : null;
}

/** The short id of a plan id: the text after its last `-`, minus a trailing `.md`; none without a `-`. */
function shortId(id: string): string | null {
  const at = id.lastIndexOf('-');
  if (at === -1) return null;
  const tail = id.slice(at + 1).replace(/\.md$/, '');
  return tail === '' ? null : tail;
}

interface PlanClash {
  plan: string;
  matches: string[];
  files: string[];
}

/** The first two plans whose ids are equal after NFC normalization (the form `--plans` is matched in), or null. */
function nfcClash(items: readonly { id: string; file: string }[]): PlanClash | null {
  const seen = new Map<string, { id: string; file: string }>();
  for (const item of items) {
    const key = item.id.normalize('NFC');
    const twin = seen.get(key);
    if (twin !== undefined) return { plan: twin.id, matches: [twin.id, item.id], files: [twin.file, item.file] };
    seen.set(key, item);
  }
  return null;
}

/** `text` with every code unit outside printable ASCII written as \\uXXXX, so no mark renders as nothing. */
function escapeCodeUnits(text: string): string {
  let escaped = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    escaped += code >= 0x20 && code <= 0x7e ? text[i] : `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return escaped;
}

/** A plan file named so two that look alike can be told apart: its path, the same with every non-ASCII code unit as \uXXXX, and its normalization form. */
function describePlanFile(file: string): string {
  const escaped = escapeCodeUnits(file);
  const form = file === file.normalize('NFC') ? 'NFC' : file === file.normalize('NFD') ? 'NFD' : 'neither NFC nor NFD';
  return `${formatDiagnosticToken(file)} = ${escaped} (${form})`;
}

/** The refusal for two plan files whose ids are equal after NFC; one shape for the scan and for a selection. */
function ambiguousPlans(clash: PlanClash): { ok: false; reason: 'name_clash'; detail: string; plan: string; matches: string[] } {
  return {
    ok: false,
    reason: 'name_clash',
    detail: `two plan files have the same id after Unicode normalization; rename one so each id is distinct: ${clash.files.map(describePlanFile).join('; ')}`,
    plan: clash.plan,
    matches: clash.matches,
  };
}

export function selectReviewPlans(candidates: readonly ReviewPlanCandidate[], request: ReviewScopeRequest): SelectReviewPlansResult {
  const excluded: ExcludedPlan[] = [];

  if (request.plans !== null) {
    // `--plans 02 03,04` names one plan and leaves `03,04` as stray words; the items of them that are plan ids were meant as part of the list.
    if (request.plansTrailing !== undefined) {
      // The plans a token names: the exact id, else every plan with that short id.
      const resolve = (item: string): ReviewPlanCandidate[] => {
        const want = item.normalize('NFC');
        const exact = candidates.filter((c) => c.id.normalize('NFC') === want);
        return exact.length > 0 ? exact : candidates.filter((c) => shortId(c.id)?.normalize('NFC') === want);
      };
      const items = request.plansTrailing.flatMap((word) => splitPlanList(word) ?? word.split(',').map((x) => x.trim()).filter(Boolean));
      const ids = items.filter((item) => resolve(item).length > 0);
      // The plans a token names, as one key; a token that names none is its own.
      const keyOf = (item: string): string => {
        const named = resolve(item);
        return named.length > 0 ? named.map((c) => c.id.normalize('NFC')).join('\n') : `\0${item.normalize('NFC')}`;
      };
      const listed = new Set(request.plans.map(keyOf));
      // A word that only repeats a plan already in the list (`--plans 01 12-01`) adds nothing to the selection.
      if (ids.some((item) => !listed.has(keyOf(item)))) {
        // In typed order, once per plan: `01` and `12-01` are one plan.
        const seen = new Set<string>();
        const typed: string[] = [];
        for (const item of [...request.plans, ...ids]) {
          const key = keyOf(item);
          if (seen.has(key)) continue;
          seen.add(key);
          typed.push(item);
        }
        // Pasteable as written: only the marks that render as nothing, and control characters, are spelled out.
        const shown = typed.join(',').replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, (ch) => {
          const code = ch.codePointAt(0) as number;
          return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
        });
        return { ok: false, reason: 'usage', detail: `${PLANS_FLAG} takes one comma-separated list; write ${PLANS_FLAG} ${shown}` };
      }
    }
    const chosen = new Set<ReviewPlanCandidate>();
    const missing: string[] = [];
    // Compared in NFC, so a decomposed file name matches a composed token and the reverse; ids are reported as written.
    for (const token of request.plans) {
      const want = token.normalize('NFC');
      // Two plans equal in NFC that this token names cannot be told apart; a clash among plans it does not name is not its concern.
      const exacts = candidates.filter((c) => c.id.normalize('NFC') === want);
      const exactClash = nfcClash(exacts);
      if (exactClash !== null) return ambiguousPlans(exactClash);
      if (exacts.length > 0) {
        chosen.add(exacts[0]);
        continue;
      }
      const matches = candidates.filter((c) => shortId(c.id)?.normalize('NFC') === want);
      const shortClash = nfcClash(matches);
      if (shortClash !== null) return ambiguousPlans(shortClash);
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

/** The stat identity a read must still see on the file it opens. */
type FileIdentity = { dev: number; ino: number };

/** Why `file` is not a regular, in-tree, capped file (null with its identity when it is). `root` is the realpath of the allowed tree, or null for none. */
function checkReadableFile(file: string, root: string | null, maxBytes: number): { why: string } | { identity: FileIdentity } {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return { why: 'is a symbolic link' };
  if (root !== null && tryWithinRoot(file, root, PathAcceptance.AbsoluteInsideRoot) === null) return { why: 'resolves outside the phase directory' };
  if (!st.isFile()) return { why: 'is not a regular file' };
  if (st.size > maxBytes) return { why: `is larger than ${maxBytes} bytes` };
  return { identity: { dev: st.dev, ino: st.ino } };
}

/**
 * Read `file` after `checkReadableFile`: one no-follow descriptor whose identity must match the
 * lstat, bounded to `maxBytes`. Returns the text, or why it cannot be read; an fs error propagates.
 */
function readCheckedFile(file: string, root: string | null, maxBytes: number): { text: string } | { why: string } {
  const checked = checkReadableFile(file, root, maxBytes);
  if ('why' in checked) return checked;
  let text: string | null;
  try {
    text = readPlanBounded(file, maxBytes, { noFollow: true, expect: checked.identity });
  } catch (e) {
    if ((e as { code?: string }).code === 'ELOOP') return { why: 'is a symbolic link' };
    throw e;
  }
  if (text === null) return { why: `changed while it was read or is larger than ${maxBytes} bytes` };
  return { text };
}

export function collectReviewPlanCandidates(
  phaseDir: string,
  { maxBytes = MAX_PLAN_BYTES }: { maxBytes?: number } = {},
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
    // `detail` names what is wrong with the plan; the caller names the plan.
    const refuse = (file: string, why: string): CollectReviewPlanCandidatesResult => ({
      ok: false,
      reason: 'unreadable',
      detail: `${why}, so the review cannot send it`,
      file,
    });
    const named: { id: string; file: string }[] = [];
    for (const file of planFiles) {
      const id = planIdFromFile(file) || file;
      const idProblem = planIdProblem(id);
      if (idProblem !== null) return refuse(file, idProblem);
      named.push({ id, file });
    }
    // The ids are matched in NFC (selectReviewPlans), so two that differ only in normalization name no plan uniquely.
    // That depends on names alone, so it is settled before any plan is read.
    const clash = nfcClash(named);
    if (clash !== null) return ambiguousPlans(clash);
    const candidates: ReviewPlanCandidate[] = [];
    for (const { id, file } of named) {
      const planPath = path.join(phaseDir, file);
      const read = readCheckedFile(planPath, root, maxBytes);
      if ('why' in read) return refuse(file, read.why);
      const doc = parsePlanDocument(read.text, planPath);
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
  { maxBytes = REVIEWS_READ_CAP_BYTES }: { maxBytes?: number } = {},
): ReadReviewsFileResult {
  const named = formatDiagnosticToken(file);
  try {
    const read = readCheckedFile(file, null, maxBytes);
    if ('why' in read) return { ok: false, detail: `cannot read ${named}: it ${read.why}` };
    return { ok: true, text: read.text };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { ok: true, text: '' };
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
// The paragraph under the heading; the reader accepts any paragraph, so a wording change keeps old files valid.
const PRIOR_REVIEW_PARAGRAPH =
  'Earlier review cycles of this phase, newest first, carried forward by scoped `/gsd-review` runs. ' +
  'A finding here is superseded for every plan the current cycle lists in `plans_reviewed`; for any other plan it is still current.';
const CYCLE_HEADING = '### Cycle ';

function markerLine(doc: Pick<Located, 'bare' | 'fenced'>, i: number, marker: string): boolean {
  return !doc.fenced[i] && doc.bare[i].trim() === marker;
}

const PRIOR_MARKERS: readonly string[] = [PRIOR_REVIEW_BEGIN, PRIOR_REVIEW_ENTRIES, PRIOR_REVIEW_END];

/**
 * True when begin..entries holds the `## Prior Review Cycles` heading among its unfenced non-blank
 * lines and no marker line or `### ` heading, and entries..end holds only `### Cycle` headings, each
 * followed by one closed fenced block, blanks aside. Anything else means the markers were typed into
 * the text rather than written by `buildPriorReviewBlock`.
 */
function priorRegionsExact(doc: Located, begin: number, entries: number, end: number): boolean {
  let heading = false;
  for (let k = begin + 1; k < entries; k++) {
    if (doc.fenced[k]) continue;
    const line = doc.bare[k].trim();
    if (line === PRIOR_REVIEW_HEADING) heading = true;
    else if (PRIOR_MARKERS.includes(line) || doc.bare[k].startsWith('### ')) return false;
  }
  if (!heading) return false;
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

/** True when the first line of `text` ends in CRLF: the file's line ending. */
function usesCrlf(text: string): boolean {
  return /^[^\n]*\r\n/.test(text);
}

/**
 * `lines` (a text split on `\n`) without its trailing whitespace-only lines and without the final
 * line terminator: in a CRLF text the `\r` ending the last non-blank line is half of that
 * terminator, so it goes too. Trailing spaces on the last line (a hard break) and every `\r`
 * before it stay.
 */
function dropTrailingBlankLines(lines: readonly string[], crlf: boolean): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  const kept = lines.slice(0, end);
  if (crlf && kept.length > 0) kept[kept.length - 1] = kept[kept.length - 1].replace(/\r$/, '');
  return kept;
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
  let headLen = doc.raw.length;
  if (doc.prior) headLen = doc.prior.begin;
  // Older entries are written afresh from their parsed label and body, so each frame is this module's own
  // and a body keeps exactly the bytes it was carried with.
  const older = doc.prior ? entriesOf(doc) : [];
  const body = dropTrailingBlankLines(dropConflictsBlock(doc, headLen), usesCrlf(previous)).join('\n');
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
  for (const entry of older) {
    const olderFence = '`'.repeat(Math.max(3, longestBacktickRun(entry.body) + 1));
    lines.push('', `${CYCLE_HEADING}${entry.label}`, '', `${olderFence}markdown`, entry.body, olderFence);
  }
  lines.push(PRIOR_REVIEW_END);
  return `${lines.join('\n')}\n`;
}

/**
 * The lines between an entry's fences, joined. A body excludes its final line terminator. In a CRLF
 * frame (the closing fence line ends in `\r`) the last body line is ended by `\r\n`, and exactly
 * that one `\r` goes; a `\r` of the body's own, before it, stays.
 */
function entryBody(doc: Located, open: number, close: number): string {
  return entryBodyLines(doc, open, close).join('\n');
}

/** The lines of an entry's body, the frame's half of the final terminator already taken off the last one. */
function entryBodyLines(doc: Located, open: number, close: number): string[] {
  const lines = doc.raw.slice(open + 1, close);
  if (lines.length > 0 && doc.raw[close].endsWith('\r')) lines[lines.length - 1] = lines[lines.length - 1].replace(/\r$/, '');
  return lines;
}

/** The entries of the prior-review section `doc` ends in, newest first; none without one. */
function entriesOf(doc: Located): PriorReviewEntry[] {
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
      body: owns ? entryBody(doc, block.openLineIdx, block.closeLineIdx) : '',
    };
  });
}

export function parsePriorReviewEntries(text: unknown): PriorReviewEntry[] {
  return typeof text === 'string' ? entriesOf(locate(text)) : [];
}

export type AppendPriorReviewBlockResult = { ok: true; text: string } | { ok: false; detail: string };

export type CheckFreshReviewsResult = { ok: true } | { ok: false; detail: string };

/**
 * Whether a freshly written REVIEWS.md can take a carried block, or be committed without one: a
 * prior-review section it already ends in means the append ran twice or the old section was copied,
 * a marker line outside a code block would be taken for a carried block's own, and a code block it
 * leaves open would swallow whatever is appended.
 */
export function checkFreshReviews(fresh: string): CheckFreshReviewsResult {
  const doc = locate(fresh);
  const open = doc.blocks.find((b) => b.closeLineIdx === -1);
  if (open) {
    return { ok: false, detail: `line ${open.openLineIdx + 1} opens a code block that is never closed, so the carried block would read as part of it` };
  }
  if (doc.prior !== null) {
    return {
      ok: false,
      detail: 'REVIEWS.md already ends in a carried prior-review section (was append run twice, or was the old section copied?); rewrite it from this cycle\'s reviews alone',
    };
  }
  for (let i = 0; i < doc.bare.length; i++) {
    if (!doc.fenced[i] && PRIOR_MARKERS.includes(doc.bare[i].trim())) {
      return { ok: false, detail: `line ${i + 1} is a prior-review marker outside a code block; quote it inside a code block or backticks` };
    }
  }
  return { ok: true };
}

/**
 * `block` with the line ending of its frame lines (markers, headings, fences, blank separators)
 * set to `eol`. The lines inside each entry's fence are the carried review's own bytes and stay as
 * they are, a `\r` included, so an entry reads back the same whatever the file it lands in.
 */
function frameLineEndings(block: string, eol: string): string {
  const doc = locate(block);
  const inBody = new Uint8Array(doc.raw.length);
  const lastOfBody = new Uint8Array(doc.raw.length);
  const raw = doc.raw.slice();
  if (doc.prior) {
    for (const b of doc.blocks) {
      if (b.openLineIdx > doc.prior.entries && b.closeLineIdx !== -1 && b.closeLineIdx < doc.prior.end) {
        inBody.fill(1, b.openLineIdx + 1, b.closeLineIdx);
        // A block that is itself CRLF ended its last body line with the frame's `\r`: off it goes, as on a read.
        entryBodyLines(doc, b.openLineIdx, b.closeLineIdx).forEach((line, n) => {
          raw[b.openLineIdx + 1 + n] = line;
        });
        if (b.closeLineIdx > b.openLineIdx + 1) lastOfBody[b.closeLineIdx - 1] = 1;
      }
    }
  }
  // The block ends at its end marker: the blank lines after it (`\n\n`, `\n\r`, or the empty piece after a final newline) go,
  // and the end marker, with or without a newline of its own, gets the file's terminator like every other frame line.
  const kept = dropTrailingBlankLines(raw, false).length;
  // A body line keeps its bytes and ends in `\n`; the last one ends in the frame's own terminator, so a
  // `\r` the body itself ends in stays apart from the one that belongs to the frame.
  return raw.slice(0, kept).map((line, i) => {
    if (inBody[i]) return lastOfBody[i] ? `${line}${eol}` : `${line}\n`;
    return `${line.replace(/\r$/, '')}${eol}`;
  }).join('');
}

/**
 * `fresh` (the REVIEWS.md just written) followed by `block` (from `buildPriorReviewBlock`), or why
 * that would not read back. Only trailing blank lines of `fresh` go (a trailing hard break on its
 * last line stays); a CRLF `fresh` gets the separator and the block in CRLF.
 */
export function appendPriorReviewBlock(fresh: string, block: string): AppendPriorReviewBlockResult {
  const checked = checkFreshReviews(fresh);
  if (!checked.ok) return checked;
  const expected = parsePriorReviewEntries(block);
  if (expected.length === 0) return { ok: false, detail: 'the carried block holds no prior-review entry' };
  const crlf = usesCrlf(fresh);
  const eol = crlf ? '\r\n' : '\n';
  const text = `${dropTrailingBlankLines(fresh.split('\n'), crlf).join('\n')}${eol}${eol}${frameLineEndings(block, eol)}`;
  const got = parsePriorReviewEntries(text);
  const same = got.length === expected.length && got.every((e, n) => e.label === expected[n].label && e.body === expected[n].body);
  if (!same) return { ok: false, detail: 'the result would not read back with exactly the carried entries' };
  return { ok: true, text };
}

export type AppendPriorReviewFileResult =
  | { ok: true; appended: false }
  | { ok: true; appended: true; entries: number }
  | { ok: false; reason: 'refused' | 'unreadable' | 'write_failed'; detail: string };

/**
 * Append the block in `blockFile` to `reviewsFile`: a missing block file or REVIEWS.md is a
 * refusal, and the checks on the REVIEWS.md text run whether or not the block is empty. An empty
 * block changes nothing; otherwise the new text replaces the file by temp file and rename.
 */
export function appendPriorReviewBlockToFile(reviewsFile: string, blockFile: string): AppendPriorReviewFileResult {
  const block = readReviewsFile(blockFile, { maxBytes: REVIEWS_READ_CAP_BYTES });
  if (!block.ok) return { ok: false, reason: 'unreadable', detail: block.detail };
  if (block.text === '' && !fs.existsSync(blockFile)) {
    return { ok: false, reason: 'refused', detail: 'the carried block file is missing: the carry step did not run or failed' };
  }
  const named = formatDiagnosticToken(reviewsFile);
  const fresh = readReviewsFile(reviewsFile, { maxBytes: REVIEWS_READ_CAP_BYTES });
  if (!fresh.ok) return { ok: false, reason: 'unreadable', detail: fresh.detail };
  if (fresh.text === '' && !fs.existsSync(reviewsFile)) return { ok: false, reason: 'refused', detail: `${named} does not exist, so there is nothing to append to` };
  if (block.text.trim() === '') {
    const checked = checkFreshReviews(fresh.text);
    return checked.ok ? { ok: true, appended: false } : { ok: false, reason: 'refused', detail: `${named}: ${checked.detail}` };
  }
  const result = appendPriorReviewBlock(fresh.text, block.text);
  if (!result.ok) return { ok: false, reason: 'refused', detail: `${named}: ${result.detail}` };
  try {
    platformWriteSync(reviewsFile, result.text, { verbatim: true, atomic: true });
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, reason: 'write_failed', detail: `cannot write ${named}: ${String(err.code || err.message || e)}` };
  }
  return { ok: true, appended: true, entries: parsePriorReviewEntries(block.text).length };
}
