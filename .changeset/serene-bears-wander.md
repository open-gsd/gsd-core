---
type: Changed
pr: 0
---
**Five commands moved to a second launcher, `gsd_exec`, and `gsd_run` is now a plain command** — `gsd_run` and `gsd-tools` refuse `run-with-timeout`, `check predicate`, `check prohibition-enforcement`, `capability install` and `capability update`, so a script must now call `gsd_exec <command>` for each of them. Claude Code allows `gsd_run` without a prompt and asks before `gsd_exec`; other runtimes call both launchers by their full path, so run the installer again after you move an install. (#7875)
