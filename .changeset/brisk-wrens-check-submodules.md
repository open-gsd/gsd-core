---
type: Fixed
pr: 8151
---
**The submodule check of a quick task now works in zsh** — before each commit, `quick` and `quick-batch` stop when a staged file is in a submodule. In zsh, the check read the list as one name and always passed. It also passed for a path that is not in ASCII. Git now compares the paths, in each shell. (#7888)
