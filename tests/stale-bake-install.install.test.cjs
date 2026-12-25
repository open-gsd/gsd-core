/**
 * A real global install must not trigger its own stale-bake warning (#7312).
 *
 * The guard (#1688) compares file times. The installer writes
 * `~/.gsd/defaults.json` itself, so it has to write it before the agent files:
 * written after them it is newer than every agent of the same install, and the
 * first command warns although nobody edited anything.
 *
 * One install per static-frontmatter runtime, then in sequence: the first
 * command, a real edit, a second install. No sleeping and no wall-clock
 * assertions: the file times are set with utimes.
 *
 * So, tested below: a failed install gives the runtime's share of ~/.gsd back,
 * and a first install bakes from the config that it leaves on disk.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  STATIC_FRONTMATTER_RUNTIMES,
  resolveAgentDir,
  findNewestConfigMtime,
  findOldestAgentMtime,
} = require('../gsd-core/bin/lib/stale-bake-guard.cjs');
const { installFixtureTree, installerEnv, foldInstallNonce } = require('./helpers/install-shared.cjs');
const { ensureHooksDist } = require('./helpers/hooks-dist.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { cleanup } = require('./helpers.cjs');

const HOUR_MS = 3_600_000;
const INSTALL_SCRIPT = path.join(__dirname, '..', 'bin', 'install.js');
const SEEDED_AT_MS = Date.parse('2026-01-01T00:00:00Z');

/*
 * With the old order (the write in finishInstall) these pass without any
 * take-back, as a failing install did not reach the write: the failed first
 * install, next to an earlier one, the re-install, before the first finalize,
 * the exit after `failures`, the later --codex. So do the Kilo finalize (only
 * OpenCode reached the write) and the stored runtime that stays, and the blank
 * defaults.json. No test of a defaults.json that needs a repair or cannot be
 * read passes there: each asks for the copy or the message.
 */

const setMtime = (file, ms) => fs.utimesSync(file, new Date(ms), new Date(ms));

describe('stale-bake guard after a real global install (#7312)', () => {
  for (const runtime of STATIC_FRONTMATTER_RUNTIMES) {
    test(`${runtime}: a fresh install prints no warning, a later edit of defaults.json does, a second install ends it`, (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), `gsd-stalebake-install-${runtime}-`));
      const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stalebake-project-'));
      t.after(() => {
        cleanup(home);
        cleanup(project);
      });
      const guardOpts = { env: {}, homedir: () => home };
      const install = () => installFixtureTree({ runtime, scope: 'global', root: home });

      const { configDir } = install();
      const defaultsPath = path.join(home, '.gsd', 'defaults.json');
      const defaults = JSON.parse(fs.readFileSync(defaultsPath, 'utf8'));
      assert.equal(defaults.resolve_model_ids, 'omit');
      assert.equal(defaults.runtime, runtime);

      const oldest = findOldestAgentMtime(runtime, guardOpts);
      assert.ok(oldest, 'the install wrote gsd-* agent files where the guard looks');
      const newest = findNewestConfigMtime(project, guardOpts);
      assert.equal(newest.path, defaultsPath);
      assert.ok(
        newest.mtimeMs <= oldest.mtimeMs,
        `defaults.json is ${newest.mtimeMs - oldest.mtimeMs} ms newer than the oldest agent file of its own install`,
      );

      const projectConfig = path.join(project, '.planning', 'config.json');
      fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
      fs.writeFileSync(projectConfig, '{}\n');
      setMtime(projectConfig, oldest.mtimeMs - HOUR_MS);

      const firstCommand = () => {
        const result = runNode(
          [path.join(configDir, 'gsd-core', 'bin', 'gsd-tools.cjs'), 'query', 'init.progress'],
          { cwd: project, env: installerEnv(isolatedEnv({ home })), timeoutMs: INSTALL_TIMEOUT_MS },
        );
        assert.equal(result.exitCode, 0, `init.progress failed (${result.outcome}): ${result.stderr}`);
        return result.stderr;
      };
      assert.doesNotMatch(firstCommand(), /newer than the installed/);

      // Move the whole install into the past, so that the edit below is older
      // than whatever the second install writes, however fast it runs.
      const installedAt = oldest.mtimeMs - HOUR_MS;
      const agentDir = resolveAgentDir(runtime, guardOpts);
      for (const name of fs.readdirSync(agentDir)) setMtime(path.join(agentDir, name), installedAt);
      setMtime(projectConfig, installedAt - HOUR_MS);

      const overrides = { 'gsd-executor': 'openai/gpt-5' };
      fs.writeFileSync(defaultsPath, JSON.stringify({ ...defaults, model_overrides: overrides }, null, 2) + '\n');
      setMtime(defaultsPath, findOldestAgentMtime(runtime, guardOpts).mtimeMs + 1000);
      const warned = firstCommand();
      assert.match(warned, /newer than the installed/);
      assert.ok(warned.includes(defaultsPath), `the warning names defaults.json: ${warned}`);

      install();
      assert.doesNotMatch(firstCommand(), /newer than the installed/);
      assert.deepEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf8')).model_overrides, overrides);
    });
  }
});

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stalebake-home-'));
  t.after(() => cleanup(home));
  return home;
}

