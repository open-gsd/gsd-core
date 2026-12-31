---
type: Changed
pr: 0
---
**A workflow step stops when a GSD command fails, and it shows the reason** — before, many steps hid the error and continued with a guessed value. A step that did not find the GSD tools could start a code review that you had disabled. A cleanup of old worktrees could fail without a message. Each step now stops with the error of the command. Steps that are optional say that they failed and that the work goes on. The defaults for settings that you did not set are the same as before. If your settings file is damaged or your GSD installation is incomplete, workflows that continued before now stop until you repair it. When the workflows are newer than the installed tools, the message names the installed version and the update command. (#7876, #5853, #7560)
