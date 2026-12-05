---
type: Fixed
pr: 6955
---
**A repeat `/gsd-pr-branch` publish no longer replays rounds whose merge it can prove** — each publish replayed every commit after the target, so a second PR repeated the first; it now carries only the commits after the last merged build, keeps its markers in `refs/gsd/*`, and refuses an unmerged leftover `<branch>-pr`; it also now stops with exit 1 on a detached HEAD, on a `-pr` checked out in another worktree, on a failed merge lookup and on a failed pick, says "No commits ahead of the last published tip" when nothing is left to filter, and quotes the branch in the printed push line (refusals: `docs/how-to/publish-prs-without-planning-artifacts.md`). (#5469)
