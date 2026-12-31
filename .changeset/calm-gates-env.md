---
type: Changed
pr: 6960
---
**A gate must quote each phase variable in an allowed position** — A gate that places a `GSD_GATE_PHASE_*` variable elsewhere is now unevaluable. So is a gate that gives one a value that starts with `-`. A glob or a comment beside one does the same (see "Allowed positions" in `docs/reference/gate-predicates.md`). A declared gate `timeout` below 1 ms now means 1 ms, not no limit. (#5482)
