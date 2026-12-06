---
type: Fixed
pr: 7020
---
**A workflow run inside a linked git worktree now finds the main checkout's local gsd-core install before a global one** — with no install of its own in the worktree, `gsd_run` skipped the main checkout and could resolve a stale global copy, which then refused commits on a branch the project had explicitly allowed. (#6046)
