---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice (including `3` and `03`), inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. The commands that read or edit `ROADMAP.md`, including `init`, `stats`, `roadmap update-plan-progress` and `phase add`, `insert`, `complete` and `remove`, now pass over a closed fenced example: they take no phase, tick or table from it and write nothing into it. A fence that is never closed, or that opens inside an HTML comment, hides nothing. Fields in a code block inside a phase's own section are still read. (#7265)
