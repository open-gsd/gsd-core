---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — it reads the `## TDD Audit` table that `/gsd-ship` now writes for `test(<plan>):` commits (kept when the squash message is the PR description), and without that record stays FAIL with outcome `advisory`, naming unread input in a new `notes` field. (#5354)
