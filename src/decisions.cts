/**
 * Shared parser for CONTEXT.md <decisions> blocks (ADR-457 build-at-publish:
 * the hand-written bin/lib/decisions.cjs collapsed to a TypeScript source of
 * truth). Behaviour is preserved byte-for-behaviour from the prior hand-written
 * .cjs; only types are added.
 *
 * Accepts numeric (D-42), alphanumeric (D-INFRA-01), and phase-prefixed
 * (D4-01 — an optional digit-run between the leading letter and the hyphen,
 * #4130) IDs.
 * Returns {id, text, category, tags, trackable} per decision.
 * CJS callers that only use {id, text} safely ignore the extra fields.
 *
 * ADR-1372 T1: rewritten to adopt the markdown-sectionizer seam.
 * - `stripFencedCode` → seam's `stripFencedCode` (CommonMark-correct)
 * - `extractDecisionsBlock` → seam's `extractTaggedBlocks(content,'decisions')`
 * - Markdown-header fallback → seam's `collectSection(content, /decisions?/i, ...)`
 * - Outer bullet loop → seam's `iterateBullets` (for the header-fallback path)
 *
 * Resolves #1364 (markdown-header + em-dash recall) and #1365 (fail-loud gate).
 *
 * #4130 follow-up (hardening): the three bullet grammars below consume the
 * decision ID atomically and narrow the em-dash first separator, eliminating
 * the quadratic-backtracking cliff on pathological single bullets. Output is
 * byte-identical on all legal inputs — see the notes at DECISION_ID_SOURCE.
 */

import {
  stripFencedCode,
  extractTaggedBlocks,
  extractTaggedBlockSpans,
  stripTaggedBlocks,
  scanFencedBlocks,
  collectSection,
  scanInlineCodeSpans,
} from './markdown-sectionizer.cjs';
import { indentWidth } from './token-scanner.cjs';
import { escapeRegex } from './pattern.cjs';

export interface Decision {
  id: string;
  text: string;
  category: string;
  tags: string[];
  trackable: boolean;
}

/**
 * Typed extraction result distinguishing three states the blocking gate cares about:
 * - 'parsed'         — ≥1 decision was successfully extracted
 * - 'none-present'   — content has no decision signals; nothing to check
 * - 'could-not-parse'— content is decision-shaped (has a <decisions> block, a
 *                      /decisions?/i heading, a \bD- token, or an unterminated fence)
 *                      yet 0 decisions were extracted → format mismatch, fail-loud
 */
export type DecisionOutcome = 'parsed' | 'none-present' | 'could-not-parse';

export interface DecisionExtraction {
  decisions: Decision[];
  outcome: DecisionOutcome;
  /**
   * #4794: the attempted D-ids of bullets that fell to the parse-miss guard on
   * a could-not-parse outcome — the ids a JSON caller needs to name what to
   * fix. Empty when no id could be derived from a missed line; may be ABSENT
   * on the evidence-based could-not-parse path (no guard-matched line exists
   * to derive an id from).
   */
  unreadableIds?: string[];
}

const DISCRETION_HEADINGS = new Set([
  "claude's discretion",
  'claudes discretion',
  'claude discretion',
]);
const NON_TRACKABLE_TAGS = new Set(['informational', 'folded', 'deferred']);

// ─── Bullet parsers (decisions-specific grammar) ─────────────────────────────

/**
 * #4130: the ID grammar every extractor regex below shares, as ONE source.
 * `D`, an OPTIONAL digit-run phase prefix, a hyphen, then the pre-existing
 * alphanumeric tail — so `D-01` (bare), `D4-01`/`D12-01` (phase-prefixed,
 * the reporter's multi-phase convention where bare D-01 collides across
 * phases), and `D-INFRA-01` (alnum tail) are all the same grammar now.
 * #2347 had already taught the shape DETECTOR to call `D4-01` decision-shaped
 * while the EXTRACTOR still anchored on the literal `**D-` — the disagreement
 * that made a whole phase-prefixed CONTEXT.md report could-not-parse. Deriving
 * the three grammars (and the token evidence below) from this one constant is
 * the parity pin: the extractor's ID universe cannot drift from the declared
 * grammar again without editing this line, which the #4130 property tests
 * watch from the other side.
 */
const DECISION_ID_SOURCE = 'D[0-9]*-[A-Za-z0-9][A-Za-z0-9_-]*';

/**
 * #4130 follow-up (hardening): how the three grammars below CONSUME the ID —
 * atomically, via the `(?=(X))\1` lookahead emulation (lookarounds are atomic
 * in ECMAScript; the backreference must replay exactly what the lookahead
 * captured, so the engine can never give the ID tail back one character at a
 * time). That give-back was quadratic driver #1: the tail class
 * `[A-Za-z0-9_-]*` overlaps the pre-separator class `[^:*]*` (every id char
 * is also `[^:*]`), so on a FAILING bullet the base regex re-split the tail
 * O(n) times with an O(n) scan after each — measured ~1.1s @ 40k chars on
 * `- **D-` + `a-`×20k (the #4357 review's deferred cliff).
 *
 * Byte-identical on all legal inputs: a successful match always consumes the
 * MAXIMAL id run (the lookahead's own match is exactly that maximal run), and
 * the continuation's success depends only on the position of the first
 * `:`/`*` (or `*` for the em-dash form) after the id boundary — id chars
 * contain neither, so moving the boundary inside the run cannot change
 * success or any capture. Group 1 stays the full id (the lookahead's capture
 * IS group 1), so handlers keep reading match[1]/[2]/[3] untouched. Pinned by
 * the differential property test against a frozen copy of the pre-hardening
 * grammars and by the regex-lattice test in tests/decisions.test.cjs.
 */

/**
 * #4130: the bold lead-in that ATTEMPTS the ID grammar above — used by the
 * parse-miss guard and the #3939 join regexes, where recognising MORE shapes
 * is the conservative direction (an over-broad match can only make a
 * malformed bullet fail loud). The prefix run is either empty (bare `D-`) or
 * DIGIT-INITIAL (`4`, `4x` — a phase prefix with a typo still counts as an
 * attempted ID, so `D4x-01` reaches the guard and fails loud instead of
 * vanishing), but never letter-initial: `D` + letters + `-` (`Deferred-until`)
 * is a prose word, and prose must stay `none-present` (#2347's law).
 */
const ID_ATTEMPT_SOURCE = 'D(?:[0-9][A-Za-z0-9]*)?-';

/**
 * Colon form: `- **D[phase]-NN[ [tags]]:** text`
 * (#1343: the pre-colon run subsumes any pre-colon prose, stops at `:**`; #4788: the run is code-span-aware — a backticked span is consumed whole, so a `:` or `*` INSIDE it is data, never grammar)
 * Group 1 captures the FULL id including any phase prefix (#4130).
 * The ID is consumed atomically `(?=(…))\1` — see the hardening note above
 * the constants (#4130 follow-up); with the tail unable to give back, the
 * remaining `[^:*]*:` scan has a single viable split and the whole match is
 * linear in line length.
 */
const bulletColonRe = new RegExp(
  `^\\s*-\\s+\\*\\*(?=(${DECISION_ID_SOURCE}))\\1(?:\\s*\\[([^\\]]+)\\])?(?:\\u0060[^\\u0060]*\\u0060|[^:*\\u0060])*:\\*\\*\\s*(.*)$`,
);

