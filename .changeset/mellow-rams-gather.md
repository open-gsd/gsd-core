---
type: Fixed
pr: 5457
---
**`tdd.review-checkpoint` no longer fails a sealed TDD plan after a squash merge** — a squash merge made a passing TDD plan fail the review checkpoint. Now `--record` seals the evidence, `ship` commits the seal, and a committed seal credits the plan after the squash. A plan that cannot be evaluated in a shallow clone shows as `NotEvaluable` and the gate outcome becomes advisory (was pass). Details are in `docs/CLI-TOOLS.md`. (#5354)
