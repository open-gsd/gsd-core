---
type: Fixed
pr: 7774
---
**`/gsd-workstreams` no longer fails with "Missing value for --cwd"** — its commands passed a folder that nothing had set. Predicate gates before `/gsd-verify-work` and after `/gsd-execute-phase` now get the phase's requirement IDs like the other loop points, the planner no longer calls `learnings.query` with a flag the command refuses, and `/gsd-quick-batch` names the root folder that creating a worktree requires.
