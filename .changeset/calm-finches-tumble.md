---
type: Fixed
pr: 7293
---
**`estimate-calibrate` keeps the samples of archived phases** — the rebuild read only `.planning/phases/`, so once `milestone complete` moved a milestone's phase directories into `.planning/milestones/vX.Y-phases/`, the next run replaced the saved calibration without their samples, often with an empty list. It now also reads every archive of the current scope, whatever its label, including the phases and the archived milestones of a completed workstream. A pair found in more than one place counts once, and a phase directory, archive, PLAN or SUMMARY that exists but cannot be read refuses the rebuild with `estimate_phases_unreadable` and leaves the saved calibration unchanged (#7208).
