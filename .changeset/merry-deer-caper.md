---
type: Fixed
pr: 6972
---
**Task commits that name their files no longer sweep in files another session staged** — a bare `git commit` records the whole index, so a foreign staged file landed in a commit whose message described only the task. The executor, debugger and debug session manager prompts, the audit-fix, validate-phase, add-tests, complete-milestone and `/gsd-fast` workflows, the stop-tracking recipe and the Pi `gsd-debug` skill now commit only their own paths or stop when other paths are staged. The `/gsd-execute-phase` worktree-recovery hint and the executor WIP example commit the whole worktree with `-- .` and say they run from the worktree root. (#5211)
