---
type: Fixed
pr: 7395
---
**`state prune` now archives the Performance Metrics rows that `state record-metric` writes** — only rows starting with a bare phase number were matched, so `Phase N PNN` rows stayed in STATE.md whatever `--keep-recent` said. They now follow the same cutoff by the number the phase starts with, so `Phase 06-02 P01` counts as phase 6. Rows of any other shape stay. (#7325)
