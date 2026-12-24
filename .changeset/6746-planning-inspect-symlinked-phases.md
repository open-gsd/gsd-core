---
type: Fixed
pr: 7337
---
**`planning inspect` no longer counts a phase as complete when `.planning/phases` links outside `.planning/`** — such a phase was marked unreadable but still reported `complete: true`, with plan and summary counts taken from the outside directory. It now reports `complete: false` with both counts 0 and is left out of the progress totals. Under custom phase naming, `planning inspect` no longer opens a `.phase-id` marker outside the planning directory. A dangling or looping `phases/` link now reports an unreadable scope with the percentages withheld, instead of a complete 0%. A phase directory that is itself a symlink is no longer dropped: a declared one is listed as a degraded row and the percentages are withheld, and one outside the milestone is listed in `orphan_phase_dirs`. Other commands read markers as before. (#6746)
