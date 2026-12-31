---
type: Fixed
pr: 8000
---
**On Windows, Pi, OpenCode and Kilo hooks need a full program path** — the bridge could start a bare name. A name with no folder now comes from a drive-letter `PATH` entry. If there is none, the hook does not run, and the bridge reports it one time. The OpenCode status line uses the same rule, and is empty when there is no program. On all systems, OpenCode now reports a `.sh` hook that cannot start. (#7966)
