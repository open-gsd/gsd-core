---
type: Fixed
pr: 6916
---
**`/gsd-code-review --fix --auto` no longer treats a failed re-review as a clean pass** — the host refused the reviewer's Write over the unread REVIEW.md, the old file stayed, and its old status read as the new verdict; the reviewer now Reads an existing REVIEW.md first, and the loop stops with a warning that the fixes are unverified when the re-review did not replace REVIEW.md. (#6916)
