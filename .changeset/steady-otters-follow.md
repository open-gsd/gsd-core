---
type: Changed
pr: 6928
---

**Hooks rendered with `--phase`, their `ref.command` handlers and the `execute-phase` and `verify-work` mode probes now follow `--ws`** — Every `render-hooks` call site that passes `--phase`, the `verify:post` call in `verify-work.md` included, now also passes `--ws` when the command arguments name a workstream; none of these calls passed `--ws` before, and hook activation and the mode probes of `execute-phase` and `verify-work` now follow that workstream. A `ref.command` handler receives the same `--ws`. (#4030)
