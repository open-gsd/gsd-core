/**
 * Phase Locator — Phase-directory search and location
 *
 * ADR-857 rollout phase 2d: extracted from core.cts (issue #881).
 * Owns active-phase discovery against the `.planning/phases/` tree
 * (`searchPhaseInDir`, `findPhaseInternal`) and archived-phase-dir
 * enumeration (`getArchivedPhaseDirs`), matching phase ids/tokens against
 * the filesystem. Also owns the silent naming projection and shared writer
 * tail (preflight, containment, directory creation, identity markers).
 * The core.cjs re-export spine
 * was retired in epic #1267; callers import phase-locator helpers directly.
 *
 * Dependencies:
 *   - node:fs / node:path (stdlib)
 *   - ./phase-id.cjs       (phaseDirectoryContext, customPhaseQuery, customPhaseDirectoryParts,
 *                           normalizePhaseName, matchPhaseDirs, phaseNumberForMatch)
 *   - ./phase-id-display.cjs (milestone numeric canonicalization)
 *   - ./core-utils.cjs     (readSubdirectories, getPhaseFileStats, extractCanonicalPlanId, toPosixPath)
 *   - ./planning-workspace.cjs (planningDir, resolvePhaseIdConvention)
 *   - ./config-loader.cjs (CONFIG_DEFAULTS, _deepMergeConfig, _getConfigValue;
 *                          silent file-selection projection; loadConfig for the
 *                          active bracket project code)
 *   - ./runtime-homes.cjs (resolveGsdHome)
 *   - ./frontmatter.cjs / ./plan-dependency-graph.cjs (plan dependency evidence)
 *   - ./roadmap-parser.cjs / ./planning-scope.cjs (milestone membership/scope; the ROADMAP phase entry for phase resolution)
 *   - ./pattern.cjs (escapeRegex for the foreign-prefix ROADMAP guard)
 *   - ./io.cjs / ./shell-command-projection.cjs (typed write errors and files)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PhaseDirectoryContext } from './phase-id.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import ioMod = require('./io.cjs');
const { error, ERROR_REASON, refuseShellUnsafeText, shellUnsafeMessage } = ioMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CJS `export =` module (#7976)
import cliExit = require('./cli-exit.cjs');
import { platformEnsureDir, platformWriteSync } from './shell-command-projection.cjs';
import { escapeRegex } from './pattern.cjs';
import { scanInlineCodeSpans } from './markdown-sectionizer.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdModule = require('./phase-id.cjs');
const {
  BRACKET_DIR_PREFIX_SRC,
  CUSTOM_PHASE_ID_FILE,
  comparePhaseNum,
  customPhaseDirectoryParts,
  customPhaseQuery,
  foldBracketId,
  isForeignPrefixedPhaseQuery,
  isSentinelPhaseId,
  matchPhaseDirs,
  normalizePhaseName,
  parsePhaseId,
  phaseDirectoryContext,
  phaseKeyFromDir,
  phaseNumberForMatch,
  PHASE_NUMBER_TOKEN_SOURCE,
} = phaseIdModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtilsModule = require('./core-utils.cjs');
const { readSubdirectories, getPhaseFileStats, extractCanonicalPlanId, toPosixPath } = coreUtilsModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module (#7392)
import planScanModule = require('./plan-scan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, planningRoot, isPlanningSegment, resolvePhaseIdConvention } = planningWorkspace;
// Naming readers and writers share the loader's scoped-key precedence and defaults.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoaderModule = require('./config-loader.cjs');
const { CONFIG_DEFAULTS, _deepMergeConfig, _getConfigValue, loadConfig } = configLoaderModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatterModule = require('./frontmatter.cjs');
const { extractFrontmatter } = frontmatterModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planDependencyGraphModule = require('./plan-dependency-graph.cjs');
const { computeHaltPropagation, buildSummaryFileIndex, isSummaryFileHalted } = planDependencyGraphModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import roadmapParserModule = require('./roadmap-parser.cjs');
const { getMilestoneInfo, getMilestonePhaseFilter, getRoadmapPhaseInternal, sameMilestoneVersion } = roadmapParserModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdDisplayModule = require('./phase-id-display.cjs');
const { milestoneToken, phaseToken } = phaseIdDisplayModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
import { type ProjectContext, requireProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6746: security.cts is a leaf module; the CJS build keeps this require.
import securityMod = require('./security.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7521: capability-ledger.cts is a leaf module.
import capabilityLedgerMod = require('./capability-ledger.cjs');
const { tryWithinRoot, sanitizeLabel, PathAcceptance } = securityMod;
const { SCOPE } = planningScopeMod;
type Scope = planningScopeMod.Scope;

// #4304: result shaping must distinguish a canonical bracket directory from a
// legacy directory that matchPhaseDirs deliberately still admits during a
// bracket migration. Derive that distinction from the exported owner grammar.
const BRACKET_DIRECTORY_PREFIX_RE = new RegExp(`^${BRACKET_DIR_PREFIX_SRC}`);

// ─── Phase search types ───────────────────────────────────────────────────────

interface PhaseSearchResult {
  found: boolean;
  directory: string;
  phase_number: string;
  phase_name: string | null;
  phase_slug: string | null;
  plans: string[];
  summaries: string[];
  /**
   * Plan filenames with no completion record: no matching SUMMARY, or one whose `status` is `blocked`
   * (#7392). A `halted` SUMMARY is a completion record (#2830).
   */
  incomplete_plans: string[];
  has_research: boolean;
  has_context: boolean;
  has_verification: boolean;
  has_reviews: boolean;
  archived?: string;
  ambiguous_matches?: string[];
  /**
   * #2830: plan filenames (from `plans`) whose own SUMMARY declares
   * `status: halted` — a designed stop, not an ordinary completion.
   */
  halted_plans: string[];
  /**
   * #2830: plan filename -> the halted plan id(s) (canonical, e.g. "01-02")
   * transitively blocking it, for every entry in `incomplete_plans` that is
   * blocked by an upstream halt. A plan filename absent from this map is not
   * blocked (either not incomplete, or incomplete with no halted upstream).
   */
  blocked_by: Record<string, string[]>;
  /**
   * #2830: the runnable-only view — `incomplete_plans` filtered to exclude
   * anything present as a key in `blocked_by`.
   * NOTE (#4628): runnable means "not halted-blocked", NOT DAG-ready — a
   * runnable plan whose dependencies lack completion evidence is NOT ready.
   * Consumers dispatch from `ready_plans`.
   */
  runnable_plans: string[];
  /**
   * #4628: the DAG-ready view the dispatcher consumes — incomplete plans
   * whose every resolved dependency has completion evidence (a matching,
   * non-blocked SUMMARY file) and which are not halted-blocked. Ready-ness is transitive:
   * a ready plan's own dependencies are complete.
   */
  ready_plans: string[];
}

/**
 * #2830: parse a plan file's `depends_on` frontmatter. Returns [] — never
 * throws — on a missing/unreadable/malformed plan or absent field, matching
 * this primitive's existing fail-safe posture (a plan directory this
 * primitive can otherwise read must never throw here).
 */
function parsePlanDependsOn(phaseDir: string, planFile: string): string[] {
  try {
    const planPath = path.join(phaseDir, planFile);
    const content = fs.readFileSync(planPath, 'utf-8');
    const fm = extractFrontmatter(content, planPath);
    const fmDeps = fm['depends_on'];
    if (Array.isArray(fmDeps)) return fmDeps.map(String);
    if (typeof fmDeps === 'string' && fmDeps.trim() !== '') return [fmDeps];
    return [];
  } catch {
    return [];
  }
}

interface ArchivedPhaseDir {
  name: string;
  milestone: string;
  basePath: string;
  fullPath: string;
}

interface ArchiveVersionDir {
  version: string;
  archivePath: string;
  /** 'flat': milestones/v<version>-phases/. 'workstream': milestones/ws-<slug>-<date>/phases/, which carries no version. */
  layout: 'flat' | 'workstream';
}

type BracketPhaseLookupContext = {
  project: string;
  milestone: string;
};

interface PhaseDirectoryLookup {
  normalized: string;
  legacyNormalized: string | undefined;
  convention: 'bracket' | undefined;
  bracketContext: BracketPhaseLookupContext | undefined;
}

/**
 * Resolve the convention and active bracket identity once for every current-
 * checkout phase-directory lookup. A caller-provided convention takes priority
 * over config resolution. Legacy callers receive the exact historical
 * normalization and no context. A partially configured bracket repo degrades
 * to the ambiguity-safe unqualified matcher rather than inventing an identity.
 */
function resolvePhaseDirectoryLookup(
  ctx: ProjectContext,
  phase: unknown,
  conventionOverride?: string | null,
  directoryContext?: PhaseDirectoryContext,
): PhaseDirectoryLookup {
  requireProjectContext(ctx, 'resolvePhaseDirectoryLookup');
  const legacyNormalized = normalizePhaseName(phase);
  const resolvedConvention = conventionOverride ?? resolvePhaseIdConvention(ctx);
  // Custom ids have no padding form: the id is looked up as written.
  if (directoryContext?.phaseNaming === 'custom' && resolvedConvention !== 'bracket') {
    return {
      normalized: typeof phase === 'string' ? phase : legacyNormalized,
      legacyNormalized: undefined,
      convention: undefined,
      bracketContext: undefined,
    };
  }
  if (resolvedConvention !== 'bracket') {
    return {
      normalized: legacyNormalized,
      legacyNormalized: undefined,
      convention: undefined,
      bracketContext: undefined,
    };
  }

  // The bracket writers canonicalize both numeric segments through phaseToken
  // (`1.1` -> `01.01`). Finish the convention-only query normalization at
  // this shared locator boundary while retaining normalizePhaseName's legacy
  // decimal spelling (`01.1`) as the second-pass migration fallback. Every
  // other convention and already-canonical bracket form remains single-pass.
  const normalized = phaseToken(legacyNormalized) ?? legacyNormalized;

  let bracketContext: BracketPhaseLookupContext | undefined;
  try {
    const config = loadConfig(ctx);
    const project = typeof config['project_code'] === 'string' ? config['project_code'].trim() : '';
    const version = getMilestoneInfo(ctx).value?.version ?? '';
    const milestone = milestoneToken(version);
    if (project && milestone !== null) bracketContext = { project, milestone };
  } catch {
    // Read-side lookup remains non-throwing when config/milestone state is
    // incomplete; matchPhaseDirs will surface ambiguity rather than guess.
  }
  return {
    normalized,
    legacyNormalized: normalized === legacyNormalized ? undefined : legacyNormalized,
    convention: 'bracket',
    bracketContext,
  };
}

/**
 * Apply one resolved lookup to a directory set. Bracket queries try the writer-
 * canonical spelling first, then the pre-bracket `normalizePhaseName` spelling
 * only when the canonical pass finds nothing. `matchPhaseDirs` remains the
 * single selection owner for both passes, including its migration-window legacy
 * fallback and ambiguity behavior. Non-bracket lookups have no second spelling.
 */
