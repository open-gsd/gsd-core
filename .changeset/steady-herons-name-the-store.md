---
type: Changed
pr: 7984
---
**The MCP server uses an outside planning store only when configured** — is `.planning` a link to a folder outside the project? Then set `GSD_MCP_PLANNING_STORE` in the `env` of the MCP server entry. OpenCode and Kilo name that key `environment`. The value is the full path of that folder. Start the server again. Until then, `gsd_read_state`, `gsd_write_state` and `gsd_invoke_command` return a tool error that names the variable. A `.planning` folder in the project, a link to a folder in the project and the `gsd-tools` command line work as before. In a project folder that is reached through a link and has no `.planning` folder, the state tools now say that the file is missing. Read and write errors of the state tools show the path from `.planning`, not the absolute path. If git does not answer and the server finds no project folder, `gsd_invoke_command` returns a tool error. (#7949).
