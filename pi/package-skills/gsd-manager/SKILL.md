---
name: gsd-manager
description: "Interactive command center for managing multiple phases from a single terminal."
---
Invoke this Pi skill with `/skill:gsd-manager`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Provide a single-terminal command center for managing a milestone. Display a dashboard of all phases with visual status indicators and recommend optimal next actions. Dispatch work so that discussions run inline while planning and execution run as background agents.

This command is designed for power users who want to parallelize work across phases from one terminal. You can discuss one phase while another phase plans or executes in the background.

- **Creates/Updates:** No files are created directly. Work is dispatched to existing GSD commands via `Skill()` and background `Task` agents. The workflow reads `{planning_root}/STATE.md`, `{planning_root}/ROADMAP.md`, and phase directories for status (`{planning_root}` is the active scope's root from `planning.inspect`).
- **After:** The user exits when finished managing, or all phases complete and the milestone lifecycle is suggested.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/manager.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>

<context>
No arguments are required. This command requires an active milestone with `ROADMAP.md` and `STATE.md`.

Project context, phase lists, dependencies, and recommendations are resolved inside the workflow using `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query init.manager`. No upfront context loading is needed.
</context>

<process>
If `--analyze-deps` is present in the `<arguments>` block, read and execute `__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/analyze-dependencies.md` end-to-end.

Otherwise, execute the workflow end-to-end and maintain the dashboard refresh loop until the user exits or all phases complete.
</process>
