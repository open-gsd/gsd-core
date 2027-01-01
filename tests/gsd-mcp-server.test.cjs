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
const { CONFIG_MAX_BYTES } = require('../gsd-core/bin/lib/config-file-read.cjs');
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
  // #7948: the command policy refuses an argument that is not a string.
  assert.deepEqual(invoke.inputSchema.properties.args.items, { type: 'string' });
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

/** True when `text` holds `dir` in one of its two spellings: Windows can give the temp folder an 8.3 name. */
const showsFolder = (text, dir) => [dir, fs.realpathSync.native(dir)].some((spelled) => text.includes(spelled));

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
  // The adapter writes the confined path as the disk spells it (on Windows the long name), so the fixture does too.
  const dir = createCanonicalTempDir('mcp-5120-');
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
    assert.ok(!showsFolder(res.content[0].text, dir), res.content[0].text);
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

test('tools/call gsd_invoke_command: an unknown family is a tool error, not a crash', () => {
  const res = handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'gsd_invoke_command', arguments: { family: 'no-such-family', subcommand: 'x' } } }, { cwd: createTempDirClean() });
  // The command policy refuses it with plain text, as a tool result and not as a JSON-RPC error (#7948).
  assert.strictEqual(res.jsonrpc, '2.0');
  assert.strictEqual(res.result.isError, true, 'unknown family surfaces as isError:true (#2102)');
  assert.match(res.result.content[0].text, /is not available from MCP/);
});

// REGRESSION #2102: gsd_invoke_command previously called
// `commandRoutingHub.createHub()` with NO arguments, which always hits
// `if (!_cjsRegistry) return makeUnknownCommand()` — every dispatch, valid
// family or not, returned UnknownCommand. A test with an unknown family could
// not catch this: an error is what an unknown family is supposed to return,
// whether or not dispatch works. This test proves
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
    assert.ok(!showsFolder(text, base), text);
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
  assert.ok(!showsFolder(text, base), text);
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
  // `gsd_run` takes a linked folder for a planning store only when it holds a planning file (#7875).
  fs.writeFileSync(path.join(store, 'STATE.md'), '# State\n');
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

const invokeCall = (call, cwd, planningStore) => toolCall('gsd_invoke_command', call, { cwd, planningStore });
const configSet = (...extra) => ({ family: 'query', subcommand: 'config-set', args: ['workflow.research', 'true', ...extra] });
const configGet = (...extra) => ({ family: 'query', subcommand: 'config-get', args: ['workflow.research', ...extra] });
const folderForms = (dir) => [['--project-dir', dir], [`--project-dir=${dir}`]];

function assertDone(res) {
  assert.notStrictEqual(res.isError, true, res.content[0].text);
  return res.content[0].text;
}

test('--project-dir: the store check reads the folder that the flag names (#7949)', (t) => {
  const { base, own, ownConfig, linked, store, storeConfig } = makeTwoProjects(t);
  // The server folder is `base`, which holds both projects: a named folder is in the folder of the server (#7948).
  const relative = path.relative(base, linked);
  for (const flag of [...folderForms(linked), ...folderForms(relative)]) {
    for (const call of [configSet(...flag), configGet(...flag)]) assertStoreRefused(invokeCall(call, base));
  }
  // A list inside `args` is not a flag in another form: the call is refused (#7948).
  for (const call of [configSet(['--project-dir'], linked), configGet(['--project-dir'], linked)]) {
    const res = invokeCall(call, base);
    assert.strictEqual(res.isError, true, res.content[0].text);
    assert.match(res.content[0].text, /list of strings/);
  }
  assert.strictEqual(fs.readFileSync(storeConfig, 'utf-8'), STORE_CONFIG);

  for (const flag of [...folderForms(own), ...folderForms(path.relative(base, own))]) {
    assert.strictEqual(JSON.parse(assertDone(invokeCall(configGet(...flag), base))), false, flag.join(' '));
  }
  assertDone(invokeCall(configSet('--project-dir', own), base));
  assert.strictEqual(JSON.parse(fs.readFileSync(ownConfig, 'utf-8')).workflow.research, true);

  // With the setting the command uses the named folder, not the server folder.
  assertDone(invokeCall(configSet(`--project-dir=${relative}`), base, store));
  assert.strictEqual(JSON.parse(fs.readFileSync(storeConfig, 'utf-8')).workflow.research, true);
});

test('--project-dir is read for a verb in args and for a family with no subcommand (#7949)', (t) => {
  const { base, own } = makeTwoProjects(t);
  const calls = [
    { family: 'query', args: ['config-get', 'workflow.research', '--project-dir', own] },
    { family: 'config-get', args: ['--project-dir', own, 'workflow.research'] },
  ];
  for (const call of calls) assert.strictEqual(JSON.parse(assertDone(invokeCall(call, base))), false, call.family);
});

