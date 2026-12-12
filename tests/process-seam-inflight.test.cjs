'use strict';

/**
 * #7174 (epic Migration step 1): the process seam prevents hangs by
 * construction (non-interactive, offline child environment; git never waits on
 * a credential prompt) and names a hang by evidence (one in-flight marker per
 * spawn that has started and not yet exited, read back by scripts/run-tests.cjs).
 *
 * No test here adds a timer: every child prints and exits on its own.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const seam = require('./helpers/process-seam.cjs');
const { readInflightMarkers, formatInflightMarkers } = require('../scripts/run-tests.cjs');

const {
  runNode,
  runGit,
  requireExited,
  assertSeamExit,
  SEAM_ENV_DEFAULTS,
  withSeamEnvDefaults,
  INFLIGHT_DIR_ENV,
} = seam;

const PRINT_ENV_SCRIPT =
  'process.stdout.write(JSON.stringify([process.env.CI, process.env.GIT_TERMINAL_PROMPT, process.env.npm_config_offline]))';
// Lists the directory named by argv[1] and prints every marker in it as JSON.
const PRINT_MARKERS_SCRIPT = [
  "const fs = require('fs'), path = require('path');",
  'const dir = process.argv[1];',
  "const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));",
  "process.stdout.write(JSON.stringify(files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))));",
  'process.exit(0);',
].join(' ');

const lower = (s) => s.toLowerCase();

// process.env without any key SEAM_ENV_DEFAULTS sets (any casing). CI runners already export
// CI=true, which a caller's env rightly keeps, so asserting the defaults needs a base without them.
const DEFAULT_NAMES = new Set(Object.keys(SEAM_ENV_DEFAULTS).map(lower));
const envWithoutDefaults = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !DEFAULT_NAMES.has(lower(k))));

describe('withSeamEnvDefaults (#7174)', () => {
  test('an empty env receives every default', () => {
    assert.deepEqual(withSeamEnvDefaults({}), { ...SEAM_ENV_DEFAULTS });
  });

  test('the defaults object is frozen', () => {
    assert.ok(Object.isFrozen(SEAM_ENV_DEFAULTS));
  });

  test('a caller value is kept over the default', () => {
    const env = withSeamEnvDefaults({ CI: 'false', GIT_TERMINAL_PROMPT: '1' });
    assert.equal(env.CI, 'false');
    assert.equal(env.GIT_TERMINAL_PROMPT, '1');
    assert.equal(env.GCM_INTERACTIVE, 'never');
  });

  test('a differently-cased caller proxy suppresses both casings of that name', () => {
    const env = withSeamEnvDefaults({ https_proxy: 'x' });
    assert.equal(env.https_proxy, 'x');
    assert.equal('HTTPS_PROXY' in env, false);
    assert.equal(env.HTTP_PROXY, SEAM_ENV_DEFAULTS.HTTP_PROXY);
    assert.equal(env.http_proxy, SEAM_ENV_DEFAULTS.http_proxy);
  });

  test('a mixed-case NO_PROXY is kept and nothing is added beside it', () => {
    const env = withSeamEnvDefaults({ No_Proxy: 'a' });
    assert.equal(env.No_Proxy, 'a');
    assert.equal('NO_PROXY' in env, false);
    assert.equal('no_proxy' in env, false);
  });

  test('the base env is not mutated', () => {
    const base = Object.freeze({ PATH: '/bin', CI: '0' });
    const before = JSON.stringify(base);
    const out = withSeamEnvDefaults(base);
    assert.equal(JSON.stringify(base), before);
    assert.notEqual(out, base);
    assert.equal('GCM_INTERACTIVE' in base, false);
  });

  test('process.env is not mutated', () => {
    const before = JSON.stringify(process.env);
    withSeamEnvDefaults(process.env);
    assert.equal(JSON.stringify(process.env), before);
  });

  test('property: every base entry survives and no added key collides case-insensitively with a base key', () => {
    const names = Object.keys(SEAM_ENV_DEFAULTS);
    const keyArb = fc.oneof(
      fc.constantFrom(...names, ...names.map(lower), ...names.map((n) => n.toUpperCase()), 'No_Proxy', 'Https_Proxy'),
      fc.string({ unit: fc.constantFrom(...'abcXYZ_01'), minLength: 1, maxLength: 6 }),
    );
    const envArb = fc
      .array(fc.tuple(keyArb, fc.string({ maxLength: 8 })), { maxLength: 12 })
      .map((pairs) => Object.fromEntries(pairs));
    fc.assert(
      fc.property(envArb, (base) => {
        const out = withSeamEnvDefaults(base);
        for (const [k, v] of Object.entries(base)) assert.equal(out[k], v);
        const baseNames = new Set(Object.keys(base).map(lower));
        for (const k of Object.keys(out)) {
          if (Object.hasOwn(base, k)) continue;
          assert.ok(Object.hasOwn(SEAM_ENV_DEFAULTS, k), `unexpected added key ${k}`);
          assert.equal(baseNames.has(lower(k)), false, `added ${k} beside a base key of another casing`);
        }
      }),
    );
  });
});

describe('seam spawns apply the defaults (#7174)', () => {
  test('a spawned child sees the non-interactive defaults', () => {
    const r = requireExited(runNode(['-e', PRINT_ENV_SCRIPT], { env: envWithoutDefaults() }), 'print env');
    assertSeamExit(assert, r);
    assert.deepEqual(JSON.parse(r.stdout), ['1', '0', 'true']);
  });

  test('a value in options.env wins over the default', () => {
    const r = requireExited(
      runNode(['-e', PRINT_ENV_SCRIPT], { env: { ...envWithoutDefaults(), CI: '0' } }),
      'print env with override',
    );
    assertSeamExit(assert, r);
    assert.deepEqual(JSON.parse(r.stdout), ['0', '0', 'true']);
  });

  test('the held-stdin path applies the defaults too', async () => {
    const r = requireExited(
      await runNode(['-e', `${PRINT_ENV_SCRIPT}; process.exit(0)`], { holdStdin: true, env: envWithoutDefaults() }),
      'held print env',
    );
    assertSeamExit(assert, r);
    assert.deepEqual(JSON.parse(r.stdout), ['1', '0', 'true']);
  });
});

describe('runGit disables credential prompts (#7174)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempDir('seam-git-');
  });
  afterEach(() => cleanup(tmpDir));

  test('credential.interactive is false for every git the seam runs', () => {
    const emptyGlobal = path.join(tmpDir, 'gitconfig');
    fs.writeFileSync(emptyGlobal, '');
    const r = requireExited(
      runGit(['config', '--get', 'credential.interactive'], {
        env: isolatedEnv({
          home: tmpDir,
          override: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGlobal },
        }),
      }),
      'git config',
    );
    assertSeamExit(assert, r);
    assert.equal(r.stdout.trim(), 'false');
  });
});

describe('in-flight markers (#7174)', () => {
  let tmpDir;
  let markerDir;
  let saved;

  beforeEach(() => {
    tmpDir = createTempDir('seam-inflight-');
    markerDir = path.join(tmpDir, 'markers');
    saved = process.env[INFLIGHT_DIR_ENV];
    process.env[INFLIGHT_DIR_ENV] = markerDir;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[INFLIGHT_DIR_ENV];
    else process.env[INFLIGHT_DIR_ENV] = saved;
    cleanup(tmpDir);
  });

  const filesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

  function assertOwnMarker(markers) {
    assert.equal(markers.length, 1);
    const [m] = markers;
    assert.equal(m.type, 'seam:inflight');
    assert.equal(m.command, path.basename(process.execPath));
    assert.equal(m.argv[0], '-e');
    assert.equal(m.argv[2], markerDir);
    assert.equal(m.testPid, process.pid);
    assert.equal(m.cwd, process.cwd());
    assert.ok(Number.isFinite(Date.parse(m.startedAt)));
  }

  test('the sync path lists its own marker while the child runs and removes it after', () => {
    const r = requireExited(runNode(['-e', PRINT_MARKERS_SCRIPT, markerDir]), 'sync marker');
    assertSeamExit(assert, r);
    assertOwnMarker(JSON.parse(r.stdout));
    assert.deepEqual(filesIn(markerDir), []);
  });

  test('the held-stdin path lists its own marker while the child runs and removes it after', async () => {
    const r = requireExited(
      await runNode(['-e', PRINT_MARKERS_SCRIPT, markerDir], { holdStdin: true }),
      'held marker',
    );
    assertSeamExit(assert, r);
    assertOwnMarker(JSON.parse(r.stdout));
    assert.deepEqual(filesIn(markerDir), []);
  });

  test('an unset env writes nothing', () => {
    delete process.env[INFLIGHT_DIR_ENV];
    const r = requireExited(runNode(['-e', 'process.exitCode = 0'], { cwd: tmpDir }), 'unset');
    assertSeamExit(assert, r);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  });

  test('an empty env writes nothing', () => {
    process.env[INFLIGHT_DIR_ENV] = '';
    const r = requireExited(runNode(['-e', 'process.exitCode = 0'], { cwd: tmpDir }), 'empty');
    assertSeamExit(assert, r);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  });

  test('a spawn that throws synchronously leaves no marker', () => {
    // runHook forwards `interpreter` as the command verbatim; a non-string
    // command passes the seam's own checks and is thrown on by spawnSync.
    assert.throws(() => seam.runHook('x.js', [], { interpreter: 12345 }), TypeError);
    assert.deepEqual(filesIn(markerDir), []);
  });

  test('an unwritable marker directory never changes the spawn outcome', () => {
    const blocker = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    process.env[INFLIGHT_DIR_ENV] = path.join(blocker, 'sub');
    const r = requireExited(runNode(['-e', 'process.exitCode = 0']), 'unwritable');
    assertSeamExit(assert, r);
  });
});

describe('readInflightMarkers / formatInflightMarkers (#7174)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempDir('inflight-read-');
  });
  afterEach(() => cleanup(tmpDir));

  const marker = (over) => ({
    type: 'seam:inflight',
    file: 'a.test.cjs',
    command: 'git',
    argv: ['status', '--short'],
    cwd: '/work',
    testPid: 42,
    startedAt: '2026-01-01T00:00:01.000Z',
    ...over,
  });

  test('a missing directory yields no markers', () => {
    assert.deepEqual(readInflightMarkers(path.join(tmpDir, 'nope')), []);
  });

  test('an unparseable file is skipped and a good one is kept', () => {
    fs.writeFileSync(path.join(tmpDir, '1-1.json'), JSON.stringify(marker({})));
    fs.writeFileSync(path.join(tmpDir, '1-2.json'), '{"type": "seam:infl');
    assert.deepEqual(readInflightMarkers(tmpDir), [marker({})]);
  });

  test('markers are ordered by startedAt, then by file name', () => {
    fs.writeFileSync(path.join(tmpDir, '9-1.json'), JSON.stringify(marker({ command: 'late', startedAt: '2026-01-01T00:00:09.000Z' })));
    fs.writeFileSync(path.join(tmpDir, '9-3.json'), JSON.stringify(marker({ command: 'tie-b' })));
    fs.writeFileSync(path.join(tmpDir, '9-2.json'), JSON.stringify(marker({ command: 'tie-a' })));
    assert.deepEqual(
      readInflightMarkers(tmpDir).map((m) => m.command),
      ['tie-a', 'tie-b', 'late'],
    );
  });

  test('zero markers format to the empty string', () => {
    assert.equal(formatInflightMarkers('1/3', []), '');
  });

  test('one marker names command, argv, file, start, cwd and pid', () => {
    const lines = formatInflightMarkers('2/3', [marker({})]).split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'run-tests: chunk 2/3: 1 spawn(s) still in flight (started, never exited):');
    assert.equal(
      lines[1],
      '  git status --short (a.test.cjs) — started 2026-01-01T00:00:01.000Z, cwd /work, test pid 42',
    );
  });

  test('two markers get one line each, in the order given', () => {
    const lines = formatInflightMarkers('1/1', [marker({ command: 'first' }), marker({ command: 'second' })]).split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /2 spawn\(s\) still in flight/);
    assert.match(lines[1], /^ {2}first /);
    assert.match(lines[2], /^ {2}second /);
  });
});
