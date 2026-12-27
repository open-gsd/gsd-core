---
type: Changed
pr: 6928
---

**Breaking: a `ref.command` hook handler can run without a phase argument** — Some rejected `--phase` values now give the handler no `--phase` where it got `--phase "${PHASE_NUMBER}"` before, and a hook that was skipped for an unset or out-of-pattern host `${PHASE_NUMBER}` can now run without `--phase`, as `gsd-core/references/loop-hook-dispatch.md` lists case by case. (#4030)
