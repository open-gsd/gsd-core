---
type: Fixed
pr: 7284
---
**Capability guidance addressed to the executor now reaches it** — an `into: executor` contribution at `execute:wave:pre` never entered any executor prompt, and the bundled `external-job` guidance now arrives before the wave runs with a `gsd_run external-job submit` command that works in an installed project (#7282). Its default resume command is now the form the project runtime registers, not always `/gsd:execute-phase`.
