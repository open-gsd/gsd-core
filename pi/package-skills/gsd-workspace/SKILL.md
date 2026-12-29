---
name: gsd-workspace
description: "Create, list, or remove isolated GSD workspace environments."
---
Invoke this Pi skill with `/skill:gsd-workspace`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Manage GSD workspaces with a single consolidated command.

Mode routing:
- **`--new`**: Create an isolated workspace with repository copies and an independent `.planning/` directory using the `new-workspace` workflow.
- **`--list`**: List active GSD workspaces and their status using the `list-workspaces` workflow.
- **`--remove`**: Remove a GSD workspace and clean up worktrees using the `remove-workspace` workflow.
</objective>

<routing>

| Flag | Action | Workflow |
|------|--------|----------|
| --new | Create a workspace using a worktree or clone strategy. | new-workspace |
| --list | Scan `~/gsd-workspaces/` and display a summary table. | list-workspaces |
| --remove | Confirm and remove a workspace directory. | remove-workspace |

</routing>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/new-workspace.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/list-workspaces.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/remove-workspace.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
</execution_context>

<context>
Arguments: see the `<arguments>` block above.

Parse the first token of the `<arguments>` block:
- If it is `--new`, strip the flag and pass the remainder (`--name`, `--repos`, `--path`, `--strategy`, `--branch`, and `--auto` flags) to the `new-workspace` workflow.
- If it is `--list`, execute the `list-workspaces` workflow (no additional arguments are needed).
- If it is `--remove`, strip the flag and pass the remainder (`workspace-name`) to the `remove-workspace` workflow.
- Otherwise (no flag), display usage instructions stating that one of `--new`, `--list`, or `--remove` is required.
</context>

<process>
1. Parse the leading flag from the `<arguments>` block.
2. Load and execute the appropriate workflow end-to-end based on the routing table above.
3. Preserve all workflow gates from the target workflow (validation, approvals, commits, and routing).
</process>