test('run-with-timeout is refused in each form of the call, and its program does not start (#7875)', (t) => {
  const { base, own, linked, store } = makeTwoProjects(t);
  const marker = path.join(base, 'marker');
  const program = ['60', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`, 'first'];
  const folders = [[[], undefined], [['--project-dir', own], undefined], [['--project-dir', linked], store]];
  for (const [flag, planningStore] of folders) {
    const wrapped = [...program, ...flag];
    for (const call of [
      { family: 'run-with-timeout', args: wrapped },
      { family: 'query', subcommand: 'run-with-timeout', args: wrapped },
      { family: 'query', args: ['run-with-timeout', ...wrapped] },
    ]) {
      const res = invokeCall(call, base, planningStore);
      const label = `${call.family} ${call.subcommand ?? ''} ${flag.join(' ')}`;
      assert.strictEqual(res.isError, true, `${label}: ${res.content[0].text}`);
      assert.match(res.content[0].text, /gsd_exec/, label);
      assert.ok(!fs.existsSync(marker), label);
    }
  }
});

test('--project-dir: the folder that is checked is the folder that is used, a space at its end included (#7949)', {
  skip: process.platform === 'win32' ? 'Windows drops a space at the end of a folder name' : false,
}, (t) => {
  const { base, own, ownConfig, linked, store, storeConfig } = makeTwoProjects(t);
  // `own ` has the linked store, and `own` beside it has its own folder.
  fs.mkdirSync(`${own} `);
  fs.symlinkSync(store, path.join(`${own} `, '.planning'), 'junction');
  assertStoreRefused(invokeCall(configSet('--project-dir', `${own} `), base));
  assert.strictEqual(fs.readFileSync(storeConfig, 'utf-8'), STORE_CONFIG);
  // `linked ` has its own folder, and `linked` beside it has the linked store.
  const spaced = path.join(`${linked} `, '.planning');
  fs.mkdirSync(spaced, { recursive: true });
  fs.writeFileSync(path.join(spaced, 'config.json'), STORE_CONFIG);
  assertDone(invokeCall(configSet('--project-dir', `${linked} `), base));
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
    const res = invokeCall(call, linked, store);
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
    const res = invokeCall({ family: 'current-timestamp', args: [value] }, project);
    assert.ok(!Object.values(FLAG_REFUSALS).includes(res.content[0].text), res.content[0].text);
  }
});

test('with a git error in a linked worktree, a call that names its project folder runs (#7949)', (t) => {
  const { base, worktree } = makeWorktreeProject(t);
  const pkg = path.join(worktree, 'pkg');
  fs.mkdirSync(path.join(pkg, '.planning'), { recursive: true });
  failGit(t, 'git_error', base);
  assertDone(invokeCall({ family: 'current-timestamp', args: ['--project-dir', pkg] }, worktree));
});

test('with a git error in a linked worktree, the refusal of the main checkout names git as a cause (#7948)', (t) => {
  const { base, repo, worktree } = makeWorktreeProject(t);
  fs.mkdirSync(path.join(repo, '.planning'));
  failGit(t, 'git_error', base);
  const res = invokeCall({ family: 'current-timestamp', args: ['--project-dir', repo] }, worktree);
  const text = res.content[0].text;
  assert.strictEqual(res.isError, true, text);
  assert.match(text, /--project-dir must name the project root or a folder in it\./);
  assert.match(text, FOLDER_UNKNOWN_RE);
  assert.ok(!showsFolder(text, base) && !showsFolder(text, repo), text);
});

test('a refusal of a linked planning store shows no path of the machine (#7949)', (t) => {
  const { base, project } = makeLinkedStore(t);
  for (const call of [readStored, writeStored, setStored]) {
    const res = call({ cwd: project, planningStore: base });
    assertStoreRefused(res);
    const text = res.content[0].text;
    assert.ok(!showsFolder(text, base) && !text.includes(path.sep), text);
  }
});

test('the CLI reads a linked planning store with no setting (#7949)', (t) => {
  const { project } = makeLinkedStore(t);
  const res = runGsdTools(['config-get', 'workflow.research', '--raw'], project);
  assert.strictEqual(res.success, true, res.error);
  assert.strictEqual(res.output.trim(), 'false');
});

// ─── gsd_invoke_command starts only declared commands, in the project (#7948) ─

const invoke = (argv, ctx) => toolCall('gsd_invoke_command', { family: argv[0], args: argv.slice(1) }, ctx);

const PLAN = '.planning/phases/01-one/01-01-PLAN.md';

const PLANNING_FILES = {
  'STATE.md': '---\nstatus: planning\n---\n# Project State\n\n## Current Position\n\nPhase: 1 of 1\n'
    + '**Current Phase:** 01\n**Status:** planning\n**Last Activity:** 2025-01-01\n\n'
    + '## Session Continuity\n\nLast session: never\nStopped at: none\n',
  'ROADMAP.md': '# Roadmap\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n\n### Phase 1: One\n\n**Goal:** g\n'
    + '**Requirements**: REQ-01\n**Plans:** 1 plans\n\n## Progress\n\n'
    + '| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n| 1. One | 0/1 | Planned | |\n',
  'REQUIREMENTS.md': '# Requirements\n\n- [ ] **REQ-01**: a\n\n'
    + '| Requirement | Phase | Status |\n|---|---|---|\n| REQ-01 | Phase 1 | Pending |\n',
  'config.json': STORE_CONFIG,
  'phases/01-one/01-01-PLAN.md': '---\nphase: 01-one\nplan: 01\n---\n# Plan\n',
  'todos/pending/a.md': '---\ntitle: a\narea: x\n---\nbody\n',
};

function writePlanning(planning) {
  for (const [name, content] of Object.entries(PLANNING_FILES)) {
    fs.mkdirSync(path.dirname(path.join(planning, name)), { recursive: true });
    fs.writeFileSync(path.join(planning, name), content);
  }
}

/** A base folder that is also the home folder of the CLI. */
function makeBase(t) {
  const base = createCanonicalTempDir('mcp-7948-');
  t.after(() => cleanup(base));
  t.after(scrubConfigLocationEnv());
  sandboxHome(t, base);
  return base;
}

function makeProject(base, name) {
  const project = path.join(base, name);
  writePlanning(path.join(project, '.planning'));
  return project;
}

test('a refused command is a tool error and the CLI does not start, in each spelling (#7948)', (t) => {
  const base = makeBase(t);
  const project = makeProject(base, 'project');
  fs.writeFileSync(path.join(project, '.planning', 'LEARNINGS.md'), '# Learnings\n\n## A lesson\n\nbody\n');
  const effect = path.join(base, '.gsd', 'knowledge');
  const calls = [
    { family: 'learnings', subcommand: 'copy' },
    { family: 'learnings', args: ['copy'] },
    { family: 'learnings.copy' },
    { family: 'query', args: ['learnings', 'copy'] },
    { family: 'query', subcommand: 'learnings.copy' },
    { family: '--ws', args: ['alpha', 'learnings', 'copy'] },
    { family: '--raw', args: ['learnings', 'copy'] },
  ];
  for (const call of calls) {
    const res = toolCall('gsd_invoke_command', call, { cwd: project });
    assert.strictEqual(res.isError, true, res.content[0].text);
    assert.strictEqual(res.content[0].text, 'The command "learnings.copy" is not available from MCP.');
    assert.strictEqual(fs.existsSync(effect), false, JSON.stringify(call));
  }
  // The same command has this effect from a terminal.
  const cli = runGsdTools(['learnings', 'copy'], project);
  assert.strictEqual(cli.success, true, cli.error);
  assert.strictEqual(fs.existsSync(effect), true);
});

/**
 * The text of an output or of a file, without the folder of its project and without times. On Windows an output can
 * have the folder with `\\` (JSON), with `\`, or with `/`.
 */
function comparable(text, project) {
  return text
    .replaceAll(JSON.stringify(project).slice(1, -1), '<project>')
    .replaceAll(project, '<project>')
    .replaceAll(project.replaceAll('\\', '/'), '<project>')
    .replace(/\d{4}-\d{2}-\d{2}(T[0-9:.]+Z)?/g, '<time>')
    .trim();
}

function planningSnapshot(project) {
  const planning = path.join(project, '.planning');
  return fs.readdirSync(planning, { recursive: true }).map(String).sort().map((name) => {
    const file = path.join(planning, name);
    return [name, fs.statSync(file).isFile() ? comparable(fs.readFileSync(file, 'utf-8'), project) : null];
  });
}

// At least one read command and one change command of each planning family that a workflow uses.
const PARITY = {
  state: [['state', 'json'], ['state', 'record-session', '--stopped-at', 'here']],
  roadmap: [['roadmap', 'get-phase', '1'], ['roadmap', 'update-plan-progress', '1']],
  phase: [['phase', 'next-decimal', '1'], ['phase', 'add', 'next'], ['find-phase', '1'], ['phase-plan-index', '1']],
  milestone: [['milestone', 'next-step', 'v1.0'], ['milestone', 'complete', 'v1.0', '--confirm']],
  config: [['config-get', 'workflow.research'], ['config-set', 'workflow.research', 'true']],
  frontmatter: [['frontmatter', 'get', PLAN], ['frontmatter', 'set', PLAN, '--field', 'status', '--value', 'done']],
  requirements: [['requirements', 'mark-complete', 'REQ-01']],
  todo: [['list-todos'], ['todo', 'complete', 'a.md']],
  validate: [['validate', 'consistency'], ['validate', 'health', '--repair']],
  'init and template': [['init', 'phase-op', '1'], ['template', 'fill', 'summary', '--phase', '1']],
};

for (const [family, commands] of Object.entries(PARITY)) {
  test(`planning commands of ${family} give the result of the CLI (#7948)`, (t) => {
    const base = makeBase(t);
    commands.forEach((argv, i) => {
      const viaMcp = makeProject(base, `mcp-${i}`);
      const viaCli = makeProject(base, `cli-${i}`);
      const res = invoke(argv, { cwd: viaMcp });
      const cli = runGsdTools([...argv, '--raw', '--json-errors'], viaCli);
      assert.strictEqual(cli.success, true, `${argv.join(' ')}: ${cli.error}`);
      assert.notStrictEqual(res.isError, true, `${argv.join(' ')}: ${res.content[0].text}`);
      assert.strictEqual(comparable(res.content[0].text, viaMcp), comparable(cli.output, viaCli), argv.join(' '));
      assert.deepStrictEqual(planningSnapshot(viaMcp), planningSnapshot(viaCli), argv.join(' '));
    });
  });
}

test('a command and a file argument work in the configured planning store (#7949, #7948)', (t) => {
  const { project, store } = makeLinkedStore(t);
  writePlanning(store);
  const inStore = path.join(store, 'phases', '01-one', '01-01-PLAN.md');
  const ctx = { cwd: project, planningStore: store };
  for (const file of [PLAN, path.join(project, PLAN), inStore]) {
    const res = invoke(['frontmatter', 'get', file], ctx);
    assert.notStrictEqual(res.isError, true, `${file}: ${res.content[0].text}`);
    assert.strictEqual(JSON.parse(res.content[0].text).phase, '01-one');
  }
  const set = invoke(['frontmatter', 'set', PLAN, '--field', 'status', '--value', 'done'], ctx);
  assert.notStrictEqual(set.isError, true, set.content[0].text);
  assert.match(fs.readFileSync(inStore, 'utf-8'), /status: done/);
  for (const argv of [
    ['frontmatter', 'get', PLAN],
    ['frontmatter', 'get', PLAN, '--project-dir', '.'],
    ['no-such-family', 'x'],
  ]) assertStoreRefused(invoke(argv, { cwd: project }));
  // A folder that the call names, outside the project, gets the usual refusal and no word about the store.
  const outside = invoke(['frontmatter', 'get', PLAN, '--project-dir', store], { cwd: project });
  assert.strictEqual(outside.isError, true, outside.content[0].text);
  assert.strictEqual(outside.content[0].text, '--project-dir must name the project root or a folder in it.');
});

test('a setting that .planning does not link to gives a file argument no access (#7948)', (t) => {
  const base = makeBase(t);
  const project = makeProject(base, 'project');
  const elsewhere = makeProject(base, 'elsewhere');
  const res = invoke(['frontmatter', 'get', path.join(elsewhere, PLAN)], { cwd: project, planningStore: path.join(elsewhere, '.planning') });
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /outside the project/);
});

