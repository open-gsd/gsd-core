---
type: Fixed
pr: 0
---
**Common `sed` and `perl -e` one-liners that search for or replace an escaped `.env` are no longer blocked as a secret read** — `gsd-secret-read-guard` took the backslash of `c\.env` for a Windows path separator. Only known switches and patterns that cannot run the match qualify, and output piped into anything but a plain filter is judged as before. (#7173)
