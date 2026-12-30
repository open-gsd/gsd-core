---
type: Fixed
pr: 8004
---
**A hook command and the portable runner now select the same Node.js** — the two used different search rules. One environment could give two different programs. Both now try the install-time path first. Then they try the first `node` in an absolute `PATH` entry, the mise and volta shims, the Homebrew path and the system paths. An install or update writes the new command over the older one. (#7974)