/** The real installer, for the runs that the fixture helper cannot do: several runtimes, or a failure. */
function runInstaller(home, args, script = INSTALL_SCRIPT) {
  ensureHooksDist();
  return runNode([script, ...args], {
    cwd: home,
    env: installerEnv(isolatedEnv({ home })),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
}

function assertInstalls(home, args) {
  const result = runInstaller(home, args);
  assert.equal(result.exitCode, 0, `install ${args.join(' ')} failed (${result.outcome}): ${result.stderr}`);
}

function assertInstallFails(home, args, stderrPattern, script) {
  const result = runInstaller(home, args, script);
  assert.notEqual(result.exitCode, 0, `install ${args.join(' ')} was expected to fail`);
  assert.match(result.stderr, stderrPattern);
}

/** A regular file where the runtime's agents directory goes: the install fails at the agent step. */
function blockAgentsDir(home, ...configSegments) {
  const configDir = path.join(home, ...configSegments);
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'agents'), 'not a directory\n');
}

const defaultsFile = (home) => path.join(home, '.gsd', 'defaults.json');
const provenanceFile = (home) => path.join(home, '.gsd', 'defaults-provenance.json');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const bytes = (home) => [defaultsFile(home), provenanceFile(home)].map((file) => fs.readFileSync(file, 'utf8'));

/** The runtimes that the provenance file names, over all of its keys. */
const claimants = (home) => [...new Set(Object.values(readJson(provenanceFile(home)).keys).flatMap((key) => key.runtimes))].sort();

/** An earlier install, with a fixed time on the defaults.json that it left. */
function installEarlier(home, runtime) {
  assertInstalls(home, [`--${runtime}`, '--global']);
  setMtime(defaultsFile(home), SEEDED_AT_MS);
}

/** Kilo's finalize step writes kilo.json; a link into a missing directory makes that write fail. */
function blockKiloFinalize(t, home) {
  const kiloDir = path.join(home, '.config', 'kilo');
  fs.mkdirSync(kiloDir, { recursive: true });
  try {
    fs.symlinkSync(path.join(home, 'missing', 'kilo.json'), path.join(kiloDir, 'kilo.json'));
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.skip('this account may not create symlinks');
    return false;
  }
  return true;
}

/**
 * A copy of the published package without scripts/changeset: the installer
 * reports that source as missing and exits after `failures`.
 */
