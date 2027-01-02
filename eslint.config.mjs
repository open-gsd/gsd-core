import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import pluginN from 'eslint-plugin-n';
import noOnlyTests from 'eslint-plugin-no-only-tests';
import { dirname } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Local plugin with custom AST rules
import noSourceGrep from './eslint-rules/no-source-grep.cjs';
import noMagicSleepInTests from './eslint-rules/no-magic-sleep-in-tests.cjs';
import noElapsedAssertion from './eslint-rules/no-elapsed-assertion.cjs';
import noRawRmsyncInTests from './eslint-rules/no-raw-rmsync-in-tests.cjs';
import noTautologicalAssert from './eslint-rules/no-tautological-assert.cjs';
import noAdhocMarkdownParsing from './eslint-rules/no-adhoc-markdown-parsing.cjs';
import noAdhocRegexEscape from './eslint-rules/no-adhoc-regex-escape.cjs';
import noPathLiteralInAssert from './eslint-rules/no-path-literal-in-assert.cjs';
import noPosixModeBitAssert from './eslint-rules/no-posix-mode-bit-assert.cjs';
import noUnguardedNonportableExec from './eslint-rules/no-unguarded-nonportable-exec.cjs';
import noCrlfFragileSplit from './eslint-rules/no-crlf-fragile-split.cjs';
import noUnboundedQuantifier from './eslint-rules/no-unbounded-quantifier.cjs';
import noHardcodedTmp from './eslint-rules/no-hardcoded-tmp.cjs';
import noBareNpmExec from './eslint-rules/no-bare-npm-exec.cjs';
import requireUserprofileWithHome from './eslint-rules/require-userprofile-with-home.cjs';
import requireFullTmpdirTriad from './eslint-rules/require-full-tmpdir-triad.cjs';
import noUnboundedDirnameWalk from './eslint-rules/no-unbounded-dirname-walk.cjs';
import normalizePathInContent from './eslint-rules/normalize-path-in-content.cjs';
import requireFsOpFallback from './eslint-rules/require-fs-op-fallback.cjs';
import noUnboundedSpawn from './eslint-rules/no-unbounded-spawn.cjs';
import spawnTimeoutBelowBackstop from './eslint-rules/spawn-timeout-below-backstop.cjs';
import noDuplicateFoldMarker from './eslint-rules/no-duplicate-fold-marker.cjs';
import requireSubprocessTimeout from './eslint-rules/require-subprocess-timeout.cjs';
import noExternalRequireInBin from './eslint-rules/no-external-require-in-bin.cjs';
import noPrivateBinaryResolution from './eslint-rules/no-private-binary-resolution.cjs';
import requireRegisteredExit from './eslint-rules/require-registered-exit.cjs';
import noSwallowedPrecondition from './eslint-rules/no-swallowed-precondition.cjs';
import noExactCaseEnvAccess from './eslint-rules/no-exact-case-env-access.cjs';
import noAdhocTimeoutLiteral from './eslint-rules/no-adhoc-timeout-literal.cjs';
import noRenderedTextLengthAssert from './eslint-rules/no-rendered-text-length-assert.cjs';
import noUnconfinedPathJoin from './eslint-rules/no-unconfined-path-join.cjs';
import noAdhocConfigMerge from './eslint-rules/no-adhoc-config-merge.cjs';
import noVerificationStatusLiteral from './eslint-rules/no-verification-status-literal.cjs';
import noRuntimeNameLiteral from './eslint-rules/no-runtime-name-literal.cjs';
import requireReadOnlyGitEnv from './eslint-rules/require-read-only-git-env.cjs';
import namedArgsSpecFromRegistry from './eslint-rules/named-args-spec-from-registry.cjs';
import directiveNamesIssue from './eslint-rules/directive-names-issue.cjs';
import maxCommentBlockLines from './eslint-rules/max-comment-block-lines.cjs';
import noAdhocEnvIsolation from './eslint-rules/no-adhoc-env-isolation.cjs';
import noRawRootResolution from './eslint-rules/no-raw-root-resolution.cjs';
import noLiteralCommandForm from './eslint-rules/no-literal-command-form.cjs';
import noRawFsWrite from './eslint-rules/no-raw-fs-write.cjs';

const rawFsWriteAllowlist = require('./eslint-rules/no-raw-fs-write.allowlist.json');
const unconfinedPathJoinAllowlist = require('./eslint-rules/no-unconfined-path-join.allowlist.json');
const adhocConfigMergeAllowlist = require('./eslint-rules/no-adhoc-config-merge.allowlist.json');
const commentRatchetBaseline = require('./eslint-rules/comment-ratchet.baseline.json');

// The `no-restricted-syntax` selectors every file under tests/ is held to. The block for the six
// in-process command suites (#6334) extends this list; a later flat-config block replaces a rule's
// options, so the shared part lives here once instead of being copied.
const TESTS_RESTRICTED_SYNTAX = [
  {
    selector: 'AwaitExpression > NewExpression[callee.name="Promise"] ArrowFunctionExpression CallExpression[callee.name="setTimeout"]',
    message: 'Raw setTimeout used for synchronization in tests. Use proper async patterns instead.',
  },
  {
    selector: 'CallExpression[callee.object.name="Atomics"][callee.property.name="wait"]',
    message: 'Atomics.wait() used as a sleep in tests. Use a proper async wait pattern instead.',
  },
];

const localPlugin = {
  rules: {
    'no-source-grep': noSourceGrep,
    'no-magic-sleep-in-tests': noMagicSleepInTests,
    'no-elapsed-assertion': noElapsedAssertion,
    'no-raw-rmsync-in-tests': noRawRmsyncInTests,
    'no-tautological-assert': noTautologicalAssert,
    'no-adhoc-markdown-parsing': noAdhocMarkdownParsing,
    'no-adhoc-regex-escape': noAdhocRegexEscape,
    'no-path-literal-in-assert': noPathLiteralInAssert,
    'no-posix-mode-bit-assert': noPosixModeBitAssert,
    'no-unguarded-nonportable-exec': noUnguardedNonportableExec,
    'no-crlf-fragile-split': noCrlfFragileSplit,
    'no-unbounded-quantifier': noUnboundedQuantifier,
    'no-hardcoded-tmp': noHardcodedTmp,
    'no-bare-npm-exec': noBareNpmExec,
    'require-userprofile-with-home': requireUserprofileWithHome,
    'require-full-tmpdir-triad': requireFullTmpdirTriad,
    'no-unbounded-dirname-walk': noUnboundedDirnameWalk,
    'normalize-path-in-content': normalizePathInContent,
    'require-fs-op-fallback': requireFsOpFallback,
    'no-unbounded-spawn': noUnboundedSpawn,
    'spawn-timeout-below-backstop': spawnTimeoutBelowBackstop,
    'no-duplicate-fold-marker': noDuplicateFoldMarker,
    'require-subprocess-timeout': requireSubprocessTimeout,
    'no-external-require-in-bin': noExternalRequireInBin,
    'no-private-binary-resolution': noPrivateBinaryResolution,
    'require-registered-exit': requireRegisteredExit,
    'no-swallowed-precondition': noSwallowedPrecondition,
    'no-exact-case-env-access': noExactCaseEnvAccess,
    'no-adhoc-timeout-literal': noAdhocTimeoutLiteral,
    'no-rendered-text-length-assert': noRenderedTextLengthAssert,
    'no-unconfined-path-join': noUnconfinedPathJoin,
    'no-adhoc-config-merge': noAdhocConfigMerge,
    'no-verification-status-literal': noVerificationStatusLiteral,
    'no-runtime-name-literal': noRuntimeNameLiteral,
    'require-read-only-git-env': requireReadOnlyGitEnv,
    'named-args-spec-from-registry': namedArgsSpecFromRegistry,
    'directive-names-issue': directiveNamesIssue,
    'max-comment-block-lines': maxCommentBlockLines,
    'no-adhoc-env-isolation': noAdhocEnvIsolation,
    'no-raw-root-resolution': noRawRootResolution,
    'no-literal-command-form': noLiteralCommandForm,
    'no-raw-fs-write': noRawFsWrite,
  },
};

