---
type: Fixed
pr: 6972
---
**Task commits that name their files no longer sweep in files another session staged** — a bare `git commit` records the whole index, so the executor, debugger and `/gsd-fast` prompts committed a foreign staged file under a message that described only the task. (#5211)