/**
 * Em-dash form: `- **D[phase]-NN[ [tags]] — title** body`
 * The em-dash (U+2014) or its lookalike separates the ID+tags group from a title
 * that lives inside the bold markers; the body (which may be empty) follows
 * outside the closing `**`. This form was not handled pre-T1 (bug #1364).
 *
 * Accepts both U+2014 em-dash (—) and U+2013 en-dash (–) for robustness.
 *
 * #4130 follow-up (hardening), quadratic driver #2: the first separator was
 * `[^*]*[—–]`, whose leading class ALSO accepts the dash — on a failing
 * dash-laden title the engine retried the separator at every dash position
 * with an O(n) scan after each (~1.7s @ 40k). Narrowed to `[^*—–]*[—–]`:
 * the leading class now excludes the dash, so the separator is the FIRST
 * dash — one viable split, single pass. Behavior-preserving because every
 * candidate dash lies before the first `*` (the leading class cannot cross
 * a star), so the trailing `[^*]*` reaches that same first star from any
 * candidate and `**` succeeds or fails identically; no capture involves the
 * dash position. The ID is atomic like the other forms (driver #1).
 */
const bulletEmDashRe = new RegExp(
  `^\\s*-\\s+\\*\\*(?=(${DECISION_ID_SOURCE}))\\1(?:\\s*\\[([^\\]]+)\\])?(?:\\u0060[^\\u0060]*\\u0060|[^*—–\\u0060])*[—–](?:\\u0060[^\\u0060]*\\u0060|[^*\\u0060])*\\*\\*\\s*(.*)$`,
);

/**
 * Titled-colon form: `- **D[phase]-NN[ [tags]]: Title.** body`
 * A title sits between the colon and the closing `**` (so the `:**` anchor of
 * bulletColonRe fails, and there is no em-dash for bulletEmDashRe). This is a strict
 * superset of the colon-immediate form, so it MUST be checked AFTER bulletColonRe and
 * bulletEmDashRe — it only catches bullets those two miss. The title runs are code-span-aware
 * (#4788) but still exclude `*`, so a genuinely-malformed bullet with no bare colon at all
 * before `**` still fails the anchor and falls through to the parse-miss guard — the #1639
 * fail-loud discipline: the separator must be a BARE colon before `**`. A code span's
 * `:`/`*` is data, never grammar; an UNTERMINATED backtick now fails loud (previously it was
 * an ordinary character) — the deliberate cost of span opacity.
 *
 * #4793/#4958: the pre-separator run tolerates a bare colon as prose ONLY when it is
 * immediately followed by whitespace (`:(?=\s)`), e.g. a natural sentence colon in
 * `D-02: Two managers … same pair: the second is rejected.`. A colon with no following
 * whitespace (a compact/ratio-style colon like `3:1`) is never consumed by this branch, so
 * it still hard-caps the pre-separator run and the #1639/#4130/#1343 negative-space fixtures
 * (e.g. `D-07 ratio 3:1:**`) still fail loud. The post-separator branch is unchanged and
 * still excludes colons, so normal greedy backtracking selects the LAST valid split (a bare
 * colon followed by whitespace, or the anchor colon itself) before the closing `**`.
 *
 * The ID is consumed atomically `(?=(…))\1` like the other forms — the
 * hardening note above the constants explains why (#4130 follow-up).
 */
const bulletTitledColonRe = new RegExp(
  `^\\s*-\\s+\\*\\*(?=(${DECISION_ID_SOURCE}))\\1(?:\\s*\\[([^\\]]+)\\])?(?:\\u0060[^\\u0060]*\\u0060|:(?=\\s)|[^:*\\u0060])*:(?:\\u0060[^\\u0060]*\\u0060|[^:*\\u0060])*\\*\\*\\s*(.*)$`,
);

/**
 * #4130: the parse-miss guard's original probe, `- **D…` no grammar read. It
 * reports at once, numbered id or not, even for an id already read.
 */
const parseMissGuardRe = new RegExp(`^\\s*-\\s+\\*\\*${ID_ATTEMPT_SOURCE}`);

/**
 * #6710: the wider probe. A marker (list, with any checkbox, or ATX heading), or
 * none before a bold opener or a `Decision` / `Locked decision` label (#7607);
 * then emphasis, brackets and glyphs; then an optional label and an id.
 * Linear: one `\s` after the marker (the lead-in takes the rest), atomic id.
 */
const decisionShapedLeadRe = new RegExp(
  '^\\s*(?:((?:[-*+]|\\d{1,9}[.)])\\s(?:\\s*\\[[ xX]\\]\\s)?)|(#{1,6}\\s))?' +
    '([\\s*_~\\[(`\\p{S}\\p{M}\\p{Cf}]*)',
  'u',
);
const labelledDecisionLeadRe = /^(?:locked[^\S\r\n\u2028\u2029]+)?decision[^\S\r\n\u2028\u2029]+/i;
const decisionIdAttemptRe = new RegExp(`^(?=(${ID_ATTEMPT_SOURCE}[A-Za-z0-9_-]*))\\1`);
/** The wider probe counts only a numbered id (`D-03`, `D4-01`, `D-INFRA-01`), not `D-Bus`. */
// phase-id-owner: the decision-id grammar (`D-INFRA-01`), not a phase id or bracket project code.
const numberedIdRe = /^D[0-9]*-(?:[A-Za-z][A-Za-z0-9_]*-)*[0-9]/;
/** What may follow the id: `[tag]`, `(tag)` and more ids after `,` `/` `&` `;` `–` or `and`. */
const idListRe = /^(?:\s*(?:\[[^\]]*\]|\([^)]*\)|(?:[,/&;](?:\s*and(?=\s))?|–|and(?=\s))\s*D[0-9]*-[A-Za-z0-9_-]+(?![A-Za-z0-9_-])))*/;
/** What makes an unbolded id a declaration: after the list and emphasis, `:` or a spaced dash or hyphen. */
const idTerminatorRe = /^[*_~`)\]]*(?::|\s+(?:[—–]|--?)\s)/;
/** A bare bold paragraph declares with a `:` after the list and emphasis, or a dash inside the bold. */
const boldLineTerminatorRe = /^(?:[*_~`)\]]*:|\s*[—–]|\s+--?\s)/;
/** The hyphen of an id range (`D-01-D-02`): one between a numbered id and the next. */
const rangeHyphenRe = /(?<=[0-9][a-z]?)-(?=D[0-9]*-[A-Za-z0-9])/;

/**
 * The ids a decision-shaped line attempts, else none, the lead id first. Bold
 * after a marker is an attempt on its own; an unbolded mention
 * (`- D-02 is related to caching.`) stays prose.
 */
