---
type: Fixed
pr: 7077
---
**The secret-read guard now reads the command GNU `parallel` and `sem` run** — `parallel 'cat .env' ::: x`, `parallel sh -c 'cat .env' ::: x`, `echo .env | parallel cat` and `sem 'cat .env'` were allowed because the guard had launcher handling for `xargs`, `find -exec` and `watch` but none for `parallel`; the command before the first argument separator is now read as a shell script and as a launched command, and names piped into `parallel` are judged as `xargs` judges them (#6419).
