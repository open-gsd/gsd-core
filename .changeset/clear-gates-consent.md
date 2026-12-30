---
type: Fixed
pr: 0
---
**Capability consent now covers gate commands and task content resolvers** — before, a capability with only one of these installed with no question. Now the install and an update name each one and ask for consent. Programs, arguments, folders and hosts are shown complete. A project install shows the reviewer host from the project configuration. A stored consent stays valid. A capability that is already installed stays active. Its gate command or resolver is shown at the next install, or at an update that changes it. A step can name only a command of its own capability. An installed capability with another command in a step is skipped with a warning. GSD does not enforce its gates, and prints a warning at each point where it has a gate. The warning names `gsd capability remove <id>`. To correct this, the author declares the command in `commands`, or removes the step. (#7971)
