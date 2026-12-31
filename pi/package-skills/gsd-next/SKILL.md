---
name: gsd-next
description: "Detect project state and route to the appropriate next GSD action"
---
Invoke this Pi skill with `/skill:gsd-next`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Provide the state-aware entry point for GSD. Detect the current state of the project, present a concise menu of appropriate next actions, and dispatch to the selected command.

This command is a launcher and router only. It never performs the underlying work itself. It reads project and workflow state via `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" smart-entry --json`, displays a situation-appropriate menu, and hands off to an existing GSD command.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/smart-entry.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>

<context>
Arguments: see the `<arguments>` block above.
</context>

<process>
Follow `__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/smart-entry.md`. Detect the situation, present the menu, dispatch exactly one command, and then stop.
</process>
