---
type: Fixed
pr: 0
---
**`roadmap update-plan-progress` now ticks plan rows in bracket-convention projects** — it declined every `[CK.01] 01:` phase section with `missing_phase_details`, so rows and the `Plans:` count never changed (with a matching Progress-table row the row was already ticked and only the count stayed). It now updates the current milestone's phase section and leaves other phases, checklist bullets and milestones alone. (#6956)
