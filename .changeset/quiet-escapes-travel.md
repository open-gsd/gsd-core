---
type: Fixed
pr: 0
---
**A `sed` or `perl -e` script that starts with a `/…/`, `s/…/` or `print if /…/` pattern naming an escaped `.env`, and only matches, prints, deletes or substitutes one word, is no longer blocked as a secret read** — `gsd-secret-read-guard` took the backslash of a regex such as `c\.env` for a Windows path separator and denied edits to unrelated source files. (#7173)
