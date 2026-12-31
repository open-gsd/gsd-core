## Gap Closure

From the caller: `PHASE_DIR`. Write its value into each block that reads it.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

One gap-closure attempt:

```
Skill(skill="gsd-plan-phase", args="${PHASE_NUM} --gaps${GSD_WS:+ ${GSD_WS}}")
```

Re-run `init phase-op ${PHASE_NUM}`; if `has_plans` is false, handle_blocker: "Gap closure planning for phase ${PHASE_NUM} did not produce plans." If it printed `PLANNING STOPPED`, go to handle_blocker with that line instead of executing its plans. If it went on to run execute-phase and that run stopped as described below, go to handle_blocker with its report and the re-execute step below as the failed step.

Re-execute:
```
Skill(skill="gsd-execute-phase", args="${PHASE_NUM} --no-transition${GSD_WS:+ ${GSD_WS}}")
```

If its report is headed `Execution Stopped`, or says the phase is stuck on a halted plan or waiting on incomplete predecessors, go to handle_blocker with that report: the run verified nothing, so the status below would be an earlier run's.

Re-read verification status:
```bash
: "${GSD_WS?}"
VERIFY_ERROR=""  # reset every loop iteration — a prior phase's refusal must not leak into this one
VERIFY_STATUS=$(gsd_run query verification.status "${PHASE_DIR}" --pick status ${GSD_WS:+--ws=${GSD_WS##* }}) || VERIFY_ERROR=1
```

If `$VERIFY_ERROR` is set: handle_blocker with the error printed above (#5118).

If `passed` or `human_needed`: route normally.

Any status other than `passed`/`human_needed`/`gaps_found`: handle_blocker with the owner's `next_action` (`--pick next_action`).

If still `gaps_found` after this retry, display `Gaps persist after closure attempt.` and ask `Continue anyway` / `Stop autonomous mode`.

On "Continue anyway": record `verification_deferred_gaps` in the `## Deferred Verification` table of the "Continue without validation" branch of `autonomous.md`, with the row of its "Continue without fixing" branch, display `Phase ${PHASE_NUM} ⏭ verification_deferred_gaps — resume with /gsd:plan-phase ${PHASE_NUM} --gaps`, then handle_blocker: "Verification gaps deferred for phase ${PHASE_NUM}."
On "Stop autonomous mode": Go to handle_blocker.

This limits gap closure to 1 retry.
