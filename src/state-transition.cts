/**
 * STATE.md Transition Module — ADR-1769.
 *
 * Phase 1 substrate: field-classification table, section constants, the pure
 * `transitionCore` dispatch, and the `beginPhase` intent (migrating
 * `cmdStateBeginPhase` in state.cts onto this seam).
 *
 * Sibling/super-module of the STATE.md Document Module (state-document.cjs):
 * consumes its `stateExtractField` / `stateReplaceField` primitives. Body
 * section headings live as constants here (single writer after migration).
 *
 * Pure core + injected I/O (ADR-1769 §3): the exported `transitionCore` is a
 * pure function `(content, intent, deps) → result`; adapters that own locks,
 * file I/O, and the disk-scan wrap it.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatter = require('./frontmatter.cjs');
import { stateReplaceField, stateExtractField, stateFieldRead, stateFieldWriteTarget, stateFieldValue, stateReplaceFieldIfTemplate, stateReplaceFieldWithFallback, stateReplaceFieldInSession, stateCurrentPositionSlice, stateCurrentPositionSection, isCurrentPositionHeading, isStateTemplateDefault, leadingCalendarDate } from './state-document.cjs';
import { recordedPhaseField, KNOWN_TEMPLATE_DEFAULTS, toFiniteNumber, computeProgressPercent, fieldContinuationEnd, normalizeStateStatus, raiseToRecord, countsToWrite, findProgressPercent, maskClosedFences } from './state-document.cjs';
import type { OpenPhases, PhasesOnRecord } from './state-document.cjs';
import { isStateSectionTarget, type StateSectionTarget } from './state-document.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7459: roadmap-parser.cjs is an export= CommonJS module
import roadmapParserMod = require('./roadmap-parser.cjs');
const { looksLikeMilestoneName } = roadmapParserMod;
import { tokenizeHeadings, withSection, maskFences, scanFencedBlocks } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { deriveProgressFromRoadmap, clampPercent, clampPercentFromFraction, renderProgressBar } from './phase-lifecycle.cjs';
import { capCodeUnits } from './code-unit-cap.cjs';
import { milestoneVersionOf } from './roadmap-progress.cjs';
import { escapeRegex } from './pattern.cjs';
import { runtimeCommand } from './runtime-slash.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-id.cjs is an export= CommonJS module
import phaseIdMod = require('./phase-id.cjs');
const { comparePhaseNum, parsePhaseFromProse } = phaseIdMod;
// #4129: the completion-ratio kernel for the resync-arm ratchet's percent
// (planning-scope's SCOPE — state-document's own dependency, no cycle here:
// state-document never imports this module).
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import stateMdSchemaMod = require('./state-md-schema.cjs');
const { STATE_FIELD_SCHEMA } = stateMdSchemaMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5320: io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
const { ERROR_REASON, formatDiagnosticToken } = ioMod;
type StateFieldSchema = stateMdSchemaMod.StateFieldSchema;

const { extractFrontmatter, reconstructFrontmatter, stripFrontmatter, FRONTMATTER_UNPARSEABLE, propagateCommentChannel, spliceFrontmatter, frontmatterBlock, isFrontmatterWriteRefusal } = frontmatter;

export function formatProgressMachineSegment(percent: number): string {
  // ADR-3180 Decision 7: rounding and the 100 ceiling belong to the
  // completion-ratio kernel. The floor is added here because this helper is
  // also fed persisted frontmatter values (hand-editable, unlike the
  // count-shaped entries into that kernel). Bar and printed percent use the
  // clamped value so the two halves of the segment can never disagree.
  // #4294: the CELL count is the render kernel's — `renderProgressBar` holds a
  // sub-100 percent one cell short of full, so `[██████████]` beside `95%`
  // cannot recur here as a seventh inline copy of the rounding.
  const clamped = Math.max(0, clampPercentFromFraction(percent / 100));
  return `[${renderProgressBar(clamped, 10)}] ${clamped}%`;
}

/** The pattern of the line `stateReplaceProgressPercent` redraws in `body`, or null. */
function progressLinePattern(body: string): RegExp | null {
  const boldProgressPattern = /^([ \t]*\*\*Progress:\*\*[ \t]*)([^\r\n]*)$/im;
  const plainProgressPattern = /^(Progress:[ \t]*)([^\r\n]*)/im;
  if (boldProgressPattern.test(body)) return boldProgressPattern;
  return plainProgressPattern.test(body) ? plainProgressPattern : null;
}

/** An offset on the line `stateReplaceProgressPercent` redraws in `body`, or null. */
export function stateProgressLineAt(body: string): number | null {
  const pattern = progressLinePattern(body);
  return pattern ? pattern.exec(body)?.index ?? null : null;
}

// Consumers (a future STATE.md writer that bypasses all three reintroduces the
// #4213 divergence class): `cmdStateUpdateProgress` and `syncCore`'s progress
// intent (both in this module) plus the post-sync body reconciliation in
// `applyPostSyncPreservation` (src/state.cts). `cmdStateSync` never reaches
// that reconciliation — ADR-3408 §8.3: `state sync` lets the body win, so
// preservation must NOT run — which is why its correctness comes from
// `syncCore`'s call here.
export function stateReplaceProgressPercent(content: string, percent: number): string | null {
  const body = stripFrontmatter(content);
  // #2177: bold `**Progress:**` takes priority over the plain `^Progress:`
  // form, so an earlier free-text line starting with `Progress:` cannot
  // capture the rewrite ahead of the real status line.
  //
  // #4243 (follow-up to #4453, maintainer ruling 2026-09-07): the bold form
  // is also ANCHORED to line start, with same-line leading whitespace only —
  // the exact idiom #4453 applied to stateReplaceField's bold branch. The
  // pre-fix pattern carried no `^` and no `m` flag, so a bold percent-ish
  // label quoted MID-SENTENCE inside prose (an Accumulated Context bullet
  // mentioning `**Progress:**`) captured the machine-segment rewrite and
  // destroyed the rest of its line, silently, while the real Progress line
  // stayed stale — every caller (cmdStateUpdateProgress, syncCore's percent
  // arm, applyPostSyncPreservation) feeds the whole document. #2177's own
  // recorded requirements are unaffected: the frontmatter is stripped before
  // matching (its defect was the YAML `progress:` key shadowing the body
  // line), the suffix-preserving machine-segment swap is untouched, and the
  // bold-beats-plain priority now governs LINE-START forms. The leading class
  // is `[ \t]*`, deliberately NOT `\s*` — `^\s*\*\*` can consume the newlines
  // before the label into the match and drop them on rebuild (#4010's
  // same-line confinement hazard). `$` is explicit-and-inert (`[^\r\n]*`
  // never crosses line terminators) and documents that the match ends at
  // end-of-line.
  const pattern = progressLinePattern(body);
  if (!pattern) return null;
  // #7455: the whole number goes, sign, range and decimals included (`70-80%`, `80.[bar] 81%`).
  const progress = formatProgressMachineSegment(percent);
  const updatedBody = body.replace(pattern, (_match: string, prefix: string, value: string) => {
    const found = findProgressPercent(value);
    return `${prefix}${found ? `${value.slice(0, found.start)}${progress}${value.slice(found.end)}` : progress}`;
  });
  return content.slice(0, content.length - body.length) + updatedBody;
}

/**
 * ADR-3473 §8.1 (#3881, consequence 2 wiring): does `existingFm` carry the
 * `FRONTMATTER_UNPARSEABLE` marker `extractFrontmatter` sets when a
 * frontmatter-fenced region exists but failed to parse (malformed YAML, or a
 * refused anchor/alias/merge key)? A plain `Object.keys(existingFm).length >
 * 0` check cannot distinguish that case from "no frontmatter block at all" —
 * both parse to `{}` — so every `hasFrontmatter`-gated reassemble below would
 * silently drop the raw frontmatter block on the next write. The marker is a
 * non-enumerable-to-Object.keys Symbol key, so this check is additive and
 * never fires for the genuinely-empty case.
 */
function isUnparseableFrontmatter(existingFm: Record<string, unknown>): boolean {
  return (existingFm as unknown as Record<symbol, unknown>)[FRONTMATTER_UNPARSEABLE] === true;
}

/**
 * ADR-3473 §8.1 (#3881): the exact bytes `stripFrontmatter` removed from the
 * front of `content` to produce `strippedBody` — i.e. `content`'s raw
 * frontmatter-fenced prefix, verbatim, whether or not it parsed. Reassembling
 * with this prefix (instead of dropping it under `hasFrontmatter === false`)
 * is what preserves an UNPARSEABLE frontmatter block across a write; it is a
 * no-op difference from `content` itself when `strippedBody === content`
 * (nothing was stripped).
 */
function rawFrontmatterPrefix(content: string, strippedBody: string): string {
  return content.slice(0, content.length - strippedBody.length);
}

/**
 * Shared frontmatter-strip-and-reassemble preamble (#3881 review, finding 5): the
 * `existingFm` / `hasFrontmatter` / `stripFrontmatter` / `fmPrefix` / `unparseableFm` /
 * `reassemble` block above was copy-pasted at every `*Core` transition below (and, before
 * this change, hand-inlined a sixth time in `state.cts`'s `cmdStateCompletePhase` instead of
 * importing `isUnparseableFrontmatter`/`rawFrontmatterPrefix`). One helper, one place to fix
 * the frontmatter-preservation contract. `reassemble` is parameterized on the (possibly
 * further-mutated) body rather than closing over it, matching every call site's existing
 * usage — several reassign `body` after this preamble runs and reassemble the FINAL body,
 * not the one captured here.
 */
export type FrontmatterReassembly = {
  existingFm: Record<string, unknown>;
  hasFrontmatter: boolean;
  body: string;
  fmPrefix: string;
  unparseableFm: boolean;
  reassemble: (b: string) => string;
};

export function beginFrontmatterReassembly(
  content: string,
  sourcePath?: string,
): FrontmatterReassembly {
  const existingFm = extractFrontmatter(content, sourcePath) as Record<string, unknown>;
  const hasFrontmatter = Object.keys(existingFm).length > 0;
  const body = stripFrontmatter(content);
  // ADR-3473 §8.1 (#3881): computed from the ORIGINAL content/body pair, before any caller
  // reassigns `body` further — the captured prefix is always the exact bytes stripped from
  // the ORIGINAL content, regardless of what the caller does with `body` afterward.
  const fmPrefix = rawFrontmatterPrefix(content, body);
  const unparseableFm = isUnparseableFrontmatter(existingFm);
  const reassemble = (b: string): string =>
    hasFrontmatter
      ? `---\n${reconstructFrontmatter(existingFm as unknown as Frontmatter)}\n---\n\n${b}`
      : unparseableFm
        ? `${fmPrefix}${b}`
        : b;
  return { existingFm, hasFrontmatter, body, fmPrefix, unparseableFm, reassemble };
}

// Stop predicate for section-body slicing: a level-2+ heading ends the section.
const STOP_H2_PLUS = (lv: number): boolean => lv >= 2;

// ----------------------------------------------------------------------------
// Field-classification table (ADR-1769 §4)
// ----------------------------------------------------------------------------
//
// Two-column shape per ADR: `{ source, preservation }`. Source alone is
// insufficient because two fields can share a source but need different
// preservation rules (e.g. `current_phase` and `last_activity` are both
// `derived-from-body`, but `current_phase` preserves-when-unchanged per #1230
// while `last_activity` always re-derives). Codex review of Phase 1 caught
// the collapsed-enum shape as a substrate defect that wouldn't survive
// Phases 2–7.

/**
 * #3873 (ADR-3473 §8.8): the four closed vocabularies below moved to
 * `src/state-md-schema.cts` — the leaf module `FIELD_CLASSIFICATION`'s
 * projection is now derived from — and are re-exported here BY THE SAME NAME
 * so no existing importer of this module needs to change (`state.cts`
 * consumes them via `stateTransitionMod.FieldSource` etc., the namespace
 * access pattern this module's plain `export type` already supported before
 * this move). See `state-md-schema.cts` for the full ADR-3408 Decision 1
 * ("Greenspun's Tenth Rule" — closed vocabulary, never an open predicate slot)
 * docstring these four used to carry directly.
 */
export type FieldSource = stateMdSchemaMod.FieldSource;
export type FieldPreservation = stateMdSchemaMod.FieldPreservation;
export type FieldGuard = stateMdSchemaMod.FieldGuard;
export type FieldMergeStrategy = stateMdSchemaMod.FieldMergeStrategy;

export type FieldClassification = {
  source: FieldSource;
  preservation: FieldPreservation;
  /** Closed vocabulary (see the comment above). Adding a member is an ADR-3408 amendment, not a table edit. */
  guard?: FieldGuard;
  /** Closed vocabulary. Same rule. */
  mergeStrategy?: FieldMergeStrategy;
};

/**
 * Single source of truth for "which fields win when frontmatter and body
 * disagree". Transitions declare which body fields they touch; the core
 * consults the table to apply the preservation policy uniformly.
 *
 * Adding a new STATE.md field = one row here, not 9 transition edits.
 *
 * Field set verified against `buildStateFrontmatter` (state.cts:1474) — every
 * frontmatter key emitted there has a row here.
 *
 * Frozen null-prototype object: prevents prototype-pollution lookups
 * (`FIELD_CLASSIFICATION['toString']` returns undefined, not the inherited
 * function). Use `getFieldClassification()` for lookups.
 */
/**
 * #3873 (ADR-3473 §8.8): PROJECTED from `STATE_FIELD_SCHEMA`
 * (`src/state-md-schema.cts`) rather than hand-maintained here. Byte-identical
 * to the pre-#3873 literal table — same 19 keys, same key ORDER (walks
 * `Object.keys(STATE_FIELD_SCHEMA)` directly; see that module's row-order
 * comment for why this is the one projection allowed to do that), same
 * per-row shape (`{source, preservation, guard?, mergeStrategy?}`, in that
 * key order, `guard`/`mergeStrategy` present only when the schema row carries
 * them — never as an `undefined` own-property), same frozen null-prototype
 * container. Pinned by `tests/state-transition.test.cjs`'s
 * `fieldClassificationProjectionMatchesTodaysTable`, whose comparand is
 * today's literal copied VERBATIM into the test (never re-derived from this
 * schema — see that test's own docstring on why a self-referential parity
 * test proves nothing).
 */
export const FIELD_CLASSIFICATION: Readonly<Record<string, FieldClassification>> = Object.freeze(
  Object.keys(STATE_FIELD_SCHEMA).reduce((acc, key) => {
    const row: StateFieldSchema = STATE_FIELD_SCHEMA[key];
    const projected: FieldClassification = { source: row.source, preservation: row.preservation };
    if (row.guard !== undefined) projected.guard = row.guard;
    if (row.mergeStrategy !== undefined) projected.mergeStrategy = row.mergeStrategy;
    acc[key] = projected;
    return acc;
  }, Object.create(null) as Record<string, FieldClassification>),
);

/**
 * Which BODY field feeds each frontmatter key.
 *
 * `FIELD_CLASSIFICATION` above answers "who wins when frontmatter and body
 * disagree"; this answers "and what is the body one called". They are separate
 * questions and this one is display/routing knowledge, not preservation policy,
 * so it does not widen the ADR-3408-governed table.
 *
 * #3699: `state update stopped_at …` reported `Field "stopped_at" not found in
 * STATE.md` — byte-identical to what a genuinely absent field reports. The key
 * IS present; it is a projection of a body field, and the message pointed away
 * from the route that works. Naming the source is what makes the two cases
 * distinguishable.
 *
 * Transcribed from `buildStateFrontmatter` (`state.cts`), which is the real
 * deriver. That makes this a SECOND copy of knowledge that already exists, so it
 * ships with a parity test asserting this key set equals the body-derived key set
 * the builder actually emits (CLAUDE.md → Generative Fix Divergence). Keys the
 * builder derives from disk, an external file, or the clock have no body source
 * and are deliberately ABSENT here rather than mapped to a lie.
 */
/**
 * #3873 (ADR-3473 §8.8): PROJECTED from `STATE_FIELD_SCHEMA`
 * (`src/state-md-schema.cts`)'s `bodySource` field, in this EXPLICIT key
 * order. This order is NOT `STATE_FIELD_SCHEMA`'s own row order filtered down
 * to the body-sourced keys — the pre-#3873 literal already put `status`
 * before `stopped_at`/`paused_at` here while `FRONTMATTER_KEY_TO_BODY_LABEL`
 * (`src/state.cts`) put it AFTER them, i.e. the two pre-existing tables
 * disagreed with each other's order too, and this projection must reproduce
 * ITS table's order specifically. Byte-identical to the pre-#3873 literal —
 * same 8 keys, same order, same frozen null-prototype container with frozen
 * per-key arrays. Pinned by `tests/state-transition.test.cjs`'s
 * `bodySourceProjectionMatchesTodaysTable`.
 */
const FRONTMATTER_BODY_SOURCE_KEY_ORDER = Object.freeze([
  'current_phase',
  'current_phase_name',
  'current_plan',
  'status',
  'stopped_at',
  'paused_at',
  'last_activity',
  'last_activity_desc',
] as const);

export const FRONTMATTER_BODY_SOURCE: Readonly<Record<string, readonly string[]>> = Object.freeze(
  FRONTMATTER_BODY_SOURCE_KEY_ORDER.reduce((acc, key) => {
    const row: StateFieldSchema = STATE_FIELD_SCHEMA[key];
    acc[key] = Object.freeze([...(row.bodySource ?? [])]);
    return acc;
  }, Object.create(null) as Record<string, readonly string[]>),
);

/**
 * The frontmatter keys whose body source lives inside `## Session`.
 *
 * #3374 established that these fields must be written where the reader reads
 * them: `buildStateFrontmatter` harvests `Stopped At` / `Paused At` from the
 * session section only, so a whole-body replace "lets a decoy `**Stopped at:**`
 * line in an unrelated (e.g. archive) section absorb the refresh while the
 * harvested session value stays stale" (`stateReplaceFieldInSession`'s own
 * docstring). `updateCore` was still doing the whole-body replace.
 */
const SESSION_SCOPED_KEYS: ReadonlySet<string> = new Set(['stopped_at', 'paused_at']);

/**
 * #4998 review: the `## Session` fields with no frontmatter key. `state-snapshot`
 * reads them from the session section only, with fenced blocks blanked, so
 * `state update` / `state patch` write them there too — never a fenced example
 * above the live line, and never an archive section's copy.
 */
const SESSION_BODY_FIELDS: ReadonlySet<string> = new Set(['resume file', 'last session', 'last date']);

/**
 * The `(primary, fallback)` label pair for a session-scoped frontmatter KEY.
 */
function sessionLabelsForKey(key: string): { primary: string; fallback: string | null } | null {
  if (!SESSION_SCOPED_KEYS.has(key)) return null;
  const labels = FRONTMATTER_BODY_SOURCE[key];
  return { primary: labels[0], fallback: labels[1] ?? null };
}

/**
 * The same pair, resolved from a BODY LABEL the caller named (`Stopped At`,
 * `Stopped at`, `Paused At`, or a SESSION_BODY_FIELDS label as named). `null`
 * for anything else.
 *
 * Deliberately does NOT accept a frontmatter key. An earlier cut resolved both
 * spellings through one function and used it for the write, which made
 * `state update stopped_at …` write the BODY line through the session writer —
 * silently defeating the "frontmatter keys are not directly writable" contract
 * this whole change exists to state, and reporting `updated: false` while having
 * written. The write may only ever be reached by naming a body field.
 */
export function sessionLabelsForBodyField(field: string): { primary: string; fallback: string | null } | null {
  const key = frontmatterKeyForBodyField(field);
  if (key !== null) return sessionLabelsForKey(key);
  return SESSION_BODY_FIELDS.has(field.trim().toLowerCase()) ? { primary: field, fallback: null } : null;
}

/** #4998 review: whether `state update` / `state patch` write the body field `field` inside the session section. */
export function isSessionScopedBodyField(field: string): boolean {
  return sessionLabelsForBodyField(field) !== null;
}

/**
 * Would a session-scoped write actually land? Asks by attempting the real write
 * with a throwaway value and seeing whether anything moved.
 *
 * Deliberately reuses the writer rather than re-deriving "where is the session
 * section" — a separate scope check could disagree with the writer, and a
 * presence check that disagrees with the write it guards is the whole bug class
 * here. `stateReplaceFieldInSession` is replace-only and pure, so probing costs
 * nothing and the result is discarded.
 */
function sessionSourceExists(body: string, labels: { primary: string; fallback: string | null }): boolean {
  return stateReplaceFieldInSession(body, labels.primary, labels.fallback, '\u0000probe') !== body;
}

/**
 * Own-property body-source lookup. `null` for a key with no body source (a
 * disk/external/clock-derived key) and for anything not a frontmatter key.
 */
export function getFrontmatterBodySource(field: string): readonly string[] | null {
  if (!Object.prototype.hasOwnProperty.call(FRONTMATTER_BODY_SOURCE, field)) return null;
  return FRONTMATTER_BODY_SOURCE[field];
}

/**
 * Reverse lookup: the frontmatter key a body field feeds, or `null`.
 * Lets a failed body-field update name the frontmatter key that still carries a
 * value (#3699 case D), instead of reporting a bare absence.
 */
export function frontmatterKeyForBodyField(bodyField: string): string | null {
  const wanted = bodyField.trim().toLowerCase();
  for (const key of Object.keys(FRONTMATTER_BODY_SOURCE)) {
    if (FRONTMATTER_BODY_SOURCE[key].some((f) => f.toLowerCase() === wanted)) return key;
  }
  return null;
}

/**
 * Own-property classification lookup. Returns `null` for unknown fields
 * (including inherited prototype methods like `toString`/`valueOf`).
 */
export function getFieldClassification(field: string): FieldClassification | null {
  if (!Object.prototype.hasOwnProperty.call(FIELD_CLASSIFICATION, field)) return null;
  return FIELD_CLASSIFICATION[field];
}

/**
 * #3836: the single source of truth for "which frontmatter keys carry the
 * `preserve-when-unchanged` policy" — read straight off `FIELD_CLASSIFICATION`
 * rather than re-typed as a hand-maintained literal array at each consumer.
 * `cmdStateJson` (`state.cts`) previously hardcoded a 6-field list that had
 * already drifted from this table by one row (`last_activity_desc`, #3258) —
 * exactly the "second table parallel to the first" shape ADR-3473 exists to
 * remove. `progress`/`milestone`/`milestone_name` carry a different
 * preservation policy (`preserve-always` / `preserve-if-placeholder`) and are
 * naturally excluded by the filter, not by a separate exclusion list.
 */
export function getPreserveWhenUnchangedFields(): readonly string[] {
  return Object.keys(FIELD_CLASSIFICATION).filter(
    (field) => FIELD_CLASSIFICATION[field].preservation === 'preserve-when-unchanged',
  );
}

// ----------------------------------------------------------------------------
// The state transaction (ADR-3473 §8.6, issue #3871)
// ----------------------------------------------------------------------------
//
// Collapses the two-field `preFm` / `preFmSnapshot` shape (same source, same
// arguments, same `extractFrontmatter` call — `preFm` was `preFmSnapshot` with
// a policy flag baked in by nulling it on `resync`) into ONE snapshot plus a
// typed constructor pair that names the policy explicitly instead of encoding
// it as a null. See `.gsd/phase/feat-3871-state-transaction-snapshot/40-design.md`.

/** The two sanctioned write-path kinds (ADR-3408 §8.3's closed exception list, typed). */
export type StateTransactionKind = 'open' | 'rebuild';

export type StateBodyDelta = { pre: string | null; post: string | null };

export type StateTransactionInit = {
  /** Pre-write frontmatter snapshot. `{}` is legal (see `createStateTransaction`). */
  snapshot: Record<string, unknown>;
  resync?: boolean;
  deriveProgressKeys?: boolean;
  bodyDeltas?: Record<string, StateBodyDelta>;
  /**
   * True ONLY when `resync` is true BECAUSE the caller explicitly named a
   * progress-affecting field (`state update Progress`, `state patch
   * Progress=...` / `Total Plans in Phase` / `Total Phases` —
   * `shouldResyncStateProgress`, state.cts), as opposed to `resync`
   * defaulting true for an unrelated write. See `applyPreserveAlways`'s use
   * of this flag for why the distinction matters (found while diagnosing a
   * regression against the pre-existing #3242 "resyncs progress frontmatter
   * from the updated body" spec, tests/frontmatter.test.cjs).
   */
  explicitProgressField?: boolean;
  /** The percent the caller named on the `Progress` field, if it did (#7455). */
  namedPercent?: number;
  /** The disk scan's open-phase evidence, for the merged percent (#7455). Never persisted. */
  openPhases?: OpenPhases;
  /** #7266: true when the write named `Progress` itself, the one refresh that keeps withholding. */
  explicitPercentRefresh?: boolean;
  /** #7266: true when the derivation rendered no percent because its scope is incomplete. */
  percentWithheld?: boolean;
};

export type StateTransaction = {
  readonly kind: StateTransactionKind;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly resync: boolean;
  readonly deriveProgressKeys: boolean;
  readonly bodyDeltas?: Readonly<Record<string, StateBodyDelta>>;
  readonly explicitProgressField: boolean;
  readonly namedPercent?: number;
  readonly openPhases?: OpenPhases;
  readonly explicitPercentRefresh: boolean;
  readonly percentWithheld: boolean;
};

/**
 * Shared constructor body for `openStateTransaction` / `rebuildStateTransaction`
 * (ADR-3473 §8.6 Decision 2/3). Validates `init.snapshot` and freezes the
 * result so nothing downstream can mutate a transaction after construction
 * (this is what makes the aliasing fix in `applyPreserveAlways`'s clone hold:
 * the snapshot a caller passed in cannot be rewritten out from under it).
 *
 * `{}` and a null-prototype object are BOTH legal snapshots (Decision 2 / row
 * 15 of the behavior table): `extractFrontmatter` returns `{}` for a document
 * with no frontmatter or an unterminated one and never returns null or throws
 * (`src/frontmatter.cts`), so `{}` is the honest snapshot of a real document —
 * and `/gsd-health --repair`, which runs precisely when STATE.md is broken,
 * depends on that staying legal. What is NOT legal is the snapshot being
 * ABSENT (`null`/`undefined`/an array/a non-object): that is the caller
 * forgetting to read the pre-write document at all, a construction failure,
 * not a data question. Conflating "absent" with "empty" would turn the repair
 * path's normal case into a hard throw.
 */
function createStateTransaction(kind: StateTransactionKind, init: StateTransactionInit, ctorName: string): StateTransaction {
  if (init === null || typeof init !== 'object' || Array.isArray(init)) {
    const err = new Error(
      `${ctorName}: expected an init object, got ${init === null ? 'null' : typeof init}. ` +
      'Per ADR-3473 §8.6 / Decision 2, an absent init is a construction failure, distinct from ' +
      'a legal empty snapshot ({}) — do not "fix" this by tolerating null.',
    ) as Error & { code: string; constructorName: string };
    err.code = 'STATE_TRANSACTION_SNAPSHOT_REQUIRED';
    err.constructorName = ctorName;
    throw err;
  }
  const snapshot = init.snapshot;
  if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    const err = new Error(
      `${ctorName}: init.snapshot is required and must be a non-array object (frontmatter map). ` +
      `Per ADR-3473 §8.6 / Decision 2, an ABSENT snapshot is a construction failure — this is NOT ` +
      'the same as a legal EMPTY snapshot ({}), which every executor accepts and simply finds ' +
      'nothing to restore from (extractFrontmatter returns {} for a document with no parseable ' +
      `frontmatter, and ${runtimeCommand(process.cwd(), 'health --repair')} depends on that staying legal). Pass {} explicitly ` +
      'when the document truly has none; do not tolerate null/undefined here.',
    ) as Error & { code: string; constructorName: string };
    err.code = 'STATE_TRANSACTION_SNAPSHOT_REQUIRED';
    err.constructorName = ctorName;
    throw err;
  }
  return Object.freeze({
    kind,
    snapshot,
    resync: init.resync === true,
    deriveProgressKeys: init.deriveProgressKeys === true,
    bodyDeltas: init.bodyDeltas,
    explicitProgressField: init.explicitProgressField === true,
    namedPercent: init.namedPercent,
    openPhases: init.openPhases,
    explicitPercentRefresh: init.explicitPercentRefresh === true,
    percentWithheld: init.percentWithheld === true,
  });
}

/**
 * ADR-3473 §8.6's `open()`: the default write-path transaction. Carries the
 * pre-write snapshot and applies preservation (`applyStatePreservation` runs
 * its full dispatch loop against it) — this is every STATE.md write EXCEPT
 * the two sanctioned exceptions below.
 */
export function openStateTransaction(init: StateTransactionInit): StateTransaction {
  return createStateTransaction('open', init, 'openStateTransaction');
}

/**
 * ADR-3473 §8.6's `rebuild()`: the TYPED expression of ADR-3408 §8.3's closed
 * list of sanctioned exceptions to the preservation pipeline. Exactly two
 * callers may construct this: `cmdStateSync` (`state sync` re-derives
 * frontmatter FROM the body per #905 — the body is authoritative and
 * preservation would fight it) and `REGENERATE_STATE` (`/gsd-health --repair`'s
 * factory reset — the whole point is to replace what's there). The snapshot
 * is still carried (for §8.7's reporting) but `applyStatePreservation` skips
 * its dispatch loop entirely for a `rebuild` transaction.
 *
 * This list is NOT debt to be paid down later — it is a closed, deliberate
 * set. Adding a third caller is an amendment to ADR-3408 §8.3, not a call site
 * convenience.
 */
