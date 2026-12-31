/**
 * Plan Scan Module — detects plan and summary files in a phase directory.
 * Supports both flat (pre-#3139) and nested (post-#3139) layouts.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/plan-scan.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { basename, join } from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtils = require('./core-utils.cjs');
const { countMatchedSummaries } = coreUtils;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: the token of a phase folder has one owner
import phaseIdMod = require('./phase-id.cjs');
const { normalizePhaseName, stripProjectCodePrefix } = phaseIdMod;
// The type only: the locator requires this module.
type PlanPhase = ReturnType<typeof import('./phase-locator.cjs').planPhaseAt>;
/**
 * The resolved phase of a folder for the pairing, from the locator. Required at the call: the locator requires this
 * module.
 */
const pairingPhase = (dir: string): PlanPhase | null =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: the locator requires this module
  (require('./phase-locator.cjs') as typeof import('./phase-locator.cjs')).planPhaseOfDir(dir);
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: the id rule of a plan has one owner
import planDocumentMod = require('./plan-document.cjs');
const { planIdFromFile } = planDocumentMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatterMod = require('./frontmatter.cjs');
const { extractFrontmatter } = frontmatterMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
const { SCOPE } = planningScopeMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planDependencyGraphMod = require('./plan-dependency-graph.cjs');
const { isSummaryFileBlocked } = planDependencyGraphMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7392: CommonJS import of the shared escape set
import ioMod = require('./io.cjs');
const { INVISIBLE_OR_BIDI_RE, escapeInvisible } = ioMod;

// Excluded derivative files
const PLAN_OUTLINE_RE = /-OUTLINE\.md$/i;
const PLAN_PRE_BOUNCE_RE = /\.pre-bounce\.md$/i;
const PLAN_REVIEW_RE = /-PLAN-REVIEW\.md$/i;

// #2349: a plan's frontmatter always sits at byte 0 and closes well before the
// body, so only a bounded prefix is ever needed to read the `status` marker.
// Capping the read keeps scanPhasePlans — which loops over every phase directory
// on hot paths (state sync/validate, roadmap progress) — from slurping a
// pathologically large committed plan file into memory just to inspect one key.
const PLAN_FRONTMATTER_READ_CAP = 64 * 1024;

/**
 * #2349: a plan whose frontmatter declares `status: superseded` was deliberately
 * reassigned or never executed — its work moved to a later plan, so it can never
 * gain a matching `*-SUMMARY.md`. Like a retired phase (#1514, one level up), such
 * a plan must be excluded from BOTH the plan and summary counts; otherwise a phase
 * with a deliberately-unexecuted plan reads `completed: false` forever, pinning the
 * milestone below 100%. Reading only the frontmatter `status` key is the same seam
 * verify.cts / phase.cts already use for plan metadata; a plan without the marker is
 * counted exactly as before.
 *
 * This is the only path in scanPhasePlans that opens file *contents* (the rest is
 * filename matching), so it is hardened accordingly: `statSync().isFile()` rejects
 * anything that is not a regular file — a directory, socket, or a symlink resolving
 * to a device such as `/dev/zero` (a git-committable DoS vector; cf. #2378/#2383) —
 * BEFORE any open, and the read is bounded to a fixed prefix. Fail-safe throughout:
 * a non-regular or unreadable plan is treated as a normal (counted) plan, never
 * silently dropped.
 */
