---
type: Fixed
pr: 5454
---
**`code-review-fix --auto` no longer leaves retained iteration backups uncommitted** — a non-clean run with `commit_docs` on now commits its `.iterN.md` backups. The working tree stays clean, so `/gsd-ship` no longer refuses on them, unless a per-phase override or a gitignored `.planning` skips the commit or the commit fails. A later converged run deletes its backups. With `commit_docs` on, it also commits the removal of backups that an earlier run committed. The cleanup and disposition steps treat only `.iter<digits>.md` names as backups. A file such as `.iter2-notes.md` is left alone and no longer counts as a fix report. The disposition step no longer aborts under zsh (`no matches found`) when a phase has no backup. (#5506)
