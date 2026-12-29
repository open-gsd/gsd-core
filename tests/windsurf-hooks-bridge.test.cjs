'use strict';

/**
 * Windsurf/Cascade HOOK-BRIDGE upgrade — ADR-1239 / #2100 Stage 2.
 *
 * Stage 1 (folds) drove Windsurf's install onto the declarative capability
 * descriptor (hostBehaviors) while leaving `hooksSurface: "none"`. Stage 2
 * wires GSD's guard logic into Cascade's native hook bus: `.windsurf/hooks.json`
 * (local) / `~/.codeium/windsurf/hooks.json` (global), with TWO blocking
 * events — `pre_write_code` and `pre_run_command`. Cascade blocks via EXIT
 * CODE 2 (+ a stderr reason), unlike Cursor's stdout-JSON `{ block, reason }`
 * form — so this is a DIFFERENT protocol wired through the SAME infra shape
 * as writeCursorHooksJson/removeCursorHooksJson (mirrors
 * tests/cursor-hooks.test.cjs + tests/cursor-hook-bus-upgrade.test.cjs).
 *
 * Cascade has no context-injection channel (no `additional_context`-style
 * advisory response), so the 4 advisory hooks GSD registers on Cursor
 * (sessionStart, postToolUse, stop, subagentStart/subagentStop) have no
 * Windsurf counterpart and are deliberately NOT ported.
 *
 * Test plan:
 *   Guard scripts (spawned directly, real process, real exit codes):
 *     G1  pre-write: file resolves to a different git root than cwd -> exit 2 + stderr
 *     G2  pre-write: file resolves to the SAME git root as cwd -> exit 0
 *     G3  pre-write: malformed JSON on stdin -> fail-open exit 0
 *     G4  pre-write: empty stdin -> fail-open exit 0
 *     G5  pre-command: a destructive command_line -> exit 2 + stderr
 *     G6  pre-command: a benign command_line -> exit 0
 *     G8  pre-command: prefixed/evasive rm -rf and force-push refspec forms -> exit 2
 *     G9  pre-command: force-push false-positive forms (comment/branch-name-contains) -> exit 0
 *     G10 pre-command: ReDoS-guard — oversized rm-shaped payload -> exit 0 in well under 1s
 *     G7  pre-command: malformed JSON on stdin -> fail-open exit 0
 *   Writer/reconcile (in-process, pure + one real install):
 *     W1  writeWindsurfHooksJson installs both scripts + both hooks.json entries
 *     W2  reconcileWindsurfHooksJson preserves user-owned entries
 *     W3  removeWindsurfHooksJson removes hooks.json when it becomes empty
 *     W4  removeWindsurfHooksJson preserves hooks.json when user entries remain
 *     W5  WINDSURF_HOOK_EVENTS / WINDSURF_EVENT_SCRIPT_MAP shape
 *     W6  hook scripts exist under hooks/
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runHook: runHookSeam, runNode } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { QUICK_SPAWN_TIMEOUT_MS, STAGED_HOOK_SCRIPT_TIMEOUT_MS, INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { INSTALL_SCRIPT, installerEnv } = require('./helpers/install-shared.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

const { createTempDir, cleanup } = require('./helpers.cjs');

const {
  WINDSURF_HOOK_EVENTS,
  WINDSURF_EVENT_SCRIPT_MAP,
  GSD_WINDSURF_HOOK_MARKER,
  GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT,
  GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT,
  isManagedWindsurfHookEntry,
  reconcileWindsurfHooksJson,
  writeWindsurfHooksJson,
  removeWindsurfHooksJson,
  windsurfHooksJsonRemovalRefusal,
  windsurfHooksJsonInstallPreflight,
} = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const HOOKS_DIR = path.join(__dirname, '..', 'hooks');
const PRE_WRITE_SCRIPT = path.join(HOOKS_DIR, GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT);
const PRE_COMMAND_SCRIPT = path.join(HOOKS_DIR, GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT);

// The pre-write guard runs at most 3 sequential git probes of
// BLOCKING_GUARD_PROBE_TIMEOUT_MS each (hooks/lib/git-probe.js, #5180), so its
// worst case is 3 x BLOCKING_GUARD_PROBE_TIMEOUT_MS plus node start/kill
// overhead. That needs the staged-hook class bound (STAGED_HOOK_SCRIPT_TIMEOUT_MS):
// a harness kill below the worst case would fail G1/G1b on a starved runner
// instead of exercising the hook's documented fail-open. The pre-command hook
// runs no git probe and keeps the quick bound, which G10's ReDoS check relies on.
function runHook(scriptPath, payload, opts = {}) {
  const input = payload === undefined ? '' : (typeof payload === 'string' ? payload : JSON.stringify(payload));
  const r = runHookSeam(scriptPath, [], {
    input,
    timeoutMs: scriptPath === PRE_WRITE_SCRIPT ? STAGED_HOOK_SCRIPT_TIMEOUT_MS : QUICK_SPAWN_TIMEOUT_MS,
    cwd: opts.cwd || os.tmpdir(),
  });
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr, signal: r.signal };
}

function initGitRepo(dir) {
  gitOrThrow(['init', '-q', '.'], { cwd: dir });
  gitOrThrow(['config', 'user.email', 'gsd-test@example.com'], { cwd: dir });
  gitOrThrow(['config', 'user.name', 'gsd-test'], { cwd: dir });
  gitOrThrow(['commit', '--allow-empty', '-q', '-m', 'init'], { cwd: dir });
}

// ---------------------------------------------------------------------------
// Guard scripts — spawned directly, real exit codes
// ---------------------------------------------------------------------------

describe('gsd-windsurf-pre-write.js (pre_write_code guard)', () => {
  test('G1: a write resolving to a DIFFERENT git root than cwd -> exit 2 + stderr reason', (t) => {
    const cwdRepo = createTempDir('gsd-windsurf-write-cwd-');
    const otherRepo = createTempDir('gsd-windsurf-write-other-');
    t.after(() => { cleanup(cwdRepo); cleanup(otherRepo); });
    initGitRepo(cwdRepo);
    initGitRepo(otherRepo);
    fs.writeFileSync(path.join(otherRepo, 'target.txt'), 'x');

    const result = runHook(PRE_WRITE_SCRIPT, {
      agent_action_name: 'pre_write_code',
      tool_info: { file_path: path.join(otherRepo, 'target.txt') },
    }, { cwd: cwdRepo });

    // hooks/gsd-windsurf-pre-write.js gives every git probe the shared
    // BLOCKING_GUARD_PROBE_TIMEOUT_MS budget (SPAWNOPT.timeout, #5180) and, by
    // documented design, fails OPEN (exit 0) via
    // hooks/lib/git-probe.js's reportIfUndetermined() (#3911) when the probe
    // cannot be resolved in time — git-probe.js records macOS CI runs
    // landing at ~2.1 s, just past the former 2000 ms budget. This is NOT a
    // tolerated flake: both halves of the hook's contract are asserted below,
    // and which half applies is decided by the observed probe outcome, not
    // guessed in advance.
    const probeUndetermined = /git probe '[^']+'.*allowing this call because the probe's answer is unknown/.test(result.stderr);
    if (probeUndetermined) {
      assert.equal(result.status, 0, `probe was undetermined, so the hook must fail OPEN (exit 0), got ${result.status} (stderr: ${result.stderr})`);
    } else {
      assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
      assert.match(result.stderr, /differs from the active project root|inside a git internal/);
    }
  });

  test('G1b: a write inside a DIFFERENT repo\'s .git internals -> exit 2 + stderr reason', (t) => {
    const cwdRepo = createTempDir('gsd-windsurf-write-cwd-');
    const otherRepo = createTempDir('gsd-windsurf-write-other-');
    t.after(() => { cleanup(cwdRepo); cleanup(otherRepo); });
    initGitRepo(cwdRepo);
    initGitRepo(otherRepo);

    const result = runHook(PRE_WRITE_SCRIPT, {
      tool_info: { file_path: path.join(otherRepo, '.git', 'config') },
    }, { cwd: cwdRepo });

    // Same rationale as G1 above: hooks/gsd-windsurf-pre-write.js's shared
    // BLOCKING_GUARD_PROBE_TIMEOUT_MS per-probe budget, its documented
    // fail-open, and hooks/lib/git-probe.js's reportIfUndetermined() (#3911)
    // mean an undetermined probe is a legitimate, documented outcome, not a
    // flake to be tolerated by loosening the assert.
    const probeUndetermined = /git probe '[^']+'.*allowing this call because the probe's answer is unknown/.test(result.stderr);
    if (probeUndetermined) {
      assert.equal(result.status, 0, `probe was undetermined, so the hook must fail OPEN (exit 0), got ${result.status} (stderr: ${result.stderr})`);
    } else {
      assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
      assert.match(result.stderr, /inside a git internal \(\.git\) directory/);
    }
  });

  test('G2: a write resolving to the SAME git root as cwd -> exit 0 (allowed)', (t) => {
    const repo = createTempDir('gsd-windsurf-write-same-');
    t.after(() => cleanup(repo));
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'sub'));

    const result = runHook(PRE_WRITE_SCRIPT, {
      tool_info: { file_path: 'sub/new-file.txt' },
    }, { cwd: repo });

    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G3: malformed JSON on stdin -> fail-open exit 0', () => {
    const result = runHook(PRE_WRITE_SCRIPT, 'not-json-at-all{{{');
    assert.equal(result.status, 0);
  });

  test('G4: empty stdin -> fail-open exit 0', () => {
    const result = runHook(PRE_WRITE_SCRIPT, '');
    assert.equal(result.status, 0);
  });

  test('missing tool_info.file_path -> fail-open exit 0', () => {
    const result = runHook(PRE_WRITE_SCRIPT, { tool_info: {} });
    assert.equal(result.status, 0);
  });
});

describe('gsd-windsurf-pre-command.js (pre_run_command guard)', () => {
  test('G5: a destructive command_line (rm -rf /) -> exit 2 + stderr reason', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'rm -rf /' } });
    assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
    assert.match(result.stderr, /rm -rf targeting the filesystem root/);
  });

  test('G5b: git push --force targeting a protected branch -> exit 2 + stderr reason', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'git push --force origin main' } });
    assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
    assert.match(result.stderr, /protected branch 'main'/);
  });

  test('G6: a benign command_line -> exit 0 (allowed)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'npm test' } });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G6b: rm -rf against an ordinary project path -> exit 0 (allowed, not a root wipe)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'rm -rf /tmp/gsd-scratch-dir' } });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G6c: git push --force to a feature branch -> exit 0 (allowed, not protected)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'git push --force origin feature/123' } });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G8: sudo-prefixed rm -rf / -> exit 2 (evasion via command prefix)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'sudo rm -rf /' } });
    assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
    assert.match(result.stderr, /rm -rf targeting the filesystem root/);
  });

  test('G8b: absolute-path rm -rf / (/bin/rm) -> exit 2 (evasion via basename)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: '/bin/rm -rf /' } });
    assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
    assert.match(result.stderr, /rm -rf targeting the filesystem root/);
  });

  test('G8c: git push -f origin HEAD:main -> exit 2 (refspec targeting protected branch)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'git push -f origin HEAD:main' } });
    assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
    assert.match(result.stderr, /protected branch 'main'/);
  });

  test('G8d: git push origin +main -> exit 2 (+-prefixed force refspec)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'git push origin +main' } });
    assert.equal(result.status, 2, `expected exit 2, got ${result.status} (stderr: ${result.stderr})`);
    assert.match(result.stderr, /protected branch 'main'/);
  });

  test('G9: git push --force to a feature branch with a trailing comment mentioning main -> exit 0 (not a false positive)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, {
      tool_info: { command_line: 'git push --force origin feature/foo # deploy to main' },
    });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G9b: git push --force to feature/main-fix -> exit 0 (branch name only CONTAINS "main", not a false positive)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'git push --force origin feature/main-fix' } });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G9c: env-prefixed benign command -> exit 0 (env prefix alone is not destructive)', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: 'env FOO=1 npm test' } });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G10: ReDoS-guard — a 200000+-char rm -rf-shaped payload is handled without catastrophic backtracking (length cap)', () => {
    const payload = `rm -${'r'.repeat(200000)}!`;
    // The ReDoS guard is `runHook`'s seam `timeoutMs: 10000`: catastrophic
    // backtracking on this payload would run for minutes, so the hook is
    // SIGKILL'd and returns a non-zero status — the exit-0 assertion below IS
    // the ReDoS check. (The prior `elapsedMs < 1000` wall-clock assertion was
    // redundant with that and flaked on a loaded bench at ~1.1s — CLAUDE.md:
    // do not assert on wall-clock time.)
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: { command_line: payload } });
    assert.equal(result.status, 0, `expected exit 0 (length-capped allow, no ReDoS timeout), got ${result.status} (stderr: ${result.stderr})`);
  });

  test('G7: malformed JSON on stdin -> fail-open exit 0', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, 'not-json-at-all{{{');
    assert.equal(result.status, 0);
  });

  test('empty stdin -> fail-open exit 0', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, '');
    assert.equal(result.status, 0);
  });

  test('missing tool_info.command_line -> fail-open exit 0', () => {
    const result = runHook(PRE_COMMAND_SCRIPT, { tool_info: {} });
    assert.equal(result.status, 0);
  });
});

// ---------------------------------------------------------------------------
// W5/W6: constants + on-disk scripts
// ---------------------------------------------------------------------------

test('W5: WINDSURF_HOOK_EVENTS is exactly the 2 wired Cascade events', () => {
  assert.deepEqual([...WINDSURF_HOOK_EVENTS].sort(), ['pre_run_command', 'pre_write_code']);
});

test('W5b: WINDSURF_EVENT_SCRIPT_MAP maps every event to a .js script', () => {
  for (const ev of WINDSURF_HOOK_EVENTS) {
    const script = WINDSURF_EVENT_SCRIPT_MAP[ev];
    assert.ok(typeof script === 'string' && script.endsWith('.js'), `${ev} must map to a .js script, got: ${script}`);
  }
});

test('W6: both hook scripts exist under hooks/', () => {
  assert.ok(fs.existsSync(PRE_WRITE_SCRIPT), 'hooks/gsd-windsurf-pre-write.js must exist');
  assert.ok(fs.existsSync(PRE_COMMAND_SCRIPT), 'hooks/gsd-windsurf-pre-command.js must exist');
});

// ---------------------------------------------------------------------------
// W1: writeWindsurfHooksJson — direct writer call
// ---------------------------------------------------------------------------

describe('writeWindsurfHooksJson', () => {
  test('W1: installs both scripts and both hooks.json entries with the marker', (t) => {
    const targetDir = createTempDir('gsd-windsurf-writer-');
    t.after(() => cleanup(targetDir));
    const src = path.join(__dirname, '..');

    const result = writeWindsurfHooksJson(targetDir, src, { platform: process.platform });
    assert.equal(result.hooksJsonPath, path.join(targetDir, 'hooks.json'));
    assert.ok(result.changed, 'first write must report changed=true');

    assert.ok(fs.existsSync(path.join(targetDir, 'hooks', GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT)), 'pre-write script must be installed');
    assert.ok(fs.existsSync(path.join(targetDir, 'hooks', GSD_WINDSURF_PRE_COMMAND_HOOK_SCRIPT)), 'pre-command script must be installed');

    const written = JSON.parse(fs.readFileSync(result.hooksJsonPath, 'utf8'));
    assert.ok(written.hooks && typeof written.hooks === 'object', 'hooks.json must have a nested hooks table');
    for (const ev of WINDSURF_HOOK_EVENTS) {
      assert.ok(Array.isArray(written.hooks[ev]), `hooks.json must have a ${ev} array`);
      assert.equal(written.hooks[ev].length, 1, `${ev} must have exactly 1 managed entry`);
      assert.equal(written.hooks[ev][0][GSD_WINDSURF_HOOK_MARKER], true, `${ev} entry must carry the GSD managed marker`);
      assert.equal(typeof written.hooks[ev][0].command, 'string', `${ev} entry command must be a bare string (Cascade shape, not Cursor's {type,command})`);
      assert.equal(written.hooks[ev][0].type, undefined, `${ev} entry must NOT have Cursor's 'type' field`);
    }
  });

  test('W1b: is idempotent (second write reports changed=false)', (t) => {
    const targetDir = createTempDir('gsd-windsurf-writer-idem-');
    t.after(() => cleanup(targetDir));
    const src = path.join(__dirname, '..');

    writeWindsurfHooksJson(targetDir, src, { platform: process.platform });
    const second = writeWindsurfHooksJson(targetDir, src, { platform: process.platform });
    assert.equal(second.changed, false, 're-running the writer with no changes must report changed=false');
  });
});

// ---------------------------------------------------------------------------
// W2/W3/W4: reconcileWindsurfHooksJson / removeWindsurfHooksJson
// ---------------------------------------------------------------------------

describe('reconcileWindsurfHooksJson / removeWindsurfHooksJson', () => {
  function managedEntry(command) {
    return { command, [GSD_WINDSURF_HOOK_MARKER]: true };
  }
  function userEntry(command) {
    return { command };
  }

  test('W2: preserves user-owned entries across both events', (t) => {
    const dir = createTempDir('gsd-windsurf-reconcile-');
    t.after(() => cleanup(dir));
    const hooksJsonPath = path.join(dir, 'hooks.json');
    fs.writeFileSync(hooksJsonPath, JSON.stringify({
      hooks: {
        pre_write_code: [userEntry('echo user-write-hook')],
        pre_run_command: [userEntry('echo user-command-hook')],
      },
    }, null, 2) + '\n');

    const managedEntries = {
      pre_write_code: managedEntry('node /gsd/pre-write.js'),
      pre_run_command: managedEntry('node /gsd/pre-command.js'),
    };
    reconcileWindsurfHooksJson(hooksJsonPath, managedEntries);

    const written = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.equal(written.hooks.pre_write_code.length, 2, 'pre_write_code: 1 user + 1 managed');
    assert.equal(written.hooks.pre_run_command.length, 2, 'pre_run_command: 1 user + 1 managed');
    assert.ok(written.hooks.pre_write_code.some((e) => e.command === 'echo user-write-hook'));
    assert.ok(written.hooks.pre_write_code.some((e) => isManagedWindsurfHookEntry(e)));
  });

  test('W3: removeWindsurfHooksJson removes hooks.json when it becomes empty', (t) => {
    const dir = createTempDir('gsd-windsurf-remove-empty-');
    t.after(() => cleanup(dir));
    const hooksJsonPath = path.join(dir, 'hooks.json');
    reconcileWindsurfHooksJson(hooksJsonPath, {
      pre_write_code: managedEntry('node /gsd/pre-write.js'),
      pre_run_command: managedEntry('node /gsd/pre-command.js'),
    });
    assert.ok(fs.existsSync(hooksJsonPath));

    const result = removeWindsurfHooksJson(dir);
    assert.equal(result.changed, true);
    assert.equal(fs.existsSync(hooksJsonPath), false, 'empty hooks.json must be removed');
  });

  test('W4: removeWindsurfHooksJson preserves hooks.json when user entries remain', (t) => {
    const dir = createTempDir('gsd-windsurf-remove-preserve-');
    t.after(() => cleanup(dir));
    const hooksJsonPath = path.join(dir, 'hooks.json');
    fs.writeFileSync(hooksJsonPath, JSON.stringify({
      hooks: {
        pre_write_code: [
          managedEntry('node /gsd/pre-write.js'),
          userEntry('echo user-write-hook'),
        ],
      },
    }, null, 2) + '\n');

    removeWindsurfHooksJson(dir);

    assert.ok(fs.existsSync(hooksJsonPath), 'hooks.json must remain (user entries present)');
    const written = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.equal(written.hooks.pre_write_code.length, 1);
    assert.equal(written.hooks.pre_write_code[0].command, 'echo user-write-hook');
  });
});

// ---------------------------------------------------------------------------
// #7671: a hooks.json GSD cannot read in full is left byte for byte unchanged
// (install and uninstall say so naming the file), and uninstall keeps a file
// that still holds a user key.
// ---------------------------------------------------------------------------
describe('#7671 — unrecognized Windsurf hooks.json shapes are refused unchanged', () => {
  const SRC_ROOT = path.join(__dirname, '..');
  const managed = { pre_write_code: { command: 'node /gsd/pre-write.js', [GSD_WINDSURF_HOOK_MARKER]: true } };

  const refusedShapes = [
    ['[1]\n', /does not hold a JSON object/],
    ['{"a":1,"hooks":"x"}\n', /"hooks" value that is not a JSON object/],
    ['{"hooks":{"pre_write_code":{"command":"echo mine"}}}\n', /"pre_write_code" event/],
    ['{"pre_write_code":{"command":"echo mine"}}\n', /"pre_write_code" event/],
  ];

  for (const [content, reason] of refusedShapes) {
    test(`install and uninstall leave ${content.trim()} byte for byte unchanged`, (t) => {
      const dir = createTempDir('gsd-windsurf-7671-');
      t.after(() => cleanup(dir));
      const hooksJsonPath = path.join(dir, 'hooks.json');
      fs.writeFileSync(hooksJsonPath, content);

      assert.throws(() => reconcileWindsurfHooksJson(hooksJsonPath, managed), reason);
      assert.equal(fs.readFileSync(hooksJsonPath, 'utf8'), content, 'install reconcile must not rewrite the file');

      assert.throws(() => windsurfHooksJsonInstallPreflight(dir, SRC_ROOT), reason);
      assert.equal(fs.readFileSync(hooksJsonPath, 'utf8'), content, 'install preflight must not rewrite the file');

      const refusal = windsurfHooksJsonRemovalRefusal(dir);
      assert.equal(typeof refusal, 'string', 'uninstall preflight must refuse');
      assert.ok(refusal.includes(hooksJsonPath), refusal);
      assert.match(refusal, reason);

      assert.throws(() => removeWindsurfHooksJson(dir), reason);
      assert.equal(fs.readFileSync(hooksJsonPath, 'utf8'), content, 'uninstall must not rewrite or delete the file');
    });
  }

  test('install preserves another user key next to the managed hooks', (t) => {
    const dir = createTempDir('gsd-windsurf-7671-');
    t.after(() => cleanup(dir));
    const hooksJsonPath = path.join(dir, 'hooks.json');
    fs.writeFileSync(hooksJsonPath, '{"a":1}\n');

    reconcileWindsurfHooksJson(hooksJsonPath, managed);

    const written = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.equal(written.a, 1);
    assert.equal(written.hooks.pre_write_code.length, 1);
    assert.ok(isManagedWindsurfHookEntry(written.hooks.pre_write_code[0]));
  });

  test('uninstall keeps a file holding another user key', (t) => {
    const dir = createTempDir('gsd-windsurf-7671-');
    t.after(() => cleanup(dir));
    const hooksJsonPath = path.join(dir, 'hooks.json');
    fs.writeFileSync(hooksJsonPath, JSON.stringify({
      a: 1,
      hooks: { pre_write_code: [{ command: 'node /gsd/pre-write.js', [GSD_WINDSURF_HOOK_MARKER]: true }] },
    }, null, 2) + '\n');

    removeWindsurfHooksJson(dir);

    assert.ok(fs.existsSync(hooksJsonPath), 'hooks.json must remain (user key present)');
    const written = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.equal(written.a, 1);
    assert.equal(written.hooks, undefined, 'managed entries are removed');
  });

  test('uninstall of a plain {"a":1} file keeps the file and its key', (t) => {
    const dir = createTempDir('gsd-windsurf-7671-');
    t.after(() => cleanup(dir));
    const hooksJsonPath = path.join(dir, 'hooks.json');
    fs.writeFileSync(hooksJsonPath, '{"a":1}\n');

    removeWindsurfHooksJson(dir);

    assert.ok(fs.existsSync(hooksJsonPath), 'hooks.json must remain (user key present)');
    assert.equal(JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')).a, 1);
  });
});

// ---------------------------------------------------------------------------
// #5978: a symlinked hooks.json is refused without GSD_ALLOW_SYMLINKED_DEST and
// written through (link kept) with it — real installer, install and uninstall.
// ---------------------------------------------------------------------------

describe('#5978 — symlinked Windsurf hooks.json honors GSD_ALLOW_SYMLINKED_DEST', () => {
  const USER_HOOK = { command: 'echo user-owned' };

  function sandbox(t) {
    const root = createTempDir('gsd-windsurf-symlink-');
    t.after(() => cleanup(root));
    const cfg = path.join(root, '.codeium', 'windsurf');
    const run = (args, optIn) => {
      const env = installerEnv(isolatedEnv({ home: root, override: { GSD_HOME: root } }));
      delete env.GSD_ALLOW_SYMLINKED_DEST;
      if (optIn) env.GSD_ALLOW_SYMLINKED_DEST = '1';
      return runNode([INSTALL_SCRIPT, '--windsurf', '--global', ...args], { env, timeoutMs: INSTALL_TIMEOUT_MS });
    };
    return { root, cfg, hooksJson: path.join(cfg, 'hooks.json'), run };
  }

  /** Installs, then replaces hooks.json with a link to a dotfiles copy (optionally adding a user hook). */
  function linked(t, { userHook }) {
    const sb = sandbox(t);
    const first = sb.run([], false);
    assert.equal(first.exitCode, 0, first.stderr);
    const target = path.join(sb.root, 'dotfiles-windsurf-hooks.json');
    const parsed = JSON.parse(fs.readFileSync(sb.hooksJson, 'utf8'));
    if (userHook) parsed.hooks.pre_run_command = [USER_HOOK, ...parsed.hooks.pre_run_command];
    fs.writeFileSync(target, `${JSON.stringify(parsed, null, 2)}\n`);
    fs.unlinkSync(sb.hooksJson);
    try {
      fs.symlinkSync(target, sb.hooksJson);
    } catch (err) {
      if (err.code === 'EPERM') return null; // Windows without symlink privilege
      throw err;
    }
    return { ...sb, target };
  }

  const managed = (doc) => Object.values(doc.hooks || {}).flat().filter((e) => e && e[GSD_WINDSURF_HOOK_MARKER]);
  const isLink = (p) => fs.lstatSync(p).isSymbolicLink();

  for (const userHook of [false, true]) {
    const label = userHook ? 'GSD + a user hook' : 'GSD hooks only';

    test(`uninstall, opt-in unset, link with ${label}: refused, nothing removed, link and target unchanged`, (t) => {
      const sb = linked(t, { userHook });
      if (!sb) return t.skip('symlink privilege unavailable');
      const before = fs.readFileSync(sb.target, 'utf8');
      const r = sb.run(['--uninstall'], false);
      assert.notEqual(r.exitCode, 0, 'a refused uninstall exits non-zero');
      assert.match(`${r.stdout}${r.stderr}`, /symlink, refusing to change it/);
      assert.match(`${r.stdout}${r.stderr}`, /GSD_ALLOW_SYMLINKED_DEST=1/);
      assert.ok(isLink(sb.hooksJson), 'the link stays');
      assert.equal(fs.readFileSync(sb.target, 'utf8'), before, 'the target is untouched');
      assert.ok(fs.existsSync(path.join(sb.cfg, 'hooks', GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT)),
        'refused before the first removal: the hook scripts are still installed');
    });

    test(`uninstall, opt-in set, link with ${label}: link kept, target loses the GSD entries`, (t) => {
      const sb = linked(t, { userHook });
      if (!sb) return t.skip('symlink privilege unavailable');
      const r = sb.run(['--uninstall'], true);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.ok(isLink(sb.hooksJson), 'the link must not be deleted');
      const doc = JSON.parse(fs.readFileSync(sb.target, 'utf8'));
      assert.equal(managed(doc).length, 0, 'no GSD entry is left in the target');
      if (userHook) assert.deepEqual(doc.hooks.pre_run_command, [USER_HOOK], 'the user hook is preserved');
      else assert.deepEqual(doc, {}, 'a GSD-only target is emptied, not deleted');
    });

    test(`reinstall with a change, link with ${label}: refused without the opt-in, written through with it`, (t) => {
      const sb = linked(t, { userHook });
      if (!sb) return t.skip('symlink privilege unavailable');
      const doc = JSON.parse(fs.readFileSync(sb.target, 'utf8'));
      for (const e of managed(doc)) e.command = 'stale-command';
      fs.writeFileSync(sb.target, `${JSON.stringify(doc, null, 2)}\n`);
      const stale = fs.readFileSync(sb.target, 'utf8');

      // The refusal comes before any write: a staged hook script removed beforehand stays removed.
      const stagedScript = path.join(sb.cfg, 'hooks', GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT);
      fs.unlinkSync(stagedScript);
      const refused = sb.run([], false);
      assert.notEqual(refused.exitCode, 0, 'a refused reinstall exits non-zero');
      assert.match(`${refused.stdout}${refused.stderr}`, /symlink, refusing to change it/);
      assert.equal(fs.existsSync(stagedScript), false, 'a refused reinstall writes nothing');
      assert.ok(isLink(sb.hooksJson), 'the link stays');
      assert.equal(fs.readFileSync(sb.target, 'utf8'), stale, 'the target is untouched');

      const allowed = sb.run([], true);
      assert.equal(allowed.exitCode, 0, allowed.stderr);
      assert.ok(isLink(sb.hooksJson), 'the link stays');
      const next = JSON.parse(fs.readFileSync(sb.target, 'utf8'));
      assert.ok(managed(next).length > 0 && managed(next).every((e) => e.command !== 'stale-command'), 'the target is updated');
      if (userHook) assert.ok(next.hooks.pre_run_command.some((e) => e.command === USER_HOOK.command), 'the user hook is preserved');
    });
  }

  test('a reinstall with nothing to change leaves a symlinked hooks.json alone, with or without the opt-in', (t) => {
    const sb = linked(t, { userHook: false });
    if (!sb) return t.skip('symlink privilege unavailable');
    const before = fs.readFileSync(sb.target, 'utf8');
    for (const optIn of [false, true]) {
      const r = sb.run([], optIn);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.ok(isLink(sb.hooksJson));
      assert.equal(fs.readFileSync(sb.target, 'utf8'), before);
    }
  });

  test('uninstall of a link holding no GSD entries is not refused and changes nothing', (t) => {
    const sb = linked(t, { userHook: true });
    if (!sb) return t.skip('symlink privilege unavailable');
    assert.equal(sb.run(['--uninstall'], true).exitCode, 0);
    const emptied = fs.readFileSync(sb.target, 'utf8');
    // The link now holds only the user hook; a second, opt-in-less uninstall has nothing to change.
    const r = sb.run(['--uninstall'], false);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(isLink(sb.hooksJson));
    assert.equal(fs.readFileSync(sb.target, 'utf8'), emptied);
  });

  test('uninstall of an unparseable hooks.json reports it before removing anything', (t) => {
    const sb = sandbox(t);
    assert.equal(sb.run([], false).exitCode, 0);
    fs.writeFileSync(sb.hooksJson, '{ not json');
    const r = sb.run(['--uninstall'], false);
    assert.notEqual(r.exitCode, 0);
    assert.match(`${r.stdout}${r.stderr}`, /Windsurf hooks\.json parse failed/);
    assert.match(`${r.stdout}${r.stderr}`, /Nothing was uninstalled/);
    assert.ok(fs.existsSync(path.join(sb.cfg, 'hooks', GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT)), 'nothing was removed');
  });

  test('a dangling link is refused even with the opt-in, and is never replaced', (t) => {
    const sb = sandbox(t);
    fs.mkdirSync(sb.cfg, { recursive: true });
    const gone = path.join(sb.root, 'missing-target.json');
    try {
      fs.symlinkSync(gone, sb.hooksJson);
    } catch (err) {
      if (err.code === 'EPERM') return t.skip('symlink privilege unavailable');
      throw err;
    }
    const r = sb.run([], true);
    assert.notEqual(r.exitCode, 0);
    assert.match(`${r.stdout}${r.stderr}`, /dangling symlink/);
    assert.ok(isLink(sb.hooksJson), 'the dangling link is not replaced');
    assert.equal(fs.existsSync(gone), false, 'nothing is created through it');
  });

  test('regular-file behavior is unchanged: uninstall removes a GSD-only hooks.json, a no-change reinstall is a no-op', (t) => {
    const sb = sandbox(t);
    assert.equal(sb.run([], false).exitCode, 0);
    const before = fs.readFileSync(sb.hooksJson, 'utf8');
    assert.equal(sb.run([], false).exitCode, 0);
    assert.equal(fs.readFileSync(sb.hooksJson, 'utf8'), before);
    assert.equal(sb.run(['--uninstall'], false).exitCode, 0);
    assert.equal(fs.existsSync(sb.hooksJson), false);
  });

  test('reconcile/remove refuse in-process too: a symlinked hooks.json is never replaced', (t) => {
    const sb = linked(t, { userHook: false });
    if (!sb) return t.skip('symlink privilege unavailable');
    const saved = process.env.GSD_ALLOW_SYMLINKED_DEST;
    delete process.env.GSD_ALLOW_SYMLINKED_DEST;
    t.after(() => {
      if (saved === undefined) delete process.env.GSD_ALLOW_SYMLINKED_DEST;
      else process.env.GSD_ALLOW_SYMLINKED_DEST = saved;
    });
    assert.throws(() => removeWindsurfHooksJson(sb.cfg), /is a symlink, refusing to change it/);
    assert.ok(isLink(sb.hooksJson));
    process.env.GSD_ALLOW_SYMLINKED_DEST = '1';
    assert.equal(removeWindsurfHooksJson(sb.cfg).changed, true);
    assert.ok(isLink(sb.hooksJson), 'a removal never unlinks the link');
    assert.deepEqual(JSON.parse(fs.readFileSync(sb.target, 'utf8')), {});
  });
});

