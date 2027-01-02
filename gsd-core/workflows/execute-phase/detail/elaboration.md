# execute-phase.md — deferred elaboration

Read in full when `workflow.compact_content` is `false` (the default) — see
`gsd-core/references/compact-content-gate.md` for the check and resolution rule this
spine defers to. Each `§` below is the full text the spine condenses at the point it
names.

(safe_resume_gate, checkpoint_handling, and auto_copy_learnings are stated verbatim in the
spine itself — pre-existing structural drift guards in this repo's test suite pin their exact
wording and bash there, so nothing about them is deferred to this file.)

## § 1 — check_interactive_mode

**If `values.interactive` of the `run start` answer is true:** Switch to interactive execution mode.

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

**Activation logic:**

1. If `values.no_cross_ai` is true (`--no-cross-ai` flag): skip this step entirely.
2. If `values.cross_ai` is true (`--cross-ai` flag): mark ALL incomplete plans that are `ready` (#4628 — every dependency has completion evidence) for cross-AI execution. A not-ready plan is never delegated: it would dispatch over an incomplete predecessor, the exact failure #4628 reports.
3. Otherwise: check each plan's frontmatter for `cross_ai: true` AND verify config
   `workflow.cross_ai_execution` is `true`. Plans matching both conditions are marked for cross-AI.

Each block can run in a new shell.

```bash
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the cross-AI settings were not read" >&2; exit 1; }
CROSS_AI_ENABLED=$(gsd_run query config-get workflow.cross_ai_execution --default false --raw --run {run}) || exit
printf 'CROSS_AI_ENABLED=%s\n' "$CROSS_AI_ENABLED"
```

**If no plans are marked for cross-AI:** Skip to execute_waves.

**If plans are marked:** run the two blocks below. They put the command and the timeout in files and print only the two paths, so that no config value is pasted into a command.

```bash
CROSS_AI_CMD=$(gsd_run query config-get workflow.cross_ai_command --default "" --raw --run {run}) || exit
[ -n "$CROSS_AI_CMD" ] || { echo 'cross_ai_command=empty'; exit 0; }
command_file=$(mktemp "${TMPDIR:-/tmp}/gsd-cross-ai-command.XXXXXX") || exit
printf '%s' "$CROSS_AI_CMD" > "$command_file"
printf 'command_file=%s\n' "$command_file"
```

**If it prints `cross_ai_command=empty`:** Do not run the second block. Error — tell user to set
`workflow.cross_ai_command` via `gsd_run query config-set workflow.cross_ai_command "<command>" --run {run}`.

```bash
CROSS_AI_TIMEOUT=$(gsd_run query config-get workflow.cross_ai_timeout --default 300 --raw --run {run}) || exit
timeout_file=$(mktemp "${TMPDIR:-/tmp}/gsd-cross-ai-timeout.XXXXXX") || exit
printf '%s' "$CROSS_AI_TIMEOUT" > "$timeout_file"
printf 'timeout_file=%s\n' "$timeout_file"
```

**For each cross-AI plan (sequentially):**

1. **Construct the task prompt** from the plan file:
   - Extract `<objective>` and `<tasks>` sections from the PLAN.md
   - Append PROJECT.md context (project name, description, tech stack)
   - Format as a self-contained execution prompt
   - Write it with the Write tool to a new file in the temporary folder (never into shell code). `{prompt_file}` is its path

2. **Check for dirty working tree before execution:**
   ```bash
   if ! git diff --quiet HEAD 2>/dev/null; then
     echo "WARNING: dirty working tree detected — the external AI command may produce uncommitted changes that conflict with existing modifications"
   fi
   ```

3. **Run the external command** from the project root, writing the prompt to stdin.
   Never shell-interpolate the prompt — always pipe via stdin to prevent injection:
   ```bash
   command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: no plan was run" >&2; exit 1; }
   CANDIDATE_SUMMARY=$(mktemp "${TMPDIR:-/tmp}/gsd-cross-ai-summary.XXXXXX")
   ERROR_LOG=$(mktemp "${TMPDIR:-/tmp}/gsd-cross-ai-errors.XXXXXX")
   printf 'candidate_summary=%s\nerror_log=%s\n' "$CANDIDATE_SUMMARY" "$ERROR_LOG"
   TASK_PROMPT=$(cat "{prompt_file}")
   CROSS_AI_CMD=$(cat "{command_file}")
   CROSS_AI_TIMEOUT=$(cat "{timeout_file}")
   EXIT_CODE=0
   echo "$TASK_PROMPT" | gsd_exec run-with-timeout "${CROSS_AI_TIMEOUT}" -- ${CROSS_AI_CMD} > "$CANDIDATE_SUMMARY" 2>"$ERROR_LOG" || EXIT_CODE=$?
   [ "$EXIT_CODE" -eq 0 ] || { echo "cross-AI command exit ${EXIT_CODE}; the step goes on to the evaluation" >&2; cat "$ERROR_LOG" >&2; }
   ```
   The printed paths name the two files the next step reads.

4. **Evaluate the result:**

   **Success (exit 0 + valid summary):**
   - Read the `{candidate_summary}` file and validate it contains meaningful content
     (not empty, has at least a heading and description — a valid SUMMARY.md structure)
   - Run `gsd_run run dispatch --plan '{plan_id}' --run {run}`. Write the file at
     `summary_file` of the answer, relative to the phase folder
   - Update STATE.md plan status to complete
   - Update ROADMAP.md progress
   - Mark plan as handled — skip it in execute_waves

   **Failure (non-zero exit or invalid summary):**
   - Display the error output and exit code
   - Warn: "The external command may have left uncommitted changes or partial edits
     in the working tree. Review `git status` and `git diff -- ':/' ':(top,exclude,glob)**/.planning/**/config.json*'` before proceeding."
   - Offer three choices:
     - **retry** — run the same plan through cross-AI again
     - **skip** — fall back to normal executor for this plan (re-add to execute_waves list)
     - **abort** — stop execution entirely, preserve state for resume. In an inline run, read `execute-phase/steps/inline-run-end.md` at once.

   Then, once the summary and the errors have been read, remove this try's two files. On **retry** keep
   the prompt file (step 3 reads it again):
   ```bash
   rm -f -- "{candidate_summary}" "{error_log}"
   ```

   After the last try (success, **skip** or **abort**), remove the prompt file:
   ```bash
   rm -f -- "{prompt_file}"
   ```
   After the last plan, and on each other exit from this step (also **abort** and an error), also remove the two files of the settings block:
   ```bash
   rm -f -- "{command_file}" "{timeout_file}"
   ```

5. **After all cross-AI plans processed:** Remove successfully handled plans from the
   incomplete plan list so execute_waves skips them. Any skipped-to-fallback plans remain
   in the list for normal executor processing.
