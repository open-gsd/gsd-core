@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Add a new integer phase to the end of the current milestone in the roadmap. Automatically calculates next phase number, creates phase directory, and updates roadmap structure.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="parse_arguments">
Parse the command arguments:
- All arguments except `--ws <name>` become the phase description
- Example: `/gsd:phase "Add authentication"` → description = "Add authentication"
- Example: `/gsd:phase "Fix critical performance issues"` → description = "Fix critical performance issues"

If no arguments provided:

```
ERROR: Phase description required
Usage: /gsd:phase "<description>"
Example: /gsd:phase "Add authentication system"
```

Exit.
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
INIT=$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "0")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
```

Check `roadmap_exists` from init JSON. If false:
```
ERROR: No roadmap found (.planning/ROADMAP.md)
Run /gsd:new-project to initialize.
```
Exit.
</step>

<step name="add_phase">
**Delegate the phase addition to `gsd_run query phase.add`:**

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
# The description is the typed text without --ws <name> and without one pair of enclosing quotes.
GSD_DESC=$(printf '%s\n' "$GSD_ARGS" | sed -E 's/(^|[[:space:]])--ws[[:space:]]+["'\'']?[A-Za-z0-9][A-Za-z0-9._-]*["'\'']?([[:space:]]|$)/ /g' | tr -s '[:space:]' ' ' | sed -E -e 's/^ //' -e 's/ $//' -e 's/^"([^"]*)"$/\1/' -e "s/^'([^']*)'\$/\1/")
# A --ws typed inside enclosing quotes leaves one without its pair: drop it, but only when the typed text had both.
[ -z "$GSD_WS" ] || case "$GSD_ARGS" in '"'*'"') GSD_DESC=$(printf '%s\n' "$GSD_DESC" | sed -E -e 's/^"([^"]*)$/\1/' -e 's/^([^"]*)"$/\1/') ;; "'"*"'") GSD_DESC=$(printf '%s\n' "$GSD_DESC" | sed -E -e "s/^'([^']*)\$/\1/" -e "s/^([^']*)'\$/\1/") ;; esac
[ -n "$GSD_DESC" ] || { echo "ERROR: Phase description required" >&2; exit 1; }
RESULT=$(gsd_run query phase.add ${GSD_WS:+--ws=${GSD_WS##* }} "$GSD_DESC") || { printf '%s\n' "$RESULT" >&2; exit 1; }
printf '%s\n' "$RESULT"
```

The CLI handles:
- Finding the highest existing integer phase number
- Calculating next phase number (max + 1)
- Generating slug from description
- Creating the phase directory (`{planning_root}/phases/{NN}-{slug}/`) (`{planning_root}`: the active scope's root, from `planning.inspect`)
- Inserting the phase entry into ROADMAP.md with Goal, Depends on, and Plans sections

The `**Depends on**` line is machine-read: write either `Nothing` with no phase references, or a plain list such as `Phase 4, Phase 5` — rationale belongs in `**Goal:**` or the Overview, not on that line.

If the step exits non-zero, print its error and stop; run no later step. Otherwise extract from result: `phase_number`, `padded`, `name`, `slug`, `directory`.

**If result includes a `warning` field:** the description read as goal-shaped (long and/or multi-sentence) rather than title-shaped, and was written verbatim as the `### Phase N:` header. The phase was still created — surface the warning to the user and suggest a short title with the detail moved to `**Goal:**` in ROADMAP.md.
</step>

<step name="update_project_state">
Append the Roadmap Evolution entry with the handler (never raw `Edit`/`Write` on STATE.md). It creates the section if missing:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | sed -E -e 's/(^|[[:space:]])["'\'']--ws(=[A-Za-z0-9._-]*)?["'\'']([[:space:]]|$)/\1--ws\2\3/g' -e 's/(^|[[:space:]])--ws=/\1--ws /g' | tr '\t' ' ')
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
GSD_DESC=$(printf '%s\n' "$GSD_ARGS" | sed -E 's/(^|[[:space:]])--ws[[:space:]]+["'\'']?[A-Za-z0-9][A-Za-z0-9._-]*["'\'']?([[:space:]]|$)/ /g' | tr -s '[:space:]' ' ' | sed -E -e 's/^ //' -e 's/ $//' -e 's/^"([^"]*)"$/\1/' -e "s/^'([^']*)'\$/\1/")
[ -z "$GSD_WS" ] || case "$GSD_ARGS" in '"'*'"') GSD_DESC=$(printf '%s\n' "$GSD_DESC" | sed -E -e 's/^"([^"]*)$/\1/' -e 's/^([^"]*)"$/\1/') ;; "'"*"'") GSD_DESC=$(printf '%s\n' "$GSD_DESC" | sed -E -e "s/^'([^']*)\$/\1/" -e "s/^([^']*)'\$/\1/") ;; esac
gsd_run query state.add-roadmap-evolution ${GSD_WS:+--ws=${GSD_WS##* }} --phase "{phase_number}" --action added --note "$GSD_DESC"
```
</step>

<step name="completion">
Present completion summary:

```
Phase {N} added to current milestone:
- Description: {description}
- Directory: {directory}/
- Status: Not planned yet

Roadmap updated: {roadmap_path}

---

## ▶ Next Up — [${PROJECT_CODE}] ${PROJECT_TITLE}

**Phase {N}: {description}**

`/clear` then:

`/gsd:plan-phase {N}`

---

**Also available:**
- `/gsd:phase "<description>"` — add another phase
- Review roadmap

---
```
</step>

</process>

<success_criteria>
- [ ] `gsd_run query phase.add` executed successfully
- [ ] Phase directory created
- [ ] Roadmap updated with new phase entry
- [ ] STATE.md updated with roadmap evolution note
- [ ] User informed of next steps
</success_criteria>
