---
type: Fixed
pr: 8151
---
**The evaluation scope and code review read your linked worktree** — In a linked worktree, `check evaluation-scope` and the gates read the branch of the main checkout. The change in the worktree was not in the scope. They now read the worktree. This is also true for a linked worktree of a `planning.sub_repos` folder. There, a code review takes the files of the worktree. (#7888)