function brokenPackage(t) {
  ensureHooksDist();
  const repo = path.join(__dirname, '..');
  const copy = tmpHome(t);
  const shipped = require('../package.json').files.filter((entry) => !/[!*]/.test(entry));
  for (const entry of [...shipped, 'package.json']) {
    const from = path.join(repo, entry);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(copy, entry), { recursive: true });
  }
  cleanup(path.join(copy, 'scripts', 'changeset'));
  return path.join(copy, 'bin', 'install.js');
}

describe('a failed install gives its share of ~/.gsd back (#7312)', () => {
  test('a failed first install leaves no ~/.gsd', (t) => {
    const home = tmpHome(t);
    blockAgentsDir(home, '.config', 'opencode');
    assertInstallFails(home, ['--opencode', '--global'], /ENOTDIR|EEXIST/);
    assert.equal(fs.existsSync(path.join(home, '.gsd')), false);
  });

  test('a failed install next to an earlier one of another runtime keeps its keys and its file time', (t) => {
    const home = tmpHome(t);
    installEarlier(home, 'codex');
    const before = readJson(defaultsFile(home));
    blockAgentsDir(home, '.config', 'opencode');
    assertInstallFails(home, ['--opencode', '--global'], /ENOTDIR|EEXIST/);
    assert.deepEqual(readJson(defaultsFile(home)), before);
    assert.equal(fs.statSync(defaultsFile(home)).mtimeMs, SEEDED_AT_MS);
    assert.deepEqual(claimants(home), ['codex']);
  });

  test('a user\'s resolve_model_ids: false is absent afterwards, which means the same, and the file time is back', (t) => {
    const home = tmpHome(t);
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    fs.writeFileSync(defaultsFile(home), '{"resolve_model_ids": false, "runtime": "gemini"}\n');
    setMtime(defaultsFile(home), SEEDED_AT_MS);
    blockAgentsDir(home, '.config', 'opencode');
    assertInstallFails(home, ['--opencode', '--global'], /ENOTDIR|EEXIST/);
    assert.deepEqual(readJson(defaultsFile(home)), { runtime: 'gemini' });
    assert.equal(fs.statSync(defaultsFile(home)).mtimeMs, SEEDED_AT_MS);
    assert.equal(fs.existsSync(provenanceFile(home)), false);
  });

  test('a failed re-install of an installed runtime changes neither file', (t) => {
    const home = tmpHome(t);
    installEarlier(home, 'opencode');
    const before = bytes(home);
    const agentsDir = path.join(home, '.config', 'opencode', 'agents');
    cleanup(agentsDir);
    fs.writeFileSync(agentsDir, 'not a directory\n');
    assertInstallFails(home, ['--opencode', '--global'], /ENOTDIR|EEXIST/);
    assert.deepEqual(bytes(home), before);
  });

  test('--opencode --kilo with a failing Kilo finalize keeps what the finished OpenCode install uses', (t) => {
    const home = tmpHome(t);
    if (!blockKiloFinalize(t, home)) return;
    assertInstallFails(home, ['--opencode', '--kilo', '--global'], /ENOENT[\s\S]*kilo\.json/);
    assert.deepEqual(readJson(defaultsFile(home)), { resolve_model_ids: 'omit', runtime: 'opencode' });
    assert.deepEqual(claimants(home), ['opencode']);
  });

  test('a failure before the first finalize of two runtimes leaves nothing', (t) => {
    const home = tmpHome(t);
    blockAgentsDir(home, '.config', 'kilo');
    assertInstallFails(home, ['--opencode', '--kilo', '--global'], /ENOTDIR|EEXIST/);
    assert.equal(fs.existsSync(path.join(home, '.gsd')), false);
  });

  test('the exit after `failures` leaves no ~/.gsd', (t) => {
    const home = tmpHome(t);
    assertInstallFails(home, ['--opencode', '--global'], /Installation incomplete/, brokenPackage(t));
    assert.equal(fs.existsSync(path.join(home, '.gsd')), false);
  });

  test('a failed --opencode install does not decide the stored runtime of a later --codex install', (t) => {
    const home = tmpHome(t);
    blockAgentsDir(home, '.config', 'opencode');
    assertInstallFails(home, ['--opencode', '--global'], /ENOTDIR|EEXIST/);
    assertInstalls(home, ['--codex', '--global']);
    assert.equal(readJson(defaultsFile(home)).runtime, 'codex');
  });
});

