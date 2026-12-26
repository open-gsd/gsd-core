/**
 * Open Artifact Audit — Cross-type unresolved state scanner
 *
 * Scans all .planning/ artifact categories for items with open/unresolved state.
 * Returns structured JSON for workflow consumption.
 * Called by: gsd-tools.cjs audit-open
 * Used by: /gsd:complete-milestone pre-close gate
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/audit.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { platformReadSync } from './shell-command-projection.cjs';
import { collectSection } from './markdown-sectionizer.cjs';
import { splitLines } from './text-lines.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtils = require('./core-utils.cjs');
const { normalizeLineEndings } = coreUtils;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, planningRoot, quickDirFrom, debugDir, todosDir } = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatter = require('./frontmatter.cjs');
// #4378 (roll-in): scanSeeds publishes the SAME canonical seed identity the
// list-seeds gate derives — one grammar, two surfaces, no drift. commands.cjs
// does not require this module, so the edge is acyclic.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import commandsModule = require('./commands.cjs');
const { extractFrontmatter, frontmatterBlock, spliceFrontmatter, isFrontmatterWriteRefusal } = frontmatter;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdMod = require('./phase-id.cjs');
const { scopeToPhase } = phaseIdMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLocator = require('./phase-locator.cjs');
const { assertActiveScopeInside, getAllArchivedPhaseDirs, labelPhaseTargets, selectPhaseTarget, warnLeftOut, warnLinkedOutside, warnLinkedEntries, listFolder } = phaseLocator;
import { requireSafePath, sanitizeForDisplay, sanitizeLabel, tryWithinRoot, PathAcceptance } from './security.cjs';
import { platformWriteSync, normalizeContent } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { output, error: ioError, formatDiagnosticToken } = io;
import { parseNamedArgsOrExit, phaseFlagArg } from './command-arg-projection.cjs';
import type { ScalarNamedArgs } from './command-arg-projection.cjs';
import { specFor } from './cli-surface.cjs';
// #5118: the verification-status owner's report reader and closed enum.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');
const { reportStatusOf, VERIFICATION_STATUS, VerificationStatusError } = verificationMod;
import { realClock } from './clock.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

interface DebugSessionItem {
  slug: string;
  status: string;
  updated: string;
  hypothesis: string;
  scan_error?: boolean;
}

interface QuickTaskItem {
  slug: string;
  date: string;
  status: string;
  description: string;
  scan_error?: boolean;
}

interface ThreadItem {
  slug: string;
  status: string;
  updated: string;
  title: string;
  scan_error?: boolean;
}

interface TodoItem {
  filename: string;
  priority: string;
  area: string;
  summary: string;
  scan_error?: boolean;
  _remainder_count?: number;
}

interface SeedItem {
  seed_id: string;
  slug: string;
  status: string;
  title: string;
  scan_error?: boolean;
}

interface UatGapItem {
  phase: string;
  file: string;
  status: string;
  open_scenario_count: number;
  scan_error?: boolean;
  archived_milestone?: string;
}

interface VerificationGapItem {
  phase: string;
  file: string;
  status: string;
  scan_error?: boolean;
  archived_milestone?: string;
}

interface ContextQuestionItem {
  phase: string;
  file: string;
  question_count: number;
  questions: string[];
  scan_error?: boolean;
  archived_milestone?: string;
}

interface DeferredItem {
  phase: string;
  file: string;
  text: string;
  scan_error?: boolean;
  archived_milestone?: string;
}

/**
 * Minimal structural view of `uat.cjs` — only the export `scanDeferredItems`
 * lazily requires. Mirrors the local-interface convention in
 * `audit-command-router.cts`, which types its lazy requires the same way.
 */
interface UatDeferredModule {
  parseDeferredItems(content: string): Array<{ name: string }>;
  /**
   * #3458 follow-up: like `parseDeferredItems`, but returns EVERY entry
   * (including `status: resolved` ones) together with its raw, unlowercased
   * `status:` field value (`''` when absent) so a caller can distinguish
   * "resolved" (fixed for real — never counted) from the new "acknowledged"
   * (suppressed-but-tallied) from anything else (open). `parseDeferredItems`
   * itself is defined in terms of this — see uat.cts — so the two can never
   * drift on what an entry's text/boundaries are.
   */
  parseDeferredItemsWithStatus(content: string): Array<{ name: string; status: string }>;
  /** #7046: the leading status keyword, lowercased (`resolved 2026-11-27 — abc` -> `resolved`); the one rule every status reader shares. */
  leadingStatusKeyword(rawStatus: string | null | undefined): string;
  /**
   * Writer half of the #3458 follow-up seam (A4): sets a matched deferred
   * entry's `status:` field to `acknowledged` in place, verdict-preserving
   * (never touches an entry already `status: resolved`) and scoped to the
   * BULLET-only (headless) `## Deferred Items` shape — see the doc comment on
   * the implementation in uat.cts for why the heading-delimited (#3457) shape
   * is refused rather than attempted.
   */
  acknowledgeDeferredItem(content: string, targetText: string): AcknowledgeDeferredItemResult;
}

/** Result of `UatDeferredModule.acknowledgeDeferredItem`. */
interface AcknowledgeDeferredItemResult {
  content: string;
  status: 'ok' | 'not_found' | 'ambiguous' | 'unsupported_heading_shape' | 'already_resolved' | 'match_verification_failed';
}

/**
 * A scanner's items PLUS how many otherwise-open items it suppressed via a
 * current `audit_acknowledged` marker (#3458 follow-up, A5). Every
 * phase-scoped and flat scanner returns this shape now instead of a bare
 * array, so `auditOpenArtifacts` can report both halves without a second
 * scan pass.
 */
interface ScanOutcome<T> {
  items: T[];
  acknowledged: number;
}

interface AuditCounts {
  debug_sessions: number;
  quick_tasks: number;
  threads: number;
  todos: number;
  seeds: number;
  uat_gaps: number;
  verification_gaps: number;
  context_questions: number;
  deferred_items: number;
  total: number;
}

interface AuditResult {
  scanned_at: string;
  has_open_items: boolean;
  counts: AuditCounts;
  /**
   * Per-category count of items SUPPRESSED by a current (non-stale)
   * `audit_acknowledged` marker (#3458 follow-up, design point A5) — mirrors
   * `counts`'s shape exactly. A suppressed item never appears in `counts` or
   * `items`; this is the only place it is still observable, so a reviewer can
   * tell "clean because fixed" apart from "clean because silenced".
   */
  acknowledged: AuditCounts;
  items: {
    debug_sessions: DebugSessionItem[];
    quick_tasks: QuickTaskItem[];
    threads: ThreadItem[];
    todos: TodoItem[];
    seeds: SeedItem[];
    uat_gaps: UatGapItem[];
    verification_gaps: VerificationGapItem[];
    context_questions: ContextQuestionItem[];
    deferred_items: DeferredItem[];
  };
}

// The SCOPE BOUNDARY convention's filename (`agents/gsd-executor.md`), shared
// verbatim with the #2287 phase-boundary reader in `uat.cts`.
const DEFERRED_ITEMS_FILENAME = 'deferred-items.md';

// Terminal UAT states: `complete` (legacy) and `resolved` (post-gap-closure
// per workflows/execute-phase.md). Hoisted outside scanUatGaps so the Set is
// not recreated on each loop iteration.
const TERMINAL_UAT_STATUSES = new Set(['complete', 'resolved']);

// ─── Acknowledgment marker (suppression) ──────────────────────────────────────
//
// #3458 follow-up: `query audit-open` now scans archived milestone phase dirs,
// so an item still unresolved when a milestone closed resurfaces at EVERY
// later close, forever — `[A] Acknowledge all` documented that decision to
// STATE.md but never suppressed it. This section is the suppression seam.
//
// The marker lives INSIDE the artifact it suppresses, as an
// `audit_acknowledged` frontmatter map (no ledger, no id minting — see
// `uat.cts:891-897`'s `deferred-items.md` in-place `status: resolved`
// convention, which this generalizes):
//
//   audit_acknowledged:
//     milestone: v1.0        # which milestone close acknowledged it
//     at: 2026-08-15          # ISO date
//     status: gaps_found      # snapshot of the artifact's state AT acknowledgment
//                              # (named `gap_snapshot` — status + open-scenario
//                              # count — for `uat_gaps`, and `questions_digest`
//                              # — a content hash of the question set, not just
//                              # its count — for `context_questions`; see
//                              # `isAuditItemAcknowledged`'s `snapshotKey` param
//                              # and each category's `deriveXxx` snapshot
//                              # helper for why a bare status/count was not
//                              # enough for those two — #3458 follow-up review)
//
// It is VERDICT-PRESERVING (this section never writes `status:` itself — see
// `cmdAuditAcknowledge` below) and SELF-INVALIDATING: it suppresses ONLY while
// `snapshotKey`'s recorded value still equals the artifact's CURRENT
// effective value. Edit the artifact after acknowledging it and the item
// resurfaces automatically — no separate revive/carry-forward state, and a
// stale acknowledgment can never hide a NEW problem, PROVIDED the category's
// snapshot actually captures the dimension that changed — `uat_gaps` and
// `context_questions` snapshot more than their status/count for exactly this
// reason (see above); every other category's only tracked dimension IS its
// `status:` (or, for `todos`, presence), so a bare status/presence snapshot
// is already complete for those.
//
// `isAuditItemAcknowledged` is the ONE shared predicate every scanner below
// routes through — this file has already been through the "hand-rolled the
// same check nine times" defect family twice this PR; a tenth hand-roll here
// is exactly that class. `deferred_items` is the deliberate exception: its
// suppression key lives PER-ENTRY inside `deferred-items.md`'s own
// `status:` field (see `uat.cts`'s `parseDeferredItemsWithStatus`), not in a
// file-level `audit_acknowledged` map, because a single deferred-items.md can
// carry many independently-acknowledgeable entries.

/**
 * Parse and validate an artifact's `audit_acknowledged` frontmatter marker,
 * then decide whether it suppresses the item given the artifact's CURRENT
 * effective state.
 *
 * `snapshotKey` names which sub-field of the marker map carries the snapshot
 * comparison value (`'status'` for every category except UAT files, which use
 * `'gap_snapshot'`, and CONTEXT files, which use `'questions_digest'`).
 * `presenceOnly: true` (used only for `todos`, which
 * has no natural status field to snapshot) skips the snapshot comparison
 * entirely — marker PRESENCE alone suppresses.
 *
 * A marker that is not a plain object/map, or is missing a non-empty string
 * `milestone`/`at`, or — when a snapshot comparison applies — missing a
 * string at `snapshotKey`, is MALFORMED and treated as ABSENT: this function
 * returns `false` and the item surfaces. A bad marker must never suppress.
 */
function isAuditItemAcknowledged(
  fm: Record<string, unknown>,
  opts: { snapshotKey: string; currentValue: string; presenceOnly?: boolean },
): boolean {
  const raw = fm.audit_acknowledged;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const marker = raw as Record<string, unknown>;
  if (typeof marker.milestone !== 'string' || !marker.milestone) return false;
  if (typeof marker.at !== 'string' || !marker.at) return false;
  if (opts.presenceOnly) return true;
  const snapshot = marker[opts.snapshotKey];
  if (typeof snapshot !== 'string') return false;
  return snapshot === opts.currentValue;
}

/**
 * A frontmatter field as text. A bare line parses to `{}`, not a string, and
 * reading one as a string threw, which reduced a whole scan category to one
 * `scan_error`. A non-string or empty value gives `fallback`.
 */
function fmText(fm: Record<string, unknown>, field: string, fallback: string): string {
  const value = fm[field];
  return typeof value === 'string' && value ? value : fallback;
}

/** A `status:` that is there but is not text: a list, a map with keys. A bare line (`{}`) is not one. */
function isUnreadableStatus(fm: Record<string, unknown>): boolean {
  const value = fm.status;
  if (value === undefined || value === null || typeof value === 'string') return false;
  return Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length > 0;
}

/**
 * A `status:` as text. An absent one (no line, a bare line, empty) gives
 * `fallback`; an unreadable one is `unknown`, so the item is not passed over.
 */
function readStatus(fm: Record<string, unknown>, fallback: string): string {
  return isUnreadableStatus(fm) ? 'unknown' : fmText(fm, 'status', fallback);
}

/**
 * The status of a debug session, a quick task or a UAT file: one derivation for
 * the `audit-open` scan, `acknowledge` and `audit-uat`.
 */
function deriveArtifactStatus(fm: Record<string, unknown>): string {
  return readStatus(fm, 'unknown').toLowerCase();
}

/**
 * Derive a THREAD file's effective status: frontmatter `status:` when
 * present, else the `## Status: OPEN|IN PROGRESS` body fallback — the same
 * two-step derivation `scanThreads` already performed inline. Extracted so
 * `cmdAuditAcknowledge` computes the CURRENT snapshot value with the exact
 * same logic the scanner used to produce the marker's recorded value,
 * instead of a second hand-derivation that could silently drift from it.
 */
