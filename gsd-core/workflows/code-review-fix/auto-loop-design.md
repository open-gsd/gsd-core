Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

Key design decisions for --auto:
1. **Re-review scope**: REVIEW_FILES_ARRAY from the original REVIEW.md frontmatter, else the full phase (bash 3.2+ while-read loop, handles spaces in paths).
2. **Artifacts**: one final REVIEW.md and REVIEW-FIX.md. Each pass moves the previous fix report to its `.iterN.md` backup, so a report at `FIX_REPORT_PATH` is the last pass's own.
   `cleanup_iteration_backups` removes the backups on convergence (#3190) and keeps them otherwise,
   after `record_disposition` has read them. With `commit_docs` on, both changes are committed (#5506).
3. **Commit timing**: the fixer commits per finding; REVIEW-FIX.md is committed once, in
   `commit_fix_report`, after all iterations. In --auto that commit also stages REVIEW.md (#3190),
   even when the fix report is invalid or missing (#5527); a malformed report is never staged.
   An unverified REVIEW.md stays out of the commit (#6916).
