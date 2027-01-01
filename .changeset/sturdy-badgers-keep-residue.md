---
type: Fixed
pr: 8151
---
**Worktree cleanup no longer removes a folder with your files when `GIT_LITERAL_PATHSPECS` is set** — git then read the patterns as file names. Submodule files and ignored secrets counted as absent. (#7888)
