"use strict";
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ioMod = require("./io.cjs");
const { error, ERROR_REASON } = ioMod;
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const pattern_cjs_1 = require("./pattern.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseIdModule = require("./phase-id.cjs");
const { BRACKET_DIR_PREFIX_SRC, CUSTOM_PHASE_ID_FILE, comparePhaseNum, customPhaseDirectoryParts, customPhaseQuery, foldBracketId, isForeignPrefixedPhaseQuery, isSentinelPhaseId, matchPhaseDirs, normalizePhaseName, parsePhaseId, phaseDirectoryContext, phaseKeyFromDir, phaseNumberForMatch, PHASE_NUMBER_TOKEN_SOURCE, } = phaseIdModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const coreUtilsModule = require("./core-utils.cjs");
const { readSubdirectories, getPhaseFileStats, extractCanonicalPlanId, toPosixPath } = coreUtilsModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module (#7392)
const planScanModule = require("./plan-scan.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningWorkspace = require("./planning-workspace.cjs");
const { planningDir, planningRoot, isPlanningSegment, resolvePhaseIdConvention } = planningWorkspace;
// Naming readers and writers share the loader's scoped-key precedence and defaults.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const configLoaderModule = require("./config-loader.cjs");
const { CONFIG_DEFAULTS, _deepMergeConfig, _getConfigValue, loadConfig } = configLoaderModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const frontmatterModule = require("./frontmatter.cjs");
const { extractFrontmatter } = frontmatterModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planDependencyGraphModule = require("./plan-dependency-graph.cjs");
const { computeHaltPropagation, buildSummaryFileIndex, isSummaryFileHalted } = planDependencyGraphModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const roadmapParserModule = require("./roadmap-parser.cjs");
const { getMilestoneInfo, getMilestonePhaseFilter, getRoadmapPhaseInternal, sameMilestoneVersion } = roadmapParserModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseIdDisplayModule = require("./phase-id-display.cjs");
const { milestoneToken, phaseToken } = phaseIdDisplayModule;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningScopeMod = require("./planning-scope.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6746: security.cts is a leaf module; the CJS build keeps this require.
const securityMod = require("./security.cjs");
const { tryWithinRoot, sanitizeLabel, PathAcceptance } = securityMod;
const { SCOPE } = planningScopeMod;
// #4304: result shaping must distinguish a canonical bracket directory from a
// legacy directory that matchPhaseDirs deliberately still admits during a
// bracket migration. Derive that distinction from the exported owner grammar.
const BRACKET_DIRECTORY_PREFIX_RE = new RegExp(`^${BRACKET_DIR_PREFIX_SRC}`);
/**
 * #2830: parse a plan file's `depends_on` frontmatter. Returns [] — never
 * throws — on a missing/unreadable/malformed plan or absent field, matching
 * this primitive's existing fail-safe posture (a plan directory this
 * primitive can otherwise read must never throw here).
 */
function parsePlanDependsOn(phaseDir, planFile) {
    try {
        const planPath = node_path_1.default.join(phaseDir, planFile);
        const content = node_fs_1.default.readFileSync(planPath, 'utf-8');
        const fm = extractFrontmatter(content, planPath);
        const fmDeps = fm['depends_on'];
        if (Array.isArray(fmDeps))
            return fmDeps.map(String);
        if (typeof fmDeps === 'string' && fmDeps.trim() !== '')
            return [fmDeps];
        return [];
    }
    catch {
        return [];
    }
}
/**
 * Resolve the convention and active bracket identity once for every current-
 * checkout phase-directory lookup. A caller-provided convention takes priority
 * over config resolution. Legacy callers receive the exact historical
 * normalization and no context. A partially configured bracket repo degrades
 * to the ambiguity-safe unqualified matcher rather than inventing an identity.
 */
function resolvePhaseDirectoryLookup(ctx, phase, conventionOverride, directoryContext) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolvePhaseDirectoryLookup');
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
    let bracketContext;
    try {
        const config = loadConfig(ctx);
        const project = typeof config['project_code'] === 'string' ? config['project_code'].trim() : '';
        const version = getMilestoneInfo(ctx).value?.version ?? '';
        const milestone = milestoneToken(version);
        if (project && milestone !== null)
            bracketContext = { project, milestone };
    }
    catch {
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
function matchPhaseDirsForLookup(dirs, lookup, bracketContextOverride, directoryContext) {
    const bracketContext = bracketContextOverride === undefined
        ? lookup.bracketContext
        : bracketContextOverride;
    const primary = matchPhaseDirs(dirs, lookup.normalized, lookup.convention, bracketContext, directoryContext);
    if (primary.matches.length > 0 || lookup.legacyNormalized === undefined)
        return primary;
    return matchPhaseDirs(dirs, lookup.legacyNormalized, lookup.convention, bracketContext, directoryContext);
}
/**
 * Find the directories for one phase in `phasesDir`, and nowhere else.
 * `candidates` says which listed names may answer and in what order (default:
 * directories as listed). The caller decides what several matches or an
 * unreadable directory (`readError`) mean.
 * Names passed as an array are matched as given, without listing `phasesDir`.
 */
function lookupPhaseInDir(phasesDir, query, opts = {}) {
    const { directoryContext, candidates: chosen } = opts;
    let readError = null;
    let candidates;
    if (Array.isArray(chosen)) {
        candidates = chosen;
    }
    else {
        let entries = [];
        try {
            entries = node_fs_1.default.readdirSync(phasesDir, { withFileTypes: true });
        }
        catch (err) {
            readError = err;
        }
        candidates = chosen
            ? chosen(entries)
            : entries.filter((e) => e.isDirectory()).map((e) => e.name);
    }
    let matches = [];
    if (query !== null) {
        matches = 'key' in query
            ? candidates.filter((name) => phaseKeyFromDir(name, query.convention, directoryContext) === query.key)
            : matchPhaseDirsForLookup(candidates, query, undefined, directoryContext).matches;
    }
    return { matches, candidates, readError };
}
/**
 * The first directory for a phase: the current-milestone window, then the whole
 * of `phasesDir`. Null when neither names it or the listing is incomplete.
 */
function lookupPhaseInMilestone(ctx, phasesDir, lookup, opts = {}) {
    const { directoryContext, phaseIdConvention } = opts;
    const windowed = listMilestonePhaseDirs(phasesDir, { ctx, phaseIdConvention });
    const candidateDirs = windowed.scope === SCOPE.COMPLETE ? windowed.value : [];
    const { matches } = matchPhaseDirsForLookup(candidateDirs, lookup, undefined, directoryContext);
    if (matches.length > 0)
        return matches[0];
    const unscoped = listMilestonePhaseDirs(phasesDir);
    if (unscoped.scope !== SCOPE.COMPLETE)
        return null;
    const retry = matchPhaseDirsForLookup(unscoped.value, lookup, undefined, directoryContext);
    return retry.matches.length > 0 ? retry.matches[0] : null;
}
/** The number a phase folder starts with; a folder without one goes by its own name. */
function auditPhaseNumber(dir) {
    const match = dir.match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})`, 'i'));
    return match ? match[1] : dir;
}
/**
 * Gives each audit target the `phase` the audit prints and `selectPhaseTarget`
 * accepts back: the number, or the folder name when another target of the same
 * milestone (or of the active scope) has that number (#7419).
 */
function labelPhaseTargets(targets) {
    const keyOf = (target) => JSON.stringify([target.milestone ?? null, auditPhaseNumber(target.dir)]);
    const count = new Map();
    for (const target of targets)
        count.set(keyOf(target), (count.get(keyOf(target)) ?? 0) + 1);
    return targets.map((target) => ({
        ...target,
        phase: count.get(keyOf(target)) > 1 ? target.dir : auditPhaseNumber(target.dir),
    }));
}
/**
 * The targets `phase` names in the given archived milestone, or outside any when
 * `archivedMilestone` is empty: the folder of that name, else every folder with
 * that number. More than one means the number does not say which (#7419).
 * Both values are compared as the audit prints them (`sanitizeLabel`).
 */
function selectPhaseTarget(targets, phase, archivedMilestone) {
    const inScope = targets.filter((target) => archivedMilestone ? sanitizeLabel(target.milestone) === archivedMilestone : target.milestone === undefined);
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
function compareArchiveVersionDesc(aName, bName) {
    // The numeric part alone; a suffixed version (`v1.0-rc1`) sorts with the version it suffixes.
    const aParts = (aName.match(/^v([\d.]+)/)?.[1] ?? '').split('.').map(Number);
    const bParts = (bName.match(/^v([\d.]+)/)?.[1] ?? '').split('.').map(Number);
    const len = Math.max(aParts.length, bParts.length);
    for (let i = 0; i < len; i++) {
        const a = aParts[i] ?? 0;
        const b = bParts[i] ?? 0;
        if (a !== b)
            return b - a; // descending: newest (numerically largest) first
    }
    return 0;
}
const FLAT_ARCHIVE_DIR_RE = /^v\d.*-phases$/;
function listArchiveVersionDirs(ctx, wsOverride, scopeDir) {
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
    const milestonesDir = node_path_1.default.join(scopeDir ?? planningDir(ctx, wsOverride ?? undefined), 'milestones');
    const out = [];
    const seen = new Set();
    const pushVersion = (version, archivePath, layout) => {
        const rel = toPosixPath(node_path_1.default.relative(cwd, archivePath));
        if (seen.has(rel))
            return;
        seen.add(rel);
        out.push({ version, archivePath, layout });
    };
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(milestonesDir, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const flat = entries
        .filter(e => e.isDirectory() && FLAT_ARCHIVE_DIR_RE.test(e.name))
        .map(e => e.name)
        .sort(compareArchiveVersionDesc);
    for (const archiveName of flat) {
        pushVersion(archiveName.slice(0, -'-phases'.length), node_path_1.default.join(milestonesDir, archiveName), 'flat');
    }
    const wsDirs = entries
        .filter(e => e.isDirectory() && /^ws-/.test(e.name))
        .map(e => e.name)
        .sort()
        .reverse();
    for (const wsName of wsDirs) {
        pushVersion(wsName, node_path_1.default.join(milestonesDir, wsName, 'phases'), 'workstream');
    }
    return out;
}
/** Effective naming is a silent projection; roadmap and marker reads are bounded. */
function phaseDirectoryOptions(ctx, config, roadmap, ws, mode = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'phaseDirectoryOptions');
    // These two flat keys have no legacy aliases and are not inherited from
    // global defaults by loadConfig. Mirror only its file-selection branches,
    // reusing its merge, value and default owners without warnings or write-back.
    // Replace this projection if the loader gains a quiet option; parity tests
    // guard workstream, project, corrupt-file and global-default precedence.
    let naming = config;
    let configError;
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
    if (configError)
        context.configError = configError;
    if (context.phaseNaming !== 'custom')
        return context;
    // Load directory-owned IDs once for this scope, including archive fallback.
    // Old directories retain known heading hints. Mutations accept a unique
    // owner and refuse ambiguous candidates before any deletion or rename.
    context.directoryIdsByRoot = Object.create(null);
    const unmarkedDirectories = [];
    context.unmarkedDirectories = unmarkedDirectories;
    const scopePlanningDir = planningDir(ctx, ws);
    const roots = [node_path_1.default.join(scopePlanningDir, 'phases'), ...listArchiveVersionDirs(ctx, ws).map(entry => entry.archivePath)];
    for (const root of roots) {
        const ids = Object.create(null);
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
            let identityFd;
            try {
                const markerPath = node_path_1.default.join(root, dir, CUSTOM_PHASE_ID_FILE);
                const marker = node_fs_1.default.lstatSync(markerPath);
                if (!marker.isFile() || marker.size > 1024)
                    continue;
                // Nonblocking/no-follow open also bounds a replacement between lstat and
                // open; fstat validates the actual descriptor before reading at most 1 KiB.
                // Windows may omit these flags: lstat/fstat still require a regular file,
                // but the open is not atomically no-follow there. Adopt Windows no-follow
                // flags here if Node exposes them; no caller should weaken these checks.
                identityFd = node_fs_1.default.openSync(markerPath, node_fs_1.default.constants.O_RDONLY | node_fs_1.default.constants.O_NONBLOCK | node_fs_1.default.constants.O_NOFOLLOW | (node_fs_1.default.constants.O_NOCTTY ?? 0));
                const opened = node_fs_1.default.fstatSync(identityFd);
                if (!opened.isFile() || opened.size > 1024)
                    continue;
                const buffer = Buffer.alloc(opened.size);
                const count = node_fs_1.default.readSync(identityFd, buffer, 0, buffer.length, 0);
                const id = buffer.toString('utf8', 0, count).trim();
                if (id) {
                    phaseIdModule.phaseDirectoryName(id, '');
                    ids[dir] = id;
                }
            }
            catch { /* An absent or unusable marker supplies no ownership proof. */ }
            finally {
                if (identityFd !== undefined)
                    node_fs_1.default.closeSync(identityFd);
            }
        }
        unmarkedDirectories.push(...directories.filter(dir => ids[dir] === undefined));
    }
    // Basenames can repeat across milestones with different ID/slug boundaries.
    // Identity hints span the scope; authoritative records belong to one pool.
    context.directoryIds = context.directoryIdsByRoot[roots[0]];
    context.knownIds = [...new Set(Object.values(context.directoryIdsByRoot).flatMap(ids => Object.values(ids)))];
    if (roadmap !== undefined)
        return context;
    let fd;
    try {
        fd = node_fs_1.default.openSync(node_path_1.default.join(planningDir(ctx, ws), 'ROADMAP.md'), 'r');
        const buffer = Buffer.alloc(Math.min(node_fs_1.default.fstatSync(fd).size, 1024 * 1024));
        const count = node_fs_1.default.readSync(fd, buffer, 0, buffer.length, 0);
        return { ...context, roadmap: buffer.toString('utf8', 0, count) };
    }
    catch {
        return context;
    }
    finally {
        if (fd !== undefined)
            node_fs_1.default.closeSync(fd);
    }
}
const directoryPoolContexts = new WeakMap();
/** Select records for this physical pool, reusing its context across queries. */
function phaseDirectoryContextForRoot(context, root) {
    const ids = context.directoryIdsByRoot?.[root];
    if (!ids || ids === context.directoryIds)
        return context;
    let pools = directoryPoolContexts.get(context);
    if (!pools) {
        pools = new Map();
        directoryPoolContexts.set(context, pools);
    }
    let selected = pools.get(root);
    if (!selected) {
        selected = { ...context, directoryIds: ids };
        pools.set(root, selected);
    }
    return selected;
}
/** Usage guidance for every custom-ID writer, using the resolved naming policy. */
function customPhaseNamingUsage(ctx, context) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'customPhaseNamingUsage');
    if (context.phaseNaming === 'custom')
        return null;
    if (context.configError)
        return `Cannot read phase naming from ${context.configError.path}: ${context.configError.message}. Repair the project config before using a custom ID`;
    let message = 'phase_naming is not custom for this project; configure phase_naming as "custom" before using a custom ID';
    try {
        const defaultsPath = configLoaderModule.globalDefaultsPath();
        const defaults = JSON.parse(node_fs_1.default.readFileSync(defaultsPath, 'utf8'));
        if (typeof defaults.phase_naming === 'string' && defaults.phase_naming.toLowerCase() === 'custom' && node_fs_1.default.existsSync(planningWorkspace.projectConfigPath(ctx))) {
            message += `; project config shadows phase_naming from ${defaultsPath}`;
        }
    }
    catch { /* Missing/unusable defaults do not change effective naming. */ }
    return message;
}
/** Preflight the complete write set, then create directories and identity records. */
function createPhaseDirectories(ctx, entries, context, gitkeep = true) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'createPhaseDirectories');
    const phasesRoot = node_path_1.default.resolve(planningDir(ctx), 'phases');
    let prepared;
    try {
        const recorded = entries.filter(entry => entry.recordIdentity ?? context.phaseNaming === 'custom');
        if (recorded.length > 0)
            phaseIdModule.validateCustomPhaseIds(recorded.map(entry => entry.id), context);
        const pendingPaths = new Set();
        prepared = entries.map(entry => {
            // Validate the raw ID before legacy scaffold normalization can discard it.
            phaseIdModule.phaseDirectoryName(entry.id, '', context.projectCode);
            const dirName = phaseIdModule.phaseDirectoryName(entry.directoryId ?? entry.id, entry.slug, context.projectCode);
            const dirPath = node_path_1.default.resolve(phasesRoot, dirName);
            if (node_path_1.default.dirname(dirPath) !== phasesRoot)
                error('Phase directory escapes the phases directory', ERROR_REASON.USAGE);
            const recordIdentity = entry.recordIdentity ?? context.phaseNaming === 'custom';
            // An occupied target is a collision only where a custom writer would
            // record an identity into it. Numeric writers keep the idempotent
            // ensure-directory they always had.
            if (recordIdentity && (pendingPaths.has(dirPath) || node_fs_1.default.lstatSync(dirPath, { throwIfNoEntry: false }) !== undefined)) {
                throw new phaseIdModule.PhaseDirectoryNameError(`Phase directory ${dirName} already exists or is claimed by another pending entry; choose a distinct ID or title`, 'collision');
            }
            pendingPaths.add(dirPath);
            return { ...entry, dirName, dirPath, recordIdentity };
        });
    }
    catch (cause) {
        if (cause instanceof phaseIdModule.PhaseDirectoryNameError) {
            error(cause.message, cause.kind === 'collision' ? ERROR_REASON.PHASE_ID_COLLISION : ERROR_REASON.USAGE);
        }
        throw cause;
    }
    for (const entry of prepared) {
        (0, shell_command_projection_cjs_1.platformEnsureDir)(entry.dirPath);
        if (gitkeep)
            (0, shell_command_projection_cjs_1.platformWriteSync)(node_path_1.default.join(entry.dirPath, '.gitkeep'), '');
        if (entry.recordIdentity)
            (0, shell_command_projection_cjs_1.platformWriteSync)(node_path_1.default.join(entry.dirPath, CUSTOM_PHASE_ID_FILE), entry.id);
    }
    return prepared;
}
function searchPhaseInDir(baseDir, relBase, normalized, convention, bracketContext, legacyNormalized, context = phaseDirectoryContext({})) {
    context = phaseDirectoryContextForRoot(context, baseDir);
    try {
        const dirs = readSubdirectories(baseDir, true);
        // #2528: canonical two-pass selection (exact token match, then the
        // bare-integer leading-digit-run fallback) shared with the find-phase and
        // phase-plan-index scans — see phase-id.cts::matchPhaseDirs.
        // #4801: the convention is threaded (optional) so bracket-convention
        // consumers get exact token matching here too.
        const { matches, usedBareFallback } = matchPhaseDirsForLookup(dirs, {
            normalized,
            legacyNormalized,
            convention: convention === 'bracket' ? 'bracket' : undefined,
            bracketContext: bracketContext ?? undefined,
        }, bracketContext, context);
        if (matches.length === 0)
            return null;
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
        let afterToken;
        if (isBracketDirectory) {
            const id = parsePhaseId(match);
            const idToken = `${id.phase}${id.subphase ? `.${id.subphase}` : ''}`;
            const bracketPrefix = `${id.project}.${id.milestone}-${idToken}`;
            afterToken = match.slice(bracketPrefix.length).replace(/^-/, '');
        }
        else {
            // Exact pre-#4304 legacy shaping, including project-prefixed and bare
            // fallback matches. Bracket mode changes selection, not these bytes.
            afterToken = match.slice(phaseToken ? phaseToken.length : 0).replace(/^-/, '');
        }
        const phaseName = parts?.slug || afterToken || null;
        const phaseDir = node_path_1.default.join(baseDir, match);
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
        const { completionSummaries: countableSummaries, incompletePlans } = planScanModule.planCompletion(phaseDir, plans, summaries);
        // #2830: reverse lookup from a completed plan's id (exact or canonical) to
        // its actual summary filename. Shared builder (also used by phase.cts's
        // cmdPhasePlanIndex) so the two can never disagree about which summary
        // belongs to which plan.
        const summaryFileByPlanId = buildSummaryFileIndex(summaries, extractCanonicalPlanId);
        // #2830: this primitive previously never parsed depends_on at all — see
        // src/plan-dependency-graph.cts's file header. Build the same
        // PlanHaltNode[] shape phase.cts's cmdPhasePlanIndex builds (id resolution
        // mirrors its planMap/canonicalToId pattern) and hand it to the ONE
        // shared halt-propagation traversal so this reader and the wave-grouping
        // reader can never diverge on the halt rule again.
        const planIds = plans.map(p => p.replace('-PLAN.md', '').replace('PLAN.md', ''));
        const planIdByLower = new Map(planIds.map(id => [id.toLowerCase(), id]));
        const canonicalToPlanId = new Map(plans.map((p, i) => [extractCanonicalPlanId(p).toLowerCase(), planIds[i]]));
        // #4628: raw depends_on per plan, so readiness can fail closed on a
        // DROPPED edge (a dep token that resolves to nothing carries no evidence)
        // instead of the resolution silently shrinking the dependency list.
        const rawDeps = plans.map((p) => parsePlanDependsOn(phaseDir, p));
        // #4628: completion evidence excludes status:blocked summaries (#3345) —
        // a failure record is not completion, matching cmdPhasePlanIndex's count.
        const completionEvidence = buildSummaryFileIndex(countableSummaries, extractCanonicalPlanId);
        const haltNodes = plans.map((p, i) => {
            const planId = planIds[i];
            const canonical = extractCanonicalPlanId(p);
            const summaryFile = summaryFileByPlanId.get(planId) ?? summaryFileByPlanId.get(canonical);
            const halted = summaryFile !== undefined && isSummaryFileHalted(node_path_1.default.join(phaseDir, summaryFile));
            const resolvedDependsOn = rawDeps[i]
                .map((dep) => {
                const lower = dep.toLowerCase();
                return planIdByLower.get(lower) ?? canonicalToPlanId.get(lower) ?? null;
            })
                .filter((id) => id !== null);
            return { id: planId, resolvedDependsOn, halted };
        });
        const { blockedBy } = computeHaltPropagation(haltNodes);
        const haltedPlans = plans.filter((_, i) => haltNodes[i].halted);
        const incompletePlanSet = new Set(incompletePlans);
        const blockedByFiles = {};
        const runnablePlans = [];
        const readyPlans = [];
        for (let i = 0; i < plans.length; i++) {
            const p = plans[i];
            if (!incompletePlanSet.has(p))
                continue;
            const causes = blockedBy.get(planIds[i]) ?? [];
            if (causes.length > 0) {
                blockedByFiles[p] = causes;
                continue;
            }
            runnablePlans.push(p);
            // #4628: DAG-ready on top of runnable — every dependency must have
            // completion evidence (a matching, non-blocked SUMMARY) and no dropped
            // edge: both readers of this contract fail closed identically.
            const depsComplete = rawDeps[i].length === haltNodes[i].resolvedDependsOn.length &&
                haltNodes[i].resolvedDependsOn.every((dep) => completionEvidence.has(dep));
            if (depsComplete)
                readyPlans.push(p);
        }
        return {
            found: true,
            directory: toPosixPath(node_path_1.default.join(relBase, match)),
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
    }
    catch {
        return null;
    }
}
/**
 * #2056/#2104 (moved from init.cts roadmapPhaseMatchesExactPrefix, #7252): a
 * foreign-prefixed reference keeps a ROADMAP entry only when its heading names
 * that exact reference.
 */
function roadmapSectionNamesPhase(section, phase) {
    // phase-id-owner: deliberately unmigrated (#4984 revert) — moved verbatim from init.cts (#7252).
    return new RegExp(`^#{2,4}\\s*Phase\\s+${(0, pattern_cjs_1.escapeRegex)(phase)}(?:\\b|\\s|:)`, 'i').test(section);
}
function guardedRoadmapPhase(ctx, phase, ref, foreign) {
    const entry = getRoadmapPhaseInternal(ctx, phase);
    if (!entry || !entry.found)
        return null;
    if (foreign && !roadmapSectionNamesPhase(typeof entry.section === 'string' ? entry.section : '', ref))
        return null;
    return entry;
}
function notYetCreatedPhase(entry) {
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
function resolvePhaseRecord(ctx, phase, opts, readRoadmap) {
    const empty = {
        status: 'absent', phase: null, location: null, archive: null, roadmap: null,
        foreignPrefix: false, displayName: null, diskName: null, slug: null, candidates: [],
        normalized: '', searched: [],
    };
    const ref = typeof phase === 'string' ? phase : String(phase);
    if (!phase)
        return empty;
    const cwd = ctx.projectRoot;
    // Existing callers may omit context; multi-phase readers supply one reusable context.
    const context = opts.context ?? phaseDirectoryOptions(ctx);
    const foreign = isForeignPrefixedPhaseQuery(ref, context.projectCode);
    // Rule 3 (#2056): a foreign-prefixed reference keeps only a match naming it exactly.
    const passesPrefixGuard = (result) => !foreign || String(result.phase_number).toUpperCase() === ref.toUpperCase();
    const phasesDir = node_path_1.default.join(planningDir(ctx), 'phases');
    const { normalized, legacyNormalized, convention: lookupConvention, bracketContext } = resolvePhaseDirectoryLookup(ctx, phase, opts.convention, context);
    const relPhasesDir = toPosixPath(node_path_1.default.relative(cwd, phasesDir));
    // Rule 6: a named milestone is an exact scope. The active directory and the current ROADMAP belong to it only when it
    // is the current milestone (an unresolvable current milestone matches none), and the only archive that does is its own
    // `v<version>-phases`: a workstream archive carries no version, so it matches no named milestone.
    const milestone = opts.milestone ?? null;
    const inScope = (version) => milestone === null || (version != null && sameMilestoneVersion(version, milestone));
    const activeInScope = milestone === null || inScope(getMilestoneInfo(ctx).value?.version);
    const archivesInScope = () => listArchiveVersionDirs(ctx)
        .filter(({ version, layout }) => milestone === null || (layout === 'flat' && inScope(version)));
    let selected = null;
    let candidates = [];
    let location = null;
    let archive = null;
    let foreignRejected = false;
    // #4801: convention threaded through to the matcher (see searchPhaseInDir).
    const active = activeInScope
        ? searchPhaseInDir(phasesDir, relPhasesDir, normalized, lookupConvention, bracketContext, legacyNormalized, context)
        : null;
    if (active && !passesPrefixGuard(active)) {
        foreignRejected = true;
    }
    else if (active) {
        // Rule 1: an active match wins; more than one active directory is refused (#2237).
        location = 'active';
        if (active.ambiguous_matches)
            candidates = [...active.ambiguous_matches];
        else
            selected = active;
    }
    else {
        // Rules 2 and 4: every archive of the current scope (#2855: flat vX.Y-phases
        // and ws-*/phases, shared with getArchivedPhaseDirs via listArchiveVersionDirs)
        // is searched, and the set is resolved together; newest never wins.
        const hits = [];
        for (const { version, archivePath } of archivesInScope()) {
            const relBase = toPosixPath(node_path_1.default.relative(cwd, archivePath));
            const result = searchPhaseInDir(archivePath, relBase, normalized, lookupConvention, null, legacyNormalized, context);
            if (result)
                hits.push({ version, relBase, result });
        }
        const kept = hits.filter((hit) => passesPrefixGuard(hit.result));
        if (hits.length > 0 && kept.length === 0)
            foreignRejected = true;
        const archiveCandidates = kept.flatMap(({ relBase, result }) => (result.ambiguous_matches
            ? result.ambiguous_matches.map((match) => toPosixPath(node_path_1.default.join(relBase, match)))
            : [result.directory]));
        if (archiveCandidates.length === 1) {
            selected = kept[0].result;
            selected.archived = kept[0].version;
            archive = kept[0].version;
            location = 'archived';
        }
        else if (archiveCandidates.length > 1) {
            candidates = archiveCandidates;
            location = 'archived';
        }
    }
    // Rule 5 (resolvePhase only, owner ruling 2026-12-17): the ROADMAP fallback.
    // findPhaseInternal resolves under rules 1-4, so an archived directory the
    // current ROADMAP lists still resolves for its callers (#4801).
    const roadmap = readRoadmap && activeInScope ? guardedRoadmapPhase(ctx, phase, ref, foreign) : null;
    let status;
    let record = null;
    if (location === 'active' || (location === 'archived' && !roadmap)) {
        status = selected ? 'directory' : 'ambiguous';
        record = selected;
    }
    else if (roadmap) {
        status = 'roadmap_only';
        record = notYetCreatedPhase(roadmap);
    }
    else {
        status = foreignRejected ? 'foreign_prefix' : 'absent';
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
            ...(activeInScope && node_fs_1.default.existsSync(phasesDir) ? [relPhasesDir] : []),
            ...archivesInScope()
                .filter(({ archivePath }) => node_fs_1.default.existsSync(archivePath))
                .map(({ archivePath }) => toPosixPath(node_path_1.default.relative(cwd, archivePath)))
                .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
        ],
    };
}
/** ADR-7241 §1: resolve one phase reference to its phase resolution record (rules 1-6). */
function resolvePhase(ctx, phase, opts = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolvePhase');
    return resolvePhaseRecord(ctx, phase, opts, true);
}
/**
 * ADR-7241 §2: the same record without rule 5. The ROADMAP is not read, so `status` is never 'roadmap_only' and a
 * directory is named whenever exactly one exists. This is what a caller asking "does a directory exist" needs:
 * findPhaseInternal, and `find-phase`, whose `found` means that (ADR-7241 §3).
 */
function resolvePhaseDirectory(ctx, phase, opts = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolvePhaseDirectory');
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
function findPhaseInternal(ctx, phase, convention, context) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'findPhaseInternal');
    const resolution = resolvePhaseDirectory(ctx, phase, { convention, context });
    return resolution.status === 'directory' ? resolution.phase : null;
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
function listMilestonePhaseDirs(phasesDir, opts = {}) {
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
    if (ctx !== undefined)
        (0, project_context_cjs_1.requireProjectContext)(ctx, 'listMilestonePhaseDirs');
    // Without a context there is nothing to scope AGAINST — the caller asked for an
    // unscoped read, which is a real answer (mirrors extractCurrentMilestoneScoped's
    // row 1). Sentinels are still refused: they are never milestone phases.
    let directoryContext;
    let inWindow = () => true;
    let scope = SCOPE.COMPLETE;
    if (ctx) {
        directoryContext = phaseDirectoryOptions(ctx, undefined, undefined, ws, { skipEscapedMarkerRoots });
        const filter = getMilestonePhaseFilter(ctx, versionOverride, phaseIdConvention, ws, directoryContext);
        inWindow = filter;
        scope = filter.scope;
    }
    // An ABSENT phases dir is a real empty, not a failure: a freshly-created
    // project genuinely has no phase directories yet. Distinguishing this from
    // the unreadable case below is the whole point of the scope discriminator.
    if (!node_fs_1.default.existsSync(phasesDir))
        return { value: [], scope };
    let names;
    try {
        names = readPhasesDirEntries(phasesDir)
            .filter((e) => e.isDirectory())
            .map((e) => e.name);
    }
    catch {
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
function readPhasesDirEntries(phasesDir) {
    return node_fs_1.default.readdirSync(phasesDir, { withFileTypes: true });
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
function listMilestoneSymlinkedPhaseDirs(phasesDir, opts = {}) {
    const { ctx, ws, versionOverride = null, phaseIdConvention = null, includeSentinels = false } = opts;
    if (ctx !== undefined)
        (0, project_context_cjs_1.requireProjectContext)(ctx, 'listMilestoneSymlinkedPhaseDirs');
    let directoryContext;
    let inWindow = () => true;
    let scope = SCOPE.COMPLETE;
    if (ctx) {
        directoryContext = opts.directoryContext ?? phaseDirectoryOptions(ctx, undefined, undefined, ws);
        const filter = getMilestonePhaseFilter(ctx, versionOverride, phaseIdConvention, ws, directoryContext);
        inWindow = filter;
        scope = filter.scope;
    }
    if (!node_fs_1.default.existsSync(phasesDir))
        return { value: [], scope };
    let names;
    try {
        // Decided by the entry's own type only: the link's target is never stat'd,
        // so the answer cannot depend on (or reveal) what lies outside the root.
        names = readPhasesDirEntries(phasesDir)
            .filter((e) => e.isSymbolicLink())
            .map((e) => e.name);
    }
    catch {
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
function listAllPhaseDirs(phasesDir, opts) {
    const { includeSentinels, phaseIdConvention = null } = opts;
    if (!node_fs_1.default.existsSync(phasesDir))
        return { value: [], scope: SCOPE.COMPLETE };
    let names;
    try {
        names = readPhasesDirEntries(phasesDir)
            .filter((e) => e.isDirectory())
            .map((e) => e.name);
    }
    catch {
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
function getArchivedPhaseDirs(ctx, wsOverride, auditScopeDir) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'getArchivedPhaseDirs');
    const cwd = ctx.projectRoot;
    // #2855: same workstream-scoped resolution as findPhaseInternal above, via
    // the shared listArchiveVersionDirs helper. `phase.list --include-archived`
    // (the primary non-init consumer) must not leak a different workstream's
    // archive either.
    const results = [];
    for (const { version, archivePath, layout } of listArchiveVersionDirs(ctx, wsOverride, auditScopeDir)) {
        // #7253 widened the flat grammar for resolution; `phases list` keeps the numeric
        // versions it always listed, and the audit walk takes every one (#7419).
        if (auditScopeDir === undefined && layout === 'flat' && !/^v[\d.]+$/.test(version))
            continue;
        const dirs = readSubdirectories(archivePath, true);
        for (const dir of dirs) {
            results.push({
                name: dir,
                milestone: version,
                basePath: toPosixPath(node_path_1.default.relative(cwd, archivePath)),
                fullPath: node_path_1.default.join(archivePath, dir),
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
function getAllArchivedPhaseDirs(ctx, onUnreadable = (err) => { throw err; }) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'getAllArchivedPhaseDirs');
    const out = [];
    // A caller that records the failure still gets every folder that can be listed.
    const attempt = (step) => {
        try {
            step();
        }
        catch (err) {
            onUnreadable(err);
        }
    };
    // `wsOverride` null is the root here: `planningDir` reads it so, and the two
    // helpers below are given the folder itself.
    const collect = (labelPrefix, wsOverride) => attempt(() => {
        const scopeDir = planningDir(ctx, wsOverride);
        const milestonesDir = node_path_1.default.join(scopeDir, 'milestones');
        if (!isRealFolder(ctx, milestonesDir))
            return;
        // The listings below leave links out; these calls name them.
        reportLinks(ctx, milestonesDir, (name) => FLAT_ARCHIVE_DIR_RE.test(name) || /^ws-/.test(name));
        for (const { archivePath } of listArchiveVersionDirs(ctx, wsOverride, scopeDir)) {
            attempt(() => {
                if (isRealFolder(ctx, archivePath))
                    reportLinks(ctx, archivePath, () => true);
            });
        }
        for (const archived of getArchivedPhaseDirs(ctx, wsOverride, scopeDir)) {
            // A real `ws-*` folder can still hold a linked `phases/`.
            attempt(() => {
                if (isRealFolder(ctx, node_path_1.default.dirname(archived.fullPath)))
                    out.push({ ...archived, milestone: `${labelPrefix}${archived.milestone}` });
            });
        }
    });
    collect('', null);
    // The folder the workstream archives below are read from (GSD_PROJECT aware).
    attempt(() => {
        const workstreamsDir = node_path_1.default.join(planningDir(ctx, null), 'workstreams');
        if (!isRealFolder(ctx, workstreamsDir))
            return;
        const wsEntries = listFolder(workstreamsDir)
            .filter((e) => e.isDirectory() || e.isSymbolicLink())
            .map((e) => e.name)
            // planningDir throws on a name such as `a..b`, which no command can select; it must not end the walk for the rest.
            .filter(isPlanningSegment)
            .sort()
            .reverse();
        for (const ws of wsEntries) {
            attempt(() => {
                if (isRealFolder(ctx, node_path_1.default.join(workstreamsDir, ws)))
                    collect(`${ws}/`, ws);
            });
        }
    });
    return out;
}
// One command shares one context, so each path is named once per command.
const reportedPaths = new WeakMap();
/**
 * Names on stderr, once per command, a path the audit leaves out because of a
 * link (#7419). A path with nothing there is silent; a dangling link is named.
 */
function warnLeftOut(ctx, target, why) {
    try {
        node_fs_1.default.lstatSync(target);
    }
    catch {
        return;
    }
    const reported = reportedPaths.get(ctx) ?? new Set();
    reportedPaths.set(ctx, reported);
    if (reported.has(target))
        return;
    reported.add(target);
    const reason = node_fs_1.default.existsSync(target) ? why : 'it is a link';
    process.stderr.write(`[gsd-tools] WARNING: not reading ${ioMod.formatDiagnosticToken(target)}: ${reason}\n`);
}
/** The warning for a path that resolves outside the folder it must stay in. */
function warnLinkedOutside(ctx, target) {
    warnLeftOut(ctx, target, 'it links outside the folder it must stay in');
}
/**
 * The entries of the folder `dir`: none when nothing is there. Any other failure
 * is thrown, a folder that cannot be searched included, so that a folder which
 * cannot be listed is never read as an empty one (#7419).
 */
function listFolder(dir) {
    try {
        const entries = node_fs_1.default.readdirSync(dir, { withFileTypes: true });
        // Without search permission the names are listed and none of them opens.
        node_fs_1.default.accessSync(dir, node_fs_1.default.constants.X_OK);
        return entries;
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return [];
        throw err;
    }
}
/**
 * Names the links among the entries of `dir` that `include` selects, or `dir`
 * itself when it is a dangling link. With `foldersOnly`, for a folder whose
 * files are not read, a link to a file is not named.
 */
function warnLinkedEntries(ctx, dir, include, foldersOnly = false) {
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        if (!node_fs_1.default.existsSync(dir))
            warnLeftOut(ctx, dir, 'it is a link');
        return;
    }
    for (const entry of entries) {
        if (!entry.isSymbolicLink() || !include(entry.name))
            continue;
        const linked = node_path_1.default.join(dir, entry.name);
        if (foldersOnly && node_fs_1.default.existsSync(linked) && node_fs_1.default.statSync(linked).isFile())
            continue;
        warnLeftOut(ctx, linked, 'it is a link');
    }
}
/**
 * True for a folder that is not a link. A missing one is false and silent; a
 * link to a folder, or a dangling one, is false and named on stderr (#7419).
 * A folder that cannot be looked at is thrown, as `listFolder` does.
 */
function isRealFolder(ctx, folder) {
    try {
        const stats = node_fs_1.default.lstatSync(folder);
        if (!stats.isSymbolicLink())
            return stats.isDirectory();
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return false;
        throw err;
    }
    try {
        if (!node_fs_1.default.statSync(folder).isDirectory())
            return false;
    }
    catch {
        /* dangling: named below */
    }
    warnLeftOut(ctx, folder, 'it is a link');
    return false;
}
/** Names the links among the entries of `dir` that `include` selects. */
function reportLinks(ctx, dir, include) {
    for (const entry of listFolder(dir)) {
        if (entry.isSymbolicLink() && include(entry.name))
            isRealFolder(ctx, node_path_1.default.join(dir, entry.name));
    }
}
/**
 * The audit commands' one entry check (#7419): the active planning scope, the
 * project folder above it and its `phases/`, where they exist, resolve inside
 * `.planning`, which may itself be a link. Otherwise the command ends here:
 * nothing is read, listed or written.
 */
function assertActiveScopeInside(ctx) {
    const scope = planningDir(ctx);
    for (const folder of [planningDir(ctx, null), scope, node_path_1.default.join(scope, 'phases')]) {
        if (node_fs_1.default.existsSync(folder) && tryWithinRoot(folder, planningRoot(ctx), PathAcceptance.AbsoluteInsideRoot) === null) {
            ioMod.error(`refusing to audit: ${ioMod.formatDiagnosticToken(folder)} links outside the planning folder`);
        }
    }
}
module.exports = {
    createPhaseDirectories,
    phaseDirectoryOptions,
    phaseDirectoryContextForRoot,
    customPhaseNamingUsage,
    searchPhaseInDir,
    resolvePhaseDirectoryLookup,
    matchPhaseDirsForLookup,
    lookupPhaseInDir,
    lookupPhaseInMilestone,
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
    getArchivedPhaseDirs,
    getAllArchivedPhaseDirs,
    listMilestonePhaseDirs,
    listMilestoneSymlinkedPhaseDirs,
    listAllPhaseDirs,
};
