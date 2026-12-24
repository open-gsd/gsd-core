---
id: 5019
title: Lane Evidence Persist, Read and Clear
group: v1.7.0 Features
---

**Command:** `gsd_run lane-evidence-persist <review-path> <suffix> <auto|once>` (block on stdin), `gsd_run lane-evidence-read <review-path>`, `gsd_run lane-evidence-clear <review-path> [--keep-auto]`

**Purpose:** `/gsd-code-review` carries the external-reviewer evidence into the `code-review-fix` workflow's `--auto` re-reviews. The evidence is kept under the temp directory, keyed to the review file, so nothing is written into the project or its git metadata; the three verbs are its single owner.

**Behavior:** a `--fix --auto` `code-review` run persists the block at dispatch (a dispatch with no evidence persists nothing and removes its lane directory; a run without `--fix --auto` persists nothing and keeps its single lane-directory removal in `commit_review`), `code-review-fix` reads it back before each re-review, and both clear it: `code-review` at `check_empty_scope` (any `--fix` run), in `commit_review` (with `--keep-auto`, which keeps an `--auto` state for the fixer loop only when REVIEW.md is valid; otherwise it clears it), and when the reviewer agent fails; `code-review-fix` at every exit after `REVIEW_PATH` is computed. The state is `<suffix>\n<auto|once>\n<block>`, where only a 6-character alphanumeric suffix names a `$TMPDIR/gsd-review-lanes-<suffix>` (`/tmp` when unset, `os.tmpdir()` on Windows) directory. A symlinked or foreign-owned state, a malformed state, a state that is not `auto`, a state whose lane directory is missing, or one idle for 6 hours is not read; a rejected state read prints a warning, and only a usable read refreshes the mtime. Clearing a malformed state removes the state file but keeps the lane directory it may name, because its suffix cannot be trusted. The verbs exit 0 whether or not there was anything to do; non-zero only for a usage error and, for `lane-evidence-persist`, an unreadable stdin block (the lane directory is kept under a `once` state that `commit_review` then clears; `commit_review` also removes the lane directory when a `--fix --auto` run with a valid REVIEW.md finds no readable state, while its shell holds `LANE_RUN_DIR`).

**Reference:** [`lane-evidence-persist`, `lane-evidence-read`, `lane-evidence-clear`](COMMANDS.md#lane-evidence-persist-lane-evidence-read-lane-evidence-clear)
