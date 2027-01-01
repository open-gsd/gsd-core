---
name: gsd-autonomous
description: "Run all remaining phases autonomously — discuss→plan→execute per phase"
---
Invoke this Pi skill with `/skill:gsd-autonomous`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Execute all remaining milestone phases autonomously by running discussion, planning, and execution for each phase. Execution pauses only for user decisions, such as hard-to-reverse or preference gray areas, blockers, and validation requests.

This command uses `ROADMAP.md` phase discovery and flat `Skill()` invocations for each phase command. After all phases complete, it runs the milestone audit, completion, and cleanup steps.

**Creates and Updates:**
- `{planning_root}/STATE.md`: updated after each phase, where `{planning_root}` is the active scope's root from `planning.inspect`.
- `{planning_root}/ROADMAP.md`: progress updated after each phase.
- Phase artifacts: `CONTEXT.md`, `PLAN` files, and `SUMMARY` files for each phase.

**After:** The milestone is complete and cleaned up.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/autonomous.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>

<context>
Optional flags:
- `--from N`: Start from phase N instead of the first incomplete phase.
- `--to N`: Stop after phase N completes (halt instead of advancing to the next phase).
- `--only N`: Execute only phase N (single-phase mode).
- `--interactive`: Run `discuss` inline with interactive questions rather than auto-answering them, then dispatch planning and execution as background agents. This keeps the main context concise while preserving user input on decisions.
- `--converge`: Run each phase's planning step through `gsd-plan-review-convergence` instead of `gsd-plan-phase`. This explicit flag overrides the configuration gate even when `workflow.plan_review_convergence` is `false`. The gate (`workflow.plan_review_convergence=true`) governs the standalone `gsd-plan-review-convergence` command. Without this flag, planning runs `gsd-plan-phase`.
- `--cross-ai`: Compatibility alias for `--converge`.

When `--converge` or `--cross-ai` is set, reviewer selector flags supported by `gsd-plan-review-convergence` may be passed through: `--codex`, `--claude`, `--opencode`, `--ollama`, `--lm-studio`, `--llama-cpp`, `--all`, and `--max-cycles N`.

Project context, the phase list, and state are resolved inside the workflow using init commands (`"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query init.milestone-op`, `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query roadmap.analyze`). Upfront context loading is not required.
</context>

<process>
Execute the workflow end-to-end.
Preserve all workflow gates, including phase discovery, per-phase execution, blocker handling, and progress display.
</process>