function deriveThreadStatus(fm: Record<string, unknown>, content: string): string {
  let status = readStatus(fm, '').toLowerCase().trim();
  if (!status) {
    const bodyStatusMatch = content.match(/##\s*Status:\s*(OPEN|IN PROGRESS|IN_PROGRESS)/i);
    if (bodyStatusMatch) {
      status = bodyStatusMatch[1].toLowerCase().replace(/ /g, '_');
    }
  }
  return status;
}

/**
 * Derive a SEED file's effective status. One derivation for `scanSeeds` and
 * `cmdAuditAcknowledge`, so the marker records the value the scanner compares.
 */
function deriveSeedStatus(fm: Record<string, unknown>): string {
  // #4647: a non-string status is a missing status, read as `dormant` like `cmdListSeeds` reads it.
  return (fmText(fm, 'status', '').trim() || 'dormant').toLowerCase();
}

/**
 * Count a UAT file's still-open (`result: pending`/`[pending]`) scenarios.
 * Extracted from `scanUatGaps`'s inline logic for the same reason as
 * `deriveThreadStatus` — one derivation, shared by the scanner and
 * `cmdAuditAcknowledge`'s `deriveUatGapSnapshotValue` below.
 */
function deriveUatGapOpenScenarioCount(content: string): number {
  return (content.match(/result:\s*(?:pending|\[pending\])/gi) || []).length;
}

/**
 * Stable snapshot value for a `uat_gaps` item (WARNING 2, #3458 follow-up
 * review). `status` alone is COUNT-blind the other direction: a UAT file can
 * stay in the SAME open status (`gaps_found`) while gaining MORE pending
 * scenarios (measured: 1→6 pending, status unchanged, item stayed
 * suppressed under the old status-only scheme). Composing `status` with the
 * open-scenario count means either dimension changing invalidates the
 * snapshot.
 */
function deriveUatGapSnapshotValue(status: string, content: string): string {
  return `${status}::scenarios=${deriveUatGapOpenScenarioCount(content)}`;
}

/**
 * Derive a CONTEXT file's FULL, UNTRUNCATED open-questions list: the
 * structured `open_questions` frontmatter array when present and
 * non-empty, else EVERY qualifying line of the `## Open Questions` body
 * section. Extracted from `scanContextQuestions`'s inline logic for the same
 * reason as `deriveThreadStatus` — one derivation, shared by the scanner and
 * `cmdAuditAcknowledge`, so the acknowledged `question_count`/digest snapshot
 * can never diverge from what the scanner counts.
 *
 * F2 (#3458 follow-up review, sibling of the deferred_items span-carrying
 * fix): this used to `slice(0, 3)` the body-section list AND clamp each
 * question to 200 chars BEFORE returning — a value meant for DISPLAY reused
 * for the IDENTITY snapshot `deriveOpenQuestionsDigest` hashes. A 4th+
 * question, or anything past char 200 of an earlier one, was invisible to
 * the digest: an attacker could ship 3 innocuous questions first, then add
 * real blockers afterward with zero effect on the recorded snapshot. Every
 * caller that wants a bounded list for DISPLAY (`scanContextQuestions`'s
 * `questions` field) truncates its OWN copy at the call site; this function
 * always returns the complete, unclamped set.
 */
function deriveOpenQuestions(content: string, fm: Record<string, unknown>): string[] {
  let questions: string[] = [];
  if (fm.open_questions) {
    if (Array.isArray(fm.open_questions) && fm.open_questions.length > 0) {
      questions = (fm.open_questions as unknown[]).map(q => sanitizeForDisplay(String(q)));
    }
  }

  if (questions.length === 0) {
    const oqSection = collectSection(content, (h) => h.level === 2 && h.text.trim().toLowerCase().startsWith('open questions'), { levelBounded: true });
    if (oqSection) {
      const oqBody = oqSection.body.trim();
      if (oqBody && oqBody.length > 0 && !/^\s*none\s*$/i.test(oqBody)) {
        const items = oqBody.split('\n')
          .map((l: string) => l.trim())
          .filter((l: string) => l && l !== '-' && l !== '*')
          .filter((l: string) => /^[-*\d]/.test(l) || l.includes('?'));
        questions = items.map((q: string) => sanitizeForDisplay(q));
      }
    }
  }

  return questions;
}

/** Bound a question's DISPLAY text (never fed into the identity digest — see `deriveOpenQuestions`'s doc comment). */
function truncateQuestionForDisplay(question: string): string {
  return question.slice(0, 200);
}

/**
 * Stable normalized digest of a CONTEXT file's open-questions set (WARNING 2,
 * #3458 follow-up review). `question_count` alone is COUNT-only: replacing
 * every question's TEXT with brand-new ones while holding the count steady
 * left an acknowledged item permanently suppressed (measured: 2 questions
 * acknowledged, then both replaced with unrelated new blockers — still
 * `counts:0`). Hashing the full, ordered question text means ANY edit —
 * add, remove, reword, or reorder — changes the digest and the item
 * resurfaces. sha256 (not the raw joined string) keeps the marker's stored
 * value bounded regardless of question length/count.
 *
 * `questions` MUST be the untruncated, unclamped set `deriveOpenQuestions`
 * returns — never a display-sliced/-clamped copy (F2, #3458 follow-up
 * review); a truncated input reintroduces exactly the blind spot this digest
 * exists to close.
 *
 * Length-prefixed, separator-free encoding (SWEEP finding, #3458 follow-up
 * review) — NOT a plain join (the prior revision joined on a literal
 * embedded NUL byte, `questions.join('\\0')` written as a raw control
 * character in the SOURCE FILE itself — invisible in a normal diff/editor
 * and still forgeable: attacker-controlled markdown CAN contain a literal
 * NUL codepoint, since the file is read as UTF-8 text, so that scheme never
 * actually closed the boundary-collision gap it was reaching for). A bare
 * separator-joined string has no reliably unambiguous element boundary: two
 * DIFFERENT question arrays can render the identical joined string and
 * collide on the same digest — e.g. `['- Is X ready?', '- Y done?']` and
 * `['- Is X ready? - Y', 'done?']` both join to
 * `'- Is X ready? - Y done?'` under a space-join, and both could be forced to
 * collide under a NUL-join too by an attacker who embeds the separator
 * itself. Prefixing each element with its own CHARACTER LENGTH
 * (`<len>:<text>`, concatenated with no separator at all) makes the encoding
 * self-delimiting instead: decoding always consumes exactly `<len>`
 * characters after each `:` before reading the next length prefix, so no two
 * distinct arrays can ever encode to the same string — regardless of what
 * characters the questions themselves contain.
 */
function deriveOpenQuestionsDigest(questions: string[]): string {
  const encoded = questions.map((q) => `${q.length}:${q}`).join('');
  return crypto.createHash('sha256').update(encoded).digest('hex');
}

// ─── scanDebugSessions ────────────────────────────────────────────────────────

/**
 * #4869: gsd-debugger's archive_session step appends every resolved session to
 * this file in the debug directory. It is a document, not a session: it has no
 * frontmatter, so its status would derive `unknown` and read as open forever.
 * Excluded by this fixed name only. Any other file with missing or unparseable
 * frontmatter is still an open session. Every shipped debug-directory reader
 * excludes the same name from active sessions (#5011).
 */
const DEBUG_KNOWLEDGE_BASE_FILENAME = 'knowledge-base.md';

/** The names in the debug folder that are sessions; shared by the scanner and `acknowledge`. */
function isDebugSessionFile(name: string): boolean {
  return name.endsWith('.md') && name !== DEBUG_KNOWLEDGE_BASE_FILENAME;
}

/**
 * Scan the root-scoped .planning/debug/ directory supplied by the caller for open sessions.
 * Open = status NOT in ['resolved', 'complete'].
 * Ignores the resolved/ subdirectory and the debugger's knowledge base.
 */
function scanDebugSessions(debugPath: string): ScanOutcome<DebugSessionItem> {
  const results: DebugSessionItem[] = [];
  let acknowledged = 0;
  let files: fs.Dirent[];
  try {
    files = listFolder(debugPath);
  } catch {
    return { items: [{ scan_error: true, slug: '', status: '', updated: '', hypothesis: '' }], acknowledged: 0 };
  }

  for (const entry of files) {
    if (!entry.isFile()) continue;
    if (!isDebugSessionFile(entry.name)) continue;

    const filePath = path.join(debugPath, entry.name);

    let safeFilePath: string;
    try {
      safeFilePath = requireSafePath(filePath, path.dirname(debugPath), 'debug session file', PathAcceptance.AbsoluteInsideRoot);
    } catch {
      continue;
    }

    // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
    // document at this read boundary, same seam as `src/uat.cts`'s
    // `readNormalizedDocument` — `platformReadSync` performs no line-ending
    // normalization itself, and extractFrontmatter/status-derivation below
    // degrade a lone-CR file's frontmatter to `unknown`, which this scan
    // reports as an open session (#4869) — so an un-normalized resolved
    // session would resurface as open.
    const rawContent = platformReadSync(safeFilePath);
    if (rawContent === null) continue;
    const content = normalizeLineEndings(rawContent);

    const fm = extractFrontmatter(content, safeFilePath);
    const status = deriveArtifactStatus(fm);
    if (status === 'resolved' || status === 'complete') continue;

    if (isAuditItemAcknowledged(fm, { snapshotKey: 'status', currentValue: status })) {
      acknowledged++;
      continue;
    }

    // Extract hypothesis from "Current Focus" block if parseable
    let hypothesis = '';
    const focusSection = collectSection(content, (h) => h.level === 2 && h.text.trim().toLowerCase().startsWith('current focus'), { levelBounded: true });
    if (focusSection) {
      const focusText = focusSection.body.trim().split('\n')[0].trim();
      hypothesis = sanitizeForDisplay(focusText.slice(0, 100));
    }

    const slug = path.basename(entry.name, '.md');
    results.push({
      slug: sanitizeLabel(slug),
      status: sanitizeForDisplay(status),
      updated: sanitizeForDisplay(fm.updated || fm.date || ''),
      hypothesis,
    });
  }

  return { items: results, acknowledged };
}

// ─── resolveQuickTaskSummaryFile / resolveQuickTaskPlanFile ─────────────────────

/**
 * Resolve a quick task's SUMMARY file, if any exists, under its own
 * directory (`taskDir`). workflows/quick.md mandates `${quick_id}-SUMMARY.md`;
 * older flows used bare `SUMMARY.md` — accept either to avoid a
 * false-positive "missing", preferring the per-task `${dirName}-SUMMARY.md`
 * form when more than one candidate exists.
 *
 * #3183 (ADR-3180 Decision 4(a) — bucket B, out of scope for the
 * scanPhasePlans migration): this scans a quick task's OWN directory
 * (`.planning/quick/<task>/`) for THAT task's single completion record —
 * "does this one quick task have a SUMMARY.md" — not a phase directory's
 * live-plan/summary counting question. scanPhasePlans is the wrong tool
 * here; there is no plan/summary PAIRING to derive, only a single filename
 * presence check local to a non-phase directory.
 *
 * Extracted (#3458 follow-up) so `scanQuickTasks` (read) and
 * `cmdAuditAcknowledge`'s quick_tasks writer share the ONE discovery rule —
 * previously the writer would have had to hand-roll this exact filter a
 * second time, which is exactly the re-derivation-drift class
 * `scripts/lint-plan-count-drift.cjs` exists to catch (see its
 * `FUNCTION_SCOPED_EXEMPTIONS` entry for this function).
 *
 * Returns `null` (never throws) on an unreadable `taskDir` or when no
 * SUMMARY-shaped file exists.
 */
function resolveQuickTaskSummaryFile(taskDir: string, dirName: string): string | null {
  return resolveQuickTaskArtifactFile(taskDir, dirName, 'SUMMARY.md');
}

/**
 * The plan-side twin of `resolveQuickTaskSummaryFile` (#6530): a quick task's
 * plan under the same rule, for `init.quick --resume`. The quick workflow
 * writes `${quick_id}-PLAN.md`; a legacy directory may hold a bare `PLAN.md`.
 * A prefixed plan wins over a bare one, so a resumed legacy run that writes
 * `<id prefix>-PLAN.md` beside an old `PLAN.md` is read from its own file.
 */
function resolveQuickTaskPlanFile(taskDir: string, dirName: string): string | null {
  return resolveQuickTaskArtifactFile(taskDir, dirName, 'PLAN.md');
}

/** A quick task's artifact name: `<artifact>` or `*-<artifact>`. */
function isQuickTaskArtifactName(name: string, artifact: 'PLAN.md' | 'SUMMARY.md'): boolean {
  return name === artifact || name.endsWith(`-${artifact}`);
}

/**
 * The one file rule behind both finders above: an artifact name (regular files
 * only), preferring `${dirName}-<artifact>`, then any `*-<artifact>`, then the
 * bare name. Null (never throws) on an unreadable `taskDir` or when no such
 * file exists.
 */
function resolveQuickTaskArtifactFile(taskDir: string, dirName: string, artifact: 'PLAN.md' | 'SUMMARY.md'): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(taskDir, { withFileTypes: true });
  } catch {
    return null;
  }
  return pickQuickTaskArtifact(taskDir, entries, dirName, artifact);
}

