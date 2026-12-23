---
type: Fixed
pr: 0
---
**`/gsd-quick` no longer commits the plan when it is about to run sequentially** — with a diverged worktree fork base, the run left a plan-only commit (and ran your pre-commit hooks) before degrading to sequential. (#6687)
