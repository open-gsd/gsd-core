---
type: Fixed
pr: 8080
---
**A new workstream config no longer hides the commands of the root config** — a workstream did not run `workflow.code_review_command` or `workflow.plan_bounce_script` from the root `config.json`. `config-new-project`, `config-ensure-section` and `config-set-model-profile` wrote `null` for them. The new file of a workstream now holds no command setting as `null`. It also leaves out a command of your global defaults that the root file sets, also as `null`. A `null` that you give in the choices is still written. (#7948)
