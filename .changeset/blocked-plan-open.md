---
type: Fixed
pr: 0
---
**A plan whose SUMMARY says `status: blocked` now stays incomplete everywhere** — the execute-phase init data listed the plan after it, `state begin-phase` wrote that later position into STATE.md, and the resume check skipped the blocked plan because its SUMMARY file existed. `incomplete_plans` (and `incomplete_count`, `runnable_plans`) now include it, as `phase-plan-index` does, and `planning inspect` gains an `incomplete_plans` field that the resume workflow reads. `phase complete` now refuses such a plan, `verify phase-completeness` reports it incomplete and `roadmap update-plan-progress` ticks neither it nor its phase; run it again or retire it with `status: superseded`. (#7392)
