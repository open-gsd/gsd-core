---
type: Security
pr: 7050
---
**`gsd_read_state` and `gsd_write_state` are confined to `.planning/`** — an MCP caller could read or overwrite any file the server process could reach by passing an absolute path, `..` segments or a symlink; the tools now reject any path resolving outside `<cwd>/.planning` (relative paths resolve against the server cwd), and `createStateIO({ io: 'filesystem' })` requires a `root`.
