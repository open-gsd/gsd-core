'use strict';

/**
 * opencode-plugin-adapter.test.cjs — unit + integration coverage for the
 * OpenCode native plugin adapter (.opencode/plugins/gsd-core.js, issue #1914).
 *
 * The adapter bridges OpenCode's plugin event bus onto GSD's existing hook
 * scripts by spawning them as subprocesses. These tests exercise it WITHOUT a
 * live OpenCode runtime by:
 *   1. Unit-testing the pure translation helpers exposed on `_internals`.
 *   2. Building a temp "install" layout (hooks/ with deterministic STUB hooks +
 *      gsd-core/ + plugins/gsd-core.js) and driving the plugin's returned
 *      handlers directly, asserting the real spawn bridge maps block/advisory/
 *      allow correctly and that REPO_ROOT resolves to the payload dir.
 *
 * Cross-platform note: filesystem-failure paths are not exercised here; the
 * adapter's own error handling swallows spawn failures by design (a broken hook
 * must never break a tool call). A MISSING hook script likewise never breaks
 * the tool call, but since #2305 it warns loudly (once per hook file) — a
 * silently-absent guard script was exactly how every Kilo guard no-opped.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('os');
const { cleanup } = require('./helpers.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ADAPTER_SRC = path.join(__dirname, '..', '.opencode', 'plugins', 'gsd-core.js');

// ---------------------------------------------------------------------------
// Pure-helper unit tests (no filesystem / no spawn)
// ---------------------------------------------------------------------------

// Test-only helpers hang off the exported `server` function (see adapter export
// note) so they never appear as top-level exports the OpenCode loader iterates.
const _internals = require(ADAPTER_SRC).server._internals;

// Faithful emulation of OpenCode's loader: `getServerPlugin` accepts a bare
// function OR an object with a `.server` function, else the loader THROWS.
function getServerPlugin(entry) {
  if (typeof entry === 'function') return entry;
  if (entry && typeof entry === 'object' && typeof entry.server === 'function') return entry.server;
  return null;
}
// Emulate the loader loop: `for (const entry of Object.values(mod)) { … throw if null }`.
function loaderExtract(mod) {
  const servers = [];
  for (const entry of Object.values(mod)) {
    const s = getServerPlugin(entry);
    if (!s) throw new TypeError('Plugin export is not a function');
    servers.push(s);
  }
  return servers;
}

test('export survives the loader loop as raw CommonJS (require)', () => {
  const mod = require(ADAPTER_SRC);
  // `id` must be readable for identity/dedup...
  assert.equal(mod.id, 'gsd-core');
  // ...but NON-ENUMERABLE so it never lands in Object.values (would throw).
  assert.ok(!Object.keys(mod).includes('id'), 'id must be non-enumerable');
  const servers = loaderExtract(mod); // must not throw
  assert.equal(servers.length, 1);
  assert.equal(typeof servers[0], 'function');
  // Internals hang off the server fn, never as a sibling top-level export.
  assert.equal(mod._internals, undefined);
  assert.equal(typeof mod.server._internals, 'object');
});

test('export survives the loader loop as an ESM/Bun namespace (default + synthesized)', () => {
  const raw = require(ADAPTER_SRC);
  // Worst-case ESM interop: default plus any lexer-synthesized named exports.
  // Because module.exports is assigned from a variable, only `default` is
  // realistically synthesized — but assert robustness even if `server` leaks.
  for (const ns of [{ default: raw }, { default: raw, server: raw.server }]) {
    assert.doesNotThrow(() => loaderExtract(ns), `loader threw on namespace ${Object.keys(ns)}`);
  }
});

// #6054: dev-preferences is written at run time and has no command file to list.
test('both plugins rewrite every shipped command name, the one without a command file too', () => {
  for (const host of ['.opencode', '.kilo']) {
    const { rewriteContent } = require(path.join(__dirname, '..', host, 'plugins', 'gsd-core.js')).server._internals;
    assert.equal(rewriteContent('run /gsd:dev-preferences then /gsd:quick'), 'run /gsd-dev-preferences then /gsd-quick', host);
  }
});

test('mapToolName maps OpenCode tool names to Claude names', () => {
  assert.equal(_internals.mapToolName('read'), 'Read');
  assert.equal(_internals.mapToolName('write'), 'Write');
  assert.equal(_internals.mapToolName('edit'), 'Edit');
  assert.equal(_internals.mapToolName('bash'), 'Bash');
  assert.equal(_internals.mapToolName('grep'), 'Grep');
  assert.equal(_internals.mapToolName('apply_patch'), 'MultiEdit');
  assert.equal(_internals.mapToolName('webfetch'), 'WebFetch');
  // Unknown tools pass through unchanged; empty is empty.
  assert.equal(_internals.mapToolName('mystery'), 'mystery');
  assert.equal(_internals.mapToolName(''), '');
});

test('mapToolInput normalizes camelCase + snake_case arg keys', () => {
  const out = _internals.mapToolInput({
    filePath: '/a/b.txt',
    oldString: 'x',
    newString: 'y',
    command: 'ls',
    url: 'http://e',
  });
  assert.deepEqual(out, {
    file_path: '/a/b.txt',
    old_string: 'x',
    new_string: 'y',
    command: 'ls',
    url: 'http://e',
  });
  // path/file_path aliases also resolve to file_path.
  assert.equal(_internals.mapToolInput({ path: '/p' }).file_path, '/p');
  // #4221: OpenCode's grep `include` (and a literal `glob`) reach the secret
  // read guard as Claude's `glob`.
  assert.equal(_internals.mapToolInput({ include: '.env*' }).glob, '.env*');
  assert.equal(_internals.mapToolInput({ glob: '**/*.ts' }).glob, '**/*.ts');
  assert.equal('glob' in _internals.mapToolInput({ command: 'ls' }), false);
  assert.deepEqual(_internals.mapToolInput(null), {});
});

test('parseFrontmatter splits frontmatter and body', () => {
  const { frontmatter, body } = _internals.parseFrontmatter(
    '---\ndescription: A command\nmode: primary\n---\nHello body\n',
  );
  assert.equal(frontmatter.description, 'A command');
  assert.equal(frontmatter.mode, 'primary');
  assert.equal(body, 'Hello body\n');
  // No frontmatter → whole content is body.
  const plain = _internals.parseFrontmatter('just text');
  assert.deepEqual(plain.frontmatter, {});
  assert.equal(plain.body, 'just text');
});

test('handleHookResult: block decision throws with the hook reason', () => {
  assert.throws(
    () => _internals.handleHookResult(
      { stdout: JSON.stringify({ decision: 'block', reason: 'blocked!' }), exitCode: 0 },
    ),
    /blocked!/,
  );
});

test('handleHookResult: exit code 2 is a hard block even without JSON', () => {
  assert.throws(
    () => _internals.handleHookResult({ stdout: '', exitCode: 2 }),
    /Blocked by GSD hook/,
  );
});

test('handleHookResult: advisory sets metadata + does not throw', () => {
  const output = {};
  assert.doesNotThrow(() =>
    _internals.handleHookResult(
      { stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'heads up' } }), exitCode: 0 },
      output,
    ),
  );
  assert.deepEqual(output.metadata._gsdAdvisory, ['heads up']);
});

test('handleHookResult: multiple advisories accumulate (no clobber)', () => {
  // A single tool call runs several advisory hooks in sequence; each must be
  // preserved, not overwritten by the next.
  const output = {};
  const advise = (ctx) =>
    _internals.handleHookResult(
      { stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: ctx } }), exitCode: 0 },
      output,
    );
  advise('prompt-guard note');
  advise('read-guard note');
  advise('workflow-guard note');
  assert.deepEqual(output.metadata._gsdAdvisory, [
    'prompt-guard note',
    'read-guard note',
    'workflow-guard note',
  ]);
});

test('handleHookResult: silent allow is a no-op', () => {
  const output = {};
  assert.doesNotThrow(() => _internals.handleHookResult({ stdout: '', exitCode: 0 }, output));
  assert.deepEqual(output, {});
});

// ---------------------------------------------------------------------------
// Integration: drive the plugin against a temp install layout with STUB hooks
// ---------------------------------------------------------------------------

// Build a self-contained payload dir: <root>/hooks/<stub>.js, <root>/gsd-core/,
// and <root>/plugins/gsd-core.js (a copy of the adapter). Returns the loaded
// plugin module for that layout. Each stub hook echoes a fixed JSON verdict.
function buildInstalledLayout(t, stubHooks) {
  // realpath so `root` matches Node's realpath-resolved __dirname inside the
  // copied plugin (macOS /var → /private/var symlink would otherwise diverge).
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-plugin-')));
  t.after(() => cleanup(root));

  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'gsd-core', 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });

  for (const [name, jsBody] of Object.entries(stubHooks)) {
    fs.writeFileSync(path.join(root, 'hooks', name), jsBody);
  }

  // Copy the real adapter into the payload's plugins/ dir so REPO_ROOT resolves
  // to `root` via the walk-up probe (root has both hooks/ and gsd-core/).
  const dest = path.join(root, 'plugins', 'gsd-core.js');
  fs.copyFileSync(ADAPTER_SRC, dest);
  // Fresh module instance (bypass require cache — each layout is distinct).
  delete require.cache[require.resolve(dest)];
  const mod = require(dest);
  return { root, mod };
}

// A stub hook that reads stdin (ignored) and prints the given verdict JSON.
function stubHook(verdictJson, exitCode = 0) {
  return `
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  process.stdout.write(${JSON.stringify(verdictJson)});
  process.exit(${exitCode});
});
process.stdin.on('error',()=>process.exit(${exitCode}));
if(process.stdin.isTTY){process.stdout.write(${JSON.stringify(verdictJson)});process.exit(${exitCode});}
`;
}

test('REPO_ROOT resolves to the payload dir in an installed layout', (t) => {
  const { root, mod } = buildInstalledLayout(t, {});
  assert.equal(mod.server._internals.REPO_ROOT, fs.realpathSync(root));
  // No source commands/gsd/ present → treated as installed (not package) tree.
  assert.equal(mod.server._internals.IS_PACKAGE_TREE, false);
});

test('tool.execute.before: a blocking hook aborts the tool call (throws)', async (t) => {
  const { mod } = buildInstalledLayout(t, {
    'gsd-prompt-guard.js': stubHook(JSON.stringify({ decision: 'block', reason: 'injection detected' })),
  });
  const handlers = await mod.server({ directory: process.cwd() });
  await assert.rejects(
    () => handlers['tool.execute.before'](
      { tool: 'write' },
      { args: { filePath: '/proj/.planning/x.md', content: 'evil' } },
    ),
    /injection detected/,
  );
});

test('tool.execute.before: a silent hook allows the tool call (no throw)', async (t) => {
  const { mod } = buildInstalledLayout(t, {
    'gsd-prompt-guard.js': stubHook(''),
    'gsd-read-guard.js': stubHook(''),
    'gsd-worktree-path-guard.js': stubHook(''),
    'gsd-workflow-guard.js': stubHook(''),
  });
  const handlers = await mod.server({ directory: process.cwd() });
  await assert.doesNotReject(() =>
    handlers['tool.execute.before'](
      { tool: 'write' },
      { args: { filePath: '/proj/notes.md', content: 'ok' } },
    ),
  );
});

test('tool.execute.before: the secret read guard blocks a Bash read of .env (#4221)', async (t) => {
  const { mod } = buildInstalledLayout(t, {
    'gsd-workflow-guard.js': stubHook(''),
    'gsd-secret-read-guard.js': stubHook(JSON.stringify({ decision: 'block', code: 'secret-read', reason: 'secret read denied' }), 2),
  });
  const handlers = await mod.server({ directory: process.cwd() });
  await assert.rejects(
    () => handlers['tool.execute.before']({ tool: 'bash' }, { args: { command: 'cat .env' } }),
    /secret read denied/,
  );
});

test('tool.execute.before: the secret read guard blocks a grep with a secret path (#4221)', async (t) => {
  const { mod } = buildInstalledLayout(t, {
    'gsd-secret-read-guard.js': stubHook(JSON.stringify({ decision: 'block', code: 'secret-read', reason: 'secret grep denied' }), 2),
  });
  const handlers = await mod.server({ directory: process.cwd() });
  await assert.rejects(
    () => handlers['tool.execute.before']({ tool: 'grep' }, { args: { pattern: 'KEY', path: '/p/.env' } }),
    /secret grep denied/,
  );
});

test('tool.execute.before: the secret read guard is dispatched for read, not for write (#4221)', async (t) => {
  const { mod } = buildInstalledLayout(t, {
    'gsd-prompt-guard.js': stubHook(''),
    'gsd-read-guard.js': stubHook(''),
    'gsd-worktree-path-guard.js': stubHook(''),
    'gsd-workflow-guard.js': stubHook(''),
    'gsd-write-guard.js': stubHook(''),
    'gsd-secret-read-guard.js': stubHook(JSON.stringify({ decision: 'block', code: 'secret-read', reason: 'secret read denied' }), 2),
  });
  const handlers = await mod.server({ directory: process.cwd() });
  await assert.rejects(
    () => handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/.env' } }),
    /secret read denied/,
  );
  await assert.doesNotReject(() =>
    handlers['tool.execute.before']({ tool: 'write' }, { args: { filePath: '/p/.env', content: 'X=1' } }),
  );
});

test('tool.execute.after: Read content rewriting maps ~/.claude/gsd-core paths', async (t) => {
  const { root, mod } = buildInstalledLayout(t, {
    'gsd-read-injection-scanner.js': stubHook(''),
  });
  const handlers = await mod.server({ directory: process.cwd() });
  // A file under the payload's gsd-core/workflows is a GSD-managed file, so its
  // Read output is rewritten (canonical ~/.claude/gsd-core/ → real payload path).
  const managed = path.join(root, 'gsd-core', 'workflows', 'x.md');
  const output = { output: 'see ~/.claude/gsd-core/references/foo.md for details' };
  await handlers['tool.execute.after']({ tool: 'read', args: { filePath: managed } }, output);
  // The adapter rewrites `~/.claude/gsd-core/` → `${GSD_CORE}/`, where GSD_CORE
  // is `path.join(root, 'gsd-core')` (OS-native separators). Assert with a plain
  // string include, NOT a RegExp built from a path — on Windows the backslashes
  // in the path would be interpreted as regex escapes and never match.
  const expected = path.join(root, 'gsd-core') + '/references/foo.md';
  assert.ok(
    output.output.includes(expected),
    `expected rewritten path "${expected}" in output: ${output.output}`,
  );
  assert.ok(
    !output.output.includes('~/.claude/gsd-core/'),
    'canonical ~/.claude/gsd-core/ prefix must be rewritten away',
  );
});

test('missing hook script warns loudly but still allows (never breaks the tool call, #2305)', async (t) => {
  // No hook stubs written at all → every runHook finds no file → allow, but
  // each absent guard script must be warned about (once per hook file): a
  // silently-missing guard is how #2305 no-opped every Kilo guard.
  const { mod } = buildInstalledLayout(t, {});
  const warnings = [];
  const realConsoleError = console.error;
  t.after(() => { console.error = realConsoleError; });
  console.error = (...args) => { warnings.push(args.join(' ')); };
  const handlers = await mod.server({ directory: process.cwd() });
  await assert.doesNotReject(() =>
    handlers['tool.execute.before'](
      { tool: 'edit' },
      { args: { filePath: '/proj/a.md', old_string: 'a', new_string: 'b' } },
    ),
  );
  const missingWarnings = warnings.filter((w) => w.includes('hook script missing'));
  assert.ok(missingWarnings.length > 0, 'a missing guard script must be warned about');
  // Warn-once: driving a second identical tool call must not re-warn.
  const warnedOnce = missingWarnings.length;
  await assert.doesNotReject(() =>
    handlers['tool.execute.before'](
      { tool: 'edit' },
      { args: { filePath: '/proj/a.md', old_string: 'a', new_string: 'b' } },
    ),
  );
  assert.equal(
    warnings.filter((w) => w.includes('hook script missing')).length,
    warnedOnce,
    'the missing-hook warning fires once per hook file, not once per tool call',
  );
});

test('config hook is a no-op in installed (non-package) layout', async (t) => {
  const { mod } = buildInstalledLayout(t, {});
  const handlers = await mod.server({ directory: process.cwd() });
  const config = {};
  await handlers.config(config);
  // No commands/agents/skills registered — native file copy owns that surface.
  assert.deepEqual(config, {});
});

// ---------------------------------------------------------------------------
// Session lifecycle + opencode-subset surface parity (#1682 Slice 1b/c)
// ---------------------------------------------------------------------------

test('session.idle event is handled (no-op sentinel) without throwing', async (t) => {
  const { mod } = buildInstalledLayout(t, {});
  const handlers = await mod.server({ directory: process.cwd() });
  // session.idle ↔ Claude Stop lifecycle point; recognized no-op today.
  await assert.doesNotReject(() => handlers.event({ event: { type: 'session.idle' } }));
});

test('experimental.session.compacting injects the GSD state breadcrumb', async (t) => {
  const { mod } = buildInstalledLayout(t, { 'gsd-context-monitor.js': stubHook('') });
  const handlers = await mod.server({ directory: process.cwd() });
  // Compaction fires only with an active session; session.created sets it.
  await handlers.event({
    event: { type: 'session.created', properties: { info: { id: 's1', directory: process.cwd() } } },
  });
  const output = {};
  await handlers['experimental.session.compacting']({}, output);
  assert.ok(Array.isArray(output.context) && output.context.length > 0, 'compaction injects a GSD breadcrumb');
  assert.ok(output.context.some((c) => /GSD/.test(c)), 'breadcrumb is GSD-tagged');
});

test('plugin implements the full declared opencode extension-event surface (Claude parity — #1943)', async (t) => {
  const { extensionEventSurfaceFor } = require('../gsd-core/bin/lib/host-integration.cjs');
  const surface = extensionEventSurfaceFor('opencode');
  assert.ok(surface, 'opencode is a consumed extensionEvents dialect (non-null surface)');
  // The engine — not the host bus — owns workflow-phase sequencing on this host.
  assert.ok(!surface.some((e) => /plan:|verify:|ship:/.test(e)),
    'opencode extension events include no workflow-phase events');

  const { mod } = buildInstalledLayout(t, {});
  const handlers = await mod.server({ directory: process.cwd() });
  // Tool + compaction events are top-level handler keys.
  for (const ev of ['tool.execute.before', 'tool.execute.after', 'experimental.session.compacting']) {
    assert.equal(typeof handlers[ev], 'function', `plugin exposes a handler for ${ev}`);
  }
  // Session/file events dispatch through the `event` handler.
  assert.equal(typeof handlers.event, 'function', 'plugin exposes an event dispatcher');
  // Every declared surface event resolves to a plugin handler. Session /
  // permission / error events dispatch through the `event` handler (not
  // top-level handler keys). #2087 added permission.asked/replied + session.error.
  const EVENT_DISPATCHED = new Set([
    'session.created', 'session.idle', 'file.edited',
    'permission.asked', 'permission.replied', 'session.error',
  ]);
  for (const ev of surface) {
    const covered = typeof handlers[ev] === 'function' || EVENT_DISPATCHED.has(ev);
    assert.ok(covered, `plugin covers opencode extension event: ${ev}`);
  }
});

// ---------------------------------------------------------------------------
// Installer integration: copy → manifest → uninstall (real bin/install.js)
// ---------------------------------------------------------------------------

test('installer copies plugin as .js, records it in the manifest, and removes it on uninstall', (t) => {
  const { runNode } = require('./helpers/process-seam.cjs');
  const installer = path.join(__dirname, '..', 'bin', 'install.js');
  const cfg = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-install-')));
  t.after(() => cleanup(cfg));

  const run = (args) => {
    const result = runNode([installer, '--opencode', '--global', '--config-dir', cfg, ...args], {
      timeoutMs: INSTALL_TIMEOUT_MS,
      // #3156: sandbox HOME — the installer writes <home>/.gsd/defaults.json via
      // os.homedir() directly, which no env scrub can reach. See installSpawnEnv.
      env: require('./helpers.cjs').installSpawnEnv(),
    });
    result.status = result.exitCode;
    return result;
  };

  // Install
  const install = run([]);
  assert.equal(install.status, 0, `install failed: ${install.stderr}`);

  const pluginPath = path.join(cfg, 'plugins', 'gsd-core.js');
  assert.ok(fs.existsSync(pluginPath), 'plugin must land at plugins/gsd-core.js (matches OpenCode {plugin,plugins}/*.{ts,js} glob)');
  assert.ok(!fs.existsSync(path.join(cfg, 'plugins', 'gsd-core.cjs')), 'must NOT ship a .cjs (never auto-discovered)');

  // Manifest records the plugin for drift/uninstall accounting.
  const manifest = JSON.parse(fs.readFileSync(path.join(cfg, 'gsd-file-manifest.json'), 'utf8'));
  assert.ok(manifest.files['plugins/gsd-core.js'], 'manifest must track plugins/gsd-core.js');

  // The installed plugin loads and resolves REPO_ROOT to the config dir.
  delete require.cache[require.resolve(pluginPath)];
  const installed = require(pluginPath);
  assert.equal(installed.id, 'gsd-core');
  assert.equal(installed.server._internals.REPO_ROOT, cfg);
  assert.equal(installed.server._internals.IS_PACKAGE_TREE, false);

  // Uninstall removes the plugin and prunes the (now empty) plugins/ dir.
  const uninstall = run(['--uninstall']);
  assert.equal(uninstall.status, 0, `uninstall failed: ${uninstall.stderr}`);
  assert.ok(!fs.existsSync(pluginPath), 'plugin must be removed on uninstall');
  assert.ok(!fs.existsSync(path.join(cfg, 'plugins')), 'empty plugins/ dir must be pruned');
});

// ---------------------------------------------------------------------------
// #2697: context-monitor subprocess is skipped in-process when context_warnings
// is disabled, instead of paying a full Node boot inside the child only to exit.
// The plugin destructures spawnSync at require-time, so we intercept by
// monkeypatching require('child_process').spawnSync BEFORE loading the copied
// plugin, recording every spawn's argv. Restore in t.after.
// ---------------------------------------------------------------------------

/**
 * Build an installed layout, intercept spawnSync, and return { handlers, spawns, projectDir }.
 * `planningConfig` (object|null) is written to <projectDir>/.planning/config.json; null = absent.
 */