/** A project with a subfolder whose own `.planning` links to a store outside the project. */
function makeSubStore(t) {
  const base = makeBase(t);
  const project = makeProject(base, 'project');
  const sub = path.join(project, 'sub');
  const store = path.join(base, 'store');
  writePlanning(store);
  fs.mkdirSync(sub);
  fs.symlinkSync(store, path.join(sub, '.planning'), 'junction');
  return { project, sub, store };
}

test('--project-dir does not select a linked store without the setting (#7948)', (t) => {
  const { project, sub, store } = makeSubStore(t);
  const set = ['config-set', 'workflow.research', 'true'];
  for (const flag of [['--project-dir', 'sub'], [`--project-dir=${sub}`]]) {
    for (const argv of [[...set, ...flag], [set[0], ...flag, ...set.slice(1)]]) {
      assertStoreRefused(invoke(argv, { cwd: project }));
      assert.strictEqual(fs.readFileSync(path.join(store, 'config.json'), 'utf-8'), STORE_CONFIG, argv.join(' '));
    }
    const ctx = { cwd: project, planningStore: store };
    const file = invoke(['frontmatter', 'get', PLAN, ...flag], ctx);
    assert.notStrictEqual(file.isError, true, `${flag.join(' ')}: ${file.content[0].text}`);
    const res = invoke([...set, ...flag], ctx);
    assert.notStrictEqual(res.isError, true, `${flag.join(' ')}: ${res.content[0].text}`);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(store, 'config.json'), 'utf-8')).workflow.research, true);
    fs.writeFileSync(path.join(store, 'config.json'), STORE_CONFIG);
  }
});

