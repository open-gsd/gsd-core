---
type: Fixed
pr: 0
---
**Earlier verify commands stay inside their list in the planner prompt** — a closing tag in a command or a tag in a task name, from a plan file or a tracker task, stayed as written in `prior_verify_commands`. A task name now gets full-width angle brackets, and a command gets them only in a closing tag, so redirects stay as written. (#7972)
