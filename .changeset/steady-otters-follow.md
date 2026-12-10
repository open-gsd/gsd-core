---
type: Changed
pr: 6928
---

**Hooks rendered with `--phase`, their `ref.command` handlers and the `execute-phase` and `verify-work` mode probes now follow `--ws`** — A workstream named with `--ws` did not reach these hook renders or mode probes, so they could follow another workstream. Their shell blocks now take it from the command arguments. A `ref.command` handler receives the same `--ws`. (#4030)
