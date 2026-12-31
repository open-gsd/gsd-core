---
type: Fixed
pr: 0
---
**`quick` and `quick-batch` commit their records from a sub-repo folder** — In a `planning.sub_repos` folder, the last commit was refused, and the plan, the summary and `STATE.md` stayed uncommitted. `query commit --run <id>` now commits in the project folder. With no git in the project folder, it reports that and the records stay uncommitted. (#7888)
