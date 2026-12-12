"use strict";
/**
 * Init — Compound init commands for workflow bootstrapping
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/init.cjs collapsed to
 * a TypeScript source of truth, compiled by tsc to a gitignored .cjs at the
 * same require() path. Behaviour preserved byte-for-behaviour; only types are added.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const node_os_1 = __importDefault(require("node:os"));
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const clock_cjs_1 = require("./clock.cjs");
const pattern_cjs_1 = require("./pattern.cjs");
const phase_entry_grammar_cjs_1 = require("./phase-entry-grammar.cjs");
const markdown_sectionizer_cjs_1 = require("./markdown-sectionizer.cjs");
const state_md_schema_cjs_1 = require("./state-md-schema.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
const io = require("./io.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-loader.cjs is an export= CommonJS module
const configLoader = require("./config-loader.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6030 config-value-resolver.cjs is an export= CommonJS module
const configValueResolver = require("./config-value-resolver.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- capability-ledger.cjs is an export= CommonJS module
const capabilityLedger = require("./capability-ledger.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- model-resolver.cjs is an export= CommonJS module
const modelResolver = require("./model-resolver.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-locator.cjs is an export= CommonJS module
const phaseLocator = require("./phase-locator.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- roadmap-parser.cjs is an export= CommonJS module
const roadmapParser = require("./roadmap-parser.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- core-utils.cjs is an export= CommonJS module
const coreUtils = require("./core-utils.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-id.cjs is an export= CommonJS module
const phaseId = require("./phase-id.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-id-display.cjs is an export= CommonJS module
const phaseIdDisplayMod = require("./phase-id-display.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- worktree-safety.cjs is an export= CommonJS module
const worktreeSafety = require("./worktree-safety.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
const planningWorkspace = require("./planning-workspace.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningScopeMod = require("./planning-scope.cjs");
const { SCOPE } = planningScopeMod;
const secrets_cjs_1 = require("./secrets.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module
const scanPhasePlans = require("./plan-scan.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-document.cjs is an export= CommonJS module
const planDocument = require("./plan-document.cjs");
const state_transition_cjs_1 = require("./state-transition.cjs");
const runtime_slash_cjs_1 = require("./runtime-slash.cjs");
const host_runtime_detection_cjs_1 = require("./host-runtime-detection.cjs");
const security_cjs_1 = require("./security.cjs");
const runtime_homes_cjs_1 = require("./runtime-homes.cjs");
const runtime_name_policy_cjs_1 = require("./runtime-name-policy.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
const frontmatterMod = require("./frontmatter.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verification.cjs is an export= CommonJS module
const verificationMod = require("./verification.cjs");
// #5060: Phase Status Module — the single owner of "what state is phase P
// in?" (ADR-5057 §1/§2). Replaces this file's own determinePhaseStatus/
// projectCompletionStatus derivations, and cmdInitMilestoneOp's
// summary-count-only completion check (the former listPhaseSummaryFiles
// helper, since removed). listPhasePlanFiles (below) is unrelated — it backs
// only the STATE.md disk-plan-count validation, not a completion verdict.
const phase_status_cjs_1 = require("./phase-status.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- uat-predicate.cjs is an export= CommonJS module
const uatPredicateMod = require("./uat-predicate.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- agent-install-check.cjs is an export= CommonJS module
const agentInstallCheck = require("./agent-install-check.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- section-manifest.cjs is compiled from section-manifest.cts's named exports; imported as a namespace to read selectSections/SelectableSection/InvocationFacts off module.exports directly (#2932).
const sectionManifest = require("./section-manifest.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loop-resolver.cjs is an export= CommonJS module
const loopResolverMod = require("./loop-resolver.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- capability-loader.cjs is compiled from capability-loader.cts's named exports; imported as a namespace to read loadRegistry off module.exports directly.
const capabilityLoaderMod = require("./capability-loader.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- capability-state.cjs is an export= CommonJS module
const capabilityStateMod = require("./capability-state.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- docs.cjs is an export= CommonJS module
const docsMod = require("./docs.cjs");
const { detectMonorepoWorkspaces } = docsMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- workstream-inventory.cjs is an export= CommonJS module
const workstreamInventoryMod = require("./workstream-inventory.cjs");
const { getOtherActiveWorkstreamInventories } = workstreamInventoryMod;
const { checkAgentsInstalled } = agentInstallCheck;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- git-base-branch.cjs is an export= CommonJS module
const gitBaseBranch = require("./git-base-branch.cjs");
const { gitWorktreeInfoInternal } = gitBaseBranch;
const resolution_cjs_1 = require("./resolution.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- onboard-projection.cjs is an export= CommonJS module
const onboardProjection = require("./onboard-projection.cjs");
const { REQUIRED_CODEBASE_MAP_FILES, buildOnboardProjection, hasCodeFilesInternal, hasPackageFileInternal, listCodebaseMapFiles, } = onboardProjection;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-command-grounding.cjs is an export= CommonJS module
const verifyCommandGrounding = require("./verify-command-grounding.cjs");
const { harvestPriorVerifyCommands } = verifyCommandGrounding;
const { output, error, ERROR_REASON, formatDiagnosticToken } = io;
const { loadConfig, loadConfigResolved } = configLoader;
const { resolveModelInternal, resolveGranularityInternal, assertValidGranularityOverride } = modelResolver;
const { phaseDirectoryOptions, findPhaseInternal, listMilestonePhaseDirs, listAllPhaseDirs, } = phaseLocator;
const { getRoadmapPhaseInternal, getMilestoneInfo, stripShippedMilestones, extractCurrentMilestone, } = roadmapParser;
const { pathExistsInternal, generateSlugInternal, toPosixPath } = coreUtils;
const { comparePhaseNum, phaseDirectoryName, customPhaseQuery, customDirectoryOwner, phaseScanTokenSource, phaseNumberTokenSource, phaseKeyFromToken, phaseDirectoryContext, normalizePhaseName, stripProjectCodePrefix, PHASE_NUMBER_TOKEN_SOURCE, PHASE_DEP_REF_SOURCE, extractPhaseDependencyTokens, isNegatedDependencyLead, isForeignPrefixedPhaseQuery, isSentinelPhaseId, extractPhaseToken, scopeToPhase, renderPhaseBranchName, parsePhaseId, renderPhaseId, bracketQualifiedKey, phaseHeadingPrefixSrcFor, parsePhaseChecklistLine, PHASE_HEADING_BASELINE, buildPhaseHeadingScanRegex, } = phaseId;
const { phaseToken } = phaseIdDisplayMod;
const { pruneOrphanedWorktrees } = worktreeSafety;
const { planningPaths, planningDir, planningRoot, todosDir, listAvailableWorkstreams, peekActiveWorkstream, resolveEnvWorkstream, diagnoseUnresolvedActiveWorkstream, describeUnresolvedWorkstreamReason, findContextMdIn, findPhaseSpecIn, resolvePhaseIdConvention, worktreesOptedOut, } = planningWorkspace;
const { extractFrontmatter, frontmatterBlock } = frontmatterMod;
const { isPhaseComplete, resolveVerificationFile, resolveUatFile, VERIFICATION_STATUS, VerificationStatusError } = verificationMod;
const { evaluateUatPassed } = uatPredicateMod;
const { resolveLoopHooks } = loopResolverMod;
const { loadRegistry } = capabilityLoaderMod;
const { resolveCapabilityRuntimeState } = capabilityStateMod;
// Unused but imported for structural parity
void stripShippedMilestones;
// Accept all bold/colon variants of the Requirements header (#2769)
// #2056/#2104: isForeignPrefixedPhaseQuery is imported from phase-id.cts
// (the canonical predicate). parsePhasePrefix is no longer needed locally.
// phaseInfoMatchesExactPrefix and roadmapPhaseMatchesExactPrefix are local
// helpers that post-filter the lookup results for foreign-prefix queries.
function phaseInfoMatchesExactPrefix(phaseInfo, phase) {
    const num = phaseInfo?.['phase_number'];
    const numStr = typeof num === 'string' ? num : (typeof num === 'number' ? String(num) : '');
    return numStr.toUpperCase() === phase.toUpperCase();
}
// #4906 Phase 5 (#4984): NOT migrated onto the heading-baseline selector —
// this site was never one of the five ADR-4910 §8 call sites this phase owns
// (init milestone/progress heading scans + milestone.cts's unstarted-phase
// guard, all via buildPhaseHeadingScanRegex), and adding a NEW direct
// any-bracket selector consumer here inflated init.cts's
// tests/adr-612-bracket-heading-selection.test.cjs census past its pinned
// count. Left bracket-blind deliberately, matching this call's pre-#4984
// behavior; folding it into the census is Phase 6 work.
function roadmapPhaseMatchesExactPrefix(roadmapPhase, phase) {
    const sectionRaw = roadmapPhase?.['section'];
    const section = typeof sectionRaw === 'string' ? sectionRaw : '';
    // phase-id-owner: deliberately unmigrated (#4984 revert) — see comment above the function.
    return new RegExp(`^#{2,4}\\s*Phase\\s+${(0, pattern_cjs_1.escapeRegex)(phase)}(?:\\b|\\s|:)`, 'i').test(section);
}
// #2104: shared helpers that wrap findPhaseInternal / getRoadmapPhaseInternal
// with the #2056 foreign-prefix guard, so every init command gets the same
// protection without duplicating the guard logic at each call site.
function guardedFindPhase(ctx, phase, projectCode, phaseNaming) {
    let phaseInfo = findPhaseInternal(ctx, phase, undefined, phaseDirectoryOptions(ctx, { phase_naming: phaseNaming, project_code: projectCode }));
    if (isForeignPrefixedPhaseQuery(phase, projectCode) && !phaseInfoMatchesExactPrefix(phaseInfo, phase)) {
        phaseInfo = null;
    }
    return phaseInfo;
}
function guardedGetRoadmapPhase(ctx, phase, projectCode) {
    let roadmapPhase = getRoadmapPhaseInternal(ctx, phase);
    if (isForeignPrefixedPhaseQuery(phase, projectCode) && !roadmapPhaseMatchesExactPrefix(roadmapPhase, phase)) {
        roadmapPhase = null;
    }
    return roadmapPhase;
}
// #2994: `phase_slug` is re-derived from a roadmap-only `phase_name` (no disk
// directory exists yet) identically at every synthetic-fallback call site
// below — factored out once so the slugification formula itself cannot drift.
function slugifyPhaseName(phaseName) {
    // #3883 (ADR-3473 §8.3): delegate to the canonical slug formula
    // (generateSlugInternal, core-utils.cts) rather than re-implementing it.
    // `maxLen: null` preserves this site's pre-migration untruncated contract —
    // the 60-char default would collapse two distinct >60-char phase names onto
    // the same reported phase_slug.
    return phaseName ? coreUtils.generateSlugInternal(phaseName, null) : null;
}
/**
 * #4854: the one place that decides which name an `init` verb emits as
 * `phase_name`. When a phase directory exists, `searchPhaseInDir` derives
 * `phaseInfo.phase_name` from the directory-name remainder — already slugified
 * (`phase.add` writes `${num}-${slug}` dirs), so it comes out byte-identical to
 * `phase_slug`. The ROADMAP carries the curated display name
 * (`### Phase N: <Name>`), so it wins; the disk-derived name is the fallback
 * for a phase the ROADMAP does not describe, then `null`. #3171 fixed this
 * inline for `init execute-phase` only; plan-phase (whose `phase_name` reaches
 * STATE.md through `state planned-phase --name`), verify-work, code-review,
 * discuss-phase-assumptions and phase-op read the raw disk value. `phase_slug`
 * is deliberately not routed through here — it stays disk-derived.
 */
function resolvePhaseDisplayName(phaseInfo, roadmapPhase) {
    return roadmapPhase?.['phase_name']
        || phaseInfo?.['phase_name']
        || null;
}
/**
 * #5629: the phase SPEC as init facts, for every init payload a SPEC-consuming workflow parses
 * (discuss-phase via `phase-op`, discuss-phase-assumptions, plan-phase). `has_spec` is always present;
 * `spec_path` (absolute, posix) only when a plain `NN-SPEC.md` exists. One predicate (`findPhaseSpecIn`, shared
 * with the context-drift gate) decides, so a UI-SPEC or AI-SPEC is never mistaken for the requirements lock and
 * no workflow globs for it. A phase with no directory yet, or one that cannot be read, has no SPEC.
 */
function phaseSpecFacts(phaseDirAbs) {
    if (!phaseDirAbs)
        return { has_spec: false };
    let files;
    try {
        files = node_fs_1.default.readdirSync(phaseDirAbs);
    }
    catch {
        return { has_spec: false };
    }
    // Scoped to THIS phase's own artifacts first (#3511), like the sibling artifact lookups: a misfiled
    // `02-SPEC.md` in phase 03's directory must not win (the context-drift gate scopes the same way).
    const spec = findPhaseSpecIn(scopeToPhase(files, node_path_1.default.basename(phaseDirAbs)));
    return spec ? { has_spec: true, spec_path: toPosixPath(node_path_1.default.join(phaseDirAbs, spec)) } : { has_spec: false };
}
/**
 * #2994 (review finding, DEFECT.GENERATIVE-FIX): shared archived/not-found
 * fallback applied identically by `cmdInitExecutePhase`, `cmdInitPlanPhase`,
 * `cmdInitVerifyWork`, `cmdInitCodeReview`, `cmdInitReview`, and
 * `cmdInitDiscussPhaseAssumptions` — 6 call sites previously reproducing the
 * exact same two-branch control flow verbatim (only the synthetic
 * replacement object's field set differs per caller, supplied here via
 * `buildFallback`). `cmdInitPhaseOp` does not use this helper (its own fallback
 * object differs by one field, `has_reviews` absent, so it is not a
 * byte-identical copy), but since #4854 it resolves `roadmapPhase` once up
 * front like the others, so `resolvePhaseDisplayName` sees it in the ordinary
 * case too.
 *
 * Behavior-preserving by construction: every original call site either (a)
 * unconditionally computed `roadmapPhase` once up front and then applied
 * `phaseInfo?.archived && roadmapPhase?.found -> null` followed by
 * `!phaseInfo && roadmapPhase?.found -> fallback`, or (b) computed
 * `roadmapPhase` lazily inside each of those same two conditions. Because
 * `guardedGetRoadmapPhase` is a pure, side-effect-free read for a given
 * `(cwd, phase, projectCode)` within one command invocation, both shapes
 * return identical results for identical inputs — so passing one
 * unconditionally-resolved `roadmapPhase` in here (mirroring shape (a))
 * reproduces shape (b)'s output exactly, just without the redundant second
 * disk read shape (b) performed when the first branch already resolved it.
 */
function applyRoadmapFallback(phaseInfo, roadmapPhase, buildFallback) {
    if (phaseInfo?.['archived'] && roadmapPhase?.['found']) {
        phaseInfo = null;
    }
    if (!phaseInfo && roadmapPhase?.['found']) {
        phaseInfo = buildFallback(roadmapPhase);
    }
    return phaseInfo;
}
function listPhasePlanFiles(phaseDir) {
    return scanPhasePlans(phaseDir)['planFiles'];
}
function buildPhaseCompletionProjection(ctx, phaseNumber, phaseDir, planCount, summaryCount, slashRuntime, convention) {
    const cwd = ctx.projectRoot;
    // ADR-3180 §7.4 (issue #3186) / DO-NOT-MIGRATE exemption
    // (scripts/lint-completion-predicate-drift.cjs FUNCTION_SCOPED_EXEMPTIONS,
    // declared deviation): `implementation_complete` answers "are the plans
    // done" (a `scanPhasePlans`-shaped different question, per the design's
    // 0.x-split), NOT "is the phase complete" — it is kept for the
    // 'executed'-vs-'planned' disk_status distinction downstream consumers
    // still rely on, which `isPhaseComplete`'s locked `{ complete, verification
    // }` return shape does not carry.
    const implementationComplete = planCount > 0 && summaryCount >= planCount;
    const phaseFullDir = phaseDir ? node_path_1.default.join(cwd, phaseDir) : '';
    // #3168 / ADR-3180 §7.4 (disk-strict, #2957): route through the canonical
    // owner (`src/verification.cts` · `isPhaseComplete`), which calls
    // readVerificationStatus UNCONDITIONALLY — plan count is NOT a
    // precondition. A zero-plan phase with a passing `*-VERIFICATION.md` is
    // complete; init used to gate the read on `implementationComplete` and
    // synthesize a `not_required` sentinel instead, which is the #3168 defect.
    // #2617: the router still owns both the message content and the runtime
    // projection; init passes the phase number it already knows (its phaseDir
    // is unresolved in some branches, where the router could not derive one).
    const completionResult = isPhaseComplete(phaseFullDir, { ctx: ctx, runtime: slashRuntime, phaseNumber, convention });
    // #5118: the owner carried an out-of-set report status in its result
    // (`statusError`, `verification.status: null`); an init bundle is never
    // assembled over a report the owner refused — the carried error is raised
    // here and every `init *` surface built on this projection fails with the
    // error's own reason (the CLI entry seam), printing nothing.
    if (completionResult.value.statusError)
        throw completionResult.value.statusError;
    const verificationStatus = completionResult.value.verification;
    const projectedVerificationStatus = verificationStatus.status;
    const projectedVerificationAction = verificationStatus.next_action;
    const verificationPassed = projectedVerificationStatus === VERIFICATION_STATUS.PASSED;
    const phaseComplete = completionResult.value.complete;
    return {
        implementation_complete: implementationComplete,
        verification_status: projectedVerificationStatus,
        verification_passed: verificationPassed,
        phase_complete: phaseComplete,
        // #5060: Phase Status Module — the single owner of "what state is phase P
        // in?" (ADR-5057 §1/§2).
        completion_status: (0, phase_status_cjs_1.toCompletionStatus)((0, phase_status_cjs_1.phaseStatusFromFacts)({
            planCount,
            summaryCount,
            complete: phaseComplete,
            verificationStatus: projectedVerificationStatus,
        })),
        verification_next_action: projectedVerificationAction,
        verification_next_command: verificationStatus.next_command,
        verification_route: verificationStatus.route,
        // #3057 B3: readVerificationStatus's result carries this flag when its
        // internal staleness check could not run to completion.
        verification_stale_check_indeterminate: 'staleCheckIndeterminate' in verificationStatus
            && verificationStatus.staleCheckIndeterminate === true,
    };
}
function getLatestCompletedMilestone(ctx) {
    const milestonesPath = node_path_1.default.join(planningDir(ctx), 'MILESTONES.md');
    const content = (0, shell_command_projection_cjs_1.platformReadSync)(milestonesPath);
    if (content === null)
        return null;
    const match = content.match(/^##\s+(v[\d.]+)\s+(.+?)\s+\(Shipped:/m);
    if (!match)
        return null;
    return {
        version: match[1],
        name: match[2].trim(),
    };
}
function withProjectRoot(ctx, result) {
    const cwd = ctx.projectRoot;
    result['project_root'] = cwd;
    // #3245: the reported agent_runtime gets a host-detection rung below the two explicit sources; every other resolveRuntime caller keeps the old ladder (ADR-2313 scope boundary).
    const activeRuntime = (0, host_runtime_detection_cjs_1.resolveReportedRuntime)(cwd);
    const agentStatus = checkAgentsInstalled(activeRuntime, cwd);
    result['agents_installed'] = agentStatus.agents_installed;
    result['missing_agents'] = agentStatus.missing_agents;
    result['agents_dir'] = agentStatus.agents_dir;
    result['agent_runtime'] = agentStatus.agent_runtime;
    // #5236: `agents_installed` is null when the check could not run; the reason says why (never set when it ran).
    if (agentStatus.agents_check_reason !== undefined)
        result['agents_check_reason'] = agentStatus.agents_check_reason;
    const config = loadConfig(ctx);
    if (config.response_language) {
        result['response_language'] = config.response_language;
    }
    if (config.project_code) {
        result['project_code'] = config.project_code;
    }
    // #4455 follow-up (self-discovered): PROJECT.md is shared across a
    // project's own workstreams (never cloned per workstream) but DOES
    // respect the separate GSD_PROJECT multi-project namespace (#3749) — see
    // cmdInitCompleteMilestone's projectPath comment for the full evidence.
    // `ws` explicitly nulled, `project` left to default from GSD_PROJECT.
    // Reading via the workstream-aware planningDir(ctx) meant every init.*
    // call's project_title silently vanished whenever a workstream was
    // active, since no PROJECT.md ever exists at the workstream path.
    const projectMdPath = node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md');
    const content = (0, shell_command_projection_cjs_1.platformReadSync)(projectMdPath);
    if (content) {
        const h1Match = content.match(/^#\s+(.+)$/m);
        if (h1Match) {
            result['project_title'] = h1Match[1].trim();
        }
    }
    return result;
}
function getInitGitState(ctx) {
    const cwd = ctx.projectRoot;
    const info = gitWorktreeInfoInternal(ctx);
    const worktreeRoot = info['worktreeRoot'];
    const normalizeForCompare = (p) => {
        if (typeof p !== 'string' || p.length === 0)
            return null;
        let resolved;
        try {
            resolved = node_fs_1.default.realpathSync.native(p);
        }
        catch {
            resolved = node_path_1.default.resolve(p);
        }
        resolved = node_path_1.default.resolve(resolved);
        if (process.platform === 'win32') {
            return (0, shell_command_projection_cjs_1.toNativePath)(resolved).toLowerCase();
        }
        return resolved;
    };
    let inNestedSubdir = false;
    if (info['inside']) {
        let resolvedByGitPrefix = false;
        try {
            const prefixResult = (0, shell_command_projection_cjs_1.execGit)(['rev-parse', '--show-prefix'], { cwd, timeout: 5000 });
            if (prefixResult['exitCode'] === 0) {
                const prefix = (0, shell_command_projection_cjs_1.posixNormalize)((typeof prefixResult['stdout'] === 'string' ? prefixResult['stdout'] : '').trim());
                inNestedSubdir = prefix.length > 0 && prefix !== '.' && prefix !== './';
                resolvedByGitPrefix = true;
            }
        }
        catch {
            /* intentionally empty */
        }
        if (!resolvedByGitPrefix) {
            const rootNorm = normalizeForCompare(worktreeRoot);
            const cwdNorm = normalizeForCompare(cwd);
            if (rootNorm && cwdNorm) {
                if (rootNorm === cwdNorm) {
                    inNestedSubdir = false;
                }
                else {
                    const rel = node_path_1.default.relative(rootNorm, cwdNorm);
                    const relNorm = (0, shell_command_projection_cjs_1.toNativePath)(rel);
                    inNestedSubdir =
                        relNorm !== '' &&
                            relNorm !== '.' &&
                            !relNorm.startsWith('..') &&
                            !node_path_1.default.isAbsolute(relNorm);
                }
            }
            else {
                inNestedSubdir = worktreeRoot !== null;
            }
        }
    }
    if (inNestedSubdir && typeof worktreeRoot === 'string') {
        const toComparableRaw = (p) => (0, shell_command_projection_cjs_1.posixNormalize)(p).replace(/\/+$/g, '').toLowerCase();
        if (toComparableRaw(worktreeRoot) === toComparableRaw(String(cwd))) {
            inNestedSubdir = false;
        }
    }
    return {
        has_git: info['inside'],
        git_worktree_root: worktreeRoot,
        in_nested_subdir: inNestedSubdir,
    };
}
// #2932 (Phase 5, ADR-1671): shipped, generated artifact — see
// scripts/gen-section-manifest.cjs and gsd-core/workflows/section-manifest.json.
// Resolved the same way model-catalog.cts resolves model-catalog.json: relative
// to the compiled module's own directory (gsd-core/bin/lib -> gsd-core/workflows),
// with a GSD_SECTION_MANIFEST env override so tests can point at a temp fixture
// (missing/malformed-JSON degraded-path coverage) without mutating the shipped
// artifact — the shipped file is a shared, concurrently-read resource across
// parallel test runs and must never be moved/corrupted in place.
const _sectionManifestCandidatePath = () => process.env['GSD_SECTION_MANIFEST']
    ? node_path_1.default.resolve(process.env['GSD_SECTION_MANIFEST'])
    : node_path_1.default.resolve(__dirname, '..', '..', 'workflows', 'section-manifest.json');
/**
 * Defense-in-depth shape check for a manifest entry's `read` field, which is
 * documented as a POSIX-normalized, repo-root-RELATIVE path (never a
 * filesystem escape). Rejects any absolute path (POSIX leading `/`, a
 * Windows drive prefix like `C:\`/`C:/`, or a Windows UNC/rooted path
 * starting with `\`) and any path containing a `..` segment (checked on
 * BOTH separators — the artifact is generated as POSIX-normalized, but this
 * validates the raw field defensively rather than trusting that invariant).
 * `false` here is the only accept path in {@link loadSectionManifestSections};
 * a `true` degrades the WHOLE load to `null`, same as every other shape
 * violation — never throws, never partially loads.
 */
function isUnsafeManifestReadPath(readPath) {
    if (readPath.startsWith('/') || readPath.startsWith('\\'))
        return true;
    if (/^[a-zA-Z]:[\\/]/.test(readPath))
        return true;
    return readPath.split(/[\\/]/).includes('..');
}
/**
 * Loads and shape-validates the generated section manifest, then returns the
 * document-order section array for exactly one named `workflow` (#2992 Phase
 * 6.1: the artifact is now `{ workflows: { <name>: [...] } }`, keyed by
 * `.md` basename — see `scripts/gen-section-manifest.cjs`). Returns `null`
 * — never throws — when the artifact is missing, unreadable, malformed
 * JSON, valid JSON of the wrong shape (INCLUDING the pre-6.1 flat
 * `{sections:[...]}` shape, which must never be mis-attributed to any
 * workflow — design row C4), or when `workflow` has no key in `workflows`.
 * `Object.hasOwn` guards the key lookup so a hostile workflow name
 * (`constructor`, `toString`, `__proto__`) can never resolve via the
 * prototype chain instead of a genuine own key. Each entry's `read` field is
 * additionally validated by {@link isUnsafeManifestReadPath} (rejects an
 * absolute path or a `..` segment) — a single unsafe entry degrades the
 * WHOLE load to `null`, all-or-nothing like every other shape violation.
 */
function loadSectionManifestSections(workflow) {
    try {
        const raw = node_fs_1.default.readFileSync(_sectionManifestCandidatePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
            return null;
        const workflows = parsed['workflows'];
        if (workflows === null || typeof workflows !== 'object' || Array.isArray(workflows))
            return null;
        if (!Object.hasOwn(workflows, workflow))
            return null;
        const sections = workflows[workflow];
        if (!Array.isArray(sections))
            return null;
        for (const section of sections) {
            const readValue = section?.['read'];
            if (!section ||
                typeof section !== 'object' ||
                typeof section['id'] !== 'string' ||
                typeof section['when'] !== 'string' ||
                typeof readValue !== 'string' ||
                isUnsafeManifestReadPath(readValue)) {
                return null;
            }
        }
        return sections;
    }
    catch {
        return null;
    }
}
/**
 * `state:has-prior-phases` ground truth (design doc §Behavior table, regression-gate
 * body: "Skip if: this is the first phase (no prior phases)"): TRUE when at least
 * one OTHER phase directory under `.planning/phases/` contains a `*-VERIFICATION.md`
 * file. Bounded, non-throwing — an unreadable phases directory degrades to `false`
 * rather than surfacing an error from an init query.
 */
function detectHasPriorPhases(ctx, phaseInfo) {
    const phasesDir = node_path_1.default.join(planningDir(ctx), 'phases');
    const currentDirName = phaseInfo?.['directory']
        ? node_path_1.default.basename(phaseInfo['directory'])
        : null;
    try {
        if (!node_fs_1.default.existsSync(phasesDir))
            return false;
        const entries = node_fs_1.default.readdirSync(phasesDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name === currentDirName)
                continue;
            let files;
            try {
                files = node_fs_1.default.readdirSync(node_path_1.default.join(phasesDir, entry.name));
            }
            catch {
                continue;
            }
            // #3511-class: scope the raw listing to THIS entry's own phase artifacts
            // before the bare `.some()` predicate runs, so a stray `07-VERIFICATION.md`
            // physically sitting in another phase's directory cannot make that
            // directory appear to have its own verification report.
            const scopedFiles = scopeToPhase(files, entry.name);
            if (scopedFiles.some((f) => f.endsWith('-VERIFICATION.md') || f === 'VERIFICATION.md')) {
                return true;
            }
        }
        return false;
    }
    catch {
        return false;
    }
}
/**
 * Strict-boolean, bounded, non-throwing read of a dotted key path from
 * `.planning/config.json` (design rows D7-D10): absent file, unreadable
 * file (fs error), malformed JSON, a non-object intermediate segment, or a
 * present-but-non-boolean value (e.g. the string `"true"`) all degrade to
 * `false` — strict `=== true`, never coerced, mirrors `detectHasPriorPhases`'s
 * degrade-to-false discipline. `keyPath` is always a fixed literal supplied
 * by this module, never attacker/user input, so a plain bracket traversal
 * carries no prototype hazard here. Only for keys whose default is OFF — a
 * default-ON key read here silently inverts its unset value (#4977).
 */
function readConfigJsonBoolean(ctx, keyPath) {
    // #6030: the value comes from the resolver, which reports a declared default as found, so a
    // default-ON key now reads its default here instead of inverting it (#4977).
    return readConfigJsonValue(ctx, keyPath) === true;
}
/** Reads `filePath`; returns its content, or `null` when missing/unreadable/empty. */
function readNonEmptyFileOrNull(filePath) {
    try {
        const content = (0, shell_command_projection_cjs_1.platformReadSync)(filePath);
        return content && content.length > 0 ? content : null;
    }
    catch {
        return null;
    }
}
/**
 * Bounded, non-throwing read of a dotted key path from `.planning/config.json`,
 * returning the raw resolved value (any JSON type) or `undefined` on any
 * degraded condition (absent file, unreadable file, malformed JSON, or a
 * non-object intermediate segment) — the generic sibling of
 * {@link readConfigJsonBoolean} for callers that need the actual value
 * (a string like `code_quality.fallow.profile`) rather than a strict
 * boolean coercion. `keyPath` is always a fixed literal supplied by this
 * module, never attacker/user input, so a plain bracket traversal carries
 * no prototype hazard here (same discipline as `readConfigJsonBoolean`).
 */
function readConfigJsonValue(ctx, keyPath) {
    const cwd = ctx.projectRoot;
    try {
        // #6030 (ADR-1411 Decision 5): the resolver owns the layers, so root inheritance, the global
        // defaults and the declared defaults apply here as they do everywhere else. A quiet read: an
        // unusable layer is "not set", as before.
        const resolved = configValueResolver.resolveConfigValue(keyPath.join('.'), {
            cwd, family: 'A', quiet: true, honorGlobal: configLoader.honorsGlobalDefaults,
        });
        if (resolved.found)
            return resolved.value;
        // A key the resolver does not declare (a legacy flat spelling or a container such as
        // review.reviewer_instances) keeps the single-file read of the workstream-aware directory.
        if (resolved.reason !== configLoader.CONFIG_REASON.NOT_CONFIGURED)
            return undefined;
        // Bounded read (#5759): a FIFO/device/oversized config throws and degrades to undefined below.
        const raw = configLoader.readConfigFileBounded(planningWorkspace.projectConfigPath(ctx));
        if (raw === null)
            return undefined;
        let cursor = JSON.parse(raw);
        for (const segment of keyPath) {
            if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor))
                return undefined;
            cursor = cursor[segment];
        }
        return cursor;
    }
    catch {
        return undefined;
    }
}
/**
 * `state:fallow-enabled` ground truth (#2994): resolves `code-review.md`'s
 * `structural_pre_pass` fallow config gate — previously re-derived INSIDE the
 * gated section body itself (`gsd_run query config-get code_quality.fallow.*`),
 * which is circular/self-disabling the moment a section is gated on a fact
 * its own body computes (the same hazard `state:chunked-mode` /
 * `state:ui-phase-active` document for a compound condition). Fail-closed
 * default `false` for `enabled`/`mcp`, matching the pre-hoist bash resolver's
 * `2>/dev/null || echo "false"` fallback; `scope`/`profile` default to
 * `"phase"`/`"standard"` matching that same resolver's `|| echo` fallbacks.
 * `maxCrap` mirrors the step body's profile->threshold mapping (minimal=50,
 * strict=15, else standard=30) so the step file never has to re-derive it.
 */
