---
type: Fixed
pr: 0
---
**Uninstall and install no longer take a hook of yours for GSD's because it names a GSD script** — a command such as `sha256sum hooks/gsd-context-monitor.js` stays on uninstall and no longer stops install from registering GSD's own hook, and install and uninstall leave a call of a GSD script in another folder as written, also in a team's shared `settings.json`; calls of GSD scripts at a path with no file stay as written, and install says how many. A portable install rewrites all of GSD's own working calls to the portable form, and a reinstall or update without `--portable-hooks` keeps it portable and says so (Kimi and Antigravity too). Your own `gsd-*` file in `hooks/` and a plugin's `hooks/` folder are yours. A reinstall also restores the full coverage of a GSD guard hook you had narrowed, and uninstall removes the Qwen `SubagentStart` hook it used to leave (#7539, #7540).
