---
name: gsd-spike
description: "Explore an idea through focused experiments, or propose next spikes in frontier mode."
---
Invoke this Pi skill with `/skill:gsd-spike`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Explore an idea through focused experiments to test the pieces of a future application, validate feasibility, and produce verified knowledge for the main build. Spikes live in `.planning/spikes/` and integrate with GSD commit patterns, state tracking, and handoff workflows.

Two modes:
- **Idea mode** (default): describe an idea to spike.
- **Frontier mode** (no argument or `frontier`): analyze the existing spike landscape and propose integration and frontier spikes.

Prior new-project setup is not required; `.planning/spikes/` is created automatically if needed.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/spike.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/spike-wrap-up.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>



<context>
Idea: the `<arguments>` block.

**Available flags:**
- `--quick`: Skip decomposition and alignment, and proceed directly to building. Use this when you already know what to spike.
- `--text`: Use plain-text numbered lists instead of `AskUserQuestion` (for non-Claude runtimes).
- `--wrap-up`: Package spike findings into a persistent project skill for future build conversations. Runs the `spike-wrap-up` workflow.
</context>

<process>
Parse the first token of the `<arguments>` block:
- If it is `--wrap-up`, strip the flag and execute the `spike-wrap-up` workflow.
- Otherwise, pass the entire `<arguments>` block as the idea to the `spike` workflow and execute it end-to-end.

Preserve all workflow gates (prior spike check, decomposition, research, risk ordering, observability assessment, verification, MANIFEST updates, and commit patterns).
</process>
