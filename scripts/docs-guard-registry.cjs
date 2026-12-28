#!/usr/bin/env node
'use strict';

/**
 * docs-guard-registry.cjs — the sole source of truth for which doc-reading
 * test files the docs-guard lane must run.
 *
 * ## Why this is its own module, not a `scripts/ci-test-scope.cjs` RULE
 *
 * A prior version of this PR added a `docs guards` RULE to `RULES` in
 * scripts/ci-test-scope.cjs, on the theory that classify()'s `!codeChanged`
 * normalization (which at the time zeroed fullMatrix/targeted_tests/
 * windows_tests for docs-only diffs) made the RULE inert to classify()'s
 * scope decision. (#4641 later removed `windows_tests` from classify()'s
 * output entirely; the normalization today only zeroes fullMatrix and
 * targeted_tests. This paragraph is historical narration of a rejected
 * design, not a description of current behaviour.)
 *
 * That is true for docs-ONLY diffs and FALSE for MIXED docs+code diffs:
 * `codeChanged` is true whenever ANY changed file is product/pipeline code,
 * so the normalization never runs, and every one of this registry's test
 * files joined `targeted_tests` for every mixed PR. Probed on that version:
 * `node scripts/ci-test-scope.cjs --files "docs/a.md src/semver.cts"`
 * returned 25 targeted_tests, vs. 3 on `origin/next` — an unstated blowup
 * of the scoped/targeted lane on every mixed docs+code PR.
 *
 * Root cause: `RULES` answers "given these changed files, what should
 * test.yml run" for the MAIN scoped-lane pipeline. The docs-guard registry
 * is a LANE MANIFEST for a completely different consumer (the `docs-lint`
 * job in .github/workflows/docs-required.yml, gated on a `docs_changed`
 * step output). Putting a lane manifest inside a scope-classification rule
 * set was the defect; extracting it here removes any path by which it can
 * influence classify() at all.
 *
 * ## Who reads this
 *
 * - .github/workflows/docs-required.yml (`docs-lint` job) — derives the
 *   PER-PR-SELECTED subset of this registry from scripts/select-docs-guards.cjs,
 *   which is itself driven by this module's DOCS_GUARD_TESTS map. This job has
 *   no `paths:` filter, so it always reports a status and can supply the
 *   already-required `docs-lint` context; a dedicated `paths:`-filtered
 *   workflow cannot be made required without hanging non-docs PRs forever.
 * - scripts/lint-docs-guard-registration.cjs — derives its registration
 *   lint's comparison set from this module (so a docs-reading test file
 *   that is neither registered here nor exempted fails the lint).
 * - scripts/select-docs-guards.cjs — the pure selector that maps a PR's
 *   changed docs/ paths to the subset of this registry that actually needs
 *   to run (#3753 follow-up: a flat "run everything" list is disproportionate
 *   for a single-file docs typo fix).
 *
 * ## Registry shape (#3753 follow-up)
 *
 * `DOCS_GUARD_TESTS` is a MAP from test file path to the array of docs/
 * paths it actually reads, so a changed-docs-file can be resolved to the
 * narrow subset of guards that read it, instead of always running the
 * entire registry. Each value is a non-empty array of PATTERNS:
 *
 *   - a plain path (e.g. `'docs/reference/agents.md'`) matches that exact file only;
 *   - a trailing-slash path (e.g. `'docs/adr/'`) matches any changed path
 *     under that directory prefix — use this for a test that walks or
 *     `readdirSync`s a whole docs/ subdirectory;
 *   - the sentinel `'*'` means "run on ANY docs/ change" — reserved for a
 *     test that cannot be resolved to a narrower set of paths (the path is
 *     computed, looped over an unresolvable variable, or the test walks
 *     docs/ generally). Conservative fallback: when in doubt, use `'*'`,
 *     never a guessed-narrow path — a false negative here (a guard that
 *     silently stops running) is exactly the #3753 defect class this
 *     registry exists to prevent.
 *
 * `DOCS_GUARD_TEST_FILES` (derived: `Object.keys(DOCS_GUARD_TESTS)`) is kept
 * as a flat array export so the registration lint and its parity test
 * continue to consume a plain file list without needing to know about the
 * map shape.
 *
 * ## Adding a docs guard
 *
 * Add the test file's path (relative to the repo root, `tests/<file>`) as a
 * key in DOCS_GUARD_TESTS below, with the docs/ paths it reads as the value
 * (or `['*']` if that cannot be resolved narrowly). Do not duplicate this
 * list anywhere else — a second, independently maintained list is exactly
 * the #3753 defect class (10 registered-but-not-run guards, silently
 * drifted) this registry exists to prevent from recurring.
 *
 * Sorted alphabetically by basename for unambiguous diffs.
 */