export function rebuildStateTransaction(init: StateTransactionInit): StateTransaction {
  return createStateTransaction('rebuild', init, 'rebuildStateTransaction');
}

// ----------------------------------------------------------------------------
// StateWriteIntent — ADR-4629 §8.1 (epic #4629, child C1, migration step 1)
// ----------------------------------------------------------------------------
//
// ADR-1769 Decision 2 scoped the state-transition model to 10 transitions and
// REJECTED covering all 16 writers; the residual writers still ride an opaque
// `transformFn: (content: string) => string` (`readModifyWriteStateMd`,
// src/state.cts). The write seam preserves FRONTMATTER, but the opaque body
// transform is neither verified (did every intended assertion land? §8.2) nor
// bounded (did anything OUTSIDE the declared scope change? §8.3) — the residue
// behind the write-path bugs epic #4629 absorbs.
//
// StateWriteIntent is the declared replacement: which field/section assertions
// the write must land (required vs best-effort) and the mutation scope it may
// touch (narrow | broad). It EXTENDS StateTransaction so an intent IS-A
// transaction everywhere the write seam already expects one. C1 ships the TYPE +
// constructor only — §8.1's caller-side rule ("no residual caller supplies an
// anonymous transform") is statused *Required — Phase 2*. The executor is C2's; the
// six section commands of state.cts construct an intent in production (#7458).

export type StateAssertionRequirement = 'required' | 'best-effort';
export type StateMutationScope = 'narrow' | 'broad';

/**
 * What an assertion's `field` names (ADR-4629 §8.2, epic #4629 child C2).
 * `'field'` (the default when absent — C1's shape) is the vocabulary
 * `reconcileReportedFields` (src/state.cts) already resolves: a body `Label:`
 * line, a frontmatter key, or a dotted frontmatter leaf. `'section'` names a
 * whole body section by its heading text (e.g. `Blockers/Concerns`), because
 * §8.2 verifies body/section writes and a section is not a `Label:` line.
 */
export type StateAssertionTarget = 'field' | 'section' | 'frontmatter';

/** One declared post-state assertion: a frontmatter field or a body section. */
export type StateFieldAssertion = {
  /** #7459: the value is read from the line the writer takes, which the field reader does not read. */
  readonly line?: 'writer';
  /**
   * #7460: one line the operation reports as written with `value`; it accounts for
   * that line alone. Several may name one field, each a line of it. Set by the
   * executor from the change's own report, not by a caller.
   */
  readonly place?: true;
  readonly field: string;
  readonly requirement: StateAssertionRequirement;
  /** Absent = `'field'` (C1's shape). */
  readonly target?: StateAssertionTarget;
  /**
   * The intended post-write value (trimmed compare against the re-read file).
   * Absent = the assertion is met only when the write measurably CHANGED the
   * target — the same measured-delta test `updated[]` uses.
   */
  readonly value?: string;
  /** ADR-4629 §8.6: the lines this write adds to the target must carry the subject's label. */
  readonly labelled?: boolean;
  /**
   * For a `'section'` assertion: where the section is, by the one resolver.
   * `field` stays the name used in reports. Absent = the heading named `field`.
   */
  readonly section?: StateSectionTarget;
  /** With `section`: the target is the `field` line inside that section, not the whole section. */
  readonly within?: true;
  /** `'none'`: the change is worked out under the lock and the caller claims no earlier value. */
  readonly prior?: 'none';
};

/** ADR-4629 §8.6: whom a write is about. A milestone `ref` of null is a project with no versioned milestone. */
export type StateWriteSubject =
  | { readonly kind: 'phase'; readonly ref: string }
  | { readonly kind: 'milestone'; readonly ref: string | null };

/**
 * `'enter'`: the write makes the subject the current phase. `'leave'`: the
 * subject is the current phase before the write, and the pointer may move on.
 */
export type StatePointerMove = 'enter' | 'leave';

/** The fields and section that make up the global "current phase" pointer. */
export const STATE_POINTER_TARGETS: ReadonlyArray<string> = Object.freeze([
  'Current Position',
  'Phase',
  'Current Phase',
  'Current Phase Name',
  'Current Plan',
  'current_phase',
  'current_phase_name',
  'current_plan',
]);

/** The one place that makes a subject's label. Null: a milestone without a version has none. */
export function stateSubjectLabel(subject: StateWriteSubject): string | null {
  return subject.kind === 'phase' ? `Phase ${subject.ref}` : subject.ref;
}

export type StateWriteIntentInit = {
  readonly assertions?: ReadonlyArray<StateFieldAssertion>;
  readonly scope?: StateMutationScope;
  /** Required for an `open` intent, refused for a `rebuild` one. The caller supplies it. */
  readonly subject?: StateWriteSubject;
  readonly pointerMove?: StatePointerMove;
  /**
   * `'expected'`: a frontmatter key or body unit that ends up as the same sync
   * leaves it on the unchanged file is the sync's change, not the caller's.
   */
  readonly syncRefresh?: 'expected';
  /**
   * #7459: `'transition'`: the change's own result under the lock gives each
   * assertion's expected value, and an assertion it did not write is dropped.
   * Session fields are then read in the session section.
   */
  readonly expected?: 'transition';
};

function stateWriteIntentError(code: string, message: string): Error & { code: string } {
  const err = new Error(`createStateWriteIntent: ${message} (ADR-4629 §8.6).`) as Error & { code: string };
  err.code = code;
  return err;
}

/** Validate the subject and pointer move against the transaction kind; return the frozen parts to carry. */
function stateWriteSubjectParts(
  kind: StateTransactionKind,
  init: StateWriteIntentInit,
): { subject?: StateWriteSubject; pointerMove?: StatePointerMove } {
  const subject: unknown = init.subject;
  const pointerMove: unknown = init.pointerMove;
  if (kind === 'rebuild') {
    if (subject !== undefined) {
      throw stateWriteIntentError('STATE_WRITE_INTENT_SUBJECT_INVALID', 'a rebuild intent takes no subject');
    }
    if (pointerMove !== undefined) {
      throw stateWriteIntentError('STATE_WRITE_INTENT_POINTER_MOVE_INVALID', 'a rebuild intent takes no pointerMove');
    }
    return {};
  }
  if (subject === undefined || subject === null) {
    throw stateWriteIntentError('STATE_WRITE_INTENT_SUBJECT_REQUIRED', 'an open intent names its subject');
  }
  const { kind: subjectKind, ref } = subject as { kind?: unknown; ref?: unknown };
  const named = typeof ref === 'string' && ref.trim().length > 0;
  if (!((subjectKind === 'phase' && named) || (subjectKind === 'milestone' && (named || ref === null)))) {
    throw stateWriteIntentError(
      'STATE_WRITE_INTENT_SUBJECT_INVALID',
      `invalid subject ${JSON.stringify(subject)}; expected { kind: 'phase', ref } or { kind: 'milestone', ref }`,
    );
  }
  if (pointerMove !== undefined && ((pointerMove !== 'enter' && pointerMove !== 'leave') || subjectKind !== 'phase')) {
    throw stateWriteIntentError(
      'STATE_WRITE_INTENT_POINTER_MOVE_INVALID',
      `pointerMove ${JSON.stringify(pointerMove)} is not allowed; only 'enter' or 'leave' with a phase subject`,
    );
  }
  return {
    subject: Object.freeze({ kind: subjectKind, ref }) as StateWriteSubject,
    ...(pointerMove !== undefined ? { pointerMove } : {}),
  };
}

/**
 * ADR-4629 §8.1: a StateTransaction PLUS the declared write intent — the
 * assertions verified against the re-read file (§8.2) and the mutation scope the
 * write may not exceed (§8.3). Both are Phase-2 consumers; the type exists now so
 * Phase 2 has a surface to build on.
 */
export type StateWriteIntent = StateTransaction & {
  readonly assertions: ReadonlyArray<StateFieldAssertion>;
  readonly scope: StateMutationScope;
  /** Present on every `open` intent. */
  readonly subject?: StateWriteSubject;
  readonly pointerMove?: StatePointerMove;
  readonly syncRefresh?: 'expected';
  readonly expected?: 'transition';
};

/**
 * Extend an existing StateTransaction into a StateWriteIntent. The base
 * transaction is REQUIRED — an absent base is a construction failure, mirroring
 * `createStateTransaction`'s ADR-3473 §8.6 posture (do not tolerate null). `scope`
 * defaults to the conservative `'narrow'`; `assertions` defaults to none. Frozen
 * so an intent, like a transaction, cannot be mutated after construction.
 */
export function createStateWriteIntent(
  transaction: StateTransaction,
  init: StateWriteIntentInit = {},
): StateWriteIntent {
  if (transaction === null || typeof transaction !== 'object' || Array.isArray(transaction)) {
    const err = new Error(
      'createStateWriteIntent: a base StateTransaction is required (build it with ' +
      'openStateTransaction / rebuildStateTransaction first). Per ADR-4629 §8.1, an absent ' +
      'transaction is a construction failure — do not tolerate null.',
    ) as Error & { code: string };
    err.code = 'STATE_WRITE_INTENT_TRANSACTION_REQUIRED';
    throw err;
  }
  // C2 (ADR-4629 §8.2): an unknown `requirement` is a construction error. §8.2
  // judges only `'required'` assertions, so a mistyped value (`'Required'`)
  // would otherwise be silently skipped: a fail-open verifier.
  for (const a of init.assertions ?? []) {
    if (a.requirement !== 'required' && a.requirement !== 'best-effort') {
      const err = new Error(
        `createStateWriteIntent: assertion ${JSON.stringify(a.field)} has unknown requirement ` +
        `${JSON.stringify(a.requirement)}; expected 'required' or 'best-effort' (ADR-4629 §8.1).`,
      ) as Error & { code: string };
      err.code = 'STATE_WRITE_INTENT_REQUIREMENT_INVALID';
      throw err;
    }
  }
  if (init.scope !== undefined && init.scope !== 'narrow' && init.scope !== 'broad') {
    const err = new Error(
      `createStateWriteIntent: unknown scope ${JSON.stringify(init.scope)}; expected 'narrow' or 'broad' ` +
      '(ADR-4629 §8.1).',
    ) as Error & { code: string };
    err.code = 'STATE_WRITE_INTENT_SCOPE_INVALID';
    throw err;
  }
  // C2 (ADR-4629 §8.2): an unknown `target` is a construction error, never a
  // silent fall-back to field semantics (a JS caller passing `'sections'`).
  for (const a of init.assertions ?? []) {
    if (a.target !== undefined && a.target !== 'field' && a.target !== 'section' && a.target !== 'frontmatter') {
      const err = new Error(
        `createStateWriteIntent: assertion ${JSON.stringify(a.field)} has unknown target ` +
        `${JSON.stringify(a.target)}; expected 'field', 'section' or 'frontmatter' (ADR-4629 §8.2).`,
      ) as Error & { code: string };
      err.code = 'STATE_WRITE_INTENT_TARGET_INVALID';
      throw err;
    }
    if (a.section !== undefined && (a.target !== 'section' || !isStateSectionTarget(a.section))) {
      throw stateWriteIntentError(
        'STATE_WRITE_INTENT_SECTION_INVALID',
        `assertion ${JSON.stringify(a.field)} has an invalid section target ${JSON.stringify(a.section)}`,
      );
    }
    if (a.prior !== undefined && a.prior !== 'none') {
      throw stateWriteIntentError(
        'STATE_WRITE_INTENT_PRIOR_INVALID',
        `assertion ${JSON.stringify(a.field)} has unknown prior ${JSON.stringify(a.prior)}; expected 'none'`,
      );
    }
  }
  if (init.syncRefresh !== undefined && init.syncRefresh !== 'expected') {
    throw stateWriteIntentError(
      'STATE_WRITE_INTENT_SYNC_REFRESH_INVALID',
      `unknown syncRefresh ${JSON.stringify(init.syncRefresh)}; expected 'expected'`,
    );
  }
  if (init.expected !== undefined && init.expected !== 'transition') {
    throw stateWriteIntentError(
      'STATE_WRITE_INTENT_EXPECTED_INVALID',
      `unknown expected ${JSON.stringify(init.expected)}; expected 'transition'`,
    );
  }
  // C2 (ADR-4629 §8.2): `target` / `value` are copied only when the caller set
  // them, so a C1-shaped assertion stays exactly `{ field, requirement }`.
  const assertions: ReadonlyArray<StateFieldAssertion> = Object.freeze(
    (init.assertions ?? []).map((a) => Object.freeze({
      field: a.field,
      requirement: a.requirement,
      ...(a.target !== undefined ? { target: a.target } : {}),
      ...(a.value !== undefined ? { value: a.value } : {}),
      ...(a.labelled !== undefined ? { labelled: a.labelled } : {}),
      ...(a.section !== undefined ? { section: Object.freeze({ ...a.section }) } : {}),
      ...(a.prior !== undefined ? { prior: a.prior } : {}),
    })),
  );
  return Object.freeze({
    ...transaction,
    assertions,
    scope: init.scope ?? 'narrow',
    ...(init.syncRefresh !== undefined ? { syncRefresh: init.syncRefresh } : {}),
    ...(init.expected !== undefined ? { expected: init.expected } : {}),
    ...stateWriteSubjectParts(transaction.kind, init),
  });
}

// ----------------------------------------------------------------------------
// applyStatePreservation — table-driven post-sync preservation (ADR-1769 #1796)
// ----------------------------------------------------------------------------
//
// Absorbs the post-sync preservation block that previously lived inline in
// `readModifyWriteStateMd` (state.cts). One pure, field-classification-table-
// driven implementation replaces the three drifting encodings (the RMW post-sync
// block, `syncStateFrontmatter`, and `cmdStateBuildFrontmatter`'s read-path
// copy). Every preserved field — progress, status, stopped_at, current_phase_name
// — is governed by its FIELD_CLASSIFICATION row, so a policy change is a one-row
// table edit rather than a per-call-site patch. Behavior is byte-identical to
// the pre-#1796 inline block; this is the consolidation ADR-1769 / CONTEXT.md
// already claimed shipped. See issue #1796 (Path A: finish the consolidation).

/**
 * ADR-3473 §8.6: the whole pre-write policy — snapshot, resync, deriveProgressKeys,
 * bodyDeltas — now travels as ONE `StateTransaction` (see `openStateTransaction`
 * / `rebuildStateTransaction` above), rather than as four separate fields the
 * caller could set inconsistently (the `preFm`/`preFmSnapshot` split this
 * replaces was exactly that: the same snapshot with a policy flag baked in by
 * nulling one copy of it on resync).
 */
export type StatePreservationInput = {
  transaction: StateTransaction;
  /** Post-`syncStateFrontmatter` frontmatter (the freshly recomputed one). */
  postFm: Record<string, unknown>;
};

export type StatePreservationResult = {
  postFm: Record<string, unknown>;
  mutated: boolean;
  /** #7266: `progress.percent` is the stored one, carried over; no caller may treat it as measured. */
  percentKept: boolean;
};

/**
 * Mutable, single-write dispatch context threaded through every policy
 * executor below. `mutated` accumulates across the whole field loop (ADR-3408
 * §8.1 — one executor per policy, sharing one result).
 */
export type PreservationCtx = {
  postFm: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  resync: boolean;
  deriveProgressKeys: boolean;
  bodyDeltas: Record<string, { pre: string | null; post: string | null }> | undefined;
  mutated: boolean;
  /** See `StateTransactionInit.explicitProgressField`. Defaults false for a
   * plain `PreservationCtx` built outside a `StateTransaction` (e.g.
   * `cmdStateJson`'s direct `applyPreserveWhenUnchanged` call, row 19 of the
   * behavior table) — that read path never reaches `applyPreserveAlways`. */
  explicitProgressField?: boolean;
  namedPercent?: number;
  openPhases?: OpenPhases;
  /** #7266: see `StateTransactionInit` for these two; `percentKept` is set by `applyPreserveAlways`. */
  explicitPercentRefresh?: boolean;
  percentWithheld?: boolean;
  percentKept?: boolean;
};

/**
 * ADR-3408 §8.2: an unenforced `preserve-when-unchanged` row throws. Both
 * ends of this invariant are gsd-core's own source — a declared row the
 * *caller code* forgot to wire via `bodyDeltas` — so it is a programming
 * error, unreachable from any user document. The bright line, stated because
 * conflating its two sides would be severe: a drifted, malformed, or
 * unparseable user STATE.md NEVER reaches this throw (§8.5 governs that case
 * with preserve-and-warn); this fires only when the *caller* omitted a
 * `bodyDeltas` entry for a row the table itself declares. Getting this
 * backwards turns every desynced project's `phase.complete` into a hard
 * failure.
 */
function throwUnwiredRow(field: string): never {
  const err = new Error(
    `applyStatePreservation: preserve-when-unchanged row ${JSON.stringify(field)} reached the ` +
    'executor with no wired ctx.bodyDeltas entry. This is an internal invariant violation (ADR-3408 ' +
    '§8.2) — the caller (readModifyWriteStateMd) forgot to supply this field\'s body-source delta. ' +
    'Add a bodyDeltas entry for this field per ADR-3408 §8.3, or remove the row from ' +
    'FIELD_CLASSIFICATION if the field no longer needs this policy.',
  ) as Error & { code: string; field: string };
  err.code = 'STATE_PRESERVATION_UNWIRED_ROW';
  err.field = field;
  throw err;
}

/**
 * Executor for `preservation: 'preserve-when-unchanged'` (ADR-3408 §8.1). The
 * #1230 delta heuristic: restore the pre-write frontmatter snapshot when this
 * write did not change the field's body source, and the snapshot is a real
 * (non-empty-after-trim) curated value the derived value should not clobber.
 *
 * Every row carrying this policy — status, stopped_at, current_phase_name,
 * current_phase, current_plan, paused_at, last_activity_desc — is honored by
 * this ONE executor; `cls.guard` is the only field-specific variation (the
 * closed vocabulary of ADR-3408 Decision 1).
 *
 * Exported (ADR-3408 §8.5 / D3) so `cmdStateJson` (state.cts) — a read-only
 * path with no transform of its own — can route its stale-vs-fresh decision
 * through the SAME executor the write path uses, rather than maintaining a
 * third private copy of this policy. `cmdStateJson` calls this directly
 * (not the full `applyStatePreservation` dispatch loop) so its read stays
 * scoped to exactly the fields it has always governed and never touches
 * `progress` or `milestone*`, which are different policies with their own
 * read-path rules (`shouldPreserveExistingProgress`, `preserve-if-placeholder`).
 */
export function applyPreserveWhenUnchanged(field: string, cls: FieldClassification, ctx: PreservationCtx): void {
  // 1. A declared row with no wired delta is an internal invariant violation
  // — throw (ADR-3408 §8.2). Never reached for a user-document defect: the
  // production caller (readModifyWriteStateMd) wires every preserve-when-
  // unchanged row unconditionally.
  const delta = ctx.bodyDeltas ? ctx.bodyDeltas[field] : undefined;
  if (!delta) throwUnwiredRow(field);

  // 2. Only a real, non-whitespace-only curated string is worth restoring
  // (#3468: tightened from `.length > 0` to a trimmed check — a whitespace-
  // only snapshot is not a real curated value).
  const snapshot = ctx.snapshot[field];
  if (typeof snapshot !== 'string' || snapshot.trim().length === 0) return;

  // 3. Closed-vocabulary guard: status's 'unknown' sentinel is never restored.
  // Exact-match, case-sensitive — 'Unknown' is a real value and IS restored.
  if (cls.guard === 'non-sentinel-unknown' && snapshot === 'unknown') return;

  // 4. The body source changed this write → the freshly-derived value wins.
  if (delta.pre !== delta.post) return;

  // 5. Already correct → no-op (avoid a spurious `mutated=true`).
  if (ctx.postFm[field] === snapshot) return;

  // 6. Restore.
  ctx.postFm[field] = snapshot;
  ctx.mutated = true;
}

/**
 * The closed set of `progress` keys whose non-zero value means "a real
 * measurement happened" (ADR-3473 §8.6 / #3756).
 */
const PROGRESS_TOTAL_KEYS = ['total_phases', 'total_plans'] as const;

/**
 * Did this row's derived (or curated) value represent a REAL measurement?
 *
 * For a `progress-ratchet` row (today, only `progress`): an empty
 * milestone-scoped scan is "nothing was measured", not "zero is done"
 * (#3756, and the convention #3233 established — `computeProgressPercent`
 * already returns `null` for an empty denominator). Only the TOTALS decide:
 * `completed_*` being zero is normal for a real project, so it is
 * deliberately excluded from this check. A non-object / absent / negative /
 * non-numeric total is NOT a measurement, so it degrades TOWARD preservation,
 * never toward deletion — `toFiniteNumber` (not a raw `=== 0`/`> 0` test)
 * because frontmatter scalars arrive as STRINGS (`"0"`, not `0`).
 *
 * For any other row (no `progress-ratchet` strategy) the question is
 * meaningless, so it answers `true` and behavior is unchanged — this
 * function is only ever consulted from inside the `preserve-always` /
 * `progress-ratchet` branch below.
 */
function scanMeasuredSomething(cls: FieldClassification, value: unknown): boolean {
  if (cls.mergeStrategy !== 'progress-ratchet') return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return PROGRESS_TOTAL_KEYS.some((k) => (toFiniteNumber(rec[k]) ?? 0) > 0);
}

/**
 * Deep-clone a curated value before it re-enters `postFm` (ADR-3473 §8.6,
 * "Defects fixed inline" / aliasing). `structuredClone` is a Node built-in;
 * this repo takes no external deps for it. WHY a clone and not a reference
 * assignment: the transaction's `snapshot` is now the SAME object §8.7's
 * reporting will diff against. Assigning the nested curated object by
 * reference would make `postFm.progress` alias that snapshot, so a later
 * in-place mutation of `postFm` would silently rewrite the snapshot too, and
 * the diff would report "no change" for a field that did change.
 */
function cloneCurated(value: unknown): unknown {
  return structuredClone(value);
}

/**
 * Structural equality for a restored value vs. what `postFm` already held
 * (ADR-3473 §8.6, "Defects fixed inline" / #948 no-op-write family).
 * `JSON.stringify` compare when either side is an object (the `progress`
 * block), `===` otherwise. WHY: `applyPreserveAlways` previously set
 * `ctx.mutated = true` unconditionally at its tail, even when it restored a
 * value identical to what was already there — driving a write that changes
 * nothing but still bumps `last_updated` / restamps `state_head`.
 * `applyPreserveWhenUnchanged` already guards this (its step 5); this brings
 * the two executors into agreement.
 */
function preservedValuesEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'object' || typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

/**
 * #7455: on a write that names a progress field, a stored completed counter above the total the
 * derivation just measured counts another scope, so the derived one is taken. It needs the derived
 * count and a total above 0. Any other write keeps the stored counter, which then gives the percent
 * no credit (`recomputeMergedProgressPercent`).
 */
function exceedsMeasuredTotal(key: string, stored: unknown, derived: Record<string, unknown>): boolean {
  const total = toFiniteNumber(derived[key === 'completed_plans' ? 'total_plans' : 'total_phases']);
  return total !== null && total > 0 && toFiniteNumber(derived[key]) !== null && (toFiniteNumber(stored) ?? 0) > total;
}

/**
 * #4129: the resync-arm progress merge. A resyncing write whose scan MEASURED
 * something no longer wholesale-replaces the curated block — the declared
 * `progress-ratchet` mergeStrategy ("completed_plans/completed_phases only ever
 * ratchet UP toward the derived value (#2969)", state-md-schema.cts) now holds
 * on the write path too, matching what the read path (`shouldPreserveExistingProgress`)
 * has always enforced. Rules, mirroring the `deriveProgressKeys` branch above:
 *
 * - total_plans / total_phases always take the derived value (#2440 — totals
 *   correct in BOTH directions).
 * - completed_plans / completed_phases take the derived value only when it is
 *   strictly GREATER (#2969's `>` not `>=`); else the curated value survives
 *   (a hand-corrected or previously-correct counter can never be re-derived
 *   downward — the #4129 clobber).
 * - any other key keeps the curated value (the existing branch's convention).
 * - percent is RECOMPUTED from the merged counters through the single kernel
 *   (`computeProgressPercent`), because either side's stored percent was
 *   computed against that side's counters and the merged block may mix them
 *   (curated completed, derived totals). Recomputation runs ONLY when the
 *   derived block itself carried a percent. When it carried none (an upstream
 *   withhold, #1761 milestone-unbounded, #3217 scope) no percent is computed;
 *   the stored one stays only while all four counters are unchanged
 *   (`keepStoredPercentOnUnchangedCounters`, #7266).
 *
 * Frontmatter scalars arrive as STRINGS ("2", not 2), so every comparison
 * coerces through `toFiniteNumber` — never a `typeof === 'number'` test
 * (scanMeasuredSomething's own convention).
 */
function mergeResyncProgressRatchet(
  curatedRecord: Record<string, unknown>,
  derivedRecord: Record<string, unknown>,
  openPhases: OpenPhases | undefined,
  namesProgressField: boolean,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...derivedRecord };
  for (const [key, value] of Object.entries(curatedRecord)) {
    if (key === 'total_plans' || key === 'total_phases' || key === 'percent') continue;
    if (key === 'completed_plans' || key === 'completed_phases') {
      const derivedNum = toFiniteNumber(derivedRecord[key]) ?? -Infinity;
      const curatedNum = toFiniteNumber(value) ?? -Infinity;
      // Ratchet up only (strictly greater, #2969); else keep curated.
      if (derivedNum > curatedNum || (namesProgressField && exceedsMeasuredTotal(key, value, derivedRecord))) continue;
      // Numerically EQUAL keeps the derived value VERBATIM. The two sides
      // arrive in different scalar shapes (the re-parsed derived block
      // carries string totals "2" while the curated snapshot carries numbers
      // 2), and substituting the curated spelling over an equal derived one
      // is a no-op in substance but a shape churn the §8.7 reporting loop
      // would surface as a phantom `preserved-over-disagreeing-derived`
      // warning (it diffs structurally). Only a curated counter that is
      // STRICTLY greater replaces the derived value.
      if (derivedNum === curatedNum) continue;
      merged[key] = value;
    } else {
      merged[key] = value;
    }
  }
  recomputeMergedProgressPercent(merged, derivedRecord, curatedRecord, openPhases);
  return merged;
}

/** True when a frontmatter scalar carries no value. `Number()` reads both `null` and `''` as 0. */
function isAbsentScalar(value: unknown): boolean {
  if (typeof value !== 'string') return value === undefined || value === null;
  return value.trim() === '' || frontmatter.isYamlNullScalar(value);
}

function isNumericScalar(value: unknown): boolean {
  return !isAbsentScalar(value) && toFiniteNumber(value) !== null;
}

/**
 * #7266 (maintainer decision 2026-12-22): a derivation that withheld the percent (an incomplete
 * scope) says nothing about it, so `block` keeps the stored percent, as spelled, while all four
 * counters are numerically equal in `block` and `stored` (absent on both sides counts as equal).
 * In every other case `block` is left as it is. Never computes a percent. Returns true when it kept
 * one. The caller decides whether the percent is missing because it was withheld.
 */
export function keepStoredPercentOnUnchangedCounters(
  block: Record<string, unknown>,
  stored: Record<string, unknown>,
): boolean {
  if (isNumericScalar(block.percent) || !isNumericScalar(stored.percent)) return false;
  const unchanged = ['total_phases', 'completed_phases', 'total_plans', 'completed_plans'].every((key) => (
    isAbsentScalar(block[key]) || isAbsentScalar(stored[key])
      ? isAbsentScalar(block[key]) && isAbsentScalar(stored[key])
      : isNumericScalar(block[key]) && toFiniteNumber(block[key]) === toFiniteNumber(stored[key])
  ));
  if (unchanged) block.percent = stored.percent;
  return unchanged;
}

/** #7266: the preservation arms keep a stored percent only when the derivation withheld it. */
function keepWithheldPercent(
  ctx: PreservationCtx,
  block: Record<string, unknown>,
  stored: Record<string, unknown>,
): boolean {
  if (!ctx.percentWithheld || !keepStoredPercentOnUnchangedCounters(block, stored)) return false;
  ctx.percentKept = true;
  return true;
}

/**
 * Make `merged.percent` the progress computation over the counters `merged` actually carries (#5619,
 * #4129). Only when the derived side measured a percent: a derivation that withheld one (an incomplete
 * scope, #1761/#3217) gets none computed (see `keepStoredPercentOnUnchangedCounters`). Same
 * verbatim rule as the counters: assign only when the recomputed value numerically differs, so a
 * string-spelled derived percent ("67") is not churned into a number-spelled 67
 * (phantom-divergence noise, not a change).
 * Counters with no data to compose from leave the stored percent: the derived one is then only the
 * body's `Progress` line (#7455).
 */
