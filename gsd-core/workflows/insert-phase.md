@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Insert a decimal phase for urgent work discovered mid-milestone between existing phases (after an integer or a decimal phase). Uses decimal numbering (72.1, 72.2, etc.) to preserve the logical sequence of planned phases while accommodating urgent insertions without renumbering the entire roadmap.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="parse_arguments">
Parse the command arguments:
- First argument: phase number to insert after (integer or dotted decimal, e.g. `72`, `15.2`, `15.2.1`)
- `--sibling` (optional, any position): a flag, never part of the description, like `--ws <name>`
- Remaining arguments: phase description

Example: `/gsd:phase --insert 72 Fix critical auth bug`
-> after = 72
-> description = "Fix critical auth bug"

Allocation: inserting after an integer phase creates the next decimal (72.1). Inserting after a decimal phase nests by default (`--insert 15.2 "x"` -> 15.2.1); add `--sibling` to join the parent level instead (`--insert 15.2 --sibling "x"` -> 15.3). A top-level after-phase with `--sibling` falls back to nested. Under bracket phase ids a nested insert after a decimal phase is refused; use `--sibling` to insert at the parent level.

If arguments missing:

```
ERROR: Both phase number and description required
Usage: /gsd:phase --insert <after> [--sibling] <description>
Example: /gsd:phase --insert 72 Fix critical auth bug
```

Exit.

Validate first argument is a phase number (integer or dotted decimal).
</step>

