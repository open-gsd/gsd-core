'use strict';
/**
 * Tests for the companion MCP server (ADR-1239 Phase C-2, #1681 slice 3a).
 * Pins: initialize handshake, tools/list, tools/call dispatch to the hub +
 * stateIO seam, method-not-found, notification = no response, parse error in
 * runServer, and a full injectable-stream round-trip.
 */

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const fc = require('./helpers/fast-check-setup.cjs');
const {
  handleMessage,
  runServer,
  PROTOCOL_VERSION,
  SERVER_NAME,
} = require('../gsd-core/bin/lib/mcp-server.cjs');
const { createTempDir, createCanonicalTempDir, cleanup, runGsdTools, sandboxHome, scrubConfigLocationEnv } = require('./helpers.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

test('initialize: returns protocolVersion + capabilities + serverInfo', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.strictEqual(res.jsonrpc, '2.0');
  assert.strictEqual(res.id, 1);
  assert.strictEqual(res.result.protocolVersion, PROTOCOL_VERSION);
  assert.ok(res.result.capabilities && res.result.capabilities.tools, 'must advertise tools capability');
  assert.strictEqual(res.result.serverInfo.name, SERVER_NAME);
});

test('tools/list: advertises the 3 interface-point tools', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = res.result.tools.map((t) => t.name);
  assert.deepStrictEqual(names.sort(), ['gsd_invoke_command', 'gsd_read_state', 'gsd_write_state']);
});

test('tools/list: gsd_invoke_command requires only family (#5325)', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const invoke = res.result.tools.find((tool) => tool.name === 'gsd_invoke_command');
  assert.deepEqual(invoke.inputSchema.required, ['family']);
  assert.equal(invoke.inputSchema.properties.family.type, 'string');
  assert.equal(invoke.inputSchema.properties.subcommand.type, 'string');
});

for (const subcommand of [undefined, '']) {
  test(`tools/call: config-path matches the CLI with ${subcommand === undefined ? 'omitted' : 'empty'} subcommand (#5325)`, (t) => {
    const dir = createCanonicalTempDir();
    t.after(() => cleanup(dir));
    t.after(scrubConfigLocationEnv());
    sandboxHome(t, dir);
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });

    const cli = runGsdTools(['config-path', '--raw', '--json-errors'], dir);
    assert.equal(cli.success, true, cli.error);
    // The temp dir is already canonical via createCanonicalTempDir(); compare by real path
    // so the assertion stays spelling-independent regardless of how the CLI formats it.
    assert.equal(path.basename(cli.output), 'config.json');
    assert.equal(fs.realpathSync(path.dirname(cli.output)), fs.realpathSync(path.join(dir, '.planning')));

    const args = { family: 'config-path' };
    if (subcommand !== undefined) args.subcommand = subcommand;
    const res = handleMessage(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'gsd_invoke_command', arguments: args } },
      { cwd: dir },
    );
    assert.notEqual(res.result.isError, true, 'the family-only command must reach the CLI through MCP');
    const viaMcp = res.result.content[0].text.trim();
    assert.equal(path.basename(viaMcp), 'config.json');
    assert.equal(fs.realpathSync(path.dirname(viaMcp)), fs.realpathSync(path.dirname(cli.output)));
  });
}

test('tools/call: required family is validated before dispatch (#5325)', (t) => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '', stderr: '' }));
  for (const family of [undefined, '', null, false, 0, [], {}]) {
    const res = handleMessage({
      jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name: 'gsd_invoke_command', arguments: { family } },
    });
    assert.equal(res.result.isError, true);
  }
  assert.equal(spawn.mock.callCount(), 0, 'invalid family must never spawn a command');
});

test('tools/call: explicit null subcommand is a type error without dispatch (#5325)', (t) => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '', stderr: '' }));
  const res = handleMessage({
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: { name: 'gsd_invoke_command', arguments: { family: 'config-path', subcommand: null } },
  });
  assert.equal(res.result.isError, true);
  assert.equal(spawn.mock.callCount(), 0);
});

test('tools/call: spawn guard positive control intercepts a valid dispatch (#5325)', (t) => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '', stderr: '' }));
  const res = handleMessage({
    jsonrpc: '2.0', id: 14, method: 'tools/call',
    params: { name: 'gsd_invoke_command', arguments: { family: 'config-path' } },
  });
  assert.notEqual(res.result.isError, true);
  // The server also asks git for the project folder (#7949); only a start of the CLI is a dispatch.
  const dispatches = spawn.mock.calls.filter((call) => call.arguments[0] === process.execPath);
  assert.equal(dispatches.length, 1, 'the mock must observe a valid command dispatch');
});

test('tools/call: a supplied non-string subcommand never dispatches (#5325 property)', async (t) => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '', stderr: '' }));
  await fc.assert(fc.property(fc.jsonValue().filter((value) => typeof value !== 'string'), (subcommand) => {
    const res = handleMessage({
      jsonrpc: '2.0', id: 15, method: 'tools/call',
      params: { name: 'gsd_invoke_command', arguments: { family: 'config-path', subcommand } },
    });
    assert.equal(res.result.isError, true);
    assert.equal(spawn.mock.callCount(), 0, 'an optional field must not silently discard a wrong-typed value');
  }));
});

test('tools/call: explicit subcommand and positional args still reach the CLI (#5325)', (t) => {
  const dir = createTempDir();
  t.after(() => cleanup(dir));
  t.after(scrubConfigLocationEnv());
  sandboxHome(t, dir);
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { research: false } }));
  const res = handleMessage(
    { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'gsd_invoke_command', arguments: { family: 'query', subcommand: 'config-get', args: ['workflow.research'] } } },
    { cwd: dir },
  );
  assert.notEqual(res.result.isError, true);
  assert.equal(JSON.parse(res.result.content[0].text), false);
});

test('tools/call gsd_read_state + gsd_write_state: round-trip through the stateIO seam (point 5)', () => {
  const dir = createTempDir();
  try {
    // The state tools are confined to <cwd>/.planning/ (#6146): the path lives there.
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    const file = path.join(dir, '.planning', 'STATE.md');
    const writeRes = handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gsd_write_state', arguments: { path: file, content: '# State\n' } } }, { cwd: dir });
    assert.strictEqual(writeRes.result.isError, undefined, 'write must succeed');
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), '# State\n', 'write went through to fs');
    const readRes = handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gsd_read_state', arguments: { path: file } } }, { cwd: dir });
    assert.strictEqual(readRes.result.content[0].text, '# State\n', 'read returns the written content');
  } finally {
    cleanup(dir);
  }
});

