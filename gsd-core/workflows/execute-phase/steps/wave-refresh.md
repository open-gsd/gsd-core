# Wave-boundary refresh (#5966)

Read and follow this fragment from `execute-phase.md` step 9 of `execute_waves`. Read it also from
`cross_ai_delegation` when delegation leaves `execute_waves` no plan to run or the user aborts it. It owns the
rule for what a plain run does after each wave, so the host stays inside its byte budget.

A plain run here is one without `--wave` or `--interactive`. `--wave N` keeps its meaning: one wave,
then `partial-wave.md` decides what follows. A `--wave` run reads this fragment only to stop, when a failure in its
wave is unresolved (step 2 below says when). It goes directly to § When the run stops. Its `RUN_SCOPE` is the
incomplete plans of wave {WAVE_FILTER} in step 1's read that the `--gaps-only` filter (when set) keeps.
`--interactive` runs plans inline instead of `execute_waves`. So does a Copilot run that takes
`check_interactive_mode`'s inline path (`COPILOT_SEQUENTIAL`). Neither reads this fragment, so they record no
`RUN_SCOPE`.

## The run's original scope

Step 1 of `discover_and_group_plans` fixes `RUN_SCOPE` once: the ids of every incomplete plan in that first read
that the `--gaps-only` filter (when set) keeps. The `ready` and `blocked_by` values of a plan do not matter here. A plan
that `ready-wave-gate.md` skipped for its external job or for `mark-and-skip` is in the scope too. A refresh never
widens it. A plan id that was not in that first read is never dispatched by this run, even when it is ready.

The run keeps four more sets beside it:

- The plans it has dispatched. A plan whose delegation failed is not among them until the normal executor runs it.
- The plans it saw fail at step 6 or 7 that the user continued past.
- The plans the user chose to `mark-and-skip` at `safe_resume_gate`.
- The plans whose failed cross-AI delegation the user chose to `skip`.

Retrying and continuing are separate choices at step 6 or 7, and a refresh never dispatches a plan again. So a plan
a retry completed never enters the second set. All five live in this run's context, not on disk.

A resumed run (`/gsd:pause-work`, then `/gsd:execute-phase` in a fresh session) is a new run. Its step 1 records a new
`RUN_SCOPE` from what is still incomplete, and all four sets start empty. A plan that failed with a SUMMARY reads as
complete to it, so its own `verify_phase_goal` judges that plan.

Within one run, stop as below if `RUN_SCOPE` or any of the sets can no longer be stated. Do not put an
empty one in its place: an empty scope would read as "nothing incomplete" and continue into verification.

## One wave per entry

`execute_waves` runs one wave each time it is entered. Step 1's selection supplies the first, and this fragment
supplies every later one. So a plain run never goes back to a later wave of step 1's selection.

Its heartbeats (`wave {N}/{M}`) count across the run. `{N}` is the number of waves this run has dispatched, the current
one included. `{M}` is `{N}` plus the waves after the current one in the selection it came from. That is step 1's
selection for the first wave and the latest refresh's after that, so `{M}` can change at a refresh.

## After each wave

1. **Reconcile first.** After an `execute_waves` wave, every plan in it has reached a terminal state. Steps 5 to 8 have
   run for it (step 8 is skipped when a failure is unresolved). When `cross_ai_delegation` sent you here instead, no
   executor ran. The **Cross-AI delegation** rule of `ready-wave-gate.md` must have been followed for each plan it
   handled. The plan's work is then in `HEAD`, where the next wave's worktree executors start. If any of that
   is still open, do it first.

   Each plan wrote a validated SUMMARY and counts as dispatched, but a SUMMARY does not say the project still builds.
   So every wave it handled whole must have been through the post-merge build and test gate. Without that, a build
   broken in one wave goes unnoticed while later waves run on top of it. With the work committed,
   run step 5.6 and then step 5.8 for each such wave that has not had them yet. Do this before anything else here.
   `workflow.post_merge_gate` still decides whether the gate runs its commands. A failure gets step 5.8's choices, as in
   any other wave. Steps 5, 5.5, 5.7, 5.75 and 6 to 8 stay skipped for such a wave. Delegation validated the SUMMARY and
   updated STATE and ROADMAP itself.

   A failed delegation never reaches this step: retry and skip resolve it first, and an abort goes directly to § When
   the run stops. So step 2 has no checkpoint or failed plan to read, and the refresh goes on at step 3.
