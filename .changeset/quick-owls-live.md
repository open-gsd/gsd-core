---
type: Fixed
pr: 6950
---
**`/gsd-plan-review-convergence` records the live plan count only when `find-phase` reads it** — a failed `find-phase` lookup fell back to `0` and wrote `--plans 0` into STATE.md; the step now stops with exit 1 instead. (#6950)