// ─── gsd_read_state / gsd_write_state confinement to <cwd>/.planning (#6146) ─

function stateCall(name, args, cwd) {
  return handleMessage({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name, arguments: args } }, { cwd }).result;
}

function makeStateFixture(t) {
  const dir = createTempDir();
  t.after(() => cleanup(dir));
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.planning-x'), { recursive: true });
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'SECRET\n');
  return { dir, outside, secret };
}

test('gsd_read_state: an absolute path outside .planning is an isError naming the boundary, and nothing is read (#6146)', (t) => {
  const { dir, secret } = makeStateFixture(t);
  const res = stateCall('gsd_read_state', { path: secret }, dir);
  assert.strictEqual(res.isError, true);
  assert.match(res.content[0].text, /\.planning/);
  assert.doesNotMatch(res.content[0].text, /SECRET/, 'the outside file content must not leak');
});

test('gsd_write_state: an absolute path outside .planning is an isError and creates nothing (#6146)', (t) => {
  const { dir, outside } = makeStateFixture(t);
  const target = path.join(outside, 'created.txt');
  const res = stateCall('gsd_write_state', { path: target, content: 'x' }, dir);
  assert.strictEqual(res.isError, true);
  assert.match(res.content[0].text, /\.planning/);
  assert.strictEqual(fs.existsSync(target), false);
});

test('gsd_read_state / gsd_write_state: .. traversal is rejected, never normalized into the root (#6146)', (t) => {
  const { dir, secret } = makeStateFixture(t);
  const viaDots = path.join(dir, '.planning', '..', 'outside', 'secret.txt');
  assert.strictEqual(stateCall('gsd_read_state', { path: viaDots }, dir).isError, true);
  assert.strictEqual(stateCall('gsd_read_state', { path: '../outside/secret.txt' }, dir).isError, true);
  const escaped = path.join(dir, 'escaped.txt');
  assert.strictEqual(stateCall('gsd_write_state', { path: path.join(dir, '.planning', '..', 'escaped.txt'), content: 'x' }, dir).isError, true);
  assert.strictEqual(fs.existsSync(escaped), false);
  assert.strictEqual(fs.readFileSync(secret, 'utf-8'), 'SECRET\n');
});

test('gsd_read_state / gsd_write_state: the bare parent and a prefix-sharing sibling are rejected (#6146)', (t) => {
  const { dir } = makeStateFixture(t);
  const sibling = path.join(dir, '.planning-x', 'a.md');
  assert.strictEqual(stateCall('gsd_write_state', { path: sibling, content: 'x' }, dir).isError, true);
  assert.strictEqual(fs.existsSync(sibling), false);
  assert.strictEqual(stateCall('gsd_read_state', { path: dir }, dir).isError, true);
});

test('gsd_read_state / gsd_write_state: a symlink inside .planning that points outside is rejected (file, directory, dangling) (#6146)', (t) => {
  const { dir, outside, secret } = makeStateFixture(t);
  const root = path.join(dir, '.planning');
  const target = path.join(outside, 'not-yet.txt');
  try {
    fs.symlinkSync(secret, path.join(root, 'link.txt'));
    fs.symlinkSync(outside, path.join(root, 'linkdir'), 'dir');
    fs.symlinkSync(target, path.join(root, 'dangling.txt'));
  } catch {
    t.skip('symlink creation is not permitted on this platform');
    return;
  }
  assert.strictEqual(stateCall('gsd_read_state', { path: path.join(root, 'link.txt') }, dir).isError, true);
  assert.strictEqual(stateCall('gsd_write_state', { path: path.join(root, 'link.txt'), content: 'x' }, dir).isError, true);
  assert.strictEqual(stateCall('gsd_read_state', { path: path.join(root, 'linkdir', 'secret.txt') }, dir).isError, true);
  assert.strictEqual(stateCall('gsd_write_state', { path: path.join(root, 'linkdir', 'new.txt'), content: 'x' }, dir).isError, true);
  assert.strictEqual(stateCall('gsd_write_state', { path: path.join(root, 'dangling.txt'), content: 'x' }, dir).isError, true);
  assert.strictEqual(fs.readFileSync(secret, 'utf-8'), 'SECRET\n');
  assert.strictEqual(fs.existsSync(path.join(outside, 'new.txt')), false);
  assert.strictEqual(fs.existsSync(target), false);
});

test('gsd_write_state then gsd_read_state: an absolute path inside .planning still round-trips (#6146)', (t) => {
  const { dir } = makeStateFixture(t);
  const file = path.join(dir, '.planning', 'STATE.md');
  assert.strictEqual(stateCall('gsd_write_state', { path: file, content: '# S\n' }, dir).isError, undefined);
  assert.strictEqual(stateCall('gsd_read_state', { path: file }, dir).content[0].text, '# S\n');
});

test('gsd_read_state / gsd_write_state: a relative path resolves against the server cwd, so .planning/STATE.md works and a bare STATE.md is rejected (#6146)', (t) => {
  const { dir } = makeStateFixture(t);
  assert.strictEqual(stateCall('gsd_write_state', { path: '.planning/STATE.md', content: '# R\n' }, dir).isError, undefined);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.planning', 'STATE.md'), 'utf-8'), '# R\n');
  assert.strictEqual(stateCall('gsd_read_state', { path: '.planning/STATE.md' }, dir).content[0].text, '# R\n');
  assert.strictEqual(stateCall('gsd_write_state', { path: 'STATE.md', content: 'x' }, dir).isError, true, 'a bare name lands in cwd, outside .planning');
  assert.strictEqual(fs.existsSync(path.join(dir, 'STATE.md')), false);
});