function recomputeMergedProgressPercent(
  merged: Record<string, unknown>,
  derivedRecord: Record<string, unknown>,
  curatedRecord: Record<string, unknown>,
  openPhases: OpenPhases | undefined,
): void {
  if (toFiniteNumber(derivedRecord.percent) === null) return;
  // #7455: a kept counter above the total a scan measured gives no credit; the derived one composes.
  const credited = (key: string, totalKey: string): number | null => {
    const count = toFiniteNumber(merged[key]);
    const derived = toFiniteNumber(derivedRecord[key]);
    const total = toFiniteNumber(merged[totalKey]);
    return openPhases !== undefined && derived !== null && total !== null && count !== null && count > total ? derived : count;
  };
  const percent = computeProgressPercent(
    credited('completed_plans', 'total_plans'),
    toFiniteNumber(merged.total_plans),
    credited('completed_phases', 'total_phases'),
    toFiniteNumber(merged.total_phases),
    planningScopeMod.SCOPE.COMPLETE,
    openPhases,
  ) ?? curatedRecord.percent;
  if (percent !== undefined && toFiniteNumber(percent) !== toFiniteNumber(merged.percent)) {
    merged.percent = percent;
  }
}

/**
 * Executor for `preservation: 'preserve-always'` (ADR-3408 §8.1). Only
 * `progress` carries this policy today. Preserves #3242/#1446/#2440/#2969
 * semantics byte-for-byte on every row the behavior table marks unchanged;
 * ADR-3473 §8.6 fixes the #3756 defect (a resyncing write that measured
 * nothing must not drop a real curated block) plus the two "Defects fixed
 * inline" no-op-write / aliasing bugs.
 */
function applyPreserveAlways(field: string, cls: FieldClassification, ctx: PreservationCtx): void {
  restoreCuratedProgress(field, cls, ctx);
  // #7455: a stored percent that is no number (`abc`) is not kept.
  const restored = ctx.postFm[field] as Record<string, unknown> | undefined;
  if (restored?.percent !== undefined && !isNumericScalar(restored.percent)) {
    const block = { ...restored };
    delete block.percent;
    ctx.postFm[field] = block;
    ctx.mutated = true;
  }
  // #7455: a stored percent this falls back to is held to 0..100. #7266 keeps a
  // percent of an incomplete scope exactly as it is.
  if (ctx.percentKept || ctx.percentWithheld) return;
  const kept = ctx.postFm[field] as Record<string, unknown> | undefined;
  const keptPercent = toFiniteNumber(kept?.percent);
  if (keptPercent !== null && (keptPercent < 0 || keptPercent > 100)) {
    ctx.postFm[field] = { ...kept, percent: Math.min(100, Math.max(0, keptPercent)) };
    ctx.mutated = true;
  }
  // #7455: a percent the caller named stands when the scan saw no phase folder.
  if (!ctx.resync || ctx.namedPercent === undefined || (ctx.openPhases?.phaseFolders ?? 0) > 0) return;
  const current = (ctx.postFm[field] ?? {}) as Record<string, unknown>;
  if (toFiniteNumber(current.percent) === ctx.namedPercent) return;
  ctx.postFm[field] = { ...current, percent: ctx.namedPercent };
  ctx.mutated = true;
}

function carriesOnlyStoredTotal(derived: unknown, curated: unknown): boolean {
  if (derived === null || typeof derived !== 'object') return false;
  const rec = derived as Record<string, unknown>;
  return ['total_phases', 'completed_phases', 'completed_plans'].every((key) => rec[key] === undefined)
    && toFiniteNumber(rec.total_plans) === toFiniteNumber((curated as Record<string, unknown>).total_plans);
}

function restoreCuratedProgress(field: string, cls: FieldClassification, ctx: PreservationCtx): void {
  const curated = ctx.snapshot[field];
  if (!curated) return;
  const derived = ctx.postFm[field];
  const curatedMeasured = scanMeasuredSomething(cls, curated);
  // #4314/#7455: with no scan, a derived block that only carries the stored
  // plan total forward measured nothing.
  const onlyCarried = ctx.openPhases === undefined && carriesOnlyStoredTotal(derived, curated);
  const derivedMeasured = !onlyCarried && scanMeasuredSomething(cls, derived);
  // On a resyncing write an UNMEASURED curated block is not worth protecting
  // when the derivation measured something or the caller named a progress
  // field (#3756 / ADR-3473 §8.6). Naming a field does not override a measured
  // curated block (#7455): completed counters never fall. An incidental resync
  // (e.g. `state add-decision`) that measured nothing must not drop a real
  // curated block (#3756's archived-milestone case) — that falls through to the
  // wholesale restore below.
  //
  // #4129 narrows the remaining arm. A resyncing write whose scan MEASURED
  // something while the curated block is also real previously wholesale-
  // replaced the curated block with the derived one — no monotonic guard, so
  // any under-counting derivation (a stale-dated verification, #2348) silently
  // reverted every hand-correction and every correct value an earlier write
  // had persisted, while the read path (`shouldPreserveExistingProgress`)
  // kept reporting the higher stored counters. That arm now falls through to
  // `mergeResyncProgressRatchet` — the declared `progress-ratchet`
  // mergeStrategy, finally enforced on the write path: totals derived both
  // directions (#2440), completed counters up-only (#2969), percent
  // recomputed from the merged counters.
  // #7266: naming another progress field (`Total Plans in Phase`, `Total Phases`) is not a refresh
  // of the percent, so a block built from the derivation still keeps a withheld one.
  const keepWithheld = (block: Record<string, unknown>): void => {
    if (!ctx.explicitPercentRefresh) keepWithheldPercent(ctx, block, curated as Record<string, unknown>);
  };
  let next: unknown;
  if (ctx.resync && !curatedMeasured && (ctx.explicitProgressField || derivedMeasured)) {
    if (!derived) return;
    // The derivation stands, except a percent it had no data for.
    const block = { ...(derived as Record<string, unknown>) };
    recomputeMergedProgressPercent(block, derived as Record<string, unknown>, curated as Record<string, unknown>, ctx.openPhases);
    keepWithheld(block);
    next = block;
  } else if (cls.mergeStrategy === 'progress-ratchet' && ctx.resync && derived && derivedMeasured && curatedMeasured) {
    // #4129 resync arm — see mergeResyncProgressRatchet's doc. Reached only
    // after the early-out above, so curatedMeasured is guaranteed true here.
    next = mergeResyncProgressRatchet(
      curated as Record<string, unknown>,
      (derived ?? {}) as Record<string, unknown>,
      ctx.openPhases,
      ctx.explicitProgressField === true,
    );
    keepWithheld(next as Record<string, unknown>);
  } else if (cls.mergeStrategy === 'progress-ratchet' && ctx.deriveProgressKeys && derived && derivedMeasured) {
    // #2440: total_plans and total_phases always take the derived (post-sync)
    // value even under !resync. This is used by cmdStatePlannedPhase where
    // total_plans must correct upward after plans are added. For body-only
    // writes (state.update/patch without the flag), the wholesale restore
    // below preserves everything as before — the #3242 Bug A protection
    // stays fully in force.
    const curatedRecord = curated as Record<string, unknown>;
    const derivedRecord = (derived ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...derivedRecord };
    // #2969: completed_plans and completed_phases take the derived value when
    // it is GREATER than the curated value (gap-closure plans that completed
    // after the plan count grew), never downward (the #3242 protection).
    const ratchetUpKeys = new Set(['completed_plans', 'completed_phases']);
    for (const [key, value] of Object.entries(curatedRecord)) {
      if (key === 'total_plans' || key === 'total_phases' || key === 'percent') continue;
      // Frontmatter scalars arrive as STRINGS: coerce through `toFiniteNumber`
      // (#5619). A tie keeps the curated value and its spelling.
      if (ratchetUpKeys.has(key)
        && (toFiniteNumber(derivedRecord[key]) ?? -Infinity) > (toFiniteNumber(value) ?? -Infinity)) continue;
      merged[key] = value;
    }
    // percent is recomputed over the counters actually written (#5619).
    recomputeMergedProgressPercent(merged, derivedRecord, curatedRecord, ctx.openPhases);
    keepWithheld(merged);
    next = merged;
  } else {
    next = cloneCurated(curated);
    // #7266: the restored block's percent is the stored one too, unless the derivation had its own.
    const restored = (next as Record<string, unknown>).percent;
    const own = (derived as Record<string, unknown> | null | undefined)?.percent;
    if (ctx.percentWithheld && isNumericScalar(restored) && !isNumericScalar(own)) {
      // #7266: the refresh that names `Progress` removes it here too.
      if (ctx.explicitPercentRefresh) delete (next as Record<string, unknown>).percent;
      else ctx.percentKept = true;
    }
  }
  if (preservedValuesEqual(ctx.postFm[field], next)) return;
  ctx.postFm[field] = next;
  ctx.mutated = true;
}

/**
 * Executor for `preservation: 'preserve-if-placeholder'` (ADR-3408 §8.1).
 * `milestone` and `milestone_name` both carry this policy in the table, and
 * both rows dispatch into this SAME executor body — no branch is selected by
 * field name (ADR-3408 §8.1). The body always restores the name+version pair
 * together (#948/#2135), ignoring which of the two rows triggered the call;
 * this is deliberately safe because the executor is idempotent: whichever
 * row fires first either performs the restore (after which the second row's
 * call recomputes against already-restored state and finds nothing left to
 * do) or finds no placeholder to restore (in which case the second row's
 * call, seeing the same unchanged inputs, reaches the same conclusion). Two
 * dispatches per write converge to the identical single-pass result, so the
 * field argument itself is unused here — it exists only to satisfy the
 * shared executor signature every policy branch in the dispatch loop shares.
 */
function applyPreserveIfPlaceholder(_field: string, _cls: FieldClassification, ctx: PreservationCtx): void {
  const MILESTONE_PLACEHOLDER = 'milestone';
  const snapshotName = ctx.snapshot['milestone_name'];
  const snapshotNameIsReal = typeof snapshotName === 'string'
    && snapshotName.length > 0
    && snapshotName !== MILESTONE_PLACEHOLDER;
  if (looksLikeMilestoneName(ctx.postFm['milestone_name']) || !snapshotNameIsReal) return;

  if (ctx.postFm['milestone_name'] !== snapshotName) {
    ctx.postFm['milestone_name'] = snapshotName;
    ctx.mutated = true;
  }
  const snapshotVersion = ctx.snapshot['milestone'];
  if (
    typeof snapshotVersion === 'string' && snapshotVersion.length > 0 &&
    ctx.postFm['milestone'] !== snapshotVersion
  ) {
    ctx.postFm['milestone'] = snapshotVersion;
    ctx.mutated = true;
  }
}

/**
 * Executor for `preservation: 'derive'`. Explicit no-op — the sync's
 * freshly-derived value stands untouched. Naming this executor (rather than
 * skipping `derive` rows by omission) is what makes ADR-3408 §8.2's throw
 * decidable: "policy says do nothing" is now distinguishable from "nobody
 * wired this", because every member of `FieldPreservation` reaches an
 * executor.
 */
function applyDerive(_field: string, _cls: FieldClassification, _ctx: PreservationCtx): void {
  // No-op by design — see docstring.
}

/**
 * Pure, table-driven post-sync preservation (ADR-3408 §8.1). One loop over
 * `FIELD_CLASSIFICATION`, dispatching on the row's `preservation` value —
 * never on the field name. Mutates `postFm` in place to mirror the
 * pre-#3468 inline block (which also mutated in place) and returns whether
 * any field was restored.
 */
export function applyStatePreservation(input: StatePreservationInput): StatePreservationResult {
  const { transaction } = input;

  // A `rebuild()` transaction still carries the snapshot (§8.7's reporting
  // needs it) but must not run preservation at all: `state sync` / `REGENERATE_STATE`
  // exist to let the body / factory-reset win, and restoring curated values
  // over that would re-lock exactly what the command was invoked to replace.
  if (transaction.kind === 'rebuild') {
    return { postFm: input.postFm, mutated: false, percentKept: false };
  }

  const ctx: PreservationCtx = {
    postFm: input.postFm,
    snapshot: transaction.snapshot,
    resync: transaction.resync,
    deriveProgressKeys: transaction.deriveProgressKeys === true,
    bodyDeltas: transaction.bodyDeltas,
    mutated: false,
    explicitProgressField: transaction.explicitProgressField === true,
    namedPercent: transaction.namedPercent,
    openPhases: transaction.openPhases,
    explicitPercentRefresh: transaction.explicitPercentRefresh === true,
    percentWithheld: transaction.percentWithheld === true,
    percentKept: false,
  };

  for (const field of Object.keys(FIELD_CLASSIFICATION)) {
    const cls = getFieldClassification(field);
    if (!cls) continue;
    if (cls.preservation === 'preserve-when-unchanged') {
      applyPreserveWhenUnchanged(field, cls, ctx);
    } else if (cls.preservation === 'preserve-always') {
      applyPreserveAlways(field, cls, ctx);
    } else if (cls.preservation === 'preserve-if-placeholder') {
      applyPreserveIfPlaceholder(field, cls, ctx);
    } else if (cls.preservation === 'derive') {
      applyDerive(field, cls, ctx);
    }
  }

  return { postFm: ctx.postFm, mutated: ctx.mutated, percentKept: ctx.percentKept === true };
}

// ----------------------------------------------------------------------------
// Body section constants (ADR-1769 §6 — single writer after migration)
// ----------------------------------------------------------------------------

/**
 * Top-level STATE.md section headings (H2). Aligned byte-for-byte with the
 * canonical template at `gsd-core/templates/state.md`. Sub-headings (H3) like
 * `### Decisions` / `### Pending Todos` / `### Blockers/Concerns` live under
 * `## Accumulated Context` and are not mutated by any Phase 1–7 transition;
 * they will be added here if a future transition needs them.
 *
 * Verified against `gsd-core/templates/state.md` (codex Phase 1 review).
 */
export const STATE_MD_SECTIONS = {
  projectReference: '## Project Reference',
  currentPosition: '## Current Position',
  performanceMetrics: '## Performance Metrics',
  accumulatedContext: '## Accumulated Context',
  deferredItems: '## Deferred Items',
  sessionContinuity: '## Session Continuity',
} as const;

// ----------------------------------------------------------------------------
// Intent + deps + result types (ADR-1769 §3)
// ----------------------------------------------------------------------------

export type StateTransitionDeps = {
  clock: { today: () => string; localToday: () => string; nowIso: () => string };
  /**
   * Roadmap content provider for transitions that re-derive milestone-wide
   * progress from ROADMAP.md (completePhase). Optional: transitions that don't
   * consult the roadmap ignore it. Injected (not imported) so the core stays
   * pure and testable without disk I/O.
   */
  roadmapProvider?: () => string | null;
  /**
   * The project's `phase_id_convention` (#6643), so the Progress rows `completePhase` counts are read under the
   * same cell grammar the state contract and the writers use. Optional: absent reads the default grammar.
   */
  phaseIdConvention?: string | null;
  /** #7461: how the phase operations read and compare phase ids. */
  phaseRead?: StatePhaseReadContext;
  /**
   * #7455: the phases the disk or the ROADMAP calls complete, for the body
   * counter `completePhase` writes. Optional: absent counts the ROADMAP alone.
   */
  phasesOnRecord?: PhasesOnRecord | null;
  /**
   * Phase-inventory provider for `rebuild` (ADR-1817 §2): re-derives the
   * `## By-Phase Progress` table from canonical disk sources. Optional: when
   * absent, `rebuild` skips table reconciliation entirely (Leaky-Abstractions
   * guard — the core stays pure and testable without disk I/O).
   *
   * When present, MUST return a discriminated result, never a bare
   * array-or-null: `{ ok: true, phases }` for a (possibly empty) successful
   * scan vs `{ ok: false, reason }` for a scan that could not complete. A
   * disk-scan failure is NOT the same as "no phases on disk" — collapsing
   * both to the same value made a real failure indistinguishable from
   * "nothing to reconcile" (issue #3057 B1); `reconcileByPhaseTable` treats
   * the two differently and surfaces `ok:false` to the caller instead of
   * silently no-op'ing.
   */
  phaseInventoryProvider?: () => PhaseInventoryResult;
  /**
   * Resolved path of the STATE.md the content was read from. Injected (not
   * derived) so the core stays pure; used only to name the file in an
   * unusable-input frontmatter diagnostic (#1882). Optional: existing
   * callers and test stubs are unaffected when absent.
   */
  sourcePath?: string;
};

/**
 * One on-disk phase record (ADR-1817). The `rebuild` transition consumes
 * these to re-derive the `## By-Phase Progress` table; the adapter wires
 * this to the same disk scan `buildStateFrontmatter` uses.
 */
export type PhaseInventoryRecord = {
  number: string;
  name: string;
  planCount: number;
  summaryCount: number;
};

/**
 * Discriminated result of a `phaseInventoryProvider` disk scan (issue #3057
 * B1). `ok:true` covers a completed scan, including the genuinely-empty case
 * (`phases: []` — no `.planning/phases/` directory exists yet). `ok:false`
 * covers a scan that could not complete (e.g. the phases directory could not
 * be read). The two are NOT interchangeable: only `ok:true` with an empty
 * array means "nothing to reconcile"; `ok:false` means "unknown — do not
 * treat as reconciled".
 */
export type PhaseInventoryResult =
  | { ok: true; phases: PhaseInventoryRecord[] }
  | { ok: false; reason: string };

/**
 * The position `advance-plan` writes, as the plan files say it, or why they
 * cannot say it. `ordinal` and `total` count the live plans in file-name order;
 * `total` is 0 where every plan is retired.
 */
export type AdvancePlanDisk =
  | {
      state: 'position' | 'all_done';
      dir: string;
      ordinal: number;
      total: number;
      planName: string | null;
      openPlans: string[];
      blocked: string[];
    }
  | { state: 'declined'; data: Record<string, unknown> };

export type StateTransitionIntent =
  | {
      kind: 'beginPhase';
      phaseNumber: string | number;
      phaseName: string | null;
      planCount: number | null;
      /**
       * 1-based position of the first plan still to run, when some of the phase's plans already have
       * summaries (a gap-closure re-entry, #4945). Absent or null means the phase starts at plan 1.
       */
      startPlan?: number | null;
    }
  | {
      kind: 'advancePlan';
      /** Read under the lock. Absent, the core refuses the document's shape or throws. */
      disk?: AdvancePlanDisk;
    }
  | {
      kind: 'completePhase';
      phaseNum: string;
      /** Next phase number, or null when completing the final phase. */
      nextPhaseNum: string | null;
      /** Display name for the next phase (may be null when unknown). */
      nextPhaseName: string | null;
      /** True when this is the final phase in the milestone. */
      isLastPhase: boolean;
      planCount: number;
      summaryCount: number;
      /**
       * #4824: the selected next phase's on-disk state, from the Phase Status
       * ladder. Absent/null keeps the historical `Ready to plan` wording (the
       * next phase has no directory yet, or the caller did not classify it).
       */
      nextPhaseDisk?: NextPhaseDisk | null;
      /**
       * #5165: the milestone the caller resolved (ROADMAP-bound identity first).
       * Scopes the roadmap-derived progress counters to that milestone's
       * Progress-table rows; absent, STATE's own `milestone:` frontmatter does.
       */
      milestone?: string | null;
    }
  | {
      kind: 'plannedPhase';
      phaseNumber: string | number;
      phaseName: string | null;
      planCount: number | null;
    }
  | { kind: 'milestoneSwitch'; version: string; name: string }
  | {
      kind: 'milestoneComplete';
      version: string;
      /** Resolved runtime slash command for the Operator Next Steps hint (e.g. '/gsd:new-milestone'). */
      nextMilestoneCommand: string;
    }
  | { kind: 'patch'; patches: Record<string, string> }
  | { kind: 'update'; field: string; value: string }
  | {
      kind: 'prune';
      /** Phases at or below this number are archived (currentPhase - keepRecent). */
      cutoff: number;
    }
  | {
      kind: 'sync';
      /** Disk-derived plan count for the highest incomplete phase, or null. */
      totalPlansInPhase: number | null;
      /** Recomputed progress percent (0-100), or null when it must be left untouched (#1761). */
      percent: number | null;
    }
  | {
      kind: 'rebuild';
    };
// Phase 7 closed the union for the 10 ADR-1769 intents. ADR-1817 adds `rebuild`
// as the 11th capstone transition (body-structure derivability contract).

/**
 * ADR-4629 §8.6: what a transition kind says about the current-phase pointer.
 * `write`: a pointer write whether or not a value moves; the others are judged by
 * their declared targets and by what they move. `phase`: the phase it is about.
 */
type StateTransitionPointer<K extends StateTransitionIntent['kind']> = {
  readonly write: boolean;
  readonly phase: (transition: Extract<StateTransitionIntent, { kind: K }>) => string | number | null;
};

const namesNoPhase = (): null => null;

/** Typed over every kind, so a new one does not compile unanswered. */
export const STATE_TRANSITION_POINTER_WRITES: {
  readonly [K in StateTransitionIntent['kind']]: StateTransitionPointer<K>;
} = Object.freeze({
  beginPhase: { write: true, phase: (t) => t.phaseNumber },
  advancePlan: { write: true, phase: namesNoPhase },
  completePhase: { write: true, phase: (t) => t.phaseNum },
  plannedPhase: { write: false, phase: (t) => t.phaseNumber },
  milestoneSwitch: { write: false, phase: namesNoPhase },
  milestoneComplete: { write: false, phase: namesNoPhase },
  patch: { write: false, phase: namesNoPhase },
  update: { write: false, phase: namesNoPhase },
  prune: { write: false, phase: namesNoPhase },
  sync: { write: false, phase: namesNoPhase },
  rebuild: { write: false, phase: namesNoPhase },
});

/** The table row read for one transition; a kind the dispatch will refuse says nothing. */
export function stateTransitionPointer(transition: StateTransitionIntent): { write: boolean; phase: string | null } {
  if (!Object.prototype.hasOwnProperty.call(STATE_TRANSITION_POINTER_WRITES, transition.kind)) {
    return { write: false, phase: null };
  }
  const row = STATE_TRANSITION_POINTER_WRITES[transition.kind] as StateTransitionPointer<StateTransitionIntent['kind']>;
  const phase = row.phase(transition);
  return { write: row.write, phase: phase === null || phase === undefined ? null : String(phase) };
}

export type StateTransitionResult = {
  content: string;
  updated: string[];
  /** Intent-specific output (e.g. advancePlan returns {advanced, currentPlan, totalPlans}).
   * Adapters read this to construct the CLI output shape. */
  data?: Record<string, unknown>;
};

// ----------------------------------------------------------------------------
// transitionCore — pure dispatch (ADR-1769 §3)
// ----------------------------------------------------------------------------

/**
 * Pure transition core. `(content, intent, deps) → result`.
 *
 * Discriminated-union dispatch via plain `switch` (ADR-1769 §2.7 Kernighan's
 * Law: debuggability over conciseness; the substrate sets the pattern).
 *
 * Phases 2–7 add cases for the remaining 9 intent kinds. A missing case is
 * a compile-time error (the function would not return on that path).
 */
/**
 * The transitions that rewrite single-line body fields (`Status:`, `Current focus:`, `Plan:` …) with
 * plain line-anchored patterns. Those patterns match a fenced EXAMPLE of a field as readily as the
 * live line (#5460), so these run over the document body with fenced blocks hidden.
 * `milestone*`, `prune` and `rebuild` restructure sections or re-derive the document and are not
 * field-by-field writers.
 */
const FENCE_MASKED_TRANSITIONS: ReadonlySet<StateTransitionIntent['kind']> = new Set([
  'beginPhase', 'advancePlan', 'completePhase', 'plannedPhase', 'patch', 'update', 'sync',
]);

export function transitionCore(
  content: string,
  intent: StateTransitionIntent,
  deps: StateTransitionDeps,
): StateTransitionResult {
  if (!FENCE_MASKED_TRANSITIONS.has(intent.kind)) return transitionCoreUnmasked(content, intent, deps);
  // Only the body is masked: a fence opener inside a frontmatter block scalar must not swallow the
  // closing `---` (the frontmatter is not where the live fields are written).
  const body = stripFrontmatter(content);
  if (!content.endsWith(body)) return transitionCoreUnmasked(content, intent, deps);
  const prefix = content.slice(0, content.length - body.length);
  const fenceMask = maskFences(body);
  const result = transitionCoreUnmasked(prefix + fenceMask.masked, intent, deps);
  const restored = fenceMask.restore(result.content);
  // Cannot happen short of a writer bug (a transition dropped or duplicated a placeholder line); a
  // refusal is the one outcome that cannot report a rewrite that did not land.
  if (restored === null) {
    throw new Error(`${intent.kind}: fenced code blocks could not be restored after the edit; refusing to write STATE.md`);
  }
  return { ...result, content: restored };
}

function transitionCoreUnmasked(
  content: string,
  intent: StateTransitionIntent,
  deps: StateTransitionDeps,
): StateTransitionResult {
  switch (intent.kind) {
    case 'beginPhase':
      return beginPhaseCore(content, intent, deps);
    case 'advancePlan':
      return advancePlanCore(content, intent.disk, deps);
    case 'completePhase':
      return completePhaseCore(content, intent, deps);
    case 'plannedPhase':
      return plannedPhaseCore(content, intent, deps);
    case 'milestoneSwitch':
      return milestoneSwitchCore(content, intent, deps);
    case 'milestoneComplete':
      return milestoneCompleteCore(content, intent, deps);
    case 'patch':
      return patchCore(content, intent);
    case 'update':
      return updateCore(content, intent);
    case 'prune':
      return pruneCore(content, intent);
    case 'sync':
      return syncCore(content, intent, deps);
    case 'rebuild':
      return rebuildCore(content, intent, deps);
    default: {
      // The cases above are the list of known kinds; the compiler keeps it equal to the union.
      const unknown: never = intent;
      const err = new Error(
        `unknown state transition kind ${JSON.stringify((unknown as { kind?: unknown }).kind)}`,
      ) as Error & { code: string };
      err.code = 'STATE_WRITE_INTENT_CHANGE_INVALID';
      throw err;
    }
  }
}

// ----------------------------------------------------------------------------
// beginPhase — intent implementation (Phase 1)
// ----------------------------------------------------------------------------

/**
 * #6399: `state begin-phase --plans N` found nowhere in STATE.md to record the count: no `Total Plans in Phase` field
 * and no `Plan:` line in `## Current Position`. Thrown by `beginPhaseCore` before it returns, so nothing is written;
 * the begin-phase adapter turns it into the typed `plans_no_line` refusal.
 */
export class StatePlansNoLineError extends Error {
  constructor(public readonly planCount: number) {
    super(
      `state begin-phase --plans ${planCount}: STATE.md has no "Total Plans in Phase:" field and no "Plan:" line in ` +
      `"## Current Position" to record the plan count; nothing was written. Add a "Total Plans in Phase:" line, or ` +
      `run without --plans.`,
    );
    this.name = 'StatePlansNoLineError';
  }
}

/**
 * Apply a `beginPhase` transition to STATE.md content.
 *
 * Phase 1 scope (this file): the Status field update only. Subsequent
 * behaviors land via RED-GREEN cycles per the ADR-1769 migration plan:
 *   - Current Phase, Current Phase Name, Current Plan, Total Plans
 *   - Current Position section mutation
 *   - Idempotency guard (#3127)
 *   - Resume vs first-time branching
 *   - #1255 / #1257 format-detection parity
 *
 * Adapters that acquire the STATE.md lock and call this core live in
 * state.cts and consume the existing `readModifyWriteStateMd` post-sync
 * machinery (preserves the #1230 delta heuristic without re-implementing it).
 */
