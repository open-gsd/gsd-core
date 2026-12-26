---
type: Fixed
pr: 7639
---
**Removing a large worktree is no longer cut off after 10 seconds** — `worktree cleanup-wave` killed `git worktree remove` partway on a large checkout, leaving a half-deleted folder and the branch behind with no word about it. A removal now has no time limit: it is stopped only after 60 seconds in which the number of files in its folder never went lower than before, and that is reported as `worktree_remove_stalled` (`remove_stalled` in `worktree reap-orphans`) with the folder's path. `reap-orphans` now keeps a dead owner's folder that holds uncommitted work, ignored secrets or user data, or another repository. (#7318)
