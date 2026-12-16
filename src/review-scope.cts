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
  | { ok: false; reason: 'unreadable'; detail: string };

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

const PLANS_NEEDS_LIST = '--plans needs a comma-separated list of plan ids';

export function parseReviewScopeArgs(tokens: readonly string[]): ParseReviewScopeResult {
  let plans: string[] | null = null;
  let gaps = false;
  let unexecuted = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i]);
    if (tok === '--gaps') {
      gaps = true;
    } else if (tok === '--unexecuted') {
      unexecuted = true;
    } else if (tok.startsWith('--gaps=') || tok.startsWith('--unexecuted=')) {
      return usage(`${formatDiagnosticToken(tok)}: ${tok.startsWith('--gaps=') ? '--gaps' : '--unexecuted'} takes no value`);
    } else if (tok === '--plans' || tok.startsWith('--plans=')) {
      if (plans !== null) return usage('--plans given more than once');
      let value: string | undefined;
      if (tok === '--plans') {
        value = i + 1 < tokens.length ? String(tokens[i + 1]) : undefined;
        i++;
        if (value === undefined || value.startsWith('-')) {
          return usage(value === undefined ? PLANS_NEEDS_LIST : `${PLANS_NEEDS_LIST}, got ${formatDiagnosticToken(value)}`);
        }
      } else {
        value = tok.slice('--plans='.length);
      }
      const list = splitPlanList(value);
      if (list === null) return usage(`${PLANS_NEEDS_LIST}, got ${formatDiagnosticToken(value)}`);
      plans = list;
    } else if (tok.startsWith(',')) {
      return usage(`stray plan id list fragment ${formatDiagnosticToken(tok)}: write the whole list as one token, --plans 20,21`);
    }
  }
  if (plans !== null && (gaps || unexecuted)) return usage('--plans cannot be combined with --gaps or --unexecuted');
  return { ok: true, request: { plans, gaps, unexecuted } };
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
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
  const safe: ReviewPlanCandidate[] = [];
  for (const c of candidates) {
    if (hasControlChar(c.id)) excluded.push({ id: c.id, reason: 'unsafe-name' });
    else safe.push(c);
  }

  if (request.plans !== null) {
    const chosen = new Set<ReviewPlanCandidate>();
    const missing: string[] = [];
    for (const token of request.plans) {
      const exact = safe.find((c) => c.id === token);
      if (exact) {
        chosen.add(exact);
        continue;
      }
      const matches = safe.filter((c) => shortId(c.id) === token);
      if (matches.length === 0) missing.push(token);
      else if (matches.length > 1) return { ok: false, reason: 'plan_ambiguous', token, matches: matches.map((c) => c.id) };
      else chosen.add(matches[0]);
    }
    if (missing.length > 0) return { ok: false, reason: 'plan_not_found', missing, available: safe.map((c) => c.id) };
    const plans: ReviewPlanCandidate[] = [];
    for (const c of safe) {
      if (chosen.has(c)) plans.push(c);
      else excluded.push({ id: c.id, reason: 'not-named' });
    }
    return { ok: true, scope: 'plans', plans, excluded };
  }

  if (request.gaps || request.unexecuted) {
    const scope: ReviewScopeName = request.gaps && request.unexecuted ? 'gaps+unexecuted' : request.gaps ? 'gaps' : 'unexecuted';
    const plans: ReviewPlanCandidate[] = [];
    for (const c of safe) {
      if (request.gaps && !c.gapClosure) excluded.push({ id: c.id, reason: 'not-gap-closure' });
      else if (request.unexecuted && c.executed) excluded.push({ id: c.id, reason: 'executed' });
      else plans.push(c);
    }
    if (plans.length === 0) {
      const filter = request.gaps && request.unexecuted
        ? 'gap-closure plans with no completion record'
        : request.gaps ? 'gap-closure plans' : 'plans with no completion record';
      return { ok: false, reason: 'empty', scope, detail: `--${scope.replace('+', ' --')} selects no plan: this phase has no ${filter}` };
    }
    return { ok: true, scope, plans, excluded };
  }

  return { ok: true, scope: 'full', plans: safe, excluded };
}

