---
type: Fixed
pr: 0
---
**A very long path no longer blocks OpenCode or Kilo** — before a read, the plugins searched the path for the GSD folder again at each character. The search now takes linear time. (#7966)
