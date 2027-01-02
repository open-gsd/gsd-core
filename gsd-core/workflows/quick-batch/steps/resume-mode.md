**Step 2a: Resume mode (only when `values.resume` is set)**

Skip this step entirely if `values.resume` is null.

From the caller: `run`.

Resume re-derives eligibility via the batch's own `resumeBatch` propagation —
it is the single source of truth for which items are still runnable. Never
re-parse a task list or re-run `quick-batch create` on resume (row 9/16 of
the design's behavior table). `init.quick-batch` gave the modes that the batch stores.

```bash
gsd_run quick-batch resume --run {run}
```

The verb refuses a present HEAD that does not continue the batch.

**If the call fails:** the resume was refused closed — an unknown
batch id (row 18) or a diverged base revision (row 17, ADR-1239 "Base
divergence"). Print the CLI's error message verbatim and STOP. Do not dispatch
anything, do not create a new batch on the user's behalf.

**Otherwise:** read `eligible` (array of quick ids),
`transitions` (status changes just applied — for example a `blocked` item reverting
to `pending`, or a crash-window STATE-row detection completing an item
without re-appending, row 45), and `manifest` (the full, current batch
document). `batch_id` is `manifest.batch_id`, and `item_count` is the number of entries in `manifest.items`.

Report to user:
```
Resuming batch {batch_id}: {eligible_count} item(s) eligible now.
```

If `transitions` is non-empty, display it as a diagnostic (which items moved
to `blocked`/`complete` since the batch was last touched) — this is expected,
successful crash-window recovery, not an error (per the design's negative-space
note: a `resumeBatch` call producing zero transitions is also success, not a
no-op failure).

Continue to Step 3 in `quick-batch.md`. The DAG-layer loop is in `planner-wave.md`.
It reads the manifest and `batch_id` the same way whether this
batch was just created or just resumed. It re-derives per-item progress from
which artifacts already exist on disk (PLAN.md/SUMMARY.md/VERIFICATION.md),
never from a separate "resume" code path.
