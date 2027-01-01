---
name: gsd-add-tests
description: "Generate tests for a completed phase based on UAT criteria and implementation"
---
Invoke this Pi skill with `/skill:gsd-add-tests`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Generate unit and E2E tests for a completed phase, using its SUMMARY.md, CONTEXT.md, and VERIFICATION.md as specifications.

This command analyzes implementation files and classifies them into TDD (unit), E2E (browser), or Skip categories. It then presents a test plan for user approval and generates tests following RED-GREEN conventions.

Output: Test files are committed with the message `test(phase-{N}): add unit and E2E tests from add-tests command`.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/add-tests.md
</execution_context>

<context>
Phase: specified in the `<arguments>` block.

Read `{planning_root}/STATE.md` and `{planning_root}/ROADMAP.md`, where `{planning_root}` is the active scope's root from `planning.inspect`.
</context>

<process>
Execute the workflow end-to-end.
Preserve all workflow gates, including classification approval, test plan approval, RED-GREEN verification, and gap reporting.
</process>
