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
const { countMatchedSummaries, findUnsummarizedPlans } = coreUtils;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: the token of a phase folder has one owner
import phaseIdMod = require('./phase-id.cjs');
const { extractPhaseToken, normalizePhaseName, stripProjectCodePrefix } = phaseIdMod;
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

function scanPhasePlans(phaseDir: string): PhaseScanResult {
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
  const summaryCount = countMatchedSummaries(planFiles, countableSummaryFiles);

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

/** A plan number: digits, one optional letter, optional `.n` parts. */
const PLAN_NUMBER = String.raw`\d+[A-Za-z]?(?:\.\d+)*`;
const LEADING_NUMBER_RE = new RegExp(`^${PLAN_NUMBER}(?=-|$)`);
const NESTED_NUMBER_RE = new RegExp(`(?:^|-)PLAN-(${PLAN_NUMBER})(?=-|$)`, 'gi');

/** A phase, a unit or a part of a file name as two of them are compared: no zeros before a number, one case. */
const comparable = (name: string): string => name.replace(/(^|-)0+(?=\d)/g, '$1').toUpperCase();

/** Whether two commit units are one: a commit scope is matched without regard to leading zeros. */
const sameUnit = (a: string, b: string): boolean => comparable(a) === comparable(b);

/**
 * The phase of a phase folder. `custom` is the folder's id when it has a prefix, which every unit of the phase keeps.
 * `forms` are the ways a file name can write the phase, the longest first.
 */
function phaseOfFolder(phaseDir: string): { custom: string | null; padded: string; forms: string[] } {
  const token = extractPhaseToken(basename(phaseDir));
  const bare = stripProjectCodePrefix(token);
  const padded = normalizePhaseName(token);
  const groups = (form: string): number => form.split('-').length;
  return { custom: bare === token ? null : token, padded, forms: [token, bare, padded].sort((a, b) => groups(b) - groups(a)) };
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
 * The commit unit `<phase>-<number>` of a plan file in the folder `phaseDir`, or null without a plan number. A unit
 * goes into shell commands and the phase folder is repository content, so a unit outside `PLAN_ID_RE` is none.
 */
function planUnitOf(phaseDir: string, planFile: string): string | null {
  const { custom, padded, forms } = phaseOfFolder(phaseDir);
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

/**
 * The SUMMARY file of a plan: the first of `<unit>-SUMMARY.md` and the plan's own name with SUMMARY for PLAN that the
 * scan reads as a summary and that `findUnsummarizedPlans` pairs with this plan and no other one of `plans`.
 */
function summaryNameOf(unit: string, planFile: string, plans: readonly string[]): string | null {
  const nested = planFile.startsWith('plans/');
  const folder = nested ? 'plans/' : '';
  const name = planFile.slice(folder.length);
  const own = nested ? name.replace(/PLAN(?=-\d)(?!.*PLAN-\d)/i, 'SUMMARY') : name.replace(/-PLAN\.md$/i, '-SUMMARY.md');
  const all = plans.includes(planFile) ? [...plans] : [...plans, planFile];
  const found = [`${unit}-SUMMARY.md`, own].find((candidate) => {
    if (nested ? !isNestedSummaryFile(candidate) : !isRootSummaryFile(candidate)) return false;
    const unpaired = findUnsummarizedPlans(all, [folder + candidate]);
    return unpaired.length === all.length - 1 && !unpaired.includes(planFile);
  });
  return found === undefined ? null : folder + found;
}

/** A plan id as a file name part: `/` becomes `+`, which no id holds, so two ids never give one part. */
const planFilePart = (id: string): string => id.replace(/\//g, '+');

/**
 * #7879: the names of one plan of the phase in the folder `phaseDir`, from its file as the scan lists it and all plan
 * files of the phase. Every place that needs one of them takes it from here:
 * - `id`: as the plan index gives it.
 * - `unit`: the commit scope `<phase>-<NN>`, or null when the file name holds no plan number.
 * - `summary`: the SUMMARY file, relative to the phase folder, that the index pairs with this plan alone, or null.
 * - `file`: a file name part that differs for each id.
 */
function planNames(phaseDir: string, planFile: string, plans: readonly string[]): PlanNames {
  const id = planIdFromFile(planFile);
  const unit = planUnitOf(phaseDir, planFile);
  return { id, unit, summary: unit === null ? null : summaryNameOf(unit, planFile, plans), file: planFilePart(id) };
}

/** A plan file name of the phase with a number above that of each plan file of `plans`. */
function freePlanName(phaseDir: string, plans: readonly string[]): string {
  const numbers = plans.map((file) => {
    const unit = planUnitOf(phaseDir, file);
    return unit === null ? 0 : Number.parseInt(unit.slice(unit.lastIndexOf('-') + 1), 10);
  });
  const { custom, padded } = phaseOfFolder(phaseDir);
  return printableName(`${custom ?? padded}-${String(Math.max(0, ...numbers) + 1).padStart(2, '0')}-PLAN.md`);
}

/** Why a plan file without a plan number is not run: its commits and its SUMMARY cannot be found. */
const noPlanNumber = (phaseDir: string, planFile: string, plans: readonly string[]): string =>
  `The plan file "${printableName(planFile)}" has no plan number, so its commits and its SUMMARY cannot be found. `
  + `Rename it to "${freePlanName(phaseDir, plans)}".`;

/** Why the plan `planFile` cannot run beside the open plans `open` of the phase, or null. */
function planClash(phaseDir: string, planFile: string, open: readonly string[], plans: readonly string[]): string | null {
  const names = planNames(phaseDir, planFile, plans);
  if (names.unit === null) return noPlanNumber(phaseDir, planFile, plans);
  const unit = comparable(names.unit);
  const summary = names.summary?.toLowerCase();
  const twin = open.find((other) => {
    if (other === planFile) return false;
    const theirs = planNames(phaseDir, other, plans);
    return (theirs.unit !== null && comparable(theirs.unit) === unit)
      || (summary !== undefined && theirs.summary?.toLowerCase() === summary);
  });
  if (twin !== undefined) {
    return `The plan files "${printableName(planFile)}" and "${printableName(twin)}" have the same commit unit `
      + `${printableName(names.unit)}, so one commit or one SUMMARY counts for both. Rename one of them to `
      + `"${freePlanName(phaseDir, plans)}".`;
  }
  if (names.summary !== null) return null;
  return `The plan file "${printableName(planFile)}" has no SUMMARY name of its own, so its SUMMARY cannot be told from `
    + `that of another plan. Rename it to "${freePlanName(phaseDir, plans)}".`;
}

/**
 * #7879: a workflow puts the id and the file name of a plan into shell commands. Why one of the open plans of the phase
 * in `phaseDir` is refused, or null. With `plan`, only that plan file is judged. A nested `plans/` entry is read by its
 * file name. A bare `PLAN.md` has no id at all.
 */
function planNameRefusal(phaseDir: string, plan?: string): string | null {
  const scan = scanPhasePlans(phaseDir);
  const incomplete = new Set(planCompletion(phaseDir, scan.planFiles, scan.summaryFiles).incompletePlans);
  const open = scheduledPlanFiles(scan).filter((file) => incomplete.has(file));
  const judged = plan === undefined ? open : [plan];
  if (judged.includes('PLAN.md')) {
    return `The plan file "PLAN.md" has no plan id, so a run cannot name the plan. Rename it to `
      + `"${freePlanName(phaseDir, scan.allPlanFiles)}", and its SUMMARY with it.`;
  }
  const odd = judged.find((file) => !PLAN_ID_RE.test(file.replace(/^plans\//, '')));
  if (odd !== undefined) {
    return `The plan file "${printableName(odd)}" has a name that a plan id cannot take. Rename it: a letter or a digit first, `
      + 'then letters, digits, ".", "_" and "-".';
  }
  for (const file of judged) {
    const refusal = planClash(phaseDir, file, open, scan.allPlanFiles);
    if (refusal !== null) return refusal;
  }
  return null;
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
): { completionSummaries: string[]; incompletePlans: string[]; blockedPlans: string[] } {
  const completionSummaries: string[] = [];
  const blockedSummaries: string[] = [];
  for (const file of summaryFiles) {
    (isSummaryFileBlocked(join(phaseDir, file)) ? blockedSummaries : completionSummaries).push(file);
  }
  const incompletePlans = findUnsummarizedPlans(planFiles, completionSummaries);
  const withoutSummary = new Set(findUnsummarizedPlans(incompletePlans, blockedSummaries));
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
  planFilePart,
  sameUnit,
  noPlanNumber,
  planClash,
  planNameRefusal,
  isRunPlanId,
  scanPhasePlans,
  isRootPlanFile,
  isNestedPlanFile,
  isRootSummaryFile,
  isNestedSummaryFile,
  isCanonicalPlanFile,
  isNamedAsSummary,
});
