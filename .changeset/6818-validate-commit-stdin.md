---
type: Fixed
pr: 7071
---
**The commit validator hook no longer skips `/usr/bin/git commit` and `GIT_EDITOR=/usr/bin/true git commit` on Windows Git Bash** — Git Bash rewrote the command, passed to the classifier as an argument, into a Windows path containing a space, so a full-path or path-valued env-prefix commit was read as "not a commit" and a non-conforming message passed; the hook now hands the command to the classifier on stdin, which Git Bash never converts (#6818).
