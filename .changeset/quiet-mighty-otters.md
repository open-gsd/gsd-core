---
type: Fixed
pr: 0
---
**Uninstall and install no longer take a hook of yours for GSD's because it names a GSD script** — a command such as `sha256sum hooks/gsd-context-monitor.js` was deleted by uninstall, and one that mentioned a script stopped install from registering GSD's own hook (#7539, #7540).
