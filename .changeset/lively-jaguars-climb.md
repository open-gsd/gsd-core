---
type: Fixed
pr: 6955
---
**A repeat `/gsd-pr-branch` publish no longer replays merged rounds** — a second publish repeated every commit of the first and could halt on a conflict; it now carries only the commits since the last merged `-pr` branch, refuses an unmerged leftover `<branch>-pr` by name, creates the `-pr` branch with no upstream (#2498), and keeps its markers in `refs/gsd/*`; a project in a repository subdirectory classifies its paths from its own root, not from the repository top; each new refusal is listed in docs/how-to/publish-prs-without-planning-artifacts.md. (#5469)
