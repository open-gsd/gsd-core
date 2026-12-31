#!/usr/bin/env node
'use strict';
/**
 * gsd-mcp-server — the companion MCP server (ADR-1239 Phase C-2 / #1681).
 *
 * A global install writes this file into the configuration folder of the host, and the MCP entry that GSD writes
 * starts it with node (#7875). The package bin `gsd-mcp-server` (bin/gsd-mcp-server.js) requires it.
 *
 * A stdio JSON-RPC 2.0 server exposing GSD interface points 1 (command) and 5 (state IO) to any MCP host. It
 * delegates to lib/mcp-server.cjs runServer: line-delimited JSON-RPC on stdin, one response per request, a clean
 * exit when stdin closes. Tests: tests/gsd-mcp-server.test.cjs and tests/gsd-mcp-server-bin.test.cjs.
 */
const { runServer } = require('./lib/mcp-server.cjs');
const { runMain } = require('./lib/cli-exit.cjs');

runMain(() => runServer({
  input: process.stdin,
  output: process.stdout,
  // --no-prompts: do not advertise the prompt catalog (hosts that turn MCP prompts into slash commands
  // would list every GSD command twice).
  // GSD_MCP_PLANNING_STORE: the full path of a planning store outside the project, from the server
  // configuration only (#7949).
  ctx: {
    cwd: process.cwd(),
    prompts: !process.argv.includes('--no-prompts'),
    planningStore: process.env.GSD_MCP_PLANNING_STORE,
  },
}));
