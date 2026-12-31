**Step 7: Deterministic merge**

Skip entirely if `ISOLATION` is `none` — nothing was worktree-isolated,
there is nothing to merge (executors already committed to the primary
checkout in Step 6).

From the caller: `run`, `item_count`. The manifest also comes from the caller.

**Merge rounds.** Repeat until no wave has a mergeable prefix left (bounded
by `item_count` rounds):

1. Take the items that are `status == "pending"`, have a
   `{item_dir}/{quick_id}-SUMMARY.md` on disk (executor returned) and are NOT yet merged.
   For each DISTINCT `wave` value among them, build `{wave_order_json}`. It holds the
   `quick_id`s of every item AT THAT WAVE, in the manifest's `items`
   array order (this IS the order `computeWaves`/`partitionByFileOverlap`
   assigned — never re-sort it).

2. Build `{ready_json}` — the subset of that wave's items whose
   `SUMMARY.md` already exists (an executor may still be mid-flight for a
   sibling in the same wave. Row 33: merges happen strictly in wave order,
   an out-of-order finisher waits). Both are JSON arrays of quick ids:
   ```bash
   gsd_run quick-batch merge-eligible --wave-order '{wave_order_json}' --ready '{ready_json}' --run {run}
   ```
   Read `mergeable` — the PREFIX of the wave order that is mergeable now.
   If empty, skip this wave this round (its first item hasn't finished yet).

3. **Build the cleanup-wave manifest for `mergeable`, IN THAT ORDER.**
   `{mergeable_json}` is the `mergeable` JSON array:
   ```bash
   gsd_run quick-batch merge-manifest --run {run} --eligible '{mergeable_json}'
   ```
   The answer gives `manifest_path` and `missing`. The verb builds each entry fresh
   from the item's own PLAN.md, never from `BATCH.json`'s `planned_files`
   alone (Open Question 2's accepted resolution). The path, branch and base of an entry come from the item's OWN record.
   That record is
   the `dispatched_worktree`/`dispatched_branch`/`dispatched_base` fields in
   `BATCH.json`, which Step 6 persists for every dispatch. Those fields also cover an item a PRIOR, now-dead
   coordinator process dispatched (#3677).

   An id in `missing` has no durable worktree record or no PLAN.md. It is not in the manifest, and you
   never guess its worktree. Tell the user, and route the item with `merge-routing --kind merge_failed --detail
   "missing durable worktree record"` like any other blocked entry below.

4. **Merge, one at a time, via the SAME bounded primitive every other worktree
   consumer uses** (never hand-roll `git merge`):
   ```bash
   gsd_run query worktree.cleanup-wave --manifest "@run:planning_root/runs/"{run}-merge.json --run {run}
   ```
   A non-zero exit code with entries in `result.entries` is a blocked entry, not a failed call: route it
   in step 5. `plan.reason` `empty_manifest` while `mergeable` had items means
   NOTHING was merged: that is an error — tell the user, naming every such item,
   and do not report the wave merged. Also tell the user of any appended item
   that is in neither `result.entries` nor `result.pending`.
   `executeWorktreeWaveCleanupPlan` isolates each entry's failure by default
   (a blocked entry does not stop the rest of the manifest). The one
   carve-out is when the repo is left genuinely mid-merge. That halts the
   remaining entries in THIS manifest — resume picks them up on the next
   round/invocation. Then remove the manifest:
   ```bash
   PLANNING=$(gsd_run run get planning_root --run {run} --raw) || exit
   rm -f -- "$PLANNING/runs/"{run}-merge.json
   ```

   **Record the HEAD the merge left behind (#6203):** the merged commits are
   the batch's own, so right after each `worktree.cleanup-wave` call run this.
   `/gsd:quick-batch --resume` compares the live HEAD to this recorded value, not
   to the HEAD the batch was created against.
   ```bash
   gsd_run quick-batch update --run {run} --record-head
   ```
5. **Route each entry's result:**
   - `status == "merged_removed"`: success. Mark the item's completion pending
     (Step 9 calls `quick-batch complete` for it — do NOT call it here; a
     `--validate` item still has verification ahead of it). **Clear the
     durable worktree-recovery fields now (#3677)** — the worktree no
     longer exists on disk, so its `dispatched_worktree`/`dispatched_branch`/
     `dispatched_base` must not keep pointing at a removed path:

     ```bash
     gsd_run quick-batch update --run {run} --updates '[{"quickId":"{quick_id}","dispatchedWorktree":null,"dispatchedBranch":null,"dispatchedBase":null}]'
     ```
   - Any other status: route via this call. `{reason}` is that entry's
     `reason` (one of the cleanup verb's fixed
     codes, such as `base_mismatch`, never its `stderr` text):
     ```bash
     gsd_run quick-batch merge-routing --kind merge_failed --detail "{reason}" --run {run}
     ```
     (or `--kind scope_violation` when `reason` names an undeclared
     deletion — `partitionDeclaredDeletions`'s own guard). The routing result
     always carries `preserveWorktree: true` — do NOT remove the worktree or
     branch for this item; leave it for diagnosis (row 28/34/35). Do NOT call
     `quick-batch complete` for it. Continue with the rest of the batch (row
     33 — unrelated items are unaffected).

Continue to Step 9 (`--validate` routes through the verification step first)
once every wave with a mergeable prefix has been processed this round.