function decisionShapedLineIds(line: string): string[] {
  const lead = decisionShapedLeadRe.exec(line);
  if (lead === null) return [];
  const [prefix, listMarker, heading, leadIn] = lead;
  if (leadIn.includes('~~')) return []; // struck through: withdrawn
  const bold = leadIn.includes('**') || leadIn.includes('__');
  const afterLead = line.slice(prefix.length);
  const label = labelledDecisionLeadRe.exec(afterLead)?.[0] ?? '';
  if (listMarker === undefined && heading === undefined && !bold && label === '') return [];
  const idMatch = decisionIdAttemptRe.exec(afterLead.slice(label.length));
  if (idMatch === null) return [];
  const id = idMatch[1];
  const rest = afterLead.slice(label.length + id.length);
  const list = idListRe.exec(rest)?.[0] ?? '';
  const tail = rest.slice(list.length);
  const declares =
    listMarker === undefined && heading === undefined
      ? (bold && boldLineTerminatorRe.test(tail)) || (label !== '' && idTerminatorRe.test(tail))
      : bold || heading !== undefined || idTerminatorRe.test(tail);
  if (!parseMissGuardRe.test(line) && !(declares && numberedIdRe.test(id))) return [];
  const more = list.replace(/\[[^\]]*\]|\([^)]*\)/g, '').match(/D[0-9]*-[A-Za-z0-9_-]+/g) ?? [];
  // Closing `_` emphasis is not part of an id; the lookbehind keeps the trim linear.
  return [id, ...more.filter((x) => numberedIdRe.test(x))]
    .flatMap((x) => x.split(rangeHyphenRe))
    .map((x) => x.replace(/(?<!_)_+$/, ''));
}

/** A same-length copy with closed HTML comments blanked; an unclosed or backticked `<!--` is text. Linear. */
function blankHtmlComments(text: string): string {
  const spans = scanInlineCodeSpans(text);
  let out = '';
  let at = 0;
  let span = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf('<!--', from);
    if (open === -1) break;
    while (span < spans.length && spans[span].end <= open) span += 1;
    if (span < spans.length && spans[span].start <= open) {
      from = spans[span].end;
      continue;
    }
    const close = text.indexOf('-->', open + 2);
    if (close === -1) break;
    out += text.slice(at, open) + text.slice(open, close + 3).replace(/[^\n]/g, ' ');
    at = close + 3;
    from = at;
  }
  return out + text.slice(at);
}

/**
 * #4130: bare-token evidence of decision-shaped content — a `D…-<alnum>` token
 * in running text. `D-01` matched before; the digit-run phase prefix (`D4-01`)
 * is added so token evidence agrees with the extractor's ID grammar
 * (DECISION_ID_SOURCE) instead of silently ignoring prefixed mentions.
 */
const decisionTokenRe = new RegExp(`\\bD[0-9]*-[A-Za-z0-9]`, 'm');

// #6993: inside a decisions block or section only a token leading a line or table
// cell counts (after list, heading or emphasis marks); a citation in prose does not.
// Limit: a citation wrapped so that it starts a line still counts as leading.
// `^` with the m flag also matches after U+2028/U+2029, so every run excludes them too (linear).
const leadDecisionTokenRe =
  /(?:^|\|)(?:(?![\r\n\u2028\u2029|])[\s\p{P}\p{S}\p{M}\p{Cf}]|\d{1,9}[.)]|[A-Za-z]\)|\[[xX]\])*D[0-9]*-[A-Za-z0-9]/mu;
// A labelled id counts as leading too: inside the bold run that opens a line or
// bullet (`- [TAG] **Decision D-01:**`), after a `Decision` / `Locked decision`
// label with or without a marker or bold (#7607), or anywhere in a heading line.
const labelledDecisionTokenRe =
  /^[^\S\r\n\u2028\u2029]*(?:#{1,6}[^\S\r\n\u2028\u2029][^\r\n\u2028\u2029]*?|(?:(?:[-*+]|\d{1,9}[.)]|[A-Za-z]\))[^\S\r\n\u2028\u2029]+)*(?:\[[^\]\r\n\u2028\u2029]*\][^\S\r\n\u2028\u2029]*)?(?:(\*\*|__)(?:(?!\1)[^\r\n\u2028\u2029])*?|(?:[Ll][Oo][Cc][Kk][Ee][Dd][^\S\r\n\u2028\u2029]+)?[Dd][Ee][Cc][Ii][Ss][Ii][Oo][Nn][^\S\r\n\u2028\u2029]+))(?<![A-Za-z0-9])D[0-9]*-[A-Za-z0-9]/m;
const hasLeadDecisionToken = (text: string): boolean =>
  leadDecisionTokenRe.test(text) || labelledDecisionTokenRe.test(text);

/**
 * #2347: format-agnostic evidence that a block/section holds real decision
 * ENTRIES the parser could not read — a bullet whose bold lead-in is an
 * ID-SHAPED token (uppercase prefix, optional digits, hyphen, alnum), whatever
 * the exact ID grammar. #1365's fail-loud guard originally reused the parser's
 * own `\bD-` test as its "is this decision-shaped?" evidence, so any prefix the
 * parser could not read (e.g. `D5-01` then, `DEC-01` now) was invisible to
 * BOTH parser and guard, collapsing `could-not-parse` into a clean
 * `none-present` pass.
 *
 * The ID-shape requirement (not "any bold bullet") is deliberate: a decisions
 * block or `### Claude's Discretion` sub-section legitimately contains prose
 * bullets with bold labels (`- **Scope:** …`, `- **Why:** …`, `- **Note:** …`).
 * Those are NOT decision entries and must stay `none-present` — a false
 * `could-not-parse` hard-blocks the plan gate. `[A-Z]+[0-9]*-[A-Za-z0-9]` matches
 * `D-01` / `D4-01` / `DEC-01` but not `Scope:` / `Why:` / `Follow-up:` (mixed
 * case) / `TODO:` (no `-<alnum>` id) — mirroring the parser's own `D-<alnum>`
 * shape without hardcoding the `D`.
 *
 * #4130 parity note: for the D-prefixed universe this detector's grammar
 * (`D` + digit-run + `-` + alnum) is exactly `DECISION_ID_SOURCE` above, so a
 * well-formed bullet the detector calls decision-shaped is now always one the
 * extractor can read. The detector stays WIDER on purpose (`DEC-01` is still
 * evidence): an ID grammar outside the parser's universe must keep failing
 * loud, never silently passing. The #4130 property tests pin both directions.
 */
const boldLeadInBulletRe = /^\s*-\s+\*\*[A-Z]+[0-9]*-[A-Za-z0-9]/m;

/**
 * #3939: a decision bullet's DECLARATION line — the `- **D[phase]-NN … **` bold
 * lead-in the three grammars above anchor on — may wrap across a line break.
 * Physical line breaks inside a bullet are markdown-insignificant, and GSD's own
 * discuss-phase writer emits the wrapped shape whenever a decision title runs
 * past the wrap column. All three grammars require the closing `**` in the same
 * string as the `- **D…-` anchor, so a wrapped declaration matched none of them
 * and fell to the #1365 parse-miss guard, forcing `could-not-parse` (which
 * hard-blocks `check.decision-coverage-plan`) on a well-formed CONTEXT.md.
 *
 * The repair is confined to how the LOGICAL bullet is assembled — the grammars
 * themselves are untouched, so every single-line form parses exactly as before.
 * #4130: the anchor uses `ID_ATTEMPT_SOURCE` (digit-run phase prefixes join
 * like bare ones; recognising more start shapes only reassembles the logical
 * bullet, which then parses or fails loud as itself).
 */
const decisionBulletStartRe = new RegExp(`^\\s*-\\s+\\*\\*${ID_ATTEMPT_SOURCE}`);

/**
 * A line that opens a new BLOCK-LEVEL construct, and therefore terminates the
 * bullet above it: a list marker of any family (`-`, `*`, `+`, `1.`, `1)`), an
 * ATX heading, a blockquote, or a table row. Joining never reaches across one of
 * these (nor across a blank/whitespace-only line, checked separately), so a
 * declaration whose bold run genuinely never closes cannot absorb the block
 * below it and get "closed" by an unrelated inline `**` — it stays a parse-miss
 * and still fails loud, which #1365's contract requires.
 *
 * The four MARKER families demand trailing whitespace so that a continuation
 * line opening with emphasis (`*in* the header.** …`) is text, not a bullet.
 * The table-row alternative deliberately does not: CommonMark tables may open
 * flush (`|Col1|Col2|`), and a leading `|` is never ordinary decision prose.
 * A `- ` line at ANY indent stops the join: a deeper one is #3169 nested
 * elaboration, which the main loop folds into the open decision itself.
 *
 * DELIBERATE DIVERGENCE from the sectionizer seam (ADR-1372): `iterateBullets`
 * recognises only the `N. ` ordered-list form (`numberedRe`,
 * src/markdown-sectionizer.cts), while this set also stops at the `N) ` form.
 * That is intentional and one-directional — this regex answers "may the join
 * cross this line?", where recognising MORE block openers is the conservative
 * answer (a missed terminator can manufacture a decision; a spare one can only
 * make a malformed bullet fail loud, which #1365 already wants). `N)` is a
 * CommonMark ordered-list marker, so a join must not reach across it whether or
 * not the seam's own bullet iterator yields it. Both forms are pinned by tests,
 * and a drift test asserts the seam still does NOT treat `N)` as a bullet, so
 * this divergence stays visible if either side moves.
 *
 * Accepted over-termination: continuation prose that happens to open with
 * digits-then-`.`/`)` ("10. really keeps going") or a literal `|` stops the join
 * early, so such a bullet fails loud rather than parsing. That is the same
 * markdown ambiguity every line-oriented reader carries, and this direction of
 * the trade is the one #1365 asks for — fail loud, never guess.
 */
const blockConstructRe = /^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>\s|\|)/;

