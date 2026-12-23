---
type: Fixed
pr: 0
---
**A phase that is only planned now reads `status: planned`, not `executing`** — `state planned-phase` reported work in progress before any plan had started. `begin-phase` still records `executing`, and `advance-plan`, `phase complete` and re-planning keep it once work on the phase has begun. An older STATE.md is corrected by `state sync` or the next write that changes its Status line. A file left at `Ready to execute` in the middle of a phase reads `planned` until the next `advance-plan` or `begin-phase`. (#7130)
