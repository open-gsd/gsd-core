---
type: Fixed
pr: 0
---
**On Windows, the Pi, OpenCode and Kilo bridges start a hook only with a full program path** — when `node` or `bash` had no full path, the bridge started the bare name; a program name with no folder now comes from a drive-letter `PATH` entry, and when there is none the hook does not run and the bridge reports it one time. (#7966)
