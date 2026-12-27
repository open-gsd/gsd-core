---
type: Changed
pr: 6928
---

**Breaking: a `ref.command` hook handler can run without a phase argument** — Where it got `--phase "${PHASE_NUMBER}"` or its hook was skipped before, some rejected or unusable phase values now run the handler without `--phase`, as `gsd-core/references/loop-hook-dispatch.md` lists case by case. (#4030)
