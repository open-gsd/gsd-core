---
type: Fixed
pr: 7385
---
**One `sed` or `perl -e` command that searches for or replaces an escaped `.env` is no longer blocked as a secret read** — `gsd-secret-read-guard` took the backslash of `c\.env` for a Windows path separator. This works for one `sed` or `perl -e` command on its own, whose whole script is one pattern (`/.../`, `/.../d`, `/.../p` or `print if /.../`) or one replacement by one word (`s/.../word/`). Anything that pipes, redirects (other than `2>/dev/null` or `2>&1`) or chains it is judged as before. (#7173)
