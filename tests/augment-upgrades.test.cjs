'use strict';

/**
 * Augment Code capability UPGRADES — ADR-1239 / #2097 (EoS/augment migration).
 *
 * Mirrors tests/antigravity-upgrades.test.cjs's structure. Augment already
 * shipped as a declarative-CLI host prior to #2097 (nested-skill artifact
 * layout, settings-json hook surface, Claude hook event dialect, dispatch
 * namedDispatch/background/subagentToolkit:'full'), so UPGRADE 1 (dispatch)
 * and UPGRADE 2 (hook-bus) below are REGRESSION locks on that pre-existing
 * wiring, not new capabilities. UPGRADE 3 (MCP companion) IS new: #2097 adds
 * `mergeGsdMcpServerIntoSettings`, registering the GSD companion MCP server
 * inside Augment's own settings.json `mcpServers` block (Augment hosts MCP
 * there, unlike Antigravity's standalone mcp_config.json) — non-destructively
 * appending GSD's own entry while preserving any other user-configured
 * `mcpServers` entries. Uninstall removes only the GSD-owned `gsd` entry.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runNode } = require('./helpers/process-seam.cjs');

const { installRuntimeFixture, installerEnv, INSTALL_SCRIPT } = require('./helpers/install-shared.cjs');
const { cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const {
  mergeGsdMcpServerIntoSettings,
} = require('../bin/install.js');
const { negotiateHostCapabilities } = require('../gsd-core/bin/lib/host-integration.cjs');
const { PACKAGE_NAME } = require('../gsd-core/bin/lib/package-identity.cjs');

const AUGMENT_CAP = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'capabilities', 'augment', 'capability.json'), 'utf8'),
);

// ---------------------------------------------------------------------------
// UPGRADE 1: dispatch — descriptor + negotiation regression lock
// ---------------------------------------------------------------------------

test('capabilities/augment/capability.json declares dispatch.namedDispatch/background/subagentToolkit for full subagent support (UPGRADE 1)', () => {
  const dispatch = AUGMENT_CAP.runtime.hostIntegration.dispatch;
  assert.equal(dispatch.namedDispatch, true);
  assert.equal(dispatch.background, true);
  assert.equal(dispatch.subagentToolkit, 'full');
});

test('negotiateHostCapabilities does NOT flatten dispatch for augment — namedDispatch/background/subagentToolkit survive negotiation (UPGRADE 1)', () => {
  const { effective } = negotiateHostCapabilities(AUGMENT_CAP.runtime.hostIntegration);
  assert.equal(effective.dispatch.namedDispatch, true,
    'documented namedDispatch:true must survive negotiation unflattened');
  assert.equal(effective.dispatch.background, true,
    'documented background:true must survive negotiation unflattened (not capped to false)');
  assert.equal(effective.dispatch.subagentToolkit, 'full',
    'documented subagentToolkit:full must survive negotiation unflattened');
});

// ---------------------------------------------------------------------------
// UPGRADE 2: hook-bus — live install proves the settings.json hook surface
// (SessionStart/PostToolUse/PreToolUse) is actually wired for augment.
// ---------------------------------------------------------------------------

for (const scope of ['global', 'local']) {
  test(`augment --${scope}: settings.json contains GSD's managed hook entries (UPGRADE 2)`, () => {
    const { configDir } = installRuntimeFixture({ runtime: 'augment', scope });

    const settingsPath = path.join(configDir, 'settings.json');
    assert.ok(fs.existsSync(settingsPath), `${settingsPath} must exist`);

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(settings.hooks && typeof settings.hooks === 'object', 'settings.hooks must be an object');

    // Augment's hookEvents dialect is 'claude' (capabilities/augment/capability.json),
    // so it gets the Claude-dialect event names (PostToolUse/PreToolUse), not
    // antigravity's gemini-dialect (AfterTool/BeforeTool).
    assert.ok(Array.isArray(settings.hooks.SessionStart) && settings.hooks.SessionStart.length > 0,
      'settings.hooks.SessionStart must be registered');
    assert.ok(Array.isArray(settings.hooks.PostToolUse) && settings.hooks.PostToolUse.length > 0,
      'settings.hooks.PostToolUse must be registered');
    assert.ok(Array.isArray(settings.hooks.PreToolUse) && settings.hooks.PreToolUse.length > 0,
      'settings.hooks.PreToolUse must be registered');

    const hasGsdCommand = (entries) => entries.some(
      (entry) => entry && Array.isArray(entry.hooks) &&
        entry.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes('gsd-')),
    );
    assert.ok(hasGsdCommand(settings.hooks.SessionStart), 'SessionStart must reference a gsd- managed hook');
    assert.ok(hasGsdCommand(settings.hooks.PostToolUse), 'PostToolUse must reference a gsd- managed hook');
    assert.ok(hasGsdCommand(settings.hooks.PreToolUse), 'PreToolUse must reference a gsd- managed hook');
  });
}

// ---------------------------------------------------------------------------
// UPGRADE 3: MCP companion config — direct-unit idempotency + preservation
// (mirrors antigravity's configureAntigravityMcpConfig unit tests exactly,
// scoped to the in-memory settings object mergeGsdMcpServerIntoSettings mutates).
// ---------------------------------------------------------------------------

test('mergeGsdMcpServerIntoSettings adds mcpServers.gsd with command "npx" and args including gsd-mcp-server + PACKAGE_NAME', () => {
  const settings = {};
  mergeGsdMcpServerIntoSettings(settings);
  assert.ok(settings.mcpServers && settings.mcpServers.gsd, 'mcpServers.gsd must be present');
  assert.equal(settings.mcpServers.gsd.command, 'npx');
  assert.deepEqual(settings.mcpServers.gsd.args, ['-y', '-p', PACKAGE_NAME, 'gsd-mcp-server']);
});

test('mergeGsdMcpServerIntoSettings is idempotent — a second call does not clobber an existing gsd entry', () => {
  const settings = {};
  mergeGsdMcpServerIntoSettings(settings);
  // Simulate a user hand-edit of the gsd entry after install.
  settings.mcpServers.gsd.args.push('--custom-flag');

  mergeGsdMcpServerIntoSettings(settings);

  assert.ok(settings.mcpServers.gsd.args.includes('--custom-flag'),
    "a user-owned gsd override is never clobbered (Hyrum's Law)");
  assert.equal(Object.keys(settings.mcpServers).length, 1, 'exactly one mcpServers entry (gsd)');
});

test('mergeGsdMcpServerIntoSettings preserves a pre-existing unrelated mcpServers entry', () => {
  const settings = {
    mcpServers: {
      'my-own-server': { command: 'my-tool', args: ['--flag'] },
    },
  };
  mergeGsdMcpServerIntoSettings(settings);

  assert.deepEqual(settings.mcpServers['my-own-server'], { command: 'my-tool', args: ['--flag'] });
  assert.ok(settings.mcpServers.gsd);
  assert.equal(Object.keys(settings.mcpServers).length, 2, 'both entries present');
});

// #7517: replacing it with {} lost the user's value.
for (const value of [['not', 'an', 'object'], 'a-string', 7, false]) {
  test(`mergeGsdMcpServerIntoSettings leaves an mcpServers of ${JSON.stringify(value)} as it is`, () => {
    const settings = { mcpServers: structuredClone(value) };
    mergeGsdMcpServerIntoSettings(settings);
    assert.deepEqual(settings, { mcpServers: value });
  });
}

test('mergeGsdMcpServerIntoSettings fills a null mcpServers', () => {
  const settings = { mcpServers: null };
  mergeGsdMcpServerIntoSettings(settings);
  assert.ok(settings.mcpServers.gsd);
});

// #7517: an event list of another kind was replaced on install, and uninstall crashed on it.
test('augment --global uninstall leaves a hooks event that is no list, and succeeds', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7517-unhook-'));
  t.after(() => cleanup(root));
  const text = '{"hooks":{"SessionStart":"x"}}\n';
  fs.writeFileSync(path.join(root, 'settings.json'), text);

  const result = runNode([INSTALL_SCRIPT, '--augment', '--global', '--config-dir', root, '--uninstall'], {
    env: installerEnv(isolatedEnv({ home: root })),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });

  assert.strictEqual(result.exitCode, 0, `uninstall failed: ${result.stderr}`);
  assert.equal(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'), text);
});

/** Run the installer for `runtime` on a config folder whose settings.json holds `text`. */
function installOver(t, runtime, text, extraArgs = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7517-events-'));
  t.after(() => cleanup(root));
  const settingsPath = path.join(root, 'settings.json');
  fs.writeFileSync(settingsPath, text);
  const run = (args) => runNode([INSTALL_SCRIPT, `--${runtime}`, '--global', '--config-dir', root, ...args], {
    env: installerEnv(isolatedEnv({ home: root })),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  const result = run(extraArgs);
  assert.strictEqual(result.exitCode, 0, `install failed: ${result.stderr}`);
  return { result, run, read: () => JSON.parse(fs.readFileSync(settingsPath, 'utf8')) };
}

// #7517: an event value GSD adds to that is no list is replaced, as before, and the line names the key and the kind.
// SubagentStart is registered for qwen and codebuddy only; uninstall takes GSD's entries out of it again.
for (const runtime of ['qwen', 'codebuddy']) {
  test(`${runtime} install replaces a SubagentStart value that is no list, says so, and uninstall removes GSD's entry`, (t) => {
    const { result, run, read } = installOver(t, runtime, '{"hooks":{"SubagentStart":"private-value"}}\n');

    assert.ok(Array.isArray(read().hooks.SubagentStart));
    const lines = result.stdout.split('\n').filter((line) => line.includes('hooks.SubagentStart') && line.includes('a string'));
    assert.strictEqual(lines.length, 1, result.stdout);
    assert.ok(!result.stdout.includes('private-value'), result.stdout);

    assert.strictEqual(run(['--uninstall']).exitCode, 0);
    assert.ok(!JSON.stringify(read().hooks ?? {}).includes('gsd-'), JSON.stringify(read()));
  });
}

// #7517: another runtime's event name is not this install's to judge.
test('claude install registers its hooks beside an AfterTool value that is no list', (t) => {
  const { result, read } = installOver(t, 'claude', '{"hooks":{"AfterTool":"x"}}\n');

  assert.strictEqual(read().hooks.AfterTool, 'x');
  assert.ok(JSON.stringify(read().hooks).includes('gsd-write-guard'), result.stdout);
});

// #7517: under an event GSD never adds to, a user's command that only names a GSD script is not GSD's.
test('uninstall keeps a user command naming a GSD script under events GSD does not add to', (t) => {
  const hooks = Object.fromEntries(['UserPromptSubmit', 'SessionEnd', 'Notification'].map((event) =>
    [event, [{ hooks: [{ type: 'command', command: `sha256sum /opt/audit/gsd-write-guard.js # ${event}` }] }]]));
  const { run, read } = installOver(t, 'claude', JSON.stringify({ hooks }));

  assert.strictEqual(run(['--uninstall']).exitCode, 0);

  assert.deepStrictEqual(read().hooks, hooks);
});

const GUARDS_NOT_REGISTERED = /write and secret-read guards[^\n]*not registered/;

test('claude install over a local settings file that cannot be parsed says the guards are not registered', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7517-local-'));
  t.after(() => cleanup(root));
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), '{oops');

  const result = runNode([INSTALL_SCRIPT, '--claude', '--local'], {
    cwd: root,
    env: installerEnv(isolatedEnv({ home: root })),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });

  assert.strictEqual(result.exitCode, 0, `install failed: ${result.stderr}`);
  assert.match(result.stdout, GUARDS_NOT_REGISTERED);
});

