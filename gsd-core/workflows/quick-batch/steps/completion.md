**Step 9: Completion**

From the caller: `ITEM_COUNT`, `BATCH_ID`, `quick_dir`, `quick_batches_dir`. Write their values into each block that reads them.

For every item that merged successfully in Step 7 AND (NOT `$VALIDATE_MODE`,
OR Step 8 routed it to `complete`): call `completeQuickItem` via its CLI verb
— this is the ONLY writer of a "Quick Tasks Completed" STATE.md row and the
item's `complete` status; both happen inside ONE lock transaction, exactly
once per item (idempotent — re-running this step for an already-complete
item is a no-op, same guarantee `/gsd:quick` relies on):

Set `quick_id` and `commit_hash` to the item's id and to the commit that
brought it into this checkout (Step 7's merge commit; the executor's last
commit when `ISOLATION` is `none`).

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
description=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.items.find((i)=>i.quick_id===process.argv[2])?.description??"")' "${quick_batches_dir}/${BATCH_ID}/BATCH.json" "$quick_id")
SLUG=$(gsd_run query generate-slug " $description" --raw)
ITEM_DIR="${quick_dir}/${quick_id}-${SLUG}"
date=$(date +%Y-%m-%d)
: "${GSD_WS?}"
gsd_run quick-batch complete \
  --batch "$BATCH_ID" \
  --quick-id "$quick_id" \
  --description "$description" \
  --date "$date" \
  --commit "$commit_hash" \
  --directory "$ITEM_DIR" \
  --raw ${GSD_WS:+--ws=${GSD_WS##* }}
```

The result's `warnings` is non-empty when the description was over 240 characters: the row is
still written in full (#5830). Show each warning under that item in the final report.

Items NOT reaching this call — `human_needed`, `failed` (planner/checker/
merge/verification failure), or still `blocked`/`pending` (a dependency
failed, row 32) — are left exactly as their respective routing step set
them. No STATE row, no `complete` status, worktree preserved where
applicable.

**Final commit.** Stage every artifact produced this run (PLAN.md, SUMMARY.md,
`--research` RESEARCH.md, `$VALIDATE_MODE` VERIFICATION.md, per item, plus
`{planning_root}/STATE.md` (`{planning_root}`: the active scope's root, from `planning.inspect`)) and commit:
`$BATCH_ARTIFACT_FILES` is a bash ARRAY (not a plain string — a plain
space-joined string re-splits unpredictably under `set -f`/globbing and
diverges between bash and zsh, the #4109 word-splitting bug class).
Set `BATCH_ARTIFACT_FILES` to those paths in the block:
```bash
: "${GSD_WS?}"
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }
COMMIT_DOCS=$(gsd_run query config-get commit_docs --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "true")
if [ "$COMMIT_DOCS" != "false" ]; then
  git add "${BATCH_ARTIFACT_FILES[@]}" 2>/dev/null
  gsd_run query commit "docs(quick-batch-${BATCH_ID}): ${ITEM_COUNT} item(s)" ${GSD_WS:+--ws=${GSD_WS##* }} --files "${BATCH_ARTIFACT_FILES[@]}"
fi
```
**Record the HEAD the final commit left behind (#6203).** That commit is the
batch's own, so a later `/gsd:quick-batch --resume` must expect it:
```bash
: "${GSD_WS?}"
gsd_run quick-batch update --batch "$BATCH_ID" --head-revision "$(git rev-parse HEAD)" ${GSD_WS:+--ws=${GSD_WS##* }}
```

**Final report.** Re-load the batch (`: "${GSD_WS?}"; gsd_run quick-batch resume --batch
"$BATCH_ID" --raw ${GSD_WS:+--ws=${GSD_WS##* }}` — read-only in effect when nothing changed) and summarize
by status:

```
---
GSD > QUICK BATCH COMPLETE

Batch ${BATCH_ID}: ${ITEM_COUNT} item(s)
  Complete: ${complete_count}
  Failed: ${failed_count}${failed_count > 0 ? ' (' + failed_reasons + ')' : ''}
  Needs review: ${human_needed_count}
  Blocked: ${blocked_count}

${failed_count + human_needed_count > 0 ? 'Resume after resolving: /gsd:quick-batch --resume ' + BATCH_ID : ''}
---
```

If EVERY item is `complete`, this is a clean finish — no further action
needed. If any item is `failed`/`human_needed`/`blocked`, the batch stays
resumable: fix the underlying issue (or accept the failure), then re-run
`/gsd:quick-batch --resume ${BATCH_ID}` — `resumeBatch`'s own propagation
(unmodified from Phase 3) re-evaluates eligibility from the current state, no
special quick-batch-side recovery logic needed.
