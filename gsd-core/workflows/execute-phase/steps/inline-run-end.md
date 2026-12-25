# End of an inline run (#7387)

Read and follow this fragment from `execute-phase.md` (`check_interactive_mode` or `initialize`), in a run with
`--interactive` or with `COPILOT_SEQUENTIAL`: after the last plan, and at once when the user picks Stop or
stops in the middle of a plan. Start no further plan here and ask the user nothing new.

## Read the index again

The read of `discover_and_group_plans` is old: it predates each SUMMARY this run wrote. Run this block.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
PHASE_NUMBER="{phase_number}"
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo " $GSD_ARGS" | sed -nE 's/.* --ws +["'\'']?([A-Za-z0-9][A-Za-z0-9._-]*).*/--ws \1/p' | head -1)
PLAN_INDEX=$(gsd_run query phase-plan-index ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_NUMBER}") || { echo "FATAL: the phase-plan-index read failed; stop." >&2; exit 1; }
# `@file:<path>` stands for the JSON in that file (an index over 50,000 characters).
if [[ "$PLAN_INDEX" == @file:* ]]; then
  PLAN_INDEX=$(cat "${PLAN_INDEX#@file:}") || { echo "FATAL: the phase-plan-index answer file cannot be read; stop." >&2; exit 1; }
fi
printf '%s' "$PLAN_INDEX" | node -e '
const index = JSON.parse(require("fs").readFileSync(0, "utf8"));
if (index.error !== undefined || !Array.isArray(index.plans) || index.plans.length === 0) process.exit(1);
for (const p of index.plans) {
  if (p.has_summary === true) continue;
  console.log(JSON.stringify({ id: p.id, ready: p.ready, blocked_by: p.blocked_by, unresolved_dependencies: p.unresolved_dependencies, gap_closure: p.gap_closure }));
}
console.log("END OF INCOMPLETE PLANS");
' || { printf '%s\n' "$PLAN_INDEX" >&2; echo "FATAL: the phase-plan-index answer is not a plan index; stop." >&2; exit 1; }
```

A block that fails stops the run with its error: a failed read never counts as nothing left. The same holds
for output without its last line, `END OF INCOMPLETE PLANS`: run the block again with its output sent to a
file and read that file to its end.

## Decide

The incomplete plans are the lines above that line. With `--gaps-only`, keep only those with
`gap_closure: true` (a line with no `gap_closure` key is the same STOP as in `discover_and_group_plans`,
never an empty selection). With `--wave N` too, any incomplete plan of the phase counts, as in
`partial-wave.md`.

**No plan left:** go on to `aggregate_results` and verification as usual (with `--wave`, `partial-wave.md`
follows as in any run).

**Plans left:** this file ends the run, with `--wave` too, and `partial-wave.md` is not read for it. Print
the report below instead of the `aggregate_results` one. Keep the words `Execution Stopped` in English
whatever `response_language` is. Name each incomplete plan with its reason: blocked by halted `{blocked_by}`;
waiting on incomplete predecessors `{unresolved_dependencies}`; ready now because its predecessor finished
in this run; skipped by the user; stopped by the user before or during it; failed; otherwise what kept it
from finishing.

- Do NOT run `verify_phase_goal`, and do NOT mark the phase complete in ROADMAP or STATE.
- Then exit: skip the rest of `execute-phase.md`.
- In the command, `{interactive_flag}` is `--interactive` and `{gaps_flag}` is `--gaps-only` when this run
  had that flag, and nothing otherwise.

```markdown
## Phase {X}: {Name} Execution Stopped

{each incomplete plan id with its reason}

/gsd:execute-phase {phase} {interactive_flag} {gaps_flag} ${GSD_WS}    # Continue
```
