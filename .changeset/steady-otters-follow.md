---
type: Changed
pr: 5265
---

**Phase-scoped hooks, their `ref.command` handlers and the `execute-phase` and `verify-work` mode probes now follow `--ws`** — Every phase-scoped `render-hooks` call site, the `verify:post` call in `verify-work.md` included, now also passes `--ws` when the command arguments name a workstream; no phase-scoped call passed `--ws` before, and hook activation and the mode probes of `execute-phase` and `verify-work` now follow that workstream. A `ref.command` handler receives the same `--ws`. (#4030)