/**
 * The id-adjacent `[tags]` REGION of a logical bullet, as far as it has been
 * assembled. Matching means the region is still unsettled, in one of two ways:
 * capture group 1 is present when the bracket is open (group 1 is the content
 * seen so far), and absent when the id has been read but no `[` has followed
 * yet — so a bracket may still open on the next absorbed line.
 *
 * A NON-match means the region is settled for good: the bracket closed, or
 * something other than `[` followed the id. Either way the join no longer has
 * to watch for a splice.
 *
 * The id character class is deliberately looser than the grammars' (it admits
 * an empty id, so a bare `- **D-` still counts as unsettled, and — #4130 — a
 * digit-run phase prefix between the `D` and the first hyphen). This regex only
 * answers "may an id-adjacent bracket still open here?", where recognising MORE
 * shapes is the conservative direction: an over-broad match can only make a
 * malformed bullet fail loud, while a missed one silently re-classifies.
 *
 * Only the ID-ADJACENT bracket matters: that is the one the three grammars turn
 * into `tags` (and therefore into `trackable`). A `[` further along the title is
 * ordinary text and does not restrict the join.
 */
const tagRegionRe = new RegExp(`^\\s*-\\s+\\*\\*D[0-9]*-[A-Za-z0-9_-]*\\s*(?:\\[([^\\]]*))?$`);

/**
 * #3939 (review): would folding `next` onto a lead-in whose `[tags]` bracket is
 * still open splice the inserted space INTO a tag token?
 *
 * Tags are comma-split and trimmed, so a space landing next to a delimiter
 * (`[`, `,`, `]`) changes nothing — `[informational,` + `deferred]` is still
 * exactly `[informational, deferred]`. A space landing anywhere else splits one
 * token into two (`[defer` + `red]` → `defer red`), which would not fail; it
 * would parse to a DIFFERENT tag, silently flipping `trackable` on a gate that
 * decides whether a decision must be covered. Refusing to join there leaves the
 * bullet unchanged, so it reaches the #1365 parse-miss guard and fails loud —
 * a wrong answer about coverage is worse than a blocked gate.
 *
 * `tail` is the bracket content accumulated so far, `next` the trimmed
 * continuation line.
 */
function wouldSpliceTagToken(tail: string, next: string): boolean {
  const before = tail.trimEnd();
  if (before === '' || before.endsWith(',') || before.endsWith('[')) return false;
  return !(next.startsWith(',') || next.startsWith(']'));
}

/**
 * True when the bullet's own bold lead-in — the FIRST bold run on the line —
 * is still open at end-of-line. Deliberately asks only about that first run
 * (not `**`-parity over the whole string), because that is the run the three
 * grammars anchor on: a balanced inline `**bold**` later in the body must not
 * make a terminated lead-in look open.
 */
function boldLeadInIsUnterminated(text: string): boolean {
  const open = text.indexOf('**');
  if (open === -1) return false;
  return text.indexOf('**', open + 2) === -1;
}

/**
 * Fold a decision bullet whose bold lead-in wraps into ONE logical line, so the
 * declaration grammars see the whole lead-in (#3939).
 *
 * Bounded and fail-loud-preserving: a wrapped declaration absorbs following
 * lines only until its lead-in closes, and a blank/whitespace-only line, a new
 * block-level construct (`blockConstructRe`), or the end of the block stops it.
 * If the lead-in never closes, the original line is emitted UNCHANGED — a
 * genuinely malformed bullet (e.g. an unterminated bold run) still reaches the
 * parse-miss guard and still fails loud, exactly as #1365 requires. Non-decision
 * lines pass through untouched, so continuation lines (#1372 FIX) and nested
 * cross-reference bullets (#3169) are handled by the main loop as before.
 *
 * The joined line keeps the FIRST physical line's leading whitespace, so the
 * `indentWidth` signal #3169 depends on is unchanged. Absorbed lines are
 * trimmed and re-joined with a single space, which is what a soft line break
 * means in markdown — so the join reproduces the rendered one-line text rather
 * than concatenating the raw bytes.
 *
 * One place that equivalence does not hold is inside the id-adjacent `[tags]`
 * bracket, where an inserted space can split a tag token and silently flip
 * `trackable`. The join stops there instead (`wouldSpliceTagToken`), leaving the
 * bullet to fail loud.
 *
 * Absorption stops at the first `**` on a continuation line, so an inline
 * `**bold**` INSIDE a wrapped title closes the run early. That is deliberate:
 * the result is byte-identical to what the same bullet written on one physical
 * line parses to (the text past the early close re-attaches through the main
 * loop's continuation folding), which is the whole contract here — wrapping is
 * markdown-insignificant, never a second grammar.
 *
 * `origins[n]` is the index in `lines` of the first physical line of logical line `n`.
 */
