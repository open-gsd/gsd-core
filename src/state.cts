/**
 * State — STATE.md operations and progression engine
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/state.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */

import type { PhaseDirectoryContext } from './phase-id.cjs';
import fs from 'node:fs';
import path from 'node:path';
import { escapeRegex } from './pattern.cjs';
import { maskClosedFences } from './state-document.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import ioMod = require('./io.cjs');
const { output, error, declineNoOp, formatDiagnosticToken, ERROR_REASON, INVISIBLE_OR_BIDI_RE } = ioMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cliExitModule = require('./cli-exit.cjs');
const { ExitError } = cliExitModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import capabilityLedgerMod = require('./capability-ledger.cjs');
const { readSmallRegularFile } = capabilityLedgerMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import stateContract = require('./state-contract.cjs');
const { publishStateContract } = stateContract;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoaderMod = require('./config-loader.cjs');
const { loadConfig } = configLoaderMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdMod = require('./phase-id.cjs');
const {
  parsePhaseFromProse,
  parenNameAfterPhaseId,
  phaseNumberTokenSource,
  phaseKeyFromToken,
  phaseKeyFromDir,
  phaseHeadingPrefixSrcFor,
  PHASE_HEADING_BASELINE,
  isSentinelPhaseId,
  scopeToPhase,
  // #2761 M3: owns the bracket milestone intro and canonical pad2 spelling.
  bracketMilestoneIntroSrcFor,
} = phaseIdMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdDisplayMod = require('./phase-id-display.cjs');
// #4304: phaseDisplayFor below renders through this adapter
// instead of re-deriving the bracket numeric grammar locally.
const { renderBracketPhaseDisplay } = phaseIdDisplayMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import roadmapParserMod = require('./roadmap-parser.cjs');
// #3642: hasMilestoneSectioning no longer consumed here — its >=2 semantics answered sibling conflation, but this branch asks asserted-vs-section (>=1). It stays exported from roadmap-parser.cjs for its unit pins.
const { getMilestoneInfo, extractCurrentMilestoneScoped, isMilestoneBoundedInRoadmap, hasAnyMilestoneSection, classifyMilestoneScalar, describeUnscopedMilestone, looksLikeMilestoneName } = roadmapParserMod;
import { platformWriteSync, platformReadSync, platformEnsureDir, retryRenameSync, toPosixPath, execGit, normalizeContent, platformRestoreFileSync, platformReadBytesSync, type FileIdentity } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, planningPaths, planningRoot, resolvePhaseIdConvention, withPlanningLock } = planningWorkspace;
import { realClock } from './clock.cjs';
import { maskConfigSecrets } from './secrets.cjs';
import { samePhaseId } from './command-arg-projection.cjs';
// #6796: leaf module; it imports nothing from state.cts, so there is no cycle.
import {
  roleIdFromFlags,
  writeRecord as writeSessionRecord,
  resolveIdentity as resolveSessionIdentity,
  listSessions as listSessionHandoffs,
  consumeHandoffs,
  type RecordWriteResult as SessionRecordWriteResult,
} from './session-store.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatter = require('./frontmatter.cjs');
const { extractFrontmatter, reconstructFrontmatter, stripFrontmatter, propagateCommentChannel, FRONTMATTER_UNPARSEABLE } = frontmatter;

/**
 * ADR-3473 §8.1 (#3881, consequence 2 wiring): does `existingFm` carry the
 * `FRONTMATTER_UNPARSEABLE` marker `extractFrontmatter` sets when a frontmatter-fenced region
 * exists but failed to parse (malformed YAML, or a refused anchor/alias/merge key)? Mirrors
 * `state-transition.cts`'s private helper of the same name/shape — kept local rather than
 * exported+imported because the two modules' `existingFm` values come from independent
 * `extractFrontmatter` calls and this predicate is a two-line symbol read, not shared state.
 */
function isUnparseableFrontmatter(existingFm: Record<string, unknown>): boolean {
  return (existingFm as unknown as Record<symbol, unknown>)[FRONTMATTER_UNPARSEABLE] === true;
}

/**
 * Human-facing phase label for STATE.md descriptions. Identity-bearing fields
 * such as Current Phase and the Current Position Phase row stay bare so their
 * established readers remain byte-compatible; only descriptive text uses this
 * renderer.
 */
function phaseDisplayFor(ctx: ProjectContext, phaseNumber: string | number): string {
  if (resolvePhaseIdConvention(ctx) !== 'bracket') return `Phase ${phaseNumber}`;

  const config = loadConfig(ctx);
  const project = typeof config['project_code'] === 'string' ? config['project_code'].trim() : '';
  if (!project) {
    error('phase_id_convention is "bracket" but project_code is missing in .planning/config.json');
  }

  const info = getMilestoneInfo(ctx);
  const version = info.value?.version ?? '';
  const display = renderBracketPhaseDisplay(version, phaseNumber, project);
  if (display === null) {
    error(
      `phase_id_convention is "bracket" but phase ${phaseNumber} cannot be rendered ` +
        `(the active milestone ${JSON.stringify(version)} cannot be resolved, or the phase number is invalid)`,
    );
  }
  return display!;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
import scanPhasePlans = require('./plan-scan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtilsMod = require('./core-utils.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');
const { isPhaseComplete, VerificationStatusError } = verificationMod;
// #4129: the single owner of "count the ROADMAP's milestone Complete rows"
// (phase-lifecycle.cts) — reused for the completed-phases numerator floor so
// this scan cannot grow a second ROADMAP parser. Pure computation module (no
// I/O), so it introduces no cycle on this path.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLifecycleMod = require('./phase-lifecycle.cjs');
const { completedRoadmapPhaseIds } = phaseLifecycleMod;
import { milestoneProgressSource } from './roadmap-progress.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
const { SCOPE } = planningScopeMod;
type Scope = planningScopeMod.Scope;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLocatorMod = require('./phase-locator.cjs');
const { phaseDirectoryOptions, listAllPhaseDirs, listMilestonePhaseDirs, resolvePhaseDirectoryLookup, lookupPhaseInDir, lookupPhasesInMilestone } = phaseLocatorMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import stateTransitionMod = require('./state-transition.cjs');
// #3873 (ADR-3473 §8.8): FRONTMATTER_KEY_TO_BODY_LABEL below is now a
// projection of this leaf schema rather than a hand-maintained literal.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import stateMdSchemaMod = require('./state-md-schema.cjs');

// #2573 D5: used to pin `git rev-parse` to the project's own repo. Imports only
// node builtins, so it introduces no cycle on this path.
import { resolveProjectContext, requireProjectContext, type ProjectContext } from './project-context.cjs';
// #3311: advisory (phase, session) claim over the single Current Position slot.
// Imports only node builtins + planning-workspace + active-workstream-store, so
// it introduces no cycle on this path.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import milestoneLockMod = require('./milestone-lock.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import roadmapMod = require('./roadmap.cjs');
const { lookupRoadmapPhase } = roadmapMod;
const { transitionCore, StatePlansNoLineError, StatePruneQuickTableError, applyStatePreservation, sliceCurrentPositionSection, stateReplaceProgressPercent, formatProgressMachineSegment } = stateTransitionMod;

function replaceStateBodyField(
  content: string,
  statePath: string,
  field: string,
  value: string,
): string {
  const { body, reassemble } = stateTransitionMod.beginFrontmatterReassembly(content, statePath);
  const replaced = stateReplaceField(body, field, value);
  return replaced === null ? content : reassemble(replaced);
}

/**
 * Rewrite a handler-authored field inside Current Position only when it still
 * carries the exact value the transition just emitted. The equality guard
 * preserves executor-authored prose under the transition module's Knuth rule.
 */
function replaceCurrentPositionFieldValue(
  content: string,
  statePath: string,
  field: string,
  expected: string,
  value: string,
): string {
  const { body, reassemble } = stateTransitionMod.beginFrontmatterReassembly(content, statePath);
  const span = stateTransitionMod.locateCurrentPosition(body);
  if (span === null) return content;
  const { start, end } = span;

  const section = body.slice(start, end);
  if (stateExtractField(section, field) !== expected) return content;
  const replaced = stateReplaceField(section, field, value);
  if (replaced === null) return content;
  return reassemble(body.slice(0, start) + replaced + body.slice(end));
}

// #3699: the frontmatter-key <-> body-field routing behind `state update`'s
// failure explanation, and the classification table it falls back to.
const { getFieldClassification, getFrontmatterBodySource, frontmatterKeyForBodyField } = stateTransitionMod;
// ADR-3473 §8.7 (#3872): the declared dotted-leaf enumeration `reconcileReportedFields`
// diffs against — see `declaredLeavesOf` below.
const { FIELD_CLASSIFICATION } = stateTransitionMod;
// #7461: the one reading and comparison of phase ids.
const { statePhaseId, sameStatePhase, statePointerPhases, numberedIdAsWritten, stateTakesPhaseId, PHASE_ACTIVITY } = stateTransitionMod;
type StateTransitionIntent = stateTransitionMod.StateTransitionIntent;
type StateTransitionDeps = stateTransitionMod.StateTransitionDeps;
type StateTransitionResult = stateTransitionMod.StateTransitionResult;
type PhaseInventoryRecord = stateTransitionMod.PhaseInventoryRecord;
type PhaseInventoryResult = stateTransitionMod.PhaseInventoryResult;
// ADR-3473 §8.6: the state transaction type (see openStateTransaction /
// rebuildStateTransaction in state-transition.cts).
type StateTransaction = stateTransitionMod.StateTransaction;
import {
  collectOpenPhases,
  findProgressPercent,
  readProgressPercent,
  holdStatedPercent,
  computeProgressPercent,
  normalizeProgressNumbers,
  normalizeStateStatus,
  shouldPreserveExistingProgress,
  stateExtractField,
  stateFieldRead,
  fieldContinuationEnd,
  stateFieldWriteTarget,
  stateCurrentPositionSection,
  stateFieldValue,
  toFiniteNumber,
  // #3696: the `last_activity` invariant that `state validate` (S008/S009) now
  // asserts. Both live in the field-semantics owner, not here, so `smart-entry`
  // and `state validate` cannot drift apart about the same field.
  // `leadingCalendarDate` wraps `isRealCalendarDate`, which smart-entry calls
  // directly — one predicate, two callers, no copies.
  isUnfilledFieldValue,
  leadingCalendarDate,
  stateFieldContinuation,
  editedLineContinuation,
  insertMissingSessionFields,
  readableEditedBoldLabel,
  FIELD_LINE_BREAK_RE,
  markdownFencedBlocks,
  maskFencedLines,
  writeOutsideFences,
  readableBoldLabels,
  stateReplaceField,
  KNOWN_TEMPLATE_DEFAULTS,
  stateReplaceFieldIfTemplate,
  stateCurrentPositionSlice,
  isSessionHeading,
  isSessionContinuityHeading,
  stateSessionSpan,
  sessionFieldScope,
  type OpenPhases,
  type PhasesOnRecord,
  isStateEntryHeading,
  readStateDecisions,
  readStateBlockers,
  resolveStateSection,
  stateSectionName,
  stateParentLevel,
  isStateSectionTarget,
  stripPlaceholderLines,
  scaffoldStateListSection,
  appendStateEntry,
  removeStateEntries,
  insertStateTableRow,
} from './state-document.cjs';
import type {
  StateEntryKind, StateSectionTarget, StateSectionSpan, StateSectionOperation, StateSectionOperationResult,
} from './state-document.cjs';
import { tokenizeHeadings, collectSection, collectSections, replaceSection, stripFencedCode, maskFences } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { updateTableCell, deleteTableRow, insertTableRow, splitTableRow, isDelimiterRow, matchTableSchema, escapeCell } from './markdown-table.cjs';
import { textEncodingError } from './validate.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import healthDiagnosticTypesMod = require('./health-diagnostic-types.cjs');
const { SEVERITY, adviseRemedy } = healthDiagnosticTypesMod;
type Severity = healthDiagnosticTypesMod.Severity;
type Diagnostic = healthDiagnosticTypesMod.Diagnostic;

// ─── Types ────────────────────────────────────────────────────────────────────

// Local frontmatter type alias matching frontmatter.cts so we can call reconstructFrontmatter
type FrontmatterValue = string | string[] | Record<string, unknown>;
type Frontmatter = Record<string, FrontmatterValue>;

interface StateLockClock {
  now(): number;
  sleep(ms: number): void;
}

/**
 * ADR-3473 §8.7 (#3872): the transaction's pre-write snapshot, threaded from
 * `applyPostSyncPreservation` to `reconcileReportedFields` via
 * `ReadModifyWriteOptions.preWriteState` (see that field's own docstring for
 * the out-param idiom). `bodyDeltas` is the SAME pre/post body-source map
 * `applyPostSyncPreservation` builds for preservation — reused (not
 * re-derived) as the "did THIS write's own transform actually change the
 * body source" signal for every `FRONTMATTER_BODY_SOURCE` key, since those
 * keys are re-derived into frontmatter from the body on EVERY write
 * regardless of whether this write touched them (see
 * `computeChangedFrontmatterFields`'s docstring for why a raw frontmatter
 * diff over-reports for this key set).
 */
interface StatePreWriteSnapshot {
  fm?: Record<string, unknown>;
  body?: string;
  bodyDeltas?: Record<string, { pre: string | null; post: string | null }>;
  /** #7455: the frontmatter the write derived, before preservation. Filled only with `divergedFields`. */
  derivedFm?: Record<string, unknown>;
}

interface ReadModifyWriteOptions {
  /** A function is asked after the transform ran, for a caller whose transform decides what it changes (#6389). */
  resync?: boolean | (() => boolean);
  /** #2440: when true, total_plans/total_phases take derived values even under !resync. */
  deriveProgressKeys?: boolean;
  /**
   * #2736: intent-first frontmatter values forwarded to syncStateFrontmatter.
   * Transition adapters that already hold the exact value (e.g. beginPhase's
   * display name) pass it here so the lossy body-prose re-derivation can never
   * destroy information the transition just resolved.
   */
  authoritativeFm?: Record<string, unknown>;
  /**
   * ADR-3408 §8.5 (D4): out-param, forwarded straight through to
   * `syncAndPreserveStateMd` — every frontmatter field name whose value
   * preservation restored over a disagreeing freshly-derived one during THIS
   * write. Callers that supply an array here can fold it into their own
   * report (see `reconcileReportedFields`) so a preserved field the caller's
   * transform never named is still visible (#3345's direction). Omit for
   * callers that do not report per-field arrays; costs nothing extra.
   */
  divergedFields?: string[];
  /**
   * ADR-3473 §8.6 (found while diagnosing a regression against the
   * pre-existing #3242 "resyncs progress frontmatter from the updated body"
   * spec): true ONLY when `resync` was set to true BECAUSE the caller
   * explicitly named a progress-affecting field (`Progress`, `Total Plans in
   * Phase`, `Total Phases` — see `shouldResyncStateProgress`), as opposed to
   * `resync` defaulting true for an unrelated write (e.g. `state
   * add-decision`, `state advance-plan`). The `preserve-always` /
   * `progress-ratchet` unmeasured-scan guard (`applyPreserveAlways`,
   * state-transition.cts) exists to stop an INCIDENTAL resync from dropping a
   * real curated block when the disk scan measured nothing (#3756, an
   * archived-milestone side effect nobody asked for). It must NOT also block
   * a write the user pointed AT `progress` on purpose — `preserve-always`'s
   * own contract is "never overwrite unless the caller explicitly names this
   * field" (FIELD_CLASSIFICATION doc comment), and `state update Progress` /
   * `state patch Progress=...` are exactly that explicit naming. Set only by
   * `cmdStateUpdate` / `cmdStatePatch`, the only two call sites where
   * `resync` is driven by `shouldResyncStateProgress` rather than defaulting.
   */
  explicitProgressField?: boolean;
  /** #7455: the percent the caller named on the `Progress` field, if it did. */
  namedPercent?: number;
  /**
   * #7266: true only when the write named `Progress` itself. Naming another progress field still
   * keeps a withheld percent while the four counters are unchanged.
   */
  explicitPercentRefresh?: boolean;
  /**
   * ADR-3473 §8.7 (issue #3872): caller-allocated out-param, following the
   * SAME idiom as `divergedFields` above (caller allocates an empty box,
   * the pipeline fills it) — `applyPostSyncPreservation` populates `.fm`
   * with the transaction's OWN pre-write snapshot (`transaction.snapshot`,
   * the exact object `openStateTransaction`/`rebuildStateTransaction` was
   * constructed with — never a second `extractFrontmatter` derivation of
   * `originalContent`, which is the divergence this epic exists to remove)
   * and `.body` with the pre-write BODY (`stripFrontmatter(originalContent)`)
   * that the body-label comparison in `reconcileReportedFields` needs and
   * the frontmatter snapshot does not carry. Left entirely `undefined` when
   * `readModifyWriteStateMd`'s own #948 no-op guard fires (the transform's
   * raw output was byte-identical to the input, so nothing was ever
   * synced/preserved/written) — a consumer must treat "unset" as "nothing
   * changed", never coerce it to an empty snapshot (an empty `{}` would
   * make every already-persisted key look newly ADDED per §8.7's diff).
   */
  preWriteState?: StatePreWriteSnapshot;
  /**
   * #5831: called, while the STATE.md lock is still held, when syncing or
   * writing STATE.md throws after `transformFn` returned. Lets a transform
   * that already wrote a sidecar file (prune's STATE-ARCHIVE.md) roll it back
   * under the same lock. The original error is rethrown afterwards unless the
   * callback throws a replacement.
   */
  onWriteFailure?: (err: unknown) => void;
  /**
   * #5831: write STATE.md with the seam's atomic mode (temp file + rename, no
   * truncating direct-write fallback), so a failed write leaves STATE.md's
   * previous bytes in place. Set by prune, whose entries may otherwise exist
   * in no file; other callers keep the default write.
   */
  atomicWrite?: boolean;
  /**
   * #5120: called after a successful write, while the STATE.md lock is still held,
   * with the bytes STATE.md holds then (read back, so they are the seam's bytes, not the string
   * handed to it), or `null` when that read fails. Not called for a no-op
   * transform (#948) or a write that threw.
   */
  onWritten?: (written: Buffer | null) => void;
}

/**
 * #3408 review (close-known-limits): options for `applyPostSyncPreservation`
 * and `syncAndPreserveStateMd` — replaces the 8-positional-parameter
 * signatures (a Data Clump / out-param smell flagged in review and deferred
 * pending "a third consumer"; `cmdMilestoneComplete` is that third consumer).
 * Same shape as `ReadModifyWriteOptions` minus `resync` being required here
 * (every existing call site already passes it explicitly) — derived below
 * so the two interfaces cannot drift out of hand-sync.
 *
 * `divergedFields` (ADR-3408 §8.5 D4) stays an out-param (not a return
 * value) deliberately: converting it ripples into every caller's control
 * flow for no behavior change.
 */
type StatePreservationOptions = Omit<ReadModifyWriteOptions, 'resync' | 'onWriteFailure' | 'atomicWrite' | 'onWritten'> & {
  resync: boolean;
  /** #7266: set by `syncAndPreserveStateMd` from the derivation it just ran. */
  percentWithheld?: boolean;
  /** #7266: set by `syncAndPreserveStateMd` when no disk scan ran. */
  unscanned?: boolean;
  /** Gives the git head to stamp, so two syncs of one write can share one reading. */
  readHead?: () => string | null;
};

/**
 * #7266: out-param of `buildStateFrontmatter`: did an incomplete scope withhold the percent, and
 * did no disk scan run at all? When a scan ran, also what it saw (#7455): a caller reads the
 * evidence of its own call, never of an earlier one.
 */
type ScopeReport = {
  percentWithheld?: boolean; unscanned?: boolean; openPhases?: OpenPhases; declaredNamed?: boolean;
  readHead?: () => string | null;
  /** #7455: phase folders the walk could not list, and a walk that found only an empty archive. */
  unreadableDirs?: string[]; archivedEmpty?: boolean;
};

interface StateRecordMetricOptions {
  phase: string;
  plan: string;
  duration: string;
  tasks?: string | number;
  files?: string | number;
}

interface StateAddDecisionOptions {
  phase?: string;
  summary?: string;
  summary_file?: string;
  rationale?: string;
  rationale_file?: string;
}

interface StateAddBlockerOptions {
  text?: string;
  text_file?: string;
}

interface StateAddRoadmapEvolutionOptions {
  phase?: string;
  action?: string;
  after?: string;
  note?: string;
  note_file?: string;
  urgent?: boolean;
}

/** #6796: who is calling — an explicit `--session` (never a terminal), and an optional role label. */
interface StateSessionIdentityOptions {
  session?: string | null;
  role?: string | null;
  role_id?: string | null;
}

interface StateRecordSessionOptions extends StateSessionIdentityOptions {
  stopped_at?: string;
  resume_file?: string | null;
  /** `state session-resume` reuses this transaction and prints its own payload. */
  silent?: boolean;
}

interface StateSnapshotSession {
  last_date: string | null;
  stopped_at: string | null;
  resume_file: string | null;
}

interface StatePruneOptions {
  /** K, read by parseKeepRecent on the phase-only and the quick path alike, so null is refused on both. */
  keepRecent?: number | string;
  /** #6389: keep the last N Quick Tasks rows (parseKeepRecentQuick: a whole number >= 0); absent = the phase-only prune. */
  keepRecentQuick?: number | string;
  dryRun?: boolean;
  silent?: boolean;
}

interface StateRebuildOptions {
  dryRun?: boolean;
  verbose?: boolean;
  silent?: boolean;
}

interface StateSyncOptions {
  verify?: boolean;
}

/** What `cmdStatePrune` returns (and emits, apart from `pruned` on the not-found error). */
interface StatePruneResult {
  pruned: boolean;
  error?: string;
  reason?: string;
  dry_run?: boolean;
  /** #6389: null when a --keep-recent-quick run ran no phase part. */
  cutoff_phase?: number | null;
  /** #6389: null when a --keep-recent-quick run was not given --keep-recent. */
  keep_recent?: number | null;
  /** #6389: only on a --keep-recent-quick run. */
  keep_recent_quick?: number;
  sections?: Array<{ section: string; entries_archived?: number; entries_would_archive?: number }>;
  total_would_archive?: number;
  total_archived?: number;
  note?: string;
  archive_file?: string | null;
}

interface PrunedSection {
  section: string;
  count: number;
  lines: string[];
  /** #6389: the Quick Tasks table header and delimiter, copied before the moved rows; never counted or matched. */
  head?: string[];
}

const STATE_PROGRESS_RESYNC_FIELDS = new Set([
  'Progress',
  'Total Plans in Phase',
  'Total Phases',
]);

function shouldResyncStateProgress(fields: Iterable<string>): boolean {
  // #7459: field names are read case-insensitively everywhere, here too.
  const names = new Set([...STATE_PROGRESS_RESYNC_FIELDS].map((name) => name.toLowerCase()));
  for (const field of fields) {
    if (names.has(field.toLowerCase())) {
      return true;
    }
  }
  return false;
}

// ─── Cache ────────────────────────────────────────────────────────────────────

// Cache disk scan results from buildStateFrontmatter per process (#1967).
// Avoids re-reading N+1 directories on every state write when the phase structure
// hasn't changed within the same gsd-tools invocation. The key holds the phases
// directory, the phase-id convention and the milestone values (#7266: the stored
// milestone, an explicit null, the asserted version), not the four stored
// counters: a call with another milestone never reads this withhold decision.
const _diskScanCache = new Map<string, {
  // #3354: null is the milestoned-but-unbounded WITHHOLD sentinel — the scan
  // refused to substitute the on-disk dir count for a rejected whole-document
  // ROADMAP total, so the caller must keep the pre-existing value (stored
  // frontmatter, body annotation) or omit the key. Never a scan result.
  totalPhases: number | null;
  // #4094: the three sibling counters carry the same null WITHHOLD sentinel
  // under the same condition — they come from the identical phaseDirs walk,
  // so when the walk's scope is untrustworthy they are withheld together.
  completedPhases: number | null;
  totalPlans: number | null;
  completedPlans: number | null;
  milestoneBounded: boolean;
  // #6279: false only when the milestone-scoped walk found no phase dir AND
  // `.planning/milestones/<asserted milestone>-phases/` exists (the shape
  // `milestone complete` leaves: an empty `.planning/phases/`). The plans
  // were moved, not measured, so the caller keeps stored total_plans /
  // completed_plans when it has them, as an absent phases directory does.
  plansMeasured: boolean;
  // #3217 (ADR-3180 §7.6 rule 4, finding 1): the real `listMilestonePhaseDirs`
  // scope for `allMatchingDirs` below, threaded through the cache so the
  // percent computation at the bottom of buildStateFrontmatter can gate on it
  // instead of hardcoding SCOPE.COMPLETE. Distinct from `milestoneBounded`
  // (a heading-existence guard, #1761) — this one is disk-readability.
  phaseDirScope: Scope;
  // #7455: what the walk saw of the open phases, for the composed percent.
  // Undefined when the counts are withheld. Never persisted.
  openPhases: OpenPhases | undefined;
  // #7455: the completed count holds only phases this milestone declares.
  declaredNamed: boolean;
  unreadableDirs: string[];
}>();

/**
 * #7455: the phase counts the frontmatter of `content` would derive now, for a
 * transition that writes them into the body. null when the scan derives none.
 */
function phasesOnRecord(content: string, ctx: ProjectContext): PhasesOnRecord | null {
  const stored = extractFrontmatter(content) as Record<string, unknown>;
  const report: ScopeReport = {};
  const built = buildStateFrontmatter(stripFrontmatter(content), ctx,
    typeof stored.milestone === 'string' ? stored.milestone : null,
    undefined, undefined, undefined, undefined, isMilestoneExplicitlyNull(stored), report, true);
  const progress = built.progress as Record<string, unknown> | undefined;
  const completed = toFiniteNumber(progress?.completed_phases);
  const total = toFiniteNumber(progress?.total_phases);
  const named = report.declaredNamed === true;
  return completed === null || total === null ? null : { completed, total, named };
}

// #6332: the cache is per invocation. The binary gets that for free from its
// one-call process; an in-process caller gets it from this reset.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- invocation-scope.cjs is an export= CommonJS module
import invocationScopeMod = require('./invocation-scope.cjs');
invocationScopeMod.registerInvocationReset('state.diskScanCache', () => { _diskScanCache.clear(); });

// Track all lock files held by this process so they can be removed on exit.
// process.on('exit') fires even on process.exit(1), unlike try/finally which is
// skipped when error() calls process.exit(1) inside a locked region (#1916).
const _heldStateLocks = new Set<string>();
process.on('exit', () => {
  for (const lockPath of _heldStateLocks) {
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
});

// ---------------------------------------------------------------------------
// Lock liveness probe (test seam) — audit M1
//
// mtime is a LEAKY proxy for "the holder is still alive": a live-but-slow writer
// whose critical section runs past staleThresholdMs ages out and a waiter would
// steal its lock → two writers in STATE.md's read-modify-write window → lost
// update / corruption (the recurring #500/#905/#1230 family). The real signal —
// process.kill(pid, 0) — is already used by capability-lock.cts. We backport it
// here. The indirection lets unit tests inject a deterministic isPidAlive without
// real pids (mirrors capability-lock's _lockProbes / _setLockProbes seam).
// ---------------------------------------------------------------------------

/** Is `pid` a live process? process.kill(pid, 0) succeeds for a live (signalable) process. */
function _realIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true; // signalable → alive
  } catch (err) {
    // EPERM = process exists but we cannot signal it (still ALIVE). ESRCH = gone.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const _stateLockProbes: { isPidAlive: (pid: number) => boolean } = { isPidAlive: _realIsPidAlive };

// ---------------------------------------------------------------------------
// State-lock test hooks (test seam) — audit M8 / M9
//
// Both M8 (scan-before-lock TOCTOU in writeStateMd) and M9 (orphan empty lock +
// fd leak on a recoverable writeSync/closeSync error in acquireStateLock) are
// concurrency / resource-safety issues a single-threaded test cannot otherwise
// observe. These purpose-built hooks make the failure windows deterministic
// (mirrors the M1 _setLockProbes seam above):
//
//   afterAcquire(lockPath)  — fired inside writeStateMd immediately AFTER the lock
//     is acquired. A test can mutate the disk here (simulate a concurrent writer
//     landing in the scan→lock window) to prove the disk scan runs INSIDE the lock.
//   simulateWriteError      — a ONE-SHOT errno string. When set, the next writeSync
//     inside acquireStateLock throws it (and the hook self-clears), forcing the
//     openSync-succeeds-then-write-fails cleanup path without an OS-level fault.
//   onLoopIteration(ctx)    — fired at the TOP of each acquireStateLock retry
//     iteration so a test can snapshot whether an orphan lock is stranded.
//   beforeSteal(ctx)        — fired AFTER the steal decision but BEFORE the identity
//     re-confirm + atomic rename-steal. A test can recreate a fresh lock here to
//     simulate a racer winning the steal in the decision→steal gap, proving the
//     identity re-confirm aborts a double-steal (PR #1532 review window b).
//
// All hooks default to no-ops; real callers are byte-for-behaviour unchanged.
// ---------------------------------------------------------------------------
interface StateLockTestHooks {
  afterAcquire?: (lockPath: string) => void;
  simulateWriteError?: string | null;
  onLoopIteration?: (ctx: { iteration: number }) => void;
  beforeSteal?: (ctx: { lockPath: string }) => void;
}
const _stateLockTestHooks: StateLockTestHooks = {};

/**
 * Consume the one-shot simulateWriteError errno, if set. Returns an Error with the
 * configured `.code` and self-clears so only the NEXT writeSync throws (the retry
 * then succeeds). Returns null when no injection is pending.
 */
function _consumeSimulatedWriteError(): NodeJS.ErrnoException | null {
  const code = _stateLockTestHooks.simulateWriteError;
  if (!code) return null;
  _stateLockTestHooks.simulateWriteError = null; // one-shot
  const e = new Error('simulated writeSync failure (' + code + ')') as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

function _stateLockIsPidAlive(pid: number): boolean {
  return _stateLockProbes.isPidAlive(pid);
}

/**
 * Is the holder recorded in the lock body VERIFIED-LIVE? The STATE.md lock body is
 * a bare pid (written at acquire time). Returns true ONLY when the body parses to a
 * positive integer pid AND that pid signals alive. A garbage / non-numeric / legacy
 * body (or a dead pid) is NOT verified-live, so the lock stays stealable — corrupt
 * locks never block forever, and a live holder is never stolen.
 */
function _stateHolderVerifiedLive(lockPath: string): boolean {
  const pid = _stateLockBodyPid(lockPath);
  return pid !== null && _stateLockIsPidAlive(pid);
}

/**
 * Three-way classification of a lock body read (issue #3057 B2): a pid that
 * parses cleanly, a body that reads but is empty/garbage/non-numeric, or a
 * body that could not be READ at all (I/O fault — permission error, transient
 * NFS/overlay-fs hiccup, mid-rename, etc.). The third case is NOT the same as
 * the second: an unreadable body tells us nothing about whether the lock is
 * fresh, stale, or actively held mid-write by a live process whose file the
 * fault merely prevented us from reading. Collapsing it into "empty" would
 * make it eligible for the short fresh-create-floor steal window, which can
 * rob an active holder purely because of a transient read fault.
 */
type LockBodyStatus =
  | { kind: 'pid'; pid: number }
  | { kind: 'empty' }
  | { kind: 'unreadable' };

/**
 * Read + classify the lock body at `lockPath`. See `LockBodyStatus` for the
 * three-way distinction the steal decision in `acquireStateLock` relies on.
 */
function _stateLockBodyStatus(lockPath: string): LockBodyStatus {
  let body: string;
  try {
    // Only a regular file is opened: reading a FIFO with no writer blocks past the lock budget.
    if (!fs.lstatSync(lockPath).isFile()) return { kind: 'unreadable' };
    const bytes = platformReadBytesSync(lockPath, { noFollow: true });
    if (bytes === null) return { kind: 'unreadable' };
    body = bytes.toString('utf-8');
  } catch {
    return { kind: 'unreadable' };
  }
  const trimmed = body.trim();
  const pid = parseInt(trimmed, 10);
  if (!Number.isInteger(pid) || pid <= 0 || String(pid) !== trimmed) return { kind: 'empty' };
  return { kind: 'pid', pid };
}

/**
 * Parse the lock body to its recorded pid, or null when the body is empty / non-numeric
 * / unreadable (legacy or mid-creation). Distinguishing a COMPLETE dead-pid body (steal
 * promptly) from an EMPTY/unparseable one (the create→write window — do not steal while
 * fresh) is what `_stateHolderVerifiedLive` alone cannot express, so the steal decision
 * in acquireStateLock reads the pid directly (PR #1532 review, window a).
 *
 * NOTE: this collapses "genuinely empty" and "unreadable" to the same `null` —
 * that is fine for `_stateHolderVerifiedLive` (both mean "not verified-live"
 * either way), but the STEAL-TIMING decision must not make that same
 * collapse (#3057 B2) and reads `_stateLockBodyStatus` directly instead.
 */
function _stateLockBodyPid(lockPath: string): number | null {
  const status = _stateLockBodyStatus(lockPath);
  return status.kind === 'pid' ? status.pid : null;
}

// Monotonic sequence for unique stale-steal rename targets (no crypto dependency).
let _stateStealSeq = 0;

// The `byPhaseTablePattern` regex hoisted here for #320 (canonical-column-
// ORDER-only By-Phase table match) is retired (#2245 audit): its last caller
// — updatePerformanceMetricsSection's row-INSERT branch — now locates the
// table via findTableStartOffset/insertTableRow, name-addressed and
// header-order-agnostic like the update/sum halves of the same function.

function cmdStateLoad(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateLoad');
  const config = loadConfig(ctx);
  const paths = planningPaths(ctx);
  const planDir = paths.planning;

  const stateRaw = platformReadSync(path.join(planDir, 'STATE.md')) || '';

  const configExists = fs.existsSync(path.join(planDir, 'config.json'));
  const roadmapExists = fs.existsSync(path.join(planDir, 'ROADMAP.md'));
  const stateExists = stateRaw.length > 0;

  const result = {
    // The loader's values are what the integrations use; only the printed copy is masked.
    config: maskConfigSecrets(config),
    state_raw: stateRaw,
    state_exists: stateExists,
    roadmap_exists: roadmapExists,
    config_exists: configExists,
    // #2376: absolute (anchored on cwd), not orchestrator-cwd-relative — a
    // spawned subagent's own cwd may differ from the orchestrator's.
    // #3149: debug.md now has its own `init.debug` entry point and reads this
    // field from there, not from `state load`. This stays on the state.load
    // bundle regardless: it is a shipped query surface with its own test anchor
    // (tests/state.test.cjs), so narrowing it would break unseen consumers for
    // no gain (Hyrum's Law). Both emit the SAME `planningPaths(cwd).debug`.
    debug_dir: toPosixPath(paths.debug),
  };

  // For --raw, output a condensed key=value format
  if (raw) {
    const c = maskConfigSecrets(config) as Record<string, string | boolean | undefined>;
    const lines = [
      `model_profile=${c['model_profile']}`,
      `commit_docs=${c['commit_docs']}`,
      `branching_strategy=${c['branching_strategy']}`,
      `phase_branch_template=${c['phase_branch_template']}`,
      `milestone_branch_template=${c['milestone_branch_template']}`,
      `parallelization=${c['parallelization']}`,
      `research=${c['research']}`,
      `plan_checker=${c['plan_checker']}`,
      `verifier=${c['verifier']}`,
      `config_exists=${configExists}`,
      `roadmap_exists=${roadmapExists}`,
      `state_exists=${stateExists}`,
    ];
    process.stdout.write(lines.join('\n'));
    throw new ExitError(0);
  }

  output(result, false, undefined);
}

function cmdStateGet(ctx: ProjectContext, section: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateGet');
  const statePath = planningPaths(ctx).state;
  const content = platformReadSync(statePath);
  if (content === null) {
    error('STATE.md not found');
    return;
  }
  {

    if (!section) {
      output({ content }, raw, content);
      return;
    }

    // Try to find markdown section or field
    const fieldEscaped = escapeRegex(section);

    // Check for **field:** value (bold format)
    const boldPattern = new RegExp(`^[ \\t]*\\*\\*${fieldEscaped}:\\*\\*[ \\t]*(.*)`, 'im');
    const boldMatch = content.match(boldPattern);
    if (boldMatch) {
      output({ [section]: boldMatch[1].trim() }, raw, boldMatch[1].trim());
      return;
    }

    // Check for field: value (plain format)
    const plainPattern = new RegExp(`^${fieldEscaped}:\\s*(.*)`, 'im');
    const plainMatch = content.match(plainPattern);
    if (plainMatch) {
      output({ [section]: plainMatch[1].trim() }, raw, plainMatch[1].trim());
      return;
    }

    // Check for a heading of level 2 or deeper with that name (case-insensitive; fence-aware).
    // #6388: the section ends at the next heading of its own level or higher, and also at a
    // level-3 heading, where the state writers (add-decision, add-blocker, resolve-blocker:
    // `resolveStateSection`) end it — add-decision's `## Decisions` and add-blocker's `### Blockers`
    // are siblings. A level-4 or deeper subheading stays in the section.
    const wanted = section.trim().toLowerCase();
    const target = tokenizeHeadings(content).find((h) => h.level >= 2 && h.text.toLowerCase() === wanted);
    if (target) {
      const found = collectSection(content, (h) => h.line === target.line, { stopAtLevel: Math.max(target.level, 3) });
      const body = found ? found.body.trim() : '';
      output({ [section]: body }, raw, body);
      return;
    }

    output({ error: `Section or field "${section}" not found` }, raw, '');
  }
}

/**
 * #4926: cap on a `--<flag>-file` text input. Twice the 128 KiB one argv string
 * can carry on Linux, so the file form never takes less than the inline form,
 * and the entry echoed back on stdout stays small.
 */
const TEXT_FILE_MAX_BYTES = 256 * 1024;

/**
 * Resolve a text argument that may instead be supplied as a file (`--<flag>`
 * or `--<flag>-file`).
 *
 * #4926: the file is a read-once INPUT — its contents are copied into
 * STATE.md and the path itself is never written, recorded, or resolved
 * again — so it is not a project-write resource and is not confined to the
 * project root. A scratch file from an agent's temp directory is accepted.
 * A relative path still resolves against the project root.
 *
 * A file that cannot be read is a caller error and goes through the fault
 * path — stderr, non-zero exit (USAGE), `--json-errors` envelope — rather than
 * an `{ added: false }` payload at exit 0 that a shell caller gating on `$?`
 * reads as success while nothing was written.
 *
 * An unconfined path is hostile input, so the read goes through
 * `readSmallRegularFile`: a FIFO, a device (`/dev/zero`, a piped `/dev/stdin`)
 * or a directory is refused without blocking, and a file over
 * TEXT_FILE_MAX_BYTES is refused without being read.
 */
function readTextArgOrFile(ctx: ProjectContext, value: string | undefined, filePath: string | undefined, flag: string): string | undefined {
  const cwd = ctx.projectRoot;
  if (!filePath) return value;

  const refuse = (why: string | undefined): never => error(
    `--${flag}-file could not be read: ${formatDiagnosticToken(filePath)}${why ? ` (${why})` : ''}`,
    ERROR_REASON.USAGE,
  );

  let content: string | null;
  try {
    content = readSmallRegularFile(path.resolve(cwd, filePath), TEXT_FILE_MAX_BYTES);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EFBIG') return refuse(`larger than ${TEXT_FILE_MAX_BYTES} bytes`);
    if (code === 'EISDIR' || code === 'ENXIO') return refuse('not a regular file');
    return refuse(code);
  }
  if (content === null) return refuse('ENOENT');
  return content.trimEnd();
}

function cmdStatePatch(ctx: ProjectContext, patches: Record<string, string>, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStatePatch');
  // Validate all field names before processing
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { validateFieldName } = require('./security.cjs') as { validateFieldName(field: unknown): { valid: boolean; error?: string } };
  for (const field of Object.keys(patches)) {
    const fieldCheck = validateFieldName(field);
    if (!fieldCheck.valid) {
      error(`state patch: ${fieldCheck.error as string}`);
    }
    // #4998: as for `state update` — refused up front rather than listed
    // under `failed` with no reason.
    if (FIELD_LINE_BREAK_RE.test(`${patches[field]}`)) {
      error(`state patch: the value for "${field}" must be a single line (no CR, LF, U+2028 or U+2029)`);
    }
  }

  const statePath = planningPaths(ctx).state;
  const fields = Object.keys(patches);
  // #7459: with no STATE.md every field declines, and no lock is taken.
  if (!fs.existsSync(statePath)) {
    output({ updated: [], failed: fields, reasons: Object.fromEntries(fields.map((field) => [field, explainUpdateFailure(field)])) }, raw, 'false');
    return;
  }
  try {
    const shouldResync = shouldResyncStateProgress(fields);

    // ADR-1769 Phase 6: dispatches to the STATE.md Transition Module. The
    // per-patch stateReplaceField loop is the pure `patchCore` in
    // src/state-transition.cts. `applyStateWriteIntent` owns the lock, the
    // post-sync preservation and the verification (#7459). Field-name validation
    // (security) and the resync-progress decision stay in this adapter.
    const divergedFields: string[] = [];
    // ADR-3473 §8.7 (#3872): caller-allocated out-param, filled with the
    // transaction's own pre-write snapshot + body by `applyPostSyncPreservation`.
    const preWriteState: StatePreWriteSnapshot = {};
    const { data } = writeStateDeclared('patch', ctx, statePath, {
      assertions: fields.map((field) => fieldAssertion(field)),
      subject: stateSectionSubject(statePath),
      changes: [{ op: 'transition', transition: { kind: 'patch', patches } }],
      expected: 'transition',
      sync: {
        resync: shouldResync,
        explicitProgressField: shouldResync,
        explicitPercentRefresh: fields.some(isProgressField),
        namedPercent: namedProgressPercent(patches),
      },
    }, { divergedFields, preWriteState });
    const precomputed = data as { updated: string[]; written: Record<string, string> };

    // ADR-3408 §8.4 (D4, fix(#3351) generalized — see `reconcileReportedFields`):
    // patchCore's bookkeeping says whether the stateReplaceField text-replace
    // MATCHED — but its plain-line pattern (`m` flag over the full document)
    // can match the YAML frontmatter line for a lower-cased key, and the write
    // pipeline (syncStateFrontmatter re-derivation + the FIELD_CLASSIFICATION
    // preservation rows) then discards or restores that text before the file is
    // saved. A field is only reported `updated` when its post-write on-disk
    // value equals what THIS transform actually wrote (the frontmatter key
    // when present, else the body field — the legitimate working case for
    // state.patch is display-cased BODY fields — Status, Current Plan, Phase —
    // which are never frontmatter keys). Also folds in any field
    // `applyStatePreservation` restored that this patch never named at all
    // (#3345's direction), a case the pre-#3471 version of this command never
    // covered.
    const reconciled = reconcileReportedFields(statePath, preWriteState, precomputed.updated, divergedFields, NO_SECTION_TARGETS, true);
    // #4488, as in cmdStateUpdate: a field patchCore matched that already held
    // the value changes no byte, so the reconcile above (which asks "what
    // changed") drops it — alone (no snapshot at all) or beside a field that
    // did change. It is updated when the persisted value is the one patchCore
    // wrote; a value the write pipeline discarded still differs and stays
    // failed (trek-e review 5593733001, Minor 3).
    // Two spellings of one name write one line, which holds the last one's value.
    const lastWritten = (field: string): string => precomputed.written[
      precomputed.updated.filter((other) => other.toLowerCase() === field.toLowerCase()).at(-1) as string];
    // #7459: `Progress` is a recounted field, so it is judged by what the file
    // holds rather than by whether a byte changed.
    const recounted = new Map(precomputed.updated.filter(isProgressField)
      .map((field) => [field, judgeProgressWrite(statePath, field, lastWritten(field))]));
    // #7459: a named field counts only when the file holds what was written for it.
    const held = new Set(precomputed.updated.filter((field) => (recounted.has(field)
      ? recounted.get(field)?.reason === undefined
      : persistedHoldsWritten(statePath, field, lastWritten(field)))));
    const alreadyHeld = [...held].filter((field) => !STATE_UPDATED_PROVENANCE_EXCLUSION.includes(field));
    // The named fields whose line changed come first, also where the reader does
    // not read the line; then the reconcile's; a field held as it was goes last.
    const persistedBody = stripFrontmatter(platformReadSync(statePath) || '');
    const moved = precomputed.updated.filter((field) => reconciled.includes(field) || (held.has(field) && preWriteState.body !== undefined
      && stateWriterLineValue(preWriteState.body, field, true) !== stateWriterLineValue(persistedBody, field, true)));
    const updated = [...new Set([...moved, ...reconciled, ...alreadyHeld])]
      .filter((field) => !fields.includes(field) || held.has(field));
    const updatedSet = new Set(updated);
    const failed = fields.filter((field) => !updatedSet.has(field));
    // #6506: a field that was not written says why, as `state update` does (#3699); the key is absent when nothing failed.
    const results: { updated: string[]; failed: string[]; reasons?: Record<string, string> } = { updated, failed };
    if (failed.length > 0) {
      results.reasons = Object.fromEntries(failed.map((field) => [field, recounted.get(field)?.reason ?? explainUpdateFailure(field)]));
    }

    output(results, raw, results.updated.length > 0 ? 'true' : 'false');
  } catch (err) {
    // A refusal has printed its own message.
    if (err instanceof ExitError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      error(`state patch: ${err instanceof Error ? err.message : String(err)}`);
    }
    error('STATE.md not found');
  }
}

/**
 * The value on the line the writer takes for `field`, or null. With
 * `sessionScope`, a session field's line is taken from the session section.
 */
function stateWriterLineValue(body: string, field: string, sessionScope = false): string | null {
  const lines = (sessionScope && stateTransitionMod.isSessionScopedBodyField(field)
    ? sessionFieldScope(body) : maskFences(body).masked).split('\n');
  return stateTransitionMod.stateReplacedFieldValue(stateLabelLines(lines, [field]).map((i) => lines[i]).join('\n'), field);
}

/**
 * #6922: true when the persisted file holds the value the transition wrote. A
 * body field is read from the line the write replaces.
 */
function persistedHoldsWritten(statePath: string, field: string, written: string): boolean {
  const persisted = platformReadSync(statePath) || '';
  const fm = extractFrontmatter(persisted, statePath) as Record<string, unknown>;
  const body = stripFrontmatter(persisted);
  // The field reader takes no empty value, so one is read from the line the writer takes.
  if (written.trim() === '') {
    const line = stateWriterLineValue(body, field, true);
    if (line !== null) return line === '';
  }
  // The write runs with fenced blocks hidden, so the probe does too.
  const onDisk = (stateTransitionMod.isSessionScopedBodyField(field) ? null : stateWriterLineValue(body, field))
    ?? readStateTarget(fm, body, field, NO_SECTION_TARGETS, true);
  return onDisk?.trim() === written.trim();
}

/**
 * The assertion for a field the caller named. The expected value is taken from
 * what the transition writes; `Progress` is recounted, so it may not land.
 */
function fieldAssertion(field: string): stateTransitionMod.StateFieldAssertion {
  return { field, requirement: isProgressField(field) ? 'best-effort' : 'required', prior: 'none' };
}

function isProgressField(field: string): boolean {
  return field.toLowerCase() === 'progress';
}

/**
 * Whether the reader reads the line the writer takes for `field`, whatever that
 * line holds: it does not read a colon outside the bold.
 */
function stateReadsLineForm(body: string, field: string): boolean {
  const lines = maskFences(body).masked.split('\n');
  const probed = stateReplaceField(stateLabelLines(lines, [field]).map((i) => lines[i]).join('\n'), field, '0%');
  return probed === null || stateExtractField(maskClosedFences(probed), field) === '0%';
}

/** #7459: the frontmatter keys each field's line feeds, its own key first. */
const STATE_LINE_KEYS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ['current phase', ['current_phase']],
  ['current phase name', ['current_phase_name']],
  ['phase', ['current_phase', 'current_phase_name']],
  ['current plan', ['current_plan']],
  ['total phases', ['progress.total_phases']],
  ['status', ['status']],
  ['last activity', ['last_activity', 'last_activity_desc']],
  ['last activity description', ['last_activity_desc']],
  ['stopped at', ['stopped_at']],
  ['paused at', ['paused_at']],
]);

/** The labels of the lines the sync reads a key from, where the key is a field's own. */
const STATE_KEY_LABELS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ['current_phase', ['Current Phase', 'Phase']],
  ['current_phase_name', ['Current Phase Name', 'Phase']],
  ['current_plan', ['Current Plan']],
  ['progress.total_phases', ['Total Phases']],
  ['status', ['Status']],
  ['last_activity', ['Last Activity']],
  ['last_activity_desc', ['Last Activity Description', 'Last Activity']],
  ['stopped_at', ['Stopped At']],
  ['paused_at', ['Paused At']],
]);

/** The value `body` gives each of those keys, by the owners the sync asks. */
function stateBodyKeys(body: string, ctx: ProjectContext): ReadonlyMap<string, string | null | undefined> {
  const fields = readSyncBodyFields(body);
  const phase = bodyCurrentPhase(body, ctx, fields);
  const activity = bodyLastActivity(fields);
  return new Map([
    ['current_phase', phase.phase],
    ['current_phase_name', phase.name],
    ['current_plan', fields.currentPlan],
    ['progress.total_phases', fields.totalPhases],
    ['status', fields.status],
    ['last_activity', activity.date],
    ['last_activity_desc', activity.description],
    ['stopped_at', fields.stoppedAt],
    ['paused_at', fields.pausedAt],
  ]);
}

/**
 * The lines that name one of `labels` as a label: the only ones a field reader or
 * writer can take, so a long file is not parsed once per field.
 */
function stateLabelLines(lines: ReadonlyArray<string>, labels: ReadonlyArray<string>): number[] {
  const named = new RegExp(`(?:${labels.map(escapeRegex).join('|')})[ \\t]*(?::|\\*\\*|\\|)`, 'i');
  return lines.flatMap((line, i) => (named.test(line) ? [i] : []));
}

/** The line of `body` that a field command writes for `field`, or null; `masked` is its lines, fences blanked. */
function stateCommandLine(body: string, masked: ReadonlyArray<string>, field: string): number | null {
  const session = stateTransitionMod.isSessionScopedBodyField(field) ? matchSessionSpan(body) : null;
  const lines = session === null ? masked : maskFencedLines(session.body).split('\n');
  const named = stateLabelLines(lines, [field]);
  const text = `\n${named.map((i) => lines[i]).join('\n')}`;
  const marked = stateReplaceField(text, field, STATE_OWNER_MARK) ?? '';
  const at = marked.indexOf(STATE_OWNER_MARK);
  if (at < 0) return null;
  const before = session === null ? 0 : body.slice(0, session.bodyStart).split('\n').length - 1;
  // Counted in the marked text: the writer may add the blank after the label.
  return before + named[marked.slice(0, at).split('\n').length - 2];
}

/**
 * What a key is taken from: the sync of the copy (`sync`), the sync of the plain
 * spelling (`plain`), or, for a phase name no line gives, the stored value while
 * the number stays (`name`).
 */
type StateKeySource = 'sync' | 'plain' | 'name';

type StateWrittenLines = {
  readonly lines: ReadonlyArray<{ readonly field: string; readonly keys: ReadonlyArray<string> }>;
  /** Each key of those lines, and where its value comes from. */
  readonly sources: ReadonlyMap<string, StateKeySource>;
  /** The keys two lines give two values: refused where the sync differs from the written line. */
  readonly conflicts: ReadonlySet<string>;
  /** The bodies the copy is made of: the written lines readable, what they outrank blank. */
  readonly preBody: string;
  readonly postBody: string;
  /** The bodies as the plain spelling of the command has them: the written lines readable. */
  readonly plainPre: string;
  readonly plainPost: string;
};

/** #7459: `01` and `1` are one phase; only whole phase ids are read as one. */
function stateSamePhase(a: unknown, b: unknown): boolean {
  return samePhaseId(stateScalarString(a), stateScalarString(b));
}

/** #7459: whether two texts make the key one value, asked of the key's owner. */
function stateSameValue(key: string, a: string | null | undefined, b: string): boolean {
  if (a === b) return true;
  if (!a) return false;
  if (key === 'current_phase') return stateSamePhase(a, b);
  if (key === 'status') return normalizeStateStatus(a, null) === normalizeStateStatus(b, null);
  return key === 'progress.total_phases' && parseInt(a, 10) === parseInt(b, 10);
}

/**
 * #7459: for each key of a written line, what its value is taken from, asked of
 * what the lines say. A line is asked in the spelling the readers take, and one
 * without a value gives nothing. `Progress` is recounted and has its own rule.
 *
 * | the written lines give it | another line gives it | value |
 * |---|---|---|
 * | yes | no, or the same value of the key | the written one |
 * | yes | another value | the written line where the sync reads it, or where it alone stands in Current Position; else a conflict (a second key: the sync) |
 * | no | | what the sync makes of the plain spelling |
 *
 * A phase name that neither the written lines nor the sync's lines give goes
 * with its number.
 */
function stateWrittenLines(
  preBody: string,
  body: string,
  fields: ReadonlyArray<string>,
  emptyFields: ReadonlySet<string>,
  ctx: ProjectContext,
): StateWrittenLines {
  const masked = maskFencedLines(body).split('\n');
  const found = fields.flatMap((field) => {
    const keys = STATE_LINE_KEYS.get(field.toLowerCase());
    const at = keys === undefined ? null : stateCommandLine(body, masked, field);
    return keys === undefined || at === null ? [] : [{ field, keys, at }];
  });
  const sources = new Map<string, StateKeySource>();
  const conflicts = new Set<string>();
  if (found.length === 0) return { lines: found, sources, conflicts, preBody, postBody: body, plainPre: preBody, plainPost: body };
  const lines = body.split('\n');
  const written = [...new Set(found.map((f) => f.at))].sort((a, b) => a - b);
  const isWritten = new Set(written);
  // The lines the command emptied; of two writes to one line the last stands.
  const emptied = new Set<number>();
  for (const f of found) {
    if (emptyFields.has(f.field)) emptied.add(f.at);
    else emptied.delete(f.at);
  }
  const saying = written.filter((at) => !emptied.has(at));
  const readable = (line: string): string => readableEditedBoldLabel('', line);
  // The text as the plain spelling of the command has it.
  const plain = (text: string): string => text.split('\n')
    .map((line, i) => (isWritten.has(i) ? readable(line) : line)).join('\n');
  const keysOf = (text: ReadonlyArray<string>): ReadonlyMap<string, string | null | undefined> =>
    stateBodyKeys(text.map((line) => line.trimEnd()).join('\n'), ctx);
  const alone = (at: ReadonlyArray<number>) => keysOf(at.map((i) => readable(lines[i] ?? '')));
  const said = alone(saying);
  // The other lines under a label of `key`, as a reader or a writer takes them.
  const sourcesOf = (key: string): number[] => {
    const labels = STATE_KEY_LABELS.get(key) as ReadonlyArray<string>;
    return stateLabelLines(lines, labels).filter((i) => !isWritten.has(i)
      && labels.some((label) => stateExtractField(lines[i], label) !== null
        || stateReplaceField(`\n${lines[i]}`, label, STATE_OWNER_MARK) !== null));
  };
  const rest = lines.map((line, i) => (isWritten.has(i) ? '' : line));
  // With no other line under a label of these keys, no other line gives one.
  const fed = found.some((f) => f.keys.some((key) => sourcesOf(key).length > 0));
  const others = fed ? keysOf(rest) : null;
  const span = stateTransitionMod.locateCurrentPosition(body);
  const first = span === null ? -1 : body.slice(0, span.start).split('\n').length - 1;
  const last = span === null ? -1 : first + body.slice(span.start, span.end).split('\n').length - 1;
  const inPosition = (at: number): boolean => at >= first && at <= last;
  const positionKeys = !fed || span === null ? null : keysOf(rest.slice(first, last + 1));
  let asWritten: ReturnType<typeof keysOf> | undefined;
  const read = () => (asWritten ??= keysOf(lines));
  // What the sync reads of the file with the written lines readable.
  let asReadable: ReturnType<typeof keysOf> | undefined;
  const spelled = () => (asReadable ??= keysOf(lines.map((line, i) => {
    if (emptied.has(i)) return '';
    return isWritten.has(i) ? readable(line) : line;
  })));
  const blanked = new Set<number>();
  // The `Phase:` line is read from Current Position: without the heading, a line written elsewhere is read.
  const outside = span !== null && found.some((f) => f.field.toLowerCase() === 'phase' && !emptied.has(f.at) && !inPosition(f.at));
  let unscoped = false;
  for (const key of new Set(found.flatMap((f) => f.keys))) {
    const second = !found.some((f) => f.keys[0] === key && !emptied.has(f.at))
      && found.some((f) => f.keys.indexOf(key) > 0);
    const value = said.get(key);
    const other = others?.get(key);
    if (!value) {
      sources.set(key, key === 'current_phase_name' && !(fed && spelled().get(key)) ? 'name' : 'plain');
      continue;
    }
    sources.set(key, 'sync');
    if (other && stateSameValue(key, other, value)) continue;
    if (!fed && !outside) continue;
    const wins = !other || stateSameValue(key, read().get(key), value)
      || (!positionKeys?.get(key) && saying.some((at) => inPosition(at) && Boolean(alone([at]).get(key))));
    if (!wins) {
      if (second) continue;
      conflicts.add(key);
    }
    // The copy keeps no other source of the key where the sync would read one over the written line.
    // Exact: a text of the same value elsewhere is not the one written.
    if (spelled().get(key) === value) continue;
    for (const i of sourcesOf(key)) blanked.add(i);
    unscoped ||= outside && (key === 'current_phase' || key === 'current_phase_name');
  }
  const heading = unscoped
    ? lines.reduce((at, line, i) => (i <= first && /^ {0,3}#{1,6}[ \t]/.test(line) ? i : at), -1) : -1;
  // An emptied line says nothing, so it answers for no other line either.
  const copy = (text: string): string => text.split('\n')
    .map((line, i) => {
      if (i === heading || blanked.has(i) || emptied.has(i)) return '';
      return (isWritten.has(i) ? readable(line) : line).trimEnd();
    })
    .join('\n');
  return { lines: found, sources, conflicts, preBody: copy(preBody), postBody: copy(body), plainPre: plain(preBody), plainPost: plain(body) };
}

/** `content` with no stored value for `keys`; the counters, which have their own rules, stay. */
function stateWithoutKeys(content: string, named: Iterable<string>, statePath: string): string {
  const fm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  const keys = [...named].filter((key) => !key.includes('.') && Object.prototype.hasOwnProperty.call(fm, key));
  if (isUnparseableFrontmatter(fm) || keys.length === 0) return content;
  for (const key of keys) delete fm[key];
  return `---\n${reconstructFrontmatter(fm as unknown as Frontmatter)}\n---\n\n${stripFrontmatter(content)}`;
}

/**
 * `content` with each of `keys` set to its value in the frontmatter, or removed
 * where that is absent. A key `before` held goes back to its place there; a new
 * one stands where the sync that derived it (`derived`) puts it.
 */
function stateSetKeys(
  content: string,
  keys: ReadonlyMap<string, unknown>,
  before: Record<string, unknown>,
  derived: Record<string, unknown>,
  statePath: string,
): string {
  let fm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  for (const [key, value] of keys) {
    const [top, leaf] = key.split('.');
    // A counter to set goes through the sync, which composes the percent from it.
    if (leaf !== undefined && value !== STATE_FIELD_ABSENT) continue;
    const holder = leaf === undefined ? fm : fm[top] as Record<string, unknown> | undefined;
    if (holder === undefined) continue;
    if (value === STATE_FIELD_ABSENT) delete holder[leaf ?? top];
    else holder[top] = value;
  }
  const placed = [...keys.keys()].filter((key) => Object.prototype.hasOwnProperty.call(fm, key));
  for (const key of placed) {
    const order = Object.keys(Object.prototype.hasOwnProperty.call(before, key) ? before : derived);
    const others = Object.keys(fm).filter((other) => other !== key);
    const previous = order.slice(0, order.indexOf(key)).reverse().find((other) => others.includes(other));
    others.splice(previous === undefined ? 0 : others.indexOf(previous) + 1, 0, key);
    const moved = Object.fromEntries(others.map((name) => [name, fm[name]]));
    propagateCommentChannel(fm as unknown as Frontmatter, moved as unknown as Frontmatter);
    fm = moved;
  }
  return `---\n${reconstructFrontmatter(fm as unknown as Frontmatter)}\n---\n\n${stripFrontmatter(content)}`;
}

/**
 * #7459: whether a `Progress` write reached the file, judged by what the file
 * holds. It did when the named percent is the frontmatter's, or when the line is
 * the text written and names no other percent than the frontmatter's.
 */
function judgeProgressWrite(statePath: string, field: string, written: string): { reason?: string } {
  const persisted = platformReadSync(statePath) || '';
  const fm = extractFrontmatter(persisted, statePath) as Record<string, unknown>;
  const progress = fm['progress'] as Record<string, unknown> | undefined;
  const percent = toFiniteNumber(progress?.['percent']);
  const named = namedProgressPercent({ [field]: written });
  if (named !== undefined && named === percent) return {};
  const line = stateWriterLineValue(stripFrontmatter(persisted), field);
  const otherPercent = named !== undefined && percent !== null && named !== percent;
  if (line?.trim() === written.trim() && !otherPercent) return {};
  return {
    reason: percent === null ? explainUpdateFailure(field)
      : `Field "${field}" is recounted from the phases and shows ${percent}%, not the value given.`,
  };
}

/** #7455: the percent a write names on the `Progress` field, if it names one. */
function namedProgressPercent(patches: Record<string, unknown>): number | undefined {
  const entry = Object.entries(patches).find(([field]) => field.toLowerCase() === 'progress');
  // The same read as the body replace: `70-80%` names 80 and `80,5%` names 80.5.
  const found = entry ? findProgressPercent(String(entry[1])) : null;
  return (found ? holdStatedPercent(found.percent) : null) ?? undefined;
}

/**
 * #7455: `preserved` names the fields that kept their earlier value although
 * this write derived another one, decided from the three values: before the
 * write, derived by it, and persisted. `alsoUpdated` is the `changed` names; a
 * changed field is never preserved.
 */
function splitRestored(
  statePath: string,
  preWriteState: StatePreWriteSnapshot,
  changed: string[],
): { preserved: string[]; alsoUpdated: string[] } {
  const { fm: before, derivedFm } = preWriteState;
  if (before === undefined || derivedFm === undefined) return { preserved: [], alsoUpdated: changed };
  const persistedContent = platformReadSync(statePath) || '';
  const after = extractFrontmatter(persistedContent, statePath) as Record<string, unknown>;
  const persistedBody = stripFrontmatter(persistedContent);
  const visibleBody = maskFencedLines(persistedBody);
  const sessionBody = sessionFieldScope(persistedBody);
  const keys = Object.entries(derivedFm).flatMap(([key, value]) => (
    key === 'progress' && typeof value === 'object' && value !== null
      ? Object.keys(value).map((leaf) => `progress.${leaf}`)
      : [key]));
  const preserved = keys.filter((key) => {
    if (STATE_UPDATED_PROVENANCE_EXCLUSION.includes(key)) return false;
    const stored = resolveFrontmatterPath(before, key);
    const persisted = resolveFrontmatterPath(after, key);
    return stored !== STATE_FIELD_ABSENT && persisted !== STATE_FIELD_ABSENT
      && !stateFieldValuesDiffer(stored, persisted)
      && stateFieldValuesDiffer(resolveFrontmatterPath(derivedFm, key), persisted);
    // #7459: the body label where the readers of the key take that line, else the key itself.
  }).map((key) => {
    const label = bodyLabelFor(key);
    return stateExtractField(STATE_SESSION_FRONTMATTER_KEYS.has(key) ? sessionBody : visibleBody, label) !== null ? label : key;
  });
  // #7455: a progress counter the write removed (a withheld percent) is not an update.
  const removed = (name: string): boolean => name.startsWith('progress.') && resolveFrontmatterPath(after, name) === STATE_FIELD_ABSENT;
  return { preserved, alsoUpdated: changed.filter((name) => !preserved.includes(name) && !removed(name)) };
}

/**
 * Why did `state update <field>` not write anything?
 *
 * #3699: this used to be one sentence — `Field "X" not found in STATE.md` — for
 * every falsy outcome, so a PRESENT-but-derived frontmatter key and a genuinely
 * absent field produced byte-identical output apart from the name. The classifier
 * already knew the difference; the message threw it away, and worse, pointed away
 * from the route that works.
 *
 * Four distinct answers, because there are four distinct situations:
 *   1. a body-derived frontmatter key whose body source EXISTS  → name that source
 *   2. a frontmatter key with no body source at all (disk/external/clock-derived)
 *      → say what derives it, and do not invent a body field to blame
 *   3. a body field that feeds a frontmatter key still carrying a value
 *      → name the key, so case D is diagnosable rather than a bare absence
 *   4. genuinely unknown                                         → unchanged
 */
function explainUpdateFailure(field: string): string {
  const bodySource = getFrontmatterBodySource(field);
  if (bodySource) {
    // (1) The fallback in `updateCore` did not fire, so a body source line
    // exists — that is the writable route.
    const [primary] = bodySource;
    return `Field "${field}" is a body-derived frontmatter key and is not directly writable. `
      + `Update its body source instead: state update "${primary}" <value>.`;
  }
  const classification = getFieldClassification(field);
  if (classification) {
    // (2) Known key, no body source: disk/external/free-derived.
    const derivedFrom: Record<string, string> = {
      disk: 'derived from a scan of .planning/phases/ and is not directly writable',
      external: 'derived from ROADMAP.md and is not directly writable',
      free: 'recomputed on every write and is not directly writable',
      curated: 'maintained by the write path and is not directly writable through this command',
      body: 'body-derived and is not directly writable',
    };
    return `Field "${field}" is a frontmatter key that is ${derivedFrom[classification.source]}.`;
  }
  const owningKey = frontmatterKeyForBodyField(field);
  if (owningKey) {
    // (3) Case D from the body-field side.
    return `Field "${field}" not found in STATE.md. It is the body source for frontmatter key `
      + `"${owningKey}" — add the "${field}:" line to the body, or update "${owningKey}" directly `
      + `to repair a document whose body source is missing.`;
  }
  return `Field "${field}" not found in STATE.md`; // (4) genuinely unknown
}

function cmdStateUpdate(ctx: ProjectContext, field: string | undefined, value: string | undefined): void {
  requireProjectContext(ctx, 'cmdStateUpdate');
  if (!field || value === undefined) {
    error('field and value required for state update');
  }

  // Validate field name to prevent regex injection via crafted field names
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { validateFieldName } = require('./security.cjs') as { validateFieldName(field: unknown): { valid: boolean; error?: string } };
  const fieldCheck = validateFieldName(field);
  if (!fieldCheck.valid) {
    error(`state update: ${fieldCheck.error as string}`);
  }
  // #4998: the field writers are single-line and refuse a line break, which
  // the transition would otherwise report as "field not found".
  if (FIELD_LINE_BREAK_RE.test(value as string)) {
    error(`state update: the value for "${field as string}" must be a single line (no CR, LF, U+2028 or U+2029)`);
  }

  const statePath = planningPaths(ctx).state;
  // #7459: with no STATE.md the field declines, and no lock is taken.
  if (!fs.existsSync(statePath)) {
    output({ updated: false, reason: explainUpdateFailure(field as string), preserved: [] }, false, undefined);
    return;
  }
  try {
    // ADR-3473 §8.7 (#3872): caller-allocated out-param, filled with the
    // transaction's own pre-write snapshot + body by `applyPostSyncPreservation`.
    const preWriteState: StatePreWriteSnapshot = {};
    const divergedFields: string[] = [];
    const shouldResync = shouldResyncStateProgress([field as string]);
    // ADR-1769 Phase 7: dispatches to the STATE.md Transition Module. The
    // body-strip/reassemble single-field update is the pure `updateCore` in
    // src/state-transition.cts. `applyStateWriteIntent` owns the lock, the
    // post-sync preservation, the no-op write guard and the verification (#7459).
    // Preserve curated progress for body-only updates, but allow fields that
    // directly project into progress.* frontmatter to rebuild after mutation.
    // #3699 case D: when `updateCore` writes the frontmatter key itself, the
    // executor keeps that value through the post-sync pass.
    const { data: transitionData } = writeStateDeclared('update', ctx, statePath, {
      assertions: [fieldAssertion(field as string)],
      subject: stateSectionSubject(statePath),
      changes: [{ op: 'transition', transition: { kind: 'update', field: field as string, value: value as string } }],
      expected: 'transition',
      sync: {
        resync: shouldResync,
        explicitProgressField: shouldResync,
        explicitPercentRefresh: isProgressField(field as string),
        namedPercent: namedProgressPercent({ [field as string]: value }),
      },
    }, { divergedFields, preWriteState });
    let updated = transitionData['updated'] === true;

    // ADR-3408 §8.4 (D4): reconcile against the bytes actually persisted —
    // `updateCore`'s own match does not know whether sync/preservation later
    // discarded the value it wrote (#3351's direction, generalized from
    // `cmdStatePatch`). `preserved` folds in any OTHER field preservation
    // restored during this write that this command never touched at all
    // (#3345's direction) — reported separately from `updated` because this
    // command's contract is a single-field boolean, not a per-field array.
    const reconciled = reconcileReportedFields(statePath, preWriteState, updated ? [field as string] : [], divergedFields, NO_SECTION_TARGETS, true);
    // #4488: `updateCore` itself already told us whether it matched the field
    // (`updated`, from the write's own data) — that is a real signal, not a
    // guess. `reconcileReportedFields` answers a DIFFERENT
    // question ("what changed on disk") and, per its own docstring, reports
    // `[]` whenever `preWriteState.fm` is `undefined`. That happens in two
    // known cases, both of which mean "no snapshot was ever captured", not
    // "nothing happened": (a) the #948 no-op guard
    // fires because the transform's output was byte-identical to the input —
    // the requested value already equals what's on disk, so the field WAS
    // found and there was simply nothing left to change; (b)
    // `applyPostSyncPreservation`'s `isUnparseableFrontmatter` early return —
    // the ORIGINAL frontmatter block was malformed, so preservation never
    // runs, yet the transform's raw output is still persisted. In neither case did preservation
    // discard or rewrite what the transform wrote, so trusting the
    // transform's own `updated` signal here is never a false positive.
    // Collapsing either case into the same `false` as "field not found" is
    // the #4488 bug — `explainUpdateFailure` then reports a message that is
    // actively false (it tells the caller to add a line that is already
    // there). Every other `false` origin (case-D fallback did not apply, or
    // the transform genuinely found nothing) is unaffected: there
    // `preWriteState.fm` is defined (a normal sync ran) or `updated` was
    // already false before this line.
    const noopBecauseAlreadyCorrect = updated && preWriteState.fm === undefined;
    // #6922: the value can change no byte while the sync still runs; the field
    // is then updated when the file holds what `updateCore` wrote.
    const written = (transitionData as { written?: string } | undefined)?.written ?? String(value);
    // #7459: `Progress` is a recounted field, so it is judged by what the file holds.
    const recounted = updated && isProgressField(field as string)
      ? judgeProgressWrite(statePath, field as string, written) : null;
    updated = recounted !== null ? recounted.reason === undefined : (reconciled.includes(field as string) || noopBecauseAlreadyCorrect
      || (updated && persistedHoldsWritten(statePath, field as string, written))
      // #7455: the body can already hold the named percent while the frontmatter takes it now.
      || (namedProgressPercent({ [field as string]: value }) !== undefined && reconciled.includes('progress.percent')));
    // #7455: `preserved` names what kept its earlier value over a derived one; the
    // other fields this write changed are in `also_updated`, present only when non-empty.
    const split = splitRestored(statePath, preWriteState, reconciled.filter((f) => f !== field));
    // Its own key is not listed, under its label or, for a line no reader takes, under its name.
    const preserved = split.preserved.filter((f) => f !== field
      && !(transitionData['updated'] === true && f === frontmatterKeyForBodyField(field as string)));
    const alsoUpdated = split.alsoUpdated;
    const also = (names: string[]): { also_updated?: string[] } => (names.length > 0 ? { also_updated: names } : {});

    if (updated) {
      // #3699 case D: surfaced so a caller can tell "wrote the body source" from
      // "wrote the frontmatter key because no body source existed" — the second
      // is a repair, and silently reporting it as an ordinary update is the same
      // class of unfalsifiable success this issue is about.
      const wroteFrontmatter = (transitionData as { wroteFrontmatter?: boolean } | undefined)?.wroteFrontmatter === true;
      if (!wroteFrontmatter) {
        output({ updated: true, preserved, ...also(alsoUpdated) }, false, undefined);
      } else {
        // `preserved` reports the BODY LABEL of each field preservation restored
        // (`bodyLabelFor`, the #3345 direction). In the case-D fallback that
        // reading is stale by one step: preservation DID restore this field's
        // snapshot, and `authoritativeFm` then overrode it, so the value on disk
        // is the one just written. Reporting it as preserved would claim a
        // restore that did not survive — the same unfalsifiable-success shape
        // #3699 is about, one field over. Drop this field's own labels; other
        // fields' preservation is untouched and still reported.
        const ownLabels = new Set((getFrontmatterBodySource(field as string) ?? []).map((l) => l.toLowerCase()));
        output({
          updated: true,
          wrote: 'frontmatter',
          preserved: preserved.filter((p) => !ownLabels.has(p.toLowerCase())),
          ...also(alsoUpdated.filter((p) => !ownLabels.has(p.toLowerCase()))),
        }, false, undefined);
      }
    } else {
      output({ updated: false, reason: recounted?.reason ?? explainUpdateFailure(field as string), preserved, ...also(alsoUpdated) }, false, undefined);
    }
  } catch (err) {
    // A refusal has printed its own message.
    if (err instanceof ExitError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      error(`state update: ${err instanceof Error ? err.message : String(err)}`);
    }
    output({ updated: false, reason: 'STATE.md not found' }, false, undefined);
  }
}

// ─── State Progression Engine ────────────────────────────────────────────────

/**
 * The "I could not read the plan position" message, DERIVED from
 * `STATE_FIELD_SCHEMA.current_plan.acceptedShapes` rather than transcribed
 * beside it.
 *
 * The accepted-shape set had two owners: the parser branches in
 * `advancePlanCore` and an English list hand-written here. Nothing coupled
 * them, so adding a branch left this message stale and removing one left it
 * advertising a shape that errors — and no test could see either. ADR-3473
 * §8.3 is "one implementation per rule"; the schema row is that one owner, and
 * rows 23/24/25 already hold the parser to it.
 *
 * `Plan: N of M` is spelled out separately because there is no schema row for
 * the body-only `Plan` field: `buildStateFrontmatter` never reads it into
 * frontmatter, so it has no `current_*` key to hang a row on. That asymmetry is
 * the schema's, not this function's.
 */
function advancePlanShapeError(): string {
  const shapes = stateMdSchemaMod.STATE_FIELD_SCHEMA['current_plan']?.acceptedShapes ?? [];
  const spellings = shapes.map((shape) => (
    shape === 'N'
      ? '`Current Plan: N` with `Total Plans in Phase: M`'
      : `\`Current Plan: ${shape}\``
  ));
  // The body-only `Plan` field has no schema row to derive from:
  // `buildStateFrontmatter` never reads it into frontmatter, so there is no
  // `current_*` key to hang a row on. Its ONE accepted spelling is named here.
  //
  // `Plan: N` with a `Total Plans in Phase: M` sibling is deliberately NOT
  // listed (#3791 review round 6, M2): the parser does not accept it. A
  // revision of this PR added both the branch and this spelling together, on
  // the reasoning that the message must advertise exactly what the parser
  // accepts. That reasoning still holds — which is why removing the branch
  // removes the spelling in the same commit. The invariant is the lockstep,
  // not the length of the list.
  spellings.push('`Plan: N of M`');
  return `Cannot read the plan position from STATE.md. Expected one of: ${spellings.join(', ')}.`;
}

/**
 * Replace a STATE.md field with fallback field name support.
 * Tries `primary` first, then `fallback` (if provided), returns content unchanged
 * if neither matches. This consolidates the replaceWithFallback pattern that was
 * previously duplicated inline across phase.cjs, milestone.cjs, and state.cjs.
 */
function stateReplaceFieldWithFallback(content: string, primary: string, fallback: string | null | undefined, value: string): string {
  let result = stateReplaceField(content, primary, value);
  if (result) return result;
  if (fallback) {
    result = stateReplaceField(content, fallback, value);
    if (result) return result;
  }
  // Neither pattern matched — field may have been reformatted or removed.
  // Log diagnostic so template drift is detected early rather than silently swallowed.
  process.stderr.write(
    `[gsd-tools] WARNING: STATE.md field "${primary}"${fallback ? ` (fallback: "${fallback}")` : ''} not found — update skipped. ` +
    `This may indicate STATE.md was externally modified or uses an unexpected format.\n`
  );
  return content;
}

/**
 * The list a STATE.md `Plan: N of M` counts: the phase's live plans in file-name order, N being a
 * position in it and not a number out of a file name. `firstPlanToRun` writes N from it and
 * advance-plan reads N back.
 */
function positionPlans(livePlanFiles: readonly string[]): string[] {
  return [...livePlanFiles].sort();
}

/**
 * #7460: where a phase folder stands, from its plan files. `ordinal` is the first plan without a
 * completion record, else the last; `total` is the number of live plans, 0 where every plan is
 * retired. `unreadable`: the folder or its `plans/` cannot be listed, so the other fields cover
 * only what was.
 */
type PhasePlanPosition = {
  state: 'position' | 'all_done' | 'no_plans' | 'unreadable';
  ordinal: number;
  total: number;
  planName: string | null;
  openPlans: string[];
  blocked: string[];
};

/**
 * The one position rule, for `advance-plan` and `begin-phase`. Completion is `planCompletion`'s:
 * a `status: blocked` SUMMARY is no completion record (#3345, #7392).
 */
function phasePlanPosition(phaseDirPath: string): PhasePlanPosition {
  const scan = scanPhasePlans(phaseDirPath);
  const { incompletePlans, blockedPlans } = scanPhasePlans.planCompletion(phaseDirPath, scan.planFiles, scan.summaryFiles);
  const positions = positionPlans(scan.planFiles);
  const openPlans = positionPlans(incompletePlans);
  const ordinal = openPlans.length === 0 ? positions.length : positions.indexOf(openPlans[0]) + 1;
  let state: PhasePlanPosition['state'] = openPlans.length === 0 ? 'all_done' : 'position';
  if (scan.scope !== SCOPE.COMPLETE) state = 'unreadable';
  else if (scan.allPlanFiles.length === 0) state = 'no_plans';
  return { state, ordinal, total: positions.length, planName: positions[ordinal - 1] ?? null, openPlans, blocked: blockedPlans };
}

/**
 * The phase id `## Current Position` names; the milestone-lock checks compare the claim against it.
 * `executingOnly` (#6996): null unless the `Phase:` line carries the `— EXECUTING` marker, which
 * begin-phase writes and advance-plan keeps. Phase completion rewrites the line without it, except when
 * a `**Current Phase:**` field takes that write: the line then keeps the marker of a finished phase. So the
 * marker is stale (null) when that field exists and names another phase. Under custom naming an id is returned
 * as it is spelled (`pay-01`), not the digits the prose parser would pick out of an unlisted spelling.
 */
function readPositionPhase(ctx: ProjectContext, content: string, executingOnly = false): string | null {
  const body = stripFrontmatter(content);
  const scope = matchCurrentPositionSection(body) ?? body;
  const line = stateExtractField(scope, 'Phase');
  if (executingOnly && !stateTransitionMod.hasExecutingMarker(line ?? '')) return null;
  const directoryContext = phaseDirectoryOptions(ctx);
  const idOf = (value: string | null): string | null => {
    const { phase } = parseProsePhaseField(value, resolvePhaseIdConvention(ctx), directoryContext);
    if (!executingOnly || phase === null) return phase;
    const token = String(value).trim().replace(/^Phase[ \t]+/i, '').split(/[ \t:]/, 1)[0];
    return phaseIdMod.customPhaseQuery(token, directoryContext) ? token : phase;
  };
  const id = idOf(line);
  if (!executingOnly || id === null) return id;
  const current = idOf(stateExtractField(body, 'Current Phase'));
  return current !== null && phaseIdMod.comparePhaseNum(current, id, directoryContext) !== 0 ? null : id;
}

/**
 * #7460: the `advance-plan` change, under the STATE.md lock: the phase the document names
 * (`Phase:` line, else `Current Phase`, else `current_phase`), its folder and plan files as they
 * are now, and the transition that writes what they say. `data` carries the milestone claim
 * conflict, and for a document whose position cannot be read, the folder's facts.
 */
function advancePlanUnderLock(content: string, statePath: string, ctx: ProjectContext): StateTransitionResult {
  _diskScanCache.clear();
  const body = stripFrontmatter(content);
  const directoryContext = phaseDirectoryOptions(ctx);
  const convention = resolvePhaseIdConvention(ctx);
  const positionPhase = readPositionPhase(ctx, content);
  // #3311: the milestone claim is consulted inside the lock, so the position read and the claim
  // read cannot interleave with another session's Current Position write.
  const conflict = positionPhase === null
    ? null : milestoneLockMod.checkMilestonePosition(ctx, positionPhase, undefined, directoryContext);
  if (conflict) milestoneLockMod.warnMilestoneConflict(conflict, 'state.advance-plan');
  const idOf = (value: unknown): string | null => (typeof value === 'string' || typeof value === 'number'
    ? parseProsePhaseField(String(value), convention, directoryContext).phase : null);
  const phase = positionPhase
    ?? idOf(stateExtractField(body, 'Current Phase'))
    ?? idOf(extractFrontmatter(content, statePath)['current_phase']);

  const declined = (reason: string, facts: Record<string, unknown> = {}): stateTransitionMod.AdvancePlanDisk => (
    { state: 'declined', data: { reason, ...facts } });
  let found: (PhasePlanPosition & { dir: string }) | null = null;
  let disk: stateTransitionMod.AdvancePlanDisk;
  if (phase === null) {
    disk = declined('no_phase');
  } else {
    const phasesDir = planningPaths(ctx).phases;
    // The current-milestone window comes first so an archived milestone's stale
    // `01-*` directory cannot shadow the live one (#3185).
    const dirs = lookupPhasesInMilestone(ctx, phasesDir, resolvePhaseDirectoryLookup(ctx, phase), {
      directoryContext, phaseIdConvention: convention,
    });
    if (dirs.length === 0) {
      // No match in a `phases/` that could not be listed says nothing about the plans.
      disk = declined(listMilestonePhaseDirs(phasesDir).scope === SCOPE.COMPLETE ? 'no_plans' : 'plan_scan_incomplete');
    } else if (dirs.length > 1) {
      disk = declined('ambiguous_phase_directory', { phase_candidates: dirs });
    } else {
      const [dir] = dirs;
      const at = phasePlanPosition(path.join(phasesDir, dir));
      if (at.state === 'unreadable') {
        disk = declined('plan_scan_incomplete', { phase_dir: dir });
      } else {
        found = { ...at, dir };
        disk = at.state === 'no_plans' ? declined('no_plans', { phase_dir: dir }) : { ...at, state: at.state, dir };
      }
    }
  }

  const result = transitionCore(content, { kind: 'advancePlan', disk }, { clock: realClock, sourcePath: statePath });
  return {
    ...result,
    data: {
      ...result.data,
      milestone_conflict: conflict,
      ...(result.data?.['error'] && found !== null ? { disk: found } : {}),
    },
  };
}

/** The fields `advance-plan` may write; the lines it did write are reported by the change. */
const ADVANCE_PLAN_FIELDS = Object.freeze(['Current Plan', 'Total Plans in Phase', 'Plan', 'Status', 'Last Activity']);

/**
 * ADR-4629 §8.4: the keys of `answered` whose value in the frontmatter the file ends with is none
 * of the values the command says. A key the frontmatter does not hold, or one the command says
 * nothing comparable about (an empty or unknown status, a date line without a date), is not named.
 */
function frontmatterDiffering(statePath: string, answered: Array<{ key: string; values: string[] }>): string[] {
  if (answered.length === 0) return [];
  const fm = extractFrontmatter(platformReadSync(statePath) || '', statePath) as Record<string, string | number | undefined>;
  const said = (key: string, value: string): string | null => {
    if (key === 'current_plan') return String(Number.parseInt(value, 10));
    if (key === 'last_activity') return leadingCalendarDate(value);
    const status = value.trim() === '' ? 'unknown' : normalizeStateStatus(value, null);
    return status === 'unknown' ? null : status;
  };
  return answered.filter(({ key, values }) => {
    const own: Array<string | null> = values.map((value) => said(key, value)).filter((value) => value !== null);
    return fm[key] !== undefined && own.length > 0 && !own.includes(said(key, String(fm[key])));
  }).map(({ key }) => key);
}

function cmdStateAdvancePlan(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateAdvancePlan');
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) { output({ error: 'STATE.md not found' }, raw, undefined); return; }

  const preWriteState: StatePreWriteSnapshot = {};
  const result = writeStateDeclared('advance-plan', ctx, statePath, {
    assertions: ADVANCE_PLAN_FIELDS.map((field) => ({ field, requirement: 'required', prior: 'none' })),
    subject: stateSectionSubject(statePath),
    changes: [{ op: 'advance-plan' }],
    expected: 'transition',
  }, { preWriteState });
  const report: Record<string, unknown> = { ...result.data };
  const found = report['disk'] as (PhasePlanPosition & { dir: string }) | undefined;
  const milestoneConflict = report['milestone_conflict'] ?? null;
  const bodyUpdated = (report['body_updated'] ?? []) as string[];
  const answered = (report['answered'] ?? []) as Array<{ key: string; values: string[] }>;
  for (const key of ['places', 'disk', 'milestone_conflict', 'body_updated', 'answered']) delete report[key];

  if (report['error']) {
    // #3807: a multi-`Phase:` Current Position section carries its own cause
    // and its own remedy (name the candidates; the caller resolves them).
    if (report['reason'] === 'ambiguous_position_phase') {
      output({
        error: 'Current Position section contains more than one Phase: entry — refusing to silently advance the first. Resolve the section to a single current entry and re-run.',
        reason: report['reason'],
        phase_candidates: report['phase_candidates'],
      }, raw, undefined);
      return;
    }
    // #4093: no accepted labeled plan position. Name the reason and, where the phase's folder
    // was read, the facts and the exact lines to re-insert. Nothing is written.
    const payload: Record<string, unknown> = { error: advancePlanShapeError(), reason: 'plan_position_unreadable' };
    if (found !== undefined) {
      const summarized = found.total - found.openPlans.length;
      payload['phase_dir'] = found.dir;
      payload['disk'] = { plan_count: found.total, summarized_count: summarized };
      if (found.total > 0) {
        payload['suggested'] = {
          current_plan: found.ordinal,
          total_plans: found.total,
          lines: [`Current Plan: ${found.ordinal}`, `Total Plans in Phase: ${found.total}`],
        };
        payload['error'] =
          `${advancePlanShapeError()} Disk for phase ${found.dir}: ${summarized} of ${found.total} plan(s) summarized. ` +
          `Re-insert a labeled plan position at the top of ## Current Position (e.g. Current Plan: ${found.ordinal} with Total Plans in Phase: ${found.total}), then re-run.`;
      }
    }
    output(payload, raw, undefined);
    return;
  }

  // The body lines written, as the change reports them, and the frontmatter keys the write changed.
  const updated = result.written
    ? [...new Set([...bodyUpdated, ...reconcileReportedFields(statePath, preWriteState, [], [])])]
    : [];
  const differing = frontmatterDiffering(statePath, answered);
  if (differing.length > 0) {
    report['skipped'] = differing.map((field) => ({ field, reason: 'frontmatter_differs' }));
    process.stderr.write(`[gsd-tools] WARNING: state advance-plan: the frontmatter key(s) ${differing.join(', ')} do not match STATE.md's own lines.\n`);
  }
  const reason = report['reason'];
  const skipped = 'state advance-plan skipped —';
  const phaseDir = report['phase_dir'] as string | undefined;
  // #7392: the folder a message names is the one this command read; a workstream has its own `phases/`.
  // With no `phase_dir` it is `phases/` itself that could not be listed.
  const folder = (): string =>
    path.relative(ctx.projectRoot, path.join(planningPaths(ctx).phases, phaseDir ?? '')).split(path.sep).join('/');
  const shownDir = (): string => scanPhasePlans.printableName(folder());
  const named = (key: string): string => (report[key] as string[]).map(scanPhasePlans.printableName).join(', ');
  const kept = 'STATE.md was left unchanged';
  let disclosure: string | null = null;
  if (reason === 'no_plans') {
    disclosure = `${skipped} the phase has no plan files to take a position from. ${kept}.`;
  } else if (reason === 'no_phase') {
    disclosure = `${skipped} STATE.md names no phase (no \`Phase:\` line, \`Current Phase\` field or \`current_phase\` key). ${kept}.`;
  } else if (reason === 'ambiguous_phase_directory') {
    disclosure = `${skipped} more than one folder matches the phase (${named('phase_candidates')}). ${kept}.`;
  } else if (reason === 'plan_scan_incomplete') {
    disclosure = `${skipped} ${scanPhasePlans.unlistablePlansAdvice(folder())} ${kept}.`;
  } else if (reason === 'plan_blocked') {
    disclosure = `${skipped} the current plan ended blocked: ${named('outstanding_plans')} in ${shownDir()} has a SUMMARY with status: blocked. ${kept}; run the plan again, or retire it with \`status: superseded\` frontmatter.`;
  } else if (reason === 'plans_outstanding') {
    const state = result.written ? `STATE.md now names plan ${String(report['current_plan'])} of ${String(report['total_plans'])}` : kept;
    disclosure = `${skipped} phase-complete declined: ${(report['outstanding_plans'] as string[]).length} plan(s) in ${shownDir()} have no completion record (no SUMMARY.md, or one with status: blocked) (${named('outstanding_plans')}). ${state}; re-run once every plan has executed and written its summary, or retire a dropped plan with \`status: superseded\` frontmatter.`;
  }

  if (disclosure === null) {
    output({ ...report, updated, milestone_conflict: milestoneConflict }, raw, report['advanced'] === true ? 'true' : 'false');
  } else {
    declineNoOp(raw, 'advanced', reason as string, disclosure, {
      ...report,
      ...(reason === 'plans_outstanding' ? { updated } : {}),
      milestone_conflict: milestoneConflict,
    });
  }
  // #3227: a refreshed state.json `updated_at` means something on disk moved.
  if (result.written) publishStateContract(ctx);
}

function cmdStateRecordMetric(ctx: ProjectContext, options: StateRecordMetricOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateRecordMetric');
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) { output({ error: 'STATE.md not found' }, raw, undefined); return; }

  const { phase, plan, duration, tasks, files } = options;

  if (!phase || !plan || !duration) {
    output({ error: 'phase, plan, and duration required' }, raw, undefined);
    return;
  }

  // The row goes into this command's own `Plan | Duration | Tasks | Files`
  // table, not the section's first table: `## Performance Metrics` also holds
  // the By Phase table (#2245/#2143). A section without the table gets one, and
  // a file without the section gets both.
  const target: StateSectionTarget = { heading: 'Performance Metrics' };
  // The phase as the row holds it behind its `Phase ` label, so the row carries the subject.
  const subject = stateSectionSubject(statePath,
    escapeCell(`Phase ${phase.split(FIELD_LINE_BREAK_RE).join(' ')}`).slice('Phase '.length));
  const written = writeStateDeclared('record-metric', ctx, statePath, {
    assertions: [stateSectionAssertion(target, 'required', subject)],
    subject,
    changes: [{
      op: 'insert-table-row',
      target,
      columns: ['Plan', 'Duration', 'Tasks', 'Files'],
      cells: [`Phase ${phase} P${plan}`, duration, `${tasks || '-'} tasks`, `${files || '-'} files`],
      title: '**Per-Plan Metrics:**',
      create: true,
    }],
  });

  // Auto-create fallback guarantees recorded === true; no else branch needed.
  const result: Record<string, unknown> = { recorded: true, phase, plan, duration };
  if (written.data['created']) result['created'] = true;
  output({ ...result, ...stateReportKeys(written) }, raw, 'true');
}

type UpdateProgressPreview =
  | { withheld: true; reason: string }
  | { withheld: false; percent: number; completedPlans: number; totalPlans: number };

/**
 * #3583: computes the write-path percent AND the completed/total plan counts
 * reported alongside it from ONE `buildStateFrontmatter` call, so
 * `cmdStateUpdateProgress`'s JSON output cannot report a `percent` that
 * disagrees with its own `completed`/`total` (`buildStateFrontmatter`'s
 * `progress.{percent,completed_plans,total_plans}` all come from the same
 * disk scan, scoped to the STORED `milestone:` frontmatter value — #3017).
 * Re-deriving completed/total from a second, differently-scoped scan (the
 * auto-derived one `cmdStateUpdateProgress` still runs for its own #3217/
 * #3233 withhold gates) is what let the two disagree when the auto-derived
 * "current" milestone differs from the stored one.
 *
 * Perf note: this duplicates buildStateFrontmatter's own `getMilestoneInfo`
 * (re-reads/re-parses ROADMAP.md) and `readGitHeadSha` (a `git rev-parse`
 * subprocess spawn) — neither is memoized, unlike the phase/plan disk scan
 * (`_diskScanCache`), which IS shared with the sync's own
 * `buildStateFrontmatter` call in the same write.
 */
function computeUpdateProgressPreview(preContent: string, statePath: string, ctx: ProjectContext): UpdateProgressPreview {
  const existingFm = extractFrontmatter(preContent, statePath) as Record<string, unknown>;
  const preBody = stripFrontmatter(preContent);
  const storedMilestone = typeof existingFm['milestone'] === 'string' ? existingFm['milestone'] : null;
  const builtFm = buildStateFrontmatter(preBody, ctx, storedMilestone, readStoredTotalPhases(existingFm), readStoredCompletedPhases(existingFm), readStoredTotalPlans(existingFm), readStoredCompletedPlans(existingFm), isMilestoneExplicitlyNull(existingFm));
  const progress = builtFm['progress'] as Record<string, unknown> | undefined;
  const percent = progress && typeof progress['percent'] === 'number' ? progress['percent'] : null;
  const completedPlans = progress && typeof progress['completed_plans'] === 'number' ? progress['completed_plans'] : null;
  const totalPlans = progress && typeof progress['total_plans'] === 'number' ? progress['total_plans'] : null;
  // A null percent is REACHABLE beyond the #3217/#3233 withholds the caller
  // already applies — buildStateFrontmatter also nulls it via its own #1761
  // milestone-unbounded guard, evaluated from `assertedMilestoneVersion`
  // (an independent derivation, including a bare-version-token-in-prose
  // fallback) rather than from `storedMilestone`/diskScope, so a STATE.md
  // with no explicit `milestone:` field but a bare vX.Y token mentioned in
  // ROADMAP prose can pass both of the caller's guards and still land here.
  // Falling back to a locally-computed percent would reintroduce the exact
  // #3583 defect for that case, so withhold instead — same shape as the
  // caller's own no-op guards.
  if (percent === null || completedPlans === null || totalPlans === null) {
    return { withheld: true, reason: 'progress percent withheld by buildStateFrontmatter — STATE.md left unchanged' };
  }
  return { withheld: false, percent, completedPlans, totalPlans };
}

function cmdStateUpdateProgress(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateUpdateProgress');
  const cwd = ctx.projectRoot;
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) { output({ error: 'STATE.md not found' }, raw, undefined); return; }

  // #7459: the gates, the scan and the redraw run under the lock
  // (`refreshProgressLine`); a gate that declines leaves the file unchanged.
  const { data } = writeStateDeclared('update-progress', ctx, statePath, {
    assertions: [{ field: 'Progress', requirement: 'best-effort', prior: 'none' }],
    subject: stateSectionSubject(statePath),
    changes: [{ op: 'refresh-progress-line' }],
    expected: 'transition',
  });

  // #3217 (ADR-3180 §7.6 rule 4): a non-COMPLETE scope means the counts are not
  // a trustworthy answer — no percentage derived from them is written (A7).
  // "Withhold" means "make no edit" rather than emitting a null value.
  if (data['declined'] === 'scope') {
    const phaseScope = data['scope'] as Scope;
    // #3217 finding 3 (decided: surface a warning, not silent-only
    // disclosure): the JSON `reason` field alone is easy for a caller to
    // never read, and STATE.md's Progress field goes stale with no
    // user-visible signal beyond it. Mirrors the established
    // `[gsd-tools] WARNING:` stderr convention this file already uses
    // (stateReplaceFieldWithFallback above) for a comparable silent no-op —
    // now routed through the shared `declineNoOp` helper (#3957) so the
    // pairing is structural rather than hand-written per arm.
    // #6271: UNSCOPED is the one non-COMPLETE scope an operator can fix by hand, and the bare message named neither
    // cause nor fix, so every call declined and the counters drifted for the life of the project. The
    // classification itself (ADR-3180 rows 4/5) is unchanged: it keeps a destructive consumer from acting on a
    // window it could not find. One describer owns the wording (roadmap-parser.cts), shared with `state sync`.
    const unscopedHint = phaseScope === SCOPE.UNSCOPED && cwd ? describeUnscopedMilestone(ctx) : '';
    declineNoOp(
      raw,
      'updated',
      `phase scope is ${phaseScope}, not complete`,
      `state update-progress skipped — phase scope is ${phaseScope}, not complete. STATE.md's Progress field was left unchanged.${unscopedHint ? ` ${unscopedHint}` : ''}`,
      unscopedHint ? { hint: unscopedHint } : {},
    );
    return;
  }

  // #3233: zero plans in the current-milestone phases means there is nothing to
  // measure — most often the milestone was just closed and its phases archived
  // (.planning/phases/ empty, but scope COMPLETE — "a real empty"). clampPercent
  // maps 0/0 to 0%, which would clobber the shipped Progress record (e.g.
  // [██████████] 100% → [░░░░░░░░░░] 0%). No-op instead, mirroring the
  // scope-withhold above and computeProgressPercent's null-for-empty contract
  // ("nothing to measure" ≠ "0% done"). The legitimate 0% case (plans exist,
  // none summarized → clampPercent(0, N>0) = 0) is unaffected: totalPlans > 0.
  if (data['declined'] === 'no plans') {
    declineNoOp(
      raw,
      'updated',
      'no plans found in current-milestone phases — STATE.md left unchanged (milestone archived?)',
      `state update-progress skipped — no plans found in current-milestone phases (0 plans). STATE.md's Progress field was left unchanged (milestone archived?).`,
    );
    return;
  }

  if (data['declined'] === 'withheld') {
    const reason = data['reason'] as string;
    declineNoOp(raw, 'updated', reason, `state update-progress skipped — ${reason}`);
    return;
  }
  // #3583: percent AND the completed/total counts reported alongside it both
  // come from the SAME buildStateFrontmatter call (computeUpdateProgressPreview)
  // — never from the gate scan, which is scoped differently (no stored-milestone
  // override), so reusing its counts could report a percent that disagrees with
  // its own completed/total.
  const { percent, completedPlans: fmCompletedPlans, totalPlans: fmTotalPlans } =
    data['preview'] as Extract<UpdateProgressPreview, { withheld: false }>;

  if (data['declined'] !== 'no line') {
    // #7455: report what the file holds after the write. The preview is taken
    // before preservation, which may keep a higher completed counter.
    const written = (extractFrontmatter(platformReadSync(statePath) || '', statePath) as Record<string, unknown>)['progress'] as Record<string, unknown> | undefined;
    const writtenPercent = toFiniteNumber(written?.['percent']) ?? percent;
    const bar = formatProgressMachineSegment(writtenPercent);
    output({
      updated: true,
      percent: writtenPercent,
      completed: toFiniteNumber(written?.['completed_plans']) ?? fmCompletedPlans,
      total: toFiniteNumber(written?.['total_plans']) ?? fmTotalPlans,
      bar,
    }, raw, bar);
  } else {
    // #3957: the frontmatter progress data was already confirmed present a
    // few lines above (computeUpdateProgressPreview didn't withhold) — what's
    // actually missing here is the BODY `Progress:`/`**Progress:**` line
    // itself. The prior 'Progress field not found in STATE.md' reason named
    // the wrong layer and silently discarded percent/completed/total, which
    // the sibling success arm above reports from the same preview.
    declineNoOp(
      raw,
      'updated',
      'no Progress: line found in STATE.md body to update (frontmatter progress data is unaffected)',
      'state update-progress skipped — no Progress: line found in STATE.md body to update (frontmatter progress data is unaffected).',
      { percent, completed: fmCompletedPlans, total: fmTotalPlans },
    );
  }
}

/** STATE.md before the lock, through the non-blocking read the write seam uses. */
function readStateNonBlocking(statePath: string): string {
  return platformReadBytesSync(statePath)?.toString('utf-8') ?? '';
}

/** A refusal names at most this many things per list, each cut at this many characters. */
const REFUSAL_LIST_NAMES = 5;
const REFUSAL_NAME_CHARS = 80;

/**
 * The error a refused write ends in, for every state command that declares its
 * write. Exit 1 under both exit contracts. Only `reread_mismatch` is found
 * after the write.
 */
function refuseStateWrite(command: string, statePath: string, result: StateWriteIntentResult): never {
  const parts = [`state ${command} refused: ${result.reasons.join(', ')}`];
  const named = (name: string): string => formatDiagnosticToken(name.slice(0, REFUSAL_NAME_CHARS));
  const list = <T,>(label: string, items: ReadonlyArray<T>, show: (item: T) => string): void => {
    if (items.length === 0) return;
    const more = items.length - REFUSAL_LIST_NAMES;
    const shown = items.slice(0, REFUSAL_LIST_NAMES).map(show).join(', ');
    parts.push(`${label}: ${shown}${more > 0 ? ` and ${more} more` : ''}`);
  };
  list('outside the declared scope', result.outOfScope, (r) => `${r.region} ${named(r.name)}`);
  list('did not land', result.missedRequired, named);
  list('changed since it was read', result.conflicts, (c) => named(c.name));
  if (result.subjectMismatch !== null) {
    parts.push(`the phase pointer names ${named(result.subjectMismatch.pointer ?? 'nothing')}`);
  }
  // What a phase operation says to do about its refusal.
  const hint = result.data?.['hint'];
  if (typeof hint === 'string') parts.push(hint);
  // A fence left open hides what follows it from every reader; say where it starts.
  try {
    const open = markdownFencedBlocks(readStateNonBlocking(statePath).split('\n'), { document: true })
      .find((block) => block.closeLineIdx === -1);
    if (open) parts.push(`a code fence opened in line ${open.openLineIdx + 1} is never closed`);
  } catch {
    // best-effort (#7458): a hint only; the refusal's own reasons stand without it.
  }
  const outcome = result.written
    ? 'STATE.md was written and reads back differently from what was verified.'
    : 'Nothing was written.';
  return error(`${parts.join('; ')}. ${outcome}`, ERROR_REASON.UNKNOWN);
}

/** The subject of a section write: the phase the caller named, else the stored milestone. */
function stateSectionSubject(statePath: string, phase?: string | null): stateTransitionMod.StateWriteSubject {
  // The command router hands `null` for a flag the caller did not pass.
  if (typeof phase === 'string' && phase.trim() !== '') return { kind: 'phase', ref: phase };
  const milestone = (extractFrontmatter(readStateNonBlocking(statePath), statePath) as Record<string, unknown>)['milestone'];
  return { kind: 'milestone', ref: typeof milestone === 'string' && milestone.trim() !== '' ? milestone : null };
}

/** The assertion for one declared section; it claims a label only for a named phase. */
function stateSectionAssertion(
  target: StateSectionTarget,
  requirement: stateTransitionMod.StateAssertionRequirement,
  subject: stateTransitionMod.StateWriteSubject,
): stateTransitionMod.StateFieldAssertion {
  return {
    field: stateSectionName(target),
    target: 'section',
    section: target,
    requirement,
    ...(subject.kind === 'phase' ? { labelled: true } : {}),
  };
}

/**
 * One declared write of a state command: narrow scope, the sync's own refresh
 * expected, and a refusal ends the command.
 */
function writeStateDeclared(
  command: string,
  ctx: ProjectContext,
  statePath: string,
  declaration: {
    assertions: stateTransitionMod.StateFieldAssertion[];
    subject: stateTransitionMod.StateWriteSubject;
    changes: StateDeclaredChange[];
    expected?: 'transition';
    /** How the sync runs, where it differs from a full resync. */
    sync?: Omit<stateTransitionMod.StateTransactionInit, 'snapshot'>;
    pointerMove?: 'enter';
  },
  options: ApplyStateWriteIntentOptions = {},
): StateWriteIntentResult & { readonly data: Record<string, unknown> } {
  const intent = stateTransitionMod.createStateWriteIntent(
    stateTransitionMod.openStateTransaction({ snapshot: {}, resync: true, ...declaration.sync }),
    {
      assertions: declaration.assertions,
      subject: declaration.subject,
      syncRefresh: 'expected',
      ...(declaration.expected !== undefined ? { expected: declaration.expected } : {}),
      ...(declaration.pointerMove !== undefined ? { pointerMove: declaration.pointerMove } : {}),
    },
  );
  const result = applyStateWriteIntent(statePath, intent, declaration.changes, ctx, options);
  if (!result.ok) refuseStateWrite(command, statePath, result);
  return { ...result, data: result.data ?? {} };
}

/** `text` without the lines that `field`'s value wraps onto. */
function stateWithoutWrappedLines(text: string, field: string): string {
  const read = stateFieldRead(text, field);
  if (read === null) return text;
  // The line ends where the writer ends it: U+2028 and U+2029 terminate it too (#5460).
  const terminator = /[\n\u2028\u2029]/g;
  terminator.lastIndex = read.at;
  const end = terminator.exec(text)?.index;
  if (end === undefined) return text;
  const lineEnd = text[end - 1] === '\r' ? end - 1 : end;
  return text.slice(0, lineEnd) + text.slice(fieldContinuationEnd(text, lineEnd));
}

/** The report keys every section command adds to its payload. */
function stateReportKeys(result: StateWriteIntentResult): Record<string, unknown> {
  return { updated: result.updated, ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}) };
}

function cmdStateAddDecision(ctx: ProjectContext, options: StateAddDecisionOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateAddDecision');
  const statePath = planningPaths(ctx).state;
  // #4926: every refusal from this verb goes through the fault path (non-zero
  // exit), so a caller gating on `$?` never reads success while nothing was written.
  if (!fs.existsSync(statePath)) return error('STATE.md not found', ERROR_REASON.USAGE);

  const { phase, summary, summary_file, rationale, rationale_file } = options;
  const summaryText = readTextArgOrFile(ctx, summary, summary_file, 'summary');
  // The rationale is optional: blank, inline or file, means "no rationale".
  const rationaleInput = readTextArgOrFile(ctx, rationale || '', rationale_file, 'rationale') || '';
  const rationaleText = rationaleInput.trim() ? rationaleInput : '';

  // A blank inline value is refused the same as a blank file (the file form is
  // trimEnd()ed by readTextArgOrFile, the inline form is not).
  if (!summaryText || !summaryText.trim()) return error('summary required — pass a non-blank --summary or --summary-file', ERROR_REASON.USAGE);

  // #3231/#3481: `--phase` omitted → resolve from the STATE.md being written, via
  // the canonical ladder `state prune` uses. A decision entry is a permanent
  // record, so a literal `[Phase ?]` written while `current_phase` sat three
  // lines above the insertion point loses that decision's provenance for good.
  // Explicit `--phase` still wins, and its path is untouched — the file is not
  // even read. When no rung resolves, `?` is still written: an unknown phase
  // stays visibly unknown rather than being guessed or defaulted to a number.
  let phaseId: string | undefined = phase;
  if (!phaseId) {
    const rawState = readStateNonBlocking(statePath);
    const fm = extractFrontmatter(rawState, statePath) as Record<string, unknown>;
    phaseId = resolveCurrentPhaseId(fm, stripFrontmatter(rawState), resolvePhaseIdConvention(ctx), phaseDirectoryOptions(ctx)) ?? undefined;
  }

  const entry = `- [Phase ${phaseId || '?'}]: ${summaryText}${rationaleText ? ` — ${rationaleText}` : ''}`;
  const target: StateSectionTarget = { kind: 'decisions' };
  // The subject is what the caller named; a phase resolved from the file is only the label.
  const subject = stateSectionSubject(statePath, phase);

  // Section absent — DWIM: auto-create the canonical scaffold, as state begin-phase / advance-plan do.
  const written = writeStateDeclared('add-decision', ctx, statePath, {
    assertions: [stateSectionAssertion(target, 'required', subject)],
    subject,
    changes: [{ op: 'append-entry', target, entry, create: true }],
  });

  // Auto-create fallback guarantees added === true; no else branch needed.
  const result: Record<string, unknown> = { added: true, decision: entry };
  if (written.data['created']) result['created'] = true;
  output({ ...result, ...stateReportKeys(written) }, raw, 'true');
}

function cmdStateAddBlocker(ctx: ProjectContext, text: string | StateAddBlockerOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateAddBlocker');
  const statePath = planningPaths(ctx).state;
  // #4926: every refusal from this verb goes through the fault path (non-zero
  // exit), so a caller gating on `$?` never reads success while nothing was written.
  if (!fs.existsSync(statePath)) return error('STATE.md not found', ERROR_REASON.USAGE);
  const blockerOptions: StateAddBlockerOptions = typeof text === 'object' && text !== null ? text : { text: text };
  const blockerText = readTextArgOrFile(ctx, blockerOptions.text, blockerOptions.text_file, 'text');

  if (!blockerText || !blockerText.trim()) return error('text required — pass a non-blank --text or --text-file', ERROR_REASON.USAGE);

  const entry = `- ${blockerText}`;
  const target: StateSectionTarget = { kind: 'blockers' };
  const subject = stateSectionSubject(statePath);

  const written = writeStateDeclared('add-blocker', ctx, statePath, {
    assertions: [stateSectionAssertion(target, 'required', subject)],
    subject,
    changes: [{ op: 'append-entry', target, entry, create: true }],
  });

  // Auto-create fallback guarantees added === true; no else branch needed.
  const result: Record<string, unknown> = { added: true, blocker: blockerText };
  if (written.data['created']) result['created'] = true;
  output({ ...result, ...stateReportKeys(written) }, raw, 'true');
}

function cmdStateAddRoadmapEvolution(ctx: ProjectContext, options: StateAddRoadmapEvolutionOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateAddRoadmapEvolution');
  const statePath = planningPaths(ctx).state;
  // #4926: every refusal from this verb goes through the fault path (non-zero
  // exit), so a caller gating on `$?` never reads success while nothing was written.
  if (!fs.existsSync(statePath)) return error('STATE.md not found', ERROR_REASON.USAGE);

  const { phase, action, after, note, note_file, urgent } = options;
  const noteText = readTextArgOrFile(ctx, note, note_file, 'note');
  // Reject missing / empty / whitespace-only notes — an evolution entry with no
  // narrative is meaningless and would corrupt the section with a dangling bullet.
  if (!noteText || !noteText.trim()) return error('note required — pass a non-blank --note or --note-file', ERROR_REASON.USAGE);
  // Flatten line breaks so the entry is always a single Markdown bullet. The
  // dedupe + rendering contract is line-oriented; a multiline --note-file would
  // otherwise spill continuation lines outside the bullet and defeat dedupe.
  // Internal spacing (e.g. dollar columns) is preserved. #4998: every
  // FIELD_LINE_BREAK_RE character, so a U+2028/U+2029 cannot survive into the
  // bullet and start a forged `**Field:**` line for the `m`-flag readers.
  // Split and trimmed rather than one `\s*<break>+\s*` replace, which
  // backtracks quadratically over a long whitespace run with no break in it
  // (trek-e review 5608265301, Nit 5); the result is the same.
  const flatNote = noteText.split(new RegExp(`${FIELD_LINE_BREAK_RE.source}+`))
    .map((piece) => piece.trim()).filter(Boolean).join(' ');

  const actionText = (action && action.trim()) || 'changed';
  const afterText = after && after.trim() ? ` after Phase ${after.trim()}` : '';
  const urgentText = urgent ? ' (URGENT)' : '';
  // #3481: same treatment as add-decision's #3231 fix — `--phase` omitted →
  // resolve from the STATE.md being written via the shared write-path ladder.
  // A roadmap-evolution entry is a permanent record of why the roadmap changed
  // shape, so a literal `Phase ?` written while `current_phase` sat in the
  // frontmatter above the insertion point makes that trail unattributable.
  // Explicit `--phase` still wins (the file is not even read on that path), and
  // `?` is still written when nothing resolves — never a guess.
  let phaseId: string | undefined = phase;
  if (!phaseId) {
    const rawState = readStateNonBlocking(statePath);
    const fm = extractFrontmatter(rawState, statePath) as Record<string, unknown>;
    phaseId = resolveCurrentPhaseId(fm, stripFrontmatter(rawState), resolvePhaseIdConvention(ctx), phaseDirectoryOptions(ctx)) ?? undefined;
  }

  const entry = `- Phase ${phaseId || '?'} ${actionText}${afterText}: ${flatNote}${urgentText}`;

  // The subsection is looked up inside `## Accumulated Context` only, so a
  // `### Roadmap Evolution` heading elsewhere (or in a fence) is never touched.
  // Both are created when missing; an entry already there is not added again.
  const target: StateSectionTarget = { heading: 'Roadmap Evolution', level: 3, within: 'Accumulated Context' };
  const subject = stateSectionSubject(statePath, phase);
  const written = writeStateDeclared('add-roadmap-evolution', ctx, statePath, {
    assertions: [stateSectionAssertion(target, 'best-effort', subject)],
    subject,
    changes: [{ op: 'append-entry', target, entry, create: true, ifPresent: 'skip' }],
  });

  if (written.skipped.some((row) => row.reason === 'duplicate')) {
    output({ added: false, reason: 'duplicate', entry, updated: written.updated, skipped: written.skipped }, raw, 'false');
    return;
  }
  const result: Record<string, unknown> = { added: true, entry };
  if (written.data['created']) result['created'] = true;
  if (written.data['subsectionCreated']) result['subsection_created'] = true;
  output({ ...result, ...stateReportKeys(written) }, raw, 'true');
}

function cmdStateResolveBlocker(ctx: ProjectContext, text: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateResolveBlocker');
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) { output({ error: 'STATE.md not found' }, raw, undefined); return; }
  if (!text || !text.trim()) { output({ error: 'text required' }, raw, undefined); return; }

  // #3957: section-found and bullet-matched are reported SEPARATELY, so a call
  // naming a blocker that is not there never says `resolved: true`.
  const target: StateSectionTarget = { kind: 'blockers' };
  const subject = stateSectionSubject(statePath);
  const written = writeStateDeclared('resolve-blocker', ctx, statePath, {
    assertions: [stateSectionAssertion(target, 'best-effort', subject)],
    subject,
    changes: [{ op: 'remove-entries', target, containing: text }],
  });
  const report = { updated: written.updated, skipped: written.skipped };

  if (written.data['matched']) {
    output({ resolved: true, blocker: text, ...stateReportKeys(written) }, raw, 'true');
  } else if (!written.data['sectionFound']) {
    declineNoOp(
      raw,
      'resolved',
      'no Blockers/Concerns section found in STATE.md',
      'state resolve-blocker skipped — no Blockers/Concerns section found in STATE.md.',
      report,
    );
  } else {
    // `formatDiagnosticToken` only guards the STDERR disclosure — the JSON
    // `reason` field can embed `text` raw since output()'s own
    // JSON.stringify serialization already escapes it correctly.
    declineNoOp(
      raw,
      'resolved',
      `no blocker matching ${text} found in the Blockers section`,
      `state resolve-blocker skipped — no blocker matching ${formatDiagnosticToken(text)} found in the Blockers section.`,
      report,
    );
  }
}

/**
 * #4998 review (trek-e 5608265301, Minor 2): at most this many characters of a
 * wrapped value's continuation are echoed back — it is STATE.md text, and its
 * length is whatever the file holds.
 */
const SKIPPED_CONTINUATION_MAX_CHARS = 200;

function boundedContinuation(text: string): string {
  if (text.length <= SKIPPED_CONTINUATION_MAX_CHARS) return text;
  // Never end on half a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(text[SKIPPED_CONTINUATION_MAX_CHARS - 1]) ? SKIPPED_CONTINUATION_MAX_CHARS - 1 : SKIPPED_CONTINUATION_MAX_CHARS;
  return `${text.slice(0, end)}…`;
}

/**
 * #6796: the per-session record an explicit `--session` writes beside the STATE.md
 * `## Session` block (ADR-4962). Null when no `--session` was passed. A field the
 * caller did not pass keeps its prior value; `role_id` is derived here, never by
 * workflow prose.
 */
function writeSessionRecordForOptions(ctx: ProjectContext, options: StateRecordSessionOptions, now: string): SessionRecordWriteResult | null {
  if (typeof options.session !== 'string' || options.session.trim() === '') return null;
  const role = typeof options.role === 'string' && options.role !== '' ? options.role : undefined;
  const roleIdGiven = typeof options.role_id === 'string' && options.role_id !== '';
  return writeSessionRecord(planningRoot(ctx), {
    session_id: options.session,
    ...(options.stopped_at ? { stopped_at: options.stopped_at } : {}),
    last_session: now,
    ...(options.resume_file !== undefined && options.resume_file !== null ? { resume_file: options.resume_file } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(role !== undefined || roleIdGiven ? { role_id: roleIdFromFlags(options.role_id, role) } : {}),
  });
}

/** A field `record-session` left alone, and why. */
type SessionFieldSkip = { field: string; reason: 'wrapped_value' | 'line_separator' | 'unclosed_fence'; continuation?: string };

/**
 * The writer of `state record-session`: the executor's `set-session-fields`
 * change. `data` carries what the command reports: the labels it matched and
 * changed, whether a section was added, and the record that was there before.
 */
function setStateSessionFields(
  input: string,
  change: { now: string; stoppedAt?: string | null; resumeFile?: string | null },
): StateSectionOperationResult {
  const options = { stopped_at: change.stoppedAt, resume_file: change.resumeFile };
  const now = change.now;
  const updated: string[] = [];
  let sessionCreated = false;
  // #4763 (1): last-writer-wins stays (the recorded single-slot handoff design),
  // but a displaced record is no longer silent. The pre-write session record is
  // captured below and surfaced in the payload under `replacedRecord` whenever a
  // replacement actually changes a non-empty prior value.
  const priorRecord: { stoppedAt?: string; resumeFile?: string } = {};
  // #4998: fields left untouched because their existing value wraps onto the
  // next line. The writers are single-line, so replacing such a field rewrote
  // only its first line and orphaned the rest. Which lines continue a value and
  // which are a separate note directly below it cannot be told apart, so the
  // write leaves the field whole and says so rather than deleting either.
  // Also (`line_separator`): a carried value the appended section leaves out.
  const skippedFields: SessionFieldSkip[] = [];
  const skipWrapped = (field: string, before: string, after: string): boolean => {
    const continuation = editedLineContinuation(before, after);
    if (continuation === null) return false;
    skippedFields.push({ field, reason: 'wrapped_value', continuation: boundedContinuation(continuation) });
    return true;
  };

  const write = (content: string): string => {
    // #4998 review (trek-e 5608265301, Major 1): every field written here is read
    // from the session section when there is one (`## Session`, else `## Session
    // Continuity` — matchSessionSection, state-snapshot, the frontmatter sync), so
    // it is written there too. A line outside that section is not the field: a
    // write that landed on it reported success while the synced value stayed
    // stale. With no session section only `Stopped At` is read from the whole
    // body (sessionFieldScope); `state-snapshot` reads Last session and Resume
    // file from a session section alone, so with none they are not written in
    // place but in the section appended below, as `state update`/`patch` refuse
    // them (#4998 review, Minor 3). Located on the masked text (same offsets).
    const readBodyWide = (fieldName: string): boolean => fieldName.toLowerCase() === 'stopped at';
    const sessionSection = () => {
      const masked = maskFencedLines(content, { document: true });
      return collectSection(masked, isSessionHeading, { levelBounded: true })
        ?? collectSection(masked, isSessionContinuityHeading, { levelBounded: true });
    };
    const inSessionScope = (fieldName: string, write: (visible: string) => string | null): string | null => {
      const section = sessionSection();
      if (!section) return readBodyWide(fieldName) ? writeOutsideFences(content, write, { document: true }) : null;
      const body = writeOutsideFences(content.slice(section.bodyStart, section.bodyEnd), write);
      return body === null ? null : replaceSection(content, section, body);
    };
    const sessionScopeText = (fieldName: string): string => {
      const masked = maskFencedLines(content, { document: true });
      const section = sessionSection();
      if (!section && !readBodyWide(fieldName)) return '';
      return readableBoldLabels(section ? masked.slice(section.bodyStart, section.bodyEnd) : masked);
    };
    // #4763 (1): read the pre-write session record. The capture mirrors the
    // WRITER: the first case-insensitive label match in the scope above, so a
    // line the writer did not displace is not reported as displaced. Continuation lines join via
    // stateFieldContinuation (the sanctioned joiner — stateExtractField alone is
    // first-line-only), so a wrapped multi-line handoff is surfaced whole.
    // #4998: a line inside a fenced block is an example, not a field — the
    // writers below skip fences (`writeOutsideFences`), so the capture reads
    // the same unfenced text they write.
    // A `**Label**:` line the writer can replace is read too (readableBoldLabels).
    const capturePrior = (fieldName: string): string | undefined => {
      const visible = sessionScopeText(fieldName);
      const first = stateExtractField(visible, fieldName);
      if (first === null) return undefined;
      const cont = stateFieldContinuation(visible, fieldName);
      return cont ? `${first}\n${cont}` : first;
    };
    // #4998: with no body line, the frontmatter `stopped_at` is the only copy of
    // the record, and the sync re-derives it from the line inserted below — a
    // displacement like any other, so it is the prior record too.
    const fmStoppedAt = extractFrontmatter(content)['stopped_at'];
    priorRecord.stoppedAt = capturePrior('Stopped At')
      ?? (typeof fmStoppedAt === 'string' && fmStoppedAt.trim() ? fmStoppedAt.trim() : undefined);
    priorRecord.resumeFile = capturePrior('Resume File');

    // #4998: every in-place write skips fenced blocks, as the insertion
    // below does — a fenced example line is never the occurrence replaced.
    const replaceField = (fieldName: string, value: string): string | null =>
      inSessionScope(fieldName, (visible) => stateReplaceField(visible, fieldName, value));
    // The template check reads the field the way the writer finds it: an
    // authored `**Resume file**: plan.md` read as absent and was reset to None.
    const replaceFieldIfTemplate = (fieldName: string, defaults: string[], value: string): string => {
      const current = stateExtractField(sessionScopeText(fieldName), fieldName);
      if (current !== null && current.trim() !== ''
          && !defaults.some((d) => d.toLowerCase() === current.trim().toLowerCase())) return content;
      return inSessionScope(fieldName, (visible) => stateReplaceFieldIfTemplate(visible, fieldName, defaults, value)) ?? content;
    };

    // Update Last session / Last Date
    let result = replaceField('Last session', now);
    if (result && !skipWrapped('Last session', content, result)) { content = result; updated.push('Last session'); }
    result = replaceField('Last Date', now);
    if (result && !skipWrapped('Last Date', content, result)) { content = result; updated.push('Last Date'); }

    // Update Stopped at
    // #3374 Variant B: stateReplaceField returns the replaced string on any
    // label MATCH, including when the value is already the target. Pushing
    // 'Stopped At' on match alone reported a write that never changed a byte
    // (and that the #948 no-op guard may then discard entirely), leaving a
    // stale frontmatter stopped_at undetectable to the caller. Report only on
    // real change — and track the match separately so an identical value does
    // not read as "label missing" to the #944 DWIM insertion below (whose
    // section rewrite would reset an executor-authored resume file to None).
    let stoppedAtMatched = false;
    if (options.stopped_at) {
      result = replaceField('Stopped At', options.stopped_at);
      if (!result) result = replaceField('Stopped at', options.stopped_at);
      if (result) {
        stoppedAtMatched = true;
        if (result !== content && !skipWrapped('Stopped At', content, result)) { content = readableEditedBoldLabel(content, result); updated.push('Stopped At'); }
      }
    }

    // Update Resume File — only when the caller explicitly passed a value OR the
    // existing value is a known template default.  An executor-authored path must
    // not be silently replaced with 'None' just because --resume-file was omitted
    // (Knuth invariant: handler-owns-transition-between-known-template-defaults).
    const resumeFileDefaults = KNOWN_TEMPLATE_DEFAULTS['Resume File'];
    if (options.resume_file !== undefined && options.resume_file !== null) {
      // Caller explicitly passed a value — always honour it.
      result = replaceField('Resume File', options.resume_file);
      if (!result) result = replaceField('Resume file', options.resume_file);
      if (result && !skipWrapped('Resume File', content, result)) { content = readableEditedBoldLabel(content, result); updated.push('Resume File'); }
    } else {
      // No explicit value — only set 'None' when existing value is also a known default
      // (i.e. not executor-authored).
      let newRf = replaceFieldIfTemplate('Resume File', resumeFileDefaults, 'None');
      // Try alternate capitalisation
      if (newRf === content) newRf = replaceFieldIfTemplate('Resume file', resumeFileDefaults, 'None');
      if (newRf !== content && !skipWrapped('Resume File', content, newRf)) {
        content = newRf;
        updated.push('Resume File');
      }
    }

    // Bug #944: DWIM normalize/auto-create — when the caller supplied --stopped-at or
    // --resume-file but the body lacks the canonical labels (in-place replace
    // returned a miss), persist the values durably. Mirrors the DWIM pattern used
    // by add-decision, add-blocker, and record-metric. Never silently drop
    // caller-supplied values.
    //
    // Guard: only act when the caller actually supplied a value. When no
    // --stopped-at / --resume-file are given and the body already had no session
    // labels (nothing was updated), we return recorded:false — the existing
    // behaviour for a no-op call that didn't supply any values.
    //
    // Correctness invariant: both buildStateFrontmatter and cmdStateSnapshot read
    // only the FIRST `## Session` block (via a /##\s*Session\s*\n…/i regex).
    // If we blindly append a second `## Session` block when one already exists, the
    // newly-written Stopped at / Resume file end up in the second (invisible) block.
    // Fix: when a `## Session` heading already exists, normalize THAT block in place
    // (insert / replace canonical bold-label lines within the existing section).
    // A `## Session Continuity` heading (bootstrap shape) is handled additively —
    // missing canonical fields are inserted while the heading and any prose are
    // preserved (#1101). Only append a brand-new section when NEITHER heading exists.
    const callerSuppliedValues = !!(options.stopped_at || (options.resume_file !== undefined && options.resume_file !== null));
    // #3374: keyed on the label MATCH, not on updated[] — a matched-but-
    // identical value is already persisted on disk and must not trigger the
    // insertion rewrite below.
    const needsStoppedAt = options.stopped_at && !stoppedAtMatched;
    // #4998: a field skipped as wrapped is present, not missing.
    const skipped = (field: string): boolean => skippedFields.some((s) => s.field === field);
    const needsResumeFile = options.resume_file !== undefined && options.resume_file !== null
      && !updated.includes('Resume File') && !skipped('Resume File');
    const needsLastSession = !updated.includes('Last session') && !updated.includes('Last Date')
      && !skipped('Last session') && !skipped('Last Date');

    if (callerSuppliedValues && (needsStoppedAt || needsResumeFile || needsLastSession)) {
      const resumeValue = (options.resume_file !== undefined && options.resume_file !== null)
        ? options.resume_file
        : 'None';
      const stoppedAtValue = options.stopped_at || 'None';

      // Determine whether a session heading already exists in the body. The
      // canonical normalized form is `## Session`; the bootstrap templates
      // (workstream.cts, gsd2-import.cts, templates/state.md) instead emit
      // `## Session Continuity`. Treat each separately so we never append a
      // duplicate section alongside an existing one.
      // #4998: a heading inside a fenced example is not a section. Detected
      // with the locator the writers below and the readers use (#4998 review).
      const headingScan = maskFencedLines(content, { document: true });
      const existingCanonicalSession = collectSection(headingScan, isSessionHeading, { levelBounded: true }) !== null;
      const existingSessionContinuity = collectSection(headingScan, isSessionContinuityHeading, { levelBounded: true }) !== null;

      // Track whether the chosen branch's rewrite actually matched. The detector
      // and the writer share one locator (CRLF-tolerant: the tokenizer strips
      // a trailing \r). If the writer still fails to match (line-ending
      // mismatch, unexpected heading shape, ...), do NOT report success — the
      // caller would believe fields were persisted that were silently dropped
      // (#2450). The append branch always sets rewriteMatched=true (it always
      // mutates content).
      let rewriteMatched = false;
      // `created` means a session section was added, as in record-metric and
      // add-decision — not a field inserted into an existing one (#4998 review).
      let sectionAppended = false;

      // #4998: insert each missing field into `region`,
      // in the section's own spelling and in template order (Last session →
      // Stopped at → Resume file), beside the sibling it follows — a bold
      // `**Stopped at:**` above plain `Last session:` lines is a line the
      // template does not define. With no sibling present it goes right after
      // the heading in bold, the pre-#4998 shape. Every existing line is kept.
      // A heading at EOF with no line terminator gets one first, so its body
      // exists to insert into rather than a field being glued onto it.
      // The section is located on the masked text (same offsets): a fenced
      // `## Session` example is not the section, and a ``` in a frontmatter
      // block scalar does not hide the real one (Codex review round 2).
      const insertIntoSection = (isTarget: (h: HeadingToken) => boolean): void => {
        let section = collectSection(maskFencedLines(content, { document: true }), isTarget, { levelBounded: true });
        if (section && content[section.bodyStart - 1] !== '\n' && section.bodyStart >= content.length) {
          content += content.includes('\r\n') ? '\r\n' : '\n';
          section = collectSection(maskFencedLines(content, { document: true }), isTarget, { levelBounded: true });
        }
        if (!section || content[section.bodyStart - 1] !== '\n') return;
        const body = insertMissingSessionFields(content.slice(section.bodyStart, section.bodyEnd), [
          { label: 'Last session', needed: needsLastSession, value: now },
          { label: 'Stopped at', needed: !!needsStoppedAt, value: stoppedAtValue },
          { label: 'Resume file', needed: needsResumeFile, value: resumeValue },
        ]);
        content = replaceSection(content, section, body);
        rewriteMatched = true;
      };

      if (existingCanonicalSession) {
        // #4998: insert the missing fields in place. This used to replace the
        // whole section with three canonical lines, which deleted any wrapped
        // value or note in it — and reset an authored Resume file to None.
        insertIntoSection(isSessionHeading);
      } else if (existingSessionContinuity) {
        // #1101: a `## Session Continuity` section already exists (bootstrap
        // shape). Previously this fell through to the append branch and created
        // a SECOND `## Session` block — a duplicate. Instead, insert only the
        // canonical fields that are still missing (#4998: beside their siblings),
        // preserving the `## Session Continuity` heading and ALL existing lines
        // (e.g. prose like "Next recommended action"). Fields already updated in
        // place above (needs* false) are not re-inserted. A function replacement
        // is used so `$`-bearing caller values are inserted literally (#3454).
        //
        // Heading match is case-insensitive and CRLF-tolerant like the
        // `existingSessionContinuity` detection above (#1101 review F3, #2450):
        // a detected heading the writer then misses would report fields as
        // updated that were never written (`rewriteMatched` stays false).
        insertIntoSection(isSessionContinuityHeading);
      } else {
        // No session heading exists at all — append a new canonical section.
        // #4998: the appended section becomes the one the sync reads, so a
        // field this call is not setting carries the value the sync reads
        // today (a body line, a wrapped field's first line, a table row)
        // rather than None or nothing — which dropped the frontmatter
        // `stopped_at` and reset an authored Resume file. Later writes then
        // land on these bold lines first. A field skipped above as wrapped
        // carries its existing value too — Last session included — so a
        // skipped field never comes back carrying the new value.
        // Read from the body, as the sync does — never from frontmatter, and
        // never from a fenced example.
        const syncBody = readableBoldLabels(maskFencedLines(stripFrontmatter(content)));
        const carried = (fields: readonly string[], fallback: string): string => {
          for (const field of fields) {
            const value = stateExtractField(syncBody, field);
            if (value !== null) return value;
          }
          return fallback;
        };
        const lastSessionValue = skipped('Last session') || skipped('Last Date')
          ? carried(['Last session', 'Last Date'], now)
          : now;
        const scaffoldFields: [string, string][] = [
          ['Last session', lastSessionValue],
          ['Stopped at', needsStoppedAt ? stoppedAtValue : carried(['Stopped At'], stoppedAtValue)],
          ['Resume file', needsResumeFile ? resumeValue : carried(['Resume File'], resumeValue)],
        ];
        // A document that ends inside an unclosed fence would swallow the
        // appended section — nothing reads it there. Write nothing, and say so.
        // The whole document is scanned on purpose: whether its tail is fenced
        // depends on every delimiter before it (frontmatter excluded: YAML, not
        // Markdown), and `scanFencedBlocks` reports
        // an unclosed block only as its LAST record (the fence runs to EOF), so
        // `closeLineIdx === -1` here means exactly "the tail is inside a fence".
        if (markdownFencedBlocks(content.split('\n'), { document: true }).some((b) => b.closeLineIdx === -1)) {
          // Named only for a field this call writes (Last session always, the
          // others when passed) and not already written in place or skipped
          // for another reason (Codex review; trek-e review 5608265301, Minor 3).
          const fieldKey = (f: string): string => (f === 'Last Date' ? 'last session' : f.toLowerCase());
          const requested = new Set(['last session']);
          if (options.stopped_at) requested.add('stopped at');
          if (options.resume_file !== undefined && options.resume_file !== null) requested.add('resume file');
          const settled = new Set([...updated, ...skippedFields.map((s) => s.field)].map(fieldKey));
          // A Stopped at already holding the value needs no write (Codex review).
          if (stoppedAtMatched) settled.add('stopped at');
          for (const [label] of scaffoldFields) {
            const key = fieldKey(label);
            if (requested.has(key) && !settled.has(key)) skippedFields.push({ field: label, reason: 'unclosed_fence' });
          }
        } else {
          // A carried value holding a line separator (a hand-written table cell
          // can) would forge a line once written as a bold field: leave that
          // field out, and say so.
          const scaffoldLines: string[] = [];
          for (const [label, value] of scaffoldFields) {
            if (FIELD_LINE_BREAK_RE.test(value)) skippedFields.push({ field: label, reason: 'line_separator' });
            else scaffoldLines.push(`**${label}:** ${value}`);
          }
          const scaffold = ['', '## Session', '', ...scaffoldLines, ''].join('\n');
          content = content.trimEnd() + '\n' + scaffold;
          rewriteMatched = true;
          sectionAppended = true;
        }
      }

      // #2450 defensive invariant: only report sessionCreated/updated when the
      // chosen branch's rewrite actually mutated content. Unreachable when the
      // writer regexes above stay in sync with the CRLF-tolerant detector —
      // but unreachable-defensive is the right posture for a silent-success
      // gate. A no-op replace here means a future line-ending or shape drift
      // between detector and writer; fail to record rather than claim success.
      //
      // Scope limitation (not a regression of this fix): the gate covers only
      // the section-rewrite block. The earlier in-place stateReplaceField
      // successes at :1081/:1083/:1089/:1101/:1108/:1114 push to `updated`
      // unconditionally — those represent fields that DID land on disk via
      // same-line replace (CRLF-agnostic seam), so unconditional push is
      // correct. The class-defect防御 here is for the INSERT path only.
      if (rewriteMatched) {
        sessionCreated = sectionAppended;
        if (needsLastSession) updated.push('Last session');
        if (needsStoppedAt) updated.push('Stopped At');
        if (needsResumeFile) updated.push('Resume File');
      }
    }

    return content;
  };

  const content = write(input);
  return { content, updated: [], skipped: skippedFields, data: { updated, sessionCreated, priorRecord } };
}

/** Returns whether STATE.md was written; with `options.silent` nothing is printed. */
function cmdStateRecordSession(ctx: ProjectContext, options: StateRecordSessionOptions, raw: boolean): boolean {
  requireProjectContext(ctx, 'cmdStateRecordSession');
  // #4186: a bare invocation is a usage error, not a heartbeat write. The
  // pre-#4186 handler accepted zero arguments and still refreshed
  // `Last session` / `Last Date` / `last_updated` — a caller probing the
  // command's signature (the way other subcommands encourage) silently
  // mutated STATE.md. Mirrors `state update`'s required-arg guard
  // (cmdStateUpdate: `error('field and value required for state update')`),
  // including its ordering: validation precedes the STATE.md existence
  // check. Either flag suffices — `--resume-file` alone carries an explicit
  // value the handler must persist.
  if (!options.stopped_at && (options.resume_file === undefined || options.resume_file === null)) {
    error('stopped-at or resume-file required for state record-session');
  }
  // #4998: every field this writes is single-line; a line break in a value
  // would forge sibling lines (U+2028/U+2029 included — the readers' `m`-flag
  // anchors match there too), so it is refused before anything is touched.
  // #6796: the session flags land in the per-session record, so they get the same single-line rule.
  assertSingleLineSessionFlags('record-session', [['--stopped-at', options.stopped_at], ['--resume-file', options.resume_file], ['--session', options.session], ['--role', options.role], ['--role-id', options.role_id]]);
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) {
    if (!options.silent) output({ error: 'STATE.md not found' }, raw, undefined);
    return false;
  }

  const now = realClock.nowIso();
  const divergedFields: string[] = [];
  // ADR-3473 §8.7 (#3872): caller-allocated out-param, filled with the
  // transaction's own pre-write snapshot + body by `applyPostSyncPreservation`.
  const preWriteState: StatePreWriteSnapshot = {};
  const subject = stateSectionSubject(statePath);
  const assertions = [stateSectionAssertion({ kind: 'session' }, 'best-effort', subject)];
  // With no session section `Stopped At` is written wherever the body has it,
  // and the caller claims no earlier value for it.
  if (resolveStateSection(stripFrontmatter(readStateNonBlocking(statePath)), { kind: 'session' }) === null) {
    assertions.push({ field: 'Stopped At', requirement: 'best-effort', prior: 'none' });
    // A new session section is also where `paused_at` is then read from, so the
    // derived status is this write's to change.
    assertions.push({ field: 'status', requirement: 'best-effort', prior: 'none' });
  }
  const written = writeStateDeclared('record-session', ctx, statePath, {
    assertions,
    subject,
    changes: [{ op: 'set-session-fields', now, stoppedAt: options.stopped_at, resumeFile: options.resume_file }],
  }, { divergedFields, preWriteState });
  const { updated, sessionCreated, priorRecord } = written.data as {
    updated: string[];
    sessionCreated: boolean;
    priorRecord: { stoppedAt?: string; resumeFile?: string };
  };

  // ADR-3408 §8.4 (D4): reconcile this command's own success list against the
  // bytes actually persisted (fix(#3351) generalized) and fold in any field
  // preservation restored that this transform never touched (#3345's
  // direction).
  // #4998 review: read back where the fields were written — the session section.
  const ownUpdated = reconcileReportedFields(statePath, preWriteState, updated, divergedFields, NO_SECTION_TARGETS, true);
  // Where the call recorded something, `updated` also lists what the sync alone changed.
  const reconciledUpdated = ownUpdated.length === 0 || preWriteState.fm === undefined ? ownUpdated : [...new Set([
    ...ownUpdated,
    ...stateFrontmatterDifference(preWriteState.fm, extractFrontmatter(platformReadSync(statePath) || '', statePath)),
  ])];

  // #6796: an explicit --session also writes the per-session record, after the STATE.md
  // transaction so a failed STATE write never leaves a record claiming a stop STATE.md
  // does not show. Null when no --session was passed: nothing is written and the
  // payload is byte-identical to the pre-#6796 one.
  const sessionRecord = writeSessionRecordForOptions(ctx, options, now);
  const sessionExtra = sessionRecord === null ? undefined : { session_record: sessionRecord };

  // #4998: name every field left whole because its value wraps, and how to fix it.
  // The payload names the writer's own rows: a field the call did not pass is not
  // named, so the executor's `unchanged` rows stay out.
  const skippedRows = written.skipped.filter((row) => row.reason !== 'unchanged') as SessionFieldSkip[];
  const skippedReport = skippedRows.length > 0 ? { skipped: skippedRows } : {};
  const skippedDisclosure = skippedRows.map(({ field, reason, continuation }) => (reason === 'wrapped_value'
    ? `state record-session left ${field} unchanged — its value continues onto the next line ` +
      `(${formatDiagnosticToken(continuation ?? '')}), and a single-line write would leave that line behind. ` +
      'Fold the value onto one line, or put a blank line before that line if it is a separate note, then re-run.'
    : reason === 'line_separator'
      ? `state record-session left ${field} out of the new ## Session section — its existing value holds a ` +
        'line separator (U+2028/U+2029), which would split the line it is written on. Remove the separator, then re-run.'
      : `state record-session did not write ${field} — STATE.md has no session section and ends inside an unclosed ` +
        'code fence, which would swallow a new ## Session section. Close the fence, then re-run.'));

  if (reconciledUpdated.length > 0) {
    const result: Record<string, unknown> = { recorded: true, updated: reconciledUpdated };
    if (sessionCreated) result['created'] = true;
    Object.assign(result, skippedReport);
    for (const line of skippedDisclosure) process.stderr.write(`[gsd-tools] WARNING: ${line}\n`);
    // #4763 (1): surface any non-empty prior record the write displaced. Gated
    // on reconciledUpdated (the fields that actually persisted, post-#3957
    // reconcile) rather than the pre-reconciliation updated[]. Only fields with
    // real prior content differing from the caller's value count — same-value
    // rewrites, the insert path with no prior record (no body label and, #4998,
    // no frontmatter `stopped_at`), and the #944 template-default DWIM
    // (defaults match case-insensitively, so a case-variant 'none' → 'None'
    // rewrite is normalization, not displacement) are excluded.
    // #4998: `None` is the same placeholder for Stopped At (the bootstrap
    // writes it there too, body or frontmatter) — no record was displaced. Nor
    // is the shipped template's whole-value `[...]` placeholder
    // (`[Description of last completed action]`; #4998 review, Nit 7).
    const isPlaceholder = (value: string | undefined): boolean => value !== undefined
      && (KNOWN_TEMPLATE_DEFAULTS['Resume File'].some((d) => d.toLowerCase() === value.toLowerCase())
        || /^\[[^\]\n]*\]$/u.test(value.trim()));
    const isResumeTemplateDefault = isPlaceholder(priorRecord.resumeFile);
    const isStoppedAtPlaceholder = isPlaceholder(priorRecord.stoppedAt);
    const replacedRecord: Record<string, string> = {};
    if (reconciledUpdated.includes('Stopped At') && priorRecord.stoppedAt
        && !isStoppedAtPlaceholder
        && priorRecord.stoppedAt !== options.stopped_at) {
      replacedRecord['Stopped At'] = priorRecord.stoppedAt;
    }
    if (reconciledUpdated.includes('Resume File') && priorRecord.resumeFile
        && !isResumeTemplateDefault
        && priorRecord.resumeFile !== (options.resume_file ?? undefined)) {
      replacedRecord['Resume File'] = priorRecord.resumeFile;
    }
    if (Object.keys(replacedRecord).length > 0) result['replacedRecord'] = replacedRecord;
    if (sessionExtra) result['session_record'] = sessionExtra.session_record;
    if (!options.silent) output(result, raw, 'true');
    return true;
  } else if (skippedRows.length > 0) {
    // #4998: every field the call would have changed wraps — nothing written.
    if (!options.silent) declineNoOp(
      raw,
      'recorded',
      'every session field to update was left unchanged — see skipped',
      skippedDisclosure.join('\n[gsd-tools] WARNING: '),
      { updated: [], ...skippedReport, ...sessionExtra },
    );
  } else if (updated.length === 0) {
    // Nothing was ever attempted — no --stopped-at/--resume-file supplied
    // and no existing Last session/Last Date/Stopped At/Resume File labels
    // to touch.
    if (!options.silent) declineNoOp(
      raw,
      'recorded',
      'no session fields found in STATE.md to update',
      'state record-session skipped — no session fields found in STATE.md to update.',
      { updated: [], ...skippedReport, ...sessionExtra },
    );
  } else {
    // #3957: `updated` (pre-reconciliation) was non-empty — a rewrite
    // matched a session field and reported it as changed — but
    // `reconcileReportedFields` found the persisted bytes byte-identical to
    // what was already on disk (the matched field's supplied value equals
    // its already-recorded value), so nothing actually changed. Distinct
    // from the "nothing was ever attempted" case above: the prior single
    // reason collapsed both into 'No session fields found in STATE.md',
    // which was simply wrong for this case.
    if (!options.silent) declineNoOp(
      raw,
      'recorded',
      'the matched session field(s) already held the reported value — no bytes changed',
      'state record-session skipped — the matched session field(s) already held the reported value; no bytes changed.',
      { updated: [], ...skippedReport, ...sessionExtra },
    );
  }
  return false;
}

interface LegacyStatusRepair {
  before: string | null;
  after: string | null;
  cleared: boolean;
  reason?: string;
}

/**
 * #6796 (ADR-4962 Decision 5): a legacy frontmatter-only `status: paused` has no
 * workflow that clears it. Repair it from the body `Status:` line, and only when
 * no `Paused At:` line (body or frontmatter `paused_at`) still claims the pause.
 * The write goes through the ordinary seam with the one field declared through
 * its `authoritativeFm` option, so preservation is not bypassed for any other
 * field; ADR-3408 §8.3's closed exception list is not extended.
 */
function repairLegacyPausedStatus(ctx: ProjectContext, statePath: string): LegacyStatusRepair {
  // Read once before the lock so a file that needs no repair takes none.
  const first = planPausedStatusRepair(platformReadSync(statePath) || '');
  const { before } = first;
  const unchanged = (reason: string): LegacyStatusRepair => ({ before, after: before, cleared: false, reason });
  const fileStatus = (): string | null => {
    const fm = extractFrontmatter(platformReadSync(statePath) || '') as Record<string, unknown>;
    return typeof fm['status'] === 'string' ? fm['status'] : null;
  };
  if (first.after === undefined) return unchanged(first.reason as string);
  // #7459: the repair never ends the resume — a refusal or a failed write is its `reason`.
  try {
    const intent = stateTransitionMod.createStateWriteIntent(
      stateTransitionMod.openStateTransaction({ snapshot: {}, resync: true }),
      {
        assertions: [{ field: 'status', target: 'frontmatter', requirement: 'required', prior: 'none' }],
        subject: stateSectionSubject(statePath),
        syncRefresh: 'expected',
        expected: 'transition',
      },
    );
    const result = applyStateWriteIntent(statePath, intent, [{ op: 'clear-paused-status' }], ctx);
    if (!result.ok && result.written) {
      // The file was written and reads back differently: its status is what counts.
      const after = fileStatus();
      return {
        before, after, cleared: after !== null && after !== 'paused',
        reason: 'the repair was written but STATE.md differed when read again',
      };
    }
    if (!result.ok) {
      const stray = result.outOfScope.map((region) => `${region.region} ${formatDiagnosticToken(region.name)}`);
      return unchanged(`the repair was refused: ${result.reasons.join(', ')}${stray.length > 0 ? ` (${stray.join(', ')})` : ''}`);
    }
    // The conditions are tested again on the locked text.
    const reason = result.data?.['reason'];
    if (typeof reason === 'string') return unchanged(reason);
  } catch (err) {
    return unchanged(`the repair failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const finalStatus = fileStatus();
  return { before, after: finalStatus, cleared: finalStatus !== null && finalStatus !== 'paused' };
}

interface StateSessionResumeOptions extends StateSessionIdentityOptions {
  handoff?: string | null;
  action?: string | null;
  keep_handoff?: boolean;
}

function assertSingleLineSessionFlags(verb: string, flags: ReadonlyArray<readonly [string, string | null | undefined]>): void {
  for (const [flag, value] of flags) {
    if (typeof value === 'string' && FIELD_LINE_BREAK_RE.test(value)) error(`state ${verb}: ${flag} must be a single line`);
  }
}

/**
 * #6796: `state session-resume` — the resumed session records "Session resumed,
 * proceeding to <action>", repairs a legacy paused status, and unlinks only its
 * own handoff. With no session id (no `--session`, no runtime key) it writes and
 * deletes nothing. Every failure is reported in the payload, never thrown.
 */
function cmdStateSessionResume(ctx: ProjectContext, options: StateSessionResumeOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateSessionResume');
  assertSingleLineSessionFlags('session-resume', [['--session', options.session], ['--role', options.role], ['--role-id', options.role_id], ['--handoff', options.handoff], ['--action', options.action]]);
  const planning = planningRoot(ctx);
  const statePath = planningPaths(ctx).state;
  const identity = resolveSessionIdentity(planning, { session: options.session, role: options.role, role_id: options.role_id });
  let recorded = false;
  let sessionRecord: SessionRecordWriteResult | null = null;
  let status: LegacyStatusRepair = { before: null, after: null, cleared: false, reason: 'no session id' };
  if (identity.session_id !== null) {
    const stoppedAt = options.action ? `Session resumed, proceeding to ${options.action}` : 'Session resumed';
    const roleFlags = {
      ...(typeof options.role === 'string' && options.role !== '' ? { role: options.role } : {}),
      ...(typeof options.role_id === 'string' && options.role_id !== '' ? { role_id: options.role_id } : {}),
    };
    if (fs.existsSync(statePath)) {
      recorded = cmdStateRecordSession(ctx, { stopped_at: stoppedAt, session: identity.session_id, silent: true, ...roleFlags }, raw);
      status = repairLegacyPausedStatus(ctx, statePath);
    } else {
      status = { before: null, after: null, cleared: false, reason: 'STATE.md not found' };
      sessionRecord = writeSessionRecordForOptions(ctx, { stopped_at: stoppedAt, session: identity.session_id, ...roleFlags }, realClock.nowIso());
    }
  }
  const handoff = consumeHandoffs(planning, identity, { adopt: options.handoff ?? null, keep: options.keep_handoff === true });
  output({
    session_id: identity.session_id,
    role_id: identity.role_id,
    recorded,
    ...(sessionRecord === null ? {} : { session_record: sessionRecord }),
    status,
    handoff,
  }, raw, 'true');
}

/** #6796: `state sessions` — read-only view of every handoff and record, with who owns each. */
function cmdStateSessions(ctx: ProjectContext, options: StateSessionIdentityOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateSessions');
  assertSingleLineSessionFlags('sessions', [['--session', options.session], ['--role', options.role], ['--role-id', options.role_id]]);
  const planning = planningRoot(ctx);
  const identity = resolveSessionIdentity(planning, { session: options.session, role: options.role, role_id: options.role_id });
  output(listSessionHandoffs(planning, identity), raw, 'true');
}

/**
 * Match the session section body from a STATE.md body. #1101: recognise the
 * bootstrap `## Session Continuity` heading but PREFER the normalized `## Session`
 * block when both exist (legacy duplicate files), so the reader agrees with the
 * writer (which updates `## Session` first). Level-2-exact heading match
 * (excludes an h3 `### Session Continuity`); the exact `'session continuity'`
 * text match still excludes `## Session Continuity Archive` (preserving the
 * #2444 scoping). Migrated onto the `collectSection` seam (#2143 audit,
 * epic #2143): CRLF-safe — the prior hand-rolled `[ \t]*\n` regex silently
 * failed to match a CRLF `## Session\r\n` heading line (the `\r` broke the
 * `[ \t]*\n` boundary); `tokenizeHeadings` strips the trailing `\r` before
 * heading-text extraction, so this now matches CRLF headings too.
 * Returns the section body, or null.
 */
function matchSessionSection(body: string): string | null {
  return matchSessionSpan(body)?.body ?? null;
}

/** The session section with its place in `body`. */
function matchSessionSpan(body: string): ReturnType<typeof collectSection> {
  return stateSessionSpan(body);
}

/**
 * Match the "Current Position" section body from a STATE.md body. #2956: this
 * is the Phase analogue of matchSessionSection. `Phase` canonically lives under
 * `## Current Position` (gsd-core/templates/state.md), so — like Stopped At /
 * Paused At under `## Session` — it must be extracted from THAT section, not
 * from the first `Phase:` / `**Phase:**` line anywhere in the body. Without the
 * scope, a historical `Phase:` line in an archive section silently overwrites
 * `current_phase` on every write, and because `current_phase` is routing input
 * for gsd-progress / --next the rewind routes work to the wrong phase.
 *
 * Level-flexible: the canonical template uses an h2 `## Current Position`, the
 * bootstrap template an h3 `### Current Position` (templates/state.md). Both
 * must match — mirroring how matchSessionSection recognises `## Session` and
 * `## Session Continuity`. Exact 'current position' text match (case-insensitive)
 * excludes unrelated headings. Built on the same `collectSection` seam as
 * matchSessionSection, so it inherits that seam's CRLF tolerance (#2444 fix).
 * Returns the section body, or null (caller falls back to full-body search).
 *
 * The scoping logic now lives in state-document.cjs's `stateCurrentPositionSlice`
 * (the module that owns STATE.md field extraction) — this is a thin alias kept
 * for call-site stability. Two copies of this scope would be exactly the kind
 * of generative-fix divergence the repo's parity rule exists to prevent.
 */
function matchCurrentPositionSection(body: string): string | null {
  return stateCurrentPositionSlice(body);
}

/**
 * #2567: prevent a stale archive "Last activity:" line from overwriting a
 * newer frontmatter value. `stateExtractField` matches the first body
 * occurrence, which may be a historical line in an archive section. Unlike
 * Stopped At / Paused At (which canonically live in `## Session`), Last
 * Activity has no single canonical section — it appears in the preamble,
 * `## Configuration`, and `## Current Position` across STATE.md layouts, so a
 * section scope cannot reliably exclude archive copies. Guard the
 * information-losing direction instead: when the body-derived date is OLDER
 * than the existing frontmatter date, keep the existing value and its
 * description. Applied at both the write seam (syncStateFrontmatter) and the
 * read seam (cmdStateJson) so they agree. Date fields only — non-date values
 * pass through unchanged.
 */
function preferNewerLastActivity(
  existingFm: Record<string, unknown> | null,
  derivedFm: Record<string, unknown>,
): void {
  if (!existingFm) return;
  const exRaw = existingFm['last_activity'];
  const derRaw = derivedFm['last_activity'];
  if (typeof exRaw !== 'string' || typeof derRaw !== 'string') return;
  const exDate = exRaw.slice(0, 10);
  const derDate = derRaw.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(exDate) || !/^\d{4}-\d{2}-\d{2}$/.test(derDate)) return;
  // #3258: this guard now protects only `last_activity` (a `derive` row) against
  // the stale-archive regression (#2567). `last_activity_desc` used to be
  // restored here too (both the older-date and the #3052 same-date branches),
  // but that was a date-comparison rule — a DIFFERENT policy from the
  // `preserve-when-unchanged` row its FIELD_CLASSIFICATION entry declares.
  // Keeping both was two rules that could disagree. last_activity_desc is now
  // governed by exactly one rule: its table row, enforced by
  // applyStatePreservation's #1230 delta heuristic on the RMW path (where every
  // desc-preserving transition — planned-phase / advance / complete / milestone
  // — runs). The #3052 same-date contract still holds via that delta rule.
  if (derDate < exDate) {
    derivedFm['last_activity'] = exRaw;
  }
}

function parseProsePhaseField(
  value: string | null,
  convention?: string | null,
  directoryContext?: PhaseDirectoryContext,
): { phase: string | null; name: string | null } {
  // #2121 Phase 2 (#2125): delegate to the canonical anchored parser so this
  // module holds no independent prose phase-id regex. Drives #2111 — the
  // anchored parser returns { phase: null } for a "Milestone vX.Y complete"
  // body line (the old unanchored regex mined the minor-version digit, e.g.
  // v0.5 -> "5"), so syncStateFrontmatter's #905 guard preserves the real
  // current_phase instead of clobbering it.
  // #5626: under `milestone-prefixed` the id is the whole `M-NN`; the convention comes from its owner.
  const parsed = parsePhaseFromProse(value, convention, directoryContext);
  // #6506: `01.1 (Hotfix pass) — not planned yet`: the parenthetical on the id is the name, the prose after the dash a note.
  const parenName = parenNameAfterPhaseId(value);
  return parenName !== null && parsed.phase !== null ? { phase: parsed.phase, name: parenName } : parsed;
}

function resolveStatePhase(fm: Record<string, unknown>, body: string, convention?: string | null, directoryContext?: PhaseDirectoryContext): {
  phase: string | null;
  name: string | null;
  sources: {
    frontmatter: string | null;
    legacy_current_phase: string | null;
    current_position_phase: string | null;
  };
} {
  const currentPositionScope = matchCurrentPositionSection(body) ?? body;
  const frontmatterRaw = stateFieldValue(fm, body, 'current_phase', null).value;
  const legacyRaw = stateFieldValue(fm, currentPositionScope, null, 'Current Phase').value;
  const currentPositionRaw = stateFieldValue(fm, currentPositionScope, null, 'Phase').value;
  const sources = {
    frontmatter: parseProsePhaseField(frontmatterRaw, convention, directoryContext).phase,
    legacy_current_phase: parseProsePhaseField(legacyRaw, convention, directoryContext).phase,
    current_position_phase: parseProsePhaseField(currentPositionRaw, convention, directoryContext).phase,
  };
  const prosePhase = parseProsePhaseField(currentPositionRaw, convention, directoryContext);
  return {
    phase: sources.frontmatter ?? sources.legacy_current_phase ?? sources.current_position_phase,
    name: stateFieldValue(fm, body, 'current_phase_name', null).value
      ?? stateFieldValue(fm, currentPositionScope, null, 'Current Phase Name').value
      ?? prosePhase.name,
    sources,
  };
}

/**
 * Resolve a STATE.md's own current phase id from the document itself — the
 * WRITE-PATH ladder shared by `cmdStateAddDecision` (#3231) and
 * `cmdStateAddRoadmapEvolution` (#3481), extracted from the ladder
 * `cmdStatePrune` already ran (#1760).
 *
 * The rungs are the canonical ones owned by state-document.cjs's
 * `stateFieldValue` (#3187, ADR-3180 §7.7): frontmatter `current_phase` → body
 * `Current Phase` field → prose `Phase: X of Y` scoped to `## Current
 * Position`.
 *
 * #1776: the prose rung stays scoped to `## Current Position`. Over the whole
 * body, `stateExtractField`'s pipe-table fallback matches any `| Phase | N |`
 * row — e.g. a historical verification table — and would resolve a stale phase.
 * Frontmatter and the explicit `Current Phase` field are unambiguous, so they
 * stay document-wide. `cmdStateSnapshot` deliberately keeps the looser
 * whole-body fallback for its own prose rung and is not routed through here.
 *
 * Returns the id exactly as written, NOT parsed to a number: phase ids are not
 * always integers (`11-01` and `04.1` are both real). Callers needing an
 * integer parse it themselves. Returns null when no rung carries a value — a
 * genuinely absent phase is a real answer (§7.7 behavior table row 4), and
 * callers must render it as unknown rather than guess one.
 *
 * NOT the same function as `resolveStatePhase` above (#3208), and deliberately
 * not routed through it — the difference is one line and it is the whole point:
 *
 *   resolveStatePhase:     matchCurrentPositionSection(body) ?? body
 *   resolveCurrentPhaseId: null when the section is absent
 *
 * That `?? body` fallback is exactly the #1776 hazard. With no `## Current
 * Position` section, the prose rung widens to the entire document, where
 * `stateExtractField`'s pipe-table fallback matches any `| Phase | N |` row —
 * a historical verification table included — and resolves a stale phase.
 *
 * `resolveStatePhase`'s callers (`cmdStateSnapshot`, `cmdStateValidate`) READ
 * and report; a stale guess there is a wrong line in output a human is already
 * looking at. This function's callers WRITE: `cmdStateAddDecision` and
 * `cmdStateAddRoadmapEvolution` persist the result into records that outlive
 * the session, and `cmdStatePrune` decides what to delete from it. A wrong
 * phase there is durable and silent, so the write path takes the strict rung
 * and renders `?` rather than guessing.
 *
 * Reconcile the two only by giving `resolveStatePhase` an explicit scope
 * parameter — never by pointing this at it and dropping the difference.
 */
function resolveCurrentPhaseId(fm: Record<string, unknown>, body: string, convention?: string | null, directoryContext?: PhaseDirectoryContext): string | null {
  const positionSection = sliceCurrentPositionSection(body);
  const prosePhase =
    positionSection !== null ? parseProsePhaseField(stateFieldValue(fm, positionSection, null, 'Phase').value, convention, directoryContext).phase : null;
  return stateFieldValue(fm, body, 'current_phase', 'Current Phase').value ?? prosePhase;
}

function parseProseLastActivityField(value: string | null): { date: string | null; description: string | null } {
  if (!value) return { date: null, description: null };
  const match = value.match(/^(\d{4}-\d{2}-\d{2})(?:\s+[—-]{1,2}\s+(.+))?$/);
  if (!match) return { date: value, description: null };
  return {
    date: match[1],
    description: match[2]?.trim() || null,
  };
}

function cmdStateSnapshot(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateSnapshot');
  const statePath = planningPaths(ctx).state;

  if (!fs.existsSync(statePath)) {
    output({ error: 'STATE.md not found' }, raw, undefined);
    return;
  }

  const content = fs.readFileSync(statePath, 'utf-8');

  // Bug #3265: prefer YAML frontmatter for canonical scalar fields so that a
  // body table cell containing **Status:** Y cannot shadow the authoritative
  // frontmatter value.  Mirrors the fix in sdk/src/query/state.ts.
  // Pass statePath so a truncated STATE.md is named in the #1882 diagnostic rather than
  // reported under a content digest — STATE.md is one of the artefacts epic #1879 is about.
  const fm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  const body = stripFrontmatter(content);

  // #3187: frontmatter-scalar-then-body-field precedence is owned by
  // state-document.cjs's `stateFieldValue` (ADR-3180 §7.7) — this function no
  // longer holds its own fmScalar ladder.

  // Extract basic fields — frontmatter keys take precedence over body
  // #2956: scope `Phase` extraction to ## Current Position so a historical
  // Phase: / **Phase:** line in an archive section cannot overwrite the current
  // value. Phase canonically lives in ## Current Position (templates/state.md),
  // so it is scopeable exactly like Stopped At under ## Session. Fall back to
  // full-body search only when no ## Current Position section exists, so files
  // with no section heading keep their current behaviour.
  const directoryContext = phaseDirectoryOptions(ctx);
  const resolvedPhase = resolveStatePhase(fm, body, resolvePhaseIdConvention(ctx), directoryContext);
  const currentPhase = resolvedPhase.phase;
  const currentPhaseName = resolvedPhase.name;
  const totalPhasesRaw = stateFieldValue(fm, body, 'total_phases', 'Total Phases').value;
  const currentPlan = stateFieldValue(fm, body, 'current_plan', 'Current Plan').value;
  const totalPlansRaw = stateFieldValue(fm, body, 'total_plans_in_phase', 'Total Plans in Phase').value;
  const status = stateFieldValue(fm, body, 'status', 'Status').value;
  const progressRaw = stateFieldValue(fm, body, 'progress', 'Progress').value;
  const rawLastActivity = stateFieldValue(fm, body, null, 'Last Activity').value ?? stateFieldValue(fm, body, null, 'Last activity').value;
  const proseLastActivity = parseProseLastActivityField(rawLastActivity);
  const lastActivity = stateFieldValue(fm, body, 'last_activity', null).value ?? proseLastActivity.date ?? rawLastActivity;
  const lastActivityDesc = stateFieldValue(fm, body, 'last_activity_desc', 'Last Activity Description').value ?? proseLastActivity.description;
  // #2956: Paused At canonically lives in ## Session (see the comment above
  // preferNewerLastActivity and the write seam in buildStateFrontmatter). The
  // write seam already scopes it to ## Session; this read seam must agree, so a
  // stale "Paused At:" in a Session Continuity Archive cannot win here either.
  const sessionScope = sessionFieldScope(body);
  const pausedAt = stateFieldValue(fm, sessionScope, 'paused_at', 'Paused At').value;

  // Parse numeric fields
  const totalPhases = totalPhasesRaw ? parseInt(totalPhasesRaw, 10) : null;
  const totalPlansInPhase = totalPlansRaw ? parseInt(totalPlansRaw, 10) : null;
  const progressPercent = readProgressPercent(progressRaw);

  const decisions = readStateDecisions(body).entries;
  const blockers = readStateBlockers(body).entries;

  // Extract session info
  const session: StateSnapshotSession = {
    last_date: null,
    stopped_at: null,
    resume_file: null,
  };

  // #1101: prefer the canonical `## Session` block, falling back to the bootstrap
  // `## Session Continuity` heading. See matchSessionSection for the anchoring.
  const sessionMatch = matchSessionSection(body);
  if (sessionMatch !== null) {
    // #4998: fenced example lines are not fields (as for sessionFieldScope).
    const sessionSection = maskFencedLines(sessionMatch);
    // Accept both `**Last Date:**` (canonical template form) and `**Last session:**`
    // (the form written by the DWIM auto-create / normalize path added for #944).
    const lastDateMatch = sessionSection.match(/\*\*Last Date:\*\*\s*(.+)/i)
      || sessionSection.match(/^Last Date:\s*(.+)/im)
      || sessionSection.match(/\*\*Last session:\*\*\s*(.+)/i)
      || sessionSection.match(/^Last session:\s*(.+)/im);
    const stoppedAtMatch = sessionSection.match(/\*\*Stopped At:\*\*\s*(.+)/i)
      || sessionSection.match(/^Stopped At:\s*(.+)/im);
    const resumeFileMatch = sessionSection.match(/\*\*Resume File:\*\*\s*(.+)/i)
      || sessionSection.match(/^Resume File:\s*(.+)/im);

    if (lastDateMatch) session.last_date = lastDateMatch[1].trim();
    if (stoppedAtMatch) session.stopped_at = stoppedAtMatch[1].trim();
    if (resumeFileMatch) session.resume_file = resumeFileMatch[1].trim();
  }

  const result = {
    current_phase: currentPhase,
    current_phase_name: currentPhaseName,
    total_phases: totalPhases,
    current_plan: currentPlan,
    total_plans_in_phase: totalPlansInPhase,
    status,
    progress_percent: progressPercent,
    last_activity: lastActivity,
    last_activity_desc: lastActivityDesc,
    decisions,
    blockers,
    paused_at: pausedAt,
    session,
  };

  output(result, raw, undefined);
}

// ─── State Frontmatter Sync ──────────────────────────────────────────────────

// `phaseKeyFromToken` / `phaseKeyFromDir` — the canonical key for matching a
// ROADMAP phase token against an on-disk phase directory — moved to the
// phase-id owner module in #2562 so every consumer derives BOTH sides of a
// phase comparison from the same function (see phase-id.cts). Imported at the
// top of this file; call sites below are unchanged. #612 threads the optional
// `convention` through that owner's `phaseKeyFromDir` (see phase-id.cts) rather
// than re-deriving a bracket-aware key here.

/**
 * #612: is the asserted milestone bounded to a heading in this ROADMAP?
 *
 * The legacy rule matches STATE's milestone STRING (`v2.0`) inside a heading.
 * The ADR-canonical bracket milestone heading is `## [GSD.02] Foundation` — a
 * name, no version — so that rule finds nothing, the milestone reads as
 * unbounded, and total_phases falls back to the on-disk directory count. Under
 * the bracket convention the milestone integer in the bracket is matched against
 * the `vN` of the milestone string instead (READING-B parity). Gated, and only
 * consulted after the legacy rule has already failed, so no non-bracket repo
 * changes answer.
 */
function isMilestoneBounded(roadmapRaw: string, milestone: string, convention?: string | null): boolean {
  // #3184: preserve roadmap-parser's canonical legacy answer and compose the
  // gated bracket extension on top of it. Re-deriving the version-heading
  // grammar here would restore the boundary drift that #3184 removed.
  if (isMilestoneBoundedInRoadmap(roadmapRaw, String(milestone).trim())) return true;
  if (convention !== 'bracket') return false;
  const vMatch = String(milestone).trim().match(/^v(\d+)/i);
  const milestoneInt = vMatch ? parseInt(vMatch[1], 10) : NaN;
  if (!Number.isSafeInteger(milestoneInt)) return false;
  // Canonical spelling only — see the note in roadmap-parser's scoping branch.
  // Accepting `0*N` here bounded a milestone whose phases were invisible, which
  // un-suppressed a progress percent computed off an unscoped disk count.
  // #2761 M3: that padding rule and the grammar both come from the owner's
  // `bracketMilestoneIntroSrcFor`. This line and roadmap-parser's selector were
  // character-identical re-typings of one pattern, so "canonical spelling only"
  // was a convention two files had to keep agreeing on by hand — and the drift
  // guard could not see either copy.
  // #612 round-4 (Major 1, F12): fence-aware via tokenizeHeadings, not a raw
  // `.test(roadmapRaw)` — a FENCED `[GSD.02]` example heading (the ONLY one
  // in the document, with no real section for the asserted milestone at
  // all) previously bounded a milestone that isn't actually in the roadmap,
  // un-suppressing a percent computed off the wrong (prior-milestone-plus-
  // whole-disk) phase set. tokenizeHeadings never produces a token for a
  // fenced line, so a fenced-only example can no longer satisfy this test.
  const bracketMilestoneHeadingRe = new RegExp(`^${bracketMilestoneIntroSrcFor(milestoneInt)}`, 'i');
  // #612 round-5 (Minor 1): skip ≤3-space-indented tokens — `h.offset` is
  // tokenizeHeadings' LINE-START offset, not the `#` character, so an
  // indented heading here would bound a milestone the line-start-anchored
  // raw predecessor never matched. Restores raw parity; see roadmap-parser's
  // matching selector-reconstruction comment for the full rationale.
  return tokenizeHeadings(roadmapRaw).some(
    (h) => h.level <= 3 && roadmapRaw[h.offset] === '#' && bracketMilestoneHeadingRe.test(h.text),
  );
}

/**
 * Extract the set of retired/folded phase keys from a ROADMAP milestone scope
 * (#1514). A retired phase is struck through with GFM strikethrough,
 * e.g. `- [x] ~~**Phase 04: Delta**~~ — folded into Phase 05; number retired`.
 * Such a phase keeps a `[x]` mark and often a directory but ships no completion
 * artifact, so it would otherwise inflate `total_phases` (the denominator)
 * without ever satisfying the numerator, freezing a shipped milestone below
 * 100%.
 *
 * Detection is scoped to the lines that canonically mark a phase retired — a
 * checklist entry (`- [x] …`) or a phase heading (`#### Phase …`) — and within
 * those, only a struck span whose SUBJECT is the phase counts: the phase
 * reference must sit at the start of the `~~…~~` span (after optional markdown
 * emphasis), as in `~~**Phase 04: Delta**~~`, `~~Phase 04~~`, or
 * `~~Phase PROJ-42~~`. This ignores struck PROSE that merely mentions a phase
 * (a goal line `~~folded into Phase 05~~`, or `~~Phase 04 was renamed~~`) and
 * the fold target in `~~Phase 04~~ — folded into Phase 05` (outside the span).
 * The phase token shape mirrors the heading counter's `[\w][\w.-]*` so numeric,
 * decimal, and project-code IDs are detected alike. Returns canonical keys
 * (see phaseKeyFromToken).
 */
function extractRetiredPhaseNumbers(scope: string, convention?: string | null, directoryContext?: PhaseDirectoryContext): Set<string> {
  const retired = new Set<string>();
  const isChecklistOrHeading = /^\s*(?:[-*+]\s*\[[ xX]\]|#{1,6}\s)/;
  // #612: the retirement filter has to widen with the counter it protects. The
  // canonical #1514 gesture strikes the checklist BULLET and leaves the detail
  // heading intact, so a bracket-form retirement went undetected and the phase
  // stayed in the denominator forever — a shipped bracket milestone could never
  // reach 100%. Same selection rule as the counter: a non-bracket repo compiles
  // the bare `Phase\s+` this line spelled before.
  const introSrc = phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, convention);
  const phaseRefRe = new RegExp(`^[\\s*_]*${introSrc}([\\w][\\w.-]*)`, 'i');
  // #612 round-5 (Major 1): fence-aware on the BRACKET path only — a fenced
  // AUTHORING EXAMPLE of the #1514 retirement gesture, spelled in bracket
  // form, must not retire a real phase. Reuses markdown-sectionizer's
  // single-owner stripFencedCode rather than a second fence parser. Legacy
  // stays the raw `scope`, byte-identical — its own fenced-example hazard is
  // pre-existing and out of scope.
  const scanScope = convention === 'bracket' ? stripFencedCode(scope).text : scope;
  for (const line of scanScope.split(/\r?\n/)) {
    if (!isChecklistOrHeading.test(line)) continue;
    const strikeSpan = /~~([^~]*?)~~/g;
    let s: RegExpExecArray | null;
    while ((s = strikeSpan.exec(line)) !== null) {
      const phaseRef = phaseRefRe.exec(s[1]);
      // Require a digit so struck prose like ~~Phase Overview~~ is ignored.
      if (phaseRef && (directoryContext?.phaseNaming === 'custom' || /\d/.test(phaseRef[1]))) retired.add(phaseKeyFromToken(phaseRef[1], directoryContext));
    }
  }
  return retired;
}

/**
 * #612 (round-4 fix): the single shared implementation for the phase-heading
 * counter `buildStateFrontmatter` (read path) and `cmdStateSync` (write
 * path) each built inline as an independent copy. The comment at each call
 * site already claimed "the two counters must see the same phases or
 * `state json` and `state sync` report different totals for one repo
 * (#3242 Bug B)" — this makes that invariant STRUCTURAL (one implementation,
 * two call sites) instead of two copies a future edit could silently
 * diverge.
 *
 * Two DELIBERATELY DIFFERENT counting strategies, selected by `convention`:
 *
 * - BRACKET: counts via `tokenizeHeadings(scope)` at levels 2-4 (mirroring
 *   `getMilestonePhaseFilter`'s own level bound, `roadmap-parser.cts:1090`),
 *   testing each heading's (hash-stripped, fence-STRIPPED-by-construction)
 *   text against the phase-heading-intro grammar directly. Fence-aware by
 *   construction — `tokenizeHeadings` never produces a token for a fenced
 *   line — closing round-4's Major 1: a fenced EXAMPLE phase heading in the
 *   preamble (`` ### [GSD.02] 05: Example phase `` inside a
 *   ` ```markdown ` block) previously inflated this count via the raw regex
 *   below, which ran over the whole scope STRING with no fence awareness at
 *   all (F9, F10 — `total_phases` read 3 where the milestone has 2 real
 *   phases). The producer (`extractCurrentMilestone`'s returned scope
 *   string) is deliberately NOT changed — every other consumer of that
 *   string needs its full content fidelity, and the legacy path's identity
 *   forbids touching the string all consumers share; this fixes the
 *   COUNTING, not the scope.
 *
 * - LEGACY (any non-bracket convention, including unresolved/null): retain
 *   the existing raw `content.exec()` counting strategy. On the read path,
 *   route sentinel exclusion through #3185's canonical predicate; the sync
 *   path intentionally retains its pre-existing absence of that exclusion.
 *
 * `applyConventionTokenSentinelRules` makes the remaining convention-specific
 * asymmetry explicit. Both read and sync exclude bare bracket token 999; only
 * the read path excludes canonical legacy sentinels. Both bracket paths also
 * retain the bracket-id and bare-0 rules. Sharing the implementation therefore
 * cannot silently move either convention's total.
 */
function countRoadmapPhaseHeadings(
  scope: string,
  convention: string | null | undefined,
  retiredPhaseNums: Set<string>,
  applyConventionTokenSentinelRules: boolean,
  directoryContext?: PhaseDirectoryContext,
  // #6785: the whole document and its window scope. State and `roadmap analyze` share
  // `selectDeclarationScan`'s window-or-fallback rule, but each caller's own `declared`
  // reading decides whether the fallback replaces the window (state: headingDeclared;
  // analyze: phases.length > 0), so the two can scan different text. Omitted by a caller
  // that has only the window text.
  declarationSource?: { raw: string; scope: Scope; hasPhaseDirs: boolean },
): { count: number; keys: Set<string> | null } {
  // #7455: `keys` names the counted phases, and is null when none was counted by name.
  // The heading reading of one text: the count, and whether any non-sentinel heading declared (#6785).
  const scanHeadings = (text: string): { count: number; headingDeclared: boolean; keys: Set<string> } => {
    let count = 0;
    let headingDeclared = false;
    const keys = new Set<string>();
    if (convention === 'bracket') {
      const introSrc = phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, convention, true);
      const phaseHeadingPattern = new RegExp(`^${introSrc}([\\w][\\w.-]*)(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:`, 'i');
      for (const h of tokenizeHeadings(text)) {
        if (h.level < 2 || h.level > 4) continue;
        const m = phaseHeadingPattern.exec(h.text);
        if (!m) continue;
        const bracketId = m[1];
        const token = m[2];
        // Only count tokens that contain at least one digit — excludes
        // pure-word section headings (Overview, Details) while keeping
        // numeric phases (01, 05.1) and project-code IDs (PROJ-42).
        if (!/\d/.test(token)) continue;
        // A sentinel heading declares nothing, as in `roadmap analyze`: the
        // bullets below an icebox heading are the window's declarations.
        if (!roadmapParserMod.isSentinelPhase(token, bracketId)) headingDeclared = true;
        // #612 READING-B: a bracket heading carries its sentinel in the
        // bracket, so `### [GSD.999] 01:` is an icebox item even though its
        // token is `01`.
        if (bracketId && isSentinelPhaseId(`${bracketId}-${token}`, 'bracket')) continue;
        // #612: under bracket the token rule composes with the bracket-id
        // check as the engine's {0, 999} sentinel set.
        if (bracketId && /^0\b/.test(token)) continue;
        if (applyConventionTokenSentinelRules && /^999\b/.test(token)) continue;
        // #1514: retired/folded phases are struck through in the ROADMAP;
        // exclude them from the denominator (they can never be completed).
        if (retiredPhaseNums.has(phaseKeyFromToken(token, directoryContext))) continue;
        keys.add(phaseKeyFromToken(token, directoryContext));
        count++;
      }
      return { count, headingDeclared, keys };
    }
    // LEGACY keeps its own sentinel rules (#3185 owns the read-path sentinel
    // predicate; sync deliberately preserves its prior behavior). #5880: the
    // headings themselves come from the one tokenizer the bracket branch uses, so
    // only real ATX headings (levels 2-4, outside fences, at line start) count.
    // A raw scan over the scope text also counted a heading quoted in a code span,
    // a blockquote, a sentence, or the tail of a `#####` line.
    const phaseHeadingPattern = new RegExp(`^${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, convention, true)}([\\w][\\w.-]*)(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:`, 'i');
    for (const h of tokenizeHeadings(text)) {
      if (h.level < 2 || h.level > 4) continue;
      const m = phaseHeadingPattern.exec(h.text);
      if (!m) continue;
      const token = m[1];
      if (!/\d/.test(token)) continue;
      // Same rule on read and sync: the heading declares only when it is not a
      // sentinel; only the count keeps its legacy read/sync asymmetry.
      const sentinel = roadmapParserMod.isSentinelPhase(token);
      if (!sentinel) headingDeclared = true;
      if (applyConventionTokenSentinelRules && sentinel) continue;
      if (retiredPhaseNums.has(phaseKeyFromToken(token, directoryContext))) continue;
      keys.add(phaseKeyFromToken(token, directoryContext));
      count++;
    }
    return { count, headingDeclared, keys };
  };
  const selected = declarationSource === undefined
    ? { result: scanHeadings(scope), content: scope }
    : roadmapParserMod.selectDeclarationScan({
      rawContent: declarationSource.raw,
      window: scope,
      scope: declarationSource.scope,
      hasPhaseDirs: declarationSource.hasPhaseDirs,
      scan: scanHeadings,
      declared: (reading) => reading.headingDeclared,
    });
  // #6785: only when the heading scan declared nothing does the declaration come
  // from checklist bullets or a table, with `roadmap analyze`'s precedence
  // (`scanMilestoneNonHeadingPhaseDecls`). A window that declares headings keeps
  // its heading total, so a sibling milestone's deferred bullet or a Progress-table
  // row never joins it and `state` agrees with `roadmap analyze`. The window's
  // detail headings can sit after the next milestone heading, which is why a
  // bullet- or table-declared milestone has no heading in its window.
  if (selected.result.headingDeclared) return { count: selected.result.count, keys: selected.result.keys };
  let declared = 0;
  const declaredKeys = new Set<string>();
  const customIds = directoryContext?.phaseNaming === 'custom' && convention !== 'bracket';
  for (const { token, bracketId } of roadmapParserMod.scanMilestoneNonHeadingPhaseDecls(selected.content, convention, customIds)) {
    // New declarations have no legacy sync total to preserve, so the sentinel
    // predicate `roadmap analyze` uses applies on both paths and read and sync
    // cannot disagree on them.
    if (roadmapParserMod.isSentinelPhase(token, bracketId)) continue;
    if (retiredPhaseNums.has(phaseKeyFromToken(token, directoryContext))) continue;
    declaredKeys.add(phaseKeyFromToken(token, directoryContext));
    declared++;
  }
  // A window whose headings are all sentinels declares through its bullets; with
  // none of those either, the heading count keeps its legacy value (the sync
  // path still counts a sentinel-only window's headings).
  if (declared > 0) return { count: declared, keys: declaredKeys };
  return { count: selected.result.count, keys: selected.result.keys.size > 0 ? selected.result.keys : null };
}

/**
 * The phase directories every STATE.md frontmatter rebuild scans, and the
 * ROADMAP facts derived alongside them — the ONE owner of that set (#5118).
 *
 * `phaseDirs` is milestone-scoped (`listMilestonePhaseDirs`), drops retired
 * phases (#1514) and holds exactly one directory per normalized phase key
 * (Bug #2445, deterministic tie-break #3355). `buildStateFrontmatter` counts
 * from it, and `statePhaseDirsToScan` hands it to `phase remove`'s pre-write
 * validation, so the two cannot disagree about which reports a rebuild reads.
 */
function scanStatePhaseDirs(
  ctx: ProjectContext,
  phasesDir: string,
  phaseConvention: string | null,
  storedMilestone?: string | null,
  // `quiet` suppresses ONLY the duplicate-phase-key stderr warning. A pre-write
  // validation pass that is followed by the real rebuild scan sets it, so the
  // one command prints the warning once (the rebuild scan owns the warning).
  options: { quiet?: boolean } = {},
): {
  phaseDirs: string[];
  phaseDirScope: Scope;
  roadmapScope: string | null;
  roadmapScopeKind: Scope;
  roadmapRaw: string | null;
  retiredPhaseNums: Set<string>;
  directoryContext: PhaseDirectoryContext;
} {
  // Read the current-milestone ROADMAP scope once: it feeds both the
  // heading-based phase count and the retired/folded-phase
  // exclusion (#1514). Computed before the disk scan so retired phases
  // can be dropped from the dir set too.
  let roadmapScope: string | null = null;
  let roadmapScopeKind: Scope = SCOPE.COMPLETE;
  let roadmapRaw: string | null = null;
  let retiredPhaseNums = new Set<string>();
  let directoryContext = phaseDirectoryOptions(ctx, undefined, '');
  try {
    const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
    roadmapRaw = platformReadSync(roadmapPath);
    if (roadmapRaw !== null) {
      const scoped = extractCurrentMilestoneScoped(roadmapRaw, ctx);
      roadmapScope = scoped.value;
      roadmapScopeKind = scoped.scope;
      directoryContext = {...directoryContext, roadmap: roadmapRaw};
      retiredPhaseNums = extractRetiredPhaseNumbers(roadmapScope, phaseConvention, directoryContext);
    }
  } catch { /* fall through: no roadmap scope → no retired exclusion */ }

  // #3017: scope the milestone filter to the STORED milestone when available,
  // so a state.* write doesn't auto-derive (and mis-bind) to a different
  // milestone's heading and clobber the stored value + progress counts.
  // #3185 (ADR-3180 Decision 1): "which phase directories belong to the
  // CURRENT (stored) milestone" — routed through the canonical owner
  // instead of a hand-rolled readdirSync + isDirInMilestone filter
  // (which also never excluded sentinels, unlike the owner).
  const { value: allMatchingDirs, scope: phaseDirScope } = listMilestonePhaseDirs(phasesDir, {
    ctx,
    versionOverride: storedMilestone ?? null,
    phaseIdConvention: phaseConvention,
  });

  // Bug #2445: when stale phase dirs from a prior milestone remain in
  // .planning/phases/ alongside new dirs with the same phase number,
  // de-duplicate by normalized phase number keeping exactly one dir
  // per key (deterministic tie-break: see #3355 below). This prevents
  // double-counting (e.g. two "Phase 1" dirs).
  const seenPhaseNums = new Map<string, string>(); // normalizedNum -> dirName
  for (const dir of allMatchingDirs) {
    // #1514: a retired/folded phase keeps a directory but no completion
    // artifact; drop it from the disk phase set so it counts toward
    // neither the denominator nor the numerator (mirrors the heading
    // exclusion below). Project-code-aware via phaseKeyFromDir.
    if (retiredPhaseNums.size > 0 && retiredPhaseNums.has(phaseKeyFromDir(dir, phaseConvention, directoryContext))) continue;
    // #3185: dedup grouping routed through the canonical phaseKeyFromDir
    // (src/phase-id.cts) instead of a local leading-digits regex that
    // diverged from extractPhaseToken/phaseKeyFromDir on
    // project-code-prefixed dirs (whole dirname fell through as the key,
    // so a `PROJ-05`/`PROJ-05-slug` pair never deduped) and on
    // multi-segment milestone dirs. Same key surface used two lines
    // above for the retiredPhaseNums exclusion, so both filters agree.
    const key = phaseKeyFromDir(dir, phaseConvention, directoryContext);
    if (!seenPhaseNums.has(key)) {
      seenPhaseNums.set(key, dir);
    } else {
      // #3355: the survivor of a same-milestone collision must be
      // chosen from repository CONTENT, never from filesystem state.
      // The pre-#3355 tie-break was `mtimeMs` — a checkout-order
      // signal — so two byte-identical checkouts of the same commit
      // that wrote the colliding dirs in a different order picked
      // different survivors, and progress.total_plans /
      // completed_plans drifted across clones and CI runs. The
      // directory NAME is git-tracked content and a total order, so
      // the lexicographically-first dir wins deterministically. The
      // collision is still a project-level defect (duplicate phase
      // number in scope), so it is surfaced on stderr instead of
      // being silently resolved. The Bug #2445 invariant — exactly
      // one survivor per normalized phase number — is unchanged.
      const incumbent = seenPhaseNums.get(key) as string;
      const survivor = dir < incumbent ? dir : incumbent;
      seenPhaseNums.set(key, survivor);
      if (options.quiet !== true) process.stderr.write(
        `gsd: warning — phase directories '${incumbent}' and '${dir}' both normalize to phase key '${key}' (duplicate phase number in .planning/phases/); keeping '${survivor}' by deterministic lexicographic order. (#3355)\n`
      );
    }
  }
  return {
    phaseDirs: [...seenPhaseNums.values()],
    phaseDirScope,
    roadmapScope,
    roadmapScopeKind,
    roadmapRaw,
    retiredPhaseNums,
    directoryContext,
  };
}

/**
 * #6785: the whole-document half of `countRoadmapPhaseHeadings`' input: the raw ROADMAP, its
 * window scope, and whether any phase directory exists (the physical set, sentinels included,
 * exactly what `roadmap analyze` tests before its whole-document fallback).
 */
function roadmapDeclarationSource(
  raw: string | null,
  scope: Scope,
  phasesDir: string,
): { raw: string; scope: Scope; hasPhaseDirs: boolean } | undefined {
  if (raw === null) return undefined;
  return { raw, scope, hasPhaseDirs: listAllPhaseDirs(phasesDir, { includeSentinels: true }).value.length > 0 };
}

/**
 * #5038: does existing frontmatter assert an explicit null milestone, as
 * opposed to omitting the `milestone:` key? `extractFrontmatter` parses under
 * FAILSAFE_SCHEMA, so YAML null arrives as a string; classification is
 * delegated to classifyMilestoneScalar.
 */
function isMilestoneExplicitlyNull(existingFm: Record<string, unknown>): boolean {
  const raw = existingFm['milestone'];
  return typeof raw === 'string' && classifyMilestoneScalar(raw).explicitNull;
}

/**
 * The `Phase:` line the current phase and its name are read from: the one in
 * ## Current Position, or in the whole body when there is no such section.
 * The regeneration and the write's before/after comparison must both ask here,
 * or a `Phase:` line elsewhere reads as a move of the phase.
 */
function bodyPhaseLine(body: string): string | null {
  // #2956: without the scope, a historical Phase: / **Phase:** line in an
  // archive section overwrites current_phase, and the next read surfaces it.
  const visible = maskClosedFences(body);
  return stateExtractField(matchCurrentPositionSection(visible) ?? visible, 'Phase');
}

/**
 * Every body line the frontmatter regeneration reads a key from, as it reads it.
 * The write check judges these labels from its own list, `STATE_BODY_LABELS`: a
 * label read here is listed there with its keys, or a key would go unjudged.
 */
function readSyncBodyFields(body: string) {
  // #2444 / #2567: the session fields are read from the ## Session section (#1101:
  // else `## Session Continuity`), so archived prose never overwrites them.
  const session = sessionFieldScope(body);
  const visible = maskClosedFences(body);
  return {
    currentPhase: stateExtractField(visible, 'Current Phase'),
    currentPhaseName: stateExtractField(visible, 'Current Phase Name'),
    phaseLine: bodyPhaseLine(body),
    currentPlan: stateExtractField(visible, 'Current Plan'),
    totalPhases: stateExtractField(visible, 'Total Phases'),
    totalPlans: stateExtractField(visible, 'Total Plans in Phase'),
    status: stateExtractField(visible, 'Status'),
    progress: stateExtractField(visible, 'Progress'),
    lastActivity: stateExtractField(visible, 'Last Activity') ?? stateExtractField(visible, 'Last activity'),
    lastActivityDesc: stateExtractField(visible, 'Last Activity Description'),
    stoppedAt: stateExtractField(session, 'Stopped At') || stateExtractField(session, 'Stopped at'),
    pausedAt: stateExtractField(session, 'Paused At'),
  };
}

/**
 * The current phase the body names, as the frontmatter regeneration reads it.
 * `state sync` asks the same reader which phase it is about to write (#7205).
 */
function bodyCurrentPhase(
  bodyContent: string,
  ctx: ProjectContext | undefined,
  fields: ReturnType<typeof readSyncBodyFields> = readSyncBodyFields(bodyContent),
): { phase: string | null; name: string | null } {
  const prosePhase = parseProsePhaseField(
    fields.phaseLine,
    ctx?.projectRoot ? resolvePhaseIdConvention(ctx) : null,
    ctx ? phaseDirectoryOptions(ctx) : undefined,
  );
  return {
    phase: fields.currentPhase ?? prosePhase.phase,
    name: fields.currentPhaseName ?? prosePhase.name,
  };
}

/** The last activity's date and description, as the frontmatter regeneration reads them. */
function bodyLastActivity(fields: ReturnType<typeof readSyncBodyFields>): { date: string | null; description: string | null } {
  const prose = parseProseLastActivityField(fields.lastActivity);
  return { date: prose.date ?? fields.lastActivity, description: fields.lastActivityDesc ?? prose.description };
}

/**
 * Extract machine-readable fields from STATE.md markdown body and build
 * a YAML frontmatter object. Allows hooks and scripts to read state
 * reliably via `state json` instead of fragile regex parsing.
 */
function buildStateFrontmatter(
  bodyContent: string,
  ctx: ProjectContext | undefined,
  storedMilestone?: string | null,
  storedTotalPhases?: number | null,
  // #4094: the stored siblings of storedTotalPhases, threaded from each call
  // site exactly the same way — see readStoredProgressCounter below. Under the
  // #3354/#3573 withhold condition the disk scan returns null for all four
  // counters, and these stored values are what the progress block falls back
  // to (else the keys are omitted).
  storedCompletedPhases?: number | null,
  storedTotalPlans?: number | null,
  storedCompletedPlans?: number | null,
  // #5038: explicit `milestone: null` (vs an absent key); withholds progress
  // counters on a sectioned ROADMAP without the unbound warning.
  milestoneExplicitlyNull?: boolean,
  // #7266: out-param for the writers that may keep a stored percent.
  scopeReport?: ScopeReport,
  // A preview that a second scan follows: that scan owns the stderr warnings.
  quiet?: boolean,
): Record<string, unknown> {
  const cwd = ctx?.projectRoot;
  const fields = readSyncBodyFields(bodyContent);
  const { phase: currentPhase, name: currentPhaseName } = bodyCurrentPhase(bodyContent, ctx, fields);
  const {
    currentPlan, status, progress: progressRaw, stoppedAt, pausedAt, totalPhases: totalPhasesRaw,
  } = fields;
  const { date: lastActivity, description: lastActivityDesc } = bodyLastActivity(fields);

  let milestone: string | null = null;
  let milestoneName: string | null = null;
  // #1761 regression fix (#3216): the milestone STATE.md actually ASSERTS,
  // independent of whether getMilestoneInfo's identity scope is COMPLETE.
  // Needed below by the disk-scan block's `isMilestoneBoundedInRoadmap` guard
  // — that check answers "is the ASSERTED version bounded to a versioned
  // ROADMAP heading", a different question from "is the identity trustworthy
  // enough to persist" (`milestone` above). Conflating the two regressed
  // #1761: when a real STATE `milestone:` value has no matching ROADMAP
  // heading, `info.scope` is never COMPLETE (rightly — there's no curated
  // name to persist), but the version was still genuinely asserted and the
  // bounded check must still run on it, or the guard silently no-ops and
  // `state json` reports a conflated whole-document total_phases/percent.
  let assertedMilestoneVersion: string | null = null;
  if (cwd) {
    // DEAD catch removed (#2245 audit): getMilestoneInfo has its own outer
    // try/catch (roadmap-parser.cts) that already swallows every internal
    // failure and always returns a ScopedResult — it never throws, so this
    // wrapper could never be triggered.
    // #3216 (ADR-3180 §7.2 rule 6): this is the #3197 disk-write path. Rule 6
    // draws the line at the FIELD, not the scope as a whole — "a version known
    // but no name resolvable is TRUNCATED carrying {version, name: null} — the
    // version is a real answer, the name is a non-answer, and collapsing the
    // two is the failure this contract exists to prevent." So `milestone`
    // (the version) is written whenever COMPLETE or TRUNCATED — both carry a
    // genuine version per rule 6 — while `milestoneName` is written only on
    // COMPLETE, since TRUNCATED's name is by definition unresolved and must
    // never be fabricated. UNSCOPED/UNREADABLE have no real version either
    // way, so both stay null there. This mirrors cmdCommit (src/commands.cts),
    // which accepts COMPLETE or TRUNCATED for the same reason (the version is
    // real), and deliberately diverges from archivePhaseDirectories
    // (src/milestone.cts), which demands COMPLETE only because it uses the
    // value as a filesystem path component and a TRUNCATED version is not
    // safe to use there.
    const info = getMilestoneInfo(ctx);
    assertedMilestoneVersion = info.value ? info.value.version : null;
    if ((info.scope === SCOPE.COMPLETE || info.scope === SCOPE.TRUNCATED) && info.value) {
      milestone = info.value.version;
    }
    if (info.scope === SCOPE.COMPLETE && info.value) {
      milestoneName = info.value.name;
    }
  }

  // #7459: a body value that is no number gives no count.
  const bodyTotalPhases = totalPhasesRaw ? parseInt(totalPhasesRaw, 10) : NaN;
  let totalPhases: number | null = Number.isNaN(bodyTotalPhases) ? null : bodyTotalPhases;
  let completedPhases: number | null = null;
  // #4314: never seeded from the body's `Total Plans in Phase`, which is one
  // phase's count: the project total comes from the disk scan or the stored value.
  let totalPlans: number | null = null;
  let completedPlans: number | null = null;
  // #1761 read-path: set from cached.milestoneBounded inside the disk-scan
  // block; consumed at the percent computation to mirror the cmdStateSync guard.
  let milestoneUnbounded = false;
  // #3217 (ADR-3180 §7.6 rule 4, finding 1): the real listMilestonePhaseDirs
  // scope for the disk-scanned counts below, set from cached.phaseDirScope
  // when a fresh disk scan runs. SCOPE.COMPLETE is the correct default here
  // — NOT a rule-4 hardcode — for the cases where no disk scan happens at all
  // (no cwd, or phasesDir absent): totalPhases/totalPlans then come straight
  // from the pre-existing frontmatter fields parsed above, a path this phase
  // does not touch and which predates listMilestonePhaseDirs entirely.
  let diskScope: Scope = SCOPE.COMPLETE;
  let openPhases: OpenPhases | undefined;
  // #7266: false when no disk scan ran, so nothing here was measured. Not a scope.
  let scanned = false;
  let archivedUnmeasured = false;

  // #612: resolved ONCE per call, federated workstream -> root, and shared by
  // the heading counter, the retirement filter and the retired-directory skip so
  // no two of them can split on different answers.
  const phaseConvention = cwd ? resolvePhaseIdConvention(ctx) : null;

  if (cwd) {
    try {
      const phasesDir = planningPaths(ctx).phases;
      if (fs.existsSync(phasesDir)) {
        // Use cached disk scan when available — avoids N+1 readdirSync calls
        // on repeated buildStateFrontmatter invocations within the same process (#1967)
        const cacheKey = JSON.stringify([
          phasesDir, phaseConvention, storedMilestone ?? null, milestoneExplicitlyNull === true, assertedMilestoneVersion,
        ]);
        let cached = _diskScanCache.get(cacheKey);
        if (!cached) {
          // The ROADMAP scope + the deduped, milestone-scoped disk phase set:
          // one owner (scanStatePhaseDirs, above buildStateFrontmatter) so the
          // #5118 pre-write validation in `phase remove` reads exactly this set.
          // #5038: an explicit-null `storedMilestone` is text, not a version;
          // pass a real null so it never reaches the phase-dir version filter.
          const {
            phaseDirs,
            phaseDirScope,
            roadmapScope,
            roadmapScopeKind,
            roadmapRaw,
            retiredPhaseNums,
            directoryContext,
          } = scanStatePhaseDirs(ctx, phasesDir, phaseConvention, milestoneExplicitlyNull ? null : storedMilestone, { quiet });

          let diskTotalPlans = 0;
          let diskTotalSummaries = 0;
          const folders: { key: string; complete: boolean; reopened: boolean; fraction: number | null }[] = [];
          // #7455: a folder that cannot be listed is not a folder without a plan: the scan is
          // then no evidence.
          const unreadableDirs: string[] = [];

          for (const dir of phaseDirs) {
            const phaseDir = path.join(phasesDir, dir);
            const { planCount, summaryCount, scope: folderScope } = scanPhasePlans(phaseDir);
            if (folderScope !== SCOPE.COMPLETE) unreadableDirs.push(dir);
            diskTotalPlans += planCount;
            diskTotalSummaries += summaryCount;
            // ADR-3180 §7.4 (#3186, #2957 disk-strict): "which phases are
            // complete" is the completion question, routed through the single
            // canonical owner (isPhaseComplete, src/verification.cts) — NOT
            // scanPhasePlans's own `completed` field, which only answers "are
            // all plans summarized" (a different question; see plan-scan.cts's
            // own comment on that field). Folding this consumer onto the raw
            // summaries-met flag was the exact "consolidate two of three and
            // leave the third" gap §7.4's forcing function rules out.
            // #612: `phaseConvention` threaded so a bracket phase dir resolves
            // and scopes its verification report like its legacy twin — the
            // read-side half of the same thread cmdStateSync gets below.
            const completion = isPhaseComplete(phaseDir, { ctx: resolveProjectContext(phaseDir), convention: phaseConvention });
            // #5118 (no write before the error): every STATE.md write rebuilds
            // this frontmatter BEFORE its write, so a report whose `status` is
            // outside the closed set fails the write here — the owner's error,
            // rethrown past the best-effort catch below, nothing persisted and
            // nothing cached.
            if (completion.value.statusError) throw completion.value.statusError;
            folders.push({
              key: phaseKeyFromDir(dir, phaseConvention, directoryContext),
              complete: completion.value.complete,
              reopened: completion.value.verification.status === verificationMod.VERIFICATION_STATUS.STALE
                && verificationMod.phaseReportSaysPassed(phaseDir, phaseConvention),
              fraction: planCount > 0 ? Math.min(1, summaryCount / planCount) : null,
            });
          }
          // Count phase headings from ROADMAP — single source of truth for
          // total_phases (#549). #612 round-4: shared with cmdStateSync's
          // identical-purpose counter via countRoadmapPhaseHeadings (above
          // extractRetiredPhaseNumbers). The shared helper composes its
          // fence-aware bracket strategy with #3185's canonical legacy
          // sentinel predicate for this read-path call.
          const roadmapDeclared = roadmapScope !== null
            ? countRoadmapPhaseHeadings(roadmapScope, phaseConvention, retiredPhaseNums, true, directoryContext, roadmapDeclarationSource(roadmapRaw, roadmapScopeKind, phasesDir))
            : { count: 0, keys: null };
          const roadmapPhaseCount = roadmapDeclared.count;

          cached = (() => {
            // #1761 read-path: mirror the cmdStateSync guard (#1794). When the
            // asserted milestone version can't be bounded to a versioned ROADMAP
            // heading, extractCurrentMilestone falls back to the whole document
            // and roadmapPhaseCount conflates sibling milestones. In that case
            // don't substitute the whole-doc count — fall back to the on-disk
            // phase-dir count only, and mark unbounded so percent is skipped
            // downstream (mirrors the sync write-path guard).
            let milestoneBounded = true;
            // #2828/#3642: distinguish a FLAT unmilestoned roadmap (no milestone
            // sectioning at all — only Phase headings) from a MILESTONED one
            // (milestone/version headings exist). Computed before the
            // boundedness gate so the explicit-null branch can use it (#5038).
            // #3642: the flat test uses the >=1 sibling (hasAnyMilestoneSection),
            // not the >=2 predicate. >=2 under-answers the question this branch
            // asks: with EXACTLY ONE milestone section and an asserted milestone
            // absent from the ROADMAP, >=2 read "flat" and the whole-document
            // count — which IS that single section's phases — was written as the
            // asserted milestone's total, silently clobbering the stored value.
            // The >=2 threshold governs SIBLING conflation; asserted-vs-section
            // needs only one section to go wrong. Zero sections (genuinely flat)
            // keeps the whole-document count, per #2828.
            const roadmapHasAnyMilestoneSection = roadmapRaw !== null
              && hasAnyMilestoneSection(roadmapRaw);
            // #3216 fix (#1761 regression): use `assertedMilestoneVersion` —
            // the version STATE.md actually asserts — not the scope-gated
            // `milestone`. `milestone` is null on any non-COMPLETE identity
            // scope (deliberately, so a non-trustworthy identity never
            // persists), but a real asserted version with no matching
            // ROADMAP heading is EXACTLY the unbounded case this guard exists
            // to catch; gating on `milestone` skipped the guard entirely and
            // let the whole-document roadmapPhaseCount conflate sibling
            // milestones again.
            if (assertedMilestoneVersion && roadmapRaw !== null) {
              // #3184: routed through the single owner (roadmap-parser.cjs)
              // instead of a hand-rolled, unbounded-substring re-derivation —
              // the prior inline regex had no boundary assertion after the
              // version token, so `v2.0` matched inside `v2.0.1` (#2562-class
              // defect, design row 17).
              milestoneBounded = isMilestoneBounded(roadmapRaw, String(assertedMilestoneVersion).trim(), phaseConvention);
            } else if (milestoneExplicitlyNull && roadmapRaw !== null && roadmapHasAnyMilestoneSection) {
              // #5038: explicit null on a sectioned ROADMAP: no section owns
              // the counts, so treat as unbound for the withhold gate (the
              // warning below is skipped, null is deliberate).
              milestoneBounded = false;
            }
            // #2828: on a flat roadmap the whole-doc count is correct (no
            // sibling milestones to conflate); on a sectioned-but-unbounded one
            // it conflates siblings (#1761), so fall back to phaseDirs.length.
            // #3184: routed through the single owner (roadmap-parser.cjs) —
            // deliberately weaker than isMilestoneBoundedInRoadmap above (no
            // version-token requirement); see hasMilestoneSectioning's own
            // doc comment for why that distinction is load-bearing.
            const safeToUseRoadmapCount = milestoneBounded
              || (roadmapPhaseCount > 0 && !roadmapHasAnyMilestoneSection);
            // #3354: the milestoned-but-unbounded sibling of the #2828/#3204
            // shapes. The whole-document roadmapPhaseCount is rightly rejected
            // above (it would conflate sibling milestones, #1761), but the
            // on-disk phase-dir count is NOT an authoritative substitute for
            // the rejected total either — it counts only the current
            // milestone's realized directories (25 declared → 4 written in the
            // issue's report), silently shrinking progress.total_phases on
            // every STATE.md write. Mirror the branch's own percent withhold
            // (milestoneUnbounded below): return a null sentinel so the caller
            // keeps the pre-existing stored value instead of writing the
            // substitute, and warn on stderr naming the unbounded token so the
            // operator can curate the ROADMAP heading or the STATE assertion.
            // The degenerate un-sectioned zero-heading case keeps the
            // phaseDirs.length fallback — with nothing declared anywhere else,
            // the disk count is the only source and remains correct.
            // #5038: explicit null is withheld silently (explicitNullWithheld).
            const milestonedButUnbounded = !milestoneBounded && roadmapHasAnyMilestoneSection && !milestoneExplicitlyNull;
            if (milestonedButUnbounded && !quiet) {
              process.stderr.write(
                `gsd: warning — milestone '${String(assertedMilestoneVersion ?? '').trim()}' is asserted in STATE.md but matches no ROADMAP heading, and the ROADMAP carries milestone section(s) — one (#3642) or several (#3354) — none matching it; the whole-document count would attribute a foreign section's phases to this milestone and the on-disk phase-directory count would understate the declared total, so the progress counters (total_phases, completed_phases, total_plans, completed_plans) are left at their stored values. (#3354/#3642/#4094)\n`
              );
            }
            // #3573: the roadmap-absent sibling of the #3354 shape. With ROADMAP.md
            // absent/unreadable the #549 heading counter never ran (roadmapScope
            // stayed null), `milestoneBounded` is vacuously true (its gate requires
            // roadmapRaw), and the dir count — which only ever counts phases that
            // have STARTED — would be persisted as progress.total_phases by every
            // state.* write. A STATE that asserts a milestone (storedMilestone —
            // getMilestoneInfo is useless here, it reads the roadmap that is
            // absent) declared a total somewhere; keep the stored frontmatter
            // value instead. Without an asserted milestone (fresh project,
            // pre-roadmap) the disk count is still the only source and stays
            // authoritative (the #3354 doctrine's degenerate case).
            // #5038: an explicit null is not an asserted milestone.
            const roadmapAbsentWithAssertedMilestone =
              roadmapRaw === null &&
              typeof storedMilestone === 'string' &&
              storedMilestone.trim() !== '' &&
              !milestoneExplicitlyNull;
            if (roadmapAbsentWithAssertedMilestone && !quiet) {
              process.stderr.write(
                `gsd: warning — milestone '${storedMilestone.trim()}' is asserted in STATE.md but ROADMAP.md is absent or unreadable, so the phase-heading total cannot be derived; the on-disk phase-directory count would understate the declared total, so the progress counters (total_phases, completed_phases, total_plans, completed_plans) are left at their stored values. (#3573) (#4094)\n`
              );
            }
            // #4094: the withhold condition covers ALL FOUR progress counters,
            // not just total_phases. completed_phases / total_plans /
            // completed_plans are accumulated from the exact same phaseDirs
            // walk as total_phases (same loop, same scope, same filters), so
            // whenever that walk's scope is known-untrustworthy — the exact
            // condition #3354 established — they are equally untrustworthy.
            // Pre-#4094 only totalPhases was nulled here, so every resyncing
            // write silently clobbered the three stored siblings with the
            // under-scoped disk numbers.
            // #5038: silent sibling of milestonedButUnbounded.
            const explicitNullWithheld = milestoneExplicitlyNull && !milestoneBounded && roadmapHasAnyMilestoneSection;
            const diskCountsWithheld = milestonedButUnbounded || roadmapAbsentWithAssertedMilestone || explicitNullWithheld || unreadableDirs.length > 0;
            // #4129/#7455: a phase is completed when the disk or the ROADMAP's
            // milestone Complete rows say so, counted once by phase key. The disk counts ONLY
            // phase dirs whose *-VERIFICATION.md routes `passed` (isPhaseComplete,
            // #2957 disk-strict — the gate stays untouched), so a completed
            // phase whose verification reads `stale` (a SUMMARY committed or
            // edited after it, #2348 clean-commit-time clock) or `missing`
            // (pre-verification era, hand-flipped ROADMAP row) drops out of the
            // count forever — while every other surface (the ROADMAP row
            // `phase complete` just flipped, the body `Completed Phases` field
            // completePhaseCore derives from deriveProgressFromRoadmap) still
            // asserts the phase complete. The union keeps the disk signal (a
            // verification-passed phase whose ROADMAP row is not yet flipped) next
            // to every phase the ROADMAP asserts, and is never more than the
            // declared total. A retired phase is in neither. Gated like the denominator: the same
            // safeToUseRoadmapCount gate, and never under the #3354/#3573
            // withhold — a whole-document Complete-row count must not leak
            // through an untrustworthy scope. Reuses deriveProgressFromRoadmap
            // (phase-lifecycle.cts, the one owner of "read the Progress table")
            // — no second ROADMAP parser here. A ROADMAP without a canonical
            // `## Progress` table resolves no table → floor inert (disk count
            // stands), the owner's own answer to "what is countable".
            // #5165/#6920: the floor counts only the rows of the milestone STATE asserts, and
            // reads a `Milestone`-column table from the whole ROADMAP (milestoneProgressSource).
            const floorMilestone = assertedMilestoneVersion ?? storedMilestone;
            const floorApplies = roadmapRaw !== null && roadmapScope !== null && safeToUseRoadmapCount && !diskCountsWithheld;
            const roadmapCompletedIds = floorApplies
              ? completedRoadmapPhaseIds(milestoneProgressSource(roadmapRaw, roadmapScope, floorMilestone), floorMilestone, phaseConvention,
                (id) => phaseKeyFromToken(id, directoryContext))
              : [];
            const declaredPhases = safeToUseRoadmapCount ? Math.max(phaseDirs.length, roadmapPhaseCount) : phaseDirs.length;
            const evidence = collectOpenPhases(folders, roadmapCompletedIds
              .map((id) => phaseKeyFromToken(id, directoryContext))
              .filter((key) => !retiredPhaseNums.has(key)), roadmapDeclared.keys);
            // #6279: the walk found no phase dir AND the asserted milestone's
            // phases sit in its `milestone complete` archive, so its plans
            // were moved, not deleted. Gated on that archive so a milestone
            // that has no archive (a later one, or never closed) still takes
            // the disk count, zero included.
            const archiveVersion = String(assertedMilestoneVersion ?? (milestoneExplicitlyNull ? '' : storedMilestone ?? '')).trim();
            const archivedPhasesExist = phaseDirs.length === 0
              && archiveVersion !== ''
              && path.basename(archiveVersion) === archiveVersion
              && fs.existsSync(path.join(planningPaths(ctx).planning, 'milestones', `${archiveVersion}-phases`));
            return {
              // The two WITHHOLD shapes (#3354 milestoned-but-unbounded, #3573
              // roadmap-absent-with-asserted-milestone) must be evaluated BEFORE
              // safeToUseRoadmapCount — in the #3573 shape milestoneBounded is
              // vacuously true (its gate requires roadmapRaw), so the safe-count
              // arm would otherwise swallow the withhold.
              totalPhases: diskCountsWithheld ? null : declaredPhases,
              milestoneBounded,
              completedPhases: diskCountsWithheld ? null : Math.min(evidence.completed, declaredPhases),
              totalPlans: diskCountsWithheld ? null : diskTotalPlans,
              completedPlans: diskCountsWithheld ? null : diskTotalSummaries,
              plansMeasured: phaseDirs.length > 0 || !archivedPhasesExist,
              phaseDirScope: unreadableDirs.length > 0 ? SCOPE.UNREADABLE : phaseDirScope,
              unreadableDirs,
              // Withheld counts are no evidence, but the folders were still seen.
              openPhases: diskCountsWithheld
                ? { completed: 0, openFractions: [], reopened: 0, phaseFolders: folders.length }
                : evidence,
              // With no phase declared by name the Progress table is all that
              // declares them, so its counts are only raised.
              declaredNamed: floorApplies && roadmapDeclared.keys !== null,
            };
          })();
          _diskScanCache.set(cacheKey, cached);
        }
        // #3354: cached.totalPhases === null is the milestoned-but-unbounded
        // WITHHOLD sentinel — the scan refused to substitute the dir count for
        // a rejected whole-document total, so keep the pre-existing value:
        // the stored frontmatter total when the caller can supply it, else the
        // body "Total Phases" annotation already parsed above, else leave null
        // (the key is omitted from the progress block).
        if (cached.totalPhases !== null) {
          totalPhases = cached.totalPhases;
        } else if (storedTotalPhases !== null && storedTotalPhases !== undefined) {
          totalPhases = storedTotalPhases;
        }
        // #4094: the same withhold-then-fall-back-to-stored pattern for the
        // three sibling counters. They are derived from the identical
        // phaseDirs walk, so cached.* === null here means the SAME withheld
        // condition — keep the stored frontmatter value when the caller can
        // supply it; else leave null (key omitted). Note completedPhases /
        // completedPlans have NO body-annotation fallback (only the totals
        // have body annotations), so an unstored-withheld counter is omitted.
        if (cached.completedPhases !== null) {
          completedPhases = cached.completedPhases;
        } else if (storedCompletedPhases !== null && storedCompletedPhases !== undefined) {
          completedPhases = storedCompletedPhases;
        }
        // #6279: when the asserted milestone's phases were archived and the
        // walk found none (plansMeasured false), a stored plan counter wins
        // over the disk 0. Without a stored value the disk 0 stands.
        // total_phases is unaffected: it comes from the ROADMAP headings.
        const hasStoredTotalPlans = storedTotalPlans !== null && storedTotalPlans !== undefined;
        const hasStoredCompletedPlans = storedCompletedPlans !== null && storedCompletedPlans !== undefined;
        if (cached.totalPlans !== null && (cached.plansMeasured || !hasStoredTotalPlans)) {
          totalPlans = cached.totalPlans;
        } else if (hasStoredTotalPlans) {
          totalPlans = storedTotalPlans;
        }
        if (cached.completedPlans !== null && (cached.plansMeasured || !hasStoredCompletedPlans)) {
          completedPlans = cached.completedPlans;
        } else if (hasStoredCompletedPlans) {
          completedPlans = storedCompletedPlans;
        }
        milestoneUnbounded = cached.milestoneBounded === false;
        diskScope = cached.phaseDirScope;
        openPhases = cached.openPhases;
        scanned = true;
        // #7455: the folders are in the archive and the stored plan counts stand, so the walk
        // measured nothing to compose a percent from.
        archivedUnmeasured = !cached.plansMeasured && hasStoredTotalPlans;
        if (scopeReport) {
          scopeReport.openPhases = cached.openPhases;
          scopeReport.declaredNamed = cached.declaredNamed;
          scopeReport.unreadableDirs = cached.unreadableDirs;
          // The phases are in the archive and the ROADMAP declares none: nothing was measured.
          scopeReport.archivedEmpty = !cached.plansMeasured && cached.totalPhases === 0;
        }
      }
      /* best-effort (#2245 audit): this is a READ path building STATE.md's
       * display frontmatter. The real throw source is fs.readdirSync(phasesDir)
       * a few lines up — an inaccessible/racily-removed phases dir must not
       * crash `state show`; on failure this simply keeps whatever
       * frontmatter-derived totals/completedPhases/etc. were already set
       * above, a graceful degrade rather than a corrupted write (nothing is
       * persisted from this block). #5118: an out-of-set verification
       * report status is not a read failure to degrade over — rethrown. */
    } catch (err) {
      if (err instanceof VerificationStatusError) throw err;
    }
  }

  // #4314: without a disk scan the stored project total stands.
  if (!scanned && storedTotalPlans !== null && storedTotalPlans !== undefined) {
    totalPlans = storedTotalPlans;
  }

  // Derive percent from disk counts when available (ground truth).
  // computeProgressPercent counts every declared phase equally, so
  // ROADMAP-declared-but-unrealized future phases cap the reported completion
  // instead of a false 100% from plan-only coverage (#3242 Bug B).
  // Falls back to the body Progress: field only when no plan files exist on disk.
  // #3217 (ADR-3180 §7.6 rule 4, finding 1): computeProgressPercent requires
  // a `Scope` for its own rule-4 gate. `diskScope` is the real
  // `listMilestonePhaseDirs` scope threaded through `_diskScanCache`
  // (`phaseDirScope` above) when a fresh disk scan ran — an UNREADABLE
  // phases dir now withholds here exactly as it does at every sibling
  // surface, closing the cross-surface disagreement the isolated review
  // caught. When no disk scan ran at all (no cwd, or phasesDir absent)
  // `diskScope` keeps its SCOPE.COMPLETE default, preserving this
  // function's pre-existing behavior on that (unrelated, pre-dating
  // listMilestonePhaseDirs) fallback path. This call site also keeps its own
  // orthogonal `milestoneUnbounded` null-out below (#1761) — a different
  // guard (ROADMAP heading boundedness, not disk readability).
  let progressPercent = computeProgressPercent(completedPlans, totalPlans, completedPhases, totalPhases, diskScope, openPhases);
  // #1761 read-path: when the milestone can't be bounded, percent would be
  // derived from a conflated/understated total — skip it (mirror cmdStateSync).
  const percentUnmeasured = milestoneUnbounded || archivedUnmeasured;
  if (percentUnmeasured) progressPercent = null;
  // #7266: an incomplete or unmeasured scope withholds. A COMPLETE scope with nothing to count
  // also yields no percent, and that is an answer, not a withhold.
  if (scopeReport) {
    scopeReport.percentWithheld = diskScope !== SCOPE.COMPLETE || percentUnmeasured;
    scopeReport.unscanned = !scanned;
  }
  // #3217 finding 1 (follow-on): a non-COMPLETE diskScope must withhold the
  // percentage EVERYWHERE, including this prose fallback — without the
  // `diskScope === SCOPE.COMPLETE` guard, a stale/existing "Progress: N%"
  // body line would silently defeat computeProgressPercent's rule-4 null,
  // re-introducing a rendered percentage on the exact scope this phase
  // withholds for (this is how the reviewer's UNREADABLE-phases fixture
  // could still surface a number even after the scope threading above).
  if (progressPercent === null && progressRaw && !percentUnmeasured && diskScope === SCOPE.COMPLETE) {
    const found = findProgressPercent(progressRaw);
    // #7455: a percent the user wrote is held to 0-100.
    if (found) progressPercent = holdStatedPercent(found.percent);
  }

  let normalizedStatus = normalizeStateStatus(status, pausedAt);
  // #3578: the declared status vocabulary (#4186) recognizes
  // `Phase ${N} complete` (state.cts's own phase-completion write) and maps
  // it to `completed`, so the phase-completion prose still collapses to the
  // milestone-level status even when other phases remain open — this guard
  // demotes it back. Phase-level prose must never decide milestone-level
  // status — completedPhases / totalPhases / diskScope, already derived above
  // from a disk scan, are the authority on whether the MILESTONE is actually
  // done. Only override when: (a) normalizeStateStatus actually landed on
  // 'completed'; (b) the raw prose is UNAMBIGUOUSLY phase-completion prose —
  // the anchored pattern below deliberately excludes "All phases complete"
  // (no `\S+` phase token) and milestone-close prose like "v1.0 milestone
  // complete" (no leading "phase"); and (c) the counters are trustworthy (a
  // COMPLETE disk scope, both counts are finite numbers, and a positive
  // denominator) and affirmatively disagree with 'completed'. In every
  // other case normalizedStatus is left exactly as normalizeStateStatus
  // returned it.
  if (
    normalizedStatus === 'completed' &&
    typeof status === 'string' &&
    /^\s*phase\s+\S+\s+complete\s*$/i.test(status) &&
    diskScope === SCOPE.COMPLETE &&
    // #1761: an unbounded milestone yields a conflated/understated total — the
    // same authority that nulls progressPercent above. Without this, a bad
    // denominator could demote a genuinely-complete milestone.
    !milestoneUnbounded &&
    typeof completedPhases === 'number' && Number.isFinite(completedPhases) &&
    typeof totalPhases === 'number' && Number.isFinite(totalPhases) &&
    totalPhases > 0 &&
    completedPhases < totalPhases
  ) {
    normalizedStatus = 'executing';
  }

  const fm: Record<string, unknown> = { gsd_state_version: '1.0' };

  if (milestone) fm['milestone'] = milestone;
  if (milestoneName) fm['milestone_name'] = milestoneName;
  if (currentPhase) fm['current_phase'] = currentPhase;
  if (currentPhaseName) fm['current_phase_name'] = currentPhaseName;
  if (currentPlan) fm['current_plan'] = currentPlan;
  fm['status'] = normalizedStatus;
  if (stoppedAt) fm['stopped_at'] = stoppedAt;
  if (pausedAt) fm['paused_at'] = pausedAt;
  fm['last_updated'] = realClock.nowIso();
  if (lastActivity) fm['last_activity'] = lastActivity;
  if (lastActivityDesc) fm['last_activity_desc'] = lastActivityDesc;
  // #2573: stamp the commit this STATE.md was written against, so consumers can
  // report how far the codebase has moved since. Omitted entirely outside a git
  // repo — an absent field reads as "unknown", which is the honest answer and
  // keeps every consumer's tri-state intact (see readStateHeadFreshness).
  const stateHead = scopeReport?.readHead ? scopeReport.readHead() : readGitHeadSha(ctx);
  if (stateHead) fm['state_head'] = stateHead;

  const progress: Record<string, unknown> = {};
  if (totalPhases !== null) progress['total_phases'] = totalPhases;
  if (completedPhases !== null) progress['completed_phases'] = completedPhases;
  if (totalPlans !== null) progress['total_plans'] = totalPlans;
  if (completedPlans !== null) progress['completed_plans'] = completedPlans;
  if (progressPercent !== null) progress['percent'] = progressPercent;
  if (Object.keys(progress).length > 0) fm['progress'] = progress;

  return fm;
}

// ─── state_head commit provenance (#2573) ────────────────────────────────────
//
// STATE.md records the commit it was written against (`state_head`); consumers
// derive how many commits the codebase has moved since. This mirrors the shipped
// graphify commit-staleness contract (src/graphify.cts, #3170) rather than
// inventing a second vocabulary: `commits_behind` is a count, and `commit_stale`
// is TRI-STATE — null means "we don't know" (no git, no stamp, unresolvable
// commit), which is deliberately distinct from false ("known fresh").
//
// IMPORTANT — this is a freshness PROXY, never a drift measurement.
// `rev-list state_head..HEAD` counts every commit in between, including ones
// that never touched anything STATE.md describes. And because `state_head`
// restamps on EVERY state write, a low count means "something wrote STATE
// recently", NOT "STATE's content is accurate". Consumers must word it as
// approximate and must never gate on it.

/** Strict hash fence before any value from disk reaches a git argument. */
const STATE_HEAD_HASH_RE = /^[0-9a-f]{4,40}$/i;

/**
 * Resolve the project's current HEAD sha, or null when unavailable.
 * Bounded + non-interactive via execGit (10s timeout, GIT_TERMINAL_PROMPT=0);
 * a non-repo, missing git, or timeout degrades to null rather than throwing.
 */
/**
 * Does the project root carry its own git repository?
 *
 * #2573 D5. `git rev-parse HEAD` walks UP from cwd and stops at the FIRST
 * enclosing `.git`. So the repo that answered is the project's own exactly when
 * the project root itself carries a `.git` entry — a directory for a normal
 * clone, a file for a worktree or submodule, both of which `existsSync` accepts.
 * If it does not, the answer necessarily came from an ancestor repo and the
 * stamp would assert provenance the project cannot claim.
 *
 * Deliberately a filesystem-identity check rather than comparing
 * `--show-toplevel` against the project root as strings. That comparison is
 * unreliable across platforms — macOS resolves temp dirs through
 * `/private/var/…`, Windows adds 8.3 short names and separator/case variance —
 * and an over-strict compare degrades healthy projects to "unknown", which is
 * the very failure this check exists to prevent, inverted. No path spelling is
 * involved here at all.
 */
function projectOwnsItsRepo(ctx: ProjectContext): boolean {
  const projectRoot = ctx.projectRoot;
  try {
    return fs.existsSync(path.join(projectRoot, '.git'));
  } catch {
    return false;
  }
}

function readGitHeadSha(ctx: ProjectContext | undefined): string | null {
  const cwd = ctx?.projectRoot;
  if (!cwd) return null;
  // #2573 degrade path D5. `git rev-parse HEAD` walks UP from cwd to the nearest
  // enclosing `.git`, and nothing pins that repo to the project. A GSD project
  // living inside an unrelated checkout — a dotfiles/notes repo, or the outer
  // workspace of a `planning.sub_repos` layout where all code commits land in
  // the sub-repos — would otherwise measure freshness against a repo it has no
  // relationship to, and report `commit_stale: false` ("known fresh") while
  // doing it. Unverified provenance must degrade to unknown, never to fresh.
  //
  // TWO independent conditions must hold before a stamp is trustworthy, and both
  // are checked below because either alone is insufficient:
  //   1. the project root owns a `.git` (else an ancestor repo answered), and
  //   2. the project is not a `sub_repos` workspace (else the repo that answers
  //      is the outer wrapper, whose HEAD does not move when the code does).
  // KNOWN LIMITATION, by design: in a `sub_repos` workspace this feature reports
  // unknown rather than measuring the children. Per-child freshness needs a
  // defined aggregate across N histories and is out of scope for this increment.
  //
  // `--show-toplevel HEAD` answers both in ONE spawn, so pinning costs no extra
  // subprocess on this path (the caller holds the STATE lock).
  // The context already names the project root the dispatcher resolved, so no second resolution happens here
  // (#6933): the pin below is on that root.
  if (ctx === undefined || !projectOwnsItsRepo(ctx)) return null;

  // #2573 D5, sub_repos flavor. Owning a `.git` is necessary but NOT sufficient.
  // In a `planning.sub_repos` workspace the outer directory can legitimately own
  // BOTH `.planning/` and its own repo while every code commit lands in a nested
  // child repo — `docs/CONFIGURATION.md` describes sub_repos as scoping work per
  // sub-repo "instead of treating the outer repo as a monorepo". The outer HEAD
  // then never advances, so `merge-base --is-ancestor` passes trivially and
  // `rev-list` counts 0: the stamp would report `commit_stale: false`, i.e.
  // "known fresh", while the code it describes has moved arbitrarily far.
  //
  // That is a WRONG answer, not a missing one, and it is the same invariant the
  // ancestor-repo check above exists to protect: a freshness claim the project
  // cannot substantiate must degrade to unknown, never to fresh. Measuring the
  // children instead would mean picking one HEAD out of N unrelated histories
  // (or inventing an aggregate), which is a design question beyond this
  // increment — so this scopes to the honest tri-state and declines to answer.
  // Deliberately keyed on the DECLARED config rather than probing the filesystem
  // for nested `.git` entries: the declaration is what the workspace asserts
  // about itself, and a probe would spuriously fire on a vendored dependency.
  try {
    const subRepos = (loadConfig(ctx) as { sub_repos?: unknown }).sub_repos;
    if (Array.isArray(subRepos) && subRepos.length > 0) return null;
  } catch {
    return null; // cannot read the layout → cannot claim provenance → unknown
  }

  const r = execGit(['rev-parse', 'HEAD'], { cwd });
  if (r.exitCode !== 0) return null;

  const sha = r.stdout.trim();
  return STATE_HEAD_HASH_RE.test(sha) ? sha : null;
}

interface StateHeadFreshness {
  /** The recorded stamp, short form, or null when absent/malformed. */
  state_head: string | null;
  /** Current HEAD, short form, or null outside a resolvable repo. */
  current_commit: string | null;
  /** Commits between the stamp and HEAD; null when either end is unknown. */
  commits_behind: number | null;
  /** Tri-state: null = unknown, false = known fresh, true = moved since. */
  commit_stale: boolean | null;
}

/**
 * Derive the commit-age freshness signal from a recorded `state_head`.
 *
 * Single source of truth for the derivation — `validate.health` (W024) and
 * smart-entry both consume this rather than re-deriving it, so the tri-state
 * and the hash fence cannot drift apart between surfaces.
 *
 * Never throws: every unresolvable input degrades to nulls.
 */
function readStateHeadFreshness(
  ctx: ProjectContext | undefined,
  stateHead: unknown,
): StateHeadFreshness {
  if (ctx !== undefined) requireProjectContext(ctx, 'readStateHeadFreshness');
  const cwd = ctx?.projectRoot;
  const raw = (typeof stateHead === 'string' ? stateHead : '').trim();
  const stamp = STATE_HEAD_HASH_RE.test(raw) ? raw : null;
  const head = readGitHeadSha(ctx);

  let commitsBehind: number | null = null;
  let commitStale: boolean | null = null;
  if (stamp && head && cwd) {
    // The stamp must be an ANCESTOR of HEAD before a distance means anything.
    // `rev-list --count A..B` exits 0 with "0" when A is not reachable from B —
    // which is what a `reset --hard` to an earlier commit, a rebase or squash
    // that drops the stamped commit, or a force-push rewriting history all
    // produce. Without this guard those cases report `commit_stale: false`,
    // i.e. "known fresh", for a codebase that was actually rewound past the
    // stamp — collapsing the exact unknown-vs-fresh distinction this tri-state
    // exists to preserve. A non-ancestor stamp is UNKNOWN, so it stays null.
    const ancestry = execGit(['merge-base', '--is-ancestor', stamp, head], { cwd });
    if (ancestry.exitCode === 0) {
      const r = execGit(['rev-list', '--count', `${stamp}..${head}`], { cwd });
      if (r.exitCode === 0) {
        const n = parseInt(r.stdout.trim(), 10);
        if (Number.isFinite(n)) {
          commitsBehind = n;
          // #2573 D4 — deliberately RAW, not thresholded. `commit_stale` means
          // exactly what its contract says: the codebase has moved since the
          // stamp. Applying an advisory threshold here would make the field lie
          // at n < threshold, and W024 needs the true count to threshold on.
          // Alarm-fatigue is handled at the ALARMING surface, not the
          // derivation: W024 (the only user-visible consumer) fires at
          // STATE_HEAD_ADVISORY_COMMITS, which absorbs the `commit_docs: true`
          // off-by-one. Smart-entry re-exports the raw tri-state as advisory
          // JSON and is not consumed by classify().
          commitStale = n > 0;
        }
      }
    }
  }

  return {
    state_head: stamp ? stamp.slice(0, 7) : null,
    current_commit: head ? head.slice(0, 7) : null,
    commits_behind: commitsBehind,
    commit_stale: commitStale,
  };
}

/**
 * #3354: read `progress.total_phases` out of already-extracted STATE.md
 * frontmatter as a finite number, or null. Feeds buildStateFrontmatter's
 * milestoned-but-unbounded withhold so the stored total survives the write
 * instead of being clobbered by the on-disk phase-directory count.
 */
function readStoredTotalPhases(existingFm: Record<string, unknown> | null | undefined): number | null {
  return readStoredProgressCounter(existingFm, 'total_phases');
}

/**
 * #4094: the three sibling readers of readStoredTotalPhases, one per progress
 * counter the #3354/#3573 withhold now protects. All four counters come from
 * the same disk-scan walk and are withheld together; these readers feed the
 * stored-value fallback for the three that previously had none.
 */
function readStoredProgressCounter(existingFm: Record<string, unknown> | null | undefined, key: string): number | null {
  if (!existingFm || typeof existingFm !== 'object') return null;
  const progress = existingFm['progress'];
  if (!progress || typeof progress !== 'object') return null;
  const raw = (progress as Record<string, unknown>)[key];
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function readStoredCompletedPhases(existingFm: Record<string, unknown> | null | undefined): number | null {
  return readStoredProgressCounter(existingFm, 'completed_phases');
}

function readStoredTotalPlans(existingFm: Record<string, unknown> | null | undefined): number | null {
  return readStoredProgressCounter(existingFm, 'total_plans');
}

function readStoredCompletedPlans(existingFm: Record<string, unknown> | null | undefined): number | null {
  return readStoredProgressCounter(existingFm, 'completed_plans');
}

/**
 * #4129: is this authoritativeFm value a PARTIAL progress intent? The #2736
 * seam was string-only (names); #4129 extends it with one object direction —
 * the `progress` key carrying the sub-keys a transition resolved
 * authoritatively (completePhase's ROADMAP-derived completed_phases/percent).
 * Anything else keeps the seam's existing contract untouched.
 */
function isPartialProgressIntent(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * #4129: merge a PARTIAL progress intent (see isPartialProgressIntent) into a
 * frontmatter object's `progress` block. Sub-keys are accepted only when they
 * are a declared `progress.*` row in FIELD_CLASSIFICATION — the single policy
 * source (ADR-3408 §8.5) decides which leaves exist; an intent may not invent
 * one. Returns whether anything changed.
 *
 * `completedOnlyRaise` (both application sites use it): completed counters
 * apply only when strictly greater than what is already in the block, so no
 * intent can LOWER a count another trustworthy signal already established —
 * at the pre-preservation site the disk derivation's own count (a
 * verification-passed phase whose ROADMAP row drifted behind), at the
 * post-preservation re-assert the #2969 monotonic property preservation just
 * enforced. `percent` follows its sibling: it is applied when a completed
 * counter moved this call (the intent percent was computed from the intent
 * counters and is coherent with them) or when the block has no percent to
 * lose (a repair, never a regression of an upstream withhold — the withhold
 * nulled percent upstream precisely so no write would re-assert one over
 * untrustworthy counts; here the intent's own counts ARE the trustworthy
 * source, the post-completion ROADMAP).
 */
function applyAuthoritativeProgressSubkeys(
  fm: Record<string, unknown>,
  intent: Record<string, unknown>,
  opts: { completedOnlyRaise: boolean; openPhases: OpenPhases | undefined },
): boolean {
  const current = fm['progress'];
  const base: Record<string, unknown> = isPartialProgressIntent(current)
    ? { ...current }
    : {};
  let changed = false;
  let completedMoved = false;
  for (const [subkey, value] of Object.entries(intent)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (subkey === 'percent') continue; // composed below, never applied raw (#5165)
    if (!getFieldClassification(`progress.${subkey}`)) continue;
    const isCompletedCounter = subkey === 'completed_phases' || subkey === 'completed_plans';
    // #7455: a raise never lifts completed_phases above total_phases.
    const total = subkey === 'completed_phases' && opts.completedOnlyRaise ? toFiniteNumber(base['total_phases']) : null;
    const next = total !== null && total > 0 ? Math.min(value, total) : value;
    if (isCompletedCounter && opts.completedOnlyRaise) {
      const currentNum = toFiniteNumber(base[subkey]);
      if (currentNum !== null && currentNum >= next) continue;
    }
    if (isCompletedCounter && !Object.is(base[subkey], next)) completedMoved = true;
    if (!Object.is(base[subkey], next)) {
      base[subkey] = next;
      changed = true;
    }
  }
  // percent: applied only when a completed counter moved (coherent with the
  // counters that just landed) or when no percent exists to contradict.
  // #5165 / ADR-4629 §8.5: `computeProgressPercent` is the one composition
  // owner that every resyncing write uses.
  // When the block carries the counters it needs, the percent is composed by
  // that owner over the counters just landed, so a later resyncing write
  // cannot move what this transition wrote. The intent's own percent (a
  // phase-only fraction) is only the fallback for a block without plan counts.
  const intentPercent = intent['percent'];
  if (typeof intentPercent === 'number' && Number.isFinite(intentPercent) && (completedMoved || toFiniteNumber(base['percent']) === null)) {
    const composed = computeProgressPercent(
      toFiniteNumber(base['completed_plans']),
      toFiniteNumber(base['total_plans']),
      toFiniteNumber(base['completed_phases']),
      toFiniteNumber(base['total_phases']),
      SCOPE.COMPLETE,
      opts.openPhases,
    );
    const nextPercent = composed !== null ? composed : intentPercent;
    if (!Object.is(base['percent'], nextPercent)) {
      base['percent'] = nextPercent;
      changed = true;
    }
  }
  if (changed) fm['progress'] = base;
  return changed;
}

function syncStateFrontmatter(
  content: string,
  ctx: ProjectContext | undefined,
  authoritativeFm?: Record<string, unknown>,
  sanctionedPermanentEmptyFallback?: boolean,
  scopeReport: ScopeReport = {},
  /** #7455: the percent `state sync` wrote into the body, or null when it composed none. */
  bodyPercent?: number | null,
): string {
  if (ctx !== undefined) requireProjectContext(ctx, 'syncStateFrontmatter');
  const cwd = ctx?.projectRoot;
  // Read existing frontmatter BEFORE stripping — it may contain values
  // that the body no longer has (e.g., Status field removed by an agent).
  // `cwd` already identifies the workspace this content came from, so the STATE.md path is
  // derivable here without widening the signature (#1882).
  const existingFm = extractFrontmatter(
    content,
    cwd ? planningPaths(ctx).state : undefined,
  ) as Record<string, unknown>;

  // #3881 review, second round: an UNPARSEABLE frontmatter block (malformed YAML, a git
  // merge-conflict marker, a refused anchor) must never be silently REPLACED by a freshly
  // re-derived one — that destroys the only copy of what the block actually contained, with
  // no signal to the human that their document was in conflict. `beginFrontmatterReassembly`
  // (state-transition.cts) already preserves the raw fmPrefix through the pure transform
  // layer for every `transitionCore` kind; this was the gap — this function re-parses the
  // ALREADY-preserved `content` and, finding {} + the marker, rebuilt a fresh block anyway,
  // discarding the raw prefix the transform layer had just protected. Confirmed by execution
  // against `state complete-phase`/`update`/`patch`/`begin-phase`: each returned success with
  // the conflict markers gone and a freshly-derived, well-formed frontmatter block in their
  // place (re-derivation, not deletion — the document never lost its frontmatter FENCE).
  //
  // `sanctionedPermanentEmptyFallback` is threaded ONLY from `writeStateMd`, itself consumed
  // ONLY by `cmdStateSync` (#905) and `/gsd-health --repair`'s `REGENERATE_STATE` — ADR-3408
  // §8.3's CLOSED list of commands whose documented contract is "body wins, re-derive
  // unconditionally" (a factory reset / explicit resync). Those two are untouched here: this
  // guard fires only on the OTHER call path (`syncAndPreserveStateMd`, i.e. every
  // `readModifyWriteStateMd`-based command), where re-deriving over unparseable content was
  // never the intended contract in the first place — it was an unhandled gap, not a decision.
  if (!sanctionedPermanentEmptyFallback && isUnparseableFrontmatter(existingFm)) {
    return content;
  }

  const body = stripFrontmatter(content);
  // #3017: pass the stored milestone from the existing frontmatter so
  // buildStateFrontmatter scopes its disk scan to the correct milestone
  // instead of auto-deriving (and potentially mis-binding).
  const storedMilestone = typeof existingFm['milestone'] === 'string' ? existingFm['milestone'] : null;
  // #3354: also pass the stored total so buildStateFrontmatter's
  // milestoned-but-unbounded withhold can preserve it across the write
  // (the derived progress sub-block replaces the stored one wholesale below,
  // so an omitted key would otherwise DELETE the stored value).
  const derivedFm = buildStateFrontmatter(body, ctx, storedMilestone, readStoredTotalPhases(existingFm), readStoredCompletedPhases(existingFm), readStoredTotalPlans(existingFm), readStoredCompletedPlans(existingFm), isMilestoneExplicitlyNull(existingFm), scopeReport);
  // #7455: an ordinary write over an empty archive keeps the stored totals, counts and percent.
  // `state sync` (the sanctioned rebuild) recounts.
  if (!sanctionedPermanentEmptyFallback && scopeReport.archivedEmpty && existingFm['progress']) {
    const stored = { ...(existingFm['progress'] as Record<string, unknown>) };
    delete stored['percent'];
    derivedFm['progress'] = stored;
  }
  // Preserve existing frontmatter status when body-derived status is 'unknown'.
  // This prevents a missing Status: field in the body from overwriting a
  // previously valid status (e.g., 'executing' → 'unknown').
  if (derivedFm['status'] === 'unknown' && existingFm['status'] && existingFm['status'] !== 'unknown') {
    derivedFm['status'] = existingFm['status'];
  }

  // #948/#2135/#7459: a stored `milestone_name` and its version stay when the
  // derive gives no name. A stored bare `milestone` is the template placeholder
  // and is not kept.
  if (
    !looksLikeMilestoneName(derivedFm['milestone_name']) &&
    existingFm['milestone_name'] &&
    existingFm['milestone_name'] !== 'milestone'
  ) {
    derivedFm['milestone_name'] = existingFm['milestone_name'];
    // Keep the stored milestone version consistent with the preserved name.
    if (existingFm['milestone']) {
      derivedFm['milestone'] = existingFm['milestone'];
    }
  }

  // ADR-3408 §8.5 (D1): the six empty-only "#905" guards that used to live
  // here UNCONDITIONALLY are deleted for the write-seam pipeline
  // (`syncAndPreserveStateMd`, consumed by `readModifyWriteStateMd` and by
  // `cmdPhaseComplete`'s atomic-commit adapter). An empty derived value now
  // reaches `applyStatePreservation` unmolested, so the table-driven executor
  // — not a private copy inside this function — decides whether a curated
  // frontmatter value survives, and reports the decision via
  // `divergedFields` when it does. That was the actual D1 bug: these guards
  // ran BEFORE the executor ever saw the value, so a transform that
  // deliberately emptied a body line (delta CHANGED) lost silently — the
  // guard restored the stale frontmatter, the executor's own #1230 delta
  // check then found "already restored, nothing to do", and
  // `divergedFields` stayed empty even though a curated value had just won
  // over a genuine derived-empty.
  //
  // `writeStateMd`'s two callers — `cmdStateSync` and `/gsd-health --repair`'s
  // `REGENERATE_STATE` — are §8.3's closed, sanctioned-permanent exception
  // list: NEITHER ever runs `applyStatePreservation` afterward, because their
  // whole contract is "re-derive frontmatter FROM the body, body wins" (the
  // opposite of preservation). For them, these six conditions are the ONLY
  // mechanism that has ever kept a curated frontmatter value alive when the
  // body simply carries no annotation for a field at all (most STATE.md
  // files do not restate every field in body prose on every write) — losing
  // that would blank `current_phase_name` / `stopped_at` / etc. on every
  // `state sync`, which is a regression, not this phase's fix: `state sync`'s
  // output must stay byte-identical (ADR-3408 §8.3 Amendment 2). So the same
  // six conditions are kept, verbatim, but now gated behind the explicit
  // `sanctionedPermanentEmptyFallback` parameter — threaded ONLY from
  // `writeStateMd` — instead of running unconditionally or being duplicated
  // as a second private copy. This is still ONE enforcement point: the six
  // conditions exist in exactly one place in the source, selected by caller
  // identity per the closed §8.3 exception list, never re-derived elsewhere.
  //
  // The disagreeing case (a present-but-stale body value vs a fresher
  // frontmatter value, #948/#3374/§8.5) was never handled here even before
  // this change: it is governed by applyStatePreservation's
  // preserve-when-unchanged delta, applied post-sync by the shared
  // applyPostSyncPreservation pass.
  if (sanctionedPermanentEmptyFallback) {
    if (!derivedFm['stopped_at'] && existingFm['stopped_at']) {
      derivedFm['stopped_at'] = existingFm['stopped_at'];
    }
    if (!derivedFm['paused_at'] && existingFm['paused_at']) {
      derivedFm['paused_at'] = existingFm['paused_at'];
    }
    if (!derivedFm['current_phase'] && existingFm['current_phase']) {
      derivedFm['current_phase'] = existingFm['current_phase'];
    }
    if (!derivedFm['current_phase_name'] && existingFm['current_phase_name']) {
      derivedFm['current_phase_name'] = existingFm['current_phase_name'];
    }
    if (!derivedFm['current_plan'] && existingFm['current_plan']) {
      derivedFm['current_plan'] = existingFm['current_plan'];
    }
    // progress is a sub-object: the existing block is used only when the
    // body+disk scan produced NO progress block at all. When
    // buildStateFrontmatter did derive a progress block (even a lower one),
    // that derived value wins — the shouldPreserveExistingProgress
    // cross-milestone logic is applied later in cmdStateJson on the read
    // path where it is appropriate. One exception (#7266): a derived block
    // whose percent was withheld keeps the stored one while all four counters
    // are unchanged.
    if (!derivedFm['progress'] && existingFm['progress']) {
      derivedFm['progress'] = normalizeProgressNumbers(existingFm['progress']);
    } else if (derivedFm['progress'] && existingFm['progress'] && scopeReport.percentWithheld) {
      stateTransitionMod.keepStoredPercentOnUnchangedCounters(
        derivedFm['progress'] as Record<string, unknown>,
        existingFm['progress'] as Record<string, unknown>,
      );
    }
  }

  // #2202: carry forward any existing frontmatter key that the schema does not
  // own, so custom/unknown keys are not silently dropped on every mutating verb.
  // Schema-owned keys (already in derivedFm from buildStateFrontmatter + the
  // sanctioned-permanent guards above, when they ran) still win.
  for (const key of Object.keys(existingFm)) {
    if (key in derivedFm || existingFm[key] === undefined) continue;

    // #2573: a `source: 'free'` field is the writer's word on every write and
    // carries no preservation (see the FieldSource doc). When buildStateFrontmatter
    // omits it — `state_head` outside a git repo, per its `if (stateHead)` guard —
    // carrying the old value forward would re-assert provenance the file no longer
    // has: a stale state_head would claim STATE.md was written against a commit it
    // wasn't, contradicting its own ADR-1769 row.
    //
    // Narrow the skip to `source: 'free'`, NOT every `derive` row. `last_activity`
    // ({source:'body'}) and the `progress.*` rows ({source:'disk'}) are also
    // `derive`, but they are body/disk-sourced and MUST still carry forward when
    // the writer omits them this pass — dropping `last_activity` here is silent
    // frontmatter data loss and would defeat #2570's staleness fix downstream.
    // `last_updated` and `gsd_state_version` are the only other `free` rows and are
    // both produced unconditionally by buildStateFrontmatter, so this loop never
    // reaches them; `state_head` is the sole field the skip governs. Consult the
    // table rather than naming fields, so the policy stays single-sourced.
    const classification = stateTransitionMod.getFieldClassification(key);
    if (classification && classification.source === 'free') continue;

    // ADR-3408 §8.1/§8.5 (D1 follow-on — found by probe, not predicted by the
    // design): a `preserve-when-unchanged` / `preserve-always` field must be
    // decided ONLY by `applyStatePreservation` — the single enforcement point
    // — never by this generic carry-forward, on the write-seam path. Before
    // the six sanctioned-permanent guards above were gated behind
    // `sanctionedPermanentEmptyFallback` (D1), this loop's `key in derivedFm`
    // check was effectively always true for a field the guards had already
    // restored, so this branch was unreachable for it and the distinction
    // never mattered. With the guards now OFF on the write-seam path,
    // `derivedFm` genuinely lacks the key when the body carries no
    // annotation — and without this skip, this loop silently resurrects the
    // exact stale value the executor's delta rule (§8.5 Row 2) just decided
    // to discard, re-introducing the D1 bug through a second, unrelated code
    // path (confirmed live: an A5-shaped probe restored `current_phase_name`
    // via THIS loop even with the six guards deleted).
    //
    // Gated to the write-seam path ONLY (`!sanctionedPermanentEmptyFallback`)
    // — `writeStateMd`'s two sanctioned-permanent callers never run
    // `applyStatePreservation` at all, so unconditionally skipping here would
    // blank fields this loop has always carried forward for them (e.g.
    // `last_activity_desc`, which was never one of the six explicit guards
    // above but relied on THIS loop for its empty-case fallback), breaking
    // `state sync`'s required byte-identical output for a field D1 never
    // named. On the write-seam path this executor-only rule genuinely widens
    // beyond the original six fields (e.g. also covers `last_activity_desc`)
    // — a deliberate, in-scope consequence of "one enforcement point", not a
    // separate defect.
    if (
      !sanctionedPermanentEmptyFallback &&
      classification &&
      (classification.preservation === 'preserve-when-unchanged' || classification.preservation === 'preserve-always')
    ) continue;

    derivedFm[key] = existingFm[key];
  }

  // #2567: guard the information-losing direction — a stale archive
  // "Last activity:" line must not overwrite a newer frontmatter value.
  preferNewerLastActivity(existingFm, derivedFm);

  // #2736: intent-first override, applied last. A transition adapter that
  // already holds the exact value (completePhase's next-phase display name,
  // beginPhase's phase name) passes it here, so the body-prose re-derivation
  // above — which is lossy by construction for names containing a
  // parenthetical (`Closer-ruling measurement (D1a)` → `D1a`) — never runs
  // the final word on a field the transition just resolved. The prose parser
  // remains the fallback for genuinely unknown prose only.
  // #4129: the `progress` key carries a PARTIAL block (the object direction of
  // this seam — see applyAuthoritativeProgressSubkeys) for the same reason:
  // completePhase holds the POST-completion ROADMAP, and the disk scan this
  // function drives reads the PRE-completion one. The intent is applied as a
  // FLOOR here too (completedOnlyRaise): a derivation that already counted
  // MORE completed phases than the ROADMAP table asserts (verification-passed
  // phases whose table rows drifted behind) must not be lowered by the intent
  // — the two signals agree on direction (up), never on subtraction.
  if (authoritativeFm) {
    for (const [key, value] of Object.entries(authoritativeFm)) {
      if (typeof value === 'string' && value.trim().length > 0) {
        derivedFm[key] = value;
      } else if (key === 'progress' && isPartialProgressIntent(value)) {
        applyAuthoritativeProgressSubkeys(derivedFm, value, { completedOnlyRaise: true, openPhases: scopeReport.openPhases });
      }
    }
  }

  const derivedProgress = derivedFm['progress'] as Record<string, unknown> | undefined;
  if (typeof bodyPercent === 'number' && derivedProgress?.['percent'] !== undefined) {
    derivedFm['progress'] = { ...derivedProgress, percent: bodyPercent };
  }

  // #3257: propagate full-line frontmatter comments from the extracted source onto the
  // rebuilt derivedFm (buildStateFrontmatter + the Object.keys carry-forward above both
  // skip the Symbol-keyed channel, so without this the comments would be lost here even
  // though parseGuardedYamlRegion/reconstructFrontmatter preserve them in isolation).
  propagateCommentChannel(existingFm as unknown as Frontmatter, derivedFm as unknown as Frontmatter);

  const yamlStr = reconstructFrontmatter(derivedFm as unknown as Frontmatter);
  return `---\n${yamlStr}\n---\n\n${body}`;
}

// Transient errno codes that indicate a temporary filesystem condition under
// concurrent O_EXCL races — Docker overlay-fs (ENOENT/EINVAL/EIO), NFS
// (ESTALE), and OS-level interrupt/retry signals (EAGAIN/EINTR).  These are
// recoverable; acquireStateLock retries instead of propagating them.
// Truly fatal codes (EMFILE, ENOSPC, EROFS, EACCES) are NOT in this set and
// will still throw immediately.
const ACQUIRE_LOCK_RETRY_ERRNOS = new Set([
  'EPERM',   // Windows / macOS AV scanner holds the file open during delete
  'EBUSY',   // Windows: file in use by another process
  'EAGAIN',  // POSIX: resource temporarily unavailable
  'EINTR',   // POSIX: syscall interrupted by signal
  'EINVAL',  // Docker overlay-fs: transient during concurrent O_EXCL creation
  'EIO',     // Docker overlay-fs / NFS: transient I/O error
  'ENOENT',  // Docker overlay-fs: parent dir transiently missing during race
  'ESTALE',  // NFS: stale file handle (self-resolves on retry)
]);

/**
 * Acquire a lockfile for STATE.md operations.
 * Returns the lock path for later release.
 *
 * @param statePath
 * @param clock
 *   Optional clock seam for testing. Defaults to realClock (Date.now + Atomics.wait).
 *   Pass a fake clock from tests/helpers/clock.cjs to drive timeout/stale logic
 *   without real wall-clock waits.
 */
function acquireStateLock(statePath: string, clock?: StateLockClock): string {
  if (clock === undefined) clock = realClock;
  const lockPath = statePath + '.lock';
  const retryDelay = 200; // ms
  const maxWaitMs = 30000;
  // Deadman ceiling (audit M1) — set ABOVE maxWaitMs so a holder that reads as
  // VERIFIED-LIVE is NEVER stolen within the wait budget; only a crashed (dead
  // pid) or unparseable-body lock is stolen, and a pid-reuse holder (reads alive
  // but is unrelated) is recovered once age crosses this absolute ceiling rather
  // than blocking forever. The prior mtime-only `staleThresholdMs = 10000` gate
  // was BELOW maxWaitMs, so a live-but-slow holder >10 s was robbed mid-write.
  const deadmanCeilingMs = 60000;
  // Fresh-create floor (PR #1532 review, window a) — a lock with an EMPTY/unparseable
  // body is either mid-creation (O_EXCL create done, pid not yet written by the holder)
  // or a genuine orphan. While such a body is younger than this floor it is treated as
  // mid-creation and is NEVER stolen — stealing it at age ≈ 0 robs a holder still
  // writing its pid (the lost-update window capability-lock.cts's `age <= LOCK_STALE_MS`
  // floor closes). The create→write gap is sub-millisecond; this floor is orders of
  // magnitude larger yet well under maxWaitMs so a real orphan still clears within budget.
  // A COMPLETE dead-pid body is NOT subject to this floor — it is stolen promptly.
  const freshCreateFloorMs = 1000;
  const startedAt = clock.now();

  // Shared helper: check the time budget then back off with jitter before the
  // next retry.  Both the EEXIST contention path and the recoverable-errno path
  // must go through this so neither can busy-spin (#1217).
  const checkBudgetAndSleep = (context: string) => {
    if (clock.now() - startedAt >= maxWaitMs) {
      const e = new Error(
        'acquireStateLock: ' + lockPath + ' ' + context + ' for ' +
        (clock.now() - startedAt) + 'ms (exceeded ' + maxWaitMs + 'ms budget)'
      );
      (e as unknown as Record<string, unknown>).lockBudgetExceeded = true;
      throw e;
    }
    const jitter = Math.floor(Math.random() * 50);
    clock.sleep(retryDelay + jitter);
  };

  let _loopIteration = 0;
  while (true) {
    if (_stateLockTestHooks.onLoopIteration) _stateLockTestHooks.onLoopIteration({ iteration: _loopIteration++ });
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      // Audit M9 (resource-safety): once the exclusive create SUCCEEDS, a
      // writeSync/closeSync failure must NOT leak the fd or strand the just-created
      // (now empty) lock — an orphan body self-blocks every later acquirer until a
      // liveness steal or the deadman. On any write/close error, guardedly close the
      // fd and unlink the file we created, then re-throw to the existing outer catch
      // (which keeps classifying recoverable vs fatal errnos — DRY). A FATAL errno
      // still propagates after cleanup; a RECOVERABLE one retries from a clean slate.
      // Mirrors capability-lock.cts:415-425.
      try {
        const injected = _consumeSimulatedWriteError();
        if (injected) throw injected; // test seam: one-shot writeSync failure (M9)
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
      } catch (writeErr) {
        try { fs.closeSync(fd); } catch { /* best-effort — fd may already be closed */ }
        // Best-effort unlink of the lock WE just created. Guarded so we never throw
        // here; if another acquirer already stole the empty lock the unlink is a
        // harmless ENOENT no-op (we do not double-unlink someone else's lock — the
        // open(O_EXCL) above guarantees we created this path this iteration).
        try { fs.unlinkSync(lockPath); } catch { /* best-effort — no orphan */ }
        throw writeErr; // re-throw to the outer catch for recoverable/fatal classification
      }
      // Exit-time cleanup keeps a crashed locked region from leaving a stale file (#1916).
      _heldStateLocks.add(lockPath);
      return lockPath;
    } catch (err) {
      // Transient filesystem errors (Docker overlay-fs, NFS, OS signals, AV scanners)
      // are recoverable — retry with the same budget + backoff as the EEXIST path so
      // a permanently-failing errno cannot busy-spin at 100% CPU (#1217).
      // See ACQUIRE_LOCK_RETRY_ERRNOS for the full list and rationale.
      if (ACQUIRE_LOCK_RETRY_ERRNOS.has((err as NodeJS.ErrnoException).code as string)) {
        checkBudgetAndSleep((err as NodeJS.ErrnoException).code + ' persisted');
        continue;
      }
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; // propagate — silent bypass causes lost updates
      // Liveness-gated steal (audit M1) + steal-safety (PR #1532 review). The steal
      // decision is four-way on the lock body (#3057 B2 added the fourth):
      //   - VERIFIED-LIVE holder (parseable pid that signals alive): NEVER stolen until
      //     its age crosses the absolute deadman ceiling (the pid-reuse backstop) —
      //     nuking a slow-but-live writer's lock causes lost updates (#3711 / #500/#905/
      //     #1230 family).
      //   - COMPLETE DEAD pid (parseable pid, not alive): stolen PROMPTLY regardless of
      //     age — a crashed holder left a full body.
      //   - UNREADABLE body (I/O fault reading the file): NOT the same as empty — we
      //     have no evidence this is a fresh create window, only that we could not read
      //     it. Held to the SAME conservative ceiling as a verified-live holder rather
      //     than the short fresh-create floor, so a transient read fault can never rob
      //     an active holder the way stealing at 1s would.
      //   - EMPTY / unparseable body (body WAS read, and holds no valid pid): liveness is
      //     unknowable. While FRESH (age <= freshCreateFloorMs) it is a lock still
      //     mid-creation (O_EXCL done, pid not yet written) and is NOT stolen (window a);
      //     only once aged past the floor is it a genuine orphan and stealable.
      // The steal itself is an ATOMIC rename-then-recreate (only one racer can rename the
      // inode) guarded by an identity re-confirm, so a racer that recreates a fresh lock
      // in the decision→steal gap never has its replacement deleted (window b). Mirrors
      // capability-lock.cts:455-499.
      try {
        // Exact 64-bit (dev, ino): an NTFS file id does not fit a JS number (never serialized).
        const stat = fs.statSync(lockPath, { bigint: true });
        const ageMs = clock.now() - Number(stat.mtimeMs);
        const bodyStatus = _stateLockBodyStatus(lockPath);
        const bodyPid = bodyStatus.kind === 'pid' ? bodyStatus.pid : null;
        const holderLive = bodyPid !== null && _stateLockIsPidAlive(bodyPid);
        let steal: boolean;
        if (holderLive) {
          steal = ageMs > deadmanCeilingMs;   // pid-reuse backstop only
        } else if (bodyPid !== null) {
          steal = true;                       // complete dead pid → prompt steal
        } else if (bodyStatus.kind === 'unreadable') {
          steal = ageMs > deadmanCeilingMs;   // I/O fault ≠ known-fresh — do not grant the short floor
        } else {
          steal = ageMs > freshCreateFloorMs; // empty/garbage → protect the create window
        }
        if (steal) {
          if (_stateLockTestHooks.beforeSteal) _stateLockTestHooks.beforeSteal({ lockPath });
          // Identity re-confirm immediately before the steal: a racer that stole +
          // recreated a fresh lock in the decision→steal gap changes (dev, ino) and/or
          // the body pid → do NOT delete the replacement; re-evaluate from scratch.
          let confirmStat: fs.BigIntStats;
          try {
            confirmStat = fs.statSync(lockPath, { bigint: true });
          } catch {
            continue; // lock vanished between decision and steal — retry the create.
          }
          const sameInstance =
            typeof stat.dev === 'bigint' && typeof stat.ino === 'bigint' &&
            confirmStat.dev === stat.dev && confirmStat.ino === stat.ino &&
            _stateLockBodyPid(lockPath) === bodyPid;
          if (!sameInstance) {
            // The lock changed under us (a racer won the steal + recreated). Back off
            // and re-evaluate rather than deleting the racer's fresh replacement.
            checkBudgetAndSleep('lock changed before steal');
            continue;
          }
          // Atomic steal: rename the inode aside, then remove it. Only ONE racer can
          // win the rename; a failed rename means another process already stole it, so
          // we must NOT fall through to a delete — back off and retry the create.
          const stolen = lockPath + '.stale-' + process.pid + '-' + clock.now() + '-' + (_stateStealSeq++);
          let renamed = false;
          try { retryRenameSync(lockPath, stolen); renamed = true; } catch { /* another racer won */ }
          if (renamed) {
            try { fs.rmSync(stolen, { force: true }); } catch { /* best-effort */ }
            // Successful steal — retry immediately to grab the just-freed lock.
            // Must NOT call checkBudgetAndSleep here: a throw-after-rename would
            // corrupt filesystem state, and the budget is already bounded on the next
            // iteration's EEXIST or open attempt (#1217 regression fix).
            continue;
          }
          // Lost the steal race (or a transient rename failure) — apply budget + backoff
          // so it cannot busy-spin (#1217).
          checkBudgetAndSleep('stale lock steal lost to racer');
          continue;
        }
      } catch (err) {
        // Re-throw a budget-exceeded error from the steal path above unchanged — its
        // message already names the real cause ("lock changed before steal" / "stale
        // lock steal lost to racer") and double-wrapping it would replace that with the
        // misleading "statSync failed after EEXIST" context string (#1217 diagnostic fix).
        if ((err as Record<string, unknown>)?.lockBudgetExceeded) throw err;
        // statSync failed — lock was likely released between our EEXIST and this
        // stat call.  Apply budget + backoff so a persistent statSync failure
        // cannot busy-spin (#1217).
        checkBudgetAndSleep('statSync failed after EEXIST');
        continue;
      }
      checkBudgetAndSleep('held by live process');
    }
  }
}

function releaseStateLock(lockPath: string): void {
  _heldStateLocks.delete(lockPath);
  try { fs.unlinkSync(lockPath); } catch { /* lock already gone */ }
}

function withStateLock<T>(statePath: string, fn: () => T): T {
  const lockPath = acquireStateLock(statePath);
  try {
    return fn();
  } finally {
    releaseStateLock(lockPath);
  }
}

/**
 * Write STATE.md with synchronized YAML frontmatter.
 * All STATE.md writes should use this instead of raw writeFileSync.
 * Uses a simple lockfile to prevent parallel agents from overwriting
 * each other's changes (race condition with read-modify-write cycle).
 *
 * @param statePath
 * @param content
 * @param cwd
 * @param clock
 *   Optional clock seam; defaults to realClock. Passed through to acquireStateLock.
 */
/**
 * ADR-3473 §8.6: `writeStateMd` is ADR-3408 §8.3's sanctioned-exception write
 * path — only a `rebuildStateTransaction` may travel it. Enforced here rather
 * than left to caller discipline: the transaction TYPE is what makes the two
 * sanctioned exceptions (`cmdStateSync`, `REGENERATE_STATE`) greppable and
 * closed, and an `open()` transaction reaching this function would mean a
 * preservation-governed write silently skipped preservation.
 */
function writeStateMd(statePath: string, content: string, transaction: StateTransaction, ctx?: ProjectContext, clock?: StateLockClock, bodyPercent?: number | null): void {
  if (ctx !== undefined) requireProjectContext(ctx, 'writeStateMd');
  const cwd = ctx?.projectRoot;
  if (transaction.kind !== 'rebuild') {
    const err = new Error(
      `writeStateMd: expected a 'rebuild' transaction, got '${transaction.kind}'. writeStateMd is ` +
      'ADR-3408 §8.3\'s sanctioned-exception write path (cmdStateSync / REGENERATE_STATE only) — ' +
      'only rebuildStateTransaction() may travel it (ADR-3473 §8.6). An open() transaction here ' +
      'would silently skip preservation for a write that was supposed to run it.',
    ) as Error & { code: string };
    err.code = 'STATE_TRANSACTION_KIND_INVALID';
    throw err;
  }
  const lockPath = acquireStateLock(statePath, clock);
  // Test seam (audit M8): fire AFTER the lock is taken so a test can simulate a
  // concurrent writer landing in the (now-closed) scan→lock window.
  if (_stateLockTestHooks.afterAcquire) _stateLockTestHooks.afterAcquire(lockPath);
  try {
    // Audit M8 (leaky-abstractions): the disk scan that counts PLAN/SUMMARY files
    // to build the frontmatter is the READ half of this read-modify-write — it must
    // run INSIDE the lock (mirroring readModifyWriteStateMd), not before it. Scanning
    // before acquireStateLock left a TOCTOU window where a concurrent writer that
    // committed a new PLAN/SUMMARY between our scan and our lock made writeStateMd
    // stamp STALE progress counts (lost update — the #500/#905/#1230 family). The
    // scan order is otherwise byte-for-behaviour identical for single-threaded
    // callers — only the concurrent-writer window closes.
    //
    // Invalidate the disk scan cache first — the write may create new PLAN/SUMMARY
    // files that buildStateFrontmatter must see (#1967).
    if (cwd) _diskScanCache.clear();
    // ADR-3408 §8.3: `writeStateMd` is the sole write path for the two
    // sanctioned-permanent exceptions (`cmdStateSync`, `REGENERATE_STATE`) —
    // the sanctioned-permanent empty-field fallback is now DERIVED FROM THE
    // TRANSACTION KIND (ADR-3473 §8.6) rather than asserted by a literal
    // `true` at this call site: only a `rebuild` transaction can reach this
    // function (enforced above), so `transaction.kind === 'rebuild'` is
    // always `true` here today, but the derivation is what keeps the
    // fallback's scope tied to the transaction type rather than a
    // hard-coded constant that could silently drift from it.
    const synced = syncStateFrontmatter(content, ctx, undefined, transaction.kind === 'rebuild', undefined, bodyPercent);
    platformWriteSync(statePath, synced);
  } finally {
    releaseStateLock(lockPath);
  }
}

/**
 * #3374: the shared post-sync preservation pass — the pre/post body-source
 * snapshot + table-driven `applyStatePreservation` + #2736 authoritative
 * re-assert sequence. Extracted from readModifyWriteStateMd so
 * `cmdPhaseComplete`'s atomic-commit adapter (phase.cts) — which syncs
 * STATE.md directly because it is committed atomically with
 * ROADMAP/REQUIREMENTS and so cannot go through the RMW wrapper — applies the
 * identical policy instead of a second, weaker encoding. Previously the
 * adapter had no preservation at all, letting a stale body `Stopped at:` line
 * silently clobber a fresher frontmatter `stopped_at` on every phase
 * completion (#3374 Variant A).
 *
 * NOT applied on the writeStateMd path: `state sync`'s contract is the
 * opposite by design (#905 — "body annotation beats existing frontmatter when
 * both are present": sync exists to re-derive frontmatter from the body), so a
 * blanket preservation pass there re-locks stale frontmatter. The
 * milestone-complete equivalent of the #3374 exposure is tracked as a
 * follow-up (see PR #3491 / the closed PR #3442 review's MAJOR finding).
 *
 * `originalContent` is the pre-write on-disk content (drives the #1230
 * pre-snapshots), `transformedContent` is the post-transform content (the
 * sync only rewrites the frontmatter block, so its body IS the post-write
 * body), and `syncedContent` is what `syncStateFrontmatter` produced.
 */
/**
 * #3471 Fix: `StatePreservationOptions` is silently mis-consumable by any
 * non-TypeScript caller — `tsc` only type-checks src/, so a plain-.cjs test
 * (or any future JS caller) can pass a boolean where this options object
 * goes and both functions below would previously proceed with `resync`,
 * `authoritativeFm`, `deriveProgressKeys`, and `divergedFields` all
 * `undefined`, degrading to a well-formed-looking but silently-empty
 * `divergedFields: []` — exactly the "stale but present" failure shape
 * ADR-3408 exists to remove. This is a contract assertion (caller-shape
 * only), not field-level validation — mirrors `throwUnwiredRow`'s
 * structured-error shape in src/state-transition.cts.
 */
function assertStatePreservationOptions(options: unknown, caller: string): asserts options is StatePreservationOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    const err = new Error(
      `${caller}: options argument must be a StatePreservationOptions object, got ${typeof options === 'object' ? 'array/null' : typeof options}. ` +
      'This function takes a single options object as its final ' +
      'parameter, not positional resync/authoritativeFm/deriveProgressKeys/divergedFields arguments (#3471).',
    ) as Error & { code: string; receivedType: string };
    err.code = 'STATE_PRESERVATION_OPTIONS_INVALID';
    err.receivedType = Array.isArray(options) ? 'array' : typeof options;
    throw err;
  }
}

function withoutPercent(block: unknown): unknown {
  if (typeof block !== 'object' || block === null) return block;
  const rest = Object.entries(block).filter(([key]) => key !== 'percent');
  // Nothing left is the same as no block.
  return rest.length > 0 ? Object.fromEntries(rest) : undefined;
}

function applyPostSyncPreservation(
  originalContent: string,
  transformedContent: string,
  syncedContent: string,
  statePath: string,
  options: StatePreservationOptions,
  // #5626: the project's phase-id convention, resolved by the caller from its cwd (null: unset). Trailing and
  // optional so `options` stays the fifth parameter the options guard and its callers rely on.
  phaseIdConvention: string | null = null,
  directoryContext?: PhaseDirectoryContext,
  // #7455: the evidence of the scan that built `syncedContent`.
  openPhases?: OpenPhases,
): string {
  assertStatePreservationOptions(options, 'applyPostSyncPreservation');
  const { resync, authoritativeFm, deriveProgressKeys, divergedFields, explicitProgressField, namedPercent, preWriteState } = options;
  const { explicitPercentRefresh, percentWithheld } = options;

  // Bug #1230: delta heuristic — snapshot pre-transform body source fields so
  // we can detect whether THIS write changed them. syncStateFrontmatter
  // re-derives frontmatter status/stopped_at from the body on every write;
  // when the body's source field was NOT changed by the transform, the
  // existing frontmatter value (e.g. a hand-set 'completed') must win over
  // the body-derived value (e.g. 'verifying' from a stale "Status: Verifying
  // Phase 3" line that an earlier tool wrote). We do NOT disturb `preFm`
  // above (null when resync:true) — these are independent snapshots.
  // Strip frontmatter before calling stateExtractField so the YAML `status:`
  // key in the frontmatter block cannot shadow the body field we are tracking.
  const preFmSnapshot = extractFrontmatter(originalContent, statePath) as Record<string, unknown>;

  // #3881 review, second round: `syncStateFrontmatter` above already declines to re-derive
  // over an UNPARSEABLE original frontmatter block (its own matching guard), so `syncedContent`
  // here is `transformedContent` verbatim. But this function's own downstream preservation
  // machinery (`applyStatePreservation` + the `authoritativeFm` reassertion below) reads
  // `postFm = extractFrontmatter(syncedContent, ...)` — {} + the marker, since the block still
  // doesn't parse — restores curated fields from `transaction.snapshot`, and reconstructs a
  // FRESH frontmatter block from the result, destroying the raw block a second time even
  // though `syncStateFrontmatter` just finished protecting it. `applyPostSyncPreservation` is
  // reached ONLY via the non-sanctioned path (`syncAndPreserveStateMd`; `writeStateMd`'s two
  // ADR-3408 §8.3 closed-list callers — `cmdStateSync` #905 and `/gsd-health --repair`'s
  // `REGENERATE_STATE` — never call it at all), so this guard needs no extra parameter to stay
  // scoped off that list. Confirmed by execution: `state begin-phase` on a conflict-marked
  // STATE.md reached exactly this second clobber even after the `syncStateFrontmatter` fix.
  if (isUnparseableFrontmatter(preFmSnapshot)) {
    return transformedContent;
  }

  const preBody = stripFrontmatter(originalContent);
  // #7459: an example line in a closed fence is not the field, here or in the sync.
  const preFields = maskClosedFences(preBody);
  const preBodyStatus = stateExtractField(preFields, 'Status');
  // Bug #1230 / Change B: scope stopped_at delta to the ## Session section,
  // mirroring buildStateFrontmatter's sessionBodyScope logic.
  // A stale "Stopped at:" in a non-Session section (e.g. Session Continuity
  // Archive prose) must not interfere with the delta comparison.
  const preSessionScope = sessionFieldScope(preBody);
  const preBodyStoppedAt = stateExtractField(preSessionScope, 'Stopped At') || stateExtractField(preSessionScope, 'Stopped at');

  // ADR-1769 Phase 6 / #1743 / #1695: snapshot the body source for the curated
  // current_phase_name (the `Phase:` line parseProsePhaseField harvests). When
  // this write does NOT change that line, the curated frontmatter value must
  // win over syncStateFrontmatter's body re-derivation (which can harvest a
  // wrong parenthetical aside — #1695). Gated by the field-classification
  // table's preserve-always row so the rule lives in one place.
  const preBodyPhaseSource = bodyPhaseLine(preBody);

  // #3258: snapshot the body sources for the additional preserve-when-unchanged
  // rows applyStatePreservation now honors (last_activity_desc, paused_at,
  // current_phase, current_plan). Each mirrors buildStateFrontmatter's
  // derivation so the #1230 delta ("did THIS write change the source?") is
  // accurate: current_phase combines `Current Phase` with the prose `Phase:`
  // fallback (parseProsePhaseField, scoped to ## Current Position); paused_at
  // is session-scoped (mirrors stopped_at); last_activity_desc combines the
  // `Last Activity Description` field with the prose desc fallback.
  const preBodyCurrentPlan = stateExtractField(preFields, 'Current Plan');
  const preBodyCurrentPhase = stateExtractField(preFields, 'Current Phase')
    ?? parseProsePhaseField(preBodyPhaseSource, phaseIdConvention, directoryContext).phase;
  const preBodyPausedAt = stateExtractField(preSessionScope, 'Paused At');
  const preBodyLastActivityRaw = stateExtractField(preFields, 'Last Activity')
    ?? stateExtractField(preFields, 'Last activity');
  const preBodyLastActivityDesc = stateExtractField(preFields, 'Last Activity Description')
    ?? parseProseLastActivityField(preBodyLastActivityRaw).description;

  // Post-transform body source fields used for the delta comparison (#1230).
  // Use `transformedContent` (not `syncedContent`): syncStateFrontmatter only
  // rewrites the frontmatter block, so the body is identical in both — and we
  // need the body the transform produced. Strip frontmatter so the YAML
  // status key cannot shadow the body field we are tracking.
  const postBody = stripFrontmatter(transformedContent);
  const postFields = maskClosedFences(postBody);
  const postBodyStatus = stateExtractField(postFields, 'Status');
  // Bug #1230 / Change B: scope stopped_at delta to the ## Session section,
  // consistent with the pre-transform snapshot above and buildStateFrontmatter.
  const postSessionScope = sessionFieldScope(postBody);
  const postBodyStoppedAt = stateExtractField(postSessionScope, 'Stopped At') || stateExtractField(postSessionScope, 'Stopped at');
  // ADR-1769 Phase 6 / #1695: post-transform body Phase source for the
  // current_phase_name delta comparison.
  const postBodyPhaseSource = bodyPhaseLine(postBody);
  // #3258: post-transform body sources for the preserve-when-unchanged rows
  // added in #3258 (mirrors the pre-transform block above).
  const postBodyCurrentPlan = stateExtractField(postFields, 'Current Plan');
  const postBodyCurrentPhase = stateExtractField(postFields, 'Current Phase')
    ?? parseProsePhaseField(postBodyPhaseSource, phaseIdConvention, directoryContext).phase;
  const postBodyPausedAt = stateExtractField(postSessionScope, 'Paused At');
  const postBodyLastActivityRaw = stateExtractField(postFields, 'Last Activity')
    ?? stateExtractField(postFields, 'Last activity');
  const postBodyLastActivityDesc = stateExtractField(postFields, 'Last Activity Description')
    ?? parseProseLastActivityField(postBodyLastActivityRaw).description;
  // #3468: single channel for every preserve-when-unchanged row. Before this
  // change, seven body-source pre/post pairs travelled in two different
  // shapes — this map for four fields, six dedicated parameters
  // (preBodyStatus/postBodyStatus, preBodyStoppedAt/postBodyStoppedAt,
  // preBodyPhaseSource/postBodyPhaseSource) for the other three — same data,
  // same purpose, which is exactly why applyStatePreservation needed a
  // hand-written branch per field instead of one loop over the table. Every
  // row FIELD_CLASSIFICATION declares preserve-when-unchanged MUST appear
  // here — an omission now throws (STATE_PRESERVATION_UNWIRED_ROW, ADR-3408
  // §8.2) at the first write rather than becoming a quiet preservation bug.
  // Note current_phase_name's source is the body `Phase:` line, deliberately
  // a DIFFERENT source from current_phase's: the key names the field the
  // policy GUARDS, not the body field it reads.
  const bodyDeltas = {
    last_activity_desc: { pre: preBodyLastActivityDesc, post: postBodyLastActivityDesc },
    paused_at: { pre: preBodyPausedAt, post: postBodyPausedAt },
    current_phase: { pre: preBodyCurrentPhase, post: postBodyCurrentPhase },
    current_plan: { pre: preBodyCurrentPlan, post: postBodyCurrentPlan },
    status: { pre: preBodyStatus, post: postBodyStatus },
    stopped_at: { pre: preBodyStoppedAt, post: postBodyStoppedAt },
    current_phase_name: { pre: preBodyPhaseSource, post: postBodyPhaseSource },
    // ADR-3473 §8.7 (#3872): `last_activity` is the one `FRONTMATTER_BODY_SOURCE`
    // key that is NOT `preserve-when-unchanged` (it is `derive` — always
    // re-stamped from the body) and so was never part of this map before.
    // Added ONLY for `reconcileReportedFields`'s consumption below (via
    // `preWriteState.bodyDeltas`) — harmless here, since
    // `applyPreserveWhenUnchanged` is dispatched by
    // `getPreserveWhenUnchangedFields()`, never by iterating this object's
    // keys, so an extra non-preserve-when-unchanged entry changes no
    // preservation behavior.
    last_activity: { pre: preBodyLastActivityRaw, post: postBodyLastActivityRaw },
  };

  // ADR-1769 #1796 (Path A — finish the consolidation): the post-sync
  // preservation block is now the pure, table-driven `applyStatePreservation`
  // in the STATE.md Transition Module. progress / status / stopped_at /
  // current_phase_name are all governed by their FIELD_CLASSIFICATION row —
  // one policy source, not three drifting encodings. #3258 extends the same
  // pass to last_activity_desc / paused_at / current_phase / current_plan
  // (preserve-when-unchanged) and milestone / milestone_name (preserve-if-
  // placeholder). Behavior-identical to the pre-#1796 inline block for the
  // original four fields; this is the absorption ADR-1769 / CONTEXT.md
  // already claimed shipped.
  const postFm = extractFrontmatter(syncedContent, statePath) as Record<string, unknown>;
  // #3469 (ADR-3408 §8.5): snapshot the freshly-synced (pre-preservation)
  // frontmatter so a caller that wants visibility into "did preservation
  // restore a curated value over a disagreeing derived one" can diff against
  // it via the optional `divergedFields` out-param below. Additive only:
  // callers that omit it (readModifyWriteStateMd, cmdPhaseComplete) pay
  // nothing extra and see no change to `synced`/the returned content.
  const preservationInputSnapshot = divergedFields ? { ...postFm } : null;
  // ADR-3473 §8.6: the pre-write snapshot + policy flags now travel as ONE
  // transaction rather than as a nullable `preFm` alongside the always-present
  // `preFmSnapshot` (same source, same extractFrontmatter call — `preFm` was
  // `preFmSnapshot` with the `resync` policy baked in by nulling it, which is
  // what made `applyPreserveAlways` inert on the default resyncing write
  // path — #3756).
  const transaction = stateTransitionMod.openStateTransaction({
    snapshot: preFmSnapshot,
    resync,
    deriveProgressKeys: deriveProgressKeys === true,
    bodyDeltas,
    explicitProgressField: explicitProgressField === true,
    namedPercent,
    openPhases,
    explicitPercentRefresh: explicitPercentRefresh === true,
    percentWithheld: percentWithheld === true,
  });
  // ADR-3473 §8.7 (#3872): fill the caller's out-param with the TRANSACTION'S
  // OWN snapshot object (not a second `extractFrontmatter(originalContent)`
  // derivation — `transaction.snapshot === preFmSnapshot`, reusing it is the
  // whole point) plus the pre-write body, so `reconcileReportedFields` can
  // diff persisted-vs-pre-write instead of re-deriving either side itself.
  if (preWriteState) {
    preWriteState.fm = transaction.snapshot;
    preWriteState.body = preBody;
    // ADR-3473 §8.7 (#3872): the pre/post body-source delta for every
    // FRONTMATTER_BODY_SOURCE key — see `StatePreWriteSnapshot`'s docstring
    // for why `reconcileReportedFields` needs this instead of a raw
    // frontmatter diff for these specific keys.
    preWriteState.bodyDeltas = bodyDeltas;
    if (preservationInputSnapshot) preWriteState.derivedFm = preservationInputSnapshot;
  }
  const preservation = applyStatePreservation({ transaction, postFm });
  if (divergedFields && preservationInputSnapshot) {
    // §8.5's "liberal but visible": every field whose value actually
    // differs before vs after `applyStatePreservation` is a field where the
    // curated (frontmatter) value won over a disagreeing freshly-derived
    // one — regardless of which policy executor fired. Diffing the object
    // (rather than special-casing which executor mutated it) is intentional:
    // it stays correct if a future FIELD_CLASSIFICATION row adds a new
    // preservation policy without this function needing to know about it.
    for (const key of Object.keys(preservation.postFm)) {
      const before = preservationInputSnapshot[key];
      const after = preservation.postFm[key];
      // ADR-3473 §8.7 (#3872 standards-axis finding): route through the ONE
      // owner of this comparison rule (`stateFieldValuesDiffer`, defined
      // below) instead of carrying a second inline `JSON.stringify`-vs-`!==`
      // copy — this is exactly the duplicated-rule shape this epic exists to
      // remove. `stateFieldValuesDiffer` is a function declaration (hoisted),
      // so calling it here, above its textual definition, is safe.
      // #7266: a kept percent is no disagreement, so only the rest of the progress block counts.
      const differs = key === 'progress' && preservation.percentKept
        ? stateFieldValuesDiffer(withoutPercent(before), withoutPercent(after))
        : stateFieldValuesDiffer(before, after);
      if (differs) divergedFields.push(key);
    }
    // ADR-3408 §8.5 Row 2 (D1's actual bug, the reason the guards had to be
    // deleted rather than merely relocated): the loop above can only see a
    // field that `applyStatePreservation` itself RESTORED — it diffs
    // `postFm` before vs after the executor ran, and `preserve-when-unchanged`
    // never adds an absent key back when the body source changed this write
    // (the delta rule correctly lets the empty derived value win, so `postFm`
    // never gains the key at all). That means a curated value can vanish —
    // deliberately, per policy — with NOTHING in the loop above to report it.
    // "Liberal but visible" requires the discard itself to be named, not just
    // a restore. Scoped to exactly the fields `bodyDeltas` tracks
    // (preserve-when-unchanged rows only — `preserve-always`/`progress` and
    // `preserve-if-placeholder`/`milestone*` are unaffected by the delta rule
    // and already fully covered by the restore-diff loop above).
    for (const [field, delta] of Object.entries(bodyDeltas)) {
      if (divergedFields.includes(field)) continue; // already reported as a restore above
      const before = preFmSnapshot[field];
      const beforeIsReal = typeof before === 'string' && before.trim().length > 0;
      if (!beforeIsReal) continue; // nothing curated existed to discard
      if (delta.pre === delta.post) continue; // body source unchanged — governed by the restore branch, not the discard rule
      const after = preservation.postFm[field];
      const afterIsEmpty = after === undefined || after === null
        || (typeof after === 'string' && after.trim().length === 0);
      if (afterIsEmpty) divergedFields.push(field);
    }
  }
  // #2736: re-assert the intent-first values AFTER preservation. On STATE.md
  // layouts with no body `Phase:` line, both phase-source snapshots are null
  // (equal), so the #1695 restore fires and would put the stale pre-transition
  // name back over the authoritative one. Intent beats both the prose
  // re-derivation and the curated restore — the transition just resolved it.
  // #4129: for the `progress` key the re-assert is a FLOOR, not an override —
  // the #2969 monotonic property preservation just enforced (completed
  // counters never move down) must not be undone by the intent, so completed
  // sub-keys apply only-raise here (see applyAuthoritativeProgressSubkeys).
  let authoritativeReasserted = false;
  if (authoritativeFm) {
    for (const [key, value] of Object.entries(authoritativeFm)) {
      if (typeof value === 'string' && value.trim().length > 0 && preservation.postFm[key] !== value) {
        preservation.postFm[key] = value;
        authoritativeReasserted = true;
      } else if (key === 'progress' && isPartialProgressIntent(value)) {
        if (applyAuthoritativeProgressSubkeys(preservation.postFm, value, { completedOnlyRaise: true, openPhases })) {
          authoritativeReasserted = true;
        }
      }
    }
  }

  let finalContent = syncedContent;

  if (preservation.mutated || authoritativeReasserted) {
    // #3742: preservation RESTORES frontmatter keys the body-derived rebuild
    // could not produce (e.g. `current_phase` on a layout with no body
    // `**Current Phase:**` line) — but the comment channel was filtered
    // against the pre-restore key set during sync, so a full-line comment
    // attached to a restored key died with nothing to re-attach it. Propagate
    // the channel from the PRE-WRITE snapshot here, after the restores, so a
    // comment's survival depends on its key surviving the whole write — not
    // on which body line happened to feed the rebuild. Merge semantics
    // (propagateCommentChannel) keep any channel the synced content already
    // carried. No resync gate: this is the RMW path, where `resync` is the
    // DEFAULT (readModifyWriteStateMd derives it as `options.resync !==
    // false`) and preservation itself runs regardless — the factory-reset
    // semantic the #3742 review worried about lives in writeStateMd's
    // `rebuild` transactions, which never reach this branch.
    if (preFmSnapshot && !isUnparseableFrontmatter(preFmSnapshot)) {
      propagateCommentChannel(preFmSnapshot as unknown as Frontmatter, preservation.postFm as unknown as Frontmatter);
    }
    const yamlStr = reconstructFrontmatter(preservation.postFm as unknown as Frontmatter);
    const body = stripFrontmatter(syncedContent);
    finalContent = `---\n${yamlStr}\n---\n\n${body}`;
  }
  const persistedPercent = toFiniteNumber(
    preservation.postFm['progress'] && (preservation.postFm['progress'] as Record<string, unknown>)['percent'],
  );
  // #7266: a kept percent is the stored one, so the body line stays as written. So it does when no
  // disk scan ran and the persisted percent is numerically the original document's stored one. Any
  // other persisted percent reaches the line.
  const storedProgress = preFmSnapshot?.['progress'] as Record<string, unknown> | undefined;
  const carriedOver = options.unscanned === true && persistedPercent === toFiniteNumber(storedProgress?.['percent']);
  if (persistedPercent !== null && !preservation.percentKept && !carriedOver) {
    const reconciled = redrawProgressLine(finalContent, persistedPercent);
    if (reconciled !== null) finalContent = reconciled;
  }
  return finalContent;
}

/**
 * ADR-3408 §8.3 — the ONE write-seam composition: `syncStateFrontmatter` then
 * `applyPostSyncPreservation`, as a single named `content -> content`
 * function. Every STATE.md write that (a) is not one of the two sanctioned-
 * permanent exceptions (`cmdStateSync`, `REGENERATE_STATE` — §8.3's closed
 * exception list, ADR Amendment 2) and (b) needs a non-standard I/O envelope
 * calls THIS — never `syncStateFrontmatter` + `applyPostSyncPreservation`
 * assembled locally. §8.3: "Assembling the stages at a call site is a
 * re-derivation even when every step calls the owner." Phase 2 (#3469) found
 * exactly that shape live in `cmdPhaseComplete`'s atomic-commit adapter
 * (phase.cts) — every step called an owner, so the drift guard and an
 * owner-level test both stayed green while the composition itself was free
 * to diverge from `readModifyWriteStateMd`'s.
 *
 * Both current non-RMW callers of the pair — `readModifyWriteStateMd` and
 * `cmdPhaseComplete`'s atomic 3-file commit adapter — now call this instead
 * of assembling the two stages themselves. `cmdMilestoneComplete` (the
 * #3374-shaped exposure `applyPostSyncPreservation`'s own docstring flagged
 * as a follow-up) is the third.
 *
 * Returns CONTENT ONLY — a caller that needs its own I/O envelope (a lock,
 * an atomic multi-file commit) supplies it around this call; this function
 * never takes over the write.
 *
 * `divergedFields` is passed straight through to `applyPostSyncPreservation`
 * — see its own docstring.
 */
function syncAndPreserveStateMd(
  originalContent: string,
  transformedContent: string,
  statePath: string,
  ctx: ProjectContext | undefined,
  options: StatePreservationOptions,
): string {
  if (ctx !== undefined) requireProjectContext(ctx, 'syncAndPreserveStateMd');
  const cwd = ctx?.projectRoot;
  assertStatePreservationOptions(options, 'syncAndPreserveStateMd');
  const scopeReport: ScopeReport = { readHead: options.readHead };
  const synced = syncStateFrontmatter(transformedContent, ctx, options.authoritativeFm, undefined, scopeReport);
  return applyPostSyncPreservation(
    originalContent,
    transformedContent,
    synced,
    statePath,
    { ...options, percentWithheld: scopeReport.percentWithheld, unscanned: scopeReport.unscanned },
    cwd ? resolvePhaseIdConvention(ctx) : null,
    cwd ? phaseDirectoryOptions(ctx) : undefined,
    scopeReport.openPhases,
  );
}

/**
 * Atomic read-modify-write for STATE.md.
 * Holds the lock across the entire read -> transform -> write cycle,
 * preventing the lost-update problem where two agents read the same
 * content and the second write clobbers the first.
 *
 * @param statePath
 * @param transformFn - (content: string) => string
 * @param cwd
 * @param options
 *   resync: when true (default) rebuilds the entire frontmatter from disk after
 *   the transform. Pass { resync: false } for body-only updates (e.g. state.update
 *   on a single field) that must not trample manually-curated cross-milestone
 *   progress.* counters in the frontmatter (#3242 Bug A).
 *   When resync is false, syncStateFrontmatter still runs to maintain/create the
 *   frontmatter block, but any existing progress.* sub-keys are preserved from
 *   the pre-transform file rather than being rebuilt from disk.
 * @param clock
 *   Optional clock seam; defaults to realClock. Passed through to acquireStateLock.
 */
function readModifyWriteStateMd(statePath: string, transformFn: (content: string) => string, ctx: ProjectContext, options?: ReadModifyWriteOptions, clock?: StateLockClock): boolean {
  requireProjectContext(ctx, 'readModifyWriteStateMd');
  const lockPath = acquireStateLock(statePath, clock);
  try {
    // Read through the non-blocking seam (O_NONBLOCK + fstat): a FIFO or device swapped in at
    // STATE.md fails with ENXIO instead of blocking while the lock is held.
    const content = platformReadBytesSync(statePath)?.toString('utf-8') ?? '';

    const modified = transformFn(content);
    const resync = (typeof options?.resync === 'function' ? options.resync() : options?.resync) !== false;

    // Bug #948: no-op guard — if the transform produced no change, do NOT write
    // the file. An unconditional write would bump `last_updated`, reset
    // `milestone_name` to the template placeholder, and resurrect stale
    // body-derived `stopped_at` values via syncStateFrontmatter. Skipping the
    // write when content is unchanged is safe because every caller that mutates
    // content already returns the mutated string, and callers that detect a
    // no-op explicitly return the original content unchanged.
    if (modified === content) {
      return false;
    }

    // #5831: everything after the transform may be rolled back by the caller
    // (onWriteFailure), still under the lock.
    try {
      // #3469 (ADR-3408 §8.3): sync + post-sync preservation is the single
      // owned composition (`syncAndPreserveStateMd`), not assembled here — this
      // call site and `cmdPhaseComplete`'s atomic-commit adapter both route
      // through the same function so the composition cannot diverge between
      // the two.
      const synced = syncAndPreserveStateMd(
        content,
        modified,
        statePath,
        ctx,
        {
          resync,
          authoritativeFm: options?.authoritativeFm,
          deriveProgressKeys: options?.deriveProgressKeys === true,
          divergedFields: options?.divergedFields,
          explicitProgressField: options?.explicitProgressField === true,
          namedPercent: options?.namedPercent,
          // ADR-3473 §8.7 (#3872): forwarded so `applyPostSyncPreservation` can
          // fill it — an unenumerated option here is silently dropped
          // (Phase 1's commit message; #3871), which is exactly how a prior cut
          // of this option would have gone missing.
          preWriteState: options?.preWriteState,
          explicitPercentRefresh: options?.explicitPercentRefresh,
        },
      );

      platformWriteSync(statePath, synced, { atomic: options?.atomicWrite === true });
    } catch (err) {
      if (options?.onWriteFailure) options.onWriteFailure(err);
      throw err;
    }
    // #5120: outside the try above; still under the lock.
    if (options?.onWritten) {
      let written: Buffer | null = null;
      try { written = platformReadBytesSync(statePath); } catch { written = null; }
      options.onWritten(written);
    }
    return true;
  } finally {
    releaseStateLock(lockPath);
  }
}

/**
 * ADR-3408 §8.4/§8.5 (D4): frontmatter field name → the body Title-Case
 * label the `updated` arrays below use. Every `preserve-when-unchanged` row
 * in `FIELD_CLASSIFICATION` MUST have an entry here (pinned by a parity test,
 * #3471 review) — `reconcileReportedFields` consults this so a preservation
 * event on `current_phase_name` folds into a report that otherwise only ever
 * speaks in body labels like `Current Phase Name` (#3345's direction). A
 * `preserve-when-unchanged` field missing here is a table drift bug and
 * `bodyLabelFor` throws rather than silently degrading to the raw
 * snake_case key (#3471 review — this is a second hand-maintained table
 * parallel to `FIELD_CLASSIFICATION`, so an unwired row must fail as loudly
 * as `throwUnwiredRow` in `state-transition.cts` does for the same shape of
 * omission). `preserve-always`/`preserve-if-placeholder` fields (`progress`,
 * `milestone`, `milestone_name`) are deliberately absent — `divergedFields`
 * (ADR-3408 §8.5's out-param) is NOT scoped to `preserve-when-unchanged`
 * rows alone (see `applyPostSyncPreservation`'s "regardless of which policy
 * executor fired" diff), so those fields legitimately reach the lookup with
 * no body-line label to report — `progress` is a structured sub-object and
 * `milestone`/`milestone_name` version/name pairs, neither ever rendered as
 * a body prose line — and `bodyLabelFor` falls through to the raw key for
 * exactly that closed, tested set (`tests/state.test.cjs` A2f pins
 * `divergedFields` reporting bare `'progress'`).
 */
/**
 * #3873 (ADR-3473 §8.8): PROJECTED from `STATE_FIELD_SCHEMA`
 * (`src/state-md-schema.cts`)'s `bodyLabel` field, in this EXPLICIT key
 * order — the pre-#3873 literal's own order, which puts `status` AFTER
 * `stopped_at`/`paused_at` (the opposite of `FRONTMATTER_BODY_SOURCE`'s order
 * in `state-transition.cts`; the two pre-existing tables disagreed with each
 * other's order too, so each projection reproduces its OWN table's order
 * rather than a shared derivation). Byte-identical to the pre-#3873 literal:
 * same 7 keys, same order, same frozen (NOT null-prototype — this table was
 * a plain `Object.freeze({...})` literal before #3873 and stays one) shape.
 * `last_activity` is deliberately excluded — see `STATE_FIELD_SCHEMA`'s
 * `last_activity` row docstring for the resolved disagreement. Pinned by
 * `tests/state.test.cjs`'s `bodyLabelProjectionMatchesTodaysTable` and
 * `lastActivityLabelResolutionMatchesShippedBehavior`.
 */
const FRONTMATTER_KEY_TO_BODY_LABEL_KEY_ORDER = Object.freeze([
  'current_phase',
  'current_phase_name',
  'current_plan',
  'stopped_at',
  'paused_at',
  'status',
  'last_activity_desc',
] as const);

const FRONTMATTER_KEY_TO_BODY_LABEL: Readonly<Record<string, string>> = Object.freeze(
  FRONTMATTER_KEY_TO_BODY_LABEL_KEY_ORDER.reduce((acc, key) => {
    const row = stateMdSchemaMod.STATE_FIELD_SCHEMA[key];
    if (row.bodyLabel !== undefined) acc[key] = row.bodyLabel;
    return acc;
  }, {} as Record<string, string>),
);

/**
 * ADR-3408 §8.4 (D4) / #3471 review: label lookup for a `divergedFields`
 * entry. Throws for a `preserve-when-unchanged` field with no
 * `FRONTMATTER_KEY_TO_BODY_LABEL` row — that combination can only happen if
 * a future row is added to `FIELD_CLASSIFICATION` without a matching label,
 * an internal table-drift bug, never a user-document defect (mirrors
 * `throwUnwiredRow`'s shape in `state-transition.cts`: an `Error` carrying
 * `code` and `field` own-properties). Falls through to the raw field name
 * for every other policy (`preserve-always`, `preserve-if-placeholder`) —
 * those fields were never claimed to have a body-line label and reaching
 * this lookup with one of them is the documented, tested, working case
 * (e.g. `progress`), not a silent degrade.
 */
function bodyLabelFor(field: string): string {
  // ADR-3473 §8.7 (#3872 review): an OWN-PROPERTY check, never a bare
  // bracket read — `FRONTMATTER_KEY_TO_BODY_LABEL` is a plain object literal
  // (real `Object.prototype` in its chain), so `[field]` for a hostile field
  // named `__proto__`/`constructor`/`toString` returns the INHERITED
  // prototype-chain member (`Object.prototype` itself, the `Object`
  // constructor function, `Object.prototype.toString`) instead of
  // `undefined` — which would then be returned as the "label" and leak a
  // non-string value into the caller's `updated` array. Proven by
  // `dottedResolutionDoesNotPollutePrototypes` (test matrix row 25) before
  // this fix. Mirrors `resolveFrontmatterPath`'s own-property discipline.
  if (Object.prototype.hasOwnProperty.call(FRONTMATTER_KEY_TO_BODY_LABEL, field)) {
    return FRONTMATTER_KEY_TO_BODY_LABEL[field];
  }
  const cls = stateTransitionMod.getFieldClassification(field);
  if (cls && cls.preservation === 'preserve-when-unchanged') {
    const err = new Error(
      `reconcileReportedFields: preserve-when-unchanged field ${JSON.stringify(field)} has no ` +
      'FRONTMATTER_KEY_TO_BODY_LABEL entry. This is an internal invariant violation (ADR-3408 ' +
      '§8.4/D4) — add a label for this field to FRONTMATTER_KEY_TO_BODY_LABEL.',
    ) as Error & { code: string; field: string };
    err.code = 'STATE_BODY_LABEL_UNWIRED_ROW';
    err.field = field;
    throw err;
  }
  return field;
}

/**
 * ADR-3473 §8.7 (issue #3872): the provenance exclusion — the ONLY
 * frontmatter key measured to change on EVERY write, regardless of content.
 * Verified at the CLI (`40-design.md` "Two corrections from reproducing it"):
 * two content-identical writes to a git-backed fixture differ in exactly
 * this one key. `state_head` was deliberately measured OUT of this set —
 * it restamps every write but its PERSISTED VALUE changes only when git HEAD
 * actually moved, so it tracks a real fact and does not flood.
 *
 * A CLOSED, ENUMERATED set — not a predicate or a callback (Greenspun's
 * Tenth Rule, ADR-3473 §8.7's Laws section: "the moment it takes a callback
 * it has become the classification table again under a new name"). It
 * exists to protect `src/state.cts:607` — `state.patch`'s ENTIRE
 * success/failure signal is `results.updated.length > 0` — admitting an
 * always-changing key here would make that boolean permanently `true`, so a
 * fully-failed patch would report success.
 */
const STATE_UPDATED_PROVENANCE_EXCLUSION: readonly string[] = Object.freeze(['last_updated']);

/** Sentinel: "this dotted path did not resolve to any value" — distinct from every real value including `undefined`/`null`, so absence and an explicit null are never confused. */
const STATE_FIELD_ABSENT: unique symbol = Symbol('state-field-absent');

/**
 * ADR-3473 §8.7 (#3872): resolve `path` against a parsed frontmatter object.
 * Pure, never throws.
 *
 * Order is pinned (test matrix row 26, `literalDottedKeyResolvesBeforePathTraversal`):
 * a LITERAL flat key wins first — a field name that happens to contain a `.`
 * but is stored as one flat key must not be shadowed by path traversal —
 * and only when no literal key exists does `path` get split and walked as a
 * dotted path.
 *
 * Hostile-input rows (23-25 of the test matrix) all resolve to
 * `STATE_FIELD_ABSENT` rather than throwing: a missing parent, a scalar
 * parent (`typeof cursor !== 'object'`), and — the prototype-pollution
 * case — a `__proto__`/`constructor`/`toString` segment. The own-property
 * check (`Object.prototype.hasOwnProperty.call`, never a bare `in` or
 * bracket read) is what makes the last one safe: an inherited
 * `Object.prototype` member is never mistaken for an own data key, and
 * because this function only ever READS a segment (never assigns one),
 * no prototype can be polluted by walking it.
 */
function resolveFrontmatterPath(fm: Record<string, unknown>, path: string): unknown {
  if (Object.prototype.hasOwnProperty.call(fm, path)) return fm[path];
  if (!path.includes('.')) return STATE_FIELD_ABSENT;
  let cursor: unknown = fm;
  for (const segment of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return STATE_FIELD_ABSENT;
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return STATE_FIELD_ABSENT;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/**
 * ADR-3473 §8.7 (#3872): representation-insensitive equality for a
 * persisted-vs-snapshot leaf value (test matrix rows 21/22). Frontmatter
 * scalars round-trip as STRINGS (`extractFrontmatter`, §8.1's open type
 * question) while an in-memory derivation can hold a real number or boolean
 * — a naive `!==` would report every numeric/boolean field changed on every
 * write. Mirrors the existing `divergedFields` diff's typeof-object branch
 * in `applyPostSyncPreservation` (JSON.stringify for objects, else a
 * normalized scalar compare) rather than inventing a second comparison.
 * Presence-vs-absence (`STATE_FIELD_ABSENT` on exactly one side) is always a
 * change — a deleted or newly-added key (test matrix rows 16/17) — never
 * folded into the scalar branch below it.
 */
/**
 * ADR-3473 §8.7 (#3872): `String(v)` on an `unknown` is unsafe (a hostile
 * object could carry a custom, throwing, or `[object Object]`-degrading
 * `toString`) — narrowed per-branch here so each `String()` call below only
 * ever runs on a primitive TypeScript itself knows is safe to stringify.
 */
function stateScalarString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v) ?? '';
}

function stateFieldValuesDiffer(before: unknown, after: unknown): boolean {
  if (before === STATE_FIELD_ABSENT && after === STATE_FIELD_ABSENT) return false;
  if (before === STATE_FIELD_ABSENT || after === STATE_FIELD_ABSENT) return true;
  if (typeof before === 'object' || typeof after === 'object') {
    return JSON.stringify(before) !== JSON.stringify(after);
  }
  return stateScalarString(before).trim() !== stateScalarString(after).trim();
}

/**
 * ADR-3473 §8.7 (#3872): the declared dotted-leaf children of a frontmatter
 * key, read off `FIELD_CLASSIFICATION` (`progress` -> its five
 * `progress.*` rows) rather than walked from arbitrary nesting depth of a
 * user-authored document. A BOUNDED, DECLARED enumeration — the design
 * doc's Rejected #5 and the "Emit dotted leaves, not the parent" rule both
 * depend on this staying a closed set the schema names, not unbounded
 * traversal of whatever object shape happens to be on disk.
 */
function declaredLeavesOf(key: string): string[] {
  const prefix = `${key}.`;
  return Object.keys(FIELD_CLASSIFICATION).filter((k) => k.startsWith(prefix));
}

/**
 * ADR-3473 §8.7 (#3872): every frontmatter key — resolved at DOTTED-LEAF
 * granularity for a key with declared leaves (`progress` -> only the
 * `progress.*` leaves that actually moved, never bare `progress` itself;
 * design doc rule 4/Rejected #5) — whose PERSISTED value differs from the
 * transaction's pre-write SNAPSHOT. Pure: no I/O, no `FIELD_CLASSIFICATION`
 * preservation-policy consultation (that filter is exactly what this rule
 * deletes — ADR-3473 §8.7 "no field is excluded by classification").
 * `last_updated` is the one-element provenance exclusion; every other key,
 * including `state_head`, is a candidate.
 *
 * **A `FRONTMATTER_BODY_SOURCE` key is diffed via `bodyDeltas`, never via a
 * raw frontmatter compare.** Found while driving the #1264 regression check
 * through this rewrite at the CLI: `syncStateFrontmatter` re-derives EVERY
 * body-sourced key into frontmatter on EVERY write, independent of whether
 * this write's own transform touched it. A hand-authored (or day-1
 * bootstrap) STATE.md whose frontmatter has not yet caught up to an
 * already-stable body value — e.g. `current_phase_name` present in the body
 * but absent from a pre-write frontmatter block that only ever recorded
 * `status`/`progress` — makes that key look newly ADDED under a raw diff
 * (rows 15/17) even though nothing changed. The real "did THIS write change
 * it" signal for these keys is whether their BODY SOURCE moved, which is
 * exactly what `bodyDeltas` (built once, in `applyPostSyncPreservation`,
 * from `originalContent` vs `transformedContent`) already answers — reused
 * here rather than re-derived, and it is what correctly REPORTS #3818's
 * `current_phase` (the body source did move) while staying SILENT on a
 * merely-backfilled, body-unchanged key (the #1264 false positive this
 * function's first cut produced).
 *
 * **A declared dotted-leaf (`declaredLeavesOf`, e.g. every `progress.*` row)
 * absent from the snapshot and present in persisted is materialization, not
 * a change.** Found the same way as the paragraph above, one layer down:
 * `progress` is `source: 'disk'` (state-transition.cts), re-derived by
 * `buildStateFrontmatter`'s phase-directory scan on every write regardless
 * of whether the caller's own action touched it — and the phases directory
 * cannot move during a STATE.md write, so a fresh `progress` block appearing
 * where the snapshot had none is the scanner catching a never-synced
 * document up, not the caller changing anything. This is the SAME
 * provenance principle `STATE_UPDATED_PROVENANCE_EXCLUSION` applies to
 * `last_updated` (a field stamped by the write's occurrence, not its
 * action) — generalized to the declared-leaf case, deliberately NOT a
 * second classification-based exclusion: `progress`'s `preserve-always`
 * policy plays no part in the check below, and a leaf already PRESENT in
 * the snapshot is diffed exactly as every other field is, including
 * reporting its outright disappearance (row 16) — only the absent-in-
 * snapshot-but-materialized-in-persisted transition is suppressed.
 */
function computeChangedFrontmatterFields(
  snapshotFm: Record<string, unknown>,
  persistedFm: Record<string, unknown>,
  bodyDeltas: Record<string, { pre: string | null; post: string | null }> | undefined,
): string[] {
  const changed: string[] = [];
  const topKeys = new Set([...Object.keys(snapshotFm), ...Object.keys(persistedFm)]);
  for (const key of topKeys) {
    if (STATE_UPDATED_PROVENANCE_EXCLUSION.includes(key)) continue;

    if (stateTransitionMod.getFrontmatterBodySource(key) !== null) {
      const delta = bodyDeltas ? bodyDeltas[key] : undefined;
      if (delta && stateFieldValuesDiffer(delta.pre ?? STATE_FIELD_ABSENT, delta.post ?? STATE_FIELD_ABSENT)) {
        changed.push(key);
      }
      continue;
    }

    const leaves = declaredLeavesOf(key);
    if (leaves.length > 0) {
      for (const leaf of leaves) {
        const before = resolveFrontmatterPath(snapshotFm, leaf);
        const after = resolveFrontmatterPath(persistedFm, leaf);
        // Generalizes the SAME provenance principle STATE_UPDATED_PROVENANCE_EXCLUSION
        // applies to `last_updated` one level up — this is NOT a classification-based
        // exclusion (progress's `preserve-always` policy plays no part here; that filter
        // stays deleted per §8.7). It is a fact about the DECLARED LEAF SET: every key
        // enumerated by `declaredLeavesOf` is `source: 'disk'` (state-transition.cts),
        // re-derived from a scan that cannot move during a STATE.md write (the write only
        // touches STATE.md, never the phases directory). So a leaf ABSENT from the
        // pre-write snapshot and PRESENT in persisted is the scanner catching a document
        // up to a derivation it had never synced before — the write's own OCCURRENCE
        // produced the bytes, not the caller's ACTION, exactly the `last_updated` shape.
        // A leaf already PRESENT in the snapshot behaves normally: any difference
        // (including disappearing entirely, row 16) is reported, because there the
        // snapshot proves the derivation had already run once, so a new persisted value
        // can only come from something genuinely moving (#3743/#3818).
        if (before === STATE_FIELD_ABSENT && after !== STATE_FIELD_ABSENT) continue;
        if (stateFieldValuesDiffer(before, after)) changed.push(leaf);
      }
      continue;
    }
    const before = resolveFrontmatterPath(snapshotFm, key);
    const after = resolveFrontmatterPath(persistedFm, key);
    if (stateFieldValuesDiffer(before, after)) changed.push(key);
  }
  return changed;
}

/**
 * Every value the file's frontmatter held that now differs or is gone, a declared
 * parent by its leaves, as `updated` names them; `last_updated` does not count.
 * A key the file only gains is the sync catching it up, not this write's change.
 */
function stateFrontmatterDifference(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => !STATE_UPDATED_PROVENANCE_EXCLUSION.includes(key));
  return keys.flatMap((key) => {
    const leaves = declaredLeavesOf(key);
    return (leaves.length > 0 ? leaves : [key])
      .filter((name) => resolveFrontmatterPath(before, name) !== STATE_FIELD_ABSENT
        && stateFieldValuesDiffer(resolveFrontmatterPath(before, name), resolveFrontmatterPath(after, name)))
      .map((name) => bodyLabelFor(name));
  });
}

/**
 * ADR-3473 §8.7 (issue #3872): the transaction diff. `updated` is derived
 * by comparing PERSISTED frontmatter against the transaction's pre-write
 * SNAPSHOT — replacing the prior comparison of the transform's own OUTPUT
 * against persisted bytes, which answered a different question ("did the
 * transform's write survive to disk", #3351) from the one §8.7 asks ("what
 * did this write actually change" — both #3351's direction and #3345/#3818's
 * fall out of ONE comparison against the pre-write state; see the design
 * doc's "ambiguity in §8.7" section for why the transform-output comparison
 * was rejected).
 *
 * No field is excluded by classification — `getFieldClassification` /
 * `preservation !== 'preserve-when-unchanged'` is gone, not relocated. The
 * ONLY exclusion is `STATE_UPDATED_PROVENANCE_EXCLUSION` (provenance, not
 * classification): an unchanged `progress` no longer needs a special filter
 * to stay unreported (#1264) because the diff itself says "unchanged" —
 * and a GENUINELY changed `progress.*` leaf (#3743, #3818) is no longer
 * suppressed by the same filter.
 *
 * @param preWriteState The transaction's pre-write snapshot + body — the
 *   `preWriteState` out-param `applyPostSyncPreservation` filled during
 *   THIS write (see `ReadModifyWriteOptions.preWriteState`'s docstring).
 *   `.fm`/`.body` are `undefined` only when `readModifyWriteStateMd`'s own
 *   #948 no-op guard fired (transform output was byte-identical to input),
 *   in which case nothing was ever written and `[]` is the correct,
 *   short-circuited answer — never a diff against a synthesized empty `{}`
 *   snapshot, which would read every already-persisted key as newly ADDED.
 * @param reported The candidate field names — the transform's OWN success
 *   list. Body Title-Case labels (`Status`, `Current Plan`, `Current
 *   Position`) and frontmatter keys (including dotted leaves like
 *   `progress.total_plans`) are both valid; each is resolved via the same
 *   `valueOf` fallback chain used for the inclusion test below.
 * @param divergedFields Kept for signature/out-param stability (ADR-3408
 *   §8.5) — populated exactly as before by `applyPostSyncPreservation` and
 *   still read directly by other code and `tests/state.test.cjs`'s A2f case
 *   — but no longer consulted here as a candidate SOURCE (design doc row
 *   18): the frontmatter diff subsumes what it used to contribute, and it
 *   sees only what *preservation* changed, never what *sync* changed
 *   (#3818's own direction), which is why keeping it as the candidate
 *   source was rejected (design doc, Rejected #1).
 */
/**
 * ADR-4629 §8.2 (epic #4629, C2): the value a reported/asserted target
 * resolves to in one document side. Lifted verbatim out of
 * `reconcileReportedFields` (it was the private `valueOf` closure) so the C2
 * verifying executor reads a target through the SAME resolution chain the
 * measured-delta reporter uses — ADR-4629 Decision 4: extend the reporter,
 * never build a second one.
 *
 * #3471 review (unchanged): body-FIRST, frontmatter-key-FLAT-fallback,
 * dotted-PATH-fallback last. Body-first mirrors the actual write precedence
 * `patchCore`/`updateCore` apply (#1162's fix — a lowercase body label that
 * happens to case-exact-match a frontmatter key must still resolve against
 * the body). `field` a literal flat key (even one containing a `.`) is tried
 * before it is split and walked as a dotted path (test matrix row 26) —
 * `resolveFrontmatterPath` pins that same order for the frontmatter side.
 *
 * `Current Position` is special-cased: it names the WHOLE `## Current
 * Position` section, not a single `Label: value` line, so `stateExtractField`
 * can never resolve it (the root cause of the "Current Position undercount" —
 * a transform could correctly push `'Current Position'` into its own
 * `updated` list and it was still silently dropped, because both sides
 * resolved to `null` and `null === null` failed the old `intended !== null`
 * guard). `sliceCurrentPositionSection` is the existing fence-aware section
 * locator (state-transition.cts) — reused rather than re-derived.
 *
 * C2 generalizes that special case: a name in `sectionTargets` (a declared
 * `target: 'section'` assertion) resolves to its whole section body through
 * the markdown-sectionizer seam (ADR-1372), never a hand-rolled regex.
 * Existing callers pass no `sectionTargets` and resolve exactly as before.
 */
function readStateTarget(
  fm: Record<string, unknown>,
  body: string,
  field: string,
  sectionTargets: ReadonlySet<string>,
  sessionScope = false,
): string | null {
  // #7459: a field command (`sessionScope`) names a field line, whatever the name.
  if (field === 'Current Position' && !sessionScope) {
    const section = stateTransitionMod.sliceCurrentPositionSection(body);
    return section !== null ? section.trim() : null;
  }
  if (sectionTargets.has(field)) {
    const section = collectSection(body, (h: HeadingToken) => h.text === field);
    return section !== null ? section.body.trim() : null;
  }
  // #4998 review: no session writer changes a fenced example line, so a session
  // field is read with fences blanked — an unchanged example above the live
  // line hid the write and reported it missing. With `sessionScope` (`state
  // update`, `state patch` and `state record-session`, which write inside the
  // session section) it is read there; otherwise from the whole document.
  const bodyValue = stateTransitionMod.isSessionScopedBodyField(field)
    ? stateExtractField(readableBoldLabels(sessionScope ? sessionFieldScope(body) : maskFencedLines(body)), field)
    : stateExtractField(maskClosedFences(body), field);
  if (bodyValue !== null) return bodyValue;
  if (Object.prototype.hasOwnProperty.call(fm, field)) return String(fm[field]);
  if (field.includes('.')) {
    const resolved = resolveFrontmatterPath(fm, field);
    if (resolved !== STATE_FIELD_ABSENT) {
      return stateScalarString(resolved);
    }
  }
  return null;
}

const NO_SECTION_TARGETS: ReadonlySet<string> = new Set<string>();

/**
 * ADR-4629 §8.2 (C2): did this target measurably change between the two
 * document sides? Lifted verbatim out of `reconcileReportedFields` (the private
 * `changed` closure) for the same one-rule reason as `readStateTarget`.
 *
 * A target can itself be a declared derived leaf (e.g. `plannedPhaseCore`
 * pushing `'progress.total_plans'` — state-transition.cts). `readStateTarget`'s
 * null-vs-string convention cannot tell "absent from the frontmatter" apart
 * from "resolved to the literal string 'null'/''", so it cannot carry the same
 * materialization rule `computeChangedFrontmatterFields` applies. Those targets
 * route through the SAME primitives (`resolveFrontmatterPath` + the
 * `STATE_FIELD_ABSENT` sentinel + `stateFieldValuesDiffer`) instead of a
 * second, parallel absence convention — one rule, reused, not duplicated.
 */
function stateTargetChanged(
  snapshotFm: Record<string, unknown>,
  snapshotBody: string,
  persistedFm: Record<string, unknown>,
  persistedBody: string,
  field: string,
  sectionTargets: ReadonlySet<string>,
  sessionScope = false,
): boolean {
  const isDeclaredDerivedLeaf = field.includes('.') && Object.prototype.hasOwnProperty.call(FIELD_CLASSIFICATION, field);
  if (isDeclaredDerivedLeaf && !sectionTargets.has(field)) {
    const before = resolveFrontmatterPath(snapshotFm, field);
    const after = resolveFrontmatterPath(persistedFm, field);
    // Same generalized provenance rule as computeChangedFrontmatterFields:
    // absent-in-snapshot-materializing-in-persisted is the disk scan
    // catching a never-synced document up, not this write's own action.
    if (before === STATE_FIELD_ABSENT && after !== STATE_FIELD_ABSENT) return false;
    return stateFieldValuesDiffer(before, after);
  }
  const before = readStateTarget(snapshotFm, snapshotBody, field, sectionTargets, sessionScope);
  const after = readStateTarget(persistedFm, persistedBody, field, sectionTargets, sessionScope);
  if (before === null && after === null) return false;
  if (before === null || after === null) return true;
  return before.trim() !== after.trim();
}

function reconcileReportedFields(
  statePath: string,
  preWriteState: StatePreWriteSnapshot,
  reported: string[],
  divergedFields: string[],
  // ADR-4629 §8.2 / Decision 4 (C2): names in `reported` that are declared
  // `target: 'section'` assertions, measured as whole-section deltas. Omitted
  // by every pre-C2 caller, whose output is unchanged.
  sectionTargets: ReadonlySet<string> = NO_SECTION_TARGETS,
  // #4998 review: the caller writes session fields inside the session section.
  sessionScope = false,
): string[] {
  void divergedFields; // ADR-3473 §8.7 D18: out-param only, not a candidate source here.
  if (preWriteState.fm === undefined || preWriteState.body === undefined) return [];

  const persisted = platformReadSync(statePath) || '';
  const persistedFm = extractFrontmatter(persisted, statePath) as Record<string, unknown>;
  const persistedBody = stripFrontmatter(persisted);
  const snapshotFm = preWriteState.fm;
  const snapshotBody = preWriteState.body;

  const changed = (field: string): boolean =>
    stateTargetChanged(snapshotFm, snapshotBody, persistedFm, persistedBody, field, sectionTargets, sessionScope);

  // Candidate set = `reported` ∪ every frontmatter key (dotted-leaf
  // granularity) whose persisted value differs from the snapshot, minus the
  // provenance exclusion. A frontmatter-diff-discovered field is mapped
  // through `bodyLabelFor` so it lands in the SAME output vocabulary a
  // transform would have used (`status` -> `'Status'`; `progress.total_plans`
  // has no body-line label and falls through to its raw dotted key, same as
  // today's `progress`/`milestone*` fall-through).
  const changedFrontmatterFields = computeChangedFrontmatterFields(snapshotFm, persistedFm, preWriteState.bodyDeltas);
  const mappedFrontmatterFields = changedFrontmatterFields.map((field) => bodyLabelFor(field));

  const seen = new Set<string>();
  const reconciled: string[] = [];
  for (const field of reported) {
    if (STATE_UPDATED_PROVENANCE_EXCLUSION.includes(field) || seen.has(field)) continue;
    if (changed(field)) {
      seen.add(field);
      reconciled.push(field);
    }
  }
  for (const field of mappedFrontmatterFields) {
    if (STATE_UPDATED_PROVENANCE_EXCLUSION.includes(field) || seen.has(field)) continue;
    seen.add(field);
    reconciled.push(field);
  }
  return reconciled;
}

// ----------------------------------------------------------------------------
// The verifying executor — ADR-4629 §8.2 + §8.3 (epic #4629, child C2, #4866)
// ----------------------------------------------------------------------------
//
// C1 gave a write a declared `StateWriteIntent` (the assertions it must land
// and the mutation scope it may touch) but nothing ENFORCED it. C2 adds the
// executor that does, riding the existing seam (`syncAndPreserveStateMd`,
// ADR-3408 §8.3) rather than beside it, and the pure verifier it is built on.
//
// The six section commands (add-decision, add-blocker, resolve-blocker, add-roadmap-evolution,
// record-metric, record-session) write through it, by `writeStateDeclared` (#7458).

type StateWriteIntent = stateTransitionMod.StateWriteIntent;

/** Why a verified write failed. A closed set, frozen like `ERROR_REASON`. */
const STATE_WRITE_INTENT_FAILURE = Object.freeze({
  /** §8.3: the delta reached a region outside the declared scope. */
  OUT_OF_SCOPE: 'out_of_scope',
  /** §8.2: a `required` assertion did not land. */
  REQUIRED_ASSERTION_MISSED: 'required_assertion_missed',
  /** §8.2: the re-read file is not the content that was verified and written. */
  REREAD_MISMATCH: 'reread_mismatch',
  /** §8.6: the file no longer holds what the caller read, inside the declared scope. */
  STALE_PRIOR: 'stale_prior',
  /** §8.6: a pointer write about a phase the pointer does not name. */
  SUBJECT_MISMATCH: 'subject_mismatch',
  /** §8.6: the written content does not carry the subject, as a label or as the entered pointer. */
  SUBJECT_NOT_LANDED: 'subject_not_landed',
});

type StateWriteIntentFailure = typeof STATE_WRITE_INTENT_FAILURE[keyof typeof STATE_WRITE_INTENT_FAILURE];

/**
 * One changed region outside the declared scope. Structured, not a prefixed
 * string, so callers (C3+) match on fields rather than on a string grammar.
 * `order` means the body's sections were reordered (`name` is empty).
 */
interface StateOutOfScopeRegion {
  readonly region: 'frontmatter' | 'section' | 'preamble' | 'order' | 'body field';
  readonly name: string;
}

interface StateWriteIntentVerification {
  readonly ok: boolean;
  readonly reasons: ReadonlyArray<StateWriteIntentFailure>;
  /** §8.3: each changed region outside the declared scope. */
  readonly outOfScope: ReadonlyArray<StateOutOfScopeRegion>;
  /** §8.2: each `required` assertion's `field` that did not land. */
  readonly missedRequired: ReadonlyArray<string>;
}

/** How pointer phases are read: the project's phase-id convention and directory naming. */
type StatePhaseReadContext = stateTransitionMod.StatePhaseReadContext;

/** A declared target whose value on disk is not the one the caller read. Null is absent. */
interface StateWriteConflict {
  readonly target: stateTransitionMod.StateAssertionTarget;
  readonly name: string;
  readonly expected: string | null;
  readonly actual: string | null;
}

/** `subject` is null for a milestone with no resolved ref; `pointer` when no pointer phase can be read. */
interface StateSubjectMismatch {
  readonly subject: string | null;
  readonly pointer: string | null;
}

/**
 * ADR-4629 §8.6: the closed set of changes the executor applies itself, so a
 * caller declares what it does instead of supplying an anonymous transform.
 */
type StateDeclaredChange =
  | { readonly op: 'set-field'; readonly field: string; readonly value: string }
  | { readonly op: 'append-to-section'; readonly section: string; readonly entry: string; readonly ifMissing?: 'create' }
  | { readonly op: 'set-section'; readonly section: string; readonly content: string }
  | {
      readonly op: 'transition';
      readonly transition: StateTransitionIntent;
      readonly deps?: Partial<StateTransitionDeps>;
    }
  | StateSectionOperation
  | { readonly op: 'set-session-fields'; readonly now: string; readonly stoppedAt?: string | null; readonly resumeFile?: string | null }
  // #7459: these work out their change from the locked text; #7460: `advance-plan` also from the plan files.
  | { readonly op: 'refresh-progress-line' }
  | { readonly op: 'clear-paused-status' }
  | { readonly op: 'advance-plan' }
  | StatePhaseOperation;

/**
 * #7461: the three operations on the current phase. Each names its phase and
 * works out its change from the locked text. `claim.restore`, set by
 * `begin-phase` when it takes the milestone claim, puts the claim file back.
 */
type StatePhaseOperation =
  | {
      readonly op: 'begin-phase';
      readonly phase: string;
      readonly name?: string | null;
      readonly plans?: number | null;
      readonly claim?: { restore?: () => void };
    }
  | { readonly op: 'planned-phase'; readonly phase: string; readonly name?: string | null; readonly plans?: number | null }
  | { readonly op: 'complete-phase'; readonly phase: string };

const STATE_PHASE_OPS: ReadonlyArray<string> = Object.freeze(['begin-phase', 'planned-phase', 'complete-phase']);

function isStatePhaseChange(change: StateDeclaredChange): change is StatePhaseOperation {
  return STATE_PHASE_OPS.includes(change.op);
}

/** What a phase operation settles under the lock, for the executor to judge the write by. */
interface StateSettled {
  /** A null value removes the key. */
  readonly authoritativeFm?: Record<string, unknown>;
  readonly required?: ReadonlyArray<stateTransitionMod.StateFieldAssertion>;
  /** The write moves no pointer: another phase is executing, or the file names no phase. */
  readonly pointerMove?: null;
}

type StatePhaseOpResult = StateTransitionResult & StateSettled;

/** One thing a write was asked for and left alone. */
type StateSkippedRow = { field: string; reason: string; continuation?: string };

type ApplyStateWriteIntentOptions = Pick<
  ReadModifyWriteOptions,
  'authoritativeFm' | 'divergedFields' | 'preWriteState' | 'onWriteFailure' | 'atomicWrite' | 'onWritten'
>;

/**
 * Where each option of `readModifyWriteStateMd` lives on the executor: on the
 * intent's transaction, or in the executor's own options. The type makes a new
 * option a compile error here until it has a home.
 */
const STATE_WRITE_OPTION_HOMES = Object.freeze({
  resync: 'intent',
  deriveProgressKeys: 'intent',
  explicitProgressField: 'intent',
  explicitPercentRefresh: 'intent',
  namedPercent: 'intent',
  authoritativeFm: 'executor',
  divergedFields: 'executor',
  preWriteState: 'executor',
  onWriteFailure: 'executor',
  atomicWrite: 'executor',
  onWritten: 'executor',
} satisfies Record<keyof ReadModifyWriteOptions, 'intent' | 'executor'>);

/** Frontmatter keys every write restamps: never part of a caller's prior. */
const STATE_PRIOR_PROVENANCE_KEYS: readonly string[] = Object.freeze([...STATE_UPDATED_PROVENANCE_EXCLUSION, 'state_head']);

function isSectionAssertion(a: { field: string; target?: string; value?: string }): boolean {
  // A value taken from a field write is that of a field line, whatever its name.
  return a.target === 'section' || (a.field === 'Current Position' && a.value === undefined);
}

/** The body value of one declared target; null when the body does not carry it. */
function readDeclaredBodyTarget(body: string, name: string, section: boolean): string | null {
  const value = readStateTarget({}, body, name, section ? new Set([name]) : NO_SECTION_TARGETS);
  return value === null ? null : value.trim();
}

/** A declared section as `body` holds it: the one resolver's span, trimmed. Null when there is none. */
function readStateSectionText(body: string, target: StateSectionTarget): string | null {
  const span = resolveStateSection(body, target);
  return span === null ? null : body.slice(span.bodyStart, span.end).trim();
}

/** One assertion's target on one document side: its declared section, else the name (`readStateTarget`). */
function readAssertedTarget(
  fm: Record<string, unknown>,
  body: string,
  a: stateTransitionMod.StateFieldAssertion,
  sessionScope = false,
): string | null {
  if (a.section !== undefined) {
    const section = readStateSectionText(body, a.section);
    return a.within && section !== null ? stateExtractField(maskClosedFences(section), a.field) : section;
  }
  if (a.target === 'frontmatter') {
    const value = resolveFrontmatterPath(fm, a.field);
    return value === STATE_FIELD_ABSENT ? null : stateScalarString(value);
  }
  const writerLine = (): string | null => stateWriterLineValue(body, a.field, sessionScope);
  // The field reader takes no empty value, so one is read from the line the writer takes.
  if (a.line === 'writer' || (a.value !== undefined && a.value.trim() === '' && (!isProgressField(a.field) || stateReadsLineForm(body, a.field)))) {
    const line = writerLine();
    if (line !== null) return line;
  }
  const read = readStateTarget(fm, body, a.field, isSectionAssertion(a) ? new Set([a.field]) : NO_SECTION_TARGETS, sessionScope);
  // #7459: the writer takes line forms the reader does not (`**Plan**:`). Where no
  // frontmatter key is derived from the field, the writer's own line decides.
  // `Progress` feeds the progress block, so its line must be one the reader reads.
  return read === null && sessionScope && frontmatterKeyForBodyField(a.field) === null && !isProgressField(a.field)
    ? writerLine() : read;
}

/** `stateTargetChanged` for one assertion, by the same reading of its target. */
function assertedTargetChanged(
  pre: { fm: Record<string, unknown>; body: string },
  post: { fm: Record<string, unknown>; body: string },
  a: stateTransitionMod.StateFieldAssertion,
  sessionScope = false,
): boolean {
  if (a.section !== undefined) return readStateSectionText(pre.body, a.section) !== readStateSectionText(post.body, a.section);
  return stateTargetChanged(
    pre.fm, pre.body, post.fm, post.body, a.field, isSectionAssertion(a) ? new Set([a.field]) : NO_SECTION_TARGETS, sessionScope,
  );
}

/** `readDeclaredBodyTarget` for one assertion. */
function readAssertedBodyTarget(body: string, a: stateTransitionMod.StateFieldAssertion): string | null {
  return a.section !== undefined
    ? readStateSectionText(body, a.section)
    : readDeclaredBodyTarget(body, a.field, isSectionAssertion(a));
}

/**
 * ADR-4629 §8.6: the expected prior, built from the text the caller read. A
 * caller that only appends to a section drops that section's `bodyDeltas` entry.
 */
function captureStateWritePrior(
  content: string,
  statePath: string,
  assertions: ReadonlyArray<stateTransitionMod.StateFieldAssertion>,
): { snapshot: Record<string, unknown>; bodyDeltas: Record<string, stateTransitionMod.StateBodyDelta> } {
  const read = normalizeContent(statePath, content, { prior: content }).content;
  const body = stripFrontmatter(read);
  return {
    snapshot: extractFrontmatter(read, statePath),
    bodyDeltas: Object.fromEntries(assertions.map(
      (a) => [a.field, { pre: readAssertedBodyTarget(body, a), post: null }],
    )),
  };
}

/** Same frontmatter value, whatever the scalar's spelling (`2` and `"2"`). */
function sameStateValue(a: unknown, b: unknown): boolean {
  if (a === STATE_FIELD_ABSENT || b === STATE_FIELD_ABSENT) return a === b;
  const aNested = typeof a === 'object' && a !== null;
  const bNested = typeof b === 'object' && b !== null;
  if (!aNested && !bNested) return stateScalarString(a).trim() === stateScalarString(b).trim();
  if (!aNested || !bNested || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => sameStateValue(resolveFrontmatterPath(left, key), resolveFrontmatterPath(right, key)));
}

/**
 * ADR-4629 §8.6: the file against the caller's prior, inside the declared scope
 * only. `derive` is what sync makes of a frontmatter key from the body on disk.
 */
function findStatePriorConflicts(
  intent: StateWriteIntent,
  fm: Record<string, unknown>,
  body: string,
  derive: (key: string) => unknown,
): StateWriteConflict[] {
  const priors = intent.bodyDeltas ?? {};
  const conflicts = new Map<string, StateWriteConflict>();
  const rendered = (v: unknown): string | null => (v === STATE_FIELD_ABSENT ? null : stateScalarString(v));
  const compareFrontmatter = (name: string): void => {
    const expected = resolveFrontmatterPath(intent.snapshot, name);
    const actual = resolveFrontmatterPath(fm, name);
    if (!sameStateValue(expected, actual)) {
      conflicts.set(name, { target: 'field', name, expected: rendered(expected), actual: rendered(actual) });
    }
  };
  for (const a of intent.assertions) {
    // The caller claims no earlier value.
    if (a.prior === 'none') continue;
    const section = isSectionAssertion(a);
    const prior = Object.prototype.hasOwnProperty.call(priors, a.field) ? priors[a.field] : undefined;
    // A section with no prior is judged after the change: an append replaces nothing.
    if (section && prior === undefined) continue;
    const expected = prior?.pre?.trim() ?? null;
    const actual = readAssertedBodyTarget(body, a);
    if (expected !== actual) {
      conflicts.set(a.field, { target: section ? 'section' : 'field', name: a.field, expected, actual });
    } else if (!section) {
      compareFrontmatter(a.field);
    }
    // The frontmatter twin of a body field (`Stopped at` / `stopped_at`): a writer may set only that.
    const twin = section ? null : stateTransitionMod.frontmatterKeyForBodyField(a.field);
    if (twin === null) continue;
    // Another writer's sync may add a twin the caller did not see, from the body
    // value the caller did see. Nothing else about a twin is excused.
    const onDisk = resolveFrontmatterPath(fm, twin);
    if (expected !== null && expected === actual && onDisk !== STATE_FIELD_ABSENT
      && resolveFrontmatterPath(intent.snapshot, twin) === STATE_FIELD_ABSENT
      && sameStateValue(derive(twin), onDisk)) continue;
    compareFrontmatter(twin);
  }
  // A broad write compares every key, one a sync added included: the refused
  // caller reads again and writes on the second try.
  if (intent.scope === 'broad') {
    for (const key of new Set([...Object.keys(intent.snapshot), ...Object.keys(fm)])) {
      if (!STATE_PRIOR_PROVENANCE_KEYS.includes(key) && !conflicts.has(key)) compareFrontmatter(key);
    }
  }
  return [...conflicts.values()];
}

/** The id the caller's reference names, else the reference as given. */
function stateSubjectPhase(ref: string, read: StatePhaseReadContext): string {
  return statePhaseId(ref, read, ref.trim()) ?? ref.trim();
}

const STATE_POINTER_FRONTMATTER_KEYS = Object.freeze(['current_phase', 'current_phase_name', 'current_plan']);

/**
 * Every value that says where the pointer is. `Status` and `Last activity` are not
 * among them. An empty value names nothing, as an absent one does.
 */
function statePointerValues(fm: Record<string, unknown>, body: string): Array<string | null> {
  const visible = maskClosedFences(body);
  const position = sliceCurrentPositionSection(visible) ?? '';
  return [
    ...['Phase', 'Plan'].map((label) => stateFieldValue(fm, position, null, label).value),
    ...['Current Phase', 'Current Phase Name', 'Current Plan'].map((label) => stateFieldValue(fm, visible, null, label).value),
    ...STATE_POINTER_FRONTMATTER_KEYS.map((key) => {
      const value = resolveFrontmatterPath(fm, key);
      return value === STATE_FIELD_ABSENT ? null : stateScalarString(value);
    }),
  ].map((value) => (value === null ? null : String(value).trim() || null));
}

function declaresStatePointer(names: ReadonlyArray<string>): boolean {
  const targets = new Set(stateTransitionMod.STATE_POINTER_TARGETS.map((t) => t.toLowerCase()));
  return names.some((name) => targets.has(name.toLowerCase()));
}

/**
 * ADR-4629 §8.6, measured: the changes moved a pointer value, or are a pointer
 * write by their kind. A phase subject must be the phase the pointer named
 * before and names after; a milestone subject must have declared a pointer
 * target. An entering write is judged by `stateSubjectLanded`, a leaving one
 * by `findStateSubjectMismatch`.
 */
function findStatePointerMoveMismatch(
  intent: StateWriteIntent,
  pre: { fm: Record<string, unknown>; body: string },
  changed: { fm: Record<string, unknown>; body: string },
  written: { fm: Record<string, unknown>; body: string },
  authoritativeKeys: ReadonlyArray<string>,
  pointerKind: boolean,
  read: StatePhaseReadContext,
): StateSubjectMismatch | null {
  const subject = intent.subject;
  if (subject === undefined || intent.pointerMove !== undefined) return null;
  const before = statePointerValues(pre.fm, pre.body);
  const moved = pointerKind
    || statePointerValues(changed.fm, changed.body).some((value, i) => value !== before[i])
    || authoritativeKeys.some((key) => STATE_POINTER_FRONTMATTER_KEYS.includes(key)
      && !sameStateValue(resolveFrontmatterPath(pre.fm, key), resolveFrontmatterPath(written.fm, key)));
  if (!moved) return null;
  const ref = subject.kind === 'phase' ? stateSubjectPhase(subject.ref, read) : '';
  const pointers = [pre, written].flatMap((side) => statePointerPhases(side.fm, side.body, read, ref).all);
  if (subject.kind === 'milestone') {
    const named = intent.assertions.map((a) => a.field);
    // #7459: `statePointerValues` reads the `Plan` line, so a field command that
    // names it names the pointer; the body check holds it to its named lines.
    if (declaresStatePointer(named)
      || (intent.expected === 'transition' && named.some((name) => name.toLowerCase() === 'plan'))) return null;
    return { subject: subject.ref, pointer: pointers[0] ?? null };
  }
  const other = pointers.find((pointer) => !sameStatePhase(pointer, ref, read));
  return other === undefined ? null : { subject: subject.ref, pointer: other };
}

/** What the transition changes say about the pointer: a write by kind, and the phases they name. */
function stateTransitionPointers(changes: ReadonlyArray<StateDeclaredChange>): { write: boolean; phases: string[] } {
  const rows = changes.flatMap((change) => {
    if (change.op === 'advance-plan') return [stateTransitionMod.stateTransitionPointer({ kind: 'advancePlan' })];
    // A phase operation is a pointer write by kind and names its phase, like its transition.
    if (isStatePhaseChange(change)) return [{ write: change.op !== 'planned-phase', phase: change.phase }];
    return change.op === 'transition' ? [stateTransitionMod.stateTransitionPointer(change.transition)] : [];
  });
  return { write: rows.some((row) => row.write), phases: rows.flatMap((row) => row.phase ?? []) };
}

/** The names a list of declared changes writes to. */
function declaredChangeTargets(changes: ReadonlyArray<StateDeclaredChange>): string[] {
  return changes.flatMap((change) => {
    if (change.op === 'set-field') return [change.field];
    if (change.op === 'set-session-fields') return ['Session'];
    if (change.op === 'refresh-progress-line') return ['Progress'];
    if (change.op === 'clear-paused-status') return ['status'];
    if (change.op === 'advance-plan') return ['Current Plan'];
    if (isStatePhaseChange(change)) return ['Current Position'];
    if (change.op === 'append-entry' || change.op === 'remove-entries' || change.op === 'insert-table-row') {
      return [stateSectionName(change.target)];
    }
    if (change.op !== 'transition') return [change.section];
    if (change.transition.kind === 'update') return [change.transition.field];
    return change.transition.kind === 'patch' ? Object.keys(change.transition.patches) : [];
  });
}

/**
 * ADR-4629 §8.6, before the changes: a transition that names a phase names the
 * subject. A pointer write, and a `leave`, need the subject to be the phase every
 * pointer spelling names. A `leave` also needs a pointer to leave. A milestone
 * subject must have declared a pointer target before a pointer write. `pointer`
 * is the phase that is not the subject, wherever it was named.
 */
function findStateSubjectMismatch(
  intent: StateWriteIntent,
  changeTargets: ReadonlyArray<string>,
  transitions: { write: boolean; phases: ReadonlyArray<string> },
  fm: Record<string, unknown>,
  body: string,
  read: StatePhaseReadContext,
): StateSubjectMismatch | null {
  const subject = intent.subject;
  if (subject === undefined) return null;
  if (subject.kind === 'milestone') {
    // A transition that names a phase needs a phase subject, whatever is declared.
    const [phase] = transitions.phases;
    if (phase !== undefined) return { subject: subject.ref, pointer: stateSubjectPhase(phase, read) };
    if (!transitions.write || intent.pointerMove !== undefined
      || declaresStatePointer(intent.assertions.map((a) => a.field))) return null;
    return { subject: subject.ref, pointer: statePointerPhases(fm, body, read).all[0] ?? null };
  }
  const ref = stateSubjectPhase(subject.ref, read);
  const differs = (pointer: string): boolean => !sameStatePhase(pointer, ref, read);
  const named = transitions.phases.map((phase) => stateSubjectPhase(phase, read)).find(differs);
  if (named !== undefined) return { subject: subject.ref, pointer: named };
  if (intent.pointerMove === 'enter') return null;
  const leaving = intent.pointerMove === 'leave';
  if (!leaving && !transitions.write && !declaresStatePointer([...intent.assertions.map((a) => a.field), ...changeTargets])) {
    return null;
  }
  const pointers = statePointerPhases(fm, body, read, ref).all;
  const other = pointers.find(differs);
  if (other !== undefined) return { subject: subject.ref, pointer: other };
  return leaving && pointers.length === 0 ? { subject: subject.ref, pointer: null } : null;
}

interface StateAddedLine {
  readonly line: string;
  /** The list entry the line starts or continues, or null outside a list. */
  readonly entry: string | null;
  readonly startsEntry: boolean;
  /** Indented under the line that starts its entry. */
  readonly nested: boolean;
}

/** A phase label of any phase: `Phase` before a word that holds a digit. */
const STATE_ANY_PHASE_LABEL_RE = /(?<![A-Za-z0-9])Phase [A-Za-z0-9_-]*\d/;

/**
 * What makes two lines the same line across a write: it drops blanks at a line
 * end, and the sync draws the bar and percent of a `Progress` line, an empty one
 * included.
 */
function stateLineIdentity(line: string): string {
  // The span the sync's redraw replaces (`stateReplaceProgressPercent`).
  const found = /^[ \t]*(\*\*Progress:\*\*|Progress:)/i.test(line) ? findProgressPercent(line) : null;
  const drawn = found === null
    ? line.replace(/\[[█░]+\] /, '')
    : `${line.slice(0, found.start)}${line.slice(found.end)}`;
  return drawn.trimEnd();
}

/**
 * The lines `post` adds to `pre`. A list item no deeper than the entry it follows
 * starts an entry; a deeper one is part of that entry.
 */
function addedStateLines(pre: string, post: string): StateAddedLine[] {
  // How often each line stands in `pre` and has no partner in `post` yet.
  const remaining = new Map<string, number>();
  for (const line of pre.split('\n').map(stateLineIdentity)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const added: StateAddedLine[] = [];
  let entry: string | null = null;
  let entryIndent = 0;
  let afterBlank = false;
  for (const line of post.split('\n')) {
    const identity = stateLineIdentity(line);
    const count = remaining.get(identity) ?? 0;
    if (count > 0) remaining.set(identity, count - 1);
    if (line.trim() === '') {
      afterBlank = true;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const item = /^\s*(?:[-*+]|\d+[.)])\s/.test(line);
    const startsEntry = item && (entry === null || indent <= entryIndent);
    if (startsEntry) {
      entry = line;
      entryIndent = indent;
    } else if (/^ {0,3}#{1,6}\s/.test(line) || (!item && afterBlank && indent <= entryIndent)) {
      entry = null;
    }
    afterBlank = false;
    if (count === 0) added.push({ line, entry, startsEntry, nested: entry !== null && indent > entryIndent });
  }
  return added;
}

/** True when the written document carries the subject everywhere the intent says it must. */
function stateSubjectLanded(
  intent: StateWriteIntent,
  preFm: Record<string, unknown>,
  preBody: string,
  postFm: Record<string, unknown>,
  postBody: string,
  read: StatePhaseReadContext,
  // The lines the caller declared; an added one is judged by the line that speaks for it.
  declared: ReadonlyArray<{ readonly lines: ReadonlyArray<string>; readonly by: string }> = [],
): boolean {
  const subject = intent.subject;
  if (subject === undefined) return true;
  const speaker = new Map(declared.flatMap(({ lines, by }) => lines.map((line) => [line.trim(), by] as const)));
  const label = stateTransitionMod.stateSubjectLabel(subject);
  // `Phase 3` is not carried by `Phase 30` or `Phase 3.1`.
  const carries = label === null
    ? null
    : new RegExp(`(?<![A-Za-z0-9])${escapeRegex(label)}(?![A-Za-z0-9]|[.-][A-Za-z0-9])`);
  // For a phase, the line's first phase label is the one that counts.
  const counts = (line: string): boolean => {
    const own = carries?.exec(line);
    if (!own) return false;
    const first = subject.kind === 'phase' ? STATE_ANY_PHASE_LABEL_RE.exec(line) : null;
    return first === null || own.index <= first.index;
  };
  for (const a of intent.assertions) {
    if (a.labelled !== true) continue;
    const added = addedStateLines(
      readAssertedTarget(preFm, preBody, a) ?? '',
      readAssertedTarget(postFm, postBody, a) ?? '',
    ).map((row) => {
      const by = speaker.get(row.line.trim());
      return by === undefined ? row : { ...row, entry: by, nested: false };
    });
    if (added.length === 0 && a.requirement !== 'required') continue;
    // What is added must name the subject, itself or through the entry it stands under.
    if (!added.some(({ line, entry }) => counts(line) || (entry !== null && counts(entry)))) return false;
    // Every line of a list entry, new or old, needs that entry's label. A line
    // that is not indented under the entry may also carry its own.
    if (added.some(({ line, entry, nested }) => entry !== null && !counts(entry) && (nested || !counts(line)))) {
      return false;
    }
    // A line outside a list has no entry to speak for it.
    if (subject.kind === 'phase' && added.some(({ line, entry }) => (
      entry === null && STATE_ANY_PHASE_LABEL_RE.test(line) && !counts(line)
    ))) return false;
  }
  if (intent.pointerMove === undefined || subject.kind !== 'phase') return true;
  // Every spelling of the phase number the document has must name the entered
  // phase; after a `leave` they must all name one and the same phase.
  const ref = stateSubjectPhase(subject.ref, read);
  const spellings = statePointerPhases(postFm, postBody, read, ref).all;
  const others = intent.pointerMove === 'enter' ? [ref] : spellings;
  return spellings.length > 0 && spellings.every((spelling) => others.every((other) => sameStatePhase(spelling, other, read)));
}

/** The operations that find their section by the one resolver. */
const STATE_SECTION_OPS: ReadonlyArray<string> = Object.freeze(
  ['append-entry', 'remove-entries', 'insert-table-row', 'set-session-fields'],
);

/** True when the parts of a section operation other than its strings are well formed. */
function isStateSectionOp(op: string, record: Record<string, unknown>): boolean {
  const optional = (key: string, type: 'string' | 'boolean'): boolean =>
    record[key] === undefined || record[key] === null || typeof record[key] === type;
  const texts = (key: string): boolean =>
    Array.isArray(record[key]) && (record[key] as unknown[]).every((item) => typeof item === 'string');
  if (op === 'set-session-fields') return optional('stoppedAt', 'string') && optional('resumeFile', 'string');
  if (!isStateSectionTarget(record['target']) || !optional('create', 'boolean')) return false;
  if (op === 'insert-table-row') return texts('columns') && texts('cells') && optional('title', 'string');
  return record['ifPresent'] === undefined || record['ifPresent'] === 'skip';
}

/** Validate a declared change list before anything is locked or read. */
function assertStateDeclaredChanges(changes: ReadonlyArray<StateDeclaredChange>): void {
  const strings: Record<string, readonly string[]> = {
    'set-field': ['field', 'value'],
    'append-to-section': ['section', 'entry'],
    'set-section': ['section', 'content'],
    transition: [],
    'append-entry': ['entry'],
    'remove-entries': ['containing'],
    'insert-table-row': [],
    'set-session-fields': ['now'],
    'refresh-progress-line': [],
    'clear-paused-status': [],
    'advance-plan': [],
    'begin-phase': ['phase'],
    'planned-phase': ['phase'],
    'complete-phase': ['phase'],
  };
  for (const change of changes) {
    const record = (typeof change === 'object' && change !== null ? change : {}) as unknown as Record<string, unknown>;
    const op = String(record['op']);
    // An unknown `transition.kind` is refused by `transitionCore`'s own dispatch.
    const known = Object.prototype.hasOwnProperty.call(strings, op)
      && strings[op].every((key) => typeof record[key] === 'string')
      && (op !== 'transition' || (typeof record['transition'] === 'object' && record['transition'] !== null))
      && (op !== 'append-to-section' || record['ifMissing'] === undefined || record['ifMissing'] === 'create')
      && (!STATE_SECTION_OPS.includes(op) || isStateSectionOp(op, record));
    if (!known) {
      const err = new Error(
        `applyStateWriteIntent: invalid declared change ${JSON.stringify(change)} (ADR-4629 §8.6).`,
      ) as Error & { code: string };
      err.code = 'STATE_WRITE_INTENT_CHANGE_INVALID';
      throw err;
    }
  }
}

/** Replace one section's body with `edit(body)`; content is unchanged when there is no such section. */
function editStateSection(content: string, statePath: string, name: string, edit: (body: string) => string): string {
  const { body } = stateTransitionMod.beginFrontmatterReassembly(content, statePath);
  const section = collectSection(body, (h: HeadingToken) => h.text === name);
  if (section === null) return content;
  let head = body.slice(0, section.bodyStart);
  if (!head.endsWith('\n')) head += '\n';
  const rest = body.slice(section.bodyEnd);
  const separator = rest === '' || rest.startsWith('\n') || rest.startsWith('\r') ? '' : '\n';
  return content.slice(0, content.length - body.length) + head + edit(section.body) + separator + rest;
}

/** The list whose entries a section of this name holds, by the rule for its heading. */
function stateEntryKindFor(name: string): StateEntryKind | undefined {
  const kinds: readonly StateEntryKind[] = ['decisions', 'blockers'];
  return kinds.find((kind) => isStateEntryHeading(kind, { level: 2, text: name, line: 1, offset: 0 }));
}

/**
 * Append one entry as `add-decision` / `add-blocker` do: the first entry replaces
 * the placeholder, and `ifMissing: 'create'` adds a missing section at the end.
 */
function appendToStateSection(
  content: string,
  statePath: string,
  change: { readonly section: string; readonly entry: string; readonly ifMissing?: 'create' },
): string {
  const kind = stateEntryKindFor(change.section);
  let appended: string | null;
  if (kind) {
    const result = appendStateEntry(content, { op: 'append-entry', target: { kind }, entry: change.entry });
    appended = result.entry === undefined ? null : result.content;
  } else {
    const edited = editStateSection(content, statePath, change.section, (body) => {
      const kept = stripPlaceholderLines(body).trim();
      return kept ? `${kept}\n${change.entry}` : change.entry;
    });
    appended = edited === content ? null : edited;
  }
  if (appended !== null) return appended;
  if (change.ifMissing !== 'create') return content;
  const level = kind === 'blockers' ? '###' : '##';
  return scaffoldStateListSection(content, `${level} ${change.section}`, change.entry);
}

/** What the changes did: the text, and what each one reports. */
interface StateAppliedChanges {
  content: string;
  updated: string[];
  data?: Record<string, unknown>;
  skipped: StateSkippedRow[];
  /** The lines the caller declared, each list with the line that speaks for it. */
  declared: Array<{ lines: string[]; by: string }>;
  /** The sections whose addition no reader sees. */
  unreadable: string[];
  settled?: StateSettled;
}

/** One section operation on `content`. */
function runStateSectionOp(
  content: string,
  change: StateSectionOperation | Extract<StateDeclaredChange, { op: 'set-session-fields' }>,
): StateSectionOperationResult {
  if (change.op === 'append-entry') return appendStateEntry(content, change);
  if (change.op === 'remove-entries') return removeStateEntries(content, change);
  if (change.op === 'insert-table-row') return insertStateTableRow(content, change);
  return setStateSessionFields(content, change);
}

/** Draw `percent` on the first Progress line outside a closed fence. Null when there is none. */
function redrawProgressLine(content: string, percent: number): string | null {
  const body = stripFrontmatter(content);
  const at = stateTransitionMod.stateProgressLineAt(maskClosedFences(body));
  if (at === null) return null;
  const start = body.lastIndexOf('\n', at) + 1;
  const newline = body.indexOf('\n', at);
  const end = newline === -1 ? body.length : newline;
  const line = stateReplaceProgressPercent(body.slice(start, end), percent);
  return line === null ? null : content.slice(0, content.length - body.length) + body.slice(0, start) + line + body.slice(end);
}

/** The result of one operation worked out under the lock. */
interface StateLockedOperationResult {
  readonly content: string;
  readonly data: Record<string, unknown>;
}

/**
 * #7459: `state update-progress` on the locked text. The scan cache is cleared
 * first, so the gates and the percent count the disk as it is now.
 */
function refreshProgressLine(content: string, statePath: string, ctx: ProjectContext): StateLockedOperationResult {
  _diskScanCache.clear();
  const phasesDir = planningPaths(ctx).phases;
  // #3185: the one owner of which phase directories are the current milestone's.
  const { value: phaseDirs, scope } = listMilestonePhaseDirs(phasesDir, {
    ctx,
    phaseIdConvention: ctx.projectRoot ? resolvePhaseIdConvention(ctx) : null,
  });
  // #3217: counts from a scope that is not complete are no answer.
  if (scope !== SCOPE.COMPLETE) return { content, data: { declined: 'scope', scope } };
  // #3233: with no plans there is nothing to measure; 0 of 0 would draw over the shipped record.
  const plans = phaseDirs.reduce((sum, dir) => sum + scanPhasePlans(path.join(phasesDir, dir)).planCount, 0);
  if (plans === 0) return { content, data: { declined: 'no plans' } };
  const preview = computeUpdateProgressPreview(content, statePath, ctx);
  if (preview.withheld) return { content, data: { declined: 'withheld', reason: preview.reason } };
  const next = redrawProgressLine(content, preview.percent);
  if (next === null) return { content, data: { declined: 'no line', preview } };
  return {
    content: next,
    data: { preview, expected: { Progress: stateExtractField(maskClosedFences(stripFrontmatter(next)), 'Progress') ?? '' } },
  };
}

/** #6796: whether a legacy `status: paused` in `content` can be repaired, and to what. */
function planPausedStatusRepair(content: string): { before: string | null; after?: string; reason?: string } {
  const fm = extractFrontmatter(content) as Record<string, unknown>;
  const before = typeof fm['status'] === 'string' ? fm['status'] : null;
  if (before === null || before.trim().toLowerCase() !== 'paused') return { before, reason: 'status is not paused' };
  const visible = readableBoldLabels(maskFencedLines(stripFrontmatter(content)));
  if (fm['paused_at'] || stateExtractField(visible, 'Paused At') !== null) {
    return { before, reason: 'a Paused At line still claims the pause' };
  }
  const bodyStatus = stateExtractField(visible, 'Status');
  const after = bodyStatus === null ? null : normalizeStateStatus(bodyStatus, null);
  const lifecycle: readonly string[] = stateMdSchemaMod.STATUS_LIFECYCLE_ENUM;
  if (after === null || after === 'paused' || after === 'unknown' || !lifecycle.includes(after)) {
    return { before, reason: 'the body Status line does not name a non-paused status' };
  }
  return { before, after };
}

function clearPausedStatus(content: string, statePath: string): StateLockedOperationResult {
  const plan = planPausedStatusRepair(content);
  if (plan.after === undefined) return { content, data: { ...plan } };
  const { existingFm, body, reassemble } = stateTransitionMod.beginFrontmatterReassembly(content, statePath);
  existingFm['status'] = plan.after;
  return { content: reassemble(body), data: { ...plan, expected: { status: plan.after } } };
}

/**
 * #7459: the assertions of an `expected: 'transition'` intent, with the values
 * the change wrote. A field it did not write is dropped, unless the file holds
 * the field and a fence that is never closed hides it from the writer.
 */
function resolveExpectedAssertions(
  assertions: ReadonlyArray<stateTransitionMod.StateFieldAssertion>,
  change: StateDeclaredChange,
  data: Record<string, unknown>,
  preBody: string,
  changedBody: string,
): stateTransitionMod.StateFieldAssertion[] {
  // #7460: `advance-plan` reports each line it wrote. A line the field reader reads has to
  // hold its value afterwards; another line of the same field is held by the line check.
  if (change.op === 'advance-plan') {
    const places = (data['places'] ?? []) as Array<{ field: string; value: string }>;
    return assertions.flatMap((a) => {
      const read = readAssertedTarget({}, changedBody, a, true)?.trim();
      return places.filter((p) => p.field.toLowerCase() === a.field.toLowerCase()).map(({ value }) => ({
        ...a, value, place: true as const, requirement: value.trim() === read ? 'required' as const : 'best-effort' as const,
      }));
    });
  }
  const written = new Map<string, string>();
  let requested: Record<string, string> = {};
  if (change.op === 'transition' && change.transition.kind === 'patch') {
    requested = change.transition.patches;
    const values = data['written'] as Record<string, string>;
    for (const field of data['updated'] as string[]) written.set(field.toLowerCase(), String(values[field]));
  } else if (change.op === 'transition' && change.transition.kind === 'update') {
    const { field, value } = change.transition;
    requested = { [field]: value };
    if (data['updated'] === true) written.set(field.toLowerCase(), (data['written'] as string | undefined) ?? value);
  } else {
    for (const [field, value] of Object.entries((data['expected'] ?? {}) as Record<string, string>)) {
      written.set(field.toLowerCase(), value);
    }
  }
  const unclosed = markdownFencedBlocks(preBody.split('\n'), {}).some((block) => block.closeLineIdx === -1);
  return assertions.flatMap((a) => {
    const value = written.get(a.field.toLowerCase());
    if (value !== undefined) {
      if (data['wroteFrontmatter'] !== true) {
        // A named `Progress` may be recounted over. Where the reader does not read
        // the line the writer wrote, nothing counts it, so it has to land.
        const unread = change.op === 'transition' && isProgressField(a.field)
          && !stateReadsLineForm(changedBody, a.field);
        return [{ ...a, value, ...(unread ? { requirement: 'required' as const } : {}) }];
      }
      // The sync keeps the earlier value over an empty one, and the command says so.
      const empty = value.trim() === '';
      return [{ ...a, value, target: 'frontmatter' as const, ...(empty ? { requirement: 'best-effort' as const } : {}) }];
    }
    const asked = Object.prototype.hasOwnProperty.call(requested, a.field) ? requested[a.field] : undefined;
    return unclosed && asked !== undefined && stateExtractField(preBody, a.field) !== null
      ? [{ ...a, requirement: 'required' as const, value: asked }]
      : [];
  });
}

/** An `expected: 'transition'` intent takes its values from exactly one change that reports them. */
function assertExpectedChange(changes: ReadonlyArray<StateDeclaredChange> | ((content: string) => string)): void {
  const [change, ...rest] = typeof changes === 'function' ? [] : changes;
  const reports = change !== undefined && rest.length === 0 && (change.op === 'refresh-progress-line'
    || change.op === 'clear-paused-status' || change.op === 'advance-plan'
    || (change.op === 'transition' && (change.transition.kind === 'patch' || change.transition.kind === 'update')));
  if (reports) return;
  const err = new Error(
    'applyStateWriteIntent: expected "transition" needs one patch, update, refresh-progress-line, ' +
    'clear-paused-status or advance-plan change (ADR-4629 §8.6).',
  ) as Error & { code: string };
  err.code = 'STATE_WRITE_INTENT_CHANGE_INVALID';
  throw err;
}

/** Apply declared changes in order. A missing field or section leaves the content as it is. */
function applyStateDeclaredChanges(
  content: string,
  statePath: string,
  changes: ReadonlyArray<StateDeclaredChange>,
  ctx: ProjectContext,
): StateAppliedChanges {
  let next = content;
  const updated: string[] = [];
  let data: Record<string, unknown> | undefined;
  const skipped: StateSkippedRow[] = [];
  const declared: StateAppliedChanges['declared'] = [];
  const unreadable: string[] = [];
  let settled: StateSettled | undefined;
  const deps: StateTransitionDeps = { clock: realClock, sourcePath: statePath };
  for (const change of changes) {
    if (isStatePhaseChange(change)) {
      let result: StatePhaseOpResult;
      if (change.op === 'begin-phase') result = beginPhaseUnderLock(next, statePath, change, ctx);
      else if (change.op === 'planned-phase') result = plannedPhaseUnderLock(next, statePath, change, ctx);
      else result = completePhaseUnderLock(next, statePath, change, ctx);
      next = result.content;
      data = { ...data, ...result.data };
      settled = result;
    } else if (change.op === 'append-entry' || change.op === 'remove-entries'
      || change.op === 'insert-table-row' || change.op === 'set-session-fields') {
      const result = runStateSectionOp(next, change);
      next = result.content;
      skipped.push(...result.skipped);
      data = { ...data, ...result.data };
      if (result.entry !== undefined) declared.push(result.entry);
      if (result.unreadable === true && change.op !== 'set-session-fields') unreadable.push(stateSectionName(change.target));
    } else if (change.op === 'refresh-progress-line' || change.op === 'clear-paused-status') {
      const result = change.op === 'refresh-progress-line'
        ? refreshProgressLine(next, statePath, ctx)
        : clearPausedStatus(next, statePath);
      next = result.content;
      data = { ...data, ...result.data };
    } else if (change.op === 'advance-plan') {
      const result = advancePlanUnderLock(next, statePath, ctx);
      next = result.content;
      updated.push(...result.updated);
      data = { ...data, ...result.data };
    } else if (change.op === 'set-field') {
      next = transitionCore(next, { kind: 'update', field: change.field, value: change.value }, deps).content;
    } else if (change.op === 'append-to-section') {
      next = appendToStateSection(next, statePath, change);
    } else if (change.op === 'set-section') {
      next = editStateSection(next, statePath, change.section, () => change.content.trim());
    } else {
      const result = transitionCore(next, change.transition, { ...deps, ...change.deps });
      next = result.content;
      updated.push(...result.updated);
      if (result.data !== undefined) data = { ...data, ...result.data };
    }
  }
  return {
    content: next, updated, skipped, declared, unreadable,
    ...(data !== undefined ? { data } : {}), ...(settled !== undefined ? { settled } : {}),
  };
}

/** A section replaced without a prior is a caller error: it would overwrite text the caller never stated it read. */
function assertReplacedSectionsHavePrior(
  intent: StateWriteIntent,
  changes: ReadonlyArray<StateDeclaredChange>,
  preBody: string,
  postBody: string,
): void {
  const priors = intent.bodyDeltas ?? {};
  const lines = (text: string): string[] => text.split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
  // The section operations add or remove entries of their own; none replaces a section.
  const entriesOnly = changes.every((c) => STATE_SECTION_OPS.includes(c.op));
  // A phase operation reads under the lock, so it may replace a section it claims no earlier value of.
  const underLock = changes.length > 0 && changes.every(isStatePhaseChange);
  for (const a of intent.assertions) {
    if (!isSectionAssertion(a) || Object.prototype.hasOwnProperty.call(priors, a.field)) continue;
    if (a.section !== undefined && entriesOnly) continue;
    if (a.prior === 'none' && underLock) continue;
    const before = readAssertedBodyTarget(preBody, a);
    const after = readAssertedBodyTarget(postBody, a);
    const kind = stateEntryKindFor(a.field);
    const names = (section: string): boolean => section === a.field || (kind !== undefined && stateEntryKindFor(section) === kind);
    const ops = changes.flatMap((c) => ((c.op === 'append-to-section' || c.op === 'set-section') && names(c.section) ? [c.op] : []));
    let appended = before === null || before === '';
    if (!appended && after !== null) {
      // An append may replace the placeholders that `stripPlaceholderLines` removes.
      const appendsOnly = ops.length > 0 && ops.every((op) => op === 'append-to-section');
      const had = appendsOnly ? stripPlaceholderLines(before ?? '') : before ?? '';
      // Every line that was there is still there, in order, once the added ones are set aside.
      const written = lines(after);
      let at = 0;
      appended = lines(had).every((line) => {
        at = written.indexOf(line, at) + 1;
        return at > 0;
      });
    }
    if (!appended) {
      const err = new Error(
        `applyStateWriteIntent: section ${JSON.stringify(a.field)} is replaced and the intent carries no prior for it ` +
        '(ADR-4629 §8.6; build one with captureStateWritePrior).',
      ) as Error & { code: string };
      err.code = 'STATE_WRITE_INTENT_PRIOR_REQUIRED';
      throw err;
    }
  }
}

interface StateBodyUnit {
  readonly text: string;
  /** Where the unit's heading line starts in the body; 0 for the preamble. */
  readonly offset: number;
  /** Heading level (1-6); 0 for the preamble. */
  readonly level: number;
  readonly region: StateOutOfScopeRegion;
}

/**
 * Split a STATE.md body into leaf units for the §8.3 diff: the preamble before
 * the first heading, then one unit per heading running to the NEXT heading of
 * any level, in document order. Leaf granularity means a declared
 * `## Accumulated Context` scope reaches its `### Decisions` child by heading
 * level (`stateSectionScopeUnits`), while an undeclared sibling section stays a separate unit. Built on
 * the markdown-sectionizer seam (ADR-1372), which is fence-aware, so a `#` line
 * inside a code fence is not a heading. A repeated heading gets an occurrence
 * suffix so neither shadows the other. A heading inside a `created` span is new:
 * it takes no number, so the headings of its name after it keep theirs.
 */
function collectStateBodyUnits(
  body: string,
  created: ReadonlyArray<StateSectionSpan> = [],
): Map<string, StateBodyUnit> {
  const units = new Map<string, StateBodyUnit>();
  const sections = collectSections(body, () => true);
  const preambleEnd = sections.length > 0 ? sections[0].heading.offset : body.length;
  units.set('(preamble)', {
    text: body.slice(0, preambleEnd).trim(), offset: 0, level: 0, region: { region: 'preamble', name: '' },
  });
  const occurrences = new Map<string, number>();
  for (const section of sections) {
    const { heading } = section;
    const base = `${'#'.repeat(heading.level)} ${heading.text}`;
    const isNew = created.some((span) => heading.offset >= span.start && heading.offset < span.end);
    const n = (occurrences.get(base) ?? 0) + 1;
    if (!isNew) occurrences.set(base, n);
    units.set(isNew ? `${base} (new at ${heading.offset})` : n === 1 ? base : `${base} (#${n})`, {
      text: section.body.trim(),
      offset: heading.offset,
      level: heading.level,
      region: { region: 'section', name: heading.text },
    });
  }
  return units;
}

/** The raw frontmatter region (everything before the body), for the unparseable-block case. */
function stateFrontmatterRegion(content: string): string {
  return content.slice(0, content.length - stripFrontmatter(content).length);
}

/**
 * The unit a declared field lives in: the first unit, in document order, where
 * `stateExtractField` resolves it. That mirrors `stateExtractField`'s own
 * first-match reading of the whole body, so a declared `Status` covers the one
 * line the seam treats as `Status`, and not a second `Status:` line elsewhere.
 */
function stateFieldOwnerUnit(units: Map<string, StateBodyUnit>, field: string): string | null {
  for (const [key, unit] of units) {
    // A fenced example line is not the field: the writers skip fences.
    if (stateExtractField(maskFencedLines(unit.text), field) !== null) return key;
  }
  return null;
}

/** Stands for a value while the line a writer picks is looked up. */
const STATE_OWNER_MARK = '\u0000owner\u0000';

/**
 * The unit of the line `stateReplaceField` writes in the whole body: a bold label
 * anywhere comes before a plain one. A caller that claims no earlier value takes
 * its owner from the writer, not from `stateFieldOwnerUnit`.
 */
function stateWriterOwnerUnit(body: string, field: string): string | null {
  const marked = writeOutsideFences(body, (visible) => stateReplaceField(visible, field, STATE_OWNER_MARK));
  if (marked === null) return null;
  for (const [key, unit] of collectStateBodyUnits(marked)) {
    if (unit.text.includes(STATE_OWNER_MARK)) return key;
  }
  return null;
}

/** The line of `text` that `stateReplaceField` would write for `field`, or null. */
function stateFieldLine(text: string, field: string): string | null {
  const marked = writeOutsideFences(text, (visible) => stateReplaceField(visible, field, STATE_OWNER_MARK));
  const at = marked === null ? -1 : marked.indexOf(STATE_OWNER_MARK);
  return at < 0 ? null : text.split('\n')[text.slice(0, at).split('\n').length - 1];
}

type StateBodyLabel = {
  readonly label: string;
  /** The frontmatter keys `readSyncBodyFields` reads from the label; none for any other label. */
  readonly keys: readonly string[];
  /** A reader takes the label from the whole body, beside the section the sync reads it in. */
  readonly readBodyWide?: true;
  /** A command writes the label without masking fences and without first reading a value. */
  readonly unmaskedWriter?: true;
  /** With no session section, `record-session` writes the label anywhere in the body. */
  readonly writtenBodyWide?: true;
  /**
   * The line a command takes, where its pattern is its own and not the field
   * reader's and writer's. `head` is what the file holds above `body`; a line
   * there gives a negative offset.
   */
  readonly lineAt?: (body: string, head: string) => number | null;
};

/** Every label a command or reader takes from the whole body of STATE.md. */
const STATE_BODY_LABELS: ReadonlyArray<StateBodyLabel> = [
  { label: 'Current Phase', keys: ['current_phase'], unmaskedWriter: true },
  { label: 'Current Phase Name', keys: ['current_phase_name'], unmaskedWriter: true },
  { label: 'Phase', keys: ['current_phase', 'current_phase_name'], readBodyWide: true, unmaskedWriter: true },
  { label: 'Current Plan', keys: ['current_plan'], unmaskedWriter: true },
  { label: 'Total Phases', keys: ['progress.total_phases'] },
  { label: 'Total Plans in Phase', keys: ['progress.total_plans'], unmaskedWriter: true },
  { label: 'Status', keys: ['status'], unmaskedWriter: true },
  { label: 'Progress', keys: ['progress.percent'], unmaskedWriter: true },
  { label: 'Last Activity', keys: ['last_activity', 'last_activity_desc'], unmaskedWriter: true },
  { label: 'Last Activity Description', keys: ['last_activity_desc'], unmaskedWriter: true },
  { label: 'Stopped At', keys: ['stopped_at'], writtenBodyWide: true },
  { label: 'Paused At', keys: ['paused_at', 'status'], readBodyWide: true },
  { label: 'Plan', keys: [], unmaskedWriter: true },
  { label: 'Completed Phases', keys: [], unmaskedWriter: true },
  { label: 'State Head', keys: [] },
  // The phase commands read it from the whole file, so a frontmatter line comes before a plain body line.
  {
    label: 'milestone', keys: [],
    lineAt: (body, head) => {
      const read = stateFieldRead(head + body, 'milestone');
      return read === null ? null : read.at - head.length;
    },
  },
  // Phase start rewrites the bold line only, wherever it stands.
  { label: 'Current focus', keys: [], lineAt: (body) => /^[ \t]*\*\*Current focus:\*\*/im.exec(body)?.index ?? null },
  // The metrics update rewrites the first mention, at the start of a line or not.
  { label: 'Total plans completed', keys: [], lineAt: (body) => /Total plans completed:\s*(\d+|\[N\])/.exec(body)?.index ?? null },
];

/** A written session field is the session section's own, so it is not held against that section. */
const STATE_SESSION_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(['stopped_at', 'paused_at']);

/**
 * First and last offset of each line this write added to a declared section of
 * `body`. A line that stood in the section before is not an added one: the
 * unchanged head and tail stay, and between them each earlier line counts once.
 */
function stateAddedLineSpans(
  preBody: string,
  body: string,
  declared: ReadonlyArray<StateSectionTarget>,
): Array<readonly [number, number]> {
  // Every break a field reader takes as the end of a line.
  const lines = (text: string, from: number, to: number) => {
    const found: Array<{ identity: string; from: number; to: number }> = [];
    let offset = from;
    text.slice(from, to).split(/(\r\n|[\n\r\u2028\u2029])/).forEach((part, i) => {
      const identity = i % 2 === 0 ? stateLineIdentity(part) : '';
      // A blank line holds no label, and the write's normalizer adds them between
      // lines that stood together, which would break the unchanged head.
      if (identity !== '') found.push({ identity, from: offset, to: offset + part.length });
      offset += part.length;
    });
    return found;
  };
  const added: Array<readonly [number, number]> = [];
  for (const target of declared) {
    const span = resolveStateSection(body, target);
    if (span === null) continue;
    const earlier = resolveStateSection(preBody, target);
    const before = earlier === null ? [] : lines(preBody, earlier.bodyStart, earlier.end);
    const after = lines(body, span.bodyStart, span.end);
    const most = Math.min(before.length, after.length);
    let head = 0;
    while (head < most && before[head].identity === after[head].identity) head++;
    let tail = 0;
    while (tail < most - head && before[before.length - 1 - tail].identity === after[after.length - 1 - tail].identity) tail++;
    const left = new Map<string, number>();
    for (const line of before.slice(head, before.length - tail)) left.set(line.identity, (left.get(line.identity) ?? 0) + 1);
    for (const line of after.slice(head, after.length - tail)) {
      const count = left.get(line.identity) ?? 0;
      if (count > 0) left.set(line.identity, count - 1);
      else added.push([line.from, line.to]);
    }
  }
  return added;
}

/**
 * The frontmatter keys, or for a label without one the label itself, that this
 * write claims: a line a command reads or writes for a listed label is one the
 * write added to a declared section. By position, whatever the value and
 * whatever else would win over the line today. A session field in the session
 * section is that section's own.
 */
function stateKeysFedByWrite(
  preBody: string,
  body: string,
  declared: ReadonlyArray<StateSectionTarget>,
  head = '',
): Set<string> {
  const added = stateAddedLineSpans(preBody, body, declared);
  const outsideSession = stateAddedLineSpans(preBody, body,
    declared.filter((t) => !('kind' in t && t.kind === 'session')));
  const position = stateCurrentPositionSection(body);
  const session = matchSessionSpan(body);
  const masked = maskFencedLines(body);
  const fed = new Set<string>();
  for (const { label, keys, readBodyWide, unmaskedWriter, writtenBodyWide, lineAt } of STATE_BODY_LABELS) {
    const sessionField = keys.some((key) => STATE_SESSION_FRONTMATTER_KEYS.has(key));
    const scope = sessionField ? session : label === 'Phase' ? position : null;
    const taken: Array<number | null> = [];
    if (lineAt !== undefined) {
      taken.push(lineAt(body, head));
    } else {
      const text = scope?.body ?? body;
      const read = stateFieldRead(sessionField ? maskFencedLines(text) : text, label);
      taken.push(read === null ? null : (scope?.bodyStart ?? 0) + read.at);
      if (readBodyWide === true) taken.push(stateFieldRead(body, label)?.at ?? null);
      if (sessionField) {
        // `state update` writes a session field in the session section only, fences
        // masked, behind a line break (`writeOutsideFences`).
        const target = session === null ? null : stateFieldWriteTarget(`\n${maskFencedLines(session.body)}`, label);
        if (session !== null && target !== null) taken.push(session.bodyStart + target.at - 1);
        if (session === null && writtenBodyWide === true) taken.push(stateFieldWriteTarget(masked, label)?.at ?? null);
      } else {
        // `state update` takes the first line outside fences (masking keeps the
        // offsets); a writer that does not mask them takes the first of all.
        taken.push(stateFieldWriteTarget(masked, label)?.at ?? null);
        if (unmaskedWriter === true) taken.push(stateFieldWriteTarget(body, label)?.at ?? null);
        if (label === 'Progress') taken.push(stateTransitionMod.stateProgressLineAt(body));
      }
    }
    const spans = sessionField ? outsideSession : added;
    if (taken.some((at) => at !== null && spans.some(([from, to]) => at >= from && at <= to))) {
      for (const name of keys.length > 0 ? keys : [label]) fed.add(name);
    }
  }
  return fed;
}

/**
 * The units a `section` assertion covers on one side: each heading inside the
 * resolver's span. A `within` parent that only the written side has is covered
 * too, as long as it holds nothing of its own above its subsections.
 */
function stateDeclaredSpanUnits(
  units: Map<string, StateBodyUnit>,
  body: string,
  targets: ReadonlyArray<StateSectionTarget>,
  absentBefore: string | null,
): string[] {
  const covered: string[] = [];
  for (const target of targets) {
    const span = resolveStateSection(body, target);
    for (const [key, unit] of units) {
      if (span !== null && unit.level > 0 && unit.offset >= span.start && unit.offset < span.end) covered.push(key);
    }
    if (absentBefore === null || 'kind' in target || target.within === undefined) continue;
    const parent = { heading: target.within, level: stateParentLevel(target) };
    if (resolveStateSection(absentBefore, parent) !== null) continue;
    const created = resolveStateSection(body, parent);
    for (const [key, unit] of units) {
      if (created !== null && unit.level > 0 && unit.offset === created.start && unit.text === '') covered.push(key);
    }
  }
  return covered;
}

/**
 * The units a declared section covers: the FIRST unit, in document order, whose
 * heading text is the declared name (the occurrence `readStateTarget` reads,
 * through `collectSection`'s first match), plus every following unit nested
 * under it by heading level. The section analogue of `stateFieldOwnerUnit`: a
 * repeated heading of the same name, and that occurrence's children, are not
 * covered, even though they sit under a heading with the same text.
 */
function stateSectionScopeUnits(units: Map<string, StateBodyUnit>, sectionTargets: ReadonlySet<string>): Set<string> {
  const covered = new Set<string>();
  const entries = [...units];
  for (const name of sectionTargets) {
    const start = entries.findIndex(([, u]) => u.region.region === 'section' && u.region.name === name);
    if (start < 0) continue;
    const ownerLevel = entries[start][1].level;
    covered.add(entries[start][0]);
    for (let i = start + 1; i < entries.length && entries[i][1].level > ownerLevel; i++) covered.add(entries[i][0]);
  }
  return covered;
}

/** A field line compared without the form of its bold label and the run of blanks after it. */
function stateSpacedLine(line: string): string {
  return readableBoldLabels(line).replace(/(:\*{0,2})[ \t]+/, '$1 ').trimEnd();
}

/**
 * #7460: whether `after` is what the field writer makes of `before` with one of the lines the
 * operation reports as written. That report is then used up.
 */
function stateTakePlace(before: string, after: string, places: stateTransitionMod.StateFieldAssertion[]): boolean {
  const at = places.findIndex(({ field, value = '' }) => {
    const next = stateReplaceField(before, field, value);
    return next !== null && stateSpacedLine(next) === stateSpacedLine(after);
  });
  if (at === -1) return false;
  places.splice(at, 1);
  return true;
}

/**
 * #7459: whether `after` is what the field writer makes of the line `before`
 * with the written values. A field writes one line, so one already `spent` on
 * another line accounts for no second one. An update-progress redraw keeps to
 * the Progress line.
 */
function stateIsWrittenLine(
  before: string,
  after: string,
  written: ReadonlyArray<stateTransitionMod.StateFieldAssertion>,
  spent: Set<string>,
): boolean {
  // Two spellings of one name write one line twice, and the writer keeps the first
  // write's spacing after the label.
  const same = (a: string, b: string): boolean => stateSpacedLine(a) === stateSpacedLine(b);
  let candidate = before;
  const used: string[] = [];
  for (const { field, value = '' } of written) {
    const session = stateTransitionMod.sessionLabelsForBodyField(field);
    for (const label of session === null ? [field] : [session.primary, session.fallback]) {
      const next = label === null ? null : stateReplaceField(candidate, label, value);
      if (next === null) continue;
      candidate = next;
      used.push(field.toLowerCase());
      break;
    }
  }
  if (used.length === 0 || used.some((name) => spent.has(name))) return false;
  const redrawn = used.includes('progress') && stateTransitionMod.stateProgressLineAt(before) !== null
    && stateTransitionMod.stateProgressLineAt(after) !== null
    && written.some((a) => a.field.toLowerCase() === 'progress' && a.value === stateExtractField(after, a.field));
  if (!same(candidate, after) && !redrawn) return false;
  for (const name of used) spent.add(name);
  return true;
}

/** A body line; `drawn` marks the one Progress line the sync draws. */
type StateBodyLine = { text: string; at: number; drawn?: true };

/** What two lines are compared by: the drawn line by its place, not by its text. */
function stateLineKey(line: StateBodyLine | undefined): string | undefined {
  if (line === undefined) return undefined;
  return line.drawn ? 'drawn' : `text ${line.text}`;
}

/** The non-blank lines of `body`: normalizing adds and drops blank ones, which hold nothing. */
function stateBodyLines(body: string): StateBodyLine[] {
  const lines: StateBodyLine[] = [];
  let at = 0;
  for (const text of body.split('\n')) {
    if (text.trim() !== '') lines.push({ text, at });
    at += text.length + 1;
  }
  return lines;
}

/**
 * #7459: the regions of an `expected` write that hold a line the write may not
 * change. From `preBody` to `changedBody`, the operation's own output, only the
 * lines the writer wrote may differ. From there to `postBody`, only the
 * Progress line the sync draws, and what the sync makes of the unchanged file.
 */
function stateUnboundedLines(
  preBody: string,
  changedBody: string,
  postBody: string,
  written: ReadonlyArray<stateTransitionMod.StateFieldAssertion>,
  unchangedBody: () => string | null,
): StateOutOfScopeRegion[] {
  const pre = stateBodyLines(preBody);
  const changed = stateBodyLines(changedBody);
  const stray = new Map<string, StateOutOfScopeRegion>();
  // Collected once per body: a refusal may name many lines.
  const unitsOf = new Map<string, StateBodyUnit[]>();
  const add = (body: string, at: number): void => {
    let units = unitsOf.get(body);
    if (units === undefined) unitsOf.set(body, units = [...collectStateBodyUnits(body).values()]);
    // The last unit at or before the line; units are in document order.
    let low = 0;
    let high = units.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (units[middle].offset <= at) low = middle;
      else high = middle - 1;
    }
    const { region } = units[low];
    stray.set(`${region.region} ${region.name}`, { ...region });
  };

  const spent = new Set<string>();
  // #7460: reported lines account for one line each, also two of one field (header and section).
  const places = written.filter((a) => a.place);
  const named = written.filter((a) => !a.place);
  for (let i = 0; i < Math.max(pre.length, changed.length); i++) {
    if (pre[i]?.text === changed[i]?.text) continue;
    if (pre.length === changed.length && (stateTakePlace(pre[i].text, changed[i].text, places)
      || stateIsWrittenLine(pre[i].text, changed[i].text, named, spent))) continue;
    if (changed[i] !== undefined) add(changedBody, changed[i].at);
    else add(preBody, pre[i].at);
  }

  // The one line the sync draws is held to its place, not to its text.
  const drawn = (body: string): StateBodyLine[] => {
    const lines = stateBodyLines(body);
    const at = stateTransitionMod.stateProgressLineAt(maskClosedFences(body));
    const index = at === null ? -1 : lines.filter((line) => line.at <= at).length - 1;
    if (index >= 0) lines[index] = { ...lines[index], drawn: true };
    return lines;
  };
  const toSave = drawn(postBody);
  const operated = drawn(changedBody);
  if (stateSameLines(operated, toSave)) return [...stray.values()];
  // Expected: what the sync alone makes of the file, with each line the operation
  // changed in its new form. A line is known by its text and which one of that
  // text it is.
  const other = unchangedBody();
  let expectedBody = changedBody;
  let expected = operated;
  if (other !== null) {
    const numbered = (lines: ReadonlyArray<StateBodyLine>): string[] => {
      const seen = new Map<string, number>();
      return lines.map((line) => {
        const key = stateLineKey(line) as string;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        return `${n} ${key}`;
      });
    };
    const before = drawn(preBody);
    const rewritten = new Map(numbered(before).flatMap((id, i) => (
      stateLineKey(operated[i]) === undefined || stateLineKey(operated[i]) === stateLineKey(before[i])
        ? [] : [[id, operated[i]] as const])));
    const alone = drawn(other);
    const ids = numbered(alone);
    expectedBody = other;
    expected = alone.map((line, i) => {
      const now = rewritten.get(ids[i]);
      return now === undefined ? line : { ...now, at: line.at };
    });
  }
  stateStrayLines(expected, toSave,
    (line) => add(expectedBody, line.at),
    (line) => add(postBody, line.at));
  return [...stray.values()];
}

/** Whether two line lists hold the same lines in the same order. */
function stateSameLines(a: ReadonlyArray<StateBodyLine>, b: ReadonlyArray<StateBodyLine>): boolean {
  return a.length === b.length && a.every((line, i) => stateLineKey(line) === stateLineKey(b[i]));
}

/**
 * Report the lines `found` lacks and the ones it holds beyond `expected`. After a
 * difference the two are matched again at the nearest line, so one added or
 * dropped line does not count against the lines behind it.
 */
function stateStrayLines(
  expected: ReadonlyArray<StateBodyLine>,
  found: ReadonlyArray<StateBodyLine>,
  missing: (line: StateBodyLine) => void,
  extra: (line: StateBodyLine) => void,
): void {
  const REACH = 50;
  const same = (a: StateBodyLine | undefined, b: StateBodyLine | undefined): boolean => stateLineKey(a) === stateLineKey(b);
  let i = 0;
  let j = 0;
  while (i < expected.length || j < found.length) {
    if (same(expected[i], found[j])) {
      i++;
      j++;
      continue;
    }
    let k = 1;
    for (; k <= REACH; k++) {
      if (expected[i] !== undefined && same(found[j + k], expected[i])) {
        for (const line of found.slice(j, j + k)) extra(line);
        j += k;
        break;
      }
      if (found[j] !== undefined && same(expected[i + k], found[j])) {
        for (const line of expected.slice(i, i + k)) missing(line);
        i += k;
        break;
      }
    }
    if (k <= REACH) continue;
    if (found[j] !== undefined) extra(found[j]);
    else missing(expected[i]);
    i++;
    j++;
  }
}

/**
 * ADR-4629 §8.2 + §8.3: verify one write against its declared intent. PURE —
 * it compares two document sides and never touches disk.
 *
 * Both sides are first passed through `normalizeContent`, the OS projection
 * seam's own normalization (CRLF strip, blank-line-run collapse, one trailing
 * newline). `platformWriteSync` applies it to every STATE.md write, on this
 * path and the legacy one alike, so it is the seam's behavior, not the
 * intent's delta. Without it, a CRLF file would read as every section changed.
 *
 * §8.2 (verified post-state): every `required` assertion must land. With a
 * declared `value`, "landed" means the target reads that value afterwards (an
 * idempotent write that re-asserts the current value passes). Without one,
 * "landed" means the target is still present AND measurably changed
 * (`stateTargetChanged`, the measured-delta test `updated[]` uses); a deleted
 * target has not landed. Best-effort assertions are NOT judged: their report
 * bucket is ADR-4629 §8.4, an open question for Phase 3, so this result
 * deliberately carries no best-effort field for a later phase to be bound by.
 *
 * §8.3 (bounded mutation): the delta must stay inside the declared scope.
 *  - Body: diffed per leaf unit (`collectStateBodyUnits`). A changed unit is in
 *    scope when it is the first occurrence of a section a declared
 *    `target: 'section'` assertion names, or nested under that occurrence
 *    (`stateSectionScopeUnits`). Otherwise it is in scope only when replaying the
 *    post-values of the declared fields THAT UNIT OWNS (`stateFieldOwnerUnit`)
 *    onto its pre text reproduces its post text, so any other edit in the same
 *    section, or the same label in another section, is caught. A change in
 *    section ORDER is its own out-of-scope region. An `expected` intent knows the
 *    written values, so its body is compared line by line (`stateUnboundedLines`).
 *  - Frontmatter: keys with a body source (`getFrontmatterBodySource`) are
 *    judged through that source, because `syncStateFrontmatter` re-derives them
 *    from the body on every write. When the seam's `bodyDeltas` show the source
 *    moved, the body check above already bounded that move. A mirrored key that
 *    changed with no body move, or with no `bodyDeltas` to show one, must be
 *    declared. Every other key goes through `computeChangedFrontmatterFields`
 *    (the reporter's rule: `last_updated` provenance exclusion, declared-leaf
 *    materialization). A schema-declared key (a `FIELD_CLASSIFICATION` row)
 *    that is absent before and present after is the seam catching a document
 *    up, not the caller's action, the same provenance rule the reporter
 *    applies. A key already present that the seam re-derives to a new value
 *    (for example `progress.*` under `resync`) IS counted: §8.3 bounds what the
 *    write changed, whoever computed it.
 *  - A frontmatter key is declared when an assertion names it exactly, or when
 *    it is one of the schema-declared leaves (`declaredLeavesOf`) of a key an
 *    assertion names. Declaring `progress` therefore covers the closed set of
 *    `progress.*` rows `FIELD_CLASSIFICATION` lists, the frontmatter analogue of
 *    a `target: 'section'` assertion covering its child sections. Nothing else
 *    widens: a declared leaf (`progress.percent`) never covers a sibling leaf,
 *    and a dotted key outside the schema's leaf set is never covered by its
 *    prefix.
 *  - `scope: 'broad'` puts the WHOLE frontmatter in scope. That is ADR-4629
 *    §8.3's own worked case (`milestoneSwitch` declares a whole-frontmatter
 *    scope). The body stays bounded: broad is audited, not exempted.
 *  - `kind: 'rebuild'` (`cmdStateSync`, `REGENERATE_STATE`) is unbounded by
 *    contract (ADR-3408 §8.3; ADR-4629 §8.3 names those two and no more), so
 *    §8.3 is skipped for it. §8.2 still applies.
 *
 * `Current Position` is always read as a whole section, in §8.2 and §8.3 alike,
 * matching `readStateTarget`'s long-standing special case.
 */
function verifyStateWriteIntent(
  intent: StateWriteIntent,
  preContent: string,
  postContent: string,
  statePath: string,
  bodyDeltas?: Record<string, { pre: string | null; post: string | null }>,
  phaseRead: StatePhaseReadContext = {},
  seen: {
    /** What the same sync makes of the unchanged file; asked for only when something is out of scope. */
    readonly unchanged?: () => string;
    /** The file as the operation left it, before the sync. */
    readonly changed?: string;
    readonly declared?: ReadonlyArray<{ readonly lines: ReadonlyArray<string>; readonly by: string }>;
    /** The caller declared sections alone; requirements a change settled do not alter that. */
    readonly sectionsOnly?: boolean;
  } = {},
): StateWriteIntentVerification {
  // #5165: the write lands scoped to what it changed (platformWriteSync reads the file it replaces).
  const pre = normalizeContent(statePath, preContent, { prior: preContent }).content;
  const post = normalizeContent(statePath, postContent, { prior: preContent }).content;
  const preFm = extractFrontmatter(pre, statePath) as Record<string, unknown>;
  const postFm = extractFrontmatter(post, statePath) as Record<string, unknown>;
  const preBody = stripFrontmatter(pre);
  const postBody = stripFrontmatter(post);

  const sectionTargets = new Set<string>();
  const fieldTargets = new Set<string>();
  const declaredSpans: StateSectionTarget[] = [];
  for (const a of intent.assertions) {
    if (a.section !== undefined) declaredSpans.push(a.section);
    else if (isSectionAssertion(a)) sectionTargets.add(a.field);
    else fieldTargets.add(a.field);
  }

  // §8.2 — required assertions.
  const missedRequired: string[] = [];
  for (const a of intent.assertions) {
    if (a.requirement !== 'required') continue;
    const actual = readAssertedTarget(postFm, postBody, a, intent.expected !== undefined);
    const landed = a.value !== undefined
      ? actual !== null && actual.trim() === a.value.trim()
      : actual !== null && assertedTargetChanged({ fm: preFm, body: preBody }, { fm: postFm, body: postBody }, a);
    if (!landed) missedRequired.push(a.field);
  }

  // §8.3 — bounded mutation.
  const outOfScope: StateOutOfScopeRegion[] = [];
  // What each body region outside the scope is compared on, for the second side.
  const strayUnits = new Map<StateOutOfScopeRegion, string>();
  // Regions an added line feeds: the written entry's doing, whatever the sync alone makes of the file.
  const fedRegions = new Set<StateOutOfScopeRegion>();
  if (intent.kind !== 'rebuild') {
    if (intent.scope !== 'broad') {
      const declared = (key: string): boolean => {
        if (fieldTargets.has(key)) return true;
        const dot = key.indexOf('.');
        if (dot <= 0) return false;
        const parent = key.slice(0, dot);
        return fieldTargets.has(parent) && declaredLeavesOf(parent).includes(key);
      };
      const schemaMaterialized = (key: string): boolean =>
        Object.prototype.hasOwnProperty.call(FIELD_CLASSIFICATION, key)
        && resolveFrontmatterPath(preFm, key) === STATE_FIELD_ABSENT
        && resolveFrontmatterPath(postFm, key) !== STATE_FIELD_ABSENT;
      if (isUnparseableFrontmatter(preFm) || isUnparseableFrontmatter(postFm)) {
        // An unparseable block has no keys to diff; judge the raw region.
        if (stateFrontmatterRegion(pre) !== stateFrontmatterRegion(post)) {
          outOfScope.push({ region: 'frontmatter', name: '(unparseable block)' });
        }
      } else if (intent.expected !== undefined) {
        // #7459: a key may differ when a named field is it or feeds it, when the
        // write recounts progress for a named field, or as provenance or a first
        // materialization. The second side below adds what the sync alone does.
        const fed = new Set([...fieldTargets].flatMap((field) => [
          ...STATE_BODY_LABELS.filter((entry) => entry.label.toLowerCase() === field.toLowerCase()).flatMap((entry) => entry.keys),
          frontmatterKeyForBodyField(field) ?? field,
        ]));
        // The paused repair names a frontmatter key alone, so it recounts nothing.
        const recounts = intent.resync && intent.assertions.some((a) => a.target !== 'frontmatter');
        const bodyKeys = [...new Set([...Object.keys(preFm), ...Object.keys(postFm)])].filter((key) =>
          stateTransitionMod.getFrontmatterBodySource(key) !== null
          && stateFieldValuesDiffer(resolveFrontmatterPath(preFm, key), resolveFrontmatterPath(postFm, key)));
        for (const key of new Set([...computeChangedFrontmatterFields(preFm, postFm, undefined), ...bodyKeys])) {
          if (declared(key) || fed.has(key) || schemaMaterialized(key)) continue;
          if (recounts && /^progress(\.|$)/.test(key)) continue;
          outOfScope.push({ region: 'frontmatter', name: key });
        }
      } else {
        for (const key of stateKeysFedByWrite(preBody, postBody, declaredSpans, post.slice(0, post.length - postBody.length))) {
          if (declared(key)) continue;
          // A label without a frontmatter key is named as what it is.
          const keyless = STATE_BODY_LABELS.some((entry) => entry.keys.length === 0 && entry.label === key);
          const region: StateOutOfScopeRegion = { region: keyless ? 'body field' : 'frontmatter', name: key };
          fedRegions.add(region);
          outOfScope.push(region);
        }
        const judged = (key: string): boolean => outOfScope.some((r) => r.region === 'frontmatter' && r.name === key);
        // A write of declared sections alone changes no line outside them, so where
        // it claims no label, a key read from the body or counted as progress is
        // what the sync makes of lines that stood there before.
        const sectionsOnly = intent.syncRefresh === 'expected'
          && (seen.sectionsOnly ?? declaredSpans.length === intent.assertions.length);
        // Non-body-sourced keys: `computeChangedFrontmatterFields` skips body-sourced
        // keys entirely when handed no `bodyDeltas`; those are judged just below.
        for (const key of computeChangedFrontmatterFields(preFm, postFm, undefined)) {
          if (declared(key) || judged(key) || schemaMaterialized(key)) continue;
          if (sectionsOnly && /^progress(\.|$)/.test(key)) continue;
          outOfScope.push({ region: 'frontmatter', name: key });
        }
        const topKeys = sectionsOnly ? new Set<string>() : new Set([...Object.keys(preFm), ...Object.keys(postFm)]);
        for (const key of topKeys) {
          if (stateTransitionMod.getFrontmatterBodySource(key) === null) continue;
          const before = resolveFrontmatterPath(preFm, key);
          const after = resolveFrontmatterPath(postFm, key);
          if (!stateFieldValuesDiffer(before, after) || declared(key) || judged(key)) continue;
          if (before === STATE_FIELD_ABSENT) continue; // back-fill (the #1264 case), not the caller's action
          const delta = bodyDeltas ? bodyDeltas[key] : undefined;
          const bodyMoved = delta !== undefined
            && stateFieldValuesDiffer(delta.pre ?? STATE_FIELD_ABSENT, delta.post ?? STATE_FIELD_ABSENT);
          if (bodyMoved) continue;
          outOfScope.push({ region: 'frontmatter', name: key });
        }
      }
    }

    const preUnits = collectStateBodyUnits(preBody);
    // A declared section that the write added must not renumber its namesakes.
    const unitsWritten = (body: string) => collectStateBodyUnits(body, declaredSpans.flatMap((target) => {
      const span = resolveStateSection(preBody, target) === null ? resolveStateSection(body, target) : null;
      return span === null ? [] : [span];
    }));
    const postUnits = unitsWritten(postBody);
    // What the operation itself made of the body, before the sync ran.
    const changedUnits = seen.changed === undefined || intent.syncRefresh !== 'expected'
      ? null : unitsWritten(stripFrontmatter(seen.changed));
    const barless = (text: string): string => text.replace(/^[ \t]*(\*\*Progress:\*\*|Progress:).*$/gim, '');
    // A field whose caller claims no earlier value may also restyle its bold label.
    const restyled = new Set(intent.assertions.filter((a) => a.prior === 'none').map((a) => a.field));
    const owners = new Map<string, string[]>();
    for (const field of fieldTargets) {
      const owner = (restyled.has(field) ? stateWriterOwnerUnit(preBody, field) : null)
        ?? stateFieldOwnerUnit(postUnits, field) ?? stateFieldOwnerUnit(preUnits, field);
      if (owner !== null) owners.set(owner, [...(owners.get(owner) ?? []), field]);
    }
    const sectionScope = new Set([
      ...stateSectionScopeUnits(preUnits, sectionTargets),
      ...stateSectionScopeUnits(postUnits, sectionTargets),
      ...stateDeclaredSpanUnits(preUnits, preBody, declaredSpans, null),
      ...stateDeclaredSpanUnits(postUnits, postBody, declaredSpans, preBody),
    ]);
    // True when the declared fields' written values, replayed on `from`, give `to`.
    // A field whose line is the same on both sides is left as it is: a replay would
    // rewrite it in the writer's form, which is not what the write did.
    const replays = (key: string, from: string, to: string): boolean => {
      const fields = owners.get(key) ?? [];
      let replayed = from;
      for (const field of fields) {
        const next = stateExtractField(maskFencedLines(to), field);
        if (next === null || stateFieldLine(from, field) === stateFieldLine(to, field)) continue;
        // The line ends where the field writers' line does: at U+2028 and U+2029 too (#5460).
        const applied = writeOutsideFences(replayed, (visible) => {
          const parts = visible.split(/([\u2028\u2029])/);
          for (let i = 0; i < parts.length; i += 2) {
            const written = stateReplaceField(parts[i], field, next);
            if (written === null) continue;
            parts[i] = written;
            return parts.join('');
          }
          return null;
        });
        if (applied !== null) replayed = applied;
        // A value includes the lines it wraps onto: written without them, they go.
        if (restyled.has(field) && stateWithoutWrappedLines(to, field) === to) {
          replayed = stateWithoutWrappedLines(replayed, field);
        }
      }
      if (replayed.trim() === to.trim()) return true;
      if (fields.some((field) => restyled.has(field)) && readableBoldLabels(replayed).trim() === readableBoldLabels(to).trim()) {
        return true;
      }
      // `stateReplaceField` cannot add a line: a declared field the body did not
      // have may stand as one new line, with all other text as the declared
      // changes leave it.
      const added = fields.filter((field) => stateExtractField(maskFencedLines(preBody), field) === null);
      const lines = to.split('\n');
      return lines.some((line, i) => added.some((field) => stateExtractField(line, field) !== null)
        && lines.filter((_, j) => j !== i).join('\n').trim() === replayed.trim());
    };
    // #7459: an `expected` write is bounded line by line, below.
    const units = intent.expected === undefined ? new Set([...preUnits.keys(), ...postUnits.keys()]) : [];
    for (const key of units) {
      const before = preUnits.get(key);
      const after = postUnits.get(key);
      if (before !== undefined && after !== undefined && before.text === after.text) continue;
      const unit = (after ?? before) as StateBodyUnit;
      if (sectionScope.has(key)) continue;
      // A unit the operation left as it was, differing in its `Progress` line
      // alone, is the sync drawing the bar.
      if (before !== undefined && after !== undefined && changedUnits?.get(key)?.text === before.text
        && barless(before.text) === barless(after.text)) continue;
      if (before !== undefined && after !== undefined && replays(key, before.text, after.text)) continue;
      const region = { ...unit.region };
      strayUnits.set(region, key);
      outOfScope.push(region);
    }
    const preOrder = [...preUnits.keys()].filter((k) => postUnits.has(k));
    const postOrder = [...postUnits.keys()].filter((k) => preUnits.has(k));
    if (intent.expected === undefined && preOrder.join('\n') !== postOrder.join('\n')) outOfScope.push({ region: 'order', name: '' });

    let alone: string | null = null;
    const syncAlone = (): string | null => (seen.unchanged === undefined ? null
      : (alone ??= normalizeContent(statePath, seen.unchanged(), { prior: preContent }).content));
    if (intent.expected !== undefined) {
      const written = intent.assertions.filter((a) => a.value !== undefined && a.target !== 'frontmatter');
      outOfScope.push(...stateUnboundedLines(
        preBody, seen.changed === undefined ? preBody : stripFrontmatter(seen.changed), postBody, written,
        () => { const content = syncAlone(); return content === null ? null : stripFrontmatter(content); },
      ));
    }

    // The second side: what ends up as the sync alone leaves it is the sync's.
    const unchanged = outOfScope.length > 0 && intent.syncRefresh === 'expected' ? syncAlone() : null;
    if (unchanged !== null) {
      const unchangedFm = extractFrontmatter(unchanged, statePath) as Record<string, unknown>;
      const unchangedUnits = collectStateBodyUnits(stripFrontmatter(unchanged));
      const syncs = (r: StateOutOfScopeRegion): boolean => {
        if (r.region === 'frontmatter') {
          return r.name !== '(unparseable block)'
            && !stateFieldValuesDiffer(resolveFrontmatterPath(unchangedFm, r.name), resolveFrontmatterPath(postFm, r.name));
        }
        const key = strayUnits.get(r);
        if (key === undefined) return false;
        const refreshed = unchangedUnits.get(key)?.text;
        const written = postUnits.get(key)?.text;
        if (refreshed === written) return true;
        return refreshed !== undefined && written !== undefined && replays(key, refreshed, written);
      };
      // A write that names fields and recounts (`resync`, `deriveProgressKeys`) has every `progress.*` key composed
      // by its sync, also where a line it wrote is one the count reads. The value is still the sync's alone.
      const recounts = (intent.resync || intent.deriveProgressKeys) && declaredSpans.length < intent.assertions.length;
      const stray = outOfScope.filter((r) => (fedRegions.has(r) && !(recounts && /^progress(\.|$)/.test(r.name))) || !syncs(r));
      outOfScope.length = 0;
      for (const r of stray) outOfScope.push(r);
    }
  }

  const reasons: StateWriteIntentFailure[] = [];
  if (outOfScope.length > 0) reasons.push(STATE_WRITE_INTENT_FAILURE.OUT_OF_SCOPE);
  if (missedRequired.length > 0) reasons.push(STATE_WRITE_INTENT_FAILURE.REQUIRED_ASSERTION_MISSED);
  // §8.6 — the written content is about the subject.
  if (!stateSubjectLanded(intent, preFm, preBody, postFm, postBody, phaseRead, seen.declared)) {
    reasons.push(STATE_WRITE_INTENT_FAILURE.SUBJECT_NOT_LANDED);
  }
  return Object.freeze({
    ok: reasons.length === 0,
    reasons: Object.freeze(reasons),
    outOfScope: Object.freeze(outOfScope.map((r) => Object.freeze({ ...r }))),
    missedRequired: Object.freeze(missedRequired),
  });
}

const NO_UPDATED_FIELDS: ReadonlyArray<string> = Object.freeze([]);

interface StateWriteIntentResult extends StateWriteIntentVerification {
  /**
   * True when content reached disk. A §8.2/§8.3 verification failure is found
   * before the write and leaves the file untouched (`false`); the one
   * `ok: false` arm with `true` is `reread_mismatch`.
   */
  readonly written: boolean;
  /** Measured disk delta (`reconcileReportedFields`, extended to sections). Empty unless verified and written. */
  readonly updated: ReadonlyArray<string>;
  /** §8.6: declared targets whose value on disk is not the caller's prior. */
  readonly conflicts: ReadonlyArray<StateWriteConflict>;
  /** §8.6: set when a pointer write is about another phase than the pointer's. */
  readonly subjectMismatch: StateSubjectMismatch | null;
  /** What was left alone: each change's own rows, and each best-effort assertion that did not change. */
  readonly skipped: ReadonlyArray<StateSkippedRow>;
  /** The `data` of the changes, when any ran and returned some. */
  readonly data?: Record<string, unknown>;
}

/**
 * ADR-4629 §8.2 + §8.3 + §8.6: apply a declared `StateWriteIntent` through the
 * one write seam and fail loud instead of reporting success.
 *
 * Under ONE lock (the same `acquireStateLock` `readModifyWriteStateMd` holds):
 *   read (the same non-blocking read) -> compare the caller's prior inside the
 *   declared scope, and the subject against a targeted pointer -> apply the
 *   declared changes -> `syncAndPreserveStateMd` (the owned composition,
 *   driven by the intent's own `resync` / `deriveProgressKeys` /
 *   `explicitProgressField`) -> verify the would-be content -> write only if
 *   it verified -> re-read -> confirm the re-read file is exactly the verified
 *   content (§8.2 verifies against the re-read file) -> report `updated[]`
 *   from the measured disk delta.
 * A refusal of any kind is made BEFORE the write, so the file is left
 * untouched. The re-read check is the one failure found AFTER the write: if
 * the re-read does not match what was verified, the result is
 * `reasons: ['reread_mismatch']` with `written: true`. The file is NOT restored
 * on that arm: the write reached disk but is not verified, and the result says
 * so rather than attempting a restore through a write path that would itself
 * normalize the bytes. Its `outOfScope` / `missedRequired` are empty, because
 * the candidate content itself verified; what failed is the disk round-trip.
 *
 * "Loud" means the result, not an exception: a verification failure is a
 * frozen `ok: false` value naming each reason, never a success payload.
 * Turning that into a non-zero exit is the CLI caller's job (`writeStateDeclared`).
 * Construction errors (no intent, a rebuild
 * intent, an invalid change, a replaced section without a prior) throw, like
 * `createStateTransaction`'s.
 *
 * Changes whose output is byte-identical to their input are the #948 no-op:
 * nothing is written, but the intent is still verified, so a `required`
 * assertion that expected a change reports as missed rather than passing.
 *
 * `changes` is a list of declared changes; a function is accepted until the
 * last caller is moved (#7462).
 *
 * Scope fence (C2): open-kind intents only. The two `rebuild` writers stay on
 * `writeStateMd`, the sanctioned exception path (ADR-3408 §8.3).
 */
function applyStateWriteIntent(
  statePath: string,
  intent: StateWriteIntent,
  changes: ReadonlyArray<StateDeclaredChange> | ((content: string) => string),
  ctx: ProjectContext,
  options: ApplyStateWriteIntentOptions = {},
  clock?: StateLockClock,
): StateWriteIntentResult {
  requireProjectContext(ctx, 'applyStateWriteIntent');
  // Checked on an `unknown` view: `Array.isArray` on the typed ReadonlyArray would narrow it to `any[]`.
  if (intent === null || typeof intent !== 'object' || !Array.isArray((intent as { assertions?: unknown }).assertions)) {
    const err = new Error(
      'applyStateWriteIntent: a StateWriteIntent is required (build it with createStateWriteIntent). ' +
      'Per ADR-4629 §8.1, an absent intent is a construction failure, not an unverified write.',
    ) as Error & { code: string };
    err.code = 'STATE_WRITE_INTENT_REQUIRED';
    throw err;
  }
  if (intent.kind === 'rebuild') {
    const err = new Error(
      'applyStateWriteIntent: a rebuild intent cannot travel the preservation seam. The two rebuild ' +
      'writers (cmdStateSync, REGENERATE_STATE) stay on writeStateMd per ADR-3408 §8.3; ADR-4629 §8.3 ' +
      'treats them as unbounded by contract.',
    ) as Error & { code: string };
    err.code = 'STATE_TRANSACTION_KIND_INVALID';
    throw err;
  }
  if (intent.subject === undefined) {
    const err = new Error(
      'applyStateWriteIntent: an open intent names its subject (ADR-4629 §8.6); build it with createStateWriteIntent.',
    ) as Error & { code: string };
    err.code = 'STATE_WRITE_INTENT_SUBJECT_REQUIRED';
    throw err;
  }
  if (typeof changes !== 'function') {
    assertStateDeclaredChanges(changes);
    // Only an operation that works under the lock may claim no earlier value.
    const unclaimed = new Set(intent.assertions.filter((a) => a.prior === 'none').map((a) => a.field.toLowerCase()));
    for (const change of changes) {
      const name = change.op === 'set-field' ? change.field : change.op === 'set-section' ? change.section : null;
      if (name === null || !unclaimed.has(name.toLowerCase())) continue;
      const err = new Error(`State write intent: ${change.op} of "${name}" needs a prior`) as Error & { code?: string };
      err.code = 'STATE_WRITE_INTENT_PRIOR_INVALID';
      throw err;
    }
  }

  if (intent.expected !== undefined) assertExpectedChange(changes);
  const sessionScope = intent.expected !== undefined;

  const lockPath = acquireStateLock(statePath, clock);
  try {
    // The non-blocking read `readModifyWriteStateMd` uses: a FIFO or device at STATE.md fails instead of blocking.
    const pre = platformReadBytesSync(statePath)?.toString('utf-8') ?? '';
    const read = normalizeContent(statePath, pre, { prior: pre }).content;
    const fm = extractFrontmatter(read, statePath) as Record<string, unknown>;
    const body = stripFrontmatter(read);
    const phaseRead: StatePhaseReadContext = {
      convention: resolvePhaseIdConvention(ctx),
      directoryContext: phaseDirectoryOptions(ctx),
    };

    // §8.6: prior and subject, before anything is applied.
    const storedMilestone = typeof fm['milestone'] === 'string' ? fm['milestone'] : null;
    let derived: Record<string, unknown> | undefined;
    const conflicts = findStatePriorConflicts(intent, fm, body, (key) => {
      derived ??= buildStateFrontmatter(body, ctx, storedMilestone);
      return derived[key];
    });
    const changeTargets = typeof changes === 'function' ? [] : declaredChangeTargets(changes);
    const transitions = stateTransitionPointers(typeof changes === 'function' ? [] : changes);
    const subjectMismatch = findStateSubjectMismatch(intent, changeTargets, transitions, fm, body, phaseRead);
    const refusals: StateWriteIntentFailure[] = [];
    if (conflicts.length > 0) refusals.push(STATE_WRITE_INTENT_FAILURE.STALE_PRIOR);
    if (subjectMismatch !== null) refusals.push(STATE_WRITE_INTENT_FAILURE.SUBJECT_MISMATCH);
    if (refusals.length > 0) {
      return Object.freeze({
        ok: false,
        reasons: Object.freeze(refusals),
        outOfScope: Object.freeze([]),
        missedRequired: Object.freeze([]),
        written: false,
        updated: NO_UPDATED_FIELDS,
        conflicts: Object.freeze(conflicts.map((c) => Object.freeze(c))),
        subjectMismatch,
        skipped: Object.freeze([]),
      });
    }

    const applied: StateAppliedChanges = typeof changes === 'function'
      ? { content: changes(pre), updated: [], skipped: [], declared: [], unreadable: [] }
      : applyStateDeclaredChanges(pre, statePath, changes, ctx);
    const transformed = applied.content;
    // What the write is judged by: the declaration, or with `expected` the values the change wrote.
    let judged = intent;
    let authoritativeFm = options.authoritativeFm;
    if (intent.expected !== undefined && typeof changes !== 'function') {
      const [change] = changes;
      const data = applied.data ?? {};
      judged = { ...intent, assertions: resolveExpectedAssertions(intent.assertions, change, data, body, stripFrontmatter(transformed)) };
      // #3699 case D and the paused repair write a frontmatter key, which the sync would derive away.
      if (change.op === 'transition' && change.transition.kind === 'update' && data['wroteFrontmatter'] === true) {
        authoritativeFm = { ...authoritativeFm, [change.transition.field]: change.transition.value };
      } else if (change.op === 'clear-paused-status') {
        authoritativeFm = { ...authoritativeFm, ...(data['expected'] as Record<string, string> | undefined) };
      }
    }
    const namesProgress = judged.assertions.some((a) => a.field.toLowerCase() === 'progress');
    // One reading of the git head for the write, for the unchanged side and for the derivation.
    let head: { sha: string | null } | undefined;
    const syncOptions = () => ({
      resync: intent.resync,
      deriveProgressKeys: intent.deriveProgressKeys,
      explicitProgressField: intent.explicitProgressField,
      explicitPercentRefresh: intent.explicitPercentRefresh,
      // A named percent counts only when the write found its field (#7455).
      namedPercent: intent.expected !== undefined && !namesProgress ? undefined : intent.namedPercent,
      authoritativeFm,
      readHead: () => (head ??= { sha: readGitHeadSha(ctx) }).sha,
    });
    const preWriteState: StatePreWriteSnapshot = options.preWriteState ?? {};
    // #7459: a field command brings the keys of each written line to what the line says.
    const shadowed: string[] = [];
    const keyed = new Map<string, unknown>();
    // The sync of the changed text, where it was already run to compare; and what
    // the same sync saw over the copy, which the report is made from.
    let synced: string | undefined;
    let compared: ReadonlyArray<string> = [];
    let derivedOrder: Record<string, unknown> = {};
    const real: StatePreWriteSnapshot = {};
    const copied: StatePreWriteSnapshot = {};
    const [first] = typeof changes === 'function' ? [] : changes;
    // #7461: what a phase operation settled under the lock. A null value removes its key.
    const { settled } = applied;
    // #3881: no key can land in a block that does not parse, and setting one would rewrite the block, so none is
    // set or required there.
    const blockKept = isUnparseableFrontmatter(fm);
    const settledFm = blockKept ? [] : Object.entries(settled?.authoritativeFm ?? {});
    if (settled !== undefined) {
      for (const [key, value] of settledFm) {
        if (value === null) keyed.set(key, STATE_FIELD_ABSENT);
        else authoritativeFm = { ...authoritativeFm, [key]: value };
      }
      judged = {
        ...judged,
        assertions: [
          ...judged.assertions,
          ...(settled.required ?? []).filter((a) => !(blockKept && a.target === 'frontmatter')),
          // A phase operation writes these keys by its kind, whatever the caller named.
          ...statePhaseOpKeys(first?.op).map((field) => ({ field, target: 'frontmatter' as const, requirement: 'best-effort' as const })),
        ],
        ...(settled.pointerMove === null ? { pointerMove: undefined } : {}),
      };
    }
    if (intent.expected !== undefined && first?.op === 'transition'
      && (first.transition.kind === 'patch' || first.transition.kind === 'update')) {
      const named = judged.assertions.filter((a) => a.target === undefined && a.value !== undefined && !isProgressField(a.field));
      // What a command empties is what it gave no value, whatever a line ends in.
      const emptyFields = new Set(named.filter((a) => String(a.value).trim() === '').map((a) => a.field));
      const lined = stateWrittenLines(body, stripFrontmatter(transformed), named.map((a) => a.field), emptyFields, ctx);
      const written = new Set(lined.lines.map((line) => line.field));
      judged = { ...judged, assertions: judged.assertions.map((a) => (written.has(a.field) ? { ...a, line: 'writer' as const, requirement: 'required' as const } : a)) };
      if (lined.lines.length > 0) {
        // The copy holds no old answer: neither the stored keys nor an outranking line's.
        const withBody = (content: string, other: string): string =>
          content.slice(0, content.length - stripFrontmatter(content).length) + other;
        const copy = (content: string, copyBody: string): string =>
          withBody(stateWithoutKeys(content, lined.sources.keys(), statePath), copyBody);
        const keysOf = (content: string): Record<string, unknown> =>
          extractFrontmatter(content, statePath);
        try {
          const sync = syncOptions();
          synced = syncAndPreserveStateMd(pre, transformed, statePath, ctx, {
            ...sync, divergedFields: options.divergedFields, preWriteState: real,
          });
          // With no byte changed, nothing is written unless a key is set here.
          const actual = transformed === pre ? fm : keysOf(synced);
          const expected = keysOf(syncAndPreserveStateMd(
            copy(read, lined.preBody), copy(transformed, lined.postBody), statePath, ctx,
            { ...sync, divergedFields: [], preWriteState: copied },
          ));
          // What the sync makes of the plain spelling, every stored key in place:
          // one more sync, and only where a written line is spelled otherwise.
          let spelledPlain: Record<string, unknown> | undefined;
          const plain = (): Record<string, unknown> => (spelledPlain ??= transformed === pre
            || (lined.plainPre === body && lined.plainPost === stripFrontmatter(transformed))
            ? actual : keysOf(syncAndPreserveStateMd(
              withBody(read, lined.plainPre), withBody(transformed, lined.plainPost), statePath, ctx,
              { ...sync, divergedFields: [], preWriteState: {} },
            )));
          const status = named.find((a) => a.field.toLowerCase() === 'status')?.value;
          // A sentinel the guard never stores over a value is no answer of the line.
          const sentinel = (key: string): boolean =>
            stateTransitionMod.getFieldClassification(key)?.guard === 'non-sentinel-unknown' && expected[key] === 'unknown';
          const wanted = (key: string): unknown => {
            const source = lined.sources.get(key);
            if (source === 'plain') return resolveFrontmatterPath(plain(), key);
            const stored = resolveFrontmatterPath(fm, key);
            if (source === 'sync') {
              // A `status` that says what was written is not stale, whatever
              // `Paused At` would derive.
              if (key === 'status' && actual[key] === normalizeStateStatus(String(status), null)) return actual[key];
              return sentinel(key) && stored !== STATE_FIELD_ABSENT ? STATE_FIELD_ABSENT : resolveFrontmatterPath(expected, key);
            }
            const phase = lined.sources.has('current_phase')
              ? wanted('current_phase') : resolveFrontmatterPath(actual, 'current_phase');
            const was = resolveFrontmatterPath(fm, 'current_phase');
            const moved = was === STATE_FIELD_ABSENT || phase === STATE_FIELD_ABSENT
              ? stateFieldValuesDiffer(was, phase)
              : !stateSamePhase(was, phase);
            return moved ? STATE_FIELD_ABSENT : stored;
          };
          for (const key of lined.sources.keys()) {
            if (sentinel(key) && lined.sources.get(key) === 'sync') continue;
            const value = wanted(key);
            const differs = stateFieldValuesDiffer(resolveFrontmatterPath(actual, key), value);
            // Two lines in conflict refuse, whatever the stored key already says.
            // A recounted counter is no line's to say: only a change to it refuses.
            if (lined.conflicts.has(key) && (differs || !key.includes('.'))) {
              shadowed.push(...lined.lines.filter((line) => line.keys[0] === key).map((line) => line.field));
            } else if (differs) keyed.set(key, value);
          }
          derivedOrder = expected;
        } catch (err) {
          options.onWriteFailure?.(err);
          throw err;
        }
        compared = [...lined.sources.keys()].filter((key) => !key.includes('.'));
        const total = keyed.get('progress.total_phases');
        if (total !== undefined && total !== STATE_FIELD_ABSENT) {
          // A counter goes through the sync, so that the percent follows it.
          authoritativeFm = { ...authoritativeFm, progress: { ...(authoritativeFm?.['progress'] as Record<string, unknown> | undefined), total_phases: Number(total) } };
          synced = undefined;
        }
        judged = {
          ...judged,
          assertions: [
            ...judged.assertions,
            ...[...keyed].flatMap(([field, value]) => (value === STATE_FIELD_ABSENT
              ? [] : [{ field, value: stateScalarString(value), target: 'frontmatter' as const, requirement: 'required' as const }])),
          ],
        };
      }
    }
    // A key still to set or remove is a change, also where the body keeps every byte.
    const keysStand = settled === undefined ? keyed.size === 0 : settledFm.every(([key, value]) => (
      sameStateValue(value === null ? STATE_FIELD_ABSENT : value, resolveFrontmatterPath(fm, key))
    ));
    const result = (
      verification: StateWriteIntentVerification,
      written: boolean,
      updated: ReadonlyArray<string>,
      mismatch: StateSubjectMismatch | null = null,
      skipped: ReadonlyArray<StateSkippedRow> = [],
    ): StateWriteIntentResult => Object.freeze({
      ...verification,
      written,
      updated,
      conflicts: Object.freeze([]),
      subjectMismatch: mismatch,
      skipped: Object.freeze([...skipped]),
      ...(applied.data !== undefined ? { data: applied.data } : {}),
    });
    const at = (content: string): { fm: Record<string, unknown>; body: string } => ({
      fm: extractFrontmatter(content, statePath),
      body: stripFrontmatter(content),
    });
    // The changes' own rows, then each best-effort assertion that did not change and has no row.
    const leftAlone = (post: { fm: Record<string, unknown>; body: string }): StateSkippedRow[] => {
      const rows = [...applied.skipped];
      const named = new Set(rows.map((row) => row.field.toLowerCase()));
      for (const a of judged.assertions) {
        if (a.requirement !== 'best-effort' || named.has(a.field.toLowerCase())) continue;
        if (!assertedTargetChanged({ fm, body }, post, a, sessionScope)) rows.push({ field: a.field, reason: 'unchanged' });
      }
      return rows;
    };
    // An addition no reader sees did not land, whatever its requirement.
    // #7459: nor does a line whose key another line answers for (`shadowed`).
    const unlanded = [...applied.unreadable, ...shadowed];
    const readable = (verification: StateWriteIntentVerification): StateWriteIntentVerification => (
      unlanded.length === 0 ? verification : Object.freeze({
        ...verification,
        ok: false,
        reasons: Object.freeze([...new Set([...verification.reasons, STATE_WRITE_INTENT_FAILURE.REQUIRED_ASSERTION_MISSED])]),
        missedRequired: Object.freeze([...new Set([...verification.missedRequired, ...unlanded])]),
      })
    );
    // A refusal after the changes ran: one of them may have written a sidecar, so the caller rolls back, under the lock.
    const refused = (
      verification: StateWriteIntentVerification,
      mismatch: StateSubjectMismatch | null = null,
    ): StateWriteIntentResult => {
      options.onWriteFailure?.(new Error(`applyStateWriteIntent refused: ${verification.reasons.join(', ')}`));
      return result(verification, false, NO_UPDATED_FIELDS, mismatch);
    };

    if (transformed === pre && keysStand) {
      const unchanged = readable(verifyStateWriteIntent(judged, pre, pre, statePath, undefined, phaseRead));
      return unchanged.ok
        ? result(unchanged, false, NO_UPDATED_FIELDS, null, leftAlone({ fm, body }))
        : refused(unchanged);
    }

    let candidate: string;
    let normalized: string;
    let verification: StateWriteIntentVerification;
    let moved: StateSubjectMismatch | null;
    // As in `readModifyWriteStateMd` (#5831): `onWriteFailure` runs only while STATE.md is unwritten.
    try {
      const changed = normalizeContent(statePath, transformed, { prior: pre }).content;
      assertReplacedSectionsHavePrior(
        judged, typeof changes === 'function' ? [] : changes, body, stripFrontmatter(changed),
      );
      const sync = syncOptions();
      candidate = synced ?? syncAndPreserveStateMd(pre, transformed, statePath, ctx, {
        ...sync,
        divergedFields: options.divergedFields,
        preWriteState,
      });
      if (synced !== undefined) Object.assign(preWriteState, real);
      if (keyed.size > 0) candidate = stateSetKeys(candidate, keyed, fm, derivedOrder, statePath);
      // The body changes are those the sync sees where it reads the written lines;
      // of a compared key, only a new stored value is one. With no key set, the
      // sync brought every key itself and the report is its own.
      if (keyed.size > 0 && copied.bodyDeltas !== undefined) {
        const stored = (values: Record<string, unknown>, key: string): string | null => {
          const value = resolveFrontmatterPath(values, key);
          return value === STATE_FIELD_ABSENT ? null : stateScalarString(value);
        };
        const after = extractFrontmatter(candidate, statePath) as Record<string, unknown>;
        Object.assign(preWriteState, {
          bodyDeltas: {
            ...copied.bodyDeltas,
            ...Object.fromEntries(compared.map((key) => [key, { pre: stored(fm, key), post: stored(after, key) }])),
          },
          derivedFm: copied.derivedFm,
        });
      }
      verification = readable(verifyStateWriteIntent(judged, pre, candidate, statePath, preWriteState.bodyDeltas, phaseRead, {
        unchanged: () => syncAndPreserveStateMd(pre, pre, statePath, ctx, sync),
        changed,
        declared: applied.declared,
        sectionsOnly: intent.assertions.every((a) => a.section !== undefined),
      }));
      normalized = normalizeContent(statePath, candidate, { prior: pre }).content;
      // A pointer read elsewhere because lines went from a declared section is
      // no move by this write: every declaration is a section, nothing outside
      // them changed, and no line the write added there is one a pointer is
      // read from.
      const spans = intent.assertions.flatMap((a) => (a.section === undefined ? [] : [a.section]));
      const movedByRemovalOnly = (): boolean => spans.length === intent.assertions.length
        && verification.outOfScope.length === 0
        && ![...stateKeysFedByWrite(body, stripFrontmatter(changed), spans)]
          .some((key) => STATE_POINTER_FRONTMATTER_KEYS.includes(key));
      moved = findStatePointerMoveMismatch(
        intent, { fm, body }, at(changed), at(normalized), [...Object.keys(authoritativeFm ?? {}), ...keyed.keys()], transitions.write, phaseRead,
      );
      if (moved !== null && !transitions.write && movedByRemovalOnly()) moved = null;
      if (verification.ok && moved === null) {
        platformWriteSync(statePath, candidate, { atomic: options.atomicWrite === true });
      }
    } catch (err) {
      options.onWriteFailure?.(err);
      throw err;
    }
    if (moved !== null) {
      const reasons = Object.freeze([STATE_WRITE_INTENT_FAILURE.SUBJECT_MISMATCH, ...verification.reasons]);
      return refused({ ...verification, ok: false, reasons }, moved);
    }
    if (!verification.ok) return refused(verification);

    // #5120: as on `readModifyWriteStateMd`, under the lock.
    if (options.onWritten) {
      let written: Buffer | null = null;
      try { written = platformReadBytesSync(statePath); } catch { written = null; }
      options.onWritten(written);
    }

    // The write succeeded: a re-read that fails or differs is reported, never rolled back.
    let reread: string | null = null;
    try {
      reread = platformReadSync(statePath) || '';
    } catch {
      reread = null;
    }
    if (reread !== normalized) {
      return result(
        { ...verification, ok: false, reasons: Object.freeze([STATE_WRITE_INTENT_FAILURE.REREAD_MISMATCH]) },
        true,
        NO_UPDATED_FIELDS,
      );
    }

    // A declared section is reported by its heading as the written file has it.
    const written = at(normalized);
    const headings: string[] = [];
    const named: stateTransitionMod.StateFieldAssertion[] = [];
    for (const a of judged.assertions) {
      if (a.section === undefined) {
        named.push(a);
        continue;
      }
      const span = resolveStateSection(written.body, a.section);
      if (span !== null && assertedTargetChanged({ fm, body }, written, a)) headings.push(span.heading);
    }
    const sectionTargets = new Set(named.filter(isSectionAssertion).map((a) => a.field));
    // A frontmatter key is listed for what the two files hold, not for a body line
    // that moved under a value that stayed, so no body delta is handed on.
    const reconciled = reconcileReportedFields(
      statePath,
      { ...preWriteState, bodyDeltas: undefined },
      [...named.map((a) => a.field), ...applied.updated],
      [],
      sectionTargets,
      sessionScope,
    );
    const updated = [...new Set([...headings, ...reconciled, ...stateFrontmatterDifference(fm, written.fm)])];
    return result(verification, true, Object.freeze(updated), null, leftAlone(written));
  } finally {
    releaseStateLock(lockPath);
  }
}

function cmdStateJson(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateJson');
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) {
    output({ error: 'STATE.md not found' }, raw, 'STATE.md not found');
    return;
  }

  const content = fs.readFileSync(statePath, 'utf-8');
  const existingFm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  const body = stripFrontmatter(content);

  // Always rebuild from body + disk so progress counters reflect current state.
  // Returning cached frontmatter directly causes stale percent/completed_plans
  // when SUMMARY files were added after the last STATE.md write (#1589).
  // #3354: pass the stored total so the milestoned-but-unbounded withhold can
  // report the preserved value instead of omitting the key.
  // #3573: pass the STORED MILESTONE too (same parity reasoning) — otherwise the
  // roadmap-absent withhold never fires on this read surface and `state json`
  // reports the phase-directory count while the persisted file preserves the
  // stored total, exactly the write/read divergence #3354 closed for its shape.
  const storedMilestoneJson = typeof existingFm['milestone'] === 'string' ? existingFm['milestone'] : null;
  const built = buildStateFrontmatter(body, ctx, storedMilestoneJson, readStoredTotalPhases(existingFm), readStoredCompletedPhases(existingFm), readStoredTotalPlans(existingFm), readStoredCompletedPlans(existingFm), isMilestoneExplicitlyNull(existingFm));

  // ADR-3408 §8.5 / D3: route stopped_at / paused_at / status / current_phase /
  // current_phase_name / current_plan through the SAME `preserve-when-unchanged`
  // executor the write path uses (`applyPreserveWhenUnchanged`), instead of a
  // third private copy of the empty-only guards with no delta/staleness check
  // at all — the shape that let a stale-but-present body annotation always
  // beat a fresher curated frontmatter value in `state json` output (#3395's
  // shape outside the write seam).
  //
  // `cmdStateJson` never writes — it is one snapshot read, not a
  // before/after transform — so "did THIS write change the body source"
  // (the #1230 delta the executor consults) is definitionally "no": every
  // field's body source is passed as its own delta pre/post pair (the same
  // value twice). That is what makes the executor's rule resolve to
  // "restore the curated value whenever a real one exists" here — exactly
  // §8.5's "same terms as an empty derived value" extended to a present
  // one, i.e. the exact D3 fix. Deliberately scoped to only these six
  // fields (not the full `applyStatePreservation` dispatch loop): `progress`
  // (preserve-always) keeps its own `shouldPreserveExistingProgress`
  // cross-milestone rule below — a DIFFERENT policy that must survive this
  // change untouched — and `milestone`/`milestone_name`
  // (preserve-if-placeholder) are out of D3's scope entirely.
  if (existingFm) {
    const sessionScope = sessionFieldScope(body);
    const positionScope = matchCurrentPositionSection(body) ?? body;
    const bodyStoppedAt = stateExtractField(sessionScope, 'Stopped At') || stateExtractField(sessionScope, 'Stopped at');
    const bodyPausedAt = stateExtractField(sessionScope, 'Paused At');
    const bodyPhaseSource = stateExtractField(body, 'Phase');
    const bodyCurrentPhase = stateExtractField(body, 'Current Phase')
      ?? parseProsePhaseField(stateExtractField(positionScope, 'Phase'), resolvePhaseIdConvention(ctx), phaseDirectoryOptions(ctx)).phase;
    const bodyCurrentPlan = stateExtractField(body, 'Current Plan');
    const bodyStatus = stateExtractField(body, 'Status');
    // #3836: mirrors applyPostSyncPreservation's own derivation (state.cts
    // bodyDeltas, `last_activity_desc`) — the `Last Activity Description`
    // label, falling back to the prose `Last Activity:` line's parsed
    // description. Read-side twin of #3258's write-side wiring; this field is
    // `preserve-when-unchanged` per FIELD_CLASSIFICATION and was previously
    // absent from this read path entirely (never derived here, never in the
    // loop below), so a stale body annotation always beat a fresher curated
    // frontmatter value on every `state json` read.
    const bodyLastActivityRaw = stateExtractField(body, 'Last Activity') ?? stateExtractField(body, 'Last activity');
    const bodyLastActivityDesc = stateExtractField(body, 'Last Activity Description')
      ?? parseProseLastActivityField(bodyLastActivityRaw).description;

    const unchanged = (v: string | null): { pre: string | null; post: string | null } => ({ pre: v, post: v });
    const transitionCtx = {
      postFm: built,
      snapshot: existingFm,
      resync: true,
      deriveProgressKeys: false,
      bodyDeltas: {
        status: unchanged(bodyStatus),
        stopped_at: unchanged(bodyStoppedAt),
        paused_at: unchanged(bodyPausedAt),
        current_phase: unchanged(bodyCurrentPhase),
        current_plan: unchanged(bodyCurrentPlan),
        current_phase_name: unchanged(bodyPhaseSource),
        last_activity_desc: unchanged(bodyLastActivityDesc),
      },
      mutated: false,
    };
    // #3836: derive the field set from FIELD_CLASSIFICATION's
    // `preserve-when-unchanged` rows (single source of truth) instead of a
    // hand-typed literal that can drift from the table — this IS the fix,
    // not merely an addition of one more name to the literal.
    for (const field of stateTransitionMod.getPreserveWhenUnchangedFields()) {
      const cls = stateTransitionMod.getFieldClassification(field);
      if (cls) stateTransitionMod.applyPreserveWhenUnchanged(field, cls, transitionCtx);
    }
  }
  // Preserve curated cross-milestone aggregates when local disk scanning sees
  // only a narrower realized subset (#3242 Bug A). Stale lower counters still
  // rebuild from disk because they do not exceed the derived scan.
  if (existingFm && shouldPreserveExistingProgress(existingFm['progress'], built['progress'])) {
    built['progress'] = normalizeProgressNumbers(existingFm['progress']);
  }

  // #2567: guard the information-losing direction — a stale archive
  // "Last activity:" line must not surface as the current value. Mirrors the
  // syncStateFrontmatter guard so the read path agrees with the write path.
  preferNewerLastActivity(existingFm, built);

  output(built, raw, JSON.stringify(built, null, 2));
}

/**
 * 1-based position of the first incomplete plan (no SUMMARY, or a `status: blocked` one), when SOME
 * of the phase's plans are complete (a gap-closure re-entry: plans 1..17 are done and 18 and 19 are
 * the gap plans, #4945). `null` when no plan is complete yet, when every plan is, or when the phase
 * directory cannot be found: the phase then starts at plan 1, exactly as before. The list is the
 * phase locator's own, so this agrees with `init` and `phase-plan-index`.
 */
function firstPlanToRun(ctx: ProjectContext, phaseNumber: string | number): number | null {
  const located = phaseLocatorMod.findPhaseInternal(ctx, String(phaseNumber), undefined, phaseDirectoryOptions(ctx));
  if (!located || !located.found) return null;
  // A folder that lists only in part still answers with what was listed.
  const { ordinal, total, openPlans } = phasePlanPosition(path.resolve(ctx.projectRoot, located.directory));
  return openPlans.length === 0 || openPlans.length === total ? null : ordinal;
}

function statePhaseReadContext(ctx: ProjectContext): StatePhaseReadContext {
  return { convention: resolvePhaseIdConvention(ctx), directoryContext: phaseDirectoryOptions(ctx) };
}

/** The start of a `Phase` line as any layout writes it: plain, bold, list item or table row. */
const STATE_PHASE_LINE_RE = /^[ \t]*(?:[-*+][ \t]+|\|[ \t]*)?(?:\*\*)?Phase(?:\*\*)?[ \t]*[:|]/im;

/** A line break or another control character, which no one-line value holds. */
const STATE_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;

/**
 * #7461: the id and name a phase command was given, judged before anything is
 * read: no control character, both trimmed, a blank name is none.
 */
function statePhaseArguments(
  verb: string, phaseNumber: string | number | null | undefined, phaseName?: string | null,
): { phase: string; name: string | null } {
  if (phaseNumber == null || String(phaseNumber).trim() === '') {
    error('phase required (--phase <N>)');
  }
  for (const [flag, value] of [['--phase', phaseNumber], ['--name', phaseName]] as const) {
    if (value != null && STATE_CONTROL_RE.test(String(value))) {
      error(`state ${verb}: ${flag} must be a single line with no control character`, ERROR_REASON.USAGE);
    }
  }
  // A phase id has no surrounding spaces; only the output's `phase` keeps the argument as given.
  return { phase: String(phaseNumber).trim(), name: phaseName?.trim() || null };
}

/** A phase that is no id can stand on no line, so there is nothing to move to. */
function assertStatePhaseId(verb: string, ctx: ProjectContext, phase: string): void {
  if (statePhaseId(phase, statePhaseReadContext(ctx), phase) !== null) return;
  error(`state ${verb} refused: --phase ${formatDiagnosticToken(phase)} is not a phase id, so no line of STATE.md `
    + 'can name it. Nothing was written.', ERROR_REASON.USAGE);
}

/** The name ROADMAP.md has for `phase`, by the lookup of `roadmap get-phase`. */
function roadmapPhaseName(ctx: ProjectContext, phase: string): string | null {
  let found: { found?: boolean; phase_name?: unknown };
  try {
    found = lookupRoadmapPhase(ctx, phase);
  } catch (err) {
    return error('Failed to read ROADMAP.md: ' + (err as Error).message);
  }
  const name = found.found === true && typeof found.phase_name === 'string' ? found.phase_name.trim() : '';
  if (STATE_CONTROL_RE.test(name)) {
    error(`state refused: the name ROADMAP.md has for phase ${formatDiagnosticToken(phase)} holds a control character: `
      + `${formatDiagnosticToken(name)}; pass --name. Nothing was written.`);
  }
  // A table row without a name answers `Phase N`, which is no name.
  return name === '' || /^Phase\s+[A-Za-z0-9_.-]+$/i.test(name) ? null : name;
}

/**
 * The name that goes with `phase`, and whether the pointer leaves another phase
 * (or none). A given name wins. With the same number the file's name stays; with
 * a new one the name is ROADMAP.md's or there is none.
 */
function resolvePhaseName(
  content: string,
  statePath: string,
  phase: string,
  given: string | null | undefined,
  ctx: ProjectContext,
): { name: string | null; moves: boolean } {
  const fm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  const body = maskClosedFences(stripFrontmatter(content));
  const read = statePhaseReadContext(ctx);
  const subject = stateSubjectPhase(phase, read);
  const { position: on } = statePointerPhases(fm, body, read, subject);
  const moves = on.length === 0 || on.some((pointer) => !sameStatePhase(pointer, subject, read));
  if (typeof given === 'string' && given.trim() !== '') return { name: given, moves };
  const isName = (value: unknown): value is string => (
    typeof value === 'string' && value.trim() !== '' && !phaseIdMod.isPlannedPhaseStatusPhrase(value)
  );
  if (moves) {
    // The key may already name this phase while a stale line does not: its name is then this phase's.
    const key = statePhaseId(fm['current_phase'], read, subject);
    const keyed = key !== null && sameStatePhase(key, subject, read)
      && statePointerPhases(fm, body, read, subject).all.includes(key);
    const own = keyed && isName(fm['current_phase_name']) ? fm['current_phase_name'].trim() : null;
    return { name: own ?? roadmapPhaseName(ctx, phase), moves };
  }
  const position = sliceCurrentPositionSection(body) ?? '';
  const stored = [
    fm['current_phase_name'],
    stateExtractField(body, 'Current Phase Name'),
    parsePhaseFromProse(stateExtractField(position, 'Phase')).name,
  ].find(isName);
  return { name: stored?.trim() ?? null, moves };
}

/**
 * `current_phase` where it must be stated: the id the lines are written with,
 * whole and in the same text. Nothing is stated where no line names a phase, or
 * where the sync composes that from the lines itself.
 */
function statePhaseKey(
  preFm: Record<string, unknown>, post: string, id: string, read: StatePhaseReadContext,
): Record<string, string> {
  const visible = maskClosedFences(stripFrontmatter(post));
  const header = stateExtractField(visible, 'Current Phase');
  const source = header ?? stateExtractField(sliceCurrentPositionSection(visible) ?? '', 'Phase');
  if (statePhaseId(source, read, id) === null) return {};
  const key = preFm['current_phase'];
  const stored = typeof key === 'string' || typeof key === 'number' ? String(key) : null;
  // The sync takes a `Current Phase` line's whole value, and the number a `Phase` line starts with.
  const composed = header !== null ? header.trim() : parseProsePhaseField(source, read.convention, read.directoryContext).phase;
  return composed === id && (stored === null || stored === id) ? {} : { current_phase: id };
}

/** The frontmatter and the lines that hold a phase operation's number and name, as they must read. */
function settlePhaseIdentity(
  pre: string,
  post: string,
  statePath: string,
  phase: string,
  { name, moves }: { name: string | null; moves: boolean },
  marker: 'EXECUTING' | 'READY TO EXECUTE',
  ctx: ProjectContext,
): { authoritativeFm: Record<string, unknown>; required: stateTransitionMod.StateFieldAssertion[]; hint?: string } {
  const preFm = extractFrontmatter(pre, statePath) as Record<string, unknown>;
  const body = maskClosedFences(stripFrontmatter(post));
  const read = statePhaseReadContext(ctx);
  const authoritativeFm: Record<string, unknown> = statePhaseKey(preFm, post, phase, read);
  const required: stateTransitionMod.StateFieldAssertion[] = [];
  const hints: string[] = [];
  const line = stateExtractField(body, 'Current Phase Name');
  if (name !== null) {
    authoritativeFm['current_phase_name'] = name;
    required.push({ field: 'current_phase_name', target: 'frontmatter', value: name, requirement: 'required' });
    if (line !== null) required.push({ field: 'Current Phase Name', value: name, requirement: 'required' });
  } else if (moves) {
    authoritativeFm['current_phase_name'] = null;
    if (line !== null && line !== '') {
      required.push({ field: 'Current Phase Name', value: '', requirement: 'required' });
      hints.push(`pass --name: ROADMAP.md names no phase ${formatDiagnosticToken(phase)}, and the \`Current Phase Name\` `
        + 'line would keep the old name');
    }
  }
  // The `Phase` line, where there is one, holds the whole value: number, name and marker.
  const position = sliceCurrentPositionSection(body) ?? '';
  const written = stateExtractField(position, 'Phase');
  const value = `${phase}${name === null ? '' : ` (${name})`} — ${marker}`;
  if (written !== null) {
    required.push({ field: 'Phase', section: { heading: 'Current Position' }, within: true, value, requirement: 'required' });
  }
  if (written === null
    ? statePointerPhases({}, body, read, stateSubjectPhase(phase, read)).all.length === 0
    : !written.includes(value)) {
    // What to do depends on the `Phase` line the file had before, in any form: a list item and a table row count.
    const had = STATE_PHASE_LINE_RE.exec(sliceCurrentPositionSection(maskClosedFences(stripFrontmatter(pre))) ?? '')?.[0];
    if (had === undefined) {
      hints.push('no line of STATE.md names the phase; add a `Phase:` line under `## Current Position`');
    } else {
      hints.push(name?.includes('|') && had.includes('|')
        ? 'the name holds `|`, which a table row cannot hold; pass a --name without it'
        : 'the `Phase` line could not be rewritten; write that line as `Phase: <number>`, at the start of the line');
    }
  }
  return { authoritativeFm, required, ...(hints.length > 0 ? { hint: hints.join('; ') } : {}) };
}

/**
 * Takes the milestone claim. `claim.restore`, set before the claim is written,
 * puts the file back (the same bytes, or no file), and only while it holds what
 * this call wrote: a conflict writes nothing, and a later change is another's.
 */
function claimMilestoneForBegin(
  ctx: ProjectContext, phase: string, claim: { restore?: () => void } | undefined,
): ReturnType<typeof milestoneLockMod.claimMilestonePhase> {
  const claimPath = path.join(planningDir(ctx), milestoneLockMod.MILESTONE_LOCK_FILENAME);
  const prior = platformReadBytesSync(claimPath);
  let conflicted = false;
  let written: Buffer | null | undefined;
  const restore = (): void => {
    if (conflicted) return;
    if (written !== undefined && !(written !== null && platformReadBytesSync(claimPath)?.equals(written))) return;
    try {
      if (prior === null) fs.unlinkSync(claimPath);
      else fs.writeFileSync(claimPath, prior);
    } catch {
      // Best effort: the claim is advisory and expires on its own.
    }
  };
  if (claim) claim.restore = restore;
  try {
    const conflict = milestoneLockMod.claimMilestonePhase(ctx, phase, undefined, phaseDirectoryOptions(ctx));
    conflicted = conflict !== null;
    written = platformReadBytesSync(claimPath);
    if (conflict) milestoneLockMod.warnMilestoneConflict(conflict, `state.begin-phase ${phase}`);
    return conflict;
  } catch (err) {
    restore();
    throw err;
  }
}

function beginPhaseUnderLock(
  content: string,
  statePath: string,
  change: Extract<StatePhaseOperation, { op: 'begin-phase' }>,
  ctx: ProjectContext,
): StatePhaseOpResult {
  const { phase } = change;
  const identity = resolvePhaseName(content, statePath, phase, change.name, ctx);
  const intent: StateTransitionIntent = {
    kind: 'beginPhase',
    phaseNumber: phase,
    phaseName: identity.name,
    planCount: change.plans ?? null,
    // #4945: a gap-closure re-entry starts at the first plan still to run, not at plan 1.
    startPlan: firstPlanToRun(ctx, phase),
  };
  const read = statePhaseReadContext(ctx);
  // #6399: `plans_no_line` comes first, with its own reason, ahead of the claim.
  let result: StateTransitionResult;
  try {
    result = transitionCore(content, intent, { clock: realClock, sourcePath: statePath, phaseRead: read });
  } catch (err) {
    if (err instanceof StatePlansNoLineError) error(err.message, ERROR_REASON.STATE_PLANS_NO_LINE);
    throw err;
  }
  const resumed = Boolean(result.data?.['resumed']);
  let next = result.content;
  if (resolvePhaseIdConvention(ctx) === 'bracket') {
    const display = phaseDisplayFor(ctx, phase);
    if (result.updated.includes('Last Activity Description')) {
      next = replaceStateBodyField(next, statePath, 'Last Activity Description', `${display} ${PHASE_ACTIVITY.started}`);
    }
    if (result.updated.includes('Current focus')) {
      next = replaceStateBodyField(next, statePath, 'Current focus', identity.name ? `${display} — ${identity.name}` : display);
    }
    const today = realClock.localToday();
    const suffix = resumed ? `${PHASE_ACTIVITY.resumed} (wave continue)` : PHASE_ACTIVITY.started;
    next = replaceCurrentPositionFieldValue(
      next, statePath, 'Last Activity', `${today} — Phase ${phase} ${suffix}`, `${today} — ${display} ${suffix}`,
    );
  }
  // #3127: a resume keeps the mid-flight name, so no name is settled for it.
  const settled = resumed
    ? { authoritativeFm: statePhaseKey(extractFrontmatter(content, statePath), next, phase, read) }
    : settlePhaseIdentity(content, next, statePath, phase, identity, 'EXECUTING', ctx);
  const { hint, ...rest } = settled as ReturnType<typeof settlePhaseIdentity>;
  // A resume writes no name, so it reports the one the file holds.
  const phaseName = resumed ? resolvePhaseName(content, statePath, phase, null, ctx).name : identity.name;
  // #3311: begin-phase is the claim point. Under the STATE.md lock, so two calls
  // cannot both read "no claim"; a write that is refused puts the file back.
  // Last, so nothing else here fails with the claim taken.
  const conflict = claimMilestoneForBegin(ctx, phase, change.claim);
  return {
    content: next,
    updated: result.updated,
    ...rest,
    data: {
      transitioned: result.updated,
      phase_name: phaseName,
      milestone_conflict: conflict,
      ...(hint !== undefined ? { hint } : {}),
    },
  };
}

function plannedPhaseUnderLock(
  content: string,
  statePath: string,
  change: Extract<StatePhaseOperation, { op: 'planned-phase' }>,
  ctx: ProjectContext,
): StatePhaseOpResult {
  const { phase } = change;
  const identity = resolvePhaseName(content, statePath, phase, change.name, ctx);
  const result = transitionCore(
    content,
    { kind: 'plannedPhase', phaseNumber: phase, phaseName: identity.name, planCount: change.plans ?? null },
    { clock: realClock, sourcePath: statePath, phaseRead: statePhaseReadContext(ctx) },
  );
  const kept = result.data?.['current_phase_kept'];
  if (typeof kept === 'string') {
    // #6509: another phase is executing, so only the planned entry is written and no pointer moves.
    const planned = stateExtractField(stripFrontmatter(result.content), 'Also planned');
    return {
      content: result.content,
      updated: result.updated,
      pointerMove: null,
      // With no section there is no place for the entry, and the write is refused.
      required: [{ field: 'Also planned', value: planned ?? `Phase ${phase}`, requirement: 'required' }],
      data: {
        transitioned: result.updated,
        current_phase_kept: kept,
        ...(planned === null
          ? { hint: `phase ${formatDiagnosticToken(kept)} is executing; add a \`## Current Position\` section to hold the planned entry` }
          : {}),
      },
    };
  }
  let next = result.content;
  if (resolvePhaseIdConvention(ctx) === 'bracket') {
    const display = phaseDisplayFor(ctx, phase);
    if (result.updated.includes('Last Activity Description')) {
      next = replaceStateBodyField(
        next, statePath, 'Last Activity Description', `${display} ${PHASE_ACTIVITY.planned} — ${change.plans || '?'} plans ready`,
      );
    }
    const today = realClock.localToday();
    next = replaceCurrentPositionFieldValue(
      next, statePath, 'Last Activity', `${today} — Phase ${phase} ${PHASE_ACTIVITY.planned}`,
      `${today} — ${display} ${PHASE_ACTIVITY.planned}`,
    );
  }
  const { hint, ...rest } = settlePhaseIdentity(content, next, statePath, phase, identity, 'READY TO EXECUTE', ctx);
  return {
    content: next,
    updated: result.updated,
    ...rest,
    data: { transitioned: result.updated, ...(hint !== undefined ? { hint } : {}) },
  };
}

function completePhaseUnderLock(
  content: string,
  statePath: string,
  change: Extract<StatePhaseOperation, { op: 'complete-phase' }>,
  ctx: ProjectContext,
): StatePhaseOpResult {
  // Bug #1255: operate on the body only, so the frontmatter `status:` key cannot shadow the body Status field.
  const { existingFm, body: initialBody, reassemble } = stateTransitionMod.beginFrontmatterReassembly(content, statePath);
  let body = initialBody;
  const read = statePhaseReadContext(ctx);
  const subject = stateSubjectPhase(change.phase, read);
  const { stored } = statePointerPhases(existingFm, body, read, subject);
  // #3489: the project moved past this phase, so marking it complete again would roll STATE.md back.
  if (stored !== null && !sameStatePhase(stored, subject, read)) {
    return { content, updated: [], pointerMove: null, data: { superseded: true } };
  }
  // The id is written as the file records that phase (`11-01` for `11`, `05` for `5`), in every place.
  // Where only the letter case differs, the id given is written.
  const phase = stored !== null && stored.toUpperCase() !== change.phase.toUpperCase() ? stored : change.phase;
  const display = phaseDisplayFor(ctx, phase);
  const today = realClock.localToday();
  const fields: string[] = [];
  const write = (field: string, value: string): void => {
    const next = stateReplaceField(body, field, value);
    if (next === null) return;
    body = next;
    fields.push(field);
  };
  write('Status', `Phase ${phase} complete`);
  write('Last Activity', today);
  write('Last Activity Description', `${display} ${PHASE_ACTIVITY.completed}`);
  // A `Current Phase` line whose text is not the id takes it.
  const current = stateExtractField(maskClosedFences(body), 'Current Phase');
  if (current !== null && (numberedIdAsWritten(current, read) ?? statePhaseId(current, read, subject)) !== phase) {
    write('Current Phase', phase);
  }

  const sections: string[] = [];
  let phaseLine = false;
  const span = stateTransitionMod.locateCurrentPosition(body);
  if (span !== null) {
    let position = body.slice(span.start, span.end);
    // Each line by its plain form, else by its pipe-table row (#1255).
    const line = (plain: RegExp, text: string, field: string, value: string): boolean => {
      // Matched outside code fences; the mask keeps every offset.
      const found = plain.exec(maskClosedFences(position));
      const next = found
        ? position.slice(0, found.index) + text + position.slice(found.index + found[0].length)
        : stateReplaceField(position, field, value);
      if (next !== null) position = next;
      return next !== null;
    };
    phaseLine = line(/^Phase:.*$/m, `Phase: ${phase} — COMPLETE`, 'Phase', `${phase} — COMPLETE`);
    line(/^Status:.*$/m, `Status: Phase ${phase} complete`, 'Status', `Phase ${phase} complete`);
    const activity = `${today} — ${display} ${PHASE_ACTIVITY.completed}`;
    line(/^Last activity:.*$/im, `Last activity: ${activity}`, 'Last Activity', activity);
    body = body.slice(0, span.start) + position + body.slice(span.end);
    sections.push('Current Position');
  }

  // #3835: this write replaces the line the name is read from, so the curated name is carried.
  const curated = existingFm['current_phase_name'];
  // The completion is stated in what the file has. With neither line, `Status` is what does not land.
  const hasStatus = stateExtractField(maskClosedFences(body), 'Status') !== null;
  const required: stateTransitionMod.StateFieldAssertion[] = [];
  if (hasStatus || !phaseLine) required.push({ field: 'Status', value: `Phase ${phase} complete`, requirement: 'required' });
  if (phaseLine) {
    required.push({
      field: 'Phase', section: { heading: 'Current Position' }, within: true,
      value: `${phase} — COMPLETE`, requirement: 'required',
    });
  }
  const next = reassemble(body);
  const authoritativeFm: Record<string, unknown> = {
    ...(typeof curated === 'string' && curated.trim().length > 0 ? { current_phase_name: curated } : {}),
    ...statePhaseKey(existingFm, next, phase, read),
  };
  return {
    content: next,
    updated: fields,
    ...(Object.keys(authoritativeFm).length > 0 ? { authoritativeFm } : {}),
    required,
    ...(statePointerPhases(existingFm, initialBody, read, subject).all.length === 0 ? { pointerMove: null } : {}),
    data: {
      sections,
      fields,
      ...(hasStatus || phaseLine ? {} : { hint: 'add a `Status:` line to STATE.md, or a `Phase:` line under `## Current Position`' }),
    },
  };
}

/** The frontmatter keys a phase operation writes. */
function statePhaseOpKeys(op: string | undefined): string[] {
  const keys = ['current_phase', 'current_phase_name', 'status', 'last_activity', 'last_activity_desc'];
  return op === 'begin-phase' ? [...keys, 'current_plan'] : keys;
}

/**
 * What a phase operation's command declares. Each value is worked out under the
 * lock, so none has a prior; what must land is settled there too.
 */
function statePhaseAssertions(fields: string[], op: StatePhaseOperation['op']): stateTransitionMod.StateFieldAssertion[] {
  return [
    ...fields.map((field) => ({ field, requirement: 'best-effort' as const, prior: 'none' as const })),
    {
      field: 'Current Position', target: 'section' as const, section: { heading: 'Current Position' },
      requirement: 'best-effort' as const, prior: 'none' as const,
    },
    ...statePhaseOpKeys(op).map((field) => ({ field, target: 'frontmatter' as const, requirement: 'best-effort' as const, prior: 'none' as const })),
  ];
}

/**
 * Update STATE.md when a new phase begins execution.
 * Updates body text fields (Current focus, Status, Last Activity, Current Position)
 * and synchronizes frontmatter via writeStateMd.
 * Fixes: #1102 (plan counts), #1103 (status/last_activity), #1104 (body text).
 */
function cmdStateBeginPhase(ctx: ProjectContext, phaseNumber: string | number | null | undefined, phaseName: string | null | undefined, planCount: number | null | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateBeginPhase');
  // #4138: `--phase` is this verb's one required argument, and an invocation
  // that names no phase must fail closed BEFORE any read-modify-write runs —
  // previously the missing flag flowed through as null and the transition
  // serialised `String(null)` into the body (`Phase: null — EXECUTING`,
  // `Status: Executing Phase null`, `last_activity_desc: Phase null execution
  // started`) while the post-sync frontmatter rebuild dropped current_phase /
  // current_phase_name entirely, so a single argument-less call un-set the
  // phase identity. The guard mirrors the sibling usage errors that already
  // exit non-zero (`state update`'s "field and value required", the router's
  // "unexpected positional argument" / "Invalid --plans value"), NOT
  // `cmdStateMilestoneSwitch`'s `output({error})` form, which exits 0 — the
  // issue's Expected is explicit: "Exit non-zero with a usage message and
  // write nothing." Empty and whitespace-only values are the same missing
  // argument (CONTRIBUTING.md CLI matrix); a flag-shaped `--phase --name x`
  // resolves to null in parseNamedArgs and lands here too. Runs before the
  // STATE.md existence check so argument validation always precedes I/O, and
  // before claimMilestonePhase so no phase-"null" milestone claim is taken.
  const { phase, name } = statePhaseArguments('begin-phase', phaseNumber, phaseName);
  if (resolvePhaseIdConvention(ctx) === 'bracket'
    && (phase.startsWith('[') || phase.includes('-'))) {
    error('state begin-phase --phase requires a bare phase number such as 02; qualified ids are not accepted.', ERROR_REASON.USAGE);
  }
  assertStatePhaseId('begin-phase', ctx, phase);
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) {
    output({ error: 'STATE.md not found' }, raw, undefined);
    return;
  }

  const claim: { restore?: () => void } = {};
  const divergedFields: string[] = [];
  // ADR-3473 §8.7 (#3872): caller-allocated out-param, filled with the
  // transaction's own pre-write snapshot + body by `applyPostSyncPreservation`.
  const preWriteState: StatePreWriteSnapshot = {};
  const result = writeStateDeclared('begin-phase', ctx, statePath, {
    assertions: statePhaseAssertions(
      ['Status', 'Last Activity', 'Last Activity Description', 'Current Phase', 'Current Phase Name', 'Current Plan',
        'Total Plans in Phase', 'Current focus', 'Plan'], 'begin-phase',
    ),
    subject: { kind: 'phase', ref: phase },
    pointerMove: 'enter',
    changes: [{ op: 'begin-phase', phase, name, plans: planCount ?? null, claim }],
  }, { preWriteState, divergedFields, onWriteFailure: () => claim.restore?.() });

  // ADR-3408 §8.4 (D4): the transition's own list, reconciled against the bytes on disk.
  const updated = reconcileReportedFields(statePath, preWriteState, result.data['transitioned'] as string[], divergedFields);
  output(
    {
      updated,
      phase: phaseNumber,
      phase_name: result.data['phase_name'] || null,
      plan_count: planCount || null,
      milestone_conflict: result.data['milestone_conflict'],
    },
    raw,
    updated.length > 0 ? 'true' : 'false',
  );
  // #3227: publish only when STATE.md was written.
  if (result.written) publishStateContract(ctx);
}

/**
 * Write a WAITING.json signal file when GSD hits a decision point.
 * External watchers (fswatch, polling, orchestrators) can detect this.
 * File is written to .planning/WAITING.json (or .gsd/WAITING.json if .gsd exists).
 * Fixes #1034.
 */
function cmdSignalWaiting(ctx: ProjectContext, type: string | undefined, question: string | undefined, options: string | undefined, phase: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdSignalWaiting');
  const cwd = ctx.projectRoot;
  const gsdDir = fs.existsSync(path.join(cwd, '.gsd')) ? path.join(cwd, '.gsd') : planningDir(ctx);
  const waitingPath = path.join(gsdDir, 'WAITING.json');

  const signal = {
    status: 'waiting',
    type: type || 'decision_point',
    question: question || null,
    options: options ? options.split('|').map(o => o.trim()) : [],
    since: realClock.nowIso(),
    phase: phase || null,
  };

  try {
    platformEnsureDir(gsdDir);
    platformWriteSync(waitingPath, JSON.stringify(signal, null, 2));
    output({ signaled: true, path: waitingPath }, raw, 'true');
  } catch (e) {
    output({ signaled: false, error: (e as Error).message }, raw, 'false');
  }
}

/**
 * Remove the WAITING.json signal file when user answers and agent resumes.
 */
function cmdSignalResume(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdSignalResume');
  const cwd = ctx.projectRoot;
  const paths = [
    path.join(cwd, '.gsd', 'WAITING.json'),
    path.join(planningDir(ctx), 'WAITING.json'),
  ];

  let removed = false;
  for (const p of paths) {
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); removed = true; } catch { /* intentionally empty */ }
    }
  }

  output({ resumed: true, removed }, raw, removed ? 'true' : 'false');
}

// ─── Gate Functions (STATE.md consistency enforcement) ────────────────────────

/**
 * Find the character offset where the FIRST GFM table whose header is a
 * superset of `required` column names begins (order-independent; extra
 * columns tolerated) — the position-aware counterpart to markdown-table's
 * `findTableWithColumns`, used to scope `updateTableCell` (which always
 * operates on "the first table in its input") to the RIGHT table when an
 * unrelated earlier table (that doesn't itself name every required column)
 * may precede it in the same document. Returns `null` when no such table is
 * found. Never trips the table-regex fingerprint (no `[^|]` cell-capture
 * class) and never throws.
 *
 * Ragged-tolerant (#2245 Blocker 2): accepts the offset the moment a HEADER
 * line names every required column — it deliberately does NOT additionally
 * require `parseMarkdownTable(text.slice(m.index)).ok`, which validates every
 * DATA row's cell count. A ragged sibling row anywhere in the table used to
 * make that whole-table parse fail, so the offset came back `null` and the
 * caller's `updateTableCell` calls (which scope to this offset) never even
 * ran against an otherwise-perfectly-findable row.
 */
function findTableStartOffset(text: string, required: string[]): number | null {
  const lineRe = /^[ \t]*\|.*\|[ \t]*$/gm;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(text)) !== null) {
    const trimmed = m[0].trim();
    const cols = trimmed.replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (required.every((rq) => cols.includes(rq))) {
      return m.index;
    }
  }
  return null;
}

/**
 * Update the ## Performance Metrics section in STATE.md content.
 * Increments Velocity totals and upserts a By Phase table row.
 * Returns modified content string.
 */
function updatePerformanceMetricsSection(content: string, ctx: ProjectContext, phaseNum: string | number, planCount: number, summaryCount: number): string {
  requireProjectContext(ctx, 'updatePerformanceMetricsSection');
  // By Phase table — upsert the row for THIS phase FIRST. The velocity total is then
  // DERIVED from the table's Plans column so it stays idempotent on re-run: completing
  // the same phase again upserts the same row, so the column sum is stable. The previous
  // blind-add (prevTotal + summaryCount) re-read the cumulative total each call and
  // double-counted on every re-run. (#1582)
  //
  // Located by column NAME via the markdown-table seam (ADR-2143 §7) —
  // supersedes the prior module-level byPhaseTablePattern regex for the
  // existence/lookup half of this logic.
  const byPhaseCols = ['Phase', 'Plans', 'Total', 'Avg/Plan'];
  // Ragged-tolerant (#2245 Blocker 2): scope to the table's start offset
  // (findTableStartOffset — itself now ragged-tolerant, see above) rather
  // than gating existence/lookup on findTableWithColumns, which requires the
  // WHOLE table to parse — a ragged row for a DIFFERENT phase used to
  // silently no-op every phase's upsert.
  const tableStart = findTableStartOffset(content, byPhaseCols);
  if (tableStart !== null) {
    // Match the existing row for this phase, tolerating leading-zero padding in either
    // direction (#1659): canonicalize a numeric phase to its integer form so a seeded
    // "| 05 |" row is upserted (not duplicated) by `phase complete 5`, and vice-versa.
    const phaseNumStr = String(phaseNum);
    const canonCell = /^\d+$/.test(phaseNumStr) ? `0*${Number(phaseNumStr)}` : escapeRegex(phaseNumStr);
    const phaseCellRe = new RegExp(`^${canonCell}$`, 'i');
    const rowMatch = (row: Record<string, string>): boolean => phaseCellRe.test((row['Phase'] ?? '').trim());

    const before = content.slice(0, tableStart);
    let tableText = content.slice(tableStart);

    // Ragged-tolerant existence probe: a no-op updateTableCell write on the
    // identifying "Phase" column (its own tolerant row scan) decides whether
    // this phase's row already exists, without requiring every OTHER row in
    // the table to also parse cleanly.
    let rowExists = false;
    const existsProbe = updateTableCell(tableText, rowMatch, 'Phase', (current) => {
      rowExists = true;
      return current;
    });
    void existsProbe;

    if (rowExists) {
      // Update existing row — one updateTableCell call per column (Phase
      // itself may also change shape, e.g. "05" -> "5" per #1659).
      const phaseResult = updateTableCell(tableText, rowMatch, 'Phase', ` ${phaseNum} `);
      if (phaseResult.ok) tableText = phaseResult.value;
      const plansResult = updateTableCell(tableText, rowMatch, 'Plans', ` ${summaryCount} `);
      if (plansResult.ok) tableText = plansResult.value;
      const totalResult = updateTableCell(tableText, rowMatch, 'Total', ' - ');
      if (totalResult.ok) tableText = totalResult.value;
      const avgResult = updateTableCell(tableText, rowMatch, 'Avg/Plan', ' - ');
      if (avgResult.ok) tableText = avgResult.value;

      content = before + tableText;
    } else {
      // Row doesn't exist — INSERT a new row. Row insertion (unlike a cell
      // update) is outside updateTableCell's scope (ADR-2143 §7 Phase 4);
      // `insertTableRow` (markdown-table.cjs) is its name-addressed,
      // header-order-agnostic sibling (#2245 audit: this used to locate the
      // table via `byPhaseTablePattern`, a canonical-column-ORDER-only regex,
      // and build the row as a hardcoded positional literal — so a reordered/
      // superset By-Phase header, already tolerated above by
      // findTableStartOffset and read by-NAME in the update/sum halves,
      // silently inserted NOTHING).
      //
      // Drop a lone all-placeholder row first (e.g. the freshly-scaffolded
      // "| - | - | - | - |" seed row) — same convention the prior
      // canonical-order path used, generalized to any column order/count:
      // a row whose every PRESENT cell is "-" is the placeholder.
      const placeholderRow = (row: Record<string, string>): boolean =>
        Object.values(row).every((cell) => cell.trim() === '-');
      const withoutPlaceholder = deleteTableRow(tableText, placeholderRow);
      if (withoutPlaceholder.ok) tableText = withoutPlaceholder.value;

      // Map the By-Phase values onto the table's ACTUAL header columns by
      // NAME — an unrecognized column (a superset header) falls back to "-",
      // insertTableRow's default.
      const valueFor = (col: string): string | undefined => {
        if (col === 'Phase') return String(phaseNum);
        if (col === 'Plans') return String(summaryCount);
        if (col === 'Total' || col === 'Avg/Plan') return '-';
        return undefined;
      };
      const insertResult = insertTableRow(tableText, valueFor);
      if (insertResult.ok) tableText = insertResult.value;

      content = before + tableText;
    }
  }

  // Velocity: Total plans completed — DERIVED as the sum of the By-Phase Plans column
  // across all data rows. Idempotent by construction (re-running phase complete upserts
  // the same row → same sum) and self-healing (a hand-edited inflated total is corrected
  // to the true sum on the next completion). When the By-Phase table is absent, leave the
  // velocity total unchanged rather than guess. (#1582)
  //
  // Ragged-tolerant AND name-addressed (#2245 audit): each data row is split via
  // `splitTableRow` and its "Plans" cell located by the HEADER's own column
  // order (not a fixed ordinal), so a reordered/superset By-Phase header is
  // summed correctly instead of silently reading the wrong cell. A row that's
  // too short to physically contain the "Plans" column is skipped, not
  // treated as an error — mirrors updateTableCell's ragged-row tolerance
  // (a hand-edited/ragged row for one phase must not blank out the derived
  // total for every phase). Still scoped via findTableStartOffset so the RIGHT
  // table is summed when an earlier unrelated table also has a "Phase"
  // column (#2012).
  if (/Total plans completed:\s*(\d+|\[N\])/.test(content)) {
    const sumTableStart = findTableStartOffset(content, byPhaseCols);
    if (sumTableStart !== null) {
      const tableLines = content.slice(sumTableStart).split(/\r?\n/);
      const headerCells = splitTableRow(tableLines[0] ?? '');
      const plansIdx = headerCells.indexOf('Plans');
      let sum = 0;
      if (plansIdx !== -1) {
        // The delimiter row is skipped by NAME (isDelimiterRow), not by a
        // hardcoded "always line index 1" assumption, so this stays
        // self-consistent with the ragged-tolerant read below.
        const delimiterCells = splitTableRow(tableLines[1] ?? '');
        const dataStart = isDelimiterRow(delimiterCells) ? 2 : 1;
        for (const row of tableLines.slice(dataStart)) {
          if (!row.trim().startsWith('|')) break;
          const cells = splitTableRow(row);
          if (plansIdx < cells.length && /^\d+$/.test(cells[plansIdx])) {
            sum += parseInt(cells[plansIdx], 10);
          }
        }
      }
      content = content.replace(
        /Total plans completed:\s*(\d+|\[N\])/,
        `Total plans completed: ${sum}`,
      );
    }
  }

  return content;
}

/**
 * Gate 3a: Record state after plan-phase completes.
 * Updates Status to "Ready to execute", Total Plans, Last Activity.
 */
function cmdStatePlannedPhase(ctx: ProjectContext, phaseNumber: string | number | null | undefined, phaseName: string | null | undefined, planCount: number | null | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStatePlannedPhase');
  // #4383: mirror begin-phase's command-boundary guard. A missing phase must
  // fail before even looking up STATE.md so no invalid invocation can enter
  // the read-modify-write path and serialize a null/blank phase identity.
  const { phase, name } = statePhaseArguments('planned-phase', phaseNumber, phaseName);
  assertStatePhaseId('planned-phase', ctx, phase);
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) {
    output({ error: 'STATE.md not found' }, raw, undefined);
    return;
  }

  const divergedFields: string[] = [];
  // ADR-3473 §8.7 (#3872): caller-allocated out-param, filled with the
  // transaction's own pre-write snapshot + body by `applyPostSyncPreservation`.
  const preWriteState: StatePreWriteSnapshot = {};
  const written = writeStateDeclared('planned-phase', ctx, statePath, {
    assertions: statePhaseAssertions(
      ['Status', 'Last Activity', 'Last Activity Description', 'Current Phase', 'Current Phase Name',
        'Total Plans in Phase', 'Also planned'], 'planned-phase',
    ),
    subject: { kind: 'phase', ref: phase },
    pointerMove: 'enter',
    changes: [{ op: 'planned-phase', phase, name, plans: planCount ?? null }],
    // #500 RC1: plan-phase must not re-derive milestone-wide progress.* from a half-planned disk snapshot.
    sync: { resync: false, deriveProgressKeys: true },
  }, { preWriteState, divergedFields });

  // ADR-3408 §8.4 (D4): the transition's own list, reconciled against the bytes on disk.
  const updated = reconcileReportedFields(statePath, preWriteState, written.data['transitioned'] as string[], divergedFields);
  // #6509: set when a different phase is executing and this one was only recorded as planned.
  const keptPhase = written.data['current_phase_kept'];
  output(
    { updated, phase: phaseNumber, plan_count: planCount, ...(typeof keptPhase === 'string' ? { current_phase_kept: keptPhase } : {}) },
    raw,
    updated.length > 0 ? 'true' : 'false',
  );
  // #3227: publish only when STATE.md was written.
  if (written.written) publishStateContract(ctx);
}

/**
 * Bug #2630: reset STATE.md for a new milestone cycle.
 * Stomps frontmatter milestone/milestone_name/status/progress AND rewrites
 * the Current Position body. Preserves Accumulated Context.
 * Symmetric with the SDK `stateMilestoneSwitch` handler.
 */
function cmdStateMilestoneSwitch(ctx: ProjectContext, version: string | undefined, name: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateMilestoneSwitch');
  if (!version || !String(version).trim()) {
    output({ error: 'milestone required (--milestone <vX.Y>)' }, raw, undefined);
    return;
  }
  const resolvedName = (name && String(name).trim()) || 'milestone';
  const statePath = planningPaths(ctx).state;

  // ADR-1769 Phase 4: dispatches to the STATE.md Transition Module. The reset
  // policy (frontmatter rebuild + Current Position body reset) is the pure
  // `milestoneSwitchCore` in src/state-transition.cts. acquireStateLock +
  // platformWriteSync are retained (NOT readModifyWriteStateMd) because
  // milestoneSwitch rebuilds frontmatter directly and must not run the
  // steady-state syncStateFrontmatter post-sync.
  const intent: StateTransitionIntent = { kind: 'milestoneSwitch', version, name: resolvedName };
  const deps: StateTransitionDeps = { clock: realClock, sourcePath: statePath };

  let switched = false;
  const lockPath = acquireStateLock(statePath);
  try {
    const content = platformReadSync(statePath) || '';
    const result = transitionCore(content, intent, deps);
    platformWriteSync(statePath, result.content);
    // #6174: operator lines moved out of ## Current Position are reported
    // (additive key, absent when nothing moved).
    const moved = result.data?.['moved_current_position_lines'];
    output(
      {
        switched: true, version, name: resolvedName, status: 'planning',
        ...(Array.isArray(moved) && moved.length > 0 ? { moved_current_position_lines: moved } : {}),
      },
      raw,
      'true',
    );
    switched = true;
  } finally {
    releaseStateLock(lockPath);
  }
  // #3227: publish AFTER releaseStateLock — publishStateContract derives `next`
  // from classifyProject, which shells out to git (bounded, but up to 3 x 10s).
  // Holding the STATE.md lock across that would turn a millisecond hold into a
  // git-bound one for every concurrent GSD process.
  if (switched) publishStateContract(ctx);
}

/**
 * Gate 1: Validate STATE.md against filesystem.
 * Returns { valid, warnings, drift, scope } JSON.
 *
 * #3187 (ADR-3180 §7.7, Decisions 2-4): two defects fixed here.
 *
 * (1) #3162 THE HEADLINE. Every warning this function can emit used to be
 * gated behind `if (currentPhase && fs.existsSync(phasesDir))`, and
 * `currentPhase` came from a body-only `stateExtractField(content, 'Current
 * Phase')` call with no frontmatter fallback. A STATE.md whose phase lives
 * ONLY in frontmatter therefore resolved `currentPhase` to `null`, the whole
 * drift block was skipped, and the function returned
 * `{valid:true, warnings:[], drift:{}}` — "could not look" was
 * output-identical to "looked, all clean." Current Phase / Status / Total
 * Plans in Phase now route through `stateFieldValue` (the single owner of the
 * #1760 frontmatter-then-body fallback chain), so the frontmatter tier is
 * actually consulted.
 *
 * (2) #1255 FRONTMATTER SHADOWING. The old code passed UNSTRIPPED `content`
 * to the extractor. `stateExtractField`'s plain-format branch is
 * `^Field:` with the `i` flag, so a frontmatter `status:` key matched the
 * pattern for the body field `Status` and won, because the frontmatter block
 * precedes the body. Parsed once now — `extractFrontmatter` +
 * `stripFrontmatter` — and `fm`/`body` are handed to the chain owner, exactly
 * as `advancePlanCore`/`beginPhaseCore`/`completePhaseCore`/
 * `readModifyWriteStateMd` already guard against this class of defect.
 *
 * `scope` (ADR-3180 Decision 2) reports whether the derivation actually ran:
 *   - `COMPLETE`  — the phase-vs-disk derivation ran over usable input,
 *     including when it legitimately finds no VERIFICATION.md / no matching
 *     phase directory (a real answer, not a non-answer).
 *   - `UNSCOPED`  — Current Phase could not be resolved by ANY chain step (no
 *     frontmatter scalar, no body field), so the drift derivation had no
 *     phase to scope its disk lookup to and could not run at all. Reporting
 *     this as COMPLETE would recreate the #3162 collapse this phase closes,
 *     one layer out.
 *   - `UNREADABLE` — the frontmatter parse or the phases-dir scan itself
 *     could not be consulted (an existing `catch` block used to swallow this
 *     silently; the degrade stays, but is now visible).
 *
 * ⛔ Rejected (ADR-3180 §7.7 Rejected #2): a non-`COMPLETE` scope is never
 * routed to `valid:false`. `valid` keeps meaning "no drift warnings were
 * found"; `scope` says whether the derivation could actually run. A caller
 * branches on both — folding them into one boolean recreates the exact
 * collapse this epic removes, in the opposite direction (a legacy STATE.md
 * with no resolvable phase is a supported degrade, not an invalid document).
 */

/**
 * #1255/#3187: parse frontmatter and strip it from the body ONCE, shared by
 * `cmdStateValidate` and `cmdStateCompletePhase` so both consult the identical
 * fm/body precedence and degrade identically when the frontmatter half of the
 * chain cannot be consulted. Extracted (code-review finding, epic #3180): the
 * two call sites previously carried a byte-identical try/catch, comments
 * included — an epic whose own thesis is "one canonical owner per
 * derivation" must not ship a duplicated derivation in its own diff.
 *
 * Returns `scope: SCOPE.COMPLETE` unless the frontmatter parse itself threw,
 * in which case `fm` degrades to `{}` and `scope` becomes `SCOPE.UNREADABLE`
 * — callers that mutate `scope` further (e.g. `cmdStateValidate`'s later
 * UNSCOPED/disk-scan degrades) start from this returned value rather than a
 * fresh `SCOPE.COMPLETE`.
 */
function readStateFrontmatterScoped(content: string, statePath: string): { fm: Record<string, unknown>; body: string; scope: planningScopeMod.Scope } {
  let fm: Record<string, unknown>;
  let scope: planningScopeMod.Scope = SCOPE.COMPLETE;
  try {
    fm = extractFrontmatter(content, statePath);
  } catch {
    // extractFrontmatter is documented never to throw, but this mirrors the
    // defensive try/catch already used around it elsewhere in this file
    // (e.g. spliceFrontmatter) — a parse hiccup here means the frontmatter
    // half of the chain could not be consulted; degrade visibly.
    fm = {};
    scope = SCOPE.UNREADABLE;
  }
  const body = stripFrontmatter(content);
  return { fm, body, scope };
}

/**
 * Builds an S0NN `Diagnostic` for `cmdStateValidate` (§8.4 rule 3 —
 * `cmdStateValidate` is a plain imperative function, not a `Rule.check`, so
 * it builds `Diagnostic[]` directly rather than going through
 * `evaluateRuleTable`/the `RULES` array machinery). Every S0NN subject is
 * advisory-only today (`cmdStateValidate` has never had a repair path), so
 * every remedy is `adviseRemedy` — `advice` is the short imperative command
 * text shown to the operator, matching the style Phase 11's rule-group files
 * already use for their own ADVISE-only findings (e.g.
 * `roadmap-disk-consistency.cts`'s `adviseRemedy('Create phase directory or
 * remove from roadmap')`).
 */
function stateDiagnostic(code: string, severity: Severity, message: string, advice: string): Diagnostic {
  return { code, severity, message, remedy: adviseRemedy(advice) };
}

function cmdStateValidate(ctx: ProjectContext, raw: boolean, opts: { strict?: boolean } = {}): void {
  requireProjectContext(ctx, 'cmdStateValidate');
  const statePath = planningPaths(ctx).state;
  // #3696: `valid: false` used to exit 0, so a CI step or git hook could not gate
  // on state correctness without parsing JSON — every consumer had to
  // re-implement the "is this actually valid" decision, which is the
  // duplication #3473 is about.
  //
  // The DEFAULT is deliberately unchanged. `state validate`'s exit status is
  // Tier-2 observable output reaching "downstream projects that cannot be
  // enumerated" (ADR-3180 Decision 3, Hyrum's Law), so flipping 0 -> 1 for
  // everyone would break every script that runs it unconditionally. `--strict`
  // is the opt-in the issue itself offers as the alternative.
  //
  // Routed through one emit helper rather than a trailing assignment because
  // three of the exit paths below (`STATE.md not found`, S001, and the four
  // `return` branches in the phase-drift scan) emit and return early — a fix
  // that only set the exit code at the end of the function would silently miss
  // them, which is exactly the shape of the bug being fixed.
  const emit = (payload: { valid?: boolean; error?: string; warnings?: Diagnostic[]; scope?: planningScopeMod.Scope }): void => {
    if (opts.strict && payload.valid !== true) process.exitCode = 1;
    output(payload, raw, undefined);
  };
  if (!fs.existsSync(statePath)) {
    emit({ error: 'STATE.md not found' });
    return;
  }

  const content = fs.readFileSync(statePath, 'utf-8');
  // #2701: fail loud on NUL/binary corruption before drift checks. A corrupt
  // STATE.md otherwise validates as clean and is silently skipped by recursive
  // searchers downstream, reading as "absent" rather than "corrupt."
  const encErr = textEncodingError(content, 'STATE.md');
  if (encErr) {
    // S001 — error-class severity (this branch has always set `valid: false`
    // unconditionally and returned immediately, matching every other
    // error-class code, not a mere warning). Message reused verbatim from
    // `textEncodingError`, not paraphrased.
    emit({
      valid: false,
      warnings: [stateDiagnostic('S001', SEVERITY.ERROR, encErr, 'Re-save STATE.md as UTF-8 text with the embedded NUL byte(s) removed')],
    });
    return;
  }
  const warnings: Diagnostic[] = [];

  // #1255/#3187: parse frontmatter and strip it from the body ONCE, so the
  // chain owner sees the same fm/body precedence every other migrated call
  // site sees. Pass statePath so a truncated STATE.md is named in the #1882
  // diagnostic rather than reported under a content digest.
  const { fm, body, scope: initialScope } = readStateFrontmatterScoped(content, statePath);
  const scope: planningScopeMod.Scope = initialScope;

  // Before the phase checks, so their early returns report it too.
  for (const { unreadable } of [readStateDecisions(body), readStateBlockers(body)]) {
    if (unreadable === null) continue;
    const chars = Array.from(unreadable.replace(/\p{Cc}/gu, '').replace(INVISIBLE_OR_BIDI_RE, ''));
    const heading = chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : chars.join('');
    warnings.push(stateDiagnostic(
      'S010',
      SEVERITY.WARNING,
      `"${heading}" section has content that no reader can use`,
      'Write each entry as a "- " list item ("- [Phase N]: summary — rationale" for a decision), or as a Phase/Decision/Rationale table row for a decision; write "None yet." when there is nothing',
    ));
  }

  const status = stateFieldValue(fm, body, 'status', 'Status').value || '';
  const directoryContext = phaseDirectoryOptions(ctx);
  const resolvedPhase = resolveStatePhase(fm, body, resolvePhaseIdConvention(ctx), directoryContext);
  const currentPhase = resolvedPhase.phase;
  const totalPlansRaw = stateFieldValue(fm, body, 'total_plans_in_phase', 'Total Plans in Phase').value;
  const totalPlansInPhase = totalPlansRaw ? parseInt(totalPlansRaw, 10) : null;

  const phasesDir = planningPaths(ctx).phases;

  if (currentPhase === null) {
    warnings.push(stateDiagnostic(
      'S002',
      SEVERITY.WARNING,
      'Cannot validate phase drift: STATE.md has no usable current_phase, Current Phase, or Current Position Phase value',
      'Set current_phase (frontmatter) or Current Phase / Current Position Phase (body) in STATE.md',
    ));
    emit({ valid: false, warnings, scope });
    return;
  }
  const selectedPhaseKey = phaseKeyFromToken(currentPhase, directoryContext);
  if (Object.values(resolvedPhase.sources).some(source => source !== null && phaseKeyFromToken(source, directoryContext) !== selectedPhaseKey)) {
    warnings.push(stateDiagnostic(
      'S003',
      SEVERITY.WARNING,
      `Phase reference conflict: validating authoritative phase ${currentPhase}; align STATE.md phase sources`,
      'Align STATE.md phase sources (frontmatter, Current Phase, Current Position Phase) on one phase',
    ));
  }
  if (!fs.existsSync(phasesDir)) {
    warnings.push(stateDiagnostic(
      'S004',
      SEVERITY.WARNING,
      `Cannot validate phase drift: phases directory is missing for phase ${currentPhase}`,
      'Create the phases directory or correct current_phase to a phase that exists on disk',
    ));
    emit({ valid: false, warnings, scope });
    return;
  }
  // #612: #3208 replaced this lookup's `startsWith` prefix test with the
  // canonical key comparison — which is the right surface, and is exactly why it
  // now needs the convention. `phaseKeyFromDir` refuses to read a bracket
  // directory without an explicit signal (a bracket dir is string-
  // indistinguishable from the legacy letter-prefixed-decimal family, ADR-2121),
  // so un-threaded it returns the WHOLE dir name as the key —
  // `GSD.02-05-delta` -> `GSD.02-5-DELTA` — while `selectedPhaseKey` is the bare
  // `05` that `parsePhaseFromProse` yields. The two sides of one comparison were
  // derived under different conventions, which is #2562's defect class and the
  // thing this file's other three `phaseKeyFromDir` call sites already thread
  // against. Un-threaded, a bracket repo whose phase directory plainly exists
  // reports `no phase directory matches phase 05` and `valid: false` — a
  // wrong-and-confident answer on precisely the repos this convention supports.
  // Resolved here rather than reusing a caller's value because cmdStateValidate
  // has no other convention-dependent read. Non-bracket conventions (null,
  // 'milestone-prefixed', unresolvable) are byte-identical to the un-threaded
  // call by construction: `extractPhaseToken` branches only on `=== 'bracket'`.
  const validateConvention = resolvePhaseIdConvention(ctx);
  let phaseDirPath: string;
  try {
    const { matches, readError } = lookupPhaseInDir(phasesDir, { key: selectedPhaseKey, convention: validateConvention }, { directoryContext });
    if (readError) throw readError;
    const phaseDir = matches[0];
    if (!phaseDir) {
      warnings.push(stateDiagnostic(
        'S004',
        SEVERITY.WARNING,
        `Cannot validate phase drift: no phase directory matches phase ${currentPhase}`,
        'Create a phase directory matching the current phase or correct current_phase',
      ));
      emit({ valid: false, warnings, scope });
      return;
    }
    phaseDirPath = path.join(phasesDir, phaseDir);
  } catch {
    warnings.push(stateDiagnostic(
      'S004',
      SEVERITY.WARNING,
      `Cannot validate phase drift: phases directory is unreadable for phase ${currentPhase}`,
      'Check phases directory permissions and re-run validate',
    ));
    emit({ valid: false, warnings, scope });
    return;
  }
  try {
    const scan = scanPhasePlans(phaseDirPath);
    if (scan.scope !== SCOPE.COMPLETE) {
      throw new Error('phase plan scan is incomplete');
    }
    const { planCount: diskPlans, summaryCount: diskSummaries } = scan;

        // Check plan count mismatch
        if (totalPlansInPhase !== null && diskPlans !== totalPlansInPhase) {
          warnings.push(stateDiagnostic(
            'S005',
            SEVERITY.WARNING,
            `Plan count mismatch: STATE.md says ${totalPlansInPhase} plans, disk has ${diskPlans}`,
            'Run state sync or correct Total Plans in Phase to match the plans on disk',
          ));
        }

        // Check for VERIFICATION.md — scoped to THIS phase's own token (#3511)
        // so a stray, cross-phase, or ad-hoc VERIFICATION file cannot claim
        // this phase's status has drifted.
        //
        // WARNING-4 (#3511 review): the pre-filter grammar here is
        // deliberately BROADER than the `-VERIFICATION.md` suffix every
        // other site in the codebase uses — `.includes('VERIFICATION')`
        // admits names like `03_VERIFICATION.md` (underscore, no dash) that
        // the dashed grammar would reject outright. That breadth predates
        // #3511 and is intentional here (this is a best-effort drift
        // WARNING scan, not an authoritative single-pick resolver), so it is
        // left as-is rather than narrowed to match the dashed sites — doing
        // so would be a separate, un-asked-for behavior change (S006/S007).
        // What #3511 DOES change is that a name this broader grammar admits
        // is now ALSO subject to the same `scopeToPhase` membership check as
        // every dashed-grammar site, so a stray `04_VERIFICATION.md`-shaped
        // file in phase 03's directory is excluded exactly like a stray
        // `04-VERIFICATION.md` would be — while `03_VERIFICATION.md` (own
        // phase, underscore separator) is NOT excluded: `isPhaseArtifact`
        // (`phase-id.cts`) accepts `_` as a candidate-boundary separator
        // alongside `-` and `.` for exactly this reason, so an S006/S007
        // scan of `03-alpha/03_VERIFICATION.md` still resolves to S006
        // ("verification passed" drift), not a false S007.
        const files = fs.readdirSync(phaseDirPath);
        const phaseDirBaseName = path.basename(phaseDirPath);
        // #612: `validateConvention` threaded (already resolved above for
        // `phaseKeyFromDir`) so the S006/S007 scan scopes bracket dirs by
        // their real token instead of the include-everything fail-safe.
        const verificationFiles = scopeToPhase(
          files.filter(f => f.includes('VERIFICATION') && f.endsWith('.md')),
          phaseDirBaseName,
          validateConvention,
        );
        for (const vf of verificationFiles) {
          try {
            const vContent = fs.readFileSync(path.join(phaseDirPath, vf), 'utf-8');
            if (/status:\s*passed/i.test(vContent) && /executing|^planned$/i.test(status)) {
              warnings.push(stateDiagnostic(
                'S006',
                SEVERITY.WARNING,
                `Status drift: STATE.md says "${status}" but ${vf} shows verification passed — phase may be complete`,
                `Run state complete-phase (or otherwise advance STATE.md status past "${status}")`,
              ));
            }
          } catch { /* best-effort (#2245 audit): cmdStateValidate is a diagnostic
             * warnings scan across N VERIFICATION.md files — one unreadable file
             * (permission/race) must not abort the scan of the rest; it's simply
             * excluded from drift detection. Does not degrade `scope` — the other
             * N-1 files were consulted fine. */ }
        }

        // Check if all plans have summaries but status still says executing or planned
        if (diskPlans > 0 && diskSummaries >= diskPlans && /executing|^planned$/i.test(status)) {
          // Only warn if no verification exists (if verification passed, the above warning covers it)
          if (verificationFiles.length === 0) {
            // S007 stays WARNING (not INFO): closely related to S006 (both
            // signal "phase may be ready to advance"), and S006 is WARNING —
            // giving the sibling condition a different severity for the same
            // underlying signal would be a false distinction.
            warnings.push(stateDiagnostic(
              'S007',
              SEVERITY.WARNING,
              `All ${diskPlans} plans have summaries but status is still "${status}" — phase may be ready for verification`,
              `Run phase verification, then advance STATE.md status past "${status}"`,
            ));
          }
        }
  } catch {
    warnings.push(stateDiagnostic(
      'S004',
      SEVERITY.WARNING,
      `Cannot validate phase drift: phase directory is unreadable for phase ${currentPhase}`,
      'Check phase directory permissions and re-run validate',
    ));
  }

  // #3696 — the `last_activity` invariant. Three readers consumed this field
  // and none of them checked it, so a value no reader can parse validated as
  // `{valid:true, warnings:[], scope:'complete'}`: the scan ran to completion
  // and simply never looked. Read through the same owner every other field here
  // uses (ADR-3180 §7.7) — never a private `stateExtractField` call, which is
  // what `scripts/lint-state-field-drift.cjs` counts.
  const lastActivity = stateFieldValue(fm, body, 'last_activity', 'Last activity').value;
  // NOT FILLED IN IS NOT DRIFT, and that covers three shapes, not one: absent,
  // blank, and the shipped template's `[YYYY-MM-DD] — [What happened]`
  // placeholder. Only a value a writer actually supplied can be wrong.
  if (!isUnfilledFieldValue(lastActivity)) {
    // Calendar validity, not merely `\d{4}-\d{2}-\d{2}` shape: smart-entry's
    // reader rejects 2026-02-30 via isRealCalendarDate (ADR-227 — validate shape
    // AND value). Accepting it here would leave the two surfaces disagreeing
    // about whether the file is usable, which is the complaint #3696 opens with.
    //
    // Review round 2: this asserts the LEADING date token, not
    // `parseProseLastActivityField`'s fully-anchored `date — description`
    // grammar. That grammar is stricter than any real reader, and routing the
    // check through it made S008 fire on values smart-entry parses fine (e.g.
    // `2026-08-24 Shipped feature X`, no dash separator) — the same
    // two-surfaces-disagree defect, pointing the other way. See
    // `leadingCalendarDate`.
    if (leadingCalendarDate(lastActivity) === null) {
      warnings.push(stateDiagnostic(
        'S008',
        SEVERITY.WARNING,
        `Unreadable last activity: "${lastActivity}" does not begin with a real calendar date, so no reader can date this project's activity`,
        'Rewrite the Last activity line to begin with a date that exists, as "YYYY-MM-DD — what happened"',
      ));
    }

    // The attached half of #3696: `templates/state.md` prescribes a single-line
    // field, but writers emit descriptions long enough to wrap, and
    // `stateExtractField`'s newline-excluding `(.+)` drops the remainder with no
    // diagnostic. The DOCUMENT is what violates the template here, so this
    // reports the violation rather than teaching the reader a multi-line grammar
    // the template does not sanction (ADR-3180 §7.7 Rejected #1 forbids widening
    // stateExtractField, which has 20 callers and a CRITICAL blast radius).
    //
    // Scan the body ONLY when the body is what was actually read. The ladder
    // prefers the frontmatter scalar, so a document carrying a clean
    // `last_activity:` in frontmatter AND a stale, wrapped `Last activity:` line
    // in the body would otherwise report S009 — and exit 1 under `--strict` —
    // over a remainder that no reader consumes and whose field is entirely
    // valid. Asking the owner with an EMPTY body isolates the frontmatter rung
    // without re-deriving the ladder here (which is what
    // `scripts/lint-state-field-drift.cjs` counts).
    const fromFrontmatter = stateFieldValue(fm, '', 'last_activity', 'Last activity').value;
    const dropped = fromFrontmatter !== null ? null : stateFieldContinuation(body, 'Last activity');
    if (dropped !== null) {
      warnings.push(stateDiagnostic(
        'S009',
        SEVERITY.WARNING,
        `Truncated last activity description: "${dropped}" follows the Last activity line and is silently dropped by every reader`,
        'Fold the Last activity description onto one line — the template prescribes a single-line field',
      ));
    }
  }

  const valid = warnings.length === 0;
  emit({ valid, warnings, scope });
}

/**
 * Gate 2: Sync STATE.md from filesystem ground truth.
 * Scans phase dirs, reconstructs counters, progress, metrics.
 * Supports --verify for dry-run mode.
 */
function cmdStateSync(ctx: ProjectContext, options: StateSyncOptions | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateSync');
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) {
    output({ error: 'STATE.md not found' }, raw, undefined);
    return;
  }

  const verify = options && options.verify;
  const content = fs.readFileSync(statePath, 'utf-8');
  // ADR-3473 §8.5 (#3881): `state sync` is on ADR-3408 §8.3's closed
  // sanctioned-regenerate list — "the body wins" — and `syncStateFrontmatter`
  // (below, via `writeStateMd`'s `sanctionedPermanentEmptyFallback`) is
  // therefore CORRECT to overwrite even an unparseable existing frontmatter
  // block (git merge-conflict markers, malformed YAML). What was missing was
  // disclosure: a derived conclusion (`synced: true`) must not be reported as
  // authoritative when the derivation dropped input it could not resolve
  // (§8.5) — silently destroying the only copy of an unreadable block with no
  // signal is "failure is a value" (§8.4) violated. Computed once, up front,
  // from the pre-write snapshot so both the `--verify` (dry-run) and the real
  // write branch can surface it identically.
  const existingSyncFm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  const syncFrontmatterWasUnparseable = isUnparseableFrontmatter(existingSyncFm);
  let directoryContext = phaseDirectoryOptions(ctx, undefined, '');
  const changes: string[] = [];
  let modified = content;


  const phasesDir = planningPaths(ctx).phases;
  if (!fs.existsSync(phasesDir)) {
    output({ synced: true, changes: [], dry_run: !!verify }, raw, undefined);
    return;
  }

  // #1514: read the current-milestone ROADMAP scope once so retired/folded
  // phases are excluded from BOTH the disk scan and the heading count here,
  // exactly as buildStateFrontmatter does — otherwise `state sync --verify`
  // would keep re-deriving the inflated denominator and report "no drift".
  let syncRoadmapScope: string | null = null;
  let syncRoadmapScopeKind: Scope = SCOPE.COMPLETE;
  let syncRoadmapRaw: string | null = null;
  let syncRetiredPhaseNums = new Set<string>();
  const syncConvention = resolvePhaseIdConvention(ctx);
  try {
    const roadmapRaw = platformReadSync(path.join(planningDir(ctx), 'ROADMAP.md'));
    if (roadmapRaw !== null) {
      syncRoadmapRaw = roadmapRaw;
      directoryContext = {...directoryContext, roadmap: roadmapRaw};
      const syncScoped = extractCurrentMilestoneScoped(roadmapRaw, ctx);
      syncRoadmapScope = syncScoped.value;
      syncRoadmapScopeKind = syncScoped.scope;
      syncRetiredPhaseNums = extractRetiredPhaseNumbers(syncRoadmapScope, syncConvention, directoryContext);
    }
  } catch { /* fall through: no roadmap scope → no retired exclusion */ }

  // #2761 Major 1 (round-2 adversarial review): this disk scan fed
  // totalDiskPlans/totalDiskSummaries/diskCompletedPhases/syncTotalPhases
  // below UNFILTERED — no milestone-window filter, unlike
  // buildStateFrontmatter's identical-purpose scan a few hundred lines above
  // (`:1698`). One command (`state sync`) therefore wrote TWO contradictory
  // numbers into the same STATE.md: frontmatter total_phases/completed_phases
  // milestone-scoped correctly (via the READ derivation), body Progress
  // percent computed from the whole disk. On the ADR-canonical version-less
  // bracket fixture (4 dirs, 3 complete; asserted milestone = 2 phases, both
  // complete): body wrote 75% where 100% is true (repro3).
  //
  // GATED on `syncConvention === 'bracket'` — an unconditional filter would
  // ALSO move LEGACY sync percents, since the milestone-scoping-vs-whole-disk
  // divergence this fixes is engine-wide, not bracket-specific; the gate
  // keeps legacy byte-identical, which is the binding constraint here. This
  // is a DEVIATION from an earlier "mirror :1698 unconditionally" phrasing —
  // deliberate, not an oversight: legacy repos are DOWNSTREAM of a Progress
  // percent that has read this way for a long time, and moving it as a side
  // effect of a bracket-only PR is out of this fix's scope.
  // Upstream #3185 made `listMilestonePhaseDirs` the sole phase-directory
  // enumeration owner; it delegates window membership to
  // getMilestonePhaseFilter. Cache that owner's bracket result as a set and
  // compose it with this scan, rather than restoring the retired direct
  // parser dependency. Legacy retains this scan's prior pass-all behavior.
  const syncMilestonePhaseDirs = syncConvention === 'bracket'
    ? new Set(listMilestonePhaseDirs(phasesDir, { ctx, phaseIdConvention: syncConvention }).value)
    : null;

  // Scan all phases
  let entries: string[];
  try {
    entries = fs.readdirSync(phasesDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .filter(name => !coreUtilsMod.isRemovalLeftover(name))
      .filter(name => !(syncRetiredPhaseNums.size > 0 && syncRetiredPhaseNums.has(phaseKeyFromDir(name, syncConvention, directoryContext))))
      .filter(name => syncMilestonePhaseDirs === null || syncMilestonePhaseDirs.has(name))
      .sort();
  } catch {
    output({ synced: true, changes: [], dry_run: !!verify }, raw, undefined);
    return;
  }

  let totalDiskPlans = 0;
  let totalDiskSummaries = 0;
  let syncUnreadable = false;
  const syncFolders: { key: string; complete: boolean; reopened: boolean; fraction: number | null }[] = [];
  let highestIncompletePhase: string | null = null;
  let _highestIncompletePhaseNum: string | null = null;
  let highestIncompletePhaseplanCount = 0;
  let _highestIncompletePhaseSummaryCount = 0;
  // #7205: Total Plans in Phase belongs to the phase this sync writes to `current_phase`
  // (the body's, else the stored one), in the folders `find-phase` would name for it.
  const namedPhase = bodyCurrentPhase(stripFrontmatter(content), ctx).phase
    || stateFieldValue(existingSyncFm, '', 'current_phase', null).value;
  // Raw first: a custom id can hold `_`, which the emphasis strip would remove.
  const currentPhase = parsePhaseFromProse(namedPhase, syncConvention, directoryContext).phase
    ?? parsePhaseFromProse((namedPhase ?? '').replace(/[*_`~]/g, ''), syncConvention, directoryContext).phase;
  const dirsNamed = (id: string): string[] => lookupPhaseInDir(
    phasesDir,
    resolvePhaseDirectoryLookup(ctx, id, undefined, directoryContext),
    { directoryContext: phaseLocatorMod.phaseDirectoryContextForRoot(directoryContext, phasesDir), candidates: entries },
  ).matches;
  let currentMatches = currentPhase === null ? [] : dirsNamed(currentPhase);
  // Extra zero padding (`010.1` for folder `10.1-x`): retry with the canonical key.
  if (currentPhase !== null && currentMatches.length === 0) {
    currentMatches = dirsNamed(phaseKeyFromToken(currentPhase, directoryContext));
  }
  const currentDirs = new Set(currentMatches);
  const currentCounts: Array<{ plans: number; open: boolean }> = [];

  for (const dir of entries) {
    const dirPath = path.join(phasesDir, dir);
    const { planCount: plans, summaryCount: summaries, scope: folderScope } = scanPhasePlans(dirPath);
    if (folderScope !== SCOPE.COMPLETE) syncUnreadable = true;
    if (plans > 0 && currentDirs.has(dir)) currentCounts.push({ plans, open: summaries < plans });
    totalDiskPlans += plans;
    totalDiskSummaries += summaries;
    // ADR-3180 §7.4 (#3186, #2957 disk-strict): route through the single
    // canonical owner (isPhaseComplete), not scanPhasePlans's own `completed`
    // field ("are all plans summarized?" — a different question). This is the
    // same fix buildStateFrontmatter got above; cmdStateSync (`state sync`)
    // was a second, independent consumer of the same raw field the initial
    // migration missed — without it, `state sync` and `state json` disagreed
    // on completed_phases for the identical disk state.
    // #612: `syncConvention` threaded — the write-side half of
    // buildStateFrontmatter's thread above, so `state sync` and `state json`
    // keep agreeing on completed_phases under the bracket convention.
    // #5118 (no write before the error): `state sync` writes STATE.md only
    // after this scan, so an out-of-set report status fails it here, having
    // written nothing.
    const completion = isPhaseComplete(dirPath, { ctx: resolveProjectContext(dirPath), convention: syncConvention });
    if (completion.value.statusError) throw completion.value.statusError;
    syncFolders.push({
      key: phaseKeyFromDir(dir, syncConvention, directoryContext),
      complete: completion.value.complete,
      reopened: completion.value.verification.status === verificationMod.VERIFICATION_STATUS.STALE
        && verificationMod.phaseReportSaysPassed(dirPath, syncConvention),
      fraction: plans > 0 ? Math.min(1, summaries / plans) : null,
    });

    // Track the highest phase with incomplete plans (or any plans)
    const phaseMatch = dir.match(new RegExp(`^(${phaseNumberTokenSource(syncConvention)})`, 'i'));
    if (phaseMatch && plans > 0) {
      if (summaries < plans) {
        // Incomplete phase — this is likely the current one
        highestIncompletePhase = dir;
        _highestIncompletePhaseNum = phaseMatch[1];
        highestIncompletePhaseplanCount = plans;
        _highestIncompletePhaseSummaryCount = summaries;
      } else if (!highestIncompletePhase) {
        // All complete, track as potential current
        highestIncompletePhase = dir;
        _highestIncompletePhaseNum = phaseMatch[1];
        highestIncompletePhaseplanCount = plans;
        _highestIncompletePhaseSummaryCount = summaries;
      }
    }
  }

  // Determine total phases from ROADMAP (may be larger than realized disk dirs).
  // #612 round-4: shares countRoadmapPhaseHeadings with buildStateFrontmatter
  // (defined just above extractRetiredPhaseNumbers) so both report
  // consistent totals off the SAME implementation, not two independently
  // maintained copies (#3242 Bug B).
  // #612 round-5: bracket sync enables the same bare-token 999 exclusion as
  // the read path and getMilestonePhaseFilter, preventing frontmatter/body
  // disagreement. Non-bracket conventions still pass false, preserving the
  // pre-existing legacy sync behavior while #3185 remains the read-path owner.
  let syncTotalPhases: number | null = null;
  const roadmapDeclared = syncRoadmapScope !== null
    ? countRoadmapPhaseHeadings(syncRoadmapScope, syncConvention, syncRetiredPhaseNums, syncConvention === 'bracket', directoryContext, roadmapDeclarationSource(syncRoadmapRaw, syncRoadmapScopeKind, phasesDir))
    : null;
  const roadmapPhaseCount = roadmapDeclared?.count ?? 0;
  if (roadmapPhaseCount > 0) {
    syncTotalPhases = Math.max(entries.length, roadmapPhaseCount);
  } else {
    syncTotalPhases = entries.length;
  }

  // ADR-1769 Phase 7: the body writes (Total Plans in Phase, Progress bar, Last
  // Activity) are the pure `syncCore` in src/state-transition.cts.
  // #1761: when a milestone version is set in frontmatter but the ROADMAP has no
  // versioned heading for it, the milestone cannot be bounded to a versioned phase
  // set — leave Progress untouched (percent=null) rather than silently writing
  // fallback-derived wrong values. Projects without a milestone version (the common
  // sync-test shape) are unaffected: the gate only fires when a version is asserted.
  const syncFm = extractFrontmatter(content, statePath) as Record<string, unknown>;
  const fmVersion = syncFm.milestone;
  const milestoneExplicitlyNull = isMilestoneExplicitlyNull(syncFm);
  const versionStr = typeof fmVersion === 'string' && fmVersion.trim() && !milestoneExplicitlyNull ? fmVersion.trim() : null;
  let milestoneBounded = true;
  if (versionStr !== null && syncRoadmapRaw !== null) {
    // #3184: routed through the single owner (roadmap-parser.cjs) instead of
    // a hand-rolled, unbounded-substring re-derivation — see the identical
    // fix in buildStateFrontmatter above. #612 composes its gated bracket
    // extension on top inside isMilestoneBounded.
    milestoneBounded = isMilestoneBounded(syncRoadmapRaw, versionStr, syncConvention);
  } else if (milestoneExplicitlyNull && syncRoadmapRaw !== null && hasAnyMilestoneSection(syncRoadmapRaw)) {
    // #5038: mirror buildStateFrontmatter's silent explicit-null withhold.
    milestoneBounded = false;
  }
  let percent: number | null = null;
  // #7455: the frontmatter this command leaves takes the percent of its body line.
  let frontmatterStale = false;
  if (!milestoneBounded) {
    changes.push(`Progress: skipped — milestone ${versionStr} cannot be bounded to a versioned ROADMAP phase set (#1761)`);
  } else {
    // #3217 (ADR-3180 §7.6 rule 4) BLOCKER fix: the prior comment here claimed
    // `entries` (the raw fs.readdirSync listing above) was "never routed
    // through listMilestonePhaseDirs, so there is no real Scope to pass" —
    // that was factually wrong. The same `syncRoadmapRaw`/`syncRoadmapScope`
    // already parsed above (~3104) is precisely what
    // `listMilestonePhaseDirs` (via `getMilestonePhaseFilter`) re-derives
    // from `cwd` to produce a real `Scope` — the identical shape already
    // threaded through `buildStateFrontmatter`'s `diskScope` above. Calling
    // it here (discarding `.value`, which duplicates `entries`'s own
    // retired-phase-filtered listing) gets the real scope without changing
    // the disk-scan totals computed above.
    //
    // #2761 (round-11 M2 follow-up): deliberately NOT threading
    // `phaseIdConvention` here, unlike the other call sites this same PR
    // converts. Only `.scope` is consumed (the `.value` directory list is
    // thrown away), and inside `getMilestonePhaseFilter` `scope` is computed
    // from `extractCurrentMilestoneScoped`/`classifyMilestoneWindow` BEFORE
    // `headingConvention` is resolved — `phaseIdConvention` only reaches the
    // heading/dir MEMBERSHIP scan (`scanMilestonePhaseIds`, `isDirInMilestone`)
    // that produces `.value`, never the scope discriminator itself. So the
    // `undefined` default here (lazy resolve-from-config) and an explicitly
    // threaded `syncConvention` would compute the identical `scope` either
    // way — there is no silent-inherit exposure to close at this site, only
    // at sites (milestone.cts, cmdStateUpdateProgress above) that also
    // consume `.value`.
    // #7455: a folder that cannot be listed leaves this command's scan no evidence.
    const syncScope: Scope = syncUnreadable ? SCOPE.UNREADABLE
      : listMilestonePhaseDirs(phasesDir, { ctx, versionOverride: versionStr }).scope;
    // #7455 / #3583: composed the way the frontmatter rebuild below composes it.
    // That rebuild scans again under the lock, so a summary landing between the
    // two scans can leave the bar one write behind the frontmatter.
    const preview: ScopeReport = {};
    const built = buildStateFrontmatter(stripFrontmatter(content), ctx, typeof existingSyncFm.milestone === 'string' ? existingSyncFm.milestone : null, readStoredTotalPhases(existingSyncFm), readStoredCompletedPhases(existingSyncFm), readStoredTotalPlans(existingSyncFm), readStoredCompletedPlans(existingSyncFm), isMilestoneExplicitlyNull(existingSyncFm), preview, true);
    const composed = (built['progress'] as Record<string, unknown> | undefined)?.['percent'];
    // The bar takes the percent the rebuild writes into the frontmatter. On a
    // COMPLETE scope this command's own scan composes it where the rebuild gives
    // none, misses folders under bracket (the only convention whose scan here is
    // narrowed to the milestone), or had nothing to count and repeats the body
    // line. It holds the declared phases only, when the ROADMAP declares them by
    // name.
    const seen = preview.openPhases?.phaseFolders ?? 0;
    const rebuildMissed = syncConvention === 'bracket' && seen !== syncFolders.length;
    const nothingToCount = totalDiskPlans === 0 && syncTotalPhases === 0;
    const own = syncScope === SCOPE.COMPLETE && (typeof composed !== 'number' || rebuildMissed || nothingToCount);
    if (!own && typeof composed !== 'number') {
      // #6271: the same cause-and-fix as `update-progress`, from the one describer.
      const syncHint = syncScope === SCOPE.UNSCOPED ? describeUnscopedMilestone(ctx) : '';
      changes.push(`Progress: skipped — milestone phase scope is "${syncScope}", not COMPLETE (#3217)${syncHint ? `. ${syncHint}` : ''}`);
    } else {
      if (!own) {
        percent = composed as number;
      } else {
        const declared = roadmapDeclared?.keys ?? null;
        const scanned = collectOpenPhases(declared === null ? syncFolders : syncFolders.filter(f => declared.has(f.key)), []);
        percent = computeProgressPercent(totalDiskSummaries, totalDiskPlans, scanned.completed,
          declared === null ? syncTotalPhases : roadmapPhaseCount, syncScope, scanned) ?? 0;
      }
      const stored = existingSyncFm['progress'] as Record<string, unknown> | undefined;
      const storedCompleted = toFiniteNumber(stored?.['completed_phases']);
      const storedTotal = toFiniteNumber(stored?.['total_phases']);
      // Only a body line that shows a percent can disagree with the frontmatter.
      frontmatterStale = typeof composed === 'number' && !syncFrontmatterWasUnparseable
        && Object.keys(existingSyncFm).length > 0
        && ((stateExtractField(stripFrontmatter(content), 'Progress') !== null && toFiniteNumber(stored?.['percent']) !== percent)
          || (storedCompleted !== null && storedTotal !== null && storedCompleted > storedTotal));
    }
  }

  // One folder answers for the phase: its only incomplete one, else the first (the #3355 rule).
  const openCounts = currentCounts.filter(c => c.open);
  const currentPhasePlanCount = (openCounts.length === 1 ? openCounts[0] : currentCounts[0])?.plans;

  const syncResult = transitionCore(
    modified,
    { kind: 'sync', totalPlansInPhase: currentPhasePlanCount ?? (highestIncompletePhase ? highestIncompletePhaseplanCount : null), percent },
    { clock: realClock },
  );
  modified = syncResult.content;
  const coreChanges = (syncResult.data as { changes?: string[] } | undefined)?.changes ?? [];
  changes.push(...coreChanges);
  if (frontmatterStale && changes.length === 0) changes.push(`progress: frontmatter ${verify ? 'would be ' : ''}rewritten from the disk and the ROADMAP`);

  // #3881 (ADR-3473 §8.5): only warn when a write will actually regenerate the
  // frontmatter — if nothing changed this run, the unparseable block (if any)
  // was never touched, so there is nothing to disclose. Mirrors the exact
  // condition the write branch below uses to decide whether to write at all.
  const syncWillWrite = changes.length > 0 || modified !== content;
  if (syncWillWrite && syncFrontmatterWasUnparseable) {
    const unparseableWarning =
      `gsd: warning — STATE.md's existing frontmatter could not be parsed (malformed YAML, or ` +
      `unresolved content such as git merge-conflict markers) and was regenerated from the body; ` +
      `any content in the old frontmatter block — including merge-conflict markers — has been ` +
      `replaced. (#3881)`;
    process.stderr.write(`${unparseableWarning}\n`);
    changes.push(unparseableWarning);
  }

  if (verify) {
    output({ synced: false, changes, dry_run: true }, raw, undefined);
    return;
  }

  if (syncWillWrite) {
    // ADR-3473 §8.6: `rebuild()` is the typed expression of #905's contract —
    // `state sync` exists to let the body win, so preservation must NOT run,
    // and the snapshot is carried anyway because §8.7's reporting needs it.
    writeStateMd(statePath, modified, stateTransitionMod.rebuildStateTransaction({
      snapshot: extractFrontmatter(content, statePath),
    }), ctx, undefined, percent);
  }

  output({ synced: true, changes, dry_run: false }, raw, undefined);
}

const STATE_ARCHIVE_HEADER = '# STATE Archive\n\nPruned entries from STATE.md. Recoverable but no longer loaded into agent context.\n\n';

/** #6389: the archive section the moved Quick Tasks rows go to (one name, whatever suffix the STATE.md heading has). */
const QUICK_ARCHIVE_SECTION: string = stateTransitionMod.QUICK_TASKS_ARCHIVE_SECTION;

/**
 * One `### <name>` section of a STATE-ARCHIVE.md block: its entry lines in order. `head` (#6389, the Quick Tasks
 * section only) is the copied table header and delimiter: rendered before the entries, never matched as one.
 */
type ArchiveSection = { section: string; lines: string[]; head?: string[] };

/**
 * The archive's most recent `## Pruned ` block: its heading's phase cutoff, the phase retention K it records, the
 * quick retention N it records (#6389; each null when the heading has none, or an unparsable one) and its sections.
 */
interface ParsedArchiveBlock {
  cutoff: number | null;
  keepRecent: number | null;
  keepRecentQuick: number | null;
  sections: ArchiveSection[];
}

/**
 * #6389: the phase retention K a heading records: ASCII digits forming a safe integer, else null. Read only for a
 * block that also records a quick part, whose K always followed `parseKeepRecent`'s rule.
 */
function parseHeadingKeepRecent(heading: string): number | null {
  const m = /\(phases (?:1-\S+?|none), kept recent ([0-9]+)(?:\)|; )/.exec(heading);
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * #6389: the quick retention N a heading records. Strict: the heading names `quick: kept recent ` exactly once, as
 * its last part (`(quick: kept recent N)` or `; quick: kept recent N)` at the very end), with N ASCII digits forming
 * a safe integer. Anything else records no quick part.
 */
function parseHeadingKeepRecentQuick(heading: string): number | null {
  if (heading.split('quick: kept recent ').length !== 2) return null;
  const m = /(?:\(|; )quick: kept recent ([0-9]+)\)$/.exec(heading);
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Pure (#5831): the archive's most recent `## Pruned <date> (phases 1-<N>, ...)`
 * block, or null when the archive has no `## Pruned ` heading. `cutoff` is N, or
 * null when the heading has no parsable `(phases 1-<N>, ` part. `sections` are
 * the block's entries: the text after the last line starting `## Pruned ` up to
 * the next `## ` heading; a `### <name>` line starts a section and every other
 * non-blank line is an entry of the current section (trailing `\r` stripped).
 * Lines before the first `###` are ignored.
 *
 * #6389: also `keepRecent` (the K of the phase part) and `keepRecentQuick` (the N of the quick part). The first two
 * lines of the `Quick Tasks Completed` section become `head` when they are a Quick Tasks header and a delimiter row
 * of the same width.
 */
function parseLastArchiveBlock(archiveText: string): ParsedArchiveBlock | null {
  const all = archiveText.split(/\r?\n/);
  let start = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].startsWith('## Pruned ')) { start = i; break; }
  }
  if (start === -1) return null;
  const headingLine = all[start];
  const heading = /\(phases 1-(\d+), /.exec(headingLine);
  const parsed = heading === null ? NaN : Number(heading[1]);
  const sections: ArchiveSection[] = [];
  let current: ArchiveSection | null = null;
  for (let i = start + 1; i < all.length; i++) {
    const line = all[i].replace(/\r$/, '');
    if (line.startsWith('## ')) break;
    if (line.startsWith('### ')) {
      current = { section: line.slice(4).trimEnd(), lines: [] };
      sections.push(current);
    } else if (current !== null && line.trim().length > 0) {
      current.lines.push(line);
    }
  }
  for (const s of sections) {
    if (s.section !== QUICK_ARCHIVE_SECTION || s.lines.length < 2) continue;
    const [h, d] = s.lines;
    const hCells = splitTableRow(h);
    const dCells = splitTableRow(d);
    if (matchTableSchema(hCells)?.id === 'QuickTasks' && isDelimiterRow(dCells) && dCells.length === hCells.length) {
      s.head = [h, d];
      s.lines = s.lines.slice(2);
    }
  }
  return {
    cutoff: Number.isSafeInteger(parsed) ? parsed : null,
    keepRecent: parseHeadingKeepRecent(headingLine),
    keepRecentQuick: parseHeadingKeepRecentQuick(headingLine),
    sections,
  };
}

function countLines(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const l of lines) {
    const k = l.replace(/\r$/, '');
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/**
 * Pure (#5831): does the archive's last block (`block`, from
 * `parseLastArchiveBlock`) already hold part of this prune? It does when the
 * block has at least one entry and, for every section it names, its lines are a
 * sub-multiset of the same-named pruned section's lines (trailing `\r`
 * ignored). `remainder` is then the pruned sections minus the block's lines
 * (one occurrence removed per block occurrence, original strings and order
 * kept, empty sections dropped, `count` recomputed, a table `head` carried); otherwise it is `sections`.
 */
function subtractPendingBlock(
  block: ArchiveSection[] | null,
  sections: PrunedSection[],
): { pending: boolean; remainder: PrunedSection[] } {
  if (block === null || !block.some(b => b.lines.length > 0)) return { pending: false, remainder: sections };
  const prunedBySection = new Map<string, Map<string, number>>();
  for (const s of sections) {
    const into = prunedBySection.get(s.section) ?? new Map<string, number>();
    for (const [k, n] of countLines(s.lines)) into.set(k, (into.get(k) ?? 0) + n);
    prunedBySection.set(s.section, into);
  }
  const consumedBySection = new Map<string, Map<string, number>>();
  for (const b of block) {
    const prunedCounts = prunedBySection.get(b.section);
    if (prunedCounts === undefined) {
      if (b.lines.length === 0) continue;
      return { pending: false, remainder: sections };
    }
    const blockCounts = countLines(b.lines);
    const consumed = consumedBySection.get(b.section) ?? new Map<string, number>();
    for (const [k, n] of blockCounts) {
      if ((prunedCounts.get(k) ?? 0) - (consumed.get(k) ?? 0) < n) return { pending: false, remainder: sections };
    }
    for (const [k, n] of blockCounts) consumed.set(k, (consumed.get(k) ?? 0) + n);
    consumedBySection.set(b.section, consumed);
  }
  const remainder: PrunedSection[] = [];
  for (const s of sections) {
    const consumed = consumedBySection.get(s.section);
    const kept: string[] = [];
    for (const l of s.lines) {
      const k = l.replace(/\r$/, '');
      const left = consumed?.get(k) ?? 0;
      if (left > 0) consumed!.set(k, left - 1);
      else kept.push(l);
    }
    if (kept.length > 0) remainder.push({ section: s.section, count: kept.length, lines: kept, ...(s.head ? { head: s.head } : {}) });
  }
  return { pending: true, remainder };
}

/** The heading fields of one archive block (#6389: `keepRecentQuick` only on a run given --keep-recent-quick). */
interface ArchiveBlockMeta {
  date: string;
  cutoff: number | null;
  keepRecent: number | null;
  keepRecentQuick?: number;
}

/**
 * Structured form of one prune's STATE-ARCHIVE.md append (#5831): what the
 * archive is built on (`base`: the existing archive text, or the header when
 * the archive is absent), the separator inserted before the new block, and the
 * block itself — its heading fields and every pruned entry
 * per section, in order and with every occurrence kept.
 * `renderStateArchiveAppend` turns it into the text `publishPrunedToArchive`
 * writes.
 */
interface StateArchiveAppendPlan {
  base: string;
  /** '' when `base` is empty or ends with a newline; '\n\n' so the heading starts on its own line otherwise. */
  boundary: '' | '\n\n';
  block: ArchiveBlockMeta & { sections: ArchiveSection[] };
}

/** Pure: plan the archive append for one prune run. `existing` is null when the archive is absent. */
function planStateArchiveAppend(
  existing: string | null,
  sections: PrunedSection[],
  meta: { date: string; cutoff: number | null; keepRecent: number | null; keepRecentQuick?: number | null },
): StateArchiveAppendPlan {
  const base = existing ?? STATE_ARCHIVE_HEADER;
  const block: ArchiveBlockMeta & { sections: ArchiveSection[] } = {
    date: meta.date,
    cutoff: meta.cutoff,
    keepRecent: meta.keepRecent,
    sections: sections.map(s => ({ section: s.section, lines: [...s.lines], ...(s.head ? { head: [...s.head] } : {}) })),
  };
  if (typeof meta.keepRecentQuick === 'number') block.keepRecentQuick = meta.keepRecentQuick;
  return {
    base,
    boundary: base.length > 0 && !base.endsWith('\n') ? '\n\n' : '',
    block,
  };
}

/**
 * The heading line of a block (no line break). Without a quick part it is exactly the #5831 heading. #6389: a run
 * given --keep-recent-quick records the options it was given: `(quick: kept recent Q)`, or with --keep-recent too
 * `(phases 1-N, kept recent K; quick: kept recent Q)`, where `phases none` stands for a phase part with no positive
 * cutoff (skipped, never run at 0).
 */
function renderArchiveHeading(meta: ArchiveBlockMeta): string {
  if (meta.keepRecentQuick === undefined) {
    return `## Pruned ${meta.date} (phases 1-${meta.cutoff}, kept recent ${meta.keepRecent})`;
  }
  const parts: string[] = [];
  if (meta.keepRecent !== null) {
    parts.push(`phases ${meta.cutoff === null ? 'none' : `1-${meta.cutoff}`}, kept recent ${meta.keepRecent}`);
  }
  parts.push(`quick: kept recent ${meta.keepRecentQuick}`);
  return `## Pruned ${meta.date} (${parts.join('; ')})`;
}

/** One rendered `### ` section: name, blank line, table head (if any) and entries, blank line. */
function renderArchiveSection(section: ArchiveSection): string {
  return `### ${section.section}\n\n${[...(section.head ?? []), ...section.lines].join('\n')}\n\n`;
}

/**
 * Pure: render a plan to the archive text, in the `## Pruned ...` block format
 * the archive has always had.
 */
function renderStateArchiveAppend(plan: StateArchiveAppendPlan): string {
  const { block } = plan;
  let out = plan.base + plan.boundary + `${renderArchiveHeading(block)}\n\n`;
  for (const section of block.sections) out += renderArchiveSection(section);
  return out;
}

/**
 * #6389: structured form of extending the archive's LAST block in place: one interrupted run is one block, so a
 * same-options retry that finds rows the pending block lacks adds them to it rather than writing a second block.
 * `base` is the existing archive text; `heading` is the last block's heading line (offsets of its text, without the
 * line break) and the heading that replaces it; `insertions` put rows into sections the block already has, each at
 * the end of that section's last non-blank line (before the line break that ends it, so before the blank separator:
 * the rows continue the same table), as `\n` + the added lines; `tail` is the rendering of sections the block does
 * not have yet, placed at the block's end after a blank line: at `tailOffset`, which is the end of the archive when
 * the block is last, or else the start of the `## ` heading that ends the block (a hand-added `## Notes`, say), so the
 * section stays inside the block `parseLastArchiveBlock` reads back. Every other byte of the archive is kept. `date`
 * is the date the new heading records: the block's own (the date it was first written on), so a retry on a later day
 * does not restamp it; the run's date only when the heading has no `## Pruned <date> (` part to read it from. The rest
 * of the heading is the run's: a phase advance between the kill and the retry widens the cutoff the block covers. The
 * retry matcher reads the cutoff, K and N, never the date.
 */
interface StateArchiveExtendPlan {
  base: string;
  date: string;
  heading: { start: number; end: number; text: string };
  insertions: Array<{ offset: number; text: string }>;
  tail: string;
  tailOffset: number;
}

/** Pure (#6389): plan the in-place extension of the archive's last block. `existing` must hold a `## Pruned ` block. */
function planStateArchiveExtend(
  existing: string,
  sections: PrunedSection[],
  meta: { date: string; cutoff: number | null; keepRecent: number | null; keepRecentQuick?: number | null },
): StateArchiveExtendPlan {
  // Lines of the archive with their offsets; a line's text excludes its `\n` (but keeps a `\r`).
  const lines: Array<{ start: number; text: string }> = [];
  for (let pos = 0; ;) {
    const nl = existing.indexOf('\n', pos);
    lines.push({ start: pos, text: nl === -1 ? existing.slice(pos) : existing.slice(pos, nl) });
    if (nl === -1) break;
    pos = nl + 1;
  }
  let headingIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].text.startsWith('## Pruned ')) { headingIdx = i; break; }
  }
  if (headingIdx === -1) throw new Error('state prune: no archive block to extend');
  const headingText = lines[headingIdx].text.replace(/\r$/, '');
  const ownDate = /^## Pruned (\S+) \(/.exec(headingText);
  const date = ownDate === null ? meta.date : ownDate[1];
  const blockMeta: ArchiveBlockMeta = { date, cutoff: meta.cutoff, keepRecent: meta.keepRecent };
  if (typeof meta.keepRecentQuick === 'number') blockMeta.keepRecentQuick = meta.keepRecentQuick;

  // The end offset of each section's last non-blank line, within the last block.
  const lastLineEnd = new Map<string, number>();
  let current: string | null = null;
  // The line of the `## ` heading that ends the block, or -1 when the block runs to the end of the archive.
  let nextHeadingIdx = -1;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const text = lines[i].text.replace(/\r$/, '');
    if (text.startsWith('## ')) { nextHeadingIdx = i; break; }
    if (text.startsWith('### ')) {
      current = text.slice(4).trimEnd();
      if (!lastLineEnd.has(current)) lastLineEnd.set(current, lines[i].start + lines[i].text.length);
      continue;
    }
    if (current !== null && text.trim().length > 0) lastLineEnd.set(current, lines[i].start + lines[i].text.length);
  }

  const insertions: Array<{ offset: number; text: string }> = [];
  let tail = '';
  for (const s of sections) {
    const end = lastLineEnd.get(s.section);
    if (end !== undefined) {
      insertions.push({ offset: end, text: `\n${s.lines.join('\n')}` });
    } else {
      tail += renderArchiveSection({ section: s.section, lines: s.lines, ...(s.head ? { head: s.head } : {}) });
    }
  }
  let tailOffset = existing.length;
  if (nextHeadingIdx !== -1) {
    // Before the heading that ends the block; the rendered sections end with a blank line, so the heading keeps one.
    tailOffset = lines[nextHeadingIdx].start;
    if (tail.length > 0 && lines[nextHeadingIdx - 1].text.trim().length > 0) tail = '\n' + tail;
  } else if (tail.length > 0) {
    const ending = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    tail = ending + tail;
  }
  return {
    base: existing,
    date,
    heading: { start: lines[headingIdx].start, end: lines[headingIdx].start + headingText.length, text: renderArchiveHeading(blockMeta) },
    insertions: insertions.sort((a, b) => a.offset - b.offset),
    tail,
    tailOffset,
  };
}

/** Pure (#6389): apply an extension plan. */
function renderStateArchiveExtend(plan: StateArchiveExtendPlan): string {
  let out = '';
  let pos = 0;
  // Sorted by offset; the sort is stable, so at one offset a row insertion still comes before the tail.
  const edits = [
    { offset: plan.heading.start, end: plan.heading.end, text: plan.heading.text },
    ...plan.insertions.map(ins => ({ offset: ins.offset, end: ins.offset, text: ins.text })),
    { offset: plan.tailOffset, end: plan.tailOffset, text: plan.tail },
  ].sort((a, b) => a.offset - b.offset);
  for (const e of edits) {
    out += plan.base.slice(pos, e.offset) + e.text;
    pos = e.end;
  }
  return out + plan.base.slice(pos);
}

/** Undo handle for one archive publication (#5831). */
interface ArchiveRollback {
  /** Restore the archive after `stateErr` failed the STATE.md write; throws on failure. */
  restore(stateErr: unknown): void;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** One error carrying both the failure being handled and the one that hit while handling it. */
function combineFailure(primary: unknown, secondary: unknown, message: string): AggregateError {
  return new AggregateError([primary, secondary], message);
}

/** The outcome of one pure prune of STATE.md content. */
interface PruneRun {
  newContent: string;
  archivedSections: PrunedSection[];
}

/**
 * Decide which prune this invocation runs (#5831). The archive's last block
 * names a cutoff N in its heading. When N is larger than this run's cutoff and
 * does not exceed the current phase, and the prune at N EQUALS the block exactly
 * (per section, with multiplicity, `\r` ignored: the prune at N minus the block
 * is empty), the block is an interrupted run's, and this invocation completes it
 * by pruning at N. In every other case — no block, an unparsable or smaller N, an
 * N past the current phase, or a prune at N that holds entries the block does not
 * (added since the interruption) — this run's own cutoff stays in force.
 */
function chooseCutoffRun(
  block: ParsedArchiveBlock | null,
  first: PruneRun,
  cutoff: number,
  currentPhase: number,
  runPrune: (cutoff: number) => PruneRun,
): { run: PruneRun; cutoff: number } {
  if (block !== null && block.cutoff !== null && block.cutoff > cutoff && block.cutoff <= currentPhase) {
    const wider = runPrune(block.cutoff);
    const { pending, remainder } = subtractPendingBlock(block.sections, wider.archivedSections);
    if (pending && remainder.length === 0) return { run: wider, cutoff: block.cutoff };
  }
  return { run: first, cutoff };
}

/**
 * #6389: a phase-only prune never treats a block that records a quick part as its own interrupted run: that block
 * was written with a different set of options, so the phase-only run appends its whole prune. Every block written
 * before #6389 (and every phase-only block) is passed through unchanged, so a run without --keep-recent-quick
 * takes exactly the #5831 path.
 */
function phaseOnlyView(block: ParsedArchiveBlock | null): ParsedArchiveBlock | null {
  return block !== null && block.keepRecentQuick !== null ? null : block;
}

/**
 * #6389: the retention a quick-enabled run applies: the options it was given, or an interrupted run's when it
 * completes that one. `keepRecent` is null without --keep-recent.
 */
interface QuickPruneParams {
  cutoff: number | null;
  keepRecent: number | null;
  keepRecentQuick: number;
}

/** #6389: what a quick-enabled run does with the archive. */
type QuickPublication =
  | { kind: 'none' }
  | { kind: 'append'; sections: PrunedSection[] }
  | { kind: 'extend'; sections: PrunedSection[] };

/**
 * #6389: the decision for a run given --keep-recent-quick, against the archive's last block B (null: none). Three
 * outcomes, in order:
 *  1. Completion (adoption): B was written with the same option set (a phase part and a quick part exactly when this
 *     run has them), B's recorded parameters are at least as wide as this run's in every dimension (cutoff >= ours
 *     and <= the current phase; N <= ours) and wider in one, and the prune at B's parameters EQUALS B: the run
 *     completes B at B's parameters and archives nothing.
 *  2. Same options (B records the same K and N): the #5831 subtraction. When B is contained in this run's prune it
 *     is this run's pending publication: nothing is written when B holds everything, otherwise the rows and entries
 *     B lacks are added to B itself (one interrupted run = one block). When B is not contained, the whole prune is
 *     appended.
 *  3. Anything else: the whole prune is appended as a new block. Rows may then appear twice; none is lost.
 * Nothing is published when the chosen run archives nothing.
 */
function chooseQuickRun(
  block: ParsedArchiveBlock | null,
  first: PruneRun,
  params: QuickPruneParams,
  currentPhase: number,
  runPrune: (p: { cutoff: number | null; keepRecentQuick: number }) => PruneRun,
): { run: PruneRun; params: QuickPruneParams; publication: QuickPublication } {
  const own = (): { run: PruneRun; params: QuickPruneParams; publication: QuickPublication } => ({
    run: first,
    params,
    publication: first.archivedSections.length > 0 ? { kind: 'append', sections: first.archivedSections } : { kind: 'none' },
  });
  if (block === null || block.keepRecentQuick === null || (block.keepRecent !== null) !== (params.keepRecent !== null)) return own();

  // 1. completion at B's recorded parameters
  const quickWider = block.keepRecentQuick < params.keepRecentQuick;
  const quickOk = block.keepRecentQuick <= params.keepRecentQuick;
  let phaseOk = true;
  let phaseWider = false;
  if (params.keepRecent !== null) {
    if (block.cutoff === null) {
      phaseOk = params.cutoff === null;
    } else {
      phaseOk = block.cutoff <= currentPhase && (params.cutoff === null || block.cutoff >= params.cutoff);
      phaseWider = params.cutoff === null || block.cutoff > params.cutoff;
    }
  }
  if (quickOk && phaseOk && (quickWider || phaseWider)) {
    const at = { cutoff: params.keepRecent !== null ? block.cutoff : null, keepRecentQuick: block.keepRecentQuick };
    const wider = runPrune(at);
    const { pending, remainder } = subtractPendingBlock(block.sections, wider.archivedSections);
    if (pending && remainder.length === 0) {
      return { run: wider, params: { cutoff: at.cutoff, keepRecent: block.keepRecent, keepRecentQuick: at.keepRecentQuick }, publication: { kind: 'none' } };
    }
  }

  // 2. same options: this run's own pending publication
  if (block.keepRecent === params.keepRecent && block.keepRecentQuick === params.keepRecentQuick) {
    const { pending, remainder } = subtractPendingBlock(block.sections, first.archivedSections);
    if (pending) {
      return { run: first, params, publication: remainder.length > 0 ? { kind: 'extend', sections: remainder } : { kind: 'none' } };
    }
  }
  return own();
}

/**
 * The archive's current bytes for a prune that may append to it (#5831). A
 * symlinked or special archive is refused before it is read or snapshotted:
 * reading through a link would snapshot another file's bytes, and the rollback
 * would then replace the link itself. O_NOFOLLOW closes the window between the
 * lstat and the open: a link planted in between fails with ELOOP. Null when the
 * archive is absent.
 */
function readArchiveSnapshot(archivePath: string): Buffer | null {
  try {
    const archiveStat = fs.lstatSync(archivePath);
    if (!archiveStat.isFile()) {
      throw new Error(
        `state prune: ${archivePath} is ${archiveStat.isSymbolicLink() ? 'a symlink' : 'not a regular file'}; ` +
        'refusing to archive into it. STATE.md was not changed.',
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return platformReadBytesSync(archivePath, { noFollow: true });
}

/** #6389 test seam: observe each archive publication's IR once it is written (like `_setStateLockTestHooks`). */
interface StatePruneTestHooks {
  onArchivePublication?: (publication: {
    archivePath: string;
    kind: 'append' | 'extend';
    block: ArchiveBlockMeta & { sections: ArchiveSection[] };
  }) => void;
}
const _statePruneTestHooks: StatePruneTestHooks = {};

/**
 * Write one archive text atomically and return the handle that puts the archive back exactly as it was (#5831).
 * Shared by the append (#5831) and the in-place extension (#6389) publications.
 */
function writeArchiveWithRollback(
  statePath: string,
  stateBytes: Buffer,
  archivePath: string,
  archiveBytes: Buffer | null,
  text: string,
): ArchiveRollback {
  // STATE.md's permission bits, so a restore from the snapshot puts them back too. Only a regular
  // file has bits worth keeping: a symlink's own mode (0o777) is never applied to the restored file.
  const stateStat = fs.lstatSync(statePath);
  const stateMode = stateStat.isFile() ? stateStat.mode & 0o777 : undefined;
  // The file this run created, by the identity the write reports once it is published: a
  // rollback to "absent" removes only that file, never one another process put at the path.
  let created: FileIdentity | undefined;
  try {
    platformWriteSync(archivePath, text, {
      atomic: true,
      onCreated: (id) => { created = id; },
    });
  } catch (writeErr) {
    restoreArchiveAfterFailedWrite(archivePath, archiveBytes, writeErr);
    throw writeErr;
  }

  return {
    restore(stateErr: unknown): void {
      // Roll back only once STATE.md provably holds the entries again (its
      // bytes are exactly the pre-write snapshot). If the failed write changed
      // or removed it, put the snapshot back first; if that fails too, the
      // archive copy may be the only one left — keep it.
      let stateNow: Buffer | null;
      try {
        stateNow = platformReadBytesSync(statePath);
      } catch (readErr) {
        throw combineFailure(
          stateErr,
          readErr,
          `state prune: writing STATE.md failed (${errMessage(stateErr)}) and STATE.md could not be re-read to verify ` +
          `its condition (${errMessage(readErr)}). STATE-ARCHIVE.md was left as written and holds the pruned entries; ` +
          'check STATE.md before pruning again.',
        );
      }
      if (stateNow === null || !stateNow.equals(stateBytes)) {
        try {
          platformRestoreFileSync(statePath, stateBytes, { mode: stateMode });
        } catch (stateRestoreErr) {
          throw combineFailure(
            stateErr,
            stateRestoreErr,
            `state prune: writing STATE.md failed (${errMessage(stateErr)}) and left it changed, and putting its ` +
            `previous content back also failed (${errMessage(stateRestoreErr)}). STATE-ARCHIVE.md was left as written ` +
            'and holds the pruned entries; check STATE.md before pruning again.',
          );
        }
      }
      try {
        if (archiveBytes !== null) platformRestoreFileSync(archivePath, archiveBytes);
        else if (created !== undefined) platformRestoreFileSync(archivePath, null, { unlinkOnlyIf: created });
      } catch (restoreErr) {
        throw combineFailure(
          stateErr,
          restoreErr,
          `state prune: writing STATE.md failed (${errMessage(stateErr)}) and restoring STATE-ARCHIVE.md also failed ` +
          `(${errMessage(restoreErr)}). The pruned entries are in both files for now; pruning again with the same ` +
          'options only removes them from STATE.md (the archived block is recognised by its content).',
        );
      }
    },
  };
}

/**
 * Append one `## Pruned <date> ...` block to STATE-ARCHIVE.md and return the
 * prune it archived, the cutoff it ran at, and a handle that puts the archive
 * back exactly as it was (#5831).
 *
 * Callers must hold the STATE.md lock (cmdStatePrune calls this from inside
 * its `readModifyWriteStateMd` transform). The write is atomic — temp file +
 * rename with no direct-write fallback (`platformWriteSync` `atomic`) — and
 * throws on failure, so the caller's STATE.md rewrite never happens without
 * it and a failed write leaves the archive's previous bytes in place. Should
 * the archive still differ from its snapshot after a failed write, it is
 * restored before the error propagates.
 *
 * Retry detection is by content, not by a hidden marker: when the archive's
 * most recent block is contained, per section and with multiplicity, in what
 * this run prunes (`subtractPendingBlock`), an earlier run published that block
 * but never rewrote STATE.md (killed between the two writes, or a failed
 * STATE.md write whose archive restore also failed). Only the entries not
 * already in that block are appended, and nothing is written (`rollback` is
 * null) when none are left, so the retry just rewrites STATE.md. A last block
 * that is not contained in this prune is a different run, and the whole prune
 * is appended. Identical text already in the last block is treated as
 * archived: nothing is lost, and it is not archived a second time.
 *
 * The interrupted run is completed, not duplicated, when this run's cutoff is
 * smaller: if the block's heading names a larger cutoff N (no greater than the
 * current phase) and the prune at N equals the block exactly, this invocation
 * prunes at N instead (see `chooseCutoffRun`; the block's entries leave
 * STATE.md and nothing is archived twice). Otherwise this run's own cutoff stays
 * in force and the whole prune is appended (duplicated, never lost), so entries
 * added since the interruption are never pruned early.
 *
 * #6389: this is the phase-only path (no --keep-recent-quick), unchanged except that a last block recording a quick
 * part is a different run (`phaseOnlyView`). A quick-enabled run goes through `publishQuickPruneToArchive`.
 */
function publishPrunedToArchive(
  statePath: string,
  archivePath: string,
  first: PruneRun,
  runPrune: (cutoff: number) => PruneRun,
  cutoff: number,
  currentPhase: number,
  keepRecent: number,
): { run: PruneRun; cutoff: number; rollback: ArchiveRollback | null } {
  const stateBytes = platformReadBytesSync(statePath);
  if (stateBytes === null) throw new Error(`state prune: ${statePath} disappeared while its lock was held`);
  const archiveBytes = readArchiveSnapshot(archivePath);
  const existing = archiveBytes === null ? null : archiveBytes.toString('utf-8');
  const lastBlock = phaseOnlyView(existing === null ? null : parseLastArchiveBlock(existing));
  const chosen = chooseCutoffRun(lastBlock, first, cutoff, currentPhase, runPrune);
  const run = chosen.run;
  const effectiveCutoff = chosen.cutoff;
  const { pending, remainder } = subtractPendingBlock(lastBlock === null ? null : lastBlock.sections, run.archivedSections);
  if (pending && remainder.length === 0) return { run, cutoff: effectiveCutoff, rollback: null };

  const plan = planStateArchiveAppend(existing, remainder, { date: realClock.localToday(), cutoff: effectiveCutoff, keepRecent });
  const rollback = writeArchiveWithRollback(statePath, stateBytes, archivePath, archiveBytes, renderStateArchiveAppend(plan));
  if (_statePruneTestHooks.onArchivePublication) _statePruneTestHooks.onArchivePublication({ archivePath, kind: 'append', block: plan.block });
  return { run, cutoff: effectiveCutoff, rollback };
}

/**
 * #6389: the archive step of a run given --keep-recent-quick, inside the same archive-first transaction and under
 * the same lock as `publishPrunedToArchive`. The archive is read (and the run chosen, `chooseQuickRun`) even when
 * this run's own prune is empty, so a retry that keeps more rows still completes an interrupted run; it is written
 * only when the chosen publication adds something: a new block (`append`) or rows and entries added to the pending
 * last block in place (`extend`).
 */
function publishQuickPruneToArchive(
  statePath: string,
  archivePath: string,
  first: PruneRun,
  runPrune: (p: { cutoff: number | null; keepRecentQuick: number }) => PruneRun,
  params: QuickPruneParams,
  currentPhase: number,
): { run: PruneRun; params: QuickPruneParams; rollback: ArchiveRollback | null } {
  const stateBytes = platformReadBytesSync(statePath);
  if (stateBytes === null) throw new Error(`state prune: ${statePath} disappeared while its lock was held`);
  const archiveBytes = readArchiveSnapshot(archivePath);
  const existing = archiveBytes === null ? null : archiveBytes.toString('utf-8');
  const lastBlock = existing === null ? null : parseLastArchiveBlock(existing);
  const chosen = chooseQuickRun(lastBlock, first, params, currentPhase, runPrune);
  if (chosen.publication.kind === 'none') return { run: chosen.run, params: chosen.params, rollback: null };

  const meta = {
    date: realClock.localToday(),
    cutoff: chosen.params.cutoff,
    keepRecent: chosen.params.keepRecent,
    keepRecentQuick: chosen.params.keepRecentQuick,
  };
  let text: string;
  let block: ArchiveBlockMeta & { sections: ArchiveSection[] };
  if (chosen.publication.kind === 'append') {
    const plan = planStateArchiveAppend(existing, chosen.publication.sections, meta);
    text = renderStateArchiveAppend(plan);
    block = plan.block;
  } else {
    const plan = planStateArchiveExtend(existing as string, chosen.publication.sections, meta);
    text = renderStateArchiveExtend(plan);
    const inBlock = new Set((lastBlock as ParsedArchiveBlock).sections.map(s => s.section));
    block = {
      date: plan.date, cutoff: meta.cutoff, keepRecent: meta.keepRecent, keepRecentQuick: meta.keepRecentQuick,
      sections: chosen.publication.sections.map(s => ({
        section: s.section,
        lines: [...s.lines],
        ...(s.head && !inBlock.has(s.section) ? { head: [...s.head] } : {}),
      })),
    };
  }
  const rollback = writeArchiveWithRollback(statePath, stateBytes, archivePath, archiveBytes, text);
  if (_statePruneTestHooks.onArchivePublication) {
    _statePruneTestHooks.onArchivePublication({ archivePath, kind: chosen.publication.kind, block });
  }
  return { run: chosen.run, params: chosen.params, rollback };
}

/**
 * #5831: after the archive write itself threw, put the archive back to its
 * snapshot if it no longer matches it. The atomic write leaves the destination
 * untouched on failure, so this normally finds nothing to do; it guards the
 * earlier entries against any write path that damages the file and then
 * throws. A failed check or restore is reported alongside the write error.
 */
function restoreArchiveAfterFailedWrite(
  archivePath: string,
  archiveBytes: Buffer | null,
  writeErr: unknown,
): void {
  try {
    const now = platformReadBytesSync(archivePath);
    if (archiveBytes === null && now !== null) {
      // No archive existed and one does now, though the write failed: it is not this run's, so it is never deleted.
      throw Object.assign(
        new Error(`ESTALE: ${archivePath} appeared during the failed write and was not created by this run — left in place`),
        { code: 'ESTALE' },
      );
    }
    const unchanged = now === null ? archiveBytes === null : archiveBytes !== null && now.equals(archiveBytes);
    if (!unchanged) platformRestoreFileSync(archivePath, archiveBytes);
  } catch (restoreErr) {
    throw combineFailure(
      writeErr,
      restoreErr,
      `state prune: writing STATE-ARCHIVE.md failed (${errMessage(writeErr)}) and putting it back to its previous ` +
      `content also failed (${errMessage(restoreErr)}). STATE.md was not changed and still holds every entry; ` +
      'check STATE-ARCHIVE.md for earlier archived entries.',
    );
  }
}

/**
 * #6389: refuse a --keep-recent-quick prune while a quick-task batch has an item whose row the prune must leave:
 * a pending item (it can still append its row), or a failed or blocked item whose row is already in `stateContent`
 * (a completion that wrote the row but not the manifest; `resumeBatch` completes it from that row, #7006 review).
 * Other failed and blocked items do not block. A manifest that cannot be read refuses too.
 */
function refuseQuickPruneDuringBatchItems(ctx: ProjectContext, stateContent: string): void {
  // Required here, not at module load: quick-batch.cts takes `readModifyWriteStateMd` from this module when it loads.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6389 breaks the import cycle with quick-batch.cts
  const { findUnprunableBatchItems } = require('./quick-batch.cjs') as {
    findUnprunableBatchItems: (ctx: ProjectContext, stateContent: string) =>
      { ok: true; value: Array<{ batchId: string; quickId: string; status: string }> } | { ok: false; reason: string };
  };
  const found = findUnprunableBatchItems(ctx, stateContent);
  if (!found.ok) {
    error(
      `state prune --keep-recent-quick: a quick-task batch manifest could not be read (${found.reason}), so it cannot be ` +
      'shown to hold no pending item; nothing was pruned. Repair or remove that batch first.',
      ERROR_REASON.STATE_PRUNE_QUICK_BATCH_UNFINISHED,
    );
    return;
  }
  if (found.value.length > 0) {
    const first = found.value[0];
    const what = first.status === 'pending' ? 'a pending item' : `a ${first.status} item whose row is already in STATE.md`;
    error(
      `state prune --keep-recent-quick: quick-task batch ${formatDiagnosticToken(first.batchId)} has ${what} ` +
      `(${formatDiagnosticToken(first.quickId)}${found.value.length > 1 ? `, and ${found.value.length - 1} more` : ''}); ` +
      'nothing was pruned. Finish or resume the batch (a resume completes an item whose row exists), or remove it, ' +
      'then prune again.',
      ERROR_REASON.STATE_PRUNE_QUICK_BATCH_UNFINISHED,
    );
  }
}

/**
 * #6542 review: at most this many UTF-16 code units of a refused `--keep-recent` (or #6389 `--keep-recent-quick`)
 * string are echoed in the error, then `…` and the value's length in code units (the message calls them
 * characters). The value is whatever the caller passed, of any length.
 */
const KEEP_RECENT_ECHO_MAX_CHARS = 64;

function describeRefusedKeepRecent(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return typeof value;
  if (value.length <= KEEP_RECENT_ECHO_MAX_CHARS) return formatDiagnosticToken(value);
  // Never end on half a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(value[KEEP_RECENT_ECHO_MAX_CHARS - 1]) ? KEEP_RECENT_ECHO_MAX_CHARS - 1 : KEEP_RECENT_ECHO_MAX_CHARS;
  return `${formatDiagnosticToken(value.slice(0, end))}… (${value.length} characters)`;
}

/**
 * #6542: the one owner of the `--keep-recent` rule. The state router calls it for the CLI flag and reports its
 * TypeError as a usage error; `cmdStatePrune` calls it for every programmatic caller (the auto-prune after
 * `phase complete` passes `'3'`). `undefined` is the default 3; otherwise a whole number >= 0, as a safe integer
 * or a string of ASCII digits (`0` keeps no recent phase: the cutoff is the current phase). Leading zeros are
 * allowed (`'007'` is 7) and the number `-0` is 0; a sign, a fraction, an exponent, whitespace and non-ASCII digits
 * are not. Anything else throws a TypeError before STATE.md is read. This replaces `parseInt(...) || 3`, which
 * turned `0` into 3 and let a negative value move the cutoff past the current phase.
 */
function parseKeepRecent(value: unknown): number {
  if (value === undefined) return 3;
  return parseWholeNumberFlag('--keep-recent', value);
}

/**
 * #6389: `--keep-recent-quick N` (and the programmatic `keepRecentQuick`) under the `--keep-recent` rule, with no
 * default: the router calls it for the CLI flag and reports its TypeError as a usage error, and `cmdStatePrune`
 * applies it again for programmatic callers. `0` archives every Quick Tasks row.
 */
function parseKeepRecentQuick(value: unknown): number {
  return parseWholeNumberFlag('--keep-recent-quick', value);
}

/**
 * The rule `parseKeepRecent` and `parseKeepRecentQuick` share (#6542, #6389), so the two flags cannot drift: a
 * whole number >= 0, as a safe integer or a string of ASCII digits. Leading zeros are allowed (`'007'` is 7) and
 * the number `-0` is 0; a sign, a fraction, an exponent, whitespace and non-ASCII digits are not. Anything else
 * throws a TypeError naming `flag`, with the refused value echoed under the bound above.
 */
function parseWholeNumberFlag(flag: string, value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new TypeError(`state prune: ${flag} must be a whole number >= 0 (got ${describeRefusedKeepRecent(value)})`);
  }
  // The number -0 passes both checks; return +0 so a result never reports `keep_recent: -0` (or `keep_recent_quick`).
  return n === 0 ? 0 : n;
}

/**
 * Prune old entries from STATE.md sections that grow unboundedly (#1970).
 * Moves decisions, recently-completed summaries, and resolved blockers
 * older than keepRecent phases to STATE-ARCHIVE.md.
 *
 * Options:
 *   keepRecent: number of recent phases to retain, a whole number >= 0 (default: 3; #6542)
 *   keepRecentQuick: #6389, keep the last N Quick Tasks rows and archive the rest (opt-in; the same rule, no default)
 *   dryRun: if true, return what would be pruned without modifying STATE.md
 *
 * Without keepRecentQuick: exactly the #1970/#5831 phase prune. With it: `cmdStatePruneQuick`.
 *
 * Returns the result object it emits (also when `silent`), so callers can tell
 * whether anything was actually pruned.
 */
function cmdStatePrune(ctx: ProjectContext, options: StatePruneOptions, raw: boolean): StatePruneResult {
  requireProjectContext(ctx, 'cmdStatePrune');
  if (options.keepRecentQuick !== undefined) {
    const n = parseKeepRecentQuick(options.keepRecentQuick);
    try {
      return cmdStatePruneQuick(ctx, { ...options, keepRecentQuick: n }, raw);
    } catch (err) {
      if (err instanceof StatePruneQuickTableError) error(err.message, ERROR_REASON.STATE_PRUNE_QUICK_TABLE_UNRECOGNIZED);
      throw err;
    }
  }
  const silent = !!options.silent;
  const emit = silent ? () => {} : (result: Record<string, unknown>, r: boolean, v?: string) => output(result, r, v);
  const finish = (result: StatePruneResult, v?: string): StatePruneResult => {
    emit({ ...result }, raw, v);
    return result;
  };
  const statePath = planningPaths(ctx).state;

  const keepRecent = parseKeepRecent(options.keepRecent);
  const dryRun = !!options.dryRun;
  // Resolve the current phase via `resolveCurrentPhaseId` — the shared owner of
  // the canonical frontmatter → `Current Phase` field → scoped prose ladder
  // (#1760 origin, #1776 scoping, #3187 ownership; see its doc comment). Prune
  // engages on a template-conformant STATE.md instead of bailing "Only 0
  // phases" (#1760). #3231/#3481 routed the phase-labeled write commands
  // through the same helper rather than leaving a second copy of the ladder here.
  // Read through the non-blocking seam: a FIFO or device at STATE.md fails with ENXIO and a
  // directory with EISDIR instead of blocking this process.
  const stateBytesBefore = platformReadBytesSync(statePath);
  if (stateBytesBefore === null) {
    emit({ error: 'STATE.md not found' }, raw);
    return { pruned: false, error: 'STATE.md not found' };
  }
  const currentPhase = currentPhaseForPrune(ctx, statePath, stateBytesBefore);
  const cutoff = currentPhase - keepRecent;

  if (cutoff <= 0) {
    return finish({ pruned: false, reason: `Only ${currentPhase} phases — nothing to prune with --keep-recent ${keepRecent}` }, 'false');
  }

  const archivePath = path.join(path.dirname(statePath), 'STATE-ARCHIVE.md');
  const archived: PrunedSection[] = [];

  // ADR-1769 Phase 7: the section-pruning is the pure `pruneCore` in
  // src/state-transition.cts (byte-identical tokenizeHeadings section splicing).
  // This adapter owns currentPhase derivation (#1760 `Phase`/`Current Phase`
  // fallback above), dry-run, and STATE-ARCHIVE.md writes.
  const runPruneCore = (content: string, atCutoff: number = cutoff): PruneRun => {
    const result = transitionCore(content, { kind: 'prune', cutoff: atCutoff }, { clock: realClock });
    return {
      newContent: result.content,
      archivedSections: ((result.data as { archivedSections?: PrunedSection[] } | undefined)?.archivedSections) ?? [],
    };
  };

  if (dryRun) {
    // Dry-run: compute what would be pruned without writing anything
    const dryBytes = platformReadBytesSync(statePath);
    if (dryBytes === null) {
      emit({ error: 'STATE.md not found' }, raw);
      return { pruned: false, error: 'STATE.md not found' };
    }
    const dryContent = dryBytes.toString('utf-8');
    let result = runPruneCore(dryContent);
    let dryCutoff = cutoff;
    if (result.archivedSections.length > 0) {
      // The same decision the real run makes, with the archive read-only: an interrupted run's
      // block is completed at its cutoff. Like the real run, the preview lists every entry the
      // effective prune removes from STATE.md, those already in that block included.
      const archiveBytes = readArchiveSnapshot(archivePath);
      const block = phaseOnlyView(archiveBytes === null ? null : parseLastArchiveBlock(archiveBytes.toString('utf-8')));
      const chosen = chooseCutoffRun(block, result, cutoff, currentPhase, (atCutoff) => runPruneCore(dryContent, atCutoff));
      result = chosen.run;
      dryCutoff = chosen.cutoff;
    }
    const wouldArchive = result.archivedSections;
    const totalPruned = wouldArchive.reduce((sum, s) => sum + s.count, 0);
    return finish({
      pruned: false,
      dry_run: true,
      cutoff_phase: dryCutoff,
      keep_recent: keepRecent,
      sections: wouldArchive.map(s => ({ section: s.section, entries_would_archive: s.count })),
      total_would_archive: totalPruned,
      note: totalPruned > 0 ? 'Run without --dry-run to actually prune' : 'Nothing to prune',
    }, totalPruned > 0 ? 'true' : 'false');
  }

  // #5831: archive first, then STATE.md, with rollback. Everything runs
  // inside readModifyWriteStateMd, i.e. under the STATE.md lock, which also
  // serializes archive writers (this is the only one):
  //   1. compute the prune and snapshot the archive's exact bytes (or absence);
  //   2. publish the archive atomically (old content + one `## Pruned ...`
  //      block), appending only the entries the archive's latest block does
  //      not already hold, or skipping it when that block holds them all
  //      (content match, see publishPrunedToArchive);
  //   3. write STATE.md. If that throws, `onWriteFailure` restores the archive
  //      to its snapshot (or deletes it if it was absent) and the error is
  //      rethrown, so both files are as they were before the prune.
  // Both writes are atomic (temp file + rename, no truncating fallback). A
  // failed archive write (step 2) leaves the archive's previous bytes and
  // throws out of the transform before STATE.md is touched; a failed STATE.md
  // write leaves it as it was (or is put back from the snapshot) before the
  // archive is restored. When a restore itself fails, the archive is kept, so
  // the pruned entries are in at least one file (only a STATE.md write that
  // damaged STATE.md and whose restore also failed can cost unpruned content,
  // and that error says so). A process killed between steps 2
  // and 3 (or a failed archive restore) leaves the entries in both files;
  // re-running the prune then finds the archive's latest block contained in
  // what it prunes and appends only what that block lacks (nothing, for the
  // same options), so each entry is archived once even when the cutoff grew or
  // other state commands rewrote STATE.md in between. A re-run at a SMALLER
  // cutoff completes the interrupted run: when the block's heading names a
  // larger cutoff N, N is no greater than the current phase, and the prune at N
  // equals the archived block exactly, this invocation prunes at N (reported as
  // `cutoff_phase`). Otherwise (entries added, edited or removed since the
  // interruption, or an N past the current phase) this run's own cutoff stays in
  // force and the whole prune is appended (duplicated, never lost).
  let rollback: ArchiveRollback | null = null;
  let effectiveCutoff = cutoff;
  readModifyWriteStateMd(statePath, (content) => {
    let result = runPruneCore(content);
    if (result.archivedSections.length > 0) {
      const published = publishPrunedToArchive(
        statePath, archivePath, result, (atCutoff) => runPruneCore(content, atCutoff), cutoff, currentPhase, keepRecent,
      );
      result = published.run;
      effectiveCutoff = published.cutoff;
      rollback = published.rollback;
    }
    archived.push(...result.archivedSections);
    return result.newContent;
  }, ctx, {
    atomicWrite: true,
    onWriteFailure: (stateErr) => {
      if (rollback !== null) rollback.restore(stateErr);
    },
  });

  const totalPruned = archived.reduce((sum, s) => sum + s.count, 0);
  return finish({
    pruned: totalPruned > 0,
    cutoff_phase: effectiveCutoff,
    keep_recent: keepRecent,
    sections: archived.map(s => ({ section: s.section, entries_archived: s.count })),
    total_archived: totalPruned,
    archive_file: totalPruned > 0 ? 'STATE-ARCHIVE.md' : null,
  }, totalPruned > 0 ? 'true' : 'false');
}

/**
 * The integer current phase prune works from: `resolveCurrentPhaseId` (the canonical ladder, #1760/#1776/#3187)
 * parsed as an integer; a non-numeric or absent id is 0.
 */
function currentPhaseForPrune(ctx: ProjectContext, statePath: string, stateBytes: Buffer): number {
  const rawState = stateBytes.toString('utf-8');
  const fm = extractFrontmatter(rawState, statePath) as Record<string, unknown>;
  const body = stripFrontmatter(rawState);
  // Prune needs an integer cutoff, so it parses the resolved id itself; a
  // non-numeric or absent id lands on 0 and prune bails, as before.
  return parseInt(String(resolveCurrentPhaseId(fm, body, resolvePhaseIdConvention(ctx), phaseDirectoryOptions(ctx))), 10) || 0;
}

/**
 * #6389: `state prune` given --keep-recent-quick N. The quick part keeps the last N rows of the Quick Tasks table
 * and moves the older rows, verbatim, to STATE-ARCHIVE.md; it needs no phase position. With --keep-recent K too,
 * the phase part runs in the same block and the same STATE.md write when its cutoff (current phase - K, K parsed
 * as the phase-only prune parses it) is positive, and is skipped otherwise (never run at 0). Refuses while a
 * quick-task batch has an item whose row it must leave. The archive-first transaction, rollback and lock are the phase prune's.
 *
 * Result: the phase prune's keys plus `keep_recent_quick`; `cutoff_phase`, `keep_recent` and `keep_recent_quick` are
 * the options applied: an interrupted block's when the run completed it. `cutoff_phase` is null when no phase part ran,
 * `keep_recent` null without --keep-recent.
 */
function cmdStatePruneQuick(
  ctx: ProjectContext,
  options: StatePruneOptions & { keepRecentQuick: number },
  raw: boolean,
): StatePruneResult {
  const silent = !!options.silent;
  const emit = silent ? () => {} : (result: Record<string, unknown>, r: boolean, v?: string) => output(result, r, v);
  const finish = (result: StatePruneResult, v?: string): StatePruneResult => {
    emit({ ...result }, raw, v);
    return result;
  };
  const statePath = planningPaths(ctx).state;
  const dryRun = !!options.dryRun;
  // #6542: K under parseKeepRecent's rule, as the phase-only prune reads it; absent, there is no phase part.
  const keepRecent = options.keepRecent === undefined ? null : parseKeepRecent(options.keepRecent);

  const stateBytesBefore = platformReadBytesSync(statePath);
  if (stateBytesBefore === null) {
    emit({ error: 'STATE.md not found' }, raw);
    return { pruned: false, error: 'STATE.md not found' };
  }

  const currentPhase = keepRecent === null ? 0 : currentPhaseForPrune(ctx, statePath, stateBytesBefore);
  const cutoff = keepRecent !== null && currentPhase - keepRecent > 0 ? currentPhase - keepRecent : null;
  const params: QuickPruneParams = { cutoff, keepRecent, keepRecentQuick: options.keepRecentQuick };
  const archivePath = path.join(path.dirname(statePath), 'STATE-ARCHIVE.md');

  const runPruneCore = (content: string, at: { cutoff: number | null; keepRecentQuick: number }): PruneRun => {
    const result = transitionCore(content, { kind: 'prune', cutoff: at.cutoff, keepRecentQuick: at.keepRecentQuick }, { clock: realClock });
    return {
      newContent: result.content,
      archivedSections: ((result.data as { archivedSections?: PrunedSection[] } | undefined)?.archivedSections) ?? [],
    };
  };
  const resultOf = (applied: QuickPruneParams, sections: PrunedSection[], key: 'entries_archived' | 'entries_would_archive') => ({
    cutoff_phase: applied.cutoff,
    keep_recent: applied.keepRecent,
    keep_recent_quick: applied.keepRecentQuick,
    sections: sections.map(s => ({ section: s.section, [key]: s.count })),
    total: sections.reduce((sum, s) => sum + s.count, 0),
  });

  if (dryRun) {
    const dryContent = stateBytesBefore.toString('utf-8');
    refuseQuickPruneDuringBatchItems(ctx, dryContent);
    const first = runPruneCore(dryContent, params);
    // The same decision the real run makes, with the archive read-only.
    const archiveBytes = readArchiveSnapshot(archivePath);
    const block = archiveBytes === null ? null : parseLastArchiveBlock(archiveBytes.toString('utf-8'));
    const chosen = chooseQuickRun(block, first, params, currentPhase, (at) => runPruneCore(dryContent, at));
    const r = resultOf(chosen.params, chosen.run.archivedSections, 'entries_would_archive');
    return finish({
      pruned: false,
      dry_run: true,
      cutoff_phase: r.cutoff_phase,
      keep_recent: r.keep_recent,
      keep_recent_quick: r.keep_recent_quick,
      sections: r.sections,
      total_would_archive: r.total,
      note: r.total > 0 ? 'Run without --dry-run to actually prune' : 'Nothing to prune',
    }, r.total > 0 ? 'true' : 'false');
  }

  let rollback: ArchiveRollback | null = null;
  let applied = params;
  const archived: PrunedSection[] = [];
  // Locks (#7006 review): the planning lock and, inside it, the STATE.md lock, with the batch-item check inside
  // both, right before the move. completeQuickItem, createBatch and resumeBatch hold the planning lock (not the
  // STATE.md lock) while they write a row or a manifest, so no batch starts and no item appends its row between the
  // check and the move or during it. The order is phase complete's (planning, then STATE.md); nothing that holds the
  // STATE.md lock takes the planning lock. The dry run above writes nothing and checks without the locks.
  withPlanningLock(ctx, () => readModifyWriteStateMd(statePath, (content) => {
    refuseQuickPruneDuringBatchItems(ctx, content);
    const first = runPruneCore(content, params);
    const published = publishQuickPruneToArchive(statePath, archivePath, first, (at) => runPruneCore(content, at), params, currentPhase);
    applied = published.params;
    rollback = published.rollback;
    archived.push(...published.run.archivedSections);
    return published.run.newContent;
  }, ctx, {
    // When only Quick Tasks rows moved, curated `progress.*` stays, as in quick-tasks-append (#3356). Asked of the
    // run applied: it can be an interrupted one whose phase part moved entries.
    resync: () => archived.some((s) => s.section !== QUICK_ARCHIVE_SECTION),
    atomicWrite: true,
    onWriteFailure: (stateErr) => {
      if (rollback !== null) rollback.restore(stateErr);
    },
  }));

  const r = resultOf(applied, archived, 'entries_archived');
  return finish({
    pruned: r.total > 0,
    cutoff_phase: r.cutoff_phase,
    keep_recent: r.keep_recent,
    keep_recent_quick: r.keep_recent_quick,
    sections: r.sections,
    total_archived: r.total,
    archive_file: r.total > 0 ? 'STATE-ARCHIVE.md' : null,
  }, r.total > 0 ? 'true' : 'false');
}

/**
 * Rebuild STATE.md body structure from canonical sources (ADR-1817).
 *
 * Implements the `gsd state rebuild` subcommand (issue #1817 Phase 2, #1826).
 * Wires the pure `rebuildCore` transition (Phase 1, #1827) to the CLI:
 *   - Locks via `readModifyWriteStateMd` (real path) or reads-only (dry-run).
 *   - Wires `phaseInventoryProvider` to a real `.planning/phases/` disk scan.
 *   - `--dry-run`: computes the rebuild, emits a structured diff, writes nothing.
 *   - `--verbose`: emits the audit-log entries to stderr (in addition to the
 *     `## Rebuild Log` section that `rebuildCore` already appends to STATE.md).
 *
 * Per ADR-1817 §5 this is the heavy/manual counterpart to the lightweight,
 * auto-triggered `state sync` (3 frontmatter fields). The two compose
 * non-overlappingly.
 */
function cmdStateRebuild(ctx: ProjectContext, options: StateRebuildOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStateRebuild');
  const silent = !!options.silent;
  const emit = silent ? () => {} : (result: Record<string, unknown>, r: boolean, v?: string) => output(result, r, v);
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) { emit({ error: 'STATE.md not found' }, raw); return; }

  const dryRun = !!options.dryRun;
  const verbose = !!options.verbose;

  // Wire phaseInventoryProvider to a real `.planning/phases/` disk scan. This
  // is the same canonical source `buildStateFrontmatter` consults; the Leaky-
  // Abstractions guard in `rebuildCore` (ADR-1817 §1) keeps the pure core
  // testable without this dep — here we provide it.
  //
  // #3057 B1: a missing `.planning/phases/` directory is genuinely "nothing
  // to reconcile" (`ok:true, phases: []`) — but a `readdirSync`/`statSync`
  // THROW on a directory that DOES exist (permission fault, corrupted
  // mount, etc.) is a real scan failure (`ok:false`). The old implementation
  // returned `null` for both, so `state rebuild` could report success while
  // by-phase-table reconciliation silently never ran. Per-entry stat
  // failures (an individual phase dir vanishing mid-scan) still `continue`
  // past that one entry — that is not a whole-scan failure.
  const phaseInventoryProvider = (): PhaseInventoryResult => {
    try {
      const phasesDir = path.join(planningPaths(ctx).planning, 'phases');
      if (!fs.existsSync(phasesDir) || !fs.statSync(phasesDir).isDirectory()) return { ok: true, phases: [] };
      // #3185: deliberately NOT listMilestonePhaseDirs. `state rebuild` is a
      // RECONCILIATION pass against ground truth -- it must see every phase
      // directory on disk so an orphan STATE.md row for a phase that no longer
      // exists (or sits outside the current window) is dropped. Scoping this
      // would make the rebuild silently preserve stale rows.
      const entries = fs.readdirSync(phasesDir);
      const records: PhaseInventoryRecord[] = [];
      for (const entry of entries) {
        const full = path.join(phasesDir, entry);
        let stat: fs.Stats;
        try { stat = fs.statSync(full); } catch { continue; }
        if (!stat.isDirectory()) continue;
        // Directory-name convention: `<NN>-<slug>` (e.g. `03-test-phase`).
        const m = entry.match(/^(\d+)-(.+)$/);
        if (!m) continue;
        // #3183 (lint-plan-count-drift / ADR-3180 Decision 2): source
        // planCount/summaryCount from the single owner (scanPhasePlans)
        // instead of a local root-only `-PLAN.md`/`-SUMMARY.md` readdirSync
        // filter — picks up bare PLAN.md/SUMMARY.md and nested plans/. A
        // non-COMPLETE scope (TRUNCATED: nested plans/ unreadable;
        // UNREADABLE: `full` itself unreadable) is not a trustworthy count —
        // throw so it surfaces via the outer catch as a real scan failure
        // (`ok:false`), mirroring the #3057 B1 contract documented above for
        // the sibling `fs.readdirSync(phasesDir)` failure mode, rather than
        // silently reporting an undercount.
        const scan = scanPhasePlans(full);
        if (scan.scope !== SCOPE.COMPLETE) {
          throw new Error(`could not fully scan plan directory (scope ${scan.scope}): ${full}`);
        }
        const { planCount, summaryCount } = scan;
        records.push({ number: m[1], name: m[2], planCount, summaryCount });
      }
      return { ok: true, phases: records };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  };

  const deps: StateTransitionDeps = {
    clock: realClock,
    phaseInventoryProvider,
    // Without this, `state rebuild --dry-run` reported a truncated STATE.md anonymously: the
    // write path is named only because readModifyWriteStateMd parses with the path first, and
    // the dry-run branch reads the file directly and never does. Dry-run is the read-only mode
    // an operator reaches for first when they suspect corruption, so it is the one that most
    // needs to name the file (#1882).
    sourcePath: statePath,
  };

  const runRebuild = (content: string) => transitionCore(content, { kind: 'rebuild' }, deps);

  const emitVerboseLog = (log: unknown): void => {
    if (!verbose || !Array.isArray(log)) return;
    for (const entry of log) {
      // Treat user-data as data-only (ADR-1577 untrusted-input-boundary).
      process.stderr.write(`[rebuild] ${JSON.stringify(entry)}\n`);
    }
  };

  // #3057 B1: distinguish "nothing to rebuild" from "the phase-inventory
  // disk scan failed, so by-phase-table reconciliation could not run" — both
  // used to collapse to the same `mutated:false` / "Nothing to rebuild" note.
  type RebuildData = {
    log?: unknown[];
    mutated?: boolean;
    phase_inventory_scan_failed?: boolean;
    phase_inventory_scan_reason?: string;
  };
  const scanFailureNote = (reason: string | undefined): string =>
    'Nothing rebuilt: the phase-inventory disk scan failed, so by-phase-table reconciliation did not run' +
    (reason ? ` (${reason})` : '');

  if (dryRun) {
    const content = fs.readFileSync(statePath, 'utf-8');
    const result = runRebuild(content);
    const data = (result.data ?? {}) as RebuildData;
    emitVerboseLog(data.log);
    const mutated = data.mutated === true;
    const scanFailed = data.phase_inventory_scan_failed === true;
    emit({
      rebuilt: false,
      dry_run: true,
      mutations: Array.isArray(data.log) ? data.log.length : 0,
      mutated,
      phase_inventory_scan_failed: scanFailed,
      phase_inventory_scan_reason: scanFailed ? data.phase_inventory_scan_reason : undefined,
      note: mutated
        ? 'Run without --dry-run to apply changes'
        : scanFailed ? scanFailureNote(data.phase_inventory_scan_reason) : 'Nothing to rebuild',
    }, raw, mutated ? 'true' : 'false');
    return;
  }

  // Real path: lock + RMW via the existing seam. The rebuild log is captured
  // so we can emit it to stderr under --verbose (the section is also written
  // to STATE.md by rebuildCore itself, per ADR-1817 §3).
  let capturedLog: unknown[] = [];
  let capturedMutated = false;
  let capturedScanFailed = false;
  let capturedScanReason: string | undefined;
  readModifyWriteStateMd(statePath, (content: string) => {
    const result = runRebuild(content);
    const data = (result.data ?? {}) as RebuildData;
    capturedLog = Array.isArray(data.log) ? data.log : [];
    capturedMutated = data.mutated === true;
    capturedScanFailed = data.phase_inventory_scan_failed === true;
    capturedScanReason = data.phase_inventory_scan_reason;
    return result.content;
  }, ctx);

  emitVerboseLog(capturedLog);

  emit({
    rebuilt: capturedMutated,
    mutations: capturedLog.length,
    phase_inventory_scan_failed: capturedScanFailed,
    phase_inventory_scan_reason: capturedScanFailed ? capturedScanReason : undefined,
    note: capturedMutated
      ? 'STATE.md rebuilt; see ## Rebuild Log section for the audit trail'
      : capturedScanFailed ? scanFailureNote(capturedScanReason) : 'Nothing to rebuild',
  }, raw, capturedMutated ? 'true' : 'false');
}

/**
 * Mark the current phase as COMPLETE in STATE.md.
 * Updates Status, Last Activity, and the Current Position section to reflect
 * that the phase execution is finished and the project is ready for the next phase.
 * Implements the `gsd state complete-phase` subcommand (issue #2735).
 */
function resolvePhaseIdForCompletePhase(fm: Record<string, unknown>, body: string, overridePhase: string | undefined, read: StatePhaseReadContext): string | null {
  // A given id is taken as given, where it can be a phase of this file.
  if (overridePhase) {
    const given = overridePhase.trim();
    return given !== '' && statePhaseId(given, read, given) !== null && stateTakesPhaseId(fm, body, read, given) ? given : null;
  }
  // Else the file's, by the same rule the commands move it by (#3187: the key counts without a body line).
  // #2125: a narrative `Phase:` line ("Milestone v0.5 complete") names none.
  return statePointerPhases(fm, body, read).all[0]
    ?? statePhaseId(stateExtractField(maskClosedFences(body), 'Phase'), read);
}

function cmdStateCompletePhase(ctx: ProjectContext, raw: boolean, overridePhase?: string): void {
  requireProjectContext(ctx, 'cmdStateCompletePhase');
  if (overridePhase) statePhaseArguments('complete-phase', overridePhase);
  const statePath = planningPaths(ctx).state;
  if (!fs.existsSync(statePath)) {
    output({ error: 'STATE.md not found' }, raw, undefined);
    return;
  }

  const content = fs.readFileSync(statePath, 'utf-8');
  // #1255/#3187: parse frontmatter and strip it from the body ONCE, mirroring
  // cmdStateValidate/cmdStateSnapshot.
  const { fm, body, scope } = readStateFrontmatterScoped(content, statePath);

  // #3187 Postel/visibility (design doc's sharpest case): this whole handler
  // is the DESTRUCTIVE path the #3489 idempotency guard protects — it
  // decides whether a re-run of `state complete-phase --phase N` is allowed
  // to roll STATE.md back to N's moment-of-completion. If the frontmatter
  // half of the chain could not be consulted (`scope` UNREADABLE), the
  // pointer could read as absent even though the project's true current
  // phase lives only in that unreadable frontmatter, and the guard would
  // fail OPEN. Refuse outright instead of guessing; this
  // applies even when `--phase` is explicit, because the guard's job is to
  // protect against exactly that already-completed-phase case regardless of
  // how the target phase was named.
  if (scope !== SCOPE.COMPLETE) {
    output(
      { error: 'Unable to read STATE.md frontmatter; refusing to run complete-phase to avoid a destructive rollback (#3489). Fix or remove the malformed frontmatter and retry.' },
      raw,
      undefined,
    );
    return;
  }

  const resolvedPhase = resolvePhaseIdForCompletePhase(fm, body, overridePhase, statePhaseReadContext(ctx));
  if (!resolvedPhase || /^phase$/i.test(resolvedPhase)) {
    output({ error: 'Unable to resolve current phase. Pass an explicit phase: state complete-phase --phase <N>' }, raw, undefined);
    return;
  }

  const divergedFields: string[] = [];
  // ADR-3473 §8.7 (#3872): caller-allocated out-param, filled with the
  // transaction's own pre-write snapshot + body by `applyPostSyncPreservation`.
  const preWriteState: StatePreWriteSnapshot = {};
  const result = writeStateDeclared('complete-phase', ctx, statePath, {
    assertions: statePhaseAssertions(
      ['Status', 'Last Activity', 'Last Activity Description', 'Current Phase'], 'complete-phase',
    ),
    subject: { kind: 'phase', ref: resolvedPhase },
    pointerMove: 'enter',
    changes: [{ op: 'complete-phase', phase: resolvedPhase }],
  }, { preWriteState, divergedFields });

  // Idempotency guard (#3489), judged under the lock: a superseded phase is left alone.
  if (result.data['superseded'] === true) {
    output(
      { updated: [], phase: resolvedPhase, idempotent: true, note: 'phase already superseded; no-op' },
      raw,
      'false',
    );
    return;
  }

  // #3408: a section is not a field, so only the fields are reconciled against the bytes.
  const reconciled = [
    ...(result.data['sections'] as string[]),
    ...reconcileReportedFields(statePath, preWriteState, result.data['fields'] as string[], divergedFields),
  ];
  output(
    { updated: reconciled, phase: resolvedPhase },
    raw,
    reconciled.length > 0 ? 'true' : 'false',
  );
  // #3227: publish only when STATE.md was written.
  if (result.written) publishStateContract(ctx);
}

/**
 * #5118 (no write before the error): throws `VerificationStatusError` when a
 * verification report in the set every STATE.md write rebuilds its frontmatter
 * from carries a `status` outside the closed set — and returns having done
 * nothing else. It runs `buildStateFrontmatter` itself (the SAME disk scan,
 * milestone scoping and dedupe every write performs), so a caller that writes
 * OTHER files before STATE.md (`phase complete`, `milestone complete`, `quick
 * archive`, `validate health --repair`) refuses for exactly the phases the
 * STATE.md write would refuse for — the set cannot drift from a second copy.
 */
function assertVerificationReportsReadable(bodyContent: string, ctx: ProjectContext): string[] {
  const report: ScopeReport = {};
  requireProjectContext(ctx, 'assertVerificationReportsReadable');
  // The stored values the write will pass (#7266), so this scans the same set and warns once.
  const existingFm = extractFrontmatter(
    bodyContent,
    ctx.projectRoot ? planningPaths(ctx).state : undefined,
  ) as Record<string, unknown>;
  buildStateFrontmatter(
    stripFrontmatter(bodyContent),
    ctx,
    typeof existingFm['milestone'] === 'string' ? existingFm['milestone'] : null,
    readStoredTotalPhases(existingFm),
    readStoredCompletedPhases(existingFm),
    readStoredTotalPlans(existingFm),
    readStoredCompletedPlans(existingFm),
    isMilestoneExplicitlyNull(existingFm),
    report,
  );
  // #7455: the folders that could not be listed, so the command can name them.
  return report.unreadableDirs ?? [];
}

/**
 * The phase directory NAMES (under `.planning/phases/`) a STATE.md frontmatter
 * rebuild scans — milestone-scoped, retired phases dropped, one per phase key
 * (`scanStatePhaseDirs`). For a caller that must validate the reports a rebuild
 * WILL read after it has removed a directory of its own (`phase remove`): it
 * takes this set and drops the directory it is about to delete (#5118).
 */
function statePhaseDirsToScan(ctx: ProjectContext): string[] {
  requireProjectContext(ctx, 'statePhaseDirsToScan');
  const phasesDir = planningPaths(ctx).phases;
  if (!fs.existsSync(phasesDir)) return [];
  // quiet: this is a pre-write validation pass, always followed by the real
  // rebuild scan (buildStateFrontmatter), which owns the duplicate-phase-key
  // stderr warning — so the command prints it once, not twice.
  return scanStatePhaseDirs(ctx, phasesDir, resolvePhaseIdConvention(ctx), undefined, { quiet: true }).phaseDirs;
}

export = {
  stateExtractField,
  stateReplaceField,
  stateReplaceFieldWithFallback,
  acquireStateLock,
  releaseStateLock,
  writeStateMd,
  readModifyWriteStateMd,
  syncStateFrontmatter,
  assertVerificationReportsReadable,
  statePhaseDirsToScan,
  // #3374: the shared post-sync preservation pass (snapshots + table-driven
  // applyStatePreservation + #2736 re-assert).
  applyPostSyncPreservation,
  // #3469 (ADR-3408 §8.3): the ONE write-seam composition (sync +
  // preservation) as content -> content. Exported for cmdPhaseComplete's
  // atomic-commit adapter (phase.cts, syncs STATE.md directly because it is
  // committed atomically with ROADMAP/REQUIREMENTS) and for
  // cmdMilestoneComplete (milestone.cts) — both need the composition's
  // output but supply their own I/O envelope around it.
  syncAndPreserveStateMd,
  readStateHeadFreshness,
  withStateLock,
  updatePerformanceMetricsSection,
  cmdStateLoad,
  cmdStateGet,
  cmdStatePatch,
  cmdStateUpdate,
  cmdStateAdvancePlan,
  phasePlanPosition,
  cmdStateRecordMetric,
  cmdStateUpdateProgress,
  cmdStateAddDecision,
  cmdStateAddBlocker,
  cmdStateAddRoadmapEvolution,
  cmdStateResolveBlocker,
  cmdStateRecordSession,
  cmdStateSessionResume,
  cmdStateSessions,
  cmdStateSnapshot,
  cmdStateJson,
  cmdStateBeginPhase,
  cmdStatePlannedPhase,
  cmdStateCompletePhase,
  // #4304: the canonical write-path current-phase ladder, read by the bracket
  // `phase remove` refusal before it deletes or renumbers that phase.
  resolveCurrentPhaseId,
  cmdStateValidate,
  cmdStateSync,
  cmdStatePrune,
  // #6542: the --keep-recent rule's one owner; the state router validates the CLI flag with it.
  parseKeepRecent,
  // #6389: --keep-recent-quick under the same rule; the state router validates that flag with it.
  parseKeepRecentQuick,
  // #5831: the archive append's structured plan and its renderer — the IR
  // prune's archive write is built from, exposed so tests assert on it.
  planStateArchiveAppend,
  renderStateArchiveAppend,
  // #6389: the in-place extension of the pending last block (one interrupted run = one block).
  planStateArchiveExtend,
  renderStateArchiveExtend,
  // #5831: retry detection by content — the archive's last block and its
  // subtraction from a prune's sections.
  parseLastArchiveBlock,
  subtractPendingBlock,
  cmdStateRebuild,
  cmdStateMilestoneSwitch,
  cmdSignalWaiting,
  cmdSignalResume,
  // Test seam (#1514): the pure retired/folded-phase parser, exposed so its
  // strikethrough-detection logic can be property-tested directly.
  _extractRetiredPhaseNumbers: extractRetiredPhaseNumbers,
  // Test seam (#6785): the declared-phase counter behind progress.total_phases,
  // so the declaring-form property runs over the window text in-process instead
  // of spawning the CLI per generated roadmap.
  _countRoadmapPhaseHeadings: (...args: Parameters<typeof countRoadmapPhaseHeadings>) => countRoadmapPhaseHeadings(...args).count,
  _namedProgressPercent: namedProgressPercent,
  // Test seam (#3471 review): the second hand-maintained table beside
  // FIELD_CLASSIFICATION, exposed so a parity test can pin that every
  // `preserve-when-unchanged` row has a label here.
  _FRONTMATTER_KEY_TO_BODY_LABEL: FRONTMATTER_KEY_TO_BODY_LABEL,
  readPositionPhase,
  // Test seam (ADR-3473 §8.7, #3872): the transaction diff and its pure
  // building blocks, exposed so the ~15 boundary/hostile/property rows in
  // the test matrix (dotted-path resolution, prototype-pollution safety,
  // string/number representation insensitivity, the provenance exclusion)
  // can be driven directly with fabricated snapshot/persisted objects
  // instead of round-tripping every case through a full RMW write.
  _reconcileReportedFields: reconcileReportedFields,
  _computeChangedFrontmatterFields: computeChangedFrontmatterFields,
  _resolveFrontmatterPath: resolveFrontmatterPath,
  _stateFieldValuesDiffer: stateFieldValuesDiffer,
  _STATE_UPDATED_PROVENANCE_EXCLUSION: STATE_UPDATED_PROVENANCE_EXCLUSION,
  // Test seam (#3873 phase-3 test matrix row 9): `bodyLabelFor` itself is not
  // otherwise reachable from outside this module. Exposed so a test can drive
  // the real STATE_BODY_LABEL_UNWIRED_ROW throw directly, rather than only
  // pinning the table it reads (`_FRONTMATTER_KEY_TO_BODY_LABEL`) against
  // itself.
  _bodyLabelFor: bodyLabelFor,
  // ADR-4629 §8.2/§8.3 (epic #4629, C2 #4866): the verifying executor and its
  // pure verifier. In production the six section commands reach them through
  // `writeStateDeclared`; they are exported for the tests.
  applyStateWriteIntent,
  phasesOnRecord,
  // §8.6 (#7456): the caller's expected prior, and where each old-seam option lives.
  captureStateWritePrior,
  STATE_WRITE_OPTION_HOMES,
  _verifyStateWriteIntent: verifyStateWriteIntent,
  STATE_WRITE_INTENT_FAILURE,
  // For the test that the sync's labels and the write check's are one set.
  _readSyncBodyFields: readSyncBodyFields,
  _STATE_BODY_LABELS: STATE_BODY_LABELS,
  // Test seam (audit M1): inject a deterministic isPidAlive so the liveness-gated
  // steal decision is exercised without real pids. Mirrors capability-lock.cts.
  _setLockProbes(probes: Partial<{ isPidAlive: (pid: number) => boolean }>): void {
    if (typeof probes.isPidAlive === 'function') _stateLockProbes.isPidAlive = probes.isPidAlive;
  },
  _resetLockProbes(): void {
    _stateLockProbes.isPidAlive = _realIsPidAlive;
  },
  // Test seam (audit M8/M9): inject deterministic hooks for the scan-in-lock window
  // (afterAcquire), the one-shot recoverable writeSync failure (simulateWriteError),
  // and per-iteration orphan-lock snapshots (onLoopIteration). See _stateLockTestHooks.
  _setStateLockTestHooks(hooks: StateLockTestHooks): void {
    if ('afterAcquire' in hooks) _stateLockTestHooks.afterAcquire = hooks.afterAcquire;
    if ('simulateWriteError' in hooks) _stateLockTestHooks.simulateWriteError = hooks.simulateWriteError;
    if ('onLoopIteration' in hooks) _stateLockTestHooks.onLoopIteration = hooks.onLoopIteration;
    if ('beforeSteal' in hooks) _stateLockTestHooks.beforeSteal = hooks.beforeSteal;
  },
  // Test seam (#6389): observe each archive publication's IR (what it adds) once it is written.
  _setStatePruneTestHooks(hooks: StatePruneTestHooks): void {
    if ('onArchivePublication' in hooks) _statePruneTestHooks.onArchivePublication = hooks.onArchivePublication;
  },
  _resetStatePruneTestHooks(): void {
    delete _statePruneTestHooks.onArchivePublication;
  },
  _resetStateLockTestHooks(): void {
    delete _stateLockTestHooks.afterAcquire;
    delete _stateLockTestHooks.simulateWriteError;
    delete _stateLockTestHooks.onLoopIteration;
    delete _stateLockTestHooks.beforeSteal;
  },
};
