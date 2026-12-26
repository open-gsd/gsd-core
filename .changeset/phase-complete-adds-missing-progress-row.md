---
type: Fixed
pr: 7332
---
**`phase complete` now records a phase that has no Progress table row** — the row is added in phase order under the current milestone. `phase complete` and `roadmap update-plan-progress` do not write another milestone's row. When a ROADMAP has several Progress tables, `phase add` and `phase insert` also write to the current milestone's table, and `state.json` lists the phases of all of them. A row that cannot be added or safely updated, such as a `Phase 3` row, is reported as `progress_table: "not updated"` with a warning. `phase remove` renumbers later Progress rows with their headings, and leaves another milestone's rows alone when that milestone has its own row for the removed number; when the removed phase's row cannot be told apart, no Progress row is deleted or renumbered, and a warning says so. `phase remove` no longer fails half-way with `ENOTEMPTY`. (#6643)
