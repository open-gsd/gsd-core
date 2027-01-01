'use strict';

/**
 * The 2c-3 program of #6898 (epic #4908, ADR-4908 section 3): the exported library functions of the state,
 * phase, milestone-lock, state-contract (#6933) and workstream (#6935) modules take the ProjectContext, not a
 * hand-resolved string root.
 *
 * Contract: an exported function that took the project root as a string now takes `ctx: ProjectContext` and
 * guards it with `requireProjectContext`, so a string fails with a TypeError naming the function. Five of them
 * (`writeStateMd`, `syncStateFrontmatter`, `syncAndPreserveStateMd`, `readStateHeadFreshness`,
 * `countRoadmapPhases`) keep an optional context: an absent one is still the "unreadable root" answer, a present
 * non-context fails loud. A later tranche of the program adds its exports to the table below.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { createTempProject, createTempGitProject, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const state = require('../gsd-core/bin/lib/state.cjs');
const phase = require('../gsd-core/bin/lib/phase.cjs');
const milestone = require('../gsd-core/bin/lib/milestone.cjs');
const lock = require('../gsd-core/bin/lib/milestone-lock.cjs');
const contract = require('../gsd-core/bin/lib/state-contract.cjs');
const store = require('../gsd-core/bin/lib/active-workstream-store.cjs');
const workstream = require('../gsd-core/bin/lib/workstream.cjs');
const inventory = require('../gsd-core/bin/lib/workstream-inventory.cjs');
const planningWorkspace = require('../gsd-core/bin/lib/planning-workspace.cjs');
const checkRouter = require('../gsd-core/bin/lib/check-command-router.cjs');
const checkAutoMode = require('../gsd-core/bin/lib/check-auto-mode.cjs');
const decisionSupport = require('../gsd-core/bin/lib/decision-coverage-support.cjs');
const gapChecker = require('../gsd-core/bin/lib/gap-checker.cjs');
const gateApiCoverage = require('../gsd-core/bin/lib/gate-api-coverage-verify-pre.cjs');
const gateConfig = require('../gsd-core/bin/lib/gate-config.cjs');
const gateContextDrift = require('../gsd-core/bin/lib/gate-context-drift.cjs');
const gateDecisionPlan = require('../gsd-core/bin/lib/gate-decision-coverage-plan.cjs');
const gateDecisionVerify = require('../gsd-core/bin/lib/gate-decision-coverage-verify.cjs');
const gateEvaluationScope = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const gateGapPlanPost = require('../gsd-core/bin/lib/gate-gap-analysis-plan-post.cjs');
const gatePhaseContext = require('../gsd-core/bin/lib/gate-phase-context.cjs');
const gatePredicate = require('../gsd-core/bin/lib/gate-predicate.cjs');
const gateProhibition = require('../gsd-core/bin/lib/gate-prohibition-enforcement.cjs');
const gateSchemaDrift = require('../gsd-core/bin/lib/gate-schema-drift.cjs');
const gateTddRed = require('../gsd-core/bin/lib/gate-tdd-red-evidence.cjs');
const gateTddReview = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');
const gateUiPlan = require('../gsd-core/bin/lib/gate-ui-plan.cjs');
const gateUiSafety = require('../gsd-core/bin/lib/gate-ui-safety.cjs');
const gateVerifyPaths = require('../gsd-core/bin/lib/gate-verify-command-paths.cjs');
const gateVerifyDirections = require('../gsd-core/bin/lib/gate-verify-failure-directions.cjs');
const healthDiagnostic = require('../gsd-core/bin/lib/health-diagnostic.cjs');
const planningInspect = require('../gsd-core/bin/lib/planning-inspect.cjs');
const planningSnapshot = require('../gsd-core/bin/lib/planning-snapshot.cjs');
const verification = require('../gsd-core/bin/lib/verification.cjs');

const GUARD_MESSAGE = 'a ProjectContext is required';
const T = 1_000_000;

function isGuardError(name) {
  return (err) =>
    err instanceof TypeError && err.message.includes(`${name}:`) && err.message.includes(GUARD_MESSAGE);
}

function statePathOf(dir) {
  return path.join(dir, '.planning', 'STATE.md');
}

/** Remove one file if it exists (the lock file a test planted or a claim left behind). */
function removeFile(file) {
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

/**
 * One row per exported function that took a string root. `root` is the value under test, `dir` a real
 * project. `optional` rows accept `undefined` (an absent root); `safe` rows run end to end on an empty
 * fixture, the others print, lock or write and are exercised for the guard only.
 */
const CASES = [
  { module: 'state', name: 'writeStateMd', optional: true, safe: false, rootIndex: 3,
    run: (root, dir) => state.writeStateMd(statePathOf(dir), '# State\n', { kind: 'rebuild' }, root) },
  { module: 'state', name: 'readModifyWriteStateMd', optional: false, safe: false, rootIndex: 2,
    run: (root, dir) => state.readModifyWriteStateMd(statePathOf(dir), (content) => content, root) },
  { module: 'state', name: 'syncStateFrontmatter', optional: true, safe: true, rootIndex: 1,
    run: (root) => state.syncStateFrontmatter('# State\n', root) },
  { module: 'state', name: 'assertVerificationReportsReadable', optional: false, safe: true, rootIndex: 1,
    run: (root) => state.assertVerificationReportsReadable('body', root) },
  { module: 'state', name: 'statePhaseDirsToScan', optional: false, safe: true, rootIndex: 0,
    run: (root) => state.statePhaseDirsToScan(root) },
  { module: 'state', name: 'syncAndPreserveStateMd', optional: true, safe: false, rootIndex: 3,
    run: (root, dir) => state.syncAndPreserveStateMd('a', 'b', statePathOf(dir), root, {}) },
  { module: 'state', name: 'readStateHeadFreshness', optional: true, safe: true, rootIndex: 0,
    run: (root) => state.readStateHeadFreshness(root, null) },
  { module: 'state', name: 'updatePerformanceMetricsSection', optional: false, safe: true, rootIndex: 1,
    run: (root) => state.updatePerformanceMetricsSection('# State\n', root, '1', 1, 1) },
  { module: 'state', name: 'applyStateWriteIntent', optional: false, safe: false, rootIndex: 3,
    run: (root, dir) => state.applyStateWriteIntent(statePathOf(dir), {}, (content) => content, root) },
  { module: 'state', name: 'cmdStateSnapshot', optional: false, safe: false, rootIndex: 0,
    run: (root) => state.cmdStateSnapshot(root, true) },
  { module: 'phase', name: 'cmdPhasesList', optional: false, safe: false, rootIndex: 0,
    run: (root) => phase.cmdPhasesList(root, {}, true) },
  { module: 'phase', name: 'cmdFindPhase', optional: false, safe: false, rootIndex: 0,
    run: (root) => phase.cmdFindPhase(root, '1', true) },
  { module: 'phase', name: 'cmdPhasePlanIndex', optional: false, safe: false, rootIndex: 0,
    run: (root) => phase.cmdPhasePlanIndex(root, '1', true) },
  { module: 'phase', name: 'resolvePlanAgentHint', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.resolvePlanAgentHint(root, '1', '01-01') },
  { module: 'phase', name: 'listPhaseAgentHints', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.listPhaseAgentHints(root, '1') },
  { module: 'phase', name: 'listAllPhaseAgentHints', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.listAllPhaseAgentHints(root) },
  { module: 'phase', name: 'resolvePlanAgentHintAcrossPhases', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.resolvePlanAgentHintAcrossPhases(root, '01-01') },
  { module: 'phase', name: 'resolvePlanExecutorRuntime', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.resolvePlanExecutorRuntime(root, '1', '01-01') },
  { module: 'lock', name: 'claimMilestonePhase', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.claimMilestonePhase(root, '1', T) },
  { module: 'lock', name: 'checkMilestonePosition', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.checkMilestonePosition(root, '1', T) },
  { module: 'lock', name: 'checkMilestoneConflictForPhase', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.checkMilestoneConflictForPhase(root, '1', T) },
  { module: 'lock', name: 'releaseMilestonePhase', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.releaseMilestonePhase(root, '1') },
  { module: 'contract', name: 'buildStateContract', optional: false, safe: true, rootIndex: 0,
    run: (root) => contract.buildStateContract(root, { now: () => 0 }) },
  { module: 'contract', name: 'publishStateContract', optional: false, safe: true, rootIndex: 0,
    run: (root) => contract.publishStateContract(root, { now: () => 0 }) },
  { module: 'store', name: 'createSharedPointerAdapter', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.createSharedPointerAdapter(root) },
  { module: 'store', name: 'createSessionScopedPointerAdapter', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.createSessionScopedPointerAdapter(root) },
  { module: 'store', name: 'pickActiveWorkstreamAdapter', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.pickActiveWorkstreamAdapter(root) },
  { module: 'store', name: 'pickActiveWorkstreamAdapterChain', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.pickActiveWorkstreamAdapterChain(root) },
  { module: 'store', name: 'getActiveWorkstream', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.getActiveWorkstream(root) },
  { module: 'store', name: 'peekActiveWorkstream', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.peekActiveWorkstream(root) },
  { module: 'store', name: 'diagnoseUnresolvedActiveWorkstream', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.diagnoseUnresolvedActiveWorkstream(root) },
  { module: 'store', name: 'setActiveWorkstream', optional: false, safe: false, rootIndex: 0,
    run: (root) => store.setActiveWorkstream(root, 'alpha') },
  { module: 'store', name: 'clearActiveWorkstream', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.clearActiveWorkstream(root) },
  { module: 'store', name: 'resolveActiveWorkstream', optional: false, safe: true, rootIndex: 0,
    run: (root) => store.resolveActiveWorkstream(root, [], {}, { getStored: () => null }) },
  { module: 'workstream', name: 'migrateToWorkstreams', optional: false, safe: false, rootIndex: 0,
    run: (root) => workstream.migrateToWorkstreams(root, 'default') },
  { module: 'workstream', name: 'getOtherActiveWorkstreams', optional: false, safe: true, rootIndex: 0,
    run: (root) => workstream.getOtherActiveWorkstreams(root, 'alpha') },
  { module: 'inventory', name: 'workstreamsRoot', optional: false, safe: true, rootIndex: 0,
    run: (root) => inventory.workstreamsRoot(root) },
  { module: 'inventory', name: 'inspectWorkstream', optional: false, safe: true, rootIndex: 0,
    run: (root) => inventory.inspectWorkstream(root, 'alpha') },
  { module: 'inventory', name: 'listWorkstreamInventories', optional: false, safe: true, rootIndex: 0,
    run: (root) => inventory.listWorkstreamInventories(root) },
  { module: 'inventory', name: 'getOtherActiveWorkstreamInventories', optional: false, safe: true, rootIndex: 0,
    run: (root) => inventory.getOtherActiveWorkstreamInventories(root, 'alpha') },
  { module: 'inventory', name: 'countRoadmapPhases', optional: true, safe: true, rootIndex: 2,
    run: (root, dir) => inventory.countRoadmapPhases(path.join(dir, '.planning', 'ROADMAP.md'), 0, root) },

  // #6936: the gates and checks. The check-router wrappers hand the context to the gate that guards it, so the error
  // names that gate (`verb`); the router may not import project-context.
  { module: 'checkRouter', name: 'cmdTddReviewCheckpoint', verb: 'evaluateTddReviewCheckpoint', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkRouter.cmdTddReviewCheckpoint(root, [], true) },
  { module: 'checkRouter', name: 'cmdTddRedEvidence', verb: 'evaluateTddRedEvidence', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkRouter.cmdTddRedEvidence(root, [], true) },
  { module: 'checkRouter', name: 'cmdVerifyCommandPaths', verb: 'evaluateVerifyCommandPaths', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkRouter.cmdVerifyCommandPaths(root, [], true) },
  { module: 'checkRouter', name: 'cmdVerifyFailureDirections', verb: 'evaluateVerifyFailureDirections', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkRouter.cmdVerifyFailureDirections(root, [], true) },
  { module: 'checkRouter', name: 'cmdGapAnalysisPlanPost', verb: 'evaluateGapAnalysisPlanPost', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkRouter.cmdGapAnalysisPlanPost(root, [], true) },
  { module: 'checkRouter', name: 'cmdCheckPredicate', verb: 'evaluateCheckPredicate', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkRouter.cmdCheckPredicate(root, [], true) },
  { module: 'gapChecker', name: 'runGapAnalysis', optional: false, safe: false, rootIndex: 0,
    run: (root, dir) => gapChecker.runGapAnalysis(root, path.join(dir, '.planning', 'phases', '01-x'), {}) },
  { module: 'gapChecker', name: 'cmdGapAnalysis', optional: false, safe: false, rootIndex: 0,
    run: (root) => gapChecker.cmdGapAnalysis(root, [], true) },
  { module: 'gateApiCoverage', name: 'readPhaseScope', optional: false, safe: false, rootIndex: 0,
    run: (root, dir) => gateApiCoverage.readPhaseScope(root, path.join(dir, '.planning', 'phases', '01-x'), '1') },
  { module: 'checkAutoMode', name: 'readAutoModeState', optional: false, safe: false, rootIndex: 0,
    run: (root) => checkAutoMode.readAutoModeState(root) },
  { module: 'decisionSupport', name: 'resolveTrackerBodies', optional: false, safe: false, rootIndex: 0,
    run: (root) => decisionSupport.resolveTrackerBodies(root, []) },
  { module: 'decisionSupport', name: 'phaseCommitMessages', optional: false, safe: false, rootIndex: 0,
    run: (root) => decisionSupport.phaseCommitMessages(root, '.planning/phases/01-x') },
  { module: 'decisionSupport', name: 'readModifiedFilesContent', optional: false, safe: false, rootIndex: 0,
    run: (root) => decisionSupport.readModifiedFilesContent(root, []) },
  { module: 'gateConfig', name: 'readWorkflowConfigValue', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateConfig.readWorkflowConfigValue(root, 'workflow.decision_coverage_gate') },
  { module: 'gateConfig', name: 'isDecisionCoverageGateEnabled', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateConfig.isDecisionCoverageGateEnabled(root) },
  { module: 'gateEvaluationScope', name: 'commitIsAncestor', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateEvaluationScope.commitIsAncestor(root, 'a', 'b') },
  { module: 'gateEvaluationScope', name: 'createAncestryCheck', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateEvaluationScope.createAncestryCheck(root) },
  { module: 'gateEvaluationScope', name: 'resolveEvaluationScope', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateEvaluationScope.resolveEvaluationScope(root, { kind: 'phase', phase: '1' }, {}) },
  { module: 'gatePhaseContext', name: 'resolveContainedPath', optional: false, safe: false, rootIndex: 1,
    run: (root) => gatePhaseContext.resolveContainedPath('x', root) },
  { module: 'gatePhaseContext', name: 'resolvePhaseDir', optional: false, safe: false, rootIndex: 0,
    run: (root) => gatePhaseContext.resolvePhaseDir(root, '1') },
  { module: 'gatePhaseContext', name: 'resolvePhaseDirByToken', optional: false, safe: false, rootIndex: 0,
    run: (root, dir) => gatePhaseContext.resolvePhaseDirByToken(root, path.join(dir, '.planning', 'phases'), '1') },
  { module: 'gatePhaseContext', name: 'locateUiSpec', optional: false, safe: false, rootIndex: 0,
    run: (root) => gatePhaseContext.locateUiSpec(root, '1') },
  { module: 'gatePhaseContext', name: 'lookupRoadmapPhase', optional: false, safe: false, rootIndex: 0,
    run: (root) => gatePhaseContext.lookupRoadmapPhase(root, '1') },
  { module: 'gateUiPlan', name: 'computeUiPlanGate', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateUiPlan.computeUiPlanGate(root, '1') },
  { module: 'gateUiSafety', name: 'computeUiSafetyGate', optional: false, safe: false, rootIndex: 0,
    run: (root) => gateUiSafety.computeUiSafetyGate(root, '1') },
  { module: 'healthDiagnostic', name: 'applyRepairs', optional: false, safe: false, rootIndex: 0,
    run: (root) => healthDiagnostic.applyRepairs(root, [], false, false) },
  { module: 'planningInspect', name: 'buildPlanningInspect', optional: false, safe: false, rootIndex: 0,
    run: (root) => planningInspect.buildPlanningInspect(root) },
  { module: 'planningInspect', name: 'cmdPlanningInspect', optional: false, safe: false, rootIndex: 0,
    run: (root) => planningInspect.cmdPlanningInspect(root, true) },
  { module: 'planningSnapshot', name: 'buildPlanningSnapshot', optional: false, safe: false, rootIndex: 0,
    run: (root) => planningSnapshot.buildPlanningSnapshot(root, {}) },
  { module: 'verification', name: 'sharedPlanningRoots', optional: false, safe: false, rootIndex: 0,
    run: (root) => verification.sharedPlanningRoots(root, null) },
  { module: 'verification', name: 'computeCoveredDigest', optional: false, safe: false, rootIndex: 0,
    run: (root) => verification.computeCoveredDigest(root, []) },

  // The 15 gate entry points take `{ ctx, args }`: the root is an options property, not a first parameter.
  ...[
    ['evaluateApiCoverageVerifyPre', gateApiCoverage], ['evaluateContextDriftGate', gateContextDrift],
    ['evaluateDecisionCoveragePlan', gateDecisionPlan], ['evaluateDecisionCoverageVerify', gateDecisionVerify],
    ['evaluateEvaluationScope', gateEvaluationScope], ['evaluateGapAnalysisPlanPost', gateGapPlanPost],
    ['evaluateCheckPredicate', gatePredicate], ['evaluateProhibitionEnforcementGate', gateProhibition],
    ['evaluateSchemaDriftGate', gateSchemaDrift], ['evaluateTddRedEvidence', gateTddRed],
    ['evaluateTddReviewCheckpoint', gateTddReview], ['evaluateUiPlanGate', gateUiPlan],
    ['evaluateUiSafetyGate', gateUiSafety], ['evaluateVerifyCommandPaths', gateVerifyPaths],
    ['evaluateVerifyFailureDirections', gateVerifyDirections],
  ].map(([name, mod]) => ({
    module: 'gates', name, optional: false, safe: false, rootIndex: null,
    run: (root) => mod[name]({ ctx: root, args: [] }),
    legacy: (dir) => mod[name]({ projectDir: dir, args: [] }),
  })),
];

// #6937: the remaining library functions. One row per exported function that took a string root:
// [module, export name, root parameter position, accepts an absent root, name the guard reports (when it differs)].
// Every row is exercised for the guard only: it throws before the function reads anything, so the other arguments are placeholders.
const MODULES_6937 = Object.fromEntries([
  ["audit", "audit"],
  ["brokenWindows", "broken-windows"],
  ["capabilityState", "capability-state"],
  ["capabilityWriter", "capability-writer"],
  ["commands", "commands"],
  ["configSchemaDefaults", "config-schema-defaults"],
  ["configSchema", "config-schema"],
  ["coreUtils", "core-utils"],
  ["coverage", "coverage"],
  ["docs", "docs"],
  ["estimateCli", "estimate-cli"],
  ["frontmatter", "frontmatter"],
  ["gitBaseBranch", "git-base-branch"],
  ["graphify", "graphify"],
  ["gsd2Import", "gsd2-import"],
  ["init", "init"],
  ["loopResolver", "loop-resolver"],
  ["milestoneReleaseTags", "milestone-release-tags"],
  ["normalizeTestCommand", "normalize-test-command"],
  ["profileOutput", "profile-output"],
  ["quickBatch", "quick-batch"],
  ["researchStore", "research-store"],
  ["roadmapParser", "roadmap-parser"],
  ["taskContentResolution", "task-content-resolution"],
  ["teamsStatus", "teams-status"],
  ["template", "template"],
  ["uat", "uat"],
  ["uiFrontendEvidence", "ui-frontend-evidence"],
  ["verify", "verify"],
].map(([key, file]) => [key, require(`../gsd-core/bin/lib/${file}.cjs`)]));

const ROWS_6937 = [
  ['audit', 'listAuditPhaseTargets', 1, false],
  ['brokenWindows', 'withLedgerLock', 0, false],
  ['brokenWindows', 'cmdWindowsStatus', 0, false],
  ['brokenWindows', 'cmdWindowsAppend', 0, false],
  ['brokenWindows', 'cmdWindowsWaive', 0, false],
  ['brokenWindows', 'cmdWindowsMarkFixed', 0, false],
  ['capabilityState', 'resolveCapabilityRuntimeState', 0, false],
  ['capabilityState', 'cmdCapabilityState', 0, false],
  ['capabilityState', 'isCapabilityActive', 1, false],
  ['capabilityWriter', 'setCapabilityState', 0, false],
  ['capabilityWriter', 'cmdCapabilitySet', 0, false],
  ['commands', 'cmdListTodos', 0, false],
  ['commands', 'cmdListSeeds', 0, false],
  ['commands', 'cmdVerifyPathExists', 0, false],
  ['commands', 'cmdHistoryDigest', 0, false],
  ['commands', 'cmdResolveModel', 0, false],
  ['commands', 'cmdResolveGranularity', 0, false],
  ['commands', 'cmdResolveExecution', 0, false],
  ['commands', 'effortSurfaceForHost', 0, false],
  ['commands', 'cmdEffortSync', 0, false],
  ['commands', 'cmdSummaryExtract', 0, false],
  ['commands', 'cmdProgressRender', 0, false],
  ['commands', 'cmdTodoMatchPhase', 0, false],
  ['commands', 'cmdTodoComplete', 0, false],
  ['commands', 'cmdScaffold', 0, false],
  ['configSchemaDefaults', 'resolveSchemaDefault', 0, false],
  ['configSchema', 'getCapabilityConfigSchema', 0, true, '_capabilityConfigSchema'],
  ['configSchema', 'isCapabilityConfigKey', 1, true],
  ['configSchema', 'isValidConfigKey', 1, true],
  ['coreUtils', 'detectSubRepos', 0, false],
  ['coreUtils', 'pathExistsInternal', 0, false],
  ['coverage', 'cmdClassify', 0, false],
  ['docs', 'detectMonorepoWorkspaces', 0, false],
  ['docs', 'cmdDocsInit', 0, false],
  ['estimateCli', 'readSmartZoneBudget', 0, false],
  ['estimateCli', 'readCalibrationSamples', 0, false],
  ['estimateCli', 'cmdEstimateCheck', 0, false],
  ['estimateCli', 'collectCalibrationSamples', 0, false],
  ['estimateCli', 'cmdEstimateCalibrate', 0, false],
  ['estimateCli', 'cmdEstimateCalibration', 0, false],
  ['frontmatter', 'cmdFrontmatterGet', 0, false],
  ['frontmatter', 'cmdFrontmatterSet', 0, false],
  ['frontmatter', 'cmdFrontmatterMerge', 0, false],
  ['frontmatter', 'cmdFrontmatterValidate', 0, false],
  ['gitBaseBranch', 'trySymbolicRef', 0, false],
  ['gitBaseBranch', 'tryRemoteShow', 0, false],
  ['gitBaseBranch', 'tryLocalBranch', 0, false],
  ['gitBaseBranch', 'resolveBaseBranchDiagnostics', 0, false],
  ['gitBaseBranch', 'resolveBaseBranch', 0, false],
  ['gitBaseBranch', 'resolveProtectedBranchStatus', 0, false],
  ['gitBaseBranch', 'gitWorktreeInfoInternal', 0, false],
  ['gitBaseBranch', 'phaseStartCommit', 0, false],
  ['gitBaseBranch', 'changedFilesSince', 0, false],
  ['graphify', 'execGraphify', 0, false],
  ['graphify', 'graphifyQuery', 0, false],
  ['graphify', 'graphifyDiff', 0, false],
  ['graphify', 'graphifyBuild', 0, false],
  ['graphify', 'writeSnapshot', 0, false],
  ['gsd2Import', 'cmdFromGsd2', 1, false],
  ['init', 'renderPendingTodosMarkdown', 1, true],
  ['init', 'buildAgentSkillsBlock', 2, false],
  ['loopResolver', 'resolveActiveHooksForPoint', 0, false],
  ['loopResolver', 'cmdLoopRenderHooks', 0, false],
  ['milestoneReleaseTags', 'preflightReleaseTags', 0, false],
  ['milestoneReleaseTags', 'createReleaseTags', 0, false],
  ['milestoneReleaseTags', 'cmdMilestoneReleaseTags', 0, false],
  ['normalizeTestCommand', 'normalizeTestCommand', 1, false],
  ['normalizeTestCommand', 'cmdNormalizeTestCommand', 0, false],
  ['normalizeTestCommand', 'resolvePackageManagerCommand', 1, false],
  ['normalizeTestCommand', 'cmdResolvePackageManager', 0, false],
  ['profileOutput', 'cmdWriteProfile', 0, false],
  ['profileOutput', 'cmdGenerateDevPreferences', 0, false],
  ['profileOutput', 'cmdGenerateClaudeProfile', 0, false],
  ['profileOutput', 'cmdGenerateClaudeMd', 0, false],
  ['quickBatch', 'allocateQuickIds', 0, false],
  ['quickBatch', 'parseTaskListFromFile', 0, false],
  ['quickBatch', 'loadBatch', 0, false],
  ['researchStore', 'resolveStorePath', 0, false],
  ['researchStore', 'putResearch', 0, false],
  ['researchStore', 'getResearch', 0, false],
  ['roadmapParser', 'extractCurrentMilestoneScoped', 1, true],
  ['roadmapParser', 'extractCurrentMilestone', 1, true],
  ['roadmapParser', 'maskArchivedDetails', 1, false],
  ['roadmapParser', 'currentMilestoneRawRanges', 1, true],
  ['roadmapParser', 'activeScope', 1, true],
  ['roadmapParser', 'activeScopeStart', 1, true],
  ['roadmapParser', 'readCurrentMilestone', 1, true],
  ['roadmapParser', 'editCurrentMilestone', 1, true],
  ['taskContentResolution', 'loadResolverCapabilities', 0, false],
  ['teamsStatus', 'cmdTeamsStatus', 0, false],
  ['template', 'cmdTemplateSelect', 0, false],
  ['template', 'cmdTemplateFill', 0, false],
  ['uat', 'cmdAuditUat', 0, false],
  ['uiFrontendEvidence', 'readStaticFrontendEvidence', 0, false],
  ['uiFrontendEvidence', 'hasStaticFrontendEvidence', 0, false],
  ['verify', 'verifySummaryCore', 0, false],
  ['verify', 'cmdVerifyPhaseCompleteness', 0, false],
  ['verify', 'cmdVerifyReferences', 0, false],
  ['verify', 'cmdVerifyArtifacts', 0, false],
  ['verify', 'cmdVerifyKeyLinks', 0, false],
  ['verify', 'cmdValidateConsistency', 0, false],
  ['verify', 'cmdValidateAgents', 0, false],
];

for (const [moduleName, name, rootIndex, optional, verb] of ROWS_6937) {
  CASES.push({
    module: moduleName, name, verb, optional, safe: false, rootIndex,
    run: (root) => {
      const args = Array(rootIndex).fill("placeholder");
      args.push(root);
      return MODULES_6937[moduleName][name](...args);
    },
  });
}

// #6898: the closing PR of the 2c-3 program removes the transitional string form of the planning-workspace helpers.
// One row per exported helper that took a RootInput: [module, export name, root parameter position, accepts an absent root].
const MODULES_6898 = {
  planningWorkspace: require('../gsd-core/bin/lib/planning-workspace.cjs'),
};

const ROWS_6898 = [
  'planningDir', 'planningRoot', 'projectConfigPath', 'rootConfigPath', 'readScopedConfigValue', 'worktreesOptedOut',
  'resolvePhaseIdConvention', 'listAvailableWorkstreams', 'todosDir', 'debugDir', 'planningPaths', 'withPlanningLock',
  'createPlanningWorkspace', 'getActiveWorkstream', 'peekActiveWorkstream', 'setActiveWorkstream',
  'diagnoseUnresolvedActiveWorkstream',
].map((name) => ['planningWorkspace', name, 0, false]);

for (const [moduleName, name, rootIndex, optional, verb] of ROWS_6898) {
  CASES.push({
    module: moduleName, name, verb, optional, safe: false, rootIndex,
    run: (root) => {
      const args = Array(rootIndex).fill('placeholder');
      args.push(root);
      return MODULES_6898[moduleName][name](...args);
    },
  });
}

const MODULES = {
  state, phase, milestone, lock, contract, store, workstream, inventory,
  checkRouter, checkAutoMode, decisionSupport, gapChecker, gateApiCoverage, gateConfig, gateContextDrift, gateDecisionPlan, gateDecisionVerify,
  gateEvaluationScope, gateGapPlanPost, gatePhaseContext, gatePredicate, gateProhibition, gateSchemaDrift, gateTddRed,
  gateTddReview, gateUiPlan, gateUiSafety, gateVerifyPaths, gateVerifyDirections, healthDiagnostic, planningInspect,
  planningSnapshot, verification, ...MODULES_6937, ...MODULES_6898,
};

const NOT_CONTEXTS = [
  ['null', null],
  ['a number', 0],
  ['a boolean', true],
  ['a string', 'str'],
  ['an empty object', {}],
  ['an array', []],
  ['an object with only projectRoot', { projectRoot: '/x' }],
  ['an object with only worktreeRoot', { worktreeRoot: '/x' }],
  ['an object without provenance', { projectRoot: '/x', worktreeRoot: '/x' }],
];

describe('the library exports of the 2c-3 program take the ProjectContext', () => {
  let dir;
  let ctx;

  before(() => {
    dir = createTempProject('gsd-root-contract-');
    ctx = resolveProjectContext(dir);
  });

  after(() => {
    cleanup(dir);
  });

  describe('every exported function that took a string root', () => {
    for (const c of CASES.filter((row) => row.safe)) {
      test(`${c.name} accepts the resolved context`, () => {
        assert.doesNotThrow(() => c.run(ctx, dir));
      });
    }

    for (const c of CASES) {
      test(`${c.name} rejects a string root`, () => {
        assert.throws(() => c.run(dir, dir), isGuardError(c.verb || c.name));
      });

      for (const [label, value] of NOT_CONTEXTS) {
        test(`${c.name} rejects ${label}`, () => {
          assert.throws(() => c.run(value, dir), isGuardError(c.verb || c.name));
        });
      }

      if (!c.optional) {
        test(`${c.name} rejects an absent context`, () => {
          assert.throws(() => c.run(undefined, dir), isGuardError(c.verb || c.name));
        });
      }
    }
  });

  describe('a gate given the retired projectDir option (#6936)', () => {
    for (const c of CASES.filter((row) => typeof row.legacy === 'function')) {
      test(`${c.name} fails loud for { projectDir } and names itself`, () => {
        assert.throws(() => c.legacy(dir), isGuardError(c.name));
      });
    }
  });

  describe('parity: no exported function of these modules takes a root-named parameter', () => {
    const ROOT_PARAMS = new Set(['cwd', 'projectDir', 'baseDir', 'projectRoot', 'rootDir', 'root', 'repoRoot', 'startDir']);

    /** The parameter names of a compiled function, method shorthand or arrow; null when the text is not one of those. */
    function parameterNames(fn) {
      const source = Function.prototype.toString.call(fn).replace(/^\s*async\s+/, '');
      let rest = source.replace(/^function\s*\*?\s*[\w$]*\s*/, '');
      if (rest.startsWith('class')) return null;
      if (!rest.startsWith('(')) {
        const arrow = /^([\w$]+)\s*=>/.exec(rest);
        if (arrow) return [arrow[1]];
        const method = /^[\w$]+\s*(?=\()/.exec(rest);
        if (!method) return null;
        rest = rest.slice(method[0].length);
      }
      let depth = 0;
      let end = -1;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '(') depth++;
        else if (rest[i] === ')') {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) return null;
      const parts = [];
      let nesting = 0;
      let current = '';
      for (const ch of rest.slice(1, end)) {
        if ('([{'.includes(ch)) nesting++;
        if (')]}'.includes(ch)) nesting--;
        if (ch === ',' && nesting === 0) {
          parts.push(current);
          current = '';
        } else {
          current += ch;
        }
      }
      parts.push(current);
      return parts.map((p) => p.replace(/=[\s\S]*$/, '').replace(/^\s*\.\.\./, '').trim()).filter((p) => p.length > 0);
    }

    // loop-resolver re-exports capability-activation's `_resolveActivationValue` and `_resolvePointGate`, which keep the optional string root (an in-memory resolution has no project).
    // gsd2-import keeps `buildPreview(…, projectDir)`: the `--path` import target is a directory per call, not the context root.
    const PARITY_EXEMPT = new Set(['loopResolver', 'gsd2Import']);
    // planning-workspace's pure directory forms (#6898) take the directory a caller already holds: a hook, a resolver leaf or a
    // sibling-planning lookup names one directory per call and has no project context. Each carries its context twin above.
    const DIRECTORY_FORMS = new Set([
      'planningDirFrom', 'planningRootFrom', 'projectConfigPathFrom', 'rootConfigPathFrom', 'readScopedConfigValueFrom',
      'worktreesOptedOutFrom', 'resolvePhaseIdConventionFrom', 'listAvailableWorkstreamsFrom', 'planningPathsFrom',
    ]);
    for (const [moduleName, exported] of Object.entries(MODULES).filter(([key]) => !PARITY_EXEMPT.has(key))) {
      test(`${moduleName}: every exported function names its root ctx, never cwd`, () => {
        const offenders = [];
        const unparseable = [];
        for (const [name, value] of Object.entries(exported)) {
          if (typeof value !== 'function') continue;
          if (moduleName === 'planningWorkspace' && DIRECTORY_FORMS.has(name)) continue;
          if (/^\s*class\b/.test(Function.prototype.toString.call(value))) continue; // a class is a type, not a root-taking function
          const params = parameterNames(value);
          if (params === null) {
            unparseable.push(name);
            continue;
          }
          if (params.some((p) => ROOT_PARAMS.has(p))) offenders.push(`${name}(${params.join(', ')})`);
        }
        assert.deepEqual(unparseable, [], 'the parity scan must be able to read every exported function');
        assert.deepEqual(offenders, [], 'these exports still take a hand-resolved string root');
      });
    }

    test('the contract table names its root parameter at the position the export declares', () => {
      const wrong = [];
      for (const c of CASES) {
        if (c.rootIndex === null) continue; // a gate entry point takes `{ ctx, args }`, not a positional root
        const params = parameterNames(MODULES[c.module][c.name]);
        if (params === null || params[c.rootIndex] !== 'ctx') wrong.push(`${c.name}: ${params && params[c.rootIndex]}`);
      }
      assert.deepEqual(wrong, []);
    });
  });

  describe('a context-driven write persists through the state seams', () => {
    let project;
    let projectCtx;

    before(() => {
      project = createTempProject('gsd-6933-write-');
      projectCtx = resolveProjectContext(project);
      fs.writeFileSync(
        statePathOf(project),
        '# Project State\n\n## Current Position\n\nPhase: 1 of 1 (Foundation)\nStatus: In progress\n\n## Session\n\nStopped at: nothing\n',
      );
    });

    after(() => {
      cleanup(project);
    });

    test('readModifyWriteStateMd writes the transform and the frontmatter, and a no-op transform writes nothing', () => {
      const wrote = state.readModifyWriteStateMd(
        statePathOf(project),
        (content) => content.replace('Stopped at: nothing', 'Stopped at: six-nine'),
        projectCtx,
      );
      assert.equal(wrote, true);
      const written = fs.readFileSync(statePathOf(project), 'utf8');
      assert.ok(written.includes('Stopped at: six-nine'), 'the transform reached STATE.md');
      assert.ok(written.startsWith('---'), 'the write seam derived the frontmatter from the context root');
      assert.equal(state.readModifyWriteStateMd(statePathOf(project), (content) => content, projectCtx), false);
    });

    test('publishStateContract writes state.json at the contract version', () => {
      assert.deepEqual(contract.publishStateContract(projectCtx, { now: () => 0 }), {
        published: true,
        reason: contract.PUBLISH_REASON.PUBLISHED,
      });
      const published = JSON.parse(fs.readFileSync(path.join(project, '.planning', 'state.json'), 'utf8'));
      assert.equal(published.contract, contract.STATE_CONTRACT_VERSION);
      assert.equal(published.flavor, contract.STATE_CONTRACT_FLAVOR);
    });
  });

  describe('the workstream pointer and inventory read the context root (#6935)', () => {
    let project;
    let projectCtx;
    const workstreamRoadmap = (name) => path.join(project, '.planning', 'workstreams', name, 'ROADMAP.md');

    before(() => {
      project = createTempProject('gsd-root-contract-ws-');
      projectCtx = resolveProjectContext(project);
      for (const name of ['alpha', 'beta']) {
        const wsDir = path.join(project, '.planning', 'workstreams', name);
        fs.mkdirSync(wsDir, { recursive: true });
        fs.writeFileSync(path.join(wsDir, 'STATE.md'), '# State\n\nStatus: In progress\n');
        fs.writeFileSync(workstreamRoadmap(name), '# Roadmap\n\n## Phases\n\n- [ ] **Phase 1: One** - first\n');
      }
    });

    after(() => {
      cleanup(project);
    });

    test('the active-workstream pointer round-trips through the context, and planning-workspace reads the same pointer', () => {
      assert.equal(store.peekActiveWorkstream(projectCtx), null);
      store.setActiveWorkstream(projectCtx, 'alpha');
      try {
        assert.equal(store.peekActiveWorkstream(projectCtx), 'alpha');
        assert.equal(store.getActiveWorkstream(projectCtx), 'alpha');
        assert.equal(
          store.resolveActiveWorkstream(projectCtx, [], {}, { getStored: store.peekActiveWorkstream }).ws,
          'alpha',
        );
        assert.equal(planningWorkspace.getActiveWorkstream(projectCtx), 'alpha');
      } finally {
        store.clearActiveWorkstream(projectCtx);
      }
      assert.equal(store.peekActiveWorkstream(projectCtx), null);
    });

    test('the inventory reads the workstreams under the context root', () => {
      assert.equal(inventory.workstreamsRoot(projectCtx), path.join(project, '.planning', 'workstreams'));
      assert.equal(inventory.listWorkstreamInventories(projectCtx).count, 2);
      assert.equal(inventory.inspectWorkstream(projectCtx, 'beta').name, 'beta');
      assert.deepEqual(inventory.getOtherActiveWorkstreamInventories(projectCtx, 'alpha').map((w) => w.name), ['beta']);
      assert.deepEqual(workstream.getOtherActiveWorkstreams(projectCtx, 'alpha').map((w) => w.name), ['beta']);
    });

    test('countRoadmapPhases counts the workstream roadmap with a context and returns the fallback without one', () => {
      assert.equal(inventory.countRoadmapPhases(workstreamRoadmap('alpha'), 9, projectCtx, 'alpha'), 1);
      assert.equal(inventory.countRoadmapPhases(workstreamRoadmap('alpha'), 9, undefined, 'alpha'), 9);
    });

    test('a symlinked planning store keeps the pointer readable through the lexical project root', (t) => {
      const base = fs.mkdtempSync(path.join(path.dirname(project), 'gsd-root-contract-link-'));
      t.after(() => cleanup(base));
      const realPlanning = path.join(base, 'real-planning');
      const linkedProject = path.join(base, 'proj');
      fs.mkdirSync(path.join(realPlanning, 'workstreams', 'alpha'), { recursive: true });
      fs.mkdirSync(linkedProject);
      try {
        fs.symlinkSync(realPlanning, path.join(linkedProject, '.planning'), 'dir');
      } catch {
        t.skip('symlink creation unavailable (e.g. unprivileged Windows) — nothing to assert');
        return;
      }
      const linkedCtx = resolveProjectContext(linkedProject);
      assert.equal(linkedCtx.projectRoot, linkedProject, 'precondition: the lexical root holds the planning entry');
      store.setActiveWorkstream(linkedCtx, 'alpha');
      try {
        assert.equal(store.peekActiveWorkstream(linkedCtx), 'alpha');
        assert.equal(planningWorkspace.getActiveWorkstream(linkedCtx), 'alpha');
      } finally {
        store.clearActiveWorkstream(linkedCtx);
      }
    });
  });

  describe('readStateHeadFreshness measures against the context root', () => {
    let repo;

    before(() => {
      repo = createTempGitProject('gsd-6933-git-');
    });

    after(() => {
      cleanup(repo);
    });

    function commitAndHead(label) {
      gitOrThrow(['commit', '--allow-empty', '-m', label], { cwd: repo });
      return gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
    }

    test('an absent context is the unknown answer, never fresh', () => {
      const head = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const result = state.readStateHeadFreshness(undefined, head);
      assert.equal(result.current_commit, null);
      assert.equal(result.commits_behind, null);
      assert.equal(result.commit_stale, null);
    });

    test('commits_behind tracks HEAD at 0, 1 and 2 commits', () => {
      const stamp = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const repoCtx = resolveProjectContext(repo);
      const at0 = state.readStateHeadFreshness(repoCtx, stamp);
      assert.equal(at0.commits_behind, 0);
      assert.equal(at0.commit_stale, false);
      commitAndHead('c1');
      const at1 = state.readStateHeadFreshness(repoCtx, stamp);
      assert.equal(at1.commits_behind, 1);
      assert.equal(at1.commit_stale, true);
      commitAndHead('c2');
      const at2 = state.readStateHeadFreshness(repoCtx, stamp);
      assert.equal(at2.commits_behind, 2);
      assert.equal(at2.commit_stale, true);
    });

    test('a stamp that is not an ancestor of HEAD is unknown, not fresh', () => {
      const first = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const second = commitAndHead('divergent-a');
      gitOrThrow(['reset', '--hard', first], { cwd: repo });
      const result = state.readStateHeadFreshness(resolveProjectContext(repo), second);
      assert.equal(result.commits_behind, null);
      assert.equal(result.commit_stale, null);
    });

    test('a project that does not own its repo degrades to unknown', () => {
      const stamp = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const sub = path.join(repo, 'nested-project');
      fs.mkdirSync(path.join(sub, '.planning'), { recursive: true });
      const subCtx = resolveProjectContext(sub);
      assert.equal(subCtx.projectRoot, sub, 'precondition: the nested project is its own root');
      const result = state.readStateHeadFreshness(subCtx, stamp);
      assert.equal(result.current_commit, null);
      assert.equal(result.commit_stale, null);
    });

    test('a sub_repos workspace degrades to unknown', () => {
      const stamp = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const configPath = path.join(repo, '.planning', 'config.json');
      const before = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
      fs.writeFileSync(configPath, JSON.stringify({ planning: { sub_repos: ['child'] } }));
      try {
        const result = state.readStateHeadFreshness(resolveProjectContext(repo), stamp);
        assert.equal(result.current_commit, null);
        assert.equal(result.commit_stale, null);
      } finally {
        if (before === null) removeFile(configPath);
        else fs.writeFileSync(configPath, before);
      }
    });
  });

  describe('the milestone lock lives under the context planning dir', () => {
    let project;
    let projectCtx;

    before(() => {
      project = createTempProject('gsd-6933-lock-');
      projectCtx = resolveProjectContext(project);
    });

    after(() => {
      cleanup(project);
    });

    const lockPathOf = () => path.join(project, '.planning', lock.MILESTONE_LOCK_FILENAME);

    function plantClaim(phaseToken, updatedAt) {
      fs.writeFileSync(
        lockPathOf(),
        JSON.stringify({ phase: phaseToken, session: 'another-session', pid: 1, updated_at: updatedAt }),
      );
    }

    test('claim, heartbeat and release, and a second release finds nothing', () => {
      assert.equal(lock.claimMilestonePhase(projectCtx, '3', T), null);
      assert.ok(fs.existsSync(lockPathOf()), 'the claim file lands under the project planning dir');
      assert.equal(lock.checkMilestonePosition(projectCtx, '3', T + 1), null);
      assert.equal(lock.releaseMilestonePhase(projectCtx, '3'), true);
      assert.equal(lock.releaseMilestonePhase(projectCtx, '3'), false);
      assert.equal(fs.existsSync(lockPathOf()), false);
    });

    test('a live claim for another phase held by another session conflicts', () => {
      plantClaim('A', T);
      try {
        const conflict = lock.claimMilestonePhase(projectCtx, 'B', T + 1);
        assert.equal(conflict.locked_phase, 'A');
        assert.equal(conflict.locked_session, 'another-session');
        assert.equal(conflict.phase, 'B');
      } finally {
        removeFile(lockPathOf());
      }
    });

    test('a claim is live until exactly the TTL: ttl-1 conflicts, ttl and ttl+1 do not', () => {
      plantClaim('A', T);
      try {
        const ttl = lock.MILESTONE_LOCK_TTL_MS;
        assert.equal(lock.checkMilestoneConflictForPhase(projectCtx, 'B', T + ttl - 1).locked_phase, 'A');
        assert.equal(lock.checkMilestoneConflictForPhase(projectCtx, 'B', T + ttl), null);
        assert.equal(lock.checkMilestoneConflictForPhase(projectCtx, 'B', T + ttl + 1), null);
      } finally {
        removeFile(lockPathOf());
      }
    });

    test('claim then release round-trips for any phase token, and releases only the matching one', () => {
      const normalize = (token) => {
        const trimmed = token.trim();
        return /^\d+$/.test(trimmed) ? String(parseInt(trimmed, 10)) : trimmed;
      };
      const token = fc.string({ minLength: 1, maxLength: 12 }).filter((t) => t.trim().length > 0);
      fc.assert(
        fc.property(token, token, (claimed, released) => {
          try {
            assert.equal(lock.claimMilestonePhase(projectCtx, claimed, T), null);
            assert.equal(lock.releaseMilestonePhase(projectCtx, released), normalize(claimed) === normalize(released));
          } finally {
            removeFile(lockPathOf());
          }
        }),
        { numRuns: 40, seed: 6933 },
      );
    });
  });

  describe('the state contract composes the context', () => {
    let project;

    before(() => {
      project = createTempProject('gsd-6933-contract-');
    });

    after(() => {
      cleanup(project);
    });

    const roadmap = [
      '# Roadmap', '', '## Phases', '',
      '- [x] **Phase 1: Foundation** - first',
      '- [ ] **Phase 2: Next** - second', '',
      '## Progress', '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 1. Foundation | 1/1 | Complete | 2026-01-01 |',
      '| 2. Next | 0/1 | Not started | - |', '',
    ];

    test('classify receives the context, not a string', () => {
      const received = [];
      const projectCtx = resolveProjectContext(project);
      contract.buildStateContract(projectCtx, {
        now: () => 0,
        classify: (arg) => {
          received.push(arg);
          return { actions: [], recommended: null, summary: '' };
        },
      });
      assert.equal(received.length, 1);
      assert.equal(typeof received[0], 'object');
      assert.equal(received[0].projectRoot, project);
    });

    test('publish writes nothing without a planning dir', () => {
      const bare = fs.mkdtempSync(path.join(path.dirname(project), 'gsd-6933-bare-'));
      try {
        const bareCtx = resolveProjectContext(bare);
        assert.deepEqual(contract.publishStateContract(bareCtx, { now: () => 0 }), {
          published: false,
          reason: contract.PUBLISH_REASON.NO_PLANNING_DIR,
        });
        assert.equal(fs.existsSync(path.join(bare, '.planning')), false);
      } finally {
        cleanup(bare);
      }
    });

    test('CRLF documents produce the same contract as LF documents', () => {
      const roadmapPath = path.join(project, '.planning', 'ROADMAP.md');
      const projectCtx = resolveProjectContext(project);
      fs.writeFileSync(roadmapPath, roadmap.join('\n'));
      const lf = contract.buildStateContract(projectCtx, { now: () => 0 });
      fs.writeFileSync(roadmapPath, roadmap.join('\r\n'));
      const crlf = contract.buildStateContract(projectCtx, { now: () => 0 });
      assert.deepEqual(lf.phases.map((p) => p.number), ['1', '2'], 'precondition: the fixture parses to two phases');
      assert.deepEqual(crlf.phases, lf.phases);
    });
  });

  describe('the planning snapshot, a gate and the verification digest read the context root (#6936)', () => {
    let project;
    let other;
    let projectCtx;

    before(() => {
      project = createTempProject('gsd-6936-contract-');
      other = createTempProject('gsd-6936-contract-other-');
      projectCtx = resolveProjectContext(project);
      for (const dir of [project, other]) {
        fs.writeFileSync(
          path.join(dir, '.planning', 'ROADMAP.md'),
          '# Roadmap\n\n## Phases\n\n- [ ] **Phase 1: One** - first\n',
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      }
      fs.writeFileSync(path.join(project, 'src', 'a.js'), 'one\n');
    });

    after(() => {
      cleanup(project);
      cleanup(other);
    });

    test('the planning snapshot names the context root', () => {
      assert.equal(planningSnapshot.buildPlanningSnapshot(projectCtx).cwd, project);
      assert.equal(planningSnapshot.buildPlanningSnapshot(resolveProjectContext(other)).cwd, other);
    });

    test('a gate reads the project under the context root: a project with no UI spec passes, with the frontend flag off', () => {
      const verdict = gateUiPlan.evaluateUiPlanGate({ ctx: projectCtx, args: ['1'] });
      assert.equal(verdict.outcome, 'pass');
      assert.equal(verdict.block, false);
      assert.equal(verdict.payload.frontend, false);
      assert.equal(verdict.payload.hasUiSpec, false);
    });

    test('the verification digest is a function of the covered files under the context root', () => {
      const first = verification.computeCoveredDigest(projectCtx, ['src/a.js']);
      assert.equal(typeof first, 'string');
      assert.equal(verification.computeCoveredDigest(projectCtx, ['src/a.js']), first, 'the same tree gives the same digest');
      fs.writeFileSync(path.join(project, 'src', 'a.js'), 'two\n');
      assert.notEqual(verification.computeCoveredDigest(projectCtx, ['src/a.js']), first, 'a changed file changes the digest');
      assert.equal(
        verification.computeCoveredDigest(resolveProjectContext(other), ['src/a.js']),
        null,
        'a file that exists only under the first root is not covered under the second',
      );
    });

    test('the shared planning roots list the planning directory under the context root', () => {
      assert.deepEqual(verification.sharedPlanningRoots(projectCtx), ['.planning']);
    });
  });
});