function joinWrappedBoldLeadIns(lines: string[]): { lines: string[]; origins: number[] } {
  const joined: string[] = [];
  const origins: number[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    origins.push(i);
    if (!decisionBulletStartRe.test(line) || !boldLeadInIsUnterminated(line)) {
      joined.push(line);
      continue;
    }

    // Absorbed lines accumulate as SEGMENTS joined by a single space, and each
    // new segment is searched on its own: the lead-in is known to be open at the
    // end of the declaration line, and the inserted space means a closing `**`
    // can never straddle a segment boundary, so the first `**` in any later
    // segment is the close. Scanning per segment (rather than re-searching the
    // accumulated string, which forces a rope flatten every iteration) keeps a
    // long unterminated run linear on the plan gate's hot path.
    const segments = [line];
    // Bracket content accumulated while the id-adjacent `[tags]` bracket is
    // still open; null when it is not open. O(1) per segment.
    let tagTail: string | null = null;
    // The logical text assembled so far, kept ONLY while the id-adjacent
    // bracket has yet to open, so a bracket that opens on ANY absorbed line
    // arms the splice guard — not just one that opens on the declaration line.
    // Null once the region settles (the bracket opened and `tagTail` took over,
    // or the id was followed by something else), so this never re-walks a long
    // absorption: a non-empty segment that is not a bracket-open settles the
    // region immediately, which bounds the string to a single extra join.
    let tagRegion: string | null = null;
    const declRegion = tagRegionRe.exec(line);
    if (declRegion !== null) {
      if (declRegion[1] === undefined) tagRegion = line;
      else tagTail = declRegion[1];
    }
    let scan = i + 1;
    let closed = false;
    while (scan < lines.length) {
      const trimmed = lines[scan].trim();
      if (trimmed === '' || blockConstructRe.test(trimmed)) break;
      if (tagTail !== null && wouldSpliceTagToken(tagTail, trimmed)) break;
      segments.push(trimmed);
      scan += 1;
      if (tagTail !== null) {
        tagTail = trimmed.indexOf(']') === -1 ? trimmed : null;
      } else if (tagRegion !== null) {
        tagRegion = `${tagRegion} ${trimmed}`;
        const opened = tagRegionRe.exec(tagRegion);
        if (opened === null) tagRegion = null;
        else if (opened[1] !== undefined) {
          tagTail = opened[1];
          tagRegion = null;
        }
      }
      if (trimmed.indexOf('**') !== -1) {
        closed = true;
        break;
      }
    }

    if (closed) {
      joined.push(segments.join(' '));
      i = scan - 1;
    } else {
      joined.push(line);
    }
  }

  return { lines: joined, origins };
}

/**
 * #6701: a bracket that opens the decision's body and names only non-trackable tags
 * (`- **D-10:** [informational] text`) is the tag the author meant, written after the bold id instead of
 * inside it. Honor it: leaving it as body text silently kept a decision trackable that the author had
 * marked informational. A bracket naming anything else (`[see D-3]`) stays ordinary text.
 */
function honorBodyLeadingTags(d: Decision): void {
  for (;;) {
    const m = d.text.match(/^\[([^\]]*)\]\s*/);
    if (!m) return;
    const tags = m[1].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (tags.length === 0 || !tags.every((t) => NON_TRACKABLE_TAGS.has(t))) return;
    d.tags = [...d.tags, ...tags.filter((t) => !d.tags.includes(t))];
    d.trackable = false;
    d.text = d.text.slice(m[0].length);
  }
}

interface ParseDecisionLinesResult {
  decisions: Decision[];
  parseMisses: number;
  /** #4794: the attempted D-ids of bullets that fell to the parse-miss guard. */
  unreadableIds: string[];
  /** #4882: the index in the block's physical lines of each parse-miss. */
  missLines: number[];
}

