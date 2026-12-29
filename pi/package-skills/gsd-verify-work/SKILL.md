---
name: gsd-verify-work
description: "Validate built features through conversational user acceptance testing."
---
Invoke this Pi skill with `/skill:gsd-verify-work`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Validate built features through conversational testing with persistent state.

Purpose: Confirm that what Claude built actually works from the user's perspective, presenting one test at a time with plain-text responses and avoiding rigid interrogation. When issues are found, automatically diagnose them, plan fixes, and prepare for execution.

Output: `{phase_num}-UAT.md` tracking all test results. If issues are found, diagnosed gaps and verified fix plans are prepared for `/skill:gsd-execute-phase`.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/verify-work.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/templates/UAT.md
</execution_context>

<context>
Phase: the `<arguments>` block (optional).
- If provided: test the specified phase (for example, `4`).
- If omitted: check for active sessions or prompt for a phase.

Context files are resolved inside the workflow (`init verify-work`) and delegated via `<required_reading>` blocks.
</context>

<process>
Execute the workflow end-to-end.
Preserve all workflow gates (session management, test presentation, diagnosis, fix planning, and routing).
</process>
