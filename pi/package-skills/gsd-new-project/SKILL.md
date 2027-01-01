---
name: gsd-new-project
description: "Initialize a new project with deep context gathering and PROJECT.md"
---
Invoke this Pi skill with `/skill:gsd-new-project`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.



<context>
**Flags:**
- `--auto` — Automatic mode. After configuration questions, runs research, requirements, and roadmap generation without further interaction. Expects an idea document via an `@` reference.
</context>

<objective>
Initialize a new project through a unified flow: questioning, optional research, requirements, and roadmap.

**Creates:**
- `.planning/PROJECT.md` — project context
- `{planning_root}/config.json` — workflow preferences (`{planning_root}`: the active scope's root, from `planning.inspect`)
- `.planning/research/` — domain research (optional)
- `{planning_root}/REQUIREMENTS.md` — scoped requirements
- `{planning_root}/ROADMAP.md` — phase structure
- `{planning_root}/STATE.md` — project memory

**After this command:** Run `/skill:gsd-discuss-phase 1` to clarify the approach (or `/skill:gsd-plan-phase 1` to plan directly). Then run `/skill:gsd-execute-phase 1` to execute.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/new-project.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/questioning.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/templates/project.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/templates/requirements.md
</execution_context>

<process>
Execute end-to-end.
Preserve all workflow gates (validation, approvals, commits, and routing).
</process>
