---
name: gsd-discuss-phase
description: "Gather phase context through adaptive questioning before planning."
---
Invoke this Pi skill with `/skill:gsd-discuss-phase`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Extract implementation decisions that downstream agents need. The researcher and planner use `CONTEXT.md` to determine what to investigate and which choices are locked.

**How it works:**
1. Load prior context (`PROJECT.md`, `REQUIREMENTS.md`, `STATE.md`, and prior `CONTEXT.md` files).
2. Scout the codebase for reusable assets and patterns.
3. Analyze the phase and skip gray areas already decided in prior phases.
4. Present the remaining gray areas so the user can select which ones to discuss.
5. Explore each selected area thoroughly until satisfied.
6. Create `CONTEXT.md` with decisions clear enough that downstream agents can act without asking the user again.

**Output:** `{phase_num}-CONTEXT.md` containing actionable implementation decisions.
</objective>

<execution_context>
Workflow files are loaded on-demand in the <process> section below — not upfront.
Do not pre-load any workflow files before reading the mode routing instructions.
</execution_context>



<context>
Phase number: specified in the `<arguments>` block (required).

Context files are resolved inside the workflow using `init phase-op` and roadmap or state tool calls.
</context>

<process>
**Mode routing:**
```bash
command -v "__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" >/dev/null 2>&1 || { echo "ERROR: __GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run is not defined here: this block did not run" >&2; exit 1; }
DISCUSS_MODE=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get workflow.discuss_mode --raw 2>/dev/null || echo "discuss")
```

If `--assumptions` is in the `<arguments>` block:
Read and execute `__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/list-phase-assumptions.md` end-to-end.
Stop here.

Otherwise, if `DISCUSS_MODE` is `"assumptions"`:
Read and execute `__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/discuss-phase-assumptions.md` end-to-end.

Otherwise (`"discuss"` / unset / any other value):
Read and execute `__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/discuss-phase.md` end-to-end.

**MANDATORY:** Read the appropriate workflow file BEFORE taking any action. The `<objective>` and `<success_criteria>` sections in this command file are summaries. The workflow file contains the complete step-by-step process with all required behaviors, config checks, and interaction patterns. Do not improvise from the summary.

**Lazy loading:** `templates/context.md` is loaded inside the `write_context` step of the active workflow. `discuss-phase-power.md` is loaded inside `discuss-phase.md` when `--power` is detected. Do not load either file here.
</process>

<success_criteria>
- Prior context loaded and applied without re-asking decided questions.
- Gray areas identified through targeted analysis.
- User chose which areas to discuss.
- Each selected area explored until satisfied.
- Scope creep redirected to deferred ideas.
- `CONTEXT.md` captures concrete decisions rather than vague vision.
- User informed of next steps.
</success_criteria>
