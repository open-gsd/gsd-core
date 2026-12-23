---
type: Fixed
pr: 0
---
**`state sync` writes `Total Plans in Phase` from the current phase** — once that phase was complete, sync could overwrite the correct count with another phase's plan count. (#7205)
