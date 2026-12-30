---
type: Fixed
pr: 0
---
**Earlier verify commands stay inside their list in the planner prompt** — `prior_verify_commands` gave tags as written. This applied to plan files and tracker tasks. The planner prompt now prints one line for each command, with the command as a JSON string. A task name and a phase have no angle brackets. (#7972)
