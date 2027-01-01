---
type: Fixed
pr: 8164
---
**The code review dispatch step now passes the configured reviewer effort** — dispatching reviewer lanes dropped the effort set in `review.effort.claude` or `review.effort.codex`. The dispatched reviewer ran at the host default effort instead. It now runs at the configured effort, like the other review routes. (#6989)
