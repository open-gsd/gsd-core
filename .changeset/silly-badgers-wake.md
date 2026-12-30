---
type: Fixed
pr: 7960
---
**`/gsd-undo --phase` and `--plan` select commits in an installed copy** — the commit selection stopped with an error and showed no commits. It now uses only installed files. If the selection fails, the command shows the error and stops. (#7950)
