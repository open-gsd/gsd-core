---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice, inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. `state` now counts a table row written as both `3` and `03` once, and `roadmap update-plan-progress` and `phase complete` write nothing inside a fenced example, so the real phase table is the one written. In a `## Progress` section, both also write a `Phase`/`Status` table with no `Plans` column that sits below another table with a `Status` column. (#7265)