async function buildLayoutWithSpawnTrace(t, { stubHooks, planningConfig }) {
  const cp = require('node:child_process');
  const spawns = [];
  const realSpawnSync = cp.spawnSync;
  // IMPORTANT: the plugin destructures spawnSync at require-time
  // (`const { spawnSync } = require("child_process")`), so the patch MUST be in
  // place BEFORE buildInstalledLayout requires the copied plugin, or the plugin
  // captures the original spawnSync and our trace records nothing.
  cp.spawnSync = (...args) => {
    spawns.push(args);
    // Return an allow/no-op result so the adapter's handleHookResult path completes.
    return { stdout: '', status: 0, signal: null };
  };
  t.after(() => { cp.spawnSync = realSpawnSync; });

  const { mod } = buildInstalledLayout(t, stubHooks || {});

  // Project dir is the cwd the plugin reads config from (currentCwd).
  const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-proj-')));
  t.after(() => cleanup(projectDir));
  if (planningConfig !== null) {
    fs.mkdirSync(path.join(projectDir, '.planning'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.planning', 'config.json'),
      JSON.stringify(planningConfig),
    );
  }

  const handlers = await mod.server({ directory: projectDir });
  // Establish an active session — the context-monitor dispatch is gated on
  // currentSessionId, which session.created populates. Without this the gate
  // short-circuits on the first operand (null) and the toggle is never reached,
  // making the "disabled" assertions pass vacuously and the "enabled" ones fail.
  await handlers.event({
    event: { type: 'session.created', properties: { info: { id: 's1', directory: projectDir } } },
  });
  return { handlers, spawns, projectDir };
}

function spawnTargetedMonitor(spawns) {
  return spawns.some((a) => {
    const argv = a[1];
    return Array.isArray(argv) && argv.some((s) => String(s).includes('gsd-context-monitor.js'));
  });
}

test('#2697: context-monitor subprocess is skipped when context_warnings is disabled', async (t) => {
  const { handlers, spawns } = await buildLayoutWithSpawnTrace(t, {
    stubHooks: { 'gsd-context-monitor.js': stubHook('') },
    planningConfig: { hooks: { context_warnings: false } },
  });
  // Bash is a non-Read tool → reaches the context-monitor dispatch.
  await handlers['tool.execute.after']({ tool: 'bash', args: { command: 'echo hi' } }, {});
  assert.ok(
    !spawnTargetedMonitor(spawns),
    `context-monitor spawn must be skipped when context_warnings:false; spawn argvs: ${JSON.stringify(spawns)}`,
  );
});

test('#2697: context-monitor subprocess still runs when config is absent (default enabled)', async (t) => {
  const { handlers, spawns } = await buildLayoutWithSpawnTrace(t, {
    stubHooks: { 'gsd-context-monitor.js': stubHook('') },
    planningConfig: null,
  });
  await handlers['tool.execute.after']({ tool: 'bash', args: { command: 'echo hi' } }, {});
  assert.ok(
    spawnTargetedMonitor(spawns),
    'context-monitor spawn must still occur when the config toggle is absent (default = enabled)',
  );
});

test('#2697: context-monitor subprocess runs when context_warnings explicitly true', async (t) => {
  const { handlers, spawns } = await buildLayoutWithSpawnTrace(t, {
    stubHooks: { 'gsd-context-monitor.js': stubHook('') },
    planningConfig: { hooks: { context_warnings: true } },
  });
  await handlers['tool.execute.after']({ tool: 'bash', args: { command: 'echo hi' } }, {});
  assert.ok(
    spawnTargetedMonitor(spawns),
    'context-monitor spawn must occur when context_warnings is explicitly true',
  );
});

test('#2697: context-monitor subprocess runs when config.json is unparseable (defaults enabled)', async (t) => {
  const cp = require('node:child_process');
  const spawns = [];
  const realSpawnSync = cp.spawnSync;
  // Patch BEFORE requiring the plugin (it destructures spawnSync at require-time).
  cp.spawnSync = (...args) => { spawns.push(args); return { stdout: '', status: 0, signal: null }; };
  t.after(() => { cp.spawnSync = realSpawnSync; });

  const { mod } = buildInstalledLayout(t, { 'gsd-context-monitor.js': stubHook('') });
  const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-proj-')));
  t.after(() => cleanup(projectDir));
  fs.mkdirSync(path.join(projectDir, '.planning'), { recursive: true });
  // Malformed JSON → the in-process check must treat it as "enabled" (Postel: conservative).
  fs.writeFileSync(path.join(projectDir, '.planning', 'config.json'), '{ not valid json');

  const handlers = await mod.server({ directory: projectDir });
  // Establish an active session (the dispatch is gated on currentSessionId).
  await handlers.event({
    event: { type: 'session.created', properties: { info: { id: 's1', directory: projectDir } } },
  });
  await handlers['tool.execute.after']({ tool: 'bash', args: { command: 'echo hi' } }, {});
  assert.ok(
    spawnTargetedMonitor(spawns),
    'context-monitor spawn must occur when config.json is unparseable (defaults = enabled)',
  );
});

test('#2697: context-monitor skipped for Write when context_warnings disabled (not Bash-specific)', async (t) => {
  const { handlers, spawns } = await buildLayoutWithSpawnTrace(t, {
    stubHooks: { 'gsd-context-monitor.js': stubHook('') },
    planningConfig: { hooks: { context_warnings: false } },
  });
  // Write reaches context-monitor dispatch (non-Read); the guard hooks run before it
  // via tool.execute.before, not here, so the after-handler only hits the monitor.
  await handlers['tool.execute.after'](
    { tool: 'write', args: { filePath: '/proj/a.md', content: 'x' } },
    {},
  );
  assert.ok(
    !spawnTargetedMonitor(spawns),
    `context-monitor spawn must be skipped for Write when context_warnings:false; spawn argvs: ${JSON.stringify(spawns)}`,
  );
});

// ---------------------------------------------------------------------------
// OpenCode 2.x entrypoint (ADR-5331 D2, epic #5331 Phase 1 #5337) and hook runtime (#4849)
// ---------------------------------------------------------------------------

// Minimal stand-in for the 2.x plugin context: records the hooks the plugin registers.
function fakeV2Ctx() {
  const hooks = {};
  const ctx = {
    tool: { hook: async (name, fn) => { hooks[`tool.${name}`] = fn; } },
    shell: { hook: async (name, fn) => { hooks[`shell.${name}`] = fn; } },
    session: { hook: async (name, fn) => { hooks[`session.${name}`] = fn; } },
    event: { subscribe: () => (async function* () {})() },
  };
  return { ctx, hooks };
}

test('2.x entrypoint: exports a non-enumerable setup next to server and a non-enumerable id', async (t) => {
  const { mod } = buildInstalledLayout(t, {});
  assert.equal(typeof mod.setup, 'function');
  assert.deepEqual(Object.keys(mod), ['server']);
  assert.equal(loaderExtract(mod).length, 1);
});

test('2.x entrypoint: setup is inert when handed a 1.x-shaped context', async (t) => {
  const { mod } = buildInstalledLayout(t, {});
  assert.equal(await mod.setup({ directory: process.cwd() }), undefined);
  assert.equal(await mod.setup(undefined), undefined);
});

test('2.x entrypoint: execute.before blocks a secret read via the 2.x `shell` tool id', async (t) => {
  const { mod } = buildInstalledLayout(t, {
    'gsd-workflow-guard.js': stubHook(''),
    'gsd-secret-read-guard.js': stubHook(JSON.stringify({ decision: 'block', code: 'secret-read', reason: 'secret read denied' }), 2),
  });
  const { ctx, hooks } = fakeV2Ctx();
  await mod.setup(ctx);
  assert.deepEqual(Object.keys(hooks).sort(), ['session.compaction', 'session.context', 'shell.create.before', 'tool.execute.after', 'tool.execute.before']);
  await assert.rejects(() => hooks['tool.execute.before']({ tool: 'shell', input: { command: 'cat .env' } }), /secret read denied/);
});

test('2.x entrypoint: execute.before applies the Read path rewrite to the 2.x input object in place', async (t) => {
  const { mod, root } = buildInstalledLayout(t, {});
  const { ctx, hooks } = fakeV2Ctx();
  await mod.setup(ctx);
  const input = { path: '~/.claude/gsd-core/workflows/x.md' };
  await hooks['tool.execute.before']({ tool: 'read', input });
  assert.equal(input.path, path.join(root, 'gsd-core') + '/workflows/x.md');
});

test('2.x tool ids map onto the Claude tool names the guards key on', async (t) => {
  const { mod } = buildInstalledLayout(t, {});
  const { mapToolName } = mod.server._internals;
  assert.equal(mapToolName('shell'), 'Bash');
  assert.equal(mapToolName('patch'), 'MultiEdit');
  assert.equal(mapToolName('subagent'), 'Task');
});

test('hook runtime: a non-JS host executable never runs the hook; node from PATH does (#4849)', async (t) => {
  const savedExec = process.execPath;
  const savedEnv = process.env.GSD_HOOK_RUNTIME;
  delete process.env.GSD_HOOK_RUNTIME;
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...savedPlatform, value: 'linux' });
  t.after(() => {
    Object.defineProperty(process, 'platform', savedPlatform);
    Object.defineProperty(process, 'execPath', { value: savedExec, configurable: true, writable: true });
    if (savedEnv === undefined) delete process.env.GSD_HOOK_RUNTIME; else process.env.GSD_HOOK_RUNTIME = savedEnv;
  });
  const { handlers, spawns } = await buildLayoutWithSpawnTrace(t, {
    stubHooks: { 'gsd-secret-read-guard.js': stubHook('') },
    planningConfig: null,
  });
  const secretSpawnRuntime = () => {
    const s = spawns.filter((a) => String(a[1][0]).endsWith('gsd-secret-read-guard.js'));
    return s.length ? s[s.length - 1][0] : null;
  };
  Object.defineProperty(process, 'execPath', { value: '/opt/opencode/bin/opencode', configurable: true, writable: true });
  await handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } });
  assert.equal(secretSpawnRuntime(), 'node');

  process.env.GSD_HOOK_RUNTIME = '/custom/node';
  await handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } });
  assert.equal(secretSpawnRuntime(), '/custom/node');

  delete process.env.GSD_HOOK_RUNTIME;
  Object.defineProperty(process, 'execPath', { value: '/usr/local/bin/node', configurable: true, writable: true });
  await handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } });
  assert.equal(secretSpawnRuntime(), '/usr/local/bin/node');
});