function matchPhaseDirsForLookup(
  dirs: string[],
  lookup: PhaseDirectoryLookup,
  bracketContextOverride?: BracketPhaseLookupContext | null,
  directoryContext?: PhaseDirectoryContext,
): ReturnType<typeof matchPhaseDirs> {
  const bracketContext = bracketContextOverride === undefined
    ? lookup.bracketContext
    : bracketContextOverride;
  const primary = matchPhaseDirs(dirs, lookup.normalized, lookup.convention, bracketContext, directoryContext);
  if (primary.matches.length > 0 || lookup.legacyNormalized === undefined) return primary;
  return matchPhaseDirs(dirs, lookup.legacyNormalized, lookup.convention, bracketContext, directoryContext);
}

/** A resolved lookup (token match), a phase key (key equality), or no phase. */
type PhaseDirQuery = PhaseDirectoryLookup | { key: string; convention?: string | null } | null;

/**
 * Find the directories for one phase in `phasesDir`, and nowhere else.
 * `candidates` says which listed names may answer and in what order (default:
 * directories as listed). The caller decides what several matches or an
 * unreadable directory (`readError`) mean.
 * Names passed as an array are matched as given, without listing `phasesDir`.
 */
function lookupPhaseInDir(
  phasesDir: string,
  query: PhaseDirQuery,
  opts: {
    directoryContext?: PhaseDirectoryContext;
    candidates?: string[] | ((entries: fs.Dirent[]) => string[]);
  } = {},
): { matches: string[]; candidates: string[]; readError: Error | null } {
  const { directoryContext, candidates: chosen } = opts;
  let readError: Error | null = null;
  let candidates: string[];
  if (Array.isArray(chosen)) {
    candidates = chosen;
  } else {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(phasesDir, { withFileTypes: true }).filter((e) => !coreUtilsModule.isRemovalLeftover(e.name));
    } catch (err) {
      readError = err as Error;
    }
    candidates = chosen
      ? chosen(entries)
      : entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }
  let matches: string[] = [];
  if (query !== null) {
    matches = 'key' in query
      ? candidates.filter((name) => phaseKeyFromDir(name, query.convention, directoryContext) === query.key)
      : matchPhaseDirsForLookup(candidates, query, undefined, directoryContext).matches;
  }
  return { matches, candidates, readError };
}

/**
 * Every directory for a phase in the current-milestone window, else in the whole
 * of `phasesDir`. Empty when neither names it or the listing is incomplete.
 */
function lookupPhasesInMilestone(
  ctx: ProjectContext,
  phasesDir: string,
  lookup: PhaseDirectoryLookup,
  opts: { directoryContext?: PhaseDirectoryContext; phaseIdConvention?: string | null } = {},
): string[] {
  const { directoryContext, phaseIdConvention } = opts;
  const windowed = listMilestonePhaseDirs(phasesDir, { ctx, phaseIdConvention });
  const candidateDirs = windowed.scope === SCOPE.COMPLETE ? windowed.value : [];
  const { matches } = matchPhaseDirsForLookup(candidateDirs, lookup, undefined, directoryContext);
  if (matches.length > 0) return matches;
  const unscoped = listMilestonePhaseDirs(phasesDir);
  if (unscoped.scope !== SCOPE.COMPLETE) return [];
  return matchPhaseDirsForLookup(unscoped.value, lookup, undefined, directoryContext).matches;
}

