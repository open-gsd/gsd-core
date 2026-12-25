---
type: Fixed
pr: 0
---
**A plan whose SUMMARY says `status: blocked` now stays incomplete everywhere** — the execute-phase init data listed the plan after it, `state begin-phase` wrote that later position into STATE.md, and the resume check skipped the blocked plan because its SUMMARY file existed. `incomplete_plans` (and `incomplete_count`, `runnable_plans`) now include it, as `phase-plan-index` does, and `planning inspect` gains an `incomplete_plans` field that the resume workflow reads. (#7392)
