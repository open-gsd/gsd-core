# Ready-wave gate (#4628)

Read and follow this fragment from `execute-phase.md` step 1
(`discover_and_group_plans`). It owns the #4628 readiness rules and the external-job and `mark-and-skip` skips. It also
says what a cross-AI delegation must do whatever `workflow.compact_content` is. So the host
stays inside its ADR-857 Phase 6 byte budget (#1168).

`phase-plan-index` now exposes, additively: `ready_plans` (top level), and —
on every INCOMPLETE plan — `ready` plus `unresolved_dependencies`. `runnable`
keeps its #2830 meaning ("not halted-blocked") and says nothing about
completion evidence: a runnable plan whose dependencies lack a SUMMARY is not
DAG-ready.

**Read the whole index.** If any of the step 1 read's output was cut or shortened,
run that block again with its output sent to a file. Read the file to its end
before filtering: a plan the cut hides would read as one that does not exist.

**Named skip (#4628):** additionally skip any incomplete plan whose `ready` is
`false` — it has direct dependencies without completion evidence, and
dispatching it would violate the declared DAG — and report it by name with the
missing predecessors: "Skipping {plan.id}: incomplete predecessor
{unresolved_dependencies.join(', ')}". Readiness is transitive: a ready
plan's own dependencies are already complete. So **a not-ready plan must
never be dispatched before the read that finds its dependencies complete,
even when a later wave's plans are ready**. In a plain run that read is the
wave-boundary refresh (`execute-phase/steps/wave-refresh.md`, #5966). An inline run has
`--interactive` or Copilot's `COPILOT_SEQUENTIAL`. It reads
the index again only to end (`execute-phase/steps/inline-run-end.md`), so there a not-ready
plan waits for the next run.

**External job (#1165, #5966).** Step 1 and every wave-boundary refresh also skip an incomplete plan that has
an external job, which the index lists as ready too. Such a plan has a `.planning/async-jobs/*.json` manifest, whatever
its `status`, whose `plan_id` names the plan. The name is the plan's `id`, or else its phase and plan number, padded or
not and joined by `-` or `.` (`03-01` or `3.1` for `03-01-train`). Dispatching it would run the job twice. Report it
by name: "Skipping {plan.id}: external job {job_id} is {status} ({manifest path})", and reconcile it only as
`docs/reference/planning-artifacts.md` says for that `status`. A job that is still waiting holds back only this
plan: the run goes on with its other plans. If reconciling writes the plan's SUMMARY, run the
read again and filter its answer from the start.

Dispatch nothing and report the manifests when a plan the other skips leave in the selection has one of these:

- two manifests that name it
- a manifest that is not valid JSON
- a manifest with a `version` or `status` which that document does not recognize

Step 1 then ends the run as below, and a refresh as `wave-refresh.md` says. A plan the index counts complete
(`has_summary: true`) is not in the selection, so its old manifests stop nothing. A manifest left over from an earlier
milestone can name a new plan that has the same number. Say in the report that the user can remove a file that is not
for this plan. Never remove one yourself.

**A plan the user chose to `mark-and-skip` (#5966).** Step 1 and every wave-boundary refresh also skip a plan for
which the user made that choice at `safe_resume_gate` in this run. It has no SUMMARY, so the index lists it as ready.
Report it by name: "Skipping {plan.id}: skipped by the user at safe_resume_gate". A plan either skip drops is not
ready for `cross_ai_delegation` either, whatever `--cross-ai` or its frontmatter says.

**A plan skipped this way is not done either.** This is for an external job and for `mark-and-skip`. Such a plan counts when the run's filters keep it, even if another skip also
applies to it. If there is one and no plan is left in the selection, end the run before step 1's all-filtered
decision. `verification all-summarized`
reads the index, not the manifests or the user's choice. With every other plan complete, it can therefore answer `resume-at-gates` and send an unfinished phase to verification.

To end the run, print a report headed `## Phase {X}: {Name} Execution Stopped`. Keep those last two words in English
whatever `response_language` is, because the workflows that launch this one look for them. Name each incomplete plan the
run's filters keep with its reason, present the footer of `wave-refresh.md` § When the run stops, and exit.

A run that has `--wave` and skipped such a plan ends the same way after its other plans, before `aggregate_results`. It
does not report a finished wave or go on to verification. An inline run, with `--wave` or without, never ends
this way. With no plan left, or after its other plans, it reads `execute-phase/steps/inline-run-end.md`. That file finds
such a plan incomplete and names it. Only a plan that the run's
filters keep counts: with `--wave 1`, one skipped in wave 3 does not end the run this way. In any run, step 6 of
`execute_waves` does not call such a plan's wave complete: it prints `## Wave {N}: {skipped plan ids} not done` in
place of `## Wave {N} Complete`.

**Cross-AI delegation (#5966).** `cross_ai_delegation` runs after this read. Its full text in
`execute-phase/detail/elaboration.md` is not read when `workflow.compact_content` is `true`, so these rules are here:

- **Start from a clean tree.** Before a plan's first attempt,
  `git status --porcelain -uall --ignore-submodules=none -- ':!.planning'` must list nothing: the command's changes
  cannot be told from ones that are already there. If it lists something, show it and ask for one of these:
  - **go on**: all of it is committed with this plan's work
  - **clean up first**: the user commits, stashes or ignores it, then check again
  - **skip** or **abort** as below

  Then note the branch, `HEAD` and `git for-each-ref refs/heads refs/stash`. Before each
  attempt, a retry included, also save the index, which holds what the user has staged:

  ```bash
  # gsd-handoff:begin delegation-index-before
  _GSD_HANDOFF="$(git rev-parse --absolute-git-dir)/gsd-handoff" && mkdir -p "$_GSD_HANDOFF" && rm -f "$_GSD_HANDOFF/index-before" "$_GSD_HANDOFF/head-before" || exit 1
  INDEX=$(git rev-parse --git-path index) || exit 1
  if [ -f "$INDEX" ]; then cp "$INDEX" "$_GSD_HANDOFF/index-before" || exit 1; fi
  # On a branch without a commit the record is empty.
  git rev-parse -q --verify HEAD > "$_GSD_HANDOFF/head-before" || true
  # gsd-handoff:end delegation-index-before
  ```

  Before a wave's first attempt, also run
  `F="$(git rev-parse --absolute-git-dir)/gsd-handoff/pre-merge-head"; [ -s "$F" ] || git rev-parse -q --verify HEAD > "$F"`.
  Step 5.6 installs from a lockfile that changed since that commit, then empties the file. A record that is still there
  is from an earlier wave that step 5.6 has not seen yet: keep it. Step 5.5 keeps it too.
- **See that the work is here.** After an attempt succeeds, that branch must still be checked out, and no other entry of
  that ref list may be new or changed. There must be a new commit, or something the check lists now and did not
  before. If not, show the user what you found and ask whether all of the plan's work is on this branch. If some of it
  is not, it counts as work that cannot be committed.
- **Commit the work before the plan counts as complete.** The build and test gate reads the working tree, but a
  worktree executor starts from `HEAD`. Changes the command left uncommitted pass the gate, and are missing for the
  plans that depend on them. Before writing the plan's `SUMMARY.md`, list what the same check finds now, and show the
  list to the user:

  ```bash
  # gsd-handoff:begin delegation-list
  _GSD_HANDOFF="$(git rev-parse --absolute-git-dir)/gsd-handoff"
  git status --porcelain -z --no-renames -uall --ignore-submodules=none -- ':!.planning' > "$_GSD_HANDOFF/delegated" || exit 1
  git status --porcelain --no-renames -uall --ignore-submodules=none -- ':!.planning'
  # gsd-handoff:end delegation-list
  ```

  An empty list: the command committed its own work, and nothing is left to commit. Generated output goes in `.gitignore`
  first, not in the commit. Ask about each new file (`??`, or `A` in either column) that neither the plan's `files_modified` nor its tasks
  name, because it can be a log or a `.env`. The user has it committed, ignored or removed.
  Take an ignored file out of the index too (`git rm -q -f --cached --ignore-unmatch -- <file>`). After either, run the list block again. Then stage the listed paths by name and commit them:

  ```bash
  # gsd-handoff:begin delegation-commit
  _GSD_HANDOFF="$(git rev-parse --absolute-git-dir)/gsd-handoff"
  git status --porcelain -z --no-renames -uall --ignore-submodules=none -- ':!.planning' > "$_GSD_HANDOFF/delegated-now" || exit 1
  cmp -s "$_GSD_HANDOFF/delegated" "$_GSD_HANDOFF/delegated-now" || { echo "ERROR: the files changed after the list was shown: nothing was committed" >&2; exit 1; }
  # A blank second column: the index already has the path as it is.
  while IFS= read -r -d '' ENTRY; do case "$ENTRY" in ?" "*) ;; *) printf '%s\0' "${ENTRY#???}" ;; esac; done < "$_GSD_HANDOFF/delegated" > "$_GSD_HANDOFF/delegated-to-stage"
  # A new file that is gone again has nothing to commit, and git commit refuses its name.
  while IFS= read -r -d '' ENTRY; do case "$ENTRY" in ?D*) git cat-file -e "HEAD:${ENTRY#???}" 2>/dev/null || continue ;; esac; printf '%s\0' "${ENTRY#???}"; done < "$_GSD_HANDOFF/delegated" > "$_GSD_HANDOFF/delegated-paths"
  # The paths count from the top of this repository, which can be a sub-repo: --show-cdup leads there.
  TOP=$(git rev-parse --show-cdup) || exit 1
  # -f is for a tracked file in an ignored folder: the list names no ignored file that is new.
  if [ -s "$_GSD_HANDOFF/delegated-to-stage" ]; then
    git -C "$TOP" --literal-pathspecs add -f --pathspec-from-file="$_GSD_HANDOFF/delegated-to-stage" --pathspec-file-nul || exit 1 # gsd-scan-ignore: #5966 -- the list leaves .planning/ out
  fi
  [ -s "$_GSD_HANDOFF/delegated-paths" ] || { echo "Nothing is left to commit."; exit 0; }
  git -C "$TOP" --literal-pathspecs commit -m "{type}({phase}-{plan}): {description}" --pathspec-from-file="$_GSD_HANDOFF/delegated-paths" --pathspec-file-nul || exit 1
  # What a hook staged is in the commit and not in this index: take everything outside .planning/ from the commit.
  git reset -q -- ':!.planning'
  # gsd-handoff:end delegation-commit
  ```

  If it says that the files changed after the list was shown, go back to the list block and show the new list.
  The commit leaves what the user staged in `.planning/` staged. Hooks stay on. It goes on the branch the run is on:
  `handle_branching` settled it, and the branch check in `agents/gsd-executor.md` is for an agent's own branch.
  Afterwards the check must list nothing.
- **Then record it.** Write the `SUMMARY.md`, update STATE and ROADMAP, and commit the three with
  `gsd_run query commit`. It exits 0 even when a hook refuses, so check that `git status --porcelain` on the three
  files lists nothing. Do not check when the `reason` it gives starts with `skipped_`, or when the project root is not a
  git repository. If the check lists something, show the commit's answer to the user, and start nothing else until the
  three are committed or the user aborts. The report of an aborted run names the files. All of this comes before the next delegated plan, the gate and
  any wave.
- **When the work cannot be committed** (a hook refuses, or the check still lists something), the delegation failed.
  Write no `SUMMARY.md`, count the plan complete nowhere, name the files, and offer **retry** / **skip** / **abort**.
- **Unstage a failed attempt.** Do this before you offer the three choices, whatever made the delegation fail. First
  see that the branch you noted is checked out. If it is not, ask the user to go back to it. The normal
  executor commits the whole index, so after **skip** its commit would take in what the attempt left staged:

  ```bash
  # gsd-handoff:begin delegation-unstage
  _GSD_HANDOFF="$(git rev-parse --absolute-git-dir)/gsd-handoff"
  INDEX=$(git rev-parse --git-path index) || exit 1
  [ -f "$_GSD_HANDOFF/head-before" ] || { echo "ERROR: the index was not saved before this attempt: nothing was unstaged" >&2; exit 1; }
  for OPEN in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
    if git rev-parse -q --verify "$OPEN" >/dev/null; then echo "ERROR: the attempt left a merge, cherry-pick or revert open ($OPEN): nothing was unstaged" >&2; exit 1; fi
  done
  HEAD_BEFORE=$(cat "$_GSD_HANDOFF/head-before")
  if [ "$(git rev-parse -q --verify HEAD)" = "$HEAD_BEFORE" ]; then
    if [ -f "$_GSD_HANDOFF/index-before" ]; then cp "$_GSD_HANDOFF/index-before" "$INDEX" || exit 1; else rm -f "$INDEX"; fi
  else
    # The attempt made commits: put what the user had staged on top of them, file by file.
    rm -f "$_GSD_HANDOFF/index-merged"
    # A tree carries no skip-worktree or assume-unchanged mark, so an index with one is left alone.
    if ! GIT_INDEX_FILE="$_GSD_HANDOFF/index-before" git ls-files -v -- ':/' | grep -q '^[a-zS] ' &&
      STAGED_TREE=$(GIT_INDEX_FILE="$_GSD_HANDOFF/index-before" git write-tree) &&
      GIT_INDEX_FILE="$_GSD_HANDOFF/index-merged" git read-tree -i -m --aggressive "${HEAD_BEFORE:-$(git hash-object -t tree /dev/null)}" HEAD "$STAGED_TREE" &&
      GIT_INDEX_FILE="$_GSD_HANDOFF/index-merged" git write-tree >/dev/null 2>&1; then
      cp "$_GSD_HANDOFF/index-merged" "$INDEX" || exit 1
    else
      echo "ERROR: the attempt made commits, and the index from before cannot be put on top of them: nothing was unstaged" >&2
      exit 1
    fi
  fi
  git update-index -q --refresh || true
  # gsd-handoff:end delegation-unstage
  ```

  What the attempt staged is then out of the index, and what the user had staged is still in it. If the block fails, show the user its message and `git status`. Offer
  the three choices only after the user has settled what is staged.
  Tell the user that the attempt's files are still in the working tree, and name the commits that it made.
- **With `sub_repos` or git submodules**, make the same checks, the same commit and the same unstaging in each of them
  first (run each block in `{repo}`). Skip a listed folder that is not a
  repository of its own (#8113). Then do so in the project's own repository, if it is one. New work in any of them counts
  as work that is here. In the project's own repository leave the sub-repos' directories out as you do `.planning/`:
  put `':!<directory>'` after each `':!.planning'` in the blocks.
  Never leave out a submodule: the commit it now points to is part of the work.
- **skip and abort.** On **skip**, if the failed attempt left a `SUMMARY.md` for the plan, tell the user and delete it.
  The index would count the plan complete, and no executor would run it. On **abort**, a run without `--wave`,
  `--interactive` or `COPILOT_SEQUENTIAL` ends at § When the run stops of `wave-refresh.md`, which prints its report.
  An inline run reads `execute-phase/steps/inline-run-end.md` at once. It counts the aborted plan as failed there, also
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
> themselves were already dispatched this run. The executor wave loop
> dispatches every ready plan of the earliest ready wave. The
> wave-boundary refresh dispatches each later wave, and adds each plan whose
> dependencies complete during the run. An inline run has no refresh. A refresh
> that finds nothing ready stops by `wave-refresh.md`'s rule, naming these plans in this report's form.)

This ordering is fail-closed: a later wave is never selected while any
predecessor is incomplete, because a ready plan's own dependencies are
complete by construction. Anything not ready is reported. The run stops
at the waiting condition when nothing is ready, at step 1 or at a refresh.
