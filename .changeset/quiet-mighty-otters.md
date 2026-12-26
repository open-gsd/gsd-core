---
type: Fixed
pr: 0
---
**Uninstall and install no longer take a hook of yours for GSD's because it names a GSD script** — a command such as `sha256sum hooks/gsd-context-monitor.js` stays on uninstall and no longer stops install from registering GSD's own hook, and uninstall keeps a call of a GSD script that exists in another folder. A reinstall also restores the full coverage of a GSD guard hook you had narrowed, and uninstall removes the Qwen `SubagentStart` hook it used to leave (#7539, #7540).
