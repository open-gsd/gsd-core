# Per-plan worktree decision (#2772) and per-dispatch isolation record (#3045, #5516)
## Part 1 — Decide (run for each plan in the wave, up front, at `execute_waves` step 2.5)
This gate has two parts that run at **different times**. **Part 1** (this part) decides, for every plan in the wave, whether it uses worktree isolation, and stores each plan's answer; it runs for the whole wave before any dispatch. **Part 2** (below) writes the plan-scoped isolation record and runs once per plan, immediately before that plan's `Agent()` dispatch in step 3. The output `USE_WORKTREES_FOR_PLAN` gates the dispatch branch (worktree mode vs sequential mode) for that plan only — other plans in the same wave can still take the worktree path.

From the caller: `USE_WORKTREES`, `PHASE_NUMBER`. Set `plan_id` to this plan's `id` in the `phase-plan-index` JSON. Stop when the id does not match `^(plans/)?[A-Za-z0-9][A-Za-z0-9._-]*$`. Write these values into each block that reads them.

Run the gate of the plan. `{use_worktrees}` is `false` when `USE_WORKTREES` is `false`, else `true`.

```bash
gsd_run check plan-isolation --run {run} --plan {plan_id} --use-worktrees {use_worktrees}
```

`USE_WORKTREES_FOR_PLAN` is `use_worktrees` of the answer. Show `message` when it is not empty. A `block` that is true, or a failed call, stops the wave.

