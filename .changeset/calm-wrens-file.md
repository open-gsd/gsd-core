---
type: Changed
pr: 6928
---

**Breaking: `/gsd:mempalace-capture` reads an argument as the phase** — Any argument other than `CONTEXT.md`, `PLAN.md`, `SUMMARY.md`, `--ws <name>` or a token that starts with `-` now names the phase to file, where the command took it as the artifact before. `/gsd:mempalace-recall` now takes a phase number as its argument, and both commands file or read only that phase's files. `/gsd:mempalace-recall` skips the recall when its phase resolves to no live phase directory. (#4030)
