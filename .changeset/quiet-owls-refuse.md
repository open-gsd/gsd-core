---
type: Fixed
pr: 5620
---
**`/gsd-phase --insert` runs on the workstream you typed and refuses input the CLI would read as a flag** — `--ws <name>` and `--ws=<name>` now reach the insert and both STATE.md updates. An empty after-phase or description, a repeated or nameless `--ws`, a description that holds a quoted `--ws` token and flag-like text are refused. A tab or newline before the `--ws` name now counts as a separator. The step prints the `phase.insert` result, and a refused or failed insert stops the workflow. (#5583)
