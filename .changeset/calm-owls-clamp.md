---
type: Fixed
pr: 6950
---
**`state begin-phase --plans 0` writes `Plan: 0 of 0`** — it wrote `Plan: 1 of 0`, a position above its total. A start plan above the plan count is now lowered to the count. (#6950)
