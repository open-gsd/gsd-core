---
name: gsd:workstreams
description: "Manage parallel workstreams: list, create, switch, status, progress, complete, and resume."
allowed-tools:
  - Read
  - Bash
  - Grep
requires: [new-milestone, phase, progress, resume-work]
---

# /gsd:workstreams

Manage parallel workstreams for concurrent milestone work.

## Usage

`/gsd:workstreams [subcommand] [args]`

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
Run: `gsd-tools query workstream.list --raw`
Display the workstreams in a table showing the name, status, current phase, and progress.

### create
Run: `gsd-tools query workstream.create <name> --raw`
After creation, display the new workstream path and suggest the next step:
- `/gsd:new-milestone --ws <name>` to set up the milestone.

### status
Run: `gsd-tools query workstream.status <name> --raw`
Display a detailed phase breakdown and state information.

### switch
Run: `gsd-tools query workstream.set <name> --raw`
Also set `GSD_WORKSTREAM` for the current session when the runtime supports it.
If the runtime exposes a session identifier, GSD also stores the active workstream
session-locally so concurrent sessions do not overwrite one another.

### progress
Run: `gsd-tools query workstream.progress --raw`
Display a progress overview across all workstreams.

### complete
Run: `gsd-tools query workstream.complete <name> --raw`
Archive the workstream to `milestones/`.

### resume
Set the workstream as active and suggest `/gsd:resume-work --ws <name>`.

## Step 3: Display Results

Format the JSON output from `gsd-tools query` into a human-readable display.
Include the `${GSD_WS}` flag in any routing suggestions.
