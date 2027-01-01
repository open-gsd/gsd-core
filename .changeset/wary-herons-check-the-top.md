---
type: Fixed
pr: 8151
---
**A line break in the path of a project no longer makes GSD write in another folder** — git prints the top folder of a checkout on one line, so such a path was cut short. A commit, a branch change or a worktree command could then act in the folder at the cut path. These commands now stop and name the cause. (#7888)
