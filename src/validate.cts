/**
 * Validate Helpers — pure computation helpers and regex constants extracted from
 * sdk/src/query/validate.ts (ADR-457 build-at-publish: the hand-written
 * bin/lib/validate.cjs collapsed to a TypeScript source of truth). Behaviour is
 * preserved byte-for-behaviour from the prior hand-written .cjs; only types are
 * added.
 *
 * No I/O. No async. No filesystem operations.
 *
 * Issue #6 drift items (three helpers):
 *   1. phaseVariants() — replaces parseInt-based padded/unpadded check in verify.cjs
 *      Check 8 (W006 disk-existence and W007 roadmap-membership checks).
 *   2. buildRoadmapPhaseVariants() — replaces raw roadmapPhases set in W007 loop.
 *   3. buildNotStartedPhaseVariants() — replaces raw+zero-padded notStartedPhases
 *      in W006 skip logic.
 *
 * Issue #26 drift items (four constants/helpers):
 *   4. phaseDirNameRe — W005 phase directory naming regex (was inline in verify.cjs Check 6).
 *   5. PHASE_TOKEN_FROM_DIR_RE — extracts phase token from dir name (was inline in
 *      verify.cjs forEachArchivedPhaseToken / collectDiskPhases).
 *   6. MILESTONE_ARCHIVE_DIR_RE — identifies milestone archive directories (was inline).
 *   7. canonicalPlanStem() — I001 PLAN/SUMMARY stem canonicalization (was inline in Check 7).
 *
 * I/O adapter pattern (ADR-3524 §4): pure transforms extracted from the SDK.
 *
 * References:
 *   - ADR-3524 (docs/adr/3524-cjs-sdk-hard-seam.md)
 *   - Issue #6 (open-gsd/gsd-core)
 *   - Issue #26 (open-gsd/gsd-core)
 *   - PR #154 (issue #4) — generator pattern precedent
 *   - PR #156 (issue #6) — validate.ts generator that #26 extends
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdMod = require('./phase-id.cjs');
import { phaseEntryRegExp } from './phase-entry-grammar.cjs';
const {
  OPTIONAL_PROJECT_CODE_PREFIX_SOURCE,
  // #2528 review: taken from the owner rather than derived here by
  // `replaceAll('A-Z', 'A-Za-z')` — that derivation silently no-ops (and narrows
  // this module to uppercase-only) the day phase-id.cts renders the class any
  // other way. See the constants' doc comment in phase-id.cts.
  CASE_FLEXIBLE_PROJECT_CODE_PREFIX_SOURCE,
  CASE_FLEXIBLE_PHASE_NUMBER_TOKEN_SOURCE,
  PHASE_CONTINUATION_SEGMENT_SOURCE,
  BRACKET_DIR_PREFIX_SRC,
  phaseHeadingPrefixSrcFor,
  PHASE_HEADING_BASELINE,
  extractPhaseToken,
  isSentinelPhaseId,
  // #612 / #3309 re-homing: `checkBracketCoherence` (below) moved into this
  // module when #3309 migrated `cmdValidateHealth` onto the rule table and
  // deleted every local helper it used to sit beside in `verify.cts`. These
  // four are the grammar owners it consumes, imported unchanged — nothing about
  // the check is widened by the relocation.
  BRACKET_ID_SRC,
  PHASE_NUMBER_TOKEN_SOURCE,
  // #2761 M3: canonical bracket milestone intro, re-homed here with
  // checkBracketCoherence when health diagnostics moved to the rule table.
  BRACKET_MILESTONE_INTRO_CAPTURING_SRC,
  foldBracketId,
} = phaseIdMod;
import { tokenizeHeadings } from './markdown-sectionizer.cjs';
import { blankFencedCode } from './markdown-table.cjs';

// ── Issue #26: regex constants (W005, W006-archived) ────────────────────────
// Matches legacy numeric dirs (01-setup), milestone-prefixed dirs (02-01-setup),
// deep dirs (02-04-01-deep), and project-code-prefixed variants (GSD-02-01-setup).
export const phaseDirNameRe = new RegExp(
  `^${OPTIONAL_PROJECT_CODE_PREFIX_SOURCE}\\d{2,}(?:-\\d+)*(?:\\.\\d+)*-[\\w-]+$`,
  'i',
);
// Extracts the full phase token from a directory name, including project-code and
// milestone prefixes plus multi-segment tokens like "02-01" from "02-01-setup"
// or "GSD-02-01" from "GSD-02-01-setup". The capture intentionally matches
// extractPhaseToken() exactly; health-validation consumers strip the project code
// only where their historical disk/roadmap comparison requires a numeric token.
// #2043: a *continuation* sub-phase segment must be zero-padded, so a
// single-digit slug word after a phase number (e.g. "46-6-rs-…", slug "6 Rs …") is
// NOT absorbed — it captures "46", not "46-6". #2232: the continuation width is
// exactly 2 (PHASE_CONTINUATION_SEGMENT_SOURCE), so a ≥3-digit slug word (a year:
// "14-2026-photos-…") is not absorbed either — it captures "14", not "14-2026".
// #2528: this regex stays the LITERAL reading of the name and does NOT try to
// re-classify an absorbed 2-digit continuation as a slug word — see the
// extractPhaseToken doc comment for why that is a resolution-layer job
// (matchPhaseDirs), not a tokenizer one. The two surfaces must agree, and they
// agree on the literal reading. The first component stays "\d+"
// (with the "[A-Z]?" suffix) so single-digit letter-suffixed phase ids ("1A") and
// milestone-prefixed single-digit sub-phases ("M1-2" → prefix "M1-" stripped, then
// "2") still match. The trailing boundary "(?:-|$)" (was "(?:-[a-z]|$)") lets a slug
// that starts with a digit terminate the token.
export const PHASE_TOKEN_FROM_DIR_RE = new RegExp(
  `^(${CASE_FLEXIBLE_PROJECT_CODE_PREFIX_SOURCE}` +
  `\\d+[A-Za-z]?(?:-${PHASE_CONTINUATION_SEGMENT_SOURCE}[A-Z]?)*(?:\\.\\d+)*)(?:-|$)`,
);
export const MILESTONE_ARCHIVE_DIR_RE = /^v\d+.*-phases$/i;

// ── #612: bracket phase-directory recognition (convention-gated) ────────────
// `{CODE}.{MM}-{PP}[.{SS}][-slug]`, built from the one bracket identity grammar.
//
// This lives BESIDE phaseDirNameRe / PHASE_TOKEN_FROM_DIR_RE rather than being
// folded into them. The `{CODE}.{MM}-` prefix is string-indistinguishable from
// the legacy letter-prefixed-decimal family this repo documents as "ambiguous
// with a padded bracket dir", and folding a bracket branch in changes those
// constants' answers on exactly that family: `P0.34-56-name` goes null -> "56",
// and phaseDirNameRe goes false -> true, silencing a W005 that fires today. A
// RegExp constant has nowhere to attach a convention gate, so the gate goes on
// the functions and the constants stay byte-identical for every consumer.
//
// The numeric run mirrors the EMIT grammar rather than accepting any digit run:
// CANONICAL_NUMERIC_RE (what toDir enforces) is digits-only with at most one
// sub-phase, so `GSD.02-12A-hotfix` and `GSD.02-05.03.07-x` are not bracket
// directories. Admitting them would make this recognizer disagree with
// extractPhaseToken, which the milestone-complete check resolves through — and
// then W006/W007 would resolve a directory that W021 simultaneously reported
// unstarted, inside one `validate health` run.
export const BRACKET_PHASE_DIR_RE = new RegExp(
  `^(?:${BRACKET_DIR_PREFIX_SRC})\\d+(?:\\.\\d+)?(?:-[\\w-]+)?$`,
  'i',
);

// The constants these functions wrap are consumed as `e.name.match(RE)`, which
// throws on a non-string. Coercing instead would invent a phase token out of a
// number (`42` -> `"42"`), so the contract is preserved rather than softened.
function assertDirName(value: unknown, fn: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${fn}: directory name must be a string, received ${typeof value}`);
  }
  return value;
}

/**
 * True when `dirName` is a recognizable phase directory under `convention`.
 * Under 'bracket' the `{CODE}.{MM}-{PP}` form is additionally accepted, so W005
 * stops reporting every bracket phase directory as malformed. Every other
 * convention value delegates to the unchanged `phaseDirNameRe`.
 */
