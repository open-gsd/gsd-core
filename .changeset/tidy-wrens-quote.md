---
type: Fixed
pr: 7999
---
**Earlier verify commands stay inside their list in the planner prompt** — `prior_verify_commands` gave tags as written. This applied to plan files and tracker tasks. The planner prompt now prints one line for each command, with the task name and the command as JSON strings. (#7972)
