---
type: Fixed
pr: 7423
---
**`execute-plan` passes the phase id and plan number separately** — `PHASE` held the combined token such as `07-01`, so `find-phase` and `roadmap.update-plan-progress` reported that the phase did not exist and `PLAN` was never set. (#7421)
