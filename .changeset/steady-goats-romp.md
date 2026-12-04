---
type: Changed
pr: 6984
---
**The STATE.md writers, phase lookups, milestone lock and state-contract publisher take the resolved project context** — the 63 functions behind `state`, `phase`, `phases list`, `find-phase`, `phase-plan-index`, the milestone claim lock and `state.json` (`state.cts`, `phase.cts`, `milestone.cts`, `state-contract.cts`, `milestone-lock.cts`) now take a `ProjectContext` instead of a hand-resolved string root, as the fifth step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6933)
