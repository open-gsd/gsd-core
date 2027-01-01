---
type: Fixed
pr: 7900
---
**The CLI documentation no longer describes flags that `gsd-tools` refuses** — `docs/CLI-TOOLS.md` and its translations offered `commit --respect-staged`, and `docs/CONFIGURATION.md` offered `resolve-execution --json`; both ended in an "unknown flag" error. The settings workflow no longer shows an optional flag in square brackets inside a command, where the shell would pass the brackets on. (#7854)