/** The number a phase folder starts with; a folder without one goes by its own name. */
function auditPhaseNumber(dir: string): string {
  const match = dir.match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})`, 'i'));
  return match ? match[1] : dir;
}

/**
 * Gives each audit target the `phase` the audit prints and `selectPhaseTarget`
 * accepts back: the number, or the folder name when another target of the same
 * milestone (or of the active scope) has that number (#7419).
 */
function labelPhaseTargets<T extends { dir: string; milestone?: string }>(targets: T[]): Array<T & { phase: string }> {
  const keyOf = (target: T): string => JSON.stringify([target.milestone ?? null, auditPhaseNumber(target.dir)]);
  const count = new Map<string, number>();
  for (const target of targets) count.set(keyOf(target), (count.get(keyOf(target)) ?? 0) + 1);
  return targets.map((target) => ({
    ...target,
    phase: (count.get(keyOf(target)) as number) > 1 ? target.dir : auditPhaseNumber(target.dir),
  }));
}

/**
 * The targets `phase` names in the given archived milestone, or outside any when
 * `archivedMilestone` is empty: the folder of that name, else every folder with
 * that number. More than one means the number does not say which (#7419).
 * Both values are compared as the audit prints them (`sanitizeLabel`).
 */
function selectPhaseTarget<T extends { dir: string; milestone?: string }>(
  targets: T[],
  phase: string,
  archivedMilestone: string | null,
): T[] {
  const inScope = targets.filter((target) =>
    archivedMilestone ? sanitizeLabel(target.milestone) === archivedMilestone : target.milestone === undefined);
  const named = inScope.filter((target) => sanitizeLabel(target.dir) === phase);
  return named.length > 0 ? named : inScope.filter((target) => sanitizeLabel(auditPhaseNumber(target.dir)) === phase);
}

// ─── Phase search helpers ─────────────────────────────────────────────────────

/**
 * #2855: single source of truth for resolving and enumerating a project's
 * (or, when a workstream is active, that workstream's OWN) archived-milestone
 * directories — `<planningDir(cwd)>/milestones/vX.Y-phases/`. Both
 * `findPhaseInternal`'s archive fallback and `getArchivedPhaseDirs` used to
 * carry independent copies of this resolve-then-enumerate logic, which is
 * exactly the shape that let the original #2855 bug (hardcoded root path)
 * exist in one copy and not the other. Sharing this seam means a future
 * change to how the archive tree is located only needs to happen once.
 * Most-recent-milestone-first order, compared numerically segment-by-segment
 * on the version (e.g. `v1.10` before `v1.9`) — NOT lexicographically. A
 * lexicographic `.sort().reverse()` (the prior implementation) ranks `v1.9`
 * ahead of `v1.10` because the string `"1.9"` sorts after `"1.10"`; that is
 * deterministic but wrong for every double-digit-or-higher minor/patch
 * version, and #3458 is what first surfaces archived phases in audit output
 * where the misordering becomes user-visible.
 * Never throws: an absent/unreadable milestones/ dir yields [].
 */
function compareArchiveVersionDesc(aName: string, bName: string): number {
  // The numeric part alone; a suffixed version (`v1.0-rc1`) sorts with the version it suffixes.
  const aParts = (aName.match(/^v([\d.]+)/)?.[1] ?? '').split('.').map(Number);
  const bParts = (bName.match(/^v([\d.]+)/)?.[1] ?? '').split('.').map(Number);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const a = aParts[i] ?? 0;
    const b = bParts[i] ?? 0;
    if (a !== b) return b - a; // descending: newest (numerically largest) first
  }
  return 0;
}

const FLAT_ARCHIVE_DIR_RE = /^v\d.*-phases$/;

function listArchiveVersionDirs(ctx: ProjectContext, wsOverride?: string | null, scopeDir?: string): ArchiveVersionDir[] {
  const cwd = ctx.projectRoot;
  // #3804: enumerate BOTH archive shapes under the CURRENT SCOPE's milestones
  // tree (planningDir — GSD_WORKSTREAM/GSD_PROJECT-aware, exactly the
  // #2855 scoping findPhaseInternal and getArchivedPhaseDirs rely on). A null
  // `wsOverride` is the environment's workstream too (#5186). Only the audit
  // walk names another folder, in `scopeDir` (#7419).
  //   flat:               <scope>/milestones/vX.Y-phases/<phase-dir>/
  //   workstream archive: <scope>/milestones/ws-<slug>-<date>/phases/<phase-dir>/
  // Pre-#3804 only the flat shape matched, so workstream-archived milestones
  // were invisible (the reporter's repo: 20 hidden phase artifacts). The
  // ws-* shape's phase dirs sit one level deeper (under phases/) and its dir
  // name fails the flat grammar — both the name AND the level are modeled.
  // #7253: the flat grammar admits a suffixed version (`v1.0-rc1-phases`), which
  // `milestone complete` writes and find-phase has always searched.
  // Version labels: flat keeps the bare vX.Y; ws-* shapes carry the dir name
  // (no numeric version). Flat-newest-first (compareArchiveVersionDesc), then
  // ws dirs by name descending — deterministic. The AUDIT's cross-workstream
  // enumeration (getAllArchivedPhaseDirs) calls this helper once per tree
  // (root + each workstream) rather than widening this scope — the #2855
  // no-leak contract for findPhaseInternal/getArchivedPhaseDirs is preserved.
  const milestonesDir = path.join(scopeDir ?? planningDir(ctx, wsOverride ?? undefined), 'milestones');
  const out: ArchiveVersionDir[] = [];
  const seen = new Set<string>();
  const pushVersion = (version: string, archivePath: string, layout: ArchiveVersionDir['layout']): void => {
    const rel = toPosixPath(path.relative(cwd, archivePath));
    if (seen.has(rel)) return;
    seen.add(rel);
    out.push({ version, archivePath, layout });
  };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(milestonesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const flat = entries
    .filter(e => e.isDirectory() && FLAT_ARCHIVE_DIR_RE.test(e.name))
    .map(e => e.name)
    .sort(compareArchiveVersionDesc);
  for (const archiveName of flat) {
    pushVersion(archiveName.slice(0, -'-phases'.length), path.join(milestonesDir, archiveName), 'flat');
  }
  const wsDirs = entries
    .filter(e => e.isDirectory() && /^ws-/.test(e.name))
    .map(e => e.name)
    .sort()
    .reverse();
  for (const wsName of wsDirs) {
    pushVersion(wsName, path.join(milestonesDir, wsName, 'phases'), 'workstream');
  }

  return out;
}

/**
 * #6746: the OPT-IN containment mode of `phaseDirectoryOptions`. `planning
 * inspect` alone sets `skipEscapedMarkerRoots` (its own directory context and
 * its snapshot's window context); every other caller omits it and reads
 * `.phase-id` markers exactly as before, so `find-phase`, `phase-plan-index`,
 * `roadmap analyze` and the other consumers keep their semantics.
 */
type PhaseDirectoryOptionsMode = { skipEscapedMarkerRoots?: boolean };

/** Effective naming is a silent projection; roadmap and marker reads are bounded. */
function phaseDirectoryOptions(ctx: ProjectContext, config?: Record<string, unknown>, roadmap?: string, ws?: string | null, mode: PhaseDirectoryOptionsMode = {}) {
  requireProjectContext(ctx, 'phaseDirectoryOptions');
  // These two flat keys have no legacy aliases and are not inherited from
  // global defaults by loadConfig. Mirror only its file-selection branches,
  // reusing its merge, value and default owners without warnings or write-back.
  // Replace this projection if the loader gains a quiet option; parity tests
  // guard workstream, project, corrupt-file and global-default precedence.
  let naming = config;
  let configError: {path: string; message: string} | undefined;
  if (naming === undefined) {
    // The loader owns file selection (#6032); this asks it without warnings or write-back.
    const read = configLoaderModule.readConfigFilesQuiet(ctx, ws);
    configError = read.configError;
    naming = {
      phase_naming: _getConfigValue(read.config ?? {}, 'phase_naming') ?? CONFIG_DEFAULTS.phase_naming,
      project_code: _getConfigValue(read.config ?? {}, 'project_code') ?? CONFIG_DEFAULTS.project_code,
    };
  }
  const context = phaseDirectoryContext(naming, roadmap ?? '');
  if (configError) context.configError = configError;
  if (context.phaseNaming !== 'custom') return context;
  // Load directory-owned IDs once for this scope, including archive fallback.
  // Old directories retain known heading hints. Mutations accept a unique
  // owner and refuse ambiguous candidates before any deletion or rename.
  context.directoryIdsByRoot = Object.create(null) as Record<string, Record<string, string>>;
  const unmarkedDirectories: string[] = [];
  context.unmarkedDirectories = unmarkedDirectories;
  const scopePlanningDir = planningDir(ctx, ws);
  const roots = [path.join(scopePlanningDir, 'phases'), ...listArchiveVersionDirs(ctx, ws).map(entry => entry.archivePath)];
  for (const root of roots) {
    const ids = Object.create(null) as Record<string, string>;
    context.directoryIdsByRoot[root] = ids;
    const directories = readSubdirectories(root, true);
    // #6746 (opt-in, `planning inspect` only): a root whose real path is outside
    // this scope's planning directory (a phases/ or milestones/ symlinked
    // elsewhere) supplies no ownership proof: its directories are listed as
    // unmarked and no marker is opened, so outside content cannot choose a phase
    // id or move a directory in or out of the milestone window. An unresolvable
    // root is read as before (it has no readable subdirectories, so there is
    // nothing to mark). Without `mode.skipEscapedMarkerRoots` every root is read.
    const rootEscapes = mode.skipEscapedMarkerRoots === true && directories.length > 0
      && tryWithinRoot(root, scopePlanningDir, PathAcceptance.AbsoluteInsideRoot) === null;
    for (const dir of rootEscapes ? [] : directories) {
      let identityFd: number | undefined;
      try {
        const markerPath = path.join(root, dir, CUSTOM_PHASE_ID_FILE);
        const marker = fs.lstatSync(markerPath);
        if (!marker.isFile() || marker.size > 1024) continue;
        // Nonblocking/no-follow open also bounds a replacement between lstat and
        // open; fstat validates the actual descriptor before reading at most 1 KiB.
        // Windows may omit these flags: lstat/fstat still require a regular file,
        // but the open is not atomically no-follow there. Adopt Windows no-follow
        // flags here if Node exposes them; no caller should weaken these checks.
        identityFd = fs.openSync(markerPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW | (fs.constants.O_NOCTTY ?? 0));
        const opened = fs.fstatSync(identityFd);
        if (!opened.isFile() || opened.size > 1024) continue;
        const buffer = Buffer.alloc(opened.size);
        const count = fs.readSync(identityFd, buffer, 0, buffer.length, 0);
        const id = buffer.toString('utf8', 0, count).trim();
        if (id) {
          phaseIdModule.phaseDirectoryShape(id, '');
          ids[dir] = id;
        }
      } catch { /* An absent or unusable marker supplies no ownership proof. */ }
      finally { if (identityFd !== undefined) fs.closeSync(identityFd); }
    }
    unmarkedDirectories.push(...directories.filter(dir => ids[dir] === undefined));
  }
  // Basenames can repeat across milestones with different ID/slug boundaries.
  // Identity hints span the scope; authoritative records belong to one pool.
  context.directoryIds = context.directoryIdsByRoot[roots[0]];
  context.knownIds = [...new Set(Object.values(context.directoryIdsByRoot).flatMap(ids => Object.values(ids)))];
  if (roadmap !== undefined) return context;
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(planningDir(ctx, ws), 'ROADMAP.md'), 'r');
    const buffer = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 1024 * 1024));
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return {...context, roadmap: buffer.toString('utf8', 0, count)};
  } catch { return context; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const directoryPoolContexts = new WeakMap<PhaseDirectoryContext, Map<string, PhaseDirectoryContext>>();

/** Select records for this physical pool, reusing its context across queries. */
function phaseDirectoryContextForRoot(context: PhaseDirectoryContext, root: string) {
  const ids = context.directoryIdsByRoot?.[root];
  if (!ids || ids === context.directoryIds) return context;
  let pools = directoryPoolContexts.get(context);
  if (!pools) { pools = new Map(); directoryPoolContexts.set(context, pools); }
  let selected = pools.get(root);
  if (!selected) { selected = {...context, directoryIds: ids}; pools.set(root, selected); }
  return selected;
}

/** Usage guidance for every custom-ID writer, using the resolved naming policy. */
function customPhaseNamingUsage(ctx: ProjectContext, context: PhaseDirectoryContext): string | null {
  requireProjectContext(ctx, 'customPhaseNamingUsage');
  if (context.phaseNaming === 'custom') return null;
  if (context.configError) return `Cannot read phase naming from ${context.configError.path}: ${context.configError.message}. Repair the project config before using a custom ID`;
  let message = 'phase_naming is not custom for this project; configure phase_naming as "custom" before using a custom ID';
  try {
    const defaultsPath = configLoaderModule.globalDefaultsPath();
    const defaults = JSON.parse(fs.readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>;
    if (typeof defaults.phase_naming === 'string' && defaults.phase_naming.toLowerCase() === 'custom' && fs.existsSync(planningWorkspace.projectConfigPath(ctx))) {
      message += `; project config shadows phase_naming from ${defaultsPath}`;
    }
  } catch { /* Missing/unusable defaults do not change effective naming. */ }
  return message;
}

type PhaseDirectoryWrite = {id: string; slug: string; directoryId?: string; recordIdentity?: boolean};

/** Preflight the complete write set, then create directories and identity records. */
function createPhaseDirectories<T extends PhaseDirectoryWrite>(ctx: ProjectContext, entries: T[], context: PhaseDirectoryContext, gitkeep = true) {
  requireProjectContext(ctx, 'createPhaseDirectories');
  const phasesRoot = path.resolve(planningDir(ctx), 'phases');
  let prepared: (T & {dirName: string; dirPath: string; recordIdentity: boolean})[];
  try {
    const recorded = entries.filter(entry => entry.recordIdentity ?? context.phaseNaming === 'custom');
    if (recorded.length > 0) phaseIdModule.validateCustomPhaseIds(recorded.map(entry => entry.id), context);
    const pendingPaths = new Set<string>();
    prepared = entries.map(entry => {
      // Validate the raw ID before legacy scaffold normalization can discard it.
      phaseIdModule.phaseDirectoryName(entry.id, '', context.projectCode);
      const dirName = phaseIdModule.phaseDirectoryName(entry.directoryId ?? entry.id, entry.slug, context.projectCode);
      const dirPath = path.resolve(phasesRoot, dirName);
      if (path.dirname(dirPath) !== phasesRoot) error('Phase directory escapes the phases directory', ERROR_REASON.USAGE);
      const recordIdentity = entry.recordIdentity ?? context.phaseNaming === 'custom';
      // An occupied target is a collision only where a custom writer would
      // record an identity into it. Numeric writers keep the idempotent
      // ensure-directory they always had.
      if (recordIdentity && (pendingPaths.has(dirPath) || fs.lstatSync(dirPath, {throwIfNoEntry: false}) !== undefined)) {
        throw new phaseIdModule.PhaseDirectoryNameError(`Phase directory ${dirName} already exists or is claimed by another pending entry; choose a distinct ID or title`, 'collision');
      }
      pendingPaths.add(dirPath);
      return {...entry, dirName, dirPath, recordIdentity};
    });
  } catch (cause) {
    if (cause instanceof phaseIdModule.PhaseDirectoryNameError) {
      error(cause.message, cause.kind === 'collision' ? ERROR_REASON.PHASE_ID_COLLISION : ERROR_REASON.USAGE);
    }
    throw cause;
  }
  for (const entry of prepared) {
    platformEnsureDir(entry.dirPath);
    if (gitkeep) platformWriteSync(path.join(entry.dirPath, '.gitkeep'), '');
    if (entry.recordIdentity) platformWriteSync(path.join(entry.dirPath, CUSTOM_PHASE_ID_FILE), entry.id);
  }
  return prepared;
}

function searchPhaseInDir(
  baseDir: string,
  relBase: string,
  normalized: string,
  convention?: string | null,
  bracketContext?: BracketPhaseLookupContext | null,
  legacyNormalized?: string,
  context: PhaseDirectoryContext = phaseDirectoryContext({}),
): PhaseSearchResult | null {
  context = phaseDirectoryContextForRoot(context, baseDir);
  try {
    const dirs = readSubdirectories(baseDir, true);
    // #2528: canonical two-pass selection (exact token match, then the
    // bare-integer leading-digit-run fallback) shared with the find-phase and
    // phase-plan-index scans — see phase-id.cts::matchPhaseDirs.
    // #4801: the convention is threaded (optional) so bracket-convention
    // consumers get exact token matching here too.
    const { matches, usedBareFallback } = matchPhaseDirsForLookup(
      dirs,
      {
        normalized,
        legacyNormalized,
        convention: convention === 'bracket' ? 'bracket' : undefined,
        bracketContext: bracketContext ?? undefined,
      },
      bracketContext,
      context,
    );
    if (matches.length === 0) return null;

    // #2237: fail loud when multiple directories match the same bare phase
    // number — this happens when unrelated projects share a .planning/phases/
    // tree. Silently taking the first match risks cross-project file writes.
    if (matches.length > 1) {
      return {
        found: false,
        directory: '',
        phase_number: normalized,
        phase_name: null,
        phase_slug: null,
        plans: [],
        summaries: [],
        incomplete_plans: [],
        has_research: false,
        has_context: false,
        has_verification: false,
        has_reviews: false,
        ambiguous_matches: matches,
        halted_plans: [],
        blocked_by: {},
        runnable_plans: [],
        ready_plans: [],
      };
    }

    const match = matches[0];

    const isBracketDirectory = convention === 'bracket'
      && BRACKET_DIRECTORY_PREFIX_RE.test(foldBracketId(match));
    const resultConvention = isBracketDirectory ? 'bracket' : undefined;
    const custom = convention === 'bracket' ? null : customPhaseQuery(normalized, context);
    const parts = custom ? customPhaseDirectoryParts(match, custom) : null;
    const phaseToken = parts?.id || phaseNumberForMatch(match, usedBareFallback, resultConvention);
    const phaseNumber = phaseToken || normalized;
    let afterToken: string;
    if (isBracketDirectory) {
      const id = parsePhaseId(match);
      const idToken = `${id.phase}${id.subphase ? `.${id.subphase}` : ''}`;
      const bracketPrefix = `${id.project}.${id.milestone}-${idToken}`;
      afterToken = match.slice(bracketPrefix.length).replace(/^-/, '');
    } else {
      // Exact pre-#4304 legacy shaping, including project-prefixed and bare
      // fallback matches. Bracket mode changes selection, not these bytes.
      afterToken = match.slice(phaseToken ? phaseToken.length : 0).replace(/^-/, '');
    }
    const phaseName = parts?.slug || afterToken || null;
    const phaseDir = path.join(baseDir, match);
    const { plans: unsortedPlans, summaries: unsortedSummaries, hasResearch, hasContext, hasVerification, hasReviews } = getPhaseFileStats(phaseDir);
    const plans = unsortedPlans.sort();
    const summaries = unsortedSummaries.sort();

    // #3183 (ADR-3180 Decision 2): the summary→plan pairing used to be a
    // bespoke rule local to this function (a third pairing rule alongside
    // scanPhasePlans's completion check and countMatchedSummaries). Routed
    // through plan-scan's planCompletion (core-utils.findUnsummarizedPlans), which
    // shares its `summaryCandidates` matching rule with countMatchedSummaries
    // so the count and this named list can never disagree.
    // #3345/#7392: a `status: blocked` SUMMARY is a failure record, so its plan stays incomplete, as in
    // cmdPhasePlanIndex. This one filtered list is also the readiness evidence below.
    const { completionSummaries: countableSummaries, incompletePlans } = planScanModule.planCompletion(
      phaseDir, plans, summaries,
    );

    // #2830: reverse lookup from a completed plan's id (exact or canonical) to
    // its actual summary filename. Shared builder (also used by phase.cts's
    // cmdPhasePlanIndex) so the two can never disagree about which summary
    // belongs to which plan.
    const phaseOfPlans = planPhaseOfDir(phaseDir);
    const canonicalIdOf = (file: string): string => extractCanonicalPlanId(file, phaseOfPlans);
    const summaryFileByPlanId = buildSummaryFileIndex(summaries, canonicalIdOf);

    // #2830: this primitive previously never parsed depends_on at all — see
    // src/plan-dependency-graph.cts's file header. Build the same
    // PlanHaltNode[] shape phase.cts's cmdPhasePlanIndex builds (id resolution
    // mirrors its planMap/canonicalToId pattern) and hand it to the ONE
    // shared halt-propagation traversal so this reader and the wave-grouping
    // reader can never diverge on the halt rule again.
    const planIds = plans.map(p => p.replace('-PLAN.md', '').replace('PLAN.md', ''));
    const planIdByLower = new Map(planIds.map(id => [id.toLowerCase(), id]));
    const canonicalToPlanId = new Map(
      plans.map((p, i) => [canonicalIdOf(p).toLowerCase(), planIds[i]]),
    );

    // #4628: raw depends_on per plan, so readiness can fail closed on a
    // DROPPED edge (a dep token that resolves to nothing carries no evidence)
    // instead of the resolution silently shrinking the dependency list.
    const rawDeps = plans.map((p) => parsePlanDependsOn(phaseDir, p));
    // #4628: completion evidence excludes status:blocked summaries (#3345) —
    // a failure record is not completion, matching cmdPhasePlanIndex's count.
    const completionEvidence = buildSummaryFileIndex(countableSummaries, canonicalIdOf);
    const haltNodes = plans.map((p, i) => {
      const planId = planIds[i];
      const canonical = canonicalIdOf(p);
      const summaryFile = summaryFileByPlanId.get(planId) ?? summaryFileByPlanId.get(canonical);
      const halted = summaryFile !== undefined && isSummaryFileHalted(path.join(phaseDir, summaryFile));
      const resolvedDependsOn = rawDeps[i]
        .map((dep) => {
          const lower = dep.toLowerCase();
          return planIdByLower.get(lower) ?? canonicalToPlanId.get(lower) ?? null;
        })
        .filter((id): id is string => id !== null);
      return { id: planId, resolvedDependsOn, halted };
    });
    const { blockedBy } = computeHaltPropagation(haltNodes);

    const haltedPlans = plans.filter((_, i) => haltNodes[i].halted);
    const incompletePlanSet = new Set(incompletePlans);
    const blockedByFiles: Record<string, string[]> = {};
    const runnablePlans: string[] = [];
    const readyPlans: string[] = [];
    for (let i = 0; i < plans.length; i++) {
      const p = plans[i];
      if (!incompletePlanSet.has(p)) continue;
      const causes = blockedBy.get(planIds[i]) ?? [];
      if (causes.length > 0) {
        blockedByFiles[p] = causes;
        continue;
      }
      runnablePlans.push(p);
      // #4628: DAG-ready on top of runnable — every dependency must have
      // completion evidence (a matching, non-blocked SUMMARY) and no dropped
      // edge: both readers of this contract fail closed identically.
      const depsComplete =
        rawDeps[i].length === haltNodes[i].resolvedDependsOn.length &&
        haltNodes[i].resolvedDependsOn.every((dep) => completionEvidence.has(dep));
      if (depsComplete) readyPlans.push(p);
    }

    return {
      found: true,
      directory: toPosixPath(path.join(relBase, match)),
      phase_number: phaseNumber,
      phase_name: phaseName,
      // #3883 (ADR-3473 §8.3): delegate to the canonical slug formula
      // (generateSlugInternal, core-utils.cts) rather than re-implementing
      // it. `maxLen: null` preserves this site's pre-migration untruncated
      // contract — the 60-char default would drop an on-disk phase slug's
      // reported value out of sync with the real directory name.
      phase_slug: phaseName ? coreUtilsModule.generateSlugInternal(phaseName, null) : null,
      plans,
      summaries,
      incomplete_plans: incompletePlans,
      has_research: hasResearch,
      has_context: hasContext,
      has_verification: hasVerification,
      has_reviews: hasReviews,
      halted_plans: haltedPlans,
      blocked_by: blockedByFiles,
      runnable_plans: runnablePlans,
      ready_plans: readyPlans,
    };
  } catch {
    return null;
  }
}

// ─── Phase resolution (ADR-7241) ──────────────────────────────────────────────

/**
 * ADR-7241 §1 statuses. 'foreign_prefix' means a directory matched only the bare
 * number of a reference carrying another project's code (#2056) and was
 * rejected; a foreign reference that matched nothing, or whose ROADMAP heading
 * the guard rejected, is 'absent' (with foreignPrefix true).
 */
type PhaseResolutionStatus = 'directory' | 'roadmap_only' | 'absent' | 'ambiguous' | 'foreign_prefix';

type RoadmapPhaseEntry = NonNullable<ReturnType<typeof getRoadmapPhaseInternal>>;

/** A phase the current ROADMAP lists that has no directory yet. */
type NotYetCreatedPhase = Omit<PhaseSearchResult, 'directory' | 'archived' | 'ambiguous_matches'> & { directory: null };

/**
 * ADR-7241 §1: the phase resolution record. One owner decides, for a phase
 * reference, which directory it names (if exactly one), whether it is only a
 * ROADMAP entry, whether it is refused as ambiguous or foreign-prefixed, and
 * which names describe it. Every caller projects from this record.
 */
interface PhaseResolution {
  status: PhaseResolutionStatus;
  /** Directory facts ('directory'), the not-yet-created record ('roadmap_only'), else null. */
  phase: PhaseSearchResult | NotYetCreatedPhase | null;
  /** Where the directory or the ambiguous candidates were found. */
  location: 'active' | 'archived' | null;
  /** Archive label (vX.Y, or the ws-* directory name) of a resolved archived directory. */
  archive: string | null;
  /** The current ROADMAP entry, after the foreign-prefix guard; null when absent or unread. */
  roadmap: RoadmapPhaseEntry | null;
  /** The reference carries a project code other than the configured one (#2056). */
  foreignPrefix: boolean;
  /** #4854: the ROADMAP name, else the disk-derived name, else null. */
  displayName: string | null;
  /** The disk-derived phase name of a resolved directory. */
  diskName: string | null;
  /** phase_slug of the directory, or the slugified ROADMAP name for 'roadmap_only'. */
  slug: string | null;
  /** 'ambiguous' only: active-pool directory names, or project-relative archive paths. */
  candidates: string[];
  /** The reference as the matcher compared it (`3` -> `03`). */
  normalized: string;
  /**
   * The project-relative phase directories on disk that the lookup's scope covers (rules 4 and 6), the active one
   * first, then the archives oldest first. Empty when a directory resolves: only a refusal has to say where it looked.
   */
  searched: string[];
}

interface PhaseResolutionOptions {
  /** Overrides the configured phase-id convention. */
  convention?: string | null;
  /** Reuses a caller's directory context (config naming, project code, ids). */
  context?: PhaseDirectoryContext;
  /** ADR-7241 rule 6: a milestone version (`1.0` or `v1.0`) that scopes the lookup exactly. */
  milestone?: string | null;
  /**
   * #7976: the caller refuses an unsafe folder name itself, because it answers with a reason of its own. It must
   * check each name below the planning folder, as `refuseUnsafePhaseFolder` does.
   */
  callerChecksFolder?: boolean;
}

/**
 * #2056/#2104 (moved from init.cts roadmapPhaseMatchesExactPrefix, #7252): a
 * foreign-prefixed reference keeps a ROADMAP entry only when its heading names
 * that exact reference.
 */
function roadmapSectionNamesPhase(section: string, phase: string): boolean {
  // phase-id-owner: deliberately unmigrated (#4984 revert) — moved verbatim from init.cts (#7252).
  return new RegExp(`^#{2,4}\\s*Phase\\s+${escapeRegex(phase)}(?:\\b|\\s|:)`, 'i').test(section);
}

