---
type: Fixed
pr: 7074
---
**The secret-read guard now denies a shell started with `BASH_ENV=<protected file>` or `ENV=<protected file>`** — `BASH_ENV=./.env bash -c ':'`, `env BASH_ENV=.env bash script.sh` and `ENV=./.env sh -i -c ':'` were allowed because the guard dropped every prefix assignment before judging the command, although bash sources `$BASH_ENV` (and an interactive `sh` sources `$ENV`) and so reads the file; an assignment naming a protected file is now read like an operand, in a prefix, an `env` argument, a nested shell, `find -exec` and `xargs` (#6445).
