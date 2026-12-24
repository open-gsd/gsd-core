---
type: Fixed
pr: 0
---
**The secret-read guard reads backquoted commands in the order the shell does** — a few backslashes and line continuations in front of `$(cat .env)`, an inner backquote or `${ cat .env; }` hid the read inside double quotes in backquotes, and the command was allowed. It is now blocked. (#7444)