export function isPhaseDirName(dirName: string, convention?: string | null): boolean {
  const name = assertDirName(dirName, 'isPhaseDirName');
  if (convention === 'bracket' && BRACKET_PHASE_DIR_RE.test(name)) return true;
  return phaseDirNameRe.test(name);
}

/**
 * Extract a phase token from a directory name under `convention`, or null when
 * the name is not a phase directory — the same contract as
 * `PHASE_TOKEN_FROM_DIR_RE.exec()[1]`.
 *
 * Under 'bracket' the SHAPE is recognized here and the TOKEN is delegated to the
 * canonical owner, so this and every other bracket directory reader resolve
 * identically by construction rather than by two regexes agreeing today.
 */
export function phaseTokenFromDir(dirName: string, convention?: string | null): string | null {
  const name = assertDirName(dirName, 'phaseTokenFromDir');
  if (convention === 'bracket' && BRACKET_PHASE_DIR_RE.test(name)) {
    return extractPhaseToken(name, 'bracket');
  }
  const legacy = name.match(PHASE_TOKEN_FROM_DIR_RE);
  return legacy ? legacy[1] : null;
}

// ── Issue #26: I001 canonicalization ────────────────────────────────────────
export function canonicalPlanStem(stem: string): string {
  // #2043: the plan component (after the phase number) must be zero-padded,
  // so a digit-leading slug word (e.g. "46-6-rs-…") is not mistaken
  // for a "46-6" phase/plan pair. #2232: exactly 2 digits, so a year-leading
  // slug ("14-2026-photos-…") is not mistaken for a "14-2026" pair either.
  const m = stem.match(
    new RegExp(
      `^(${CASE_FLEXIBLE_PHASE_NUMBER_TOKEN_SOURCE}-${PHASE_CONTINUATION_SEGMENT_SOURCE})` +
      `(?=[A-Z](?:-|$)|-|$)`,
    ),
  );
  return m ? m[1] : stem;
}

