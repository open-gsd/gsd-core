/**
 * Roadmap Parser — ROADMAP.md parsing helpers
 *
 * ADR-857 rollout phase 2b: extracted from core.cts (issue #870).
 * Owns shipped-milestone slicing, current-milestone extraction,
 * milestone/phase lookups, and milestone-phase filtering.
 * Behaviour is preserved byte-for-behaviour from the prior location;
 * only the module boundary moved. The core.cjs re-export spine was retired
 * in epic #1267; callers import roadmap-parser helpers directly.
 *
 * Dependencies (leaf modules only — no loadConfig):
 *   - node:fs / node:path (stdlib)
 *   - ./phase-id.cjs        (phaseMarkdownRegexSource)
 *   - ./pattern.cjs         (escapeRegex — #3212 Phase 1 seam)
 *   - ./planning-workspace.cjs (planningDir)
 *   - ./shell-command-projection.cjs (platformReadSync)
 *   - ./markdown-sectionizer.cjs (tokenizeHeadings, stripTaggedBlocks, withSection, collectSection)
 *   - ./markdown-table.cjs (findTableWithColumns)
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { escapeRegex } from './pattern.cjs';
import { matchFenceDelimiter } from './markdown-sectionizer.cjs';
import { PHASE_ENTRY_BOLD_CLOSE_SRC, phaseEntryPrefixSrc, phaseEntryRegExp, phaseEntrySplitRegExp, stripInsertedMarker } from './phase-entry-grammar.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdModule = require('./phase-id.cjs');
const {
  phaseMarkdownRegexSource,
  stripProjectCodePrefix,
  OPTIONAL_PHASE_TAG_SOURCE,
  // #2121: roadmapPhaseLookupSources now lives in phase-id.cjs (single owner of
  // the lookup-source ordering); imported here rather than defined locally.
  roadmapPhaseLookupSources,
  extractPhaseToken,
  isSentinelPhaseId,
  // #3641: the single-owner heading-intro and digit-token grammar sources —
  // see BRACKET_PHASE_ENTRY_HEADING_RE below.
  PHASE_HEADING_PREFIX_SRC,
  PHASE_NUMBER_TOKEN_SOURCE,
  phaseHeadingPrefixSrcFor,
  PHASE_HEADING_BASELINE,
  // #612: the disk-side milestone filter resolves bracket directories through
  // the owner's gated helpers rather than spelling the grammar a second time.
  phaseTokenMatches,
  // #2761 B1: the version-less bracket milestone boundary (computeSectionEnd /
  // preambleCutoff, below) is built from this single-owner source rather than a
  // re-typed bracket-id literal.
  BRACKET_ID_SRC,
  // #2761 M3: the PINNED bracket milestone intro, owning the pad2 spelling rule
  // as well as the grammar — consumed by the bracket-fallback selector below,
  // which re-typed the project-code class and restated the padding rule.
  bracketMilestoneIntroSrcFor,
  // #2761 B1 (round-2 fix): fold-before-identity for the SAME-MILESTONE
  // continuation check in isBracketMilestoneBoundary, below — the branch's own
  // convention (matches bracketQualifiedKey/isSentinelPhaseId).
  foldBracketId,
} = phaseIdModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, resolvePhaseIdConvention } = planningWorkspace;
import { platformReadSync } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatterMod = require('./frontmatter.cjs');
const { rawFrontmatterMapping, isYamlNullScalar } = frontmatterMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import unusableInputMod = require('./unusable-input.cjs');
const { UNUSABLE_REASON, warnUnusableInput } = unusableInputMod;
import { tokenizeHeadings, stripTaggedBlocks, withSection, stripFencedCode, scanFencedBlocks, scanInlineCodeSpans } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { isDelimiterRow, splitTableRow } from './markdown-table.cjs';
import { findProgressSection, locateRoadmapProgress, milestoneCellRelation, milestoneProgressSection, progressSections } from './roadmap-progress.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { SCOPE } = planningScopeMod;
type Scope = planningScopeMod.Scope;

// ─── Roadmap milestone scoping ───────────────────────────────────────────────

/**
 * Markers that classify a MILESTONE HEADING (or `<summary>`) as closed/shipped
 * versus still active. Hoisted to module scope in #2562 — three call sites
 * (`extractCurrentMilestone`, `currentMilestoneRawRanges`,
 * `isMilestoneShippedInRoadmap`) previously kept byte-identical copies.
 */
const CLOSED_STATUS_WORD_SOURCE = '\\b(?:CLOSED|ARCHIVED|ABANDONED|SHIPPED|FAILED)\\b';
const CLOSED_STATUS_MARK_SOURCE = '\u{2705}|\u{1f5c4}';
// Same source, same flags as the pre-#5726 literal: no `u`, so `i` keeps ASCII-only folding.
const MILESTONE_CLOSED_MARKER_PATTERN = new RegExp(`${CLOSED_STATUS_WORD_SOURCE}|${CLOSED_STATUS_MARK_SOURCE}`, 'i');
const MILESTONE_ACTIVE_MARKER_PATTERN = /\b(?:STARTED|ACTIVE|WIP)\b|in\s+progress|🚧|🔄/i;
const CLOSED_STATUS_WORD_RE = new RegExp(CLOSED_STATUS_WORD_SOURCE, 'i');
const CLOSED_STATUS_MARK_RE = new RegExp(CLOSED_STATUS_MARK_SOURCE, 'u');

/**
 * THE closed-milestone predicate (#5726, ADR-3180): selection, masking, the
 * archive strip and the shipped refusal all call this one function. It is the
 * pre-#5726 rule, a closed marker and no active marker, with ONE exception: a
 * check mark that appears only inside a parenthetical naming another version
 * (`Next (after v2.0 prep` + check mark + `)`) does not close the heading. A
 * status word counts anywhere, including inside a version parenthetical
 * (`(shipped, replaces v0.9)`).
 */
function isClosedMilestoneHeading(headingText: string): boolean {
  if (!MILESTONE_CLOSED_MARKER_PATTERN.test(headingText) || MILESTONE_ACTIVE_MARKER_PATTERN.test(headingText)) return false;
  return CLOSED_STATUS_WORD_RE.test(headingText) || hasClosedStatusMark(headingText);
}

/**
 * Does a check mark close the heading? One linear pass splits the heading into
 * its top-level text and its top-level parentheticals. A parenthetical is exempt
 * only when the heading's own version (text before the first parenthetical)
 * exists and every version the parenthetical names is unrelated to it; versions
 * are normalized by one helper (case-insensitive, dotted segments, suffix dropped,
 * a dotted prefix counts as the same). An unbalanced or nested parenthesis, a
 * missing own version or a version after the group disables the exemption, so such
 * a heading reads exactly as before #5726.
 */
function hasClosedStatusMark(headingText: string): boolean {
  let depth = 0;
  let start = 0;
  let outside = '';
  let ownText = '';
  const groups: string[] = [];
  for (let i = 0; i < headingText.length; i++) {
    const ch = headingText[i];
    if (ch === '(') {
      depth += 1;
      if (depth > 1) return CLOSED_STATUS_MARK_RE.test(headingText);
      if (groups.length === 0) ownText = outside;
      start = i + 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return CLOSED_STATUS_MARK_RE.test(headingText);
      if (depth === 0) groups.push(headingText.slice(start, i));
    } else if (depth === 0) {
      outside += ch;
    }
  }
  if (depth !== 0) return CLOSED_STATUS_MARK_RE.test(headingText);
  if (CLOSED_STATUS_MARK_RE.test(outside)) return true;
  const own = versionSegments(ownText);
  return groups.some((group) => {
    if (!CLOSED_STATUS_MARK_RE.test(group)) return false;
    const named = versionsIn(group);
    // Fail closed: exempt only when the heading's own version precedes the group, the
    // group names a version, and every version it names is unrelated to the own one.
    return own === null || named.length === 0 || named.some((v) => versionsRelated(own, v));
  });
}

const HEADING_VERSION_RE = /\bv\d+(?:\.\d+)*/gi;

/** `v` + digits + dotted segments, lowercased as numbers; any suffix (`-beta`, `.rc`) is dropped. */
function versionsIn(text: string): number[][] {
  return (text.match(HEADING_VERSION_RE) ?? []).map((v) => v.slice(1).split('.').map(Number));
}

function versionSegments(text: string): number[] | null {
  return versionsIn(text)[0] ?? null;
}