function beginPhaseCore(
  content: string,
  intent: { kind: 'beginPhase'; phaseNumber: string | number; phaseName: string | null; planCount: number | null; startPlan?: number | null },
  deps: StateTransitionDeps,
): StateTransitionResult {
  const updated: string[] = [];
  // #4945: a re-entry whose earlier plans already have summaries starts at the first plan still to run.
  const startPlan = intent.startPlan && intent.startPlan > 0 ? Math.floor(intent.startPlan) : 1;

  // #1255: body-field replacements operate on body only (frontmatter stripped),
  // not on the full content. The YAML `status:` key matches `^Status:\s*`
  // before the body pipe-table row if full content is passed.
  const { reassemble } = beginFrontmatterReassembly(content, deps.sourcePath);
  // #3881 review, finding 5: `body` is deliberately a LITERAL `stripFrontmatter(content)`
  // assignment here rather than the helper's own `body` (which the destructure above skips) —
  // scripts/lint-state-write-path-drift.cjs's Axis 3 backward scan is a single-hop textual
  // pattern match, not real dataflow, and only recognizes `body = stripFrontmatter(...)` written
  // out at the call site. `stripFrontmatter` is pure and idempotent, so computing it here (in
  // addition to the helper's own internal call) changes nothing observable.
  let body = stripFrontmatter(content);

  const today = deps.clock.localToday();

  // Consult the field-classification table for the frontmatter keys this
  // transition touches (codex Phase 1 review: "table not consulted by
  // transitionCore"). The table tracks FRONTMATTER keys (lowercase: `status`,
  // `current_phase`, `last_activity`); body field names like `Status` /
  // `Current Phase` are aliases and aren't enforced here — they're driven by
  // the first-time/resume branching below, which encodes the same rules.
  // Phase 2+ will dispatch preservation based on this lookup.
  for (const fmKey of ['status', 'current_phase', 'current_plan', 'last_activity']) {
    const cls = getFieldClassification(fmKey);
    if (cls === null) {
      throw new Error(
        `transitionCore beginPhase: frontmatter key ${JSON.stringify(fmKey)} is not in FIELD_CLASSIFICATION; ` +
        `add a row per ADR-1769 §4 before touching it.`,
      );
    }
  }

  // Helper: try to replace a body field; push to `updated` on success.
  // Body field names (Title Case: 'Status', 'Current Phase') are not in the
  // table — they're body-side aliases of classified frontmatter keys.
  const tryField = (name: string, value: string): void => {
    const replaced = stateReplaceField(body, name, value);
    if (replaced !== null) {
      body = replaced;
      updated.push(name);
    }
  };

  // #3127 idempotency guard: `Status` says "Executing Phase N" for this phase and
  // no pointer spelling names another one, so this is a resume (e.g. --wave N
  // continue). Skip the first-time-only fields so mid-flight state (Current Plan,
  // Total Plans, Current Phase Name, Last Activity Description) is preserved.
  // Extract from body (not full content) so the YAML `status:` key cannot
  // shadow the body Status field (#1255).
  const currentStatus = stateExtractField(body, 'Status') || '';
  const isAlreadyExecuting = new RegExp(
    // `3` is not the `3` of `3.1` or `30`.
    `Executing Phase\\s+${escapeRegex(String(intent.phaseNumber))}(?![A-Za-z0-9]|[.-][A-Za-z0-9])`,
    'i',
  ).test(currentStatus) && statePointerPhases(
    extractFrontmatter(content, deps.sourcePath), body, deps.phaseRead, String(intent.phaseNumber),
  // A resume keeps the lines, so none may name another phase; zero padding makes none.
  ).all.every((id) => unpaddedPhaseId(id) === unpaddedPhaseId(
    statePhaseId(intent.phaseNumber, deps.phaseRead, String(intent.phaseNumber)) ?? String(intent.phaseNumber),
  ));

  // Status update (applies on both first-time and resume — Status is always refreshed).
  tryField('Status', `Executing Phase ${intent.phaseNumber}`);

  // Last Activity date — safe to refresh on resume (tracks when execute-phase ran).
  tryField('Last Activity', today);

  if (!isAlreadyExecuting) {
    // First-time execution: set all progress fields.
    tryField('Last Activity Description', `Phase ${intent.phaseNumber} ${PHASE_ACTIVITY.started}`);
    tryField('Current Phase', String(intent.phaseNumber));
    if (intent.phaseName) {
      tryField('Current Phase Name', intent.phaseName);
    }
    tryField('Current Plan', String(startPlan));
    // #6399: the count must land somewhere. `tryField` is a silent no-op when the field is absent, so the outcome is
    // read back; the `Plan: N of M` line of `## Current Position` below is the other place a count is recorded.
    let totalPlansLanded = false;
    if (intent.planCount != null) {
      const before = updated.length;
      tryField('Total Plans in Phase', String(intent.planCount));
      totalPlansLanded = updated.length > before;
    }

    // **Current focus:** body text line (#1104).
    const focusLabel = intent.phaseName
      ? `Phase ${intent.phaseNumber} — ${intent.phaseName}`
      : `Phase ${intent.phaseNumber}`;
    // #4469: anchored to line start with same-line whitespace only, mirroring
    // #4243/PR #4453's fix to stateReplaceField's bold branch. The pre-fix
    // pattern carried no `^`/`m` and used `\s*` (crosses newlines), so a bold
    // `**Current focus:**` quoted mid-sentence elsewhere in the body (e.g. an
    // Accumulated Context bullet) matched first and had the rest of its line
    // silently overwritten with the new focus label -- the same #4010
    // data-loss class. `[ \t]*` (not `\s*`) avoids consuming the newlines
    // before the label into the match; `$` documents the match ends at
    // end-of-line (inert here since `.` never crosses line terminators
    // without `/s`, which is not set).
    const focusPattern = /^([ \t]*\*\*Current focus:\*\*[ \t]*)(.*)$/im;
    const focusMatch = focusPattern.exec(body);
    if (focusMatch) {
      // #4945: a value an author wrapped onto further lines is replaced whole, so its tail is not
      // left behind under the new value. The lines that count are the ones `state validate` already
      // reports as a field's continuation (stops at a blank line, a heading, a list item, a table
      // row, a fence or a sibling field). An empty first line has no value to continue.
      const valueEnd = focusMatch.index + focusMatch[0].length;
      const end = focusMatch[2].trim() === '' ? valueEnd : fieldContinuationEnd(body, valueEnd);
      body = body.slice(0, focusMatch.index) + focusMatch[1] + focusLabel + body.slice(end);
      updated.push('Current focus');
    }

    // ## Current Position section mutation (#1104, #1365).
    // `locateCurrentPosition` (fence-aware, tokenizeHeadings-based) locates
    // the section; mirrors state.cts:2261-2324 byte-for-behaviour.
    const planLine = { written: false };
    body = mutateCurrentPositionFirstTime(body, { ...intent, startPlan }, today, updated, planLine);
    if (intent.planCount != null && !totalPlansLanded && !planLine.written) {
      throw new StatePlansNoLineError(intent.planCount);
    }
  } else {
    // Resume path: only update Last activity timestamp in Current Position
    // (do not touch Plan:, Phase:, Status:, stopped_at, progress.percent).
    body = mutateCurrentPositionResume(body, intent, today, updated);
    body = respellStatePhase(body, String(intent.phaseNumber), deps.phaseRead, updated);
  }

  // Deliberate (#6168): the rebuilt document is returned even when `updated` is empty, so a re-run
  // on non-canonical frontmatter still resyncs it. This core edits body text only, through helpers
  // that list each edit in `updated`.

  // #2736: surface the #3127 resume decision so the adapter can drop its
  // intent-first current_phase_name override on a resume — the core just
  // preserved the mid-flight name, and an override would drift frontmatter
  // away from the preserved body value.
  return { content: reassemble(body), updated, data: { resumed: isAlreadyExecuting } };
}

// Local frontmatter type aliases matching frontmatter.cts so we can call
// reconstructFrontmatter without cross-module type re-exports.
type FrontmatterValue = string | string[] | Record<string, unknown>;
type Frontmatter = Record<string, FrontmatterValue>;

/**
 * Find the Current Position section by the readers' heading rule
 * (`isCurrentPositionHeading`), return its `{start, end}` byte offsets in `body`.
 * It ends at any heading of level 2 or deeper (end is exclusive). Returns `null`
 * when the section is absent.
 *
 * ADR-1372 T6: tokenizeHeadings-based locator (fence-aware).
 */
export function locateCurrentPosition(body: string): { start: number; end: number } | null {
  const hs = tokenizeHeadings(body);
  const idx = hs.findIndex(isCurrentPositionHeading);
  if (idx === -1) return null;
  const h = hs[idx];
  const lines = body.split('\n');
  const hl = lines[h.line - 1];
  const start = h.offset + hl.length + 1;
  let end = body.length;
  for (let j = idx + 1; j < hs.length; j++) {
    if (STOP_H2_PLUS(hs[j].level)) {
      // Exclude the newline that separates this section from the next
      // heading. Walk back over a bare `\n`, then over a `\r` if one
      // immediately precedes it (CRLF), so a CRLF document's slice does not
      // retain a stray unpaired trailing `\r` (#3118).
      let e = hs[j].offset;
      if (e > 0 && body[e - 1] === '\n') {
        e -= 1;
        if (e > 0 && body[e - 1] === '\r') e -= 1;
      }
      // Clamp so the span can never invert (#3118 review): when the section
      // is empty and the next heading follows with no blank line between,
      // walking back over the newline(s) can land `e` before `start`. An
      // inverted span makes every mutator's `body.slice(0, start) +
      // sectionBody + body.slice(end)` reassembly duplicate the bytes in
      // `[end, start)`. A zero-length span (`end === start`) is the correct
      // representation of an empty-but-present section.
      end = Math.max(e, start);
      break;
    }
  }
  return { start, end };
}

/** The project settings a phase id is read under: its convention and directory naming. */
export interface StatePhaseReadContext {
  readonly convention?: string | null;
  readonly directoryContext?: NonNullable<Parameters<typeof phaseIdMod.phaseKeyFromToken>[1]>;
}

/** A numbered id written whole, `11-01` or `AB-30`; not the slug `05-2024-refresh`, and `11-02.1` is the parser's. */
const WHOLE_PHASE_ID_RE = new RegExp(
  `^${phaseIdMod.CASE_FLEXIBLE_PROJECT_CODE_PREFIX_SOURCE}${phaseIdMod.PHASE_NUMBER_TOKEN_SOURCE}(?:-\\d+[A-Z]?)?`
  + '(?![A-Za-z0-9-]|\\.[A-Za-z0-9])',
  'i',
);

/** What the phase commands write after `Phase <id>` in `Last Activity` and its description. */
export const PHASE_ACTIVITY = {
  started: 'execution started',
  resumed: 'execution resumed',
  planned: 'planning complete',
  completed: 'marked complete',
} as const;

/**
 * #7461: the phase id a value starts with, taken whole; null when it names none.
 * `own` is the id a command was given: a plain word is an id where it is that one.
 */
export function statePhaseId(value: unknown, read: StatePhaseReadContext = {}, own?: string): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim().replace(/^Phase[ \t]+/i, '');
  const { convention, directoryContext } = read;
  const asked = (id: string) => id.toUpperCase() === own?.toUpperCase();
  if (directoryContext?.phaseNaming === 'custom' && convention !== 'bracket') {
    const token = leadingWord(text);
    const query = token ? phaseIdMod.customPhaseQuery(token, directoryContext) : null;
    // A custom id nothing lists or records is one a phase command marked, the one asked for, or a word of an id's
    // characters with a digit.
    if (query && (query.listed || query.recordedId !== undefined || asked(token)
      || WRITTEN_MARKER_RE.test(afterPhaseName(text)) || (CUSTOM_ID_SHAPE_RE.test(token) && /\d/.test(token)))) return token;
  }
  const parsed = parsePhaseFromProse(text, convention, directoryContext).phase;
  if (parsed === null || convention === 'bracket') return parsed;
  const whole = WHOLE_PHASE_ID_RE.exec(text)?.[0];
  if (whole === undefined) return parsed;
  // A letter prefix is part of the id only as the project code, or in the id asked for (`Week-2` is phase 2).
  const prefix = /^([A-Za-z][A-Za-z0-9]*)-/.exec(whole)?.[1];
  const known = prefix === undefined || prefix.toUpperCase() === directoryContext?.projectCode?.toUpperCase() || asked(whole);
  return known ? whole : parsed;
}

const CUSTOM_ID_SHAPE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;
/** The markers `begin-phase`, `planned-phase` and `complete-phase` put on a `Phase` line. */
const WRITTEN_MARKER_RE = /—\s*(?:EXECUTING|READY TO EXECUTE|COMPLETE)\b/i;

function leadingWord(text: string): string {
  return text.trim().split(/[ \t:]/, 1)[0].replace(/\.$/, '');
}

