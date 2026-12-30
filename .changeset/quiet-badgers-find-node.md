---
type: Fixed
pr: 0
---
**On Windows, Pi, OpenCode and Kilo hooks need a full program path** — the bridge could start a bare name. A name with no folder now comes from a drive-letter `PATH` entry. If there is none, the hook does not run, and the bridge reports it one time. (#7966)
