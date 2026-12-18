---
type: Fixed
pr: 6972
---
**Task commits that name their files no longer sweep in files another session staged** — a bare `git commit` records the whole index, so the executor, debugger and debug session manager prompts, the `audit-fix`, `validate-phase` and `/gsd-fast` workflows and the Pi `gsd-debug` skill committed a foreign staged file under a message that described only the task and now commit only their named paths; `/gsd-fast` also never commits a `.planning/` path when `commit_docs` is false and the stop-tracking recipe in `planning-config.md` stops when other paths are staged. (#5211)
