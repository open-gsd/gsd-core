# Executor State Sections

How plan execution loads project state (#6388): the `gsd-executor` agent's `load_project_state`
step and inline execution through `execute-plan.md`'s `init_context` both run this block. It reads
only the STATE.md sections execution uses — Current Position, Decisions and Blockers — never the
whole file, whose Quick Tasks table can be most of it.

Run it in the same shell that set `GSD_WS`
(`--ws <name>`, or empty), so the reads use that workstream. Inline, in `execute-plan.md`, that is
the `init_context` block. A spawned executor gets the workstream only from its prompt: every
executor spawn prompt of a workstream-scoped workflow (execute-phase, `execute-plan.md`'s Pattern A
and segment spawns, quick, quick-batch) carries a `<workstream>GSD_WS="…"</workstream>` line,
and the executor runs that `GSD_WS="…"` assignment first in the Bash call that runs this block.
Where `GSD_WS` is empty the flag drops out, and the reads resolve the project and workstream exactly
as `state.load` does. An executor whose load step already ran this block does not run it again.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
# #6388: load only the STATE.md sections execution uses (Current Position, Decisions, Blockers), never the whole file.
: "${GSD_WS?}"
# GSD_WS (--ws <name> or empty) is set first in this shell: by init_context inline, by the prompt's <workstream> line in a spawned executor.
# Each section takes the first heading name that returns text; the names are the ones the state writers accept.
STATE_STATUS=""
_state_section() {
  for _name in "$@"; do
    _rc=0
    _body=$(gsd_run query state.get "$_name" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || _rc=$?
    if [ "$_rc" -ne 0 ]; then
      # 80: the section is absent (exit contract v2). An unchecked file may fail to read.
      [ "$_rc" -eq 80 ] || [ "$STATE_STATUS" = unchecked ] || exit "$_rc"
      _body=""
    fi
    if [ -n "$_body" ]; then printf '%s' "$_body"; return 0; fi
  done
}
STATE_POSITION="" STATE_DECISIONS="" STATE_BLOCKERS=""
# state.load --raw prints config flags and state_exists only, never the file; same scope resolution as the reads.
_load=$(gsd_run query state.load ${GSD_WS:+--ws=${GSD_WS##* }} --raw ) || { echo "state.load failed: STATE_STATUS=unchecked" >&2; _load=state.load-failed; }
STATE_EXISTS=$(printf '%s\n' "$_load" | sed -n 's/^state_exists=//p')
if [ "$STATE_EXISTS" = "false" ]; then
  STATE_STATUS=missing
else
  if [ "$STATE_EXISTS" = "true" ]; then STATE_STATUS=read; else STATE_STATUS=unchecked; fi
  STATE_POSITION=$(_state_section "Current Position") || exit
  STATE_DECISIONS=$(_state_section "Decisions" "Decisions Made") || exit
  STATE_BLOCKERS=$(_state_section "Blockers/Concerns" "Blockers" "Concerns") || exit
fi
printf 'STATE_STATUS=%s\n\n## Current Position\n%s\n\n## Decisions\n%s\n\n## Blockers\n%s\n' \
  "$STATE_STATUS" "${STATE_POSITION:-(empty)}" "${STATE_DECISIONS:-(empty)}" "${STATE_BLOCKERS:-(empty)}"
```

Then:

- `STATE_STATUS=missing`: STATE.md is missing or empty. If `.planning/` exists, offer to reconstruct STATE.md or continue without it; if `.planning/` is missing, stop with an error: the project is not initialized.
- `STATE_STATUS=unchecked`: the existence check failed, so use the sections that came back. If all three are `(empty)`, run `: "${GSD_WS?}"; gsd_run query state.load --raw ${GSD_WS:+--ws=${GSD_WS##* }}` without `2>/dev/null` and report its error.
- Blockers `(empty)`: none are recorded.
- Decisions `(empty)`: STATE.md may keep its decisions under another heading the state writers accept (such as `### Accumulated Decisions`), which `state.get` cannot name. Read STATE.md and use only its decisions section.
- Read the whole STATE.md only when a task's `<read_first>` or action names it, or names a STATE.md section other than these three.
- A plan's `@`-reference to its own scope's STATE.md (the init JSON's `state_path`, which the planner writes as `@{state_path}`) is covered by these reads: do not read the whole file for it. Read it only under the rule above. An `@`-reference to any other STATE.md, such as another workstream's, is read as usual.

`state.get` checks for a `**Name:**` or `Name:` field line before it looks for a heading of that
name, so a stray `Blockers:` line anywhere in STATE.md is returned instead of a `### Blockers`
section. A heading section ends at the next heading of its own level or higher, or at a `###`
heading (where the state writers end it), so `####` and deeper subheadings stay in it.