/** writeNonClaudeDefaults in this process, on a temp store: what another install does in between. */
function writeDefaultsIn(home, runtime) {
  const saved = { GSD_TEST_MODE: process.env.GSD_TEST_MODE, GSD_HOME: process.env.GSD_HOME };
  process.env.GSD_TEST_MODE = '1'; // keeps the require below off the installer's main block
  const { writeNonClaudeDefaults } = require('../bin/install.js');
  delete process.env.GSD_TEST_MODE;
  process.env.GSD_HOME = home;
  try {
    const takeBack = writeNonClaudeDefaults(runtime);
    return takeBack && (() => {
      delete process.env.GSD_TEST_MODE;
      process.env.GSD_HOME = home;
      try { takeBack(); } finally { restoreEnv(saved); }
    });
  } finally {
    restoreEnv(saved);
  }
}

function restoreEnv(saved) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

describe('taking a defaults.json claim back (#7312)', () => {
  test('the claim of another install made in between keeps the keys', (t) => {
    const home = tmpHome(t);
    const takeBack = writeDefaultsIn(home, 'opencode');
    writeDefaultsIn(home, 'codex');
    takeBack();
    assert.deepEqual(readJson(defaultsFile(home)), { resolve_model_ids: 'omit', runtime: 'opencode' });
    assert.deepEqual(claimants(home), ['codex']);
  });

  test('a file that somebody edited after the write keeps its own time', (t) => {
    const home = tmpHome(t);
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    fs.writeFileSync(defaultsFile(home), '{}\n');
    setMtime(defaultsFile(home), SEEDED_AT_MS);
    const takeBack = writeDefaultsIn(home, 'opencode');
    const edited = { ...readJson(defaultsFile(home)), model_profile: 'budget' };
    fs.writeFileSync(defaultsFile(home), JSON.stringify(edited));
    setMtime(defaultsFile(home), SEEDED_AT_MS + HOUR_MS);
    takeBack();
    assert.deepEqual(readJson(defaultsFile(home)), { model_profile: 'budget' });
    assert.notEqual(fs.statSync(defaultsFile(home)).mtimeMs, SEEDED_AT_MS);
  });

  test('a runtime that was installed already has nothing to take back', (t) => {
    const home = tmpHome(t);
    writeDefaultsIn(home, 'opencode');
    assert.equal(writeDefaultsIn(home, 'opencode'), null);
  });
});

const TRAILING_COMMA = '{"model_overrides": {"gsd-executor": "openai/gpt-5"},}\n';

const count = (text, part) => text.split(part).length - 1;
const NOT_AN_OBJECT = 'was not a valid JSON object, so its settings were not in effect';
const NOT_UTF8 = Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x2c, 0x7d]); // {"<two bytes no decoder keeps>",}
const FRESH = { resolve_model_ids: 'omit', runtime: 'opencode' };
const copyFile = (home, suffix = '') => `${defaultsFile(home)}.bak${suffix}`;

function seedDefaultsFile(t, content) {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
  fs.writeFileSync(defaultsFile(home), content);
  return home;
}