/** A `Phase` line value without the `(name)` after its id, whose words are no marker. */
function afterPhaseName(line: string): string {
  const named = /^[ \t]*(?:Phase[ \t]+)?[^\s(]+[ \t]+\(/i.exec(line);
  if (named === null) return line;
  let depth = 1;
  for (let i = named[0].length; i < line.length; i++) {
    if (line[i] === '(') depth++;
    else if (line[i] === ')' && --depth === 0) return line.slice(i + 1);
  }
  return line;
}

/** The phase a `Status` value says is executing, with or without a glyph before it. */
function executingStatusId(status: string | null): string | null {
  return /Executing Phase\s+(\S+)/i.exec(status ?? '')?.[1] ?? null;
}

/**
 * Reads the ids of `body`, fences already masked. A plain word under custom
 * naming, and a letter prefix that is no project code, are part of an id where
 * these commands wrote it as one: `Status`, a marked `Phase` line, or a
 * `Last Activity` text.
 */
function statePhaseReader(body: string, read: StatePhaseReadContext, own?: string): (value: unknown) => string | null {
  const word = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? leadingWord(String(value)) : '');
  const status = stateExtractField(body, 'Status');
  const position = sliceCurrentPositionSection(body) ?? '';
  const line = stateExtractField(position, 'Phase');
  const activity = new RegExp(`(?:^|— )Phase (\\S+) (?:${Object.values(PHASE_ACTIVITY).join('|')})`, 'i');
  const written = new Set([
    executingStatusId(status),
    /Phase\s+(\S+)\s+complete\b/i.exec(status ?? '')?.[1],
    line !== null && WRITTEN_MARKER_RE.test(afterPhaseName(line)) ? leadingWord(line) : null,
    ...[
      stateExtractField(body, 'Last Activity'),
      stateExtractField(position, 'Last Activity'),
      stateExtractField(body, 'Last Activity Description'),
    ].map((said) => activity.exec(said ?? '')?.[1]),
  ].filter((said) => said != null).map((said) => String(said).toUpperCase()));
  return (value) => statePhaseId(value, read, written.has(word(value).toUpperCase()) ? word(value) : own);
}

const HYPHENATED_PHASE_ID_RE = /^\d+[A-Z]?-\d/i;

/** Equal under the project's key, so `029` is `29` and `AB-29` is `29`. */
function samePhaseKey(a: string, b: string, read: StatePhaseReadContext): boolean {
  return phaseIdMod.phaseKeyFromToken(a, read.directoryContext) === phaseIdMod.phaseKeyFromToken(b, read.directoryContext);
}

/**
 * The one comparison of two phase ids. Two bare hyphenated ids compare in full
 * (`11-01` is not `11-02`); one beside a plain id is read as the shared parser reads it.
 */
export function sameStatePhase(a: string, b: string, read: StatePhaseReadContext = {}): boolean {
  if (HYPHENATED_PHASE_ID_RE.test(a) === HYPHENATED_PHASE_ID_RE.test(b)) return samePhaseKey(a, b, read);
  const short = (id: string) => (HYPHENATED_PHASE_ID_RE.test(id)
    ? parsePhaseFromProse(id, read.convention, read.directoryContext).phase ?? id
    : id);
  return samePhaseKey(short(a), short(b), read);
}

/** A phase id with no leading zeros: two spellings that differ by padding only write the same id. */
export function unpaddedPhaseId(id: string): string {
  return id.replace(/(?<![A-Za-z0-9.])0+(?=\d)/g, '');
}

/**
 * The phases STATE.md names. `all` is every spelling: `current_phase`, `Current
 * Phase`, the Current Position `Phase` line. `position` says which phase the
 * file is on: the lines, and the key only where no line names one. A key that
 * only shortens a line's id (`11` beside `11-01`) is that id, and a line inside
 * a code fence is none.
 */
export function statePointerPhases(
  fm: Record<string, unknown>,
  body: string,
  read: StatePhaseReadContext = {},
  own?: string,
): { all: string[]; position: string[]; stored: string | null } {
  const visible = maskClosedFences(body);
  const raws = [
    stateExtractField(visible, 'Current Phase'),
    stateExtractField(sliceCurrentPositionSection(visible) ?? '', 'Phase'),
  ];
  const idOf = statePhaseReader(visible, read, own);
  const [header, line] = raws.map(idOf);
  const lines = [header, line].filter((id) => id !== null);
  const key = idOf(fm['current_phase']);
  const shortened = key !== null && raws.some((raw) => {
    const id = idOf(raw);
    const short = parsePhaseFromProse(raw, read.convention, read.directoryContext).phase;
    return id !== null && short !== null && !samePhaseKey(id, key, read) && samePhaseKey(short, key, read);
  });
  // What the file records as its phase (#3489): the key, else `Current Phase`, else a `Phase` line a command
  // marked; a shortened key is the line's id.
  const marked = raws[1] !== null && WRITTEN_MARKER_RE.test(afterPhaseName(raws[1])) ? line : null;
  return {
    all: key === null || shortened ? lines : [key, ...lines],
    position: lines.length > 0 || key === null ? lines : [key],
    stored: shortened ? header ?? line : key ?? header ?? marked,
  };
}

/**
 * Whether a given `id` can be a phase of this file: it is one by itself (a number, a listed or recorded id),
 * or the file spells it, or the file names a phase that supersedes it.
 */
export function stateTakesPhaseId(
  fm: Record<string, unknown>,
  body: string,
  read: StatePhaseReadContext,
  id: string,
): boolean {
  if (statePhaseReader(maskClosedFences(body), read)(id) !== null) return true;
  const { all, stored } = statePointerPhases(fm, body, read, id);
  return stored !== null || all.some((said) => sameStatePhase(said, id, read));
}

/** The numbered id a value starts with, prefix included, whatever says it is one; null for any other text. */
export function numberedIdAsWritten(value: unknown, read: StatePhaseReadContext = {}): string | null {
  if (read.convention === 'bracket') return null;
  return WHOLE_PHASE_ID_RE.exec(String(value).trim())?.[0] ?? null;
}

/** Whether a `Phase:` line value carries the `— EXECUTING` marker `begin-phase` writes. */
export function hasExecutingMarker(line: string): boolean {
  return /—\s*EXECUTING\b/i.test(afterPhaseName(line));
}

/**
 * #6509: the phase the Current Position `Phase:` line says is EXECUTING, when it is a different phase from
 * `planned`; null when nothing is executing, the line is missing or unparseable, or it names the planned phase.
 */
function executingPhaseOtherThan(body: string, planned: string | number, read: StatePhaseReadContext = {}): string | null {
  const visible = maskClosedFences(body);
  const own = statePhaseId(planned, read, String(planned)) ?? String(planned);
  const line = stateExtractField(sliceCurrentPositionSection(visible) ?? '', 'Phase');
  const idOf = statePhaseReader(visible, read, own);
  let id: string | null;
  if (line !== null) {
    // The line that states the position decides. Without the `— EXECUTING` marker `begin-phase` writes it is the
    // planning position, even when the frontmatter status says `executing` (#3818).
    id = hasExecutingMarker(line) ? idOf(line) : null;
  } else {
    // With no such line: the `Current Phase` header, where `Status` says that same phase is executing.
    const header = idOf(stateExtractField(visible, 'Current Phase'));
    const said = executingStatusId(stateExtractField(visible, 'Status'));
    id = header !== null && said !== null && sameStatePhase(header, said, read) ? header : null;
  }
  return id === null || sameStatePhase(id, own, read) ? null : id;
}

/** #6509: a value interpolated into the `Also planned:` line stays one plain, `;`-free line. */
function plainEntryText(value: string | number): string {
  return String(value).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').replace(/;/g, ',').trim();
}

/**
 * #6509: record a planned phase beside the executing one as `Also planned: Phase 3 (Gamma) — 5 plans`, one line
 * for every planned phase; planning a phase again replaces its entry. The Phase/Plan/Status lines are not touched.
 */
function recordAlsoPlanned(body: string, phaseNumber: string | number, phaseName: string | null, planCount: number | null, read?: StatePhaseReadContext): string {
  const span = locateCurrentPosition(body);
  if (span === null) return body;
  const section = body.slice(span.start, span.end);
  const eol = section.includes('\r\n') ? '\r\n' : '\n';
  const counted = planCount === null || planCount === undefined ? 'planned' : `${planCount} ${planCount === 1 ? 'plan' : 'plans'}`;
  const safeName = phaseName ? plainEntryText(phaseName) : '';
  const entry = `Phase ${plainEntryText(phaseNumber)}${safeName ? ` (${safeName})` : ''} — ${counted}`;
  const existing = /^Also planned:[ \t]*([^\r\n]*)/im.exec(section);
  const others = existing === null
    ? []
    : existing[1].split(/;[ \t]*/).map((e) => e.trim()).filter((e) => e !== '' && !sameStatePhase(/^Phase\s+(\S+)/i.exec(e)?.[1] ?? '', String(phaseNumber), read));
  const line = `Also planned: ${[...others, entry].join('; ')}`;
  if (existing !== null) {
    return body.slice(0, span.start) + section.slice(0, existing.index) + line + section.slice(existing.index + existing[0].length) + body.slice(span.end);
  }
  let end = section.length;
  while (end > 0 && /\s/.test(section[end - 1])) end--;
  return body.slice(0, span.start) + section.slice(0, end) + eol + line + section.slice(end) + body.slice(span.end);
}

/**
 * Return the body text of the `## Current Position` section, or `null` when it
 * is absent. Reuses the fence-aware `locateCurrentPosition` locator (ADR-1372).
 *
 * Exposed so callers that must read a position field (e.g. `cmdStatePrune`,
 * #1776) can scope extraction to the canonical section instead of the whole
 * document — where `stateExtractField`'s pipe-table fallback could otherwise
 * latch onto an unrelated `| Phase | N |` row elsewhere in STATE.md. This
 * scopes the *caller*; the shared extractor is left broad for every other use.
 */
export function sliceCurrentPositionSection(body: string): string | null {
  const span = locateCurrentPosition(body);
  return span === null ? null : body.slice(span.start, span.end);
}

/**
 * First-time ## Current Position mutation: update Phase / Plan / Status /
 * Last activity lines. Mirrors state.cts:2261-2324 byte-for-behaviour
 * (inline regex first, pipe-table fallback via stateReplaceField — #1257).
 *
 * F2 (#2245 review, MAJOR): a prior revision of this function used
 * `collectSection`/`replaceSection` here, whose default `levelBounded: true`
 * only stops the section at the next heading of level <= the opener's own
 * level (H1/H2 for a `##`-opened section) — an H3+ subsection nested under
 * `## Current Position` was NOT a stop boundary and got folded into
 * `sectionBody`, so the field regexes below (which run with the `m` flag,
 * matching ANY line start in the body) could clobber a same-named line
 * inside that subsection (the #2130/#2067/#2080 truncation/clobber class).
 * Restored to the fence-aware `locateCurrentPosition` locator (which stops
 * at ANY heading level >= 2, `STOP_H2_PLUS` — H2 through H6) + manual splice,
 * exactly matching the `mutateCurrentPositionResume`/
 * `mutateCurrentPositionForAdvance` siblings below, both of which use
 * `locateCurrentPosition` directly.
 */
function mutateCurrentPositionFirstTime(
  body: string,
  intent: { phaseNumber: string | number; phaseName: string | null; planCount: number | null; startPlan: number },
  today: string,
  updated: string[],
  planLine: { written: boolean },
): string {
  const span = locateCurrentPosition(body);
  if (span === null) return body;
  // #5460: the section's fenced examples are hidden while the live lines are rewritten.
  const fenceMask = maskFences(body.slice(span.start, span.end));
  let sectionBody = fenceMask.masked;

  // Phase line — inline first, then pipe-table fallback (#1257).
  const phaseLabel = `${intent.phaseNumber}${intent.phaseName ? ` (${intent.phaseName})` : ''} — EXECUTING`;
  // A name may hold `$`, so each replacement here is a function: its text is never read as a pattern.
  if (/^Phase:/m.test(sectionBody)) {
    sectionBody = sectionBody.replace(/^Phase:.*$/m, () => `Phase: ${phaseLabel}`);
  } else {
    const replaced = stateReplaceField(sectionBody, 'Phase', phaseLabel);
    if (replaced !== null) sectionBody = replaced;
  }

  // Plan line.
  const planValue = `${intent.startPlan} of ${intent.planCount ?? '?'}`;
  if (/^Plan:/m.test(sectionBody)) {
    sectionBody = sectionBody.replace(/^Plan:.*$/m, () => `Plan: ${planValue}`);
    planLine.written = true;
  } else {
    const replaced = stateReplaceField(sectionBody, 'Plan', planValue);
    if (replaced !== null) {
      sectionBody = replaced;
      planLine.written = true;
    }
  }

  // Status line.
  const statusValue = `Executing Phase ${intent.phaseNumber}`;
  if (/^Status:/m.test(sectionBody)) {
    sectionBody = sectionBody.replace(/^Status:.*$/m, () => `Status: ${statusValue}`);
  } else {
    const replaced = stateReplaceField(sectionBody, 'Status', statusValue);
    if (replaced !== null) sectionBody = replaced;
  }

  // Last activity line. The inline value carries date + narrative.
  const activityValue = `${today} — Phase ${intent.phaseNumber} ${PHASE_ACTIVITY.started}`;
  if (/^Last activity:/im.test(sectionBody)) {
    sectionBody = sectionBody.replace(/^Last activity:.*$/im, () => `Last activity: ${activityValue}`);
  } else {
    const replaced =
      stateReplaceField(sectionBody, 'Last Activity', activityValue) ??
      stateReplaceField(sectionBody, 'Last activity', activityValue);
    if (replaced !== null) sectionBody = replaced;
  }

  const restored = fenceMask.restore(sectionBody);
  if (restored === null) return body;
  updated.push('Current Position');
  return body.slice(0, span.start) + restored + body.slice(span.end);
}

/**
 * Writes `id` in the `Current Phase` line and the Current Position `Phase` line
 * where they spell that number with other zero padding, and changes nothing else.
 */
function respellStatePhase(body: string, id: string, read: StatePhaseReadContext | undefined, updated: string[]): string {
  // The value with `id` in place of the other spelling; null where there is none.
  const respelled = (value: string | null): string | null => {
    const found = statePhaseId(value, read, id);
    if (value === null || found === null) return null;
    // As written: a prefix the reading leaves out is still another text.
    const old = numberedIdAsWritten(value, read) ?? found;
    return old === id ? null : value.replace(old, () => id);
  };
  const take = (field: string, next: string | null, text: string): string => {
    if (next === null) return text;
    updated.push(field);
    return next;
  };
  const header = respelled(stateExtractField(maskClosedFences(body), 'Current Phase'));
  const headed = header === null ? body : take('Current Phase', stateReplaceField(body, 'Current Phase', header), body);
  const span = locateCurrentPosition(headed);
  if (span === null) return headed;
  const section = headed.slice(span.start, span.end);
  const line = respelled(stateExtractField(maskClosedFences(section), 'Phase'));
  if (line === null) return headed;
  return headed.slice(0, span.start) + take('Phase', stateReplaceField(section, 'Phase', line), section) + headed.slice(span.end);
}

/**
 * Resume ## Current Position mutation: only update Last activity line
 * (preserves Plan/Phase/Status — #3127). Mirrors state.cts:2329-2363
 * byte-for-behaviour.
 */
function mutateCurrentPositionResume(
  body: string,
  intent: { phaseNumber: string | number },
  today: string,
  updated: string[],
): string {
  const span = locateCurrentPosition(body);
  if (span === null) return body;
  const fenceMask = maskFences(body.slice(span.start, span.end));
  let sectionBody = fenceMask.masked;

  const resumeActivity = `${today} — Phase ${intent.phaseNumber} ${PHASE_ACTIVITY.resumed} (wave continue)`;
  if (/^Last activity:/im.test(sectionBody)) {
    sectionBody = sectionBody.replace(/^Last activity:.*$/im, () => `Last activity: ${resumeActivity}`);
    updated.push('Last activity (resume)');
  } else {
    // Bold or pipe-table format fallback (#1255): the value carries no label.
    const replaced =
      stateReplaceField(sectionBody, 'Last Activity', resumeActivity) ??
      stateReplaceField(sectionBody, 'Last activity', resumeActivity);
    if (replaced !== null) {
      sectionBody = replaced;
      updated.push('Last activity (resume)');
    }
  }

  const restored = fenceMask.restore(sectionBody);
  if (restored === null) return body;
  return body.slice(0, span.start) + restored + body.slice(span.end);
}

/**
 * The two value grammars `Current Plan` / `Plan` accept, ANCHORED to the whole
 * value. These are the executable half of `STATE_FIELD_SCHEMA.current_plan`'s
 * declared `acceptedShapes` (`['N', 'N of M']`); ADR-3473 §8.8 keeps the parser
 * hand-written and has rows 23/24/25 assert the two agree, so widening one
 * without the other goes red rather than drifting.
 *
 * Anchoring is the whole point. An unanchored `/of\s+(\d+)/` reads a total out
 * of prose — `Current Plan: 4 — blocked on review of 2 PRs` yields `4 of 2`,
 * which is `currentPlan >= totalPlans`, which WRITES a terminal
 * "Phase complete" status into the user's STATE.md. Refusing to guess is the
 * behaviour #3840/`308c17505` settled for a malformed feature `order`, and it
 * applies here for the same reason: a wrong parse and a right one are
 * output-identical to the caller.
 *
 * The anchor that does the work is the one at the START. A trailing remainder
 * is allowed after the total because `Plan: 2 of 5 in current phase` is a real,
 * tested shape this field has always carried — the suffix is a human note, not
 * a second number. Prose is still refused, because the refusal comes from
 * requiring `of <total>` to follow the leading number IMMEDIATELY: in
 * `4 — blocked on review of 2 PRs` what follows `4` is ` — blocked`, so there
 * is nothing for the total to be read from.
 *
 * BOTH grammars carry the same trailing tolerance, deliberately. An earlier
 * revision anchored `N` hard (`/^(\d+)\s*$/`) while leaving `N of M` open,
 * which hard-errored on values base parsed happily via `parseInt`:
 * `Total Plans in Phase: 5 phases` and `Current Plan: 3 (blocked)`. #3784's own
 * brief puts "validating or normalizing plan numbers beyond this transition's
 * read/write" out of scope, so refusing an annotation nobody complained about
 * was a narrowing this issue does not license. The prose defect is closed by
 * the START anchor, not by forbidding suffixes: with a `Total Plans in Phase`
 * sibling present the total never comes from the value's text at all, and
 * without one `4 — blocked on review of 2 PRs` still fails `N of M` because
 * ` — blocked` does not follow the leading number with `of`.
 *
 * CRLF survives, but state the mechanism accurately: `stateExtractField`'s own
 * `(.+)` capture stops before the `\r` — JS `.` excludes CR as a
 * LineTerminator — so the value these grammars receive is already CR-free on
 * the common path. The trailing group is what covers the case where a CR does
 * reach here, and `\s` matching CR is why it works. It is belt-and-braces, not
 * the primary defence.
 */
const PLAN_SHAPE_N = /^(\d+)((?:\s.*)?)$/;
const PLAN_SHAPE_N_OF_M = /^(\d+)\s+of\s+(\d+)((?:\s.*)?)$/;
/** A bare `N`'s tail that opens with ` of` (any case) has no readable total: `2 of 5.5`, `2 OF 5`. */
const PLAN_SHAPE_OF_TAIL = /^\s+of/i;
/** A value that starts with a digit; unread by the shapes above, it still holds recorded progress. */
const PLAN_SHAPE_DIGIT_LED = /^\d/;

/**
 * Parse a decimal group into a plan number, or `null` if it is not a value we
 * are willing to do arithmetic on.
 *
 * `parseInt` is deliberately not used on the raw field: it truncates (`"2 of 5"`
 * -> 2), accepts a sign (`"+2"`), and silently loses precision past
 * `Number.MAX_SAFE_INTEGER`, where the number we report and the string we write
 * back stop agreeing. The grammars above already exclude signs and trailing
 * text, so the only remaining hazard is magnitude.
 */
function planNumberFrom(digits: string): number | null {
  const n = Number(digits);
  return Number.isSafeInteger(n) ? n : null;
}

/** A recorded `Plan` / `Current Plan` value, read once by `readPlanValue`. */
type PlanPosition = {
  /** Leading plan number; `null` past the safe-integer range. */
  n: number | null;
  /** The value spelled `N of M`. */
  ofM: boolean;
  /** Inline total of an `N of M` value; `null` for a bare `N` or past the safe range. */
  m: number | null;
  /** A bare `N` whose tail opens with ` of` but holds no readable total. */
  ofTail: boolean;
  /** The value with its total slot cut out: text before, text after. */
  slot: readonly [string, string];
};

/**
 * The plan-position rule (#5320): reads a `Current Plan` / `Plan` /
 * `Total Plans in Phase` value. `readPlanLines` calls this reader; `advancePlanCore`, `planLinesForPlanned`,
 * `readPlanPosition` and `readRecordedPlanTotal` consume it through `readPlanLines`. `null` when the value is absent or neither `N` nor `N of M` leads it.
 * The slot is where a new total goes: an `N of M` value swaps only M (keeping
 * trailing text), an unfilled total
 * (`1 of ?`) is swapped for the count, and a bare `N` gains ` of M` and drops
 * the template's unfilled `TBD` (`0 TBD in current phase`).
 */
function readPlanValue(raw: string | null | undefined): PlanPosition | null {
  if (!raw) return null;
  const ofM = PLAN_SHAPE_N_OF_M.exec(raw);
  if (ofM) {
    const mAt = ofM[0].length - ofM[3].length - ofM[2].length;
    return { n: planNumberFrom(ofM[1]), ofM: true, ofTail: false, m: planNumberFrom(ofM[2]), slot: [raw.slice(0, mAt), ofM[3]] };
  }
  const bare = PLAN_SHAPE_N.exec(raw);
  if (!bare) return null;
  const n = planNumberFrom(bare[1]);
  // `N of ?` (begin-phase without --plans) holds an unfilled total: a `?` is the slot, so no second " of" is written.
  const unfilled = /^(\s+of\s+)\?(?=\s|$)/.exec(bare[2]);
  if (unfilled) return { n, ofM: false, ofTail: false, m: null, slot: [`${bare[1]}${unfilled[1]}`, bare[2].slice(unfilled[0].length)] };
  return { n, ofM: false, ofTail: PLAN_SHAPE_OF_TAIL.test(bare[2]), m: null, slot: [`${bare[1]} of `, bare[2].replace(/^\s+TBD\b/, '') || ' in current phase'] };
}

/**
 * The three plan lines, read once. `planSource` is the text the `Plan` field is read from, where that is
 * not the whole of `content`: `advancePlanCore` passes its HOME text (#5320). `transitionCore` has already masked fenced code
 * (`FENCE_MASKED_TRANSITIONS`), so a fenced `Plan:` line never reaches this reader from those consumers;
 * `readRecordedPlanTotal` and `readPlanPosition` read their input unmasked. `ambiguous`: `Current Plan` and `Plan` both
 * read and record different plan numbers (differing totals are not a disagreement).
 */
function readPlanLines(content: string, planSource: string = content, elsewhere?: string) {
  const currentPlan = stateExtractField(content, 'Current Plan');
  const plan = stateExtractField(planSource, 'Plan');
  // With `elsewhere`, a total comes from `planSource`, else (where no line says `N of M`) from `elsewhere`.
  let total = stateExtractField(elsewhere === undefined ? content : planSource, 'Total Plans in Phase');
  if (total === null && elsewhere !== undefined && ![currentPlan, plan].some((v) => readPlanValue(v)?.ofM)) {
    total = stateExtractField(elsewhere, 'Total Plans in Phase');
  }
  const legacy = readPlanValue(currentPlan);
  const planPos = readPlanValue(plan);
  return {
    currentPlan,
    plan,
    legacy,
    totalPos: readPlanValue(total),
    planPos,
    ambiguous: legacy !== null && planPos !== null && legacy.n !== null && planPos.n !== null && legacy.n !== planPos.n,
  };
}

/**
 * The one plan-position parse: legacy pair first, then the hybrid, then compound. `advancePlanCore`
 * and `readPlanPosition` both consume it, so the precedence is decided in exactly one place (#5786).
 *
 * These branches decide ONE thing: which numbers the position is read from. They deliberately do not
 * record which FIELD supplied them, because the advance write path writes every spelling back from its
 * own raw text (#3791 review round 6, B1/M1).
 */
function planNumbers({ legacy, totalPos, planPos }: ReturnType<typeof readPlanLines>): { current: number | null; total: number | null } {
  // Legacy pair wins whenever both fields are readable, even if the Current Plan value also carries an
  // "of M": the explicit sibling field is the stated intent, so it supplies the total.
  if (legacy && totalPos) return { current: legacy.n, total: totalPos.n };
  // Hybrid: legacy field name, compound value, no readable Total Plans sibling (#3784).
  if (legacy?.ofM) return { current: legacy.n, total: legacy.m };
  if (planPos?.ofM) return { current: planPos.n, total: planPos.m };
  // No branch for a bare `Plan: N` paired with a `Total Plans in Phase: M`
  // sibling and no `Current Plan` at all (#3791 review round 6, M2). A revision
  // of this PR accepted it; base did not (its `else if (planField)` arm had no
  // `of M` match and errored via NaN), and it is out of #3784's scope, which is
  // the hybrid `Current Plan: N of M`. It cannot be given the schema-row +
  // forcing-test coupling the other shapes have, either: `Plan` is body-only,
  // `buildStateFrontmatter` never reads it into frontmatter, so there is no
  // `current_*` key to hang a row on. An accepted shape with no schema row and
  // no forcing test is exactly the drift this diff is otherwise built to
  // prevent, so the shape is refused and named in the error instead.
  return { current: null, total: null };
}

/**
 * Read the recorded plan position out of a STATE.md document through the one
 * plan-position grammar, or `null` when no readable position is recorded
 * (`Plan: 1 of ?`, `Total Plans in Phase: TBD`, no field at all). #5786.
 */
export function readPlanPosition(content: string): { current: number; total: number } | null {
  const { current, total } = planNumbers(readPlanLines(content));
  return current === null || total === null ? null : { current, total };
}

/**
 * The plan total a STATE.md document records, for the `init --validate` plan-count check: a readable
 * `Total Plans in Phase` first, else the of-M total of `Current Plan`, then of `Plan`; an unconvertible
 * `Current Plan` M falls through to `Plan`'s M, unlike `planNumbers`, which commits to the first
 * matching field. `null` when neither yields a convertible M. #5786.
 */
export function readRecordedPlanTotal(content: string): number | null {
  const { legacy, totalPos, planPos } = readPlanLines(content);
  return totalPos?.n ?? legacy?.m ?? planPos?.m ?? null;
}

/** A plan line of STATE.md is echoed in a refusal cut to this many characters (the cut precedes the escaping, so it never splits an escape). */
const PLAN_ECHO_LIMIT = 120;
const echoPlanText = (text: string | null): string => {
  const raw = text ?? '';
  return formatDiagnosticToken(raw.length > PLAN_ECHO_LIMIT ? `${capCodeUnits(raw, PLAN_ECHO_LIMIT, 'head')}…` : raw);
};

/**
 * What `plannedPhaseCore` may write for `--plans <count>` (#5320): a refusal, or the new text of each
 * plan line `advancePlanCore` reads (`undefined`: leave the line as written). Called only when no
 * `Total Plans in Phase:` line holds the count, so that path behaves as before. `Plan:` is never written
 * bare. A new phase rewrites every readable or digit-led line to `0 of M in current phase`. Any other
 * unreadable line is rewritten only when no other plan line reads (same phase: and none starts with digits).
 */
function planLinesForPlanned(content: string, count: number, samePhase: boolean):
  { error: { reason: typeof ERROR_REASON.STATE_PLANS_NO_LINE | typeof ERROR_REASON.PLANS_BELOW_POSITION | typeof ERROR_REASON.AMBIGUOUS_PLAN_POSITION; message: string } } | { error?: undefined; plan?: string; currentPlan?: string } {
  const lines = readPlanLines(content);
  const { legacy, planPos } = lines;
  if (lines.plan === null && lines.currentPlan === null) {
    return { error: {
      reason: ERROR_REASON.STATE_PLANS_NO_LINE,
      message: 'state planned-phase: --plans has no line to land on. ' +
        'Add `Plan: 0 TBD in current phase` under `## Current Position` (or a `Total Plans in Phase:` line) and retry.',
    } };
  }
  // `N of` with no readable total (`2 of 5.5`, `1 of ?x`, `2 of`): the count has no slot, and rewriting would leave a second " of" in the line.
  // A new phase discards the old position and writes `0 of M in current phase`, so only a same-phase replan refuses.
  for (const [name, value, pos] of [['Plan', lines.plan, planPos], ['Current Plan', lines.currentPlan, legacy]] as const) {
    if (samePhase && pos?.ofTail) {
      return { error: {
        reason: ERROR_REASON.STATE_PLANS_NO_LINE,
        message: `state planned-phase: --plans cannot replace the total in ${echoPlanText(`${name}: ${value}`)}. ` +
          `Write the line as \`${name}: N of M\` (or \`${name}: N of ?\`) and retry.`,
      } };
    }
  }
  if (samePhase) {
    if (lines.ambiguous) {
      return { error: {
        reason: ERROR_REASON.AMBIGUOUS_PLAN_POSITION,
        message: `state planned-phase: Plan and Current Plan record different plan positions (Plan ${echoPlanText(lines.plan)}, Current Plan ${echoPlanText(lines.currentPlan)}). ` +
          'Correct one of them and retry.',
      } };
    }
  }
  // A new phase discards the recorded position; the router already refuses a negative count.
  const position = Math.max(0, legacy?.n ?? 0, planPos?.n ?? 0);
  if (samePhase && position > count) {
    return { error: {
      reason: ERROR_REASON.PLANS_BELOW_POSITION,
      message: `state planned-phase: --plans ${count} is below the recorded plan position ${position}. ` +
        `Use --plans ${position} or more, or correct the position line.`,
    } };
  }
  const carry = (pos: PlanPosition): string => renderPlanTotal(samePhase ? pos : null, count);
  const fresh = renderPlanTotal(null, count);
  // On a same-phase replan, a value that starts with digits but reads no position (`3/5`, `3.`) holds recorded progress: leave it as written, as advance-plan does.
  const startsDigit = (v: string | null): boolean => PLAN_SHAPE_DIGIT_LED.test(v ?? '');
  const digitLed = (v: string | null): boolean => samePhase && startsDigit(v);
  let currentPlan: string | undefined;
  if (lines.currentPlan !== null) {
    if (legacy) currentPlan = carry(legacy);
    else if (!samePhase && startsDigit(lines.currentPlan)) currentPlan = fresh;
    else if (!planPos && !digitLed(lines.currentPlan) && !digitLed(lines.plan)) currentPlan = fresh;
  }
  let plan: string | undefined;
  if (lines.plan !== null) {
    if (planPos) plan = carry(planPos);
    else if (!samePhase && startsDigit(lines.plan)) plan = fresh;
    else if (!legacy && !digitLed(lines.plan) && !digitLed(lines.currentPlan)) plan = fresh;
  }
  // Every line left as written: the count has no slot, so the command fails rather than report success.
  if (plan === undefined && currentPlan === undefined) {
    return { error: {
      reason: ERROR_REASON.STATE_PLANS_NO_LINE,
      message: 'state planned-phase: --plans has no line to land on: the plan line starts with digits but reads no position. ' +
        'Write it as `Plan: N of M` (or add a `Total Plans in Phase:` line) and retry.',
    } };
  }
  return { plan, currentPlan };
}

/**
 * `pos` re-rendered for a new total; with no position it starts the template spelling at plan 0.
 * `total` is a safe integer: the command router's `parsePlans` refuses any other count.
 */
function renderPlanTotal(pos: PlanPosition | null, total: number): string {
  if (!pos) return `0 of ${total} in current phase`;
  const [before, after] = pos.slot;
  return `${before}${total}${after}`;
}

/** `next` in the zero-padded width of `own` ("04" -> "05", "10" -> "2"). */
function paddedAs(own: string, next: number): string {
  return String(next).padStart(own.startsWith('0') ? own.length : 0, '0');
}

/**
 * The written plan value with its position `current` and, where it says `of M`,
 * its total `total`. Zero padding and any trailing text stay. Null for a value
 * that does not start with a number, which is left as written.
 */
function renumberedPlan(raw: string, current: number, total: number): string | null {
  if (!PLAN_SHAPE_N.test(raw)) return null;
  return raw
    .replace(/^\d+/, (own) => paddedAs(own, current))
    .replace(/^(\d+\s+of\s+)(\d+)/, (_all, lead: string, own: string) => lead + paddedAs(own, total));
}

/** The two body field names a plan position is ever written under. */
type PlanFieldName = 'Plan' | 'Current Plan';

/**
 * Update fields within the ## Current Position section, for plannedPhase:
 * only replaces Status / Last Activity when the existing value is a known
 * template default (Knuth invariant: preserve executor-authored values).
 * Phase is always replaced (system-derived, never executor-authored).
 *
 * Cannot import `updateCurrentPositionFields` from state.cjs directly (circular
 * dep: state.cjs → state-transition.cjs → state.cjs), so the mutation is
 * inlined here using the same primitives.
 */
function mutateCurrentPositionForAdvance(
  content: string,
  fields: {
    phase?: string;
    status?: string;
    lastActivity?: string;
    /** Value for a section line spelled `Plan:`. */
    plan?: string;
    /** Value for a section line spelled `Current Plan:`. */
    currentPlan?: string;
  },
  statusDefaults: string[] | null | undefined,
  lastActivityDefaults: string[] | null | undefined,
): string {
  const span = locateCurrentPosition(content);
  if (span === null) return content;
  const fenceMask = maskFences(content.slice(span.start, span.end));
  let sectionBody = fenceMask.masked;
  let mutated = false;

  // #3395: Phase is always replaced when a caller passes it — system-derived,
  // not executor-authored (same rule as Plan below). plannedPhaseCore uses
  // this so the transition that declares phase N planned also owns the `Phase:`
  // line the frontmatter resync and `state json` re-derive current_phase from;
  // before, the line survived stale from a previous phase and every
  // body-derived consumer kept reading it (#948 class).
  if (fields.phase) {
    if (/^Phase:/m.test(sectionBody)) {
      sectionBody = sectionBody.replace(/^Phase:.*$/m, () => `Phase: ${fields.phase}`);
      mutated = true;
    } else {
      const replaced = stateReplaceField(sectionBody, 'Phase', fields.phase);
      if (replaced !== null) { sectionBody = replaced; mutated = true; }
    }
  }

  if (fields.status) {
    const replaced = stateReplaceFieldIfTemplate(sectionBody, 'Status', statusDefaults, fields.status);
    if (replaced !== null && replaced !== sectionBody) { sectionBody = replaced; mutated = true; }
  }

  if (fields.lastActivity) {
    const replaced =
      stateReplaceFieldIfTemplate(sectionBody, 'Last Activity', lastActivityDefaults, fields.lastActivity) ??
      stateReplaceFieldIfTemplate(sectionBody, 'Last activity', lastActivityDefaults, fields.lastActivity);
    if (replaced !== null && replaced !== sectionBody) { sectionBody = replaced; mutated = true; }
  }

  if (fields.plan || fields.currentPlan) {
    // Plan is always replaced — system-derived, not executor-authored.
    //
    // Which NAME to write is decided by what the SECTION carries, not by which
    // header field the value was read from. Mirroring the header was wrong in
    // both directions: a legacy header with a `Current Plan:` section line left
    // the section a plan behind, and a hybrid header with a `Plan:` section line
    // mutated nothing at all. The invariant is per-name — every site spelled
    // `Current Plan` gets the `Current Plan` value, every `Plan` site gets the
    // `Plan` value — so both are passed in and each is written where its own
    // name appears.
    //
    // Title-Case LITERALS reach both the regex and stateReplaceField
    // (ADR-3408 §8.3(b)): a literal cannot collide with a lowercase/snake_case
    // frontmatter key, whatever the caller passed.
    //
    // The replacements go through a replacer FUNCTION, never a replacement
    // string. `fields.plan` is derived from file content, and `String.replace`
    // expands `$&`, `` $` `` and `$'` in a replacement string — a STATE.md
    // carrying `Current Plan: 04 of 06 $&` would splice part of itself into the
    // document. `stateReplaceField` already uses a function for this reason;
    // these arms now agree with it.
    // Each name is written INDEPENDENTLY, and each falls back on its own.
    //
    // Two defects lived in the previous shape, both of which produced the
    // split-brain document this arm exists to prevent:
    //
    //   - The fallback was guarded by `!mutated`, and `mutated` is FUNCTION-wide
    //     — already set by the `phase`/`status`/`lastActivity` arms above, which
    //     `plannedPhaseCore` always populates. A section spelled `**Current
    //     Plan:**` (bold) or as a pipe-table row therefore skipped its fallback
    //     because an UNRELATED field had been refreshed, and the section stayed a
    //     plan behind the header.
    //   - The fallback then picked ONE name by ternary. In the legacy shape both
    //     values are populated, so it always chose `Current Plan` and a
    //     `**Plan:**` section line — which base did write — got nothing.
    //
    // `planWritten` is local, so nothing outside this arm can satisfy its guard.
    let planWritten = false;
    const writePlanField = (name: PlanFieldName, value: string | undefined): void => {
      if (!value) return;
      // Plain `Name:` line first. Title-Case LITERALS reach both the regex and
      // stateReplaceField (ADR-3408 §8.3(b)), and the replacement goes through a
      // replacer FUNCTION so a `$&` / `` $` `` / `$'` in the author's text is not
      // expanded into the document.
      if (name === 'Current Plan') {
        if (/^Current Plan:/m.test(sectionBody)) {
          sectionBody = sectionBody.replace(/^Current Plan:.*$/m, () => `Current Plan: ${value}`);
          planWritten = true;
          return;
        }
        const replaced = stateReplaceField(sectionBody, 'Current Plan', value);
        if (replaced !== null) { sectionBody = replaced; planWritten = true; }
        return;
      }
      if (/^Plan:/m.test(sectionBody)) {
        sectionBody = sectionBody.replace(/^Plan:.*$/m, () => `Plan: ${value}`);
        planWritten = true;
        return;
      }
      const replaced = stateReplaceField(sectionBody, 'Plan', value);
      if (replaced !== null) { sectionBody = replaced; planWritten = true; }
    };
    writePlanField('Current Plan', fields.currentPlan);
    writePlanField('Plan', fields.plan);
    if (planWritten) mutated = true;
  }

  if (!mutated) return content;
  const restored = fenceMask.restore(sectionBody);
  if (restored === null) return content;
  return content.slice(0, span.start) + restored + content.slice(span.end);
}

// ----------------------------------------------------------------------------
// advancePlan — intent implementation (Phase 2)
// ----------------------------------------------------------------------------

/** Which lines of a document, by index, make up one place in it. */
type LineSet = (line: number) => boolean;

/** The lines of `set` that hold `field`: the one the field reader reads and the one the writer takes. */
function fieldLines(lines: string[], set: LineSet, field: string): number[] {
  const view = lines.map((line, i) => (set(i) ? line : '')).join('\n');
  const found = [stateFieldRead(view, field)?.at, stateFieldWriteTarget(view, field)?.at]
    .flatMap((at) => (at === undefined ? [] : [view.slice(0, at).split('\n').length - 1]));
  return [...new Set(found)];
}

/**
 * Apply an `advancePlan` transition to STATE.md content.
 *
 * The plan position and the total come from the plan files (`disk`), never from
 * a count in STATE.md. The document supplies the spelling of each position line
 * and the position it claimed, which the result names beside the new one.
 * Fields are read and written above the first level-2 heading and inside
 * `## Current Position`. For `Current Plan` with its total, `Status` and `Last
 * Activity`, the line the shared field reader takes is written too when it
 * stands above the section or neither of those answers for the field; `Plan`
 * never elsewhere. With no section, the whole body. `Status` is written only
 * over a template value. `data.places` lists every line written, for the write's
 * verification; `data.answered` what the command says per frontmatter key.
 */
function advancePlanCore(
  content: string,
  disk: AdvancePlanDisk | undefined,
  deps: StateTransitionDeps,
): StateTransitionResult {
  const today = deps.clock.localToday();

  // #1255: body-field replacements operate on body only (frontmatter stripped),
  // not on the full content. The YAML `status:` key matches `^Status:\s*`
  // before the body field if full content is passed (codex Phase 2 review:
  // HIGH blocking finding — same pattern beginPhaseCore already handles).
  const { body, reassemble } = beginFrontmatterReassembly(content, deps.sourcePath);

  // #3807: refuse a Current Position section carrying more than one `Phase:`
  // entry BEFORE mutating: in a wave-log style section (one entry per
  // completed wave) the FIRST entry is not the one the caller means. Scoped via the
  // #2956 canonical locator (stateCurrentPositionSlice — H2 or H3 heading,
  // the same one cmdStateAdvancePlan's own milestone read uses); NO whole-body
  // fallback — a legacy-format document with unrelated `Phase:` history lines
  // elsewhere has no section to disambiguate and must keep its current
  // behavior rather than be falsely refused.
  const positionScope = stateCurrentPositionSlice(body);
  if (positionScope !== null) {
    const phaseCandidates = (positionScope.match(/^Phase:.*$/gm) || []);
    if (phaseCandidates.length > 1) {
      return {
        content,
        updated: [],
        data: {
          error: true,
          reason: 'ambiguous_position_phase',
          phase_candidates: phaseCandidates.map((l) => l.trim()),
        },
      };
    }
  }

  // With a Current Position section, the text above the first level-2 heading and the section are
  // HOME, which is read first. With no section the whole body is one place.
  const section = stateCurrentPositionSection(body);
  const lines = body.split('\n');
  const offsets: number[] = [];
  lines.reduce((at, line) => (offsets.push(at), at + line.length + 1), 0);
  const between = (from: number, to: number): LineSet => (i) => offsets[i] >= from && offsets[i] < to;
  const inSection: LineSet = section === null ? () => false : between(section.bodyStart, section.bodyEnd);
  const above: LineSet = section === null ? () => true : between(0, Math.min(
    section.bodyStart,
    tokenizeHeadings(body).find((h) => h.level === 2)?.offset ?? body.length,
  ));
  const home = section === null ? [above] : [above, inSection];
  const homeLines = (field: string): number[] => home.flatMap((set) => fieldLines(lines, set, field));
  // The line the shared field reader takes from the whole body.
  const readerLine = (field: string): number | null => {
    const at = stateFieldRead(body, field)?.at;
    return at === undefined ? null : body.slice(0, at).split('\n').length - 1;
  };
  // Written: HOME's lines, and the reader's line when it stands above the section or HOME does not
  // answer for the field.
  const written = (field: string, answers = homeLines(field).length > 0): LineSet[] => {
    const read = readerLine(field);
    return section !== null && read !== null && (offsets[read] < section.bodyStart || !answers)
      ? [...home, (i) => i === read] : home;
  };
  const textOf = (set: LineSet): string => lines.filter((_, i) => set(i)).join('\n');
  const homeText = home.map(textOf).join('\n');
  // A HOME with a line for the current number answers for it, readable or not.
  const ownsNumber = ['Plan', 'Current Plan'].some((field) => homeLines(field).length > 0);
  const recorded = planNumbers(readPlanLines(ownsNumber ? homeText : body, homeText, body));
  if (recorded.current === null || recorded.total === null) {
    // #6168: a refusal returns the INPUT document, not `reassemble(body)`.
    // The rebuild re-serializes the frontmatter (re-quoting scalars), so the
    // no-op guard (`modified === content`) did not fire and the sync step then
    // added its fields and wrote the refusal to disk.
    // Only refusals must be no-ops; the begin, complete and planned phase cores are not refusals and
    // rebuild on purpose (see the comment at each of their returns).
    return { content, updated: [], data: { error: true } };
  }
  if (disk === undefined) {
    throw new Error('advancePlan: no plan position was handed in; it comes from the plan files, never from STATE.md');
  }
  if (disk.state === 'declined') return { content, updated: [], data: { advanced: false, ...disk.data } };

  // What the document claimed: the Current Position line, else the first spelling.
  const stated = section === null ? null : planNumbers(readPlanLines(textOf(inSection)));
  const previous = stated?.current ?? recorded.current;
  // A total found only elsewhere, beside a number HOME holds, makes the position readable and claims nothing.
  const foreignTotal = ownsNumber && planNumbers(readPlanLines(homeText)).total === null;
  const previousTotal = stated?.total ?? (foreignTotal ? null : recorded.total);
  // With every plan retired the files count none, and the position lines stay.
  const counted = disk.total > 0;
  const current = counted ? disk.ordinal : previous;
  const total = counted ? disk.total : previousTotal ?? recorded.total;
  const claimsLast = previousTotal !== null && previous >= previousTotal;

  const places: Array<{ field: string; value: string }> = [];
  // The body lines the command names in `updated`: a `Plan` line of the section is named by
  // `Current Position` alone.
  const named = new Set<string>();
  let sectionWritten = false;
  // `next` judges the value of the very line it changes. `rule` is what the caller's field allows:
  // an empty line filled, and a section line left for `Current Position` to name.
  const write = (
    sets: LineSet[],
    field: string,
    next: (raw: string) => string | null,
    rule: { fillsEmpty?: boolean; sectionNamesIt?: boolean } = {},
  ): void => {
    for (const i of sets.flatMap((set) => fieldLines(lines, set, field))) {
      const raw = stateReplacedFieldValue(lines[i], field);
      const value = raw === null || (raw === '' && !rule.fillsEmpty) ? null : next(raw);
      if (value === null || value === raw) continue;
      const replaced = stateReplaceField(lines[i], field, value);
      if (replaced === null || replaced === lines[i]) continue;
      lines[i] = replaced;
      places.push({ field, value });
      if (inSection(i)) sectionWritten = true;
      if (!(rule.sectionNamesIt && inSection(i))) named.add(field);
    }
  };

  if (counted) {
    const position = (raw: string): string | null => renumberedPlan(raw, current, total);
    write(written('Current Plan', ownsNumber), 'Current Plan', position);
    write(written('Total Plans in Phase', ownsNumber), 'Total Plans in Phase', (raw) => (PLAN_SHAPE_N.test(raw) ? raw.replace(/^\d+/, (own) => paddedAs(own, total)) : null));
    write(home, 'Plan', (raw) => (raw === '' ? `${current} of ${total}` : position(raw)), { fillsEmpty: true, sectionNamesIt: true });
  }
  const corrected = places.length > 0;

  // What the command says, per frontmatter key: the position, and each field's HOME lines, else the
  // reader's line.
  const answered = (): Array<{ key: string; values: string[] }> => {
    const said = (field: string): string[] => {
      const own = homeLines(field);
      const read = readerLine(field);
      return (own.length > 0 || read === null ? own : [read]).map((i) => stateReplacedFieldValue(lines[i], field) ?? '');
    };
    return [
      { key: 'current_plan', values: [String(current)] },
      { key: 'status', values: said('Status') },
      { key: 'last_activity', values: said('Last Activity') },
    ];
  };

  // #7392: the position stays on a plan that ran and ended blocked, and the text already says so.
  if (!claimsLast && !corrected && disk.state === 'position' && disk.planName !== null && disk.blocked.includes(disk.planName)) {
    return {
      content,
      updated: [],
      data: { advanced: false, reason: 'plan_blocked', phase_dir: disk.dir, outstanding_plans: [disk.planName], answered: answered() },
    };
  }

  // #7130: a finished plan means the phase is executing. #6168: unless a finished plan moved the
  // position forward, a `Status` that means executing or paused is left as written.
  const movedForward = !claimsLast && current > previous;
  const summarized = disk.total - disk.openPlans.length;
  const status = disk.state === 'all_done'
    ? 'Phase complete — ready for verification'
    : summarized > 0 ? 'In progress' : null;
  if (status !== null) {
    write(written('Status'), 'Status', (raw) => (
      (disk.state === 'position' && !movedForward && ['executing', 'paused'].includes(normalizeStateStatus(raw, null)))
        || !isStateTemplateDefault('Status', raw)
        ? null : status
    ), { fillsEmpty: true });
  }
  // The date moves with another line, and an empty one is filled. The reader and writer take either case of the label.
  write(written('Last Activity'), 'Last Activity', (raw) => (
    (places.length > 0 || raw === '') && isStateTemplateDefault('Last Activity', raw) ? today : null
  ), { fillsEmpty: true });

  const advanced = disk.state === 'position' && movedForward;
  let reason: string | null = null;
  if (disk.state === 'all_done') reason = 'last_plan';
  else if (claimsLast) reason = 'plans_outstanding';
  else if (!advanced) reason = corrected ? 'position_corrected' : 'position_unchanged';

  const sectionName = sectionWritten ? ['Current Position'] : [];

  return {
    content: places.length > 0 ? reassemble(lines.join('\n')) : content,
    updated: [...new Set(places.map((place) => place.field)), ...sectionName],
    data: {
      advanced,
      ...(reason === null ? {} : { reason }),
      previous_plan: previous,
      current_plan: current,
      total_plans: total,
      ...(previousTotal === null || previousTotal === total ? {} : { previous_total: previousTotal }),
      ...(disk.state === 'all_done' ? { status: 'ready_for_verification' } : {}),
      ...(reason === 'plans_outstanding' ? { phase_dir: disk.dir, outstanding_plans: disk.openPlans } : {}),
      places,
      answered: answered(),
      body_updated: [...named, ...sectionName],
    },
  };
}

// ----------------------------------------------------------------------------
// completePhase — intent implementation (Phase 3)
// ----------------------------------------------------------------------------

/** #4824: the next phase's disk facts, as classified by the Phase Status ladder. */
type NextPhaseDisk = {
  status: import('./phase-status.cjs').PhaseStatus;
  planCount: number;
  summaryCount: number;
};

/**
 * #4824: Status / Current Plan / Stopped-at wording for the phase a
 * completion hands off to. The historical `Ready to plan` is only true for a
 * phase with no plans; a phase that already has PLANs routes to execution,
 * and one whose plans all have SUMMARYs awaits verification — never back to
 * `/gsd-plan-phase`. Which phase is selected stays #4078's rule.
 */
function nextPhaseWording(disk: NextPhaseDisk | null): { status: string; currentPlan: string; stoppedAt: string } {
  switch (disk?.status) {
    case 'PLANNED':
      return { status: 'Ready to execute', currentPlan: 'Not started', stoppedAt: 'ready to execute' };
    case 'IN_PROGRESS':
      return { status: 'In progress', currentPlan: String(disk.summaryCount + 1), stoppedAt: 'ready to execute' };
    case 'EXECUTED':
    case 'NEEDS_REVIEW':
      return {
        status: 'Phase complete — ready for verification',
        currentPlan: String(disk.planCount),
        stoppedAt: 'ready to verify',
      };
    default:
      return { status: 'Ready to plan', currentPlan: 'Not started', stoppedAt: 'ready to plan' };
  }
}

/**
 * #5165: is STATE.md already positioned PAST phase `phaseNum`? True when its
 * current phase (frontmatter `current_phase`, else the body `Current Phase` /
 * `Phase` field's leading phase token) compares greater than `phaseNum`.
 * Re-completing a phase STATE has already moved past must not rewind the
 * position; the caller combines this with "the phase is already complete in
 * ROADMAP.md" so a first-time out-of-order completion (#2028) still
 * transitions. An unparseable or absent current phase is "not past".
 * #5676: under `milestone-prefixed` the id is the whole `M-NN` (`3-02`, not `3`); that read goes
 * through `parsePhaseFromProse` (the #5626 grammar owner), so the two cannot drift.
 */
export function isStatePastPhase(
  content: string, phaseNum: string | number, sourcePath?: string, convention?: string | null,
): boolean {
  const fm = extractFrontmatter(content, sourcePath) as Record<string, unknown>;
  const body = stripFrontmatter(content);
  const raw =
    stateFieldValue(fm, body, 'current_phase', 'Current Phase').value ||
    stateFieldValue(fm, body, null, 'Phase').value ||
    null;
  // `Phase 4` / `phase 4 of 9` name phase 4 as surely as `4 of 9` does.
  let id: string | null = null;
  if (raw !== null) {
    id = convention === 'milestone-prefixed'
      ? parsePhaseFromProse(raw, 'milestone-prefixed').phase
      : (/^\s*(?:phase\s+)?(\d+(?:\.\d+)*)/i.exec(raw)?.[1] ?? null);
  }
  if (id === null) return false;
  return comparePhaseNum(id, String(phaseNum)) > 0;
}

/**
 * Apply a `completePhase` transition to STATE.md content.
 *
 * Migrates the inline STATE.md transform that lived inside `cmdPhaseComplete`
 * (phase.cts) onto the substrate. Owns the field-classification-governed body
 * mutations: Current Phase (preserving the `of total` shape and phase name),
 * Current Phase Name, Status (`All phases complete` on the last phase, else
 * `Ready to plan` per ADR-2207 — or, #4824, the next phase's disk-derived
 * wording when it is already planned or executed), Current Plan (`Not started`
 * unless the next phase is in flight), Last Activity + Description,
 * and the Completed/Total Phases + Progress percent block (re-derived from the
 * roadmap via the injected `roadmapProvider`).
 *
 * The adapter (`cmdPhaseComplete`) retains two concerns that are NOT pure field
 * updates: `updatePerformanceMetricsSection` (a section table upsert) and
 * `syncStateFrontmatter` (the disk-scan post-sync). It also retains the
 * multi-file atomic transaction (`writePlanningFileSet`) that writes ROADMAP,
 * REQUIREMENTS, and STATE together — `readModifyWriteStateMd` is not used here
 * because STATE.md is committed atomically with the other two files.
 *
 * Behavior is byte-for-byte with the pre-migration `phase.cts:1671-1772` block
 * (verified by characterization tests in tests/state-transition.test.cjs).
 */
function completePhaseCore(
  content: string,
  intent: {
    kind: 'completePhase';
    phaseNum: string;
    nextPhaseNum: string | null;
    nextPhaseName: string | null;
    isLastPhase: boolean;
    planCount: number;
    summaryCount: number;
    nextPhaseDisk?: NextPhaseDisk | null;
    milestone?: string | null;
  },
  deps: StateTransitionDeps,
): StateTransitionResult {
  const updated: string[] = [];
  const today = deps.clock.localToday();
  const nextWording = nextPhaseWording(intent.isLastPhase ? null : intent.nextPhaseDisk ?? null);

  // #5165: the milestone the caller resolved (ROADMAP-bound identity first) wins;
  // else the milestone STATE asserts. It scopes the roadmap-derived counters
  // below to that milestone's Progress-table rows, the same milestone
  // `phase complete` scopes its frontmatter progress to.
  const currentMilestone = milestoneVersionOf(intent.milestone)
    ?? milestoneVersionOf((extractFrontmatter(content, deps.sourcePath) as Record<string, unknown>)['milestone']);

  // Consult the field-classification table for the frontmatter keys this
  // transition touches (same guard beginPhaseCore applies). A missing row is a
  // substrate defect — fail loudly rather than silently re-encoding policy.
  for (const fmKey of [
    'current_phase',
    'current_phase_name',
    'status',
    'current_plan',
    'last_activity',
    'last_activity_desc',
    'stopped_at',
    'progress',
  ]) {
    const cls = getFieldClassification(fmKey);
    if (cls === null) {
      throw new Error(
        `transitionCore completePhase: frontmatter key ${JSON.stringify(fmKey)} is not in FIELD_CLASSIFICATION; ` +
        `add a row per ADR-1769 §4 before touching it.`,
      );
    }
  }

  // #1255: body-field replacements operate on body only (frontmatter stripped),
  // so the YAML `status:` / `current_phase:` keys cannot shadow the body fields.
  const { body: initialBody, reassemble } = beginFrontmatterReassembly(content, deps.sourcePath);
  let body = initialBody;

  // Current Phase — preserve the existing `of <total>` shape and the phase name
  // in parens (mirrors phase.cts:1675-1697 byte-for-behaviour).
  const phaseValue = intent.nextPhaseNum || intent.phaseNum;
  const nextPhaseDisplayName = intent.nextPhaseName;
  const existingPhaseField =
    stateExtractField(body, 'Current Phase') || stateExtractField(body, 'Phase');
  let newPhaseValue = String(phaseValue);
  if (existingPhaseField) {
    const totalMatch = existingPhaseField.match(/of\s+(\d+)/);
    const nameMatch = existingPhaseField.match(/\(([^)]+)\)/);
    if (totalMatch) {
      const total = totalMatch[1];
      const nameStr = nextPhaseDisplayName
        ? ` (${nextPhaseDisplayName})`
        : nameMatch
          ? ` (${nameMatch[1]})`
          : '';
      newPhaseValue = `${phaseValue} of ${total}${nameStr}`;
    } else if (nextPhaseDisplayName) {
      newPhaseValue = `${phaseValue} — ${nextPhaseDisplayName}`;
    }
  }
  const phaseAfter = stateReplaceFieldWithFallback(body, 'Current Phase', 'Phase', newPhaseValue);
  if (phaseAfter !== body) {
    body = phaseAfter;
    updated.push('Current Phase');
  }

  // Current Phase Name — only written when a next-phase display name is known
  // (#1743/#1695: classified curated/preserve-when-unchanged, so an absent
  // name does NOT clear an existing curated value).
  if (nextPhaseDisplayName) {
    const after = stateReplaceField(body, 'Current Phase Name', nextPhaseDisplayName);
    if (after) {
      body = after;
      updated.push('Current Phase Name');
    }
  }

  // Status — `All phases complete` on the final phase (ADR-2207), otherwise
  // `Ready to plan`. Milestone termination (`<version> milestone complete`) is
  // owned solely by the milestone-close verb (milestoneCompleteCore).
  const statusValue = intent.isLastPhase ? 'All phases complete' : nextWording.status;
  const statusAfter = stateReplaceFieldWithFallback(body, 'Status', null, statusValue);
  if (statusAfter !== body) {
    body = statusAfter;
    updated.push('Status');
  }

  // Current Plan — reset for the next phase. #4823: when a Current Position
  // section exists (the canonical layout, #2956 locator), the reset is scoped
  // to it — the whole-body fallback 'Plan' run matched any hard-wrapped prose
  // line starting with `plan:` anywhere in the document and rewrote it to
  // 'Not started', silently destroying narrative. Legacy sectionless layouts
  // (fields at top level, no section) keep the whole-body behavior unchanged:
  // there is no section to scope to, and their fields are the intended
  // targets.
  let planAfter;
  const positionScope = stateCurrentPositionSlice(body);
  if (positionScope !== null) {
    planAfter = withSection(
      body,
      (h) => (h.level === 2 || h.level === 3) && h.text.trim().toLowerCase() === 'current position',
      (sectionBody) => stateReplaceFieldWithFallback(sectionBody, 'Current Plan', 'Plan', nextWording.currentPlan),
      { levelBounded: true },
    );
  } else {
    planAfter = stateReplaceFieldWithFallback(body, 'Current Plan', 'Plan', nextWording.currentPlan);
  }
  if (planAfter !== body) {
    body = planAfter;
    updated.push('Current Plan');
  }

  // Last Activity — prefer the prose `Last activity:` line (date + narrative)
  // when present, else the bold `Last Activity:` date field.
  const lastActivityDescription = `Phase ${intent.phaseNum} complete${intent.nextPhaseNum ? `, transitioned to Phase ${intent.nextPhaseNum}` : ''}`;
  if (/^Last activity:/m.test(body)) {
    const after = stateReplaceField(body, 'Last activity', `${today} — ${lastActivityDescription}`);
    if (after) {
      body = after;
      updated.push('Last Activity');
    }
  } else {
    const after = stateReplaceField(body, 'Last Activity', today);
    if (after) {
      body = after;
      updated.push('Last Activity');
    }
  }

  const ladAfter = stateReplaceField(body, 'Last Activity Description', lastActivityDescription);
  if (ladAfter) {
    body = ladAfter;
    updated.push('Last Activity Description');
  }

  // Stopped At — #3374: write the continuity line this transition implies.
  // The frontmatter `stopped_at` is a projection of this body line
  // (source: 'body' in FIELD_CLASSIFICATION), and phase completion is exactly
  // the event the line describes — leaving it stale made the post-sync harvest
  // overwrite a fresher frontmatter value with pre-completion prose on every
  // completion (#3374), and left the workflow's later prose refresh as a
  // divergence source. Session-SCOPED replace (stateReplaceFieldInSession):
  // the harvest reads only the session section, so the write must target the
  // same scope — a whole-body replace let a decoy `**Stopped at:**` line in an
  // unrelated section absorb the refresh. Replace-only (no insertion): a
  // STATE.md with no session continuity line keeps its shape, and the
  // unchanged body source then lets the preservation delta keep an existing
  // frontmatter value. Last-phase wording reuses the ADR-2207 status phrase;
  // milestone termination wording stays owned by milestoneCompleteCore.
  const stoppedAtLine = intent.isLastPhase
    ? `Phase ${intent.phaseNum} complete — all phases complete`
    : `Phase ${intent.phaseNum} complete${intent.nextPhaseNum ? `, ${nextWording.stoppedAt} Phase ${intent.nextPhaseNum}` : ''}`;
  const stoppedAfter = stateReplaceFieldInSession(body, 'Stopped At', 'Stopped at', stoppedAtLine);
  if (stoppedAfter !== body) {
    body = stoppedAfter;
    updated.push('Stopped At');
  }

  // Progress block — re-derive completed/total phases from the roadmap when
  // available (milestone-wide source of truth), then recompute the percent.
  // Only runs when a Completed Phases field exists (the existing guard).
  const completedRaw = stateExtractField(body, 'Completed Phases');
  if (completedRaw !== null) {
    const recordedCompleted = parseInt(completedRaw, 10);
    let newCompleted = recordedCompleted;
    let derivedTotalPhases: number | null = null;
    const roadmapContent = deps.roadmapProvider ? deps.roadmapProvider() : null;
    if (roadmapContent) {
      const table = deriveProgressFromRoadmap(roadmapContent, currentMilestone, deps.phaseIdConvention);
      // #7455: a table without a Milestone column also holds shipped rows.
      const written = table.completedPhases === null ? null : countsToWrite(table.completedPhases, table.totalPhases, deps.phasesOnRecord);
      const derived = written ? { ...table, completedPhases: written.completed, totalPhases: written.total } : table;
      // #4901: completed counters only ratchet up, like the frontmatter twin
      // (applyAuthoritativeProgressSubkeys, completedOnlyRaise). A derivation
      // that lands BELOW the recorded counter read a narrower scope than the
      // counter spans (e.g. the first `## Progress` section of a multi-milestone
      // roadmap), so its total is just as suspect: keep the recorded counter and
      // fall back to the recorded Total Phases for the percent below.
      const derivedLowered = derived.completedPhases !== null
        && Number.isFinite(recordedCompleted)
        && derived.completedPhases < recordedCompleted;
      if (!derivedLowered) {
        if (derived.completedPhases !== null) newCompleted = derived.completedPhases;
        if (derived.totalPhases !== null) derivedTotalPhases = derived.totalPhases;
      }
    }
    // #7455: a phase the disk calls complete counts too, ROADMAP row or not.
    ({ completed: newCompleted, total: derivedTotalPhases } = raiseToRecord(newCompleted, derivedTotalPhases, deps.phasesOnRecord));
    // #7455: a raise never lifts the count above the total; a stored one stays.
    // The total is the one the body shows (this write does not change that line),
    // or the record's when it declares more. A shown total the recorded count
    // already reaches is stale and does not cap; the derived total does.
    const shownTotal = parseInt(stateExtractField(body, 'Total Phases') ?? '', 10);
    const writtenTotal = shownTotal > 0 && !(recordedCompleted >= shownTotal)
      ? Math.max(shownTotal, deps.phasesOnRecord?.total ?? 0)
      : derivedTotalPhases ?? 0;
    if (writtenTotal > 0 && newCompleted > writtenTotal) newCompleted = Math.max(recordedCompleted || 0, writtenTotal);
    // #3057 B9: only mark 'Completed Phases' updated when the text actually
    // changed. `stateReplaceField` returns the full (re-)substituted content
    // whenever the field pattern matches, REGARDLESS of whether newCompleted
    // differs from the value already in `body` — so a truthy-only check here
    // marked the field 'updated' even when the roadmap was unavailable and
    // newCompleted is just completedRaw parsed back to itself. That collapsed
    // "recomputed from roadmap" and "left as-is" into the same `updated`
    // signal. Comparing to `body` (the idiom every other field in this
    // function already uses) restores the distinction.
    const completedAfter = stateReplaceField(body, 'Completed Phases', String(newCompleted));
    if (completedAfter !== null && completedAfter !== body) {
      body = completedAfter;
      updated.push('Completed Phases');
    }

    const totalRaw = stateExtractField(body, 'Total Phases');
    const totalPhases = derivedTotalPhases || (totalRaw ? parseInt(totalRaw, 10) : null);
    if (totalPhases && totalPhases > 0) {
      const newPercent = clampPercent(newCompleted, totalPhases);
      // Same guard as 'Completed Phases' above, and for the same reason.
      const progAfter = stateReplaceField(body, 'Progress', `${newPercent}%`);
      if (progAfter !== null && progAfter !== body) {
        body = progAfter;
        updated.push('Progress');
      }
      // Inline `percent:` token (frontmatter / progress sub-block).
      body = body.replace(/(percent:\s*)\d+/, `$1${newPercent}`);
    }
  }

  // Deliberate (#6168): the rebuilt document is returned even when `updated` is empty, so a re-run
  // on non-canonical frontmatter still resyncs it. Returning the input here could drop an edit: the
  // inline `percent:` rewrite above is not listed in `updated`.
  return { content: reassemble(body), updated };
}