2. **Stop instead of refreshing** when any of these holds:
   - A checkpoint is still awaiting the user's response.
   - A failure is unresolved: a plan of the finished wave failed and no retry completed it. A choice to continue at
     step 6 or 7 resolves it.
   - Every plan of the finished wave failed and no retry completed one: `failure_handling`'s systemic
     stop. Steps 6 and 7.3 offer no Continue for such a wave. Once a retry completes one of its plans, ask
     Continue/Stop for each plan still failed before applying the condition above.
3. **Re-read the index** from the orchestrator's worktree with the block below. Fenced blocks are separate
   shells, so it sets the phase number again and finds the root the way the `execute_waves`
   cwd-drift guard does (#48). `@file:<path>` is `output()`'s form for an index over 50,000 characters. The
   CLI prints that file's JSON in its place (#1891). If the pointer itself arrives, the block does the same, as
   `initialize` does. It fails closed. It stops on a failed read and on an `@file:` path it cannot
   read. It stops on an answer that is not a JSON plan index, and on one that carries a top-level `error` or no
   plans. `phase-plan-index` answers so, with exit 0, for a phase it cannot find or that matches more than one
   directory.

   Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop. Give it the value step 1's read had: another one would read another set of plans.

```bash
: "${GSD_WS?}"
[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || { echo "FATAL: not inside a git worktree (#48)." >&2; exit 1; }
ORCHESTRATOR_WT=$(gsd_run query project-context --raw) || exit
[ -n "$ORCHESTRATOR_WT" ] || { echo "FATAL: the re-read resolved no worktree root (#48)." >&2; exit 1; }
case "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" in agent-*|worktree-agent-*|worktree-wf_*) echo "FATAL: orchestrator cwd is inside an agent worktree; run the execute_waves cwd-drift guard (#48)." >&2; exit 1 ;; esac
PHASE_NUMBER="{phase_number}"
PLAN_INDEX=$(cd "$ORCHESTRATOR_WT" && gsd_run query phase-plan-index ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_NUMBER}") || { echo "FATAL: the phase-plan-index re-read failed; stop, never dispatch from an empty index." >&2; exit 1; }
# `@file:<path>` stands for the JSON in that file (an index over 50,000 characters).
if [[ "$PLAN_INDEX" == @file:* ]]; then
  INDEX_FILE="${PLAN_INDEX#@file:}"
  PLAN_INDEX=$(cat "$INDEX_FILE") || { echo "FATAL: the phase-plan-index re-read answered with $INDEX_FILE, which cannot be read; stop, never dispatch from it." >&2; exit 1; }
fi
# A bare PLAN.md is a plan whose id is empty.
INDEX_KIND=$(printf '%s' "$PLAN_INDEX" | node -e 'const i = JSON.parse(require("fs").readFileSync(0).toString("utf8")), p = i.plans; console.log(i.error !== undefined || (Array.isArray(p) && p.length === 0) ? "no-plans" : p.every((x) => typeof x.id === "string") ? "plans" : "other");' 2>/dev/null) || INDEX_KIND=other
case "$INDEX_KIND" in
  plans) ;;
  no-plans) printf '%s\n' "$PLAN_INDEX" >&2; echo "FATAL: the phase-plan-index re-read found no plans; stop, never dispatch from an empty index." >&2; exit 1 ;;
  *) echo "FATAL: the phase-plan-index re-read is not a plan index; stop, never dispatch from it." >&2; exit 1 ;;
esac
# The index can be long enough for the output to be cut before it is read, so a file holds it too. gsd-tools
# removes `gsd-` files over five minutes old from the `gsd` folder of its own temp directory, normally this
# one, but only when it writes an answer over 50,000 characters there, so the copies can stay. Under Git Bash,
# `cygpath -m` names it as Windows tools do: they cannot open a `/tmp/` path.
INDEX_COPY=$(mkdir -p "${TMPDIR:-/tmp}/gsd" && mktemp "${TMPDIR:-/tmp}/gsd/gsd-plan-index-XXXXXX") && printf '%s\n' "$PLAN_INDEX" > "$INDEX_COPY" && echo "The whole plan index is also in $(cygpath -m "$INDEX_COPY" 2>/dev/null || printf '%s' "$INDEX_COPY"): read it there if this output is cut." >&2
printf '%s\n' "$PLAN_INDEX"
```

The block prints the index, and on stderr the path of a file that holds it too. If any of the output was
cut or shortened, read that file to its end before filtering. With no path printed, or that file gone, run the
block again with its output sent to a file. A plan the cut hides would read as one that does not exist, and the run
could go on to verification without it. Apply § Filtering from step 1 again, the #4628
readiness skip and the `blocked_by` skip included. Then:

- Keep only plans in `RUN_SCOPE`.
- Drop every plan this run already dispatched (a retry belongs to step 6 or 7, never to a refresh).
- Drop every plan the user chose to `mark-and-skip` at `safe_resume_gate`, by the rule in `ready-wave-gate.md`. It
  has no SUMMARY, so the index still lists it as ready.
- Drop every plan that depends on a plan this run saw fail at step 6 or 7 and the user continued past. The dependence
  can be direct or through another dropped plan. The index counts a written SUMMARY as complete even when its
  spot-check failed. So such a dependent reads `ready: true` with nothing unresolved: find it by its `depends_on`. An entry
  there can be a short form instead of an `id`. Ignoring case, it names the first of these that exists:
  - the plan with that `id`
  - the plan whose phase and plan number it is (`24-01` names `24-01-auth-hardening`, and `PROJ-24-01-auth` under a
    project code)
  - the plan with that bare plan number (`01`)

  An entry that fits more than one plan names each of them here. Continuing lets the run go on, never the failed
  plan's dependents.
- Last, drop every plan that has an external job, by the **External job** rule of `ready-wave-gate.md`. Where that
  rule dispatches nothing because of a plan's manifests, stop as below and report the manifests.

This re-read is the only thing that widens the selection: a plan that became ready because its
predecessor finished is dispatched here, never earlier. From here on, a plan's JSON (`id`,
`files_modified` and the rest) comes from this read, not step 1's. The blocks that look a plan up by its `id` at
dispatch read the index once more themselves.

