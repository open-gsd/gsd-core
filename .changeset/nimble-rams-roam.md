---
type: Fixed
pr: 7488
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice, inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. `state` now counts a table row written as both `3` and `03` once, and `roadmap update-plan-progress`, `phase complete`, `phase add`, `phase add-batch` and `phase insert` write no phase table row inside a fenced example, and where an example shows a phase table's columns they write only a phase table outside it. `phase add`, `phase add-batch` and `phase insert` put their checklist entry outside examples, and `roadmap update-plan-progress` ticks the entry and writes the plan count and plan rows outside them. A code block that opens on a list line is not treated as an example. (#7265)
