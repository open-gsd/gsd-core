---
type: Fixed
pr: 7335
---
**Wave cleanup now merges and removes a worktree whose folder is left behind without its `.git` entry** — when an executor's worktree was half torn down (its `.git` link gone, the folder still there), `worktree cleanup-wave` read the main checkout's branch through the folder and blocked the entry as `branch_mismatch`, or merged it and then failed `git worktree remove` and kept the branch; it now identifies the folder from git's own registration, merges it, removes the folder only when its content matches the merged branch and holds no untracked work, user data or nested repository (reporting `accepted_half_removed_worktree`), and otherwise keeps the folder and branch and names the files it found.
