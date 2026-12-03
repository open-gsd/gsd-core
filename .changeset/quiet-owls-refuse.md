---
type: Fixed
pr: 5620
---
**`/gsd-phase --insert` runs on the workstream you typed and refuses input the CLI would read as a flag** — `--ws <name>` and `--ws=<name>` now reach the insert and both STATE.md updates, and empty, repeated, nameless or flag-like input is refused with the `phase.insert` result printed. (#5583)
