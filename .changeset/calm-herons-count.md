---
type: Fixed
pr: 7380
---
**`state sync` writes `Total Plans in Phase` from the current phase** — sync could overwrite the correct count with another phase's plan count, once the current phase was complete or while it and a later phase were both incomplete. A custom phase id containing `_` now keeps its underscore when the plans are counted and when a workstream reads its ROADMAP Progress table. (#7205)
