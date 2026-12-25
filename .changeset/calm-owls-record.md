---
type: Fixed
pr: 6950
---
**`state planned-phase --plans` records the count on the `Plan:` line** — with no `Total Plans in Phase:` line, a bare `Plan: N` stayed without a total and `0 TBD in current phase` stayed as written; the line now reads `N of M`, and the command's `updated` list names `Current Position` and `Plan` (or `Current Plan`). (#5320)
