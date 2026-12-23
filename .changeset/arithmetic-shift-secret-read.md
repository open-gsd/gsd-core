---
type: Fixed
pr: 7352
---
**The secret-read guard now blocks a `.env` read on a line after an arithmetic shift** — after `((x=1<<2))` or `$[1<<2]`, the guard took the `<<` for a heredoc and let the following `cat .env` through; the `gsd-debugger` CLI spawn check had the same gap and now blocks too. (#6116)
