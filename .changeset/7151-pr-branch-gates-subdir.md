---
type: Fixed
pr: 0
---
**`/gsd-pr-branch` now verifies and resolves planning files of a project below the git root** — verify matched only `.planning/` at the top of the repository, so planning files left on such a project's PR branch were reported as clean, and a `.planning/config.json` conflict stopped the run.
