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

From the caller: `DISPATCH_TS`, `EXPECTED_BRANCH`. Write their values into the block below.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
# For each plan in this wave, check if the executor finished:
SUMMARY_EXISTS=$(test -f "{phase_dir}/{plan_number}-{plan_padded}-SUMMARY.md" && echo "true" || echo "false")
# A blocked SUMMARY left by an earlier run of the plan is not this run's result: only one written after DISPATCH_TS is.
SUMMARY_IS_NEW=$(node -e 'const [f,t]=process.argv.slice(1);process.stdout.write(String(require("fs").statSync(f).mtimeMs>=Date.parse(t)))' "{phase_dir}/{plan_number}-{plan_padded}-SUMMARY.md" "${DISPATCH_TS}" 2>/dev/null) || SUMMARY_IS_NEW=false
# A SUMMARY with `status: blocked` is no completion record; the CLI owns that rule. Read this plan's entry in `plans`
# (an `@file:` answer names the file that holds the JSON).
gsd_run query phase-plan-index "{phase_number}" ${GSD_WS:+--ws=${GSD_WS##* }}
# #5164: the plan's commits come from the evaluation-scope resolver — anchored on the SUBJECT,
# zero-pad tolerant (#4003, #4619, #4748), reachable from THIS branch only (the former
# any-branch lookup let a commit on another branch satisfy the probe); the 1-hour window stays.
# Exit 69 (UNAVAILABLE) is the resolver saying "could not look": an empty COMMITS_FOUND is then NOT "no commits".
COMMITS_SCOPE=$(gsd_run check evaluation-scope --plan "{phase_number}-{plan_padded}" --ref "${EXPECTED_BRANCH}" --commits-only --committed-since "1 hour ago" --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null) && COMMITS_SCOPE_RC=0 || COMMITS_SCOPE_RC=$?
COMMITS_FOUND=""
if [ "$COMMITS_SCOPE_RC" -eq 0 ]; then COMMITS_FOUND=$(printf '%s' "$COMMITS_SCOPE" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const c=JSON.parse(s).commits;process.stdout.write(c.length?c[0].sha:'')}catch{}})"); fi
COMMITS_SINCE_DISPATCH=$(git log "${EXPECTED_BRANCH}" --since="${DISPATCH_TS}" --oneline | head -1)
```

## Verdicts

**If `COMMITS_SCOPE_RC` is non-zero** (`69` `UNAVAILABLE`: the commit scope could not be resolved, #5170): the commit probe has no answer. Do not read the empty `COMMITS_FOUND` as "no matching commits", do not route to the failure handler on it, and do not re-dispatch an executor: surface `⚠ Commit probe unavailable for {Plan ID} (evaluation-scope exit {COMMITS_SCOPE_RC})` and stop for the user.

**The plan's state** is its entry in `plans` (the one whose `id` is this plan's): `has_summary: true` is
recorded, `false` is open. No entry, an `error` or a failed call is unknown: show the output and stop for the user.

**If SUMMARY.md exists and the plan is open** (it says `status: blocked`): the plan is not complete, whatever
was committed. With `SUMMARY_IS_NEW` `true` this run stopped: report the plan with the SUMMARY's blocker and
route to the failure handler in step 6, without waiting. Otherwise an earlier run wrote it: treat it as a
SUMMARY that does not exist yet.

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
