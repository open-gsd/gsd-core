---
type: Fixed
pr: 0
---
**Earlier verify commands stay inside their list in the planner prompt** — `prior_verify_commands` gave tags as written. This applied to plan files and tracker tasks. A task name and a phase get full-width angle brackets, and a command gets them only in a closing tag, so redirects stay as written. (#7972)
