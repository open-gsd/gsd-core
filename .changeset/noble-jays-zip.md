---
type: Fixed
pr: 7225
---
**A review lane no longer stalls on a long path-like token in reviewer output** — the check that a source-grounded review cites any `file:line` evidence backtracked on a long unbroken token such as `a/a/a/…`: 5,000 characters took about 7 seconds, and longer tokens did not finish. The check now scans each token once. (#4811)
