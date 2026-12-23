---
type: Fixed
pr: 7332
---
**`phase complete` now records the phase in the Progress table when its row is missing** — the row is added in phase order under the current milestone, and a row of another milestone is left alone. When the row cannot be added or safely updated, including a word-prefixed `Phase 3` row that the writers still refuse, the result says `progress_table: "not updated"` with a warning. `phase remove` now deletes and renumbers the writable Progress rows and no longer fails with `ENOTEMPTY` half-way through renaming directories. (#6643)