/**
 * Duplicate of scripts/run-tests.cjs:50's `SUITES` array. That array is not
 * exported by run-tests.cjs (module.exports there is deliberately narrow;
 * run-tests.cjs's own behavior is intentional and out of scope for this
 * registry to alter), so it cannot be imported directly without changing a
 * shared, behavior-locked file.
 *
 * Why this must exist at all: `run-tests.cjs`'s `selectExplicitFiles`
 * (scripts/run-tests.cjs:651) treats any registry entry that EQUALS a
 * SUITES member (e.g. `all`, `unit`) as a suite selector, not a filename —
 * so a typo in DOCS_GUARD_TESTS matching a suite name would silently run
 * the ENTIRE suite inside the required `docs-lint` job instead of erroring.
 * `assertNoSuiteCollision` below rejects that at the registry boundary
 * instead.
 *
 * Divergence risk: if run-tests.cjs's real SUITES list ever changes and this
 * copy is not updated, this check could under- or over-reject. That risk is
 * covered by a parity test (tests/ci-docs-guard-registry.test.cjs) that
 * drives run-tests.cjs's own exported `selectExplicitFiles` behaviorally —
 * for every token here it asserts run-tests.cjs treats it as a suite
 * selector (never "file not found"), and for a control non-member it
 * asserts the opposite — so a real divergence fails that test rather than
 * silently drifting.
 */
const RUN_TESTS_SUITES = ['all', 'unit', 'integration', 'install', 'security', 'slow', 'qa'];

/**
 * Normalize a registry entry EXACTLY the way scripts/run-tests.cjs's
 * `splitFileList` (:617-625) normalizes a requested token before its SUITES
 * check (:651): strip a leading `tests/` and normalize `\`->`/`. Without this,
 * comparing RAW registry keys (which all carry the `tests/` prefix by
 * convention) against RUN_TESTS_SUITES misses the realistic typo `'tests/all'`
 * entirely — proven by probe: `assertNoSuiteCollision(['tests/all'])` did not
 * throw, and `selectExplicitFiles(allFiles, 'tests/all')` selected all 824
 * files (the whole suite) inside the required docs-lint job.
 *
 * @param {string} t
 * @returns {string}
 */
