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
  SPAWN_LOG_ENV,
  SLOW_SPAWN_ENV,
} = seam;

const PRINT_ENV_SCRIPT =
  'process.stdout.write(JSON.stringify([process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE, process.env.npm_config_offline]))';
// Lists the directory named by argv[1] and prints every marker in it as JSON.
const PRINT_MARKERS_SCRIPT = [
  "const fs = require('fs'), path = require('path');",
  'const dir = process.argv[1];',
  "const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));",
  "process.stdout.write(JSON.stringify(files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))));",
  'process.exit(0);',
].join(' ');

const lower = (s) => s.toLowerCase();

// process.env without any key SEAM_ENV_DEFAULTS sets (any casing). A runner may already export
// some of them, which a caller's env rightly keeps, so asserting the defaults needs a base without them.
const DEFAULT_NAMES = new Set([...Object.keys(SEAM_ENV_DEFAULTS).map(lower), 'all_proxy', 'node_use_env_proxy', 'node_options']);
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
    const env = withSeamEnvDefaults({ GCM_INTERACTIVE: 'always', GIT_TERMINAL_PROMPT: '1' });
    assert.equal(env.GCM_INTERACTIVE, 'always');
    assert.equal(env.GIT_TERMINAL_PROMPT, '1');
    assert.equal(env.npm_config_offline, 'true');
  });

  test('CI is not a default: an env without CI stays without it', () => {
    assert.equal('CI' in SEAM_ENV_DEFAULTS, false);
    assert.equal('CI' in withSeamEnvDefaults({}), false);
  });

  const PROXY_GROUP = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY'];
  const assertNoProxyDefaults = (env, base) => {
    for (const k of PROXY_GROUP) assert.equal(k in env, k in base, `proxy default ${k} was added beside a caller proxy setup`);
    assert.equal(env.GIT_TERMINAL_PROMPT, SEAM_ENV_DEFAULTS.GIT_TERMINAL_PROMPT, 'non-proxy defaults are still added');
  };

  test('a differently-cased caller proxy suppresses the whole proxy group', () => {
    const base = { https_proxy: 'x' };
    const env = withSeamEnvDefaults(base);
    assert.equal(env.https_proxy, 'x');
    assertNoProxyDefaults(env, base);
  });

  test('a lone mixed-case NO_PROXY keeps the offline defaults on and gains the loopback entries', () => {
    const env = withSeamEnvDefaults({ No_Proxy: 'corp.example' });
    assert.equal(env.No_Proxy, 'corp.example,localhost,127.0.0.1,::1');
    assert.equal('NO_PROXY' in env, false);
    assert.equal('no_proxy' in env, false);
    assert.equal(env.HTTP_PROXY, SEAM_ENV_DEFAULTS.HTTP_PROXY);
    assert.equal(env.https_proxy, SEAM_ENV_DEFAULTS.https_proxy);
    assert.equal('NODE_USE_ENV_PROXY' in env, false);
  });

  test('a NO_PROXY already listing a loopback entry only gains the missing ones', () => {
    assert.equal(withSeamEnvDefaults({ NO_PROXY: 'localhost' }).NO_PROXY, 'localhost,127.0.0.1,::1');
  });

  test('a NO_PROXY with a trailing comma gains the entries after it, not a second comma', () => {
    assert.equal(withSeamEnvDefaults({ NO_PROXY: 'a, ' }).NO_PROXY, 'a,localhost,127.0.0.1,::1');
  });

  test('a whitespace-only NO_PROXY counts as empty', () => {
    assert.equal(withSeamEnvDefaults({ NO_PROXY: '  ' }).NO_PROXY, 'localhost,127.0.0.1,::1');
  });

  test('an unset NO_PROXY becomes the loopback list and gains no other-casing key', () => {
    const env = withSeamEnvDefaults({ NO_PROXY: undefined });
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal('no_proxy' in env, false);
    assert.equal(withSeamEnvDefaults({ No_Proxy: null }).No_Proxy, 'localhost,127.0.0.1,::1');
  });

  test('an unset NO_PROXY beside a caller proxy stays unset', () => {
    assert.equal(withSeamEnvDefaults({ NO_PROXY: undefined, HTTPS_PROXY: 'x' }).NO_PROXY, undefined);
  });

  test('a NO_PROXY with every loopback entry is left as is', () => {
    const value = '::1, localhost ,127.0.0.1';
    assert.equal(withSeamEnvDefaults({ NO_PROXY: value }).NO_PROXY, value);
  });

  test('a NO_PROXY beside a caller proxy is left alone', () => {
    const base = { NO_PROXY: 'corp.example', https_proxy: 'x' };
    const env = withSeamEnvDefaults(base);
    assert.equal(env.NO_PROXY, 'corp.example');
    assertNoProxyDefaults(env, base);
  });

  test('a NODE_OPTIONS with --use-env-proxy suppresses the whole proxy group', () => {
    for (const key of ['NODE_OPTIONS', 'Node_Options']) {
      const base = { [key]: '--max-old-space-size=64 --use-env-proxy' };
      const env = withSeamEnvDefaults(base);
      assert.equal(env[key], base[key]);
      assertNoProxyDefaults(env, base);
    }
    assert.equal('HTTP_PROXY' in withSeamEnvDefaults({ NODE_OPTIONS: '--use-env-proxy' }), false);
  });

  test('a NODE_OPTIONS without --use-env-proxy still gets the defaults', () => {
    const env = withSeamEnvDefaults({ NODE_OPTIONS: '--max-old-space-size=4096' });
    assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096');
    assert.equal(env.HTTP_PROXY, SEAM_ENV_DEFAULTS.HTTP_PROXY);
    assert.equal(env.NO_PROXY, SEAM_ENV_DEFAULTS.NO_PROXY);
  });

  test('a caller ALL_PROXY suppresses the whole proxy group', () => {
    const base = { all_proxy: 'y' };
    const env = withSeamEnvDefaults(base);
    assert.equal(env.all_proxy, 'y');
    assertNoProxyDefaults(env, base);
  });

  test('a caller GIT_SSH suppresses GIT_SSH_COMMAND only', () => {
    const env = withSeamEnvDefaults({ GIT_SSH: '/x' });
    assert.equal(env.GIT_SSH, '/x');
    assert.equal('GIT_SSH_COMMAND' in env, false);
    assert.equal(env.GIT_TERMINAL_PROMPT, SEAM_ENV_DEFAULTS.GIT_TERMINAL_PROMPT);
    assert.equal(env.HTTP_PROXY, SEAM_ENV_DEFAULTS.HTTP_PROXY);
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

  test('property: base entries survive, no added key repeats a base key under a different letter case, and every applicable default is added', () => {
    const names = Object.keys(SEAM_ENV_DEFAULTS);
    const proxyGroup = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'node_use_env_proxy']);
    const loopback = ['localhost', '127.0.0.1', '::1'];
    const keyArb = fc.oneof(
      fc.constantFrom(
        ...names,
        ...names.map(lower),
        ...names.map((n) => n.toUpperCase()),
        'No_Proxy',
        'Https_Proxy',
        'GIT_SSH',
        'All_Proxy',
        'NODE_USE_ENV_PROXY',
      ),
      fc.string({ unit: fc.constantFrom(...'abcXYZ_01'), minLength: 1, maxLength: 6 }),
    );
    const envArb = fc
      .array(fc.tuple(keyArb, fc.string({ maxLength: 8 })), { maxLength: 12 })
      .map((pairs) => Object.fromEntries(pairs));
    fc.assert(
      fc.property(envArb, (base) => {
        const out = withSeamEnvDefaults(base);
        const baseNames = new Set(Object.keys(base).map(lower));
        const groupPresent = [...baseNames].some((n) => proxyGroup.has(n));
        for (const [k, v] of Object.entries(base)) {
          if (lower(k) === 'no_proxy' && !groupPresent) {
            // A lone NO_PROXY keeps its own entries first and gains the loopback ones.
            const listed = v.split(',').map((x) => lower(x.trim()));
            if (loopback.every((e) => listed.includes(e))) {
              assert.equal(out[k], v);
            } else {
              assert.ok(out[k].startsWith(v.trim()), `${k} lost its own entries`);
              assert.ok(v.trim() === '' || out[k].startsWith(`${v.trim()}${v.trim().endsWith(',') ? '' : ','}`), `${k} joined badly`);
            }
            for (const e of loopback) assert.ok(out[k].split(',').map((x) => lower(x.trim())).includes(e), `${k} lacks ${e}`);
          } else {
            assert.equal(out[k], v);
          }
        }
        const added = Object.keys(out).filter((k) => !Object.hasOwn(base, k));
        for (const k of added) {
          assert.ok(Object.hasOwn(SEAM_ENV_DEFAULTS, k), `unexpected added key ${k}`);
          // An added key may share a lowercase name with another ADDED key (both proxy
          // casings), never with a base key.
          assert.equal(baseNames.has(lower(k)), false, `added ${k} beside a base key of another casing`);
        }
        for (const [k, v] of Object.entries(SEAM_ENV_DEFAULTS)) {
          if ((proxyGroup.has(lower(k)) || lower(k) === 'no_proxy') && groupPresent) continue;
          if (k === 'GIT_SSH_COMMAND' && baseNames.has('git_ssh')) continue;
          if (baseNames.has(lower(k))) continue;
          assert.equal(out[k], v, `default ${k} was not added`);
        }
      }),
    );
  });
});

