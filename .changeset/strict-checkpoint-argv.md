---
type: Changed
pr: 6948
---
**`check tdd.review-checkpoint` now rejects a flag-like phase, an unknown flag, an extra argument and `--record=...`** — these calls ran as a review that sealed nothing and exited 0. Now they fail with a usage error. The usage message for a missing phase now ends in `[--record]`. (#5354)
