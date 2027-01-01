---
type: Added
pr: 7675
---
**Quick tasks can be validated by default** — set `workflow.quick_validate: true` in `.planning/config.json`. Every new `/gsd-quick` task and every new `/gsd-quick-batch` run then behaves as if `--validate` had been given. `--skip-validate` before the task text leaves that out for one run. The key is off by default and does not act on a resume. (#7297)
