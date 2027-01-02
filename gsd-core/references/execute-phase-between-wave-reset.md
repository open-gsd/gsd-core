7b. **Pre-wave dependency check (waves 2+ only):**
    A run without `WAVE_FILTER` skips this here. Step 5 of `wave-refresh.md` runs it once, on the plans the
    refresh picked for the next wave.
    Before wave N+1, run `gsd_run query verify.key-links {phase_dir}/{plan}-PLAN.md` for each upcoming plan.
    If any PRIOR-wave artifact link fails, present:
    - `## Cross-Plan Wiring Gap` with plan/link/from/pattern rows
    - Options: investigate+fix before continue, or continue with cascade risk
    Skip key-links that reference files in the CURRENT (upcoming) wave.
    Exit status (#5170): `0` all verified; `1` a link failed (read the JSON); `66` the plan declares no
    key_links (nothing to check); `69` the plan is missing/unreadable (could not look — surface it, never
    treat the plan as wired).

7c. **Between-wave manifest reset and worktree base refresh (waves 2+ only — #1369):**

   **REQUIRED before each wave transition when `USE_WORKTREES != "false"` and
   `ISOLATION = "harness-worktree"`** (#2652 — keyed on the negotiated isolation model, not the
   runtime name).

   Wave N's `WAVE_WORKTREE_MANIFEST` was consumed by `worktree.cleanup-wave` in step 5.5. It must be
   unset so wave N+1's step 3 creates a fresh manifest for the new wave's worktrees. Without this,
   the wave N+1 manifest guard (step 5.5, #3384) blocks on the stale/empty consumed file.

   After wave N merges and tracking commits, the orchestrator HEAD has advanced past the commit the
   Claude Code harness may have cached as the worktree fork base at session start. New worktrees
   spawned for wave N+1 could fork from the stale pre-wave-N HEAD, causing every executor to trip the
   `worktree_branch_check` FATAL guard immediately (symptom: `HEAD is <old-sha>, expected <new-sha>`).

   From the caller: `ISOLATION`, `USE_WORKTREES`.
   Set `N` to the number of the wave just merged.

   ```bash
   command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }
   # Unset per-wave manifest so wave N+1 creates a fresh one (#3384, #1369).
   unset WAVE_WORKTREE_MANIFEST

   # Between-wave base re-check (#1369, #3659, #4588): after wave N merges and tracking
   # commits, HEAD has advanced. Re-asserting worktree.baseRef:"head" is NOT done here — the
   # setting is either already in place (honored by GSD-created worktrees and by the Claude
   # Code harness, #4588) or
   # deliberately absent; a re-write would not change the fork base. The safety re-check
   # below compares HEAD against the fork base and degrades the remaining waves whenever
   # they diverge, avoiding the base-mismatch FATAL in executor agents.
   if [ "$ISOLATION" = "harness-worktree" ] && [ "$USE_WORKTREES" != "false" ]; then
     _BETWEEN_DEGRADE=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick shouldDegrade) || exit
     if [ "$_BETWEEN_DEGRADE" = "true" ]; then
       _DEGRADE_MSG=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick message) || exit
       [ -n "$_DEGRADE_MSG" ] && printf '%s\n' "$_DEGRADE_MSG" >&2
       printf 'Degrading to sequential mode for remaining waves: HEAD advanced past worktree fork base after wave %s merge (#1369).\n' "${N}" >&2
       # Both must move together (#2652): dispatch keys on ISOLATION.
       USE_WORKTREES=false
       ISOLATION=none
     fi
   fi
   ```
