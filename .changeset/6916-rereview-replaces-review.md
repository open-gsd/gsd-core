---
type: Fixed
pr: 6916
---
**`/gsd-code-review --fix --auto` no longer treats a failed re-review as a clean pass** — the loop left the old REVIEW.md in place, the host refused the reviewer's Write, and the old status read as the new verdict; the loop now moves the old review aside and stops with the fixes marked unverified when the re-review writes none. (#6916)
