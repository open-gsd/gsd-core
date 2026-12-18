---
type: Changed
pr: 6928
---

**Hooks rendered with `--phase`, their `ref.command` handlers and the `execute-phase` and `verify-work` mode probes now follow `--ws`** — A workstream named with `--ws` did not reach these hook renders, handlers or mode probes, so they could follow another workstream. (#4030)
