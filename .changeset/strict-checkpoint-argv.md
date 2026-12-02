---
type: Changed
pr: 5457
---
**`check tdd.review-checkpoint` now rejects a flag-like phase, an unknown flag and `--record=...`** — these calls ran as a review that sealed nothing and exited 0. Now they fail with a usage error. A call with no phase fails the same way and names the missing phase in its message. (#5354)
