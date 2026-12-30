#!/usr/bin/env node
'use strict';
/**
 * gsd-mcp-server — the companion MCP server (ADR-1239 Phase C-2 / #1681).
 *
 * A global install writes this file into the configuration folder of the host, and the MCP entry that GSD writes
 * starts it with node (#7875). The package bin `gsd-mcp-server` (bin/gsd-mcp-server.js) requires it.
 *
 * A stdio JSON-RPC 2.0 server exposing GSD interface points 1 (command) + 5
 * (state IO) so any MCP-consuming host (Claude/Codex/OpenCode/VS Code/Gemini/
 * Cursor/Cline/Hermes) can drive GSD with no bespoke plugin. Delegates to the
 * tested server module (lib/mcp-server.cjs runServer). Reads line-delimited
 * JSON-RPC from stdin, writes one response + newline per request, exits cleanly
 * when stdin closes.
 *
 * The protocol logic (handleMessage) + the injectable-stream loop (runServer)
 * are unit-tested in tests/gsd-mcp-server.test.cjs; the process lifecycle
 * (spawn → JSON-RPC → clean exit) in tests/gsd-mcp-server-bin.test.cjs.
 */
const { runServer } = require('./lib/mcp-server.cjs');

runServer({
  input: process.stdin,
  output: process.stdout,
  // --no-prompts: do not advertise the prompt catalog (hosts that turn MCP prompts into slash commands
  // would list every GSD command twice).
  ctx: { cwd: process.cwd(), prompts: !process.argv.includes('--no-prompts') },
}).catch((err) => {
  process.stderr.write(String((err && err.message) || err) + '\n');
  process.exit(1);
});
