---
type: Fixed
pr: 0
---
**Removing a large worktree is no longer cut off after 10 seconds** — `worktree cleanup-wave` killed `git worktree remove` partway on a large checkout, leaving a half-deleted folder and the branch behind with no word about it. A removal now has no time limit: it is stopped only when its folder has got no fewer files for 60 seconds, and that is reported as `worktree_remove_stalled` (`remove_stalled` in `worktree reap-orphans`) with the folder's path. (#7318)