function guardedRoadmapPhase(ctx: ProjectContext, phase: unknown, ref: string, foreign: boolean): RoadmapPhaseEntry | null {
  const entry = getRoadmapPhaseInternal(ctx, phase);
  if (!entry || !entry.found) return null;
  if (foreign && !roadmapSectionNamesPhase(typeof entry.section === 'string' ? entry.section : '', ref)) return null;
  return entry;
}

function notYetCreatedPhase(entry: RoadmapPhaseEntry): NotYetCreatedPhase {
  const phaseName = typeof entry.phase_name === 'string' && entry.phase_name !== '' ? entry.phase_name : null;
  return {
    found: true,
    directory: null,
    phase_number: entry.phase_number,
    phase_name: phaseName,
    // #3883 (ADR-3473 §8.3): canonical slug formula, untruncated.
    phase_slug: phaseName ? coreUtilsModule.generateSlugInternal(phaseName, null) : null,
    plans: [],
    summaries: [],
    incomplete_plans: [],
    has_research: false,
    has_context: false,
    has_verification: false,
    has_reviews: false,
    halted_plans: [],
    blocked_by: {},
    runnable_plans: [],
    ready_plans: [],
  };
}

/**
 * The refusal of a phase folder. It ends a command as each other `ExitError` does, and its `message` is the text
 * of the refusal, for a caller that catches it and reports why.
 */