/** Result of buildRoadmapPhaseVariants. */
export interface RoadmapPhaseVariantsResult {
  roadmapPhases: Set<string>;
  roadmapPhaseVariants: Set<string>;
  /**
   * #612: tokens borne ONLY by sentinel-bracket headings (0.x backlog / 999.x
   * icebox). Populated only under the bracket convention; empty otherwise, so no
   * legacy caller changes behaviour. Surfaced rather than filtered in place
   * because roadmapPhases feeds both a membership check and a missing-directory
   * warning, and only the latter should ignore an icebox item.
   *
   * OCCURRENCE-AWARE, and that is the whole subtlety: roadmapPhases is a TOKEN
   * set, so `[GSD.999] 01` and `[GSD.02] 01` collapse to one entry. Keying
   * suppression on the token alone let an icebox heading silence a REAL phase
   * that happens to share its number — a false negative worse than the warning
   * it removed. A token is suppressed only when NO non-sentinel heading bears it.
   */
  sentinelPhases: Set<string>;
}

// ── Issue #6: phase variant helpers (W006/W007) ──────────────────────────────
export function phaseVariants(phase: string): Set<string> {
  const variants = new Set([phase]);
  const dotIdx = phase.indexOf('.');
  const head = dotIdx === -1 ? phase : phase.slice(0, dotIdx);
  const tail = dotIdx === -1 ? '' : phase.slice(dotIdx);

  // Milestone-prefixed IDs: M-NN or M-N-N. Add padding-normalized variant.
  // e.g. "2-01" → also "02-01"; "02-01" → also "2-01"
  const milestoneHeadMatch = head.match(/^(\d+)((?:-\d+)+)([A-Z]?)$/i);
  if (milestoneHeadMatch) {
    const major = milestoneHeadMatch[1];
    const subSegs = milestoneHeadMatch[2]; // e.g. "-01" or "-04-01"
    const letter = milestoneHeadMatch[3] || '';
    const paddedMajor = major.padStart(2, '0');
    const unpaddedMajor = String(parseInt(major, 10));
    // Pad/unpad sub-segments individually
    const paddedSubs = subSegs.slice(1).split('-').map(s => s.padStart(2, '0')).join('-');
    const unpaddedSubs = subSegs.slice(1).split('-').map(s => String(parseInt(s, 10))).join('-');
    variants.add(`${paddedMajor}-${paddedSubs}${letter}${tail}`);
    variants.add(`${unpaddedMajor}-${unpaddedSubs}${letter}${tail}`);
    variants.add(`${unpaddedMajor}-${paddedSubs}${letter}${tail}`);
    variants.add(`${paddedMajor}-${unpaddedSubs}${letter}${tail}`);
    return variants;
  }

  // Plain numeric/decimal IDs: "1", "01", "12A", "12.1"
  const headMatch = head.match(/^(\d+)([A-Z]?)$/i);
  if (!headMatch) return variants;
  const numericHead = headMatch[1];
  const letterSuffix = headMatch[2] || '';
  variants.add(`${String(parseInt(numericHead, 10))}${letterSuffix}${tail}`);
  variants.add(`${numericHead.padStart(2, '0')}${letterSuffix}${tail}`);
  return variants;
}

