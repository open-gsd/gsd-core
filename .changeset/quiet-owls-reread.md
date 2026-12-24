---
type: Fixed
pr: 7308
---
**`/gsd-code-review` no longer treats a refused REVIEW.md Write as a finished review** — the host refused the reviewer's Write over the unread REVIEW.md, the old file stayed, and its old status read as the new verdict; the reviewer now Reads an existing REVIEW.md first, a repeat review that did not replace it is not committed or fixed, and the `--fix --auto` loop stops when the re-review did not replace it or wrote no status, then prints an Unverified line instead of "All issues resolved"; that run does not commit the unverified REVIEW.md. (#6916)