function normalizeForSuiteCheck(t) {
  return t.replace(/\\/g, '/').replace(/^tests\//, '');
}

/**
 * Reject any docs-guard registry entry that collides with a run-tests.cjs
 * suite token (see RUN_TESTS_SUITES doc comment above). Throws with every
 * offending entry named, rather than failing on only the first. Compares
 * entries AFTER normalizeForSuiteCheck, mirroring run-tests.cjs's own
 * splitFileList normalization, so a `tests/`-prefixed or backslash-spelled
 * entry that would collide post-normalization is caught here too.
 *
 * @param {string[]} tests
 */
function assertNoSuiteCollision(tests) {
  const collisions = tests.filter((t) => RUN_TESTS_SUITES.includes(normalizeForSuiteCheck(t)));
  if (collisions.length > 0) {
    throw new Error(
      'docs-guard-registry: DOCS_GUARD_TESTS entry collides with a run-tests.cjs SUITES token ' +
        `(${collisions.join(', ')}) — scripts/run-tests.cjs:651's selectExplicitFiles treats a ` +
        'registry entry that equals a suite name as a suite selector, not a filename, so this ' +
        'would silently run the entire suite instead of the intended file(s). Fix the registry entry.',
    );
  }
}

/**
 * Map from docs-guard test file to the docs/ path patterns it reads. See
 * this module's header comment for pattern semantics (exact / trailing-slash
 * dir-prefix / `'*'` sentinel). Every value here was derived by reading the
 * test file's actual read call(s) — not guessed — per #3753's own lesson: an
 * unresolvable read is recorded as `'*'`, never a narrowed guess.
 */
const DOCS_GUARD_TESTS = {
  // #4647: the closed seed status must be named beside the open values in the CLI, user and command docs.
  'tests/seed-close.test.cjs': ['docs/CLI-TOOLS.md', 'docs/USER-GUIDE.md', 'docs/COMMANDS.md'],
  // #6088: every documented `gsd-tools` call of the declared families parses, in any doc and translation.
  'tests/cli-surface-parity.test.cjs': ['*'],
  'tests/pi-unsupported-skill-docs.test.cjs': ['docs/how-to/start-a-gsd-workflow-from-pi.md'],
  'tests/pi-parity-matrix.test.cjs': ['docs/reference/pi-parity-matrix.md'],
  // #6337: copies the docs the shipped text contracts read into a temporary root to show a
  // contract fails when a contracted phrase is removed; a reword of any of them can break it.
  'tests/text-contracts.test.cjs': [
    'docs/COMMANDS.md',
    'docs/how-to/run-phases-autonomously.md',
    'docs/INVENTORY.md',
    'docs/how-to/develop-a-capability.md',
    'docs/README.md',
    // #6482: the reviewer-lane-docs contract.
    'docs/CONFIGURATION.md',
    'docs/explanation/capability-trust-model.md',
    'docs/how-to/fix-a-refused-reviewer-lane.md',
    'docs/how-to/list-your-reviewer-lane.md',
    'docs/how-to/set-up-cross-ai-review.md',
    'docs/how-to/ship-a-reviewer-lane.md',
    'docs/reference/capability-manifest.md',
    'docs/reference/capability-matrix.md',
    'docs/registries/README.md',
  ],
  // #6566: the same, for the batch 8 contracts (tests/text-contracts.batch8.test.cjs copies these docs).
  'tests/text-contracts.batch8.test.cjs': [
    'docs/COMMANDS.md',
    'docs/CONFIGURATION.md',
    'docs/INVENTORY.md',
    'docs/installer-migrations.md',
    'docs/reference/planning-artifacts.md',
    'docs/ja-JP/ARCHITECTURE.md',
    'docs/ja-JP/INVENTORY.md',
    'docs/ko-KR/ARCHITECTURE.md',
    'docs/ko-KR/INVENTORY.md',
    'docs/pt-BR/ARCHITECTURE.md',
    'docs/pt-BR/CONFIGURATION.md',
    'docs/pt-BR/INVENTORY.md',
    'docs/zh-CN/ARCHITECTURE.md',
    'docs/zh-CN/CONFIGURATION.md',
    'docs/zh-CN/INVENTORY.md',
  ],
  // #6573: the same, for the batch 9 contracts (tests/text-contracts.batch9.test.cjs copies these docs).
  'tests/text-contracts.batch9.test.cjs': [
    'docs/CONFIGURATION.md',
    'docs/CONTEXT-INDEX.json',
    'docs/adr/550-spec-phase-probe-contract.md',
    'docs/ja-JP/reference/state-md.md',
    'docs/ko-KR/reference/state-md.md',
    'docs/pt-BR/reference/state-md.md',
    'docs/reference/plan-md.md',
    'docs/reference/state-md.md',
    'docs/zh-CN/reference/state-md.md',
  ],
  // #6577: the same, for the batch 10 contracts (tests/text-contracts.batch10.test.cjs copies these docs).
  'tests/text-contracts.batch10.test.cjs': [
    'docs/COMMANDS.md',
    'docs/FEATURES.md',
    'docs/contributor-standards.md',
    'docs/ja-JP/COMMANDS.md',
    'docs/ja-JP/FEATURES.md',
    'docs/ko-KR/COMMANDS.md',
    'docs/ko-KR/FEATURES.md',
    'docs/reference/agents.md',
  ],
  // #6654: the same, for the batch 12 contracts (tests/text-contracts.batch12.test.cjs copies these docs).
  'tests/text-contracts.batch12.test.cjs': [
    'docs/COMMANDS.md',
    'docs/INVENTORY-MANIFEST.json',
    'docs/INVENTORY.md',
    'docs/reference/agents.md',
  ],
  'tests/adr-612-bracket-new-project-config.test.cjs': ['docs/CONFIGURATION.md'],
  // Walks docs/adr/ as a directory (builds/reads docs/adr/README.md and
  // fixture ADRs throughout) and separately reads docs/contributor-standards.md.
  'tests/adr-index-gate.test.cjs': ['docs/adr/', 'docs/contributor-standards.md'],

  // Walks docs/features/ as a directory (the fragment corpus) and asserts the
  // committed docs/FEATURES.md equals the generated projection of it (#3840).
  'tests/features-index-gate.test.cjs': ['docs/features/', 'docs/FEATURES.md'],
  // #3683: pins the learnings feature section's agreement with the canonical
  // artifact registry (reads docs/FEATURES.md around the extract-learnings
  // entry).
  'tests/learnings.test.cjs': ['docs/FEATURES.md'],
  // #5706: pins the release map statuses / tag states in docs/CONFIGURATION.md
  // against the milestone-release-map module's exported enums.
  'tests/milestone-release-map.test.cjs': ['docs/CONFIGURATION.md'],
  // #6205: walks the shipped reference, workflow and docs pages for a link to a closed-not-planned upstream tracker.
  'tests/reference-closed-upstream-trackers-6205.test.cjs': ['docs/explanation/', 'docs/guides/', 'docs/how-to/', 'docs/reference/'],
  'tests/smart-discuss-classification.test.cjs': ['docs/COMMANDS.md'],
  'tests/auto-select-attribute.test.cjs': ['docs/reference/plan-md.md'],
  'tests/capability-matrix-sync.test.cjs': ['docs/reference/capability-matrix.md'],
  'tests/capability-registry.test.cjs': [
    'docs/tutorials/build-your-first-capability.md',
    'docs/tutorials/install-your-first-capability.md',
    'docs/reference/capability-manifest.md',
  ],
  // #6981: the code-paths list must match what scripts/ci-test-scope.cjs classifies.
  'tests/ci-code-paths-doc-parity.test.cjs': ['docs/branch-protection.md'],
  'tests/claude-md.test.cjs': ['docs/COMMANDS.md'],
  'tests/claude-orchestration-4747.test.cjs': ['docs/how-to/enable-claude-orchestration-workflow-backend.md'],
  'tests/claude-orchestration.test.cjs': ['docs/explanation/claude-orchestration-capability.md'],
  'tests/command-contract.test.cjs': [
    'docs/INVENTORY.md',
    'docs/ja-JP/INVENTORY.md',
    'docs/ko-KR/INVENTORY.md',
    'docs/zh-CN/INVENTORY.md',
    'docs/pt-BR/INVENTORY.md',
  ],
  // uncoveredFiles(...) scans 'docs' as a generic coverage-scan root
  // (commit-files-pathspec.test.cjs:1618) — cannot be resolved to specific
  // files without re-deriving the scan's own file-discovery logic.
  'tests/commit-files-pathspec.test.cjs': ['*'],
  'tests/compact-content-4139.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/complete-milestone-release-map-routing.test.cjs': ['docs/README.md', 'docs/how-to/tag-a-multi-repo-milestone.md'],
  'tests/config-field-docs.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/config.test.cjs': ['docs/CLI-TOOLS.md', 'docs/CONFIGURATION.md'],
  // #4974: doc/workflow content-parity checks read docs/CONFIGURATION.md's
  // Gate Settings section directly (see tests/gates-confirmation-toggle-config.test.cjs).
  'tests/gates-confirmation-toggle-config.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/context-predicates-query.test.cjs': ['docs/contributor-standards.md'],
  'tests/discuss-mode.test.cjs': ['docs/workflow-discuss-mode.md'],
  // Walks docs/*.md and every docs/<locale>/*.md dir dynamically
  // (docs-parity-live-registry.test.cjs:42, 428) — deliberately generic.
  'tests/docs-parity-live-registry.test.cjs': ['*'],
  // #3839: pins every hook-table Event cell in the five locales' ARCHITECTURE
  // and INVENTORY files against src/runtime-hooks-surface.cts registrations.
  'tests/docs-hooks-table-parity.test.cjs': [
    'docs/ARCHITECTURE.md',
    'docs/INVENTORY.md',
    'docs/ja-JP/ARCHITECTURE.md',
    'docs/ja-JP/INVENTORY.md',
    'docs/zh-CN/ARCHITECTURE.md',
    'docs/zh-CN/INVENTORY.md',
    'docs/ko-KR/ARCHITECTURE.md',
    'docs/ko-KR/INVENTORY.md',
    'docs/pt-BR/ARCHITECTURE.md',
    'docs/pt-BR/INVENTORY.md',
  ],
  'tests/drift-detection.test.cjs': ['docs/CONFIGURATION.md', 'docs/reference/agents.md'],
  'tests/effort-surface-axis.test.cjs': ['docs/reference/host-integration-capability-matrix.md'],
  'tests/execute-phase-active-flags.test.cjs': [
    'docs/reference/host-integration-capability-matrix.md',
  ],
  'tests/execute-phase-wave.test.cjs': ['docs/COMMANDS.md'],
  // #6216: asserts ADR-6216's halt rule and gsd_run-unavailable fallback beside the step texts.
  'tests/executor-sequential-linked-worktree.test.cjs': ['docs/adr/6216-executor-guard-verbs.md'],
  // #3913 (ADR-3889 terminal phase): reads the generated docs/reference/exit-codes.md
  // (content invariants, F1/F3) and docs/README.md (F4, the index link).
  'tests/exit-code-registry.test.cjs': ['docs/reference/exit-codes.md', 'docs/README.md'],
  // Rows 8/9 (negative controls) read real docs/registries/eos.json and
  // docs/adr/0001-dispatch-policy-module.md and assert on their EXACT
  // committed content (an entry's name field, ADR-0001's H1 title) as a
  // sanity check before mutating an overlay fixture — a content edit to
  // either file changes the string this test asserts on.
  'tests/fragment-single-edit-propagation.install.test.cjs': [
    'docs/registries/eos.json',
    'docs/adr/0001-dispatch-policy-module.md',
  ],
  // Seeds a temp fixture copy of these five files (never mutates the real
  // tree) to exercise scripts/gen-state-md-docs.cjs's marked-region splicing
  // against them — #3873 (ADR-3473 §8.8), rows 10-22/27. Read for fixture
  // seeding, so a content edit to any of them (e.g. renaming a landmark
  // heading/string a hostile-input test targets) can change this test's
  // fixture assumptions.
  // #4728: pins the retirement of Gemini CLI prose from every localized
  // how-to/ARCHITECTURE/USER-GUIDE/CONFIGURATION/context-monitor mirror, plus
  // the PRESERVE (Antigravity) and MODEL-AXIS (Gemini 2.5 Pro) negative-space
  // checks in the same locales.
  'tests/gemini-runtime-removed.test.cjs': [
    'docs/ja-JP/how-to/install-on-your-runtime.md',
    'docs/ko-KR/how-to/install-on-your-runtime.md',
    'docs/pt-BR/how-to/install-on-your-runtime.md',
    'docs/zh-CN/how-to/install-on-your-runtime.md',
    'docs/ja-JP/ARCHITECTURE.md',
    'docs/ko-KR/ARCHITECTURE.md',
    'docs/pt-BR/ARCHITECTURE.md',
    'docs/zh-CN/ARCHITECTURE.md',
    'docs/ja-JP/USER-GUIDE.md',
    'docs/ko-KR/USER-GUIDE.md',
    'docs/pt-BR/USER-GUIDE.md',
    'docs/zh-CN/USER-GUIDE.md',
    'docs/ja-JP/CONFIGURATION.md',
    'docs/ko-KR/CONFIGURATION.md',
    'docs/pt-BR/CONFIGURATION.md',
    'docs/zh-CN/CONFIGURATION.md',
    'docs/ja-JP/context-monitor.md',
    'docs/ko-KR/context-monitor.md',
    'docs/pt-BR/context-monitor.md',
    'docs/zh-CN/context-monitor.md',
  ],
  'tests/gen-cli-surface-manifest.test.cjs': ['docs/CLI-SURFACE-MANIFEST.json'],
  'tests/gen-install-manifest.test.cjs': ['docs/INSTALL-MANIFEST.json'],
  'tests/gen-state-md-docs.test.cjs': [
    'docs/reference/state-md.md',
    'docs/ja-JP/reference/state-md.md',
    'docs/zh-CN/reference/state-md.md',
    'docs/ko-KR/reference/state-md.md',
    'docs/pt-BR/reference/state-md.md',
  ],
  'tests/granularity-phase-counts-6708.test.cjs': ['docs/'],
  'tests/gsd-write-guard.test.cjs': ['docs/USER-GUIDE.md'],
  'tests/host-integration-descriptors.test.cjs': [
    'docs/reference/host-integration-capability-matrix.md',
  ],
  'tests/ingest-classifier-output-file-6692.test.cjs': ['docs/'],
  'tests/install.test.cjs': ['docs/reference/agents.md', 'docs/INVENTORY.md', 'docs/INVENTORY-MANIFEST.json'],
  // SOURCE_DIRS includes 'docs' and walks it recursively for every .md file
  // (intel.test.cjs:1223-1228) — a generic tree walk.
  'tests/intel.test.cjs': ['*'],
  'tests/inventory-manifest-sync.test.cjs': ['docs/INVENTORY.md', 'docs/INVENTORY-MANIFEST.json'],
  'tests/kilo-upgrades.test.cjs': ['docs/how-to/connect-gsd-mcp-server.md'],
  'tests/live-config-guard.test.cjs': ['docs/TESTING-SUITES.md'],
  // #3726: pins the `milestone complete` synopsis (English + four localized
  // mirrors), the `--confirm` flag row and the guard-override instructions —
  // `type: Fixed` exempts that PR from the docs-required lint, so this is the
  // only gate on that prose.
  'tests/milestone.test.cjs': [
    'docs/CLI-TOOLS.md',
    'docs/COMMANDS.md',
    'docs/ja-JP/CLI-TOOLS.md',
    'docs/ko-KR/CLI-TOOLS.md',
    'docs/pt-BR/CLI-TOOLS.md',
    'docs/zh-CN/CLI-TOOLS.md',
  ],
  'tests/model-catalog-runtime-defaults.test.cjs': ['docs/CONFIGURATION.md'],
  // Scans every git-tracked file in the whole repo via `git ls-files`
  // (no-pending-3212-markers.test.cjs:37-46), which includes all of docs/ —
  // cannot be resolved to a fixed docs/ path set.
  'tests/no-pending-3212-markers.test.cjs': ['*'],
  'tests/pause-work-improvements.test.cjs': ['docs/zh-CN/references/git-integration.md'],
  'tests/phase6-review-capabilities.test.cjs': [
    'docs/reference/review-verification-capabilities.md',
    'docs/how-to/develop-a-capability.md',
    'docs/README.md',
  ],
  'tests/plan-authoring-verification-gaps.test.cjs': ['docs/reference/plan-md.md'],
  'tests/planner-verify-command-validation.test.cjs': ['docs/how-to/validate-an-automated-command.md'],
  'tests/plan-phase-drift-guard.test.cjs': [
    'docs/CONFIGURATION.md',
    'docs/COMMANDS.md',
    'docs/USER-GUIDE.md',
    'docs/ARCHITECTURE.md',
    'docs/INVENTORY.md',
    'docs/INVENTORY-MANIFEST.json',
  ],
  'tests/plan-phase-stall-detection.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/plan-review-convergence.test.cjs': [
    'docs/COMMANDS.md',
    'docs/CONFIGURATION.md',
    'docs/USER-GUIDE.md',
    'docs/ARCHITECTURE.md',
  ],
  'tests/precondition-element.test.cjs': ['docs/reference/plan-md.md'],
  'tests/product-name-purity.test.cjs': [
    'docs/README.md',
    'docs/zh-CN/README.md',
    'docs/ko-KR/README.md',
    'docs/ja-JP/README.md',
    'docs/pt-BR/README.md',
  ],
  'tests/registry-docs-approved-issue-parity.test.cjs': [
    'docs/registries/README.md',
    'docs/how-to/list-your-reviewer-lane.md',
    'docs/how-to/ship-a-reviewer-lane.md',
    'docs/how-to/take-over-a-capability-or-eos.md',
  ],
  'tests/repo-layout.test.cjs': ['docs/contributing/bootstrap.md'],
  // Reads REQ-LANG-04 and runs every form it offers an author through the
  // matcher that enforces it, so a reword of the requirement alone is exactly
  // the change this guard must run on (#2529). Both paths are named because
  // #3840 made docs/FEATURES.md a generated projection: the requirement's
  // source is the fragment, and an edit there that is not regenerated would
  // otherwise reach this guard through neither path.
  'tests/response-language-coverage.test.cjs': [
    'docs/FEATURES.md',
    'docs/features/response-language-config.md',
  ],
  'tests/plan-checker-task-types.test.cjs': ['docs/reference/plan-md.md'],
  // #5438: pins the Research Gate's wording in the feature page, FEATURES.md, the plan-md reference and
  // ARCHITECTURE.md (with their translations), the unattended convergence how-to's research stop, and
  // INVENTORY.md's workflow-steps row.
  'tests/research-resolution-provenance.test.cjs': [
    'docs/features/research-gate.md',
    'docs/FEATURES.md',
    'docs/reference/plan-md.md',
    'docs/ja-JP/reference/plan-md.md',
    'docs/zh-CN/reference/plan-md.md',
    'docs/ko-KR/reference/plan-md.md',
    'docs/pt-BR/reference/plan-md.md',
    'docs/ja-JP/FEATURES.md',
    'docs/zh-CN/FEATURES.md',
    'docs/ko-KR/FEATURES.md',
    'docs/pt-BR/FEATURES.md',
    'docs/ARCHITECTURE.md',
    'docs/ja-JP/ARCHITECTURE.md',
    'docs/zh-CN/ARCHITECTURE.md',
    'docs/ko-KR/ARCHITECTURE.md',
    'docs/pt-BR/ARCHITECTURE.md',
    'docs/how-to/run-plan-review-convergence-unattended.md',
    'docs/INVENTORY.md',
  ],
  'tests/reversibility-tagging.test.cjs': ['docs/reference/plan-md.md'],
  'tests/reviewer-docs-parity.test.cjs': [
    'docs/COMMANDS.md',
    'docs/ja-JP/COMMANDS.md',
    'docs/ko-KR/COMMANDS.md',
    'docs/pt-BR/COMMANDS.md',
    'docs/zh-CN/COMMANDS.md',
    'docs/FEATURES.md',
    'docs/ja-JP/FEATURES.md',
    'docs/ko-KR/FEATURES.md',
    'docs/pt-BR/FEATURES.md',
    'docs/zh-CN/FEATURES.md',
  ],
  'tests/runtime-converters.test.cjs': ['docs/CONFIGURATION.md'],
  // #7417: the "Search API keys" table and the masked key list are the same set.
  'tests/secrets.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/secure-phase.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/security-dead-exports.regression.test.cjs': ['docs/FEATURES.md'],
  'tests/security.test.cjs': ['docs/INVENTORY-MANIFEST.json'],
  'tests/tracer-bullet.test.cjs': [
    'docs/COMMANDS.md',
    'docs/reference/plan-md.md',
    'docs/how-to/plan-a-phase.md',
    'docs/reference/agents.md',
  ],
  'tests/ui-interaction-capture.test.cjs': ['docs/CONFIGURATION.md'],
  'tests/ui-spec-inventory-provenance.test.cjs': [
    'docs/FEATURES.md',
    'docs/how-to/design-a-ui-phase.md',
    'docs/ja-JP/FEATURES.md',
    'docs/ja-JP/how-to/design-a-ui-phase.md',
    'docs/zh-CN/FEATURES.md',
    'docs/zh-CN/how-to/design-a-ui-phase.md',
    'docs/ko-KR/FEATURES.md',
    'docs/ko-KR/how-to/design-a-ui-phase.md',
    'docs/pt-BR/how-to/design-a-ui-phase.md',
  ],
  'tests/verifier-behavior-unverified.test.cjs': ['docs/reference/planning-artifacts.md'],
  'tests/verify.test.cjs': ['docs/reference/plan-md.md'],
  // #5118 V43: asserts the deleted execute-phase/steps/stale-reverification.md
  // is absent from the generated inventory manifest.
  'tests/verify-lifecycle-writes-e2e.test.cjs': ['docs/INVENTORY-MANIFEST.json'],
  'tests/workflow-fragments.test.cjs': ['docs/reference/workflow-fragments.md'],
  // #7449: converts every exported page and the README index, and resolves every link between them.
  'tests/export-docs-site.test.cjs': ['*'],
};

/**
 * Flat file-list view of DOCS_GUARD_TESTS, kept for consumers (the
 * registration lint and its parity test) that only need "which test files
 * are registered", not their per-file docs path patterns.
 */
const DOCS_GUARD_TEST_FILES = Object.keys(DOCS_GUARD_TESTS);

assertNoSuiteCollision(DOCS_GUARD_TEST_FILES);

module.exports = {
  DOCS_GUARD_TESTS,
  DOCS_GUARD_TEST_FILES,
  RUN_TESTS_SUITES,
  assertNoSuiteCollision,
  normalizeForSuiteCheck,
};
