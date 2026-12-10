---
type: Changed
pr: 6960
---
**A gate command must hold each phase variable in plain double quotes in an allowed position** — a gate that places a `GSD_GATE_PHASE_*` variable elsewhere, or gives it a value that starts with `-`, is now unevaluable (see "Allowed positions" in `docs/reference/gate-predicates.md`). (#5482)
