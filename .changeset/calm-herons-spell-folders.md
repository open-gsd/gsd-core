---
type: Fixed
pr: 8080
---
**The MCP state tools accept a folder in another letter case** — `gsd_read_state` and `gsd_write_state` refused an absolute path in `.planning` that spelled the folder in another letter case on macOS or Windows, or with a short name on Windows. They now accept it. (#7948)
