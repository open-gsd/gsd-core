---
type: Changed
pr: 6988
---
**The workstream pointer store, workstream inventory and workstream migration functions take the resolved project context** — the 22 functions behind `workstream`, `init`, the active-workstream pointer and the statusline (`workstream.cts`, `active-workstream-store.cts`, `workstream-inventory.cts`) now take a `ProjectContext` instead of a hand-resolved string root, as the sixth step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6935)