class PhaseFolderRefusal extends cliExit.ExitError {
  constructor(code: number, text: string) {
    super(code);
    // Set after `super`: `error()` wrote the text already, so the entry point must not write it again.
    this.message = text;
  }
}

/**
 * #7976 (ADR-7874 D3 point 8): refuse a phase folder, or a folder that contains it, whose name cannot go
 * into shell text. Only the names below the planning folder are checked, never the path of the project.
 */
function refuseUnsafePhaseFolder(ctx: ProjectContext, folderPath: string): void {
  for (const name of path.relative(planningRoot(ctx), folderPath).split(path.sep)) {
    try {
      refuseShellUnsafeText('Folder of a phase', name, 'Rename the folder.');
    } catch (cause) {
      if (!(cause instanceof cliExit.ExitError)) throw cause;
      throw new PhaseFolderRefusal(cause.code, shellUnsafeMessage('Folder of a phase', name, 'Rename the folder.'));
    }
  }
}

function resolvePhaseRecord(
  ctx: ProjectContext,
  phase: unknown,
  opts: PhaseResolutionOptions,
  readRoadmap: boolean,
): PhaseResolution {
  const empty: PhaseResolution = {
    status: 'absent', phase: null, location: null, archive: null, roadmap: null,
    foreignPrefix: false, displayName: null, diskName: null, slug: null, candidates: [],
    normalized: '', searched: [],
  };
  const ref = typeof phase === 'string' ? phase : String(phase);
  if (!phase) return empty;
  const cwd = ctx.projectRoot;
  // Existing callers may omit context; multi-phase readers supply one reusable context.
  const context = opts.context ?? phaseDirectoryOptions(ctx);
  const foreign = isForeignPrefixedPhaseQuery(ref, context.projectCode);
  // Rule 3 (#2056): a foreign-prefixed reference keeps only a match naming it exactly.
  const passesPrefixGuard = (result: PhaseSearchResult): boolean =>
    !foreign || String(result.phase_number).toUpperCase() === ref.toUpperCase();

  const phasesDir = path.join(planningDir(ctx), 'phases');
  const { normalized, legacyNormalized, convention: lookupConvention, bracketContext } =
    resolvePhaseDirectoryLookup(ctx, phase, opts.convention, context);
  const relPhasesDir = toPosixPath(path.relative(cwd, phasesDir));

  // Rule 6: a named milestone is an exact scope. The active directory and the current ROADMAP belong to it only when it
  // is the current milestone (an unresolvable current milestone matches none), and the only archive that does is its own
  // `v<version>-phases`: a workstream archive carries no version, so it matches no named milestone.
  const milestone = opts.milestone ?? null;
  const inScope = (version: string | null | undefined): boolean =>
    milestone === null || (version != null && sameMilestoneVersion(version, milestone));
  const activeInScope = milestone === null || inScope(getMilestoneInfo(ctx).value?.version);
  const archivesInScope = (): ArchiveVersionDir[] => listArchiveVersionDirs(ctx)
    .filter(({ version, layout }) => milestone === null || (layout === 'flat' && inScope(version)));

  let selected: PhaseSearchResult | null = null;
  let candidates: string[] = [];
  let location: 'active' | 'archived' | null = null;
  let archive: string | null = null;
  let foreignRejected = false;

  // #4801: convention threaded through to the matcher (see searchPhaseInDir).
  const active = activeInScope
    ? searchPhaseInDir(phasesDir, relPhasesDir, normalized, lookupConvention, bracketContext, legacyNormalized, context)
    : null;
  if (active && !passesPrefixGuard(active)) {
    foreignRejected = true;
  } else if (active) {
    // Rule 1: an active match wins; more than one active directory is refused (#2237).
    location = 'active';
    if (active.ambiguous_matches) candidates = [...active.ambiguous_matches];
    else selected = active;
  } else {
    // Rules 2 and 4: every archive of the current scope (#2855: flat vX.Y-phases
    // and ws-*/phases, shared with getArchivedPhaseDirs via listArchiveVersionDirs)
    // is searched, and the set is resolved together; newest never wins.
    const hits: Array<{ version: string; relBase: string; result: PhaseSearchResult }> = [];
    for (const { version, archivePath } of archivesInScope()) {
      const relBase = toPosixPath(path.relative(cwd, archivePath));
      const result = searchPhaseInDir(archivePath, relBase, normalized, lookupConvention, null, legacyNormalized, context);
      if (result) hits.push({ version, relBase, result });
    }
    const kept = hits.filter((hit) => passesPrefixGuard(hit.result));
    if (hits.length > 0 && kept.length === 0) foreignRejected = true;
    const archiveCandidates = kept.flatMap(({ relBase, result }) => (result.ambiguous_matches
      ? result.ambiguous_matches.map((match) => toPosixPath(path.join(relBase, match)))
      : [result.directory]));
    if (archiveCandidates.length === 1) {
      selected = kept[0].result;
      selected.archived = kept[0].version;
      archive = kept[0].version;
      location = 'archived';
    } else if (archiveCandidates.length > 1) {
      candidates = archiveCandidates;
      location = 'archived';
    }
  }

  // Rule 5 (resolvePhase only, owner ruling 2026-12-17): the ROADMAP fallback.
  // findPhaseInternal resolves under rules 1-4, so an archived directory the
  // current ROADMAP lists still resolves for its callers (#4801).
  const roadmap = readRoadmap && activeInScope ? guardedRoadmapPhase(ctx, phase, ref, foreign) : null;

  let status: PhaseResolutionStatus;
  let record: PhaseSearchResult | NotYetCreatedPhase | null = null;
  if (location === 'active' || (location === 'archived' && !roadmap)) {
    status = selected ? 'directory' : 'ambiguous';
    record = selected;
  } else if (roadmap) {
    status = 'roadmap_only';
    record = notYetCreatedPhase(roadmap);
  } else {
    status = foreignRejected ? 'foreign_prefix' : 'absent';
  }

  // #7976: the selected folder goes into shell text in workflows. Candidates and other phases are not checked.
  if (status === 'directory' && selected && !opts.callerChecksFolder) {
    refuseUnsafePhaseFolder(ctx, path.join(cwd, selected.directory));
  }

  const diskName = status === 'directory' && selected ? selected.phase_name : null;
  const roadmapName = roadmap && typeof roadmap.phase_name === 'string' && roadmap.phase_name !== ''
    ? roadmap.phase_name
    : null;
  return {
    status,
    phase: record,
    location: status === 'directory' || status === 'ambiguous' ? location : null,
    archive: status === 'directory' ? archive : null,
    roadmap,
    foreignPrefix: foreign,
    displayName: roadmapName || diskName || null,
    diskName,
    slug: record ? record.phase_slug : null,
    candidates: status === 'ambiguous' ? candidates : [],
    normalized,
    searched: status === 'directory' ? [] : [
      ...(activeInScope && fs.existsSync(phasesDir) ? [relPhasesDir] : []),
      ...archivesInScope()
        .filter(({ archivePath }) => fs.existsSync(archivePath))
        .map(({ archivePath }) => toPosixPath(path.relative(cwd, archivePath)))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    ],
  };
}

/** ADR-7241 §1: resolve one phase reference to its phase resolution record (rules 1-6). */
function resolvePhase(ctx: ProjectContext, phase: unknown, opts: PhaseResolutionOptions = {}): PhaseResolution {
  requireProjectContext(ctx, 'resolvePhase');
  return resolvePhaseRecord(ctx, phase, opts, true);
}

/**
 * ADR-7241 §2: the same record without rule 5. The ROADMAP is not read, so `status` is never 'roadmap_only' and a
 * directory is named whenever exactly one exists. This is what a caller asking "does a directory exist" needs:
 * findPhaseInternal, and `find-phase`, whose `found` means that (ADR-7241 §3).
 */
function resolvePhaseDirectory(ctx: ProjectContext, phase: unknown, opts: PhaseResolutionOptions = {}): PhaseResolution {
  requireProjectContext(ctx, 'resolvePhaseDirectory');
  return resolvePhaseRecord(ctx, phase, opts, false);
}

/**
 * The directory projection of the phase resolution record (ADR-7241 §1) under
 * rules 1-4: the directory facts when exactly one directory resolves, else
 * null. An ambiguous, foreign-prefixed or absent phase is null here, so no
 * caller can act on a placeholder directory. The ROADMAP is not read: rule 5
 * belongs to resolvePhase, and an archived directory the current ROADMAP lists
 * still resolves here (#4801, owner ruling 2026-12-17).
 */
function findPhaseInternal(ctx: ProjectContext, phase: unknown, convention?: string | null, context?: PhaseDirectoryContext): PhaseSearchResult | null {
  requireProjectContext(ctx, 'findPhaseInternal');
  const resolution = resolvePhaseDirectory(ctx, phase, { convention, context });
  return resolution.status === 'directory' ? resolution.phase as PhaseSearchResult : null;
}

declare const RESOLVED_PHASE: unique symbol;
/** The folder of a phase and the phase number that the locator resolved for it: what a plan name is read with. */
interface PlanPhase {
  readonly dir: string;
  readonly number: string;
  readonly [RESOLVED_PHASE]: true;
}

/**
 * #7879: the one way to a `PlanPhase`. The number comes from the lookup of `query`, not from the text that a caller
 * typed or stored, so the index, `init` and the run read one plan file by one phase. `dir` is the folder the caller
 * reads the plans from.
 */
function planPhaseAt(ctx: ProjectContext, dir: string, query: string): PlanPhase {
  const found = findPhaseInternal(ctx, query);
  return { dir, number: found?.phase_number ?? normalizePhaseName(query) } as PlanPhase;
}

const textOrNull = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * A ROADMAP with its inline code, comments and fences blanked: code first, so a `<!--` in backticks opens no comment.
 * Where a comment or a fence that nothing closes would hide the rest of the file, the rule that ends each at a heading
 * reads it, so no phase below it is lost.
 */
function declarationText(content: string): string {
  let plain = '';
  let at = 0;
  for (const span of scanInlineCodeSpans(content)) {
    plain += content.slice(at, span.start) + ' '.repeat(span.end - span.start);
    at = span.end;
  }
  const read = roadmapParserModule.blankFencesAndComments(`${plain}${content.slice(at)}\nx`);
  return read.endsWith('x') ? read.slice(0, -2) : roadmapParserModule.blankCodeAndComments(content);
}