// #6524: with the opt-in, a link into a directory that cannot take the temp file passed the #5978 preflight
// and then failed mid-run, after the removals (uninstall) or after most writes (install).
describe('#6524 — a symlinked Windsurf hooks.json whose target directory is not writable is refused up front', () => {
  function sandbox(t) {
    const root = createTempDir('gsd-windsurf-6524-');
    t.after(() => {
      try { fs.chmodSync(path.join(root, 'dotfiles'), 0o755); } catch (_) { /* absent */ }
      cleanup(root);
    });
    const cfg = path.join(root, '.codeium', 'windsurf');
    const run = (args, optIn) => {
      const env = installerEnv(isolatedEnv({ home: root, override: { GSD_HOME: root } }));
      delete env.GSD_ALLOW_SYMLINKED_DEST;
      if (optIn) env.GSD_ALLOW_SYMLINKED_DEST = '1';
      return runNode([INSTALL_SCRIPT, '--windsurf', '--global', ...args], { env, timeoutMs: INSTALL_TIMEOUT_MS });
    };
    return { root, cfg, hooksJson: path.join(cfg, 'hooks.json'), run };
  }

  /** Installs, moves hooks.json behind a link into dotfiles/, then makes dotfiles/ read-only; null = cannot force it. */
  function linkedReadOnly(t) {
    const sb = sandbox(t);
    assert.equal(sb.run([], false).exitCode, 0);
    const dir = path.join(sb.root, 'dotfiles');
    fs.mkdirSync(dir);
    const target = path.join(dir, 'windsurf-hooks.json');
    fs.writeFileSync(target, fs.readFileSync(sb.hooksJson));
    fs.unlinkSync(sb.hooksJson);
    try {
      fs.symlinkSync(target, sb.hooksJson);
    } catch (err) {
      if (err.code === 'EPERM') { t.skip('symlink privilege unavailable'); return null; }
      throw err;
    }
    fs.chmodSync(dir, 0o555);
    try {
      fs.writeFileSync(path.join(dir, '.probe'), '');
      fs.unlinkSync(path.join(dir, '.probe'));
      t.skip('this process can write into a mode 0555 directory (root or Windows), so the failure cannot be forced');
      return null;
    } catch (_) { /* the directory is read-only for this process, as intended */ }
    return { ...sb, dir, target };
  }

  test('uninstall refuses before its first removal and names the directory', (t) => {
    const sb = linkedReadOnly(t);
    if (!sb) return;
    const before = fs.readFileSync(sb.target, 'utf8');
    const r = sb.run(['--uninstall'], true);
    const out = `${r.stdout}${r.stderr}`;
    assert.strictEqual(r.exitCode, 1, 'a refused uninstall exits 1');
    assert.match(out, /Nothing was uninstalled\./);
    assert.ok(out.includes(fs.realpathSync(sb.dir)), `the refusal names the directory:\n${out}`);
    assert.doesNotMatch(out, /Node\.js v\d+/, `no uncaught stack trace:\n${out}`);
    assert.ok(fs.existsSync(path.join(sb.cfg, 'hooks', GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT)), 'the hook scripts are still installed');
    assert.ok(fs.existsSync(path.join(sb.cfg, '.gsd-profile')), 'the profile marker is still there');
    assert.ok(fs.readdirSync(path.join(sb.cfg, 'agents')).length > 0, 'the agent files are still there');
    assert.equal(fs.readFileSync(sb.target, 'utf8'), before, 'the target is untouched');
  });

  test('a reinstall that must change hooks.json refuses before its first write', (t) => {
    const sb = linkedReadOnly(t);
    if (!sb) return;
    fs.chmodSync(sb.dir, 0o755);
    const doc = JSON.parse(fs.readFileSync(sb.target, 'utf8'));
    for (const e of Object.values(doc.hooks || {}).flat()) if (e && e[GSD_WINDSURF_HOOK_MARKER]) e.command = 'stale-command';
    fs.writeFileSync(sb.target, `${JSON.stringify(doc, null, 2)}\n`);
    fs.chmodSync(sb.dir, 0o555);
    const stagedScript = path.join(sb.cfg, 'hooks', GSD_WINDSURF_PRE_WRITE_HOOK_SCRIPT);
    fs.unlinkSync(stagedScript);
    // An agent file removed beforehand must stay removed too: the refusal comes before every install step.
    const agentsDir = path.join(sb.cfg, 'agents');
    const agentFile = path.join(agentsDir, fs.readdirSync(agentsDir)[0]);
    fs.unlinkSync(agentFile);
    const r = sb.run([], true);
    const out = `${r.stdout}${r.stderr}`;
    assert.notEqual(r.exitCode, 0);
    assert.equal(fs.existsSync(agentFile), false, 'a refused reinstall writes no agent file either');
    assert.ok(out.includes(fs.realpathSync(sb.dir)), `the refusal names the directory:\n${out}`);
    // Install-time refusals leave installAllRuntimes as a thrown Error for every runtime (#5978, #5949), so the
    // message is asserted here; the uninstall row above asserts the plain, stackless form its own catch prints.
    assert.equal(fs.existsSync(stagedScript), false, 'a refused reinstall writes nothing');
  });

  test('a link into a writable directory is unchanged: the opted-in uninstall completes', (t) => {
    const sb = linkedReadOnly(t);
    if (!sb) return;
    fs.chmodSync(sb.dir, 0o755);
    const r = sb.run(['--uninstall'], true);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(fs.lstatSync(sb.hooksJson).isSymbolicLink());
  });
});
