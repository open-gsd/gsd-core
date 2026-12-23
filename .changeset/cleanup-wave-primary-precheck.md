---
type: Fixed
pr: 7334
---
**`worktree cleanup-wave` no longer lets git's merge rollback reset your uncommitted edits in the primary checkout.** Merges git would refuse over the primary's state were still attempted. If the rollback lost `index.lock`, unrelated unstaged edits were reset to HEAD, surviving only in an unreachable stash. The wave now reads the primary first and blocks such entries as `merge_failed`, naming clause and paths. It checks staged changes, unmerged paths, unstaged edits on branch-changed paths, and untracked files at branch-added paths. If a read fails (for example, git older than 2.38), the merge runs as before. Other unstaged edits still merge. Already-merged branches merge unless paths are unmerged. With autostash on (`merge.autostash`, or `--autostash` in the current branch's `mergeOptions`), staged or unstaged changes do not block; untracked collisions and unmerged paths do. (#6917)
