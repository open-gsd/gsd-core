---
type: Fixed
pr: 6955
---
**A repeat `/gsd-pr-branch` publish no longer replays merged rounds** — a second publish repeated every commit of the first and could halt on a conflict; it now carries only the commits since the last merged `-pr` branch, refuses an unmerged leftover `<branch>-pr` by name, and keeps its markers in `refs/gsd/*`. (#5469)
