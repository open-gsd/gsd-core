---
type: Fixed
pr: 0
---
**The end of a CLI answer is no longer lost in a shared pipe** — with standard output and standard error on one pipe (`2>&1 |`), an answer of `gsd-tools` stopped before its end, and the exit code was 0. The CLI now writes all bytes of each answer. (#7888)
