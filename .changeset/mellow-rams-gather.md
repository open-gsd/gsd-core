---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate passes a RED/GREEN pair recorded in the `## TDD Audit` table, and reports an executed plan with no record and no surviving commit to check as `NotEvaluable` (outcome `advisory`, not `pass`, with a wider Status column and a `notes` field naming any input it could not read) instead of a blocking FAIL. (#5354)
