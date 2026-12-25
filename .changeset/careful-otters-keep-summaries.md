---
type: Fixed
pr: 0
---
**`phase remove` no longer loses or half-removes finished work** — summaries the guard did not see were deleted without `--force`, and an unlistable or linked folder, a busy lock or a failed write could leave phases half renumbered, so that running the command again deleted the next one; it now refuses with nothing changed, or undoes the step that failed. (#7521)
