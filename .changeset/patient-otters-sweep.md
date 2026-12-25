---
type: Fixed
pr: 0
---
**Removing a large worktree is no longer cut off after 10 seconds** — `worktree cleanup-wave` killed `git worktree remove` partway on a large checkout, leaving a half-deleted folder and the branch behind with no word about a timeout. Removal now has a 10-minute budget, and exceeding it is reported as `worktree_remove_timed_out` (`remove_timed_out` in `worktree reap-orphans`). (#7318)
