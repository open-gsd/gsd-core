---
type: Fixed
pr: 7260
---
**execute-phase, execute-plan, quick and quick-batch now ask before dispatching a sequential executor onto a protected branch** — with `git.branching_strategy: "none"` on the default or a protected branch, the sequential executor refused every commit and the run ended after a wasted executor dispatch; the orchestrator now runs the executor's own protected-branch check first and asks once to allow commits on that branch (`git.allow_default_branch_commits`), create a branch, or stop.
