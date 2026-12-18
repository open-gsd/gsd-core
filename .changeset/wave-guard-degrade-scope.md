---
type: Fixed
pr: 7255
---
**The execute-phase wave guard now says a base-check degrade lasts for the remaining waves** — when the worktree base check degraded a wave to sequential mode, the guard's message and step text said it was "for this wave" and that later waves might re-enable worktree isolation, but the run actually stays sequential for every later wave; the message and the step now describe that, matching the between-wave step.
