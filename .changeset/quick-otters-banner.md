---
type: Fixed
pr: 6950
---
**`/gsd:plan-review-convergence` no longer reports convergence when it cannot record the plan count** — a failed `find-phase` lookup wrote `--plans 0` and a refused `state planned-phase` still printed the banner; the step now stops. (#6950)
