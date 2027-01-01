---
type: Fixed
pr: 8151
---
**A line break in a project path no longer makes GSD write elsewhere** — The path was cut short. git prints the top folder of a checkout on one line. A commit, a branch change or a worktree command could then act in the folder at the cut path. These commands now stop and name the cause. (#7888)
