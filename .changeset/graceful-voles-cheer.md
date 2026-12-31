---
type: Fixed
pr: 0
---
**The end of a CLI answer is no longer lost in a shared pipe** — `gsd-tools` answers stopped early when piped with `2>&1 |`. The exit code was 0. The CLI now writes all bytes of each answer. (#7888)
