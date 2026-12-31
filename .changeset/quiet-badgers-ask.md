---
type: Fixed
pr: 0
---
**The secret-read guard now refuses a shell form that it does not read with certainty** — some redirects, escapes and heredoc forms were judged from an incomplete reading. The guard now gives `shell-form-unread` for such a command when it names a protected file. It gives the same code when writers give a shell the parts of a protected name. Write the command in the plain form. (#7977)
