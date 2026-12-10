---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a TDD plan after a squash merge** — the gate reads the `## TDD Audit` table of the squash commit and passes a recorded RED/GREEN pair. An executed plan with no reachable commit and no record shows as `NotEvaluable`, not as a blocking FAIL. A run whose only non-pass rows are `NotEvaluable` returns outcome `advisory`, not `pass`. A row passed from the record carries `recorded: true`, and the Status column widens to fit `NotEvaluable`. (#5354)