export function collectReviewPlanCandidates(phaseDir: string): CollectReviewPlanCandidatesResult {
  try {
    const scan = planScan.scanPhasePlans(phaseDir);
    if (scan.scope !== SCOPE.COMPLETE) {
      return { ok: false, reason: 'unreadable', detail: `the plan scan is ${scan.scope}, so it cannot list every plan` };
    }
    // The same rule as phase-plan-index (cmdPhasePlanIndex): canonical live plans, countable summaries.
    const planFiles = scan.planFiles.filter(planScan.isCanonicalPlanFile).sort();
    const countable = scan.summaryFiles.filter((f) => !isSummaryFileBlocked(path.join(phaseDir, f)));
    const unsummarized = new Set(findUnsummarizedPlans(planFiles, countable));
    const candidates: ReviewPlanCandidate[] = planFiles.map((file) => {
      const planPath = path.join(phaseDir, file);
      const doc = parsePlanDocument(fs.readFileSync(planPath, 'utf-8'), planPath);
      return { id: planIdFromFile(file) || file, file, gapClosure: doc.gapClosure, executed: !unsummarized.has(file) };
    });
    return { ok: true, candidates };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, reason: 'unreadable', detail: String(err.code || err.message || e) };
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

function markerLine(L: Pick<Located, 'bare' | 'fenced'>, i: number, marker: string): boolean {
  return !L.fenced[i] && L.bare[i].trim() === marker;
}

function locate(text: string): Located {
  const raw = text.split('\n');
  const bare = raw.map((l) => l.replace(/\r$/, ''));
  const blocks = scanFencedBlocks(bare);
  const fenced = new Uint8Array(bare.length);
  for (const b of blocks) fenced.fill(1, b.openLineIdx, b.closeLineIdx === -1 ? bare.length : b.closeLineIdx + 1);
  const L: Located = { raw, bare, fenced, blocks, prior: null };

  let end = bare.length - 1;
  while (end >= 0 && bare[end].trim() === '') end--;
  if (end < 0 || !markerLine(L, end, PRIOR_REVIEW_END)) return L;
  let begin = end - 1;
  while (begin >= 0 && !markerLine(L, begin, PRIOR_REVIEW_BEGIN)) begin--;
  if (begin < 0) return L;
  let entries = begin + 1;
  while (entries < end && !markerLine(L, entries, PRIOR_REVIEW_ENTRIES)) entries++;
  if (entries >= end) return L;
  L.prior = { begin, entries, end };
  return L;
}

/** Remove the live Plan-Revision Conflicts block that follows the title of `head`, if there is one. */
function dropConflictsBlock(L: Located, headLen: number): string[] {
  const head = L.raw.slice(0, headLen);
  // The frontmatter's closing fence line, as the shared fence locator finds it; -1 without one.
  const text = L.raw.join('\n');
  const fence = locateFrontmatterFence(text);
  let fmEnd = -1;
  if (fence && fence.closed) {
    fmEnd = text.slice(0, fence.closingStart).split('\n').length - 1;
    if (fmEnd >= headLen) fmEnd = -1;
  }
  let title = -1;
  for (let i = fmEnd + 1; i < headLen; i++) {
    if (!L.fenced[i] && L.bare[i].startsWith('# ')) {
      title = i;
      break;
    }
  }
  if (title === -1) return head;
  let next = title + 1;
  while (next < headLen && L.bare[next].trim() === '') next++;
  if (next >= headLen || !markerLine(L, next, CONFLICTS_BEGIN)) return head;
  let close = next + 1;
  while (close < headLen && !markerLine(L, close, CONFLICTS_END)) close++;
  if (close >= headLen) return head;
  return head.slice(0, next).concat(head.slice(close + 1));
}

function labelField(value: unknown): string {
  let text = '';
  if (Array.isArray(value)) text = value.map((v) => String(v)).join(', ');
  else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') text = String(value);
  let kept = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f) kept += text[i];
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
  const L = locate(previous);
  let older: string[] = [];
  let headLen = L.raw.length;
  if (L.prior) {
    older = L.raw.slice(L.prior.entries + 1, L.prior.end);
    while (older.length > 0 && older[0].trim() === '') older.shift();
    while (older.length > 0 && older[older.length - 1].trim() === '') older.pop();
    headLen = L.prior.begin;
  }
  const body = dropConflictsBlock(L, headLen).join('\n').replace(/\s+$/, '');
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1));
  const lines = [
    PRIOR_REVIEW_BEGIN,
    '## Prior Review Cycles',
    '',
    'Earlier review cycles of this phase, newest first, carried forward by scoped `/gsd-review` runs. ' +
      'A finding here is superseded for every plan the current cycle lists in `plans_reviewed`; for any other plan it is still current.',
    '',
    PRIOR_REVIEW_ENTRIES,
    `### Cycle ${cycleLabel(body)}`,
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
  const L = locate(text);
  if (!L.prior) return [];
  const { entries, end } = L.prior;
  const out: PriorReviewEntry[] = [];
  const heading = '### Cycle ';
  for (let i = entries + 1; i < end; i++) {
    if (L.fenced[i] || !L.bare[i].startsWith(heading)) continue;
    const label = L.bare[i].slice(heading.length);
    const block = L.blocks.find((b) => b.openLineIdx > i && b.closeLineIdx !== -1 && b.closeLineIdx < end);
    out.push({ label, body: block ? L.raw.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n') : '' });
  }
  return out;
}