export default tseslint.config(
  // An `eslint-disable` that silences nothing is an error, not a warning that only
  // `--max-warnings 0` turns into one: a rule-specific disable has no unused form that passes
  // (tests/no-adhoc-env-isolation.rule.test.cjs pins this).
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },

  // ── Global ignores ─────────────────────────────────────────────────────────
  {
    ignores: [
      'node_modules/**',
      '**/dist/**',
      '.worktrees/**',
      // #5019: the harness's deliberately buggy fixture stays unlinted.
      'docs/issueevidence/5019-reviewer-hop-harness/lib/fixture/**',
      '.claude/**',
      'coverage/**',
      // #4141: Stryker's sandbox (tempDirName in stryker.config.mjs, also gitignored
      // and always-ignored by Stryker itself). A run that dies before cleanup leaves a
      // copy of the tree here; linting it reports the path-scoped `local/*` rules as
      // undefined, which reads as the plugin being broken rather than as scratch space.
      '.stryker-tmp/**',
      '**/*.generated.cjs',
      // #6054: written by scripts/gen-command-names.cjs, with no src/*.cts. Linted, as the other
      // script-generated bin/lib files are (#551).
      '!gsd-core/bin/lib/command-names.generated.cjs',
      // ADR-457: tsc-generated runtime artifact — lint the src/*.cts source, not the emitted .cjs.
      // #7875: tsc-generated — lint src/launcher-text.cts, not this.
      'gsd-core/bin/lib/launcher-text.cjs',
      'gsd-core/bin/lib/config-value-resolver.cjs',
      'gsd-core/bin/lib/config-schema-defaults.cjs',
      'gsd-core/bin/lib/settings-jsonc.cjs',
      'gsd-core/bin/lib/claude-orchestration.cjs',
      'gsd-core/bin/lib/claude-orchestration-command-router.cjs',
      // #6208: tsc-generated — lint src/claude-settings-sources.cts and src/session-advisor.cts.
      'gsd-core/bin/lib/claude-settings-sources.cjs',
      'gsd-core/bin/lib/session-advisor.cjs',
      'gsd-core/bin/lib/semver-compare.cjs',
      'gsd-core/bin/lib/host-integration.cjs',
      'gsd-core/bin/lib/host-runtime-detection.cjs',
      'gsd-core/bin/lib/handshake-serialized.cjs',
      'gsd-core/bin/lib/host-integration-sdk.cjs',
      'gsd-core/bin/lib/executor-type.cjs',
      'gsd-core/bin/lib/install-effort-resolver.cjs',
      // #2875 Part 2 (epic #2866 Phase 6): tsc-generated runtime artifact —
      // lint the src/install-model-override-resolver.cts source, not this.
      'gsd-core/bin/lib/install-model-override-resolver.cjs',
      'gsd-core/bin/lib/install-engine.cjs',
      // #3712: tsc-generated runtime artifact — lint src/real-home-guard.cts, not this.
      'gsd-core/bin/lib/real-home-guard.cjs',
      // #2874 (epic #2866 Phase 5): tsc-generated runtime artifact — lint the
      // src/install-fs-adapter.cts source, not this.
      'gsd-core/bin/lib/install-fs-adapter.cjs',
      // #5683: tsc-generated runtime artifact — lint src/install-manifest-record.cts, not this.
      'gsd-core/bin/lib/install-manifest-record.cjs',
      // #2875 (epic #2866 Phase 6): tsc-generated runtime artifact — lint the
      // src/user-artifact-staging.cts source, not this.
      'gsd-core/bin/lib/user-artifact-staging.cjs',
      'gsd-core/bin/lib/commonjs-marker.cjs',
      'gsd-core/bin/lib/gsd-hook-call.cjs',
      'gsd-core/bin/lib/capability-loader.cjs',
      'gsd-core/bin/lib/capability-source.cjs',
      'gsd-core/bin/lib/capability-ledger.cjs',
      // #5759: tsc-generated runtime artifact — lint src/config-file-read.cts, not this.
      'gsd-core/bin/lib/config-file-read.cjs',
      // #6425: tsc-emitted, gitignored; the comment-ratchet baseline must not depend on whether the build ran.
      'gsd-core/bin/lib/host-integration-adapters/cline-sdk-binding.cjs',
      'gsd-core/bin/lib/host-integration-adapters/imperative-hook-bus.cjs',
      'gsd-core/bin/lib/installer-migrations/006-pi-extension-cjs-to-js.cjs',
      'gsd-core/bin/lib/capability-trust.cjs',
      'gsd-core/bin/lib/capability-lifecycle.cjs',
      'gsd-core/bin/lib/capability-consent.cjs',
      'gsd-core/bin/lib/capability-lock.cjs',
      'gsd-core/bin/lib/resolution.cjs',
      'gsd-core/bin/lib/unusable-input.cjs',
      'gsd-core/bin/lib/plan-drift-guard.cjs',
      // #4917 (epic #4906 Phase 1, ADR-4910): lint src/planning-document.cts, not this.
      'gsd-core/bin/lib/planning-document.cjs',
      // #2401: tsc-generated runtime artifact — lint the src/verify-command-grounding.cts source.
      'gsd-core/bin/lib/verify-command-grounding.cjs',
      // #5139 (epic #5056 Phase 6): tsc-generated runtime artifacts of the gate modules — lint the
      // src/gate-*.cts, src/decision-coverage-support.cts and src/check-auto-mode.cts sources.
      'gsd-core/bin/lib/check-auto-mode.cjs',
      'gsd-core/bin/lib/decision-coverage-support.cjs',
      'gsd-core/bin/lib/gate-args.cjs',
      'gsd-core/bin/lib/gate-config.cjs',
      'gsd-core/bin/lib/gate-decision-coverage-plan.cjs',
      'gsd-core/bin/lib/gate-decision-coverage-verify.cjs',
      'gsd-core/bin/lib/gate-decision-format.cjs',
      // #5164 (epic #5056 Phase 7): the evaluation-scope resolver, a gate support module.
      'gsd-core/bin/lib/gate-evaluation-scope.cjs',
      // #5170 (epic #5056 Phase 8): typed gate evidence and the verdict-to-exit mapping.
      'gsd-core/bin/lib/gate-evidence.cjs',
      'gsd-core/bin/lib/gate-exit.cjs',
      'gsd-core/bin/lib/gate-api-coverage-verify-pre.cjs',
      'gsd-core/bin/lib/gate-gap-analysis-plan-post.cjs',
      'gsd-core/bin/lib/gate-predicate.cjs',
      'gsd-core/bin/lib/gate-phase-context.cjs',
      'gsd-core/bin/lib/gate-tdd-red-evidence.cjs',
      'gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs',
      'gsd-core/bin/lib/gate-ui-plan.cjs',
      'gsd-core/bin/lib/gate-ui-safety.cjs',
      // #5219 (epic #5056, ADR-5057 §4 arm C): the four drift / prohibition gates, moved out of verify.cts.
      'gsd-core/bin/lib/gate-schema-drift.cjs',
      'gsd-core/bin/lib/gate-codebase-drift.cjs',
      'gsd-core/bin/lib/gate-context-drift.cjs',
      'gsd-core/bin/lib/gate-prohibition-enforcement.cjs',
      'gsd-core/bin/lib/gate-verdict.cjs',
      'gsd-core/bin/lib/gate-verify-command-paths.cjs',
      'gsd-core/bin/lib/gate-verify-failure-directions.cjs',
      'gsd-core/bin/lib/cli-exit.cjs',
      'gsd-core/bin/lib/external-job.cjs',
      'gsd-core/bin/lib/edge-probe.cjs',
      'gsd-core/bin/lib/probe-core.cjs',
      'gsd-core/bin/lib/spec-section.cjs',
      'gsd-core/bin/lib/prohibition-enforcement.cjs',
      // #3770: tsc-generated runtime artifact — lint the src/tdd-red-evidence.cts source.
      'gsd-core/bin/lib/tdd-red-evidence.cjs',
      // #4692: tsc-generated — lint the src/report-parser.cts source.
      'gsd-core/bin/lib/report-parser.cjs',
      'gsd-core/bin/lib/tdd-test-files.cjs',
      // #4984: tsc-generated — lint the src/pr-branch-patterns.cts source.
      'gsd-core/bin/lib/pr-branch-patterns.cjs',
      // #4984: tsc-generated — lint the src/undo-commit-selection.cts source.
      'gsd-core/bin/lib/undo-commit-selection.cjs',
      'gsd-core/bin/lib/criterion-baseline.cjs', // #4309: tsc-generated — lint the src/criterion-baseline.cts source.
      'gsd-core/bin/lib/criterion-replay.cjs', // #4310: tsc-generated — lint the src/criterion-replay.cts source.
      // #5705: tsc-generated — lint the src/milestone-release-tags.cts source.
      'gsd-core/bin/lib/milestone-release-tags.cjs',
      // #6724: tsc-generated — lint the src/milestone-next-step.cts source.
      'gsd-core/bin/lib/milestone-next-step.cjs',
      // #4145: tsc-generated runtime artifact — lint the src/pristine-baseline.cts source.
      'gsd-core/bin/lib/pristine-baseline.cjs',
      'gsd-core/bin/lib/ui-consideration-probe.cjs',
      'gsd-core/bin/lib/code-review-depth.cjs',
      'gsd-core/bin/lib/code-unit-cap.cjs',
      'gsd-core/bin/lib/context-utilization.cjs',
      'gsd-core/bin/lib/broken-windows.cjs',
      'gsd-core/bin/lib/complexity-trigger.cjs',
      // issue #1953: tsc-generated runtime artifact — lint the src/refactor-trigger-command-router.cts source.
      'gsd-core/bin/lib/refactor-trigger-command-router.cjs',
      'gsd-core/bin/lib/api-coverage.cjs',
      'gsd-core/bin/lib/args-terminator.cjs',
      'gsd-core/bin/lib/artifacts.cjs',
      'gsd-core/bin/lib/assumption-delta.cjs',
      'gsd-core/bin/lib/state-transition.cjs',
      // #3873: tsc-generated runtime artifact — lint the src/state-md-schema.cts source, not this.
      'gsd-core/bin/lib/state-md-schema.cjs',
      'gsd-core/bin/lib/command-arg-projection.cjs',
      // #6087: tsc-generated runtime artifact — lint the src/cli-surface.cts source.
      'gsd-core/bin/lib/cli-surface.cjs',
      'gsd-core/bin/lib/clock.cjs',
      // #7975: tsc-generated runtime artifact — lint src/private-temp.cts, not this.
      'gsd-core/bin/lib/private-temp.cjs',
      'gsd-core/bin/lib/ui-safety-gate.cjs',
      // #3312: tsc-generated runtime artifact — lint the src/ui-frontend-evidence.cts source.
      'gsd-core/bin/lib/ui-frontend-evidence.cjs',
      'gsd-core/bin/lib/review-reviewer-selection.cjs',
      'gsd-core/bin/lib/review-lane-descriptor.cjs',
      'gsd-core/bin/lib/review-lane-invocation.cjs',
      // #5337: tsc-generated runtime artifact — lint src/opencode-version.cts, not this.
      'gsd-core/bin/lib/opencode-version.cjs',
      // #5334: tsc-generated runtime artifact — lint src/jsonc-edit.cts, not this.
      'gsd-core/bin/lib/jsonc-edit.cjs',
      'gsd-core/bin/lib/review-lane-runner.cjs',
      'gsd-core/bin/lib/review-read-check.cjs',
      // #5963: tsc-generated runtime artifact — lint src/http-body-cap.cts, not this.
      'gsd-core/bin/lib/http-body-cap.cjs',
      // #6332: tsc-generated runtime artifacts — lint src/in-process-cli.cts and
      // src/invocation-scope.cts, not these.
      'gsd-core/bin/lib/in-process-cli.cjs',
      'gsd-core/bin/lib/invocation-scope.cjs',
      'gsd-core/bin/lib/reviewer-step-dispatch.cjs',
      'gsd-core/bin/lib/clusters.cjs',
      'gsd-core/bin/lib/installer-migrations/001-legacy-orphan-files.cjs',
      'gsd-core/bin/lib/observability/redaction.cjs',
      'gsd-core/bin/lib/installer-migration-report.cjs',
      'gsd-core/bin/lib/prompt-budget.cjs',
      'gsd-core/bin/lib/secrets.cjs',
      'gsd-core/bin/lib/smart-entry.cjs',
      'gsd-core/bin/lib/phase-lifecycle.cjs',
      // #3227: tsc-generated artifact — lint src/state-contract.cts, not this.
      'gsd-core/bin/lib/state-contract.cjs',
      'gsd-core/bin/lib/workstream-name-policy.cjs',
      'gsd-core/bin/lib/decisions.cjs',
      'gsd-core/bin/lib/validate.cjs',
      'gsd-core/bin/lib/schema-detect.cjs',
      'gsd-core/bin/lib/runtime-name-policy.cjs',
      'gsd-core/bin/lib/runtime-slash.cjs',
      'gsd-core/bin/lib/observability/event.cjs',
      'gsd-core/bin/lib/workstream-inventory-builder.cjs',
      'gsd-core/bin/lib/plan-scan.cjs',
      'gsd-core/bin/lib/fallow-runner.cjs',
      'gsd-core/bin/lib/project-root.cjs',
      'gsd-core/bin/lib/project-context.cjs',
      'gsd-core/bin/lib/installer-migration-authoring.cjs',
      'gsd-core/bin/lib/update-context.cjs',
      'gsd-core/bin/lib/installer-migrations/000-first-time-baseline.cjs',
      'gsd-core/bin/lib/installer-migrations/008-cursor-retire-commands-surface.cjs',
      'gsd-core/bin/lib/retired-artifact-cleanup.cjs',
      'gsd-core/bin/lib/runtime-homes.cjs',
      'gsd-core/bin/lib/model-catalog.cjs',
      'gsd-core/bin/lib/configuration.cjs',
      'gsd-core/bin/lib/state-document.cjs',
      'gsd-core/bin/lib/planning-snapshot.cjs',
      // #2790: tsc-generated runtime artifacts — lint the src/*.cts sources
      // (src/planning-inspect.cts, src/planning-command-router.cts,
      // src/plan-document.cts), not these emitted .cjs files.
      'gsd-core/bin/lib/planning-inspect.cjs',
      'gsd-core/bin/lib/planning-command-router.cjs',
      'gsd-core/bin/lib/plan-document.cjs',
      'gsd-core/bin/lib/pattern.cjs',
      'gsd-core/bin/lib/text-lines.cjs',
      'gsd-core/bin/lib/token-scanner.cjs',
      // #3311: tsc-generated runtime artifact — lint src/milestone-lock.cts, not this.
      'gsd-core/bin/lib/milestone-lock.cjs',
      // #6796: tsc-generated runtime artifact — lint src/session-store.cts, not this.
      'gsd-core/bin/lib/session-store.cjs',
      // #5551: tsc-generated runtime artifact — lint src/git-info-exclude.cts, not this.
      'gsd-core/bin/lib/git-info-exclude.cjs',
      'gsd-core/bin/lib/health-diagnostic-types.cjs',
      'gsd-core/bin/lib/health-diagnostic.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/root-existence.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/state-consistency.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/config-validation.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/phase-structure.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/agent-install.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/roadmap-disk-consistency.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/worktree-health.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/milestone-archive-hygiene.cjs',
      'gsd-core/bin/lib/health-diagnostic-rules/consistency.cjs',
      // #2873 (epic #2866 Phase 4): tsc-generated runtime artifact — lint the
      // src/health-diagnostic-rules/install-surface-shadowing.cts source.
      'gsd-core/bin/lib/health-diagnostic-rules/install-surface-shadowing.cjs',
      // #6430: tsc-generated runtime artifact — lint src/health-diagnostic-rules/context-bridge.cts, not this.
      'gsd-core/bin/lib/health-diagnostic-rules/context-bridge.cjs',
      // #5249: tsc-generated runtime artifact — lint src/health-diagnostic-rules/project-skills-budget.cts, not this.
      'gsd-core/bin/lib/health-diagnostic-rules/project-skills-budget.cjs',
      'gsd-core/bin/lib/shell-command-projection.cjs',
      'gsd-core/bin/lib/security.cjs',
      'gsd-core/bin/lib/command-aliases.cjs',
      'gsd-core/bin/lib/config-schema.cjs',
      'gsd-core/bin/lib/model-profiles.cjs',
      'gsd-core/bin/lib/model-resolver.cjs',
      'gsd-core/bin/lib/loop-resolver.cjs',
      'gsd-core/bin/lib/capability-state.cjs',
      'gsd-core/bin/lib/capability-activation.cjs',
      'gsd-core/bin/lib/federated-config.cjs',
      'gsd-core/bin/lib/installer-migrations/002-codex-legacy-hooks-json.cjs',
      'gsd-core/bin/lib/installer-migrations/003-rename-get-shit-done-to-gsd-core.cjs',
      'gsd-core/bin/lib/installer-migrations/004-prune-stale-pristine-snapshots.cjs',
      'gsd-core/bin/lib/installer-migrations/005-opencode-baseline-commands-dir.cjs',
      // 007 is tsc output like its siblings, but unlike 006 it imports node
      // builtins — so tsc emits its `__importDefault` helper, which uses `var`
      // and trips no-var. ADR-457: the linted source is the .cts.
      'gsd-core/bin/lib/installer-migrations/007-retire-config-root-commonjs-marker.cjs',
      // 009 also imports node builtins (fs, path) like 007, so tsc emits the
      // same `__importDefault` helper. ADR-457: the linted source is the .cts.
      'gsd-core/bin/lib/installer-migrations/009-pi-retire-reserved-hooks-dir.cjs',
      // 010 also imports node builtins (fs, path) like 007/009, so tsc emits
      // the same `__importDefault` helper. ADR-457: the linted source is the .cts.
      'gsd-core/bin/lib/installer-migrations/010-antigravity-retire-confighome-artifacts.cjs',
      // 011 imports node builtins (fs, path), so tsc emits the same `__importDefault` helper. ADR-457: lint the .cts.
      'gsd-core/bin/lib/installer-migrations/011-opencode-mcp-no-prompts.cjs',
      // #5338: tsc-generated runtime artifact — lint src/opencode-mcp-entry.cts, not this.
      'gsd-core/bin/lib/opencode-mcp-entry.cjs',
      'gsd-core/bin/lib/observability/logger.cjs',
      'gsd-core/bin/lib/active-workstream-store.cjs',
      'gsd-core/bin/lib/adr-parser.cjs',
      'gsd-core/bin/lib/graphify.cjs',
      'gsd-core/bin/lib/graphify-command-router.cjs',
      'gsd-core/bin/lib/audit-command-router.cjs',
      'gsd-core/bin/lib/intel-command-router.cjs',
      'gsd-core/bin/lib/install-profiles.cjs',
      'gsd-core/bin/lib/intel.cjs',
      'gsd-core/bin/lib/installer-migrations.cjs',
      'gsd-core/bin/lib/worktree-safety.cjs',
      'gsd-core/bin/lib/worktree-base-ref.cjs',
      'gsd-core/bin/lib/gsd-tool-dir.cjs',
      'gsd-core/bin/lib/dispatch-isolation.cjs',
      'gsd-core/bin/lib/planning-workspace.cjs',
      'gsd-core/bin/lib/planning-scope.cjs',
      'gsd-core/bin/lib/command-roster.cjs',
      'gsd-core/bin/lib/runtime-artifact-conversion.cjs',
      'gsd-core/bin/lib/runtime-artifact-install-plan.cjs',
      // #7472: tsc-generated runtime artifact — lint src/install-file-plan.cts, not this.
      'gsd-core/bin/lib/install-file-plan.cjs',
      'gsd-core/bin/lib/runtime-artifact-layout.cjs',
      'gsd-core/bin/lib/install-scope.cjs',
      'gsd-core/bin/lib/installed-surface-resolver.cjs',
      // #2873 (epic #2866 Phase 4): tsc-generated runtime artifact — lint the
      // src/install-shadow-report.cts source.
      'gsd-core/bin/lib/install-shadow-report.cjs',
      'gsd-core/bin/lib/runtime-config-adapter-registry.cjs',
      'gsd-core/bin/lib/runtime-hooks-surface.cjs',
      'gsd-core/bin/lib/command-routing-hub.cjs',
      'gsd-core/bin/lib/core-utils.cjs',
      'gsd-core/bin/lib/io.cjs',
      'gsd-core/bin/lib/phase-id.cjs',
      'gsd-core/bin/lib/phase-id-card.cjs',
      'gsd-core/bin/lib/phase-id-display.cjs',
      'gsd-core/bin/lib/phase-estimation.cjs',
      'gsd-core/bin/lib/estimate-cli.cjs',
      'gsd-core/bin/lib/normalize-test-command.cjs',
      'gsd-core/bin/lib/config-loader.cjs',
      'gsd-core/bin/lib/phase-locator.cjs',
      'gsd-core/bin/lib/plan-dependency-graph.cjs',
      // #3674: tsc-generated runtime artifact — lint the src/file-overlap-partitioner.cts source, not this.
      'gsd-core/bin/lib/file-overlap-partitioner.cjs',
      // #3675: tsc-generated runtime artifact — lint the src/quick-batch.cts source, not this.
      'gsd-core/bin/lib/quick-batch.cjs',
      // #3676: tsc-generated runtime artifacts — lint the
      // src/quick-batch-dispatch.cts / src/quick-batch-command-router.cts
      // sources, not these emitted .cjs files.
      'gsd-core/bin/lib/quick-batch-dispatch.cjs',
      'gsd-core/bin/lib/quick-batch-command-router.cjs',
      // #7877: tsc-generated runtime artifacts; lint the src/*.cts sources.
      'gsd-core/bin/lib/run-context.cjs',
      'gsd-core/bin/lib/run-command-router.cjs',
      // #7879: tsc-generated runtime artifact; lint the src/execute-run.cts source.
      'gsd-core/bin/lib/execute-run.cjs',
      'gsd-core/bin/lib/gate-execute-run.cjs',
      'gsd-core/bin/lib/regression-gate.cjs',
      'gsd-core/bin/lib/review-disposition.cjs',
      'gsd-core/bin/lib/gate-phase-not-started.cjs',
      // #6530: tsc-generated runtime artifact — lint the src/quick-resume.cts source, not this.
      'gsd-core/bin/lib/quick-resume.cjs',
      // #4863: tsc-generated runtime artifact — lint the src/review-scope.cts source, not this.
      'gsd-core/bin/lib/review-scope.cjs',
      // #6699: tsc-generated runtime artifact — lint the src/review-history.cts source, not this.
      'gsd-core/bin/lib/review-history.cjs',
      // #7878: tsc-generated runtime artifacts — lint src/review-run.cts and src/skills-sync.cts, not these.
      'gsd-core/bin/lib/review-run.cjs',
      'gsd-core/bin/lib/skills-sync.cjs',
      'gsd-core/bin/lib/roadmap-parser.cjs',
      'gsd-core/bin/lib/roadmap-progress.cjs',
      'gsd-core/bin/lib/drift.cjs',
      'gsd-core/bin/lib/cjs-command-router-adapter.cjs',
      'gsd-core/bin/lib/phase-command-router.cjs',
      'gsd-core/bin/lib/surface.cjs',
      'gsd-core/bin/lib/roadmap-upgrade.cjs',
      'gsd-core/bin/lib/config-types.cjs',
      'gsd-core/bin/lib/phases-command-router.cjs',
      'gsd-core/bin/lib/verify-command-router.cjs',
      'gsd-core/bin/lib/verification.cjs',
      'gsd-core/bin/lib/phase-status.cjs',
      'gsd-core/bin/lib/verification-command-router.cjs',
      'gsd-core/bin/lib/eval.cjs',
      'gsd-core/bin/lib/eval-command-router.cjs',
      'gsd-core/bin/lib/init-command-router.cjs',
      'gsd-core/bin/lib/onboard-projection.cjs',
      'gsd-core/bin/lib/agent-command-router.cjs',
      'gsd-core/bin/lib/agent-install-check.cjs',
      // ADR-2313 Phase 3 (#3243): tsc-generated runtime artifact — lint the src/codex-agent-toml.cts source.
      'gsd-core/bin/lib/codex-agent-toml.cjs',
      'gsd-core/bin/lib/task-command-router.cjs',
      'gsd-core/bin/lib/validate-command-router.cjs',
      'gsd-core/bin/lib/workstream-inventory.cjs',
      'gsd-core/bin/lib/roadmap-command-router.cjs',
      'gsd-core/bin/lib/state-command-router.cjs',
      'gsd-core/bin/lib/gap-checker.cjs',
      'gsd-core/bin/lib/gate-predicate-evaluator.cjs',
      'gsd-core/bin/lib/config.cjs',
      'gsd-core/bin/lib/profile-output.cjs',
      'gsd-core/bin/lib/commands.cjs',
      'gsd-core/bin/lib/state.cjs',
      'gsd-core/bin/lib/milestone.cjs',
      // #5706: tsc-generated runtime artifact — lint src/milestone-release-map.cts, not this.
      'gsd-core/bin/lib/milestone-release-map.cjs',
      // #5763: tsc-generated runtime artifact — lint src/phase-entry-grammar.cts, not this.
      'gsd-core/bin/lib/phase-entry-grammar.cjs',
      'gsd-core/bin/lib/phase.cjs',
      'gsd-core/bin/lib/verify.cjs',
      'gsd-core/bin/lib/init.cjs',
      'gsd-core/bin/lib/docs.cjs',
      'gsd-core/bin/lib/check-command-router.cjs',
      'gsd-core/bin/lib/frontmatter.cjs',
      'gsd-core/bin/lib/frontmatter-fence.cjs',
      'gsd-core/bin/lib/markdown-line-diff.cjs',
      'gsd-core/bin/lib/frontmatter-splice.cjs',
      'gsd-core/bin/lib/learnings.cjs',
      'gsd-core/bin/lib/gsd2-import.cjs',
      'gsd-core/bin/lib/profile-pipeline.cjs',
      'gsd-core/bin/lib/template.cjs',
      'gsd-core/bin/lib/uat.cjs',
      'gsd-core/bin/lib/coverage.cjs',
      // #6693: tsc-generated runtime artifact — lint src/ingest-docs.cts, not this.
      'gsd-core/bin/lib/ingest-docs.cjs',
      'gsd-core/bin/lib/uat-predicate.cjs',
      'gsd-core/bin/lib/workstream.cjs',
      'gsd-core/bin/lib/roadmap.cjs',
      'gsd-core/bin/lib/audit.cjs',
      'gsd-core/bin/lib/research-store.cjs',
      'gsd-core/bin/lib/research-provider.cjs',
      'gsd-core/bin/lib/package-legitimacy.cjs',
      // ADR-457: tsc-generated runtime artifact — lint the src/git-base-branch.cts source.
      'gsd-core/bin/lib/git-base-branch.cjs',
      // #5231: tsc-generated runtime artifact — lint the src/git-commit-timeout.cts source.
      'gsd-core/bin/lib/git-commit-timeout.cjs',
      // ADR-1213: tsc-generated runtime artifact — lint the src/capability-writer.cts source.
      'gsd-core/bin/lib/capability-writer.cjs',
      // issue #1754: tsc-generated runtime artifact — lint the src/cli-skew-check.cts source.
      'gsd-core/bin/lib/cli-skew-check.cjs',
      // issue #3146: tsc-generated runtime artifact — lint the src/runtime-identity.cts source.
      'gsd-core/bin/lib/runtime-identity.cjs',
      // issue #5019: tsc-generated runtime artifact — lint the src/lane-evidence.cts source.
      'gsd-core/bin/lib/lane-evidence.cjs',
      // issue #1355: tsc-generated runtime artifact — lint the src/teams-status.cts source.
      'gsd-core/bin/lib/teams-status.cjs',
      // ADR-1372: tsc-generated runtime artifact — lint the src/markdown-sectionizer.cts source.
      'gsd-core/bin/lib/markdown-sectionizer.cjs',
      // ADR-2143: tsc-generated runtime artifact — lint the src/markdown-table.cts source.
      'gsd-core/bin/lib/markdown-table.cjs',
      // ADR-2143: tsc-generated runtime artifact — lint the src/write-set.cts source.
      'gsd-core/bin/lib/write-set.cjs',
      // ADR-1239 Phase C-1 (#1680): tsc-generated — lint src/embedding-adapter.cts + src/adapter-declarative.cts.
      'gsd-core/bin/lib/embedding-adapter.cjs',
      'gsd-core/bin/lib/adapter-declarative.cjs',
      'gsd-core/bin/lib/adapter-imperative.cjs',
      'gsd-core/bin/lib/model-adapter.cjs',
      'gsd-core/bin/lib/hook-bus.cjs',
      'gsd-core/bin/lib/state-io.cjs',
      // #5048: tsc-generated runtime artifact — lint the src/read-only-git-env.cts source.
      'gsd-core/bin/lib/read-only-git-env.cjs',
      // #7318: tsc-generated runtime artifact — lint the src/watched-git.cts source.
      'gsd-core/bin/lib/watched-git.cjs',
      // #7875: tsc-generated runtime artifact — lint the src/write-target.cts source.
      'gsd-core/bin/lib/write-target.cjs',
      'gsd-core/bin/lib/external-descriptor-trust.cjs',
      'gsd-core/bin/lib/mcp-server.cjs',
      // #3072: tsc-generated runtime artifact — lint the src/mcp-catalog.cts source.
      'gsd-core/bin/lib/mcp-catalog.cjs',
      // #7948: tsc-generated runtime artifact — lint the src/mcp-command-policy.cts source.
      'gsd-core/bin/lib/mcp-command-policy.cjs',
      // ADR-1671 (#2928): tsc-generated runtime artifact — lint the src/context-predicates.cts source.
      'gsd-core/bin/lib/context-predicates.cjs',
      // #2929: tsc-generated runtime artifact — lint the src/context-composer.cts source.
      'gsd-core/bin/lib/context-composer.cjs',
      // ADR-1671 (#2930): tsc-generated runtime artifact — lint the src/workflow-fragments.cts source.
      'gsd-core/bin/lib/workflow-fragments.cjs',
      // ADR-1671 Phase 5 (#2932): tsc-generated runtime artifact — lint the src/section-manifest.cts source.
      'gsd-core/bin/lib/section-manifest.cjs',
      // #3477 follow-up: verbatim third-party artifact vendored so gsd-core/bin/**
      // carries zero external requires (installed trees have no node_modules).
      // See gsd-core/bin/lib/vendor/README.md; never lint/edit these by hand.
      'gsd-core/bin/lib/vendor/**',
      // Source-side twin of the same vendored .d.cts (needed so tsc resolves
      // types for the relative './vendor/re2js.cjs' import from
      // src/pattern.cts — module resolution for a .cts source is relative to
      // src/, not the output dir). Same verbatim-third-party exemption.
      'src/vendor/**',
      // #3970 (ADR-3646 Phase 1): tsc-generated runtime artifact — the
      // default `import childProcess from 'node:child_process'` import emits
      // tsc's `__importDefault` helper (uses `var`), same class as 007/009/010
      // above. Lint the src/task-content-resolution.cts source, not this.
      'gsd-core/bin/lib/task-content-resolution.cjs',
      // #3904 (ADR-3889 Phase 0): tsc-generated runtime artifact — generated
      // by scripts/gen-scripts-cli-exit.cjs from a fresh compile of
      // src/cli-exit.cts, and byte-guarded by `npm run lint:generated-sync`
      // (stricter than lint: it forbids ANY hand edit, not just bad ones).
      // Lint the src/cli-exit.cts source, not this emitted copy.
      'scripts/lib/cli-exit.cjs',
      // #3911 (ADR-3889 Phase 7): tsc-generated runtime artifact — generated
      // by scripts/gen-hooks-cli-exit.cjs from the SAME fresh compile of
      // src/cli-exit.cts (sibling registry require rewritten to `.js`), and
      // byte-guarded by `npm run lint:generated-sync`. Lint the
      // src/cli-exit.cts source, not this emitted copy.
      'hooks/lib/cli-exit.js',
    ],
  },

  // ── src/**/*.cts — TypeScript runtime sources (ADR-457 build-at-publish) ─────
  // First-class type-aware linting on the migrated source. The TS compiler
  // (`npm run build:lib`, strict + noEmitOnError) is the primary type gate;
  // these rules add lint-level coverage. warn-first per the harness convention.
  {
    files: ['src/**/*.cts'],
    plugins: {
      local: localPlugin,
    },
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.build.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // ADR-1372 T7: enforce use of the markdown-sectionizer seam; grandfather
      // pre-migration sites with // allow-adhoc-markdown: <reason>
      'local/no-adhoc-markdown-parsing': 'error',
      // ADR-3212 Phase 1 (#3412): enforce the pattern-construction seam
      // (src/pattern.cts's escapeRegex/literalPattern) — flags a re-inlined
      // escape-all-metachars .replace() helper or an unrouted new RegExp()
      // from a runtime value.
      'local/no-adhoc-regex-escape': 'error',
      // ADR-3212 Phase 2 (#3413): widen the CRLF-fragile-split prohibition from tests/ to src/.
      'local/no-crlf-fragile-split': 'error',
      // ADR-3212 Phase 4 (#3415): bound quantifiers over document content (CWE-1333, #2128 class).
      'local/no-unbounded-quantifier': 'error',
      // ADR-1703 Phase 5: flag path-returning calls interpolated into content
      // (markdown @-references, workflow files, generated docs) without POSIX
      // normalization. Promoted to 'error' after precision review (path.basename
      // excluded; content heuristic tightened to genuine reference/config-dir
      // markers). See RULESET.CONTENT-PATH-NORMALIZATION in CONTEXT.md.
      'local/normalize-path-in-content': 'error',
      // ADR-1703 Phase 6: flag an unguarded fs.rename/fs.renameSync (the
      // atomic-publish primitive) that lacks a transient-errno fallback
      // (EPERM/EBUSY/EACCES retry or a Windows platform guard). See
      // DEFECT.WINDOWS-FS-OPS in CONTEXT.md.
      'local/require-fs-op-fallback': 'error',
      // Flag execSync/execFileSync/spawnSync without a `timeout` option — an
      // unbounded sync subprocess hangs indefinitely on a stuck remote/large
      // repo/missing network (DEFECT.UNBOUNDED-SUBPROCESS in CONTEXT.md).
      // The 8 pre-existing call sites this surfaced were migrated in #2896.
      'local/require-subprocess-timeout': 'error',
      // #3477 follow-up: every src/**/*.cts module compiles 1:1 into
      // gsd-core/bin/lib/*.cjs, which ships into installed trees with no
      // node_modules — and the emitted mirror is almost always
      // eslint-ignored as a generated artifact (see the src/pattern.cts note
      // in eslint-rules/no-external-require-in-bin.cjs), so this is the ONLY
      // place a bad external import in an already-migrated module is still
      // visible to lint.
      'local/no-external-require-in-bin': 'error',
      // #3619 (epic #3411 Phase 3): flag a re-implemented Windows binary
      // resolver — a PATHEXT read or a hardcoded exe-extension list — outside
      // the platform seam (src/shell-command-projection.cts, exempt by path).
      // See .gsd/phase/chore-3619-no-bare-binary-spawn/40-design.md.
      'local/no-private-binary-resolution': 'error',
      // #3910 (epic #3889 Phase 6): ban raw process.exit() outside
      // terminateNow — the only sanctioned terminator (src/cli-exit.cts).
      // Load-bearing that this is registered HERE, not only on the emitted
      // .cjs globs: the compiled gsd-core/bin/lib/*.cjs mirrors are globally
      // eslint-ignored (ADR-457), so a rule registered only on the emitted
      // surface never sees the real .cts sources (#3496).
      'local/require-registered-exit': 'error',
      // #3987 (issue #1884 class): flag a swallowed mkdirSync/openSync/
      // platformEnsureDir failure inside a function that also references a
      // *_ERRNOS retry/tolerate set — a fatal EACCES/ENOSPC/EROFS creating a
      // precondition can be laundered into a retryable errno downstream. See
      // eslint-rules/no-swallowed-precondition.cjs for the measured predicate
      // and its known gap (inline-literal errno classification is not caught;
      // fixed directly at the call site instead — capability-lock.cts).
      'local/no-swallowed-precondition': 'error',
      // #3624 (epic #3411 Phase 4): flag an exact-case env-var read off a
      // non-process.env receiver. See CONTEXT.md DEFECT.WINDOWS-EXACT-CASE-ENV-ACCESS.
      'local/no-exact-case-env-access': 'error',
      // #5118 (ADR-5057 Phase 4): the verification-status vocabulary is a
      // closed enum owned by src/verification.cts (VERIFICATION_STATUS); a
      // literal compared against a verification status elsewhere in src/ is a
      // re-derivation. The rule exempts the owner by path.
      'local/no-verification-status-literal': 'error',
      // #5169 (ADR-5057 Phase 10): the runtime descriptor owns every
      // runtime-specific fact; comparing a runtime identifier to a registered
      // runtime-id literal re-derives one. Exempts the owner by path.
      'local/no-runtime-name-literal': 'error',
      // #5048: a direct git spawn takes its env from readOnlyGitEnv() so a
      // read-only call never contends for the optional index lock. A git
      // command that never opens the index suppresses with
      // `// allow-index-refresh: <reason>`.
      'local/require-read-only-git-env': 'error',
      // #6054: a command is named in the runtime's form, built by formatGsdSlash.
      'local/no-literal-command-form': 'error',
    },
  },

  // #5169: the same rule on the two non-.cts surfaces that hold install and
  // hook logic — the hand-written installer and the shipped hook scripts.
  {
    files: ['bin/install.js', 'hooks/**/*.js'],
    plugins: {
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'local/no-runtime-name-literal': 'error',
      // #5048: see the src/**/*.cts block above. The rule scopes itself to
      // hooks/**/*.js by path, so bin/install.js is untouched.
      'local/require-read-only-git-env': 'error',
    },
  },

  // #6054: a hook holds the authoring form only; the install rewrites it.
  {
    files: ['hooks/**/*.js'],
    plugins: {
      local: localPlugin,
    },
    rules: {
      'local/no-literal-command-form': 'error',
    },
  },

  // ── bin/install.js + scripts/build-hooks.js — ADR-1703 Phase 6 glob expansion ─
  // The top-level `bin/install.js` (generated installer) and `scripts/build-hooks.js`
  // (the build-side atomic-replace helper) are the two production surfaces named by
  // DEFECT.WINDOWS-FS-OPS that were NOT covered by the src/**/*.cts / gsd-core/bin/**/*.cjs
  // globs (ADR-1703 L124-126). This block brings them under the two production
  // portability rules. It deliberately does NOT apply the full js.recommended set —
  // bin/install.js is ~12k lines of generated code; the ADR's mandate is the
  // portability defect surface, not a broader generated-code style sweep.
  {
    files: ['bin/install.js', 'bin/gsd-mcp-server.js', 'scripts/build-hooks.js'],
    plugins: {
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'local/normalize-path-in-content': 'error',
      'local/require-fs-op-fallback': 'error',
      // ADR-3212 Phase 1 (#3412): pattern-construction seam prohibition —
      // scripts/build-hooks.js is a .js file, so it falls outside the
      // scripts/**/*.cjs glob below and needs it registered here too.
      'local/no-adhoc-regex-escape': 'error',
    },
  },

  // ── gsd-core/bin/**/*.cjs + scripts/**/*.cjs ───────────────────────────
  // CommonJS Node files: js.recommended + eslint-plugin-n + local plugin rules
  // eslint-rules/**, bin/lib/**, pi/**, examples/**, vscode/*.js, .kilo/plugins/*.js,
  // and .opencode/plugins/*.js were previously unmatched by every glob in this config
  // (drift guard scripts/lint-eslint-glob-coverage.cjs, #3059). All are CommonJS
  // (require/module.exports); folded into this block rather than duplicated.
  {
    files: [
      'gsd-core/bin/**/*.cjs',
      'scripts/**/*.cjs',
      'eslint-rules/**/*.cjs',
      'bin/lib/**/*.cjs',
      'pi/**/*.cjs',
      'examples/**/*.cjs',
      'vscode/*.js',
      '.kilo/plugins/*.js',
      '.opencode/plugins/*.js',
    ],
    plugins: {
      n: pluginN,
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Generic quality rules
      'no-var': 'error',
      'prefer-const': 'warn',
      'no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      // Downgraded from recommended error → warn (pre-existing violations; follow-up to fix)
      'no-useless-escape': 'warn',
      'no-unsafe-finally': 'warn',
      // eslint-plugin-n rules
      'n/no-process-exit': 'error',
      'n/no-path-concat': 'error',
      // Promoted to error (#3313) — a fresh non-cached `npx eslint .` run found
      // zero live violations of this rule in this glob at promotion time.
      'local/no-source-grep': 'error',
      // ADR-3212 Phase 1 (#3412): pattern-construction seam prohibition —
      // see the src/**/*.cts block above for detail.
      'local/no-adhoc-regex-escape': 'error',
      // ADR-1372 T7 widening (#3951 Rung B): reach extended from src/**/*.cts
      // to scripts/**/*.cjs — see the src/**/*.cts block above for detail.
      // The rule self-gates on filename too (eslint-rules/no-adhoc-markdown-parsing.cjs),
      // so registering here alone would be inert without that gate change.
      'local/no-adhoc-markdown-parsing': 'error',
    },
  },

  // ── gsd-core/bin/**/*.cjs only — no-external-require-in-bin ────────────────
  // A NARROWER block than the combined glob above on purpose: gsd-core/bin/**
  // is the ONLY surface in that shared glob that is copied verbatim into
  // installed trees with no node_modules (scripts/**, eslint-rules/**,
  // bin/lib/**, pi/**, examples/**, vscode/*.js, .kilo/plugins/*.js, and
  // .opencode/plugins/*.js all run inside THIS repo checkout, where
  // node_modules exists, and legitimately require npm packages). Registering
  // this rule on the shared block above would falsely flag every one of
  // those. #3477 follow-up: re2js was the live instance of this defect —
  // src/pattern.cts (compiled to gsd-core/bin/lib/pattern.cjs) shipped
  // `import { RE2JS } from 're2js'` and broke `verify` for every installed
  // user until the dependency was vendored under gsd-core/bin/lib/vendor/.
  {
    files: ['gsd-core/bin/**/*.cjs'],
    plugins: {
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'local/no-external-require-in-bin': 'error',
      // #3619 (epic #3411 Phase 3): see the src/**/*.cts block above for detail.
      'local/no-private-binary-resolution': 'error',
      // #3910 (epic #3889 Phase 6): see the src/**/*.cts block above for detail.
      'local/require-registered-exit': 'error',
      // #3624: see the src/**/*.cts block above for detail.
      'local/no-exact-case-env-access': 'error',
    },
  },

  // ── scripts/**/*.cjs only — no-private-binary-resolution ───────────────────
  // A NARROWER block than the combined CommonJS glob above, on purpose:
  // eslint-rules/** is deliberately OUTSIDE this rule's surface, because
  // eslint-rules/lib/portability-vocab.cjs is the single source of truth for
  // the Windows executable-extension set (ADR-1703 rule 4) — its own
  // WINDOWS_EXECUTABLE_EXTENSIONS vocabulary array would trip the rule it
  // feeds. Registering on the shared `gsd-core/bin/**/*.cjs + scripts/**/*.cjs
  // + eslint-rules/**/*.cjs + ...` block would flag that file; this block
  // covers scripts/**/*.cjs only, so the rule still lints every other script
  // in the tree without the vocabulary file self-flagging.
  {
    files: ['scripts/**/*.cjs'],
    plugins: {
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      // #3619 (epic #3411 Phase 3): see the src/**/*.cts block above for detail.
      'local/no-private-binary-resolution': 'error',
      // #3910 (epic #3889 Phase 6): see the src/**/*.cts block above for detail.
      'local/require-registered-exit': 'error',
      // #3624: see the src/**/*.cts block above for detail.
      'local/no-exact-case-env-access': 'error',
      // #4244 (origin #4020 / #4220): scripts/run-tests.cjs is the actual site
      // of the shipped Windows CI hang — registered here (not only on
      // tests/**/*.cjs below) so the rule covers the real bug's own location.
      'local/no-unbounded-dirname-walk': 'error',
    },
  },

  // #5019: the evidence harness's hand-written slicer is linted like a script.
  {
    files: ['docs/issueevidence/5019-reviewer-hop-harness/lib/shipped.cjs'],
    plugins: { local: localPlugin },
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      'local/no-private-binary-resolution': 'error',
      'local/require-registered-exit': 'error',
      'local/no-exact-case-env-access': 'error',
      'local/no-unbounded-dirname-walk': 'error',
    },
  },

  // ── hooks/**/*.js — enforcement hooks (#3059) ──────────────────────────────
  {
    files: ['hooks/**/*.js', 'hooks/**/*.cjs'],
    plugins: { n: pluginN, local: localPlugin },
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      ...js.configs.recommended.rules,
      'no-var': 'error',
      'prefer-const': 'warn',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-useless-escape': 'warn',
      'n/no-path-concat': 'error',
      // ADR-3212 Phase 1 (#3412): pattern-construction seam prohibition.
      'local/no-adhoc-regex-escape': 'error',
      // #3619 (epic #3411 Phase 3): see the src/**/*.cts block above for detail.
      'local/no-private-binary-resolution': 'error',
      // #3910 (epic #3889 Phase 6): Phase 7 (#3911) migrated every enforcement
      // hook onto terminateNow's write-then-terminate seam (hooks/lib/cli-exit.js),
      // so the raw-process.exit escape hatch this block used to grant hooks
      // (n/no-process-exit: 'off') is now dead — see the src/**/*.cts block
      // above for detail on the rule itself.
      'local/require-registered-exit': 'error',
      // #3624: see the src/**/*.cts block above for detail.
      'local/no-exact-case-env-access': 'error',
    },
  },

  // ── first-party source — no-unconfined-path-join (#4636) ──────────────────
  // No single existing block covers this exact shape (src/**/*.cts + src/**/*.ts
  // + scripts/**/*.cjs + gsd-core/bin/**/*.cjs + hooks/**/*.js), so this is a
  // NEW block rather than a reuse. tests/** is deliberately excluded — a test
  // may legitimately construct a hand-rolled containment shape as a fixture.
  {
    files: ['src/**/*.cts', 'src/**/*.ts', 'scripts/**/*.cjs', 'gsd-core/bin/**/*.cjs', 'hooks/**/*.js'],
    // These four shipped installer-migration bodies are checksum-locked
    // (tests/installer-migrations.test.cjs, #670): `migrationChecksum` hashes
    // `migration.plan.toString()`, which includes comments, so neither a code
    // fix nor a suppression marker can be added to these bodies without
    // drifting EXPECTED_CHECKSUMS. Listed by exact path (not a directory
    // wildcard) so a NEW migration file still gets linted — only these four
    // already-shipped bodies are exempt. This leaves the corresponding
    // containment comparisons in these four files permanently un-ratcheted;
    // the remedy is a fix-forward migration, never an edit to a shipped body.
    ignores: [
      'src/installer-migrations/003-rename-get-shit-done-to-gsd-core.cts',
      'src/installer-migrations/004-prune-stale-pristine-snapshots.cts',
      'src/installer-migrations/009-pi-retire-reserved-hooks-dir.cts',
      'src/installer-migrations/010-antigravity-retire-confighome-artifacts.cts',
    ],
    plugins: {
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      // #4636: bans a hand-rolled containment comparison (`x.startsWith(y + sep)`,
      // a plain string-prefix test with no symlink resolution or `..` normalization)
      // and a discarded containment answer (a bare-statement call to one of the
      // src/security.cts containment predicates whose return value is thrown away —
      // "validate one path, use another" recurred five times across this epic). A
      // justified holdout on the first arm can suppress a single occurrence with a
      // trailing same-line `// allow-handrolled-containment: <reason>` comment. Like
      // `no-unbounded-spawn`, the allowlist is seeded empty and stays empty — this
      // epic migrated every call site, so the rule runs with no exemption surface.
      'local/no-unconfined-path-join': ['error', { allowlist: unconfinedPathJoinAllowlist }],
    },
  },

  // ── tests/** — no-adhoc-env-isolation (#6035, epic #4635) ─────────────────
  // Its own block so the one exempt file can be excluded by exact path:
  // tests/helpers/isolated-env.cjs IS the implementation the rule points to.
  {
    files: ['tests/**/*.cjs'],
    ignores: ['tests/helpers/isolated-env.cjs'],
    plugins: {
      local: localPlugin,
    },
    rules: {
      'local/no-adhoc-env-isolation': 'error',
    },
  },

  // ── hand-written CLI files — no-literal-command-form (#6054, ADR-4909 D5) ──
  // The compiled siblings are ignored globally (their src/*.cts is linted). The two tables are
  // generated from capability and workflow sources and hold authored text: fragment text is
  // formatted when read. Capability and config-key descriptions keep the authored form, since no
  // shipped code prints them (`capability list` prints titles, which name no command).
  {
    files: ['gsd-core/bin/**/*.cjs', 'bin/**/*.js'],
    ignores: ['gsd-core/bin/lib/capability-registry.cjs', 'gsd-core/bin/lib/loop-host-contract.cjs'],
    plugins: {
      local: localPlugin,
    },
    rules: {
      'local/no-literal-command-form': 'error',
    },
  },

  // ── first-party source — no-adhoc-config-merge (#6032, ADR-1411 Decision 5) ──
  // Every surface that can read a configuration layer file: the TypeScript source, the shipped hooks,
  // the committed CLI/lib .cjs, the scripts and the installer. tests/** is excluded — a test builds
  // layer fixtures by hand on purpose.
  {
    files: ['src/**/*.cts', 'src/**/*.ts', 'scripts/**/*.cjs', 'gsd-core/bin/**/*.cjs', 'hooks/**/*.js', 'bin/**/*.js'],
    plugins: {
      local: localPlugin,
    },
    rules: {
      // Flags (a) reading a layer file whose path was built outside the resolver boundary, (b) spread
      // merging two parsed config objects, (c) one function reading two or more layers. The boundary
      // (`resolverInternal`) is the resolver, the loader, the planning-workspace path owner and the
      // hook-side reader; the `temporary` migration section is empty because epic #4633 migrated every
      // site and must stay empty. The allowlist is validated by identity in
      // tests/no-adhoc-config-merge.allowlist.test.cjs via scripts/lib/allowlist-ratchet.cjs.
      'local/no-adhoc-config-merge': ['error', adhocConfigMergeAllowlist],
    },
  },

  // ── first-party source — no-raw-root-resolution (#6047, ADR-4908 §6) ─────────
  // Only src/project-context.cts resolves a root. gsd-core/bin/lib/** is the emitted copy of src/ and
  // is not listed; tests/** assert git facts against real git on purpose.
  {
    files: ['src/**/*.cts', 'src/**/*.ts', 'bin/**/*.js', 'gsd-core/bin/*.cjs', 'gsd-core/bin/shared/**/*.cjs', 'hooks/**/*.js'],
    plugins: {
      local: localPlugin,
    },
    rules: {
      'local/no-raw-root-resolution': 'error',
    },
  },

  // ── root *.mjs config files (#3059) ────────────────────────────────────────
  {
    files: ['*.mjs'],
    languageOptions: { sourceType: 'module', globals: { ...globals.node } },
    rules: { ...js.configs.recommended.rules },
  },

  // ── tests/**/*.test.cjs ─────────────────────────────────────────────────────
  {
    files: ['tests/**/*.cjs'],
    plugins: {
      'no-only-tests': noOnlyTests,
      local: localPlugin,
    },
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-only-tests/no-only-tests': 'error',
      // Timing anti-patterns — ratcheted to error after cleanup (all violations fixed)
      'local/no-magic-sleep-in-tests': 'error',
      // Promoted warn->error by #3331 once #3314 delivered its precondition (ADR-456 §(a) amended,
      // direct-use modules backfilled with deterministic time control) — see TESTING-STANDARDS.md.
      'local/no-elapsed-assertion': 'error',
      // Ban raw fs.rmSync in tests — use helpers.cleanup() for Windows-EBUSY retry budget
      'local/no-raw-rmsync-in-tests': 'error',
      // Ban tautological assertions (always-truthy arg or identical-literal equality)
      'local/no-tautological-assert': 'error',
      // Ban source-grep pattern in tests — use require() + behavior assertions instead
      'local/no-source-grep': 'error',
      // Ban path-returning calls compared to hardcoded POSIX-slash literals (fails on Windows)
      'local/no-path-literal-in-assert': 'error',
      // Ban POSIX mode-bit assertions compared to octal literals (fails on Windows)
      'local/no-posix-mode-bit-assert': 'error',
      // Ban unguarded chmod exec-bit + sh/bash -c combos (fails on Windows Git Bash)
      'local/no-unguarded-nonportable-exec': 'error',
      // Ban CRLF-fragile file-content splits and regex patterns (ADR-1703 Phase 4)
      'local/no-crlf-fragile-split': 'error',
      // ADR-3212 Phase 4 (#3415): bound quantifiers over document content (CWE-1333, #2128 class).
      'local/no-unbounded-quantifier': 'error',
      // Ban hardcoded /tmp/ paths in fs.* calls (ADR-1703 Phase 4)
      'local/no-hardcoded-tmp': 'error',
      // Ban bare npm exec without shell:true (ADR-1703 Phase 4)
      'local/no-bare-npm-exec': 'error',
      // Require USERPROFILE alongside HOME assignments (ADR-1703 Phase 4)
      'local/require-userprofile-with-home': 'error',
      // Require TEMP+TMP alongside any TMPDIR override — TMPDIR is never read on
      // Windows, so a TMPDIR-only redirect silently no-ops there (#4220).
      'local/require-full-tmpdir-triad': 'error',
      // Require a fixed-point termination guard on any dirname() ancestor walk —
      // a length/equality-only bound spins forever at a Windows drive root (#4020 / #4220).
      'local/no-unbounded-dirname-walk': 'error',
      // #4590 (epic #4589 Phase 1): ban length/substring assertions on a
      // template literal that interpolates an OS-derived path (tmpdir/homedir
      // length differs by OS — the #4421 incident shape). Does NOT flag a bare
      // path-returning call probed directly (e.g. `.endsWith('.md')`,
      // `.length > 0`) — only path-in-rendered-text embedding. See ADR-456
      // §(c) typed-surface mandate.
      'local/no-rendered-text-length-assert': 'error',
      // Ban unbounded sync child_process spawns in tests (DEFECT.UNBOUNDED-SUBPROCESS).
      // No allowlist: the epic (#3064) migrated every site; the rule runs with no
      // exemption surface. The only sanctioned escapes are an explicit `timeout` on
      // a raw spawn or the `// allow-spawn-timeout-ceiling: <reason>` marker.
      'local/no-unbounded-spawn': 'error',
      // #7148: a spawn's bound is the process seam's hang backstop, not a performance budget. A
      // `timeout`/`timeoutMs` between 0 and DEFAULT_TIMEOUT_MS (tests/helpers/process-seam.cjs) kills a
      // healthy child on a slow runner and hides the kill behind empty stdout. Completion decides.
      // Pre-existing sites are counted in eslint-rules/spawn-timeout-below-backstop.baseline.json: a file
      // may not exceed its entry; headroom from removed sites stays until the generator's --write lowers it.
      // No eslint-disable escape, same policy as no-unbounded-spawn.
      'local/spawn-timeout-below-backstop': 'error',
      // Ban a bare numeric `timeout`/`timeoutMs` literal in tests (DEFECT.AD-HOC-TIMEOUT-LITERAL,
      // #4428): two independently-guessed copies of the same magic number can drift apart, or
      // collide exactly into a zero-margin race. No allowlist: the epic (#4445) migrated every
      // site; the rule runs with no exemption surface.
      'local/no-adhoc-timeout-literal': 'error',
      // Ban a consolidation-epic folded suite appearing twice in one host file (#3271).
      // A second copy runs the same tests twice on every lane and drifts silently.
      'local/no-duplicate-fold-marker': 'error',
      // ADR-3212 Phase 1 (#3412): pattern-construction seam prohibition —
      // see the src/**/*.cts block above for detail. The historical oracle
      // inlined in tests/pattern.test.cjs is exempted per-finding with
      // // allow-adhoc-regex-escape: comments (design doc Notes: "not a 13th
      // production copy").
      'local/no-adhoc-regex-escape': 'error',
      // ADR-1372 T7 widening (#3951 Rung B): reach extended from src/**/*.cts
      // to tests/**/*.cjs — see the src/**/*.cts block above for detail.
      // The rule self-gates on filename too (eslint-rules/no-adhoc-markdown-parsing.cjs),
      // so registering here alone would be inert without that gate change.
      'local/no-adhoc-markdown-parsing': 'error',
      // Ban raw setTimeout sync + elapsed/duration-style assertions via no-restricted-syntax
      'no-restricted-syntax': ['error', ...TESTS_RESTRICTED_SYNTAX],
      'no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      // Downgraded from recommended error → warn (pre-existing violations; follow-up to fix)
      'no-useless-escape': 'warn',
      'no-regex-spaces': 'warn',
      'no-control-regex': 'error',
      'no-irregular-whitespace': 'warn',
    },
  },

  // ── #6334 (ADR-6315 item 16): the six command suites are in-process unit files ──
  // A case that needs a real process (a spawned CLI, a hook, git as the subject) lives in the
  // `<suite>.process.test.cjs` sibling. ESLint is the enforcement point (ADR-452). The suites listed
  // here are the same six TESTING-STANDARDS.md names under "A test that needs a real process".
  {
    files: ['tests/{state,phase,roadmap,config,init,custom-phase-readers}.test.cjs'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...TESTS_RESTRICTED_SYNTAX,
        {
          selector: 'CallExpression[callee.name="require"][arguments.0.value=/process-seam/]',
          message: 'This is an in-process unit file. A case that spawns a process goes in the .process.test.cjs sibling; to capture stderr in-process call runGsdToolsCaptured (tests/helpers.cjs).',
        },
        {
          selector: 'Identifier[name="runGsdToolsProcess"]',
          message: 'runGsdToolsProcess spawns the real binary: call it from the .process.test.cjs sibling of this suite.',
        },
      ],
    },
  },

  // ── #1279 lint-rule fail-first fixture ──────────────────────────────────────
  // `tests/_ff_lint_violation.cjs` is a PLAIN `.cjs` (NOT `*.test.cjs`) on purpose: it is a KNOWN
  // `local/no-source-grep` violation that `defaultProveFailFirst` lints to machine-prove the rule
  // has teeth, and it must stay OFF the `node --test` runner glob (executing it ENOENTs on the
  // intentional `lib/foo.cjs` path). It still needs the `local` plugin registered so its inline
  // `/* eslint-disable local/no-source-grep */` resolves (otherwise `eslint .` errors "rule not
  // found") and the violation lands in `suppressedMessages` (which the prover reads), keeping the
  // project's own `eslint .` green. (#1279)
  {
    files: ['tests/_ff_lint_violation.cjs'],
    plugins: { local: localPlugin },
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { 'local/no-source-grep': 'error' },
  },
  // ── #2126 lint-rule CLEAN fixture ───────────────────────────────────────────
  // `tests/_ff_lint_clean.cjs` is the KNOWN-CLEAN companion to the violation fixture: the
  // prohibition-enforcement real-runner tests lint it as their non-vacuous "clean target" instead of
  // a type-aware `src/**/*.cts` file, so each eslint spawn is ~0.8s (non-type-aware) not ~2s
  // (whole-tsconfig-program load) — removing the CPU starvation that blew the 60s bound under
  // --test-concurrency. Rule enabled (as error) so the pass is non-vacuous; the file is clean so it
  // greens. PLAIN `.cjs`, kept OFF the `*.test.cjs` runner glob. (#2126)
  {
    files: ['tests/_ff_lint_clean.cjs'],
    plugins: { local: localPlugin },
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { 'local/no-source-grep': 'error' },
  },

  // ── #2453 Command Routing Hub: uniform handler signature ────────────────────
  // Every route handler in gsd-tools.cjs is declared with the SAME destructured
  // signature — `function routeX({ args, cwd, raw, error })` — whether or not it
  // uses all four members. That uniformity is the point: it is the dispatch
  // contract, so a handler can be moved or added without re-deriving which
  // members exist.
  //
  // `argsIgnorePattern: '^_'` is structurally in conflict with that convention:
  // satisfying it would mean `_`-prefixing ~50 parameters, which makes the
  // signature non-uniform across the table and defeats the contract. So args
  // checking is disabled HERE ONLY.
  //
  // `varsIgnorePattern` is deliberately left intact: genuinely dead *variables*
  // (the #2379 case — unused `require()` results) must still surface. This
  // narrows the exemption to the one category the convention actually forces.
  //
  // Decision deferred by #732 ("Severities stay `warn` (no config change in this
  // pass)"), resolved by #2453 option 1.
  {
    files: ['gsd-core/bin/gsd-tools.cjs'],
    rules: {
      'no-unused-vars': ['warn', {
        args: 'none',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
    },
  },

  // ── #6087 (ADR-4909 D1, P1a of #6051): flag declarations come only from the CLI surface registry ──
  // Every gsd-tools verb reads its flags through `parseNamedArgsOrExit(args, specFor('<verb>'),
  // error)` or `readVerbArgs` (src/cli-surface.cts); an inline spec or a hand-written flag read
  // (`indexOf('--x')`, `=== '--x'`, `startsWith('--x')`, `args.includes(name)`) is a lint error.
  // #6088 to #6090 moved the last verbs onto the registry, so the rule covers every source file and
  // the hand-written routers. A read that stays carries a line disable with its reason.
  {
    files: [
      'gsd-core/bin/gsd-tools.cjs',
      'gsd-core/bin/lib/capability-command-router.cjs',
      'gsd-core/bin/lib/profile-pipeline-command-router.cjs',
      'src/**/*.cts',
    ],
    rules: { 'local/named-args-spec-from-registry': 'error' },
  },

  // ── #5139 (epic #5056, ADR-5057 §4 first bullet): a gate returns a GateVerdict ─────────────
  // A gate module decides and RETURNS; only the command router formats output. So a gate module
  // (`src/gate-*.cts`), the decision-coverage support module and the auto-mode state reader may
  // not import any io module (`./io.cjs` by name, or any `**/io.cjs` / `**/io` path: `output()` /
  // `error()` / `ERROR_REASON`), and perform no direct console / stdout / stderr write
  // (`no-console`; `process.stdout` / `process.stderr` are not touched). `@typescript-eslint`'s
  // import variant is used because it also covers the `import x = require('./io.cjs')` form this
  // repo's .cts sources use. tests/check-router-gate-boundaries.test.cjs replays this exact
  // setting over violating snippets and over the real files.
  {
    files: ['src/gate-*.cts', 'src/decision-coverage-support.cts', 'src/check-auto-mode.cts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [{
          name: './io.cjs',
          message: 'A gate module returns a GateVerdict / GateUsageFailure (src/gate-verdict.cts); only the command router imports ./io.cjs and formats output (#5139).',
        }],
        patterns: [{
          group: ['**/io.cjs', '**/io'],
          message: 'A gate module imports no io module: it returns a GateVerdict / GateUsageFailure (src/gate-verdict.cts) and only the command router formats output (#5139).',
        }],
      }],
      'no-console': 'error',
      'no-restricted-properties': ['error',
        { object: 'process', property: 'stdout', message: 'A gate module performs no direct stdout write: it returns a GateVerdict and only the command router formats output (#5139).' },
        { object: 'process', property: 'stderr', message: 'A gate module performs no direct stderr write: it returns a GateVerdict / GateUsageFailure and only the command router formats output (#5139).' },
      ],
    },
  },

  // The router parses argv and formats; it reads no file and runs no subprocess (design D6.1). Every
  // gate that needs either lives in a gate module. The named shell-projection imports are the
  // exec/git/file-read helpers; the module's pure path helpers stay importable.
  {
    files: ['src/check-command-router.cts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        paths: [
          // Every spelling: the bare and `node:` names, and the promise API.
          ...['fs', 'node:fs', 'fs/promises', 'node:fs/promises'].map((name) => ({
            name,
            message: 'The command router parses argv and formats; a gate module reads files (#5139).',
          })),
          ...['child_process', 'node:child_process'].map((name) => ({
            name,
            message: 'The command router runs no subprocess; a gate module does, through the bounded exec seam (#5139).',
          })),
          {
            name: './shell-command-projection.cjs',
            importNames: ['execTool', 'execGit', 'platformReadSync', 'platformWriteSync'],
            message: 'The command router runs no subprocess and reads no file; a gate module does (#5139).',
          },
        ],
        // ADR-5057 §4 unrepresentable-by-construction (#5219): the router imports a verb's logic only
        // from a gate module, so a verb implemented elsewhere (verify.cts, a producer's own router) and
        // wired in here is a lint failure, not a review catch. The non-gate imports are the output
        // seam, the exit/verdict seams (`gate-*`) and the two gate-support modules the router reads.
        patterns: [{
          group: ['./*', '../*', '!./gate-*.cjs', '!./io.cjs', '!./check-auto-mode.cjs', '!./decision-coverage-support.cjs', '!./shell-command-projection.cjs'],
          message: 'The command router dispatches to gate modules (src/gate-*.cts) only; implement the verb as a gate module that returns a GateResult (ADR-5057 §4, #5219).',
        }],
      }],
    },
  },

  // ADR-6315 item 24 (#6342): an exemption directive names its issue, and a comment block is at
  // most 15 lines. Each file may carry up to its baseline in eslint-rules/comment-ratchet.baseline.json,
  // which can only shrink (a file under its baseline fails until the entry is lowered).
  {
    files: ['**/*.{cjs,js,mjs}', 'src/**/*.cts'],
    plugins: { local: localPlugin },
    rules: {
      'local/directive-names-issue': ['error', { baseline: commentRatchetBaseline }],
      'local/max-comment-block-lines': ['error', { baseline: commentRatchetBaseline }],
    },
  },

  // #7875 (ADR-7874 D7): a write of a module that `gsd_run` can reach goes through the guarded seam,
  // or stands in the allowlist with its count and a reason.
  {
    files: ['src/**/*.cts', 'gsd-core/bin/**/*.cjs'],
    plugins: { local: localPlugin },
    rules: { 'local/no-raw-fs-write': ['error', { allow: rawFsWriteAllowlist }] },
  },
);