export function buildRoadmapPhaseVariants(roadmapContent: string, convention?: string | null): RoadmapPhaseVariantsResult {
  const roadmapPhases = new Set<string>();
  const roadmapPhaseVariants = new Set<string>();
  const sentinelOnly = new Set<string>();
  const realTokens = new Set<string>();
  // Matches both legacy numeric (Phase 1:), decimal (Phase 2.1:), milestone-prefixed (Phase 2-01:),
  // and bracket-prefixed (### [GSD] Phase 2-01:) headings.
  // #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag (literal mirror of OPTIONAL_PHASE_TAG_SOURCE).
  // #612: SELECTED by the resolved convention. This capture class is
  // letter-tolerant, which makes it the site where an ungated widening does the
  // most damage — `### [RFC.2119] 5:` enters roadmapPhases as a phantom and
  // becomes a W007 "in ROADMAP.md but no directory on disk" on a repo that never
  // opted in. A non-bracket repo compiles the base source unchanged.
  const capturing = convention === 'bracket';
  const g = capturing ? 1 : 0;
  // #5880: the headings come from the one tokenizer (real ATX headings, levels 2-4,
  // outside fences, at line start); a raw scan also read a heading quoted in a code
  // span, a blockquote or a sentence as a ROADMAP phase.
  const phasePattern = new RegExp(`^${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.ANY_BRACKET, convention, capturing)}([\\w][\\w.-]*)(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:`, 'i');
  for (const heading of tokenizeHeadings(roadmapContent)) {
    if (heading.level < 2 || heading.level > 4) continue;
    const m = phasePattern.exec(heading.text);
    if (!m) continue;
    const token = m[1 + g];
    const bracketId = g ? m[1] : undefined;
    if (bracketId && isSentinelPhaseId(`${bracketId}-${token}`, 'bracket')) sentinelOnly.add(token);
    else realTokens.add(token);
    roadmapPhases.add(token);
    for (const variant of phaseVariants(token)) roadmapPhaseVariants.add(variant);
  }
  // Also matches checklist-style entries (checked or unchecked):
  //   - [x] **Phase 01: name**   - [X] **Phase 2-01: name**   - [ ] **Phase 3: name**
  // This is a supported ROADMAP format (parallel to buildNotStartedPhaseVariants).
  // #612: CAPTURING, exactly as the sibling checklist scan in roadmap.cts does
  // and for the same stated reason — "the bracket id rides along so the sentinel
  // filter below is not blind to `- [ ] **[GSD.999] 01: Icebox**`". Left
  // un-capturing here, this scan called every checklist token REAL, and the
  // occurrence-aware un-suppression loop below then deleted the icebox token that
  // the HEADING scan had correctly marked sentinel — so `validate consistency`
  // warned that a bracket ICEBOX phase had no directory, in the house ROADMAP
  // shape (bold bullet index + detail headings) where the icebox appears as both.
  // `validate health` stayed silent on the same repo, so the two verbs disagreed
  // — the disagreement `sentinelPhases` exists to close.
  const checklistPattern = phaseEntryRegExp(`${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, convention, capturing)}([\\w][\\w.-]*)\\s*:`, 'gi');
  let cm: RegExpExecArray | null;
  const view = blankFencedCode(roadmapContent);
  while ((cm = checklistPattern.exec(view)) !== null) {
    const cBracketId = g ? cm[1] : undefined;
    const cToken = cm[1 + g];
    if (cBracketId && isSentinelPhaseId(`${cBracketId}-${cToken}`, 'bracket')) sentinelOnly.add(cToken);
    else realTokens.add(cToken);
    roadmapPhases.add(cToken);
    for (const variant of phaseVariants(cToken)) roadmapPhaseVariants.add(variant);
  }
  // A token borne by BOTH a sentinel and a real heading is not suppressed.
  for (const t of realTokens) sentinelOnly.delete(t);
  return { roadmapPhases, roadmapPhaseVariants, sentinelPhases: sentinelOnly };
}