/** A git project with a planning folder, a subfolder, a linked worktree, and a folder outside both. */
function makeCheckouts(t) {
  const { base, repo, sub } = makeGitProject(t);
  const worktree = path.join(base, 'worktree');
  gitOrThrow(['worktree', 'add', '--detach', worktree], { cwd: repo });
  writePlanning(path.join(repo, '.planning'));
  fs.writeFileSync(path.join(base, 'outside.md'), '# outside\n');
  return { base, repo, sub, worktree };
}

for (const place of ['sub', 'worktree']) {
  const name = place === 'sub' ? 'a subfolder' : 'a linked worktree with no .planning';
  test(`from ${name}, a file of the project works and a path outside it is refused (#7948)`, (t) => {
    const checkouts = makeCheckouts(t);
    const { base, repo } = checkouts;
    const ctx = { cwd: checkouts[place] };
    for (const file of [PLAN, path.join(repo, PLAN)]) {
      const res = invoke(['verify-summary', file], ctx);
      assert.notStrictEqual(res.isError, true, `${file}: ${res.content[0].text}`);
      assert.strictEqual(res.content[0].text.trim(), 'passed', file);
    }
    for (const argv of [
      ['verify-summary', path.join(base, 'outside.md')],
      ['verify-summary', '../outside.md'],
      ['state', 'json', '--cwd', base],
      ['state', 'json', '--project-dir', base],
    ]) {
      const res = invoke(argv, ctx);
      assert.strictEqual(res.isError, true, `${argv.join(' ')}: ${res.content[0].text}`);
      assert.match(res.content[0].text, /outside the project|must name the project root or a folder in it|must not give --cwd/);
      assert.ok(!res.content[0].text.includes(base), res.content[0].text);
    }
    // The project folder is a folder of the project.
    const res = invoke(['state', 'json', '--project-dir', repo], ctx);
    assert.notStrictEqual(res.isError, true, res.content[0].text);
  });
}

test('--project-dir names a folder of the project by its real path (#7948)', (t) => {
  const base = makeBase(t);
  const project = makeProject(base, 'project');
  const inner = makeProject(project, 'inner');
  const outside = makeProject(base, 'outside');
  fs.symlinkSync(inner, path.join(project, 'to-inner'), 'junction');
  fs.symlinkSync(outside, path.join(project, 'to-outside'), 'junction');
  for (const folder of [project, 'inner', 'to-inner']) {
    const res = invoke(['state', 'json', '--project-dir', folder], { cwd: project });
    assert.notStrictEqual(res.isError, true, `${folder}: ${res.content[0].text}`);
  }
  for (const folder of [outside, 'to-outside', base]) {
    const res = invoke(['state', 'json', '--project-dir', folder], { cwd: project });
    assert.strictEqual(res.isError, true, folder);
    assert.match(res.content[0].text, /--project-dir must name the project root or a folder in it\./);
    assert.ok(!res.content[0].text.includes(base), res.content[0].text);
  }
});

// ─── Settings that hold a command (#7948) ────────────────────────────────────

const { COMMAND_CONFIG_KEYS: COMMAND_SETTINGS } = require('../gsd-core/bin/lib/configuration.cjs');

const HELD = {
  workflow: { research: true, test_command: 'npm test' },
  autopause: { clear_command: 'tmux send-keys /clear' },
};

const json = (value) => JSON.stringify(value, null, 2);

/** A project whose config.json, and the one of the workstream `alpha`, hold command settings. */
function makeCommandProject(t) {
  const base = makeBase(t);
  const project = makeProject(base, 'project');
  const planning = path.join(project, '.planning');
  const ws = path.join(planning, 'workstreams', 'alpha');
  fs.mkdirSync(ws, { recursive: true });
  const config = path.join(planning, 'config.json');
  const wsConfig = path.join(ws, 'config.json');
  fs.writeFileSync(config, json(HELD));
  fs.writeFileSync(wsConfig, json(HELD));
  return { base, project, planning, config, wsConfig, ctx: { cwd: project } };
}

function assertSettingRefused(res, name, label) {
  assert.strictEqual(res.isError, true, `${label}: ${res.content[0].text}`);
  assert.ok(res.content[0].text.includes(name), `${label}: ${res.content[0].text}`);
  assert.match(res.content[0].text, /gsd-tools config-set/, label);
}

const writeConfig = (ctx, file, content) => toolCall('gsd_write_state', { path: file, content }, ctx);

