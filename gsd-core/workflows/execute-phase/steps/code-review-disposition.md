Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

# `code_review_gate` — report the review and record a disposition for each finding

The `code_review_gate` step of `execute-phase/steps/verify-phase-goal.md` reads this file immediately after code review.
`record_disposition` of `code-review-fix.md` reads it too, after the fix report is on disk. It needs only the phase
folder and the phase number. It is a step file of its own because `execute-phase.md` is near its size limit.

**What it is for.** The counts say how many findings there were, not what happened to any of them. Without a record, a
phase can reach `phase.complete` with a Critical finding open and no sign that a person saw it.

**Advisory.** It never blocks: each failure is reported and the workflow goes on.

A caller with a run runs `gsd_run review disposition --phase-dir @run:phase_dir --phase-number @run:phase_file_prefix --phase @run:phase_padded --run {run}`
in place of the block. `{phase_dir}` and `{phase_number}` are the values of the caller. A caller that holds `PHASE_DIR` and
`PHASE_NUMBER` in its shell can run the block as it is. `{random}` is new for each call: letters and digits that
`{phase_dir}` does not contain.

```bash
[ -n "${PHASE_DIR:-}" ] || IFS= read -r PHASE_DIR <<'GSD_DIR_{random}'
{phase_dir}
GSD_DIR_{random}
[ -n "${PHASE_NUMBER:-}" ] || PHASE_NUMBER="{phase_number}"
gsd_run review disposition --phase-dir "$PHASE_DIR" --phase-number "$PHASE_NUMBER" || echo "⚠ The review report did not run: gsd_run is missing or failed. The step goes on (non-blocking)." >&2
```

**Display the standard output of the block verbatim.** Do not compute a count again. The verb does these things:

- It prints the severity counts of `REVIEW.md` when all four are numbers that agree, and else a line with no counts. It
  prints no report line for a clean, skipped or absent review.
- It writes `<NN>-REVIEW-DISPOSITION.md` beside the review, one row for each finding ID, with `open` as the default. It
  takes `fixed` and `skipped` from the fix reports. It keeps each recorded disposition and its reason (#3829).
- The record is a file of its own because `--auto` writes `REVIEW.md` again on each iteration, and `gsd-code-reviewer`
  is the only writer of that file.
- It commits the record when `commit_docs` is true.

`docs/features/code-review-pipeline.md` states the limits of the record.
