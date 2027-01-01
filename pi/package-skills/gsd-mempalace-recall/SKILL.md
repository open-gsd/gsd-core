---
name: gsd-mempalace-recall
description: "Recall decisions, patterns, and surprises from MemPalace before planning"
---
Invoke this Pi skill with `/skill:gsd-mempalace-recall`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

**STOP -- DO NOT READ THIS FILE. You are already reading it. This prompt was injected into your context by the command system. Using the Read tool on this file wastes tokens. Begin executing Step 0 immediately.**

## Step 0 -- Banner

**Before ANY tool calls**, display this banner:

```
GSD > MEMPALACE RECALL
```

Then proceed to Step 1.

## Step 1 -- Config Gate

Check whether the MemPalace capability is enabled in the project settings (printed with API keys masked). Never open `config.json` with the Read tool or print it, because it contains API keys. (`--ws <name>` in `<arguments>` specifies the workstream and is never the phase slug. If it is the only argument, infer the phase as when no arguments are passed.)

1. Run the command below. Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

   ```bash
   : "${GSD_WS?}"
   "__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get --all ${GSD_WS:+--ws=${GSD_WS##* }}
   ```

2. If the command fails (because `config.json` is missing or unreadable), write the unavailable stub (Step 4) and **STOP**.
3. Parse the printed JSON as `config`. Proceed to Step 2 only if `config.mempalace && config.mempalace.enabled === true` **and** `config.mempalace.recall_on_plan !== false`. Otherwise, display the disabled message and **STOP** (`recall_on_plan: false` disables plan-time recall while leaving the rest of the capability enabled).

**Disabled message:**

```
GSD > MEMPALACE RECALL

MemPalace memory is disabled. To activate:

  node <runtime-home>/gsd-core/bin/gsd-tools.cjs config-set mempalace.enabled true

Recall is opt-in; the loop proceeds normally without it.
```

This step uses `onError: skip` at `plan:pre` so recall never blocks planning.

## Step 2 -- Resolve wing, mode, and transport

1. **Wing.** Use `config.mempalace.wing` if non-empty. Otherwise derive it from `config.project_code`. Otherwise use the name of the project folder. In a linked worktree, this is the folder in the main checkout.
2. **Mode.** Read `config.mempalace.memory_mode` (`augment`, `kg_backend`, or `replace`, default `augment`). This setting determines how authoritative the palace is during recall:
   - `augment`: the palace is an *additional* layer. Read native memory (`.planning/graphs/`, `STATE.md`) as well and treat the palace as supplementary.
   - `kg_backend`: for knowledge-graph facts, query the palace's temporal KG *first as the primary source*, and fall back to `.planning/graphs/` when the palace is unreachable. Non-KG drawer recall remains additive.
   - `replace`: resolve recall *through the palace as the source of truth*, and consult native artifacts only as a fallback when the palace is unreachable.
   In every mode, an unreachable palace degrades to native memory so recall never blocks (`onError: skip`).
3. **Transport.** Prefer the **MCP tools** (`mempalace_*`) in interactive runs *when your MemPalace MCP server is registered and your runtime permits those tools*. Otherwise (in headless, cron, or autonomous runs, or in runtimes without MemPalace MCP tools), use the **CLI** (`mempalace wake-up`, `mempalace search`). This skill's `Bash` allow-tool always covers the CLI. If neither is reachable, proceed to Step 4.
4. **Topic.** Read the phase `CONTEXT.md` (the consumed artifact) and derive a short search query from its title, goal, and key decisions.

## Step 3 -- Retrieve (read-only)

All calls in this step are side-effect-free. On any error or timeout, stop retrieving and write whatever was gathered (or the stub). Never raise an error. This skill reads only the palace, whereas GSD's planner reads native memory (`.planning/graphs/`, `STATE.md`) regardless. Under `kg_backend` or `replace`, an unreachable palace falls back to native memory automatically. Reflect that fallback in the stub (Step 4) rather than implying memory is unavailable.

1. **Wake up** (low token cost, approximately 600–900 tokens):
   - Interactive: read the wing identity or summary, then call `mempalace_search`.
   - Headless: run `mempalace wake-up` as the block below shows.
2. **Targeted search:**
   - Interactive: call `mempalace_search(query=<topic>, wing=<wing>)`.
   - Headless: run `mempalace search` as the block below shows.

```bash
: "${GSD_WS?}"
# The search text is data: nothing in this quoted heredoc runs. A line equal to the marker would end it early; an
# install gives the marker a random suffix, a plugin, Pi or source copy does not (ADR-4780).
IFS= read -rd '' GSD_TERM <<'GSD_TERM_END' || true
<topic>
GSD_TERM_END
GSD_TERM=${GSD_TERM%$'\n'}
# The wing is read into a variable: mempalace.wing, else project_code, else the name of the project folder.
WING=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get mempalace.wing --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
case "$WING" in ''|null) WING=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query config-get project_code --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) WING=$("__GSD_PI_ENGINE_ROOT__/gsd-core/bin/gsd_run" query init.resume --pick project_folder_name ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) echo "ERROR: the project folder is not known, so there is no MemPalace wing." >&2; exit 1 ;; esac
mempalace wake-up --wing "$WING"
# After `--`, a text that starts with `-` is not read as an option.
[ -z "$GSD_TERM" ] || mempalace search --wing "$WING" -- "$GSD_TERM"
```
3. **Knowledge-graph facts** (when `config.mempalace.mirror_kg !== false`): The registry default is true, so an absent key means enabled. Call `mempalace_kg_query` or `mempalace_kg_timeline` for relevant decisions and validity windows. Under `augment`, the palace KG *supplements* GSD's native `.planning/graphs/`. Combine both rather than treating the palace as the sole source. Under `kg_backend` or `replace`, the palace KG is the *primary* graph source. Query it first and use `.planning/graphs/` only as a fallback when the palace is unreachable.
4. **Deduplicate** the returned drawers and facts, and keep the top results.

## Step 4 -- Write MEMORY-RECALL.md

Write `MEMORY-RECALL.md` in the current phase directory for the planner to consume.

When recall succeeds, structure the file as follows:

```markdown
# Memory Recall (MemPalace)

_Wing: <wing> · Mode: <mode> · Transport: <mcp|cli>_

## Prior decisions
- <decision> — <provenance: drawer id / kg fact, valid_from>

## Patterns
- <pattern> — <provenance>

## Surprises / gotchas
- <surprise> — <provenance>
```

When MemPalace is unreachable, write the stub below and continue. Under `kg_backend` or `replace`, name the native fallback so the planner knows that memory is still available, only un-augmented by the palace for this run:

```markdown
# Memory Recall (MemPalace)

_MemPalace unavailable at recall time — falling back to GSD native memory (`.planning/graphs/`, STATE). No palace recall this run._
```

## Anti-Patterns

1. DO NOT let any MemPalace error fail the step. Recall uses `onError: skip`.
2. DO NOT write to the palace from this skill. Recall is read-only and capture is handled by a separate skill.
3. DO NOT paste raw search output into the file. Distill it into decisions, patterns, and surprises with provenance.
4. DO NOT skip the config gate.