// #5120: gsd_write_state reaches the filesystem stateIO adapter, which wrote
// STATE.md raw and outside the STATE.md lock. The tool's STATE.md write now
// holds the lock and goes through the write seam (ADR-4629 guard roster).
test('tools/call gsd_write_state: a STATE.md destination is written under the STATE.md lock, through the seam (#5120)', (t) => {
  // The adapter writes the confined (real) path, so the fixture is named by its real path too.
  const dir = fs.realpathSync(createTempDir('mcp-5120-'));
  t.after(() => cleanup(dir));
  fs.mkdirSync(path.join(dir, '.planning'));
  const file = path.join(dir, '.planning', 'STATE.md');
  const writes = [];
  const record = (destination) => {
    if (path.resolve(String(destination)) === path.resolve(file)) writes.push({ lockHeld: fs.existsSync(`${file}.lock`) });
  };
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  mock.method(fs, 'writeFileSync', function (target, ...rest) { record(target); return realWrite.call(this, target, ...rest); });
  mock.method(fs, 'renameSync', function (from, to) { record(to); return realRename.call(this, from, to); });
  t.after(() => mock.restoreAll());

  const res = handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gsd_write_state', arguments: { path: file, content: '# State\r\nline\r\n' } } }, { cwd: dir });
  mock.restoreAll();

  assert.strictEqual(res.result.isError, undefined, 'write must succeed');
  assert.deepStrictEqual(JSON.parse(res.result.content[0].text), { ok: true, path: file });
  assert.deepStrictEqual(writes, [{ lockHeld: true }], 'the one write onto STATE.md holds the STATE.md lock');
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), '# State\n\nline\n', 'STATE.md holds the content as the seam writes it (LF, a blank after the heading)');
  assert.strictEqual(fs.existsSync(`${file}.lock`), false, 'the lock is released');
});

// #5120 with #6146: no error of the STATE.md write checks may show the client the resolved root.
test('tools/call gsd_write_state: a refused STATE.md names it inside .planning, never by an absolute path (#5120)', (t) => {
  const { dir } = makeStateFixture(t);
  const realDir = fs.realpathSync(dir);
  const nested = path.join(dir, '.planning', 'workstreams', 'a');
  fs.mkdirSync(path.join(nested, 'STATE.md'), { recursive: true });
  const cases = [
    { file: path.join(nested, 'STATE.md'), expected: /ENXIO: cannot write \.planning\/workstreams\/a\/STATE\.md: / },
    { file: path.join(dir, '.planning', 'missing', 'STATE.md'), expected: /ENOENT: / },
  ];
  for (const { file, expected } of cases) {
    const res = stateCall('gsd_write_state', { path: file, content: 'x' }, dir);
    assert.strictEqual(res.isError, true, file);
    assert.match(res.content[0].text, expected);
    assert.ok(!res.content[0].text.includes(dir) && !res.content[0].text.includes(realDir), res.content[0].text);
  }
});

// #5120: the tool resolves `path` against cwd, which drops a trailing separator, so this names STATE.md.
test('tools/call gsd_write_state: a STATE.md path ending in a separator writes STATE.md itself, through the seam (#5120)', (t) => {
  const { dir } = makeStateFixture(t);
  const file = path.join(dir, '.planning', 'STATE.md');
  const res = stateCall('gsd_write_state', { path: `${file}${path.sep}`, content: 'x' }, dir);
  assert.strictEqual(res.isError, undefined, res.content[0].text);
  assert.strictEqual(fs.readFileSync(file, 'utf-8'), 'x\n', 'the seam ends the file in one newline');
  assert.strictEqual(fs.existsSync(`${file}.lock`), false, 'the lock is released');
});

test('tools/call gsd_invoke_command: dispatches to the command hub (point 1); unknown family returns a hub error, not a crash', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'gsd_invoke_command', arguments: { family: 'no-such-family', subcommand: 'x' } } }, { cwd: createTempDirClean() });
  // The hub returns a structured result (ok:false unknown-command) surfaced as text content, not a JSON-RPC error.
  assert.strictEqual(res.jsonrpc, '2.0');
  const payload = JSON.parse(res.result.content[0].text);
  assert.strictEqual(payload.ok, false, 'an unknown command dispatches to the hub and returns ok:false');
  assert.strictEqual(res.result.isError, true, 'unknown family surfaces as isError:true (#2102)');
});

// REGRESSION #2102: gsd_invoke_command previously called
// `commandRoutingHub.createHub()` with NO arguments, which always hits
// `if (!_cjsRegistry) return makeUnknownCommand()` — every dispatch, valid
// family or not, returned UnknownCommand. The test above (family:
// 'no-such-family') could not catch this: an UnknownCommand result is
// EXACTLY what an unknown family is supposed to return, whether or not
// dispatch actually worked — it is vacuous by construction. This test proves
// the fix: a VALID read-only family/subcommand must reach gsd-tools.cjs for
// real and come back with actual data (not a crash, not UnknownCommand).
test('tools/call gsd_invoke_command: REGRESSION #2102 — a valid read-only family dispatches for real (not the createHub()-with-no-args UnknownCommand bug)', () => {
  const dir = createTempDir();
  try {
    // #3217 (ADR-3180 §7.6 rule 4): a free-form ROADMAP.md (no version
    // token) is COMPLETE scope for windowing (§7.1) — without this, a
    // bare temp dir has no ROADMAP.md at all (UNREADABLE) and `percent`
    // is withheld (null), breaking this reachability proxy.
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '# Roadmap\n');
    const res = handleMessage(
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'gsd_invoke_command', arguments: { family: 'progress', subcommand: 'json' } } },
      { cwd: dir },
    );
    assert.strictEqual(res.jsonrpc, '2.0');
    assert.notStrictEqual(res.result.isError, true, 'a valid family must not surface as an error');
    const text = res.result.content[0].text;
    const parsed = JSON.parse(text);
    // Fail-first proof: under the bug, this would be
    // { ok: false, kind: 'UnknownCommand', command: 'progress json' } instead
    // of the real progress payload — `percent` would not exist.
    assert.strictEqual(typeof parsed.percent, 'number', 'the real "progress json" command ran (the engine was reached)');
  } finally {
    cleanup(dir);
  }
});

test('tools/call: unknown tool name surfaces a tool error (isError), not a JSON-RPC protocol error', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'gsd_bogus' } });
  assert.strictEqual(res.result.isError, true);
  assert.match(res.result.content[0].text, /Unknown tool/);
});

test('tools/call: missing tool name is a JSON-RPC invalid-params error', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} });
  assert.strictEqual(res.error.code, -32602);
  assert.match(res.error.message, /requires string "name"/);
});

