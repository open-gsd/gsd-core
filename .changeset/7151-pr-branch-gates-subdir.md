---
type: Fixed
pr: 7398
---
**`/gsd-pr-branch` now works for a project below the git root** — verify reported planning files left on such a project's PR branch as clean. A `.planning/config.json` conflict stopped the run, and a commit of only that file was not excluded.
