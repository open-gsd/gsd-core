---
name: gsd-workstreams
description: "Manage parallel workstreams: list, create, switch, status, progress, complete, and resume."
---
Invoke this Pi skill with `/skill:gsd-workstreams`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



# /skill:gsd-workstreams

Manage parallel workstreams for concurrent milestone work.

## Usage

`/skill:gsd-workstreams [subcommand] [args]`

### Subcommands

| Command | Description |
|---------|-------------|
| `list` | List all workstreams with their status. |
| `create <name>` | Create a new workstream. |
| `status <name>` | Display detailed status for one workstream. |
| `switch <name>` | Set the active workstream. |
| `progress` | Display a progress summary across all workstreams. |
| `complete <name>` | Archive a completed workstream. |
| `resume <name>` | Resume work in a workstream. |

## Step 1: Parse Subcommand

Parse the user's input to determine which workstream operation to perform.
If no subcommand is given, default to `list`.

## Step 2: Execute Operation

### list
Run: `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query workstream.list --raw`
Display the workstreams in a table showing the name, status, current phase, and progress.

### create
Run: `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query workstream.create <name> --raw`
After creation, display the new workstream path and suggest the next step:
- `/skill:gsd-new-milestone --ws <name>` to set up the milestone.

### status
Run: `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query workstream.status <name> --raw`
Display a detailed phase breakdown and state information.

### switch
Run: `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query workstream.set <name> --raw`
Also set `GSD_WORKSTREAM` for the current session when the runtime supports it.
If the runtime exposes a session identifier, GSD also stores the active workstream
session-locally so concurrent sessions do not overwrite one another.

### progress
Run: `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query workstream.progress --raw`
Display a progress overview across all workstreams.

### complete
Run: `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query workstream.complete <name> --raw`
Archive the workstream to `milestones/`.

### resume
Set the workstream as active and suggest `/skill:gsd-resume-work --ws <name>`.

## Step 3: Display Results

Format the JSON output from `"__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query` into a human-readable display.
Include the `${GSD_WS}` flag in any routing suggestions.