describe('seam spawns apply the defaults (#7174)', () => {
  test('a spawned child sees the non-interactive defaults', () => {
    const r = requireExited(runNode(['-e', PRINT_ENV_SCRIPT], { env: envWithoutDefaults() }), 'print env');
    assertSeamExit(assert, r);
    assert.deepEqual(JSON.parse(r.stdout), ['0', 'never', 'true']);
  });

  test('a value in options.env wins over the default', () => {
    const r = requireExited(
      runNode(['-e', PRINT_ENV_SCRIPT], { env: { ...envWithoutDefaults(), GIT_TERMINAL_PROMPT: '1' } }),
      'print env with override',
    );
    assertSeamExit(assert, r);
    assert.deepEqual(JSON.parse(r.stdout), ['1', 'never', 'true']);
  });

  test('a spawn whose env lacks CI leaves CI absent in the child', () => {
    const env = envWithoutDefaults();
    delete env.CI;
    const r = requireExited(runNode(['-e', "process.stdout.write(JSON.stringify('CI' in process.env))"], { env }), 'print CI');
    assertSeamExit(assert, r);
    assert.equal(JSON.parse(r.stdout), false);
  });

  test('a child that spoofs win32 before loading os sees the win32 os.EOL (#7184)', () => {
    // A default NODE_USE_ENV_PROXY=1 made Node load `os` at bootstrap, before this spoof, so EOL stayed "\n".
    const source =
      "Object.defineProperty(process, 'platform', { value: 'win32' });" +
      "process.stdout.write(JSON.stringify(require('os').EOL))";
    const r = requireExited(runNode(['-e', source], { env: envWithoutDefaults() }), 'win32 os.EOL');
    assertSeamExit(assert, r);
    assert.equal(JSON.parse(r.stdout), '\r\n');
  });

  test('the held-stdin path applies the defaults too', async () => {
    const r = requireExited(
      await runNode(['-e', `${PRINT_ENV_SCRIPT}; process.exit(0)`], { holdStdin: true, env: envWithoutDefaults() }),
      'held print env',
    );
    assertSeamExit(assert, r);
    assert.deepEqual(JSON.parse(r.stdout), ['0', 'never', 'true']);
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

describe('runGit records the caller argv, not the credential prefix (#7174)', () => {
  let tmpDir;
  let logFile;
  let savedLog;
  let savedSlow;

  beforeEach(() => {
    tmpDir = createTempDir('seam-git-record-');
    logFile = path.join(tmpDir, 'spawns.jsonl');
    savedLog = process.env[SPAWN_LOG_ENV];
    savedSlow = process.env[SLOW_SPAWN_ENV];
    process.env[SPAWN_LOG_ENV] = logFile;
    process.env[SLOW_SPAWN_ENV] = '0'; // every spawn is noteworthy
  });

  afterEach(() => {
    if (savedLog === undefined) delete process.env[SPAWN_LOG_ENV];
    else process.env[SPAWN_LOG_ENV] = savedLog;
    if (savedSlow === undefined) delete process.env[SLOW_SPAWN_ENV];
    else process.env[SLOW_SPAWN_ENV] = savedSlow;
    cleanup(tmpDir);
  });

  test('the stall record shows the caller args', () => {
    const r = requireExited(runGit(['--version']), 'git --version');
    assertSeamExit(assert, r);
    const records = fs.readFileSync(logFile, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(records.length, 1);
    assert.equal(records[0].command, 'git');
    assert.deepEqual(records[0].argv, ['--version']);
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

  // The marker keeps 80 chars per argv entry and the absolute marker dir is longer than that
  // on macOS and Windows, so the child gets the RELATIVE name and resolves it against its cwd.
  function assertOwnMarker(markers) {
    assert.equal(markers.length, 1);
    const [m] = markers;
    assert.equal(m.type, 'seam:inflight');
    assert.equal(m.command, path.basename(process.execPath));
    assert.equal(m.argv[0], '-e');
    assert.equal(m.argv[2], 'markers');
    assert.equal(m.testPid, process.pid);
    assert.equal(m.cwd, tmpDir);
    assert.ok(Number.isFinite(Date.parse(m.startedAt)));
  }

  test('the sync path lists its own marker while the child runs and removes it after', () => {
    const r = requireExited(runNode(['-e', PRINT_MARKERS_SCRIPT, 'markers'], { cwd: tmpDir }), 'sync marker');
    assertSeamExit(assert, r);
    assertOwnMarker(JSON.parse(r.stdout));
    assert.deepEqual(filesIn(markerDir), []);
  });

  test('the held-stdin path lists its own marker while the child runs and removes it after', async () => {
    const r = requireExited(
      await runNode(['-e', PRINT_MARKERS_SCRIPT, 'markers'], { holdStdin: true, cwd: tmpDir }),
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
    assert.equal(fs.existsSync(markerDir), false);
  });

  test('an empty env writes nothing', () => {
    process.env[INFLIGHT_DIR_ENV] = '';
    const r = requireExited(runNode(['-e', 'process.exitCode = 0'], { cwd: tmpDir }), 'empty');
    assertSeamExit(assert, r);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
    assert.equal(fs.existsSync(markerDir), false);
  });

  test('a spawn that throws synchronously leaves no marker', () => {
    // runHook forwards `interpreter` as the command verbatim; a non-string
    // command passes the seam's own checks and is thrown on by spawnSync.
    assert.throws(() => seam.runHook('x.js', [], { interpreter: 12345 }), TypeError);
    assert.deepEqual(filesIn(markerDir), []);
  });

  test('a held-path spawn that throws leaves no marker', async () => {
    // spawn() throws inside the Promise executor, so the promise rejects.
    await assert.rejects(seam.runHook('x.js', [], { interpreter: 12345, holdStdin: true }), TypeError);
    assert.deepEqual(filesIn(markerDir), []);
  });

  test('a git spawn marker carries the caller argv, not the credential prefix', () => {
    const scriptPath = path.join(tmpDir, 'peek.cjs');
    fs.writeFileSync(
      scriptPath,
      [
        "const fs = require('fs'), path = require('path');",
        'const dir = process.env.GSD_SEAM_INFLIGHT_DIR;',
        "const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));",
        "process.stdout.write(JSON.stringify(files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))));",
      ].join('\n'),
    );
    const toSh = (p) => p.replace(/\\/g, '/');
    const alias = `alias.peek=!"${toSh(process.execPath)}" "${toSh(scriptPath)}"`;
    const r = requireExited(
      runGit(['-c', alias, 'peek'], {
        cwd: tmpDir,
        env: isolatedEnv({
          home: tmpDir,
          override: { [INFLIGHT_DIR_ENV]: markerDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmpDir, 'none') },
        }),
      }),
      'git alias peek',
    );
    assertSeamExit(assert, r);
    const markers = JSON.parse(r.stdout);
    assert.equal(markers.length, 1);
    const [m] = markers;
    assert.equal(m.command, 'git');
    assert.equal(m.argv[0], '-c');
    assert.ok(m.argv[1].startsWith('alias.peek='), `argv[1] was ${m.argv[1]}`);
    assert.equal(m.argv[2], 'peek');
  });

  test('runGit and runHook reject a shell string before spawning', () => {
    const message = 'process-seam: args must be an argv array, not a shell string';
    const rejects = { name: 'TypeError', message };
    assert.throws(() => runGit('status --short'), rejects);
    assert.throws(() => seam.runHook('x.js', 'a b'), rejects);
    // The missing-Git-Bash path validates too, so the contract holds on every host.
    assert.throws(() => seam.runHook('x.js', 'a b', { interpreter: 'bash' }), rejects);
    assert.equal(fs.existsSync(markerDir), false);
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

  test('files that are not seam markers are ignored', () => {
    fs.writeFileSync(path.join(tmpDir, '1-1.json'), JSON.stringify(marker({})));
    fs.writeFileSync(path.join(tmpDir, 'foreign.json'), JSON.stringify({ type: 'seam:spawn-stall', command: 'other' }));
    fs.writeFileSync(path.join(tmpDir, 'note.txt'), JSON.stringify(marker({ command: 'text-file' })));
    assert.deepEqual(readInflightMarkers(tmpDir), [marker({})]);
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
