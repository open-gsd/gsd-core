---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice, inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. `state` now counts a table row written as both `3` and `03` once, and `roadmap update-plan-progress`, `phase complete`, `phase add`, `phase add-batch` and `phase insert` write no phase table row inside a fenced example, and do not take another table for the phase table because an example was set aside. The checklist entry, its tick, the plan count and new plan rows are written outside examples too. (#7265)