// Previously used 'resources/read' as the example unknown method, but that
// stopped being unknown once the served catalog shipped in #3072.
// 'resources/subscribe' is DELIBERATELY not implemented and deliberately NOT
// advertised in initialize's capabilities, because the server never sends the
// corresponding notification. So this assertion now pins a real contract --
// the advertised capability surface and the implemented method surface agree
// -- rather than an arbitrary method name that a future feature could
// invalidate the same way.
test('unknown method: JSON-RPC method-not-found (-32601)', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 8, method: 'resources/subscribe' });
  assert.strictEqual(res.error.code, -32601);
  assert.match(res.error.message, /Method not found/);
});

test('notification (no id): returns null (no response per JSON-RPC)', () => {
  assert.strictEqual(handleMessage({ jsonrpc: '2.0', method: 'initialize' }), null);
  assert.strictEqual(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('runServer: line-delimited JSON-RPC round-trip over injectable streams', async () => {
  const input = Readable.from([
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n',
    'not json\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n',
  ]);
  const out = [];
  const output = { write: (s) => { out.push(s); return true; } };
  await runServer({ input, output });
  const joined = out.join('');
  const responses = joined.trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(responses.length, 3);
  assert.strictEqual(responses[0].result.protocolVersion, PROTOCOL_VERSION, 'initialize handled');
  assert.strictEqual(responses[1].error.code, -32700, 'parse error surfaced');
  assert.ok(Array.isArray(responses[2].result.tools), 'tools/list handled');
});

// tiny helper to get a throwaway cwd without polluting the assertion helpers import above
function createTempDirClean() {
  const os = require('node:os');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cwd-'));
}

test('--no-prompts (ctx.prompts === false) withholds the prompt catalog but keeps tools and resources (#5338)', () => {
  const init = handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { prompts: false });
  assert.deepEqual(Object.keys(init.result.capabilities).sort(), ['resources', 'tools']);
  for (const method of ['prompts/list', 'prompts/get']) {
    const res = handleMessage({ jsonrpc: '2.0', id: 2, method, params: { name: 'x' } }, { prompts: false });
    assert.equal(res.error.code, -32601, method);
  }
  assert.ok(Array.isArray(handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { prompts: false }).result.tools));
  // The default is unchanged: prompts advertised and listed.
  const dflt = handleMessage({ jsonrpc: '2.0', id: 4, method: 'initialize' });
  assert.ok('prompts' in dflt.result.capabilities);
  assert.ok(handleMessage({ jsonrpc: '2.0', id: 5, method: 'prompts/list' }).result.prompts.length > 0);
});

// ─── a .planning folder that is a link (#7949) ───────────────────────────────

const STORE_CONFIG = JSON.stringify({ workflow: { research: false } });

/** A project and, beside it, a planning store. `link: false` leaves the project without `.planning`. */
function makeLinkedStore(t, { link = true } = {}) {
  const base = createTempDir('mcp-7949-');
  t.after(() => cleanup(base));
  t.after(scrubConfigLocationEnv());
  const project = path.join(base, 'project');
  const store = path.join(base, 'store');
  for (const dir of [project, store, path.join(store, 'child'), path.join(base, 'store-x')]) fs.mkdirSync(dir);
  sandboxHome(t, base);
  fs.writeFileSync(path.join(store, 'STATE.md'), '# Stored\n');
  fs.writeFileSync(path.join(store, 'config.json'), STORE_CONFIG);
  if (link) fs.symlinkSync(store, path.join(project, '.planning'), 'junction');
  return { base, project, store };
}

function toolCall(name, args, ctx) {
  return handleMessage({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name, arguments: args } }, ctx).result;
}

const readStored = (ctx) => toolCall('gsd_read_state', { path: '.planning/STATE.md' }, ctx);
const writeStored = (ctx) => toolCall('gsd_write_state', { path: '.planning/notes.md', content: 'noted\n' }, ctx);
const setStored = (ctx) => toolCall('gsd_invoke_command', { family: 'query', subcommand: 'config-set', args: ['workflow.research', 'true'] }, ctx);
const getStored = (ctx) => toolCall('gsd_invoke_command', { family: 'query', subcommand: 'config-get', args: ['workflow.research'] }, ctx);

function assertStoreRefused(res) {
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /GSD_MCP_PLANNING_STORE/);
}

test('a .planning link to a folder outside the project: every tool refuses it without the setting, and writes nothing (#7949)', (t) => {
  const { project, store } = makeLinkedStore(t);
  for (const call of [readStored, writeStored, setStored]) assertStoreRefused(call({ cwd: project }));
  assert.strictEqual(fs.existsSync(path.join(store, 'notes.md')), false);
  assert.strictEqual(fs.readFileSync(path.join(store, 'config.json'), 'utf-8'), STORE_CONFIG);
});

function assertStoreUsed(ctx, store) {
  const read = readStored(ctx);
  assert.strictEqual(read.isError, undefined, read.content[0].text);
  assert.strictEqual(read.content[0].text, '# Stored\n');
  const write = writeStored(ctx);
  assert.strictEqual(write.isError, undefined, write.content[0].text);
  assert.strictEqual(fs.readFileSync(path.join(store, 'notes.md'), 'utf-8'), 'noted\n');
  const get = getStored(ctx);
  assert.notStrictEqual(get.isError, true, get.content[0].text);
  assert.strictEqual(JSON.parse(get.content[0].text), false);
}

test('the configured planning store is used by all three tools (#7949)', (t) => {
  const { project, store } = makeLinkedStore(t);
  assertStoreUsed({ cwd: project, planningStore: store }, store);
});

test('the setting and the .planning link are compared by real path (#7949)', (t) => {
  const { base, project, store } = makeLinkedStore(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(store, alias, 'junction');
  assertStoreUsed({ cwd: project, planningStore: alias }, store);
});

test('the setting must be the full path of the store folder itself (#7949)', (t) => {
  const { base, project, store } = makeLinkedStore(t);
  // A relative spelling of the store from the process folder. Windows has none across drives.
  const relative = [path.relative(process.cwd(), store)].filter((value) => !path.isAbsolute(value));
  const values = [base, path.join(store, 'child'), path.join(base, 'store-x'), '', path.join(base, 'nowhere'), ...relative];
  for (const planningStore of values) {
    assertStoreRefused(readStored({ cwd: project, planningStore }));
    assertStoreRefused(writeStored({ cwd: project, planningStore }));
  }
  assert.strictEqual(fs.existsSync(path.join(store, 'notes.md')), false);
});

test('a .planning link to a folder in the project needs no setting (#7949)', (t) => {
  const { project } = makeLinkedStore(t, { link: false });
  const inner = path.join(project, 'shared', 'planning');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'STATE.md'), '# Stored\n');
  fs.writeFileSync(path.join(inner, 'config.json'), STORE_CONFIG);
  fs.symlinkSync(inner, path.join(project, '.planning'), 'junction');
  assertStoreUsed({ cwd: project }, inner);
});