function detectFallowConfig(ctx) {
    const enabled = readConfigJsonValue(ctx, ['code_quality', 'fallow', 'enabled']) === true;
    const rawScope = readConfigJsonValue(ctx, ['code_quality', 'fallow', 'scope']);
    const scope = typeof rawScope === 'string' && rawScope ? rawScope : 'phase';
    const rawProfile = readConfigJsonValue(ctx, ['code_quality', 'fallow', 'profile']);
    const profile = typeof rawProfile === 'string' && rawProfile ? rawProfile : 'standard';
    const mcp = readConfigJsonValue(ctx, ['code_quality', 'fallow', 'mcp']) === true;
    const maxCrap = profile === 'minimal' ? 50 : profile === 'strict' ? 15 : 30;
    return { enabled, scope, profile, mcp, maxCrap };
}
/**
 * `state:git-create-tag` ground truth (#2994): resolves `complete-milestone.md`'s
 * `git_tag` step config gate — previously re-derived INSIDE a `<config-check>`
 * sub-tag at the top of the step itself (`gsd-tools.cjs query config-get
 * git.create_tag 2>/dev/null || echo "true"`), gating the step's OWN inclusion
 * on a fact only that same step computed. Fail-OPEN default `true` (an unset
 * or missing `git.create_tag` key means "create the tag"), matching the
 * pre-hoist resolver's `|| echo "true"` fallback exactly — this is
 * deliberately the inverse polarity of `detectFallowConfig`'s fail-closed
 * default, mirroring the two source resolvers' own opposite defaults.
 */
function detectGitCreateTag(ctx) {
    return readConfigJsonValue(ctx, ['git', 'create_tag']) !== false;
}
/**
 * `git.repo_tagging` ground truth (#5706, epic #3628): the milestone tagging
 * mode exposed to `complete-milestone.md`. Only the documented `per_repo`
 * opts in; an absent key or any other stored value reads as the default
 * `single` (today's behavior), matching `loadConfig`'s resolution.
 */
function detectRepoTagging(ctx) {
    return readConfigJsonValue(ctx, ['git', 'repo_tagging']) === 'per_repo' ? 'per_repo' : 'single';
}
/**
 * The configured `planning.sub_repos` (#5706): an array of non-empty repo
 * names, possibly empty. A legacy top-level `sub_repos` is honored when the
 * nested key is absent, the same flat-then-nested order `loadConfig` applies.
 * Non-string members are dropped; any degraded read yields `[]`.
 */
function detectSubRepos(ctx) {
    const nested = readConfigJsonValue(ctx, ['planning', 'sub_repos']);
    const raw = nested !== undefined ? nested : readConfigJsonValue(ctx, ['sub_repos']);
    if (!Array.isArray(raw))
        return [];
    return raw.filter((name) => typeof name === 'string' && name.trim() !== '');
}
/**
 * `state:phase-mvp-mode` ground truth (design doc §Behavior table: ROADMAP.md
 * `**Mode:** mvp` for the CURRENT phase). Bounded, non-throwing — an absent
 * `phaseNumber`, an absent ROADMAP.md, an absent phase heading, or a phase
 * section with no `**Mode:**` line (or a `**Mode:**` value other than the
 * literal `mvp` token, case-insensitively) all degrade to `false` (D11; "a
 * phase with no `**Mode:**` line and an absent ROADMAP are both false, but
 * neither may throw"). Self-contained rather than reusing `phase.cts`'s
 * private `getRoadmapModeForPhase` (unexported, and importing it here would
 * be a cross-module surface change outside this task's scope) — but derived
 * from the SAME extraction primitives (`extractCurrentMilestone`,
 * `PHASE_NUMBER_TOKEN_SOURCE`-adjacent `escapeRegex`) already used by this
 * file's own `cmdInitProgress` MVP-heading scan, so it is not a second
 * ROADMAP-heading parser invented from scratch.
 */
