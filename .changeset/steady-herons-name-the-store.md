---
type: Changed
pr: 0
---
**The MCP server uses a planning store outside the project only when its configuration names that folder.** Is `.planning` in your project a link to a folder outside the project? Then set `GSD_MCP_PLANNING_STORE` in the `env` of the MCP server entry. The value is the full path of that folder. Start the server again. Until then, `gsd_read_state`, `gsd_write_state` and `gsd_invoke_command` return a tool error that names the variable. A `.planning` folder in the project, a link to a folder in the project and the `gsd-tools` command line work as before. In a project folder that is reached through a link and has no `.planning` folder, the state tools now say that the file is missing. (#7949)
