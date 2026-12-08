---
type: Fixed
pr: 7087
---
**The roadmapper's starting-number rule now defers to the numbering mode in its spawn prompt** — the agent definition said a new milestone starts at Phase 1 while `/gsd-new-milestone` told it to continue from the previous milestone's last phase, so the result depended on which instruction the model weighed more. A new project still starts at Phase 1, a new milestone continues numbering unless `--reset-phase-numbers` is given. (#6709)