test('2.x entrypoint: a 2.x session.created event (data.sessionID, location.directory) drives the SessionStart hooks', async (t) => {
  const trace = path.join(os.tmpdir(), `gsd-oc-evt-${process.pid}-${Date.now()}.json`);
  t.after(() => cleanup(trace));
  const recorder = `
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  require('fs').appendFileSync(${JSON.stringify(trace)}, d + '\\n');
});`;
  const { mod } = buildInstalledLayout(t, { 'gsd-ensure-canonical-path.js': recorder, 'gsd-check-update.js': stubHook('') });
  const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-evtproj-')));
  t.after(() => cleanup(projDir));
  const { ctx } = fakeV2Ctx();
  ctx.event.subscribe = () => (async function* () {
    yield { type: 'session.created', data: { sessionID: 'ses_1' }, location: { directory: projDir } };
  })();
  await mod.setup(ctx);
  for (let i = 0; i < 100 && !fs.existsSync(trace); i++) await new Promise((r) => setImmediate(r));
  assert.ok(fs.existsSync(trace), 'SessionStart hook never ran');
  const payload = JSON.parse(fs.readFileSync(trace, 'utf8'));
  assert.equal(payload.session_id, 'ses_1');
  assert.equal(payload.cwd, projDir);
});

test('2.x entrypoint: shell.create.before sets GSD_DIR on the 2.x env object', async (t) => {
  const { mod, root } = buildInstalledLayout(t, {});
  const { ctx, hooks } = fakeV2Ctx();
  await mod.setup(ctx);
  const e = { command: 'echo', env: {} };
  await hooks['shell.create.before'](e);
  assert.equal(e.env.GSD_DIR, path.join(root, 'gsd-core'));
});

