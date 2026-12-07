---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a sealed TDD plan after a squash merge** — `ship` now records and commits the review evidence before the push, stopping there when that commit fails, and a squashed plan the gate cannot judge shows as `NotEvaluable`, not as a blocking FAIL; the conditions are under "TDD review checkpoint" in `docs/CLI-TOOLS.md`. (#5354)
