---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice (including `3` and `03`), inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. `roadmap update-plan-progress`, `phase add`, `phase insert`, `phase complete` and `phase remove` no longer edit a table in a fenced example, and `phase remove` leaves fenced checklist entries and plan references as written. (#7265)
