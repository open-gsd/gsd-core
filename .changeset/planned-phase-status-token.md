---
type: Fixed
pr: 7429
---
**A phase that is only planned now reads `status: planned`, not `executing`** — `state planned-phase` reported work in progress before any plan had started. `begin-phase` still records `executing`, and the phase keeps it once work has begun. An older STATE.md is corrected by `state sync` or the next write that changes its Status line; one left at `Ready to execute` in the middle of a phase, by `advance-plan`, `begin-phase` or planning the phase again. (#7130)
