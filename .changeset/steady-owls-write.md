---
type: Changed
pr: 6901
---
**The state, phase and milestone write verbs take the resolved project context** — the `state` verbs, the `phase` verbs (`add`, `add-batch`, `insert`, `remove`, `complete`, `next-decimal`, `list-plans`, `uat-passed`, `mvp-mode`, `tdd-applicable`), `requirements mark-complete|ready-ids|revert-phase`, `milestone complete` and `milestone quick-archive` now read the root they write under from the same resolved context as every other verb instead of re-deriving a directory string, so a caller that passes a plain path instead of a context fails with an error naming the verb; CLI behavior is unchanged. (#6896)