// ----------------------------------------------------------------------------
// plannedPhase — intent implementation (Phase 4)
// ----------------------------------------------------------------------------

/**
 * #7130: does the document say work on `phase` has begun? A Status of `Executing Phase <id>` alone decides, with
 * both ids compared as written (`3-01` is not `3-02`). Otherwise the Current Position `Phase:` line names the phase
 * and either the Status is an executing or verifying one, or the line still carries `begin-phase`'s `— EXECUTING`
 * marker and the `Plan:` line is past the first plan.
 */
function phaseWorkHasBegun(body: string, phase: string | number, read?: StatePhaseReadContext): boolean {
  const status = stateExtractField(body, 'Status')?.trim() ?? '';
  const executingId = /^Executing Phase\s+(\S+)/i.exec(status)?.[1];
  const planned = statePhaseId(phase, read, String(phase)) ?? String(phase);
  if (executingId !== undefined) return sameStatePhase(executingId, planned, read);
  const section = sliceCurrentPositionSection(body);
  const line = section === null ? undefined : /^Phase:[ \t]*([^\r\n]*)/im.exec(section)?.[1];
  if (section === null || line === undefined) return false;
  const id = statePhaseId(line, read, planned);
  if (id === null || !sameStatePhase(id, planned, read)) return false;
  const token = normalizeStateStatus(status, null);
  if (token === 'executing' || token === 'verifying') return true;
  const plan = stateExtractField(section, 'Plan') ?? stateExtractField(section, 'Current Plan') ?? '';
  return /—\s*EXECUTING\b/i.test(line) && parseInt(plan, 10) > 1;
}

/**
 * Apply a `plannedPhase` transition to STATE.md content.
 *
 * Migrates `cmdStatePlannedPhase` (state.cts) onto the substrate. Updates the
 * per-phase body fields after plan-phase runs: Status (template-aware — only
 * replaces handler-generated values, preserving executor-authored ones),
 * Total Plans in Phase, Last Activity (template-aware), Last Activity
 * Description, and the ## Current Position section — including its `Phase:`
 * line, which this transition owns (#3395: the line is the body source
 * `current_phase` re-derives from, so it must not survive stale from a
 * previous phase). The adapter wraps this in
 * `readModifyWriteStateMd({ resync: false })` so the milestone-wide progress.*
 * frontmatter is NOT re-derived from a half-planned disk snapshot (#500 RC1).
 *
 * Uses `mutateCurrentPositionForAdvance` (the inlined twin of state.cts's
 * `updateCurrentPositionFields`) so the Knuth template-default invariant
 * applies inside the Current Position section too.
 */
function plannedPhaseCore(
  content: string,
  intent: Extract<StateTransitionIntent, { kind: 'plannedPhase' }>,
  deps: StateTransitionDeps,
): StateTransitionResult {
  const updated: string[] = [];
  const today = deps.clock.localToday();

  for (const fmKey of ['status', 'last_activity', 'last_activity_desc']) {
    const cls = getFieldClassification(fmKey);
    if (cls === null) {
      throw new Error(
        `transitionCore plannedPhase: frontmatter key ${JSON.stringify(fmKey)} is not in FIELD_CLASSIFICATION; ` +
        `add a row per ADR-1769 §4 before touching it.`,
      );
    }
  }

  // #1255: body-field replacements operate on body only.
  const { existingFm, body: initialBody, reassemble } = beginFrontmatterReassembly(content, deps.sourcePath);
  let body = initialBody;

  // #6509: another phase is executing, so the planning record must not displace it. The executing phase's Phase /
  // Plan / Status lines, Total Plans in Phase and frontmatter stay as they are; the planned phase is recorded on an
  // `Also planned:` line and the kept phase is reported.
  const executing = executingPhaseOtherThan(body, intent.phaseNumber, deps.phaseRead);
  if (executing !== null) {
    const recorded = recordAlsoPlanned(body, intent.phaseNumber, intent.phaseName, intent.planCount, deps.phaseRead);
    return { content: reassemble(recorded), updated: recorded === body ? [] : ['Also planned'], data: { current_phase_kept: executing } };
  }

  // #5320: a bare pre-plan `Ready` is moved to `Ready to execute` here; nothing
  // else writes bare Ready, so it is local to this transition.
  const statusDefaults = [...(KNOWN_TEMPLATE_DEFAULTS['Status'] ?? []), 'Ready'];
  const lastActivityDefaults = KNOWN_TEMPLATE_DEFAULTS['Last Activity'];

  // Status — template-aware (preserve executor-authored values). #7130: re-planning a phase whose work has begun
  // must not record it as only planned. Read before any write below.
  const plannedStatus = phaseWorkHasBegun(body, intent.phaseNumber, deps.phaseRead) ? 'In progress' : 'Ready to execute';
  const statusAfter = stateReplaceFieldIfTemplate(body, 'Status', statusDefaults, plannedStatus);
  if (statusAfter !== null && statusAfter !== body) {
    body = statusAfter;
    updated.push('Status');
  }

  // The header spellings of the pointer move with the `Phase:` line.
  const numbered = stateReplaceField(body, 'Current Phase', String(intent.phaseNumber));
  if (numbered !== null && numbered !== body) {
    body = numbered;
    updated.push('Current Phase');
  }
  if (intent.phaseName !== null) {
    const named = stateReplaceField(body, 'Current Phase Name', intent.phaseName);
    if (named !== null && named !== body) {
      body = named;
      updated.push('Current Phase Name');
    }
  }

  // Total Plans in Phase — system-derived; always replaced when a count is given.
  let totalRecorded = false;
  if (intent.planCount !== null && intent.planCount !== undefined) {
    const result = stateReplaceField(body, 'Total Plans in Phase', String(intent.planCount));
    if (result) {
      body = result;
      totalRecorded = true;
      updated.push('Total Plans in Phase');
    }
  }

  // Last Activity — template-aware.
  const lastActivityAfter = stateReplaceFieldIfTemplate(body, 'Last Activity', lastActivityDefaults, today);
  if (lastActivityAfter !== null && lastActivityAfter !== body) {
    body = lastActivityAfter;
    updated.push('Last Activity');
  }

  // Last Activity Description.
  const ladResult = stateReplaceField(
    body,
    'Last Activity Description',
    `Phase ${intent.phaseNumber} ${PHASE_ACTIVITY.planned} — ${intent.planCount || '?'} plans ready`,
  );
  if (ladResult) {
    body = ladResult;
    updated.push('Last Activity Description');
  }

  // ## Current Position section — Phase + Status + Last activity.
  // #3395: plannedPhaseCore owns the `Phase:` line for the same reason
  // beginPhaseCore/completePhaseCore do — it is the body source the frontmatter
  // resync and `state json` re-derive `current_phase` from. Before, a stale
  // line from a previous phase survived this transition and every
  // body-derived consumer kept reading it (the write path was already
  // protected by the #3258 preserve-when-unchanged row; the source itself was
  // never refreshed). The label mirrors beginPhaseCore's `N (Name) — EXECUTING`
  // convention with this transition's status vocabulary ("Ready to execute").
  // Phase is system-derived, always replaced (Knuth invariant does not apply);
  // Status / Last activity stay template-aware.
  const beforePos = body;
  const posSection = sliceCurrentPositionSection(beforePos);
  // #5320: `Plan: A of B in current phase` template shape; advance-plan parses
  // `N of M` from either spelling (#3784 hybrid for `Current Plan:`). A replan
  // keeps the recorded leading N and moves only M; anything else starts at 0.
  // The recorded N carries over only for the SAME phase (`Phase:` or `Current Phase:` leading token).
  // The recorded phase comes from `recordedPhaseField`, the owner `resolveCurrentPhaseId` also calls.
  const own = statePhaseId(intent.phaseNumber, deps.phaseRead, String(intent.phaseNumber)) ?? String(intent.phaseNumber);
  const recordedPhase = statePhaseId(recordedPhaseField(existingFm, initialBody, sliceCurrentPositionSection(initialBody)).value, deps.phaseRead, own);
  const samePhase = recordedPhase !== null && sameStatePhase(recordedPhase, own, deps.phaseRead);
  // #5320: read and write the plan lines in `## Current Position` (the whole body without one); a refusal writes nothing.
  const planScope = posSection ?? beforePos;
  const planned: ReturnType<typeof planLinesForPlanned> = intent.planCount == null || totalRecorded ? {} : planLinesForPlanned(planScope, intent.planCount, samePhase);
  if (planned.error) return { content, updated: [], data: { refused: planned.error } };
  // The label carries the name the caller settled for this phase number, or none.
  body = mutateCurrentPositionForAdvance(
    body,
    {
      phase: `${intent.phaseNumber}${intent.phaseName ? ` (${intent.phaseName})` : ''} — READY TO EXECUTE`,
      status: plannedStatus,
      lastActivity: `${today} — Phase ${intent.phaseNumber} ${PHASE_ACTIVITY.planned}`,
      plan: planned.plan,
      currentPlan: planned.currentPlan,
    },
    statusDefaults,
    lastActivityDefaults,
  );
  // The section writer needs a section; a sectionless document holds its plan lines at top level.
  if (posSection === null) {
    if (planned.plan !== undefined) body = stateReplaceField(body, 'Plan', planned.plan) ?? body;
    if (planned.currentPlan !== undefined) body = stateReplaceField(body, 'Current Plan', planned.currentPlan) ?? body;
  }
  if (body !== beforePos) updated.push('Current Position');
  const planScopeAfter = sliceCurrentPositionSection(body) ?? body;
  if (stateExtractField(planScopeAfter, 'Plan') !== stateExtractField(planScope, 'Plan')) updated.push('Plan');
  if (stateExtractField(planScopeAfter, 'Current Plan') !== stateExtractField(planScope, 'Current Plan')) updated.push('Current Plan');

  // #4314: `planCount` is one phase's count, so it never goes into the project-wide
  // `progress.total_plans`; the disk scan owns that key.

  // Deliberate (#6168): the rebuilt document is returned even when `updated` is empty, so a re-run
  // on non-canonical frontmatter still resyncs it.
  return { content: reassemble(body), updated };
}

// ----------------------------------------------------------------------------
// milestoneSwitch — intent implementation (Phase 4)
// ----------------------------------------------------------------------------

// #6174: the milestone-switch and milestone-complete resets both replace the
// whole `## Current Position` body with the four template lines. Anything else
// an operator kept in that section (`Blocked on:`, `Carry-over:`, ...) used to
// be deleted silently. These two helpers are the ONE shared treatment of those
// lines, so the two intents cannot diverge: collect every line the reset does
// not rewrite before it runs, then re-home it under `## Accumulated Context`.

/**
 * The labels the reset itself rewrites in `## Current Position`, lower-cased:
 * the four template lines (`Phase`, `Plan`, `Status`, `Last activity`) and the
 * template's `Progress`. The first line outside a fence reading as one of these
 * is replaced by the reset; nothing else is dropped.
 */
const CURRENT_POSITION_RESET_LABELS: readonly string[] = ['phase', 'plan', 'status', 'last activity', 'progress'];

/**
 * Every label the frontmatter sync may read from the body, lower-cased: each
 * body label `STATE_FIELD_SCHEMA` declares as a frontmatter source, the labels
 * `buildStateFrontmatter` (src/state.cts) reads with `stateExtractField`
 * outside the schema (`Total Phases`, `Total Plans in Phase`, `Progress`) and
 * the template's `Phase` and `Plan`. A moved line reading as one of these is
 * written as a list item so the sync cannot read an old-milestone value back.
 */
