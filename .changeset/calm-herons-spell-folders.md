---
type: Fixed
pr: 8080
---
**The MCP state tools accept a folder in another letter case** — `gsd_read_state` and `gsd_write_state` refused an absolute path in `.planning` when it spelled the folder in another way. Examples are another letter case on macOS or Windows, and a short name on Windows. The two tools now accept such a path. (#7948)