test('claude install over a hooks value that is no object says the guards are not registered and names the key', (t) => {
  const { result, read } = installOver(t, 'claude', '{"hooks":"x"}\n');

  assert.deepStrictEqual(read(), { hooks: 'x' });
  assert.match(result.stdout, /write and secret-read guards[^\n]*not registered[^\n]*`hooks`/);
});

// #7517: a settings.json that cannot be parsed, holds no object, or whose `hooks` is no object, is left as it is, and
// the install says the guards are not registered; a `null` file reads as empty (readSettings).
for (const text of ['["a"]\n', '"str"\n', '7\n', '{oops\n', '{"hooks":"x"}\n', '{"hooks":["a"]}\n', '{"hooks":7}\n']) {
  test(`augment --global install leaves a settings.json holding ${text.trim()} as it is`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7517-settings-'));
    t.after(() => cleanup(root));
    fs.writeFileSync(path.join(root, 'settings.json'), text);

    const result = runNode([INSTALL_SCRIPT, '--augment', '--global', '--config-dir', root], {
      env: installerEnv(isolatedEnv({ home: root })),
      timeoutMs: INSTALL_TIMEOUT_MS,
    });

    assert.strictEqual(result.exitCode, 0, `install failed: ${result.stderr}`);
    assert.equal(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'), text);
    assert.match(result.stdout, GUARDS_NOT_REGISTERED);
  });
}

