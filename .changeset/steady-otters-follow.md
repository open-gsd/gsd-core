---
type: Changed
pr: 6928
---

**The `execute-phase` and `verify-work` MVP mode probes now follow `--ws`** — A workstream named with `--ws` did not reach these probes, so they could read another workstream. (#4030)
