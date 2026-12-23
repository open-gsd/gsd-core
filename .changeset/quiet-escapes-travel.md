---
type: Fixed
pr: 0
---
**A `sed` or `perl` script with an escaped `.env` pattern is no longer blocked as a secret read** — `gsd-secret-read-guard` took the backslash of a regex such as `c\.env` for a Windows path separator and denied edits to unrelated source files. (#7173)
