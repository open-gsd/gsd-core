---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate passes the RED/GREEN pair in the `## TDD Audit` table that `/gsd-ship` now writes for `test(<plan>):` commits (when the squash commit keeps the PR description), still reads FAIL with no such record, and names unread record input in a new `notes` field. (#5354)
