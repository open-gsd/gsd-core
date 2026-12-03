---
type: Fixed
pr: 5620
---
**`/gsd-phase --insert` runs on the workstream you typed and refuses input the CLI would read as a flag** — `--ws <name>` and `--ws=<name>` now reach the insert and both STATE.md updates, and empty, repeated, nameless or flag-like input is refused with an error, and a failed insert prints its `phase.insert` result and stops before any STATE.md step. (#5583)
