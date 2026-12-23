---
type: Fixed
pr: 7351
---
**`/gsd-pr-branch` now works from a subdirectory** — started below the project root, it left planning files on the `-pr` branch or halted on a conflict, because its `.planning/` paths were read from the current directory. It now resolves the project root once, before filtering, and reads them from the project root. (#7150)
