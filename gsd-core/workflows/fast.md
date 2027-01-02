@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Execute a trivial task inline without subagent overhead. No PLAN.md, no Task spawning,
no research, no plan checking. Just: understand → do → commit → log.

For tasks like: fix a typo, update a config value, add a missing import, rename a
variable, commit uncommitted work, add a .gitignore entry, bump a version number.

Use /gsd:quick for anything that needs multi-step planning or research.
</purpose>

<required_reading>
@~/.claude/gsd-core/references/run-context.md
</required_reading>

<process>

<step name="parse_task">
Start the run as `run-context.md` says. The verb reads the typed arguments one time:

```bash
gsd_run run start fast --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

`values.task` holds the task description. If it is `null`, ask:
```
What's the quick fix? (one sentence)
```

Then store the answer:

```bash
gsd_run run set --run {run} --key task_text --stdin <<'GSD_TASK_{random}'
{task_answer}
GSD_TASK_{random}
```

Read the response language:

```bash
gsd_run query config-get response_language --default "" --raw --run {run}
```

If it is set, write all output for the user in that language.
</step>

<step name="scope_check">
**Before doing anything, verify this is actually trivial.**

A task is trivial if it can be completed in:
- ≤ 3 file edits
- ≤ 1 minute of work
- No new dependencies or architecture changes
- No research needed

If the task seems non-trivial (multi-file refactor, new feature, needs research),
say:

```
This looks like it needs planning. Use /gsd:quick instead:
  /gsd:quick{workstream_args} "{task description}"
```

Then run the last call of step `done` and stop.
</step>

<step name="execute_inline">
Do the work directly:

1. Read the relevant file(s)
2. Make the change(s)
3. Verify the change works (run existing tests if applicable, or do a quick sanity check)

**No PLAN.md.** Just do it.
</step>

<step name="commit">
Commit the change atomically. Write the message as a conventional commit: `fix:`, `feat:`, `docs:`, `chore:` or `refactor:`.
Store the message with the run. Then name it in the commit call:

```bash
gsd_run run set --run {run} --key commit_message --stdin <<'GSD_MESSAGE_{random}'
{commit_message}
GSD_MESSAGE_{random}
```

```bash
gsd_run query git.commit-changes "@run:commit_message" --run {run}
```

The verb stages all changes and commits them. It leaves `.planning/` out when `commit_docs` is false, because fast writes no planning artifacts.
The answer holds `committed` and `commit`.
</step>

<step name="log_to_state">
The verb adds one row to the "Quick Tasks Completed" table of STATE.md. It takes the task from the run and migrates an old table first (#3730).

STATE.md is a digest, and the detail is in the commit message (#5830). If the task is longer than 240 characters or one line, first store a one-line title. Use the `task_text` call of step `parse_task`.

```bash
gsd_run quick-tasks-log --run {run}
```

If `logged` is false, continue. Show `reason` only when the table exists and the verb cannot use it.
If the call fails, show the message and continue with step `done`.
</step>

<step name="done">
Report completion:

```
✅ Done: {what was changed}
   Commit: {short hash}
   Files: {list of changed files}
```

No next-step suggestions. No workflow routing. Just done.

```bash
gsd_run run end --run {run}
```
</step>

</process>

<guardrails>
- NEVER spawn a Task/subagent — this runs inline
- NEVER create PLAN.md or SUMMARY.md files
- NEVER run research or plan-checking
- If the task takes more than 3 file edits, STOP and redirect to /gsd:quick
- If you're unsure how to implement it, STOP and redirect to /gsd:quick
</guardrails>

<success_criteria>
- [ ] Task completed in current context (no subagents)
- [ ] Atomic git commit with conventional message
- [ ] STATE.md updated if it exists
- [ ] Total operation under 2 minutes wall time
</success_criteria>