const phaseKeysOf = (text: string): ReadonlySet<string> =>
  new Set(phaseIdModule.buildPhaseDeclarationScans('milestone-prefixed').flatMap(({ regex, numGroup }) =>
    [...text.matchAll(regex)].map((found) => phaseIdModule.phaseKeyFromToken(found[numGroup]))));

/** The phase keys of a whole roadmap file, and of its current milestone. */
type DeclaredKeys = { all: ReadonlySet<string>; current: ReadonlySet<string> };

/**
 * The phase keys of the last ROADMAP and STATE.md that were read. Every call reads both files and compares their text,
 * so a write is seen by the next call; only the scan of the same text is not repeated.
 */
let lastDeclared: { base: string; state: string | null; content: string; keys: DeclaredKeys } | null = null;

/**
 * The phase keys that the ROADMAP beside the folder of phase folders that holds `dir` declares. The current milestone
 * is cut by the STATE.md of the same planning folder; an archive has a roadmap file of its own, read whole. Null
 * without a ROADMAP.
 */
function declaredPhaseKeys(dir: string): DeclaredKeys | null {
  const phases = path.dirname(path.resolve(dir));
  const base = path.dirname(phases);
  const name = path.basename(phases);
  const archived = name.endsWith('-phases');
  if (name !== 'phases' && !archived) return null;
  const content = textOrNull(path.join(base, archived ? name.replace(/-phases$/, '-ROADMAP.md') : 'ROADMAP.md'));
  if (content === null) return null;
  const state = archived ? null : textOrNull(path.join(base, 'STATE.md'));
  if (lastDeclared && lastDeclared.base === base && lastDeclared.state === state && lastDeclared.content === content) {
    return lastDeclared.keys;
  }
  const text = declarationText(content);
  const all = phaseKeysOf(text);
  const current = archived ? all : phaseKeysOf(
    roadmapParserModule.extractCurrentMilestoneScoped(text, undefined, null, 'milestone-prefixed', state).value);
  const keys = { all, current };
  lastDeclared = { base, state, content, keys };
  return keys;
}

/**
 * #7879: the phase of a folder for a caller that has no query, when the name alone does not say it. `05-10-tests` is
 * phase 5-10, or phase 5 with the slug "10-tests", and the ROADMAP decides: it declares the longer number, in any
 * milestone because the folder of a finished one stays, and its current milestone declares no shorter one that the
 * name starts with. Null when the folder says no phase inside a milestone, or the name stays
 * ambiguous; a plan name then reads as a name without a phase.
 */
function planPhaseOfDir(dir: string): PlanPhase | null {
  const number = phaseIdModule.stripProjectCodePrefix(phaseIdModule.extractPhaseToken(path.basename(dir)));
  const segments = number.split('-');
  const declared = segments.length < 2 ? null : declaredPhaseKeys(dir);
  if (declared === null) return null;
  const keyOf = (count: number): string => phaseIdModule.phaseKeyFromToken(segments.slice(0, count).join('-'));
  const onlyWhole = declared.all.has(keyOf(segments.length))
    && !segments.slice(1).some((_, i) => declared.current.has(keyOf(i + 1)));
  return onlyWhole ? { dir, number } as PlanPhase : null;
}

/**
 * #3185 (epic #3180 Phase 3, ADR-3180 Decision 1 row "Phase enumeration"):
 * the SINGLE canonical owner of "which phase directories belong to the current
 * milestone". Applies the milestone window AND the sentinel filter, in that
 * order, and returns the surviving directory names.
 *
 * Before this existed the derivation had four independent implementations and
 * only `cmdRoadmapAnalyze` carried both halves; `cmdProgressRender`,
 * `cmdStats` and `cmdPhasesList` each carried neither or one.
 *
 * TWO THINGS THIS GETS RIGHT THAT A HEADING-SIDE FILTER CANNOT:
 *
 * 1. The sentinel test runs against DIRECTORY NAMES and is UNCONDITIONAL.
 *    `getMilestonePhaseFilter` excludes sentinels from its ROADMAP HEADING
 *    set, but when that set is empty it degrades to a literal `() => true`
 *    pass-all predicate and never consults the heading set at all — so its
 *    own sentinel exclusion becomes unreachable exactly when it is needed,
 *    and every directory on disk (backlog included) is reported as a
 *    current-milestone phase. That degrade is the #3167 symptom path.
 *
 * 2. The sentinel predicate is the canonical `isSentinelPhaseId`
 *    (`src/phase-id.cts`, SENTINEL_RANGES [0, 999]), not a local literal.
 *    The rule had five copies and three different regexes before this phase,
 *    and they disagreed about Phase 0.
 *
 * The pass-all degrade is narrowed MINIMALLY: it stays over-inclusive for
 * non-sentinel directories, so a project whose window declares no phases
 * still sees its real phase directories. Only sentinels are refused.
 *
 * `scope` distinguishes a REAL empty from a NON-answer (ADR-3180 Decision 2):
 * an absent `phasesDir` is a real empty (a new project genuinely has no
 * phases) and inherits the window's scope, whereas a `phasesDir` that exists
 * but cannot be read is UNREADABLE.
 *
 * `opts.ws` is tri-state, matching `planningDir`'s own contract: `undefined`
 * (the default — do not pass `ws` at all) resolves the AMBIENT workstream
 * from `GSD_WORKSTREAM`; `null` FORCES the project root regardless of any
 * ambient workstream; a string forces that specific workstream.
 */
function listMilestonePhaseDirs(
  phasesDir: string,
  opts: {
    ctx?: ProjectContext;
    ws?: string | null;
    versionOverride?: string | null;
    phaseIdConvention?: string | null;
    /** #6746 opt-in (`planning inspect`'s snapshot only): see `PhaseDirectoryOptionsMode`. */
    skipEscapedMarkerRoots?: boolean;
  } = {},
): { value: string[]; scope: Scope } {
  // #3597: `ws` must default to `undefined`, NOT `null`. `undefined` means
  // "resolve the ambient workstream" (mirrors planningDir's own contract,
  // src/planning-workspace.cts:124); `null` means "force the project root".
  // Every cwd-bearing caller derives `phasesDir` ambiently (planningPaths(cwd)
  // / planningDir(cwd) with no explicit ws), so defaulting `ws` to `null` here
  // forced the milestone WINDOW to the root ROADMAP while the caller's
  // `phasesDir` stayed workstream-scoped — numerator and denominator drawn
  // from different scoped sets (ADR-3180 §7.6 rule 3 violation). That is what
  // made `--ws <name> progress` read `phase_scope: "unreadable"` and withhold
  // `percent` once `workstream create` migrated the root ROADMAP away.
  const { ctx, ws, versionOverride = null, phaseIdConvention = null, skipEscapedMarkerRoots = false } = opts;
  // The scoping root is the resolved context; an absent one stays the unscoped read, a present non-context fails loud.
  if (ctx !== undefined) requireProjectContext(ctx, 'listMilestonePhaseDirs');

  // Without a context there is nothing to scope AGAINST — the caller asked for an
  // unscoped read, which is a real answer (mirrors extractCurrentMilestoneScoped's
  // row 1). Sentinels are still refused: they are never milestone phases.
  let directoryContext: PhaseDirectoryContext | undefined;
  let inWindow: (dirName: string) => boolean = () => true;
  let scope: Scope = SCOPE.COMPLETE;
  if (ctx) {
    directoryContext = phaseDirectoryOptions(ctx, undefined, undefined, ws, { skipEscapedMarkerRoots });
    const filter = getMilestonePhaseFilter(ctx, versionOverride, phaseIdConvention, ws, directoryContext);
    inWindow = filter;
    scope = filter.scope;
  }

  // An ABSENT phases dir is a real empty, not a failure: a freshly-created
  // project genuinely has no phase directories yet. Distinguishing this from
  // the unreadable case below is the whole point of the scope discriminator.
  if (!fs.existsSync(phasesDir)) return { value: [], scope };

  let names: string[];
  try {
    names = readPhasesDirEntries(phasesDir)
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    // The directory EXISTS but could not be read (EACCES/EIO). An empty list
    // here is a NON-answer and must not be reported as "this milestone has no
    // phases" — that collapse is the defect class this epic removes.
    return { value: [], scope: SCOPE.UNREADABLE };
  }

  const value = names
    .filter((name) => inWindow(name) && !isSentinelPhaseId(name, phaseIdConvention ?? undefined))
    .sort((a, b) => comparePhaseNum(a, b, directoryContext));

  return { value, scope };
}

/**
 * #6746: the one `readdirSync` shared by the milestone/all enumerators
 * (`listMilestonePhaseDirs`, `listMilestoneSymlinkedPhaseDirs` and
 * `listAllPhaseDirs`), so a change to how those three list `phases/` (and the
 * unreadable answer a throw becomes) happens once. Throws as `readdirSync`
 * does; each of those callers turns that into `SCOPE.UNREADABLE`. It is not the
 * only listing of `phases/` in this module: `phaseDirectoryOptions` and
 * `searchPhaseInDir` list it through `readSubdirectories` (core-utils), a
 * separate `readdirSync` that returns `[]` on a throw and never reports
 * unreadable.
 */
function readPhasesDirEntries(phasesDir: string): fs.Dirent[] {
  return fs.readdirSync(phasesDir, { withFileTypes: true }).filter((e) => !coreUtilsModule.isRemovalLeftover(e.name));
}

/**
 * #6746: the SYMLINKED twin of `listMilestonePhaseDirs` — the entries directly
 * under `phasesDir` that are symbolic links, which `listMilestonePhaseDirs`
 * omits because `Dirent.isDirectory()` is false for a link. Same options,
 * window, sort and absent/unreadable answers as that owner, so a consumer can
 * name a phase directory it will not read instead of silently dropping it.
 * Every link whose name matches is reported whatever its target is (directory,
 * file, dangling, looping); the target is never stat'd. Sentinels are refused
 * unless `includeSentinels: true` (the `listAllPhaseDirs` axis, for orphans).
 * The two lists are disjoint.
 */