<step name="init_context">
Load phase operation context:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
case " $GSD_ARGS " in *[[:space:]]--ws=[[:space:]]*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | sed -E -e 's/(^|[[:space:]])["'\'']--ws(=[A-Za-z0-9._-]*)?["'\'']([[:space:]]|$)/\1--ws\2\3/g' -e 's/(^|[[:space:]])--ws=/\1--ws /g' | tr '\t' ' ')
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
case " $GSD_ARGS " in *[[:space:]]--ws[[:space:]]*) [ -n "$GSD_WS" ] || { echo "ERROR: --ws needs a workstream name" >&2; exit 1; };; esac
# #5961: one split of the typed arguments (after-phase, then description); leading flags and a quoted after-phase are dropped.
GSD_REST=$(printf '%s\n' "$GSD_ARGS" | sed -E 's/(^|[[:space:]])--ws[[:space:]]+["'\'']?[A-Za-z0-9][A-Za-z0-9._-]*["'\'']?([[:space:]]|$)/ /g' | tr -s '[:space:]' ' ')
set --; while IFS= read -r GSD_W; do [ -z "$GSD_W" ] || set -- "$@" "$GSD_W"; done <<< "$(printf '%s' "$GSD_REST" | tr ' ' '\n')"
while [ $# -gt 0 ]; do case "$1" in -*) shift;; *) break;; esac; done
GSD_AFTER=$(printf '%s' "${1-}" | tr -d "\"'"); [ $# -gt 0 ] && shift
GSD_DESC="$*"
INIT=$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "$GSD_AFTER")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
```

Check `roadmap_exists` from init JSON. If false:
```
ERROR: No roadmap found (.planning/ROADMAP.md)
```
Exit.
</step>

<step name="insert_phase">
**Delegate the phase insertion to `gsd_run query phase.insert`:**

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
case " $GSD_ARGS " in *[[:space:]]--ws=[[:space:]]*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | sed -E -e 's/(^|[[:space:]])["'\'']--ws(=[A-Za-z0-9._-]*)?["'\'']([[:space:]]|$)/\1--ws\2\3/g' -e 's/(^|[[:space:]])--ws=/\1--ws /g' | tr '\t' ' ')
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
case " $GSD_ARGS " in *[[:space:]]--ws[[:space:]]*) [ -n "$GSD_WS" ] || { echo "ERROR: --ws needs a workstream name" >&2; exit 1; };; esac
GSD_SIB=; case " $GSD_ARGS " in *[[:space:]]--sibling[[:space:]]*) GSD_SIB=--sibling; GSD_ARGS=$(printf '%s\n' "$GSD_ARGS" | sed -E -e ':a' -e 's/(^|[[:space:]])--sibling([[:space:]]|$)/ /' -e 'ta');; esac
# #5961: one split of the typed arguments (after-phase, then description); leading flags and a quoted after-phase are dropped.
GSD_REST=$(printf '%s\n' "$GSD_ARGS" | sed -E 's/(^|[[:space:]])--ws[[:space:]]+["'\'']?[A-Za-z0-9][A-Za-z0-9._-]*["'\'']?([[:space:]]|$)/ /g' | tr -s '[:space:]' ' ')
set --; while IFS= read -r GSD_W; do [ -z "$GSD_W" ] || set -- "$@" "$GSD_W"; done <<< "$(printf '%s' "$GSD_REST" | tr ' ' '\n')"
while [ $# -gt 0 ]; do case "$1" in -*) shift;; *) break;; esac; done
GSD_AFTER=$(printf '%s' "${1-}" | tr -d "\"'"); [ $# -gt 0 ] && shift
GSD_DESC="$*"
[ -n "$GSD_AFTER" ] && [ -n "$GSD_DESC" ] || { echo "ERROR: Both phase number and description required" >&2; exit 1; }
RESULT=$(gsd_run query phase.insert ${GSD_WS:+--ws=${GSD_WS##* }} "$GSD_AFTER" ${GSD_SIB:+--sibling} "$GSD_DESC") || { printf '%s\n' "$RESULT" >&2; exit 1; }
printf '%s\n' "$RESULT"
```

The CLI handles:
- Verifying target phase exists in ROADMAP.md
- Calculating next decimal phase number (checking existing decimals on disk; nested by default, parent level with `--sibling`; bracket phase ids refuse the nested form after a decimal phase)
- Generating slug from description
- Creating the phase directory (`{planning_root}/phases/{N.M}-{slug}/`) (`{planning_root}`: the active scope's root, from `planning.inspect`)
- Inserting the phase entry into ROADMAP.md after the target phase with (INSERTED) marker

If the step exits non-zero, print its error and stop; run no later step. Otherwise extract from result: `phase_number`, `after_phase`, `name`, `slug`, `directory`.
</step>

<step name="update_project_state">
Update STATE.md to reflect the inserted phase via SDK handlers (never raw
`Edit`/`Write` — projects may ship a `protect-files.sh` PreToolUse hook that
blocks direct STATE.md writes):

`init_context` already stops on a `--ws` without a workstream name. The fences in this step do not repeat that check.

1. Update STATE.md's next-phase pointer(s) to the newly inserted phase
   `{decimal_phase}`:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | sed -E -e 's/(^|[[:space:]])["'\'']--ws(=[A-Za-z0-9._-]*)?["'\'']([[:space:]]|$)/\1--ws\2\3/g' -e 's/(^|[[:space:]])--ws=/\1--ws /g' | tr '\t' ' ')
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
gsd_run query state.patch ${GSD_WS:+--ws=${GSD_WS##* }} '{"Current Phase":"{decimal_phase}","Next recommended run":"/gsd:plan-phase {decimal_phase}'"${GSD_WS:+ $GSD_WS}"'"}'
```

(Adjust field names to whatever pointers STATE.md exposes — the handler
reports which fields it matched.)

2. Append a Roadmap Evolution entry via the dedicated handler. It creates the
   `### Roadmap Evolution` subsection under `## Accumulated Context` if missing
   and dedupes identical entries:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | sed -E -e 's/(^|[[:space:]])["'\'']--ws(=[A-Za-z0-9._-]*)?["'\'']([[:space:]]|$)/\1--ws\2\3/g' -e 's/(^|[[:space:]])--ws=/\1--ws /g' | tr '\t' ' ')
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
GSD_ARGS=$(printf '%s\n' "$GSD_ARGS" | sed -E -e ':a' -e 's/(^|[[:space:]])--sibling([[:space:]]|$)/ /' -e 'ta')
# #6195: the typed description reaches --note as a variable, never as model-filled text inside double quotes.
GSD_REST=$(printf '%s\n' "$GSD_ARGS" | sed -E 's/(^|[[:space:]])--ws[[:space:]]+["'\'']?[A-Za-z0-9][A-Za-z0-9._-]*["'\'']?([[:space:]]|$)/ /g' | tr -s '[:space:]' ' ')
set --; while IFS= read -r GSD_W; do [ -z "$GSD_W" ] || set -- "$@" "$GSD_W"; done <<< "$(printf '%s' "$GSD_REST" | tr ' ' '\n')"
while [ $# -gt 0 ]; do case "$1" in -*) shift;; *) break;; esac; done
GSD_AFTER=$(printf '%s' "${1-}" | tr -d "\"'"); [ $# -gt 0 ] && shift
GSD_DESC="$*"
gsd_run query state.add-roadmap-evolution ${GSD_WS:+--ws=${GSD_WS##* }} \
  --phase "{decimal_phase}" \
  --action inserted \
  --after "$GSD_AFTER" \
  --note "$GSD_DESC" \
  --urgent
```

Expected response shape: `{ added: true, entry: "- Phase ... (URGENT)" }`
(or `{ added: false, reason: "duplicate", entry: ... }` on replay).
</step>

<step name="verify_result">
Read the result back before reporting success (#6506). A matched-field list shows what was touched, not
whether the values are right. Read ROADMAP.md and STATE.md under `{planning_root}` and confirm:

1. The checklist, the Progress table and the `Phases execute in numeric order:` line each include
   `{decimal_phase}`. When the `phase.insert` response carries `progress_table` or `execution_order` as
   `"not updated"`, edit ROADMAP.md to add the table row or the order entry, then read again.
2. STATE.md holds what `state.patch` was given: the `Current Phase` pointer is `{decimal_phase}` and
   `current_phase_name` is the inserted description, not text from a status note. Any field the response lists
   under `failed` comes with a `reasons` entry; follow it (for example patch the body field it names).
3. The `Depends on` line of the phase that now follows `{decimal_phase}` still makes sense with the new phase in front of it; tell
   the user which phases to review.

Report a mismatch in the summary. Never report "Roadmap updated" or "Project state updated" without this check.
</step>

<step name="completion">
Present completion summary:

```
Phase {decimal_phase} inserted after Phase {after_phase}:
- Description: {description}
- Directory: .planning/phases/{decimal-phase}-{slug}/
- Status: Not planned yet
- Marker: (INSERTED) - indicates urgent work

Roadmap updated: .planning/ROADMAP.md
Project state updated: .planning/STATE.md

---

## Next Up

**Phase {decimal_phase}: {description}** -- urgent insertion

`/clear` then:

`/gsd:plan-phase {decimal_phase} ${GSD_WS}`

---

**Also available:**
- Review insertion impact: Check if the dependencies of the phase that now follows {decimal_phase} still make sense
- Review roadmap

---
```
</step>

</process>

<anti_patterns>

- Don't use this for planned work at end of milestone (use /gsd:phase without --insert)
- Don't insert before Phase 1 (decimal 0.1 makes no sense)
- Don't renumber existing phases
- Don't modify the target phase content
- Don't create plans yet (that's /gsd:plan-phase)
- Don't commit changes (user decides when to commit)
</anti_patterns>

<success_criteria>
Phase insertion is complete when:

- [ ] `gsd_run query phase.insert` executed successfully
- [ ] Phase directory created
- [ ] Roadmap updated with new phase entry (includes "(INSERTED)" marker)
- [ ] `: "${GSD_WS?}"; gsd_run query state.add-roadmap-evolution ... ${GSD_WS:+--ws=${GSD_WS##* }}` returned `{ added: true }` or `{ added: false, reason: "duplicate" }`
- [ ] `gsd_run query state.patch` returned matched next-phase pointer field(s)
- [ ] ROADMAP.md and STATE.md were read back: checklist, Progress table and execution order include the phase, the STATE.md values are the ones passed, and the following phase's `Depends on` was reviewed
- [ ] User informed of next steps and dependency implications
</success_criteria>
