---
type: Changed
pr: 6928
---

**Breaking: a `ref.command` hook handler gets no phase argument after some rejected `--phase` values** — Some rejected `--phase` or `--phase-dir` input, and a host `${PHASE_NUMBER}` outside the phase-token pattern, now pass no phase argument where the handler got `--phase "${PHASE_NUMBER}"` before, as `gsd-core/references/loop-hook-dispatch.md` lists case by case. `/gsd:mempalace-capture` takes only `CONTEXT.md`, `PLAN.md` or `SUMMARY.md` as the artifact and reads any other argument as the phase. (#4030)
