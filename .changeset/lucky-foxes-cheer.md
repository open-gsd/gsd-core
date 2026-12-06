---
type: Fixed
pr: 7034
---
**STATE.md frontmatter `current_phase: null` and `~` now read as no phase** — `stateFieldValue` (and `isStatePastPhase` / `reconcileCurrentPosition` in `state-transition.cts`) now treat YAML Core Schema null spellings (`null`, `Null`, `NULL`, `~`) on `current_phase` as absent and fall back to body fields rather than recording the literal string `"null"` or `"~"`; other `STATE.md` fields are unchanged. (#7010)
