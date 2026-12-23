---
type: Fixed
pr: 7374
---
**Inserting a phase into a workstream now hands off to that workstream** — the printed plan-phase command and the "Next recommended run" in STATE.md omitted `--ws <name>`, so both pointed at the active workstream. (#6964)