describe('a defaults.json that is not a JSON object is copied and written fresh (#7312)', () => {
  for (const [label, content] of [['a trailing comma', TRAILING_COMMA], ['a JSON array', '["opencode"]\n'], ['null', 'null'], ['bytes that are not UTF-8', NOT_UTF8]]) {
    test(`${label}: a fresh file, a copy byte for byte with the same mode, one message`, (t) => {
      const home = seedDefaultsFile(t, content);
      fs.chmodSync(defaultsFile(home), 0o600);
      const result = runInstaller(home, ['--opencode', '--kilo', '--global']);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(readJson(defaultsFile(home)), FRESH);
      assert.deepEqual(fs.readFileSync(copyFile(home)), Buffer.from(content));
      if (process.platform !== 'win32') assert.equal(fs.statSync(copyFile(home)).mode & 0o777, 0o600);
      assert.equal(count(result.stdout, NOT_AN_OBJECT), 1, result.stdout);
      assert.ok(result.stdout.includes(copyFile(home)), `the message names the copy: ${result.stdout}`);
    });
  }

  test('a second broken file gets its own copy and leaves the first one', (t) => {
    const home = seedDefaultsFile(t, TRAILING_COMMA);
    assertInstalls(home, ['--opencode', '--global']);
    fs.writeFileSync(defaultsFile(home), '[]\n');
    assertInstalls(home, ['--opencode', '--global']);
    assert.equal(fs.readFileSync(copyFile(home), 'utf8'), TRAILING_COMMA);
    assert.equal(fs.readFileSync(copyFile(home, '.1'), 'utf8'), '[]\n');
  });

  test('a copy that cannot be made leaves the file as it is, with one warning', (t) => {
    const home = seedDefaultsFile(t, TRAILING_COMMA);
    const { openSync } = fs;
    t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (String(file).startsWith(copyFile(home))) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      return openSync.call(fs, file, ...rest);
    });
    const log = t.mock.method(console, 'log', () => {});
    assert.equal(writeDefaultsIn(home, 'opencode'), null);
    assert.equal(writeDefaultsIn(home, 'codex'), null);
    const printed = log.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    log.mock.restore();
    assert.equal(count(printed, 'could not be copied (ENOSPC)'), 1, printed);
    assert.equal(fs.readFileSync(defaultsFile(home), 'utf8'), TRAILING_COMMA);
    assert.equal(fs.existsSync(provenanceFile(home)), false);
  });

  test('a fresh file that cannot be written leaves the original and no copy', (t) => {
    const home = seedDefaultsFile(t, TRAILING_COMMA);
    const { writeFileSync } = fs;
    t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
      // The temp file of the atomic write of defaults.json.
      if (String(file).startsWith(`${defaultsFile(home)}.tmp-`)) throw Object.assign(new Error('read-only'), { code: 'EPERM' });
      return writeFileSync.call(fs, file, ...rest);
    });
    const log = t.mock.method(console, 'log', () => {});
    assert.equal(writeDefaultsIn(home, 'opencode'), null);
    assert.equal(writeDefaultsIn(home, 'codex'), null);
    const printed = log.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    log.mock.restore();
    assert.equal(count(printed, 'Could not write'), 2, printed);
    assert.equal(count(printed, 'A copy is at'), 0, printed);
    assert.deepEqual(fs.readdirSync(path.join(home, '.gsd')).filter((name) => name.includes('.bak')), []);
    assert.equal(fs.readFileSync(defaultsFile(home), 'utf8'), TRAILING_COMMA);
  });

  test('a failed install after a repair takes its keys back and keeps the copy', (t) => {
    const home = seedDefaultsFile(t, TRAILING_COMMA);
    blockAgentsDir(home, '.config', 'opencode');
    const result = runInstaller(home, ['--opencode', '--global']);
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.stdout.includes(copyFile(home)), result.stdout);
    assert.equal(fs.readFileSync(copyFile(home), 'utf8'), TRAILING_COMMA);
    assert.equal(fs.existsSync(defaultsFile(home)), false);
    assert.equal(fs.existsSync(provenanceFile(home)), false);
  });

  test('a Codex install over a trailing comma repairs it before any config reader sees it', (t) => {
    const home = seedDefaultsFile(t, TRAILING_COMMA);
    const result = runInstaller(home, ['--opencode', '--kilo', '--codex', '--global']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(count(result.stderr, 'invalid JSON'), 0, result.stderr);
    assert.equal(count(result.stdout, NOT_AN_OBJECT), 1, result.stdout);
  });

  for (const [label, code, seed] of [
    ['a directory', 'EISDIR', (file) => fs.mkdirSync(file)], // also for root
    ['a file over 1 MiB', 'EFBIG', (file) => fs.writeFileSync(file, ' '.repeat(1024 * 1024 + 1))],
  ]) {
    test(`${label} in place of defaults.json is left alone with a warning and no copy`, (t) => {
      const home = tmpHome(t);
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      seed(defaultsFile(home));
      const result = runInstaller(home, ['--opencode', '--global']);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(result.stdout.includes(`${defaultsFile(home)} could not be read (${code})`), result.stdout);
      assert.equal(fs.existsSync(copyFile(home)), false);
      assert.equal(fs.existsSync(provenanceFile(home)), false);
    });
  }

  test('a blank defaults.json is written like a missing one, with no copy', (t) => {
    const home = seedDefaultsFile(t, ' \n');
    assertInstalls(home, ['--opencode', '--global']);
    assert.deepEqual(readJson(defaultsFile(home)), FRESH);
    assert.equal(fs.existsSync(copyFile(home)), false);
  });
});

