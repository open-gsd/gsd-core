# Post-wave requirement completion (#6102)

Read and follow this fragment from `execute-phase.md` step 5.7 (the post-wave shared artifact update), after the
ROADMAP plan-progress loop and inside the same `TEST_EXIT` guard. Substitute `{completed_plan_ids}` exactly as that
loop does: the plan IDs that COMPLETED in this wave (each has a `*-SUMMARY.md` that is not `status: blocked`), written out as a literal list.

From the caller: `TEST_EXIT`, `PHASE_DIR`, `PHASE_NUMBER`, `N`. Write their values into each block that reads them.

Each worktree executor runs `execute-plan.md`'s `update_requirements` against a tree that holds only ITS OWN
`*-SUMMARY.md`, so a requirement ID declared by two or more plans of the wave is blocked in every executor and none
marks it (the shared-ID gate, #2388, is correct; it just cannot see the sibling worktrees). The orchestrator is the
only place the merged tree exists, so it evaluates the same gate once there for the IDs the wave's plans declare and
marks the ones whose declaring plans all have summaries, none `blocked` or `halted`.
Nothing is marked when the post-merge tests failed or timed out, exactly like the ROADMAP update. Single-plan IDs
were already marked by their executor; marking them again is a no-op.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
# shellcheck disable=SC2043,SC2046,SC2086  # {completed_plan_ids} is substituted by the orchestrator; ${GSD_WS:+--ws=...} and the ID lists expand to zero or several words on purpose
if [ "${TEST_EXIT}" -eq 0 ]; then
  for plan_id in {completed_plan_ids}; do
    # a plan id is the file stem (`01-01-api`) or, for a nested plan, its phase-relative path (`plans/PLAN-2.md`)
    case "$plan_id" in *.md) PLAN_PATH="${PHASE_DIR}/${plan_id}" ;; *) PLAN_PATH="${PHASE_DIR}/${plan_id}-PLAN.md" ;; esac
    [ -f "$PLAN_PATH" ] || continue
    PLAN_REQS=$(gsd_run query frontmatter.get ${GSD_WS:+--ws=${GSD_WS##* }} "${PLAN_PATH}" requirements) || exit
    REQ_IDS=$(printf '%s' "$PLAN_REQS" | jq -r '.requirements[]?' | tr '\n' ' ')
    [ -n "$(printf '%s' "$REQ_IDS" | tr -d '[:space:]')" ] || continue
    READY=$(gsd_run query requirements.ready-ids ${GSD_WS:+--ws=${GSD_WS##* }} "${PLAN_PATH}" $(printf '%s' "$REQ_IDS")) || exit
    READY_IDS=$(printf '%s' "$READY" | jq -r '.ready[]' 2>/dev/null | tr '\n' ' ')
    if [ -n "$(printf '%s' "$READY_IDS" | tr -d '[:space:]')" ]; then
      gsd_run query requirements.mark-complete ${GSD_WS:+--ws=${GSD_WS##* }} $(printf '%s' "$READY_IDS") || exit
    fi
  done
  if ! git diff --quiet {requirements_path} 2>/dev/null; then
    gsd_run query commit "docs(phase-${PHASE_NUMBER}): mark shared requirements complete after wave ${N}" ${GSD_WS:+--ws=${GSD_WS##* }} --files "{requirements_path}"
  fi
fi
```

A later `gaps_found` verification still reverts what this pass marked: `requirements.revert-phase` works from the
phase's requirement IDs, not from who marked them (`execute-phase-requirement-revert.md`).
