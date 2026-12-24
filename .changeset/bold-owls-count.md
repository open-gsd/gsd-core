---
type: Fixed
pr: 7368
---
**`state planned-phase` and `state begin-phase` now refuse a negative `--plans` count** — both used to exit 0 and write it into `STATE.md` as the phase's plan total. (#7116)
