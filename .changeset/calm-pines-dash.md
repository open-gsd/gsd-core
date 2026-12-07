---
type: Fixed
pr: 7061
---
**`commit --files` stages a path that starts with a dash as a path** — a file named `-n` ran `git add -n` (staged nothing yet counted as staged) and one named `-A` ran `git add -A` (staged the whole tree). (#6256)
