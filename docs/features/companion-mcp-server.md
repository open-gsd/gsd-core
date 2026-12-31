---
id: 151
title: Companion MCP Server
group: v1.7.0 Features
---

**Command:** `gsd-mcp-server`

**Purpose:** A companion MCP server exposing GSD over stdio JSON-RPC 2.0, covering interface points 1 and 5 (#1681).

**Behavior:** OpenCode installs auto-register it as `mcp.gsd` (#1682). A global install for OpenCode, Antigravity or Augment Code writes an entry that starts the installed file with `node`. A `--local` install writes an `npx` entry (#7875). OpenCode also gained the `opencode-subset` hook dialect and `session.idle` handling (#1682). It now runs GSD's lifecycle safety hooks: the prompt-injection guard, the read-before-edit guard and the injection scanner (#1923). The `gsd_invoke_command` tool starts only the commands that the command registry declares for MCP (#7948). It refuses `--cwd`. It keeps `--project-dir` and file arguments in the project. See [the how-to](how-to/connect-gsd-mcp-server.md#the-commands-that-gsd_invoke_command-starts).
