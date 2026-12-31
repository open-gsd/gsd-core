---
type: Fixed
pr: 8083
---
**The work of the secret-read guard now grows in proportion to the command** — for some long commands, the time grew much faster than the length. Two kinds used all the memory of the process. The guard now reads those commands in one pass, or it counts the work and gives `command-too-complex`. Some commands can now get that code at a smaller size, for example many `echo` commands in one process substitution. The docs have the list. The guard now also reads what several writers give a shell in their written order, so it refuses more commands that read a protected file. (#7979)
