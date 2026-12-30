---
name: gsd-capture
description: "Capture ideas, tasks, notes, and seeds to their destination"
---
Invoke this Pi skill with `/skill:gsd-capture`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Capture ideas, tasks, notes, and seeds to their appropriate destination in the GSD system.

Mode routing:
- **default** (no flag): Capture as a structured todo for later work using the `add-todo` workflow.
- **--note**: Capture an idea with zero friction (append, list, or promote) using the `note` workflow.
- **--backlog**: Add an idea to the backlog parking lot (999.x numbering) using the `add-backlog` workflow.
- **--seed**: Capture a forward-looking idea with trigger conditions using the `plant-seed` workflow.
- **--seed --close SEED-ID**: Close a seed and record its outcome (`--promoted REQ-ID`, `--built PHASE`, or `--dropped "why"`) using the `plant-seed` workflow in close mode.
- **--list**: List pending todos and select one to work on using the `check-todos` workflow.
- **--list-seeds**: List or audit captured seeds (with an optional status filter) using the `list-seeds` workflow.
</objective>

<routing>

| Flag | Destination | Workflow |
|------|-------------|----------|
| (none) | Structured todo in `.planning/todos/` | add-todo |
| --note | Timestamped note file, list, or promote | note |
| --backlog | `ROADMAP.md` backlog section (999.x) | add-backlog |
| --seed | `.planning/seeds/SEED-YYMMDD-xxx-slug.md` | plant-seed |
| --seed --close SEED-ID | Close that seed's file in place (`status: closed` and outcome) | plant-seed (close mode) |
| --list | Interactive todo browser and action router | check-todos |
| --list-seeds | Read-only seed list or audit (optional status filter) | list-seeds |

</routing>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/add-todo.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/note.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/add-backlog.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/plant-seed.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/check-todos.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/list-seeds.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>

<context>
Arguments: see the `<arguments>` block above.

Parse the first token of the `<arguments>` block:
- If it is `--note`: strip the flag and pass the remainder to the `note` workflow.
- If it is `--backlog`: strip the flag and pass the remainder to the `add-backlog` workflow.
- If it is `--seed`: strip the flag and pass the remainder to the `plant-seed` workflow. A remainder starting with `--close` or `--enrich` selects that mode.
- If it is `--list-seeds`: strip the flag and pass the remainder (an optional status filter) to the `list-seeds` workflow.
- If it is `--list`: pass the remainder (an optional area filter) to the `check-todos` workflow.
- Otherwise: pass the entire `<arguments>` block to the `add-todo` workflow.
</context>

<process>
1. Parse the leading flag (if any) from the `<arguments>` block.
2. Load and execute the appropriate workflow end-to-end based on the routing table above.
3. Preserve all workflow gates from the target workflow, including directory structure, duplicate detection, and commits.
</process>
