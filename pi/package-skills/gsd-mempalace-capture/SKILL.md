---
name: gsd-mempalace-capture
description: "File a phase artifact into MemPalace and mirror decision facts into its temporal KG"
---
Invoke this Pi skill with `/skill:gsd-mempalace-capture`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

**STOP -- DO NOT READ THIS FILE. You are already reading it. This prompt was injected into your context by the command system. Using the Read tool on this file wastes tokens. Begin executing Step 0 immediately.**

## Step 0 -- Banner

**Before ANY tool calls**, display this banner:

```
GSD > MEMPALACE CAPTURE
```

Then proceed to Step 1.

## Step 1 -- Config Gate

Check whether the MemPalace capability is enabled in the project settings (printed with API keys masked). Never open `config.json` with the Read tool or print it, because it contains API keys. If `--ws <name>` is present in `<arguments>`, it specifies the workstream.

1. Run the command below and parse the printed JSON as `config`. Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

   ```bash
   : "${GSD_WS?}"
   "__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get --all ${GSD_WS:+--ws=${GSD_WS##* }}
   ```

2. If the command fails (because `config.json` is missing or unreadable), `config.mempalace` is absent, `config.mempalace.enabled !== true`, or `config.mempalace.capture_artifacts === false`, display the disabled message and **STOP**.
3. Otherwise, proceed to Step 2.

**Disabled message:**

```
GSD > MEMPALACE CAPTURE

MemPalace capture is disabled (mempalace.enabled / mempalace.capture_artifacts).
Nothing was filed; the loop proceeds normally.
```

This step uses `onError: skip` at `discuss:post`, `plan:post`, and `verify:post` so capture never fails a phase.

## Step 2 -- Resolve target

1. **Artifact.** Take the artifact from the `<arguments>` block. `--ws <name>` is never the artifact. If no artifact is given (empty or `--ws <name>` only), infer it from the loop point. `discuss:post` maps to `CONTEXT.md`, `plan:post` maps to `PLAN.md`, and `verify:post` maps to `SUMMARY.md`.
2. **Room.** Map the artifact to a room:
   - `CONTEXT.md` maps to `decisions`
   - `PLAN.md` maps to `planning`
   - `SUMMARY.md` maps to `milestones`
   (Confirmed problem-to-fix pairs go to `problems`. See the `capture-problems` fragment used at `execute:post`.)