The verb reads `files_modified` and `files_deleted` of the plan and the submodule paths of `.gitmodules` (#2772, #3003). A plan that declares no path, in a project with submodules, gets no worktree.

**TDD gate split (#4696).** After the gate above and before the plan joins `WAVE_WORKTREE_PLANS`, run Part 1 of `gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md` for the plan. A `type: tdd` plan whose RED and GREEN/REFACTOR gates are configured with different models comes back with `USE_WORKTREES_FOR_PLAN=false` and `TDD_GATE_SPLIT=true`: store both with its decision. Every other plan comes back unchanged.

After running this for the plan, the dispatch branches in `execute_waves` step 3 MUST gate on `USE_WORKTREES_FOR_PLAN` for the current plan, not on the project-level `USE_WORKTREES`. Track which plans in this wave actually used worktrees (append `plan_id` to a `WAVE_WORKTREE_PLANS` accumulator when `USE_WORKTREES_FOR_PLAN != false`) — the post-wave cleanup step (5.5) uses this to decide whether worktree-merge cleanup is needed at all.

**Store the decision per plan (#5516).** `USE_WORKTREES_FOR_PLAN` is one shared value: the next plan's decision overwrites it. Keep each plan's answer as `plan_id → value` (for example `WAVE_PLAN_ISOLATION="03-01-api=false 03-02-docs=true"`) so step 3 can restore the dispatched plan's own value just before its dispatch (the value after `<plan_id>=`). The blocks that call `worktree.record-agent` and `worktree.create` read the declared paths of their plan from the plan index. This part does **not** write the isolation record.

## Part 2 — Re-record the dispatch-isolation sentinel, scoped to THIS plan (#3045 BLOCKER 1, #5516)

Run this in `execute_waves` step 3, **immediately before dispatching THIS plan**, after you restore that plan's **stored decision** from Part 1. `plan_id` is this plan's `id`. `USE_WORKTREES_FOR_PLAN` is the value stored for it. `_RENEW_HELD` is the value that the "Resolve ISOLATION" block set. Its held warning prints the value as `_RENEW_HELD=<ms>`. The value is empty when no hold was followed. Never run Part 2 at step 2.5. Never run it for a plan other than the one to dispatch. The sentinel is a single slot. A record of every plan up front keeps only the last plan of the wave. Each earlier plan then has a record that names a different plan. The isolation guard discards that record. Its registry fallback then denies a sequential dispatch that the plan's own decision allowed (#5516).

The phase-level sentinel (written by the "Resolve ISOLATION" step, before any per-plan decision exists) authorizes/denies at the PHASE level. The per-plan decision can override that (submodule intersection forcing `USE_WORKTREES_FOR_PLAN=false` on an otherwise harness-worktree phase) — without a fresh, plan-scoped record at dispatch time, the isolation guard hooks would still be reading the STALE phase-level `harness-worktree` sentinel when this plan's dispatch omits the isolation kwarg (correctly, since it isn't worktree-isolated), producing a false DENY; or, symmetrically, a plan-level degrade elsewhere in the wave could leave a stale `none` sentinel that a LATER, genuinely harness-worktree plan's own dispatch could be misread against. Running it right before the dispatch keeps the sentinel always fresh and always keyed to the plan it authorizes. The record also names the plan's routed executor (`executor_type`): `dispatch-isolation` derives it itself from this plan's own `agent_hint` (`--phase`/`--plan`) under the same resolution `resolve-agent` applies, so no `EXECUTOR_TYPE` needs to be restored here and the order relative to `per-plan-executor-routing.md` does not matter (#6213):

Do not dispatch the plan when a block stopped because `gsd_run` is missing.

Write the run id for `{run}`.

```bash
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the gate cannot record this plan" >&2; exit 1; }
if [ "${USE_WORKTREES_FOR_PLAN:-}" = "false" ]; then
  # Submodule intersection (or an inherited USE_WORKTREES=false) forces
  # sequential dispatch for this plan specifically — force the resolver's
  # single write path to record `none`, scoped to this plan, even though the
  # phase/registry would otherwise resolve harness-worktree. When the inherited
  # false came from a held `none`, the resolve block set `_RENEW_HELD` to that
  # answer's `decidedAt`, and `--renew-held` keeps it so this plan's record does
  # not restart the hold; the intersection only runs when USE_WORKTREES was not
  # already false, so its own degrade is always a new decision.
  gsd_run query dispatch-isolation --raw --phase "${PHASE_NUMBER:-}" --plan "$plan_id" --force-isolation none ${_RENEW_HELD:+--renew-held} ${_RENEW_HELD:+"$_RENEW_HELD"} --run {run} >/dev/null
elif [ -n "${USE_WORKTREES_FOR_PLAN:-}" ]; then
  # No plan-level override — re-resolve normally, still scoped to this plan,
  # so the sentinel's `plan` field always matches the plan about to dispatch.
  # #6303: this call is also the plan's cross-runtime decision. A plan declaring `executor_runtime` with
  # the gate on and every precondition met comes back `isolation: orchestrator-worktree` with a non-null
  # `executorRuntime` and a null `fallback`; the orchestrator then dispatches THIS plan through the
  # orchestrator-worktree block of executor-isolation-dispatch.md (see cross-runtime-executor-dispatch.md)
  # whatever the phase-level ISOLATION is. Otherwise the plan's isolation is the host's, unchanged.
  # Read only `executorRuntime` and `fallback` from PLAN_DISPATCH: its `isolation` can be a held `none`
  # (#4904) that the force below replaces in the record the guard enforces.
  PLAN_DISPATCH_JSON=$(gsd_run query dispatch-isolation --json --phase "${PHASE_NUMBER:-}" --plan "$plan_id" --run {run}) || exit
  # #4904: this plan decided `true`, so an earlier `none` of its own must not stand: the plain
  # query above holds it, and the guard would then allow a dispatch that omits the flag, past the
  # hold's ten minutes too (an aged `none` governs its own plan). Re-record with the host's declared
  # capability, read from `inspect-dispatch-isolation`, which no hold reaches, for a plan that goes to
  # another runtime as well: PLAN_DISPATCH stays the plain answer, so that plan still dispatches to
  # its runtime, and the exec read of executor-isolation-dispatch.md, which a non-`none` record does
  # not hold, records the foreign decision. Only with a plan id: an empty one records at phase level,
  # where the override would reach every plan of the phase. A failed read, or a host that declares
  # `none`, keeps the plain record. A failed call for the new record stops this plan: the older `none`
  # would stay in force. A failed write shows a warning and does not stop the plan.
  _PLAN_CAPABILITY=""
  if [ -n "${plan_id:-}" ]; then
    _PLAN_CAPABILITY=$(gsd_run query inspect-dispatch-isolation --raw --run {run}) || { echo "⚠ inspect-dispatch-isolation failed; the gate goes on with the plain record" >&2; _PLAN_CAPABILITY=unknown; }
    case "$_PLAN_CAPABILITY" in none|unknown) _PLAN_CAPABILITY="" ;; esac
  fi
  if [ -n "$_PLAN_CAPABILITY" ]; then
    gsd_run query dispatch-isolation --raw --phase "${PHASE_NUMBER:-}" --plan "$plan_id" --force-isolation "$_PLAN_CAPABILITY" --run {run} >/dev/null || exit
  fi
  printf 'PLAN_DISPATCH=%s\n' "$PLAN_DISPATCH_JSON"
fi
# An EMPTY value (the plan state was lost with an earlier tool call's shell) writes
# nothing, so a recorded phase-level degrade is never re-persisted as harness-worktree (#5479).
```

**`PLAN_FILES` is reused after dispatch (#2596):** pass it as `--files "$PLAN_FILES"` on the step-3 `worktree.record-agent` call (and on `worktree.create` in the orchestrator-worktree path) so the post-wave cleanup gauntlet can compare each plan branch's actual committed diff against the scope the plan declared, and report any path outside it. That check is advisory — it warns, it never blocks the merge — and omitting the flag simply skips it for that plan.

**`PLAN_DELETIONS` is reused the same way (#3003):** pass it as `--deletions "$PLAN_DELETIONS"` on the same `worktree.record-agent` / `worktree.create` calls. Unlike `--files`, this one is **not** advisory — it is what lets the post-wave deletions guard merge a branch whose plan declared a file removal. Matching is exact per path: a declared path merges, anything else still blocks that entry (and only that entry). Omitting the flag keeps the guard's original behavior of blocking on any deletion at all, so a plan that declares nothing loses nothing.
