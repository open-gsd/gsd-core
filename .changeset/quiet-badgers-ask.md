---
type: Fixed
pr: 0
---
**The secret-read guard now refuses a shell form that it does not read with certainty** — the guard did not read some forms completely. The guard now gives `shell-form-unread` for such a command when it names a protected file. It gives the same code when writers give a shell the parts of a protected name. A usual command stays permitted when no shell runs the text. Write the command in the plain form. (#7977)
