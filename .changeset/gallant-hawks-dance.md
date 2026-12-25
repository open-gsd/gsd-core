---
type: Fixed
pr: 6950
---
**`state planned-phase` turns a bare `Status: Ready` into `Ready to execute`, or `In progress` when work on the phase has begun** — it left the bare `Ready` as written, with or without `--plans`. (#5320)
