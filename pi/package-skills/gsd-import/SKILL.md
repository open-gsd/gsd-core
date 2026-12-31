---
name: gsd-import
description: "Ingest external plans with conflict detection against project decisions before writing."
---
Invoke this Pi skill with `/skill:gsd-import`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Import external plan files into the GSD planning system with conflict detection against `PROJECT.md` decisions.

- **`--from`**: Import an external plan file, detect conflicts, write it as a GSD `PLAN.md` file, and validate it via `gsd-plan-checker`.
- **`--from-gsd2`**: Reverse-migrate a GSD-2 project (`.gsd/` directory) back to GSD v1 (`.planning/`) format by running `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" from-gsd2`. Pass `--path <dir>` to migrate a project at a different path.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/import.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/gate-prompts.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/doc-conflict-engine.md
</execution_context>

<context>
Arguments: see the `<arguments>` block above.
</context>

<process>
If `--from-gsd2` is present in the `<arguments>` block, run the reverse-migration (appending `--path <dir>` if provided):
```bash
"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" from-gsd2
```
Present the migration result to the user and stop without running the standard import workflow.

Otherwise, execute the `import` workflow end-to-end.
</process>
