---
type: Fixed
pr: 6955
---
**A repeat `/gsd-pr-branch` publish no longer replays rounds whose merge it can prove** — each publish replayed every commit after the target, so a second PR repeated the first; it now carries only the commits after the last merged build, keeps its markers in `refs/gsd/*`, and refuses an unmerged leftover `<branch>-pr`. (#5469)
