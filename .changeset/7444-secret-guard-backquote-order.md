---
type: Fixed
pr: 7447
---
**The secret-read guard drops line continuations inside backquotes first, as the shell does** — a continuation in a comment, in single quotes or before `$(cat .env)` could hide a read inside backquotes, and the command was allowed. It is now blocked. (#7444)