test('2.x entrypoint: compaction adds the GSD breadcrumb to the 2.x system array', async (t) => {
  const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-cmp-')));
  t.after(() => cleanup(projDir));
  const { mod } = buildInstalledLayout(t, { 'gsd-context-monitor.js': stubHook(''), 'gsd-ensure-canonical-path.js': stubHook(''), 'gsd-check-update.js': stubHook('') });
  const { ctx, hooks } = fakeV2Ctx();
  ctx.event.subscribe = () => (async function* () {
    yield { type: 'session.created', data: { sessionID: 'ses_9' }, location: { directory: projDir } };
  })();
  await mod.setup(ctx);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  const e = { sessionID: 'ses_9', system: [{ type: 'text', text: 'base' }], messages: [] };
  await hooks['session.compaction'](e);
  assert.equal(e.system.length, 2);
  assert.deepEqual(e.system[1].type, 'text');
  assert.match(e.system[1].text, /ses_9/);
});

test('2.x entrypoint: a completed write to .planning/config.json drives the config reload hook (2.x has no file.edited)', async (t) => {
  const trace = path.join(os.tmpdir(), `gsd-oc-cfg-${process.pid}-${Date.now()}.json`);
  t.after(() => cleanup(trace));
  const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-cfgproj-')));
  t.after(() => cleanup(projDir));
  const recorder = `
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{require('fs').writeFileSync(${JSON.stringify(trace)}, d);});`;
  const { mod } = buildInstalledLayout(t, { 'gsd-config-reload.js': recorder, 'gsd-context-monitor.js': stubHook('') });
  const { ctx, hooks } = fakeV2Ctx();
  await mod.setup(ctx);
  const file = path.join(projDir, '.planning', 'config.json');
  const result = { content: [{ type: 'text', text: 'ok' }] };
  await hooks['tool.execute.after']({ tool: 'write', status: 'completed', input: { path: file }, result });
  assert.ok(fs.existsSync(trace), 'config reload hook never ran');
  assert.equal(JSON.parse(fs.readFileSync(trace, 'utf8')).hook_event_name, 'FileChanged');
});