function listMilestoneSymlinkedPhaseDirs(
  phasesDir: string,
  opts: {
    ctx?: ProjectContext;
    ws?: string | null;
    versionOverride?: string | null;
    phaseIdConvention?: string | null;
    includeSentinels?: boolean;
    /** A directory context the caller already built for this scope; reused instead of building another. */
    directoryContext?: PhaseDirectoryContext;
  } = {},
): { value: string[]; scope: Scope } {
  const { ctx, ws, versionOverride = null, phaseIdConvention = null, includeSentinels = false } = opts;
  if (ctx !== undefined) requireProjectContext(ctx, 'listMilestoneSymlinkedPhaseDirs');

  let directoryContext: PhaseDirectoryContext | undefined;
  let inWindow: (dirName: string) => boolean = () => true;
  let scope: Scope = SCOPE.COMPLETE;
  if (ctx) {
    directoryContext = opts.directoryContext ?? phaseDirectoryOptions(ctx, undefined, undefined, ws);
    const filter = getMilestonePhaseFilter(ctx, versionOverride, phaseIdConvention, ws, directoryContext);
    inWindow = filter;
    scope = filter.scope;
  }

  if (!fs.existsSync(phasesDir)) return { value: [], scope };

  let names: string[];
  try {
    // Decided by the entry's own type only: the link's target is never stat'd,
    // so the answer cannot depend on (or reveal) what lies outside the root.
    names = readPhasesDirEntries(phasesDir)
      .filter((e) => e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return { value: [], scope: SCOPE.UNREADABLE };
  }

  const value = names
    .filter((name) => inWindow(name) && (includeSentinels || !isSentinelPhaseId(name, phaseIdConvention ?? undefined)))
    .sort((a, b) => comparePhaseNum(a, b, directoryContext));

  return { value, scope };
}

/**
 * #3882 (ADR-3473 §8.2, issue #3882): the single owner of "the PHYSICAL set
 * of phase directories on disk, entirely un-windowed" — the OTHER axis
 * `listMilestonePhaseDirs` above deliberately does not offer. That owner
 * refuses sentinels UNCONDITIONALLY (see its own doc comment); it has no way
 * to say "physical set, sentinels included". That is exactly what an
 * archival, lookup-index, or health-sweep caller needs — e.g. a heading ->
 * directory lookup index that must resolve a directory regardless of
 * milestone window (`cmdRoadmapAnalyze`'s `_phaseDirNames`,
 * `cmdInitMilestoneOp`'s `diskPhaseDirs`) — which is why those callers used
 * to hand-roll a `readdirSync` instead of calling either owner.
 *
 * `includeSentinels` is REQUIRED, with no default value. #3882/ADR-3473 §8.2:
 * "a caller that wants sentinels asks for them explicitly" — obtaining
 * sentinel-inclusion by silent omission is exactly the defect class this
 * axis exists to close, so the call site is refused at COMPILE TIME without
 * it, not merely documented against it here.
 *
 * Mirrors `listMilestonePhaseDirs`'s own absent/unreadable handling
 * (ADR-3180 Decision 2): an ABSENT `phasesDir` is a real empty (a project
 * with no phase directories yet), `scope: SCOPE.COMPLETE`; a `phasesDir`
 * that EXISTS but cannot be read is a NON-answer, `scope: SCOPE.UNREADABLE`
 * — a caller must not treat that empty list as "this project has no
 * phases."
 */
function listAllPhaseDirs(
  phasesDir: string,
  opts: { includeSentinels: boolean; phaseIdConvention?: string | null },
): { value: string[]; scope: Scope } {
  const { includeSentinels, phaseIdConvention = null } = opts;

  if (!fs.existsSync(phasesDir)) return { value: [], scope: SCOPE.COMPLETE };

  let names: string[];
  try {
    names = readPhasesDirEntries(phasesDir)
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return { value: [], scope: SCOPE.UNREADABLE };
  }

  const value = names
    .filter((name) => includeSentinels || !isSentinelPhaseId(name, phaseIdConvention ?? undefined))
    .sort((a, b) => comparePhaseNum(a, b));

  return { value, scope: SCOPE.COMPLETE };
}

/**
 * The archived phase directories of ONE scope. An empty `wsOverride` (undefined
 * or null) is the environment's workstream (#5186). The audit walk passes the
 * scope's planning folder as `auditScopeDir`, which then decides the scope, the
 * root included, and lists every version (#7419).
 */
function getArchivedPhaseDirs(ctx: ProjectContext, wsOverride?: string | null, auditScopeDir?: string): ArchivedPhaseDir[] {
  requireProjectContext(ctx, 'getArchivedPhaseDirs');
  const cwd = ctx.projectRoot;
  // #2855: same workstream-scoped resolution as findPhaseInternal above, via
  // the shared listArchiveVersionDirs helper. `phase.list --include-archived`
  // (the primary non-init consumer) must not leak a different workstream's
  // archive either.
  const results: ArchivedPhaseDir[] = [];

  for (const { version, archivePath, layout } of listArchiveVersionDirs(ctx, wsOverride, auditScopeDir)) {
    // #7253 widened the flat grammar for resolution; `phases list` keeps the numeric
    // versions it always listed, and the audit walk takes every one (#7419).
    if (auditScopeDir === undefined && layout === 'flat' && !/^v[\d.]+$/.test(version)) continue;
    const dirs = readSubdirectories(archivePath, true);

    for (const dir of dirs) {
      results.push({
        name: dir,
        milestone: version,
        basePath: toPosixPath(path.relative(cwd, archivePath)),
        fullPath: path.join(archivePath, dir),
      });
    }
  }

  return results;
}

/**
 * #3804 — the CROSS-WORKSTREAM archive enumeration the audit surfaces need.
 * getArchivedPhaseDirs above is deliberately #2855-SCOPED (an ambient
 * workstream must not leak other trees' phases to findPhaseInternal), but
 * audit-uat's charter (#2766: outstanding items do not stop mattering) is
 * cross-workstream: enumerate the planning root plus every workstream's own
 * milestones tree, labeling workstream entries '<ws>/<version>' so
 * acknowledge-by-label stays unambiguous. The result does not depend on the
 * active workstream (#7419): the root is `planningDir(ctx, null)`, which
 * GSD_PROJECT still scopes. No link below that root is followed, wherever it
 * points: each is skipped and named on stderr. `.planning` itself may be a link,
 * as ADR-4908 does for the git-boundary walk, where only that link is a hop.
 * A folder of the walk that exists and cannot be listed goes to `onUnreadable`,
 * which throws unless the caller passes its own.
 */
function getAllArchivedPhaseDirs(
  ctx: ProjectContext,
  onUnreadable: (err: unknown) => void = (err) => { throw err; },
): ArchivedPhaseDir[] {
  requireProjectContext(ctx, 'getAllArchivedPhaseDirs');
  const out: ArchivedPhaseDir[] = [];
  // A caller that records the failure still gets every folder that can be listed.
  const attempt = (step: () => void): void => {
    try {
      step();
    } catch (err) {
      onUnreadable(err);
    }
  };
  // `wsOverride` null is the root here: `planningDir` reads it so, and the two
  // helpers below are given the folder itself.
  const collect = (labelPrefix: string, wsOverride: string | null): void => attempt(() => {
    const scopeDir = planningDir(ctx, wsOverride);
    const milestonesDir = path.join(scopeDir, 'milestones');
    if (!isRealFolder(ctx, milestonesDir)) return;
    // The listings below leave links out; these calls name them.
    reportLinks(ctx, milestonesDir, (name) => FLAT_ARCHIVE_DIR_RE.test(name) || /^ws-/.test(name));
    for (const { archivePath } of listArchiveVersionDirs(ctx, wsOverride, scopeDir)) {
      attempt(() => {
        if (isRealFolder(ctx, archivePath)) reportLinks(ctx, archivePath, () => true);
      });
    }
    for (const archived of getArchivedPhaseDirs(ctx, wsOverride, scopeDir)) {
      // A real `ws-*` folder can still hold a linked `phases/`.
      attempt(() => {
        if (isRealFolder(ctx, path.dirname(archived.fullPath))) out.push({ ...archived, milestone: `${labelPrefix}${archived.milestone}` });
      });
    }
  });
  collect('', null);
  // The folder the workstream archives below are read from (GSD_PROJECT aware).
  attempt(() => {
    const workstreamsDir = path.join(planningDir(ctx, null), 'workstreams');
    if (!isRealFolder(ctx, workstreamsDir)) return;
    const wsEntries = listFolder(workstreamsDir)
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      // planningDir throws on a name such as `a..b`, which no command can select; it must not end the walk for the rest.
      .filter(isPlanningSegment)
      .sort()
      .reverse();
    for (const ws of wsEntries) {
      attempt(() => {
        if (isRealFolder(ctx, path.join(workstreamsDir, ws))) collect(`${ws}/`, ws);
      });
    }
  });
  return out;
}

// One command shares one context, so each path is named once per command.
const reportedPaths = new WeakMap<ProjectContext, Set<string>>();

/**
 * Names on stderr, once per command, a path the audit leaves out because of a
 * link (#7419). A path with nothing there is silent; a dangling link is named.
 */
function warnLeftOut(ctx: ProjectContext, target: string, why: string): void {
  try {
    fs.lstatSync(target);
  } catch {
    return;
  }
  const reported = reportedPaths.get(ctx) ?? new Set<string>();
  reportedPaths.set(ctx, reported);
  if (reported.has(target)) return;
  reported.add(target);
  const reason = fs.existsSync(target) ? why : 'it is a link';
  process.stderr.write(`[gsd-tools] WARNING: not reading ${ioMod.formatDiagnosticToken(target)}: ${reason}\n`);
}

/** The warning for a path that resolves outside the folder it must stay in. */
function warnLinkedOutside(ctx: ProjectContext, target: string): void {
  warnLeftOut(ctx, target, 'it links outside the folder it must stay in');
}

/**
 * The entries of the folder `dir`: none when nothing is there. Any other failure
 * is thrown, a folder that cannot be searched included, so that a folder which
 * cannot be listed is never read as an empty one (#7419).
 */
function listFolder(dir: string): fs.Dirent[] {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    // Without search permission the names are listed and none of them opens.
    fs.accessSync(dir, fs.constants.X_OK);
    return entries;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Names the links among the entries of `dir` that `include` selects, or `dir`
 * itself when it is a dangling link. With `foldersOnly`, for a folder whose
 * files are not read, a link to a file is not named.
 */
function warnLinkedEntries(ctx: ProjectContext, dir: string, include: (name: string) => boolean, foldersOnly = false): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    if (!fs.existsSync(dir)) warnLeftOut(ctx, dir, 'it is a link');
    return;
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || !include(entry.name)) continue;
    const linked = path.join(dir, entry.name);
    if (foldersOnly && fs.existsSync(linked) && fs.statSync(linked).isFile()) continue;
    warnLeftOut(ctx, linked, 'it is a link');
  }
}

/**
 * True for a folder that is not a link. A missing one is false and silent; a
 * link to a folder, or a dangling one, is false and named on stderr (#7419).
 * A folder that cannot be looked at is thrown, as `listFolder` does.
 */
