---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate passes a RED/GREEN pair recorded in the `## TDD Audit` table, and reports an executed plan with no record and no surviving commit to check as `NotEvaluable` (outcome `advisory`, not `pass`, with a wider Status column and a `notes` field naming any input it could not read) instead of a blocking FAIL. With `commit_docs` false, a record older than the plan files (or with no file creation time) earns no credit. A `## TDD Audit` table without `Test commit` and `Impl commit` columns, or with a wrong-cell-count row, earns no credit either. (#5354)
