<!--
  MemPalace capability — contribution fragment.
  Rendered into the discuss:pre orchestrator prompt when `mempalace.recall_on_discuss` is true.
  Contributes DATA (recall instructions), not control flow. onError: skip — never blocks discussion.
-->
### Memory recall (MemPalace)

**Gate first.** Read the settings one key at a time (never open `config.json`: it holds API keys):

```bash
GSD_WS="" # "--ws <name>" if your phase directory is .../workstreams/<name>/phases/... and the whole <name> matches ^[A-Za-z0-9][A-Za-z0-9._-]*$ ; else leave empty. Never paste the path.
for kv in enabled=false recall_on_discuss=true wing= memory_mode=augment mirror_kg=true; do
  value=$(gsd_run query config-get "mempalace.${kv%%=*}" --raw --default "${kv#*=}" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
  echo "mempalace.${kv%%=*}=$value"
done
value=$(gsd_run query config-get project_code --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
echo "project_code=$value"
```

If the block fails, report its message, skip this section, and continue the discussion.

Each line shows the value in effect; an empty value means the key is not set (step 1 then derives the wing). If `mempalace.enabled` is not `true`, or `mempalace.recall_on_discuss` is `false`, **skip this entire section** and continue the discussion unchanged. (This contribution is only injected when the capability is enabled; the `recall_on_discuss` check lets you turn discuss-time recall off without disabling the rest of the capability.)

Otherwise — before gathering new context, surface what you already know. This is read-only and side-effect-free; if MemPalace is unreachable, note "memory unavailable" and continue — recall never blocks discussion.

1. **Resolve the wing.** Use `mempalace.wing` if set. Otherwise derive it from the `project_code` printed above (fall back to the name of the project folder). In a linked worktree, use the folder in the main checkout.
2. **Wake up (cheap, ~600–900 tokens).**
   - In an interactive run, call `mempalace_search` after a wake-up read of the wing.
   - In a headless or cron run (no MCP server), run `mempalace wake-up` as the block below shows.
3. **Targeted recall.** Search the palace for prior work on this phase's topic:
   - Interactive → `mempalace_search(query=<phase topic>, wing=<wing>)` and, when `mempalace.mirror_kg` is on, `mempalace_kg_query` / `mempalace_kg_timeline` for decision facts and their validity windows.
   - In a headless run, use `mempalace search` as the block below shows.

```bash
GSD_WS="" # the same value as in the block above
# The search text is data: nothing in this quoted heredoc runs. Put the phase topic on one line.
IFS= read -rd '' GSD_TERM <<'GSD_TERM_END' || true
<phase topic>
GSD_TERM_END
GSD_TERM=${GSD_TERM%$'\n'}
# The wing is read into a variable: mempalace.wing, else project_code, else the name of the project folder.
WING=$(gsd_run query config-get mempalace.wing --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
case "$WING" in ''|null) WING=$(gsd_run query config-get project_code --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) WING=$(gsd_run query init.resume --pick project_folder_name ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) echo "ERROR: the project folder is not known, so there is no MemPalace wing." >&2; exit 1 ;; esac
mempalace wake-up --wing "$WING"
# After `--`, a text that starts with `-` is not read as an option.
[ -z "$GSD_TERM" ] || mempalace search --wing "$WING" -- "$GSD_TERM"
```
4. **Mode awareness** (`mempalace.memory_mode`). `augment` (default): the palace is an *additional* layer — never skip `.planning/graphs/` or STATE. `kg_backend`: query the palace's temporal KG as the *primary* graph source, with `.planning/graphs/` as fallback. `replace`: resolve recall *through the palace as the source of truth*, native memory as fallback. In every mode an unreachable palace falls back to native memory — recall never blocks.
5. **Surface, don't dump.** Fold the top relevant drawers, decisions, patterns, and *surprises* into the discussion as prior context — cite drawer/fact provenance. Do not paste raw search output.

If any MemPalace call errors or times out, skip the rest of recall and proceed with discussion as normal.
