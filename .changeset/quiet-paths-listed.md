---
type: Fixed
pr: 7405
---
**The branch-protection guide now lists every path CI treats as code** — `src/`, `skills/` and `eslint-rules/` were missing, so contributors mispredicted which PRs run tests; CI YAML is now described as its own class. (#6981)
