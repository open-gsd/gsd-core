---
name: gsd-execute-phase
description: "Execute all plans in a phase using SDD and dependency-aware wave parallelization."
---
Invoke this Pi skill with `/skill:gsd-execute-phase`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Execute all plans in a phase using wave-based parallel execution.

Keep the orchestrator lightweight: discover plans, analyze dependencies, group them into waves, spawn subagents, and collect results. Each subagent loads the full execute-plan context and handles its own plan.

Optional wave filter:
- `--wave N` executes only Wave `N` for pacing, quota management, or staged rollout.
- Phase verification and completion occur only when no incomplete plans remain after the selected wave finishes.

The workflow reads the flags one time, from the `<arguments>` block, with `run start`. Do not read them again. An
unknown flag stops the start with the usage line.

Context budget: approximately 15% for the orchestrator and 100% fresh context per subagent.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/execute-phase.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>



<context>
Phase: see the `<arguments>` block.

**Flags (documentation only, `run start` reads them):**
- `--wave N`: Execute only Wave `N` in the phase. Use this option to pace execution or stay within usage limits.
- `--gaps-only`: Execute only gap-closure plans (plans with `gap_closure: true` in frontmatter). Use this option after `verify-work` creates fix plans.
- `--interactive`: Execute plans one at a time inline without subagents, with user checkpoints between tasks.
- `--tdd`: Use test-driven development for this run.
- `--cross-ai`: Send all plans to the external AI command of `workflow.cross_ai_command`.
- `--no-cross-ai`: Send no plan to an external AI command in this run.
- `--force-mvp-gate "<reason>"`: Record an attributed TDD deviation acceptance for the TDD review violations of the phase, then run the review again. It writes one `deviations:` entry for each violating plan in `<phase-dir>/TDD-DEVIATIONS.md`. The reason is required. See `gsd-core/workflows/execute-phase/steps/verify-phase-goal.md`.
- `--auto`: Continue the automatic chain after this phase.
- `--no-transition`: Stop after verification and return to the caller.
- `--ws <name>`: Use the named workstream.

Context files are resolved inside the workflow via `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query init.execute-phase` and per-subagent `<required_reading>` blocks.
</context>

<process>
Execute the workflow end-to-end.
Preserve all workflow gates (wave execution, checkpoint handling, verification, state updates, and routing).
</process>
