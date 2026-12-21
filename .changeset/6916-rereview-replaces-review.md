---
type: Fixed
pr: 6916
---
**`/gsd-code-review` no longer treats a refused REVIEW.md Write as a finished review** — the host refused the reviewer's Write over the unread REVIEW.md, the old file stayed, and its old status read as the new verdict; the reviewer now Reads an existing REVIEW.md first, `/gsd-code-review` warns and skips the commit when the reviewer left REVIEW.md unchanged, and the `--fix --auto` loop stops when the re-review did not replace it, then prints an Unverified line instead of "All issues resolved". (#6916)
