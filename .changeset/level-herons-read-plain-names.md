---
type: Fixed
pr: 8151
---
**`query commit --files-removed` records the removal with `GIT_LITERAL_PATHSPECS` set** — git took the file name with its prefix and found no file. Nothing was committed. (#7888)