/** The file of `entries`, the listing of `taskDir`, that the rule above picks. */
function pickQuickTaskArtifact(taskDir: string, entries: fs.Dirent[], dirName: string, artifact: 'PLAN.md' | 'SUMMARY.md'): string | null {
  const suffix = `-${artifact}`;
  const files = entries.filter(e => e.isFile() && isQuickTaskArtifactName(e.name, artifact));
  if (files.length === 0) return null;
  const preferred = files.find(e => e.name === `${dirName}${suffix}`)
    || files.find(e => e.name.endsWith(suffix))
    || files[0];
  return path.join(taskDir, preferred.name);
}

/** True when `target` is a link. */
function isLink(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * `acknowledge` writes nothing through a link (#7419): says so, and what to do.
 * A phase report is also read through its link, so its item stays open until it
 * is resolved in that file.
 */
function refuseLink(shown: string, phaseReport = false): never {
  const remedy = phaseReport
    ? 'it is a link, so the item stays open; resolve it in the file itself, or replace the link by the file'
    : 'it is a link; replace the link by the file';
  return ioError(`refusing to acknowledge ${formatDiagnosticToken(shown)}: ${remedy}`);
}

/**
 * The path `acknowledge` writes for the listed entry `file`. It is checked for a
 * link first and resolved after that check, so a link that was replaced in the
 * meantime does not send the write to its old target.
 */
function writablePath(file: string, root: string, shown: string, phaseReport = false): string {
  if (isLink(file)) refuseLink(shown, phaseReport);
  const resolved = requireSafePath(file, root, 'audit acknowledge target', PathAcceptance.AbsoluteInsideRoot);
  if (path.basename(resolved) !== path.basename(file)) {
    ioError(`refusing to acknowledge ${formatDiagnosticToken(shown)}: it changed while it was checked; run the command again`);
  }
  return resolved;
}

/** True when `value` is `name`, or the form of it the audit prints (#7419). */
function printsAs(name: string, value: string): boolean {
  return name === value || sanitizeLabel(name) === value;
}

// ─── scanQuickTasks ───────────────────────────────────────────────────────────

/**
 * Scan .planning/quick/ for incomplete tasks.
 * Incomplete if SUMMARY.md missing or status !== 'complete'.
 */
function scanQuickTasks(planDir: string, ctx: ProjectContext): ScanOutcome<QuickTaskItem> {
  // #2142: routed through the shared quickDirFrom composer (planning-workspace.cts)
  // so `.planning/quick` has exactly ONE owner instead of two ad-hoc path.joins.
  const quickDir = quickDirFrom(planDir);
  let entries: fs.Dirent[];
  try {
    entries = listFolder(quickDir);
  } catch {
    return { items: [{ scan_error: true, slug: '', date: '', status: '', description: '' }], acknowledged: 0 };
  }

  const results: QuickTaskItem[] = [];
  let acknowledged = 0;
  let unlisted = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const dirName = entry.name;
    const taskDir = path.join(quickDir, dirName);

    let safeTaskDir: string;
    try {
      safeTaskDir = requireSafePath(taskDir, planDir, 'quick task dir', PathAcceptance.AbsoluteInsideRoot);
    } catch {
      continue;
    }

    let status = 'missing';
    const description = '';
    let fm: Record<string, unknown> | null = null;

    // A task folder or summary that cannot be read is named, and is not one with no summary (#7419).
    try {
      const summaryPath = pickQuickTaskArtifact(safeTaskDir, listFolder(safeTaskDir), dirName, 'SUMMARY.md');
      if (summaryPath && fs.existsSync(summaryPath)) {
        let safeSum: string;
        try {
          safeSum = requireSafePath(summaryPath, planDir, 'quick task summary', PathAcceptance.AbsoluteInsideRoot);
        } catch {
          continue;
        }
        // #3078-CR MEDIUM 2: same normalize-at-read-boundary fix as the other
        // scans in this module — see the comment above `scanDebugSessions`'s
        // read.
        const rawContent = platformReadSync(safeSum);
        if (rawContent === null) {
          status = 'unreadable';
        } else {
          const content = normalizeLineEndings(rawContent);
          fm = extractFrontmatter(content, safeSum);
          status = deriveArtifactStatus(fm);
        }
      }
    } catch {
      warnLeftOut(ctx, taskDir, 'it cannot be read');
      unlisted = true;
      continue;
    }

    if (status === 'complete') continue;

    // Acknowledgment marker only ever lives in the SUMMARY file's own
    // frontmatter — a task with no summary (status: 'missing') has nowhere to
    // carry one, so `fm` is null and this is skipped (never suppressed).
    if (fm && isAuditItemAcknowledged(fm, { snapshotKey: 'status', currentValue: status })) {
      acknowledged++;
      continue;
    }

    // Parse date and slug from directory name: YYYYMMDD-slug or YYYY-MM-DD-slug
    let date = '';
    let slug = sanitizeLabel(dirName);
    const dateMatch = dirName.match(/^(\d{4}-?\d{2}-?\d{2})-(.+)$/);
    if (dateMatch) {
      // dateMatch[1] is regex-constrained to `\d{4}-?\d{2}-?\d{2}` (digits and
      // literal hyphens only — the same "constrained at the source" shape as
      // `archived_milestone`), so it cannot itself carry a control byte.
      // Still routed through sanitizeLabel as defense-in-depth for
      // consistency with every other directory-name-derived field here.
      date = sanitizeLabel(dateMatch[1]);
      slug = sanitizeLabel(dateMatch[2]);
    }

    results.push({
      slug,
      date,
      status: sanitizeForDisplay(status),
      description,
    });
  }

  // A task folder that could not be listed is not one with no summary (#7419).
  if (unlisted) results.push({ scan_error: true, slug: '', date: '', status: '', description: '' });

  return { items: results, acknowledged };
}

// ─── scanThreads ──────────────────────────────────────────────────────────────

/**
 * Scan .planning/threads/ for open threads.
 * Open if status in ['open', 'in_progress', 'in progress'] (case-insensitive), or when it cannot be read as text.
 */
function scanThreads(planDir: string): ScanOutcome<ThreadItem> {
  const threadsDir = path.join(planDir, 'threads');
  let files: fs.Dirent[];
  try {
    files = listFolder(threadsDir);
  } catch {
    return { items: [{ scan_error: true, slug: '', status: '', updated: '', title: '' }], acknowledged: 0 };
  }

  const openStatuses = new Set(['open', 'in_progress', 'in progress']);
  const results: ThreadItem[] = [];
  let acknowledged = 0;

  for (const entry of files) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.md')) continue;

    const filePath = path.join(threadsDir, entry.name);

    let safeFilePath: string;
    try {
      safeFilePath = requireSafePath(filePath, planDir, 'thread file', PathAcceptance.AbsoluteInsideRoot);
    } catch {
      continue;
    }

    // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
    // document at this read boundary, same seam as `src/uat.cts`'s
    // `readNormalizedDocument` — `platformReadSync` performs no line-ending
    // normalization itself, and extractFrontmatter/status-derivation below
    // degrade a lone-CR file's frontmatter to `unknown`, which every scan
    // in this module treats as "not open" (fail-open, the permissive
    // direction) rather than a real parse gap.
    const rawContent = platformReadSync(safeFilePath);
    if (rawContent === null) continue;
    const content = normalizeLineEndings(rawContent);

    const fm = extractFrontmatter(content, safeFilePath);
    const status = deriveThreadStatus(fm, content);

    if (!openStatuses.has(status) && !isUnreadableStatus(fm)) continue;

    if (isAuditItemAcknowledged(fm, { snapshotKey: 'status', currentValue: status })) {
      acknowledged++;
      continue;
    }

    // Extract title from # Thread: heading or frontmatter title
    let title = sanitizeForDisplay(fm.title || '');
    if (!title) {
      const headingMatch = content.match(/^#\s*Thread:\s*(.+)$/m);
      if (headingMatch) {
        title = sanitizeForDisplay(headingMatch[1].trim().slice(0, 100));
      }
    }

    const slug = path.basename(entry.name, '.md');
    results.push({
      slug: sanitizeLabel(slug),
      status: sanitizeForDisplay(status),
      updated: sanitizeForDisplay(fm.updated || fm.date || ''),
      title,
    });
  }

  return { items: results, acknowledged };
}

// ─── scanTodos ────────────────────────────────────────────────────────────────

/**
 * Scan .planning/todos/pending/ for pending todos.
 * Returns array of { filename, priority, area, summary }.
 * Display limited to first 5 + count of remainder.
 *
 * #4256: takes the ROOT-scoped todos base (`todosDir(cwd)`), NOT the
 * workstream-scoped planning dir the other scans use — todos are shared
 * project state (the migrateToWorkstreams contract keeps them at
 * .planning/todos/), so the close gate must read the root or it clears
 * vacuously under a workstream. The requireSafePath boundary below moves
 * with the base.
 */
function scanTodos(todosBase: string): ScanOutcome<TodoItem> {
  const pendingDir = path.join(todosBase, 'pending');
  let files: fs.Dirent[];
  try {
    files = listFolder(pendingDir);
  } catch {
    return { items: [{ scan_error: true, filename: '', priority: '', area: '', summary: '' }], acknowledged: 0 };
  }

  const mdFiles = files.filter(e => e.isFile() && e.name.endsWith('.md'));
  const results: TodoItem[] = [];
  let acknowledged = 0;

  // BLOCKER 2 (#3458 follow-up review): filter acknowledged items BEFORE
  // the display cap. Capping the RAW file list to 5 first meant an
  // acknowledge of one of those 5 files simply revealed the 6th on the next
  // scan — files 6/7/... (never shown, never acknowledgeable via the CLI's
  // own remedy) permanently vanished from every later scan once 5+ items
  // existed, because `mdFiles.length` (not the post-filter open count) drove
  // both the cap and the remainder count. Read every file's acknowledgment
  // state first, THEN cap the OPEN (unacknowledged) set for display.
  const openFiles: { entry: fs.Dirent; content: string; fm: Record<string, unknown> }[] = [];
  for (const entry of mdFiles) {
    const filePath = path.join(pendingDir, entry.name);

    let safeFilePath: string;
    try {
      safeFilePath = requireSafePath(filePath, todosBase, 'todo file', PathAcceptance.AbsoluteInsideRoot);
    } catch {
      continue;
    }

    // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
    // document at this read boundary, same seam as `src/uat.cts`'s
    // `readNormalizedDocument` — `platformReadSync` performs no line-ending
    // normalization itself, and extractFrontmatter/status-derivation below
    // degrade a lone-CR file's frontmatter to `unknown`, which every scan
    // in this module treats as "not open" (fail-open, the permissive
    // direction) rather than a real parse gap.
    const rawContent = platformReadSync(safeFilePath);
    if (rawContent === null) continue;
    const content = normalizeLineEndings(rawContent);

    const fm = extractFrontmatter(content, safeFilePath);

    // Todos carry no natural status field — presence in pending/ IS "open" by
    // definition (a resolved todo is moved out, not status-flagged). So the
    // acknowledgment check here is PRESENCE-ONLY: no snapshot to go stale, no
    // self-invalidation on edit — see `isAuditItemAcknowledged`'s doc comment.
    if (isAuditItemAcknowledged(fm, { snapshotKey: 'status', currentValue: '', presenceOnly: true })) {
      acknowledged++;
      continue;
    }

    openFiles.push({ entry, content, fm });
  }

  const displayFiles = openFiles.slice(0, 5);
  for (const { entry, content, fm } of displayFiles) {
    // Extract first line of body after frontmatter — the block `extractFrontmatter` read above
    // (the one fence owner), so a `---` inside a value cannot end it early.
    const block = frontmatterBlock(content);
    const todoBody = block ? block.rest : content;
    const firstLine = splitLines(todoBody.trim())[0] || '';
    const summary = sanitizeForDisplay(firstLine.slice(0, 100));

    results.push({
      filename: sanitizeLabel(entry.name),
      priority: sanitizeForDisplay(fm.priority || ''),
      area: sanitizeForDisplay(fm.area || ''),
      summary,
    });
  }

  if (openFiles.length > 5) {
    results.push({ _remainder_count: openFiles.length - 5, filename: '', priority: '', area: '', summary: '' });
  }

  return { items: results, acknowledged };
}

// #4378 (roll-in): true when the filename is a well-formed seed name —
// `SEED-` prefix, `.md` suffix, and no control bytes anywhere in between (the
// scanSeeds admission filter passes such names through to the identity
// derivation; a name with an embedded control byte falls back to its raw
// stem exactly as the pre-canonical code did).
function seedIdMatchRawName(name: string): boolean {
  return !/[\u0000-\u001f\u007f]/.test(name);
}

// ─── listOpenSeeds / scanSeeds ────────────────────────────────────────────────

interface OpenSeed {
  /** The file name under `seeds/`. */
  name: string;
  /** The `seed_id` the audit prints for this file. */
  seedId: string;
  slug: string;
  status: string;
  fm: Record<string, unknown>;
  content: string;
}

/**
 * The open seeds of `planDir`: `seeds/SEED-*.md` regular files whose status is
 * 'dormant', 'active' or 'triggered' and not acknowledged. The one list behind
 * `scanSeeds` and `acknowledge --seed-id` (#7419). Throws on an unreadable folder;
 * an unreadable file is skipped and sets `unreadable`, so it hides no other.
 */
function listOpenSeeds(planDir: string): { open: OpenSeed[]; acknowledged: number; unreadable: boolean } {
  const seedsDir = path.join(planDir, 'seeds');
  let unreadable = false;

  const files = listFolder(seedsDir);
  const unimplementedStatuses = new Set(['dormant', 'active', 'triggered']);
  const open: OpenSeed[] = [];
  let acknowledged = 0;

  for (const entry of files) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('SEED-') || !entry.name.endsWith('.md')) continue;

    const filePath = path.join(seedsDir, entry.name);

    let safeFilePath: string;
    try {
      safeFilePath = requireSafePath(filePath, planDir, 'seed file', PathAcceptance.AbsoluteInsideRoot);
    } catch {
      continue;
    }

    // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
    // document at this read boundary, same seam as `src/uat.cts`'s
    // `readNormalizedDocument` — `platformReadSync` performs no line-ending
    // normalization itself, and extractFrontmatter/status-derivation below
    // degrade a lone-CR file's frontmatter to `unknown`, which every scan
    // in this module treats as "not open" (fail-open, the permissive
    // direction) rather than a real parse gap.
    let rawContent: string | null;
    try {
      rawContent = platformReadSync(safeFilePath);
    } catch {
      unreadable = true;
      continue;
    }
    if (rawContent === null) continue;
    const content = normalizeLineEndings(rawContent);

    const fm = extractFrontmatter(content, safeFilePath);
    const status = deriveSeedStatus(fm);

    if (!unimplementedStatuses.has(status)) continue;

    if (isAuditItemAcknowledged(fm, { snapshotKey: 'status', currentValue: status })) {
      acknowledged++;
      continue;
    }

    // #4378 (roll-in): the canonical identity comes from the SAME derivation
    // the list-seeds surface uses — frontmatter `id:` when it matches a seed
    // grammar (legacy `SEED-NNN` or date-suffixed `SEED-YYMMDD-xxx`), else the
    // filename's id prefix, else the whole stem. The old fused
    // filename-stem id (e.g. `SEED-081-region` for `SEED-081-region.md`)
    // disagreed with list-seeds and misfiled deferrals; publishing the
    // canonical id keeps the two surfaces answering identically. The raw-
    // basename fallback for control-byte-bearing names is preserved.
    const stem = path.basename(entry.name, '.md');
    const derived = commandsModule.deriveSeedIdentity(stem, fm.id);
    const seed_id = seedIdMatchRawName(entry.name) ? derived.seed_id : stem;
    open.push({ name: entry.name, seedId: sanitizeLabel(seed_id), slug: derived.slug, status, fm, content });
  }

  return { open, acknowledged, unreadable };
}

