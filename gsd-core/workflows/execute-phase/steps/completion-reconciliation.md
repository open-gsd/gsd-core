# Completion reconciliation (#4217, split A of #3754)

Read and follow this fragment from `execute-phase.md` step 4 whenever an executor's
completion is in question. It owns the whole reconciliation policy — both arms — so the
host wait step stays inside the ADR-857 Phase 6 byte ceiling (#1168).

**Reconcile FIRST, classify SECOND.** How the child's session ended is bookkeeping
about the transport; what it wrote to disk and to git is the evidence about the work.

## When this runs

1. **No terminal response** — a spawned agent does not return a normal terminal
   completion signal but appears to have finished its work (or may still be running).
2. **Abnormal end** — the child's session ended without a normal terminal completion
   response: interrupted, aborted, closed, killed, timed out, or ended `turn_aborted` —
   INCLUDING ends the orchestrator itself initiated. **An abnormally-ended child is
   not evidence of failure (#4217):** the orchestrator's own interrupt/close says
   nothing about whether the work completed; only the artifacts do.

This policy applies to EVERY runtime and every isolation path — harness `Agent()`
dispatches, orchestrator-worktree process spawns, and sequential dispatch alike. Never
block indefinitely waiting for a signal; verify via filesystem and git state.

**A recorded worker** (`worktree worker-record`) whose process is gone or has exited skips Probes and
Verdicts: its work is in its own worktree, not in this checkout or its plan index. Set `AGENT_ID` to its `agentId`
and decide with the block of the supervised-worker sweep in `execute-phase/steps/executor-isolation-dispatch.md`.

## Probes (per plan in the wave)

The run record holds the dispatch time and the expected branch of each plan. In the block below, write the run id for `{run}` and the plan id for `{plan_id}`.

```bash
gsd_run check plan-completion --run {run} --plan {plan_id}
```

The verb owns the probe rules:

- A SUMMARY counts as new only when it was written after the dispatch. A blocked SUMMARY of an earlier run of the plan is not the result of this run.
- A SUMMARY with `status: blocked` is no completion record. The plan index owns that rule.
- The commits come from the evaluation-scope resolver. It matches the commit subject, accepts a plan number with or without a zero, and reads only the expected branch (#4003, #4619, #4748, #5164). The window is 1 hour.

The answer has `state`, `reason`, `message`, `summary_exists`, `summary_is_new` and `commits_found`.

## Verdicts

**`state` is `unavailable`:** the commit scope could not be resolved (#5170). The commit probe has no answer. Do not read it as "no matching commits", do not route to the failure handler on it, and do not re-dispatch an executor. Show `⚠ Commit probe unavailable for {Plan ID}: {reason}` and stop for the user.

**`state` is `unknown`, or the call fails:** the plan cannot be judged. Show the output and stop for the user.

**`state` is `blocked`** (SUMMARY.md exists and the plan is open): the plan is not complete, whatever was
committed. This run stopped. Report the plan with the blocker of the SUMMARY and route to the failure handler in step 6, without waiting.

**`state` is `open` and `summary_exists` is true:** an earlier run wrote the blocked SUMMARY, or one of the two
evidences is missing. Treat a blocked SUMMARY of an earlier run as a SUMMARY that does not exist yet.

**If SUMMARY.md exists, the plan is recorded, AND matching commits are found:** the agent completed
successfully — treat the plan as complete WITHOUT requiring another terminal child
response, proceed to step 5, and do NOT re-dispatch a fresh executor for this plan:
the work is already committed, and a second executor would redo it on top of itself.
Log: `"✓ {Plan ID} completed (verified via spot-check — completion signal not received)"`.

**If SUMMARY.md does NOT exist after a reasonable wait:** the agent may still be
running or may have failed silently. Check `git log --oneline -5` for recent
activity. If commits are still appearing, wait longer. If no activity, report the
plan as failed and route to the failure handler in step 6.

Evidence is BOTH probes or neither: a SUMMARY without matching commits, and matching
commits without a SUMMARY, are each incomplete evidence — never auto-complete on one
of them. When an abnormal end reconciles to no completion evidence, it stays failed:
route to the failure handler exactly as a normal failure would, and let the
safe-resume gate handle any un-summarized commits on the next run.
