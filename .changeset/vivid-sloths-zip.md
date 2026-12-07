---
type: Fixed
pr: 7091
---
**Code review lanes now use their configured effort** — `review-lane dispatch-step` passed the lane's name instead of the lane to the effort resolver, so `review.effort.<lane>` was ignored and the reviewer ran at its CLI's own default effort. The dispatch step now renders the same effort argument as `review-lane plan` and `invoke`.
