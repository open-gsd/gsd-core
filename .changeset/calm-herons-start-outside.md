---
type: Security
pr: 0
---
**GSD starts npm outside your project for the packages that it chooses** — npm reads the npm configuration of the folder that it starts in. The update step, the version check, capability sources and the DevTools driver of the UI auditor now start npm in a new temporary folder. A global install for OpenCode, Antigravity or Augment Code writes an MCP entry that starts the installed server with `node`. It also replaces the entry of an earlier install. A `--local` install keeps the `npx` entry. The installed server lists no command resources and no prompts. (#7875)