function isRealFolder(ctx: ProjectContext, folder: string): boolean {
  try {
    const stats = fs.lstatSync(folder);
    if (!stats.isSymbolicLink()) return stats.isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  try {
    if (!fs.statSync(folder).isDirectory()) return false;
  } catch {
    /* dangling: named below */
  }
  warnLeftOut(ctx, folder, 'it is a link');
  return false;
}

/** Names the links among the entries of `dir` that `include` selects. */
function reportLinks(ctx: ProjectContext, dir: string, include: (name: string) => boolean): void {
  for (const entry of listFolder(dir)) {
    if (entry.isSymbolicLink() && include(entry.name)) isRealFolder(ctx, path.join(dir, entry.name));
  }
}

/**
 * The audit commands' one entry check (#7419): the active planning scope, the
 * project folder above it and its `phases/`, where they exist, resolve inside
 * `.planning`, which may itself be a link. Otherwise the command ends here:
 * nothing is read, listed or written.
 */
function assertActiveScopeInside(ctx: ProjectContext): void {
  const scope = planningDir(ctx);
  for (const folder of [planningDir(ctx, null), scope, path.join(scope, 'phases')]) {
    if (fs.existsSync(folder) && tryWithinRoot(folder, planningRoot(ctx), PathAcceptance.AbsoluteInsideRoot) === null) {
      ioMod.error(`refusing to audit: ${ioMod.formatDiagnosticToken(folder)} links outside the planning folder`);
    }
  }
}

const { UNFINISHED_REMOVAL_PREFIX } = coreUtilsModule;

/** #7521: the ROADMAP.md copy `phase remove` keeps in `.planning/` while it works. */
const UNFINISHED_REMOVAL_ROADMAP = `${UNFINISHED_REMOVAL_PREFIX}ROADMAP.md`;

/** #7521: the record of the removal that is running, written beside the copy before the first rename. */
const UNFINISHED_REMOVAL_RECORD = `${UNFINISHED_REMOVAL_PREFIX}record.json`;

/** #7521: a text as a message about a removal quotes it: printable, and at most `limit` characters. */
function quotedCapped(text: string, limit: number): string {
  const characters = [...planScanModule.printableName(text)];
  return JSON.stringify(characters.length > limit ? `${characters.slice(0, limit).join('')}...` : characters.join(''));
}

/** #7521: a file or folder name, long enough for any real path. */
const quotedLeftover = (name: string): string => quotedCapped(name, 400);

/** #7521: at most five leftovers of a removal, printable and quoted, then how many are left out. */
function unfinishedRemovalList(names: string[]): string {
  const shown = names.slice(0, 5).map(quotedLeftover).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/** #7521: what a removal was doing, as it wrote it down. The hashes are SHA-256. */
interface RemovalRecord {
  version: 1;
  /** The phase as the command was asked for it, and its title, null when ROADMAP.md has none. */
  phase: string;
  title: string | null;
  /** The folder renames, old and new name, in the order they are made. */
  renames: [string, string][];
  /** ROADMAP.md before, and the text to be written, from just before that write. */
  before: string;
  after?: string;
  /** Set once ROADMAP.md and STATE.md are written. */
  stage?: 'written';
}

const removalHash = (content: Buffer | string): string => crypto.createHash('sha256').update(content).digest('hex');

/** #7521: the most of ROADMAP.md or its copy that is read for the facts about a removal. */
const REMOVAL_ROADMAP_MAX_BYTES = 16 * 1024 * 1024;

/**
 * #7521: the hash of ROADMAP.md or its copy, null when it cannot be read. Only a regular file of at most
 * `REMOVAL_ROADMAP_MAX_BYTES` is read, so a FIFO or a device cannot hold the command. A link is followed
 * only with `followLink`.
 */
function removalFileHash(file: string, followLink = false): string | null {
  try {
    if (!followLink && !fs.lstatSync(file).isFile()) return null;
    const bytes = capabilityLedgerMod.readSmallRegularFileBuffer(file, REMOVAL_ROADMAP_MAX_BYTES);
    return bytes === null ? null : removalHash(bytes);
  } catch {
    return null;
  }
}

/** #7521: the record in `planning`, null unless it is a readable one of this shape. Its paths are only printed. */
function readRemovalRecord(planning: string): RemovalRecord | null {
  const text = (value: unknown): boolean => typeof value === 'string';
  // A folder name is one plain path segment with no control character, no longer than a file system takes.
  const segment = (value: unknown): boolean => typeof value === 'string' && value.length <= 255
    && !/[/\\\p{Cc}]/u.test(value) && !['', '.', '..'].includes(value);
  try {
    const file = path.join(planning, UNFINISHED_REMOVAL_RECORD);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2 ** 20) return null;
    const record = JSON.parse(fs.readFileSync(file, 'utf-8')) as RemovalRecord;
    const valid = record.version === 1 && text(record.phase) && (record.title === null || text(record.title))
      && text(record.before) && (record.after === undefined || text(record.after))
      && (record.stage === undefined || record.stage === 'written')
      && Array.isArray(record.renames)
      && record.renames.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(segment));
    return valid ? record : null;
  } catch {
    return null;
  }
}

/**
 * #7521: the renames of `record` that have been made, newest first: they are made in order, so the last
 * one whose new name is in phases/ and whose old name is not ends them. Null when phases/ cannot be listed.
 */
function renamesMade(planning: string, { renames }: RemovalRecord): [string, string][] | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(planning, 'phases'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  const folders = new Set(names);
  let made = renames.length;
  while (made > 0 && !(folders.has(renames[made - 1][1]) && !folders.has(renames[made - 1][0]))) made -= 1;
  // A folder moved or deleted by hand since is not one to name.
  return renames.slice(0, made).reverse().filter(([, now]) => folders.has(now));
}

const UNTOLD_REWRITE = 'It cannot be told whether that removal rewrote ROADMAP.md';

/** #7521: which text ROADMAP.md holds now, as far as the record of the removal tells. */
function removalRoadmapFact(planning: string, { before, after, stage }: RemovalRecord): string {
  const current = removalFileHash(path.join(planning, 'ROADMAP.md'), true);
  if (current === null) return `${UNTOLD_REWRITE}, because ROADMAP.md cannot be read.`;
  if (current === before) {
    if (stage !== 'written') return 'ROADMAP.md is the text from before that removal.';
    return after === before
      ? 'That removal does not change ROADMAP.md.'
      : `${UNTOLD_REWRITE}: its record says it was written, and it is the text from before.`;
  }
  return current === after
    ? 'ROADMAP.md is the text that removal wrote.'
    : 'ROADMAP.md is neither the text from before that removal nor the text it wrote.';
}

/** #7521: what the ROADMAP.md copy of a removal holds, as far as the record tells. */
function removalCopyFact(planning: string, record: RemovalRecord | null): string {
  if (record === null) return 'is the copy that removal made of ROADMAP.md.';
  const held = removalFileHash(path.join(planning, UNFINISHED_REMOVAL_ROADMAP));
  if (held === null) return 'is the copy that removal made of ROADMAP.md, and it cannot be read.';
  return held === record.before ? 'holds the ROADMAP.md from before.' : 'is a changed copy of ROADMAP.md.';
}

/**
 * #7521: what is known about an unfinished removal, for the leftovers `names` found in and below
 * `planning`, and the one thing to do about it. It gives no recipe per state: a step that is right in
 * one state loses something in another. A set-aside folder is not walked.
 */
function unfinishedRemovalAdvice(planning: string, names: string[]): string {
  const record = readRemovalRecord(planning);
  const facts: string[] = [];
  if (record === null) {
    facts.push(`${UNTOLD_REWRITE}, because its record cannot be read.`);
  } else {
    const title = record.title === null ? '' : ` ${quotedCapped(record.title, 60)}`;
    facts.push(`The unfinished removal was of phase ${quotedCapped(record.phase, 60)}${title}.`, removalRoadmapFact(planning, record));
    const made = renamesMade(planning, record);
    if (made !== null) {
      const listed = made.slice(0, 5).map(([old, now]) => `${quotedLeftover(now)} (was ${quotedLeftover(old)})`).join(', ');
      const more = made.length > 5 ? ` and ${made.length - 5} more` : '';
      facts.push(made.length === 0 ? 'No folder carries a new number.' : `Folders that carry new numbers now, as now (was old): ${listed}${more}.`);
    }
  }
  const copy = names.find((name) => path.posix.basename(name) === UNFINISHED_REMOVAL_ROADMAP);
  if (copy !== undefined) facts.push(`${quotedLeftover(copy)} ${removalCopyFact(planning, record)}`);
  // Temporary files and the link an undo makes start with the names of the two files.
  const asides = names.filter((name) => ![UNFINISHED_REMOVAL_ROADMAP, UNFINISHED_REMOVAL_RECORD]
    .some((file) => path.posix.basename(name).startsWith(file)));
  if (asides.length === 1) {
    facts.push(`The set-aside folder is ${quotedLeftover(asides[0])}; it may hold the only copy of that phase's files.`);
  } else if (asides.length > 1) {
    facts.push(`The set-aside folders are ${unfinishedRemovalList(asides)}; they may hold the only copies of removed phases' files.`);
  }
  for (const name of asides.slice(0, 5)) {
    const parent = path.posix.basename(path.posix.dirname(name)) === 'phases' ? 'phases' : '';
    const entry = fs.lstatSync(path.join(planning, parent, path.posix.basename(name)), { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) facts.push(`${quotedLeftover(name)} is a link.`);
  }
  // The planning folder of this removal, relative to the project as the names are: a workstream has its own.
  const parent = path.posix.dirname(names[0]);
  const folder = planning.split(path.sep).join('/').endsWith(`/${parent}`) ? parent : path.posix.dirname(parent);
  return [
    ...facts,
    'Do not run `phase remove` again yet: a number may name another phase now.',
    'Compare the folders in phases/ and the count in STATE.md with ROADMAP.md and make them agree.',
    // Also where no set-aside folder was found: phases/ may be one that cannot be listed.
    'Look into any set-aside folder and move out what you need before you delete it.',
    // Names only the leftovers: the facts above quote live phase folders too.
    `Then delete the \`${UNFINISHED_REMOVAL_PREFIX}\` entries in ${quotedLeftover(`${folder}/`)} and ${quotedLeftover(`${folder}/phases/`)}, and nothing else.`,
  ].join(' ');
}

export = {
  UNFINISHED_REMOVAL_PREFIX,
  UNFINISHED_REMOVAL_ROADMAP,
  UNFINISHED_REMOVAL_RECORD,
  unfinishedRemovalList,
  removalHash,
  removalRecordBytes: (record: RemovalRecord): Buffer => Buffer.from(JSON.stringify(record)),
  unfinishedRemovalAdvice,
  createPhaseDirectories,
  PhaseFolderRefusal,
  refuseUnsafePhaseFolder,
  phaseDirectoryOptions,
  phaseDirectoryContextForRoot,
  customPhaseNamingUsage,
  searchPhaseInDir,
  resolvePhaseDirectoryLookup,
  matchPhaseDirsForLookup,
  lookupPhaseInDir,
  lookupPhasesInMilestone,
  labelPhaseTargets,
  selectPhaseTarget,
  assertActiveScopeInside,
  warnLeftOut,
  warnLinkedOutside,
  warnLinkedEntries,
  listFolder,
  resolvePhase,
  resolvePhaseDirectory,
  findPhaseInternal,
  planPhaseAt,
  planPhaseOfDir,
  getArchivedPhaseDirs,
  getAllArchivedPhaseDirs,
  listMilestonePhaseDirs,
  listMilestoneSymlinkedPhaseDirs,
  listAllPhaseDirs,
};