// ---------------------------------------------------------------------------
// #7966: on Windows a hook starts only by a full program path.
// ---------------------------------------------------------------------------

const KILO_SRC = path.join(__dirname, '..', '.kilo', 'plugins', 'gsd-core.js');

const TUI_SRC = path.join(__dirname, '..', '.opencode', 'plugins', 'gsd-statusline', 'tui.tsx');

/**
 * Load the terminal-client plugin of an installed layout: tui.tsx is transpiled beside a stub of the
 * host's `@opencode/plugin/tui`. `refresh(directory)` runs one status line refresh and gives its text.
 */
async function loadStatusline(t) {
  const ts = require('typescript');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-oc-tui-')));
  t.after(() => cleanup(root));
  const host = path.join(root, 'node_modules', '@opencode', 'plugin');
  for (const dir of [host, path.join(root, 'plugins', 'gsd-statusline'), path.join(root, 'hooks'), path.join(root, 'proj', '.planning')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(host, 'package.json'), JSON.stringify({ type: 'module', exports: { './tui': './tui.js' } }));
  fs.writeFileSync(path.join(host, 'tui.js'), 'export const Plugin = { define: (plugin) => plugin };\n');
  fs.writeFileSync(path.join(root, 'hooks', 'gsd-statusline.js'), '');
  const { outputText } = ts.transpileModule(fs.readFileSync(TUI_SRC, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  });
  const file = path.join(root, 'plugins', 'gsd-statusline', 'tui.mjs');
  fs.writeFileSync(file, outputText);
  const plugin = (await import(require('node:url').pathToFileURL(file).href)).default;
  const proj = path.join(root, 'proj');
  return () => {
    const state = { text: 'unset' };
    const stop = plugin.setup({
      location: { directory: proj },
      storage: { memory: () => [state, (change) => change(state)] },
      ui: { model: { current: () => undefined }, slot: () => undefined },
    });
    stop();
    return state.text;
  };
}

/**
 * The program the status line starts for a value of GSD_HOOK_RUNTIME, or null when it starts none,
 * in the shape of the other resolvers.
 */
function statuslineResolver(refresh) {
  return (value, env, platform, exists) => {
    const cp = require('node:child_process');
    const { syncBuiltinESMExports } = require('node:module');
    const realExecFile = cp.execFile;
    const realStat = fs.statSync;
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const saved = ['PATH', 'Path', 'GSD_HOOK_RUNTIME'].map((k) => [k, process.env[k]]);
    const set = (entries) => {
      for (const [k, v] of entries) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    const started = [];
    let text;
    try {
      cp.execFile = (program, args, options, done) => {
        started.push(program);
        done(null, 'line\n');
        return { stdin: { end() {} } };
      };
      fs.statSync = (f) => ({ isFile: () => exists(f) });
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
      set([['PATH', undefined], ['Path', env.Path], ['GSD_HOOK_RUNTIME', value]]);
      text = refresh();
    } finally {
      cp.execFile = realExecFile;
      fs.statSync = realStat;
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', realPlatform);
      set(saved);
    }
    assert.equal(text, started.length ? 'line' : '', 'no program gives an empty line');
    return started.length ? started[0] : null;
  };
}

test('#7966 the Pi, OpenCode, Kilo and status line resolvers give the same answers', async (t) => {
  const resolvers = {
    statusline: statuslineResolver(await loadStatusline(t)),
    pi: require('../pi/gsd.cjs')._internals.resolveHookProgram,
    opencode: _internals.resolveHookProgram,
    kilo: require(KILO_SRC).server._internals.resolveHookProgram,
  };
  const onPath = new Set(['C:\\node\\node.exe', '\\\\srv\\bin\\bash.exe', 'rel\\bash.exe']);
  const exists = (f) => onPath.has(f);
  const env = { Path: '\\\\srv\\bin;rel;C:\\node' };
  const rows = [
    ['win32', 'node', 'C:\\node\\node.exe'],
    ['win32', 'node.EXE', 'C:\\node\\node.exe'],
    ['win32', 'bash', null],
    ['win32', 'C:\\t\\node.exe', 'C:\\t\\node.exe'],
    ['win32', '\\\\srv\\s\\node.exe', '\\\\srv\\s\\node.exe'],
    ['win32', '\\x\\node.exe', null],
    ['win32', 'C:node.exe', null],
    ['win32', '.\\node.exe', null],
    ['win32', 'sub\\node.exe', null],
    ['linux', 'node', 'node'],
    ['darwin', './node', './node'],
    ['linux', '/usr/bin/node', '/usr/bin/node'],
  ];
  for (const [name, resolve] of Object.entries(resolvers)) {
    for (const [platform, value, want] of rows) {
      assert.equal(resolve(value, env, platform, exists), want, `${name}: ${platform} ${value}`);
    }
  }

  const quoted = new Set(['C:\\Program Files\\nodejs\\node.exe', 'C:\\a;b\\node.exe', 'rel\\node.exe', 'C:\\node\\node.exe']);
  const pathRows = [
    ['"C:\\Program Files\\nodejs"', 'C:\\Program Files\\nodejs\\node.exe'],
    ['rel;"C:\\a;b";C:\\node', 'C:\\a;b\\node.exe'],
    ['"rel"', null],
    ['"C:\\node', null],
    ['"C:\\open;C:\\node', 'C:\\node\\node.exe'],
  ];
  for (const [name, resolve] of Object.entries(resolvers)) {
    for (const [value, want] of pathRows) {
      assert.equal(resolve('node', { Path: value }, 'win32', (f) => quoted.has(f)), want, `${name}: Path ${value}`);
    }
  }

  // Without GSD_HOOK_RUNTIME the status line takes `node` from PATH, not the executable of the host.
  assert.equal(resolvers.statusline(undefined, env, 'win32', exists), 'C:\\node\\node.exe');
  assert.equal(resolvers.statusline(undefined, env, 'linux', exists), 'node');
});

/**
 * Load a copy of a plugin as on Windows with an empty PATH: spawnSync is recorded and not run
 * (it answers `spawnResult`), and console.error is collected.
 */
function windowsLayout(t, src, stubHooks, env, spawnResult = { stdout: '', status: 0, signal: null }) {
  const cp = require('node:child_process');
  const realSpawnSync = cp.spawnSync;
  const realError = console.error;
  const realExec = process.execPath;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const values = { PATH: '', Path: undefined, GSD_HOOK_RUNTIME: undefined, GSD_HOOK_SHELL: undefined, ...env };
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const set = (next) => {
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const spawns = [];
  const lines = [];
  t.after(() => {
    cp.spawnSync = realSpawnSync;
    console.error = realError;
    Object.defineProperty(process, 'execPath', { value: realExec, configurable: true, writable: true });
    Object.defineProperty(process, 'platform', realPlatform);
    set(saved);
  });

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-plugin-win-')));
  t.after(() => cleanup(root));
  for (const dir of ['hooks', 'gsd-core', 'plugins', 'proj/.planning']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const name of stubHooks) fs.writeFileSync(path.join(root, 'hooks', name), '');
  const proj = path.join(root, 'proj');
  fs.writeFileSync(path.join(proj, '.planning', 'config.json'), JSON.stringify({ hooks: { community: true } }));
  const dest = path.join(root, 'plugins', 'gsd-core.js');
  fs.copyFileSync(src, dest);

  cp.spawnSync = (...args) => {
    spawns.push(args);
    return typeof spawnResult === 'function' ? spawnResult() : spawnResult;
  };
  delete require.cache[require.resolve(dest)];
  const mod = require(dest);
  Object.defineProperty(process, 'execPath', { value: '/opt/opencode/bin/opencode', configurable: true, writable: true });
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
  set(values);
  console.error = (...args) => { lines.push(args.join(' ')); };
  return { mod, proj, spawns, lines };
}

for (const [name, src] of [['OpenCode', ADAPTER_SRC], ['Kilo', KILO_SRC]]) {
  test(`#7966 ${name}: with no node on PATH a guard does not start, is reported once for each hook, and the call continues`, async (t) => {
    const hooks = ['gsd-secret-read-guard.js'];
    const { mod, proj, spawns, lines } = windowsLayout(t, src, hooks, {});
    const handlers = await mod.server({ directory: proj });
    for (let i = 0; i < 2; i += 1) await handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } });
    assert.equal(spawns.length, 0);
    const reports = lines.filter((l) => l.includes('no full program path was found'));
    assert.equal(reports.length, 1, lines.join('\n'));
    assert.match(reports[0], /gsd-secret-read-guard\.js/);
  });
}

