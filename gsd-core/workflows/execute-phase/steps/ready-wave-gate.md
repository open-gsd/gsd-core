# Ready-wave gate (#4628)

Read and follow this fragment from `execute-phase.md` step 1
(`discover_and_group_plans`). It owns the #4628 readiness rules, the external-job and `mark-and-skip` skips, and
what a cross-AI delegation must do whatever `workflow.compact_content` is, so the host
stays inside its ADR-857 Phase 6 byte budget (#1168).

`phase-plan-index` now exposes, additively: `ready_plans` (top level), and —
on every INCOMPLETE plan — `ready` plus `unresolved_dependencies`. `runnable`
keeps its #2830 meaning ("not halted-blocked") and says nothing about
completion evidence: a runnable plan whose dependencies lack a SUMMARY is not
DAG-ready.

**Read the whole index.** If any of the step 1 read's output was cut or shortened,
run that block again with its output sent to a file and read the file to its end
before filtering: a plan the cut hides would read as one that does not exist.

**Named skip (#4628):** additionally skip any incomplete plan whose `ready` is
`false` — it has direct dependencies without completion evidence, and
dispatching it would violate the declared DAG — and report it by name with the
missing predecessors: "Skipping {plan.id}: incomplete predecessor
{unresolved_dependencies.join(', ')}". Readiness is transitive: a ready
plan's own dependencies are already complete, so **a not-ready plan must
never be dispatched before the read that finds its dependencies complete,
even when a later wave's plans are ready**. In a plain run that read is the
wave-boundary refresh (`execute-phase/steps/wave-refresh.md`, #5966). A run that
executes its plans inline (`--interactive`, or Copilot's `COPILOT_SEQUENTIAL`) reads
the index again only to end (`execute-phase/steps/inline-run-end.md`), so there a not-ready
plan waits for the next run.

**External job (#1165, #5966).** Step 1 and every wave-boundary refresh also skip an incomplete plan that has
an external job, which the index lists as ready too: a `.planning/async-jobs/*.json` manifest, whatever its
`status`, whose `plan_id` names the plan by its `id`, or else by its phase and plan number, padded or not and
joined by `-` or `.` (`03-01` or `3.1` for `03-01-train`). Dispatching it would run the job twice. Report it
by name: "Skipping {plan.id}: external job {job_id} is {status} ({manifest path})", and reconcile it only as
`docs/reference/planning-artifacts.md` says for that `status`. A job that is still waiting holds back only this
plan: the run goes on with its other plans. If reconciling writes the plan's SUMMARY, run the
read again and filter its answer from the start. When a plan the other skips leave in the
selection is named by two manifests, or by one that is not valid JSON or has a `version` or `status` which
that document does not recognize, dispatch nothing and report the manifests: step 1 ends the run as below, a
refresh as `wave-refresh.md` says. A plan the index counts complete (`has_summary: true`) is not in the
selection, so its old manifests stop nothing. A manifest left over from an earlier milestone can name a new
plan that has the same number: say in the report that the user can remove a file that is not for this plan,
and never remove one yourself.

**A plan the user chose to `mark-and-skip` (#5966).** Step 1 and every wave-boundary refresh also skip a plan for
which the user made that choice at `safe_resume_gate` in this run. It has no SUMMARY, so the index lists it as ready.
Report it by name: "Skipping {plan.id}: skipped by the user at safe_resume_gate". A plan either skip drops is not
ready for `cross_ai_delegation` either, whatever `--cross-ai` or its frontmatter says.

**A plan skipped this way is not done either.** End the run, before step 1's all-filtered decision, when no plan is
left in the selection and one that the run's filters keep has an external job or was chosen to `mark-and-skip`, even
if another skip also applies to it. `verification all-summarized`
reads the index, not the manifests or the user's choice. With every other plan complete, it can therefore answer `resume-at-gates` and send an unfinished phase to verification. Print a report headed
`## Phase {X}: {Name} Execution Stopped`, those last two words in English whatever `response_language` is
because the workflows that launch this one look for them, name each incomplete plan the run's filters keep with
its reason, present the footer of `wave-refresh.md` § When the run stops, and exit. A run that has `--wave` and
skipped such a plan ends the same way after its other plans, before `aggregate_results`, instead of reporting a
finished wave or going on to verification. A run that executes its plans inline, with `--wave` or without, never ends
this way: with no plan left, or after its other plans, it reads `execute-phase/steps/inline-run-end.md`, which finds
such a plan incomplete and names it. Only a plan that the run's
filters keep counts: with `--wave 1`, one skipped in wave 3 does not end the run this way. In any run, step 6 of
`execute_waves` does not call such a plan's wave complete: it prints `## Wave {N}: {skipped plan ids} not done` in
place of `## Wave {N} Complete`.

**Cross-AI delegation (#5966).** `cross_ai_delegation` runs after this read. Its full text in
`execute-phase/detail/elaboration.md` is not read when `workflow.compact_content` is `true`, so these rules are here:

- **Start from a clean tree.** Before a plan's first attempt,
  `git status --porcelain -uall --ignore-submodules=none -- ':!.planning'` must list nothing: the command's changes
  cannot be told from ones that are already there. If it lists something, show it and ask: **go on** (all of it is
  committed with this plan's work), **clean up first** (the user commits, stashes or ignores it, then check again), or
  **skip** or **abort** as below. Then note the branch, `HEAD` and `git for-each-ref refs/heads refs/stash`. Before a
  wave's first attempt, also run `git rev-parse HEAD > "$(git rev-parse --absolute-git-dir)/gsd-handoff/pre-merge-head"`:
  step 5.6 installs from a lockfile that changed since that commit, and step 5.5, which records it for a wave that merges
  worktrees, does not run for a wave delegation handles whole.
- **See that the work is here.** After an attempt succeeds, that branch must still be checked out, no other entry of
  that ref list may be new or changed, and there must be a new commit, or something the check lists now and did not
  before. If not, show the user what you found and ask whether all of the plan's work is on this branch. If some of it
  is not, it counts as work that cannot be committed.
- **Commit the work before the plan counts as complete.** The build and test gate reads the working tree, but a
  worktree executor starts from `HEAD`: changes the command left uncommitted pass the gate and are missing for the
  plans that depend on them. Before writing the plan's `SUMMARY.md`, commit everything
  the same check lists now: `git add -A -- ':!.planning'` (it exits 1 when `.planning/` is ignored, and still adds the
  rest), then `git commit -m "{type}({phase}-{plan}): {description}" -- ':!.planning'`, which leaves what the user staged
  in `.planning/` staged, hooks on, on the branch the run is on (`handle_branching`
  settled it; the branch check in `agents/gsd-executor.md` is for an agent's own branch). Generated output goes in
  `.gitignore` first, not in the commit. A command that committed its own work leaves nothing to commit. Afterwards
  the check must list nothing.
- **Then record it.** Write the `SUMMARY.md`, update STATE and ROADMAP, and commit the three with
  `gsd_run query commit`. It exits 0 even when a hook refuses, so check: unless the `reason` it gives starts with
  `skipped_`, or the project root is not a git repository, `git status --porcelain` on the three files must list
  nothing. Otherwise show its answer to the user, and start nothing else until the three are committed or the user
  aborts; the report of an aborted run names the files. All of this comes before the next delegated plan, the gate and
  any wave.
- **When the work cannot be committed** (a hook refuses, or the check still lists something), the delegation failed.
  Write no `SUMMARY.md`, count the plan complete nowhere, name the files, and offer **retry** / **skip** / **abort**.
- **With `sub_repos` or git submodules**, make the same checks and the same commit in each of them first
  (`git -C {repo}`), then in the project's own repository, if it is one. New work in any of them counts as work that is
  here. In the project's own repository leave the sub-repos' directories out as you do `.planning/`, but never a
  submodule: the commit it now points to is part of the work.
- **skip and abort.** On **skip**, if the failed attempt left a `SUMMARY.md` for the plan, tell the user and delete it:
  the index would count the plan complete, and no executor would run it. On **abort**, a run without `--wave`,
  `--interactive` or `COPILOT_SEQUENTIAL` ends at § When the run stops of `wave-refresh.md`, which prints its report.
  An inline run reads `execute-phase/steps/inline-run-end.md` at once and counts the aborted plan as failed there, also
  when its `SUMMARY.md` is written: the index would count it complete.

**Waiting is not done (#4628).** In step 1's all-filtered decision (the
`exit-not-ready` outcome of `verification all-summarized`, #6096), after the
#2830 blocked exit and before the all-summarized routing:

> **No filter is active, no blocked-plan skip occurred, and at least one
> filtered plan was skipped because `ready: false` (#4624 cross-reference; #4628 scope)** — the wave
> is WAITING on incomplete predecessors, not finished: report "Phase waiting:
> {plan ids} await incomplete predecessors {unresolved_dependencies} —
> dispatch the ready wave, then re-run." → exit. Do not fall through to the
> completion states; nothing here is a completion state. (The ready plans
> themselves were already dispatched this run — the executor wave loop
> dispatches every ready plan of the earliest ready wave, and the
> wave-boundary refresh dispatches each later wave, adding each plan whose
> dependencies complete during the run; an inline run has no refresh. A refresh that finds nothing ready stops by `wave-refresh.md`'s rule,
> naming these plans in this report's form.)

This ordering is fail-closed: a later wave is never selected while any
predecessor is incomplete, because a ready plan's own dependencies are
complete by construction — anything not ready is reported, and the run stops
at the waiting condition when nothing is ready, at step 1 or at a refresh.
