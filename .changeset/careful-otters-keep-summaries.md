---
type: Fixed
pr: 0
---
**`phase remove` no longer loses or half-removes finished work** — summaries the guard did not see were deleted without `--force` (any `.md` name with "summary" in it now counts), and an unlistable or linked folder, a busy lock, a failed write or a kill could leave phases half renumbered, so that running the command again deleted the next one; it now refuses with nothing changed, undoes the step that failed, or refuses while a removal is unfinished and says what is known from the record it kept, which `validate health` now reports (`W034`). It also refuses a second command that was started before the first finished changing the phases, and a phase with no folder and no `ROADMAP.md` entry it can remove. (#7521)
