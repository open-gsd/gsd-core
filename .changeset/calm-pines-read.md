---
type: Fixed
pr: 6950
---
**`state advance-plan` and the `init` plan-count check read a plan total followed by punctuation** — `Plan: 2 of 5.` and `Plan: 2 of 5)` were refused by `advance-plan` and gave `init` no total. Both now read a total of 5. (#6950)