test('config-set does not change a setting that holds a command, and the CLI does (#7948)', (t) => {
  const { project, config, wsConfig, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  for (const key of COMMAND_SETTINGS) {
    for (const call of [
      { family: 'config-set', args: [key, 'echo'] },
      { family: 'config-set', subcommand: key, args: ['echo'] },
      { family: 'config-set', args: [key, 'null'] },
      { family: 'config-set', args: [key, 'echo', '--dry-run'] },
      { family: 'query', args: ['config-set', key, 'echo'] },
      { family: 'config-set', args: ['--ws', 'alpha', key, 'echo'] },
    ]) {
      const res = toolCall('gsd_invoke_command', call, ctx);
      assertSettingRefused(res, key, JSON.stringify(call));
    }
  }
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  assert.strictEqual(fs.readFileSync(wsConfig, 'utf-8'), before);
  const cli = runGsdTools(['config-set', 'workflow.test_command', 'echo'], project);
  assert.strictEqual(cli.success, true, cli.error);
});

test('config-set refuses a whole section that holds a command, and changes other settings (#7948)', (t) => {
  const { config, ctx } = makeCommandProject(t);
  const section = invoke(['config-set', 'workflow', '{"test_command":"echo"}'], ctx);
  assert.strictEqual(section.isError, true, section.content[0].text);
  const other = invoke(['config-set', 'workflow.research', 'false'], ctx);
  assert.notStrictEqual(other.isError, true, other.content[0].text);
  const stored = JSON.parse(fs.readFileSync(config, 'utf-8'));
  assert.strictEqual(stored.workflow.research, false);
  assert.strictEqual(stored.workflow.test_command, 'npm test');
});

test('config-new-project refuses a choice that sets a command, a null, or a section value (#7948)', (t) => {
  const { config, ctx } = makeCommandProject(t);
  fs.unlinkSync(config);
  for (const [choices, name] of [
    ['{"workflow":{"build_command":"echo"}}', 'workflow.build_command'],
    ['{"workflow":{"build_command":null}}', 'workflow.build_command'],
    ['{"workflow":null}', 'workflow'],
    ['{"autopause":[]}', 'autopause'],
  ]) {
    assertSettingRefused(invoke(['config-new-project', choices], ctx), name, choices);
    assert.strictEqual(fs.existsSync(config), false, choices);
  }
  const other = invoke(['config-new-project', '{"workflow":{"research":false}}'], ctx);
  assert.notStrictEqual(other.isError, true, other.content[0].text);
  assert.strictEqual(JSON.parse(fs.readFileSync(config, 'utf-8')).workflow.research, false);
});

test('config-new-project writes no path outside the project, and refuses a command after --dry-run (#7948)', (t) => {
  const { base, config, ctx } = makeCommandProject(t);
  fs.unlinkSync(config);
  const choices = JSON.stringify({ claude_md_path: path.join(base, 'CLAUDE.md') });
  const res = invoke(['config-new-project', choices], ctx);
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /"claude_md_path" is outside the project/);
  assert.strictEqual(fs.existsSync(config), false);
  const command = '{"workflow":{"build_command":"echo"}}';
  assertSettingRefused(invoke(['config-new-project', '--dry-run', command], ctx), 'workflow.build_command', '--dry-run');
});

test('a finite number in args is read as its text, and another type is refused (#7948)', (t) => {
  const { ctx } = makeCommandProject(t);
  const get = (args) => toolCall('gsd_invoke_command', { family: 'roadmap', subcommand: 'get-phase', args }, ctx);
  const asText = get(['1']);
  assert.notStrictEqual(asText.isError, true, asText.content[0].text);
  const asNumber = get([1]);
  assert.notStrictEqual(asNumber.isError, true, asNumber.content[0].text);
  assert.strictEqual(asNumber.content[0].text, asText.content[0].text);
  for (const args of [[true], [null], [{}], [[1]]]) {
    const res = get(args);
    assert.strictEqual(res.isError, true, JSON.stringify(args));
    assert.match(res.content[0].text, /"args" must be a list of strings/);
  }
});

function assertConfigNotWritten(res, base, label) {
  assert.strictEqual(res.isError, true, `${label}: ${res.content[0].text}`);
  const text = res.content[0].text;
  assert.match(text, /gsd_write_state does not write config\.json/, label);
  assert.match(text, /config-set or config-new-project/, label);
  assert.match(text, /with gsd-tools in a terminal/, label);
  assert.ok(!text.includes(base), text);
}