// ---------------------------------------------------------------------------
// UPGRADE 3: MCP companion config — live install (both scopes) proves the
// end-to-end wiring through finishInstall, not just the unit function.
// ---------------------------------------------------------------------------

for (const scope of ['global', 'local']) {
  test(`augment --${scope}: settings.json registers the gsd MCP companion (UPGRADE 3)`, () => {
    const { configDir } = installRuntimeFixture({ runtime: 'augment', scope });

    const settingsPath = path.join(configDir, 'settings.json');
    assert.ok(fs.existsSync(settingsPath), `${settingsPath} must exist`);

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(settings.mcpServers && settings.mcpServers.gsd, 'mcpServers.gsd must be present');
    // A global install starts the installed server; a local one keeps npx, which a shared project can hold (#7875).
    const { command, args } = settings.mcpServers.gsd;
    if (scope === 'global') {
      assert.match(command, /(^|\/)node(js)?(\.exe)?$/);
      assert.equal(args.length, 1);
      assert.match(args[0], /\/gsd-core\/bin\/gsd-mcp-server\.cjs$/);
      assert.ok(fs.existsSync(args[0]), args[0]);
    } else {
      assert.equal(command, 'npx');
      assert.deepEqual(args, ['-y', '-p', PACKAGE_NAME, 'gsd-mcp-server']);
    }
  });
}