describe('the stored runtime stays (#7312)', () => {
  test('a successful install of another runtime keeps the stored one', (t) => {
    const home = tmpHome(t);
    assertInstalls(home, ['--opencode', '--global']);
    assertInstalls(home, ['--codex', '--global']);
    assert.equal(readJson(defaultsFile(home)).runtime, 'opencode');
  });
});

/** `file name: model line` of every gsd-* agent file that has a `model:` line. */
function modelLines(agentDir) {
  return fs.readdirSync(agentDir)
    .filter((name) => name.startsWith('gsd-') && name.endsWith('.md'))
    .sort()
    .flatMap((name) => {
      const line = fs.readFileSync(path.join(agentDir, name), 'utf8').match(/^model:.*$/m);
      return line ? [`${name}: ${line[0]}`] : [];
    });
}

describe('a first install bakes what a second install bakes (#7312)', () => {
  for (const { scope, agentSegments, configSegments } of [
    { scope: 'global', agentSegments: ['.config', 'opencode', 'agents'], configSegments: ['.gsd', 'defaults.json'] },
    { scope: 'local', agentSegments: ['.opencode', 'agents'], configSegments: ['.planning', 'config.json'] },
  ]) {
    test(`opencode --${scope} with a model profile: the first install has the model lines of the second`, (t) => {
      const root = tmpHome(t);
      const configFile = path.join(root, ...configSegments);
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, '{"model_profile": "balanced"}\n');
      const install = () => {
        installFixtureTree({ runtime: 'opencode', scope, root });
        return modelLines(path.join(root, ...agentSegments));
      };
      const first = install();
      assert.ok(first.length > 0, 'the first install baked no model line');
      assert.deepEqual(install(), first);
    });
  }
});

/** Every Codex agent file, with the home path and the per-install nonce folded away. */
function codexAgents(home) {
  const agentDir = path.join(home, '.codex', 'agents');
  return Object.fromEntries(fs.readdirSync(agentDir).sort().map((name) => {
    const text = fs.readFileSync(path.join(agentDir, name), 'utf8');
    return [name, foldInstallNonce(text.split(home).join('<home>'))];
  }));
}

describe('the stored runtime of an install with several runtimes (#7312)', () => {
  test('--opencode --codex stores opencode, and the Codex agents are those of a --codex install alone', (t) => {
    const both = tmpHome(t);
    const alone = tmpHome(t);
    assertInstalls(both, ['--opencode', '--codex', '--global']);
    assertInstalls(alone, ['--codex', '--global']);
    assert.equal(readJson(defaultsFile(both)).runtime, 'opencode');
    assert.deepEqual(codexAgents(both), codexAgents(alone));
  });
});
