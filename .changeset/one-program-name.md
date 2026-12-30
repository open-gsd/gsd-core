---
type: Fixed
pr: 0
---
**The secret-read guard gives each program one name and one option table in every check** — all its names now agree. `gls -l .env`, `ls.exe .env` and `docker.cmd run --env-file .env` now get the verdict of `ls` and `docker`. Usual `g` and `.exe` names of permitted commands are no longer blocked. The guard now checks the file that `file -f`, `-m` or `-M` reads. It checks a name that a find action joins to `{}`, and the words that a second `xargs` gets. A `$(echo …)` or `$(printf …)` span now gets the verdict of the text it prints. A `git` or `gh` message with a blank or a newline is not filled in. The guard also checks the words that `xargs` gives to `file`, `dd`, `gh` and `httpie`. A `secret_read_exempt` path stays exempt with `sort` only when each option writes nothing and starts nothing. (#7978)
