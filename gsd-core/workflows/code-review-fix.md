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
GSD_WS=$(echo " $GSD_ARGS" | sed -nE 's/.* --ws +["'\'']?([A-Za-z0-9][A-Za-z0-9._-]*).*/--ws \1/p' | head -1)
INIT=$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_ARG}")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
AGENT_SKILLS_FIXER=$(gsd_run query agent-skills gsd-code-fixer ${GSD_WS:+--ws=${GSD_WS##* }})
AGENT_SKILLS_REVIEWER=$(gsd_run query agent-skills gsd-code-reviewer ${GSD_WS:+--ws=${GSD_WS##* }})
# #2072: resolve the routed models so model_overrides / models.<phaseType> are honored
# (gsd-code-reviewer → "verification", gsd-code-fixer → "execution"); thread them below.
REVIEWER_MODEL=$(gsd_run query resolve-model gsd-code-reviewer --raw)
FIXER_MODEL=$(gsd_run query resolve-model gsd-code-fixer --raw)
```

Parse from init JSON: `phase_found`, `phase_dir`, `phase_number`, `phase_name`, `padded_phase`, `commit_docs`.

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

Note: This reuses the code-review capability activation rather than introducing a separate code-review-fix capability. Rationale: fixes are meaningless without review, so a single activation boundary makes sense. If independent control is needed later, a separate key can be added in v2.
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

If status is "clean" or "skipped":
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
```

Use Agent() to spawn agent:

<!-- #2508 runtime-aware-dispatch -->

> **Runtime-aware dispatch (#2508 Phase 4).** GSD workflows dispatch specialized subagents by role. Before dispatching on a built-in-only runtime (kimi-code — three built-ins only), resolve the role to a built-in via `gsd_run query resolve-dispatch-type --requested <role> --raw`. On named-dispatch runtimes (Claude/OpenCode/…) the role is returned unchanged; on kimi-code it maps to `coder`/`explore`/`plan` by role-suffix. The persona rides `${AGENT_SKILLS_<ROLE>}` (Phase 3) regardless. See @gsd-core/references/runtime-aware-dispatch.md.

<!-- #2517 model-omit-on-inherit -->

> **Model omission (#2517).** Omit the `model` parameter entirely when the value it would carry (`FIXER_MODEL`, `REVIEWER_MODEL`) is `"inherit"` or empty. An empty value 404s on runtimes without native tier aliases — the default on non-Claude runtimes. Omitting it inherits the orchestrator's model. See @gsd-core/references/model-profile-resolution.md.

```text
Agent(subagent_type="gsd-code-fixer", model="{FIXER_MODEL}", prompt="
<required_reading>
${REVIEW_PATH}
</required_reading>

<config>
phase_dir: ${PHASE_DIR}
padded_phase: ${PADDED_PHASE}
review_path: ${REVIEW_PATH}
fix_scope: ${FIX_SCOPE}
fix_report_path: ${FIX_REPORT_PATH}
iteration: 1
</config>

Read REVIEW.md findings, apply fixes, commit each atomically, write REVIEW-FIX.md. Do NOT commit REVIEW-FIX.md (orchestrator handles that).
${AGENT_SKILLS_FIXER}")
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

**Agent failure handling:**

If Agent() fails:
```
Error: Code fix agent failed: ${error_message}
```

Remove the spent lane evidence (#5019):
```bash
gsd_run lane-evidence-clear "$REVIEW_PATH" || true
```

Check if FIX_REPORT_PATH exists:
- If yes: "Partial success — some fixes may have been committed."
- If no: "No fixes applied."

Either way:
```
Some fix commits may already exist in git history — check git log for fix(${PADDED_PHASE}) commits.
You can retry with /gsd:code-review ${PHASE_ARG} --fix.
```

Exit workflow (skip auto loop).
</step>

<step name="auto_iteration_loop">
Only runs if AUTO_MODE is true. If AUTO_MODE is false, skip this step entirely.

```bash
if [ "$AUTO_MODE" = "true" ]; then
  # Iteration semantics: the initial fix pass (step 5) is iteration 1.
  # This loop runs iterations 2..MAX_ITERATIONS (re-review + re-fix cycles).
  # Total fix passes = MAX_ITERATIONS. Loop uses -lt (not -le) intentionally.
  ITERATION=1
  MAX_ITERATIONS=3
  # #3190's convergence-vs-degradation distinction still governs whether the .iterN.md backups are
  # spent scratch or a post-mortem trail — but the removal moved to `cleanup_iteration_backups`,
  # after `record_disposition` has read them, so nothing in THIS loop consumes the flag any more.
  # It is re-derived there from the final REVIEW.md's status, which is exactly the condition the
  # `break` below fires on. A variable set here and read nowhere would just be a decoy.

  # #4100: the loop used to stop only on a re-review returning `status: clean`. A review whose
  # remaining findings are all OUTSIDE the fix scope (Info, or necessity findings without --all)
  # never reaches clean, so the loop re-spawned the fixer with nothing to fix until the cap and then
  # printed the degradation warning over a run with no work left. The fixer is the scope authority:
  # its REVIEW-FIX.md `findings_in_scope` is read strictly — only a frontmatter value of 0 proves
  # zero scope; a missing report or an unusable value keeps the old behaviour.
  _gsd_fix_scope_empty() {
    [ -f "$1" ] || return 1
    _gsd_n=$(FIX_REPORT_PATH="$1" node -e "
      const fs = require('fs');
      try {
        const content = fs.readFileSync(process.env.FIX_REPORT_PATH, 'utf-8');
        const m = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
        const v = m && m[1].match(/^findings_in_scope:[ \t]*([0-9]+)[ \t]*$/m);
        process.stdout.write(v ? String(Number(v[1])) : '');
      } catch (e) {}
    " 2>/dev/null || true)
    [ "$_gsd_n" = "0" ]
  }
  NO_SCOPE_LEFT=false
  REREVIEW_FAILED=false
  if _gsd_fix_scope_empty "${FIX_REPORT_PATH}"; then
    NO_SCOPE_LEFT=true
    echo "No findings in fix scope (${FIX_SCOPE}) — skipping the re-review loop. Out-of-scope findings remain in ${REVIEW_PATH}."
  fi

  while [ "$NO_SCOPE_LEFT" = false ] && [ $ITERATION -lt $MAX_ITERATIONS ]; do
    ITERATION=$((ITERATION + 1))
    
    echo ""
    echo "═══════════════════════════════════════════════════════"
    echo "  --auto: Starting iteration ${ITERATION}/${MAX_ITERATIONS}"
    echo "═══════════════════════════════════════════════════════"
    echo ""
    
    # Re-review using same depth and file scope as original review
    echo "Re-reviewing phase ${PHASE_ARG} at ${REVIEW_DEPTH} depth..."
    
    # Backup previous REVIEW.md and REVIEW-FIX.md before overwriting
    # #6916: the checksum tells a replaced REVIEW.md from one whose Write the host refused.
    PRE_REVIEW_SUM=$(cksum < "${REVIEW_PATH}" 2>/dev/null || true)
    if [ -f "${REVIEW_PATH}" ]; then
      cp "${REVIEW_PATH}" "${REVIEW_PATH%.md}.iter${ITERATION}.md" 2>/dev/null || true
    fi
    if [ -f "${FIX_REPORT_PATH}" ]; then
      cp "${FIX_REPORT_PATH}" "${FIX_REPORT_PATH%.md}.iter${ITERATION}.md" 2>/dev/null || true
    fi
    
    # If original review had explicit file list, pass it safely to re-review agent
    FILES_CONFIG=""
    if [ ${#REVIEW_FILES_ARRAY[@]} -gt 0 ]; then
      FILES_CONFIG="files:"
      for f in "${REVIEW_FILES_ARRAY[@]}"; do
        FILES_CONFIG="${FILES_CONFIG}
  - ${f}"
      done
    fi
    
    # Spawn gsd-code-reviewer agent to re-review (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
    # (This overwrites REVIEW_PATH with latest review state)
    # #5019: re-surface the lane evidence code-review.md persisted; absent => prompt unchanged.
    LANE_EVIDENCE=$(gsd_run lane-evidence-read "$REVIEW_PATH" || true)
    # The prompt below starts with exactly what this prints (nothing: no evidence).
    printf '%s' "$LANE_EVIDENCE"
    EXTERNAL_EVIDENCE_BLOCK=""
    [ -n "$LANE_EVIDENCE" ] && EXTERNAL_EVIDENCE_BLOCK="$LANE_EVIDENCE"$'\n\n'
    Agent(subagent_type="gsd-code-reviewer", model="{REVIEWER_MODEL}", prompt="
${EXTERNAL_EVIDENCE_BLOCK}<config>
depth: ${REVIEW_DEPTH}
phase_dir: ${PHASE_DIR}
review_path: ${REVIEW_PATH}
${FILES_CONFIG}
</config>

Re-review the phase at ${REVIEW_DEPTH} depth. Write findings to ${REVIEW_PATH}.
Do NOT commit the output — the orchestrator handles that.
${AGENT_SKILLS_REVIEWER}")
    # ORCHESTRATOR RULE — CODEX RUNTIME: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result before proceeding.
    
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
    
    if [ -z "$NEW_STATUS" ] || [ "$NEW_STATUS" = "unknown" ] \
      || [ "$(cksum < "${REVIEW_PATH}" 2>/dev/null)" = "$PRE_REVIEW_SUM" ]; then
      REREVIEW_FAILED=true
      echo "Warning: Iteration ${ITERATION} re-review did not replace ${REVIEW_PATH};"
      echo "fixes unverified. Stopping auto-loop."
      break
    fi
    if [ "$NEW_STATUS" = "clean" ]; then
      # Convergence: the re-review came back clean. This leaves REVIEW.md at `status: clean`, which
      # is what `cleanup_iteration_backups` re-derives the decision from.
      echo ""
      echo "✓ All issues resolved after iteration ${ITERATION}."
      break
    fi
    
    # Still has issues — spawn fixer again (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
    echo "Issues remain. Applying fixes for iteration ${ITERATION}..."
    
    Agent(subagent_type="gsd-code-fixer", model="{FIXER_MODEL}", prompt="
<required_reading>
${REVIEW_PATH}
</required_reading>

<config>
phase_dir: ${PHASE_DIR}
padded_phase: ${PADDED_PHASE}
review_path: ${REVIEW_PATH}
fix_scope: ${FIX_SCOPE}
fix_report_path: ${FIX_REPORT_PATH}
iteration: ${ITERATION}
</config>

Read REVIEW.md findings, apply fixes, commit each atomically, write REVIEW-FIX.md (overwrite previous). Do NOT commit REVIEW-FIX.md.
${AGENT_SKILLS_FIXER}")
    # ORCHESTRATOR RULE — CODEX RUNTIME: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result before proceeding.
    
    # Check if fixer succeeded
    if [ ! -f "${FIX_REPORT_PATH}" ]; then
      echo "Warning: Iteration ${ITERATION} fixer failed to produce fix report. Stopping auto-loop."
      break
    fi
    if _gsd_fix_scope_empty "${FIX_REPORT_PATH}"; then
      NO_SCOPE_LEFT=true
      echo ""
      echo "✓ No in-scope findings remain after iteration ${ITERATION} (scope: ${FIX_SCOPE}). Out-of-scope findings remain in ${REVIEW_PATH}."
      break
    fi
  done
  
  # After loop completes. The iteration COUNTER alone does not distinguish degradation from success:
  # a loop that converges on the final iteration exits with ITERATION == MAX_ITERATIONS and printed
  # "Reached maximum iterations. Remaining issues documented in REVIEW-FIX.md" over a run in which
  # every finding was fixed — telling the operator the opposite of what happened, on the one path
  # where the cap and convergence coincide. Convergence is re-derived from the review the loop left
  # behind, the same signal cleanup_iteration_backups reads, so the two cannot disagree.
  if [ "$NO_SCOPE_LEFT" = false ] && [ "$REREVIEW_FAILED" = false ] && [ $ITERATION -ge $MAX_ITERATIONS ]; then
    LOOP_END_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
      const fs = require('fs');
      try {
        const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
        const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
        console.log(match && /status:\s*(\S+)/.test(match[1]) ? match[1].match(/status:\s*(\S+)/)[1] : 'unknown');
      } catch (e) { console.log('unknown'); }
    " 2>/dev/null)
    if [ "$LOOP_END_STATUS" = "clean" ]; then
      # SILENT on convergence, deliberately. The loop's own break already printed "All issues
      # resolved after iteration N" on its way out, and reaching the cap does not make that less
      # true — adding a second success line here printed both, which is noise the first cut shipped.
      # What this branch exists for is to NOT print the degradation warning; saying nothing is the
      # whole behaviour.
      :
    else
      echo ""
      echo "⚠ Reached maximum iterations (${MAX_ITERATIONS}). Remaining issues documented in REVIEW-FIX.md."
    fi
  fi

  # #3190's cleanup of the .iterN.md backups now runs in `cleanup_iteration_backups`, AFTER
  # `record_disposition` — see that step for why. Removing them here deleted the only record of
  # what the earlier iterations fixed before anything had read it.
fi
```

Key design decisions for --auto (addresses ALL review HIGH concerns):
1. **Re-review scope**: Uses REVIEW_FILES_ARRAY from original REVIEW.md frontmatter, falling back to full phase scope. Scope is NOT lost between iterations. Uses portable while-read loop (bash 3.2+ compatible, handles spaces in paths).
2. **Artifact semantics**: REVIEW.md is overwritten by each re-review (latest review state). REVIEW-FIX.md is overwritten by each fixer iteration (latest fix state with iteration count). There is ONE final version of each artifact, not per-iteration copies.
   Backup files (.iterN.md) preserve history for post-mortem analysis if iterations degrade. On
   successful convergence (#3190) the backups are spent scratch and removed; on degradation (hit
   MAX_ITERATIONS / fixer failure) they are retained for post-mortem. With `commit_docs` on, both
   changes are committed (#5506): the retained backups, and the removal of backups that are
   tracked. The removal happens in `cleanup_iteration_backups`, after
   `record_disposition` has read them — they are the only surviving record of what an earlier
   iteration fixed, since this artifact keeps one final version rather than per-iteration copies.
3. **Commit timing**: Fix commits happen per-finding inside the agent. REVIEW-FIX.md is NOT
   committed until step 7 (after ALL iterations complete). One docs commit for the fix report, not
   one per iteration (plus a separate one for the backups, see above). In --auto the
   fix-report commit also stages the converged REVIEW.md alongside REVIEW-FIX.md (#3190), so the
   two committed artifacts agree — the initial code-review commit held iteration-1 REVIEW.md
   content, and the --auto re-review loop overwrote it each iteration. In --auto, REVIEW.md is also
   committed when the fix report is invalid or missing (#5527); the malformed report is never
   staged.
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
  if [ "${#COMMIT_FILES[@]}" -gt 0 ]; then
    gsd_run query commit "$COMMIT_MSG" --files "${COMMIT_FILES[@]}"
  fi
fi
```

This commit happens ONCE at the end of the workflow, after all iterations (if --auto) complete. Not per-iteration.
</step>

<step name="record_disposition">
**Reconcile the per-finding disposition ledger, now that REVIEW-FIX.md exists.** Read and execute
`gsd-core/workflows/execute-phase/steps/code-review-disposition.md`. It consumes `PHASE_DIR` and
`PHASE_NUMBER` and derives everything else, and it is advisory throughout: it never blocks.

This is the step's second and final call site, and without it REQ-REVIEW-10 is unreachable in every
shipped path. `execute-phase.md`'s `code_review_gate` runs the same step immediately after review,
where `<NN>-REVIEW-FIX.md` cannot yet exist — the gate invokes review with neither `--fix` nor
`--auto` — so every row it writes is `open` by construction. The reconciliation logic that turns
those rows into `fixed` / `skipped` is reachable only once a fix report is on disk, which is here.
Wired anywhere earlier and it reads a report that has not been written; wired into `code-review.md`
instead, it is unreachable — that workflow delegates through `code-review/steps/dispatch-fix.md`,
which exits the workflow after invoking this one, so there is no point in it that is after
REVIEW-FIX.md exists. Placing it here also covers a direct invocation of this workflow, which a
wiring in `code-review.md` would miss.

Placed AFTER `commit_fix_report` deliberately: the fix report must be on disk and committed before
the ledger claims anything about it, and the step's own reconciliation reads
`${PHASE_DIR}/${PADDED_PHASE}-REVIEW-FIX.md` directly.

Safe to run twice. The step is idempotent — a re-render that changes nothing reports `unchanged` and
rewrites no file — so a phase that reaches the gate and then a fix run ends with one ledger reflecting
both, not two competing ones.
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
finding once it is fixed, so the final review does not carry it either. Deleting them inside the loop
meant the disposition ledger reached a converged `--auto` run with every early fix already erased, and
recorded those findings as `open (not in the current review)`: indistinguishable from never triaged,
which is the one distinction #3829 exists to make.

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
  # #5506: with COMMIT_DOCS=true each change this step makes to tracked files is committed, so the
  # tree stays clean: a degraded run commits the backups it retains, and a converged run commits
  # the removal of backups an earlier degraded run committed. Untracked backups are only deleted.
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
    # --raw prints the hash, or "committed", "nothing", "skipped" or "failed".
    # A commit_docs policy skip exits 0 with "skipped": judge by output, not exit code.
    # A removal declares the deleted paths with --files-removed; a retain stages them with --files.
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

**#5019 lane-evidence removal** — the lane evidence is spent once the loop ends, converged or not.
Every exit after `REVIEW_PATH` is computed removes the evidence through this verb: the early exits
above call it where they exit, this fence covers the end of the loop (AUTO_MODE or not; with no
state it is a no-op).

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
# #6916: a re-review that did not replace REVIEW.md leaves the fixes unverified.
[ "${REREVIEW_FAILED:-}" = true ] && FIX_STATUS=unverified
```

Display formatted inline summary:

```bash
echo ""
echo "═══════════════════════════════════════════════════════════════"
echo ""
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
  echo "✓ All issues resolved."
  echo ""
  echo "Full report: ${FIX_REPORT_PATH}"
  echo ""
  echo "Next step:"
  echo "  /gsd:verify-work  — Verify phase completion"
  echo ""
fi
```

If status is "unverified":
```bash
if [ "$FIX_STATUS" = "unverified" ]; then
  echo "⚠ Fixes unverified: the last re-review did not replace ${REVIEW_PATH}."
  echo ""
  echo "Next step:"
  echo "  /gsd:code-review ${PHASE_NUMBER}  — Re-review code"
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
**Windows:** This workflow uses bash features (arrays, variable expansion, while loops). On Windows, it requires Git Bash or WSL. Native PowerShell is not supported. The CI matrix (Ubuntu/macOS/Windows) runs under Git Bash on Windows runners, which provides bash compatibility.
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
