---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate passes a RED/GREEN pair recorded in the `## TDD Audit` table, and reports an executed plan that has no record and whose commits are gone as `NotEvaluable` (outcome `advisory`, not `pass`, with a wider Status column) instead of a blocking FAIL. (#5354)
