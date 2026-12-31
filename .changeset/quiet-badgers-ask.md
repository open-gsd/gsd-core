---
type: Fixed
pr: 0
---
**The secret-read guard now refuses a shell form that it does not read with certainty** — some redirects, escapes and heredoc forms were judged from an incomplete reading. When such a command names a protected file, or writers give a shell the parts of a protected name, the guard gives `shell-form-unread`. Write the command in the plain form. (#7977)