/** Equal, or one a dotted-segment prefix of the other (`v2` / `v2.0` / `v2.0.1`). */
function versionsRelated(a: readonly number[], b: readonly number[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Is this `<details>` block a CLOSED milestone? One test for the read-side strip
 * and the write-side mask. The `<summary>` is read with inline tags removed
 * (`<b>v1.0</b> ✅`); a milestone-shaped summary (version token or "milestone")
 * that says "Complete(d)" counts too. No `<summary>` means not closed.
 */
function isClosedMilestoneBlock(block: string): boolean {
  const summary = block.match(/<summary[^>]*>([\s\S]{0,1000}?)<\/summary>/i);
  if (!summary) return false;
  const text = summary[1].replace(/<[^>]{0,200}>/g, '');
  return isClosedMilestoneHeading(text)
    || (/\bcomplete(?:d)?\b/i.test(text) && /\bv\d+(?:\.\d+)*\b|\bmilestone\b/i.test(text)
      && !MILESTONE_ACTIVE_MARKER_PATTERN.test(text));
}

/**
 * Strip shipped milestone content wrapped in <details> blocks.
 */
function stripShippedMilestones(content: string): string {
  return stripTaggedBlocks(content, 'details');
}

/**
 * #5543: hide every CLOSED-milestone `<details>` block (`<details>` opener, a
 * `<summary>` that `isClosedMilestoneHeading` reads as shipped/archived, the
 * #3982 test) behind a placeholder comment; `restore` puts them back
 * byte-for-byte, or returns null when `edited` lost or duplicated a placeholder.
 * For writers whose first `### Phase N:` in document order must never sit in a
 * shipped block. Other `<details>` (notes, a phase wrapper, an active
 * milestone's collapsed block) stay visible, so a roadmap with no archived
 * milestone is edited as before. Blocks are matched by depth, so a notes
 * `<details>` nested inside a shipped one stays inside it (the flat
 * `taggedBlockPattern` closes at the inner `</details>`). An unmatched
 * opener (prose, a fence) wraps nothing, so a later shipped block is still
 * masked. Fences are not parsed, as in every ROADMAP `<details>` reader here.
 */
function maskShippedBlocks(content: string): { masked: string; restore: (edited: string) => string | null } {
  const blocks: string[] = [];
  let nonce = 0;
  while (content.includes(`<!-- gsd-masked-shipped-${nonce}-`)) nonce += 1;
  const placeholder = (i: number): string => `<!-- gsd-masked-shipped-${nonce}-${i} -->`;
  const tags = /<details(?:\s[^>]{0,1000})?>|<\/details>/gi;
  // Matched pairs by stack; an unmatched opener (prose, a fence) never closes, so it
  // wraps nothing and a later block is still found. `outer` keeps only the pairs not
  // nested in another matched pair.
  const open: number[] = [];
  const outer: Array<[number, number]> = [];
  for (let m = tags.exec(content); m !== null; m = tags.exec(content)) {
    if (m[0][1] !== '/') open.push(m.index);
    else if (open.length > 0) {
      const start = open.pop()!;
      while (outer.length > 0 && outer[outer.length - 1][0] >= start) outer.pop();
      outer.push([start, m.index + m[0].length]);
    }
  }
  let masked = '';
  let copied = 0;
  for (const [start, end] of outer) {
    const block = content.slice(start, end);
    if (block.startsWith('<details>') && isClosedMilestoneBlock(block)) {
      masked += content.slice(copied, start) + placeholder(blocks.length);
      blocks.push(block);
      copied = end;
    }
  }
  masked += content.slice(copied);
  return {
    masked,
    restore(edited) {
      let restored = edited;
      for (let i = 0; i < blocks.length; i++) {
        const marker = placeholder(i);
        const at = restored.indexOf(marker);
        if (at === -1 || restored.indexOf(marker, at + marker.length) !== -1) return null;
        restored = restored.slice(0, at) + blocks[i] + restored.slice(at + marker.length);
      }
      return restored;
    },
  };
}

function editOutsideShippedBlocks(content: string, edit: (outside: string) => string): string {
  const { masked, restore } = maskShippedBlocks(content);
  const edited = edit(masked);
  return (typeof edited === 'string' ? restore(edited) : null) ?? content;
}

/**
 * #3982: strip only <details> blocks whose <summary> marks a CLOSED milestone
 * (ARCHIVED/SHIPPED/✅/… without an active marker) — the narrow form of
 * stripShippedMilestones the current-milestone window needs. A blanket strip
 * would delete the ACTIVE milestone's own collapsed blocks (#1341) and
 * reproduce the phase_count: 0 class of #557/#2947.
 */
function stripClosedMilestoneDetails(content: string): string {
  return content.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, (block) => (isClosedMilestoneBlock(block) ? '' : block));
}

/**
 * Classify a complete `<details>` block through isClosedMilestoneBlock, the one rule shared with
 * stripClosedMilestoneDetails and the write-side shipped-block mask. Destructive consumers share this predicate so
 * an active collapsed phase list is never reclassified as shipped history.
 */
function isClosedMilestoneDetails(block: string): boolean {
  return isClosedMilestoneBlock(block);
}

/**
 * #2562: is the milestone `version` marked SHIPPED by the ROADMAP itself?
 *
 * Scoped deliberately narrowly, because a false positive here reproduces the
 * exact symptom #2562 reports ("milestone complete" while phases are unstarted):
 *
 * - Only a MILESTONE HEADING (`^#{1,3}` that is not a `Phase N:` heading) or a
 *   `<summary>` line can carry the signal. A bullet or checklist item that
 *   merely NAMES the version (`- [x] 03-01: ship the v2.0 login endpoint ✅`)
 *   is prose about a phase, not a milestone verdict, and is ignored.
 * - The version token is boundary-matched with `(?![\w.-])` (mirrors the #730
 *   sub-milestone boundary at `extractCurrentMilestone`), so `v2.0` does not
 *   match inside `v2.0.1` — `\b` alone would, since `.` is a non-word char.
 * - Shipped/active classification reuses the same marker patterns the milestone
 *   sectioniser uses, so an in-progress marker on the line always wins.
 *
 * Both patterns are anchored and use only complementary character classes
 * (`[^\n]`, `[^<]`, `[^>]`) with no overlapping alternation, so matching stays
 * linear in the ROADMAP's length — an untrusted ROADMAP cannot drive backtracking.
 */
function isMilestoneShippedInRoadmap(content: string, version: string): boolean {
  const boundedVersion = `${escapeRegex(version)}(?![\\w.-])`;
  const candidates = [
    // A milestone heading: `## v2.0 Launch — ✅ SHIPPED`.
    new RegExp(`^#{1,3}[^\\S\\n]+(?!Phase\\s+\\S)[^\\n]*${boundedVersion}[^\\n]*$`, 'gmi'),
    // A collapsed shipped block's own summary: `<summary>✅ v2.0 … SHIPPED</summary>`.
    new RegExp(`<summary[^>]*>[^<]*${boundedVersion}[^<]*<\\/summary>`, 'gi'),
  ];
  for (const pattern of candidates) {
    for (const match of content.matchAll(pattern)) {
      if (isClosedMilestoneHeading(match[0])) return true;
    }
  }
  return false;
}

/**
 * #5726: `content` with every fenced code block and HTML comment blanked to
 * spaces, so offsets and line structure are unchanged but no heading inside a
 * fence or comment can be located. `\n` stays at its index; every other
 * character (`\r` included) becomes a space; no `<!--` appears that the input
 * did not have at that index.
 *
 * ONE linear scan in document order; the construct that starts first wins:
 *
 * - At a line start, a fence opener (the `matchFenceDelimiter` grammar: 0-3 spaces
 *   of indent, 3+ backticks or tildes, a backtick opener's info string holds no
 *   backtick) blanks through its matching closer line (same character, at least
 *   the opener's length, nothing but whitespace after), or to EOF when none
 *   exists. A `<!--` inside a fence opens nothing.
 * - Otherwise the next `<!--` at `p` opens a comment, and its `-->` is searched
 *   from `p + 2`, so `<!-->` and `<!--->` are complete comments (CommonMark
 *   0.31). With a closer, `p .. closer + 3` is blanked and may span lines; a
 *   fence line inside it is part of the comment.
 * - With no closer anywhere after it: if the `<!--` opens its line (0-3 spaces
 *   before it, CommonMark HTML block type 2) everything to EOF is blanked; if
 *   it is mid-line nothing is hidden and the scan resumes after `p + 4`.
 *
 * Each of the next `<!--`, `-->` and `\n` is searched through a cached finder
 * (the scan position only moves forward, so a hit at or past the position is
 * still the next hit, and a miss stays a miss), keeping the whole pass linear.
 */
function blankFencesAndComments(content: string): string {
  const n = content.length;
  const finder = (needle: string): ((from: number) => number) => {
    let hit = -2;
    return (from) => {
      if (hit === -1) return -1;
      if (hit < from) hit = content.indexOf(needle, from);
      return hit;
    };
  };
  const nextOpen = finder('<!--');
  const nextClose = finder('-->');
  const nextNewline = finder('\n');
  const fenceOn = (from: number, to: number): ReturnType<typeof matchFenceDelimiter> =>
    matchFenceDelimiter(content.slice(from, to));
  const lineEnd = (from: number): number => {
    const nl = nextNewline(from);
    return nl === -1 ? n : nl;
  };

  const pieces: string[] = [];
  let at = 0;
  const hide = (from: number, to: number): void => {
    pieces.push(content.slice(at, from), content.slice(from, to).replace(/[^\n]/g, ' '));
    at = to;
  };

  let pos = 0;
  let lineStart = 0;
  let atLineStart = true;
  while (pos < n) {
    const le = lineEnd(pos);
    if (atLineStart) {
      const opener = fenceOn(pos, le);
      if (opener !== null && opener.canOpen) {
        let closeEnd = n;
        for (let ls = le + 1; ls < n; ) {
          const e = lineEnd(ls);
          const m = fenceOn(ls, e);
          if (m !== null && m.closes(opener)) {
            closeEnd = e;
            break;
          }
          ls = e + 1;
        }
        hide(pos, closeEnd);
        pos = closeEnd + 1;
        lineStart = pos;
        continue;
      }
    }
    const p = nextOpen(pos);
    if (p === -1 || p >= le) {
      pos = le + 1;
      lineStart = pos;
      atLineStart = true;
      continue;
    }
    const close = nextClose(p + 2);
    if (close !== -1) {
      const end = close + 3;
      hide(p, end);
      if (le < end) lineStart = content.lastIndexOf('\n', end - 1) + 1;
      pos = end;
      atLineStart = false;
      continue;
    }
    if (p - lineStart <= 3 && /^ *$/.test(content.slice(lineStart, p))) {
      hide(p, n);
      return pieces.join('');
    }
    pos = p + 4;
    atLineStart = false;
  }
  pieces.push(content.slice(at));
  return pieces.join('');
}

/**
 * #5726: is the milestone window `extractCurrentMilestoneScoped` selected for
 * `version` a SHIPPED one? Decided on the heading the owner selects
 * (`selectActiveMilestoneHeading`: the first non-closed match, else the first),
 * located in fence- and comment-blanked content so an example inside a fence or
 * comment cannot stand in for the real heading.
 */
function selectedMilestoneHeadingShipped(
  content: string,
  version: string,
  phaseIdConvention: string | null,
): boolean {
  const visible = blankFencesAndComments(content);
  let matches = locateMilestoneHeadings(visible, version);
  if (matches.length === 0) matches = bracketFallbackHeadingMatches(visible, version, phaseIdConvention);
  if (matches.length === 0) return false;
  return isClosedMilestoneHeading(selectActiveMilestoneHeading(visible, version, matches)[1]);
}

/**
 * #5726: is the `<summary>` the archive-span window was cut from a shipped one?
 * Read from fence- and comment-blanked content, tags removed.
 */
function archiveSummaryShipped(summaryInner: string): boolean {
  return isClosedMilestoneHeading(summaryInner.replace(/<[^>]{0,200}>/g, ''));
}

// #2761 B1: matches a bracket MILESTONE heading's intro (`[GSD.02]`) at the
// START of a heading's text, capturing the bracket id in group 1. Shared by
// isBracketMilestoneBoundary below — the ONE recognizer for "is this heading
// bracket-shaped", so computeSectionEnd and the preambleCutoff scan cannot
// independently drift on what counts as bracket-shaped (the drift that
// produced Blocker 3 in the round-2 review).
const BRACKET_HEADING_INTRO_RE = new RegExp(`^\\[(${BRACKET_ID_SRC})\\]`, 'i');

// #2761 B2 (round-2 fix, Blocker 2): ADR-612 Decision 1's own discriminator
// (docs/adr/612-bracket-phase-id-convention.md:56) — "a phase heading is a
// bracket followed by a digit-then-colon (`[GSD.02] 05:`); a milestone
// heading is a bracket followed by a name" — is CONTENT, not heading level.
// The prior `h.level <= 2` level cap broke on a level-3 bracket milestone
// heading (`### [GSD.02] Foundation`): its own level-3 phase children
// (`#### [GSD.02] 01: One`) never reached this check at all (excluded
// upstream by the `h.level > level` sibling-depth filter), but a level-3
// SIBLING milestone heading (`### [GSD.03] Later`) was ALSO excluded by the
// level cap, so the section ran to EOF instead of stopping there — trek-e's
// original #612 defect, reopened on any milestone heading below level 2.
//
// Built by interpolating phase-id.cts's single-owner
// phaseHeadingPrefixSrcFor (the SAME intro grammar getMilestonePhaseFilter's
// heading counter and extractRetiredPhaseNumbers already compile) plus the
// digit + optional-tag + colon tail every phase-heading counter in this file
// already spells (mirrors the `([\w][\w.-]*)(?:\s*\([^)\n]{0,200}\))?\s*:`
// shape at :nnn below) — not a re-typed grammar. Covers the dotted sub-phase
// heading form too (`[GSD.02] 05.03:`) via the same `[\w][\w.-]*` token,
// which admits an embedded `.`.
const BRACKET_PHASE_TAIL_RE = new RegExp(
  `^${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.ANY_BRACKET, 'bracket', false)}[\\w][\\w.-]*(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:`,
  'i',
);

/**
 * #2761 B1/B2 (round-2 fixes): is `headingText` (hashes STRIPPED — the
 * `tokenizeHeadings` `HeadingToken.text` shape, and the shape the
 * preambleCutoff scan below is made to match) a BRACKET MILESTONE boundary —
 * as opposed to (a) a bracket PHASE heading (at any level, including the
 * dotted sub-phase form), which must never terminate a milestone's own
 * section, or (b) a heading that names the SAME milestone already selected,
 * which is a CONTINUATION of the current milestone's own section (a
 * version-less split like `## [GSD.02] Foundation (Phase Details)`), not the
 * boundary to a DIFFERENT one?
 *
 * `level` is the CANDIDATE heading's own depth (`h.level`), capped at 3 — a
 * depth-SANITY ceiling, not a phase/milestone discriminator (that job is
 * BRACKET_PHASE_TAIL_RE, below). The cap mirrors the bracket-fallback
 * selector's own `#{1,3}` ceiling (this file's SELECTION branch above) and
 * `isMilestoneBounded`'s (`state.cts`) — a bracket-shaped heading deeper than
 * either of those will ever select as a CURRENT milestone is outside the
 * shape this function needs to discriminate at all.
 *
 * `selectedBracketId` is the SELECTED milestone's own bracket id, already
 * case-folded by the caller — `null` when scoping is not bracket-gated, the
 * selected heading is not itself bracket-shaped, or (preambleCutoff) the
 * same-milestone check does not apply at this call site (see its own comment
 * there) — in which case the same-milestone check below simply never fires.
 */
function isBracketMilestoneBoundary(headingText: string, level: number, selectedBracketId: string | null): boolean {
  if (level > 3) return false;
  const introMatch = BRACKET_HEADING_INTRO_RE.exec(headingText);
  if (!introMatch) return false;
  // #2761 B2: a bracket PHASE heading (`[GSD.02] 05:`, or the dotted
  // sub-phase form `[GSD.02] 05.03:`) is never a milestone boundary,
  // regardless of level.
  if (BRACKET_PHASE_TAIL_RE.test(headingText)) return false;
  // #2761 B1: fold-before-identity — this branch's own convention
  // (bracketQualifiedKey / isSentinelPhaseId apply the same rule).
  if (selectedBracketId && foldBracketId(introMatch[1]) === selectedBracketId) return false;
  return true;
}

/**
 * #2761 B1 (round-3 fix, Blocker 1 case D; hardened post-round-3; round-4
 * fix: requires a same-id PHASE child, not merely a same-id child): does
 * `headings[index]`'s SUBTREE — every heading strictly deeper than it, up to
 * (not including) the next heading at or above its own level — contain a
 * bracket-shaped, PHASE-TAIL-shaped heading with the SAME id as
 * `headings[index]`'s own?
 *
 * Used ONLY at the preambleCutoff scan below, to distinguish a genuine prior
 * or later sibling milestone — whose subtree contains a real phase heading
 * carrying its bracket id (`## [GSD.01] Setup` / `### [GSD.01] 01: …`)
 * — from an unrelated bracket-shaped PROSE heading sitting above the current
 * milestone's own content. Same-id-ness alone is insufficient: round-4 F1's
 * `[ADR.612] Heading convention` owns `[ADR.612] Examples`, but that child is
 * milestone-shaped, not a digit-colon phase. Reuse `BRACKET_PHASE_TAIL_RE`
 * for the phase-vs-milestone distinction instead of re-deriving it.
 *
 * Scan the whole subtree, not just the immediate child: a genuine milestone
 * may open with `### Notes` before its first matching-id phase. Stopping at
 * that first non-match leaked the prior milestone's qualified phase into the
 * current filter (3/2/67 instead of 2/1/50 in rv2-amend1).
 *
 * A subtree that closes with no same-id phase hit — including a childless
 * heading or one with only milestone-shaped same-id children — degrades to
 * not-a-boundary. That is deliberately over-inclusive: the unmatched text
 * remains in the preamble rather than silently discarding current content.
 *
 * `headings` is the same fence-aware token list the caller iterates; `index`
 * is the candidate's own position in it.
 */
function bracketHeadingHasMatchingChild(headings: readonly HeadingToken[], index: number): boolean {
  const candidate = headings[index];
  const ownMatch = BRACKET_HEADING_INTRO_RE.exec(candidate.text);
  if (!ownMatch) return false;
  const ownId = foldBracketId(ownMatch[1]);
  for (let i = index + 1; i < headings.length; i++) {
    const next = headings[i];
    if (next.level <= candidate.level) return false;
    const childMatch = BRACKET_HEADING_INTRO_RE.exec(next.text);
    // #2761 round-4: a same-id child is not enough — it must also be a PHASE
    // (BRACKET_PHASE_TAIL_RE), or an unrelated PROSE heading whose own
    // sub-heading merely happens to share its bracket id (F1: [ADR.612]
    // Heading convention / [ADR.612] Examples) satisfies this rule.
    if (childMatch && foldBracketId(childMatch[1]) === ownId && BRACKET_PHASE_TAIL_RE.test(next.text)) return true;
    // Not a same-id PHASE match — keep scanning DEEPER into the subtree
    // instead of giving up on this one heading; only a same-or-shallower
    // heading (above) actually closes the subtree.
  }
  return false;
}

/**
 * #3184 (epic #3180 Phase 2): the sole owner of "where does this milestone
 * heading's section end". Lifted from `currentMilestoneRawRanges`'s prior
 * inline copy — the only one of three byte-identical copies that carried a
 * "keep in sync" comment (evidence the risk was known, not controlled).
 * `extractCurrentMilestoneScoped`, `currentMilestoneRawRanges`, and
 * `getMilestonePhaseFilter`'s versionOverride branch all call this instead of
 * re-deriving it.
 */
function computeMilestoneSectionEnd(
  content: string,
  headingText: string,
  headingStart: number,
  additionalBoundary?: (heading: HeadingToken) => boolean,
  headingTokens?: readonly HeadingToken[],
): number {
  const level = (headingText.match(/^(#{1,3})\s/) ?? ['', '#'])[1].length;
  const afterHeading = headingStart + headingText.length;
  // Use tokenizeHeadings (fence-aware, offsets into original content) to find
  // the next stop boundary without re-implementing fence detection. T4 seam migration.
  const headings = headingTokens ?? tokenizeHeadings(content);
  for (const h of headings) {
    if (h.offset <= headingStart) continue;
    if (h.offset < afterHeading) continue;
    if (h.level > level) continue;
    // Mirrors old stopPattern: level-bounded, not a Phase heading, milestone marker
    if (/^Phase\s+\S/i.test(h.text)) continue;
    if (MILESTONE_LEADING_VERSION_RE.test(h.text) || /✅|📋|🚧/.test(h.text)) return h.offset;
    if (additionalBoundary?.(h)) return h.offset;
  }
  return content.length;
}

/**
 * #3216 (epic #3180 §7.2 Scope amendment): the version-AGNOSTIC sibling of
 * `locateMilestoneHeadings` — enumerates EVERY milestone heading in document
 * order, carrying its own version token, curated name, and shipped/closed
 * status. Consolidates the THIRD independent re-derivation the widened guard
 * found at `roadmap.cts:454` (`cmdRoadmapAnalyze`'s inline
 * `/##\s*(.*v(\d+(?:\.\d+)+)[^(\n]*)/gi`), which truncated names at a
 * parenthetical and had no phase-heading exclusion.
 *
 * `MILESTONE_HEADING_LINE_SOURCE` immediately below is the ONE textual
 * expression of the grammar `^#{1,3}\s+(?!Phase\s+\S)` in this file;
 * `locateMilestoneHeadings` builds its own pattern from the SAME constant
 * instead of re-typing the pattern text, so it is a version-FILTERED VIEW
 * over this function's grammar, never a second expression of it.
 *
 * Name extraction follows the pinned rule (ADR-3180 §7.2 amendment, "Name
 * extraction — pinned rule" via `extractMilestoneHeadingName`): strip
 * everything through the heading's OWN version token — not necessarily one a
 * caller is separately asking about — then ONE leading delimiter and
 * surrounding whitespace via the shared `stripLeadingDelimiter`. `(` is an
 * ordinary name character and is never a terminator (#3171). `getMilestoneInfo`
 * shares this same extraction so the parenthetical rule has exactly one
 * implementation.
 */
function listMilestoneHeadings(content: string): Array<{ heading: string; version: string; name: string | null; closed: boolean }> {
  const pattern = new RegExp(MILESTONE_HEADING_LINE_SOURCE, 'gmi');
  const out: Array<{ heading: string; version: string; name: string | null; closed: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(content)) !== null) {
    // #3216 review (Finding 4): the shared grammar's `[^\n]*` captures a
    // trailing `\r` on a CRLF-encoded ROADMAP (the inline `cmdRoadmapAnalyze`
    // regex this replaced called `.trim()`; this did not). `.trim()` here
    // matches that prior behavior. `version` (digits/dots/letters only, via
    // `extractMilestoneHeadingName`'s regex) and `name` (already run through
    // `stripLeadingDelimiter`, which ends in `.trim()`) cannot carry a
    // trailing `\r`, so only `heading` needs the fix.
    //
    // `heading` carries the heading text WITHOUT the leading `#{1,3}` run and
    // its following whitespace — matching the inline `cmdRoadmapAnalyze`
    // regex this function replaced (`/##\s*(.*v(\d+(?:\.\d+)+)[^(\n]*)/gi`,
    // whose capture group 1 begins AFTER `##\s*`). `locateMilestoneHeadings`
    // legitimately returns a DIFFERENT representation (`m[1]`, `#`s included)
    // — the two owners agree on WHICH milestone headings are selected, not on
    // raw heading text.
    const heading = m[0].replace(/^#{1,3}\s+/, '').trim();
    // #6149: a heading that only MENTIONS a version is not a milestone heading.
    if (!MILESTONE_LEADING_VERSION_RE.test(heading)) continue;
    const extracted = extractMilestoneHeadingName(heading);
    if (extracted === null) continue; // no version token on this heading — not a milestone heading
    out.push({
      heading,
      version: extracted.version,
      name: extracted.name,
      closed: isClosedMilestoneHeading(heading),
    });
  }
  return out;
}

// #3216: the ONE textual expression of "level-bounded (h1-h3), phase-excluded
// heading line" in this file. `listMilestoneHeadings` and
// `locateMilestoneHeadings` both build their pattern from this constant
// rather than typing `^#{1,3}\s+(?!Phase\s+\S)` a second time — the exact
// duplication class ADR-3180 §7.2's widened guard exists to catch.
const MILESTONE_HEADING_LINE_SOURCE = '^#{1,3}\\s+(?!Phase\\s+\\S)[^\\n]*';

// #6149: the ONE rule for "this heading is a milestone's heading": its version token LEADS the heading text. Before the
// token only a status emoji (✅ 📋 🚧), bold markers, the word `Roadmap` (`## Roadmap v2.0: Name`), a Milestone label (`Milestone
// v1.0`, `Current Milestone: v3.0`, `Milestone 1: First Milestone v1.0`) and an ADR-612 bracket id (`[GSD.02] v2.0: …`)
// may stand, so `## Carried forward to v0.5.0 (inputs, not phases)` mentions a version without being that milestone's
// heading. Selection (`locateMilestoneHeadings`), enumeration (`listMilestoneHeadings`), section detection
// (`MILESTONE_HEADING_SIGNAL_PATTERN`, `milestoneSections`), the section end (`computeMilestoneSectionEnd`) and the window
// classifiers (`hasVersionedMilestones`, the preamble and earliest-milestone cutoffs) all read it, so they cannot disagree.
const MILESTONE_LEADING_FILLER = '(?:[\\s✅📋🚧*]|Roadmap\\b|\\[[^\\]\\n]{0,64}\\])*';
// At most ONE bounded Milestone label (never a repeated group: a repeated label would be ambiguous and backtrack badly).
const MILESTONE_LEADING_PREFIX = `${MILESTONE_LEADING_FILLER}(?:[\\w :'-]{0,60}?Milestone\\b(?:\\s+\\d+)?:?${MILESTONE_LEADING_FILLER})?`;
const MILESTONE_LEADING_VERSION_RE = new RegExp(`^${MILESTONE_LEADING_PREFIX}v\\d+\\.\\d+`, 'i');

/**
 * #4304: classify one level-1..3 heading through the same milestone grammar
 * the window locator owns. Phase headings are excluded first through the
 * reader's own legacy/bracket discriminators, regardless of words or markers
 * in their titles; `Failed Payment Recovery` and `Done ✅` remain phase
 * titles, never milestone section boundaries. Version-bearing headings route
 * through `listMilestoneHeadings`; version-less bracket headings route through
 * `isBracketMilestoneBoundary`, the discriminator also used by the bracket
 * fallback locator.
 */
function isRecognizedMilestoneHeading(headingText: string, level: number): boolean {
  if (level < 1 || level > 3) return false;
  if (/^Phase\s+\S/i.test(headingText) || BRACKET_PHASE_TAIL_RE.test(headingText)) return false;
  const line = `${'#'.repeat(level)} ${headingText}`;
  return listMilestoneHeadings(line).length > 0
    || isBracketMilestoneBoundary(headingText, level, null);
}

/**
 * #3184: the sole milestone-heading locator. Boundary-matched on the version
 * token with `\b`, NOT the stricter `(?![\w.-])`: this function keeps `\b`
 * because a milestone STATE legitimately selects its own sub-milestone
 * heading (`v8.0` matching `## v8.0-B …` — `0` is a word char, `-` is not, so
 * `\b` matches) — that is deliberate, load-bearing behavior (#730). The
 * stricter `(?![\w.-])` boundary answers a DIFFERENT question — "is exactly
 * this milestone shipped" (`isMilestoneShippedInRoadmap`) / "which Phase
 * Details section belongs to exactly this one's version token"
 * (`detailsVersionBoundary`) — and applying it here breaks #730 sub-milestone
 * selection. `extractCurrentMilestoneScoped`, `currentMilestoneRawRanges`,
 * and `getMilestonePhaseFilter`'s versionOverride branch all consume this
 * instead of re-deriving their own heading-location regex.
 *
 * #3216: rewritten as a version-FILTERED VIEW over `MILESTONE_HEADING_LINE_SOURCE`
 * — the SAME grammar `listMilestoneHeadings` enumerates — rather than a
 * second expression of it. The returned `RegExpExecArray[]` contract
 * (`m[0] === m[1]`, `m.index` at the heading's start) is byte-for-byte
 * unchanged, so its 4 existing callers are unaffected.
 */
function locateMilestoneHeadings(content: string, version: string): RegExpExecArray[] {
  const escapedVersion = escapeRegex(version);
  // ADR-3180 §7.1 locks this boundary as `\b`, not the stricter
  // `(?![\w.-])` — Amendment 2 tried the stricter boundary and reverted it.
  // `\b` alone is what preserves the #730 sub-milestone selection this
  // function owns: `v2.0` still matches inside `v2.0.1`, `v8.0` still
  // matches `## v8.0-B …`.
  // #6149: and the version token must LEAD the heading text (MILESTONE_LEADING_PREFIX), not merely appear in it.
  const boundary = new RegExp(`^${MILESTONE_LEADING_PREFIX}v?${escapedVersion}\\b`, 'i');
  const pattern = new RegExp(`(${MILESTONE_HEADING_LINE_SOURCE})`, 'gmi');
  const matches: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(content)) !== null) {
    if (boundary.test(m[1].replace(/^#{1,3}\s+/, ''))) matches.push(m);
  }
  return matches;
}

/**
 * #3184: named predicate replacing the two `state.cts` re-derivations
 * (`buildStateFrontmatter`, `syncStateFrontmatter`) that each hand-rolled the
 * same "is this version bounded to a versioned ROADMAP heading" regex. A
 * straight consolidation of the two identical `state.cts` regexes onto the
 * shared `locateMilestoneHeadings` owner — no behavior change.
 */
function isMilestoneBoundedInRoadmap(content: string, version: string): boolean {
  return locateMilestoneHeadings(content, version).length > 0;
}

/**
 * #3184: does this ROADMAP carry ANY versioned milestone heading (`v1.2`-style
 * token on a level 1-3 non-Phase heading), independent of any particular
 * version. `extractCurrentMilestoneScoped` (free-form-vs-versioned row 3/4
 * classification) and `getMilestonePhaseFilter` (the deprecation warning +
 * the same row 3/4 classification for its versionOverride branch) each
 * hand-rolled this identically — the guard does not catch intra-owner-file
 * copies by construction, so this was found by review instead.
 */
function hasVersionedMilestones(content: string): boolean {
  // A Phase title mentioning a version still counts here (this predicate's pinned behaviour); any other heading must lead
  // with its version (#6149).
  return new RegExp(`^#{1,3}\\s+(?:(?=Phase\\s+\\S).*v\\d+\\.\\d+|${MILESTONE_LEADING_PREFIX}v\\d+\\.\\d+)`, 'mi').test(content);
}

/**
 * #5726: does this ROADMAP carry a RECOGNIZED versioned milestone heading — a
 * non-Phase level 1-3 heading with a version token, outside fenced code and
 * HTML comments? Stricter than `hasVersionedMilestones` (a raw line regex that
 * a Phase title such as `### Phase 1: Migrate to v2.0 API`, a fenced example or
 * a commented-out heading all satisfy), so it is NOT a replacement: that
 * predicate feeds `classifyMilestoneWindow`'s rows 3/4 and its behavior stays
 * as is. This one gates only the write refusal for an unresolved STATE
 * milestone, which must not fire on a roadmap that has no real milestone
 * heading at all. Fences and comments are blanked by `blankFencesAndComments`,
 * and `tokenizeHeadings` then reads the headings;
 * `isRecognizedMilestoneHeading` (Phase exclusion, level bound) and
 * `listMilestoneHeadings` (the version-bearing grammar) judge them.
 */
function hasRecognizedVersionedMilestoneHeading(content: string): boolean {
  const visible = blankFencesAndComments(content);
  return tokenizeHeadings(visible).some((heading) =>
    isRecognizedMilestoneHeading(heading.text, heading.level)
    && listMilestoneHeadings(`${'#'.repeat(heading.level)} ${heading.text}`).length > 0);
}

const STATE_MILESTONE_ECHO_LIMIT = 80;

/**
 * #5726: STATE.md's `milestone:` value is untrusted text. Cap it at
 * `STATE_MILESTONE_ECHO_LIMIT` characters (ellipsis past the cap), then quote it
 * with `JSON.stringify` (the `phase.cts` precedent for echoed user text), which
 * escapes ESC/BEL/newlines; the characters JSON leaves raw but a terminal acts on
 * are escaped too: DEL and C1 controls, zero-width and direction marks
 * (U+200B-U+200F), line/paragraph separators and bidi embeddings/overrides
 * (U+2028-U+202E), the invisible-format block (U+2060-U+206F, incl. bidi
 * isolates), soft hyphen (U+00AD), Arabic letter mark (U+061C), Mongolian
 * vowel separator (U+180E), interlinear annotations (U+FFF9-U+FFFB) and the
 * BOM (U+FEFF).
 */
function echoStateMilestone(value: string): string {
  const chars = Array.from(value);
  const capped = chars.length > STATE_MILESTONE_ECHO_LIMIT
    ? `${chars.slice(0, STATE_MILESTONE_ECHO_LIMIT).join('')}…`
    : value;
  return JSON.stringify(capped).replace(
    /[\u007f-\u009f\u{ad}\u{61c}\u{180e}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2060}-\u{206f}\u{feff}\u{fff9}-\u{fffb}]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * #6271: the cause and the fix for an UNSCOPED milestone scope (ADR-3180 rows 4 and 5 of `classifyMilestoneWindow`),
 * for a verb that declines on it; one owner, so every decline site says the same true thing. Read-only: it
 * re-reads ROADMAP.md and STATE.md, it never decides the scope. The causes differ and so do the fixes:
 *  - STATE names a version, the ROADMAP has milestone headings but none for it (row 5): add its heading above its
 *    phases (below them the window is empty, TRUNCATED), or correct STATE;
 *  - STATE names a version, the ROADMAP has no milestone heading (row 5): `milestone: null`, or add a heading;
 *  - STATE names none, the ROADMAP has milestone headings (row 4): name one in STATE;
 *  - STATE names none and only a Phase title carries a version (row 4: `hasVersionedMilestones` counts it,
 *    `hasRecognizedVersionedMilestoneHeading` does not): reword the title; `milestone: null` changes nothing.
 * Returns '' when a file is unreadable. The version is STATE.md text, so it goes through the #5726 sanitizer.
 */
function describeUnscopedMilestone(ctx: ProjectContext, ws?: string | null): string {
  requireProjectContext(ctx, 'describeUnscopedMilestone');
  let content: string | null = null;
  let stateRaw: string | null = null;
  try {
    content = platformReadSync(path.join(planningDir(ctx, ws), 'ROADMAP.md'));
    stateRaw = platformReadSync(path.join(planningDir(ctx, ws), 'STATE.md'));
  } catch {
    return '';
  }
  if (content === null) return '';
  const scalar = stateRaw === null ? null : readStateMilestoneScalar(stateRaw);
  const version = scalar === null ? null : classifyMilestoneScalar(scalar).version;
  const recognized = hasRecognizedVersionedMilestoneHeading(content);
  if (version !== null) {
    const v = echoStateMilestone(version);
    return recognized
      ? `Cause: STATE.md names milestone ${v}, but ROADMAP.md has no milestone heading for it. Fix: add a heading for ${v} above its phases in ROADMAP.md, or correct the milestone field in STATE.md.`
      : `Cause: STATE.md names milestone ${v}, but ROADMAP.md has no milestone headings at all. Fix: set the milestone field in STATE.md to null (a ROADMAP with no milestone headings is one milestone), or add a heading for ${v} above its phases in ROADMAP.md.`;
  }
  if (hasVersionedMilestones(content)) {
    return recognized
      ? 'Cause: STATE.md names no milestone, but ROADMAP.md has milestone headings. Fix: set the milestone field in STATE.md to one of them.'
      : 'Cause: ROADMAP.md has no milestone heading, but a Phase title contains a version (vX.Y), which reads as one. Fix: reword that Phase title.';
  }
  return 'Cause: the current milestone window could not be resolved. Fix: make the milestone field in STATE.md match a milestone heading in ROADMAP.md, or set it to null for a ROADMAP with no milestone headings.';
}

// This file's milestone-heading vocabulary: a version token (`v1.2`-style),
// a ✅/🚧/📋 status marker, or the word "Milestone". Tested against a
// non-Phase heading's own text by `hasMilestoneSectioning` below — this
// module's sole owner of "is this heading a milestone heading".
const MILESTONE_HEADING_SIGNAL_PATTERN = {
  // The version signal is the LEADING token (#6149); a status marker or the word `Milestone` anywhere still signals.
  test: (text: string): boolean => MILESTONE_LEADING_VERSION_RE.test(text) || /✅|📋|🚧|\bMilestone\b/i.test(text),
};

/**
 * #3184/#3204/#2828/#1761/#3185: could a WHOLE-DOCUMENT phase count conflate
 * two different milestones? That is the only question `buildStateFrontmatter`
 * (`state.cts`) asks its single caller of this predicate.
 *
 * Three prior models were tried, and all three tried to infer milestone-ness
 * from POSITION — where a heading sits relative to other headings — and all
 * three broke a real shape because position does not carry it:
 *
 * 1. "Is there ANY non-Phase level-2/3 heading" (pre-#3184). #3204: a FLAT
 *    roadmap carrying one ordinary structural heading (`## Progress`) was
 *    misclassified as milestone-sectioned, and `safeToUseRoadmapCount`
 *    clobbered a correct ROADMAP-declared count down to the on-disk directory
 *    count. Not-Phase-ness was never the right question.
 * 2. "Do >=2 non-Phase headings EACH own a nested (STRICTLY DEEPER) Phase
 *    heading" (#3184's rewrite). Two independent review findings broke this:
 *    (a) #1761 regression — real sibling milestones are commonly at the SAME
 *    level as their own Phase headings (`## v1.0` / `## Phase 1:` / `## v2.0`
 *    / `## Phase 3:`), so "strictly deeper" never matches for either sibling
 *    and the predicate answers false, letting the whole-document count
 *    conflate them exactly as #1761 did. (b) #3204 reintroduced — the
 *    bundled greenfield template itself (`gsd-core/templates/roadmap.md:149-171`:
 *    `## Phases` -> `### 🚧 v1.1 — …` -> `#### Phase 5: …`) nests a Phase
 *    heading arbitrarily deep under EVERY ancestor in the chain, so a
 *    generic wrapper heading ("Phases") with no milestone meaning of its own
 *    counted as its own candidate section and single-milestone documents
 *    were misclassified as sectioned again.
 * 3. "Immediate adjacency, at any level" (interim #3185 rewrite, never
 *    shipped past this file's own working tree). Fixed both #3184 defects
 *    above, but adjacency is STILL a positional signal, and #3185 reproduced
 *    a THIRD shape it cannot see: a flat roadmap where `## Overview` happens
 *    to sit immediately before `## Phase 1:` and, independently, `## Notes`
 *    sits immediately before `## Phase 4:` later in the same document. Two
 *    purely structural headings, zero milestone meaning, each "adjacent" to a
 *    Phase heading by coincidence of document layout — ≥2 owners, so the
 *    flat 6-phase roadmap was misclassified as sectioned and clobbered to the
 *    2 on-disk phase directories. Same root defect as #3204's `## Progress`,
 *    wearing a different heading shape.
 *
 * The model that actually holds for every shape above abandons position
 * entirely and asks about the heading's own text: is it a MILESTONE HEADING —
 * a non-Phase heading at level 1-3 carrying a milestone VOCABULARY signal
 * (a version token, a ✅/🚧/📋 status marker, or the word "Milestone")?
 * Sectioning is present iff there are >=2 such headings — one or zero cannot
 * conflate siblings by construction, no matter where they sit. This resolves
 * every prior failure:
 * - #3204 / this file's `## Progress`: no signal — 0 milestone headings.
 * - #3185 `## Overview` / `## Notes` interleaved with flat phases: neither
 *   carries a signal — 0 milestone headings, regardless of adjacency.
 * - #1761 same-level siblings (`## v1.0` / `## v2.0`): each carries a version
 *   token — 2 milestone headings, sectioned, no level or adjacency test
 *   needed.
 * - #1761 unmarked prose siblings (`## Milestone 1: …` / `## Milestone 2: …`):
 *   each carries the word "Milestone" — 2 milestone headings, sectioned.
 * - Bundled template wrapper (`## Phases` -> `### 🚧 v1.1` -> `#### Phase 5:`):
 *   `## Phases` carries no signal; `### 🚧 v1.1` carries a marker and a
 *   version token but is only ONE heading — 1 milestone heading, not
 *   sectioned.
 *
 * Deliberately NOT a denylist of heading names (fragile, unbounded) and NOT
 * collapsed into `hasVersionedMilestones` (a non-versioned-but-marked or
 * "Milestone"-named section still conflates siblings — see that function's
 * own doc comment, which answers a narrower question: ANY version token
 * anywhere, not "are there >=2 independently-signalled milestone headings").
 * Routed through `tokenizeHeadings` (fence- and CRLF-aware, single owner of
 * ATX heading tokenisation) rather than a second regex pass, so a heading
 * inside a fenced code block is never tokenised in the first place and
 * cannot flip this result. The Phase-heading test (`/^Phase\s+\S/i`) is the
 * SAME literal reused by `computeMilestoneSectionEnd` / `locateMilestoneHeadings`
 * above, not a fresh copy. `MILESTONE_HEADING_SIGNAL_PATTERN`'s version-token
 * and marker alternatives mirror the literal fragments already used by
 * `hasVersionedMilestones` (`v\d+\.\d+`) and `computeMilestoneSectionEnd`
 * (`✅|📋|🚧`) rather than inventing a fourth independent copy of the same
 * vocabulary; the "Milestone" word is the one signal none of those three
 * needed and this predicate does.
 *
 * Honest limit: this is a NARROWER signal than any of the three position-based
 * attempts — a heading is only a candidate if its OWN TEXT carries a version
 * token, a status marker, or the word "Milestone". Two milestone sections that
 * carry NONE of the three (e.g. `## First Chapter` / `## Second Chapter`, each
 * with their own Phase headings, no version, no marker, no "Milestone" word)
 * are not detected as sectioned, and the whole-document count is trusted even
 * though it may still conflate them. No fixture in this repo's bundled
 * template or the #3204/#1761/#3185 reports exercises that shape; it is
 * recorded here rather than hidden.
 */
function countMilestoneHeadings(content: string): number {
  const isPhaseHeading = (text: string): boolean => /^Phase\s+\S/i.test(text);
  let milestoneHeadingCount = 0;
  for (const heading of tokenizeHeadings(content)) {
    if (heading.level < 1 || heading.level > 3) continue;
    if (isPhaseHeading(heading.text)) continue;
    if (!MILESTONE_HEADING_SIGNAL_PATTERN.test(heading.text)) continue;
    milestoneHeadingCount++;
  }
  return milestoneHeadingCount;
}

function hasMilestoneSectioning(content: string): boolean {
  // The >=2 short-circuit the inline walk used to have is gone — a ROADMAP's
  // heading count is small and tokenizeHeadings materializes the full token
  // array regardless, so the shared walk pays nothing for it.
  return countMilestoneHeadings(content) >= 2;
}

/**
 * #3642: the >=1 sibling of `hasMilestoneSectioning`. The >=2 predicate
 * answers SIBLING-conflation ("could two sections' phases mix") and is
 * unchanged; but `buildStateFrontmatter`'s unbounded branch asks a question
 * >=2 under-answers: "is there ANY milestone section whose phases a
 * whole-document count would attribute to a milestone that matches no
 * heading?" With exactly ONE section and an asserted milestone absent from
 * the ROADMAP, >=2 said "flat" and the single section's phases leaked into
 * the asserted milestone's total_phases (silent clobber of the stored
 * value). Same walk, same vocabulary, threshold 1 — exported for that
 * consumer only; every other consumer keeps the >=2 semantics.
 */
function hasAnyMilestoneSection(content: string): boolean {
  return countMilestoneHeadings(content) >= 1;
}

/**
 * #3184: the sole "which heading is this milestone's" rule — locate the version's
 * headings, prefer the first that is not marked CLOSED/SHIPPED, else fall back to the
 * first match. Returns null when the version has no heading at all.
 *
 * Extracted because three sites had written this same two-line selection
 * independently (sliceMilestoneWindow, extractCurrentMilestoneScoped,
 * currentMilestoneRawRanges) — the composition-level divergence ADR-3180
 * Decision 4(c) covers: calling the owner's primitives and re-assembling the
 * result locally is indistinguishable from re-deriving it.
 */
function selectMilestoneHeading(content: string, version: string): RegExpExecArray | null {
  const matches = locateMilestoneHeadings(content, version);
  if (matches.length === 0) return null;
  return matches.find((m) => !isClosedMilestoneHeading(m[1])) ?? matches[0];
}

/**
 * #3184: the sole "give me this version's window" composition. Delegates
 * heading selection to `selectMilestoneHeading` (the sole selection owner)
 * and then to `computeMilestoneSectionEnd` for the slice. Returns null when
 * the version has no heading at all, so callers can distinguish "no such
 * milestone section" from "empty section".
 *
 * Review finding (post-merge of this phase's first pass): `getMilestonePhaseFilter`'s
 * versionOverride branch and `cmdMilestoneComplete`'s unstarted-phase guard
 * had each independently composed `locateMilestoneHeadings` +
 * `computeMilestoneSectionEnd` into a window — the SAME derivation written
 * twice, and they disagreed (one skipped CLOSED headings, the other did not)
 * — exactly the composition-level divergence ADR-3180 Decision 4(c) warns
 * about: calling the owner and then re-assembling the result locally is
 * indistinguishable from re-deriving it. Both sites now call this instead.
 */
function sliceMilestoneWindow(content: string, version: string): string | null {
  const selected = selectMilestoneHeading(content, version);
  if (selected === null) return null;
  return content.slice(selected.index, computeMilestoneSectionEnd(content, selected[0], selected.index));
}

/**
 * `content` without the milestone sections that name a version other than `version`. A `Phase Details` heading at the
 * section's level or above ends what is removed: it holds the phase sections of every milestone.
 */
function withoutOtherMilestones(content: string, version: string): string {
  const headings = tokenizeHeadings(content);
  let kept = '';
  let at = 0;
  for (const section of milestoneSections(content)) {
    if (section.version === null || sameMilestoneVersion(section.version, version)) continue;
    const level = headings.find((h) => h.offset === section.start)?.level ?? 0;
    const details = headings.find((h) => h.offset > section.start && h.offset < section.end && h.level <= level && /^Phase Details\b/i.test(h.text));
    kept += content.slice(at, section.start);
    at = Math.max(at, details?.offset ?? section.end);
  }
  return kept + content.slice(at);
}

interface MilestoneSection {
  start: number;
  end: number;
  version: string | null;
  milestoneInt: number | null;
}

/**
 * Enumerate the milestone section ranges recognized by the ROADMAP readers.
 * Markdown boundaries reuse the reader's heading tokenizer, milestone-signal
 * vocabulary, name/version extractor, and section-end owner. Collapsed
 * archives reuse the same `<details><summary>` shape handled by
 * `extractCurrentMilestoneScoped`.
 */
function milestoneSections(content: string): MilestoneSection[] {
  const sections: MilestoneSection[] = [];
  const headings = tokenizeHeadings(content);

  for (const heading of headings) {
    if (heading.level < 1 || heading.level > 3) continue;
    if (/^Phase\s+\S/i.test(heading.text)) continue;
    if (!MILESTONE_HEADING_SIGNAL_PATTERN.test(heading.text)) continue;

    const extracted = MILESTONE_LEADING_VERSION_RE.test(heading.text) ? extractMilestoneHeadingName(heading.text) : null;
    const version = extracted?.version ?? null;
    const versionMajor = version?.match(/^v(\d+)/i);
    const milestoneInt = versionMajor ? parseInt(versionMajor[1], 10) : null;
    const lineEnd = content.indexOf('\n', heading.offset);
    const fullLine = content.slice(heading.offset, lineEnd === -1 ? content.length : lineEnd);
    sections.push({
      start: heading.offset,
      end: computeMilestoneSectionEnd(content, fullLine, heading.offset, undefined, headings),
      version,
      milestoneInt: milestoneInt !== null && Number.isSafeInteger(milestoneInt) ? milestoneInt : null,
    });
  }

  const detailsPattern = /<details\b[^>]*>[\s\S]*?<\/details>/gi;
  let detailsMatch: RegExpExecArray | null;
  while ((detailsMatch = detailsPattern.exec(content)) !== null) {
    const summary = detailsMatch[0].match(/<summary[^>]*>([^<]*)<\/summary>/i)?.[1]?.trim() ?? '';
    if (!MILESTONE_HEADING_SIGNAL_PATTERN.test(summary)) continue;
    const extracted = MILESTONE_LEADING_VERSION_RE.test(summary) ? extractMilestoneHeadingName(summary) : null;
    const version = extracted?.version ?? null;
    const versionMajor = version?.match(/^v(\d+)/i);
    const milestoneInt = versionMajor ? parseInt(versionMajor[1], 10) : null;
    sections.push({
      start: detailsMatch.index,
      end: detailsMatch.index + detailsMatch[0].length,
      version,
      milestoneInt: milestoneInt !== null && Number.isSafeInteger(milestoneInt) ? milestoneInt : null,
    });
  }

  return sections.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * #3184: counts RAW phase references — a `#{2,4} Phase <id>:` heading
 * (fence-aware via `tokenizeHeadings`) or a `#2199` bullet entry — BEFORE any
 * sentinel filter. Used for BOTH sides of `classifyMilestoneWindow`'s row-8
 * comparison (does the window contain phase entries; does the document).
 * Deliberately does NOT filter `999.x`/Phase 0 sentinels: the question here
 * is "did the window reach the phase region", not "how many real phases
 * exist" — a window containing only sentinel phases still reached the
 * region and must read COMPLETE, not TRUNCATED.
 */
// #3641: the bracket-convention phase-ENTRY heading shape — ADR-612 Decision
// 1's own discriminator: a phase heading is a bracket followed by a
// DIGIT-then-colon (`### [GSD.04] 01: Name`); a bracket followed by a NAME
// is a milestone heading and must never count. Every fragment interpolates a
// single-owner export from phase-id.cts — the heading intro
// (PHASE_HEADING_PREFIX_SRC: a `[...]` bracket optionally followed by a
// `Phase ` label, or a bare `Phase ` label), the digit-bearing token
// (PHASE_NUMBER_TOKEN_SOURCE, which also covers the dotted sub-phase form
// `[GSD.02] 05.03:`), and the optional pre-colon tag
// (OPTIONAL_PHASE_TAG_SOURCE) — never a re-typed grammar. Tested IN
// ADDITION to the legacy pattern below, so bracket mode is a strict
// superset: mid-migration legacy-labeled headings (`Phase AUTH-101:`-style
// custom ids included) keep their existing recognition. Review finding: an
// earlier single-alternative form with a `[\\w]` token admitted
// `[bracket] Word:` shapes — a colon-bearing MILESTONE heading inside the
// window read as an entry (defeating V005 outright for that spelling) and a
// decoy `### [GSD.04] Notes:` outside the window manufactured a false V005
// while suppressing the correct V004. The digit anchor forecloses both.
const BRACKET_PHASE_ENTRY_HEADING_RE = new RegExp(
  `^${PHASE_HEADING_PREFIX_SRC}${PHASE_NUMBER_TOKEN_SOURCE}${OPTIONAL_PHASE_TAG_SOURCE}\\s*:`,
  'i',
);
// #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag (literal
// mirror of OPTIONAL_PHASE_TAG_SOURCE). Hoisted out of hasPhaseEntries (#4144
// round 5 Blocker 1) so a consumer OUTSIDE this file's own phase-entry count —
// the bracket roadmap migrator's "phase-like but unparsed" refusal
// (src/roadmap-upgrade.cts) — can ask "is this heading text a phase heading
// by the readers' own rules" without re-deriving the pattern. A heading with
// no phase-number token and no trailing colon (`## Phase Details`, `##
// Phase Lifecycle`, `### Phase Notes`) is NOT a phase heading by this
// grammar — it is an ordinary section heading that happens to start with the
// word "Phase".
const PHASE_HEADING_TEXT_RE = /^(?:\[[^\]]{1,200}\]\s*)?Phase\s+([\w][\w.-]*)(?:\s*\([^)\n]{0,200}\))?\s*:/i;

/**
 * #4144 round 5 Blocker 1: whether `headingText` — a heading's text with its
 * leading `#{1,6}` markers and surrounding whitespace already stripped
 * (`tokenizeHeadings`'s own `h.text`, or the equivalent for a line a caller
 * already knows is a `#{2,4}` heading) — is a phase heading by the readers'
 * own grammar. The single owner of this test: `hasPhaseEntries` reaches it
 * through `isPhaseEntryHeading` below, and the bracket roadmap migrator
 * calls it directly.
 */
function isPhaseHeadingText(headingText: string): boolean {
  return PHASE_HEADING_TEXT_RE.test(headingText);
}

/**
 * Does one fence-excluded heading token use the reader's phase-entry grammar?
 * Kept separate from heading depth so destructive consumers can apply the
 * same bracket-plus-legacy recognition to tokens from `tokenizeHeadings`.
 * The legacy arm is `isPhaseHeadingText`, that grammar's single owner.
 */
function isPhaseEntryHeading(headingText: string, phaseIdConvention?: string | null): boolean {
  if (isPhaseHeadingText(headingText)) return true;
  return phaseIdConvention === 'bracket' && BRACKET_PHASE_ENTRY_HEADING_RE.test(headingText);
}

function hasPhaseEntries(markdown: string, phaseIdConvention?: string | null): boolean {
  // #3641: the widened grammar engages ONLY when the resolved convention is
  // 'bracket' — a project that has not opted in runs the legacy pattern
  // alone, byte-identically.
  for (const h of tokenizeHeadings(markdown)) {
    if (h.level < 2 || h.level > 4) continue;
    if (isPhaseEntryHeading(h.text, phaseIdConvention)) return true;
  }
  // #3184 review finding: the bullet fallback must be fence-aware too, or a
  // FENCED markdown EXAMPLE of the `- [ ] **Phase N — Name**` syntax (e.g. a
  // doc showing the convention) counts as a real phase entry. Strip fences
  // through the canonical seam before testing, matching tokenizeHeadings'
  // fence-awareness above.
  if (BULLET_PHASE_LINE_PATTERN.test(stripFencedCode(markdown).text)) return true;
  // #3577: a markdown-table phase listing also declares phases.
  return collectTablePhaseRows(markdown).length > 0;
}

// ─── #3577: markdown-table phase listings ─────────────────────────────────────
// #3577/#4480: a GFM table declares phases only when its header's FIRST cell is
// the literal `Phase` (optionally `Phase #` / `Phase No.` / `Phase number`) AND
// it positively identifies a `Name` or `Phase Name` column. This fails closed:
// ordinary progress/summary tables such as `| Phase | Status |` cannot mint a
// phase whose name is whichever value happens to occupy column two. Data rows
// carry the phase id in their first cell (digit-bearing canonical shape —
// `Phase`-word header cells and `---` delimiter rows are digit-free and excluded
// by construction). Fence-aware via stripFencedCode, matching the #3184 lesson:
// a fenced EXAMPLE of the table form is not a declared phase.
const PHASE_LISTING_HEADER_RE = /^\|?\s*phase(?:\s*(?:#|no\.?|number))?\s*\|/i;
const PHASE_NAME_HEADER_RE = /^(?:phase\s+)?name$/i;
const TABLE_PHASE_ID_RE = /^[A-Za-z]?\d[\w.-]*$/;

function collectTablePhaseRows(window: string): Array<{ id: string; name: string | null; row: string }> {
  const unfenced = stripFencedCode(window).text;
  const lines = unfenced.split(/\r?\n/);
  const rows: Array<{ id: string; name: string | null; row: string }> = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!PHASE_LISTING_HEADER_RE.test(lines[i])) continue;
    const headerCells = splitTableRow(lines[i]);
    const nameColumn = headerCells.findIndex((cell) => PHASE_NAME_HEADER_RE.test(cell));
    if (nameColumn === -1) continue;
    if (!isDelimiterRow(splitTableRow(lines[i + 1]))) continue;
    for (let j = i + 2; j < lines.length; j++) {
      // GFM semantics: the table ENDS at the first line that is not a table
      // row. Review finding: breaking only on blank lines let subsequent prose
      // (e.g. a bare `2026-01-01` date line) be harvested as a phase id.
      if (!/^\s*\|/.test(lines[j])) break;
      const cells = splitTableRow(lines[j]);
      if (cells.length === 0 || cells.every((c) => c === '')) break; // defensive: blank row
      const first = cells[0] ?? '';
      if (!TABLE_PHASE_ID_RE.test(first)) continue;
      if (!/^999\b/.test(first)) {
        const name = cells[nameColumn];
        rows.push({ id: first, name: name && name !== '' ? name : null, row: lines[j] });
      }
    }
  }
  return rows;
}

/**
 * True when `content` contains a GFM table whose header row is phase-listing
 * SHAPED (`| Phase | ... |`), regardless of whether it also declares a `Name`
 * column. `collectTablePhaseRows` correctly refuses to mint a phase from a
 * `| Phase | Status |`-shaped table (no name column, so no declaration) —
 * but that table's mere presence still signals this roadmap has moved to
 * table-based tracking, not checklist-based tracking. Callers that decide
 * whether to treat bare checklist entries as phase declarations (#4899's
 * roadmap.cts synthesis fallback) must see this signal even when
 * `collectTablePhaseRows` itself returns nothing for the same content —
 * otherwise a thin, name-less Progress table cannot suppress a checklist
 * synthesis it was never meant to coexist with.
 */
function hasPhaseListingTableHeader(content: string): boolean {
  const unfenced = stripFencedCode(content).text;
  return unfenced.split(/\r?\n/).some((line) => PHASE_LISTING_HEADER_RE.test(line));
}

/**
 * #3262: the sole owner of "which phase ids does THIS milestone window
 * declare". Extracted verbatim from `getMilestonePhaseFilter`'s former inline
 * heading scan + bullet scan so the new `roadmap milestone-scope` probe (the
 * write-time milestone-scope guard's capture/compare signal) reads the SAME
 * derivation the phase filter builds its membership set from — never a second
 * copy of either scan.
 *
 * Fence-aware on both scans (tokenizeHeadings + stripFencedCode), matching
 * `hasPhaseEntries` above: a fenced markdown EXAMPLE of either syntax is not
 * a declared phase.
 *
 * #3185: deliberately NOT isSentinelPhaseId here. That predicate treats a
 * leading 0 as sentinel milestone 0, which would swallow the #2554 decimal
 * phase ids ("00.1" is a real phase, not milestone 0). This scan asks a
 * narrower question — "which phase ids does this window declare" — where only
 * the 999 icebox range is excluded.
 */
function scanMilestonePhaseIdSets(
  window: string,
  convention: string | null | undefined,
  context?: ReturnType<typeof phaseIdModule.phaseDirectoryContext>,
): { ids: Set<string>; qualifiedIds: Set<string> } {
  const ids = new Set<string>();
  const qualifiedIds = new Set<string>();
  // #5895: one phase is one member, whatever its zero-padding. The heading,
  // bullet and table scans each see their own spelling (`02.1`, `2.1`), so a
  // token joins `ids` only when its canonical form is new; the first-seen
  // spelling is the member. Only a token that FULLY matches the numeric grammar
  // is canonicalized: normalizePhaseName reads a numeric prefix, so it would
  // fold the distinct custom ids `2fa` and `2fb` into one. Every other token
  // (custom, bracket, sentinel) is its own key.
  const declared = new Set<string>();
  const addId = (token: string): void => {
    const key = NUMERIC_PHASE_ID_RE.test(token) ? phaseIdModule.normalizePhaseName(token) : token;
    if (declared.has(key)) return;
    declared.add(key);
    ids.add(token);
  };
  // Use tokenizeHeadings (fence-aware) instead of stripFencedLines + regex.
  // T4 seam migration: phase headings inside fences are excluded automatically.
  // #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag (literal mirror of OPTIONAL_PHASE_TAG_SOURCE).
  // #612: select the heading grammar from the resolved convention and retain
  // the bracket id so the disk-side filter can distinguish equal phase tokens
  // belonging to different milestones.
  const capturing = convention === 'bracket';
  const bracketGroups = capturing ? 1 : 0;
  const phaseHeadingPattern = new RegExp(
    `^${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.ANY_BRACKET, convention, capturing)}(${context?.phaseNaming === 'custom' && convention !== 'bracket' ? phaseIdModule.phaseScanTokenSource(context) : '[\\w][\\w.-]*'})(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:`,
    'i',
  );
  for (const h of tokenizeHeadings(window)) {
    if (h.level < 2 || h.level > 4) continue;
    const pm = phaseHeadingPattern.exec(h.text);
    if (!pm) continue;
    const bracketId = bracketGroups ? pm[1] : undefined;
    const token = pm[1 + bracketGroups];
    if (bracketId && isSentinelPhaseId(`${bracketId}-${token}`, 'bracket')) continue;
    // This scan's legacy contract excludes only the 999 icebox range. Keep the
    // narrower rule so real decimal phase 00.1 is not swallowed as milestone 0.
    if (/^999\b/.test(token)) continue;
    addId(token);
    if (bracketId && !token.includes('-')) qualifiedIds.add(`${bracketId}-${token}`);
  }
  // #2199: also count bullet/checkbox phase entries (`- [ ] **Phase N — name**`)
  // so a bullet-house-style ROADMAP populates the milestone phase set instead of
  // collapsing to a zero-count pass-all filter.
  let bm: RegExpExecArray | null;
  const scanner = new RegExp(BULLET_PHASE_LINE_PATTERN.source, 'gim');
  const unfenced = stripFencedCode(window).text;
  while ((bm = scanner.exec(unfenced)) !== null) {
    if (!/^999\b/.test(bm[1])) addId(bm[1]);
  }
  // #3577: table-declared ids join the same membership set — the milestone
  // filter must not collapse a table-house-style window to zero-count.
  for (const tr of collectTablePhaseRows(window)) addId(tr.id);
  return { ids, qualifiedIds };
}

// A phase token made only of the numeric phase grammar: `2`, `02`, `2.1`, `12A`,
// `1-2`, `01-02.1`. Defined beside its one reader (scanMilestonePhaseIdSets).
const NUMERIC_PHASE_ID_RE = /^\d+(?:-\d+)*[A-Za-z]?(?:\.\d+)*$/;

/** #5221: a `phase_naming: custom` id (`Phase AUTH:`). */
const CUSTOM_PHASE_ID_SRC = '[A-Za-z][\\w-]{0,63}';

/** #6643: the numeric phase id a checklist entry carries (`3`, `P3`, `3A`, `3-01`, `3.1`); the Progress table's fallback read uses the same token. */
// phase-id-owner: uses [.-] (dot-or-dash) separator variant, not the canonical dot-only token; swapping to PHASE_NUMBER_TOKEN_SOURCE would drop hyphenated phase-id matches.
const CHECKLIST_NUMERIC_ID_SRC = '[A-Za-z]?\\d+[A-Z]?(?:[.-]\\d+)*';

/**
 * #5221: source of a `- [ ] **Phase N:` checklist entry, the one shape `roadmap analyze` reads and
 * phase add/insert anchor on. Token is the last group; `custom` also admits a custom id before `:`.
 * Moved here from `roadmap.cts` (#6785) so `state`'s declared-phase count reads the same bullets.
 */
function checklistEntrySrc(convention: string | null | undefined, capturing = false, custom = false): string {
  const numeric = CHECKLIST_NUMERIC_ID_SRC;
  // numeric must end at a word edge, else `P1-setup` matches as `P1` before the custom alternative is tried.
  const token = custom ? `(?:${numeric}(?![\\w-])|${CUSTOM_PHASE_ID_SRC}(?=:))` : numeric;
  return `${phaseEntryPrefixSrc({ bold: 'required' })}${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, convention, capturing)}(${token})`;
}

// #612 composes the convention-qualified sentinel reading with upstream's
// canonical legacy sentinel owner. A reserved bracket milestone OR a reserved
// phase token excludes the occurrence. The one owner for `roadmap analyze` and
// `state`'s declared-phase count (#6785).
const isSentinelPhase = (num: string, bracketId?: string): boolean => {
  if (bracketId && phaseIdModule.isSentinelPhaseId(`${bracketId}-${num}`, 'bracket')) return true;
  return phaseIdModule.isSentinelPhaseId(num);
};

// #2761 M1: missing-detail identity is milestone-qualified under bracket.
// Prefer the canonical qualified-key owner, which case-folds accepted ids, so
// `[gsd.02] 01` and `[GSD.02] 01` are one occurrence. It is intentionally not
// padding-tolerant: the milestone grammar has one canonical spelling (pad2
// below 100, no leading zero above), so `[GSD.2]` is malformed rather than an
// alternate spelling of `[GSD.02]`. Hyphenated tokens and other shapes the
// qualified-key owner refuses retain a folded composite, keeping distinct
// bracket/token pairs from collapsing onto one missing-detail verdict.
const occurrenceKey = (num: string, bracketId?: string): string => {
  if (!bracketId) return num;
  const qualified = num.includes('-')
    ? null
    : phaseIdModule.bracketQualifiedKey(`${bracketId}-${num}`, 'bracket');
  return qualified ?? `${phaseIdModule.foldBracketId(bracketId)}|${num}`;
};

/**
 * Public #3262 owner contract: the declared-id Set remains directly iterable.
 * #612's qualified bracket ids are an internal companion used only by the
 * milestone directory filter, so extending that internal read must not break
 * existing consumers of this exported Set (including #3577's table scan).
 */
function scanMilestonePhaseIds(
  window: string,
  convention?: string | null,
): Set<string> {
  return scanMilestonePhaseIdSets(window, convention).ids;
}

/** #7265: a phase id without its leading zeros, the key under which `3` and `03` are one phase. */
const zeroPadKey = (id: string): string => id.replace(/^0+(?=.)/, '');

/**
 * #6785: the declarations of a window that are NOT `### Phase N:` headings, with
 * `roadmap analyze`'s own precedence (`cmdRoadmapAnalyze`, the #4899 checklist
 * synthesis): a phase-listing table that names its phases declares them and the
 * checklist is ignored; a phase-listing table header with no named rows declares
 * nothing (a thin status table means "not yet detailed"); otherwise the
 * checklist bullets declare them. The caller invokes this only when the window's
 * heading scan declared nothing, so a heading layout never gains a sibling
 * milestone's bullet or a Progress-table row. Fence-aware. The bullets are read
 * with `checklistEntrySrc` (the grammar `roadmap analyze` reads, `customIds` for
 * `phase_naming: custom`) and deduped by `occurrenceKey`; under bracket each
 * declaration carries its bracket id. Sentinel exclusion is the caller's, through
 * `isSentinelPhase`.
 */
function scanMilestoneNonHeadingPhaseDecls(
  window: string,
  convention?: string | null,
  customIds = false,
): Array<{ token: string; bracketId?: string }> {
  const decls: Array<{ token: string; bracketId?: string }> = [];
  const seen = new Set<string>();
  const add = (token: string, bracketId?: string): void => {
    const key = occurrenceKey(token, bracketId);
    if (seen.has(key)) return;
    seen.add(key);
    decls.push(bracketId === undefined ? { token } : { token, bracketId });
  };
  // Named-table rows declare under every convention, as `roadmap analyze`'s
  // `collectAnalyzePhases` reads them (a bracket roadmap's Progress table rows
  // carry no bracket id, so they key by bare token). Rows that differ only in zero
  // padding are one phase (#7265), by `analyze`'s own `zeroPadKey`.
  const rowKeys = new Set<string>();
  for (const tr of collectTablePhaseRows(window)) {
    if (rowKeys.has(zeroPadKey(tr.id))) continue;
    rowKeys.add(zeroPadKey(tr.id));
    add(tr.id);
  }
  if (decls.length > 0) return decls;
  if (hasPhaseListingTableHeader(window)) return decls;
  // The checklist rows are read with `roadmap analyze`'s entry grammar
  // (`checklistEntrySrc`, with its custom-id reading) and deduped by its
  // occurrence key. A sentinel named-table row is excluded on both sides (the
  // callers' `isSentinelPhase`; `analyze` filters it in `collectAnalyzePhases`).
  // Known differences from `roadmap analyze`: it also lists named-table rows
  // beside the window's headings, where this scan is not invoked; and it skips a
  // fenced block only when the block is beyond doubt (`blankFencedCode`), while
  // this scan drops whatever `stripFencedCode` drops.
  const unfenced = stripFencedCode(window).text;
  const G = convention === 'bracket' ? 1 : 0;
  const scanner = new RegExp(checklistEntrySrc(convention, true, customIds && convention !== 'bracket'), 'gim');
  let bm: RegExpExecArray | null;
  while ((bm = scanner.exec(unfenced)) !== null) add(bm[1 + G], G ? bm[1] : undefined);
  return decls;
}

/**
 * #6785: which text a phase-declaration scan reads, the one owner of that decision
 * for `roadmap analyze` and `state`'s declared-phase count. The scan runs on the
 * milestone window first. When the window's scope is not COMPLETE (a closed
 * milestone heading can cut the window short of its own detail sections, #3165),
 * the scan found nothing, and phase directories exist (real evidence phases exist),
 * it re-runs on the whole document with shipped milestones stripped; the fallback
 * replaces the window only when it declares something. `scan` is each caller's own
 * reading of a text and `declared` says whether that reading declared a phase, so
 * the decision is shared and the readings stay theirs. Returns the first reading
 * too, for a caller that merges diagnostics across both.
 */
function selectDeclarationScan<T>(args: {
  rawContent: string;
  window: string;
  scope: Scope;
  hasPhaseDirs: boolean;
  scan: (text: string) => T;
  declared: (reading: T) => boolean;
}): { first: T; result: T; content: string; fellBack: boolean } {
  const first = args.scan(args.window);
  if (args.declared(first) || args.scope === SCOPE.COMPLETE || !args.hasPhaseDirs) {
    return { first, result: first, content: args.window, fellBack: false };
  }
  const fallbackContent = stripShippedMilestones(args.rawContent);
  const fallback = args.scan(fallbackContent);
  if (!args.declared(fallback)) return { first, result: first, content: args.window, fellBack: false };
  return { first, result: fallback, content: fallbackContent, fellBack: true };
}

/**
 * #3262 (write-time milestone-scope guard): does this free-text value contain
 * a heading line that would TERMINATE the current milestone window if spliced
 * into ROADMAP.md? Returns the offending heading texts (empty array = safe).
 *
 * Mirrors the parser's own terminator vocabulary (`computeMilestoneSectionEnd`):
 * a heading terminates the window when it is level 1-3, is NOT a Phase heading
 * (`/^Phase\s+\S/i` — the phase's OWN numbered heading is existing, correct,
 * load-bearing behavior and is never a violation), and carries a milestone
 * signal. The signal test is the union of `MILESTONE_HEADING_SIGNAL_PATTERN`
 * (this module's "is this heading a milestone heading" vocabulary) and `🔄`
 * (which terminates in `extractCurrentMilestoneScoped`'s own preamble pattern)
 * — deliberately the CONSERVATIVE union: a field value whose line is a level
 * 1-3 heading naming a version, a status marker, or the word "Milestone" is
 * exactly the shape that silently narrows the window, so the guard rejects on
 * any of them rather than re-deriving which specific marker a given roadmap's
 * terminator would fire on.
 *
 * Two deliberate conservatisms, both one-directional (reject more, never less):
 *  - `computeMilestoneSectionEnd` also bounds by the milestone heading's own
 *    level (a `###` marker only terminates a `###`-level milestone heading);
 *    this predicate flags every level 1-3 marker regardless, because which
 *    level the active milestone heading uses is a property of the document at
 *    write time, not of the text being validated.
 *  - level 4+ headings never terminate any window and are not flagged.
 *
 * Fence-aware via `tokenizeHeadings`: a FENCED example of a milestone heading
 * inside a field value does not terminate the real window, so it must not be
 * a violation either — the parser and this guard must agree on fences.
 *
 * #612: `convention` is the resolved `phase_id_convention`. This predicate is
 * defined as a MIRROR of the parser's terminator vocabulary, and on this
 * branch that vocabulary is convention-SELECTED: `computeBracketSectionEnd`
 * adds `isBracketMilestoneBoundary` as a terminator arm, so the ADR-canonical
 * `## [GSD.09] Hidden` — no version token, no status emoji, not the word
 * "Milestone" — terminates the window on an opted-in bracket repo while
 * matching NONE of the signals above. Left unmirrored, the guard accepts
 * exactly the description that narrows the window on the one convention this
 * branch teaches the parser to read, which is the failure the guard exists to
 * prevent. A non-bracket (or unresolvable) value takes the pre-existing path
 * byte-identically.
 *
 * REQUIRED, not optional — the same tripwire `scanMilestonePhaseIds` carries,
 * and for the sharper reason: a blind call here fails OPEN (the guard quietly
 * ACCEPTS a window-narrowing description) rather than merely miscounting, so a
 * future call site must fail to COMPILE. The census today is one caller,
 * `assertDescriptionPreservesMilestoneScope`, which pays nothing for it.
 */
function findMilestoneScopeHeadingLines(text: string, convention: string | null | undefined): string[] {
  const out: string[] = [];
  for (const h of tokenizeHeadings(text)) {
    if (h.level > 3) continue;
    if (/^Phase\s+\S/i.test(h.text)) continue;
    if (MILESTONE_HEADING_SIGNAL_PATTERN.test(h.text) || /🔄/.test(h.text)) {
      out.push(h.text.trim());
      continue;
    }
    // #612: the bracket arm, routed through the SAME single-owner
    // phase-vs-milestone discriminator `computeBracketSectionEnd` consults —
    // never a second bracket-heading grammar here.
    //
    // `selectedBracketId` is deliberately `null`, so the same-milestone
    // CONTINUATION exemption never fires and a value naming the ACTIVE
    // milestone (`## [GSD.02] Foundation (Phase Details)`) is flagged even
    // though the real parser would treat it as a continuation. That is the
    // third instance of this function's stated conservatism and rests on the
    // same argument as the other two: WHICH milestone is active is a property
    // of the document at write time, not of the text being validated, and
    // over-rejecting is one-directional (reject more, never less).
    if (convention === 'bracket' && isBracketMilestoneBoundary(h.text, h.level, null)) {
      out.push(h.text.trim());
    }
  }
  return out;
}

/**
 * #3184: pure decision table (no I/O, no regex construction from caller
 * data) implementing the design's Behavior table rows 1-8 (the remaining
 * rows 9-17 reduce to one of these six through how the caller constructs its
 * input, not additional branches here). Kernighan's Law fired during design:
 * `getMilestonePhaseFilter` is already cyclomatic 36, so this discriminator
 * is extracted as its own named, separately-testable function rather than
 * inlined.
 */
function classifyMilestoneWindow(input: {
  readable: boolean;
  versionResolved: boolean;
  hasVersionedMilestones: boolean;
  headingFound: boolean;
  windowHasPhaseEntries: boolean;
  documentHasPhaseEntries: boolean;
}): Scope {
  const { readable, versionResolved, hasVersionedMilestones, headingFound, windowHasPhaseEntries, documentHasPhaseEntries } = input;
  return (
    !readable ? SCOPE.UNREADABLE :                                                       // row 2
    !versionResolved && !hasVersionedMilestones ? SCOPE.COMPLETE :                       // row 3: free-form legacy roadmap
    !versionResolved && hasVersionedMilestones ? SCOPE.UNSCOPED :                        // row 4
    versionResolved && !headingFound ? SCOPE.UNSCOPED :                                  // row 5
    headingFound && !windowHasPhaseEntries && documentHasPhaseEntries ? SCOPE.TRUNCATED : // row 8
    SCOPE.COMPLETE                                                                        // rows 6, 7
  );
}

// #5007 (Phase 6 / ADR-4910 §8): the bulk phase-heading-block strip (heading
// line + body through to the next heading of any level) used by BOTH the
// <details>-fallback branch and preambleWithoutPhaseDetails inside
// extractCurrentMilestoneScoped below — literally the same regex, previously
// duplicated verbatim at both call sites. Composed from
// phaseHeadingPrefixSrcFor (LABEL_ONLY, no convention argument — reproduces
// the prior bare `Phase\s+` literal byte-for-byte, same non-widening
// discipline as the phase.cts counter sites) rather than routed through
// buildPhaseHeadingScanRegex, since this site needs the whole matched block
// (heading + body), not a phase-number/title capture. The one real behavior
// change here is the phase-number token itself: the prior literal admitted
// any `[\w][\w.-]*` (including non-numeric garbage); PHASE_NUMBER_TOKEN_SOURCE
// tightens it to the real phase-number grammar (digits, optional trailing
// letter, dotted subphases) — verified against real phase-number fixtures
// (plain, decimal, and bracket-tag-bearing) in tests/roadmap-parser.test.cjs.
const PHASE_HEADING_BLOCK_STRIP_RE = new RegExp(
  // #1729: `(?:\s*\([^)\n]{0,200}\))?` (OPTIONAL_PHASE_TAG_SOURCE) tolerates a pre-colon ( ) tag.
  `^#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY)}${PHASE_NUMBER_TOKEN_SOURCE}${OPTIONAL_PHASE_TAG_SOURCE}\\s*:[^\\n]*(?:\\n(?!#{1,6}\\s)[^\\n]*)*\\n?`,
  'gim',
);

/**
 * #612/#4304: the bracket-fallback candidate search for a milestone heading
 * carrying no vX.Y version token at all — the ADR-612 canonical shape
 * (`## [GSD.09] Hidden`). Tried by a caller only when the legacy
 * version-string search (`locateMilestoneHeadings`) finds nothing and the
 * project is on the bracket convention. Extracted (#4304 PR-4) from
 * `extractCurrentMilestoneScoped`'s own inline block so it and
 * `currentMilestoneRawRanges` share one heading grammar instead of each
 * re-deriving the bracket intro pattern independently, the Generative Fix
 * Divergence class #2761 documents. Byte-identical logic to the block it replaces; moving it
 * changes no behavior.
 */
function bracketFallbackHeadingMatches(
  content: string,
  version: string,
  bracketScopeConvention: string | null,
): RegExpExecArray[] {
  if (bracketScopeConvention !== 'bracket') return [];
  const vMatch = version.match(/^v(\d+)/i);
  const milestoneInt = vMatch ? parseInt(vMatch[1], 10) : NaN;
  if (!Number.isSafeInteger(milestoneInt)) return [];
  // #2761 M3: the phase-id owner supplies both the bracket intro grammar
  // and canonical pad2 spelling; `[CODE.2]` therefore cannot bound a
  // section whose phase headings the bracket grammar rejects.
  // #612: HeadingToken.offset is the line start, so require the
  // `#` there to preserve the old line-start anchor's indentation parity.
  // For every survivor, rebuilding [fullLine, fullLine] plus `.index`
  // retains the match shape and first-match order expected downstream.
  const bracketMilestoneHeadingRe = new RegExp(`^${bracketMilestoneIntroSrcFor(milestoneInt)}`, 'i');
  return tokenizeHeadings(content)
    .filter((h) => h.level <= 3 && content[h.offset] === '#' && bracketMilestoneHeadingRe.test(h.text))
    .map((h) => {
      const lineEnd = content.indexOf('\n', h.offset);
      const fullLine = content.slice(h.offset, lineEnd === -1 ? content.length : lineEnd);
      return Object.assign([fullLine, fullLine], { index: h.offset }) as RegExpExecArray;
    });
}

/**
 * #612/#4304: the milestone-heading SELECTION fallback chain — prefers the
 * canonical legacy selector (`selectMilestoneHeading`), then falls back to
 * the gated bracket candidates (`headingMatches`, already populated by
 * `bracketFallbackHeadingMatches` when the legacy selector's own internal
 * `locateMilestoneHeadings` call finds nothing) when a name-only bracket
 * milestone carries no version token for that selector to find. Shared
 * (#4304 PR-4) by `extractCurrentMilestoneScoped` and
 * `currentMilestoneRawRanges` so both agree on which heading is "the active
 * one" for a version-less bracket milestone. `headingMatches` must be
 * non-empty (every caller checks this first).
 */
function selectActiveMilestoneHeading(
  content: string,
  version: string,
  headingMatches: readonly RegExpExecArray[],
): RegExpExecArray {
  return selectMilestoneHeading(content, version)
    ?? headingMatches.find((m) => !isClosedMilestoneHeading(m[1]))
    ?? headingMatches[0];
}

/**
 * #612/#4304: resolves the bracket-aware milestone SECTION END, the
 * SELECTED heading's own bracket id, and the `bracketBoundary` predicate
 * itself — the caller reuses all three afterward (`extractCurrentMilestoneScoped`'s
 * own "earliest milestone heading" preamble scan reuses `selectedBracketId`;
 * its "(Phase Details)" section-end lookup reuses `bracketBoundary`).
 * `bracketBoundaryActive` and `currentMilestoneHeadings` are supplied by the
 * caller (not recomputed here) because both callers need them again
 * afterward for their own, divergent purposes. Shared (#4304 PR-4) by
 * `extractCurrentMilestoneScoped` and `currentMilestoneRawRanges` so a
 * version-less bracket milestone heading (`## [GSD.09] Hidden`) bounds its
 * section identically for both, instead of one of them silently running the
 * LEGACY-only (vX.Y/emoji-only) boundary rule. Byte-identical logic to the
 * block it replaces; moving it changes no behavior.
 */
function bracketAwareMilestoneSection(
  content: string,
  selected: RegExpExecArray,
  sectionStart: number,
  bracketBoundaryActive: boolean,
  currentMilestoneHeadings: readonly HeadingToken[],
): {
  sectionEnd: number;
  selectedBracketId: string | null;
  bracketBoundary: ((heading: HeadingToken) => boolean) | undefined;
} {
  // #2761 B1: a bracket heading bearing the selected milestone's own id is
  // a continuation, not a boundary. Derive the selected id once and compose
  // the shared discriminator with upstream's centralized section-end walk.
  const selectedBracketMatch = bracketBoundaryActive
    ? selected[0].match(new RegExp(`^#{1,3}\\s+\\[(${BRACKET_ID_SRC})\\]`, 'i'))
    : null;
  const selectedBracketId = selectedBracketMatch ? foldBracketId(selectedBracketMatch[1]) : null;
  const bracketBoundary = bracketBoundaryActive
    ? (heading: HeadingToken): boolean =>
      isBracketMilestoneBoundary(heading.text, heading.level, selectedBracketId)
    : undefined;
  const sectionEnd = computeMilestoneSectionEnd(
    content,
    selected[0],
    sectionStart,
    bracketBoundary,
    currentMilestoneHeadings,
  );
  return { sectionEnd, selectedBracketId, bracketBoundary };
}

/**
 * #5038: single owner for classifying a `milestone:` scalar as STATE.md spells
 * it. The frontmatter parser (FAILSAFE_SCHEMA) sees YAML null as text, so every
 * reader classifies it here. The input is an already DECODED scalar (both the
 * frontmatter path and the raw line read in `readStateMilestoneScalar` decode
 * through the same FAILSAFE loader), so a quoted `"null"` is indistinguishable
 * from a bare `null` after decoding and reads as explicit null. A decoded value
 * of `null`, `Null`, `NULL` or `~` is explicit null on both paths. A decoded
 * `null # x` (quoted on disk) is a literal version; an unquoted
 * `milestone: null # x` decodes to `null` and is an explicit null. A blank value
 * is absent, not null.
 */
function classifyMilestoneScalar(raw: string | null | undefined): { explicitNull: boolean; version: string | null } {
  if (typeof raw !== 'string') return { explicitNull: false, version: null };
  const trimmed = raw.trim();
  if (trimmed === '') return { explicitNull: false, version: null };
  if (isYamlNullScalar(trimmed)) return { explicitNull: true, version: null };
  // The input is already a DECODED scalar (#4998): a quote or ` #` inside it is
  // literal content, so the version is the trimmed text.
  return { explicitNull: false, version: trimmed };
}

/**
 * #5726: do two spellings name the same milestone version? Case-insensitive, the
 * leading `v` optional (`1.0` / `v1.0`); a suffix is significant (`v1.0-closing`
 * is a different version from `v1.0`).
 */
function sameMilestoneVersion(a: string, b: string): boolean {
  const fold = (v: string): string => v.trim().replace(/^v(?=\d)/i, '').toLowerCase();
  return fold(a) === fold(b);
}

/**
 * #4998: STATE.md's `milestone:` scalar as the frontmatter parser DECODES it.
 * The raw `^milestone:` line read captured the on-disk YAML text — quotes and
 * escapes included — and that text was re-serialized as the value, adding one
 * escape layer per `state.*` write. Falls back to a `^milestone:` line read
 * only when there is no parseable frontmatter, or its `milestone` is not text;
 * that fallback line is decoded through the same FAILSAFE loader as
 * frontmatter (#5726). Frontmatter that parses without a `milestone` key names
 * none: a `milestone:` line further down (a fenced example) is not one (#4998
 * review, Minor 5).
 */
function readStateMilestoneScalar(stateRaw: string): string | null {
  const fm = rawFrontmatterMapping(stateRaw);
  if (fm) {
    if (!Object.prototype.hasOwnProperty.call(fm, 'milestone')) return null;
    if (typeof fm['milestone'] === 'string') return fm['milestone'];
    // A non-string value keeps the pre-#4998 line read, which finds this
    // frontmatter line first.
  }
  // `[ \t]*(\S.*)` cannot cross a newline: an empty value must not borrow the next
  // line (the `---` closing the frontmatter), so it reads as absent.
  const m = stateRaw.match(/^milestone:[ \t]*(\S.*)/m);
  if (!m) return null;
  // #5726: this branch holds on-disk YAML text. Decode it with the SAME guarded
  // FAILSAFE loader the frontmatter path uses (a one-key synthetic frontmatter
  // block), so quotes, YAML escapes and a trailing ` # comment` decode identically
  // on both paths by construction. An undecodable or non-string result keeps the
  // trimmed raw text.
  const text = m[1].trim();
  const decoded = rawFrontmatterMapping(`---\nmilestone: ${text}\n---\n`);
  const value = decoded ? decoded['milestone'] : undefined;
  return typeof value === 'string' ? value : text;
}

/**
 * Extract the current milestone section from ROADMAP.md by positive lookup,
 * carrying a `scope` discriminator (ADR-3180 Decision 2) alongside the value.
 *
 * @param content - ROADMAP.md content.
 * @param cwd - Project working directory, used to read the companion STATE.md
 *   for the current `milestone:` version.
 * @param ws - #2562: workstream name, so the companion STATE.md is read from
 *   `.planning/workstreams/<ws>/` instead of the project root. Omitted (the
 *   default) preserves the prior `planningDir(cwd)` resolution exactly,
 *   including its `GSD_WORKSTREAM` env fallback.
 *
 * #3184: `extractCurrentMilestone`'s CRITICAL blast radius (200+ affected
 * symbols, 20 direct callers) means its signature and return type do not
 * change. This is the real owner; `extractCurrentMilestone` becomes a
 * one-line wrapper returning `.value` so every existing caller is untouched.
 *
 * @param phaseIdConvention - #3641: the RESOLVED `phase_id_convention`
 *   config value, threaded to `hasPhaseEntries` so the scope axis's row-8
 *   comparison recognizes bracket-convention phase entries
 *   (`### [GSD.04] 01: Name`). Optional: absent, or any value other than
 *   `'bracket'`, compiles the legacy entry grammar byte-identically — the
 *   widening engages only for a project that resolved the convention
 *   explicitly. `extractCurrentMilestone`'s wrapper deliberately does NOT
 *   expose it (its 20 callers are not the scope-axis consumers; V005's
 *   router site and `getMilestonePhaseFilter` resolve and thread it).
 */
function extractCurrentMilestoneScoped(content: string, ctx?: ProjectContext, ws?: string | null, phaseIdConvention?: string | null): { value: string; scope: Scope; unresolvedMilestone?: string; shippedMilestone?: string } {
  if (ctx !== undefined) requireProjectContext(ctx, 'extractCurrentMilestoneScoped');
  const cwd = ctx?.projectRoot;
  if (!cwd) {
    // Row 1: a deliberate unscoped read (no cwd supplied) is a real answer —
    // the caller asked for no scoping, so whole-document is COMPLETE.
    return { value: stripShippedMilestones(content), scope: SCOPE.COMPLETE };
  }

  let version: string | null = null;
  let stateAssertsNoMilestone = false;
  // #5726: set only when the version came from STATE.md's `milestone:` field,
  // not from the in-progress bullet guess below.
  let versionFromState = false;
  try {
    const statePath = path.join(planningDir(ctx, ws), 'STATE.md');
    const stateRaw = platformReadSync(statePath);
    if (stateRaw !== null) {
      const milestoneScalar = readStateMilestoneScalar(stateRaw);
      if (milestoneScalar !== null) {
        const classified = classifyMilestoneScalar(milestoneScalar);
        version = classified.version;
        versionFromState = classified.version !== null;
        stateAssertsNoMilestone = classified.explicitNull;
      }
    }
  } catch { /* ignore */ }

  // #5038: an explicit `milestone: null` is a deliberate "no milestone" — do
  // not let the in-progress bullet guess one (same stance as getMilestoneInfo).
  if (!version && !stateAssertsNoMilestone) {
    const inProgressMatch = content.match(/(?:🚧|🔄)\s*\*\*v(\d+\.\d+)\s/);
    if (inProgressMatch) {
      version = 'v' + inProgressMatch[1];
    }
  }

  const versionResolved = version !== null;
  // #3184: routed through the shared owner (was an inline copy — see the
  // twin copy in `getMilestonePhaseFilter`, the intra-owner-file duplicate
  // review caught since the drift guard exempts this file by construction).
  const versionedMilestonesPresent = hasVersionedMilestones(content);
  // #5726: STATE.md's milestone is one the ROADMAP itself marks shipped. Decided
  // below, from the heading (or archive `<summary>`) the window was actually cut
  // from, so a line that merely mentions the version cannot read as shipped.
  // Reported by the window's one owner.
  const shippedOf = (shipped: boolean): { shippedMilestone?: string } =>
    shipped && versionFromState && version !== null ? { shippedMilestone: version } : {};

  if (!version) {
    const value = stripShippedMilestones(content);
    return {
      value,
      scope: classifyMilestoneWindow({
        readable: true,
        versionResolved,
        hasVersionedMilestones: versionedMilestonesPresent,
        headingFound: false,
        windowHasPhaseEntries: hasPhaseEntries(value, phaseIdConvention),
        documentHasPhaseEntries: hasPhaseEntries(value, phaseIdConvention),
      }),
    };
  }

  const documentHasPhaseEntries = hasPhaseEntries(stripShippedMilestones(content), phaseIdConvention);
  const summaryPattern = new RegExp(
    `<summary[^>]*>([^<]*${escapeRegex(version)}[^<]*)<\\/summary>`,
    'i'
  );
  // #3184 keeps the version-heading locator single-owned. #612 adds a gated
  // bracket candidate source only when that owner finds no version-bearing
  // heading; it never replaces or re-derives the legacy lookup.
  let headingMatches = locateMilestoneHeadings(content, version);

  // #2761 B3: resolve the boundary convention independently of whether the
  // version-heading owner already selected a match. Preserve an explicitly
  // threaded convention; otherwise resolve from the same workstream whose
  // STATE/ROADMAP this call reads (#2761 B1).
  let bracketScopeConvention: string | null = phaseIdConvention ?? null;
  if (phaseIdConvention === undefined) {
    try {
      bracketScopeConvention = resolvePhaseIdConvention(ctx, ws);
    } catch { /* unresolvable convention → preserve the legacy fallback */ }
  }
  if (headingMatches.length === 0) {
    headingMatches = bracketFallbackHeadingMatches(content, version, bracketScopeConvention);
  }

  if (headingMatches.length === 0) {
    const summaryMatch = content.match(summaryPattern);
    if (summaryMatch) {
      const summaryIdx = content.indexOf(summaryMatch[0]);
      const beforeSummary = content.slice(0, summaryIdx);
      const detailsOpenIdx = beforeSummary.lastIndexOf('<details');
      if (detailsOpenIdx !== -1) {
        const afterDetails = content.slice(detailsOpenIdx);
        const closingMatch = afterDetails.match(/<\/details>/i);
        const detailsEnd = closingMatch
          ? detailsOpenIdx + (closingMatch.index ?? 0) + '</details>'.length
          : content.length;
        const anyMilestoneOrDetails = new RegExp(`^#{1,3}\\s+(?!Phase\\s+\\S)(?:${MILESTONE_LEADING_PREFIX}v\\d+\\.\\d+|✅|📋|🚧|🔄)|<details`, 'im');
        const firstMilestoneMatch = content.match(anyMilestoneOrDetails);
        const preambleCutoff = firstMilestoneMatch ? firstMilestoneMatch.index! : detailsOpenIdx;
        const preamble = stripTaggedBlocks(content.slice(0, preambleCutoff), 'details')
          // #5007 (Phase 6 / ADR-4910 §8): shared owner, see
          // PHASE_HEADING_BLOCK_STRIP_RE above.
          .replace(PHASE_HEADING_BLOCK_STRIP_RE, '')
          .replace(/^#{1,4}\s*Phase Details\b[^\n]*\n?/gim, '');
        const value = preamble + content.slice(detailsOpenIdx, detailsEnd);
        return {
          value,
          scope: classifyMilestoneWindow({
            readable: true,
            versionResolved,
            hasVersionedMilestones: versionedMilestonesPresent,
            headingFound: true,
            windowHasPhaseEntries: hasPhaseEntries(value, phaseIdConvention),
            documentHasPhaseEntries,
          }),
          ...shippedOf(archiveSummaryShipped(
            blankFencesAndComments(content).match(summaryPattern)?.[1] ?? '',
          )),
        };
      }
    }
    const value = stripShippedMilestones(content);
    const scope = classifyMilestoneWindow({
      readable: true,
      versionResolved,
      hasVersionedMilestones: versionedMilestonesPresent,
      headingFound: false,
      windowHasPhaseEntries: hasPhaseEntries(value, phaseIdConvention),
      documentHasPhaseEntries,
    });
    // #5726 (row 5): STATE.md names a milestone and the ROADMAP, which carries
    // versioned milestone headings, has none for it. `value` is then the whole
    // unshipped roadmap, so a write verb must not allocate against it. Reported
    // only here, by the window's one owner; a free-form legacy ROADMAP (no
    // versioned headings) and a bullet-guessed version stay a plain UNSCOPED.
    // The gate counts only RECOGNIZED milestone headings, so a version token in
    // a Phase title, a fence or an HTML comment does not read as a milestone.
    if (scope === SCOPE.UNSCOPED && versionFromState && hasRecognizedVersionedMilestoneHeading(content)) {
      return { value, scope, unresolvedMilestone: version };
    }
    return { value, scope };
  }

  const allMatches = headingMatches;

  const isClosed = isClosedMilestoneHeading;
  const firstMatch = allMatches[0];
  // #3184: selection collapses to the sole owner; `allMatches` is still needed
  // below (offsets, detailsMatch search), so only the selection itself routes
  // through `selectMilestoneHeading` rather than the whole block.
  const selected = selectActiveMilestoneHeading(content, version, allMatches);

  const sectionStart = selected.index;

  const bracketBoundaryActive = bracketScopeConvention === 'bracket';
  // #2761 B3: tokenize once for both the centralized section-end owner and
  // the bracket preamble scan below. This keeps both boundary decisions
  // fence-aware without restoring the local section walker retired by #3184.
  const currentMilestoneHeadings = tokenizeHeadings(content);
  const { sectionEnd, selectedBracketId, bracketBoundary } = bracketAwareMilestoneSection(
    content,
    selected,
    sectionStart,
    bracketBoundaryActive,
    currentMilestoneHeadings,
  );

  const anyMilestonePattern = new RegExp(`^#{1,3}\\s+(?!Phase\\s+\\S)(?:${MILESTONE_LEADING_PREFIX}v\\d+\\.\\d+|✅|📋|🚧)`, 'im');
  let earliestMilestoneIndex: number | null;
  if (!bracketBoundaryActive) {
    // #2761 B3: the LEGACY (non-bracket-shaped) path stays a raw
    // `content.match` — byte-identical to before this fix, including its
    // fence-blindness. That hazard is real (a fenced `## Milestone v9.0`
    // example in the preamble reads identically wrong at base, round-1, and
    // HEAD — repro12's LEGACY control) but is PRE-EXISTING and shared with
    // the ORIGINAL (pre-#612) code path, not introduced by this branch —
    // fixing it is explicitly out of scope (round-2 review's own
    // minimal-fix note).
    const versionMilestoneMatch = content.match(anyMilestonePattern);
    earliestMilestoneIndex = versionMilestoneMatch ? versionMilestoneMatch.index! : null;
  } else {
    // #2761 Major 1 (round-3 fix): on the BRACKET branch, derive the
    // version/emoji half of "earliest milestone-shaped heading" from the
    // SAME fence-aware `currentMilestoneHeadings` token list too, instead of
    // the raw `content.match` above. Round-2 (ff6bf0a8) fixed the BRACKET
    // half's fence-blindness but left THIS half a raw regex even on this
    // branch: a fenced VERSION-BEARING example heading in a bracket repo's
    // preamble (`` ```markdown\n## Milestone v9.0: Example\n``` ``, ADR-612's
    // own docs illustrate the LEGACY heading shape exactly this way) was
    // still textually the earliest match for the raw regex, winning the old
    // min() and un-suppressing a wrong persisted 75% that base correctly
    // suppressed (rv-attack3c fixture C1) — B3 fixed only the half of the
    // asymmetry it introduced, not this pre-existing half once it also
    // started reaching the bracket branch. The predicate below (`h.text`
    // against the same `/^Phase\s+\S/i` / `/v\d+\.\d+|✅|📋|🚧/i` pair
    // `computeSectionEnd` already uses) never sees a fenced heading at all,
    // because tokenizeHeadings never produces a token for one.
    //
    // Hardened post-round-3: the raw `content.match(anyMilestonePattern)`
    // this replaced was anchored `^#{1,3}\s+…` — a level cap the token loop
    // dropped entirely. A level-4+ version-bearing heading in the preamble
    // (`#### v2.0 notes`) would win this scan where the raw pattern on the
    // legacy path ignores it outright, cutting the preamble at a heading
    // neither the selector nor `isMilestoneBounded` would ever treat as a
    // milestone marker. Mirrors the depth-sanity cap
    // `isBracketMilestoneBoundary` already applies to the bracket half.
    earliestMilestoneIndex = null;
    for (const h of currentMilestoneHeadings) {
      if (h.level > 3) continue;
      if (/^Phase\s+\S/i.test(h.text)) continue;
      if (MILESTONE_LEADING_VERSION_RE.test(h.text) || /✅|📋|🚧/.test(h.text)) { earliestMilestoneIndex = h.offset; break; }
    }
  }
  if (bracketBoundaryActive) {
    // #2761 B3: scans the SAME fence-aware `currentMilestoneHeadings` token
    // list computeSectionEnd consumes, instead of a raw `content.matchAll` —
    // closes the asymmetry between the two halves of one boundary semantic.
    // Before this fix, a fenced markdown example containing a bracket
    // heading (ADR-612's own docs do exactly this) was textually the
    // earliest `#{1,3} [CODE.MM]` match, so `preambleCutoff` landed INSIDE
    // the fence, `preamble` ended with an unclosed opener, and
    // `getMilestonePhaseFilter`'s tokenizeHeadings(scope) call then saw an
    // unbalanced fence and swallowed every real heading, degrading to a
    // pass-all filter (repro11). tokenizeHeadings already strips fenced
    // lines before a heading candidate is ever produced, so a heading INSIDE
    // a fence is never a candidate here at all.
    //
    // `h.text` is ALREADY hash-stripped and trimmed (HeadingToken's own
    // shape) — isBracketMilestoneBoundary is built to consume exactly that,
    // so no `^#{1,3}\s+` re-derivation is needed (that spelling would not
    // match `h.text` — it still carries the hashes in a raw regex match).
    for (let i = 0; i < currentMilestoneHeadings.length; i++) {
      const h = currentMilestoneHeadings[i];
      let isBoundary: boolean;
      if (h.offset === sectionStart) {
        // #2761 B1 (round-3 fix): the SELECTED heading's own occurrence is
        // ALWAYS a correct earliest answer to "where does milestone content
        // begin" — bypass BOTH the same-milestone check inside
        // isBracketMilestoneBoundary (which would otherwise reject this
        // heading against ITSELF, since `selectedBracketId` is its own id)
        // and the same-id-child rule below (which would reject a genuinely
        // childless CURRENT milestone, e.g. one with no phases populated
        // yet). Without this, a same-milestone heading EARLIER than the
        // selected one (a version-less checklist/overview split, or the
        // version-bearing heading landing on the LATER half of such a
        // split — Blocker 1 round-3 cases A/B) would incorrectly win via the
        // OLD `null`-everywhere behaviour, or (with the same-milestone
        // check alone reinstated) the selected heading would incorrectly
        // reject itself and fall through to a stray, unrelated LATER
        // heading.
        isBoundary = true;
      } else if (isBracketMilestoneBoundary(h.text, h.level, selectedBracketId)) {
        // #2761 B1 (round-3 fix, Blocker 1 case D): bracket-shaped, not
        // phase-tail-shaped, and not the SAME id as the selected milestone
        // is not enough — an unrelated bracket-shaped PROSE heading
        // (`## [ADR.612] Heading convention used by this roadmap`) reads as
        // a genuine boundary by those rules alone. Require its own next
        // DEEPER heading to carry ITS bracket id too — the property every
        // genuine sibling MILESTONE has (its own phase children) and no
        // unrelated prose heading does.
        //
        // #2761 round-4 Minor 1 (docstring correction — no code change): a
        // heading rejected here (no same-id PHASE child — see
        // bracketHeadingHasMatchingChild's own comment) leaves its WHOLE
        // SUBTREE in the preamble, not merely its own inert heading text.
        // That subtree can still contain a DIFFERENT-id bracket PHASE
        // heading, which DOES form a qualified key and CAN admit a foreign
        // directory (F7: `## [GSD.01] Setup` / `### [GSD.07] 01: Foreign` —
        // no same-id child, so `[GSD.01] Setup` is not a boundary, and
        // `GSD.07-01-foreign`'s directory is admitted into the CURRENT
        // milestone's filter, reading 3/2/67%). This is NOT a regression —
        // base, round-1 and HEAD all read 3/2/67% on F7 (base via its own
        // pass-all degrade) — and it remains the declared OVER-inclusive,
        // never under-inclusive, safe direction; it is a narrower and more
        // honest claim than "contributes nothing to any phase count", which
        // is true of the candidate's OWN text but not of what its subtree
        // can carry.
        isBoundary = bracketHeadingHasMatchingChild(currentMilestoneHeadings, i);
      } else {
        isBoundary = false;
      }
      if (!isBoundary) continue;
      if (earliestMilestoneIndex === null || h.offset < earliestMilestoneIndex) {
        earliestMilestoneIndex = h.offset;
      }
      break;
    }
  }
  const preambleCutoff = earliestMilestoneIndex !== null
    ? earliestMilestoneIndex
    : firstMatch.index;
  const beforeMilestones = content.slice(0, preambleCutoff);
  // #3982: newest-first roadmaps collapse their archives into <details>
  // blocks BELOW the active milestone, whose titles live in <summary> tags —
  // not headings — so no milestone-shaped heading bounds the section walk and
  // the raw slice runs to end-of-document. Strip CLOSED milestone details
  // blocks here so the window never feeds archived phases to the
  // lowest-outstanding scan. Deliberately NOT a blanket strip: the active
  // milestone may legitimately hold its own collapsed <details> (#1341), and
  // removing that would trade this bug for the phase_count: 0 class (#557).
  // Gated on the same isClosedMilestoneHeading the file already applies to
  // <summary> lines, per the issue's prescribed narrower fix.
  const currentSection = stripClosedMilestoneDetails(content.slice(sectionStart, sectionEnd));

  // Multi-milestone roadmaps split each added milestone across two version-bearing
  // headings: a `## Phases` checklist subsection (early) and a dedicated
  // `## Milestone … (Phase Details)` section (late) holding the `### Phase N:`
  // detail headers. The scope window above stops at the next version-bearing
  // heading — the current milestone's OWN Phase Details heading — leaving those
  // detail headers outside `currentSection`. Append that section so phase
  // resolution and counting see the current milestone's phases. Anchor the lookup
  // to the SELECTED heading's specific version token (boundary-aware, so a
  // `v3.0` state does not match a `v3.0-A` sub-milestone) so sibling milestones
  // that share a version prefix do not cross-pollinate. (#730)
  const selectedVersionToken = selected[1].match(
    /v\d+(?:\.\d+)+(?:[-.][A-Za-z0-9]+)*/i,
  )?.[0];
  const detailsVersionBoundary = selectedVersionToken
    ? new RegExp(`${escapeRegex(selectedVersionToken)}(?![\\w.-])`, 'i')
    : null;
  let detailsSection = '';
  const detailsMatch = allMatches.find(
    (m) =>
      /\(Phase\s+Details\)/i.test(m[1]) &&
      !isClosed(m[1]) &&
      (!detailsVersionBoundary || detailsVersionBoundary.test(m[1])) &&
      (m.index ?? 0) >= sectionEnd,
  );
  if (detailsMatch) {
    const detailsStart = detailsMatch.index ?? 0;
    detailsSection = content.slice(
      detailsStart,
      computeMilestoneSectionEnd(content, detailsMatch[0], detailsStart, bracketBoundary, currentMilestoneHeadings),
    );
  }

  // #2947: the preamble strip removes `### Phase N:` detail headings from the
  // pre-milestone region so they don't duplicate the ones inside the selected
  // milestone section. But when the phase list lives under a non-version-bearing
  // `## Phases` heading (the shipped greenfield template's own shape) and the
  // selected version-bearing heading is a LATER progress/notes sub-heading with
  // NO phase details of its own, stripping the preamble phases silently drops
  // every phase (phase_count: 0, exit 0). Only strip preamble phase details when
  // the selected milestone section actually contains its own — otherwise the
  // preamble phases ARE this milestone's phases and must be preserved.
  // #5007 (Phase 6 / ADR-4910 §8): a pure "does this section have ANY phase
  // heading" boolean — same shape as phase.cts:1691's anyHeadingPattern
  // (composed directly from phaseHeadingPrefixSrcFor, no shared owner exposes
  // a captureless existence check), but this site's terminal token is `\S`
  // (any non-whitespace), not phase.cts:1691's `\d` — kept as `\S` to
  // reproduce this site's own prior behavior byte-for-byte rather than
  // forcing the two sites onto an identical terminal token that would be a
  // behavior change here.
  const currentSectionHasPhaseDetails = new RegExp(
    `^#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY)}\\S`,
    'im',
  ).test(currentSection);
  const preambleBase = stripTaggedBlocks(beforeMilestones, 'details');
  // #3235: the conditional wraps the REPLACE, not the pattern. This used to select between the
  // strip regex and a `/$/` sentinel, which made the do-not-strip branch an identity replacement
  // (CodeQL js/identity-replacement, alert 53) -- correct, but it left both branches sharing one
  // replacement argument, so changing `''` would silently give the no-op branch a real effect.
  // #5007 (Phase 6 / ADR-4910 §8): shared owner, see PHASE_HEADING_BLOCK_STRIP_RE above.
  const preambleWithoutPhaseDetails = currentSectionHasPhaseDetails
    ? preambleBase.replace(PHASE_HEADING_BLOCK_STRIP_RE, '')
    : preambleBase;
  // Unconditional in BOTH branches -- the #730 `Phase Details` heading strip is independent of
  // whether the selected milestone section carries phase details of its own.
  const preamble = preambleWithoutPhaseDetails.replace(/^#{1,4}\s*Phase Details\b[^\n]*\n?/gim, '');

  const value = detailsSection
    ? preamble + currentSection + '\n' + detailsSection
    : preamble + currentSection;

  return {
    value,
    scope: classifyMilestoneWindow({
      readable: true,
      versionResolved,
      hasVersionedMilestones: versionedMilestonesPresent,
      headingFound: true,
      windowHasPhaseEntries: hasPhaseEntries(value, phaseIdConvention),
      documentHasPhaseEntries,
    }),
    ...shippedOf(selectedMilestoneHeadingShipped(content, version, bracketScopeConvention)),
  };
}

/**
 * #3184: thin wrapper preserving `extractCurrentMilestone`'s exact signature
 * and return type — CRITICAL blast radius (20 direct callers), so the type
 * stays `string`. `extractCurrentMilestoneScoped` is the real owner; callers
 * that need to branch on scope opt in to it directly.
 */
function extractCurrentMilestone(content: string, ctx?: ProjectContext, ws?: string | null): string {
  if (ctx !== undefined) requireProjectContext(ctx, 'extractCurrentMilestone');
  return extractCurrentMilestoneScoped(content, ctx, ws).value;
}

/** One window per version (ADR-3180 Decision 4(c)): the version's own slice, else the current-milestone window of a free-form roadmap. Shared by milestone complete's unstarted-phase guard and the ship gate token map. */
function milestoneWindow(ctx: ProjectContext, content: string, version: string): string {
  return sliceMilestoneWindow(content, version) ?? extractCurrentMilestone(content, ctx);
}

/**
 * Same-length copy of `s` with HTML comments blanked. An unterminated `<!--`, or
 * one whose `-->` lies beyond the next heading, is bounded at the end of its own
 * line so a prose mention never hides later archives. Linear: `-->` and heading
 * lookups are cached while they stay ahead of the cursor.
 */
function blankComments(s: string): string {
  const heading = /\n#{1,6} /g;
  let out = '';
  let i = 0;
  let close = 0;
  let head = -2; // -2: heading not looked up yet (-1 means none ahead); offset 0 must still trigger the first lookup
  for (let o = s.indexOf('<!--'); o !== -1; o = s.indexOf('<!--', i)) {
    if (close !== -1 && close < o + 4) close = s.indexOf('-->', o + 4);
    if (head !== -1 && head < o) {
      heading.lastIndex = o;
      const m = heading.exec(s);
      head = m ? m.index : -1;
    }
    let end: number;
    if (close !== -1 && (head === -1 || close < head)) end = close + 3;
    else {
      end = s.indexOf('\n', o);
      if (end === -1) end = s.length;
    }
    out += s.slice(i, o) + s.slice(o, end).replace(/[^\r\n]/g, ' ');
    i = end;
  }
  return out + s.slice(i);
}

const VERSION_TOKEN = /v\d+(?:\.\d+)+(?:[-.][A-Za-z0-9]+)*/i;

/** Same-length copy of `content` with fenced blocks, inline code spans and HTML comments blanked. */
function blankCodeAndComments(content: string): string {
  // Same-length copy with fenced blocks, inline code spans and HTML comments
  // blanked (code first: a backticked `<!--` must not open a comment), so a `<details>` mentioned in prose or an example never opens or
  // closes a block.
  const lines = content.split('\n');
  const blank = (t: string): string => t.replace(/[^\r\n]/g, ' ');
  for (const f of scanFencedBlocks(lines)) {
    // An unclosed fence is bounded at the next heading, not EOF, so later archives stay visible.
    let last = f.closeLineIdx;
    if (last === -1) {
      last = lines.length - 1;
      for (let i = f.openLineIdx + 1; i < lines.length; i++) if (/^#{1,6} /.test(lines[i])) { last = i - 1; break; }
    }
    for (let i = f.openLineIdx; i <= last; i++) lines[i] = blank(lines[i]);
  }
  const joined = lines.join('\n');
  let codeBlanked = '';
  let at = 0;
  for (const sp of scanInlineCodeSpans(joined)) {
    codeBlanked += joined.slice(at, sp.start) + blank(joined.slice(sp.start, sp.end));
    at = sp.end;
  }
  return blankComments(codeBlanked + joined.slice(at));
}

/**
 * A closed milestone written as a plain heading section (no `<details>`) is archive too; the
 * active milestone's own `## v2.0 Part 2 ✅` sections are not.
 */
function plainClosedSections(content: string, overlapsActive: (start: number, end: number) => boolean, activeVersion: string | undefined): Array<{ start: number; end: number }> {
  // A closed milestone written as a plain heading section (no `<details>`) is
  // archive too. It ends at the next heading of the same or shallower level, so
  // a following `## Progress` table stays visible.
  const headingTokens = tokenizeHeadings(content);
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < headingTokens.length; i++) {
    const h = headingTokens[i];
    if (/^Phase\s+\S/i.test(h.text)) continue;
    if (!isClosedMilestoneHeading(h.text) || extractMilestoneHeadingName(h.text) === null) continue;
    let next: (typeof headingTokens)[number] | undefined;
    for (let j = i + 1; j < headingTokens.length && !next; j++) {
      const t = headingTokens[j];
      if (t.level <= h.level && !/^Phase\s+\S/i.test(t.text)) next = t;
    }
    // End before the newline that precedes `next`, so that heading stays at line start.
    const end = next ? next.offset - (content[next.offset - 2] === '\r' ? 2 : 1) : content.length;
    if (!overlapsActive(h.offset, end) && !(activeVersion && h.text.match(VERSION_TOKEN)?.[0].toLowerCase() === activeVersion)) spans.push({ start: h.offset, end });
  }
  return spans;
}

/**
 * #5553: locate every archive span in `content` (`<details>` blocks and plain closed-milestone
 * sections) that does not wrap the active milestone; `inActive` is the subset overlapping it.
 */
function scanArchiveSpans(content: string, active: Array<{ start: number; end: number }>): { spans: Array<{ start: number; end: number }>; inActive: Array<{ start: number; end: number }>; ambiguous: boolean } {
  const activeVersion = active.length > 0 ? content.slice(active[0].start, active[0].start + 300).split('\n', 1)[0].match(VERSION_TOKEN)?.[0].toLowerCase() : undefined;
  // A block whose own <summary> marks a closed milestone is an archive wherever it sits.
  const closedSummary = (at: number): boolean => {
    const m = /^<details\b[^>]{0,200}>[\s>]*<summary[^>]{0,200}>([^<]{0,300})<\/summary>/i.exec(content.slice(at, at + 800));
    return m !== null && isClosedMilestoneHeading(m[1]);
  };
  const scan = blankCodeAndComments(content);
  // Depth-aware: an outer block closes at its own `</details>`, so a nested
  // collapsed section inside an archive is masked with it.
  const spans: Array<{ start: number; end: number }> = [];
  const inActive: Array<{ start: number; end: number }> = [];
  const overlapsActive = (start: number, end: number): boolean =>
    active.some((r) => start < r.end && end > r.start);
  // Block-level tags only: a tag at line start (<=3 spaces, optionally inside a
  // blockquote `>` prefix) starts the scan of its line, and further tags on that
  // same line (a one-line `<details>...</details>`) count with it. Inline or
  // indented mentions elsewhere never count, and the bounded attribute run keeps
  // a hostile run of `<details ` linear.
  const lineStart = /^[ \t]{0,3}(?:>[ \t]{0,3})*(?=<\/?details\b)/gim;
  const anyTag = /<details\b[^>]{0,200}>|<\/details[ \t]*>/gi;
  const tags: Array<{ at: number; len: number; closer: boolean }> = [];
  for (let l = lineStart.exec(scan); l; l = lineStart.exec(scan)) {
    const from = l.index + l[0].length;
    const nl = scan.indexOf('\n', from);
    const lineEnd = nl === -1 ? scan.length : nl;
    anyTag.lastIndex = from;
    for (let t = anyTag.exec(scan); t && t.index < lineEnd; t = anyTag.exec(scan)) {
      tags.push({ at: t.index, len: t[0].length, closer: t[0][1] === '/' });
    }
    lineStart.lastIndex = Math.max(lineStart.lastIndex, lineEnd);
  }
  // Stack pairing: every closer matches its nearest opener, so each closed pair is
  // evaluated on its own (a nested archive inside an active wrapper is masked) and
  // an unmatched opener or closer is ignored instead of disabling later masking.
  const openers: number[] = [];
  const kept: Array<{ start: number; end: number }> = [];
  let paired = false;
  let strayCloser = false;
  for (const tag of tags) {
    if (!tag.closer) {
      openers.push(tag.at);
      continue;
    }
    const start = openers.pop();
    if (start === undefined) {
      // A closer with nothing to pair after an earlier pair closed: that pair may have swallowed this block's own opener.
      if (paired) strayCloser = true;
      continue;
    }
    paired = true;
    const end = tag.at + tag.len;
    // Only a block wrapping an active heading stays editable; any other block is archive, with or without a closed <summary>.
    if (active.some((r) => start <= r.start && r.start < end)) continue;
    const inRange = overlapsActive(start, end) && !closedSummary(start);
    // A collapsed block of the active range that holds the Progress table stays editable, so the row moves with the plan ticks.
    // A level-1 `# Progress` has always counted here (#5692: no behavior change), hence `levels`.
    if (inRange && findProgressSection(scan.slice(start, end), { levels: [1, 2] }) !== null) { kept.push({ start, end }); continue; }
    spans.push({ start, end });
    if (inRange) inActive.push({ start, end });
  }
  // An opener left unpaired makes the structure ambiguous when it either opens a
  // closed-summary archive that does not close on its own line (its extent is unknown) or precedes a masked
  // block in the active range (it may be that block's real wrapper, with the
  // stray tag inside). A harmless stray opener is ignored.
  const eol = (o: number): number => { const e = content.indexOf('\n', o); return e === -1 ? content.length : e; };
  const ambiguous = strayCloser || openers.some((o) => closedSummary(o) && !/<\/details/i.test(content.slice(o, eol(o)))) || (openers.length > 0 && [...inActive, ...kept].some((r) => r.start > openers[0]));
  spans.push(...plainClosedSections(content, overlapsActive, activeVersion));
  return { spans, inActive, ambiguous };
}

/** The text of the `<summary>` of the `<details>` block that `head` starts, without tags; null without one. */
function detailsSummaryText(head: string): string | null {
  const summary = /^<details\b/i.test(head) ? /<summary[^>]*>([\s\S]{0,1000}?)<\/summary>/i.exec(head) : null;
  return summary ? summary[1].replace(/<[^>]{0,200}>/g, '') : null;
}

/**
 * #5679: the milestone version that owns `offset`. An offset inside a `<details>`
 * archive (or a plain closed-milestone section) belongs to that block's
 * `<summary>` (or heading) version, wherever the block sits relative to the
 * active heading; any other offset belongs to the last milestone heading before
 * it. Blocks come from `scanArchiveSpans` (fence/comment-aware, depth-paired),
 * innermost first, so a notes block inside an archive does not hide the archive.
 * Null when neither names a version.
 */
function milestoneVersionAtOffset(content: string, offset: number): string | null {
  const containing = scanArchiveSpans(content, []).spans
    .filter((span) => span.start <= offset && offset < span.end)
    .sort((a, b) => b.start - a.start);
  for (const span of containing) {
    const head = content.slice(span.start, span.start + 1200);
    const text = detailsSummaryText(head) ?? head.split('\n', 1)[0];
    const version = text.match(VERSION_TOKEN)?.[0];
    if (version) return version;
  }
  const preceding = listMilestoneHeadings(content.slice(0, offset));
  return preceding.length > 0 ? preceding[preceding.length - 1].version : null;
}

/**
 * #5553: hide every archived `<details>` block, and every closed milestone
 * written as a plain heading section, behind a placeholder; `restore` puts them
 * back unchanged. Tag case, attributes and archive position
 * (before OR after the active milestone) do not matter, unlike a "region after
 * the last `</details>`" cut. A block stays visible only when it wraps the
 * start of a resolved active milestone range (`<details open>` around the
 * active milestone); every other block is hidden, whatever its `<summary>`
 * (none, non-closed, closed), including a collapsed block inside the active
 * range. That is deliberate for THIS write path only; the read-side
 * `stripClosedMilestoneDetails` window (#3982/#1341) is unchanged. With no
 * resolvable active milestone every block is hidden, as the old
 * last-`</details>` cut did. `ambiguous` flags unpaired tags that hide where an
 * archive ends (the caller declines); `activeRange` is the active milestone's
 * range in `visible` coordinates.
 */
function maskArchivedDetails(content: string, ctx: ProjectContext): { visible: string; restore: (edited: string) => string | null; hiddenInActive: string; ambiguous: boolean; activeRange: { start: number; end: number } | null } {
  requireProjectContext(ctx, 'maskArchivedDetails');
  if (!/<details\b/i.test(content) && !MILESTONE_CLOSED_MARKER_PATTERN.test(content)) {
    return { visible: content, restore: (edited) => edited, hiddenInActive: '', ambiguous: false, activeRange: null };
  }
  const resolved = currentMilestoneRawRanges(content, ctx);
  // A stale STATE can name a milestone whose own heading is closed (all headings closed): nothing is active, so everything shipped stays masked.
  const ranges = resolved && !isClosedMilestoneHeading(content.slice(resolved.primary.start).split('\n', 1)[0]) ? resolved : null;
  const active = ranges ? [ranges.primary, ...(ranges.details ? [ranges.details] : [])] : [];
  const { spans, inActive, ambiguous } = scanArchiveSpans(content, active);
  const blocks: string[] = [];
  // Unguessable per call: a plan filename or any other edited-in text cannot forge a marker.
  const nonce = randomBytes(8).toString('hex');
  const marker = (i: number): string => `<!-- gsd-archived-details-${nonce}-${i} -->`;
  spans.sort((x, y) => x.start - y.start || y.end - x.end);
  let visible = '';
  let last = 0;
  const hidden: Array<{ start: number; end: number; vis: number; len: number }> = [];
  for (const span of spans) {
    if (span.start < last) {
      // Nested in an already-masked span: only a partial overlap extends it.
      if (span.end <= last) continue;
      span.start = last;
    }
    blocks.push(content.slice(span.start, span.end));
    visible += content.slice(last, span.start);
    const m = marker(blocks.length - 1);
    hidden.push({ start: span.start, end: span.end, vis: visible.length, len: m.length });
    visible += m;
    last = span.end;
  }
  visible += content.slice(last);
  // One pass, so a hostile ROADMAP with thousands of blocks stays linear.
  const markerRe = new RegExp(`<!-- gsd-archived-details-${nonce}-(\\d+) -->`, 'g');
  const restore = (edited: string): string | null => {
    const seen = new Array<number>(blocks.length).fill(0);
    let bad = false;
    const restored = edited.replace(markerRe, (m, i: string) => {
      const n = Number(i);
      if (n >= blocks.length || seen[n]++ > 0) { bad = true; return m; }
      return blocks[n];
    });
    // edit dropped or duplicated a placeholder: caller must refuse rather than lose or misplace an archive
    return bad || seen.includes(0) ? null : restored;
  };
  // Blocks hidden inside the active range stay unticked, but their rows still count as present.
  const hiddenInActive = inActive.map((r) => content.slice(r.start, r.end)).join('\n');
  // Original offset -> offset in `visible`.
  const toVisible = (p: number): number => {
    let h: (typeof hidden)[number] | undefined;
    for (const x of hidden) { if (x.start < p) h = x; else break; }
    if (!h) return p;
    return p >= h.end ? h.vis + h.len + (p - h.end) : h.vis;
  };
  const activeRange = active.length > 0
    ? { start: toVisible(Math.min(...active.map((r) => r.start))), end: toVisible(Math.max(...active.map((r) => r.end))) }
    : null;
  return { visible, restore, hiddenInActive, ambiguous, activeRange };
}

/**
 * Resolve a single phase's detail-section heading (`### Phase N: …`, any level
 * 1–6, via the #2121 phase-id source) and run `edit` against ONLY that
 * section's body. Delegates to `withSection` (markdown-sectionizer.cjs), so a
 * per-phase ROADMAP edit is structurally bounded to that phase's own section —
 * it cannot escape into a sibling phase, a shipped-milestone `<details>` block,
 * or a backticked prose literal (ADR-2143 §4).
 *
 * `content` is expected to already be scoped to the current milestone's raw
 * range(s) by the caller (see `currentMilestoneRawRanges`) — `withPhaseSection`
 * composes with that milestone-level scoping rather than replacing it.
 *
 * The matched phase number must be delimited by whitespace, a colon, an
 * open-paren tag, or end-of-heading — never a bare `\b`. A trailing `\b` sits
 * between the last digit and a following `.` or letter, so it would let a
 * query for phase `1` prefix-match a decimal sub-phase heading like
 * `### Phase 1.1: Sub` or a distinct suffixed phase like `### Phase 1A: …`.
 *
 * The phase token must additionally anchor to the START of the heading text
 * (after an optional leading `[tag]`, mirroring `findRoadmapPhaseInContent`
 * below) — never merely appear anywhere in it. Without this anchor, a query
 * for phase `1` would match a SIBLING phase whose own TITLE happens to
 * mention "Phase 1" (e.g. `### Phase 3: Migrate off Phase 1 legacy pipeline`),
 * and — because `collectSection` picks the first matching heading in document
 * order — that sibling would be hijacked instead of the real Phase 1 section.
 *
 * The section body is bounded by `{ levelBounded: false }`: it ends at the
 * next ATX heading of ANY level, not merely a heading at or above the phase
 * heading's own level. Real ROADMAPs are not guaranteed to use a uniform
 * phase-heading level, so a level-bounded stop could fold a deeper sibling
 * heading (e.g. a `####` phase following a `###` phase) into this phase's
 * body and let `edit` reach into it.
 *
 * `levelBounded: true` instead keeps the phase's own non-phase `####` sub-sections
 * (a plan list under a sub-heading) in the body, still ending at the next heading
 * that opens another phase, of any level. Serves the presence check and the
 * plan-row tick writer.
 */
function withPhaseSection(
  content: string,
  phaseId: unknown,
  edit: (body: string) => string,
  levelBounded = false,
): string {
  const src = phaseMarkdownRegexSource(phaseId);
  const headingRe = new RegExp(`^\\s*(?:\\[[^\\]]{1,200}\\]\\s*)?Phase\\s+${src}(?=[\\s:(]|$)`, 'i');
  // levelBounded runs to the next same-or-higher heading, so cut at a deeper phase heading too.
  const ownBody = !levelBounded ? edit : (body: string): string => {
    const cut = body.search(/^#{1,6}[ \t]+(?:\[[^\]\n]{1,200}\][ \t]*)?Phase\s+\S/m);
    return cut === -1 ? edit(body) : edit(body.slice(0, cut)) + body.slice(cut);
  };
  return withSection(content, (h: HeadingToken) => headingRe.test(h.text), ownBody, { levelBounded });
}

// ─── Roadmap phase lookup ─────────────────────────────────────────────────────

// #2199: a bullet/checkbox phase entry, e.g. `- [ ] **Phase 36 — Authentication**`
// (the bundled roadmapper emits this in bullet-house-style ROADMAPs). The number
// is captured in group 1, the name in group 2; the separator may be an em-dash,
// en-dash, hyphen, or colon. Used as a fallback when no ATX heading matches, and
// to count phases in a milestone that uses the bullet form.
const BULLET_PHASE_LINE_PATTERN = phaseEntryRegExp(
  `Phase\\s+([\\w][\\w.-]*)(?:\\s*\\([^)\\n]{0,200}\\))?\\s*[—–:\\-]\\s*(.+?)${PHASE_ENTRY_BOLD_CLOSE_SRC}`,
  'im',
  { box: 'optional', bold: 'required' },
);

/** Build a bullet-phase-line regex pinned to a specific phase number (#2199). */
function bulletPhaseLineFor(phaseNum: unknown, phaseSource?: string): RegExp {
  const num = phaseSource ?? phaseMarkdownRegexSource(phaseNum);
  return phaseEntryRegExp(
    `Phase\\s+(${num})${OPTIONAL_PHASE_TAG_SOURCE}\\s*[—–:\\-]\\s*(.+?)${PHASE_ENTRY_BOLD_CLOSE_SRC}`,
    'im',
    { box: 'optional', bold: 'required' },
  );
}

interface RoadmapPhaseResult {
  found: boolean;
  phase_number: string;
  phase_name: string;
  goal: string | null;
  section: string;
}

function findRoadmapPhaseInContent(content: string, phaseNum: unknown, phaseSource?: string): RoadmapPhaseResult | null {
  // #1729: OPTIONAL_PHASE_TAG_SOURCE after the number tolerates a pre-colon ( ) tag.
  const headingPattern = new RegExp(
    `^(?:\\[[^\\]]{1,200}\\]\\s*)?Phase\\s+${phaseSource ?? phaseMarkdownRegexSource(phaseNum)}${OPTIONAL_PHASE_TAG_SOURCE}:\\s*(.+)$`,
    'i'
  );
  const headings = tokenizeHeadings(content);
  const headingIndex = headings.findIndex((heading) => headingPattern.test(heading.text));
  if (headingIndex === -1) return null;

  const heading = headings[headingIndex];
  const headerMatch = heading.text.match(headingPattern);
  if (!headerMatch) return null;

  const phaseName = stripInsertedMarker(headerMatch[1]);
  const nextHeading = headings.slice(headingIndex + 1).find((candidate) => candidate.level <= heading.level);
  const sectionEnd = nextHeading ? nextHeading.offset : content.length;
  const section = content.slice(heading.offset, sectionEnd).trim();

  const goalMatch = section.match(/\*\*Goal(?:\*\*:|\*?\*?:\*\*)\s*([^\n]+)/i);
  const goal = goalMatch ? goalMatch[1].trim() : null;

  return {
    found: true,
    phase_number: String(phaseNum),
    phase_name: phaseName,
    goal,
    section,
  };
}

/** The heading section of `phaseNum` in `content`, over the shared lookup sources. */
function findRoadmapPhaseSection(content: string, phaseNum: unknown): string | undefined {
  for (const source of roadmapPhaseLookupSources(phaseNum)) {
    const hit = findRoadmapPhaseInContent(content, phaseNum, source);
    if (hit) return hit.section;
  }
  return undefined;
}

// #3577: markdown-table row fallback. Mirrors the #2199 bullet fallback's
// tier — used only AFTER heading and bullet lookups fail on scoped + full
// content, so a heading with a Requirements/Goal section always wins. The row
// itself is the section (single line), the name comes from column 2.
function findRoadmapTablePhaseInContent(content: string, phaseNum: unknown): RoadmapPhaseResult | null {
  const wanted = String(phaseNum).replace(/^0+(?=.)/, '');
  for (const tr of collectTablePhaseRows(content)) {
    if (tr.id.replace(/^0+(?=.)/, '') !== wanted) continue;
    return {
      found: true,
      phase_number: String(phaseNum),
      phase_name: tr.name ?? `Phase ${tr.id}`,
      goal: null,
      section: tr.row.trim(),
    };
  }
  return null;
}

function findRoadmapBulletPhaseInContent(content: string, phaseNum: unknown, phaseSource?: string): RoadmapPhaseResult | null {
  // #2199: bullet/checkbox entry fallback (`- [ ] **Phase N — name**`). Returns
  // the single bullet line as the section (no multi-line body) — used only as a
  // last resort, AFTER heading lookup on scoped + full content has failed, so a
  // heading with a Requirements/Goal section always wins.
  const bulletMatch = content.match(bulletPhaseLineFor(phaseNum, phaseSource));
  if (!bulletMatch) return null;
  return {
    found: true,
    phase_number: String(phaseNum),
    phase_name: bulletMatch[2].trim(),
    goal: null,
    section: bulletMatch[0].trim(),
  };
}

function getRoadmapPhaseInternal(ctx: ProjectContext, phaseNum: unknown): RoadmapPhaseResult | null {
  requireProjectContext(ctx, 'getRoadmapPhaseInternal');
  if (!phaseNum) return null;
  const normalizedPhase = stripProjectCodePrefix(phaseNum);
  // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
  if (isSentinelPhaseId(normalizedPhase)) return null;
  // Resolved INSIDE the try for the same reason as getMilestoneInfo below: planningDir
  // throws a plain Error for an invalid GSD_WORKSTREAM/GSD_PROJECT segment, and resolving
  // it outside let that escape uncaught, crashing every caller for a malformed workstream
  // name. ADR-227 is explicit that throwing breaks pipeline continuity, and this read path
  // has no reason to be the exception -- it already degrades to null for every other
  // failure. Absence still returns null before any diagnostic, and when the path never
  // resolved there is nothing to name.
  let roadmapPath: string | undefined;

  try {
    roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
    if (!fs.existsSync(roadmapPath)) return null;
    const roadmapRaw = platformReadSync(roadmapPath);
    if (roadmapRaw === null) throw new Error('missing');
    const content = extractCurrentMilestone(roadmapRaw, ctx);
    const fullContent = stripShippedMilestones(roadmapRaw);

    for (const source of roadmapPhaseLookupSources(phaseNum)) {
      const scopedResult = findRoadmapPhaseInContent(content, phaseNum, source);
      if (scopedResult) return scopedResult;

      const fullResult = findRoadmapPhaseInContent(fullContent, phaseNum, source);
      if (fullResult) return fullResult;
    }

    // #2199: no ATX heading matched on scoped or full content — fall back to a
    // bullet/checkbox entry (em-dash/en-dash/hyphen/colon separator). Last resort
    // so a bullet never pre-empts a heading that carries the Requirements section.
    for (const source of roadmapPhaseLookupSources(phaseNum)) {
      const scopedBullet = findRoadmapBulletPhaseInContent(content, phaseNum, source);
      if (scopedBullet) return scopedBullet;

      const fullBullet = findRoadmapBulletPhaseInContent(fullContent, phaseNum, source);
      if (fullBullet) return fullBullet;
    }

    // #3577: last tier — a markdown-table row declaration.
    const scopedTable = findRoadmapTablePhaseInContent(content, phaseNum);
    if (scopedTable) return scopedTable;
    const fullTable = findRoadmapTablePhaseInContent(fullContent, phaseNum);
    if (fullTable) return fullTable;

    return null;
  } catch (err) {
    // Absence already returned above via existsSync; anything caught here is a read fault
    // or the synthetic missing-marker. The null is preserved exactly either way.
    if (roadmapPath !== undefined) reportUnreadableRoadmap(err, roadmapPath);
    return null;
  }
}

/**
 * Report a ROADMAP.md that exists but could not be read (#1881, ADR-1411).
 *
 * The discriminator is the errno, and it matters in the SILENT direction.
 * platformReadSync returns null for ENOENT and both callers convert that null into a
 * synthetic Error carrying no code, which lands in the same catch as a real EACCES.
 * Reporting unconditionally here would flag every project that has no ROADMAP.md yet --
 * every brand-new project -- as corrupt. A genuine read fault always carries an errno;
 * absence never does.
 *
 * The parse itself is regex over text and cannot throw, so anything reaching a catch is
 * either a read fault or that synthetic absence marker. Nothing else gets here.
 */
function reportUnreadableRoadmap(err: unknown, roadmapPath: string): void {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== 'string') return;
  warnUnusableInput({ reason: UNUSABLE_REASON.ROADMAP_UNREADABLE, source: roadmapPath });
}

// ─── Milestone info lookup ────────────────────────────────────────────────────

interface MilestoneInfo {
  version: string;
  name: string | null;
}

/**
 * Strip a leading delimiter run (whitespace, em/en-dash, colon, hyphen) from a
 * milestone-name capture. Markdown headings commonly take the shape
 * `## vX.Y — Name` or `## vX.Y: Name`; the raw capture includes the delimiter
 * because `.trim()` only removes whitespace, not punctuation. A name beginning
 * with punctuation is a delimiter-led fragment, not the curated name (#2135).
 * NOTE: do not strip `#` — a name beginning with `#` is a heading-parse failure
 * that should stay loud rather than be silently cleaned.
 */
function stripLeadingDelimiter(s: string): string {
  return s.replace(/^[\s—–:-]+/, '').trim();
}

/**
 * #4134/#4433 (§7.2 rule 6 floor, applied symmetrically): a captured "name"
 * with no letter or digit anywhere is heading/bullet STRUCTURE, not a curated
 * name — e.g. the trailing `)` a name-then-version heading leaves after its
 * version token, or a malformed 🚧-bullet whose only content past the version
 * is punctuation (`---`, `***`, a lone `:`). #4134 fixed this for
 * `extractMilestoneHeadingName`'s heading path only; #4433 found the sibling
 * 🚧-bullet capture (`getMilestoneInfo`'s `listMatch`) and the no-STATE.md
 * fallback (`inProgressMatch`) both skipped straight to a bare truthiness
 * check, so a punctuation-only bullet name passed through as a real one. This
 * is now the SOLE name-validity predicate — every capture site in this file
 * calls it instead of re-deriving the character class. A name that merely
 * CONTAINS punctuation is unaffected; digits alone qualify.
 */
function hasNameableContent(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s);
}

/** `text` without its closed bracketed groups, nested ones included. An unclosed bracket stays with its text. */
function withoutBracketedGroups(text: string): string {
  const out: string[] = [];
  const open: number[] = [];
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') open.push(out.length);
    const start = ch === ')' || ch === ']' || ch === '}' ? open.pop() : undefined;
    if (start === undefined) out.push(ch);
    else out.length = start;
  }
  return out.join('');
}

/**
 * #7459 (#4316): true when a milestone name only holds the name's place: the word
 * `milestone` or an unfilled template slot, with nothing but emphasis, status
 * markers, bracketed groups, punctuation and status words around it.
 */
function isPlaceholderMilestoneName(name: string): boolean {
  const plain = name.replace(/[*`✅📋🚧]|(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/gu, '').trim();
  const head = /^[Mm][Ii][Ll][Ee][Ss][Tt][Oo][Nn][Ee](?![\p{L}\p{N}_-])/u.exec(plain)
    ?? /^(?:\[(?:Milestone )?Name\]|\{(?:Milestone )?Name\}|\{\{MILESTONE_NAME\}\})/.exec(plain);
  if (head === null) return false;
  const rest = withoutBracketedGroups(plain.slice(head[0].length))
    // phase-id-owner: whole-word boundaries around status words, not a test of whether a name has content
    .replace(/(?<![\p{L}\p{N}])(?:ACTIVE|CURRENT|NEXT|PLANNED|IN[\s-]+PROGRESS|CLOSED|COMPLETE|SHIPPED)(?![\p{L}\p{N}])/giu, '');
  return !hasNameableContent(rest);
}

/** True when a derived `milestone_name` may replace a stored one: not empty, not punctuation-led, not a placeholder. */
function looksLikeMilestoneName(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && !/^[\s—–:-]/.test(value) && !isPlaceholderMilestoneName(value);
}

/**
 * #3216 (ADR-3180 §7.2's "Name extraction — pinned rule"): the sole "milestone
 * heading text → version + curated name" rule. Strips everything through the
 * heading's OWN version token — NOT necessarily a version a caller is
 * separately asking about (a `v2.0` STATE selecting a `## v2.0.1 — Portability`
 * heading yields the name `Portability`, never `.1 — Portability`) — then ONE
 * leading delimiter and surrounding whitespace via `stripLeadingDelimiter`.
 * `(` is an ordinary name character and is never a terminator (#3171). Shared
 * by `listMilestoneHeadings` and `getMilestoneInfo` so this rule has exactly
 * one implementation. Returns `null` when `headingText` carries no version
 * token at all (e.g. a non-milestone heading reached this by mistake).
 *
 * #4134 (§7.2 rule 6 floor): the rule's direction assumes version-then-name.
 * A name-then-version heading (`# Roadmap: Project — Name (v1.13)`) leaves a
 * punctuation fragment (`)`) after the token; a remainder with no letter or
 * digit anywhere is heading structure, not a curated name, and is refused as
 * `name: null` so callers report the honest rule-6 answer instead of
 * fabricating garbage. Names that merely CONTAIN punctuation are unaffected.
 *
 * @param expectedVersion - When the caller already knows the exact version it
 *   is looking for (the STATE-anchored `getMilestoneInfo` path, which located
 *   this heading via `selectMilestoneHeading(roadmap, stateVersion)`), pass it
 *   here so the "own version token" is found by anchoring to that KNOWN
 *   literal (escaped, then extended by the same dash/dot continuation grammar
 *   for the row-16/17 sub-milestone cases) instead of independently
 *   re-deriving a version-shaped pattern from scratch. `listMilestoneHeadings`
 *   (version-agnostic enumeration — no target version exists) omits this and
 *   keeps the generic re-derivation. Anchoring on the known literal is what
 *   makes a hostile STATE `milestone:` value (regex metacharacters, single-
 *   segment `vN`, a literal `$&`/`$1`) resolve correctly: the generic pattern
 *   only recognizes the real GSD version grammar and stops early on anything
 *   outside it, leaving hostile characters in the extracted "name".
 */
function extractMilestoneHeadingName(
  headingText: string,
  expectedVersion?: string,
): { version: string; name: string | null } | null {
  const versionMatch = expectedVersion
    // Anchor to the KNOWN literal version, then extend across any immediate
    // dash/dot continuation the heading's OWN token carries beyond it (e.g.
    // requested v8.0 -> heading's own v8.0-B; requested v2.0 -> v2.0.1).
    // `.match()` here — never `.replace()` — so a `$&`/`$1`-bearing version
    // is located as a literal substring and never interpreted as a
    // String.replace() substitution pattern.
    ? headingText.match(new RegExp(`${escapeRegex(expectedVersion)}(?:[-.][A-Za-z0-9]+)*`, 'i'))
    // No known target: re-derive a version-shaped token generically. `v3` /
    // `v3.3` / `v3.3.3` must all resolve to themselves (§7.2), so the dotted
    // continuation is zero-or-more, not one-or-more.
    : headingText.match(/v\d+(?:\.\d+)*(?:[-.][A-Za-z0-9]+)*/i);
  if (!versionMatch) return null;
  const version = versionMatch[0];
  const afterVersion = headingText.slice((versionMatch.index ?? 0) + version.length);
  // Amendment (§7.2 pinned rule): after stripping the leading delimiter, also
  // strip a trailing run of status markers (✅ 📋 🚧) plus surrounding
  // whitespace — the marker is already carried structurally by `closed`, so
  // duplicating it inside `name` (e.g. "Old ✅") is redundant and wrong. Only
  // these three markers, only at the end; a marker inside a name is untouched.
  const candidate = stripLeadingDelimiter(afterVersion).replace(/\s*(?:[✅📋🚧]\s*)+$/, '') || null;
  // #4134 (§7.2 rule 6 floor): a "name" with no letter or digit anywhere is
  // heading structure, not a curated name. The pinned rule takes everything
  // AFTER the version token, so a name-then-version heading (`# Roadmap:
  // Project — Name (v1.13)` — the shape a first-ever ROADMAP.md drifts into)
  // leaves exactly `)` there, which used to be returned as a COMPLETE-scope
  // name and propagated into init.* output and STATE.md. Refuse it: callers
  // already report the honest rule-6 answer (version kept, `name: null`,
  // scope TRUNCATED) for an unresolvable name. A name that merely CONTAINS
  // punctuation is untouched — `(` is an ordinary name character (#3171) —
  // and digits alone qualify (`## v4.0 — 42` is the name `42`).
  const name = candidate !== null && hasNameableContent(candidate) ? candidate : null;
  return { version, name };
}

/**
 * #3216 (epic #3180 §7.2, "Milestone identity"): which milestone is current,
 * and what is it called. Binds to the canonical `locateMilestoneHeadings` /
 * `listMilestoneHeadings` / `extractMilestoneHeadingName` owners and deletes
 * both hand-rolled heading regexes this function used to carry — the
 * level-blind STATE-version regex (#3197) and the unanchored fallback regex
 * (#3171) — so the class of defect they produced ("### Phase N: … v3.3 …"
 * read as milestone `v3.3`; a name truncated at `(`) is structurally
 * unrepresentable rather than merely fixed on this one copy.
 *
 * Never throws (#2245) — the outer try/catch returns `{value: null, scope:
 * UNREADABLE}` on any failure, preserving `state.cts:1663`'s "this wrapper
 * could never be triggered" invariant. Absence (ENOENT) is silent (#1881,
 * ADR-1411); a genuine read fault (e.g. EACCES) still reports via
 * `reportUnreadableRoadmap`, which discriminates on the errno exactly as
 * before.
 *
 * The `{version:'v1.0', name:'milestone'}` default this function used to
 * return on every unresolved path is DELETED per §7.2 rule 4 — it was
 * output-identical to a successful read of a genuine v1.0 project. Every
 * unresolved path now returns a `scope` other than `COMPLETE` instead.
 */
/**
 * #3216 review Finding 2: `getMilestoneInfo`'s `{ value, scope }` return shape
 * was hand-built as an inline object literal at every return point — factored
 * out once so the shape itself cannot drift between call sites.
 *
 * #7459 (#4316): the one place a placeholder name becomes `name: null`. The
 * scope is left as the branch chose it: callers pick an archive folder by it.
 */
function scoped(value: MilestoneInfo | null, scope: Scope): { value: MilestoneInfo | null; scope: Scope } {
  const placeholder = value !== null && value.name !== null && isPlaceholderMilestoneName(value.name);
  return { value: placeholder ? { ...value, name: null } : value, scope };
}

function getMilestoneInfo(ctx?: ProjectContext): { value: MilestoneInfo | null; scope: Scope } {
  // An absent context (undefined or null, as before for a falsy root) stays the documented UNREADABLE answer, so this
  // function still never throws for a missing root; a present value must be a resolved context, so a hand-built string
  // fails loud at the boundary, as every converted verb does.
  if (ctx != null) requireProjectContext(ctx, 'getMilestoneInfo');
  const cwd = ctx?.projectRoot;
  // Declared here but RESOLVED INSIDE the try, so the catch can name the file without
  // moving planningDir() out of the protected region. planningDir throws a plain Error
  // for an invalid GSD_WORKSTREAM/GSD_PROJECT segment, and hoisting the call let that
  // escape uncaught — breaking the invariant #2245 relies on, that this function never
  // throws. When the path never resolved there is nothing to name, so the diagnostic is
  // skipped and the default is returned exactly as before.
  let roadmapPath: string | undefined;
  try {
    if (!cwd) return scoped(null, SCOPE.UNREADABLE);

    roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
    const roadmap = platformReadSync(roadmapPath);
    if (roadmap === null) throw new Error('missing');

    let stateVersion: string | null = null;
    // #5038: true only when the `milestone:` key is PRESENT and classifies as
    // an explicit null (any spelling classifyMilestoneScalar accepts), as
    // opposed to ABSENT. Gates the ROADMAP auto-derivation fallback, which
    // only bootstraps a milestone for a project that never mentioned one.
    let explicitlyNoMilestone = false;
    if (cwd) {
      try {
        const statePath = path.join(planningDir(ctx), 'STATE.md');
        const stateRaw = platformReadSync(statePath);
        if (stateRaw !== null) {
          const milestoneScalar = readStateMilestoneScalar(stateRaw);
          if (milestoneScalar !== null) {
            const classified = classifyMilestoneScalar(milestoneScalar);
            explicitlyNoMilestone = classified.explicitNull;
            stateVersion = classified.version;
          }
        }
      } catch {
        /* best-effort (#2245 audit): platformReadSync re-throws for a non-ENOENT
         * failure (e.g. EACCES) reading STATE.md. Consulting STATE.md's
         * `milestone:` field is an OPTIONAL enhancement here — on failure this
         * function already falls back to ROADMAP-only heuristics below, the
         * same fallback path taken when STATE.md simply doesn't exist. */
      }
    }

    if (stateVersion) {
      const escapedVer = escapeRegex(stateVersion);

      // #2135: consult the 🚧 name-bearing marker FIRST. It is the only construct
      // guaranteed to carry the milestone's curated name adjacent to its version
      // (the active-milestone bullet). A `##` heading is often nameless
      // ("## vX.Y — Active Milestone") and, when unanchored, was matched
      // spuriously on a copy quoted inside backticks in this very bullet.
      // #3216 fix (progressMarkerBulletIsConsultedBeforeHeading): the version
      // is commonly wrapped in its OWN bold pair — `🚧 **v3.3** Name` — so a
      // trailing `\*?\*?` after the version (mirroring the leading one) is
      // required before the `\s+` that anchors the name capture; without it
      // the closing `**` sits between the version and the required whitespace
      // and the whole match fails, silently falling through to the heading.
      const listMatch = roadmap.match(
        new RegExp(`🚧\\s*\\*?\\*?${escapedVer}\\*?\\*?\\s+([^*\\n]+)`, 'i')
      );
      if (listMatch) {
        const name = stripLeadingDelimiter(listMatch[1]);
        if (name && hasNameableContent(name)) return scoped({ version: stateVersion, name }, SCOPE.COMPLETE);
      }

      // #3216: heading selection routes through the shared owner
      // (`selectMilestoneHeading` — locate → prefer-non-closed, mirroring
      // `sliceMilestoneWindow`), deleting the level-blind `^##…` regex (#3197)
      // and the unanchored `[:\s]+([^\n(]+)` name capture that truncated at a
      // parenthetical (#3171). A CLOSED/shipped heading is not "current" (row
      // 5) — it falls through to the TRUNCATED return below exactly as a
      // missing heading would.
      const selected = selectMilestoneHeading(roadmap, stateVersion);
      if (selected) {
        const headingText = selected[1].replace(/^#{1,3}\s+/, '');
        if (!isClosedMilestoneHeading(headingText)) {
          // #3216 fix: pass the KNOWN stateVersion so name extraction anchors
          // to it (see extractMilestoneHeadingName's `expectedVersion` doc) —
          // fixes single-segment versions (`v3`, no dot) and hostile STATE
          // values (regex metacharacters, literal `$&`/`$1`) that the generic
          // re-derivation used by listMilestoneHeadings cannot recognize.
          const extracted = extractMilestoneHeadingName(headingText, stateVersion);
          if (extracted && extracted.name) {
            return scoped({ version: stateVersion, name: extracted.name }, SCOPE.COMPLETE);
          }
        }
      }

      // Version is known (STATE.md), but no name-bearing evidence resolved:
      // no 🚧 bullet, no usable heading (absent, phase-only-excluded, shipped,
      // or heading-but-nameless). §7.2 rule 4 — never fabricate a name.
      return scoped({ version: stateVersion, name: null }, SCOPE.TRUNCATED);
    }

    // #5038: an explicit null is a deliberate "no milestone"; do not let the
    // auto-derivation fallback below replace it with a guessed version.
    if (explicitlyNoMilestone) {
      return scoped(null, SCOPE.UNSCOPED);
    }

    // No STATE.md version. The 🚧 in-progress bullet is still consulted first
    // (unchanged from the pre-#3216 fallback).
    const inProgressMatch = roadmap.match(/🚧\s*\*\*v(\d+(?:\.\d+)+)\s+([^*]+)\*\*/);
    if (inProgressMatch) {
      const inProgressName = inProgressMatch[2].trim();
      if (hasNameableContent(inProgressName)) {
        return scoped(
          { version: 'v' + inProgressMatch[1], name: inProgressName },
          SCOPE.COMPLETE,
        );
      }
    }

    // #3216: enumerate every OPEN (non-shipped) milestone heading via the
    // shared owner and take the first in document order — deletes the
    // unanchored `/## (?!.*✅).*v(\d+(?:\.\d+)+)[:\s]+([^\n(]+)/` fallback
    // regex (#3171/#3197), whose `## ` prefix matched starting at the SECOND
    // `#` of a `### Phase N: …` heading.
    const cleaned = stripShippedMilestones(roadmap);
    const openHeadings = listMilestoneHeadings(cleaned).filter((h) => !h.closed);
    if (openHeadings.length > 0) {
      const first = openHeadings[0];
      if (first.name) {
        return scoped({ version: first.version, name: first.name }, SCOPE.COMPLETE);
      }
      return scoped({ version: first.version, name: null }, SCOPE.TRUNCATED);
    }

    // No usable milestone heading anywhere. A version token mentioned ONLY
    // inside an excluded `### Phase N: … vX.Y …` heading is not evidence
    // (#3197) and must not be reported as if it were a real version — value
    // stays null, scope UNSCOPED. A version token mentioned OUTSIDE any Phase
    // heading (prose, a bullet, a non-milestone heading) is weak-but-real
    // evidence — version retained, name null, scope TRUNCATED.
    const withoutPhaseHeadingLines = cleaned.replace(/^#{1,4}\s*Phase\s+\S[^\n]*$/gim, '');
    const bareVersionMatch = withoutPhaseHeadingLines.match(/v\d+(?:\.\d+)+/i);
    if (bareVersionMatch) {
      return scoped({ version: bareVersionMatch[0], name: null }, SCOPE.TRUNCATED);
    }

    // Free-form legacy ROADMAP with no version anywhere reachable, OR the
    // only version-bearing heading was a `### Phase N` heading. §7.1's
    // "free-form is COMPLETE" governs WINDOWING (whole document is the
    // window); identity has no version to report and must not invent one.
    return scoped(null, SCOPE.UNSCOPED);
  } catch (err) {
    // This function has no existsSync guard, so an absent ROADMAP arrives here too, as a
    // synthetic Error with no errno. Only a real read fault is reported; `value: null` is
    // returned unchanged either way, and a plausible-looking default needs the diagnostic
    // more than an empty sentinel does, not less (ADR-1411).
    if (roadmapPath !== undefined) reportUnreadableRoadmap(err, roadmapPath);
    return scoped(null, SCOPE.UNREADABLE);
  }
}

// ─── Milestone phase filter ───────────────────────────────────────────────────

type MilestonePhaseFilter = ((dirName: string) => boolean) & {
  phaseCount: number;
  missingExplicitVersion: boolean;
  /**
   * #2562: true only when `versionOverride` was supplied AND a matching
   * milestone section was located, i.e. the phase set really is scoped to that
   * one milestone. False for the whole-roadmap (unversioned) shape, where
   * `phaseCount` spans the project's lifetime and must NOT be read as a
   * current-milestone denominator.
   */
  versionScoped: boolean;
  /**
   * #2562: true when `versionOverride`'s milestone section was LOCATED in the
   * ROADMAP, independent of whether it turned out to declare any phases.
   * `versionScoped` cannot answer that question — a located-but-empty section
   * falls through to the zero-count pass-all filter below, which resets
   * `versionScoped` to false, making "milestone absent" and "milestone present
   * but not yet populated" indistinguishable. They are not the same state: the
   * second is a real, empty current milestone, and a caller that treats it as
   * "unscoped" silently reports the project's whole phase history as if it were
   * the current milestone's.
   */
  versionSectionFound: boolean;
  /**
   * #3184 (ADR-3180 Decision 2): the same window-classification carried by
   * `extractCurrentMilestoneScoped`. The filter's FUNCTION behavior is
   * UNCHANGED by this field — pass-all still passes all; a destructive
   * consumer (`cmdMilestoneComplete`) reads `scope` to refuse instead.
   */
  scope: Scope;
};

/**
 * Returns a filter function that checks whether a phase directory belongs
 * to the current milestone based on ROADMAP.md phase headings.
 *
 * @param cwd - Project working directory.
 * @param versionOverride - Optional version string to scope the phase filter
 *   to a specific milestone (e.g. 'v1.2').
 * @param phaseIdConvention - The resolved `phase_id_convention` config value.
 *   When `'milestone-prefixed'`, a deprecation warning is emitted for
 *   free-form ROADMAPs that lack versioned milestone headings. When absent or
 *   any other value, the warning is suppressed — legacy/default projects must
 *   never see spurious warnings.
 * @param ws - #2562: workstream name, so the ROADMAP/STATE pair is read from
 *   `.planning/workstreams/<ws>/` instead of the project root. Required by any
 *   caller that iterates workstreams (it cannot set `GSD_WORKSTREAM` per
 *   iteration). Omitted (the default) preserves the prior `planningDir(cwd)`
 *   resolution exactly, including its `GSD_WORKSTREAM` env fallback — every
 *   pre-#2562 call site is unaffected.
 */
function getMilestonePhaseFilter(ctx: ProjectContext, versionOverride?: string | null, phaseIdConvention?: string | null, ws?: string | null, context?: ReturnType<typeof phaseIdModule.phaseDirectoryContext>): MilestonePhaseFilter {
  requireProjectContext(ctx, 'getMilestonePhaseFilter');
  const milestonePhaseNums = new Set<string>();
  // #612: the milestone-QUALIFIED form (`{CODE}.{MM}-{PP}`) of each in-scope
  // bracket heading, kept in its OWN set — deliberately not in
  // milestonePhaseNums. A qualified id ALWAYS contains a hyphen, so putting one
  // there would flip `roadmapUsesHyphenedIds` below on EVERY bracket repo, which
  // swaps `numericRe` to the continuation-segment variant and silently moves the
  // LEGACY dir path. Separate set; `phaseCount` is unchanged.
  //
  // Stated exactly, because the narrower claim is the true one: this keeps
  // QUALIFIED IDS out of that flag's input, not hyphens in general. A heading
  // whose TOKEN carries its own hyphen (`### [GSD.02] Phase 02-01:`) still flips
  // it through milestonePhaseNums — as it also does at base, which matches that
  // spelling through the un-widened intro. See the token-hyphen guard below.
  const milestoneQualifiedIds = new Set<string>();
  // Hoisted out of the try so the DIR side can select the same grammar the
  // HEADING side selected. The two halves of this one filter reading different
  // conventions is exactly the defect the bracket branch below closes.
  let headingConvention: string | null | undefined;
  let missingExplicitVersion = false;
  let versionScoped = false;
  let versionSectionFound = false;
  let scope: Scope = SCOPE.UNREADABLE;
  try {
    const roadmapPath = path.join(planningDir(ctx, ws), 'ROADMAP.md');
    const roadmapContent = platformReadSync(roadmapPath);
    if (roadmapContent === null) throw new Error('missing');
    const scopedResult = extractCurrentMilestoneScoped(roadmapContent, ctx, ws, phaseIdConvention);
    let roadmap = scopedResult.value;
    // Default: the filter's window IS extractCurrentMilestoneScoped's own
    // window (reused verbatim, not re-derived — ADR-3180 Decision 4c).
    // Overwritten below when `versionOverride` scopes to a DIFFERENT window.
    scope = scopedResult.scope;

    // #3184: routed through the shared owner (was an inline copy — see the
    // twin copy in `extractCurrentMilestoneScoped`, the intra-owner-file
    // duplicate review caught since the drift guard exempts this file by
    // construction).
    const hasVersionedMilestonesGlobal = hasVersionedMilestones(roadmapContent);
    const hasPhaseHeadings = /#{2,4}\s*(?:\[[^\]]{1,200}\]\s*)?Phase\s+[\w]/i.test(roadmapContent);
    if (!hasVersionedMilestonesGlobal && hasPhaseHeadings && phaseIdConvention === 'milestone-prefixed') {
      console.warn(
        '[gsd] Deprecated: free-form ROADMAP.md detected (no versioned milestone headings). ' +
        'The project has phase_id_convention set to "milestone-prefixed" in config.json but the ' +
        'ROADMAP does not use versioned milestone headings. Run `gsd-tools roadmap upgrade --convention milestone-prefixed` to migrate (dry-run by default).'
      );
    }

    if (versionOverride) {
      // #3184: route the whole "locate headings -> pick the active one ->
      // section-end" composition through the single owner (sliceMilestoneWindow)
      // instead of assembling it here. This branch used to be a bare `.match()`
      // — first hit, no closed-heading skip, no version-token boundary — and a
      // review pass caught it independently re-composing the SAME primitives
      // `cmdMilestoneComplete`'s guard composed, disagreeing on closed-heading
      // skipping. Now both sites call one function. Boundary-matched
      // (`(?![\w.-])`) and closed-heading-skipping is a declared Tier-2 change
      // affecting every caller that passes `versionOverride`: `roadmap.analyze`
      // / `milestone complete` (this module, `cmdMilestoneComplete` in
      // milestone.cts), `inspectWorkstream` (workstream-inventory.cts:518,
      // via `currentVersion`), and `buildStateFrontmatter` (state.cts:1700,
      // via `storedMilestone`).
      const sliced = sliceMilestoneWindow(roadmapContent, versionOverride);

      const documentHasPhaseEntries = hasPhaseEntries(stripShippedMilestones(roadmapContent), phaseIdConvention);

      if (sliced !== null) {
        versionScoped = true;
        versionSectionFound = true;
        roadmap = sliced;
      } else {
        const escapedVersion = escapeRegex(versionOverride);
        const versionInSummary = new RegExp(`<summary[^>]*>[^<]*${escapedVersion}[^<]*<\\/summary>`, 'i').test(roadmapContent);
        if (hasVersionedMilestonesGlobal && !versionInSummary) {
          roadmap = '';
          missingExplicitVersion = true;
        }
        // else: version appears only inside a `<summary>`, or there are no
        // versioned milestones anywhere — `roadmap` keeps
        // extractCurrentMilestoneScoped's own (STATE-scoped) result, matching
        // the pre-existing summary-block / free-form fallback shape.
      }

      scope = classifyMilestoneWindow({
        readable: true,
        versionResolved: true,
        hasVersionedMilestones: hasVersionedMilestonesGlobal,
        headingFound: sliced !== null,
        windowHasPhaseEntries: hasPhaseEntries(roadmap, phaseIdConvention),
        documentHasPhaseEntries,
      });
    }

    // Resolve once, then thread the same answer through the shared scan and
    // directory matcher. Resolve an omitted value from this call's `ws`;
    // explicit null still means "resolved and non-bracket." A split convention
    // would widen the ROADMAP side while leaving bracket directories unmatched.
    headingConvention = phaseIdConvention === undefined
      ? resolvePhaseIdConvention(ctx, ws)
      : phaseIdConvention;
    // #3262 remains the single owner of the phase-set scan. #612 extends its
    // return with qualified bracket ids rather than restoring the superseded
    // inline duplicate this commit was originally written against.
    const scanned = scanMilestonePhaseIdSets(roadmap, headingConvention, context);
    for (const id of scanned.ids) milestonePhaseNums.add(id);
    for (const qualified of scanned.qualifiedIds) milestoneQualifiedIds.add(qualified);
  } catch {
    /* best-effort (#2245 audit): the real throw source is platformReadSync
     * at the top of this try (re-throws for a non-ENOENT read failure). On
     * any failure milestonePhaseNums stays empty, which below already
     * degrades to the same pass-all filter this function returns when a
     * ROADMAP genuinely has zero recognizable phase headings — a safe,
     * non-corrupting (over-inclusive, never under-inclusive) degrade.
     * #3184: `scope` was set to SCOPE.UNREADABLE before the try (row 2) and
     * is left as-is here — the read/parse fault IS the unreadable case. */
  }

  if (milestonePhaseNums.size === 0) {
    const passAll = (() => true) as unknown as MilestonePhaseFilter;
    passAll.phaseCount = 0;
    passAll.missingExplicitVersion = missingExplicitVersion;
    passAll.versionScoped = false;
    // #2562: preserved through the pass-all degrade precisely BECAUSE
    // `versionScoped` is reset here — this is the only surviving evidence that
    // the current milestone exists in the ROADMAP and simply has no phases yet.
    passAll.versionSectionFound = versionSectionFound;
    // #3184: the filter's FUNCTION behavior is unchanged — pass-all still
    // passes all. `scope` is the decidable signal a destructive consumer
    // reads to refuse instead (ADR-3180 Decision 3's two-tier policy).
    passAll.scope = scope;
    return passAll;
  }

  function normalizePhaseIdSegments(id: string): string {
    return id.split('-').map(seg => seg.replace(/^0+(?=\d)/, '') || '0').join('-');
  }

  // #2562: derive BOTH sides of every membership comparison from
  // normalizePhaseIdSegments. This set previously inlined a byte-identical
  // second copy of that logic — the drift-prone shape this issue is about.
  const normalized = new Set(
    [...milestonePhaseNums].map(n => normalizePhaseIdSegments(n).toLowerCase())
  );

  const roadmapUsesHyphenedIds = [...normalized].some(n => n.includes('-'));
  // #3213: longest-first so a hyphenated declared ID (e.g. "proj-42") is tested
  // before a prefix of it (e.g. "proj") in the segment-boundary membership loop
  // below — otherwise the shorter id would admit a dir that belongs to the longer.
  const normalizedIdsLongestFirst = [...normalized].sort((a, b) => b.length - a.length);
  // #2043: milestone-prefixed sub-phase components must be zero-padded — so a
  // single-digit slug word after the phase
  // number (e.g. dir "46-6-rs-…") captures "46" and is not silently excluded from
  // the milestone as a bogus "46-6" id. #2232: the continuation width is exactly 2
  // (PHASE_CONTINUATION_SEGMENT_SOURCE), so a year-leading slug word (dir
  // "14-2026-photos-…") captures "14" and is not excluded as a bogus "14-2026" id.
  // Built via new RegExp (no /i — the [A-Za-z] letter class does real case handling).
  const numericRe = roadmapUsesHyphenedIds
    ? new RegExp(
        `^0*(\\d+[A-Za-z]?(?:-${phaseIdModule.PHASE_CONTINUATION_SEGMENT_SOURCE}[A-Z]?)*(?:\\.\\d+)*)(?=-|$)`,
      )
    // phase-id-owner: the [A-Za-z] letter class does real case handling here — this regex carries NO /i flag; kept literal, not source-byte-equal to the canonical PHASE_NUMBER_TOKEN_SOURCE.
    : /^0*(\d+[A-Za-z]?(?:\.\d+)*)/;

  const customKeys = context?.phaseNaming === 'custom' && headingConvention !== 'bracket'
    ? new Set([...milestonePhaseNums].map(id => phaseIdModule.phaseKeyFromToken(id, context))) : null;

  function isDirInMilestone(dirName: string): boolean {
    if (customKeys) return customKeys.has(phaseIdModule.phaseKeyFromDir(dirName, headingConvention, context));
    // #612: the DIR side of this filter, selected by the same convention the
    // heading side selected. Without it the heading scan's new bracket reach was
    // half a fix: `milestonePhaseNums` became non-empty, so the pass-all degrade
    // stopped firing, but no bracket directory could satisfy the three legacy
    // checks below (numericRe fails on `GSD.02-05-five`, the custom-id match
    // captures the project code `GSD`, and stripProjectCodePrefix does not strip
    // a dotted prefix) — so EVERY bracket directory was rejected and
    // completed_phases / total_plans / completed_plans / percent collapsed to 0
    // while `state sync` went on writing a percent off the unfiltered disk.
    //
    // Matching is delegated to phaseTokenMatches against the milestone-QUALIFIED
    // id, not the bare token: READING-B puts the milestone in the bracket, so
    // `GSD.01-01-old-one` and `GSD.02-01-one` share the token `01` and only the
    // qualified key separates them. That is the scoping this filter exists to do.
    // ADDITIVE: on a miss we fall through to the three legacy checks, so a
    // bracket repo carrying legacy-shaped directories reads exactly as before.
    if (headingConvention === 'bracket') {
      for (const qualified of milestoneQualifiedIds) {
        if (phaseTokenMatches(dirName, qualified, 'bracket')) return true;
      }
    }
    const m2 = dirName.match(numericRe);
    if (m2 && normalized.has(normalizePhaseIdSegments(m2[1]).toLowerCase())) return true;
    // #3213: segment-boundary membership test, scoped to LETTER-LEADING (custom-
    // ID) directories only. The prior greedy capture
    // `^([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)` swallowed the WHOLE hyphenated
    // directory name (A-tool-output-contract was captured as
    // "A-tool-output-contract", not "A"), so every letter-named phase directory
    // (Phase A:..Phase L: — GSD's own convention, ADR-612 first-class non-numeric
    // IDs) fell out of the milestone and counts were silently fabricated over
    // whatever numeric directory survived. A letter-leading directory belongs if
    // its lowercased name EQUALS a declared phase ID, or BEGINS with that ID
    // followed by "-" (so "A-tool-output-contract" matches ID "a";
    // "PROJ-42-description" matches ID "proj-42"; "AB-combined" does NOT match
    // "a"). SCOPED TO LETTER-LEADING DIRS because numeric dirs are owned by
    // numericRe above, which respects the #2232 continuation grammar — a bare
    // startsWith here would wrongly admit "14-02-photos-…" to phase "14" when its
    // real token is "14-02" (continuation-absorbed, not declared).
    if (/^[A-Za-z]/.test(dirName)) {
      const lowerDir = dirName.toLowerCase();
      for (const id of normalizedIdsLongestFirst) {
        if (lowerDir === id || lowerDir.startsWith(id + '-')) return true;
      }
    }
    const stripped = stripProjectCodePrefix(dirName);
    if (stripped !== dirName) {
      const sm = stripped.match(numericRe);
      if (sm && normalized.has(normalizePhaseIdSegments(sm[1]).toLowerCase())) return true;
    }
    // #3185: last resort — ask the CANONICAL phase-id token extractor. The
    // three attempts above are all leading-DIGIT or bare-alnum shapes, so none
    // of them can match a #1324 letter-prefixed-DECIMAL directory
    // (`P0.0-foundation`) against its own `### Phase P0.0:` heading: numericRe
    // needs a leading digit, `customMatch` stops at the `.` and yields `P0`,
    // and stripProjectCodePrefix needs a dash before the digit. The observable
    // symptom was `stats` reporting such a phase with plans: 0 while its
    // directory held plan files, because the heading seeded the row but the
    // directory never folded in. extractPhaseToken is #2121's single owner of
    // "what is this directory's phase token", so this defers to it rather than
    // widening a fourth bespoke regex here. Additive: it can only ADMIT a
    // directory, never exclude one the attempts above already matched.
    const token = extractPhaseToken(dirName);
    if (token && normalized.has(normalizePhaseIdSegments(String(token)).toLowerCase())) return true;
    return false;
  }
  (isDirInMilestone as MilestonePhaseFilter).phaseCount = milestonePhaseNums.size;
  (isDirInMilestone as MilestonePhaseFilter).missingExplicitVersion = missingExplicitVersion;
  (isDirInMilestone as MilestonePhaseFilter).versionScoped = versionScoped;
  (isDirInMilestone as MilestonePhaseFilter).versionSectionFound = versionSectionFound;
  (isDirInMilestone as MilestonePhaseFilter).scope = scope;
  return isDirInMilestone as MilestonePhaseFilter;
}

/**
 * #2200: raw [start,end) offsets of the current milestone's region(s) in ROADMAP
 * content, for scoping write-path mutations (phase-checkbox flip, Plans-count
 * writer) so they cannot touch a backticked prose literal, a Backlog entry, or a
 * same-numbered phase in a shipped milestone.
 *
 * Mirrors the region selection in `extractCurrentMilestoneScoped` (version
 * detection → active heading → next milestone boundary → optional Phase
 * Details section) — both consume the same `locateMilestoneHeadings` /
 * `computeMilestoneSectionEnd` owner (#3184), so there is no separate copy to
 * keep in sync. Returns null when there is no versioned active milestone;
 * callers then fall back to the shipped-block-masked whole content
 * (`editOutsideShippedBlocks`) via `editCurrentMilestone`, or to unscoped
 * whole-content handling where they call this directly (`phase.cts`
 * `phaseEntryInsertOffset`).
 *
 * #2761 / #4304: bracket-widened
 * in lockstep with the write path landing, per this doc's own prior note.
 * `phaseIdConvention` is the same additive, optional trailing parameter
 * `extractCurrentMilestoneScoped` accepts — omitted (every pre-#4304 2-arg
 * call site), it compiles byte-identically to before: `bracketFallbackHeadingMatches`
 * and `bracketAwareMilestoneSection`'s bracket branch are both no-ops unless
 * explicitly told `'bracket'`, so a version-string match still short-circuits
 * both, and a non-bracket/unresolved convention still returns null exactly as
 * it always has. Now shares its heading-selection and section-end grammar
 * with `extractCurrentMilestoneScoped` (`bracketFallbackHeadingMatches`,
 * `selectActiveMilestoneHeading`, `bracketAwareMilestoneSection`) instead of
 * carrying its own unwidened copy, so a version-less bracket milestone
 * heading (`## [GSD.09] Hidden`) bounds a section for this function's callers
 * too, not only for the read path.
 * Consumers: `editCurrentMilestone` (`phase complete`'s `mutateMilestonePhase`,
 * `roadmap update-plan-progress`) and `phase.cts` `phaseEntryInsertOffset`. On the null
 * path `editCurrentMilestone` edits the ROADMAP with closed-milestone `<details>`
 * blocks masked, so no writer reaches into a shipped block.
 */
function currentMilestoneRawRanges(
  content: string,
  ctx?: ProjectContext,
  phaseIdConvention?: string | null,
): { primary: { start: number; end: number }; details: { start: number; end: number } | null } | null {
  if (ctx !== undefined) requireProjectContext(ctx, 'currentMilestoneRawRanges');
  const cwd = ctx?.projectRoot;
  if (!cwd) return null;

  let version: string | null = null;
  let stateAssertsNoMilestone = false;
  try {
    const statePath = path.join(planningDir(ctx), 'STATE.md');
    const stateRaw = platformReadSync(statePath);
    if (stateRaw !== null) {
      const milestoneScalar = readStateMilestoneScalar(stateRaw);
      if (milestoneScalar !== null) {
        const classified = classifyMilestoneScalar(milestoneScalar);
        version = classified.version;
        stateAssertsNoMilestone = classified.explicitNull;
      }
    }
  } catch { /* ignore */ }
  if (!version && !stateAssertsNoMilestone) {
    const inProgressMatch = content.match(/(?:🚧|🔄)\s*\*\*v(\d+\.\d+)\s/);
    if (inProgressMatch) version = 'v' + inProgressMatch[1];
  }
  if (!version) return null;

  const bracketScopeConvention = phaseIdConvention ?? null;
  let headingMatches = locateMilestoneHeadings(content, version);
  if (headingMatches.length === 0) {
    headingMatches = bracketFallbackHeadingMatches(content, version, bracketScopeConvention);
  }
  if (headingMatches.length === 0) return null;

  const isClosed = isClosedMilestoneHeading;
  // #3184: selection collapses to the sole owner; `headingMatches` is still
  // needed below for the detailsMatch search over all headings.
  const selected = selectActiveMilestoneHeading(content, version, headingMatches);
  const sectionStart = selected.index ?? 0;

  const bracketBoundaryActive = bracketScopeConvention === 'bracket';
  const currentMilestoneHeadings = tokenizeHeadings(content);
  const { sectionEnd, bracketBoundary } = bracketAwareMilestoneSection(
    content,
    selected,
    sectionStart,
    bracketBoundaryActive,
    currentMilestoneHeadings,
  );

  const selectedVersionToken = selected[1].match(
    /v\d+(?:\.\d+)+(?:[-.][A-Za-z0-9]+)*/i,
  )?.[0];
  const detailsVersionBoundary = selectedVersionToken
    ? new RegExp(`${escapeRegex(selectedVersionToken)}(?![\\w.-])`, 'i')
    : null;
  const detailsMatch = headingMatches.find(
    (m) =>
      /\(Phase\s+Details\)/i.test(m[1]) &&
      !isClosed(m[1]) &&
      (!detailsVersionBoundary || detailsVersionBoundary.test(m[1])) &&
      (m.index ?? 0) >= sectionEnd,
  );
  let details: { start: number; end: number } | null = null;
  if (detailsMatch) {
    const detailsStart = detailsMatch.index ?? 0;
    // #4304: pass the SAME bracketBoundary (and heading tokens)
    // bracketAwareMilestoneSection already derived for the primary range —
    // extractCurrentMilestoneScoped's own details lookup (line ~1312) has
    // always done this; this copy omitted both trailing arguments, so a
    // version-less bracket milestone heading (no v\d+.\d+/emoji marker) never
    // stopped this details window at the NEXT milestone's own "(Phase
    // Details)" section, and the two copies silently disagreed on the active
    // details window.
    details = {
      start: detailsStart,
      end: computeMilestoneSectionEnd(content, detailsMatch[0], detailsStart, bracketBoundary, currentMilestoneHeadings),
    };
  }

  return { primary: { start: sectionStart, end: sectionEnd }, details };
}

/** `<details>` / `</details>` tags of `content` in document order (bare opener only: `<details open>` wraps the active milestone, it is not an archive). */
function bareDetailsTags(content: string): { at: number; close: boolean }[] {
  return [...content.matchAll(/<(\/?)details>/gi)].map((m) => ({ at: m.index, close: m[1] === '/' }));
}

/** Whether offset `idx` sits inside a bare `<details>` block that has not closed yet (`tags` from `bareDetailsTags`). */
function insideBareDetails(tags: { at: number; close: boolean }[], idx: number): boolean {
  let lo = 0;
  let hi = tags.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tags[mid].at < idx) lo = mid + 1; else hi = mid;
  }
  return lo > 0 && !tags[lo - 1].close;
}

/** A phase heading or a bold phase-list entry: what makes a block a shipped/backlog milestone. */
const ACTIVE_SCOPE_PHASE_ENTRY_SRC = `(?:^#{2,4}[ \\t]+Phase\\b|${phaseEntryPrefixSrc({ bold: 'required' })}Phase\\b)`;

/**
 * The active milestone's writable scope as offsets into `content`.
 *
 * `start` is just past the last `</details>` that closes BEFORE the selected
 * milestone heading, so a backlog `</details>` AFTER it no longer hides it
 * (#5221) while phase/Progress content above the heading (#2947 preamble layout)
 * stays in scope. No resolved heading, or one that is itself closed (stale
 * STATE), uses the last `</details>` before the first phase entry outside any
 * open <details>, so a backlog `</details>` below the active phases does not
 * hide them.
 *
 * `end` is the first line-leading bare `<details>` AFTER that heading (or first
 * phase entry): a shipped block placed below the active milestone is never
 * writable, so a second run cannot tick the archived phase once the active one
 * is done. Writers that must reach a bottom `## Progress` past a backlog block
 * (`editProgressTableSlice`) use `start` alone. Tags match case-insensitively.
 * An archive whose `</details>` is missing cannot be told from a wrapper, so
 * `start` stays 0 for it (documented fail-open).
 */
function activeScope(content: string, ctx?: ProjectContext): { start: number; end: number } {
  if (ctx !== undefined) requireProjectContext(ctx, 'activeScope');
  const tags = bareDetailsTags(content);
  const headingAt = currentMilestoneRawRanges(content, ctx)?.primary.start;
  const open = headingAt !== undefined && !isClosedMilestoneHeading(content.slice(headingAt).split('\n', 1)[0]);
  let anchor: number;
  if (open) {
    anchor = headingAt;
  } else {
    const firstActive = [...content.matchAll(new RegExp(ACTIVE_SCOPE_PHASE_ENTRY_SRC, 'gim'))]
      .find((m) => !insideBareDetails(tags, m.index));
    anchor = firstActive?.index ?? content.length;
  }
  let start = 0;
  for (const t of tags) {
    if (t.at >= anchor) break;
    if (t.close) start = t.at + '</details>'.length;
  }
  // Only a block that carries phase entries is a shipped/backlog milestone; a collapsible note inside the active milestone stays writable.
  const phaseEntry = new RegExp(ACTIVE_SCOPE_PHASE_ENTRY_SRC, 'im');
  const below = tags.find((t, i) => {
    if (t.close || t.at <= anchor || !/^[ \t]*$/.test(content.slice(content.lastIndexOf('\n', t.at - 1) + 1, t.at))) return false;
    const close = tags.slice(i + 1).find((c) => c.close);
    return phaseEntry.test(content.slice(t.at, close ? close.at : content.length));
  });
  return { start, end: below ? below.at : content.length };
}

function activeScopeStart(content: string, ctx?: ProjectContext): number {
  if (ctx !== undefined) requireProjectContext(ctx, 'activeScopeStart');
  return activeScope(content, ctx).start;
}

/** [start,end) windows of the current milestone, document order; the whole ROADMAP when none resolves. */
function currentMilestoneWindows(content: string, ctx: ProjectContext | undefined): Array<{ start: number; end: number }> {
  const ranges = currentMilestoneRawRanges(content, ctx);
  if (!ranges) return [{ start: 0, end: content.length }];
  // `details` always starts at or after `primary.end` (see `currentMilestoneRawRanges`),
  // so this is document order: a "first window wins" caller means the primary one.
  return [ranges.primary, ranges.details].filter((w): w is { start: number; end: number } => w !== null);
}

/**
 * Read-only counterpart of `editCurrentMilestone`: the text of each window,
 * with closed-milestone `<details>` blocks hidden exactly as the writers see it.
 */
function readCurrentMilestone(content: string, ctx: ProjectContext | undefined): string[] {
  if (ctx !== undefined) requireProjectContext(ctx, 'readCurrentMilestone');
  return currentMilestoneWindows(content, ctx).map((w) => maskShippedBlocks(content.slice(w.start, w.end)).masked);
}

/**
 * Run `edit` over the current milestone's raw window(s) from
 * `currentMilestoneRawRanges`, or, when no milestone resolves, over the whole
 * ROADMAP, each with closed-milestone `<details>` blocks hidden (#5543;
 * `editOutsideShippedBlocks`: a notes or phase-wrapper block stays editable).
 * `edit` is called once per window, in document order. The one milestone
 * scoping for per-phase writers (`phase complete`, `roadmap
 * update-plan-progress` #5483), so neither cuts at the last `</details>`.
 */
function editCurrentMilestone(content: string, ctx: ProjectContext | undefined, edit: (text: string) => string): string {
  if (ctx !== undefined) requireProjectContext(ctx, 'editCurrentMilestone');
  const windows = currentMilestoneWindows(content, ctx);
  const edited = windows.map((w) => editOutsideShippedBlocks(content.slice(w.start, w.end), edit));
  // Splice last-first so an earlier window's offsets are not shifted by a
  // length-changing mutation in a later window.
  return windows.reduceRight((acc, w, i) => acc.slice(0, w.start) + edited[i] + acc.slice(w.end), content);
}

/**
 * The checklist bullet of the phase whose number matches `phasePattern`
 * (`- [ ] **Phase N: …**`), as the one grammar shared by the Plans-count /
 * completion stamp and the plan-row ticks. `anyState` also matches a checked box.
 * Group 1 is everything through the opening `[` (indent and marker included),
 * group 2 the rest of the line from the closing `]`. The prefix (marker, box, bold token) is the phase-entry grammar's (#5764); the
 * tail stops before `\r` so a stamp appended to group 2 lands on the entry's
 * line, before its CRLF.
 */
function phaseChecklistBullet(phasePattern: string, anyState: boolean): RegExp {
  return phaseEntrySplitRegExp(
    `Phase[ \\t]+${phasePattern}${OPTIONAL_PHASE_TAG_SOURCE}(?=[:\\s]|$)[^\\r\\n]*`,
    'i',
    { state: anyState ? 'any' : 'unchecked' },
  );
}

/**
 * #6643: the milestone whose Progress rows are phase `phasePattern`'s: the current milestone's own ROADMAP section names
 * it, else STATE.md's `milestone:`. Null when neither does, or when the current window does not list the phase (its own
 * checklist entry or heading), so another milestone's row is never claimed by a guess. `phasePattern` null asks for the
 * current milestone alone.
 */
function progressRowMilestone(content: string, ctx: ProjectContext, phasePattern: string | null): string | null {
  if (phasePattern !== null) {
    const window = extractCurrentMilestone(content, ctx);
    const bullet = phaseChecklistBullet(phasePattern, true);
    const heading = new RegExp(`^#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY)}${phasePattern}${OPTIONAL_PHASE_TAG_SOURCE}(?=[:\\s])`, 'im');
    if (!window.split('\n').some((line) => bullet.test(line)) && !heading.test(window)) return null;
  }
  if (currentMilestoneRawRanges(content, ctx)) {
    const version = getMilestoneInfo(ctx).value?.version;
    if (version) return version;
  }
  try {
    const stateRaw = platformReadSync(path.join(planningDir(ctx), 'STATE.md'));
    const scalar = stateRaw === null ? null : readStateMilestoneScalar(stateRaw);
    return scalar === null ? null : classifyMilestoneScalar(scalar).version;
  } catch {
    return null;
  }
}

/**
 * #6643: the Progress section a writer may edit, as an `active` range in `archived.visible`. Undefined (the caller's default) when
 * no milestone window resolves or at most one section is visible. Of several: the one in the current window, else the first with a
 * `Milestone` row of `milestone`, else the last unless it is another milestone's own, else the first if it precedes every milestone
 * heading, else null. Another's own: the NEAREST milestone heading before it is a different milestone's, and either every row
 * naming a milestone names that one, or no row names one and a later milestone heading follows.
 */
function progressWriteRange(
  raw: string,
  archived: { visible: string; restore: (edited: string) => string | null },
  ctx: ProjectContext,
  milestone: string | null,
): { start: number; end: number } | null | undefined {
  const ranges = currentMilestoneRawRanges(raw, ctx);
  const { visible } = archived;
  const sections = progressSections(visible);
  if (!ranges || sections.length <= 1) return undefined;
  const at = (offset: number): { start: number; end: number } => ({ start: offset, end: offset + 1 });
  // A shipped heading is masked out of `visible`, so ownership is judged in `raw`: restore a mark set at the heading.
  const rawOffset = (offset: number): number => archived.restore(`${visible.slice(0, offset)}\u0000${visible.slice(offset)}`)?.indexOf('\u0000') ?? offset;
  const windows = [ranges.primary, ...(ranges.details ? [ranges.details] : [])];
  const own = sections.find((s) => { const o = rawOffset(s.at); return windows.some((w) => o >= w.start && o < w.end); });
  if (own) return at(own.at);
  const counted = milestoneProgressSection(visible, milestone, (cell) => milestoneCellRelation(cell, milestone ?? '') === 'this');
  if (counted) return at(counted.at);
  const milestones = tokenizeHeadings(raw).filter((h) => h.level <= 2 && MILESTONE_LEADING_VERSION_RE.test(h.text));
  const headingBefore = (offset: number) => milestones.filter((m) => m.offset < offset).at(-1);
  const last = sections[sections.length - 1];
  const lastAt = rawOffset(last.at);
  const owner = headingBefore(lastAt);
  if (owner === undefined) return at(last.at);
  const owned = extractMilestoneHeadingName(owner.text)?.version ?? '';
  const { table, rows } = locateRoadmapProgress(last.text);
  const named = (table?.columns.includes('Milestone') ? rows : []).map((row) => milestoneCellRelation(row['Milestone'], owned)).filter((r) => r !== 'unnamed');
  const othersOwn = milestoneCellRelation(owned, milestone ?? '') !== 'this'
    && (named.length > 0 ? named.every((r) => r === 'this') : milestones.some((m) => m.offset > lastAt));
  if (!othersOwn) return at(last.at);
  return headingBefore(rawOffset(sections[0].at)) === undefined ? at(sections[0].at) : null;
}

/** A checklist bullet of ANY phase: ends the rows nested under the previous one. */
const ANY_PHASE_BULLET = phaseEntryRegExp('Phase[ \\t]', 'i');

/**
 * [start,end) of the rows nested under a phase's checklist bullet: from the
 * line after `bullet` (a match of `phaseChecklistBullet` in `text`) up to a
 * blank line, a shallower line, or the next phase's bullet. Empty when the
 * bullet is the last line with no trailing newline.
 */
function checklistBulletExtent(
  text: string,
  bullet: RegExpExecArray,
): { start: number; end: number } {
  // The bullet's own indent, read from its line: a caller's capture group 1 may
  // be the indent alone (which has no non-space and used to give -1, so a
  // shallower line never ended the extent) or everything through the `[`.
  const depth = text.slice(bullet.index).search(/\S/);
  const start = text.indexOf('\n', bullet.index) + 1;
  let end = start;
  while (start > 0 && end < text.length) {
    const next = text.indexOf('\n', end);
    const line = text.slice(end, next === -1 ? text.length : next);
    if (line.trim() === '' || line.search(/\S/) < depth || ANY_PHASE_BULLET.test(line)) break;
    end = next === -1 ? text.length : next + 1;
  }
  return { start, end };
}

export = {
  activeScope,
  activeScopeStart,
  stripShippedMilestones,
  extractCurrentMilestone,
  extractCurrentMilestoneScoped,
  isMilestoneShippedInRoadmap,
  isMilestoneBoundedInRoadmap,
  maskArchivedDetails,
  getRoadmapPhaseInternal,
  getMilestoneInfo,
  looksLikeMilestoneName,
  classifyMilestoneScalar,
  readStateMilestoneScalar,
  sameMilestoneVersion,
  getMilestonePhaseFilter,
  currentMilestoneRawRanges,
  withPhaseSection,
  editOutsideShippedBlocks,
  editCurrentMilestone,
  readCurrentMilestone,
  phaseChecklistBullet,
  checklistBulletExtent,
  computeMilestoneSectionEnd,
  locateMilestoneHeadings,
  listMilestoneHeadings,
  // #4304: historical mutation guards consume the window locator's
  // milestone-vs-phase decision before applying CLOSED markers.
  isRecognizedMilestoneHeading,
  selectMilestoneHeading,
  classifyMilestoneWindow,
  // #6271: the sanitizer for echoed STATE.md milestone text and the one cause/fix describer for an UNSCOPED decline.
  echoStateMilestone,
  describeUnscopedMilestone,
  // #3184: the sole "give me this version's window" composition — see its
  // own doc comment. milestone.cts's destructive-consumer guard consumes
  // this instead of composing locate+select+section-end itself.
  sliceMilestoneWindow,
  milestoneWindow,
  milestoneSections,
  hasVersionedMilestones,
  hasMilestoneSectioning,
  // #3642: the >=1 sibling buildStateFrontmatter's unbounded branch consumes.
  hasAnyMilestoneSection,
  // #3262 (write-time milestone-scope guard): the window phase-id scan owner
  // (consumed by getMilestonePhaseFilter above and the roadmap milestone-scope
  // CLI probe) and the free-text predicate the phase add/add-batch/insert
  // guards and the edit-phase workflow's pre/post capture are built on.
  scanMilestonePhaseIds,
  scanMilestoneNonHeadingPhaseDecls,
  selectDeclarationScan,
  progressRowMilestone,
  checklistEntrySrc,
  CHECKLIST_NUMERIC_ID_SRC,
  CUSTOM_PHASE_ID_SRC,
  isSentinelPhase,
  occurrenceKey,
  collectTablePhaseRows,
  hasPhaseListingTableHeader,
  findMilestoneScopeHeadingLines,
  // #3641: the scope axis's phase-ENTRY predicate, exported so roadmap
  // validate's V004 document-level check routes through the same single
  // owner (and its convention gate) instead of a private inline copy.
  extractPhaseFieldMultiline,
  phaseRequirementIds,
  findRoadmapPhaseSection,
  withoutOtherMilestones,
  hasPhaseEntries,
  isPhaseEntryHeading,
  // #4304: exported so `phase.cts`'s milestone-marker
  // enumeration (bracketRecognizedMilestoneMarkers) can recognize a
  // version-less bracket milestone heading through the SAME grammar the
  // window locator (bracketAwareMilestoneSection) already uses to decide
  // section boundaries, instead of a narrower, independently-typed copy.
  isBracketMilestoneBoundary,
  bracketFallbackHeadingMatches,
  // #4304: exported so `phase.cts`'s pre-mutation window guard
  // (bracketOwnedLineOutsideActiveWindow) can recognize a CLOSED/shipped
  // milestone heading through the SAME predicate `currentMilestoneRawRanges`
  // itself already uses to skip a closed heading when selecting the active
  // one, instead of a re-typed copy of MILESTONE_CLOSED_MARKER_PATTERN.
  isClosedMilestoneHeading,
  // #4304: destructive ROADMAP writers classify details blocks through
  // the same closed-summary rule as stripClosedMilestoneDetails.
  isClosedMilestoneDetails,
  // #6643: which Progress section a writer may edit.
  progressWriteRange,
  // #5679: the owning milestone version of a ROADMAP offset, archive-aware.
  milestoneVersionAtOffset,
  // #7877: the reader of a block's summary and of a version, for the per-line walk in `roadmap.cts`.
  detailsSummaryText,
  hasNameableContent,
  VERSION_TOKEN,
  // #5679: same-length copy with fenced blocks, code spans and HTML comments blanked.
  blankCodeAndComments,
  // #5726: fences and HTML comments blanked (same length, newlines kept).
  blankFencesAndComments,
  // #7265: the one zero-padding key of a phase id, shared with `roadmap analyze`.
  zeroPadKey,
  // #4144 round 5 Blocker 1: the readers' own phase-heading grammar, so the
  // bracket roadmap migrator's "phase-like but unparsed" refusal
  // (src/roadmap-upgrade.cts) can gate on it instead of a private, looser
  // "starts with the word Phase" regex.
  isPhaseHeadingText,
};


/** The `phase_req_ids` of a roadmap phase section: comma-separated ids, or null when the field is absent or `TBD`. */
function phaseRequirementIds(section: string | undefined): string | null {
  // #4731: the Requirements field may hard-wrap, so the value is extracted past the line break.
  const line = section ? extractPhaseFieldMultiline(section, 'Requirements') : null;
  const ids = line ? line.replace(/[\[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean).join(', ') : null;
  return ids && ids !== 'TBD' ? ids : null;
}

/**
 * #4731 — extract a bold-labeled phase field (Goal, Requirements, ...) reading
 * past hard-wrapped continuation lines. The roadmapper soft-wraps long fields
 * at ~85 chars, so a single-line capture silently truncated every wrapped
 * Goal/Requirements. Stops at: another `**Field**` label line, a blank line,
 * or any heading. Wrapped lines are trimmed and joined with single spaces; a
 * single-line field is returned unchanged (trimmed). Returns null when the
 * label is absent.
 */
function extractPhaseFieldMultiline(section: string, label: string): string | null {
  // #2769 label shapes: `**X:**`, `**X**:`, and the spaced `**X** :`.
  // #4837: anchored to line start (`^[ \t]*`, `m` flag) so an inline
  // `**Label**` mention embedded in an EARLIER field's own body text cannot
  // shadow the real field's own declaration line. `[ \t]*` (not `\s*`) keeps
  // the anchor scoped to same-line leading whitespace under the `m` flag.
  const labelRe = new RegExp(
    '^[ \\t]*\\*\\*' + label + '(?::\\*\\*|\\*\\*\\s*:?)\\s*([^\\n]+)',
    'im',
  );
  const match = section.match(labelRe);
  if (!match) return null;
  const startIdx = match.index ?? 0;
  const after = section.slice(startIdx + match[0].length);
  const firstLine = match[1].trim();
  // #4837 (isolated-review finding): the continuation loop's fence-stop check
  // only ever sees lines AFTER the label's own line — a fence opener on the
  // SAME line as the label (`**Requirements:** ```js`) was invisible to it,
  // leaking one line of fence content before the closing fence line
  // coincidentally matched the same stop check. Checked here too, so a fence
  // opening on the label's own line is caught just as conservatively.
  if (/^(?:`{3,}|~{3,})/.test(firstLine)) return null;
  const contLines = [];
  const lines = after.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li];
    // The split's first element is the remainder of the captured first line's
    // own newline — an empty leading element is the line break, not a blank
    // continuation line.
    if (li === 0 && !raw.trim()) continue;
    if (!raw.trim()) break;
    // #4837: a list item is a structural boundary — the real corruption
    // vector (a `- Deferred to Phase N: OTHER-ID` bullet folding a foreign
    // REQ-ID into this field's citation-scan input).
    if (/^\s*[-*+]\s/.test(raw)) break;
    // #4837: case-insensitive label-start character class — a
    // lowercase-first-letter label (`**requirements:**`) is as much a field
    // boundary as a capitalized one.
    if (/^\s*\*\*[A-Za-z][A-Za-z ]*:?(\*\*)?:?\s/.test(raw)) break;
    if (/^\s*#{1,4}\s/.test(raw)) break;
    if (/^\s*\|/.test(raw)) break;
    // #4837: a fenced code block opener stops the scan — folding fence
    // content is never safe, and stopping early is conservative.
    if (/^\s*(?:`{3,}|~{3,})/.test(raw)) break;
    contLines.push(raw.trim());
  }
  return [firstLine, ...contLines].join(' ').trim() || null;
}
