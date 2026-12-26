'use strict';

/**
 * #5215 / ADR-5057 Phase 12 — registration is proven to activate.
 *
 * `ON_CRASH = ALLOW` keeps advisory guards from ever failing a session, which
 * also means a registration that resolves to nothing fails silently (#4849,
 * #4557). This probe is the only place the class can be caught: for every
 * `settings-json` runtime × install scope it runs the REAL installer, takes
 * every managed hook command out of the settings file the installer wrote,
 * replaces the hook script with a sentinel stub, executes the registered
 * command verbatim through the host shell with a synthetic stdin payload, and
 * asserts the stub ran and received the payload.
 *
 * The probed pairs are enumerated from what the installer registered; a second
 * assertion pins that set to the Phase 11 tables, so adding a runtime or a hook
 * row without a passing probe fails here.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const surface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const scenarios = require('./fixtures/hook-registration/run-scenarios.cjs');
const { copyRuntimeFixture } = require('./helpers/install-shared.cjs');
const { cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { OUTCOME, runHook } = require('./helpers/process-seam.cjs');

const { hostBehaviorsFor } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');

const { SETTINGS_JSON_HOOK_ROWS, SETTINGS_JSON_EXTENDED_ROWS } = surface;

// #7027: the autopause Stop hook is registered only for runtimes its capability supports (runtimeCompat.supported).
const AUTOPAUSE_SUPPORTED = require('../gsd-core/bin/lib/capability-registry.cjs').capabilities.autopause.runtimeCompat.supported;
const admitsRow = (rt, r) => !['gsd-pause-hook.js', 'gsd-resume-hook.js'].includes(r.file) || AUTOPAUSE_SUPPORTED.includes(rt.id);

const SCOPES = ['global', 'local'];
const MANAGED_HOOK = /gsd-[A-Za-z0-9_-]+\.(?:js|cjs|mjs|sh|py)\b/;
const PAYLOAD = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'probe.txt' }, probe: 'gsd-5215' });

// Both stubs append {hook, payload} to $GSD_PROBE_LOG; the sentinel proves the
// registered command reached the script at the registered path with the payload.
const JS_STUB = [
  "const fs = require('fs');",
  "let d = '';",
  "process.stdin.on('data', (c) => { d += c; }).on('end', () => {",
  "  fs.appendFileSync(process.env.GSD_PROBE_LOG, JSON.stringify({ hook: require('path').basename(__filename), payload: d }) + '\\n');",
  '});',
  '',
].join('\n');
const SH_STUB = [
  '#!/bin/sh',
  'payload=$(cat)',
  'name=$(basename "$0")',
  "case \"$payload\" in *gsd-5215*) printf '{\"hook\":\"%s\",\"payload\":\"gsd-5215\"}\\n' \"$name\" >> \"$GSD_PROBE_LOG\" ;; esac",
  '',
].join('\n');

function settingsOf(configDir) {
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(configDir, name);
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed.hooks) return parsed;
    }
  }
  return null;
}

/** Every managed hook command the installer registered: [{ event, file, command }]. */
function registeredCommands(settings) {
  const out = [];
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    for (const group of groups) {
      for (const h of group.hooks || []) {
        const m = typeof h.command === 'string' ? MANAGED_HOOK.exec(h.command) : null;
        if (m) out.push({ event, file: m[0], command: h.command });
      }
    }
  }
  return out;
}

/** Normalize a registered event name onto the table's `event` vocabulary. */
function tableEvent(event) {
  if (event === 'PostToolUse' || event === 'AfterTool') return 'post';
  if (event === 'PreToolUse' || event === 'BeforeTool') return 'pre';
  return event;
}

function pairsOf(registered) {
  return registered.map((r) => `${tableEvent(r.event)}:${r.file}`).sort();
}

