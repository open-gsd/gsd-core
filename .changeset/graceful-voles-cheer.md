---
type: Fixed
pr: 0
---
**The end of a CLI answer is no longer lost in a shared pipe** — `gsd-tools` answers stopped early when piped with `2>&1 |`. The exit code was 0. A slow reader now gets all of each answer. A reader that takes nothing for about one second gets an error and a failing exit code. It never gets a cut answer with exit code 0. (#7888)
