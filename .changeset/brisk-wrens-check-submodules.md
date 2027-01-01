---
type: Fixed
pr: 8151
---
**The submodule check of a quick task now works in zsh** — `quick` and `quick-batch` stop a commit with a staged file in a submodule. In zsh, the check read a list as one name, and passed when there was more than one submodule or staged file. It also passed for a path that is not in ASCII. Git now compares the paths, in each shell. (#7888)
