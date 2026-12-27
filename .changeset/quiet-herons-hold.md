---
type: Changed
pr: 6928
---

**Breaking: a `ref.command` hook handler can run without a phase argument** — After some rejected `--phase` or `--phase-dir` input, the handler gets no `--phase` where it got `--phase "${PHASE_NUMBER}"` before. With an unset host `${PHASE_NUMBER}`, or one outside the phase-token pattern, the handler now runs without `--phase` where the hook was skipped before. `gsd-core/references/loop-hook-dispatch.md` lists each case. (#4030)