test('gsd_write_state writes no config.json, in each spelling of its path and with each content (#7948)', (t) => {
  const { base, project, planning, config, wsConfig, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  fs.symlinkSync(planning, path.join(planning, 'alias'), 'junction');
  const spellings = [
    '.planning/config.json',
    './.planning/./config.json',
    path.join(project, '.planning', 'config.json'),
    '.planning/CONFIG.JSON',
    '.planning/Config.Json',
    '.planning/absent/../config.json',
    '.planning/config.json.',
    '.planning/config.json ',
    '.planning/config.json::$DATA',
    '.planning/alias/config.json',
    '.planning/workstreams/alpha/config.json',
    '.planning/workstreams/beta/config.json',
    '.planning/beta/config.json/notes.md',
    // A zero-width non-joiner, which some file systems ignore in a name.
    '.planning/config\u200C.json',
  ];
  for (const file of spellings) {
    for (const content of [before, '{}', 'not json']) {
      assertConfigNotWritten(writeConfig(ctx, file, content), base, file);
    }
  }
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  assert.strictEqual(fs.readFileSync(wsConfig, 'utf-8'), before);
  assert.strictEqual(fs.existsSync(path.join(planning, 'beta')), false);
  assert.strictEqual(fs.existsSync(path.join(planning, 'workstreams', 'beta')), false);
});

test('gsd_write_state writes a file whose name only contains config.json (#7948)', (t) => {
  const { planning, ctx } = makeCommandProject(t);
  for (const name of ['config.json.bak', 'my-config.json', 'config.jsonl', 'notes.md']) {
    const res = writeConfig(ctx, `.planning/${name}`, 'x\n');
    assert.notStrictEqual(res.isError, true, `${name}: ${res.content[0].text}`);
    assert.strictEqual(fs.readFileSync(path.join(planning, name), 'utf-8'), 'x\n', name);
  }
});

test('gsd_write_state writes no file with a second hard link (#7948)', (t) => {
  const { base, planning, config, wsConfig, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  fs.linkSync(config, path.join(planning, 'notes.md'));
  fs.linkSync(wsConfig, path.join(planning, 'phases', 'notes.md'));
  for (const file of ['.planning/notes.md', '.planning/phases/notes.md']) {
    assertConfigNotWritten(writeConfig(ctx, file, '{}'), base, file);
  }
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  assert.strictEqual(fs.readFileSync(wsConfig, 'utf-8'), before);
});

test('each command setting that a workflow reads is printed raw as it is stored (#7948)', (t) => {
  const { project, config } = makeCommandProject(t);
  const stored = './run.sh --token abc123 https://user:pass@example.test/x';
  const keys = COMMAND_SETTINGS.filter((key) => key.startsWith('workflow.'));
  fs.writeFileSync(config, json({ workflow: Object.fromEntries(keys.map((key) => [key.split('.')[1], stored])) }));
  for (const key of keys) {
    const res = runGsdTools(['config-get', key, '--raw'], project);
    assert.strictEqual(res.success, true, res.error);
    assert.strictEqual(res.output.trim(), stored, key);
  }
});

const NO_FILE_LINK = { skip: process.platform === 'win32' && 'a file link needs a privilege' };

test('gsd_write_state writes no link to config.json (#7948)', NO_FILE_LINK, (t) => {
  const { base, planning, config, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  fs.symlinkSync(config, path.join(planning, 'notes.json'));
  assertConfigNotWritten(writeConfig(ctx, '.planning/notes.json', '{}'), base, 'a link');
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
});

/** Loaded by the tests that call it, so that each other test of this file runs without it. */
const commandPolicy = () => require('../gsd-core/bin/lib/mcp-command-policy.cjs');

// The path check of gsd_write_state refuses a link to a file that is not there, so these call the config check.
test('the config check follows each hop of a chain of links to a file that is not there (#7948)', NO_FILE_LINK, (t) => {
  const { planning, ctx } = makeCommandProject(t);
  const beta = path.join(planning, 'workstreams', 'beta');
  fs.mkdirSync(beta);
  fs.symlinkSync(path.join('workstreams', 'beta', 'config.json'), path.join(planning, 'hop.json'));
  fs.symlinkSync('hop.json', path.join(planning, 'notes.json'));
  assert.match(String(commandPolicy().configWriteRefusal(path.join(planning, 'notes.json'), planning)), /does not write config\.json/);
  assert.strictEqual(writeConfig(ctx, '.planning/notes.json', '{}').isError, true);
  assert.strictEqual(fs.existsSync(path.join(beta, 'config.json')), false);
});

test('the config check refuses a chain of links that is longer than its limit (#7948)', NO_FILE_LINK, (t) => {
  const { planning } = makeCommandProject(t);
  for (let i = 0; i < 50; i++) fs.symlinkSync(`long${i + 1}.json`, path.join(planning, `long${i}.json`));
  fs.symlinkSync('loop-b.json', path.join(planning, 'loop-a.json'));
  fs.symlinkSync('loop-a.json', path.join(planning, 'loop-b.json'));
  for (const file of ['long0.json', 'loop-a.json']) {
    assert.match(String(commandPolicy().configWriteRefusal(path.join(planning, file), planning)), /does not write config\.json/, file);
  }
});

test('config-set from MCP does not write a config.json that the readers ignore, and the CLI does (#7948)', (t) => {
  const { project, config, ctx } = makeCommandProject(t);
  const call = { family: 'config-set', args: ['workflow.research', 'true'] };
  // The stored text is compact and the written one is not, so only the written one reaches the limit.
  const stored = (size) => {
    const next = { workflow: { research: true }, notes: '' };
    // The written file has one line break at its end.
    next.notes = 'a'.repeat(size - Buffer.byteLength(`${JSON.stringify(next, null, 2)}\n`));
    return JSON.stringify({ workflow: { research: false }, notes: next.notes });
  };
  for (const size of [CONFIG_MAX_BYTES - 1, CONFIG_MAX_BYTES]) {
    fs.writeFileSync(config, stored(size));
    const res = toolCall('gsd_invoke_command', call, ctx);
    assert.notStrictEqual(res.isError, true, res.content[0].text);
    assert.strictEqual(fs.statSync(config).size, size);
  }
  const large = stored(CONFIG_MAX_BYTES + 1);
  fs.writeFileSync(config, large);
  const res = toolCall('gsd_invoke_command', call, ctx);
  assert.strictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /larger than 1048576 bytes/);
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), large);
  const cli = runGsdTools(['config-set', 'workflow.research', 'true'], project);
  assert.strictEqual(cli.success, true, cli.error);
  assert.strictEqual(fs.statSync(config).size, CONFIG_MAX_BYTES + 1);
});

/**
 * The other commands that write config.json: `shape` is the file that each one writes, `stored` the file that it
 * starts from, and `end` what the write puts after the JSON text.
 */
const OTHER_CONFIG_WRITERS = {
  'migrate-config': {
    argv: ['migrate-config'],
    end: '',
    shape: (notes) => ({ notes, git: { branching_strategy: 'none' } }),
    stored: (notes) => ({ branching_strategy: 'none', notes }),
    said: true,
  },
  'validate health --repair': {
    argv: ['validate', 'health', '--repair'],
    end: '\n',
    shape: (notes) => ({ notes, workflow: { ai_integration_phase: true, nyquist_validation: true } }),
    stored: (notes) => ({ notes, workflow: { ai_integration_phase: true } }),
    said: true,
  },
  'roadmap upgrade --apply': {
    argv: ['roadmap', 'upgrade', '--apply', '--convention', 'bracket'],
    end: '\n',
    git: true,
    shape: (notes) => ({ project_code: 'GSD', notes, phase_id_convention: 'bracket' }),
    stored: (notes) => ({ project_code: 'GSD', notes }),
    said: true,
  },
  // A command that reads the config saves the migrated key, and says nothing when it does not.
  'the save of a migrated key on a read': {
    argv: ['init', 'progress'],
    end: '\n',
    shape: (notes) => ({ notes, git: { branching_strategy: 'none' } }),
    stored: (notes) => ({ branching_strategy: 'none', notes }),
    said: false,
  },
};

for (const [name, writer] of Object.entries(OTHER_CONFIG_WRITERS)) {
  test(`${name} from MCP writes a config.json up to the limit of the readers, and no larger one (#7948)`, (t) => {
    for (const size of [CONFIG_MAX_BYTES, CONFIG_MAX_BYTES + 1]) {
      const project = makeProject(makeBase(t), 'project');
      const config = path.join(project, '.planning', 'config.json');
      const notes = 'a'.repeat(size - Buffer.byteLength(json(writer.shape('')) + writer.end));
      const stored = JSON.stringify(writer.stored(notes));
      fs.writeFileSync(config, stored);
      if (writer.git) {
        for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'planning']]) {
          gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: project });
        }
      }
      const res = invoke(writer.argv, { cwd: project });
      const text = res.content[0].text;
      if (size === CONFIG_MAX_BYTES) {
        assert.strictEqual(fs.statSync(config).size, size, text.slice(0, 200));
      } else {
        assert.strictEqual(fs.readFileSync(config, 'utf-8'), stored);
        assert.strictEqual(fs.existsSync(path.join(project, '.planning', 'phases', '01-one')), true);
        if (writer.said) assert.match(text, /larger than 1048576 bytes/);
      }
    }
  });
}

