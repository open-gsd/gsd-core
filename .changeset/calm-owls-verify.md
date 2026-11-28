---
type: Changed
pr: 0
---
**The remaining git-running verbs take the resolved project context and run git in the worktree you are in** — `verify summary`, `verify plan-structure --replay`, `verify commits`, `stamp-codebase-map`, `validate health`, `init new-project`, `init ingest-docs`, `init onboard`, `phases clear` and `graphify status` now read their git root and `.planning` root from the same resolved context as every other verb instead of re-deriving a directory string, so run from a linked worktree they stamp, replay and compare against that worktree's HEAD (previously the checkout the dispatcher remapped to), and a caller that passes a plain path instead of a context fails with an error naming the verb. (#6879)
