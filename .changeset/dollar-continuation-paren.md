---
type: Fixed
pr: 7256
---
**The secret-read guard now denies a `$(…)` read whose `$` and `(` are split by a line continuation, a heredoc delimiter split the same way, or a `$((` span whose `)` hides in a `#` comment or a `case` pattern** — `echo "$\<newline>(cat .env)"` ran the read in bash and dash while the guard saw plain text and allowed it; `cat <<E$\<newline>(x)F` waits for the line `E$(x)F` in bash and zsh, so the `cat .env` after it ran while the guard read the delimiter as `E$` and took the rest as heredoc body; and `echo "$((echo a) # )<newline>cat .env)"` and `echo "$((case x in x) :;; esac); cat .env)"` ran it in bash 3.2 and zsh, which read `$((` as a `$( (` subshell whose comment or pattern hides the `)`; the guard now joins the continuation as the shell does before it looks for a substitution or a delimiter's end, and scans every `$((` span under the subshell reading as well as the arithmetic one.
