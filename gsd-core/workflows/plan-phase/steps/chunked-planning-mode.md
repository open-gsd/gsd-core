## 8.5. Chunked Planning Mode

From the caller: `PHASE_DIR`, `PADDED_PHASE`. Write these values into each block that reads them.

**Skip if `CHUNKED_MODE` is `false`.**

Chunked mode splits the single planner run into a short outline run + N short per-plan
runs (~3–5 min each), committing each plan individually for crash resilience. Rerunning
`/gsd:plan-phase {N} --chunked ${GSD_WS}` resumes from the last committed plan.

For recovering plans from a prior *non-chunked* run, use step 6's "Add more plans" or
proceed to `/gsd:execute-phase {N} ${GSD_WS}` — don't start a fresh chunked run over them.

Set `CHUNKED_PARALLEL` from config, here rather than in `plan-phase.md`, so the two extra
`gsd_run` calls it costs are paid only on a run that already reached this section (#3777) —
`CHUNKED_MODE` is `true` at this point, per the skip-check above. STRICT equality on `"true"`
is deliberate, matching `review.parallel_lanes` (#3034): a mistyped or non-canonical value
(`"1"`, `"yes"`, `"TRUE"`) gets the conservative behavior, and any tooling failure
(`config-get`/`dispatch-capacity` erroring or printing nothing) fails safe to serial — never the
opposite polarity, since firing concurrent Agent() dispatch is the risky direction here, not the
safe default. `dispatch-capacity` is the same negotiated dispatch-capability query
`quick-batch-dispatch.cts` already consults (#3673) — a host that declares no `maxConcurrency`
(reason `missing`/`undocumented`) resolves to the fail-closed floor of `1`, which degrades this
flag to serial regardless of the config value.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.
```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
: "${GSD_WS?}"
CHUNKED_PARALLEL_CFG=$(gsd_run query config-get planning.chunked_parallel --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "false")
DISPATCH_CAPACITY=$(gsd_run query dispatch-capacity --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "1")
CHUNKED_PARALLEL=false
if [[ "$CHUNKED_PARALLEL_CFG" == "true" ]] && [[ "${DISPATCH_CAPACITY:-1}" -gt 1 ]] 2>/dev/null; then
  CHUNKED_PARALLEL=true
fi
```

### 8.5.1 Outline Phase (outline-only mode, ~2 min)

**Resume detection:** If `${PHASE_DIR}/${PADDED_PHASE}-PLAN-OUTLINE.md` exists and contains
the `## OUTLINE COMPLETE` marker (written by the outline agent — #2762), skip to 8.5.2.

```bash
OUTLINE_FILE="${PHASE_DIR}/${PADDED_PHASE}-PLAN-OUTLINE.md"
if [[ -f "$OUTLINE_FILE" ]] && grep -q "^## OUTLINE COMPLETE" "$OUTLINE_FILE"; then
  : # reuse existing outline — skip to 8.5.2
fi
```

Display:
```text
◆ Chunked mode: spawning outline planner... (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
```

Spawn the planner in **outline-only** mode — it must write only the outline manifest, not any
PLAN.md files:

**Dispatch/wait gate — `PLANNER_STALL_DETECTION_ENABLED` (config key `planner.stall_detection_enabled`, resolved in `plan-phase/steps/stall-detection-helpers.md`):**
- **`true` (default):** use `run_in_background=true` in the Agent() call below, then use `gsd_stall_watch` after it.

**Before the Agent() call, for either toggle:** bind `{receipt}` via `gsd_receipt_path "${PHASE_DIR}" outline "${PROJECT_ROOT}"`; if it prints nothing, drop the `<return_receipt>` line from the prompt and use `""` for `{receipt}`.

```javascript
Agent(
  prompt="{same planning_context as step 8, plus:}

  **Chunked mode: outline-only.**
  Do NOT write any PLAN.md files in this Task.
  Write only: {PHASE_DIR}/{PADDED_PHASE}-PLAN-OUTLINE.md

  The outline must be a markdown table with columns:
  Plan ID | Objective | Wave | Depends On | Requirements

  End the file with a final line `## OUTLINE COMPLETE` — §8.5.1's resume-check greps
  the file for it, so it MUST be written here, not just returned.
  Return: ## OUTLINE COMPLETE with plan count.
  <return_receipt>{receipt}</return_receipt>",
  subagent_type="gsd-planner",
  model="{planner_model}",
  description="Outline Phase {phase} (chunked)",
  run_in_background=true
)
```

**ORCHESTRATOR RULE — ALL RUNTIMES (when `PLANNER_STALL_DETECTION_ENABLED` is `true`):** `TS=$(date +%s)`; repeat `PLANNER_STALL_RESULT=$(gsd_stall_watch "$TS" "{receipt}" "$OUTLINE_FILE" "## OUTLINE COMPLETE" "## PLANNING INCONCLUSIVE")` while waiting/active; after routing any result (stalled/Retry too): `rm -f "{receipt}"`.

- **`false`:** issue the same Agent() call but omit `run_in_background`; await its ordinary runtime-native completion and consume the real returned result. Skip `gsd_stall_watch`, then `rm -f "{receipt}"` (no-op if unbound); treat a recognized `## OUTLINE COMPLETE` return exactly like `marker_received`; empty or unrecognized returns keep the existing Retry/Stop path.

Handle return:
- **`## PLANNING INCONCLUSIVE`** (receipt or ordinary return), **`stalled`**, or any other return: display the error and offer 1) Retry outline, 2) Stop.
- **`## OUTLINE COMPLETE`:** Read `PLAN-OUTLINE.md`, extract plan list. Continue to 8.5.2.

### 8.5.2 Per-Plan Tasks (single-plan mode, ~3-5 min each)

Plans are dispatched **wave by wave**, in ascending Wave order (a blank/missing Wave value on a
row is treated as Wave `1` — see §8.5.1's example table). Within one Wave, dispatch is either
serial (today's behavior, always used when `CHUNKED_PARALLEL` is `false`) or concurrent
(`CHUNKED_PARALLEL` is `true` — resolved above from `planning.chunked_parallel` gated on
`dispatch-capacity`, #3777). A Wave containing only one runnable entry always takes the serial
path regardless of `CHUNKED_PARALLEL` — there is nothing to batch.

**For each Wave, in order:**

1. **Build the batch's plan-ID list** from the outline rows sharing this Wave value, in outline
   row order, deduplicated defensively — a malformed outline naming the same Plan ID twice must
   never produce two concurrent Agent() calls targeting the same `{plan_id}-PLAN.md` output path
   (mirrors `review.md`'s `DISPATCH_SLUGS` dedup, #3034).
   Set `WAVE_PLAN_IDS` to that Wave's Plan IDs, space-separated and single-quoted, in this block (the outline is agent output: stop if an ID does not match `^[A-Za-z0-9][A-Za-z0-9._-]*$`):
   ```bash
   # Rewrapped through unquoted command substitution, not consumed as a bare
   # `$WAVE_PLAN_IDS`: bash word-splits an unquoted scalar on IFS by default,
   # but zsh does not, so a bare re-split collapses every Plan ID onto one
   # iteration under zsh (gsd-core#4109 — same fix review.md's DISPATCH_SLUGS
   # loop already applies). Unquoted `$(...)` re-splits identically under
   # both shells regardless of `SH_WORD_SPLIT`.
   BATCH_PLAN_IDS=""
   for PLAN_ID in $(printf '%s' "$WAVE_PLAN_IDS"); do
     case " $BATCH_PLAN_IDS " in
       *" $PLAN_ID "*) continue ;;
     esac
     BATCH_PLAN_IDS="$BATCH_PLAN_IDS $PLAN_ID"
   done
   ```
   `WAVE_PLAN_IDS` is the space-separated Plan ID list for this Wave, in outline row order — the
   orchestrator (already reading the outline table to extract plan entries, per §8.5.1) populates
   it directly from the table before this block runs.

2. **Resume check, per entry:** for each `plan_id` in `BATCH_PLAN_IDS`, skip it (remove it from
   this batch's runnable set) if `${PHASE_DIR}/{plan_id}-PLAN.md` exists with valid frontmatter —
   UNLESS `--reviews` is set, whose purpose is to REPLAN with review feedback (§6), so existing
   plans are overwritten, not skipped (#2762). Unchanged from before this change, applied per entry
   before dispatch rather than immediately before each individual spawn.
   Set `plan_id` to that entry's Plan ID in each block below that reads it:
   ```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
   PLAN_FILE="${PHASE_DIR}/${plan_id}-PLAN.md"
   if [[ -f "$PLAN_FILE" ]] && head -1 "$PLAN_FILE" | grep -q '^---' && [[ "$GSD_ARGS" != *"--reviews"* ]]; then
     : # resume safety — skip this plan, remove from the batch's runnable set — NOT under --reviews (replan)
   fi
   ```
   If every entry in the Wave is resumed (runnable set empty), skip straight to the next Wave —
   nothing to dispatch, nothing to wait on.

3. Display:
   ```text
   ◆ Chunked mode: planning {plan_id} ({k}/{N})... (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
   ```
   Serial dispatch (`CHUNKED_PARALLEL` is `false`, or the runnable set has exactly one entry):
   print one line per plan, immediately before that plan's own Agent() call, exactly as before.
   Concurrent dispatch: print one line per plan in the runnable set, immediately before issuing
   the batch's Agent() calls together.

4. Spawn the planner in **single-plan** mode — it must write exactly one PLAN.md file. The prompt
   is unchanged per plan; what changes is whether the runnable set's Agent() calls are issued one
   at a time (serial) or together in one message (concurrent, every call still carrying
   `run_in_background=true` exactly as today when `PLANNER_STALL_DETECTION_ENABLED` (config key `planner.stall_detection_enabled`) is `true`
   (default)).
   **Before each entry's Agent() call, for either toggle:** bind that entry's own `{receipt}` via `gsd_receipt_path "${PHASE_DIR}" "{plan_id}" "${PROJECT_ROOT}"`; if it prints nothing, drop the `<return_receipt>` line from that prompt and use `""` for its `{receipt}`.
   ```javascript
   Agent(
     prompt="{same planning_context as step 8, plus:}

     **Chunked mode: single-plan.**
     Write exactly ONE plan file: {PHASE_DIR}/{plan_id}-PLAN.md
     Plan to write: {plan_id} — {objective}
     Wave: {wave} | Depends on: {depends_on}
     Phase requirement IDs to cover in this plan: {plan_requirements}

     Return: ## PLAN COMPLETE with the plan ID.
     <return_receipt>{receipt}</return_receipt>",
     subagent_type="gsd-planner",
     model="{planner_model}",
     description="Plan {plan_id} (chunked {k}/{N})",
     run_in_background=true
   )
   ```
   **Serial dispatch:** issue one Agent() call, wait for it (step 5), verify and commit it
   (steps 6-7), THEN move to the next entry in the runnable set — byte-identical to the
   pre-#3777 loop.
   **Concurrent dispatch:** issue every runnable entry's Agent() call together, in this one
   message, before waiting on any of them.

5. **ORCHESTRATOR RULE — ALL RUNTIMES, per batch (when `PLANNER_STALL_DETECTION_ENABLED` is `true`):** for every entry dispatched in this round,
   with the `{receipt}` step 4 bound for it, `TS=$(date +%s)`; repeat `PLANNER_STALL_RESULT=$(gsd_stall_watch "$TS" "{receipt}" "$PLAN_FILE" "## PLAN COMPLETE" "## PLANNING INCONCLUSIVE")`
   while waiting/active for THAT entry; after routing any result (stalled/Retry too): `rm -f "{receipt}"`. Serial dispatch waits on one entry at a time (unchanged).
   Concurrent dispatch waits on every entry issued in step 4 before proceeding — this is the
   "per-batch" join the config makes possible: nothing in step 6 runs until every plan dispatched
   this round has reached `marker_received` or `stalled`. A `stalled` entry falls into step 7's
   Retry/Stop recovery for that one plan; it does not block verifying/committing sibling entries
   in the same batch that already reached `marker_received`.

   - **`false`:** when `PLANNER_STALL_DETECTION_ENABLED` is `false`, omit `run_in_background`
     from every call, skip `gsd_stall_watch`, and await each real returned result through the
     ordinary runtime-native completion mechanism, then `rm -f "{receipt}"` for that entry
     (no-op if unbound). A concurrent batch still issues the runnable calls together and awaits
     all of their ordinary results before step 6. Treat each recognized
     `## PLAN COMPLETE` return exactly like `marker_received`; empty or unrecognized returns keep
     step 8's existing Retry/Stop path. This is never fire-and-forget.

6. **Verify disk, per entry:** handle `## PLANNING INCONCLUSIVE` from a receipt or ordinary return. For `threat_id_uniqueness` issues, scan fresh and apply step 7’s collision-repair cycle. Stop before committing if the scan fails or the collision persists. Route other inconclusive results, including a collision report that rescans clear without a completed entry, to step 8. For each completed entry, check `${PHASE_DIR}/{plan_id}-PLAN.md` exists for each entry that
   reached `marker_received`. Unchanged per-plan check.

7. **Commit, per entry, in outline row order (not completion order):** for each verified entry —
   never one combined commit for the batch — preserving crash resilience: an interrupt mid-batch
   leaves every already-verified entry committed, exactly as a mid-loop interrupt did before this
   change. Before each commit, run `threat-id-check.md` § After planning using `PHASE` and the normalized `GSD_WS` from plan-phase initialization.
   If the scan reports collisions, return the structured issues to the planner to revise the
   affected uncommitted entries from this batch with distinct IDs, then scan again. Allow at
   most two revisions. If collisions remain or the scan fails, report the result and stop
   before committing the entry. Wherever the snippet shows `$ARGUMENTS`, write the parent command's original argument string there (#4772).
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
gsd_run query commit ${GSD_WS:+--ws=${GSD_WS##* }} "docs(${PADDED_PHASE}): plan ${plan_id} (chunked)" --files "${PHASE_DIR}/${plan_id}-PLAN.md"
```

8. **Recovery:** any entry that did not reach `marker_received` (missing file in step 6, or
   `stalled` in step 5, or an inconclusive result routed here by step 6) offers 1) Retry, 2) Stop — scoped to that one plan. Sibling entries in the
   same batch that already verified and committed keep their commits either way; only the
   failed/stalled plan is retried or the run stopped.

Move to the next Wave only once every entry in the current Wave is committed or the run was
stopped. After every Wave's plans are written and committed, treat this as `## PLANNING COMPLETE`
and continue to step 9.
