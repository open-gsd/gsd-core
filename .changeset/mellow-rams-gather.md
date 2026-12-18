---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate now passes the RED/GREEN pair that `/gsd-ship` records in the `## TDD Audit` table, when the squash commit keeps the PR description. (#5354)
