---
type: Fixed
pr: 0
---
**`roadmap analyze` no longer counts fenced examples or repeated table rows as phases** — a fenced `### Phase N` or `- [ ] **Phase N**` example, or a phase table row listed twice, inflated or hid phases in the phase list, the totals, `next_phase` and `roadmap_record`. `state` now counts a table row written as both `3` and `03` once, and `roadmap update-plan-progress` and `phase complete` pass over a fenced example of the phase table and write the real one, or nothing when the only phase table is an example. Both also write a `Phase`/`Status` table with no `Plans` column that sits below another table with a `Status` column. (#7265)
