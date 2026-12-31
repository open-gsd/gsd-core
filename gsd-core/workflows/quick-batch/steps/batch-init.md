**Step 2b: Create a new batch (only when `values.resume` is null)**

Skip this step entirely if `values.resume` is set (resume-mode.md owns
that path instead).

From the caller: `run`, `quick_batches_dir`.

`run start` kept the task list with its line breaks, and `--file <path>`. `quick-batch create --run` reads them there. A flag counts only before the list and at the end of the text. Inside a list item it is task text.

```bash
gsd_run quick-batch create --run {run}
```

The verb reads a relative `--file` path from `.planning/`, else from the project root. The file has to lie in `.planning/`. The verb never removes it. It stores the modes (`research`, `validate`) with the batch, so each `--resume` uses them (#7200). A run that continues after this call gets the same batch, not a second one.

**If the call fails:** the task list failed to parse (fewer than
2 items — row 2/12) or the dependency DAG was invalid. Print the CLI's error
message verbatim and STOP. Do not dispatch anything.

**Otherwise:** keep `batch_id` and `manifest` from the answer (every
item starts `pending`, wave `0` — no dependency/file-overlap signal exists
yet before planning. This is expected, not a bug, per the design's negative-
space note). `item_count` is the number of entries in `manifest.items`.

Report to user:
```
Creating quick batch {batch_id}: {item_count} item(s).
Manifest: {quick_batches_dir}/{batch_id}/BATCH.json
```

Continue to Step 3 in `quick-batch.md`.
