---
type: Fixed
pr: 8092
---
**The secret-read guard now refuses a shell form that it does not read with certainty** — the guard did not read some forms completely. The guard now gives `shell-form-unread` for such a command when it names a protected file. It gives the same code when writers give a shell the parts of a protected name. Quoted text is left out only when the whole command is in a short closed list. Write the command in the plain form. (#7977)
