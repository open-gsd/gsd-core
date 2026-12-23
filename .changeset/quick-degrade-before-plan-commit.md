---
type: Fixed
pr: 0
---
**`/gsd-quick` no longer commits the plan when it is about to run sequentially** — with a diverged worktree fork base, or a branch level with `origin/HEAD` where the plan commit itself caused the degrade, the run left a plan-only commit (and ran your pre-commit hooks). A run with nothing to commit keeps its worktree. (#6687)
