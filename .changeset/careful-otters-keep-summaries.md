---
type: Fixed
pr: 0
---
**`phase remove` no longer loses or half-removes finished work** — summaries the guard did not see were deleted without `--force` (any `.md` name with "summary" in it now counts), and an unlistable or linked folder, a busy lock, a failed write or a kill could leave phases half renumbered, so that running the command again deleted the next one; it now refuses with nothing changed, undoes the step that failed, or refuses while a removal is unfinished and says from the record it kept what to do, which `validate health` now reports (`W034`). (#7521)
