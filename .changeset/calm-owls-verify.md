---
type: Changed
pr: 6894
---
**The remaining git-running verbs take the resolved project context and run git in the worktree you are in** — `verify summary`, `verify plan-structure --replay`, `verify commits`, `stamp-codebase-map`, `validate health`, `init new-project`, `init ingest-docs`, `init onboard`, `phases clear` and `graphify status` now read their roots from the same resolved context as every other verb instead of re-deriving a directory string: `verify summary`, `verify plan-structure --replay`, `verify commits` and `stamp-codebase-map` check, replay and stamp against the HEAD of the worktree they run in (previously the checkout the dispatcher remapped to), while the `init`, `phases clear`, `validate health` and `graphify status` verbs keep reading the project root and now name it from the context. A caller that passes a plain path instead of a context fails with an error naming the verb. (#6879)
