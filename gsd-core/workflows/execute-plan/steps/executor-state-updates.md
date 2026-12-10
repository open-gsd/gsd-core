Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<step name="state_updates">
```bash
# Substitute {timing_phase} and {timing_plan} with JSON string literals for the raw
# phase and plan IDs. CANONICAL_PHASE_ID/CANONICAL_PLAN_ID below are canonical IDs; PHASE_VALUE/PLAN_VALUE
# (where used) retain the raw display values. Never substitute the plan JSON object.
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
# Resolve first; a bad result must leave STATE untouched.
# plan-timing-key:start
canonicalize_timing_id() {
  local raw="$1" segment rest canonical="" digits suffix
  case "$raw" in ''|.*|*.|*..*) printf '%s' "$raw"; return ;; esac
  rest=$raw
  while :; do
    case "$rest" in *.*) segment=${rest%%.*}; rest=${rest#*.} ;; *) segment=$rest; rest= ;; esac
    digits=${segment%%[!0-9]*}
    suffix=${segment#"$digits"}
    if [ -n "$digits" ]; then
      digits=${digits#"${digits%%[!0]*}"}
      segment="${digits:-0}${suffix}"
    fi
    canonical="${canonical}${canonical:+.}${segment}"
    [ -n "$rest" ] || break
  done
  printf '%s' "$canonical"
}
PHASE_JSON=$(cat <<'PLAN!PHASE!5212'
{timing_phase}
PLAN!PHASE!5212
)
PLAN_JSON=$(cat <<'PLAN!NUMBER!5212'
{timing_plan}
PLAN!NUMBER!5212
)
case "$PHASE_JSON:$PLAN_JSON" in *'{'*|*'}'*) echo "ERROR: timing identity contains an unsubstituted placeholder." >&2; exit 1 ;; esac
CANONICAL_PHASE_ID=$(node -e 'const v=JSON.parse(process.argv[1]);if(typeof v!=="string")process.exit(2);process.stdout.write(v)' "$PHASE_JSON") || exit 1
CANONICAL_PLAN_ID=$(node -e 'const v=JSON.parse(process.argv[1]);if(typeof v!=="string")process.exit(2);process.stdout.write(v)' "$PLAN_JSON") || exit 1
PHASE_VALUE=$CANONICAL_PHASE_ID
PLAN_VALUE=$CANONICAL_PLAN_ID
CANONICAL_PHASE_ID=$(canonicalize_timing_id "$CANONICAL_PHASE_ID")
CANONICAL_PLAN_ID=$(canonicalize_timing_id "$CANONICAL_PLAN_ID")
# Anchor at the directory that owns .planning/: its shared Git directory (one marker for every
# worktree), or .planning/ itself when that root has no .git (a sub_repos workspace); a Git failure stops.
TIMING_ROOT=$PWD
while [ ! -d "$TIMING_ROOT/.planning" ] && [ "$TIMING_ROOT" != / ]; do TIMING_ROOT=$(dirname "$TIMING_ROOT"); done
[ -d "$TIMING_ROOT/.planning" ] || TIMING_ROOT=$PWD
# The key also names the active planning scope (workstream/project), relative to .planning so
# every worktree of one scope agrees: concurrent workstreams may share phase and plan numbers.
TIMING_SCOPE=$(gsd_run --cwd "$TIMING_ROOT" query planning.inspect --pick generated_from.planning_root) || exit 1
TIMING_SCOPE=${TIMING_SCOPE##*/.planning}
TIMING_KEY=$(printf '%s\0%s\0%s' "$TIMING_SCOPE" "$CANONICAL_PHASE_ID" "$CANONICAL_PLAN_ID" | git hash-object --stdin) || exit 1
TIMING_DIR=$(gsd_run --cwd "$TIMING_ROOT" query project-context --pick gitCommonDir 2>/dev/null) || { echo "ERROR: git could not resolve the timing directory." >&2; exit 1; }
if [ -z "$TIMING_DIR" ]; then [ ! -e "$TIMING_ROOT/.git" ] || { echo "ERROR: git could not resolve the timing directory." >&2; exit 1; }; TIMING_DIR="$TIMING_ROOT/.planning"; fi
TIMING_FILE="$TIMING_DIR/gsd-plan-timing-$TIMING_KEY"
# plan-timing-key:end
DURATION=$(tail -n 1 "$TIMING_FILE.result") || exit 1
[[ "$DURATION" =~ ^([0-9]+\ min|[0-9]+h\ [0-5]?[0-9]m)$ ]] || { echo "ERROR: cached plan duration is missing or invalid; rerun record_completion_time before STATE updates." >&2; exit 1; }
TASK_COUNT_VALUE=$(cat <<'PLAN!TASKS!5212'
{task_count}
PLAN!TASKS!5212
)
FILE_COUNT_VALUE=$(cat <<'PLAN!FILES!5212'
{file_count}
PLAN!FILES!5212
)
[[ "$TASK_COUNT_VALUE" =~ ^[0-9]+$ && "$FILE_COUNT_VALUE" =~ ^[0-9]+$ ]] || { echo "ERROR: plan task/file counts are missing or invalid; provide the measured counts before STATE updates." >&2; exit 1; }

gsd_run query state.advance-plan
gsd_run query state.update-progress
gsd_run query state.record-metric \
  --phase "$PHASE_VALUE" --plan "$PLAN_VALUE" --duration "${DURATION}" \
  --tasks "$TASK_COUNT_VALUE" --files "$FILE_COUNT_VALUE"

# Add decisions from the just-written SUMMARY without inheriting a shell array.
SUMMARY_PATH=$(cat <<'PLAN!SUMMARY!5212'
{summary_path}
PLAN!SUMMARY!5212
)
if [ -n "$SUMMARY_PATH" ]; then
  DECISIONS_JSON=$(gsd_run query summary-extract "$SUMMARY_PATH" --fields decisions) || exit 1
  DECISION_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gsd-plan-decisions.XXXXXX") || exit 1
  trap 'rm -rf -- "$DECISION_DIR"' EXIT
  printf '%s' "$DECISIONS_JSON" | DECISION_DIR="$DECISION_DIR" node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const rows = [];
    for (const [index, decision] of (input.decisions || []).entries()) {
      const summary = path.join(process.env.DECISION_DIR, String(index) + ".summary");
      const rationale = path.join(process.env.DECISION_DIR, String(index) + ".rationale");
      fs.writeFileSync(summary, String(decision.summary || ""));
      if (decision.rationale) fs.writeFileSync(rationale, String(decision.rationale));
      rows.push(summary + "\t" + (decision.rationale ? rationale : "-"));
    }
    fs.writeFileSync(path.join(process.env.DECISION_DIR, "manifest"), rows.join("\n") + (rows.length ? "\n" : ""));
  ' || exit 1
  while IFS="$(printf '\t')" read -r summary_file rationale_file; do
    [ -n "$summary_file" ] || continue
    if [ "$rationale_file" = "-" ]; then
      gsd_run query state.add-decision --phase "$PHASE_VALUE" --summary-file "$summary_file"
    else
      gsd_run query state.add-decision --phase "$PHASE_VALUE" --summary-file "$summary_file" --rationale-file "$rationale_file"
    fi
  done < "$DECISION_DIR/manifest"
  rm -rf -- "$DECISION_DIR"
  trap - EXIT
fi

gsd_run query state.record-session \
  --stopped-at "Completed ${PHASE_VALUE}-${PLAN_VALUE}-PLAN.md" --resume-file "None"
```
</step>
