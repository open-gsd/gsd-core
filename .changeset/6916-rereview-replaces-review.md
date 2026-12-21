---
type: Fixed
pr: 6916
---
**`/gsd-code-review` no longer treats a refused REVIEW.md Write as a finished review** — the host refused the reviewer's Write over the unread REVIEW.md, the old file stayed, and its old status read as the new verdict; the reviewer now Reads an existing REVIEW.md first, `/gsd-code-review` stops when the file did not change, and the `--fix --auto` loop stops with a warning that the fixes are unverified. (#6916)
