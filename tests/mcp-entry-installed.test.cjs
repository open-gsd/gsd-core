'use strict';

/**
 * The MCP entry of a global install starts the installed GSD with node, not npx (#7875): npx reads the npm
 * configuration of the folder that the host starts in. An entry that GSD wrote takes the current form at each
 * install; an entry of the user stays. A local install keeps the npx entry, which a shared project can hold.
 */

process.env.GSD_TEST_MODE = '1';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, assertSeamExit } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const {
  configureAntigravityMcpConfig,
  configureOpencodePermissions,
  mergeGsdMcpServerIntoSettings,
} = require('../bin/install.js');
const { isGsdMcpEntry, isGsdMcpServerEntry } = require('../gsd-core/bin/lib/opencode-mcp-entry.cjs');
const { PACKAGE_NAME } = require('../gsd-core/bin/lib/package-identity.cjs');

const NPX_ARGS = ['-y', '-p', PACKAGE_NAME, 'gsd-mcp-server'];
const FLAG = '--no-prompts';
const posix = (p) => p.replace(/\\/g, '/');

// A configuration folder that holds the installed server file.
function configDirWithServer(t) {
  const dir = createTempDir('gsd-mcp-entry-');
  t.after(() => cleanup(dir));
  fs.mkdirSync(path.join(dir, 'gsd-core', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'gsd-core', 'bin', 'gsd-mcp-server.cjs'), '');
  return dir;
}

const serverOf = (dir) => posix(path.join(dir, 'gsd-core', 'bin', 'gsd-mcp-server.cjs'));