export function buildNotStartedPhaseVariants(roadmapContent: string, convention?: string | null): Set<string> {
  const notStartedPhases = new Set<string>();
  // Also matches milestone-prefixed and bracket-prefixed checklist items.
  // Trailing class is `[:\s*]` — a SPACE terminates the token here, not only a
  // colon — so this site is the loosest of the three and the one where a
  // retro-granted bracket tolerance would suppress a live W006.
  const uncheckedPattern = phaseEntryRegExp(`${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, convention)}([\\w][\\w.-]*)[:\\s*]`, 'gi', { state: 'unchecked' });
  let um: RegExpExecArray | null;
  const view = blankFencedCode(roadmapContent);
  while ((um = uncheckedPattern.exec(view)) !== null) {
    for (const variant of phaseVariants(um[1])) notStartedPhases.add(variant);
  }
  return notStartedPhases;
}

export interface BracketIncoherence {
  kind: 'mismatch' | 'missing-bracket';
  phaseId: string;
  /** The milestone integer of the enclosing `## [CODE.MM] Name` section. */
  sectionMilestone: string;
  /** The milestone integer the phase heading itself carries (mismatch only). */
  phaseMilestone: string;
}

/**
 * Bracket-coherence check (#612). ADVISORY, and consumed ONLY under
 * `phase_id_convention === 'bracket'`. Two sub-checks, both surfaced as W021:
 *   (1) a phase whose in-bracket milestone differs from its enclosing section's;
 *   (2) a phase heading not in bracket form under a repo that opted into bracket.
 * Sentinel milestones are exempt — they have no real milestone to cohere with.
 *
 * Anchored to tokenizeHeadings(): the tokenizer strips fenced code blocks, so a
 * bracket heading inside a ```markdown example cannot raise a warning, and it
 * yields the heading LEVEL so section-vs-phase is structural rather than a
 * hash-counting regex.
 *
 * SCOPE RULES, all three load-bearing:
 *   - Only a genuine MILESTONE heading opens or closes a section. A `### Notes`
 *     is not a section boundary; treating any non-phase heading as one meant a
 *     single prose heading silently disabled both sub-checks for every phase
 *     after it.
 *   - A legacy `## v3.0` milestone heading CLOSES the bracket section, so a
 *     phase under it is out of scope rather than compared against — and reported
 *     against — a section it is not in.
 *   - An M-NN or letter-suffixed phase heading (`### Phase 2-01:`, `### Phase 12A:`)
 *     raises missing-bracket AND CONTINUES. Treating it as a section reset let a
 *     single M-NN heading — the exact mid-migration content this epic targets —
 *     silently disable the whole check.
 *
 * A bare `### 2026:` with no `Phase` label and no bracket is NOT a phase heading
 * and raises nothing; the previous rule flagged year and version headings as
 * phases needing migration.
 *
 * #3309 RE-HOMING NOTE: this function lived in `verify.cts` beside
 * `checkMilestonePrefixMismatches`, its legacy-convention sibling, and was
 * called inline from `cmdValidateHealth`'s W021 block. #3309 migrated
 * `cmdValidateHealth` onto the rule table and relocated
 * `checkMilestonePrefixMismatches`'s section walk into
 * `planning-snapshot.cts`'s `roadmapDeclaredPhases` builder. This check follows
 * its sibling: the body is byte-identical to the reviewed original, it moves
 * into this pure no-I/O module (the owner of the other three ROADMAP-content
 * scanners W006/W007 consume), `planning-snapshot.cts` calls it to produce the
 * `roadmapBracketIncoherences` field, and `RULE_W021`
 * (`health-diagnostic-rules/state-consistency.cts`) renders the messages. A
 * `Rule.check(snapshot)` may not read raw `.planning/` text (ADR-3180 §8.1
 * rule 2), so the read must happen in the snapshot layer either way.
 */
