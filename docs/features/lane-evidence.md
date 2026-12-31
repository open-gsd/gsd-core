---
id: 5019
title: Lane Evidence Persist, Read and Clear
group: v1.7.0 Features
---

**Command:** `gsd_run lane-evidence-persist <review-path> <suffix> <auto|once>` (block on stdin), `gsd_run lane-evidence-read <review-path>`, `gsd_run lane-evidence-clear <review-path> [--keep-auto]`, `gsd_run lane-evidence-clear --run <id> [--keep-auto]`

**Purpose:** `/gsd-code-review` carries the external-reviewer evidence into the `code-review-fix` workflow's `--auto` re-reviews. The evidence is kept under the temp directory, keyed to the review file, so nothing is written into the project or its git metadata; the three verbs are its single owner.

**Behavior:** The verbs of a code-review run keep and remove the evidence (#7878). `review-lane dispatch-step --run` saves the block after the dispatch. A run with `--fix --auto` saves it in the mode `auto`, for the re-reviews of the fix pass. Any other run saves it in the mode `once`, so that `review.accept` can find and remove the lane directory. A dispatch with no evidence saves nothing and removes its lane directory. The run record keeps the path of the report. The evidence is thus found again after the phase folder was renamed or deleted.

These verbs remove the evidence:

- `review.scope` with `--fix`, before a new review.
- `review.accept`. An `--auto` run with a valid REVIEW.md keeps the evidence.
- `review.fix-start`, when there is nothing to fix.
- `review.fix-finish`.
- Each verb whose failure ends the review or the fix.
- `lane-evidence-clear --run`, after a failed reviewer agent.

The state is `<suffix>\n<auto|once>\n<block>`. Only a suffix of 6 letters or digits names a directory `$TMPDIR/gsd-review-lanes-<suffix>` (`/tmp` when `TMPDIR` is not set, `os.tmpdir()` on Windows). These states are not read: a link, a file of another user, a malformed state, and a `once` state. A state without its lane directory is not read. A state that was idle for 6 hours is not read. A rejected state prints a warning. Only a usable read starts the 6 hours again.

The removal of a malformed state keeps the lane directory that it can name, because its suffix cannot be trusted. When the evidence cannot be saved, the verb prints a warning and the lane directory stays in the temporary folder. The three verbs exit 0 also when there was nothing to do. They fail for a usage error. `lane-evidence-persist` also fails when it cannot read the block from standard input. The lane directory then stays under a `once` state, which `review.accept` removes.

**Reference:** [`lane-evidence-persist`, `lane-evidence-read`, `lane-evidence-clear`](COMMANDS.md#lane-evidence-persist-lane-evidence-read-lane-evidence-clear)
