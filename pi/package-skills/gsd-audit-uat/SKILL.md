---
name: gsd-audit-uat
description: "Cross-phase audit of all outstanding UAT and verification items"
---
Invoke this Pi skill with `/skill:gsd-audit-uat`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.


<objective>
Scan all phases for pending, skipped, blocked, and `human_needed` UAT items. Cross-reference those items against the codebase to detect stale documentation, and produce a prioritized human test plan.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/audit-uat.md
</execution_context>

<context>
Core planning files are loaded inside the workflow via the CLI.

**Scope:**
- Glob: `{planning_root}/phases/*/*-UAT.md`, where `{planning_root}` is the active scope's root from `planning.inspect`.
- Glob: `{planning_root}/phases/*/*-VERIFICATION.md`
- Archive (also scanned with the same two patterns inside each phase directory): `{planning_root}/milestones/v*-phases/*/` and `{planning_root}/milestones/ws-*/phases/*/`, along with `.planning/workstreams/<name>/milestones/v*-phases/*/` and `.planning/workstreams/<name>/milestones/ws-*/phases/*/` for every workstream.
</context>