function assertNodeRunner(command) {
  assert.match(command, /(^|\/)node(js)?(\.exe)?$/);
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// Each writer: run it over `entry` (undefined: no entry) and give the entry that results, as { argv, entry }.
const WRITERS = {
  opencode(dir, entry, isGlobal) {
    const file = path.join(dir, 'opencode.json');
    writeJson(file, entry === undefined ? {} : { mcp: { gsd: entry } });
    const previous = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    try {
      configureOpencodePermissions(isGlobal, dir);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previous;
    }
    return readJson(file).mcp?.gsd;
  },
  antigravity(dir, entry, isGlobal) {
    const file = path.join(dir, 'mcp_config.json');
    if (entry !== undefined) writeJson(file, { mcpServers: { gsd: entry } });
    configureAntigravityMcpConfig(isGlobal, dir);
    return fs.existsSync(file) ? readJson(file).mcpServers?.gsd : undefined;
  },
  augment(dir, entry, isGlobal) {
    const settings = entry === undefined ? {} : { mcpServers: { gsd: structuredClone(entry) } };
    mergeGsdMcpServerIntoSettings(settings, isGlobal, dir);
    return settings.mcpServers?.gsd;
  },
};

const argvOf = (entry) => (Array.isArray(entry.command) ? entry.command : [entry.command, ...entry.args]);
const npxEntry = (runtime, pkg = PACKAGE_NAME, extra = {}) => {
  const args = ['-y', '-p', pkg, 'gsd-mcp-server'];
  return runtime === 'opencode'
    ? { type: 'local', command: ['npx', ...args, FLAG], enabled: true, ...extra }
    : { command: 'npx', args, ...extra };
};
const flagsOf = (runtime) => (runtime === 'opencode' ? [FLAG] : []);

for (const [runtime, write] of Object.entries(WRITERS)) {
  describe(`the ${runtime} MCP entry`, () => {
    test('a global install writes the installed server', (t) => {
      const dir = configDirWithServer(t);
      const [command, ...rest] = argvOf(write(dir, undefined, true));
      assertNodeRunner(command);
      assert.deepEqual(rest, [serverOf(dir), ...flagsOf(runtime)]);
    });

    test('a global install replaces the npx entry that GSD wrote and keeps the fields of the user', (t) => {
      const dir = configDirWithServer(t);
      const result = write(dir, npxEntry(runtime, `${PACKAGE_NAME}@1.16.0`, { env: { A: '1' }, enabled: false }), true);
      const [command, ...rest] = argvOf(result);
      assertNodeRunner(command);
      assert.deepEqual(rest, [serverOf(dir), ...flagsOf(runtime)]);
      assert.deepEqual(result.env, { A: '1' });
      assert.equal(result.enabled, false);
    });

    test('a global install replaces the installed form of another folder and keeps its flag', (t) => {
      const dir = configDirWithServer(t);
      const argv = ['/old/bin/node', '/old/config/gsd-core/bin/gsd-mcp-server.cjs', FLAG];
      const old = runtime === 'opencode' ? { type: 'local', command: argv } : { command: argv[0], args: argv.slice(1) };
      assert.deepEqual(argvOf(write(dir, old, true)).slice(1), [serverOf(dir), FLAG]);
    });

    test('control: an entry that the user edited stays', (t) => {
      const dir = configDirWithServer(t);
      for (const edited of [
        npxEntry(runtime, 'some-other-package'),
        npxEntry(runtime, `${PACKAGE_NAME}-fork@1.0.0`),
        runtime === 'opencode'
          ? { type: 'local', command: ['npx', ...NPX_ARGS, '--registry=https://r.test'] }
          : { command: 'npx', args: [...NPX_ARGS, '--custom-flag'] },
        runtime === 'opencode'
          ? { type: 'local', command: ['node', '/custom/server.js'] }
          : { command: 'node', args: ['/custom/server.js'] },
      ]) {
        assert.deepEqual(write(dir, edited, true), edited);
      }
    });

    test('a global install without the server file writes no entry', (t) => {
      const dir = createTempDir('gsd-mcp-entry-bare-');
      t.after(() => cleanup(dir));
      assert.equal(write(dir, undefined, true), undefined);
    });

    test('control: a global install without the server file leaves the npx entry', (t) => {
      const dir = createTempDir('gsd-mcp-entry-bare-');
      t.after(() => cleanup(dir));
      assert.deepEqual(write(dir, npxEntry(runtime), true), npxEntry(runtime));
    });

    test('control: a local install writes the npx entry and leaves a pinned one', (t) => {
      const dir = configDirWithServer(t);
      assert.deepEqual(argvOf(write(dir, undefined, false)), ['npx', ...NPX_ARGS, ...flagsOf(runtime)]);
      const pinned = npxEntry(runtime, `${PACKAGE_NAME}@1.16.0`);
      assert.deepEqual(write(dir, pinned, false), pinned);
    });

    test('a local install replaces the installed form with the npx entry', (t) => {
      const dir = configDirWithServer(t);
      const argv = ['/usr/bin/node', '/home/a/gsd-core/bin/gsd-mcp-server.cjs'];
      const old = runtime === 'opencode' ? { type: 'local', command: [...argv, FLAG] } : { command: argv[0], args: argv.slice(1) };
      assert.deepEqual(argvOf(write(dir, old, false)), ['npx', ...NPX_ARGS, ...flagsOf(runtime)]);
    });
  });
}

test('the two ownership checks accept both forms that GSD writes and nothing else', () => {
  const installed = ['C:/n/node.exe', 'C:/Users/a/.augment/gsd-core/bin/gsd-mcp-server.cjs'];
  assert.equal(isGsdMcpServerEntry({ command: installed[0], args: [installed[1]] }), true);
  assert.equal(isGsdMcpEntry({ type: 'local', command: [...installed, FLAG] }), true);
  assert.equal(isGsdMcpServerEntry({ command: 'npx', args: NPX_ARGS }), true);
  for (const argv of [
    ['/bin/deno', installed[1]],
    [installed[0], 'gsd-core/bin/gsd-mcp-server.cjs'],
    [installed[0], '/a/gsd-core/bin/other.cjs'],
    [installed[0], installed[1], '--inspect'],
    ['npx', ...NPX_ARGS, '--custom-flag'],
    // GSD writes the absolute path of node, so a bare or relative one is an entry of the user.
    ['node', installed[1]],
    ['bin/node', installed[1]],
    ['node.exe', installed[1]],
  ]) {
    assert.equal(isGsdMcpServerEntry({ command: argv[0], args: argv.slice(1) }), false, argv.join(' '));
    assert.equal(isGsdMcpEntry({ type: 'local', command: argv }), false, argv.join(' '));
  }
  for (const entry of [undefined, null, [], 'npx', { command: 'npx' }, { command: 'npx', args: [1] }]) {
    assert.equal(isGsdMcpServerEntry(entry), false, JSON.stringify(entry));
  }
});

test('a node binary with a version in its name is node, and another program is not', () => {
  const server = 'C:/Users/a/.augment/gsd-core/bin/gsd-mcp-server.cjs';
  for (const name of ['node22', 'node-22', 'node-v22.1.0', 'node22.exe', 'node-22.exe', 'node-v22.1.0.exe']) {
    assert.equal(isGsdMcpServerEntry({ command: `/opt/bin/${name}`, args: [server] }), true, name);
  }
  for (const name of ['node-foo', 'nodemon', 'node-', 'node-v', 'node22x']) {
    assert.equal(isGsdMcpServerEntry({ command: `/opt/bin/${name}`, args: [server] }), false, name);
  }
});

// OpenCode 2.x reads `mcp.servers.gsd` too, and the user may keep a file with comments.
describe('the opencode entry at mcp.servers.gsd', () => {
  function install(t, text) {
    const dir = configDirWithServer(t);
    const file = path.join(dir, 'opencode.jsonc');
    fs.writeFileSync(file, text);
    const previous = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    try {
      configureOpencodePermissions(true, dir);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previous;
    }
    return { dir, written: fs.readFileSync(file, 'utf8') };
  }
  const oldEntry = JSON.stringify({ type: 'local', command: ['npx', ...NPX_ARGS, FLAG] });
  const jsonc = (entry) => `// head comment\n{\n  "mcp": {\n    // servers comment\n    "servers": { "gsd": ${entry} }\n  }\n}\n`;

  test('control: an install refreshes the GSD entry there and keeps the comments', (t) => {
    const { dir, written } = install(t, jsonc(oldEntry));
    assert.ok(written.includes('// head comment') && written.includes('// servers comment'), written);
    assert.ok(written.includes(JSON.stringify(serverOf(dir))), written);
    assert.ok(!written.includes('"npx"'), written);
  });

  for (const [label, entry] of [
    ['a GSD entry', oldEntry],
    ['an entry of the user', JSON.stringify({ type: 'local', command: ['my-own'] })],
  ]) {
    test(`an install adds no mcp.gsd beside ${label} there`, (t) => {
      const { written } = install(t, jsonc(entry));
      assert.equal(written.split('"gsd":').length - 1, 1, written);
    });
  }
});

for (const [runtime, file] of [['antigravity', 'mcp_config.json'], ['augment', 'settings.json']]) {
  test(`control: uninstall of ${runtime} keeps a gsd entry that the user edited`, (t) => {
    const dir = createTempDir('gsd-mcp-uninstall-');
    t.after(() => cleanup(dir));
    const edited = { command: 'npx', args: [...NPX_ARGS, '--registry=https://r.test'] };
    writeJson(path.join(dir, file), { mcpServers: { gsd: edited } });
    const result = runNode(
      [path.join(__dirname, '..', 'bin', 'install.js'), `--${runtime}`, '--global', '--config-dir', dir, '--uninstall'],
      { cwd: dir, env: isolatedEnv({ home: dir, override: { GSD_TEST_MODE: '' } }) },
    );
    assertSeamExit(assert, result, 0, result.stderr);
    assert.deepEqual(readJson(path.join(dir, file)).mcpServers.gsd, edited);
  });
}

test('the installed server file answers tools/list from a configuration folder', (t) => {
  const dir = createTempDir('gsd-mcp-installed-');
  t.after(() => cleanup(dir));
  fs.cpSync(path.join(__dirname, '..', 'gsd-core'), path.join(dir, 'gsd-core'), { recursive: true });
  const result = runNode([path.join(dir, 'gsd-core', 'bin', 'gsd-mcp-server.cjs')], {
    cwd: dir,
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
  });
  assertSeamExit(assert, result, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout.trim()).result.tools.length > 0);
});
