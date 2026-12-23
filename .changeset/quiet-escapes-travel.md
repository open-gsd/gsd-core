---
type: Fixed
pr: 0
---
**A `sed` or `perl -e` script that searches for or replaces an escaped `.env` is no longer blocked as a secret read** — `gsd-secret-read-guard` took the backslash of `c\.env` for a Windows path separator. This works when the script starts with `/.../`, `s/.../` or `print if /.../`, run on its own or piped into `head`, `tail`, `wc`, `uniq`, `less`, `cat` or `grep`. A command that saves the output to a file or runs it, for example through `$( )`, `>` or a pipe into another program, is judged as before. (#7173)