/** Every table row the runtime registers: its own rows plus the extended rows its descriptor admits. */
function expectedPairs(rt) {
  // #4840: a host with no context metrics writer declares context-warnings unsupported and gets no tool-event monitor.
  const noMonitor = (hostBehaviorsFor(rt.id).unsupportedFeatures || []).includes('context-warnings');
  const rows = [
    ...SETTINGS_JSON_HOOK_ROWS.filter((r) => !(noMonitor && r.file === 'gsd-context-monitor.js') && admitsRow(rt, r)),
    ...SETTINGS_JSON_EXTENDED_ROWS.filter((r) => rt.extendedHookEvents.includes(r.event) && admitsRow(rt, r)),
  ];
  return rows.map((r) => `${r.event}:${r.file}`).sort();
}

/**
 * The census: pairs the tables say a runtime registers vs pairs the installer
 * registered, plus table rows whose script the install did not ship. All three
 * lists must be empty. Rows are NOT filtered by what shipped — a row that
 * silently stops registering, or stops shipping, is exactly what must go red.
 */
function censusMismatch(rt, hooksDir, registered) {
  const expected = expectedPairs(rt);
  const got = pairsOf(registered);
  const shipped = new Set(fs.readdirSync(hooksDir));
  const files = [...SETTINGS_JSON_HOOK_ROWS.filter((r) => admitsRow(rt, r)), ...SETTINGS_JSON_EXTENDED_ROWS.filter((r) => rt.extendedHookEvents.includes(r.event) && admitsRow(rt, r))].map((r) => r.file);
  return {
    unregistered: expected.filter((p) => !got.includes(p)),
    unprobed: got.filter((p) => !expected.includes(p)),
    unshipped: [...new Set(files.filter((f) => !shipped.has(f)))],
  };
}

/**
 * Execute one registered command through the host shell with a synthetic
 * payload. `ran` is true only when the stub at the registered path wrote its
 * sentinel carrying the payload — a command that resolves to nothing, exits
 * early, or runs a different script reports false.
 */
function probeRegistration({ command, file, hooksDir, root, input = PAYLOAD }) {
  const log = path.join(root, `probe-${process.hrtime.bigint()}.log`);
  const target = path.join(hooksDir, file);
  if (fs.existsSync(target)) fs.writeFileSync(target, file.endsWith('.sh') ? SH_STUB : JS_STUB);
  const res = runHook('-c', [command], {
    interpreter: '/bin/sh',
    cwd: root,
    input,
    env: isolatedEnv({ home: root, override: { GSD_HOME: root, CLAUDE_PROJECT_DIR: root, GSD_PROBE_LOG: log } }),
  });
  const lines = fs.existsSync(log) ? splitLines(fs.readFileSync(log, 'utf8')).filter(Boolean) : [];
  const hit = lines.map((l) => JSON.parse(l)).find((e) => e.hook === file && String(e.payload).includes('gsd-5215'));
  return { ran: Boolean(hit), outcome: res.outcome, status: res.exitCode };
}

describe('activation probe: every runtime × registered hook executes', () => {
  const runtimes = scenarios.settingsJsonRuntimes();

  test('the probe covers every settings-json runtime the registry declares', () => {
    // augment, claude, codebuddy, hermes, qwen. Antigravity left this surface for its own
    // hooks.json (#6648) and is probed below.
    assert.ok(runtimes.length >= 5);
  });

  for (const rt of runtimes) {
    for (const scope of SCOPES) {
      test(`${rt.id} ${scope}`, (t) => {
        if (process.platform === 'win32') {
          t.skip('the probe executes registered commands through /bin/sh; Windows registration shapes are pinned by the Phase 11 win32 golden scenarios, not executed here');
          return;
        }
        const install = copyRuntimeFixture({ runtime: rt.id, scope });
        try {
          const hooksDir = path.join(install.configDir, 'hooks');
          const settings = settingsOf(install.configDir);
          assert.ok(settings, `${rt.id} ${scope}: installer wrote no settings file with hooks`);

          const registered = registeredCommands(settings);
          // Census: the registered pairs are exactly the table-derived pairs, and every row shipped.
          assert.deepEqual(censusMismatch(rt, hooksDir, registered), { unregistered: [], unprobed: [], unshipped: [] }, `${rt.id} ${scope}: registered hooks differ from the Phase 11 table rows`);

          const failed = [];
          for (const r of registered) {
            const out = probeRegistration({ command: r.command, file: r.file, hooksDir, root: install.root });
            if (!out.ran) failed.push(`${r.event}:${r.file} (${out.outcome}, exit ${out.status})\n    ${r.command}`);
          }
          assert.deepEqual(failed, [], `${rt.id} ${scope}: registered hook commands that never reached their script`);
        } finally {
          cleanup(install.root);
        }
      });
    }
  }
});