4. **Stop on no progress:** the refreshed selection is empty while an incomplete plan in `RUN_SCOPE`
   remains. A refresh never selects a plan this run already dispatched, so it can never select the
   same plans again. Each refresh either dispatches plans no earlier wave ran or stops here.
5. **Dispatch** the earliest wave of the refreshed selection along the path step 1's selection took:
   - First run the pre-wave dependency check on that wave's plans (step 7b,
     `gsd-core/references/execute-phase-between-wave-reset.md`). In a plain run this is the only place it runs, because step 7b
     comes before the refresh has chosen them.
   - Then run `cross_ai_delegation` over that wave's plans only. Leave out each plan the user already chose to `skip`
     there: it goes to the normal executor.
   - Then run `execute_waves` from its entry, the cwd-drift guard first, for the plans delegation did not handle.

   When delegation handles all of them, run this fragment again from step 1. That puts the wave through the build and
   test gate before the next re-read. The run ends if the user aborts a delegation, in this wave or the first. Then go
   directly to § When the run stops, and report the aborted plan as failed.

**When the refreshed selection is empty and no incomplete plan in `RUN_SCOPE` remains**, the wave loop is
done. Stop as below, naming the plan, when either holds:

- The index lists an incomplete plan whose id was not in step 1's read.
- This run continued past a failed plan at step 6 or 7. Its SUMMARY makes it complete to the index, and
  this run counts it failed.

