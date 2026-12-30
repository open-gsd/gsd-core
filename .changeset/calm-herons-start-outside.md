---
type: Security
pr: 7986
---
**GSD starts npm outside your project for the packages that it chooses** — npm reads the npm configuration of the folder that it starts in. The update step, the version check and capability sources now start npm in a new temporary folder. The DevTools driver of the UI auditor starts `npx` in a new folder below `~/.cache/gsd`. Its block now runs in `bash`, so a `zsh` shell can start it. A global install for OpenCode, Antigravity or Augment Code writes an MCP entry that starts the installed server with `node`. It also replaces the entry of an earlier install. A `--local` install keeps the `npx` entry. The installed server lists the same commands as the package server. An entry whose `node` has the version in its name is also replaced. (#7875)