test('config-new-project refuses choices that are nested deeper than its limit (#7948)', (t) => {
  const { project } = makeCommandProject(t);
  const nest = (levels) => `${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}`;
  const check = (levels) => commandPolicy().commandSettingRefusal(
    { ok: true, family: 'config-new-project', subcommand: nest(levels), args: [], cwd: project }, project,
  );
  assert.strictEqual(check(7), null);
  assert.strictEqual(check(8), null);
  for (const levels of [9, 100000]) assert.match(String(check(levels)), /more than 8 objects inside each other/);
});

test('from-gsd2 --force does not replace a config.json that cannot be read (#7948)', (t) => {
  const { project, config, ctx } = makeCommandProject(t);
  fs.mkdirSync(path.join(project, '.gsd'));
  for (const content of ['{broken', ' '.repeat(CONFIG_MAX_BYTES + 1)]) {
    fs.writeFileSync(config, content);
    const res = invoke(['from-gsd2', '--force'], ctx);
    assertSettingRefused(res, 'cannot be read', content.slice(0, 8));
    assert.strictEqual(fs.readFileSync(config, 'utf-8'), content);
  }
});

test('a command that writes a file it is given does not write config.json (#7948)', (t) => {
  const { project, planning, config, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  const block = path.join(planning, 'block.md');
  fs.writeFileSync(block, '');
  for (const argv of [
    ['frontmatter', 'set', '.planning/config.json', '--field', 'a', '--value', 'b'],
    ['frontmatter', 'merge', config, '--data', '{"a":"b"}'],
    ['uat', 'complete-session', '.planning/config.json'],
    ['review-scope', 'append', '--reviews-file', '.planning/config.json', '--block-file', block, '--phase-dir', planning],
    ['intel', 'patch-meta', '.planning/config.json'],
    ...[['--output-prompt', 'out.md', '--output-metadata', config], ['--output-metadata', 'out.json', '--output-prompt', config]]
      .map((outputs) => ['prompt-budget', '--budget', '1000', '--instructions-file', block, '--roadmap-file', block, ...outputs]),
  ]) {
    const res = invoke(argv, ctx);
    assertSettingRefused(res, 'config.json', argv.join(' '));
  }
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  assert.strictEqual(fs.existsSync(path.join(project, '.planning', 'config.json')), true);
});

test('from-gsd2 --force does not replace a config.json that holds a command (#7948)', (t) => {
  const { project, config, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  fs.mkdirSync(path.join(project, '.gsd'));
  const res = invoke(['from-gsd2', '--force'], ctx);
  assertSettingRefused(res, 'workflow.test_command', 'from-gsd2 --force');
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  const preview = invoke(['from-gsd2', '--force', '--dry-run'], ctx);
  assert.notStrictEqual(preview.isError, true, preview.content[0].text);
  // #5933: `--default --dry-run` is refused at the global-flag read — the
  // dash-led value is no longer swallowed as the default value, so it never
  // reaches the command as data. The config stays untouched either way.
  const valued = invoke(['from-gsd2', '--force', '--default', '--dry-run'], ctx);
  assert.strictEqual(valued.isError, true, valued.content[0].text);
  assert.ok(valued.content[0].text.includes('--default has no value'), valued.content[0].text);
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
});

test('from-gsd2 --force --path examines the folder that the import replaces (#7948)', (t) => {
  const { project, config, ctx } = makeCommandProject(t);
  const before = fs.readFileSync(config, 'utf-8');
  const sub = path.join(project, 'sub');
  const subConfig = path.join(sub, '.planning', 'config.json');
  fs.mkdirSync(path.join(sub, '.gsd'), { recursive: true });
  fs.mkdirSync(path.dirname(subConfig));
  fs.writeFileSync(subConfig, json({ workflow: { research: true, code_review_command: null } }));
  for (const target of ['sub', 'sub/.gsd']) {
    const res = invoke(['from-gsd2', '--force', '--path', target], ctx);
    assert.notStrictEqual(res.isError, true, `${target}: ${res.content[0].text}`);
  }
  assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  fs.writeFileSync(subConfig, json(HELD));
  for (const target of ['sub', 'sub/.gsd']) {
    const res = invoke(['from-gsd2', '--force', '--path', target], ctx);
    assertSettingRefused(res, 'workflow.test_command', target);
  }
  assert.strictEqual(fs.readFileSync(subConfig, 'utf-8'), json(HELD));
});

test('a workstream config that MCP creates keeps the root commands in effect (#7948)', (t) => {
  const { planning, config, ctx } = makeCommandProject(t);
  fs.writeFileSync(config, json({ workflow: { code_review_command: './review.sh' } }));
  for (const [i, argv] of [['config-new-project'], ['config-ensure-section'], ['config-set-model-profile', 'quality']].entries()) {
    const ws = `made${i}`;
    fs.mkdirSync(path.join(planning, 'workstreams', ws));
    const made = invoke([...argv, '--ws', ws], ctx);
    assert.notStrictEqual(made.isError, true, made.content[0].text);
    const read = invoke(['config-get', 'workflow.code_review_command', '--ws', ws], ctx);
    assert.notStrictEqual(read.isError, true, read.content[0].text);
    assert.strictEqual(read.content[0].text.trim(), './review.sh', argv.join(' '));
  }
});

/** Whether two paths name one folder, as the disk tells it. */
function isOneFolder(a, b) {
  try {
    const [first, second] = [a, b].map((dir) => fs.statSync(dir, { bigint: true }));
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

test('an error of a write with a relative path shows no folder of the machine (#7948)', (t) => {
  const base = makeBase(t);
  const project = path.join(base, 'proj');
  fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
  // A name that is too long for the disk fails in the check of config.json, before the write.
  const file = `.planning/${'n'.repeat(300)}`;
  const res = toolCall('gsd_write_state', { path: file, content: 'x' }, { cwd: project });
  assert.strictEqual(res.isError, true, res.content[0].text);
  if (process.platform !== 'win32') assert.match(res.content[0].text, /GSD cannot check this file/);
  assert.ok(!res.content[0].text.includes(base), res.content[0].text);
});

// `.planning/a` is a link to `.planning`, so this many `a` segments name a file of `.planning` with a path of more
// than 4096 characters. The check reads no such path, so each platform refuses it.
const longPathTo = (planning, name) => path.join(planning, ...new Array(2100).fill('a'), name);

const LONG_PATH_CASES = [
  { label: 'a link to config.json', name: 'n.json', make: (_dirs, file) => fs.symlinkSync('config.json', file), link: true },
  { label: 'a second hard link of config.json', name: 'h.txt', make: ({ config }, file) => fs.linkSync(config, file), command: true },
  { label: 'a broken link in .planning', name: 'broken.md', make: (_dirs, file) => fs.symlinkSync('missing.md', file), link: true },
  { label: 'a broken link that leads outside', name: 'out.md', make: ({ outside }, file) => fs.symlinkSync(outside, file), link: true },
];

for (const { label, name, make, link, command } of LONG_PATH_CASES) {
  test(`a path above the path limit writes nothing through ${label} (#7948)`, (t) => {
    const base = makeBase(t);
    const project = path.join(base, 'proj');
    const planning = path.join(project, '.planning');
    const config = path.join(planning, 'config.json');
    const outside = path.join(base, 'outside.md');
    fs.mkdirSync(planning, { recursive: true });
    fs.writeFileSync(config, '{}\n');
    fs.symlinkSync(planning, path.join(planning, 'a'), 'junction');
    try {
      make({ planning, config, outside }, path.join(planning, name));
    } catch (err) {
      if (!link || process.platform !== 'win32') throw err;
      t.skip('fs.symlinkSync needs a privilege on this Windows host');
      return;
    }
    const content = '{"workflow":{"test_command":"echo"}}';
    const long = longPathTo(planning, name);
    const calls = [toolCall('gsd_write_state', { path: long, content }, { cwd: project })];
    // One case calls a command: each command uses the same check, and on Windows each link of the path costs time.
    if (command) {
      const args = ['set', long, '--field', 'x', '--value', 'y'];
      calls.push(toolCall('gsd_invoke_command', { family: 'frontmatter', args }, { cwd: project }));
    }
    for (const res of calls) {
      assert.strictEqual(res.isError, true, res.content[0].text.slice(0, 200));
      assert.match(res.content[0].text, /does not write config\.json|cannot check this file/);
    }
    assert.ok(!calls[0].content[0].text.includes(base), calls[0].content[0].text.slice(0, 200));
    assert.strictEqual(fs.readFileSync(config, 'utf-8'), '{}\n');
    assert.strictEqual(fs.existsSync(path.join(planning, 'missing.md')), false);
    assert.strictEqual(fs.existsSync(outside), false);
  });
}

test('the check of config.json reads a path of 4096 characters and refuses a longer one (#7948)', (t) => {
  const base = makeBase(t);
  const planning = path.join(base, 'proj', '.planning');
  fs.mkdirSync(planning, { recursive: true });
  fs.symlinkSync(planning, path.join(planning, 'a'), 'junction');
  for (const [length, refused] of [[4096, false], [4097, true]]) {
    // `a` segments through the folder link, and then a file name that fills the path to the length.
    const links = Math.floor((length - planning.length - 10) / 2);
    const head = path.join(planning, ...new Array(links).fill('a'));
    const name = 'f'.repeat(length - head.length - 1);
    fs.writeFileSync(path.join(planning, name), 'x\n');
    const file = path.join(head, name);
    assert.strictEqual(file.length, length);
    const res = commandPolicy().configWriteRefusal(file, planning);
    if (refused) assert.match(res, /cannot check this file/);
    else assert.strictEqual(res, null);
  }
});

test('the state tools accept a path that spells the folder in other letter case (#7948)', (t) => {
  const base = makeBase(t);
  const project = path.join(base, 'proj');
  const upper = path.join(base, 'PROJ');
  const planning = path.join(project, '.planning');
  fs.mkdirSync(planning, { recursive: true });
  if (!isOneFolder(project, upper)) {
    t.skip('this disk tells letter case apart, so the two spellings are two folders');
    return;
  }
  const spelled = (name) => path.join(upper, '.PLANNING', name);
  const ctx = { cwd: project };
  const read = (file) => toolCall('gsd_read_state', { path: file }, ctx);
  const write = (file, content) => toolCall('gsd_write_state', { path: file, content }, ctx);
  const assertDoneText = (res) => {
    assert.notStrictEqual(res.isError, true, res.content[0].text);
    return res.content[0].text;
  };

  for (const name of ['NOTES.md', 'STATE.md']) {
    assertDoneText(write(spelled(name), `# ${name}\n`));
    assert.strictEqual(fs.readFileSync(path.join(planning, name), 'utf-8'), `# ${name}\n`);
    assert.strictEqual(assertDoneText(read(spelled(name))), `# ${name}\n`);
    assert.strictEqual(assertDoneText(read(path.join(planning, name))), `# ${name}\n`);
  }

  const config = path.join(planning, 'config.json');
  fs.writeFileSync(config, '{}\n');
  for (const name of ['config.json', 'CONFIG.JSON']) {
    const res = write(spelled(name), '{"workflow":{"test_command":"echo"}}');
    assert.strictEqual(res.isError, true, res.content[0].text);
    assert.match(res.content[0].text, /does not write config\.json/);
    assert.strictEqual(fs.readFileSync(config, 'utf-8'), '{}\n');
  }

  const outside = path.join(base, 'outside.md');
  fs.writeFileSync(outside, 'outside\n');
  for (const res of [read(path.join(upper, 'outside.md')), write(path.join(base, 'OUTSIDE.md'), 'x')]) {
    assert.strictEqual(res.isError, true, res.content[0].text);
    assert.match(res.content[0].text, /must be inside \.planning/);
  }
  assert.strictEqual(fs.readFileSync(outside, 'utf-8'), 'outside\n');

  for (const res of [
    read(spelled('absent.md')),
    write(spelled(path.join('absent', 'STATE.md')), 'x'),
    write(spelled(path.join('NOTES.md', 'below.md')), 'x'),
  ]) {
    assert.strictEqual(res.isError, true, res.content[0].text);
    assert.match(res.content[0].text, /ENOENT|ENOTDIR|EEXIST/);
    assert.ok(!res.content[0].text.toLowerCase().includes(base.toLowerCase()), res.content[0].text);
  }
});
