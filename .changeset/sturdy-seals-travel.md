---
type: Fixed
pr: 7423
---
**`execute-plan` records the real plan file in the session record** — `--stopped-at` rebuilt `${PHASE}-${PLAN}-PLAN.md`, so a plan file whose name carries a slug or a lettered phase id was recorded under a name that does not exist. It now passes the plan file's own basename. (#7421)
