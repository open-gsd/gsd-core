---
type: Fixed
pr: 7332
---
**`phase complete` now records the phase in the Progress table when its row is missing** — the row is added in phase order, `phase complete`, `add` and `insert` put the current milestone in a `Milestone` column, and a same-numbered row whose `Milestone` cell names a different version (compared as a whole token, so `v8.0-A` is not `v8.0-B`) is left alone. When a row cannot be added, or an existing row outside the milestone sections cannot be told apart as the current milestone's and does not already record the completion, the result says `progress_table: "not updated"` with a warning. Hand-written `Phase` cells such as `Phase 3: Name`, `**3.** Name` and `[3. Name](#p3)` now count as phase 3, while `3) Name` no longer counts. `phase remove` now deletes the removed phase's row, renumbers the later ones (none for a `milestone-prefixed` phase) and no longer fails with `ENOTEMPTY` half-way through renaming directories. (#6643)