// #6648: Antigravity registers in a native hooks.json. Each command runs the protocol adapter,
// which stays real, and the adapter runs the stubbed script.
describe('activation probe: antigravity hooks.json × registered hook executes', () => {
  const rt = { id: 'antigravity', extendedHookEvents: [] };
  const TABLE_EVENT = { SessionStart: 'SessionStart', PreToolUse: 'pre', PostToolUse: 'post' };
  const payloadFor = (event, cwd) => JSON.stringify({
    hookEventName: event,
    cwd,
    conversationId: 'gsd-5215',
    ...(event === 'SessionStart' ? {} : { toolCall: { name: 'write_file', args: { Path: 'probe.txt' } } }),
  });

  for (const scope of SCOPES) {
    test(`antigravity ${scope}`, (t) => {
      if (process.platform === 'win32') {
        t.skip('the probe executes registered commands through /bin/sh; the win32 command shapes are pinned by tests/antigravity-hooks-json-6648.test.cjs');
        return;
      }
      const install = copyRuntimeFixture({ runtime: rt.id, scope });
      try {
        const hooksDir = path.join(install.configDir, 'hooks');
        const hooksJson = scope === 'global'
          ? path.join(install.configDir, '..', 'config', 'hooks.json')
          : path.join(install.configDir, 'hooks.json');
        const shipped = fs.readdirSync(hooksDir);
        const registered = [];
        for (const [key, hook] of Object.entries(JSON.parse(fs.readFileSync(hooksJson, 'utf8')))) {
          const file = shipped.find((name) => path.parse(name).name === key);
          for (const [event, entries] of Object.entries(hook)) {
            for (const h of entries.flatMap((e) => e.hooks || [e])) registered.push({ event, file, command: h.command });
          }
        }
        assert.deepEqual(registered.map((r) => `${TABLE_EVENT[r.event]}:${r.file}`).sort(), expectedPairs(rt));

        const failed = [];
        for (const r of registered) {
          const out = probeRegistration({ ...r, hooksDir, root: install.root, input: payloadFor(r.event, install.root) });
          if (!out.ran) failed.push(`${r.event}:${r.file} (${out.outcome}, exit ${out.status})\n    ${r.command}`);
        }
        assert.deepEqual(failed, [], `antigravity ${scope}: registered hook commands that never reached their script`);
      } finally {
        cleanup(install.root);
      }
    });
  }
});

