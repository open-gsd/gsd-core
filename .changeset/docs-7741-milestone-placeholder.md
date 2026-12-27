---
type: Fixed
pr: 7786
---
**Comment and ADR 4629 now match what a write does with a stored bare `milestone` placeholder** - `state update` and `state patch` keep a stored `milestone_name: milestone` through the carry-forward loop; the note in `src/state.cts` and the ADR no longer say it is dropped. Docs only, no behavior change. (#7741)
