---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan whose commits a squash merge left behind** — when no commit of the plan is on the branch and the SUMMARY task commits are known to git but unreachable, the row shows as `NotEvaluable`, not as a blocking FAIL; the conditions are in `gsd-core/references/execute-mvp-tdd.md`. (#5354)
