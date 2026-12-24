---
type: Fixed
pr: 7400
---
**`state record-metric` run again for the same phase and plan now updates its Performance Metrics row** — every repeat used to append another row, so a plan could be listed twice. The label is compared as phase and plan numbers (`Phase 01 P1` and `Phase 1 P01` are the same row), and when STATE.md already holds duplicates the last one is updated and none is removed. (#7321)
