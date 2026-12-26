@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Auto-fix issues from REVIEW.md. Validates phase, checks config gate, verifies REVIEW.md exists and has fixable issues, spawns gsd-code-fixer agent, handles --auto iteration loop (capped at 3), commits REVIEW-FIX.md once at the end, and presents results.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<available_agent_types>
- gsd-code-fixer: Applies fixes to code review findings
- gsd-code-reviewer: Reviews source files for bugs and issues
</available_agent_types>

<process>

<step name="initialize">
Parse arguments and load project state:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
PHASE_ARG="${1}"
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
INIT=$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_ARG}")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
AGENT_SKILLS_FIXER=$(gsd_run query agent-skills gsd-code-fixer ${GSD_WS:+--ws=${GSD_WS##* }})
AGENT_SKILLS_REVIEWER=$(gsd_run query agent-skills gsd-code-reviewer ${GSD_WS:+--ws=${GSD_WS##* }})
# #2072: resolve the routed models so model_overrides / models.<phaseType> are honored
# (gsd-code-reviewer → "verification", gsd-code-fixer → "execution"); thread them below.
REVIEWER_MODEL=$(gsd_run query resolve-model gsd-code-reviewer --raw)
FIXER_MODEL=$(gsd_run query resolve-model gsd-code-fixer --raw)
N=$(gsd_run query roadmap.get-phase ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_ARG}" --pick phase_name)
[ -n "$N" ] || N=$(gsd_run query find-phase ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_ARG}" --pick phase_name)
PHASE_NAME_FILE=$(mktemp) && printf '%s' "$N" >"$PHASE_NAME_FILE" && echo "PHASE_NAME_FILE=$PHASE_NAME_FILE"
```

Parse from init JSON: `phase_found`, `phase_dir` as `PHASE_DIR`, `phase_number` as `PHASE_NUMBER`, `phase_name`, `padded_phase` as `PADDED_PHASE`, `commit_docs` as `COMMIT_DOCS`. Write these values into each block that reads them: no shell variable survives a block. Set `PHASE_NAME_FILE` to the printed path.

**Input sanitization (defense-in-depth):**
```bash
# Validate PADDED_PHASE matches the canonical phase-number grammar (src/phase-id.cts): digits,
# an optional single uppercase letter, then dotted segments (e.g., "02", "03.1", "23.1.2", "12A")
if ! [[ "$PADDED_PHASE" =~ ^[0-9]+[A-Z]?(\.[0-9]+)*$ ]]; then
  echo "Error: Invalid phase number format: '${PADDED_PHASE}'. Expected digits with an optional letter suffix (e.g., 02, 03.1, 23.1.2, 12A)."
  # Exit workflow
fi
```

**Phase validation (before config gate):** `REVIEW_PATH` is not known yet, so this exit has no
lane evidence to remove.
If `phase_found` is false, report error and exit:
```
Error: Phase ${PHASE_ARG} not found. Run /gsd:progress to see available phases.
```

This runs BEFORE config gate check so user errors are surfaced immediately regardless of config state.

Parse optional flags from $ARGUMENTS:

```bash
FIX_ALL=false
AUTO_MODE=false
for arg in "$@"; do
  if [[ "$arg" == "--all" ]]; then FIX_ALL=true; fi
  if [[ "$arg" == "--auto" ]]; then AUTO_MODE=true; fi
done
```

Compute scope variable:

```bash
if [ "$FIX_ALL" = "true" ]; then
  FIX_SCOPE="all"
else
  FIX_SCOPE="critical_warning"
fi
```

Compute review and fix report paths:

```bash
REVIEW_PATH="${PHASE_DIR}/${PADDED_PHASE}-REVIEW.md"
FIX_REPORT_PATH="${PHASE_DIR}/${PADDED_PHASE}-REVIEW-FIX.md"
for _s in REVIEW REVIEW-FIX REVIEW-FIX.previous REVIEW-CARRIED REVIEW.iter2 REVIEW.iter3 REVIEW-FIX.iter2 REVIEW-FIX.iter3; do
  _f="${PHASE_DIR}/${PADDED_PHASE}-$_s.md"
  [ ! -L "$_f" ] || { echo "Error: $_f is a link. Remove the link and run again."; gsd_run lane-evidence-clear "$REVIEW_PATH" || true; exit 1; }
done
```
</step>

<step name="check_config_gate">
Check if code review is active via `workflow.code_review` (the capability's on/off toggle — independent of `workflow.code_review_point`, the loop-point selector; a manual invocation must work regardless of which automatic point is currently configured):

```bash
CODE_REVIEW_ENABLED=$(gsd_run query config-get workflow.code_review --raw 2>/dev/null || echo "true")
```

If `CODE_REVIEW_ENABLED` is not `"true"`:
```
Code review fix skipped (code-review capability inactive)
```
Remove the spent lane evidence (#5019), then exit workflow:
```bash
gsd_run lane-evidence-clear "$REVIEW_PATH" || true
```

Default is active (`workflow.code_review` schema default is `true`) — only skip when explicitly disabled. This check runs AFTER phase validation so invalid phase errors are shown first.
</step>

<step name="check_review_exists">
Verify that REVIEW.md exists:

```bash
if [ ! -f "${REVIEW_PATH}" ]; then
  echo "Error: No REVIEW.md found for Phase ${PHASE_ARG}. Run /gsd:code-review ${PHASE_ARG} first."
  # #5019: spent lane evidence goes before the exit
  gsd_run lane-evidence-clear "$REVIEW_PATH" || true
  exit 1
fi
```

Do NOT auto-run code-review. Require explicit user action to ensure review intent is clear.
</step>

<step name="check_review_status">
Parse REVIEW.md frontmatter to check status and extract context for --auto loop:

```bash
# Parse status field
REVIEW_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
  const fs = require('fs');
  const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
  const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (match && /status:\s*(\S+)/.test(match[1])) {
    console.log(match[1].match(/status:\s*(\S+)/)[1]);
  } else {
    console.log('unknown');
  }
" 2>/dev/null)
```

If status is "clean" or "skipped" (#6699):
```bash
EARLIER_IDS=$(gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope "$FIX_SCOPE" --format ids) || { echo "Error: review history unreadable; not exiting clean." >&2; gsd_run lane-evidence-clear "$REVIEW_PATH" || true; exit 1; }
echo "earlier_open_ids: ${EARLIER_IDS:-none}"
```
Take the exit below only when that exited 0 and echoed `earlier_open_ids: none`; with ids go on to spawn_fixer:
```
No issues to fix in Phase ${PHASE_ARG} REVIEW.md (status: ${REVIEW_STATUS}).
```
Remove the spent lane evidence (#5019), then exit workflow:
```bash
gsd_run lane-evidence-clear "$REVIEW_PATH" || true
```

If status is "unknown":
```
Warning: Could not parse REVIEW.md status. Proceeding with fix attempt.
```

Extract review depth for --auto re-review:

```bash
REVIEW_DEPTH=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
  const fs = require('fs');
  const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
  const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (match && /depth:\s*(\S+)/.test(match[1])) {
    console.log(match[1].match(/depth:\s*(\S+)/)[1]);
  } else {
    console.log('standard');
  }
" 2>/dev/null)
```

Extract original review file list for --auto re-review scope persistence:

```bash
# Extract review file list — portable bash 3.2+ (no mapfile, handles spaces in paths)
REVIEW_FILES_ARRAY=()
while IFS= read -r line; do
  [ -n "$line" ] && REVIEW_FILES_ARRAY+=("$line")
done < <(REVIEW_PATH="${REVIEW_PATH}" node -e "
  const fs = require('fs');
  const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
  const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (match) {
    const fm = match[1];
    // Try YAML array format: files_reviewed_list: [file1, file2]
    const bracketMatch = fm.match(/files_reviewed_list:\s*\[([^\]]+)\]/);
    if (bracketMatch) {
      bracketMatch[1].split(',').map(f => f.trim()).filter(Boolean).forEach(f => console.log(f));
    } else {
      // Try YAML list format: files_reviewed_list:\n  - file1\n  - file2
      let inList = false;
      for (const line of fm.split('\n')) {
        if (/files_reviewed_list:/.test(line)) { inList = true; continue; }
        if (inList && /^\s+-\s+(.+)/.test(line)) { console.log(line.match(/^\s+-\s+(.+)/)[1].trim()); }
        else if (inList && /^\S/.test(line)) { break; }
      }
    }
  }
" 2>/dev/null)
```

If REVIEW.md contains a `files_reviewed_list` frontmatter field, use that as the re-review scope. If not present, fall back to re-reviewing the full phase (same behavior as initial code-review).
</step>

<step name="spawn_fixer">
Spawn the gsd-code-fixer agent with config (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze):

```bash
# Build config for agent
echo "Applying fixes from ${REVIEW_PATH}..."
echo "Fix scope: ${FIX_SCOPE}"
CARRIED_PATH=$(gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope "$FIX_SCOPE" --format carried --carried-out "${PHASE_DIR}/${PADDED_PHASE}-REVIEW-CARRIED.md") || { gsd_run lane-evidence-clear "$REVIEW_PATH" || true; exit 1; }
echo "carried_findings_path: ${CARRIED_PATH:-none}"
# #7304: an older report must not prove this pass.
PREV="${FIX_REPORT_PATH%.md}.previous.md"
if [ -f "$FIX_REPORT_PATH" ] && { [ -d "$PREV" ] || ! mv -f "$FIX_REPORT_PATH" "$PREV"; }; then
  echo "Error: cannot move the earlier REVIEW-FIX.md aside; no fix was attempted. Run the Agent-failure removal fence, then exit." >&2
  { gsd_run lane-evidence-clear "$REVIEW_PATH" || true; exit 1; }
fi
```

Use Agent() to spawn agent (`{CARRIED_PATH}` = the echoed path; `none`: drop its two lines):

<!-- #2508 runtime-aware-dispatch -->

> **Runtime-aware dispatch (#2508 Phase 4).** GSD workflows dispatch specialized subagents by role. Before dispatching on a built-in-only runtime (kimi-code — three built-ins only), resolve the role to a built-in via `gsd_run query resolve-dispatch-type --requested <role> --raw`. On named-dispatch runtimes (Claude/OpenCode/…) the role is returned unchanged; on kimi-code it maps to `coder`/`explore`/`plan` by role-suffix. The persona rides `${AGENT_SKILLS_<ROLE>}` (Phase 3) regardless. See @gsd-core/references/runtime-aware-dispatch.md.

<!-- #2517 model-omit-on-inherit -->

> **Model omission (#2517).** Omit the `model` parameter entirely when the value it would carry (`FIXER_MODEL`, `REVIEWER_MODEL`) is `"inherit"` or empty. An empty value 404s on runtimes without native tier aliases — the default on non-Claude runtimes. Omitting it inherits the orchestrator's model. See @gsd-core/references/model-profile-resolution.md.

```text
Agent(subagent_type="gsd-code-fixer", model="{FIXER_MODEL}", prompt="
<required_reading>
${REVIEW_PATH}
{CARRIED_PATH}
</required_reading>

<config>
phase_dir: ${PHASE_DIR}
padded_phase: ${PADDED_PHASE}
review_path: ${REVIEW_PATH}
carried_findings_path: {CARRIED_PATH}
fix_scope: ${FIX_SCOPE}
fix_report_path: ${FIX_REPORT_PATH}
iteration: 1
</config>

Read REVIEW.md findings, apply fixes, commit each atomically, write REVIEW-FIX.md. Do NOT commit REVIEW-FIX.md (orchestrator handles that).
${AGENT_SKILLS_FIXER}")
```
```bash
[ -n "${PHASE_DIR}" ] && [ -n "${PADDED_PHASE}" ] && rm -f "${PHASE_DIR}/${PADDED_PHASE}-REVIEW-CARRIED.md"
```
```bash
if [ -f "$FIX_REPORT_PATH" ]; then rm -f "${FIX_REPORT_PATH%.md}.previous.md"; fi
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

**Agent failure handling:**

If Agent() fails:
```
Error: Code fix agent failed: ${error_message}
```

Remove the spent lane evidence (#5019) and carried file:
```bash
gsd_run lane-evidence-clear "$REVIEW_PATH" || true
[ -n "${PHASE_DIR}" ] && [ -n "${PADDED_PHASE}" ] && rm -f "${PHASE_DIR}/${PADDED_PHASE}-REVIEW-CARRIED.md"
```

Check if FIX_REPORT_PATH exists:
- If yes: "Partial success — some fixes may have been committed."
- If no: "No fixes applied."

Either way:
```
Some fix commits may already exist in git history — check git log for fix(${PADDED_PHASE}) commits.
You can retry with /gsd:code-review ${PHASE_ARG} --fix.
```

With no report, run the first `present_results` fence: it restores an earlier run's report.

Exit workflow (skip auto loop).
</step>

<step name="auto_iteration_loop">
Only runs if AUTO_MODE is true. If AUTO_MODE is false, skip this step entirely.

First read and execute `gsd-core/workflows/code-review/steps/reviewer-rules.md`: it sets
`REVIEWER_CONTRIBUTIONS`, which every re-review prompt below ends with when it is not empty (#6915).

The loop is not one shell command: it exits 70 at each `DISPATCH` line. Make that `Agent()` call
(under the fence), then run the lines after it, keeping the `if`, `while` and `break` conditions.
Each run is a new shell: set the current `ITERATION`, `MAX_ITERATIONS`, `NO_SCOPE_LEFT` and
`REVIEW_FILES_ARRAY` first. The zero-scope check needs no shell function.

ORCHESTRATOR RULE — CODEX RUNTIME: after either `Agent()` call, stop working on this task until the
subagent returns its result: read no more files, edit no code, run no related tests.

```bash
if [ "$AUTO_MODE" = "true" ]; then
  # The initial fix pass is iteration 1; MAX_ITERATIONS counts all passes (-lt).
  ITERATION=1
  MAX_ITERATIONS=3
  # #3190: `cleanup_iteration_backups` owns backup removal (keep/remove from the final REVIEW.md status).

  # #4100: out-of-scope-only findings never reach `clean`; only REVIEW-FIX.md `findings_in_scope` 0
  # proves zero scope; an unusable value keeps looping, a missing report stops below.
  # Written out at both places: no shell function survives Agent().
  NO_SCOPE_LEFT=false
  if awk '{sub(/\r$/,"")} NR==1{if(!/^---$/)exit;next} /^---/{c=1;exit} !n&&/^findings_in_scope:[ \t]*[0-9]+[ \t]*$/{n=1;z=/:[ \t]*0+[ \t]*$/} END{exit !(c&&z)}' 2>/dev/null <"${FIX_REPORT_PATH}"; then
    NO_SCOPE_LEFT=true
    echo "No findings in fix scope (${FIX_SCOPE}) — skipping the re-review loop. Out-of-scope findings remain in ${REVIEW_PATH}."
  fi
  if [ ! -f "${FIX_REPORT_PATH}" ]; then
    NO_SCOPE_LEFT=true # no report: nothing to loop on
    echo "Warning: Iteration 1 fixer failed to produce fix report. Stopping auto-loop."
  fi

  # shellcheck disable=SC2317 # DISPATCH exits on purpose
  while [ "$NO_SCOPE_LEFT" = false ] && [ $ITERATION -lt $MAX_ITERATIONS ]; do
    ITERATION=$((ITERATION + 1))
    
    echo ""
    echo "═══════════════════════════════════════════════════════"
    echo "  --auto: Starting iteration ${ITERATION}/${MAX_ITERATIONS}"
    echo "═══════════════════════════════════════════════════════"
    echo ""
    
    echo "Re-reviewing phase ${PHASE_ARG} at ${REVIEW_DEPTH} depth..."
    
    if [ -f "${REVIEW_PATH}" ]; then
      cp "${REVIEW_PATH}" "${REVIEW_PATH%.md}.iter${ITERATION}.md" 2>/dev/null || true
    fi
    if [ -f "${FIX_REPORT_PATH}" ]; then
      cp "${FIX_REPORT_PATH}" "${FIX_REPORT_PATH%.md}.iter${ITERATION}.md" 2>/dev/null || true
    fi
    
    FILES_CONFIG=""
    if [ ${#REVIEW_FILES_ARRAY[@]} -gt 0 ]; then
      FILES_CONFIG="files:"
      for f in "${REVIEW_FILES_ARRAY[@]}"; do
        FILES_CONFIG="${FILES_CONFIG}
  - ${f}"
      done
    fi
    
    # #6699: the seed spans the `.iterN.md` copies just written
    ID_SEED=$(gsd_run query review.id-seed --phase-dir "$PHASE_DIR" --raw) || ID_SEED=""
    echo "id_seed: ${ID_SEED}"
    # Spawn gsd-code-reviewer agent to re-review (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
    # #5019: re-surface the lane evidence code-review.md persisted; absent => prompt unchanged.
    LANE_EVIDENCE=$(gsd_run lane-evidence-read "$REVIEW_PATH" || true)
    # The prompt below starts with exactly what this prints (nothing: no evidence).
    printf '%s' "$LANE_EVIDENCE"
    EXTERNAL_EVIDENCE_BLOCK=""
    [ -n "$LANE_EVIDENCE" ] && EXTERNAL_EVIDENCE_BLOCK="$LANE_EVIDENCE"$'\n\n'
    echo "DISPATCH gsd-code-reviewer" >&2; exit 70
    
    # Check new REVIEW.md status
    NEW_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
      const fs = require('fs');
      const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
      const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
      if (match && /status:\s*(\S+)/.test(match[1])) {
        console.log(match[1].match(/status:\s*(\S+)/)[1]);
      } else {
        console.log('unknown');
      }
    " 2>/dev/null)
    gsd_run query review.check-ids --phase-dir "$PHASE_DIR" --raw || :
    
    if [ "$NEW_STATUS" = "clean" ]; then
      # Converged: REVIEW.md stays `status: clean`, which `cleanup_iteration_backups` reads.
      echo ""
      EARLIER=$(gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope "$FIX_SCOPE" --fix-report "$FIX_REPORT_PATH" --format summary) || EARLIER="the review history could not be read"
      if [ -z "$EARLIER" ]; then echo "✓ All issues resolved after iteration ${ITERATION}."; else echo "⚠ ${EARLIER}. Re-run /gsd:code-review ${PHASE_ARG} --fix$([ "$FIX_SCOPE" = all ] && echo ' --all')."; fi
      break
    fi
    
    # Still has issues — spawn fixer again (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
    echo "Issues remain. Applying fixes for iteration ${ITERATION}..."
    CARRIED_PATH=$(gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope "$FIX_SCOPE" --fix-report "$FIX_REPORT_PATH" --format carried --carried-out "${PHASE_DIR}/${PADDED_PHASE}-REVIEW-CARRIED.md") || { gsd_run lane-evidence-clear "$REVIEW_PATH" || true; exit 1; }
    echo "carried_findings_path: ${CARRIED_PATH:-none}"
    # {CARRIED_PATH}: as in spawn_fixer (none: drop both lines)
    # #7304: move the report, so a missing one below means this pass wrote none.
    ITER_COPY="${FIX_REPORT_PATH%.md}.iter${ITERATION}.md"
    if [ -d "$ITER_COPY" ] || ! mv -f "${FIX_REPORT_PATH}" "$ITER_COPY"; then
      echo "Error: cannot move REVIEW-FIX.md aside. Stopping."
      [ -n "${PHASE_DIR}" ] && [ -n "${PADDED_PHASE}" ] && rm -f "${PHASE_DIR}/${PADDED_PHASE}-REVIEW-CARRIED.md"
      gsd_run lane-evidence-clear "$REVIEW_PATH" || true
      exit 1
    fi
    echo "DISPATCH gsd-code-fixer" >&2; exit 70
    [ -n "${PHASE_DIR}" ] && [ -n "${PADDED_PHASE}" ] && rm -f "${PHASE_DIR}/${PADDED_PHASE}-REVIEW-CARRIED.md"
    
    # Check if fixer succeeded
    if [ ! -f "${FIX_REPORT_PATH}" ]; then
      echo "Warning: Iteration ${ITERATION} fixer failed to produce fix report. Stopping auto-loop."
      break
    fi
    if awk '{sub(/\r$/,"")} NR==1{if(!/^---$/)exit;next} /^---/{c=1;exit} !n&&/^findings_in_scope:[ \t]*[0-9]+[ \t]*$/{n=1;z=/:[ \t]*0+[ \t]*$/} END{exit !(c&&z)}' 2>/dev/null <"${FIX_REPORT_PATH}"; then
      NO_SCOPE_LEFT=true
      echo ""
      echo "✓ No in-scope findings remain after iteration ${ITERATION} (scope: ${FIX_SCOPE}). Out-of-scope findings remain in ${REVIEW_PATH}."
      break
    fi
  done
  
  # After loop: ITERATION == MAX_ITERATIONS also holds on final-iteration convergence; re-derive it from the review left.
  if [ "$NO_SCOPE_LEFT" = false ] && [ $ITERATION -ge $MAX_ITERATIONS ]; then
    LOOP_END_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
      const fs = require('fs');
      try {
        const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
        const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
        console.log(match && /status:\s*(\S+)/.test(match[1]) ? match[1].match(/status:\s*(\S+)/)[1] : 'unknown');
      } catch (e) { console.log('unknown'); }
    " 2>/dev/null)
    if [ "$LOOP_END_STATUS" = "clean" ]; then
      # SILENT: the break already printed; only the degradation warning is skipped.
      :
    else
      echo ""
      echo "⚠ Reached maximum iterations (${MAX_ITERATIONS}).$([ -f "${FIX_REPORT_PATH}" ] && echo ' Remaining issues documented in REVIEW-FIX.md.')"
    fi
  fi
fi
```

**Re-review dispatch** (every iteration):

```text
Agent(subagent_type="gsd-code-reviewer", model="{REVIEWER_MODEL}", prompt="
${EXTERNAL_EVIDENCE_BLOCK}<config>
depth: ${REVIEW_DEPTH}
phase_dir: ${PHASE_DIR}
review_path: ${REVIEW_PATH}
id_seed: {the id_seed echoed above; omit this line when empty}
${FILES_CONFIG}
</config>

Re-review the phase at ${REVIEW_DEPTH} depth. Write findings to ${REVIEW_PATH}.
Do NOT commit the output — the orchestrator handles that.
${AGENT_SKILLS_REVIEWER}${REVIEWER_CONTRIBUTIONS:+

${REVIEWER_CONTRIBUTIONS}}")
```

**Re-fix dispatch** (`{CARRIED_PATH}` = the echoed path; `none`: drop its two lines):

```text
Agent(subagent_type="gsd-code-fixer", model="{FIXER_MODEL}", prompt="
<required_reading>
${REVIEW_PATH}
{CARRIED_PATH}
</required_reading>

<config>
phase_dir: ${PHASE_DIR}
padded_phase: ${PADDED_PHASE}
review_path: ${REVIEW_PATH}
carried_findings_path: {CARRIED_PATH}
fix_scope: ${FIX_SCOPE}
fix_report_path: ${FIX_REPORT_PATH}
iteration: ${ITERATION}
</config>

Read REVIEW.md findings, apply fixes, commit each atomically, write REVIEW-FIX.md. Do NOT commit REVIEW-FIX.md.
${AGENT_SKILLS_FIXER}")
```

With --auto, read `gsd-core/workflows/code-review-fix/auto-loop-design.md` too.
</step>

<step name="commit_fix_report">
After ALL iterations complete (or single pass in non-auto mode), validate and commit REVIEW-FIX.md:

```bash
HAS_STATUS=invalid
if [ -f "${FIX_REPORT_PATH}" ]; then
  # Validate REVIEW-FIX.md has valid YAML frontmatter with status field
  # #3190: export FIX_REPORT_PATH (the var the body reads), not REVIEW_PATH.
  HAS_STATUS=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e "
    const fs = require('fs');
    const content = fs.readFileSync(process.env.FIX_REPORT_PATH, 'utf-8');
    const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
    if (match && /status:/.test(match[1])) { console.log('valid'); } else { console.log('invalid'); }
  " 2>/dev/null)
  
  if [ "$HAS_STATUS" = "valid" ]; then
    echo "REVIEW-FIX.md created at ${FIX_REPORT_PATH}"
  else
    echo "Warning: REVIEW-FIX.md has invalid frontmatter (no status field). Not committing REVIEW-FIX.md."
    echo "Agent may have produced malformed output. Review manually: ${FIX_REPORT_PATH}"
    # Only when git sees the report.
    FIX_REPORT_DIRTY=$(git status --porcelain -- "${FIX_REPORT_PATH}" 2>/dev/null)
    if [ -n "$FIX_REPORT_DIRTY" ]; then
      echo "The working tree stays dirty: /gsd:ship will ask you to commit or stash until ${FIX_REPORT_PATH} is fixed and committed, or deleted."
    fi
  fi
else
  echo "Warning: REVIEW-FIX.md not found at ${FIX_REPORT_PATH}."
  echo "Agent may have failed before writing report."
  echo "Check git log for any fix(${PADDED_PHASE}) commits that were applied."
fi

if [ "$COMMIT_DOCS" = "true" ]; then
  # #3190: --auto's re-review loop overwrote REVIEW.md each iteration
  # (auto_iteration_loop), but the only prior REVIEW.md commit is the
  # initial code-review pass (iteration-1 content). Stage the converged
  # REVIEW.md alongside REVIEW-FIX.md in this single docs commit so the two
  # committed artifacts agree. Non-auto single-pass runs never rewrite
  # REVIEW.md, so it is left untouched (guarded on AUTO_MODE).
  # #5527: stage REVIEW.md even when the fix report is invalid/missing, else the
  # rewritten tracked REVIEW.md stays dirty. A malformed report is never staged.
  COMMIT_FILES=()
  COMMIT_MSG="docs(${PADDED_PHASE}): update code review report"
  if [ "$HAS_STATUS" = "valid" ]; then
    COMMIT_FILES+=("${FIX_REPORT_PATH}")
    COMMIT_MSG="docs(${PADDED_PHASE}): add code review fix report"
  fi
  if [ "$AUTO_MODE" = "true" ] && [ -f "${REVIEW_PATH}" ]; then
    COMMIT_FILES+=("${REVIEW_PATH}")
  fi
  # #7304: commit a tracked report's removal by the loop, unless present_results restores it.
  REMOVED=()
  if [ "$AUTO_MODE" = "true" ] && [ ! -f "${FIX_REPORT_PATH}" ] && [ ! -f "${FIX_REPORT_PATH%.md}.previous.md" ] &&
    git ls-files --error-unmatch -- "${FIX_REPORT_PATH}" >/dev/null 2>&1; then
    REMOVED=(--files-removed "${FIX_REPORT_PATH}")
  fi
  if [ "${#COMMIT_FILES[@]}" -gt 0 ]; then
    gsd_run query commit "$COMMIT_MSG" --files "${COMMIT_FILES[@]}" ${REMOVED[@]+"${REMOVED[@]}"}
  elif [ "${#REMOVED[@]}" -gt 0 ]; then
    gsd_run query commit "$COMMIT_MSG" --files-removed "${FIX_REPORT_PATH}"
  fi
fi
```

</step>

<step name="record_disposition">
**Reconcile the per-finding disposition ledger, now that REVIEW-FIX.md exists.** Read and execute
`gsd-core/workflows/execute-phase/steps/code-review-disposition.md`. It consumes `PHASE_DIR` and
`PHASE_NUMBER` and derives everything else, and it is advisory throughout: it never blocks.

This is the step's final call site, and without it REQ-REVIEW-10 is unreachable:
`code_review_gate` runs the same step right after review, where no fix report exists yet, so every
row it writes is `open`. `code-review.md` delegates through `code-review/steps/dispatch-fix.md`,
which exits after invoking this workflow, so this call also covers it and a direct invocation.

It runs AFTER `commit_fix_report`, so the report is on disk before the ledger claims anything about
it. It is idempotent: a re-render that changes nothing reports `unchanged` and writes no file.
</step>

<step name="cleanup_iteration_backups">
The `.iterN.md` backup removal below runs only if AUTO_MODE is true. The #5019 lane-evidence removal fence at the end of this step runs whatever AUTO_MODE is.

**Removes the `.iterN.md` scratch — deliberately AFTER `record_disposition`, not at the end of the
loop.** #3190's rule is unchanged: on convergence the backups are spent scratch and go; on degradation
they are retained for post-mortem and, when `COMMIT_DOCS` is true, committed so the tree stays
clean. For the same reason a converged run commits the removal of backups that an earlier degraded
run committed. The timing of the removal changed, and it was load-bearing. This workflow keeps ONE
final version of `REVIEW.md` and `REVIEW-FIX.md` rather than per-iteration copies, so the
backups are the only surviving record of what an earlier iteration fixed — and the re-review drops a
finding once it is fixed, so the final review does not carry it either.

Convergence is re-derived here rather than carried. Shell state does not survive the loop's fence, so
a flag set there would be gone by this step — and once nothing in the loop consumed it, keeping it
would have left a variable set in one place and read in none. The loop breaks on exactly one
condition that counts as convergence, a re-review returning clean, and that leaves `REVIEW.md` at
`status: clean`: the final review's status IS the converged case. Its other stop, nothing left in
fix scope (#4100), leaves out-of-scope findings in a non-clean review, so the backups are kept. Hitting `MAX_ITERATIONS` leaves the last re-review non-clean,
and the backups are kept.

```bash
if [ "$AUTO_MODE" = "true" ]; then
  FINAL_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
    const fs = require('fs');
    try {
      const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
      const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
      console.log(match && /status:\s*(\S+)/.test(match[1]) ? match[1].match(/status:\s*(\S+)/)[1] : 'unknown');
    } catch (e) { console.log('unknown'); }
  " 2>/dev/null)
  # zsh-safe nullglob: the #2962 idiom (complete-milestone.md), each half behind `|| true` so the
  # other shell's missing builtin cannot abort a `set -e` caller; the caller's setting is restored.
  NG_WAS_SET=false; { shopt -q nullglob || [[ -o NULL_GLOB ]]; } 2>/dev/null && NG_WAS_SET=true
  shopt -s nullglob 2>/dev/null || true; setopt NULL_GLOB 2>/dev/null || true
  # A backup is exactly <stem>.iter<digits>.md, the name auto_iteration_loop writes; the glob also
  # takes .iter2-notes.md. Same rule in execute-phase/steps/code-review-disposition.md.
  BACKUP_FILES=()
  for _f in "${REVIEW_PATH%.md}".iter[0-9]*.md "${FIX_REPORT_PATH%.md}".iter[0-9]*.md; do
    _n=${_f##*/}; _n=${_n#*.iter}; _n=${_n%.md}
    case "$_n" in ''|*[!0-9]*) ;; *) BACKUP_FILES+=("$_f") ;; esac
  done
  [ "$NG_WAS_SET" = true ] || shopt -u nullglob 2>/dev/null || unsetopt NULL_GLOB 2>/dev/null || :
  # #5506: with COMMIT_DOCS=true the retained backups, and the removal of committed ones, are
  # committed so the tree stays clean. Untracked backups are only deleted.
  COMMIT_BACKUPS=()
  # Anything but a proven-clean final review RETAINS the backups. An unreadable or unparseable
  # review is not evidence of convergence, and retaining costs a few scratch files where deleting
  # costs the post-mortem trail the retention rule exists for.
  if [ "$FINAL_STATUS" = "clean" ]; then
    # Converged: the backups are spent scratch and go.
    if [ "${#BACKUP_FILES[@]}" -gt 0 ]; then
      if [ "$COMMIT_DOCS" = "true" ]; then
        for _f in "${BACKUP_FILES[@]}"; do
          if git ls-files --error-unmatch -- "$_f" >/dev/null 2>&1; then COMMIT_BACKUPS+=("$_f"); fi
        done
      fi
      rm -f "${BACKUP_FILES[@]}" 2>/dev/null || true
    fi
    BACKUP_ACTION="remove spent"
    BACKUP_HINT="the files are already deleted, so commit the removal yourself"
    BACKUP_HINT="$BACKUP_HINT (git add -u -- <the listed files>)"
    BACKUP_SKIP_HINT=" — $BACKUP_HINT"
  else
    echo "Iteration backups retained (final review status: ${FINAL_STATUS}) — post-mortem trail."
    if [ "$COMMIT_DOCS" = "true" ] && [ "${#BACKUP_FILES[@]}" -gt 0 ]; then
      COMMIT_BACKUPS=("${BACKUP_FILES[@]}")
    fi
    BACKUP_ACTION="retain"
    BACKUP_HINT="a rejected commit can leave them staged (git restore --staged)"
    BACKUP_SKIP_HINT=""
  fi
  # The guard is load-bearing: `query commit` given no path commits all of .planning/.
  if [ "${#COMMIT_BACKUPS[@]}" -gt 0 ]; then
    # --raw prints the hash, "committed", "nothing", "skipped" or "failed"; a policy skip exits 0,
    # so judge by output. A removal uses --files-removed, a retain --files.
    if [ "$FINAL_STATUS" = "clean" ]; then
      BACKUP_COMMIT=$(gsd_run query commit \
        "docs(${PADDED_PHASE}): ${BACKUP_ACTION} code review iteration backups" \
        --files-removed "${COMMIT_BACKUPS[@]}" --raw) || BACKUP_COMMIT=failed
    else
      BACKUP_COMMIT=$(gsd_run query commit \
        "docs(${PADDED_PHASE}): ${BACKUP_ACTION} code review iteration backups" \
        --files "${COMMIT_BACKUPS[@]}" --raw) || BACKUP_COMMIT=failed
    fi
    case "$BACKUP_COMMIT" in
      nothing|committed) ;; # unchanged, or committed without a hash
      skipped)
        echo "Note: commit skipped by the commit_docs policy (per-phase override or" \
          "gitignored .planning); iteration backups not committed:" \
          "$(printf '%q ' "${COMMIT_BACKUPS[@]}")${BACKUP_SKIP_HINT}" ;;
      ''|*[!0-9a-f]*)
        echo "Warning: iteration backup commit failed (${BACKUP_COMMIT:-no output});" \
          "${BACKUP_HINT}: $(printf '%q ' "${COMMIT_BACKUPS[@]}")" ;;
    esac
  fi
fi
```

**#5019 lane-evidence removal:** the evidence is spent once the loop ends, converged or not. The
early exits above remove it where they exit; this fence covers the end of the run (no state: a no-op).

```bash
gsd_run lane-evidence-clear "$REVIEW_PATH" || true
```
</step>

<step name="present_results">
Parse REVIEW-FIX.md frontmatter and present formatted summary to user.

First check if fix report exists:

```bash
if [ ! -f "${FIX_REPORT_PATH}" ]; then
  echo ""
  echo "═══════════════════════════════════════════════════════════════"
  echo ""
  echo "  ⚠ No fix report generated"
  echo ""
  echo "───────────────────────────────────────────────────────────────"
  echo ""
  echo "The fixer agent may have failed before completing."
  echo "Check git log for any fix(${PADDED_PHASE}) commits."
  echo ""
  PREV="${FIX_REPORT_PATH%.md}.previous.md"
  if [ -f "$PREV" ] && mv -f "$PREV" "$FIX_REPORT_PATH"; then
    echo "${FIX_REPORT_PATH} is from an earlier run."
    echo ""
  else
    LAST=""
    for _n in 3 2; do
      _f="${FIX_REPORT_PATH%.md}.iter${_n}.md"
      if [ -f "$_f" ] && { [ -z "$LAST" ] || [ "$_f" -nt "$LAST" ]; }; then LAST=$_f; fi
    done
    [ -z "$LAST" ] || printf 'Latest saved report (may be from an earlier run): %s\n\n' "$LAST"
  fi
  echo "Retry: /gsd:code-review ${PHASE_ARG} --fix"
  echo ""
  echo "═══════════════════════════════════════════════════════════════"
  exit 1
fi
```

Extract frontmatter fields:

```bash
# Extract only the YAML frontmatter block (between first two --- lines)
# #3190: export FIX_REPORT_PATH (the var the body reads), not REVIEW_PATH.
FIX_FRONTMATTER=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e "
  const fs = require('fs');
  const content = fs.readFileSync(process.env.FIX_REPORT_PATH, 'utf-8');
  const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (match) process.stdout.write(match[1]);
" 2>/dev/null)

# Parse fields from frontmatter only (not full file)
FIX_STATUS=$(echo "$FIX_FRONTMATTER" | grep "^status:" | cut -d: -f2 | xargs)
FINDINGS_IN_SCOPE=$(echo "$FIX_FRONTMATTER" | grep "^findings_in_scope:" | cut -d: -f2 | xargs)
FIXED_COUNT=$(echo "$FIX_FRONTMATTER" | grep "^fixed:" | cut -d: -f2 | xargs)
SKIPPED_COUNT=$(echo "$FIX_FRONTMATTER" | grep "^skipped:" | cut -d: -f2 | xargs)
ITERATION_COUNT=$(echo "$FIX_FRONTMATTER" | grep "^iteration:" | cut -d: -f2 | xargs)
```

Display formatted inline summary:

```bash
echo ""
echo "═══════════════════════════════════════════════════════════════"
echo ""
PHASE_NAME=$(cat -- "${PHASE_NAME_FILE}") && rm -f -- "${PHASE_NAME_FILE}"
echo "  Code Review Fix Complete: Phase ${PHASE_NUMBER} (${PHASE_NAME})"
echo ""
echo "───────────────────────────────────────────────────────────────"
echo ""
echo "  Fix Scope:       ${FIX_SCOPE}"
echo "  Findings:        ${FINDINGS_IN_SCOPE}"
echo "  Fixed:           ${FIXED_COUNT}"
echo "  Skipped:         ${SKIPPED_COUNT}"
if [ "$AUTO_MODE" = "true" ]; then
  echo "  Iterations:      ${ITERATION_COUNT}"
fi
echo "  Status:          ${FIX_STATUS}"
echo ""
echo "───────────────────────────────────────────────────────────────"
echo ""
```

If status is "all_fixed":
```bash
if [ "${FINDINGS_IN_SCOPE:-}" = "0" ]; then
  # #4100: a vacuous all_fixed (nothing was in scope) must not claim the review is resolved.
  echo "○ No findings were in fix scope (${FIX_SCOPE}). Out-of-scope findings (Info, and necessity unless --all) remain in ${REVIEW_PATH}."
  echo ""
  if [ "${FIX_SCOPE}" != "all" ]; then
    echo "Next step:"
    echo "  /gsd:code-review ${PHASE_NUMBER} --fix --all  — Include them in the fix scope"
    echo ""
  fi
elif [ "$FIX_STATUS" = "all_fixed" ]; then
  EARLIER=$(gsd_run query review.open-findings --phase-dir "$PHASE_DIR" --scope "$FIX_SCOPE" --fix-report "$FIX_REPORT_PATH" --format summary) || EARLIER="the review history could not be read"
  if [ -z "$EARLIER" ]; then echo "✓ All issues resolved."; else echo "⚠ ${EARLIER}."; fi
  echo ""
  echo "Full report: ${FIX_REPORT_PATH}"
  echo ""
  echo "Next step:"
  if [ -z "$EARLIER" ]; then echo "  /gsd:verify-work  — Verify phase completion"; else echo "  /gsd:code-review ${PHASE_NUMBER} --fix$([ "$FIX_SCOPE" = all ] && echo ' --all')  — Fix them (see ${PADDED_PHASE}-REVIEW-DISPOSITION.md)"; fi
  echo ""
fi
```

If status is "partial" or "none_fixed":
```bash
if [ "$FIX_STATUS" = "partial" ] || [ "$FIX_STATUS" = "none_fixed" ]; then
  echo "⚠ Some issues could not be fixed automatically."
  echo ""
  echo "Full report: ${FIX_REPORT_PATH}"
  echo ""
  echo "Next steps:"
  echo "  cat ${FIX_REPORT_PATH}                     — View fix report"
  echo "  /gsd:code-review ${PHASE_NUMBER}           — Re-review code"
  echo "  /gsd:verify-work                           — Verify phase completion"
  echo ""
fi
```

```bash
echo "═══════════════════════════════════════════════════════════════"
```
</step>

</process>

<platform_notes>
**Windows:** needs Git Bash or WSL (bash arrays and loops); native PowerShell is not supported.
</platform_notes>

<success_criteria>
- [ ] Phase validated before config gate check
- [ ] Capability gate checked (`workflow.code_review` config key)
- [ ] REVIEW.md existence verified (error if missing)
- [ ] REVIEW.md status checked (skip if clean/skipped)
- [ ] Agent spawned with correct config (review_path, fix_scope, fix_report_path)
- [ ] Agent failure handled with partial-success awareness (some fix commits may exist)
- [ ] --auto iteration loop respects 3-iteration cap
- [ ] --auto re-review uses persisted file scope (not lost between iterations)
- [ ] REVIEW-FIX.md committed ONCE after all iterations (not per-iteration)
- [ ] Missing fix report handled with explicit error message in present_results
- [ ] Results presented inline with next step suggestion
</success_criteria>
