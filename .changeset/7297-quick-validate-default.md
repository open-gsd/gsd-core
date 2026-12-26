---
type: Added
pr: 7675
---
**Quick tasks can be validated by default** — `workflow.quick_validate: true` in `.planning/config.json` runs every new `/gsd-quick` task and every new `/gsd-quick-batch` run as if `--validate` had been given. `--skip-validate` leaves that out for one run. The key is off by default and does not act on a resume. (#7297)
