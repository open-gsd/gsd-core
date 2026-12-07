---
type: Fixed
pr: 6251
---
**The /gsd:code-review flags block no longer swallows parse failures** — a corrupt lib or Node failure now prints an ERROR and halts the review instead of silently continuing with an empty flag set (#6237).
