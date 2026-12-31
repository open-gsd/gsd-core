Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

# Executor Progress Policy (#4218)

Read this before treating any executor as stalled.

The run record holds the dispatch time and the expected branch of each plan.

## A working executor is never steered

The stall threshold measures a period **without meaningful progress**. It is not a maximum
total runtime, and it is not a budget the executor has to finish inside. A plan with a long
verification or closeout tail legitimately spends many minutes between its last commit and
its SUMMARY.

Reconcile activity as well as artifacts:

- **Commits exist and SUMMARY.md is missing, with recent meaningful activity → KEEP
  WAITING.** Do not steer it, do not interrupt it, do not re-dispatch it. Recent
  RED/GREEN/REFACTOR commits, passing verification, or ongoing reasoning/tool telemetry
  from the child are all meaningful activity.
- **Only after `${EXECUTOR_STALL_THRESHOLD_MINUTES}` of no meaningful progress** — measured
  from the LAST sign of progress, not from dispatch — may the pause in step 3 fire, and it
  asks the user; it does not act on its own.

## Never inject urgency or finalization instructions into a live executor

Messages of the "Finalize immediately", "wrap up now", "you are taking too long" family are
forbidden: they arrive mid-verification and turn a correct run into a truncated one. If an
executor must be stopped, the pause in step 3 is the only route, and `kill and retry` is a
clean restart — not a nudge.

## The absence of a local OS test/build process is NOT idleness

The orchestrator cannot see the child's work that way. A native subagent runs in the
runtime's own session, not as a visible local process, and an executor between two tool
calls — reasoning, reading a file, waiting on a runtime round-trip — shows no process at
all. Judge progress ONLY by the signals this workflow names: commits on the expected
branch, the SUMMARY, and the child's own activity. A process listing is not one of them.

## A `harness-worktree` executor's commits are not on the expected branch (#6117)

For a plan dispatched with `isolation="worktree"` (its stored step-2.5 decision is `harness-worktree`), the executor
commits to its own temporary agent branch in its own worktree and writes its SUMMARY there. Both reach
`${EXPECTED_BRANCH}` and the phase directory only when step 5.5 merges the wave, so the `${EXPECTED_BRANCH}` probe
reads no progress from an executor that is committing normally. The agent branch is learned only after the `Agent()`
call returns (`worktree.record-agent`). The probe therefore reads the commits of the plan across
every local branch (`--all-branches` of the evaluation-scope resolver: the gates keep the reachable-from-ref
contract), by the token their subject carries (`type(<phase>-<plan>): …`). Ask the run. Add `--harness-worktree`
for a plan whose stored decision is `harness-worktree`, and for no other plan:

```bash
gsd_run check plan-progress --run {run} --plan {plan_id} --harness-worktree
```

For every other plan run the command without that flag. It then reads the branch of the dispatch only.

The answer has `last_plan_commit`, `last_branch_commit`, `idle_minutes`, `stalled` and `reason`.

Run it again every `${EXECUTOR_STALL_INTERVAL_MINUTES}` minutes with the other probes. The no-progress clock runs from the
latest of the dispatch, the newest commit on the expected branch and the newest commit of the plan. `stalled` is true
only when `idle_minutes` is `${EXECUTOR_STALL_THRESHOLD_MINUTES}` or more and no SUMMARY exists. Apply the pause only
then and only when no completion signal arrived. A `reason` that is not null means a scope that could not be read. It
never counts as progress, and it never stops or steers the executor.

The match is by commit subject and committer date. A rebase or cherry-pick of an old plan commit can read as progress.
So can a concurrent run of the same phase and plan in another worktree. That errs toward waiting, which
is the safe side of the pause.

## If a stalled executor ran in an isolated worktree

`kill and switch to inline execution` edits the primary checkout — see worktree recovery
policy (`execute-phase/steps/worktree-recovery-policy.md`). Prefer `kill and retry` in a
fresh worktree; inline execution requires explicit confirmation, never the default.
