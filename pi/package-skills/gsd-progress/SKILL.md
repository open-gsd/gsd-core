---
name: gsd-progress
description: "Check project progress, advance the workflow, or dispatch freeform intent."
---
Invoke this Pi skill with `/skill:gsd-progress`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Check project progress, summarize recent and upcoming work, and route to the next action.

Available modes:
- **default**: Display a progress report and route to the next action (execute or plan), providing situational awareness before continuing work.
- **--next**: Automatically advance to the next logical step without manual route selection. Reads `STATE.md`, `ROADMAP.md`, and phase directories. Supports `--force` to bypass safety gates.
- **--do "task description"**: Analyze freeform natural language and dispatch to the most appropriate GSD command. It never performs the work itself; instead, it matches intent, confirms with the user, and hands off.
- **--forensic**: Append a six-check integrity audit after the standard progress report.
</objective>

<flags>
- **--next**: Detect the current project state and automatically invoke the next logical GSD workflow step. It scans all prior phases for incomplete work before routing. `--next --force` bypasses safety gates.
- **--next --auto**: Behave like `--next`, but after the determined step completes, automatically re-invoke `/skill:gsd-progress --next --auto` to continue chaining steps until completion or a blocking decision. This enables unattended plan, execute, verify, and complete progression.
- **--next --converge**: When the next action is planning (Route 3), route it through the plan-review **convergence** loop instead of the standard planner. Requires `workflow.plan_review_convergence=true` (enable with `gsd config-set workflow.plan_review_convergence true`). `--cross-ai` is an alias. Reviewer flags (`--codex`, `--claude`, `--opencode`, `--ollama`, `--lm-studio`, `--llama-cpp`, `--all`) and `--max-cycles N` are forwarded to the convergence loop.
- **--do "..."**: Smart dispatcher — match freeform intent to the best GSD command using routing rules, confirm the match, and hand off.
- **--forensic**: Run a six-check integrity audit after the standard progress report.
- **(no flag)**: Perform a standard progress check and intelligent routing (Routes A through F).
</flags>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/progress.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/next.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/do.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>

<process>
Arguments provided: see the `<arguments>` block above.
Parse the first token from the provided arguments:
- If it is `--next`: strip the flag and execute the next workflow (passing remaining arguments such as `--force` and `--auto`).
- If it is `--do`: strip the flag and pass the remainder as freeform intent to the `do` workflow.
- Otherwise: execute the `progress` workflow end-to-end (passing `--forensic` through if present).

Preserve all routing logic from the target workflow.
</process>
