**Step 7: Deterministic merge**

Skip entirely if `$ISOLATION == "none"` — nothing was worktree-isolated,
there is nothing to merge (executors already committed to the primary
checkout in Step 6).

From the caller: `ITEM_COUNT`, `BATCH_ID`, `quick_dir`, `quick_batches_dir`. Write their values into each block that reads them.

**Merge rounds.** Repeat until no wave has a mergeable prefix left (bounded
by `$ITEM_COUNT` rounds):

1. For each DISTINCT `wave` value present among items that are
   `status == "pending"` with a `${item_dir}/${quick_id}-SUMMARY.md` on disk
   (executor returned) and NOT yet merged: build `$WAVE_ORDER_JSON` — the
   `quick_id`s of every item AT THAT WAVE, in `$BATCH_MANIFEST_JSON.items`
   array order (this IS the order `computeWaves`/`partitionByFileOverlap`
   assigned — never re-sort it).

2. Build `$READY_JSON` — the subset of that wave's items whose
   `SUMMARY.md` already exists (an executor may still be mid-flight for a
   sibling in the same wave; row 33 — merges happen strictly in wave order,
   an out-of-order finisher waits). Set `WAVE_ORDER_JSON` and `READY_JSON` to
   those JSON arrays of quick ids in the block:
   ```bash
   QB_MERGE_ELIG_JSON=$(gsd_run quick-batch merge-eligible --wave-order "$WAVE_ORDER_JSON" --ready "$READY_JSON" --raw) || exit
   ```
   Parse `mergeable` — the PREFIX of `$WAVE_ORDER_JSON` currently mergeable.
   If empty, skip this wave this round (its first item hasn't finished yet).

3. **Build the cleanup-wave manifest for `mergeable`, IN THAT ORDER** — fresh
   from each item's own PLAN.md, never from `BATCH.json`'s `planned_files`
   alone (Open Question 2's accepted resolution). `$mergeable` is a bash
   ARRAY (parsed from the JSON `mergeable` array) — never a plain
   space-joined string, which re-splits unpredictably between bash and zsh
   (#4109):
   ```bash
   MERGE_MANIFEST_PATH=$(mktemp "${TMPDIR:-/tmp}/gsd-qb-merge.XXXXXX")
   printf '%s' '{"worktrees":[]}' > "$MERGE_MANIFEST_PATH"
   echo "MERGE_MANIFEST_PATH=$MERGE_MANIFEST_PATH"  # write this value into step 4's block
   BATCH_JSON="${quick_batches_dir}/${BATCH_ID}/BATCH.json"
   item_field() {
     node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const i=j.items.find((x)=>x.quick_id===process.argv[2]);process.stdout.write(String(i?.[process.argv[3]]??""))' "$BATCH_JSON" "$1" "$2"
   }
   for quick_id in "${mergeable[@]}"; do
     WT_PATH=$(item_field "$quick_id" dispatched_worktree)
     WT_BRANCH=$(item_field "$quick_id" dispatched_branch)
     EXPECTED_BASE=$(item_field "$quick_id" dispatched_base)
     if [ -z "$WT_PATH" ] || [ -z "$WT_BRANCH" ] || [ -z "$EXPECTED_BASE" ]; then
       echo "NO_WORKTREE_RECORD quick_id=$quick_id"
       continue
     fi
     SLUG=$(gsd_run query generate-slug " $(item_field "$quick_id" description)" --raw) || { rc=$?; rm -f "$MERGE_MANIFEST_PATH"; exit "$rc"; }
     ITEM_DIR="${quick_dir}/${quick_id}-${SLUG}"
     PLAN_CONTENT=$(cat "${ITEM_DIR}/${quick_id}-PLAN.md") || { echo "NO_PLAN quick_id=$quick_id"; continue; }
     if ! ENTRY_JSON=$(gsd_run quick-batch cleanup-entry \
       --agent-id "agent-${quick_id}" \
       --worktree-path "$WT_PATH" \
       --branch "$WT_BRANCH" \
       --expected-base "$EXPECTED_BASE" \
       --allowed-bases '["'"$EXPECTED_BASE"'"]' \
       --plan-content "$PLAN_CONTENT" --raw); then echo "NO_ENTRY quick_id=$quick_id"; continue; fi
     # Append the entry to the manifest's "worktrees" array, in order.
     printf '%s' "$ENTRY_JSON" | node -e 'const fs=require("fs");const p=process.argv[1];const m=JSON.parse(fs.readFileSync(p,"utf8"));m.worktrees.push(JSON.parse(fs.readFileSync(0).toString("utf8")));fs.writeFileSync(p,JSON.stringify(m))' "$MERGE_MANIFEST_PATH"
   done
   ```
   Each item's `$WT_PATH`/`$WT_BRANCH`/`$EXPECTED_BASE` come from its OWN record:
   the `dispatched_worktree`/`dispatched_branch`/`dispatched_base` fields in
   `BATCH.json`, which Step 6 persists for every dispatch (the same triple it
   records in `$QUICK_BATCH_WORKTREE_MANIFEST`).

   **Durable fallback (#3677):** those fields also cover an item a PRIOR, now-dead
   coordinator process dispatched. For `NO_WORKTREE_RECORD` (a missing durable
   worktree record — fail closed, never guess), `NO_PLAN` or `NO_ENTRY`: tell the
   user, and route the item via `merge-routing --kind merge_failed --detail
   "missing durable worktree record"` (or the matching reason) like any other
   blocked entry below. It is not in the manifest.

4. **Merge, one at a time, via the SAME bounded primitive every other worktree
   consumer uses** (never hand-roll `git merge`):
   ```bash
   QB_CLEANUP_RESULT=$(gsd_run query worktree.cleanup-wave --manifest "$MERGE_MANIFEST_PATH" --raw) && QB_CLEANUP_RC=0 || QB_CLEANUP_RC=$?
   printf '%s\n' "$QB_CLEANUP_RESULT"
   echo "QB_CLEANUP_RC=$QB_CLEANUP_RC"
   rm -f -- "$MERGE_MANIFEST_PATH"
   ```
   A non-zero code with entries in `result.entries` is a blocked entry: route it
   in step 5. `plan.reason` `empty_manifest` while `mergeable` had items means
   NOTHING was merged: that is an error — tell the user, naming every such item,
   and do not report the wave merged. Also tell the user of any appended item
   that is in neither `result.entries` nor `result.pending`.
   `executeWorktreeWaveCleanupPlan` isolates each entry's failure by default
   (a blocked entry does not stop the rest of the manifest) except the one
   carve-out where the repo is left genuinely mid-merge, which halts the
   remaining entries in THIS manifest — resume picks them up on the next
   round/invocation.

   **Record the HEAD the merge left behind (#6203):** the merged commits are
   the batch's own, so right after each `worktree.cleanup-wave` call run
   `: "${GSD_WS?}"; gsd_run quick-batch update --batch "$BATCH_ID" --head-revision "$(git rev-parse HEAD)" ${GSD_WS:+--ws=${GSD_WS##* }}`;
   `/gsd:quick-batch --resume` compares the live HEAD to this recorded value, not
   to the HEAD the batch was created against.
5. **Route each entry's result:**
   - `status == "merged_removed"`: success. Mark the item's completion pending
     (Step 9 calls `quick-batch complete` for it. Do NOT call it here, because a
     validated item still has verification ahead of it). **Clear the
     durable worktree-recovery fields now (#3677).** The worktree no
     longer exists on disk, so its `dispatched_worktree`/`dispatched_branch`/
     `dispatched_base` must not keep pointing at a removed path:

     Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

     ```bash
     : "${GSD_WS?}"
     gsd_run quick-batch update --batch "$BATCH_ID" --updates '[{"quickId":"'"$quick_id"'","dispatchedWorktree":null,"dispatchedBranch":null,"dispatchedBase":null}]' ${GSD_WS:+--ws=${GSD_WS##* }}
     ```
   - Any other status: route via this block, with `reason` set to that entry's
     `reason`. Set `reason` in it (it is one of the cleanup verb's fixed
     codes, such as `base_mismatch`; never its `stderr` text):
     ```bash
     gsd_run quick-batch merge-routing --kind merge_failed --detail "$reason" --raw
     ```
     (or `--kind scope_violation` when `$reason` names an undeclared
     deletion — `partitionDeclaredDeletions`'s own guard). The routing result
     always carries `preserveWorktree: true` — do NOT remove the worktree or
     branch for this item; leave it for diagnosis (row 28/34/35). Do NOT call
     `quick-batch complete` for it. Continue with the rest of the batch (row
     33 — unrelated items are unaffected).

Continue to Step 9 (a validated batch routes through the verification step first)
once every wave with a mergeable prefix has been processed this round.
