/**
 * #6816 — gsd-phase-boundary.sh must recognise `.planning` writes whose
 * `file_path` uses backslashes (Windows: `C:\repo\.planning\STATE.md`, UNC,
 * mixed separators), not only forward-slash paths.
 *
 * Scope (owner ruling): separators only. The hook normalises `\` to `/` for the
 * match and keeps emitting the ORIGINAL path. The left-boundary false positive
 * (`not.planning/x` fires) and the bare `.planning` miss are pre-existing
 * semantics and are pinned here as explicit differences from the Cursor matcher,
 * not changed. There is no shared matcher between the bash hook and the Cursor hooks.
 *
 * The bash hook runs on every platform: the process seam (runSeamAsync and
 * runHook) maps 'bash' to Git Bash on win32 (resolveInterpreter).
 */

'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
// #7259: the rows assert a hook verdict, not elapsed time, so the hook runs through
// runSeamAsync (no wall-clock kill): a loaded runner reports the real result, not a kill.
// runHook stays only for the shell-capability probes, which are not result rows.
const { runHook, runSeamAsync } = require('./helpers/process-seam.cjs');
const { cleanup } = require('./helpers.cjs');
const {
  PLANNING_PATH_PATTERN,
} = require('../gsd-core/bin/lib/host-integration-adapters/cline-sdk-binding.cjs');

const HOOKS_DIR = path.join(__dirname, '..', 'hooks');
const PHASE_BOUNDARY = path.join(HOOKS_DIR, 'gsd-phase-boundary.sh');
const SESSION_STATE = path.join(HOOKS_DIR, 'gsd-session-state.sh');
const CURSOR_POST_TOOL = path.join(HOOKS_DIR, 'gsd-cursor-post-tool.js');
const CURSOR_PRE_TOOL = path.join(HOOKS_DIR, 'gsd-cursor-pre-tool.js');

// Claude Code shell sessions have no `node` on PATH; put the running one there.
// The key is whatever the host calls it (`Path` on win32) so no duplicate entry is created.
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const hookEnv = {
  ...process.env,
  [PATH_KEY]: [path.dirname(process.execPath), process.env[PATH_KEY]].filter(Boolean).join(path.delimiter),
};

// The hook has no path-length cap of its own; 4096 is the PATH_MAX that Linux enforces
// on the paths a tool can name, so the boundary rows sit at limit-1, limit and limit+1.
const PATH_LIMIT = 4096;

let projectDir;

