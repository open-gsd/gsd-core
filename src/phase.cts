/**
 * Phase — Phase CRUD, query, and lifecycle operations
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/phase.cjs collapsed to
 * a TypeScript source of truth, compiled by tsc to a gitignored .cjs at the
 * same require() path. Behaviour preserved byte-for-behaviour; only types are added.
 *
 * Re-export shim note (issue #4 / ADR-3524):
 *   The phase lifecycle pure-computation helpers live in phase-lifecycle.cjs.
 *   cmdPhaseComplete uses
 *   deriveProgressFromRoadmap + clampPercent from that module to fix the
 *   non-idempotent Completed Phases blind-increment bug.
 *
 *   The async mutation handlers (phaseAdd, phaseInsert, phaseRemove, phaseComplete)
 *   in phase-lifecycle.ts are I/O-bound and remain per-side per ADR-3524 Section 4.
 *   This file provides the CJS (sync) implementations of those handlers.
 */

import type { PhaseDirectoryContext } from './phase-id.cjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectContext, requireProjectContext, type ProjectContext } from './project-context.cjs';
import { execFileSync } from 'node:child_process';
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
const { output, error, ERROR_REASON, formatDiagnosticToken, refuseShellUnsafeText } = ioMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import stateContract = require('./state-contract.cjs');
const { publishStateContract } = stateContract;
import { excludeFromGit, isIgnoredByGit } from './git-info-exclude.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-loader.cjs is an export= CommonJS module
import configLoaderMod = require('./config-loader.cjs');
const { loadConfig } = configLoaderMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6030 config-value-resolver.cjs is an export= CommonJS module
import configValueResolver = require('./config-value-resolver.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- core-utils.cjs is an export= CommonJS module
import coreUtilsMod = require('./core-utils.cjs');
// #2528: `extractCanonicalPlanId` used to exist here as a byte-identical second
// copy, and this PR had to patch BOTH with the same rewind rule — the exact
// generative-fix divergence CLAUDE.md warns about. Collapsed onto core-utils'
// copy, which was already the leaf owner, so there is no second surface left to
// drift and no parity test needed to police one.
const {
  toPosixPath, generateSlugInternal, readSubdirectories, extractCanonicalPlanId,
} = coreUtilsMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-id.cjs is an export= CommonJS module
import phaseIdMod = require('./phase-id.cjs');
const {
  normalizePhaseName,
  phaseMarkdownRegexSource,
  comparePhaseNum,
  matchPhaseDirs,
  phaseLookupQuery,
  phaseKeyFromDir,
  customPhaseDirectoryParts,
  customDirectoryOwner,
  phaseScanTokenSource,
  phaseNumberTokenSource,
  CUSTOM_PHASE_ID_FILE,
  isCustomPhaseId,
  isSentinelPhaseId,
  scopeToPhase,
  parsePhaseId,
  renderPhaseId,
  renderMilestoneId,
  toDir,
  phaseHeadingPrefixSrcFor,
  parsePhaseChecklistLine,
  PHASE_HEADING_BASELINE,
  OPTIONAL_PROJECT_CODE_PREFIX_SOURCE,
  OPTIONAL_PHASE_TAG_SOURCE,
  PHASE_NUMBER_TOKEN_SOURCE,
  buildPhaseDeclarationScans,
  BRACKET_DIR_PREFIX_SRC,
  tokenizePhaseDependencyReferences,
  foldBracketId,
} = phaseIdMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdDisplayMod = require('./phase-id-display.cjs');
// #4304: reuse the Phase Id Display Module's milestone/phase
// numeric canonicalization instead of re-deriving it here — see
// bracketWriteContext/bracketPhaseId below.
const { milestoneToken, phaseToken } = phaseIdDisplayMod;
import { PHASE_ENTRY_BOLD_CLOSE_SRC, isBoxCharChecked, isPhaseEntryChecked, phaseEntryPrefixSrc, phaseEntryRegExp, phaseEntrySplitRegExp, stripInsertedMarker } from './phase-entry-grammar.cjs';
import { escapeRegex } from './pattern.cjs';
import { traceabilityRowExists, traceabilityRowIds } from './markdown-table.cjs';
import { declareGateExit } from './gate-exit.cjs';
import { gateVerdict } from './gate-verdict.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-locator.cjs is an export= CommonJS module
import phaseLocatorMod = require('./phase-locator.cjs');
const {
  phaseDirectoryOptions, findPhaseInternal, resolvePhaseDirectory, getArchivedPhaseDirs, listMilestonePhaseDirs, listAllPhaseDirs,
  resolvePhaseDirectoryLookup, lookupPhaseInDir, refuseUnsafePhaseFolder,
} = phaseLocatorMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- cli-exit.cjs is an export= CommonJS module (#7976)
import cliExitMod = require('./cli-exit.cjs');
const { ExitError } = cliExitMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-scope.cjs is an export= CommonJS module
import planningScopeMod = require('./planning-scope.cjs');
const { SCOPE } = planningScopeMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- roadmap-parser.cjs is an export= CommonJS module
import roadmapParserMod = require('./roadmap-parser.cjs');
const {
  stripShippedMilestones,
  // #6271: moved to roadmap-parser.cts so state.cts shares the one sanitizer for echoed STATE.md milestone text.
  echoStateMilestone,
  extractCurrentMilestone,
  extractCurrentMilestoneScoped,
  currentMilestoneRawRanges,
  withPhaseSection,
  editCurrentMilestone,
  findMilestoneScopeHeadingLines,
  getMilestoneInfo,
  // #5679: the STATE.md milestone read getMilestoneInfo itself uses, and the
  // archive-aware owner of a ROADMAP offset.
  readStateMilestoneScalar,
  classifyMilestoneScalar,
  milestoneVersionAtOffset,
  blankCodeAndComments,
  scanMilestonePhaseIds,
  // #4304: every recognized milestone heading in the document,
  // not just the active one — see bracketProgressSectionOwnedByOtherMilestone.
  listMilestoneHeadings,
  selectMilestoneHeading,
  // #4304: the SAME bracket milestone-boundary grammar the
  // window locator uses (bracketAwareMilestoneSection), reused so the
  // marker set below recognizes a version-less bracket milestone heading
  // too, not only a version-token one.
  isBracketMilestoneBoundary,
  // #4304: the SAME closed/shipped-heading predicate
  // currentMilestoneRawRanges uses, reused so the pre-mutation window guard
  // (bracketOwnedLineOutsideActiveWindow) can recognize an archived section
  // instead of a re-typed copy of MILESTONE_CLOSED_MARKER_PATTERN.
  isClosedMilestoneHeading,
  isClosedMilestoneDetails,
  isRecognizedMilestoneHeading,
  isPhaseEntryHeading,
  activeScopeStart,
} = roadmapParserMod;
// #4129: the single owner of "count the ROADMAP's milestone Complete rows"
// (pure computation, no I/O — no cycle on this path) for the intent-first
// progress counters the phase-complete transaction passes downstream.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-lifecycle.cjs is an export= CommonJS module
import phaseLifecycleMod = require('./phase-lifecycle.cjs');
const { deriveProgressFromRoadmap: deriveProgressFromRoadmapForIntent, clampPercent: clampPercentForIntent } = phaseLifecycleMod;
// #5761: the Progress table locator and milestone-identity helpers live in their one owner.
import { locateRoadmapProgress, editRoadmapProgress, findProgressSection, isProgressHeadingTitle, milestoneVersionOf, normalizeMilestoneToken, milestoneCellRelation, parseProgressPhaseCell, PHASE_CELL_LEAD_SRC, progressPhaseCellRe, progressRowPhaseId, milestoneProgressSource, milestoneRowMatch, customPhaseIdTest } from './roadmap-progress.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- state.cjs is an export= CommonJS module
import stateMod = require('./state.cjs');
import { scrubGitLocationEnv, platformEnsureDir, platformWriteSync, platformReadSync, platformReadBytesSync, platformRestoreFileSync, retryRenameSync, entryTakenByAnother, contentChangedAfterNormalize, normalizeContent, markdownWritePrior } from './shell-command-projection.cjs';
import { parsePlanningDoc, findField, readNode, setFieldValue, serialize } from './planning-document.cjs';
import { formatGsdSlash, resolveRuntime, runtimeCommand } from './runtime-slash.cjs';
import { realClock } from './clock.cjs';
import { transitionCore, isStatePastPhase } from './state-transition.cjs';
import { countsToWrite } from './state-document.cjs';
import { updateTableCell, updateTraceabilityCell, AMBIGUOUS_REQUIREMENT_ROW, leadingRequirementStatus, requirementIdMatches, deleteTableRow, escapeCell, splitTableRow, insertTableRow, hiddenLineStarts, blankFencedCode } from './markdown-table.cjs';
import { deleteSection, updateBullet, tokenizeHeadings, scanFencedBlocks, type HeadingToken } from './markdown-sectionizer.cjs';
import { PathAcceptance, tryWithinRoot } from './security.cjs';
// #5060: the Phase Status Module owns the ROADMAP Status-cell token vocabulary.
import { PHASE_STATUS, WIRE_STATUS, parseRoadmapStatusCell, rewriteRoadmapStatusCell, toRoadmapStatusCell, phaseStatus } from './phase-status.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- roadmap.cjs is an export= CommonJS module
import roadmapMod = require('./roadmap.cjs');
const { buildPhaseHeadingRegex, findPhaseTableHeader, phaseTableFor, editProgressTableSlice, foldPhaseId, insideOpenDetails, checklistEntrySrc } = roadmapMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- uat-predicate.cjs is an export= CommonJS module
import uatPredicate = require('./uat-predicate.cjs');
const { evaluateUatPassed } = uatPredicate;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verification.cjs is an export= CommonJS module
import verificationMod = require('./verification.cjs');
// #2572: the artifact↔disk core behind the `verify-summary` verb. `verify.cts`
// has no transitive import path back to `phase.cts`, so this edge introduces no
// cycle (the reverse edge, `state.cts → verify.cjs`, would).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify.cjs is an export= CommonJS module
import verifyMod = require('./verify.cjs');
const { readVerificationStatus, VERIFICATION_STATUS, findVerificationStatusError } = verificationMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-dependency-graph.cjs is an export= CommonJS module
import planDependencyGraphMod = require('./plan-dependency-graph.cjs');
const { computeHaltPropagation, buildSummaryFileIndex, isSummaryFileHalted } = planDependencyGraphMod;

// #612: `resolvePhaseIdConvention` selects the write-time milestone-scope
// guard's terminator vocabulary (see assertDescriptionPreservesMilestoneScope).
const {
  planningDir, withPlanningLock, listAvailableWorkstreams,
  peekActiveWorkstream, diagnoseUnresolvedActiveWorkstream, describeUnresolvedWorkstreamReason,
  resolveEnvWorkstream, resolvePhaseIdConvention,
} = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- milestone-lock.cjs is an export= CommonJS module
import milestoneLockMod = require('./milestone-lock.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planDocumentMod = require('./plan-document.cjs');
const { parsePlanDocument, planIdFromFile } = planDocumentMod;
const {
  stateExtractField,
  stateReplaceField,
  syncAndPreserveStateMd,
  assertVerificationReportsReadable,
  withStateLock,
  updatePerformanceMetricsSection,
} = stateMod;

// #4304: matchPhaseDirs admits legacy directories under bracket mode for
// migration compatibility. Only a directory carrying the owner grammar's
// bracket prefix may enter bracket-only result parsing.
const BRACKET_DIRECTORY_PREFIX_RE = new RegExp(`^${BRACKET_DIR_PREFIX_SRC}`);

// Any .md file with PLAN anywhere in the basename — diagnostic net
const PLAN_OUTLINE_RE = /-PLAN-OUTLINE\.md$/i;
const PLAN_PRE_BOUNCE_RE = /-PLAN.*\.pre-bounce\.md$/i;
const looksLikePlanFile = (f: string): boolean =>
  /\.md$/i.test(f) &&
  /PLAN/i.test(f) &&
  !PLAN_OUTLINE_RE.test(f) &&
  !PLAN_PRE_BOUNCE_RE.test(f);

/**
 * Extract the MAJOR version segment from a version-ish string: "v1", "v1.3",
 * "V1.0", and "1.0" all yield "1"; "v2" yields "2". Used (#2334 BLOCKER fix)
 * to compare a `## v<N> ...` REQUIREMENTS.md heading against the current
 * milestone's version at MAJOR-version granularity only — "v1" heading vs
 * milestone "v1.3" is the SAME major version and must not be treated as a
 * version mismatch. Returns null when `raw` has no leading digit run (not a
 * version-shaped string), which the caller treats as "cannot resolve".
 */
function extractMajorVersion(raw: string): string | null {
  const m = raw.trim().match(/^v?(\d+)/i);
  return m ? m[1] : null;
}

function describeNonCanonicalPlans(dirFiles: string[], matchedFiles: string[]): string | null {
  const matched = new Set(matchedFiles);
  const offenders = dirFiles.filter((f) => looksLikePlanFile(f) && !matched.has(f));
  if (offenders.length === 0) return null;
  return (
    `Found ${offenders.length} plan-shaped file(s) in this phase that don't match the canonical ` +
    `naming convention "{padded_phase}-{NN}-PLAN.md" (or bare "PLAN.md") and were skipped: ` +
    offenders.map((f) => `"${planScanMod.printableName(f)}"`).join(', ') +
    `. Rename to the canonical form (e.g. "01-01-PLAN.md") so the executor can detect them. ` +
    `See agents/gsd-planner.md write_phase_prompt step for the full contract.`
  );
}


interface PhaseListOptions {
  type?: string;
  phase?: string;
  includeArchived?: boolean;
}

function cmdPhasesList(ctx: ProjectContext, options: PhaseListOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdPhasesList');
  const phasesDir = path.join(planningDir(ctx), 'phases');
  const { type, phase, includeArchived } = options;

  if (!fs.existsSync(phasesDir)) {
    if (type) {
      output({ files: [], count: 0 }, raw, '');
    } else {
      output({ directories: [], count: 0 }, raw, '');
    }
    return;
  }

  try {
    // #3185 (ADR-3180 Decision 1): only the ENUMERATION routes through the
    // single owner. The two other modes below ask genuinely DIFFERENT
    // questions and are exempt by documented reason, never by a file
    // allowlist (ADR-3180 Decision 4a):
    //
    //   --phase <n>        locating ONE phase by token is phase LOCATION, a
    //                      question src/phase-locator.cts already owns via
    //                      findPhaseInternal/searchPhaseInDir. Scoping it to
    //                      the current milestone would make an out-of-window
    //                      phase report "Phase not found".
    //   --include-archived archived directories are BY DEFINITION from other
    //                      milestones; filtering them through the CURRENT
    //                      milestone window would return nothing at all.
    //
    // Generalizing #3183's rule ("a diagnostic about file NAMING wants the
    // physical set; only a question about outstanding WORK wants the live
    // set"): a LOOKUP wants the physical set; only "which phases belong to
    // this milestone" wants the scoped set.
    const archived = includeArchived ? getArchivedPhaseDirs(ctx) : [];
    const archivedLabels: string[] = archived.map((a) => `${a.name} [${a.milestone}]`);

    let dirs: string[];
    // #3185 (ADR-3180 Decision 2): the enumeration's scope, so a consumer
    // can tell a genuinely-empty milestone from one it could not scope. Only
    // the ENUMERATION path scopes anything; the LOOKUP path below has no
    // enumeration to report a scope for.
    let phaseScope: string | null = null;
    let picked: string | null = null;
    if (phase) {
      // LOOKUP (b): search the physical set, plus archived when asked (#3185).
      // Under bracket, the active project+milestone identity wins before legacy
      // names; other milestones' directories are never first-picked.
      const directoryContext = phaseDirectoryOptions(ctx);
      const lookup = resolvePhaseDirectoryLookup(ctx, phase, undefined, directoryContext);
      const { matches } = lookupPhaseInDir(phasesDir, lookup, {
        directoryContext,
        candidates: (entries) => [
          ...entries.filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => comparePhaseNum(a, b)),
          ...archivedLabels,
        ],
      });
      const match = matches[0];
      if (!match) {
        output({ files: [], count: 0, phase_dir: null, error: 'Phase not found' }, raw, '');
        return;
      }
      picked = match;
      dirs = [match];
    } else {
      // ENUMERATION (a): milestone-scoped and sentinel-filtered, plus
      // archived when asked (c).
      const enumerated = listMilestonePhaseDirs(phasesDir, { ctx });
      phaseScope = enumerated.scope;
      dirs = [...enumerated.value, ...archivedLabels];
      const directoryContext = phaseDirectoryOptions(ctx);
      dirs.sort((a, b) => comparePhaseNum(a, b, directoryContext));
    }

    // #7976: every name this command gives out goes into shell text in workflows.
    for (const folder of archived) {
      if (dirs.includes(`${folder.name} [${folder.milestone}]`)) refuseUnsafePhaseFolder(ctx, folder.fullPath);
    }
    for (const dir of dirs) if (!archivedLabels.includes(dir)) refuseUnsafePhaseFolder(ctx, path.join(phasesDir, dir));

    if (type) {
      const files: string[] = [];
      const warnings: string[] = [];
      for (const dir of dirs) {
        const dirPath = path.join(phasesDir, dir);
        const dirFiles = fs.readdirSync(dirPath);

        let filtered: string[];
        if (type === 'plans') {
          // #3183: this is a "what plan files physically exist" query (this
          // IS the file-listing command), not a live-completion question, so
          // it uses the single owner's allPlanFiles (root+nested, INCLUDING
          // status: superseded) rather than a root-only readdirSync filter
          // that also missed nested plans.
          //
          // #2893 (regression fix): `allPlanFiles` also carries
          // `isRootPlanFile`'s loose `/PLAN/i` fallback (deliberately
          // permissive for live-plan COUNTING elsewhere — see
          // plan-count-single-owner.test.cjs). That fallback silently
          // recognized a non-canonically-named file (e.g.
          // `01-PLAN-01-foundation.md`) as "matched", which defeated this
          // command's #2893 naming-convention diagnostic entirely (no
          // warning, file listed as if valid). Intersect with the STRICT
          // `isCanonicalPlanFile` predicate so this diagnostic — and the
          // `files` list this command actually returns — only ever
          // recognizes the canonical root/nested forms, exactly like the
          // pre-#3183 behavior this feature was built and tested against.
          filtered = scanPhasePlans(dirPath).allPlanFiles.filter(isCanonicalPlanFile);
          const w = describeNonCanonicalPlans(dirFiles, filtered);
          if (w) warnings.push(`${dir}: ${w}`);
        } else if (type === 'summaries') {
          filtered = scanPhasePlans(dirPath).summaryFiles;
        } else {
          filtered = dirFiles;
        }

        files.push(...filtered.sort());
      }

      const result: Record<string, unknown> = {
        files,
        count: files.length,
        phase_dir: picked !== null ? picked.replace(/^\d+(?:\.\d+)*-?/, '') : null,
        // #3185 (ADR-3180 Decision 2): the enumeration's scope, so a consumer
        // can tell a genuinely-empty milestone from one it could not scope.
        phase_scope: phaseScope,
      };
      if (warnings.length) result['warning'] = warnings.join(' | ');
      output(result, raw, files.join('\n'));
      return;
    }

    // #3185 (ADR-3180 Decision 2): the enumeration's scope, so a consumer
    // can tell a genuinely-empty milestone from one it could not scope.
    output({ directories: dirs, count: dirs.length, phase_scope: phaseScope }, raw, dirs.join('\n'));
  } catch (e) {
    // A refusal has written its message already.
    if (e instanceof ExitError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    error('Failed to list phases: ' + msg);
  }
}

function cmdPhaseNextDecimal(ctx: ProjectContext, basePhase: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdPhaseNextDecimal');
  const phasesDir = path.join(planningDir(ctx), 'phases');
  const lookup = resolvePhaseDirectoryLookup(ctx, basePhase);
  const normalized = lookup.normalized;
  // #4304: base existence and decimal-child inventory must resolve through
  // the same convention. The former was bracket-aware while
  // the latter still called the legacy-only scanner, proposing an occupied
  // bracket sub-phase. Legacy conventions retain their historical call and
  // output spelling byte-for-byte.
  const convention = resolvePhaseIdConvention(ctx) === 'bracket' ? 'bracket' : undefined;
  const bracketContext = convention === 'bracket'
    ? bracketWriteContext(ctx, loadConfig(ctx))
    : null;

  try {
    let baseExists = false;
    const decimalSet = new Set<number>();
    const bracketScanMeta = { bracketSpellingFound: false };
    const scanDecimals = (roadmapContent: string): void => {
      const found = bracketContext
        ? scanExistingBracketDecimalPhaseNumbers(
          phasesDir,
          roadmapContent ? extractCurrentMilestone(roadmapContent, ctx) : '',
          normalized,
          bracketContext,
          bracketScanMeta,
        )
        : scanExistingDecimalPhaseNumbers(phasesDir, roadmapContent, normalized);
      for (const n of found) decimalSet.add(n);
    };

    if (fs.existsSync(phasesDir)) {
      // One pass on the canonical spelling: no legacy second pass.
      const { matches, readError } = lookupPhaseInDir(phasesDir, { ...lookup, legacyNormalized: undefined }, {
        directoryContext: phaseDirectoryOptions(ctx),
      });
      if (readError) throw readError;
      baseExists = matches.length > 0;
    }

    const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
    if (fs.existsSync(roadmapPath)) {
      try {
        const roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
        scanDecimals(roadmapContent);
      } catch {
        // ROADMAP.md read failure is non-fatal — fall back to the directory-only
        // scan (empty rawContent) so on-disk decimal directories are still counted.
        scanDecimals('');
      }
    } else {
      scanDecimals('');
    }

    // add-backlog still asks for parent 999 and writes legacy CK-999.x
    // directories. Preserve that upstream output only when the sentinel
    // parent is legacy-only; a real bracket-spelled parent keeps canonical
    // two-digit sub-tokens like every other bracket parent.
    const renderCanonicalBracket = bracketContext !== null
      && !(Number(normalized) === 999 && !bracketScanMeta.bracketSpellingFound);
    const existingDecimals = Array.from(decimalSet)
      .sort((a, b) => a - b)
      .map((n) => renderCanonicalBracket
        ? bracketArtifactToken(bracketPhaseId(bracketContext, normalized, n))
        : `${normalized}.${n}`);

    let nextDecimal: string;
    if (decimalSet.size === 0) {
      nextDecimal = renderCanonicalBracket
        ? bracketArtifactToken(bracketPhaseId(bracketContext, normalized, 1))
        : `${normalized}.1`;
    } else {
      const next = maxPhaseNum(decimalSet) + 1;
      nextDecimal = renderCanonicalBracket
        ? bracketArtifactToken(bracketPhaseId(bracketContext, normalized, next))
        : `${normalized}.${next}`;
    }

    output(
      {
        found: baseExists,
        base_phase: normalized,
        next: nextDecimal,
        existing: existingDecimals,
      },
      raw,
      nextDecimal,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    error('Failed to calculate next decimal phase: ' + msg);
  }
}

function getRoadmapModeForPhase(ctx: ProjectContext, phaseNum: string): string | null {
  const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
  if (!fs.existsSync(roadmapPath)) return null;

  const rawContent = fs.readFileSync(roadmapPath, 'utf-8');
  const milestoneContent = extractCurrentMilestone(rawContent, ctx);
  const fullContent = stripShippedMilestones(rawContent);
  const convention = resolvePhaseIdConvention(ctx);
  // LABEL_ONLY preserves the legacy `Phase N:` reader while adding the
  // opted-in bracket heading alternative for both the target and its boundary.
  const headingIntro = phaseHeadingPrefixSrcFor(
    PHASE_HEADING_BASELINE.LABEL_ONLY,
    convention,
  );
  const escapedPhase = phaseMarkdownRegexSource(phaseNum);
  // #5007 (Phase 6 / ADR-4910 §8): buildPhaseHeadingRegex (src/roadmap.cts) is
  // anchored `^...$` with no 'm' flag — it is designed to test ONE
  // already-tokenized heading LINE (mirroring searchPhaseInContent's own
  // usage), not to `.match()` against multi-line content directly. Routing
  // through tokenizeHeadings first is therefore required here, not a pure
  // regex-literal swap (the design doc's "direct swap" plan does not hold
  // once the anchor is accounted for).
  const phaseHeader = buildPhaseHeadingRegex(escapedPhase, convention);

  for (const content of [milestoneContent, fullContent]) {
    const heading = tokenizeHeadings(content).find((h) => phaseHeader.test(h.text));
    if (!heading) continue;
    const headingLineEnd = content.indexOf('\n', heading.offset);
    const headerMatchLength =
      (headingLineEnd === -1 ? content.length : headingLineEnd) - heading.offset;

    const sectionStart = heading.offset;
    const rest = content.slice(sectionStart);
    const nextHeader = rest.slice(headerMatchLength).match(
      new RegExp(`\\n#{2,4}\\s+${headingIntro}\\S`, 'i'),
    );
    const sectionEnd = nextHeader
      ? sectionStart + headerMatchLength + (nextHeader.index as number)
      : content.length;
    const section = content.slice(sectionStart, sectionEnd);
    const modeMatch = section.match(/\*\*Mode(?::\*\*|\*\*:)\s*([^\n]+)/i);
    if (modeMatch) return modeMatch[1].trim().toLowerCase();
  }

  return null;
}

function cmdPhaseMvpMode(ctx: ProjectContext, phaseNum: string | undefined, cliFlagPresent: boolean, raw: boolean): void {
  requireProjectContext(ctx, 'cmdPhaseMvpMode');
  if (!phaseNum) {
    error('Usage: phase.mvp-mode <phase-number> [--cli-flag]', ERROR_REASON.USAGE);
    return;
  }

  const roadmapMode = getRoadmapModeForPhase(ctx, phaseNum);
  const config = loadConfig(ctx);
  const configMvpMode = Boolean(config.mvp_mode);

  let active = false;
  let source = 'none';
  if (cliFlagPresent) {
    active = true;
    source = 'cli_flag';
  } else if (roadmapMode === 'mvp') {
    active = true;
    source = 'roadmap';
  } else if (configMvpMode) {
    active = true;
    source = 'config';
  }

  output(
    {
      active,
      source,
      roadmap_mode: roadmapMode,
      config_mvp_mode: configMvpMode,
      cli_flag_present: cliFlagPresent,
    },
    raw,
  );
}

/**
 * `phase.tdd-applicable <plan-file> [--cli-flag]` (#4273, Phase 1 of epic
 * #4272) — resolves whether the TDD RED/GREEN/REFACTOR gate applies to a
 * given plan, in strict precedence order: an explicit `--cli-flag` wins over
 * the plan's own `type: tdd` frontmatter, which wins over any task in the
 * plan carrying `tdd="true"` (the #4265 mixed-mode shape), which wins over
 * the project-wide `workflow.tdd_mode` config default. Mirrors
 * `cmdPhaseMvpMode`'s precedence-cascade shape immediately above.
 */
function cmdPhaseTddApplicable(ctx: ProjectContext, planPath: string | undefined, cliFlagPresent: boolean, raw: boolean, runTdd = false): void {
  requireProjectContext(ctx, 'cmdPhaseTddApplicable');
  const cwd = ctx.projectRoot;
  if (!planPath) {
    error('Usage: phase.tdd-applicable <plan-file> [--cli-flag]', ERROR_REASON.USAGE);
    return;
  }

  const resolvedPath = path.isAbsolute(planPath) ? planPath : path.join(cwd, planPath);
  if (!fs.existsSync(resolvedPath)) {
    error(`Plan file not found: ${planPath}`, ERROR_REASON.PHASE_NOT_FOUND);
  }

  const content = fs.readFileSync(resolvedPath, 'utf-8');
  const doc = parsePlanDocument(content, resolvedPath);
  const planType = doc.type;
  const taskTddAttribute = doc.tasks.some((t) => t.tdd === 'true');
  const config = loadConfig(ctx);
  // #7879: `--tdd` of the run counts as the configured mode.
  const configTddMode = runTdd || Boolean(config.tdd_mode);

  let applicable = false;
  let source = 'none';
  if (cliFlagPresent) {
    applicable = true;
    source = 'cli_flag';
  } else if (planType === 'tdd') {
    applicable = true;
    source = 'plan_frontmatter';
  } else if (taskTddAttribute) {
    applicable = true;
    source = 'task_attribute';
  } else if (configTddMode) {
    applicable = true;
    source = 'config';
  }

  output(
    {
      applicable,
      source,
      plan_type: planType,
      config_tdd_mode: configTddMode,
      cli_flag_present: cliFlagPresent,
    },
    raw,
  );
}

/**
 * #6978: a `find-phase --milestone` value: a milestone version written `1.0` or `v1.0` (a leading digit after the
 * optional `v`, then letters, digits, `.`, `_` or `-`; the archive grammar `milestones/v<version>-phases/` admits only a
 * digit-led version). It is compared with directory names and never joined into a path.
 */
const FIND_PHASE_MILESTONE_RE = /^[vV]?\d[A-Za-z0-9._-]{0,62}$/;

/**
 * #6978: the milestone a `find-phase --milestone` names, or null without the flag. The CLI seam has already refused a
 * missing, empty or second value.
 */
function findPhaseMilestone(milestone: string | null | undefined): string | null {
  if (milestone == null) return null;
  if (!FIND_PHASE_MILESTONE_RE.test(milestone)) {
    error(`find-phase: --milestone ${JSON.stringify(milestone.slice(0, 80))} is not a milestone version; write it 1.0 or v1.0`, ERROR_REASON.USAGE);
  }
  return milestone;
}

function cmdFindPhase(
  ctx: ProjectContext,
  phase: string,
  raw: boolean,
  options: { milestone?: string | null } = {},
): void {
  requireProjectContext(ctx, 'cmdFindPhase');
  const cwd = ctx.projectRoot;
  // #6978: refused before anything is searched. With --milestone the phase slot must hold a phase, not the flag (no
  // phase given) or another flag; without it a flag-shaped phase is looked up as before.
  const milestone = findPhaseMilestone(options.milestone);
  if (milestone !== null && (!phase || phase.startsWith('--'))) {
    error('find-phase: --milestone needs a phase first: find-phase <phase> --milestone <version>', ERROR_REASON.USAGE);
  }
  if (!phase) {
    error('phase identifier required');
  }

  // ADR-7241 (#7253): the phase locator resolves the reference; this command only shapes the answer.
  const directoryContext = phaseDirectoryOptions(ctx);
  const resolution = resolvePhaseDirectory(ctx, phase, { context: directoryContext, milestone });
  const resolved = resolution.status === 'directory' ? resolution.phase : null;
  if (!resolved || resolved.directory === null) {
    const { candidates, normalized } = resolution;
    // #2237: several matches name no directory, so nothing can write into another project's or milestone's phase.
    const remedy = resolution.location === 'active'
      ? 'Set a distinct project_code in .planning/config.json to scope resolution.'
      : 'Pass --milestone <version> to search one milestone, or keep one directory per phase number.';
    output({
      found: false,
      directory: null,
      phase_number: null,
      phase_name: null,
      plans: [],
      summaries: [],
      // #3218: scalar counts alongside the arrays above. Left `null` (not `0`)
      // when the phase can't be resolved at all — a fabricated `0` here would
      // read identically to "phase exists with zero plans", which is a real,
      // distinct answer (see the `status: superseded` case below).
      plan_count: null,
      summary_count: null,
      plan_count_all: null,
      searched_directories: resolution.searched,
      ...(resolution.status === 'ambiguous' ? {
        ambiguous_matches: candidates,
        warning: `Phase ${normalized} is ambiguous: ${candidates.length} directories match (${candidates.map(m => `"${m}"`).join(', ')}). ${remedy}`,
      } : {}),
    }, raw, '');
    return;
  }

  const phaseDir = path.join(cwd, resolved.directory);
  const match = path.basename(phaseDir);
  // #5676: the directory token grammar (`03-02-beta` -> `03-02` + `beta`) needs the repo's own convention.
  const tokenConvention = resolvePhaseIdConvention(ctx);
  let phaseNumber: string | null = resolved.phase_number;
  let phaseName = resolved.phase_name;
  // ADR-7241 §3 keeps find-phase's values. The record splits some names elsewhere (`PROJ-03-x` is `PROJ-03` there and `03`
  // here; `03-02-x` is `03-02` there and `03` here), so a non-bracket directory's number and name are read from it here.
  if (!(tokenConvention === 'bracket' && BRACKET_DIRECTORY_PREFIX_RE.test(foldBracketId(match)))) {
    const custom = phaseIdMod.customPhaseQuery(phase, phaseLocatorMod.phaseDirectoryContextForRoot(directoryContext, path.dirname(phaseDir)));
    const customParts = custom ? customPhaseDirectoryParts(match, custom) : null;
    const tokenSource = phaseNumberTokenSource(tokenConvention);
    const dirMatch = match.match(new RegExp(`^${OPTIONAL_PROJECT_CODE_PREFIX_SOURCE}(${tokenSource})-?(.*)`, 'i'))
      || match.match(new RegExp(`^(${tokenSource})-?(.*)`, 'i'));
    phaseNumber = customParts?.id || (dirMatch ? dirMatch[1] : resolution.normalized);
    phaseName = customParts?.slug || dirMatch?.[2] || null;
  }

  const phaseFiles = fs.readdirSync(phaseDir);
  // #3183: canonical, live (superseded-excluded) plan/summary sets
  // (root+nested) from the single owner, rather than a root-only
  // isCanonicalPlanFile filter + hand-rolled summary filter.
  //
  // #2893 (regression fix): both `plans` and the naming-diagnostic
  // "matched" set are further intersected with the STRICT
  // `isCanonicalPlanFile` predicate — scanPhasePlans's own
  // planFiles/allPlanFiles carry `isRootPlanFile`'s loose `/PLAN/i`
  // fallback (deliberately permissive for live-plan COUNTING elsewhere),
  // which silently recognized a non-canonically-named file (e.g.
  // `01-PLAN-01-foundation.md`) as a valid plan here and defeated this
  // command's #2893 naming-convention diagnostic (no warning, offender
  // listed in `plans` as if valid).
  const phaseScan = scanPhasePlans(phaseDir);
  const plans = phaseScan.planFiles.filter(isCanonicalPlanFile).sort();
  const summaries = phaseScan.summaryFiles.slice().sort();
  // describeNonCanonicalPlans is a NAMING-CONVENTION diagnostic, unrelated
  // to supersession — compare against allPlanFiles (every plan-shaped file
  // the owner recognizes, canonical or not) rather than the live-only
  // `plans`, so a superseded-but-canonically-named plan is not misreported
  // as a naming violation.
  const canonicalAllPlanFiles = phaseScan.allPlanFiles.filter(isCanonicalPlanFile);
  const planNamingWarning = describeNonCanonicalPlans(phaseFiles, canonicalAllPlanFiles);

  const result: Record<string, unknown> = {
    found: true,
    directory: resolved.directory,
    phase_number: phaseNumber,
    phase_name: phaseName,
    plans,
    summaries,
    // #3218: scalar counts additive alongside `plans[]`/`summaries[]`,
    // which stay unchanged for existing consumers. Naming mirrors
    // `roadmap.analyze`'s `plan_count`/`summary_count` (live, i.e.
    // status:superseded EXCLUDED — same set as `plans`/`summaries`
    // above) so the two surfaces read alike. `plan_count_all` is the
    // PHYSICAL count — every canonically-named plan file on disk,
    // status:superseded INCLUDED, same set `planNamingWarning` above
    // diffs against (`canonicalAllPlanFiles`). The `_all` suffix
    // deliberately echoes `scanPhasePlans`'s own `allPlanFiles` field so
    // a reader can trace the name back to its source rather than guess
    // which of two similarly-named integers is the filtered one.
    plan_count: plans.length,
    summary_count: summaries.length,
    plan_count_all: canonicalAllPlanFiles.length,
  };
  if (planNamingWarning) result['warning'] = planNamingWarning;

  output(result, raw, resolved.directory);
}

interface RawPlan {
  id: string;
  declaredWave: number | null;
  dependsOn: string[];
  autonomous: boolean;
  objective: string | null;
  filesModified: string[];
  filesDeleted: string[];
  taskCount: number;
  hasSummary: boolean;
  /** #2830: true iff this plan's own SUMMARY declares `status: halted` (a designed stop). */
  halted: boolean;
  /** #1689: optional per-plan specialist executor hint (frontmatter `agent_hint:`). null when unset. */
  agentHint: string | null;
  /** #6302: optional foreign executor runtime id (frontmatter `executor_runtime:`). null when unset. */
  executorRuntime: string | null;
  /** #4924: frontmatter `gap_closure: true` — the field execute-phase `--gaps-only` selects on. */
  gapClosure: boolean;
}

/**
 * Resolve a raw `depends_on` token to the `RawPlan.id` it refers to
 * (case-folded exact match, falling back to canonical-id matching, falling
 * back to the in-phase short-form plan number — #3897 rung 4). Returns
 * `null` when the token does not resolve to any plan in this phase (a typo
 * or a cross-phase reference) — every call site treats that as "ignore this
 * edge", never a throw. Shared by `computeDependencyLevels`'s DAG-edge
 * resolution and (#2830) the halt-propagation node resolution, so the two can
 * never disagree about which token resolves to which plan. NOT used by the
 * `depends_on` display mapping (#3785/N3) — that stays a passthrough by
 * design; see the comment at its call site.
 *
 * `shortFormToId` (#3897 rung 4, ADR-3473 §8.9) is the third tier, consulted
 * only when neither `planMap` nor `canonicalToId` resolves the token. It is
 * optional so any caller that has not been threaded through yet (there are
 * none left in this file) degrades to the pre-#3897 two-tier behavior rather
 * than throwing on a missing argument.
 */
/**
 * The dependency resolver's one comparison normalization. Callers that must
 * predict whether a token names a plan reuse this seam instead of copying its
 * case-folding rule.
 */
function normalizeDependencyToken(token: unknown): string {
  return String(token).toLowerCase();
}

function resolveDependencyId(
  dep: string,
  planMap: Map<string, { id: string }>,
  canonicalToId: Map<string, string>,
  shortFormToId?: Map<string, string>,
): string | null {
  const lower = normalizeDependencyToken(dep);
  if (planMap.has(lower)) return (planMap.get(lower) as { id: string }).id;
  if (canonicalToId.has(lower)) return canonicalToId.get(lower) as string;
  return shortFormToId?.get(lower) ?? null;
}

// #3897 rung 4 (ADR-3473 §8.9) — builds the third depends_on resolution tier:
// a map from an in-phase BARE PLAN NUMBER (e.g. "01") to the plan id whose
// canonical id ends with that number. Recovered from the retired SDK lineage
// (sdk/src/query/phase.ts at 11918dcc3^) with ONE deliberate narrowing: the
// lost implementation indexed ANY trailing dash-segment of a canonical id,
// with no constraint that the segment be a plan NUMBER — so a phase
// containing both `09-FIX-auth-PLAN.md` and `09-GAP-auth-PLAN.md` (canonical
// id `09-FIX-auth`, trailing segment "auth") would silently bind
// `depends_on: ["auth"]` to whichever sorted first, fabricating a
// wave-affecting DAG edge with ZERO warning — a mis-resolved edge, which is
// worse than a dropped one (found in isolated correctness review, #3897).
// `docs/reference/plan-md.md` already documents this tier as resolving "the
// bare plan number", so requiring `/^\d+$/` on the trailing segment is a
// strict narrowing onto the tier's OWN documented contract, not a behavior
// change for any legitimate input. Do NOT restore the unconstrained
// lastDash-slice "to match the recovered original" — the original was wrong
// here; this rung deliberately departs from it in this one respect, and only
// this one. Everything else — the `lastDash` bound, first-write-wins,
// lowercasing — is kept exactly as recovered:
//   - first write wins, deterministic because rawPlans is passed in sorted
//     plan-file order (D4/T44) and this loop iterates in that same order;
//   - a canonical id with no dash (`lastDash === -1` or `lastDash === 0`,
//     e.g. "24" or "-01") or a trailing dash (`lastDash === canonical.length
//     - 1`, e.g. "09-") is never indexed (D5).
// Exported so callers can build this map once and so tests assert against
// this REAL implementation rather than a hand-rolled copy that could
// silently disagree with it after a future change here (CLAUDE.md's
// generative-fix-divergence rule).
function buildShortFormToId(
  rawPlans: ReadonlyArray<{ id: string }>,
  phase: ReturnType<typeof import('./phase-locator.cjs').planPhaseAt> | null,
): Map<string, string> {
  const shortFormToId = new Map<string, string>();
  for (const p of rawPlans) {
    const canonical = extractCanonicalPlanId(p.id, phase);
    const lastDash = canonical.lastIndexOf('-');
    if (lastDash > 0 && lastDash < canonical.length - 1) {
      const shortForm = normalizeDependencyToken(canonical.slice(lastDash + 1));
      if (/^\d+$/.test(shortForm) && !shortFormToId.has(shortForm)) {
        shortFormToId.set(shortForm, p.id);
      }
    }
  }
  return shortFormToId;
}

// O(V + E). Assigns each in-phase plan its longest-path topological level over the
// in-phase dependsOn DAG (Kahn's algorithm). Returns { level: Map<id,number>, visited: number,
// order: string[] }. visited < rawPlans.length signals a dependency cycle. `order` (#2830) is
// the exact dequeue order this pass already produces — a valid topological order — passed to
// computeHaltPropagation as `precomputedOrder` so halt propagation does not re-run Kahn's
// algorithm a second time over the same graph.
//
// `shortFormToId` (#3897 rung 4, optional — see resolveDependencyId) is threaded through so a
// bare in-phase plan-number token (`depends_on: ["01"]`) resolves as a real DAG edge instead of
// being dropped and silently collapsing the dependent plan to wave 1 (D3).
function computeDependencyLevels(
  rawPlans: RawPlan[],
  planMap: Map<string, RawPlan>,
  canonicalToId: Map<string, string>,
  shortFormToId?: Map<string, string>,
): { level: Map<string, number>; visited: number; order: string[]; unresolved: Array<{ plan: string; token: string }> } {
  const level = new Map<string, number>();
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  // #3427 / ADR-3473 §8.5: a depends_on token that resolves via NONE of the
  // three tiers (planMap, canonicalToId, shortFormToId) is a dropped edge.
  // Naming it here (rather than silently `continue`-ing past it) lets
  // cmdPhasePlanIndex surface the token's own warning instead of
  // manufacturing a wave-mismatch verdict from the resulting damaged graph
  // (#3427).
  const unresolved: Array<{ plan: string; token: string }> = [];

  for (const p of rawPlans) {
    if (!inDeg.has(p.id)) inDeg.set(p.id, 0);
    if (!adj.has(p.id)) adj.set(p.id, []);
    for (const dep of p.dependsOn) {
      const resolvedDep = resolveDependencyId(dep, planMap, canonicalToId, shortFormToId);
      if (!resolvedDep) {
        unresolved.push({ plan: p.id, token: String(dep) });
        continue;
      }
      if (!adj.has(resolvedDep)) adj.set(resolvedDep, []);
      (adj.get(resolvedDep) as string[]).push(p.id);
      inDeg.set(p.id, (inDeg.get(p.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const p of rawPlans) {
    if ((inDeg.get(p.id) ?? 0) === 0) {
      queue.push(p.id);
      level.set(p.id, 0);
    }
  }

  // Dequeue by head index (queue[head++]), NOT Array.shift(): shift() is O(n) per
  // call in V8. Head-index dequeue is O(1) amortized -> O(V+E) overall. (#307)
  let head = 0;
  let visited = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    visited++;
    const curLevel = level.get(cur) as number;
    for (const dep of adj.get(cur) ?? []) {
      const newLevel = curLevel + 1;
      if (newLevel > (level.get(dep) ?? -1)) {
        level.set(dep, newLevel);
      }
      inDeg.set(dep, (inDeg.get(dep) as number) - 1);
      if (inDeg.get(dep) === 0) {
        queue.push(dep);
      }
    }
  }

  return { level, visited, order: queue, unresolved };
}

/**
 * The phase-directory resolution `phase-plan-index` performs, extracted so the read-only plan
 * lookups that must agree with it (#6213 `resolvePlanAgentHint`) cannot drift from it.
 */
function locatePlanIndexPhaseDir(
  ctx: ProjectContext,
  phase: string,
): { phaseDir: string | null; normalized: string; ambiguousMatches: string[] | null } {
  const phasesDir = path.join(planningDir(ctx), 'phases');
  const directoryContext = phaseDirectoryOptions(ctx);
  const lookup = resolvePhaseDirectoryLookup(ctx, phase, undefined, directoryContext);
  const { normalized } = lookup;

  let phaseDir: string | null = null;
  let ambiguousMatches: string[] | null = null;
  try {
    const { matches } = lookupPhaseInDir(phasesDir, lookup, {
      directoryContext,
      candidates: (entries) => entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => comparePhaseNum(a, b, directoryContext)),
    });
    // #2528, #2237: several directories for one phase are reported, never first-picked.
    if (matches.length > 1) {
      ambiguousMatches = matches;
    } else if (matches.length === 1) {
      phaseDir = path.join(phasesDir, matches[0]);
    }
  } catch {
    // unusable directory names: not found
  }
  return { phaseDir, normalized, ambiguousMatches };
}

/**
 * #6213: the `agent_hint` a plan declares, read with the SAME phase resolution, plan-file set and
 * plan parser `phase-plan-index` uses. Null on any lookup failure (phase not found, ambiguous,
 * unknown plan id, unreadable plan, no hint) — the caller then dispatches gsd-executor.
 */
function resolvePlanAgentHint(ctx: ProjectContext, phase: string, planId: string): string | null {
  requireProjectContext(ctx, 'resolvePlanAgentHint');
  try {
    if (!phase || !planId) return null;
    const { phaseDir, ambiguousMatches } = locatePlanIndexPhaseDir(ctx, phase);
    if (!phaseDir || ambiguousMatches) return null;
    const planFile = scanPhasePlans(phaseDir).planFiles
      .filter(isCanonicalPlanFile)
      .sort()
      .find((f: string) => planIdFromFile(f) === planId);
    if (!planFile) return null;
    const planPath = path.join(phaseDir, planFile);
    const hint = parsePlanDocument(fs.readFileSync(planPath, 'utf-8'), planPath).agentHint;
    return typeof hint === 'string' && hint.length > 0 ? hint : null;
  } catch {
    return null;
  }
}

/**
 * #6213: the `agent_hint` of every canonical plan in a phase (same phase resolution, plan-file set
 * and parser as `resolvePlanAgentHint`), in plan-file order, hint-less plans omitted. Empty on any
 * lookup failure. A plan that cannot be read or parsed contributes nothing; the others still do.
 */
function listPhaseAgentHints(ctx: ProjectContext, phase: string): string[] {
  requireProjectContext(ctx, 'listPhaseAgentHints');
  try {
    if (!phase) return [];
    const { phaseDir, ambiguousMatches } = locatePlanIndexPhaseDir(ctx, phase);
    if (!phaseDir || ambiguousMatches) return [];
    return readPhaseDirAgentHints(phaseDir);
  } catch {
    return [];
  }
}

/** The `agent_hint` of every canonical plan in one phase directory; an unreadable plan is skipped. */
function readPhaseDirAgentHints(phaseDir: string): string[] {
  const hints: string[] = [];
  for (const planFile of scanPhasePlans(phaseDir).planFiles.filter(isCanonicalPlanFile).sort()) {
    try {
      const planPath = path.join(phaseDir, planFile);
      const hint = parsePlanDocument(fs.readFileSync(planPath, 'utf-8'), planPath).agentHint;
      if (typeof hint === 'string' && hint.length > 0) hints.push(hint);
    } catch {
      // an unreadable plan has no routable hint
    }
  }
  return hints;
}

/**
 * #6213: the `agent_hint` of every canonical plan across every milestone phase directory (the scan
 * `resolvePlanAgentHintAcrossPhases` uses), for a record that names no phase. Empty on any failure.
 */
function listAllPhaseAgentHints(ctx: ProjectContext): string[] {
  requireProjectContext(ctx, 'listAllPhaseAgentHints');
  try {
    const phasesDir = path.join(planningDir(ctx), 'phases');
    const hints: string[] = [];
    for (const dirName of listMilestonePhaseDirs(phasesDir, { ctx }).value) {
      hints.push(...readPhaseDirAgentHints(path.join(phasesDir, dirName)));
    }
    return hints;
  } catch {
    return [];
  }
}

/**
 * #6213: locate a plan id across every milestone phase directory (same plan-file set and `planIdFromFile` as
 * `resolvePlanAgentHint`). `matches` counts the plan files carrying that plan id; `hint` is
 * its `agent_hint` only when exactly one plan matches, otherwise null.
 */
function resolvePlanAgentHintAcrossPhases(ctx: ProjectContext, planId: string): { matches: number; hint: string | null } {
  requireProjectContext(ctx, 'resolvePlanAgentHintAcrossPhases');
  try {
    if (!planId) return { matches: 0, hint: null };
    const phasesDir = path.join(planningDir(ctx), 'phases');
    const found: string[] = [];
    for (const dirName of listMilestonePhaseDirs(phasesDir, { ctx }).value) {
      const phaseDir = path.join(phasesDir, dirName);
      for (const planFile of scanPhasePlans(phaseDir).planFiles.filter(isCanonicalPlanFile)) {
        if (planIdFromFile(planFile) === planId) found.push(path.join(phaseDir, planFile));
      }
    }
    if (found.length !== 1) return { matches: found.length, hint: null };
    const hint = parsePlanDocument(fs.readFileSync(found[0], 'utf-8'), found[0]).agentHint;
    return { matches: 1, hint: typeof hint === 'string' && hint.length > 0 ? hint : null };
  } catch {
    return { matches: 0, hint: null };
  }
}

/**
 * #6303 (ADR-3711 D1): the `executor_runtime` of one canonical plan, located the way
 * `resolvePlanAgentHint` locates it (the given phase, else a scan of every milestone phase
 * directory that must find exactly one plan carrying the id). Null on any lookup failure.
 */
function resolvePlanExecutorRuntime(ctx: ProjectContext, phase: string | null, planId: string): string | null {
  requireProjectContext(ctx, 'resolvePlanExecutorRuntime');
  try {
    if (!planId) return null;
    let planPath: string | null = null;
    if (phase) {
      const { phaseDir, ambiguousMatches } = locatePlanIndexPhaseDir(ctx, phase);
      if (!phaseDir || ambiguousMatches) return null;
      const planFile = scanPhasePlans(phaseDir).planFiles
        .filter(isCanonicalPlanFile)
        .sort()
        .find((f: string) => planIdFromFile(f) === planId);
      if (!planFile) return null;
      planPath = path.join(phaseDir, planFile);
    } else {
      const phasesDir = path.join(planningDir(ctx), 'phases');
      const found: string[] = [];
      for (const dirName of listMilestonePhaseDirs(phasesDir, { ctx }).value) {
        const phaseDir = path.join(phasesDir, dirName);
        for (const planFile of scanPhasePlans(phaseDir).planFiles.filter(isCanonicalPlanFile)) {
          if (planIdFromFile(planFile) === planId) found.push(path.join(phaseDir, planFile));
        }
      }
      if (found.length !== 1) return null;
      planPath = found[0];
    }
    const declared = parsePlanDocument(fs.readFileSync(planPath, 'utf-8'), planPath).executorRuntime;
    return typeof declared === 'string' && declared.length > 0 ? declared : null;
  } catch {
    return null;
  }
}

/** The keys of one row of `--incomplete`; a key that the index does not have stays absent. */
const INCOMPLETE_PLAN_KEYS = ['id', 'wave', 'ready', 'blocked_by', 'unresolved_dependencies', 'gap_closure'];

function cmdPhasePlanIndex(ctx: ProjectContext, phase: string, raw: boolean, incomplete = false, dispatch = false): void {
  requireProjectContext(ctx, 'cmdPhasePlanIndex');
  if (!phase) {
    error('phase required for phase-plan-index');
  }
  const index = readPlanIndex(ctx, phase, { dispatch });
  if (!incomplete) {
    output(index, raw);
    return;
  }
  // #7879: an inline run reads one line for each plan without a SUMMARY, then the end mark. A failed read prints
  // no end mark, so it is never taken for a finished phase (#7387).
  if (typeof index['error'] === 'string') error(index['error'], ERROR_REASON.PHASE_NOT_FOUND);
  const rows = (index['plans'] as Array<Record<string, unknown>>)
    .filter((plan) => plan['has_summary'] !== true)
    .map((plan) => JSON.stringify(Object.fromEntries(
      INCOMPLETE_PLAN_KEYS.filter((key) => plan[key] !== undefined).map((key) => [key, plan[key]]),
    )));
  output(null, true, [...rows, 'END OF INCOMPLETE PLANS'].map((line) => `${line}\n`).join(''));
}

/** The plan index of one phase as data: what `phase-plan-index` prints, and what the probes of a run read (#7879). */
function readPlanIndex(ctx: ProjectContext, phase: string, { dispatch = false } = {}): Record<string, unknown> {
  requireProjectContext(ctx, 'readPlanIndex');
  const { phaseDir, normalized, ambiguousMatches } = locatePlanIndexPhaseDir(ctx, phase);

  if (ambiguousMatches) {
    return {
      phase: normalized,
      error: `Phase ${normalized} is ambiguous: ${ambiguousMatches.length} directories match (${ambiguousMatches.map((m) => `"${planScanMod.printableName(m)}"`).join(', ')}).`,
      ambiguous_matches: ambiguousMatches,
      plans: [], waves: {}, incomplete: [], runnable: [], ready_plans: [], has_checkpoints: false,
    };
  }

  if (!phaseDir) {
    return { phase: normalized, error: 'Phase not found', plans: [], waves: {}, incomplete: [], runnable: [], ready_plans: [], has_checkpoints: false };
  }

  // phaseFiles stays root-only readdirSync — it feeds only
  // describeNonCanonicalPlans's near-miss naming diagnostic below, which is
  // advisory text, not a counted/scheduled file set.
  const phaseFiles = fs.readdirSync(phaseDir);
  // #3183 (highest-severity site, ADR-3180 Decision 2): canonical LIVE
  // plan/summary sets (root+nested, status: superseded EXCLUDED) from the
  // single owner. This fixes two real bugs in the wave/dependency index this
  // function builds: (1) a superseded plan used to still get scheduled into
  // an execution wave, and (2) a phase using the #3139 nested `plans/`
  // layout used to report ZERO plans (root-only readdirSync, no `plans/`
  // join).
  // #2893 (regression fix): intersected with the STRICT `isCanonicalPlanFile`
  // predicate — scanPhasePlans's own planFiles/allPlanFiles carry
  // `isRootPlanFile`'s loose `/PLAN/i` fallback (deliberately permissive for
  // live-plan COUNTING elsewhere), which silently scheduled a
  // non-canonically-named file (e.g. `01-PLAN-01-foundation.md`) into a wave
  // here and defeated this command's #2893 naming-convention diagnostic (no
  // warning). Restores the pre-#3183, tested behavior: only canonical
  // root/nested filenames are ever counted or scheduled by this command.
  const phaseOfPlans = planScanMod.pairingPhase(phaseDir);
  const phaseScan = scanPhasePlans(phaseDir, phaseOfPlans);
  const planFiles = scheduledPlanFiles(phaseScan);
  const summaryFiles = phaseScan.summaryFiles;
  // describeNonCanonicalPlans is a NAMING-CONVENTION diagnostic, unrelated to
  // supersession — compare against allPlanFiles (every plan-shaped file the
  // owner recognizes, canonical or not) rather than the live-only planFiles,
  // so a superseded-but-canonically-named plan is not misreported as a
  // naming violation.
  const planNamingWarning = describeNonCanonicalPlans(
    phaseFiles,
    phaseScan.allPlanFiles.filter(isCanonicalPlanFile),
  );

  // #3183: completion pairing via the canonical findUnsummarizedPlans
  // (shares its `summaryCandidates` matching rule with countMatchedSummaries,
  // and is layout-agnostic — it pairs a nested `plans/PLAN-01.md` with
  // `plans/SUMMARY-01.md` correctly) instead of a bespoke ID-Set built from
  // extractCanonicalPlanId, which only ever handled the root-canonical
  // `-PLAN.md`/`-SUMMARY.md` naming form.
  //
  // #3345/#7392: planCompletion owns the rule, so a SUMMARY declaring
  // `status: blocked` reads as NO completion record here — has_summary false,
  // the plan lands in `incomplete` — exactly matching the count side. Fail-open
  // on a SUMMARY with no status key / unreadable file (filename fallback);
  // `status: halted` stays summarized (#2830 designed stop). summaryFileByPlanId
  // below still indexes EVERY summary on disk because the halted lookup is a
  // file resolution for reading status, not a completion pairing.
  //
  // Paired over every live plan, the set `phase complete` gates on, so `completion` also sees a loosely
  // named plan (a bare `PLAN.md` beside no canonical one) that this index does not schedule.
  const { incompletePlans } = planScanMod.planCompletion(phaseDir, phaseScan.planFiles, summaryFiles, phaseOfPlans);
  const unsummarizedPlanFiles = new Set(incompletePlans);
  // #7879: a run hands each open plan out for dispatch, so their names are checked. Each other reader takes them as given.
  const refusedName = dispatch ? planScanMod.planNameRefusal(phaseLocatorMod.planPhaseAt(ctx, phaseDir, phase)) : null;
  if (refusedName !== null) error(refusedName, ERROR_REASON.INVALID_ARGUMENT);
  // Left out when the nested `plans/` directory cannot be listed: the plan set is not known.
  const completion = phaseScan.scope !== SCOPE.COMPLETE
    ? undefined
    : phaseScan.planFiles.length === 0 ? 'no_plans' : incompletePlans.length > 0 ? 'incomplete' : 'complete';
  // #2830: reverse lookup from a completed plan's id (exact or canonical) to
  // the actual summary filename, so a plan's own SUMMARY frontmatter can be
  // read for its `status`. Shared builder (also used by phase-locator.cts's
  // searchPhaseInDir) so the two can never disagree about which summary
  // belongs to which plan. This is a FILE resolution for reading halted
  // status, not a completion-count pairing rule, so it is unaffected by the
  // #3183 pairing migration above.
  const canonicalIdOf = (file: string): string => extractCanonicalPlanId(file, phaseOfPlans);
  const summaryFileByPlanId = buildSummaryFileIndex(summaryFiles, canonicalIdOf);

  // ── Pass 1: parse each plan file ─────────────────────────────────────────

  const rawPlans: RawPlan[] = [];

  for (const planFile of planFiles) {
    const planId = planIdFromFile(planFile);
    const planPath = path.join(phaseDir, planFile);
    const content = fs.readFileSync(planPath, 'utf-8');
    // #2790: plan-body parsing is owned by the shared Plan Document Module, so
    // this command and the read-only `planning.inspect` query cannot drift on
    // what a plan document says. planPath is still passed so a truncated
    // PLAN.md names the file in the #1882 diagnostic.
    const planDoc = parsePlanDocument(content, planPath);

    const hasSummary = !unsummarizedPlanFiles.has(planFile);

    // #2830: a plan can have a SUMMARY (hasSummary=true) and still be halted —
    // a designed stop still writes a completion record, just one whose status
    // says "halted" rather than "complete". Only look up the summary file
    // when one exists; there is nothing to read otherwise.
    const summaryFile =
      summaryFileByPlanId.get(planId) ?? summaryFileByPlanId.get(canonicalIdOf(planFile));
    const halted = hasSummary && summaryFile !== undefined
      ? isSummaryFileHalted(path.join(phaseDir, summaryFile))
      : false;

    rawPlans.push({
      id: planId,
      declaredWave: planDoc.declaredWave,
      dependsOn: planDoc.dependsOn,
      autonomous: planDoc.autonomous,
      objective: planDoc.objective,
      filesModified: planDoc.filesModified,
      filesDeleted: planDoc.filesDeleted,
      agentHint: planDoc.agentHint,
      executorRuntime: planDoc.executorRuntime,
      gapClosure: planDoc.gapClosure,
      taskCount: planDoc.taskCount,
      hasSummary,
      halted,
    });
  }

  // ── Pass 2: topological level assignment via depends_on DAG ──────────────

  const seenLower = new Map<string, string>();
  for (const p of rawPlans) {
    const lower = normalizeDependencyToken(p.id);
    const existing = seenLower.get(lower);
    if (existing !== undefined) {
      error(
        `depends_on index collision in phase ${normalized}: plan IDs '${planScanMod.printableName(existing)}' and '${planScanMod.printableName(p.id)}' are identical when case-folded. Rename one file to avoid ambiguous dependency resolution.`,
      );
    }
    seenLower.set(lower, p.id);
  }

  const planMap = new Map(rawPlans.map((p) => [normalizeDependencyToken(p.id), p]));
  const canonicalToId = new Map(
    rawPlans.map((p) => [normalizeDependencyToken(canonicalIdOf(p.id)), p.id]),
  );
  // #3897 rung 4 (ADR-3473 §8.9) — the third depends_on resolution tier.
  // Resolves a bare in-phase plan-number short form (e.g. "01") to its owning
  // plan id. In-phase only by construction (T49): the map is built from THIS
  // phase's rawPlans alone, so a short form colliding with a different
  // phase's plan can never be a candidate. See {@link buildShortFormToId}'s
  // own comment for the numeric-only narrowing this rung applies on top of
  // the recovered SDK-lineage algorithm.
  const shortFormToId = buildShortFormToId(rawPlans, phaseOfPlans);

  const { level, visited, order, unresolved } = computeDependencyLevels(rawPlans, planMap, canonicalToId, shortFormToId);

  // #7392: with no live plan open the order of the plans no longer matters, so a cycle in a finished
  // phase is reported as a warning. `phase complete` accepts such a phase, and `next` passes it.
  let cycleWarning: string | null = null;
  if (visited < rawPlans.length) {
    const cycleNodes = rawPlans.filter((p) => !level.has(p.id)).map((p) => p.id);
    const cycle = `depends_on cycle detected in phase ${normalized} — cycle involves: ${cycleNodes.map(planScanMod.printableName).join(', ')}`;
    if (completion !== 'complete') {
      error(cycle);
    }
    cycleWarning = cycle;
  }

  // #2830: single shared halt-propagation pass, reusing the SAME id
  // resolution (planMap/canonicalToId) AND the SAME topological order
  // (`order`, computeDependencyLevels's own Kahn's-algorithm dequeue
  // sequence) — passed as `precomputedOrder` so computeHaltPropagation does
  // NOT run Kahn's algorithm a second time over this graph.
  const haltNodes = rawPlans.map((p) => ({
    id: p.id,
    resolvedDependsOn: p.dependsOn
      .map((dep) => resolveDependencyId(String(dep), planMap, canonicalToId, shortFormToId))
      .filter((id): id is string => id !== null),
    halted: p.halted,
  }));
  const { blockedBy } = computeHaltPropagation(haltNodes, order);

  // ── Pass 3: determine lowest bucket key and build output ─────────────────

  const anyWaveZero = rawPlans.some((p) => p.declaredWave === 0);
  const levelOffset = anyWaveZero ? 0 : 1;

  const plans: Record<string, unknown>[] = [];
  const waves: Record<string, string[]> = {};
  const incomplete: string[] = [];
  const runnable: string[] = [];
  // #4628: DAG-ready view — see the per-plan emission below. Keyed by id so
  // the per-plan pass can resolve each plan's dependency edges.
  const resolvedDepsByPlan = new Map(haltNodes.map((n) => [n.id, n.resolvedDependsOn]));
  const readyPlans: string[] = [];
  let hasCheckpoints = false;
  // #7879: a run reports a SUMMARY that counts for a plan which may not have run.
  const warnings: string[] = dispatch ? planScanMod.sharedSummaryWarnings(phaseDir) : [];

  // #3427 / ADR-3473 §8.5: name every dropped depends_on edge (plan AND
  // token) rather than letting it silently collapse the plan to a DAG root.
  // A plan with at least one unresolved token gets ITS OWN warning here and
  // the wave-mismatch verdict below is suppressed for that plan ONLY — a
  // plan with no dropped edges and a genuinely wrong `wave:` still warns
  // (N3, D6, T25).
  const plansWithUnresolvedTokens = new Set<string>();
  const unresolvedTokensByPlan = new Map<string, string[]>();
  for (const { plan, token } of unresolved) {
    plansWithUnresolvedTokens.add(plan);
    const tokens = unresolvedTokensByPlan.get(plan) ?? [];
    tokens.push(formatDiagnosticToken(token));
    unresolvedTokensByPlan.set(plan, tokens);
    warnings.push(
      `Plan ${plan}: depends_on token ${formatDiagnosticToken(token)} does not resolve to any plan in this phase — edge dropped, wave placement for this plan may be unreliable`,
    );
  }

  for (const rawPlan of rawPlans) {
    if (!rawPlan.autonomous) {
      hasCheckpoints = true;
    }
    // #7392: a cycle reported as a warning halts nothing, so it blocks no plan.
    const blockedByIds = cycleWarning === null ? blockedBy.get(rawPlan.id) ?? [] : [];
    // #4628: readiness fails closed — every resolved dependency must have
    // completion evidence (has_summary), and a depends_on edge that never
    // resolved (#3427 — a dropped edge) carries no evidence to check. A
    // single evaluation feeds both the ready_plans list and the per-plan
    // `ready` / `unresolved_dependencies` fields below.
    // Case-fold the dep before the planMap lookup: planMap is lowercase-keyed
    // (#2237) while resolveDependencyId returns the raw id — a mixed-case id
    // must not read as 'no evidence' (over-blocking a ready plan).
    const missingEvidence = (resolvedDepsByPlan.get(rawPlan.id) ?? [])
      .filter((dep) => planMap.get(dep.toLowerCase())?.hasSummary !== true);
    if (plansWithUnresolvedTokens.has(rawPlan.id)) {
      missingEvidence.push(...(unresolvedTokensByPlan.get(rawPlan.id) ?? []));
    }
    const isReady = blockedByIds.length === 0 && missingEvidence.length === 0;
    if (!rawPlan.hasSummary) {
      incomplete.push(rawPlan.id);
      // #2830: the runnable-only view — incomplete AND not transitively
      // blocked by a halted upstream plan. Additive alongside `incomplete`,
      // which keeps its existing "no SUMMARY yet" meaning unchanged.
      // #4628: runnable says NOTHING about completion evidence — a runnable
      // plan whose dependencies lack a SUMMARY is not DAG-ready. Consumers
      // dispatch from `ready_plans`.
      if (blockedByIds.length === 0) {
        runnable.push(rawPlan.id);
      }
      if (isReady) {
        readyPlans.push(rawPlan.id);
      }
    }

    const computedWave = (level.get(rawPlan.id) ?? 0) + levelOffset;
    const effectiveWave = computedWave;
    // #3427 (D5/N3): suppress the wave-mismatch verdict for a plan that has
    // at least one unresolved depends_on token — its own dropped-edge
    // warning above already explains the degraded wave placement, so the
    // mismatch here would blame the author for a DAG the tool itself
    // couldn't build. A plan with NO unresolved tokens still gets a genuine
    // mismatch reported (N3, T25) — the suppression is per-plan, never blanket.
    if (
      rawPlan.declaredWave !== null &&
      rawPlan.declaredWave !== computedWave &&
      !plansWithUnresolvedTokens.has(rawPlan.id)
    ) {
      warnings.push(
        `Plan ${rawPlan.id}: declared wave: ${rawPlan.declaredWave} but depends_on DAG places it in wave ${computedWave}`,
      );
    }

    const plan: Record<string, unknown> = {
      id: rawPlan.id,
      wave: effectiveWave,
      // DELIBERATELY not `resolveDependencyId`: the emitted field is a DISPLAY
      // mapping, not the DAG resolution. It rewrites a dep only when it names a
      // plan directly (planMap) and otherwise passes it through verbatim — a
      // short canonical prefix like `24-01` stays `24-01` rather than becoming
      // `24-01-auth-hardening`. #3785 pins that contract. Full resolution via
      // canonicalToId is used for the wave DAG and #2830 halt propagation only;
      // routing this line through it too silently changed the output shape.
      depends_on: rawPlan.dependsOn.map((dep) => {
        const lower = String(dep).toLowerCase();
        return planMap.has(lower) ? (planMap.get(lower) as RawPlan).id : dep;
      }),
      autonomous: rawPlan.autonomous,
      // #4924: execute-phase's `--gaps-only` filter reads this field off the
      // index. Before it was emitted, every plan read as non-gap-closure and the
      // filter selected nothing — a silent, successful-looking empty run.
      gap_closure: rawPlan.gapClosure,
      objective: rawPlan.objective,
      files_modified: rawPlan.filesModified,
      files_deleted: rawPlan.filesDeleted,
      agent_hint: rawPlan.agentHint,
      executor_runtime: rawPlan.executorRuntime,
      task_count: rawPlan.taskCount,
      has_summary: rawPlan.hasSummary,
      // #2830: additive fields — halted is this plan's OWN status; blocked_by
      // names the halted plan(s) transitively upstream of it (empty when not
      // blocked). Neither mutates has_summary/incomplete's existing meaning.
      halted: rawPlan.halted,
      blocked_by: blockedByIds,
    };
    if (!rawPlan.hasSummary) {
      // #4628: readiness is a property of INCOMPLETE plans (a summarized plan
      // is filtered by has_summary before readiness is ever consulted). The
      // unresolved_dependencies list names exactly which predecessors lack
      // completion evidence, for the named-skip report.
      plan['ready'] = isReady;
      if (missingEvidence.length > 0) plan['unresolved_dependencies'] = missingEvidence;
    }

    plans.push(plan);

    const waveKey = String(effectiveWave);
    if (!waves[waveKey]) {
      waves[waveKey] = [];
    }
    waves[waveKey].push(rawPlan.id);
  }

  const result: Record<string, unknown> = {
    phase: normalized,
    plans,
    waves,
    incomplete,
    runnable,
    ready_plans: readyPlans,
    has_checkpoints: hasCheckpoints,
    ...(completion === undefined ? {} : { completion, open_plans: incompletePlans.map(planScanMod.printableName) }),
  };
  const warning = [planNamingWarning, cycleWarning].filter(Boolean).join(' ');
  if (warning) result['warning'] = warning;
  if (warnings.length > 0) result['warnings'] = warnings;

  return result;
}

// #2390 — phase.add title-shape heuristic. A description at or under this many
// characters, and with no sentence-ending punctuation followed by more text,
// reads as a short Title. Anything longer or multi-sentence reads as a Goal,
// not a Title. phase.add still writes the phase verbatim (it never mangles
// ROADMAP.md), but when the description looks goal-shaped the JSON result
// gains a `warning` key naming the gap, so the caller — or the orchestrating
// add-phase workflow — can split title vs. goal instead of the whole paragraph
// landing silently in the `### Phase N:` header.
const PHASE_ADD_TITLE_MAX_LEN = 80;
const PHASE_ADD_MULTI_SENTENCE_RE = /[.!?]['")\]]?\s+\S/;

function describeGoalShapedTitle(description: string): string | null {
  const trimmed = description.trim();
  const tooLong = trimmed.length > PHASE_ADD_TITLE_MAX_LEN;
  const multiSentence = PHASE_ADD_MULTI_SENTENCE_RE.test(trimmed);
  if (!tooLong && !multiSentence) return null;
  const reasons = [
    tooLong ? `${trimmed.length} chars (over the ${PHASE_ADD_TITLE_MAX_LEN}-char title threshold)` : null,
    multiSentence ? 'multiple sentences' : null,
  ].filter(Boolean).join(', ');
  return (
    `description looks goal-shaped, not title-shaped (${reasons}). It was written verbatim ` +
    `as the phase title; consider a short title with the detail moved to **Goal:**.`
  );
}

/**
 * Phase numbers the roadmap itself declares — a section header or a roadmap bullet — sentinels
 * excluded. This is deliberately NOT the allocation set: allocation also counts on-disk directories
 * and sibling-worktree phases so a new number cannot collide, but a `Depends on:` line has to point
 * at something a reader of THIS roadmap can find (#5113).
 */
function roadmapDeclaredPhaseNums(rawContent: string, withBullets = true): number[] {
  const nums = new Set<number>();
  for (const { regex, numGroup } of buildPhaseDeclarationScans(null, withBullets)) {
    let m: RegExpExecArray | null;
    while ((m = regex.exec(rawContent)) !== null) {
      const num = parseInt(m[numGroup], 10);
      if (!Number.isSafeInteger(num)) continue; // a 24-digit run parses to 1e24; max+1 of it is not a phase number
      if (isSentinelPhaseId(num)) continue;
      nums.add(num);
    }
  }
  return [...nums];
}

/** The phase number an on-disk `[PROJECT-]NN-slug` directory holds, or null for a sentinel or a non-phase name. */
function dirPhaseNum(entry: string): number | null {
  const match = entry.match(/^(?:[A-Z][A-Z0-9]*-)?(\d+)-/);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  return !Number.isSafeInteger(num) || isSentinelPhaseId(num) ? null : num;
}

/** Add the phase number of every phase directory under `phasesDir` to `used` (a missing dir adds nothing). */
function collectPhaseDirNums(
  phasesDir: string,
  used: Set<number>,
  bracketContext?: BracketWriteContext,
): void {
  if (!fs.existsSync(phasesDir)) return;
  for (const entry of fs.readdirSync(phasesDir)) {
    // A bracket writer reserves the directories its reader resolves (#4304), not the legacy reading.
    const num = bracketContext ? readerResolvableBracketDirectoryPhaseNumber(entry, bracketContext) : dirPhaseNum(entry);
    if (num !== null) used.add(num);
  }
}

/**
 * The `**Depends on:**` line for a freshly added numeric phase: the nearest lower phase the roadmap
 * declares, or `Nothing` when it declares none. It was `newId - 1` regardless, which named a phase
 * that exists only on a sibling branch, as an orphan directory, or not at all when numbering has a
 * gap (#5113). Custom-named phases carry no dependency line.
 */
function dependsOnLine(
  newPhaseId: number | string,
  declared: readonly number[],
  renderDependency: (phase: number) => string = (phase) => `Phase ${phase}`,
): string {
  if (typeof newPhaseId !== 'number') return '';
  let nearest: number | null = null;
  for (const n of declared) if (n < newPhaseId && (nearest === null || n > nearest)) nearest = n;
  return `\n**Depends on:** ${nearest === null ? 'Nothing' : renderDependency(nearest)}`;
}

/** `dependsOnLine` over the roadmap's declared phases: the whole roadmap, as it was before #5528. */
function dependsOnFor(newPhaseId: number | string, rawContent: string): string {
  return dependsOnLine(newPhaseId, roadmapDeclaredPhaseNums(rawContent));
}

/**
 * Splice a phase entry into `rawContent` at `at`, changing nothing else: the blank lines around the
 * block and its line endings are the block's own, so the surrounding document is published byte for
 * byte (#5113). `block` is LF text that starts and ends with a newline.
 */
function spliceRoadmapBlock(rawContent: string, atOffset: number, block: string): string {
  const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
  // The insertion offset is found by searching for '\n---', which lands between the CR and the LF of
  // a CRLF pair; splice before the pair instead of through it.
  const at = rawContent[atOffset - 1] === '\r' && rawContent[atOffset] === '\n' ? atOffset - 1 : atOffset;
  const before = rawContent.slice(0, at);
  const after = rawContent.slice(at);
  const body = block.replace(/^\n+/, '').replace(/\n+$/, '\n').replace(/\n/g, eol);
  const blankBefore = before === '' || /(?:\r?\n){2}$/.test(before);
  const lead = blankBefore ? '' : /\n$/.test(before) ? eol : eol + eol;
  const tail = after === '' || /^\r?\n/.test(after) ? '' : eol;
  return before + lead + body + tail + after;
}

/**
 * Whether phase id `a` orders after `b`, by the phase-id owner's comparator (`comparePhaseNum`: `3-01` < `4-01`,
 * `3` < `3A` < `4`, `1` < `1.1`). An id that does not start with a number (`P3`, `AUTH`) never orders after.
 */
function phaseIdAfter(a: string, b: string): boolean {
  return /^\d/.test(a) && /^\d/.test(b) && comparePhaseNum(a, b) > 0;
}

const spliceAfter = (raw: string, at: number, eol: string, line: string): string => `${raw.slice(0, at)}${eol}${line}${raw.slice(at)}`;

/**
 * #6506: a phase recorded in a ROADMAP that already has a checklist also belongs in its Progress table and in the
 * `Phases execute in numeric order: 1 → 2 → 3` line, or the three disagree until someone edits the file by hand.
 * Only the template shape is edited: a milestone-grouped table, a missing table or an ambiguous archive report
 * `not updated` and leave the bytes alone. The order line is edited only inside the active milestone's Progress
 * section; when it is absent or is not a plain id list, `order` says `not updated` while the table row stays.
 */
type ProgressWrite = 'updated' | 'not updated';

/** How the Progress table in `text` spells its phase ids: `01` when its first row is zero-padded, else the folded id. */
function progressRowSpelling(text: string, id: string, convention?: string | null): string {
  const headerAt = text.search(/^[ \t]*\|[^\n]*\bPlans\b/im);
  // The first phase row under the header, read through the Progress owner's cell grammar (`3.`, `3:`, `Phase 3:`).
  const firstRowId = headerAt === -1 ? undefined
    : text.slice(headerAt).split('\n').slice(2).map((line) => progressRowPhaseId(line, { convention })).find((rowId) => rowId !== null);
  return firstRowId != null && /^0\d/.test(firstRowId) ? id : foldPhaseId(id);
}

/** The raw (unstripped) cell widths of one table line, split at unescaped pipes; `null` for a line without both edge pipes. */
function rawCellWidths(line: string): number[] | null {
  const body = line.replace(/\r$/, '').trim();
  if (!body.startsWith('|') || !body.endsWith('|') || body.length < 2) return null;
  return body.slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.length);
}

/** Whether every line of `tableLines` (header, delimiter row, data rows) has the header's raw cell widths: the table is column-aligned. */
function isColumnAlignedTable(tableLines: string[]): boolean {
  const widths = rawCellWidths(tableLines[0] ?? '');
  if (widths === null) return false;
  return tableLines.every((line) => {
    const w = rawCellWidths(line);
    return w !== null && w.length === widths.length && w.every((n, i) => n === widths[i]);
  });
}

/**
 * `row` padded to the cell widths of a column-aligned table, or `null` to leave it as written. `tableLines` is the
 * header, the delimiter row and every data row before `row`; the table is aligned only when each of them has the
 * header's cell widths. A cell wider than its column widens that column: every line of the table is re-padded to the
 * wider width (delimiter row dashes and `:` alignment marks included), so the table stays one aligned block.
 */
function padRowToAlignedTable(tableLines: string[], row: string, indent: string): { table: string[]; row: string } | null {
  const widths = rawCellWidths(tableLines[0] ?? '');
  if (widths === null || tableLines.length < 3) return null;
  if (!isColumnAlignedTable(tableLines)) return null;
  const cr = row.endsWith('\r') ? '\r' : '';
  const splitCells = (line: string): string[] => line.replace(/\r$/, '').trim().slice(1, -1).split(/(?<!\\)\|/);
  const cells = splitCells(row);
  if (cells.length !== widths.length) return null;
  // A column is as wide as its widest trimmed cell plus one space either side (the delimiter row has no text to fit).
  const target = widths.map((w, i) => Math.max(w, ...[...tableLines.slice(0, 1), ...tableLines.slice(2), row].map((line) => (splitCells(line)[i] ?? '').trim().length + 2)));
  const widened = target.some((w, i) => w !== widths[i]);
  const delimiterCell = (cell: string, width: number): string => {
    const left = cell.startsWith(':') ? ':' : '';
    const right = cell.length > 1 && cell.endsWith(':') ? ':' : '';
    return `${left}${'-'.repeat(width - left.length - right.length)}${right}`;
  };
  const repad = (line: string, isDelimiter: boolean): string => {
    const lead = /^[ \t]*/.exec(line)?.[0] ?? '';
    const tail = line.endsWith('\r') ? '\r' : '';
    const out = splitCells(line).map((cell, i) => (isDelimiter ? delimiterCell(cell.trim(), target[i]) : ` ${cell.trim().padEnd(target[i] - 2)} `));
    return `${lead}|${out.join('|')}|${tail}`;
  };
  const padded = `${indent}${repad(row, false).trimStart()}`.replace(/\r?$/, cr);
  return { table: widened ? tableLines.map((line, i) => repad(line, i === 1)) : tableLines, row: padded };
}

/**
 * Append one phase row to the Progress table in `scoped` and move it before the first later phase so the table keeps
 * phase order. The row writer `phase add`/`add-batch`/`insert` (#6506) and `phase complete` (#6643) share; `null` when
 * `scoped` has no editable phase table (none or malformed, or milestone-grouped with no `milestone` to name), with
 * the bytes left to the caller. A milestone-grouped table takes the row only with `Phase` first and the milestone
 * known; the row is ordered among that milestone's own rows.
 */
function insertProgressRowInOrder(scoped: string, id: string, cell: Record<string, string>, convention?: string | null, milestone: string | null = null): string | null {
  const header = findPhaseTableHeader(scoped);
  if (header === -1) return null;
  // A grouped table carries a `Milestone` column in its own header line; a later table's header is not that.
  const headerLine = scoped.slice(header).split('\n', 1)[0];
  const columns = splitTableRow(headerLine.trim()).map((c) => c.trim());
  const grouped = /\bMilestone\b/i.test(headerLine);
  const milestoneAt = columns.indexOf('Milestone');
  const want = normalizeMilestoneToken(milestone);
  // The row readers find a row's id in its first cell, so a grouped table that leads with another column is left alone.
  if (grouped && (milestoneAt === -1 || want === '' || columns[0] !== 'Phase')) return null;
  const sameMilestone = (line: string): boolean => !grouped || milestoneCellRelation(splitTableRow(line.trim())[milestoneAt], String(milestone)) === 'this';
  // Spelled the way an existing row of the milestone spells it, when the percent reader matches that spelling to the
  // current milestone; else as the reader reads the current milestone.
  const spelledMilestone = grouped
    ? scoped.slice(header).split('\n').slice(2).filter((l) => l.trim().startsWith('|'))
      .map((l) => splitTableRow(l.trim())[milestoneAt]?.trim() ?? '').find((s) => normalizeMilestoneToken(s) === want) ?? String(milestone)
    : '';
  const r = insertTableRow(scoped, (col) => (col === 'Milestone' && grouped ? spelledMilestone : cell[col]));
  if (!r.ok) return null;
  const lines = r.value.split('\n');
  const first = lines.findIndex((l) => l.trim().startsWith('|'));
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].trim().startsWith('|')) last++;
  let later = lines.findIndex((l, i) => {
    if (i < first + 2 || i >= last || !sameMilestone(l)) return false;
    // The Progress owner's cell grammar, so a `Phase 31:` or `Phase 3.1:` row is ordered like `31.` / `3.1.`.
    const rowId = progressRowPhaseId(l, { convention });
    return rowId !== null && phaseIdAfter(rowId, id);
  });
  if (later === -1 && grouped) {
    // No later phase of this milestone: the row follows the milestone's last row, when another milestone's rows come after it.
    const lastOwn = lines.reduce((at, l, i) => (i >= first + 2 && i < last && sameMilestone(l) ? i : at), -1);
    if (lastOwn !== -1 && lastOwn + 1 < last) later = lastOwn + 1;
  }
  // The new row takes the indentation of the row directly above its final position (the row before the first later
  // phase, else the row it follows at the end), padded or not, so an indented table stays one block.
  const indent = /^[ \t]*/.exec(lines[(later !== -1 ? later : last) - 1])?.[0] ?? '';
  const padded = padRowToAlignedTable(lines.slice(first, last), lines[last], indent);
  if (padded !== null) lines.splice(first, last - first + 1, ...padded.table, padded.row);
  else lines[last] = `${indent}${lines[last]}`;
  if (later !== -1) lines.splice(later, 0, ...lines.splice(last, 1));
  return lines.join('\n');
}

/** #6643: which digit-led custom ids (`2FA`) the Progress readers of this project read (`customPhaseIdTest`). */
function projectCustomIdTest(roadmap: string, ctx: ProjectContext): (id: string) => boolean {
  let phaseNaming: unknown = null;
  try { phaseNaming = loadConfig(ctx).phase_naming; } catch { /* unreadable config: declared ids only */ }
  return customPhaseIdTest(roadmap, phaseNaming);
}

/**
 * #6643: the milestone a phase of the current window belongs to (the readers' `getMilestoneInfo`), for the `Milestone`
 * cell of a new Progress row; null unless ROADMAP.md has that milestone's own section, so none is guessed.
 */
function currentMilestoneName(raw: string, ctx: ProjectContext): string | null {
  if (!currentMilestoneRawRanges(raw, ctx)) return null;
  return getMilestoneInfo(ctx).value?.version ?? null;
}

/** #6643: with no Progress section a writer takes the first phase table of `text`; one inside an HTML comment or a closed code fence is never written. */
function writesHiddenTable(text: string): boolean {
  // #7265: without a Progress section the writers are handed `text` whole, so their own choice is asked: beside an
  // example it binds only a table outside comments. Else the header is looked for on the view, not in an example.
  if (findProgressSection(text) !== null || phaseTableFor(text)?.around !== undefined) return false;
  return hiddenLineStarts(text).has(findPhaseTableHeader(blankFencedCode(text)));
}

function recordProgressTableEntry(raw: string, ctx: ProjectContext, id: string, description: string): { content: string; progress: ProgressWrite; order: ProgressWrite } {
  const untouched = { content: raw, progress: 'not updated' as ProgressWrite, order: 'not updated' as ProgressWrite };
  const archived = roadmapParserMod.maskArchivedDetails(raw, ctx);
  if (archived.ambiguous) return untouched;
  // #6643: another milestone's own table is never given the row.
  const target = roadmapParserMod.progressWriteRange(raw, archived, ctx, currentMilestoneName(raw, ctx));
  if (target === null) return untouched;
  const active = target ?? archived.activeRange;
  if (writesHiddenTable(archived.visible)) return untouched;
  const inserted = foldPhaseId(id);
  let wrote = false;
  // The new id is spelled the way the table that is written already spells its phases (`1` or `01`); without a header, as folded.
  const convention = resolvePhaseIdConvention(ctx);
  let spelled = inserted;
  const edited = editProgressTableSlice(archived.visible, (scoped: string) => {
    spelled = progressRowSpelling(scoped, id, convention);
    const cell: Record<string, string> = { Phase: `${spelled}. ${description}`, 'Plans Complete': '0/0', Status: 'Not started' };
    const written = insertProgressRowInOrder(scoped, id, cell, convention, currentMilestoneName(raw, ctx));
    if (written === null) return scoped;
    wrote = true;
    return written;
  }, active);
  if (!wrote) return untouched;
  let orderWrote = false;
  // `[^\n]*` keeps the match linear; the trailing whitespace (and a CR) is split off afterwards.
  const orderLine = /^([ \t]*Phases execute in numeric order:[ \t]*)(\d[^\n]*)$/m;
  const visible = editRoadmapProgress(edited, (section: string) => section.replace(orderLine, (line: string, lead: string, tail: string) => {
    const ids = tail.trimEnd();
    const tokens = ids.split(/[ \t]*→[ \t]*/);
    if (tokens.some((t) => !/^\d+(?:\.\d+)*$/.test(t)) || tokens.some((t) => foldPhaseId(t) === inserted)) return line;
    const at = tokens.findIndex((t) => phaseIdAfter(t, inserted));
    tokens.splice(at === -1 ? tokens.length : at, 0, spelled);
    orderWrote = true;
    return `${lead}${tokens.join(' → ')}${tail.slice(ids.length)}`;
  }), { active });
  const restored = archived.restore(visible);
  return restored === null ? untouched : { content: restored, progress: 'updated', order: orderWrote ? 'updated' : 'not updated' };
}

/**
 * #5221: give a tool-created phase a ROADMAP record, so ship's fail-closed gate can read it.
 * Writes `- [ ] **Phase N: desc**` after the active milestone's checklist (for an insert: after
 * phase `after`'s own entries, else before the first later entry); with no checklist, a `N. desc | Not started` progress-table row;
 * with neither, nothing. Entries inside an open <details> (shipped blocks) are not the checklist.
 * #6506: `phase add`, `add-batch` and `insert` (`withProgress`) also write the Progress table row and the execution-order
 * line beside a checklist entry, and report each outcome.
 */
function recordNewPhase(raw: string, ctx: ProjectContext, id: string | number, description: string, after?: string, label?: string, withProgress = false): { content: string; entry: 'checklist' | 'progress_table' | 'none'; progress_table?: ProgressWrite; execution_order?: ProgressWrite } {
  const recorded = recordNewPhaseEntry(raw, ctx, id, description, after, label);
  if (!withProgress) return recorded;
  if (recorded.entry === 'progress_table') return { ...recorded, progress_table: 'updated', execution_order: 'not updated' };
  if (recorded.entry === 'none' || label !== undefined) return { ...recorded, progress_table: 'not updated', execution_order: 'not updated' };
  const written = recordProgressTableEntry(recorded.content, ctx, String(id), description);
  return { ...recorded, content: written.content, progress_table: written.progress, execution_order: written.order };
}

function recordNewPhaseEntry(raw: string, ctx: ProjectContext, id: string | number, description: string, after?: string, label?: string): { content: string; entry: 'checklist' | 'progress_table' | 'none' } {
  const start = activeScopeStart(raw, ctx);
  // End at the active milestone's section so a later planned milestone's checklist is never the target.
  const end = currentMilestoneRawRanges(raw, ctx)?.primary.end;
  const scope = raw.slice(start, end !== undefined && end > start ? end : undefined);
  let custom = false;
  try { custom = loadConfig(ctx).phase_naming === 'custom'; } catch { /* unreadable config: numeric ids only */ }
  const entrySrc = checklistEntrySrc(resolvePhaseIdConvention(ctx), false, custom);
  const entryRe = new RegExp(`^[ \\t]*${entrySrc}[^\\r\\n]*`, 'gim');
  // #7265: found on the view (same offsets), so an entry in a fenced example is not the checklist.
  const visible = blankFencedCode(raw).slice(start, start + scope.length);
  const bullets = [...visible.matchAll(entryRe)].filter((m) => !insideOpenDetails(scope, m.index));
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  // A bracket writer records its entry in the bracket spelling it used for the heading (`[CK.02] 02`).
  const entry = `- [ ] **${label ?? `Phase ${id}`}: ${description}**`;
  // An id past CUSTOM_PHASE_ID_SRC's cap is written but not readable by analyze: report that, not 'checklist'.
  const kind = new RegExp(`^${entrySrc}`).test(entry) ? 'checklist' : 'none';
  if (after !== undefined) {
    const anchor = foldPhaseId(after);
    const own = bullets.filter((m) => foldPhaseId(m[1]) === anchor || foldPhaseId(m[1]).startsWith(`${anchor}.`)).at(-1);
    // Anchor phase has no entry: go before the first numerically later entry, so the checklist stays ordered.
    const later = own ? undefined : bullets.find((m) => phaseIdAfter(m[1], anchor));
    if (later) {
      const at = start + later.index;
      return { content: `${raw.slice(0, at)}${entry}${eol}${raw.slice(at)}`, entry: kind };
    }
    if (own) return { content: spliceAfter(raw, start + own.index + own[0].length, eol, entry), entry: kind };
  }
  const last = bullets.at(-1);
  if (last) return { content: spliceAfter(raw, start + last.index + last[0].length, eol, entry), entry: kind };
  let wrote = false;
  const archived = roadmapParserMod.maskArchivedDetails(raw, ctx);
  const edited = editProgressTableSlice(archived.visible, (scoped: string) => {
    if (findPhaseTableHeader(scoped) === -1) return scoped;
    const cell: Record<string, string> = { Phase: `${id}. ${description}`, 'Plans Complete': '0/0', Status: 'Not started' };
    const r = insertTableRow(scoped, (col) => cell[col]);
    if (!r.ok) return scoped;
    wrote = true;
    return r.value;
  }, archived.activeRange);
  const content = wrote && !archived.ambiguous ? archived.restore(edited) : null;
  return content !== null ? { content, entry: 'progress_table' } : { content: raw, entry: 'none' };
}

/**
 * #3163: compute the byte offset in `rawContent` where a new `### Phase N:`
 * entry should be inserted — at the end of the active phase list, scoped to the
 * CURRENT MILESTONE so the entry can never land before a trailing `---` in
 * shipped/history/backlog material (the file's last `---` on a long roadmap
 * sits deep in archive). When no current milestone can be resolved (no
 * STATE.md `milestone:` and no in-progress `🚧`/`🔄` marker), fall back to the
 * legacy whole-file lastIndexOf('\n---') so simple no-milestone roadmaps keep
 * their existing behavior.
 *
 * #4304: `phaseIdConvention` is threaded through to
 * `currentMilestoneRawRanges` so a version-less bracket milestone heading
 * (`## [CK.02] Current`) is still offset-scoped — omitting it here silently
 * degraded to the legacy-only search, which finds nothing for that heading
 * shape and falls back to whole-document insertion, landing `phase add` /
 * `add-batch` outside the active milestone. Optional and additive: every
 * pre-existing non-bracket caller passes nothing and compiles byte-identically.
 */
function phaseEntryInsertOffset(rawContent: string, ctx: ProjectContext, phaseIdConvention?: string | null): number {
  const ranges = currentMilestoneRawRanges(rawContent, ctx, phaseIdConvention);
  if (!ranges) {
    const legacy = rawContent.lastIndexOf('\n---');
    return legacy > 0 ? legacy : rawContent.length;
  }
  const window = rawContent.slice(ranges.primary.start, ranges.primary.end);
  const lastSeparator = window.lastIndexOf('\n---');
  return lastSeparator > 0 ? ranges.primary.start + lastSeparator : ranges.primary.end;
}

/**
 * #3262 (write-time milestone-scope guard): the phase-creation and
 * phase-insertion entry templates interpolate the caller's `description`
 * verbatim into `### Phase N: ${description}`. A description embedding a
 * level 1-3 heading that carries a milestone marker (version token,
 * ✅/📋/🚧/🔄, or the word "Milestone") would splice a heading that TERMINATES
 * the current milestone window (`computeMilestoneSectionEnd`) and silently
 * drops every later phase out of the derived milestone phase set. Reject
 * before any write or phase-directory creation — the fail-loud sibling of
 * the edit-phase workflow's depends_on gate. The predicate itself
 * (`findMilestoneScopeHeadingLines`) is fence-aware and Phase-heading-exempt,
 * so ordinary descriptions and the phase's own numbered heading never trip it.
 *
 * #612: the predicate is convention-SELECTED, because the terminator
 * vocabulary it mirrors is. On an opted-in bracket repo the ADR-canonical
 * `## [GSD.09] Hidden` carries none of the markers listed above and yet
 * terminates the window, so the blind call accepted the exact description the
 * guard exists to reject — measured at this CLI seam, two `phase add` calls,
 * the second phase silently outside the milestone phase set. Resolved through
 * the same tolerant shape the read path uses (`planningDir` throws on a
 * poisoned `GSD_PROJECT`/`GSD_WORKSTREAM` segment, and this guard runs BEFORE
 * `loadConfig` and the ROADMAP existence check — an unresolvable convention
 * must degrade to the pre-existing legacy vocabulary, never turn a rejection
 * into a crash).
 */
function assertDescriptionPreservesMilestoneScope(ctx: ProjectContext, description: string, command: string): void {
  let convention: string | null = null;
  try {
    convention = resolvePhaseIdConvention(ctx);
  } catch { /* unresolvable convention → treat as not-configured (base behaviour) */ }
  const offending = findMilestoneScopeHeadingLines(description, convention);
  if (offending.length === 0) return;
  const markerList = convention === 'bracket'
    ? `(a vN.N version token, a ✅/📋/🚧/🔄 marker, the word "Milestone", or — under the bracket convention — a "[CODE.NN] Name" milestone heading)`
    : `(a vN.N version token, a ✅/📋/🚧/🔄 marker, or the word "Milestone")`;
  error(
    `${command}: description contains a milestone-scoping heading line — writing it to ROADMAP.md would terminate ` +
      `the current milestone window and silently drop later phases out of the milestone scope. ` +
      `Offending line(s): ${offending.map((line) => JSON.stringify(line)).join(', ')}. ` +
      `Rewrite the line so it is not a level 1-3 "#" heading carrying a milestone marker ` +
      markerList + `.`
  );
}

type BracketWriteContext = {
  project: string;
  milestone: string;
};

/**
 * Resolve the write identity shared by add/insert/remove. Convention selection
 * happens at the caller and is the sole branch gate; project/milestone checks
 * here validate the identity after that branch has already been selected.
 */
function bracketWriteContext(ctx: ProjectContext, config: Record<string, unknown>): BracketWriteContext {
  const project = typeof config['project_code'] === 'string' ? config['project_code'].trim() : '';
  if (!project) {
    error('phase_id_convention is "bracket" but project_code is missing in .planning/config.json');
  }

  const milestoneInfo = getMilestoneInfo(ctx) as {
    value?: { version?: string } | null;
  };
  const version = milestoneInfo.value?.version ?? '';
  const milestone = milestoneToken(version);
  if (milestone === null) {
    error('phase_id_convention is "bracket" but the active milestone cannot be resolved');
  }

  return { project, milestone: milestone! };
}

function bracketPhaseId(
  context: BracketWriteContext,
  phase: unknown,
  subphase?: unknown,
): { project: string; milestone: string; phase: string; subphase?: string } {
  const phaseTok = phaseToken(phase);
  if (phaseTok === null) {
    error(`phase ${String(phase)} cannot be rendered by the bracket convention`);
  }
  const id: { project: string; milestone: string; phase: string; subphase?: string } = {
    project: context.project,
    milestone: context.milestone,
    phase: phaseTok!,
  };
  if (subphase !== undefined) {
    const subphaseTok = phaseToken(subphase);
    if (subphaseTok === null) {
      error(`phase ${String(phase)} subphase ${JSON.stringify(subphase)} cannot be rendered by the bracket convention`);
    }
    id.subphase = subphaseTok!;
  }
  return id;
}

/** The owner-rendered bare token used by plan/summary artifact filenames. */
function bracketArtifactToken(id: { project: string; milestone: string; phase: string; subphase?: string }): string {
  return renderPhaseId(id).split('] ')[1];
}

/** The directory-name prefix `toDir` emits for this identity, ahead of the slug. */
function bracketDirPrefix(id: { project: string; milestone: string; phase: string; subphase?: string }): string {
  const probeSlug = 'phase-slug-probe';
  return toDir(id, probeSlug).slice(0, -probeSlug.length);
}

function bracketDirSlug(
  dirName: string,
  id: { project: string; milestone: string; phase: string; subphase?: string },
): string | null {
  const prefix = bracketDirPrefix(id);
  return dirName.startsWith(prefix) ? dirName.slice(prefix.length) : null;
}

function bracketIdsInContext(
  phasesDir: string,
  context: BracketWriteContext,
): Array<{ dir: string; id: { project: string; milestone: string; phase: string; subphase?: string }; slug: string }> {
  return bracketIdsAmong(readSubdirectories(phasesDir, true), context);
}

/** The names among `names` that are canonical bracket ids of the context's milestone. */
function bracketIdsAmong(
  names: string[],
  context: BracketWriteContext,
): Array<{ dir: string; id: { project: string; milestone: string; phase: string; subphase?: string }; slug: string }> {
  const found: Array<{ dir: string; id: { project: string; milestone: string; phase: string; subphase?: string }; slug: string }> = [];
  for (const dir of names) {
    try {
      const id = parsePhaseId(dir) as { project: string; milestone: string; phase: string; subphase?: string };
      if (id.project !== context.project || id.milestone !== context.milestone) continue;
      const slug = bracketDirSlug(dir, id);
      if (slug) found.push({ dir, id, slug });
    } catch {
      // A bracket writer shares the directory with migration-window legacy
      // names. Names outside the canonical bracket grammar do not allocate an
      // identity in this branch.
    }
  }
  return found;
}

/**
 * Return the top-level phase number when the active bracket reader resolves
 * this one directory. The reader prefers an exact project+milestone bracket
 * identity, falls back to migration-window legacy spellings, and excludes a
 * qualified directory owned by another milestone. Allocation must reserve
 * that same universe or a newly emitted bracket directory can shadow work the
 * reader resolved immediately before the write.
 */
function readerResolvableBracketDirectoryPhaseNumber(
  dir: string,
  context: BracketWriteContext,
): number | null {
  const phaseKey = phaseKeyFromDir(dir, 'bracket');
  if (!/^\d+$/.test(phaseKey)) return null;
  const phase = Number(phaseKey);
  if (!Number.isSafeInteger(phase) || isSentinelPhaseId(phase)) return null;
  const { matches } = matchPhaseDirs([dir], phaseKey, 'bracket', context);
  return matches.includes(dir) ? phase : null;
}

function addBracketRoadmapPhaseNumbers(content: string, used: Set<number>, context?: BracketWriteContext): void {
  for (const token of scanMilestonePhaseIds(content, 'bracket')) {
    const leading = String(token).split('.')[0];
    if (/^\d+$/.test(leading)) used.add(Number(leading));
  }
  // #5528: a phase declared only as a checklist bullet (`- [ ] **[GSD.02] 05: x**`, with or without a
  // checkbox, letter-suffixed or word-first) is invisible to the heading scan above but still owns its
  // number. The bracket declaration scans see it; an id of another milestone only over-counts.
  if (!context) return;
  const active = `${context.project}.${context.milestone}`.toUpperCase();
  for (const { regex, idGroup, numGroup } of buildPhaseDeclarationScans('bracket')) {
    if (idGroup === null) continue;
    let hit: RegExpExecArray | null;
    while ((hit = regex.exec(content)) !== null) {
      const num = parseInt(hit[numGroup], 10);
      if (!Number.isSafeInteger(num) || isSentinelPhaseId(num)) continue;
      // A legacy `- [x] Phase 5: x` bullet (migration window) carries no bracket id: it still owns its number.
      if (!hit[idGroup] || hit[idGroup].toUpperCase() === active) used.add(num);
    }
  }
}

function collectBracketPhaseNumbers(
  roadmapContent: string,
  phasesDir: string,
  context: BracketWriteContext,
): Set<number> {
  const used = new Set<number>();
  addBracketRoadmapPhaseNumbers(roadmapContent, used, context);
  for (const dir of readSubdirectories(phasesDir, true)) {
    const phase = readerResolvableBracketDirectoryPhaseNumber(dir, context);
    if (phase !== null) used.add(phase);
  }
  used.delete(0);
  used.delete(999);
  return used;
}

/**
 * #3849 — widen "used phase numbers" beyond this checkout. Every sibling git
 * worktree carries its own `.planning/` on its own branch, so a phase minted
 * there is invisible to the cwd-scoped sources (headers, bullets, on-disk
 * dirs). Legacy identities scan each sibling's phase-directory names and whole
 * ROADMAP because their phase number has no milestone qualifier. Bracket ids
 * reserve the same reader-resolvable union used locally: exact identities for
 * the active project+milestone, migration-window legacy directory spellings,
 * and accepted ROADMAP spellings when the sibling is on that same bracket
 * identity. Each writer creates its directory in the same planning lock as its
 * ROADMAP entry.
 *
 * #4225 — the horizon must track the ALLOCATION scope. When the allocation is
 * workstream-scoped (`--ws`/`GSD_WORKSTREAM`, resolved into the env before
 * dispatch), the sibling's copy of the SAME workstream is what carries that
 * scope's independent numbering; the sibling's ROOT roadmap and phases/
 * belong to a different numbering universe (docs/FEATURES.md §51 REQ-WS-01 —
 * workstream state is isolated in `.planning/workstreams/{name}/`) and must
 * not contribute. `planningDir(wt, ws)` reuses the canonical resolver, so the
 * sibling scope matches the local scope's own resolution (env workstream plus
 * env project segment) by construction; `ws === null` (no workstream active)
 * keeps the #3849 root-scope horizon byte-for-byte.
 *
 * Widen, never refuse: a missing `.planning/`, an unreadable sibling, a
 * non-git cwd, or an unavailable git binary each leave `used` untouched —
 * allocation then behaves exactly as it did before this horizon existed.
 * A sibling that simply lacks the active workstream's directory is the same
 * fail-open case: it contributes nothing. Sentinels reuse the canonical
 * `isSentinelPhaseId` (`isSentinelPhaseDir` for bracket dirs); the dir pattern is the same one the
 * on-disk scan uses, so decimal sub-phases (`411.1-foo`, `GSD.02-05.1-foo`) are correctly not integers.
 */
function collectSiblingWorktreePhaseNums(
  ctx: ProjectContext,
  used: Set<number>,
  bracketContext?: BracketWriteContext,
): void {
  const cwd = ctx.projectRoot;
  let porcelain: string;
  try {
    porcelain = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd,
      env: scrubGitLocationEnv(process.env),
      encoding: 'utf-8',
      // Same subprocess band as the other git call sites (smart-entry, check-command-router):
      // inside the 5-30s git window, hidden console window on Windows, bounded buffer.
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    }); // allow-index-refresh: lists worktrees from .git metadata, never opens the index
  } catch {
    return; // not a git repo / git unavailable — unchanged behavior
  }
  // #4225: the env workstream, read once with planningDir's own discriminator
  // (`?? null` = deliberately no workstream — never re-derived per sibling).
  // A poisoned value would already have thrown at the local `planningDir(cwd)`
  // call every allocator makes before reaching this horizon; the per-sibling
  // try/catch below still keeps any resolution failure fail-open.
  const ws = process.env['GSD_WORKSTREAM'] ?? null;
  const siblingPlanningDir = (wt: string): string => planningWorkspace.planningDirFrom(wt, ws);
  for (const line of porcelain.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    if (!wt || path.resolve(wt) === path.resolve(cwd)) continue;
    try {
      collectPhaseDirNums(path.join(siblingPlanningDir(wt), 'phases'), used, bracketContext);
    } catch {
      /* worktree has no .planning (or no copy of this scope) — normal, contributes nothing */
    }
    try {
      const content = fs.readFileSync(path.join(siblingPlanningDir(wt), 'ROADMAP.md'), 'utf-8');
      if (bracketContext) {
        // Resolved without `bracketWriteContext`, whose `error()` writes to
        // stderr before throwing: a sibling with no project code or no
        // resolvable milestone simply contributes nothing.
        const siblingCtx = resolveProjectContext(wt, { explicit: wt });
        const siblingProject = loadConfig(siblingCtx)['project_code'];
        const siblingVersion = (getMilestoneInfo(siblingCtx) as { value?: { version?: string } | null }).value?.version ?? '';
        if (
          typeof siblingProject === 'string'
          && siblingProject.trim() === bracketContext.project
          && milestoneToken(siblingVersion) === bracketContext.milestone
        ) {
          addBracketRoadmapPhaseNumbers(extractCurrentMilestone(content, resolveProjectContext(wt, { explicit: wt })), used, bracketContext);
        }
        continue;
      }
      // Headers only for non-bracket repos, as before #5528 (#3849).
      for (const num of roadmapDeclaredPhaseNums(content, false)) used.add(num);
    } catch {
      /* no roadmap in that worktree (or scope) — normal, contributes nothing */
    }
  }
}

/** The highest used number (a loop, not `Math.max(...set)`, which overflows the argument limit on a large set). */
function maxPhaseNum(used: Iterable<number>): number {
  let max = 0;
  for (const n of used) if (n > max) max = n;
  return max;
}

/** The number after `max`, stepping past the backlog sentinel (999) so allocation never lands on one. */
function nextPhaseNum(max: number): number {
  let n = max + 1;
  while (isSentinelPhaseId(n)) n += 1;
  return n;
}

/** Phase numbers already taken: the current milestone's text, phase directories, sibling worktrees (#1229, #3849, #5528). */
function collectUsedPhaseNums(ctx: ProjectContext, content: string): Set<number> {
  const used = new Set(roadmapDeclaredPhaseNums(content));
  collectPhaseDirNums(path.join(planningDir(ctx), 'phases'), used);
  collectSiblingWorktreePhaseNums(ctx, used);
  return used;
}

/**
 * #4304: `toDir` throws a raw `Error` for a description whose
 * slug sanitizes to empty (e.g. a description that transliterates to
 * nothing) or is all-digit. An uncaught throw from inside a mutation loop
 * is worse than a refusal — it can leave earlier iterations' directories
 * already created with no clean error surface. This wraps that one call so
 * every bracket phase-directory allocation refuses through `error(...)`
 * (clean stderr message, controlled exit) instead of crashing.
 */
function bracketDirNameOrRefuse(
  id: { project: string; milestone: string; phase: string; subphase?: string },
  slug: string,
  description: string,
): string {
  try {
    return toDir(id, slug);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return error(`Cannot create a phase directory for "${description}": ${msg}`);
  }
}

/**
 * #4304: fail closed before a bracket writer creates or renames into a phase
 * directory. Allocation intentionally ignores symlink entries, so the exact
 * destination must be checked with lstat (including dangling links) before a
 * recursive mkdir or child write can follow it. The canonical containment
 * predicate then resolves the existing path, or its nearest existing parent,
 * so a destination reached through a symlinked ancestor cannot escape the
 * planning phases directory either. A pre-pass supplies simulated occupancy
 * after deletion and earlier renames; the rename loop checks the live disk.
 */
function assertPhaseDirectoryDestinationSafe(
  phasesDir: string,
  dirName: string,
  operation: 'create' | 'renumber into',
  occupiedNames?: ReadonlySet<string>,
  refuse: (message: string) => never = error,
): void {
  const destination = path.join(phasesDir, dirName);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(destination);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      refuse(`Cannot ${operation} phase directory "${dirName}": unable to inspect the destination (${code ?? 'unknown error'})`);
    }
  }
  if (stat?.isSymbolicLink()) {
    refuse(`Cannot ${operation} phase directory "${dirName}": the destination is a symbolic link`);
  }
  const destinationOccupied = occupiedNames
    ? occupiedNames.has(dirName) || (stat !== null && !stat.isDirectory())
    : stat !== null;
  if (operation === 'renumber into' && destinationOccupied) {
    refuse(`Cannot ${operation} phase directory "${dirName}": the destination already exists`);
  }
  if (tryWithinRoot(destination, phasesDir, PathAcceptance.AbsoluteInsideRoot) === null) {
    refuse(`Cannot ${operation} phase directory "${dirName}": the destination resolves outside the planning phases directory`);
  }
}

/**
 * #4304: the bracket writers mint every identity from the milestone's own
 * numbering. A caller-supplied `--id` or `phase_naming: "custom"` has no
 * bracket write semantics yet: #5067 owns their precedence (a supplied id is
 * validated against the resolved convention, "custom" keeps bypassing
 * generation). Until it lands, refuse before any write rather than discard
 * the id or override the naming mode.
 */
function assertBracketGeneratedIdentity(
  command: string,
  config: Record<string, unknown>,
  customId?: string | null,
): void {
  if (customId) {
    error(
      `${command}: --id ${JSON.stringify(customId)} is not supported under phase_id_convention "bracket"; ` +
        'bracket phase identities are generated from the active milestone. ' +
        'Custom id precedence under the bracket convention lands with #5067.',
    );
  }
  if (config['phase_naming'] === 'custom') {
    error(
      `${command}: phase_naming "custom" is not supported under phase_id_convention "bracket"; ` +
        'bracket phase identities are generated from the active milestone. ' +
        'Custom naming precedence under the bracket convention lands with #5067.',
    );
  }
}

/**
 * #5726: the current-milestone window for a verb that WRITES to the ROADMAP.
 * When STATE.md names a milestone that has no heading in a ROADMAP carrying
 * versioned milestones, the window owner falls back to the whole unshipped
 * roadmap (scope UNSCOPED, `unresolvedMilestone` set), and number allocation,
 * the `Depends on` line and the insert target would run over every milestone.
 * ADR-3180: that is a non-answer, refused where it is destructive. Refuses
 * before any write, naming the milestone; every other scope (a real heading,
 * a free-form legacy ROADMAP, no milestone field) returns the window unchanged.
 * Read-only readers keep calling `extractCurrentMilestone` and keep degrading.
 */
function currentMilestoneWindowOrRefuse(rawContent: string, ctx: ProjectContext, command: string): string {
  const { value, unresolvedMilestone, shippedMilestone } = extractCurrentMilestoneScoped(rawContent, ctx);
  if (shippedMilestone) {
    error(
      `${command}: STATE.md names milestone ${echoStateMilestone(shippedMilestone)}, which ROADMAP.md marks as already shipped, `
        + 'so the current milestone window is a closed one. Refusing to number the phase or link its dependencies '
        + 'against a shipped milestone. Start the next milestone (or correct the milestone field in STATE.md), then retry. '
        + 'If the heading is not shipped and its title merely contains a status word (such as "Failed Payment Recovery"), '
        + 'rename the milestone, or add an active marker to the heading, for example \u{1f6a7} or "(in progress)".',
    );
  }
  if (unresolvedMilestone) {
    error(
      `${command}: STATE.md names milestone ${echoStateMilestone(unresolvedMilestone)}, but ROADMAP.md has no milestone heading for it, `
        + 'so the current milestone window cannot be resolved. Refusing to use the whole roadmap, which would number '
        + 'the phase and link its dependencies against other milestones. Add the milestone heading to ROADMAP.md '
        + 'or correct the milestone field in STATE.md, then retry.',
    );
  }
  return value;
}

/**
 * #4304: refuse a bracket `phase add` / `add-batch` whose located milestone
 * window is a decoy. A non-milestone heading carrying the active version
 * token ahead of the real milestone heading (`## Goals for v2.0` before
 * `## [CK.02] v2.0 Current`) is where the read side locates the window, so
 * the new entry would land in the decoy section, outside every reader's view
 * of the milestone. The window is accepted when its own heading carries the
 * active bracket qualifier; otherwise a live (unfenced, not historical)
 * milestone heading elsewhere that carries both the active qualifier and the
 * active version token is the real one, and the writer refuses before any
 * write, naming both lines. Read-side window selection is unchanged.
 */
function assertBracketAddWindowLocated(
  rawContent: string,
  ctx: ProjectContext,
  context: BracketWriteContext,
  command: string,
): void {
  const ranges = currentMilestoneRawRanges(rawContent, ctx, 'bracket');
  if (!ranges) return;
  const lineAt = (offset: number): string => {
    const end = rawContent.indexOf('\n', offset);
    return rawContent.slice(offset, end === -1 ? rawContent.length : end).replace(/\r$/, '');
  };
  const qualifierRe = new RegExp(
    `^\\[${escapeRegex(context.project)}\\.${escapeRegex(context.milestone)}\\]`,
    'i',
  );
  const windowHeading = lineAt(ranges.primary.start);
  if (qualifierRe.test(windowHeading.replace(/^#+[ \t]*/, ''))) return;

  const version = String((getMilestoneInfo(ctx) as { value?: { version?: string } | null }).value?.version ?? '');
  if (!version) return;
  const versionRe = new RegExp(`(?<![\\w.])v?${escapeRegex(version.replace(/^v/i, ''))}(?![\\w.-])`, 'i');
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(rawContent);
  const insideWindow = (offset: number): boolean =>
    (offset >= ranges.primary.start && offset < ranges.primary.end)
    || Boolean(ranges.details && offset >= ranges.details.start && offset < ranges.details.end);
  const realHeading = tokenizeHeadings(rawContent).find((heading) =>
    !insideWindow(heading.offset)
    && !historicalLineStarts.has(heading.offset)
    && rawContent[heading.offset] === '#'
    && isRecognizedMilestoneHeading(heading.text, heading.level)
    && qualifierRe.test(heading.text.trim())
    && versionRe.test(heading.text));
  if (!realHeading) return;
  const lineNumber = (offset: number): number => rawContent.slice(0, offset).split('\n').length;
  error(
    `${command}: the active milestone window was located at ROADMAP.md line ${lineNumber(ranges.primary.start)} `
      + `(${JSON.stringify(windowHeading.trim())}), but the milestone heading for ${renderMilestoneId(context)} `
      + `${version} is at line ${lineNumber(realHeading.offset)} (${JSON.stringify(lineAt(realHeading.offset).trim())}). `
      + 'Writing the new phase there would place it outside the milestone. Rename or remove the earlier heading '
      + 'so it no longer carries the active version token, then retry.',
  );
}

function cmdPhaseAdd(ctx: ProjectContext, description: string, raw: boolean, customId?: string): void {
  requireProjectContext(ctx, 'cmdPhaseAdd');
  const cwd = ctx.projectRoot;
  if (!description) {
    error('description required for phase add');
  }
  assertDescriptionPreservesMilestoneScope(ctx, description, 'phase add');

  const convention = resolvePhaseIdConvention(ctx);
  // The naming projection reads config silently, so a corrupt project config is
  // reported as `config_parse_failed` before the loader's own diagnostics run.
  const naming = phaseDirectoryOptions(ctx, undefined, '');
  if (customId != null && convention !== 'bracket') {
    const usage = phaseLocatorMod.customPhaseNamingUsage(ctx, naming);
    if (usage) error(usage, naming.configError ? ERROR_REASON.CONFIG_PARSE_FAILED : ERROR_REASON.PHASE_NAMING_NOT_CUSTOM);
  }
  const config = loadConfig(ctx);
  const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
  if (!fs.existsSync(roadmapPath)) {
    error('ROADMAP.md not found');
  }

  const slug = generateSlugInternal(description) || '';
  if (convention === 'bracket') assertBracketGeneratedIdentity('phase add', config, customId);
  const bracketContext = convention === 'bracket' ? bracketWriteContext(ctx, config) : null;

  const { newPhaseId, dirName, roadmapEntry, progressTable, executionOrder } = withPlanningLock(ctx, () => {
    const rawContent = fs.readFileSync(roadmapPath, 'utf-8');
    const content = currentMilestoneWindowOrRefuse(rawContent, ctx, 'phase add');
    if (bracketContext) assertBracketAddWindowLocated(rawContent, ctx, bracketContext, 'phase add');

    let _newPhaseId: number | string;

    let _dirName = '';
    if (bracketContext) {
      const phasesOnDisk = path.join(planningDir(ctx), 'phases');
      const usedPhaseNums = collectBracketPhaseNumbers(content, phasesOnDisk, bracketContext);
      collectSiblingWorktreePhaseNums(ctx, usedPhaseNums, bracketContext);
      _newPhaseId = nextPhaseNum(maxPhaseNum(usedPhaseNums));
      _dirName = bracketDirNameOrRefuse(bracketPhaseId(bracketContext, _newPhaseId), slug, description);
    } else if (naming.phaseNaming === 'custom') {
      _newPhaseId = customId || slug.toUpperCase();
      if (!_newPhaseId) error('--id required when phase_naming is "custom"');
    } else {
      // Collect all phase numbers visible in the current-milestone content. Three sources are
      // scanned so a phase in ANY representation (section header, roadmap bullet, or on-disk
      // directory) is counted: a bullet-only Phase N must not collide with a fresh one (#1229),
      // and under the bracket convention `[CODE.MM] NN` forms count in all three (#5528).
      // Header/bullet scans are #1729 pre-colon-tag tolerant and #3185 sentinel-filtered.
      const usedPhaseNums = collectUsedPhaseNums(ctx, content);
      _newPhaseId = nextPhaseNum(maxPhaseNum(usedPhaseNums));
    }

    if (bracketContext) {
      const dirPath = path.join(planningDir(ctx), 'phases', _dirName);
      assertPhaseDirectoryDestinationSafe(path.dirname(dirPath), _dirName, 'create');
      platformEnsureDir(dirPath);
      platformWriteSync(path.join(dirPath, '.gitkeep'), '');
    } else {
      [{dirName: _dirName}] = phaseLocatorMod.createPhaseDirectories(ctx, [{
        id: String(_newPhaseId), slug,
        directoryId: typeof _newPhaseId === 'number' ? String(_newPhaseId).padStart(2, '0') : _newPhaseId,
      }], {...naming, roadmap: content});
    }

    let phaseEntry: string;
    if (bracketContext && typeof _newPhaseId === 'number') {
      const id = bracketPhaseId(bracketContext, _newPhaseId);
      const display = renderPhaseId(id);
      const declared = new Set<number>();
      addBracketRoadmapPhaseNumbers(content, declared);
      const dependsOn = dependsOnLine(_newPhaseId, [...declared],
        (phase) => renderPhaseId(bracketPhaseId(bracketContext, phase)));
      phaseEntry =
        `\n### ${display}: ${description}\n\n**Goal:** [To be planned]\n**Requirements**: TBD${dependsOn}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run ${formatGsdSlash('plan-phase', resolveRuntime(cwd)) as string} ${id.phase} to break down)\n`;
    } else {
      const dependsOn =
        naming.phaseNaming === 'custom' ? '' : dependsOnFor(_newPhaseId, rawContent);
      phaseEntry =
        `\n### Phase ${_newPhaseId}: ${description}\n\n**Goal:** [To be planned]\n**Requirements**: TBD${dependsOn}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run ${formatGsdSlash('plan-phase', resolveRuntime(cwd)) as string} ${_newPhaseId} to break down)\n`;
    }

    const insertAt = phaseEntryInsertOffset(rawContent, ctx, convention);
    const recorded = recordNewPhase(spliceRoadmapBlock(rawContent, insertAt, phaseEntry), ctx, _newPhaseId, description, undefined,
      bracketContext && typeof _newPhaseId === 'number' ? renderPhaseId(bracketPhaseId(bracketContext, _newPhaseId)) : undefined, true);

    platformWriteSync(roadmapPath, recorded.content, { verbatim: true });
    return { newPhaseId: _newPhaseId, dirName: _dirName, roadmapEntry: recorded.entry, progressTable: recorded.progress_table, executionOrder: recorded.execution_order };
  });

  const titleWarning = describeGoalShapedTitle(description);

  const result: Record<string, unknown> = {
    phase_number: typeof newPhaseId === 'number' ? newPhaseId : String(newPhaseId),
    padded:
      typeof newPhaseId === 'number' ? String(newPhaseId).padStart(2, '0') : String(newPhaseId),
    name: description,
    slug,
    directory: toPosixPath(
      path.join(path.relative(cwd, planningDir(ctx)), 'phases', dirName),
    ),
    naming_mode: naming.phaseNaming,
    roadmap_entry: roadmapEntry,
    // #6506: whether the Progress table row and execution-order line were written beside the checklist entry.
    ...(progressTable ? { progress_table: progressTable, execution_order: executionOrder } : {}),
  };
  if (titleWarning) result['warning'] = titleWarning;

  output(result, raw, result['padded']);
  // #3227 (design doc §40 row 26 / "Not-corruption" rule): every
  // `publishStateContract` call site in this file is audited so a refreshed
  // state.json `updated_at` always means something on disk actually moved —
  // a stale-but-refreshed timestamp is worse than no refresh, because it
  // reads as fresh to a downstream watcher. This site is unconditional
  // because every reachable path either exits via `error()` (process.exit,
  // never reaches here) or falls through to the unconditional
  // `platformEnsureDir`/`platformWriteSync` pair above that always creates
  // the phase directory and rewrites ROADMAP.md — there is no code path that
  // reaches this line without having just written to disk. Best-effort —
  // cannot throw, cannot change this command's exit code or output.
  publishStateContract(ctx);
}

/**
 * #5186: `--id` is the single add's custom-phase flag, so in a batch it is a mistyped command,
 * not a title. Refused by the naming policy before anything is written; a bracket project takes
 * no custom id, so this returns and the flag is judged like any other.
 */
function refusePhaseAddBatchId(ctx: ProjectContext): void {
  requireProjectContext(ctx, 'refusePhaseAddBatchId');
  if (resolvePhaseIdConvention(ctx) === 'bracket') return;
  const naming = phaseDirectoryOptions(ctx, undefined, '');
  error(phaseLocatorMod.customPhaseNamingUsage(ctx, naming) ?? '--id is not supported by phase add-batch', naming.phaseNaming === 'custom' ? ERROR_REASON.USAGE : naming.configError ? ERROR_REASON.CONFIG_PARSE_FAILED : ERROR_REASON.PHASE_NAMING_NOT_CUSTOM);
}

function cmdPhaseAddBatch(ctx: ProjectContext, descriptions: string[], raw: boolean): void {
  requireProjectContext(ctx, 'cmdPhaseAddBatch');
  const cwd = ctx.projectRoot;
  if (!Array.isArray(descriptions) || descriptions.length === 0) {
    error('descriptions array required for phase add-batch');
  }
  // #3262: validate every description BEFORE the lock — the batch is
  // all-or-nothing, so one offending description must reject the whole batch
  // with no ROADMAP write and no phase directories created.
  for (const description of descriptions) {
    assertDescriptionPreservesMilestoneScope(ctx, description, 'phase add-batch');
  }
  const config = loadConfig(ctx);
  const convention = resolvePhaseIdConvention(ctx);
  const naming = phaseDirectoryOptions(ctx, undefined, '');
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6088: a check on the description values, not a flag read from argv
  if (descriptions.includes('--id')) refusePhaseAddBatchId(ctx);
  const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
  if (!fs.existsSync(roadmapPath)) {
    error('ROADMAP.md not found');
  }
  if (convention === 'bracket') assertBracketGeneratedIdentity('phase add-batch', config);
  const bracketContext = convention === 'bracket' ? bracketWriteContext(ctx, config) : null;

  const results = withPlanningLock(ctx, () => {
    let rawContent = fs.readFileSync(roadmapPath, 'utf-8');
    const content = currentMilestoneWindowOrRefuse(rawContent, ctx, 'phase add-batch');
    if (bracketContext) assertBracketAddWindowLocated(rawContent, ctx, bracketContext, 'phase add-batch');
    let maxPhase = 0;
    if (bracketContext) {
      const used = collectBracketPhaseNumbers(
        content,
        path.join(planningDir(ctx), 'phases'),
        bracketContext,
      );
      collectSiblingWorktreePhaseNums(ctx, used, bracketContext);
      maxPhase = maxPhaseNum(used);
    } else if (naming.phaseNaming !== 'custom') {
      // Same three cwd-scoped sources as cmdPhaseAdd (#1229, #5528): headers, roadmap bullets,
      // on-disk dirs, then sibling worktrees (#3849) — same max+1, wider horizon.
      maxPhase = maxPhaseNum(collectUsedPhaseNums(ctx, content));
    }
    // #4304: compute and validate every item's slug/dirName
    // BEFORE the first `platformEnsureDir` — a bracket `toDir` failure
    // (e.g. a description that sanitizes to an empty slug) must refuse the
    // whole batch with zero directories created, not throw mid-loop after
    // earlier items already created theirs. This first pass touches no
    // disk.
    const validated: {
      description: string;
      slug: string;
      newPhaseId: number | string;
      dirName: string;
    }[] = [];
    for (const description of descriptions) {
      const slug = generateSlugInternal(description) || '';
      let newPhaseId: number | string;
      let dirName: string;
      if (bracketContext) {
        maxPhase = nextPhaseNum(maxPhase);
        newPhaseId = maxPhase;
        dirName = bracketDirNameOrRefuse(bracketPhaseId(bracketContext, newPhaseId), slug, description);
      } else if (naming.phaseNaming === 'custom') {
        newPhaseId = slug.toUpperCase();
        dirName = '';
      } else {
        maxPhase = nextPhaseNum(maxPhase);
        newPhaseId = maxPhase;
        dirName = '';
      }
      validated.push({ description, slug, newPhaseId, dirName });
    }

    // Batch creation is all-or-nothing: validate every bracket destination
    // before the first directory or ROADMAP byte is written.
    if (bracketContext) {
      const phasesDir = path.join(planningDir(ctx), 'phases');
      for (const { dirName } of validated) {
        assertPhaseDirectoryDestinationSafe(phasesDir, dirName, 'create');
      }
    }

    if (!bracketContext) {
      // One preflight over the whole batch (identity collisions, occupied
      // targets, containment) before the first directory is created.
      const prepared = phaseLocatorMod.createPhaseDirectories(ctx, validated.map(item => ({
        id: String(item.newPhaseId), slug: item.slug,
        directoryId: typeof item.newPhaseId === 'number' ? String(item.newPhaseId).padStart(2, '0') : item.newPhaseId,
      })), {...naming, roadmap: content});
      prepared.forEach((entry, index) => { validated[index].dirName = entry.dirName; });
    }

    const added: Record<string, unknown>[] = [];
    for (const { description, slug, newPhaseId, dirName } of validated) {
      if (bracketContext) {
        const dirPath = path.join(planningDir(ctx), 'phases', dirName);
        platformEnsureDir(dirPath);
        platformWriteSync(path.join(dirPath, '.gitkeep'), '');
      }
      let phaseEntry: string;
      if (bracketContext && typeof newPhaseId === 'number') {
        const id = bracketPhaseId(bracketContext, newPhaseId);
        const declared = new Set<number>();
        // rawContent includes earlier batch items, which become prerequisites.
        addBracketRoadmapPhaseNumbers(extractCurrentMilestone(rawContent, ctx), declared);
        const dependsOn = dependsOnLine(newPhaseId, [...declared],
          (phase) => renderPhaseId(bracketPhaseId(bracketContext, phase)));
        phaseEntry =
          `\n### ${renderPhaseId(id)}: ${description}\n\n**Goal:** [To be planned]\n**Requirements**: TBD${dependsOn}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run ${formatGsdSlash('plan-phase', resolveRuntime(cwd)) as string} ${id.phase} to break down)\n`;
      } else {
        const dependsOn =
          naming.phaseNaming === 'custom' ? '' : dependsOnFor(newPhaseId, rawContent);
        phaseEntry =
          `\n### Phase ${newPhaseId}: ${description}\n\n**Goal:** [To be planned]\n**Requirements**: TBD${dependsOn}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run ${formatGsdSlash('plan-phase', resolveRuntime(cwd)) as string} ${newPhaseId} to break down)\n`;
      }
      const insertAt = phaseEntryInsertOffset(rawContent, ctx, convention);
      const recorded = recordNewPhase(spliceRoadmapBlock(rawContent, insertAt, phaseEntry), ctx, newPhaseId, description, undefined,
        bracketContext && typeof newPhaseId === 'number' ? renderPhaseId(bracketPhaseId(bracketContext, newPhaseId)) : undefined, true);
      rawContent = recorded.content;
      added.push({
        roadmap_entry: recorded.entry,
        ...(recorded.progress_table ? { progress_table: recorded.progress_table, execution_order: recorded.execution_order } : {}),
        phase_number: typeof newPhaseId === 'number' ? newPhaseId : String(newPhaseId),
        padded:
          typeof newPhaseId === 'number' ? String(newPhaseId).padStart(2, '0') : String(newPhaseId),
        name: description,
        slug,
        directory: toPosixPath(
          path.join(path.relative(cwd, planningDir(ctx)), 'phases', dirName),
        ),
        naming_mode: naming.phaseNaming,
      });
    }
    platformWriteSync(roadmapPath, rawContent, { verbatim: true });
    return added;
  });
  output({ phases: results, count: results.length }, raw);
  // #3227: unconditional here because `platformWriteSync(roadmapPath, rawContent)`
  // above always rewrites ROADMAP.md for every description in the batch before
  // this line is reached; the only refusal path is the `error('ROADMAP.md not
  // found')` above, which terminates the process and never reaches here.
  publishStateContract(ctx);
}

// #4569: scans all three representations of an existing decimal sub-phase
// under `base` — on-disk `phases/` directories, `### Phase BASE.N:` headings,
// and `- [ ] Phase BASE.N:` roadmap SUMMARY CHECKLIST bullets. A bullet-only
// roadmap with no heading yet and no on-disk directory yet must still be
// seen, or an allocator can silently reallocate an already-used decimal
// number. Shared by `cmdPhaseInsert`'s normalized-base scan and its
// sibling-allocation parent-base scan so the two never drift apart.
function scanExistingDecimalPhaseNumbers(phasesDir: string, rawContent: string, base: string): Set<number> {
  const decimalSet = new Set<number>();

  // #2245 audit: existsSync-guarded, mirroring cmdPhaseNextDecimal's identical
  // scan above — a missing phasesDir (no decimal sub-phases yet) is the
  // expected, silent case (empty decimalSet). A readdirSync failure once the
  // dir is confirmed to EXIST is a genuine anomaly; swallowing it used to let
  // `phase insert` proceed with an incomplete decimalSet and risk writing a
  // decimal phase number that collides with an existing on-disk directory
  // the scan simply never saw — surfaced loud instead, like the sibling.
  //
  // #4634 (lint-phase-enumeration-drift): routed through the canonical
  // PHYSICAL-set owner (`listAllPhaseDirs`, phase-locator.cts) instead of a
  // hand-rolled `readdirSync`. This scan — like its sibling `cmdPhaseNextDecimal`
  // and its caller `cmdPhaseInsert` (both exempted in the drift guard for the
  // same reason) — must see EVERY on-disk decimal sub-phase directory
  // regardless of the current milestone window, so `listMilestonePhaseDirs`
  // (windowed) is the wrong owner here; `includeSentinels: true` preserves this
  // function's pre-existing behavior of never sentinel-filtering (the decimal
  // regex below only ever matches `base.N`-shaped names, so sentinel inclusion
  // is a no-op either way).
  if (fs.existsSync(phasesDir)) {
    const { value: dirs, scope } = listAllPhaseDirs(phasesDir, { includeSentinels: true });
    if (scope === SCOPE.UNREADABLE) {
      // The dir EXISTS but could not be read (EACCES/EIO) — a genuine anomaly,
      // not the expected empty-decimalSet case above. Surfaced loud, matching
      // this function's pre-migration `readdirSync` catch: swallowing it would
      // let `phase insert` proceed with an incomplete decimalSet and collide
      // with an existing on-disk decimal directory the scan never saw.
      error(`Failed to scan phase directories for existing decimal phases: unable to read ${phasesDir}`);
    }
    const decimalPattern = new RegExp(`^${OPTIONAL_PROJECT_CODE_PREFIX_SOURCE}${escapeRegex(base)}\\.(\\d+)`);
    for (const dir of dirs) {
      const dm = dir.match(decimalPattern);
      if (dm) decimalSet.add(parseInt(dm[1], 10));
    }
  }

  // #5007 (Phase 6 / ADR-4910 §8): composes phaseHeadingPrefixSrcFor directly
  // rather than routing through buildPhaseHeadingScanRegex — the owner has no
  // decimal-subphase capture group. The design doc's suggested composition
  // passed `capturing=true` to phaseHeadingPrefixSrcFor, but this site has no
  // use for the bracket-id capture it would add, and doing so would silently
  // shift `rmMatch[1]` (the decimal digits) to group 2 — a real correctness
  // hazard. `capturing` is left at its default (false), and the `#{2,4}\s*`
  // heading marker (also omitted from the design's snippet) is kept explicit,
  // since phaseHeadingPrefixSrcFor never includes it — callers always add it
  // themselves (see buildPhaseHeadingScanRegex's own usage). No convention
  // argument: LABEL_ONLY with convention=undefined reproduces the prior
  // `Phase\s+` literal byte-for-byte.
  const rmPhasePattern = new RegExp(
    `#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY)}${phaseMarkdownRegexSource(base)}\\.(\\d+)${OPTIONAL_PHASE_TAG_SOURCE}\\s*:`,
    'gi',
  );
  let rmMatch: RegExpExecArray | null;
  while ((rmMatch = rmPhasePattern.exec(rawContent)) !== null) {
    decimalSet.add(parseInt(rmMatch[1], 10));
  }

  const checklistDecimalPattern = phaseEntryRegExp(
    `Phase\\s+${phaseMarkdownRegexSource(base)}\\.(\\d+)${OPTIONAL_PHASE_TAG_SOURCE}[:\\s]`,
    'gi',
  );
  let clMatch: RegExpExecArray | null;
  while ((clMatch = checklistDecimalPattern.exec(rawContent)) !== null) {
    decimalSet.add(parseInt(clMatch[1], 10));
  }

  return decimalSet;
}

function scanExistingBracketDecimalPhaseNumbers(
  phasesDir: string,
  roadmapContent: string,
  base: string,
  context: BracketWriteContext,
  meta?: { bracketSpellingFound: boolean },
): Set<number> {
  // A bracket repository can be mid-migration, and add-backlog deliberately
  // remains a legacy sentinel writer. Inventory is therefore the UNION of
  // the legacy spellings and the canonical bracket spellings that readers
  // accept. Do not route the 999 parent exclusively through
  // scanMilestonePhaseIds: that reader intentionally excludes the icebox
  // range for milestone counting, while allocation must include it.
  const decimalSet = scanExistingDecimalPhaseNumbers(phasesDir, roadmapContent, base);
  for (const token of scanMilestonePhaseIds(roadmapContent, 'bracket')) {
    const [phase, subphase, extra] = String(token).split('.');
    if (!extra && Number(phase) === Number(base) && /^\d+$/.test(subphase ?? '')) {
      decimalSet.add(Number(subphase));
    }
  }
  for (const { id } of bracketIdsInContext(phasesDir, context)) {
    if (Number(id.phase) !== Number(base)) continue;
    if (meta) meta.bracketSpellingFound = true;
    if (id.subphase) decimalSet.add(Number(id.subphase));
  }

  const intro = phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.ANY_BRACKET, 'bracket', true);
  const entryPattern = new RegExp(
    `^${intro}(${PHASE_NUMBER_TOKEN_SOURCE})${OPTIONAL_PHASE_TAG_SOURCE}[ \\t]*:`,
    'i',
  );
  const addRoadmapToken = (bracketId: string | undefined, token: string): void => {
    const [phase, subphase, extra] = token.split('.');
    if (extra || Number(phase) !== Number(base) || !/^\d+$/.test(subphase ?? '')) return;
    if (bracketId) {
      if (foldBracketId(bracketId) !== foldBracketId(`${context.project}.${context.milestone}`)) return;
      if (meta) meta.bracketSpellingFound = true;
    }
    decimalSet.add(Number(subphase));
  };

  // tokenizeHeadings is the fence-aware reader surface and, unlike the
  // milestone membership scanner, retains sentinel headings for this
  // allocation-specific inventory.
  for (const heading of tokenizeHeadings(roadmapContent)) {
    if (heading.level < 2 || heading.level > 4) continue;
    const match = entryPattern.exec(heading.text);
    if (match) addRoadmapToken(match[1], match[2]);
  }

  // The manager accepts bracket checklist rows without requiring a detail
  // heading. Match that same phase-intro grammar here so ROADMAP-only children
  // still reserve their number. Fenced examples are documentation, not live
  // inventory.
  const fencedLines = fencedRoadmapLineNumbers(roadmapContent);
  for (const [index, line] of roadmapContent.split('\n').entries()) {
    if (fencedLines.has(index + 1)) continue;
    const checklist = parsePhaseChecklistLine(line.replace(/\r$/, ''), 'bracket');
    if (checklist) addRoadmapToken(checklist.bracketId, checklist.phaseToken);
  }
  return decimalSet;
}

/**
 * #4304: the ONE bracket-argument canonicalization `phase
 * remove` and `phase insert` both need, extracted from cmdPhaseRemove's own
 * canonicalization so insert accepts every form remove does instead of maintaining a
 * second, narrower copy that could silently disagree with it. A bare token
 * (`2`, `02`, `002`) canonicalizes through phase-id-display's `phaseToken`
 * adapter; a qualified/display token (`CK.02-02`, `[CK.02] 02`) canonicalizes
 * through phase-id.cts's strict `parsePhaseId`, refusing before any mutation
 * when it names a different milestone. `actionVerb` (e.g. "remove", "insert
 * after") only varies the refusal wording.
 */
function canonicalizeBracketPhaseArgument(
  context: BracketWriteContext,
  targetPhase: string,
  actionVerb: string,
): { normalized: string; isDecimal: boolean; slug?: string } {
  const isQualified = targetPhase.startsWith('[') || targetPhase.includes('-');
  if (isQualified) {
    let qualifiedId: ReturnType<typeof parsePhaseId> | null = null;
    try {
      if (targetPhase.startsWith('[')) {
        const close = targetPhase.indexOf(']');
        // The owned-line reader canonicalizes numeric segments via phaseToken
        // before strict identity parsing; CLI display ids use that same owner.
        qualifiedId = phaseIdFromOwnedParts(targetPhase.slice(1, close), targetPhase.slice(close + 1).trim());
      } else {
        qualifiedId = parsePhaseId(targetPhase);
      }
    } catch {
      return error(`Phase ${targetPhase} cannot be resolved to a bracket phase number`, ERROR_REASON.USAGE);
    }
    if (qualifiedId === null) {
      return error(`Phase ${targetPhase} cannot be resolved to a bracket phase number`, ERROR_REASON.USAGE);
    }
    if (qualifiedId.project !== context.project || qualifiedId.milestone !== context.milestone) {
      error(
        `Phase ${targetPhase} belongs to milestone [${qualifiedId.project}.${qualifiedId.milestone}], `
        + `but the active milestone is [${context.project}.${context.milestone}]. `
        + `Refusing to ${actionVerb} a phase outside the active milestone.`,
      );
    }
    const isDecimal = qualifiedId.subphase !== undefined;
    const prefix = bracketDirPrefix(qualifiedId);
    const slug = targetPhase.startsWith(prefix) ? targetPhase.slice(prefix.length) : undefined;
    return { normalized: isDecimal ? `${qualifiedId.phase}.${qualifiedId.subphase}` : qualifiedId.phase, isDecimal, slug };
  }
  const canonicalToken = phaseToken(targetPhase);
  if (canonicalToken === null) {
    error(`Phase ${targetPhase} cannot be resolved to a bracket phase number`);
    return { normalized: '', isDecimal: false };
  }
  return { normalized: canonicalToken, isDecimal: canonicalToken.includes('.') };
}

/**
 * Select `phase insert`'s bracket target from the reader-owned active ranges.
 * A raw range may still contain a shipped `<details>` archive, so range
 * membership alone is not evidence that a same-numbered heading is live.
 * Reuse bracket removal's historical-section classifier and owned-line parser:
 * the latter derives its bracket intro from phase-id.cts's exported read
 * grammar, then `sameBracketPhaseId` qualifies project, milestone, and the
 * canonical phase number together. The insertion boundary comes from the same
 * fence-aware heading tokens, never a raw next-heading regex. A fenced block
 * that contains a phase-heading example is kept byte-identical and begins a
 * protected boundary, so the live inserted heading lands before the example
 * instead of inside its fence. No bare-number fallback exists here.
 */
function activeBracketInsertHeading(
  content: string,
  targetId: BracketRoadmapPhaseId,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
): { start: number; length: number; insertAt: number } | null {
  if (!ranges) return null;
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(content);
  const fencedLineNumbers = fencedRoadmapLineNumbers(content);
  const searchRanges = [ranges.primary, ...(ranges.details ? [ranges.details] : [])];
  const lines = splitRoadmapLineRecords(content);
  const lineByStart = new Map(lines.map((line) => [line.start, line]));
  const headings = tokenizeHeadings(content);
  const rawLines = content.split('\n');
  const protectedFenceStarts = scanFencedBlocks(rawLines)
    .filter((block) => {
      const lastIndex = block.closeLineIdx === -1 ? rawLines.length - 1 : block.closeLineIdx;
      for (let index = block.openLineIdx + 1; index < lastIndex; index++) {
        if (classifyBracketOwnedLine(rawLines[index].replace(/\r$/, '')).kind === 'heading') return true;
      }
      return false;
    })
    .map((block) => lines[block.openLineIdx]?.start)
    .filter((start): start is number => start !== undefined);
  for (const range of searchRanges) {
    const liveHeadings = headings.filter(
      (heading) => heading.offset >= range.start
        && heading.offset < range.end
        && !historicalLineStarts.has(heading.offset),
    );
    for (let headingIndex = 0; headingIndex < liveHeadings.length; headingIndex++) {
      const heading = liveHeadings[headingIndex];
      const line = lineByStart.get(heading.offset);
      if (!line || fencedLineNumbers.has(line.lineNumber)) continue;
      const owned = classifyBracketOwnedLine(line.text);
      if (owned.kind !== 'heading' || !owned.id || !sameBracketPhaseId(owned.id, targetId)) continue;

      let insertAt = range.end;
      for (const nextHeading of liveHeadings.slice(headingIndex + 1)) {
        const nextLine = lineByStart.get(nextHeading.offset);
        if (!nextLine) continue;
        const nextOwned = classifyBracketOwnedLine(nextLine.text);
        if (nextOwned.kind !== 'heading') continue;
        // #5599: bracket ids have one subphase level, so both nested and
        // sibling allocations append after this phase's existing children.
        if (nextOwned.id
          && nextOwned.id.project === targetId.project
          && nextOwned.id.milestone === targetId.milestone
          && isPhaseTokenWithin(bracketArtifactToken(nextOwned.id), targetId.phase)) continue;
        insertAt = nextHeading.offset;
        break;
      }
      for (const fenceStart of protectedFenceStarts) {
        if (fenceStart > heading.offset && fenceStart < insertAt) insertAt = fenceStart;
      }
      for (const historicalStart of historicalLineStarts) {
        if (historicalStart > heading.offset && historicalStart < insertAt) insertAt = historicalStart;
      }
      return { start: line.start, length: line.text.length + line.eol.length, insertAt };
    }
  }
  return null;
}

/**
 * #5599: true when `token` (a heading/bullet phase number such as "13.1.2") is
 * a STRICT descendant of `ancestor` ("13"). Compared segment-wise so "130" is
 * not inside "13", and digit segments compare numerically so a zero-padded
 * "05.1" matches "5".
 */
function isPhaseTokenWithin(token: string, ancestor: string): boolean {
  const t = token.split('.');
  const a = ancestor.split('.');
  if (t.length <= a.length) return false;
  // Zero padding is not significant ("05" = "5", "03A" = "3A"); case is not either.
  const canon = (segment: string): string => segment.replace(/^0+(?=\d)/, '').toLowerCase();
  return a.every((segment, i) => canon(segment) === canon(t[i]));
}

/**
 * #5679: the `phase insert` error for a phase that exists in the ROADMAP but
 * outside the current milestone. Names the milestone that holds it (archive
 * aware, never the current one) and the current milestone, saying "STATE.md's"
 * only when STATE.md's `milestone:` is where that version came from.
 */
function otherMilestonePhaseMessage(rawContent: string, foundAt: number, ctx: ProjectContext, afterPhase: string): string {
  let stateVersion: string | null = null;
  try {
    const stateRaw = platformReadSync(path.join(planningDir(ctx), 'STATE.md'));
    const scalar = stateRaw === null ? null : readStateMilestoneScalar(stateRaw);
    if (scalar !== null) stateVersion = classifyMilestoneScalar(scalar).version;
  } catch { /* unreadable STATE.md: getMilestoneInfo's own fallback below decides */ }
  const derivedVersion = (getMilestoneInfo(ctx) as { value?: { version?: string } | null }).value?.version ?? null;
  const current = stateVersion ?? derivedVersion;
  const owner = milestoneVersionAtOffset(rawContent, foundAt);
  const ownerClause = owner && owner.toLowerCase() !== current?.toLowerCase()
    ? `is in milestone ${owner}`
    : 'is outside the current milestone';
  let currentClause = 'the current milestone does not include it';
  if (stateVersion) currentClause = `STATE.md's current milestone is ${stateVersion}`;
  else if (derivedVersion) currentClause = `the current milestone is ${derivedVersion}`;
  return `Phase ${afterPhase} ${ownerClause}, but ${currentClause}. phase insert only targets phases in the current milestone.`;
}

function cmdPhaseInsert(
  ctx: ProjectContext,
  afterPhase: string,
  description: string,
  raw: boolean,
  allocation: 'nested' | 'sibling' = 'nested',
): void {
  requireProjectContext(ctx, 'cmdPhaseInsert');
  const cwd = ctx.projectRoot;
  if (!afterPhase || !description) {
    error('after-phase and description required for phase insert');
  }
  assertDescriptionPreservesMilestoneScope(ctx, description, 'phase insert');

  const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
  if (!fs.existsSync(roadmapPath)) {
    error('ROADMAP.md not found');
  }

  const slug = generateSlugInternal(description) || '';
  const insertConfig = loadConfig(ctx);
  const convention = resolvePhaseIdConvention(ctx);
  const bracketContext = convention === 'bracket' ? bracketWriteContext(ctx, insertConfig) : null;

  const { decimalPhase, dirName, roadmapEntry, progressTable, executionOrder } = withPlanningLock(ctx, () => {
    const rawContent = fs.readFileSync(roadmapPath, 'utf-8');
    const content = currentMilestoneWindowOrRefuse(rawContent, ctx, 'phase insert');

    // #4304: canonicalize a bracket argument
    // through the SAME adapter `phase remove` uses
    // (canonicalizeBracketPhaseArgument) instead of the legacy
    // normalizePhaseName, which pads only the phase's FIRST segment ("1.1"
    // -> "01.1", never matching the bracket-canonical "01.01" heading) and
    // never accepted a qualified/display form ("CK.02-02", "[CK.02] 02") at
    // all. Every other convention keeps its untouched normalizePhaseName
    // behavior.
    let normalizedAfter: string;
    if (bracketContext) {
      normalizedAfter = canonicalizeBracketPhaseArgument(bracketContext, afterPhase, 'insert after').normalized;
    } else {
      normalizedAfter = normalizePhaseName(afterPhase);
    }
    // #4304: a bracket id supports at most one decimal level
    // (phase.subphase). Nesting one level deeper under an already-decimal
    // afterPhase would produce a three-level id no bracket function can
    // represent — bracketPhaseId/toDir would otherwise throw uncaught deep
    // inside directory/heading computation instead of refusing cleanly,
    // before any mutation. Sibling allocation is unaffected: it joins
    // afterPhase's PARENT level, which is always representable.
    if (bracketContext && allocation === 'nested' && normalizedAfter.includes('.')) {
      error(
        `Cannot insert a nested sub-phase under phase ${normalizedAfter}: bracket phase ids support at most one decimal level. Use --sibling, or insert after the parent phase instead.`,
      );
    }
    const afterPhaseEscaped = phaseMarkdownRegexSource(normalizedAfter);
    const insertConvention = resolvePhaseIdConvention(ctx);
    const headingIntro = phaseHeadingPrefixSrcFor(
      PHASE_HEADING_BASELINE.LABEL_ONLY,
      insertConvention,
    );
    const targetPattern = buildPhaseHeadingRegex(afterPhaseEscaped, insertConvention);
    const bracketSectionRanges = bracketContext
      ? currentMilestoneRawRanges(rawContent, ctx, 'bracket')
      : null;
    const [targetPhase, targetSubphase] = normalizedAfter.split('.');
    const bracketTargetId = bracketContext
      ? bracketPhaseId(bracketContext, targetPhase, targetSubphase)
      : null;
    const bracketHeading = bracketTargetId
      ? activeBracketInsertHeading(rawContent, bracketTargetId, bracketSectionRanges)
      : null;
    const headingMatch = bracketContext
      ? bracketHeading !== null
      : tokenizeHeadings(content).some((h) => targetPattern.test(h.text));

    const bulletPattern = phaseEntryRegExp(
      `${headingIntro}${afterPhaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s]`,
      'i',
    );
    // #5007 (Phase 6 / ADR-4910 §8): a pure "does ANY phase heading exist"
    // boolean — neither shared owner exposes this shape (buildPhaseHeadingRegex
    // is phase-N-specific; buildPhaseHeadingScanRegex always captures a phase
    // number). Composed directly from phaseHeadingPrefixSrcFor with the
    // `#{2,4}\s*` marker kept explicit (phaseHeadingPrefixSrcFor never
    // includes it). Unanchored `.test()` on multi-line content, same as the
    // pre-migration literal — no tokenize-first refactor needed here since
    // there is no anchor in this source.
    const anyHeadingPattern = new RegExp(
      `#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, insertConvention)}\\d`,
      'i',
    );
    const roadmapHasHeadingPhases = anyHeadingPattern.test(content);
    // #4304: bracket identities live in headings only, so a bracket ROADMAP never takes the legacy bullet-insertion branch — a bullet-only bracket ROADMAP falls through to the checklist-refusal path below instead.
    const liveCurrent = blankCodeAndComments(content);
    const isBulletStyle = !bracketContext && !headingMatch && bulletPattern.test(liveCurrent) && !roadmapHasHeadingPhases;

    if (bracketContext && !bracketHeading) {
      const searchedRanges = bracketSectionRanges?.details
        ? 'primary and Phase Details ranges'
        : 'primary range';
      error(
        `Could not find live ${renderPhaseId(bracketTargetId!)} heading in the active milestone window (${searchedRanges})`,
      );
    }

    if (!headingMatch && !isBulletStyle) {
      const checklistPattern = phaseEntryRegExp(
        `${headingIntro}${afterPhaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s]`,
        'i',
      );
      if (checklistPattern.test(liveCurrent)) {
        error(
          `Phase ${afterPhase} exists in roadmap summary but is missing a detail section (### Phase ${afterPhase}: ...).`,
        );
      }
      // #5679: this whole-file probe only chooses the error message; insert
      // stays current-milestone-only and never writes to another milestone.
      // Fenced blocks and HTML comments are masked (same length, offsets stay aligned) so example text never counts as a phase.
      const liveContent = blankCodeAndComments(rawContent);
      const headingOffset = tokenizeHeadings(liveContent).find((h) => targetPattern.test(h.text))?.offset;
      const checklistOffset = checklistPattern.exec(liveContent)?.index;
      const foundOffsets = [headingOffset, checklistOffset].filter((o): o is number => o !== undefined);
      if (foundOffsets.length > 0) {
        error(otherMilestonePhaseMessage(rawContent, Math.min(...foundOffsets), ctx, afterPhase));
      }
      error(`Phase ${afterPhase} not found in ROADMAP.md`);
    }

    const phasesDir = path.join(planningDir(ctx), 'phases');
    // #4304: reuse the SAME canonicalization computed above
    // (phaseToken on bracket, normalizePhaseName otherwise) rather than a
    // second, independent normalizePhaseName(afterPhase) call that would
    // silently disagree with it on bracket.
    const normalizedBase = normalizedAfter;
    const decimalSet = bracketContext
      ? scanExistingBracketDecimalPhaseNumbers(phasesDir, content, normalizedBase, bracketContext)
      : scanExistingDecimalPhaseNumbers(phasesDir, rawContent, normalizedBase);

    const nextDecimal = decimalSet.size === 0 ? 1 : Math.max(...decimalSet) + 1;
    let selectedBase = normalizedBase;
    let selectedNextDecimal = nextDecimal;
    let _decimalPhase = `${selectedBase}.${selectedNextDecimal}`;

    // #4569: sibling allocation joins afterPhase's PARENT level instead of nesting
    // one level deeper under afterPhase itself. A top-level phase (no existing
    // decimal segment) has no sibling level to join; nested is the only sensible
    // allocation, so we silently fall back for that case.
    const lastDotIndex = normalizedBase.lastIndexOf('.');
    if (allocation === 'sibling' && lastDotIndex !== -1) {
      const parentBase = normalizedBase.slice(0, lastDotIndex);
      const siblingDecimalSet = bracketContext
        ? scanExistingBracketDecimalPhaseNumbers(phasesDir, content, parentBase, bracketContext)
        : scanExistingDecimalPhaseNumbers(phasesDir, rawContent, parentBase);
      const siblingNextDecimal = siblingDecimalSet.size === 0 ? 1 : Math.max(...siblingDecimalSet) + 1;
      selectedBase = parentBase;
      selectedNextDecimal = siblingNextDecimal;
      _decimalPhase = `${parentBase}.${siblingNextDecimal}`;
    }
    const bracketId = bracketContext
      ? bracketPhaseId(bracketContext, selectedBase, selectedNextDecimal)
      : null;
    if (bracketId) _decimalPhase = bracketArtifactToken(bracketId);
    // #5599: the family whose subtree the new entry must land at the end of —
    // the parent for a sibling allocation, the target itself for a nested one.
    const subtreeRoot =
      allocation === 'sibling' && lastDotIndex !== -1
        ? normalizedBase.slice(0, lastDotIndex)
        : normalizedBase;
    const insertNaming = phaseDirectoryOptions(ctx, undefined, rawContent);
    // #4304: route the bracket directory-name allocation
    // through the SAME bracketDirNameOrRefuse wrapper `phase add`/`phase
    // add-batch` already use, instead of a raw `toDir` call —
    // an empty or all-digit slug now refuses cleanly through error(...)
    // before any mutation, matching their wording, instead of an uncaught
    // "toDir: slug sanitizes to empty" throw.
    let _dirName: string;
    if (bracketId) {
      _dirName = bracketDirNameOrRefuse(bracketId, slug, description);
    } else {
      // An inserted child inherits its parent's identity policy: legacy numeric
      // families must still renumber together when their parent moves.
      [{dirName: _dirName}] = phaseLocatorMod.createPhaseDirectories(ctx, [{
        id: _decimalPhase, slug,
        recordIdentity: phaseIdMod.customPhaseQuery(afterPhase, insertNaming) !== null,
      }], insertNaming);
    }
    const dirPath = path.join(planningDir(ctx), 'phases', _dirName);

    let updatedContent: string;
    let roadmapEntry: 'checklist' | 'progress_table' | 'none';
    let progressTable: ProgressWrite | undefined;
    let executionOrder: ProgressWrite | undefined;

    if (isBulletStyle) {
      const boldBulletPattern = phaseEntryRegExp(
        `Phase\\s+${afterPhaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}:`,
        'i',
        { bold: 'required' },
      );
      const useBold = boldBulletPattern.test(liveCurrent);
      const phaseLabel = useBold
        ? `**Phase ${_decimalPhase}: ${description}**`
        : `Phase ${_decimalPhase}: ${description}`;
      // #3413 review fix: bulletEntry stays hardcoded '\n'. The on-disk EOL
      // is decided at write time by platformWriteSync's normalizeContent /
      // _normalizeMd (shell-command-projection.cts), which unconditionally
      // converts \r\n -> \n for any .md target — so whatever terminator is
      // used here in memory is erased before the file is ever written, and
      // templating it via detectEol(rawContent) was inert dead code. '\n'
      // matches what platformWriteSync enforces anyway.
      const bulletEntry = `\n- [ ] ${phaseLabel}`;
      // A non-bold bullet is not an entry `roadmap analyze` reads (checklistEntrySrc needs `**`).
      roadmapEntry = new RegExp(checklistEntrySrc(insertConvention, false, true), 'm').test(bulletEntry) ? 'checklist' : 'none';

      // #3413: was `[^\n]*`, which on CRLF content swallows the line's
      // trailing \r into the match, shifting bulletLineEnd to land BETWEEN
      // the \r and \n of the original CRLF pair — a pure splice-POSITION
      // bug on the not-yet-write-normalized CRLF read (independent of the
      // final on-disk EOL, which platformWriteSync always forces to LF for
      // .md targets regardless). Widening to [^\r\n]* stops the match at the
      // true line-content boundary so bulletLineEnd lands cleanly before the
      // terminator.
      const targetBulletPattern = phaseEntryRegExp(
        `Phase\\s+${afterPhaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s][^\\r\\n]*`,
        'i',
      );
      // Match against the masked text (same length, offsets aligned) so a fenced or commented example bullet is never the splice anchor; splice into the original text at the masked match index.
      const bulletMatchResult = blankCodeAndComments(rawContent).match(targetBulletPattern);
      if (!bulletMatchResult) {
        error(`Could not find Phase ${afterPhase} bullet line`);
      }

      const bulletLineEnd = bulletMatchResult!.index! + bulletMatchResult![0].length;
      const afterBullet = rawContent.slice(bulletLineEnd);
      // #5599: land after the last bullet inside the allocation family's
      // subtree, not before the first following bullet of any number (which is
      // the target's own later decimal child when one exists).
      const bulletRe = new RegExp(`\\r?\\n${phaseEntryPrefixSrc()}Phase\\s+(?<tok>\\d[^\\s:*]*)[^\\r\\n]*`, 'gim');
      let insertIdx = bulletLineEnd;
      for (const m of afterBullet.matchAll(bulletRe)) {
        if (!isPhaseTokenWithin(m.groups!.tok, subtreeRoot)) {
          insertIdx = bulletLineEnd + m.index;
          break;
        }
        insertIdx = bulletLineEnd + m.index + m[0].length;
      }

      const withBullet = rawContent.slice(0, insertIdx) + bulletEntry + rawContent.slice(insertIdx);
      // #6643: the bullet is the checklist entry, so the Progress row and execution-order line follow it through the
      // same owner the heading path uses (recordNewPhase's withProgress). The row does not depend on the bullet's
      // boldness: state.json lists phases from the Progress table, so a non-bold bullet still gets its row when the table can take one.
      const written = recordProgressTableEntry(withBullet, ctx, _decimalPhase, description);
      updatedContent = written.content;
      progressTable = written.progress;
      executionOrder = written.order;
    } else {
      const headingId = bracketId ? renderPhaseId(bracketId) : `Phase ${_decimalPhase}`;
      let dependsId = `Phase ${afterPhase}`;
      if (bracketContext) {
        const [dependsPhase, dependsSubphase] = normalizedBase.split('.');
        dependsId = renderPhaseId(bracketPhaseId(bracketContext, dependsPhase, dependsSubphase));
      }
      const phaseEntry =
        `\n### ${headingId}: ${description} (INSERTED)\n\n**Goal:** [Urgent work - to be planned]\n**Requirements**: TBD\n**Depends on:** ${dependsId}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run ${formatGsdSlash('plan-phase', resolveRuntime(cwd)) as string} ${_decimalPhase} to break down)\n`;

      // #5007 (Phase 6 / ADR-4910 §8): this site needs the WHOLE matched
      // heading line plus its trailing newline (for splicing the new entry
      // in immediately after it) — neither shared owner returns that shape
      // (buildPhaseHeadingRegex captures only the title). Composed directly
      // from phaseHeadingPrefixSrcFor, keeping this site's own full-line
      // capture; audited together with the targetPattern/anyHeadingPattern
      // migration above (same describe block, same afterPhaseEscaped/
      // insertConvention inputs).
      const headerPattern = new RegExp(
        `(#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, insertConvention)}${afterPhaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}:[^\\n]*\\n)`,
        'i',
      );
      // #4304: bracket insertion is located by `activeBracketInsertHeading`
      // above, which requires all three ownership facts together: the line is
      // inside the reader-owned active window, is not historical under the
      // shared remove/guard classifier, and parses to the active bracket
      // identity plus canonical target number through the exported read
      // grammar. This closes the raw-range hole where an archived `[CK.01]
      // 01` inside `[CK.02]`'s primary bytes won a bare-number search. The
      // legacy path below keeps its whole-document pattern byte-for-behavior.
      //
      // #4304: the pre-flight headingMatch check above ran
      // against extractCurrentMilestone's content, which (for a bracket
      // repo) merges the primary section with a later "(Phase Details)"
      // section carrying the same milestone identity — so it can pass even
      // when the target's own detail heading lives ONLY in that Phase
      // Details range, separated from primary by an unrelated sibling
      // milestone. Search the SAME two raw ranges bracket removal
      // discovers (primary, then details) instead of primary alone, so a
      // heading the pre-flight check can see is also found here.
      const headerSearchRanges = bracketSectionRanges
        ? [
          bracketSectionRanges.primary,
          ...(bracketSectionRanges.details ? [bracketSectionRanges.details] : []),
        ]
        : [{ start: 0, end: rawContent.length }];

      let searchStart = bracketHeading?.start ?? headerSearchRanges[0].start;
      let searchEnd = bracketHeading?.insertAt ?? headerSearchRanges[0].end;
      let headerLength = bracketHeading?.length ?? 0;
      if (!bracketHeading) {
        let headerMatch: RegExpMatchArray | null = null;
        for (const range of headerSearchRanges) {
          const searchWindow = rawContent.slice(range.start, range.end);
          const match = searchWindow.match(headerPattern);
          if (match) {
            headerMatch = match;
            searchStart = range.start + (match.index as number);
            searchEnd = range.end;
            headerLength = match[0].length;
            break;
          }
        }
        if (!headerMatch) {
          error(`Could not find Phase ${afterPhase} header`);
        }
      }

      const headerIdx = searchStart;
      let insertIdx = bracketHeading?.insertAt ?? searchEnd;
      if (!bracketHeading) {
        const afterHeader = rawContent.slice(headerIdx + headerLength, searchEnd);
        const nextPhaseHeadingPrefix = `#{2,4}\\s+${phaseHeadingPrefixSrcFor(
          PHASE_HEADING_BASELINE.LABEL_ONLY,
          insertConvention,
        )}`;
        // #5599: legacy insertion lands after the allocation family's entire
        // subtree; bracket insertion keeps its fence-aware, milestone-scoped boundary.
        const nextPhaseRe = new RegExp(`\\r?\\n${nextPhaseHeadingPrefix}(?<tok>\\d[^\\s:]*)`, 'gi');
        for (const m of afterHeader.matchAll(nextPhaseRe)) {
          if (!isPhaseTokenWithin(m.groups!.tok, subtreeRoot)) {
            insertIdx = headerIdx + headerLength + m.index;
            break;
          }
        }
      }

      ({ content: updatedContent, entry: roadmapEntry, progress_table: progressTable, execution_order: executionOrder } = recordNewPhase(
        rawContent.slice(0, insertIdx) + phaseEntry + rawContent.slice(insertIdx), ctx, _decimalPhase, description, afterPhase, bracketId ? renderPhaseId(bracketId) : undefined, true));
    }

    // #4304: every validation above — the pre-flight heading
    // check, the header/bullet-line search, and computing `updatedContent`
    // — must succeed (or `error()` out, which never returns) before the new
    // phase's directory is created. A failing insert now leaves `.planning`
    // byte-identical.
    if (bracketId) {
      assertPhaseDirectoryDestinationSafe(path.dirname(dirPath), _dirName, 'create');
    }
    platformEnsureDir(dirPath);
    platformWriteSync(path.join(dirPath, '.gitkeep'), '');

    platformWriteSync(roadmapPath, updatedContent);
    return { decimalPhase: _decimalPhase, dirName: _dirName, roadmapEntry, progressTable, executionOrder };
  });

  const result = {
    phase_number: decimalPhase,
    after_phase: afterPhase,
    name: description,
    slug,
    directory: toPosixPath(
      path.join(path.relative(cwd, planningDir(ctx)), 'phases', dirName),
    ),
    roadmap_entry: roadmapEntry,
    // #6506: whether the Progress table row and execution-order line were written beside the checklist entry.
    ...(progressTable ? { progress_table: progressTable, execution_order: executionOrder } : {}),
  };

  output(result, raw, decimalPhase);
  // #3227: unconditional here because `platformWriteSync(roadmapPath, updatedContent)`
  // above always rewrites ROADMAP.md with the inserted phase before this line is
  // reached; every refusal along the way (bad args, missing ROADMAP.md, unresolved
  // target bullet/header) exits via `error()`, which terminates the process.
  publishStateContract(ctx);
}

interface RenameDirInfo {
  dir: string;
  prefix: string;
  oldDecimal: number;
  slug: string;
}

interface RenameIntInfo {
  dir: string;
  oldInt: number;
  letter: string;
  decimal: number | null;
  slug: string;
}

/** Refuse every ambiguous owner before deletion or the first sibling rename. */
function assertUnambiguousCustomDirectories(dirs: string[], context: PhaseDirectoryContext): void {
  for (const dir of dirs) {
    const candidates = phaseIdMod.customDirectoryCandidates(dir, context);
    if (candidates.length > 1) {
      error(`Ambiguous custom phase directory ${dir}; candidates: ${candidates.join(', ')}. Refusing removal or rename without ${CUSTOM_PHASE_ID_FILE}. Write the owning ID into ${dir}/${CUSTOM_PHASE_ID_FILE} and retry`, ERROR_REASON.AMBIGUOUS_PHASE_OWNER, {candidates, marker_path: toPosixPath(path.join(dir, CUSTOM_PHASE_ID_FILE))});
    }
  }
}

/**
 * Directories a numeric removal renumbers. The renamers and the `phase remove`
 * preflight both read this one selector, so the set the preflight refuses on is
 * the set the renamers would touch. A directory a record or a unique known id
 * owns is a stable custom identity and is never renumbered; an ambiguous
 * markerless one stays selected so the caller refuses before any write.
 */
function renameEligible(dirs: string[], context: PhaseDirectoryContext): string[] {
  return dirs.filter(dir => phaseIdMod.customDirectoryCandidates(dir, context).length !== 1);
}

function selectDecimalRenames(dirs: string[], baseInt: number, removedDecimal: number, context: PhaseDirectoryContext): RenameDirInfo[] {
  const decPattern = new RegExp(`^(0*${baseInt})\\.(\\d+)-(.+)$`);
  return renameEligible(dirs, context)
    .map((dir) => {
      const m = dir.match(decPattern);
      return m
        ? { dir, prefix: m[1], oldDecimal: parseInt(m[2], 10), slug: m[3] }
        : null;
    })
    .filter((item): item is RenameDirInfo => item !== null && item.oldDecimal > removedDecimal)
    // Ascending: each directory moves down one, onto the name the previous move (or the removed directory) vacated.
    .sort((a, b) => a.oldDecimal - b.oldDecimal);
}

/** The directory name a decimal renumbering gives `item`. */
const decimalRenameDirName = (item: RenameDirInfo): string => `${item.prefix}.${item.oldDecimal - 1}-${item.slug}`;

/** The directory name an integer renumbering gives `item`. */
const integerRenameDirName = (item: RenameIntInfo): string =>
  `${String(item.oldInt - 1).padStart(2, '0')}${item.letter}${item.decimal !== null ? `.${item.decimal}` : ''}-${item.slug}`;

/**
 * Refuse a renumbering whose destinations collide, before the removal deletes or moves anything. `plan` runs in the
 * order the renamers run it: each move vacates its source and claims its destination, and the removed directory is
 * already gone. A destination taken by anything else, a directory or a stray file, or claimed twice, refuses.
 */
function assertRenamesCollisionFree(phasesDir: string, dirs: string[], removedDir: string | null, plan: { from: string; to: string }[]): void {
  const present = new Set(dirs.filter((dir) => dir !== removedDir));
  for (const { from, to } of plan) {
    // #7976: a new name keeps the rest of the old one.
    refuseShellUnsafeText('Folder of a phase', from, 'Rename the folder.');
    // lstat, not existsSync: a dangling symlink at the destination is an occupant existsSync cannot see.
    if (present.has(to) || (!dirs.includes(to) && fs.lstatSync(path.join(phasesDir, to), { throwIfNoEntry: false }) !== undefined)) {
      error(`Cannot renumber phase directory ${from} to ${to}: ${to} already exists in ${toPosixPath(phasesDir)}. Nothing was changed.`);
    }
    present.delete(from);
    present.add(to);
  }
}

function selectIntegerRenames(dirs: string[], removedInt: number, context: PhaseDirectoryContext): RenameIntInfo[] {
  return renameEligible(dirs, context)
    .map((dir) => {
      const m = dir.match(/^(\d+)([A-Z])?(?:\.(\d+))?-(.+)$/i);
      if (!m) return null;
      const dirInt = parseInt(m[1], 10);
      // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
      return dirInt > removedInt && !isSentinelPhaseId(dirInt)
        ? {
            dir,
            oldInt: dirInt,
            letter: m[2] ? m[2].toUpperCase() : '',
            decimal: m[3] ? parseInt(m[3], 10) : null,
            slug: m[4],
          }
        : null;
    })
    .filter((item): item is RenameIntInfo => item !== null)
    // Ascending, as selectDecimalRenames: a descending order moved `03-x` onto a still-present `02-x`.
    .sort((a, b) =>
      a.oldInt !== b.oldInt ? a.oldInt - b.oldInt : (a.decimal || 0) - (b.decimal || 0),
    );
}

/** How the renumbering renames one entry: `phase remove` passes one that records each rename. */
type Mover = (from: string, to: string) => void;

function renameDecimalPhases(
  phasesDir: string,
  baseInt: number,
  removedDecimal: number,
  context: PhaseDirectoryContext,
  move: Mover,
): {
  renamedDirs: { from: string; to: string }[];
  renamedFiles: { from: string; to: string }[];
  renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[];
} {
  const renamedDirs: { from: string; to: string }[] = [];
  const renamedFiles: { from: string; to: string }[] = [];
  const renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[] = [];
  const toRename = selectDecimalRenames(readSubdirectories(phasesDir, true), baseInt, removedDecimal, context);

  assertUnambiguousCustomDirectories(toRename.map(item => item.dir), context);
  for (const item of toRename) {
    const newDecimal = item.oldDecimal - 1;
    const oldPhaseId = `${baseInt}.${item.oldDecimal}`;
    const newPhaseId = `${baseInt}.${newDecimal}`;
    const newDirName = decimalRenameDirName(item);
    move(path.join(phasesDir, item.dir), path.join(phasesDir, newDirName));
    renamedDirs.push({ from: item.dir, to: newDirName });
    for (const f of fs.readdirSync(path.join(phasesDir, newDirName))) {
      if (f.includes(oldPhaseId)) {
        const newFileName = f.replace(oldPhaseId, newPhaseId);
        const destPath = path.join(phasesDir, newDirName, newFileName);
        // Same collision guard as renameIntegerPhases: a stray file already at the destination is moved aside,
        // never overwritten, and the move is reported in `renamed_file_collisions`.
        if (fs.lstatSync(destPath, { throwIfNoEntry: false }) !== undefined) {
          const displacedName = findOrphanedDisplacementName(path.join(phasesDir, newDirName), newFileName);
          if (displacedName === null) {
            renamedFileCollisions.push({ from: f, to: newFileName, displaced_to: null });
            continue;
          }
          move(destPath, path.join(phasesDir, newDirName, displacedName));
          move(path.join(phasesDir, newDirName, f), destPath);
          renamedFiles.push({ from: f, to: newFileName });
          renamedFileCollisions.push({ from: f, to: newFileName, displaced_to: displacedName });
          continue;
        }
        move(path.join(phasesDir, newDirName, f), destPath);
        renamedFiles.push({ from: f, to: newFileName });
      }
    }
  }
  return { renamedDirs, renamedFiles, renamedFileCollisions };
}

/**
 * Find a free name to move an occupying file aside to, on collision, so the
 * intended rename can proceed without destroying either file. Appends the
 * literal `.orphaned` suffix to the whole existing filename (never `.md`,
 * so no phase-directory scan predicate — all of which filter on
 * `.endsWith('.md')` / `.endsWith('-VERIFICATION.md')` etc — can ever pick
 * the displaced file back up as any phase's artifact). Falls back to a
 * numeric discriminator (`.orphaned.2`, `.orphaned.3`, ...) if `.orphaned`
 * itself is taken, bounded at 100 attempts so a pathological directory
 * cannot loop forever; returns null if no free name is found within that
 * bound, letting the caller fall back to skip-and-report.
 */
function findOrphanedDisplacementName(dir: string, fileName: string): string | null {
  const base = `${fileName}.orphaned`;
  // lstat, not exists: a dangling symlink is an occupied name that existsSync reports free.
  if (fs.lstatSync(path.join(dir, base), { throwIfNoEntry: false }) === undefined) return base;
  for (let n = 2; n <= 100; n++) {
    const candidate = `${base}.${n}`;
    if (fs.lstatSync(path.join(dir, candidate), { throwIfNoEntry: false }) === undefined) return candidate;
  }
  return null;
}

function renameIntegerPhases(
  phasesDir: string,
  removedInt: number,
  context: PhaseDirectoryContext,
  move: Mover,
): {
  renamedDirs: { from: string; to: string }[];
  renamedFiles: { from: string; to: string }[];
  renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[];
} {
  const renamedDirs: { from: string; to: string }[] = [];
  const renamedFiles: { from: string; to: string }[] = [];
  const renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[] = [];
  const toRename = selectIntegerRenames(readSubdirectories(phasesDir, true), removedInt, context);

  assertUnambiguousCustomDirectories(toRename.map(item => item.dir), context);
  for (const item of toRename) {
    const newInt = item.oldInt - 1;
    const newPadded = String(newInt).padStart(2, '0');
    const letterSuffix = item.letter || '';
    const decimalSuffix = item.decimal !== null ? `.${item.decimal}` : '';
    const newPrefix = `${newPadded}${letterSuffix}${decimalSuffix}`;
    const newDirName = integerRenameDirName(item);
    move(path.join(phasesDir, item.dir), path.join(phasesDir, newDirName));
    renamedDirs.push({ from: item.dir, to: newDirName });
    for (const f of fs.readdirSync(path.join(phasesDir, newDirName))) {
      const matchedPrefix = integerArtifactPrefix(item, f);
      if (matchedPrefix) {
        const newFileName = newPrefix + f.slice(matchedPrefix.length);
        const destPath = path.join(phasesDir, newDirName, newFileName);
        // Collision guard: the padded and unpadded prefix forms can both
        // resolve to the SAME destination (e.g. `09-VERIFICATION.md` and
        // `9-VERIFICATION.md` in one directory both target
        // `08-VERIFICATION.md`), and a stray cross-phase file can already sit
        // at the destination name (e.g. a leftover `08-VERIFICATION.md`
        // belonging to a DIFFERENT phase, inside phase 9's directory).
        // Renaming blindly over an existing target silently destroys
        // whichever file loses; skipping the rename instead lets the stray
        // outrank the phase's own renamed artifact once it lands at the
        // canonical name. Neither is acceptable: move the OCCUPYING file
        // aside first (never overwrite, never skip the real rename), then
        // complete the intended rename so the phase's own artifact takes the
        // canonical name. This also handles a target that was already
        // claimed by an EARLIER file in this same pass, since that earlier
        // rename already created it on disk.
        if (fs.lstatSync(destPath, { throwIfNoEntry: false }) !== undefined) {
          const displacedName = findOrphanedDisplacementName(
            path.join(phasesDir, newDirName),
            newFileName,
          );
          if (displacedName === null) {
            // No free displacement name within the bounded search — fall
            // back to skip-and-report rather than looping or overwriting.
            renamedFileCollisions.push({ from: f, to: newFileName, displaced_to: null });
            continue;
          }
          move(destPath, path.join(phasesDir, newDirName, displacedName));
          move(path.join(phasesDir, newDirName, f), destPath);
          renamedFiles.push({ from: f, to: newFileName });
          renamedFileCollisions.push({ from: f, to: newFileName, displaced_to: displacedName });
          continue;
        }
        move(path.join(phasesDir, newDirName, f), destPath);
        renamedFiles.push({ from: f, to: newFileName });
      }
    }
  }
  return { renamedDirs, renamedFiles, renamedFileCollisions };
}

function decrementRoadmapPhaseToken(raw: string, removedInt: number): string {
  const match = String(raw).match(/^(\d+)(\.\d+)?$/);
  if (!match) return raw;
  const num = parseInt(match[1], 10);
  // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
  if (!Number.isInteger(num) || num <= removedInt || isSentinelPhaseId(num)) return raw;
  return `${num - 1}${match[2] || ''}`;
}

function decrementRoadmapPaddedPhaseNumber(raw: string, removedInt: number): string {
  const num = parseInt(raw, 10);
  // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
  if (!Number.isInteger(num) || num <= removedInt || isSentinelPhaseId(num)) return raw;
  return String(num - 1).padStart(raw.length, '0');
}

/**
 * Return the RAW text of the `dataRowIndex`-th data row line (0-based, in
 * file order — header and delimiter rows excluded) of the FIRST GFM table
 * found in `sectionText`, or `null` when the table or that row doesn't exist.
 *
 * F8 (#2245 review, nit) support helper: addresses a table row by its
 * STRUCTURAL position rather than by matching its (possibly non-unique)
 * trimmed cell content — see the Progress-ordinal renumber's padding-recovery
 * use below for why content-matching is unsafe here (two rows with identical
 * trimmed Phase text, or a row whose already-rewritten new value coincides
 * with another row's pre-edit text, would otherwise resolve to the wrong line).
 */
function findDataRowLine(sectionText: string, dataRowIndex: number): string | null {
  const lines = sectionText.split(/\r?\n/);
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('|') && trimmed.indexOf('|', 1) !== -1) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) return null;

  let seen = -1;
  for (let i = headerIdx + 2; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|')) break;
    seen += 1;
    if (seen === dataRowIndex) return lines[i];
  }
  return null;
}

/** The lines of the FIRST GFM table in `sectionText` (header through its last pipe row), the table `findDataRowLine` addresses. */
function firstTableLines(sectionText: string): string[] {
  const lines = sectionText.split(/\r?\n/);
  const start = lines.findIndex((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith('|') && trimmed.indexOf('|', 1) !== -1;
  });
  if (start === -1) return [];
  let end = start;
  while (end < lines.length && lines[end].trim().startsWith('|')) end += 1;
  return lines.slice(start, end);
}

/** The `M-NN` id with each segment's padding dropped (`03-02` is `3-02`); null for any other id. */
const canonicalMilestoneId = (id: string): string | null => {
  const segments = /^(\d+)-(\d+)$/.exec(id);
  return segments === null ? null : `${parseInt(segments[1], 10)}-${parseInt(segments[2], 10)}`;
};

/**
 * #6643: the canonical `M-NN` id a `phase remove` of a milestone-prefixed phase names, null for any other removal. That
 * removal deletes the phase's own heading, checklist entry and Progress row and renumbers nothing after it: phase `4-01`
 * is not `3-01` plus one, so the later headings, rows, `NN-MM` plan references and the directories keep their ids. The
 * ROADMAP rewrite and the directory renames both ask here, so they cannot disagree.
 */
function milestoneRemovalTargetId(targetPhase: string, isDecimal: boolean, customTarget: boolean, convention: string | null | undefined): string | null {
  if (customTarget || isDecimal || convention !== 'milestone-prefixed') return null;
  return canonicalMilestoneId(parseProgressPhaseCell(targetPhase, { convention })?.id ?? '');
}

// #3685: mirror requirementsUpdated's diff-tracking contract — the caller
// (cmdPhaseRemove) used to report `roadmap_updated: true` unconditionally,
// hardcoded regardless of whether this transform actually changed
// ROADMAP.md's content. Returning a real before/after comparison here lets
// the caller report accurately, the same fix #3685 applied to
// `cmdPhaseComplete` and #2640/#2974 already applied to this same function's
// sibling `stateUpdated` flag a few lines below in `cmdPhaseRemove`.
function updateRoadmapAfterPhaseRemoval(
  roadmapPath: string,
  targetPhase: string,
  isDecimal: boolean,
  removedInt: number,
  ctx: ProjectContext,
  customTarget: boolean,
  stableIds: ReadonlySet<string>,
  warnings: string[],
  beforeWrite: (text: string) => void,
): { updated: boolean } {
  return underCallersPlanningLock(() => {
    const originalContent = fs.readFileSync(roadmapPath, 'utf-8');
    let content = originalContent;
    const escaped = escapeRegex(targetPhase);
    // #3572: ROADMAP headings and rows carry the normalized (zero-padded) form
    // of a decimal id — `phase insert 1` writes `### Phase 01.1:` while the
    // user's remove query is usually unpadded (`1.1`) — and integer headings
    // legitimately appear both padded (`02`) and unpadded (`2`). A `0*` prefix
    // makes the token padding-insensitive in both directions without widening
    // to other ids: the token stays anchored between `Phase\s+`/line-start and
    // `:`/whitespace/end, so `0*2` still never matches `Phase 12:`.
    const progressConvention = resolvePhaseIdConvention(ctx);
    // #6643: under `milestone-prefixed` the removed id is one `M-NN` token (`3-02`), read by the Progress owner's cell parser
    // for that convention, so the heading, checklist entry and Progress row of `3-02` are matched by the whole id — never by its
    // leading integer (`3`, which is phase `3-01`'s row too). Each digit segment is zero-pad-insensitive, as the integer id is.
    const milestoneTargetId = milestoneRemovalTargetId(targetPhase, isDecimal, customTarget, progressConvention);
    const padTolerant = customTarget
      ? escaped
      : milestoneTargetId !== null
        ? milestoneTargetId.split('-').map((segment) => `0*${segment}`).join('-')
        : `0*${escaped}`;
    const stableIdentity = (id: string): boolean =>
      stableIds.has((isCustomPhaseId(id) ? id : normalizePhaseName(id)).toLowerCase());

    // SECTION-DELETION (not a section-body edit) — removes the phase's ENTIRE
    // detail section INCLUDING its own heading line. Migrated onto deleteSection
    // (ADR-2143 §4 / markdown-sectionizer T7): it locates the target heading via
    // tokenizeHeadings + this predicate, then splices out the range from that
    // heading's own start through the next heading of the SAME-OR-HIGHER level —
    // whatever that heading's text is. This fixes a data-loss bug in the prior
    // hand-rolled regex, whose lookahead only recognised ANOTHER "Phase N:"
    // heading as a stop boundary: removing the LAST phase in a roadmap left no
    // such heading to stop at, so the lazy `[\s\S]*?` scan ran to EOF and swept
    // away everything after it — including a trailing `## Progress` heading and
    // its tracking table.
    const phaseHeadingRe = new RegExp(
      `^Phase\\s+${padTolerant}${OPTIONAL_PHASE_TAG_SOURCE}\\s*:`,
      'i',
    );
    content = deleteSection(
      content,
      (h) => h.level >= 2 && h.level <= 4 && phaseHeadingRe.test(h.text),
    );
    content = content.replace(
      // The entry prefix is the phase-entry grammar's (#5764): line-anchored, so a
      // mid-line mention of the phase is not deleted. `decorated` keeps the tolerance this
      // delete always had for an entry the readers skip (`- [x] ~~**Phase 2: X**~~`, an emoji).
      new RegExp(`\\n?${phaseEntryPrefixSrc({ decorated: true })}Phase[ \\t]+${padTolerant}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s][^\\n]*`, 'gim'),
      '',
    );
    // ROW-DELETION (not a cell update) — removes the WHOLE Progress-table row
    // for a removed phase via deleteTableRow (ADR-2143 §7 row-removal sibling
    // of updateTableCell). Scoped to the `## Progress` section — mirroring
    // deriveProgressFromRoadmap's read-side scoping (phase-lifecycle.cts) —
    // so a same-numbered row in an earlier, unrelated table (e.g. a
    // `| Phase | Requirements | Count |` table preceding `## Progress`,
    // #2012) is never touched. Matches the row by its FIRST cell only: for an
    // integer removal, a zero-pad-insensitive leading-integer comparison
    // (`01.`, `1.`, `1 `, bare `1` all match phase 1; a decimal sub-phase
    // cell like `2.5` never matches an integer removal); for a decimal
    // removal, the exact decimal token. This replaces the prior regex's
    // `\.?\s` requirement, which silently left a COMPACT unpadded row (e.g.
    // `|2|0/2|Planned|-|`) undeleted — its closing `|` follows the digit with
    // no whitespace to match (#2245 audit) — and which was also unscoped to
    // any particular table.
    // #5762: the slice is the Progress owner's (`editRoadmapProgress`), the write side of the
    // rule every reader uses; `headingless: 'skip'` keeps the pre-owner "no `## Progress`
    // heading, no row delete" (a row delete must not guess a table by column names alone).
    const isCustomId = projectCustomIdTest(originalContent, ctx);
    const isRemovedProgressRow = (row: Record<string, string>): boolean => {
      const firstCellRaw = (Object.values(row)[0] ?? '').trim();
      // #6643: the Progress owner's row finder (`N`, `N.`, `N:`, each with an optional name); a word-prefixed cell
      // (`Phase 4: D`) is deliberately not writable, so it is left as written.
      if (customTarget) return progressPhaseCellRe(escaped).test(firstCellRaw);
      if (isDecimal) return progressPhaseCellRe(padTolerant).test(firstCellRaw);
      // A digit-led cell only (`PHASE_CELL_LEAD_SRC` holds no `Phase` word); an integer removal also takes the rows the
      // readers list by their leading number (`3) C`, `3-setup`).
      if (!new RegExp(`^${PHASE_CELL_LEAD_SRC}\\d`, 'i').test(firstCellRaw)) return false;
      const parsedCell = parseProgressPhaseCell(firstCellRaw, { convention: progressConvention, leadingInteger: true, isCustomId });
      // A whole-number id only: a decimal (`3.1`) or letter-suffixed (`3A`) cell is another phase, not the removed integer.
      if (parsedCell === null) return false;
      // The removed `M-NN` id is the row's whole id, so `3-02` deletes only its own row.
      if (milestoneTargetId !== null) return canonicalMilestoneId(parsedCell.id) === milestoneTargetId;
      if (!/^\d+$/.test(parsedCell.id)) return false;
      return parseInt(parsedCell.id, 10) === removedInt;
    };
    // Another milestone's row of the removed number is not deleted: the row match of `phase complete`.
    const removedMilestone = roadmapParserMod.progressRowMilestone(originalContent, ctx, padTolerant);
    const currentMilestone = roadmapParserMod.progressRowMilestone(originalContent, ctx, null);
    // #6643: removing `N.M` renumbers the later sibling decimals of N (`N.M+1` -> `N.M`, ...) in headings, checklist
    // entries and Progress rows, as `renameDecimalPhases` does their directories; removing integer N renumbers phases above N.
    const decimalTarget = isDecimal && !customTarget ? /^0*(\d+)\.(\d+)$/.exec(targetPhase) : null;
    // A milestone-prefixed `M-NN` removal renumbers nothing (see milestoneRemovalTargetId): the heading, entry and
    // Progress-row passes never match a later `M-NN` id, and the decrement below would shift a later
    // `Depends on: Phase 4-01` and every `NN-MM` plan reference by the removed id's leading integer.
    const renumbersLater = milestoneTargetId === null && !customTarget && (!isDecimal || decimalTarget !== null);
    // When the removed phase's row cannot be told apart, no Progress row is deleted or renumbered, and a warning says so.
    let progressRowAmbiguous = false;
    content = editRoadmapProgress(content, (progressSection) => {
      const found = milestoneRowMatch(progressSection, isRemovedProgressRow, removedMilestone);
      progressRowAmbiguous = found.ambiguous;
      if (found.ambiguous) warnings.push(`Progress table: more than one row has phase ${targetPhase} and it is not known which one belongs to the removed phase, so no row was deleted or renumbered; remove that row by hand${renumbersLater ? ' and renumber the later ones' : ''}`);
      const deleteResult = deleteTableRow(progressSection, found.match);
      return deleteResult.ok ? deleteResult.value : progressSection;
    }, { headingless: 'skip' });
    const renumberToken = (token: string): string => {
      if (decimalTarget === null) return decrementRoadmapPhaseToken(token, removedInt);
      const sibling = /^(0*)(\d+)\.(\d+)$/.exec(token);
      if (sibling === null || parseInt(sibling[2], 10) !== parseInt(decimalTarget[1], 10)) return token;
      const decimal = parseInt(sibling[3], 10);
      return decimal > parseInt(decimalTarget[2], 10) ? `${sibling[1]}${sibling[2]}.${decimal - 1}` : token;
    };
    if (renumbersLater) {
      // #1729: fold an optional pre-colon ( ) tag into the suffix capture so it
      // is re-emitted verbatim — a tagged later phase still gets renumbered.
      // #5007 (Phase 6 / ADR-4910 §8): composes phaseHeadingPrefixSrcFor
      // directly (needs prefix/number/suffix as three separate capture groups
      // for a verbatim in-place rewrite — neither shared owner returns that
      // shape). Two deliberate departures from the design doc's suggested
      // composition, both kept for zero behavior change on this
      // highest-blast-radius site (feeds phase remove's renumber path):
      //   1. The `#{2,4}\s*` heading marker is kept explicit and folded INTO
      //      the prefix capture group — the design's snippet omitted it
      //      entirely (phaseHeadingPrefixSrcFor never includes it; every
      //      caller adds it, e.g. buildPhaseHeadingScanRegex), and the
      //      original group 1 here captured the marker too.
      //   2. No convention argument is threaded (LABEL_ONLY with
      //      convention=undefined), even though phaseHeadingPrefixSrcFor
      //      COULD accept one — this keeps the composed source byte-identical
      //      to the prior `Phase\s+` literal, a deliberate non-widening for
      //      this specific site (unlike cmdPhaseInsert's targetPattern).
      // The number group widens from `\d+(?:\.\d+)?` to the full
      // PHASE_NUMBER_TOKEN_SOURCE (letter suffix + multi-segment decimals) —
      // this is SAFE, not a behavior change: decrementRoadmapPhaseToken's own
      // regex (`^(\d+)(\.\d+)?$`) rejects anything wider and returns the
      // token unchanged, so a heading this widening newly matches (e.g.
      // "Phase 12A:") is written back byte-for-byte unchanged, identical to
      // the pre-migration outcome of the whole regex simply not matching it.
      content = content.replace(
        new RegExp(`(#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY)})(${PHASE_NUMBER_TOKEN_SOURCE})(${OPTIONAL_PHASE_TAG_SOURCE}\\s*:)`, 'gi'),
        (_match, prefix: string, num: string, suffix: string) =>
          `${prefix}${stableIdentity(num) ? num : renumberToken(num)}${suffix}`,
      );
      content = content.replace(
        // `decorated`, as the delete above: a struck-through or emoji entry is renumbered too,
        // or two entries would share one number after the remove. The id is whole (`5.1` is one id), so a
        // decimal entry follows its heading.
        new RegExp(`(${phaseEntryPrefixSrc({ decorated: true })}Phase[ \\t]+)(\\d+(?:\\.\\d+)?)([ \\t]*:|[ \\t]+|(?=\\r?$))`, 'gim'),
        (_match, prefix: string, num: string, suffix: string) =>
          `${prefix}${stableIdentity(num) ? num : renumberToken(num)}${suffix}`,
      );
      // ORDINAL-RENUMBER — CELL EDIT (not row-deletion) — migrated onto
      // updateTableCell (ADR-2143 §7, sibling of the deleteTableRow scoping
      // directly above). The prior whole-document regex
      // `/(\|\s*)(\d+)(\.\s)/g` rewrote ANY `| N. ` cell anywhere in the
      // file — including a same-shaped cell in an UNRELATED, earlier table
      // (e.g. a `| Phase | Requirements | Count |` table, or a decoy table,
      // preceding `## Progress`; #2245-class scoping defect, same family as
      // the row-delete fix above). Scoped here to the `## Progress` section
      // only, mirroring that same section-slice-then-splice-back pattern.
      //
      // Loops because updateTableCell only rewrites the FIRST matching row
      // per call. `processedOrdinalRows` tracks by row INDEX (stable across
      // iterations — this only edits cell content, it never inserts/deletes
      // rows) so an already-decremented row's new value — which may still
      // numerically exceed `removedInt` — is never re-selected and
      // decremented a second time (matching on the row's CURRENT value alone,
      // without this guard, would keep re-firing on each pass).
      //
      // The shape of the cell is `parseProgressPhaseCell`'s (below), not the old
      // digit+dot-space regex, so a `N:` row and a decimal id follow the
      // phase's own heading, which this remove renumbers the same way.
      //
      // updateTableCell hands the callback the TRIMMED, UNESCAPED cell value
      // only, so the row's original leading/trailing alignment padding is
      // recovered by a narrow, anchored lookup within that row's OWN raw
      // line — addressed by ROW INDEX (`matchedRowIndex`, via
      // `findDataRowLine`), not by searching the whole section for content
      // matching the trimmed value (F8 #2245 review: two rows with identical
      // trimmed Phase text, or a row whose already-rewritten new value
      // coincides with another row's pre-edit text, would otherwise resolve
      // to the WRONG row's padding — the first/leftmost content match found).
      // The lookup searches for `escapeCell(current)` (F3 #2245 review: the
      // ESCAPED form, e.g. `Foo \| Bar`) — the raw line always carries the
      // escaped form, so searching for the unescaped `current` would
      // silently fail to find an escaped-pipe cell's own line — preserving
      // every other byte of the row (ADR-2143 §7 byte-parity) while only the
      // digits actually change.
      // #5762: the slice is the Progress owner's; no `## Progress` heading means no renumber.
      content = editRoadmapProgress(content, (progressSection) => {
        if (progressRowAmbiguous) return progressSection;
        let ordinalSection = progressSection;

        // #6643: the cell shape is the Progress owner's grammar (`N.`, `N:`, `N`, a decimal id such as `5.1`), so each such
        // spelling is renumbered in its own spelling. A word-prefixed cell (`Phase 4`) is not writable and is skipped, as is a
        // cell whose id the decrement leaves unchanged (at or below the removed phase, a sentinel id, a multi-segment id).
        // A decorated cell (`**3.** C`, `~~3. C~~`, `[3. C](#p3)`) keeps its decoration around the renumbered id.
        const phaseCellIdRe = new RegExp(`^(${PHASE_CELL_LEAD_SRC})(\\d+(?:\\.\\d+)*)`, 'i');
        const processedOrdinalRows = new Set<number>();
        let matchedRowIndex: number | null = null;

        // #6643: a milestone with its own phase of the removed number is numbered on its own, so its rows stay whole;
        // every other row follows its renumbered phase.
        const namesOther = (cell: string | undefined): boolean =>
          currentMilestone !== null && milestoneCellRelation(cell, currentMilestone) === 'other';
        const ownNumbering: string[] = [];
        updateTableCell(progressSection, (row) => {
          if (namesOther(row['Milestone']) && isRemovedProgressRow(row)) ownNumbering.push(row['Milestone']);
          return false;
        }, 'Phase', (current) => current);
        const keepsNumbers = (cell: string | undefined): boolean =>
          namesOther(cell) && ownNumbering.some((own) => milestoneCellRelation(cell, own) === 'this');

        for (;;) {
          matchedRowIndex = null;
          const cellResult = updateTableCell(
            ordinalSection,
            (row, index) => {
              if (processedOrdinalRows.has(index)) return false;
              const parsed = parseProgressPhaseCell(row['Phase'] ?? '', { convention: progressConvention });
              if (parsed === null || !phaseCellIdRe.test(row['Phase'] ?? '') || stableIdentity(parsed.id)) return false;
              if (keepsNumbers(row['Milestone'])) return false;
              // #3185: the decrement applies the canonical sentinel predicate (SENTINEL_RANGES [0,999]).
              if (renumberToken(parsed.id) === parsed.id) return false;
              processedOrdinalRows.add(index);
              matchedRowIndex = index;
              return true;
            },
            'Phase',
            (current) => {
              const m = phaseCellIdRe.exec(current);
              if (!m) return current;
              const newContent = `${m[1]}${renumberToken(m[2])}${current.slice(m[0].length)}`;
              const targetLine =
                matchedRowIndex === null ? null : findDataRowLine(ordinalSection, matchedRowIndex);
              const padMatch = targetLine
                ? new RegExp(`^[ \\t]*\\|(\\s*)${escapeRegex(escapeCell(current))}(\\s*)\\|`).exec(targetLine)
                : null;
              const leadPad = padMatch ? padMatch[1] : ' ';
              const oldCell = escapeCell(current);
              const newCell = escapeCell(newContent);
              // A renumbered id is never wider than the old one (`10` → `9`, `04` → `3`). A column-aligned table keeps the cell's
              // raw width (the difference goes to the trailing pad); any other table keeps the cell's own trailing pad, as written.
              const basePad = padMatch ? padMatch[2] : ' ';
              const aligned = padMatch !== null && isColumnAlignedTable(firstTableLines(ordinalSection));
              const trailPad = aligned ? basePad + ' '.repeat(Math.max(0, oldCell.length - newCell.length)) : basePad;
              return `${leadPad}${newCell}${trailPad}`;
            },
          );
          if (!cellResult.ok) break;
          ordinalSection = cellResult.value;
        }

        return ordinalSection;
      }, { headingless: 'skip' });
      // Plan references (`NN-MM`) are keyed by the integer phase, which a decimal removal leaves in place.
      if (!isDecimal) {
        content = content.replace(
          /(?<![0-9-])(\d{2})-(\d{2})(?=(?:(?:-[A-Za-z][A-Za-z0-9-]*)?-(?:PLAN|SUMMARY)\.md)|(?![0-9-]))/g,
          (_match, phaseNum: string, planNum: string) =>
            `${stableIdentity(phaseNum) ? phaseNum : decrementRoadmapPaddedPhaseNumber(phaseNum, removedInt)}-${planNum}`,
        );
      }
      // #5007 (Phase 6 / ADR-4910): migrated the "Depends on" bold-field
      // decrement off two hand-rolled regexes — one per bold-placement
      // variant, `**Depends on**: Phase N` and `**Depends on:** Phase N` —
      // onto the PlanningDoc `boldField` read/write seam (`writePlansField`
      // above is the established precedent for this migration shape).
      // `BOLD_FIELD_RE` (planning-document.cts) recognizes BOTH placements
      // as the SAME field label ("Depends on") — `parseBoldFieldLine` strips
      // the token down to its inner text regardless of which side of `**`
      // the colon lands on — so this single loop naturally replaces both
      // regexes with one call site; no variant-specific branching remains.
      // Unlike `writePlansField`'s single `findField` lookup (scoped to one
      // already-isolated phase section), a whole ROADMAP.md can carry a
      // "Depends on" field in EVERY phase's detail section, so this walks
      // every `boldField` node in the whole parsed document whose label is
      // "Depends on" and rewrites each one independently — a
      // representability refusal or absent match on one field leaves that
      // field untouched and never blocks any other field, mirroring the
      // prior regexes' per-occurrence independence. A parse failure or an
      // unreadable-nodes refusal on `serialize` leaves `content` byte-for-
      // byte untouched, the same silent no-op the prior regexes had for any
      // input they didn't match (neither ever threw or warned).
      const dependsOnParsed = parsePlanningDoc(content, 'ROADMAP.md');
      if (dependsOnParsed.ok) {
        let dependsOnDoc = dependsOnParsed.value;
        const dependsOnFieldIds = dependsOnDoc.nodes
          .filter((n) => n.kind === 'boldField' && n.label === 'Depends on')
          .map((n) => n.id);
        for (const fieldId of dependsOnFieldIds) {
          const currentRead = readNode(dependsOnDoc, fieldId);
          if (!currentRead.ok) continue;
          const depMatch = /^(Phase\s+)(\d+(?:\.\d+)?)\b/i.exec(currentRead.value);
          if (!depMatch) continue;
          const [wholeMatch, prefix, num] = depMatch;
          const newValue =
            `${prefix}${stableIdentity(num) ? num : renumberToken(num)}` + currentRead.value.slice(wholeMatch.length);
          if (newValue === currentRead.value) continue;
          const staged = setFieldValue(dependsOnDoc, fieldId, newValue);
          if (staged.ok) dependsOnDoc = staged.value;
        }
        const dependsOnOut = serialize(dependsOnDoc);
        if (dependsOnOut.ok) content = dependsOnOut.value;
      }
    }

    writeRemovalRoadmap(roadmapPath, content, beforeWrite);
    // #3685 / #3691: compare NORMALIZED bytes (what platformWriteSync actually
    // persists), not the raw pre-normalize `content` string, against the raw
    // pre-mutation `originalContent` read above — a raw `!==` here reports a
    // false `true` whenever this transform's regenerated output takes a
    // different-but-equivalent shape than the already-normalized on-disk
    // original (same normalization-order artifact #3685 fixed at
    // cmdMilestoneComplete; see contentChangedAfterNormalize's own doc).
    return { updated: contentChangedAfterNormalize(roadmapPath, originalContent, content) };
  });
}

/**
 * #7521: writes ROADMAP.md as `platformWriteSync` does and returns the text it wrote, which `beforeWrite`
 * gets first. It is not read back: an edit by another program in that instant would count as the
 * command's own, and be undone.
 */
function writeRemovalRoadmap(roadmapPath: string, content: string, beforeWrite: (text: string) => void): string {
  const text = normalizeContent(roadmapPath, content, { prior: markdownWritePrior(roadmapPath) }).content;
  beforeWrite(text);
  platformWriteSync(roadmapPath, text, { verbatim: true });
  return text;
}

/**
 * #7521: the body of a ROADMAP.md rewrite that `phase remove` runs under the planning lock it already
 * holds over its checks and its renames. The lock is not re-entrant, so it is not taken again here.
 */
function underCallersPlanningLock<T>(rewrite: () => T): T {
  return rewrite();
}

interface PhaseRemoveOptions {
  force?: boolean;
  /** When the command started, in ms since the epoch; the moment of the call where none is given (#7521). */
  startedAt?: number;
}

/**
 * #3572: insert `fieldLine` at the start of STATE.md's BODY — immediately after
 * the leading frontmatter block's closing `---` fence — so a body field never
 * lands before the opening fence. The former whole-content prepend
 * (`field + content`) put the line ABOVE the opening `---`, and
 * syncStateFrontmatter then treated the scrambled fence structure as TWO
 * frontmatter blocks, rebuilding a derived one on top of the original
 * (milestone_name from a ROADMAP heading, total_phases counting the removed
 * phase, a stray 'Total Phases: 0' between fences). A file with no leading
 * frontmatter is all body: the field goes to content start, preserving the
 * former behavior for that shape.
 *
 * The block is the one `locateFrontmatterFence` finds (the one fence owner), so this writer
 * and every STATE.md reader agree on where the body starts. The blank line and the field go
 * right after the closing fence line, ended by that line's own line ending — so a CRLF file
 * gains CRLF lines only (#3572 review: a blanket re-join on '\r\n' doubled every carriage
 * return; joining the new lines on a bare '\n' mixed line endings).
 */
function insertStateBodyFieldAtTop(content: string, fieldLine: string): string {
  const fence = locateFrontmatterFence(content);
  if (fence?.closed) {
    const nl = content[fence.closingFenceEnd] === '\r' ? '\r\n' : '\n';
    return `${content.slice(0, fence.closingFenceEnd)}${nl}${nl}${fieldLine}${content.slice(fence.closingFenceEnd)}`;
  }
  // All body: the field is the new first line, ended like the document's first line.
  const firstNewline = content.indexOf('\n');
  return fieldLine + (firstNewline > 0 && content[firstNewline - 1] === '\r' ? '\r\n' : '\n') + content;
}

function renameBracketArtifactFiles(
  phaseDir: string,
  oldId: { project: string; milestone: string; phase: string; subphase?: string },
  newId: { project: string; milestone: string; phase: string; subphase?: string },
  renamedFiles: { from: string; to: string }[],
  renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[],
  move: Mover,
): void {
  const oldToken = bracketArtifactToken(oldId);
  const newToken = bracketArtifactToken(newId);
  for (const file of fs.readdirSync(phaseDir)) {
    if (!isBracketArtifact(oldToken, file)) continue;
    const newFileName = newToken + file.slice(oldToken.length);
    const source = path.join(phaseDir, file);
    const destination = path.join(phaseDir, newFileName);
    if (fs.existsSync(destination)) {
      const displaced = findOrphanedDisplacementName(phaseDir, newFileName);
      if (!displaced) {
        renamedFileCollisions.push({ from: file, to: newFileName, displaced_to: null });
        continue;
      }
      move(destination, path.join(phaseDir, displaced));
      renamedFileCollisions.push({ from: file, to: newFileName, displaced_to: displaced });
    }
    move(source, destination);
    renamedFiles.push({ from: file, to: newFileName });
  }
}

type BracketRoadmapPhaseId = ReturnType<typeof parsePhaseId>;
type BracketRenumberMapping = { oldId: BracketRoadmapPhaseId; newId: BracketRoadmapPhaseId };

/** Whether a bracket removal gives this identity a new number. */
function bracketRemovalRenumbers(
  phase: number,
  subphase: number | undefined,
  removedInt: number,
  removedSubphase: number | undefined,
): boolean {
  if (removedSubphase !== undefined) {
    return phase === removedInt && subphase !== undefined && subphase > removedSubphase;
  }
  return phase > removedInt && !isSentinelPhaseId(phase);
}

/**
 * #4304: the ONE identity mapping shared by the disk rename
 * (renameBracketPhases, below) and the ROADMAP rewrite
 * (updateRoadmapAfterBracketPhaseRemoval) — disk and ROADMAP can never
 * disagree because both consume this same computation instead of each
 * deriving its own. Identities are collected from the same directory scan
 * renameBracketPhases uses to find rename candidates, unioned with every
 * heading/checklist/progress line inside the active milestone's own ranges
 * (primary + Phase Details): a phase can exist in ROADMAP with no directory
 * yet, or on disk with no matching ROADMAP line, and either source alone
 * can miss a decimal sub-phase identity. Both sources are canonical bracket
 * spellings only; cmdPhaseRemove refuses before any mutation while a legacy
 * spelling resolves to an identity this mapping deletes, moves, or lands on
 * (legacySpellingsEntangledWithBracketRemoval). Integer removal maps every phase
 * N > removed to N-1 (a sub-phase's own number is unchanged); sub-phase
 * removal maps every sub-phase S > removed within the target phase to S-1.
 * The result is sorted ascending by phase, then subphase (a bare phase before
 * its own sub-phases), so applying every entry to the same line in sequence
 * never re-matches a value an earlier entry just wrote: each entry's new
 * value is one below its old value, and every entry that could still hold
 * that value as its old value has already run. Bare and sub-phase entries
 * are independent of each other because the rewriters never match a bare
 * id inside a longer sub-phase id (`03` inside `03.01`).
 */
function computeBracketRenumberMapping(
  phasesDir: string,
  roadmapContent: string,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
  context: BracketWriteContext,
  removedInt: number,
  removedSubphase: number | undefined,
): BracketRenumberMapping[] {
  const identities = new Map<string, { phase: number; subphase?: number }>();
  const record = (phase: number, subphase?: number): void => {
    identities.set(`${phase}.${subphase ?? ''}`, { phase, subphase });
  };

  for (const { id } of bracketIdsInContext(phasesDir, context)) {
    record(Number(id.phase), id.subphase === undefined ? undefined : Number(id.subphase));
  }
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(roadmapContent);
  const fencedLineNumbers = fencedRoadmapLineNumbers(roadmapContent);
  for (const line of splitRoadmapLineRecords(roadmapContent)) {
    if (!lineStartsInActiveMilestone(line.start, ranges)) continue;
    if (historicalLineStarts.has(line.start) || fencedLineNumbers.has(line.lineNumber)) continue;
    const { id } = classifyBracketOwnedLine(line.text);
    if (!id || id.project !== context.project || id.milestone !== context.milestone) continue;
    record(Number(id.phase), id.subphase === undefined ? undefined : Number(id.subphase));
  }

  const filtered = [...identities.values()]
    .filter(({ phase, subphase }) => bracketRemovalRenumbers(phase, subphase, removedInt, removedSubphase));

  filtered.sort((a, b) => (a.phase - b.phase) || ((a.subphase ?? 0) - (b.subphase ?? 0)));

  return filtered.map(({ phase, subphase }) => ({
    oldId: bracketPhaseId(context, phase, subphase),
    newId: removedSubphase !== undefined
      ? bracketPhaseId(context, phase, (subphase as number) - 1)
      : bracketPhaseId(context, phase - 1, subphase),
  }));
}

/**
 * CommonMark fence exclusion shared by bracket removal's inventory and
 * pre-mutation ownership guard. A fenced heading/checklist is documentation,
 * never evidence about the live phase tree. Unclosed fences own through EOF.
 */
function fencedRoadmapLineNumbers(content: string): Set<number> {
  const fenced = new Set<number>();
  const rawLines = content.split('\n');
  for (const block of scanFencedBlocks(rawLines)) {
    const lastIndex = block.closeLineIdx === -1 ? rawLines.length - 1 : block.closeLineIdx;
    for (let index = block.openLineIdx; index <= lastIndex; index++) {
      fenced.add(index + 1);
    }
  }
  return fenced;
}

type RoadmapDetailsTag = {
  offset: number;
  end: number;
  lineStart: number;
  closing: boolean;
  depthBefore: number;
  depthAfter: number;
};

type RoadmapDetailsBlock = {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  text: string;
};

/**
 * #4304: single fence-aware details-container tracker for bracket writers.
 * Every real tag carries its nesting depth before and after the tag, and every
 * matched block spans its own opening through the corresponding close. A
 * nested close therefore cannot terminate its enclosing block. Unclosed
 * blocks still contribute depth to the tag stream so deletion stays bounded.
 */
function trackRoadmapDetails(content: string): {
  tags: RoadmapDetailsTag[];
  blocks: RoadmapDetailsBlock[];
} {
  const lines = splitRoadmapLineRecords(content);
  const fencedLineNumbers = fencedRoadmapLineNumbers(content);
  const tags: RoadmapDetailsTag[] = [];
  const blocks: RoadmapDetailsBlock[] = [];
  const stack: RoadmapDetailsTag[] = [];
  const detailsTagRe = /<\/?details\b[^>]*>/gi;
  let lineIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = detailsTagRe.exec(content)) !== null) {
    while (lineIndex + 1 < lines.length && lines[lineIndex + 1].start <= match.index) lineIndex += 1;
    const line = lines[lineIndex];
    if (!line || fencedLineNumbers.has(line.lineNumber)) continue;

    const closing = /^<\/details\b/i.test(match[0]);
    const depthBefore = stack.length;
    let opening: RoadmapDetailsTag | undefined;
    if (closing) opening = stack.pop();
    const tag: RoadmapDetailsTag = {
      offset: match.index,
      end: match.index + match[0].length,
      lineStart: line.start,
      closing,
      depthBefore,
      depthAfter: stack.length + (closing ? 0 : 1),
    };
    if (!closing) stack.push(tag);
    tags.push(tag);

    if (opening) {
      blocks.push({
        start: opening.offset,
        end: tag.end,
        startLine: opening.lineStart,
        endLine: tag.lineStart,
        text: content.slice(opening.offset, tag.end),
      });
    }
  }
  return { tags, blocks };
}

/**
 * #4304: does the bracket phase about to be removed (an
 * INTEGER phase, never a subphase itself — `phase remove NN.SS` is a
 * different, unaffected path) still have its own sub-phases?
 * `computeBracketRenumberMapping`'s own filter only ever maps
 * `phase > removedInt` — the removed phase's OWN sub-phases (`phase ===
 * removedInt`) are never mapped, deleted, or reported — so removing an
 * integer phase that still has sub-phases left them orphaned on disk and
 * in ROADMAP while the NEXT phase's sub-phases renumbered onto the SAME
 * identities, manufacturing duplicates. Scans the two sources
 * computeBracketRenumberMapping unions (the canonical directory scan, and
 * every heading/checklist/progress line outside CommonMark fences and inside
 * the active milestone's own ranges), plus the legacy-spelled child
 * directories the active reader resolves, which the mapping never
 * inventories. A child spelled either way refuses here; a legacy spelling of
 * any other identity the removal moves is refused by
 * legacySpellingsEntangledWithBracketRemoval.
 */
function bracketPhaseOwnSubphases(
  phasesDir: string,
  roadmapContent: string,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
  context: BracketWriteContext,
  targetInt: number,
): BracketRoadmapPhaseId[] {
  const bySubphase = new Map<number, BracketRoadmapPhaseId>();
  const record = (phase: number, subphase?: number): void => {
    if (phase === targetInt && subphase !== undefined) {
      bySubphase.set(subphase, bracketPhaseId(context, phase, subphase));
    }
  };
  for (const { id } of bracketIdsInContext(phasesDir, context)) {
    record(Number(id.phase), id.subphase === undefined ? undefined : Number(id.subphase));
  }
  // #4304: bracketIdsInContext skips names outside the
  // canonical bracket grammar, but the reader also resolves migration-window
  // legacy children such as `CK-02.1-child`, and the allocator already
  // reserves them (readerResolvableBracketDirectoryPhaseNumber). Inventory
  // that same universe the same way: take each directory's own key and keep
  // a sub-phase of the target only when the active bracket reader resolves
  // that directory for that key. `record` dedupes canonical children.
  for (const dir of readSubdirectories(phasesDir, true)) {
    const [phasePart, subphasePart, ...rest] = phaseKeyFromDir(dir, 'bracket').split('.');
    if (rest.length > 0 || subphasePart === undefined) continue;
    if (!/^\d+$/.test(phasePart) || !/^\d+$/.test(subphasePart)) continue;
    if (Number(phasePart) !== targetInt) continue;
    const key = `${phasePart}.${subphasePart}`;
    if (!matchPhaseDirs([dir], key, 'bracket', context).matches.includes(dir)) continue;
    record(targetInt, Number(subphasePart));
  }
  const roadmapLines = splitRoadmapLineRecords(roadmapContent);
  const fencedLineNumbers = fencedRoadmapLineNumbers(roadmapContent);
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(roadmapContent);
  for (const line of roadmapLines) {
    if (!lineStartsInActiveMilestone(line.start, ranges)) continue;
    if (fencedLineNumbers.has(line.lineNumber) || historicalLineStarts.has(line.start)) continue;
    const { id } = classifyBracketOwnedLine(line.text);
    if (!id || id.project !== context.project || id.milestone !== context.milestone) continue;
    record(Number(id.phase), id.subphase === undefined ? undefined : Number(id.subphase));
  }
  return [...bySubphase.keys()].sort((a, b) => a - b).map((s) => bySubphase.get(s)!);
}

/**
 * #4304: identify ROADMAP lines owned by historical milestone sections.
 * A `<details>` block is historical only when the roadmap reader's own
 * closed-summary classifier says it is; an active collapsed phase list stays
 * live. Outside details, a reader-recognized CLOSED/ARCHIVED/SHIPPED milestone
 * heading owns the section through the next reader-recognized milestone
 * heading at the same or shallower level. Headings come from tokenizeHeadings,
 * so fenced examples are neither historical markers nor section resets.
 * Recognition is imported from the window locator's milestone-vs-phase
 * grammar before the marker predicate is applied, so an ordinary phase title
 * containing FAILED or ✅ never opens or resets a historical section.
 *
 * Details membership comes from the shared fence-aware depth tracker, so every
 * line remains archived while any enclosing details block is a closed
 * milestone archive. This classifier is consumed by both the active-window
 * safety guard and bracket removal's rewrite pass. Historical lines are
 * evidence of neither an active-window mismatch nor a reference that removal
 * may rewrite or delete.
 */
function archivedOrClosedMilestoneLineStarts(content: string): Set<number> {
  const historical = new Set<number>();
  const headingsByOffset = new Map(tokenizeHeadings(content).map((heading) => [heading.offset, heading]));
  const fencedLineNumbers = fencedRoadmapLineNumbers(content);
  const lines = splitRoadmapLineRecords(content);
  const details = trackRoadmapDetails(content);
  const historicalDetailsLineStarts = new Set<number>();
  for (const block of details.blocks) {
    if (!isClosedMilestoneDetails(block.text)) continue;
    for (const line of lines) {
      if (line.start >= block.startLine && line.start <= block.endLine) {
        historicalDetailsLineStarts.add(line.start);
      }
    }
  }
  const detailsTagsByLine = new Map<number, RoadmapDetailsTag[]>();
  for (const tag of details.tags) {
    const lineTags = detailsTagsByLine.get(tag.lineStart) ?? [];
    lineTags.push(tag);
    detailsTagsByLine.set(tag.lineStart, lineTags);
  }
  let detailsDepth = 0;
  let closedHeadingLevel = 0;
  for (const line of lines) {
    const fenced = fencedLineNumbers.has(line.lineNumber);
    const lineTags = detailsTagsByLine.get(line.start) ?? [];
    const insideDetails = detailsDepth > 0 || lineTags.some((tag) => !tag.closing);
    if (historicalDetailsLineStarts.has(line.start) || closedHeadingLevel > 0) historical.add(line.start);
    if (lineTags.length > 0) detailsDepth = lineTags[lineTags.length - 1].depthAfter;
    if (insideDetails) {
      continue;
    }
    if (fenced) {
      continue;
    }
    const heading = headingsByOffset.get(line.start);
    if (heading) {
      const level = heading.level;
      const milestoneHeading = isRecognizedMilestoneHeading(heading.text, level);
      if (milestoneHeading && closedHeadingLevel && level <= closedHeadingLevel) closedHeadingLevel = 0;
      if (!closedHeadingLevel && milestoneHeading && isClosedMilestoneHeading(heading.text)) {
        closedHeadingLevel = level;
      }
    }
    if (closedHeadingLevel > 0) historical.add(line.start);
  }
  return historical;
}

/**
 * #4304: a pre-mutation SAFETY CHECK, not a fix to the read
 * side's own window selection (mislocating the active window is PR-6 /
 * #4751 territory — this function does not touch that). When the read side
 * mislocates the active milestone window — a non-closed heading carrying
 * the active version token sits BEFORE the real milestone heading ("##
 * Goals for v2.0"), a document-level Progress heading placed before the
 * milestone heading, or no milestone heading exists at all — the checklist/
 * heading rewrite loop in `updateRoadmapAfterBracketPhaseRemoval` never
 * reaches the target's REAL heading/checklist lines, because they sit
 * outside `ranges`. Nothing downstream of that silently-empty rewrite stops
 * the destructive directory delete/rename that already ran by the time the
 * ROADMAP rewrite would have reported the mismatch, so the command "succeeds"
 * with an empty report while the target's heading and checklist survive
 * beside the sibling renumbered onto its old identity.
 *
 * Scans the WHOLE document outside CommonMark fences (not `ranges` — the
 * located window is exactly
 * what is in question) for the target's own heading/checklist lines via the
 * SAME classifier (`classifyBracketOwnedLine`) the rewrite loop uses. If at
 * least one is found and NONE of them fall inside the located `ranges`
 * (primary or details) — including when `ranges` is null, i.e. no milestone
 * window was located at all — the target is misplaced relative to what the
 * read side thinks is active, and the caller must refuse before touching
 * disk. A target correctly inside `ranges` (the overwhelmingly common case)
 * returns null immediately; this never widens or narrows behavior for a
 * correctly-located window.
 */
function bracketOwnedLineOutsideActiveWindow(
  content: string,
  targetId: BracketRoadmapPhaseId,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
): { outside: { lineNumber: number; text: string } | null; hasLiveTarget: boolean } {
  // Heading deletion (`deleteSection`, scoped to `preDeleteRanges`) and
  // checklist-row deletion (the per-line loop, gated on `active`) are two
  // INDEPENDENT scoped operations in `updateRoadmapAfterBracketPhaseRemoval`
  // — a degenerate window can legitimately contain one kind of owned line
  // while missing the other (with no milestone heading, the version-less
  // bracket fallback selects the first PHASE heading as if it were the milestone heading, so
  // the resulting window happens to span every later phase HEADING to EOF
  // while the checklist bullets — which sit ABOVE that heading — are still
  // entirely outside it). Finding the heading safely inside must never mask
  // a checklist row that is not, or vice versa: track each kind separately.
  let headingInside = false;
  let checklistInside = false;
  let firstOutsideHeading: { lineNumber: number; text: string } | null = null;
  let firstOutsideChecklist: { lineNumber: number; text: string } | null = null;
  // #4304: a line archived inside <details> or sitting under a CLOSED milestone
  // heading (isClosedMilestoneHeading — the SAME predicate
  // currentMilestoneRawRanges itself uses to skip a closed heading when
  // selecting the active one) is a SHIPPED milestone's own line — never
  // evidence the ACTIVE window is mislocated. Same-code point releases
  // (milestoneToken folds v2.0/v2.1 to one bracket id) legitimately carry
  // the same [CODE.MM] NN identity in both the shipped archive/section and
  // the active phase's heading-only entry (exactly what `phase add` writes,
  // with no checklist bullet of its own) — this never widens what counts as
  // OUTSIDE, only narrows which OUTSIDE lines count as evidence.
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(content);
  const fencedLineNumbers = fencedRoadmapLineNumbers(content);
  for (const line of splitRoadmapLineRecords(content)) {
    if (fencedLineNumbers.has(line.lineNumber)) continue;
    const owned = classifyBracketOwnedLine(line.text);
    if (!owned.id || (owned.kind !== 'heading' && owned.kind !== 'checklist')) continue;
    if (!sameBracketPhaseId(owned.id, targetId)) continue;
    const insideActive = Boolean(
      ranges
      && ((line.start >= ranges.primary.start && line.start < ranges.primary.end)
        || (ranges.details !== null
          && line.start >= ranges.details.start && line.start < ranges.details.end)),
    );
    if (historicalLineStarts.has(line.start)) continue;
    if (owned.kind === 'heading') {
      if (insideActive) headingInside = true;
      else if (!firstOutsideHeading) firstOutsideHeading = { lineNumber: line.lineNumber, text: line.text.trim() };
    } else {
      if (insideActive) checklistInside = true;
      else if (!firstOutsideChecklist) firstOutsideChecklist = { lineNumber: line.lineNumber, text: line.text.trim() };
    }
  }
  const outside = firstOutsideHeading && !headingInside ? firstOutsideHeading
    : firstOutsideChecklist && !checklistInside ? firstOutsideChecklist : null;
  return { outside, hasLiveTarget: headingInside || checklistInside };
}

type BracketRenameCandidate = {
  item: { dir: string; id: BracketRoadmapPhaseId; slug: string };
  newId: BracketRoadmapPhaseId;
  newDirName: string;
};

function bracketRenameCandidates(
  phasesDir: string,
  context: BracketWriteContext,
  mapping: BracketRenumberMapping[],
): BracketRenameCandidate[] {
  const mappingKey = (phase: unknown, subphase: unknown): string =>
    `${Number(phase)}.${subphase === undefined ? '' : Number(subphase)}`;
  const byKey = new Map<string, BracketRoadmapPhaseId>();
  for (const { oldId, newId } of mapping) byKey.set(mappingKey(oldId.phase, oldId.subphase), newId);

  return bracketIdsInContext(phasesDir, context)
    .filter(({ id }) => byKey.has(mappingKey(id.phase, id.subphase)))
    .sort((a, b) => {
      const phaseDelta = Number(a.id.phase) - Number(b.id.phase);
      return phaseDelta !== 0
        ? phaseDelta
        : Number(a.id.subphase ?? 0) - Number(b.id.subphase ?? 0);
    })
    .map((item) => {
      const newId = byKey.get(mappingKey(item.id.phase, item.id.subphase))!;
      return { item, newId, newDirName: toDir(newId, item.slug) };
    });
}

function assertBracketRenameDestinationsSafe(
  phasesDir: string,
  context: BracketWriteContext,
  mapping: BracketRenumberMapping[],
  targetDir: string | null,
): void {
  const occupied = new Set(readSubdirectories(phasesDir));
  if (targetDir !== null) occupied.delete(targetDir);
  for (const { item, newDirName } of bracketRenameCandidates(phasesDir, context, mapping)) {
    // Simulate the same ascending sequence the rename loop will apply. A
    // destination is free only after its target or earlier source vacates it.
    assertPhaseDirectoryDestinationSafe(phasesDir, newDirName, 'renumber into', occupied);
    occupied.delete(item.dir);
    occupied.add(newDirName);
  }
}

function renameBracketPhases(
  phasesDir: string,
  context: BracketWriteContext,
  mapping: BracketRenumberMapping[],
  move: Mover,
): {
  renamedDirs: { from: string; to: string }[];
  renamedFiles: { from: string; to: string }[];
  renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[];
} {
  const renamedDirs: { from: string; to: string }[] = [];
  const renamedFiles: { from: string; to: string }[] = [];
  const renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[] = [];

  for (const { item, newId, newDirName } of bracketRenameCandidates(phasesDir, context, mapping)) {
    // Recheck immediately before the rename as well as cmdPhaseRemove's
    // pre-mutation pass, closing the validation-to-use gap within this loop.
    // #7521: thrown, not printed: the caller undoes what was renamed and reports it all in one message.
    assertPhaseDirectoryDestinationSafe(phasesDir, newDirName, 'renumber into', undefined, (message) => {
      throw new Error(message);
    });
    move(path.join(phasesDir, item.dir), path.join(phasesDir, newDirName));
    renamedDirs.push({ from: item.dir, to: newDirName });
    renameBracketArtifactFiles(
      path.join(phasesDir, newDirName),
      item.id,
      newId,
      renamedFiles,
      renamedFileCollisions,
      move,
    );
  }

  return { renamedDirs, renamedFiles, renamedFileCollisions };
}

interface BracketRoadmapRewriteResult {
  updated: boolean;
  roadmapLinesRewritten: number;
  referencesLeftUntouched: number[];
}

interface RoadmapLineRecord {
  text: string;
  eol: string;
  start: number;
  lineNumber: number;
}

type BracketOwnedLine = {
  kind: 'heading' | 'checklist' | 'progress' | 'other';
  id: BracketRoadmapPhaseId | null;
};

const BRACKET_OWNED_PHASE_INTRO_SRC = phaseHeadingPrefixSrcFor(
  PHASE_HEADING_BASELINE.LABEL_ONLY,
  'bracket',
  true,
);
const BRACKET_OWNED_PHASE_TOKEN_CAPTURE_SRC = `(${PHASE_NUMBER_TOKEN_SOURCE})`;
const BRACKET_OWNED_TAG_SRC = '(?:[ \\t]*\\([^)\\r\\n]{0,200}\\))?';
// #4304: every reader compiles BRACKET_OWNED_PHASE_INTRO_SRC's
// own source (phaseHeadingPrefixSrcFor's bracket alternative) with the `i`
// flag — `BRACKET_PROJECT_CODE_SRC` is deliberately spelled `[A-Z]...` on the
// understanding that recognition folds case at compile time, never in the
// source. The owned-line expressions below compile it with that same flag;
// compiled with no flags at all, `[ck.02] 02:`,
// `[CK.02] phase 02:` and `[CK.02] PHASE 02:` (case variants the read
// grammar and `phase insert`/`phase add` accept) would
// never classify as owned lines here. Headings and progress cells still compile
// this source locally; checklist rows route through parsePhaseChecklistLine,
// the same semantic reader used by init manager.
const BRACKET_HEADING_LINE_RE = new RegExp(
  `^ {0,3}#{2,4}[ \\t]*${BRACKET_OWNED_PHASE_INTRO_SRC}`
  + `${BRACKET_OWNED_PHASE_TOKEN_CAPTURE_SRC}${BRACKET_OWNED_TAG_SRC}[ \\t]*:`,
  'i',
);
const BRACKET_CELL_ID_RE = new RegExp(
  `^${BRACKET_OWNED_PHASE_INTRO_SRC}${BRACKET_OWNED_PHASE_TOKEN_CAPTURE_SRC}`
  + `${BRACKET_OWNED_TAG_SRC}(?:[ \\t]*:|[ \\t]|$)`,
  'i',
);

function splitRoadmapLineRecords(content: string): RoadmapLineRecord[] {
  const records: RoadmapLineRecord[] = [];
  const lineRe = /([^\r\n]*)(\r\n|\n|$)/g;
  let match: RegExpExecArray | null;
  let lineNumber = 1;
  while ((match = lineRe.exec(content)) !== null) {
    if (match[0] === '') break;
    records.push({
      text: match[1],
      eol: match[2],
      start: match.index,
      lineNumber,
    });
    lineNumber += 1;
  }
  return records;
}

function phaseIdFromOwnedParts(
  bracketId: string | undefined,
  phaseNumber: string | undefined,
): BracketRoadmapPhaseId | null {
  if (!bracketId || !phaseNumber) return null;
  try {
    // #4304: parsePhaseId's own display-form regex requires an
    // uppercase project code and checks canonicality by requiring the
    // re-rendered id to be byte-equal to the input, so a lowercase capture
    // from the case-insensitive owned-line regexes above (`[ck.02]
    // 02:`) would throw here and classify as "not owned", the
    // identity-recognition gap `foldBracketId`'s own doc comment in
    // phase-id.cts warns about ("fold before any identity operation; never
    // fold for display"). This is an identity operation.
    //
    // #4304: the captured NUMBER needs the exact same
    // treatment. BRACKET_OWNED_PHASE_TOKEN_CAPTURE_SRC is deliberately
    // TOLERANT (PHASE_NUMBER_TOKEN_SOURCE, the read side's own grammar) so it
    // captures "2", "002", and "02.1" — the same non-canonical spellings
    // `roadmap get-phase`/`analyze`/`validate`, `phase insert` and
    // `phase add` treat as real phases, but parsePhaseId's
    // canonicality check (render(parse(x)) === x) throws on every one of
    // them, so without this step the line would classify as 'other' and its
    // owning heading/checklist/progress row would never be recognized.
    // Canonicalize through the SAME adapter the bare-token argument path
    // uses (phase-id-display's `phaseToken`, per-segment pad2) BEFORE
    // parsePhaseId, exactly as `canonicalizeBracketPhaseArgument` already
    // does for a CLI argument. A token phaseToken cannot canonicalize (a
    // legacy M-NN letter suffix) falls through unchanged, which still fails
    // parsePhaseId's own grammar precisely as before — this only widens
    // acceptance to spellings phaseToken itself accepts.
    const canonicalNumber = phaseToken(phaseNumber) ?? phaseNumber;
    return parsePhaseId(`[${foldBracketId(bracketId)}] ${canonicalNumber}`);
  } catch {
    return null;
  }
}

function phaseIdFromOwnedLineMatch(match: RegExpExecArray | null): BracketRoadmapPhaseId | null {
  return phaseIdFromOwnedParts(match?.[1], match?.[2]);
}

function classifyBracketOwnedLine(line: string): BracketOwnedLine {
  const headingId = phaseIdFromOwnedLineMatch(BRACKET_HEADING_LINE_RE.exec(line));
  if (headingId) return { kind: 'heading', id: headingId };

  const checklist = parsePhaseChecklistLine(line, 'bracket');
  const checklistId = phaseIdFromOwnedParts(checklist?.bracketId, checklist?.phaseToken);
  if (checklistId) return { kind: 'checklist', id: checklistId };

  if (/^[ \t]*\|/.test(line)) {
    const firstCell = splitTableRow(line)[0]?.replace(/^\*\*(.*)\*\*$/, '$1') ?? '';
    const progressId = phaseIdFromOwnedLineMatch(BRACKET_CELL_ID_RE.exec(firstCell));
    if (progressId) return { kind: 'progress', id: progressId };
  }

  return { kind: 'other', id: null };
}

function sameBracketPhaseId(a: BracketRoadmapPhaseId, b: BracketRoadmapPhaseId): boolean {
  return a.project === b.project
    && a.milestone === b.milestone
    && a.phase === b.phase
    && a.subphase === b.subphase;
}

type LegacyRemovalTargetEvidence = {
  directories: string[];
  headings: string[];
};

/**
 * A bracket removal may share the live tree with migration-window legacy
 * spellings, but it must never mutate that legacy identity indirectly by
 * renumbering later bracket phases onto it. This check covers a target that
 * resolves only to legacy spellings; legacySpellingsEntangledWithBracketRemoval
 * covers a legacy spelling of any other identity the removal moves. Resolve both
 * directory and heading evidence before any write. `matchPhaseDirs` owns legacy directory selection;
 * `BRACKET_HEADING_LINE_RE` owns the reader-tolerant heading grammar and its
 * legacy `Phase N:` alternative. A real, non-historical bracket heading for the
 * target makes this an ordinary bracket removal even when legacy siblings are
 * also present.
 */
function legacyOnlyBracketRemovalTarget(
  subdirs: string[],
  roadmapContent: string,
  targetPhase: string,
  targetId: BracketRoadmapPhaseId,
  hasBracketDirectory: boolean,
): LegacyRemovalTargetEvidence | null {
  const legacyNormalized = normalizePhaseName(targetPhase);
  const legacyDirectories = matchPhaseDirs(subdirs, legacyNormalized).matches.filter((dir) => {
    try {
      parsePhaseId(dir);
      return false;
    } catch {
      return true;
    }
  });

  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(roadmapContent);
  const legacyHeadings: string[] = [];
  let hasBracketHeading = false;
  for (const heading of tokenizeHeadings(roadmapContent)) {
    if (heading.level < 2 || heading.level > 4) continue;
    const headingLine = '#'.repeat(heading.level) + ' ' + heading.text;
    const owned = classifyBracketOwnedLine(headingLine);
    if (owned.kind === 'heading' && owned.id) {
      if (!historicalLineStarts.has(heading.offset) && sameBracketPhaseId(owned.id, targetId)) {
        hasBracketHeading = true;
      }
      continue;
    }

    // The shared bracket selector includes the legacy `Phase N:` alternative.
    // If classification did not yield a bracket id, capture that alternative's
    // numeric token and compare it through the same writer canonicalizer.
    const legacyMatch = BRACKET_HEADING_LINE_RE.exec(headingLine);
    const canonicalNumber = legacyMatch?.[2] ? phaseToken(legacyMatch[2]) : null;
    const targetNumber = targetId.subphase ? `${targetId.phase}.${targetId.subphase}` : targetId.phase;
    if (canonicalNumber === targetNumber) legacyHeadings.push(headingLine);
  }

  if (hasBracketDirectory || hasBracketHeading) return null;
  if (legacyDirectories.length === 0 && legacyHeadings.length === 0) return null;
  return { directories: legacyDirectories, headings: legacyHeadings };
}

type EntangledLegacySpelling = {
  kind: 'directory' | 'heading';
  spelling: string;
  id: BracketRoadmapPhaseId;
};

/**
 * #4304: legacy spellings the active bracket reader resolves to an identity
 * this removal deletes, renumbers, or renumbers onto. The removal renames only
 * canonical bracket directories and rewrites only bracket-owned ROADMAP lines
 * (the inventory computeBracketRenumberMapping unions), so such a spelling
 * would keep its old number: orphaned, or read as whichever phase lands on
 * that number. Integer removal moves whole phases, so a spelling counts when
 * its phase number is the target's or any mapped phase's, old or new, which
 * also covers a legacy sub-phase under a moving parent. Sub-phase removal
 * compares full identities. A legacy phase outside that set keeps a number
 * nothing claims after the removal, so it does not block it.
 *
 * Directories are inventoried the way the allocator and the removal guard for
 * the target's own sub-phases do: each non-canonical directory's
 * `phaseKeyFromDir` key, kept only when `matchPhaseDirs` resolves the directory
 * for that key. Headings use legacyOnlyBracketRemovalTarget's recognition,
 * limited to the active milestone's own non-historical lines.
 */
function legacySpellingsEntangledWithBracketRemoval(
  phasesDir: string,
  roadmapContent: string,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
  context: BracketWriteContext,
  removedInt: number,
  removedSubphase: number | undefined,
  mapping: BracketRenumberMapping[],
): EntangledLegacySpelling[] {
  const identityKey = (phase: number, subphase?: number): string => `${phase}.${subphase ?? ''}`;
  const movingPhases = new Set<number>([removedInt]);
  const movingIdentities = new Set<string>([identityKey(removedInt, removedSubphase)]);
  for (const { oldId, newId } of mapping) {
    for (const id of [oldId, newId]) {
      const subphase = id.subphase === undefined ? undefined : Number(id.subphase);
      movingPhases.add(Number(id.phase));
      movingIdentities.add(identityKey(Number(id.phase), subphase));
    }
  }
  const entangled = (phase: number, subphase: number | undefined): boolean => (
    removedSubphase === undefined
      ? movingPhases.has(phase)
      : subphase !== undefined && movingIdentities.has(identityKey(phase, subphase))
  );
  const numericIdentity = (token: string): { phase: number; subphase?: number } | null => {
    const [phasePart, subphasePart, ...rest] = token.split('.');
    if (rest.length > 0 || !/^\d+$/.test(phasePart)) return null;
    if (subphasePart !== undefined && !/^\d+$/.test(subphasePart)) return null;
    const phase = Number(phasePart);
    if (isSentinelPhaseId(phase)) return null;
    return subphasePart === undefined ? { phase } : { phase, subphase: Number(subphasePart) };
  };

  const found: EntangledLegacySpelling[] = [];
  for (const dir of readSubdirectories(phasesDir, true)) {
    try {
      parsePhaseId(dir);
      continue;
    } catch {
      // Not canonical bracket grammar: a migration-window legacy spelling.
    }
    const key = phaseKeyFromDir(dir, 'bracket');
    const identity = numericIdentity(key);
    if (!identity || !entangled(identity.phase, identity.subphase)) continue;
    if (!matchPhaseDirs([dir], key, 'bracket', context).matches.includes(dir)) continue;
    found.push({ kind: 'directory', spelling: dir, id: bracketPhaseId(context, identity.phase, identity.subphase) });
  }

  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(roadmapContent);
  for (const heading of tokenizeHeadings(roadmapContent)) {
    if (heading.level < 2 || heading.level > 4) continue;
    if (!lineStartsInActiveMilestone(heading.offset, ranges) || historicalLineStarts.has(heading.offset)) continue;
    const headingLine = '#'.repeat(heading.level) + ' ' + heading.text;
    if (classifyBracketOwnedLine(headingLine).id) continue;
    const legacyMatch = BRACKET_HEADING_LINE_RE.exec(headingLine);
    const canonicalNumber = legacyMatch?.[2] ? phaseToken(legacyMatch[2]) : null;
    const identity = canonicalNumber ? numericIdentity(canonicalNumber) : null;
    if (!identity || !entangled(identity.phase, identity.subphase)) continue;
    found.push({ kind: 'heading', spelling: headingLine, id: bracketPhaseId(context, identity.phase, identity.subphase) });
  }
  return found;
}

/** Name a legacy spelling, the bracket identity it resolves to, and its bracket form. */
function describeEntangledLegacySpelling({ kind, spelling, id }: EntangledLegacySpelling): string {
  return kind === 'directory'
    ? `directory ${JSON.stringify(spelling)} is ${renderPhaseId(id)} (bracket prefix ${JSON.stringify(bracketDirPrefix(id))})`
    : `heading ${JSON.stringify(spelling)} is ${renderPhaseId(id)}`;
}

/**
 * Classify a fence-excluded heading token through the roadmap reader's shared
 * bracket-plus-legacy phase-entry predicate, then decide whether it names a
 * phase other than the selected removal target. Bracket headings retain their
 * full project+milestone identity; a bare numeric `Phase NN:` heading is
 * compared in the active target context. A reader-recognized custom legacy id
 * cannot equal a numeric bracket target and is therefore distinct.
 */
function isDistinctReaderPhaseHeading(
  heading: ReturnType<typeof tokenizeHeadings>[number],
  targetId: BracketRoadmapPhaseId,
): boolean {
  if (heading.level < 2 || heading.level > 4) return false;
  if (!isPhaseEntryHeading(heading.text, 'bracket')) return false;

  const headingLine = '#'.repeat(heading.level) + ' ' + heading.text;
  const owned = classifyBracketOwnedLine(headingLine);
  if (owned.kind === 'heading' && owned.id) return !sameBracketPhaseId(owned.id, targetId);

  const numericMatch = BRACKET_HEADING_LINE_RE.exec(headingLine);
  const canonicalNumber = numericMatch?.[2] ? phaseToken(numericMatch[2]) : null;
  if (!canonicalNumber) return true;
  const [phase, subphase] = canonicalNumber.split('.');
  return phase !== targetId.phase || subphase !== targetId.subphase;
}

function dashBracketPhaseId(id: BracketRoadmapPhaseId): string {
  return `${id.project}.${id.milestone}-${id.phase}${id.subphase ? `.${id.subphase}` : ''}`;
}

/** The `PP[.SS][-LL]` tail of a rendered bracket phase id — renderPhaseId minus its milestone-bracket prefix. */
function bracketPhaseNumberSrc(id: BracketRoadmapPhaseId): string {
  return renderPhaseId(id).slice(renderMilestoneId(id).length + 1);
}

function replaceQualifiedBracketReference(
  line: string,
  oldId: BracketRoadmapPhaseId,
  newId: BracketRoadmapPhaseId,
): string {
  const boundary = 'A-Za-z0-9.-';
  const newNumber = bracketPhaseNumberSrc(newId);
  const oldDisplay = renderPhaseId(oldId);
  const qualified = tokenizePhaseDependencyReferences(line, 'bracket')
    .filter((token) => {
      if (token.kind !== 'qualified' || token.token !== oldDisplay) return false;
      const before = token.referenceStart === undefined ? '' : line[token.referenceStart - 1] ?? '';
      const after = line[token.end] ?? '';
      return !new RegExp(`[${boundary}]`).test(before) && !new RegExp(`[${boundary}]`).test(after);
    })
    .sort((a, b) => b.start - a.start);
  let rewritten = line;
  for (const token of qualified) {
    rewritten = rewritten.slice(0, token.start) + newNumber + rewritten.slice(token.end);
  }
  const oldDash = dashBracketPhaseId(oldId);
  const newDash = dashBracketPhaseId(newId);
  return rewritten.replace(
    new RegExp(`(?<![${boundary}])${escapeRegex(oldDash)}(?![${boundary}])`, 'g'),
    () => newDash,
  );
}

function replaceBareBracketArtifactReference(
  line: string,
  oldId: BracketRoadmapPhaseId,
  newId: BracketRoadmapPhaseId,
): string {
  const oldToken = bracketArtifactToken(oldId);
  const newToken = bracketArtifactToken(newId);
  const filename = `${escapeRegex(oldToken)}-\\d{2}`
    + '(?:-[A-Za-z][A-Za-z0-9-]*)?-(?:PLAN|SUMMARY)\\.md';
  return line.replace(
    new RegExp(`(?<![A-Za-z0-9_./-])${filename}(?![A-Za-z0-9_.-])`, 'g'),
    (match) => newToken + match.slice(oldToken.length),
  );
}

function lineStartsInActiveMilestone(
  lineStart: number,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
): boolean {
  if (!ranges) return false;
  return (lineStart >= ranges.primary.start && lineStart < ranges.primary.end)
    || Boolean(ranges.details && lineStart >= ranges.details.start && lineStart < ranges.details.end);
}

/**
 * #4304: a NARROWER boundary than currentMilestoneRawRanges'
 * own primary/details ranges. Those stop only at a RECOGNIZED bracket/
 * version-bearing milestone heading, by design (the read path's own
 * milestone-scanning use case treats an unrelated heading — a
 * `## Requirements Traceability`, a `## Notes` — as staying inside the
 * current milestone's content, not as a boundary). A pipe-table row has no
 * "this is my milestone's own table" marker beyond ordinary heading
 * nesting, so deciding whether a progress/table row belongs to THIS
 * milestone needs the plain Markdown rule instead: stop at the next
 * heading of any kind at or above the milestone heading's own level —
 * the SAME rule deleteSection/collectSection already apply elsewhere.
 */
function bracketMilestoneOwnTableEnd(
  content: string,
  sectionStart: number,
  headings: readonly HeadingToken[],
): number {
  const level = (content.slice(sectionStart).match(/^#{1,4}/) ?? ['#'])[0].length;
  for (const h of headings) {
    if (h.offset <= sectionStart) continue;
    if (h.level <= level) return h.offset;
  }
  return content.length;
}

/**
 * #4304: does `lineStart` fall inside the active milestone's
 * OWN progress/table content — its primary or details section, bounded by
 * `bracketMilestoneOwnTableEnd` rather than the wider currentMilestoneRawRanges
 * end?
 */
function lineStartsInMilestoneOwnTable(
  content: string,
  lineStart: number,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
  headings: readonly HeadingToken[],
): boolean {
  if (!ranges) return false;
  if (
    lineStart >= ranges.primary.start
    && lineStart < bracketMilestoneOwnTableEnd(content, ranges.primary.start, headings)
  ) {
    return true;
  }
  return Boolean(
    ranges.details
    && lineStart >= ranges.details.start
    && lineStart < bracketMilestoneOwnTableEnd(content, ranges.details.start, headings),
  );
}

// #4304: the ONE textual expression of "this heading is
// titled Progress" — the title starts with the word "Progress", any
// suffix admitted ("Progress", "Progress (v2.1)", "Progress — current"),
// case-insensitive. `bracketProgressSectionRange` below already tolerated a
// suffix at its own fixed level-2 anchor; `isProgressHeading` inside
// `bracketOwnProgressSectionRanges` required an EXACT "progress" match, so
// a suffixed OWN heading ("## Progress (v2.1)", "### Progress (v2.0)")
// never engaged the own-section scope even though the document-first scope
// already matched the same suffix. Both interpolate this one source now.
// #5762: that one source now lives in the Roadmap Progress Module (`isProgressHeadingTitle`);
// `bracketProgressSectionRange` below is `findProgressSection` minus archived milestones.

/**
 * #4304: the SAME `## Progress`-section scope legacy's
 * updateRoadmapAfterPhaseRemoval already uses (#2012, src/phase.cts:2482-2500)
 * — the first `## Progress` heading (case-insensitive) through the next
 * `#`/`##` heading or EOF. Lets a DOCUMENT-LEVEL Progress table that sits
 * textually outside the active milestone's own ranges (e.g. after a later
 * milestone's own section, the existing "global Progress table" shape) stay
 * in scope for the target row's own deletion, exactly as it already was.
 */
function bracketProgressSectionRange(content: string): { start: number; end: number } | null {
  // #5762: the Progress owner's section (first level-2 Progress heading to the next level-1/2
  // heading), minus the archived/closed milestone headings this remover must not touch.
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(content);
  return findProgressSection(content, { exclude: (offset) => historicalLineStarts.has(offset) });
}

/**
 * #4304: every distinct RECOGNIZED milestone
 * heading in the document, one representative offset per VERSION (one
 * carrying a version token — `listMilestoneHeadings`' own grammar, via the
 * SAME selection rule, `selectMilestoneHeading`, `currentMilestoneRawRanges`
 * already uses to pick "the" heading for a single version) PLUS one marker
 * per version-LESS bracket milestone heading recognized by the window
 * locator's own grammar (`isBracketMilestoneBoundary`,
 * src/roadmap-parser.cts — the SAME predicate `bracketAwareMilestoneSection`
 * uses to decide a candidate heading is a milestone boundary while walking
 * to find where the ACTIVE milestone's own section ends).
 *
 * A version-less ADR-612 canonical milestone heading
 * (`## [CK.02] Shipped ✅`, no `vX.Y` anywhere) is a marker because the
 * window locator recognizes it as a milestone boundary when walking the
 * document. Without it, a same-code shipped/active pair sharing no version
 * token would leave the shipped milestone's own `## Progress` heading
 * invisible to the sandwich test, and its own Complete row would be
 * deleted as if the table were shared/global.
 *
 * Deliberately NOT merged into one "one representative per identity" pass:
 * a shipped and active milestone commonly share the SAME bracket code
 * (`milestoneToken` folds `v2.0`/`v2.1` alike) while remaining two SEPARATE
 * heading positions that each open their own section — collapsing them by
 * id would silently drop one of the two boundaries the sandwich test needs.
 * Version-token headings keep their existing one-per-version selection
 * (unaffected, since every such heading already carries the distinguishing
 * signal); only headings the version grammar cannot see at all (no `vX.Y`
 * anywhere on the line) fall through to the boundary-predicate scan, so a
 * heading already represented by the version loop is never double-counted
 * merely for also being bracket-shaped (its own "(Phase Details)"
 * continuation heading carries the SAME version token and is excluded here
 * exactly as it always was — `selectMilestoneHeading` picks only the first
 * non-closed occurrence of that version, never the continuation).
 * `content[h.offset] === '#'` mirrors `bracketFallbackHeadingMatches`'s own
 * ATX-only guard (a `<summary>` line naming a milestone is never a heading).
 * Sorted ascending. Used to decide which milestone (if any) a document-first
 * `## Progress` heading sits immediately after, with nothing of its own kind
 * in between.
 */
function bracketRecognizedMilestoneMarkers(content: string): number[] {
  const headings = tokenizeHeadings(content);
  const versions = new Set(listMilestoneHeadings(content).map((h: { version: string }) => h.version));
  const markers: number[] = [];
  for (const version of versions) {
    const selected = selectMilestoneHeading(content, version);
    if (selected?.index !== undefined) markers.push(selected.index);
  }
  for (const h of headings) {
    if (h.level > 3 || content[h.offset] !== '#') continue;
    // Already represented above: this heading carries a version token the
    // first loop already enumerated (its own group's selected marker, or —
    // for a same-version continuation like "(Phase Details)" — the OTHER
    // occurrence `selectMilestoneHeading` picked instead). Mirrors
    // `extractMilestoneHeadingName`'s own no-`expectedVersion` grammar
    // (src/roadmap-parser.cts) literally rather than importing a private
    // helper across the module boundary for one boolean test.
    if (/v\d+(?:\.\d+)*(?:[-.][A-Za-z0-9]+)*/i.test(h.text)) continue;
    // #4304: a "(Phase Details)" heading is always a CONTINUATION of
    // whatever milestone opened before it (`currentMilestoneRawRanges`'s own
    // `detailsMatch` grammar, src/roadmap-parser.cts:2288-2294), never a
    // second, separate milestone marker in its own right — the version loop
    // above already skips a VERSIONED continuation for exactly this reason
    // (comment above); a version-LESS one (`## [CK.02] Current (Phase
    // Details)`) fell through to this boundary-predicate scan uncaught,
    // because `isBracketMilestoneBoundary` is called with `selectedBracketId`
    // `null` here and so cannot recognize it as a continuation of its own
    // milestone.
    if (/\(Phase\s+Details\)/i.test(h.text)) continue;
    if (!isBracketMilestoneBoundary(h.text, h.level, null)) continue;
    markers.push(h.offset);
  }
  return Array.from(new Set(markers)).sort((a: number, b: number) => a - b);
}

/**
 * #4304: does the DOCUMENT-FIRST
 * `## Progress` heading `bracketProgressSectionRange` found belong to a
 * DIFFERENT, non-active milestone's OWN dedicated section, rather than
 * being a genuinely document-level/shared table?
 *
 * The answer "the active milestone has a Progress heading of its own, and
 * this isn't it, so it must be someone else's" would over-claim: a
 * genuinely global `## Progress` that lists every milestone's rows (before
 * any milestone heading at all, or trailing after the LAST recognized
 * milestone heading with nothing bounding it on the far side) is neither
 * the active milestone's own nor any OTHER milestone's dedicated section.
 *
 * The rule asks a POSITIONAL question instead, over every recognized
 * milestone heading in the document (`bracketRecognizedMilestoneMarkers`),
 * not just the active one: is this Progress heading SANDWICHED strictly
 * between two recognized milestone headings — i.e. does it immediately
 * follow one specific milestone's own heading (nothing else of that kind in
 * between) AND does some other recognized milestone heading follow it
 * later in the document? Only then is it unambiguously that earlier
 * milestone's own trailing section (a shipped milestone's own table, or the
 * same-code two-versions shape). A Progress heading with NOTHING preceding it (top of document) or
 * NOTHING following it (trailing after the last recognized milestone
 * heading) is open, shared territory — never "elsewhere" — because a
 * milestone's own dedicated section and a document-wide table that merely
 * happens to sit after the last milestone's content are textually
 * indistinguishable by position alone once nothing bounds the far side.
 */
function bracketProgressSectionOwnedByOtherMilestone(
  content: string,
  progressStart: number,
  activeRanges: ReturnType<typeof currentMilestoneRawRanges>,
  ownProgressSectionRanges: readonly { start: number; end: number }[],
): boolean {
  // Fast path: exactly one of the ACTIVE milestone's own recognized
  // Progress-titled headings (any level) is never "elsewhere".
  if (ownProgressSectionRanges.some((r) => r.start === progressStart)) return false;

  // #4304: the positional question below applies only when the ACTIVE
  // milestone owns a Progress heading of its own; only then can a DIFFERENT
  // Progress heading be "someone else's". Without that precondition, a
  // document whose ACTIVE milestone has no dedicated Progress heading of its
  // own (the common single-shared-table layout: one global `## Progress`
  // table, no per-milestone one) would have its shared table declared
  // another milestone's the moment ANY version-bearing heading (a
  // `## Backlog (v4.0 candidates)` line, a changelog entry) followed it in
  // the document, because the positional scan alone cannot distinguish "this
  // table is the NEXT milestone's own dedicated section" from "this table is
  // shared and a later milestone heading simply comes after it in the file".
  // With no own Progress heading at all, the active milestone has no OWN claim
  // any Progress heading could be "instead of", so
  // a shared table can never be misread as belonging to a different one.
  if (ownProgressSectionRanges.length === 0) return false;

  // #4304: drop any marker lying STRICTLY inside the ACTIVE milestone's
  // own ranges — a heading inside the active's own window (a same-id prose
  // sub-heading like "### [CK.02] Notes", admitted by the boundary-predicate
  // scan above because it is bracket-shaped and version-less) never opens a
  // DIFFERENT milestone's section; it is content the active milestone itself
  // owns. A marker AT the range's own start (the active's own primary/details
  // heading) is kept — that is the "sandwiched under the ACTIVE milestone's
  // own heading" case just below, not an interior heading. Same-code SHIPPED
  // headings are never inside the active's own ranges, so they stay markers.
  const markers = bracketRecognizedMilestoneMarkers(content).filter((offset) => {
    if (!activeRanges) return true;
    const insidePrimary = offset > activeRanges.primary.start && offset < activeRanges.primary.end;
    const insideDetails = activeRanges.details !== null
      && offset > activeRanges.details.start && offset < activeRanges.details.end;
    return !insidePrimary && !insideDetails;
  });
  let precedingIndex = -1;
  for (let i = 0; i < markers.length; i++) {
    if (markers[i] <= progressStart) precedingIndex = i;
    else break;
  }
  // Nothing precedes it (top-of-document global table): not owned by anyone.
  if (precedingIndex === -1) return false;

  // Sandwiched under the ACTIVE milestone's own heading: not "elsewhere".
  const precedingOffset = markers[precedingIndex];
  if (activeRanges && precedingOffset === activeRanges.primary.start) return false;

  // Owned by a DIFFERENT milestone only when something else recognized
  // follows it — a trailing section after the LAST recognized milestone
  // heading is open territory, never exclusively that last milestone's own.
  return precedingIndex < markers.length - 1;
}

/**
 * #4304: the active milestone's OWN heading
 * titled "Progress" (`isProgressHeadingTitle` — any suffix, any
 * level, case-insensitive), found ANYWHERE inside its primary or details
 * ranges — regardless of what precedes it within those ranges.
 * `bracketMilestoneOwnTableEnd`/`lineStartsInMilestoneOwnTable` above anchor
 * ONLY at the milestone/details heading itself, so an intervening heading of
 * level <= the milestone's own (a `## Notes` aside, or the milestone's OWN
 * `## Progress` heading when a shipped sibling sharing the bracket code
 * sorts its own `## Progress` first in the document) closed that "own
 * table" window before ever reaching the table it was
 * meant to include. This is ADDITIVE, never a replacement for it: the
 * existing bare-table-directly-after-phase-headings scope still
 * independently keeps an unrelated `## Requirements Traceability` table
 * out of its deletion scope, because that heading is not titled "Progress".
 *
 * The exact-title check required "progress", so a suffixed
 * title ("## Progress (v2.1)", "### Progress (v2.0)") never engaged this
 * scope even though the document-first `bracketProgressSectionRange` scope
 * already matched the same suffix — a same-code two-versions shipped/active
 * pair each titling their own table "Progress (vX.Y)" left the ACTIVE
 * milestone's own table unrecognized as its own.
 *
 * A second gap the same title-widening exposes: a LEVEL-2 own Progress
 * heading whose title EMBEDS the active milestone's own version token
 * ("## Progress (v2.1)", level 2, same level as the milestone heading
 * itself) is exactly what `currentMilestoneRawRanges`' own section-end scan
 * mistakes for a NEW milestone's heading (it stops at any heading matching
 * `v\d+\.\d+|✅|📋|🚧`, not just a real milestone one) — ending `ranges`
 * immediately BEFORE this heading, so it never falls inside
 * `ranges.primary`/`.details` even once titled "Progress". A heading is
 * never titled merely "Progress" AND is a different milestone's own
 * section-opening heading at once, so a Progress-titled heading sitting
 * EXACTLY at the wide range's own end boundary is still the active
 * milestone's own — the range ended there only because this heading's own
 * suffix looked like a marker, not because a real, different milestone
 * heading intervened.
 */
function bracketOwnProgressSectionRanges(
  content: string,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
  headings: readonly HeadingToken[],
): { start: number; end: number }[] {
  if (!ranges) return [];
  const isProgressHeading = (h: HeadingToken): boolean => isProgressHeadingTitle(h.text);
  const withinActive = (offset: number): boolean =>
    (offset >= ranges.primary.start && offset < ranges.primary.end)
    || Boolean(ranges.details && offset >= ranges.details.start && offset < ranges.details.end)
    || offset === ranges.primary.end
    || Boolean(ranges.details && offset === ranges.details.end);
  const out: { start: number; end: number }[] = [];
  for (const h of headings) {
    if (!isProgressHeading(h) || !withinActive(h.offset)) continue;
    out.push({ start: h.offset, end: bracketMilestoneOwnTableEnd(content, h.offset, headings) });
  }
  return out;
}

// #4304: shared "tolerant" trailing boundary for the
// reporting-only detection regexes below. `(?!\d|\.\d)` blocks extending
// into more digits or a ".digit" continuation (so a bare identity never
// falsely matches inside a longer number or a different decimal sibling),
// but — unlike the rewrite functions' own boundary — permits a following
// '.', '-', letter, or end of line, so a genuinely stale mention survives
// detection even when it sits before sentence-final punctuation or is
// embedded in a directory-name suffix the rewriter deliberately declines
// to touch (detection must be allowed to find more than the rewriter is
// safe to fix).
const BRACKET_REPORT_TOLERANT_BOUNDARY_SRC = '(?!\\d|\\.\\d)';

function bracketQualifiedMentionedInLine(line: string, id: BracketRoadmapPhaseId): boolean {
  const targetDisplay = renderPhaseId(id);
  if (tokenizePhaseDependencyReferences(line, 'bracket')
    .some((token) => token.kind === 'qualified' && token.token === targetDisplay)) return true;
  const dash = dashBracketPhaseId(id);
  return new RegExp(`(?<![A-Za-z0-9.-])${escapeRegex(dash)}${BRACKET_REPORT_TOLERANT_BOUNDARY_SRC}`).test(line);
}

function bracketLegacyPhaseMentionedInLine(line: string, id: BracketRoadmapPhaseId): boolean {
  const token = bracketArtifactToken(id);
  return new RegExp(
    // #4304: a bracket-QUALIFIED, labeled mention
    // ("[CK.02] Phase 03") is handled completely by
    // replaceQualifiedBracketReference now — it is never "the legacy bare
    // 'Phase NN' spelling this detector exists for. Without the negative
    // lookbehind, the token search matched INSIDE that qualified mention
    // too (nothing distinguished "Phase 03" preceded by "[CK.02] " from a
    // genuinely unqualified "Phase 03:" heading), so a correctly-renumbered
    // labeled line was reported as a dangling reference to the OLD id it no
    // longer contains.
    `(?<!\\][ \\t]{0,10})\\bPhase[ \\t]+${escapeRegex(token)}${BRACKET_REPORT_TOLERANT_BOUNDARY_SRC}`,
    'i',
  ).test(line);
}

function bracketArtifactMentionedInLine(line: string, id: BracketRoadmapPhaseId): boolean {
  const token = bracketArtifactToken(id);
  const filename = `${escapeRegex(token)}-\\d{2}(?:-[A-Za-z][A-Za-z0-9-]*)?-(?:PLAN|SUMMARY)\\.md`;
  return new RegExp(`(?<![A-Za-z0-9_./-])${filename}(?![A-Za-z0-9_.-])`).test(line);
}

/**
 * #4304: computed from the ORIGINAL (pre-rewrite) line, never
 * the persisted content: re-searching the PERSISTED text for a
 * pre-renumber id produces false positives whenever two or more phases
 * shift (a later phase's NEW value collides textually with an earlier
 * phase's OLD value).
 *
 * The removed identity is a dangling reference by construction wherever it
 * is mentioned — nothing ever rewrites a reference to a deleted phase — so
 * every spelling is checked directly with the tolerant boundary. A
 * renumbered (old -> new) identity is "left untouched" only if running the
 * SAME rewrite this line would actually receive still leaves a mention of
 * the old identity behind afterward: the qualified-reference and
 * bare-artifact rewriters have their own, stricter boundaries (e.g. they
 * decline to rewrite immediately before a sentence-final period, or a
 * bare token embedded in a directory-path segment), so a mention can be
 * real and still survive the rewrite. The legacy "Phase NN" spelling is
 * never rewritten by any bracket rewriter, so it is always checked
 * directly for a renumbered identity too.
 */
function lineContainsTrackedBracketIdentity(
  originalLine: string,
  removedId: BracketRoadmapPhaseId,
  mapping: BracketRenumberMapping[],
): boolean {
  if (
    bracketQualifiedMentionedInLine(originalLine, removedId)
    || bracketLegacyPhaseMentionedInLine(originalLine, removedId)
    || bracketArtifactMentionedInLine(originalLine, removedId)
  ) {
    return true;
  }

  for (const { oldId, newId } of mapping) {
    if (bracketLegacyPhaseMentionedInLine(originalLine, oldId)) return true;
    const afterQualified = replaceQualifiedBracketReference(originalLine, oldId, newId);
    if (bracketQualifiedMentionedInLine(afterQualified, oldId)) return true;
    const afterArtifact = replaceBareBracketArtifactReference(originalLine, oldId, newId);
    if (bracketArtifactMentionedInLine(afterArtifact, oldId)) return true;
  }
  return false;
}

/**
 * #4304: maximum deletion boundary for a selected bracket phase heading.
 * The active milestone range is the outer bound. Inside it, an HTML details
 * boundary wins sooner. The shared fence-aware depth tracker preserves the
 * closing tag of the exact container that encloses the target, or the opening
 * tag of a container that starts after an outside target. Nested details do
 * not count until their own close has restored the target's original depth.
 * The deletion extent also stops at the next distinct phase heading recognized
 * by the reader, whatever its heading depth; ordinary deeper subheadings remain
 * part of the target section.
 */
function bracketPhaseDeletionContainerBoundary(content: string, targetOffset: number): number | null {
  const tags = trackRoadmapDetails(content).tags;
  let targetDepth = 0;
  for (const tag of tags) {
    if (tag.offset >= targetOffset) break;
    targetDepth = tag.depthAfter;
  }
  for (const tag of tags) {
    if (tag.offset < targetOffset) continue;
    if (targetDepth === 0 && !tag.closing) return tag.lineStart;
    if (targetDepth > 0 && tag.closing && tag.depthBefore === targetDepth) return tag.lineStart;
  }
  return null;
}

interface BracketRoadmapRemovalPlan {
  content: string;
  roadmapLinesRewritten: number;
  keptOriginalLines: { text: string; active: boolean }[];
  survivingTargetRows: string[];
  targetTitle: string | null;
}

/**
 * #4304: the pure ROADMAP rewrite for a bracket removal, computed from the
 * content alone so `phase remove` can run it before any mutation and refuse
 * on what it would leave behind. `survivingTargetRows` lists every live
 * (unfenced, not historical) pipe-table row keyed by the removed identity
 * that the rewrite keeps: a shared Progress table the scope rules cannot
 * attribute, or a non-Progress table such as a phase-keyed traceability
 * table. Keeping such a row leaves a dangling identity that the renumbered
 * sibling then duplicates; deleting it could drop data the row carries.
 */
function planBracketRoadmapRemoval(
  originalContent: string,
  targetId: BracketRoadmapPhaseId,
  mapping: BracketRenumberMapping[],
  ctx: ProjectContext,
): BracketRoadmapRemovalPlan {
  // #4304: scope the section deletion to the active
  // milestone's own ranges (the SAME primary+details discovery the
  // checklist-row deletion below already uses), computed from the
  // content BEFORE deletion. Without this, deleteSection removes the
  // FIRST matching heading in the whole document: a shipped milestone
  // and the active one sharing the same bracket code (milestoneToken
  // folds e.g. v2.0 and v2.1 to one [CK.02]) let the shipped section's
  // own detail heading be deleted while the active one survives.
  const preDeleteRanges = currentMilestoneRawRanges(originalContent, ctx, 'bracket');
  // #4304: historical protection applies while SELECTING the section, not
  // only during the later per-line rewrite. A closed details archive can
  // sit inside the raw active-milestone range and carry the same folded
  // bracket id as the live phase; choosing that heading first deletes
  // history and leaves the live target behind.
  const preDeleteHistoricalLineStarts = archivedOrClosedMilestoneLineStarts(originalContent);
  const isTargetHeading = (heading: ReturnType<typeof tokenizeHeadings>[number]): boolean => {
    // #4304: classify the heading through the SAME shared
    // owned-line grammar (classifyBracketOwnedLine / BRACKET_HEADING_LINE_RE)
    // the checklist/progress-row deletion below already uses, instead of
    // a literal `startsWith(targetDisplay)`; that comparison only ever
    // recognized the display spelling ("[CK.02] 02"), so the read-grammar-
    // admitted labeled spelling ("[CK.02] Phase 02:", pinned at
    // tests/adr-612-bracket-grammar.test.cjs:644) was never matched here
    // and its detail section survived a "removal" that deleted every
    // other owned line for the same identity.
    if (heading.level < 2 || heading.level > 4) return false;
    const headingLine = '#'.repeat(heading.level) + ' ' + heading.text;
    const owned = classifyBracketOwnedLine(headingLine);
    if (owned.kind !== 'heading' || !owned.id || !sameBracketPhaseId(owned.id, targetId)) {
      return false;
    }
    if (preDeleteHistoricalLineStarts.has(heading.offset)) return false;
    if (!preDeleteRanges) return true;
    return (
      (heading.offset >= preDeleteRanges.primary.start && heading.offset < preDeleteRanges.primary.end)
      || Boolean(
        preDeleteRanges.details
        && heading.offset >= preDeleteRanges.details.start
        && heading.offset < preDeleteRanges.details.end,
      )
    );
  };
  const selectedTargetHeading = tokenizeHeadings(originalContent).find(isTargetHeading);
  let deletionEndOffset: number | undefined;
  if (selectedTargetHeading) {
    const nextDistinctPhaseHeading = tokenizeHeadings(originalContent).find(
      (heading) => heading.offset > selectedTargetHeading.offset
        && isDistinctReaderPhaseHeading(heading, targetId),
    );
    const containingRange = preDeleteRanges
      ? [preDeleteRanges.primary, ...(preDeleteRanges.details ? [preDeleteRanges.details] : [])]
        .find((range) => selectedTargetHeading.offset >= range.start && selectedTargetHeading.offset < range.end)
      : null;
    const containerBoundary = bracketPhaseDeletionContainerBoundary(
      originalContent,
      selectedTargetHeading.offset,
    );
    const historicalBoundary = [...preDeleteHistoricalLineStarts]
      .filter((offset) => offset > selectedTargetHeading.offset)
      .sort((a, b) => a - b)[0];
    deletionEndOffset = Math.min(
      containingRange?.end ?? originalContent.length,
      containerBoundary ?? originalContent.length,
      historicalBoundary ?? originalContent.length,
      nextDistinctPhaseHeading?.offset ?? originalContent.length,
    );
  }
  let content = deleteSection(originalContent, isTargetHeading, { endOffset: deletionEndOffset });
  let roadmapLinesRewritten = content === originalContent ? 0 : 1;
  const ranges = currentMilestoneRawRanges(content, ctx, 'bracket');
  // #4304: progress/table-row deletion is
  // scoped to the active milestone's OWN table content
  // (bracketMilestoneOwnTableEnd, narrower than `ranges` itself, see its
  // own doc comment) plus its own "Progress"-titled heading found ANYWHERE
  // in its ranges (bracketOwnProgressSectionRanges, additive:
  // covers a `## Notes` aside or a per-milestone `## Progress` the plain
  // own-table-end closes over too early) plus a document-level
  // `## Progress` section that is not itself owned by a DIFFERENT
  // milestone (legacy's own #2012 scope, plus an ownership gate),
  // never the whole document, so a same-identity row in another pipe table
  // (a shipped milestone sharing the same bracket code, an unrelated
  // Requirements Traceability table) is never deleted.
  const headingsForOwnTable = tokenizeHeadings(content);
  const progressSectionRange = bracketProgressSectionRange(content);
  const ownProgressSectionRanges = bracketOwnProgressSectionRanges(content, ranges, headingsForOwnTable);
  const progressSectionOwnedElsewhere = progressSectionRange
    ? bracketProgressSectionOwnedByOtherMilestone(content, progressSectionRange.start, ranges, ownProgressSectionRanges)
    : false;
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(content);
  const fencedLineNumbers = fencedRoadmapLineNumbers(content);
  // A row inside a Progress-titled section that the ownership rule assigns
  // to a different milestone is that milestone's own record: kept, and not
  // a surviving row of the removed identity.
  const progressSections = headingsForOwnTable
    .filter((heading) => isProgressHeadingTitle(heading.text))
    .map((heading) => ({
      start: heading.offset,
      end: bracketMilestoneOwnTableEnd(content, heading.offset, headingsForOwnTable),
      ownedElsewhere: bracketProgressSectionOwnedByOtherMilestone(
        content,
        heading.offset,
        ranges,
        ownProgressSectionRanges,
      ),
    }));
  const inProgressSectionOwnedByOtherMilestone = (lineStart: number): boolean => {
    const enclosing = progressSections.filter((section) => lineStart >= section.start && lineStart < section.end);
    return enclosing.length > 0 && enclosing[enclosing.length - 1].ownedElsewhere;
  };

  // A row is a Progress-table row only when the nearest heading above it is
  // a Progress-titled heading, a phase heading (the bare table that follows
  // the phase list), or the milestone or details heading that opens the
  // window. Any other heading, at any level, opens a different table (a
  // phase-keyed Requirements Traceability table), whose rows are never
  // deleted: a row keyed by the removed identity there refuses the removal.
  const windowAnchors = new Set<number>(
    ranges ? [ranges.primary.start, ...(ranges.details ? [ranges.details.start] : [])] : [],
  );
  const nearestHeadingKeepsProgressTable = (lineStart: number): boolean => {
    let nearest: HeadingToken | undefined;
    for (const heading of headingsForOwnTable) {
      if (heading.offset >= lineStart) break;
      nearest = heading;
    }
    if (!nearest || windowAnchors.has(nearest.offset)) return true;
    if (isProgressHeadingTitle(nearest.text)) return true;
    return classifyBracketOwnedLine('#'.repeat(nearest.level) + ' ' + nearest.text).kind === 'heading';
  };

  // #4304: the referencesLeftUntouched report is computed
  // from each KEPT line's ORIGINAL (pre-rewrite) text, never the
  // persisted (already-rewritten) content: re-searching persisted text
  // for a pre-renumber id produces false positives whenever two or more
  // phases shift (a later phase's NEW value collides textually with an
  // earlier phase's OLD value). A line
  // that gets DELETED here (the target's own owned heading/checklist/
  // progress row) can never be "left untouched": it does not exist in
  // the output at all, so only kept lines are considered.
  const keptOriginalLines: { text: string; active: boolean }[] = [];
  const survivingTargetRows: string[] = [];

  const rewritten: string[] = [];
  for (const line of splitRoadmapLineRecords(content)) {
    const active = lineStartsInActiveMilestone(line.start, ranges);
    const historical = historicalLineStarts.has(line.start);
    const fenced = fencedLineNumbers.has(line.lineNumber);
    if (fenced) {
      rewritten.push(line.text + line.eol);
      keptOriginalLines.push({ text: line.text, active: false });
      continue;
    }
    const owned = classifyBracketOwnedLine(line.text);
    const underProgressTableHeading = owned.kind === 'progress' && nearestHeadingKeepsProgressTable(line.start);
    const inMilestoneOwnTable = underProgressTableHeading
      && (lineStartsInMilestoneOwnTable(content, line.start, ranges, headingsForOwnTable)
        || ownProgressSectionRanges.some((r) => line.start >= r.start && line.start < r.end));
    const inProgressSection = underProgressTableHeading && Boolean(
      progressSectionRange
      && !progressSectionOwnedElsewhere
      && line.start >= progressSectionRange.start
      && line.start < progressSectionRange.end,
    );
    if (!historical
      && owned.id
      && sameBracketPhaseId(owned.id, targetId)
      && ((active && owned.kind === 'checklist') || inMilestoneOwnTable || inProgressSection)) {
      roadmapLinesRewritten += 1;
      continue;
    }
    if (
      !historical
      && owned.kind === 'progress'
      && owned.id
      && sameBracketPhaseId(owned.id, targetId)
      && !inProgressSectionOwnedByOtherMilestone(line.start)
    ) {
      survivingTargetRows.push(line.text);
    }

    let next = line.text;
    if (!historical) {
      for (const { oldId, newId } of mapping) {
        next = replaceQualifiedBracketReference(next, oldId, newId);
        if (active) next = replaceBareBracketArtifactReference(next, oldId, newId);
      }
    }
    if (next !== line.text) roadmapLinesRewritten += 1;
    rewritten.push(next + line.eol);
    // A historical line can be physically inside the raw active milestone
    // range (closed details nested below the live milestone heading). It is
    // intentionally exempt from this mutation, so it is not an active
    // dangling reference for the removal report either.
    keptOriginalLines.push({ text: line.text, active: active && !historical });
  }
  content = rewritten.join('');
  // #7521: the removed phase's title, as the selected heading has it.
  const targetTitle = /:\s*(.+)$/.exec(selectedTargetHeading?.text ?? '')?.[1] ?? null;
  return { content, roadmapLinesRewritten, keptOriginalLines, survivingTargetRows, targetTitle };
}

/**
 * Remove the active bracket phase and renumber its later identities. Qualified
 * references are rewritten roadmap-wide, including global sections and other
 * project-code milestone sections, except for lines inside archived details or
 * closed milestone sections. Those historical lines are never rewritten or
 * deleted. Bare artifact references remain limited to the active milestone.
 */
function updateRoadmapAfterBracketPhaseRemoval(
  roadmapPath: string,
  removedInt: number,
  removedSubphase: number | undefined,
  context: BracketWriteContext,
  mapping: BracketRenumberMapping[],
  ctx: ProjectContext,
  beforeWrite: (text: string) => void,
): BracketRoadmapRewriteResult {
  return underCallersPlanningLock(() => {
    const originalContent = fs.readFileSync(roadmapPath, 'utf-8');
    const targetId = bracketPhaseId(context, removedInt, removedSubphase);
    const { content, roadmapLinesRewritten, keptOriginalLines } = planBracketRoadmapRemoval(
      originalContent,
      targetId,
      mapping,
      ctx,
    );

    const written = writeRemovalRoadmap(roadmapPath, content, beforeWrite);
    // platformWriteSync's own markdown normalization (_normalizeMd) inserts
    // blank lines around headings/fences/lists and collapses runs of 3+
    // blank lines, so a KEPT line's position here can shift from its
    // position in `keptOriginalLines`. Normalization only ever adds or
    // collapses BLANK lines — it never reorders or edits a non-blank
    // line's text — so the Nth non-blank kept (original) line always
    // corresponds to the Nth non-blank persisted line; blank kept lines
    // are skipped entirely since they can never contain a tracked identity.
    const persistedNonBlankLineNumbers = splitRoadmapLineRecords(written)
      .filter((line) => line.text.trim() !== '')
      .map((line) => line.lineNumber);

    const referencesLeftUntouched: number[] = [];
    let nonBlankIndex = 0;
    for (const { text, active } of keptOriginalLines) {
      if (text.trim() === '') continue;
      const persistedLineNumber = persistedNonBlankLineNumbers[nonBlankIndex];
      nonBlankIndex += 1;
      if (!active || persistedLineNumber === undefined) continue;
      if (lineContainsTrackedBracketIdentity(text, targetId, mapping)) {
        referencesLeftUntouched.push(persistedLineNumber);
      }
    }
    return {
      updated: contentChangedAfterNormalize(roadmapPath, originalContent, content),
      roadmapLinesRewritten,
      referencesLeftUntouched,
    };
  });
}

/**
 * #4304: phase ids the reader lists but the bracket grammar cannot represent
 * (a letter suffix such as `02a`, or a three-level `02.01.01`) are invisible
 * to the renumber mapping and the owned-line rewrite. Removing a phase at or
 * below them would leave them on their old numbers beside renumbered
 * siblings, so they are reported here, from the live (unfenced, not
 * historical) lines of the active milestone, for the caller to refuse.
 * An integer removal is affected by every such id whose leading number is
 * at or above the removed one; a sub-phase removal by those sharing its
 * leading number.
 */
function unrepresentableBracketIdsAffectedByRemoval(
  content: string,
  ranges: ReturnType<typeof currentMilestoneRawRanges>,
  removedInt: number,
  removedSubphase: number | undefined,
): string[] {
  if (!ranges) return [];
  const historicalLineStarts = archivedOrClosedMilestoneLineStarts(content);
  const fencedLineNumbers = fencedRoadmapLineNumbers(content);
  const liveActive = splitRoadmapLineRecords(content)
    .map((line) => (
      lineStartsInActiveMilestone(line.start, ranges)
      && !historicalLineStarts.has(line.start)
      && !fencedLineNumbers.has(line.lineNumber)
        ? line.text
        : ''
    ))
    .join('\n');
  const affected: string[] = [];
  for (const id of scanMilestonePhaseIds(liveActive, 'bracket')) {
    // The owned-line grammar canonicalizes each numeric segment through
    // `phaseToken` (`002` reads as `02`), so representable means one or two
    // numeric segments that each canonicalize.
    const segments = String(id).split('.');
    if (segments.length <= 2 && segments.every((segment) => /^\d+$/.test(segment) && phaseToken(segment) !== null)) {
      continue;
    }
    const leading = /^(\d+)/.exec(String(id));
    if (!leading) continue;
    const phase = Number(leading[1]);
    if (removedSubphase === undefined ? phase >= removedInt : phase === removedInt) affected.push(String(id));
  }
  return affected;
}

/**
 * #4304: `phase remove` adjusts only STATE.md's phase counts. When STATE.md's
 * current phase (the canonical frontmatter, `Current Phase`, scoped prose
 * ladder) is the removed identity or one the removal renumbers, every
 * current-phase field would keep naming the old identity, which afterwards
 * belongs to a different phase. Returns that current phase for the caller to
 * refuse on, or null.
 */
function stateCurrentPhaseAffectedByBracketRemoval(
  ctx: ProjectContext,
  targetId: BracketRoadmapPhaseId,
  mapping: BracketRenumberMapping[],
): string | null {
  const statePath = path.join(planningDir(ctx), 'STATE.md');
  if (!fs.existsSync(statePath)) return null;
  const rawState = fs.readFileSync(statePath, 'utf-8');
  const fm = frontmatterMod.extractFrontmatter(rawState, statePath) as Record<string, unknown>;
  const current = stateMod.resolveCurrentPhaseId(fm, frontmatterMod.stripFrontmatter(rawState));
  if (current === null || current === undefined) return null;
  let currentToken = String(current).trim();
  if (currentToken.includes('-')) {
    try {
      currentToken = renderPhaseId(parsePhaseId(currentToken));
    } catch {
      return null;
    }
  }
  const match = new RegExp(
    `^(?:\\[(${phaseIdMod.BRACKET_PROJECT_CODE_SRC})\\.(\\d+)\\][ \\t]*)?(\\d+)(?:\\.(\\d+))?$`,
    'i',
  ).exec(currentToken);
  if (!match) return null;
  // A current phase qualified with another project or milestone is not the
  // active milestone's phase, whatever its number.
  if (
    match[1] !== undefined
    && (match[1].toUpperCase() !== targetId.project || Number(match[2]) !== Number(targetId.milestone))
  ) {
    return null;
  }
  const phase = Number(match[3]);
  const subphase = match[4] === undefined ? undefined : Number(match[4]);
  const sameNumber = (id: BracketRoadmapPhaseId): boolean =>
    Number(id.phase) === phase
    && (id.subphase === undefined ? subphase === undefined : Number(id.subphase) === subphase);
  return sameNumber(targetId) || mapping.some(({ oldId }) => sameNumber(oldId)) ? String(current).trim() : null;
}

/** A name as a `phase remove` refusal shows it: printable, and unable to end its own quotation. */
function quotedName(name: string): string {
  return JSON.stringify(planScanMod.printableName(name));
}

/** At most five quoted names, then how many are left out. */
function quotedNameList(names: string[]): string {
  const shown = names.slice(0, 5).map(quotedName).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/** A link to a folder, or to nothing. A link to a file is not a phase folder. */
function isFolderLink(linkPath: string): boolean {
  try {
    return fs.statSync(linkPath).isDirectory();
  } catch {
    return true;
  }
}

/** A path that a removal would fail on half way: refused even with `--force`. */
type PathBlock = { blocked: string; how: 'could not be listed' | 'cannot be changed' | 'cannot be read'; code: string };

type SummaryFilesAtRisk =
  | { files: string[]; uncounted: string[]; instances: string[] }
  | PathBlock
  /** A `plans` entry that holds nothing to lose: `--force` removes it. */
  | { broken: string; problem: string };

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? 'unknown error';

/** `target` when it does not grant `mode`; null when it does, or when it is not there. */
function accessBlock(target: string, mode: number, how: PathBlock['how']): PathBlock | null {
  try {
    fs.accessSync(target, mode);
    return null;
  } catch (err) {
    const code = codeOf(err);
    return code === 'ENOENT' ? null : { blocked: target, how, code };
  }
}

/** What a folder must grant for one of its entries to be deleted or renamed. */
const CHANGE_ENTRIES = fs.constants.W_OK | fs.constants.X_OK;

/** The entries of `dir`, once it can be listed and, if it has any, changed. An empty folder is its parent's concern. */
function listChangeableFolder(dir: string): { entries: fs.Dirent[] } | PathBlock {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return { blocked: dir, how: 'could not be listed', code: codeOf(err) };
  }
  return (entries.length > 0 ? accessBlock(dir, CHANGE_ENTRIES, 'cannot be changed') : null) ?? { entries };
}

/**
 * Every entry below `dir` that is no folder, as a `/`-separated path from `dir`, once `dir` and every
 * folder below it can be listed and changed: a delete fails half way on one that cannot be. Links are
 * not followed, because the delete removes them as links. A folder that vanishes during the walk has
 * nothing left to fail on.
 */
function listPhaseTree(dir: string): { files: string[] } | PathBlock {
  const folder = listChangeableFolder(dir);
  if ('blocked' in folder) return folder;
  const files: string[] = [];
  for (const entry of folder.entries) {
    if (!entry.isDirectory()) {
      files.push(entry.name);
      continue;
    }
    const below = listPhaseTree(path.join(dir, entry.name));
    if (!('blocked' in below)) files.push(...below.files.map((file) => `${entry.name}/${file}`));
    else if (below.code !== 'ENOENT') return below;
  }
  return { files };
}

/** #7521: the name prefix that says a removal is not finished. `.removed-` is the finished one. */
const UNFINISHED = phaseLocatorMod.UNFINISHED_REMOVAL_PREFIX;

/**
 * #7521: `phase remove` sets the target folder aside, in one step, before it renumbers anything,
 * and deletes it last. `.planning/` is tried first, where no phase reader looks. The phases folder is
 * the second place: for a `phases` on another filesystem, and for a folder that cannot be changed,
 * which macOS renames only within its parent.
 */
function setFolderAside(folder: string, parents: string[]): { aside: string } | { code: string } {
  // No other unfinished name is there: `phase remove` refuses first.
  const name = `${UNFINISHED}${path.basename(folder)}`;
  let code = '';
  for (const parent of parents) {
    const aside = path.join(parent, name);
    try {
      retryRenameSync(folder, aside);
      return { aside };
    } catch (err) {
      if (renameTookEffect(folder, aside)) return { aside };
      code = codeOf(err);
    }
  }
  return { code };
}

/** One rename the renumbering made, so a later failure can take it back. */
type Move = { from: string; to: string };

/** Whether a rename that threw moved the entry all the same, going by the disk. */
function renameTookEffect(from: string, to: string): boolean {
  const there = (target: string): boolean => fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  try {
    return !there(from) && there(to);
  } catch {
    return false;
  }
}

/**
 * How `phase remove` puts ROADMAP.md back. `written` is what it writes, `before` until that is known.
 * `link` is the target when ROADMAP.md was a link: the write replaces a link with a regular file and
 * leaves the file it pointed to alone, so putting the link back restores it.
 */
interface RoadmapRewrite {
  path: string;
  backup: string;
  link: string | null;
  before: Buffer;
  written: Buffer;
}

/**
 * #7521: takes back what a failed `phase remove` changed: ROADMAP.md first, then the renames newest
 * first, then the set-aside folder. It stops at the first thing it cannot take back, which leaves
 * ROADMAP.md and the folder numbers agreeing with each other as far as it can. A ROADMAP.md that holds
 * neither the bytes from before nor what this run is known to have written is left alone. `moved` and
 * `aside` are emptied of what was taken back; `aside.from` is null for the empty marker of a phase
 * with no folder. Returns whether everything was.
 */
function undoRemoval(
  roadmap: RoadmapRewrite,
  moved: Move[],
  aside: { from: string | null; to: string | null },
): { roadmapRestored: boolean; complete: boolean } {
  let roadmapRestored = false;
  try {
    const current = fs.readFileSync(roadmap.path);
    const changed = !current.equals(roadmap.before);
    if (changed && !current.equals(roadmap.written)) return { roadmapRestored, complete: false };
    if (roadmap.link !== null) {
      if (!fs.lstatSync(roadmap.path).isSymbolicLink()) {
        const link = `${roadmap.backup}.link`;
        fs.symlinkSync(roadmap.link, link);
        retryRenameSync(link, roadmap.path);
      }
    } else if (changed) {
      retryRenameSync(roadmap.backup, roadmap.path);
    }
    roadmapRestored = true;
    while (moved.length > 0) {
      const { from, to } = moved[moved.length - 1];
      if (entryTakenByAnother(to, from)) return { roadmapRestored, complete: false };
      retryRenameSync(to, from);
      moved.pop();
    }
    if (aside.to !== null) {
      if (aside.from === null) fs.rmdirSync(aside.to);
      else retryRenameSync(aside.to, aside.from);
      aside.to = null;
    }
  } catch {
    return { roadmapRestored, complete: false };
  }
  return { roadmapRestored, complete: true };
}

/** A `.removing-ROADMAP.md`, or its record, that stayed; `record` when the copy keeps the record too. */
type RoadmapCopyLeft = { path: string; code: string; git_ignored: boolean; record?: string };

/**
 * #7521: deletes the ROADMAP.md copy, then the record, its own step: the removal or its undo is already
 * complete. The record stays while the copy does, so the next run can still tell the case. What stays is
 * reported and excluded from git, so a commit of all of `.planning/` does not carry it.
 */
function deleteRemovalFiles(ctx: ProjectContext, copy: string, record: string): RoadmapCopyLeft | null {
  for (const file of [copy, record]) {
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      const kept = file === copy ? [copy, record] : [record];
      for (const each of kept) excludeFromGit(path.dirname(each), path.basename(each));
      const relative = (each: string): string => toPosixPath(path.relative(ctx.projectRoot, each));
      return {
        path: relative(file),
        code: codeOf(err),
        git_ignored: kept.every((each) => isIgnoredByGit(path.dirname(each), path.basename(each))),
        ...(file === copy ? { record: relative(record) } : {}),
      };
    }
  }
  return null;
}

/** `deleteRemovalFiles` once the removal is complete, with the warning about what stayed. */
function removeRemovalFiles(ctx: ProjectContext, targetPhase: string, copy: string, record: string): RoadmapCopyLeft | null {
  const left = deleteRemovalFiles(ctx, copy, record);
  if (left) process.stderr.write(`Warning: phase ${targetPhase} is removed, but ${roadmapCopyNotice(left)}\n`);
  return left;
}

// Node's clock can lag the time a file gets by this much: on Windows it reads a coarse system time.
const CLOCK_LAG_MS = 16;

/**
 * #7521: why ROADMAP.md or the phases/ folder keeps a command that started at `startedAt` from removing a
 * phase, null when both are older. A command started after another one is complete is a new request. A
 * file time on a whole second may come from a file system that keeps no finer one, so the start is then
 * taken to that second as well.
 */
function changedSinceStart(ctx: ProjectContext, planning: string, startedAt: number): string | null {
  const times = ['ROADMAP.md', 'phases'].flatMap((name) => {
    const file = path.join(planning, name);
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    return stats === undefined ? [] : [{ name, file, time: stats.mtimeMs }];
  });
  const future = times.find(({ time }) => time - Date.now() > CLOCK_LAG_MS);
  if (future) {
    const again = future.name === 'phases' ? 'create a file in it and delete it' : 'save the file again';
    return `${shownPath(ctx, future.file)} was modified at ${new Date(Math.round(future.time)).toISOString()}, which is in the future, `
      + 'so it cannot be told whether another command changed the phases after this one was started. Nothing was changed. '
      + `A clock may differ: check that no other command is running, then ${again}.`;
  }
  const changed = times.some(({ time }) => (time % 1000 === 0
    ? time >= Math.floor(startedAt / 1000) * 1000
    : time - startedAt > CLOCK_LAG_MS));
  return changed
    ? 'another command changed the phases after this one was started. Nothing was changed. '
      + 'Check ROADMAP.md, then run it again if the phase is still to be removed.'
    : null;
}

/**
 * #7521: the last change a removal makes under its locks: the phases/ folder, or ROADMAP.md where there is
 * none or its time cannot be set, is given the time of now, so a command started before this refuses. Where
 * neither time can be set, the removal that is done does not fail.
 */
function stampRemoval(planning: string): void {
  for (const name of ['phases', 'ROADMAP.md']) {
    const now = Date.now();
    // A whole second would be read as a coarse file time.
    const stamp = new Date(now % 1000 === 0 ? now - 1 : now);
    try {
      fs.utimesSync(path.join(planning, name), stamp, stamp);
      return;
    } catch {
      // The next one.
    }
  }
}

/** Which file `file` under `dir` is and how it was last written, so a rewritten one is told apart (#7521). */
function removalFileInstance(dir: string, file: string): string {
  try {
    const { dev, ino, size, mtimeNs } = fs.lstatSync(path.join(dir, file), { bigint: true });
    return `${file}\0${dev}:${ino}:${size}:${mtimeNs}`;
  } catch {
    return `${file}\0`;
  }
}

/** What a message says about a copy that stayed. */
function roadmapCopyNotice({ path: copy, code, git_ignored: ignored, record }: RoadmapCopyLeft): string {
  return `${quotedName(copy)} could not be deleted (${code}). \`phase remove\` refuses while it is there: delete it by hand.`
    + (record === undefined ? '' : ` ${quotedName(record)} stays with it: delete that too.`)
    + (ignored ? '' : ' git does not ignore it.');
}

/** Whether the integer renumbering renames `file`, and by which prefix: the padded one, else the unpadded one. */
function integerArtifactPrefix(item: RenameIntInfo, file: string): string | null {
  const suffix = `${item.letter || ''}${item.decimal !== null ? `.${item.decimal}` : ''}`;
  const padded = `${String(item.oldInt).padStart(2, '0')}${suffix}`;
  if (file.startsWith(padded)) return padded;
  // WARNING-3 (#3511 review): the directory match accepts an UNPADDED leading number (`\d+`), so a supported
  // rename can pair a 2-padded dir with an unpadded-numbered artifact — dir `9-slug` holding `9-VERIFICATION.md`.
  // The character after the unpadded prefix must be a separator (`-`, `.`) or end-of-name: unpadded prefix "1"
  // must not match "10-…", nor "2" match "2FA-notes.md".
  const unpadded = `${item.oldInt}${suffix}`;
  return unpadded !== padded && file.startsWith(unpadded)
    && (file.length === unpadded.length || /^[-.]/.test(file.slice(unpadded.length))) ? unpadded : null;
}

/** Whether the bracket renumbering renames `file`. */
function isBracketArtifact(token: string, file: string): boolean {
  return file.startsWith(token) && /^(?:[-.]|$)/.test(file.slice(token.length));
}

/**
 * #7521: every summary file the `phase remove` delete guard refuses over. The guard asks whether the
 * folder holds any record of finished work, at any depth, not how many plans are summarized:
 * scanPhasePlans pairs summaries with plans in the root and `plans/` only, so a root-style name inside
 * `plans/` is none of its own. `uncounted` are the files found by name alone. A missing `plans/` is
 * normal.
 */
function summaryFilesAtRisk(phaseDir: string): SummaryFilesAtRisk {
  const tree = listPhaseTree(phaseDir);
  if ('blocked' in tree) return tree;
  const plansDir = path.join(phaseDir, 'plans');
  let nestedNames: string[] = [];
  try {
    nestedNames = fs.readdirSync(plansDir);
  } catch (err) {
    // A real `plans` folder was walked above; what fails here is a file or a link named `plans`.
    const code = codeOf(err);
    if (code === 'ENOTDIR') return { broken: plansDir, problem: 'is not a folder' };
    if (code !== 'ENOENT') return { blocked: plansDir, how: 'could not be listed', code };
    // A listed `plans` that reads as missing is a link that leads nowhere (#7392), not an absent folder.
    if (tree.files.includes('plans')) return { broken: plansDir, problem: 'is a link that leads nowhere' };
  }
  const scan = scanPhasePlans(phaseDir);
  const counted = scan.summaryFiles;
  // The walk does not follow a linked `plans` folder, so its names are added here.
  const named = tree.files.concat(nestedNames.map((name) => `plans/${name}`))
    .filter((file) => planScanMod.isNamedAsSummary(file));
  const files = [...new Set([...counted, ...named])];
  return {
    files,
    uncounted: files.filter((file) => !counted.includes(file)),
    instances: files.map((file) => removalFileInstance(phaseDir, file)),
  };
}

/** A path under the project as a message names it. */
function shownPath(ctx: ProjectContext, target: string): string {
  return quotedName(toPosixPath(path.relative(ctx.projectRoot, target)));
}

/** #7521: a path that would fail the removal half way, refused before anything changes. */
function refuseBlockedPath(ctx: ProjectContext, targetPhase: string, { blocked, how, code }: PathBlock): void {
  error(`Phase ${targetPhase}: ${shownPath(ctx, blocked)} ${how} (${code}). Nothing was changed. Restore access to it, then retry.`);
}

/** What the part of `phase remove` under the planning lock leaves for the part after it. */
interface PhaseRemoval {
  /** Where the removed phase's folder waits to be deleted; null when the phase had none. */
  setAside: string | null;
  /** The summary files that folder held when it was checked, each as `removalFileInstance` saw it. */
  summaries: string[];
  copyLeft: RoadmapCopyLeft | null;
  /** The ROADMAP.md copy and the record, kept while the set-aside folder still has its unfinished name. */
  pending: { copy: string; record: string } | null;
  report: {
    removed: string;
    directory_deleted: string | null;
    renamed_directories: { from: string; to: string }[];
    renamed_files: { from: string; to: string }[];
    renamed_file_collisions: { from: string; to: string; displaced_to: string | null }[];
    roadmap_updated: boolean;
    roadmap_lines_rewritten?: number;
    references_left_untouched?: number[];
    state_updated: boolean;
    warnings?: string[];
  };
}

/**
 * `readModifyWriteStateMd` for a caller that already holds the STATE.md lock, which is not re-entrant:
 * the same composition `phase complete` runs under `withStateLock`.
 */
function rewriteStateUnderLock(ctx: ProjectContext, statePath: string, transform: (content: string) => string): boolean {
  const before = platformReadBytesSync(statePath);
  const content = before?.toString('utf-8') ?? '';
  const modified = transform(content);
  if (modified === content) return false;
  const synced = syncAndPreserveStateMd(content, modified, statePath, ctx, {
    resync: true,
    deriveProgressKeys: false,
    explicitProgressField: false,
  });
  try {
    platformWriteSync(statePath, synced, { atomic: true });
  } catch (err) {
    // A rename that took effect and then threw: the file is written.
    const now = platformReadBytesSync(statePath);
    if (before === null || now === null || now.equals(before)) throw err;
  }
  return true;
}

/**
 * #7521: `phase remove` holds the planning and STATE.md locks, taken in that order as `phase complete`
 * takes them, from its first look at the disk to its last rewrite, so what it refuses over is what it
 * changes, and a busy lock is a refusal with nothing changed. The delete runs after both are released.
 */
function cmdPhaseRemove(
  ctx: ProjectContext,
  targetPhase: string,
  options: PhaseRemoveOptions,
  raw: boolean,
): void {
  const calledAt = Date.now();
  requireProjectContext(ctx, 'cmdPhaseRemove');
  const startedAt = options?.startedAt ?? calledAt;
  if (!targetPhase) error('phase number required for phase remove');

  const planning = planningDir(ctx);
  const roadmapPath = path.join(planning, 'ROADMAP.md');

  if (!fs.existsSync(roadmapPath)) error('ROADMAP.md not found');
  // #7521: both are read and rewritten. A folder under either name fails that half way, and a FIFO
  // there makes the read wait for a writer. A link to a regular file is a regular file.
  for (const file of [roadmapPath, path.join(planning, 'STATE.md')]) {
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    if (stats === undefined || stats.isFile()) continue;
    const what = stats.isDirectory() ? 'a folder, not a file' : 'not a regular file';
    error(`Phase ${targetPhase}: ${shownPath(ctx, file)} is ${what}. Nothing was changed.`);
  }
  // The lock, the set-aside folder and the rewritten ROADMAP.md and STATE.md are new entries there.
  const unchangeable = accessBlock(planning, CHANGE_ENTRIES, 'cannot be changed');
  if (unchangeable) refuseBlockedPath(ctx, targetPhase, unchangeable);

  const statePath = path.join(planning, 'STATE.md');
  let removal: PhaseRemoval | null = null;
  try {
    removal = withPlanningLock(ctx, () => withStateLock(statePath, () => {
      const done = removePhaseFromPlanning(ctx, targetPhase, { ...options, startedAt }, raw);
      if (done !== null) stampRemoval(planning);
      return done;
    }));
  } catch (err) {
    // Only taking the STATE.md lock can run out of a lock budget here. A planning lock that cannot be taken
    // says why itself, as under `phase add`.
    if ((err as { lockBudgetExceeded?: boolean }).lockBudgetExceeded !== true) throw err;
    error(`Phase ${targetPhase}: ${shownPath(ctx, `${statePath}.lock`)} is held by another process. Nothing was changed. Retry when it is free.`);
  }
  if (removal === null) return;

  const leftBehind = removal.setAside === null ? null
    : deleteSetAsideFolder(ctx, targetPhase, removal.setAside, removal.summaries, removal.pending);
  let { copyLeft } = removal;
  if (removal.pending !== null) {
    const { copy, record } = removal.pending;
    if (leftBehind === null) {
      copyLeft = removeRemovalFiles(ctx, targetPhase, copy, record);
    } else if (leftBehind.code !== undefined) {
      for (const file of [copy, record]) excludeFromGit(path.dirname(file), path.basename(file));
    }
  }
  const { removed, directory_deleted, ...changes } = removal.report;
  const left = {
    ...(leftBehind ? { directory_left_behind: leftBehind } : {}),
    ...(copyLeft ? { roadmap_copy_left_behind: copyLeft } : {}),
  };
  output({ removed, directory_deleted, ...left, ...changes }, raw);
  // #3227: unconditional here because the ROADMAP.md rewrite above always runs before this line is
  // reached; every refusal path (bad target, missing ROADMAP.md, --force-required, renumber failure)
  // exits via `error()`, and the ambiguous-match case returns earlier without touching any file.
  publishStateContract(ctx);
}

/**
 * #7521: the delete is last. The phase is already removed, so a folder that stays is reported, not
 * refused. A summary written or rewritten since the check stops the delete. A folder that only could not be deleted
 * is excluded from git, so a command that commits all of `.planning/` does not bring the removed phase
 * back; one that holds an unseen summary is left for git to offer.
 */
function deleteSetAsideFolder(
  ctx: ProjectContext,
  targetPhase: string,
  setAside: string,
  seen: string[],
  pending: PhaseRemoval['pending'],
): { path: string; code?: string; reason?: string; git_ignored: boolean; kept?: string[] } | null {
  const relative = (target: string): string => toPosixPath(path.relative(ctx.projectRoot, target));
  const shown = relative(setAside);
  const [parent, name] = [path.dirname(setAside), path.basename(setAside)];
  // A folder that kept its unfinished name still counts as one, and the ROADMAP.md copy and the record stay with it.
  const kept = pending === null ? [] : [pending.copy, pending.record].map(relative);
  const stays = pending === null ? {} : { kept };
  const blocking = pending === null ? ''
    : ` \`phase remove\` refuses while it is there. ${kept.map(quotedName).join(' and ')} stay with it: delete them too.`;
  const warn = (what: string, ignored: boolean): void => {
    const unhidden = ignored ? '' : ' git does not ignore that folder.';
    process.stderr.write(`Warning: phase ${targetPhase} is removed, but ${what}${unhidden}${blocking}\n`);
  };
  const now = summaryFilesAtRisk(setAside);
  if ('files' in now && now.instances.some((instance) => !seen.includes(instance))) {
    const ignored = isIgnoredByGit(parent, name);
    warn(`${quotedName(shown)} was not deleted: a summary was written into it after the check. Move what you need out of it, then delete it by hand.`, ignored);
    return { path: shown, reason: 'summary_written_after_check', git_ignored: ignored, ...stays };
  }
  try {
    fs.rmSync(setAside, { recursive: true, force: true });
    return null;
  } catch (err) {
    const code = codeOf(err);
    excludeFromGit(parent, name);
    const ignored = isIgnoredByGit(parent, name);
    warn(`${quotedName(shown)} could not be deleted (${code}). Delete it by hand.`, ignored);
    return { path: shown, code, git_ignored: ignored, ...stays };
  }
}

/**
 * #7521: everything `phase remove` checks and changes under the planning lock. Returns null when the
 * phase number names more than one folder, after reporting that and changing nothing.
 */
function removePhaseFromPlanning(
  ctx: ProjectContext,
  targetPhase: string,
  options: PhaseRemoveOptions & { startedAt: number },
  raw: boolean,
): PhaseRemoval | null {
  const planning = planningDir(ctx);
  const roadmapPath = path.join(planning, 'ROADMAP.md');
  const phasesDir = path.join(planning, 'phases');
  const statePath = path.join(planning, 'STATE.md');
  const force = options.force || false;
  const shown = (target: string): string => shownPath(ctx, target);
  const refuseBlocked = (block: PathBlock): void => refuseBlockedPath(ctx, targetPhase, block);

  // #7521: while an earlier removal is unfinished, a number may name another phase than it did, so
  // the same command could delete the next one. `--force` does not pass this.
  const unfinished = [planning, phasesDir].flatMap((dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => name.startsWith(UNFINISHED)).map((name) => path.join(dir, name));
    } catch (err) {
      // A phases folder that cannot be listed is refused below, with its own message.
      if (dir === planning) refuseBlocked({ blocked: dir, how: 'could not be listed', code: codeOf(err) });
      return [];
    }
  });
  if (unfinished.length > 0) {
    const names = unfinished.map((target) => toPosixPath(path.relative(ctx.projectRoot, target)));
    error(
      `Phase ${targetPhase}: an earlier removal did not finish and left ${phaseLocatorMod.unfinishedRemovalList(names)}. `
      + 'Later phases may already carry new numbers. Nothing was changed. Do not commit what is named. '
      + phaseLocatorMod.unfinishedRemovalAdvice(planning, names),
    );
  }

  // #7521: an unlisted phases folder reads as one with no phases, so the ROADMAP entry would be
  // dropped while its folder stayed. Only a phases folder that is not there is empty.
  let phaseEntries: fs.Dirent[] = [];
  const listing = lookupPhaseInDir(phasesDir, null, {
    candidates: (entries) => {
      phaseEntries = entries;
      return [];
    },
  });
  const readError: NodeJS.ErrnoException | null = listing.readError;
  if (readError && readError.code !== 'ENOENT') {
    error(
      `Cannot remove phase ${targetPhase}: ${shown(phasesDir)} could not be listed (${readError.code}), `
      + 'so its phase folders are not known. Restore access to it, then retry.',
    );
  }
  // A link that leads nowhere reads as missing too.
  if (readError && fs.lstatSync(phasesDir, { throwIfNoEntry: false }) !== undefined) {
    error(`Cannot remove phase ${targetPhase}: ${shown(phasesDir)} is a link that leads nowhere. Nothing was changed. Repair it, then retry.`);
  }
  // #7521: the same number may name another phase than it did when this command was typed.
  const changed = changedSinceStart(ctx, planning, options.startedAt);
  if (changed !== null) error(`Phase ${targetPhase}: ${changed}`);
  const removeConvention = resolvePhaseIdConvention(ctx);
  const removeContext = removeConvention === 'bracket'
    ? bracketWriteContext(ctx, loadConfig(ctx))
    : null;

  // #4304: canonicalize every bracket argument before
  // directory matching or any write, through the SAME adapter `phase
  // insert` now uses (canonicalizeBracketPhaseArgument) — a bare token
  // through phase-id-display's `phaseToken`, a qualified/display token
  // through phase-id.cts's strict `parsePhaseId`. A rejected spelling has no
  // parseInt fallback, so it cannot partially name a real phase and reach
  // the destructive path.
  let normalized: string;
  let isDecimal: boolean;
  let requestedSlug: string | undefined;
  let removedInt: number;
  let removedSubphase: number | undefined;
  if (removeContext) {
    ({ normalized, isDecimal, slug: requestedSlug } = canonicalizeBracketPhaseArgument(removeContext, targetPhase, 'remove'));
    const [phasePart, subphasePart] = normalized.split('.');
    removedInt = Number(phasePart);
    removedSubphase = subphasePart === undefined ? undefined : Number(subphasePart);
    if (removedSubphase === 0) {
      error('Cannot remove a .00 sub-phase: bracket sub-phases start at .01.', ERROR_REASON.USAGE);
    }
  } else {
    // Legacy and milestone-prefixed paths retain their original permissive
    // normalization and parseInt behavior byte-for-byte.
    normalized = normalizePhaseName(targetPhase);
    isDecimal = targetPhase.includes('.');
    removedInt = parseInt(normalized, 10);
    removedSubphase = isDecimal ? parseInt(normalized.split('.')[1], 10) : undefined;
  }
  // #6643: a milestone-prefixed `M-NN` removal renumbers no directory (milestoneRemovalTargetId).
  const milestoneRemoval = milestoneRemovalTargetId(targetPhase, isDecimal, false, removeConvention) !== null;

  const subdirs = readSubdirectories(phasesDir, true);
  // #2237/#2528: every other resolution path refuses to choose between multiple
  // directories claiming one phase number. This one is the DESTRUCTIVE path, so
  // taking `matches[0]` silently is strictly worse than anywhere else: it turns
  // "resolve nothing" into "delete one of two candidates, unrecoverably, and
  // renumber every phase after it". Refuse before any file is touched.
  const candidateDirs = removeContext
    ? bracketIdsInContext(phasesDir, removeContext).map(({ dir }) => dir)
    : subdirs;
  const directoryContext = phaseDirectoryOptions(ctx);
  // One pass, no bracket context, over the names listed above.
  const dirQuery: Parameters<typeof lookupPhaseInDir>[1] = {
    normalized: removeConvention === 'bracket' ? normalized : phaseLookupQuery(targetPhase, directoryContext),
    legacyNormalized: undefined,
    convention: removeConvention === 'bracket' ? 'bracket' : undefined,
    bracketContext: undefined,
  };
  const hasRequestedSlug = (dir: string): boolean =>
    requestedSlug === undefined || bracketDirSlug(dir, parsePhaseId(dir)) === requestedSlug;

  // #7521: a linked phase folder is listed as no folder, so only its ROADMAP entry would be removed.
  const links = phaseEntries
    .filter((entry) => entry.isSymbolicLink() && isFolderLink(path.join(phasesDir, entry.name)))
    .map((entry) => entry.name);
  const linkedMatches = lookupPhaseInDir(phasesDir, dirQuery, {
    directoryContext,
    candidates: removeContext ? bracketIdsAmong(links, removeContext).map(({ dir }) => dir) : links,
  }).matches.filter(hasRequestedSlug);
  const refuseLinkedMatches = (): void => {
    if (linkedMatches.length === 0) return;
    const named = quotedNameList(linkedMatches.map((dir) => toPosixPath(path.relative(ctx.projectRoot, path.join(phasesDir, dir)))));
    error(
      `Cannot remove phase ${targetPhase}: ${named} is a link, not a phase folder. `
      + 'Nothing was changed. Remove the link by hand, then retry.',
    );
  };

  let { matches: phaseDirMatches } = lookupPhaseInDir(phasesDir, dirQuery, { directoryContext, candidates: candidateDirs });
  // Beside a folder of the same number, a link may be what a later folder would be renamed onto:
  // the destination checks below say that, so they answer first.
  if (phaseDirMatches.filter(hasRequestedSlug).length === 0) refuseLinkedMatches();
  if (removeContext && requestedSlug !== undefined) {
    phaseDirMatches = phaseDirMatches.filter(hasRequestedSlug);
    if (phaseDirMatches.length !== 1) {
      error(`Cannot remove ${targetPhase}: its slug does not exactly match a directory for phase ${normalized}.`, ERROR_REASON.USAGE);
    }
  }
  const uniqueCustomTarget = phaseDirMatches.length === 1
    && phaseIdMod.customDirectoryCandidates(phaseDirMatches[0], directoryContext).length === 1;
  const mutationCandidates = subdirs.filter(dir => {
    const owners = phaseIdMod.customDirectoryCandidates(dir, directoryContext);
    // A unique proven target excludes siblings whose longer declared owner
    // wins resolution. Unresolved/ambiguous queries retain the full refusal.
    return dir === targetPhase || (owners.includes(targetPhase) && (!uniqueCustomTarget || dir === phaseDirMatches[0]));
  });
  // The numeric renumbering set comes from the renamers' own selector.
  const renumbered = removeContext || isCustomPhaseId(targetPhase) || milestoneRemoval ? [] : (isDecimal
    ? selectDecimalRenames(subdirs, parseInt(normalized.split('.')[0], 10), parseInt(normalized.split('.')[1], 10), directoryContext)
    : selectIntegerRenames(subdirs, parseInt(normalized, 10), directoryContext)).map(item => item.dir);
  assertUnambiguousCustomDirectories([...new Set([...mutationCandidates, ...renumbered])], directoryContext);
  if (phaseDirMatches.length > 1) {
    output(
      {
        removed: null,
        error:
          `Phase ${normalized} is ambiguous: ${phaseDirMatches.length} directories match `
          + `(${phaseDirMatches.map((m) => `"${m}"`).join(', ')}). Refusing to remove any of them. `
          + (removeContext
            ? 'Remove the stale duplicate directory or give it a distinct bracket phase identity, then retry.'
            : 'Set a distinct project_code in .planning/config.json, or pass the full directory name.'),
        ambiguous_matches: phaseDirMatches,
        directory_deleted: null,
        renamed_directories: [],
        renamed_files: [],
        roadmap_updated: false,
        state_updated: false,
      },
      raw,
    );
    return null;
  }
  const targetDir = phaseDirMatches[0] || null;
  const customTarget = targetDir !== null && (directoryContext.directoryIds?.[targetDir] !== undefined
    || phaseIdMod.customDirectoryCandidates(targetDir, directoryContext).length > 0);
  const stableIds = new Set(subdirs.flatMap(dir => phaseIdMod.customDirectoryCandidates(dir, directoryContext))
    .map(id => (isCustomPhaseId(id) ? id : normalizePhaseName(id)).toLowerCase()));


  const roadmapContentBeforeRemoval = removeContext ? fs.readFileSync(roadmapPath, 'utf-8') : null;
  if (removeContext) {
    const targetId = bracketPhaseId(removeContext, removedInt, removedSubphase);
    const legacyOnly = legacyOnlyBracketRemovalTarget(
      subdirs,
      roadmapContentBeforeRemoval!,
      targetPhase,
      targetId,
      targetDir !== null,
    );
    if (legacyOnly) {
      const evidence = [
        ...legacyOnly.directories.map((dir) => `directory ${JSON.stringify(dir)}`),
        ...legacyOnly.headings.map((heading) => `heading ${JSON.stringify(heading)}`),
      ].join('; ');
      // roadmap upgrade converts nothing once config selects bracket (it
      // refuses a partial migration and treats an all-bracket ROADMAP as
      // done), so name the conversion itself.
      const directoryPrefix = legacyOnly.directories.length > 0
        ? ` (directory prefix ${JSON.stringify(bracketDirPrefix(targetId))})`
        : '';
      error(
        `Cannot remove phase ${normalized} under the bracket convention: it resolves only to `
        + `legacy-spelled artifacts (${evidence}). Convert them to the bracket spelling `
        + `${renderPhaseId(targetId)}${directoryPrefix} before removing this phase.`,
      );
    }
  }

  let checkedSummaries: string[] = [];
  if (targetDir) {
    const summaries = summaryFilesAtRisk(path.join(phasesDir, targetDir));
    if ('files' in summaries) checkedSummaries = summaries.instances;
    if ('blocked' in summaries) {
      refuseBlocked(summaries);
    } else if (!force) {
      if ('broken' in summaries) {
        error(
          `Phase ${targetPhase}: ${shown(summaries.broken)} ${summaries.problem}, so no summaries can be read `
          + 'from it. Repair it, or use --force to remove anyway.',
        );
      } else if (summaries.files.length > 0) {
        // Only the summaries the scan counts are called executed plans; a name alone says no more than it does.
        const executed = summaries.files.length - summaries.uncounted.length;
        const byName = quotedNameList(summaries.uncounted);
        const named = `with "summary" in their name may record finished work: ${byName}.`;
        error(executed > 0
          ? `Phase ${targetPhase} has ${executed} executed plan(s). Use --force to remove anyway.${byName ? ` Files ${named}` : ''}`
          : `Phase ${targetPhase}: files ${named} Use --force to remove anyway.`);
      }
    }
  }

  // #4304: compute the ONE renumber mapping shared by the disk
  // rename and the ROADMAP rewrite before either runs, from the roadmap
  // content as it stands right now (only the target directory is about to
  // be deleted below; deletion does not change which OTHER identities the
  // scan finds). Both consumers below apply this exact mapping so they
  // cannot independently diverge on a decimal sub-phase identity.
  const preRemovalRanges = roadmapContentBeforeRemoval
    ? currentMilestoneRawRanges(roadmapContentBeforeRemoval, ctx, 'bracket')
    : null;

  // #4304: refuse before any mutation when the target's own
  // heading/checklist line lives entirely OUTSIDE the milestone window the
  // read side located — a mislocated window (a decoy heading carrying the
  // active version token before the real milestone heading, a document-level
  // Progress heading placed before it, or no milestone heading at all)
  // otherwise lets the destructive delete/rename below proceed while the
  // ROADMAP rewrite silently never reaches the target's real lines. Does not
  // attempt to fix the window's own selection (PR-6 / #4751 territory) —
  // only refuses instead of half-applying.
  //
  // #4304: NOT additionally gated on `targetDir` — a ROADMAP-only
  // target (a phase `phase add` created with no directory materialized yet)
  // on a mislocated window still half-applied under the `targetDir` gate:
  // later directories renamed and their ROADMAP lines renumbered onto the
  // target's identity while the target's own heading/checklist survived,
  // with an empty report. The guard reads only ROADMAP content (never
  // `targetDir` itself), so gating it on a directory that may not exist
  // protected nothing; with no directory and no matching ROADMAP line the
  // guard already reports no outside line.
  if (removeContext) {
    const guardTargetId = bracketPhaseId(removeContext, removedInt, removedSubphase);
    const { outside, hasLiveTarget } = bracketOwnedLineOutsideActiveWindow(
      roadmapContentBeforeRemoval!,
      guardTargetId,
      preRemovalRanges,
    );
    if (outside) {
      const windowDescription = preRemovalRanges
        ? `the located milestone window starting at line ${
          roadmapContentBeforeRemoval!.slice(0, preRemovalRanges.primary.start).split('\n').length
        } (${
          roadmapContentBeforeRemoval!
            .slice(preRemovalRanges.primary.start, roadmapContentBeforeRemoval!.indexOf('\n', preRemovalRanges.primary.start))
            .trim()
        })`
        : 'no milestone heading at all';
      error(
        `Cannot remove phase ${normalized}: its own heading/checklist line `
        + `(ROADMAP.md line ${outside.lineNumber}: ${JSON.stringify(outside.text)}) `
        + `lies outside ${windowDescription}. ROADMAP.md's milestone heading was not `
        + 'found where expected; verify the ROADMAP.md structure before removing.',
        ERROR_REASON.USAGE,
      );
    }
    if (targetDir === null && !hasLiveTarget) {
      error(
        `Cannot remove phase ${normalized}: no directory or live heading/checklist exists in the active milestone window.`,
        ERROR_REASON.USAGE,
      );
    }
  }

  // #4304: refuse before any mutation when an INTEGER phase
  // still has its own sub-phases. Without this, computeBracketRenumberMapping's
  // filter (phase > removedInt only) never touches the removed phase's OWN
  // sub-phases: they stay orphaned on disk/ROADMAP while the NEXT phase's
  // sub-phases renumber onto the SAME identities, manufacturing duplicates
  // (legacy has the same defect on its own path — parity, not fixed there).
  if (removeContext && removedSubphase === undefined) {
    const ownSubphases = bracketPhaseOwnSubphases(
      phasesDir,
      roadmapContentBeforeRemoval!,
      preRemovalRanges,
      removeContext,
      removedInt,
    );
    if (ownSubphases.length > 0) {
      error(
        `Cannot remove phase ${normalized}: it still has sub-phase(s) `
        + `${ownSubphases.map((id) => renderPhaseId(id)).join(', ')}. `
        + 'Remove the sub-phase(s) first, then remove the phase.',
      );
    }
  }

  const bracketMapping = removeContext
    ? computeBracketRenumberMapping(
      phasesDir,
      roadmapContentBeforeRemoval!,
      preRemovalRanges,
      removeContext,
      removedInt,
      removedSubphase,
    )
    : [];

  // #4304: the mapping inventories only canonical bracket spellings. Refuse
  // before any mutation while a legacy spelling resolves to an identity it
  // deletes, renumbers, or renumbers onto; renumbering around it would leave
  // that spelling on its old number for the reader to misattribute.
  if (removeContext) {
    const entangled = legacySpellingsEntangledWithBracketRemoval(
      phasesDir,
      roadmapContentBeforeRemoval!,
      preRemovalRanges,
      removeContext,
      removedInt,
      removedSubphase,
      bracketMapping,
    );
    if (entangled.length > 0) {
      error(
        `Cannot remove phase ${normalized}: phase remove renumbers only bracket spellings, and `
        + `${entangled.length === 1 ? 'this legacy spelling resolves' : 'these legacy spellings resolve'} `
        + `to a phase it would delete or renumber: ${entangled.map(describeEntangledLegacySpelling).join('; ')}. `
        + 'Convert each to its bracket spelling, then retry.',
      );
    }
  }

  let bracketTitle: string | null = null;
  if (removeContext) {
    const targetId = bracketPhaseId(removeContext, removedInt, removedSubphase);
    const unrepresentable = unrepresentableBracketIdsAffectedByRemoval(
      roadmapContentBeforeRemoval!,
      preRemovalRanges,
      removedInt,
      removedSubphase,
    );
    if (unrepresentable.length > 0) {
      error(
        `Cannot remove phase ${normalized}: the active milestone lists phase id(s) `
        + `${unrepresentable.join(', ')} that are not representable in the bracket convention, `
        + 'so phase remove can neither delete nor renumber them alongside their siblings. '
        + 'Renumber or remove them first, then retry.',
      );
    }

    const plan = planBracketRoadmapRemoval(roadmapContentBeforeRemoval!, targetId, bracketMapping, ctx);
    bracketTitle = plan.targetTitle;
    if (plan.survivingTargetRows.length > 0) {
      error(
        `Cannot remove phase ${normalized}: ROADMAP.md has table row(s) keyed by ${renderPhaseId(targetId)} `
        + `outside the milestone's own Progress tables (${plan.survivingTargetRows.map((row) => JSON.stringify(row.trim())).join(', ')}). `
        + 'Removing the phase would leave each row naming an identity a renumbered sibling takes over. '
        + 'Delete or re-key those rows first, then retry.',
      );
    }

    const currentPhase = stateCurrentPhaseAffectedByBracketRemoval(ctx, targetId, bracketMapping);
    if (currentPhase !== null) {
      error(
        `Cannot remove phase ${renderPhaseId(targetId)}: STATE.md's current phase is ${currentPhase}, which this `
        + 'removal deletes or renumbers, and phase remove does not rewrite the current-phase fields. '
        + 'Bracket phase remove deletes only phases after the current phase. To remove this one, point STATE.md\'s '
        + `current phase at a phase before ${renderPhaseId(targetId)}, or, when there is none, clear the current-phase `
        + 'fields (frontmatter current_phase, the Current Phase field and the Current Position Phase line), then retry.',
      );
    }
  }

  // Validate every bracket rename destination before deleting the target or
  // changing ROADMAP/STATE, so a planted symlink produces a clean refusal
  // with the planning tree untouched.
  if (removeContext) {
    assertBracketRenameDestinationsSafe(phasesDir, removeContext, bracketMapping, targetDir);
  }

  // #5118 (no write before the error): the STATE.md rewrite below rebuilds the
  // frontmatter from EVERY surviving phase's report (buildStateFrontmatter →
  // isPhaseComplete), and it runs AFTER the directory removal, the sibling
  // renames and the ROADMAP rewrite. Validate every surviving phase's report
  // here, BEFORE the first write, so a report whose `status` is outside the
  // closed set fails this command having written nothing (the removed phase's
  // own report is not read afterwards — it is excluded). The set is the one the
  // rebuild scans (`statePhaseDirsToScan`: milestone-scoped, deduped), so a
  // survivor OUTSIDE that set — another milestone's phase directory — does not
  // block the remove.
  if (fs.existsSync(path.join(planningDir(ctx), 'STATE.md'))) {
    const survivorStatusError = findVerificationStatusError(
      stateMod.statePhaseDirsToScan(ctx).filter((d: string) => d !== targetDir).map((d: string) => path.join(phasesDir, d)),
      { convention: resolvePhaseIdConvention(ctx) },
    );
    if (survivorStatusError) throw survivorStatusError;
  }

  // #6643: plan every directory rename before the first delete, so a destination the renumbering cannot take
  // (a directory or file already there, or two sources onto one name) refuses with the planning tree untouched.
  // Each entry says which files inside the folder the renumbering renames.
  const renamePlan: { from: string; to: string; renames: (file: string) => boolean }[] =
    removeContext || customTarget || milestoneRemoval ? [] : isDecimal
      ? selectDecimalRenames(subdirs, parseInt(normalized.split('.')[0], 10), parseInt(normalized.split('.')[1], 10), directoryContext)
        .map((item) => ({
          from: item.dir,
          to: decimalRenameDirName(item),
          renames: (file) => file.includes(`${parseInt(normalized.split('.')[0], 10)}.${item.oldDecimal}`),
        }))
      : selectIntegerRenames(subdirs, parseInt(normalized, 10), directoryContext)
        .map((item) => ({ from: item.dir, to: integerRenameDirName(item), renames: (file) => integerArtifactPrefix(item, file) !== null }));

  // #7521: the renames pass over a linked phase folder, so it would keep a number that is no longer its own.
  let renumberedLinks: string[] = [];
  if (removeContext) {
    renumberedLinks = bracketIdsAmong(links, removeContext)
      .filter(({ id }) => bracketRemovalRenumbers(
        Number(id.phase), id.subphase === undefined ? undefined : Number(id.subphase), removedInt, removedSubphase,
      ))
      .map(({ dir }) => dir);
  } else if (!customTarget && !milestoneRemoval) {
    renumberedLinks = (isDecimal
      ? selectDecimalRenames(links, parseInt(normalized.split('.')[0], 10), parseInt(normalized.split('.')[1], 10), directoryContext)
      : selectIntegerRenames(links, parseInt(normalized, 10), directoryContext)).map(({ dir }) => dir);
  }
  if (renumberedLinks.length > 0) {
    const named = quotedNameList(renumberedLinks.map((dir) => toPosixPath(path.relative(ctx.projectRoot, path.join(phasesDir, dir)))));
    error(
      `Cannot remove phase ${targetPhase}: the removal renumbers ${named}, and a link keeps its old number. `
      + 'Nothing was changed. Move the folder it points to into its place, or remove the link by hand, then retry.',
    );
  }
  assertRenamesCollisionFree(phasesDir, subdirs, targetDir, renamePlan);
  refuseLinkedMatches();
  // #7521: whatever the delete, the renames or the rewrites would fail on is refused before the first of them.
  const toRenumber = removeContext
    ? bracketRenameCandidates(phasesDir, removeContext, bracketMapping).map(({ item, newDirName }) => {
      const token = bracketArtifactToken(item.id);
      return { from: item.dir, to: newDirName, renames: (file: string) => isBracketArtifact(token, file) };
    })
    : renamePlan;
  // A renumbered folder must be listable, and changeable only when a file inside it is renamed too.
  for (const { from, renames } of toRenumber) {
    const dir = path.join(phasesDir, from);
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') refuseBlocked({ blocked: dir, how: 'could not be listed', code: codeOf(err) });
    }
    const block = names.some(renames) ? accessBlock(dir, CHANGE_ENTRIES, 'cannot be changed') : null;
    if (block) refuseBlocked(block);
  }
  const blockedPath = [
    targetDir || toRenumber.length > 0 ? accessBlock(phasesDir, CHANGE_ENTRIES, 'cannot be changed') : null,
    accessBlock(roadmapPath, fs.constants.R_OK, 'cannot be read'),
    accessBlock(statePath, fs.constants.R_OK, 'cannot be read'),
  ].find((block) => block !== null);
  if (blockedPath) refuseBlocked(blockedPath);

  // What a failed step is taken back from. STATE.md is written last, and atomically, so a write of it
  // that fails leaves its bytes as they were. A copy of ROADMAP.md is put in `.planning/` before the
  // first rename, so restoring it is one rename that needs no space, and after a kill the bytes from
  // before are there. Beside it, a record of what is about to be done tells the cases of a kill apart.
  const backup = path.join(planning, phaseLocatorMod.UNFINISHED_REMOVAL_ROADMAP);
  const recordPath = path.join(planning, phaseLocatorMod.UNFINISHED_REMOVAL_RECORD);
  // The id the ROADMAP.md entry of a numbered or custom phase is found by.
  const roadmapId = directoryContext.directoryIds?.[targetDir ?? '']
    ?? (targetDir ? phaseIdMod.customDirectoryCandidates(targetDir, directoryContext)[0] : undefined)
    ?? targetPhase;
  const roadmapEntry = fs.lstatSync(roadmapPath);
  const roadmapLink = roadmapEntry.isSymbolicLink() ? fs.readlinkSync(roadmapPath) : null;
  const roadmapBefore = fs.readFileSync(roadmapPath);
  const rewrite: RoadmapRewrite = { path: roadmapPath, backup, link: roadmapLink, before: roadmapBefore, written: roadmapBefore };
  const moved: Move[] = [];
  const move: Mover = (from, to) => {
    try {
      retryRenameSync(from, to);
    } catch (err) {
      if (renameTookEffect(from, to)) moved.push({ from, to });
      throw err;
    }
    moved.push({ from, to });
  };

  // #7521: the marker: the phase's folder under its unfinished name, or an empty folder for a phase
  // that has none. It is there from here to the last rewrite.
  const aside: { from: string | null; to: string | null } = { from: targetDir ? path.join(phasesDir, targetDir) : null, to: null };
  const record: Parameters<typeof phaseLocatorMod.removalRecordBytes>[0] = {
    version: 1,
    phase: removeContext ? renderPhaseId(bracketPhaseId(removeContext, removedInt, removedSubphase)) : targetPhase,
    title: removeContext ? bracketTitle : roadmapParserMod.getRoadmapPhaseInternal(ctx, roadmapId)?.phase_name ?? null,
    renames: toRenumber.map(({ from, to }) => [from, to]),
    before: phaseLocatorMod.removalHash(roadmapBefore),
  };
  const mode = fs.statSync(roadmapPath).mode & 0o777;
  const saveRecord = (): void => platformRestoreFileSync(recordPath, phaseLocatorMod.removalRecordBytes(record), { mode });
  const giveUp = (target: string, what: string, code: string): void => {
    deleteRemovalFiles(ctx, backup, recordPath);
    error(`Phase ${targetPhase}: ${shown(target)} ${what} (${code}). Nothing was changed. Restore access to it, then retry.`);
  };
  // The record first: whatever is cut from here on, there is one to read.
  try {
    saveRecord();
  } catch (err) {
    giveUp(recordPath, 'could not be written', codeOf(err));
  }
  try {
    platformRestoreFileSync(backup, roadmapBefore, { mode });
  } catch (err) {
    giveUp(backup, 'could not be written', codeOf(err));
  }
  if (aside.from !== null) {
    const result = setFolderAside(aside.from, [planning, phasesDir]);
    if ('aside' in result) aside.to = result.aside;
    else giveUp(aside.from, 'could not be renamed', result.code);
  } else {
    const marker = path.join(planning, `${UNFINISHED}phase-${normalized.replace(/[^A-Za-z0-9.-]/g, '-')}`);
    try {
      platformEnsureDir(planning);
      fs.mkdirSync(marker);
      aside.to = marker;
    } catch (err) {
      giveUp(marker, 'could not be created', codeOf(err));
    }
  }

  let step = `Failed to renumber phase directories after removing phase ${targetPhase}`;
  /** #7521: a failed step is undone; only when the undo fails does the command stop part way. */
  const abandon = (failure: unknown): never => {
    const why = `${step}: ${planScanMod.printableName(failure instanceof Error ? failure.message : String(failure))}.`;
    const { roadmapRestored, complete } = undoRemoval(rewrite, moved, aside);
    if (complete) {
      const copy = deleteRemovalFiles(ctx, backup, recordPath);
      return error(`${why} Nothing was changed.${copy ? ` ${roadmapCopyNotice(copy)}` : ''}`);
    }
    const renamed = moved.map(({ from, to }) => `${shown(to)} is still renamed from ${shown(from)}`);
    const asideIs = (at: string): string => (aside.from === null
      ? `${shown(at)} marks the unfinished removal`
      : `the removed phase's folder is at ${shown(at)}${isIgnoredByGit(path.dirname(at), path.basename(at)) ? '' : ', and git does not ignore that folder'}`);
    const left = [
      ...(roadmapRestored ? [] : [
        `${shown(roadmapPath)} was not restored`
        + (fs.existsSync(backup) ? ` (its bytes from before are in ${shown(backup)})` : ''),
      ]),
      ...renamed.slice(0, 5),
      ...(renamed.length > 5 ? [`${renamed.length - 5} more renames were not taken back`] : []),
      ...(aside.to === null ? [] : [asideIs(aside.to)]),
    ];
    return error(
      `${why} The removal stopped part way and could not be undone: ${left.join('; ')}. `
      + 'Do not run this command again until that is put right: later phases may already carry new numbers.',
    );
  };
  const attempt = <T,>(change: () => T): T => {
    try { return change(); } catch (e) { return abandon(e); }
  };

  let renamedDirs: { from: string; to: string }[] = [];
  let renamedFiles: { from: string; to: string }[] = [];
  let renamedFileCollisions: { from: string; to: string; displaced_to: string | null }[] = [];
  try {
    if (removeContext) {
      // #4304: reuse the SAME removedInt/removedSubphase validated
      // above (before deletion) instead of re-deriving from `normalized`,
      // which is NaN for a qualified id like `CK.02-02`.
      const renamed = renameBracketPhases(
        phasesDir,
        removeContext,
        bracketMapping,
        move,
      );
      renamedDirs = renamed.renamedDirs;
      renamedFiles = renamed.renamedFiles;
      renamedFileCollisions = renamed.renamedFileCollisions;
    } else if (!customTarget && isDecimal) {
      const renamed = renameDecimalPhases(
        phasesDir,
        parseInt(normalized.split('.')[0], 10),
        parseInt(normalized.split('.')[1], 10),
        directoryContext,
        move,
      );
      renamedDirs = renamed.renamedDirs;
      renamedFiles = renamed.renamedFiles;
      renamedFileCollisions = renamed.renamedFileCollisions;
    } else if (!customTarget && !milestoneRemoval) {
      const renamed = renameIntegerPhases(phasesDir, parseInt(normalized, 10), directoryContext, move);
      renamedDirs = renamed.renamedDirs;
      renamedFiles = renamed.renamedFiles;
      renamedFileCollisions = renamed.renamedFileCollisions;
    }
  } catch (e) {
    // #2245 audit (was ERROR-HIDING): the renames run ON DISK one at a time, so a mid-loop
    // failure leaves SOME directories renumbered and others not. Falling through to the ROADMAP
    // rewrite would number it as if ALL of them were. `moved` holds what was renamed, for the undo.
    abandon(e);
  }

  step = `Failed to remove phase ${targetPhase}`;
  const beforeRoadmapWrite = (text: string): void => {
    rewrite.written = Buffer.from(text);
    record.after = phaseLocatorMod.removalHash(rewrite.written);
    saveRecord();
  };
  const bracketRoadmapRewrite = attempt(() => (removeContext
    ? updateRoadmapAfterBracketPhaseRemoval(
      roadmapPath,
      removedInt,
      removedSubphase,
      removeContext,
      bracketMapping,
      ctx,
      beforeRoadmapWrite,
    )
    : null));
  const progressWarnings: string[] = [];
  const roadmapRewritten: { updated: boolean } = bracketRoadmapRewrite
    ?? attempt(() => updateRoadmapAfterPhaseRemoval(
      roadmapPath,
      roadmapId,
      isDecimal,
      parseInt(normalized, 10),
      ctx,
      customTarget,
      stableIds,
      progressWarnings,
      beforeRoadmapWrite,
    ));
  const roadmapUpdated = roadmapRewritten.updated;

  let stateUpdated = false;
  if (fs.existsSync(statePath)) {
    // #2640: report whether STATE.md content actually changed, not just file
    // existence (fs.existsSync was trivially true). Also ensure the body
    // transform produces a diff so readModifyWriteStateMd's no-op guard
    // (#948) doesn't skip the frontmatter resync — without that, the
    // progress.* frontmatter block stays stale when the body has no
    // 'Total Phases:' or 'of N' phrase.
    stateUpdated = attempt(() => rewriteStateUnderLock(
      ctx,
      statePath,
      (stateContent: string) => {
        let modified = stateContent;
        const totalRaw = stateExtractField(modified, 'Total Phases');
        if (totalRaw) {
          // #3572 review: clamp at 0 — a stale 'Total Phases: 0' (e.g. written by
          // an earlier remove whose dir-count was 0) must not decrement to -1 on
          // the next removal.
          modified =
            stateReplaceField(
              modified,
              'Total Phases',
              String(Math.max(0, parseInt(totalRaw, 10) - 1)),
            ) || modified;
        }
        const ofMatch = modified.match(/(\bof\s+)(\d+)(\s*(?:\(|phases?))/i);
        if (ofMatch) {
          modified = modified.replace(
            /(\bof\s+)(\d+)(\s*(?:\(|phases?))/i,
            `$1${Math.max(0, parseInt(ofMatch[2], 10) - 1)}$3`,
          );
        }
        // #7521: the position line may give its total with neither `(` nor `phases` after it, which the
        // match above does not take, so it never counts this line a second time.
        for (const field of ['Current Phase', 'Phase']) {
          const position = /^(\S+\s+of\s+)(\d+)(?!\.?\d|\s*(?:\(|phases?))(.*)$/i.exec(stateExtractField(modified, field) ?? '');
          if (!position) continue;
          const [, head, total, tail] = position;
          modified = stateReplaceField(modified, field, `${head}${Math.max(0, parseInt(total, 10) - 1)}${tail}`) || modified;
        }
        // #2640: if neither body field was found, the transform is a no-op.
        // readModifyWriteStateMd's no-op guard (#948) would then skip the
        // frontmatter resync, leaving progress.* stale. Force a body diff
        // ONLY when a phase directory was actually removed (targetDir !== null)
        // so the guard passes and syncStateFrontmatter rebuilds the frontmatter
        // from the post-deletion disk/ROADMAP state. Without the targetDir gate,
        // a no-op removal (ROADMAP-only phase, no directory) would inject a
        // spurious 'Total Phases:' line into a body that intentionally lacked one.
        if (targetDir && modified === stateContent) {
          // subdirs was read before the deletion; excluding the removed target
          // gives the remaining count. Renumbering changes names but not count.
          //
          // #2528: exclude the directory that was ACTUALLY deleted, by identity,
          // rather than re-deriving "which dir was the target" from the query.
          // The two are not the same predicate here: `targetDir` comes from
          // `matchPhaseDirs`, whose bare-integer fallback resolves digit-leading
          // dirs (`05-80-20-cleanup` for query `5`) that `phaseTokenMatches`
          // reports as non-matching — so a token re-derivation would count the
          // just-deleted directory as still present and write a `Total Phases`
          // one too high. Identity is also what the comment above already
          // claims this filter does, and the block is gated on targetDir.
          // (#3572 note: this body field counts DIRECTORIES on disk; the
          // frontmatter progress.* block is rebuilt by syncStateFrontmatter
          // from the post-removal ROADMAP — the two counts legitimately differ
          // when phases exist in ROADMAP without directories.)
          const remainingPhases = Math.max(0, subdirs.filter((d) => d !== targetDir).length);
          if (totalRaw) {
            modified =
              stateReplaceField(modified, 'Total Phases', String(remainingPhases)) || modified;
          } else {
            // No 'Total Phases:' field in the body — insert one at the start of
            // the BODY so the no-op guard sees a diff. #3572: the former
            // whole-content prepend landed the line BEFORE the opening '---'
            // fence and corrupted STATE.md into two frontmatter blocks.
            // syncStateFrontmatter will still rebuild the frontmatter
            // progress.* block from the real disk/ROADMAP count.
            modified = insertStateBodyFieldAtTop(modified, `Total Phases: ${remainingPhases}`);
          }
        }
        return modified;
      },
    ));
  }

  // #7521: ROADMAP.md and STATE.md are written, and the record says so: a later refusal needs that where
  // ROADMAP.md reads the same before and after. A record that cannot be rewritten does not undo a removal
  // that is complete.
  record.stage = 'written';
  try { saveRecord(); } catch { /* it is deleted below */ }

  // The marker gets its finished name, so it stops counting as unfinished. Should that rename fail, the
  // removal is complete all the same: the folder is deleted under this name. Then the copy and the record go.
  let setAside = aside.to!;
  const finished = path.join(
    path.dirname(setAside),
    `.removed-${path.basename(setAside).slice(UNFINISHED.length)}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    retryRenameSync(setAside, finished);
    setAside = finished;
  } catch {
    if (renameTookEffect(setAside, finished)) setAside = finished;
  }
  // A folder that kept its unfinished name still counts as one, so the record stays until it is gone.
  const pending = path.basename(setAside).startsWith(UNFINISHED) ? { copy: backup, record: recordPath } : null;
  const copyLeft = pending === null ? removeRemovalFiles(ctx, targetPhase, backup, recordPath) : null;

  return {
    setAside,
    summaries: checkedSummaries,
    copyLeft,
    pending,
    report: {
      removed: targetPhase,
      directory_deleted: targetDir,
      renamed_directories: renamedDirs,
      renamed_files: renamedFiles,
      renamed_file_collisions: renamedFileCollisions,
      // #3685: mirror requirementsUpdated's diff-tracking contract — true only
      // when updateRoadmapAfterPhaseRemoval's content diff detected a real
      // change, not hardcoded regardless of whether ROADMAP.md's content
      // actually changed.
      roadmap_updated: roadmapUpdated,
      ...(bracketRoadmapRewrite
        ? {
            roadmap_lines_rewritten: bracketRoadmapRewrite.roadmapLinesRewritten,
            references_left_untouched: bracketRoadmapRewrite.referencesLeftUntouched,
          }
        : {}),
      state_updated: stateUpdated,
      ...(progressWarnings.length > 0 ? { warnings: progressWarnings } : {}),
    },
  };
}

interface WriteSpec {
  filePath: string;
  before: string;
  after: string;
}

/**
 * #3227: returns the count of writes actually applied (entries whose
 * `before` differed from `after` and were therefore written to disk) — the
 * caller (`cmdPhaseComplete`) uses this as its publish-gate signal, since a
 * re-run against an already-completed phase can produce a `writes[]` array
 * where every entry is byte-identical to what's already on disk.
 */
function writePlanningFileSet(writes: WriteSpec[]): number {
  const applied: WriteSpec[] = [];
  try {
    for (const write of writes) {
      if (write.before === write.after) continue;
      platformWriteSync(write.filePath, write.after);
      applied.push(write);
    }
  } catch (err) {
    for (const write of applied.reverse()) {
      try {
        platformWriteSync(write.filePath, write.before);
      } catch (rollbackErr) {
        const errObj = err as Error & { rollbackError?: unknown };
        errObj.rollbackError = rollbackErr;
        const rollbackMsg =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        errObj.message +=
          `\nWARNING: rollback failed while restoring ${write.filePath} ` +
          `(${rollbackMsg}). Planning files under .planning/ may be left in an ` +
          `inconsistent, partially rolled back state. Inspect ROADMAP.md / REQUIREMENTS.md / ` +
          `STATE.md before re-running phase complete.`;
        break;
      }
    }
    throw err;
  }
  return applied.length;
}

function phaseDisplayNameFromRoadmap(roadmapContent: string | null, phaseNum: string | null): string | null {
  if (!roadmapContent || !phaseNum) return null;
  const phaseEscaped = phaseMarkdownRegexSource(phaseNum);
  // #5007 (Phase 6 / ADR-4910 §8): buildPhaseHeadingRegex (src/roadmap.cts) is
  // anchored `^...$` with no 'm' flag by design — it expects one
  // already-tokenized heading LINE, not a `^`/`m` scan against multi-line
  // content directly. Routed through tokenizeHeadings first (the same real
  // refactor searchPhaseInContent's own usage already requires), not a pure
  // regex-literal swap. Adopts buildPhaseHeadingRegex's ANY_BRACKET baseline —
  // a deliberate widening, matching getRoadmapModeForPhase's identical choice
  // above: this is a real-heading reader, so it inherits the same bracket-tag
  // tolerance searchPhaseInContent already applies everywhere else.
  const headingPattern = buildPhaseHeadingRegex(phaseEscaped);
  const matchedHeading = tokenizeHeadings(roadmapContent).find((h) => headingPattern.test(h.text));
  if (!matchedHeading) return null;
  const heading = matchedHeading.text.match(headingPattern);
  if (!heading) return null;
  const name = stripInsertedMarker(heading[1]);
  return name || null;
}

function phaseDisplayNameFromSlug(slug: string | null): string | null {
  if (!slug) return null;
  const name = slug.replace(/-/g, ' ').trim();
  return name || null;
}

// ─── #3697: the `**Requirements**:` line under-selection detector ────────────
//
// EXTRACTED from cmdPhaseComplete (round 3, review finding Blocker 1). The
// detection logic below is a parser, so `RULESET.TESTS.property-based-testing`
// requires at least one fast-check property test over it — and that is not
// reachable while the logic is a closure inside a command that only a
// subprocess can invoke (every #3697 test spawns the CLI; 100 fc runs cannot).
// Extraction is therefore load-bearing, not tidying: it is what makes the
// property test and the 2048-boundary fixtures (Blocker 2) expressible at all.
//
// BEHAVIOUR IS UNCHANGED BY THE MOVE. The two tokenizations below stay
// deliberately DIFFERENT and are co-located so they cannot drift apart:
//   * the SELECTOR strips `[` and `]` only, then splits on `[,\s]+`. Its output
//     IS `citedReqIds` — the ledger-writing set — so widening it would change
//     what phase-complete marks, which #3697 explicitly does not do.
//   * the DETECTOR additionally shaves brackets/quotes/emphasis and trailing
//     sentence punctuation, so it can see an operator or an ID that the
//     selector's stricter shape filter rejects.
// The gap between them is not a defect: it is why `ADR-7)` is not selected
// while `ADR-7` is still nameable in a warning.
//
// The `**Requirements**: TBD` placeholder is what phase.add / -batch / -insert
// seed (three sites in this file — locate them by the literal
// `Requirements**: TBD`, never by line number: an earlier revision of this
// comment cited 833/920/1078, which had drifted to 1132/1237/1413 by round 3).
// The shipped comma-list template is `gsd-core/templates/roadmap.md:32`.
type RequirementsLineAnalysis = {
  /** The ledger-writing set — byte-identical to the pre-extraction selector. */
  citedReqIds: string[];
  /** The detector's shaved tokens (see the tokenization note above). */
  tokens: string[];
  /** R1 — tokens that are THEMSELVES a range (`RANGE-01..RANGE-05`). */
  rangeTokens: string[];
  /** R2 — a bare operator with a selected, interior-implying ID either side. */
  hasSpacedRange: boolean;
  /** R2' — an operator GLUED to one endpoint (`RANGE-01 -RANGE-05`). */
  hasGluedRangeFragment: boolean;
  /** R3 — zero selection on a non-placeholder line, with ID-shaped residue. */
  inertIdShaped: string[];
  /**
   * R3b — zero selection on a non-placeholder line that carries ANY content.
   *
   * This is #3697's AC-1b/AC-4 verbatim ("warn when `citedReqIds.length === 0`
   * while the raw capture is non-empty and not `TBD`"), and it is deliberately
   * NOT gated on ID-shaped residue the way R3 is. Round 4 measured the reason:
   * every one of the fifteen #2334/#2339 negative-space fixtures is held
   * silent by non-zero SELECTION or by `placeholderLed`, and not one of them by
   * the ID-shape gate — so the gate was buying no negative space while costing
   * the acceptance criterion. `Deferred`, `N/A`, `Pending`, `TBA` and `-` were
   * silent because of it, while the docs, this census and the advice string all
   * said they warned.
   */
  zeroSelectionInert: boolean;
  /**
   * R4 — REQ-IDs the SELECTOR dropped because a delimiter was glued to them.
   *
   * `REQ-01; REQ-02` selects only `REQ-02`: the selector splits on `[,\s]+`,
   * so `REQ-01;` keeps its semicolon and fails the anchored ID shape. This is
   * #3697's own half-success failure mode — `requirements_updated: true` with
   * a silently unmarked requirement — reached by one wrong delimiter.
   *
   * Round 4 review called this indistinguishable from a parenthesised
   * citation, because `(ADR-7)` also shaves to a bare ID. At the RAW token
   * level they are not: `REQ-01;` is shaved of a trailing DELIMITER,
   * `ADR-7)` of a citation wrapper. This rule keys on that shave class and
   * requires the token to sit outside any parenthetical, which is what keeps
   * `(see ADR-7: section 3)` silent.
   */
  delimiterDroppedIds: string[];
  /** Tokens past the scan cap that could carry an ID — reported, never dropped. */
  oversizedTokens: string[];
  /** ID-shaped tokens the selector did not take. Reported as a fact; never routes. */
  unselectedIdShaped: string[];
  /** The line leads with `TBD` / `None`. */
  placeholderLed: boolean;
  /** R2's hits, as `[left, right]` endpoint pairs, so the channel below can ask
   *  about the endpoints the rule actually fired on. */
  spacedRangePairs: Array<[string, string]>;
  /**
   * Nothing on the line was DEMONSTRABLY dropped: no rule that names a specific
   * unselected ID fired, and any spaced range fired on endpoints the selector
   * actually took.
   *
   * This is the shared precondition of both NON-assertive voices — the
   * ambiguous range reading and the over-cap "not classified" report — and it
   * is named once because they had drifted apart. Round 7 review, Minor 1:
   * `rangeReadingOnly` carried the conjunction inline and omitted the cap,
   * while the over-cap channel carried its own copy that excluded a spaced
   * range wholesale. A line with a clean, fully-selected range beside an
   * unexamined over-cap token satisfied neither guard as intended and reached
   * the ambiguous voice.
   */
  nothingDemonstrablyDropped: boolean;
  /**
   * The round-3 channel discriminator (review finding Major 3). True when the
   * ONLY thing to report is a range *reading*: R2 fired, no other rule did, and
   * every endpoint R2 fired on was actually selected. Nothing was dropped, so
   * the line did not fail to parse and the warning must not claim it did.
   *
   * This is deliberately RULE-SCOPED rather than line-global. A line-global
   * "was anything ID-shaped left unselected?" test reads correctly on the
   * motivating example and misroutes as soon as the line carries an unrelated
   * parenthesised citation: `RANGE-01, RANGE-02 — RANGE-05 deferred per
   * (ADR-7)` has `(ADR-7)` outside the selector's bracket strip, so a global
   * test calls it a drop and sends the line back to the assertive channel —
   * reinstating exactly the false "could not be parsed" claim Major 3 is
   * about, and contradicting #3697-4, which pins a parenthetical citation as
   * NOT unparsed residue. Only the rules that fired may speak.
   */
  rangeReadingOnly: boolean;
  /** Any rule fired — the line warrants a warning. */
  warn: boolean;
};

// A range operator, enumerated. CENSUS (round 3): the domain is "separator
// spellings an author can put between two REQ-IDs", which is open, so the
// enumeration draws a boundary rather than covering it. Reached: ASCII `..`+,
// the seven Unicode dashes that are the SAME operator at different codepoints
// (U+2010 hyphen, U+2011 non-breaking hyphen, U+2012 figure dash, U+2013 en,
// U+2014 em, U+2015 horizontal bar, U+2212 minus) plus ASCII `-`, U+2026
// ellipsis, and the words `to`/`thru`/`through`. NOT reached, and the
// consequence is a silent under-selection — #3697's own defect — for that
// spelling: `→`, `~`, `..=`, `..<`, `until`, and `up to` (two tokens, so it
// cannot be one operator token at all). Those stay out deliberately: each is a
// symbol or word with an independent non-range use between two IDs, which is
// the over-warning class #2334 cost three rounds. The Unicode dashes DO carry
// the ASCII hyphen's date/sub-number collision — an earlier round-3 commit
// claimed they did not, and was wrong — so they take the strict arm with it;
// see the rule below.
const REQ_RANGE_DASHES = '\\u2010\\u2011\\u2012\\u2013\\u2014\\u2015\\u2212';
// EVERY DASH IS STRICT — one rule, whatever the codepoint. `PREFIX-\d+ <dash>
// \d+` is also a date (`FY-2026-08`) and a sub-numbered ID (`API-2-01`), and
// that ambiguity is a property of the SHAPE, not of which dash key was pressed.
// The design already chose strictness for ASCII `-` on exactly this trade: a
// bare-hyphen tight range must carry a full ID on BOTH sides. Until round 3 the
// other dashes sat in the loose arm, so `RANGE-01 (target FY-2026<en-dash>08)`
// warned while its all-ASCII twin — pinned silent by #3697-4 — did not. That
// inconsistency predates this PR for U+2013/U+2014; round 3 briefly widened it
// to five more codepoints before this commit closed it for all seven.
// The cost is symmetric and already accepted: `RANGE-01, RANGE-02<dash>05`
// goes silent, exactly as `RANGE-01, RANGE-02-05` already does today. A bare
// `RANGE-02<dash>05` still warns — it selects nothing, so R3 catches it.
// LOOSE stays loose: `..`, `…` and the word operators have no date or
// sub-number reading between two numbers, so they keep the numeric endpoint.
const REQ_RANGE_OP = `(?:\\.{2,}|\\u2026|[${REQ_RANGE_DASHES}]|-|to|thru|through)`;
const REQ_RANGE_OP_LOOSE = `(?:\\.{2,}|\\u2026|to|thru|through)`;
const REQ_RANGE_OP_SYMBOL = `(?:\\.{2,}|\\u2026|[${REQ_RANGE_DASHES}]|-)`;
const REQ_RANGE_TOKEN_RE = new RegExp(
  `^([A-Z][A-Z0-9]*)-(?:\\d+)\\s*(?:${REQ_RANGE_OP_LOOSE}\\s*(?:\\1-)?|[-${REQ_RANGE_DASHES}]\\s*\\1-)\\d+$`,
  'i',
);
const REQ_PURE_RANGE_OP_RE = new RegExp(`^${REQ_RANGE_OP}$`, 'i');
const REQ_GLUED_RANGE_LEAD_RE = new RegExp(`^${REQ_RANGE_OP_SYMBOL}([A-Z][A-Z0-9]*-\\d+)$`, 'i');
const REQ_GLUED_RANGE_TRAIL_RE = new RegExp(`^([A-Z][A-Z0-9]*-\\d+)${REQ_RANGE_OP}$`, 'i');
const REQ_ID_SUBSTRING_RE = /[A-Z][A-Z0-9]*-\d+/i;
const REQ_ID_SHAPE_RE = /^[A-Z][A-Z0-9]*-\d+$/i;
const REQ_ID_PARTS_RE = /^([A-Z][A-Z0-9]*)-(\d+)$/i;
// `LETTERS-\d+-\d+` — a date (`FY-2026-08`) or a sub-numbered ID (`API-2-01`).
// REQ_RANGE_TOKEN_RE's strict-dash arm exists precisely to keep this shape
// silent, because nothing at token level can tell the three readings apart.
// Round 4 review Minor 2: the skipped-text rider re-reported it through the
// side door — `REQ_ID_SUBSTRING_RE` is unanchored, so `FY-2026-08` matches as
// `FY-2026` and landed in `unselectedIdShaped`. Whenever any OTHER rule fired
// on a line carrying a date annotation, the warning then told the author to
// "check whether any of it is a requirement" about a date. Not a false
// warning — the line was warning anyway — but false CONTENT, and it is the
// #2334 voice.
// `PREFIX-<digits>-<digits>` — the shape the strict-dash range rule refuses to
// act on because it is equally a date (`FY-2026-08`) and a sub-numbered id
// (`API-2-01`). NO regex separates those: `API-2026-08` is a legal requirement
// id and `FY-26-08` is a date, and both filters that tried scored a miss in
// each direction under the pre-push review's continuation.
//
// So the rider stops adjudicating and starts DISCLOSING. Round 4 Minor 2's
// real complaint was that the rider told the author to check whether a DATE
// was a requirement; the fix is to name the ambiguity rather than to guess at
// it — which is the same thing the two warning voices already do about a
// range separator.
const REQ_AMBIGUOUS_NUMERIC_RE = /^[A-Z][A-Z0-9]*(?:-\d+){2,}$/i;

// The token-length cap. It bounds REQ_ID_SUBSTRING_RE, the one UNANCHORED
// regex here, which backtracks quadratically on a pathological token. Round 3
// review Nit 6 objected that the anchored regexes were left uncapped on the
// strength of a comment asserting they scan linearly; they are applied through
// the same cap now, so the claim is enforced rather than asserted. No real
// REQ-ID-carrying token approaches this bound.
const REQ_TOKEN_SCAN_LIMIT = 2048;

/**
 * The Requirements-line warning KINDS, as a stable machine vocabulary (round 4
 * review Major 3).
 *
 * Before this, the kind existed only in the prose of the message, so every
 * consumer and every test had to regex an English sentence — and rewording a
 * message silently un-asserted the tests that pinned it. The repo already had
 * the settled seam for exactly these semantics: `diffLiveConfig` emits
 * `kind:'unverified'` for a truncated scan (`CONTEXT.md`), and
 * `WAVE_CLEANUP_WARNING` carries codes in `src/worktree-safety.cts`.
 *
 * Carried ALONGSIDE the prose, never instead of it. `warnings[]` is a
 * documented `string[]` in `phase complete`'s JSON output, rendered by
 * execute-phase.md's "If has_warnings is true" step, so changing its element
 * shape would be a breaking output-contract change for a shipped command. The
 * code is emitted as its own additive `requirements_line_warning` field.
 */
const REQ_LINE_WARNING_CODE = {
  /** ID-shaped content was demonstrably not selected — the line failed to parse. */
  misparse: 'req-line-misparse',
  /** A range READING is at stake; every endpoint the rule fired on was selected. */
  rangeReading: 'req-line-range-reading',
  /** A token past the scan cap means the line was not classified — never that it is clean. */
  unverified: 'req-line-unverified',
} as const;

type ReqLineWarningCode = (typeof REQ_LINE_WARNING_CODE)[keyof typeof REQ_LINE_WARNING_CODE];

/** The formatter's result. `null` still means CLEAN, which is a value, not a failure. */
type ReqLineWarning = { code: ReqLineWarningCode; message: string };

// R4 — a full ID with a trailing statement delimiter glued to it. ANCHORED on
// both ends, so it is linear and needs no cap of its own beyond the token
// length guard its caller applies.
// Zero-width, bidi-control, joiner and variation-selector codepoints. INVISIBLE
// to the author, and the pre-push review's continuation drove the consequence
// from both sides: a line of only these warned with nothing on screen to
// explain it, AND stripping them wholesale from the detector made
// `REQ-01<ZWSP>, REQ-02` go SILENT while the selector really did drop REQ-01 —
// #3697's own defect, introduced by the fix for its mirror image. So they are
// never stripped from the line: they are DECORATION on a token (R4 below) and
// absence-of-content for the empty test (visibleContent), which are two
// different questions about the same character.
const REQ_INVISIBLE_RE = /[\u00AD\u200B-\u200F\u2060-\u2064\u2066-\u2069\uFE0F\uFEFF]/g;
// The wrappers R4 shaves. Emphasis, quotes and backticks, because the SELECTOR
// shaves none of them — `**REQ-01**` is genuinely not selected and is a real,
// silent drop.
//
// PARENTHESES ARE DELIBERATELY ABSENT, and this is load-bearing. A parenthesis
// is this rule's citation MARKER, not decoration to shave: `(REQ-02)` and
// `(ADR-7)` are the same shape and the rule declines both. Including them here
// made `REQ-01, (REQ-02), REQ-03 — REQ-05` report a glued delimiter that was
// never there, and broke #3697-9d's channel routing with it — caught by the
// suite immediately after the widening.
const REQ_WRAPPER_RE = /^["'`*_~“”‘’]+|["'`*_~“”‘’]+$/g;
// An id with a list delimiter glued to EITHER end, once styling is removed.
// The capture is the bare id; a match means the delimiter was ADJACENT to it.
const REQ_DELIMITED_ID_RE = /^[;:]*([A-Z][A-Z0-9]*-\d+)[;:]*$/i;



/**
 * CENSUS (round 4): the domain is "separators an author writes between two
 * REQ-IDs INSTEAD of a comma" — distinct from the range-operator domain
 * censused above, and it had no census at all before this round.
 *
 * ROUND 4'S CENSUS WAS WRONG, AND THE WAY IT WAS WRONG IS THE LESSON. It swept
 * 26 spellings and concluded "exactly two — `; ` and `: `". It reached that
 * answer because it swept the ONE-SIDED form (`REQ-01; REQ-02`) for the
 * semicolon and colon, and only the BARE and SYMMETRIC forms (`|`, ` | `) for
 * every other separator. Different members of the domain were tested in
 * different shapes, so the conclusion could not have come out any other way.
 *
 * Re-swept round 5, fully crossed: 21 separators x {bare, trailing-space,
 * leading-space, both-spaces} = 84 combinations, driven through the built
 * artifact. 26 select both IDs, 24 under-select and already warn, and
 * 34 UNDER-SELECT SILENTLY. All 34 are the same shape — a separator glued to
 * exactly ONE of the two IDs, e.g. `REQ-01/ REQ-02` or `REQ-01 /REQ-02` — for
 * every punctuation except `,` (the real delimiter) and `;` / `:` (R4).
 * Measured silent: | / + & \ > . ! ? • · ؛ ； ， － ~ and the word operators
 * `and` / `plus` in trailing-space form.
 *
 * So the honest statement is that R4 covers TWO CHARACTERS of a domain that is
 * wide open, not that the domain has two members. The round-4 review
 * hand-listed the semicolon; the colon is its sibling and fails identically;
 * everything else in that list is disclosed here and NOT caught. Widening the
 * delimiter class is a small change and deliberately not made at the end of a
 * round: three successive cuts of this rule fired on a citation.
 *
 * THE GATE IS ADJACENCY, and it is the part to read. Styling is stripped, then
 * the delimiter must be touching the id: `REQ-01;`, `;REQ-02`, `**REQ-01;**`
 * and the backticked form all qualify. `**REQ-01**;` does NOT — outside the
 * styling a `;` is sentence punctuation, which is why `REQ-01, see **REQ-7**;
 * next topic` is a citation and not a drop. An INVISIBLE anywhere in the token
 * qualifies without an adjacency test, because nobody types one on purpose, so
 * it is corruption rather than intent.
 *
 * Markdown styling on its own is NOT a trigger and NOT reported. It reaches
 * the skipped-text rider, which names the id without asserting a drop — but a
 * rider only exists inside a MESSAGE, and a message only exists when some rule
 * set `warn`. On a line where nothing else fires, `REQ-01, **REQ-02**` is
 * wholly silent. Saying it is "left to the rider" reads as coverage and is
 * not; #3697-19m pins the silence so this comment cannot drift back.
 *
 * NOT reached, stated rather than fixed, and the second member is WIDER than
 * this comment first claimed:
 *   - anything inside a parenthetical. A parenthesis is this rule's citation
 *     MARKER, never decoration to shave — `(REQ-02)` and `(ADR-7)` are the
 *     same shape and the rule declines both.
 *   - a decorated id whose prefix is on NO selected id: `REQ-01, FOO-02: x`
 *     stays silent even when FOO-02 is real. Prefix agreement is what
 *     separates a drop from a bare citation — `REQ-01, see ADR-7: section 3`
 *     carries `ADR-7:` in exactly `REQ-01;`'s shape — and it is the module's
 *     own idiom, not a new heuristic (reqEndpointsImplyInterior already
 *     requires an agreeing prefix). The gate is NOT complete: a citation that
 *     DOES share a selected prefix (`ADR-01, see ADR-7: sec 3`) still fires,
 *     and nothing at token level separates that from a real drop. Saying so is
 *     the honest position; a prose heuristic on "see" is exactly the free-text
 *     detector this module exists to avoid.
 * The trade, plainly: an under-report on a rare shape over an over-report on a
 * common one — the same call the strict-dash rule makes.
 */
function reqDelimiterDroppedIds(rawLine: string, selected: Set<string>, cap: number): string[] {
  // MATCHED parenthetical spans are removed OUTRIGHT, not tracked as a depth.
  //
  // Two bugs died here. A running depth counter let an unbalanced `(` stay open
  // to end-of-line and swallow every real drop after it. Promoting a whole
  // token to immune because it CONTAINED a matched character then leaked the
  // other way: `REQ-01, REQ-02;(note) REQ-03` is one whitespace token, so the
  // parenthetical conferred immunity on the `REQ-02;` sitting outside it.
  // Deleting the span states what is actually meant — for this rule a citation
  // is not on the line — while an UNMATCHED paren is a typo and confers
  // nothing.
  //
  // Square brackets go too, exactly as the SELECTOR strips them: `[REQ-01;
  // REQ-02]` is the documented form and was silently dropping REQ-01.
  //
  // INVISIBLES STAY. They are the evidence this rule reads; the tokenizer
  // strips them for the classification rules, and the two sites answer two
  // different questions about the same character.
  const chars = [...String(rawLine).replace(/<!--[\s\S]*?-->/g, ' ')];
  const openStack: number[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] === '(') openStack.push(i);
    else if (chars[i] === ')' && openStack.length > 0) {
      const open = openStack.pop() as number;
      for (let j = open; j <= i; j += 1) chars[j] = ' ';
    }
  }
  const line = chars.join('').replace(/[[\]]/g, '');

  // The prefixes actually SELECTED on this line. A dropped id must agree with
  // one of them — that is what separates a delimiter typo from a citation,
  // since `REQ-01, see ADR-7: sec 3` carries `ADR-7:` in exactly `REQ-01;`'s
  // shape. Same-prefix agreement is the module's own idiom, not a new
  // heuristic (see reqEndpointsImplyInterior).
  const selectedPrefixes = new Set<string>();
  for (const id of selected) {
    const m = REQ_ID_PARTS_RE.exec(id);
    if (m) selectedPrefixes.add(m[1].toUpperCase());
  }

  const hits: string[] = [];
  for (const raw of line.split(/[,\s]+/)) {
    if (!raw || raw.length > cap) continue;
    // Strip STYLING only. What survives is the id plus whatever was glued
    // directly to it.
    const core = raw.replace(REQ_INVISIBLE_RE, '').replace(REQ_WRAPPER_RE, '');
    const m = REQ_DELIMITED_ID_RE.exec(core);
    if (!m) continue;
    const bare = m[1];
    // ADJACENCY IS THE WHOLE RULE. A `;`/`:` touching the id is a list
    // separator someone meant; the same character OUTSIDE the styling is
    // sentence punctuation — `see **REQ-7**; next topic` cites a requirement
    // while `**REQ-01;** REQ-02` fails to list one, and only the delimiter's
    // POSITION separates them. An INVISIBLE needs no adjacency test: nobody
    // types one on purpose, so anywhere in the token it is corruption rather
    // than intent.
    const hadAdjacentDelimiter = core !== bare;
    REQ_INVISIBLE_RE.lastIndex = 0;
    const hadInvisible = REQ_INVISIBLE_RE.test(raw);
    REQ_INVISIBLE_RE.lastIndex = 0;
    if (!hadAdjacentDelimiter && !hadInvisible) continue;
    if (selected.has(bare.toUpperCase())) continue;
    const parts = REQ_ID_PARTS_RE.exec(bare);
    if (parts && selectedPrefixes.has(parts[1].toUpperCase())) hits.push(bare);
  }
  return [...new Set(hits)];
}

/** Endpoints imply a dropped interior only on an AGREEING prefix and a gap > 1. */
function reqEndpointsImplyInterior(a: string, b: string): boolean {
  const ma = REQ_ID_PARTS_RE.exec(a);
  const mb = REQ_ID_PARTS_RE.exec(b);
  if (!ma || !mb) return false;
  if (ma[1].toUpperCase() !== mb[1].toUpperCase()) return false;
  // BigInt keeps the gap exact for numbers past 2^53.
  const gap = BigInt(mb[2]) - BigInt(ma[2]);
  return gap > 1n || gap < -1n;
}

function analyzeRequirementsLine(rawLine: string): RequirementsLineAnalysis {
  const line = typeof rawLine === 'string' ? rawLine : '';
  // SELECTOR — byte-identical to the pre-extraction expression.
  const citedReqIds = line
    .replace(/[\[\]]/g, '')
    .split(/[,\s]+/)
    .map((r) => r.trim())
    .filter(Boolean)
    .filter((r) => REQ_ID_SHAPE_RE.test(r));

  // DETECTOR tokenization. A token with NO alphanumerics is shaved of brackets
  // ONLY, so `(..)` surfaces its operator while a bare `..` is not shaved to
  // nothing by the punctuation classes. A trailing run of 2+ dots is a glued
  // range operator (`REQ-01.. REQ-05`), not sentence punctuation — keep it.
  const tokens = line
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Invisibles are removed HERE, for the classification rules — an operator
    // spelled `<ZWSP>..<ZWSP>` is still the range operator, and a line of only
    // invisibles yields no tokens at all. R4 works on the RAW line and does
    // NOT strip them, because there they are the evidence of a dropped id.
    // Removing them in both places is what made `REQ-01<ZWSP>, REQ-02` silent;
    // removing them in neither is what made `REQ-01 <ZWSP>..<ZWSP> REQ-05`
    // silent. The two questions have two different answers.
    .replace(REQ_INVISIBLE_RE, '')
    .split(/[,\s]+/)
    .map((t) => {
      const trimmed = t.trim();
      if (!/[A-Za-z0-9]/.test(trimmed)) {
        return trimmed.replace(/^[[({]+/, '').replace(/[\])}]+$/, '');
      }
      if (/\.{2,}$/.test(trimmed)) {
        return trimmed.replace(/^[[({"'`*_~“”‘’]+/, '');
      }
      return trimmed.replace(/^[[({"'`*_~“”‘’]+/, '').replace(/[\])}.;:"'`*_~“”‘’]+$/, '');
    })
    .filter(Boolean);

  // Every predicate below is applied through the scan limit (Nit 6): a token
  // past the bound is not classified at all rather than classified expensively.
  const short = (t: string): boolean => t.length <= REQ_TOKEN_SCAN_LIMIT;
  const rangeTokens = tokens.filter((t) => short(t) && REQ_RANGE_TOKEN_RE.test(t));
  const spacedRangePairs: Array<[string, string]> = [];
  tokens.forEach((t, i) => {
    const left = tokens[i - 1] ?? '';
    const right = tokens[i + 1] ?? '';
    if (
      // EVERY participant is capped, not just the operator. Capping the operator
      // alone left `<2049-char ID> .. <2049-char ID>` running REQ_ID_SHAPE_RE and
      // BigInt over both neighbours unbounded — the cap read as uniform and was
      // not (found by the round's pre-push review).
      short(t) &&
      short(left) &&
      short(right) &&
      REQ_PURE_RANGE_OP_RE.test(t) &&
      i > 0 &&
      i < tokens.length - 1 &&
      REQ_ID_SHAPE_RE.test(left) &&
      REQ_ID_SHAPE_RE.test(right) &&
      reqEndpointsImplyInterior(left, right)
    ) {
      spacedRangePairs.push([left, right]);
    }
  });
  const hasSpacedRange = spacedRangePairs.length > 0;
  // A half-spaced range splits at the tokenizer, so R1's own `\s*` never sees
  // it. SYMBOL operators only on the LEAD arm: a word operator glued to an ID
  // is an ID — `TORANGE-05` is a valid prefix-agnostic REQ-ID. The TRAIL arm
  // keeps the word operators, because a valid ID must end in digits, so
  // `REQ-01through` can only be a glued typo.
  const hasGluedRangeFragment = tokens.some((t, i) => {
    // Neighbours capped for the same reason as R2 above.
    if (!short(t)) return false;
    const before = tokens[i - 1] ?? '';
    const after = tokens[i + 1] ?? '';
    const lead = REQ_GLUED_RANGE_LEAD_RE.exec(t);
    if (
      lead &&
      i > 0 &&
      short(before) &&
      REQ_ID_SHAPE_RE.test(before) &&
      reqEndpointsImplyInterior(before, lead[1])
    ) {
      return true;
    }
    const trail = REQ_GLUED_RANGE_TRAIL_RE.exec(t);
    return Boolean(
      trail &&
        i < tokens.length - 1 &&
        short(after) &&
        REQ_ID_SHAPE_RE.test(after) &&
        reqEndpointsImplyInterior(trail[1], after),
    );
  });
  const leadToken = (tokens[0] ?? '').toUpperCase();
  // CENSUS (round 3, review finding Minor 4): the placeholder domain is what
  // GSD itself seeds plus what an author writes for "deliberately empty".
  // Reached: `TBD` — the ONLY machine-written seed, at the three phase.add /
  // -batch / -insert sites — and `None`, the author convention. NOT reached:
  // `N/A`, `Deferred`, `Pending`, `TBA`, `-`. Consequence, and it is now
  // ENFORCED rather than asserted: such a line selects zero IDs and warns
  // through R3b below, which is what #3697's acceptance criterion asks for
  // ("when it selects zero IDs from a line that is non-empty and is not the
  // `TBD` placeholder"). Round 3 shipped this same paragraph while R3's
  // ID-shape gate made it false for all five words — bare `Deferred` was
  // silent, `Deferred (see ADR-7)` warned — and the claim sat in three
  // artifacts with no test in either direction. Inferring placeholder-ness
  // from arbitrary prose is still the free-text heuristic this detector
  // avoids: R3b keys on the SELECTION being empty, never on what the prose
  // means.
  const placeholderLed = leadToken === 'TBD' || leadToken === 'NONE';
  const inertIdShaped =
    citedReqIds.length === 0 && !placeholderLed
      ? tokens.filter((t) => short(t) && t.includes('-') && REQ_ID_SUBSTRING_RE.test(t))
      : [];
  // R3b — the acceptance criterion's own narrow form. `tokens.length > 0` is
  // what keeps an empty line and a comment-only line silent: the tokenizer
  // strips `<!-- ... -->` before splitting, so `<!-- fill in -->` yields no
  // tokens and cannot reach this rule. Every other zero-selection,
  // non-placeholder line warns.
  const zeroSelectionInert = citedReqIds.length === 0 && !placeholderLed && tokens.length > 0;

  // R2 is the ONLY ambiguous rule — a tight range, a glued fragment and R3
  // residue each implicate ID-shaped text the selector demonstrably did not
  // take, so any of them means the line really did fail to parse. R2 is
  // ambiguous only when its OWN endpoints were selected: the detector shaves
  // brackets and the selector does not, so R2 can fire on a `(RANGE-02)` that
  // was never selected — a real drop, and the assertive channel is right there.
  // A token past the cap is NOT classified — and must therefore not be
  // silently discarded. Round 3's first cut of the uniform cap did exactly
  // that: a 2049-char range token warned before the round and went silent
  // after it, which is #3697's own defect introduced by the fix for a nit
  // (found by the round's pre-push review). The cap bounds the WORK, not the
  // warning — so an over-cap token that could carry an ID is reported as
  // unclassified. The test is `includes('-')`, a linear scan, never the
  // unanchored regex the cap exists to keep off these tokens.
  // ANY over-cap token, not just one carrying `-`. The first cut filtered on
  // `includes('-')` and therefore missed an over-cap OPERATOR:
  // `REQ-01 <2049 dots> REQ-05` warned before this round (R2 was uncapped) and
  // went silent after it. A token we could not examine makes the line
  // unverified whatever characters it happens to contain. Computed below,
  // where the selected set is available.

  // ID-shaped tokens the selector did not take, ANYWHERE on the line. This is
  // reported as a fact, never used to pick the channel: `(ADR-7)` and
  // `(REQ-02)` are indistinguishable by shape, so routing on it would put the
  // false "could not be parsed" claim back on a line carrying a citation.
  // Naming them lets the author see what the tokenizer skipped without the
  // warning asserting a verdict it cannot support in either direction.
  const selected = new Set(citedReqIds.map((id) => id.toUpperCase()));
  // A token the SELECTOR took has had its own SELECTION verified — the selector
  // is uncapped and anchored, so it examined the whole token. That is not the
  // same as "no rule was suppressed by it", and conflating the two was the
  // second continuation review's CLAIM J/K: two over-cap valid IDs either side
  // of `..` are both selected, both exempted, and R2 is capped — so a line that
  // warned before this round went silent, which is the very regression the
  // field exists to close, arriving through the fix for its own over-report.
  //
  // The exemption therefore applies only when nothing could have been
  // suppressed: an over-cap token that was selected AND has no neighbour that
  // could pair with it into a range. Everything else is unexaminable and is
  // reported as such.
  const couldPairIntoRange = (i: number): boolean => {
    for (const n of [tokens[i - 1], tokens[i + 1]]) {
      if (n === undefined) continue;
      if (!short(n)) return true;
      if (REQ_PURE_RANGE_OP_RE.test(n)) return true;
      if (REQ_GLUED_RANGE_LEAD_RE.test(n) || REQ_GLUED_RANGE_TRAIL_RE.test(n)) return true;
    }
    return false;
  };
  const oversizedTokens = tokens.filter(
    (t, i) => !short(t) && (!selected.has(t.toUpperCase()) || couldPairIntoRange(i)),
  );
  const unselectedIdShaped = tokens.filter(
    (t) => short(t) && REQ_ID_SUBSTRING_RE.test(t) && !selected.has(t.toUpperCase()),
  );
  // R4 runs on the RAW line, not on `tokens`: the shave that makes `REQ-01;`
  // look like a clean `REQ-01` is exactly the evidence this rule needs, so it
  // has to see the character the tokenizer removed.
  const delimiterDroppedIds = reqDelimiterDroppedIds(rawLine, selected, REQ_TOKEN_SCAN_LIMIT);
  const nothingDemonstrablyDropped =
    rangeTokens.length === 0 &&
    !hasGluedRangeFragment &&
    inertIdShaped.length === 0 &&
    // R4 is a DEMONSTRATED drop, so neither non-assertive voice — one claiming
    // nothing was dropped, the other that nothing could be checked — may speak
    // for a line carrying one.
    delimiterDroppedIds.length === 0 &&
    // R2 firing on an endpoint the selector did NOT take is itself a
    // demonstrated drop, and the assertive channel is right there. Vacuously
    // true when no spaced range fired, which is what makes this a strict
    // superset of the `!hasSpacedRange` guard the over-cap channel used to
    // carry — that channel's behaviour on a line with no spaced range is
    // unchanged, byte for byte.
    spacedRangePairs.every(([a, b]) => selected.has(a.toUpperCase()) && selected.has(b.toUpperCase()));
  const rangeReadingOnly =
    hasSpacedRange &&
    nothingDemonstrablyDropped &&
    // The cap bounds the WORK, never the warning. An over-cap token is not
    // classified by ANY rule (R1-R4 all skip it), so the voice whose entire
    // claim is that nothing was dropped has no basis to speak for this line.
    // It falls to the over-cap channel below instead — `unverified`, because
    // the line was not CHECKED; not `misparse`, because nothing on it
    // demonstrably failed to parse either. Round 7 review, Minor 1.
    oversizedTokens.length === 0;

  // Named rather than inlined into the return literal (round 3 review Minor 3):
  // this disjunction is the module's single most important predicate, and in
  // the literal a later edit that reordered a local below the `return` would be
  // a TDZ ReferenceError at runtime rather than an error at the reader's eye
  // level. R3b joins it here — see its field docs above for why it is not
  // gated on ID shape.
  const warn =
    rangeTokens.length > 0 ||
    hasSpacedRange ||
    hasGluedRangeFragment ||
    inertIdShaped.length > 0 ||
    zeroSelectionInert ||
    delimiterDroppedIds.length > 0 ||
    oversizedTokens.length > 0;

  return {
    citedReqIds,
    tokens,
    rangeTokens,
    hasSpacedRange,
    hasGluedRangeFragment,
    inertIdShaped,
    zeroSelectionInert,
    placeholderLed,
    spacedRangePairs,
    nothingDemonstrablyDropped,
    rangeReadingOnly,
    delimiterDroppedIds,
    oversizedTokens,
    unselectedIdShaped,
    warn,
  };
}

/**
 * Render the warning, or null when the line is clean.
 *
 * TWO CHANNELS, and the split is round 3's fix for review finding Major 3. The
 * detector cannot distinguish `RANGE-02 — RANGE-05` meaning a range from the
 * same text meaning an annotation separator; they are textually identical and
 * no token-level rule separates them. What the old single-channel message did
 * was resolve that ambiguity by ASSERTION — it told the author the line "could
 * not be parsed" and to rewrite it, on a line where every ID present had in
 * fact been selected and nothing had been dropped. That is a false statement
 * under the annotation reading and the #2334 over-warning class.
 *
 * Going silent instead is not available: the range reading is equally live, and
 * staying quiet on it re-opens the exact silent under-selection #3697 is about.
 * So the ambiguity is DISCLOSED rather than decided —
 *
 *   * any rule other than R2 fired, or R2 fired on an endpoint that was not
 *     selected → something ID-shaped was demonstrably NOT taken. The line did
 *     fail to parse; say so plainly, as before.
 *   * R2 alone fired and both its endpoints were selected → nothing was
 *     dropped. State both readings and let the author pick; never claim a parse
 *     failure that did not occur.
 */
function formatRequirementsLineWarning(
  phaseNum: string,
  rawLine: string,
  analysis: RequirementsLineAnalysis,
): ReqLineWarning | null {
  if (!analysis.warn) return null;
  const shown = String(rawLine).trim();
  const rangeRuleFired =
    analysis.rangeTokens.length > 0 || analysis.hasSpacedRange || analysis.hasGluedRangeFragment;

  // Tokens the selector skipped, stated as a fact in EITHER channel. `(ADR-7)`
  // and `(REQ-02)` are the same shape, so no rule can say which one matters —
  // but the author can, and only if the warning tells them. Round 3's first
  // cut instead let this drive the channel, which put the false "could not be
  // parsed" claim back on a line carrying a citation.
  // Names only what the rule-specific clauses did NOT already name, so the
  // assertive voice can carry it too without repeating itself.
  const alreadyNamed = new Set(
    [...analysis.rangeTokens, ...analysis.inertIdShaped, ...analysis.delimiterDroppedIds].map((t) =>
      t.toUpperCase(),
    ),
  );
  const skippedNames = analysis.unselectedIdShaped.filter((t) => !alreadyNamed.has(t.toUpperCase()));
  // Named, then qualified. The `PREFIX-N-N` shape is the one the range rules
  // deliberately decline to act on, so the rider says WHY it might not be a
  // requirement instead of silently deciding it is not.
  const ambiguousNamed = skippedNames.filter((t) => REQ_AMBIGUOUS_NUMERIC_RE.test(t));
  const skipped =
    skippedNames.length > 0
      ? ` ID-shaped text on the line that was NOT selected: ${skippedNames.join(', ')}` +
        ` (parentheses are not stripped, unlike square brackets) — check whether any of it is a` +
        ` requirement.` +
        (ambiguousNamed.length > 0
          ? ` ${ambiguousNamed.join(', ')} may equally be a date or a sub-numbered id, which is` +
            ` why the range rules do not act on that shape.`
          : '')
      : '';
  // R4's clause. Named separately from the generic skipped-text rider because
  // this one is not a "check whether any of it is a requirement" hedge — the
  // token IS an ID, the selector demonstrably did not take it, and the cause
  // is nameable.
  const delimiterDropped =
    analysis.delimiterDroppedIds.length > 0
      ? ` ${analysis.delimiterDroppedIds.join(', ')} ${analysis.delimiterDroppedIds.length === 1 ? 'was' : 'were'}` +
        ` NOT selected: a \`;\` or \`:\` is glued to the ID, or it carries an invisible character, and` +
        ` the line is split on commas and whitespace only. Write each requirement as a bare ID` +
        ` separated by a comma.`
      : '';
  const oversized =
    analysis.oversizedTokens.length > 0
      ? ` One or more tokens exceed the ${REQ_TOKEN_SCAN_LIMIT}-character scan limit and were NOT` +
        ` classified, so this line may carry more than is reported here.`
      : '';

  if (analysis.rangeReadingOnly) {
    // AMBIGUOUS channel — the RANGE reading is what is at stake, not a parse
    // failure: every endpoint the range rule fired on was selected.
    //
    // What this voice must NOT do is claim the whole LINE is correct. It has
    // no basis for that: an unrelated `(REQ-02)` elsewhere on the line is
    // dropped by the selector and invisible to every rule, so "nothing needs
    // to change" is an affirmative false statement on exactly the input the
    // rule-scoped discriminator was built to reach. It speaks about the
    // SEPARATOR, and defers the rest to the skipped-text clause above.
    return {
      code: REQ_LINE_WARNING_CODE.rangeReading,
      message:
      `ROADMAP Phase ${phaseNum} **Requirements** line (\`${shown}\`) contains what reads as a range ` +
      `between two cited REQ-IDs. Range forms are not expanded, so no interior IDs were selected; ` +
      `the line selected: ${analysis.citedReqIds.join(', ')}. If a range was intended, rewrite it ` +
      `naming every requirement explicitly (e.g. \`REQ-01, REQ-02, REQ-03\`); if that separator is ` +
      `an annotation rather than a range, it selected nothing to expand and needs no change.` +
      delimiterDropped +
      skipped +
      oversized,
    };
  }

  if (analysis.oversizedTokens.length > 0 && analysis.nothingDemonstrablyDropped) {
    // A DEMONSTRATED drop outranks this voice, whose whole claim is that
    // NOTHING could be checked — both cannot be true at once. `REQ-01,
    // REQ-02: <over-cap token>` names REQ-02 in `delimiterDroppedIds` and
    // then reported `req-line-unverified`, whose message never mentions it:
    // the concrete, actionable finding masked by the token beside it. That
    // exclusion now lives in `nothingDemonstrablyDropped`, shared verbatim
    // with `rangeReadingOnly` above rather than duplicated here — the
    // duplication is what let the two drift (round 7 review, Minor 1). The
    // assertive channel already appends the over-cap rider, so routing a
    // demonstrated drop there loses nothing about the cap.
    // OVER-CAP channel — no rule could run, so no rule may be diagnosed. Say
    // exactly that: the line was not classified, rather than not a problem.
    return {
      code: REQ_LINE_WARNING_CODE.unverified,
      message:
      `ROADMAP Phase ${phaseNum} **Requirements** line (\`${shown.slice(0, 200)}…\`) could not be ` +
      `checked: one or more tokens exceed the ${REQ_TOKEN_SCAN_LIMIT}-character scan limit, so the ` +
      `REQ-ID selection on this line is unverified. Rewrite it as a comma-separated list ` +
      `(e.g. \`REQ-01, REQ-02, REQ-03\`).`,
    };
  }

  // ASSERTIVE channel — ID-shaped content was demonstrably not selected.
  // Deliberately says "selected", NOT "marked complete": a range whose
  // endpoints are themselves unregistered selects them and marks nothing, and a
  // warning that overclaims the write is a warning the reader learns to
  // distrust.
  const selectedDesc =
    analysis.citedReqIds.length > 0
      ? `the only REQ-ID(s) selected from it were: ${analysis.citedReqIds.join(', ')}`
      : 'it selected NO REQ-IDs at all, so nothing was marked';
  const unparsed = [...new Set([...analysis.rangeTokens, ...analysis.inertIdShaped])];
  // Only diagnose "range" when a range rule actually fired — an R3 warning on
  // non-range ID text must not claim one was written. And on the R3 path the
  // residue is ID-SHAPED TEXT, which is not the same claim as "a requirement we
  // failed to parse" (round 3 review finding Minor 4: `Deferred (see ADR-7)`
  // reported `ADR-7` as missed requirement content when it is a citation). Name
  // what it is, and name the placeholder escape the author actually has.
  const advice = rangeRuleFired
    ? ' Range forms are not expanded; rewrite the line naming every requirement explicitly ' +
      '(e.g. `REQ-01, REQ-02, REQ-03`).'
    : ' If these are requirements, name them explicitly (e.g. `REQ-01, REQ-02, REQ-03`); if the line ' +
      'is deliberately empty, write `TBD` or `None` — any other wording selects nothing and warns.';
  return {
    code: REQ_LINE_WARNING_CODE.misparse,
    message:
    `ROADMAP Phase ${phaseNum} **Requirements** line could not be parsed as a comma-separated REQ-ID list ` +
    `(\`${shown}\`) - ${selectedDesc}.` +
    (unparsed.length > 0
      ? rangeRuleFired
        ? ` Unparsed text: ${unparsed.join(', ')}.`
        : ` ID-shaped text that was not selected: ${unparsed.join(', ')}.`
      : '') +
    advice +
    delimiterDropped +
    skipped +
    oversized,
  };
}

/**
 * #4972: advisory gaps for the phase artifacts that active `verify:post` steps
 * declared `onError: "halt"` and `produces` (SECURITY.md, VALIDATION.md).
 * Missing file, an unresolved `status: draft`, or (SECURITY.md) `threats_open`
 * above zero. Any other `status` spelling counts as closed — the audit skills
 * do not pin one value, so this does not invent a vocabulary.
 */
function auditArtifactWarnings(ctx: ProjectContext, phaseFullDir: string): string[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy: loop-resolver pulls in the capability registry
  const loopResolver = require('./loop-resolver.cjs') as {
    resolveActiveHooksForPoint: (
      ctx: ProjectContext,
      point: string,
    ) => { activeHooks: Array<{ capId: string; kind: string; onError?: string; produces?: string[]; ref?: { skill?: string } }> };
  };
  const out: string[] = [];
  const files = fs.readdirSync(phaseFullDir);
  for (const hook of loopResolver.resolveActiveHooksForPoint(ctx, 'verify:post').activeHooks) {
    if (hook.kind !== 'step' || hook.onError !== 'halt') continue;
    for (const artifact of hook.produces ?? []) {
      if (!/^[A-Z][A-Z0-9-]*\.md$/.test(artifact)) continue;
      const skill = hook.ref?.skill ?? hook.capId;
      const found = files.filter((f) => f === artifact || f.endsWith(`-${artifact}`)).sort()[0];
      if (!found) {
        out.push(`${artifact}: missing — the ${hook.capId} audit (${runtimeCommand(ctx.projectRoot, skill)}) never ran for this phase, and a verify:post step cannot block the close (#4972)`);
        continue;
      }
      const fm = frontmatterMod.extractFrontmatter(fs.readFileSync(path.join(phaseFullDir, found), 'utf-8')) as Record<string, unknown>;
      if (typeof fm['status'] === 'string' && fm['status'].trim().toLowerCase() === 'draft') {
        out.push(`${found}: status is still draft — the ${hook.capId} audit (${runtimeCommand(ctx.projectRoot, skill)}) was not completed (#4972)`);
      }
      const open = Number(fm['threats_open']);
      if (artifact === 'SECURITY.md' && Number.isFinite(open) && open > 0) {
        out.push(`${found}: ${open} threat(s) still open (#4972)`);
      }
    }
  }
  return out;
}

function cmdPhaseComplete(ctx: ProjectContext, phaseNum: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdPhaseComplete');
  const cwd = ctx.projectRoot;
  const directoryContext = phaseDirectoryOptions(ctx);
  if (!phaseNum) {
    error('phase number required for phase complete');
  }

  // #2028: fail safe in workstream mode with no active workstream. With no active
  // workstream and no --ws, planningDir(cwd) resolves to root .planning, so
  // phase.complete would write STATE.md/ROADMAP.md (and mislabel milestone status)
  // into the shared root that other workstreams read. Mirror the #1912 guard that
  // init.progress got (resolution: GSD_WORKSTREAM env > stored active pointer; an
  // explicit --ws sets GSD_WORKSTREAM upstream and satisfies the check).
  const availableWorkstreams = listAvailableWorkstreams(ctx);
  // #3579 root-cause fix: this is a check, not a consuming read — use the
  // non-mutating peek so an unresolvable pointer isn't self-healed (cleared)
  // here and then found "absent" by diagnoseUnresolvedActiveWorkstream below,
  // which would misreport a present-but-bad marker as no marker at all.
  const resolvedWorkstream = resolveEnvWorkstream() ?? peekActiveWorkstream(ctx);
  if (availableWorkstreams.length > 0 && !resolvedWorkstream) {
    // #3579: getActiveWorkstream now inherits a pointer-less session's read
    // from the shared .planning/active-workstream marker, so reaching this
    // branch with a marker actually present means the marker EXISTED but
    // didn't resolve (invalid name, or its workstream dir is gone) — a
    // materially different situation from "nothing was ever set" and one
    // that deserves its own diagnostic instead of the generic message below.
    const diagnosis = diagnoseUnresolvedActiveWorkstream(ctx);
    if (diagnosis.present) {
      error(
        `phase.complete requires a workstream in workstream mode — the active-workstream marker names '${diagnosis.value}', but it did not resolve: ${describeUnresolvedWorkstreamReason(diagnosis.reason)}. Root STATE.md/ROADMAP.md (likely stale) would be written otherwise. ` +
          `Pass --ws <name> or run ${formatGsdSlash('workstream set', resolveRuntime(cwd)) as string} to point it at an existing workstream. ` +
          `Available workstreams: ${availableWorkstreams.join(', ')}`,
        ERROR_REASON.WORKSTREAM_MODE_MARKER_UNRESOLVED,
        { marker_value: diagnosis.value, marker_reason: diagnosis.reason },
      );
    }
    error(
      `phase.complete requires a workstream in workstream mode — no active workstream is set, so root STATE.md/ROADMAP.md (likely stale) would be written. ` +
        `Pass --ws <name> or run ${formatGsdSlash('workstream set', resolveRuntime(cwd)) as string} first. ` +
        `Available workstreams: ${availableWorkstreams.join(', ')}`,
      ERROR_REASON.WORKSTREAM_MODE_NONE_ACTIVE,
    );
  }

  const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
  const statePath = path.join(planningDir(ctx), 'STATE.md');
  const phasesDir = path.join(planningDir(ctx), 'phases');
  const today = realClock.localToday();

  const phaseInfoRaw = findPhaseInternal(ctx, phaseNum, undefined, directoryContext);
  if (!phaseInfoRaw) {
    error(`Phase ${phaseNum} not found`);
  }
  const phaseInfo = phaseInfoRaw as unknown as Record<string, unknown>;

  const planCount: number = phaseInfo['plans']
    ? (phaseInfo['plans'] as string[]).length
    : 0;
  let requirementsUpdated = false;
  // #3685: mirror requirementsUpdated's diff-tracking contract at the
  // writes.push({filePath, before, after}) sites below, rather than
  // reporting via fs.existsSync (which is true whenever the file merely
  // exists, not when the transaction actually wrote a change).
  let roadmapUpdated = false;
  // #6643: the Progress table had no row for this phase and `phase complete` appended one.
  let progressRowAdded = false;
  // #6643: no row existed and the table (milestone-grouped or malformed) could not take one: reported, never silent.
  let progressRowSkipped = false;
  // #6643: skipped because the table has no `Plans Complete` (or `Plans`) column.
  let progressRowNoPlans = false;
  // #6643: two rows of the phase in a `Milestone` table and the current milestone unknown: neither is written.
  let progressRowAmbiguous = false;
  // #6643: the readers count a row as this phase but the writers' row finder cannot find its Phase cell (`3-01. C` under the
  // default convention): the row text is kept for the warning, nothing is appended and nothing is rewritten.
  let progressRowUnwritableCell = null as string | null;
  // Whether that row's `Milestone` cell does not clearly name the current milestone.
  let progressRowUnwritableUnclear = false;
  // #6643: a row outside every milestone section that exists and was left without the completion: reported.
  let progressRowLeft = false;
  // #6643: the same, when no such row clearly names the current milestone (its `Milestone` column names none, or another).
  let progressRowUnclear = false;
  // #6643: no Progress table names the current milestone or can be taken for the shared one, so the phase's row was
  // written nowhere: reported.
  let progressRowForeign = false;
  // #6643: the phase's row has fewer cells than the header, so not every cell could be written: reported.
  let progressRowShort = false;
  let stateUpdated = false;

  const warnings: string[] = [];
  // The machine kind of the Requirements-line warning, carried out to the JSON
  // result as its own field (round 4 review Major 3). Declared HERE, in the
  // same scope as `warnings[]`, because the assignment happens inside
  // withPlanningLock and the emission happens after it.
  let reqLineWarningCode: ReqLineWarningCode | undefined;
  // ADR-3408 §8.5 / D2 (#3374): "liberal but visible" — when the write-seam
  // composition's preservation stage restores a curated frontmatter value
  // over a disagreeing derived one, that divergence is surfaced here rather
  // than silently absorbed. Structured (field + reason), not prose, so a
  // caller can assert on the value rather than regex a rendered message.
  // Named `preservation_warnings`, NOT `warnings`: `warnings` above is
  // already a prose `string[]` on this exact command — reusing it for a
  // structured `{field, reason}[]` shape would be the "Generative Fix
  // Divergence" anti-pattern (two sibling fields, same name, different
  // element types). Mirrors `cmdMilestoneComplete`'s identical field
  // (milestone.cts).
  const preservationWarnings: Array<{ field: string; reason: string }> = [];
  // #3057 B3: mirrors `verification_stale_check_indeterminate` on init.cts /
  // roadmap.cts / uat-predicate.cts's outputs — set on the non-blocking path
  // below (inside withPlanningLock) alongside the warnings[] entry, so a
  // caller can assert on the typed field instead of the warning's prose.
  let staleCheckIndeterminate = false;
  const phaseFullDir = path.join(cwd, phaseInfo['directory'] as string);

  // #2648: fail-closed plan-coverage gate. phase.complete used to gate ONLY on a
  // single *-VERIFICATION.md status, so a phase could close "complete" while an
  // arbitrary number of its plans — including plans a lock/recovery decision
  // silently dropped — had no completion record (a confirmed production incident
  // closed a phase with 6/30 plans unexecuted, including its entire final UI
  // scope, with every tool-reported signal green). Now refuse completion when any
  // plan lacks a completion record (no *-SUMMARY.md, or one with `status: blocked`,
  // #7392), UNLESS that plan is explicitly retired via machine-readable `status: superseded` frontmatter (the #2349 marker).
  //
  // scanPhasePlans is the superseded-AWARE counter (it drops status: superseded
  // plans from planFiles before returning), so a deliberately-retired plan never
  // appears in the unsummarized set and never blocks completion — closing the
  // Goodhart hole (delete a SUMMARY to raise the %) without regressing the
  // legitimate lock/recovery pattern (retire a plan instead of executing it).
  // This is evaluated BEFORE the verification-gate transaction below so a
  // plan-coverage refusal fails fast without mutating ROADMAP/STATE. The gate reads
  // the superseded-adjusted set, so a retired plan does not block the phase the
  // marker exists to unblock. Matches roadmap.cts's already-correct-but-unenforced
  // `summaryCount >= planCount` predicate, now enforced at the completion seam.
  const coverageScan = scanPhasePlans(phaseFullDir);
  // #2648 security: fail CLOSED when the phase directory cannot be read.
  // scanPhasePlans deliberately swallows readdirSync errors and returns an empty
  // plan set ({planFiles: []}), which is indistinguishable from a readable empty
  // phase. For a COVERAGE gate that is the wrong posture: "I could not read the
  // plans" must mean "I cannot prove coverage," not "all plans are summarized" —
  // otherwise any I/O failure (permissions, ENOTDIR, EBUSY on Windows, a dir
  // present in ROADMAP.md but missing/unreadable on disk) silently re-opens the
  // exact hole this gate exists to close. Distinguish the two: a readable
  // directory with zero plans is a legitimately complete empty phase; an
  // UNREADABLE directory is a fail-closed refusal. Mirrors cmdPhaseInsert's own
  // readdirSync-fail-closed posture (a swallow there used to risk writing a
  // colliding phase number).
  try {
    fs.readdirSync(phaseFullDir);
  } catch (readErr) {
    error(
      `Phase ${phaseNum} cannot be completed: its plan directory is unreadable (${planScanMod.printableName(phaseInfo['directory'] as string)}: ${(readErr as NodeJS.ErrnoException).code || (readErr as Error).message}), so plan coverage cannot be verified. Restore read access and retry — a coverage gate that passes when it cannot read the plans is no gate at all (#2648).`,
      ERROR_REASON.PHASE_PLAN_COVERAGE_INCOMPLETE,
    );
  }
  // #7392: the root listed, but the scan could not list the nested `plans/`: the plan set is not known.
  if (coverageScan.scope !== SCOPE.COMPLETE) {
    error(
      `Phase ${phaseNum} cannot be completed, plan coverage cannot be verified. ${planScanMod.unlistablePlansAdvice(phaseInfo['directory'] as string)} A coverage gate that passes when it cannot read the plans is no gate at all (#2648).`,
      ERROR_REASON.PHASE_PLAN_COVERAGE_INCOMPLETE,
    );
  }
  const { incompletePlans: unsummarizedPlans, blockedPlans } = planScanMod.planCompletion(
    phaseFullDir,
    coverageScan.planFiles,
    coverageScan.summaryFiles,
  );
  if (unsummarizedPlans.length > 0) {
    // Plan filenames are printed through `printableName`, so the message is safe
    // regardless of --json-errors. Path traversal sequences are not a
    // code-execution vector here (printed only, never reopened from the message).
    const blocked = new Set(blockedPlans);
    const listed = unsummarizedPlans
      .slice(0, 20)
      .map((plan) => `${planScanMod.printableName(plan)}${blocked.has(plan) ? ' (status: blocked)' : ''}`)
      .join(', ');
    const rerunNote = blocked.size > 0
      ? ' Run a blocked plan again.'
      : '';
    const more = unsummarizedPlans.length > 20 ? ` (and ${unsummarizedPlans.length - 20} more)` : '';
    // Audit surface (#2648 review M1): name how many plans were excluded as
    // superseded so a reviewer can see WHICH work was declared retired, not just
    // that some plans are missing summaries. The status: superseded marker is a
    // committable, review-time-trusted bypass; surfacing its count keeps that
    // bypass visible rather than silent.
    const phaseInfoPlanCount = Array.isArray(phaseInfo['plans']) ? (phaseInfo['plans'] as string[]).length : 0;
    const supersededCount =
      coverageScan.planFiles.length === 0 ? 0 : Math.max(0, phaseInfoPlanCount - coverageScan.planFiles.length);
    const supersededNote = supersededCount > 0
      ? ` ${supersededCount} plan(s) excluded as status: superseded (retired).`
      : '';
    error(
      `Phase ${phaseNum} cannot be completed: ${unsummarizedPlans.length} plan(s) have no completion record (no *-SUMMARY.md, or one with \`status: blocked\`): ${listed}${more}.` +
        supersededNote +
        rerunNote +
        ` Execute the plans and write their summaries, or retire a plan with machine-readable \`status: superseded\` frontmatter (#2349) if it was deliberately dropped — a retired plan is excluded from this gate. ` +
        `Completing a phase with unexecuted plans is what lost an entire promised deliverable silently (#2648).`,
      ERROR_REASON.PHASE_PLAN_COVERAGE_INCOMPLETE,
    );
  }
  // #7392: `N/M plans complete` counts the live plans that have a completion record, not SUMMARY files (a
  // retired plan's SUMMARY stays on disk). The gate above leaves no live plan without one.
  const summaryCount: number = planCount - unsummarizedPlans.length;

  try {
    const phaseFiles = fs.readdirSync(phaseFullDir);
    // #3511: scope this advisory pre-scan to THIS phase's own token so a
    // stray, cross-phase, or ad-hoc file cannot name a warning against a
    // phase it does not belong to.
    const phaseFullDirBaseName = path.basename(phaseFullDir);

    for (const file of scopeToPhase(
      phaseFiles.filter((f) => f.includes('-UAT') && f.endsWith('.md')),
      phaseFullDirBaseName,
    )) {
      const content = fs.readFileSync(path.join(phaseFullDir, file), 'utf-8');
      if (/result: pending/.test(content)) warnings.push(`${file}: has pending tests`);
      if (/result: blocked/.test(content)) warnings.push(`${file}: has blocked tests`);
      if (/status: partial/.test(content)) warnings.push(`${file}: testing incomplete (partial)`);
      if (/status: diagnosed/.test(content)) warnings.push(`${file}: has diagnosed gaps`);
    }

    // #5118 (ADR-5057 Phase 4): the VERIFICATION report's `status` is no
    // longer read here. This pre-scan used to read each report's frontmatter
    // itself (case-folded, bypassing the owner) to warn on human_needed /
    // gaps_found — but the completion GATE below (readVerificationStatus)
    // already refuses those statuses and names the route, so the advisory
    // could only ever duplicate the gate's own answer. One reader: the gate.
  } catch {
    /* best-effort (#2245 audit): this is an ADVISORY pre-scan of UAT/
     * VERIFICATION files for `warnings` in the phase-complete output — the
     * actual completion GATE is readVerificationStatus below (a separate
     * mechanism). A readdirSync/readFileSync failure here just means fewer
     * warnings are surfaced this run, not a blocked or corrupted completion. */
  }

  // #2572: artifact↔disk advisory for the SUMMARYs of the phase being completed.
  //
  // A SUMMARY asserts "I created these files". Nothing checked that claim for
  // phase summaries — the `verify-summary` verb has existed since the beginning
  // but was only ever pointed at `.planning/research/SUMMARY.md`. An interrupted
  // or over-reported phase therefore counted toward 100% silently.
  //
  // Joins the same ADVISORY channel as the pre-scan above: findings land in
  // `warnings[]` (rendered by execute-phase.md's "If has_warnings is true"
  // step), never in the completion GATE (readVerificationStatus below).
  // Completion is never blocked.
  //
  // `checkCommits: false` — only the file-existence half is surfaced here, so
  // the `git cat-file` probes would be spawned and their result discarded. The
  // hash pattern is a loose `\b[0-9a-f]{7,40}\b` that matches any hex-shaped
  // token in prose, too noisy to put in front of a user even as a warning.
  //
  // `Infinity` — report every referenced file, not the CLI verb's default first
  // two, so a phase that lists twelve files and landed three says so. The verb
  // keeps its 2-file default; only this caller opts out of the cap.
  try {
    const phaseDirRel = phaseInfo['directory'] as string;
    // `summaries` arrives pre-sorted from the phase locator, so warning order is
    // deterministic across platforms rather than readdir-dependent.
    const summaryNames = (phaseInfo['summaries'] as string[] | undefined) || [];
    for (const summaryName of summaryNames) {
      const v = verifyMod.verifySummaryCore(
        ctx,
        `${phaseDirRel}/${summaryName}`,
        Infinity,
        { checkCommits: false },
      );
      const missing = v.checks.files_created.missing;
      if (missing.length > 0) {
        warnings.push(
          `${summaryName}: references ${missing.length} file(s) not on disk: ${missing.join(', ')}`,
        );
      }
    }
  } catch {
    /* best-effort, same posture as the #2245 pre-scan above: an unreadable
     * SUMMARY means one fewer advisory this run, never a blocked completion. */
  }

  // #4972: a `verify:post` STEP declared `onError: "halt"` that produces a
  // phase artifact (security -> SECURITY.md, nyquist -> VALIDATION.md) reads as
  // a blocking precondition, but a step is advisory by construction (ADR-894
  // "steps are additive, gates block") and the workflow only prints a line the
  // operator can ignore — so a phase could close with the audit never run. This
  // verb is the one place every close passes through, so it names the gap on
  // the same ADVISORY `warnings[]` channel as the #2572 check above. Advisory,
  // not a refusal: both capabilities are on by default, so a hard block here
  // would stop every existing project's next phase close; the security
  // threats-open gate at `ship:pre` is the enforced one and is untouched.
  try {
    warnings.push(...auditArtifactWarnings(ctx, phaseFullDir));
  } catch {
    /* best-effort, same posture as the advisories above: an unresolvable hook
     * set or unreadable artifact means one fewer advisory, never a blocked close. */
  }

  let nextPhaseNum: string | null = null;
  let nextPhaseName: string | null = null;
  let isLastPhase = true;

  // #3311: typed conflict descriptor surfaced on the result JSON alongside the
  // warnings[] entry below (same parity pattern as
  // verification_stale_check_indeterminate).
  let milestoneConflict: milestoneLockMod.MilestoneConflict | null = null;

  // #3227: set inside `runPhaseCompleteTransaction` below from
  // `writePlanningFileSet`'s applied-count return — the transaction always
  // RUNS (verification passed, the lock was taken, `writes[]` was built),
  // but a re-run against a phase whose ROADMAP/STATE bytes already reflect
  // completion produces a `writes[]` where every entry is byte-identical to
  // disk, so `writePlanningFileSet` applies none of them. That must not
  // still refresh state.json's `updated_at` (design doc §40 row 26).
  let anyPlanningWrite = false;

  const verificationBlocked = withPlanningLock(ctx, () => {
    // #3311: completing a phase while a live milestone claim (phase + session)
    // holds a DIFFERENT phase means two sessions are working two phases against
    // the single Current Position slot. Warn via the established warnings[]
    // channel (rendered by execute-phase.md's "If has_warnings is true" step)
    // rather than blocking — the claim may simply be stale-but-live.
    milestoneConflict = milestoneLockMod.checkMilestoneConflictForPhase(ctx, phaseNum, undefined, directoryContext);
    if (milestoneConflict) {
      const holder = milestoneConflict.locked_session ?? 'an unknown (headless) session';
      const actor = milestoneConflict.session ?? 'an unknown (headless) session';
      warnings.push(
        `milestone lock conflict (#3311): ${holder} holds the milestone claim for phase ` +
          `${milestoneConflict.locked_phase}, but ${actor} is completing phase ${phaseNum} — ` +
          `STATE.md's Current Position is a single slot; verify it before trusting it`,
      );
      milestoneLockMod.warnMilestoneConflict(milestoneConflict, `phase.complete ${phaseNum}`);
    }
    // #2617: pass the project's runtime so the blocked-completion error below
    // suggests the command surface this runtime actually installs
    // ($gsd-… on Codex) rather than a hard-coded Claude-style string.
    // #5118: an out-of-set report status THROWS VerificationStatusError out
    // of here; withPlanningLock releases the lock on the way out and the CLI
    // seam reports `verification_status_invalid`.
    const verificationStatus = readVerificationStatus(phaseFullDir, {
      ctx: resolveProjectContext(cwd),
      runtime: resolveRuntime(cwd),
      convention: resolvePhaseIdConvention(ctx),
    });
    // #3057 B3: the staleness check inside readVerificationStatus can itself
    // fail (fs / scanPhasePlans / clock error), in which case `status` above
    // was routed as if nothing were stale (unchanged fail-open routing) — but
    // that must not be silently identical to a check that actually ran and
    // found nothing stale. Join the SAME advisory channel the UAT/VERIFICATION
    // pre-scan above already uses (`warnings[]`, rendered by execute-phase.md's
    // "If has_warnings is true" step) rather than inventing a new one. This
    // only fires on the non-blocking path (status resolves to 'passed' despite
    // the indeterminate check) — the blocked path below carries its own note.
    if (verificationStatus.staleCheckIndeterminate) {
      staleCheckIndeterminate = true;
      warnings.push(
        `verification staleness check could not complete for phase ${phaseNum} — routed as not-stale, but this was not actually verified (#3057)`,
      );
    }
    if (verificationStatus.status !== VERIFICATION_STATUS.PASSED) {
      return verificationStatus;
    }

    // #5118 (no write before the error): the transaction below writes ROADMAP,
    // REQUIREMENTS and STATE, and the STATE frontmatter rebuild reads EVERY
    // phase's report (buildStateFrontmatter → isPhaseComplete). Validate it
    // here, BEFORE the first write, over EXACTLY the set that rebuild scans
    // (the milestone-scoped, deduped phase set — the owner runs
    // buildStateFrontmatter itself, so `state sync` and this command refuse
    // for the same phases), so a report whose `status` is outside the closed
    // set fails this command having written nothing (withPlanningLock
    // releases the lock).
    const preflightStatePath = path.join(planningDir(ctx), 'STATE.md');
    if (fs.existsSync(preflightStatePath)) {
      // #7455: a folder that cannot be listed leaves the counts as stored; name it, once.
      for (const dir of assertVerificationReportsReadable(fs.readFileSync(preflightStatePath, 'utf-8'), ctx)) {
        warnings.push(`phase folder ${dir} cannot be listed: the progress counts are kept as stored`);
      }
    }

    const runPhaseCompleteTransaction = () => {
      const writes: WriteSpec[] = [];
      let roadmapContent: string | null = null;
      // #5165: the phase was ALREADY complete in the ROADMAP this transaction
      // started from (read before any mutation below): its checklist box was
      // checked, or its Progress-table row read Complete.
      let phaseWasAlreadyComplete = false;

      if (fs.existsSync(roadmapPath)) {
        const originalRoadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
        roadmapContent = originalRoadmapContent;

        const phaseEscaped = phaseMarkdownRegexSource(phaseNum, directoryContext);
        // #2067: the gap between `]` and `Phase N` must allow only whitespace /
        // markdown bold emphasis — NOT greedy `.*`. A greedy gap matched a later
        // phase whose description merely mentioned the completed phase number,
        // so completing an already-checked phase (idempotent re-run) checked the
        // wrong phase's box. Mirrors the tight pattern used by phase-insert
        // (`]\\s*(?:\\*\\*)?Phase`).
        // #2067/#2200: line-anchored (^, optional leading indent) so an
        // inline / backticked prose literal cannot match. Milestone-scoped below
        // (mutateMilestonePhase) so a Backlog entry or a same-numbered shipped-
        // milestone phase cannot be flipped either.
        // ADR-2143 §4 note / #2245 audit: this is the phase-LIST checkbox — it
        // lives in the milestone's `- [ ] Phase N: …` checklist, OUTSIDE any
        // `### Phase N` detail section, so there is no section for
        // withPhaseSection to bind to. Migrated onto the sectionizer's
        // `updateBullet` bullet-write seam: the pattern itself is unchanged,
        // only the "find the right line, splice it back" plumbing moved off a
        // whole-slice `.replace()` onto the seam. Applied per single physical
        // line by updateBullet, so the pattern no longer needs the `m` flag
        // (it never sees more than one line at a time); see
        // writePlansField below for the sites that were migrated onto
        // withPhaseSection instead.
        //
        // #2245 review Fix 6: this is behaviour-preserving for GSD-GENERATED
        // inputs (the only shape ROADMAP.md ever actually has), NOT byte-parity
        // across every conceivable input. `updateBullet` is fence-aware — a
        // checkbox-shaped line inside a fenced (``` / ~~~) code block is never
        // offered to `match`/`transform` — whereas the retired whole-slice
        // `.replace()` had no such fence tracking and would have flipped a
        // bullet-shaped line inside a fence too. That divergence has no live
        // bug because a GSD-authored ROADMAP.md milestone checklist never puts
        // its own `- [ ] Phase N: …` entries inside a fenced code block, but it
        // is a real (and correct) behavioural difference on pathological input.
        // The phase-entry grammar's split regexp (#5764): group 1 is everything through the
        // opening `[` (indent included, so a flip keeps the entry's indent), group 2 the rest.
        const entryTailSrc = `Phase[ \\t]+${phaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s][^\\r\\n]*`;
        const checkboxPattern = phaseEntrySplitRegExp(entryTailSrc, 'i', { state: 'unchecked' });

        // #5165: pre-mutation read of the same checklist line, checked this time.
        const checkedBoxPattern = phaseEntrySplitRegExp(entryTailSrc, '', { state: 'checked' });
        const originalMilestoneScope = extractCurrentMilestone(originalRoadmapContent, ctx);
        phaseWasAlreadyComplete = originalMilestoneScope
          .split('\n')
          .some((line) => checkedBoxPattern.test(line));

        // Progress table row: update Plans Complete/Status/Completed columns BY
        // COLUMN NAME (handles 4- or 5-column RoadmapProgress tables) via the
        // markdown-table seam (ADR-2143 §7) — supersedes the prior ordinal
        // cells[]-index regex. Applied inside mutateMilestonePhase below (per
        // milestone window), further scoped to the ## Progress heading within
        // that window so the row lookup doesn't bind to an earlier table (e.g.
        // | Phase | Requirements | Count |) whose rows also start with the
        // phase number (#2012).
        // #2245 Blocker 4: optional dot must be followed by whitespace-or-end,
        // not dot-OR-whitespace-OR-end as alternatives — the prior form let a
        // bare "." satisfy the whole lookahead, so completing phase "2"
        // over-matched a decimal sub-phase row like "2.5 Extra". Matches "2",
        // "2.", "2 Alpha"; rejects "2.5 Extra".
        // #6643: the cell grammar is the Progress owner's (`progressPhaseCellRe`), the one the readers count: a hand-written
        // `Phase 3: C` cell is the phase's row, updated in place instead of a second row being appended beside it.
        const phaseCellRe = progressPhaseCellRe(phaseEscaped);
        // #6643: in a milestone-grouped table a row naming another milestone's version is not the phase's row. The milestone
        // is claimed only for a phase with its own checklist entry or heading in the current window (never a prose mention);
        // with it unknown, two rows of the id are both left alone (`milestoneRowMatch`).
        const rowMilestone = originalMilestoneScope.split('\n').some((l) => checkboxPattern.test(l) || checkedBoxPattern.test(l))
          || phaseDisplayNameFromRoadmap(originalMilestoneScope, phaseNum) !== null
          ? roadmapParserMod.progressRowMilestone(originalRoadmapContent, ctx, null)
          : null;
        const relationOf = (cell: string | undefined): 'this' | 'other' | 'unnamed' =>
          rowMilestone === null ? 'unnamed' : milestoneCellRelation(cell, rowMilestone);
        const ownMilestone = (cell: string | undefined): boolean => relationOf(cell) !== 'other';
        const isPhaseRow = (row: Record<string, string>): boolean => phaseCellRe.test((row['Phase'] ?? '').trim());
        const rowMatch = (row: Record<string, string>): boolean => isPhaseRow(row) && ownMilestone(row['Milestone']);
        // The writers' row finder over `text`, shared with `phase remove` and `roadmap update-plan-progress`.
        const phaseRowIn = (text: string): ((row: Record<string, string>) => boolean) => {
          const found = milestoneRowMatch(text, isPhaseRow, rowMilestone);
          progressRowAmbiguous ||= found.ambiguous;
          return found.match;
        };
        const dateShape = /^\d{4}-\d{2}-\d{2}$/;

        // #5165: a ROADMAP whose checklist box was never ticked (or has none) but
        // whose Progress-table row already reads Complete is just as complete. A
        // milestone-grouped table (a `Milestone` column) is read only for the
        // milestone ROADMAP binds, so a shipped milestone's same-numbered phase
        // cannot count.
        if (!phaseWasAlreadyComplete) {
          const progressTable = locateRoadmapProgress(originalMilestoneScope).table;
          if (progressTable !== null) {
            const wantMilestone = progressTable.columns.includes('Milestone')
              ? normalizeMilestoneToken(roadmapParserMod.getMilestoneInfo(ctx).value?.version)
              : null;
            phaseWasAlreadyComplete = progressTable.rows.some((row) =>
              rowMatch(row)
              && parseRoadmapStatusCell(row['Status']) === WIRE_STATUS.COMPLETE
              && (wantMilestone === null || (wantMilestone !== '' && normalizeMilestoneToken(row['Milestone']) === wantMilestone)));
          }
        }

        // ADR-2143 §4: the plan-count write is now routed through
        // withPhaseSection (see mutateMilestonePhase below), which hands this
        // seam call ONLY phase N's own detail-section body — the section
        // boundary itself confines the write (the #2067/#2200 boundary-
        // crossing class is structurally impossible for this site).
        //
        // #4906 Phase 2 (#4917/ADR-4910): migrated off the one-capture-group
        // regex that replaced to end of line, dropping any hand-written
        // trailing prose after the count (#4852) — onto the PlanningDoc
        // `boldField` write seam, whose `valueSpan`/`trailingSpan` split
        // never touches the trailing annotation.
        const writePlansField = (body: string): string => {
          const parsed = parsePlanningDoc(body, 'ROADMAP.md');
          if (!parsed.ok) {
            preservationWarnings.push({ field: 'Plans', reason: parsed.reason });
            return body;
          }
          const fieldId = findField(parsed.value, 'Plans');
          if (!fieldId) {
            // #4906 regression (#1163 parity, caught by gsd-test against
            // roadmap.cts's sibling site): a hand-edited or pre-template
            // ROADMAP.md may carry a PLAIN (non-bold) `Plans:` line rather
            // than the canonical `**Plans**:`/`**Plans:**` bold field.
            // BOLD_FIELD_RE stays bold-only (widening it would register
            // ordinary prose as a spurious field seam-wide) — this fallback
            // mirrors roadmap.cts's identical one, kept in parity per
            // Decision 2 rather than letting the two sites diverge on which
            // legacy shapes they tolerate.
            const plainMatch = body.match(/^([ \t]*)Plans:([ \t]*)([^\r\n]*)$/m);
            if (!plainMatch) {
              // No `**Plans:**`/`**Plans**:`/plain `Plans:` line in this
              // phase's section — nothing to write; not a failure (mirrors
              // the old regex's silent no-match no-op).
              return body;
            }
            const [whole, indent, spacing, plainValue] = plainMatch;
            const plainCountPrefixMatch = plainValue.match(
              /^(?:\d+\s*\/\s*\d+\s+plans(?:\s+(?:complete|executed))?|\d+\s+plans?)/i,
            );
            const plainIsTemplatePlaceholder = /^\[\s*Number of plans\b[\s\S]*\]$/i.test(plainValue.trim());
            if (!plainCountPrefixMatch && !plainIsTemplatePlaceholder) {
              // Arm 3: freeform prose, TBD, a bracketed human annotation, or
              // an empty value — leave the field exactly as it was.
              return body;
            }
            const plainNewCountText = `${summaryCount}/${planCount} plans complete`;
            const plainSuffix = plainCountPrefixMatch ? plainValue.slice(plainCountPrefixMatch[0].length) : '';
            const newPlainLine = `${indent}Plans:${spacing}${plainNewCountText}${plainSuffix}`;
            const start = plainMatch.index ?? body.indexOf(whole);
            return body.slice(0, start) + newPlainLine + body.slice(start + whole.length);
          }
          // #4906 regression fix: PREFIX-match the existing value's count
          // token and re-glue whatever follows it VERBATIM — a glued-on
          // annotation with no ` — ` separator (e.g. a parenthetical like
          // `0/1 plans executed (11-16 are gap closure from VERIFICATION)`)
          // lives entirely inside `value` (`TRAILING_SEPARATOR_RE` in
          // planning-document.cts only splits on ` — `, unchanged/correct),
          // so overwriting `value` outright previously destroyed it.
          //
          // #4906 review finding (isolated adversarial pass): the prior
          // version of this migration preserved this site's OLD
          // unconditional-overwrite behavior for the no-count-prefix case,
          // which clobbers arm 3 (freeform prose / TBD / a bracketed human
          // annotation like `[Deferred pending re-scope]`) — a real
          // regression against the design doc's own Behavior table row 4,
          // not an accepted trade-off. Fixed here by adopting the SAME
          // template-placeholder / arm-3-untouched classification
          // roadmap.cts's sibling site already uses (isTemplatePlaceholder +
          // "no count prefix and not a placeholder => leave untouched"),
          // rather than letting the two migrated sites diverge on this.
          const newCountText = `${summaryCount}/${planCount} plans complete`;
          const current = readNode(parsed.value, fieldId);
          if (!current.ok) {
            return body;
          }
          const currentValue = current.value;
          const countPrefixMatch = currentValue.match(
            /^(?:\d+\s*\/\s*\d+\s+plans(?:\s+(?:complete|executed))?|\d+\s+plans?)/i,
          );
          const isTemplatePlaceholder = /^\[\s*Number of plans\b[\s\S]*\]$/i.test(currentValue.trim());
          if (!countPrefixMatch && !isTemplatePlaceholder) {
            // Arm 3: freeform prose, TBD, a bracketed human annotation, or an
            // empty value — leave the field exactly as it was.
            return body;
          }
          const newValueToWrite = countPrefixMatch
            ? newCountText + currentValue.slice(countPrefixMatch[0].length)
            : newCountText;
          const staged = setFieldValue(parsed.value, fieldId, newValueToWrite);
          if (!staged.ok) {
            preservationWarnings.push({ field: 'Plans', reason: staged.reason });
            return body;
          }
          const out = serialize(staged.value);
          if (!out.ok) {
            // `hasUnreadableNodes` refusal (ADR-4910 amendment) — a ragged
            // SIBLING node elsewhere in this same section refuses the whole
            // splice. Never throw / crash the phase-complete transaction over
            // a node unrelated to this write; surface it and leave `body`
            // unchanged, same as any other preservation warning.
            preservationWarnings.push({ field: 'Plans', reason: out.reason });
            return body;
          }
          return out.value;
        };

        const phaseInfoSummaries = phaseInfo['summaries'] as string[];
        const isCustomId = projectCustomIdTest(originalRoadmapContent, ctx);
        // Whether the table `updateTableCell` addresses has `column` (it reports an absent one as `unknown column`).
        const hasColumn = (text: string, column: string): boolean => {
          const probe = updateTableCell(text, () => false, column, (current) => current);
          return !probe.ok && probe.reason === 'no matching row';
        };
        // A row that already reads as this completion would leave it: the plan count, `Complete` and, when the table has a
        // `Completed` column, a date.
        const isRecorded = (row: Record<string, string>, dated: boolean): boolean =>
          (row['Plans Complete'] ?? row['Plans'] ?? '').replace(/\s+/g, '') === `${summaryCount}/${planCount}`
          && parseRoadmapStatusCell(row['Status']) === WIRE_STATUS.COMPLETE
          && (!dated || dateShape.test((row['Completed'] ?? '').trim()));

        // #6643: a phase with no row of its own (inserted before #6506, hand-added) gets one appended to the Progress table
        // in `text`, instead of the cell updates finding nothing and the table never counting it; `slice` holds the phase's
        // entry and heading, which name it. Returns `text` unchanged when a row exists or none can be written.
        const appendMissingRow = (text: string, slice: string, around: string = text): string => {
          // A table outside a Progress section is the Progress table only with its columns: `Phase`, `Plans` and `Status`.
          const headerAt = findPhaseTableHeader(text);
          const columns = headerAt === -1 ? [] : splitTableRow(text.slice(headerAt).split('\n', 1)[0].trim()).map((c) => c.trim());
          if (findProgressSection(around) === null && !columns.some((c) => c.toLowerCase() === 'status')) return text;
          // The probe is a no-op update of the Phase cell, so a ragged row that rowMatch finds is never duplicated.
          const rowProbe = updateTableCell(text, rowMatch, 'Phase', (current) => current);
          // A row the READERS count as this phase (`3-01. C` under the default convention, via `leadingInteger`) that the
          // writers' finder cannot find is still the phase's row: appending a second one would list the phase twice.
          // Only the phase table's own lines (the contiguous `|` run from its header, as `insertProgressRowInOrder` reads it): a second
          // table under the same heading is not this phase's row.
          const tableLines = (() => {
            const lines = text.slice(Math.max(0, headerAt)).split('\n');
            const first = lines.findIndex((l) => l.trimStart().startsWith('|'));
            if (first === -1) return [];
            let end = first;
            while (end + 1 < lines.length && lines[end + 1].trimStart().startsWith('|')) end++;
            return lines.slice(first, end + 1);
          })();
          const milestoneAt = splitTableRow((tableLines[0] ?? '').trim()).map((c) => c.trim()).indexOf('Milestone');
          const readerRow = rowProbe.ok ? undefined : tableLines.find((line) => {
            if (!line.trimStart().startsWith('|')) return false;
            if (milestoneAt !== -1 && !ownMilestone(splitTableRow(line.trim())[milestoneAt])) return false;
            const id = progressRowPhaseId(line, { convention: resolvePhaseIdConvention(ctx), leadingInteger: true, isCustomId });
            return id !== null && foldPhaseId(id) === foldPhaseId(phaseNum);
          });
          if (readerRow !== undefined) {
            const header = splitTableRow((tableLines[0] ?? '').trim()).map((c) => c.trim());
            const cells = splitTableRow(readerRow.trim());
            const record = Object.fromEntries(header.map((name, i) => [name, (cells[i] ?? '').trim()]));
            if (isRecorded(record, header.includes('Completed'))) return text;
            progressRowUnwritableCell = (readerRow.trim().slice(1).split(/(?<!\\)\|/)[0] ?? '').trim();
            progressRowUnwritableUnclear = milestoneAt !== -1 && relationOf(splitTableRow(readerRow.trim())[milestoneAt]) !== 'this';
            return text;
          }
          if (rowProbe.ok || rowProbe.reason !== 'no matching row') return text;
          // The name comes from the phase's OWN checklist entry (the grammar the flip below and #5165 read), never from
          // a prose mention of `Phase N` earlier in the window.
          const entryLine = slice.split('\n').find((l) => checkboxPattern.test(l) || checkedBoxPattern.test(l));
          const afterLabel = entryLine === undefined ? undefined
            : new RegExp(`Phase[ \\t]+${phaseEscaped}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s]([^\\r\\n]*)`, 'i').exec(entryLine)?.[1];
          // `**Phase 3: C** - Build the thing` (the template's own shape): the name is what the bold token wraps. An entry
          // without a bold token names the phase up to its ` - ` description.
          const boldClose = afterLabel === undefined ? null : new RegExp(PHASE_ENTRY_BOLD_CLOSE_SRC).exec(afterLabel);
          const entryName = afterLabel === undefined ? undefined
            : (boldClose !== null ? afterLabel.slice(0, boldClose.index) : afterLabel.split(/\s+[-–—]\s+/)[0])
              .replace(/\s*\(completed [^)]*\)\s*$/, '').trim().replace(/^[-–—]\s*/, '');
          // No checklist entry (a heading-only phase): the phase's own `### Phase N:` heading names it, tags stripped; the
          // directory slug (`phase_name`) is the last resort.
          const description = entryName || phaseDisplayNameFromRoadmap(slice, phaseNum) || ((phaseInfo['phase_name'] as string | null | undefined) ?? '');
          const cell: Record<string, string> = {
            // Spelled the way the table spells its ids: `03` under a zero-padded table, else `3`.
            Phase: `${progressRowSpelling(text, phaseNum.replace(/^\d(?=\D|$)/, '0$&'), resolvePhaseIdConvention(ctx))}. ${description}`,
            // The count goes under `Plans Complete`; a bare `Plans` column takes it only when the header has no `Plans Complete`.
            'Plans Complete': `${summaryCount}/${planCount}`,
            // `insertTableRow` keys on the exact header cell text, so the check is the same exact match.
            ...(columns.includes('Plans Complete') ? {} : { Plans: `${summaryCount}/${planCount}` }),
            Status: toRoadmapStatusCell(PHASE_STATUS.COMPLETE),
            Completed: today,
          };
          const appended = insertProgressRowInOrder(text, phaseNum, cell, resolvePhaseIdConvention(ctx), rowMilestone);
          if (appended === null) {
            progressRowSkipped = true;
            progressRowNoPlans = headerAt === -1;
            return text;
          }
          progressRowAdded = true;
          return appended;
        };
        // The Plans Complete/Status/Completed cell updates of the phase's row, inside a milestone window or outside every one.
        const updateProgressRow = (scoped: string): string => {
          let text = scoped;
          const phaseRow = phaseRowIn(scoped);
          const plansResult = updateTableCell(text, phaseRow, 'Plans Complete', ` ${summaryCount}/${planCount} `);
          if (plansResult.ok) text = plansResult.value;

          // #5165, #6170: the Status cell keeps its prose (rule in `rewriteRoadmapStatusCell`); token-less prose becomes `Complete - <prose>`.
          const statusResult = updateTableCell(text, phaseRow, 'Status', (current) => {
            const complete = toRoadmapStatusCell(PHASE_STATUS.COMPLETE);
            return rewriteRoadmapStatusCell(current, complete) ?? ` ${escapeCell(`${complete} - ${current}`)} `;
          });
          if (statusResult.ok) text = statusResult.value;

          // Preserve only a valid ISO date (#1161: idempotent; self-heal
          // garbage). Ragged-tolerant (#2245 Blocker 2): decide via the
          // CURRENT Completed cell inside a single updateTableCell callback
          // (its own tolerant row scan) rather than gating on
          // findTableWithColumns (which requires the WHOLE table to parse —
          // a ragged SIBLING row elsewhere used to silently no-op this
          // row's date stamp too).
          const completedResult = updateTableCell(text, phaseRow, 'Completed', (current) =>
            dateShape.test(current.trim()) ? current : ` ${today} `);
          if (completedResult.ok) text = completedResult.value;

          // A row with fewer cells than the header has no cell for some column, and the write above found none.
          if ([plansResult, statusResult, completedResult].some((r) => !r.ok && r.reason === 'no matching row')
            && updateTableCell(scoped, phaseRow, 'Phase', (current) => current).ok) progressRowShort = true;

          return text;
        };
        // #6643: a table outside every milestone section (where `phase add`/`insert` write) takes the missing row, or has
        // the phase's one row updated when that row names the current milestone; any other existing row is reported
        // unless it already records the completion.
        const writeOutsideRow = (scoped: string, windowText: string, around?: string): string => {
          const appended = appendMissingRow(scoped, windowText, around);
          if (appended !== scoped) return appended;
          const phaseRow = phaseRowIn(scoped);
          const found: Record<string, string>[] = [];
          updateTableCell(scoped, (row) => {
            if (phaseRow(row)) found.push({ ...row });
            return false;
          }, 'Phase', (current) => current);
          if (found.length === 0) return scoped;
          if (found.length === 1 && relationOf(found[0]['Milestone']) === 'this') return updateProgressRow(scoped);
          const dated = hasColumn(scoped, 'Completed');
          if (found.every((row) => isRecorded(row, dated))) return scoped;
          // Rows that may be another milestone's are never to be written over, so the advice differs.
          if (hasColumn(scoped, 'Milestone') && !found.some((row) => relationOf(row['Milestone']) === 'this')) progressRowUnclear = true;
          else progressRowLeft = true;
          return scoped;
        };
        // #6643: whether a milestone window holds the Progress section; when none does, the append runs on the whole ROADMAP.
        let windowHasProgress = false;

        // #2200: apply the phase-checkbox flip, the plan-count write, and the
        // per-plan checkbox flips ONLY within the current milestone's region(s)
        // (primary section + optional Phase Details section). A bullet/heading in
        // a shipped milestone, a Backlog section, or a backticked prose literal is
        // outside the window and stays untouched. With no versioned active
        // milestone, fall back to whole-content mutation (prior behaviour).
        const mutateMilestonePhase = (slice: string): string => {
          let s = slice;
          s = updateBullet(
            s,
            (_bulletText, rawLine) => checkboxPattern.test(rawLine),
            (rawLine) => rawLine.replace(checkboxPattern, `$1x$2 (completed ${today})`),
          );

          // #5762: `s` is already one milestone window; the Progress slice is the owner's
          // (`editProgressTableSlice` -> `editRoadmapProgress`), the same one `roadmap update-plan-progress` uses.
          windowHasProgress ||= findProgressSection(slice) !== null;
          if (!writesHiddenTable(s)) {
            s = editProgressTableSlice(s, (scoped, around) => {
              const appended = appendMissingRow(scoped, slice, around);
              // The appended row already carries the count, status and date; rewriting it would collapse a column-aligned
              // row to ` n/m `.
              return appended !== scoped ? appended : updateProgressRow(scoped);
            });
          }

          // ADR-2143 §4: the plan-count write and the per-plan checkbox flips
          // are both scoped to phase N's OWN detail section via
          // withPhaseSection — the edit callback below only ever sees that
          // section's body, so neither regex can escape into a sibling
          // phase's section, a shipped milestone, or a Backlog entry.
          s = withPhaseSection(s, phaseNum, (body) => {
            let b = writePlansField(body);
            for (const summaryFile of phaseInfoSummaries) {
              const planId = summaryFile.replace('-SUMMARY.md', '').replace('SUMMARY.md', '');
              if (!planId) continue;
              // #5542: only a summary paired with a live (non-superseded) plan
              // flips a row — the same pairing rule the counts use.
              if (!coreUtilsMod.summaryPairsWithAnyPlan((phaseInfo['plans'] as string[] | undefined) ?? [], summaryFile, planScanMod.pairingPhase(phaseFullDir))) continue;
              // ADR-5057 §6 (Phase 13, #5217): the per-plan flip is a bullet
              // mutation (`updateBullet` inside the helper) like the phase
              // checkbox flip above — first matching bullet only, never a
              // fenced line, never a mid-line occurrence.
              b = coreUtilsMod.tickAnchoredPlanRow(b, planId);
            }
            return b;
          });
          return s;
        };

        roadmapContent = editCurrentMilestone(roadmapContent, ctx, mutateMilestonePhase);
        // #6643: a `## Progress` section outside every milestone window (the milestone-grouped layout).
        if (!windowHasProgress) {
          const archived = roadmapParserMod.maskArchivedDetails(roadmapContent, ctx);
          const target = roadmapParserMod.progressWriteRange(roadmapContent, archived, ctx, currentMilestoneName(roadmapContent, ctx));
          if (target === null) {
            // No Progress table names the current milestone or can be taken for the shared one: none is written.
            progressRowForeign = true;
          } else if (findProgressSection(archived.visible, { active: archived.activeRange }) !== null) {
            const windowText = extractCurrentMilestone(roadmapContent, ctx);
            const edited = editProgressTableSlice(archived.visible, (scoped, around) => writeOutsideRow(scoped, windowText, around), target ?? archived.activeRange);
            const restored = archived.ambiguous ? null : archived.restore(edited);
            if (restored !== null) {
              roadmapContent = restored;
            } else if (progressRowAdded) {
              progressRowAdded = false;
              progressRowSkipped = true;
            } else if (edited !== archived.visible) {
              progressRowLeft = true;
            }
          }
        }
        const addCurrentRow = `add or label a row for the current milestone and set its Plans Complete, Status and Completed cells; do not overwrite the row found, which does not clearly belong to the current milestone`;
        if (progressRowUnwritableCell !== null) {
          warnings.push(`Progress table row \`${progressRowUnwritableCell}\` reads as phase ${phaseNum} but its Phase cell is not one \`phase complete\` can update: the row was not updated and no second row was appended, ${progressRowUnwritableUnclear ? addCurrentRow : `set its Plans Complete, Status and Completed cells by hand (or spell the cell \`${phaseNum}. <name>\`)`}`);
        }
        if (progressRowUnclear) {
          warnings.push(`Progress table row for phase ${phaseNum} was not updated: ${addCurrentRow}`);
        }
        if (progressRowShort) {
          warnings.push(`Progress table row for phase ${phaseNum} has fewer cells than the header: not all of its Plans Complete, Status and Completed cells were written, complete the row and set them by hand`);
        }
        if (progressRowLeft) {
          warnings.push(`Progress table row for phase ${phaseNum} was not updated: outside the milestone sections only the phase's one row whose Milestone cell names the current milestone is updated, set its Plans Complete, Status and Completed cells by hand`);
        }
        if (progressRowAmbiguous) {
          warnings.push(`Progress table has two rows for phase ${phaseNum} and the current milestone is unknown: neither was updated, set \`milestone:\` in STATE.md`);
        }
        if (progressRowForeign) {
          warnings.push(`Progress table row for phase ${phaseNum} was not written: no Progress table in ROADMAP.md names the current milestone or can be taken for the shared one, so add the row by hand to the table of the current milestone, or give it its own \`## Progress\` table`);
        }
        if (progressRowSkipped && !progressRowAdded) {
          const why = progressRowNoPlans ? 'has no `Plans Complete` (or `Plans`) column, so it cannot take one' : 'layout (milestone-grouped or malformed) cannot take one';
          warnings.push(`Progress table has no row for phase ${phaseNum} and ${progressRowNoPlans ? '' : 'its '}${why}: the row was skipped, add \`${phaseNum}. <name>\` to the Progress table by hand`);
        }

        writes.push({
          filePath: roadmapPath,
          before: originalRoadmapContent,
          after: roadmapContent,
        });
        // #3685 / #3691: normalize both sides before comparing — see
        // contentChangedAfterNormalize's doc (shell-command-projection.cts).
        // A raw `!==` here false-positives whenever this phase-complete
        // roadmap mutation regenerates a section in a different-but-
        // equivalent raw shape than the already-normalized on-disk original.
        roadmapUpdated = contentChangedAfterNormalize(roadmapPath, originalRoadmapContent, roadmapContent);

        const reqPath = path.join(planningDir(ctx), 'REQUIREMENTS.md');
        if (fs.existsSync(reqPath)) {
          const phaseEsc = phaseMarkdownRegexSource(phaseNum, directoryContext);
          const currentMilestoneRoadmap = extractCurrentMilestone(roadmapContent, ctx);
          // #5007 (Phase 6 / ADR-4910 §8): this site captures the entire
          // section BODY through to the next heading (via its own
          // `[\s\S]*?` lookahead-to-next-heading structure) — neither shared
          // owner returns that shape, so phaseHeadingPrefixSrcFor is composed
          // directly, keeping this site's own lookahead. The prior hand-rolled
          // heading-marker-plus-label literal appeared TWICE in this source
          // (the main capture prefix AND the lookahead) — both occurrences
          // were the literal-drift detector's target
          // (findPhaseHeadingScanLiteralDrift is a pure literal-text match,
          // blind to what surrounds it), so both are replaced with the same
          // composed prefix, built once via phaseHeadingPrefixSrcFor and
          // reused, so the two halves cannot drift from each other. No
          // convention argument: LABEL_ONLY with convention=undefined
          // reproduces the prior `Phase\s+` literal byte-for-byte — this
          // feeds cmdPhaseComplete, so no widening was introduced.
          const phaseSectionHeadingPrefix = `#{2,4}\\s*${phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY)}`;
          const phaseSectionMatch = currentMilestoneRoadmap.match(
            new RegExp(
              `(${phaseSectionHeadingPrefix}${phaseEsc}${OPTIONAL_PHASE_TAG_SOURCE}[:\\s][\\s\\S]*?)(?=${phaseSectionHeadingPrefix}|$)`,
              'i',
            ),
          );

          const sectionText = phaseSectionMatch ? phaseSectionMatch[1] : '';
          // #4731: multiline-aware — hard-wrapped Requirements read past the
          // line break before the ID scan. The shared extractor also stops at
          // headings and table rows, so a Requirements field followed by the
          // Traceability table cannot bleed other phases' REQ-IDs into the
          // citation scan (isolated-review MEDIUM on the inline lookahead,
          // whose lazy capture swallowed everything to section end).
          const reqLine = sectionText
            ? roadmapParserMod.extractPhaseFieldMultiline(sectionText, 'Requirements')
            : null;

          const originalReqContent = fs.readFileSync(reqPath, 'utf-8');
          let reqContent = originalReqContent;

          // #2316: `citedReqIds` — the REQ-IDs ROADMAP's own **Requirements:**
          // line for this phase actually cites — is hoisted out of the
          // `if (reqLine)` block (previously scoped only inside it) so the
          // ghost-ID cross-check below (~#2316-1) can consult it. `TBD` is the
          // literal placeholder `phase.add`/`-batch`/`-insert` seed
          // (`**Requirements**: TBD`, src/phase.cts:833,920,1078) — never a
          // real REQ-ID, so it is filtered out wherever a cited-ID list feeds
          // a warning (#2316-7 boundary).
          const isPlaceholderReqId = (id: string): boolean => id.toUpperCase() === 'TBD';
          let citedReqIds: string[] = [];
          // #2316-1: Traceability-row writes that matched NO row (ghost or
          // otherwise) — the `if (reqUpdate.ok)` below previously had no
          // `else`, discarding this fact silently instead of surfacing it.
          const traceabilityWriteMisses: string[] = [];
          // #6651: cited IDs whose traceability row is ambiguous (see AMBIGUOUS_REQUIREMENT_ROW): refused, not written.
          const traceabilityAmbiguousIds: string[] = [];

          if (reqLine) {
            // #2334 HIGH 3 + #3697: selection and under-selection detection both
            // live in `analyzeRequirementsLine` (module scope, above), extracted in
            // round 3 so the parser is directly testable — a closure in here is
            // reachable only by spawning the CLI, which no fast-check property test
            // can do. `citedReqIds` is byte-identical to the expression that stood
            // here; nothing about what phase-complete MARKS has changed.
            const reqLineAnalysis = analyzeRequirementsLine(reqLine);
            citedReqIds = reqLineAnalysis.citedReqIds;
            const reqLineWarning = formatRequirementsLineWarning(
              phaseNum,
              reqLine,
              reqLineAnalysis,
            );
            if (reqLineWarning) {
              warnings.push(reqLineWarning.message);
              // Carried out to the JSON result as its own field — see
              // REQ_LINE_WARNING_CODE for why it is not folded into
              // `warnings[]`.
              reqLineWarningCode = reqLineWarning.code;
            }

            for (const reqId of citedReqIds) {
              const reqEscaped = escapeRegex(reqId);
              // Surface 1 — the checkbox: - [ ] **REQ-ID** → - [x] **REQ-ID**.
              // #2945: the flip is CONDITIONAL (porting #2788 defect-2's rollback from
              // cmdRequirementsMarkComplete). Capture the pre-flip content; if a
              // traceability row EXISTS for this ID below but its Status write is rejected
              // (Out/Deferred/Blocked), the checkbox is rolled back so the two surfaces
              // cannot silently diverge. A requirement recorded as deferred must not read
              // as shipped.
              const checkboxRe = new RegExp(`(-\\s*\\[)[ ](\\]\\s*\\*\\*${reqEscaped}\\*\\*)`, 'gi');
              const beforeCheckbox = reqContent;
              reqContent = reqContent.replace(checkboxRe, '$1x$2');
              const checkboxFlipped = reqContent !== beforeCheckbox;

              // Traceability row: | <REQ-ID> | Phase N | Pending|In Progress | ->
              // ... Complete | via the markdown-table seam (ADR-2143 §7). Match the
              // row by the requirement-ID cell regardless of that column's HEADER name
              // — real tables head it `REQ-ID`, others `Requirement` (#2769/#2203).
              // updateTraceabilityCell hands the matcher each row plus the candidate
              // ID cell as its third argument (#6651; the ID column may sit anywhere
              // in the table), never by key position. In a table whose only ID
              // headers are a bare `Requirement` / `Req`, it offers each row once per
              // candidate cell: primary first, then each ID-shaped alternate
              // (column 0 / a bare `Requirement` or `Req` column), so a row matches by any of them.
              // Case-insensitive.
              const reqRowMatch = (_row: Record<string, string>, _index: number, idCell: string): boolean =>
                requirementIdMatches(idCell, reqId);
              // Ragged-tolerant (#2245 Blocker 2): drive the write purely off
              // updateTableCell's own tolerant row scan — a DIFFERENT
              // requirement's row elsewhere in the same table having a
              // mismatched cell count must never silently no-op THIS
              // requirement's write. The "only flip Pending/In Progress ->
              // Complete" gate is folded into the newValue callback so one
              // updateTableCell call both probes and writes.
              // #2945: track tableHit (did the callback actually CHANGE the value?) so the
              // checkbox rollback below can distinguish "row existed and accepted" from
              // "row existed and rejected".
              let tableHit = false;
              const reqUpdate = updateTraceabilityCell(reqContent, reqRowMatch, 'Status', (current) => {
                // #2788: accept `Gaps Found` too so a phase stranded by revert-phase (the
                // gaps_found response) can complete without hand-editing the table.
                // #6238: read the status word, so `Pending (note)` advances like `Pending`.
                if (leadingRequirementStatus(current, ['pending', 'in progress', 'gaps found']) !== null) {
                  tableHit = true;
                  return ' Complete ';
                }
                return current;
              });
              if (reqUpdate.ok) {
                reqContent = reqUpdate.value;
              } else if (reqUpdate.reason === AMBIGUOUS_REQUIREMENT_ROW) {
                // #6651: the ID matches more than one row of a table whose first column competes
                // with its requirement-ID column: nothing is written, the checkbox is not flipped.
                reqContent = beforeCheckbox;
                traceabilityAmbiguousIds.push(reqId);
              } else if (!isPlaceholderReqId(reqId)) {
                traceabilityWriteMisses.push(reqId);
              }

              // #2945 defect-2 (port of milestone.cts:200-210): if a row EXISTS for this
              // ID but its Status write was rejected (row reads Out/Deferred/Blocked,
              // which the callback returned unchanged), roll the checkbox back so the
              // checkbox and the row cannot silently diverge. reqUpdate.ok === a row
              // matched (existence probe); !tableHit === the callback did not advance it.
              if (checkboxFlipped && reqUpdate.ok && !tableHit) {
                reqContent = beforeCheckbox;
              }
            }
          }

          // #1159 (Defect B): collect requirement IDs only from ACTIVE sections.
          // Requirements under headings whose text contains "deferred", "backlog",
          // "future", or an OFF-milestone `v<N>` (case-insensitive) are explicitly
          // out of current scope and must not be flagged as missing from the
          // Traceability table.
          //
          // Strategy: walk lines, track heading depth, and toggle a "deferred" flag
          // when a heading matching the pattern is encountered.  A sub-heading (higher
          // depth) that is ITSELF in a deferred parent remains deferred unless it
          // opens a same-or-shallower heading that does NOT match the pattern.
          // Lines inside fenced code blocks (``` or ~~~) are treated as content, not
          // headings, to avoid false deferred-section detection from code examples.
          //
          // #2334 BLOCKER fix (regresses closed bug #1159 against GSD's OWN
          // shipped template): #2316-4a dropped the bare `v\d+` alternative
          // entirely to stop it over-matching an ACTIVE heading like "## v1
          // Requirements" — but the shipped `templates/requirements.md:35`
          // scaffold ships `## v2 Requirements` / "Deferred to future release"
          // as its ONLY deferred marker, and `v\d+` was the ONLY alternative
          // that ever matched a bare version heading (the deferred-ness lives
          // in body prose, not the heading text). Dropping it regressed #1159
          // for every project scaffolded from the shipped template.
          //
          // Fix: make the `v<N>` alternative MILESTONE-AWARE instead of
          // deleting it. A `## v<N> ...` heading is deferred ONLY when `<N>`
          // (MAJOR version only — "v1" vs milestone "v1.3" is the SAME major
          // version) does not match the CURRENT milestone's major version,
          // resolved via `stateExtractField` against STATE.md's `milestone:`
          // frontmatter field (the same seam `getMilestoneInfo`/state.cts's
          // frontmatter builder already use — no bespoke frontmatter parsing).
          // "## v1 Requirements" while the milestone is v1.x is the ACTIVE
          // milestone's own section (#2316's original ask) and must NOT be
          // swallowed; "## v2 Requirements" while the milestone is v1.x is a
          // genuinely future milestone (#1159's ask, and the literal shipped-
          // template shape) and MUST stay suppressed. `deferred`/`backlog`/
          // `future` are unaffected by milestone resolution — a genuinely
          // deferred heading always spells one of those words too (see
          // #2316-5 regression guard: "## Deferred v2 Requirements", "##
          // Future Backlog", "## Deferred", "## Backlog", "## Future").
          //
          // Fail-safe: when the milestone version cannot be resolved at all
          // (no STATE.md, or no `milestone:` field), fall back to the OLD
          // pre-#2316-4a behavior and treat every `v\d+` heading as deferred.
          // A false "deferred" here only ever SUPPRESSES a warning — strictly
          // safer than spamming a warning on every v\d+-headed scaffold when
          // we cannot tell whether it names the active milestone.
          const DEFERRED_KEYWORD_RE = /\b(?:deferred|backlog|future)\b/i;
          const HEADING_VERSION_RE = /\bv(\d+)(?:\.\d+)*\b/i;
          const stateRawForMilestone = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf-8') : null;
          const currentMilestoneRaw = stateRawForMilestone
            ? stateExtractField(stateRawForMilestone, 'milestone')
            : null;
          const currentMilestoneMajor = currentMilestoneRaw ? extractMajorVersion(currentMilestoneRaw) : null;
          const bodyReqIds: string[] = [];
          // deferredDepth: the heading level that opened the current deferred block,
          // or 0 when we are in an active section.
          let deferredDepth = 0;
          let inFence = false;
          for (const line of reqContent.split(/\r?\n/)) {
            // Track fenced code blocks (``` or ~~~).
            if (/^\s*(?:```|~~~)/.test(line)) {
              inFence = !inFence;
              continue;
            }
            if (inFence) continue; // ignore content inside a code fence

            const headingM = line.match(/^(#{1,6})\s+(.*)/);
            if (headingM) {
              const depth = headingM[1].length;
              const text = headingM[2];
              if (deferredDepth > 0 && depth > deferredDepth) {
                // Sub-heading inside a deferred block: stays deferred regardless of name.
                continue;
              }
              // Heading at same level or shallower than current deferred opener,
              // or no active deferred block yet.
              if (DEFERRED_KEYWORD_RE.test(text)) {
                deferredDepth = depth; // enter a deferred block
              } else {
                const versionMatch = text.match(HEADING_VERSION_RE);
                if (versionMatch) {
                  const headingMajor = versionMatch[1];
                  deferredDepth =
                    currentMilestoneMajor === null || headingMajor !== currentMilestoneMajor
                      ? depth // unresolved milestone (fail-safe) or off-milestone version -> deferred
                      : 0; // same major version as the current milestone -> active
                } else {
                  deferredDepth = 0; // back in an active section
                }
              }
              continue;
            }

            if (deferredDepth > 0) continue; // skip content in deferred sections

            // Collect bold REQ-ID patterns from active-section lines.
            const reqPat = /\*\*([A-Z][A-Z0-9]*-\d+)\*\*/g;
            let bodyMatch: RegExpExecArray | null;
            while ((bodyMatch = reqPat.exec(line)) !== null) {
              const id = bodyMatch[1];
              if (!bodyReqIds.includes(id)) bodyReqIds.push(id);
            }
          }

          // #6651: read through the one ranked traceability-table read the Status write
          // binds (#2203: the ID column is found wherever it sits, so a table that leads
          // with a status column, | ☐ | REQ-01 | …, is still parsed).
          const tableReqIds = traceabilityRowIds(reqContent);

          const unregistered = bodyReqIds.filter((id) => !tableReqIds.has(id));
          if (unregistered.length > 0) {
            warnings.push(
              `REQUIREMENTS.md: ${unregistered.length} REQ-ID(s) found in body but missing from Traceability table: ${unregistered.join(', ')} — add them manually to keep traceability in sync`,
            );
          }

          // #2316-1: ghost REQ-IDs — cited by ROADMAP's own **Requirements:**
          // line for this phase, but registered NOWHERE in REQUIREMENTS.md
          // (neither its body nor its Traceability table). The `unregistered`
          // check above only ever compares REQUIREMENTS.md's own body against
          // its own Traceability table; it never consults `citedReqIds`, so an
          // ID that ROADMAP cites but REQUIREMENTS.md never defines at all was
          // previously invisible to every guard. `TBD` (the phase.add/-batch/
          // -insert placeholder) is excluded — see #2316-7 boundary.
          //
          // #2334 HIGH 2: classify "ghost" by PROBING THE ACTUAL WRITE
          // SURFACES this same function just wrote to (:1947 checkbox,
          // :1967 Traceability row) — case-insensitively — mirroring
          // milestone.cts's `notFound`/`hasRow`/`doneCheckbox` classification
          // (src/milestone.cts:117-141,209-215), instead of set-differencing
          // `bodyReqIds` (deferred-filtered, case-sensitive, bold-only) and
          // `tableReqIds` (case-sensitive) against `citedReqIds`. Those two
          // indexes can disagree with the writes: an ID under a `##
          // Deferred` heading gets its checkbox ticked by the write loop
          // above but is deliberately EXCLUDED from `bodyReqIds` by the
          // deferred-heading filter (#1159), so the old set-diff reported it
          // as an unregistered ghost in the SAME response that just ticked
          // its checkbox; a case-mismatched citation (`known-01` vs
          // `**KNOWN-01**`) lands its write via the writes' case-insensitive
          // regexes but failed the old set-diff's case-SENSITIVE
          // `Array.includes`/`Set.has`. An ID whose checkbox OR Traceability
          // row actually matched is registered — not a ghost — regardless of
          // which section (deferred or not) it lives under.
          const reqIsRegisteredAnywhere = (id: string): boolean => {
            const reqEscaped = escapeRegex(id);
            // Surface 1 — checkbox, ANY single mark (`[ ]`, `[x]`, `[~]`, …; #5844),
            // case-insensitive: existence check, not the write's space-only match.
            if (new RegExp(`-\\s*\\[[^\\]\\r\\n]\\]\\s*\\*\\*${reqEscaped}\\*\\*`, 'i').test(reqContent)) {
              return true;
            }
            // Surface 2 — Traceability row exists at all (any Status value),
            // via the SAME no-op-probe-through-updateTraceabilityCell
            // technique milestone.cts's `hasRow` uses: the row's bound
            // requirement-ID column, handed to the matcher first, matched
            // case-insensitively, regardless of current Status.
            const rowProbeMatch = (_row: Record<string, string>, _index: number, idCell: string): boolean =>
              requirementIdMatches(idCell, id);
            // #5844: a table with no Status column fails the probe above with
            // `unknown column`, so row existence is also read directly.
            return updateTraceabilityCell(reqContent, rowProbeMatch, 'Status', (current) => current).ok
              || traceabilityRowExists(reqContent, id);
          };
          const ghostReqIds = citedReqIds.filter(
            (id) => !isPlaceholderReqId(id) && !reqIsRegisteredAnywhere(id),
          );
          if (ghostReqIds.length > 0) {
            warnings.push(
              `ROADMAP Phase ${phaseNum} cites REQ-ID(s) not registered anywhere in REQUIREMENTS.md (neither body nor Traceability table): ${ghostReqIds.join(', ')} — add them to REQUIREMENTS.md or correct the ROADMAP citation`,
            );
          }

          // #2316-1 cont.: a cited ID whose Traceability-row write matched no
          // row for a reason OTHER than being a ghost (e.g. a malformed table)
          // still deserves a warning instead of a silent discard — but skip
          // IDs already reported above as ghosts to avoid a duplicate message
          // for the same root cause.
          const traceabilityWriteFailures = traceabilityWriteMisses.filter(
            (id) => !ghostReqIds.includes(id),
          );
          // #5844: a row that EXISTS but has no Status cell to write is not a
          // missing row — name the real cause instead of blaming the row.
          const noStatusCellIds = traceabilityWriteFailures.filter((id) => traceabilityRowExists(reqContent, id));
          const noRowIds = traceabilityWriteFailures.filter((id) => !noStatusCellIds.includes(id));
          if (traceabilityAmbiguousIds.length > 0) {
            warnings.push(
              `REQUIREMENTS.md: Traceability row write refused for REQ-ID(s) cited by ROADMAP (more than one row could be the requirement's, ${AMBIGUOUS_REQUIREMENT_ROW}): ${traceabilityAmbiguousIds.join(', ')}`,
            );
          }
          if (noRowIds.length > 0) {
            warnings.push(
              `REQUIREMENTS.md: Traceability row write skipped for REQ-ID(s) cited by ROADMAP (no matching row found): ${noRowIds.join(', ')}`,
            );
          }
          if (noStatusCellIds.length > 0) {
            warnings.push(
              `REQUIREMENTS.md: Traceability row write skipped for REQ-ID(s) cited by ROADMAP (row found but the table has no Status column to write): ${noStatusCellIds.join(', ')}`,
            );
          }

          writes.push({ filePath: reqPath, before: originalReqContent, after: reqContent });
          // #2316-3: `requirements_updated` must reflect whether REQUIREMENTS.md
          // content actually CHANGED, not merely that the file existed in the
          // transaction — mirrors the `writes.push({filePath,before,after})`
          // diff-tracking pattern used for the ROADMAP write above. A phase
          // whose citations match nothing (ghost REQ-IDs only) must report
          // `false`, not a bare "the file was present" `true`.
          // #3685 / #3691: normalize both sides before comparing — same
          // false-positive shape as the sibling roadmapUpdated/stateUpdated
          // flags in this same transaction; all three must agree by
          // construction (see contentChangedAfterNormalize's doc).
          requirementsUpdated = contentChangedAfterNormalize(reqPath, originalReqContent, reqContent);
        }
      }

      // #3701 — the ROADMAP decides WHICH phase is next; the disk decides only HOW it
      // is spelled. Both scans select the numerically lowest phase above N.
      //
      // Both scans below are unchanged in what they match; what changed is that
      // the roadmap is no longer gated behind "the disk found nothing". It used
      // to be (`if (isLastPhase && roadmapContent !== null)`), which made a wrong
      // disk answer uncorrectable: phase directories are created lazily, but
      // `phase insert` scaffolds an inserted phase's directory immediately, so an
      // inserted decimal is routinely the ONLY directory above N and outranked
      // every phase preceding it in the roadmap. Observed: roadmap `1, 2, 02.1,
      // 3` with directories for 01 and 02.1 only reported `next_phase: "02.1"`
      // after completing 1 — and PERSISTED it to STATE.md — while
      // `roadmap.analyze` correctly said `2`.
      //
      // #3581 fixed exactly this at `init.progress` and named the rule: "the
      // frontier is ROADMAP ORDER, not artifact presence". This call site was not
      // in that change's scope.
      //
      // Why the disk scan survives, rather than being replaced:
      //   1. It is the only resolver when there is no ROADMAP.md, or when its
      //      phase rows do not parse.
      //   2. When both agree, it carries the SPELLING the output has always used
      //      — the zero-padded directory token and the on-disk slug (`02`/`beta`),
      //      where the roadmap would give `2` and a slugified title. Promoting the
      //      roadmap without this would silently change the reported value on
      //      every aligned project, which is the majority case.
      // #5676: the numeric phase-token grammar follows the convention, so a
      // milestone-prefixed `03-02-beta` is phase `3-02`, not phase `3`.
      const phaseConvention = resolvePhaseIdConvention(ctx);
      let diskNextNum: string | null = null;
      let diskNextName: string | null = null;
      let roadmapNextNum: string | null = null;
      let roadmapNextName: string | null = null;

      // #4699: a phase whose roadmap checkbox is `[x]` is already complete and
      // must never be selected as next_phase — out-of-order completion (a
      // reopened phase finished after later phases shipped) otherwise persists
      // the already-done phase as STATE.md current_phase. Collected from the
      // same milestone-scoped text the roadmap scan walks; membership is
      // comparePhaseNum-based so `02` and `2` dedupe. With no ROADMAP.md (or no
      // parseable rows) the set is empty and the scans behave exactly as
      // before.
      // Custom IDs use declared roadmap order; the numeric-minimum comments
      // below describe the unchanged legacy cascade.
      const roadmapCompleteNums: string[] = [];
      if (roadmapContent !== null) {
        try {
          const milestoneForComplete = extractCurrentMilestone(roadmapContent, ctx);
          const completePattern = phaseEntryRegExp(
            `Phase\\s+(${phaseScanTokenSource(directoryContext, phaseConvention)})`,
            'gi',
          );
          let cm: RegExpExecArray | null;
          while ((cm = completePattern.exec(milestoneForComplete)) !== null) {
            if (!isPhaseEntryChecked(cm[0])) continue;
            if (isSentinelPhaseId(cm[1])) continue;
            if (!roadmapCompleteNums.some((n) => comparePhaseNum(cm![1], n, directoryContext) === 0)) {
              roadmapCompleteNums.push(cm[1]);
            }
          }
        } catch {
          /* best-effort: an unreadable milestone section leaves the complete
           * set empty — the scans then behave exactly as they did pre-#4699. */
        }
      }
      const isCompletePhaseNum = (num: string): boolean =>
        roadmapCompleteNums.some((n) => comparePhaseNum(num, n, directoryContext) === 0);

      try {
        // #3185 (ADR-3180 Decision 1): "which phase directories belong to
        // the CURRENT milestone" — routed through the canonical owner
        // instead of a hand-rolled readdirSync + isDirInMilestone filter
        // (which also never excluded sentinels on its own, unlike the
        // owner; the per-directory isSentinelPhaseId check below stays as a
        // defensive second check against the REGEX-EXTRACTED token, which
        // is not necessarily identical to the raw directory name).
        const dirs = listMilestonePhaseDirs(phasesDir, { ctx }).value;

        for (const dir of dirs) {
          const custom = phaseIdMod.customPhaseQuery(dir, directoryContext);
          const owner = custom && customDirectoryOwner(dir, custom);
          const dm = owner ? [dir, owner.id, owner.slug] : dir.match(new RegExp(`^(${phaseNumberTokenSource(phaseConvention)})-?(.*)`, 'i'));
          if (dm) {
            // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
            if (isSentinelPhaseId(dm[1])) continue;
            // #4699: an already-complete phase (roadmap checkbox [x]) is never
            // a next_phase candidate — out-of-order completion must skip it.
            if (roadmapContent !== null && isCompletePhaseNum(dm[1])) continue;
            // Numeric MINIMUM above N, not "first encountered". `listMilestonePhaseDirs`
            // does sort by `comparePhaseNum`, so a `break` on the first hit happens to be
            // correct today — but that makes this scan's correctness depend on an
            // upstream sort nothing here states. Selecting the minimum explicitly costs
            // one comparison and removes the hidden coupling.
            if (comparePhaseNum(dm[1], phaseNum, directoryContext) > 0
              && (diskNextNum === null || comparePhaseNum(dm[1], diskNextNum, directoryContext) < 0)) {
              diskNextNum = dm[1];
              diskNextName = dm[2] || null;
            }
          }
        }
      } catch {
        /* best-effort (#2245 audit): stage 1 of a deliberate 3-stage
         * cascading fallback for locating the next phase (disk dirs → roadmap
         * headings/checkboxes → lowest-outstanding-checkbox override, #2028
         * below). A disk-scan failure here is indistinguishable from "found
         * nothing on disk" and correctly falls through to stage 2, which
         * derives the same information independently from ROADMAP.md content
         * — not a silent data-loss path. */
      }

      if (roadmapContent !== null) {
        try {
          const roadmapForPhases = extractCurrentMilestone(roadmapContent, ctx);
          // #1591: match BOTH heading-style phases (`### Phase N:`) AND
          // checkbox-list items, INCLUDING the canonical bold form the roadmap
          // template emits (`- [ ] **Phase N: Name**`). When the active
          // milestone's checklist is `- [ ]` items inside a <details> block
          // (and the next phase has no directory yet, so the disk-based
          // resolver finds nothing), this roadmap-enumeration fallback is the
          // only path that can find the next phase. The prior heading-only
          // pattern missed checkbox items, and a checkbox-only broadening still
          // missed the bold template rows → is_last_phase=true on a mid-milestone
          // phase. Allow optional `**`/`__` emphasis after the marker and stop
          // the name capture at emphasis so bold names slug cleanly; the number
          // capture is unchanged.
          // #1729: `(?:\s*\([^)\n]{0,200}\))?` after the number tolerates a pre-colon
          // ( ) tag (literal mirror of OPTIONAL_PHASE_TAG_SOURCE) so
          // `### Phase N (Cluster B): X` resolves. Captures are unchanged.
          //
          // #4078: the checkbox branch's separator is no longer colon-only. The
          // canonical phase lookup has accepted the bullet-house dash grammar
          // (`- [ ] **Phase N — Name**`, em/en-dash/hyphen/colon) since #2199
          // (`BULLET_PHASE_LINE_PATTERN`, roadmap-parser.cjs), but this scan still
          // required `:`, so on a roadmap whose original rows use the dash grammar
          // the ONLY parseable row above N was typically a later phase.add-ingested
          // colon-form phase — positionally last — and it won the numeric-minimum
          // vote it should never have been alone in (observed: 18 of 18 selected,
          // phases 2–17 skipped). The heading branch stays colon-only, mirroring
          // `findRoadmapPhaseInContent`'s heading grammar exactly; only the
          // checkbox branch widens, and only to the separators #2199 already
          // accepts. The two branches keep separate capture groups, normalized
          // just below the loop.
          const phasePattern = new RegExp(
            `(?:#{2,4}\\s*(?:\\*\\*|__)?\\s*Phase\\s+(${phaseScanTokenSource(directoryContext, phaseConvention)})(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:\\s*([^\\n*]+)` +
            `|${phaseEntryPrefixSrc()}Phase\\s+(${phaseScanTokenSource(directoryContext, phaseConvention)})(?:\\s*\\([^)\\n]{0,200}\\))?\\s*[—–:\\-]\\s*([^\\n*]+))`,
            'gim'
          );
          let pm: RegExpExecArray | null;
          while ((pm = phasePattern.exec(roadmapForPhases)) !== null) {
            // #4078: normalize the two alternation branches' captures (heading
            // branch → groups 1/2, widened checkbox branch → groups 3/4).
            const pmNum = pm[1] ?? pm[3];
            const pmName = pm[2] ?? pm[4];
            // #2786: skip sentinel phase ids (999.x backlog, 0.x drafts) — stage 1
            // already skips sentinel dirs on disk via isSentinelPhaseId (#3185);
            // stage 2's heading scan must not advance into backlog headings either.
            if (isSentinelPhaseId(pmNum)) continue;
            // #4699: skip complete phases — a `[x]` checkbox row and the
            // `## Phase Details` heading of an already-done phase both name a
            // phase that must never be next_phase.
            if (roadmapContent !== null && isCompletePhaseNum(pmNum)) continue;
            // #3701 review: the numeric MINIMUM above N, not the first row above N in
            // DOCUMENT order. This scan walks raw roadmap text, and one global regex
            // sweeps both the `## Phases` checklist and the `## Phase Details`
            // headings, so "first match" is a statement about where a line sits in the
            // file — not about which phase comes next.
            //
            // It mattered only once this scan started deciding the answer. Before, it
            // ran solely when the disk scan found nothing; now it outranks the disk, so
            // a roadmap listing rows out of numeric sequence (`1, 3, 2`) reported
            // `next_phase: 3` and PERSISTED it, skipping Phase 2 — on an input the
            // pre-#3701 code got right, because the disk scan is numerically sorted.
            // Phase NUMBERS define sequence here, exactly as `comparePhaseNum` does for
            // the disk scan and for #2028's lowest-outstanding override; the roadmap
            // defines which phases EXIST and which milestone they belong to.
            if (comparePhaseNum(pmNum, phaseNum, directoryContext) > 0
              && (roadmapNextNum === null || comparePhaseNum(pmNum, roadmapNextNum, directoryContext) < 0)) {
              roadmapNextNum = pmNum;
              roadmapNextName = stripInsertedMarker(pmName)
                .toLowerCase()
                .replace(/\s+/g, '-');
            }
          }
        } catch {
          /* best-effort (#2245 audit): stage 2 of the next-phase cascade
           * (see stage 1's comment above) — a failure here just leaves
           * isLastPhase as stage 1 left it; stage 3 (#2028) below runs next
           * regardless and provides a further, independent override. */
        }
      }


      // Resolve. The roadmap wins on identity; the disk wins on spelling when it
      // is talking about the same phase.
      if (roadmapNextNum !== null) {
        // Same comparator both scans already use to order phases, so "the disk
        // and the roadmap mean the same phase" cannot drift from "N is above the
        // one just completed". `02` and `2` compare equal, which is the whole
        // point — they are the same phase spelled two ways.
        const diskAgrees = diskNextNum !== null && comparePhaseNum(diskNextNum, roadmapNextNum, directoryContext) === 0;
        nextPhaseNum = diskAgrees ? diskNextNum : roadmapNextNum;
        nextPhaseName = diskAgrees ? diskNextName : roadmapNextName;
        isLastPhase = false;
      } else if (diskNextNum !== null) {
        // No usable roadmap (absent, unreadable, or no parseable phase rows) —
        // the disk is all there is. Unchanged from the pre-#3701 behaviour.
        nextPhaseNum = diskNextNum;
        nextPhaseName = diskNextName;
        isLastPhase = false;
      }

      // #2028: don't stamp "All phases complete" when a LOWER-numbered phase is
      // still outstanding. The two blocks above only clear isLastPhase when a
      // HIGHER-numbered phase exists, so completing the numerically-highest phase
      // out of order (e.g. Phase 10 before Phase 9) wrongly read as milestone-end.
      // A phase is complete iff its roadmap checkbox is `[x]` (phase.complete sets
      // this on completion — including the one just marked above); any earlier
      // phase in this milestone whose checkbox is still `[ ]` means the milestone
      // is not done, and the LOWEST such phase is the real next actionable item —
      // point next_phase at it so STATE.md advances to the gap rather than parking
      // on the just-completed phase. Roadmaps without phase checkboxes (heading-
      // only) retain the prior behavior — there is nothing to scan. The checkbox
      // pattern mirrors the sibling phasePattern's anchoring (only whitespace/bold
      // between the box and "Phase", a required `:`) so unrelated checklist lines
      // that merely mention "Phase N" don't match.
      // #3350: this stage answers a DIFFERENT question than stages 1-2 ("what is
      // the next actionable phase?" vs "is this the last phase?"), so it must not
      // be gated on their answer. Gating on isLastPhase let a merely-positionally
      // next higher heading (stage 2) permanently mask a genuinely-outstanding
      // lower phase — stage 2 cleared isLastPhase and this scan never ran. The
      // scan already refuses anything not strictly lower than the completed phase
      // (plus sentinels, #2949), so running it unconditionally cannot manufacture
      // a wrong answer: when no lower phase is outstanding it finds nothing and
      // stages 1-2's pick stands unchanged; in the masking case isLastPhase is
      // already false, so the last-phase signal has no reachable regression.
      if (roadmapContent !== null) {
        try {
          const milestoneScope = extractCurrentMilestone(roadmapContent, ctx);
          // #4078: the separator class here mirrors stage 2's widened checkbox
          // branch (and #2199's BULLET_PHASE_LINE_PATTERN): em/en-dash/hyphen/colon.
          // Without it, this lowest-outstanding override was blind to dash-grammar
          // rows and could not correct an out-of-order completion on the same
          // mixed-grammar roadmaps that broke stage 2.
          const cbPattern = phaseEntryRegExp(
            `Phase\\s+(${phaseScanTokenSource(directoryContext, phaseConvention)})(?:\\s*\\([^)\\n]{0,200}\\))?\\s*[—–:\\-]\\s*([^\\n*]+)`,
            'gi',
            { state: 'captured' },
          );
          let cbm: RegExpExecArray | null;
          let lowestOutstanding: { num: string; name: string } | null = null;
          while ((cbm = cbPattern.exec(milestoneScope)) !== null) {
            const isChecked = isBoxCharChecked(cbm[1]);
            // #2949: exclude sentinel-range phase ids (0.x backlog, 999.x) from candidacy.
            // comparePhaseNum("0.1","12") === -12, so without this guard an unchecked 0.x
            // backlog row sorts below every real phase and is wrongly selected as next_phase,
            // corrupting STATE.md and desyncing current_phase from current_phase_name.
            // isSentinelPhaseId covers both sentinel ranges (SENTINEL_RANGES = [0, 999]); a
            // real lower-numbered outstanding phase (e.g. Phase 9) is NOT a sentinel and is
            // still selected, preserving #2028's out-of-order-completion behavior.
            if (!isChecked && !isSentinelPhaseId(cbm[2]) && comparePhaseNum(cbm[2], phaseNum, directoryContext) < 0) {
              if (lowestOutstanding === null || comparePhaseNum(cbm[2], lowestOutstanding.num, directoryContext) < 0) {
                lowestOutstanding = {
                  num: cbm[2],
                  name: stripInsertedMarker(cbm[3]).toLowerCase().replace(/\s+/g, '-'),
                };
              }
            }
          }
          if (lowestOutstanding !== null) {
            isLastPhase = false;
            nextPhaseNum = lowestOutstanding.num;
            nextPhaseName = lowestOutstanding.name;
          }
        } catch {
          /* best-effort (#2245 audit): stage 3 (#2028) of the next-phase
           * cascade — a failure here simply leaves isLastPhase/nextPhaseNum
           * as stages 1-2 already determined them; this stage only ever
           * overrides toward "not last" when it finds a genuinely lower
           * outstanding phase, never the reverse. */
        }
      }

      if (fs.existsSync(statePath)) {
        const originalStateContent = platformReadSync(statePath) || '';
        // #5165: the milestone STATE asserts (ROADMAP-bound identity first,
        // else STATE's own frontmatter) scopes the post-completion progress
        // derivation to that milestone's Progress-table rows.
        const stateFm = frontmatterMod.extractFrontmatter(originalStateContent, statePath) as Record<string, unknown>;
        const storedMilestone = roadmapParserMod.getMilestoneInfo(ctx).value?.version
          ?? milestoneVersionOf(stateFm['milestone']);
        // #5165: re-completing a phase that is already complete in ROADMAP.md
        // while STATE has moved past it is a no-op for STATE's position —
        // the transition, the metrics row and the authoritative current-phase
        // pin would all rewind it. A first-time completion (box unchecked, or
        // STATE not past N, #2028 out-of-order) still transitions.
        const stateAlreadyPast = phaseWasAlreadyComplete
          && isStatePastPhase(originalStateContent, phaseNum, statePath, phaseConvention);
        let stateContent = originalStateContent;

        // #6996: the claim can still name this phase while another begin-phase moved Current
        // Position; warn before the transition below overwrites it. A stale executing marker reads as null.
        const positionPhase = stateMod.readPositionPhase(ctx, originalStateContent, true);
        if (!milestoneConflict && !stateAlreadyPast && positionPhase !== null
          && comparePhaseNum(positionPhase, phaseNum, directoryContext) !== 0) {
          milestoneConflict = milestoneLockMod.checkMilestonePosition(ctx, positionPhase, undefined, directoryContext);
          if (milestoneConflict) {
            const message =
              `phase complete ${phaseNum} overwrites the STATE.md position while phase ${positionPhase} still shows ` +
              `as executing, so run begin-phase for phase ${positionPhase} again if it is still in progress`;
            warnings.push(message);
            process.stderr.write(`[gsd-tools] WARNING: ${message}.\n`);
          }
        }

        // ADR-1769 Phase 3: the STATE.md field-update policy (Current Phase
        // shape/name, Status, Current Plan, Last Activity + Description, and
        // the Completed/Total Phases + Progress percent block) now dispatches
        // to the STATE.md Transition Module. The ~90-line inline RMW callback
        // that lived here is the pure `completePhaseCore` in
        // src/state-transition.cts, backed by the field-classification table.
        // `updatePerformanceMetricsSection` stays in this adapter: it is a
        // section-table / disk-scan concern, not a classified field. The
        // sync + post-sync preservation this transaction needs runs via the
        // single write-seam composition, `syncAndPreserveStateMd` (it does
        // NOT go through readModifyWriteStateMd because STATE.md is
        // committed atomically with ROADMAP/REQUIREMENTS, ADR-3408 §8.3 /
        // #3374 / #3469).
        const nextPhaseDisplayName = stateAlreadyPast
          ? null
          : phaseDisplayNameFromRoadmap(roadmapContent, nextPhaseNum) ??
            phaseDisplayNameFromSlug(nextPhaseName);
        // #4824: classify the SELECTED next phase from disk (the same ladder
        // roadmap analyze uses) so the Status / Current Plan / Stopped-at
        // handoff does not say "ready to plan" for a phase already planned or
        // executed. A missing directory or unreadable phase keeps the
        // historical wording.
        let nextPhaseDisk: { status: ReturnType<typeof phaseStatus>['value']['status']; planCount: number; summaryCount: number } | null = null;
        if (nextPhaseNum && !isLastPhase) {
          try {
            const nextInfo = findPhaseInternal(ctx, nextPhaseNum, undefined, directoryContext) as unknown as { found?: boolean; directory?: string } | null;
            if (nextInfo && nextInfo.found && nextInfo.directory) {
              const { value } = phaseStatus(path.join(cwd, nextInfo.directory), {
                convention: phaseConvention,
              });
              nextPhaseDisk = { status: value.status, planCount: value.planCount, summaryCount: value.summaryCount };
            }
          } catch (err) {
            // #7976: a refused folder name ends the command. No file is written before this point.
            if (err instanceof ExitError) throw err;
            /* best-effort: an unreadable next phase keeps `Ready to plan` */
          }
        }
        // #6920: the text both progress counters below read.
        const postCompletionProgressSource = roadmapContent !== null
          ? milestoneProgressSource(roadmapContent, extractCurrentMilestone(roadmapContent, ctx), storedMilestone)
          : null;
        // #7455: the completing phase passed verification, so the disk already counts it.
        const onRecord = stateMod.phasesOnRecord(originalStateContent, ctx);
        const completeResult = stateAlreadyPast ? { content: stateContent } : transitionCore(
          stateContent,
          {
            kind: 'completePhase',
            phaseNum,
            nextPhaseNum,
            nextPhaseName: nextPhaseDisplayName,
            isLastPhase,
            planCount,
            summaryCount,
            nextPhaseDisk,
            // #5165: the body counter and the frontmatter progress below count the
            // SAME milestone's Progress rows.
            milestone: storedMilestone,
          },
          {
            clock: realClock,
            // #4901/#6920: the body counter reads the same text as its frontmatter
            // twin below (postCompletionProgressSource): both read the same text.
            roadmapProvider: () => postCompletionProgressSource,
            phaseIdConvention: resolvePhaseIdConvention(ctx),
            phasesOnRecord: onRecord,
            sourcePath: statePath,
          },
        );
        stateContent = completeResult.content;

        if (!stateAlreadyPast) {
          stateContent = updatePerformanceMetricsSection(
            stateContent,
            ctx,
            phaseNum,
            planCount,
            summaryCount,
          );
        }
        // #2736: the transition holds the next phase's exact display name in
        // the intent; pass it as authoritative so the sync's prose
        // re-derivation cannot rewrite current_phase_name to the name's own
        // parenthetical (`Closer-ruling measurement (D1a)` → `D1a`).
        // #3350: PAIR the override. When STATE.md's body carries no Current
        // Phase / Phase field to re-derive from (narrative prose), the #905
        // preserve guard in syncStateFrontmatter keeps the OLD frontmatter
        // current_phase while the authoritative current_phase_name advances —
        // leaving the two fields describing different phases. Pin BOTH to the
        // resolved next phase in that case. When the body DOES carry the field
        // (completePhaseCore just rewrote it), stay name-only so the body's
        // richer `N of T (name)` derived shape survives the sync.
        const fmBody = frontmatterMod.stripFrontmatter(stateContent);
        const bodyHasPhaseField =
          stateExtractField(fmBody, 'Current Phase') != null ||
          stateExtractField(fmBody, 'Phase') != null;
        // #4129: the POST-completion progress counters, derived from the very
        // ROADMAP this transaction just mutated (still in memory — it hits disk
        // only at writePlanningFileSet, AFTER this content was assembled).
        // buildStateFrontmatter's disk scan inside syncAndPreserveStateMd
        // reads the PRE-completion ROADMAP (and any stale-dated sibling
        // verification), so without this intent the persisted counter failed
        // to increment on the completing phase's own transaction. Routed
        // through the #2736 authoritativeFm seam's object direction: the
        // pre-preservation merge makes it the derived truth the ratchet
        // compares, and the post-preservation re-assert (completedOnlyRaise)
        // is a floor no preservation branch can drop below. clampPercent is
        // completePhaseCore's own percent formula (state-transition.cts),
        // reused so the frontmatter and the body `Progress:` line agree.
        const postCompletionRoadmapProgress = postCompletionProgressSource !== null
          ? deriveProgressFromRoadmapForIntent(postCompletionProgressSource, storedMilestone, resolvePhaseIdConvention(ctx))
          : null;
        // #7455: the phases on record, the same counts the body gets.
        const counted = postCompletionRoadmapProgress === null || postCompletionRoadmapProgress.completedPhases === null
          ? null
          : countsToWrite(postCompletionRoadmapProgress.completedPhases, postCompletionRoadmapProgress.totalPhases, onRecord);
        const authoritativeProgress: Record<string, number> | undefined = counted
          ? counted.total !== null && counted.total > 0
            ? { completed_phases: counted.completed, percent: clampPercentForIntent(counted.completed, counted.total) }
            : { completed_phases: counted.completed }
          : undefined;
        const authoritativeFm: Record<string, unknown> | undefined = authoritativeProgress
          ? {
              ...(nextPhaseDisplayName
                ? bodyHasPhaseField || !nextPhaseNum
                  ? { current_phase_name: nextPhaseDisplayName }
                  : {
                      current_phase: String(nextPhaseNum),
                      current_phase_name: nextPhaseDisplayName,
                    }
                : {}),
              progress: authoritativeProgress,
            }
          : nextPhaseDisplayName
            ? bodyHasPhaseField || !nextPhaseNum
              ? { current_phase_name: nextPhaseDisplayName }
              : {
                  current_phase: String(nextPhaseNum),
                  current_phase_name: nextPhaseDisplayName,
                }
            : undefined;
        // ADR-3408 §8.3 / #3469: this deliberately bypasses
        // readModifyWriteStateMd (STATE.md is committed atomically with
        // ROADMAP/REQUIREMENTS), so it calls the single write-seam
        // composition (`syncAndPreserveStateMd`) directly instead of
        // assembling `syncStateFrontmatter` + `applyPostSyncPreservation`
        // itself — a call site re-assembling the pair, even with every step
        // calling an owner, is the exact re-derivation §8.3 forbids by name
        // (Phase 2 found this shape live here). The composition runs
        // snapshots from the on-disk pre-image (originalStateContent) and
        // the transformed content, table-driven applyStatePreservation, then
        // the #2736 authoritative re-assert (which restores the #3350
        // pairing override the preserve-always restore may have reverted).
        // resync=true is the lifecycle-transition posture (progress
        // recomputed from disk; only the preserve-when-unchanged deltas
        // apply). Fields the transition legitimately rewrote (Status, Phase,
        // Stopped At via completePhaseCore's #3374 continuity line) have
        // changed body sources, so their deltas do not fire.
        // ADR-3408 §8.5 / D2 (#3374): thread `divergedFields` through so this
        // command reports what it preserved, following `cmdMilestoneComplete`'s
        // shape (milestone.cts) — the same composition, the same out-param,
        // the same visibility contract.
        const divergedFields: string[] = [];
        stateContent = syncAndPreserveStateMd(
          originalStateContent,
          stateContent,
          statePath,
          ctx,
          {
            resync: true,
            authoritativeFm,
            divergedFields,
          },
        );
        for (const field of divergedFields) {
          preservationWarnings.push({ field, reason: 'preserved-over-disagreeing-derived' });
        }

        writes.push({ filePath: statePath, before: originalStateContent, after: stateContent });
        // #3685 / #3691: normalize both sides before comparing (same
        // transitionCore-regenerated-section artifact cmdMilestoneComplete
        // hit — see contentChangedAfterNormalize's doc). Reported "not
        // exposed" by a previous agent; the reviewer disproved that by
        // inspection and this branch closes it.
        stateUpdated = contentChangedAfterNormalize(statePath, originalStateContent, stateContent);
      }

      anyPlanningWrite = writePlanningFileSet(writes) > 0;
    };

    if (fs.existsSync(statePath)) {
      withStateLock(statePath, runPhaseCompleteTransaction);
    } else {
      runPhaseCompleteTransaction();
    }
    // #3311: a successful completion of the CLAIMED phase releases the
    // milestone claim — regardless of which session completes it (an
    // orchestrator cleaning up after a dead session must not be blocked by the
    // dead session's own claim). No-ops when the claim names another phase.
    milestoneLockMod.releaseMilestonePhase(ctx, phaseNum, directoryContext);
    return null;
  });

  if (verificationBlocked) {
    const nextStep = verificationBlocked.next_command
      ? ` Next: ${verificationBlocked.next_command}`
      : '';
    // #3057 B3: purely additive to the message text — does not change WHETHER
    // this blocks (verificationBlocked was already truthy) or the
    // ERROR_REASON, only whether the operator can see the staleness check
    // itself did not complete. The same fact is also attached as a typed
    // field (`verification_stale_check_indeterminate`) on the JSON-error-mode
    // payload so a test can assert on it by value instead of regexing this
    // human-readable note.
    const staleCheckIndeterminate = verificationBlocked.staleCheckIndeterminate === true;
    const indeterminateNote = staleCheckIndeterminate
      ? ' (staleness check could not complete — see #3057)'
      : '';
    error(
      `Phase ${phaseNum} verification is incomplete: ${verificationBlocked.next_action}${nextStep}${indeterminateNote}`,
      ERROR_REASON.PHASE_VERIFICATION_INCOMPLETE,
      { verification_stale_check_indeterminate: staleCheckIndeterminate },
    );
  }

  let autoPruned = false;
  // #5831: a failed auto-prune stays non-fatal (exit code and completion are
  // unchanged), but is reported instead of swallowed — prune now fails loudly
  // when it cannot write the archive, and that must reach the user.
  let autoPruneError: string | null = null;
  try {
    // #6030: the resolver owns the layers, so the switch is honored from the workstream and the
    // root config (the global file supplies only the loader's own key set). An unusable layer
    // reads as "not enabled", quietly, as before.
    const autoPruneEnabled = configValueResolver.resolveConfigValue(
      'workflow.auto_prune_state', { cwd, family: 'A', quiet: true, honorGlobal: configLoaderMod.honorsGlobalDefaults },
    ).value === true;
    if (autoPruneEnabled && fs.existsSync(statePath)) {
      // Non-hoisted: load-order matters (stateMod must be fully resolved first).
      const { cmdStatePrune } = stateMod;
      try {
        const pruneResult = cmdStatePrune(ctx, { keepRecent: '3', dryRun: false, silent: true }, true);
        // Only a prune that moved entries counts: a no-op prune leaves auto_pruned false.
        autoPruned = pruneResult.pruned === true;
      } catch (err) {
        // Best-effort: completion proceeds; STATE.md and STATE-ARCHIVE.md are as
        // the failed prune left them (it never loses entries).
        autoPruneError = err instanceof Error ? err.message : String(err);
        warnings.push(`auto-prune of STATE.md failed (phase completion is unaffected; run \`state prune\` to retry): ${autoPruneError}`);
      }
    }
  } catch {
    // Best-effort: an unreadable or invalid config.json means auto-prune is not
    // enabled; completion proceeds silently.
  }

  const result = {
    completed_phase: phaseNum,
    phase_name: phaseInfo['phase_name'],
    plans_executed: `${summaryCount}/${planCount}`,
    next_phase: nextPhaseNum,
    next_phase_name: nextPhaseName,
    is_last_phase: isLastPhase,
    date: today,
    roadmap_updated: roadmapUpdated,
    // #6643: ADDITIVE — `progress_table` is `updated` when a missing row was appended (the #6506 vocabulary), `not updated`
    // when the table could not take one or an existing row was left without the completion (see `warnings[]`), else absent.
    ...(progressRowAdded ? { progress_table: 'updated' } : progressRowSkipped || progressRowForeign || progressRowUnwritableCell !== null || progressRowLeft || progressRowUnclear || progressRowShort || progressRowAmbiguous ? { progress_table: 'not updated' } : {}),
    state_updated: stateUpdated,
    requirements_updated: requirementsUpdated,
    auto_pruned: autoPruned,
    // #5831: ADDITIVE — present only when auto-prune threw.
    ...(autoPruneError !== null ? { auto_prune_error: autoPruneError } : {}),
    warnings,
    has_warnings: warnings.length > 0,
    // ADDITIVE, never a change to `warnings[]`'s element shape — that array is
    // a documented string[] consumed by execute-phase.md, so re-typing it
    // would break a shipped output contract. Absent when the line is clean.
    ...(reqLineWarningCode ? { requirements_line_warning: { code: reqLineWarningCode } } : {}),
    verification_stale_check_indeterminate: staleCheckIndeterminate,
    milestone_conflict: milestoneConflict,
    preservation_warnings: preservationWarnings,
  };

  output(result, raw);
  // #3227: gate on `anyPlanningWrite` (whether `writePlanningFileSet`
  // actually wrote anything), not on reaching this line — reaching here only
  // means verification passed and the transaction ran, not that ROADMAP.md
  // or STATE.md bytes changed (see the `anyPlanningWrite` declaration above).
  if (anyPlanningWrite) publishStateContract(ctx);
}

function cmdPhaseUatPassed(
  ctx: ProjectContext,
  phaseNum: string | undefined,
  raw: boolean,
  opts: { policy?: { requireVerification?: boolean; uatOnly?: boolean } } = {},
): void {
  requireProjectContext(ctx, 'cmdPhaseUatPassed');
  const cwd = ctx.projectRoot;
  if (!phaseNum) {
    error('phase number required for phase uat-passed');
  }

  const phaseInfoRaw = findPhaseInternal(ctx, phaseNum!, undefined, phaseDirectoryOptions(ctx));
  if (!phaseInfoRaw) {
    error(`Phase ${phaseNum} not found`);
  }
  const phaseInfo = phaseInfoRaw as unknown as Record<string, unknown>;
  const phaseFullDir = path.join(cwd, phaseInfo['directory'] as string);

  const report = evaluateUatPassed(phaseFullDir, { policy: opts.policy });

  output({ phase: phaseNum, ...report }, raw);
  // #5170: the exit status follows the verdict (status mode: a failing verdict is exit 1). Declared
  // AFTER output(), which rewrites the pending-outcome cell. The JSON above is unchanged.
  declareGateExit(gateVerdict(report.passed ? 'pass' : 'block', !report.passed, { phase: phaseNum, ...report }), 'status');
}

// #1437 — phase.list-plans: list plan files for a given phase number.
// Returns the full scan result from scanPhasePlans so callers can read plan
// paths without re-discovering the phase directory themselves.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module
import planScanMod = require('./plan-scan.cjs');
const { scanPhasePlans, isCanonicalPlanFile, scheduledPlanFiles } = planScanMod;

function cmdPhaseListPlans(ctx: ProjectContext, phaseNum: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdPhaseListPlans');
  const cwd = ctx.projectRoot;
  if (!phaseNum) {
    error('phase number required for phase list-plans');
  }

  const phaseInfo = findPhaseInternal(ctx, phaseNum!, undefined, phaseDirectoryOptions(ctx));
  if (!phaseInfo) {
    output({ phase: phaseNum, plan_count: 0, has_plans: false, plans: [], phase_dir: null }, raw);
    return;
  }

  const phaseDir = path.join(cwd, (phaseInfo as unknown as Record<string, unknown>)['directory'] as string);
  const scan = scanPhasePlans(phaseDir);
  const phaseRel = (phaseInfo as unknown as Record<string, unknown>)['directory'] as string;

  // Build absolute-usable relative paths for each plan file.
  const plans = scan.planFiles.map((f: string) => toPosixPath(path.join(phaseRel, f)));

  output({
    phase: phaseNum,
    phase_dir: phaseRel,
    plan_count: scan.planCount,
    has_plans: scan.planCount > 0,
    plans,
  }, raw);
}

export = {
  cmdPhasesList,
  cmdPhaseNextDecimal,
  cmdFindPhase,
  cmdPhasePlanIndex,
  readPlanIndex,
  resolvePlanAgentHint,
  listPhaseAgentHints,
  listAllPhaseAgentHints,
  resolvePlanAgentHintAcrossPhases,
  resolvePlanExecutorRuntime,
  cmdPhaseAdd,
  cmdPhaseAddBatch,
  refusePhaseAddBatchId,
  cmdPhaseMvpMode,
  cmdPhaseTddApplicable,
  cmdPhaseInsert,
  cmdPhaseRemove,
  cmdPhaseComplete,
  analyzeRequirementsLine,
  formatRequirementsLineWarning,
  REQ_LINE_WARNING_CODE,
  cmdPhaseUatPassed,
  cmdPhaseListPlans,
  computeDependencyLevels,
  buildShortFormToId,
  normalizeDependencyToken,
  // #5823: `planning inspect` resolves depends_on edges for its additive
  // halted/blocked_by fields through this same resolver, so the two readers
  // cannot disagree about which token names which plan.
  resolveDependencyId,
  // Test seam (#4304): the bracket renumber mapping is a disk and ROADMAP
  // bijection whose order must keep every rename destination free; exposed
  // so a property test can drive it over generated identity sets.
  _computeBracketRenumberMapping: computeBracketRenumberMapping,
  // Test seam (#4304): the qualified-reference rewriter the ROADMAP rewrite
  // applies once per mapping entry, so the same property can rewrite a line
  // in mapping order.
  _replaceQualifiedBracketReference: replaceQualifiedBracketReference,
};
