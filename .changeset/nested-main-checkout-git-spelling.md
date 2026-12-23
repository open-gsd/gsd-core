---
type: Fixed
pr: 7338
---
**Nested projects no longer spawn a redundant `git worktree list`** — when a project nested in a main checkout was resolved from a start directory not in git's own spelling (an 8.3 short name or a symlinked alias) and the filesystem layout reader declined, project-context resolution read the checkout as a linked worktree and ran an extra `git worktree list` on every resolve; it now compares git's two directories by real path and runs one `git rev-parse`.
