---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice (including `3` and `03`), inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. (#7265)
