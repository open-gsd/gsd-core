# Execute-Phase — TDD Gate (Runtime Enforcement)

> Loaded by `execute-phase` workflow and `gsd-executor` agent when `TDD_MODE=true` for the phase (#4011 — the gate no longer requires MVP mode; MVP may imply TDD, but TDD never requires MVP). Defines the runtime gate that blocks behavior-adding tasks until a failing-test commit exists.

## When this gate fires

- `TDD_MODE` is `true` (resolved from `--tdd` flag → `workflow.tdd_mode` config). MVP mode is NOT required (#4011).
- The current task being executed has `tdd="true"` in its `<task>` frontmatter (set by the planner per Phase 1).
- The task's `<behavior>` block lists at least one expected behavior.

If any of these is false, the gate is inactive — execution proceeds normally.

## What the gate checks

For each task gated by TDD, the executor MUST verify (before running the implementation step):

1. **A failing-test commit exists.** Search git log on the current branch for a commit matching `test({phase}-{plan})` whose subject mentions the same plan as the current task. The commit must touch a test file (see `gsd-core/references/tdd.md` § Create first test file for the patterns).
2. **The test was actually red — INTENTIONALLY (#3770).** Read `gsd-core/references/tdd.md`, "Red-Green-Refactor Cycle", RED step 4, and follow its complete evidence contract before GREEN. That section owns format selection (TAP, including Node/Vitest; JUnit XML, including Surefire/Failsafe and pytest `--junitxml`, where a pytest collection or fixture `<error>` is a load failure, never RED; swift-testing console; or Python `unittest` text), reporter reruns, report freshness, the classifier invocation, and semantic inspection. Require `RED_EVIDENCE_OK` for the actual run and verify the planned target assertion failed for the intended reason. An `INVALID_RED` verdict, unsupported format, or failed semantic assessment trips this gate; self-attestation cannot substitute for machine validation. A `RED:` prefix or `(RED)` tag in the commit message is not evidence.
3. **No implementation commit yet.** No `feat({phase}-{plan})` or `fix({phase}-{plan})` commit may exist for the same plan ID before the failing-test commit.

If any check fails, the gate trips. A non-zero exit from `gsd_run check tdd-red-evidence` (`69` `UNAVAILABLE`: the record could not be read, #5170) is a command failure that has NOT authorized GREEN — the gate trips. For check 2, an `INVALID_RED` classifier verdict or a failed semantic assessment trips the gate (halt reason `invalid_red`) — the executor MUST halt and block the implementation step.

## What "behavior-adding task" means

A task is behavior-adding when:
- Its frontmatter has `tdd="true"` AND
- Its `<behavior>` block names at least one user-visible outcome (not a config-only or doc-only task) AND
- Its `<files>` list includes at least one source file (not exclusively docs/tests/config files such as `*.md`, `*.json`, test files (see `gsd-core/references/tdd.md` § Create first test file), `*.yml`, `*.yaml`, `*.toml`, `*.ini`, `.env*`)

Pure documentation, configuration, or test-only tasks are skipped by this gate even when both modes are active.

## What happens when the gate trips

The executor MUST:

1. Halt before running the task's implementation step.
2. Emit a structured halt report:

   ```
### TDD GATE TRIPPED — Plan {plan_id}, Task {task_id}

   Reason: {missing_red_commit | red_commit_not_failing | impl_before_test | invalid_red}

   Behavior expected to be tested:
   - {first behavior bullet}

   Required next step:
   1. Write a failing test for the behavior above.
   2. Commit it as: test({phase}-{plan}): {short description}
   3. Re-run /gsd:execute-phase
   ```

3. Exit the current execution wave cleanly. Do NOT roll back any prior commits in the same wave.
4. Update `STATE.md` with `last_gate_trip: {plan_id}/{task_id}` so the user can resume after writing the test.

## Escalation: end-of-phase TDD review under TDD

The existing end-of-phase TDD review (in `workflows/execute-phase.md`'s `tdd_review_checkpoint` step) is normally **advisory** — it surfaces gate violations but does not block phase completion.

Under TDD mode, escalate this to **blocking**:
- If any TDD plan is missing a RED or GREEN commit, the executor MUST refuse to mark the phase complete. A squash merge drops those commits, so the gate also reads the `## TDD Audit` table from commit messages. `workflows/ship.md` writes that table into the PR body, so a squash commit carries it only when its message is the PR description. A plan with a `test(<plan>):` entry and a `feat(<plan>):` or `fix(<plan>):` entry there passes. The implementation entry can also name a plan that depends on it. A live `feat` or `fix` commit that descends from the commit with a recorded `test` entry also passes the plan. When git does not track the plan files (`commit_docs` false), only a record not older than those files counts, and none counts when the file system gives no file creation time. A newer record of another workstream with the same plan id also counts then. In a `planning.sub_repos` workspace, a sub-repo counts a record not older than the commit that added the plan files to another repo. An implementation entry counts only in the test entry's row or a later one. The table keeps no ancestry, so `/gsd:ship` lists a commit above the test rows of each plan it can supply when it descends from no test commit of that plan. When git tracks the plan files, only commits in their history are read. With no such record the plan fails, whatever its SUMMARY lists. The squash merge of `/gsd:complete-milestone` writes no such record.
- The user is shown the same review table, but the verdict line reads:
  > "Phase blocked: {N} TDD plan(s) violate the RED→GREEN gate sequence under TDD. Resolve and re-run /gsd:execute-phase, or record an acceptance with `/gsd:execute-phase {phase} --force-mvp-gate "<reason>"` to proceed anyway."

The `--force-mvp-gate "<reason>"` flag is implemented: it records one attributed, durable deviation acceptance per violating plan in `<phase-dir>/TDD-DEVIATIONS.md` frontmatter `deviations:` (fields `plan`, `violation`, `reason`, `accepted_by`, `accepted_at` — the `overrides:` shape of `gsd-core/references/verification-overrides.md`), then re-runs the review. The gate honors only attributed acceptances (non-empty `reason` and `accepted_by`), annotates each released FAIL row `deviationAccepted`, and reports an unreadable record as the `unreadable` verdict (never a pass); execute-phase under TDD mode STOPS on that verdict instead of proceeding — there is no unrecorded bypass.

## What this gate does NOT do

- It does not enforce REFACTOR commits. REFACTOR remains optional (per `gsd-core/references/tdd.md`).
- It does not check test quality (the test could be trivially weak). That's the planner's job. It DOES check that the RED failure was intentional — the target test failing an assertion (#3770).
- It does not start implementation by running tests. During RED, the executor runs the planned test and captures its result, rerunning the planned target with a supported reporter when the first report is unsupported (`tdd.md` RED step 4); before GREEN, this gate inspects that persisted evidence, git history, and test assertion. The implementation step starts only after the RED gate passes.
- It does not gate config-only or doc-only tasks (see "behavior-adding task" definition).

## Compatibility with existing TDD discipline

This gate is additive to `gsd-core/references/tdd.md`. Tasks not under TDD mode continue to use the existing advisory TDD discipline (RED/GREEN/REFACTOR commits with end-of-phase review checkpoint). Only the runtime gate and the blocking escalation are new.
