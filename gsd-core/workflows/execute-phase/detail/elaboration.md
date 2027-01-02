# execute-phase.md — deferred elaboration

Read in full when `workflow.compact_content` is `false` (the default) — see
`gsd-core/references/compact-content-gate.md` for the check and resolution rule this
spine defers to. Each `§` below is the full text the spine condenses at the point it
names.

(safe_resume_gate, checkpoint_handling, and auto_copy_learnings are stated verbatim in the
spine itself — pre-existing structural drift guards in this repo's test suite pin their exact
wording and bash there, so nothing about them is deferred to this file.)

## § 1 — check_interactive_mode

**Parse `--interactive` flag from $ARGUMENTS.**

**If `--interactive` flag present:** Switch to interactive execution mode.

Interactive mode executes plans sequentially **inline** (no subagent spawning) with user
checkpoints between tasks. The user can review, modify, or redirect work at any point.

**Interactive execution flow:**

1. Load plan inventory as normal (discover_and_group_plans)
2. For each plan (sequentially, ignoring wave grouping):

   a. **Present the plan to the user:**
      ```
      ## Plan {plan_id}: {plan_name}

      Objective: {from plan file}
      Tasks: {task_count}

      Options:
      - Execute (proceed with all tasks)
      - Review first (show task breakdown before starting)
      - Skip (move to next plan)
      - Stop (end execution, save progress)
      ```

   b. **If "Review first":** Read and display the full plan file. Ask again: Execute, Modify, Skip.

   c. **If "Execute":** Read and follow `~/.claude/gsd-core/workflows/execute-plan.md` **inline**
      (do NOT spawn a subagent). Execute tasks one at a time.

   d. **After each task:** Pause briefly. If the user intervenes (types anything), stop and address
      their feedback before continuing. Otherwise proceed to next task.

   e. **After plan complete:** Show results, commit, create SUMMARY.md, then present next plan.

3. After the last plan, read `execute-phase/steps/inline-run-end.md`: it names the plans left incomplete,
   or goes on to verification (same as normal mode) when none is.

**If the user picks "Stop", or stops in the middle of a plan:** read `execute-phase/steps/inline-run-end.md`
at once.

