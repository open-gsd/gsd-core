---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice (including `3` and `03`), inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. The commands that read or edit `ROADMAP.md`, including `init`, `stats`, `roadmap update-plan-progress` and `phase add`, `insert`, `complete` and `remove`, now pass over a fenced example: they take no phase, tick or table from it and write nothing into it. A fence line that does not make a clear block hides nothing. Fields in a code block inside a phase's own section are still read, never written. `phase remove` no longer deletes the following phase's section or the Progress table when a fence opens on a list line above it. (#7265)