const BODY_FIELD_LABELS: readonly string[] = [...new Set([
  ...Object.values(STATE_FIELD_SCHEMA).flatMap((row) => row.bodySource ?? []),
  'Total Phases', 'Total Plans in Phase', 'Progress', 'Phase', 'Plan',
].map((label) => label.toLowerCase()))];

/** The label of `labels` that `line` reads as (as `stateExtractField` reads it), or null. */
function labelOf(line: string, labels: readonly string[]): string | null {
  for (const label of labels) {
    if (stateExtractField(line, label) !== null) return label;
  }
  return null;
}

/**
 * How many indented lines directly below `lines[i]` wrap its value. Only an
 * indented line that is neither a list item nor itself a `label:`, `**label:**`
 * or table row counts: an unindented line below a field, and an indented one
 * that reads as a field or row of its own, is operator content, and treating it
 * as the field's continuation would delete it.
 */
function wrappedValueLines(lines: readonly string[], inFence: readonly boolean[], i: number): number {
  let n = 0;
  while (
    i + 1 + n < lines.length && !inFence[i + 1 + n] &&
    /^[ \t]+\S/.test(lines[i + 1 + n]) && !/^[ \t]*(?:[-*+]|\d+[.)])\s/.test(lines[i + 1 + n]) &&
    !/^[ \t]+(?:\*\*[^*\n]+:\*\*|[A-Za-z][\w /-]{0,40}:(?:\s|$)|\|)/.test(lines[i + 1 + n])
  ) n++;
  return n;
}

/**
 * Collect the lines of `## Current Position` the reset does not rewrite, in
 * order. `reported` holds each as the operator wrote it (the JSON result);
 * `written` holds what goes under `## Accumulated Context`: a line that still
 * reads as a field (the sync reads labels body-wide) becomes a list item
 * (`- Status: ...`) so an old-milestone value cannot return. The first line
 * outside a fence reading as each reset label is replaced by the reset and
 * dropped with the indented lines that wrap its value; a later one is operator
 * content. Blank lines outside a fence are layout; a fenced block moves whole,
 * and an unclosed one gets a closing delimiter. A line ends at `\n`, `\r\n`, a
 * lone `\r`, U+2028 or U+2029, the terminators `stateExtractField` reads a line
 * start after, so a field cannot hide mid-line. Both lists are empty when the
 * section is absent.
 */
function collectNonTemplateCurrentPositionLines(body: string): { reported: string[]; written: string[] } {
  const none = { reported: [], written: [] };
  const hs = tokenizeHeadings(body);
  const posIdx = hs.findIndex((h) => h.level === 2 && /^current\s+position$/i.test(h.text));
  if (posIdx === -1) return none;
  const h = hs[posIdx];
  const headingLine = body.split('\n')[h.line - 1];
  const sectionStart = h.offset + headingLine.length + 1;
  let sectionEnd = body.length;
  for (let j = posIdx + 1; j < hs.length; j++) {
    if (STOP_H2_PLUS(hs[j].level)) { sectionEnd = hs[j].offset - 1; break; }
  }
  if (sectionStart >= sectionEnd) return none;

  const lines = body.slice(sectionStart, sectionEnd).split(/\r\n|[\n\r\u2028\u2029]/);
  const inFence = new Array<boolean>(lines.length).fill(false);
  let unclosedFence = '';
  for (const block of scanFencedBlocks(lines)) {
    const last = block.closeLineIdx === -1 ? lines.length - 1 : block.closeLineIdx;
    for (let i = block.openLineIdx; i <= last; i++) inFence[i] = true;
    if (block.closeLineIdx === -1) unclosedFence = block.char.repeat(block.len);
  }
  const seen = new Set<string>();
  const reported: string[] = [];
  const written: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence[i]) {
      if (line.trim() === '') continue;
      const resetLabel = labelOf(line, CURRENT_POSITION_RESET_LABELS);
      if (resetLabel !== null && !seen.has(resetLabel)) {
        seen.add(resetLabel);
        i += wrappedValueLines(lines, inFence, i);
        continue;
      }
    }
    reported.push(line);
    written.push(labelOf(line, BODY_FIELD_LABELS) === null ? line : `- ${line}`);
  }
  if (unclosedFence !== '') {
    // Blank lines at the end of the section belong to the layout, not the block.
    while (reported.length > 0 && reported[reported.length - 1].trim() === '') { reported.pop(); written.pop(); }
    reported.push(unclosedFence);
    written.push(unclosedFence);
  }
  return { reported, written };
}

/**
 * Insert `lines` directly under the `## Accumulated Context` heading, or
 * append a new `## Accumulated Context` section when the document has none.
 * Every existing byte is kept: the moved lines and the newlines around them
 * are only added. One blank line separates the heading from the moved lines,
 * and one more separates them from the section's existing content when that
 * content does not already start with a blank line. Added line endings follow
 * the document (CRLF when it contains CRLF). No-op for an empty list, so a
 * transition with nothing to move is unchanged.
 */
function placeUnderAccumulatedContext(body: string, lines: string[]): string {
  if (lines.length === 0) return body;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const block = lines.map((l) => l + eol).join('');
  const hs = tokenizeHeadings(body);
  const idx = hs.findIndex((h) => h.level === 2 && /^accumulated\s+context\b/i.test(h.text));
  if (idx === -1) {
    const lead = body.endsWith('\n') ? eol : eol + eol;
    return `${body}${lead}## Accumulated Context${eol}${eol}${block}`;
  }
  const h = hs[idx];
  const headingEnd = h.offset + body.split('\n')[h.line - 1].length + 1;
  if (headingEnd > body.length) return `${body}${eol}${eol}${block}`;
  const rest = body.slice(headingEnd);
  const gap = rest === '' || /^\r?\n/.test(rest) ? '' : eol;
  return `${body.slice(0, headingEnd)}${eol}${block}${gap}${rest}`;
}

/**
 * Apply a `milestoneSwitch` transition to STATE.md content.
 *
 * Migrates `cmdStateMilestoneSwitch` (state.cts) onto the substrate. Resets
 * STATE.md for a new milestone cycle: rewrites the frontmatter (milestone,
 * milestone_name, status='planning', last_updated, last_activity, and the
 * progress block zeroed) and rewrites the ## Current Position body to the
 * "defining requirements" starting state. `gsd_state_version` is preserved.
 * Body content OUTSIDE Current Position (e.g. Accumulated Context) is
 * preserved.
 *
 * This is a destructive reset intent: it intentionally overwrites the curated
 * `progress` (preserve-always) / `current_phase_name` (preserve-when-unchanged)
 * fields because a new milestone starts from zero. That is the intent's
 * contract, not a violation of the field-classification table — the table
 * governs the steady-state RMW transitions; a milestone boundary is an
 * explicit reset.
 *
 * The adapter wraps this in `acquireStateLock` + `platformWriteSync` (NOT
 * `readModifyWriteStateMd`) because milestoneSwitch rebuilds frontmatter
 * directly and must not run the steady-state `syncStateFrontmatter` post-sync.
 */