export function checkBracketCoherence(roadmapContent: string): BracketIncoherence[] {
  const incoherences: BracketIncoherence[] = [];
  // #3185: routed through the owner's predicate rather than reaching into its
  // exported `SENTINEL_RANGES` array. `n` is an already-parsed, safe,
  // non-negative milestone integer, so `String(n)` is a bare integer token and
  // `isSentinelPhaseId`'s convention-less leading-int rule reduces to exactly
  // `SENTINEL_RANGES.includes(n)` — same answer, one owner.
  const isSentinel = (n: number) => isSentinelPhaseId(String(n));
  const pad2 = (n: number) => (Number.isSafeInteger(n) ? String(n).padStart(2, '0') : 'unknown');

  // A bracket PHASE heading: `### [CODE.MM] 05:` or `### [CODE.MM] Phase 5:`.
  const bracketPhaseRe = new RegExp(`^\\[(${BRACKET_ID_SRC})\\][ \\t]*(?:Phase\\s+)?(${PHASE_NUMBER_TOKEN_SOURCE})\\s*:`, 'i');
  // A NON-bracket phase heading — requires the literal `Phase` label, so a bare
  // `2026:` year heading is not a phase. Token is the full phase-number grammar
  // so M-NN and letter-suffixed ids are RECOGNIZED (and flagged), not skipped.
  const legacyPhaseRe = new RegExp(`^Phase\\s+(${PHASE_NUMBER_TOKEN_SOURCE}|\\d+(?:-\\d+)+[A-Z]?(?:\\.\\d+)*)\\s*:`, 'i');
  // A bracket MILESTONE section heading.
  const bracketSectionRe = new RegExp(`^${BRACKET_MILESTONE_INTRO_CAPTURING_SRC}`, 'i');
  // A legacy milestone section heading (`## v2.0 — Name`).
  const legacyMilestoneRe = /^v\d+(?:\.\d+)*\b/i;

  let sectionMilestone: number | null = null;
  for (const heading of tokenizeHeadings(roadmapContent)) {
    const text = heading.text.trim();
    const bracketPhase = text.match(bracketPhaseRe);
    const legacyPhase = bracketPhase ? null : text.match(legacyPhaseRe);
    const isPhaseHeading = Boolean(bracketPhase || legacyPhase);

    if (!isPhaseHeading && heading.level <= 3) {
      const bracketSection = text.match(bracketSectionRe);
      if (bracketSection) {
        const mm = parseInt(bracketSection[1], 10);
        sectionMilestone = Number.isSafeInteger(mm) ? mm : null;
        continue;
      }
      // Only a MILESTONE heading closes the section. Any other heading (`### Notes`,
      // `## Backlog`) leaves the scope exactly as it was.
      if (legacyMilestoneRe.test(text.replace(/^\[[^\]]{0,200}\][ \t]*/, ''))) sectionMilestone = null;
      continue;
    }
    if (!isPhaseHeading) continue;
    if (sectionMilestone === null || isSentinel(sectionMilestone)) continue;

    if (bracketPhase) {
      const folded = foldBracketId(bracketPhase[1]);
      const dot = folded.lastIndexOf('.');
      const phaseMilestone = parseInt(folded.slice(dot + 1), 10);
      if (!Number.isSafeInteger(phaseMilestone) || isSentinel(phaseMilestone)) continue;
      if (phaseMilestone !== sectionMilestone) {
        incoherences.push({
          kind: 'mismatch',
          phaseId: bracketPhase[2],
          sectionMilestone: pad2(sectionMilestone),
          phaseMilestone: pad2(phaseMilestone),
        });
      }
      continue;
    }

    incoherences.push({
      kind: 'missing-bracket',
      phaseId: legacyPhase![1],
      sectionMilestone: pad2(sectionMilestone),
      phaseMilestone: pad2(sectionMilestone),
    });
  }
  return incoherences;
}

