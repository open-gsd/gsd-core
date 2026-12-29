---
name: gsd-milestone-summary
description: "Generate a comprehensive project summary from milestone artifacts for team onboarding and review"
---
Invoke this Pi skill with `/skill:gsd-milestone-summary`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Generate a structured milestone summary for team onboarding and project review. Read completed milestone artifacts (`ROADMAP.md`, `REQUIREMENTS.md`, `CONTEXT.md`, `SUMMARY.md`, and `VERIFICATION.md` files). Produce a clear overview of what was built, how it was built, and why.

Purpose: Enable new team members to understand a completed project by reading a single document and asking follow-up questions.
Output: Write `MILESTONE_SUMMARY-v{version}.md` to `.planning/reports/`, present it inline, and offer optional interactive Q&A.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/milestone-summary.md
</execution_context>

<context>
**Project files:**
- `{planning_root}/ROADMAP.md` (`{planning_root}`: the active scope's root, from `planning.inspect`)
- `.planning/PROJECT.md`
- `{planning_root}/STATE.md`
- `.planning/RETROSPECTIVE.md`
- `.planning/milestones/v{version}-ROADMAP.md` (if archived)
- `.planning/milestones/v{version}-REQUIREMENTS.md` (if archived)
- `{planning_root}/phases/*-*/` (SUMMARY.md, VERIFICATION.md, CONTEXT.md, RESEARCH.md)

**User input:**
- Version: the `<arguments>` block (optional; defaults to the current or latest milestone).
</context>

<process>
Execute the milestone-summary workflow end-to-end.
</process>

<success_criteria>
- Milestone version is resolved (from arguments, `STATE.md`, or archive scan).
- All available artifacts are read (`ROADMAP.md`, `REQUIREMENTS.md`, `CONTEXT.md`, `SUMMARY.md`, `VERIFICATION.md`, `RESEARCH.md`, and `RETROSPECTIVE.md`).
- Summary document is written to `.planning/reports/MILESTONE_SUMMARY-v{version}.md`.
- All seven sections are generated (Overview, Architecture, Phases, Decisions, Requirements, Tech Debt, and Getting Started).
- Summary is presented inline to the user.
- Interactive Q&A is offered.
- `STATE.md` is updated.
</success_criteria>
