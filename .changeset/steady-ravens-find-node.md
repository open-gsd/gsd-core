---
type: Fixed
pr: 0
---
**A hook command and the portable runner now select the same Node.js** — the two used different search rules, so one environment could give two different programs. Both now try the install-time path, then the first `node` in an absolute `PATH` entry, then the mise and volta shims, the Homebrew path and the system paths. An install or update writes the new command over the older one. (#7974)