/**
 * Detect binary corruption (embedded NUL bytes) in a text artifact's bytes.
 *
 * #2701: the plan/summary/verification/state validators must FAIL LOUD on a
 * NUL-corrupted file instead of reporting `valid: true`. A NUL byte is the
 * unambiguous signal — UTF-8 text never contains 0x00 — and a file carrying one
 * is binary-classified by `file(1)`, then silently OMITTED from recursive /
 * binary-skipping search results (`rg -l`, `grep -rI`, exit 0), so the corruption
 * reads downstream as "file absent" rather than "file corrupt." The error message
 * names that consequence so the next investigator is not misdirected.
 *
 * This is a pure, opt-in check called explicitly by each validator at its own
 * entry point. It is deliberately NOT placed inside the shared `platformReadSync`
 * read primitive (which dozens of best-effort, tolerant reads flow through and
 * which must not start hard-failing on encoding). It does NOT strip, sanitize, or
 * repair the NUL bytes — corruption is a signal of an upstream authoring-tool bug
 * and must stay visible.
 *
 * @param buf   the file bytes (Buffer or string; a string is searched char-wise)
 * @param relPath  a path/label for the diagnostic message
 * @returns an error string when NUL is found, or `null` when the bytes are clean text
 */
export function textEncodingError(buf: Buffer | string, relPath: string): string | null {
  const nul = typeof buf === 'string' ? buf.indexOf('\0') : buf.indexOf(0x00);
  if (nul === -1) return null;
  return (
    `${relPath}: file contains NUL bytes (first at offset ${nul}). ` +
    'Artifact files must be UTF-8 text. A NUL-corrupted file is binary-classified ' +
    'and silently skipped by recursive / binary-skipping search tools (rg, grep -I), ' +
    'so downstream verification reports its contents as missing rather than corrupt.'
  );
}
