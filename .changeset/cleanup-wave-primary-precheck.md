---
type: Fixed
pr: 0
---
**`worktree cleanup-wave` no longer lets git's merge rollback reset your uncommitted edits in the primary checkout** — a wave merge that git refuses over the primary's own uncommitted state (a staged change anywhere, an unstaged edit on a path the branch changes, or an untracked file at a path the branch adds) was handed to git anyway, and if git's rollback lost `index.lock` to another git process, unrelated unstaged edits were reset to HEAD and survived only in an unreachable stash commit; the wave now reads the primary first and, when those reads succeed, blocks that entry as `merge_failed`, naming the clause and paths, before git touches the working tree (if a read fails, for example on git older than 2.38, the merge runs as before), while unstaged dirt on paths the branch does not change, branches already merged, and repos with `merge.autostash` set still merge. (#6917)
