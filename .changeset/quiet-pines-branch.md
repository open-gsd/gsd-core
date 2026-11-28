---
type: Changed
pr: 6891
---
**Worktree and base-branch verbs take the resolved project context and run git in the worktree you are in** — `worktree create`, `cleanup-wave`, `reap-orphans`, `record-agent`, `worker-record|status|complete`, `base-check`, `set-base-ref`, `git base-branch` and `check verify-codebase-drift` now read their git root from the same resolved context as every other verb instead of re-deriving a directory string, so started from a subdirectory of a project they act on the project's worktree root and `.planning` files (previously the subdirectory itself), and a caller that passes a plain path instead of a context fails with an error naming the verb. (#6878)
