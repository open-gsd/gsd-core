---
type: Fixed
pr: 7653
---
**Workflows accept `--ws=<name>` as well as `--ws <name>`** — the shared `GSD_WS` parse now reads both spellings, so a command started with `--ws=<name>` runs against the named workstream instead of silently falling back to the active one. `review.md` accepts both forms and the `workstream-flag` reference documents them. (#7527)
