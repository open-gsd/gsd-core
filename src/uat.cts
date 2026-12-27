/**
 * UAT Audit — Cross-phase UAT/VERIFICATION scanner
 *
 * Reads all *-UAT.md and *-VERIFICATION.md files across all phases.
 * Extracts non-passing items. Returns structured JSON for workflow consumption.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/uat.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { output, error, captureStdoutMaybeSync, resolveAtFileOutput, ERROR_REASON, formatDiagnosticToken } = io;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import markdownSectionizer = require('./markdown-sectionizer.cjs');
const { collectSection, replaceSection, tokenizeHeadings, stripFencedCode, scanFencedBlocks } = markdownSectionizer;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import markdownTable = require('./markdown-table.cjs');
const { splitTableRow, isDelimiterRow } = markdownTable;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtils = require('./core-utils.cjs');
const { toPosixPath, normalizeLineEndings } = coreUtils;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, planningRoot } = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatter = require('./frontmatter.cjs');
const { extractFrontmatter, spliceFrontmatter, frontmatterListEntries, flattenObjectListItem, isFrontmatterWriteRefusal } = frontmatter;
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6390 CJS interop import of the bounded file reader, as in the sibling imports
import capabilityLedger = require('./capability-ledger.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdMod = require('./phase-id.cjs');
const { PHASE_NUMBER_TOKEN_SOURCE, scopeToPhase } = phaseIdMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLocator = require('./phase-locator.cjs');
const { listMilestonePhaseDirs, listMilestoneSymlinkedPhaseDirs, getAllArchivedPhaseDirs, assertActiveScopeInside, warnLinkedOutside, warnLinkedEntries, listFolder } = phaseLocator;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import auditMod = require('./audit.cjs');
const { isAuditItemAcknowledged, deriveUatGapSnapshotValue, deriveArtifactStatus } = auditMod;
// #5118: the verification-status owner's report reader and closed enum.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');
const { reportStatusOf, isReportContained, VERIFICATION_STATUS } = verificationMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import pristineBaseline = require('./pristine-baseline.cjs');
const { gitExec } = pristineBaseline;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6390: the predicate's `export =` module owns the deferred-reason prefix and matcher
import uatPredicateMod = require('./uat-predicate.cjs');
const { DEFERRED_REASON_PREFIX, DEFERRED_REASON_RE, readUatForGate } = uatPredicateMod;
import { platformWriteSync } from './shell-command-projection.cjs';
import { realClock, type Clock } from './clock.cjs';
import { CLI_SURFACE } from './cli-surface.cjs';
import { sanitizeForDisplay, tryWithinRoot, PathAcceptance } from './security.cjs';
import { requirePlanningArtifactPath, requireProjectContext, type ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-loader.cjs is an export= CommonJS module
import configLoader = require('./config-loader.cjs');
const { loadConfig } = configLoader;

// ─── Types ────────────────────────────────────────────────────────────────────

type UatResult = string;
type UatCategory = 'server_blocked' | 'device_needed' | 'build_needed' | 'third_party' | 'blocked' | 'skipped_unresolved' | 'pending' | 'human_uat' | 'unknown' | 'deferred' | 'issue';

interface UatItem {
  test?: number;
  name: string;
  expected?: string;
  result: UatResult;
  category: UatCategory;
  reason?: string;
  blocked_by?: string;
}

interface UatFileResult {
  phase: string;
  phase_dir: string;
  file: string;
  file_path: string;
  type: 'uat' | 'verification' | 'deferred';
  status: string;
  /**
   * Milestone version whose archive this phase dir was read from
   * (`.planning/milestones/<version>-phases/`), or undefined for a phase still
   * in the active `.planning/phases/` tree. Lets a consumer label provenance
   * instead of presenting archived and in-flight work identically.
   */
  archived_milestone?: string;
  items: UatItem[];
  /**
   * True when this file contained `### N.` test blocks that yielded ZERO
   * items (#3707) — a genuine parse gap (a row missing its `result:` field
   * entirely, or otherwise unrecognised) rather than a file whose every row
   * legitimately passed, or a Gaps-only file with nothing outstanding.
   * Derived from `parseUatItemsWithStats`'s `headingsSeen` counter, NOT from
   * frontmatter `status:` — see that function's doc comment. Distinguishes
   * "nothing to see here" from "something here could not be read" so a file
   * whose test blocks could not be parsed is still surfaced instead of
   * silently vanishing.
   */
  parse_gap?: boolean;
  /**
   * Count of `### N.` test blocks in this file that yielded ZERO items
   * (`headingsSeen` from `parseUatItemsWithStats`) — set alongside `parse_gap`
   * so a MIXED file (some parseable rows, some not) quantifies how many rows
   * are unaccounted for instead of the boolean flag alone. Present only when
   * `parse_gap` is true.
   */
  unparsed_blocks?: number;
}

interface CurrentTest {
  complete: boolean;
  number?: number;
  name?: string;
  expected?: string;
}

// ─── cmdAuditUat ─────────────────────────────────────────────────────────────

/**
 * Select the UAT documents belonging to ONE phase directory.
 *
 * Extracted (#2790) so `cmdAuditUat` and the read-only `planning.inspect` query
 * cannot drift on which files count as this phase's UAT. `scopeToPhase` has no
 * unfiltered fallback on purpose: a phase whose own UAT file is genuinely absent
 * scopes to empty and contributes nothing, rather than picking up a stray
 * cross-phase file (#3511).
 */
function selectPhaseUatFiles(files: string[], phaseDirName: string): string[] {
  return scopeToPhase(files.filter((f) => f.includes('-UAT') && f.endsWith('.md')), phaseDirName);
}

/**
 * The ONE read boundary for every document `cmdAuditUat` scans off disk
 * (#3707-CR follow-up MAJOR). Wraps `fs.readFileSync` +
 * `normalizeLineEndings` in a single seam so a lone-CR-separated
 * `*-UAT.md`, `*-VERIFICATION.md`, or `deferred-items.md` is normalized BY
 * CONSTRUCTION before it reaches ANY downstream parser — current
 * (`parseUatItemsWithStats`, `parseVerificationItems`, `parseDeferredItems`)
 * or future. Fixing this per-parser was the original (#3707-CR) MEDIUM fix's
 * mistake: two of the four ingresses in this function were normalized by
 * editing their own parsers directly, and the other two (VERIFICATION,
 * deferred-items.md) were missed precisely because nothing forced a new call
 * site to remember the step. Routing every read through this function
 * removes that failure mode: a parser added later needs no line-ending logic
 * of its own, because the text it receives is already normalized.
 */
function readNormalizedDocument(filePath: string): string {
  return normalizeLineEndings(fs.readFileSync(filePath, 'utf-8'));
}

function cmdAuditUat(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdAuditUat');
  assertActiveScopeInside(ctx);
  const cwd = ctx.projectRoot;
  const phasesDir = path.join(planningDir(ctx), 'phases');
  // Throws for a phases/ that exists and cannot be listed; the milestone listing below answers "none" for one (#7419).
  listFolder(phasesDir);
  const hasActivePhases = fs.existsSync(phasesDir);

  // #2766: on milestone completion `milestone.cts` MOVES each phase dir into
  // `.planning/milestones/<version>-phases/` (archive-by-default since #1871),
  // leaving `.planning/phases/` empty or absent. Scanning only the active tree
  // meant a partly-archived project silently omitted the archived phases, and a
  // fully-archived one hard-errored with "No phases directory found" —
  // indistinguishable from a broken install. Outstanding UAT items do not stop
  // mattering when a milestone closes: a deferred human-UAT scenario or a
  // `skipped` live-stack test is exactly what gets archived still-open.
  //
  // Reuses the canonical `getAllArchivedPhaseDirs` seam (phase-locator.cts), which
  // `findPhaseInternal` already uses for this same fallback, so the archive
  // layout convention stays owned by one module.
  // #3804: the guard AND the scan use the cross-workstream enumeration —
  // a project whose only phases live in workstream milestone trees is a
  // fully-populated audit, not a broken install.
  const archivedDirs = getAllArchivedPhaseDirs(ctx);
  // The listing below leaves linked phase folders out; name the ones in this milestone (#7419).
  const linkedPhases = new Set(listMilestoneSymlinkedPhaseDirs(phasesDir, { ctx }).value);
  warnLinkedEntries(ctx, phasesDir, (name) => linkedPhases.has(name), true);
  if (!hasActivePhases && archivedDirs.length === 0) {
    error('No phases directory found in planning directory');
  }

  const results: UatFileResult[] = [];
  let acknowledgedFiles = 0;
  // #6231: every UAT / VERIFICATION / deferred-items document the scan actually
  // READ, whether or not it yielded an item. `results` only holds files with
  // something to report, so `total_files` is 0 both for a tree of clean files
  // and for a tree the scan never reached; this counter tells them apart.
  // A file that is read and then skipped as acknowledged still counts (it was
  // examined); a file refused by the containment check is neither read nor counted.
  let filesScanned = 0;

  // Active dirs are milestone-filtered; archived dirs deliberately are NOT.
  // listMilestonePhaseDirs derives the CURRENT milestone's phase directories
  // (window + sentinel filtered) from ROADMAP.md, and archived phases belong
  // to past milestones by definition — so applying it to them discards every
  // one and silently reinstates the bug.
  const scanTargets: { dir: string; phaseDir: string; milestone?: string }[] = [];

  if (hasActivePhases) {
    // #3185 (ADR-3180 Decision 1): routed through the canonical owner
    // instead of a hand-rolled readdirSync + isDirInMilestone filter, which
    // also never excluded sentinels, unlike the owner.
    const dirs = listMilestonePhaseDirs(phasesDir, { ctx: ctx }).value;
    for (const dir of dirs) {
      scanTargets.push({ dir, phaseDir: path.join(phasesDir, dir) });
    }
  }

  for (const archived of archivedDirs) {
    scanTargets.push({
      dir: archived.name,
      phaseDir: archived.fullPath,
      milestone: archived.milestone,
    });
  }

  for (const { dir, phaseDir, milestone } of scanTargets) {
    const phaseMatch = dir.match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})`, 'i'));
    const phaseNum = phaseMatch ? phaseMatch[1] : dir;
    const files = listFolder(phaseDir).map((entry) => entry.name);

    // Process UAT files — scoped to THIS phase's own token (#3511) via
    // scopeToPhase, so a stray, cross-phase, or ad-hoc file cannot be reported
    // under this phase's audit-uat entry. A phase whose own UAT file is
    // genuinely absent scopes to empty and contributes nothing — correct, and
    // the reason scopeToPhase has no unfiltered fallback.
    for (const file of selectPhaseUatFiles(files, dir)) {
      const uatFilePath = path.join(phaseDir, file);
      // #5118 security review (SEC-1): containment BEFORE the read, exactly as
      // for the VERIFICATION loop below — a `*-UAT.md` / `*-HUMAN-UAT.md`
      // symlinked outside the phase directory is treated as absent, so the
      // `### N. <name>` and `expected:` text it points at never reaches the
      // audit output.
      if (!isReportContained(phaseDir, uatFilePath)) {
        warnLinkedOutside(ctx, uatFilePath);
        continue;
      }
      filesScanned++;
      const content = readNormalizedDocument(uatFilePath);
      const { items, headingsSeen } = parseUatItemsWithStats(content);
      const uatFm = extractFrontmatter(content, uatFilePath) as Record<string, unknown>;
      const status = deriveArtifactStatus(uatFm);
      // #3805: honour the audit_acknowledged marker with the SAME snapshot
      // key audit.cts's scanUatGaps uses ('gap_snapshot', derived value
      // composed by the shared derivation) — one acknowledgement means the
      // same thing to both commands.
      if (isAuditItemAcknowledged(uatFm, { snapshotKey: 'gap_snapshot', currentValue: deriveUatGapSnapshotValue(status, content) })) {
        acknowledgedFiles++;
        continue;
      }
      // `parse_gap` means the file contained `### N.` test blocks that
      // yielded no items — NOT merely "zero items and not complete" (#3707
      // MAJOR: that broader signal false-positived on an all-pass file and on
      // a Gaps-only file with everything resolved). A file whose blocks all
      // passed, or that has no test blocks at all, never sets `headingsSeen`,
      // so it never sets the flag regardless of status.
      //
      // `status` deliberately does NOT gate this (#3078 security review). A
      // terminal `status: complete` is an ASSERTION BY THE AUTHOR that the
      // work is finished — and an assertion is exactly the thing that must
      // not be allowed to switch off the detector that would contradict it.
      // The earlier `status !== 'complete'` guard did precisely that: a file
      // could declare itself complete and thereby suppress the report of the
      // rows this tool could not read, which is a self-declared kill switch
      // over the very detector this issue built. The distinction that
      // actually matters is not "is it complete" but "is there anything the
      // tool failed to parse":
      //   - complete + `headingsSeen === 0` — nothing unread, so nothing to
      //     contradict the claim. Still omitted entirely, exactly as before;
      //     that is the whole point of a terminal status and must not
      //     regress. (Same for a file whose blocks all parsed and passed.)
      //   - complete + `headingsSeen > 0` — the author's claim of
      //     completeness CANNOT BE VERIFIED against rows the parser could not
      //     read, so the file is surfaced with `parse_gap` and the
      //     `unparsed_blocks` count. The audit reports what it could not see
      //     rather than trusting the frontmatter over the file body.
      //
      // This check is deliberately UNCONDITIONAL on `items.length` (#3707
      // follow-up BLOCKER): a MIXED file — some parseable rows plus some
      // unparseable blocks — must report BOTH the real items AND the parse
      // gap, quantified via `unparsed_blocks`. The previous `else if` only
      // ever flagged a file with ZERO items, silently discarding
      // `headingsSeen` (and every unparseable row it counted) the instant any
      // single item existed anywhere in the file, including via the Gaps
      // union.
      if (items.length > 0 || headingsSeen > 0) {
        const entry: UatFileResult = {
          phase: phaseNum,
          phase_dir: dir,
          file,
          file_path: toPosixPath(path.relative(cwd, path.join(phaseDir, file))),
          type: 'uat',
          status,
          archived_milestone: milestone,
          items,
        };
        if (headingsSeen > 0) {
          entry.parse_gap = true;
          entry.unparsed_blocks = headingsSeen;
        }
        results.push(entry);
      }
    }

    // Process VERIFICATION files — scoped to THIS phase's own token (#3511)
    // for the same reason as the UAT loop above.
    for (const file of scopeToPhase(files.filter(f => f.includes('-VERIFICATION') && f.endsWith('.md')), dir)) {
      const verificationFilePath = path.join(phaseDir, file);
      // #5118 security review (S1): containment BEFORE the read — an escaping
      // report reads `missing` and never reaches `reportStatusOf`'s message.
      if (!isReportContained(phaseDir, verificationFilePath)) {
        warnLinkedOutside(ctx, verificationFilePath);
        continue;
      }
      filesScanned++;
      const content = readNormalizedDocument(verificationFilePath);
      const verFm = extractFrontmatter(content, verificationFilePath) as Record<string, unknown>;
      // #5118: the owner's report reader judges `status` (exact match, no case
      // folding); an out-of-set value throws VerificationStatusError.
      const status = reportStatusOf(verFm, verificationFilePath);
      // #3805: same marker, same 'status' snapshot key as scanVerificationGaps,
      // and the same ORDERING — the open-status gate runs FIRST (a marker on
      // a file that would never surface is not a suppressed item), then the
      // acknowledgement suppresses what the gate surfaced.
      if (status === VERIFICATION_STATUS.HUMAN_NEEDED || status === VERIFICATION_STATUS.GAPS_FOUND) {
        if (isAuditItemAcknowledged(verFm, { snapshotKey: 'status', currentValue: status })) {
          acknowledgedFiles++;
          continue;
        }
        const items = parseVerificationItems(content, status, verificationFilePath);
        if (items.length > 0) {
          results.push({
            phase: phaseNum,
            phase_dir: dir,
            file,
            file_path: toPosixPath(path.relative(cwd, path.join(phaseDir, file))),
            type: 'verification',
            status,
            archived_milestone: milestone,
            items,
          });
        }
      }
    }

    // Process deferred-items.md (#2287) — the SCOPE BOUNDARY convention
    // (agents/gsd-executor.md) has the executor log out-of-scope discoveries
    // to this file; nothing previously read it back. Surface every
    // UNRESOLVED entry (see parseDeferredItems for the resolved/unresolved
    // parsing rule) as a 'deferred'-typed result, keeping deferred-items.md
    // itself the single source of truth — no duplicate pending-todo entry
    // required.
    const deferredFile = 'deferred-items.md';
    // Asked of the disk, not of `files`: one that ignores case answers for `DEFERRED-ITEMS.md`.
    // An archived file stays inside its phase folder; an active one inside `.planning`, as in audit-open.
    const deferredPath = path.join(phaseDir, deferredFile);
    const deferredInside = fs.existsSync(deferredPath) && (milestone !== undefined
      ? isReportContained(phaseDir, deferredPath)
      : tryWithinRoot(deferredPath, planningRoot(ctx), PathAcceptance.AbsoluteInsideRoot) !== null);
    if (!deferredInside) warnLinkedOutside(ctx, deferredPath);
    if (deferredInside) {
      filesScanned++;
      const content = readNormalizedDocument(deferredPath);
      const items = parseDeferredItems(content);
      if (items.length > 0) {
        results.push({
          phase: phaseNum,
          phase_dir: dir,
          file: deferredFile,
          file_path: toPosixPath(path.relative(cwd, path.join(phaseDir, deferredFile))),
          type: 'deferred',
          status: 'unresolved',
          archived_milestone: milestone,
          items,
        });
      }
    }
  }

  // Compute summary
  const summary: {
    total_files: number;
    total_items: number;
    parse_gap_files: number;
    files_scanned: number;
    by_category: Record<string, number>;
    by_phase: Record<string, number>;
    current_milestone: { files: number; items: number };
    archived: { files: number; items: number; by_milestone: Record<string, number> };
  } = {
    total_files: results.length,
    total_items: results.reduce((sum, r) => sum + r.items.length, 0),
    // #3707 blocker 2: a distinct counter so a file whose test blocks
    // yielded no items (structurally unparseable, not "all clear") stays
    // visible even though it contributes zero to total_items. Consumers
    // (audit-uat.md, progress.md) must gate their all-clear / debt checks on
    // BOTH total_items === 0 AND parse_gap_files === 0.
    //
    // Counts EVERY entry with `parse_gap: true`, archived or not — same as
    // `total_items`, which has no archived split. An outstanding item does
    // not stop mattering because its phase was archived on milestone close
    // (#2766): a deferred human-UAT scenario or a `skipped` live-stack test
    // is exactly what gets archived still-open, so a parse gap on that same
    // file is still an unread outstanding row, not closed history. Splitting
    // this counter by `archived_milestone` (tried in this branch, reverted)
    // demoted an in-progress phase filed under an archived dir out of the
    // gate, and buried an archived outstanding row's parse failure relative
    // to the identical row when it happened to parse — the exact bug class
    // this issue exists to fix.
    parse_gap_files: results.filter((r) => r.parse_gap).length,
    // #6231: additive. `0` means the scan read no UAT / VERIFICATION /
    // deferred-items file at all, so an empty `results` is "nothing examined",
    // not "nothing wrong"; a positive count with no items is a genuinely clean
    // scan. Consumers (audit-uat.md, audit-fix.md) gate their all-clear on it.
    files_scanned: filesScanned,
    by_category: {},
    by_phase: {},
    // #3783: additive segmentation so a consumer reads one field instead of
    // re-deriving the `archived_milestone` filter itself. Deliberately does
    // NOT touch total_items/parse_gap_files — see the parse_gap_files
    // comment above for why splitting THAT counter by archive status was
    // tried and reverted; this is a purely additive pair of new keys.
    current_milestone: { files: 0, items: 0 },
    archived: { files: 0, items: 0, by_milestone: {} },
  };

  for (const r of results) {
    const resultItemCount = r.items.length;
    if (r.archived_milestone) {
      summary.archived.files++;
      summary.archived.items += resultItemCount;
      summary.archived.by_milestone[r.archived_milestone] =
        (summary.archived.by_milestone[r.archived_milestone] || 0) + resultItemCount;
    } else {
      summary.current_milestone.files++;
      summary.current_milestone.items += resultItemCount;
    }
    // Deliberate (#3707 follow-up MINOR): this seeds a `by_phase` key at 0
    // even for a parse-gap-only phase whose `items` is empty — do NOT "tidy"
    // this away as dead code. The 0-valued key is itself the cue that this
    // phase was scanned and produced no COUNTABLE items, distinguishing it
    // from a phase absent from `by_phase` entirely (never scanned / no UAT
    // file at all). A phase with a real outstanding item overwrites it below.
    if (!summary.by_phase[r.phase]) summary.by_phase[r.phase] = 0;
    for (const item of r.items) {
      summary.by_phase[r.phase]++;
      const cat = item.category || 'unknown';
      summary.by_category[cat] = (summary.by_category[cat] || 0) + 1;
    }
  }

  // #3805: acknowledged files surface as a COUNT (audit-open's honesty
  // model: the marker fired, the items are suppressed, both facts visible).
  output({ results, summary, acknowledged_files: acknowledgedFiles }, raw, undefined);
}

// ─── cmdRenderCheckpoint ──────────────────────────────────────────────────────

function cmdRenderCheckpoint(ctx: ProjectContext, options: { file?: string } = {}, raw: boolean): void {
  const filePath = options.file;
  if (!filePath) {
    error('UAT file required: use uat render-checkpoint --file <path>');
    return;
  }

  const { resolved: resolvedPath, display } = requirePlanningArtifactPath(ctx, filePath, 'UAT file', PathAcceptance.AbsoluteInsideRoot);
  if (!fs.existsSync(resolvedPath)) {
    error(`UAT file not found: ${filePath}`);
  }

  const content = fs.readFileSync(resolvedPath, 'utf-8');
  const currentTest = parseCurrentTest(content);

  if (currentTest.complete) {
    error('UAT session is already complete; no pending checkpoint to render');
  }

  const config = loadConfig(ctx);
  const responseLanguage = typeof config.response_language === 'string' ? config.response_language : undefined;
  const checkpoint = buildCheckpoint(currentTest as Required<Omit<CurrentTest, 'complete'>> & { complete: false }, responseLanguage);
  output({
    file_path: toPosixPath(display),
    test_number: currentTest.number,
    test_name: currentTest.name,
    checkpoint,
  }, raw, checkpoint);
}

// ─── completeUatSession ─────────────────────────────────────────────────────
// #5105 R1: the ONE owner for "does completing this UAT session change
// anything material". Pure core; the CLI handler below writes/commits only
// when `changed` is true (ADR-5057 §3, #4981 UAT self-stale offender C1/C2).
//
// #5105 review S7/S8: section edits go through the shared markdown-sectionizer
// primitives (`collectSection`/`replaceSection`) rather than a hand-rolled `^## `
// scanner — a `## ` occurrence inside a fenced code block must not end the
// section, and `tokenizeHeadings` (which both are built on) is fence-aware.
// Frontmatter reads/writes are scoped to the `---`…`---` block only, never a
// whole-document regex — a body line that happens to start with `status:` or
// `updated:` must never be touched. `status` goes through
// `extractFrontmatter`/`spliceFrontmatter` (safe: `complete`/`partial` never
// contain a `:`); `updated` does NOT (see `setFrontmatterUpdated`'s doc
// comment for why an ISO-8601 timestamp can't round-trip through the same
// re-serializer without picking up a spurious quoting change).

/**
 * Replace the `## Current Test` section body with `[testing complete]`,
 * leaving every other line of the document untouched. Mirrors the section
 * boundary convention `parseCurrentTest` reads (a level-2 `## Current Test`
 * heading; the section body runs to the next `## ` heading or EOF) via the
 * shared `textSection`, which is fence-aware (a `## `-looking line
 * inside a fenced code block is not a heading and cannot end the section) and
 * reads an indented `# ` line of the shown `expected: |` as text.
 *
 * A document missing the heading altogether is returned unchanged (bounded
 * no-op) — that is a
 * malformed-input case `completeUatSession`'s caller already never produces,
 * and this function fails soft rather than throwing so the pure core stays
 * total.
 */
function setCurrentTestComplete(content: string): string {
  // `'\n[testing complete]'` (no trailing newline) mirrors the trimmed shape
  // `collectSection` itself produces for an ALREADY-canonical section body —
  // required for idempotence: when the section already reads exactly this,
  // the `section.body === body` no-op guard below must fire, or
  // every already-complete document would gain a spurious extra blank line on
  // each pass (a real, if invisible-looking, material byte change). The line
  // break is the document's own (its first line's terminator), so a CRLF
  // document's already-canonical section is recognized as unchanged and a
  // rewritten one never gains a bare-LF line.
  const eol = /^[^\n]*\r\n/.test(content) ? '\r\n' : '\n';
  const section = textSection(content, CURRENT_TEST_HEADING);
  const body = `${eol}[testing complete]`;
  if (!section || section.body === body) return content;
  // An empty section with the next heading right below it has no line break to leave between the two.
  const joined = section.bodyEnd < content.length && !/[\r\n]/.test(content[section.bodyEnd]);
  return replaceSection(content, section, joined ? body + eol : body);
}

/**
 * Set the frontmatter `status:` value, preserving every other key's raw text
 * verbatim (`spliceFrontmatter`'s per-key fidelity) — scoped strictly to the
 * `---`…`---` block, so a body line that happens to start with `status:` is
 * never touched (#5105 review S8). `status` values here (`complete`/`partial`)
 * never contain a `:`, so `reconstructFrontmatter`'s double-quoting rule for
 * colon-bearing scalars never fires — see `withFrontmatterUpdated`'s doc
 * comment for why `updated:` (an ISO-8601 timestamp, which ALWAYS contains a
 * `:`) is deliberately NOT routed through this same round-trip.
 *
 * Throws `spliceFrontmatter`'s write refusal (`isFrontmatterWriteRefusal`)
 * when the frontmatter block is not parseable YAML — a block like
 * `status:complete` (no space) is never "repaired" by regeneration;
 * `cmdUatCompleteSession` surfaces the refusal and writes/commits nothing.
 */
function setFrontmatterStatus(content: string, status: 'complete' | 'partial'): string {
  const fm = extractFrontmatter(content);
  return spliceFrontmatter(content, { ...fm, status });
}

/**
 * The `---`…`---` frontmatter block's `[start, end)` character bounds in
 * `content`, and where its closing fence line starts — located by
 * `locateFrontmatterFence`, the one fence owner `spliceFrontmatter` and every
 * reader use — or `null` if there is none.
 */
function frontmatterBlockBounds(content: string): { start: number; end: number; closingStart: number } | null {
  // A leading BOM (#2977) is not content before the fence — it sits before
  // `start`, carried through unchanged.
  const fence = locateFrontmatterFence(content);
  return fence?.closed ? { start: fence.bom.length, end: fence.closingFenceEnd, closingStart: fence.closingStart } : null;
}

/**
 * `line` inserted into `block` (the bounds' slice) as a new last line, just
 * before its closing fence line — whatever that line is (`---`, `--- `, the
 * lenient `----`) — with the line ending of the line before it.
 */
function insertBeforeClosingFence(block: string, bounds: { start: number; closingStart: number }, line: string): string {
  const closingOffset = bounds.closingStart - bounds.start;
  const eol = block[closingOffset - 2] === '\r' ? '\r\n' : '\n';
  return `${block.slice(0, closingOffset)}${line}${eol}${block.slice(closingOffset)}`;
}

/**
 * Write the frontmatter `updated:` line, SCOPED to the matched
 * `---`…`---` block only (#5105 review S8) — deliberately NOT routed through
 * `extractFrontmatter`/`spliceFrontmatter`'s generic re-serializer the way
 * `setFrontmatterStatus` is: `reconstructFrontmatter` double-quotes any
 * scalar containing a `:`, and an ISO-8601 timestamp always contains one —
 * round-tripping `updated` through it would silently reformat every
 * `updated:`/`started:`-shaped timestamp the first material change touches,
 * from `updated: 2026-01-01T00:00:00Z` to `updated: "2026-01-01T00:00:00Z"`,
 * breaking every OTHER reader in the ecosystem that pattern-matches the
 * historically-unquoted form. A key-line replace confined to the matched
 * frontmatter block gets the same "body text is never touched" guarantee
 * without that regression.
 *
 * Returns the whole document with `updated:` set to `value` — appending the
 * key just before the closing `---` (with the block's own line ending) when
 * the block exists but the key does not (S8: "a frontmatter lacking
 * `updated:` gains one when changed"), or returning `content` unchanged when
 * there is no frontmatter block at all (never manufacturing one here).
 */
function setFrontmatterUpdated(content: string, value: string): string {
  const bounds = frontmatterBlockBounds(content);
  if (!bounds) return content;
  const block = content.slice(bounds.start, bounds.end);
  const keyLineRe = /^updated:.*$/m;
  const line = `updated: ${value}`;
  // A function replacer: the line is inserted literally, never read as a `$&`/`$'`/`` $` ``
  // replacement pattern.
  const newBlock = keyLineRe.test(block)
    ? block.replace(keyLineRe, () => line)
    : insertBeforeClosingFence(block, bounds, line);
  return content.slice(0, bounds.start) + newBlock + content.slice(bounds.end);
}

/**
 * The MATERIAL projection of a document for #5105 R1's comparison: every byte
 * except the frontmatter `updated:` line (deny-by-default — everything else
 * counts). The whole line, terminator included, is dropped, so a document
 * LACKING an `updated:` line projects the same as one carrying any `updated:`
 * value — presence is not material either, and "differs only in `updated`"
 * holds when one side has no such line. A document with no frontmatter block,
 * or frontmatter with no `updated` key, is returned unchanged.
 */
function stripUpdatedForCompare(content: string): string {
  const bounds = frontmatterBlockBounds(content);
  if (!bounds) return content;
  const block = content.slice(bounds.start, bounds.end);
  // The block always ends with `<eol>---`, so an `updated:` line always has
  // its own terminator to drop with it.
  const newBlock = block.replace(/^updated:.*\r?\n/m, '');
  return content.slice(0, bounds.start) + newBlock + content.slice(bounds.end);
}

interface CompleteUatSessionResult {
  changed: boolean;
  content: string;
  status: 'complete' | 'partial';
  /**
   * #5105 review finding 2, M1-restricted: set when the candidate matched the
   * committed `baseline` materially AND the LIVE `content` differed from the
   * candidate in something OTHER than the frontmatter `updated:` value (a
   * re-opened session that left stray, already-committed-equivalent state on
   * disk — e.g. `status: testing` plus a pending `## Current Test` with no
   * row changes). `content` is the byte-exact restored form — the caller
   * writes it WITHOUT committing, so the file ends up matching
   * HEAD rather than staying needlessly dirty.
   */
  restored?: boolean;
}

type HeadingPredicate = (h: { text: string; level: number }) => boolean;
const TESTS_HEADING: HeadingPredicate = (h) => /^tests$/i.test(h.text) && h.level === 2;
const CURRENT_TEST_HEADING: HeadingPredicate = (h) => /^current\s+test$/i.test(h.text) && h.level === 2;

/**
 * #6390: `content` with the `#`s overwritten of every indented heading-shaped line that is text (same length, so
 * offsets hold): a line of a `|`/`>` block value (an `expected: |` text may read `  ## Gaps`), and with `notes` an
 * indented level-1 `# ` line anywhere. As in YAML, a block's text is indented at least as far as its first line (or
 * its indentation indicator); a line indented less ends the block, and so does one at column 0.
 */
function maskHeadingText(content: string, notes = false): string {
  let block = 0; // the current block's indentation; 0 outside a block, Infinity until its first line
  return content.split('\n').map((raw) => {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') return raw;
    const indent = line.search(/\S/);
    if (indent === 0) block = ANY_KEY_SCALAR_HEADER_LINE_RE.test(line) ? Number(/^[^:]*:[ \t]*[|>][+-]?(\d)/.exec(line)?.[1] ?? Infinity) : 0;
    else if (block === Infinity) block = indent;
    else if (indent < block) block = 0;
    const hashes = /^ {1,3}(#{1,6})(?=[ \t]|$)/.exec(line)?.[1];
    const isText = hashes !== undefined && (block > 0 || (notes && hashes === '#'));
    return isText ? raw.replace(hashes, 'x'.repeat(hashes.length)) : raw;
  }).join('\n');
}

/** #6390: where the section starts: the first such heading that is no line of a block value. */
function sectionStart(content: string, heading: HeadingPredicate): { offset: number } | undefined {
  return tokenizeHeadings(maskHeadingText(content)).find(heading);
}

/** #6390: a level-2 section of entries (`## Gaps`, `## Deferred Follow-Ups`). It ends at the next heading, an indented one included. */
function entrySection(content: string, heading: HeadingPredicate): ReturnType<typeof collectSection> {
  const start = sectionStart(content, heading);
  return start ? collectSection(content, (h) => h.offset === start.offset, { levelBounded: true }) : null;
}

/**
 * #6390: a level-2 section whose text may hold indented `# ` lines: `## Tests`, `## Current Test`, `## Summary`. A
 * line of a block value does not end it. An indented level-1 `# ` line is a note in `## Tests` and `## Summary`; it
 * ends `## Current Test`, whose text `uat complete-session` replaces whole. The body is the document's own text.
 */
function textSection(content: string, heading: HeadingPredicate): ReturnType<typeof collectSection> {
  const start = sectionStart(content, heading);
  if (!start) return null;
  const view = maskHeadingText(content, heading !== CURRENT_TEST_HEADING);
  const found = collectSection(view, (h) => h.offset === start.offset, { levelBounded: true })!;
  return { ...found, body: content.slice(found.bodyStart, found.bodyEnd) };
}

/** #6390: the first `## Tests` section's parse `completeUatSession` decides on, shared with uat.record-result's check. */
function parseCompletionTests(content: string): ReturnType<typeof parseUatItemsWithStats> {
  const testsSection = textSection(content, TESTS_HEADING);
  return parseUatItemsWithStats(testsSection ? testsSection.body : '');
}

/**
 * #5105 R1 — pure core of `uat.complete-session`.
 *
 * Computes the resulting `status` using verify-work.md's `complete_session`
 * criterion (the workflow step this command replaces, pinned at
 * 518ccb0061:gsd-core/workflows/verify-work.md:522-545): `partial` when ANY
 * row is `result: [pending]` (including a genuine parse gap — a row missing
 * its `result:` line entirely counts the same as an explicit pending token),
 * `result: blocked`, or a `result: skipped` row with no `reason:` field;
 * `complete` otherwise. An `issue` row — resolved or not — is a DEFINITIVE
 * result and never blocks completion on its own ("All tests have a
 * definitive result (pass, issue, or skipped-with-reason)"); this is a
 * deliberately looser criterion than `uat-predicate.cjs`'s `evaluateUatPassed`
 * (the `phase uat-passed` gate), which does still block on an unresolved
 * issue. Sets `## Current Test` to `[testing complete]`.
 *
 * #5105 R1 redesign (grilling-pass DESIGN DEFECT): the prior contract compared
 * the candidate against the LIVE file, which never sees the UAT rows a
 * verify-work session writes to the file (with the Write tool, uncommitted)
 * DURING the session — `complete_session` is where those rows were meant to
 * be committed, so a live-vs-result compare could report `changed: false` and
 * never commit them. `baseline` is now an explicit second input — the file's
 * content at git HEAD (`null` when untracked/absent; the caller resolves it,
 * this core stays pure) — and the comparison is candidate-vs-baseline, not
 * candidate-vs-live: `changed` means "does the candidate MATERIALLY differ
 * from what is already committed", where MATERIAL excludes only the
 * frontmatter `updated:` line — its value and its presence
 * (`stripUpdatedForCompare`, deny-by-default,
 * #5105 R1 "F10"). No material change → `{ changed: false, content }` returns
 * the ORIGINAL `content` UNTOUCHED (not the candidate) — even a live document
 * that differs from baseline ONLY in `updated:` is never written, and the
 * caller performs zero writes and zero commits (the stated #5105 R1 decision:
 * a live UAT that differs from the committed baseline ONLY in the frontmatter
 * `updated:` value is never written). A material change → this function ALSO
 * stamps `updated` from `clock()` on the candidate; the caller writes + commits.
 *
 * #5105 review finding 2 / M1: when the candidate is NOT materially changed
 * from `baseline`, but the LIVE `content` differs from that candidate in
 * something OTHER than `updated:` (e.g. a re-opened session left
 * `status: testing` plus a pending `## Current Test` with no row changes),
 * the byte-exact `baseline` form is restored (`restored: true`) — `content`
 * IS `baseline` itself: `changed === false` means candidate and baseline differ
 * at most in the `updated:` line, so the exact committed bytes (whatever the
 * `updated:` line's spacing, position, or absence) are the restore target and
 * no splice is performed. This restore path is DENIED (no write, `content`
 * is the untouched live bytes, no `restored` flag) when live differs from the
 * candidate ONLY in `updated:` — that case is covered by the decision above.
 */
function completeUatSession(
  content: string,
  options: { clock?: () => Date; baseline?: string | null } = {},
): CompleteUatSessionResult {
  const clock = options.clock || (() => new Date());
  const baseline = options.baseline ?? null;
  // Scoped to the `## Tests` section body ONLY — the `## Current Test`
  // section can itself contain a `### N. Name` heading with no `result:`
  // line (a still-pending test's own description), which would otherwise be
  // mis-parsed as a 'missing' (blocking) item and poison the status
  // computation for a session that is, in fact, fully complete. Reuses the
  // module's own row parser (`parseUatItemsWithStats`) rather than
  // `uat-predicate.cjs`'s independent one — `uat-predicate.cjs` encodes a
  // DIFFERENT (stricter) passing criterion for a different gate, so re-using
  // its parser without its criterion would still be re-deriving.
  const { items, headingsSeen, rows } = parseCompletionTests(content);
  const hasBlockingRow = items.some((item) => {
    const result = item.result.toLowerCase();
    if (result === 'pending' || result === 'blocked') return true;
    if (result === 'skipped') return !item.reason;
    return false;
  });
  const status: 'complete' | 'partial' = (headingsSeen > 0 || hasBlockingRow) ? 'partial' : 'complete';

  // Rows below a `## Tests` heading that reads as block text are not counted, and a result that only the Current Test
  // body holds would be deleted with it: refuse both.
  if (!sectionStart(content, TESTS_HEADING) && tokenizeHeadings(content).some(TESTS_HEADING)) {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.WRITE_CHECK_FAILED,
      'the `## Tests` heading is indented under an empty or longer `|`/`>` value and reads as its text; remove the spaces before the heading first');
  }
  const kept = new Set(rows.map((r) => `${r.test} ${r.result}`));
  const lost = parseUatItemsWithStats(textSection(content, CURRENT_TEST_HEADING)?.body ?? '').rows.find((r) => !kept.has(`${r.test} ${r.result}`));
  if (lost) {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.WRITE_CHECK_FAILED,
      `the result of test ${lost.test} is in the \`## Current Test\` section, which this command replaces; put a \`## Tests\` heading at the start of a line above that row first`);
  }

  let candidate = setFrontmatterStatus(content, status);
  candidate = setCurrentTestComplete(candidate);

  const changed = stripUpdatedForCompare(candidate) !== stripUpdatedForCompare(baseline ?? '');
  if (!changed) {
    // #5105 review finding 2 / M1: a material match against `baseline` does
    // not mean `content` (the LIVE file) is already clean — a re-opened
    // session can leave `status: testing` plus a pending `## Current Test`
    // with no row changes, which normalizes to the SAME material candidate
    // but is not byte-identical to what is already committed. Restore the
    // byte-exact committed form ONLY when the live document differs from the
    // candidate in something OTHER than `updated:` — a live document that
    // differs from baseline/candidate ONLY in `updated:` must never be
    // written (the stated decision above), so that case falls through to the
    // untouched-`content` return below instead.
    if (baseline !== null && stripUpdatedForCompare(content) !== stripUpdatedForCompare(candidate)) {
      // `changed === false` means candidate and baseline differ at most in the `updated:` line,
      // so the byte-exact restore target is `baseline` itself — no splice needed.
      const restoredContent = baseline;
      if (restoredContent !== content) {
        return { changed: false, content: restoredContent, status, restored: true };
      }
    }
    return { changed: false, content, status };
  }

  const updatedIso = clock().toISOString();
  candidate = setFrontmatterUpdated(candidate, updatedIso);
  return { changed: true, content: candidate, status };
}

/**
 * Bounded, byte-exact read of `absPath` at git HEAD — the #5105 R1 `baseline`
 * input. Routes through `pristine-baseline.cts`'s shared `gitExec` (not the
 * trimming `execGit` shell projection, and not a second private
 * `execFileSync` wrapper — #5105 review finding 4): the comparison this
 * feeds is byte-sensitive (a trailing newline IS material), so the read must
 * not trim anything.
 *
 * The pathspec is git-native: `git show HEAD:./<basename>` run from the file's
 * own directory. A `./`-prefixed tree path is resolved by git relative to the
 * command's cwd (the form `verify.cts` uses via `rev-parse --show-prefix`), so
 * git — not JS — canonicalizes it: a symlinked `--cwd`, a project root in a
 * subdirectory of the repository, and Windows 8.3 / drive-case / forward-slash
 * toplevel shapes all resolve with no realpath or `path.relative` derivation,
 * and git itself contains the path inside the repository.
 *
 * Returns `null` on any failure (git absent, not a repository, unborn HEAD,
 * the path untracked/absent at HEAD) — never throws, matching the "no
 * baseline" posture every other git-history reader in this codebase uses.
 */
function readBaselineAtHead(absPath: string): string | null {
  try {
    return gitExec(path.dirname(absPath), ['show', `HEAD:./${path.basename(absPath)}`]);
  } catch {
    return null;
  }
}

/**
 * CLI command handler (#5105 R1): `uat.complete-session <uatPath> [--message <m>]`.
 * Deny-by-default no-op on an unchanged session — zero writes, zero commits
 * (closes C1 in the #5105 census); a live document differing from the
 * committed baseline ONLY in the frontmatter `updated:` value is one such
 * no-op and is never written. On a material change, writes the file and
 * commits through the existing `cmdCommit` internals (honoring `commit_docs`),
 * reading `cmdCommit`'s own result back via the shared `captureStdoutMaybeSync`
 * helper (#5105 review S9 — the ONE such helper, also used by gsd-tools.cjs)
 * instead of a hand-rolled `fs.writeSync` monkeypatch, so this command can
 * report the real `committed`/`reason` outcome rather than assuming success.
 * A third `changed:false, restored:true` outcome (M1) writes the file — a
 * byte-exact restore to the committed baseline — but never commits: this is
 * still a no-op from git's perspective (see `completeUatSession`'s own doc).
 */
function cmdUatCompleteSession(
  ctx: ProjectContext,
  uatPathArg: string | undefined,
  options: { message?: string } = {},
  raw: boolean,
): void {
  // ADR-4908 §3: the UAT path is a project-relative planning artifact; the commit below takes the same context.
  const cwd = ctx.projectRoot;
  if (!uatPathArg) {
    error('UAT file required: use uat.complete-session <uatPath>');
    return;
  }
  const resolvedPath = requirePlanningArtifactPath(ctx, uatPathArg, 'UAT file', PathAcceptance.AbsoluteInsideRoot).resolved;
  if (!fs.existsSync(resolvedPath)) {
    error(`UAT file not found: ${uatPathArg}`);
    return;
  }
  const content = fs.readFileSync(resolvedPath, 'utf-8');
  const relPath = toPosixPath(path.relative(cwd, resolvedPath));
  const baseline = readBaselineAtHead(resolvedPath);
  let result: CompleteUatSessionResult;
  try {
    result = completeUatSession(content, { baseline });
  } catch (err) {
    // An unparseable (or key-unreconcilable) frontmatter block: fail closed —
    // nothing is written and nothing is committed (`spliceFrontmatter` owns
    // the refusal decision; this surfaces it).
    if (err instanceof UatRecordRefusal) {
      error(`uat.complete-session: ${uatPathArg} — ${err.message}`, ERROR_REASON.UNKNOWN, { refusal: err.refusal });
      return;
    }
    if (!isFrontmatterWriteRefusal(err)) throw err;
    error(`uat.complete-session: ${uatPathArg} — ${err.message}`);
    return;
  }
  if (!result.changed) {
    // #5105 review finding 2: a `restored` result still writes (byte-exact
    // restore to HEAD's own committed form) but never commits — this is a
    // no-op from git's perspective, not a new change.
    if (result.restored) {
      fs.writeFileSync(resolvedPath, result.content);
    }
    output({ changed: false, status: result.status, ...(result.restored ? { restored: true } : {}) }, raw);
    return;
  }
  fs.writeFileSync(resolvedPath, result.content);
  const message = options.message || `test: complete UAT session (${relPath})`;
  output({ changed: true, status: result.status, ...commitUatFile(ctx, relPath, message) }, raw);
}

/**
 * Commit ONE already-written UAT file through the existing `cmdCommit`
 * internals (honoring `commit_docs`), reading `cmdCommit`'s own result back via
 * the shared `captureStdoutMaybeSync` helper instead of assuming success. Shared
 * by `uat.complete-session` and `uat.record-result --commit` (#6390), so the two
 * report a commit the same way.
 */
function commitUatFile(ctx: ProjectContext, relPath: string, message: string): { committed: boolean; reason?: string } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const commandsMod = require('./commands.cjs') as {
    cmdCommit(ctx: ProjectContext, message: string | undefined, files: string[] | undefined, raw: boolean, amend: boolean, noVerify: boolean): void;
    commitRefusal(ctx: ProjectContext, files: string[] | undefined, filesRemoved: string[] | undefined): { reason: string; message: string } | null;
    commitDocsPolicyFor(ctx: ProjectContext, config: Record<string, unknown>, files: string[] | undefined): { resolved: boolean };
  };
  // The UAT file is already written, so a commit the context refuses (not a git repository, or a file
  // outside the worktree) is reported in the envelope, never raised: the command's exit code answers
  // "was the file written", and `committed:false` + `reason` answers the commit. cmdCommit's own order
  // is kept: a commit_docs skip wins over a refusal, so the refusal is checked only when the policy would
  // commit; otherwise cmdCommit below reports the skip itself.
  const wouldCommit = commandsMod.commitDocsPolicyFor(ctx, loadConfig(ctx), [relPath]).resolved;
  const refusal = wouldCommit ? commandsMod.commitRefusal(ctx, [relPath], undefined) : null;
  if (refusal) {
    process.stderr.write(`${refusal.message}\n`);
    return { committed: false, reason: refusal.reason };
  }
  // `raw: false` — cmdCommit's `raw: true` shape emits only a bare hash/reason
  // STRING (its own `output(result, raw, hash || 'committed')` rawValue arm),
  // not the structured `{ committed, reason }` object this command needs to
  // read back; the full JSON envelope is captured here and never reaches the
  // real stdout (captureStdoutMaybeSync), so suppressing it via `raw` would
  // only destroy the information this command needs. cmdCommit is synchronous,
  // so the capture returns its text and this command finishes before it
  // returns (#6333): a synchronous in-process call can serve it.
  const captured = captureStdoutMaybeSync(() => {
    commandsMod.cmdCommit(ctx, message, [relPath], false, false, false);
  }) as string;

  try {
    // io.cjs's output() redirects a >50KB JSON payload to a tmpfile and emits
    // `@file:<path>` instead (never the case for a commit result in practice,
    // but resolved defensively rather than assumed) — via the shared
    // `resolveAtFileOutput` helper (#5105 review finding 7), the same one
    // gsd-tools.cjs uses for its own `@file:` resolution.
    const capturedJson = resolveAtFileOutput(captured);
    const commitResult = JSON.parse(capturedJson) as { committed?: unknown; reason?: unknown };
    const committed = commitResult.committed === true;
    if (!committed && typeof commitResult.reason === 'string') return { committed, reason: commitResult.reason };
    return { committed };
  } catch {
    return { committed: false, reason: 'commit_output_unparseable' };
  }
}

// ─── uat.record-result (#6390) ────────────────────────────────────────────────
//
// Writes ONE test's result, replacing the model's hand edit of `*-UAT.md` in
// verify-work's process_response. The verb owns the row's `result` line and its
// outcome lines (`reason`, `blocked_by`, `reported`, `severity`), the test's
// `## Gaps` / `## Deferred Follow-Ups` entry, `## Summary`, `## Current Test`,
// and the frontmatter `updated` / `status`. Every other byte is preserved.

const RECORD_RESULTS = ['pass', 'skipped', 'blocked', 'issue', 'pending'] as const;
/**
 * The verb's flags, from its one declaration in cli-surface.cts. A value flag takes `--flag value` or
 * `--flag=value` (the = form carries a value that starts with `--`).
 */
const { valueFlags: RECORD_VALUE_FLAGS = [], booleanFlags: RECORD_BOOLEAN_FLAGS = [] } = CLI_SURFACE['uat.record-result'];
type RecordResult = typeof RECORD_RESULTS[number];
/** verify-work.md, templates/UAT.md and docs/CLI-TOOLS.md list these; a test keeps the lists equal. */
const BLOCKED_BY_TAGS: readonly string[] = Object.freeze(['server', 'physical-device', 'release-build', 'third-party', 'prior-phase', 'other']);
const SEVERITIES: readonly string[] = Object.freeze(['blocker', 'major', 'minor', 'cosmetic']);
const ROW_OWNED_KEYS = new Set(['result', 'reason', 'blocked_by', 'reported', 'severity']);
const SUMMARY_KEYS = ['total', 'passed', 'issues', 'pending', 'skipped', 'blocked'] as const;
type UatSummaryCounts = Record<typeof SUMMARY_KEYS[number], number>;

/** Why `uat.record-result` refused; the `refusal` field of its `--json-errors` payload. */
const UAT_RECORD_REFUSAL = Object.freeze({
  INVALID_UAT_PATH: 'invalid_uat_path',
  UAT_FILE_NOT_FOUND: 'uat_file_not_found',
  INVALID_FLAGS: 'invalid_flags',
  INVALID_TEST_NUMBER: 'invalid_test_number',
  MISSING_TESTS_SECTION: 'missing_tests_section',
  UNKNOWN_TEST: 'unknown_test',
  DUPLICATE_TEST: 'duplicate_test',
  DUPLICATE_TESTS_SECTION: 'duplicate_tests_section',
  MALFORMED_ROW: 'malformed_row',
  NOT_PENDING: 'not_pending',
  GAP_NOT_REMOVABLE: 'gap_not_removable',
  NO_PHASE_NUMBER: 'no_phase_number',
  FRONTMATTER_UNPARSEABLE: 'frontmatter_unparseable',
  UNTERMINATED_COMMENT: 'unterminated_comment',
  MALFORMED_SECTION: 'malformed_section',
  WRITE_CHECK_FAILED: 'write_check_failed',
  WRITE_FAILED: 'write_failed',
});
type UatRecordRefusalValue = typeof UAT_RECORD_REFUSAL[keyof typeof UAT_RECORD_REFUSAL];

/**
 * Which case of a refusal code it was; the payload's `cause` field. Set for every `malformed_row` and
 * `malformed_section`, and for an `invalid_flags` about a flag's value or the `--reason-file`.
 */
const UAT_RECORD_CAUSE = Object.freeze({
  REPEATED_FLAG: 'repeated_flag',
  MISSING_VALUE: 'missing_value',
  REASON_FILE_NOT_FOUND: 'reason_file_not_found',
  REASON_FILE_NOT_REGULAR: 'reason_file_not_regular',
  REASON_FILE_TOO_LARGE: 'reason_file_too_large',
  REASON_FILE_UNREADABLE: 'reason_file_unreadable',
  REASON_FILE_NOT_TEXT: 'reason_file_not_text',
  REASON_FILE_EMPTY: 'reason_file_empty',
  COMMENT: 'comment',
  INDENTED_TEXT: 'indented_text',
  FENCED_BLOCK: 'fenced_block',
  DUPLICATE_FIELD: 'duplicate_field',
  MISSING_RESULT: 'missing_result',
  READERS_DISAGREE: 'readers_disagree',
  EXTRA_TEXT: 'extra_text',
  LINE_SEPARATOR: 'line_separator',
  NO_MATCHING_ENTRY: 'no_matching_entry',
  SEVERAL_GAPS: 'several_gaps',
  UNREADABLE_GAP: 'unreadable_gap',
  INDENTED_HEADING: 'indented_heading',
});
type UatRecordCauseValue = typeof UAT_RECORD_CAUSE[keyof typeof UAT_RECORD_CAUSE];

interface RefusalDetails {
  cause?: UatRecordCauseValue;
  /** Tests the readers find outside `## Tests`, when they are the cause. */
  testsOutside?: number[];
}

class UatRecordRefusal extends Error {
  readonly refusal: UatRecordRefusalValue;
  readonly details: RefusalDetails;
  constructor(refusal: UatRecordRefusalValue, message: string, details: RefusalDetails = {}) {
    super(message);
    this.refusal = refusal;
    this.details = details;
  }
}

/** A `malformed_section` refusal with its cause. */
function malformedSection(cause: UatRecordCauseValue, message: string): UatRecordRefusal {
  return new UatRecordRefusal(UAT_RECORD_REFUSAL.MALFORMED_SECTION, message, { cause });
}

interface RecordUatResultInput {
  test: number;
  result: string;
  reason?: string | null;
  deferred?: boolean;
  blockedBy?: string | null;
  severity?: string | null;
  replace?: boolean;
  /** The phase number from the UAT filename, for `gap_id`; null when it has none. */
  phaseNum?: string | null;
}

interface RecordUatResultOutcome {
  changed: boolean;
  content: string;
  gapId: string | null;
  summary: UatSummaryCounts;
  nextTest: { number: number; name: string } | null;
}

/**
 * Line terminators every UAT reader splits on (`\n`, `\r`, and the
 * U+2028/U+2029 separators `uat-predicate.cts` treats as line breaks): a run of
 * them becomes one space, so user text can never start a line of structure.
 */
const TEXT_LINE_BREAKS_RE = /[\r\n\u2028\u2029]+/g;

function escapeCommentDelimiters(text: string): string {
  return text.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
}

/**
 * User text as a one-line YAML double-quoted scalar: `\` and `"` escaped, line breaks flattened,
 * and the HTML comment delimiters written as entities (`<!--` → `&lt;!--`, `-->` →
 * `--&gt;`), which Markdown renders the same, so the text can never open or close a comment.
 */
function serializeUatText(text: string): string {
  const flat = escapeCommentDelimiters(text.replace(TEXT_LINE_BREAKS_RE, ' '));
  return `"${flat.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** An `expected:` value as the gap's `truth`: a double-quoted scalar stays as written, any other value is serialized. */
function serializeExpected(value: string): string {
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) return escapeCommentDelimiters(value);
  const sq = value.match(/^'((?:[^']|'')*)'$/);
  return serializeUatText(sq ? sq[1].replace(/''/g, "'") : value);
}

/** Validate the flag combination for `--result` (issue #6390's outcome table). Throws INVALID_FLAGS. */
function validateRecordInput(input: RecordUatResultInput): void {
  const refuse = (message: string, cause?: UatRecordCauseValue): never => {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.INVALID_FLAGS, message, { cause });
  };
  const { result, reason, deferred, blockedBy, severity, replace } = input;
  if (!(RECORD_RESULTS as readonly string[]).includes(result)) {
    refuse(`--result must be one of ${RECORD_RESULTS.join(', ')}`);
  }
  const present = (v: string | null | undefined): boolean => v !== null && v !== undefined;
  for (const [flag, value] of [['--reason', reason], ['--blocked-by', blockedBy], ['--severity', severity]] as const) {
    if (present(value) && value!.trim() === '') refuse(`${flag} needs a non-empty value`, UAT_RECORD_CAUSE.MISSING_VALUE);
  }
  const allowed: Record<RecordResult, string[]> = {
    pass: [],
    skipped: ['--reason', '--deferred'],
    blocked: ['--reason', '--blocked-by'],
    issue: ['--reason', '--severity'],
    pending: [],
  };
  const given = [
    present(reason) && '--reason', deferred && '--deferred', present(blockedBy) && '--blocked-by', present(severity) && '--severity',
  ].filter((f): f is string => typeof f === 'string');
  const extra = given.filter((f) => !allowed[result as RecordResult].includes(f));
  if (extra.length > 0) refuse(`--result ${result} does not take ${extra.join(', ')}`);
  if ((result === 'skipped' || result === 'issue') && !present(reason)) refuse(`--result ${result} requires --reason`);
  if (result === 'pending' && !replace) refuse('--result pending resets a recorded row and requires --replace');
  if (present(blockedBy) && !BLOCKED_BY_TAGS.includes(blockedBy!)) refuse(`--blocked-by must be one of ${BLOCKED_BY_TAGS.join(', ')}`);
  if (present(severity) && !SEVERITIES.includes(severity!)) refuse(`--severity must be one of ${SEVERITIES.join(', ')}`);
  if (result === 'skipped' && !deferred && DEFERRED_REASON_RE.test(serializeUatText(reason!))) {
    refuse(`a reason starting with "${DEFERRED_REASON_PREFIX}" is a deferral: pass --deferred so its Deferred Follow-Ups entry is written`);
  }
}

/** The report an issue's gap holds. */
function gapReport(input: RecordUatResultInput): GapReport {
  return { reason: serializeUatText(`User reported: ${input.reason}`), severity: input.severity || 'major' };
}

/** The row lines the verb owns, in process_response's order, for one outcome. */
function ownedRowLines(input: RecordUatResultInput): string[] {
  switch (input.result) {
    case 'pass': return ['result: pass'];
    case 'pending': return ['result: [pending]'];
    case 'skipped': {
      const text = input.deferred ? `${DEFERRED_REASON_PREFIX} ${input.reason}` : input.reason!;
      return ['result: skipped', `reason: ${serializeUatText(text)}`];
    }
    case 'blocked': {
      const lines = ['result: blocked', `blocked_by: ${input.blockedBy || 'other'}`];
      if (input.reason !== null && input.reason !== undefined) lines.push(`reason: ${serializeUatText(input.reason)}`);
      return lines;
    }
    default:
      return ['result: issue', `reported: ${serializeUatText(input.reason!)}`, `severity: ${input.severity || 'major'}`];
  }
}

interface TestRowBlock {
  number: number;
  name: string;
  /** `[start, end)` of the row (heading line to the next heading) in the document. */
  start: number;
  end: number;
}

/**
 * Every `### N.` row of `## Tests`, found the way `parseFirstPendingTest` finds
 * them (column-0 level-3 headings, indented fences blanked), each bounded by the
 * next column-0 heading of level 3 or above.
 */
function locateTestRows(content: string): TestRowBlock[] | null {
  const tests = textSection(content, TESTS_HEADING);
  if (!tests) return null;
  const body = tests.body;
  const headings = tokenizeHeadings(blankIndentedFenceDelimiters(body)).filter((h) => h.level <= 3 && isColumnZeroHeading(body, h));
  const rows: TestRowBlock[] = [];
  headings.forEach((h, i) => {
    const parts = h.level === 3 ? parseTestRowHeadingText(h.text) : null;
    if (!parts) return;
    const end = i + 1 < headings.length ? headings[i + 1].offset : body.length;
    rows.push({ number: parts.number, name: parts.name, start: tests.bodyStart + h.offset, end: tests.bodyStart + end });
  });
  return rows;
}

/** `end` moved past the blank (or, in the masked view, blanked-comment) text that follows it. */
function pastBlank(text: string, end: number): number {
  let at = end;
  while (at < text.length && /\s/.test(text[at])) at += 1;
  return at;
}

const ROW_RESULT_TOKEN_RE = /^result:[ \t]*\[?([\w-]+)\]?/i;

/** The token of a `result:` line (lower-cased, `[pending]` → `pending`), or null for any other line. */
function resultLineToken(line: string): string | null {
  return line.match(ROW_RESULT_TOKEN_RE)?.[1]?.toLowerCase() ?? null;
}

// ─── HTML comments: one document-wide view ───────────────────────────────────
//
// uat.record-result locates what it writes through one masked view: the HTML comments
// after the frontmatter, found once over the whole document, with every comment byte blanked to a
// space (line breaks kept), so offsets are the same as in the document. Rows, owned fields,
// counts, sections, Current Test and the first pending test are found in that view; writes splice
// the document at the same offsets. The view only locates: whether the real readers read the
// input and the written document as the verb does is checked against them (validateRecordDocument,
// checkRecordCandidate).

interface CommentScan {
  /** `[start, end)` of each comment, `<!--` through `-->`. */
  spans: Array<{ start: number; end: number }>;
  /** Offset of a `<!--` with no `-->` after it, or -1. */
  unterminatedAt: number;
}

/** The HTML comments after the frontmatter (paired by the predicate's rule: each `<!--` closes at the next `-->`). */
function scanHtmlComments(content: string): CommentScan {
  const spans: CommentScan['spans'] = [];
  for (let i = frontmatterBlockBounds(content)?.end ?? 0; ;) {
    const open = content.indexOf('<!--', i);
    if (open === -1) break;
    const close = content.indexOf('-->', open + 4);
    if (close === -1) return { spans, unterminatedAt: open };
    spans.push({ start: open, end: close + 3 });
    i = close + 3;
  }
  return { spans, unterminatedAt: -1 };
}

/** `content` with every comment byte blanked to a space; `\r` and `\n` are kept, so offsets and lines match. */
function maskHtmlComments(content: string, scan: CommentScan = scanHtmlComments(content)): string {
  let out = '';
  let at = 0;
  for (const { start, end } of scan.spans) {
    out += content.slice(at, start) + content.slice(start, end).replace(/[^\r\n]/g, ' ');
    at = end;
  }
  return out + content.slice(at);
}

/** Refuse a document with an unterminated `<!--`: anything written after it would land inside the comment. */
function refuseUnterminatedComment(content: string): void {
  const at = scanHtmlComments(content).unterminatedAt;
  if (at === -1) return;
  const line = content.slice(0, at).split('\n').length;
  throw new UatRecordRefusal(UAT_RECORD_REFUSAL.UNTERMINATED_COMMENT,
    `the HTML comment opened on line ${line} is never closed (\`-->\`); close it by hand first`);
}

const SUMMARY_HEADING: HeadingPredicate = (h) => /^summary$/i.test(h.text) && h.level === 2;
const TEXT_SECTIONS = new Set<HeadingPredicate>([TESTS_HEADING, CURRENT_TEST_HEADING, SUMMARY_HEADING]);

interface MaskedSection {
  /** The section in `content`: its body runs to the next heading, with any trailing comment kept whole. */
  section: NonNullable<ReturnType<typeof collectSection>>;
  /** The same span of the masked view. */
  maskedBody: string;
}

/**
 * A level-bounded section found in the masked view, so a heading inside a comment is neither a
 * section nor a boundary. The body is the document's own text over that span (comments intact),
 * trimmed at its end. A comment that opens on the heading line and runs into the body is refused:
 * rewriting the body would split it. The sections in TEXT_SECTIONS are bounded as their
 * readers bound them (textSection); `## Gaps` and `## Deferred Follow-Ups` (entrySection) end at an
 * indented `# ` line, as they do for `audit-uat` (refuseIndentedHeading).
 */
function maskedSection(content: string, heading: HeadingPredicate): MaskedSection | null {
  const scan = scanHtmlComments(content);
  const masked = maskHtmlComments(content, scan);
  const found = TEXT_SECTIONS.has(heading)
    ? textSection(masked, heading)
    : entrySection(masked, heading);
  if (!found) return null;
  const bodyStart = found.bodyStart;
  if (scan.spans.some((c) => c.start < bodyStart && bodyStart < c.end)) {
    throw malformedSection(UAT_RECORD_CAUSE.COMMENT,
      `the \`## ${found.heading.text.trim()}\` heading opens an HTML comment that runs into its section; fix it by hand first`);
  }
  // The masked body was trimmed; extend to the next heading (or the end), then trim the document's text.
  let rawEnd = Math.min(found.bodyEnd, masked.length);
  while (rawEnd < masked.length && /\s/.test(masked[rawEnd])) rawEnd += 1;
  const body = bodyStart >= content.length ? '' : content.slice(bodyStart, rawEnd).trimEnd();
  return {
    section: { heading: found.heading, body, bodyStart, bodyEnd: bodyStart + body.length },
    maskedBody: masked.slice(bodyStart, bodyStart + body.length),
  };
}

/** Replace a masked section's body (a no-op when the section is absent or the body is unchanged). */
function withMaskedSection(
  content: string,
  heading: HeadingPredicate,
  edit: (body: string, maskedBody: string) => string,
): string {
  const found = maskedSection(content, heading);
  if (!found) return content;
  const body = edit(found.section.body, found.maskedBody);
  return body === found.section.body ? content : replaceSection(content, found.section, body);
}

/** The row's result token, read from the masked row, or null. */
function rowResultToken(maskedBlock: string): string | null {
  return maskedBlock.split('\n').map(resultLineToken).find((token) => token !== null) ?? null;
}

interface RowAnalysis {
  lines: string[];
  /** Owned key → its line span `[start, end)` within `lines`. */
  owned: Map<string, { start: number; end: number }>;
  resultToken: string;
}

/**
 * How many of `below` (the masked lines under an owned `key:` line) belong to its `value`: the
 * directly following indented lines when they are a `|`/`>` block with no line indented less than
 * its first, or finish a quote that closes at the end of the last one. Otherwise 0: a plain value, an
 * indentation indicator (`|4`) or text after the closing quote leaves open whose the lines are.
 */
function ownedValueLines(value: string, below: string[]): number {
  const stop = below.findIndex((line) => !/^[ \t]+\S/.test(line));
  const body = stop === -1 ? below : below.slice(0, stop);
  if (body.length === 0) return 0;
  const indent = body[0].match(/^[ \t]+/)![0];
  const isBlock = /^[ \t]*[|>][+-]?[ \t]*\r?$/.test(value) && body.every((line) => line.startsWith(indent));
  const isQuoted = /^[ \t]*(?:"(?:[^"\\]|\\[^])*"|'(?:[^']|'')*')[ \t]*\r?$/.test([value, ...body].join('\n'));
  return isBlock || isQuoted ? body.length : 0;
}

/**
 * Split a row block into lines and find the owned fields, in the masked view: each is one column-0
 * `key:` line, which is how the verb writes it, plus the indented lines directly below it when YAML
 * fixes where the value ends (ownedValueLines). Other indented text directly below one, or below a
 * `|`/`>` header or an open quote after blank lines, could be the value's or the tester's and is
 * refused; other text after a blank line is kept. Owned keys are matched in any case (`RESULT:` is a
 * `result:` line to both readers). Refuses a row whose `result` line is missing, that declares an
 * owned key twice (in the masked view, the raw text or with a line's comments removed), or that
 * holds a column-0 fence (its lines could not be told apart from structure). An owned line with
 * comment bytes on it is refused: the rewrite would split or drop the comment. Every other comment
 * is kept byte for byte; whether the real readers still read the row as the verb does is checked
 * against them (validateRecordDocument).
 */
function analyzeRow(block: string, maskedBlock: string, n: number): RowAnalysis {
  const malformed = (cause: UatRecordCauseValue, why: string): never => {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.MALFORMED_ROW, `test ${n} is malformed (${why}); fix the row by hand first`, { cause });
  };
  const lines = block.split('\n');
  const masked = maskedBlock.split('\n');
  const owned = new Map<string, { start: number; end: number }>();
  const blank = (line: string): boolean => line.replace(/\r$/, '').trim() === '';
  const ownedKey = (line: string): string | undefined => {
    const key = line.match(/^([A-Za-z_][\w-]*):/)?.[1]?.toLowerCase();
    return key && ROW_OWNED_KEYS.has(key) ? key : undefined;
  };
  for (let i = 1; i < masked.length; i += 1) {
    const line = masked[i].replace(/\r$/, '');
    if (/^(?:`{3,}|~{3,})/.test(line)) malformed(UAT_RECORD_CAUSE.FENCED_BLOCK, 'a fenced block inside the row, which has to be indented');
    const key = ownedKey(line);
    if (!key) continue;
    const value = line.slice(line.indexOf(':') + 1);
    const end = i + 1 + ownedValueLines(value, masked.slice(i + 1));
    for (let j = i; j < end; j += 1) {
      if (lines[j] !== masked[j]) malformed(UAT_RECORD_CAUSE.COMMENT, `an HTML comment on the \`${key}:\` field, which the verb rewrites`);
    }
    let next = end;
    while (next < masked.length && blank(masked[next])) next += 1;
    const continues = SCALAR_HEADER_RE.test(value)
      || (end === i + 1 && /^\s*(?:"(?:[^"\\]|\\.)*|'(?:[^']|'')*)$/.test(value));
    if (/^[ \t]/.test(masked[next] ?? '') && (next === end || continues)) {
      malformed(UAT_RECORD_CAUSE.INDENTED_TEXT, `indented text below the \`${key}:\` line, which may be the field's or a note; write the field on one line, or start the note at the first column`);
    }
    owned.set(key, { start: i, end });
    i = end - 1;
  }
  // Each owned key is declared once: in the masked view, in the raw text (audit-uat reads comments
  // as text) and with the line's comments removed (as the gate's comment stripping exposes them).
  const declared = new Set<string>();
  for (let i = 1; i < lines.length; i += 1) {
    const keys = new Set([masked[i], lines[i], lines[i].replace(/^.*?-->|<!--.*?-->/g, '')].map(ownedKey));
    for (const key of keys) {
      if (!key) continue;
      if (declared.has(key)) malformed(UAT_RECORD_CAUSE.DUPLICATE_FIELD, `more than one \`${key}:\` line, in any case, a commented-out one included`);
      declared.add(key);
    }
  }
  const resultLine = owned.get('result');
  if (resultLine === undefined) malformed(UAT_RECORD_CAUSE.MISSING_RESULT, 'no `result:` line');
  const resultToken = resultLineToken(masked[resultLine!.start]);
  if (!resultToken) malformed(UAT_RECORD_CAUSE.MISSING_RESULT, 'an empty `result:` line');
  return { lines, owned, resultToken: resultToken! };
}

/** The row block with its owned spans replaced by `newLines` at the `result:` line. */
function rewriteRow(row: RowAnalysis, newLines: string[], eol: string): string {
  const cr = eol === '\r\n' ? '\r' : '';
  const resultLine = row.owned.get('result')!.start;
  const owned = new Set([...row.owned.values()].flatMap(({ start, end }) => Array.from({ length: end - start }, (_, i) => start + i)));
  const out = row.lines.flatMap((line, i) => (i === resultLine ? newLines.map((l) => l + cr) : owned.has(i) ? [] : [line]));
  // A row that runs to the end of the file stops before its last line's ending, which follows the
  // block: a last line the verb wrote then takes none of its own.
  if (row.lines.slice(resultLine + 1).every((_, i) => owned.has(resultLine + 1 + i))) out.push(out.pop()!.replace(/\r$/, ''));
  return out.join('\n');
}

/** The document's line ending: that of its first line. */
function documentEol(content: string): string {
  return /^[^\n]*\r\n/.test(content) ? '\r\n' : '\n';
}

/**
 * Refuse a list section that an indented `# note` line ends early: it reads as a heading, so `audit-uat`
 * and the verb see no line after it, and an entry added at the section's end would take those lines
 * over. Only such notes after it are accepted, unless an entry is to be added (`append`).
 */
function refuseIndentedHeading(content: string, section: MaskedSection['section'], append: boolean): void {
  const masked = maskHtmlComments(content);
  const next = tokenizeHeadings(masked).filter((h) => h.level <= 2 && h.offset >= section.bodyEnd);
  if (next.length === 0 || isColumnZeroHeading(masked, next[0])) return;
  const end = next.find((h) => isColumnZeroHeading(masked, h))?.offset ?? masked.length;
  const below = masked.slice(next[0].offset, end).split('\n').map((line) => line.trim());
  if (!append && below.every((line) => line === '' || line.startsWith('#'))) return;
  throw malformedSection(UAT_RECORD_CAUSE.INDENTED_HEADING,
    `the indented line \`${below[0]}\` in \`## ${section.heading.text.trim()}\` reads as a heading and ends the section there; write it as a field (\`note: …\`), or start the note with \`#\` and no space after it, by hand first`);
}

interface SectionEntry {
  start: number;
  /** The end of the entry's last line: its opener and the lines indented under it, up to a blank line. */
  end: number;
  /** Indented text follows after a blank line: the entry's or not, it cannot be told. */
  ambiguous: boolean;
  /** The entry's lines, from the masked view. */
  text: string;
  /** The entry sits in a code fence. */
  fenced: boolean;
  fields: Record<string, string>;
  /** The `# note` after a field's value, by field; a field without one is absent. */
  notes: Record<string, string>;
}

const GAPS_HEADING: HeadingPredicate = (h) => /^gaps$/i.test(h.text) && h.level === 2;
const DEFERRED_HEADING: HeadingPredicate = (h) => /^deferred follow-ups$/i.test(h.text) && h.level === 2;

/**
 * The text of a field's line after its key, as its value and the `# note` after it. As in YAML, a `#`
 * starts a note only at the start or after white space, and never inside quotes (nor in a quote that
 * this line leaves open).
 */
function splitNote(text: string): { value: string; note: string } {
  if (/^(?:"(?:[^"\\]|\\.)*|'(?:[^']|'')*)$/.test(text)) return { value: text, note: '' };
  const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=\s*(?:#|$))/.exec(text)?.[0].length ?? 0;
  const at = text.slice(quoted).search(/(?:^|\s)#/);
  const value = (at === -1 ? text : text.slice(0, quoted + at)).trimEnd();
  return { value, note: at === -1 ? '' : text.slice(value.length) };
}

/** `value` without wrapping double quotes. */
function unquoted(value: string): string {
  return value.replace(/^"(.*)"$/, '$1');
}

/** An entry's fields, located as the audit parser locates them (entryFieldLines), with a value's note told apart from it. */
function readEntryFields(lines: string[], markers?: BulletMarkers, openers?: boolean[]): Pick<SectionEntry, 'fields' | 'notes'> {
  const fields: Record<string, string> = {};
  const notes: Record<string, string> = {};
  entryFieldLines(lines, markers, openers).forEach((field, i) => {
    if (!field || field.key in fields) return;
    const { value, note } = splitNote(lines[i].replace(/\r$/, '').slice(field.valueStart));
    fields[field.key] = unquoted(value);
    if (note) notes[field.key] = note;
  });
  return { fields, notes };
}

/** The entries of a `## Gaps` / `## Deferred Follow-Ups` section, read with the audit parser from the masked view. */
function sectionEntries(content: string, heading: HeadingPredicate, deferred: boolean): SectionEntry[] {
  const found = maskedSection(content, heading);
  if (!found) return [];
  refuseIndentedHeading(content, found.section, false);
  const markers = deferred ? DEFERRED_BULLET_MARKERS : undefined;
  const fenced = fencedLineSet(found.maskedBody.split('\n'));
  let [seen, line] = [0, 0];
  // The splitter's span runs to the next entry, over any text between the two.
  return splitGapsEntriesWithSpans(found.maskedBody, markers).map((e) => {
    const lines = found.maskedBody.slice(e.start, e.end).split('\n');
    const raw = found.section.body.slice(e.start, e.end).split('\n');
    const indent = lines[0].search(/\S/);
    const under = (text: string | undefined): boolean => text !== undefined && text.search(/\S/) > indent;
    line += found.maskedBody.slice(seen, e.start).split('\n').length - 1;
    seen = e.start;
    // An indented comment line is the entry's too, so its removal is refused for the comment.
    let count = 1;
    while (under(lines[count]) || (lines[count]?.trim() === '' && under(raw[count]))) count += 1;
    const text = lines.slice(0, count).join('\n').replace(/\r$/, '');
    return {
      start: e.start,
      end: e.start + text.length,
      ambiguous: under(lines.slice(count).find((below) => below.trim() !== '')),
      text,
      fenced: fenced.has(line),
      ...readEntryFields(e.lines, markers, e.opener),
    };
  });
}

/** An entry field's value, trimmed. */
function entryValue(fields: Record<string, string>, key: string): string | undefined {
  return fields[key]?.trim();
}

function entryTest(fields: Record<string, string>): number | null {
  const v = entryValue(fields, 'test')?.replace(/[[\]]/g, '');
  return v && /^\d+$/.test(v) ? parseInt(v, 10) : null;
}

/** A failed gap still as process_response wrote it: no root cause, `artifacts`/`missing` the empty placeholders. */
function isUndiagnosedGap(fields: Record<string, string>): boolean {
  const empty = (key: string): boolean => {
    const v = entryValue(fields, key);
    return v === undefined || v === '[]';
  };
  return !entryValue(fields, 'root_cause') && empty('artifacts') && empty('missing');
}

/**
 * Remove the given entry spans (offsets into the section body) from a section, restoring
 * `[none yet]` in an emptied `## Gaps`. An entry with comment bytes in it is refused: removing it
 * would drop or split the comment.
 */
function removeSectionEntries(
  content: string,
  heading: HeadingPredicate,
  spans: SectionEntry[],
  placeholder: boolean,
): string {
  if (spans.length === 0) return content;
  const eol = documentEol(content);
  return withMaskedSection(content, heading, (body, maskedBody) => {
    if (spans.some(({ start, end }) => body.slice(start, end) !== maskedBody.slice(start, end))) {
      throw malformedSection(UAT_RECORD_CAUSE.COMMENT,
        'the entry to remove has an HTML comment in it; remove the entry by hand first');
    }
    if (spans.some((e) => e.ambiguous)) {
      throw malformedSection(UAT_RECORD_CAUSE.INDENTED_TEXT,
        'indented text follows the entry to remove after a blank line; start that text at the first column, or move it, by hand first');
    }
    let next = body;
    for (const { start, end } of [...spans].sort((a, b) => b.start - a.start)) {
      const lineBreak = /^\r?\n/.exec(next.slice(end, end + 2));
      if (lineBreak) next = next.slice(0, start) + next.slice(end + lineBreak[0].length);
      else if (start > 0 && next[start - 1] === '\n') next = next.slice(0, next[start - 2] === '\r' ? start - 2 : start - 1) + next.slice(end);
      else next = next.slice(0, start) + next.slice(end);
    }
    if (next.trim() === '') return placeholder ? `${eol}[none yet]` : '';
    // Only comments left (the template's `<!-- YAML format … -->`): the placeholder follows them.
    return placeholder && maskHtmlComments(next).trim() === '' ? `${next.trimEnd()}${eol}[none yet]` : next;
  });
}

/** What an issue writes to its gap: the `reason` value as serialized, and the severity. */
interface GapReport {
  reason: string;
  severity: string;
}

/** Whether a gap entry's `key` field reads as in `report`. */
function readsAs(fields: Record<string, string>, key: keyof GapReport, report: GapReport): boolean {
  return fields[key] === unquoted(report[key]);
}

/** Whether a gap entry's fields hold `report`. */
function carriesReport(fields: Record<string, string>, report: GapReport): boolean {
  return readsAs(fields, 'reason', report) && readsAs(fields, 'severity', report);
}

interface FailedGap extends SectionEntry {
  /** `phase uat-passed` reads the entry as test `n`'s failed gap: not in a code fence, and indented as it expects. */
  readable: boolean;
}

/** Test `n`'s failed `## Gaps` entries. */
function failedGaps(content: string, n: number): FailedGap[] {
  return sectionEntries(content, GAPS_HEADING, false)
    .filter((e) => entryTest(e.fields) === n && entryValue(e.fields, 'status')?.toLowerCase() === 'failed')
    .map((e) => ({
      ...e,
      readable: !e.fenced && readUatForGate(`## Gaps\n\n${e.text}\n`).gapEntries.some((g) => g.test === n && g.status === 'failed'),
    }));
}

/** Which of a test's failed gaps an issue's report belongs to: of the readable ones the one that holds it, else the first. */
function gapForReport(failed: FailedGap[], report: GapReport): FailedGap | undefined {
  const readable = failed.filter((e) => e.readable);
  return readable.find((e) => carriesReport(e.fields, report)) ?? readable[0];
}

/**
 * Write `report` over a gap entry's `reason` and `severity`, each value with the lines that belong to
 * it (ownedValueLines). A field that already reads so stays, one the entry lacks is added at its end,
 * and every other line and the `# note` after a value are kept. The line written is the one the audit
 * parser reads (entryFieldLines). An HTML comment on a rewritten line, or indented text or a list
 * that could be the value's or a note, is refused.
 */
function writeGapReport(content: string, entry: SectionEntry, report: GapReport): string {
  const eol = documentEol(content);
  return withMaskedSection(content, GAPS_HEADING, (body, maskedBody) => {
    if (entry.ambiguous) {
      throw malformedSection(UAT_RECORD_CAUSE.INDENTED_TEXT,
        'indented text follows the gap to update after a blank line; start that text at the first column, or move it, by hand first');
    }
    const lines = body.slice(entry.start, entry.end).split('\n');
    const masked = maskedBody.slice(entry.start, entry.end).split('\n');
    const column = masked[0].match(/^[ \t]*-[ \t]*/)![0].length;
    // The masked lines relative to the entry's fields: only a line indented below a field starts with a space.
    const relative = masked.map((line) => (line.slice(0, column).trim() === '' ? line.slice(column) : line.trimStart()));
    const added: string[] = [];
    for (const key of ['reason', 'severity'] as const) {
      if (readsAs(entry.fields, key, report)) continue;
      const fields = entryFieldLines(masked);
      const at = fields.findIndex((field) => field?.key === key);
      if (at === -1) {
        added.push(`${' '.repeat(column)}${key}: ${report[key]}`);
        continue;
      }
      const end = at + 1 + ownedValueLines(masked[at].slice(fields[at]!.valueStart), relative.slice(at + 1));
      if (lines.slice(at, end).some((line, i) => line !== masked[at + i])) {
        throw malformedSection(UAT_RECORD_CAUSE.COMMENT, `the gap to update has an HTML comment on its \`${key}:\` field; move the comment to its own line by hand first`);
      }
      if ((at > 0 && /^[ \t]/.test(relative[at])) || /^(?:[ \t]|-\s)/.test(relative.slice(end).find((line) => line.trim() !== '') ?? '')) {
        throw malformedSection(UAT_RECORD_CAUSE.INDENTED_TEXT,
          `the gap to update has indented text around its \`${key}:\` field, which may be the field's or a note; write the field on one line by hand first`);
      }
      const { valueStart } = fields[at]!;
      const prefix = masked[at].slice(0, valueStart);
      const { value, note } = splitNote(masked[at].replace(/\r$/, '').slice(valueStart));
      // An empty field may have no white space after its colon, or only that before its note.
      const lead = value === '' || !/\s$/.test(prefix) ? `${prefix.trimEnd()} ` : prefix;
      const kept = note === '' || /^\s/.test(note) ? note : ` ${note}`;
      const written = `${lead}${report[key]}${kept}${lines[end - 1].endsWith('\r') ? '\r' : ''}`;
      for (const view of [lines, masked, relative]) view.splice(at, end - at, view === relative ? written.slice(column) : written);
    }
    return body.slice(0, entry.start) + [lines.join('\n'), ...added].join(eol) + body.slice(entry.end);
  });
}

/** A section body without its standalone `[none yet]` placeholders (found in the masked view; comments kept). */
function withoutPlaceholder(body: string, maskedBody: string): string {
  const masked = maskedBody.split('\n');
  const fenced = fencedLineSet(masked);
  return body.split('\n').flatMap((line, i) => {
    if (fenced.has(i)) return [line];
    const at = masked[i].search(/\[none yet\]/);
    if (at === -1 || !/^[ \t]*\[none yet\][ \t]*\r?$/.test(masked[i])) return [line];
    const rest = line.slice(0, at) + line.slice(at + '[none yet]'.length);
    return rest.trim() === '' ? [] : [rest];
  }).join('\n');
}

/** Append an entry to a section, replacing a `[none yet]` placeholder; create the section at the end when absent. */
function appendSectionEntry(
  content: string,
  heading: HeadingPredicate,
  title: string,
  entryLines: string[],
): string {
  const eol = documentEol(content);
  const entry = entryLines.join(eol);
  const found = maskedSection(content, heading);
  // No comment is left open at the end (refuseUnterminatedComment), so an appended section is never inside one.
  if (!found) {
    const sep = content.endsWith(eol + eol) || content === '' ? '' : content.endsWith(eol) ? eol : eol + eol;
    return `${content}${sep}## ${title}${eol}${eol}${entry}${eol}`;
  }
  refuseIndentedHeading(content, found.section, true);
  if (found.section.bodyStart > content.length) return `${content}${eol}${eol}${entry}${eol}`;
  const kept = withoutPlaceholder(found.section.body, found.maskedBody);
  const body = kept.trim() === '' ? `${eol}${entry}` : `${kept.trimEnd()}${eol}${entry}`;
  return replaceSection(content, found.section, body);
}

/** The `### N.` rows, found in the masked view (a heading inside a comment is not a row). */
function maskedTestRows(content: string): { rows: TestRowBlock[] | null; masked: string } {
  const masked = maskHtmlComments(content);
  return { rows: locateTestRows(masked), masked };
}

/** The six Summary counts over the tests' results. */
function tallyResults(results: Array<string | null>): UatSummaryCounts {
  const counts: UatSummaryCounts = { total: results.length, passed: 0, issues: 0, pending: 0, skipped: 0, blocked: 0 };
  for (const result of results) {
    if (result === null) continue;
    if (UAT_PASS_RESULTS.has(result)) counts.passed += 1;
    else if (result === 'issue') counts.issues += 1;
    else if (result === 'pending' || result === 'skipped' || result === 'blocked') counts[result] += 1;
  }
  return counts;
}

/** The counts and the first pending test, from the same rows and tokens of the masked view. */
function readRows(content: string): { summary: UatSummaryCounts; pending: CurrentTest | null } {
  const { rows, masked } = maskedTestRows(content);
  const tokens = (rows ?? []).map((row) => rowResultToken(masked.slice(row.start, row.end)));
  const first = rows?.[tokens.indexOf('pending')];
  const expected = first && rowExpected(content.slice(first.start, first.end), masked.slice(first.start, first.end));
  return {
    summary: tallyResults(tokens),
    pending: first ? {
      complete: false,
      number: first.number,
      name: sanitizeForDisplay(first.name),
      ...(expected ? { expected: sanitizeForDisplay(escapeCommentDelimiters(expected)) } : {}),
    } : null,
  };
}

/** A row's `expected:` value, found in the masked row and read from the document, comment delimiters included. */
function rowExpected(block: string, maskedBlock: string): string | null {
  const at = maskedBlock.search(/^expected:/m);
  return at === -1 ? null : extractScalarField(clipBlockAtFirstFence(block.slice(at)), 'expected');
}

/**
 * Rewrite the `## Summary` count lines in place (`Total: 3` and `- total: 3` are count lines too;
 * fenced text, other lines and comments are kept); create the section when absent. A count line
 * with a comment or other text on it is refused: the rewrite would drop it.
 */
function writeSummary(content: string, counts: UatSummaryCounts): string {
  const eol = documentEol(content);
  const countLines = SUMMARY_KEYS.map((k) => `${k}: ${counts[k]}`);
  const found = maskedSection(content, SUMMARY_HEADING);
  if (!found) return appendSectionEntry(content, SUMMARY_HEADING, 'Summary', countLines);
  const lines = found.section.body.split('\n');
  const masked = found.maskedBody.split('\n');
  const countRe = new RegExp(`^(?:${SUMMARY_KEYS.join('|')}):`);
  // Another case or a bullet is a count too when a number or placeholder follows (`- Pending: see the notes` is a note).
  const variantRe = new RegExp(`^(?:[-*+][ \\t]+)?(?:${SUMMARY_KEYS.join('|')}):[ \\t]*(?:\\d|\\[\\w*\\])`, 'i');
  // What a count may read: a number, a `[N]` placeholder or nothing.
  const plainRe = /^[^:]*:[ \t]*(?:\d+|\[\w*\])?[ \t]*\r?$/;
  const fenced = fencedLineSet(masked);
  let at = -1;
  const kept: string[] = [];
  lines.forEach((line, i) => {
    if (fenced.has(i) || (!countRe.test(masked[i]) && !variantRe.test(masked[i]))) {
      kept.push(line);
      return;
    }
    if (line !== masked[i]) {
      throw malformedSection(UAT_RECORD_CAUSE.COMMENT,
        `the \`## Summary\` line \`${masked[i].trim()}\` has an HTML comment on it; move the comment to its own line first`);
    }
    if (!plainRe.test(line)) {
      throw malformedSection(UAT_RECORD_CAUSE.EXTRA_TEXT,
        `the \`## Summary\` line \`${line.trim()}\` holds more than a count; leave only a number there and move other text to its own line first`);
    }
    if (/^[ \t]+\S/.test(masked[i + 1] ?? '')) {
      throw malformedSection(UAT_RECORD_CAUSE.INDENTED_TEXT,
        `the \`## Summary\` line \`${line.trim()}\` has indented text under it, which would lose its count; move that text below the counts, unindented, first`);
    }
    if (at === -1) at = kept.length;
  });
  if (at === -1) at = kept[0].trim() === '' ? 1 : 0;
  kept.splice(at, 0, ...countLines);
  // The collected body is trimmed, so only its last line lacks the CRLF document's `\r`.
  const body = eol === '\r\n'
    ? kept.map((l, i) => (i < kept.length - 1 ? l.replace(/\r?$/, '\r') : l.replace(/\r$/, '')))
    : kept;
  return replaceSection(content, found.section, body.join('\n'));
}

/** `test` as `## Current Test` shows it: `uat render-checkpoint` needs a name and an `expected:`, so a test without one says so. */
function shownTest(test: CurrentTest): { number: number; name: string; expected: string } {
  return {
    number: test.number!,
    name: test.name?.trim() || '(this test has no name)',
    expected: (test.expected ?? '(this test has no `expected:` line)').split('\n').map((l) => (l.trim() === '' ? '' : l)).join('\n').trim(),
  };
}

/**
 * Point `## Current Test` at `test`. The section's comments are kept byte for byte, in order,
 * above the fields the verb writes (the template has one, `<!-- OVERWRITE each test … -->`).
 */
function writeCurrentTest(content: string, test: CurrentTest): string {
  const eol = documentEol(content);
  return withMaskedSection(content, CURRENT_TEST_HEADING, (body) => {
    // The body holds whole comments only (maskedSection refuses one that runs in from the heading).
    const comments: string[] = [];
    for (let i = 0; ;) {
      const open = body.indexOf('<!--', i);
      if (open === -1) break;
      const closeAt = body.indexOf('-->', open + 4);
      const close = closeAt === -1 ? body.length : closeAt + 3;
      // A comment that leads the body keeps the whitespace before it.
      comments.push(comments.length === 0 && body.slice(0, open).trim() === '' ? body.slice(0, close) : body.slice(open, close));
      i = close;
    }
    const shown = shownTest(test);
    const lines = [
      `number: ${shown.number}`, `name: ${shown.name}`, 'expected: |',
      ...shown.expected.split('\n').map((l) => (l === '' ? '' : `  ${l}`)), 'awaiting: user response',
    ];
    return `${comments.join(eol)}${comments.length > 0 ? eol : ''}${eol}${lines.join(eol)}`;
  });
}

interface ValidatedDocument {
  target: TestRowBlock;
  block: string;
  maskedBlock: string;
  row: RowAnalysis;
  /** The input as the real readers read it, reused by the candidate check. */
  readings: ReaderReadings;
}

/** A document as the three real readers read it. */
interface ReaderReadings {
  /** `phase uat-passed`. */
  gate: ReturnType<typeof readUatForGate>;
  /** `audit-uat`, over the whole document. */
  audit: ReturnType<typeof parseUatItemsWithStats>;
  /** `uat complete-session`, over the first `## Tests` section. */
  completion: ReturnType<typeof parseUatItemsWithStats>;
}

const READERS = [['phase uat-passed', 'gate'], ['audit-uat', 'audit'], ['uat complete-session', 'completion']] as const;

function readAll(text: string): ReaderReadings {
  return { gate: readUatForGate(text), audit: parseUatItemsWithStats(text), completion: parseCompletionTests(text) };
}

/** Test `n`'s rows (number, name, result) as one reader reads them. */
function rowsOf(readings: ReaderReadings, reader: typeof READERS[number][1], n: number): Array<{ name: string; result: string }> {
  return reader === 'gate' ? readings.gate.items.filter((i) => i.test === n) : readings[reader].rows.filter((r) => r.test === n);
}

/** Test `n` as one real reader reads it, for a refusal message. */
function describeReading(reader: string, found: Array<{ name: string; result: string }>): string {
  if (found.length === 0) return `${reader} finds no such test`;
  if (found.length > 1) return `${reader} finds ${found.length} of them`;
  return `${reader} reads "${found[0].name}" with \`result: ${found[0].result}\``;
}

/** The tests `phase uat-passed` finds that are not rows of `## Tests`: in another section, or after a heading that cuts it short. */
function testsOutside(rows: TestRowBlock[], gate: ReaderReadings['gate']): number[] {
  const inside = new Set(rows.map((r) => r.number));
  return [...new Set(gate.items.map((i) => i.test))].filter((test) => !inside.has(test));
}

function outsideMessage(tests: number[]): string {
  return `phase uat-passed also reads test ${tests.join(', ')}, outside the \`## Tests\` section; move those rows into it, or, when another section splits the tests, move that section below them`;
}

/**
 * Every check `uat.record-result` makes on the input before it writes. The verb locates rows and
 * sections in the masked view (comments blanked, offsets kept); it then checks that the
 * real readers agree with it, instead of mirroring them: `phase uat-passed` (readUatForGate) and
 * `audit-uat` (parseUatItemsWithStats) must each find test `n` exactly once, with the verb's name
 * and current result, and so must `uat complete-session` (parseCompletionTests).
 */
function validateRecordDocument(content: string, n: number): ValidatedDocument {
  // The frontmatter is checked before anything is written: an opening fence with no closer, or a
  // block `spliceFrontmatter` refuses to rewrite, is refused as uat.complete-session refuses it.
  const fence = locateFrontmatterFence(content);
  if (fence && !fence.closed) {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.FRONTMATTER_UNPARSEABLE, 'the frontmatter block has no closing `---`');
  }
  if (fence) {
    try {
      spliceFrontmatter(content, extractFrontmatter(content));
    } catch (err) {
      if (!isFrontmatterWriteRefusal(err)) throw err;
      throw new UatRecordRefusal(UAT_RECORD_REFUSAL.FRONTMATTER_UNPARSEABLE, `the frontmatter cannot be rewritten: ${(err as Error).message}`);
    }
  }
  // A `<!--` that is never closed is refused first: anything written after it would be hidden.
  refuseUnterminatedComment(content);
  const masked = maskHtmlComments(content);
  const testsSections = tokenizeHeadings(blankIndentedFenceDelimiters(masked))
    .filter((h) => TESTS_HEADING(h) && isColumnZeroHeading(masked, h));
  if (testsSections.length > 1) {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.DUPLICATE_TESTS_SECTION, 'the UAT file has more than one `## Tests` section');
  }
  // A lone CR or a U+2028/U+2029 separator is a line break to some readers and not to
  // others (`phase uat-passed` normalizes a lone CR to a line break; the verb does not), so a Tests
  // or Summary section holding one is refused before anything is read from it.
  for (const [heading, name] of [[TESTS_HEADING, 'Tests'], [SUMMARY_HEADING, 'Summary']] as const) {
    if (/\r(?!\n)|[\u2028\u2029]/.test(maskedSection(content, heading)?.section.body ?? '')) {
      throw malformedSection(UAT_RECORD_CAUSE.LINE_SEPARATOR,
        `the \`## ${name}\` section holds a lone carriage return or a U+2028/U+2029 line separator, which the UAT readers split differently; replace it with a line break by hand first`);
    }
  }
  const rows = locateTestRows(masked);
  if (!rows) throw new UatRecordRefusal(UAT_RECORD_REFUSAL.MISSING_TESTS_SECTION, 'the UAT file has no `## Tests` section');
  const matches = rows.filter((r) => r.number === n);
  if (matches.length === 0) {
    const outside = testsOutside(rows, readUatForGate(content));
    const listed = outside.includes(n) ? outside : [];
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.UNKNOWN_TEST, listed.length > 0 ? outsideMessage(listed) : `the UAT file has no test ${n}`, { testsOutside: listed });
  }
  if (matches.length > 1) throw new UatRecordRefusal(UAT_RECORD_REFUSAL.DUPLICATE_TEST, `the UAT file has more than one test ${n}`);
  // The row runs to the next heading: past its trailing blank text, a trailing comment included.
  const target = { ...matches[0], end: pastBlank(masked, matches[0].end) };
  const block = content.slice(target.start, target.end);
  const maskedBlock = masked.slice(target.start, target.end);
  const row = analyzeRow(block, maskedBlock, n);
  const readings = readAll(content);
  const found = READERS.map(([name, reader]) => [name, rowsOf(readings, reader, n)] as const);
  if (found.some(([, rows]) => rows.length !== 1 || rows[0].name !== target.name || rows[0].result !== row.resultToken)) {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.MALFORMED_ROW,
      `test ${n} is malformed: the verb reads "${target.name}" with \`result: ${row.resultToken}\`; ${found.map(([name, rows]) => describeReading(name, rows)).join(', ')}; fix the row by hand first`,
      { cause: UAT_RECORD_CAUSE.READERS_DISAGREE });
  }
  return { target, block, maskedBlock, row, readings };
}

/** `text` without its whole trailing blank lines and the last line's break; the last content line keeps its bytes. */
function withoutTrailingBlankLines(text: string): string {
  const lines = text.split('\n');
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n').replace(/\r$/, '');
}

/**
 * A row (or a gap entry, see unownedGapText) without its owned fields: each `key:` line and, for a
 * `|`/`>` block or a quote that closes on a later line, that value's lines (apart from
 * ownedValueLines, whose spans it checks).
 */
function unownedText(text: string, keys: Iterable<string>): string {
  const block = String.raw`[|>][+-]?[ \t]*\r?\n([ \t]+)\S[^\n]*(?:\n\1[ \t]*\S[^\n]*)*`;
  const fold = String.raw`\r?\n[ \t]+(?=\S)`;
  const quoted = String.raw`(?:"(?:[^"\\\r\n]|\\.|\\?${fold})*"|'(?:[^'\r\n]|''|${fold})*')[ \t]*\r?$`;
  const owned = new RegExp(`^(?:${[...keys].join('|')}):[ \\t]*(?:${block}|${quoted}|[^\\n]*)\\n?`, 'gim');
  return withoutTrailingBlankLines(text.replace(owned, ''));
}

/** A gap entry without its report (`reason`, `severity`), its fields moved to the first column; the notes on the report's lines stay. */
function unownedGapText(entry: string): string {
  const column = entry.match(/^[ \t]*\S[ \t]*/)![0].length;
  const fields = ' '.repeat(column) + entry.slice(column);
  const lines = entry.split('\n');
  const notes = entryFieldLines(lines).flatMap((field, i) =>
    (field && ['reason', 'severity'].includes(field.key) ? splitNote(lines[i].slice(field.valueStart)).note.trim() || [] : []));
  return [unownedText(fields.replace(new RegExp(`^[ \\t]{${column}}`, 'gm'), ''), ['reason', 'severity']), ...notes].join('\n');
}

/** A list section's entries and its other non-blank lines (apart from sectionEntries, whose spans it checks). */
function listParts(body: string): { entries: string[]; rest: string } {
  const entries: string[] = [];
  const rest = body.replace(/\r(?=\n|$)/g, '').replace(/^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t][^\n]*(?:\n\1[ \t]+\S[^\n]*)*/gm, (entry) => {
    entries.push(entry);
    return '';
  });
  return { entries, rest: rest.replace(/\[none yet\]/g, '').split('\n').filter((line) => line.trim() !== '').join('\n') };
}

/** The items of `a` that `b` lacks, each copy counted. */
function missingFrom(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((item) => {
    const at = left.indexOf(item);
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
}

/** The non-blank lines of a `## Summary` body that are no count: fenced text included. */
function summaryNotes(body: string): string {
  const lines = body.split('\n').map((line) => line.replace(/\r$/, ''));
  const fenced = fencedLineSet(lines);
  const count = new RegExp(`^(?:[-*+][ \\t]+)?(?:${SUMMARY_KEYS.join('|')}):[ \\t]*(?:\\d+|\\[\\w*\\])?[ \\t]*$`, 'i');
  return lines.filter((line, i) => line.trim() !== '' && (fenced.has(i) || !count.test(line))).join('\n');
}

/** The level-2 sections the verb may add to a document that has none. */
const CREATED_SECTIONS = ['2 Summary', '2 Gaps', '2 Deferred Follow-Ups'];

/**
 * The check on the candidate document. The real readers (`phase uat-passed`, `audit-uat`, `uat
 * complete-session`) parse it once each; `was` is the input as validateRecordDocument read it. The
 * write goes ahead only when (a) test `n` reads back as recorded, (b) every other test, gap, parse
 * gap and row reads as in the input, (c) the raw `## Summary` count lines match the gate's items and
 * `## Current Test` shows the next pending test, (d) no fence or comment is left open and (e) no section was added (beyond the ones the verb
 * creates), repeated or hidden, and (f) no line of test `n`'s row, of Summary or of the two entry sections that
 * the verb does not own was lost. No reader returns `reported:` or `severity:`, so the owned fields are
 * read with audit-uat's field reader from the row the verb located; no reader reads `## Deferred
 * Follow-Ups`, so its entries are read with audit-uat's entry parser from the raw section. Any
 * failure refuses the write (`write_check_failed`); the file stays unchanged.
 */
function checkRecordCandidate(before: string, after: string, input: RecordUatResultInput, was: ReaderReadings = readAll(before)): void {
  const fail = (why: string, outside: number[] = []): never => {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.WRITE_CHECK_FAILED,
      `the document the verb would write does not read back as written (${why}); nothing was written`, { testsOutside: outside });
  };
  const n = input.test;
  const now = readAll(after);
  const deferred = input.result === 'skipped' && Boolean(input.deferred);
  const written = new Map(ownedRowLines(input).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
  // (a) Test n, as recorded: every reader's result, the gate's reason and deferral, audit-uat's item
  // (unless an issue's gap reads resolved, which audit-uat drops) and an issue's failed gap in both.
  for (const [name, reader] of READERS) {
    const found = rowsOf(now, reader, n);
    if (found.length !== 1 || found[0].result !== input.result) fail(`${describeReading(name, found)} after the write`);
  }
  const gate = now.gate.items.find((i) => i.test === n)!;
  if ((written.has('reason') && gate.reason !== written.get('reason')) || gate.deferred !== deferred) {
    fail(`phase uat-passed reads test ${n}'s reason as \`${gate.reason}\``);
  }
  const item = now.audit.items.find((i) => i.test === n && i.result === input.result);
  // audit-uat drops an issue whose gap it reads as resolved, so the excuse is its own reading.
  if (input.result !== 'pass' && !item && !(input.result === 'issue' && resolvedGapTests(after).has(n))) {
    fail(`audit-uat lists no \`${input.result}\` item for test ${n}`);
  }
  if (item && (item.reason !== written.get('reason') || item.blocked_by !== written.get('blocked_by') || (item.category === 'deferred') !== deferred)) {
    fail(`audit-uat reads test ${n} as ${JSON.stringify({ reason: item.reason, blocked_by: item.blocked_by, category: item.category })}`);
  }
  if (input.result === 'issue' && !(now.gate.gapEntries.some((e) => e.test === n && e.status === 'failed') && now.audit.items.some((i) => i.test === n && i.result.toLowerCase() === 'failed'))) {
    fail(`phase uat-passed and audit-uat do not both read a failed \`## Gaps\` entry for test ${n}`);
  }
  const locatedAfter = maskedTestRows(after).rows ?? [];
  const rowsIn = (text: string, rows: TestRowBlock[] | null): Map<number, string> =>
    new Map((rows ?? []).map((r) => [r.number, withoutTrailingBlankLines(text.slice(r.start, r.end))]));
  const [rowsBefore, rowsAfter] = [rowsIn(before, maskedTestRows(before).rows), rowsIn(after, locatedAfter)];
  const fields = clipBlockAtFirstFence(rowsAfter.get(n) ?? '');
  for (const key of ROW_OWNED_KEYS) {
    if (key !== 'result' && extractScalarField(fields, key) !== (written.get(key) ?? null)) fail(`test ${n}'s \`${key}:\` field reads differently`);
  }
  const report = input.result === 'issue' ? gapReport(input) : null;
  const gap = report && gapForReport(failedGaps(after, n), report);
  if (report && !(gap && carriesReport(gap.fields, report))) {
    fail(`the failed \`## Gaps\` entry for test ${n} that phase uat-passed reads does not hold the report`);
  }
  const followUps = (text: string): Array<Record<string, string>> =>
    splitGapsEntries(entrySection(text, DEFERRED_HEADING)?.body ?? '', DEFERRED_BULLET_MARKERS)
      .map((lines) => readEntryFields(lines, DEFERRED_BULLET_MARKERS).fields)
      .filter((f) => entryTest(f) === n);
  const [followUpsBefore, followUpsAfter] = [followUps(before), followUps(after)];
  const wasDeferred = was.gate.items.some((i) => i.test === n && i.deferred);
  const followUpOk = deferred
    ? followUpsAfter.some((f) => f.idea === serializeUatText(input.reason!).slice(1, -1) && /^\d{4}-\d{2}-\d{2}$/.test(entryValue(f, 'deferred_at') ?? ''))
    : followUpsAfter.length === followUpsBefore.length - (wasDeferred && followUpsBefore.length > 0 ? 1 : 0);
  if (!followUpOk) fail(`test ${n}'s \`## Deferred Follow-Ups\` entries read ${JSON.stringify(followUpsAfter)}`);
  // (b) Every other test, gap, parse gap and row, unchanged.
  const others = (v: ReaderReadings): string => JSON.stringify([
    v.gate.items.filter((i) => i.test !== n), v.gate.gapEntries.filter((e) => e.test !== n),
    ...[v.audit, v.completion].flatMap((r) => [r.rows.filter((x) => x.test !== n), r.items.filter((i) => i.test !== n), r.headingsSeen, r.shortfallBlocks]),
  ]);
  if (others(was) !== others(now)) fail('a reader reads another test, gap or parse gap differently than in the input');
  for (const [number, bytes] of rowsBefore) {
    if (number !== n && rowsAfter.get(number) !== bytes) fail(`test ${number}'s row changed`);
  }
  // (c) The Summary counts, as the raw text reads them, match the gate's items.
  const outside = testsOutside(locatedAfter, now.gate);
  if (outside.length > 0) fail(outsideMessage(outside), outside);
  const counts = tallyResults(now.gate.items.map((i) => i.result));
  const summary = textSection(after, SUMMARY_HEADING)?.body ?? '';
  for (const key of SUMMARY_KEYS) {
    const values = [...summary.matchAll(new RegExp(`^${key}:[ \\t]*(\\d+)[ \\t]*\\r?$`, 'gm'))].map((m) => Number(m[1]));
    if (values.length > 1) fail(`the \`## Summary\` section, read from the raw text, has more than one \`${key}:\` line; a fenced or commented-out one counts`);
    if (values.length !== 1 || values[0] !== counts[key]) fail(`the \`## Summary\` \`${key}:\` line, read from the raw text, does not read ${counts[key]}`);
  }
  // `## Current Test`, as `uat render-checkpoint` reads it, shows the next pending test.
  const { pending } = readRows(after);
  if (pending && maskedSection(after, CURRENT_TEST_HEADING)) {
    const expected = shownTest(pending);
    const { test: shown, problem } = readCurrentTest(normalizeLineEndings(after));
    if (!shown || shown.complete || shown.number !== expected.number || shown.name !== sanitizeForDisplay(expected.name)
      || shown.expected !== sanitizeForDisplay(expected.expected)) {
      fail(`\`## Current Test\` does not show test ${expected.number}, the next pending one${problem ? `: ${problem}` : ''}`);
    }
  }
  // (d) No unterminated fence or comment.
  if (now.gate.markdown.unterminatedFence || now.gate.markdown.unterminatedComment) fail('an unterminated code fence or HTML comment');
  // (e) The same sections: the input's column-0 headings, plus at most one of each created section.
  const headings = (text: string): string[][] => [text, blankIndentedFenceDelimiters(text)]
    .map((t) => tokenizeHeadings(t).filter((h) => isColumnZeroHeading(text, h)).map((h) => `${h.level} ${h.text.trim()}`));
  const [a, b] = [headings(before), headings(after)];
  a.forEach((input0, v) => {
    const added = b[v].filter((h) => CREATED_SECTIONS.includes(h) && !input0.includes(h));
    if (new Set(added).size !== added.length || JSON.stringify(b[v].filter((h) => !added.includes(h))) !== JSON.stringify(input0)) {
      fail('its headings differ from the input\'s: a section was added, repeated or hidden');
    }
  });
  // (f) What the verb does not own around what it rewrote.
  if (unownedText(rowsBefore.get(n) ?? '', ROW_OWNED_KEYS) !== unownedText(rowsAfter.get(n) ?? '', ROW_OWNED_KEYS)) fail(`text of test ${n}'s row that the verb does not own changed`);
  const sections = (heading: HeadingPredicate): string[] =>
    [before, after].map((text) => maskedSection(text, heading)?.section.body ?? '');
  const [notesBefore, notesAfter] = sections(SUMMARY_HEADING).map(summaryNotes);
  if (notesBefore !== notesAfter) fail('text of the `## Summary` section that the verb does not own changed');
  const wasIssue = was.gate.items.some((i) => i.test === n && i.result === 'issue');
  // An issue removes a gap only to put its new report in the gap's place (or, on `--replace`, when the
  // test had several); any other result removes the failed gaps of the issue it replaces.
  const replaceable = wasIssue ? Infinity : 0;
  const gapsRemovable = input.result !== 'issue' ? replaceable : failedGaps(before, n).length > 0 ? Math.max(1, replaceable) : 0;
  // A failed gap the gate reads is updated, never replaced by an entry of its own.
  const updates = input.result === 'issue' && was.gate.gapEntries.some((e) => e.test === n && e.status === 'failed');
  for (const [heading, title, mayRemove, mayAdd] of [
    [GAPS_HEADING, 'Gaps', gapsRemovable, input.result === 'issue' ? 1 : 0],
    [DEFERRED_HEADING, 'Deferred Follow-Ups', wasDeferred ? 1 : 0, deferred ? 1 : 0],
  ] as const) {
    const [a, b] = sections(heading).map(listParts);
    const [removed, added] = [missingFrom(a.entries, b.entries), missingFrom(b.entries, a.entries)];
    const ofTestN = new RegExp(`\\btest:[\\s*"'[]*${n}\\b`, 'i');
    if (a.rest !== b.rest || removed.length > mayRemove || added.length > mayAdd || ![...removed, ...added].every((e) => ofTestN.test(e))) {
      fail(`text of the \`## ${title}\` section that the verb does not own changed`);
    }
    if (title === 'Gaps' && updates && !added.every((e) => removed.some((old) => unownedGapText(old) === unownedGapText(e)))) {
      fail(`test ${n}'s gap differs in more than its report`);
    }
  }
}

/**
 * #6390 — pure core of `uat.record-result`: the document after recording one
 * result, or a `UatRecordRefusal`. `changed: false` returns `content` itself
 * (nothing is written, not even `updated`).
 */
function recordUatResult(
  content: string,
  input: RecordUatResultInput,
  options: { clock?: Clock } = {},
): RecordUatResultOutcome {
  const clock = options.clock ?? realClock;
  validateRecordInput(input);
  const n = input.test;
  const { target, block, maskedBlock, row, readings } = validateRecordDocument(content, n);
  const newLines = ownedRowLines(input);

  const oldText = new Map([...row.owned].map(([key, { start, end }]) => [key, row.lines.slice(start, end).join('\n').replace(/\r$/, '')]));
  const newText = new Map(newLines.map((l) => [l.slice(0, l.indexOf(':')), l] as [string, string]));
  const rowEqual = oldText.size === newText.size && [...newText].every(([k, v]) => oldText.get(k) === v);
  if (!rowEqual && row.resultToken !== 'pending' && !input.replace) {
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.NOT_PENDING,
      `test ${n} already reads \`result: ${row.resultToken}\`; pass --replace to change a recorded result`);
  }

  const followUps = (text: string): SectionEntry[] => sectionEntries(text, DEFERRED_HEADING, true).filter((e) => entryTest(e.fields) === n);
  const refuseDiagnosed = (gaps: SectionEntry[]): void => {
    if (gaps.every((e) => isUndiagnosedGap(e.fields))) return;
    throw new UatRecordRefusal(UAT_RECORD_REFUSAL.GAP_NOT_REMOVABLE,
      `test ${n}'s gap is already diagnosed; close it through gap closure (\`plan-phase --gaps\`) instead of recording another result over it`);
  };
  const report = input.result === 'issue' ? gapReport(input) : null;
  let next = content;
  if (!rowEqual) {
    // The row is rewritten first, at offsets taken from `content`; the entries are then found
    // again in the rewritten text, so a section before `## Tests` cannot shift the row's offsets.
    const oldReason = oldText.get('reason')?.replace(/^reason:[ \t]*/i, '') ?? '';
    next = content.slice(0, target.start) + rewriteRow(row, newLines, documentEol(content)) + content.slice(target.end);
    if (row.resultToken === 'skipped' && DEFERRED_REASON_RE.test(oldReason)) {
      // The deferral's own entry has its idea; any other could be a follow-up of its own.
      // It is matched exactly: a looser match could take a follow-up that only resembles it, or
      // drop the note after its idea.
      const idea = oldReason.trim().replace(/^(["'])(.*)\1$/, '$2').replace(DEFERRED_REASON_RE, '').replace(/^:? ?/, '');
      const entries = followUps(next);
      const own = entries.find((e) => e.fields.idea === idea && !e.notes.idea);
      if (!own && entries.length > 0) {
        throw malformedSection(UAT_RECORD_CAUSE.NO_MATCHING_ENTRY,
          `test ${n} has ${entries.length > 1 ? `${entries.length} entries` : 'an entry'} in \`## Deferred Follow-Ups\`, but none with the deferral's idea; first set \`idea: "${idea}"\` in the entry that is the deferral's or, if none is, add an entry with \`- test: ${n}\` and that idea`);
      }
      next = removeSectionEntries(next, DEFERRED_HEADING, own ? [own] : [], false);
    }
  }
  if (row.resultToken === 'issue' && input.replace) {
    // From issue to issue, the same report included, one gap stays for the report (gapForReport); any
    // other result removes them all. A diagnosed or resolved gap is never removed.
    const failed = failedGaps(next, n);
    const kept = report && gapForReport(failed, report);
    const removed = failed.filter((e) => e !== kept);
    refuseDiagnosed(removed);
    next = removeSectionEntries(next, GAPS_HEADING, removed, true);
  }

  // The outcome's own entry: written when the test has none (a repeat of the same result is a no-op).
  let gapId: string | null = null;
  if (input.result === 'skipped' && input.deferred) {
    const idea = serializeUatText(input.reason!);
    const entries = followUps(next);
    if (!entries.some((e) => e.fields.idea === idea.slice(1, -1))) {
      next = appendSectionEntry(next, DEFERRED_HEADING, 'Deferred Follow-Ups', [
        `- test: ${n}`, `  idea: ${idea}`, `  deferred_at: ${clock.localToday()}`,
      ]);
    }
  } else if (report) {
    // Gap planning reads the gap, not the row, so a failed gap that is still there has to hold this report.
    const failed = failedGaps(next, n);
    const own = gapForReport(failed, report);
    if (own) {
      gapId = entryValue(own.fields, 'gap_id') || null;
      if (!carriesReport(own.fields, report)) {
        const readable = failed.filter((e) => e.readable);
        refuseDiagnosed(readable);
        if (readable.length > 1) {
          const replaceHelps = row.resultToken === 'issue' && failed.every((e) => isUndiagnosedGap(e.fields));
          throw malformedSection(UAT_RECORD_CAUSE.SEVERAL_GAPS,
            `test ${n} has ${readable.length} failed gaps and none holds this report; leave the one it belongs to by hand first${replaceHelps ? ', or pass --replace to keep the first' : ''}`);
        }
        next = writeGapReport(next, own, report);
      }
    } else if (failed.length > 0) {
      throw malformedSection(UAT_RECORD_CAUSE.UNREADABLE_GAP,
        `phase uat-passed does not read test ${n}'s failed gap; by hand first, move it out of its code fence, or write it as \`uat.record-result\` does: its \`- \` at the first column, the fields indented by two spaces, nothing after \`status: failed\``);
    } else {
      const gaps = sectionEntries(next, GAPS_HEADING, false);
      const forTest = gaps.filter((e) => entryTest(e.fields) === n);
      if (!input.phaseNum) {
        throw new UatRecordRefusal(UAT_RECORD_REFUSAL.NO_PHASE_NUMBER,
          'the UAT filename carries no phase number for the gap id (expected `{phase}-UAT.md`)');
      }
      // A commented-out `gap_id:` is taken too: a reader that does not strip comments must
      // never see two entries with one id. A reply's text never reserves one.
      const comments = scanHtmlComments(next).spans.map((c) => next.slice(c.start, c.end)).join('\n');
      const taken = new Set([
        ...gaps.map((e) => entryValue(e.fields, 'gap_id')),
        ...[...comments.matchAll(/gap_id:[ \t]*["']?([\w.-]+)["']?/g)].map((m) => m[1]),
      ]);
      const base = `G-${input.phaseNum}-${n}`;
      const regression = forTest.some((e) => leadingStatusKeyword(entryValue(e.fields, 'status')) === 'resolved');
      gapId = base;
      if (regression || taken.has(base)) {
        let k = 2;
        while (taken.has(`${base}-r${k}`)) k += 1;
        gapId = `${base}-r${k}`;
      }
      next = appendSectionEntry(next, GAPS_HEADING, 'Gaps', [
        `- gap_id: ${gapId}`,
        `  truth: ${serializeExpected(rowExpected(block, maskedBlock) ?? '')}`,
        '  status: failed',
        `  reason: ${report.reason}`,
        `  severity: ${report.severity}`,
        `  test: ${n}`,
        '  artifacts: []',
        '  missing: []',
      ]);
    }
  }

  if (next === content) {
    const { summary, pending } = readRows(content);
    return { changed: false, content, gapId, summary, nextTest: pending ? { number: pending.number!, name: pending.name! } : null };
  }

  const { summary, pending } = readRows(next);
  next = writeSummary(next, summary);
  const fm = extractFrontmatter(next) as Record<string, unknown>;
  if (frontmatterBlockBounds(next) && ['complete', 'partial', 'diagnosed'].includes(String(fm.status))) {
    try {
      next = spliceFrontmatter(next, { ...fm, status: 'testing' });
    } catch (err) {
      if (!isFrontmatterWriteRefusal(err)) throw err;
      throw new UatRecordRefusal(UAT_RECORD_REFUSAL.FRONTMATTER_UNPARSEABLE, `the frontmatter cannot be rewritten: ${(err as Error).message}`);
    }
  }
  if (pending) next = writeCurrentTest(next, pending);
  next = setFrontmatterUpdated(next, clock.nowIso());
  checkRecordCandidate(content, next, input, readings);
  return { changed: true, content: next, gapId, summary, nextTest: pending ? { number: pending.number!, name: pending.name! } : null };
}

/** The phase number a `{phase}-UAT.md` filename carries (`05-UAT.md` → `05`), or null. */
function phaseNumFromUatFile(filePath: string): string | null {
  const base = phaseIdMod.stripProjectCodePrefix(path.basename(filePath));
  const m = base.match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})-`, 'i'));
  return m ? m[1] : null;
}

/** The most a `--reason-file` may hold: far more than a reply, small enough to read whole. */
const REASON_FILE_MAX_BYTES = 64 * 1024;

/**
 * The text of a `--reason-file`: a regular file (a link is followed to its target) of at most
 * REASON_FILE_MAX_BYTES, read without blocking (a FIFO or device is refused, never opened for a
 * blocking read), decoded as strict UTF-8 with a leading byte order mark and every trailing line
 * break dropped. Undecodable bytes, UTF-16 and NULs are refused, as is a file with no text.
 */
function readReasonFile(filePath: string, fail: (cause: UatRecordCauseValue, why: string) => never): string {
  let bytes: Buffer | null;
  try {
    bytes = capabilityLedger.readSmallRegularFileBuffer(filePath, REASON_FILE_MAX_BYTES);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EISDIR' || code === 'ENXIO') return fail(UAT_RECORD_CAUSE.REASON_FILE_NOT_REGULAR, 'is not a regular file');
    if (code === 'EFBIG') return fail(UAT_RECORD_CAUSE.REASON_FILE_TOO_LARGE, `is larger than ${REASON_FILE_MAX_BYTES} bytes`);
    return fail(UAT_RECORD_CAUSE.REASON_FILE_UNREADABLE, `cannot be read: ${code ?? (err as Error).message}`);
  }
  if (bytes === null) return fail(UAT_RECORD_CAUSE.REASON_FILE_NOT_FOUND, 'was not found');
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? bytes.subarray(3) : bytes);
  } catch {
    return fail(UAT_RECORD_CAUSE.REASON_FILE_NOT_TEXT, 'is not UTF-8 text');
  }
  if (text.includes('\0')) return fail(UAT_RECORD_CAUSE.REASON_FILE_NOT_TEXT, 'is not UTF-8 text (it holds a NUL byte)');
  text = text.replace(/(?:\r?\n)+$/, '');
  if (text.trim() === '') return fail(UAT_RECORD_CAUSE.REASON_FILE_EMPTY, 'is empty');
  return text;
}

/**
 * CLI handler (#6390): `uat.record-result <uat-path> <N> --result <outcome>
 * [--reason T] [--deferred] [--blocked-by TAG] [--severity S] [--replace]
 * [--commit [--message M]]`. A refusal writes nothing; `--commit` commits only
 * the UAT file (honoring `commit_docs`).
 */
function cmdUatRecordResult(
  ctx: ProjectContext,
  uatPathArg: string | undefined,
  testArg: string | undefined,
  options: {
    result?: string | null; reason?: string | null; reasonFile?: string | null; deferred?: boolean; blockedBy?: string | null;
    severity?: string | null; replace?: boolean; commit?: boolean; message?: string | null; argv?: string[];
  },
  raw: boolean,
): void {
  const usage: UatRecordRefusalValue[] = [UAT_RECORD_REFUSAL.INVALID_UAT_PATH, UAT_RECORD_REFUSAL.INVALID_FLAGS, UAT_RECORD_REFUSAL.INVALID_TEST_NUMBER];
  const refuse = (refusal: UatRecordRefusalValue, message: string, { cause, testsOutside: outside = [] }: RefusalDetails = {}): never =>
    error(`uat.record-result: ${message}`, usage.includes(refusal) ? ERROR_REASON.USAGE : ERROR_REASON.UNKNOWN,
      { refusal, ...(cause ? { cause } : {}), ...(outside.length > 0 ? { tests_outside_section: outside } : {}) });
  const form = 'use uat.record-result <uat-path> <N> --result <outcome>';
  // A flag in the file's place means the file is missing; a file whose name starts with -- is given as ./--name.
  if (!uatPathArg || uatPathArg.startsWith('--')) refuse(UAT_RECORD_REFUSAL.INVALID_UAT_PATH, `UAT file required: ${form}`);
  if (!testArg || !/^\d{1,9}$/.test(testArg) || parseInt(testArg, 10) === 0) {
    refuse(UAT_RECORD_REFUSAL.INVALID_TEST_NUMBER, `the test number must be a positive integer, got ${formatDiagnosticToken(String(testArg))}`);
  }
  const flagArgs = (options.argv ?? []).slice(4);
  const isFlag = (tok: string, f: string): boolean => tok === `--${f}` || (RECORD_VALUE_FLAGS.includes(f) && tok.startsWith(`--${f}=`));
  const repeated = [...RECORD_VALUE_FLAGS, ...RECORD_BOOLEAN_FLAGS]
    .filter((f) => flagArgs.filter((a) => isFlag(a, f)).length > 1);
  if (repeated.length > 0) {
    refuse(UAT_RECORD_REFUSAL.INVALID_FLAGS, `each flag may be given once: ${repeated.map((f) => `--${f}`).join(', ')}`, { cause: UAT_RECORD_CAUSE.REPEATED_FLAG });
  }
  // A value flag present without a value is refused, never read as absent: `--reason --commit` must not
  // record a reasonless row and then commit it (the parser reads the value as null and --commit as a flag).
  flagArgs.forEach((tok, i) => {
    for (const f of RECORD_VALUE_FLAGS) {
      const value = tok === `--${f}` ? flagArgs[i + 1] : tok.startsWith(`--${f}=`) ? tok.slice(f.length + 3) : null;
      if (value === null) continue;
      if (value === undefined || value.trim() === '' || (tok === `--${f}` && value.startsWith('--'))) {
        refuse(UAT_RECORD_REFUSAL.INVALID_FLAGS,
          `--${f} needs a value; a value that starts with -- needs the = form, e.g. --${f}=<text>`, { cause: UAT_RECORD_CAUSE.MISSING_VALUE });
      }
    }
  });
  if (options.result === null || options.result === undefined) refuse(UAT_RECORD_REFUSAL.INVALID_FLAGS, `--result required: ${form}`);
  if (options.message !== null && options.message !== undefined && !options.commit) {
    refuse(UAT_RECORD_REFUSAL.INVALID_FLAGS, '--message only applies with --commit');
  }
  // --reason-file: the reason is the file's text, so a user's reply reaches the verb as data and never
  // passes through a shell.
  let reason = options.reason;
  if (options.reasonFile !== null && options.reasonFile !== undefined) {
    if (reason !== null && reason !== undefined) refuse(UAT_RECORD_REFUSAL.INVALID_FLAGS, 'give --reason or --reason-file, not both');
    reason = readReasonFile(path.resolve(ctx.projectRoot, options.reasonFile), (cause, why) =>
      refuse(UAT_RECORD_REFUSAL.INVALID_FLAGS, `--reason-file ${formatDiagnosticToken(options.reasonFile!)} ${why}`, { cause }));
  }
  let resolvedPath: string;
  let content: string;
  try {
    resolvedPath = requirePlanningArtifactPath(ctx, uatPathArg!, 'UAT file', PathAcceptance.AbsoluteInsideRoot).resolved;
    content = fs.readFileSync(resolvedPath, 'utf-8');
  } catch (err) {
    // Outside the project, a directory, or unreadable: the containment check throws a plain Error.
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? refuse(UAT_RECORD_REFUSAL.UAT_FILE_NOT_FOUND, `UAT file not found: ${formatDiagnosticToken(uatPathArg!)}`)
      : refuse(UAT_RECORD_REFUSAL.INVALID_UAT_PATH, `cannot use ${formatDiagnosticToken(uatPathArg!)}: ${(err as Error).message}`);
  }
  const n = parseInt(testArg!, 10);
  const phaseNum = phaseNumFromUatFile(resolvedPath);

  let outcome: RecordUatResultOutcome;
  try {
    outcome = recordUatResult(content, {
      test: n,
      result: options.result ?? '',
      reason,
      deferred: options.deferred === true,
      blockedBy: options.blockedBy,
      severity: options.severity,
      replace: options.replace === true,
      phaseNum,
    });
  } catch (err) {
    if (!(err instanceof UatRecordRefusal)) throw err;
    return refuse(err.refusal, err.message, err.details);
  }

  const envelope: Record<string, unknown> = { test: n, result: options.result, changed: outcome.changed };
  if (outcome.gapId) envelope.gap_id = outcome.gapId;
  envelope.summary = outcome.summary;
  envelope.next_test = outcome.nextTest;
  if (outcome.changed) {
    try {
      // A rename would replace a read-only file; a plain write refuses it.
      fs.accessSync(resolvedPath, fs.constants.W_OK);
      platformWriteSync(resolvedPath, outcome.content, { atomic: true, verbatim: true });
    } catch (err) {
      return refuse(UAT_RECORD_REFUSAL.WRITE_FAILED, `could not write ${formatDiagnosticToken(uatPathArg!)}: ${(err as Error).message}`);
    }
  }
  if (options.commit) {
    // Also when nothing was written: the commit of the run that wrote it may have failed.
    const relPath = toPosixPath(path.relative(ctx.projectRoot, resolvedPath));
    const message = options.message || `test(${phaseNum ?? relPath}): record UAT test ${n}`;
    Object.assign(envelope, commitUatFile(ctx, relPath, message));
  }
  output(envelope, raw);
}

// ─── parseCurrentTest ─────────────────────────────────────────────────────────

/** What `## Current Test` holds: a test, or why it cannot be read (`unstructured` when it has none of the fields). */
interface CurrentTestReading {
  test?: CurrentTest;
  problem?: string;
  unstructured?: boolean;
}

/** Read `## Current Test` of a document with normalized line endings. */
function readCurrentTest(content: string): CurrentTestReading {
  // Use the seam to locate the ## Current Test section (ADR-1372 T5).
  // HTML-comment stripping within the section body is UAT-specific, so we keep
  // the comment removal caller-side after extracting the body.
  const currentTestSection = textSection(content, CURRENT_TEST_HEADING);
  if (!currentTestSection) return { problem: 'UAT file is missing a Current Test section' };

  // Remove the leading HTML comments (UAT-specific document structure; uat.record-result keeps every comment there)
  const section = currentTestSection.body.replace(/^(?:\s*<!--[\s\S]*?-->)+\s*\n?/, '').trimEnd();
  if (!section.trim()) return { problem: 'Current Test section is empty' };

  const numberMatch = section.match(/^number:\s*(\d+)\s*$/m);
  // The marker is a line of its own; inside a test's `expected:` it is that test's text.
  if (/^\[testing complete\]/im.test(section) || (!numberMatch && /\[testing complete\]/i.test(section))) {
    return { test: { complete: true } };
  }

  const nameMatch = section.match(/^name:\s*(.+)\s*$/m);
  const expectedBlockMatch = section.match(/^expected:\s*\|\n([\s\S]*?)(?=^\w[\w-]*:\s)/m)
    || section.match(/^expected:\s*\|\n([\s\S]+)/m);
  const expectedInlineMatch = section.match(/^expected:\s*(.+)\s*$/m);

  if (!numberMatch || !nameMatch || (!expectedBlockMatch && !expectedInlineMatch)) {
    if (!numberMatch && !nameMatch && !expectedBlockMatch && !expectedInlineMatch) {
      return { problem: 'Current Test section is non-structured and no pending UAT test remains to resume', unstructured: true };
    }
    return { problem: 'Current Test section is malformed' };
  }

  let expected: string;
  if (expectedBlockMatch) {
    expected = expectedBlockMatch[1]
      .split('\n')
      .map((line: string) => line.replace(/^ {2}/, ''))
      .join('\n')
      .trim();
  } else {
    expected = expectedInlineMatch![1].trim();
  }

  return {
    test: {
      complete: false,
      number: parseInt(numberMatch[1], 10),
      name: sanitizeForDisplay(nameMatch[1].trim()),
      expected: sanitizeForDisplay(expected),
    },
  };
}

function parseCurrentTest(content: string): CurrentTest {
  // #3707-CR: this is the render-checkpoint path's own independent ingress
  // into `tokenizeHeadings` (via the `parseFirstPendingTest` fallback below),
  // separate from `parseUatItemsWithStats`'s. Normalize here too, ONCE, so a
  // lone-CR document cannot hide its first pending row from this path either
  // — see `normalizeLineEndings` for why.
  content = normalizeLineEndings(content);
  const { test, problem, unstructured } = readCurrentTest(content);
  return test ?? (unstructured ? parseFirstPendingTest(content) : null) ?? error(problem!);
}

function parseFirstPendingTest(content: string): CurrentTest | null {
  // Use the seam to locate the ## Tests section (ADR-1372 T5).
  const testsSection = textSection(content, TESTS_HEADING);
  if (!testsSection) {
    return null;
  }

  const sectionBody = testsSection.body;

  // Within the Tests section body, find ### N. Name sub-headings.
  // tokenizeHeadings operates on the section body as a standalone document,
  // filtering to level-3 headings matching the UAT-specific "N. Name" pattern.
  // The UAT-specific item parsing (number extraction, result parsing) stays caller-side.
  //
  // #3078 blocker (same exposure as `parseUatItemsWithStats`): only a COLUMN-0
  // heading is a test row — see `isColumnZeroHeading`. A `### N.` line indented
  // <= 3 spaces INSIDE an `expected: |` value is value text, and must not
  // register as a phantom heading and steal the real row's `result:` token.
  //
  // #3078 follow-up: tokenize a copy with the DELIMITER LINES of every
  // wholly-INDENTED fenced block blanked out first (bodies untouched — column
  // 0 is structure, indentation is content) — see
  // `blankIndentedFenceDelimiters`. Without this, an
  // indented ` ``` ` opener inside an `expected: |` value still reads as a
  // real fence to `tokenizeHeadings` (CommonMark tolerates 1-3 leading
  // spaces), which then hides every heading up to the next matching closer —
  // including a later, genuinely column-0 `### N.` row.
  //
  // #3078 round-5 MAJOR: the row predicate is `isTestRowHeadingText`, the ONE
  // shared helper `parseUatItemsWithStats` uses. It previously read
  // `/^\d+\.\s+/` here while the audit path read `/^\d+\.(?!\d)/`, so
  // `### 3.Foo` WAS a row on one path and was NOT on the other — two parse
  // paths in one module disagreeing about the same grammar.
  const subHeadings = tokenizeHeadings(blankIndentedFenceDelimiters(sectionBody)).filter(
    (h) => h.level === 3 && isTestRowHeadingText(h.text) && isColumnZeroHeading(sectionBody, h),
  );

  for (let i = 0; i < subHeadings.length; i += 1) {
    const current = subHeadings[i];
    const next = subHeadings[i + 1];
    // Slice the block for this sub-test from the RAW section body text
    const block = next
      ? sectionBody.slice(current.offset, next.offset)
      : sectionBody.slice(current.offset);

    // #6390: the same token uat.record-result counts as pending (`result: pending  # waiting` included).
    if (!block.split('\n').some((line) => resultLineToken(line) === 'pending')) {
      continue;
    }

    // Extract the UAT-specific number and name from the heading text via the
    // SAME `parseTestRowHeadingText` seam the audit path uses (#3078 round-5
    // MAJOR) — a name-mandatory `/^(\d+)\.\s+(.+)$/` here would have `continue`d
    // past exactly the `### 3.` / `### 3.Foo` shapes the shared predicate just
    // admitted, reintroducing the divergence one line below the fix.
    const headingParts = parseTestRowHeadingText(current.text);
    if (!headingParts) continue;
    const testNumber = headingParts.number;
    const testName = headingParts.name;

    // #3078 blocker: clip the block at its first fence opener before handing
    // it to `parseExpectedFromTestBlock`, so a raw read cannot reach into
    // fence-hidden content — including a LATER row's own `expected:` line.
    const expected = parseExpectedFromTestBlock(clipBlockAtFirstFence(block));
    if (!expected) {
      error(`Pending UAT test ${testNumber} is missing an expected field`);
    }

    return {
      complete: false,
      number: testNumber,
      name: sanitizeForDisplay(testName),
      expected: sanitizeForDisplay(expected),
    };
  }

  return null;
}

/**
 * CRLF (#3078, found while hardening the scalar reader): the opener pattern
 * demanded a BARE `\n` immediately after the `|`, so on a CRLF document
 * `expected: |\r\n` never matched the block-scalar arm at all — control fell
 * through to the INLINE arm, which happily captured the pipe character itself
 * and published `expected: "|"`, discarding the entire multi-line value with no
 * trace. `\r?` on the opener plus a per-line `\r` strip on the body fixes it.
 * `(?:[1-9][+-]?|[+-][1-9]?)?` additionally admits the `|-` / `|+` chomping
 * indicators AND the explicit indentation indicator (`|2`, `|2-`, `|-2`, ...,
 * in either order per the YAML header grammar), keeping this reader in step
 * with the column-0 heading rule (an indented heading inside a scalar body is
 * otherwise a `expected: |-` or `expected: |2` value would be structurally
 * masked but then read as the literal string `"|-"` / `"|2"` by the same
 * fall-through.
 *
 * `[|>]` (#3078 follow-up): the `>` FOLDED-scalar family (`>`, `>-`, `>+`,
 * `>2`, `>2+`, ...) hit the exact same fall-through as the CRLF/`|-`/`|+`
 * bugs above — the opener only ever matched `|`, so `expected: >` fell to the
 * inline arm and published the literal `">"` as the value, discarding the
 * whole scalar. The opener character is now captured (group 1) so the caller
 * can apply YAML's fold semantics for `>` while leaving `|` untouched.
 *
 * TRAILING COMMENT (#3078 round-6 MINOR 1): YAML permits a comment after a
 * block-scalar header — `expected: | # sample`, `reason: >- # note` are both
 * legal and open a scalar exactly as the bare forms do. The grammar was
 * `$`-anchored immediately after the indicator, so those headers matched
 * NEITHER `extractScalarField`'s opener (the value silently fell through to
 * the inline arm and published the literal `"|"`) NOR
 * `ANY_KEY_SCALAR_HEADER_LINE_RE` (so `countUnattributedIndentedRows` treated
 * the scalar's own indented body heading as an unattributed lost row — a FALSE
 * parse gap). `(?:#[^\r\n]*)?` closes both at the single shared source.
 */
const SCALAR_HEADER_BODY = String.raw`[ \t]*([|>])(?:[1-9][+-]?|[+-][1-9]?)?[ \t]*(?:#[^\r\n]*)?`;
/** #6390: a value (the text after its `key:`) that is a block-scalar header. */
const SCALAR_HEADER_RE = new RegExp(`^${SCALAR_HEADER_BODY}$`);

/**
 * Build the block-scalar HEADER grammar for an arbitrary `key:` — the ONE
 * source shared by `expected:`, `reason:` and `blocked_by:` (#3078 MINOR 2:
 * `reason:`/`blocked_by:` previously had no block-scalar grammar of their own
 * at all, and silently published the literal `"|"` / `">"` for a `|`/`>`
 * value, discarding it). A key is always a hardcoded literal at each call
 * site in this module (never untrusted input), so no escaping is needed.
 */
function scalarHeaderFor(key: string): string {
  return String.raw`${key}:${SCALAR_HEADER_BODY}`;
}

/**
 * ANY key's block-scalar HEADER line (#3078 MINOR 1), matched against ONE
 * already-CR-stripped source line instead of against a multi-line block.
 * Derived from the SAME `SCALAR_HEADER_BODY` source `scalarHeaderFor` uses
 * so the opener grammars (`|`, `|-`, `|+`, `|2`, `|-2`, `>`, `>-`, `>+`, `>2+`,
 * ...) cannot drift between them — the generative-divergence class this repo
 * pins elsewhere.
 *
 * `countUnattributedIndentedRows` walks back from an indented `### N.`-shaped
 * line to the nearest preceding column-0 line and asks whether THAT line
 * opened a block scalar that still owns the indented line as its body.
 * Testing only an `expected:`-ONLY grammar there meant an indented
 * heading-shaped line inside ANY OTHER block scalar — `reported: |`
 * (templates/UAT.md), `reason: |`, a verbatim user response containing
 * `  ### 9. Section Nine` — was miscounted as a lost row even though nothing
 * is missing. YAML's indentation rule (any column-0 line terminates a scalar)
 * does not care WHICH key opened the scalar, only that a `[|>]`-family opener
 * did, so the walk-back only needs to recognise the opener grammar, not the
 * specific key.
 */
const ANY_KEY_SCALAR_HEADER_LINE_RE = new RegExp(String.raw`^[A-Za-z_][\w-]*:${SCALAR_HEADER_BODY}$`);

/**
 * Apply YAML FOLDED-scalar (`>`) line-joining to an already-dedented,
 * CRLF-stripped block-scalar body: lines within a paragraph (no blank line
 * between them) join with a single space; a blank line between paragraphs
 * becomes a literal `\n` in the result. `|` (LITERAL) bodies are returned
 * unchanged — folding is `>`-only.
 */
function foldScalarBody(body: string): string {
  const lines = body.split('\n');
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line === '') {
      paragraphs.push(current.join(' '));
      current = [];
    } else {
      current.push(line);
    }
  }
  paragraphs.push(current.join(' '));
  return paragraphs.join('\n');
}

/**
 * Extract a YAML-lite `key:` field's value from `block` — block-scalar
 * (`|`/`>` family, dedented and, for `>`, YAML-folded) OR plain inline.
 * Generalized from the `expected:`-only reader (#3078 MINOR 2) so `reason:`
 * and `blocked_by:` — which previously had NO block-scalar grammar at all and
 * silently published the literal `"|"` / `">"` for a multi-line value,
 * discarding it — go through the exact same opener grammar and fold
 * semantics instead of a third, hand-rolled dialect.
 */
function extractScalarField(block: string, key: string): string | null {
  const opener = String.raw`^${scalarHeaderFor(key)}\r?\n`;
  const blockMatch = block.match(new RegExp(`${opener}([\\s\\S]*?)(?=^\\w[\\w-]*:\\s)`, 'm'))
    || block.match(new RegExp(`${opener}([\\s\\S]+)`, 'm'));
  if (blockMatch) {
    const openerChar = blockMatch[1];
    const dedented = blockMatch[2]
      .split('\n')
      .map((line: string) => line.replace(/\r$/, '').replace(/^ {2}/, ''))
      .join('\n')
      .trim();
    return openerChar === '>' ? foldScalarBody(dedented) : dedented;
  }

  const inlineMatch = block.match(new RegExp(String.raw`^${key}:\s*(.+)\s*$`, 'm'));
  return inlineMatch ? inlineMatch[1].trim() : null;
}

function parseExpectedFromTestBlock(block: string): string | null {
  return extractScalarField(block, 'expected');
}

// ─── buildCheckpoint ──────────────────────────────────────────────────────────
//
// Localized frame strings (#2402): the checkpoint banner + instruction line are
// the byte-for-byte block verify-work.md reprints verbatim, so the model can't
// translate it after the fact — the frame must already be in `response_language`
// when this function returns it. Bounded table with an ENGLISH FALLBACK for
// unset/unrecognized languages keeps the default path byte-identical.

interface CheckpointFrame {
  banner: string;
  instruction: string;
  direction?: 'rtl';
}

const CHECKPOINT_FRAMES: Record<string, CheckpointFrame> = {
  english: {
    banner: 'CHECKPOINT: Verification Required',
    instruction: 'Type `pass` or describe what\'s wrong.',
  },
  spanish: {
    banner: 'PUNTO DE CONTROL: Verificación requerida',
    instruction: 'Escribe `pass` o describe qué está mal.',
  },
  french: {
    banner: 'POINT DE CONTRÔLE : Vérification requise',
    instruction: 'Tapez `pass` ou décrivez ce qui ne va pas.',
  },
  german: {
    banner: 'KONTROLLPUNKT: Überprüfung erforderlich',
    instruction: 'Gib `pass` ein oder beschreibe, was nicht stimmt.',
  },
  portuguese: {
    banner: 'PONTO DE VERIFICAÇÃO: Verificação necessária',
    instruction: 'Digite `pass` ou descreva o que está errado.',
  },
  japanese: {
    banner: 'チェックポイント: 検証が必要です',
    instruction: '`pass` と入力するか、問題点を説明してください。',
  },
  chinese: {
    banner: '检查点：需要验证',
    instruction: '输入 `pass` 或描述问题所在。',
  },
  korean: {
    banner: '체크포인트: 검증 필요',
    instruction: '`pass`를 입력하거나 문제를 설명하세요.',
  },
  italian: {
    banner: 'PUNTO DI CONTROLLO: Verifica richiesta',
    instruction: 'Digita `pass` o descrivi cosa non va.',
  },
  dutch: {
    banner: 'CONTROLEPUNT: Verificatie vereist',
    instruction: 'Typ `pass` of beschrijf wat er mis is.',
  },
  polish: {
    banner: 'PUNKT KONTROLNY: Wymagana weryfikacja',
    instruction: 'Wpisz `pass` lub opisz, co jest nie tak.',
  },
  russian: {
    banner: 'КОНТРОЛЬНАЯ ТОЧКА: требуется проверка',
    instruction: 'Введите `pass` или опишите, что не так.',
  },
  ukrainian: {
    banner: 'КОНТРОЛЬНА ТОЧКА: потрібна перевірка',
    instruction: 'Введіть `pass` або опишіть, що не так.',
  },
  turkish: {
    banner: 'KONTROL NOKTASI: Doğrulama gerekli',
    instruction: '`pass` yazın veya sorunu açıklayın.',
  },
  hindi: {
    banner: 'चेकपॉइंट: सत्यापन आवश्यक',
    instruction: '`pass` लिखें या बताएं कि क्या गलत है।',
  },
  arabic: {
    banner: 'نقطة تحقق: المراجعة مطلوبة',
    instruction: 'اكتب `pass` أو صف المشكلة.',
    direction: 'rtl',
  },
  vietnamese: {
    banner: 'ĐIỂM KIỂM TRA: Cần xác minh',
    instruction: 'Nhập `pass` hoặc mô tả vấn đề.',
  },
  indonesian: {
    banner: 'TITIK PEMERIKSAAN: Verifikasi diperlukan',
    instruction: 'Ketik `pass` atau jelaskan apa yang salah.',
  },
};

// Free-form response_language aliases → canonical CHECKPOINT_FRAMES key.
const CHECKPOINT_LANGUAGE_ALIASES: Record<string, string> = {
  english: 'english', en: 'english', 'en-us': 'english', 'en-gb': 'english',
  spanish: 'spanish', es: 'spanish', 'español': 'spanish', espanol: 'spanish', castellano: 'spanish',
  french: 'french', fr: 'french', 'français': 'french', francais: 'french',
  german: 'german', de: 'german', deutsch: 'german',
  portuguese: 'portuguese', pt: 'portuguese', 'pt-br': 'portuguese', 'português': 'portuguese', portugues: 'portuguese', 'brazilian portuguese': 'portuguese',
  japanese: 'japanese', ja: 'japanese', '日本語': 'japanese',
  chinese: 'chinese', zh: 'chinese', 'zh-cn': 'chinese', 'zh-tw': 'chinese', mandarin: 'chinese', 'simplified chinese': 'chinese', 'traditional chinese': 'chinese', '中文': 'chinese',
  korean: 'korean', ko: 'korean', '한국어': 'korean',
  italian: 'italian', it: 'italian', italiano: 'italian',
  dutch: 'dutch', nl: 'dutch', nederlands: 'dutch', flemish: 'dutch', vlaams: 'dutch',
  polish: 'polish', pl: 'polish', polski: 'polish',
  russian: 'russian', ru: 'russian', 'ru-ru': 'russian', 'русский': 'russian',
  ukrainian: 'ukrainian', uk: 'ukrainian', ua: 'ukrainian', 'українська': 'ukrainian',
  turkish: 'turkish', tr: 'turkish', 'türkçe': 'turkish', turkce: 'turkish',
  hindi: 'hindi', hi: 'hindi', 'हिन्दी': 'hindi', 'हिंदी': 'hindi',
  arabic: 'arabic', ar: 'arabic', 'العربية': 'arabic',
  vietnamese: 'vietnamese', vi: 'vietnamese', 'tiếng việt': 'vietnamese', 'tieng viet': 'vietnamese',
  indonesian: 'indonesian', id: 'indonesian', 'bahasa indonesia': 'indonesian',
};

function resolveCheckpointFrame(responseLanguage: string | undefined): CheckpointFrame {
  if (!responseLanguage) return CHECKPOINT_FRAMES.english;
  const key = CHECKPOINT_LANGUAGE_ALIASES[
    responseLanguage.trim().normalize('NFC').toLowerCase()
  ];
  return (key && CHECKPOINT_FRAMES[key]) || CHECKPOINT_FRAMES.english;
}

const RTL_ISOLATE = '\u2067';
const POP_DIRECTIONAL_ISOLATE = '\u2069';

function isolateCheckpointFrameText(text: string, frame: CheckpointFrame): string {
  return frame.direction === 'rtl'
    ? `${RTL_ISOLATE}${text}${POP_DIRECTIONAL_ISOLATE}`
    : text;
}

function buildCheckpoint(currentTest: { number: number; name: string; expected: string }, responseLanguage?: string): string {
  const frame = resolveCheckpointFrame(responseLanguage);
  const banner = isolateCheckpointFrameText(frame.banner, frame);
  const instruction = isolateCheckpointFrameText(frame.instruction, frame);
  return [
    `### ${banner}`,
    '',
    `**Test ${currentTest.number}: ${currentTest.name}**`,
    '',
    currentTest.expected,
    '',
    '---',
    '',
    `**${instruction}**`,
  ].join('\n');
}

// ─── parseUatItems ────────────────────────────────────────────────────────────

/**
 * Result tokens treated as PASSING (#3707 defect 1). Deliberately MINIMAL —
 * that minimality is the point. Every token NOT in this set surfaces as an
 * outstanding item, mirroring the fail-safe direction `parseGapsItems`
 * already documents for this exact false-negative class (#2286): a project
 * that invents a novel pass-word gets a visible, correctable false positive
 * (an extra row an agent can dismiss) rather than today's invisible drop (a
 * genuinely outstanding row silently vanishing with no trace). This was the
 * issue's one open design question and was decided deliberately, here, in
 * favor of the fail-safe direction over a larger "known synonyms" allowlist.
 */
const UAT_PASS_RESULTS = new Set(['pass', 'passed']);

/**
 * A fenced-code OPENER line at COLUMN 0 (``` or ~~~).
 *
 * Deliberately NOT the CommonMark `{0,3}`-space form (#3078 simplification):
 * inside this module a fence only ever means "document structure the tokenizer
 * hid from us", and every structural fence in a UAT file starts at column 0. An
 * INDENTED fence run is, by construction, part of an `expected: |` block-scalar
 * value — the ordinary way a UAT row reproduces a code sample verbatim — and
 * must stay invisible to the clipper, or the very field it exists to protect
 * gets truncated at its own sample. Column 0 is the whole rule for every
 * fence-aware scan THIS MODULE writes directly against raw block text (this
 * one, `dropTopLevelFencedRegions`'s `delimRe`). It does NOT extend to
 * `tokenizeHeadings`, which is a third-party CommonMark scanner with its own
 * {0,3}-space fence tolerance baked in — see `blankIndentedFenceDelimiters`
 * for how an indented delimiter is kept from reaching that scanner at all.
 */
const FENCE_OPENER_RE = /^(?:`{3,}|~{3,})/;

/**
 * The CommonMark-tolerant (0-3 leading spaces) twin of `FENCE_OPENER_RE`,
 * used ONLY by the inner delimiter-shape sweep in
 * `blankIndentedFenceDelimiters` (#3078 round-7 MAJOR). That sweep runs
 * strictly BETWEEN a neutralised block's own (already-blanked) delimiters,
 * looking for a line `tokenizeHeadings` would itself read as a fence opener
 * once those delimiters are gone — and `tokenizeHeadings` tolerates up to
 * three leading spaces on an opener, so a column-0-anchored test here misses
 * an INDENTED delimiter-shaped line and lets the mutation manufacture exactly
 * the structure `scanFencedBlocks` never saw. `FENCE_OPENER_RE` itself stays
 * column-0-anchored: every OTHER call site depends on that anchoring.
 */
const INDENT_TOLERANT_DELIM_RE = /^ {0,3}(?:`{3,}|~{3,})/;

/**
 * A raw source line whose shape is a UAT `### N.` test heading — the line-level
 * twin of the `h.level === 3 && /^\d+\.(?!\d)/` token filter in
 * `parseUatItemsWithStats`, and anchored at COLUMN 0 to match that filter's
 * `isColumnZeroHeading` guard exactly. Used ONLY to count headings that
 * `tokenizeHeadings` suppressed (a fence-straddled row), never to parse one:
 * the two counts must be derived by the SAME rule or the shortfall they
 * bracket over- or under-reports.
 */
const TEST_HEADING_LINE_RE = /^#{3}(?!#)[ \t]+\d+\.(?!\d)/;

/**
 * THE test-row grammar, in ONE place (#3078 round-5 MAJOR).
 *
 * `parseFirstPendingTest` (the render-checkpoint path) and
 * `parseUatItemsWithStats` (the audit path) each filtered level-3 headings with
 * their own literal — `/^\d+\.\s+/` vs `/^\d+\.(?!\d)/` — so the two paths in
 * this one module DISAGREED about what a test row is: `### 3.Foo` (name squished
 * against the dot) and `### 3.` (no name at all) were rows to the audit and were
 * silently NOT rows to the checkpoint. That is the generative-divergence class
 * this repo requires closed with a shared definition rather than two literals
 * kept in sync by hand.
 *
 * The AUDIT rule wins, deliberately: `^\d+\.(?!\d)` admits `### 3.` and
 * `### 3.Foo` (a heading missing or squishing its name still contributes to
 * `headingsSeen`/items instead of vanishing from BOTH — the same silent-drop
 * symptom the parse-gap flag exists to catch) while the `(?!\d)` lookahead keeps
 * a DOTTED-SECTION heading like `### 1.2.3 Overview` out, since that is a
 * document outline number, not test row 1. `TEST_HEADING_LINE_RE` /
 * `INDENTED_TEST_HEADING_LINE_RE` are the raw-source-line twins of this same
 * rule and carry the identical `\d+\.(?!\d)` core.
 */
const TEST_ROW_HEADING_TEXT_RE = /^\d+\.(?!\d)/;

/** True when a level-3 heading's TEXT is a UAT test row. See `TEST_ROW_HEADING_TEXT_RE`. */
function isTestRowHeadingText(text: string): boolean {
  return TEST_ROW_HEADING_TEXT_RE.test(text);
}

/**
 * Split a test-row heading's text into its number and display name — the
 * extraction twin of `isTestRowHeadingText`, shared by both parse paths for the
 * same anti-divergence reason. Returns `null` for text the predicate rejects.
 *
 * A bare `### 3.` (no trailing name) falls back to the heading's own trimmed
 * text (`3.`) rather than yielding an empty name.
 */
function parseTestRowHeadingText(text: string): { number: number; name: string } | null {
  if (!isTestRowHeadingText(text)) return null;
  const parts = text.match(/^(\d+)\.\s*(.*)$/);
  if (!parts) return null;
  return { number: parseInt(parts[1], 10), name: parts[2].trim() || text.trim() };
}

/**
 * The INDENTED (1-3 leading spaces, CommonMark-legal) twin of
 * `TEST_HEADING_LINE_RE` — used by the SHORTFALL SCAN ONLY, never by the parse
 * gate.
 *
 * #3078 round-4 MAJOR 2: `isColumnZeroHeading` refusing to PARSE an indented
 * `### N.` row is deliberate and stays (no `*UAT*.md` in the tree indents one).
 * But the COUNTING side inherited that anchor through
 * `TEST_HEADING_LINE_RE`, so a heading the parse gate rejected could never
 * reach `headingsSeen` either: `  ### 1. Indented Row` with `result: pending`
 * — which origin/next's unanchored `###\s*(\d+)\.` did surface — yielded no
 * item, no gap, no count and no trace at all. Refusing to parse is defensible;
 * vanishing silently is the exact defect class this issue exists to close, so
 * the row now surfaces as a PARSE GAP instead.
 */
const INDENTED_TEST_HEADING_LINE_RE = /^[ \t]+#{3}(?!#)[ \t]+\d+\.(?!\d)/;

/**
 * True when `heading` starts at COLUMN 0 of its source line in `content`.
 *
 * The UAT test-row contract (#3078): a `### N.` row heading is structure ONLY
 * at column 0. `tokenizeHeadings` implements CommonMark, which tolerates up to
 * 3 leading spaces on an ATX heading — and that single over-permissive rule is
 * what let a `### 3. Fake Row` line sitting INSIDE an `expected: |` value
 * register as a phantom heading, open a block, and STEAL the real row's
 * `result:` line, dropping a genuinely outstanding row from `items`. A scalar
 * body is indented BY CONSTRUCTION (that is what makes it a body), so requiring
 * column 0 makes every such line inert without the parser needing any notion of
 * YAML block scalars at all. The shipped `templates/UAT.md` writes every `### N.`
 * heading at column 0, and no UAT document in the tree indents one.
 *
 * `HeadingToken.offset` is the offset of the heading LINE's first character, so
 * a column-0 heading is exactly one whose first character is the `#` itself.
 */
function isColumnZeroHeading(content: string, heading: { offset: number }): boolean {
  return content.charCodeAt(heading.offset) === 0x23 /* '#' */;
}

/**
 * An INDENTED (1-3 leading spaces, never 0) fenced-code delimiter line.
 * Column 0 is intentionally EXCLUDED — a column-0 fence is real document
 * structure and `tokenizeHeadings` handling it is correct; only the
 * CommonMark-legal 1-3-space tolerance is the problem this targets.
 */
const INDENTED_FENCE_DELIM_RE = /^ {1,3}(?:`{3,}|~{3,})/;

/**
 * Return `content` with the two DELIMITER LINES of every wholly-INDENTED
 * fenced block overwritten by spaces, byte-length- and line-count-preserving,
 * so every downstream offset and line index still lines up against the
 * original document. The block's BODY is left verbatim — see "COLUMN 0 IS
 * STRUCTURE, INDENTATION IS CONTENT" below for why that is the point, not an
 * oversight.
 *
 * Why (#3078 follow-up, escalated design call, answered as option (b)):
 * dropping `maskBlockScalarBodies` in favor of the column-0 heading filter
 * (`isColumnZeroHeading`) fixed the phantom-heading theft, but it silently
 * dropped a SECOND thing masking used to do — hide an INDENTED fence
 * delimiter from `tokenizeHeadings` itself. `tokenizeHeadings` is a
 * CommonMark scanner with its own {0,3}-space fence tolerance; a 1-3-space
 * ` ``` ` inside an `expected: |` scalar body still opens a fence AS FAR AS
 * THAT SCANNER IS CONCERNED, and every heading between it and its matching
 * (or absent) closer — including a LATER, genuinely column-0 `### N.` row —
 * is hidden from the token stream entirely, not merely mis-filtered. The
 * column-0 heading filter cannot recover a heading the tokenizer never
 * returned in the first place.
 *
 * This is deliberately the SAME "column 0 is structure, anything else is
 * value text" rule already applied to headings (`isColumnZeroHeading`) and to
 * this module's own raw-text fence scans (`FENCE_OPENER_RE`,
 * `dropTopLevelFencedRegions`'s `delimRe`) — extended to the one place that
 * rule cannot be expressed as a post-hoc filter, because the tokenizer
 * consumes the fence delimiter before this module ever sees a token for it.
 * It carries no YAML knowledge whatsoever (no notion of `expected:`, `|`,
 * indentation width, or scalar bodies) — it blanks an indented delimiter LINE
 * unconditionally, wherever it appears, the same context-free way the other
 * column-0 rules do.
 *
 * PAIRED, NOT UNCONDITIONAL (#3078 round-4 MAJOR 1). Blanking every indented
 * delimiter LINE on sight perturbs fence PAIRING in BOTH directions, because
 * CommonMark lets a COLUMN-0 fence be closed by a delimiter indented up to
 * three spaces:
 *   - a column-0 opener closed by an INDENTED closer had its closer blanked,
 *     so the fence never closed for `tokenizeHeadings` and every later row —
 *     including a genuinely column-0 `### N.` with an outstanding `result:` —
 *     was swallowed;
 *   - the mirror, an INDENTED opener closed by a COLUMN-0 closer, had its
 *     opener blanked, PROMOTING that closer into an opener and swallowing
 *     everything after it instead.
 * Both documents are legal CommonMark that renders correctly, so neither may
 * lose content. The decision is therefore made per FENCED BLOCK, not per line:
 * a block is neutralised only when it is indented at BOTH ends (or is an
 * indented opener that never closes at all) — i.e. when nothing about it is
 * column-0 document structure. That is exactly the intended case, an indented
 * fence pair living wholly inside an `expected: |` block-scalar value, which
 * is why the helper exists; any block with a column-0 delimiter at either end
 * is left completely alone so its pairing reaches the tokenizer unchanged.
 *
 * COLUMN 0 IS STRUCTURE, INDENTATION IS CONTENT — and that rule is applied in
 * ONE direction only, to the DELIMITERS. Only the two delimiter lines of a
 * neutralised block are blanked; its body is left exactly as written. A
 * column-0 `### N.` sitting between two indented delimiters therefore becomes
 * a real heading, and a `result:` line after it belongs to that heading. That
 * is CORRECT under this rule, not theft: by the very rule that selected the
 * block for neutralisation, an indented delimiter is not a fence at all, so
 * there is no fence for the column-0 line to be "inside" of. The document is
 * malformed; reading it this way is the consistent reading, and it is PINNED
 * by test (see "#3078 round 5: column 0 is structure" in tests/uat.test.cjs).
 * Blanking the whole block open-to-close was tried and REVERTED: it destroys
 * content legitimately living between the delimiters, and — for the
 * unterminated-opener case, where the "body" runs to EOF — silently deletes
 * the entire remainder of the document, dropping every later row.
 *
 * NO SECOND FENCE DIALECT: the blocks come from `scanFencedBlocks`
 * (markdown-sectionizer.cts), the SAME exported CommonMark state machine
 * `stripFencedCode` — and therefore `tokenizeHeadings` — runs. Backtick AND
 * tilde runs, run length >= 3, the <= 3-space indent tolerance, a closer of
 * the same char with run length >= the opener and no trailing text, info
 * strings (including the "a backtick fence's info string may not contain a
 * backtick" rule), and the unterminated-at-EOF case are all classified by that
 * engine, not re-derived here. This module contributes only the column-0
 * question — which delimiter lines are structure — via
 * `INDENTED_FENCE_DELIM_RE`.
 *
 * LINE-BASED by construction (`content.split('\n')` / `.join('\n')`), never
 * character-array splicing — the exact bug class (`Array.from(content)`
 * code-point indexing against UTF-16 offsets) that made the original
 * `maskBlockScalarBodies` corrupt astral-character documents. A line's own
 * `.length` and `' '.repeat(line.length)` are measured in the same (UTF-16)
 * units as the string itself, so this cannot misalign regardless of
 * code-point framing, and CRLF survives untouched: `split('\n')` leaves any
 * `\r` attached to the end of its line, and blanking that line replaces the
 * `\r` with a space exactly like every other character on it — `join('\n')`
 * then reproduces the original line count and total length exactly.
 */
function blankIndentedFenceDelimiters(content: string): string {
  const lines = content.split('\n');
  const isIndentedDelimiter = (idx: number): boolean =>
    idx >= 0 && idx < lines.length && INDENTED_FENCE_DELIM_RE.test(lines[idx].replace(/\r$/, ''));

  const blank = new Set<number>();
  for (const block of scanFencedBlocks(lines)) {
    // A column-0 OPENER is real document structure: leave the whole block
    // alone, closer included, so an indented closer still closes it.
    if (!isIndentedDelimiter(block.openLineIdx)) continue;
    // An indented opener paired with a COLUMN-0 closer is likewise real
    // structure at its far end — blanking the opener would promote that closer
    // into an opener and hide everything after it.
    if (block.closeLineIdx !== -1 && !isIndentedDelimiter(block.closeLineIdx)) continue;
    // DELIMITERS ONLY — never the body. THE RULE: column 0 is structure,
    // indentation is content. An indented delimiter therefore neutralises
    // ITSELF, but it never hides column-0 structure sitting between
    // delimiters: a column-0 `### N.` there IS a heading, and a `result:`
    // after it IS that heading's. Widening this to the whole block was tried
    // (#3078 round 5) and reverted — it deletes content that legitimately
    // lives between the delimiters, and on an UNTERMINATED indented opener it
    // blanks to EOF, taking every later row with it. Pinned by test; do not
    // "fix" it back.
    blank.add(block.openLineIdx);
    if (block.closeLineIdx !== -1) blank.add(block.closeLineIdx);

    // #3078 round-6 MAJOR: the two fence engines must not disagree about the
    // text handed downstream. `scanFencedBlocks` classified the ORIGINAL
    // lines, but `tokenizeHeadings` re-runs its own CommonMark state machine
    // over this MUTATED copy. A COLUMN-0 delimiter-shaped line that was mere
    // fence CONTENT in the original — e.g. a ```-run inside an indented
    // ````-pair — is PROMOTED to a real opener the instant its enclosing
    // delimiters are blanked, hiding every later heading to EOF. Blank those
    // too, so the mutation cannot manufacture structure that the classifying
    // engine never saw.
    //
    // DELIMITER-SHAPED LINES ONLY. A column-0 `### N.` heading between
    // neutralised delimiters stays a heading (the pinned "column 0 is
    // structure" behaviour), and the field lines of a row living between two
    // rows' scalars survive untouched — both are pinned by test. This adds
    // exactly one shape to the blank set: a line that would itself be read as
    // a fence delimiter.
    const inner = block.closeLineIdx === -1 ? lines.length : block.closeLineIdx;
    for (let i = block.openLineIdx + 1; i < inner; i += 1) {
      if (INDENT_TOLERANT_DELIM_RE.test(lines[i].replace(/\r$/, ''))) blank.add(i);
    }
  }
  if (blank.size === 0) return content;

  return lines.map((line, i) => (blank.has(i) ? ' '.repeat(line.length) : line)).join('\n');
}

/**
 * Truncate `block` at its first TOP-LEVEL fenced-code opener (#3078 blocker).
 *
 * `parseExpectedFromTestBlock` must read the RAW block (an `expected: |` scalar
 * may legitimately reproduce fenced-looking text verbatim, so a fence-STRIPPED
 * copy would corrupt the field). But a raw block slice can run straight into
 * content that `tokenizeHeadings` correctly hid inside a fence — including a
 * LATER test row's own `expected:` line, which the earlier row then published
 * as its own. Clipping at the fence opener bounds the raw read to the part of
 * the block the tokenizer also considered visible.
 *
 * Column-0 fences only (`FENCE_OPENER_RE`): a fenced sample nested inside a
 * legitimate `expected: |` value is indented by construction, so it is invisible
 * here and cannot clip the very field this exists to preserve.
 */
function clipBlockAtFirstFence(block: string): string {
  const rawLines = block.split('\n');

  let firstFenceLine = -1;
  for (let i = 0; i < rawLines.length; i += 1) {
    if (FENCE_OPENER_RE.test(rawLines[i])) {
      firstFenceLine = i;
      break;
    }
  }
  if (firstFenceLine === -1) return block;

  const beforeFence = rawLines.slice(0, firstFenceLine).join('\n');
  if (parseExpectedFromTestBlock(beforeFence)) return beforeFence;

  // #3078 follow-up MINOR 2: an `expected:` field appearing AFTER a fence has
  // CLOSED is not a theft risk — only content strictly INSIDE the fence must
  // stay hidden. The plain "clip at first opener" result above silently
  // discards a late `expected:` even when it sits outside every fence.
  // Reconstruct the block with every top-level FENCED REGION dropped, keeping
  // RAW text everywhere else. This exposes a late `expected:` living after a
  // fence closes, while an `expected:` living strictly inside the fence is
  // dropped along with it and stays unreachable — the "inside a fence" vs.
  // "after a closed fence" split falls straight out of whether the
  // fence-tracking state machine below is OPEN or CLOSED at that line, not out
  // of position relative to the FIRST fence opener alone.
  const visible = dropTopLevelFencedRegions(rawLines);
  if (parseExpectedFromTestBlock(visible)) return visible;

  return beforeFence;
}

/**
 * Reconstruct `rawLines` with every TOP-LEVEL fenced region removed. Mirrors
 * `stripFencedCode`'s own delimiter algorithm — a fence run of the SAME
 * character and at least the SAME length, with no trailing content, is what
 * closes an open fence — so "inside a fence" here means the same thing it means
 * to the rest of this module's fence handling. An UNTERMINATED fence (open at
 * EOF) drops everything from its opener to the end, same as `stripFencedCode`.
 *
 * Delimiters are recognised at COLUMN 0 only, for the reason given on
 * `FENCE_OPENER_RE`: an INDENTED fence run belongs to an `expected: |` value,
 * not to document structure, and must not open a region here.
 */
function dropTopLevelFencedRegions(rawLines: string[]): string {
  const kept: string[] = [];
  let openFence: { char: string; len: number } | null = null;
  const delimRe = /^(`{3,}|~{3,})(.*)$/;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i].replace(/\r$/, '');
    const m = delimRe.exec(line);
    if (m) {
      const char = m[1][0];
      const len = m[1].length;
      const trailing = m[2];
      if (openFence === null) {
        if (char === '`' && trailing.includes('`')) {
          // Not a valid fence opener (CommonMark: backtick info string must
          // not contain a backtick) — ordinary content.
          kept.push(rawLines[i]);
          continue;
        }
        openFence = { char, len };
      } else if (char === openFence.char && len >= openFence.len && /^\s*$/.test(trailing)) {
        openFence = null;
      }
      continue; // all delimiter lines are dropped, opener or closer
    }
    if (openFence === null) kept.push(rawLines[i]);
    // Lines inside an open fence are silently dropped.
  }

  return kept.join('\n');
}

/**
 * Count the INDENTED (1-3 space) `### N.` heading-shaped lines in `surface`
 * that are NOT the value text of a preceding `expected:` block scalar.
 *
 * Why the exclusion (#3078 round-4 MAJOR 2): the parse gate refuses BOTH
 * shapes for the same reason (column 0 is structure), but only one of them is
 * a lost ROW. A `### 3. Fake Row` line sitting inside an `expected: |` value is
 * the row's own published `expected:` string — already surfaced, verbatim, on
 * the item — so counting it would flag a parse gap against a document with
 * nothing missing (the pinned scalar-body behaviour). A `  ### 1. Indented
 * Row` that no scalar owns is a row the parser declined to read, and must be
 * visible as an unparsed block instead of silently clean.
 *
 * Attribution is structural and cheap: walk BACK from the indented heading to
 * the first non-blank line at column 0 (a block-scalar body is indented by
 * construction, and blank lines are legal inside one). The heading is scalar
 * VALUE exactly when that line is ANY `key:` scalar header — not `expected:`
 * only (#3078 MINOR 1: testing the `expected:`-only grammar false-positived
 * on an indented heading-shaped line inside a DIFFERENT block scalar, e.g. a
 * template-sanctioned `reported: |` holding verbatim user prose, or a
 * `reason: |` body) — per `ANY_KEY_SCALAR_HEADER_LINE_RE`, derived from the
 * SAME `[|>]`-family opener grammar the reader itself uses. No second opener
 * dialect, and no attempt to model YAML indentation levels.
 */
function countUnattributedIndentedRows(surface: string): number {
  const lines = surface.split('\n');

  // LINEAR, not quadratic (#3078 round-6 MINOR 2). The walk-back above was
  // re-scanned per indented row, so a document of N rows and N lines cost
  // O(N^2) — measured 4x per 2x on real input (1000 rows 20ms → 16000 rows
  // 3.6s). The walk only ever asks ONE question of the prefix — "which is the
  // nearest preceding non-blank COLUMN-0 line?" — and that is a running value,
  // so a single forward pass computes it for every line at once. The
  // ATTRIBUTION RULE IS UNCHANGED: a blank line and an indented line are both
  // transparent (a block-scalar body is indented by construction and may
  // contain blank lines), and the first line that is neither terminates the
  // scalar; the heading is value text exactly when THAT line is any key's
  // block-scalar header.
  const stripped = lines.map((line) => line.replace(/\r$/, ''));
  const nearestColumnZero: number[] = new Array<number>(lines.length);
  let last = -1;
  for (let i = 0; i < stripped.length; i += 1) {
    nearestColumnZero[i] = last;
    const line = stripped[i];
    if (line.trim() !== '' && !/^[ \t]/.test(line)) last = i;
  }

  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!INDENTED_TEST_HEADING_LINE_RE.test(lines[i])) continue;
    const owner = nearestColumnZero[i];
    const ownedByScalar = owner !== -1 && ANY_KEY_SCALAR_HEADER_LINE_RE.test(stripped[owner]);
    if (!ownedByScalar) count += 1;
  }

  return count;
}

/**
 * `headingsSeen` is the TOTAL parse-gap tally (every heading-shaped thing this
 * parser could not turn into an item). `shortfallBlocks` is the SUBSET of it
 * contributed by the fence-suppression shortfall scan below — the one gap class
 * this module documents as carrying an ACCEPTED OVER-REPORT (a closed-fence
 * documentation sample written with literal digits is indistinguishable from a
 * genuinely fence-straddled row; see the long comment at the scan itself).
 * Reported separately so a consumer that must decide whether to WITHHOLD a
 * derived number — as opposed to merely REPORT the gap — can tell "a row I
 * definitely could not read" from "a row I possibly mis-counted".
 *
 * #3707-CR: `src/planning-inspect.cts`'s `buildUatRows` does NOT destructure
 * this field (verified — it and `cmdAuditUat` both consume only `items` and
 * `headingsSeen`), correcting an earlier stated instruction that it did.
 * `shortfallBlocks` currently has NO production consumer outside this
 * function's own computation. It is retained on the return value anyway,
 * deliberately, as part of this function's published stats contract — tests
 * assert on the full `{ items, headingsSeen, shortfallBlocks }` shape, and
 * dropping a returned field is a wider, unrelated change than a line-ending
 * fix warrants. A future consumer that needs to distinguish an
 * accepted-over-report shortfall from the rest of `headingsSeen` (the
 * original design intent above) can still do so.
 */
function parseUatItemsWithStats(content: string): {
  items: UatItem[]; headingsSeen: number; shortfallBlocks: number;
  /** #6390: every row this parse attributes a result to, passing ones included (the items leave those out). */
  rows: Array<{ test: number; name: string; result: string }>;
} {
  content = normalizeLineEndings(content);
  const items: UatItem[] = [];
  const rows: Array<{ test: number; name: string; result: string }> = [];
  let resolvedIssueTests: Set<number> | undefined;
  let headingsSeen = 0;
  let shortfallBlocks = 0;

  // Locate every `### N. Name` test heading across the WHOLE document (not
  // adjacency-matched against `result:`, #3707 defect 2) and slice each one's
  // own block from its heading to the next heading OF ANY LEVEL (or EOF) —
  // a trailing `## Gaps` section or an interleaved `### Notes` heading must
  // not be absorbed into the preceding test's block, else its unanchored
  // `reason:`/`blocked_by:` scans below bleed a Gaps entry's fields onto the
  // last test row.
  // #3078 blocker: only a COLUMN-0 heading is document structure here (see
  // `isColumnZeroHeading`). The filter is applied to the WHOLE token stream,
  // not just to the `### N.` rows, because an indented heading must not act as
  // a block BOUNDARY either — a `### 3. Fake Row` line inside an `expected: |`
  // value would otherwise truncate its own row's block just before the real
  // `result:` line and drop a genuinely outstanding row from `items`.
  //
  // #3078 follow-up: tokenize a copy with every indented fence delimiter
  // blanked out (`blankIndentedFenceDelimiters`) BEFORE the column-0 filter
  // ever runs. Otherwise an indented ` ``` ` opener inside an `expected: |`
  // value still opens a real fence as far as `tokenizeHeadings` (a
  // CommonMark scanner, {0,3}-space fence tolerance) is concerned, hiding
  // every heading up to its closer from the token stream entirely — a LATER,
  // genuinely column-0 `### N.` row is never returned as a token at all, so
  // no post-hoc filter over the token stream could recover it.
  const allHeadings = tokenizeHeadings(blankIndentedFenceDelimiters(content)).filter((h) => isColumnZeroHeading(content, h));
  // #3707 follow-up MINOR: `^\d+\.` alone — a trailing name is OPTIONAL
  // (`### 3.` and `### 3.Foo`, without the space the old `\s+`-anchored
  // pattern required, both count) so a heading missing or squishing its name
  // still contributes to `headingsSeen`/items rather than being silently
  // excluded from BOTH — the same vanishing-row symptom the parse-gap flag
  // exists to catch, reachable here at the heading-filter layer instead.
  // #3078 round-5 MAJOR: that rule now lives in `isTestRowHeadingText` and is
  // shared verbatim with `parseFirstPendingTest`, which used to disagree.
  // Carry each match's own index into `allHeadings` from the filter pass
  // itself (security review finding 3) rather than re-deriving it via
  // `allHeadings.indexOf(current)` inside the loop below — the latter is an
  // O(n) scan per heading, making the whole loop O(n^2) in document size.
  const subHeadings: { heading: (typeof allHeadings)[number]; index: number }[] = [];
  allHeadings.forEach((h, index) => {
    if (h.level === 3 && isTestRowHeadingText(h.text)) subHeadings.push({ heading: h, index });
  });

  // #3078 blocker: `tokenizeHeadings` is fence-aware, so a BALANCED fence pair
  // that opens after one test row and closes after a later one makes every
  // `### N.` heading between them invisible — the rows are not merely
  // unparseable, they are absent from the token stream, so the loop below can
  // never count them and the file reports as CLEAN with an outstanding
  // `result: blocked` inside it. (origin/next's old whole-file regex did
  // surface those rows, making the silent drop a regression.) Comparing the
  // count of heading-SHAPED source lines against the headings the tokenizer
  // actually returned recovers the shortfall; each suppressed row counts
  // toward `headingsSeen`, so the file is flagged as a parse gap rather than
  // silently clean. The line scan is anchored at COLUMN 0 (`TEST_HEADING_LINE_RE`)
  // by the same rule the token filter uses, so a `### N.`-shaped line living
  // inside an `expected: |` value — which is value text, not a suppressed row —
  // cannot inflate the tally.
  //
  // #3078 round-7 HIGH — SYMMETRY IS THE INVARIANT. BOTH SIDES OF THIS
  // COMPARISON ARE WHOLE-DOCUMENT. DO NOT SCOPE EITHER ONE. Read this whole
  // comment before "optimising" the `## Notes` noise back out; three separate
  // HIGH-severity silent false-cleans have been produced by three separate
  // attempts to be clever about scope here, and every one of them was a
  // regression against origin/next's plain whole-file regex.
  //
  // History of the failures, so they are not re-derived:
  //   - round-6 HIGH: the raw line scan was SECTION-SCOPED to the `## Tests`
  //     body while `subHeadings` stayed whole-document, so a legal
  //     `### 9. Old / result: pass` row in a preceding `## Prior` section
  //     decremented the shortfall by one and SILENTLY DISABLED the
  //     fence-straddle detector.
  //   - round-7 HIGH: "equalising" that by ALSO scoping the token side to the
  //     section's offset span made the two counters agree with each other but
  //     left the PARSE side whole-document — so a `### N.` row living OUTSIDE
  //     the first `## Tests` section was parsed and surfaced normally when
  //     visible, yet vanished with NO item AND NO parse_gap the moment a fence
  //     straddled it: neither side of the comparison covered it. Reproduced
  //     three ways — a straddle inside a `## Regression Tests` section, a
  //     straddle inside a SECOND `## Tests` section (`collectSection` takes the
  //     FIRST match only), and, as control, the identical straddle in a file
  //     with no `## Tests` heading at all, which alone reported correctly.
  //
  // THE RULE: the parse side reads rows wherever they live in the document, so
  // the counting side must too. Scan shaped `### N.` lines over the ENTIRE
  // document and compare against ALL tokenized row headings. Any narrowing of
  // one side that is not matched by the other manufactures a blind spot, and a
  // blind spot here is a SILENT FALSE CLEAN — a file with an outstanding
  // `result: blocked` in it that never even enters `results`.
  //
  // ACCEPTED CONSEQUENCE, DELIBERATELY TRADED (this replaces the #3078
  // follow-up MINOR 1 scoping): a `### N.`-shaped line inside a properly
  // CLOSED fence in a `## Notes` section — a documentation sample of the row
  // format. NOTE the shape needs LITERAL DIGITS — the scan requires `\d+`, so the
  // conventional placeholder `### N. Name` does NOT trigger it; only a sample written
  // with real numbers (`### 1. Example Row`) does. On FREQUENCY, claim only what is
  // measurable here: the SHAPE is uncommon (it takes a literal-digit row inside a
  // CLOSED fence), and that is a claim about the shape, NOT a measurement across real
  // projects. The in-tree sample size for it is ZERO PHASE FILES — the only `*UAT*.md`
  // anywhere in this repo is the shipped template (which `selectPhaseUatFiles` never
  // scans, and which itself scores headingsSeen=11, six of them literal-digit example
  // rows), so "no phase UAT file in-tree triggers it" is vacuously true and proves
  // nothing about rarity in the field. Do not restate it as evidence. If you test the
  // placeholder form, see no over-report, and conclude this pin is stale: it is not.
  // The ordinary way to explain the syntax inside a UAT file — is
  // counted as a suppressed row and raises a parse gap on a file with nothing
  // actually missing. That is an OVER-report: noisy, but VISIBLE and FAIL-SAFE
  // (an agent reads the file and dismisses it). Fence-closedness cannot
  // distinguish it from a genuinely hidden row, because the fence-straddle
  // case this scan exists to catch is ALSO a properly closed fence — so the
  // only lever left is scope, and scope is exactly what produced the two
  // silent false-cleans above. This entire issue exists to eliminate false
  // cleans, so the trade goes this way ON PURPOSE: an extra noisy row beats an
  // invisible missing one. The behaviour is pinned by test; do not "fix" it.
  let shapedHeadingLines = 0;
  for (const line of content.split('\n')) {
    if (TEST_HEADING_LINE_RE.test(line)) shapedHeadingLines += 1;
  }
  if (shapedHeadingLines > subHeadings.length) {
    shortfallBlocks = shapedHeadingLines - subHeadings.length;
    headingsSeen += shortfallBlocks;
  }

  // #3078 round-4 MAJOR 2: an INDENTED `### N.` row is refused by the parse
  // gate (`isColumnZeroHeading`) — correct — but must not therefore vanish
  // without a trace. See `countUnattributedIndentedRows` for why an indented
  // heading that is the VALUE of a preceding `expected:` block scalar is
  // excluded from this tally (it is value text, not a row), keeping the
  // scalar-body pins intact while a genuinely indented ROW surfaces as a gap.
  //
  // WHOLE-DOCUMENT, for the same reason as the shortfall scan above: this
  // counter has no token-side twin to disagree with, but scoping it to a
  // `## Tests` body would silently drop an indented row living anywhere else
  // in the file — the identical vanishing-row class. Its own false-positive
  // guard is STRUCTURAL (scalar attribution via
  // `ANY_KEY_SCALAR_HEADER_LINE_RE`) — with ONE positional caveat: the walk stops at the
  // nearest COLUMN-0 line, so a block scalar nested inside a `## Gaps` bullet (a
  // `- truth:` entry carrying an indented `note: |`) is transparent to it and a
  // heading-shaped line inside that value is counted. That is another instance of the
  // accepted over-report above, not a separate defect, not positional, so it needs no scope.
  headingsSeen += countUnattributedIndentedRows(content);

  // #3078: an UNTERMINATED fence swallows the entire remainder of the
  // document — every later test row AND a trailing `## Gaps` section — so the
  // file yields nothing at all and never even enters `results`: a whole-file
  // false clean. Mirrors the per-file malformed-markdown guard
  // `evaluateUatPassed` already applies via `analyzeMarkdown`
  // (src/uat-predicate.cts:278), which likewise gates on
  // `stripFencedCode(raw).unterminatedFence`. Deliberately measured on the RAW
  // document: a fence opened inside an `expected:` scalar is still an
  // unterminated fence for every downstream markdown consumer, and the masked
  // copy would hide it.
  if (stripFencedCode(content).unterminatedFence) {
    headingsSeen += 1;
  }

  for (let i = 0; i < subHeadings.length; i += 1) {
    const { heading: current, index: currentIdx } = subHeadings[i];
    const next = allHeadings[currentIdx + 1];
    const block = next ? content.slice(current.offset, next.offset) : content.slice(current.offset);
    // Fence-stripped copy for the `result:`/`reason:`/`blocked_by:` field
    // scans below (#3707 follow-up MAJOR/regression): `block` is raw slice
    // text, and a fenced code sample inside a test block (a legitimate way to
    // document expected output) can contain a line that LOOKS like a field
    // declaration (e.g. an example ` ```\nresult: pending\n``` `). Scanning
    // raw text reads that sample's `result:` as the test's real outcome —
    // origin/next returned null here, so an unstripped scan is a regression,
    // not a pre-existing behavior to preserve. `parseExpectedFromTestBlock`
    // below still receives the RAW `block`, not this stripped copy: an
    // `expected: |` block-scalar value may legitimately reproduce
    // fenced-looking text verbatim, and stripping it would corrupt that field.
    // #3707 round-3 MINOR: an UNTERMINATED fence (EOF inside a fence, or —
    // here, scoped per test block — the closing delimiter living in a LATER
    // block, so from this block's own slice the fence never closes) makes
    // `stripFencedCode` drop everything from the opener to the end of the
    // block, including a real `result:`/`reason:`/`blocked_by:` line that
    // follows it. Falling back to the RAW (unstripped) block in that case
    // means a legitimate fenced-code false-positive (a `result:`-shaped line
    // INSIDE a properly-closed sample) is still guarded against in the common
    // case, while a malformed/unterminated fence no longer silently swallows
    // a real field line into a false parse_gap.
    const stripResult = stripFencedCode(block);
    const fenceStrippedBlock = stripResult.unterminatedFence ? block : stripResult.text;

    // A block with no `result:` line at all is not a test row (e.g. still
    // being drafted) — no item, no false positive. It IS, however, a heading
    // that failed to yield an item for a reason other than a PASS token, so
    // it counts toward `headingsSeen` (used to detect a genuine parse gap).
    // Deliberately NOT end-anchored (regression fix, #3707 blocker 1): a
    // trailing comment/clause after the token (`result: pending (blocked on
    // staging)`, `result: [skipped] # no device`, `result: blocked -
    // waiting`) must still match and surface the row instead of being
    // silently dropped. The trailing text itself is matched-and-ignored
    // (#3707 follow-up MINOR): it is NOT synthesized into `reason` — a real
    // `reason:` line is the only source for that field (see below) — because
    // doing so previously changed `categorizeItem`'s classification for
    // shapes origin/next categorized differently (an unpinned behavior
    // change, not something the blocker required).
    // #3078-CR defect A fix, split-then-match scan: the previous `.match()`
    // against `/^result:.../im` ran a MULTILINE regex anchor directly over
    // unsplit block text. ECMA-262's LineTerminator set for `^`/`$` under
    // `/m` includes U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR, but
    // `content.split('\n')` and this module's own heading tokenizer do NOT
    // treat either as a boundary. A `result:`-shaped line inside an
    // `expected: |` scalar body, sitting immediately after one of these
    // separators instead of an ordinary character, was therefore read as a
    // genuine line start by the regex engine even though it is not
    // `\n`-delimited from anything — it is exactly as much "one line" to
    // every other consumer as the ordinary-character control case.
    // Splitting on `\n` FIRST and testing each already-split line against a
    // single-line (`/im`-anchor-free) pattern fixes this: a line is never
    // split by U+2028/U+2029 (`String.prototype.split` matches only its
    // literal separator argument, never the wider ECMA-262 LineTerminator
    // set), so a `result:`-shaped line reachable only via one of those
    // separators can never register as its own split line — the split view
    // and the regex view are back in agreement, by construction, exactly the
    // way `splitLines` module is documented to be immune to the sibling `\r`
    // bug.
    //
    // FIRST MATCH WINS (byte-identical to origin/next otherwise): a block
    // with more than one column-0 `result:` line resolves to the FIRST one
    // encountered, same as the pre-existing `.match()` behaviour without
    // `/g` — this is deliberately NOT an ambiguity/parse-gap case (that
    // variant was tried and reverted: its boundary-truncation heuristic
    // mistook an indented `### N.` living inside a legitimate block scalar
    // for a heading boundary, corrupting every scalar/indent guard in this
    // module — see tests/uat.test.cjs's #3078 scalar guard family).
    // Trailing text is matched with `[^]*` rather than `.*` (final review
    // MINOR 1): `.` never matches U+2028/U+2029, so a column-0 `result:`
    // line whose trailing text contains one of those separators would
    // otherwise never reach `$`, and the whole line would fail to match —
    // an unpinned regression against origin/next, which parses it.
    const RESULT_LINE_RE = /^result:\s*\[?(\w+)\]?[^]*$/i;
    const resultLineMatch = fenceStrippedBlock
      .split('\n')
      .map((line) => line.match(RESULT_LINE_RE))
      .find((m): m is RegExpMatchArray => m !== null);
    if (!resultLineMatch) {
      headingsSeen += 1;
      continue;
    }
    // Security review finding 2: store the token lower-cased so the published
    // `result` field agrees with `category` (which categorizeItem already
    // lower-cases internally, below). No consumer needs the original casing —
    // `uat-predicate.cts` runs its own independent parser and already
    // lower-cases too — so the raw-cased form is kept nowhere.
    const result = resultLineMatch[1].toLowerCase();

    // #3707 defect 1: invert the old DROP-list filter to a PASS set — see
    // UAT_PASS_RESULTS's doc comment for why this direction was chosen.
    // A recognised PASS token is the ONLY reason a heading is excluded from
    // `headingsSeen` without producing an item — every other non-yielding
    // case (missing `result:` line, above) is a genuine parse gap.
    // `result` is already lower-cased at its extraction above, which is the
    // single point of normalization for this value — re-lowercasing here was
    // dead work and implied a second, independent normalization that does not
    // exist (#3078 round-5 MINOR).
    {
      const parts = parseTestRowHeadingText(current.text)!;
      rows.push({ test: parts.number, name: parts.name, result });
    }
    if (UAT_PASS_RESULTS.has(result)) continue;

    // #3707 follow-up MINOR: the heading filter above now admits `### 3.`
    // (no name at all) and `### 3.Foo` (no space before the name), so this
    // extraction is loosened in lockstep — a bare number with no trailing
    // name falls back to the heading's own trimmed text (`3.`). #3078 round-5
    // MAJOR: shared with `parseFirstPendingTest` via `parseTestRowHeadingText`.
    const headingParts = parseTestRowHeadingText(current.text)!;
    const testNumber = headingParts.number;
    const testName = headingParts.name;

    // #4983: an `issue` test whose `## Gaps` entry has been reconciled to
    // `status: resolved` (verify-work.md's reconcile_gaps step, #1921) is a
    // fixed-and-verified issue — skip it exactly like a PASS token above so
    // the read-side/audit view stops surfacing it as an open row forever.
    // Scoped to `result === 'issue'` only, mirroring the #4983 gate fix's own
    // scope (src/uat-predicate.cts's isTestGapResolved). Trusts the `status:`
    // text the same way `parseGapsItems` below already trusts it for a Gaps
    // entry viewed on its own (this is the informational read layer, not the
    // gate — the filesystem-verified "resolved_by names an executed plan"
    // check lives only in the GATE, which is what actually blocks
    // `phase uat-passed`).
    // #6390: the resolved tests are read once per parse, not once per issue row (quadratic).
    resolvedIssueTests ??= resolvedGapTests(content);
    if (result === 'issue' && resolvedIssueTests.has(testNumber)) continue;

    // Reuse the existing block-scalar/inline `expected:` grammar rather than
    // re-deriving a second one (#3707 defect 2). #3078 blocker: the block is
    // CLIPPED at its first top-level fence opener first — still raw text (a
    // legitimate `expected: |` scalar must be read verbatim, fences and all),
    // but bounded to what the tokenizer also treated as visible, so this row
    // cannot reach past a fence into a LATER row's `expected:` line and
    // publish it as its own. See `clipBlockAtFirstFence`.
    const expected = parseExpectedFromTestBlock(clipBlockAtFirstFence(block));

    // #3078 MINOR 2: `reason:`/`blocked_by:` previously had no block-scalar
    // grammar at all (only a plain `/key:\s*(.+)/` single-line match), so a
    // `reason: |`/`reason: >`/`blocked_by: |` value silently published as the
    // literal string `"|"` / `">"`, discarding the real multi-line value the
    // author wrote — and `categorizeItem` below reads exactly this field, so a
    // discarded `reason` could silently change an item's category. Routed
    // through the SAME `extractScalarField` machinery `expected:` already
    // uses rather than adding a third hand-rolled opener dialect.
    const reason = extractScalarField(fenceStrippedBlock, 'reason') ?? undefined;
    const blockedBy = extractScalarField(fenceStrippedBlock, 'blocked_by') ?? undefined;

    const item: UatItem = {
      test: testNumber,
      name: testName,
      result,
      category: categorizeItem(result, reason, blockedBy),
    };
    if (expected) item.expected = expected;
    if (reason) item.reason = reason;
    if (blockedBy) item.blocked_by = blockedBy;
    items.push(item);
  }

  items.push(...parseGapsItems(content));
  return { items, headingsSeen, shortfallBlocks, rows };
}

/**
 * ITEMS-ONLY convenience form over `parseUatItemsWithStats` — the same parse,
 * with the `headingsSeen` parse-gap counter dropped, for a caller that only
 * wants the rows.
 *
 * Deliberately RETAINED with no in-tree caller (#3078 round-5 MINOR): both
 * `cmdAuditUat` and `src/planning-inspect.cts` need the stats form, so this is
 * currently used only from outside. It is a public export of a shipped module,
 * and removing an exported symbol is a CONTRACT change, out of scope for a bug
 * fix — so it stays, as the documented thin wrapper it has always been, with a
 * direct test of its own rather than as untested dead weight.
 */
function parseUatItems(content: string): UatItem[] {
  return parseUatItemsWithStats(content).items;
}

/**
 * Extract the leading status keyword, lowercased (#7046).
 *
 * Executors commonly append provenance after the keyword — e.g.
 * `status: resolved 2026-11-27 — abc1234 (fooBar now delegates)` or
 * `status: acknowledged (tracked in #99)`. Comparing the whole status string
 * against `'resolved'` or `'acknowledged'` treated every annotated closure as
 * open. Splitting on whitespace and trailing punctuation delimiters keeps all
 * read/write sites on one shared rule while preserving negation
 * (`not resolved` -> `'not'`), `unresolved`, and hyphenated compound values
 * (`resolved-pending`) as open. Only the delimiters `[\s,;:(—–]` end the
 * keyword, so `resolved.`, `resolved/x` and `**resolved**` stay open (fail-safe).
 */
function leadingStatusKeyword(rawStatus: string | null | undefined): string {
  if (!rawStatus) return '';
  return rawStatus.trim().split(/[\s,;:(—–]/)[0].toLowerCase();
}

// ─── parseGapsItems ───────────────────────────────────────────────────────────

/**
 * Extract unresolved entries from a UAT file's `## Gaps` section (#2286).
 *
 * `## Gaps` records open findings as a YAML-lite bullet list (see
 * `templates/UAT.md`'s `## Gaps` block: `- truth: "..."` followed by indented
 * continuation lines `status:` / `reason:` / `severity:` / `test:` / etc.,
 * and — for `artifacts:` / `missing:` — a further-nested `- ` sub-list).
 * `parseUatItems`'s `### N.` test-block regex never looks at this section at
 * all, so a UAT file whose only outstanding findings live in `## Gaps` was
 * silently invisible — the false-negative this fix addresses.
 *
 * Reuses the existing `collectSection` seam (already used elsewhere in this
 * file for `## Current Test` / `## Tests`) to locate the section. Field
 * extraction is deliberately NOT done via `iterateBullets`: that seam folds
 * every continuation line onto ONE space-joined `text` string per bullet,
 * which erases line boundaries — a `key:` scan against that flattened text
 * matches the FIRST `key:`-shaped substring anywhere, including one that
 * happens to appear inside an EARLIER field's own quoted free-text value
 * (e.g. `truth: "The status: resolved workflow should trigger"` — a real
 * `status: failed` on the next line would never be reached, silently
 * DROPPING a genuinely open gap — the exact false-negative class #2286
 * exists to fix, so the fix must not reintroduce it). `splitGapsEntries` /
 * `extractGapEntryFields` below instead walk the section PER LINE and only
 * recognise a field at the START of its own (trimmed) line, so a `key:`
 * embedded inside another field's quoted value can never be mistaken for a
 * field declaration.
 *
 * Every entry whose `status` is present and NOT `resolved` (case-insensitive)
 * is surfaced — mirroring the "ignore passing/resolved" convention already
 * used for `### N.` test blocks (`result: pass` is never surfaced) and the
 * VERIFICATION table-row PASS/resolved skip (`hasPassResult`, below). An
 * entry with NO parseable `status:` field is surfaced too, as `result:
 * 'unknown'` — #2286 is a false-NEGATIVE bug, and a `## Gaps` entry only
 * exists to record an outstanding finding (a template-conformant RESOLVED
 * entry always carries an explicit `status: resolved`); a garbled or
 * non-conformant entry is far more likely to be an unresolved finding whose
 * `status:` line failed to parse than a genuinely resolved one, so the
 * fail-safe direction is to surface it rather than silently drop it.
 */
function parseGapsItems(content: string): UatItem[] {
  const gapsSection = entrySection(content, GAPS_HEADING);
  if (!gapsSection) return [];

  const items: UatItem[] = [];

  for (const entryLines of splitGapsEntries(gapsSection.body)) {
    const fields = extractGapEntryFields(entryLines);
    const rawStatus = fields.status;
    if (leadingStatusKeyword(rawStatus) === 'resolved') continue;
    // Fail-safe: missing/garbled status surfaces as 'unknown' rather than
    // being dropped (see doc comment above).
    const status = rawStatus || 'unknown';

    const truth = fields.truth;
    const reason = fields.reason;
    const testNum = fields.test;

    const item: UatItem = {
      name: truth || rawGapEntryText(entryLines),
      result: status,
      category: categorizeItem(status, reason, undefined),
    };
    if (testNum && /^\d+$/.test(testNum)) item.test = parseInt(testNum, 10);
    if (reason) item.reason = reason;
    items.push(item);
  }

  // #2766: union with the table form. A `|`-leading line is never a `- ` bullet
  // opener, so a section mixing bullet entries and a table surfaces both with no
  // double-counting.
  items.push(...parseGapsTableItems(gapsSection.body));

  return items;
}

/**
 * #4983: the tests the UAT file's `## Gaps` section records as `status: resolved`, read by the
 * status's leading keyword (`leadingStatusKeyword`, #7046: `resolved 2026-11-27 — abc1234` counts);
 * #6390 reads them once per parse instead of once per issue row. Reuses the same `collectSection` /
 * `splitGapsEntries` / `extractGapEntryFields` seam `parseGapsItems` above already uses to find and
 * read a Gaps entry, so this reader stays in lockstep with that entry's own fence/nesting/quoting
 * hardening rather than re-deriving it.
 *
 * This is the READ-SIDE / audit view: it trusts the entry's `status:` text
 * exactly the way `parseGapsItems` already trusts it to skip a resolved Gaps
 * entry on its own — no filesystem check that `resolved_by` names an
 * executed plan. That stricter, filesystem-verified check belongs to the
 * GATE that actually blocks `phase uat-passed` (src/uat-predicate.cts's
 * `isTestGapResolved`), not to this informational listing.
 */
function resolvedGapTests(content: string): Set<number> {
  const gapsSection = entrySection(content, GAPS_HEADING);
  const tests = new Set<number>();
  for (const entryLines of gapsSection ? splitGapsEntries(gapsSection.body) : []) {
    const fields = extractGapEntryFields(entryLines);
    if (leadingStatusKeyword(fields.status) !== 'resolved') continue;
    if (fields.test && /^\d+$/.test(fields.test)) tests.add(parseInt(fields.test, 10));
  }
  return tests;
}

/**
 * Split a section body into its GFM pipe tables, one entry per table (#2766).
 *
 * Shared by `parseGapsTableItems` and `parseDeferredTableItems` so the
 * header/delimiter/table-boundary handling — the fiddly part — lives in exactly
 * one place, and the two consumers only decide what a data row MEANS.
 *
 * Header detection is lookahead-free: the last data-shaped row is held in
 * `pending` until the NEXT line decides its fate — a delimiter row
 * (`|---|---|`) proves the held row was a header, anything else promotes it to a
 * data row. So a conventional table drops exactly its header, a HEADERLESS table
 * keeps every row (hand-authored planning tables often omit the delimiter), and
 * a header with no data rows yields nothing. A prose or blank line ends the
 * current table, so two tables separated by text are read independently and each
 * drops its own header.
 *
 * Reuses the canonical `isDelimiterRow` shape check from markdown-table.cts
 * rather than re-deriving it. Deliberately NOT routed through
 * `parseMarkdownTable`, which reads only the FIRST table in a body and treats
 * ragged/headerless shapes as errors (ADR-2143 §3) — correct for the mandated
 * tables in STATE.md/ROADMAP.md, but the wrong contract here, where a malformed
 * hand-written table must still surface its rows rather than be dropped.
 */
function collectTableRows(sectionBody: string): { header: string[] | null; rows: string[][] }[] {
  const tables: { header: string[] | null; rows: string[][] }[] = [];
  let current: { header: string[] | null; rows: string[][] } | null = null;
  let pending: string[] | null = null;

  const ensure = (): void => {
    if (!current) current = { header: null, rows: [] };
  };
  const flushPending = (): void => {
    if (pending) {
      ensure();
      current!.rows.push(pending);
      pending = null;
    }
  };
  const endTable = (): void => {
    flushPending();
    if (current) {
      tables.push(current);
      current = null;
    }
  };

  for (const rawLine of sectionBody.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line.startsWith('|')) {
      endTable();
      continue;
    }
    const cells = splitTableRow(line);
    if (cells.length === 0) continue;
    if (isDelimiterRow(cells)) {
      ensure();
      current!.header = pending; // may be null for a delimiter-first table
      pending = null;
      continue;
    }
    flushPending();
    pending = cells;
  }
  endTable();

  return tables;
}

/**
 * Header-name → canonical Gaps field (#2766).
 *
 * Anchored on the `## Gaps` field vocabulary `templates/UAT.md` mandates for the
 * YAML-lite bullet form (truth/status/reason/severity/test), plus the obvious
 * synonyms a human writing the same information as a table reaches for instead.
 */
const GAPS_COLUMN_ALIASES: Record<string, 'truth' | 'status' | 'reason' | 'severity' | 'test'> = {
  truth: 'truth', gap: 'truth', finding: 'truth', item: 'truth',
  description: 'truth', issue: 'truth', name: 'truth',
  status: 'status', result: 'status', state: 'status',
  reason: 'reason', note: 'reason', notes: 'reason',
  detail: 'reason', details: 'reason', evidence: 'reason',
  severity: 'severity',
  test: 'test', '#': 'test', 'test #': 'test', 'test number': 'test',
};

function mapGapsHeader(header: string[] | null): Record<string, number> | null {
  if (!header) return null;
  const columns: Record<string, number> = {};
  header.forEach((cell, idx) => {
    const key = GAPS_COLUMN_ALIASES[cell.trim().toLowerCase().replace(/\*+/g, '')];
    if (key && !(key in columns)) columns[key] = idx;
  });
  return Object.keys(columns).length > 0 ? columns : null;
}

/**
 * Extract gap entries from GFM pipe tables in a `## Gaps` section (#2766) — a
 * UNION with the YAML-lite bullet scan in `parseGapsItems`, for the same reason
 * `parseDeferredTableItems` exists: `splitGapsEntries` keys entirely on `- `
 * bullet openers, so a table-shaped `## Gaps` section yielded ZERO items and
 * every finding in it was silently invisible.
 *
 * Neither `templates/UAT.md` nor `templates/verification-report.md` documents a
 * table for this section (both mandate the bullet/numbered form), so a table
 * here is off-template hand-authoring — which is precisely why it must not fail
 * silently. Note `parseVerificationItems` in this same file already reads table
 * rows AND numbered AND bullet items as a union because the live sections mix
 * shapes; the Gaps and deferred parsers never got the same treatment.
 *
 * When a header row is present its columns are mapped by name against the
 * template's own field vocabulary (see GAPS_COLUMN_ALIASES) so a tabled gap
 * carries the same status/reason/test fields as its bullet equivalent and
 * `categorizeItem` classifies it identically. With no recognizable header, the
 * row degrades to a joined-cells name with status `unknown` — surfaced, not
 * dropped, matching this module's established fail-safe stance.
 *
 * Resolution follows the bullet path exactly: an entry is skipped ONLY on an
 * explicit resolved marker — the mapped `status` column reading `resolved`, or,
 * absent a status column, any cell reading exactly `resolved`. A gap with no
 * parseable status is NEVER treated as resolved.
 */
function parseGapsTableItems(sectionBody: string): UatItem[] {
  const items: UatItem[] = [];

  for (const { header, rows } of collectTableRows(sectionBody)) {
    const columns = mapGapsHeader(header);
    for (const cells of rows) {
      const at = (key: string): string =>
        (columns && key in columns ? (cells[columns[key]] ?? '').trim() : '');

      const rawStatus = at('status');
      if (leadingStatusKeyword(rawStatus) === 'resolved') continue;
      // No status column: fall back to an explicit resolved marker (the
      // headerless-table equivalent of `status: resolved`). Every cell must read
      // exactly `resolved`; leading-keyword matching is reserved for an
      // identified status column, so `Resolved paths ...` or a notes cell stays open.
      if (!columns || !('status' in columns)) {
        if (cells.some(c => /^resolved$/i.test(c.trim()))) continue;
      }

      const truth = at('truth');
      const reason = at('reason');
      const testNum = at('test');
      const name = truth || cells.filter(c => c !== '').join(' — ');
      if (!name) continue;

      const status = rawStatus || 'unknown';
      const item: UatItem = {
        name,
        result: status,
        category: categorizeItem(status, reason || undefined, undefined),
      };
      if (testNum && /^\d+$/.test(testNum)) item.test = parseInt(testNum, 10);
      if (reason) item.reason = reason;
      items.push(item);
    }
  }

  return items;
}

// ─── parseDeferredItems ────────────────────────────────────────────────────────

/**
 * Extract unresolved entries from a phase directory's `deferred-items.md`
 * (#2287) — the SCOPE BOUNDARY convention `agents/gsd-executor.md` instructs
 * the executor to follow: "Log out-of-scope discoveries to `deferred-items.md`
 * in the phase directory". Nothing previously read this file back, so a
 * deferred entry was permanently invisible outside the phase directory.
 *
 * The writer convention (unchanged by this fix, per the issue's stated
 * out-of-scope) emits a plain bullet list, typically under a `## Deferred
 * Items` heading (see the issue's own reproduction fixture), one entry per
 * top-level `- ` line with optional indented continuation lines. There is no
 * mandated heading text, so if no `## Deferred Items`-shaped level-2 heading
 * is found, the WHOLE file is scanned as the entry list — fail-safe, so an
 * agent writing a differently-headed (or headless) deferred-items.md still
 * has its entries surfaced rather than silently skipped.
 *
 * Reuses the same per-line field/entry-splitting seams as `parseGapsItems`
 * (`splitGapsEntries`, `extractGapEntryFields`, `rawGapEntryText`) — an entry
 * is RESOLVED only when it carries an explicit `status: resolved` field
 * (case-insensitive), mirroring the established Gaps convention so a human or
 * follow-up agent can mark a deferred item done in place, keeping
 * `deferred-items.md` the single source of truth (no duplicate
 * `.planning/todos/pending/*.md` entry required). Every other entry —
 * including one with no `status:` field at all — is UNRESOLVED and is
 * surfaced.
 *
 * #3457: when the section body contains headings, entries are delimited by
 * LEAF headings (see `splitDeferredHeadingEntriesDetailed`) rather than by bullets —
 * the executor convention writes one deferred item as a heading followed by
 * sibling `- **Field:** …` bullets, which the bullet-only split mis-counted as
 * one item PER BULLET. A body with no headings keeps the original
 * one-bullet-per-item split unchanged.
 */
/**
 * One `deferred-items.md` entry with its RAW (un-lowercased) `status:` field
 * value (`''` when the entry carries no parseable status). #3458 follow-up:
 * `parseDeferredItems` (below) is now DEFINED IN TERMS OF this. It filters
 * by the status's leading keyword (`leadingStatusKeyword`, #7046): an entry
 * whose keyword is `resolved` is dropped. `audit.cts`'s `scanDeferredItems`
 * also consumes this directly so it can tell `resolved` (fixed for real,
 * never counted), the newer `acknowledged` (suppressed-but-tallied, #3458
 * follow-up), and everything else (open) apart WITHOUT a second,
 * independent entry-boundary/field-extraction pass that could drift from
 * this one.
 */
function parseDeferredItemsWithStatus(content: string): Array<{ name: string; status: string }> {
  const deferredSection = collectSection(
    content,
    (h) => /^deferred\s+items$/i.test(h.text) && h.level === 2,
    { levelBounded: true },
  );
  const sectionBody = deferredSection ? deferredSection.body : content;

  const items: Array<{ name: string; status: string }> = [];

  // #3457: heading-delimited shape — an entry's fields live in sibling bullets
  // (`- **Status:** resolved`), so the bullet marker is stripped on EVERY line
  // before field extraction, not just line 0 (which `extractGapEntryFields`
  // does for the headless/Gaps shape, where a later `- ` line is a nested
  // sub-list, not a field).
  const headingEntries = splitDeferredHeadingEntriesDetailed(sectionBody);
  // The opener flags are HANDED DOWN rather than pre-applied (#3702 round 3,
  // m7/m8). Marker-stripping the lines here and passing the result meant the
  // reader's fence scan ran over text the splitter never saw, and the namer
  // stripped a marker off the heading TEXT. Both consumers now take the raw
  // lines plus the splitter's own per-line verdict — a rejected ordinal
  // ("3. status: resolved" as prose) still keeps its `3. ` and yields no field,
  // because that verdict is what carries the rejection.
  const entries = headingEntries !== null
    ? headingEntries.map((entry) => ({
      lines: entry.lines,
      opener: entry.opener,
      fields: extractGapEntryFields(entry.lines, DEFERRED_BULLET_MARKERS, entry.opener),
    }))
    : splitGapsEntries(sectionBody, DEFERRED_BULLET_MARKERS).map((entryLines) => ({
      lines: entryLines,
      opener: undefined,
      fields: extractGapEntryFields(entryLines, DEFERRED_BULLET_MARKERS),
    }));

  for (const { lines: entryLines, opener, fields } of entries) {
    const text = rawGapEntryText(entryLines, DEFERRED_BULLET_MARKERS, opener);
    if (!text) continue;

    items.push({ name: text, status: fields.status || '' });
  }

  // #2766: union with the table form — see parseDeferredTableItems. Executors
  // write this file by hand with no mandated shape, and a GFM table is a natural
  // choice for the common "test → failing seeds" case, which produced ZERO items.
  // Table rows carry no independently-parseable status column in general —
  // `parseDeferredTableItems` already excludes resolved/done/pass rows at its
  // own layer (status cell by leading keyword, other cells exactly) — so anything it
  // returns here is inherently open; `acknowledge` (#3458 follow-up) has no
  // representable field to write for a table row, so those are reported with
  // status `''` (never `resolved`/`acknowledged`) and remain permanently
  // un-acknowledgeable via the CLI writer — a known, deliberate limitation
  // (see `acknowledgeDeferredItem`'s doc comment).
  items.push(...parseDeferredTableItems(sectionBody).map((item) => ({ name: item.name, status: '' })));

  return items;
}

function parseDeferredItems(content: string): UatItem[] {
  return parseDeferredItemsWithStatus(content)
    .filter((entry) => leadingStatusKeyword(entry.status) !== 'resolved')
    .map((entry) => ({
      name: entry.name,
      result: 'unresolved',
      category: 'deferred',
    }));
}

/**
 * The line ending for an entry that ends the FILE, where the entry is a single
 * line and therefore carries no terminator of its own to copy. No entry-local
 * evidence exists here — the separator before the entry terminates the
 * PREVIOUS line, not this one — so this asks the weaker question that CAN be
 * answered: does anything before the entry, within the scope the caller passes,
 * contradict CRLF? Uniform CRLF across that scope is the one case where
 * appending a `\r\n` cannot make the file more irregular. It fails CLOSED:
 * any bare `\n` in scope, or no scope at all, yields LF.
 *
 * Adopted from #3773 (`crlfAtEof`), whose four counterexamples fixed the scope
 * and are ported alongside it. Every simpler choice is refuted by a named test:
 * the separator immediately PRECEDING the entry propagates an isolated CRLF
 * into an LF-dominant list, because it terminates the previous line rather than
 * this one — that is the algorithm this PR shipped through round 3 and it is
 * withdrawn here. The whole DOCUMENT rejects CRLF over an unrelated bare `\n`
 * elsewhere, inside a fenced block say. The deferred-items SECTION body is
 * right when a heading delimits one, and becomes the whole document when it
 * does not.
 *
 * Scope, therefore: the section body when `## Deferred Items` delimits one (its
 * own preamble belongs to that section), else the entry-list region, where only
 * the entries can be trusted.
 *
 * WITH ONE CORRECTION to #3773, which is its B4. The entry-list region goes
 * EMPTY exactly when the list is undelimited AND holds a single entry, since
 * the region runs from the first entry's start to the insertion point and those
 * coincide. `crlfAtEof('')` is `false`, so a bare `\n` was inserted into a CRLF
 * document — `'preamble\r\n\r\n- alpha'` gained one — which is the very defect
 * the fallback exists to close, and it breaks the fix's own uniform-CRLF
 * invariant. When the preferred region is empty the caller widens to everything
 * preceding the insertion point rather than asserting LF from no evidence. That
 * can only ever loosen a scope that was carrying zero information, and the
 * predicate stays fail-closed over the wider one, so a contradicting bare `\n`
 * still yields LF. An entry at offset 0 of an undelimited document has no
 * evidence under either scope and stays LF, rather than inventing an ending
 * from nothing.
 */
function crlfAtEof(before: string): boolean {
  return before.length > 0 && !/(^|[^\r])\n/.test(before);
}

// ─── acknowledgeDeferredItem ───────────────────────────────────────────────────

/** Result of `acknowledgeDeferredItem`. */
interface AcknowledgeDeferredItemResult {
  content: string;
  status: 'ok' | 'not_found' | 'ambiguous' | 'unsupported_heading_shape' | 'already_resolved' | 'match_verification_failed';
}

/**
 * CLI-writer half of the #3458 follow-up deferred_items suppression seam.
 * Sets the ONE deferred entry whose rendered text (`rawGapEntryText`, the
 * same value `parseDeferredItemsWithStatus`/the audit's JSON output surface
 * as `name`/`text`) exactly equals `targetText` to `status: acknowledged` —
 * a NEW terminal value, distinct from the existing `resolved` (which keeps
 * meaning "actually fixed"). This is the marker for this category: unlike
 * every other audit category (a sibling `audit_acknowledged` frontmatter map
 * that never touches the artifact's own `status:`), a deferred-items.md
 * entry's `status:` field carries no OTHER meaning, so the field itself
 * doubles as the marker — self-invalidating for free: edit the entry's
 * `status:` away from `acknowledged` (or delete the field) and it resurfaces
 * with no separate cleanup step, exactly like every other category's marker.
 *
 * #3781: the heading-delimited (#3457) entry shape is SUPPORTED. The
 * reader's own walk, `splitDeferredHeadingEntriesDetailed`, records each
 * entry's (start, end) character span in the SAME pass that groups its
 * lines — the technique `splitGapsEntriesWithSpans` already uses for the
 * headless shape — so there is no second walk for the writer to drift from
 * (#3702 round 5: upstream's fix shipped a hyphen-only sibling walk, and this
 * PR's widened grammar would have left it reading a different set of
 * entries than the reader; folding the spans into the one walk is what
 * keeps the writer and the reader on one grammar). The heading half,
 * `acknowledgeHeadingShapedEntry`, shares this function's guards and its
 * rewrite/insert machinery through the same `entryFieldLines` seam, with two
 * shape-specific rules: the status search runs over the READER-form lines
 * (the heading TEXT on a leaf's line 0 — including the corner where that
 * text itself parses as a status field, rewritten with its ATX prefix
 * preserved), and the insert branch inserts after the entry's LAST NON-BLANK
 * line, because a heading entry's body is frequently a soft-wrapped
 * sentence and splicing after line 0 would split it (#3781's sentence-split
 * trap). Entries whose span embeds a GFM table row are non-contiguous (table
 * lines are excluded from entries) and still refuse
 * (`unsupported_heading_shape`) rather than risk a wrong-entry write; the
 * fully-headless shape below is byte-for-byte the pre-#3781 path.
 *
 * Also refuses `ambiguous` (2+ entries share the exact same text — status must
 * be unique to identify one) and `not_found`, and is a no-op
 * (`already_resolved`) on an entry already carrying `status: resolved` — the
 * verdict-preserving direction: acknowledging a genuinely-fixed item would
 * silently downgrade its terminal state.
 *
 * SPAN-CARRIED, not re-searched (F1, #3458 follow-up review — see
 * `splitGapsEntriesWithSpans`'s doc comment): the target entry's location
 * within `sectionBody` is the (start, end) character span recorded by
 * `splitGapsEntriesWithSpans` in the SAME pass that produced `entryLines` /
 * `targetText` above — never re-derived afterwards by searching. The
 * previous implementation re-found the entry with a regex anchored on its
 * own (escaped) exact text; that regex necessarily matches the FIRST
 * occurrence of that text within `sectionBody`, which is not always the
 * entry that was actually selected (a continuation/quoted line inside an
 * EARLIER or LATER entry can carry byte-identical text) — and because the
 * mis-targeted span is byte-identical to `targetText`, no downstream check
 * on the WRITTEN text could ever distinguish a wrong-entry write from a
 * correct one. Carrying the span removes the re-derivation step entirely:
 * there is no second search to mis-target.
 *
 * Section-anchored (BLOCKER 1, #3458 follow-up review): the span is
 * `sectionBody`-relative — the SAME string `matches`/the `ambiguous` guard
 * were computed over — not `content`-relative, so an identical bullet living
 * outside `## Deferred Items` (e.g. in an unrelated `# Notes` or a
 * UAT/VERIFICATION body) can never steal the write. The span is translated
 * into `content`-relative offsets via `deferredSection.bodyStart` (the
 * section's own start offset, an invariant `collectSection` guarantees:
 * `content.slice(bodyStart, bodyEnd) === body`). Before writing, the
 * spanned text's own raw entry is re-derived and compared against
 * `targetText` one more time — this is now a GENUINE invariant check (the
 * span was computed by `splitGapsEntriesCore`'s independent offset
 * bookkeeping, a different code path than the `entryLines`/`targetText`
 * comparison above), not a no-op — if it does not match, the write is
 * refused with `match_verification_failed` rather than risk touching the
 * wrong span.
 */
function acknowledgeDeferredItem(content: string, targetText: string): AcknowledgeDeferredItemResult {
  const deferredSection = collectSection(
    content,
    (h) => /^deferred\s+items$/i.test(h.text) && h.level === 2,
    { levelBounded: true },
  );
  const sectionBody = deferredSection ? deferredSection.body : content;

  // #3781: the heading-delimited shape carries its own spans, recorded by
  // the reader's walk; the headless path below is unchanged.
  const headingEntries = splitDeferredHeadingEntriesDetailed(sectionBody);
  if (headingEntries !== null) {
    return acknowledgeHeadingShapedEntry({ content, sectionBody, deferredSection, headingEntries, targetText });
  }

  const entries = splitGapsEntriesWithSpans(sectionBody, DEFERRED_BULLET_MARKERS);
  const matches = entries
    .map((entry) => ({ entry, text: rawGapEntryText(entry.lines, DEFERRED_BULLET_MARKERS) }))
    .filter((e) => e.text === targetText);

  if (matches.length === 0) return { content, status: 'not_found' };
  if (matches.length > 1) return { content, status: 'ambiguous' };

  const { entry } = matches[0];
  const { lines: entryLines, start, end } = entry;
  const fields = extractGapEntryFields(entryLines, DEFERRED_BULLET_MARKERS);
  if (leadingStatusKeyword(fields.status) === 'resolved') {
    return { content, status: 'already_resolved' };
  }

  // Anchor to the SAME section body `matches`/the `ambiguous` guard above
  // were computed over (BLOCKER 1) — never the whole `content`, which could
  // contain an identical bullet elsewhere. `start`/`end` are the entry's own
  // span, carried directly from `splitGapsEntriesWithSpans` — no re-search.
  const sectionOffset = deferredSection ? deferredSection.bodyStart : 0;
  const matchedLines = sectionBody.slice(start, end).split('\n');

  // Genuine invariant re-verification (see doc comment above): the span was
  // computed by a code path independent of the `entryLines`/`targetText`
  // comparison that selected this entry — this catches real drift between
  // the two rather than a regex trivially guaranteed to agree with itself.
  const strippedForVerify = matchedLines.map((l) => l.replace(/\r$/, ''));
  if (rawGapEntryText(strippedForVerify, DEFERRED_BULLET_MARKERS) !== targetText) {
    return { content, status: 'match_verification_failed' };
  }

  const matchIndexInContent = sectionOffset + start;
  // Locate the status line with the READER'S OWN classifier, never a
  // writer-side regex (#3702 round 3, B1/B3 — the shape is #3773's,
  // parameterised here by the widened marker set per the round-3 review's
  // prescribed end state). The only line worth rewriting in place is one the
  // reader will read back as `fields.status`.
  //
  // What this closes: round 2 widened the writer's finder to the deferred
  // marker set while `extractGapEntryFields` still read a marker only on line
  // 0. A nested `  * status: pending` was therefore SELECTED by the writer and
  // invisible to the reader — acknowledge rewrote it, returned `ok`, and the
  // item stayed outstanding forever. Measured against a `next` build: `*`, `+`
  // and `1.` all resolved on base and stopped resolving here, so it was a
  // regression, not a gap in new behaviour. The hyphen form of the same shape
  // (`  - status:`) was already broken on `next`; it is fixed here too, since
  // one classifier cannot be right for three markers and wrong for the fourth.
  //
  // A line the reader skips falls through to the INSERT branch, which writes a
  // line the reader does read — the fail-safe direction. That covers a bare
  // capitalised `Status:` (the reader stores it under `Status`, not `status`)
  // and a `status:` line inside a fenced block, both of which the writer must
  // NOT rewrite in place. Selecting either one produced an entry that could not
  // be acknowledged at all; that is why the selection goes through
  // `entryFieldLines` rather than the classifier directly.
  const statusLineIdx = entryFieldLines(matchedLines, DEFERRED_BULLET_MARKERS)
    .findIndex((field) => field?.key === 'status');

  // Per-line CRLF preservation is the honest in-memory contract. The lines
  // here are RAW — `audit acknowledge` hands this function the `readFileSync`
  // content of an on-disk `deferred-items.md`, and `_normalizeMd` runs only on
  // WRITE — so on a CRLF document every line but the span's last still carries
  // its `\r`. The write path's whole-file normalization still decides what
  // reaches disk; this function does not duplicate that decision, and it no
  // longer silently drops the `\r` either. (Round 2's comment here argued the
  // opposite contract. It is withdrawn: #3773 documents per-line preservation
  // in this same function, and two opposite contracts in one function was a
  // round-3 blocker in its own right.)
  let newMatchedLines: string[];
  if (statusLineIdx === -1) {
    const bulletIndentMatch = matchedLines[0].replace(/\r$/, '').match(DEFERRED_BULLET_MARKERS.strip);
    // The entry's own indent CHARACTERS, never a count of them — a tab counted
    // as one column and re-emitted as one space puts a 3-space continuation
    // under a tab-indented bullet. Identical output for all-space indents.
    const continuationIndent = `${bulletIndentMatch ? bulletIndentMatch[1] : ''}  `;
    // The new line goes right after line 0, so line 0 stops being the span's
    // last line. Under CRLF the span's last line is the one WITHOUT a `\r`
    // (the file's own `\r\n` follows the span), so the ending is read from the
    // entry's OWN boundary and never sniffed from the whole document — a
    // mixed-ending file must keep its LF opener. At end-of-file there is no
    // following separator, so the boundary immediately PRECEDING the entry is
    // the remaining local evidence; an entry at offset 0 has neither and stays
    // LF rather than inventing an ending from nothing.
    const line0HadCr = matchedLines[0].endsWith('\r');
    // A single-line entry's line 0 IS the span's last line, so its own
    // terminator sits OUTSIDE the span and the separator FOLLOWING the span is
    // the evidence. At end-of-file there is no such separator, and reading its
    // absence as "not CRLF" is what joined a CRLF entry to its inserted line
    // with a bare `\n`. `crlfAtEof` answers the weaker question that remains,
    // over the entry's own SECTION when one is delimited and the entry list
    // alone when none is — widening to everything before the insertion point
    // only where that region is empty, which is #3773's B4. See its doc comment.
    const spanEnd = matchIndexInContent + (end - start);
    const eofScope = sectionBody.slice(deferredSection ? 0 : entries[0].start, start)
      || sectionBody.slice(0, start);
    const crlf = matchedLines.length > 1
      ? line0HadCr
      : content.startsWith('\r\n', spanEnd)
        || (spanEnd >= content.length && crlfAtEof(eofScope));
    newMatchedLines = [
      crlf ? `${matchedLines[0].replace(/\r$/, '')}\r` : matchedLines[0],
      `${continuationIndent}status: acknowledged${line0HadCr ? '\r' : ''}`,
      ...matchedLines.slice(1),
    ];
  } else {
    // Rewrite at the offset the CLASSIFIER reported, rather than through a
    // second regex of the writer's own. This is what makes the selection and
    // the rewrite structurally incapable of disagreeing: a status line the
    // classifier can select is one whose value offset it has already
    // computed, so there is no shape it selects and then fails to rewrite.
    // (A widened classifier over a hyphen-only rewrite regex is exactly that
    // failure — it would select `* status: open` and hand back the line
    // untouched.) The key's own spelling and any `**bold**` wrapper survive
    // because only the value is replaced.
    const raw = matchedLines[statusLineIdx];
    const cr = raw.endsWith('\r') ? '\r' : '';
    const line = raw.slice(0, raw.length - cr.length);
    const field = parseGapEntryFieldLine(line, DEFERRED_BULLET_MARKERS, statusLineIdx === 0)!;
    const prefix = line.slice(0, field.valueStart);
    // `status:acknowledged` reads back fine, but a bare colon with no
    // separator is not what this file's convention looks like; supply one only
    // when the source had none.
    const sep = /[ \t]$/.test(prefix) ? '' : ' ';
    newMatchedLines = matchedLines.slice();
    newMatchedLines[statusLineIdx] = `${prefix}${sep}acknowledged${cr}`;
  }

  // NO post-write read-back guard here, deliberately (round 4, B3). Round 3
  // added one — `rewrite_not_readable` — after a fenced `status:` line proved
  // the writer could select a line the reader would not read back. Round 3
  // then closed that divergence STRUCTURALLY, by routing the writer's line
  // selection and the reader's field extraction through the one
  // `entryFieldLines` seam above, and the guard became unreachable from the
  // public API: 21 document shapes were driven against it (fence openers on
  // the bullet line for every marker, duplicate and triplicate `status:`
  // lines, bolded and nested variants, fences between duplicates) and none
  // reached it.
  //
  // An unreachable branch is not free here. This repo's own
  // `RULESET.TESTS.mutation-score` runs Stryker incrementally over changed
  // files at an 80% threshold and says to "treat surviving mutant as a failing
  // test specification"; an undriven `if` is exactly that. The only seam that
  // would drive it is routing this call through the module's exports so a test
  // could stub it — production surface reshaped for a test, which is a worse
  // trade than the guard is worth now that construction, not assertion,
  // enforces the invariant.
  //
  // What that gives up, stated plainly rather than hidden: if a future change
  // re-splits the writer's selection from the reader's extraction, this
  // function returns `ok` over an item that stays outstanding — the original
  // #3702 defect class. `match_verification_failed` does NOT backfill it; that
  // check runs BEFORE the write and compares the matched span to the target,
  // so it cannot see a post-write read-back failure. The protection against
  // re-splitting is the shared seam plus the round-3 tests that pin it, not a
  // runtime assertion.

  const newContent = content.slice(0, matchIndexInContent) + newMatchedLines.join('\n') + content.slice(matchIndexInContent + (end - start));
  return { content: newContent, status: 'ok' };
}

/**
 * #3781 — strip an ATX heading prefix, mirroring `tokenizeHeadings`' own ATX
 * regex (≤3 leading spaces, 1–6 `#`, space/tab separator, optional closing
 * `#` sequence) so the raw heading line reconciles byte-exactly with the
 * hash-stripped `text` the reader exposes. Returns null when the line is not
 * an ATX heading line.
 */
function stripAtxPrefix(line: string): string | null {
  const m = /^( {0,3})(#{1,6})([ \t]+.*|[ \t]*)?$/.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  return m[3] === undefined
    ? ''
    : m[3].replace(/^[ \t]+/, '').replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '').trim();
}

/**
 * #3781 — the heading-shaped half of `acknowledgeDeferredItem`, sharing the
 * headless path's guards (not_found / ambiguous / already_resolved /
 * match_verification_failed) and its rewrite/insert machinery, with the two
 * shape-specific rules documented on `acknowledgeDeferredItem` (reader-form
 * status search incl. the leaf line-0 ATX corner; insert after the entry's
 * last non-blank line). Extracted so the headless path stays byte-identical.
 *
 * Every question about an entry is asked of the READER'S OWN answer (#3702
 * round 3, B1/B3 — restated here rather than re-implemented): identity is
 * `rawGapEntryText` over the walk's lines and opener flags, exactly as
 * `parseDeferredItemsWithStatus` names the entry; the status line is whichever
 * line `entryFieldLines` classifies as `status`, so a fenced `status:` or a
 * rejected-ordinal prose line is never selected; and the rewrite lands at the
 * offset the classifier reported. Upstream's #3781 carried its own
 * hyphen-only walk and its own status regexes for this shape; under the
 * widened marker grammar those would have read a different entry set than
 * the reader and re-opened the writer/reader drift this PR closes.
 */
function acknowledgeHeadingShapedEntry({ content, sectionBody, deferredSection, headingEntries, targetText }: {
  content: string;
  sectionBody: string;
  deferredSection: { body: string; bodyStart: number } | null;
  headingEntries: DeferredHeadingEntry[];
  targetText: string;
}): AcknowledgeDeferredItemResult {
  const matches = headingEntries.filter(
    (e) => rawGapEntryText(e.lines, DEFERRED_BULLET_MARKERS, e.opener) === targetText,
  );
  if (matches.length === 0) return { content, status: 'not_found' };
  if (matches.length > 1) return { content, status: 'ambiguous' };
  const entry = matches[0];
  // A table row inside the span: the walk skipped it, so `lines` is not 1:1
  // with the raw slice and no write can be anchored. Refuse, as before #3781.
  if (entry.embeddedTable) return { content, status: 'unsupported_heading_shape' };
  const fields = extractGapEntryFields(entry.lines, DEFERRED_BULLET_MARKERS, entry.opener);
  if (leadingStatusKeyword(fields.status) === 'resolved') {
    return { content, status: 'already_resolved' };
  }

  const sectionOffset = deferredSection ? deferredSection.bodyStart : 0;
  const rawLines = sectionBody.slice(entry.start, entry.end).split('\n');
  // The reader-form of the raw slice, index-aligned with it: a leaf's line 0
  // is the heading TEXT (re-derived from the span's own bytes, not copied
  // from the walk, so the verification below is genuine), every other line
  // CR-stripped. Markers stay on the lines — the classifier strips them per
  // the opener flags, exactly as the reader does.
  const readerLines = rawLines.map((raw, i) => {
    const line = raw.replace(/\r$/, '');
    return i === 0 && entry.kind === 'leaf' ? (stripAtxPrefix(line) ?? line) : line;
  });
  // Genuine invariant re-verification: the identity re-derived from the
  // span's bytes must be the identity that selected the entry — the span was
  // recorded by offset bookkeeping independent of that comparison.
  if (readerLines.length !== entry.lines.length
    || rawGapEntryText(readerLines, DEFERRED_BULLET_MARKERS, entry.opener) !== targetText) {
    return { content, status: 'match_verification_failed' };
  }

  const statusLineIdx = entryFieldLines(readerLines, DEFERRED_BULLET_MARKERS, entry.opener)
    .findIndex((field) => field?.key === 'status');

  let newRawLines: string[];
  if (statusLineIdx === -1) {
    // Insert branch: after the entry's LAST NON-BLANK line — a heading
    // entry's body is frequently a soft-wrapped sentence, and splicing after
    // line 0 would split it in half (#3781's sentence trap). The headless
    // (no-heading-anywhere) path keeps its own splice-after-line-0 shape.
    // …and never INSIDE a fence (round 5, RV6.5 review): an entry whose body
    // ends in a fenced block — closed or, worse, unclosed and so running to
    // the entry's end — would otherwise receive its marker as fence content,
    // a line the reader never reads: `ok` returned, item still outstanding.
    // Walk back over blank and fenced lines alike, classified exactly as the
    // reader classifies them, so the marker lands on a line the reader reads.
    const fencedInEntry = entryFencedLines(readerLines, DEFERRED_BULLET_MARKERS, entry.opener);
    let last = rawLines.length - 1;
    while (last > 0 && (readerLines[last].trim() === '' || fencedInEntry.has(last))) last--;
    // A pending entry's continuation sits two columns inside its own marker
    // indent (the entry's indent CHARACTERS, as the headless path does); a
    // leaf's body lines are sibling bullets, and an indented bare field line
    // among them is what the reader reads on that shape.
    const indent = entry.kind === 'pending'
      ? `${rawLines[0].replace(/\r$/, '').match(DEFERRED_BULLET_MARKERS.strip)?.[1] ?? ''}  `
      : '  ';
    // The inserted line copies the ending of the line it follows. When that
    // line is the span's LAST, its terminator sits outside the span: the
    // separator following the span decides, else (end of file) the section's
    // own evidence — the same rule the headless path applies to line 0.
    const followsLast = last === rawLines.length - 1;
    const spanEnd = sectionOffset + entry.end;
    const prevCr = followsLast
      ? content.startsWith('\r\n', spanEnd) || (spanEnd >= content.length && crlfAtEof(sectionBody.slice(0, entry.start)))
      : rawLines[last].endsWith('\r');
    newRawLines = rawLines.slice();
    if (followsLast && prevCr) newRawLines[last] = `${rawLines[last].replace(/\r$/, '')}\r`;
    newRawLines.splice(last + 1, 0, `${indent}status: acknowledged${!followsLast && prevCr ? '\r' : ''}`);
  } else {
    // Rewrite at the offset the CLASSIFIER reported, on the RAW line — the
    // marker, the indent, the key's spelling and any `**bold**` wrapper all
    // survive because only the value is replaced. A leaf's line 0 is the
    // heading line, so its ATX prefix is put back in front of the rewritten
    // text (the reader reads the heading text itself as the field there).
    const raw = rawLines[statusLineIdx];
    const cr = raw.endsWith('\r') ? '\r' : '';
    const line = raw.slice(0, raw.length - cr.length);
    const reader = readerLines[statusLineIdx];
    const field = parseGapEntryFieldLine(reader, DEFERRED_BULLET_MARKERS, stripsMarkerAt(statusLineIdx, entry.opener))!;
    const prefix = reader.slice(0, field.valueStart);
    const sep = /[ \t]$/.test(prefix) ? '' : ' ';
    const leafLine0 = statusLineIdx === 0 && entry.kind === 'leaf';
    const atx = leafLine0 ? (/^( {0,3}#{1,6}[ \t]+)/.exec(line)?.[1] ?? '') : '';
    // A closing `#` sequence is Markdown the reader ignores; keep it (RV6.5).
    const closing = leafLine0 ? (/[ \t]+#+[ \t]*$/.exec(line)?.[0] ?? '') : '';
    newRawLines = rawLines.slice();
    newRawLines[statusLineIdx] = `${atx}${prefix}${sep}acknowledged${closing}${cr}`;
  }

  const matchIndexInContent = sectionOffset + entry.start;
  const newContent = content.slice(0, matchIndexInContent) + newRawLines.join('\n') + content.slice(matchIndexInContent + (entry.end - entry.start));
  return { content: newContent, status: 'ok' };
}

/**
 * The two regex shapes a bullet-aware walk needs over one marker set: `open`
 * detects an entry-opening marker, `strip` additionally captures the line's
 * remaining content. Carrying both in ONE object is what keeps a detection
 * site and its matching strip site from drifting to different marker sets —
 * the asymmetry #3702 warns about (widen what OPENS an entry without widening
 * what is STRIPPED before field extraction, and a status field written under
 * the new marker never resolves its entry).
 */
interface BulletMarkers {
  /** `^(indent)(<marker>)\s` — group 1 is the indent, group 2 the marker token. */
  open: RegExp;
  /** `^(indent)<marker>\s+(rest)$` — group 1 indent, group 2 rest-of-line. */
  strip: RegExp;
  /**
   * Honour Markdown block structure — thematic breaks close the list, fenced
   * code neither opens an entry nor carries a field (#3702 round 2, M1/M2),
   * and indents are measured in CommonMark columns rather than raw characters.
   * `false` for the Gaps grammar, which #3702's ruling keeps byte-for-byte on
   * its `next` behaviour; `true` for the deferred-items grammar. Carried on the
   * marker set rather than as a second parameter so a caller cannot widen one
   * without the other.
   */
  blockStructure: boolean;
}

/**
 * Hyphen-only markers — the `## Gaps` form, unchanged by #3702. Gaps entries
 * come from a template that mandates the hyphen YAML-lite shape, so widening
 * that section's grammar is not what the deferred-items ruling required; the
 * shared splitting seam is parameterised rather than widened wholesale so the
 * Gaps path stays byte-for-byte on its existing behaviour.
 */
const HYPHEN_BULLET_MARKERS: BulletMarkers = {
  open: /^(\s*)(-)\s/,
  strip: /^(\s*)-\s+(.*)$/,
  blockStructure: false,
};

/**
 * Deferred-items markers (#3702): the standard Markdown list markers, not the
 * hyphen alone. `deferred-items.md` has NO template and no mandated shape —
 * executors write it by hand (the same premise that justified the #2766 table
 * union) — so an author reaching for `*`, `+` or `1.` wrote a list by every
 * Markdown definition while this parser contributed ZERO entries for it. The
 * hyphen restriction was a regex literal inherited from the Gaps seam, never a
 * stated decision: measured in the wild, non-empty records parsed to a clean
 * zero, and a MIXED file dropped its non-hyphen entries while keeping their
 * hyphenated siblings — under-reporting without ever looking empty.
 *
 * Deliberately NOT widened to prose: "prose is not an item" is this parser's
 * pre-existing, test-asserted contract (the `# Notes` case) and is untouched
 * here. An asterisk bullet is not prose, and a `|` row is not a list marker —
 * table lines are still skipped before the body-bullet flag can be set, so
 * `parseDeferredTableItems` keeps sole ownership of table bodies and the
 * #2766 anti-double-count property holds unchanged.
 *
 * The paren-terminated ordered form (`1)`) is out of scope for this fix: the
 * #3702 ruling scopes the widening to `*`, `+` and the dot-terminated ordered
 * marker.
 *
 * `DEFERRED_MARKER_ALT` is THE source every deferred-items marker regex is
 * built from (#3702 round 2, M3). Since round 3 that is the splitter's
 * `open`/`strip` pair here and nothing else: `acknowledgeDeferredItem`'s two
 * status-line shapes used to be derived from it too, and are now deleted in
 * favour of the reader's classifier. CommonMark
 * §5.2: bullet markers `-`, `*`, `+`; an ordered marker is 1-9 digits and a
 * `.` (round-1's `\d+` was uncapped). The marker is followed by a space or a
 * tab — `[ \t]`, where round 1 wrote `\s`, which also accepted `\r`.
 * `markdown-sectionizer`'s `iterateBullets` is the repo's other list-marker
 * grammar; the `#3702 round 2: marker-grammar parity` test pins this one to
 * it on the shared vocabulary and names the two points they deliberately
 * differ (tab after the marker, the 9-digit cap).
 */
const DEFERRED_MARKER_ALT = '(?:[-*+]|\\d{1,9}\\.)';
const DEFERRED_BULLET_MARKERS: BulletMarkers = {
  open: new RegExp(`^(\\s*)(${DEFERRED_MARKER_ALT})[ \\t]`),
  strip: new RegExp(`^(\\s*)${DEFERRED_MARKER_ALT}[ \\t]+(.*?)\\r?$`),
  blockStructure: true,
};

// `acknowledgeDeferredItem` carries NO status-line regex of its own (#3702
// round 3, B1/B3). It used to hold two — a finder and a rewrite — derived
// from `DEFERRED_MARKER_ALT` so the two WRITER shapes could not drift from
// each other. That kept the wrong pair in step: the finder's peer is the
// READER, and widening detection without widening the read is what made a
// nested `  * status:` line selectable by the writer and invisible to
// `extractGapEntryFields`. Both are gone; the writer now locates its line
// through `parseGapEntryFieldLine`, the reader's own classifier, and rewrites
// at the offset that classifier reports. See `parseGapEntryFieldLine`.

/**
 * CommonMark §4.1 thematic break: up to 3 spaces of indent, then three or
 * more of the SAME `-`, `*` or `_`, optionally space/tab-separated, and
 * nothing else. `- - -`, `* * *` and `+ + +` all also match a list opener —
 * `- - -` was a phantom `"- -"` entry on base, and #3702's widening added the
 * other two (#3702 round 2, M1). `+ + +` is not a CommonMark break, but it is
 * the same authoring gesture and no less garbage as an entry name, so the
 * class here is "three-or-more of one marker character, nothing else". The
 * indent is unbounded, not CommonMark's `{0,3}`: this parser reads a list at
 * any indent (see `#3702 round 2` m1), so a separator drawn at any indent is
 * a separator too — otherwise `    * * *` is a phantom entry named `* *`.
 */
const THEMATIC_BREAK_RE = /^[ \t]*([-*+_])(?:[ \t]*\1){2,}[ \t]*$/;

/**
 * The deferred grammar's line view for fence classification: the SAME lines,
 * with leading whitespace removed (#3702 round 4, M2).
 *
 * `scanFencedBlocks` is CommonMark, and CommonMark caps a fence delimiter's
 * indent at three spaces — a fourth makes it an indented code block instead.
 * The deferred grammar deliberately opted out of that cliff everywhere else:
 * an entry opener is `[ \t]*`-indented and `THEMATIC_BREAK_RE` is
 * `^[ \t]*`. Leaving the fence rule at CommonMark's cap while items and
 * breaks are unbounded is not a conservative choice, it is an inconsistent
 * one, and it is REACHED BY ORDINARY DOCUMENTS: a fenced block written under a
 * nested bullet sits at four spaces, so its `status: resolved` line resolved
 * the entry containing it. That is the #3702 silent-resolution defect class in
 * a new place — driven, at indents 4, 5, 8 and a leading tab, before this fix.
 *
 * Still NO second fence dialect (the rule `blankIndentedFenceDelimiters`
 * states): the classification is done by `scanFencedBlocks`, the one exported
 * CommonMark state machine, over a de-indented view. Run lengths, backtick
 * vs tilde, closer-must-match-and-not-trail and info-string rules are all
 * still that engine's answers, not re-derived here; the unterminated case is
 * its answer too, bounded by the walk (round 5, B1 — see `scanFencesFrom`). Indent is the only dimension this hides from it, and it is
 * the exact dimension the deferred grammar has already declared it does not
 * measure. Index alignment is 1:1 by construction — `map` preserves length —
 * so every line index the engine returns still addresses the original line.
 *
 * Scope: the deferred grammar only. Both marker-parameterised call sites gate
 * on `markers.blockStructure`, which the `## Gaps` set does not set, so Gaps
 * reaches an empty set and is untouched by this — the same opt-out
 * `indentWidth` documents for the indent half.
 */
function deindentedForFences(lines: string[]): string[] {
  return lines.map((line) => line.replace(/^[ \t]+/, ''));
}

/**
 * Indices (into `lines`) of every line that sits inside a fenced code block,
 * delimiters included — by the sectionizer's own fence state machine, so a
 * `~~~` fence, an indented fence and an unterminated fence (runs to the end)
 * are classified exactly as `stripFencedCode` would (#3702 round 2, M2), at
 * ANY indent (round 4, M2 — see `deindentedForFences`).
 * #3702's wild records carry reproduction blocks; `+`-prefixed diff lines and
 * `1.`-numbered steps are their normal content, not entries.
 *
 * ENTRY-scoped: `lines` are ONE entry's lines (`entryFieldLines`), so an
 * unterminated fence "running to the end" runs to the end of that entry —
 * exactly the bound the section-level walks give it (round 5, B1; see
 * `scanFencesFrom`). The two classifications agree by construction.
 */
function fencedLineSet(lines: string[]): Set<number> {
  const fenced = new Set<number>();
  for (const block of scanFencedBlocks(deindentedForFences(lines))) {
    const last = block.closeLineIdx === -1 ? lines.length - 1 : block.closeLineIdx;
    for (let i = block.openLineIdx; i <= last; i++) fenced.add(i);
  }
  return fenced;
}

/**
 * Fence classification for a SECTION-level walk (round 5, B1). Terminated
 * fences are classified wholesale, as `fencedLineSet` does. The UNTERMINATED
 * fence is the difference: `scanFencedBlocks` runs it to the end of the
 * document, and so did round 4 — at any indent, since round 4's M2 — so one
 * stray delimiter swallowed every entry after it into the entry before it.
 * `- a` / blank / four-space ``` / blank / `- b` yielded ONE entry where
 * `next` yields two: a widening that made an already-counted item vanish,
 * in the direction of silent data loss, on the exact mixed-file shape #3702
 * exists to close.
 *
 * The rule now: an unterminated fence runs to the end of its ENTRY, never
 * past it. That is CommonMark's own answer for a fence inside a list item —
 * the fence closes when its container does, and the container closes at the
 * next item at its level — extended to a document-level stray delimiter,
 * where CommonMark would swallow to end-of-file and this parser's fail-safe
 * rule (surface a questionable entry rather than drop a real one) will not.
 * The scan therefore reports the unterminated opener's index and leaves the
 * bound to the walk, which knows what a top-level item is: on reaching one,
 * the walk RESCANS from that line, so a delimiter after the bound is read on
 * its own terms rather than as the content of a fence that has ended. Still
 * no second fence dialect — every block boundary is `scanFencedBlocks`'
 * answer; the walk contributes only the bound.
 */
interface FenceScan {
  /** Lines inside a TERMINATED fence, delimiters included. */
  fenced: Set<number>;
  /** Every fence opener, terminated or not — an opener ends the list runs at its level, as a paragraph does. */
  openers: Set<number>;
  /** Opener index of the one unterminated fence in scope, else -1. Lines from it onward are fenced until the walk bounds it. */
  unterminatedFrom: number;
}

function scanFencesFrom(lines: string[], from: number, to: number = lines.length): FenceScan {
  const scan: FenceScan = { fenced: new Set<number>(), openers: new Set<number>(), unterminatedFrom: -1 };
  for (const block of scanFencedBlocks(deindentedForFences(lines.slice(from, to)))) {
    const open = block.openLineIdx + from;
    scan.openers.add(open);
    if (block.closeLineIdx === -1) {
      scan.unterminatedFrom = open; // always the scan's last block
      break;
    }
    for (let i = open; i <= block.closeLineIdx + from; i++) scan.fenced.add(i);
  }
  return scan;
}

/** The scan a grammar without block structure (`## Gaps`) walks under: nothing is fenced. Never mutated. */
const NO_FENCES: FenceScan = { fenced: new Set<number>(), openers: new Set<number>(), unterminatedFrom: -1 };

/**
 * Does `line` LOOK like a top-level list item under `markers` — a marker at
 * or above the base indent, start value ignored? The bound an unterminated
 * fence runs to (round 5, B1; see `scanFencesFrom`). Shape rather than the
 * ordered-start rule, because the list memory inside a fence is not evidence
 * of anything, and closing a stray fence one line early errs in the
 * surfacing direction.
 */
function topLevelItemShape(line: string, markers: BulletMarkers, baseIndent: number | null): boolean {
  const m = line.match(markers.open);
  return m !== null && (baseIndent === null || indentWidth(m[1], markers) <= baseIndent);
}

/**
 * Per-indent LIST memory (#3702 round 2, round review; widened round 5, M2):
 * each list level remembers whether a list is OPEN there, so an ordered
 * marker that does not start at `0.`/`1.` is an item when it continues or
 * follows a list at its level, and prose otherwise. A new opener at indent
 * `d` resets every deeper level (a new item starts new sub-lists); a
 * paragraph after a blank at indent `d` ends the lists at `d` and deeper; a
 * thematic break or a heading clears everything.
 *
 * Round 2 keyed this on whether the previous opener was ORDERED, so a bullet
 * item closed the run and `1. a` / `- b` / `5. c` folded `5. c` into `b` —
 * the mixed-file under-report #3702 names as the shape that bites. In
 * CommonMark `5. c` there opens a fresh ordered list (`start=5`): a non-1
 * ordinal is refused only where it would INTERRUPT A PARAGRAPH (§5.3), and
 * after a list item it interrupts nothing. Keying on "a list is open here"
 * is that rule as far as this parser can state it without a paragraph model.
 */
class ListRuns {
  private readonly byIndent = new Set<number>();
  at(indent: number): boolean { return this.byIndent.has(indent); }
  opened(indent: number): void {
    for (const d of [...this.byIndent]) if (d > indent) this.byIndent.delete(d);
    this.byIndent.add(indent);
  }
  endedAt(indent: number): void {
    for (const d of [...this.byIndent]) if (d >= indent) this.byIndent.delete(d);
  }
  clear(): void { this.byIndent.clear(); }
}

/**
 * Leading-whitespace width of a line in CommonMark COLUMNS (§2.2: a tab
 * advances to the next multiple of 4), so `\t` and ` ` are different levels
 * and `\t` equals four spaces — character counting aliased them.
 */
/**
 * Indent WIDTH under a grammar (#3702 round 2, review round 6). The deferred
 * grammar measures CommonMark columns; the Gaps grammar keeps `next`'s raw
 * character count, because its `blockStructure: false` opt-out promises
 * byte-for-byte parity and a column measure silently breaks it — a
 * tab-indented Gaps item followed by a two-space one split into two entries
 * where `next` folded them into one, and the reverse pair folded where `next`
 * split. The opt-out now covers indent semantics, not only fences and breaks.
 */
function indentWidth(indent: string, markers: BulletMarkers): number {
  return markers.blockStructure ? indentOf(indent) : indent.length;
}

function indentOf(line: string): number {
  let col = 0;
  for (const ch of line) {
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

/** A line classified as a list-item opener by `matchListOpener`. */
interface ListOpener {
  /** Width of the indent before the marker. */
  indent: number;
}

/**
 * Classify `line` as a list-item opener under `markers`, applying the
 * ORDERED-START rule (#3702 round 2, B2; round 5, M1/M2): a dot-terminated
 * ordered marker opens an item when it starts at `0.` or `1.` (`01.`
 * included), or when a list is already open at its level (`inList` — the
 * caller's per-indent memory).
 *
 * Why: `\d{1,9}\.` alone reads ordinary prose as a list. "2026. was a bad
 * year for this module" and, under a `### Notes` heading, "3. is the number
 * of retries we settled on." are both sentences, and both opened an entry on
 * round 1 — the second one straight through the "prose is not an item"
 * contract that round claimed to preserve. CommonMark §5.3 faces the same
 * ambiguity when an ordered list would interrupt a paragraph and resolves it
 * the same way: the list must start with 1. This parser has no paragraph
 * model, so it applies that rule wherever NO list is open at the line's
 * level — the positions a sentence can occupy. Where a list IS open,
 * CommonMark accepts any start (a list item interrupts no paragraph), and so
 * does this. Numbers after the first are ignored, as CommonMark ignores
 * them, so `1. / 3. / 7.` is a three-item run.
 *
 * `0.` is accepted as a start (round 5, M1): CommonMark §5.2 permits any
 * 1-9-digit start number and a `0.`-numbered list is ordinary; refusing it
 * dropped ONLY the first item, since the run then started at `1.` — the
 * under-report that looks like a clean parse. A sentence opening with "0."
 * is not a shape anyone writes.
 *
 * Stated cost, pinned by test: a list whose first ordinal is 2 or more, at a
 * paragraph position, reads as prose UNTIL its first `0.`/`1.` line — the
 * loss is that prefix, not the whole list. Every ordered record the #3702
 * scan found starts at 1, and the hyphen-style `- ` alternative loses
 * nothing, so the trade buys the prose contract back at no measured cost.
 *
 * Bullet markers carry no rule — an asterisk bullet is not prose.
 */
function matchListOpener(line: string, markers: BulletMarkers, inList: boolean): ListOpener | null {
  const m = line.match(markers.open);
  if (!m) return null;
  const token = m[2];
  if (/^\d/.test(token) && !inList && parseInt(token, 10) > 1) return null;
  return { indent: indentWidth(m[1], markers) };
}

/**
 * Split a deferred-items section body into entries delimited by LEAF headings
 * (#3457). Returns `null` when the body contains no heading at all — the
 * caller then falls back to `splitGapsEntries`, keeping headless
 * one-bullet-per-item files byte-for-byte on the pre-#3457 path.
 *
 * A heading is a CONTAINER (group/provenance/title label, contributes no
 * entry) iff a deeper heading follows it that is not a closure record (below)
 * — a deeper heading lives inside its span. Otherwise it is a LEAF: an entry
 * boundary. This handles all three
 * corpus shapes without hardcoding a depth: flat `#` title + `##` entries
 * (title's next heading is deeper → container; each `##` followed by a
 * same-or-shallower heading → leaf), a `##` container with `###` entries
 * (container's next heading is deeper), and mixed-depth files where a
 * childless `##` entry sits alongside a `##` group with `###` children — every
 * childless heading is a leaf at whatever depth it is written. The shallower
 * rules the issue reports as already tried (split on every heading; shallowest
 * level; deepest level) each mis-count one of these shapes.
 *
 * A heading whose deeper headings are ALL closure records (`### Resolution`, `Resolved`, `Closure`) is
 * a LEAF too: those headings and their bodies join its entry, so a closed item stays one closed
 * entry (#6239).
 *
 * A leaf entry is [heading text, ...body lines up to the next heading] and is
 * kept only when its body (minus table lines) contains at least one list item
 * — any of `-`, `*`, `+` or a dot-terminated ordered marker (#3702; the
 * hyphen-only form silently dropped `*`/`+`/ordered bodies), where an
 * ordered marker counts only under `matchListOpener`'s ordered-start rule:
 * - a prose-only or bare heading contributes nothing — "prose is not an item"
 *   is this parser's pre-existing contract (see the `# Notes` case);
 * - a table-only body is left entirely to `parseDeferredTableItems`, which
 *   unions over the same section body, so the heading cannot double-count the
 *   table's rows.
 *
 * Lines before the first heading, and lines directly under a container heading
 * (before its first child), are split one-bullet-per-item by the unchanged
 * `splitGapsEntries` — headless parity, so loose bullets before a later
 * heading group (the mixed shape) stay one item each.
 */
/**
 * A heading-path entry: its lines, the splitter's per-line opener verdict,
 * and — since #3781 — where it sits in the section body, so the writer can
 * anchor a rewrite without a second walk.
 */
interface DeferredHeadingEntry {
  lines: string[];
  /** `opener[i]` — line `i` opened a list item under `matchListOpener`'s rules. */
  opener: boolean[];
  /** `leaf` — a childless heading's entry, `lines[0]` its heading TEXT; `pending` — a headless bullet in the preamble or directly under a container heading. */
  kind: 'leaf' | 'pending';
  /** Character span within the section body — `sectionBody.slice(start, end)` is the entry's own raw text, CRLF intact, its lines 1:1 with `lines`. Both -1 when `embeddedTable`. */
  start: number;
  end: number;
  /** A GFM table row sat inside the span. Table lines belong to `parseDeferredTableItems` and are never entry lines, so the raw slice and `lines` disagree and no write can be anchored (#3781). */
  embeddedTable: boolean;
}

/** Character offset of each line's start and end within the text they were split from (on `\n`). */
function lineOffsets(lines: string[]): { lineStarts: number[]; lineEnds: number[] } {
  const lineStarts: number[] = [];
  const lineEnds: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    lineStarts.push(cursor);
    cursor += line.length;
    lineEnds.push(cursor);
    cursor += 1; // the '\n' separator — absent after the final line, but nothing reads past it
  }
  return { lineStarts, lineEnds };
}

/** A heading that only records its parent's closure (`### Resolution`, `Resolved`, `Closure`), #6239. */
const CLOSURE_HEADING = /^(?:resolution|resolved|closure)(?:\s*[:–—-])?(?:\s*\(?v?\d[\d.\-/]*\)?)?$/i;

/**
 * Whether a heading's text only records a closure: the word (`Resolution`, `Resolved`, `Closure`), optionally
 * followed by a colon or dash and a version or date reference, with emphasis or code marks around it. Free text
 * after the word makes it a real child entry, so a heading like `Resolved — 2 blockers still open` is not one.
 */
function isClosureHeading(text: string): boolean {
  let from = 0;
  let to = text.length;
  while (from < to && '*_`'.includes(text.charAt(from))) from++;
  while (to > from && '*_`'.includes(text.charAt(to - 1))) to--;
  return CLOSURE_HEADING.test(text.slice(from, to));
}

/**
 * Whether the lines `[from, to)` (0-based, `to` exclusive) are a list of ITEMS rather than one item's fields
 * (#7046). Bullets are classified by the splitter's own opener verdict (`matchListOpener` over the same list
 * memory, fence and thematic-break handling), so a prose ordinal is no bullet here either. The body is an item
 * list iff, among the top-level (shallowest) bullets outside fences, there are at least two, none parses as a
 * field line under the reader's own grammar (`parseGapEntryFieldLine` with `DEFERRED_BULLET_MARKERS`), and at
 * least two each own a nested `status` field line (indented deeper than the bullet, before the next top-level
 * bullet, outside fences). A lone title over two or more items that each carry their own status is a list; a
 * lone heading over steps, prose bullets, or bullets without their own statuses stays one entry, and so does
 * one over `- **What:** ...` / `- **Status:** resolved` (one item whose fields are top-level bullets).
 */
function bodyIsItemList(lines: string[], from: number, to: number): boolean {
  const scan = scanFencesFrom(lines, from, to);
  const hidden = (i: number): boolean => scan.fenced.has(i) || (scan.unterminatedFrom !== -1 && i >= scan.unterminatedFrom);
  const runs = new ListRuns();
  let blankSeen = false;
  let bodyBase: number | null = null;
  const levelOf = (line: string): number => {
    const ind = indentOf(line);
    return bodyBase !== null && ind <= bodyBase ? bodyBase : ind;
  };
  const bullets: Array<{ index: number; indent: number }> = [];
  for (let i = from; i < to; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (hidden(i)) {
      if (scan.openers.has(i)) runs.endedAt(levelOf(line));
      continue;
    }
    if (THEMATIC_BREAK_RE.test(line)) {
      runs.clear();
      blankSeen = false;
      continue;
    }
    if (/^\s*\|/.test(line)) continue;
    const opener = matchListOpener(line, DEFERRED_BULLET_MARKERS, runs.at(levelOf(line)));
    if (opener !== null) {
      if (bodyBase === null) bodyBase = opener.indent;
      runs.opened(levelOf(line));
      bullets.push({ index: i, indent: indentOf(line) });
    } else if (blankSeen && line.trim() !== '') {
      runs.endedAt(levelOf(line));
    }
    blankSeen = line.trim() === '';
  }
  const shallowest = bullets.reduce((least, b) => Math.min(least, b.indent), Infinity);
  const topLevel = bullets.filter((b) => b.indent === shallowest);
  if (topLevel.length < 2) return false;
  if (topLevel.some((b) => parseGapEntryFieldLine(lines[b.index].replace(/\r$/, ''), DEFERRED_BULLET_MARKERS) !== null)) return false;
  let withStatus = 0;
  topLevel.forEach((bullet, n) => {
    const stop = n + 1 < topLevel.length ? topLevel[n + 1].index : to;
    for (let j = bullet.index + 1; j < stop; j++) {
      if (hidden(j)) continue;
      const line = lines[j].replace(/\r$/, '');
      if (indentOf(line) <= bullet.indent) continue;
      const field = parseGapEntryFieldLine(line, DEFERRED_BULLET_MARKERS);
      if (field !== null && field.key.toLowerCase() === 'status') {
        withStatus++;
        return;
      }
    }
  });
  return withStatus >= 2;
}

/**
 * The heading-delimited split, carrying the per-line opener flags the deferred
 * field-extraction path needs (#3702 round 2, round review): the heading path
 * strips the marker off EVERY body line before field extraction (#3457), and a
 * line whose ordinal `matchListOpener` REJECTED must not be stripped — or
 * "3. status: resolved" as prose loses its `3. ` and reads as a resolved field.
 *
 * Since #3781 it also records each entry's character span (see
 * `DeferredHeadingEntry`) in this same pass — the reader's walk IS the
 * writer's walk, so there is no second copy of the grouping rules to drift.
 */
function splitDeferredHeadingEntriesDetailed(sectionBody: string): DeferredHeadingEntry[] | null {
  const headings = tokenizeHeadings(sectionBody);
  if (headings.length === 0) return null;

  const lines = sectionBody.split('\n');
  const { lineStarts, lineEnds } = lineOffsets(lines);
  const headingByLine = new Map<number, { text: string; isContainer: boolean; absorbed: boolean; end: number }>();
  // #6239: a heading whose deeper headings ALL only record its closure (`### Resolution`) is the entry itself, not
  // a container of entries: its body bullets are its own fields, and the closure heading and its body belong to
  // it, so a closed item is one closed entry and not one open entry per bullet. The headings under it are
  // `absorbed` into the entry instead of opening one.
  let absorbingLevel: number | null = null;
  for (let i = 0; i < headings.length; i++) {
    const level = headings[i].level;
    // The entry this heading opens (or joins) ends at the next heading, or at the end of the body, and the fence
    // scans below read only the lines up to it (#6239: a scan to the end of the body per heading was quadratic).
    // The heading tokenizer tolerates at most three spaces of fence indent while the scan strips all of it, so
    // a fence indented deeper that is left open now ends at the heading instead of pairing with a later fence:
    // the entry's list items count, which only ever reports more items, never fewer.
    const entryEnd = i + 1 < headings.length ? headings[i + 1].line - 1 : lines.length;
    if (absorbingLevel !== null && level > absorbingLevel) {
      headingByLine.set(headings[i].line, { text: headings[i].text, isContainer: false, absorbed: true, end: entryEnd });
      continue;
    }
    absorbingLevel = null;
    let end = i + 1;
    while (end < headings.length && headings[end].level > level) end++;
    const deeper = headings.slice(i + 1, end);
    // Closure-only is decided from the DIRECT children (the shallowest level below this heading): whatever sits
    // below a closure heading is part of that closure record.
    const childLevel = deeper.reduce((least, h) => Math.min(least, h.level), Infinity);
    const closureOnly = deeper.length > 0 && deeper.every((h) => h.level !== childLevel || isClosureHeading(h.text));
    if (closureOnly) absorbingLevel = level;
    // Container iff a deeper heading follows that is not only a closure record, or if this is a lone TITLE
    // heading (#7046): the only heading in the body, with nothing under it, whose body is a list of item
    // bullets (`bodyIsItemList`). A file of `# Phase N deferred items` over item bullets must split per item
    // instead of folding the whole file into one leaf carrying only the first bullet's status. A heading
    // among several headings, or one whose top-level bullets are its own fields, stays a leaf. An empty
    // heading text (`##` alone) does not itself mean container — the flag is carried explicitly so a bare
    // LEAF heading still opens an entry.
    const isTitleContainer =
      headings.length === 1 && deeper.length === 0 && bodyIsItemList(lines, headings[i].line, entryEnd);
    headingByLine.set(headings[i].line, {
      text: headings[i].text,
      isContainer: (deeper.length > 0 && !closureOnly) || isTitleContainer,
      absorbed: false,
      end: entryEnd,
    });
  }

  const entries: DeferredHeadingEntry[] = [];
  // The leaf entry being accumulated, with the raw line range it spans.
  let current: { lines: string[]; opener: boolean[]; startLine: number; endLine: number } | null = null;
  let currentHasBullet = false;
  // The headless-shaped region being accumulated (preamble / a container
  // heading's direct lines): the reader's table-filtered, CR-stripped view,
  // plus the raw line range it spans.
  let pending: string[] = [];
  let pendingStartLine = -1;
  let pendingEndLine = -1;
  // Table lines are never entry lines; where one sits INSIDE an entry's raw
  // range, that entry's span is non-contiguous (#3781, `embeddedTable`).
  const tableLines: number[] = [];
  const tableWithin = (from: number, to: number): boolean => tableLines.some((t) => t >= from && t <= to);
  // List memory for the leaf body being accumulated (#3702 round 2, B2) —
  // reset at every heading, so `### Notes` + "3. is the number…" is prose
  // while `### Steps` + "1. do / 2. then" is a list. A blank line then a
  // non-indented non-list line is a PARAGRAPH, which ends the list
  // (CommonMark §5.3); a non-indented line with no blank before it is lazy
  // continuation and keeps it open.
  const runs = new ListRuns();
  let blankSeen = false;
  // Same level rule as the headless splitter: the first opener in a leaf body
  // sets the base, and every indent at or shallower than it is one level.
  let bodyBase: number | null = null;
  const levelOf = (line: string): number => {
    const ind = indentOf(line);
    return bodyBase !== null && ind <= bodyBase ? bodyBase : ind;
  };
  // The preamble runs to the first heading; each entry's fence scan then runs to the next one (#6239: one
  // scan to the end of the body per heading was quadratic in the heading count).
  let entryEnd = headings[0].line - 1;
  let scan = scanFencesFrom(lines, 0, entryEnd);

  const flushCurrent = (): void => {
    // Keep the leaf entry only when its body carries a list item; the heading
    // text line itself (element 0) never counts as one.
    if (current !== null && currentHasBullet) {
      const table = tableWithin(current.startLine, current.endLine);
      entries.push({
        lines: current.lines,
        opener: current.opener,
        kind: 'leaf',
        start: table ? -1 : lineStarts[current.startLine],
        end: table ? -1 : lineEnds[current.endLine],
        embeddedTable: table,
      });
    }
    current = null;
    currentHasBullet = false;
  };
  const flushPending = (): void => {
    if (pendingStartLine !== -1) {
      // Headless-region entries carry the splitter's own opener flags — the
      // same run state (ordered start, paragraph reset) that split them. The
      // region is contiguous (a heading flushes it), so the core's
      // region-relative spans translate by the region's own offset — unless a
      // table row was skipped inside it, where the reader's view and the raw
      // region disagree and no span is claimed. Both views split identically
      // otherwise: the core CR-strips per line, and a table row is the only
      // line the reader's view omits.
      const table = tableWithin(pendingStartLine, pendingEndLine);
      const region = table ? pending.join('\n') : lines.slice(pendingStartLine, pendingEndLine + 1).join('\n');
      const base = lineStarts[pendingStartLine];
      for (const { lines: entryLines, opener, start, end } of splitGapsEntriesCore(region, DEFERRED_BULLET_MARKERS)) {
        entries.push({
          lines: entryLines,
          opener,
          kind: 'pending',
          start: table ? -1 : base + start,
          end: table ? -1 : base + end,
          embeddedTable: table,
        });
      }
    }
    pending = [];
    pendingStartLine = -1;
    pendingEndLine = -1;
  };
  const push = (line: string, i: number, opener: boolean): void => {
    if (current !== null) {
      current.lines.push(line);
      current.opener.push(opener);
      current.endLine = i;
    } else {
      pending.push(line);
      if (pendingStartLine === -1) pendingStartLine = i;
      pendingEndLine = i;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const heading = headingByLine.get(lineNo);
    if (heading !== undefined && heading.absorbed) {
      // A closure heading inside its parent's entry: the entry continues (no flush) and its line stays in the entry,
      // so the raw span and `lines` remain one-to-one. In this walk it ends the list/indent state and restarts the
      // fence scan; the field reader scans the merged entry as one run, so a fence left open above it still hides
      // the closure's fields there (the item then reads open, the fail-safe direction).
      runs.clear();
      blankSeen = false;
      bodyBase = null;
      entryEnd = heading.end;
      scan = scanFencesFrom(lines, i + 1, entryEnd);
      push(lines[i].replace(/\r$/, ''), i, false);
      continue;
    }
    if (heading !== undefined) {
      flushCurrent();
      // Headless-shaped region (preamble / container-direct bullets) ends at
      // ANY heading; flushing here keeps entries in document order even when
      // a container's direct bullets precede its first child entry.
      flushPending();
      runs.clear();
      blankSeen = false;
      bodyBase = null;
      // A heading ends the entry, and with it any unterminated fence (B1).
      entryEnd = heading.end;
      scan = scanFencesFrom(lines, i + 1, entryEnd);
      if (!heading.isContainer) {
        // Leaf heading: open an entry with the heading text as line 0.
        current = { lines: [heading.text], opener: [false], startLine: i, endLine: i };
        currentHasBullet = false;
      }
      continue;
    }
    // CR-strip ONCE and carry the stripped line everywhere below — into the
    // entry itself included (#3702 round 2, B1). `collectSection` slices raw
    // `\n`-split lines, so on a CRLF file every body line but the last still
    // carries its `\r`; the per-line marker strip feeding field extraction is
    // `$`-anchored and fails on such a line, the marker survives into
    // `extractGapEntryFields`, and the field is silently lost — a `**Status:**`
    // that is not the file's final line then resurfaces its entry as open.
    // The headless path (`splitGapsEntriesCore`) already stores stripped lines.
    const line = lines[i].replace(/\r$/, '');
    // B1: an unterminated fence runs to the end of its entry. The next line
    // shaped like a top-level item ends it — rescan from there, so a later
    // delimiter is read on its own terms (see `scanFencesFrom`).
    if (scan.unterminatedFrom !== -1 && i > scan.unterminatedFrom && topLevelItemShape(line, DEFERRED_BULLET_MARKERS, bodyBase)) {
      scan = scanFencesFrom(lines, i, entryEnd);
    }
    if (scan.fenced.has(i) || (scan.unterminatedFrom !== -1 && i >= scan.unterminatedFrom)) {
      // Fence content is body text, never list-item evidence (M2) — and
      // never an opener, so it is never marker-stripped for fields either.
      // Its opener ends the runs at its level and deeper, as a paragraph does.
      if (scan.openers.has(i)) runs.endedAt(levelOf(line));
      push(line, i, false);
      continue;
    }
    // A thematic break is a separator: not evidence, and it clears the list
    // memory (M1). It stays a BODY line — the entry's span must stay
    // contiguous for the writer, and the entry's name stays what `next`
    // reported for a body containing one (round 5, m3).
    if (THEMATIC_BREAK_RE.test(line)) {
      runs.clear();
      blankSeen = false;
      push(line, i, false);
      continue;
    }
    // Table lines belong to parseDeferredTableItems, never to a heading entry.
    if (/^\s*\|/.test(line)) {
      tableLines.push(i);
      continue;
    }
    if (current !== null) {
      const opener = matchListOpener(line, DEFERRED_BULLET_MARKERS, runs.at(levelOf(line)));
      push(line, i, opener !== null);
      if (opener !== null) {
        currentHasBullet = true;
        if (bodyBase === null) bodyBase = opener.indent;
        runs.opened(levelOf(line));
      } else if (blankSeen && line.trim() !== '') {
        runs.endedAt(levelOf(line)); // a paragraph after a blank line ends the lists at its level and deeper
      }
      blankSeen = line.trim() === '';
    } else {
      push(line, i, false); // the core derives its own opener verdicts for the region
    }
  }
  flushCurrent();
  flushPending();

  return entries;
}

/**
 * Extract deferred entries from GFM pipe tables in a deferred-items.md body
 * (#2766) — a UNION with the bullet scan in `parseDeferredItems`.
 *
 * Cells are joined with ` — ` rather than taking only the first: these tables
 * carry the useful detail in the later columns (the failing seeds, the reason,
 * the owner), and dropping them would surface a name with no context.
 *
 * A row is skipped when its STATUS cell's leading keyword
 * (`leadingStatusKeyword`, #7046) is `resolved`/`done`/`pass`, so
 * `resolved (2026-11-27)` closes it too. The status cell is ONLY the column
 * headed status/result/state; with no such column (or no header) every cell
 * must read exactly `resolved`/`done`/`pass` (case-insensitive), so a
 * description or a notes cell (`Pass rate drops`, `Done when X lands`) never
 * closes a row. Mirrors the "explicit resolution only" convention
 * `parseGapsItems` uses for `status: resolved` and `parseVerificationItems`
 * uses for its `hasPassResult` cell scan — so a human can close a tabled
 * deferred item in place and keep deferred-items.md the single source of
 * truth.
 *
 * Deliberately permissive: an unrelated table in a deferred-items.md (say a
 * table of environment notes) will surface as deferred entries. That is the
 * correct fail-safe direction for a false-NEGATIVE bug — the whole file exists to
 * record outstanding work, and this module's established stance (see
 * parseGapsItems' 'unknown'-status fallback) is to surface a questionable entry
 * rather than silently drop a real one.
 */
function parseDeferredTableItems(sectionBody: string): UatItem[] {
  const items: UatItem[] = [];

  for (const { header, rows } of collectTableRows(sectionBody)) {
    const headedIdx = header
      ? header.findIndex(h => /^(status|result|state)$/i.test(h.trim().replace(/\*+/g, '')))
      : -1;
    for (const cells of rows) {
      const closed = cells.some((c, i) => (i === headedIdx
        ? ['resolved', 'done', 'pass'].includes(leadingStatusKeyword(c))
        : /^(resolved|done|pass)$/i.test(c)));
      if (closed) continue;
      const name = cells.filter(c => c !== '').join(' — ');
      if (!name) continue;
      items.push({
        name,
        result: 'unresolved',
        category: 'deferred',
      });
    }
  }

  return items;
}

/**
 * One `splitGapsEntries` entry together with the exact character SPAN it
 * occupies within the `sectionBody` it was derived from —
 * `sectionBody.slice(start, end)` is the entry's own original text,
 * byte-for-byte (CRLF preserved, unlike `lines`, which strips a trailing
 * `\r` off every line). See `splitGapsEntriesWithSpans`'s doc comment for why
 * a caller would want this over the plain `lines` shape.
 */
interface GapsEntrySpan {
  lines: string[];
  /** `opener[i]` — line `i` was an ACCEPTED list opener (line 0 always; a nested one when accepted). */
  opener: boolean[];
  start: number;
  end: number;
}

/**
 * Shared walk behind `splitGapsEntries` and `splitGapsEntriesWithSpans` — ONE
 * pass over `sectionBody` that both groups its lines into entries (see
 * `splitGapsEntries`'s doc comment for the grouping rule) AND records each
 * entry's (start, end) character offset within `sectionBody`. Extracted so
 * the two public shapes can never drift apart on what counts as an entry
 * boundary — a second, independently-written grouping pass is exactly how a
 * span-carrying sibling could disagree with the plain-lines version it is
 * supposed to be span-annotating.
 *
 * `markers` selects the marker set an entry may OPEN with (#3702). It defaults
 * to the hyphen-only Gaps form, so every pre-existing caller is unaffected;
 * the deferred-items callers pass `DEFERRED_BULLET_MARKERS`. Parameterising
 * the shared seam — rather than widening it in place — is what keeps the
 * template-mandated Gaps grammar out of the deferred-items ruling's blast
 * radius while still leaving exactly ONE grouping pass in the module.
 */
function splitGapsEntriesCore(
  sectionBody: string,
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
): GapsEntrySpan[] {
  const rawLines = sectionBody.split('\n');
  const { lineStarts, lineEnds } = lineOffsets(rawLines);

  const entries: GapsEntrySpan[] = [];
  let current: string[] | null = null;
  let currentStartLine = -1;
  let currentEndLine = -1;
  let baseIndent: number | null = null;
  // List memory per indent (#3702 round 2, B2 + round review; round 5, M2) —
  // the top level decides entry boundaries; nested levels decide only which
  // continuation lines count as accepted openers for field stripping.
  const runs = new ListRuns();
  // Per-line opener flags for `current`, recorded HERE — the one place the
  // run state is known — so the heading path's strip-only-openers rule reads
  // the splitter's own verdict instead of re-deriving it (round review: a
  // re-derivation without the paragraph reset re-accepted a rejected ordinal).
  let currentOpeners: boolean[] = [];

  const flush = (): void => {
    if (current !== null) {
      entries.push({ lines: current, opener: currentOpeners, start: lineStarts[currentStartLine], end: lineEnds[currentEndLine] });
    }
  };

  // #3898 (from `next`): a spaced-hyphen thematic break (`- - -`, `- -`,
  // `-  -  -`, …) in `## Gaps` is a SEPARATOR, not an entry. The hyphen opener
  // matches it (hyphen + whitespace), which fabricated a gap named `- -` with
  // result 'unknown' — an item no edit can clear, because there is no entry,
  // only the separator the author wrote deliberately. A line whose content
  // after the opening marker is solely hyphens and spaces (with at least one
  // further hyphen) is skipped: it neither opens an entry nor folds into the
  // current one. Deliberately NOT a full thematic-break concept (option 2 in
  // the issue): a break does not close the Gaps list — entries after it keep
  // parsing. The deferred grammar (`blockStructure`) has its own, CommonMark
  // reading of the same line through THEMATIC_BREAK_RE below, where a break
  // CLOSES the list; this helper is consulted only for the Gaps set.
  const isSeparatorShaped = (line: string, bulletPrefixLen: number): boolean => {
    const remainder = line.slice(bulletPrefixLen);
    return /^[-\s]*$/.test(remainder) && remainder.includes('-');
  };

  // Block structure (M1/M2 + column indents) is a property of the GRAMMAR,
  // not of this seam: the Gaps set opts out and stays byte-for-byte on its
  // `next` behaviour — see `indentWidth` for the indent half of that opt-out.
  let scan = markers.blockStructure ? scanFencesFrom(rawLines, 0) : NO_FENCES;
  let blankSeen = false;
  // The run LEVEL of a line: every indent at or shallower than the list's
  // base is the one top level (a dedenting list keeps its entry boundaries);
  // deeper indents are their own nested levels.
  const levelOf = (line: string): number => {
    const ind = indentWidth(line.match(/^[ \t]*/)![0], markers);
    return baseIndent !== null && ind <= baseIndent ? baseIndent : ind;
  };
  rawLines.forEach((rawLine, idx) => {
    const line = rawLine.replace(/\r$/, '');
    // B1: an unterminated fence runs to the end of its entry — the next line
    // shaped like a top-level item ends it; rescan from there so a later
    // delimiter is read on its own terms (see `scanFencesFrom`).
    if (scan.unterminatedFrom !== -1 && idx > scan.unterminatedFrom && topLevelItemShape(line, markers, baseIndent)) {
      scan = scanFencesFrom(rawLines, idx);
    }
    if (scan.fenced.has(idx) || (scan.unterminatedFrom !== -1 && idx >= scan.unterminatedFrom)) {
      // Fence content never opens an entry (M2). Inside an open entry it is
      // continuation — pushed, so the span invariant `acknowledgeDeferredItem`
      // re-verifies still holds; before the first entry it is discarded. A
      // fence is a non-list block: its opener ends the runs at its level and
      // deeper, exactly as a paragraph does.
      if (scan.openers.has(idx)) runs.endedAt(levelOf(line));
      if (current !== null) {
        current.push(line);
        currentOpeners.push(false);
        currentEndLine = idx;
      }
      return;
    }
    if (markers.blockStructure && THEMATIC_BREAK_RE.test(line)) {
      // A thematic break closes the list (M1): the open entry ends here, the
      // break itself is neither an item nor a continuation, and nothing after
      // it joins the closed entry — the next opener starts fresh.
      flush();
      current = null;
      runs.clear();
      blankSeen = false;
      return;
    }
    // #3898 narrowed skip (review disposition a), Gaps set only: a
    // separator-shaped line is skipped when it sits BETWEEN entries (nothing
    // open yet, or it would open a top-level entry — where the phantom came
    // from). One landing strictly INSIDE a live entry (indent > baseIndent)
    // folds back as a continuation line, so the entry's GapsEntrySpan stays
    // byte-contiguous — the span invariant below and the ack writer's identity
    // re-verification both hold. The indent compare is the raw character
    // count, which is what `indentWidth` measures for the Gaps set.
    if (!markers.blockStructure) {
      const bulletMatch = line.match(/^(\s*)-\s/);
      if (
        bulletMatch && isSeparatorShaped(line, bulletMatch[0].length) &&
        (current === null || bulletMatch[1].length <= (baseIndent ?? 0))
      ) {
        return; // separator line between entries — neither an opener nor a continuation
      }
    }
    const opener = matchListOpener(line, markers, runs.at(levelOf(line)));
    if (opener !== null) {
      const { indent } = opener;
      if (baseIndent === null) baseIndent = indent;
      runs.opened(levelOf(line));
      if (indent <= baseIndent) {
        flush();
        current = [line];
        currentOpeners = [true];
        currentStartLine = idx;
        currentEndLine = idx;
        blankSeen = false; // an opener is not blank — the memory must not survive it
        return;
      }
    }
    if (current !== null) {
      current.push(line);
      currentOpeners.push(opener !== null);
      currentEndLine = idx;
      // A blank line then a top-level non-list line is a PARAGRAPH: the list
      // is over (CommonMark §5.3) and a later `5. x` is prose. Without the
      // blank it is lazy continuation and the run stays open.
      const blank = line.trim() === '';
      if (!blank && blankSeen && opener === null) runs.endedAt(levelOf(line));
      blankSeen = opener === null && blank;
    }
    // else: pre-first-bullet content (e.g. the template's HTML comment) — discarded.
  });
  flush();

  return entries;
}

/**
 * Split a `## Gaps` section body into per-entry line groups on TOP-LEVEL
 * bullet openers — `- ` for Gaps, or whichever set `markers` names (#3702:
 * the deferred-items callers pass the widened CommonMark set).
 *
 * The indentation of the FIRST bullet line encountered establishes the
 * "top-level" indent for the whole section; any subsequent `- `-opening line
 * at that same indent (or shallower) starts a NEW entry, while everything
 * more deeply indented — field continuation lines (`  status: ...`) AND
 * nested sub-lists (`    - src/foo.ts` under `  artifacts:`) — is folded into
 * the CURRENT entry. This keeps a `artifacts:`/`missing:` sub-list's `- `
 * items from being mis-split into spurious standalone entries (#2286 review
 * LOW finding).
 *
 * Lines before the first bullet (e.g. the `<!-- YAML format ... -->` comment
 * the template emits) are discarded. An empty/whitespace-only section body
 * (heading present, no bullets) returns `[]`. Fenced code never opens an
 * entry and a thematic break closes the open one (#3702 round 2, M1/M2).
 */
function splitGapsEntries(
  sectionBody: string,
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
): string[][] {
  return splitGapsEntriesCore(sectionBody, markers).map((entry) => entry.lines);
}

/**
 * Sibling of `splitGapsEntries` (F1, #3458 follow-up review) that ADDITIVELY
 * carries each entry's character span — every existing `splitGapsEntries`
 * caller (`parseGapsItems`, `parseDeferredItemsWithStatus`,
 * `splitDeferredHeadingEntriesDetailed`'s `flushPending`) is unaffected and keeps
 * using the plain `lines`-only shape. `acknowledgeDeferredItem` is the one
 * caller that needs a span: it used to select an entry via `splitGapsEntries`
 * and then RE-FIND that entry's location with a fresh regex search over
 * `sectionBody` — matching the FIRST occurrence of the entry's exact text,
 * not necessarily the entry actually selected (a continuation/quoted line
 * inside a DIFFERENT entry can carry byte-identical text). Because the
 * mis-targeted span is byte-identical to the target text, no check on the
 * WRITTEN result could ever tell a wrong-entry write apart from a correct
 * one. Carrying the span out of THIS same pass — the one that already knows
 * exactly where the entry lives — removes the re-derivation step entirely.
 */
function splitGapsEntriesWithSpans(
  sectionBody: string,
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
): GapsEntrySpan[] {
  return splitGapsEntriesCore(sectionBody, markers);
}

/**
 * Extract `key: value` fields from one Gaps entry's lines, anchored to the
 * START of each (bullet-marker-stripped, trimmed) line — never scanning the
 * REST of a line, so a colon-bearing phrase inside a quoted `truth`/`reason`
 * value is never misread as a field declaration (see `parseGapsItems`'s doc
 * comment for the false-negative this specifically guards against).
 *
 * Recognises a double-quoted value (`truth: "..."`, stripped of its wrapping
 * quotes — the value may itself contain any character, including `:`) or a
 * bare value (`status: open`, `test: 2`, `artifacts: []`) taken verbatim.
 * The FIRST occurrence of a given key wins (top-level fields always precede
 * any nested sub-list content in the template's field ordering); later
 * `key:`-shaped nested-list content is captured, if it parses as one, but
 * never overrides an already-seen top-level field.
 *
 * #3457: markdown emphasis around the KEY (`**Status:** resolved` — the
 * deferred-items convention bolds every field, and a bolded resolution marker
 * previously failed this regex outright and surfaced as its own bogus
 * unresolved entry) is unwrapped before the match, still anchored at the
 * start of the line. The unwrapped key is lower-cased, because the bolded
 * convention form is Title-cased (`**Status:**`) while the field vocabulary
 * this module reads is lowercase (`status`) — the same normalization
 * `mapGapsHeader` already applies to table header cells. Bare (unbolded) keys
 * keep their literal case, and mid-line emphasis is untouched, preserving the
 * start-anchored decoy invariant above.
 */
function extractGapEntryFields(
  entryLines: string[],
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
  openerFlags?: boolean[],
): Record<string, string> {
  const fields: Record<string, string> = {};
  // A fenced line is content, not a field (#3702 round 2, round review): the
  // splitters already keep fence lines from OPENING an entry, and a
  // `status: resolved` quoted inside a code block must not resolve one either.
  // An entry is a contiguous slice and a fence never spans two entries (the
  // opener of the next entry would be fence content), so scanning the entry's
  // own lines classifies exactly what the splitter classified.
  //
  // RAW lines, and that is the fix for #3702 round 3, m7. The heading path
  // used to marker-strip its lines BEFORE calling this function, so the scan
  // below ran over text the splitter never saw: `- ```sh` is an ordinary
  // bullet to the splitter, but strips to ```` ```sh ````, which opens a
  // fence here that exists in no other pass. A `**Status:** resolved` line
  // after it was then suppressed as fence content and its resolved entry
  // resurfaced as open. The stripping now happens INSIDE this function, after
  // the fence scan, driven by the splitter's own per-line opener verdict.
  entryFieldLines(entryLines, markers, openerFlags).forEach((field) => {
    if (!field) return;
    if (!(field.key in fields)) fields[field.key] = field.value;
  });

  return fields;
}

/**
 * Per line of an entry, the field it declares — or `null` where it declares
 * none, INCLUDING because it is fenced.
 *
 * This is the seam, and it exists because `parseGapEntryFieldLine` alone was
 * not it (#3702 round 3, pre-push review). The reader applied the fence gate
 * before classifying and the acknowledge writer did not, so a `status:` line
 * inside a fenced block was selected by the writer and skipped by the reader:
 * the write produced a line nothing reads, the read-back guard refused it, and
 * the entry became impossible to acknowledge at all — `audit acknowledge`
 * surfaced an internal error and `complete-milestone` halted on it. That shape
 * acknowledged cleanly on `next`, so it was a regression introduced by the fix
 * for the nested-marker one, and the claim "the writer cannot select a line the
 * reader will not read back" was false while the fence gate lived on one side.
 *
 * Both sides call this now, so the claim is structural rather than asserted.
 */
function entryFieldLines(
  entryLines: string[],
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
  openerFlags?: boolean[],
): ({ key: string; value: string; valueStart: number } | null)[] {
  const fenced = entryFencedLines(entryLines, markers, openerFlags);
  return entryLines.map((rawLine, idx) => (
    fenced.has(idx) ? null : parseGapEntryFieldLine(rawLine, markers, stripsMarkerAt(idx, openerFlags))
  ));
}

/**
 * The fenced lines of ONE entry, as the reader and the writer both see them.
 * A leaf's line 0 is its heading TEXT, not a Markdown line: a heading that
 * reads ``` or ~~~ is a heading, and must not open a fence over the body
 * beneath it (round 5, RV6.5 — it fenced every field line, so the reader
 * read nothing and the writer's marker landed on a line nothing reads).
 * `openerFlags[0] === false` is the leaf tell: a pending or headless entry's
 * line 0 is an accepted opener, and a marker line is never a delimiter.
 */
function entryFencedLines(entryLines: string[], markers: BulletMarkers, openerFlags?: boolean[]): Set<number> {
  if (!markers.blockStructure) return new Set<number>();
  const leaf = openerFlags !== undefined && openerFlags[0] === false;
  return fencedLineSet(leaf ? ['', ...entryLines.slice(1)] : entryLines);
}

/**
 * Which lines of an entry carry an entry-opening marker to be stripped before
 * the line is read as a field.
 *
 * Without flags — the headless and `## Gaps` shapes — that is line 0 alone: a
 * marker on a later line belongs to a nested sub-list (`splitGapsEntries`
 * already folded it in) and is not a field line unless it independently
 * matches `key: value` after a plain trim.
 *
 * With flags — the heading shape — it is whichever lines the SPLITTER accepted
 * as list openers, because there every body line may be a sibling bullet
 * carrying a field (#3457) while line 0 is the heading TEXT and carries no
 * marker at all. Reading the splitter's verdict rather than re-deriving it is
 * what keeps a rejected ordinal (`3. status: resolved` as prose) from being
 * stripped into a field.
 */
function stripsMarkerAt(idx: number, openerFlags?: boolean[]): boolean {
  return openerFlags ? openerFlags[idx] === true : idx === 0;
}

/**
 * The ONE place an entry line is classified as a `key: value` field line.
 * `extractGapEntryFields` reads through it, and `acknowledgeDeferredItem`
 * locates the line it will rewrite through it.
 *
 * Sharing the classifier is what makes the writer structurally unable to
 * select a line the reader will not read back (#3702 round 3, B1; the shape
 * is #3773's, parameterised here by `markers` per the round-3 review's
 * prescribed end state). The writer used to carry its own marker-widened
 * status regex, so a nested `  * status: pending` was selectable by the
 * writer and invisible to this reader: acknowledge rewrote it in place,
 * returned `ok`, and the item stayed outstanding forever. A single classifier
 * has no second copy to drift from.
 *
 * `valueStart` is the offset, in the CR-stripped line, at which the VALUE
 * begins — so a rewrite can replace the value without a second regex of its
 * own. The bolded-key unwrap below is a PREFIX rewrite, so the tail of the
 * rewritten content is byte-identical to the tail of the original and the
 * offset maps back directly.
 *
 * Returns `null` for a non-field line.
 */
function parseGapEntryFieldLine(
  rawLine: string,
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
  stripMarker = true,
): { key: string; value: string; valueStart: number } | null {
  const fieldLineRe = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/;
  const boldedKeyRe = /^\*+([A-Za-z_][A-Za-z0-9_-]*):\*+/;

  const line = rawLine.replace(/\r$/, '');
  const bulletStripped = stripMarker ? line.match(markers.strip) : null;
  const bare = bulletStripped ? bulletStripped[2] : line.trim();
  // Where `bare` begins in `line`. The two branches differ: the marker strip's
  // group 2 runs to end-of-line, so it is a plain suffix; `trim()` also cuts
  // the tail, so its offset is the LEADING run alone. Computing one from the
  // other's shape under-counts by the trailing whitespace.
  const headLen = bulletStripped ? line.length - bare.length : line.length - line.trimStart().length;
  const content = bare.replace(boldedKeyRe, (_m, key: string) => `${key.toLowerCase()}:`);

  const m = fieldLineRe.exec(content);
  if (!m) return null;
  let value = m[2].trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  }
  return { key: m[1], value, valueStart: headLen + (bare.length - m[2].length) };
}

/**
 * Fallback display text for a Gaps entry with no parseable `truth:` field.
 *
 * `markers` selects which opening marker is stripped (#3702) — hyphen-only by
 * default, the widened set for deferred-items callers, so a `*`-opened entry
 * renders the same name its hyphen twin would. That name is the key
 * `acknowledgeDeferredItem` matches on, so the two MUST use the same set:
 * rendering `* alpha` where the parse surfaced `alpha` would make the entry
 * un-acknowledgeable.
 *
 * `openerFlags` decides WHICH lines are stripped, and on the heading shape
 * line 0 is not one of them (#3702 round 3, m8). There line 0 is the heading
 * TEXT, so an unconditional strip renamed `### 1. Race in the writer` to
 * `Race in the writer` and `### * starred title` to `starred title` — both
 * silent renames of the very key acknowledge matches on, and both a change
 * from this parser's behaviour on `next`.
 */
function rawGapEntryText(
  entryLines: string[],
  markers: BulletMarkers = HYPHEN_BULLET_MARKERS,
  openerFlags?: boolean[],
): string {
  return entryLines
    // Line 0 ONLY, and only if the splitter accepted it as an opener. The
    // opener flags say which lines carry a marker; the entry's NAME is a
    // different question, and stripping a body line's marker out of it changes
    // the key `acknowledgeDeferredItem` matches on.
    .map((l, i) => (i === 0 && stripsMarkerAt(0, openerFlags) ? l.replace(markers.strip, '$2') : l.trim()))
    .join(' ')
    .trim();
}

// ─── parseVerificationItems ───────────────────────────────────────────────────

/**
 * The entry's `status:` as its leading keyword (`leadingStatusKeyword`, #7046),
 * lowercased, or undefined when absent/blank/non-scalar.
 *
 * The entry is a PARSED OBJECT, so this reads a named field rather than
 * matching prose. That distinction is the whole point: against the
 * display-flattened string, a `truth:` whose text mentions "status: resolved"
 * is indistinguishable from an entry that carries the field.
 */
function frontmatterEntryStatus(entry: Record<string, unknown>): string | undefined {
  const status = entry['status'];
  if (typeof status !== 'string' || status.trim() === '') return undefined;
  return leadingStatusKeyword(status);
}

/**
 * Is this `gaps:` frontmatter entry already closed? (#3850)
 *
 * `status: resolved`, and nothing else. Byte-identical to the rule
 * `parseGapsItems` applies to a `## Gaps` markdown section, deliberately: the
 * two readers see the SAME authored vocabulary in two places, and a closure
 * rule that differed between them would let one entry read closed in one
 * reader and open in the other. `parseVerificationGapsItems`' docstring claims
 * it mirrors `parseGapsItems`' fail-safe status handling; this is the line
 * that makes that claim true rather than approximately true.
 *
 * So a `gaps:` entry carrying `resolution:` and no `status:` SURFACES, via the
 * same 'unknown'-status fallback `parseGapsItems` already gives it (#3879
 * review round 4, Major).
 */
function isGapsEntryResolved(entry: Record<string, unknown> | undefined): boolean {
  if (!entry) return false;
  return frontmatterEntryStatus(entry) === 'resolved';
}

/**
 * Is this `human_verification:` frontmatter entry already closed? (#3850)
 *
 * Verifier-written entries record closure as a `resolution:` field with no
 * `status:` at all, so `resolution:` closes — but ONLY when no `status:`
 * contradicts it. `status:` is authoritative wherever it is readable.
 *
 * The contradiction guard is the #3879 round-4 Major fix. Without it,
 * `status: failed` + `resolution: "attempted retry, still failing"` — a
 * plausible informational note, not a closure assertion — is silently dropped
 * from the report, which is the exact silently-vanishing-item defect class
 * #3850 exists to close, reached by field COMBINATION instead of file STATUS.
 *
 * This is not a judgment call about YAML: it is the rule this codebase already
 * applies to the same field pair one module over. `validateResolution`
 * (`probe-core.cts`) rejects a populated `resolution:` on a non-resolved status
 * outright — "a populated payload is an authoring mistake (the author meant
 * resolved/dismissed) that would otherwise be silently dropped into the
 * unresolved count with no error pointing at it. Reject it so the mistake
 * surfaces." A reporter cannot throw, so the fail-safe equivalent of surfacing
 * the mistake is to surface the ITEM.
 *
 * #3850's suggested fix (2) states the skip unconditionally — "Skip entries
 * carrying a `resolution:` field" — and its named scenario (one file with 14 of
 * 16 entries resolved) is unaffected by the guard: those entries close either
 * on `resolution:` with no contradicting status, or on `status: resolved`.
 * Both still skip. The guard only changes entries whose own two fields
 * disagree, and for those the fail-safe direction on a false-NEGATIVE bug is to
 * report, not to drop.
 */
function isHumanVerificationEntryResolved(entry: Record<string, unknown> | undefined): boolean {
  if (!entry) return false;
  const status = frontmatterEntryStatus(entry);
  if (status !== undefined) return status === 'resolved';
  const resolution = entry['resolution'];
  return typeof resolution === 'string' && resolution.trim() !== '';
}

/**
 * A named string field of a parsed entry, or undefined when absent/non-scalar.
 *
 * A whitespace-only value counts as absent, but a present value is returned
 * VERBATIM — trimming it here would silently rewrite an author's `truth:` on
 * its way to becoming the item's display name, which is a different string from
 * the one in the file.
 */
function isFrontmatterObjectEntry(entry: unknown): entry is Record<string, unknown> {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry);
}

/**
 * The PARSED object behind each element of a frontmatter array, positionally
 * aligned with that array's DISPLAY renderings — `null` at any index whose
 * entry is not an object (#3850).
 *
 * Both frontmatter readers below need the same two things about one array: the
 * string each entry has always displayed as, and the fields it actually
 * carries. `extractFrontmatter` gives the first, `frontmatterListEntries` the
 * second, and the ONLY safe way to use them together is by index — so the
 * pairing is done once, here, rather than open-coded twice.
 *
 * Alignment is checked, not assumed. Both arrays come from one parse of one
 * region (they share a fence parser), so they agree in practice; if they ever
 * did not, an index would name a DIFFERENT entry's fields and the resolved-skip
 * would close the wrong row. All-`null` is the correct degradation: no entry is
 * skipped as closed, which over-reports rather than mis-attributes.
 *
 * The length check is UNREACHABLE through content today and is kept anyway
 * (#3879 review round 4, Minor 2). It was verified unreachable rather than
 * assumed: both readers enter through `frontmatterRegion`, `extractFrontmatter`'s
 * only extra argument (`sourcePath`) gates a warning and nothing else, and the
 * display step — `normalizeParsedValue`'s `value.map(...)` — is 1:1 and drops no
 * element. So the guard is a drift alarm for a future edit to either parser, not
 * a live branch. That makes it untestable through the two readers, which is why
 * this helper is exported for tests: the degradation is asserted against the
 * function directly rather than left as the one unpinned branch in the family.
 */
function parsedEntriesFor(
  content: string,
  key: string,
  flattened: unknown[],
): Array<Record<string, unknown> | null> {
  const parsed = frontmatterListEntries(content, key);
  if (!parsed || parsed.length !== flattened.length) return flattened.map(() => null);
  return parsed.map((entry) => (isFrontmatterObjectEntry(entry) ? entry : null));
}

function entryField(entry: Record<string, unknown>, key: string): string | undefined {
  const v = entry[key];
  if (typeof v === 'string') return v.trim() === '' ? undefined : v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/**
 * One parsed `gaps:` entry -> one `UatItem`.
 *
 * ONE call site, `parseVerificationGapsItems` (#3850 review round 3, Minor 1 —
 * an earlier revision's comment claimed both frontmatter readers shared this,
 * and a dead `forcedResult` option existed to serve the second one; neither was
 * ever true, and the claim made a deliberate difference read as an accident).
 *
 * WHY the two frontmatter readers derive fields differently, since they sit
 * side by side and it is a fair question: each mirrors its OWN established
 * sibling rather than each other.
 *
 *   - This one mirrors `parseGapsItems`, the `## Gaps` markdown reader, field
 *     for field: `status:` supplies `result` with the module's documented
 *     fail-safe `'unknown'` when absent (surface a questionable entry rather
 *     than drop a real one), `test` is taken ONLY when the entry declares one,
 *     and `reason` passes through. A `gaps:` entry carries its own status, so
 *     inventing one would be a lie.
 *   - `parseHumanVerificationItems` mirrors #2286's `human_verification:`
 *     behaviour: the array IS the outstanding list, so every surviving entry is
 *     `human_needed` by construction and its `test` is its ROW, because those
 *     entries carry no number of their own.
 *
 * Converging them would mean changing one of those two established contracts
 * for the convenience of symmetry. See `parseVerificationItems` for the one
 * consequence that is genuinely open (a `test` number is unique per array, not
 * per report).
 *
 * The display name falls back to `flattenObjectListItem` — the SAME renderer
 * `extractFrontmatter` applies — so an entry with no `truth:` reads exactly as
 * it always did, byte for byte.
 */
function frontmatterEntryToUatItem(entry: Record<string, unknown>): UatItem {
  const status = entryField(entry, 'status') ?? 'unknown';
  const reason = entryField(entry, 'reason');
  const item: UatItem = {
    name: entryField(entry, 'truth') || flattenObjectListItem(entry),
    result: status,
    category: categorizeItem(status, reason, undefined),
  };
  // No `test:` read (#3879 review round 4, Minor 4). A `gaps:` entry has no
  // `test:` in its vocabulary — the verification template's entries carry
  // `truth` / `status` / `reason` / `artifacts` / `missing` — so reading one was
  // speculative support for a field this shape does not have. It also collided:
  // `parseHumanVerificationItems` numbers its items 1..N by array POSITION,
  // so a `gaps:` entry that did carry `test: 1` produced two items numbered 1
  // in one file's combined list. Not reading it makes the collision impossible
  // rather than unlikely, and does not renumber anything: an offset would have
  // rewritten an authored value, which is the opposite of `entryField`'s
  // verbatim contract.
  if (reason) item.reason = reason;
  return item;
}

/**
 * Surface a `gaps_found` report's frontmatter `gaps:` array (#3850).
 *
 * Mirrors `parseGapsItems`' field vocabulary and fail-safe status handling, but
 * reads the FRONTMATTER array rather than a `## Gaps` markdown section —
 * `parseGapsItems` is reached only from `parseUatItems`, and the verification
 * template puts gaps in frontmatter, so no existing reader covers this shape.
 */
function parseVerificationGapsItems(content: string): UatItem[] {
  const flattened = extractFrontmatter(content)['gaps'];
  if (!Array.isArray(flattened)) return [];
  const parsed = parsedEntriesFor(content, 'gaps', flattened);

  const items: UatItem[] = [];
  flattened.forEach((display, idx) => {
    const entry = parsed[idx];
    // A non-object entry (a bare scalar, a null from a `- ` with nothing after
    // it, a nested sequence) still surfaces, named by the SAME renderer every
    // other frontmatter reader names it by. Dropping it would be this module's
    // wrong direction on a false-NEGATIVE bug: `parseGapsItems`' own
    // 'unknown'-status fallback exists to surface a questionable entry rather
    // than lose a real one, and an entry with no readable status is exactly
    // that. It carries no fields, so it can never be skipped as closed.
    if (!entry) {
      items.push({
        name: normalizeHumanVerificationEntry(display),
        result: 'unknown',
        category: categorizeItem('unknown'),
      });
      return;
    }
    if (isGapsEntryResolved(entry)) return;
    items.push(frontmatterEntryToUatItem(entry));
  });
  return items;
}

/**
 * #3850: `gaps_found` is as outstanding as `human_needed`.
 *
 * `cmdAuditUat` admits BOTH statuses, then this function honoured only one and
 * returned an empty array for the other. Because `cmdAuditUat` pushes a file
 * into `results` only when `items.length > 0`, a `gaps_found` report did not
 * merely under-report — it VANISHED, taking its phase's row out of `by_phase`
 * with it, so a clean-looking total gave the reader no cue that anything was
 * skipped. The trailing `plan-phase --gaps` note that stood in for a
 * `gaps_found` branch pointed at a DIFFERENT command that `audit-uat` never
 * reaches.
 *
 * Eligibility now has ONE owner — the caller — and this function reports what
 * the file says.
 *
 * Resolved entries are skipped on BOTH statuses (#3850 review m8). An earlier
 * revision skipped them only on `gaps_found`, citing an acceptance criterion
 * that the issue does not contain: #3850 has no AC section, and its suggested
 * fix (2) states the skip unconditionally — "Skip entries carrying a
 * `resolution:` field, or the fix trades one wrong number for another — one
 * file here has 14 of 16 entries resolved". That file is `human_needed`, so the
 * asymmetry left the reporter's own named scenario over-reporting by 14. The
 * SKIP applies on both paths.
 *
 * WHAT COUNTS AS RESOLVED is per-key, not universal (#3879 review round 4,
 * Major): `isGapsEntryResolved` takes `parseGapsItems`' `status: resolved` rule
 * verbatim so the two `gaps` readers cannot disagree, and
 * `isHumanVerificationEntryResolved` honours the `resolution:`-only closure the
 * issue names, guarded so a `status:` that contradicts it wins. The issue's
 * "skip entries carrying a `resolution:` field" is quoted above as written; it
 * holds for every entry whose fields agree, which is every entry the reporter's
 * own scenario contains.
 */
function parseVerificationItems(content: string, status: string, sourcePath?: string): UatItem[] {
  const items: UatItem[] = [];
  if (status === VERIFICATION_STATUS.GAPS_FOUND) {
    items.push(...parseHumanVerificationItems(content, sourcePath));
    items.push(...parseVerificationGapsItems(content));
    return items;
  }
  if (status === VERIFICATION_STATUS.HUMAN_NEEDED) {
    return parseHumanVerificationItems(content, sourcePath);
  }
  return items;
}

/**
 * The `human_verification:` reader, extracted from `parseVerificationItems` so
 * `gaps_found` and `human_needed` share ONE implementation rather than a second
 * copy that drifts (ref `DEFECT.GENERATIVE-FIX`). Both statuses now take the
 * identical path, resolved-entry skip included — see the dispatcher above.
 */
function parseHumanVerificationItems(content: string, sourcePath?: string): UatItem[] {
  const items: UatItem[] = [];
  // #2286: the frontmatter's structured `human_verification:` YAML array
  // (extractFrontmatter) is the PRIMARY source of truth when present and
  // non-empty — it fully bypasses the body-shape scan below, so a file
  // whose frontmatter declares the array doesn't require any particular
  // `## Human Verification` body shape at all. An absent or empty array
  // (length 0) falls back to the body scan unchanged.
  const frontmatter = extractFrontmatter(content, sourcePath);
  const humanVerification = frontmatter.human_verification;
  if (Array.isArray(humanVerification) && humanVerification.length > 0) {
    // #3850: ONE source for both the display name and the sibling fields.
    //
    // `extractFrontmatter` renders each object entry for humans
    // (`flattenObjectListItem`), which is right for printing and wrong for
    // branching: `resolution:` is recoverable from that string only by matching
    // prose, and prose cannot tell a real field from the same text quoted
    // inside `truth:`. `frontmatterListEntries` returns the same entries one
    // step earlier, off the same parse.
    //
    // The flattened array stays the #2286 GATE — a non-empty
    // `human_verification:` fully bypasses the body-shape scan below — but the
    // raw entries are the source of the items, so there is no second reader to
    // desynchronise against.
    //
    // WALK THE FLATTENED ARRAY, and use the parsed one only to answer "is this
    // entry closed?" (#3850 review round 3, Blocker).
    //
    // This is base's loop — every element, at its own index, named by the
    // renderer it has always been named by — plus one skip. It is deliberately
    // NOT "iterate the parsed entries": an earlier revision did that against an
    // object-FILTERED array, which compacted it, so a list mixing object and
    // non-object entries lost the non-object rows outright and renumbered the
    // survivors. That is the silently-vanishing row this issue exists to close,
    // reintroduced by entry SHAPE instead of file STATUS. Numbering off the
    // flattened array cannot drift from what the file says, because that array
    // is the one #2286 already gated on.
    //
    // The name therefore stays byte-identical to base for every entry shape,
    // including the ones with no object to read: a YAML null renders `''`, a
    // nested sequence renders `[nested]`. Re-deriving those from the parsed
    // value would have printed `["nested"]` — a rendering nobody asked this
    // change to alter.
    //
    // `parsedEntriesFor` owns the pairing and its alignment check.
    const parsed = parsedEntriesFor(content, 'human_verification', humanVerification);
    humanVerification.forEach((flattened, idx) => {
      const object = parsed[idx];
      if (object && isHumanVerificationEntryResolved(object)) return;
      items.push({
        // The entry's ORIGINAL 1-based position, so a surfaced item still
        // names its row in the file when a closed sibling was skipped.
        test: idx + 1,
        name: normalizeHumanVerificationEntry(flattened),
        result: 'human_needed',
        category: 'human_uat',
      });
    });
    return items;
  }

  // Use the seam to locate the ## Human Verification section (ADR-1372 T5).
  const hvSection = collectSection(
    content,
    (h) => /^human\s+verification/i.test(h.text) && h.level === 2,
    { levelBounded: true },
  );
  if (hvSection) {
    // #2245 review Fix 3: reverted to the pre-Phase-4 (HEAD 2cbf18642)
    // implementation. The live Human Verification section is NOT a strict
    // GFM table — the planner/verifier templates mix table rows, numbered
    // items, and bullet items in the same section (and a `### N.` heading
    // format is common too), so a table-XOR-list read (parse a table, and
    // if it parses, suppress numbered/bullet items entirely) silently
    // dropped items on any mixed or malformed section: a malformed
    // `| N | … |` table with no valid header/delimiter yielded ZERO items
    // instead of reading the rows positionally. This per-line scan reads
    // table rows AND numbered items AND bullet items as a UNION (whichever
    // pattern a given line matches), exactly like OLD, and reads
    // `| N | desc |` rows even without a valid table header/delimiter.
    //
    // #2245 audit: the table-row branch's CELL SPLIT is name/position-
    // addressed via `splitTableRow` (escape-aware, canonical) instead of a
    // hand-rolled pipe regex — candidacy itself is decided WITHOUT a table
    // regex (a leading `|` plus a purely-numeric first cell), so this no
    // longer needs an allow-adhoc-markdown suppression at all.
    const lines = hvSection.body.split('\n');
    let resultCol = -1;
    // True once a numeric-first data row follows the current header position;
    // a later pipe row (`| 2 |`) is then not a header and keeps `resultCol`.
    let sawDataRow = false;
    for (const line of lines) {
      const trimmedLine = line.trim();
      // Match table rows: | N | description | ... — candidacy requires a
      // leading pipe and a purely-numeric first cell (mirrors what the old
      // regex effectively required: a "|digit|" cell immediately followed
      // by more content), with at least 2 physical cells so a bare "| N |"
      // with nothing after it is NOT treated as a row.
      //
      // #2245 review Fix 9: this is NOT the same as OLD for a row whose
      // ONLY content past the digit cell is trailing whitespace (e.g.
      // "| N | ", no second delimiting `|`). OLD's `([^|]+)` regex ran
      // against the RAW (untrimmed) line and its `\s*` would backtrack to
      // let `[^|]+` swallow that trailing whitespace, so OLD matched and
      // pushed an item with an EMPTY (`.trim()`-collapsed) name. Here,
      // `trimmedLine = line.trim()` strips that trailing whitespace BEFORE
      // `splitTableRow` ever sees it, collapsing the line to a single cell
      // (`candidateCells.length === 1`), which fails the `>= 2` check —
      // the item is silently dropped instead. A real, acceptable behaviour
      // change (an empty-named UAT item is not useful either way), but the
      // two implementations are NOT equivalent on this input.
      let tableCells: string[] | null = null;
      if (trimmedLine.startsWith('|')) {
        const candidateCells = splitTableRow(trimmedLine);
        if (candidateCells.length >= 2 && /^\d+$/.test(candidateCells[0])) {
          tableCells = candidateCells;
          sawDataRow = true;
        } else if (!sawDataRow && !candidateCells.every(c => /^:?-+:?$/.test(c.trim()))) {
          // A header row (not the delimiter row): remember its status column.
          resultCol = candidateCells.findIndex(h => /^(status|result|state)$/i.test(h.trim().replace(/\*+/g, '')));
        }
      } else {
        resultCol = -1;
        sawDataRow = false;
      }
      // Match bullet items: - description
      const bulletMatch = line.match(/^[-*]\s+(.+)/);
      // Match numbered items: 1. description
      const numberedMatch = line.match(/^(\d+)\.\s+(.+)/);

      if (tableCells) {
        // Skip rows that already have a passing result (PASS, pass, resolved, etc.)
        // — checked over every cell AFTER the description column, mirroring
        // OLD's rowRemainder scan (which only ever saw cells past the
        // description, the description itself having already been consumed).
        // #7046: only a column the preceding header row names status/result/state
        // reads by leading keyword (`resolved (2026-11-27)` closes); every other
        // cell, and every row under a header without such a column, must read
        // exactly, so a notes cell like `Pass rate drops` never closes a row.
        const resultCells = tableCells.slice(2);
        const hasPassResult = resultCells.some((c, i) => (i + 2 === resultCol
          ? ['pass', 'resolved'].includes(leadingStatusKeyword(c))
          : /^(pass|resolved)$/i.test(c)));
        if (hasPassResult) continue;
        items.push({
          test: parseInt(tableCells[0], 10),
          name: tableCells[1] ?? '',
          result: 'human_needed',
          category: 'human_uat',
        });
      } else if (numberedMatch) {
        items.push({
          test: parseInt(numberedMatch[1], 10),
          name: numberedMatch[2].trim(),
          result: 'human_needed',
          category: 'human_uat',
        });
      } else if (bulletMatch && bulletMatch[1].length > 10) {
        items.push({
          name: bulletMatch[1].trim(),
          result: 'human_needed',
          category: 'human_uat',
        });
      }
    }

    // #2286: fall back to the `### N. <label>` heading + bold-led paragraph
    // shape (the canonical form emitted by `templates/verification-report.md`
    // — `### 1. {Test Name}` followed by `**Test:** ... **Expected:** ...
    // **Why human:** ...`), which the table/bullet/numbered per-line scan
    // above never recognises (a `###`-prefixed line matches none of those
    // three patterns). Uses the same `tokenizeHeadings` seam
    // `parseFirstPendingTest` already uses for `### N.` sub-headings,
    // applied here to the Human Verification section body. Runs in
    // addition to (a union with) the scan above — the two shapes don't
    // collide, so this only adds items a `###` heading page would have
    // silently produced zero for.
    const hvSubHeadings = tokenizeHeadings(hvSection.body).filter(
      (h) => h.level === 3 && /^\d+\.\s+/.test(h.text),
    );
    for (let i = 0; i < hvSubHeadings.length; i += 1) {
      const current = hvSubHeadings[i];
      const next = hvSubHeadings[i + 1];
      const block = next
        ? hvSection.body.slice(current.offset, next.offset)
        : hvSection.body.slice(current.offset);
      const bodyAfterHeading = block.slice(block.indexOf('\n') + 1);
      // Require a bold-led paragraph body (`**Test:** ...`) to distinguish
      // a genuine verification item from an unrelated numbered heading.
      if (!/^\s*\*\*/.test(bodyAfterHeading)) continue;

      const headingParts = current.text.match(/^(\d+)\.\s+(.+)$/);
      if (!headingParts) continue;
      items.push({
        test: parseInt(headingParts[1], 10),
        name: headingParts[2].trim(),
        result: 'human_needed',
        category: 'human_uat',
      });
    }
  }
  return items;
}

/**
 * Normalize a single `human_verification:` frontmatter array entry (#2286)
 * into a display-ready name.
 *
 * #2286 review (LOW finding): `extractFrontmatter`'s generic array-item
 * parser (`src/frontmatter.cts`, the `line.trim().startsWith('- ')` branch)
 * has NO notion of nested key/value objects — regardless of whether the
 * source YAML was authored as `- test: "..."` (an implied-but-unsupported
 * shorthand) or `- "plain string"`, it ALWAYS pushes the raw post-`- ` text
 * (with only a single layer of wrapping quotes stripped) as a plain string.
 * There is therefore no reliable signal here to distinguish a genuine
 * `key: value`-shaped pseudo-field from a legitimate plain string that
 * itself happens to start with a word and a colon (e.g. `"Confirm: the
 * button responds"`). A prior version of this function stripped a leading
 * `word:` prefix on the assumption it was always a flattened nested-object
 * key — that assumption is false, and it silently truncated real plain-string
 * content. No such stripping is applied: any residual wrapping-quote noise
 * left by `extractFrontmatter`'s own (anchor-only) quote handling is cleaned
 * up, and everything else is preserved verbatim.
 */
function normalizeHumanVerificationEntry(raw: unknown): string {
  if (typeof raw !== 'string') {
    return raw === null || raw === undefined ? '' : JSON.stringify(raw);
  }
  const s = raw.trim().replace(/^["']+|["']+$/g, '').trim();
  return s || raw.trim();
}

// ─── categorizeItem ───────────────────────────────────────────────────────────

function categorizeItem(rawResult: string, reason?: string, blockedBy?: string): UatCategory {
  // Normalize once so this comparison agrees with the PASS-token check
  // (`UAT_PASS_RESULTS.has(result)`, over an already-lower-cased token):
  // `result: PENDING` and
  // `result: Blocked` must categorize the same as their lowercase forms,
  // not fall through to 'unknown'.
  const result = rawResult.toLowerCase();
  if (result === 'blocked' || blockedBy) {
    if (blockedBy) {
      if (/server/i.test(blockedBy)) return 'server_blocked';
      if (/device|physical/i.test(blockedBy)) return 'device_needed';
      if (/build|release|preview/i.test(blockedBy)) return 'build_needed';
      if (/third.party|twilio|stripe/i.test(blockedBy)) return 'third_party';
    }
    return 'blocked';
  }
  if (result === 'skipped') {
    // #4546 — a deliberately deferred follow-up (`uat.record-result
    // --deferred`, #1921) is its own category, checked BEFORE the keyword
    // families so e.g. "…on the release build next version" is not misfiled
    // as build_needed. #6390: the predicate's own matcher, so the gate and
    // this audit view cannot disagree (tests/uat-complete-session.test.cjs).
    if (reason && DEFERRED_REASON_RE.test(reason)) return 'deferred';
    if (reason) {
      if (/server|not running|not available/i.test(reason)) return 'server_blocked';
      if (/simulator|physical|device/i.test(reason)) return 'device_needed';
      if (/build|release|preview/i.test(reason)) return 'build_needed';
    }
    return 'skipped_unresolved';
  }
  if (result === 'pending') return 'pending';
  if (result === 'human_needed') return 'human_uat';
  // #3707: the template-sanctioned `result: issue` token (templates/UAT.md)
  // has no UatCategory branch here, so a surfaced issue row previously fell
  // through to 'unknown' — placed AFTER the blocked/skipped/pending checks
  // above so it never shadows their more specific categorization.
  if (result === 'issue') return 'issue';
  return 'unknown';
}

export = {
  cmdAuditUat,
  cmdRenderCheckpoint,
  completeUatSession,
  cmdUatCompleteSession,
  // #6390: the pure core (property tests) and the CLI handler of uat.record-result.
  recordUatResult,
  // Exported for tests: the pre-write check on the candidate document (#6390).
  checkRecordCandidate,
  cmdUatRecordResult,
  UAT_RECORD_REFUSAL,
  UAT_RECORD_CAUSE,
  BLOCKED_BY_TAGS,
  SEVERITIES,
  parseCurrentTest,
  parseUatItems,
  parseUatItemsWithStats,
  selectPhaseUatFiles,
  buildCheckpoint,
  CHECKPOINT_FRAMES,
  CHECKPOINT_LANGUAGE_ALIASES,
  resolveCheckpointFrame,
  parseDeferredItems,
  parseDeferredItemsWithStatus,
  leadingStatusKeyword,
  acknowledgeDeferredItem,
  // #3702 round 2 (M3): exposed for the marker-grammar parity test only.
  // Narrowed in round 3 (M6): the two status-line regexes are gone from the
  // module, so nothing exports them, and the parity test they were widened for
  // could not reach the defect it was meant to guard anyway — it asserted the
  // four WRITER regexes shared a source string, which is true of a detect/read
  // asymmetry too. The pair below is what the behavioural parity test against
  // `iterateBullets` actually reads.
  DEFERRED_MARKER_ALT,
  DEFERRED_BULLET_MARKERS,
  // #3850: exported so the `gaps_found` partition invariant is asserted
  // against the parser itself rather than only through a CLI round-trip
  // (RULESET.TESTS.property-based-testing).
  parseVerificationItems,
  // #3879 review round 4, Minor 2: exported for tests so the degrade-to-all-null
  // branch is asserted directly. It cannot be reached through the two readers —
  // see the alignment note on the function.
  parsedEntriesFor,
};