/** A `### ` heading in the form the discretion set is keyed by. */
function headingKey(heading: string): string {
  return heading.toLowerCase().replace(/[‘’‚‛“”„‟''"`]/g, '').trim();
}

/**
 * Parse decision lines from a block of text (the inner text of a <decisions>
 * or markdown-header section body). Returns the extracted decisions and a count
 * of parse-misses (lines that looked like D-NN bullets but failed both regexes).
 *
 * FIX B (#1365): parseMisses > 0 means the caller must treat the result as
 * could-not-parse even when some decisions were extracted — a silent drop is
 * worse than a fail-loud signal.
 *
 * #3939: physical lines are folded into logical bullets first, so a declaration
 * whose bold lead-in wraps is matched as the one bullet it is.
 */
function parseDecisionLines(block: string, warn = true): ParseDecisionLinesResult {
  const { lines, origins } = joinWrappedBoldLeadIns(block.split(/\r?\n/));
  const missLines: number[] = [];
  const out: Decision[] = [];
  let category = '';
  let inDiscretion = false;
  let current: Decision | null = null;
  let openIndent: number | null = null;
  let parseMisses = 0;
  const unreadableIds = new Set<string>();
  const candidates: { ids: string[]; shown: string; index: number }[] = [];

  const flush = (): void => {
    if (current) {
      current.text = current.text.trim();
      honorBodyLeadingTags(current);
      out.push(current);
      current = null;
      openIndent = null;
    }
  };

  // parseMisses > 0 forces could-not-parse even when other decisions parsed.
  // #4794: the ids let a caller capturing stdout (a JSON gate) name what to fix.
  const recordMiss = (ids: string[], shown: string, index: number): void => {
    parseMisses += 1;
    for (const id of ids) unreadableIds.add(id);
    missLines.push(origins[index]);
    if (warn) console.warn(`parseDecisions: ignored unparseable decision bullet: ${shown}`);
  };

  // #6710: the wider shapes only record ids, judged after the loop; they never change the walk.
  const visible = blankHtmlComments(lines.join('\n')).split('\n');
  const note = (index: number, from = 0): void => {
    const ids = decisionShapedLineIds(visible[index]).slice(from);
    if (ids.length > 0) candidates.push({ ids, shown: lines[index].trim(), index });
  };

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();

    // Track category headings (`### Heading`)
    const headingMatch = trimmed.match(/^###\s+(.+?)\s*$/);
    if (headingMatch) {
      flush();
      category = headingMatch[1];
      // Strip the full unicode-quote family so any rendering of "Claude's
      // Discretion" (ASCII apostrophe, curly U+2019 ’, U+2018 ‘,
      // U+201A, U+201B, double-quote variants U+201C/D/E/F, etc.) collapses
      // to the same key (FIX C + review F20).
      inDiscretion = DISCRETION_HEADINGS.has(headingKey(category));
      note(index);
      continue;
    }

    // Nested bullet under an open decision (#3212 Phase 3, #3169): a bullet
    // indented deeper than the currently-open decision's own bullet is that
    // decision's elaboration (e.g. a cross-reference to a sibling decision),
    // not a fresh declaration attempt — fold it into current.text exactly
    // like a continuation line, before it ever reaches the declaration/
    // parse-miss regexes below. A bullet at the SAME or a SHALLOWER indent
    // is unaffected — tested exactly as before this fix. See design doc
    // .gsd/phase/chore-3414-tokenizer-first-seam/40-design.md §1.3 for why
    // nesting depth, not bullet content, is the signal that distinguishes
    // this from a genuinely malformed top-level declaration.
    if (
      current &&
      openIndent !== null &&
      trimmed.startsWith('-') &&
      indentWidth(line) > openIndent
    ) {
      current.text += ' ' + trimmed;
      continue;
    }

    // A grammar reads only the lead id of `- **D-03, D-04:**` (#6710); a range it reads as neither end.
    const lead = (bulletColonRe.exec(line) ?? bulletEmDashRe.exec(line) ?? bulletTitledColonRe.exec(line))?.[1];
    if (lead !== undefined) note(index, rangeHyphenRe.test(lead) ? 0 : 1);

    // Colon form: `- **D[phase]-NN[ [tags]]:** text`
    const colonMatch = line.match(bulletColonRe);
    if (colonMatch) {
      flush();
      const id = colonMatch[1];
      const tags = colonMatch[2]
        ? colonMatch[2].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
        : [];
      const trackable = !inDiscretion && !tags.some((t) => NON_TRACKABLE_TAGS.has(t));
      current = { id, text: colonMatch[3], category, tags, trackable };
      openIndent = indentWidth(line);
      continue;
    }

    // Em-dash form: `- **D[phase]-NN[ [tags]] — title** body`
    const emDashMatch = line.match(bulletEmDashRe);
    if (emDashMatch) {
      flush();
      const id = emDashMatch[1];
      const tags = emDashMatch[2]
        ? emDashMatch[2].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
        : [];
      const trackable = !inDiscretion && !tags.some((t) => NON_TRACKABLE_TAGS.has(t));
      // The body (emDashMatch[3]) may be empty for the pure title form; the
      // title itself is embedded in the bold run but we report the body as text
      // (consistent with how the gate cares only about coverage, not title/body split).
      current = { id, text: emDashMatch[3] || '', category, tags, trackable };
      openIndent = indentWidth(line);
      continue;
    }

    // Titled-colon form: `- **D[phase]-NN[ [tags]]: Title.** body` (#1639). Checked LAST — it is
    // a strict superset of bulletColonRe, so it only catches bullets the colon-immediate
    // and em-dash forms missed (minimal blast radius). id + [tags] trackability honored;
    // the body after the closing bold run is reported as text.
    const titledColonMatch = line.match(bulletTitledColonRe);
    if (titledColonMatch) {
      flush();
      const id = titledColonMatch[1];
      const tags = titledColonMatch[2]
        ? titledColonMatch[2].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
        : [];
      const trackable = !inDiscretion && !tags.some((t) => NON_TRACKABLE_TAGS.has(t));
      current = { id, text: titledColonMatch[3] || '', category, tags, trackable };
      openIndent = indentWidth(line);
      continue;
    }

    // Parse-miss guard (FIX B + #1343, #4130): `- **D…` no grammar read — flush and report it.
    if (parseMissGuardRe.test(line)) {
      flush();
      recordMiss(decisionShapedLineIds(line), trimmed, index);
      continue;
    }

    // #6710: a deeper non-heading line is the open decision's elaboration, not a declaration.
    const nested = current && openIndent !== null && indentWidth(line) > openIndent;
    if (!nested || trimmed.startsWith('#')) note(index);

    // Continuation line for current decision (indented with space OR tab,
    // non-bullet, non-empty) — tab indentation must work too (review F12).
    if (current && trimmed !== '' && !trimmed.startsWith('-') && /^[ \t]/.test(line)) {
      current.text += ' ' + trimmed;
      continue;
    }

    // Blank line or unrelated content terminates the current decision
    if (trimmed === '') {
      flush();
    }
  }
  flush();
  // #6710: decided last, so a reference may come before the declaration.
  const read = new Set(out.map((d) => d.id));
  for (const { ids, shown, index } of candidates) {
    const unread = ids.filter((id) => !read.has(id));
    if (unread.length > 0) recordMiss(unread, shown, index);
  }
  return { decisions: out, parseMisses, unreadableIds: [...unreadableIds], missLines };
}

// ─── Primary entry point: extractDecisions ────────────────────────────────────

/**
 * Extract decisions from CONTEXT.md content with a typed outcome.
 *
 * Strategy (in priority order):
 * 1. If the content (fence-stripped) contains `<decisions>...</decisions>` blocks,
 *    parse ONLY those blocks (canonical form; markdown-header content outside blocks
 *    is ignored when a block is present — existing behavior preserved).
 * 2. Otherwise, look for a /decisions?/i heading and collect its section body.
 *    This is the T1 recall fix for #1364.
 * 3. If neither is found, return outcome based on decision-shape heuristics.
 */
export function extractDecisions(content: unknown): DecisionExtraction {
  return extract(content, true);
}

/** {@link extractDecisions}; `warn` is false for a caller that reports the misses itself (#4882). */
function extract(content: unknown, warn: boolean): DecisionExtraction {
  if (!content || typeof content !== 'string') {
    return { decisions: [], outcome: 'none-present' };
  }

  // Apply fence-stripping for block extraction (prevents example blocks inside
  // ``` fences from polluting the parser — review F11).
  const { text: stripped, unterminatedFence } = stripFencedCode(content);

  // ── Path 1: <decisions> blocks present ──────────────────────────────────────
  const taggedBlocks = extractTaggedBlocks(stripped, 'decisions');
  if (taggedBlocks.length > 0) {
    const combined = taggedBlocks.join('\n\n');
    const { decisions, parseMisses, unreadableIds } = parseDecisionLines(combined, warn);
    if (decisions.length > 0 && parseMisses === 0) {
      return { decisions, outcome: 'parsed' };
    }
    // FIX B: parse-misses present — could-not-parse even if some decisions extracted.
    if (parseMisses > 0) {
      return { decisions, outcome: 'could-not-parse', unreadableIds };
    }
    // FIX A: Block present but 0 extracted and no parse-misses.
    // Only report could-not-parse when there is genuine evidence of real decisions
    // that failed to parse: a bold-lead-in bullet (`- **…**`, any ID grammar — #2347),
    // a line leading with a `D[phase]-<alnum>` token (#4130, #6993), or an unterminated fence. An empty scaffold
    // (<decisions></decisions>) or an all-prose block has no such evidence — treat
    // as none-present so the gate passes cleanly.
    const hasDecisionTokenInBlock = hasLeadDecisionToken(combined);
    const hasBoldLeadInBullet = boldLeadInBulletRe.test(combined);
    if (hasDecisionTokenInBlock || hasBoldLeadInBullet || unterminatedFence) {
      return { decisions: [], outcome: 'could-not-parse' };
    }
    return { decisions: [], outcome: 'none-present' };
  }

  // ── Path 2: markdown-header fallback (#1364 fix) ─────────────────────────────
  // Use the seam's collectSection to find a /decisions?/i heading section.
  // levelBounded:true → stop at next same-or-higher-level heading.
  // stripFences:true → inner fences inside the section body are stripped.
  const section = collectSection(
    content,
    (h) => /decisions?\b/i.test(h.text),
    { levelBounded: true, stripFences: true },
  );

  if (section !== null) {
    const headingLine = `${'#'.repeat(section.heading.level)} ${section.heading.text}`;
    const headingIds = decisionShapedLineIds(blankHtmlComments(headingLine));
    const { decisions, parseMisses, unreadableIds } = parseDecisionLines(section.body, warn);
    const readIds = new Set(decisions.map((d) => d.id));
    const unreadHeadingIds = headingIds.filter((id) => !readIds.has(id));
    if (decisions.length > 0 && parseMisses === 0 && unreadHeadingIds.length === 0) {
      return { decisions, outcome: 'parsed' };
    }
    // FIX B: parse-misses present — could-not-parse even if some decisions extracted.
    if (parseMisses > 0 || unreadHeadingIds.length > 0) {
      if (unreadHeadingIds.length > 0 && warn) {
        console.warn(`parseDecisions: ignored unparseable decision bullet: ${headingLine}`);
      }
      return {
        decisions,
        outcome: 'could-not-parse',
        unreadableIds: [...new Set([...unreadHeadingIds, ...unreadableIds])],
      };
    }
    // FIX A: Heading found but 0 extracted and no parse-misses.
    // Report could-not-parse when the section body holds a decision-entry-shaped
    // bold-lead-in bullet (`- **…**`, any ID grammar — #2347) or a line-leading `D[phase]-<alnum>` token (#4130). A
    // heading with only prose, sub-headings, or all-discretion content (no such
    // evidence) is a legitimate empty/discretion section → none-present.
    const hasDecisionTokenInSection = hasLeadDecisionToken(section.body);
    const hasBoldLeadInBulletInSection = boldLeadInBulletRe.test(section.body);
    if (hasDecisionTokenInSection || hasBoldLeadInBulletInSection) {
      return { decisions: [], outcome: 'could-not-parse' };
    }
    return { decisions: [], outcome: 'none-present' };
  }

  // ── Path 3: no blocks, no heading ────────────────────────────────────────────
  // Apply shape heuristics to distinguish none-present from could-not-parse.
  // We re-use the already-computed unterminatedFence and check for decision tokens.
  const hasDecisionToken = decisionTokenRe.test(stripped);
  if (unterminatedFence || hasDecisionToken) {
    return { decisions: [], outcome: 'could-not-parse' };
  }

  return { decisions: [], outcome: 'none-present' };
}

// ─── inspectDecisionFormat: the write-time view (#4882) ───────────────────────

export interface DecisionFormatInspection {
  /** `<decisions>`, the heading of the section read instead, or null when there is neither. */
  section: string | null;
  outcome: DecisionOutcome;
  unreadableIds: string[];
  /** 1-based file lines, ascending and unique: everything a failing check did not read. */
  lines: number[];
  /** A decision is readable outside HTML comments, under a category the plan gate tracks. */
  hasDecision: boolean;
  /** The section holds text, fenced or not, outside HTML comments and the exempt headings. */
  hasContent: boolean;
  /** The opening line of the code fence that hides decisions, or null. It may be closed. */
  hidingFence: number | null;
  /** The line of a decisions tag outside any pair, when no section and no decision were read. */
  loneTag: number | null;
}

/** Headings whose content needs no decision id, beside the discretion headings. */
const FOLDED_TODOS_HEADING = 'folded todos';
const listItemRe = /^\s*(?:[-*+]|\d{1,9}[.)])\s/;

const isExempt = (key: string): boolean => DISCRETION_HEADINGS.has(key) || key === FOLDED_TODOS_HEADING;

/**
 * The same number of lines, with what needs no decision blanked: HTML comments, and each exempt
 * `### ` heading with what is under it, up to the next heading of level 1 to 3.
 */
function outsideExempt(lines: string[], skipped = isExempt): string[] {
  let exempt = false;
  return blankHtmlComments(lines.join('\n')).split('\n').map((line) => {
    const trimmed = line.trim();
    if (/^#{1,3}\s/.test(trimmed)) exempt = /^###\s/.test(trimmed) && skipped(headingKey(trimmed.slice(3)));
    return exempt ? '' : line;
  });
}

/** `---`, `***` or `___`, tested on a line with its spaces removed. */
const thematicBreakRe = /^(?:-{3,}|\*{3,}|_{3,})$/;

/**
 * The indexes in `lines` of each top-level list item and each paragraph's first line: the places a
 * decision would be written. Nested items and continuation lines are part of what is above them.
 */
function contentStarts(lines: string[]): number[] {
  const starts: number[] = [];
  let itemIndent: number | null = null;
  let inParagraph = false;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    const divider = /^#{1,6}(?:\s|$)/.test(trimmed) || thematicBreakRe.test(trimmed.replace(/\s/g, ''));
    if (trimmed === '' || divider) {
      inParagraph = false;
      if (divider) itemIndent = null;
      continue;
    }
    const indent = indentWidth(line);
    if (listItemRe.test(line)) {
      if (itemIndent === null || indent <= itemIndent) {
        starts.push(index);
        itemIndent = indent;
      }
    } else if (!inParagraph && !(itemIndent !== null && indent > itemIndent)) {
      starts.push(index);
      itemIndent = null;
    }
    inParagraph = true;
  }
  return starts;
}

const decisionsTagRe = /<\/?decisions>/;
/** Any spelling of the tag. `[^<>]` ends each attempt at the next `<`, so a long line stays linear. */
const looseDecisionsTagRe = /<\/?decisions(?=[\s/>])[^<>]*>/i;

/** Whether `text` holds a `<decisions>` tag whose partner it does not hold. */
const hasUnpairedTag = (text: string): boolean =>
  decisionsTagRe.test(stripTaggedBlocks(text, 'decisions', false, true));

/** The decisions section of a text: its lines, each with its line number in that text. */
function decisionsSection(text: string): {
  section: string | null;
  sectionHeadingLine: number | null;
  sectionHeadingText: string | null;
  body: string[];
  /** 0 for the gap between two blocks. */
  numbers: number[];
  /** The heading section is followed only by blank lines, so a fence after it stands inside it. */
  runsToEnd: boolean;
} {
  const body: string[] = [];
  const numbers: number[] = [];
  let counted = 0;
  let line = 1;
  const add = (start: number, end: number): void => {
    for (; counted < start; counted += 1) if (text[counted] === '\n') line += 1;
    for (const [k, bodyLine] of text.slice(start, end).split(/\r?\n/).entries()) {
      body.push(bodyLine);
      numbers.push(line + k);
    }
  };

  let section: string | null = null;
  let sectionHeadingLine: number | null = null;
  let sectionHeadingText: string | null = null;
  let runsToEnd = false;
  const spans = extractTaggedBlockSpans(text, 'decisions');
  if (spans.length > 0) {
    section = '<decisions>';
    for (const [i, span] of spans.entries()) {
      if (i > 0) {
        body.push('');
        numbers.push(0);
      }
      add(span.start, span.end);
    }
  } else {
    const collected = collectSection(text, (h) => /decisions?\b/i.test(h.text), { levelBounded: true });
    if (collected !== null) {
      section = collected.heading.text;
      sectionHeadingLine = collected.heading.line;
      sectionHeadingText = `${'#'.repeat(collected.heading.level)} ${collected.heading.text}`;
      runsToEnd = text.slice(collected.bodyEnd).trim() === '';
      add(collected.bodyStart, collected.bodyEnd);
    }
  }

  return { section, sectionHeadingLine, sectionHeadingText, body, numbers, runsToEnd };
}

/**
 * What the decisions section of CONTEXT.md holds, with one list of the file lines a failing check did
 * not read. Outcome and ids are {@link extractDecisions}'s, except that hidden decisions are
 * `could-not-parse`; the lines come from the same section and the same parser, run with each fenced
 * line blanked so that line numbers stay the file's. A passing file has no lines. Warns nothing.
 */
export function inspectDecisionFormat(content: string): DecisionFormatInspection {
  const extraction = extract(content, false);
  const fileLines = content.split('\n');
  const fences: { line: number; closed: boolean; inside: string; raw: string }[] = [];
  for (const { openLineIdx, closeLineIdx } of scanFencedBlocks(fileLines)) {
    const closed = closeLineIdx !== -1;
    const end = closed ? closeLineIdx : fileLines.length - 1;
    fences.push({
      line: openLineIdx + 1,
      closed,
      // Without the CR of a CRLF file, or a decision on the fence's last line is not read.
      inside: fileLines.slice(openLineIdx + 1, closed ? end : end + 1).map((l) => l.replace(/\r$/, '')).join('\n'),
      raw: fileLines.slice(openLineIdx, end + 1).join('\n'),
    });
    for (let i = openLineIdx; i <= end; i += 1) fileLines[i] = '';
  }
  const text = fileLines.join('\n');

  const { section, sectionHeadingLine, sectionHeadingText, body, numbers, runsToEnd } = decisionsSection(text);
  const { missLines } = parseDecisionLines(body.join('\n'), false);
  // The plan gate's categories: only Discretion is left out, and the parser ends it only at a `### `.
  const hasDecision = parseDecisionLines(blankHtmlComments(body.join('\n')), false)
    .decisions.some((d) => !DISCRETION_HEADINGS.has(headingKey(d.category)));
  const starts = hasDecision ? [] : contentStarts(outsideExempt(body)).map((i) => numbers[i]);

  // The fences with text that stand in the section. The section is read again with each one marked,
  // because blank lines at its end are not part of it.
  const withText = new Set(fences.filter((f) => f.inside.trim() !== '').map((f) => f.line));
  const marked = decisionsSection(fileLines.map((l, i) => (withText.has(i + 1) ? 'x' : l)).join('\n'));
  const standing = (skipped: (key: string) => boolean): Set<number> => new Set(
    outsideExempt(marked.body, skipped).flatMap((l, i) => (l !== '' && withText.has(marked.numbers[i]) ? [marked.numbers[i]] : [])),
  );
  const listed = standing(isExempt);
  // A fence that holds a decision bullet, well-formed or not, hides it, except under Discretion.
  const tracked = standing((key) => DISCRETION_HEADINGS.has(key));
  const holdsDecision = (inside: string): boolean => {
    const shown = blankHtmlComments(inside);
    const { decisions, missLines: misses } = parseDecisionLines(shown, false);
    // Only a bullet counts: a code comment such as `# D-01: start the queue` is a miss too.
    const shownLines = shown.split('\n');
    return decisions.length > 0 || misses.some((i) => /^\s*-\s/.test(shownLines[i]));
  };
  const holding = fences.filter((f) => tracked.has(f.line) && holdsDecision(f.inside)).map((f) => f.line);

  // Beside a readable decision, a fence hides an edge of the section when an unclosed one holds any
  // decisions tag, or a closed one holds a tag without its partner while the visible text has one too.
  // Without one, any fence that holds a tag does. An unclosed fence also does when it stands inside
  // the heading section or nothing else explains a could-not-parse.
  const visibleUnpaired = hasUnpairedTag(text);
  const tagged = fences.filter((f) => (!hasDecision || !f.closed
    ? decisionsTagRe.test(f.raw)
    : visibleUnpaired && hasUnpairedTag(f.raw)));
  const unparsed = extraction.outcome === 'could-not-parse';
  const open = tagged.length === 0 && (runsToEnd || (unparsed && missLines.length === 0))
    ? fences.find((f) => !f.closed)
    : undefined;
  const edges = [...tagged, ...(open === undefined ? [] : [open])].map((f) => f.line);
  let loneTag: number | null = null;
  if (!hasDecision && section === null && tagged.length === 0) {
    loneTag = blankHtmlComments(text).split('\n').findIndex((l) => looseDecisionsTagRe.test(l)) + 1 || null;
  }

  const hidden = edges.length > 0 || loneTag !== null || holding.length > 0;
  const fails = hidden || unparsed || (!hasDecision && starts.length + listed.size > 0);
  let found = [...starts, ...missLines.map((i) => numbers[i]), ...(fails ? listed : []), ...holding, ...edges];
  if (loneTag !== null) found.push(loneTag);
  let headingFlagged = false;
  if (sectionHeadingLine !== null && sectionHeadingText !== null && unparsed) {
    const headingIds = decisionShapedLineIds(blankHtmlComments(sectionHeadingText));
    if (headingIds.some((id) => (extraction.unreadableIds ?? []).includes(id))) {
      found.push(sectionHeadingLine);
      headingFlagged = true;
    }
  }
  if (unparsed && missLines.length === 0 && !headingFlagged && edges.length === 0 && loneTag === null) {
    // No bullet failed the grammar: report the lines that made the content look like decisions.
    const searched = section === null ? fileLines : body;
    const isEvidence = (l: string): boolean =>
      section === null ? decisionTokenRe.test(l) : boldLeadInBulletRe.test(l) || hasLeadDecisionToken(l);
    found = found.concat(searched.flatMap((l, i) => (isEvidence(l) ? [section === null ? i + 1 : numbers[i]] : [])));
  }

  const read = tagged.length > 0 || loneTag !== null ? '<decisions>' : section;
  return {
    section: read,
    outcome: hidden ? 'could-not-parse' : extraction.outcome,
    unreadableIds: extraction.unreadableIds ?? [],
    lines: [...new Set(found)].sort((a, b) => a - b),
    hasDecision,
    hasContent: read !== null && (starts.length > 0 || listed.size > 0),
    hidingFence: edges[0] ?? holding[0] ?? (hasDecision ? null : [...listed][0] ?? null),
    loneTag,
  };
}

// ─── parseDecisions: thin delegate (backwards-compatible entry point) ─────────

/**
 * Parse trackable decisions from CONTEXT.md content.
 *
 * Thin delegate over extractDecisions — callers receive the decisions array
 * exactly as before; nothing breaks. Use extractDecisions directly when the
 * outcome enum is needed (e.g. for the fail-loud gate logic).
 *
 * Returns ALL D-NN decisions found (including non-trackable ones, with
 * `trackable: false`). Callers that only want the gate-enforced decisions
 * should filter `.filter(d => d.trackable)`.
 */
export function parseDecisions(content: unknown): Decision[] {
  return extractDecisions(content).decisions;
}

/**
 * #6700: whether `haystack` cites decision `id`. The id counts as a whole token, optionally followed by
 * ONE lowercase letter (`D-08a`, a citation of a sub-rule); the lettered form covers the bare id only
 * when `<id><letter>` is not itself a declared decision, because the id grammar makes `D-08a` a legal
 * decision of its own. `D-080`, `D-08ab` and every other continuation never match.
 */
export function citesDecisionId(haystack: string, id: string, declaredIds: readonly string[] = []): boolean {
  const re = new RegExp(`\\b${escapeRegex(id)}([a-z]?)\\b`, 'g');
  for (const m of haystack.matchAll(re)) {
    if (m[1] === '' || !declaredIds.includes(`${id}${m[1]}`)) return true;
  }
  return false;
}