test('a project folder that is reached through a link needs no setting (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t, { link: false });
  const planning = path.join(project, '.planning');
  fs.mkdirSync(planning);
  fs.writeFileSync(path.join(planning, 'STATE.md'), '# Stored\n');
  fs.writeFileSync(path.join(planning, 'config.json'), STORE_CONFIG);
  const viaLink = path.join(base, 'via-link');
  fs.symlinkSync(project, viaLink, 'junction');
  assertStoreUsed({ cwd: viaLink }, planning);
});

test('a project reached through a link and with no .planning reports a missing file, and writes in the real folder (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t, { link: false });
  const viaLink = path.join(base, 'via-link');
  fs.symlinkSync(project, viaLink, 'junction');
  for (const res of [readStored({ cwd: viaLink }), writeStored({ cwd: viaLink })]) {
    assert.strictEqual(res.isError, true);
    assert.match(res.content[0].text, /ENOENT/);
  }
  assert.strictEqual(fs.existsSync(path.join(project, '.planning')), false);

  fs.mkdirSync(path.join(project, '.planning'));
  const write = writeStored({ cwd: viaLink });
  assert.strictEqual(write.isError, undefined, write.content[0].text);
  assert.strictEqual(fs.readFileSync(path.join(project, '.planning', 'notes.md'), 'utf-8'), 'noted\n');
});

test('a project reached through a link and with no .planning names no absolute path for STATE.md (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t, { link: false });
  const viaLink = path.join(base, 'via-link');
  fs.symlinkSync(project, viaLink, 'junction');
  const calls = [
    toolCall('gsd_read_state', { path: '.planning/STATE.md' }, { cwd: viaLink }),
    toolCall('gsd_write_state', { path: '.planning/STATE.md', content: 'x\n' }, { cwd: viaLink }),
  ];
  for (const res of calls) {
    const text = res.content[0].text;
    assert.strictEqual(res.isError, true, text);
    assert.match(text, /ENOENT/);
    assert.ok(!text.includes(base) && !text.includes(fs.realpathSync(base)), text);
  }
});

test('no .planning folder is reported as a missing file, and a link that leads nowhere is refused (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t, { link: false });
  const missing = readStored({ cwd: project });
  assert.strictEqual(missing.isError, true);
  assert.match(missing.content[0].text, /ENOENT/);
  assert.doesNotMatch(missing.content[0].text, /GSD_MCP_PLANNING_STORE/);

  const gone = path.join(base, 'gone');
  fs.symlinkSync(gone, path.join(project, '.planning'), 'junction');
  for (const planningStore of [undefined, gone]) {
    for (const call of [readStored, writeStored, setStored]) assertUnresolved(call({ cwd: project, planningStore }), base);
  }
  assert.strictEqual(fs.existsSync(gone), false);
});

function assertUnresolved(res, base) {
  const text = res.content[0].text;
  assert.strictEqual(res.isError, true, text);
  assert.match(text, /The \.planning entry of this project does not resolve to a folder\./);
  assert.doesNotMatch(text, /GSD_MCP_PLANNING_STORE/);
  assert.ok(!text.includes(base) && !text.includes(fs.realpathSync(base)), text);
}

test('a .planning link to a folder in the project that is not there gets the same answer (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t, { link: false });
  const gone = path.join(project, 'gone');
  fs.symlinkSync(gone, path.join(project, '.planning'), 'junction');
  for (const call of [readStored, writeStored, setStored]) assertUnresolved(call({ cwd: project }), base);
  assert.strictEqual(fs.existsSync(gone), false);
});

// ─── gsd_invoke_command checks the project folder that the CLI finds (#7949) ──

/** A git checkout with a subfolder and, outside it, a planning store. */
function makeGitProject(t) {
  const base = createTempDir('mcp-7949-store-');
  t.after(() => cleanup(base));
  const repo = createFixture({ prefix: 'mcp-7949-git-', git: true, planning: false, projectDoc: false });
  t.after(() => cleanup(repo));
  t.after(scrubConfigLocationEnv());
  sandboxHome(t, base);
  const store = path.join(base, 'store');
  const sub = path.join(repo, 'src', 'inner');
  fs.mkdirSync(store);
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(store, 'config.json'), STORE_CONFIG);
  return { base, repo, store, sub };
}

function assertCommandNeedsTheSetting(cwd, store) {
  const config = path.join(store, 'config.json');
  assertStoreRefused(setStored({ cwd }));
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), STORE_CONFIG);
  const set = setStored({ cwd, planningStore: store });
  assert.notStrictEqual(set.isError, true, set.content[0].text);
  assert.strictEqual(JSON.parse(fs.readFileSync(config, 'utf-8')).workflow.research, true);
}

test('from a subfolder, a command needs the setting for the linked store of the project (#7949)', (t) => {
  const { repo, store, sub } = makeGitProject(t);
  fs.symlinkSync(store, path.join(repo, '.planning'), 'junction');
  assertCommandNeedsTheSetting(sub, store);
});

test('from a linked worktree, a command needs the setting for the linked store of the main checkout (#7949)', (t) => {
  const { base, repo, store } = makeGitProject(t);
  const worktree = path.join(base, 'worktree');
  gitOrThrow(['worktree', 'add', '--detach', worktree], { cwd: repo });
  fs.symlinkSync(store, path.join(repo, '.planning'), 'junction');
  assertCommandNeedsTheSetting(worktree, store);
});

test('from a subfolder of a project with a .planning folder, a command needs no setting (#7949)', (t) => {
  const { repo, sub } = makeGitProject(t);
  fs.mkdirSync(path.join(repo, '.planning'));
  fs.writeFileSync(path.join(repo, '.planning', 'config.json'), STORE_CONFIG);
  const res = getStored({ cwd: sub });
  assert.notStrictEqual(res.isError, true, res.content[0].text);
  assert.strictEqual(JSON.parse(res.content[0].text), false);
});

/**
 * Leaves no git on PATH until the test ends. `ceiling` sets GIT_CEILING_DIRECTORIES, which makes the filesystem
 * reader leave the layout to git; without it the variables that do so are cleared.
 */
