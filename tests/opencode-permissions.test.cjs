/**
 * Regression tests for OpenCode permission config handling.
 *
 * Ensures the installer does not crash when opencode.json uses the valid
 * top-level string form: "permission": "allow", and that path-specific
 * permissions are written against the actual resolved install directory.
 */

process.env.GSD_TEST_MODE = '1';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { configureOpencodePermissions } = require('../bin/install.js');
const { runNode } = require('./helpers/process-seam.cjs');
const { INSTALL_SCRIPT, installerEnv } = require('./helpers/install-shared.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const envKeys = ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'XDG_CONFIG_HOME'];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

function restoreEnv(snapshot) {
  for (const key of envKeys) {
    if (snapshot[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = snapshot[key];
    }
  }
}

describe('configureOpencodePermissions', () => {
  let configDir;

  beforeEach(() => {
    configDir = createTempDir('gsd-opencode-');
    // A global MCP entry is written only where the installed server file is (#7875).
    fs.mkdirSync(path.join(configDir, 'gsd-core', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'gsd-core', 'bin', 'gsd-mcp-server.cjs'), '');
  });

  afterEach(() => {
    cleanup(configDir);
    restoreEnv(originalEnv);
  });

  // #7517: a `permission` that takes no entries says nothing about the MCP registration, which still runs.
  for (const [permission, warns] of [['allow', false], ['ask', true], [['a'], true]]) {
    test(`keeps a top-level permission of ${JSON.stringify(permission)} and registers mcp.gsd`, (t) => {
      const configPath = path.join(configDir, 'opencode.json');
      fs.writeFileSync(configPath, JSON.stringify({ permission, skills: { paths: ['/tmp/skills'] } }, null, 2) + '\n');
      process.env.OPENCODE_CONFIG_DIR = configDir;
      const log = t.mock.method(console, 'log', () => {});

      configureOpencodePermissions(true, configDir);

      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.deepStrictEqual(config.permission, permission);
      assert.deepStrictEqual(config.skills, { paths: ['/tmp/skills'] });
      assert.ok(config.mcp.gsd);
      const warnings = log.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('"permission"'));
      assert.strictEqual(warnings.length, warns ? 1 : 0, warnings.join('\n'));
      if (typeof permission === 'string' && warns) assert.ok(warnings[0].includes(`"${permission}"`), warnings[0]);
    });
  }

  // #7517: the warning goes to a terminal, so a long permission string is cut and its controls escaped.
  test('cuts and escapes a long permission string in the warning', (t) => {
    const configPath = path.join(configDir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({ permission: `\u001b[31m${'L'.repeat(3000)}` }));
    process.env.OPENCODE_CONFIG_DIR = configDir;
    const log = t.mock.method(console, 'log', () => {});

    configureOpencodePermissions(true, configDir);

    const [warning, ...more] = log.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('"permission"'));
    assert.deepStrictEqual(more, []);
    assert.ok(warning.includes('\\x1b[31m'), warning);
    assert.ok(warning.length < 200, String(warning.length));
  });

  test('adds path-specific read and external_directory permissions for object configs', () => {
    const configPath = path.join(configDir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({ permission: {} }, null, 2) + '\n');
    process.env.OPENCODE_CONFIG_DIR = configDir;

    configureOpencodePermissions(true, configDir);

    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const gsdPath = `${configDir.replace(/\\/g, '/')}/gsd-core/*`;

    assert.strictEqual(config.permission.read[gsdPath], 'allow');
    assert.strictEqual(config.permission.external_directory[gsdPath], 'allow');
  });

  test('registers the companion MCP server (mcp.gsd) for object configs (#1682)', () => {
    const configPath = path.join(configDir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({ permission: {} }, null, 2) + '\n');
    process.env.OPENCODE_CONFIG_DIR = configDir;

    configureOpencodePermissions(true, configDir);

    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const [runner, ...rest] = config.mcp.gsd.command;
    assert.match(runner, /(^|\/)node(js)?(\.exe)?$/);
    assert.deepEqual(rest, [`${configDir.replace(/\\/g, '/')}/gsd-core/bin/gsd-mcp-server.cjs`, '--no-prompts']);
    assert.deepEqual({ ...config.mcp.gsd, command: [] }, { type: 'local', command: [], enabled: true });
  });

  test('does not clobber a user-defined mcp.gsd entry (#1682)', () => {
    const configPath = path.join(configDir, 'opencode.json');
    const userMcp = { type: 'local', command: ['node', '/custom/server.js'], enabled: false };
    fs.writeFileSync(configPath, JSON.stringify({ permission: {}, mcp: { gsd: userMcp } }, null, 2) + '\n');
    process.env.OPENCODE_CONFIG_DIR = configDir;

    configureOpencodePermissions(true, configDir);

    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // User's own mcp.gsd is preserved untouched (Hyrum's Law — non-clobbering).
    assert.deepEqual(config.mcp.gsd, userMcp);
  });

  test('finishInstall passes the REAL resolved config dir to OpenCode permissions (not a hardcoded path)', () => {
    // Behavioral replacement for a source-grep assertion (#3466): spawns the
    // real installer CLI end-to-end (`bin/install.js --opencode --global
    // --config-dir <configDir>`) — the only code path that actually reaches
    // finishInstall's `configureOpencodePermissions(isGlobal, configDir);`
    // call site (the exported `install()` function alone does NOT call
    // finishInstall — only the CLI/installAllRuntimes flow does, and that
    // flow is also where the GSD_TEST_MODE gate on this writer is normally
    // active, so a real spawn — whose env deliberately excludes
    // GSD_TEST_MODE via installerEnv() — is required to exercise it) —
    // then asserts the resulting opencode.json's permission paths are
    // anchored on THAT exact config dir. A hardcoded or stale configDir at
    // the finishInstall call site would write permission paths anchored on
    // the wrong directory (or fail to find/produce opencode.json at all),
    // so this can only pass if the real, per-call configDir reaches
    // configureOpencodePermissions.
    cleanup(path.join(configDir, 'gsd-core')); // the install lays it; an unrecorded server file stops it (#7875)
    const result = runNode(
      [INSTALL_SCRIPT, '--opencode', '--global', '--config-dir', configDir],
      { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS },
    );
    assert.strictEqual(
      result.exitCode, 0,
      `installer must exit 0 for --opencode --global\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
    );

    const configPath = path.join(configDir, 'opencode.json');
    assert.ok(
      fs.existsSync(configPath),
      'finishInstall must write opencode.json into the resolved config dir'
    );
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const gsdPath = `${configDir.replace(/\\/g, '/')}/gsd-core/*`;
    assert.strictEqual(
      config.permission?.read?.[gsdPath], 'allow',
      'finishInstall must call configureOpencodePermissions with the REAL resolved configDir, ' +
      `not a hardcoded path — expected a read permission entry for ${gsdPath}`
    );
    assert.strictEqual(
      config.permission?.external_directory?.[gsdPath], 'allow',
      `expected an external_directory permission entry for ${gsdPath}`
    );
  });
});
