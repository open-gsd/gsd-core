---
type: Fixed
pr: 7332
---
**`phase complete` now records a phase that has no Progress table row** — the row is added in phase order under the current milestone. Rows of another milestone are left alone by `phase complete`, `phase remove` and `roadmap update-plan-progress`. A row that cannot be added or safely updated, such as a `Phase 3` row, is reported as `progress_table: "not updated"` with a warning. `phase remove` also renumbers later Progress rows and no longer fails half-way with `ENOTEMPTY`. (#6643)