for (const [name, src] of [['OpenCode', ADAPTER_SRC], ['Kilo', KILO_SRC]]) {
  test(`${name}: a hook runtime that fails to start is named in the report (#4849)`, async (t) => {
    const runtime = 'C:\\custom\\node.exe';
    const failed = { error: { code: 'ENOENT' }, status: null, signal: null };
    const { mod, proj, lines } = windowsLayout(t, src, ['gsd-secret-read-guard.js'], { GSD_HOOK_RUNTIME: runtime }, failed);
    const handlers = await mod.server({ directory: proj });
    await handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } });
    const report = lines.find((l) => l.includes('cannot start hook runtime'));
    assert.ok(report && report.includes(`'${runtime}' (ENOENT)`), lines.join('\n'));
  });
}

/** A fresh copy of the Pi extension: it takes the spawnSync that is in place now. */
function freshPi(t) {
  const file = require.resolve('../pi/gsd.cjs');
  const cached = require.cache[file];
  t.after(() => { require.cache[file] = cached; });
  delete require.cache[file];
  return require(file)._internals;
}

// The one table of the three bridges: what a spawn result gives as a hook result.
const SPAWN_CODES = ['EPIPE', 'EOF', 'ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EUNKNOWNCODE'];
const PRINTED_BLOCK = '{"decision":"block","reason":"printed before the stop"}';
const signalOf = (code, status) => (status === null && (code === 'ETIMEDOUT' || code === 'ENOBUFS') ? 'SIGTERM' : null);
const SPAWN_ROWS = [
  ...SPAWN_CODES.flatMap((code) => [null, 0, 2].map((status) => ({ code, status, signal: signalOf(code, status), stdout: 'out' }))),
  ...SPAWN_CODES.map((code) => ({ code, status: null, signal: signalOf(code, null), stdout: PRINTED_BLOCK })),
  { code: null, status: 0, signal: null, stdout: 'out' },
  { code: null, status: 2, signal: null, stdout: 'out' },
  { code: null, status: null, signal: 'SIGTERM', stdout: 'out' },
  { code: null, status: null, signal: 'SIGKILL', stdout: 'out' },
  { code: null, status: null, signal: 'SIGABRT', stdout: 'out' },
  { code: null, status: null, signal: 'SIGKILL', stdout: PRINTED_BLOCK },
  { code: 'EPIPE', status: null, signal: 'SIGTERM', stdout: 'out' },
  // A status other than 0 and 2 is no answer (1 is a crash), with and without the time limit.
  ...[1, 143].flatMap((status) => ['ETIMEDOUT', null].flatMap((code) => ['out', PRINTED_BLOCK].map(
    (stdout) => ({ code, status, signal: code ? 'SIGTERM' : null, stdout })))),
  { code: 'ETIMEDOUT', status: 0, signal: 'SIGTERM', stdout: PRINTED_BLOCK },
  // A time limit with no process id is still a time limit, not a failure to start.
  { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM', stdout: 'out', noPid: true },
  { code: 'EUNKNOWNCODE', status: null, signal: 'SIGTERM', stdout: 'out', noPid: true },
];

/** The program did not start: spawnSync gives no process id. */
const didNotStart = (code) => code === 'ENOENT';

/**
 * An answer is a status 2, a status 0 with no time limit, or a printed block. `report` is null for an
 * answer, 'start', or the cause of a check that is not complete.
 */
function expectedHookResult({ code, status, signal, stdout }) {
  if (code === 'ENOBUFS') return { overflow: true, exitCode: 2, timedOut: false, report: null };
  const timedOut = code === 'ETIMEDOUT' || signal === 'SIGTERM';
  const want = { stdout, exitCode: status ?? 0, timedOut };
  if (status === 2 || (status === 0 && !timedOut) || stdout === PRINTED_BLOCK) return { ...want, report: null };
  let report = code || `signal ${signal}`;
  if (code === 'ETIMEDOUT') report = 'the time limit';
  else if (status !== null && !timedOut) report = `exit status ${status}`;
  if (status === null && !timedOut && didNotStart(code)) report = 'start';
  return { ...want, report };
}

const didNotFinish = (hook, cause) => `[gsd-core] hook ${hook} did not finish (${cause}), so its check is not complete.`;

const pluginRunner = (name) => (mod) => mod.server._internals[name];
for (const [bridge, src, load, hook, report] of [
  ['Pi', ADAPTER_SRC, (mod, t) => freshPi(t).runHook, 'gsd-secret-read-guard.js', /cannot run hook gsd-secret-read-guard\.js/],
  ['Pi shell', ADAPTER_SRC, (mod, t) => freshPi(t).runShellHook, 'gsd-validate-commit.sh', /cannot run hook gsd-validate-commit\.sh/],
  ['OpenCode', ADAPTER_SRC, pluginRunner('runHook'), 'gsd-secret-read-guard.js', /cannot start hook runtime/],
  ['OpenCode shell', ADAPTER_SRC, pluginRunner('runShellHook'), 'gsd-validate-commit.sh', /cannot run hook gsd-validate-commit\.sh/],
  ['Kilo', KILO_SRC, pluginRunner('runHook'), 'gsd-secret-read-guard.js', /cannot start hook runtime/],
]) {
  for (const row of SPAWN_ROWS) {
    test(`#7966 ${bridge}: error ${row.code}, status ${row.status}, signal ${row.signal}${row.stdout === PRINTED_BLOCK ? ', printed block' : ''}${row.noPid ? ', no pid' : ''}`, (t) => {
      const pid = row.noPid || didNotStart(row.code) ? 0 : 42;
      const spawned = { error: row.code ? { code: row.code } : undefined, pid, status: row.status, signal: row.signal, stdout: `${row.stdout}\n` };
      const env = { GSD_HOOK_RUNTIME: 'C:\\custom\\node.exe', GSD_HOOK_SHELL: 'C:\\custom\\bash.exe' };
      const { mod, proj, spawns, lines } = windowsLayout(t, src, [hook], env, spawned);
      const run = load(mod, t);
      const results = [run(hook, {}, { cwd: proj }), run(hook, {}, { cwd: proj })];
      assert.equal(spawns.length, 2);
      const { overflow, report: cause, ...want } = expectedHookResult(row);
      for (const got of results) {
        if (overflow) {
          const { decision, reason } = JSON.parse(got.stdout);
          assert.equal(decision, 'block');
          assert.match(reason, /more output than GSD will read/);
          assert.deepEqual({ exitCode: got.exitCode, timedOut: got.timedOut }, want);
        } else {
          assert.deepEqual(got, want);
        }
      }
      assert.equal(lines.length, cause ? 1 : 0, lines.join('\n'));
      if (cause === 'start') assert.match(lines[0], report);
      else if (cause) assert.equal(lines[0], didNotFinish(hook, cause));
    });
  }

  for (const [label, spawned, cause] of [
    ['a time limit that the caller shows is not reported', { error: { code: 'ETIMEDOUT' }, pid: 42, status: null, signal: 'SIGTERM', stdout: '' }, null],
    ['a crash is reported also when the caller shows a time limit', { pid: 42, status: 1, signal: null, stdout: '' }, 'exit status 1'],
  ]) {
    test(`#7966 ${bridge}: ${label}`, (t) => {
      const env = { GSD_HOOK_RUNTIME: 'C:\\custom\\node.exe', GSD_HOOK_SHELL: 'C:\\custom\\bash.exe' };
      const { mod, proj, lines } = windowsLayout(t, src, [hook], env, spawned);
      load(mod, t)(hook, {}, { cwd: proj, callerShowsTimeout: true });
      assert.deepEqual(lines, cause ? [didNotFinish(hook, cause)] : []);
    });
  }

  for (const [label, payload, thrown, cause] of [
    ['a payload that cannot be written as JSON', { size: 1n }, null, 'the call could not be made'],
    ['a spawnSync that throws with a code', {}, Object.assign(new Error('private text'), { code: 'EMFILE' }), 'EMFILE'],
  ]) {
    test(`#7966 ${bridge}: ${label} is no answer, reported one time`, (t) => {
      const env = { GSD_HOOK_RUNTIME: 'C:\\custom\\node.exe', GSD_HOOK_SHELL: 'C:\\custom\\bash.exe' };
      const spawned = thrown ? () => { throw thrown; } : undefined;
      const { mod, proj, lines } = windowsLayout(t, src, [hook], env, spawned);
      const run = load(mod, t);
      for (let i = 0; i < 2; i += 1) assert.deepEqual(run(hook, payload, { cwd: proj }), { stdout: '', exitCode: 0, timedOut: false });
      assert.deepEqual(lines, [didNotFinish(hook, cause)]);
    });
  }
}

/** A hook that reached the time limit, as spawnSync gives it. */
const TIMED_OUT = { error: { code: 'ETIMEDOUT' }, pid: 42, status: null, signal: 'SIGTERM', stdout: '' };
const NODE_ENV = { GSD_HOOK_RUNTIME: 'C:\\custom\\node.exe' };

for (const [name, src] of [['OpenCode', ADAPTER_SRC], ['Kilo', KILO_SRC]]) {
  for (const [label, spawned] of [['with no status', TIMED_OUT], ['beside a status 0', { ...TIMED_OUT, status: 0 }]]) {
    test(`#7966 ${name}: a secret read guard that reaches the time limit ${label} refuses the call`, async (t) => {
      const { mod, proj, lines } = windowsLayout(t, src, ['gsd-secret-read-guard.js'], NODE_ENV, spawned);
      const handlers = await mod.server({ directory: proj });
      await assert.rejects(
        () => handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } }),
        { message: 'gsd-secret-read-guard.js timed out, so the call is refused.' },
      );
      // The refusal carries the reason: no report stands beside it.
      assert.deepEqual(lines.filter((l) => l.includes('gsd-secret-read-guard.js') && l.includes('did not finish')), []);
    });
  }

  for (const [when, hook, event, tool] of [
    ['before', 'gsd-prompt-guard.js', 'tool.execute.before', 'write'],
    ['after', 'gsd-read-injection-scanner.js', 'tool.execute.after', 'read'],
  ]) {
    test(`#7966 ${name}: another guard that reaches the time limit ${when} the tool lets the call continue, with one report`, async (t) => {
      const { mod, proj, spawns, lines } = windowsLayout(t, src, [hook], NODE_ENV, TIMED_OUT);
      const handlers = await mod.server({ directory: proj });
      const args = { filePath: '/p/a.txt', content: 'x' };
      for (let i = 0; i < 2; i += 1) await handlers[event]({ tool, args }, { args, output: 'text' });
      assert.equal(spawns.length, 2);
      assert.deepEqual(lines.filter((l) => l.includes(hook) && l.includes('did not finish')), [didNotFinish(hook, 'the time limit')]);
    });
  }
}