function detectPhaseMvpMode(ctx, phaseNumber) {
    if (!phaseNumber)
        return false;
    try {
        const roadmapPath = node_path_1.default.join(planningDir(ctx), 'ROADMAP.md');
        if (!node_fs_1.default.existsSync(roadmapPath))
            return false;
        const rawContent = node_fs_1.default.readFileSync(roadmapPath, 'utf-8');
        const content = extractCurrentMilestone(rawContent, ctx);
        const escapedPhase = (0, pattern_cjs_1.escapeRegex)(phaseNumber);
        // #4906 Phase 5 (#4984): NOT migrated onto phaseHeadingPrefixSrcFor — same
        // out-of-scope reasoning as roadmapPhaseMatchesExactPrefix above (only the
        // five buildPhaseHeadingScanRegex sites in init.cts/milestone.cts are this
        // phase's owned migration); a direct selector call here would have added
        // a fourth uncounted ANY_BRACKET consumer to init.cts's pinned
        // tests/adr-612-bracket-heading-selection.test.cjs census.
        // phase-id-owner: deliberately unmigrated (#4984 revert) — see comment above.
        const phaseHeader = new RegExp(`#{2,4}\\s*Phase\\s+${escapedPhase}(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:`, 'i');
        const headerMatch = content.match(phaseHeader);
        if (!headerMatch || headerMatch.index === undefined)
            return false;
        const sectionStart = headerMatch.index;
        const rest = content.slice(sectionStart + headerMatch[0].length);
        const nextHeaderMatch = rest.match(/\n#{2,4}\s+Phase\s+\S/i);
        const sectionEnd = nextHeaderMatch
            ? sectionStart + headerMatch[0].length + nextHeaderMatch.index
            : content.length;
        const section = content.slice(sectionStart, sectionEnd);
        const modeMatch = section.match(/\*\*Mode:\*\*\s*([^\n]+)/i);
        return modeMatch ? modeMatch[1].trim().toLowerCase() === 'mvp' : false;
    }
    catch {
        return false;
    }
}
/**
 * `state:ui-phase-active` ground truth (#2994): whether the phase's active
 * `plan:pre` loop hooks include the `ui-phase` step (`capabilities/ui/
 * capability.json`'s `plan:pre` step, `ref.skill: "ui-phase"`, gated on
 * config `workflow.ui_phase`), OR the phase directory already contains a
 * `*-UI-SPEC.md` file. The disjunction is resolved to ONE boolean here —
 * same discipline as `chunkedMode` above — so the `when=` grammar never
 * sees an OR. Mirrors `cmdLoopRenderHooks`'s own registry/capability-state
 * setup (`src/loop-resolver.cts`) rather than reinventing a second loop-hook
 * resolution path. Bounded, non-throwing: any failure in loop-hook /
 * registry / capability-state resolution degrades that half of the OR to
 * `false`, never throws; the UI-SPEC file check is independently bounded.
 */
function detectUiPhaseActive(ctx, phaseInfo) {
    const cwd = ctx.projectRoot;
    let hasActiveUiStep = false;
    try {
        const config = loadConfig(ctx);
        const state = resolveCapabilityRuntimeState(ctx, undefined, config);
        const registry = loadRegistry({ includeInstalled: true, cwd, gsdHome: process.env['GSD_HOME'] });
        const capabilityStatesById = new Map();
        for (const cap of state.capabilities || []) {
            capabilityStatesById.set(cap.id, cap);
        }
        const resolved = resolveLoopHooks({ point: 'plan:pre', registry, config, cwd, capabilityStatesById });
        hasActiveUiStep = resolved.activeHooks.some((h) => h.kind === 'step' && h.ref?.skill === 'ui-phase');
    }
    catch {
        hasActiveUiStep = false;
    }
    let hasUiSpecFile = false;
    const rawDir = phaseInfo?.['directory'];
    if (typeof rawDir === 'string' && rawDir) {
        try {
            // Re-derive under planningDir(ctx)/phases/<basename> rather than trusting
            // rawDir's own absolute/relative-ness (callers mix both — see the #2376
            // comments elsewhere in this file), same technique as detectHasPriorPhases above.
            const dirName = node_path_1.default.basename(rawDir);
            const files = node_fs_1.default.readdirSync(node_path_1.default.join(planningDir(ctx), 'phases', dirName));
            // #3511-class: scope the raw listing to this phase dir before the
            // phase-numbered -UI-SPEC.md predicate, so a stray cross-phase
            // UI-SPEC file cannot flip this phase's ui-phase-active flag.
            const scopedFiles = scopeToPhase(files, dirName);
            hasUiSpecFile = scopedFiles.some((f) => f.endsWith('-UI-SPEC.md') || f === 'UI-SPEC.md');
        }
        catch {
            hasUiSpecFile = false;
        }
    }
    return hasActiveUiStep || hasUiSpecFile;
}
/**
 * Builds the `section_manifest` init-bundle field (#2932 Deliverable 2): resolves
 * {@link sectionManifest.InvocationFacts} from this invocation, loads the generated
 * manifest, and partitions it via the pure {@link sectionManifest.selectSections}
 * evaluator. Returns `null` on any degraded condition (missing/malformed artifact,
 * or an unexpected throw from the evaluator itself) — this field is additive and
 * optional, never load-bearing for dispatch (Hyrum's Law: 22 direct init-bundle
 * dependents must be unaffected by its absence).
 *
 * `flags` (D1-D5): built from `options`'s OWN keys, gated on VALUE TRUTHINESS
 * — not merely `!== undefined`. `parseNamedArgs` (src/command-arg-projection.cts)
 * never yields `undefined` for an absent flag of either kind: a value-flag's
 * absence is `null`, a booleanFlag's absence is `false`. An `undefined`-only
 * absence check therefore lets BOTH kinds of absent flag leak into `flags` as
 * present. A present value-flag is always a non-empty string, and a present
 * booleanFlag is always `true` — so skipping any falsy value (`undefined`,
 * `null`, `false`, `''`, `0`) is a safe, single-rule absence test for both
 * flag kinds; `--wave 0` still resolves to `true` via `booleanFlags`, so
 * truthiness never misclassifies a real invocation as absent. `Object.keys`
 * + a plain `new Set()` so a hostile option key (e.g. `constructor`) can
 * never leak via the prototype chain.
 *
 * `needsCodebaseMap` is not computed in this shared facts-assembly scope —
 * `isBrownfield && !hasCodebaseMap` is only meaningful for `new-project`
 * (`cmdInitNewProject` already computes both operands for its own result
 * object). Rather than recomputing it here (a second, divergence-prone
 * codebase-map scan) or widening every call site's positional signature,
 * callers that HAVE the fact pass it via the optional `overrides` param;
 * every other caller passes nothing and gets `undefined` (falsy per
 * `WHEN_PREDICATES`, never invented, never throws).
 */
function buildSectionManifestField(ctx, phaseInfo, options, workflow, overrides = {}) {
    const sections = loadSectionManifestSections(workflow);
    if (!sections)
        return null;
    const rawPhaseNumber = phaseInfo?.['phase_number'];
    const phaseNumber = typeof rawPhaseNumber === 'string'
        ? rawPhaseNumber
        : typeof rawPhaseNumber === 'number'
            ? String(rawPhaseNumber)
            : null;
    const flags = new Set();
    for (const key of Object.keys(options)) {
        if (!options[key])
            continue;
        flags.add(`--${key}`);
    }
    // `state:chunked-mode` (#2993) is a disjunction — `--chunked` flag OR
    // `.planning/config.json` `workflow.plan_chunked` — resolved to ONE
    // boolean HERE, in fact computation, never in the `when=` grammar itself
    // (WHEN_PREDICATES['state:chunked-mode'] reads only `facts.chunkedMode`).
    // That separation is what keeps ADR-1671:69's Greenspun guard intact: the
    // grammar still sees exactly one atom with no operator.
    const chunkedMode = flags.has('--chunked') || readConfigJsonBoolean(ctx, ['workflow', 'plan_chunked']);
    const facts = {
        flags,
        phaseNumber,
        hasPriorPhases: detectHasPriorPhases(ctx, phaseInfo),
        // #4977: `workflow.use_worktrees` defaults ON, so this fact must come from
        // the #3972 owner `query dispatch-isolation` and the isolation guard
        // already share — not `readConfigJsonBoolean`, whose absent ⇒ false
        // polarity (right for the opt-in keys around it) excluded the quick
        // pre-dispatch plan commit while the executor was still dispatched
        // isolated. The ladder also brings root→workstream inheritance along.
        worktreesEnabled: !worktreesOptedOut(ctx),
        phaseMvpMode: detectPhaseMvpMode(ctx, phaseNumber),
        needsCodebaseMap: overrides.needsCodebaseMap,
        chunkedMode,
        uiPhaseActive: overrides.uiPhaseActive,
        fallowEnabled: overrides.fallowEnabled,
        gitCreateTag: overrides.gitCreateTag,
        planStrategyConverge: overrides.planStrategyConverge,
        reviewerInstancesConfigured: overrides.reviewerInstancesConfigured,
        autoAdvanceActive: overrides.autoAdvanceActive,
        isMonorepo: overrides.isMonorepo,
        nextChannel: overrides.nextChannel,
        workstreamActive: overrides.workstreamActive,
        flatMode: overrides.flatMode,
    };
    try {
        const selection = sectionManifest.selectSections(sections, facts);
        const readById = new Map(sections.map((s) => [s.id, s.read]));
        return {
            workflow,
            included: selection.included,
            excluded: selection.excluded,
            read: selection.included
                .map((id) => readById.get(id))
                .filter((p) => typeof p === 'string'),
        };
    }
    catch {
        return null;
    }
}
/**
 * #3216 review Finding 1: `getMilestoneInfo(ctx).value` unwrap-and-cast was
 * repeated identically (comment included) at five init call sites — factored
 * out once so the cast and its `?? {}` "no milestone resolved" fallback live
 * in exactly one place. Behavior-preserving: same call, same fallback, same
 * cast, for every caller.
 */
function milestoneRecord(ctx) {
    return (getMilestoneInfo(ctx).value ?? {});
}
/**
 * #4683 — threat IDs claimed by more than one of the phase's live PLAN files.
 * `scanPhasePlans().planFiles` is the right input set twice over: it excludes
 * derivative files (OUTLINE / PLAN-REVIEW / pre-bounce) AND `status: superseded`
 * plans (#2349) — a superseded plan's IDs were deliberately reassigned to its
 * replacement, so they must not hold against it. The per-document row parse is
 * planDocument.extractThreatRegisterIds; only `<threat_model>` register rows
 * count, and the reserved `T-{phase}-SC` shape is excluded there by grammar
 * (every plan keeps that row by design). A missing/unreadable phase directory
 * degrades to "no duplicates" — planning a brand-new phase has nothing to
 * collide with.
 */
function findDuplicateThreatIds(ctx, phaseDirRel) {
    const cwd = ctx.projectRoot;
    if (!phaseDirRel)
        return [];
    const phaseDir = node_path_1.default.join(cwd, phaseDirRel);
    let planFiles;
    try {
        planFiles = scanPhasePlans(phaseDir).planFiles;
    }
    catch {
        return [];
    }
    const owners = new Map();
    for (const planFile of planFiles) {
        let content;
        try {
            content = node_fs_1.default.readFileSync(node_path_1.default.join(phaseDir, planFile), 'utf-8');
        }
        catch {
            continue;
        }
        for (const id of planDocument.extractThreatRegisterIds(content)) {
            const claimed = owners.get(id);
            if (claimed) {
                if (!claimed.includes(planFile))
                    claimed.push(planFile);
            }
            else {
                owners.set(id, [planFile]);
            }
        }
    }
    return [...owners.entries()]
        .filter(([, claims]) => claims.length > 1)
        .map(([id, plans]) => ({ id, plans: [...plans].sort() }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
/**
 * A resolved-config flag for an init payload. A section the config marks as a present
 * non-object removes its projections (#5096), so an absent flag reads as `false` here
 * rather than surfacing as a dropped JSON key.
 */
function flagOrFalse(config, key) {
    const value = config[key];
    return value === undefined ? false : value;
}
function cmdInitExecutePhase(ctx, phase, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitExecutePhase');
    const cwd = ctx.projectRoot;
    if (!phase) {
        error('phase required for init execute-phase');
    }
    const config = loadConfig(ctx);
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    // #3216: getMilestoneInfo now returns a ScopedResult — `.value` carries the
    // MilestoneInfo (or null on any non-COMPLETE scope). NOT display-only: when
    // `branching_strategy === 'milestone'`, `milestone['version']`/`['name']`
    // below feed `branch_name` construction (see the milestone_branch_template
    // branch below), so an unresolved milestone changes the constructed branch
    // name, not merely what gets printed. bracket-access below naturally reads
    // `undefined` when unresolved; the `milestone_version`/`milestone_name`
    // output fields below coerce that to an explicit `null` (#3216 review
    // Finding 2) so the key is never silently omitted from the JSON bundle.
    const milestone = milestoneRecord(ctx);
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    phaseInfo = applyRoadmapFallback(phaseInfo, roadmapPhase, (rp) => {
        const phaseName = rp['phase_name'];
        return {
            found: true,
            directory: null,
            phase_number: rp['phase_number'],
            phase_name: phaseName,
            phase_slug: slugifyPhaseName(phaseName),
            plans: [],
            summaries: [],
            incomplete_plans: [],
            halted_plans: [],
            blocked_by: {},
            runnable_plans: [],
            has_research: false,
            has_context: false,
            has_verification: false,
            has_reviews: false,
        };
    });
    // #4731: multiline-aware — the Requirements field may hard-wrap, so the
    // value is extracted past the line break before the ID scan.
    const phaseSection = roadmapPhase?.['section'];
    const reqLine = phaseSection
        ? roadmapParser.extractPhaseFieldMultiline(phaseSection, 'Requirements')
        : null;
    const reqExtracted = reqLine
        ? reqLine.replace(/[\[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean).join(', ')
        : null;
    const phase_req_ids = reqExtracted && reqExtracted !== 'TBD' ? reqExtracted : null;
    // #3188: these paths are null when the file is absent, matching the contract
    // the conditional sibling fields (context_path, patterns_path, ...) already
    // honour and that ultraplan-phase.md / execute-phase.md gate on. Hoisted so
    // the existence check and the emitted path share one source of truth.
    const statePath = node_path_1.default.join(planningDir(ctx), 'STATE.md');
    const roadmapPath = node_path_1.default.join(planningDir(ctx), 'ROADMAP.md');
    const requirementsPath = node_path_1.default.join(planningDir(ctx), 'REQUIREMENTS.md');
    // #4683: computed once — see the threat_id_duplicates fields in the payload.
    const threatIdDuplicates = findDuplicateThreatIds(ctx, phaseInfo?.['directory']);
    const result = {
        executor_model: resolveModelInternal(ctx, 'gsd-executor'),
        verifier_model: resolveModelInternal(ctx, 'gsd-verifier'),
        tdd_mode: options['tdd'] || Boolean(config.tdd_mode) || false,
        commit_docs: flagOrFalse(config, 'commit_docs'),
        sub_repos: config.sub_repos,
        parallelization: config.parallelization,
        context_window: config.context_window,
        branching_strategy: config.branching_strategy,
        phase_branch_template: config.phase_branch_template,
        milestone_branch_template: config.milestone_branch_template,
        verifier_enabled: flagOrFalse(config, 'verifier'),
        phase_found: !!phaseInfo,
        // #2376: absolute (anchored on cwd/project_root), not orchestrator-cwd-relative —
        // a spawned subagent's own cwd may differ from the orchestrator's.
        phase_dir: phaseInfo?.['directory']
            ? toPosixPath(node_path_1.default.join(cwd, phaseInfo['directory']))
            : null,
        phase_number: phaseInfo?.['phase_number'] || null,
        // #4748: the disk path hands back the directory's padded number (`03A`)
        // but the ROADMAP fallback above hands back the heading's bare one (`3A`),
        // and execute-phase.md's review lookup needs the padded form for
        // `{PADDED}-REVIEW.md`. It used to re-pad in shell with `printf "%02d"`,
        // which cannot pad a letter id and reads an already-padded `08` as octal.
        // Emit the canonical normalization, as the plan-phase/code-review inits do.
        padded_phase: phaseInfo?.['phase_number'] ? normalizePhaseName(phaseInfo['phase_number']) : null,
        // #3171: prefer the ROADMAP's curated display name for `phase_name`. When
        // the phase directory already exists on disk, the disk-lookup path
        // (searchPhaseInDir) derives phase_name from the directory-name remainder
        // — itself an already-slugified value (`phase.add` writes `${num}-${slug}`
        // dirs), so phase_name and phase_slug come out byte-identical. An
        // orchestrator wiring this field into `state begin-phase --name` then
        // lands a raw slug in STATE.md's current_phase_name. The ROADMAP carries
        // the human-curated display name (`### Phase N: <Name>`); prefer it,
        // matching the no-disk fallback above. phase_slug stays disk-derived — it
        // correctly feeds branch-name construction below and is unchanged here.
        phase_name: resolvePhaseDisplayName(phaseInfo, roadmapPhase),
        phase_slug: phaseInfo?.['phase_slug'] || null,
        phase_req_ids,
        plans: phaseInfo?.['plans'] || [],
        summaries: phaseInfo?.['summaries'] || [],
        incomplete_plans: phaseInfo?.['incomplete_plans'] || [],
        plan_count: phaseInfo?.['plans']?.length || 0,
        incomplete_count: phaseInfo?.['incomplete_plans']?.length || 0,
        // #4683: cross-plan threat-ID collisions (gap-closure plans renumbering
        // from T-{phase}-01 again). execute-phase.md hard-stops on a non-empty
        // list BEFORE any dispatch — SECURITY.md rows and VALIDATION.md's Threat
        // Ref column key on this ID, so a reused ID is ambiguous downstream.
        threat_id_duplicates: threatIdDuplicates,
        threat_id_duplicate_count: threatIdDuplicates.length,
        // #2830: the halt-aware view, forwarded from the shared computation in
        // phase-locator. Additive — `incomplete_plans`/`incomplete_count` above keep
        // their exact name, type and semantics. Without this passthrough the shared
        // truth is computed and then dropped at this consumer, which is the path the
        // issue reports as regressed.
        halted_plans: phaseInfo?.['halted_plans'] || [],
        blocked_by: phaseInfo?.['blocked_by'] || {},
        runnable_plans: phaseInfo?.['runnable_plans'] || [],
        runnable_count: phaseInfo?.['runnable_plans']?.length || 0,
        branch_name: config.branching_strategy === 'phase' && phaseInfo
            ? renderPhaseBranchName(config.phase_branch_template.replace('{project}', config.project_code || ''), phaseInfo['phase_number'], phaseInfo['phase_slug'])
            : config.branching_strategy === 'milestone'
                ? config.milestone_branch_template
                    .replace('{milestone}', milestone['version'] ?? '')
                    .replace('{slug}', generateSlugInternal(milestone['name']) || 'milestone')
                : null,
        milestone_version: milestone['version'] ?? null,
        milestone_name: milestone['name'] ?? null,
        milestone_slug: generateSlugInternal(milestone['name']),
        state_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        config_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'config.json')),
        // #2376: emit absolute paths — see comment above on phase_dir.
        // #3188: null when the file is absent (parity with patterns_path/context_path).
        state_path: node_fs_1.default.existsSync(statePath) ? toPosixPath(statePath) : null,
        roadmap_path: node_fs_1.default.existsSync(roadmapPath) ? toPosixPath(roadmapPath) : null,
        // #4456 correction: an isolated review pass initially "fixed" this to
        // planningDir(cwd, null) on the assumption that config.json is shared
        // like PROJECT.md (workstream-flag.md's directory diagram marks it
        // `# Shared`) — but ADR-0006's own tests (tests/init.test.cjs, "init
        // handlers honor GSD_WORKSTREAM") assert config_path IS workstream-scoped
        // for execute-phase/new-project/new-milestone/progress, and gsd-test
        // caught the regression immediately. The diagram is stale for
        // config.json specifically (same class of staleness already found for
        // `milestones/` during the #4455 follow-up) — reverted to the
        // workstream-aware planningDir(ctx), matching the established,
        // ADR-governed, tested contract.
        config_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'config.json')),
        // #2376: execute-phase.md's verify_phase_goal step reads this instead of
        // hardcoding '.planning/REQUIREMENTS.md' into the gsd-verifier spawn prompt.
        requirements_path: node_fs_1.default.existsSync(requirementsPath) ? toPosixPath(requirementsPath) : null,
    };
    if (options['validate']) {
        try {
            const statePath = node_path_1.default.join(planningDir(ctx), 'STATE.md');
            const stateContent = (0, shell_command_projection_cjs_1.platformReadSync)(statePath);
            if (stateContent !== null) {
                result['state_validation_ran'] = true;
                const stateWarnings = [];
                if (phaseInfo?.['directory'] && node_fs_1.default.existsSync(node_path_1.default.join(cwd, phaseInfo['directory']))) {
                    const diskPlans = listPhasePlanFiles(node_path_1.default.join(cwd, phaseInfo['directory'])).length;
                    const totalPlansInPhase = (0, state_transition_cjs_1.readRecordedPlanTotal)(stateContent);
                    if (totalPlansInPhase !== null && diskPlans !== totalPlansInPhase) {
                        stateWarnings.push(`Plan count mismatch: STATE.md says ${totalPlansInPhase}, disk has ${diskPlans}`);
                    }
                }
                result['state_warnings'] = stateWarnings;
            }
        }
        catch {
            /* intentionally empty */
        }
    }
    // #2932/#2992 (Phase 5/6.1): additive, optional field — degrades to null, never throws.
    result['section_manifest'] = buildSectionManifestField(ctx, phaseInfo, options, 'execute-phase');
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitPlanPhase(ctx, phase, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitPlanPhase');
    const cwd = ctx.projectRoot;
    if (!phase) {
        error('phase required for init plan-phase');
    }
    const config = loadConfig(ctx);
    // #2056/#2104: foreign-prefixed queries must not collapse to numeric phases.
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    phaseInfo = applyRoadmapFallback(phaseInfo, roadmapPhase, (rp) => {
        const phaseName = rp['phase_name'];
        return {
            found: true,
            directory: null,
            phase_number: rp['phase_number'],
            phase_name: phaseName,
            phase_slug: slugifyPhaseName(phaseName),
            plans: [],
            summaries: [],
            incomplete_plans: [],
            has_research: false,
            has_context: false,
            has_verification: false,
            has_reviews: false,
        };
    });
    // #4731: multiline-aware — the Requirements field may hard-wrap, so the
    // value is extracted past the line break before the ID scan.
    const phaseSection = roadmapPhase?.['section'];
    const reqLine = phaseSection
        ? roadmapParser.extractPhaseFieldMultiline(phaseSection, 'Requirements')
        : null;
    const reqExtracted = reqLine
        ? reqLine.replace(/[\[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean).join(', ')
        : null;
    const phase_req_ids = reqExtracted && reqExtracted !== 'TBD' ? reqExtracted : null;
    const phaseDirPlan = phaseInfo?.['directory'] || null;
    const phaseNumberPlan = phaseInfo?.['phase_number'] || null;
    const phaseNamePlan = resolvePhaseDisplayName(phaseInfo, roadmapPhase);
    const rawProjectCodePlan = config.project_code || '';
    let expectedPhaseDirPlan = null;
    const namingContextPlan = phaseDirectoryContext(config);
    const customNamingPlan = customPhaseQuery(phase, namingContextPlan) !== null;
    if ((!phaseDirPlan || customNamingPlan) && phaseNumberPlan && phaseNamePlan) {
        const paddedNum = normalizePhaseName(phaseNumberPlan);
        const expectedName = roadmapPhase?.['phase_name'] || phaseNamePlan;
        const slug = (generateSlugInternal(expectedName) || '').substring(0, 60);
        if (slug) {
            const dirName = phaseDirectoryName(customPhaseQuery(phaseNumberPlan, namingContextPlan) ? phaseNumberPlan : paddedNum, slug, rawProjectCodePlan);
            // #2376: absolute — see comment on phase_dir below.
            expectedPhaseDirPlan = toPosixPath(node_path_1.default.join(planningPaths(ctx).phases, dirName));
        }
    }
    const granularityOverride = options['granularity'];
    assertValidGranularityOverride(granularityOverride, error);
    // #4683: computed once — see the threat_id_duplicates fields in the payload.
    const threatIdDuplicatesPlan = findDuplicateThreatIds(ctx, phaseDirPlan);
    const granularity = resolveGranularityInternal(ctx, 'planning', granularityOverride || undefined);
    // #3188: see cmdInitExecutePhase — null when absent, parity with the
    // conditional sibling fields in this same result object.
    const statePath = node_path_1.default.join(planningDir(ctx), 'STATE.md');
    const roadmapPath = node_path_1.default.join(planningDir(ctx), 'ROADMAP.md');
    const requirementsPath = node_path_1.default.join(planningDir(ctx), 'REQUIREMENTS.md');
    const result = {
        researcher_model: resolveModelInternal(ctx, 'gsd-phase-researcher'),
        planner_model: resolveModelInternal(ctx, 'gsd-planner'),
        checker_model: resolveModelInternal(ctx, 'gsd-plan-checker'),
        tdd_mode: options['tdd'] || Boolean(config.tdd_mode) || false,
        granularity,
        research_enabled: flagOrFalse(config, 'research'),
        plan_checker_enabled: flagOrFalse(config, 'plan_checker'),
        nyquist_validation_enabled: flagOrFalse(config, 'nyquist_validation'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        text_mode: flagOrFalse(config, 'text_mode'),
        auto_advance: !!(config.auto_advance),
        auto_chain_active: !!(config._auto_chain_active),
        mode: config.mode || 'interactive',
        phase_found: !!phaseInfo,
        // #2376: absolute (anchored on cwd/project_root) — path.join(cwd, phaseDirPlan)
        // handed to a spawned subagent must resolve regardless of that subagent's own cwd.
        // phaseDirPlan itself stays relative — phase_status below still joins it against cwd.
        phase_dir: phaseDirPlan ? toPosixPath(node_path_1.default.join(cwd, phaseDirPlan)) : null,
        expected_phase_dir: expectedPhaseDirPlan,
        phase_number: phaseNumberPlan,
        phase_name: phaseNamePlan,
        phase_slug: phaseInfo?.['phase_slug'] || null,
        padded_phase: phaseNumberPlan ? normalizePhaseName(phaseNumberPlan) : null,
        phase_req_ids,
        // #5060: Phase Status Module — the single owner of "what state is phase P
        // in?" (ADR-5057 §1/§2).
        phase_status: phaseDirPlan
            ? (0, phase_status_cjs_1.toDisplayLabel)((0, phase_status_cjs_1.phaseStatus)(node_path_1.default.join(cwd, phaseDirPlan), { convention: resolvePhaseIdConvention(ctx) }).value.status, { pendingWord: 'Pending' })
            : 'Pending',
        has_research: phaseInfo?.['has_research'] || false,
        has_context: phaseInfo?.['has_context'] || false,
        // #4014 (epic #3473 B4-unreadable): additive scope signal adjacent to
        // has_context — SCOPE.COMPLETE by default (no phase directory to read is
        // a genuine, not-unreadable answer), overwritten below to whatever
        // findContextMdIn(phaseDirFull) reports once a directory is known.
        context_scope: SCOPE.COMPLETE,
        has_reviews: phaseInfo?.['has_reviews'] || false,
        has_plans: (phaseInfo?.['plans']?.length || 0) > 0,
        plan_count: phaseInfo?.['plans']?.length || 0,
        // #4683: the same cross-plan threat-ID duplicate list execute-phase gates
        // on, surfaced at PLAN time so the checker/reviewer catches the collision
        // before the plans are approved — not just before execution.
        threat_id_duplicates: threatIdDuplicatesPlan,
        threat_id_duplicate_count: threatIdDuplicatesPlan.length,
        planning_exists: node_fs_1.default.existsSync(planningDir(ctx)),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        // #2376: absolute — see comment on phase_dir above.
        // #3188: null when the file is absent (parity with patterns_path below).
        state_path: node_fs_1.default.existsSync(statePath) ? toPosixPath(statePath) : null,
        roadmap_path: node_fs_1.default.existsSync(roadmapPath) ? toPosixPath(roadmapPath) : null,
        requirements_path: node_fs_1.default.existsSync(requirementsPath) ? toPosixPath(requirementsPath) : null,
        // #5629: the phase SPEC (plan-phase lifts its Edge Coverage from it; no workflow globs for it).
        ...phaseSpecFacts(phaseInfo?.['directory'] ? node_path_1.default.join(cwd, phaseInfo['directory']) : null),
        patterns_path: null,
    };
    if (phaseInfo?.['directory']) {
        const phaseDirFull = node_path_1.default.join(cwd, phaseInfo['directory']);
        // #4014 (epic #3473 B4-unreadable): findContextMdIn's directory-string
        // form never throws, so this can record the real scope BEFORE the
        // pre-existing `fs.readdirSync(phaseDirFull)` immediately below
        // (unchanged) throws on the same unreadable directory and is caught
        // exactly as before — additive only, the failure control-flow for
        // context_path/research_path/etc. is untouched.
        result['context_scope'] = findContextMdIn(phaseDirFull).scope;
        try {
            const files = node_fs_1.default.readdirSync(phaseDirFull);
            const phaseDirName = node_path_1.default.basename(phaseDirFull);
            // #3511 BLOCKER-3: scope the raw listing to THIS phase's own artifacts
            // before any bare `.find()` predicate runs, so a `04-UAT.md` (or
            // `04-RESEARCH.md`/`04-REVIEWS.md`/`04-PATTERNS.md`) sitting in phase
            // 03's directory cannot win a phase-03 lookup — the same
            // `isPhaseArtifact` membership rule `resolveVerificationFile` already
            // applies via `phaseDirName` below. `findContextMdIn` is passed the
            // scoped array (rather than the raw directory path) so this call site
            // alone is scoped; its other call sites are unaffected.
            const scopedFiles = scopeToPhase(files, phaseDirName);
            const contextFile = findContextMdIn(scopedFiles);
            if (contextFile) {
                result['context_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, contextFile));
            }
            const researchFile = scopedFiles.find((f) => f.endsWith('-RESEARCH.md') || f === 'RESEARCH.md');
            if (researchFile) {
                result['research_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, researchFile));
            }
            // #3473 F2: routed through the shared resolver — readdir order is
            // filesystem-dependent, so the prior hand-rolled `.find()` could pick
            // either file when a phase held both a canonical report and an ad-hoc
            // `-CORRECTION-VERIFICATION.md` worksheet (#3357).
            // #3492: pin selection to THIS phase's own token so a stray cross-phase
            // or sentinel-numbered canonically-shaped file cannot outrank this
            // phase's own (possibly non-canonical) report.
            const phaseToken = extractPhaseToken(phaseDirName);
            const verificationFile = resolveVerificationFile(files, {
                allowBare: true,
                phaseToken,
                phaseDirName,
            });
            if (verificationFile) {
                result['verification_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, verificationFile));
            }
            // #3518: routed through the shared UAT resolver — the prior hand-rolled
            // `.find()` over unsorted readdir order had no phase check and no
            // ordering, so a stray cross-phase 02-UAT.md could become this phase's
            // uat_path, filesystem-dependently. Pinned to this phase's own token
            // (same rule as verification_path above), and phase-scoped via
            // phaseDirName (#3511) so the alphabetically-first fallback tier also
            // excludes cross-phase strays.
            const uatFile = resolveUatFile(files, {
                allowBare: true,
                phaseToken,
                phaseDirName,
            });
            if (uatFile) {
                result['uat_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, uatFile));
            }
            const reviewsFile = scopedFiles.find((f) => f.endsWith('-REVIEWS.md') || f === 'REVIEWS.md');
            if (reviewsFile) {
                result['reviews_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, reviewsFile));
            }
            const patternsFile = scopedFiles.find((f) => f.endsWith('-PATTERNS.md') || f === 'PATTERNS.md');
            if (patternsFile) {
                result['patterns_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, patternsFile));
            }
        }
        catch (err) {
            // #3885 (ADR-3473 §8.5): this branch means `phaseInfo['directory']` was
            // set (the phase was already resolved to an on-disk directory) yet
            // `readdirSync` still failed — ENOENT here would be a genuine race
            // (the directory vanished between resolution and this read) and stays
            // a silent degrade like the prior behavior; any other errno
            // (EACCES/EIO/...) is an unreadable-not-absent directory and must be
            // named, or every conditional field this block sets (context_path,
            // research_path, verification_path, uat_path, reviews_path,
            // patterns_path) silently reads as "none of these exist".
            const code = err?.code;
            if (code !== 'ENOENT') {
                result['context_read_error'] =
                    `Could not read phase directory ${formatDiagnosticToken(phaseDirFull)}: ${formatDiagnosticToken(err?.message ?? String(err))}`;
            }
        }
    }
    if (options['validate']) {
        try {
            const statePath = node_path_1.default.join(planningDir(ctx), 'STATE.md');
            const stateContent = (0, shell_command_projection_cjs_1.platformReadSync)(statePath);
            if (stateContent !== null) {
                const stateWarnings = [];
                result['state_validation_ran'] = true;
                const totalPlansInPhase = (0, state_transition_cjs_1.readRecordedPlanTotal)(stateContent);
                if (totalPlansInPhase !== null &&
                    phaseInfo &&
                    totalPlansInPhase !==
                        (phaseInfo['plans']?.length || 0)) {
                    stateWarnings.push(`Plan count mismatch: STATE.md says ${totalPlansInPhase}, disk has ${phaseInfo['plans']?.length || 0}`);
                }
                result['state_warnings'] = stateWarnings;
            }
        }
        catch {
            /* intentionally empty */
        }
    }
    // #2992 (Phase 6.1): additive, optional field — degrades to null, never throws.
    result['section_manifest'] = buildSectionManifestField(ctx, phaseInfo, options, 'plan-phase');
    // #2401: prior-phase verify commands, surfaced UNGATED — additive field, never
    // conditioned on context_window. Before this, the planner only inherited
    // prior-phase verify-command context when context_window >= 500000, so at
    // lower context windows it re-invented (and mis-resolved) the command. The
    // harvest already degrades to `{commands: [], readError}` rather than
    // throwing; the try/catch is defense-in-depth so init never breaks on this.
    let priorVerifyCommands = [];
    try {
        // #2401 review fix: harvestPriorVerifyCommands accepts a phase-id token
        // (string) directly, so a decimal phase like '2.1' is no longer silently
        // dropped by `Number('2.1')` producing a value the old `number`-only
        // parameter mishandled for lettered/decimal tokens.
        if (phaseNumberPlan !== null) {
            priorVerifyCommands = harvestPriorVerifyCommands({
                planningDir: planningPaths(ctx).phases,
                beforePhase: phaseNumberPlan,
            }).commands;
        }
    }
    catch {
        priorVerifyCommands = [];
    }
    result['prior_verify_commands'] = priorVerifyCommands;
    output(withProjectRoot(ctx, result), raw);
}
// #4040: shared partial-init discriminator for the init.progress / init.resume /
// init.new-project payloads. A bootstrap interrupted before the core quartet
// (PROJECT.md / REQUIREMENTS.md / ROADMAP.md / STATE.md) all landed is a
// DISTINCT routing state from "new project" and from "between milestones";
// pre-#4040 the payloads could not express it, so progress.md mis-routed it to
// Route F and resume-project.md offered STATE.md reconstruction.
//
// Negative-space guard: `milestone.complete` archives ROADMAP.md (and
// REQUIREMENTS.md) but always leaves MILESTONES.md behind — so MILESTONES.md
// present proves missing core files are archival (between-milestones), never an
// unfinished bootstrap. REQUIREMENTS.md is written by new-project BEFORE
// ROADMAP/STATE, so its absence also proves init never finished.
function buildInitCompletenessFields(ctx) {
    const dir = planningDir(ctx);
    const planningExists = node_fs_1.default.existsSync(dir);
    const requirementsExists = node_fs_1.default.existsSync(node_path_1.default.join(dir, 'REQUIREMENTS.md'));
    const milestonesExists = node_fs_1.default.existsSync(node_path_1.default.join(dir, 'MILESTONES.md'));
    // #4455 follow-up (code-review finding): PROJECT.md is shared across
    // workstreams (see cmdInitCompleteMilestone's projectPath comment for the
    // full evidence) — checked at planningRoot(ctx), never the workstream-scoped
    // `dir`, so a workstream whose own REQUIREMENTS/ROADMAP/STATE are all
    // present isn't wrongly reported incomplete just because the shared
    // PROJECT.md isn't ALSO duplicated under its own directory.
    const coreComplete = node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')) &&
        requirementsExists &&
        node_fs_1.default.existsSync(node_path_1.default.join(dir, 'ROADMAP.md')) &&
        node_fs_1.default.existsSync(node_path_1.default.join(dir, 'STATE.md'));
    return {
        planning_exists: planningExists,
        requirements_exists: requirementsExists,
        milestones_exists: milestonesExists,
        init_incomplete: planningExists && !coreComplete && !milestonesExists,
    };
}
function cmdInitNewProject(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitNewProject');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    // #4976: probe the GSD-owned store the config loader resolves
    // (`GSD_HOME || homedir()`), so these flags agree with config-new-project's
    // key probes in the same /gsd-new-project run.
    const gsdHome = process.env['GSD_HOME'] || node_os_1.default.homedir();
    const braveKeyFile = node_path_1.default.join(gsdHome, '.gsd', 'brave_api_key');
    const hasBraveSearch = !!(process.env['BRAVE_API_KEY'] || node_fs_1.default.existsSync(braveKeyFile));
    const firecrawlKeyFile = node_path_1.default.join(gsdHome, '.gsd', 'firecrawl_api_key');
    const hasFirecrawl = !!(process.env['FIRECRAWL_API_KEY'] || node_fs_1.default.existsSync(firecrawlKeyFile));
    const exaKeyFile = node_path_1.default.join(gsdHome, '.gsd', 'exa_api_key');
    const hasExaSearch = !!(process.env['EXA_API_KEY'] || node_fs_1.default.existsSync(exaKeyFile));
    const hasCode = hasCodeFilesInternal(cwd);
    const hasPackageFile = hasPackageFileInternal(ctx);
    const isBrownfield = hasCode || hasPackageFile;
    const codebaseMapFiles = listCodebaseMapFiles(ctx);
    const hasCodebaseMap = codebaseMapFiles.length === REQUIRED_CODEBASE_MAP_FILES.length;
    const result = {
        researcher_model: resolveModelInternal(ctx, 'gsd-project-researcher'),
        synthesizer_model: resolveModelInternal(ctx, 'gsd-research-synthesizer'),
        roadmapper_model: resolveModelInternal(ctx, 'gsd-roadmapper'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        // #4040: partial-init discriminator (see buildInitCompletenessFields).
        // Spread BEFORE this literal's own planning_exists so the existing
        // root-scoped (`pathExistsInternal(cwd, '.planning')`) semantics for that
        // one key stay byte-identical for existing consumers.
        ...buildInitCompletenessFields(ctx),
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        has_codebase_map: hasCodebaseMap,
        planning_exists: pathExistsInternal(ctx, '.planning'),
        has_existing_code: hasCode,
        has_package_file: hasPackageFile,
        is_brownfield: isBrownfield,
        // #4458: new-project.md's Step 5.1 (Sub-Repo Detection) used to run its own
        // narrower `find ... -exec test -d "{}/.git"` predicate, which requires
        // .git to be a DIRECTORY and so silently excluded linked git worktree
        // children (.git is a FILE there). detectSubRepos already handled this
        // correctly (fs.existsSync, not isDirectory) but had zero callers anywhere
        // in the codebase — reused here instead of leaving the workflow to
        // maintain its own duplicate, narrower detection logic.
        sub_repos_detected: coreUtils.detectSubRepos(ctx),
        needs_codebase_map: isBrownfield && !hasCodebaseMap,
        ...getInitGitState(ctx),
        brave_search_available: hasBraveSearch,
        firecrawl_available: hasFirecrawl,
        exa_search_available: hasExaSearch,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        // #4455 follow-up: PROJECT.md is shared across workstreams.
        project_path: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')),
        // #2376: new-project.md's research-synthesizer/roadmapper spawn prompts
        // read these instead of hardcoding '.planning/...' literals.
        requirements_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'REQUIREMENTS.md')),
        roadmap_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        // #5859: the roadmapper's STATE.md write target, as cmdInitNewMilestone reports it.
        state_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        // #4456 correction: an isolated review pass initially "fixed" this to
        // planningDir(cwd, null) on the assumption that config.json is shared
        // like PROJECT.md (workstream-flag.md's directory diagram marks it
        // `# Shared`) — but ADR-0006's own tests (tests/init.test.cjs, "init
        // handlers honor GSD_WORKSTREAM") assert config_path IS workstream-scoped
        // for execute-phase/new-project/new-milestone/progress, and gsd-test
        // caught the regression immediately. The diagram is stale for
        // config.json specifically (same class of staleness already found for
        // `milestones/` during the #4455 follow-up) — reverted to the
        // workstream-aware planningDir(ctx), matching the established,
        // ADR-governed, tested contract.
        config_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'config.json')),
        // null drops the workstream: research is project-level, shared by a project's workstreams like PROJECT.md.
        research_dir: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'research')),
    };
    // #2992 (Phase 6.1): additive, optional field — degrades to null, never throws.
    // needsCodebaseMap is threaded from this scope's own isBrownfield/hasCodebaseMap
    // computation (see `needs_codebase_map` above) so `state:needs-codebase-map` is
    // genuinely computed for this workflow, not left permanently false.
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'new-project', {
        needsCodebaseMap: isBrownfield && !hasCodebaseMap,
    });
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitNewMilestone(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitNewMilestone');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    const milestone = milestoneRecord(ctx);
    const latestCompleted = getLatestCompletedMilestone(ctx);
    const phasesDir = node_path_1.default.join(planningDir(ctx), 'phases');
    // #3185 (ADR-3180 Decision 1): "how many phase directories belong to the
    // CURRENT milestone" is exactly the scoped question listMilestonePhaseDirs
    // owns — routed through it instead of a local readdirSync + hand-rolled
    // window filter (which also never excluded sentinels, unlike the owner).
    const phaseDirCount = listMilestonePhaseDirs(phasesDir, { ctx }).value.length;
    const result = {
        researcher_model: resolveModelInternal(ctx, 'gsd-project-researcher'),
        synthesizer_model: resolveModelInternal(ctx, 'gsd-research-synthesizer'),
        roadmapper_model: resolveModelInternal(ctx, 'gsd-roadmapper'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        research_enabled: flagOrFalse(config, 'research'),
        // #3216 review Finding 2: `?? null` so an unresolved milestone still emits
        // the key with an explicit `null` rather than letting JSON.stringify drop
        // it — an omitted key reaches the prompt layer's `{current_milestone}`
        // placeholder as literal, un-substituted text.
        current_milestone: milestone['version'] ?? null,
        current_milestone_name: milestone['name'] ?? null,
        latest_completed_milestone: latestCompleted?.version || null,
        latest_completed_milestone_name: latestCompleted?.name || null,
        phase_dir_count: phaseDirCount,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        phase_archive_path: latestCompleted
            ? toPosixPath(node_path_1.default.join(planningDir(ctx), 'milestones', `${latestCompleted.version}-phases`))
            : null,
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        state_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        // #4455 follow-up: PROJECT.md is shared across workstreams.
        project_path: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')),
        roadmap_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        state_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        // #2376: new-milestone.md's research-synthesizer/roadmapper spawn prompts
        // read these instead of hardcoding '.planning/...' literals.
        requirements_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'REQUIREMENTS.md')),
        // #4456 correction: an isolated review pass initially "fixed" this to
        // planningDir(cwd, null) on the assumption that config.json is shared
        // like PROJECT.md (workstream-flag.md's directory diagram marks it
        // `# Shared`) — but ADR-0006's own tests (tests/init.test.cjs, "init
        // handlers honor GSD_WORKSTREAM") assert config_path IS workstream-scoped
        // for execute-phase/new-project/new-milestone/progress, and gsd-test
        // caught the regression immediately. The diagram is stale for
        // config.json specifically (same class of staleness already found for
        // `milestones/` during the #4455 follow-up) — reverted to the
        // workstream-aware planningDir(ctx), matching the established,
        // ADR-governed, tested contract.
        config_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'config.json')),
        // null drops the workstream: research is project-level, shared by a project's workstreams like PROJECT.md.
        research_dir: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'research')),
        milestones_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'MILESTONES.md')),
        // #4456: new-milestone.md's Step 6 stages the phase-archive move
        // (`git add .planning/milestones/ .planning/phases/`) — both
        // workstream-scoped (phases_dir mirrors the phasesDir local above;
        // archive_dir mirrors cmdInitCompleteMilestone's own field of the same
        // name), so a literal root `git add` misses the actual files
        // phases.clear just moved under an active workstream.
        phases_dir: toPosixPath(phasesDir),
        archive_dir: toPosixPath(node_path_1.default.join(planningDir(ctx), 'milestones')),
    };
    // `state:flat-mode` (#2994): whether NO workstream is active — the inverse
    // of `state:workstream-active` (introduced for `cmdInitTransition` below).
    // `new-milestone.md`'s Step 4 Part A (milestone-state write) runs ONLY in
    // flat mode; a workstream's own `.planning/workstreams/<name>/STATE.md`/
    // `ROADMAP.md`/`REQUIREMENTS.md` already carry the milestone state, so
    // writing the shared `## Current Milestone` heading here would clobber it
    // (#2308). The `when=` grammar has no negation operator (ADR-1671:69), so
    // Part A's condition — "skip when a workstream IS active" — cannot be
    // expressed by negating `state:workstream-active` in the marker; a
    // SEPARATE, positively-phrased atom whose fact is the inverse is the
    // sanctioned resolution (same discipline as `state:chunked-mode` folding
    // an OR — never an operator in the grammar itself). Same authoritative
    // source as `cmdInitTransition`: `GSD_WORKSTREAM` env, falling back to the
    // stored active-workstream pointer (mirrors `cmdInitProgress`'s own
    // resolution above).
    //
    // #3579 root-cause fix: this is a read-only informational field (no write
    // follows), so use the non-mutating peek — getActiveWorkstream's self-heal
    // would otherwise silently delete a stale/invalid pointer as a side effect
    // of building a JSON report field, and (per #3579) could change what a
    // LATER resolution in the same process observes.
    const resolvedWorkstream = resolveEnvWorkstream() ?? peekActiveWorkstream(ctx);
    const workstreamActive = !!resolvedWorkstream;
    const flatMode = !workstreamActive;
    // #2992 (Phase 6.1): additive, optional field — degrades to null, never throws.
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'new-milestone', {
        workstreamActive,
        flatMode,
    });
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitQuick(ctx, description, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitQuick');
    const config = loadConfig(ctx);
    const now = new Date(clock_cjs_1.realClock.now());
    const slug = description ? generateSlugInternal(description)?.substring(0, 40) : null;
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const dateStr = yy + mm + dd;
    const secondsSinceMidnight = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const timeBlocks = Math.floor(secondsSinceMidnight / 2);
    const timeEncoded = timeBlocks.toString(36).padStart(3, '0');
    const quickId = dateStr + '-' + timeEncoded;
    const branchSlug = slug || 'quick';
    const quickBranchName = config.quick_branch_template
        ? config.quick_branch_template
            .replace('{num}', quickId)
            .replace('{quick}', quickId)
            .replace('{slug}', branchSlug)
        : null;
    const result = {
        planner_model: resolveModelInternal(ctx, 'gsd-planner'),
        executor_model: resolveModelInternal(ctx, 'gsd-executor'),
        checker_model: resolveModelInternal(ctx, 'gsd-plan-checker'),
        verifier_model: resolveModelInternal(ctx, 'gsd-verifier'),
        // #3936: Step 4.75 dispatches gsd-phase-researcher; resolve its own tier
        // (parity with cmdInitPlanPhase) so the research spawn stops pinning
        // planner_model.
        researcher_model: resolveModelInternal(ctx, 'gsd-phase-researcher'),
        // #2072: the quick review step spawns gsd-code-reviewer; resolve its own model
        // so model_overrides / models.verification apply (was reusing executor_model).
        reviewer_model: resolveModelInternal(ctx, 'gsd-code-reviewer'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        branch_name: quickBranchName,
        quick_id: quickId,
        slug: slug,
        description: description || null,
        date: clock_cjs_1.realClock.localToday(),
        timestamp: clock_cjs_1.realClock.nowIso(),
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        quick_dir: toPosixPath(node_path_1.default.join(planningDir(ctx), 'quick')),
        task_dir: slug
            ? toPosixPath(node_path_1.default.join(planningDir(ctx), 'quick', `${quickId}-${slug}`))
            : null,
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        planning_exists: node_fs_1.default.existsSync(planningRoot(ctx)),
    };
    // #2994: `--full` IMPLIES `--discuss`/`--research`/`--validate` — resolved to
    // ONE set of facts HERE, in fact computation, never in the `when=` grammar
    // itself (mirrors `state:chunked-mode`'s disjunction fold at
    // `buildSectionManifestField`'s `chunkedMode` computation above). The three
    // implied tokens are folded into the flags BEFORE `buildSectionManifestField`
    // builds its `InvocationFacts.flags` Set, so `discussion-phase`/`research-phase`/
    // `plan-checker-loop`/`quick-verification` (all gated on their own single
    // `flag:--discuss`/`flag:--research`/`flag:--validate` atom) include correctly
    // for a bare `/gsd:quick --full` invocation that never passed the individual
    // tokens — the grammar still sees exactly one atom per marker, no OR.
    const sectionManifestOptions = options['full']
        ? { ...options, discuss: true, research: true, validate: true }
        : options;
    // #2992 (Phase 6.1): additive, optional field — degrades to null, never throws.
    result['section_manifest'] = buildSectionManifestField(ctx, null, sectionManifestOptions, 'quick');
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `init.quick-batch` (#3676, Phase 4 of epic #3344, ADR-1239 "Quick-batch
 * binding"). Unlike `cmdInitQuick`, this init bundle does NOT allocate a
 * quick id / slug / task directory itself — batch-level id allocation and
 * `BATCH.json` creation is the job of the `quick-batch create` CLI verb
 * (`src/quick-batch-command-router.cts`, wrapping `createBatch` in
 * `src/quick-batch.cts`). This bundle supplies the per-role model profiles,
 * `commit_docs`, the roadmap/planning existence checks `quick-batch.md`'s
 * ROADMAP.md gate needs (same check `cmdInitQuick` runs), the `.planning/quick`
 * directory path, and the `section_manifest` field gating the optional
 * `--research`/`--validate` step fragments — the same `flag:--research`/
 * `flag:--validate` atoms `quick`'s own section manifest already uses
 * (`WHEN_VOCABULARY` is workflow-agnostic; no new atom is needed). `--discuss`/
 * `--full` are rejected by `quick-batch-dispatch.cts`'s `parseQuickBatchArgs`
 * before this init bundle is ever reached, so no `discuss`/`full` flag key is
 * accepted here (unlike `cmdInitQuick`, which still supports both).
 */
function cmdInitQuickBatch(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitQuickBatch');
    const config = loadConfig(ctx);
    const result = {
        planner_model: resolveModelInternal(ctx, 'gsd-planner'),
        executor_model: resolveModelInternal(ctx, 'gsd-executor'),
        checker_model: resolveModelInternal(ctx, 'gsd-plan-checker'),
        verifier_model: resolveModelInternal(ctx, 'gsd-verifier'),
        researcher_model: resolveModelInternal(ctx, 'gsd-phase-researcher'),
        reviewer_model: resolveModelInternal(ctx, 'gsd-code-reviewer'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase; a
        // per-item task_dir is re-derived by the workflow itself (quick_id +
        // generate-slug over that item's description), never allocated here.
        quick_dir: toPosixPath(node_path_1.default.join(planningDir(ctx), 'quick')),
        quick_batches_dir: toPosixPath(node_path_1.default.join(planningDir(ctx), 'quick-batches')),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        planning_exists: node_fs_1.default.existsSync(planningRoot(ctx)),
    };
    // #2992 (Phase 6.1): additive, optional field — degrades to null, never throws.
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'quick-batch');
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitIngestDocs(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitIngestDocs');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    const result = {
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        planning_exists: node_fs_1.default.existsSync(planningRoot(ctx)),
        ...getInitGitState(ctx),
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase. The
        // classify_parallel/synthesize/route_new_mode spawns in ingest-docs.md
        // (gsd-doc-classifier, gsd-doc-synthesizer, gsd-roadmapper) previously
        // hardcoded bare '.planning/intel/...', '.planning/PROJECT.md', etc.
        // literals into their Agent(prompt=...) blocks; those now interpolate
        // these fields instead.
        // #4455 follow-up: PROJECT.md is shared across workstreams.
        project_path: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')),
        requirements_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'REQUIREMENTS.md')),
        roadmap_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        state_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        intel_dir: toPosixPath(node_path_1.default.join(planningDir(ctx), 'intel')),
        conflicts_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'INGEST-CONFLICTS.md')),
        commit_docs: flagOrFalse(config, 'commit_docs'),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitOnboard(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitOnboard');
    const config = loadConfig(ctx);
    const result = {
        ...buildOnboardProjection(ctx, {
            commitDocs: !!config.commit_docs,
            fast: options['fast'] === true,
            textMode: options['text'] === true || !!config.text_mode,
        }),
        ...getInitGitState(ctx),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitResume(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitResume');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    let interruptedAgentId = null;
    const agentIdRaw = (0, shell_command_projection_cjs_1.platformReadSync)(node_path_1.default.join(planningRoot(ctx), 'current-agent-id.txt'));
    if (agentIdRaw !== null)
        interruptedAgentId = agentIdRaw.trim();
    const result = {
        // #4040: partial-init discriminator (see buildInitCompletenessFields).
        // Spread FIRST so this literal's own root-scoped planning_exists
        // (planningRoot) keeps its existing semantics; init_incomplete itself
        // keys off the artifact dir (planningDir) where the core docs live.
        ...buildInitCompletenessFields(ctx),
        state_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        planning_exists: node_fs_1.default.existsSync(planningRoot(ctx)),
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        state_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        roadmap_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        // #4455 follow-up: PROJECT.md is shared across workstreams.
        project_path: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')),
        has_interrupted_agent: !!interruptedAgentId,
        interrupted_agent_id: interruptedAgentId,
        commit_docs: flagOrFalse(config, 'commit_docs'),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitVerifyWork(ctx, phase, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitVerifyWork');
    const cwd = ctx.projectRoot;
    if (!phase) {
        error('phase required for init verify-work');
    }
    const config = loadConfig(ctx);
    const _slashRuntime = (0, runtime_slash_cjs_1.resolveRuntime)(cwd);
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    phaseInfo = applyRoadmapFallback(phaseInfo, roadmapPhase, (rp) => {
        const phaseName = rp['phase_name'];
        return {
            found: true,
            directory: null,
            phase_number: rp['phase_number'],
            phase_name: phaseName,
            phase_slug: slugifyPhaseName(phaseName),
            plans: [],
            summaries: [],
            incomplete_plans: [],
            has_research: false,
            has_context: false,
            has_verification: false,
        };
    });
    const phaseDir = phaseInfo?.['directory'] || null;
    // #5060: Phase Status Module — matched counts from the §7.5 owner
    // (scanPhasePlans via phaseStatus), not phaseInfo's raw plans/summaries
    // arrays, so this projection's counts agree with buildPhaseCompletionProjection's
    // own isPhaseComplete call below (see the convention thread there).
    const verifyWorkConvention = resolvePhaseIdConvention(ctx);
    const verifyWorkPs = phaseDir
        ? (0, phase_status_cjs_1.phaseStatus)(node_path_1.default.join(cwd, phaseDir), { convention: verifyWorkConvention })
        : null;
    const planCount = verifyWorkPs
        ? verifyWorkPs.value.planCount
        : phaseInfo?.['plans']?.length || 0;
    const summaryCount = verifyWorkPs
        ? verifyWorkPs.value.summaryCount
        : phaseInfo?.['summaries']?.length || 0;
    const completion = buildPhaseCompletionProjection(ctx, phaseInfo?.['phase_number'] || phase, phaseDir, planCount, summaryCount, _slashRuntime, verifyWorkConvention);
    const uatReport = phaseDir
        ? evaluateUatPassed(node_path_1.default.join(cwd, phaseDir), {
            policy: { requireVerification: true },
        })
        : null;
    const uiPhaseActive = detectUiPhaseActive(ctx, phaseInfo);
    const result = {
        planner_model: resolveModelInternal(ctx, 'gsd-planner'),
        checker_model: resolveModelInternal(ctx, 'gsd-plan-checker'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        phase_found: !!phaseInfo,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase. phaseDir
        // itself stays relative — evaluateUatPassed above still joins it against cwd.
        phase_dir: phaseDir ? toPosixPath(node_path_1.default.join(cwd, phaseDir)) : null,
        phase_number: phaseInfo?.['phase_number'] || null,
        phase_name: resolvePhaseDisplayName(phaseInfo, roadmapPhase),
        // #2376: verify-work.md's plan_gap_closure step reads these instead of
        // hardcoding '.planning/STATE.md' / '.planning/ROADMAP.md' literals.
        state_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        roadmap_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        has_verification: phaseInfo?.['has_verification'] || false,
        phase_completion: {
            ...completion,
            uat_passed: uatReport?.passed ?? false,
            uat_blockers: uatReport?.blockers ?? [],
            ready_to_transition: completion.phase_complete && (uatReport?.passed ?? false),
        },
        // #2994 (resolver-hoist-guard G5): hoisted `state:ui-phase-active` ground
        // truth (previously re-derived inline inside the automated_ui_verification
        // step body via its own `gsd_run loop render-hooks plan:pre --raw` call —
        // a circular, self-disabling resolver, since the section is only read
        // when this same fact is already true). Resolved once here, exposed so
        // the step body can consume it directly instead of recomputing it.
        ui_phase_active: uiPhaseActive,
    };
    // #2994 (Phase 6.3): additive, optional field — degrades to null, never throws.
    // phaseInfo is passed through directly (mirrors cmdInitExecutePhase / cmdInitPlanPhase)
    // so buildSectionManifestField's internal detectPhaseMvpMode call gets a real
    // phase_number/directory rather than permanently-false facts. uiPhaseActive is
    // computed once above (not re-derived here) and threaded through via overrides,
    // mirroring the fallow/git-create-tag hoist pattern.
    result['section_manifest'] = buildSectionManifestField(ctx, phaseInfo, {}, 'verify-work', {
        uiPhaseActive,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `code-review.md`'s dedicated init entry point (#2994, epic #1671 Phase
 * 6.3). `code-review.md` previously routed through the shared, 20+-caller
 * `init.phase-op` (`cmdInitPhaseOp` below), reading only 6 of its fields
 * (`phase_found`, `phase_dir`, `phase_number`, `phase_name`, `padded_phase`,
 * `commit_docs` — verified against the workflow's own "Parse from init
 * JSON" line). `cmdInitPhaseOp` is CRITICAL blast radius (179 dependents
 * across 24 processes per the #2994 dispatch) and is never modified for
 * this — this function resolves phase info itself via the SAME shared
 * primitives `cmdInitPhaseOp` calls (`guardedFindPhase`/
 * `guardedGetRoadmapPhase`, plus the shared `applyRoadmapFallback` archived/
 * not-found fallback also used by execute-phase, plan-phase, verify-work
 * and review — see `applyRoadmapFallback`'s own doc comment; `cmdInitPhaseOp`
 * is deliberately excluded from that shared helper), producing the identical
 * 6-field shape rather than a second, hand-maintained copy of
 * `cmdInitPhaseOp`'s full ~60-field bundle. See
 * `tests/init-code-review-parity.test.cjs` for the DEFECT.GENERATIVE-FIX
 * parity guard between the two.
 *
 * Two further facts are resolved and exposed here that `init.phase-op`
 * never carried: the fallow structural-pre-pass config gate
 * (`detectFallowConfig`, `state:fallow-enabled`) and the `--fix` flag
 * (folded into `options` so `buildSectionManifestField` picks it up as
 * `flag:--fix`).
 */
function cmdInitCodeReview(ctx, phase, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitCodeReview');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    phaseInfo = applyRoadmapFallback(phaseInfo, roadmapPhase, (rp) => {
        const rpName = rp['phase_name'];
        return {
            found: true,
            directory: null,
            phase_number: rp['phase_number'],
            phase_name: rpName,
            phase_slug: slugifyPhaseName(rpName),
        };
    });
    const phaseDir = phaseInfo?.['directory'] || null;
    const phaseNumber = phaseInfo?.['phase_number'] || null;
    const phaseName = resolvePhaseDisplayName(phaseInfo, roadmapPhase);
    const fallow = detectFallowConfig(ctx);
    const result = {
        commit_docs: flagOrFalse(config, 'commit_docs'),
        phase_found: !!phaseInfo,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        phase_dir: phaseDir ? toPosixPath(node_path_1.default.join(cwd, phaseDir)) : null,
        phase_number: phaseNumber,
        phase_name: phaseName,
        padded_phase: phaseNumber ? normalizePhaseName(phaseNumber) : null,
        // #2994: hoisted fallow config-gate resolution (previously re-derived
        // inline inside code-review.md's structural_pre_pass step body — a
        // circular self-disabling gate now resolved once here at init time).
        fallow_enabled: fallow.enabled,
        fallow_scope: fallow.scope,
        fallow_profile: fallow.profile,
        fallow_mcp: fallow.mcp,
        fallow_max_crap: fallow.maxCrap,
    };
    // #2994 (Phase 6.3): additive, optional field — degrades to null, never throws.
    const sectionManifestOptions = {
        ...options,
        fix: options['fix'] || undefined,
    };
    result['section_manifest'] = buildSectionManifestField(ctx, phaseInfo, sectionManifestOptions, 'code-review', {
        fallowEnabled: fallow.enabled,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `review.md`'s dedicated init entry point (#2994, epic #1671 Phase 6.3
 * amendment). `review.md` previously routed through the shared, 20+-caller
 * `init.phase-op` (`cmdInitPhaseOp` below), reading only 3 of its fields
 * (`phase_dir`, `phase_number`, `padded_phase` — verified against the
 * workflow's own "Read from init" line in `gather_context`). `cmdInitPhaseOp`
 * is CRITICAL blast radius (179 dependents across 24 processes) and is never
 * modified for this — this function resolves phase info itself via the SAME
 * shared primitives `cmdInitPhaseOp` calls (`guardedFindPhase`/
 * `guardedGetRoadmapPhase`), plus the shared `applyRoadmapFallback`
 * archived/not-found fallback (see its own doc comment), producing the
 * identical 3-field shape rather than a second, hand-maintained copy of
 * `cmdInitPhaseOp`'s full ~60-field bundle.
 *
 * One further fact is resolved and exposed here that `init.phase-op` never
 * carried: whether reviewer instances are configured
 * (`.planning/config.json`'s `review.reviewer_instances`, present AND
 * non-empty — `state:reviewer-instances-configured`), reusing
 * `readConfigJsonValue` (added for `detectFallowConfig`) rather than a
 * second, divergence-prone config reader (DEFECT.GENERATIVE-FIX).
 */
function cmdInitReview(ctx, phase, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitReview');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    phaseInfo = applyRoadmapFallback(phaseInfo, roadmapPhase, (rp) => ({
        found: true,
        directory: null,
        phase_number: rp['phase_number'],
        phase_name: rp['phase_name'],
    }));
    const phaseDir = phaseInfo?.['directory'] || null;
    const phaseNumber = phaseInfo?.['phase_number'] || null;
    // #2994: `state:reviewer-instances-configured` ground truth — present AND
    // non-empty `review.reviewer_instances` object. A missing key, a non-object
    // value, or an empty object all resolve to `false` (fail-closed, matching
    // the workflow's own pre-hoist prose gate — "Unconfigured -> default path
    // unchanged").
    const rawReviewerInstances = readConfigJsonValue(ctx, ['review', 'reviewer_instances']);
    const reviewerInstancesConfigured = rawReviewerInstances !== null &&
        typeof rawReviewerInstances === 'object' &&
        !Array.isArray(rawReviewerInstances) &&
        Object.keys(rawReviewerInstances).length > 0;
    const result = {
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        phase_dir: phaseDir ? toPosixPath(node_path_1.default.join(cwd, phaseDir)) : null,
        phase_number: phaseNumber,
        padded_phase: phaseNumber ? normalizePhaseName(phaseNumber) : null,
    };
    result['section_manifest'] = buildSectionManifestField(ctx, phaseInfo, options, 'review', {
        reviewerInstancesConfigured,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `discuss-phase-assumptions.md`'s dedicated init entry point (#2994, epic
 * #1671 Phase 6.3 amendment). Previously routed through the shared,
 * 20+-caller `init.phase-op` (`cmdInitPhaseOp` below), reading 14 of its
 * fields (`commit_docs`, `phase_found`, `phase_dir`, `phase_number`,
 * `phase_name`, `phase_slug`, `padded_phase`, `has_research`, `has_context`,
 * `has_plans`, `has_verification`, `plan_count`, `roadmap_exists`,
 * `planning_exists` — verified against the workflow's own "Parse JSON for"
 * line). `cmdInitPhaseOp` is CRITICAL blast radius (179 dependents across 24
 * processes) and is never modified for this — this function resolves phase
 * info itself via the SAME shared primitives `cmdInitPhaseOp` calls
 * (`guardedFindPhase`/`guardedGetRoadmapPhase`), plus the shared
 * `applyRoadmapFallback` archived/not-found fallback (see its own doc
 * comment) producing the identical fallback shape (`plans: []`,
 * `has_research: false`, `has_context: false`, `has_verification: false`)
 * rather than a second, hand-maintained copy of `cmdInitPhaseOp`'s full
 * ~60-field bundle.
 *
 * One further fact is resolved and exposed here that `init.phase-op` never
 * carried: `state:auto-advance-active` — the workflow's own `auto_advance`
 * step resolves `--auto` OR a consolidated `check auto-mode --pick active`
 * fact (itself `workflow._auto_chain_active` OR `workflow.auto_advance`) via
 * a runtime `gsd_run` call; that identical disjunction is folded into ONE
 * boolean FACT here (same discipline as `state:chunked-mode` /
 * `state:plan-strategy-converge`), exposed as `auto_advance_active`.
 */
function cmdInitDiscussPhaseAssumptions(ctx, phase, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitDiscussPhaseAssumptions');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    phaseInfo = applyRoadmapFallback(phaseInfo, roadmapPhase, (rp) => {
        const rpName = rp['phase_name'];
        return {
            found: true,
            directory: null,
            phase_number: rp['phase_number'],
            phase_name: rpName,
            phase_slug: slugifyPhaseName(rpName),
            plans: [],
            has_research: false,
            has_context: false,
            has_verification: false,
        };
    });
    const phaseDir = phaseInfo?.['directory'] || null;
    const phaseNumber = phaseInfo?.['phase_number'] || null;
    const phaseName = resolvePhaseDisplayName(phaseInfo, roadmapPhase);
    // #2994: mirrors discuss-phase-assumptions.md's own auto_advance step
    // resolver — `--auto` flag OR the consolidated `check auto-mode --pick
    // active` fact (workflow._auto_chain_active OR workflow.auto_advance).
    const autoAdvanceActive = options['auto'] === true ||
        readConfigJsonBoolean(ctx, ['workflow', '_auto_chain_active']) ||
        readConfigJsonBoolean(ctx, ['workflow', 'auto_advance']);
    const result = {
        commit_docs: flagOrFalse(config, 'commit_docs'),
        phase_found: !!phaseInfo,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        phase_dir: phaseDir ? toPosixPath(node_path_1.default.join(cwd, phaseDir)) : null,
        phase_number: phaseNumber,
        phase_name: phaseName,
        phase_slug: phaseInfo?.['phase_slug'] || null,
        padded_phase: phaseNumber ? normalizePhaseName(phaseNumber) : null,
        has_research: phaseInfo?.['has_research'] || false,
        has_context: phaseInfo?.['has_context'] || false,
        has_plans: (phaseInfo?.['plans']?.length || 0) > 0,
        has_verification: phaseInfo?.['has_verification'] || false,
        plan_count: phaseInfo?.['plans']?.length || 0,
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        planning_exists: node_fs_1.default.existsSync(planningDir(ctx)),
        // #5629: the phase SPEC, so assumptions mode honours it like the default flow does.
        ...phaseSpecFacts(phaseDir ? node_path_1.default.join(cwd, phaseDir) : null),
    };
    // #2994 (Phase 6.3): additive, optional field — degrades to null, never throws.
    const sectionManifestOptions = {
        ...options,
        auto: options['auto'] || undefined,
    };
    result['section_manifest'] = buildSectionManifestField(ctx, phaseInfo, sectionManifestOptions, 'discuss-phase-assumptions', {
        autoAdvanceActive,
    });
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitPhaseOp(ctx, phase, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitPhaseOp');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    let phaseInfo = guardedFindPhase(ctx, phase, config.project_code, config.phase_naming);
    // #2237: surface ambiguous phase-directory collisions instead of silently
    // taking the first match when unrelated projects share a .planning/phases/ tree.
    if (phaseInfo?.['ambiguous_matches']) {
        const matches = phaseInfo['ambiguous_matches'];
        const result = {
            phase_found: false,
            phase_dir: null,
            phase_number: null,
            phase_name: null,
            ambiguous_matches: matches,
            warning: `Phase ${phase} is ambiguous: ${matches.length} directories match (${matches.map((m) => `"${m}"`).join(', ')}). Set a distinct project_code in .planning/config.json to scope resolution.`,
        };
        output(withProjectRoot(ctx, result), raw);
        return;
    }
    // #4854: resolved once, up front (a pure read — guardedGetRoadmapPhase has no side effects),
    // so the ordinary case (phase dir on disk, not archived) also sees the ROADMAP display name.
    const roadmapPhase = guardedGetRoadmapPhase(ctx, phase, config.project_code);
    if (phaseInfo?.['archived']) {
        if (roadmapPhase?.['found']) {
            const phaseName = roadmapPhase['phase_name'];
            phaseInfo = {
                found: true,
                directory: null,
                phase_number: roadmapPhase['phase_number'],
                phase_name: phaseName,
                // #3883 (ADR-3473 §8.3): delegate to the canonical slug formula
                // (generateSlugInternal, core-utils.cts) rather than re-implementing
                // it. `maxLen: null` preserves this site's pre-migration untruncated
                // contract.
                phase_slug: phaseName ? coreUtils.generateSlugInternal(phaseName, null) : null,
                plans: [],
                summaries: [],
                incomplete_plans: [],
                has_research: false,
                has_context: false,
                has_verification: false,
            };
        }
    }
    if (!phaseInfo) {
        if (roadmapPhase?.['found']) {
            const phaseName = roadmapPhase['phase_name'];
            phaseInfo = {
                found: true,
                directory: null,
                phase_number: roadmapPhase['phase_number'],
                phase_name: phaseName,
                // #3883 (ADR-3473 §8.3): delegate to the canonical slug formula
                // (generateSlugInternal, core-utils.cts) rather than re-implementing
                // it. `maxLen: null` preserves this site's pre-migration untruncated
                // contract.
                phase_slug: phaseName ? coreUtils.generateSlugInternal(phaseName, null) : null,
                plans: [],
                summaries: [],
                incomplete_plans: [],
                has_research: false,
                has_context: false,
                has_verification: false,
            };
        }
    }
    const phaseDir = phaseInfo?.['directory'] || null;
    const phaseNumber = phaseInfo?.['phase_number'] || null;
    const phaseName = resolvePhaseDisplayName(phaseInfo, roadmapPhase);
    const rawProjectCode = config.project_code || '';
    let expectedPhaseDir = null;
    if (!phaseDir && phaseNumber && phaseName) {
        const paddedNum = normalizePhaseName(phaseNumber);
        const slug = (generateSlugInternal(phaseName) || '').substring(0, 60);
        if (slug) {
            const prefix = rawProjectCode ? `${rawProjectCode}-` : '';
            const dirName = `${prefix}${paddedNum}-${slug}`;
            // #2376: absolute — see comment on phase_dir below.
            expectedPhaseDir = toPosixPath(node_path_1.default.join(planningPaths(ctx).phases, dirName));
        }
    }
    // #3188: see cmdInitExecutePhase — null when absent, parity with the
    // conditional sibling fields in this same result object.
    const statePath = node_path_1.default.join(planningDir(ctx), 'STATE.md');
    const roadmapPath = node_path_1.default.join(planningDir(ctx), 'ROADMAP.md');
    const requirementsPath = node_path_1.default.join(planningDir(ctx), 'REQUIREMENTS.md');
    const result = {
        commit_docs: flagOrFalse(config, 'commit_docs'),
        brave_search: typeof config.brave_search === 'string'
            ? (0, secrets_cjs_1.maskIfSecret)('brave_search', config.brave_search)
            : config.brave_search,
        firecrawl: typeof config.firecrawl === 'string'
            ? (0, secrets_cjs_1.maskIfSecret)('firecrawl', config.firecrawl)
            : config.firecrawl,
        exa_search: typeof config.exa_search === 'string'
            ? (0, secrets_cjs_1.maskIfSecret)('exa_search', config.exa_search)
            : config.exa_search,
        phase_found: !!phaseInfo,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        phase_dir: phaseDir ? toPosixPath(node_path_1.default.join(cwd, phaseDir)) : null,
        expected_phase_dir: expectedPhaseDir,
        phase_number: phaseNumber,
        phase_name: phaseName,
        phase_slug: phaseInfo?.['phase_slug'] || null,
        padded_phase: phaseNumber ? normalizePhaseName(phaseNumber) : null,
        has_research: phaseInfo?.['has_research'] || false,
        has_context: phaseInfo?.['has_context'] || false,
        // #4014 (epic #3473 B4-unreadable): see the parallel field in
        // cmdInitPlanPhase — additive scope signal adjacent to has_context.
        context_scope: SCOPE.COMPLETE,
        has_plans: (phaseInfo?.['plans']?.length || 0) > 0,
        has_verification: phaseInfo?.['has_verification'] || false,
        has_reviews: phaseInfo?.['has_reviews'] || false,
        plan_count: phaseInfo?.['plans']?.length || 0,
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        planning_exists: node_fs_1.default.existsSync(planningDir(ctx)),
        // #2376: absolute — see comment on phase_dir above.
        // #3188: null when the file is absent (parity with context_path/research_path).
        state_path: node_fs_1.default.existsSync(statePath) ? toPosixPath(statePath) : null,
        roadmap_path: node_fs_1.default.existsSync(roadmapPath) ? toPosixPath(roadmapPath) : null,
        requirements_path: node_fs_1.default.existsSync(requirementsPath) ? toPosixPath(requirementsPath) : null,
        // #5629: the phase SPEC (discuss-phase reads it from here; no workflow globs for it).
        ...phaseSpecFacts(phaseDir ? node_path_1.default.join(cwd, phaseDir) : null),
    };
    if (phaseInfo?.['directory']) {
        const phaseDirFull = node_path_1.default.join(cwd, phaseInfo['directory']);
        // #4014 (epic #3473 B4-unreadable): see the parallel site in
        // cmdInitPlanPhase — additive only, failure control-flow below unchanged.
        result['context_scope'] = findContextMdIn(phaseDirFull).scope;
        try {
            const files = node_fs_1.default.readdirSync(phaseDirFull);
            const phaseDirName = node_path_1.default.basename(phaseDirFull);
            // #3511 BLOCKER-3: see the parallel site above — scope before any bare
            // `.find()` predicate so a misfiled cross-phase artifact cannot win.
            const scopedFiles = scopeToPhase(files, phaseDirName);
            const contextFile = findContextMdIn(scopedFiles);
            if (contextFile) {
                result['context_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, contextFile));
            }
            const researchFile = scopedFiles.find((f) => f.endsWith('-RESEARCH.md') || f === 'RESEARCH.md');
            if (researchFile) {
                result['research_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, researchFile));
            }
            // #3473 F2: routed through the shared resolver — readdir order is
            // filesystem-dependent, so the prior hand-rolled `.find()` could pick
            // either file when a phase held both a canonical report and an ad-hoc
            // `-CORRECTION-VERIFICATION.md` worksheet (#3357).
            // #3492: pin selection to THIS phase's own token so a stray cross-phase
            // or sentinel-numbered canonically-shaped file cannot outrank this
            // phase's own (possibly non-canonical) report.
            const phaseToken = extractPhaseToken(phaseDirName);
            const verificationFile = resolveVerificationFile(files, {
                allowBare: true,
                phaseToken,
                phaseDirName,
            });
            if (verificationFile) {
                result['verification_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, verificationFile));
            }
            // #3518: routed through the shared UAT resolver — the prior hand-rolled
            // `.find()` over unsorted readdir order had no phase check and no
            // ordering, so a stray cross-phase 02-UAT.md could become this phase's
            // uat_path, filesystem-dependently. Pinned to this phase's own token
            // (same rule as verification_path above), and phase-scoped via
            // phaseDirName (#3511) so the alphabetically-first fallback tier also
            // excludes cross-phase strays.
            const uatFile = resolveUatFile(files, {
                allowBare: true,
                phaseToken,
                phaseDirName,
            });
            if (uatFile) {
                result['uat_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, uatFile));
            }
            const reviewsFile = scopedFiles.find((f) => f.endsWith('-REVIEWS.md') || f === 'REVIEWS.md');
            if (reviewsFile) {
                result['reviews_path'] = toPosixPath(node_path_1.default.join(phaseDirFull, reviewsFile));
            }
        }
        catch (err) {
            // #3885 (ADR-3473 §8.5): see the parallel site in cmdInitPlanPhase —
            // ENOENT here is a genuine race (directory vanished after resolution)
            // and stays a silent degrade; any other errno (EACCES/EIO/...) means
            // the directory exists but could not be read, and must be named rather
            // than silently reported the same as "none of context_path/
            // research_path/verification_path/uat_path/reviews_path exist".
            const code = err?.code;
            if (code !== 'ENOENT') {
                result['context_read_error'] =
                    `Could not read phase directory ${formatDiagnosticToken(phaseDirFull)}: ${formatDiagnosticToken(err?.message ?? String(err))}`;
            }
        }
    }
    output(withProjectRoot(ctx, result), raw);
}
// #2618: bullet-cap and title-floor for renderPendingTodosMarkdown below.
// 240 matches the bound already vetted by maintainer review on the prior
// attempt at this issue (PR #2662) — re-deriving a different number would be
// pure bikeshedding, not a correctness improvement. See
// .gsd/phase/feat-2618-compact-todo-pointers/40-design.md. The number lives
// in state-md-schema as STATE_MD_ENTRY_MAX_CHARS, shared with the Quick Tasks
// description bound (#5830), so the two cannot drift apart.
const PENDING_TODO_BULLET_MAX_CHARS = state_md_schema_cjs_1.STATE_MD_ENTRY_MAX_CHARS;
const PENDING_TODO_TITLE_FLOOR = 15;
const PENDING_TODO_AREA_FLOOR = 3;
function sanitizePendingTodoInline(value) {
    // Defensive: the regex captures that populate title/area/needs can only
    // ever match a single line, so this is belt-and-suspenders against any
    // future non-regex-sourced input, not a reachable case today.
    return value.replace(/[\r\n]+/g, ' ').trim();
}
function truncatePendingTodoText(value, maxLen) {
    if (value.length <= maxLen)
        return value;
    if (maxLen <= 1)
        return value.slice(0, Math.max(0, maxLen));
    return `${value.slice(0, maxLen - 1)}…`;
}
/**
 * #2618: pure renderer for STATE.md's "### Pending Todos" section BODY (not
 * the heading). One bullet per todo, each capped at
 * PENDING_TODO_BULLET_MAX_CHARS. `gsd-core/workflows/add-todo.md` and
 * `check-todos.md` splice this string in verbatim instead of free-hand
 * editing STATE.md — see the design doc for why this is real, unit-tested
 * code rather than a prose algorithm (DEFECT.GENERATIVE-FIX: a prose
 * algorithm duplicated as a test oracle is exactly the divergence class
 * this avoids).
 *
 * #4384 regression fix: the optional `projectRoot` makes the bullet's
 * `[todo file](…)` link repo-relative (see pendingTodoLinkTarget) so the cap
 * is deterministic w.r.t. where the repo is checked out. Omitting it keeps
 * the legacy absolute-link behavior for existing direct callers.
 */
function renderPendingTodosMarkdown(todos, ctx) {
    if (ctx !== undefined)
        (0, project_context_cjs_1.requireProjectContext)(ctx, 'renderPendingTodosMarkdown');
    if (!Array.isArray(todos) || todos.length === 0) {
        return 'None yet.';
    }
    return todos.map((todo) => renderPendingTodoBullet(todo, ctx)).join('\n');
}
function pendingTodoFieldAsString(value, fallback) {
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}
/**
 * #4384 regression fix: the bullet's markdown link target, rendered
 * repo-relative when `projectRoot` is given and the todo's `path` is
 * absolute. The JSON `todos[].path` field stays absolute (#2376 contract);
 * only the rendered display link changes — embedding the machine-variable
 * absolute base let macOS's /private/var/folders/… temp paths consume the
 * 240-char budget and drop the "Needs <solution>" clause on long-path
 * machines only (next's own macos CI shard went red on exactly this, run
 * 34038716700). Repo-relative links also resolve correctly from STATE.md at
 * the repo root and survive repo moves.
 */
function pendingTodoLinkTarget(todo, ctx) {
    const projectRoot = ctx?.projectRoot;
    const raw = pendingTodoFieldAsString(todo['path'], '');
    if (typeof projectRoot !== 'string' || projectRoot.length === 0 || !node_path_1.default.isAbsolute(raw)) {
        return raw;
    }
    const rel = toPosixPath(node_path_1.default.relative(projectRoot, raw));
    if (rel.length === 0 || node_path_1.default.isAbsolute(rel)) {
        // Degenerate (path === projectRoot) or Windows cross-drive fallback:
        // keep the raw target rather than emitting an empty or incorrect link.
        return raw;
    }
    return rel;
}
/**
 * #4439: the stored `created:` frontmatter (and the JSON `todos[].created`
 * field it round-trips through) is always a full ISO-8601 timestamp, by
 * design — this is the display-only seam that reformats it to the
 * date-only `[date]` bullet documented in docs/reference/state-md.md and
 * docs/COMMANDS.md. A value that doesn't start with a well-formed
 * `YYYY-MM-DD` (the 'unknown' fallback, or any other non-conforming
 * string) passes through unchanged rather than being mangled.
 */
function pendingTodoDateOnly(value) {
    const match = value.match(/^\d{4}-\d{2}-\d{2}/);
    return match ? match[0] : value;
}
function renderPendingTodoBullet(todo, ctx) {
    const date = pendingTodoDateOnly(sanitizePendingTodoInline(pendingTodoFieldAsString(todo['created'], 'unknown')));
    let area = sanitizePendingTodoInline(pendingTodoFieldAsString(todo['area'], 'general'));
    let title = sanitizePendingTodoInline(pendingTodoFieldAsString(todo['title'], 'Untitled'));
    // Strip trailing "." so the fixed "Needs ....` template below never
    // produces a doubled period when the source text already ended in one.
    let needs = typeof todo['needs'] === 'string'
        ? sanitizePendingTodoInline(todo['needs']).replace(/\.+$/, '')
        : '';
    const link = `[todo file](${pendingTodoLinkTarget(todo, ctx)})`;
    const assemble = () => {
        const needsClause = needs ? ` — Needs ${needs}.` : '';
        return `- [${date}] [${area}] ${title} — ${link}${needsClause}`;
    };
    let line = assemble();
    if (line.length <= PENDING_TODO_BULLET_MAX_CHARS)
        return line;
    // 1) Drop the needs clause entirely first — date/area/title/link untouched.
    needs = '';
    line = assemble();
    if (line.length <= PENDING_TODO_BULLET_MAX_CHARS)
        return line;
    // 2) Shorten the title next, down to a floor — date/area/link untouched.
    const titleOverage = line.length - PENDING_TODO_BULLET_MAX_CHARS;
    const targetTitleLen = Math.max(PENDING_TODO_TITLE_FLOOR, title.length - titleOverage);
    if (targetTitleLen < title.length) {
        title = truncatePendingTodoText(title, targetTitleLen);
        line = assemble();
    }
    if (line.length <= PENDING_TODO_BULLET_MAX_CHARS)
        return line;
    // 3) Shorten area as a last resort — date and the markdown link are never
    // altered (link correctness > strict cap; see design doc "Known limits").
    const areaOverage = line.length - PENDING_TODO_BULLET_MAX_CHARS;
    const targetAreaLen = Math.max(PENDING_TODO_AREA_FLOOR, area.length - areaOverage);
    if (targetAreaLen < area.length) {
        area = truncatePendingTodoText(area, targetAreaLen);
        line = assemble();
    }
    return line;
}
function cmdInitTodos(ctx, area, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitTodos');
    const config = loadConfig(ctx);
    // #4256: todos are root-scoped shared state (migrateToWorkstreams keeps
    // them at .planning/todos/ and every workflow writer writes that literal
    // path), so this read resolves via todosDir(ctx) — NOT planningDir(ctx),
    // which would look in .planning/workstreams/<ws>/todos/ under a workstream
    // (a directory nothing creates) and report existing todos as absent.
    const todosRoot = todosDir(ctx);
    const pendingDir = node_path_1.default.join(todosRoot, 'pending');
    let count = 0;
    const todos = [];
    // #2618: distinct from "genuinely zero pending todos" — false only when
    // readdirSync itself failed for a reason OTHER than the directory simply
    // not existing yet (ENOENT), mirroring the ENOENT-vs-other-errno split
    // already used above in this file (#3885, ADR-3473 §8.5). Without this,
    // a real I/O/permission error on the pending dir would look identical to
    // "no pending todos" and could wipe an existing, non-empty Pending Todos
    // section in STATE.md on refresh — the fail-safe requirement for #2618.
    let pendingReadOk = true;
    try {
        // #2618: sorted so pending_todos_markdown's bullet order is stable across
        // runs — readdirSync's order is filesystem-dependent, not contractually
        // stable, and an unstable order would reorder every bullet on an
        // unrelated re-render, turning a one-line git diff into a full-section
        // rewrite (must-have #3). Filenames are `YYYY-MM-DD-slug.md`, so this
        // also yields a sensible chronological order as a side effect.
        const files = node_fs_1.default.readdirSync(pendingDir).filter((f) => f.endsWith('.md')).sort();
        for (const file of files) {
            const content = (0, shell_command_projection_cjs_1.platformReadSync)(node_path_1.default.join(pendingDir, file));
            if (content === null)
                continue;
            try {
                const createdMatch = content.match(/^created:\s*(.+)$/m);
                const titleMatch = content.match(/^title:\s*(.+)$/m);
                const areaMatch = content.match(/^area:\s*(.+)$/m);
                // #2337: kept in parity with cmdListTodos — surface severity when
                // present, omit the key entirely for todos with no severity line.
                const severityMatch = content.match(/^severity:\s*(.+)$/m);
                // #2618: first non-empty line of the `## Solution` body, used as the
                // bullet's "Needs ..." clause. "TBD" (the create_file template's own
                // placeholder for an unresolved solution) renders no clause at all
                // rather than the useless literal "Needs TBD.".
                const solutionSection = (0, markdown_sectionizer_cjs_1.collectSection)(content, (h) => h.level === 2 && h.text.trim() === 'Solution');
                let needs;
                if (solutionSection) {
                    const firstLine = solutionSection.body
                        .split('\n')
                        .map((l) => l.trim())
                        .find((l) => l.length > 0);
                    if (firstLine && firstLine.toUpperCase() !== 'TBD') {
                        needs = firstLine;
                    }
                }
                const todoArea = areaMatch ? areaMatch[1].trim() : 'general';
                if (area && todoArea !== area)
                    continue;
                count++;
                todos.push({
                    file,
                    created: createdMatch ? createdMatch[1].trim() : 'unknown',
                    title: titleMatch ? titleMatch[1].trim() : 'Untitled',
                    area: todoArea,
                    // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
                    path: toPosixPath(node_path_1.default.join(pendingDir, file)),
                    ...(severityMatch ? { severity: severityMatch[1].trim() } : {}),
                    ...(needs ? { needs } : {}),
                });
            }
            catch {
                /* intentionally empty */
            }
        }
    }
    catch (err) {
        const code = err?.code;
        if (code !== 'ENOENT') {
            pendingReadOk = false;
        }
    }
    const result = {
        commit_docs: flagOrFalse(config, 'commit_docs'),
        date: clock_cjs_1.realClock.localToday(),
        timestamp: clock_cjs_1.realClock.nowIso(),
        todo_count: count,
        todos,
        area_filter: area || null,
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        // #4256: both dir fields probe the ROOT todos tree via todosDir(ctx).
        pending_dir: toPosixPath(pendingDir),
        completed_dir: toPosixPath(node_path_1.default.join(todosRoot, 'completed')),
        // planning_exists intentionally stays workstream/project-scoped — it
        // answers "does the ACTIVE planning dir exist", not a todos question.
        planning_exists: node_fs_1.default.existsSync(planningDir(ctx)),
        todos_dir_exists: node_fs_1.default.existsSync(todosRoot),
        pending_dir_exists: node_fs_1.default.existsSync(pendingDir),
        // #2618: see PENDING_TODO_BULLET_MAX_CHARS comment / design doc. Consumed
        // by add-todo.md / check-todos.md's update_state step; omitted entirely
        // (rather than emitted with possibly-wrong data) when pendingReadOk is
        // false, so the workflow's fail-safe check can key off field presence.
        pending_read_ok: pendingReadOk,
        // #4384 fix: pass cwd as projectRoot so the bullet link renders
        // repo-relative — see pendingTodoLinkTarget.
        ...(pendingReadOk ? { pending_todos_markdown: renderPendingTodosMarkdown(todos, ctx) } : {}),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitMilestoneOp(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitMilestoneOp');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    const milestone = milestoneRecord(ctx);
    // #5060: Phase Status Module — the single owner of "what state is phase P
    // in?" (ADR-5057 §1/§2). A phase counts as completed only when the ladder
    // itself says COMPLETE, not "has any *-SUMMARY.md" (a counts-only verdict
    // that bypasses isPhaseComplete and disagrees with every other completion
    // consumer on a stale `passed` report).
    const milestoneOpConvention = resolvePhaseIdConvention(ctx);
    let phaseCount = 0;
    let completedPhases = 0;
    const phasesDir = node_path_1.default.join(planningDir(ctx), 'phases');
    const roadmapPhaseNumbers = [];
    try {
        const roadmapPath = node_path_1.default.join(planningDir(ctx), 'ROADMAP.md');
        const roadmapRaw = node_fs_1.default.readFileSync(roadmapPath, 'utf-8');
        const currentSection = extractCurrentMilestone(roadmapRaw, ctx);
        // #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag, owned by
        // buildPhaseHeadingScanRegex (phase-id.cts) so this scan also recognizes
        // bracket-convention headings instead of hand-rolling a literal `Phase\s+`.
        const { regex: phasePattern, phaseNumGroup } = buildPhaseHeadingScanRegex(PHASE_HEADING_BASELINE.ANY_BRACKET, milestoneOpConvention);
        let m;
        while ((m = phasePattern.exec(currentSection)) !== null) {
            // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
            if (isSentinelPhaseId(m[phaseNumGroup]))
                continue;
            roadmapPhaseNumbers.push(m[phaseNumGroup]);
        }
    }
    catch {
        /* intentionally empty */
    }
    const canonicalizePhase = (tok) => {
        const m = tok.match(/^(\d+)([A-Z]?(?:\.\d+)*)$/);
        return m ? String(parseInt(m[1], 10)) + m[2] : tok;
    };
    // #3882 (ADR-3473 §8.2): this used to hand-roll a readdirSync over the
    // phases directory (a heading->directory LOOKUP INDEX, same role as
    // cmdRoadmapAnalyze's `_phaseDirNames` — `roadmapPhaseNumbers` above is
    // already scoped/sentinel-excluded, so this map must see the PHYSICAL set
    // to resolve each heading's phase number to its actual directory name;
    // scoping it again would look up inside an already-scoped set for no
    // benefit). Routed through the named "physical set, sentinels included"
    // axis instead: every `num` looked up below came from `roadmapPhaseNumbers`
    // (sentinels already excluded there), so a sentinel entry surviving in
    // this map is never read — inclusion is output-invariant, this only
    // removes the re-derivation.
    const diskPhaseDirs = new Map();
    for (const name of listAllPhaseDirs(phasesDir, { includeSentinels: true }).value) {
        const m = stripProjectCodePrefix(name).match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})`));
        if (!m)
            continue;
        diskPhaseDirs.set(canonicalizePhase(m[1]), name);
    }
    if (roadmapPhaseNumbers.length > 0) {
        phaseCount = roadmapPhaseNumbers.length;
        for (const num of roadmapPhaseNumbers) {
            const dirName = diskPhaseDirs.get(canonicalizePhase(num));
            if (!dirName)
                continue;
            try {
                const isComplete = (0, phase_status_cjs_1.phaseStatus)(node_path_1.default.join(phasesDir, dirName), { convention: milestoneOpConvention }).value.status === phase_status_cjs_1.PHASE_STATUS.COMPLETE;
                if (isComplete)
                    completedPhases++;
            }
            catch {
                /* intentionally empty */
            }
        }
    }
    else {
        try {
            // #3185 (ADR-3180 Decision 1): the ROADMAP heading scan above found no
            // current-milestone phase headings — fall back to asking the canonical
            // owner "which phase directories belong to the current milestone"
            // directly, instead of a hand-rolled readdirSync over every directory
            // on disk (which also never excluded sentinels, unlike the owner).
            const dirs = listMilestonePhaseDirs(phasesDir, { ctx }).value;
            phaseCount = dirs.length;
            for (const dir of dirs) {
                try {
                    const isComplete = (0, phase_status_cjs_1.phaseStatus)(node_path_1.default.join(phasesDir, dir), { convention: milestoneOpConvention }).value.status === phase_status_cjs_1.PHASE_STATUS.COMPLETE;
                    if (isComplete)
                        completedPhases++;
                }
                catch {
                    /* intentionally empty */
                }
            }
        }
        catch {
            /* intentionally empty */
        }
    }
    const archiveDir = node_path_1.default.join(planningRoot(ctx), 'archive');
    let archivedMilestones = [];
    try {
        archivedMilestones = node_fs_1.default
            .readdirSync(archiveDir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name);
    }
    catch {
        /* intentionally empty */
    }
    const result = {
        commit_docs: flagOrFalse(config, 'commit_docs'),
        // #3216 review Finding 2: `?? null` so an unresolved milestone still emits
        // the key with an explicit `null` rather than letting JSON.stringify drop
        // it — an omitted key reaches the prompt layer's `{milestone_version}`
        // placeholder as literal, un-substituted text.
        milestone_version: milestone['version'] ?? null,
        milestone_name: milestone['name'] ?? null,
        milestone_slug: generateSlugInternal(milestone['name']),
        phase_count: phaseCount,
        completed_phases: completedPhases,
        all_phases_complete: phaseCount > 0 && phaseCount === completedPhases,
        archived_milestones: archivedMilestones,
        archive_count: archivedMilestones.length,
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        state_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        archive_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningRoot(ctx), 'archive')),
        phases_dir_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'phases')),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitMapCodebase(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitMapCodebase');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    // #3964: scoped like the payload's own codebase_dir/codebase_dir_exists
    // below (and verify.cts's codebase drift check) — has_maps/existing_maps
    // reading the flat root made the same payload claim a scoped codebase dir
    // exists while reporting zero maps, so map-codebase's Refresh/Skip gate
    // always forced a re-map under GSD_PROJECT.
    const codebaseDir = node_path_1.default.join(planningDir(ctx), 'codebase');
    let existingMaps = [];
    try {
        existingMaps = node_fs_1.default.readdirSync(codebaseDir).filter((f) => f.endsWith('.md'));
    }
    catch {
        /* intentionally empty */
    }
    const result = {
        mapper_model: resolveModelInternal(ctx, 'gsd-codebase-mapper'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        search_gitignored: flagOrFalse(config, 'search_gitignored'),
        parallelization: config.parallelization,
        subagent_timeout: config.subagent_timeout === undefined ? configLoader.CONFIG_DEFAULTS.subagent_timeout : config.subagent_timeout,
        date: clock_cjs_1.realClock.localToday(),
        timestamp: clock_cjs_1.realClock.nowIso(),
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        // #3964: scoped like verify.cts's codebase drift check (planningDir, not
        // the flat planningRoot) so the two surfaces cannot disagree under
        // GSD_PROJECT.
        codebase_dir: toPosixPath(node_path_1.default.join(planningDir(ctx), 'codebase')),
        existing_maps: existingMaps,
        has_maps: existingMaps.length > 0,
        planning_exists: pathExistsInternal(ctx, '.planning'),
        codebase_dir_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx), 'codebase')))),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitManager(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitManager');
    const cwd = ctx.projectRoot;
    const config = loadConfig(ctx);
    const milestone = milestoneRecord(ctx);
    const _slashRuntime = (0, runtime_slash_cjs_1.resolveRuntime)(cwd);
    const phaseIdConvention = resolvePhaseIdConvention(ctx);
    const capturesBracketId = phaseIdConvention === 'bracket';
    const phaseHeadingPrefix = phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, phaseIdConvention, capturesBracketId);
    const phaseHeadingPrefixNoCapture = phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, phaseIdConvention);
    const paths = planningPaths(ctx);
    if (!node_fs_1.default.existsSync(paths.roadmap)) {
        error(`No ROADMAP.md found. Run ${(0, runtime_slash_cjs_1.formatGsdSlash)('new-milestone', _slashRuntime)} first.`);
    }
    if (!node_fs_1.default.existsSync(paths.state)) {
        error(`No STATE.md found. Run ${(0, runtime_slash_cjs_1.formatGsdSlash)('new-milestone', _slashRuntime)} first.`);
    }
    const rawContent = node_fs_1.default.readFileSync(paths.roadmap, 'utf-8');
    const content = extractCurrentMilestone(rawContent, ctx);
    const directoryContext = phaseDirectoryOptions(ctx, config, rawContent);
    // #3185 (ADR-3180 Decision 1): "which phase directories belong to the
    // CURRENT milestone" is the scoped question listMilestonePhaseDirs owns —
    // routed through it instead of a hand-rolled readdirSync + a separate
    // getMilestonePhaseFilter window check (which also never excluded
    // sentinels, unlike the owner).
    const _checkboxStates = new Map();
    // #4982: parsePhaseChecklistLine is line-anchored, so the phase label must
    // be the FIRST thing after the checkbox (tolerating only an optional `**`
    // bold marker), and a later "Phase N" in the line's prose cannot bind the
    // checkbox. First-match-wins (`if (!_checkboxStates.has(...))` below)
    // additionally guards against a later anchored line (e.g. a per-plan
    // sub-entry self-titled "Phase N ...") overwriting an already-recorded
    // phase's own (first) checkbox; anchoring alone does not fully close that
    // "last-match-wins" composition defect.
    for (const line of content.split(/\r?\n/)) {
        const checkbox = parsePhaseChecklistLine(line, phaseIdConvention, directoryContext);
        if (checkbox && !_checkboxStates.has(checkbox.phaseToken)) {
            _checkboxStates.set(checkbox.phaseToken, checkbox.checked);
        }
    }
    // #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag (literal mirror of OPTIONAL_PHASE_TAG_SOURCE).
    const phasePattern = new RegExp(`#{2,4}\\s*${phaseHeadingPrefix}(${phaseScanTokenSource(directoryContext, phaseIdConvention)})(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:\\s*([^\\n]+)`, 'gi');
    const phases = [];
    const bracketIdsByPhaseNumber = new Map();
    let match;
    while ((match = phasePattern.exec(content)) !== null) {
        const bracketId = capturesBracketId ? match[1] : undefined;
        const phaseNum = capturesBracketId ? match[2] : match[1];
        if (bracketId)
            bracketIdsByPhaseNumber.set(phaseNum, bracketId);
        const phaseName = (0, phase_entry_grammar_cjs_1.stripInsertedMarker)(capturesBracketId ? match[3] : match[2]);
        let displayId;
        if (bracketId) {
            try {
                displayId = renderPhaseId(parsePhaseId(`${bracketId}-${phaseNum}`));
            }
            catch {
                // The bracket selector is deliberately read-tolerant. If a heading is
                // non-canonical, retain the manager row without fabricating display_id.
            }
        }
        const sectionStart = match.index;
        const restOfContent = content.slice(sectionStart);
        const nextHeader = restOfContent.match(new RegExp(`\\n#{2,4}\\s+${phaseHeadingPrefixNoCapture}${phaseScanTokenSource(directoryContext, phaseIdConvention)}`, 'i'));
        const sectionEnd = nextHeader
            ? sectionStart + nextHeader.index
            : content.length;
        const section = content.slice(sectionStart, sectionEnd);
        const goal = roadmapParser.extractPhaseFieldMultiline(section, 'Goal');
        const dependsMatch = section.match(/\*\*Depends on(?::\*\*|\*\*:)\s*([^\n]+)/i);
        const depends_on = dependsMatch ? dependsMatch[1].trim() : null;
        let diskStatus = phase_status_cjs_1.DISK_STATUS.NO_DIRECTORY;
        let planCount = 0;
        let summaryCount = 0;
        let hasContext = false;
        let hasResearch = false;
        let lastActivity = null;
        let isActive = false;
        // #4014 (epic #3473 B4-unreadable): default COMPLETE — no directory at
        // all (dirMatch not found) is a genuine, not-unreadable answer.
        let contextScope = SCOPE.COMPLETE;
        let completion = buildPhaseCompletionProjection(ctx, phaseNum, null, planCount, summaryCount, _slashRuntime, phaseIdConvention);
        try {
            // #4801: resolve through the canonical locator instead of a private
            // current-milestone-only scan. findPhaseInternal searches the live
            // .planning/phases directory FIRST (same set the retired
            // matchPhaseDirs/_phaseDirEntries pair scanned — the #3185 physical-dir
            // scope choice is inherited by the locator's live arm) and then falls
            // back through listArchiveVersionDirs (workstream-scoped, #2855), so an
            // ARCHIVED phase directory with a passing verification resolves instead
            // of reporting no_directory/phase_complete:false. Five other init
            // commands already route through this same primitive; this was the
            // holdout private copy (#4793-family declared-owner drift).
            const located = findPhaseInternal(ctx, phaseNum, phaseIdConvention, directoryContext);
            const dirMatch = located && located['found']
                ? node_path_1.default.posix.basename(String(located['directory']))
                : null;
            if (dirMatch) {
                const fullDir = node_path_1.default.join(cwd, String(located['directory']));
                const phaseDirRel = String(located['directory']);
                // #4014 (epic #3473 B4-unreadable): this whole block used to swallow
                // ANY readdirSync failure below into the bare `catch { /* empty */ }`
                // at the bottom — an unreadable phase directory reported the exact
                // same `has_context: false` / `disk_status: 'no_directory'` as a
                // directory that never existed. findContextMdIn's directory-string
                // form never throws, so it can record the real scope (COMPLETE vs
                // UNREADABLE) here, BEFORE the pre-existing `fs.readdirSync(fullDir)`
                // immediately below (unchanged) throws on the exact same unreadable
                // directory and is caught exactly as before — this line is additive
                // only, the failure control-flow is untouched.
                contextScope = findContextMdIn(fullDir).scope;
                const phaseFiles = node_fs_1.default.readdirSync(fullDir);
                // #5060: Phase Status Module — the single owner of "what state is
                // phase P in?" (ADR-5057 §1/§2).
                const ps = (0, phase_status_cjs_1.phaseStatus)(fullDir, { convention: phaseIdConvention });
                planCount = ps.value.planCount;
                summaryCount = ps.value.summaryCount;
                // #3511-class: scope the raw listing to THIS phase's own artifacts
                // before the hasContext/hasResearch predicates run, so a stray
                // cross-phase `-CONTEXT.md`/`-RESEARCH.md` sitting in this directory
                // cannot win this phase's lookup.
                const scopedFiles = scopeToPhase(phaseFiles, dirMatch);
                hasContext = findContextMdIn(scopedFiles) !== null;
                hasResearch = scopedFiles.some((f) => f.endsWith('-RESEARCH.md') || f === 'RESEARCH.md');
                completion = buildPhaseCompletionProjection(ctx, phaseNum, phaseDirRel, planCount, summaryCount, _slashRuntime, phaseIdConvention);
                diskStatus = (0, phase_status_cjs_1.toDiskStatus)(ps.value.status, { hasResearch, hasContext });
                const nowMs = clock_cjs_1.realClock.now();
                let newestMtime = 0;
                for (const f of phaseFiles) {
                    try {
                        const stat = node_fs_1.default.statSync(node_path_1.default.join(fullDir, f));
                        if (stat.mtimeMs > newestMtime)
                            newestMtime = stat.mtimeMs;
                    }
                    catch {
                        /* intentionally empty */
                    }
                }
                if (newestMtime > 0) {
                    lastActivity = new Date(newestMtime).toISOString();
                    isActive = nowMs - newestMtime < 300000;
                }
            }
        }
        catch {
            /* intentionally empty */
        }
        // ADR-3180 §7.4 (disk-strict, #2957, maintainer decision 2026-08-08):
        // `roadmapComplete` is reported below as metadata only — it carries NO
        // machine authority over `diskStatus`. The #3033 checkbox override that
        // used to live here (treating a zero-plan phase as complete whenever the
        // ROADMAP checkbox was ticked, layered on top of
        // buildPhaseCompletionProjection's own output) is DELETED, not
        // generalized: `diskStatus` now comes entirely from `completion`, which
        // already routes through the canonical owner (`isPhaseComplete`) and
        // itself resolves a zero-plan phase as complete whenever a passing
        // `*-VERIFICATION.md` exists (#3168) — with no dependency on the
        // checkbox. A zero-plan phase whose completion previously relied SOLELY
        // on a ticked checkbox (no passing verification) now reports incomplete;
        // this is the deliberate Tier-2 break (ADR-3180 §7.4 Decision 3).
        const roadmapComplete = _checkboxStates.get(phaseNum) || false;
        phases.push({
            number: phaseNum,
            ...(displayId ? { display_id: displayId } : {}),
            name: phaseName,
            goal,
            depends_on,
            disk_status: diskStatus,
            has_context: hasContext,
            has_research: hasResearch,
            plan_count: planCount,
            summary_count: summaryCount,
            roadmap_complete: roadmapComplete,
            ...completion,
            last_activity: lastActivity,
            is_active: isActive,
            context_scope: contextScope,
        });
    }
    const MAX_NAME_WIDTH = 20;
    for (const phase of phases) {
        const name = phase['name'];
        if (name.length > MAX_NAME_WIDTH) {
            phase['display_name'] = name.slice(0, MAX_NAME_WIDTH - 1) + '…';
        }
        else {
            phase['display_name'] = name;
        }
    }
    function normalizePhaseNumber(value) {
        return value
            .split('.')
            .map((part) => {
            const match = /^(\d+)([A-Z]?)$/i.exec(part);
            if (!match)
                return part;
            return `${Number(match[1])}${match[2].toUpperCase()}`;
        })
            .join('.');
    }
    const completedNums = new Set(phases
        .filter((p) => p['phase_complete'] === true)
        .map((p) => normalizePhaseNumber(p['number'])));
    const phaseMap = new Map(phases.map((p) => [normalizePhaseNumber(p['number']), p]));
    const bracketIdentityKey = (value) => {
        try {
            const id = parsePhaseId(value);
            const subphase = id.subphase ? `.${id.subphase}` : '';
            return bracketQualifiedKey(`${id.project}.${id.milestone}-${id.phase}${subphase}`, 'bracket');
        }
        catch {
            return null;
        }
    };
    const phaseByBracketIdentity = new Map();
    const bracketIdentityByPhaseNumber = new Map();
    const completedBracketIdentities = new Set();
    if (phaseIdConvention === 'bracket') {
        for (const phase of phases) {
            const phaseNumber = phase['number'];
            const bracketId = bracketIdsByPhaseNumber.get(phaseNumber);
            const canonicalPhaseToken = phaseToken(phaseNumber);
            // #4304: key each heading on the reader's canonical
            // token, not on a strict parse of its rendered display. An accepted
            // unpadded heading (`### [CK.02] 1:`) gets no display_id, because
            // parsePhaseId rejects `CK.02-1`, so it had no identity at all and a
            // checked `[CK.02] 01` row completed it while phase_complete was false.
            // phaseToken pads the number to `01`, and `CK.02-01` is the form
            // parsePhaseId accepts; canonical headings key exactly as before.
            const key = bracketId && canonicalPhaseToken
                ? bracketIdentityKey(`${bracketId}-${canonicalPhaseToken}`)
                : null;
            if (!key)
                continue;
            bracketIdentityByPhaseNumber.set(normalizePhaseNumber(phaseNumber), key);
            phaseByBracketIdentity.set(key, phase);
            if (phase['phase_complete'] === true)
                completedBracketIdentities.add(key);
        }
    }
    if (phaseIdConvention === 'bracket') {
        // A checked historical row satisfies only its own qualified identity. In
        // particular, `[CK.01] 01` must not complete bare/current `[CK.02] 01`.
        for (const line of rawContent.split(/\r?\n/)) {
            const checkbox = parsePhaseChecklistLine(line, phaseIdConvention);
            if (!checkbox?.checked || !checkbox.bracketId)
                continue;
            const identity = `[${checkbox.bracketId}] ${checkbox.phaseToken}`;
            const key = bracketIdentityKey(identity);
            if (!key)
                continue;
            const current = phaseMap.get(normalizePhaseNumber(checkbox.phaseToken));
            const currentKey = current
                ? bracketIdentityByPhaseNumber.get(normalizePhaseNumber(current['number'])) ?? null
                : null;
            if (!current || currentKey !== key || current['phase_complete'] === true) {
                completedBracketIdentities.add(key);
            }
        }
    }
    else {
        // Preserve the historical greedy non-bracket fallback byte-for-byte.
        const _allCompletedPattern = (0, phase_entry_grammar_cjs_1.phaseEntryRegExp)(`.*${phaseHeadingPrefixNoCapture}(${phaseNumberTokenSource(phaseIdConvention)})[:\\s]`, 'gi');
        let _allMatch;
        while ((_allMatch = _allCompletedPattern.exec(rawContent)) !== null) {
            if (!(0, phase_entry_grammar_cjs_1.isPhaseEntryChecked)(_allMatch[0]))
                continue;
            const phaseNum = normalizePhaseNumber(_allMatch[1]);
            const phase = phaseMap.get(phaseNum);
            if (!phase || phase['phase_complete'] === true) {
                completedNums.add(phaseNum);
            }
        }
    }
    const currentDependencyNumber = (dependency) => {
        const identity = bracketIdentityKey(dependency);
        if (!identity)
            return normalizePhaseNumber(dependency);
        const current = phaseByBracketIdentity.get(identity);
        return current ? normalizePhaseNumber(current['number']) : null;
    };
    function reaches(from, to, visited = new Set()) {
        const normalizedFrom = normalizePhaseNumber(from);
        const normalizedTo = normalizePhaseNumber(to);
        if (visited.has(normalizedFrom))
            return false;
        visited.add(normalizedFrom);
        const p = phaseMap.get(normalizedFrom);
        if (!p || !p['dep_phases'] || p['dep_phases'].length === 0)
            return false;
        if (p['dep_phases'].some((dep) => currentDependencyNumber(dep) === normalizedTo)) {
            return true;
        }
        return p['dep_phases'].some((dep) => {
            const dependencyNumber = currentDependencyNumber(dep);
            return dependencyNumber === null ? false : reaches(dependencyNumber, to, visited);
        });
    }
    function hasDepRelationship(numA, numB) {
        return reaches(numA, numB) || reaches(numB, numA);
    }
    // #4764/#4304: a phase reference in depends_on prose is a PHASE-SHAPED token in
    // context — directly following "Phase"/"Phases" — never a bare digit run.
    // The previous whole-field scrape matched the token grammar against every
    // digit run, so calendar dates ("2026-09-14" → 2026, 09, 14), git shas
    // ("8bf403100d" → 8b, 403100d, …), bracketed ledger ids (WINDOWS #1843) and
    // the row's OWN number all became "dependencies", and deps_satisfied came
    // back false for phases whose prose declares none (50 of 92 phases in the
    // reporter's milestone). The anchored grammar (owned by phase-id.cts as
    // PHASE_DEP_REF_SOURCE, shared with planning-inspect's dependencies) keeps
    // lists fully extracted ("Phases 601 and 602", "Phase 601, 602, and 603",
    // "Phase 1-3") — silently dropping a REAL dependency would clear
    // deps_satisfied prematurely, the dangerous direction. Negation prose
    // ("dropped the dependency on Phase 654") is NOT detected: the issue's own
    // minimum keeps such tokens. Bracket repositories route through the same
    // phase-id owner so `[CK.02] 01` retains its complete qualified identity;
    // bare `01` still resolves against the active milestone. This prevents a
    // checked historical `[CK.01] 01` from satisfying incomplete `[CK.02] 01`.
    // Non-bracket extraction remains this manager surface's exact #4764 code
    // path below, including its case-insensitive token regex. Planning-inspect's
    // old token regex was case-sensitive, so forcing both through one widened
    // helper changed its `Phase 1a` bytes from `1` to `1a`.
    const legacyManagerDependencyTokens = (prose) => {
        const depPhaseRefRe = new RegExp(`${PHASE_DEP_REF_SOURCE}`, 'gi');
        const depTokenRe = new RegExp(`${PHASE_NUMBER_TOKEN_SOURCE}`, 'gi');
        const tokens = [];
        let refMatch;
        while ((refMatch = depPhaseRefRe.exec(prose)) !== null) {
            let tokenMatch;
            depTokenRe.lastIndex = 0;
            while ((tokenMatch = depTokenRe.exec(refMatch[1])) !== null)
                tokens.push(tokenMatch[0]);
        }
        return tokens;
    };
    for (const phase of phases) {
        if (!phase['depends_on'] ||
            /^none$/i.test(phase['depends_on'].trim())) {
            phase['deps_satisfied'] = true;
        }
        else {
            const prose = phase['depends_on'];
            const ownNumber = normalizePhaseNumber(phase['number']);
            const ownIdentity = typeof phase['display_id'] === 'string'
                ? bracketIdentityKey(phase['display_id'])
                : null;
            const depNums = [];
            const seen = new Set();
            let dependencyTokens;
            if (phaseIdConvention === 'bracket') {
                // #6507: the shared owner returns [] for a Nothing/None lead itself.
                dependencyTokens = extractPhaseDependencyTokens(prose, phaseIdConvention);
            }
            else if (isNegatedDependencyLead(prose)) {
                // #6507: a lead negation is the writer's decision, not prose to mine —
                // even "Nothing except Phase 1" resolves to no dependencies; guidance
                // tells writers to use a plain list when a dependency exists. The gate
                // stays inside this branch so the exact-none short-circuit above keeps
                // its payload shape (no dep_phases key).
                dependencyTokens = [];
            }
            else {
                dependencyTokens = legacyManagerDependencyTokens(prose);
            }
            for (const token of dependencyTokens) {
                const identity = bracketIdentityKey(token);
                if (identity) {
                    if (identity === ownIdentity)
                        continue;
                    if (seen.has(identity))
                        continue;
                    seen.add(identity);
                    depNums.push(token);
                    continue;
                }
                const normalized = normalizePhaseNumber(token);
                if (normalized === ownNumber)
                    continue; // #4764: never the row's own phase
                if (seen.has(normalized))
                    continue;
                seen.add(normalized);
                depNums.push(token);
            }
            phase['deps_satisfied'] = depNums.every((dependency) => {
                const identity = bracketIdentityKey(dependency);
                return identity
                    ? completedBracketIdentities.has(identity)
                    : completedNums.has(normalizePhaseNumber(dependency));
            });
            phase['dep_phases'] = depNums;
        }
    }
    for (const phase of phases) {
        phase['deps_display'] =
            phase['dep_phases'] && phase['dep_phases'].length > 0
                ? phase['dep_phases'].join(',')
                : '—';
    }
    for (const phase of phases) {
        phase['is_next_to_discuss'] =
            (phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.EMPTY || phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.NO_DIRECTORY) &&
                phase['deps_satisfied'];
    }
    let waitingSignal = null;
    try {
        // #3964: mirror cmdSignalWaiting's write locations exactly — `.gsd/`
        // first when it exists, else the project-aware planning dir — so the
        // signal is read from the project (and location) it is written to.
        const gsdWaiting = node_path_1.default.join(cwd, '.gsd', 'WAITING.json');
        const waitingPath = node_fs_1.default.existsSync(node_path_1.default.join(cwd, '.gsd'))
            ? gsdWaiting
            : node_path_1.default.join(planningDir(ctx), 'WAITING.json');
        const waitingRaw = (0, shell_command_projection_cjs_1.platformReadSync)(waitingPath);
        if (waitingRaw !== null) {
            waitingSignal = JSON.parse(waitingRaw);
        }
    }
    catch {
        /* intentionally empty */
    }
    const recommendedActions = [];
    for (const phase of phases) {
        if (phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.COMPLETE)
            continue;
        // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
        if (isSentinelPhaseId(phase['number']))
            continue;
        if (phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.EXECUTED) {
            recommendedActions.push({
                phase: phase['number'],
                phase_name: phase['name'],
                action: 'verify',
                reason: `Implementation complete; verification ${phase['verification_status']}`,
                command: phase['verification_next_command'],
            });
        }
        else if (phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.PLANNED && phase['deps_satisfied']) {
            recommendedActions.push({
                phase: phase['number'],
                phase_name: phase['name'],
                action: 'execute',
                reason: `${phase['plan_count']} plans ready, dependencies met`,
                command: `${(0, runtime_slash_cjs_1.formatGsdSlash)('execute-phase', _slashRuntime)} ${phase['number']}`,
            });
        }
        else if (phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.DISCUSSED ||
            phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.RESEARCHED) {
            recommendedActions.push({
                phase: phase['number'],
                phase_name: phase['name'],
                action: 'plan',
                reason: 'Context gathered, ready for planning',
                command: `${(0, runtime_slash_cjs_1.formatGsdSlash)('plan-phase', _slashRuntime)} ${phase['number']}`,
            });
        }
        else if ((phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.EMPTY || phase['disk_status'] === phase_status_cjs_1.DISK_STATUS.NO_DIRECTORY) &&
            phase['is_next_to_discuss']) {
            recommendedActions.push({
                phase: phase['number'],
                phase_name: phase['name'],
                action: 'discuss',
                reason: 'Unblocked, ready to gather context',
                command: `${(0, runtime_slash_cjs_1.formatGsdSlash)('discuss-phase', _slashRuntime)} ${phase['number']}`,
            });
        }
    }
    const activeExecuting = phases.filter((p) => p['disk_status'] === phase_status_cjs_1.DISK_STATUS.PARTIAL ||
        (p['disk_status'] === phase_status_cjs_1.DISK_STATUS.PLANNED && p['is_active']));
    const activePlanning = phases.filter((p) => p['is_active'] &&
        (p['disk_status'] === phase_status_cjs_1.DISK_STATUS.DISCUSSED || p['disk_status'] === phase_status_cjs_1.DISK_STATUS.RESEARCHED));
    const filteredActions = recommendedActions.filter((action) => {
        if (action['action'] === 'execute' && activeExecuting.length > 0) {
            return activeExecuting.every((active) => !hasDepRelationship(action['phase'], active['number']));
        }
        if (action['action'] === 'plan' && activePlanning.length > 0) {
            return activePlanning.every((active) => !hasDepRelationship(action['phase'], active['number']));
        }
        return true;
    });
    // #3185: canonical sentinel predicate (SENTINEL_RANGES [0,999]) — this was a local 999-only literal that admitted Phase 0.
    const nonBacklogPhases = phases.filter((p) => !isSentinelPhaseId(p['number']));
    const completedCount = nonBacklogPhases.filter((p) => p['phase_complete'] === true).length;
    const sanitizeFlags = (rawVal) => {
        const val = typeof rawVal === 'string' ? rawVal : '';
        if (!val)
            return '';
        const tokens = val.split(/\s+/).filter(Boolean);
        const safe = tokens.every((t) => /^--[a-zA-Z0-9][-a-zA-Z0-9]*$/.test(t) ||
            /^[a-zA-Z0-9][-a-zA-Z0-9_.]*$/.test(t));
        if (!safe) {
            process.stderr.write(`gsd-tools: warning: manager.flags contains invalid tokens, ignoring: ${val}\n`);
            return '';
        }
        return val;
    };
    const mgr = config.manager;
    const mgrFlags = mgr?.['flags'];
    const managerFlags = {
        discuss: sanitizeFlags(mgrFlags?.['discuss']),
        plan: sanitizeFlags(mgrFlags?.['plan']),
        execute: sanitizeFlags(mgrFlags?.['execute']),
    };
    const result = {
        // #3216 review Finding 2: `?? null` so an unresolved milestone still emits
        // the key with an explicit `null` rather than letting JSON.stringify drop
        // it — an omitted key reaches the prompt layer's `{milestone_version}`
        // placeholder as literal, un-substituted text.
        milestone_version: milestone['version'] ?? null,
        milestone_name: milestone['name'] ?? null,
        phases,
        phase_count: phases.length,
        completed_count: completedCount,
        in_progress_count: phases.filter((p) => [phase_status_cjs_1.DISK_STATUS.EXECUTED, phase_status_cjs_1.DISK_STATUS.PARTIAL, phase_status_cjs_1.DISK_STATUS.PLANNED, phase_status_cjs_1.DISK_STATUS.DISCUSSED, phase_status_cjs_1.DISK_STATUS.RESEARCHED].includes(p['disk_status'])).length,
        recommended_actions: filteredActions,
        waiting_signal: waitingSignal,
        all_complete: completedCount === nonBacklogPhases.length && nonBacklogPhases.length > 0,
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        roadmap_exists: true,
        state_exists: true,
        manager_flags: managerFlags,
        // #4455: workstream-scoped STATE/ROADMAP/milestone-archive paths — same
        // pattern cmdInitPlanPhase already uses (existence-checked, toPosixPath'd,
        // null when absent) plus the archive dir composition milestone.cts's
        // `cmdMilestoneComplete` uses (#1911: planningPaths(cwd).planning +
        // 'milestones', workstream-aware). autonomous.md's discover_phases/
        // iterate/lifecycle steps consume these instead of hardcoding
        // `.planning/STATE.md` / `.planning/milestones/...`.
        state_path: node_fs_1.default.existsSync(paths.state) ? toPosixPath(paths.state) : null,
        roadmap_path: node_fs_1.default.existsSync(paths.roadmap) ? toPosixPath(paths.roadmap) : null,
        archive_dir: toPosixPath(node_path_1.default.join(paths.planning, 'milestones')),
    };
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `complete-milestone.md`'s dedicated init entry point (#2994, epic #1671
 * Phase 6.3). Additive alongside the workflow's existing `init.manager`
 * (readiness/phase-projection, `cmdInitManager` above — CRITICAL blast
 * radius, never modified) and `init.execute-phase` (branching-strategy
 * fields) calls; `cmdInitCompleteMilestone` carries NO phase-listing logic
 * of its own to delegate — its only job is the `git.create_tag` config-gate
 * fact the `git_tag` step's `<config-check>` sub-tag used to re-derive
 * inline (gating the step's own inclusion on a fact only that step
 * computed), now hoisted here and exposed as `git_create_tag`, plus the
 * `section_manifest` field neither `init.manager` nor `init.execute-phase`
 * carries.
 */
function cmdInitCompleteMilestone(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitCompleteMilestone');
    const gitCreateTag = detectGitCreateTag(ctx);
    // #4455: workstream-scoped STATE/ROADMAP/milestone-archive paths for
    // complete-milestone.md's reorganize_roadmap_and_delete_originals step —
    // same pattern cmdInitPlanPhase already uses, mirrored here since this is
    // that workflow's own dedicated init entry point.
    const planningBase = planningDir(ctx);
    const statePath = node_path_1.default.join(planningBase, 'STATE.md');
    const roadmapPath = node_path_1.default.join(planningBase, 'ROADMAP.md');
    const archiveDir = node_path_1.default.join(planningBase, 'milestones');
    // #4455 follow-up (code-review finding): MILESTONES.md is workstream-scoped
    // too — cmdMilestoneComplete (src/milestone.cts) writes it via
    // planningPaths(cwd).planning (the workstream base, not root; #1911). It is
    // not the deliberately-root-scoped exception `todos` is (#4256) — an
    // earlier version of this fix wrongly treated it as a shared root file,
    // which would have made the safety commit below silently miss the actual
    // file milestone.complete just wrote under an active workstream.
    const milestonesPath = node_path_1.default.join(planningBase, 'MILESTONES.md');
    // #4455 follow-up round 2 (self-discovered regression): PROJECT.md, unlike
    // MILESTONES.md, is genuinely SHARED across a project's own workstreams —
    // never cloned per workstream. gsd-core/references/workstream-flag.md's
    // directory diagram marks it `# Shared`; new-milestone.md states it
    // outright ("PROJECT.md is shared across workstreams") and explicitly
    // SKIPS writing its `## Current Milestone` heading under an active
    // workstream specifically to avoid clobbering the one shared file (#2308);
    // cmdWorkstreamCreate (src/workstream.cts) never creates a PROJECT.md
    // under a workstream directory. The first version of this #4455 follow-up
    // wrongly generalized from planningPaths()'s structural shape (which
    // composes `project` under the workstream base) without checking an
    // actual PROJECT.md write path — resolved against planningRoot(ctx)
    // (round 2), but that ALSO ignores the separate GSD_PROJECT dimension
    // (multi-project namespacing, #3749: PROJECT.md legitimately lives at
    // `.planning/<project>/PROJECT.md` when GSD_PROJECT is set — a real,
    // tested, pre-existing feature planningRoot's blanket root-only read
    // broke), caught by gsd-test on this fix's own first push. `planningDir`
    // with `ws` explicitly nulled (never read from GSD_WORKSTREAM) but
    // `project` left to default from GSD_PROJECT is the correct middle
    // ground: respects project-namespacing, ignores workstream-namespacing.
    const projectPath = node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md');
    // REQUIREMENTS.md is workstream-scoped the same way (planningPaths(ctx).requirements,
    // src/planning-workspace.cts) — the git-rm-after-archive step needs the
    // resolved path too, not the literal root file.
    const requirementsPath = node_path_1.default.join(planningBase, 'REQUIREMENTS.md');
    const result = {
        // #2994: hoisted from complete-milestone.md's git_tag step
        // <config-check> resolver (git.create_tag, fail-open default true).
        git_create_tag: gitCreateTag,
        state_path: node_fs_1.default.existsSync(statePath) ? toPosixPath(statePath) : null,
        roadmap_path: node_fs_1.default.existsSync(roadmapPath) ? toPosixPath(roadmapPath) : null,
        archive_dir: toPosixPath(archiveDir),
        milestones_path: node_fs_1.default.existsSync(milestonesPath) ? toPosixPath(milestonesPath) : null,
        project_path: node_fs_1.default.existsSync(projectPath) ? toPosixPath(projectPath) : null,
        requirements_path: node_fs_1.default.existsSync(requirementsPath) ? toPosixPath(requirementsPath) : null,
        // #5706 (epic #3628): the repositories configured for this project and the
        // milestone tagging mode, so the workflow reads both from one init call.
        sub_repos: detectSubRepos(ctx),
        repo_tagging: detectRepoTagging(ctx),
    };
    // #5195: `state:flat-mode` gates the PROJECT.md evolution review. PROJECT.md
    // is shared across workstreams (the `projectPath` comment above), so a
    // workstream's milestone close must not rewrite or stage it — the same
    // decision `cmdInitNewMilestone` applies to its Part A (#2308), resolved from
    // the same authority (`GSD_WORKSTREAM` env, else the stored pointer) so the
    // gate cannot disagree with the workstream-scoped paths returned above.
    // Read-only peek: no self-heal side effect from building a report field (#3579).
    const workstreamActive = !!(resolveEnvWorkstream() ?? peekActiveWorkstream(ctx));
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'complete-milestone', {
        gitCreateTag,
        workstreamActive,
        flatMode: !workstreamActive,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `autonomous.md`'s dedicated init entry point (#2994, epic #1671 Phase
 * 6.3). Additive alongside the workflow's existing `init.milestone-op`
 * (`cmdInitMilestoneOp`), `init.manager` (`cmdInitManager`), and
 * `init.phase-op` (`cmdInitPhaseOp`) calls — all three are CRITICAL blast
 * radius (179 dependents across 24 processes) and are never modified for
 * this; `autonomous.md` keeps every one of those calls exactly as it had
 * them. `cmdInitAutonomous` carries NO phase-listing logic of its own to
 * delegate — its only job is the `PLAN_STRATEGY` disjunction the workflow's
 * own bash resolver (`PLAN_STRATEGY="converge"` on `--converge` OR
 * `--cross-ai`) already computes at the top of the `initialize` step, now
 * mirrored here as a single boolean FACT (same discipline as
 * `state:chunked-mode`/`state:ui-phase-active`: the disjunction is resolved
 * ONCE, in fact computation, never in the `when=` grammar), exposed as
 * `plan_strategy_converge`, plus the `section_manifest` field none of the
 * three existing calls carries.
 */
function cmdInitAutonomous(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitAutonomous');
    const planStrategyConverge = options['converge'] === true || options['cross-ai'] === true;
    const result = {
        // #2994: mirrors autonomous.md's own PLAN_STRATEGY resolver
        // (--converge OR its documented alias --cross-ai).
        plan_strategy_converge: planStrategyConverge,
    };
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'autonomous', {
        planStrategyConverge,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `docs-update.md`'s dedicated init entry point (#2994, epic #1671 Phase
 * 6.3 — final slice). `docs-update.md` previously carried NO `gsd_run query
 * init.*` call at all: its own `docs-init` command (`cmdDocsInit`,
 * src/docs.cts) is a SEPARATE, pre-existing entry point outside this
 * `init.*` family and is left untouched here. This function's only job is
 * the `section_manifest` field neither `docs-init` nor any other call
 * carries, gating `docs-update.md`'s `dispatch-monorepo-packages` section.
 *
 * `state:is-monorepo` ground truth: the project's monorepo workspaces list
 * is non-empty — reuses `detectMonorepoWorkspaces` (src/docs.cts, exported
 * for this purpose) rather than a second, divergence-prone workspace-glob
 * scan (DEFECT.GENERATIVE-FIX dual surface); this is the SAME detector that
 * already backs `docs-init`'s own `monorepo_workspaces` field.
 */
function cmdInitDocsUpdate(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitDocsUpdate');
    const isMonorepo = detectMonorepoWorkspaces(ctx).length > 0;
    const result = {};
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'docs-update', {
        isMonorepo,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `update.md`'s dedicated init entry point (#2994, epic #1671 Phase 6.3 —
 * final slice). `update.md` previously carried NO `gsd_run query init.*`
 * call at all: it resolves `gsd-tools.cjs` itself (its own bespoke
 * `PREFERRED_CONFIG_DIR`/`PREFERRED_RUNTIME`-aware `$GSD_TOOLS` cascade,
 * `update.md` ~lines 13-45) because the update workflow must run BEFORE any
 * install can be assumed resolvable — the canonical launcher preamble's
 * fixed candidate list is not a substitute for that cascade, and both
 * resolutions assign the identical `$GSD_TOOLS` shell variable, so copying
 * the canonical preamble in ADDITION to the existing cascade would silently
 * clobber the value `backup_custom_files`/`restore_custom_files` (later
 * steps) still depend on. This function is invoked via that ALREADY
 * resolved `$GSD_TOOLS`, not a redundant `gsd_run()` shell function.
 *
 * `state:next-channel` ground truth: `--next` OR its documented alias
 * `--rc` (same disjunction-to-one-boolean discipline as
 * `state:chunked-mode`/`state:plan-strategy-converge`). This DELIBERATELY
 * does not replace `update.md`'s own `parse_update_channel` case-statement
 * (`TAG="next"`/`TAG="latest"`) — issue #815's regression test
 * (the `update-workflow` text contract) asserts that literal
 * case-statement text stays in `update.md` verbatim (the npm dist-tag
 * selection has to run in the workflow's own shell before any `gsd_run`
 * round-trip), so `next_channel` exists purely to gate the `channel-banner`
 * section's admission — a parallel, consistent-but-not-replacing
 * resolution of the same flags.
 */
function cmdInitUpdate(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitUpdate');
    const nextChannel = options['next'] === true || options['rc'] === true;
    const result = {
        next_channel: nextChannel,
    };
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'update', {
        nextChannel,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `transition.md`'s dedicated init entry point (#2994, epic #1671 Phase
 * 6.3 — final slice). `transition.md` is an internal workflow (no
 * user-facing `/gsd-transition` command) that previously carried NO
 * `gsd_run query init.*` call at all; it already establishes `gsd_run()`
 * via the canonical launcher preamble in its `update_roadmap_and_state`
 * step (before this call's insertion point in `offer_next_phase`), so no
 * second preamble copy is needed in the host file.
 *
 * `state:workstream-active` ground truth: a workstream is active — resolved
 * via `GSD_WORKSTREAM` env, falling back to the stored active-workstream
 * pointer (mirrors `cmdInitProgress`'s own `_resolvedWorkstream` resolution
 * above, the established authoritative source for "is a workstream active"
 * in this file).
 *
 * `other_active_workstreams` hoists the resolver-in-body hazard out of
 * `transition.md`'s `workstream-collision-check` step: that step's body
 * previously re-derived this via an inline `gsd_run query workstream.list
 * --raw` call gated on the identical `if [ -n "$GSD_WORKSTREAM" ]`
 * condition that now backs this section's OWN admission — resolving it here
 * instead reuses `getOtherActiveWorkstreamInventories` (src/workstream-
 * inventory.cts), the SAME primitive `workstream.list` itself calls
 * (`cmdWorkstreamList`, src/workstream.cts), pre-filtered exactly as the
 * step's own prose described (excludes the current workstream and any
 * workstream whose status contains "milestone complete" or "archived",
 * case-insensitively — `isCompletedInventory`), so the step body becomes a
 * pure JSON consumer with no `gsd_run` call of its own.
 */
function cmdInitTransition(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitTransition');
    // #3579 root-cause fix: read-only informational field — peek, don't
    // self-heal (see cmdInitNewMilestone's identical rationale above).
    const resolvedWorkstream = resolveEnvWorkstream() ?? peekActiveWorkstream(ctx);
    const workstreamActive = !!resolvedWorkstream;
    const result = {
        other_active_workstreams: workstreamActive
            ? getOtherActiveWorkstreamInventories(ctx, resolvedWorkstream).map((inv) => ({
                name: inv.name,
                status: inv.status,
            }))
            : [],
    };
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'transition', {
        workstreamActive,
    });
    output(withProjectRoot(ctx, result), raw);
}
/**
 * `debug.md`'s dedicated init entry point (#3149; prerequisite for #3128).
 * `debug.md` previously carried NO `gsd_run query init.*` call at all — it made
 * THREE separate round-trips instead: `state.load` (for `commit_docs`,
 * `config.response_language` and `debug_dir`), `resolve-model gsd-debugger
 * --pick model`, and `config-get workflow.tdd_mode --raw`. Because no
 * debug-scoped fact was computed at any entry point, a `when=` atom naming one
 * would have evaluated FALSE forever — ADR-1671's admission gate (2) and the
 * silent-exclusion bug it exists to prevent (`docs/adr/1671-…:122-131`).
 *
 * Every field is resolved through the SAME primitive the call it replaces used,
 * never a second hand-maintained copy (DEFECT.GENERATIVE-FIX):
 *
 * - `commit_docs` — `loadConfig`, the same loader `cmdStateLoad` calls.
 * - `response_language` — NOT read here: `withProjectRoot` already injects it
 *   when configured (#2402), which is also the shape sibling init bundles use.
 *   It is absent, not null, when unset.
 * - `debug_dir` — `planningPaths(cwd).debug`, the SAME expression `cmdStateLoad`
 *   now uses; the `debug` field was added to `PlanningPaths` (#3149) so the
 *   location has one source instead of two kept in sync by hand.
 * - `debugger_model` — `resolveModelInternal`, which IS what `query
 *   resolve-model --pick model` returns (`cmdResolveModel`, src/commands.cts).
 * - `tdd_mode` — the `Boolean(config.tdd_mode)` idiom `cmdInitExecutePhase` and
 *   `cmdInitPlanPhase` already use. `/gsd:debug` has no `--tdd` flag, so the
 *   sibling handlers' `options['tdd'] ||` disjunct is deliberately omitted
 *   rather than carried as a phantom.
 *
 * `state.load` is deliberately NOT narrowed — see the note beside its own
 * `debug_dir` field. This handler is purely additive alongside it.
 *
 * `diagnose` is the one flag `/gsd:debug` already documents. Exposing it as a
 * top-level fact follows `cmdInitUpdate`'s `next_channel` and
 * `cmdInitAutonomous`'s `plan_strategy_converge` precedent, and is what makes
 * the router's flag forwarding observable. No `when=` atom consumes it yet:
 * admission gate (1) — a consuming section of at least 400 bytes — is #3128's
 * to satisfy, and shipping the atom before its section is the same
 * silent-exclusion bug from the other direction.
 */
function cmdInitDebug(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitDebug');
    const config = loadConfig(ctx);
    const result = {
        commit_docs: flagOrFalse(config, 'commit_docs'),
        // #2376: absolute — debug.md builds `debug_file_path` as
        // `{debug_dir}/{slug}.md` for its gsd-debug-session-manager spawns, whose
        // own cwd may differ from the orchestrator's.
        debug_dir: toPosixPath(planningPaths(ctx).debug),
        debugger_model: resolveModelInternal(ctx, 'gsd-debugger'),
        tdd_mode: Boolean(config.tdd_mode),
        diagnose: options['diagnose'] === true,
    };
    // Additive, optional field — degrades to null while `debug` has no key in
    // `gsd-core/workflows/section-manifest.json` (it has no `gsd:section` markers
    // until #3128). null means "read everything", which is NOT the same as a
    // computed empty selection.
    result['section_manifest'] = buildSectionManifestField(ctx, null, options, 'debug', {});
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitProgress(ctx, raw, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitProgress');
    const cwd = ctx.projectRoot;
    try {
        pruneOrphanedWorktrees(cwd);
    }
    catch {
        /* intentionally empty */
    }
    const config = loadConfig(ctx);
    const milestone = milestoneRecord(ctx);
    const _slashRuntime = (0, runtime_slash_cjs_1.resolveRuntime)(cwd);
    // #1912: fail safe in workstream mode with no active workstream. With no active
    // workstream and no --ws, planningDir(ctx) resolves to root .planning — silently
    // reporting a stale root milestone. Require an explicit workstream instead.
    // Mirror planningDir's resolution (GSD_WORKSTREAM env > stored active pointer) so
    // an explicit --ws (which sets GSD_WORKSTREAM) satisfies the check.
    const _availableWorkstreams = listAvailableWorkstreams(ctx);
    // #3579 root-cause fix: this is a check, not a consuming read — use the
    // non-mutating peek so an unresolvable pointer isn't self-healed (cleared)
    // here and then found "absent" by diagnoseUnresolvedActiveWorkstream below,
    // which would misreport a present-but-bad marker as no marker at all.
    const _resolvedWorkstream = resolveEnvWorkstream() ?? peekActiveWorkstream(ctx);
    if (_availableWorkstreams.length > 0 && !_resolvedWorkstream) {
        // #3579: getActiveWorkstream now inherits a pointer-less session's read
        // from the shared .planning/active-workstream marker, so reaching this
        // branch with a marker actually present means the marker EXISTED but
        // didn't resolve (invalid name, or its workstream dir is gone) — a
        // materially different situation from "nothing was ever set" and one
        // that deserves its own diagnostic instead of the generic message below.
        const _diagnosis = diagnoseUnresolvedActiveWorkstream(ctx);
        if (_diagnosis.present) {
            error(`init.progress requires a workstream in workstream mode — the active-workstream marker names '${_diagnosis.value}', but it did not resolve: ${describeUnresolvedWorkstreamReason(_diagnosis.reason)}. Root STATE.md (likely stale) would be reported otherwise. ` +
                `Pass --ws <name> or run ${(0, runtime_slash_cjs_1.formatGsdSlash)('workstream set', _slashRuntime)} to point it at an existing workstream. ` +
                `Available workstreams: ${_availableWorkstreams.join(', ')}`, ERROR_REASON.WORKSTREAM_MODE_MARKER_UNRESOLVED, { marker_value: _diagnosis.value, marker_reason: _diagnosis.reason });
        }
        error(`init.progress requires a workstream in workstream mode — no active workstream is set, so root STATE.md (likely stale) would be reported. ` +
            `Pass --ws <name> or run ${(0, runtime_slash_cjs_1.formatGsdSlash)('workstream set', _slashRuntime)} first. ` +
            `Available workstreams: ${_availableWorkstreams.join(', ')}`, ERROR_REASON.WORKSTREAM_MODE_NONE_ACTIVE);
    }
    const phasesDir = node_path_1.default.join(planningDir(ctx), 'phases');
    const directoryContext = phaseDirectoryOptions(ctx, config);
    const phases = [];
    let currentPhase = null;
    let nextPhase = null;
    const roadmapPhaseNums = new Set();
    const roadmapPhaseNames = new Map();
    const roadmapCheckboxStates = new Map();
    const progressConvention = resolvePhaseIdConvention(ctx);
    try {
        const roadmapContent = extractCurrentMilestone(node_fs_1.default.readFileSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md'), 'utf-8'), ctx);
        // #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag, owned by
        // buildPhaseHeadingScanRegex (phase-id.cts) so this scan also recognizes
        // bracket-convention headings instead of hand-rolling a literal `Phase\s+`.
        const { regex: headingPattern, phaseNumGroup: hNumGroup, phaseNameGroup: hNameGroup } = buildPhaseHeadingScanRegex(PHASE_HEADING_BASELINE.ANY_BRACKET, progressConvention, directoryContext);
        let hm;
        while ((hm = headingPattern.exec(roadmapContent)) !== null) {
            roadmapPhaseNums.add(hm[hNumGroup]);
            roadmapPhaseNames.set(hm[hNumGroup], (0, phase_entry_grammar_cjs_1.stripInsertedMarker)(hm[hNameGroup]));
        }
        // #4906 Phase 5 (#4984): NOT migrated onto phaseHeadingPrefixSrcFor — same
        // out-of-scope reasoning as roadmapPhaseMatchesExactPrefix/detectPhaseMvpMode
        // above; a direct LABEL_ONLY selector call here would have added a third
        // uncounted LABEL_ONLY consumer to init.cts's pinned
        // tests/adr-612-bracket-heading-selection.test.cjs census.
        // phase-id-owner: deliberately unmigrated (#4984 revert) — see comment above.
        // #4982: anchored (`^`, `m`) — the phase label must be the FIRST thing
        // after the checkbox (tolerating only an optional `**` bold marker) — so
        // the greedy `.*` this replaces can no longer bind a line's checkbox to
        // the LAST "Phase N" mentioned anywhere in that line's prose. This value
        // feeds `roadmap_complete` AND directly gates next_phase/current_phase
        // selection below, so getting the wrong phase here is load-bearing, not
        // metadata-only (contrast the `_cbPattern` site in cmdInitManager).
        // First-match-wins (`if (!roadmapCheckboxStates.has(...))`) additionally
        // guards against a later anchored line (e.g. a per-plan sub-entry
        // self-titled "Phase N ...") overwriting an already-recorded phase's own
        // (first) checkbox — anchoring alone does not fully close that
        // "last-match-wins" composition defect.
        // `(?:\[[^\]\n]{0,200}\]\s*)?` tolerates an optional leading bracket tag
        // (literal mirror of BASE_ANY_BRACKET_HEADING_PREFIX_SRC, phase-id.cts)
        // BEFORE the literal "Phase" word — decoration tolerance only, no capture
        // group, no convention gating. Without it the anchor fix above regresses
        // a checklist line combining a bracket tag with literal "Phase N" wording
        // (e.g. `**[GSD.02] Phase 3: ...**`), which the old unanchored `.*`
        // matched (by absorbing the bracket text). This does NOT migrate the site
        // onto phaseHeadingPrefixSrcFor / the bracket convention — that stays
        // out of scope per the comment above (#4984 revert, pinned census).
        const cbPattern = (0, phase_entry_grammar_cjs_1.phaseEntryRegExp)(`(?:\\[[^\\]\\n]{0,200}\\]\\s*)?Phase\\s+(${phaseScanTokenSource(directoryContext, progressConvention)})[:\\s]`, 'gim', { state: 'captured' });
        let cbm;
        while ((cbm = cbPattern.exec(roadmapContent)) !== null) {
            const cbKey = cbm[2];
            if (!roadmapCheckboxStates.has(cbKey)) {
                roadmapCheckboxStates.set(cbKey, (0, phase_entry_grammar_cjs_1.isBoxCharChecked)(cbm[1]));
            }
        }
    }
    catch {
        /* intentionally empty */
    }
    const seenPhaseNums = new Set();
    try {
        // #3185 (ADR-3180 Decision 1): "which phase directories belong to the
        // CURRENT milestone" — routed through the canonical owner instead of a
        // hand-rolled readdirSync + isDirInMilestone filter + local sort (which
        // also never excluded sentinels, unlike the owner; the final `phases`
        // array is re-sorted below anyway, so dropping the local sort here is
        // behavior-preserving).
        const dirs = listMilestonePhaseDirs(phasesDir, { ctx }).value;
        for (const dir of dirs) {
            const dirMatch = dir.match(new RegExp(`^(${phaseScanTokenSource(directoryContext, progressConvention)})-?(.*)`, 'i'));
            const query = customPhaseQuery(dir, directoryContext);
            const owner = query && customDirectoryOwner(dir, query);
            const phaseNumber = owner ? owner.id : dirMatch ? dirMatch[1] : dir;
            const phaseName = owner ? owner.slug : dirMatch && dirMatch[2] ? dirMatch[2] : null;
            seenPhaseNums.add((phaseKeyFromToken(phaseNumber, directoryContext) ?? phaseNumber).toLowerCase());
            const phasePath = node_path_1.default.join(phasesDir, dir);
            const phaseFiles = node_fs_1.default.readdirSync(phasePath);
            // #5060: Phase Status Module — the single owner of "what state is
            // phase P in?" (ADR-5057 §1/§2).
            const ps = (0, phase_status_cjs_1.phaseStatus)(phasePath, { convention: resolvePhaseIdConvention(ctx) });
            // #3511-class: scope the raw listing to THIS phase's own artifacts
            // before the hasResearch predicate runs, so a stray cross-phase
            // `-RESEARCH.md` sitting in this directory cannot win this phase's
            // lookup.
            const scopedPhaseFiles = scopeToPhase(phaseFiles, dir);
            const hasResearch = scopedPhaseFiles.some((f) => f.endsWith('-RESEARCH.md') || f === 'RESEARCH.md');
            const phaseDirRel = toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx), 'phases', dir)));
            const completion = buildPhaseCompletionProjection(ctx, phaseNumber, phaseDirRel, ps.value.planCount, ps.value.summaryCount, _slashRuntime, resolvePhaseIdConvention(ctx));
            const status = (0, phase_status_cjs_1.toProgressStatus)(ps.value.status, { hasResearch });
            const phaseInfo = {
                number: phaseNumber,
                name: phaseName,
                // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
                // phaseDirRel itself stays relative — buildPhaseCompletionProjection
                // above still joins it against cwd.
                directory: toPosixPath(node_path_1.default.join(cwd, phaseDirRel)),
                status,
                plan_count: ps.value.planCount,
                summary_count: ps.value.summaryCount,
                has_research: hasResearch,
                ...completion,
            };
            phases.push(phaseInfo);
            if (!currentPhase && (status === phase_status_cjs_1.PROGRESS_STATUS.EXECUTED || status === phase_status_cjs_1.PROGRESS_STATUS.IN_PROGRESS || status === phase_status_cjs_1.PROGRESS_STATUS.RESEARCHED)) {
                currentPhase = phaseInfo;
            }
            if (!nextPhase && status === phase_status_cjs_1.PROGRESS_STATUS.PENDING) {
                nextPhase = phaseInfo;
            }
        }
    }
    catch (err) {
        // #5118: the owner's out-of-set report error is not a scan failure to
        // degrade over — the bundle is never assembled over a refused report.
        if (err instanceof VerificationStatusError)
            throw err;
        /* otherwise intentionally empty */
    }
    for (const [num, name] of roadmapPhaseNames) {
        const stripped = (phaseKeyFromToken(num, directoryContext) ?? num).toLowerCase();
        if (!seenPhaseNums.has(stripped)) {
            const checkboxComplete = roadmapCheckboxStates.get(num) === true ||
                roadmapCheckboxStates.get(stripped) === true;
            const completion = buildPhaseCompletionProjection(ctx, num, null, 0, 0, _slashRuntime, resolvePhaseIdConvention(ctx));
            // #5060: this synthetic row has no phase directory at all — the
            // roadmap heading exists but no `seenPhaseNums` disk match was found —
            // so it is the ladder's own NOT_STARTED word, not a derived guess.
            const status = phase_status_cjs_1.PROGRESS_STATUS.NOT_STARTED;
            const phaseInfo = {
                number: num,
                // #3883 (ADR-3473 §8.3): delegate to the canonical slug formula
                // (generateSlugInternal, core-utils.cts) rather than re-implementing
                // it. `maxLen: null` preserves this site's pre-migration untruncated
                // contract.
                name: coreUtils.generateSlugInternal(name, null) ?? '',
                directory: null,
                status,
                plan_count: 0,
                summary_count: 0,
                has_research: false,
                roadmap_complete: checkboxComplete,
                ...completion,
            };
            phases.push(phaseInfo);
            if (!nextPhase && !currentPhase && !checkboxComplete) {
                nextPhase = phaseInfo;
            }
        }
    }
    phases.sort((a, b) => comparePhaseNum(a['number'], b['number'], directoryContext));
    // #3581: the frontier is ROADMAP ORDER, not artifact presence. The disk loop
    // above could claim nextPhase from a stray out-of-order artifact directory
    // (a phase-9 UAT evidence dir while roadmap phase 8 was pending and
    // unscaffolded), silently skipping 8 — and init.progress then disagreed with
    // roadmap.analyze on the same tree. Re-derive from the sorted union: the
    // first phase that has not begun ('pending' | 'not_started') and is not
    // roadmap-complete wins; artifacts still feed each entry's status and
    // completion (corroborating evidence) but no longer outrank the ordering.
    // Aligned trees derive the identical frontier as the loops above; an
    // all-complete milestone finds none and keeps nextPhase null for the
    // completion flow.
    {
        const frontier = phases.find((p) => {
            const st = p['status'];
            return (st === phase_status_cjs_1.PROGRESS_STATUS.PENDING || st === phase_status_cjs_1.PROGRESS_STATUS.NOT_STARTED) && p['roadmap_complete'] !== true;
        });
        if (frontier)
            nextPhase = frontier;
    }
    let pausedAt = null;
    const state = (0, shell_command_projection_cjs_1.platformReadSync)(node_path_1.default.join(planningDir(ctx), 'STATE.md'));
    if (state !== null) {
        const pauseMatch = state.match(/\*\*Paused At:\*\*\s*(.+)/);
        if (pauseMatch)
            pausedAt = pauseMatch[1].trim();
    }
    // #2994: the CURRENT phase's number, used both to expose `phase_mvp_mode`
    // at the top level (so the `mvp-display` step body can consume an
    // already-resolved fact instead of re-invoking `gsd_run query
    // phase.mvp-mode` itself — that inline resolver would otherwise gate a
    // section on a fact the section's own body recomputes, which is circular
    // and self-disabling) and to thread a real `phase_number` into
    // `buildSectionManifestField` below so `state:phase-mvp-mode` is genuinely
    // computed for this workflow rather than permanently false (the previous
    // `buildSectionManifestField(cwd, null, ...)` call passed no phase info at
    // all, so `detectPhaseMvpMode` always short-circuited on the `!phaseNumber`
    // guard).
    const currentPhaseNumber = currentPhase?.['number'] ?? null;
    const phaseMvpMode = detectPhaseMvpMode(ctx, currentPhaseNumber);
    const result = {
        executor_model: resolveModelInternal(ctx, 'gsd-executor'),
        planner_model: resolveModelInternal(ctx, 'gsd-planner'),
        commit_docs: flagOrFalse(config, 'commit_docs'),
        // #3216 review Finding 2: `?? null` so an unresolved milestone still emits
        // the key with an explicit `null` rather than letting JSON.stringify drop
        // it — an omitted key reaches the prompt layer's `{milestone_version}`
        // placeholder as literal, un-substituted text.
        milestone_version: milestone['version'] ?? null,
        milestone_name: milestone['name'] ?? null,
        phases,
        phase_count: phases.length,
        completed_count: phases.filter((p) => p['status'] === phase_status_cjs_1.PROGRESS_STATUS.COMPLETE).length,
        in_progress_count: phases.filter((p) => [phase_status_cjs_1.PROGRESS_STATUS.EXECUTED, phase_status_cjs_1.PROGRESS_STATUS.IN_PROGRESS].includes(p['status'])).length,
        current_phase: currentPhase,
        next_phase: nextPhase,
        paused_at: pausedAt,
        has_work_in_progress: !!currentPhase,
        phase_mvp_mode: phaseMvpMode,
        // #4455 follow-up (code-review finding): PROJECT.md is shared across
        // workstreams — see cmdInitCompleteMilestone's projectPath comment for
        // the full evidence.
        project_exists: pathExistsInternal(ctx, toPosixPath(node_path_1.default.relative(cwd, node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')))),
        roadmap_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        state_exists: node_fs_1.default.existsSync(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        // #4040: partial-init discriminator (see buildInitCompletenessFields) —
        // also adds planning_exists / requirements_exists / milestones_exists so
        // progress.md's init_context routing never has to fall back to Glob.
        ...buildInitCompletenessFields(ctx),
        // #2376: absolute — see comment on phase_dir in cmdInitExecutePhase.
        state_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'STATE.md')),
        roadmap_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'ROADMAP.md')),
        // #4455 follow-up: PROJECT.md is shared across workstreams.
        project_path: toPosixPath(node_path_1.default.join(planningDir(ctx, null), 'PROJECT.md')),
        // #4456 correction: an isolated review pass initially "fixed" this to
        // planningDir(cwd, null) on the assumption that config.json is shared
        // like PROJECT.md (workstream-flag.md's directory diagram marks it
        // `# Shared`) — but ADR-0006's own tests (tests/init.test.cjs, "init
        // handlers honor GSD_WORKSTREAM") assert config_path IS workstream-scoped
        // for execute-phase/new-project/new-milestone/progress, and gsd-test
        // caught the regression immediately. The diagram is stale for
        // config.json specifically (same class of staleness already found for
        // `milestones/` during the #4455 follow-up) — reverted to the
        // workstream-aware planningDir(ctx), matching the established,
        // ADR-governed, tested contract.
        config_path: toPosixPath(node_path_1.default.join(planningDir(ctx), 'config.json')),
    };
    // #2992 (Phase 6.1): additive, optional field — degrades to null, never throws.
    result['section_manifest'] = buildSectionManifestField(ctx, currentPhaseNumber ? { phase_number: currentPhaseNumber } : null, options, 'progress');
    output(withProjectRoot(ctx, result), raw);
}
function detectChildRepos(ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'detectChildRepos');
    const dir = ctx.projectRoot;
    const repos = [];
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return repos;
    }
    for (const entry of entries) {
        if (!entry.isDirectory())
            continue;
        if (entry.name.startsWith('.'))
            continue;
        const fullPath = node_path_1.default.join(dir, entry.name);
        const gitDir = node_path_1.default.join(fullPath, '.git');
        if (node_fs_1.default.existsSync(gitDir)) {
            const statusResult = (0, shell_command_projection_cjs_1.execGit)(['status', '--porcelain'], {
                cwd: fullPath,
                timeout: 5000,
            });
            const hasUncommitted = statusResult['exitCode'] === 0 &&
                statusResult['stdout'].length > 0;
            repos.push({ name: entry.name, path: fullPath, has_uncommitted: hasUncommitted });
        }
    }
    return repos;
}
function cmdInitNewWorkspace(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitNewWorkspace');
    const cwd = ctx.projectRoot;
    const homedir = process.env['HOME'] || node_os_1.default.homedir();
    const defaultBase = node_path_1.default.join(homedir, 'gsd-workspaces');
    const childRepos = detectChildRepos(ctx);
    const gitVersion = (0, shell_command_projection_cjs_1.execGit)(['--version'], { timeout: 5000 });
    const worktreeAvailable = gitVersion['exitCode'] === 0;
    const result = {
        default_workspace_base: defaultBase,
        child_repos: childRepos,
        child_repo_count: childRepos.length,
        worktree_available: worktreeAvailable,
        is_git_repo: pathExistsInternal(ctx, '.git'),
        cwd_repo_name: node_path_1.default.basename(cwd),
    };
    output(withProjectRoot(ctx, result), raw);
}
function cmdInitListWorkspaces(ctx, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitListWorkspaces');
    const homedir = process.env['HOME'] || node_os_1.default.homedir();
    const defaultBase = node_path_1.default.join(homedir, 'gsd-workspaces');
    const workspaces = [];
    if (node_fs_1.default.existsSync(defaultBase)) {
        let entries;
        try {
            entries = node_fs_1.default.readdirSync(defaultBase, { withFileTypes: true });
        }
        catch {
            entries = [];
        }
        for (const entry of entries) {
            if (!entry.isDirectory())
                continue;
            const wsPath = node_path_1.default.join(defaultBase, entry.name);
            const manifestPath = node_path_1.default.join(wsPath, 'WORKSPACE.md');
            if (!node_fs_1.default.existsSync(manifestPath))
                continue;
            let repoCount = 0;
            let hasProject = false;
            let strategy = 'unknown';
            const manifest = (0, shell_command_projection_cjs_1.platformReadSync)(manifestPath);
            if (manifest !== null) {
                const strategyMatch = manifest.match(/^Strategy:\s*(.+)$/m);
                if (strategyMatch)
                    strategy = strategyMatch[1].trim();
                const tableRows = manifest
                    .split('\n')
                    .filter((l) => l.match(/^\|\s*\w/) && !l.includes('Repo') && !l.includes('---'));
                repoCount = tableRows.length;
            }
            hasProject = node_fs_1.default.existsSync(node_path_1.default.join(wsPath, '.planning', 'PROJECT.md'));
            workspaces.push({
                name: entry.name,
                path: wsPath,
                repo_count: repoCount,
                strategy,
                has_project: hasProject,
            });
        }
    }
    const result = {
        workspace_base: defaultBase,
        workspaces,
        workspace_count: workspaces.length,
    };
    output(result, raw);
}
function cmdInitRemoveWorkspace(ctx, name, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdInitRemoveWorkspace');
    const homedir = process.env['HOME'] || node_os_1.default.homedir();
    const defaultBase = node_path_1.default.join(homedir, 'gsd-workspaces');
    if (!name) {
        error('workspace name required for init remove-workspace');
    }
    const wsPath = node_path_1.default.join(defaultBase, name);
    const manifestPath = node_path_1.default.join(wsPath, 'WORKSPACE.md');
    if (!node_fs_1.default.existsSync(wsPath)) {
        error(`Workspace not found: ${wsPath}`);
    }
    const repos = [];
    let strategy = 'unknown';
    const manifestContent = (0, shell_command_projection_cjs_1.platformReadSync)(manifestPath);
    if (manifestContent !== null) {
        try {
            const manifest = manifestContent;
            const strategyMatch = manifest.match(/^Strategy:\s*(.+)$/m);
            if (strategyMatch)
                strategy = strategyMatch[1].trim();
            const lines = manifest.split('\n');
            for (const line of lines) {
                const lineMatch = line.match(/^\|\s*(\S+)\s*\|\s*(\S+)\s*\|\s*(\S+)\s*\|\s*(\S+)\s*\|$/);
                if (lineMatch && lineMatch[1] !== 'Repo' && !lineMatch[1].includes('---')) {
                    repos.push({
                        name: lineMatch[1],
                        source: lineMatch[2],
                        branch: lineMatch[3],
                        strategy: lineMatch[4],
                    });
                }
            }
        }
        catch {
            /* best-effort */
        }
    }
    const dirtyRepos = [];
    for (const repo of repos) {
        const repoPath = node_path_1.default.join(wsPath, repo.name);
        if (!node_fs_1.default.existsSync(repoPath))
            continue;
        const statusResult = (0, shell_command_projection_cjs_1.execGit)(['status', '--porcelain'], {
            cwd: repoPath,
            timeout: 5000,
        });
        if (statusResult['exitCode'] === 0 &&
            statusResult['stdout'].length > 0) {
            dirtyRepos.push(repo.name);
        }
    }
    const result = {
        workspace_name: name,
        workspace_path: wsPath,
        has_manifest: node_fs_1.default.existsSync(manifestPath),
        strategy,
        repos,
        repo_count: repos.length,
        dirty_repos: dirtyRepos,
        has_dirty_repos: dirtyRepos.length > 0,
    };
    // #2402: sibling init commands route through withProjectRoot so response_language
    // (and project_root/agents_installed) reach the workflow; this one didn't.
    output(withProjectRoot(ctx, result), raw);
}
function buildAgentSkillsBlock(config, agentType, ctx, diagnostics) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'buildAgentSkillsBlock');
    const projectRoot = ctx.projectRoot;
    const warn = (message) => {
        process.stderr.write(message);
        if (diagnostics)
            diagnostics.warnings.push(message.replace(/\n+$/, ''));
    };
    if (!config || !config['agent_skills'] || !agentType)
        return '';
    let skillPaths = config['agent_skills'][agentType];
    if (!skillPaths)
        return '';
    if (typeof skillPaths === 'string')
        skillPaths = [skillPaths];
    if (!Array.isArray(skillPaths)) {
        warn(`[agent-skills] WARNING: Agent "${agentType}" has a malformed agent_skills value (expected string or array, got ${typeof skillPaths}) — ignoring\n`);
        return '';
    }
    if (skillPaths.length === 0)
        return '';
    // #5236: the skills location is resolved only once there are entries to resolve, and an id GSD does not resolve
    // has no global skills directory (the same answer as a runtime that does not use one), so a project-relative
    // entry still works there. The id is read the way `init` reads it (normalised, aliases canonicalised), not raw.
    const runtime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(config['runtime']) || 'claude';
    let globalSkillsBase;
    try {
        globalSkillsBase = (0, runtime_homes_cjs_1.getGlobalSkillsBase)(runtime);
    }
    catch (err) {
        if (!(err instanceof runtime_name_policy_cjs_1.UnknownRuntimeError))
            throw err;
        globalSkillsBase = null;
    }
    // Hoist trusted roots computation before the loop: loadTrustedGlobalRoots does
    // realpathSync I/O and should run at most once per call, not once per failing skill.
    // It returns [] cheaply when no roots are configured, so the realpath cost only
    // occurs when the caller has actually set trusted_global_roots.
    const trustedGlobalRoots = (0, security_cjs_1.loadTrustedGlobalRoots)(config);
    // Each entry is either a filesystem include ({ kind: 'include', ref, display }) or a
    // Skill-tool directive ({ kind: 'directive', name }) for plugin-provided namespaced skills.
    const validEntries = [];
    for (const skillPath of skillPaths) {
        if (typeof skillPath !== 'string') {
            warn(`[agent-skills] WARNING: Ignoring non-string skill entry (${typeof skillPath}) — skipping\n`);
            continue;
        }
        if (skillPath.startsWith('global:')) {
            const skillName = skillPath.slice(7);
            if (!skillName) {
                warn(`[agent-skills] WARNING: "global:" prefix with empty skill name — skipping\n`);
                continue;
            }
            // Accept: one or more [A-Za-z0-9_-]+ segments joined by single colons.
            // Rejects: empty segments (::), leading/trailing colon, dots, slashes, backslashes.
            if (!/^[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)*$/.test(skillName)) {
                warn(`[agent-skills] WARNING: Invalid global skill name "${skillName}" — skipping\n`);
                continue;
            }
            const isNamespaced = skillName.includes(':');
            if (isNamespaced) {
                // Plugin-provided namespaced skill: no filesystem path exists locally.
                if (runtime === 'claude') {
                    // Emit a natural-language Skill-tool directive (not a @-include).
                    validEntries.push({ kind: 'directive', name: skillName });
                }
                else {
                    warn(`[agent-skills] WARNING: Plugin-namespaced skill "global:${skillName}" requires a Skill-tool-capable runtime (claude) — skipping on runtime "${runtime}"\n`);
                }
                continue;
            }
            // Non-namespaced bare name: attempt filesystem resolution as before.
            if (globalSkillsBase === null) {
                warn(`[agent-skills] WARNING: Runtime "${runtime}" does not use a skills directory — "global:${skillName}" is not supported on this runtime\n`);
                continue;
            }
            const globalSkillDir = (0, runtime_homes_cjs_1.getGlobalSkillDir)(runtime, skillName);
            const globalSkillMd = node_path_1.default.join(globalSkillDir, 'SKILL.md');
            const displayPath = (0, runtime_homes_cjs_1.getGlobalSkillDisplayPath)(runtime, skillName);
            if (!node_fs_1.default.existsSync(globalSkillMd)) {
                warn(`[agent-skills] WARNING: Global skill not found at "${displayPath}/SKILL.md" — skipping\n`);
                continue;
            }
            const globalSkillMdContained = (0, security_cjs_1.tryWithinRoot)(globalSkillMd, globalSkillsBase, security_cjs_1.PathAcceptance.AbsoluteInsideRoot);
            if (globalSkillMdContained === null) {
                const acceptedViaTrustedRoot = trustedGlobalRoots.some((root) => (0, security_cjs_1.tryWithinRoot)(globalSkillMd, root, security_cjs_1.PathAcceptance.AbsoluteInsideRoot) !== null);
                if (!acceptedViaTrustedRoot) {
                    warn(`[agent-skills] WARNING: Global skill "${skillName}" failed path check (symlink escape?) — skipping\n`);
                    continue;
                }
                // Intentionally a direct stderr write, NOT warn(): this is an acceptance
                // trace, not a skip, so it must not land in the diagnostics warnings[].
                process.stderr.write(`[agent-skills] NOTE: Global skill "${skillName}" accepted via trusted_global_roots (resolves outside the default skills dir)\n`);
            }
            // `ref` is an emitted display token, not a path anything reads or writes
            // through — the containment check above is a gate, not a path producer.
            // Emitting the validated (realpath-resolved, platform-separator) value
            // instead of this literal broke symlinked skill dirs and Windows output.
            // The only filesystem read here (existsSync above) already ran on the
            // lexical path before containment was checked, so ADR-4650's "use the
            // validated value" rule doesn't apply to this emission.
            validEntries.push({ kind: 'include', ref: `${globalSkillDir}/SKILL.md`, display: displayPath });
            continue;
        }
        const skillPathContained = (0, security_cjs_1.tryWithinRoot)(skillPath, projectRoot);
        if (skillPathContained === null) {
            warn(`[agent-skills] WARNING: Skipping unsafe path "${skillPath}": not confined to the project directory\n`);
            continue;
        }
        // ADR-4650: the validated value is the value used — never re-derive from raw input.
        const skillMdPath = node_path_1.default.join(skillPathContained, 'SKILL.md');
        if (!node_fs_1.default.existsSync(skillMdPath)) {
            // #2941: if the bare name matches a global skill, hint at the global: prefix.
            // The bare name resolves as project-relative (which doesn't exist), but the
            // user likely meant to reference a global skill. getGlobalSkillDir is already
            // imported for the global: branch above; guard on globalSkillsBase being non-null
            // since runtimes without a skills directory don't support the prefix.
            let hint = '';
            if (globalSkillsBase !== null) {
                const baseName = node_path_1.default.basename(skillPath);
                const globalDir = (0, runtime_homes_cjs_1.getGlobalSkillDir)(runtime, baseName);
                if (globalDir && node_fs_1.default.existsSync(node_path_1.default.join(globalDir, 'SKILL.md'))) {
                    hint = ` — a global skill named "${baseName}" exists; use "global:${baseName}" to reference it`;
                }
            }
            warn(`[agent-skills] WARNING: Skill not found at "${skillPath}/SKILL.md"${hint} — skipping\n`);
            continue;
        }
        validEntries.push({ kind: 'include', ref: `${skillPath}/SKILL.md`, display: skillPath });
    }
    if (validEntries.length === 0) {
        warn(`[agent-skills] WARNING: Agent "${agentType}" has ${skillPaths.length} configured skill path(s) but none resolved to a valid skill — all were skipped (see warnings above)\n`);
        return '';
    }
    const lines = validEntries.map((entry) => {
        if (entry.kind === 'directive') {
            return `- Load the \`${entry.name}\` skill via the Skill tool before proceeding (plugin-provided).`;
        }
        return `- @${(0, shell_command_projection_cjs_1.posixNormalize)(String(entry.ref))}`;
    }).join('\n');
    return `<agent_skills>\nRead these user-configured skills:\n${lines}\n</agent_skills>`;
}
function cmdAgentSkills(ctx, agentType, raw, jsonMode, skillsOnly = false) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdAgentSkills');
    if (!agentType) {
        output('', raw, '');
        return;
    }
    // The context is already anchored to the project root (#1415/#1366 cwd-drift fix): the dispatcher resolves it once.
    const projectRoot = ctx.projectRoot;
    const { config, source, degraded } = loadConfigResolved(ctx);
    const diagnostics = { warnings: [] };
    let block = buildAgentSkillsBlock(config, agentType, ctx, diagnostics);
    // #2454: Agent prompt fallback for AGENTS-native runtimes where named
    // subagents are NOT dispatchable (kimi-code, kimi, opencode, kilo, etc.).
    // On these runtimes, workflows inject ${AGENT_SKILLS_*} into the dispatch
    // prompt of a built-in subagent (coder/explore/plan). If no
    // model_profile_overrides or agent_skills config entry exists, the block
    // is empty — but the agent's prompt CONTENT is installed on disk at the
    // runtime's agents directory. Read it as a fallback so the persona survives
    // the dispatch even without explicit config opt-in.
    //
    // GATED to non-claude runtimes: Claude Code supports named subagent dispatch
    // and its ${AGENT_SKILLS_*} contract is a skills-injection path, not a
    // persona fallback. Triggering the fallback for claude would change the
    // documented "unconfigured → empty block" contract that agent-skills tests
    // pin.
    //
    // #4407 (ADR-4139 stream 2): this is the one place GSD's own agent-persona
    // content is served through a real code seam rather than an eagerly
    // @-included file, so the compact/canonical choice is made here in code
    // (a real exit code) instead of a prose config-get gate. Compact is tried
    // first when requested; a missing compact sibling falls back to canonical
    // with the fallback disclosed in the payload itself, never a silent switch.
    //
    // #5122: `skillsOnly` (the CLI's `--skills-only`) is the agent's own
    // self-load. It wants configured skills and nothing else, so it skips the
    // fallback on every runtime — otherwise a non-Claude agent reads its own
    // persona back into itself as if it were a skills block.
    let agentPayloadVariant = null;
    if (!block && !skillsOnly) {
        const runtime = (0, runtime_name_policy_cjs_1.resolveRuntimeNameFromCandidates)(config ? config['runtime'] : undefined, process.env['GSD_RUNTIME']) || 'claude';
        if (runtime !== 'claude') {
            const agentCheck = checkAgentsInstalled(runtime, projectRoot);
            const agentsDir = agentCheck?.agents_dir;
            if (typeof agentsDir === 'string' && agentsDir.length > 0) {
                const compactRequested = readConfigJsonBoolean(ctx, ['workflow', 'compact_content']);
                const compactContent = compactRequested
                    ? readNonEmptyFileOrNull(node_path_1.default.join(agentsDir, `${agentType}.compact.md`))
                    : null;
                if (compactContent !== null) {
                    block = compactContent;
                    agentPayloadVariant = 'compact';
                }
                else {
                    const canonicalContent = readNonEmptyFileOrNull(node_path_1.default.join(agentsDir, `${agentType}.md`));
                    if (canonicalContent !== null) {
                        block = compactRequested
                            ? `<!-- gsd: no compact payload registered for ${agentType}; serving canonical -->\n\n${canonicalContent}`
                            : canonicalContent;
                        agentPayloadVariant = 'canonical';
                    }
                }
            }
        }
    }
    // Compute configured + reason for diagnostic output.
    const agentSkillsMap = (config && config['agent_skills'] && typeof config['agent_skills'] === 'object')
        ? config['agent_skills']
        : {};
    const configured = Object.prototype.hasOwnProperty.call(agentSkillsMap, agentType);
    let reason;
    let skillPaths = configured ? agentSkillsMap[agentType] : [];
    if (!configured) {
        reason = 'not_configured';
        skillPaths = [];
    }
    else {
        // Normalize paths to array
        if (typeof skillPaths === 'string')
            skillPaths = [skillPaths];
        if (!Array.isArray(skillPaths))
            skillPaths = [];
        const pathsArr = skillPaths;
        // Fix 3: treat "" (empty string) as configured_empty — all-blank entries = no meaningful paths.
        // An array of all empty/blank strings has length > 0 but zero meaningful paths.
        const nonBlankPaths = pathsArr.filter(p => typeof p === 'string' && p.trim().length > 0);
        if (pathsArr.length === 0 || nonBlankPaths.length === 0) {
            // configured with empty array / "" / all-blank entries
            reason = 'configured_empty';
            // Reflect zero meaningful paths in the normalized array used for skills_count
            skillPaths = [];
            try {
                process.stderr.write(`[agent-skills] WARNING: Agent "${agentType}" is configured in agent_skills but has no skill paths — skills_count will be 0\n`);
            }
            catch { /* stderr might be closed */ }
        }
        else if (!block) {
            // configured with paths but all failed to resolve (warnings already emitted by buildAgentSkillsBlock)
            reason = 'configured_unresolved';
        }
        else {
            reason = 'resolved';
        }
    }
    const normalizedPaths = Array.isArray(skillPaths) ? skillPaths : [];
    if (jsonMode) {
        // Build the Resolution<AgentSkillsValue> envelope and embed .value additively.
        // Flat fields are retained unchanged for back-compat; value formalises the
        // Resolution convention (ADR-1411 P3, #1416). source/degraded/agent_payload_variant
        // remain config-provenance extras, outside the Resolution<T> envelope.
        const resolution = (0, resolution_cjs_1.makeResolution)({ block: block || '', skills_count: normalizedPaths.length }, { configured, reason, warnings: diagnostics.warnings });
        output({
            agent_type: agentType,
            block: block || '',
            skills_count: normalizedPaths.length,
            warnings: diagnostics.warnings,
            configured,
            reason,
            source,
            degraded,
            agent_payload_variant: agentPayloadVariant,
            value: resolution.value,
        }, raw);
        return;
    }
    // #1400: emit the raw block via the synchronous-flush output() helper (the same
    // one the --json branch uses) rather than process.stdout.write + process.exit(0).
    // When stdout is a pipe/file (how workflows consume this via command
    // substitution) the async stdout buffer is torn down by process.exit() before
    // it drains — on Windows this reliably truncates the write to 0 bytes, so every
    // ${AGENT_SKILLS_*} substitution expands empty. output() writes every byte with
    // writeAllSync and returns, letting the event loop drain naturally.
    output(block || '', true, block || '');
}
/**
 * A directory entry that is a directory, or a symlink that resolves to one (#6719): a skill pack
 * installed through a link is still a skill directory. A dangling link or a link to a file is not,
 * and is skipped rather than thrown on.
 */
function isDirectoryEntry(parent, entry) {
    if (entry.isDirectory())
        return true;
    if (!entry.isSymbolicLink())
        return false;
    try {
        return node_fs_1.default.statSync(node_path_1.default.join(parent, entry.name)).isDirectory();
    }
    catch {
        return false;
    }
}
function buildSkillManifest(ctx, skillsDir = null) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'buildSkillManifest');
    const cwd = ctx.projectRoot;
    const canonicalRoots = skillsDir
        ? [
            {
                root: node_path_1.default.resolve(skillsDir),
                path: node_path_1.default.resolve(skillsDir),
                scope: 'custom',
                present: node_fs_1.default.existsSync(skillsDir),
                kind: 'skills',
            },
        ]
        : [
            {
                root: '.claude/skills',
                path: node_path_1.default.join(cwd, '.claude', 'skills'),
                scope: 'project',
                kind: 'skills',
            },
            {
                root: '.agents/skills',
                path: node_path_1.default.join(cwd, '.agents', 'skills'),
                scope: 'project',
                kind: 'skills',
            },
            {
                root: '.cursor/skills',
                path: node_path_1.default.join(cwd, '.cursor', 'skills'),
                scope: 'project',
                kind: 'skills',
            },
            {
                root: '.github/skills',
                path: node_path_1.default.join(cwd, '.github', 'skills'),
                scope: 'project',
                kind: 'skills',
            },
            {
                root: '.codex/skills',
                path: node_path_1.default.join(cwd, '.codex', 'skills'),
                scope: 'project',
                kind: 'skills',
            },
            {
                root: '~/.claude/skills',
                path: (0, runtime_homes_cjs_1.getGlobalSkillsBase)('claude'),
                scope: 'global',
                kind: 'skills',
            },
            {
                // ADR-1239 upgrade 3 (#2088): Codex's canonical skill root is
                // $HOME/.agents/skills (per codex core-skills loader.rs), resolved via
                // the skills-kind `home` override in getGlobalSkillsBase.
                root: '~/.agents/skills',
                path: (0, runtime_homes_cjs_1.getGlobalSkillsBase)('codex'),
                scope: 'global',
                kind: 'skills',
            },
            {
                // Codex's deprecated fallback skill root ($CODEX_HOME/skills). Kept as a
                // discovery-only legacy root so pre-move installs remain inventoried;
                // GSD no longer installs here (#2088).
                root: '~/.codex/skills',
                path: node_path_1.default.join((0, runtime_homes_cjs_1.getGlobalConfigDir)('codex'), 'skills'),
                scope: 'global',
                kind: 'skills',
                deprecated: true,
            },
            {
                root: '.claude/gsd-core/skills',
                path: node_path_1.default.join(node_os_1.default.homedir(), '.claude', 'gsd-core', 'skills'),
                scope: 'import-only',
                kind: 'skills',
                deprecated: true,
            },
            {
                root: '.claude/commands/gsd',
                path: node_path_1.default.join(node_os_1.default.homedir(), '.claude', 'commands', 'gsd'),
                scope: 'legacy-commands',
                kind: 'commands',
                deprecated: true,
            },
        ];
    const skills = [];
    const roots = [];
    let legacyClaudeCommandsInstalled = false;
    for (const rootInfo of canonicalRoots) {
        const rootPath = rootInfo.path;
        const rootSummary = {
            root: rootInfo.root,
            path: rootPath,
            scope: rootInfo.scope,
            present: node_fs_1.default.existsSync(rootPath),
            deprecated: !!rootInfo.deprecated,
        };
        if (!rootSummary.present) {
            roots.push(rootSummary);
            continue;
        }
        if (rootInfo.kind === 'commands') {
            let entries = [];
            try {
                entries = node_fs_1.default.readdirSync(rootPath, { withFileTypes: true });
            }
            catch {
                roots.push(rootSummary);
                continue;
            }
            const commandFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md'));
            rootSummary.command_count = commandFiles.length;
            if (rootSummary.command_count > 0)
                legacyClaudeCommandsInstalled = true;
            roots.push(rootSummary);
            continue;
        }
        let entries;
        try {
            entries = node_fs_1.default.readdirSync(rootPath, { withFileTypes: true });
        }
        catch {
            roots.push(rootSummary);
            continue;
        }
        // Track skill names seen within this root to deduplicate dual-routed concretes
        // (e.g. spec-phase nested under both gsd-ns-workflow and gsd-ns-manage).
        const seenNamesInRoot = new Set();
        function pushSkillEntry(
        // relPath must use forward slashes on all platforms (manifest paths are
        // posix-style for cross-platform stability; flat entries use template
        // literals that always produce '/'; nested entries are joined below
        // with explicit '/' separators rather than path.join).
        relPath, content, sourcePath) {
            const frontmatter = extractFrontmatter(content, sourcePath);
            const dirPart = relPath.replace(/\/SKILL\.md$/, '');
            const stem = dirPart.includes('/') ? dirPart.split('/').pop() : dirPart;
            const name = frontmatter['name'] || stem;
            if (seenNamesInRoot.has(name))
                return false; // dedupe dual-routed concretes
            seenNamesInRoot.add(name);
            const description = frontmatter['description'] || '';
            const triggers = [];
            // TRIGGER lines are read from the body after the block `extractFrontmatter` read (the
            // one fence owner), so a `---` inside a frontmatter value cannot start the body early.
            const block = frontmatterBlock(content);
            if (block) {
                const triggerLines = block.rest.match(/^TRIGGER\s+when:\s*(.+)$/gmi);
                if (triggerLines) {
                    for (const line of triggerLines) {
                        const m = line.match(/^TRIGGER\s+when:\s*(.+)$/i);
                        if (m)
                            triggers.push(m[1].trim());
                    }
                }
            }
            skills.push({
                name,
                description,
                triggers,
                path: dirPart,
                file_path: relPath,
                root: rootInfo.root,
                scope: rootInfo.scope,
                installed: rootInfo.scope !== 'import-only',
                deprecated: !!rootInfo.deprecated,
            });
            return true;
        }
        let skillCount = 0;
        for (const entry of entries) {
            // #6719: a skill installed through a directory symlink is a skill directory too.
            if (!isDirectoryEntry(rootPath, entry))
                continue;
            const skillMdPath = node_path_1.default.join(rootPath, entry.name, 'SKILL.md');
            const content = capabilityLedger.readSkillFile(skillMdPath);
            if (content !== null) {
                if (pushSkillEntry(`${entry.name}/SKILL.md`, content, skillMdPath))
                    skillCount++;
            }
            // Nested layout: <entry>/skills/<stem>/SKILL.md
            // Used by cline, qwen, hermes, augment, trae, antigravity (#69 nested=true).
            // Descend exactly one level into <entry>/skills/ — no deeper recursion.
            // Scope to gsd-ns-* routers only: never vacuum up an unrelated user skill
            // that happens to have its own `skills/` subdirectory.
            if (!entry.name.startsWith('gsd-ns-'))
                continue;
            const nestedSkillsDir = node_path_1.default.join(rootPath, entry.name, 'skills');
            let nestedEntries = [];
            try {
                nestedEntries = node_fs_1.default.readdirSync(nestedSkillsDir, { withFileTypes: true });
            }
            catch {
                // No skills/ subdir — flat layout or unreadable; nothing to do.
                nestedEntries = [];
            }
            for (const nested of nestedEntries) {
                if (!nested.isDirectory())
                    continue;
                const nestedSkillMd = node_path_1.default.join(nestedSkillsDir, nested.name, 'SKILL.md');
                const nestedContent = capabilityLedger.readSkillFile(nestedSkillMd);
                if (nestedContent === null)
                    continue;
                // Use forward-slash separator explicitly so manifest paths are posix-style
                // on all platforms, matching the flat-layout behaviour above.
                const relPath = `${entry.name}/skills/${nested.name}/SKILL.md`;
                if (pushSkillEntry(relPath, nestedContent, nestedSkillMd))
                    skillCount++;
            }
        }
        rootSummary.skill_count = skillCount;
        roots.push(rootSummary);
    }
    skills.sort((a, b) => {
        const rootCmp = a.root.localeCompare(b.root);
        return rootCmp !== 0 ? rootCmp : a.name.localeCompare(b.name);
    });
    const gsdSkillsInstalled = skills.some((skill) => skill.name.startsWith('gsd-'));
    return {
        skills,
        roots,
        installation: {
            gsd_skills_installed: gsdSkillsInstalled,
            legacy_claude_commands_installed: legacyClaudeCommandsInstalled,
        },
        counts: {
            skills: skills.length,
            roots: roots.length,
        },
    };
}
function cmdSkillManifest(ctx, args, raw) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdSkillManifest');
    const skillsDirIdx = args.indexOf('--skills-dir');
    const skillsDir = skillsDirIdx >= 0 && args[skillsDirIdx + 1] ? args[skillsDirIdx + 1] : null;
    const manifest = buildSkillManifest(ctx, skillsDir);
    if (args.includes('--write')) {
        // #3964: write beside the project's own artifacts (planningDir is
        // project- and workstream-aware), not the flat root.
        const planDir = planningDir(ctx);
        if (node_fs_1.default.existsSync(planDir)) {
            const manifestPath = node_path_1.default.join(planDir, 'skill-manifest.json');
            (0, shell_command_projection_cjs_1.platformWriteSync)(manifestPath, JSON.stringify(manifest, null, 2));
        }
    }
    output(manifest, raw);
}
module.exports = {
    cmdInitExecutePhase,
    cmdInitPlanPhase,
    cmdInitNewProject,
    cmdInitNewMilestone,
    cmdInitQuick,
    cmdInitQuickBatch,
    cmdInitIngestDocs,
    cmdInitOnboard,
    cmdInitResume,
    cmdInitVerifyWork,
    cmdInitPhaseOp,
    cmdInitCodeReview,
    cmdInitReview,
    cmdInitDiscussPhaseAssumptions,
    cmdInitTodos,
    cmdInitMilestoneOp,
    cmdInitMapCodebase,
    cmdInitProgress,
    cmdInitManager,
    cmdInitCompleteMilestone,
    cmdInitAutonomous,
    cmdInitDocsUpdate,
    cmdInitUpdate,
    cmdInitTransition,
    cmdInitDebug,
    cmdInitNewWorkspace,
    cmdInitListWorkspaces,
    cmdInitRemoveWorkspace,
    detectChildRepos,
    buildAgentSkillsBlock,
    cmdAgentSkills,
    buildSkillManifest,
    cmdSkillManifest,
    renderPendingTodosMarkdown,
};
