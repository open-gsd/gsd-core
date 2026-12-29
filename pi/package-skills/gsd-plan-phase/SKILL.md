---
name: gsd-plan-phase
description: "Create a detailed phase plan (PLAN.md) with a verification loop."
---
Invoke this Pi skill with `/skill:gsd-plan-phase`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Create executable phase prompts (`PLAN.md` files) for a roadmap phase with integrated research and verification.

**Default flow:** Research (if needed), then plan, verify, and complete.

**Research-only mode (`--research-phase <N>`):** Spawn `gsd-phase-researcher` for phase `N`, write `RESEARCH.md`, and exit before the planner runs. This mode is useful for cross-phase research and documentation review before committing to a planning approach. It also supports correction-without-replanning loops, where iterating on research alone is much less expensive than re-spawning the planner.

**Research-only modifiers:**
- **No flag** — When `RESEARCH.md` already exists, use it automatically, emit a one-line notice, and exit cleanly without prompting.
- **`--research`** — Force-refresh mode: re-spawn the researcher unconditionally without prompting. This bypasses the existing-`RESEARCH.md` automatic reuse path.
- **`--view`** — View-only mode: print the existing `RESEARCH.md` to stdout without spawning the researcher. This is the lowest-cost mode for the correction-without-replanning loop. If no `RESEARCH.md` exists yet, return an error suggesting that the user omit `--view`.

**Orchestrator role:** Parse the arguments, validate the phase, and research the domain (unless skipped). Spawn `gsd-planner`, verify with `gsd-plan-checker`, iterate until verification passes or reaches the maximum count, and present the results.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/plan-phase.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>



<context>
Phase number: read from the `<arguments>` block. When omitted, the orchestrating workflow reads `ROADMAP.md` and selects the next unplanned phase. (`gsd-tools.cjs` has no automatic detection feature and requires an explicit phase number.)

**Flags:**
- `--research` — Force re-research even if `RESEARCH.md` already exists.
- `--skip-research` — Skip research and proceed directly to planning.
- `--gaps` — Enable gap closure mode (reads `VERIFICATION.md` and skips research).
- `--skip-verify` — Skip the verification loop.
- `--prd <file>` — Use a PRD or acceptance criteria file instead of `discuss-phase`. Parses requirements into `CONTEXT.md` automatically and skips `discuss-phase` entirely.
- `--ingest <path-or-glob>` — Use one or more ADR files instead of `discuss-phase`. Parses locked decisions and scope fences into `CONTEXT.md` automatically and skips `discuss-phase` entirely.
- `--ingest-format <auto|nygard|madr|narrative>` — Override the ADR parser format (`auto` by default).
- `--reviews` — Replan while incorporating cross-AI review feedback from `REVIEWS.md` (produced by `/skill:gsd-review`).
- `--text` — Use plain-text numbered lists instead of TUI menus (required for `/rc` remote sessions).
- `--mvp` — Add MVP enrichment on top of the default tracer-first ordering. Frame the phase goal as a user story and, on Phase 1 of a new project, also emit `SKELETON.md` (Walking Skeleton). Vertical slicing is now the default (see `--no-tracer`); `--mvp` no longer enables it. This mode can be persisted on a phase via `**Mode:** mvp` in `ROADMAP.md`.
- `--no-tracer` — Opt out of the default **tracer-first** decomposition and plan horizontal layers (the legacy default). By default, every plan leads with one production-quality end-to-end `tracer` slice that is verified before any expansion task.
- `--no-reversibility-gates` — Suppress the human checkpoint that a **one-way-door** decision normally requires, for runs intended to be unattended. By default, a decision rated `one-way` (undoing requires a migration, breaks a published contract, or is impossible) receives a `checkpoint:decision` before the task implementing it. Ratings are still recorded on tasks and `costly` items are still flagged; this flag changes what pauses the run, not what the plan records.

Normalize phase input in step 2 before any directory lookups.
</context>

<process>
Execute end-to-end.
Preserve all workflow gates (validation, research, planning, verification loop, routing).
</process>
