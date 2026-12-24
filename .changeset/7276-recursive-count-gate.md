---
type: Fixed
pr: 7430
---
**`verify plan-structure` now reports a recursive or several-file `grep -c` that a plan compares with a number** — `grep -c` with `-r` or more than one file, like `git grep -c`, prints one `file:count` line per file, so a gate such as `test $(grep -rc PATTERN dir) -eq 0` failed even when the work was correct, and executors narrowed it to make it pass. The check raises an R1 error with working replacements, and the planner guidance gives the same forms. (#7276)
