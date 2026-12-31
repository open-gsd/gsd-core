Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

Key design decisions for --auto:
1. **Re-review scope**: the file list of the first review, else the full phase. The verb reads it from `files_reviewed_list` of `REVIEW.md` and keeps it in the run record.
2. **Artifacts**: one final REVIEW.md and REVIEW-FIX.md. Each pass moves the previous fix report to its `.iterN.md` backup, so a report at the report path is the last pass's own.
   `review.fix-finish` removes the backups on convergence (#3190) and keeps them otherwise,
   after the disposition step has read them. With `commit_docs` on, both changes are committed (#5506).
3. **Commit timing**: the fixer commits per finding. `review.fix-finish` commits REVIEW-FIX.md once,
   after all iterations. In --auto that commit also stages REVIEW.md (#3190),
   even when the fix report is invalid or missing (#5527). A malformed report is never staged.
