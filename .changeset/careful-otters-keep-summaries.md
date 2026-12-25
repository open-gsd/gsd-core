---
type: Fixed
pr: 0
---
**`phase remove` no longer deletes a phase that holds a summary under `plans/` with a root-style name** — a phase whose only record of finished work was `plans/02-01-SUMMARY.md`, `plans/SUMMARY.md` or `plans/02-SUMMARY.md` was deleted without `--force`, and so was a phase folder that could not be listed; both now refuse and leave everything as it was. (#7521)