function isPlanSuperseded(planFullPath: string): boolean {
  let content: string;
  try {
    const st = statSync(planFullPath); // follows symlinks → resolves to the target's real type
    if (!st.isFile()) return false;
    const length = Math.min(st.size, PLAN_FRONTMATTER_READ_CAP);
    if (length === 0) return false;
    const fd = openSync(planFullPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = readSync(fd, buf, 0, length, 0);
      content = buf.toString('utf8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const status = extractFrontmatter(content, planFullPath)['status'];
  return typeof status === 'string' && status.trim().toLowerCase() === 'superseded';
}

function isRootPlanFile(fileName: string): boolean {
  if (PLAN_OUTLINE_RE.test(fileName)) return false;
  if (PLAN_PRE_BOUNCE_RE.test(fileName)) return false;
  if (PLAN_REVIEW_RE.test(fileName)) return false;
  if (fileName.endsWith('-PLAN.md') || fileName === 'PLAN.md') return true;
  // A summary is never a plan. Reject summaries before the loose /PLAN/i
  // fallback so legacy `<N>-PLAN-<NN>-SUMMARY.md` names (which contain the
  // substring "PLAN") are not double-counted as plans. (#500 RC2)
  if (isRootSummaryFile(fileName)) return false;
  // #3741: the PLAN token must be DELIMITED — anchored at the start or after
  // a hyphen, and followed only by an optional `-<digits>…` suffix before
  // `.md` (the `…` keeps the legacy slug form `3-PLAN-01-setup.md` that
  // gsd-plan-phase writes, per #3128). A bare substring test counted
  // REPLAN-INPUTS / PLANNING-INPUTS / PLANNING-NOTES as plans, inflating
  // planCount and STATE.md's derived total_plans. Delimited keeps the
  // fallback's deliberate permissiveness for legacy single-token names
  // (`plan.md`, `Plan.md`, `01-PLAN-02.md`, `3-PLAN-01-setup.md`) while
  // excluding any name where PLAN is merely embedded in a larger word
  // (REPLAN, PLANNING) — the same anchoring discipline isNestedPlanFile
  // already applies.
  return /(^|-)PLAN(-\d+.*)?\.md$/i.test(fileName);
}

function isNestedPlanFile(fileName: string): boolean {
  if (PLAN_OUTLINE_RE.test(fileName)) return false;
  if (PLAN_PRE_BOUNCE_RE.test(fileName)) return false;
  return /^PLAN-\d+.*\.md$/i.test(fileName) || /-PLAN-\d+.*\.md$/i.test(fileName);
}

function isRootSummaryFile(fileName: string): boolean {
  return fileName.endsWith('-SUMMARY.md') || fileName === 'SUMMARY.md';
}

function isNestedSummaryFile(fileName: string): boolean {
  return /^SUMMARY-\d+.*\.md$/i.test(fileName) || /-SUMMARY-\d+.*\.md$/i.test(fileName);
}

/**
 * Strict canonical-naming predicate over a `scanPhasePlans` `planFiles`/
 * `allPlanFiles` ENTRY (root form bare, nested form `plans/`-prefixed, exactly
 * as those arrays store them) — root `<phase>-<NN>-PLAN.md`/bare `PLAN.md`,
 * or nested `plans/PLAN-<NN>....md`/`plans/<x>-PLAN-<NN>....md` — WITHOUT
 * `isRootPlanFile`'s loose delimited-PLAN fallback.
 *
 * The `plans/` prefix check is load-bearing, not cosmetic: `isNestedPlanFile`
 * matches ANY basename containing `-PLAN-<digits>...md` with no anchor
 * requiring an actual `plans/` directory — that shape is exactly the #2893
 * reporter's non-canonical example, `01-PLAN-01-foundation.md`. Applying
 * `isNestedPlanFile` directly to a bare root-level name would therefore
 * misclassify that exact offender as canonical. Only entries scanPhasePlans
 * itself produced with the `plans/` prefix (i.e. read from the real nested
 * subdirectory) are eligible for the nested check.
 *
 * #2893/#3183: `isRootPlanFile`'s loose fallback is deliberately permissive
 * for live-plan COUNTING (a lowercase `plan.md` still counts toward
 * completion — see plan-count-single-owner.test.cjs's pinned case-sensitivity
 * asymmetry). But the #2893 "non-canonical filename" diagnostic (phase.cts's
 * `describeNonCanonicalPlans`, used by find-phase/phase-plan-index/phases
 * list --type plans) exists specifically to CATCH a plan-shaped file that
 * does NOT match the canonical contract and warn instead of silently
 * scheduling it. Feeding that diagnostic (and the `plans`/`files` lists those
 * commands return) the loose `allPlanFiles`/`planFiles` set defeats the
 * diagnostic entirely, since the loose fallback already recognizes the
 * non-canonical file as "matched". This predicate is the STRICT filter those
 * three call sites intersect against so the diagnostic (and what counts as a
 * schedulable plan for those commands specifically) stays canonical-only,
 * while scanPhasePlans's own planCount/summaryCount/completed stay on the
 * loose, permissive rule.
 */
function isCanonicalPlanFile(fileEntry: string): boolean {
  if (fileEntry.startsWith('plans/')) return isNestedPlanFile(fileEntry.slice('plans/'.length));
  return fileEntry.endsWith('-PLAN.md') || fileEntry === 'PLAN.md';
}

interface PhaseScanResult {
  planCount: number;
  summaryCount: number;
  completed: boolean;
  hasNestedPlans: boolean;
  // Callers asking "which plans are OUTSTANDING" (live-completion tracking,
  // pairing, wave scheduling) use planFiles — it is post status:superseded
  // exclusion. Callers asking "what plan files physically exist on disk"
  // (e.g. numbering-gap detection) use allPlanFiles — it is EVERY plan file
  // found, root + nested, BEFORE the superseded exclusion. One owner, two
  // questions.
  planFiles: string[];
  allPlanFiles: string[];
  summaryFiles: string[];
  scope: planningScopeMod.Scope;
}

function scanPhasePlans(phaseDir: string, resolved?: PlanPhase | null): PhaseScanResult {
  let rootFiles: string[];
  try {
    rootFiles = readdirSync(phaseDir);
  } catch {
    return {
      planCount: 0,
      summaryCount: 0,
      completed: false,
      hasNestedPlans: false,
      planFiles: [],
      allPlanFiles: [],
      summaryFiles: [],
      scope: SCOPE.UNREADABLE,
    };
  }

  const rootPlanFiles = rootFiles.filter(isRootPlanFile);
  const rootSummaryFiles = rootFiles.filter(isRootSummaryFile);
  let nestedPlanFiles: string[] = [];
  let nestedSummaryFiles: string[] = [];
  let hasNestedPlans = false;
  let scope: planningScopeMod.Scope = SCOPE.COMPLETE;

  const nestedDir = join(phaseDir, 'plans');
  // #7392: listed but not there is a link that leads nowhere: a directory that cannot be listed.
  if (existsSync(nestedDir) || rootFiles.includes('plans')) {
    try {
      const nestedFiles = readdirSync(nestedDir);
      nestedPlanFiles = nestedFiles.filter(isNestedPlanFile).map((file) => `plans/${file}`);
      nestedSummaryFiles = nestedFiles.filter(isNestedSummaryFile).map((file) => `plans/${file}`);
      hasNestedPlans = nestedPlanFiles.length > 0;
    } catch {
      // #3183 (ADR-3180 Decision 2): the nested plans/ dir exists but could not
      // be read — this scan cannot see plans it knows are there, so zero is
      // NOT a reliable answer; mark TRUNCATED rather than COMPLETE.
      scope = SCOPE.TRUNCATED;
    }
  }

  const allPlanFiles = rootPlanFiles.concat(nestedPlanFiles);
  // #2349: drop plans explicitly marked `status: superseded` from the plan set
  // BEFORE counting, so they inflate neither the denominator (planCount) nor,
  // via countMatchedSummaries below, the numerator (summaryCount). Plans without
  // the marker are untouched, so behaviour is byte-for-behaviour identical for
  // every existing phase — only a phase carrying the new marker changes.
  const supersededPlanFiles = allPlanFiles.filter((f) => isPlanSuperseded(join(phaseDir, f)));
  const planFiles = supersededPlanFiles.length === 0
    ? allPlanFiles
    : allPlanFiles.filter((f) => !supersededPlanFiles.includes(f));
  const summaryFiles = rootSummaryFiles.concat(nestedSummaryFiles);
  const planCount = planFiles.length;
  // Count only summaries that are the PLAN→SUMMARY partner of an existing plan
  // (#1988): stray non-plan summaries (e.g. 30-FIX-CR02-SUMMARY.md,
  // 30-GAPCLOSURE-SUMMARY.md) must not inflate summary_count or flip a phase to
  // Complete when plans are still missing summaries. summaryFiles (the array)
  // still holds every summary on disk for callers that read/list them.
  //
  // #3345: a SUMMARY whose frontmatter declares `status: blocked` is a failure
  // record, not a completion record — it is dropped from the COUNTABLE pairing
  // set before matching. The bounded-prefix status read is the SHARED predicate
  // (plan-dependency-graph.cjs's isSummaryFileBlocked) that phase.cts's read
  // path also filters through, so the count and the `incomplete` list cannot
  // diverge. Fail-open: a SUMMARY with no `status` key, or one that cannot be read,
  // keeps its pre-#3345 filename-existence meaning — untouched projects are
  // byte-for-behaviour identical. `status: halted` stays counted (#2830: a
  // designed stop still writes a completion record).
  const countableSummaryFiles = summaryFiles.filter(
    (f) => !isSummaryFileBlocked(join(phaseDir, f)),
  );
  const summaryCount = countMatchedSummaries(planFiles, countableSummaryFiles,
    resolved === undefined ? pairingPhase(phaseDir) : resolved);

  return {
    planCount,
    summaryCount,
    // #2349: gate completion on whether the phase had ANY plans on disk
    // (allPlanFiles), NOT on the post-exclusion planCount. A phase whose plans
    // were ALL marked superseded has planCount 0, but it is NOT an unplanned
    // empty phase — there is simply no remaining work, so it must read complete
    // (0 >= 0) rather than being pinned below 100% forever, which is the very
    // failure this fix removes. A genuinely empty phase (no plans authored)
    // still has allPlanFiles.length 0 and stays not-completed, exactly as before.
    //
    // ADR-3180 §7.4 (issue #3186) — DELIBERATELY NOT routed through
    // `isPhaseComplete` (src/verification.cts). This field answers "are all
    // plans summarized?", NOT "is the phase complete?" — completion
    // additionally requires a passing `*-VERIFICATION.md`, which is the
    // whole point of that owner's unconditional readVerificationStatus call.
    // Folding this field onto `isPhaseComplete` would either over-report
    // completion (a phase whose plans are done but never verified) or drag a
    // verification read into this module, inverting the dependency
    // direction between this Phase-1 owner (plan counting) and the Phase-4
    // owner (completion) — the owner must consume plan counts, never the
    // reverse. Kept as its own, differently-scoped answer per the design's
    // "0.x split" and exempted (function-scoped, not file-scoped) in
    // scripts/lint-completion-predicate-drift.cjs's FUNCTION_SCOPED_EXEMPTIONS.
    // The field name is left unchanged (not renamed to e.g.
    // `summariesMeetPlanCount`) — scanPhasePlans has 11 direct callers, and a
    // rename's blast radius is out of this phase's declared scope; noted
    // here as a deliberate, considered-and-declined option rather than an
    // oversight.
    completed: allPlanFiles.length > 0 && summaryCount >= planCount,
    hasNestedPlans,
    planFiles,
    allPlanFiles,
    summaryFiles,
    scope,
  };
}

/**
 * The plans execution schedules: the live plan set narrowed to canonical names, sorted. `phase-plan-index`
 * and the verify-command readers list plans through this, so they cannot disagree (#7291).
 */
function scheduledPlanFiles(scan: PhaseScanResult, includeSuperseded = false): string[] {
  return (includeSuperseded ? scan.allPlanFiles : scan.planFiles).filter(isCanonicalPlanFile).sort();
}

/** A plan id of the plan index: one token that is safe in a path, in a shell word and in a commit scope. */
const PLAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The id that a run takes: `PLAN_ID_RE`, or the path of a plan of the nested `plans/` layout. */
const isRunPlanId = (id: string): boolean => PLAN_ID_RE.test(id.replace(/^plans\//, ''));

interface PlanNames {
  id: string;
  unit: string | null;
  summary: string | null;
  file: string;
}

/** A plan number is written as a phase number token is; `-`, `_` or a `.` without a digit after it ends it. */
const PLAN_NUMBER = phaseIdMod.CASE_FLEXIBLE_PHASE_NUMBER_TOKEN_SOURCE;
const NUMBER_END = String.raw`(?=[-_]|\.(?!\d)|$)`;
const LEADING_NUMBER_RE = new RegExp(`^${PLAN_NUMBER}${NUMBER_END}`);
const NESTED_NUMBER_RE = new RegExp(`(?:^|-)PLAN-(${PLAN_NUMBER})${NUMBER_END}`, 'gi');

/** A number above this is no plan number that a proposed name counts on from. */
const MAX_PLAN_NUMBER = 9999;

/** A phase, a unit or a part of a file name as two of them are compared: no zeros before a number, one case. */
const comparable = (name: string): string => name.replace(/(^|-)0+(?=\d)/g, '$1').toUpperCase();

/** Whether two commit units are one: a commit scope is matched without regard to leading zeros. */
const sameUnit = (a: string, b: string): boolean => comparable(a) === comparable(b);

/**
 * A resolved phase in its folder. The folder gives only its prefix: a number word of its slug (`05-10-tests`) is no
 * part of the phase. `custom` is the phase with that prefix, which every unit of the phase keeps. `forms` are the ways
 * a file name can write the phase, the longest first.
 */
function phaseOfFolder(phase: PlanPhase): { custom: string | null; padded: string; forms: string[] } {
  const bare = stripProjectCodePrefix(phase.number);
  const folder = basename(phase.dir);
  const stripped = stripProjectCodePrefix(folder);
  const prefix = folder.slice(0, folder.length - stripped.length);
  const custom = prefix === '' ? null : prefix + stripped.split('-').slice(0, bare.split('-').length).join('-');
  const padded = normalizePhaseName(phase.number);
  const groups = (form: string): number => form.split('-').length;
  const forms = [...new Set([custom ?? bare, bare, padded])].sort((a, b) => groups(b) - groups(a));
  return { custom, padded, forms };
}

/**
 * The plan number of a flat plan, and the phase as its name writes it (null when the name does not start with the
 * phase); null when no plan number stands there. A name that is a one-group phase and nothing else is a number alone,
 * so `05-PLAN.md` is plan 05 of phase 05.
 */
function flatNumber(stem: string, forms: readonly string[]): { number: string; phase: string | null } | null {
  const groups = stem.split('-');
  for (const form of forms) {
    const count = form.split('-').length;
    if (comparable(groups.slice(0, count).join('-')) !== comparable(form)) continue;
    if (groups.length === count) {
      if (count > 1) return null;
      break;
    }
    const number = LEADING_NUMBER_RE.exec(groups.slice(count).join('-'))?.[0];
    return number === undefined ? null : { number, phase: groups.slice(0, count).join('-') };
  }
  const number = LEADING_NUMBER_RE.exec(stem)?.[0];
  return number === undefined ? null : { number, phase: null };
}

/**
 * The commit unit `<phase>-<number>` of a plan file of the phase, or null without a plan number. A unit goes into
 * shell commands and the phase folder is repository content, so a unit outside `PLAN_ID_RE` is none.
 */
function planUnitOf(phase: PlanPhase, planFile: string): string | null {
  const { custom, padded, forms } = phaseOfFolder(phase);
  let unit: string | null = null;
  if (planFile.startsWith('plans/')) {
    const number = [...planFile.slice('plans/'.length).replace(/\.md$/i, '').matchAll(NESTED_NUMBER_RE)].pop()?.[1];
    if (number !== undefined) unit = `${custom ?? padded}-${number.padStart(2, '0')}`;
  } else {
    const found = flatNumber(planFile.replace(/(?:-PLAN)?\.md$/i, ''), forms);
    if (found !== null) unit = `${custom ?? found.phase ?? padded}-${found.number}`;
  }
  return unit !== null && PLAN_ID_RE.test(unit) ? unit : null;
}

/** The SUMMARY names that `findUnsummarizedPlans` pairs with each plan of a phase, worked out once for each plan. */
function summaryPairing(plans: readonly string[], phase: PlanPhase | null): {
  of: (planFile: string) => ReadonlySet<string>;
  only: (planFile: string, summary: string) => boolean;
} {
  const own = new Map<string, Set<string>>();
  const owners = new Map<string, number>();
  for (const plan of new Set(plans)) {
    const candidates = new Set(coreUtils.summaryCandidates(plan, phase));
    own.set(plan, candidates);
    for (const candidate of candidates) owners.set(candidate, (owners.get(candidate) ?? 0) + 1);
  }
  const of = (planFile: string): ReadonlySet<string> => own.get(planFile) ?? new Set(coreUtils.summaryCandidates(planFile, phase));
  return {
    of,
    only: (planFile, summary) => of(planFile).has(summary) && (owners.get(summary) ?? 0) === (own.has(planFile) ? 1 : 0),
  };
}

/**
 * The SUMMARY file of a plan: the first of `<unit>-SUMMARY.md` and the plan's own name with SUMMARY for PLAN that the
 * scan reads as a summary and that the index pairs with this plan and no other one.
 */
function summaryNameOf(unit: string, planFile: string, pairing: ReturnType<typeof summaryPairing>): string | null {
  const nested = planFile.startsWith('plans/');
  const folder = nested ? 'plans/' : '';
  const name = planFile.slice(folder.length);
  const own = nested ? name.replace(/PLAN(?=-\d)(?!.*PLAN-\d)/i, 'SUMMARY') : name.replace(/-PLAN\.md$/i, '-SUMMARY.md');
  const found = [`${unit}-SUMMARY.md`, own].find((candidate) =>
    (nested ? isNestedSummaryFile(candidate) : isRootSummaryFile(candidate)) && pairing.only(planFile, folder + candidate));
  return found === undefined ? null : folder + found;
}

/** A plan id as a file name part: `/` becomes `+`, which no id holds, so two ids never give one part. */
const planFilePart = (id: string): string => id.replace(/\//g, '+');

/**
 * #7879: the names of the plans of a resolved phase, from its live plan files (`planFiles` of the scan): a superseded
 * plan takes no SUMMARY name from the plan that replaces it. Every place that needs one of these names takes it from here:
 * - `id`: as the plan index gives it.
 * - `unit`: the commit scope `<phase>-<NN>`, or null when the file name holds no plan number.
 * - `summary`: the SUMMARY file, relative to the phase folder, that the index pairs with this plan alone, or null.
 * - `file`: a file name part that differs for each id.
 */
function planNameTable(phase: PlanPhase, plans: readonly string[]): (planFile: string) => PlanNames {
  // The pairing of the folder, as the index counts it: it differs from `phase` only where the folder name is ambiguous.
  const pairing = summaryPairing(plans, pairingPhase(phase.dir));
  return (planFile) => {
    const id = planIdFromFile(planFile);
    const unit = planUnitOf(phase, planFile);
    return { id, unit, summary: unit === null ? null : summaryNameOf(unit, planFile, pairing), file: planFilePart(id) };
  };
}

/** `planNameTable` for one plan file. */
const planNames = (phase: PlanPhase, planFile: string, plans: readonly string[]): PlanNames =>
  planNameTable(phase, plans)(planFile);

/** The files of a phase folder whose numbers are in use. */
type UsedFiles = Pick<PhaseScanResult, 'allPlanFiles' | 'summaryFiles'>;

/**
 * A plan file name of the phase with a number that no plan file and no SUMMARY has, above those that are counted. A
 * SUMMARY that was left without its plan would count for a plan that takes its number.
 */
function freePlanName(phase: PlanPhase, { allPlanFiles, summaryFiles }: UsedFiles): string {
  // A SUMMARY name gives the unit that the plan name of the same words gives.
  const used = [...allPlanFiles, ...summaryFiles.map((file) => file.replace(/SUMMARY(?!.*SUMMARY)/i, 'PLAN'))];
  const units = used.map((file) => planUnitOf(phase, file)).filter((unit): unit is string => unit !== null);
  const numbers = units.map((unit) => Number.parseInt(unit.slice(unit.lastIndexOf('-') + 1), 10))
    .filter((number) => number <= MAX_PLAN_NUMBER);
  const { custom, padded } = phaseOfFolder(phase);
  const taken = new Set(units.map(comparable));
  const unitOf = (number: number): string => `${custom ?? padded}-${String(number).padStart(2, '0')}`;
  let number = numbers.reduce((highest, one) => Math.max(highest, one), 0) + 1;
  while (taken.has(comparable(unitOf(number)))) number += 1;
  return printableName(`${unitOf(number)}-PLAN.md`);
}

/** A rename changes the plan id, which other plans name. */
const CHANGE_DEPENDS_ON = 'Change each `depends_on` that names the old id.';

/** Why a plan file without a plan number is not run: its commits and its SUMMARY cannot be found. */
const noPlanNumber = (phase: PlanPhase, planFile: string, used: UsedFiles): string =>
  `The plan file "${printableName(planFile)}" has no plan number, so its commits and its SUMMARY cannot be found. `
  + `Rename it to "${freePlanName(phase, used)}". ${CHANGE_DEPENDS_ON}`;

/**
 * Why a plan that a caller names is not run when it is superseded, or null. The plan that replaced it can have its
 * number, so its unit and its SUMMARY are not its own.
 */
const supersededRefusal = (scan: Pick<PhaseScanResult, 'allPlanFiles' | 'planFiles'>, planFile: string): string | null =>
  scan.allPlanFiles.includes(planFile) && !scan.planFiles.includes(planFile)
    ? `The plan file "${printableName(planFile)}" is superseded (\`status: superseded\`), so no run takes it. `
      + 'Name the plan that replaces it.'
    : null;

/** Commits carry the unit, which a new plan number changes, so work done under the old one is looked for first. */
const checkBeforeRename = (unit: string): string =>
  `Before you rename, check the commits of "${printableName(unit)}": they do not count for the new name. ${CHANGE_DEPENDS_ON}`;

/**
 * #7879: a workflow puts the id and the file name of a plan into shell commands. Why one of the open plans of the
 * resolved phase is refused, or null. With `plan`, only that plan file is judged. A nested `plans/` entry is read by its
 * file name. A bare `PLAN.md` has no id at all. A finished plan counts beside an open one: its commits and its SUMMARY
 * would count for the open one too, so the open one is renamed.
 */
function planNameRefusal(phase: PlanPhase, plan?: string): string | null {
  const scan = scanPhasePlans(phase.dir);
  const retired = plan === undefined ? null : supersededRefusal(scan, plan);
  if (retired !== null) return retired;
  const incomplete = new Set(planCompletion(phase.dir, scan.planFiles, scan.summaryFiles).incompletePlans);
  const open = scheduledPlanFiles(scan).filter((file) => incomplete.has(file));
  const judged = plan === undefined ? open : [plan];
  if (judged.includes('PLAN.md')) {
    return `The plan file "PLAN.md" has no plan id, so a run cannot name the plan. Rename it to `
      + `"${freePlanName(phase, scan)}", and its SUMMARY with it. ${CHANGE_DEPENDS_ON}`;
  }
  const odd = judged.find((file) => !PLAN_ID_RE.test(file.replace(/^plans\//, '')));
  if (odd !== undefined) {
    return `The plan file "${printableName(odd)}" has a name that a plan id cannot take. Rename it: a letter or a digit first, `
      + 'then letters, digits, ".", "_" and "-".';
  }
  const namesOf = planNameTable(phase, scan.planFiles);
  const names = new Map([...new Set([...scheduledPlanFiles(scan), ...judged])].map((file) => [file, namesOf(file)]));
  // Each unit and each SUMMARY name with the plan files that have it, so that no plan is compared with each other one.
  const byUnit = new Map<string, string[]>();
  const bySummary = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, file: string): void => {
    const files = map.get(key);
    if (files === undefined) map.set(key, [file]);
    else files.push(file);
  };
  for (const [file, { unit, summary }] of names) {
    if (unit !== null) add(byUnit, comparable(unit), file);
    if (summary !== null) add(bySummary, summary.toLowerCase(), file);
  }
  const isOpen = new Set(open);
  for (const file of judged) {
    const { unit, summary } = names.get(file) as PlanNames;
    if (unit === null) return noPlanNumber(phase, file, scan);
    const twins = [...byUnit.get(comparable(unit)) ?? [], ...summary === null ? [] : bySummary.get(summary.toLowerCase()) ?? []]
      .filter((other) => other !== file);
    const openTwin = twins.find((other) => isOpen.has(other));
    // Two finished plans stay as they are.
    const twin = openTwin ?? (isOpen.has(file) ? twins[0] : undefined);
    if (twin !== undefined) {
      const besideFinished = !(isOpen.has(file) && openTwin !== undefined);
      const rename = besideFinished
        ? `Rename the open plan "${printableName(isOpen.has(file) ? file : twin)}"` : 'Rename one of them';
      return `The plan files "${printableName(file)}" and "${printableName(twin)}" have the same commit unit `
        + `${printableName(unit)}, so one commit or one SUMMARY counts for both. ${rename} to `
        + `"${freePlanName(phase, scan)}". ${checkBeforeRename(unit)}`
        + (besideFinished ? ' If those commits are the work of the open plan, write its SUMMARY under the new name, or do the work again.' : '');
    }
    if (summary === null) {
      return `The plan file "${printableName(file)}" has no SUMMARY name of its own, so its SUMMARY cannot be told from `
        + `that of another plan. Rename it to "${freePlanName(phase, scan)}". ${checkBeforeRename(unit)}`;
    }
  }
  return null;
}

/**
 * #7879: the index pairs one `<phase>-<NN>-SUMMARY.md` with each plan of that number, so a plan added after the SUMMARY
 * reads as done and never runs. One message for each SUMMARY of the phase in `phaseDir` that counts for more than one
 * plan file, of which one has no SUMMARY of its own.
 */
function sharedSummaryWarnings(phaseDir: string): string[] {
  const scan = scanPhasePlans(phaseDir);
  const done = planCompletion(phaseDir, scan.planFiles, scan.summaryFiles).completionSummaries;
  const present = new Set(done);
  const pairing = summaryPairing(scan.planFiles, pairingPhase(phaseDir));
  const counted = new Map<string, string[]>();
  const hasOwn = new Set<string>();
  for (const plan of scan.planFiles) {
    for (const summary of pairing.of(plan)) {
      if (!present.has(summary)) continue;
      counted.set(summary, [...counted.get(summary) ?? [], plan]);
      if (pairing.only(plan, summary)) hasOwn.add(plan);
    }
  }
  return done.flatMap((summary) => {
    const plans = counted.get(summary) ?? [];
    if (plans.length < 2 || plans.every((plan) => hasOwn.has(plan))) return [];
    return [`The SUMMARY "${printableName(summary)}" counts for the plan files `
      + `${plans.map((plan) => `"${printableName(plan)}"`).join(' and ')}, so a plan that did not run can read as done. `
      + 'Give the plan that did not run a new plan number.'];
  });
}

/**
 * #7392: which of `planFiles` have no completion record, for every reader that lists or gates on
 * them. A SUMMARY that declares `status: blocked` is not a completion record; `status: halted` is.
 * Each SUMMARY is read once per call. `blockedPlans` are the incomplete plans whose SUMMARY is the
 * blocked one, so a message can say that and not "no SUMMARY".
 */
function planCompletion(
  phaseDir: string,
  planFiles: string[],
  summaryFiles: string[],
  resolved?: PlanPhase | null,
): { completionSummaries: string[]; incompletePlans: string[]; blockedPlans: string[] } {
  const completionSummaries: string[] = [];
  const blockedSummaries: string[] = [];
  for (const file of summaryFiles) {
    (isSummaryFileBlocked(join(phaseDir, file)) ? blockedSummaries : completionSummaries).push(file);
  }
  const phase = resolved === undefined ? pairingPhase(phaseDir) : resolved;
  const incompletePlans = coreUtils.findUnsummarizedPlans(planFiles, completionSummaries, phase);
  const withoutSummary = new Set(coreUtils.findUnsummarizedPlans(incompletePlans, blockedSummaries, phase));
  const blockedPlans = incompletePlans.filter((plan) => !withoutSummary.has(plan));
  return { completionSummaries, incompletePlans, blockedPlans };
}

/**
 * A file or directory name as a message prints it. Names come raw from readdirSync and are repository
 * content: a C0 control or DEL could spoof the terminal (#2648) and reads `?`; a C1 control, line or
 * paragraph separator, or invisible or bidi mark could hide or reorder the text and reads `\uXXXX`.
 */
function printableName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f]/g, '?')
    .replace(INVISIBLE_OR_BIDI_RE, escapeInvisible);
}

/** #7392: what every refusal over an unlistable plan directory says, with the repair for each cause. */
function unlistablePlansAdvice(phaseDir: string): string {
  return `The plan directory ${printableName(phaseDir)} (or its plans/) could not be listed, so its plans are not known. `
    + 'Restore read access; or, if plans is a broken link or not a directory, repair or remove it '
    + '(removing it drops any plans it was meant to hold). Then retry.';
}

/**
 * #7521: whether `file`, a `/`-separated path inside a phase folder at any depth, is named as a summary,
 * for a guard that must not delete a record of finished work: a `.md` name with "summary" in it, in any
 * case. A plan whose slug says "summary" is named so too. What the scan counts as a plan or as a finished
 * one is not decided here.
 */
function isNamedAsSummary(file: string): boolean {
  return /summary.*\.md$/is.test(file.slice(file.lastIndexOf('/') + 1));
}

// CJS callers do: const scanPhasePlans = require('./plan-scan.cjs')
// and also destructure named exports — support both call styles.
// Using export = with extra properties attached.
export = Object.assign(scanPhasePlans, {
  planCompletion,
  printableName,
  unlistablePlansAdvice,
  scheduledPlanFiles,
  planNames,
  planNameTable,
  planFilePart,
  sameUnit,
  noPlanNumber,
  supersededRefusal,
  pairingPhase,
  planNameRefusal,
  sharedSummaryWarnings,
  isRunPlanId,
  scanPhasePlans,
  isRootPlanFile,
  isNestedPlanFile,
  isRootSummaryFile,
  isNestedSummaryFile,
  isCanonicalPlanFile,
  isNamedAsSummary,
});
