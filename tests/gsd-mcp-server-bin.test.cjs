'use strict';
/**
 * Process-lifecycle test for the gsd-mcp-server bin entry (ADR-1239 Phase C-2,
 * #1681 slice 3b / AC4). Spawns the shim, feeds line-delimited JSON-RPC over
 * stdin, asserts stdout responses + clean exit on stdin EOF. Synchronous +
 * bounded (the server exits when stdin closes — no orphan process).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PROTOCOL_VERSION } = require('../gsd-core/bin/lib/mcp-server.cjs');
const { runNode, assertSeamExit } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const SHIM = path.join(__dirname, '..', 'bin', 'gsd-mcp-server.js');

function run(stdin) {
  return runNode([SHIM], {
    input: stdin,
    env: { ...process.env, GSD_TEST_MODE: '1' },
  });
}

test('gsd-mcp-server bin: initialize handshake + tools/list over stdio, then clean exit', () => {
  const stdin = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  ].join('\n') + '\n';
  const res = run(stdin);
  assertSeamExit(assert, res, 0, 'clean exit');
  const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 2, 'one response per request');
  assert.strictEqual(lines[0].id, 1);
  assert.strictEqual(lines[0].result.protocolVersion, PROTOCOL_VERSION, 'initialize returns the protocol version');
  assert.ok(Array.isArray(lines[1].result.tools) && lines[1].result.tools.length === 3, 'tools/list advertises the 3 tools');
});

test('gsd-mcp-server bin: a malformed line surfaces a JSON-RPC parse error; the server keeps running', () => {
  const stdin = [
    'this is not json',
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize' }),
  ].join('\n') + '\n';
  const res = run(stdin);
  assertSeamExit(assert, res, 0, 'server survives the bad line');
  const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(lines[0].error.code, -32700, 'bad line → JSON-RPC parse error');
  assert.strictEqual(lines[1].result.protocolVersion, PROTOCOL_VERSION, 'subsequent valid request still handled');
});

test('gsd-mcp-server bin: empty/whitespace-only stdin → clean exit, no output', () => {
  const res = run('\n  \n');
  assertSeamExit(assert, res, 0);
  assert.strictEqual(res.stdout.trim(), '', 'no requests → no responses');
});

test('gsd-mcp-server bin: GSD_MCP_PLANNING_STORE in the server environment names the linked planning store (#7949)', (t) => {
  const base = createTempDir('mcp-bin-7949-');
  t.after(() => cleanup(base));
  const project = path.join(base, 'project');
  const store = path.join(base, 'store');
  fs.mkdirSync(project);
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(store, 'STATE.md'), '# Stored\n');
  fs.symlinkSync(store, path.join(project, '.planning'), 'junction');

  const readState = (extraEnv) => {
    const env = { ...process.env, GSD_TEST_MODE: '1' };
    delete env.GSD_MCP_PLANNING_STORE;
    const res = runNode([SHIM], {
      cwd: project,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gsd_read_state', arguments: { path: '.planning/STATE.md' } } }) + '\n',
      env: { ...env, ...extraEnv },
    });
    assertSeamExit(assert, res, 0, 'clean exit');
    return JSON.parse(res.stdout.trim()).result;
  };

  const configured = readState({ GSD_MCP_PLANNING_STORE: store });
  assert.strictEqual(configured.isError, undefined, configured.content[0].text);
  assert.strictEqual(configured.content[0].text, '# Stored\n');

  const unconfigured = readState({});
  assert.strictEqual(unconfigured.isError, true);
  assert.match(unconfigured.content[0].text, /GSD_MCP_PLANNING_STORE/);
});
