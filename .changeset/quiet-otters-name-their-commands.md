---
type: Changed
pr: 8080
---
**The MCP command tool starts only declared commands** — `gsd_invoke_command` refuses a command that the command registry does not declare for MCP. Examples are the `capability`, `worktree`, `learnings` and `graphify` commands, and `run-with-timeout`. To run a refused command, run it with `gsd-tools` in a terminal. The `--project-dir` flag must stay in the project. File arguments must stay in the project or in the configured planning store. The MCP tools do not change a setting that GSD runs as a command, such as `workflow.test_command`. Set it with `gsd-tools config-set` in a terminal. `gsd_write_state` does not write a `config.json`, and a `config.json` larger than 1 MiB is not written. Change the other settings with `config-set`. (#7948)
