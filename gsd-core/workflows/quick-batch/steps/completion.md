**Step 9: Completion**

From the caller: `run`, `batch_id`, `item_count`, `quick_batches_dir`, `state_path`.

Take every item that merged successfully in Step 7.
With `VALIDATE_MODE`, Step 8 must also route it to `complete`.
Call `completeQuickItem` for each such item with its CLI verb.
This is the ONLY writer of a "Quick Tasks Completed" STATE.md row and the
item's `complete` status. Both happen inside ONE lock transaction, exactly
once per item (idempotent — re-running this step for an already-complete
item is a no-op, same guarantee `/gsd:quick` relies on). The verb takes the
description, the date and the item folder from the batch, and it creates the
STATE.md section when STATE.md has none:

`commit_hash` is the commit that brought the item into this checkout (Step 7's
merge commit. It is the executor's last commit when `ISOLATION` is `none`).

```bash
gsd_run quick-batch complete --run {run} --quick-id {quick_id} --commit "{commit_hash}"
```

The result's `warnings` is non-empty when the description was over 240 characters: the row is
still written in full (#5830). Show each warning under that item in the final report.

Items NOT reaching this call — `human_needed`, `failed` (planner/checker/
merge/verification failure), or still `blocked`/`pending` (a dependency
failed, row 32) — are left exactly as their respective routing step set
them. No STATE row, no `complete` status, worktree preserved where
applicable.

**Final commit.** Commit every artifact produced this run (PLAN.md, SUMMARY.md,
`--research` RESEARCH.md, `--validate` VERIFICATION.md, per item, plus
STATE.md at `state_path`). `{artifact_files}` is one word for each file, each in double quotes:
`@run:quick_dir/{quick_id}-{slug}/<file name>` for a file of an item, and `@run:state_path` for STATE.md.
`quick-batch item` gives the `slug`. The verb stages them, and it commits nothing when `commit_docs` is false:

The commit is in the project folder, also from a shell in a sub-repo. With no git there, nothing fails.

```bash
p=$(gsd_run run get planning_root --run {run} --raw) || exit; p=${p%/.planning*}
git -C "$p" rev-parse --git-dir >/dev/null 2>&1 || { echo "No git in $p: the records of this batch stay uncommitted."; exit 0; }
gsd_run query commit "docs(quick-batch-{batch_id}): {item_count} item(s)" --run {run} --project-dir "$p" --files {artifact_files}
```

**Record the HEAD the final commit left behind (#6203).** That commit is the
batch's own, so a later `/gsd:quick-batch --resume` must expect it:

```bash
gsd_run quick-batch update --run {run} --record-head
```

**Final report.** Re-load the batch and summarize by status. The call changes nothing when nothing changed:

```bash
gsd_run quick-batch resume --run {run}
```

```
---
GSD > QUICK BATCH COMPLETE

Batch {batch_id}: {item_count} item(s)
  Complete: {complete_count}
  Failed: {failed_count} ({failed_reasons}, when the count is over 0)
  Needs review: {human_needed_count}
  Blocked: {blocked_count}

Resume after resolving: /gsd:quick-batch --resume {batch_id}{workstream_args}
---
```

Print the "Resume after resolving" line only when an item is `failed` or `human_needed`. `{workstream_args}` is `derived.workstream_args`, so the command of a batch in a workstream holds its `--ws`.

If EVERY item is `complete`, this is a clean finish — no further action
needed. If any item is `failed`/`human_needed`/`blocked`, the batch stays
resumable. Fix the underlying issue (or accept the failure). Then re-run
`/gsd:quick-batch --resume {batch_id}{workstream_args}` — `resumeBatch`'s own propagation
(unmodified from Phase 3) re-evaluates eligibility from the current state, no
special quick-batch-side recovery logic needed.

**End the run.** This is the last call of the workflow, also when the workflow stops for a reason that is not a failed call:

```bash
gsd_run run end --run {run}
```
