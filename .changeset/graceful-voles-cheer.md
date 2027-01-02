---
type: Fixed
pr: 8151
---
**The end of a CLI answer is no longer lost in a shared pipe** — `gsd-tools` answers stopped early when piped with `2>&1 |`. The exit code was 0. The CLI now writes the rest of each answer while the pipe takes data. After about one second with no progress, the command fails with an error. On Linux, this can occur for a reader below about 4 KB each second. A cut answer never ends with exit code 0. (#7888)
