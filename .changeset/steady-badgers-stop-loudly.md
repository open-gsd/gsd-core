---
type: Changed
pr: 8079
---
**A workflow step stops and shows the reason when a GSD command fails** — before, many steps hid the error and used a guessed value. A step that did not find the GSD tools could start a code review that you had disabled. A cleanup of old worktrees could fail without a message. Each step now stops with the error of the command. Steps that are optional say that they failed and that the work goes on. The defaults for settings that you did not set are the same as before. A workflow now stops when your GSD installation is incomplete or when a step reads a setting from a damaged settings file. It works again after you repair the file or the installation. When the workflows are newer than the installed tools, the message names the installed version and the update command. (#7876, #5853, #7560)
