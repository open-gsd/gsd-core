---
type: Fixed
pr: 7399
---
**`state planned-phase` and `state begin-phase` now accept `--plans` only as one whole number** — `3.5` or `3x` was stored as 3, and a `--plans` with no value or given twice exited 0; each is now a usage error that writes nothing. (#7011)
