---
type: Fixed
pr: 8080
---
**`--pick` works through the MCP command tool** — a `gsd_invoke_command` call with `--pick` failed for a command whose plain output is not JSON. It now gives the field that the call names. (#7948)