function withoutGit(t, ceiling) {
  const noGit = createTempDir('mcp-7949-nogit-');
  const names = ['PATH', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'];
  const saved = names.map((name) => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    cleanup(noGit);
  });
  for (const name of names) delete process.env[name];
  process.env.PATH = noGit;
  if (ceiling !== undefined) process.env.GIT_CEILING_DIRECTORIES = ceiling;
}

test('a command is refused when git does not answer and no project folder is found (#7949)', (t) => {
  const { base, repo, store } = makeGitProject(t);
  const worktree = path.join(base, 'worktree');
  gitOrThrow(['worktree', 'add', '--detach', worktree], { cwd: repo });
  fs.symlinkSync(store, path.join(repo, '.planning'), 'junction');
  withoutGit(t, base);
  for (const planningStore of [undefined, store]) {
    const res = setStored({ cwd: worktree, planningStore });
    const text = res.content[0].text;
    assert.strictEqual(res.isError, true, text);
    assert.match(text, FOLDER_UNKNOWN_RE);
    assert.ok(!text.includes(base) && !text.includes(repo) && !text.includes(path.sep), text);
  }
  assert.strictEqual(fs.readFileSync(path.join(store, 'config.json'), 'utf-8'), STORE_CONFIG);
});

test('a folder that is in no git repository works with no git on PATH (#7949)', (t) => {
  // Named by real path: on Windows the filesystem reader answers only for such a folder.
  const project = createCanonicalTempDir('mcp-7949-norepo-');
  t.after(() => cleanup(project));
  t.after(scrubConfigLocationEnv());
  sandboxHome(t, project);
  withoutGit(t);
  const res = toolCall('gsd_invoke_command', { family: 'current-timestamp' }, { cwd: project });
  assert.notStrictEqual(res.isError, true, res.content[0].text);
});

const FOLDER_UNKNOWN_RE = /The project folder of the MCP server is not known, because git did not answer or gave an error\./;

/**
 * Makes git fail in the server process in one of the ways that `resolveProjectContext` reports as degraded. The
 * ceiling makes the filesystem reader leave the layout to git.
 */
function failGit(t, reason, ceiling) {
  const saved = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = ceiling;
  t.after(() => {
    if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = saved;
  });
  const spawnError = (code) => ({ error: Object.assign(new Error(code), { code }), status: null, stdout: '', stderr: '' });
  const answers = {
    git_timed_out: () => spawnError('ETIMEDOUT'),
    git_unavailable: () => spawnError('ENOENT'),
    git_error: () => ({ status: 128, stdout: '', stderr: 'fatal: detected dubious ownership in repository' }),
    worktree_list_failed: (args) => (args[0] === 'worktree' ? { status: 1, stdout: '', stderr: 'fatal: no list' } : null),
  };
  const real = childProcess.spawnSync;
  return t.mock.method(childProcess, 'spawnSync', function (file, args, options) {
    const answer = file === 'git' ? answers[reason](args) : null;
    return answer ?? real.call(this, file, args, options);
  });
}

const timestamp = (cwd) => toolCall('gsd_invoke_command', { family: 'current-timestamp' }, { cwd });

/** A linked worktree of the project, with a subfolder, and links to that subfolder and to the main checkout. */
function makeWorktreeProject(t) {
  const made = makeGitProject(t);
  const worktree = path.join(made.base, 'worktree');
  gitOrThrow(['worktree', 'add', '--detach', worktree], { cwd: made.repo });
  const worktreeSub = path.join(worktree, 'inner');
  fs.mkdirSync(worktreeSub);
  const viaLink = path.join(made.base, 'via-link');
  fs.symlinkSync(worktreeSub, viaLink, 'junction');
  return { ...made, worktree, worktreeSub, viaLink };
}

for (const reason of ['git_timed_out', 'git_unavailable', 'git_error']) {
  test(`with ${reason}, a command is refused below a .git file and goes on below a .git folder or none (#7949)`, (t) => {
    const { base, repo, sub, worktree, worktreeSub, viaLink } = makeWorktreeProject(t);
    const plain = path.join(base, 'plain', 'inner');
    fs.mkdirSync(plain, { recursive: true });
    failGit(t, reason, base);
    for (const cwd of [worktree, worktreeSub, viaLink]) {
      const res = timestamp(cwd);
      assert.strictEqual(res.isError, true, `${cwd}: ${res.content[0].text}`);
      assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
    }
    for (const cwd of [repo, sub, plain]) {
      const res = timestamp(cwd);
      assert.notStrictEqual(res.isError, true, `${cwd}: ${res.content[0].text}`);
    }
  });
}

test('with worktree_list_failed, a command is refused in a linked worktree and in its subfolder (#7949)', (t) => {
  const { base, repo, worktree, worktreeSub, viaLink } = makeWorktreeProject(t);
  failGit(t, 'worktree_list_failed', base);
  for (const cwd of [worktree, worktreeSub, viaLink]) {
    const res = timestamp(cwd);
    assert.strictEqual(res.isError, true, `${cwd}: ${res.content[0].text}`);
    assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
  }
  // A main checkout is not listed, so git cannot fail in this way there.
  assert.notStrictEqual(timestamp(repo).isError, true);
});

test('with a git error, a .git that cannot be read refuses the command (#7949)', (t) => {
  const { base, repo, sub } = makeGitProject(t);
  failGit(t, 'git_error', base);
  const dotGit = path.join(fs.realpathSync.native(repo), '.git');
  const real = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', function (target, ...rest) {
    if (target === dotGit) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return real.call(this, target, ...rest);
  });
  const res = timestamp(sub);
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
});

test('with a git error, a .git folder that git passes over does not hide the .git file above it (#7949)', (t) => {
  const { base, worktreeSub } = makeWorktreeProject(t);
  fs.mkdirSync(path.join(worktreeSub, '.git'));
  failGit(t, 'git_error', base);
  const res = timestamp(worktreeSub);
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
});

test('with a git error, a .git folder with an empty HEAD does not hide the .git file above it (#7949)', (t) => {
  const { base, worktreeSub } = makeWorktreeProject(t);
  for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(worktreeSub, '.git', name), { recursive: true });
  fs.writeFileSync(path.join(worktreeSub, '.git', 'HEAD'), '');
  failGit(t, 'git_error', base);
  const res = timestamp(worktreeSub);
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
});

