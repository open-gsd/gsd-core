---
type: Fixed
pr: 6955
---
**A repeat `/gsd-pr-branch` publish no longer replays rounds whose merge it can prove** — each publish replayed every commit after the target, so a second PR repeated the first; it now carries only the commits after the working-branch tip of the last merged build and records that tip in `refs/gsd/pr-published`, `refs/gsd/pr-built` and `refs/gsd/pr-built-head`. It resets a merged leftover `<branch>-pr`, and it stops with exit 1 before any push or PR when a git lookup fails, a pick or commit fails without a conflict, the HEAD is detached, or another worktree holds `<branch>-pr`. (#5469)
