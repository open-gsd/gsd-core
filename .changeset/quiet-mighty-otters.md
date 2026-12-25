---
type: Fixed
pr: 0
---
**Uninstall and install no longer take a hook of yours for GSD's because it names a GSD script** — a command such as `sha256sum hooks/gsd-context-monitor.js` was deleted by uninstall, and one that mentioned a script stopped install from registering GSD's own hook. A guard is now also registered beside an entry that would leave it off or partly off, a `statusline.js` hook of your own project is left alone, and a config path with `$` or a backtick no longer multiplies hooks on reinstall (#7539, #7540).