/** A submodule of the project, and a checkout whose git dir is in another folder. Both have a `.git` file. */
function makeGitFileCheckouts(t) {
  const { base, repo } = makeGitProject(t);
  const source = path.join(base, 'source');
  const separate = path.join(base, 'separate');
  fs.mkdirSync(source);
  gitOrThrow(['init', '-q'], { cwd: source });
  gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'source'], { cwd: source });
  gitOrThrow(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'vendored'], { cwd: repo });
  gitOrThrow(['init', '-q', `--separate-git-dir=${path.join(base, 'separate.git')}`, separate], { cwd: base });
  const checkouts = [path.join(repo, 'vendored'), separate];
  for (const dir of checkouts) {
    assert.ok(fs.lstatSync(path.join(dir, '.git')).isFile(), dir);
    fs.mkdirSync(path.join(dir, 'inner'));
  }
  return { base, folders: checkouts.flatMap((dir) => [dir, path.join(dir, 'inner')]) };
}

for (const reason of ['git_timed_out', 'git_unavailable', 'git_error']) {
  test(`with ${reason}, a command goes on in a submodule and in a --separate-git-dir checkout (#7949)`, (t) => {
    const { base, folders } = makeGitFileCheckouts(t);
    failGit(t, reason, base);
    for (const cwd of folders) {
      const res = timestamp(cwd);
      assert.notStrictEqual(res.isError, true, `${cwd}: ${res.content[0].text}`);
    }
  });
}

test('with a git error, a .git file that leads to no git dir refuses the command (#7949)', (t) => {
  const { base } = makeGitProject(t);
  const plain = path.join(base, 'plain');
  fs.mkdirSync(plain);
  failGit(t, 'git_error', base);
  for (const pointer of [`gitdir: ${path.join(base, 'nowhere')}\n`, 'not a pointer\n']) {
    fs.writeFileSync(path.join(plain, '.git'), pointer);
    const res = timestamp(plain);
    assert.strictEqual(res.isError, true, `${pointer}: ${res.content[0].text}`);
    assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
  }
});

// ─── gsd_invoke_command and the folder that a call names (#7949, #4894) ──────

const FLAG_REFUSALS = {
  cwd: 'A call must not give --cwd. The MCP server runs each command from its own folder.',
  place: 'Give --project-dir in args only, not as family or subcommand.',
  twice: 'Give --project-dir one time only.',
  afterDashes: 'Give --project-dir before a bare -- in the call.',
  noValue: 'Missing value for --project-dir.',
};

/** Project `own` has a `.planning` folder; project `linked` has a link to a store outside it. */
function makeTwoProjects(t) {
  const { base, project: linked, store } = makeLinkedStore(t);
  const own = path.join(base, 'own');
  const ownConfig = path.join(own, '.planning', 'config.json');
  fs.mkdirSync(path.join(own, '.planning'), { recursive: true });
  fs.writeFileSync(ownConfig, STORE_CONFIG);
  return { base, own, ownConfig, linked, store, storeConfig: path.join(store, 'config.json') };
}

const invoke = (call, cwd, planningStore) => toolCall('gsd_invoke_command', call, { cwd, planningStore });
const configSet = (...extra) => ({ family: 'query', subcommand: 'config-set', args: ['workflow.research', 'true', ...extra] });
const configGet = (...extra) => ({ family: 'query', subcommand: 'config-get', args: ['workflow.research', ...extra] });
const folderForms = (dir) => [['--project-dir', dir], [`--project-dir=${dir}`]];

function assertDone(res) {
  assert.notStrictEqual(res.isError, true, res.content[0].text);
  return res.content[0].text;
}

test('--project-dir: the store check reads the folder that the flag names (#7949)', (t) => {
  const { own, ownConfig, linked, store, storeConfig } = makeTwoProjects(t);
  const relative = path.relative(own, linked);
  for (const flag of [...folderForms(linked), ...folderForms(relative), [['--project-dir'], linked]]) {
    for (const call of [configSet(...flag), configGet(...flag)]) assertStoreRefused(invoke(call, own));
  }
  assert.strictEqual(fs.readFileSync(storeConfig, 'utf-8'), STORE_CONFIG);

  for (const flag of [...folderForms(own), ...folderForms(path.relative(linked, own))]) {
    assert.strictEqual(JSON.parse(assertDone(invoke(configGet(...flag), linked))), false, flag.join(' '));
  }
  assertDone(invoke(configSet('--project-dir', own), linked));
  assert.strictEqual(JSON.parse(fs.readFileSync(ownConfig, 'utf-8')).workflow.research, true);

  // With the setting the command uses the named folder, not the server folder.
  assertDone(invoke(configSet(`--project-dir=${relative}`), own, store));
  assert.strictEqual(JSON.parse(fs.readFileSync(storeConfig, 'utf-8')).workflow.research, true);
});

test('--project-dir is read for a verb in args and for a family with no subcommand (#7949)', (t) => {
  const { own, linked } = makeTwoProjects(t);
  const calls = [
    { family: 'query', args: ['config-get', 'workflow.research', '--project-dir', own] },
    { family: 'config-get', args: ['--project-dir', own, 'workflow.research'] },
  ];
  for (const call of calls) assert.strictEqual(JSON.parse(assertDone(invoke(call, linked))), false, call.family);
});

test('--project-dir of a command that run-with-timeout starts stays at its place (#7949)', (t) => {
  const { base, own } = makeTwoProjects(t);
  const other = path.join(base, 'other');
  fs.mkdirSync(path.join(other, '.planning'), { recursive: true });
  // `first` comes before the flag: node reads the words after its first operand as words of the script.
  const wrapped = ['60', process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))',
    'first', '--project-dir', path.relative(own, other), 'last'];
  const calls = [
    { family: 'run-with-timeout', args: wrapped },
    { family: 'query', args: ['run-with-timeout', ...wrapped] },
  ];
  for (const call of calls) {
    const words = JSON.parse(assertDone(invoke(call, own)));
    assert.deepStrictEqual(words.slice(0, 4), ['first', '--project-dir', path.resolve(other), 'last'], call.family);
  }
});

/** `run-with-timeout` with a program that prints the config of the folder it starts in, and names `dir`. */
function readingCalls(dir) {
  const wrapped = ['60', process.execPath, '-e', "console.log(require('fs').readFileSync('.planning/config.json', 'utf8'))",
    'first', '--project-dir', dir];
  return [
    { family: 'run-with-timeout', args: wrapped },
    { family: 'query', subcommand: 'run-with-timeout', args: wrapped },
    { family: 'query', args: ['run-with-timeout', ...wrapped] },
  ];
}