async function phaseBoundaryPayload(payload) {
  const r = await runSeamAsync('bash', [PHASE_BOUNDARY], {
    input: JSON.stringify(payload),
    cwd: projectDir,
    env: hookEnv,
  });
  assert.equal(r.exitCode, 0, `hook must exit 0: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

function phaseBoundary(toolInput) {
  return phaseBoundaryPayload({ tool_name: 'Write', tool_input: toolInput });
}

async function cursorFires(hookPath, filePath) {
  const r = await runSeamAsync(process.execPath, [hookPath], {
    input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath } }),
    cwd: projectDir,
    env: hookEnv,
  });
  assert.equal(r.exitCode, 0, `cursor hook must exit 0: ${r.stderr}`);
  return typeof JSON.parse(r.stdout).additional_context === 'string';
}

// Model oracle for the property: split on either separator; the hook fires iff a segment
// ending in `.planning` is followed by a separator (`*.planning/*` after `\` -> `/`).
const modelFires = (p) => p.split(/[\\/]/).slice(0, -1).some((s) => s.endsWith('.planning'));

describe('phase-boundary .planning match across separators (#6816)', () => {
  const MARKER = path.join('.planning', 'executed.marker');

  before(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6816-'));
    fs.mkdirSync(path.join(projectDir, '.planning'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.planning', 'config.json'),
      JSON.stringify({ hooks: { community: true } }),
    );
    // If node ever runs this file (a dash-led path read as `--require=`), the marker appears.
    fs.writeFileSync(
      path.join(projectDir, '.planning', 'evil.cjs'),
      `require('fs').writeFileSync(${JSON.stringify(path.join(projectDir, MARKER))}, 'executed');`,
    );
  });
  after(() => cleanup(projectDir));
  beforeEach(() => cleanup(path.join(projectDir, MARKER)));

  const FIRES = [
    ['absolute drive-letter backslash', 'C:\\repo\\.planning\\STATE.md'],
    ['relative backslash', '.planning\\phases\\01\\PLAN.md'],
    ['mixed (forward prefix, backslash tail)', 'C:/repo\\.planning/x.md'],
    ['mixed (backslash prefix, forward tail)', 'C:\\repo\\.planning/x.md'],
    ['UNC', '\\\\server\\share\\.planning\\x.md'],
    ['forward-slash absolute (control)', '/repo/.planning/STATE.md'],
    ['forward-slash relative (control)', '.planning/x.md'],
  ];

  for (const [label, filePath] of FIRES) {
    test(`emits the reminder and the ORIGINAL path: ${label}`, async () => {
      const out = await phaseBoundary({ file_path: filePath });
      assert.ok(out, `expected the reminder envelope for ${filePath}`);
      assert.equal(out.planning_modified, true);
      assert.equal(out.file_path, filePath, 'emitted file_path must be the original, unnormalised string');
      assert.ok(out.additionalContext.includes(filePath));
    });
  }

  const SILENT = [
    ['backslash path outside .planning', 'C:\\repo\\src\\x.ts'],
    ['forward-slash path with a similar name', '/repo/notplanning/x'],
    ['.planningx is not .planning', 'C:\\repo\\.planningx\\x.md'],
    ['.planningx forward slash', '/repo/.planningx/x.md'],
    ['no dot', 'C:\\repo\\planning\\x.md'],
  ];

  for (const [label, filePath] of SILENT) {
    test(`emits nothing: ${label}`, async () => {
      assert.equal(await phaseBoundary({ file_path: filePath }), null);
    });
  }

  // Pinned current semantics (owner ruling: separators only). Changing either
  // is a separate decision, not part of #6816.
  for (const sep of ['/', '\\']) {
    const label = sep === '/' ? 'forward' : 'backslash';
    test(`pinned: not.planning${sep}x keeps firing (${label})`, async () => {
      const filePath = `${sep === '/' ? '/repo/' : 'C:\\repo\\'}not.planning${sep}x`;
      const out = await phaseBoundary({ file_path: filePath });
      assert.ok(out && out.planning_modified === true);
      assert.equal(out.file_path, filePath);
    });
    test(`pinned: bare .planning (no trailing separator) keeps not firing (${label})`, async () => {
      assert.equal(await phaseBoundary({ file_path: sep === '/' ? '.planning' : 'C:\\repo\\.planning' }), null);
    });
  }

  test('Kimi `path` backslash form fires and wins over a non-planning file_path (#2752 precedence kept)', async () => {
    const out = await phaseBoundary({ path: 'C:\\repo\\.planning\\STATE.md', file_path: 'src/x.ts' });
    assert.ok(out && out.planning_modified === true);
    assert.equal(out.file_path, 'C:\\repo\\.planning\\STATE.md');
  });

  test('a backslash planning file_path decoy does not fire when Kimi `path` is not planning (#2752)', async () => {
    assert.equal(await phaseBoundary({ path: 'src/x.ts', file_path: 'C:\\repo\\.planning\\STATE.md' }), null);
  });

  // A dash-led, tool-supplied path must reach the reminder as data. The hook hands the path
  // to node on stdin, never argv; when it was an argv entry, node read
  // `--require=./.planning/evil.cjs` as an option and ran that file.
  const DASH_LED = [
    ['--require= forward', '--require=./.planning/evil.cjs'],
    ['--require= backslash', '--require=.\\.planning\\evil.cjs'],
    ['--version', '--version/.planning/x'],
    ['--print=', '--print=1/.planning/x'],
    ['-p', '-p/.planning/x'],
    ['lone dash-dash prefix', '--/.planning/x'],
  ];

  for (const [label, filePath] of DASH_LED) {
    for (const key of ['file_path', 'path']) {
      test(`dash-led ${key} is data, never a node option: ${label}`, async () => {
        const out = await phaseBoundary({ [key]: filePath });
        assert.ok(out, `expected the reminder envelope for ${filePath}`);
        assert.equal(out.planning_modified, true);
        assert.equal(out.file_path, filePath, 'the literal path, not a node-processed one');
        assert.ok(out.additionalContext.includes(filePath));
        assert.equal(fs.existsSync(path.join(projectDir, MARKER)), false, 'evil.cjs must not have been executed');
      });
    }
  }

  // Missing / empty path (matrix L2) and non-string path (matrix L3): no reminder, exit 0.
  const NO_PATH = [
    ['tool_input is an empty object', { tool_name: 'Write', tool_input: {} }],
    ['tool_input absent', { tool_name: 'Write' }],
    ['tool_input null', { tool_name: 'Write', tool_input: null }],
    ['tool_input a string', { tool_name: 'Write', tool_input: '.planning/x' }],
    ['tool_input a number', { tool_name: 'Write', tool_input: 5 }],
    ['empty file_path', { tool_name: 'Write', tool_input: { file_path: '' } }],
    ['empty path', { tool_name: 'Write', tool_input: { path: '' } }],
    ['empty path and empty file_path', { tool_name: 'Write', tool_input: { path: '', file_path: '' } }],
    ['file_path number', { tool_name: 'Write', tool_input: { file_path: 5 } }],
    ['file_path object', { tool_name: 'Write', tool_input: { file_path: { p: '.planning/x' } } }],
    ['file_path array', { tool_name: 'Write', tool_input: { file_path: ['.planning/x'] } }],
    ['file_path null', { tool_name: 'Write', tool_input: { file_path: null } }],
    ['file_path boolean', { tool_name: 'Write', tool_input: { file_path: true } }],
    ['path array', { tool_name: 'Write', tool_input: { path: ['.planning\\x'] } }],
  ];

  for (const [label, payload] of NO_PATH) {
    test(`emits nothing and exits 0: ${label}`, async () => {
      assert.equal(await phaseBoundaryPayload(payload), null);
    });
  }

  for (const [label, toolInput] of [
    ['empty path falls back to a planning file_path', { path: '', file_path: '.planning\\x.md' }],
    ['numeric path falls back to a planning file_path', { path: 5, file_path: 'C:\\r\\.planning\\x.md' }],
    ['null path falls back to a planning file_path', { path: null, file_path: '.planning/x.md' }],
  ]) {
    test(`fires on the fallback field: ${label}`, async () => {
      const out = await phaseBoundary(toolInput);
      assert.ok(out && out.planning_modified === true);
      assert.equal(out.file_path, toolInput.file_path);
    });
  }

  // Length boundary (matrix L6): limit-1, limit, limit+1 behave identically.
  for (const length of [PATH_LIMIT - 1, PATH_LIMIT, PATH_LIMIT + 1]) {
    for (const [label, head] of [['forward', '.planning/'], ['backslash', '.planning\\']]) {
      test(`path of ${length} characters (${label}) fires and is echoed whole`, async () => {
        const filePath = head + 'a'.repeat(length - head.length);
        assert.equal(filePath.length, length);
        const out = await phaseBoundary({ file_path: filePath });
        assert.ok(out && out.planning_modified === true);
        assert.equal(out.file_path, filePath);
      });
    }
    test(`path of ${length} characters outside .planning emits nothing`, async () => {
      assert.equal(await phaseBoundary({ file_path: 'a'.repeat(length) }), null);
    });
  }

  // The tool-supplied path reaches node on stdin, never argv: a path above the OS argv limit
  // (128 KiB per argument on Linux, ARG_MAX of 1 MiB on macOS) used to fail E2BIG and exit 1, and a
  // `/`-led argv entry is rewritten to a Windows path by MSYS2 (Git Bash). The 2 MiB output is
  // larger than the seam's maxBuffer, so a pipeline reduces it to its verdict first. The seam has no
  // time limit (#7259), so a return of the quadratic substitution shows as a slow row, not a failed one.
  for (const [sepLabel, head] of [['backslash', '.planning\\'], ['forward-slash', '.planning/']]) {
    test(`a 2 MiB ${sepLabel} .planning path fires and exits 0 (no argv limit)`, async () => {
      const size = 2 * 1024 * 1024;
      const filePath = head + 'a'.repeat(size - head.length);
      const r = await runSeamAsync(
        'bash',
        [
          '-c',
          'bash "$1" | node -e \'const o=JSON.parse(require("fs").readFileSync(0).toString("utf8")).hookSpecificOutput;' +
            'process.stdout.write(JSON.stringify({m:o.planning_modified,n:o.file_path.length,h:o.file_path.slice(0,10)}))\'; ' +
            'exit "${PIPESTATUS[0]}"',
          'sh',
          PHASE_BOUNDARY,
        ],
        {
          input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath } }),
          cwd: projectDir,
          env: hookEnv,
        },
      );
      assert.equal(r.exitCode, 0, `hook must exit 0: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), { m: true, n: size, h: head });
    });
  }

  // Node 24.21-24.24 can overflow the heap in `readFileSync(0, <encoding>)` on a large pipe
  // (nodejs/node#66939). The preload makes that call throw inside the hook's node processes, so
  // a hook that goes back to it exits non-zero here on every Node version.
  const STDIN_ROWS = [
    ['phase-boundary', PHASE_BOUNDARY, { tool_name: 'Write', tool_input: { file_path: '.planning/x.md' } },
      (out) => {
        assert.equal(out.hookEventName, 'PostToolUse');
        assert.equal(out.planning_modified, true);
        assert.equal(out.file_path, '.planning/x.md');
      }],
    ['session-state', SESSION_STATE, {},
      (out) => {
        assert.equal(out.hookEventName, 'SessionStart');
        assert.equal(out.state_present, true);
        assert.ok(out.additionalContext.includes('Phase: déjà vu — 計画'));
      }],
  ];

  for (const [label, hook, payload, check] of STDIN_ROWS) {
    test(`${label}: reads stdin without an encoding argument`, async () => {
      fs.writeFileSync(path.join(projectDir, '.planning', 'STATE.md'), 'Phase: déjà vu — 計画\n');
      const preload = path.join(projectDir, 'no-encoded-fd0-read.cjs');
      fs.writeFileSync(
        preload,
        "const fs = require('node:fs');\n" +
          'const read = fs.readFileSync;\n' +
          'fs.readFileSync = function (target, options) {\n' +
          "  if (target === 0 && (typeof options === 'string' || options?.encoding)) {\n" +
          "    throw new Error('encoded readFileSync(0) (nodejs/node#66939)');\n" +
          '  }\n' +
          '  return read.apply(this, arguments);\n' +
          '};\n',
      );
      const r = await runSeamAsync('bash', [hook], {
        input: JSON.stringify(payload),
        cwd: projectDir,
        env: {
          ...hookEnv,
          NODE_OPTIONS: [hookEnv.NODE_OPTIONS, `--require=${JSON.stringify(preload)}`].filter(Boolean).join(' '),
        },
      });
      assert.equal(r.exitCode, 0, `hook must exit 0: ${r.stderr}`);
      check(JSON.parse(r.stdout).hookSpecificOutput);
    });
  }

  // `echo "$INPUT"` decodes backslash escapes under /bin/sh (xpg_echo) and zsh, which
  // corrupted the JSON of every backslash path before it reached the parser. Run the hook
  // under each shell that can execute its constructs (dash cannot: no `pipefail`, no `[[`).
  const SHELL_ROWS = [
    ['absolute drive-letter backslash', 'C:\\repo\\.planning\\STATE.md'],
    ['relative backslash', '.planning\\phases\\01\\PLAN.md'],
    ['UNC', '\\\\server\\share\\.planning\\x.md'],
    ['mixed separators', 'C:/repo\\.planning/x.md'],
    ['backslash-n and backslash-t segments', 'C:\\repo\\.planning\\new\\tab.md'],
    ['forward-slash control', '/repo/.planning/STATE.md'],
    // A real LF inside the path: JSON.stringify writes it as the two characters `\n`, which
    // `echo` turns back into a raw newline (invalid JSON) under xpg_echo; printf '%s' does not.
    ['real newline in a forward-slash path', '.planning/a\nb.md'],
  ];

  function shellRuns(shell) {
    const probe = runHook('-c', ['set -o pipefail; [[ a == a ]]'], { interpreter: shell, env: hookEnv });
    return probe.exitCode === 0;
  }

  for (const shell of ['sh', 'zsh']) {
    const runnable = (() => {
      try {
        return shellRuns(shell);
      } catch {
        return false;
      }
    })();
    for (const [label, filePath] of SHELL_ROWS) {
      test(`under ${shell}: emits the reminder and the ORIGINAL path: ${label}`, { skip: !runnable && `${shell} absent or cannot run the hook` }, async () => {
        const r = await runSeamAsync(shell, [PHASE_BOUNDARY], {
          input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath } }),
          cwd: projectDir,
          env: hookEnv,
        });
        assert.equal(r.exitCode, 0, `hook must exit 0: ${r.stderr}`);
        const out = JSON.parse(r.stdout).hookSpecificOutput;
        assert.equal(out.planning_modified, true);
        assert.equal(out.file_path, filePath);
      });
    }
  }

  // A NUL (JSON `\u0000`) in file_path: zsh command substitution keeps it while bash and sh drop
  // it, so the hook strips NUL from the capture and every shell emits the same path.
  for (const shell of ['bash', 'sh', 'zsh']) {
    const runnable = (() => {
      try {
        return shellRuns(shell);
      } catch {
        return false;
      }
    })();
    test(`under ${shell}: a NUL in file_path is stripped and the reminder fires`, { skip: !runnable && `${shell} absent or cannot run the hook` }, async () => {
      const r = await runSeamAsync(shell, [PHASE_BOUNDARY], {
        input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '.planning/a\u0000b.md' } }),
        cwd: projectDir,
        env: hookEnv,
      });
      assert.equal(r.exitCode, 0, `hook must exit 0: ${r.stderr}`);
      const out = JSON.parse(r.stdout).hookSpecificOutput;
      assert.equal(out.planning_modified, true);
      assert.equal(out.file_path, '.planning/ab.md');
    });
  }

  // P1: separator-permutation invariance. Any path built from segments joined by an
  // arbitrary mix of `/` and `\` fires iff a split-on-[\\/] model says so, and exactly
  // when its all-forward-slash form fires. Each case spawns the hook twice, so numRuns is small.
  const SEGMENTS = ['.planning', 'repo', 'src', 'not.planning', 'x.md', 'a b', 'C:', '.planningx', '*', '[x]', 'planning'];
  const pathParts = fc.record({
    lead: fc.constantFrom('', '/', '\\', 'C:\\', '\\\\'),
    segs: fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 6 }),
    seps: fc.array(fc.constantFrom('/', '\\'), { minLength: 6, maxLength: 6 }),
    tail: fc.constantFrom('', '/', '\\'),
  });
  const buildPath = ({ lead, segs, seps, tail }) =>
    lead + segs.map((s, i) => (i === 0 ? s : seps[i - 1] + s)).join('') + tail;

  // Uniform sampling rarely puts a `\` right after a `.planning` segment, the one shape the
  // forward-slash-only match misses. These two always do: `.planning` followed by `\`, and
  // `.planning` preceded by `\` (and followed by `/`).
  const backslashAfterPlanning = fc.record({ base: pathParts, k: fc.nat(10) }).map(({ base, k }) => {
    const segs = base.segs.slice();
    while (segs.length < 2) segs.push('x.md');
    const i = k % (segs.length - 1);
    segs[i] = '.planning';
    const seps = base.seps.slice();
    seps[i] = '\\';
    return { ...base, segs, seps };
  });
  const backslashBeforePlanning = fc.record({ base: pathParts, k: fc.nat(10) }).map(({ base, k }) => {
    const segs = base.segs.slice();
    while (segs.length < 2) segs.push('x.md');
    const i = 1 + (k % (segs.length - 1));
    segs[i] = '.planning';
    const seps = base.seps.slice();
    seps[i - 1] = '\\';
    return { ...base, segs, seps, tail: '/' };
  });
  const anyPath = fc.oneof(pathParts, backslashAfterPlanning, backslashBeforePlanning);

  test('property: firing is invariant under any / and \\ separator permutation', async () => {
    await fc.assert(
      fc.asyncProperty(anyPath, async (parts) => {
        const p = buildPath(parts);
        const forward = p.replace(/\\/g, '/');
        const expected = modelFires(p);
        const mixed = await phaseBoundary({ file_path: p });
        const plain = await phaseBoundary({ file_path: forward });
        assert.equal(mixed !== null, expected, `mixed-separator path ${JSON.stringify(p)}`);
        assert.equal(plain !== null, expected, `forward-slash form ${JSON.stringify(forward)}`);
        if (mixed) assert.equal(mixed.file_path, p);
      }),
      { numRuns: 30 },
    );
  });

  // Parity: the same inputs through the Cursor post-tool and pre-tool hooks
  // (PLANNING_PATH_RE, defined locally in each) and the Cline binding's exported
  // PLANNING_PATH_PATTERN (same regex). Every row must agree except the pinned
  // divergences, which are listed here explicitly.
  const PARITY_ROWS = [
    ...FIRES.map(([, p]) => p),
    ...SILENT.map(([, p]) => p),
    'C:\\repo\\..\\.planning\\x.md',
    'C:\\repo\\.planning\\sub\\dir\\x.md',
    'E:\\proj/.planning\\ROADMAP.md',
    'src/a.md',
    'not.planning/x',
    '/repo/not.planning/x',
    'C:\\repo\\not.planning\\x',
    '.planning',
    'C:\\repo\\.planning',
  ];
  const PINNED_DIVERGENCE = new Set([
    '/repo/not.planning/x',
    'C:\\repo\\not.planning\\x',
    'not.planning/x',
    '.planning',
    'C:\\repo\\.planning',
  ]);

  test('parity table: bash hook agrees with both Cursor hooks and the Cline pattern except the pinned rows', async () => {
    const diverged = [];
    for (const filePath of PARITY_ROWS) {
      const bash = (await phaseBoundary({ file_path: filePath })) !== null;
      const post = await cursorFires(CURSOR_POST_TOOL, filePath);
      const pre = await cursorFires(CURSOR_PRE_TOOL, filePath);
      const cline = PLANNING_PATH_PATTERN.test(filePath);
      assert.equal(post, cline, `Cursor post-tool hook and Cline pattern must agree on ${filePath}`);
      assert.equal(pre, cline, `Cursor pre-tool hook and Cline pattern must agree on ${filePath}`);
      if (bash !== post) diverged.push(filePath);
    }
    assert.deepEqual(
      diverged.slice().sort(),
      [...PINNED_DIVERGENCE].sort(),
      'bash hook and Cursor matcher must diverge on exactly the pinned rows',
    );
  });
});

// gsd-session-state.sh reads STATE.md and config.json's `mode`; both reach node as data on
// stdin, never argv (a `/`-led argv entry is path-converted by MSYS2, a large one fails E2BIG).
// These rows are MSYS/argv-size guards: on POSIX a dash-led value was already safe because the
// first argument node saw was `true`/`false`, which stops option parsing.
describe('session-state hook passes file content to node on stdin (#6816)', () => {
  let stateDir;
  const MARKER_FILE = 'executed.marker';

  before(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6816-ss-'));
    fs.mkdirSync(path.join(stateDir, '.planning'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, '.planning', 'evil.cjs'),
      `require('fs').writeFileSync(${JSON.stringify(path.join(stateDir, MARKER_FILE))}, 'executed');`,
    );
  });
  after(() => cleanup(stateDir));
  beforeEach(() => cleanup(path.join(stateDir, MARKER_FILE)));

  async function sessionState({ mode, state, interpreter = 'bash', env = {} }) {
    fs.writeFileSync(
      path.join(stateDir, '.planning', 'config.json'),
      JSON.stringify({ hooks: { community: true }, mode }),
    );
    const stateFile = path.join(stateDir, '.planning', 'STATE.md');
    if (state === null) cleanup(stateFile);
    else fs.writeFileSync(stateFile, state);
    const r = await runSeamAsync(interpreter, [SESSION_STATE], {
      cwd: stateDir,
      env: { ...hookEnv, ...env },
    });
    assert.equal(r.exitCode, 0, `hook must exit 0: ${r.stderr}`);
    return JSON.parse(r.stdout).hookSpecificOutput;
  }

  for (const [label, mode, state] of [
    ['dash-led mode and dash-led STATE.md head', '--version', '--require=./.planning/evil.cjs\nsecond line\n'],
    ['-e style mode', '-e', '-p 1\n'],
    ['slash-led mode and slash-led STATE.md head', '/usr/bin/x', '/etc/passwd\n/tmp/y\n'],
    ['mode that is only dashes', '--', '--\n'],
    ['backslash and quote content', 'C:\\w"x', 'a\\nb "q" $(x) `y`\n'],
  ]) {
    test(`file content round-trips verbatim through stdin (MSYS/argv guard): ${label}`, async () => {
      const out = await sessionState({ mode, state });
      assert.equal(out.state_present, true);
      assert.equal(out.config_mode, mode);
      assert.ok(out.additionalContext.includes(state.split('\n')[0]), 'the STATE.md head is echoed verbatim');
      assert.ok(out.additionalContext.includes(`"mode": "${mode}"`));
      assert.equal(fs.existsSync(path.join(stateDir, MARKER_FILE)), false, 'evil.cjs must not have been executed');
    });
  }

  test('no STATE.md: state_present is false and the mode still arrives', async () => {
    const out = await sessionState({ mode: '--version', state: null });
    assert.equal(out.state_present, false);
    assert.equal(out.config_mode, '--version');
  });

  // A byte that is not valid UTF-8 (0xE9, latin-1 e-acute) in STATE.md's first 20 lines, under a
  // UTF-8 LC_ALL or LANG, must leave the hook exiting 0 with the envelope intact.
  for (const localeVar of ['LC_ALL', 'LANG']) {
    test(`a non-UTF-8 byte in STATE.md exits 0 with the envelope under ${localeVar}=en_US.UTF-8`, async () => {
      const out = await sessionState({
        mode: 'yolo',
        state: Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from(' latin1\nline2\n')]),
        env: { [localeVar]: 'en_US.UTF-8' },
      });
      assert.equal(out.state_present, true);
      assert.equal(out.config_mode, 'yolo');
      assert.ok(out.additionalContext.includes('line2'));
    });
  }

  test('a 512 KiB STATE.md head line is echoed whole (above the 128 KiB Linux argv limit)', async () => {
    const line = '-'.repeat(512 * 1024);
    const out = await sessionState({ mode: 'yolo', state: `${line}\n` });
    assert.equal(out.state_present, true);
    assert.ok(out.additionalContext.includes(line));
  });

  // zsh command substitution keeps NUL, so a NUL inside STATE.md or `mode` would shift the
  // NUL-separated fields the hook sends to node; the hook strips NUL before the pipe.
  const zshRuns = (() => {
    try {
      return runHook('-c', ['set -o pipefail; [[ a == a ]]'], { interpreter: 'zsh', env: hookEnv }).exitCode === 0;
    } catch {
      return false;
    }
  })();
  for (const [label, mode, state, expectMode, expectLine] of [
    ['NUL in STATE.md', 'yolo', 'line1\u0000INJECT\nline2\n', 'yolo', 'line1INJECT\nline2'],
    ['NUL in config mode', 'a\u0000b', 'ok\n', 'ab', 'ok'],
  ]) {
    test(`under zsh: a NUL does not shift the fields: ${label}`, { skip: !zshRuns && 'zsh absent or cannot run the hook' }, async () => {
      const out = await sessionState({ mode, state, interpreter: 'zsh' });
      assert.equal(out.state_present, true);
      assert.equal(out.config_mode, expectMode);
      assert.ok(out.additionalContext.includes(expectLine));
    });
  }
});