// The path rewrite of a read: a `.claude/gsd-core/` path is sent to the installed gsd-core.
for (const [name, src] of [['OpenCode', ADAPTER_SRC], ['Kilo', KILO_SRC]]) {
  const long = 'a/'.repeat(200000);
  for (const [label, filePath, rest] of [
    ['home form', '~/.claude/gsd-core/workflows/a.md', 'workflows/a.md'],
    ['absolute path', '/home/u/.claude/gsd-core/references/b.md', 'references/b.md'],
    ['two occurrences, the last one counts', '/a/.claude/gsd-core/x/.claude/gsd-core/t.md', 't.md'],
    ['a folder name that only starts alike', '/a/.claude/gsd-core-old/t.md', null],
    ['a folder without the dot', '/a/claude/gsd-core/t.md', null],
    ['a line break before the folder name', '/a\nb/.claude/gsd-core/t.md', null],
    // Tests do not measure time: this row only guards against a run that is very slow.
    ['400,000 characters with no match', long, null],
  ]) {
    test(`#7966 ${name}: read path rewrite, ${label}`, async (t) => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-plugin-read-')));
      t.after(() => cleanup(root));
      for (const dir of ['hooks', 'gsd-core', 'plugins']) fs.mkdirSync(path.join(root, dir));
      const dest = path.join(root, 'plugins', 'gsd-core.js');
      fs.copyFileSync(src, dest);
      const realError = console.error;
      t.after(() => { console.error = realError; });
      console.error = () => {};
      const handlers = await require(dest).server({ directory: root });
      const args = { filePath };
      await handlers['tool.execute.before']({ tool: 'read' }, { args });
      const want = rest === null ? filePath : `${path.join(root, 'gsd-core')}/${rest}`;
      assert.ok(args.filePath === want, `${args.filePath.slice(0, 200)} !== ${want.slice(0, 200)}`);
    });
  }
}

