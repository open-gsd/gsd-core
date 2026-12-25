---
type: Fixed
pr: 0
---
**Uninstall and install no longer take a hook of yours for GSD's because it names a GSD script** — a command such as `sha256sum hooks/gsd-context-monitor.js` was deleted by uninstall, and one that mentioned a script stopped install from registering GSD's own hook. A reinstall now restores the full coverage of every GSD guard hook: a narrowed matcher on the prompt, read-before-edit, worktree path or agent isolation guard is widened back, and a guard is also registered beside an entry that would leave it off or partly off (the write guard and read injection scanner included), a `statusline.js` hook of your own project is left alone, and a config path with `$` or a backtick no longer multiplies hooks on reinstall (#7539, #7540).
