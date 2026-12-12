---
id: 116
title: TDD Pipeline Mode
group: v1.36.0 Features
---

**Purpose:** Opt-in TDD (red-green-refactor) as a first-class phase execution mode. When enabled, the planner aggressively selects `type: tdd` for eligible tasks and the executor enforces RED/GREEN/REFACTOR gate sequence with fail-fast on unexpected GREEN before RED.

**Requirements:**
- REQ-TDD-01: `workflow.tdd_mode` config key (boolean, default `false`)
- REQ-TDD-02: When enabled, planner applies TDD heuristics from `references/tdd.md` to all eligible tasks (business logic, APIs, validations, algorithms, state machines)
- REQ-TDD-03: Executor enforces gate sequence for `type: tdd` plans — RED commit (`test(...)`) must precede GREEN commit (`feat(...)` or `fix(...)`)
- REQ-TDD-04: Executor fails fast if tests pass unexpectedly during RED phase (feature already exists or test is wrong)
- REQ-TDD-05: End-of-phase collaborative review checkpoint verifies gate compliance across all TDD plans (advisory, non-blocking)
- REQ-TDD-06: Gate violations surfaced in SUMMARY.md under `## TDD Gate Compliance` section
- REQ-TDD-07: When `model_overrides` names a different model for `<executor>:tdd-red` than for `<executor>:tdd-green-refactor`, `execute-phase` runs a `type: tdd` plan as a RED dispatch followed by a GREEN/REFACTOR dispatch, each on its own model; with neither key set, dispatch is unchanged (#4696)

**Configuration:** `workflow.tdd_mode`; optional `model_overrides` keys `<executor>:tdd-red` and `<executor>:tdd-green-refactor`
**Reference files:** `tdd.md`, `checkpoints.md`, `tdd-gate-dispatch.md`

#### Per-gate models

The RED gate is the step that most benefits from careful reasoning about what behavior to assert, and
GREEN and REFACTOR are mechanical by comparison. A model is fixed for the length of one executor
dispatch, so running the gates on different models means two dispatches. When the two gate models
differ, `execute-phase` (`gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md`) dispatches the
executor for the RED gate only, checks that the RED commit exists, then dispatches it again for GREEN
and REFACTOR. The second dispatch writes `SUMMARY.md`. A split plan runs in the orchestrator's own
tree rather than a worktree, because a worktree is removed when its executor returns and GREEN must
start from the RED commit. Effort is not switched per gate; per-gate effort needs an amendment to
ADR-443 first. See [Configuration](../CONFIGURATION.md#tdd-gate-models-executortdd-red-executortdd-green-refactor).

#### RED evidence formats

`check tdd-red-evidence` selects a parser by the captured report format. Node's
built-in runner and Vitest (`tap` and `tap-flat`) share the TAP adapter; Maven
Surefire and Failsafe and pytest (`--junitxml`) share the JUnit XML adapter; `swift test`
(swift-testing), Python `unittest` and `go test` text output have their own adapters. In a pytest
report, an `<error>` that pytest writes for a collection crash or a fixture failing in setup or
teardown (`collection failure`, `failed on setup|teardown with "…"` from pytest 6.0, `test setup|teardown failure` before it) is a load
failure, refused as `fixture_or_load_failure` and never a RED target (#6641). The command name does not
select or bypass validation. Reports from other producers can use these same
formats. Unsupported or malformed reports return `INVALID_RED` with
`evidence.report_errors`; configure a supported reporter before proceeding.

`src/report-parser.cts` owns the adapters and their common result contract:
individual test identities, optional class groups, pass/fail/skip/TODO statuses,
and report validity. A new format needs an adapter and regression evidence;
the RED policy in `src/tdd-red-evidence.cts` stays independent of the format.
No runner-specific TAP summary counters are required.

The gate rejects incomplete plans/documents, bailouts, skipped/TODO/cancelled targets,
and ambiguous names. Qualify repeated TAP names with their suite path, and
repeated JUnit class names with their package, and repeated `unittest` methods
with their `module.Class.method` id, and a `go test` name that fails in two packages
with `import/path.TestName`. A swift-testing target is its display name
or its function name; repeated swift-testing names cannot be qualified and
block GREEN. Evidence counts are individual
tests, excluding suite-closing TAP points; a `unittest` method with failing
subTests or a parameterized swift-testing test counts once. `evidence.matched_test` and the
persisted `failing_test` identify the target failure rather than an unrelated
first failure. Report freshness and whether the assertion tests the intended
behavior still require executor inspection; the parser cannot establish them.

A `go test` package that does not compile or load (`FAIL <pkg> [build failed]` or
`[setup failed]`) asserted nothing, usually because the test names a symbol that does
not exist yet. The whole run is refused as `build_failure`, ahead of the generic
`invalid_record`, even if another package genuinely failed.

Which paths count as test files is one list, `src/tdd-test-files.cts`, shared by the
behavior-adding check and the RED-commit pathspec in `execute-phase.md` (a test pins the
two together): `*.test.*`, `*.spec.*`, `tests/` or `test/` and `__tests__/` directories,
`*_test.go`, `test_*.py`, `*_test.py`, `*_test.exs`, `*_spec.rb` and `*_test.rb`. The gate also
matches a nested twin of each root-anchored entry (`tests/`, `__tests__/`, `test_*.py`), as the
router does (#5181). Letter case is ignored on both sides: the router folds case itself and the
gate passes the list behind git's `:(icase)` pathspec magic, so a RED commit made only of
`Tests/foo.rs` or `Foo.TEST.js` is found (#5766).

The upstream parsers (`tap-parser` and `saxes`) ship as reproducible bundles,
including license notices, so installed runtimes need no `node_modules`.