function milestoneSwitchCore(
  content: string,
  intent: { kind: 'milestoneSwitch'; version: string; name: string },
  deps: StateTransitionDeps,
): StateTransitionResult {
  const today = deps.clock.localToday();
  const updated: string[] = [
    'milestone',
    'milestone_name',
    'status',
    'last_updated',
    'last_activity',
    'progress',
    'Current Position',
  ];

  const existingFm = extractFrontmatter(content, deps.sourcePath) as Record<string, unknown>;
  const body = stripFrontmatter(content);
  const resolvedName = (intent.name && intent.name.trim()) || 'milestone';

  // ## Current Position reset body (mirrors state.cts:2371-2375).
  const resetPositionBody =
    `\nPhase: Not started (defining requirements)\n` +
    `Plan: —\n` +
    `Status: Defining requirements\n` +
    `Last activity: ${today} — Milestone ${intent.version} started\n\n`;

  // #6174: operator lines in the section the reset is about to replace.
  const moved = collectNonTemplateCurrentPositionLines(body);

  let newBody: string;
  const hs = tokenizeHeadings(body);
  const posIdx = hs.findIndex((h) => h.level === 2 && /^current\s+position$/i.test(h.text));
  if (posIdx !== -1) {
    const h = hs[posIdx];
    const lines = body.split('\n');
    const hl = lines[h.line - 1];
    const bodyStart = h.offset + hl.length + 1;
    let bodyEnd = body.length;
    for (let j = posIdx + 1; j < hs.length; j++) {
      if (STOP_H2_PLUS(hs[j].level)) {
        bodyEnd = hs[j].offset - 1;
        break;
      }
    }
    newBody = body.slice(0, bodyStart) + resetPositionBody + body.slice(bodyEnd);
  } else {
    const preface = body.trim().length > 0 ? body : '# Project State\n';
    newBody = `${preface.trimEnd()}\n\n## Current Position\n${resetPositionBody}`;
  }

  if (moved.written.length > 0) {
    newBody = placeUnderAccumulatedContext(newBody, moved.written);
    updated.push('Accumulated Context');
  }

  // Rebuilt frontmatter — curated fields are intentionally reset (milestone
  // boundary). gsd_state_version is preserved, and so is every key
  // FIELD_CLASSIFICATION does not know (#6174: a custom `team_owner`); the
  // classified curated keys are still dropped, as before.
  const fm: Record<string, unknown> = {
    gsd_state_version: existingFm['gsd_state_version'] || '1.0',
    milestone: intent.version,
    milestone_name: resolvedName,
    status: 'planning',
    last_updated: deps.clock.nowIso(),
    last_activity: today,
    progress: {
      total_phases: 0,
      completed_phases: 0,
      total_plans: 0,
      completed_plans: 0,
      percent: 0,
    },
  };
  for (const [key, value] of Object.entries(existingFm)) {
    if (!Object.prototype.hasOwnProperty.call(fm, key) && getFieldClassification(key) === null) {
      // defineProperty, not `fm[key] =`: a `__proto__` key must be data, not a prototype swap.
      Object.defineProperty(fm, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  // Splice, not rebuild: a key the switch carries keeps its original lines
  // byte for byte, so its full-line and inline comments survive (#6174), and
  // only the reset keys are regenerated. When the splice refuses (a block it
  // cannot match key for key), rebuild as before, carrying the full-line
  // comments of the kept keys over to the fresh object. An unparseable block
  // is not rebuilt: that refusal propagates and STATE.md stays as it was.
  let fmBlock: string;
  try {
    const spliced = spliceFrontmatter(content, fm as unknown as Frontmatter);
    fmBlock = frontmatterBlock(spliced)?.block ?? `---\n${reconstructFrontmatter(fm as unknown as Frontmatter)}\n---`;
  } catch (err) {
    if (!isFrontmatterWriteRefusal(err) || err.code === 'FRONTMATTER_UNPARSEABLE') throw err;
    propagateCommentChannel(existingFm as unknown as Frontmatter, fm as unknown as Frontmatter);
    fmBlock = `---\n${reconstructFrontmatter(fm as unknown as Frontmatter)}\n---`;
  }
  // One line ending across the seam: the document's, for the block and the gap alike.
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const assembled = `${fmBlock.replace(/\r?\n/g, eol)}${eol}${eol}${newBody.replace(/^\n+/, '')}`;
  return moved.reported.length > 0
    ? { content: assembled, updated, data: { moved_current_position_lines: moved.reported } }
    : { content: assembled, updated };
}

// ----------------------------------------------------------------------------
// milestoneComplete — intent implementation (Phase 5)
// ----------------------------------------------------------------------------

/**
 * Replace a section's ENTIRE body with `newBody`, discarding whatever was
 * there — the "wholesale reset" write pattern used by milestoneComplete's
 * closure write (## Current Position / ## Operator Next Steps). Retires the
 * fence-blind raw regex `(##\s*<heading>\s*\n)([\s\S]*?)(?=\n##|$)`, which a
 * literal `##` inside a fenced code block in the section body could fool into
 * stopping early (the #2130/#2067/#2080 truncation class) — heading location
 * here goes through `tokenizeHeadings`, which is fence-aware.
 *
 * Byte-parity note: the retired regex's greedy `\s*` (before its mandatory
 * `\n`) swallowed any blank line(s) immediately after the heading into the
 * discarded match, and its non-greedy body match always left exactly ONE
 * newline unconsumed before the next heading (or EOF), regardless of how many
 * blank lines originally separated the section from what followed. Both
 * edges are reproduced explicitly (rather than delegated to `collectSection`'s
 * `trimEnd()`-based body, which trims a *different* amount and would drift
 * the surrounding blank-line count) so `newBody`'s own leading/trailing
 * formatting is exactly what appears in the output.
 *
 * Returns `null` when no heading matches `headingPredicate` (mirrors the
 * retired regex's `pattern.test(body)` miss) — callers fall back to their own
 * append-a-new-section path.
 */
function resetSectionVerbatim(
  content: string,
  headingPredicate: (heading: HeadingToken) => boolean,
  newBody: string,
): string | null {
  const headings = tokenizeHeadings(content);
  const idx = headings.findIndex(headingPredicate);
  if (idx === -1) return null;

  const target = headings[idx];
  const lines = content.split('\n');
  const headingLineEnd = target.offset + lines[target.line - 1].length + 1;

  // Swallow blank line(s) immediately after the heading (mirrors the retired
  // regex's greedy `\s*` folding them into the discarded match).
  //
  // F7 (#2245 review, nit): recognise a CRLF blank line (`\r\n`), not only a
  // bare LF — a lone `content[bodyStart] === '\n'` check never advances past
  // a `\r` byte, so on a CRLF STATE.md the blank line right after the
  // heading fell into the DISCARDED [bodyStart, bodyEnd) span instead of the
  // KEPT prefix, silently dropping one blank line (contradicting this
  // function's own byte-parity docstring).
  let bodyStart = headingLineEnd;
  while (bodyStart < content.length) {
    if (content[bodyStart] === '\n') { bodyStart += 1; continue; }
    if (content[bodyStart] === '\r' && content[bodyStart + 1] === '\n') { bodyStart += 2; continue; }
    break;
  }

  // Stop at the next heading of level >= 2 (mirrors the retired regex's
  // literal `##` lookahead, which matches any ATX heading two-or-more levels
  // deep); leave exactly one newline unconsumed before it, or run to EOF.
  let bodyEnd = content.length;
  for (let j = idx + 1; j < headings.length; j++) {
    if (STOP_H2_PLUS(headings[j].level)) { bodyEnd = headings[j].offset - 1; break; }
  }

  return content.slice(0, bodyStart) + newBody + content.slice(bodyEnd);
}

/**
 * Apply a `milestoneComplete` transition to STATE.md content.
 *
 * Migrates the STATE.md write path inside `cmdMilestoneComplete` (milestone.cts)
 * onto the substrate. Owns the closure write: Status (`<version> milestone
 * complete`), Last Activity, Last Activity Description, a ## Current Position
 * reset to the "Awaiting next milestone" state, and a ## Operator Next Steps
 * reset pointing at the next-milestone command.
 *
 * The adapter (`cmdMilestoneComplete`) retains `writeStateMd` (the writer that
 * owns the lock + steady-state syncStateFrontmatter post-sync) and resolves the
 * runtime-specific next-milestone slash command, injecting it via
 * `intent.nextMilestoneCommand` so the core stays pure.
 *
 * Behavior is byte-for-byte with the pre-migration milestone.cts:314-353 block.
 */
function milestoneCompleteCore(
  content: string,
  intent: { kind: 'milestoneComplete'; version: string; nextMilestoneCommand: string },
  deps: StateTransitionDeps,
): StateTransitionResult {
  const updated: string[] = [];
  const today = deps.clock.localToday();
  const version = intent.version;

  for (const fmKey of ['status', 'last_activity', 'last_activity_desc']) {
    const cls = getFieldClassification(fmKey);
    if (cls === null) {
      throw new Error(
        `transitionCore milestoneComplete: frontmatter key ${JSON.stringify(fmKey)} is not in FIELD_CLASSIFICATION; ` +
        `add a row per ADR-1769 §4 before touching it.`,
      );
    }
  }

  // #1255: body-field replacements operate on body only.
  const { body: initialBody, reassemble } = beginFrontmatterReassembly(content, deps.sourcePath);
  let body = initialBody;

  // #6174: operator lines in the section the reset is about to replace, read
  // BEFORE the field replacements below: their first-match `Status:` /
  // `Last activity:` rewrite is not fence-aware, so a fenced example above the
  // live line would be the one edited, and the two intents would move
  // different text for the same input.
  const moved = collectNonTemplateCurrentPositionLines(body);

  // Status — `<version> milestone complete`.
  const statusAfter = stateReplaceFieldWithFallback(body, 'Status', null, `${version} milestone complete`);
  if (statusAfter !== body) {
    body = statusAfter;
    updated.push('Status');
  }

  // Last Activity.
  const lastActivityAfter = stateReplaceFieldWithFallback(body, 'Last Activity', 'Last activity', today);
  if (lastActivityAfter !== body) {
    body = lastActivityAfter;
    updated.push('Last Activity');
  }

  // Last Activity Description.
  const ladAfter = stateReplaceFieldWithFallback(
    body,
    'Last Activity Description',
    null,
    `${version} milestone completed and archived`,
  );
  if (ladAfter !== body) {
    body = ladAfter;
    updated.push('Last Activity Description');
  }

  // ## Current Position reset — stop resume/progress flows pointing at closed
  // execution instructions.
  const closedPositionBody =
    `\nPhase: Milestone ${version} complete\n` +
    `Plan: —\n` +
    `Status: Awaiting next milestone\n` +
    `Last activity: ${today} — Milestone ${version} completed and archived\n\n`;
  const positionReset = resetSectionVerbatim(
    body,
    (h) => h.level === 2 && /^current\s+position$/i.test(h.text),
    closedPositionBody,
  );
  if (positionReset !== null) {
    body = positionReset;
  } else {
    body = `${body.trimEnd()}\n\n## Current Position\n${closedPositionBody}`;
  }
  updated.push('Current Position');
  if (moved.written.length > 0) {
    body = placeUnderAccumulatedContext(body, moved.written);
    updated.push('Accumulated Context');
  }

  // ## Operator Next Steps — normalize stale tails that can persist after close.
  const operatorReset = resetSectionVerbatim(
    body,
    (h) => h.level === 2 && /^operator\s+next\s+steps$/i.test(h.text),
    `\n- Start the next milestone with ${intent.nextMilestoneCommand}\n\n`,
  );
  if (operatorReset !== null) {
    body = operatorReset;
  } else {
    body = `${body.trimEnd()}\n\n## Operator Next Steps\n\n- Start the next milestone with ${intent.nextMilestoneCommand}\n`;
  }
  updated.push('Operator Next Steps');

  return moved.reported.length > 0
    ? { content: reassemble(body), updated, data: { moved_current_position_lines: moved.reported } }
    : { content: reassemble(body), updated };
}

/**
 * The value on the very line `stateReplaceField` would rewrite, or null when it
 * would rewrite nothing. Found by replacing it with a marker, so the read cannot
 * pick a different line than the write (#6922).
 */
export function stateReplacedFieldValue(content: string, field: string): string | null {
  // Frontmatter is never the line written, so it is never the line read.
  const body = stripFrontmatter(content);
  const probe = stateReplaceField(body, field, '\u0000');
  if (probe === null) return null;
  let start = 0;
  while (start < body.length && body[start] === probe[start]) start++;
  let tail = 0;
  while (tail < body.length - start && body[body.length - 1 - tail] === probe[probe.length - 1 - tail]) tail++;
  return body.slice(start, body.length - tail).trim();
}

/**
 * #6922: the `Last Activity` line holds the date and the description, so a bare
 * date written to it keeps the description. Shared by `patch` and `update`.
 * A time belongs to the old date and is dropped. The separator is written as the
 * spaced form the description readers split on, an en dash as an em dash; a
 * plain hyphen separates only when spaced.
 */
function keepActivityDescription(body: string, field: string, value: string): string {
  const date = value.trim();
  if (field.toLowerCase() !== 'last activity' || leadingCalendarDate(date) !== date) return value;
  const kept = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:Z| UTC)?)?(?:\s*([—–]{1,2})\s*|\s+(-{1,2})\s+)(\S.*)$/
    .exec(stateReplacedFieldValue(body, field) ?? '');
  return kept ? `${date} ${(kept[1] ?? kept[2]).replace('–', '—')} ${kept[3]}` : value;
}

// ----------------------------------------------------------------------------
// patch — intent implementation (Phase 6)
// ----------------------------------------------------------------------------

/**
 * Apply a `patch` transition to STATE.md content.
 *
 * Migrates `cmdStatePatch` (state.cts) onto the substrate. Applies each
 * caller-supplied `{field: value}` pair, resolved BODY-FIRST:
 *
 * - A key that resolves against the STRIPPED body (via `stateReplaceField`,
 *   case-insensitive on the field name) is applied there and reported
 *   `updated` — this is the legitimate, documented case (display-cased body
 *   fields — Status, Current Plan, Phase — which are never frontmatter
 *   keys). It wins deterministically even when the same key also happens to
 *   exist as a parsed frontmatter key (e.g. `status` matches both the
 *   frontmatter key and a `Status:` body line) — frontmatter is inert for
 *   that key.
 * - Only when the body has no match is the key checked against parsed
 *   frontmatter (determined structurally, never by a naming heuristic), and
 *   routed through the seam: `FIELD_CLASSIFICATION` governs it. A CLASSIFIED
 *   key (has a row, e.g. `current_phase`, `current_phase_name`) is NOT
 *   writable by an arbitrary patch — policy owns it — and is reported
 *   `failed`. An UNCLASSIFIED key (no row, e.g. a custom `risk_level`) is a
 *   pass-through per Phase 1 behavior-table row 19 ("field absent from
 *   FIELD_CLASSIFICATION → untouched pass-through"): it is applied directly
 *   to the frontmatter object before reassembly and reported `updated`.
 * - A key matching neither the body nor the frontmatter is reported `failed`.
 *
 * ADR-3408 §8.3(b): this used to run `stateReplaceField` over the FULL
 * document (body + frontmatter), which — because `field` is an arbitrary,
 * caller-supplied string, unlike every other `stateReplaceField` call site in
 * this file, which passes a fixed Title-Case string literal that can never
 * collide with a lowercase/snake_case YAML key — let a frontmatter-shaped
 * patch key (e.g. `status`, `current_phase`) match and rewrite the YAML
 * frontmatter block directly via `stateReplaceField`'s case-insensitive
 * `^field:` line pattern, entirely outside `FIELD_CLASSIFICATION` and the
 * write-seam preservation policy: a second, undeclared writer. The fix is
 * that a CLASSIFIED frontmatter key no longer writes outside the declared
 * policy table — not that every frontmatter-shaped key stops working.
 * `.gsd/phase/refactor-3469-one-write-seam/40-design.md` row 9 requires
 * frontmatter changes to route through the seam (still work, governed by
 * FIELD_CLASSIFICATION), not to stop working outright. Body-shaped keys
 * (`Status`, `Current Plan`, `Phase`, ...) are the LEGITIMATE case and are
 * unaffected — they were always matched against the body text, and still are.
 *
 * The curated-field preservation that fixes #1743/#1695 is NOT in this core —
 * it lives in the write seam's post-sync delta (table-driven via
 * `current_phase_name`'s `preserve-when-unchanged` row, ADR-3408 §8.1 —
 * reclassified from `preserve-always` in #3468 to match its long-standing,
 * delta-gated behavior).
 * `patch` consulting the table "refuses to overwrite" curated fields implicitly:
 * when the patch does not change a curated field's body source line, the
 * existing frontmatter value wins over the sync re-derivation. The adapter
 * still owns field-name validation (security) and the resync-progress decision.
 *
 * `data.updated` / `data.failed` mirror the pre-migration CLI output shape.
 */
function patchCore(
  content: string,
  intent: { kind: 'patch'; patches: Record<string, string> },
): StateTransitionResult {
  const { existingFm, hasFrontmatter, fmPrefix, unparseableFm } = beginFrontmatterReassembly(content);
  // #3881 review, finding 5: see beginPhaseCore's identical comment above — `body` stays a
  // literal `stripFrontmatter(content)` assignment here for scripts/lint-state-write-path-drift.cjs's
  // Axis 3 single-hop backward scan.
  let body = stripFrontmatter(content);
  const fm: Record<string, unknown> = { ...existingFm };

  const updated: string[] = [];
  const failed: string[] = [];
  // #6922: the value each field really got, which is what the adapter compares
  // with the persisted line — it can be longer than the requested one.
  const written: Record<string, string> = {};

  for (const [field, value] of Object.entries(intent.patches)) {
    written[field] = value;
    // Body-first: a key that resolves against a body field is the
    // legitimate, documented case (display-cased body fields — Status,
    // Current Plan, Phase — are never frontmatter keys) and wins
    // deterministically even when the same key also happens to exist as a
    // frontmatter key (case-insensitively, via stateReplaceField's
    // `^field:` pattern — e.g. `status` matching both the frontmatter key
    // and a `Status:` body line). Frontmatter is only consulted when the
    // body has no match for this key.
    // #4998: a session field is written the way `state update` writes it —
    // inside the session section, never a fenced example there — so the
    // patch agrees with the session readers the frontmatter sync uses.
    const sessionWriteLabels = sessionLabelsForBodyField(field);
    let replaced: string | null;
    if (sessionWriteLabels) {
      const inSession = stateReplaceFieldInSession(body, sessionWriteLabels.primary, sessionWriteLabels.fallback, value);
      // Unchanged is a miss only when the field is absent: one already holding
      // the value matched (#4488), as stateReplaceField reports it.
      replaced = inSession !== body || sessionSourceExists(body, sessionWriteLabels) ? inSession : null;
    } else {
      written[field] = keepActivityDescription(body, field, value);
      replaced = stateReplaceField(body, field, written[field]);
    }
    if (replaced !== null) {
      body = replaced;
      updated.push(field);
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(existingFm, field)) {
      // Frontmatter-shaped key: route through the seam. A classified field
      // is policy-owned — a raw patch may not bypass it. An unclassified
      // field is an untouched pass-through (behavior-table row 19).
      if (getFieldClassification(field) !== null) {
        failed.push(field);
      } else {
        fm[field] = value;
        updated.push(field);
      }
      continue;
    }

    failed.push(field);
  }

  if (updated.length === 0) {
    // No field matched — return `content` VERBATIM (mirrors `updateCore`'s
    // null-result branch): reassembling via stripFrontmatter/
    // reconstructFrontmatter even when nothing changed can round-trip the
    // frontmatter block to different bytes than the original (key order,
    // formatting), which would falsely defeat `readModifyWriteStateMd`'s
    // #948 no-op write guard for every patch that updates nothing, not just
    // a frontmatter-shaped one.
    return { content, updated, data: { updated, failed, written } };
  }

  const result = hasFrontmatter
    ? `---\n${reconstructFrontmatter(fm as unknown as Frontmatter)}\n---\n\n${body}`
    : unparseableFm
      ? `${fmPrefix}${body}`
      : body;

  return { content: result, updated, data: { updated, failed, written } };
}

// ----------------------------------------------------------------------------
// update — intent implementation (Phase 7)
// ----------------------------------------------------------------------------

/**
 * Apply an `update` transition to STATE.md content.
 *
 * Migrates `cmdStateUpdate` (state.cts) onto the substrate. A single-field
 * body-only update (the field is replaced in the body; frontmatter is preserved
 * as-is and re-synced by the adapter's `readModifyWriteStateMd` post-sync).
 * Mirrors the pre-migration body-strip/reassemble contract.
 */
function updateCore(
  content: string,
  intent: { kind: 'update'; field: string; value: string },
): StateTransitionResult {
  const { existingFm, hasFrontmatter, reassemble } = beginFrontmatterReassembly(content);
  // #3881 review, finding 5: see beginPhaseCore's identical comment above — `body` stays a
  // literal `stripFrontmatter(content)` assignment here for scripts/lint-state-write-path-drift.cjs's
  // Axis 3 single-hop backward scan.
  const body = stripFrontmatter(content);
  // #3699 review: session-scoped fields are written through the session-scoped
  // writer. A whole-body `stateReplaceField` matches the FIRST occurrence
  // anywhere, so with no `Stopped At:` line in `## Session` but a stale one in
  // `## Session Continuity Archive`, `state update "Stopped At" …` reported
  // `updated: true` while rewriting the ARCHIVE line and leaving both the session
  // section and the `stopped_at` frontmatter key untouched — a silent corruption
  // of a historical record reported as success. #3374 already established this
  // rule for the other writer; this one had not adopted it.
  const sessionWriteLabels = sessionLabelsForBodyField(intent.field);
  let result: string | null;
  let written = intent.value;
  if (sessionWriteLabels) {
    // Replace-only by contract: the session writer never inserts a missing field.
    const replaced = stateReplaceFieldInSession(body, sessionWriteLabels.primary, sessionWriteLabels.fallback, intent.value);
    // A field already holding the value matched; unchanged with no field is the miss (#4488).
    result = replaced !== body || sessionSourceExists(body, sessionWriteLabels) ? replaced : null;
  } else {
    written = keepActivityDescription(body, intent.field, intent.value);
    result = stateReplaceField(body, intent.field, written);
  }
  if (result === null) {
    // #3699 case D — the frontmatter fallback.
    //
    // Normally frontmatter keys are NOT writable here: they are projections, and
    // `buildStateFrontmatter` re-derives them from the body on every write, so a
    // direct frontmatter write would be discarded. But when the body source line
    // is absent entirely, there is nothing to derive FROM: the key's existing
    // value survives on `preserve-when-unchanged`, and neither the frontmatter
    // key nor the body field can be updated by any route. That document is
    // unrepairable through `state update`, which is the gap this closes.
    //
    // Deliberately narrow — all three must hold:
    //   (1) the field is a frontmatter key with a known body source,
    //   (2) NO body source line exists, so the body route is genuinely unavailable
    //       (this is what keeps case A, where the body route works, routing to the
    //       body as before), and
    //   (3) the frontmatter already carries the key, so this updates a value that
    //       is really there rather than inventing one.
    //
    // The presence check in (2) is UNSCOPED on purpose, unlike the builder's
    // `## Session` scoping for stopped_at/paused_at. The asymmetry is the safe
    // direction: any `Stopped at:` line anywhere in the body — including one in an
    // archive section — suppresses the fallback, so this never writes frontmatter
    // while a body line the user could edit still exists.
    const bodySource = getFrontmatterBodySource(intent.field);
    const frontmatterCarriesKey =
      hasFrontmatter && Object.prototype.hasOwnProperty.call(existingFm, intent.field);
    // The presence check asks the same question the WRITE asks, in the same
    // scope. An earlier cut checked the whole body on the reasoning that any
    // editable line should suppress the repair — but a line the reader never
    // reads is not a source, and suppressing on it left the document
    // unrepairable while pointing the user at a command that would rewrite the
    // wrong line. Same scope for read, write and probe, or they disagree.
    const sessionProbeLabels = sessionLabelsForKey(intent.field);
    const bodySourceExists = sessionProbeLabels
      ? sessionSourceExists(body, sessionProbeLabels)
      : (bodySource ?? []).some((f) => stateExtractField(body, f) !== null);
    if (bodySource && frontmatterCarriesKey && !bodySourceExists) {
      const nextFm = { ...existingFm, [intent.field]: intent.value };
      return {
        content: `---\n${reconstructFrontmatter(nextFm as unknown as Frontmatter)}\n---\n\n${body}`,
        updated: [intent.field],
        data: { updated: true, wroteFrontmatter: true },
      };
    }
    return { content, updated: [], data: { updated: false } };
  }
  const reassembled = reassemble(result);
  return { content: reassembled, updated: [intent.field], data: { updated: true, written } };
}

// ----------------------------------------------------------------------------
// prune — intent implementation (Phase 7)
// ----------------------------------------------------------------------------

type PrunedSection = { section: string; count: number; lines: string[] };

// Stop predicate for prune section slicing: a level-2 OR level-3 heading ends
// the section (Decisions / Recently Completed /
// Blockers / Performance Metrics live at H2 or H3).
const STOP_H2_H3 = (lv: number): boolean => lv === 2 || lv === 3;

/**
 * Apply a `prune` transition to STATE.md content.
 *
 * Migrates the section-pruning half of `cmdStatePrune` (state.cts) onto the
 * substrate. Pure `content → {content, archivedSections}` given a cutoff phase:
 * archives Decisions / Recently Completed / resolved Blockers / Performance
 * Metrics table rows whose phase number is <= cutoff. ADR-1372 T6
 * tokenizeHeadings + untrimmed-span splicing, byte-identical to the pre-migration
 * `prunePass`.
 *
 * The adapter owns currentPhase derivation (with the #1760 `Phase` / `Current
 * Phase` fallback), keepRecent/dryRun, and STATE-ARCHIVE.md writes.
 */
function pruneCore(
  content: string,
  intent: { kind: 'prune'; cutoff: number },
): StateTransitionResult {
  const cutoff = intent.cutoff;
  const sections: PrunedSection[] = [];
  let c = content;

  // Helper: locate a heading matching pred, extract untrimmed body [bs, se),
  // apply transform, splice back. All prune sections stop at level 2 or 3.
  const pruneSectionSpan = (
    pred: (lv: number, text: string) => boolean,
    transform: (body: string) => { keep: string[]; archive: string[] },
    sectionName: string,
  ): void => {
    const hs = tokenizeHeadings(c);
    const i = hs.findIndex((h) => pred(h.level, h.text));
    if (i === -1) return;
    const h = hs[i];
    const ls = c.split('\n');
    const hl = ls[h.line - 1];
    const bs = h.offset + hl.length + 1;
    let se = c.length;
    for (let j = i + 1; j < hs.length; j++) {
      if (STOP_H2_H3(hs[j].level)) {
        se = hs[j].offset - 1;
        break;
      }
    }
    const body = c.slice(bs, se);
    const { keep, archive } = transform(body);
    if (archive.length > 0) {
      sections.push({ section: sectionName, count: archive.length, lines: archive });
      c = c.slice(0, bs) + keep.join('\n') + c.slice(se);
    }
  };

  pruneSectionSpan(
    (lv, text) => (lv === 2 || lv === 3) && /^(?:Decisions|Decisions Made|Accumulated.*Decisions)$/i.test(text),
    (body) => {
      const keep: string[] = [], archive: string[] = [];
      for (const line of body.split('\n')) {
        const phaseMatch = line.match(/^\s*-\s*\[Phase\s+(\d+)/i);
        if (phaseMatch && parseInt(phaseMatch[1], 10) <= cutoff) { archive.push(line); } else { keep.push(line); }
      }
      return { keep, archive };
    },
    'Decisions',
  );

  pruneSectionSpan(
    (lv, text) => (lv === 2 || lv === 3) && /^recently\s+completed$/i.test(text),
    (body) => {
      const keep: string[] = [], archive: string[] = [];
      for (const line of body.split('\n')) {
        const phaseMatch = line.match(/Phase\s+(\d+)/i);
        if (phaseMatch && parseInt(phaseMatch[1], 10) <= cutoff) { archive.push(line); } else { keep.push(line); }
      }
      return { keep, archive };
    },
    'Recently Completed',
  );

  pruneSectionSpan(
    (lv, text) => (lv === 2 || lv === 3) && /^(?:Blockers|Blockers\/Concerns|Blockers\s*&\s*Concerns)$/i.test(text),
    (body) => {
      const keep: string[] = [], archive: string[] = [];
      for (const line of body.split('\n')) {
        const isResolved = /~~.*~~|\[RESOLVED\]/i.test(line);
        const phaseMatch = line.match(/Phase\s+(\d+)/i);
        if (isResolved && phaseMatch && parseInt(phaseMatch[1], 10) <= cutoff) { archive.push(line); } else { keep.push(line); }
      }
      return { keep, archive };
    },
    'Blockers (resolved)',
  );

  pruneSectionSpan(
    (lv, text) => (lv === 2 || lv === 3) && /^performance\s+metrics$/i.test(text),
    (body) => {
      const keep: string[] = [], archive: string[] = [];
      for (const line of body.split('\n')) {
        const tableRowMatch = line.match(/^\|\s*(\d+)\s*\|/);
        if (tableRowMatch) {
          const rowPhase = parseInt(tableRowMatch[1], 10);
          if (rowPhase <= cutoff) { archive.push(line); } else { keep.push(line); }
        } else {
          keep.push(line);
        }
      }
      return { keep, archive };
    },
    'Performance Metrics',
  );

  const totalPruned = sections.reduce((sum, s) => sum + s.count, 0);
  return {
    content: c,
    updated: totalPruned > 0 ? ['pruned'] : [],
    data: { archivedSections: sections, totalPruned },
  };
}

// ----------------------------------------------------------------------------
// sync — intent implementation (Phase 7)
// ----------------------------------------------------------------------------

/**
 * Apply a `sync` transition to STATE.md content.
 *
 * Migrates the body-write half of `cmdStateSync` (state.cts) onto the substrate.
 * Updates Total Plans in Phase, the Progress bar, and Last Activity from
 * disk-derived numbers (injected via the intent). Returns the per-field change
 * log via `data.changes` so the adapter can build the CLI output.
 *
 * #1761: when the current milestone cannot be bounded to a versioned phase set,
 * the adapter passes `percent: null` and this core leaves Progress untouched
 * (rather than silently writing fallback-derived wrong values).
 */
function syncCore(
  content: string,
  intent: { kind: 'sync'; totalPlansInPhase: number | null; percent: number | null },
  deps: StateTransitionDeps,
): StateTransitionResult {
  const today = deps.clock.localToday();
  const changes: string[] = [];
  let modified = content;
  const updated: string[] = [];

  if (intent.totalPlansInPhase !== null) {
    const currentPlansField = stateExtractField(modified, 'Total Plans in Phase');
    if (currentPlansField && parseInt(currentPlansField, 10) !== intent.totalPlansInPhase) {
      changes.push(`Total Plans in Phase: ${currentPlansField} -> ${intent.totalPlansInPhase}`);
      const result = stateReplaceField(modified, 'Total Plans in Phase', String(intent.totalPlansInPhase));
      if (result) { modified = result; updated.push('Total Plans in Phase'); }
    }
  }

  if (intent.percent !== null) {
    const currentProgress = stateExtractField(modified, 'Progress');
    if (currentProgress) {
      const currentPercent = parseInt(currentProgress.replace(/[^\d]/g, ''), 10);
      if (currentPercent !== intent.percent) {
        const result = stateReplaceProgressPercent(modified, intent.percent);
        if (result) {
          const progressStr = formatProgressMachineSegment(intent.percent);
          changes.push(`Progress: ${currentProgress} -> ${progressStr}`);
          modified = result; updated.push('Progress');
        }
      }
    }
  }

  const lastActivityResult = stateReplaceField(modified, 'Last Activity', today);
  if (lastActivityResult) {
    const oldActivity = stateExtractField(modified, 'Last Activity');
    if (oldActivity !== today) {
      changes.push(`Last Activity: ${oldActivity} -> ${today}`);
      updated.push('Last Activity');
    }
    modified = lastActivityResult;
  }

  return { content: modified, updated, data: { changes } };
}

// ----------------------------------------------------------------------------
// rebuild — intent implementation (ADR-1817, capstone 11th transition)
// ----------------------------------------------------------------------------
//
// Implements the body-structure derivability contract (ADR-1817 §2–§6):
//   - §2  re-derives derived sections (## Current Position prose, By Phase table
//         inside ## Performance Metrics), preserves curated sections verbatim
//         (## Accumulated Context, ## Deferred Items, ## Project Reference, ##
//         Session Continuity's prose fields) and unknown sections.
//   - §3  every mutation appends a structured entry to ## Rebuild Log
//         (ADR-1411 provenance principle — never drop silently).
//   - §4  idempotency: a no-mutation rebuild appends NO log entry, so two
//         successive runs on a clean file are byte-identical.
//   - §5  non-overlapping with sync (sync = 3 frontmatter fields, lightweight,
//         auto-triggered; rebuild = body structure, heavier, manual).
//   - §6  orthogonal to auto_prune_state (rebuild reconciles with current
//         canonical sources; prune removes by retention policy).
//
// Section ordering is invariant: rebuild rewrites content IN PLACE; it does
// not reorder, insert (other than ## Rebuild Log when absent), or remove
// sections.

const REBUILD_LOG_SECTION = '## Rebuild Log';
const REBUILD_LOG_TRUNCATION_LIMIT = 512;

type RebuildLogEntryKind =
  | 'placeholder-removed'
  | 'current-position-reconciled'
  | 'by-phase-table-reconciled'
  | 'session-archive-deduplicated';

interface RebuildLogEntry {
  timestamp: string;
  kind: RebuildLogEntryKind;
  section: string;
  before: string;
  after: string;
  reason: string;
}

/**
 * Out-of-band signal from `reconcileByPhaseTable` back to `rebuildCore`
 * (issue #3057 B1): a mutable sibling to `log`, carrying whether the
 * phase-inventory disk scan failed. Kept separate from `log`/`RebuildLogEntry`
 * because a scan failure does not mutate content (there is nothing to diff),
 * so it does not fit the before/after log-entry shape — but it still must
 * reach the caller so "scan failed" and "nothing to reconcile" stay
 * distinguishable in `rebuildCore`'s returned `data`.
 */
interface PhaseInventoryScanMeta {
  failed: boolean;
  reason: string | null;
}

/**
 * Truncate a string for inclusion in a rebuild log entry. Per ADR-1817 §3 the
 * `before` / `after` fields are bounded to REBUILD_LOG_TRUNCATION_LIMIT chars
 * to prevent unbounded log growth when the drifted content is large.
 */
function truncateForLog(s: string): string {
  if (s.length <= REBUILD_LOG_TRUNCATION_LIMIT) return s;
  return s.slice(0, REBUILD_LOG_TRUNCATION_LIMIT - 3) + '...';
}

/**
 * Apply a `rebuild` transition to STATE.md content. Pure core per ADR-1769 §3
 * and ADR-1817 §1. Returns `{ content, updated, data }` where `data.mutated`
 * is false when no drift was found (idempotency contract, ADR-1817 §4).
 */
function rebuildCore(
  content: string,
  _intent: { kind: 'rebuild' },
  deps: StateTransitionDeps,
): StateTransitionResult {
  const timestamp = deps.clock.nowIso();
  const log: RebuildLogEntry[] = [];
  const phaseInventoryScan: PhaseInventoryScanMeta = { failed: false, reason: null };
  let modified = content;

  // §2 Decision: re-derive derived sections, preserve others. Order is
  // oldest-section-first so log entries appear in body order.
  // sourcePath threaded so `state rebuild --dry-run` names the file: that branch reads STATE.md
  // directly rather than through readModifyWriteStateMd, so nothing upstream has named it yet.
  modified = reconcileCurrentPosition(modified, timestamp, log, deps.sourcePath);
  modified = reconcileByPhaseTable(modified, deps, timestamp, log, phaseInventoryScan);
  modified = stripTemplatePlaceholders(modified, timestamp, log);
  modified = deduplicateSessionArchive(modified, timestamp, log);

  // §3 + §4: append the audit log ONLY when mutations occurred. The
  // log-appends-only-on-mutation rule is what makes idempotency byte-identical
  // (without it, the second invocation would always append a no-op entry).
  if (log.length > 0) {
    modified = appendRebuildLogSection(modified, log);
  }

  const updated = log.length > 0 ? ['rebuild'] : [];
  return {
    content: modified,
    updated,
    data: {
      mutated: log.length > 0,
      mutations: log.length,
      log,
      // #3057 B1: distinguishable from a clean "nothing to reconcile" — a
      // failed phase-inventory scan means the by-phase table was NOT
      // verified against disk, even though `mutated` may still be false.
      phase_inventory_scan_failed: phaseInventoryScan.failed,
      ...(phaseInventoryScan.reason !== null ? { phase_inventory_scan_reason: phaseInventoryScan.reason } : {}),
    },
  };
}

/**
 * §2 — re-derive `## Current Position` prose fields from frontmatter.
 *
 * Drift class: `Phase:`, `Status:` etc. in body contradict frontmatter after
 * a milestone switch or prune (epic #1817). The body prose is re-derivable
 * because `buildStateFrontmatter` already derives the canonical values from
 * disk; rebuild pushes those back into the body prose.
 *
 * Implementation: pull each canonical value from frontmatter and replace the
 * body field via `stateReplaceField`. Skip silently when frontmatter lacks
 * the key (Leaky-Abstractions guard — don't synthesize values the canonical
 * source doesn't have).
 */
function reconcileCurrentPosition(
  content: string,
  timestamp: string,
  log: RebuildLogEntry[],
  sourcePath?: string,
): string {
  const fm = extractFrontmatter(content, sourcePath) as Record<string, unknown>;
  if (!fm || typeof fm !== 'object') return content;

  let modified = content;

  // Phase prose: frontmatter `current_phase` overrides body `**Current Phase:**`.
  // The body `Phase:` prose line (e.g. "Phase: 3 of 12 (Test Phase)") is owned
  // by other transitions (beginPhase / completePhase) and reconstructed from
  // total-phase counts; rebuild reconciles only the `**Current Phase:**` body
  // field that frontmatter is the canonical source for.
  const canonicalPhase = stateFieldValue(fm, '', 'current_phase', null).value;
  if (canonicalPhase !== null) {
    const existing = stateExtractField(modified, 'Current Phase');
    if (existing !== null && existing !== canonicalPhase) {
      const replaced = stateReplaceField(modified, 'Current Phase', canonicalPhase);
      if (replaced !== null) {
        modified = replaced;
        log.push({
          timestamp,
          kind: 'current-position-reconciled',
          section: STATE_MD_SECTIONS.currentPosition,
          before: truncateForLog(existing),
          after: truncateForLog(canonicalPhase),
          reason: "frontmatter 'current_phase' is canonical; body 'Current Phase' was stale",
        });
      }
    }
  }

  // Phase name prose.
  const fmPhaseName = fm.current_phase_name;
  if (typeof fmPhaseName === 'string' || typeof fmPhaseName === 'number') {
    const canonicalName = String(fmPhaseName);
    const existing = stateExtractField(modified, 'Current Phase Name');
    if (existing !== null && existing !== canonicalName) {
      const replaced = stateReplaceField(modified, 'Current Phase Name', canonicalName);
      if (replaced !== null) {
        modified = replaced;
        log.push({
          timestamp,
          kind: 'current-position-reconciled',
          section: STATE_MD_SECTIONS.currentPosition,
          before: truncateForLog(existing),
          after: truncateForLog(canonicalName),
          reason: "frontmatter 'current_phase_name' is canonical; body 'Current Phase Name' was stale",
        });
      }
    }
  }

  return modified;
}

/**
 * §2 — re-derive the `**By Phase:**` table inside `## Performance Metrics`
 * from the injected `phaseInventoryProvider`. Drift class: orphaned rows for
 * phases from a prior milestone, or zero-padded phase IDs that were renamed
 * (epic #1817).
 *
 * Leaky-Abstractions guard (ADR-1817 §1): when `phaseInventoryProvider` is
 * absent (no disk scan wired), this step is a no-op. The core stays pure and
 * testable without disk I/O.
 *
 * A DIFFERENT case is a scan that ran but failed (`ok:false`): that is NOT a
 * no-op-equivalent "nothing to reconcile" — the table is left untouched (we
 * have no trustworthy inventory to reconcile against) but the failure is
 * recorded into `meta` so the caller (`rebuildCore`) can surface it instead
 * of reporting a clean, fully-reconciled rebuild (#3057 B1).
 */
function reconcileByPhaseTable(
  content: string,
  deps: StateTransitionDeps,
  timestamp: string,
  log: RebuildLogEntry[],
  meta: PhaseInventoryScanMeta,
): string {
  if (!deps.phaseInventoryProvider) return content;
  const result = deps.phaseInventoryProvider();
  if (!result.ok) {
    meta.failed = true;
    meta.reason = result.reason;
    return content; // cannot reconcile without a trustworthy inventory — leave the table as-is
  }
  const inventory = result.phases;
  if (inventory.length === 0) return content;

  // The canonical table shape (from gsd-core/templates/state.md):
  //   | Phase | Plans | Total | Avg/Plan |
  //   |-------|-------|-------|----------|
  //   | -     | -     | -     | -        |
  // rebuild renders one row per inventory record (Phase N: P plans). The
  // Total/Avg columns are runtime-collected by other commands; rebuild does
  // NOT re-derive them and resets them to '-' so future plan-completion
  // repopulates. The canonical reconciliation target is the row SET.
  const tableRows = inventory.map((r) => `| ${r.number} | ${r.planCount} | - | - |`);
  const canonicalTable = [
    '| Phase | Plans | Total | Avg/Plan |',
    '|-------|-------|-------|----------|',
    ...tableRows,
  ];

  // Line-based splice: find `**By Phase:**` line, then walk forward collecting
  // the table block (header + separator + body rows), replace the block with
  // the canonical table preceded by a single blank-line separator.
  const lines = content.split('\n');
  const markerIdx = lines.findIndex((l) => l.trim() === '**By Phase:**');
  if (markerIdx === -1) return content; // unknown shape — preserve verbatim

  // Walk forward from markerIdx+1 to find the table block span. Skip leading
  // blank lines; once we see the first table row, consume subsequent table
  // rows; stop at the first non-table line after we've started.
  let blockStart = -1;
  let blockEnd = -1;
  for (let i = markerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const isTable = trimmed.startsWith('|') && trimmed.endsWith('|');
    if (blockStart === -1) {
      if (isTable) { blockStart = i; blockEnd = i + 1; }
      else if (trimmed === '') continue;
      else break; // non-table, non-blank before any row — unknown shape
    } else {
      if (isTable) blockEnd = i + 1;
      else break;
    }
  }
  if (blockStart === -1) return content; // no table found

  // Replace lines[blockStart..blockEnd) with canonicalTable.
  const beforeBlock = lines.slice(0, markerIdx + 1);
  const afterBlock = lines.slice(blockEnd);
  // Splice: `**By Phase:**` + blank + canonicalTable rows + (whatever came after)
  const newLines = [...beforeBlock, '', ...canonicalTable, ...afterBlock];
  const candidate = newLines.join('\n');

  if (candidate === content) return content;

  log.push({
    timestamp,
    kind: 'by-phase-table-reconciled',
    section: STATE_MD_SECTIONS.performanceMetrics,
    before: truncateForLog(lines.slice(blockStart, blockEnd).join('\n')),
    after: truncateForLog(canonicalTable.join('\n')),
    reason: 'phase dirs on disk are canonical; rows for missing phases dropped, missing phases added',
  });
  return candidate;
}

/**
 * §2 + epic-#1817 drift class — template-placeholder field values left in
 * place when an AI agent wrote partial state. The canonical template uses
 * `[X]`, `[Y]`, `[Phase name]`, `[date]`, `[N]`, etc. (see
 * `gsd-core/templates/state.md`). Rebuild clears any `**Field:** [placeholder]`
 * line where the value still matches the placeholder shape.
 *
 * "Clears" means: leaves the field in place with the literal text `(pending)`,
 * signalling that rebuild recognized the placeholder but had no canonical
 * source to substitute. This is honest — better than silently leaving `[X]`
 * which looks like a value.
 */
const TEMPLATE_PLACEHOLDER_VALUE = /^\s*\[[^\]]{1,200}\]\s*$|^\s*-\s*$/;

function stripTemplatePlaceholders(
  content: string,
  timestamp: string,
  log: RebuildLogEntry[],
): string {
  // Scan body `**Field:** value` lines; when value matches the placeholder
  // shape, replace with `(pending)`. We deliberately do NOT touch fields that
  // other transitions actively maintain (syncCore's three, beginPhase's set,
  // etc.) — only the template placeholder rows that nothing has touched.
  const lines = content.split('\n');
  const replacements: Array<{ lineIdx: number; before: string; after: string; fieldName: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^\s*\*\*([^*]+):\*\*\s*(.*)$/);
    if (!m) continue;
    const fieldName = m[1];
    const value = m[2];
    if (TEMPLATE_PLACEHOLDER_VALUE.test(value)) {
      const cleared = `**${fieldName}:** (pending)`;
      replacements.push({ lineIdx: i, before: line, after: cleared, fieldName });
    }
  }
  if (replacements.length === 0) return content;

  for (const r of replacements) {
    lines[r.lineIdx] = r.after;
    log.push({
      timestamp,
      kind: 'placeholder-removed',
      section: STATE_MD_SECTIONS.currentPosition,
      before: truncateForLog(r.before.trim()),
      after: truncateForLog(r.after),
      reason: `field ${JSON.stringify(r.fieldName)} still carried template placeholder ${JSON.stringify(r.before.match(/\*\*[^*]+:\*\*\s*(.*)$/)?.[1]?.trim() ?? '')}; no canonical source available — replaced with (pending)`,
    });
  }
  return lines.join('\n');
}

/**
 * §2 + epic-#1817 drift class — duplicate `## Session Continuity Archive`
 * blocks from repeated `state record-session` calls on a corrupt file. The
 * canonical template has one `## Session Continuity` section; archived blocks
 * may accumulate as `### Session — <timestamp>` H3 sub-sections under it.
 * Rebuild keeps the most-recent N (default 3) and drops older duplicates,
 * logging each drop.
 *
 * Conservative scope: only acts when the section has more than 3 H3
 * `### Session —` sub-headings; otherwise it's a no-op (preserve verbatim).
 */
const DEFAULT_MAX_SESSION_ARCHIVES = 3;
// `tokenizeHeadings` strips leading `#` markers — `h.text` for `### Session — X`
// is just `Session — X`. Match the bare heading text.
const SESSION_ARCHIVE_H3 = /^Session\s+—/;

function deduplicateSessionArchive(
  content: string,
  timestamp: string,
  log: RebuildLogEntry[],
): string {
  const hs = tokenizeHeadings(content);
  // Find `## Session Continuity` H2.
  const sectionIdx = hs.findIndex((h) => h.level === 2 && h.text === 'Session Continuity');
  if (sectionIdx === -1) return content;

  // Find the section span: from this H2's offset to the next H2 (or EOF).
  const sectionStart = hs[sectionIdx].offset;
  let sectionEnd = content.length;
  for (let i = sectionIdx + 1; i < hs.length; i++) {
    if (hs[i].level === 2) { sectionEnd = hs[i].offset; break; }
  }
  // Count `### Session — …` H3 sub-headings inside the section.
  const archiveHeadings = hs.filter(
    (h) => h.level === 3 && h.offset >= sectionStart && h.offset < sectionEnd && SESSION_ARCHIVE_H3.test(h.text),
  );
  if (archiveHeadings.length <= DEFAULT_MAX_SESSION_ARCHIVES) return content;

  // Keep the most-recent N by offset (last N in document order; if timestamps
  // in the H3 text are in chronological order — the template convention —
  // last-N == most-recent-N).
  const dropCount = archiveHeadings.length - DEFAULT_MAX_SESSION_ARCHIVES;
  const toDrop = archiveHeadings.slice(0, dropCount);

  // Compute the byte spans to drop: each archived H3 spans from its offset to
  // the next H3 (or to sectionEnd). Drop with one preceding blank line so we
  // don't leave a dangling separator.
  let mutated = content;
  // Process from the bottom up so offsets don't shift mid-edit.
  for (let i = toDrop.length - 1; i >= 0; i--) {
    const h = toDrop[i];
    let spanEnd = sectionEnd;
    // Find next H3 at-or-after h.offset (within the section).
    for (const candidate of hs) {
      if (candidate.level === 3 && candidate.offset > h.offset && candidate.offset < sectionEnd) {
        spanEnd = candidate.offset;
        break;
      }
    }
    const dropStart = h.offset;
    const before = mutated.slice(0, dropStart);
    const after = mutated.slice(spanEnd);
    const droppedText = mutated.slice(dropStart, spanEnd);
    mutated = before + after;

    log.push({
      timestamp,
      kind: 'session-archive-deduplicated',
      section: STATE_MD_SECTIONS.sessionContinuity,
      before: truncateForLog(droppedText),
      after: '',
      reason: `archived session ${JSON.stringify(h.text)} exceeded the ${DEFAULT_MAX_SESSION_ARCHIVES}-most-recent retention; dropped`,
    });
  }

  return mutated;
}

/**
 * §3 — append a structured audit entry to `## Rebuild Log`. Per ADR-1817 §3
 * the section is created if absent; existing entries are preserved verbatim
 * (append-only).
 *
 * Format (yaml-ish, human-readable, machine-parseable):
 *
 *   ## Rebuild Log
 *
 *   - timestamp: 2026-06-29T19:30:00Z
 *     kind: placeholder-removed
 *     section: ## Current Position
 *     before: ...
 *     after: ...
 *     reason: ...
 */
function appendRebuildLogSection(content: string, entries: RebuildLogEntry[]): string {
  const lines = content.split('\n');

  // Render the new entry block.
  const rendered: string[] = [];
  for (const e of entries) {
    rendered.push(`- timestamp: ${e.timestamp}`);
    rendered.push(`  kind: ${e.kind}`);
    rendered.push(`  section: ${e.section}`);
    rendered.push(`  before: ${e.before.replace(/\n/g, ' \\n ')}`);
    rendered.push(`  after: ${e.after.replace(/\n/g, ' \\n ')}`);
    rendered.push(`  reason: ${e.reason.replace(/\n/g, ' \\n ')}`);
  }

  // Locate an existing `## Rebuild Log` section.
  const sectionHeaderIdx = lines.findIndex((l) => l.trim() === REBUILD_LOG_SECTION);
  if (sectionHeaderIdx === -1) {
    // Create the section at end-of-file, separated by a blank line.
    const needsLeadingBlank = lines.length > 0 && lines[lines.length - 1].trim() !== '';
    const trailer = needsLeadingBlank ? ['', REBUILD_LOG_SECTION, '', ...rendered] : [REBUILD_LOG_SECTION, '', ...rendered];
    return [...lines, ...trailer].join('\n');
  }

  // Append to the existing section. Find the end of the existing log entries
  // (walk forward until the next H2 or EOF). Insert before that boundary.
  let insertAt = sectionHeaderIdx + 1;
  while (insertAt < lines.length) {
    const l = lines[insertAt];
    if (/^##\s/.test(l)) break;
    insertAt++;
  }
  // Preserve a blank-line separator before the new entries if the prior line
  // is non-blank and non-header.
  const sep: string[] = [];
  if (insertAt > 0 && lines[insertAt - 1].trim() !== '' && lines[insertAt - 1].trim() !== REBUILD_LOG_SECTION) {
    sep.push('');
  }
  const next = [...lines.slice(0, insertAt), ...sep, ...rendered, ...lines.slice(insertAt)];
  return next.join('\n');
}
