---
type: Changed
pr: 6928
---

**Hooks rendered with `--phase`, their `ref.command` handlers and the `execute-phase` and `verify-work` mode probes now follow `--ws`** — Several `render-hooks` shell blocks named `--ws=${GSD_WS##* }` without setting `GSD_WS`, and the `execute-phase` `MVP_MODE` probe named no `--ws`. Each block now sets `GSD_WS` from the command arguments, so a named workstream reaches hook activation and the mode probes. A `ref.command` handler receives the same `--ws`. (#4030)
