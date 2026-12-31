<!-- gsd:loop-host
step: execute
points: execute:pre, execute:wave:pre, execute:wave:post, execute:post
agent-roles: executor, verifier, code-reviewer
produces: SUMMARY.md
consumes: PLAN.md
-->
<purpose>
Execute all plans in a phase using wave-based parallel execution. Orchestrator stays lean — delegates plan execution to subagents.
</purpose>

<core_principle>
Orchestrator coordinates, not executes. Each subagent loads the full execute-plan context. Orchestrator: discover plans → analyze deps → group waves → spawn agents → handle checkpoints → collect results.
</core_principle>

<!-- #2508 runtime-aware-dispatch -->

> **Runtime-aware dispatch (#2508 Phase 4).** Before dispatching a role on a built-in-only runtime (kimi-code), resolve it via `gsd_run query resolve-dispatch-type --requested <role> --raw --run {run}`. Named-dispatch runtimes get the role back unchanged. The persona rides `${AGENT_SKILLS_<ROLE>}` regardless. See @~/.claude/gsd-core/references/runtime-aware-dispatch.md.

<runtime_compatibility>
**Subagent spawning is runtime-specific:**
- **Claude Code:** Uses `Agent(subagent_type="gsd-executor", ...)` — backgrounded by default; verify completion
- **Copilot:** Subagent spawning does not reliably return completion signals. **Default to
  sequential inline execution**: read and follow execute-plan.md directly for each plan
  instead of spawning parallel agents. Only attempt parallel spawning if the user
  explicitly requests it — and in that case, rely on the spot-check fallback in step 3
  to detect completion.
- **Codex:** native subagent sessions can end abnormally (`turn_aborted`) after the plan
  work is already committed. Completion is decided by the step-4 artifact reconciliation
  (SUMMARY not `blocked` + matching recent commits), not by the session's terminal state (#4217).
- **Other runtimes:** If `Agent`/`agent` tool is genuinely unavailable (e.g. a backgrounded
  Claude Code agent per #853, or a non-Claude runtime), use sequential inline execution as
  the fallback for executor parallelization only. If `Agent` IS available (top-level Claude
  Code), you MUST spawn gsd-executor agents — inline execution is not authorized. Check for
  actual tool availability, not runtime name.

**Fallback rule:** If a spawned agent completes its work (commits visible, SUMMARY.md exists, not `status: blocked`) but
the orchestrator never receives the completion signal, treat it as successful based on spot-checks
and continue to the next wave/plan. Never block indefinitely waiting for a signal — always verify
via filesystem and git state.
</runtime_compatibility>

<required_reading>
Read STATE.md before any operation to load project context.
@~/.claude/gsd-core/references/run-context.md
@~/.claude/gsd-core/references/agent-contracts.md
@~/.claude/gsd-core/references/context-budget.md
@~/.claude/gsd-core/references/gates.md
</required_reading>

<available_agent_types>
These are the valid GSD subagent types registered in .claude/agents/ (or equivalent for your runtime).
Always use the exact name from this list — do not fall back to 'general-purpose' or other built-in types:

- gsd-executor — Executes plan tasks, commits, creates SUMMARY.md
- gsd-verifier — Verifies phase completion, checks quality gates
- gsd-planner — Creates detailed plans from phase scope
- gsd-phase-researcher — Researches technical approaches for a phase
- gsd-plan-checker — Reviews plan quality before execution
- gsd-debugger — Diagnoses and fixes issues
- gsd-codebase-mapper — Maps project structure and dependencies
- gsd-integration-checker — Checks cross-phase integration
- gsd-nyquist-auditor — Validates verification coverage
- gsd-ui-researcher — Researches UI/UX approaches
- gsd-ui-checker — Reviews UI implementation quality
- gsd-ui-auditor — Audits UI against design requirements
</available_agent_types>

<process>

**Compact Content Gate.** Read and follow `gsd-core/references/compact-content-gate.md` now — it states the `workflow.compact_content` check and the resolution rule this spine defers to. When it directs a Read, read `gsd-core/workflows/execute-phase/detail/elaboration.md` in full before continuing past this point; its content elaborates on two steps below (check_interactive_mode, cross_ai_delegation).

<step name="parse_args" priority="first">
The command passes the typed text in its `<arguments>` block. Do not parse it here: `run start` reads and checks it. The `values` of its answer hold the result.

- `phase` is the phase.
- `wave` limits this call to one wave. When it is `null`, execute all incomplete waves of the phase.
- `gaps_only`, `interactive` and `tdd` are the flags of the same names.
- `cross_ai` forces all plans through cross-AI execution. `no_cross_ai` disables it for this run, also against config and frontmatter.
- `force_mvp_gate` is the reason that the user gave (see `execute-phase/steps/verify-phase-goal.md`).
- `auto` and `no_transition` belong to this start only.

An unknown flag stops the start with the usage line. `--mvp` is not a flag of this workflow.
</step>

<step name="initialize" priority="first">
Start the run as `run-context.md` says, with the workflow name `execute-phase`:

```text
gsd_run run start execute-phase --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

Then load all context in one call:

```bash
gsd_run query init.execute-phase @run:phase --run {run}
```

If the output starts with `@file:`, read that file.

Load the executor skills. Write the printed text as `${AGENT_SKILLS}` in each executor prompt:

```bash
gsd_run query agent-skills gsd-executor --run {run}
```

Parse from the init JSON: `executor_model`, `verifier_model`, `commit_docs`, `parallelization`, `branching_strategy`.
Parse also: `branch_name` as `BRANCH_NAME`, `phase_dir` as `PHASE_DIR`, `phase_number` as `PHASE_NUMBER`.
Parse also: `phase_found`, `padded_phase`, `phase_name`, `phase_slug`, `plans`, `incomplete_plans`.
Parse also: `plan_count`, `incomplete_count`, `state_exists`, `roadmap_exists`, `phase_req_ids` as `PHASE_REQ_IDS`.
Parse also: `response_language`, `requirements_path`, `section_manifest`, `threat_id_duplicate_count`.
Parse also: `advisor_notice` (print verbatim if set).
 The same answer holds these values:

- `runtime` is `RUNTIME`, and `use_worktrees` is `USE_WORKTREES`.
- `stall_detect_interval_minutes` is `EXECUTOR_STALL_INTERVAL_MINUTES`.
- `stall_threshold_minutes` is `EXECUTOR_STALL_THRESHOLD_MINUTES`.
- `submodule_paths` is `SUBMODULE_PATHS`, the submodule paths of `.gitmodules`.
- `context_window` is `CONTEXT_WINDOW`. It is 200000 when the config does not set it.
- `tdd_mode` is `TDD_MODE`. It is true also when this run has `--tdd`.
- `execute_post_hooks` holds the active hooks of `execute:post`. A `contribution` hook with `into: code-reviewer` (#4790) is not dispatched from this list. The review workflows read it and hand it to `gsd-code-reviewer` one time for each prompt.
- `blocking_anti_pattern_files` holds the files of the next check.

Shell variables do not survive between blocks: write these values into each block that reads them.

**Threat-ID gate (#4683):** if `threat_id_duplicate_count` is non-zero, read and execute `execute-phase/steps/threat-id-gate.md` BEFORE any dispatch — it is a hard stop (the full duplicate list is in `threat_id_duplicates`).

`section_manifest` (#2932) gates the three `steps/*.md` reads below. Read a step file only when its `id` is in `section_manifest.included` (equivalently, its path is in `section_manifest.read`). Skip it — without reading — when its `id` is in `section_manifest.excluded`. When `section_manifest` is `null` (degraded: manifest artifact missing/unreadable), read all three unconditionally — the safe superset.

**Model resolution:** If `executor_model` is `"inherit"` or empty, omit the `model=` parameter from all `Agent()` calls so they inherit the orchestrator model. Do NOT pass `model="inherit"`. Otherwise pass `executor_model` as `model=` exactly as resolved, normally an alias such as `"sonnet"`. Never rewrite it into a full model ID.

@~/.claude/gsd-core/references/execute-phase-response-language.md

The run record holds the wave failures and the merge head of each wave (#4915). A new run starts empty.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop. `derived.workstream_args` of the start answer holds that value.

```bash
RUNTIME='{runtime}'
USE_WORKTREES='{use_worktrees}'
SUBMODULE_PATHS='{submodule_paths}'   # one path on each line
# Resolve ISOLATION + apply its guards: read and execute the "Resolve ISOLATION"
# section of execute-phase/steps/executor-isolation-dispatch.md. It sets
# ISOLATION (harness-worktree|orchestrator-worktree|none), forces none when
# USE_WORKTREES=false, fails closed when a host has no primitive, sweeps orphans,
# and applies the #683 fork-base auto-degrade.
```

`ISOLATION` — not `RUNTIME` — is the ONLY fan-out branch point; **never add a `RUNTIME = "codex"` test here.** Set `ISOLATION` to the value the isolation gate resolved. Per-host dispatch detail lives in `execute-phase/steps/executor-isolation-dispatch.md` (read from step 3).

If the project uses git submodules, worktree isolation is unsafe **only when a plan touches a submodule path**. The `execute_waves` step decides this for each plan (see "Per-plan worktree decision" there), because plans in one wave can touch different files.

With `USE_WORKTREES=false`, executors run sequentially on the main working tree and the per-plan decision below has no effect.

`USE_WORKTREES` and `ISOLATION` are also reset for the run when `worktree base-check` detects the orchestrator HEAD has diverged from the worktree fork base (#683) — read and follow `execute-phase/steps/worktree-base-check.md` for the degrade semantics and the `worktree.baseRef:"head"` escape hatch (#3659).

`CONTEXT_WINDOW` sets how much the prompts carry.

When `CONTEXT_WINDOW >= 500000` (1M-class models), subagent prompts include richer context:
- Executor agents receive prior wave SUMMARY.md files and the phase CONTEXT.md/RESEARCH.md
- Verifier agents receive all PLAN.md, SUMMARY.md, CONTEXT.md files plus REQUIREMENTS.md
- This enables cross-phase awareness and history-aware verification

When `CONTEXT_WINDOW < 200000` (sub-200K models), subagent prompts are thinned to reduce static overhead:
- Executor agents omit extended deviation rule examples and checkpoint examples from inline prompt — load on-demand via @~/.claude/gsd-core/references/executor-examples.md
- Planner agents omit extended anti-pattern lists and specificity examples from inline prompt — load on-demand via @~/.claude/gsd-core/references/planner-antipatterns.md
- Core rules and decision logic remain inline; only verbose examples and edge-case lists are extracted
- This reduces executor static overhead by ~40% while preserving behavioral correctness

**If `phase_found` is false:** Error — phase directory not found.
**If `plan_count` is 0:** Error — no plans found in phase.
**If `state_exists` is false but `.planning/` exists:** Offer reconstruct or continue.

When `parallelization` is false, plans within a wave execute sequentially.

**Runtime detection for Copilot:**
Detect Copilot by the `@gsd-executor` agent pattern or absence of the `Agent()` subagent API.
Under Copilot, force sequential inline execution regardless of the `parallelization` setting
(see `<runtime_compatibility>`): set `COPILOT_SEQUENTIAL=true` and skip
`execute_waves` for `check_interactive_mode`'s inline path per plan, then `execute-phase/steps/inline-run-end.md`.

A start without `--auto` leaves no auto chain: the init call clears `workflow._auto_chain_active` from an interrupted `--auto` chain (#4772). It does not change `workflow.auto_advance`, the persistent setting of the user.

Resolve `MVP_MODE` one time. The order is the ROADMAP `**Mode:** mvp` line, then `workflow.mvp_mode`, then false:

```bash
MVP_MODE=$(gsd_run query phase.mvp-mode @run:phase --pick active --run {run}) || exit
```

Render the hooks of `execute:post` and the TDD verdict. These two calls read the workstream from the typed text:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
EXECUTE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || exit
```

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
TDD_MODE=$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --active-cap tdd) || exit
```

`--tdd` of this run is not in these two answers. `TDD_MODE` is true also when `tdd_mode` of the init JSON is true. With `--tdd`, use `execute_post_hooks` of the init JSON as the hooks of `execute:post`.

<step name="safe_resume_gate">
Before you trust `STATE.md` or dispatch an executor, run this gate for each incomplete plan:

```bash
gsd_run check safe-resume --run {run} --plan {plan_id}
```

The answer has `block`, `reason`, `message` and `commits`. The gate blocks when production commits exist and `SUMMARY.md is missing`, because a new executor would do the work again. A matching `.planning/async-jobs/*.json` manifest is a legal `external_job_waiting` deferral. Reconcile it per `docs/reference/planning-artifacts.md` and never re-dispatch that plan.

If `block` is true, show `message`, which holds the recovery options, and stop. If the call fails, stop.
</step>

**TDD gate.** Task-scoped enforcement runs inside plan execution (immediately before each implementation step), where the task's values are known. Set `TASK_FILE`, `PLAN_ID` and `TASK_ID` there (task file path, plan number, task id). #4011: the gate keys on `TDD_MODE` ALONE, never on `MVP_MODE`. Keep the same predicate and RED-commit contract:
```bash
: "${GSD_WS?}"
if [ "$TDD_MODE" = "true" ]; then
  IS_BEHAVIOR_ADDING=$(gsd_run query task.is-behavior-adding "$TASK_FILE" --pick is_behavior_adding) || exit
  if [ "$IS_BEHAVIOR_ADDING" = "true" ]; then
    # #5164: the same resolver, scope and milestone bound as safe_resume_gate — anchored,
    # zero-pad tolerant (#4003, #4619, #4748), this branch only. A padded literal grep
    # hard-halted on a correct unpadded RED commit.
    # #4379: this pathspec IS the gate's definition of "a test file". Bare globs match at
    # every depth; `tests/`, `__tests__/`, `test_*.py` are root-anchored in git, so each
    # has a nested twin (#5181). Not widened to ordinary source. Trade-offs, the Rust gap:
    # references/tdd.md § Create first test file.

    RED_COMMIT=$(gsd_run check evaluation-scope --plan "${PHASE_NUMBER}-${PLAN_ID}" --commits-only --milestone-bound --max-commits 1 --raw ${GSD_WS:+--ws=${GSD_WS##* }} --pathspec ":(icase)*.test.*" --pathspec ":(icase)*.spec.*" --pathspec ":(icase)tests/" --pathspec ":(icase)*/tests/*" --pathspec ":(icase)__tests__/" --pathspec ":(icase)*/__tests__/*" --pathspec ":(icase)*_test.go" --pathspec ":(icase)test_*.py" --pathspec ":(glob,icase)**/test_*.py" --pathspec ":(icase)*_test.py" --pathspec ":(icase)*_test.exs" --pathspec ":(icase)*_spec.rb" --pathspec ":(icase)*_test.rb") && RED_SCOPE_RC=0 || RED_SCOPE_RC=$?
    # Exit 69 (UNAVAILABLE) = the scope could not be resolved: that is not "missing RED commit" (#5170).
    if [ "$RED_SCOPE_RC" -ne 0 ]; then echo "TDD GATE UNAVAILABLE: could not resolve the plan's commits for ${PLAN_ID}/${TASK_ID} (evaluation-scope exit ${RED_SCOPE_RC})"; exit 1; fi
    RED_COMMIT=$(printf '%s' "$RED_COMMIT" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const c=JSON.parse(s).commits;process.stdout.write(c.length?c[0].sha.slice(0,10)+' '+c[0].subject:'')}catch{}})")
    if [ -z "$RED_COMMIT" ]; then
      echo "TDD GATE TRIPPED: missing RED commit for ${PLAN_ID}/${TASK_ID}"
      gsd_run query state.update last_gate_trip "${PLAN_ID}/${TASK_ID}" ${GSD_WS:+--ws=${GSD_WS##* }}; exit 1
    fi
  fi
fi
```
Pure doc-only / config-only / test-only tasks return `is_behavior_adding=false` and are exempt. When the gate trips, Read `~/.claude/gsd-core/references/execute-mvp-tdd.md` for the exact halt report format.
</step>

<step name="check_blocking_antipatterns" priority="first">
**MANDATORY — Check for blocking anti-patterns before any other work.**

`blocking_anti_pattern_files` of the init JSON lists the `.continue-here.md` files of the phase directory that have a `blocking` row.

If the list names a `.continue-here.md`, parse its "Critical Anti-Patterns" table for rows with `severity` = `blocking`.

**If one or more `blocking` anti-patterns are found:**

This step cannot be skipped. Before proceeding to `check_interactive_mode` or any other step, the agent must demonstrate understanding of each blocking anti-pattern by answering all three questions for each one:

1. **What is this anti-pattern?** — Describe it in your own words, not by quoting the handoff.
2. **How did it manifest?** — Explain the specific failure that caused it to be recorded.
3. **What structural mechanism (not acknowledgment) prevents it?** — Name the concrete step, checklist item, or enforcement mechanism that stops recurrence.

Write these answers inline before continuing. If a blocking anti-pattern cannot be answered from the context in `.continue-here.md`, stop and ask the user for clarification.

**If no `.continue-here.md` exists, or no `blocking` rows are found:** Proceed directly to `check_interactive_mode`.
</step>

<step name="check_interactive_mode">
When `values.interactive` is true, switch to interactive execution mode: plans run sequentially **inline** (no subagent spawning, ignoring wave grouping), reading `execute-plan.md` directly rather than dispatching `gsd-executor`. **Once per plan** (not per task), present a 4-option menu (execute / review-first / skip / stop) before starting that plan's tasks. Once executing, tasks run one at a time with a brief pause after each. The agent stops mid-plan only if the user types something, without re-showing the menu. After the last plan, or on a stop, read `execute-phase/steps/inline-run-end.md`. Full flow (presentation format, review-first sub-branch): `gsd-core/workflows/execute-phase/detail/elaboration.md` § 1.

**Skip to handle_branching step** (interactive plans execute inline after grouping).
</step>

<step name="handle_branching">
Check `branching_strategy` from init:

**"none":** Read and execute `execute-phase/steps/protected-branch.md`.

**"phase" or "milestone":** Use pre-computed `branch_name` from init.

Fork the new phase branch off `origin/HEAD` (the project's default branch), not the current HEAD — otherwise consecutive phases compound and stay unpushed (#2916). If `$BRANCH_NAME` already exists locally, reuse it as-is.

```bash
: "${GSD_WS?}"
DEFAULT_BRANCH=$(gsd_run query git.base-branch ${GSD_WS:+--ws=${GSD_WS##* }}) || exit

if git show-ref --verify --quiet "refs/heads/$BRANCH_NAME"; then
  git switch "$BRANCH_NAME" || { echo "ERROR: Could not switch to existing branch '$BRANCH_NAME'." >&2; exit 1; }
else
  if ! git fetch --quiet origin "$DEFAULT_BRANCH"; then  # #2916
    git show-ref --verify --quiet "refs/remotes/origin/$DEFAULT_BRANCH" \
      || { echo "ERROR: fetch origin/$DEFAULT_BRANCH failed and no local copy exists. Refusing to create '$BRANCH_NAME' off current HEAD (#2916)." >&2; exit 1; }
    echo "WARNING: fetch origin/$DEFAULT_BRANCH failed; using local copy as base." >&2
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "WARNING: Uncommitted changes will be carried onto '$BRANCH_NAME' (branched off origin/$DEFAULT_BRANCH, not previous HEAD)."
  else
    git switch --quiet "$DEFAULT_BRANCH" 2>/dev/null && git merge --ff-only --quiet "origin/$DEFAULT_BRANCH" 2>/dev/null || true
  fi
  # Pinned base (#2916); --no-track (#2498). #2639: warn if local ahead of origin.
  AHEAD=$(git rev-list --count "origin/$DEFAULT_BRANCH..$DEFAULT_BRANCH" 2>/dev/null || echo 0)
  [ "$AHEAD" != "0" ] && [ -n "$AHEAD" ] && echo "WARNING: $DEFAULT_BRANCH is $AHEAD ahead of origin — '$BRANCH_NAME' won't include those commits (#2639)." >&2
  git checkout -b "$BRANCH_NAME" "origin/$DEFAULT_BRANCH" --no-track \
    || { echo "ERROR: Could not create '$BRANCH_NAME' from origin/$DEFAULT_BRANCH (#2916)." >&2; exit 1; }
fi
```

All subsequent commits go to this branch. User handles merging.
</step>

<step name="validate_phase">
From init JSON: `phase_dir`, `plan_count`, `incomplete_count`.

Report: "Found {plan_count} plans in {phase_dir} ({incomplete_count} incomplete)"
</step>

<step name="discover_and_group_plans">
Load plan inventory with wave grouping in one call:

```bash
gsd_run query phase-plan-index @run:phase --run {run}
```

Parse JSON for: `phase`, `plans[]`, `waves`, `incomplete`, `runnable`, `ready_plans`, `has_checkpoints` — full per-plan fields and the #4628 readiness rules: read and follow `execute-phase/steps/ready-wave-gate.md`.

`WAVE_FILTER` is `values.wave` and `GAPS_ONLY` is `values.gaps_only` of the start answer.

**Filtering:** Skip plans where `has_summary: true`. Additionally skip any plan whose `blocked_by` array is non-empty (#2830) — it depends, directly or transitively, on a plan that halted at a designed stop rather than completing — and report it by name: "Skipping {plan.id}: blocked by halted {blocked_by.join(', ')}". Never silently drop a blocked plan from the report; it must appear by name with its reason, not merely vanish from the executable list. Additionally skip any incomplete plan with `ready: false` (#4628 — see `execute-phase/steps/ready-wave-gate.md`; never dispatch a not-ready plan). If `--gaps-only`: also skip plans whose `gap_closure` is not `true` — but first confirm every plan object carries a `gap_closure` key. If any lacks it, the index cannot answer the filter (an older gsd-tools): STOP and report "--gaps-only cannot read gap_closure from phase-plan-index — refusing to report an empty selection" rather than filtering. A key the index never emitted must not surface as "No matching incomplete plans" (#4924). If `WAVE_FILTER` is set: also skip plans whose `wave` does not equal `WAVE_FILTER`.

**Wave safety check:** If `WAVE_FILTER` is set and there are still incomplete plans in any lower wave that match the current execution mode, STOP and tell the user to finish earlier waves first. Do not let Wave 2+ execute while prerequisite earlier-wave plans remain incomplete.

**If all filtered — do NOT exit unconditionally (#2868).** "No plan work left" and "phase fully
done" are different conditions: a run can be interrupted between the final wave's SUMMARY and
`verify_phase_goal` (most commonly by a checkpoint plan that is retired but still writes a SUMMARY),
leaving a phase that looks complete from every index yet never produced `*-VERIFICATION.md`. A
third condition looks identical to the first two by plan_count alone but is neither: some filtered
plans were filtered because they are **blocked** (non-empty `blocked_by`, #2830), not because they
are done. Blocked-and-incomplete must never be reported as finished.

```bash
# #6096: code computes the branch, never prose. --filter-active: a filter (--gaps-only, --wave). The blocked and
# not-ready skips come from the plan index; PHASE_MARKED is the roadmap checkbox (#3684, #3685). Non-zero = error.
: "${GSD_WS?}"
ANALYZE=$(gsd_run query roadmap.analyze ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [[ "$ANALYZE" == @file:* ]]; then ANALYZE=$(cat "${ANALYZE#@file:}"); fi
PHASE_MARKED=$(echo "$ANALYZE"|jq -r --arg p "$PHASE_NUMBER" 'def n:sub("^0+(?=[0-9])";"");.phases[]|select(((.number//.phase_number|tostring|n))==($p|n))|.roadmap_complete'|head -1)
PLAN_INDEX=$(gsd_run query phase-plan-index "${PHASE_NUMBER}" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
ALL_SUMMARIZED=$(gsd_run query verification all-summarized "${PHASE_DIR}" ${GAPS_ONLY:+--filter-active} ${WAVE_FILTER:+--filter-active} --plan-index "$PLAN_INDEX" --phase-marked "${PHASE_MARKED:-false}" ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "verification all-summarized failed — see the error above" >&2; exit 1; }
DECISION=$(echo "$ALL_SUMMARIZED"|jq -r .decision)
VERIFY_STATUS=$(echo "$ALL_SUMMARIZED"|jq -r '.status // empty')
```

Branch on `$DECISION` — it already applies the order (filter, blocked, not-ready, then the owner's route):

- **`exit-filtered`** (`--gaps-only`, or `WAVE_FILTER` set): report "No matching incomplete plans" → exit,
  unchanged. A filtered run finding nothing left in ITS slice says nothing about whether the phase as a
  whole is done, and must never jump to verification.
- **`exit-blocked`** (a filtered plan was skipped because of a non-empty `blocked_by`): the phase is NOT
  finished — it is **stuck on a halt**. Report:
  `"Phase stuck: {blocked plan ids} blocked by halted {their blocked_by ids} — resolve the halt, do not resume verification."`
  → exit. This is not a completion state.
- **`exit-not-ready`** (a filtered plan was skipped because `ready: false`, #4628): the phase is
  WAITING on incomplete predecessors, not finished — report it by name and exit (`execute-phase/steps/ready-wave-gate.md`).
- **`resume-at-gates`** — the owner routes to execute-phase when the verify step never ran
  (`VERIFY_STATUS == missing`, #2868) and when covered source changed after the verifier ran (#4682), on both
  sides of `PHASE_MARKED`. Report `$VERIFY_STATUS` with:
  `"All {plan_count} plans are summarized but no VERIFICATION.md exists — resuming at the phase gates (#2868)."`
  (or, for a stale report, "…verification is stale — resuming at the phase gates to re-run the verifier (#4682).")
     SKIP `cross_ai_delegation`, `execute_waves` and `checkpoint_handling` — there is no wave work
     to do — and continue directly at `aggregate_results`, NOT `code_review_gate`. `aggregate_results`
     reads exclusively from on-disk `${PHASE_DIR}` artifacts (`*-SUMMARY.md`) and independent
     `gsd_run` calls — nothing it reads is produced only by `execute_waves` or `checkpoint_handling` —
     so it tolerates having executed no plans in this run; the `SECURITY_FILE` / secure-phase
     threats-open gate is the shared verification step's first step, and it reads on-disk artifacts
     only too. From there the run proceeds exactly as a normal one: `aggregate_results` →
     `verify_phase_goal` (the shared verification step: `verify_post_security_gate` →
     `code_review_gate` → `close_parent_artifacts` → `regression_gate` → verifier) →
     `update_roadmap`. Never skip `aggregate_results`, `code_review_gate` or `regression_gate` on
     this path — the manual workaround this replaces skipped all three, and that gap is the reason
     this route exists rather than telling users to spawn the verifier by hand.
- **`update-roadmap`** — the report is fresh and `passed`, but the phase is not marked complete: the run died
  between `verify_phase_goal` and `update_roadmap` (#3684). Verification EXISTS — do not redo it or the gates
  already run. Report `"Phase {X} is verified but never marked complete — resuming at update_roadmap (#3684)."`
  and continue directly at `update_roadmap`; the tail steps then run in their normal order. This is the ONLY
  arm that reaches `update_roadmap`.
- **`exit-unchanged`** — verified and marked complete: genuinely finished. Report "No matching incomplete
  plans" → exit, unchanged.
- **`present-route`** (`gaps_found`, `human_needed`, `unparseable`, `phase_dir_not_found`): present the
  owner's `next_action` and `next_command` (`echo "$ALL_SUMMARIZED"|jq -r .next_action` / `.next_command`) →
  exit. Never `update_roadmap`.

Report:
```
## Execution Plan

**Phase {X}: {Name}** — {total_plans} matching plans across {wave_count} wave(s)

{If WAVE_FILTER is set: `Wave filter active: executing only Wave {WAVE_FILTER}`.}

| Wave | Plans | What it builds |
|------|-------|----------------|
| 1 | 01-01, 01-02 | {from plan objectives, 3-8 words} |
| 2 | 01-03 | ... |
```

**execute:pre (#5848):** read and execute `execute-phase/steps/pre-execute-gate-hooks.md`. A gate block HALTS here.

**Update STATE.md for phase start — only now that at least one plan will be dispatched (#5843).** A run that dispatches nothing must leave STATE.md Current Position, Status and Last activity unchanged.
```bash
gsd_run query state.begin-phase --phase @run:phase --run {run}
```
The verb finds the phase name and the plan count, and it fails when the phase is not found. It records the active phase and plan counts in STATE.md.
</step>

<step name="cross_ai_delegation">
**Optional step 2.5 — Delegate plans to an external AI runtime.** Activates when `--cross-ai` forces all incomplete plans, `--no-cross-ai` disables it entirely, or (default) a plan's `cross_ai: true` frontmatter agrees with the `workflow.cross_ai_execution` config. **Only `ready` plans are eligible (#4628) — a not-ready plan is never delegated over incomplete predecessors.** If no plan is marked, skip to execute_waves; if marked but `workflow.cross_ai_command` is unset, error and tell the user to set it.

For each marked plan: build a self-contained prompt from its `<objective>`/`<tasks>` and PROJECT.md. Warn on a dirty working tree. Run the command **in `gsd_exec run-with-timeout <cross_ai_timeout> -- <cmd>` (`workflow.cross_ai_timeout`, default 300s), never unbounded**. Pipe the prompt to **stdin, never shell-interpolated, to prevent injection**. On success (exit 0): validate the captured SUMMARY output is non-empty and structurally valid before writing it as the plan's SUMMARY.md, update STATE/ROADMAP, mark handled. On failure (non-zero exit or invalid summary): show the error. Warn about partial edits. Offer **retry** / **skip** (falls back to the normal executor) / **abort** (inline run: then read `execute-phase/steps/inline-run-end.md`). Successfully handled plans are removed from execute_waves' list. Skipped-to-fallback plans remain in it.

Exact bash and per-branch wording: `gsd-core/workflows/execute-phase/detail/elaboration.md` § 2.
</step>

<step name="execute_waves">
Execute each selected wave in sequence. Within a wave: parallel if `PARALLELIZATION=true`, sequential if `false`.

**Orchestrator cwd-drift guard (FIRST ACTION at execute_waves entry — #48):**

A prior `Agent(isolation="worktree")` dispatch can silently leave the orchestrator's
cwd inside an agent worktree (or a subdirectory of one). Every subsequent
orchestrator-side git call would then target the wrong tree — this is how a wrong-base
merge nearly shipped ~1000 files. Resolve the *worktree root* (so a subdirectory cwd
cannot skew the check) and refuse if it is an agent worktree. The discriminator is the
per-agent branch namespace, NOT the path. That namespace is `agent-`/`worktree-agent-`/`worktree-wf_`. The
orchestrator may itself be legitimately invoked from a feature worktree under
`.claude/worktrees/`, so a path-substring refusal would break legitimate runs. Do NOT
pin to `git worktree list`'s first entry — that is the main worktree, the wrong target
when the orchestrator legitimately runs from a feature worktree.

```bash
gsd_run check orchestrator-root --run {run}
```

The answer has `block`, `reason`, `message` and `root`. If `block` is true, show `message` and stop. The message reports the commits and the changes that would be stranded (#1856). If the call fails, stop.

`root` is `ORCHESTRATOR_WT`, the canonical root for the rest of the phase. A `cd` does not stay between tool calls, so use `git -C {root}` for git calls of later steps.

**Stream-idle-timeout prevention — checkpoint heartbeats (#2410):**

Multi-plan phases can accumulate enough subagent context that the Claude API
SSE layer terminates with `Stream idle timeout - partial response received`
between a large tool_result and the next assistant turn (seen on Claude Code
+ Opus 4.7 at ~200K+ cache_read). To keep the stream warm, emit short
assistant-text heartbeats — **no tool call, just a literal line** — at every
wave and plan boundary. Each heartbeat MUST start with `[checkpoint]` so
tooling and `/gsd:manager`'s background-completion handler can grep partial
transcripts. `{P}/{Q}` is the phase-wide completed/total plans counter and
increases monotonically across waves. `{status}` is `complete` (success),
`failed` (executor error), or `checkpoint` (human-gate returned).

```
[checkpoint] phase {PHASE_NUMBER} wave {N}/{M} starting, {wave_plan_count} plan(s), {P}/{Q} plans done
[checkpoint] phase {PHASE_NUMBER} wave {N}/{M} plan {plan_id} starting ({P}/{Q} plans done)
[checkpoint] phase {PHASE_NUMBER} wave {N}/{M} plan {plan_id} {status} ({P}/{Q} plans done)
[checkpoint] phase {PHASE_NUMBER} wave {N}/{M} complete, {P}/{Q} plans done ({wave_success}/{wave_plan_count} ok)
```

**For each wave:**

@~/.claude/gsd-core/references/execute-phase-wave-guard.md

@~/.claude/gsd-core/references/execute-phase-context-guard.md

1. **Intra-wave files_modified overlap check (BEFORE spawning):**

   Before spawning any agents for this wave, inspect the `files_modified` list of all plans
   in the wave. Check every pair of plans in the wave — if any two plans share even one file
   in their `files_modified` lists, those plans have an implicit dependency and MUST NOT run
   in parallel.

   **Detection algorithm (pseudocode):**
   ```
   seen_files = {}
   overlapping_plans = []
   for each plan in wave_plans:
     for each file in plan.files_modified:
       if file in seen_files:
         overlapping_plans.add(plan, seen_files[file])  # both plans overlap on this file
       else:
         seen_files[file] = plan
   ```

   **If overlap is detected:**
   - Warn the user:
     ```
     ⚠ Intra-wave files_modified overlap detected in Wave {N}:
       Plan {A} and Plan {B} both modify {file}
       Running these plans sequentially to avoid parallel worktree conflicts.
     ```
   - Override `PARALLELIZATION` to `false` for this wave only — run all plans in the wave
     sequentially regardless of the global parallelization setting.
   - This is a safety net for plans that were incorrectly assigned to the same wave.
     The planner should have caught this; flag it as a planning defect so the user can
     replan the phase if desired.

   **If no overlap:** proceed normally (parallel if `PARALLELIZATION=true`).

2. **Describe what's being built (BEFORE spawning):**

   **First, emit the wave-start checkpoint heartbeat as a literal assistant-text
   line — no tool call (#2410). Do NOT skip this even for single-plan waves; it
   is required before any further reasoning or spawning:**

   ```
   [checkpoint] phase {PHASE_NUMBER} wave {N}/{M} starting, {wave_plan_count} plan(s), {P}/{Q} plans done
   ```

   Then read each plan's `<objective>`. Extract what's being built and why.

   ```
   ---
   ## Wave {N}

   **{Plan ID}: {Plan Name}**
   {2-3 sentences: what this builds, technical approach, why it matters}

   Spawning {count} agent(s)... (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
   ---
   ```

   - Good: "Perlin-noise terrain generator for height maps and biomes; needed before vehicle physics", not "Executing terrain plan"

2.5. **Per-plan worktree decision (run for each plan in this wave BEFORE any dispatch):**

   Read and execute **Part 1** of `gsd-core/workflows/execute-phase/steps/per-plan-worktree-gate.md` for each plan. It intersects the plan's `PLAN_FILES` with `SUBMODULE_PATHS` and sets `USE_WORKTREES_FOR_PLAN` to `false` when the plan touches a submodule path. Append `plan_id` to a `WAVE_WORKTREE_PLANS` accumulator when `USE_WORKTREES_FOR_PLAN != false`. **Store each plan's decision** (`plan_id → USE_WORKTREES_FOR_PLAN`): the shared `USE_WORKTREES_FOR_PLAN` value is overwritten by the next plan's decision.

   The plan-scoped dispatch-isolation record is **not written here**. It is a single slot, so it is written in step 3, immediately before each plan's own dispatch (Part 2 of the gate, #5516).

   The dispatch branches in step 3 gate on both `USE_WORKTREES` and the dispatched plan's own stored `USE_WORKTREES_FOR_PLAN` (#2474).

2.75. **Execute:wave:pre capability dispatch:**

   ```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
   GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
   [ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
   WAVE_PRE_HOOKS_JSON=$(gsd_run loop render-hooks execute:wave:pre ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || exit
   ```

   **Contribution dispatch:** inject every `kind == "contribution"` fragment per @~/.claude/gsd-core/references/loop-hook-dispatch.md (skip when none). One naming an alternate wave dispatch replaces step 3's inline loop.

   **Step dispatch:** `kind == "step"` per @~/.claude/gsd-core/references/loop-hook-dispatch.md; never blocks or redirects executor spawning. ⚠ Validate `ref.command` in-context before any shell use.

3. **Spawn executor agents:**

   **Emit a plan-start heartbeat (literal line, no tool call) immediately before
   each `Agent()` dispatch (#2410):**

   `[checkpoint] phase {PHASE_NUMBER} wave {N}/{M} plan {plan_id} starting ({P}/{Q} plans done)`

   Pass paths only — executors read files themselves.

   **Substitute `{plan_id}` in the prompt below with this plan's `id` field** from the `phase-plan-index` JSON loaded in step 1. This workflow calls the same field `plan.id` elsewhere. Use it unmodified and un-truncated, never a paraphrase. The guard hooks compare this value verbatim against the sentinel the per-plan gate wrote (`per-plan-worktree-gate.md`'s `plan_id`).

   **Record this plan's isolation immediately before its dispatch (#5516).** Restore the dispatched plan's **stored decision** from step 2.5 (every value **Part 2** of `gsd-core/workflows/execute-phase/steps/per-plan-worktree-gate.md` lists, `_RENEW_HELD` included) and run that Part 2, so the single-slot sentinel names the plan being dispatched. Do not run it for any other plan, and do not batch it ahead of the dispatches.

   **Executor routing (#1689/#3370).** Per plan, run `gsd-core/workflows/execute-phase/steps/per-plan-executor-routing.md` to set `EXECUTOR_TYPE`, `EXECUTOR_MODEL` for `subagent_type="{EXECUTOR_TYPE}"`.

   **TDD-applicability resolution (#4266/#4272).** Run `gsd-core/workflows/execute-phase/steps/tdd-applicability-resolution.md`.

   Before each dispatch, in either mode, store the dispatch in the run record:
   ```bash
   gsd_run run dispatch --plan {plan_id} --run {run}
   ```
   The answer has `plan`, `at` and `branch`. `at` is `DISPATCH_TS` and `branch` is `EXPECTED_BRANCH`. The completion and stall checks read them from the record.

   **Worktree mode** (`USE_WORKTREES` and `USE_WORKTREES_FOR_PLAN` not `false`):

   Before spawning, capture the current HEAD:
   ```bash
   EXPECTED_BASE=$(git rev-parse HEAD)
    if [ "${USE_WORKTREES:-true}" != "false" ] && [ "${USE_WORKTREES_FOR_PLAN:-true}" != "false" ] && [ -z "${WAVE_WORKTREE_MANIFEST:-}" ]; then
     # Wave-cleanup pins back to this worktree, not the main checkout (#630).
     ORCH_ROOT=$(gsd_run query project-context --raw) || exit
     M=$(mktemp "${TMPDIR:-/tmp}/gsd-worktree-wave-XXXXXX") && mv "$M" "$M.json" && WAVE_WORKTREE_MANIFEST="$M.json" || exit 1  # XXXXXX must be path-final on BSD/macOS (#1520)
     ORCH_ROOT="$ORCH_ROOT" MANIFEST="$WAVE_WORKTREE_MANIFEST" node -e 'const fs=require("fs");fs.writeFileSync(process.env.MANIFEST,JSON.stringify({orchestrator_root:process.env.ORCH_ROOT||null,worktrees:[]})+"\n")'
     export WAVE_WORKTREE_MANIFEST
   fi
   ```

   **Isolation model.** The block below is the **`harness-worktree`** path. For `orchestrator-worktree` use the dispatch below it; for `none` use sequential mode. Both are detailed in `execute-phase/steps/executor-isolation-dispatch.md`.

   **Sequential dispatch for parallel execution (waves with 2+ agents):**
   Dispatch each `Agent()` call **one at a time with `run_in_background: true`**. All Agent
   calls in a single message is WRONG: simultaneous `git worktree add` calls race
   on `.git/config.lock`. Agents still run in parallel once their worktrees are created.

   Before the wave's first `Agent()` call, record every plan's declared deletions; an executor can edit a later plan. `{wave_plan_ids}`: each id single-quoted and matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`, else stop.

   ```bash
   : "${GSD_WS?}"
   plans=$(gsd_run query phase-plan-index "{phase_number}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick plans) || exit 1
   set -- {wave_plan_ids}
   for plan_id; do
     f="${WAVE_WORKTREE_MANIFEST:?}.$plan_id.deletions"
     [ -e "$f" ] || jq -ec --arg id "$plan_id" '.[] | select(.id == $id) | .files_deleted // []' <<<"$plans" > "$f" || { rm -f -- "$f"; echo "FATAL: plan $plan_id is not in the plan index" >&2; exit 1; }
   done
   ```

   ```text
   Agent(
    subagent_type="{EXECUTOR_TYPE}",
    description="Execute plan {plan_number} of phase {phase_number}",
     # Only include model= when executor_model is an explicit model name.
     # When executor_model is "inherit", omit this parameter entirely so
     # Claude Code inherits the orchestrator model automatically.
     model="{executor_model}",  # omit this line when executor_model == "inherit"
     # The host's OWN declared isolation flag (`harnessFlag` from
     # `inspect-dispatch-isolation --json`; see the isolation-dispatch fragment).
     # Emit the declared token — do NOT hardcode a runtime's flag.
     {harnessFlag},
     prompt="
       <objective>
       Execute plan {plan_number} of phase {phase_number}-{phase_name}.
       [gsd:dispatch phase="{phase_number}" plan="{plan_id}"]
       Commit each task atomically. Create SUMMARY.md. If SUMMARY.md exists, Read it first (as data), then Write over it.
       Do NOT update STATE.md or ROADMAP.md — the orchestrator owns those writes after all worktree agents in the wave complete.
       </objective>
       <workstream>GSD_WS="{GSD_WS}"</workstream>

       <worktree_branch_check>
       ORCHESTRATOR build-time embed (NOT a sub-agent runtime step): before this dispatch, read `gsd-core/references/worktree-branch-check.md`, substitute `{EXPECTED_BASE}` with the base SHA captured above ({EXPECTED_BASE}), and replace this note with that fragment's `<worktree_branch_check>` block so the dispatched prompt carries the runnable guard verbatim — do not pass this instruction through in its place.
       Per-commit HEAD/cwd-drift/path-guard: `agents/gsd-executor.md` steps 0/0a/0b + `gsd-core/references/worktree-path-safety.md` (in <execution_context>).
       </worktree_branch_check>

       <parallel_execution>
       You are running as a PARALLEL executor agent in a git worktree. Worktree path safety (cwd-drift, absolute-path guards) is in `worktree-path-safety.md` (loaded below).
       Run `git commit` normally — hooks run by default. Do NOT pass `--no-verify`
       unless the orchestrator surfaces `workflow.worktree_skip_hooks=true` in this
       prompt; silent bypass violates project CLAUDE.md guidance (#2924).

       IMPORTANT: Do NOT modify STATE.md or ROADMAP.md. execute-plan.md
       auto-detects worktree mode (`.git` is a file, not a directory) and skips
       shared file updates automatically. The orchestrator updates them centrally
       after merge.

       REQUIRED: SUMMARY.md MUST be committed before you return. In worktree mode the
       git_commit_metadata step in execute-plan.md commits SUMMARY.md and REQUIREMENTS.md
       only (STATE.md and ROADMAP.md are excluded automatically). Do NOT skip or defer
       this commit — the orchestrator force-removes the worktree after you return, and
       any uncommitted SUMMARY.md will be permanently lost (#2070).
       REQUIRED ORDER: Write SUMMARY.md → commit → only then any narration. No text between Write and commit (truncation risk; #2070 rescue is not primary defense).

       </parallel_execution>

       <execution_context>
       ORCHESTRATOR build-time embed (NOT a sub-agent runtime step): before this dispatch, read each file listed below and replace this note with those files' contents, inlined verbatim in this block in the listed order. Never leave `@`-include lines in the dispatched prompt — `@path` never expands inside an Agent() `prompt="..."` string (#3324), so an include arrives as literal text the executor never sees.
       - `~/.claude/gsd-core/workflows/execute-plan.md`
       - `~/.claude/gsd-core/templates/summary.md`
       - `~/.claude/gsd-core/references/checkpoints.md`
       ${TDD_APPLICABLE ? '- `~/.claude/gsd-core/references/tdd.md`' : ''}  # #3990/#4265: type: tdd, tdd="true", or workflow.tdd_mode
       - `~/.claude/gsd-core/references/worktree-path-safety.md`
       ${CONTEXT_WINDOW < 200000 ? '' : '- `~/.claude/gsd-core/references/executor-examples.md`'}
       </execution_context>

       <required_reading>
       Read these files at execution start using the Read tool.
       First resolve repo root so every path is anchored:
       \`PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)\`
       - ${PROJECT_ROOT}/{phase_dir}/{plan_file} (Plan)
       - ${PROJECT_ROOT}/{project_rel} (Project context — core value, requirements, evolution rules)
       ${CONTEXT_WINDOW >= 500000 ? `
       - ${PROJECT_ROOT}/${phase_dir}/*-CONTEXT.md (User decisions from discuss-phase — honors locked choices)
       - ${PROJECT_ROOT}/${phase_dir}/*-RESEARCH.md (Technical research — pitfalls and patterns to follow)
       - ${PROJECT_ROOT}/${prior_wave_summaries} (SUMMARY.md files from earlier waves in this phase — what was already built)
       ` : ''}
       - ${PROJECT_ROOT}/CLAUDE.md (Project instructions, if exists — follow project-specific guidelines and coding conventions)
       - ${PROJECT_ROOT}/.claude/skills/ or ${PROJECT_ROOT}/.agents/skills/ (Project skills, if either exists — read SKILL.md frontmatter; full file only if description fits or is missing; follow its rules)
       </required_reading>

       ${AGENT_SKILLS}

       <mcp_tools>
       If CLAUDE.md or project instructions reference MCP tools (e.g. jCodeMunch, context7,
       or other MCP servers), prefer those tools over Grep/Glob for code navigation when available.
       MCP tools often save significant tokens by providing structured code indexes.
       Check tool availability first — if MCP tools are not accessible, fall back to Grep/Glob.
       </mcp_tools>

       <success_criteria>
       - [ ] All tasks executed
       - [ ] Each task committed individually
       - [ ] SUMMARY.md created in plan directory
       - [ ] No modifications to shared orchestrator artifacts (the orchestrator handles all post-wave shared-file writes)
       </success_criteria>
     "
   )
   ```

   After each `Agent()` returns, parse executor-returned worktree metadata (`<worktree_metadata>`) before harness metadata, then record the `{agent_id, worktree_path, branch, expected_base}` entry with `gsd_run query worktree.record-agent` (the block below). Set the four values in single quotes, each `'` in a value written `'\''`:

   ```bash
   : "${GSD_WS?}"
   plan_id='{plan_id}'  # the id shape above
   plans=$(gsd_run query phase-plan-index "{phase_number}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick plans) || exit
   plan_json=$(jq -c --arg id "$plan_id" '.[] | select(.id == $id)' <<<"$plans")
   [ -n "$plan_json" ] || { echo "FATAL: plan $plan_id is not in the plan index" >&2; exit 1; }
   PLAN_FILES=$(jq -r '.files_modified // [] | join(" ")' <<<"$plan_json")
   DECLARED="${WAVE_WORKTREE_MANIFEST:?}.$plan_id.deletions"
   jq -e --argjson now "$(jq -c '.files_deleted // []' <<<"$plan_json")" '($now - .) == []' "$DECLARED" >/dev/null || { echo "FATAL: plan $plan_id: deletion list missing, or files_deleted grew; stop" >&2; exit 1; }
   PLAN_DELETIONS=$(jq -r 'join(" ")' "$DECLARED")
   gsd_run query worktree.record-agent --manifest "$WAVE_WORKTREE_MANIFEST" --agent-id '{agent_id}' --path '{worktree_path}' --branch '{branch}' --base '{expected_base}' --files "$PLAN_FILES" --deletions "$PLAN_DELETIONS"
   ```

   The verb validates every field at write time (write-strict `--agent-id`). On a non-zero exit or any missing field: stop and ask for recovery instead of scanning worktrees.

   > **Worktree recovery policy (#48 + #1292):** See `execute-phase/steps/worktree-recovery-policy.md` — FAIL-CLOSED rule for base/HEAD-namespace mismatches AND isolated-run fail-safe recovery.

   > **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above to spawn executor agent(s), stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available. While waiting, run the step-4 completion surveillance; if the child's session ends abnormally — including `turn_aborted` — reconcile artifacts per `execute-phase/steps/completion-reconciliation.md` before classifying the plan (#4217).

   **Orchestrator-managed worktree dispatch** (`ISOLATION=orchestrator-worktree`): read and execute `execute-phase/steps/executor-isolation-dispatch.md`. GSD creates each worktree (`worktree create`) and spawns the executor into it; the orchestrator performs every git operation. Merge-back and cleanup are the existing manifest-scoped gauntlet, unchanged.

   **Sequential mode** (`USE_WORKTREES_FOR_PLAN` is `false` — either project-level `USE_WORKTREES=false`, or per-plan submodule intersection forced it false in step 2.5):

   Omit `isolation="worktree"` from the Agent call. Before composing the prompt, read and execute
   `execute-phase/steps/sequential-root-pin.md` (#4254) — it owns the sequential root-pin build-time
   embed and the wave serialization rules.

   Replace the `<parallel_execution>` block with:

   ```
       <sequential_execution>
       You are running as a SEQUENTIAL executor agent on the main working tree (set SEQUENTIAL=true in your Step 0 commit guard; a linked phase worktree on the configured branch is allowed, #4799).
       Use normal git commits (with hooks). Do NOT use --no-verify.
       Run the `<project_root_pin>` guard before your first Edit/Write and before every commit (#4254).
       REQUIRED ORDER: Write SUMMARY.md → commit → only then any narration. No text between Write and commit (truncation risk; #2070 rescue is not primary defense).
       </sequential_execution>

       <project_root_pin>
       {ORCHESTRATOR build-time embed: bound step-0p guard per sequential-root-pin.md — never this note}
       </project_root_pin>
   ```

   The sequential mode Agent prompt uses the same structure as worktree mode but with these differences in success_criteria — since there is only one agent writing at a time, there are no shared-file conflicts:

   ```
       <success_criteria>
       - [ ] All tasks executed
       - [ ] Each task committed individually
       - [ ] SUMMARY.md created in plan directory
       - [ ] STATE.md updated with position and decisions
       - [ ] ROADMAP.md updated with plan progress (via `roadmap update-plan-progress`)
       </success_criteria>
   ```

4. **Wait for all agents in wave to complete.**

   **Plan-complete heartbeat (#2410):** as each executor returns (or is verified
   via spot-check below), emit one line — `complete` advances `{P}`, `failed`
   and `checkpoint` do not but still warm the stream:

   ```
   [checkpoint] phase {PHASE_NUMBER} wave {N}/{M} plan {plan_id} complete ({P}/{Q} plans done)
   [checkpoint] phase {PHASE_NUMBER} wave {N}/{M} plan {plan_id} failed ({P}/{Q} plans done)
   [checkpoint] phase {PHASE_NUMBER} wave {N}/{M} plan {plan_id} checkpoint ({P}/{Q} plans done)
   ```

   **Completion reconciliation (EVERY runtime — any spawn whose terminal response may not arrive):**

   If a spawned agent does not return a normal terminal completion response — or its session ends abnormally (interrupted, aborted, closed, killed, timed out, `turn_aborted`, including ends the orchestrator itself initiated) — do NOT block indefinitely and do NOT classify the plan as failed yet. Read and execute `gsd-core/workflows/execute-phase/steps/completion-reconciliation.md` — reconcile the plan artifacts FIRST, classify SECOND: SUMMARY present, not `blocked`, AND matching recent commits → complete (proceed to step 5, do NOT re-dispatch); no completion evidence → the failure handler. Verify, never wait.

   **Configurable stall surveillance (#3212):** Every `${EXECUTOR_STALL_INTERVAL_MINUTES}`
   minutes while waiting, inspect `git log "${EXPECTED_BRANCH}" --since="${DISPATCH_TS}"`
   for activity. Look for a completion signal, SUMMARY.md and expected-branch
   commits (`harness-worktree` plan: plan commits on any branch, #6117).
   If none appears for `${EXECUTOR_STALL_THRESHOLD_MINUTES}` minutes, pause and
   ask for one recovery path: `continue waiting`, `kill and retry`, or
   `kill and switch to inline execution`.

   **A working executor is never steered (#4218).** The threshold measures time WITHOUT
   PROGRESS, not total runtime. Before treating an executor as stalled — and before sending it
   any message — read and execute `execute-phase/steps/executor-progress-policy.md`.

5. **Post-wave hook validation (parallel mode only):** Executor commits run hooks by default (#2924). This is only for `workflow.worktree_skip_hooks=true`:
   ```bash
   SKIP_HOOKS=$(gsd_run query config-get workflow.worktree_skip_hooks --default false --raw --run {run}) || exit
   if [ "$SKIP_HOOKS" = "true" ]; then
     # Named stash, so a failed hook strands nothing. #3542: `refs/stash` is shared across worktrees: run this ONLY in the main checkout, after all wave worktrees are merged and removed. Executors never run `git stash`.
     STASHED=false
     if (! git diff --quiet || ! git diff --cached --quiet) && git stash push -u -m "gsd-post-wave-hook-$$" >/dev/null 2>&1; then STASHED=true; fi
     git hook run pre-commit 2>&1 || echo "⚠ Pre-commit hooks failed — review before continuing"
     [ "$STASHED" = "true" ] && (git stash pop >/dev/null 2>&1 || echo "⚠ Could not pop gsd-post-wave-hook stash — recover manually")
   fi
   ```
   If hooks fail: report the failure and ask "Fix hook issues now?" or "Continue to next wave?"

5.5. **Worktree cleanup (when `isolation="worktree"` was used):**

   **Standard wave contract:** Each wave's worktrees merge to main and are removed via the templated path below before the next wave's worktrees fork. The cleanup loop runs once at the end of each wave.

   **Cross-wave dependency deviation (supported execution mode):** Custom inter-worktree merges (cross-wave plan dependencies) do NOT re-enter the cleanup loop below, leaving `worktree-agent-*` directories. Then remove them with the **cleanup-tail snippet** below.

   After the wave completes, merge the temporary branches of the executors back and clean up:

   **Manifest source of truth (#3384):** Cleanup consumes the `WAVE_WORKTREE_MANIFEST` that step 3 created and populated. Do not recreate or truncate it here.

   Prefer the bounded helper, which validates branch identity, expected base, deletion
   diffs, merge result, and worktree removal before deleting the temporary branch.
   If the helper reports a blocked cleanup, resolve the reported manifest entry and
   rerun the same command. Do not fall back to broad worktree discovery.

   ```bash
   [ -n "${WAVE_WORKTREE_MANIFEST:-}" ] && [ -f "$WAVE_WORKTREE_MANIFEST" ] || {
     echo "BLOCKED: missing WAVE_WORKTREE_MANIFEST; refusing broad worktree cleanup (#3384)." >&2
     exit 1
   }

   # Guard: pin cleanup back to the orchestrator's OWN worktree and fail on branch drift (#3174, #630).
   # Resolve from the dispatch-time orchestrator root persisted in the manifest — NOT `git worktree
   # list`'s first entry, which is always the main checkout and would pin a non-primary (per-phase
   # lane) orchestrator off its own branch, tripping the #3174 assertion below (#630). Byte-identical
   # for a primary orchestrator (its root IS the first entry); the fallback covers pre-#630 manifests.
   PRIMARY_WT=$(MANIFEST="$WAVE_WORKTREE_MANIFEST" node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.env.MANIFEST,"utf8"));if(j&&j.orchestrator_root)process.stdout.write(String(j.orchestrator_root))}catch(e){}')
   [ -n "$PRIMARY_WT" ] || PRIMARY_WT=$(git worktree list --porcelain | awk '/^worktree /{print substr($0,10); exit}')
   if [ -z "$PRIMARY_WT" ]; then
     echo "FATAL: could not resolve orchestrator worktree before cleanup" >&2
     exit 1
   fi
   if [ -n "$PRIMARY_WT" ] && [ "$(pwd -P 2>/dev/null)" != "$(cd "$PRIMARY_WT" 2>/dev/null && pwd -P)" ]; then echo "⚠ Orchestrator CWD drifted to $(pwd) — pinning to $PRIMARY_WT before worktree cleanup (#3174)"; cd "$PRIMARY_WT" || { echo "FATAL: cannot cd to primary worktree $PRIMARY_WT" >&2; exit 1; }; fi
   ORCH_BRANCH=$(git rev-parse --abbrev-ref HEAD)
   EXPECTED_BRANCH='{branch}'   # `branch` of the dispatch record
   [ -z "${EXPECTED_BRANCH:-}" ] || [ "$ORCH_BRANCH" = "$EXPECTED_BRANCH" ] || { echo "FATAL: orchestrator on '$ORCH_BRANCH' but expected '$EXPECTED_BRANCH' before worktree cleanup — refusing to merge (#3174-class drift)" >&2; exit 1; }

   # gsd-handoff:begin wave-merge-head
   gsd_run run wave --run {run} --wave {N} --mark-merge || exit
   # gsd-handoff:end wave-merge-head

   # Fail closed: SDK refusal (safety guard #3174/#3384) must surface — do not swallow exit 1.
   gsd_run query worktree.cleanup-wave --manifest "$WAVE_WORKTREE_MANIFEST" || exit 1
   for f in "${WAVE_WORKTREE_MANIFEST:?}"*; do case "$f" in *.deletions) rm -f -- "$f";; esac; done
   ```

   **Cleanup-tail snippet (use after any wave whose merges did not flow through the templated path above):**

   Run this snippet after the custom merges are complete. It reads only `WAVE_WORKTREE_MANIFEST`; do not discover unrelated `worktree-agent-*` worktrees.

   ```bash
   # Cleanup-tail: pin orchestrator CWD to its OWN worktree before cleanup-tail (#3174, #630).
   PRIMARY_WT=$(MANIFEST="$WAVE_WORKTREE_MANIFEST" node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.env.MANIFEST,"utf8"));if(j&&j.orchestrator_root)process.stdout.write(String(j.orchestrator_root))}catch(e){}')
   [ -n "$PRIMARY_WT" ] || PRIMARY_WT=$(git worktree list --porcelain | awk '/^worktree /{print substr($0,10); exit}')
   if [ -n "$PRIMARY_WT" ] && [ "$(pwd -P 2>/dev/null)" != "$(cd "$PRIMARY_WT" 2>/dev/null && pwd -P)" ]; then echo "⚠ Orchestrator CWD drifted to $(pwd) — pinning to $PRIMARY_WT before cleanup-tail (#3174)"; cd "$PRIMARY_WT" || { echo "FATAL: cannot cd to primary worktree $PRIMARY_WT" >&2; exit 1; }; fi
   # Cleanup-tail: remove residual agent worktrees after a cross-wave-dependency deviation.
   # Uses only the current wave manifest to avoid touching unrelated active agents (#3384).
   WT_PATHS_FILE=$(mktemp "${TMPDIR:-/tmp}/gsd-worktree-paths-XXXXXX")
   node -e 'const fs=require("fs");const p=process.env.WAVE_WORKTREE_MANIFEST;try{if(!p)throw new Error("WAVE_WORKTREE_MANIFEST is unset");if(!fs.existsSync(p))throw new Error("manifest does not exist");const s=fs.readFileSync(p,"utf8");if(!s.trim())throw new Error("manifest is empty");const j=JSON.parse(s);for(const w of j.worktrees||[])if(w.worktree_path)console.log(w.worktree_path)}catch(e){console.error(`ERROR: cannot read worktree manifest ${p||"(unset)"}: ${e.message}`);process.exit(1)}' > "$WT_PATHS_FILE" || { echo "BLOCKED: cannot read WAVE_WORKTREE_MANIFEST; refusing cleanup (#3384)." >&2; exit 1; }
   while IFS= read -r WT; do
     [ -z "$WT" ] && continue
     WT_BRANCH=$(git -C "$WT" rev-parse --abbrev-ref HEAD 2>/dev/null)
     [ -z "$WT_BRANCH" ] || [ "$WT_BRANCH" = "HEAD" ] && continue
     echo "Cleaning up residual worktree: $WT (branch: $WT_BRANCH)"
     git worktree unlock "$WT" 2>/dev/null || true
     if ! git worktree remove "$WT" --force; then
       WT_NAME=$(basename "$WT")
       if [ -f ".git/worktrees/${WT_NAME}/locked" ]; then
         echo "⚠ Worktree $WT is locked — unlock failed; manual cleanup required:"
         echo "    git worktree unlock \"$WT\" && git worktree remove \"$WT\" --force && git branch -D \"$WT_BRANCH\""
       else
         echo "⚠ Residual worktree at $WT — remove failed; manual cleanup required"
       fi
     else
       git branch -D "$WT_BRANCH" 2>/dev/null || true
     fi
   done < "$WT_PATHS_FILE"
   git worktree prune
   for f in "${WAVE_WORKTREE_MANIFEST:?}"*; do case "$f" in *.deletions) rm -f -- "$f";; esac; done
   ```

   **When to skip step 5.5:**

   **If no plan in this wave used worktree isolation** (project-level `USE_WORKTREES=false` OR every plan in the wave had `USE_WORKTREES_FOR_PLAN=false` — i.e. `WAVE_WORKTREE_PLANS` from step 2.5 is empty): all agents ran on the main working tree — skip this step entirely.

   **If the orchestrator merged via custom messages (cross-wave-dependency deviation):** run the cleanup-tail snippet above instead. After the snippet completes, proceed to step 5.6.

   **If at least one plan used worktrees but others did not:** still run this cleanup — it iterates over actual `git worktree list` output and only merges back the worktrees that were created, leaving sequential plans' commits on the main tree untouched.

   **If no worktrees found at runtime:** Skip silently — agents may have been spawned without worktree isolation, or the orchestrator already cleaned them up.

   If the user declines to merge a worktree or a worktree over-reached scope, apply the worktree recovery policy (`execute-phase/steps/worktree-recovery-policy.md`) — never default to editing `main`.

5.6. **Post-merge build & test gate:**

   After merging all worktrees in a wave (parallel mode), or after the last plan completes
   (serial mode), run a build and then the project's test suite to catch cross-plan
   integration issues that individual worktree self-checks cannot detect (e.g., conflicting
   type definitions, removed exports, import changes, link errors).

   This addresses the Generator self-evaluation blind spot identified in Anthropic's
   harness engineering research: agents reliably report Self-Check: PASSED even when
   merging their work creates failures.

   Read and execute `gsd-core/workflows/execute-phase/steps/post-merge-gate.md`.

5.7. **Post-wave shared artifact update (when at least one plan used worktrees, skip if tests failed):**

   When **any** executor in this wave ran with `isolation="worktree"`, it skipped STATE.md and ROADMAP.md updates (last-merge-wins). The orchestrator is the single writer: after the merge, update shared artifacts once for every completed plan in the wave (worktree plans **and** sequential plans that deferred tracking writes).

   **Only update tracking when tests passed or were skipped (TEST_EXIT=0).**
   If tests failed or timed out, skip the tracking update — plans should
   not be marked as complete when integration tests are failing or inconclusive.

   Set `TEST_EXIT` and `N` (the post-merge gate's exit code and the wave number) in each block that reads them.

   ```bash
   : "${GSD_WS?}"
   # Guard: update tracking if tests passed or were skipped
   # Timeout (124) is treated as inconclusive — do NOT mark plans complete
   if [ "${TEST_EXIT}" -eq 0 ]; then
     # Update ROADMAP plan progress for each completed plan in this wave
     for plan_id in {completed_plan_ids}; do
       PROGRESS=$(gsd_run query roadmap.update-plan-progress "${PHASE_NUMBER}" "${plan_id}" "complete" ${GSD_WS:+--ws=${GSD_WS##* }}) && [ -n "$PROGRESS" ] && REASON=$(jq -er '.reason//""' <<<"$PROGRESS") && [ "$REASON" != missing_phase_details ] || { echo "ERROR: ROADMAP update-plan-progress did not complete for ${PHASE_NUMBER}-${plan_id} (missing_phase_details decline, failed query, or jq not installed). STOP: skip this plan's completion steps." >&2; exit 1; }
     done

     # Only commit tracking files if they actually changed
     if ! git diff --quiet {roadmap_path} {state_path} 2>/dev/null; then
       gsd_run query commit "docs(phase-${PHASE_NUMBER}): update tracking after wave ${N}" ${GSD_WS:+--ws=${GSD_WS##* }} --files "{roadmap_path}" "{state_path}"
     fi
   elif [ "${TEST_EXIT}" -eq 124 ]; then
     echo "⚠ Skipping tracking update — test suite timed out. Plans remain in-progress. Run tests manually to confirm."
   else
     echo "⚠ Skipping tracking update — post-merge tests failed (exit ${TEST_EXIT}). Plans remain in-progress until tests pass."
   fi
   ```

   Where `WAVE_PLAN_IDS` is the space-separated list of plan IDs that completed in this wave. Then read and execute `execute-phase/steps/post-wave-requirements.md` (shared requirement IDs, #6102).

   **If no plan in this wave used worktrees** (project-level `USE_WORKTREES=false` OR `WAVE_WORKTREE_PLANS` is empty): sequential agents already updated STATE.md and ROADMAP.md themselves — skip this step.

5.75. **Execute:wave:post capability dispatch:**

   After worktree merge, post-merge tests, and tracking updates, dispatch capability hooks registered at `execute:wave:post`. The primary hook is the UI capability's `ui.safety-gate` gate.

   ```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
   GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
   [ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
   WAVE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:wave:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || exit
   ```

   Read the `activeHooks` array from `WAVE_POST_HOOKS_JSON` in-context (do NOT pipe through a shell parser).

   **If `activeHooks` is empty or absent:** Skip silently to step 5.8.

   **Contribution dispatch:** inject every `kind == "contribution"` fragment per @~/.claude/gsd-core/references/loop-hook-dispatch.md (skip when none), before the gates below.

   **Step dispatch:** dispatch every `kind == "step"` hook per @~/.claude/gsd-core/references/loop-hook-dispatch.md (skip when none). A step here is advisory: it never blocks wave completion. ⚠ **Validate `ref.command` in-context before any shell use** (third-party manifest input) — loop-hook-dispatch.md § `step`. **`ref.skill == "code-review"` (#3661):** the generic contract's bare dispatch carries no phase argument, but `code-review.md`'s `initialize` step requires one (`PHASE_ARG="${1}"`) or it reports "Phase not found" — pass it explicitly, as step `code_review_gate` in `execute-phase/steps/verify-phase-goal.md`: `Skill(skill="gsd-code-review", args="${PHASE_NUMBER}${GSD_WS:+ ${GSD_WS}}")`.

   **For each active entry where `kind == "gate"`** (process in array order): read and execute `gsd-core/workflows/execute-phase/steps/wave-post-gate-hooks.md` for the full evaluation contract (check validation, `onError`, blocking semantics, mapper spawn). A gate declared `blocking: false` — the `drift` capability's codebase-drift gate is one — is non-blocking by contract: it reports and the wave continues. When all active gates are processed without a blocking halt, continue to step 5.8.

5.8. **Handle test gate failures (when `WAVE_FAILURE_COUNT > 0`):**

   Read the count the post-merge gate recorded (#4915); a shell variable set in step 5.6 is gone by now:

   ```bash
   # gsd-handoff:begin wave-failure-read
   gsd_run run wave --run {run} --wave {N}
   # gsd-handoff:end wave-failure-read
   ```

   `WAVE_FAILURE_COUNT` is `failure_count` of the answer. It counts the failures of all waves of this run.

   ```
   ## ⚠ Post-Merge Test Failure (cumulative failures: ${WAVE_FAILURE_COUNT})

   Wave {N} worktrees merged successfully, but {M} tests fail after merge.
   This typically indicates conflicting changes across parallel plans
   (e.g., type definitions, shared imports, API contracts).

   Failed tests:
   {first 10 lines of failure output}

   Options:
   1. Fix now (recommended) — resolve conflicts before next wave
   2. Continue — failures may compound in subsequent waves
   ```

   Note: If `WAVE_FAILURE_COUNT > 1`, strongly recommend "Fix now" — compounding
   failures across multiple waves become exponentially harder to diagnose.

   If "Fix now": diagnose failures (import conflicts, missing types,
   or changed function signatures from parallel plans modifying the same module).
   Fix, commit as `fix: resolve post-merge conflicts from wave {N}`, re-run tests.

   **Why this matters:** Worktree isolation means each agent's Self-Check passes
   in isolation. But when merged, add/add conflicts in shared files (models, registries,
   CLI entry points) can silently drop code. The post-merge gate catches this before
   the next wave builds on a broken foundation.

6. **Report completion — spot-check claims first:**

   **Wave-close heartbeat (#2410):** after spot-checks finish (pass or fail),
   before the `## Wave {N} Complete` summary, emit as a literal line:

   ```
   [checkpoint] phase {PHASE_NUMBER} wave {N}/{M} complete, {P}/{Q} plans done ({wave_success}/{wave_plan_count} ok)
   ```

   For each SUMMARY.md:
   - Verify first 2 files from `key-files.created` exist on disk
   - Check `gsd_run check evaluation-scope --plan "{phase}-{plan}" --commits-only --raw --run {run}` returns `commits` with ≥1 entry (commits on THIS branch only — #5164). A commit that lives only on another branch does not satisfy the check. Exit `69` means the scope could not be resolved. It fails the spot-check, and never means "no commits yet"
   - Check for `## Self-Check: FAILED` marker

   If ANY spot-check fails: report which plan failed, route to failure handler — ask "Retry plan?" or "Continue with remaining waves?"

   If pass:
   ```
   ---
   ## Wave {N} Complete

   **{Plan ID}: {Plan Name}**
   {What was built — from SUMMARY.md}
   {Notable deviations, if any}

   {If more waves: what this enables for next wave}
   ---
   ```

7. **Handle failures:**
   **Step 7.0 — classify before branching (#3095):**
   Make a file with `mktemp "${TMPDIR:-/tmp}/gsd-reply-XXXXXX"` and write the agent's reply to it with the Write tool (never into shell code). Set `AGENT_REPLY_FILE` to its path.
   ```bash
   AGENT_REPLY_FILE='{reply-file}'
   AGENT_RETURN_BODY=$(cat -- "$AGENT_REPLY_FILE"); rm -f -- "$AGENT_REPLY_FILE"
   gsd_run query agent.classify-failure -- "$AGENT_RETURN_BODY"
   ```
   `class`, `sentinel` and `retryAfterSeconds` of the answer are `CLASS`, `SENTINEL` and the retry hint. When `retryAfterSeconds` is set, `RETRY_HINT` is `Provider hinted retry-after: {retryAfterSeconds}s`, else it is empty.
   One classifier branch handles sentinels across Claude/Copilot/Codex/Antigravity. Reference: `docs/research/provider-rate-limit-signals.md`.
   **Abnormal ends reconcile first (#4217):** an abnormal session end (`turn_aborted`-class) routes through the step-4 artifact reconciliation BEFORE classifying the failure — artifacts decide.
   **Step 7.1 — `class == "quota-exceeded"`:** follow the quota-recovery fragment below.
   **Step 7.2 — `class == "classify-handoff-bug"`:**
   If error contains `classifyHandoffIfNeeded is not defined`, treat as Claude runtime bug. Run the same step-5 spot-checks; PASS => treat as success, FAIL => fall through.
   **Step 7.3 — `class == "unknown-failure"`:**
   Report failed plan and ask Continue/Stop; continuing may cascade into dependent plan failures.

@~/.claude/gsd-core/references/execute-phase-quota-recovery.md

@~/.claude/gsd-core/references/execute-phase-between-wave-reset.md

8. **Execute checkpoint plans between waves** — see `<checkpoint_handling>`.
9. **Proceed to next wave.**
</step>
<step name="checkpoint_handling">
Plans with `autonomous: false` require user interaction.
**Auto-mode checkpoint handling:**
Read the auto-advance setting (chain flag OR user preference — same boolean as `check.auto-mode`):
```bash
AUTO_MODE=$(gsd_run query check auto-mode --pick active --run {run}) || exit
```

When executor returns a checkpoint AND `AUTO_MODE` is `true`:
- **human-verify** → Auto-spawn continuation agent with `{user_response}` = `"approved"`. Log `⚡ Auto-approved checkpoint`. **Except `blocking-human`.**
- **decision** → `auto_select` present: auto-spawn with `{user_response}` = that option, log `⚡ Auto-selected: [option]`. Absent: present to user (#4095). **Except `blocking-human`.**
- **human-action** → Present to user (existing behavior below). Auth gates cannot be automated.

<!-- gsd:protected -->
**Carve-out — overrides all branches above.** If the returned `Gate:` is `blocking-human` (precondition-unmet, #3210), or its `<what-built>` mentions `Package verification required before install` or `Package install failed — human verification required`, never auto-approve or auto-select. Present to user (standard flow). Log `⛔ blocking-human gate — auto-mode suspended`.

**Standard flow (not auto-mode, human-action, or blocking-human):**

1. Spawn agent for checkpoint plan
2. Agent runs until checkpoint task or auth gate → returns structured state
3. Agent return includes: completed tasks table, current task + blocker, checkpoint type/details, what's awaited
4. **Present to user:**
   ```
   ## Checkpoint: [Type]

   **Plan:** 03-03 Dashboard Layout
   **Progress:** 2/3 tasks complete

   [Checkpoint Details from agent return]
   [Awaiting section from agent return]
   ```
5. User responds: "approved"/"done" | issue description | decision selection
6. **Spawn continuation agent (NOT resume, except `harness-worktree`)** with a prompt built from these placeholders (there is no separate template file; this list is the contract):
   - `{completed_tasks_table}`: From checkpoint return, wrapped in a `<completed_tasks>` tag (the executor's continuation handling keys on it)
   - `{resume_task_number}` + `{resume_task_name}`: Current task
   - `{user_response}`: What user provided
   - `{resume_instructions}`: Based on checkpoint type
   - `<workstream>GSD_WS="{GSD_WS}"</workstream>`, always
   - A `harness-worktree` plan's commits are on its unmerged agent branch, not in a fresh worktree: follow `execute-phase/steps/worktree-recovery-policy.md` § checkpoint continuation (#6118)
7. Continuation agent verifies previous commits, continues from resume point
8. Repeat until plan completes or user stops

**Why fresh agent, not resume (except `harness-worktree`, #6118):** Resume relies on internal serialization that breaks with parallel tool calls. Fresh agents with explicit state are more reliable.

**Checkpoints in parallel waves:** Agent pauses and returns while other parallel agents may complete. Present checkpoint, spawn continuation, wait for all before next wave.
</step>

<step name="aggregate_results">
After all waves:

```markdown
## Phase {X}: {Name} Execution Complete

**Waves:** {N} | **Plans:** {M}/{total} complete

| Wave | Plans | Status |
|------|-------|--------|
| 1 | plan-01, plan-02 | ✓ Complete |
| CP | plan-03 | ✓ Verified |
| 2 | plan-04 | ✓ Complete |

### Plan Details
1. **03-01**: [one-liner from SUMMARY.md]
2. **03-02**: [one-liner from SUMMARY.md]

### Issues Encountered
[Aggregate from SUMMARYs, or "None"]
```

The `verify:post` hook dispatch and the SECURITY threats-open gate are the first step of the shared
verification step (`verify_post_security_gate` in `verify_phase_goal` below), so verify-work's
re-verification route runs them too (#5118).
</step>

<!-- gsd:section id="partial-wave" when="flag:--wave" -->
If `section_manifest` is `null` or `"partial-wave"` is in its `included` list: read and execute `gsd-core/workflows/execute-phase/steps/partial-wave.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

<step name="verify_phase_goal">
Verify phase achieved its GOAL, not just completed tasks: read and execute
`gsd-core/workflows/execute-phase/steps/verify-phase-goal.md` — the ONE verification action, the
whole sequence (the `verify:post` dispatch with the SECURITY threats-open gate, `code_review_gate`
with its TDD escalation, the gap-closure parent-artifact close, the manifest-gated `regression_gate`,
the verifier dispatch, the fingerprint, and the owner's `verification.status` read with stderr
kept), shared with verify-work (#5118). If it stopped (TDD, regression abort, refused
report), stop here.

**TDD review escalation (#4011):** the `tdd.review-checkpoint` gate is advisory (`blocking: false`)
except under `TDD_MODE=true` (no MVP condition). There, on `GATE_RESULT.block == true`, refuse to mark
the phase complete and present
`Phase blocked: {N} TDD plan(s) violate the RED→GREEN gate sequence under TDD.` A non-zero exit or
unreadable verdict stops too. In either case do not proceed to `close_parent_artifacts`, the verifier or
`phase.complete`. Full
contract: `gsd-core/references/execute-mvp-tdd.md` and the step's `code_review_gate`.

Route on `$STATUS`: if `passed`, proceed to update_roadmap. Otherwise keep the phase pending — present `$NEXT_ACTION` to the user and, when `$NEXT_COMMAND` is non-empty, show it as the next command to run.

**If human_needed:**

Read and execute `gsd-core/workflows/execute-phase/steps/human-needed-uat.md`: it persists the items as `{phase_num}-UAT.md` (merge, never overwrite), presents them with the `/gsd:verify-work` command and stops. One case goes on: a user who reports issues at once is routed to gap closure (the `gaps_found` arm below). Either way do NOT advance the phase from this branch.

**If gaps_found:**
@~/.claude/gsd-core/references/execute-phase-requirement-revert.md
```
## ⚠ Phase {X}: {Name} — Gaps Found

**Score:** {N}/{M} must-haves verified
**Report:** {phase_dir}/{phase_num}-VERIFICATION.md

### What's Missing
{Gap summaries from VERIFICATION.md}

---
## ▶ Next Up — [${PROJECT_CODE}] ${PROJECT_TITLE}

`/clear` then:

`/gsd:plan-phase {X} --gaps ${GSD_WS}`

Also: `cat {phase_dir}/{phase_num}-VERIFICATION.md` — full report
Also: `/gsd:verify-work {X} ${GSD_WS}` — manual testing first
```

Gap closure cycle: `/gsd:plan-phase {X} --gaps ${GSD_WS}` reads VERIFICATION.md → creates gap plans with `gap_closure: true` → user runs `/gsd:execute-phase {X} --gaps-only ${GSD_WS}` → verifier re-runs.
</step>

<!-- gsd:section id="gap-closure-artifacts" when="state:gap-closure-phase" -->
The `gap-closure-artifacts` section is evaluated inside the shared verification step
(`verify_phase_goal` above). It runs between the code-review gate and the regression gate, where
it ran before #5118. This id gates it, exactly as every section here is gated.
<!-- /gsd:section -->

<!-- gsd:section id="regression-gate" when="state:has-prior-phases" -->
The `regression-gate` section is evaluated inside the shared verification step (`verify_phase_goal`
above), which gates it on this id exactly as every section here is gated (#5118).
<!-- /gsd:section -->

<step name="update_roadmap">
**Mark phase complete and update all tracking files:**

```bash
gsd_run query phase.complete @run:phase --run {run}
```

The CLI handles:
- Marking phase checkbox `[x]` with completion date
- Updating Progress table (Status → Complete, date)
- Updating plan count to final
- Advancing STATE.md to next phase
- Updating REQUIREMENTS.md traceability
- Scanning for verification debt (returns `warnings` array)

Extract from result: `next_phase`, `next_phase_name`, `is_last_phase`, `warnings`, `has_warnings`.

**If has_warnings is true**:
```
## Phase {X} marked complete with {N} warnings:

{list each warning}

These items are tracked and will appear in `/gsd:progress` and `/gsd:audit-uat`.
```

Write `requirements_path` of the init JSON for `{init.requirements_path}`:

```bash
gsd_run query commit "docs(phase-{phase_number}): complete phase execution" --run {run} --files @run:roadmap_path @run:state_path "{init.requirements_path}" {phase_dir}/*-VERIFICATION.md
```
</step>

<step name="auto_copy_learnings">
**Auto-extract and copy phase learnings to global store (when enabled).**

This step runs AFTER phase completion and SUMMARY.md is written. It produces the phase's
learnings artifact (the sole producer is otherwise the user-invoked
`/gsd:extract-learnings`) and copies it to the global learnings store at
`~/.gsd/knowledge/`.

**Check config gate:**
```bash
GL_ENABLED=$(gsd_run query config-get features.global_learnings --default false --raw --run {run}) || exit
```

**If `GL_ENABLED` is not `true`:** Skip this step entirely (feature disabled by default).

**If enabled:**

1. Run the `extract-learnings` workflow for the JUST-COMPLETED phase (its
   `write_learnings` step writes `{phase_dir}/{PADDED_PHASE}-LEARNINGS.md`). Extraction
   failure must NOT block phase completion — report the failure and continue.
2. Copy the phase artifact to the global store:
```bash
gsd_run query learnings.copy || echo "⚠ Learnings copy failed — continuing" >&2
```
Copy failure must NOT block phase completion.
</step>

<step name="close_phase_todos">
**Auto-close todos whose `resolves_phase` matches this phase (#2433)**, after `update_roadmap`.

```bash
gsd_run query todos close-phase --phase @run:phase --run {run}
```

The verb moves each such todo to the completed folder and commits the move. `closed` of the answer lists the file names. When the list is not empty, report each name. A failed commit prints a warning and leaves the move in the working tree. No matches: skip silently, never blocks.
</step>

<step name="delegate_post_completion_to_transition">
**#1526 — Delegate post-completion to the transition workflow** (parity: the auto-chain
path must run the SAME post-processing as a normal transition).
`phase.complete` (`update_roadmap` above) and verification (`verify_phase_goal`) already ran.
So invoke transition in **post-completion mode**: SKIP its `verify_completion` and
`update_roadmap_and_state` (re-running `phase.complete` would double-write state) and
BEGIN at `evolve_project`, running the full set through `offer_next_phase`.

@~/.claude/gsd-core/workflows/transition.md

When `values.no_transition` is true, run the set up to and including the post-processing, but stop before `offer_next_phase`. Then report `PHASE COMPLETE`, so the caller that started this run continues.

End the run after the last step:

```bash
gsd_run run end --run {run}
```
</step>

</process>

<context_efficiency>
Orchestrator: ~10-15% context for 200k windows, can use more for 1M+ windows.
Subagents: fresh context each (200k-1M by model). No polling (Agent blocks).

With 1M+ models, consider these: code and dependency outputs for executors, small phases (≤3 plans, no dependencies) inline, and fewer /clear.
</context_efficiency>

<failure_handling>
- **Quota / rate-limit (any runtime — #3095):** Agent return body contains a sentinel like `usage limit`, `rate limit`, `429`, `too many requests`, `RESOURCE_EXHAUSTED`, `usage_limit_reached`. Route via `gsd_run query agent.classify-failure` → `class: "quota-exceeded"`. Do not offer retry-now; the right action is wait-for-reset and resume.
- **classifyHandoffIfNeeded false failure:** Agent reports "failed" but error is `classifyHandoffIfNeeded is not defined`. This is a Claude Code bug, not GSD. Spot-check (SUMMARY not `blocked`, commits present). If it passes, treat as success.
- **Agent fails mid-plan:** For a missing SUMMARY.md, report and ask the user how to proceed.
- **Dependency chain breaks:** If Wave 1 fails, its Wave 2 dependents likely fail. The user chooses to attempt or skip.
- **All agents in wave fail:** This is a systemic issue. Stop and report for investigation.
- **Checkpoint unresolvable:** Ask "Skip this plan?" or "Abort phase execution?". Record partial progress in STATE.md.
</failure_handling>

<resumption>
Re-run `/gsd:execute-phase {phase}`. discover_plans finds completed SUMMARYs and skips them. It resumes from the first incomplete plan and continues wave execution. A stopped run keeps its record. `gsd_run run resume-command --run {run}` prints the command that continues it with its flags.

A run that ends or finds nothing to do takes `gsd_run run end --run {run}` as its last call. That includes each `exit-*` arm of `discover_and_group_plans` and a phase that the user declines to run.

STATE.md tracks: last completed plan, current wave, pending checkpoints.
</resumption>