/**
 * Scan .planning/seeds/SEED-*.md for unimplemented seeds.
 * Unimplemented if status in ['dormant', 'active', 'triggered'].
 */
function scanSeeds(planDir: string): ScanOutcome<SeedItem> {
  const notChecked: ScanOutcome<SeedItem> = { items: [{ scan_error: true, seed_id: '', slug: '', status: '', title: '' }], acknowledged: 0 };
  let listed: ReturnType<typeof listOpenSeeds>;
  try {
    listed = listOpenSeeds(planDir);
  } catch {
    return notChecked;
  }
  // One unread file leaves the category unchecked: it may hold an open seed.
  if (listed.unreadable) return notChecked;

  const items = listed.open.map(({ seedId, slug, status, fm, content }) => {
    // #4647: a bare `title:` parses to `{}`; coerce like `status` above so no raw object reaches the JSON.
    let title = sanitizeForDisplay(fmText(fm, 'title', ''));
    if (!title) {
      const headingMatch = content.match(/^#\s*(.+)$/m);
      if (headingMatch) title = sanitizeForDisplay(headingMatch[1].trim().slice(0, 100));
    }
    return { seed_id: seedId, slug: sanitizeLabel(slug), status: sanitizeForDisplay(status), title };
  });

  return { items, acknowledged: listed.acknowledged };
}

// ─── listAuditPhaseTargets ────────────────────────────────────────────────────

interface AuditPhaseTarget {
  dir: string;
  fullPath: string;
  milestone?: string;
  /** What the audit prints as `phase` and `--phase` takes back (`labelPhaseTargets`). */
  phase: string;
  /** The folder this target's files must stay in (#7419). */
  containedIn: string;
}

type PhaseCategory = 'uat_gaps' | 'verification_gaps' | 'context_questions' | 'deferred_items';

/** The names each phase-scoped category reads out of the phase folder of `target`. */
const PHASE_ARTIFACT_NAMES: Record<PhaseCategory, (names: string[], target: AuditPhaseTarget) => string[]> = {
  // Scoped to THIS phase's own token (#3511) so a stray, cross-phase, or
  // ad-hoc report cannot surface as this phase's gap.
  uat_gaps: (names, { dir }) => scopeToPhase(names.filter(f => f.includes('-UAT') && f.endsWith('.md')), dir),
  verification_gaps: (names, { dir }) => scopeToPhase(names.filter(f => f.includes('-VERIFICATION') && f.endsWith('.md')), dir),
  context_questions: (names) => names.filter(f => f.includes('-CONTEXT') && f.endsWith('.md')),
  // Asked of the disk, not of the listing: one that ignores case answers for `DEFERRED-ITEMS.md`.
  // A dangling link counts as an entry, so that a scanner names it.
  deferred_items: (_names, { fullPath }) =>
    fs.lstatSync(path.join(fullPath, DEFERRED_ITEMS_FILENAME), { throwIfNoEntry: false }) ? [DEFERRED_ITEMS_FILENAME] : [],
};

/**
 * The files `category` reads from `target`, shared by the scanners and by
 * `audit-open acknowledge`, so the writer takes no file the audit does not list
 * (#7419). A file must resolve inside `containedIn`; an archived one also inside
 * its own phase folder. The others are named in `linkedOutside`; a scanner
 * passes `ctx` so that what a link leaves out is also said on stderr.
 */
function listPhaseArtifacts(
  category: PhaseCategory,
  target: AuditPhaseTarget,
  ctx?: ProjectContext,
): { files: Array<{ name: string; safePath: string }>; linkedOutside: string[]; unreadable?: NodeJS.ErrnoException } {
  const files: Array<{ name: string; safePath: string }> = [];
  const linkedOutside: string[] = [];
  let names: string[];
  try {
    names = listFolder(target.fullPath).map((entry) => entry.name);
  } catch (err) {
    return { files, linkedOutside, unreadable: err as NodeJS.ErrnoException };
  }
  for (const name of PHASE_ARTIFACT_NAMES[category](names, target)) {
    const filePath = path.join(target.fullPath, name);
    if (!fs.existsSync(filePath)) {
      // A dangling link holds nothing to read.
      if (ctx !== undefined) warnLinkedOutside(ctx, filePath);
      continue;
    }
    const safePath = tryWithinRoot(filePath, target.containedIn, PathAcceptance.AbsoluteInsideRoot);
    const leavesPhase = target.milestone !== undefined
      && tryWithinRoot(filePath, target.fullPath, PathAcceptance.AbsoluteInsideRoot) === null;
    if (safePath === null || leavesPhase) {
      linkedOutside.push(name);
      if (ctx !== undefined) warnLinkedOutside(ctx, filePath);
    } else {
      files.push({ name, safePath });
    }
  }
  return { files, linkedOutside };
}

/**
 * Enumerate phase directories across BOTH the active `.planning/phases/` root
 * and every archived `.planning/milestones/vX.Y-phases/` root. Shared by the
 * four phase-scoped scanners below (#3458 — epic #3473 B2/F2). Previously each
 * scanner hand-rolled its own active-only `readdirSync(phasesDir)` walk and
 * bailed out entirely when the active root was missing, so items still
 * unresolved when a milestone closed and its phase dirs archived became
 * permanently invisible to every later audit.
 *
 * ACTIVE dirs: listing + isDirectory filter + sort. Deliberately NOT routed
 * through listMilestonePhaseDirs: these scanners are deliberately not
 * milestone-filtered today, and switching would silently add window/sentinel
 * filtering — a behavior change belonging to #3372, not here.
 *
 * A missing/unreadable active root does NOT short-circuit the archive walk —
 * the old `if (!fs.existsSync(phasesDir)) return []` was the whole bug in a
 * fully-archived project; it degrades to "skip the active half" only.
 *
 * A folder that exists and cannot be listed, active or archived, a phase folder
 * included, is reported back as `unreadable` (the first read error), so that
 * each scanner emits its `scan_error` sentinel beside what could be read
 * (#7419).
 *
 * ARCHIVED dirs: sourced from `getAllArchivedPhaseDirs` (phase-locator.cjs), the
 * canonical archive-enumeration seam `uat.cts`'s `cmdAuditUat` already uses.
 * They are the same whichever workstream is active (#7419). Every target's files
 * must resolve inside `planningRoot(ctx)` (`containedIn`), and an archived
 * target's inside its own phase folder too.
 * Archived dirs are deliberately NOT milestone-filtered either — see the
 * comment at src/uat.cts:107-111: listMilestonePhaseDirs derives the CURRENT
 * milestone's phase dirs (window + sentinel filtered) from ROADMAP.md, and
 * archived phases belong to past milestones by definition, so filtering them
 * discards every one and silently reinstates the bug this function fixes.
 *
 * A MISSING archive does not get a sentinel (#3458): "no milestones archived
 * yet" is the common case for an active project and is not a read failure.
 * The same holds for a file where an archive folder would be.
 *
 * Same-named dirs in both roots (e.g. "01-alpha" active AND archived) are
 * DISTINCT targets — no dedupe.
 */
function listAuditPhaseTargets(planDir: string, ctx: ProjectContext): { targets: AuditPhaseTarget[]; unreadable: NodeJS.ErrnoException | undefined } {
  requireProjectContext(ctx, 'listAuditPhaseTargets');
  const targets: Array<Omit<AuditPhaseTarget, 'phase'>> = [];
  let unreadable: NodeJS.ErrnoException | undefined;

  const root = planningRoot(ctx);
  const phasesDir = path.join(planDir, 'phases');
  const failed = (err: unknown): void => { unreadable ??= err as NodeJS.ErrnoException; };
  // The listing below leaves linked phase folders out; this names them (#7419).
  warnLinkedEntries(ctx, phasesDir, () => true, true);
  try {
    const dirs = listFolder(phasesDir)
      .filter(e => e.isDirectory() && !coreUtils.isRemovalLeftover(e.name))
      .map(e => e.name)
      .sort();
    for (const dir of dirs) {
      targets.push({ dir, fullPath: path.join(phasesDir, dir), containedIn: root });
    }
  } catch (err) {
    // Unreadable active root: do not abort the archive walk.
    failed(err);
  }

  // #3804: the audit is cross-workstream by design — the shared
  // getAllArchivedPhaseDirs helper (root + every workstream, distinct
  // '<ws>/<version>' labels) owns that walk.
  try {
    for (const archived of getAllArchivedPhaseDirs(ctx, failed)) {
      targets.push({ dir: archived.name, fullPath: archived.fullPath, milestone: archived.milestone, containedIn: root });
    }
  } catch (err) {
    failed(err);
  }

  // A phase folder that cannot be listed stays a target, so that it can be acknowledged by name.
  for (const target of targets) {
    try {
      listFolder(target.fullPath);
    } catch (err) {
      failed(err);
    }
  }

  return { targets: labelPhaseTargets(targets), unreadable };
}

// ─── scanUatGaps ──────────────────────────────────────────────────────────────

/**
 * Scan .planning/phases (active) and .planning/milestones/vX.Y-phases (archived)
 * for UAT gaps (UAT files with status != 'complete'/'resolved').
 */
function scanUatGaps(planDir: string, ctx: ProjectContext): ScanOutcome<UatGapItem> {
  const results: UatGapItem[] = [];
  let acknowledged = 0;
  const { targets, unreadable } = listAuditPhaseTargets(planDir, ctx);
  if (unreadable !== undefined) {
    results.push({ scan_error: true, phase: '', file: '', status: '', open_scenario_count: 0 });
  }

  for (const target of targets) {
    for (const { name: file, safePath: safeFilePath } of listPhaseArtifacts('uat_gaps', target, ctx).files) {
      // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
      // document at this read boundary, same seam as `src/uat.cts`'s
      // `readNormalizedDocument` — `platformReadSync` performs no line-ending
      // normalization itself, and extractFrontmatter/status-derivation below
      // degrade a lone-CR file's frontmatter to `unknown`, which this scan
      // reports as an open gap unless `result: all_pass` (#4869 triage) — so
      // an un-normalized terminal UAT would resurface as open.
      const rawContent = platformReadSync(safeFilePath);
      if (rawContent === null) continue;
      const content = normalizeLineEndings(rawContent);

      const fm = extractFrontmatter(content, safeFilePath);
      const status = deriveArtifactStatus(fm);
      const result = fmText(fm, 'result', '').toLowerCase();

      // Also accept `result: all_pass` as a fallback when status is absent
      // — covers UATs that omit `status:`.
      if (TERMINAL_UAT_STATUSES.has(status)) continue;
      if (status === 'unknown' && result === 'all_pass' && !isUnreadableStatus(fm)) continue;

      // Count open scenarios — computed BEFORE the acknowledged check
      // (WARNING 2) so the snapshot comparison sees it too, not just status.
      const pendingMatches = deriveUatGapOpenScenarioCount(content);

      if (isAuditItemAcknowledged(fm, { snapshotKey: 'gap_snapshot', currentValue: deriveUatGapSnapshotValue(status, content) })) {
        acknowledged++;
        continue;
      }

      const item: UatGapItem = {
        phase: sanitizeLabel(target.phase),
        file: sanitizeLabel(file),
        status: sanitizeForDisplay(status),
        open_scenario_count: pendingMatches,
      };
      if (target.milestone !== undefined) item.archived_milestone = sanitizeLabel(target.milestone);
      results.push(item);
    }
  }

  return { items: results, acknowledged };
}

// ─── scanVerificationGaps ─────────────────────────────────────────────────────

/**
 * Scan .planning/phases (active) and .planning/milestones/vX.Y-phases (archived)
 * for VERIFICATION gaps.
 */
function scanVerificationGaps(planDir: string, ctx: ProjectContext): ScanOutcome<VerificationGapItem> {
  const results: VerificationGapItem[] = [];
  let acknowledged = 0;
  const { targets, unreadable } = listAuditPhaseTargets(planDir, ctx);
  if (unreadable !== undefined) {
    results.push({ scan_error: true, phase: '', file: '', status: '' });
  }

  for (const target of targets) {
    for (const { name: file, safePath: safeFilePath } of listPhaseArtifacts('verification_gaps', target, ctx).files) {
      // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
      // document at this read boundary, same seam as `src/uat.cts`'s
      // `readNormalizedDocument` — `platformReadSync` performs no line-ending
      // normalization itself, and extractFrontmatter/status-derivation below
      // degrade a lone-CR file's frontmatter to `unknown`, which every scan
      // in this module treats as "not open" (fail-open, the permissive
      // direction) rather than a real parse gap.
      const rawContent = platformReadSync(safeFilePath);
      if (rawContent === null) continue;
      const content = normalizeLineEndings(rawContent);

      const fm = extractFrontmatter(content, safeFilePath);
      // #5118: the owner's report reader judges `status` — exact match, no
      // case folding; an out-of-set value throws VerificationStatusError.
      const status = reportStatusOf(fm, safeFilePath);

      if (status !== VERIFICATION_STATUS.GAPS_FOUND && status !== VERIFICATION_STATUS.HUMAN_NEEDED) continue;

      if (isAuditItemAcknowledged(fm, { snapshotKey: 'status', currentValue: status })) {
        acknowledged++;
        continue;
      }

      const item: VerificationGapItem = {
        phase: sanitizeLabel(target.phase),
        file: sanitizeLabel(file),
        status: sanitizeForDisplay(status),
      };
      if (target.milestone !== undefined) item.archived_milestone = sanitizeLabel(target.milestone);
      results.push(item);
    }
  }

  return { items: results, acknowledged };
}

// ─── scanContextQuestions ─────────────────────────────────────────────────────

/**
 * Scan .planning/phases (active) and .planning/milestones/vX.Y-phases (archived)
 * for CONTEXT files with open_questions.
 */
function scanContextQuestions(planDir: string, ctx: ProjectContext): ScanOutcome<ContextQuestionItem> {
  const results: ContextQuestionItem[] = [];
  let acknowledged = 0;
  const { targets, unreadable } = listAuditPhaseTargets(planDir, ctx);
  if (unreadable !== undefined) {
    results.push({ scan_error: true, phase: '', file: '', question_count: 0, questions: [] });
  }

  for (const target of targets) {
    for (const { name: file, safePath: safeFilePath } of listPhaseArtifacts('context_questions', target, ctx).files) {
      // #3078-CR MEDIUM 2 (security review follow-up): normalize a lone-CR
      // document at this read boundary, same seam as `src/uat.cts`'s
      // `readNormalizedDocument` — `platformReadSync` performs no line-ending
      // normalization itself, and extractFrontmatter/status-derivation below
      // degrade a lone-CR file's frontmatter to `unknown`, which every scan
      // in this module treats as "not open" (fail-open, the permissive
      // direction) rather than a real parse gap.
      const rawContent = platformReadSync(safeFilePath);
      if (rawContent === null) continue;
      const content = normalizeLineEndings(rawContent);

      const fm = extractFrontmatter(content, safeFilePath);
      const questions = deriveOpenQuestions(content, fm);

      if (questions.length === 0) continue;

      // WARNING 2 (#3458 follow-up review): snapshot the QUESTIONS
      // THEMSELVES (a content digest), not just their count — a count-only
      // snapshot cannot see the same-count REPLACEMENT of every question
      // with brand-new ones (measured: 2 acknowledged, then both swapped for
      // unrelated new blockers, still suppressed under the old scheme).
      if (isAuditItemAcknowledged(fm, { snapshotKey: 'questions_digest', currentValue: deriveOpenQuestionsDigest(questions) })) {
        acknowledged++;
        continue;
      }

      const item: ContextQuestionItem = {
        phase: sanitizeLabel(target.phase),
        file: sanitizeLabel(file),
        question_count: questions.length,
        questions: questions.slice(0, 3).map(truncateQuestionForDisplay),
      };
      if (target.milestone !== undefined) item.archived_milestone = sanitizeLabel(target.milestone);
      results.push(item);
    }
  }

  return { items: results, acknowledged };
}

// ─── scanDeferredItems ────────────────────────────────────────────────────────

/**
 * Scan phase directories for UNRESOLVED entries in `deferred-items.md` (#2646),
 * across both .planning/phases (active) and .planning/milestones/vX.Y-phases
 * (archived).
 *
 * The SCOPE BOUNDARY convention (`agents/gsd-executor.md`) has a phase agent
 * log an out-of-scope discovery here rather than fix it. #2287 made that file
 * readable at the PHASE boundary (`/gsd-progress` check 7, `audit-uat`); this
 * scanner closes the remaining reader gap one boundary up, so an entry still
 * unresolved at MILESTONE close surfaces in the pre-close audit alongside the
 * other eight categories and the existing `[R]/[A]/[C]` prompt applies to it.
 * Without this, phase directories archive to `milestones/vX.Y-phases/` (#1871)
 * and the entry leaves the live tree having never been triaged.
 *
 * The resolved/unresolved predicate is NOT reimplemented here: `uat.cjs`
 * already exports `parseDeferredItemsWithStatus`, which owns the parsing rule
 * (entries under a `## Deferred Items` level-2 heading, else the whole file
 * fail-safe) and — unlike `parseDeferredItems` — surfaces each entry's raw
 * `status:` field instead of filtering `resolved` internally, so THIS scanner
 * can apply the three-way split (#3458 follow-up): `resolved` (fixed for
 * real — dropped, never counted, matching pre-existing behavior exactly),
 * `acknowledged` (suppressed AND tallied — the new deferred_items marker;
 * see the module doc comment above `isAuditItemAcknowledged`), else open.
 * Duplicating either inequality is how two readers of the same file drift
 * into disagreeing about what "open" means. The require is deliberately
 * LAZY, inside the scan, to preserve `audit-command-router.cts`'s property
 * that a route never loads the module it does not need.
 */
function scanDeferredItems(planDir: string, ctx: ProjectContext): ScanOutcome<DeferredItem> {
  const { targets, unreadable } = listAuditPhaseTargets(planDir, ctx);

  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
  const uat: UatDeferredModule = require('./uat.cjs');

  const results: DeferredItem[] = [];
  let acknowledged = 0;
  if (unreadable !== undefined) {
    results.push({ scan_error: true, phase: '', file: '', text: '' });
  }

  for (const target of targets) {
    const [listed] = listPhaseArtifacts('deferred_items', target, ctx).files;
    if (!listed) continue;
    const safeFilePath = listed.safePath;

    // #3078-CR MEDIUM 2: normalize at this read boundary too —
    // `parseDeferredItemsWithStatus` performs no normalization of its own
    // (unlike `src/uat.cts`'s callers, which route through
    // `readNormalizedDocument`), so a lone-CR `deferred-items.md` was read as
    // one unbroken line and every entry in it silently vanished.
    const rawContent = platformReadSync(safeFilePath);
    if (rawContent === null) continue;
    const content = normalizeLineEndings(rawContent);

    for (const item of uat.parseDeferredItemsWithStatus(content)) {
      const statusKeyword = uat.leadingStatusKeyword(item.status);
      if (statusKeyword === 'resolved') continue; // fixed for real — never counted
      if (statusKeyword === 'acknowledged') {
        acknowledged++;
        continue;
      }

      const resultItem: DeferredItem = {
        phase: sanitizeLabel(target.phase),
        file: sanitizeLabel(DEFERRED_ITEMS_FILENAME),
        text: sanitizeForDisplay(item.name),
      };
      if (target.milestone !== undefined) resultItem.archived_milestone = sanitizeLabel(target.milestone);
      results.push(resultItem);
    }
  }

  return { items: results, acknowledged };
}

// ─── warnLinkedFlatArtifacts ──────────────────────────────────────────────────

/**
 * The flat scanners take regular files and folders that resolve inside their
 * root. This names what a link keeps from them (#7419): a folder that links
 * outside that root, or a linked entry of a folder that does not.
 */
function warnLinkedFlatArtifacts(ctx: ProjectContext, planDir: string): void {
  const debugPath = debugDir(ctx);
  const todosBase = todosDir(ctx);
  const quickDir = quickDirFrom(planDir);
  const markdown = (name: string): boolean => name.endsWith('.md');
  const leaves = (dir: string, root: string): boolean =>
    fs.existsSync(dir) && tryWithinRoot(dir, root, PathAcceptance.AbsoluteInsideRoot) === null;
  // The last value is true where the entries are folders, so a link to a file is not one.
  const flat: Array<[string, string, (name: string) => boolean, boolean?]> = [
    [debugPath, path.dirname(debugPath), isDebugSessionFile],
    [quickDir, planDir, () => true, true],
    [path.join(planDir, 'threads'), planDir, markdown],
    [path.join(todosBase, 'pending'), todosBase, markdown],
    [path.join(planDir, 'seeds'), planDir, (name) => name.startsWith('SEED-') && markdown(name)],
  ];
  for (const [dir, root, include, foldersOnly] of flat) {
    if (leaves(dir, root)) warnLinkedOutside(ctx, dir);
    else warnLinkedEntries(ctx, dir, include, foldersOnly);
  }
  // Nothing under a quick folder that links outside is listed or named.
  if (leaves(quickDir, planDir)) return;
  // A quick task's status is read from its summary, which may itself be a link.
  try {
    for (const entry of fs.readdirSync(quickDir, { withFileTypes: true })) {
      if (entry.isDirectory()) warnLinkedEntries(ctx, path.join(quickDir, entry.name), (name) => isQuickTaskArtifactName(name, 'SUMMARY.md'));
    }
  } catch {
    // Missing or unreadable: the scanner reports that.
  }
}

// ─── auditOpenArtifacts ───────────────────────────────────────────────────────

/**
 * Main audit function. Scans all .planning/ artifact categories.
 *
 * @param cwd - Project root directory
 * @returns Structured audit result
 */
function auditOpenArtifacts(ctx: ProjectContext): AuditResult {
  requireProjectContext(ctx, 'auditOpenArtifacts');
  assertActiveScopeInside(ctx);
  const planDir = planningDir(ctx);
  warnLinkedFlatArtifacts(ctx, planDir);

  const debugSessions = (() => {
    // #5042: debug sessions are shared project state; workflow writers use
    // the root .planning/debug directory even when a workstream is active.
    try { return scanDebugSessions(debugDir(ctx)); } catch { return { items: [{ scan_error: true, slug: '', status: '', updated: '', hypothesis: '' }], acknowledged: 0 }; }
  })();

  const quickTasks = (() => {
    try { return scanQuickTasks(planDir, ctx); } catch { return { items: [{ scan_error: true, slug: '', date: '', status: '', description: '' }], acknowledged: 0 }; }
  })();

  const threads = (() => {
    try { return scanThreads(planDir); } catch { return { items: [{ scan_error: true, slug: '', status: '', updated: '', title: '' }], acknowledged: 0 }; }
  })();

  const todos = (() => {
    // #4256: todos are shared project state, like debug sessions (#5042),
    // so the close gate reads todosDir(cwd) (the root), not the workstream-
    // scoped planDir every other scan below receives. Reading planDir here
    // made audit-open print "All artifact types clear. Safe to proceed."
    // with pending todos on disk under a workstream.
    try { return scanTodos(todosDir(ctx)); } catch { return { items: [{ scan_error: true, filename: '', priority: '', area: '', summary: '' }], acknowledged: 0 }; }
  })();

  const seeds = (() => {
    try { return scanSeeds(planDir); } catch { return { items: [{ scan_error: true, seed_id: '', slug: '', status: '', title: '' }], acknowledged: 0 }; }
  })();

  const uatGaps = (() => {
    try { return scanUatGaps(planDir, ctx); } catch { return { items: [{ scan_error: true, phase: '', file: '', status: '', open_scenario_count: 0 }], acknowledged: 0 }; }
  })();

  const verificationGaps = (() => {
    try {
      return scanVerificationGaps(planDir, ctx);
    } catch (err) {
      // #5118: an out-of-set report status is the owner's hard error, not a
      // scan failure to fold into a sentinel — let it reach the CLI seam.
      if (err instanceof VerificationStatusError) throw err;
      return { items: [{ scan_error: true, phase: '', file: '', status: '' }], acknowledged: 0 };
    }
  })();

  const contextQuestions = (() => {
    try { return scanContextQuestions(planDir, ctx); } catch { return { items: [{ scan_error: true, phase: '', file: '', question_count: 0, questions: [] }], acknowledged: 0 }; }
  })();

  const deferredItems = (() => {
    try { return scanDeferredItems(planDir, ctx); } catch { return { items: [{ scan_error: true, phase: '', file: '', text: '' }], acknowledged: 0 }; }
  })();

  // Count real items (not scan_error sentinels). #3817: a `_remainder_count`
  // marker is not a phantom — it RECORDS real items the detail list truncated
  // away for display, so its value counts toward the total. Truncation limits
  // display, never counting; only scan_error (a read failure, not an item)
  // contributes zero.
  const countReal = (arr: Array<{ scan_error?: boolean; _remainder_count?: number }>) =>
    arr.reduce((sum, i) => {
      if (i.scan_error) return sum;
      if (typeof i._remainder_count === 'number') return sum + i._remainder_count;
      return sum + 1;
    }, 0);

  const counts: AuditCounts = {
    debug_sessions: countReal(debugSessions.items),
    quick_tasks: countReal(quickTasks.items),
    threads: countReal(threads.items),
    todos: countReal(todos.items),
    seeds: countReal(seeds.items),
    uat_gaps: countReal(uatGaps.items),
    verification_gaps: countReal(verificationGaps.items),
    context_questions: countReal(contextQuestions.items),
    deferred_items: countReal(deferredItems.items),
    total: 0,
  };
  counts.total = counts.debug_sessions + counts.quick_tasks + counts.threads + counts.todos + counts.seeds + counts.uat_gaps + counts.verification_gaps + counts.context_questions + counts.deferred_items;

  // #3458 follow-up (A5): mirrors `counts`'s shape exactly, so a reviewer can
  // tell "clean because fixed" apart from "clean because silenced" without a
  // second output contract to learn.
  const acknowledged: AuditCounts = {
    debug_sessions: debugSessions.acknowledged,
    quick_tasks: quickTasks.acknowledged,
    threads: threads.acknowledged,
    todos: todos.acknowledged,
    seeds: seeds.acknowledged,
    uat_gaps: uatGaps.acknowledged,
    verification_gaps: verificationGaps.acknowledged,
    context_questions: contextQuestions.acknowledged,
    deferred_items: deferredItems.acknowledged,
    total: 0,
  };
  acknowledged.total = acknowledged.debug_sessions + acknowledged.quick_tasks + acknowledged.threads + acknowledged.todos + acknowledged.seeds + acknowledged.uat_gaps + acknowledged.verification_gaps + acknowledged.context_questions + acknowledged.deferred_items;

  return {
    scanned_at: new Date().toISOString(),
    has_open_items: counts.total > 0,
    counts,
    acknowledged,
    items: {
      debug_sessions: debugSessions.items,
      quick_tasks: quickTasks.items,
      threads: threads.items,
      todos: todos.items,
      seeds: seeds.items,
      uat_gaps: uatGaps.items,
      verification_gaps: verificationGaps.items,
      context_questions: contextQuestions.items,
      deferred_items: deferredItems.items,
    },
  };
}

// ─── formatAuditReport ────────────────────────────────────────────────────────

/**
 * Format the audit result as a human-readable report.
 *
 * @param auditResult - Result from auditOpenArtifacts()
 * @returns Formatted report
 */
function formatAuditReport(auditResult: AuditResult): string {
  const { counts, items, has_open_items, acknowledged } = auditResult;
  const lines: string[] = [];

  lines.push('### Milestone Close: Open Artifact Audit');

  // #7419: a category that could not be read is not a clear one.
  const unread = Object.entries(items)
    .filter(([, list]) => (list as Array<{ scan_error?: boolean }>).some((item) => item.scan_error))
    .map(([category]) => category);
  const notChecked = unread.length > 0 ? `Not checked: ${unread.join(', ')} could not be read.` : null;

  // WARNING 3 (#3458 follow-up review): the acknowledged tally previously
  // existed only in `--json` output — the human report could not tell
  // "clean because fixed" apart from "clean because silenced", which is the
  // exact distinction the acknowledged/counts split exists to preserve.
  if (!has_open_items) {
    lines.push('');
    if (notChecked) {
      lines.push(notChecked);
    } else if (acknowledged.total > 0) {
      lines.push(`All artifact types clear (${acknowledged.total} previously acknowledged item${acknowledged.total !== 1 ? 's' : ''} still suppressed).`);
    } else {
      lines.push('All artifact types clear. Safe to proceed.');
    }
    lines.push('');
    lines.push('---');
    return lines.join('\n');
  }

  // WARNING 3: per-category "N previously acknowledged" suffix, so the
  // human report carries the same "clean vs silenced" signal `--json`
  // already did via `acknowledged`.
  const ackSuffix = (n: number): string => (n > 0 ? `, ${n} previously acknowledged` : '');

  // Debug sessions (blocking quality — red)
  if (counts.debug_sessions > 0) {
    lines.push('');
    lines.push(`🔴 Debug Sessions (${counts.debug_sessions} open${ackSuffix(acknowledged.debug_sessions)})`);
    for (const item of items.debug_sessions.filter(i => !i.scan_error)) {
      const hyp = item.hypothesis ? ` — ${item.hypothesis}` : '';
      lines.push(`   • ${item.slug} [${item.status}]${hyp}`);
    }
  }

  // UAT gaps (blocking quality — red)
  if (counts.uat_gaps > 0) {
    lines.push('');
    lines.push(`🔴 UAT Gaps (${counts.uat_gaps} phases with incomplete UAT${ackSuffix(acknowledged.uat_gaps)})`);
    for (const item of items.uat_gaps.filter(i => !i.scan_error)) {
      const archived = item.archived_milestone ? ` (archived ${item.archived_milestone})` : '';
      lines.push(`   • Phase ${item.phase}${archived}: ${item.file} [${item.status}] — ${item.open_scenario_count} pending scenarios`);
    }
  }

  // Verification gaps (blocking quality — red)
  if (counts.verification_gaps > 0) {
    lines.push('');
    lines.push(`🔴 Verification Gaps (${counts.verification_gaps} unresolved${ackSuffix(acknowledged.verification_gaps)})`);
    for (const item of items.verification_gaps.filter(i => !i.scan_error)) {
      const archived = item.archived_milestone ? ` (archived ${item.archived_milestone})` : '';
      lines.push(`   • Phase ${item.phase}${archived}: ${item.file} [${item.status}]`);
    }
  }

  // Quick tasks (incomplete work — yellow)
  if (counts.quick_tasks > 0) {
    lines.push('');
    lines.push(`🟡 Quick Tasks (${counts.quick_tasks} incomplete${ackSuffix(acknowledged.quick_tasks)})`);
    for (const item of items.quick_tasks.filter(i => !i.scan_error)) {
      const d = item.date ? ` (${item.date})` : '';
      lines.push(`   • ${item.slug}${d} [${item.status}]`);
    }
  }

  // Todos (incomplete work — yellow)
  if (counts.todos > 0) {
    const realTodos = items.todos.filter(i => !i.scan_error && !i._remainder_count);
    const remainder = items.todos.find(i => i._remainder_count);
    lines.push('');
    lines.push(`🟡 Pending Todos (${counts.todos} pending${ackSuffix(acknowledged.todos)})`);
    for (const item of realTodos) {
      const area = item.area ? ` [${item.area}]` : '';
      const pri = item.priority ? ` (${item.priority})` : '';
      lines.push(`   • ${item.filename}${area}${pri}`);
      if (item.summary) lines.push(`     ${item.summary}`);
    }
    if (remainder) {
      lines.push(`   ... and ${remainder._remainder_count} more`);
    }
  }

  // Threads (deferred decisions — blue)
  if (counts.threads > 0) {
    lines.push('');
    lines.push(`🔵 Open Threads (${counts.threads} active${ackSuffix(acknowledged.threads)})`);
    for (const item of items.threads.filter(i => !i.scan_error)) {
      const title = item.title ? ` — ${item.title}` : '';
      lines.push(`   • ${item.slug} [${item.status}]${title}`);
    }
  }

  // Seeds (deferred decisions — blue)
  if (counts.seeds > 0) {
    lines.push('');
    lines.push(`🔵 Unimplemented Seeds (${counts.seeds} pending${ackSuffix(acknowledged.seeds)})`);
    for (const item of items.seeds.filter(i => !i.scan_error)) {
      const title = item.title ? ` — ${item.title}` : '';
      lines.push(`   • ${item.seed_id} [${item.status}]${title}`);
    }
  }

  // Context questions (deferred decisions — blue)
  if (counts.context_questions > 0) {
    lines.push('');
    lines.push(`🔵 CONTEXT Open Questions (${counts.context_questions} phases with open questions${ackSuffix(acknowledged.context_questions)})`);
    for (const item of items.context_questions.filter(i => !i.scan_error)) {
      const archived = item.archived_milestone ? ` (archived ${item.archived_milestone})` : '';
      lines.push(`   • Phase ${item.phase}${archived}: ${item.file} (${item.question_count} question${item.question_count !== 1 ? 's' : ''})`);
      for (const q of item.questions) {
        lines.push(`     - ${q}`);
      }
    }
  }

  // Deferred items (deferred decisions — blue). Out-of-scope discoveries a
  // phase agent recorded rather than fixed, still unresolved at close (#2646).
  if (counts.deferred_items > 0) {
    lines.push('');
    lines.push(`🔵 Deferred Items (${counts.deferred_items} unresolved${ackSuffix(acknowledged.deferred_items)})`);
    for (const item of items.deferred_items.filter(i => !i.scan_error)) {
      const archived = item.archived_milestone ? ` (archived ${item.archived_milestone})` : '';
      lines.push(`   • Phase ${item.phase}${archived}: ${item.text}`);
    }
  }

  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push(`**${counts.total} item${counts.total !== 1 ? 's' : ''} require decisions before close.**`);
  if (notChecked) lines.push(notChecked);
  if (acknowledged.total > 0) {
    lines.push(`${acknowledged.total} previously acknowledged item${acknowledged.total !== 1 ? 's' : ''} also suppressed above the ${counts.total} open item${counts.total !== 1 ? 's' : ''}.`);
  }

  return lines.join('\n');
}

// ─── resolvePhaseTargetDir ─────────────────────────────────────────────────────

/**
 * Resolve ONE phase target (active or archived) by its phase token, for
 * `cmdAuditAcknowledge`'s `--phase [--archived-milestone]` identification of
 * a uat_gaps/verification_gaps/context_questions/deferred_items item. Built
 * on `listAuditPhaseTargets` — the same enumeration the four phase-scoped
 * scanners use — so the writer can never resolve a DIFFERENT directory than
 * the one the audit actually scanned.
 *
 * `archivedMilestone` absent → matches the ACTIVE `.planning/phases/<dir>`
 * (a target with no `milestone`). Present → matches the archived target
 * whose `milestone` equals it exactly — the same disambiguator the audit
 * output's `archived_milestone` field carries. More than one match means
 * `phase` is a number several folders share (#7419).
 */
function resolvePhaseTargets(planDir: string, ctx: ProjectContext, phase: string, archivedMilestone: string | null): AuditPhaseTarget[] {
  const { targets, unreadable } = listAuditPhaseTargets(planDir, ctx);
  const matches = selectPhaseTarget(targets, phase, archivedMilestone);
  // With a folder that could not be listed, "none" is not an answer (#7419).
  if (matches.length === 0 && unreadable !== undefined) throw unreadable;
  return matches;
}

// ─── cmdAuditAcknowledge ────────────────────────────────────────────────────────

/**
 * CLI writer for the #3458 follow-up suppression seam (design point A4). Sets
 * (or refreshes) the `audit_acknowledged` marker on ONE identified artifact,
 * snapshotting its CURRENT effective state itself so the marker is never
 * hand-authored and can never drift from what the scanners actually compute.
 *
 * `--category` selects which of the nine audit categories is being
 * acknowledged, and which OTHER flags are required to identify the artifact —
 * mirroring the fields the audit's OWN JSON output already carries per
 * category (phase/file/archived_milestone for the four phase-scoped
 * categories; slug/seed-id/dir/filename for the five flat ones), the same
 * convention `frontmatter get/set/merge/validate` uses for `--file`/`--field`.
 *
 * VERDICT-PRESERVING: this function never writes to the artifact's own
 * `status:` field (the audit's real verdict) for the 8 frontmatter-marker
 * categories — only the sibling `audit_acknowledged` map. `deferred_items` is
 * the sole, deliberate exception (see `uat.cts`'s `acknowledgeDeferredItem`):
 * there, the marker IS the entry's own `status:` field, because a
 * deferred-items.md entry carries no OTHER meaning for that field.
 *
 * An artifact identifier that resolves outside its folder is refused before
 * any read or write is attempted. The five flat categories route their path
 * through `requireSafePath`; the four phase-scoped ones accept `--file` only
 * when `listPhaseArtifacts` lists it for the category (#7419).
 */
/**
 * #4802: splice the acknowledgement marker, surfacing `spliceFrontmatter`'s
 * write refusal (the one owner of that decision) as an `ioError` naming the
 * file — an unparseable frontmatter block is NOT an empty one, and splicing
 * over it would discard every field the author actually wrote.
 */
/**
 * Map an index in `normalizeLineEndings(rawContent)` back to the character at
 * that same logical position in `rawContent`. Only the target non-newline
 * character matters: each raw `\r\n` or lone `\r` contributes one normalized
 * `\n`, and every other character maps one-to-one.
 */
function rawOffsetAtNormalizedIndex(rawContent: string, normalizedIndex: number): number {
  let rawIndex = 0;
  let normalizedSeen = 0;
  while (normalizedSeen < normalizedIndex && rawIndex < rawContent.length) {
    if (rawContent.charCodeAt(rawIndex) === 13) {
      rawIndex += rawContent.charCodeAt(rawIndex + 1) === 10 ? 2 : 1;
    } else {
      rawIndex += 1;
    }
    normalizedSeen += 1;
  }
  return rawIndex;
}

/**
 * #7418: the one splice path for all eight frontmatter-marker categories.
 * Parse/splice the frontmatter in the normalized frame (where lone-CR files
 * have a readable fence), then publish only that block and append the raw
 * body bytes from the original file. The body's line endings are untouched,
 * and an LF body containing lone CR bytes keeps them byte-for-byte.
 */
function spliceAcknowledgement(rawContent: string, fm: Parameters<typeof spliceFrontmatter>[1], fileLabel: string): string {
  const normalizedContent = normalizeLineEndings(rawContent);
  let spliced: string;
  try {
    spliced = spliceFrontmatter(normalizedContent, fm);
  } catch (err) {
    if (!isFrontmatterWriteRefusal(err)) throw err;
    if (err.code === 'FRONTMATTER_UNPARSEABLE') {
      ioError(`refusing to acknowledge — the frontmatter of ${formatDiagnosticToken(fileLabel)} is not parseable YAML (splicing would discard every other frontmatter field); fix the YAML syntax error first, then re-run`);
    }
    ioError(`refusing to acknowledge ${formatDiagnosticToken(fileLabel)} — ${err.message}`);
    throw err; // unreachable — ioError throws
  }
  const splicedBlock = frontmatterBlock(spliced);
  if (!splicedBlock) return spliced;
  const existingBlock = frontmatterBlock(normalizedContent);
  if (existingBlock) {
    // The closing fence exists in the normalized frame; map its last '-' back
    // to raw content so everything from the original newline after it onward
    // is appended byte-for-byte.
    const normalizedFenceEnd = existingBlock.bom.length + existingBlock.block.length;
    const rawFenceEnd = rawOffsetAtNormalizedIndex(rawContent, normalizedFenceEnd - 1) + 1;
    return splicedBlock.bom + splicedBlock.block + rawContent.slice(rawFenceEnd);
  }
  // No existing frontmatter: spliceFrontmatter prepends `block + '\n\n' +
  // normalized body`. Keep that separator, but append the original body bytes.
  const rawBom = rawContent.charCodeAt(0) === 0xFEFF ? rawContent.slice(0, 1) : '';
  return splicedBlock.bom + splicedBlock.block + '\n\n' + rawContent.slice(rawBom.length);
}

/** Two names that print as one value cannot be told apart, so neither is written. */
function refuseSamePrinted(shown: string): never {
  return ioError(`refusing to acknowledge ${formatDiagnosticToken(shown)}: more than one name prints as this; rename all but one`);
}

/**
 * The name of the one real file or folder (`kind`) of `dir` that `value` names
 * (#7419). It does not ask whether the audit lists it: a resolved thread is
 * accepted, and a caller refuses the names its scanner skips. A link is refused.
 * "Not found" is said only when the folder can be listed; otherwise the read
 * error is thrown.
 */
function requireListedEntry(dir: string, value: string, shown: string, kind: 'file' | 'directory'): string {
  const named = listFolder(dir).filter((e) => printsAs(e.name, value));
  const real = named.filter((e) => (kind === 'file' ? e.isFile() : e.isDirectory()));
  if (real.length > 1) refuseSamePrinted(shown);
  if (real.length === 1) return real[0].name;
  if (named.some((e) => e.isSymbolicLink())) refuseLink(shown);
  return ioError(`${kind} not found: ${formatDiagnosticToken(shown)}`);
}

/**
 * The path to write for the file of `dir` that `value` names. A `value` that is
 * not one name is refused first: as a path when it leaves `root`, as not found
 * otherwise. The entry is picked before any path is resolved.
 */
function requireListedFile(dir: string, value: string, root: string, shown: string): string {
  if (path.basename(value) !== value && requireSafePath(path.join(dir, value), root, 'audit acknowledge target', PathAcceptance.AbsoluteInsideRoot)) {
    ioError(`file not found: ${formatDiagnosticToken(shown)}`);
  }
  return writablePath(path.join(dir, requireListedEntry(dir, value, shown, 'file')), root, shown);
}

function cmdAuditAcknowledge(ctx: ProjectContext, args: string[], raw: boolean): void {
  requireProjectContext(ctx, 'cmdAuditAcknowledge');
  // args is the whole argv; the spec refuses a missing --category or --milestone.
  const spec = specFor('audit-open.acknowledge');
  const {
    category, milestone, at: atFlag,
    file, 'archived-milestone': archivedMilestone,
    slug, 'seed-id': seedId, dir: quickDir, filename, text,
  } = parseNamedArgsOrExit(args, spec, ioError) as ScalarNamedArgs;
  // Two different --phase values are refused before the marker is written.
  const named = phaseFlagArg(args, spec, 'phase');
  if (!named.ok) ioError(named.reason, named.exitReason);
  const phase = named.ok ? named.phase : null;

  // Every flag read here is a value flag, so each resolves to `string |
  // null` at runtime; the casts narrow away the `boolean` arm of the value
  // type that this call site never produces.
  // #4905: without --at, the operator-facing local calendar day (#2136)
  // through the clock seam, which honors the GSD_NOW_MS pin (#474).
  const at = (atFlag as string | null) || realClock.localToday();

  assertActiveScopeInside(ctx);
  const planDir = planningDir(ctx);
  const markerBase = { milestone: milestone as string, at };

  // #7418: every frontmatter-marker category below reads its status and
  // snapshot from `normalizeLineEndings(rawContent)`, matching the scanner's
  // frame, and `spliceAcknowledgement` rewrites ONLY the normalized
  // frontmatter block before appending the original body bytes unchanged.
  // That makes a lone-CR frontmatter block readable and splices one block
  // over it without converting the body's line endings (or treating lone CRs
  // in an LF body as new line breaks). `deferred_items` is separate: it has
  // no frontmatter marker and keeps its matched-span writer.
  // ── The four phase-scoped categories: --phase --file [--archived-milestone] ──
  const PHASE_SCOPED = new Set(['uat_gaps', 'verification_gaps', 'context_questions', 'deferred_items']);
  if (PHASE_SCOPED.has(category as string)) {
    if (!phase) ioError('--phase is required for this --category');
    if (!file) ioError('--file is required for this --category');
    const [target, ...rivals] = resolvePhaseTargets(planDir, ctx, phase as string, archivedMilestone as string | null);
    if (!target) {
      const where = archivedMilestone ? ` (archived-milestone ${formatDiagnosticToken(archivedMilestone as string)})` : '';
      ioError(`no phase directory found for phase ${formatDiagnosticToken(phase as string)}${where}`);
      return; // unreachable — ioError throws — satisfies TS control-flow analysis
    }
    if (rivals.length > 0) {
      const folders = [target, ...rivals].map((t) => formatDiagnosticToken(t.dir)).join(', ');
      ioError(`phase ${formatDiagnosticToken(phase as string)} matches ${folders}: pass the folder name as the audit prints it`);
    }
    // `--file` is a name the category lists, never a path (#7419).
    const { files, linkedOutside, unreadable } = listPhaseArtifacts(category as PhaseCategory, target);
    if (unreadable !== undefined) throw unreadable;
    const [listed, ...alike] = files.filter((entry) => printsAs(entry.name, file as string));
    if (alike.length > 0) refuseSamePrinted(file as string);
    if (listed === undefined) {
      if (linkedOutside.some((name) => printsAs(name, file as string))) {
        ioError(`refusing to acknowledge ${formatDiagnosticToken(file as string)}: it links outside the folder it must stay in`);
      }
      ioError(`file not found: ${formatDiagnosticToken(file as string)}`);
      return; // unreachable — ioError throws
    }
    // Listed and read through a link, and never written through one.
    const safeFilePath = writablePath(path.join(target.fullPath, listed.name), target.containedIn, file as string, true);

    if (category === 'deferred_items') {
      if (!text) ioError('--text is required for --category deferred_items');
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
      const uat: UatDeferredModule = require('./uat.cjs');
      const content = fs.readFileSync(safeFilePath, 'utf-8');
      const result = uat.acknowledgeDeferredItem(content, text as string);
      if (result.status === 'not_found') ioError(`no deferred item matched --text ${formatDiagnosticToken(text as string)}`);
      if (result.status === 'ambiguous') ioError(`--text ${formatDiagnosticToken(text as string)} matches more than one deferred item — text must be unique`);
      if (result.status === 'already_resolved') ioError(`deferred item is already "status: resolved" — acknowledging a resolved item is a no-op`);
      if (result.status === 'unsupported_heading_shape') {
        // #3781: heading-shaped entries are supported; the remaining refusal
        // cause is a GFM table row embedded in the entry's span (non-contiguous
        // — a write cannot be anchored safely).
        ioError('this deferred item\'s span embeds a GFM table row, so the CLI writer cannot anchor a safe write to it — edit the file directly');
      }
      if (result.status === 'match_verification_failed') {
        ioError(`internal error: matched span for --text ${formatDiagnosticToken(text as string)} did not re-verify before write — refused rather than risk writing the wrong entry`);
      }
      platformWriteSync(safeFilePath, result.content);
      output({ acknowledged: true, category, phase, file, text }, raw, 'true');
      return;
    }

    const rawContent = fs.readFileSync(safeFilePath, 'utf-8');
    const normalizedContent = normalizeLineEndings(rawContent);
    const fm = extractFrontmatter(normalizedContent, safeFilePath);
    let snapshotKey: string;
    let currentValue: string;
    if (category === 'uat_gaps') {
      // WARNING 2 (#3458 follow-up review): status alone can't see MORE
      // pending scenarios added under the same status — snapshot the
      // composite `deriveUatGapSnapshotValue` instead (see its doc comment).
      snapshotKey = 'gap_snapshot';
      currentValue = deriveUatGapSnapshotValue(deriveArtifactStatus(fm), normalizedContent);
    } else if (category === 'verification_gaps') {
      snapshotKey = 'status';
      // The scan's own reader: a status it refuses can never match a marker, so
      // it throws here, before the write. A report with none is 'unknown'.
      currentValue = reportStatusOf(fm, safeFilePath) ?? 'unknown';
    } else {
      // context_questions — WARNING 2: snapshot a content digest of the
      // question set, not just its count (see `deriveOpenQuestionsDigest`'s
      // doc comment).
      snapshotKey = 'questions_digest';
      currentValue = deriveOpenQuestionsDigest(deriveOpenQuestions(normalizedContent, fm));
    }
    fm.audit_acknowledged = { ...markerBase, [snapshotKey]: currentValue };
    const newContent = spliceAcknowledgement(rawContent, fm, file as string);
    // #7418: the helper already owns the exact frontmatter block; verbatim
    // keeps the appended body bytes byte-for-byte (no trailing-newline or
    // CRLF conversion by the Markdown write seam).
    platformWriteSync(safeFilePath, newContent, { verbatim: true });
    output({ acknowledged: true, category, phase, file, [snapshotKey]: currentValue }, raw, 'true');
    return;
  }

  // ── The five flat categories: category-specific identifier flag ──
  // `status` for all five per the architecture's per-category table (`todos`
  // is presence-only and never reads `snapshotKey`, so it stays a constant).
  const snapshotKey = 'status';
  let safeFilePath: string;
  let currentValue: string;
  let createIfMissing = false;
  // Same value shape `Frontmatter`/`extractFrontmatter` use (frontmatter.cts
  // does not export the `Frontmatter` type name itself, so it is spelled out
  // structurally here) — keeps this and `extractFrontmatter`'s return type
  // unifying to the SAME type below instead of a lossy `Record<string,
  // unknown>` that `spliceFrontmatter`'s `Frontmatter` parameter would reject.
  let fmForCreate: Record<string, string | string[] | Record<string, unknown>> = {};

  if (category === 'debug_sessions') {
    if (!slug) ioError('--slug is required for --category debug_sessions');
    safeFilePath = requireListedFile(path.join(planDir, 'debug'), `${slug as string}.md`, planDir, `debug/${slug as string}.md`);
    if (!isDebugSessionFile(path.basename(safeFilePath))) {
      ioError(`refusing to acknowledge ${formatDiagnosticToken(`debug/${slug as string}.md`)}: it is not a debug session, the audit does not list it`);
    }
    const content = normalizeLineEndings(fs.readFileSync(safeFilePath, 'utf-8'));
    currentValue = deriveArtifactStatus(extractFrontmatter(content, safeFilePath));
  } else if (category === 'threads') {
    if (!slug) ioError('--slug is required for --category threads');
    safeFilePath = requireListedFile(path.join(planDir, 'threads'), `${slug as string}.md`, planDir, `threads/${slug as string}.md`);
    const content = normalizeLineEndings(fs.readFileSync(safeFilePath, 'utf-8'));
    currentValue = deriveThreadStatus(extractFrontmatter(content, safeFilePath), content);
  } else if (category === 'seeds') {
    if (!seedId) ioError('--seed-id is required for --category seeds');
    // #4378 (roll-in): `--seed-id` arrives as whichever id an audit/list
    // surface published — the canonical identity (frontmatter `id:` or the
    // derived prefix, e.g. `SEED-081`, `SEED-260914-k3x`) or, for callers
    // scripted against pre-canonical output, the full filename stem. Resolve
    // by scanning the seeds directory and matching each candidate's derived
    // identity (falling back to the literal stem), then prove the winner with
    // requireSafePath exactly like every other acknowledge target. The direct
    // `seeds/<seedId>.md` build stays as the final fallback so a genuine
    // miss still reports the same "file not found" error as before.
    // #7419: the order is (1) the one open seed the audit prints this value for,
    // (2) the open seed with this file stem, (3) refused when several open seeds
    // print it, (4) with no open seed, the first file by identity or stem, so that
    // acknowledging again still works.
    const seedsAckDir = path.join(planDir, 'seeds');
    // A missing folder lists nothing and is reported as not found below; one
    // that cannot be listed is a read error.
    const openSeeds = listOpenSeeds(planDir).open;
    const seedFiles = listFolder(seedsAckDir)
      .filter((e) => e.isFile() && e.name.startsWith('SEED-') && e.name.endsWith('.md'))
      .map((e) => e.name);
    const printing = openSeeds.filter((seed) => seed.seedId === seedId);
    let ackCandidate = printing.length === 1 ? printing[0].name : openSeeds.find((seed) => seed.name === `${seedId as string}.md`)?.name;
    if (ackCandidate === undefined && printing.length > 1) {
      const names = printing.map((seed) => formatDiagnosticToken(`seeds/${seed.name}`)).sort().join(', ');
      ioError(`refusing to acknowledge: more than one open seed has the id ${formatDiagnosticToken(seedId as string)} (${names}); pass a file name without .md that no other seed has as its id, or give one of them another id`);
    }
    ackCandidate ??= seedFiles.find((name) => {
      const stem = path.basename(name, '.md');
      let fmId: unknown;
      try {
        const rawAck = platformReadSync(path.join(seedsAckDir, name));
        if (rawAck !== null) fmId = extractFrontmatter(normalizeLineEndings(rawAck), path.join(seedsAckDir, name)).id;
      } catch {
        fmId = undefined;
      }
      return commandsModule.deriveSeedIdentity(stem, fmId).seed_id === seedId || stem === seedId;
    });
    if (ackCandidate !== undefined) {
      safeFilePath = writablePath(path.join(seedsAckDir, ackCandidate), planDir, `seeds/${ackCandidate}`);
    } else {
      safeFilePath = requireSafePath(path.join(seedsAckDir, `${seedId as string}.md`), planDir, 'audit acknowledge target', PathAcceptance.AbsoluteInsideRoot);
      ioError(`file not found: ${formatDiagnosticToken(`seeds/${seedId as string}.md`)}`);
    }
    const content = normalizeLineEndings(fs.readFileSync(safeFilePath, 'utf-8'));
    currentValue = deriveSeedStatus(extractFrontmatter(content, safeFilePath));
  } else if (category === 'todos') {
    if (!filename) ioError('--filename is required for --category todos');
    // #4256: todos are root-scoped shared state — derive the todos base and
    // pass it as BOTH the path base and the requireSafePath boundary. The
    // old workstream-scoped planDir boundary would refuse a root todos file
    // outright, and even a path fix alone would have thrown here.
    const rootTodos = todosDir(ctx);
    safeFilePath = requireListedFile(path.join(rootTodos, 'pending'), filename as string, rootTodos, `todos/pending/${filename as string}`);
    currentValue = ''; // presence-only — see scanTodos
  } else if (category === 'quick_tasks') {
    if (!quickDir) ioError('--dir is required for --category quick_tasks');
    // Tab completion writes the folder name with a trailing separator.
    const value = (quickDir as string).replace(path.sep === '\\' ? /[\\/]+$/ : /\/+$/, '');
    const quickRoot = path.join(planDir, 'quick');
    if (path.basename(value) !== value && requireSafePath(path.join(quickRoot, value), planDir, 'audit acknowledge target dir', PathAcceptance.AbsoluteInsideRoot)) {
      ioError(`directory not found: ${formatDiagnosticToken(`quick/${value}`)}`);
    }
    const dirName = requireListedEntry(quickRoot, value, `quick/${value}`, 'directory');
    const safeTaskDir = writablePath(path.join(quickRoot, dirName), planDir, `quick/${dirName}`);
    // Shared with scanQuickTasks (#3458 follow-up) so the reader and this
    // writer can never disagree about which file is the task's record.
    const entries = listFolder(safeTaskDir);
    const summary = pickQuickTaskArtifact(safeTaskDir, entries, dirName, 'SUMMARY.md');
    if (summary !== null) {
      safeFilePath = writablePath(summary, planDir, `quick/${dirName}/${path.basename(summary)}`);
      const content = normalizeLineEndings(fs.readFileSync(safeFilePath, 'utf-8'));
      currentValue = deriveArtifactStatus(extractFrontmatter(content, safeFilePath));
    } else {
      // No SUMMARY.md at all — the audit's own observed status is 'missing'.
      // There is nowhere to carry the marker, so create the canonical
      // `${dir}-SUMMARY.md` with ONLY `status: missing` + the marker — the
      // acknowledgment's own snapshot of "no summary exists yet", which
      // self-invalidates the moment a real SUMMARY.md is written (the
      // scanner then reads THAT file's own status instead).
      // The task is listed as missing all the same, and is not written over a link
      // with a summary name or over whatever is at the new summary's path. That
      // path is not resolved: nothing may be there.
      const linked = entries.find((e) => e.isSymbolicLink() && isQuickTaskArtifactName(e.name, 'SUMMARY.md'));
      if (linked) refuseLink(`quick/${dirName}/${linked.name}`);
      safeFilePath = path.join(safeTaskDir, `${dirName}-SUMMARY.md`);
      let there: fs.Stats | undefined;
      try {
        there = fs.lstatSync(safeFilePath, { throwIfNoEntry: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw err;
        ioError(`refusing to acknowledge ${formatDiagnosticToken(`quick/${dirName}`)}: the folder name is too long for a summary file; shorten it`);
      }
      if (there?.isSymbolicLink()) refuseLink(`quick/${dirName}/${dirName}-SUMMARY.md`);
      if (there !== undefined) {
        ioError(`refusing to acknowledge ${formatDiagnosticToken(`quick/${dirName}/${dirName}-SUMMARY.md`)}: it is not a summary file the audit reads, so the item stays open; write the summary as a file at that name, moving this away first`);
      }
      currentValue = 'missing';
      createIfMissing = true;
      fmForCreate = { status: 'missing' };
    }
  } else {
    ioError(`unknown --category ${formatDiagnosticToken(category as string)}. Available: debug_sessions, quick_tasks, threads, todos, seeds, uat_gaps, verification_gaps, context_questions, deferred_items`);
    return; // unreachable — ioError throws — satisfies TS control-flow analysis
  }

  const presenceOnly = category === 'todos';
  const existingRawContent = createIfMissing ? '' : fs.readFileSync(safeFilePath, 'utf-8');
  const existingNormalizedContent = normalizeLineEndings(existingRawContent);
  const fm = createIfMissing ? fmForCreate : extractFrontmatter(existingNormalizedContent, safeFilePath);
  fm.audit_acknowledged = presenceOnly ? { ...markerBase } : { ...markerBase, [snapshotKey]: currentValue };
  // #4802: createIfMissing splices into '' (no block to refuse on); an existing
  // file with broken YAML is refused by `spliceAcknowledgement`.
  const newContent = spliceAcknowledgement(existingRawContent, fm, safeFilePath);
  if (createIfMissing) {
    // Exclusive: whatever is at the path by now, a link included, is not overwritten (#7419).
    fs.writeFileSync(safeFilePath, normalizeContent(safeFilePath, newContent).content, { flag: 'wx' });
  } else {
    // #7418: the helper already owns the exact frontmatter block; verbatim
    // keeps the appended body bytes byte-for-byte (no trailing-newline or
    // CRLF conversion by the Markdown write seam).
    platformWriteSync(safeFilePath, newContent, { verbatim: true });
  }
  output({ acknowledged: true, category, ...(presenceOnly ? {} : { [snapshotKey]: currentValue }) }, raw, 'true');
}

export = {
  auditOpenArtifacts,
  formatAuditReport,
  listAuditPhaseTargets,
  cmdAuditAcknowledge,
  // #3805: exported so uat.cts's cmdAuditUat routes the SAME artifacts'
  // suppression through the ONE predicate instead of hand-rolling a tenth
  // copy outside this file's visibility (the exact defect class the
  // predicate's own header warns about). The snapshot derivations ride
  // along so the snapshotKeys cannot drift between the two consumers.
  isAuditItemAcknowledged,
  deriveUatGapSnapshotValue,
  deriveArtifactStatus,
  // #2142: exported so src/milestone.cts's archiveQuickTaskDirectories README
  // index generator shares this ONE discovery rule rather than re-deriving it.
  resolveQuickTaskSummaryFile,
  // #6530: the plan-side twin, for init.quick --resume (src/quick-resume.cts).
  resolveQuickTaskPlanFile,
};
