---
type: Fixed
pr: 7401
---
**`/gsd:complete-milestone --ws` now offers to archive that workstream's quick tasks** — it looked in the root `.planning/quick/`, so a workstream's tasks were never offered, and the milestone archive itself ran on the root instead of the workstream. (#7111)