3. **Wing.** Use `config.mempalace.wing` if non-empty. Otherwise use `config.project_code`. Otherwise use the name of the project folder. In a linked worktree, this is the folder in the main checkout.
4. **Mode and transport.** Read `config.mempalace.memory_mode`. Prefer MCP (`mempalace_*`) when your MemPalace MCP server is registered and your runtime permits those tools. Otherwise use the `mempalace` CLI (covered by this skill's `Bash` allow-tool), as in `mempalace-recall`.

## Step 3 -- File verbatim (idempotent)

On any error or timeout, stop and let the phase continue. Capture is best-effort.

1. **Deduplicate first.** For interactive runs, call `mempalace_check_duplicate` on the artifact's deterministic drawer ID. For headless runs, rely on the content-hash idempotency of `mempalace mine`.
2. **Add the drawer (verbatim).** File the exact artifact text into `room: <room>` of `wing: <wing>` with provenance (`source_file`, phase ID). For interactive runs, use `mempalace_add_drawer`. For headless runs, follow the staging procedure below.

   **`mempalace mine` has no `--room` flag**. Only `search` accepts `--room` ([CLI reference](https://mempalaceofficial.com/reference/cli.html)). Room assignment is driven by `detect_room()` matching folder-path segments against the `rooms:` list in `mempalace.yaml` ([mining guide](https://mempalaceofficial.com/guide/mining.html), [config reference](https://mempalaceofficial.com/guide/configuration.html)). Stage the artifact under a room-named folder so `detect_room()` assigns it correctly:

```bash
STAGE=".planning/.mempalace-stage"
# One-time: declare the GSD room taxonomy so detect_room() recognizes these folders
mkdir -p "$STAGE"
[ -f "$STAGE/mempalace.yaml" ] || cat > "$STAGE/mempalace.yaml" <<'YAML'
# Each entry MUST be a dict with a `name` key (the miner's detect_room()
# indexes room["name"] — a bare-string list crashes _mine_impl with
# TypeError: string indices must be integers, not 'str'). Optional fields:
# `description`, `keywords` (matched against folder-path segments).
rooms:
  - name: decisions
  - name: planning
  - name: milestones
  - name: problems
  - name: general
YAML
# Suppress MemPalace cache artifacts written into the scanned tree
[ -f "$STAGE/.gitignore" ] || echo "mempalace_embedder.json" > "$STAGE/.gitignore"
# Stage under <room>/<phase-id>/<basename> — stable path so mine's content-hash
# idempotency (file_already_mined keys on absolute source_file + mtime) deduplicates
# instead of creating duplicate drawers on re-runs.
ROOM_DIR="$STAGE/<room>/<phase-id>"
mkdir -p "$ROOM_DIR"
cp "<artifact-path>" "$ROOM_DIR/<basename>"
# Mine with --wing only — no --room flag; detect_room() assigns from the folder path.
# #6266: use the daemon route only when a daemon is ALREADY running. --daemon
# auto-starts one that holds the palace writer lock for its whole life, and
# every MCP write tool is then refused until `mempalace daemon stop`. Never
# start the daemon from a capture.
# #4700: MemPalace wraps every mine in a per-palace lock, and a locked palace
# must never drop the capture silently: a running daemon queues the job
# (--daemon --background); otherwise a --direct mine (a plain mine follows a
# configured prefer/require policy, which would start the daemon) is retried
# with bounded backoff while it exits 1 (a held lock), and a failure is
# reported. Exit 2 from the probe is a CLI without the daemon subcommand
# (and without --direct): a plain mine. The probe-to-mine window is small
# and accepted: a daemon that stops in it is restarted by --daemon.
# The wing is read into a variable: mempalace.wing, else project_code, else the name of the project folder.
: "${GSD_WS?}"
WING=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get mempalace.wing --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit 1
case "$WING" in ''|null) WING=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get project_code --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit 1 ;; esac
case "$WING" in ''|null) WING=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query init.resume --pick project_folder_name ${GSD_WS:+--ws=${GSD_WS##* }}) || exit 1 ;; esac
case "$WING" in ''|null) echo "ERROR: the project folder is not known, so there is no MemPalace wing." >&2; exit 1 ;; esac
mempalace daemon status >/dev/null 2>&1; PROBE=$?
if [ "$PROBE" = 0 ]; then
  mempalace mine "$STAGE" --wing "$WING" --daemon --background
else
  DIRECT=1; [ "$PROBE" = 2 ] && DIRECT=
  MINED=0
  for DELAY in 1 2 4; do
    mempalace mine "$STAGE" --wing "$WING" ${DIRECT:+--direct} && { MINED=1; break; }
    MRC=$?
    [ "$MRC" = 1 ] || break
    [ "$DELAY" = 4 ] || sleep "$DELAY"
  done
  [ "$MINED" = 1 ] || { [ "$MRC" = 1 ] && echo "MemPalace capture skipped — palace locked" || echo "MemPalace capture skipped — mine failed (exit $MRC)"; }
fi
```
If a GSD command fails, or there is no project folder name, the block stops and files nothing.
Report the skipped capture.

3. **Mirror KG facts** unless `config.mempalace.mirror_kg === false` (the registry default is true, so an absent key means enabled). Extract decision or delivery facts and call `mempalace_kg_add` with `valid_from` set to the phase date. Under `augment`, these facts are an *additive* mirror of GSD's native `.planning/graphs/`. Under `kg_backend` or `replace`, the palace KG is the *authoritative* fact store. GSD still produces `.planning/graphs/` through its normal graphify step, so an unreachable palace never loses a fact.
4. Re-running a phase MUST NOT create duplicate drawers (enforced by deterministic IDs and `check_duplicate`).

## Step 4 -- Report

Print a one-line summary: `Filed <artifact> → <wing>/<room> (<n> KG facts)`, `Capture queued — palace busy; MemPalace will file it when the lock frees` (when the background mine was deferred behind another writer), or `MemPalace capture skipped — <reason>` (a skipped capture must never be silent). An interactive run must never start the daemon (`mempalace daemon start`, or `--daemon` when none is running). Starting it holds the palace writer lock and blocks the MCP write tools.

## Anti-Patterns

1. DO NOT let any MemPalace error fail the step. Capture uses `onError: skip`.
2. DO NOT write lossy summaries. Store the verbatim artifact text (AAAK compression is a separate, optional index).
3. DO NOT prune or delete drawers here. Pruning (`sync --apply`) is the curator agent's job at `ship:post` and is wing-scoped only.
4. DO NOT skip the config gate or the deduplication check.
