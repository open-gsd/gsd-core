---
type: Fixed
pr: 7965
---
**`template fill` accepts only a plan number for `--plan`** — the command put other values into the file name. It now gives a usage error for such a value and does not write a file. (#7951)
