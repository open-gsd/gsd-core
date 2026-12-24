---
type: Changed
pr: 6928
---

**Breaking: `/gsd:mempalace-capture` reads an argument as the phase** — Any argument other than `CONTEXT.md`, `PLAN.md`, `SUMMARY.md` or `--ws <name>` now names the phase to file, where the command took it as the artifact before. (#4030)
