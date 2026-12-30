---
type: Fixed
pr: 0
---
**The secret-read guard gives each program one name and one option table in every check** — `gls -l .env`, `ls.exe .env` and `docker.cmd run --env-file .env` now get the verdict of `ls` and `docker`, so usual `g` and `.exe` names of permitted commands are no longer blocked. The guard now checks the file that `file -f`, `-m` or `-M` reads, a name that a find action joins to `{}`, the words that a second `xargs` gets, and the text that `$(echo …)` or `$(printf …)` puts into an operand or input redirect. A `secret_read_exempt` path stays exempt with `sort` only when each option writes nothing and starts nothing. (#7978)