test('augment --global: reinstalling does not duplicate or clobber the gsd MCP companion entry (live-install idempotency)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-augment-mcp-idem-'));
  t.after(() => cleanup(root));

  const args = [INSTALL_SCRIPT, '--augment', '--global', '--config-dir', root];
  const env = installerEnv(isolatedEnv({ home: root }));

  const first = runNode(args, { env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.strictEqual(first.exitCode, 0, `first install failed: ${first.stderr}`);

  const settingsPath = path.join(root, 'settings.json');
  const afterFirst = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.ok(afterFirst.mcpServers.gsd);
  // Simulate a user hand-edit of the gsd entry between installs.
  afterFirst.mcpServers.gsd.args.push('--custom-flag');
  fs.writeFileSync(settingsPath, JSON.stringify(afterFirst, null, 2) + '\n');

  const second = runNode(args, { env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.strictEqual(second.exitCode, 0, `second install failed: ${second.stderr}`);

  const afterSecond = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(Object.keys(afterSecond.mcpServers).length, 1, 'reinstall must not duplicate the gsd entry');
  assert.ok(afterSecond.mcpServers.gsd.args.includes('--custom-flag'),
    "a user-owned gsd override is never clobbered across reinstall (Hyrum's Law)");
});

test('augment --global: installing preserves a pre-existing unrelated mcpServers entry (live-install preservation)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-augment-mcp-preserve-'));
  fs.mkdirSync(root, { recursive: true });
  t.after(() => cleanup(root));

  // Pre-seed settings.json with a user's own MCP server BEFORE install runs.
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
    mcpServers: {
      other: { command: 'my-tool', args: ['--flag'] },
    },
  }, null, 2));

  const args = [INSTALL_SCRIPT, '--augment', '--global', '--config-dir', root];
  const result = runNode(args, {
    env: installerEnv(isolatedEnv({ home: root })),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  assert.strictEqual(result.exitCode, 0, `install failed: ${result.stderr}`);

  const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.mcpServers.other, { command: 'my-tool', args: ['--flag'] },
    "the user's pre-existing mcpServers entry must be preserved");
  assert.ok(settings.mcpServers.gsd, 'the gsd companion entry must also be present');
});

// ---------------------------------------------------------------------------
// Uninstall — symmetric cleanup for the MCP companion entry.
// ---------------------------------------------------------------------------

test('augment --global uninstall removes only the GSD-owned mcpServers.gsd entry, preserving user data', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-augment-uninstall-'));
  t.after(() => cleanup(root));

  const env = installerEnv(isolatedEnv({ home: root }));
  const installArgs = [INSTALL_SCRIPT, '--augment', '--global', '--config-dir', root];
  const installResult = runNode(installArgs, { env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.strictEqual(installResult.exitCode, 0, `install failed: ${installResult.stderr}`);

  // Seed user-owned data alongside GSD's contributions, post-install.
  const settingsPath = path.join(root, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  settings.mcpServers['my-own-server'] = { command: 'my-tool', args: [] };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');

  const uninstallArgs = [INSTALL_SCRIPT, '--augment', '--global', '--config-dir', root, '--uninstall'];
  const uninstallResult = runNode(uninstallArgs, { env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.strictEqual(uninstallResult.exitCode, 0, `uninstall failed: ${uninstallResult.stderr}`);

  const settingsAfter = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(settingsAfter.mcpServers && settingsAfter.mcpServers.gsd, undefined, 'gsd MCP entry removed');
  assert.deepEqual(settingsAfter.mcpServers['my-own-server'], { command: 'my-tool', args: [] },
    'user MCP server preserved');
});
