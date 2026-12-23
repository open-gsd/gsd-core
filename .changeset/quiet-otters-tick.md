---
type: Fixed
pr: 7383
---
**`roadmap update-plan-progress` now updates bracket-convention projects** — it declined `[CK.01] 01:` phase sections with `missing_phase_details`, so the `Plans:` count never changed, and rows were ticked only when a Progress-table row matched. It now updates the current milestone's phase section and leaves other phases and milestones alone. As in other projects, a one-line row whose PLAN file is gone is removed with a warning. (#6956)
