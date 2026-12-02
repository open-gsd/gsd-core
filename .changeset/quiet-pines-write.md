---
type: Changed
pr: 6929
---
**The workstream, config, quick-batch, audit and learnings write verbs take the resolved project context** — the `config-*` verbs and `migrate-config`, the `workstream` verbs, `audit-open` (including `audit-open acknowledge`), the writing `quick-batch` verbs and `learnings copy` now read the project root they resolve `.planning/` from out of the same resolved context as every other verb instead of re-deriving a directory string, so a caller that passes a plain path instead of a context fails with an error naming the verb; CLI behavior is unchanged. (#6897)