describe('positive controls: the probe goes red on a registration that does not activate', () => {
  function withInstall(fn) {
    const install = copyRuntimeFixture({ runtime: 'claude', scope: 'local' });
    try {
      const hooksDir = path.join(install.configDir, 'hooks');
      const registered = registeredCommands(settingsOf(install.configDir));
      fn({ install, hooksDir, registered });
    } finally {
      cleanup(install.root);
    }
  }
  const pick = (registered, file) => {
    const found = registered.find((r) => r.file === file);
    assert.ok(found, `positive control needs ${file} registered on claude local, but the installer did not register it`);
    return found;
  };

  test('a healthy registration is reported as ran (control for the controls)', (t) => {
    if (process.platform === 'win32') { t.skip('POSIX host shell'); return; }
    withInstall(({ install, hooksDir, registered }) => {
      const r = pick(registered, 'gsd-write-guard.js');
      const { ran, outcome } = probeRegistration({ command: r.command, file: r.file, hooksDir, root: install.root });
      assert.deepEqual({ ran, outcome }, { ran: true, outcome: OUTCOME.EXITED });
    });
  });

  test('a command whose script is missing is reported as not ran', (t) => {
    if (process.platform === 'win32') { t.skip('POSIX host shell'); return; }
    withInstall(({ install, hooksDir, registered }) => {
      const r = pick(registered, 'gsd-write-guard.js');
      fs.unlinkSync(path.join(hooksDir, r.file));
      const { ran, outcome } = probeRegistration({ command: r.command, file: r.file, hooksDir, root: install.root });
      assert.deepEqual({ ran, outcome }, { ran: false, outcome: OUTCOME.EXITED });
    });
  });

  test('a command with a mutated script basename is reported as not ran', (t) => {
    if (process.platform === 'win32') { t.skip('POSIX host shell'); return; }
    withInstall(({ install, hooksDir, registered }) => {
      const r = pick(registered, 'gsd-write-guard.js');
      const mutated = r.command.replace('gsd-write-guard.js', 'gsd-write-gard.js');
      assert.notEqual(mutated, r.command);
      const { ran, outcome } = probeRegistration({ command: mutated, file: r.file, hooksDir, root: install.root });
      assert.deepEqual({ ran, outcome }, { ran: false, outcome: OUTCOME.EXITED });
    });
  });

  test('a body that exits without running the guard is reported as not ran', (t) => {
    if (process.platform === 'win32') { t.skip('POSIX host shell'); return; }
    withInstall(({ install, hooksDir, registered }) => {
      const r = pick(registered, 'gsd-write-guard.js');
      const decoy = path.join(install.root, 'decoy.js');
      fs.writeFileSync(decoy, 'process.exit(0);\n');
      const redirected = r.command.replace(/"?[^"\s]*gsd-write-guard\.js"?/, JSON.stringify(decoy));
      assert.notEqual(redirected, r.command);
      const { ran, outcome } = probeRegistration({ command: redirected, file: r.file, hooksDir, root: install.root });
      assert.deepEqual({ ran, outcome }, { ran: false, outcome: OUTCOME.EXITED });
    });
  });
});

describe('census boundaries (limit-1 / limit / limit+1) against the real installed settings', () => {
  test('dropping one registered hook, or adding one, turns the census red', (t) => {
    if (process.platform === 'win32') { t.skip('POSIX host shell'); return; }
    const rt = scenarios.settingsJsonRuntimes().find((r) => r.id === 'claude');
    const install = copyRuntimeFixture({ runtime: 'claude', scope: 'local' });
    try {
      const hooksDir = path.join(install.configDir, 'hooks');
      const registered = registeredCommands(settingsOf(install.configDir));
      const clean = { unregistered: [], unprobed: [], unshipped: [] };
      assert.deepEqual(censusMismatch(rt, hooksDir, registered), clean, 'limit: registered == expected');

      const dropped = registered.slice(1);
      assert.equal(censusMismatch(rt, hooksDir, dropped).unregistered.length, 1, 'limit-1: one dropped registration is caught');

      const extra = [...registered, { event: 'PreToolUse', file: 'gsd-unregistered.js', command: 'x' }];
      assert.equal(censusMismatch(rt, hooksDir, extra).unprobed.length, 1, 'limit+1: one registration outside the table is caught');

      fs.unlinkSync(path.join(hooksDir, 'gsd-write-guard.js'));
      assert.deepEqual(censusMismatch(rt, hooksDir, registered).unshipped, ['gsd-write-guard.js'], 'a table row whose script did not ship is caught');
    } finally {
      cleanup(install.root);
    }
  });
});
