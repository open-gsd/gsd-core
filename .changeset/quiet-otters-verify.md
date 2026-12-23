---
type: Fixed
pr: 7366
---
**plan-phase no longer presents unrun verify commands as proven** — the planner was told to copy commands from a prior phase that may never have been executed; each entry now says whether its plan completed. (#7131)
