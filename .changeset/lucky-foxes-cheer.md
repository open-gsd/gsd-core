---
type: Fixed
pr: 7034
---
**STATE.md frontmatter `current_phase: null` and `~` now read as no phase** — `stateFieldValue` (and `isStatePastPhase` / `reconcileCurrentPosition` in `state-transition.cts`) now treat YAML Core Schema null spellings (`null`, `Null`, `NULL`, `~`, via shared `isYamlNullScalar` in `frontmatter.cts`) on `current_phase` as absent and fall back to body fields rather than recording the literal string `"null"` or `"~"`; `state rebuild` (`reconcileCurrentPosition`) also leaves body `Current Phase` unchanged when frontmatter `current_phase` is blank (`""` or whitespace-only) and trims surrounding whitespace on quoted values. Other `STATE.md` fields are unchanged. (#7010)
