---
type: Fixed
pr: 7332
---
**`phase complete` now records a phase that has no Progress table row** — the row is added in phase order under the current milestone. `phase complete` and `roadmap update-plan-progress` do not write another milestone's row. A row that cannot be added or safely updated, such as a `Phase 3` row, is reported as `progress_table: "not updated"` with a warning. Every row after the removed phase is renumbered with the headings, except a row naming another milestone whose number a current-milestone (or unnamed) row also has, when fewer than two phase headings and fewer than two checklist entries carried that number. `phase remove` no longer fails half-way with `ENOTEMPTY`. (#6643)