Otherwise continue to `aggregate_results` as before.

## When the run stops

Every stop above ends here, the one for a failed plan the user continued past included. So does a
`--wave` run with a failure unresolved. This is the partial-wave rule
(`partial-wave.md`) applied to a plain run, and it replaces
`aggregate_results` for this run. Print the `aggregate_results` table for what did run, headed
`## Phase {X}: {Name} Execution Stopped` instead of `Execution Complete`. Keep the words
`Execution Stopped` in English whatever `response_language` is: the workflows that launch this one look
for them. Then:

- Report every failed or incomplete plan in `RUN_SCOPE` by name with its reason:
  - blocked by halted `{blocked_by}`
  - waiting on incomplete predecessors `{unresolved_dependencies}` (2b's form, from `ready-wave-gate.md`), leaving out
    those this run has completed since that read
  - waiting on failed `{plan ids}`
  - its SUMMARY says `status: blocked`
  - failed
  - awaiting a checkpoint
  - waiting on its external job (`external_job_waiting`), or, once that job has ended, its manifest's `status`
  - skipped by the user at `safe_resume_gate`
  - not started because the run stopped first
  - when none of these holds, what kept it from finishing
- Name every incomplete plan whose id was not in step 1's read as added after this run started.
- Find each failed plan that wrote a `SUMMARY.md`. Look for the file: a stop at step 2 comes before the re-read, so
  the index in hand can be older. Say in the report what the next run does:
  - It skips the plan. Only a `status: blocked` SUMMARY reads as none, so that plan runs again.
  - It dispatches the dependents this stop held back that nothing else blocks. With `--wave`, those are only the ones in
    the wave it names. A SUMMARY that says `status: halted` still holds them back.
- To execute the plan again first, the user deletes its `SUMMARY.md` before re-running (and commits the deletion when
  `.planning/` is tracked). If the plan has commits, they are still there. `safe_resume_gate` checks only the active
  incomplete plan, once, before step 1. It offers `re-execute from scratch` for that one when it finds production commits
  of the plan and no external job for it. For any other plan without an external job, the user reverts its commits
  first, or it runs on top of them without a prompt.
- Do NOT run `verify_phase_goal`, and do NOT mark the phase complete in ROADMAP or STATE.
- Leave `REQUIREMENTS.md` as the waves left it, and say so in the report when this run counts a plan
  failed. That plan's SUMMARY can have let its executor or step 5.7 (`post-wave-requirements.md`) mark a requirement
  `Complete`. The mark stays until a later run reaches `verify_phase_goal`, whose `gaps_found` verdict
  reverts it (`execute-phase-requirement-revert.md`).
- Present the footer below, then exit: skip the rest of `execute-phase.md`. Fill in the flags this run had:
  - `{gaps_flag}` is `--gaps-only` when this run had it, and nothing otherwise. Without the flag, the next run would take
    in plans this one left out.
  - After it, add `--cross-ai` or `--no-cross-ai` when this run had one. Without it, the config decides again which
    plans go to the external command.
  - When this run had `--wave N`, add its command to the footer too:
    `/gsd:execute-phase {phase} --wave {WAVE_FILTER} {gaps_flag} ${GSD_WS}  # Run only this wave's incomplete plans`.

```markdown
## Phase {X}: stopped with failed or incomplete plans

{failed or incomplete plan ids, each with its reason}

/gsd:execute-phase {phase} {gaps_flag} ${GSD_WS}    # Continue remaining waves once the reasons above are cleared
```
