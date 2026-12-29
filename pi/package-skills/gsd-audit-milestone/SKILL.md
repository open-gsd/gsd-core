---
name: gsd-audit-milestone
description: "Audit milestone completion against original intent before archiving"
---
Invoke this Pi skill with `/skill:gsd-audit-milestone`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Verify that the milestone achieved its definition of done by checking requirements coverage, cross-phase integration, and end-to-end flows.

**This command IS the orchestrator.** It reads existing `VERIFICATION.md` files for phases already verified during `/skill:gsd-execute-phase`. It then aggregates technical debt and deferred gaps, and spawns an integration checker to verify cross-phase wiring.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/audit-milestone.md
</execution_context>

<context>
Version: optional value in the `<arguments>` block (defaults to the current milestone).

Core planning files are resolved inside the workflow via `init milestone-op` and loaded only as needed.

**Completed Work:**
- Glob: `{planning_root}/phases/*/*-SUMMARY.md`, where `{planning_root}` is the active scope's root from `planning.inspect`.
- Glob: `{planning_root}/phases/*/*-VERIFICATION.md`
</context>

<process>
Execute the workflow end-to-end.
Preserve all workflow gates, including scope determination, verification reading, integration checks, requirements coverage, and routing.
</process>