(The spine's own condensed text already states the handle_branching hand-off; not repeated here.)

## § 2 — cross_ai_delegation

**Optional step 2.5 — Delegate plans to an external AI runtime.**

This step runs after plan discovery and before normal wave execution. It identifies plans
that should be delegated to an external AI command and executes them via stdin-based prompt
delivery. Plans handled here are removed from the execute_waves plan list so the normal
executor skips them.

**Activation logic:** only a plan that step 1's skips left in its selection can be marked. Never mark one with an
external job or one the user chose to `mark-and-skip` (`gsd-core/workflows/execute-phase/steps/ready-wave-gate.md`, #5966).

1. If `CROSS_AI_DISABLED` is true (`--no-cross-ai` flag): skip this step entirely.
2. If `CROSS_AI_FORCE` is true (`--cross-ai` flag): mark ALL incomplete plans that are `ready` (#4628 — every dependency has completion evidence) for cross-AI execution. A not-ready plan is never delegated: it would dispatch over an incomplete predecessor, the exact failure #4628 reports.
3. Otherwise: check each plan's frontmatter for `cross_ai: true` AND verify config
   `workflow.cross_ai_execution` is `true`. Plans matching both conditions are marked for cross-AI.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the cross-AI settings were not read" >&2; exit 1; }
CROSS_AI_ENABLED=$(gsd_run query config-get workflow.cross_ai_execution --default false --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
CROSS_AI_CMD=$(gsd_run query config-get workflow.cross_ai_command --default "" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
CROSS_AI_TIMEOUT=$(gsd_run query config-get workflow.cross_ai_timeout --default 300 --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
```

**If no plans are marked for cross-AI:** Skip to execute_waves.

**If plans are marked but `cross_ai_command` is empty:** Error — tell user to set
`workflow.cross_ai_command` via `: "${GSD_WS?}"; gsd_run query config-set workflow.cross_ai_command "<command>" ${GSD_WS:+--ws=${GSD_WS##* }}`.

**For each cross-AI plan (sequentially, in wave order):**

1. **Construct the task prompt** from the plan file:
   - Extract `<objective>` and `<tasks>` sections from the PLAN.md
   - Append PROJECT.md context (project name, description, tech stack)
   - Format as a self-contained execution prompt
   - Write it with the Write tool to a temp file (never into shell code). Set `TASK_PROMPT_FILE` to its path

2. **Check for dirty working tree before execution:**
   ```bash
   git status --porcelain -uall --ignore-submodules=none -- ':!.planning'
   ```
   If it lists anything before the plan's first attempt, ask as the **Cross-AI delegation** rule of
   `gsd-core/workflows/execute-phase/steps/ready-wave-gate.md` says (#5966). What the external command changes cannot
   be told from uncommitted changes that are already there. Then note and record what the rule says.

3. **Run the external command** from the project root, writing the prompt to stdin.
   Never shell-interpolate the prompt — always pipe via stdin to prevent injection:
   ```bash
   command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: no plan was run" >&2; exit 1; }
   CANDIDATE_SUMMARY=$(mktemp "${TMPDIR:-/tmp}/gsd-cross-ai-summary.XXXXXX")
   ERROR_LOG=$(mktemp "${TMPDIR:-/tmp}/gsd-cross-ai-errors.XXXXXX")
   echo "CANDIDATE_SUMMARY=$CANDIDATE_SUMMARY ERROR_LOG=$ERROR_LOG"
   TASK_PROMPT=$(cat "$TASK_PROMPT_FILE")
   EXIT_CODE=0
   echo "$TASK_PROMPT" | gsd_exec run-with-timeout "${CROSS_AI_TIMEOUT}" -- ${CROSS_AI_CMD} > "$CANDIDATE_SUMMARY" 2>"$ERROR_LOG" || EXIT_CODE=$?
   [ "$EXIT_CODE" -eq 0 ] || { echo "cross-AI command exit ${EXIT_CODE}; the step goes on to the evaluation" >&2; cat "$ERROR_LOG" >&2; }
   ```
   The printed paths name the two files the next step reads.

4. **Evaluate the result:**

   **Success (exit 0 + valid summary):**
   - Read `$CANDIDATE_SUMMARY` and validate it contains meaningful content
     (not empty, has at least a heading and description — a valid SUMMARY.md structure)
   - See that the command's work is on the run's branch and commit it, by the same rule. If that cannot be done, the delegation failed, as that rule says:
     write no SUMMARY.md and offer the three choices below
   - Write it as the plan's SUMMARY.md file
   - Update STATE.md plan status to complete
   - Update ROADMAP.md progress
   - Commit SUMMARY.md, STATE.md and ROADMAP.md with `gsd_run query commit`, and check the result as the rule says
   - Mark plan as handled — skip it in execute_waves

   **Failure (non-zero exit or invalid summary):**
   - Display the error output and exit code
   - Warn: "The external command may have left uncommitted changes or partial edits
     in the working tree. Review `git status` and `git diff -- ':/' ':(top,exclude,glob)**/.planning/**/config.json*'` before proceeding."
   - Unstage what the attempt added, by the same rule
   - Offer three choices:
     - **retry** — run the same plan through cross-AI again
     - **skip** — fall back to normal executor for this plan (re-add to execute_waves list),
       in whichever wave it runs: a wave-boundary refresh does not delegate it again
       (`gsd-core/workflows/execute-phase/steps/wave-refresh.md`, #5966). If the failed attempt left a
       `SUMMARY.md` for the plan, tell the user and delete it: the index would count the plan complete
     - **abort** — stop execution entirely, preserve state for resume. Remove the files as below first. A run without `--wave`,
       `--interactive` or `COPILOT_SEQUENTIAL` ends at § When the run stops in
       `gsd-core/workflows/execute-phase/steps/wave-refresh.md`, which prints its report (#5966).
       In an inline run, read `execute-phase/steps/inline-run-end.md` at once. Count the plan as failed there, also when
       its `SUMMARY.md` is written.

   Then, once the summary and the errors have been read, remove this try's two files. On **retry** keep
   `TASK_PROMPT_FILE` (step 3 reads it again):
   ```bash
   rm -f -- "$CANDIDATE_SUMMARY" "$ERROR_LOG"
   ```

   After the last try (success, **skip** or **abort**), remove the prompt file:
   ```bash
   rm -f -- "$TASK_PROMPT_FILE"
   ```

5. **When every selected plan of a wave has been handled here** (none left for the normal executor): run step 5.6
   (post-merge build & test gate), then step 5.8, of `execute_waves` for that wave. Do this before the next cross-AI plan,
   the wave-boundary refresh or `execute_waves` starts (#5966). No executor runs in such a wave, so nothing else would
   notice a build it broke. A wave with a plan left for the normal executor is gated by its own `execute_waves` pass.

6. **After all cross-AI plans processed:** Remove successfully handled plans from the
   incomplete plan list so execute_waves skips them. Any skipped-to-fallback plans remain
   in the list for normal executor processing.
