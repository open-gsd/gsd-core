---
type: Added
pr: 6928
---

**Phase-scoped capability hooks now receive the phase they were invoked for, instead of guessing it** — Before this, a hook fired at `plan:pre` while planning Phase 2 had nothing but `STATE.current_phase` (still Phase 1, because Phase 1 is what is executing) or artifact mtimes to infer from, so phase-scoped extensions acted on the wrong phase whenever one phase was planned or verified while another ran. (#4030)
