---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate passes a RED/GREEN pair recorded in the `## TDD Audit` table when the squash commit message keeps the PR description, `/gsd-ship` now writes that table whenever the branch has `test(<plan>):` commits, and a plan with no such record still reads FAIL, whatever commit hashes its SUMMARY lists. The payload gains a `notes` field that names any record input the gate could not read. With `commit_docs` false, a record older than the plan files (or with no file creation time) earns no credit. A `## TDD Audit` table without `Test commit` and `Impl commit` columns, or with a wrong-cell-count row, earns no credit either. (#5354)
