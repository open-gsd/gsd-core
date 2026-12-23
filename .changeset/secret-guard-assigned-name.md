---
type: Fixed
pr: 0
---
**The secret-read guard now blocks a protected file read through a variable the same command assigns** — `x=.env; cat $x` was allowed although the shell reads `.env`, because the guard judged `$x` as written and ignored the literal in the same text. (#6650)