test('run-with-timeout that names a folder is checked for the server folder and the named one (#7949)', (t) => {
  const { own, linked } = makeTwoProjects(t);
  // The program starts in the server folder, so a linked store there needs the setting.
  for (const call of readingCalls(own)) assertStoreRefused(invoke(call, linked));
  for (const call of readingCalls(linked)) assertStoreRefused(invoke(call, own));
});

test('with a git error in a linked worktree, run-with-timeout that names a folder is refused (#7949)', (t) => {
  const { base, repo, worktree } = makeWorktreeProject(t);
  fs.mkdirSync(path.join(repo, '.planning'));
  failGit(t, 'git_error', base);
  for (const call of readingCalls(repo)) {
    const res = invoke(call, worktree);
    assert.strictEqual(res.isError, true, res.content[0].text);
    assert.match(res.content[0].text, FOLDER_UNKNOWN_RE);
  }
});

test('--project-dir: the folder that is checked is the folder that is used, a space at its end included (#7949)', {
  skip: process.platform === 'win32' ? 'Windows drops a space at the end of a folder name' : false,
}, (t) => {
  const { base, own, ownConfig, linked, store, storeConfig } = makeTwoProjects(t);
  // `own ` has the linked store, and `own` beside it has its own folder.
  fs.mkdirSync(`${own} `);
  fs.symlinkSync(store, path.join(`${own} `, '.planning'), 'junction');
  assertStoreRefused(invoke(configSet('--project-dir', `${own} `), base));
  assert.strictEqual(fs.readFileSync(storeConfig, 'utf-8'), STORE_CONFIG);
  // `linked ` has its own folder, and `linked` beside it has the linked store.
  const spaced = path.join(`${linked} `, '.planning');
  fs.mkdirSync(spaced, { recursive: true });
  fs.writeFileSync(path.join(spaced, 'config.json'), STORE_CONFIG);
  assertDone(invoke(configSet('--project-dir', `${linked} `), base));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(spaced, 'config.json'), 'utf-8')).workflow.research, true);
  assert.strictEqual(fs.readFileSync(storeConfig, 'utf-8'), STORE_CONFIG);
  assert.strictEqual(fs.readFileSync(ownConfig, 'utf-8'), STORE_CONFIG);
});

test('a flag that names a folder in another way is refused, and shows no path (#7949)', (t) => {
  const { base, own, ownConfig, linked, store, storeConfig } = makeTwoProjects(t);
  const cases = [
    [FLAG_REFUSALS.cwd, { family: '--cwd', args: [own] }],
    [FLAG_REFUSALS.cwd, { family: `--cwd=${own}` }],
    [FLAG_REFUSALS.cwd, { family: 'query', subcommand: '--cwd', args: [own] }],
    [FLAG_REFUSALS.cwd, configSet('--cwd', own)],
    [FLAG_REFUSALS.cwd, configSet(`--cwd=${own}`)],
    [FLAG_REFUSALS.cwd, configSet([`--cwd=${own}`])],
    [FLAG_REFUSALS.cwd, configSet('--project-dir', own, '--cwd', own)],
    [FLAG_REFUSALS.place, { family: '--project-dir', args: [own] }],
    [FLAG_REFUSALS.place, { family: `--project-dir=${own}` }],
    [FLAG_REFUSALS.place, { family: 'query', subcommand: '--project-dir', args: [own] }],
    [FLAG_REFUSALS.twice, configSet('--project-dir', own, '--project-dir', linked)],
    [FLAG_REFUSALS.twice, configSet(`--project-dir=${own}`, `--project-dir=${linked}`)],
    [FLAG_REFUSALS.afterDashes, configSet('--', '--project-dir', own)],
    [FLAG_REFUSALS.afterDashes, { family: 'current-timestamp', subcommand: '--', args: ['--project-dir', own] }],
    [FLAG_REFUSALS.noValue, configSet('--project-dir')],
    [FLAG_REFUSALS.noValue, configSet('--project-dir', '')],
    [FLAG_REFUSALS.noValue, configSet('--project-dir', '--raw')],
    [FLAG_REFUSALS.noValue, configSet('--project-dir', '--', own)],
    [FLAG_REFUSALS.noValue, configSet('--project-dir=  ')],
  ];
  for (const [text, call] of cases) {
    const res = invoke(call, linked, store);
    assert.strictEqual(res.isError, true, `${JSON.stringify(call)}: ${res.content[0].text}`);
    assert.strictEqual(res.content[0].text, text, JSON.stringify(call));
    assert.ok(!res.content[0].text.includes(base));
  }
  assert.strictEqual(fs.readFileSync(storeConfig, 'utf-8'), STORE_CONFIG);
  assert.strictEqual(fs.readFileSync(ownConfig, 'utf-8'), STORE_CONFIG);
});

test('a value that only contains a flag name is passed to the command (#7949)', (t) => {
  const { project } = makeLinkedStore(t, { link: false });
  for (const value of ['x--cwd', '--cwd-target', 'x--project-dir', '--project-directory=x', 7]) {
    const res = invoke({ family: 'current-timestamp', args: [value] }, project);
    assert.ok(!Object.values(FLAG_REFUSALS).includes(res.content[0].text), res.content[0].text);
  }
});

test('with a git error in a linked worktree, a call that names its project folder runs (#7949)', (t) => {
  const { base, repo, worktree } = makeWorktreeProject(t);
  fs.mkdirSync(path.join(repo, '.planning'));
  failGit(t, 'git_error', base);
  assertDone(invoke({ family: 'current-timestamp', args: ['--project-dir', repo] }, worktree));
});

test('a refusal of a linked planning store shows no path of the machine (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t);
  for (const call of [readStored, writeStored, setStored]) {
    const res = call({ cwd: project, planningStore: base });
    assertStoreRefused(res);
    const text = res.content[0].text;
    assert.ok(!text.includes(base) && !text.includes(fs.realpathSync(base)) && !text.includes(path.sep), text);
  }
});

test('the CLI reads a linked planning store with no setting (#7949)', (t) => {
  const { project } = makeLinkedStore(t);
  const res = runGsdTools(['config-get', 'workflow.research', '--raw'], project);
  assert.strictEqual(res.success, true, res.error);
  assert.strictEqual(res.output.trim(), 'false');
});
