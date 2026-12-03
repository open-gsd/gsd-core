---
type: Added
pr: 6652
---
**`/gsd-quick resume <slug>` keeps the task's own quick id** — the resumed run used to get a fresh id from the clock, and the lookup took the first directory whose name merely ended in the slug. `gsd-tools query init.quick --resume <slug>` now finds the one directory named `<quick_id>-<slug>` (or a legacy `YYYYMMDD-<slug>` or three-digit `NNN-<slug>`) and returns that task's `quick_id`, `slug`, `task_dir` and `branch_name`, plus the plan and summary file it continues (`resume.plan_file`, `resume.summary_file`), without allocating an id or writing; a slug that names several task directories stops with the list instead of picking one. `status` and `resume` now refuse a slug with any character outside `a-z`, `0-9` and `-` ("Invalid session slug.") instead of stripping it, so `resume Fix-Login` no longer looks up `ix-ogin`. (#6530, first part)
