---
name: gsd-review-backlog
description: "Review and promote backlog items to the active milestone."
---
Invoke this Pi skill with `/skill:gsd-review-backlog`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<objective>
Review all `999.x` backlog items and optionally promote them into the active
milestone sequence or remove stale entries.
</objective>

<process>

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

1. **List backlog items:**
   ```bash
   : "${GSD_WS?}"
   PLANNING_ROOT=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root) || exit
   : "${PLANNING_ROOT:?}"
   _BACKLOG=( "${PLANNING_ROOT}"/phases/999* )
   if [ -e "${_BACKLOG[0]}" ]; then ls -d "${_BACKLOG[@]}"; else echo "No backlog items found"; fi
   ```

2. **Read `ROADMAP.md`** and extract all `999.x` phase entries:
   ```bash
   : "${GSD_WS?}"
   PLANNING_ROOT=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root) || exit
   : "${PLANNING_ROOT:?}"
   cat "${PLANNING_ROOT}/ROADMAP.md"
   ```
   Display each backlog item with its description, any accumulated context (`CONTEXT.md`, `RESEARCH.md`), and creation date.

3. **Present the list to the user** via `AskUserQuestion`:
   - For each backlog item, display the phase number, description, and accumulated artifacts.
   - Provide these options per item: **Promote** (move to active), **Keep** (leave in backlog), or **Remove** (delete).

4. **For items to PROMOTE:**
   - Find the next sequential phase number in the active milestone.
   - Rename the directory from `999.x-slug` to `{new_num}-slug`. Set `DESCRIPTION` to the item description, single-quoted, each `'` written `'\''`:
     ```bash
     : "${GSD_WS?}"
     NEW_NUM=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query phase.add "${DESCRIPTION}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
     ```
   - Move accumulated artifacts to the new phase directory.
   - Update `ROADMAP.md` by moving the entry from the `## Backlog` section to the active phase list.
   - Remove the `(BACKLOG)` marker.
   - Add an appropriate `**Depends on:**` field.

5. **For items to REMOVE:**
   - Delete the phase directory.
   - Remove the entry from the `## Backlog` section in `ROADMAP.md`.

6. **Commit changes:**
   ```bash
   : "${GSD_WS?}"
   PLANNING_ROOT=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root) || exit
   : "${PLANNING_ROOT:?}"
   "__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query commit "docs: review backlog — promoted N, removed M" --files "${PLANNING_ROOT}/ROADMAP.md" ${GSD_WS:+--ws=${GSD_WS##* }}
   ```

7. **Report summary:**
   ```
   ## 📋 Backlog Review Complete

   Promoted: {list of promoted items with new phase numbers}
   Kept: {list of items remaining in backlog}
   Removed: {list of deleted items}
   ```

</process>
