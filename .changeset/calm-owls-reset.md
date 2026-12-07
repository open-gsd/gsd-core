---
type: Fixed
pr: 6950
---
**`state planned-phase --plans` resets the plan position on a new phase** — with no `Total Plans in Phase:` line, a replan for a new phase kept the old position. A new phase now starts at `0 of M in current phase`. (#6950)
