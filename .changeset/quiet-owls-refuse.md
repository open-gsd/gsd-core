---
type: Fixed
pr: 5620
---
**`/gsd-phase --insert` runs on the workstream you typed and no longer runs typed text as shell** — a `--ws <name>` or `--ws=<name>` now reaches the insert and both STATE.md updates, so they no longer run in the active workstream. The step refuses an empty after-phase or description, a repeated `--ws`, a `--ws` with no name, an after-phase starting with `-`, and a description that is one word starting with `-` or starts with `--`, because the CLI (or the STATE.md `--note`) reads those as flags. A backtick, `$(...)` or a line `GSD_ARGS_END` in the typed text is never run: the insert and STATE.md steps capture it through a quoted heredoc whose delimiter the agent draws per run. A refused or failed insert stops the workflow, so the STATE.md and completion steps no longer run after it. (#5583)
