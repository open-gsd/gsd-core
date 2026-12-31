---
type: Fixed
pr: 0
---
**The work of the secret-read guard now grows in proportion to the command** — for some long commands, the time grew much faster than the length. Two kinds used all the memory of the process. The guard now reads those commands in one pass, or it counts the work and gives `command-too-complex`. Some commands can now get that code at a smaller size. They have many words that open with `{(`, a `parallel` argument with many dots, or wrappers between many shell keywords. Others have many commands that read many here-strings or here-documents, and one command with tens of thousands of here-strings that `xargs` or a pipe reads. Tens of thousands of writer commands in one process substitution are also such a kind. So are that many `cat` commands in a group that a pipe sends to `bash`. The guard now also reads what several writers give a shell in their written order, so it refuses more commands that read a protected file. (#7979)