// A real hook process on each side of the output limit.
for (const [name, src] of [['OpenCode', ADAPTER_SRC], ['Kilo', KILO_SRC]]) {
  for (const [size, delta] of [['limit-1', -1], ['limit', 0], ['limit+1', 1]]) {
    test(`#7966 ${name}: guard output at ${size} of the buffer`, async (t) => {
      const bytes = require('../pi/gsd.cjs')._internals.HOOK_MAX_BUFFER + delta;
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-plugin-big-')));
      t.after(() => cleanup(root));
      for (const dir of ['hooks', 'gsd-core', 'plugins']) fs.mkdirSync(path.join(root, dir));
      fs.writeFileSync(path.join(root, 'hooks', 'gsd-secret-read-guard.js'),
        `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('x'.repeat(${bytes})));`);
      const dest = path.join(root, 'plugins', 'gsd-core.js');
      fs.copyFileSync(src, dest);
      const mod = require(dest);
      const handlers = await mod.server({ directory: root });
      const call = () => handlers['tool.execute.before']({ tool: 'read' }, { args: { filePath: '/p/a.txt' } });
      if (delta > 0) await assert.rejects(call, /more output than GSD will read/);
      else await assert.doesNotReject(call);
    });
  }
}

for (const [name, src, hook, tool, env, remedy] of [
  ['OpenCode', ADAPTER_SRC, 'gsd-secret-read-guard.js', 'read', {}, 'Install Node.js or set GSD_HOOK_RUNTIME to a full path.'],
  ['Kilo', KILO_SRC, 'gsd-secret-read-guard.js', 'read', {}, 'Install Node.js or set GSD_HOOK_RUNTIME to a full path.'],
  ['OpenCode shell', ADAPTER_SRC, 'gsd-validate-commit.sh', 'bash', {}, 'Install bash or set GSD_HOOK_SHELL to a full path.'],
]) {
  test(`#7966 ${name}: the report for a missing program names the remedy`, async (t) => {
    const { mod, proj, lines } = windowsLayout(t, src, [hook], env);
    const handlers = await mod.server({ directory: proj });
    await handlers['tool.execute.before']({ tool }, { args: { filePath: '/p/a.txt', command: 'ls', workdir: proj } });
    const report = lines.find((l) => l.includes(`cannot run hook ${hook}`));
    assert.ok(report && report.endsWith(remedy), lines.join('\n'));
  });
}

test('#7966 OpenCode: a shell that is not a full path does not start and is reported once', async (t) => {
  const { mod, proj, spawns, lines } = windowsLayout(t, ADAPTER_SRC, ['gsd-validate-commit.sh'], { GSD_HOOK_SHELL: 'sub\\bash.exe' });
  const handlers = await mod.server({ directory: proj });
  for (let i = 0; i < 2; i += 1) await handlers['tool.execute.before']({ tool: 'bash' }, { args: { command: 'ls', workdir: proj } });
  assert.equal(spawns.length, 0);
  const reports = lines.filter((l) => l.includes('gsd-validate-commit.sh') && l.includes('no full program path was found'));
  assert.equal(reports.length, 1, lines.join('\n'));
});

// #8032: In package mode, commands and agents invoke `gsd_run` / `gsd_exec` by
// plain name; both OpenCode (1.x + 2.x) and Kilo shell hooks must put
// `gsd-core/bin` first on PATH while preserving existing PATH entries.
for (const [name, src] of [['OpenCode', ADAPTER_SRC], ['Kilo', KILO_SRC]]) {
  test(`#8032 ${name}: shell.env puts gsd-core/bin first on PATH in package mode so shell resolves gsd_run and gsd_exec`, async (t) => {
    const { spawnSync } = require('node:child_process');
    const { isolatedEnv, isolatedPath } = require('./helpers/isolated-env.cjs');
    const mod = require(src);
    assert.equal(mod.server._internals.IS_PACKAGE_TREE, true);
    const repoRoot = mod.server._internals.REPO_ROOT;
    const expectedCore = path.join(repoRoot, 'gsd-core');
    const expectedBin = path.join(expectedCore, 'bin');

    const handlers = await mod.server({ directory: repoRoot });
    const { path: basePath, nodeBinDir } = isolatedPath({ without: ['gsd_run', 'gsd_exec'] });
    t.after(() => cleanup(nodeBinDir));
    const baseParts = basePath.split(path.delimiter);

    const out = { env: {} };
    await handlers['shell.env']({ env: { PATH: basePath } }, out);
    assert.equal(out.env.GSD_DIR, expectedCore);
    assert.deepEqual(out.env.PATH.split(path.delimiter), [expectedBin, ...baseParts]);

    // Calling shell.env again must be idempotent (no duplicate gsd-core/bin).
    await handlers['shell.env']({ env: { PATH: basePath } }, out);
    assert.deepEqual(out.env.PATH.split(path.delimiter), [expectedBin, ...baseParts]);

    // When gsd-core/bin already appears later in PATH (after a global install), move it to index 0.
    const trailingOut = { env: { PATH: ['/global/bin', expectedBin, '/usr/bin', expectedBin].join(path.delimiter) } };
    await handlers['shell.env']({}, trailingOut);
    assert.deepEqual(trailingOut.env.PATH.split(path.delimiter), [expectedBin, '/global/bin', '/usr/bin']);

    // Pre-existing PATH on output.env and Windows-cased Path key are preserved.
    const customOut = { env: { PATH: ['/a', '/b'].join(path.delimiter) } };
    await handlers['shell.env']({}, customOut);
    assert.deepEqual(customOut.env.PATH.split(path.delimiter), [expectedBin, '/a', '/b']);

    const winCaseOut = { env: { Path: ['/win-a', '/win-b'].join(path.delimiter) } };
    await handlers['shell.env']({}, winCaseOut);
    assert.equal(Object.prototype.hasOwnProperty.call(winCaseOut.env, 'PATH'), false);
    assert.deepEqual(winCaseOut.env.Path.split(path.delimiter), [expectedBin, '/win-a', '/win-b']);

    // Empty output.env + no input.env preserves process.env PATH instead of wiping it.
    const fallbackOut = { env: {} };
    await handlers['shell.env']({}, fallbackOut);
    assert.equal(fallbackOut.env.PATH.split(path.delimiter)[0], expectedBin);
    if (baseParts.length > 1) {
      assert.ok(fallbackOut.env.PATH.includes(baseParts[1]));
    }

    // Real shell check on POSIX: gsd_run and gsd_exec resolve from the hook's env.
    if (process.platform !== 'win32') {
      const emptyHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-8032-home-')));
      t.after(() => cleanup(emptyHome));
      const run = spawnSync(
        'sh',
        ['-c', 'command -v gsd_run && command -v gsd_exec && gsd_run --help'],
        {
          env: isolatedEnv({
            home: emptyHome,
            path: out.env.PATH,
            override: { GSD_DIR: out.env.GSD_DIR },
          }),
          encoding: 'utf8',
          timeout: INSTALL_TIMEOUT_MS,
        },
      );
      assert.equal(run.status, 0, `expected exit 0, got ${run.status}: ${run.stderr}`);
      assert.ok(run.stdout.includes(path.join(expectedBin, 'gsd_run')), run.stdout);
      assert.ok(run.stdout.includes(path.join(expectedBin, 'gsd_exec')), run.stdout);
    }
  });
}

test('#8032 OpenCode 2.x: shell.create.before puts gsd-core/bin first on PATH without clobbering existing entries', async () => {
  const mod = require(ADAPTER_SRC);
  const repoRoot = mod.server._internals.REPO_ROOT;
  const expectedCore = path.join(repoRoot, 'gsd-core');
  const expectedBin = path.join(expectedCore, 'bin');
  const { ctx, hooks } = fakeV2Ctx();
  await mod.setup(ctx);
  const existing = ['/usr/local/bin', '/usr/bin'].join(path.delimiter);
  const e = { command: 'gsd_run --help', env: { PATH: existing } };
  await hooks['shell.create.before'](e);
  assert.equal(e.env.GSD_DIR, expectedCore);
  assert.deepEqual(e.env.PATH.split(path.delimiter), [expectedBin, '/usr/local/bin', '/usr/bin']);

  // Idempotent on repeat invocation.
  await hooks['shell.create.before'](e);
  assert.deepEqual(e.env.PATH.split(path.delimiter), [expectedBin, '/usr/local/bin', '/usr/bin']);
});
