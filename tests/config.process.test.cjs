'use strict';

/**
 * Process-contract cases of the config suite (#5681; ADR-6315 item 16). Each case
 * here is about what a separate process does, which is why it starts one, and its
 * title says why: a save or a project creation that must return instead of waiting
 * on a named pipe, a temp name that held the saver's pid, a file mode decided under
 * a umask the child sets, and a lock held by another live process. The rest of the
 * config suite runs in-process in tests/config.test.cjs, and its platform-sensitive
 * cases in tests/config.platform.test.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, installSpawnEnv, suppressFdAsync, TOOLS_PATH } = require('./helpers.cjs');
const { runNode, OUTCOME, requireExited } = require('./helpers/process-seam.cjs');
const { defaultsStoreHome, unusableStoreWarned } = require('./helpers/defaults-store.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const configLib = require('../gsd-core/bin/lib/config.cjs');
const configLoader = require('../gsd-core/bin/lib/config-loader.cjs');

// A child script's way to the context `cmdConfigSaveDefaults` takes (#6897).
const LOAD_CONTEXT_STUB = `const { stubProjectContext } = require(${JSON.stringify(require.resolve('./helpers/project-context-stub.cjs'))});`;

// The store is a config file like any other (#5759): it is read as a bounded regular
// file, so a FIFO there cannot block the save, and it is replaced through a temp file
// created exclusively under a random name, so nothing planted beside it is opened.
describe('#5681: the defaults store is read bounded and replaced through an exclusive temp file', {
  skip: process.platform === 'win32' ? 'no FIFOs on Windows' : false,
}, () => {
  const CONFIG_LIB_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config.cjs');
  const PATCH = JSON.stringify({ model_profile: 'balanced' });

  const seedStore = (t, contents) => defaultsStoreHome(t, contents, { makeDir: true });

  // mkfifo runs inside a node child, so the spawn goes through the process seam.
  function makeFifo(fifoPath) {
    const r = runNode(['-e', 'require("node:child_process").execFileSync("mkfifo", [process.argv[1]])', fifoPath], {
      env: installSpawnEnv({}),
    });
    assert.strictEqual(r.exitCode, 0, `mkfifo must succeed: ${r.summary}`);
  }

  test('a FIFO at defaults.json is refused instead of waited on, and is left a FIFO (real process: a read that waited on the FIFO would hang the test runner)', (t) => {
    const { gsdHome, defaultsPath } = seedStore(t);
    makeFifo(defaultsPath);

    const r = runNode([TOOLS_PATH, '--json-errors', 'config-save-defaults', PATCH], {
      cwd: gsdHome,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    });

    assert.strictEqual(r.outcome, OUTCOME.EXITED, `the save must return, not block on the FIFO: ${r.summary}`);
    assert.strictEqual(r.exitCode, 1, r.summary);
    assert.strictEqual(JSON.parse(r.stderr.trim()).reason, 'config_defaults_invalid');
    assert.ok(fs.lstatSync(defaultsPath).isFIFO(), 'the FIFO is left as it was');
  });

  // New-project creation reads the store as the save does, so a FIFO there
  // cannot block project creation either, and is reported as a store it cannot use.
  test('a FIFO at defaults.json does not block config-new-project, and is reported as unusable (real process first: a read that waited on the FIFO would hang the test runner)', async (t) => {
    const { gsdHome, defaultsPath } = seedStore(t);
    makeFifo(defaultsPath);
    const newProjectDir = () => {
      const dir = createTempDir('gsd-5681-proj-');
      t.after(() => cleanup(dir));
      return dir;
    };

    // In a child first: a read that blocked on the FIFO would hang this process.
    const projectDir = newProjectDir();
    const r = runNode([TOOLS_PATH, 'config-new-project', '{}'], {
      cwd: projectDir,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    });

    assert.strictEqual(r.outcome, OUTCOME.EXITED, `project creation must return, not block on the FIFO: ${r.summary}`);
    assert.strictEqual(r.exitCode, 0, r.summary);
    assert.ok(fs.existsSync(path.join(projectDir, '.planning', 'config.json')), 'the project config is written');
    assert.ok(fs.lstatSync(defaultsPath).isFIFO(), 'the FIFO is left as it was');

    // Then in-process, where the loader's record of the stores it warned about can be read.
    const savedGsdHome = process.env.GSD_HOME;
    process.env.GSD_HOME = gsdHome;
    configLoader._resetRuntimeWarningCacheForTests();
    t.after(() => {
      if (savedGsdHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = savedGsdHome;
      configLoader._resetRuntimeWarningCacheForTests();
    });
    // The verb's result goes to fd 1; the loader's warning goes through process.stderr.write.
    t.mock.method(process.stderr, 'write', () => true);
    await suppressFdAsync(1, () => {
      configLib.cmdConfigNewProject(stubProjectContext(newProjectDir()), '{}', false);
    });

    assert.strictEqual(unusableStoreWarned(defaultsPath), true, 'the FIFO is reported as a store that could not be used');
  });

  // The pre-fix temp name was `<store>.tmp-<pid>`, so the child plants its own
  // pid-keyed entry before it saves. A random-suffixed exclusive temp never meets it.
  const PLANTED_TMP_SCRIPT = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const { execFileSync } = require("node:child_process");',
    'const config = require(process.argv[1]);',
    'const gsdHome = process.argv[2];',
    LOAD_CONTEXT_STUB,
    'const planted = path.join(gsdHome, ".gsd", "defaults.json") + ".tmp-" + process.pid;',
    'if (process.argv[3] === "fifo") execFileSync("mkfifo", [planted]);',
    'else fs.symlinkSync(process.argv[4], planted);',
    'config.cmdConfigSaveDefaults(stubProjectContext(gsdHome), process.argv[5], false);',
  ].join('\n');

  function saveWithPlanted(gsdHome, kind, victim = '') {
    return requireExited(runNode(['-e', PLANTED_TMP_SCRIPT, CONFIG_LIB_PATH, gsdHome, kind, victim, PATCH], {
      cwd: gsdHome,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    }), `save with a planted ${kind}`);
  }

  test('a symlink planted at the old predictable temp name is not written through (real process: that name ended in the saver\'s own pid)', (t) => {
    const { gsdHome, defaultsPath } = seedStore(t, JSON.stringify({ runtime: 'codex' }));
    const victim = path.join(gsdHome, 'victim.txt');
    fs.writeFileSync(victim, 'ORIGINAL');

    const r = saveWithPlanted(gsdHome, 'symlink', victim);

    assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
    assert.strictEqual(r.exitCode, 0, r.summary);
    assert.strictEqual(fs.readFileSync(victim, 'utf-8'), 'ORIGINAL', 'the link target is never written');
    assert.ok(fs.lstatSync(defaultsPath).isFile(), 'the store is a regular file, not the planted link');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' });
  });

  // The store is replaced by rename, so the replacement's creation mode is what the
  // store ends with: a private store must not come back group- and world-readable.
  // The child sets umask 022 itself, so the row does not depend on the runner's
  // umask (under 077 a default-mode replacement is 0600 anyway). With "stat-fails",
  // the child makes the mode lookup on the store fail, as a store swapped or
  // unmounted between the read and the lookup would.
  const MODE_SCRIPT = [
    'const fs = require("node:fs");',
    'const config = require(process.argv[1]);',
    'const gsdHome = process.argv[2];',
    LOAD_CONTEXT_STUB,
    'if (process.argv[3] === "stat-fails") {',
    '  const store = fs.realpathSync(require("node:path").join(gsdHome, ".gsd", "defaults.json"));',
    '  const statSync = fs.statSync;',
    '  fs.statSync = function (p, ...rest) {',
    '    if (String(p) === store) throw Object.assign(new Error("EIO: simulated stat failure"), { code: "EIO" });',
    '    return statSync.call(fs, p, ...rest);',
    '  };',
    '}',
    'process.umask(0o022);',
    'config.cmdConfigSaveDefaults(stubProjectContext(gsdHome), process.argv[4], false);',
  ].join('\n');

  // A 0400 store can be read but not opened for writing; the save replaces it by rename.
  for (const [label, kind, mode] of [['a save keeps the store file mode', 'plain', 0o600],
    ['a save over a read-only 0400 store succeeds and keeps its mode', 'plain', 0o400],
    ['a save whose mode lookup fails does not widen the store', 'stat-fails', 0o600]]) {
    test(`${label} (real process: the umask is process-wide)`, (t) => {
      const { gsdHome, defaultsPath } = seedStore(t, JSON.stringify({ runtime: 'codex' }));
      fs.chmodSync(defaultsPath, mode);
      const modeBefore = fs.statSync(defaultsPath).mode;

      const r = runNode(['-e', MODE_SCRIPT, CONFIG_LIB_PATH, gsdHome, kind, PATCH], {
        cwd: gsdHome,
        env: installSpawnEnv({ GSD_HOME: gsdHome }),
      });

      assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
      assert.strictEqual(r.exitCode, 0, r.summary);
      assert.strictEqual(fs.statSync(defaultsPath).mode, modeBefore);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' });
    });
  }

  test('a FIFO planted at the old predictable temp name does not hang the save (real process: a save that waited on the FIFO would hang the test runner)', (t) => {
    const { gsdHome, defaultsPath } = seedStore(t, JSON.stringify({ runtime: 'codex' }));

    const r = saveWithPlanted(gsdHome, 'fifo');

    assert.strictEqual(r.outcome, OUTCOME.EXITED, `the save must return, not block on the planted FIFO: ${r.summary}`);
    assert.strictEqual(r.exitCode, 0, r.summary);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(defaultsPath, 'utf-8')), { runtime: 'codex', model_profile: 'balanced' });
  });
});

describe('#5681: config-save-defaults names the live process that holds the lock', () => {
  // The holder is a process this test spawns and keeps alive until the test ends,
  // so the lock names a live pid other than the saver's on any host. The save runs
  // in a child that takes the lock with no wait, so a held lock is refused on the
  // first look instead of after the 30 s default.
  const CONFIG_LIB_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'config.cjs');
  const INSTALLER_MIGRATIONS_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'installer-migrations.cjs');
  const CLI_EXIT_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'cli-exit.cjs');
  const HELD_LOCK_SCRIPT = [
    'const [configPath, migrationsPath, cliExitPath, gsdHome, settings] = process.argv.slice(1);',
    LOAD_CONTEXT_STUB,
    'const installerMigrations = require(migrationsPath);',
    'const realAcquire = installerMigrations.acquireInstallMigrationLock;',
    'installerMigrations.acquireInstallMigrationLock = (dir) => realAcquire(dir, { timeoutMs: 0 });',
    'const cliExit = require(cliExitPath);',
    'cliExit.setJsonErrorMode(true);',
    'try {',
    '  require(configPath).cmdConfigSaveDefaults(stubProjectContext(gsdHome), settings, false);',
    '} catch (err) {',
    '  if (!(err instanceof cliExit.ExitError)) throw err;',
    '  process.exitCode = 1;',
    '}',
  ].join('\n');

  function liveHolderPid(t) {
    const { spawn } = require('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
    t.after(() => holder.kill('SIGKILL'));
    return holder.pid;
  }

  function heldStore(t, lockPayload) {
    const gsdHome = createTempDir('gsd-5681-held-');
    t.after(() => cleanup(gsdHome));
    const defaultsPath = path.join(gsdHome, '.gsd', 'defaults.json');
    const lockPath = path.join(gsdHome, '.gsd', require(INSTALLER_MIGRATIONS_PATH).INSTALL_MIGRATION_LOCK_NAME);
    fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
    fs.writeFileSync(defaultsPath, '{"mode":"interactive"}');
    fs.writeFileSync(lockPath, JSON.stringify(lockPayload) + '\n');
    const save = () => requireExited(runNode(['-e', HELD_LOCK_SCRIPT, CONFIG_LIB_PATH, INSTALLER_MIGRATIONS_PATH, CLI_EXIT_PATH, gsdHome, '{"mode":"yolo"}'], {
      cwd: gsdHome,
      env: installSpawnEnv({ GSD_HOME: gsdHome }),
    }), 'save under a held lock');
    return { defaultsPath, lockPath, save };
  }

  test('a lock held by another live process is a typed refusal that names the holder, and nothing is written (real processes: the holder must be alive and not the saver)', (t) => {
    const pid = liveHolderPid(t);
    const { defaultsPath, lockPath, save } = heldStore(t, { pid, acquiredAt: '2026-11-07T00:00:00.000Z' });

    const r = save();

    assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
    assert.strictEqual(r.exitCode, 1, r.summary);
    const error = JSON.parse(r.stderr.trim());
    assert.strictEqual(error.reason, 'config_defaults_lock_unavailable');
    assert.deepStrictEqual({ pid: error.holder_pid, since: error.holder_since }, { pid, since: '2026-11-07T00:00:00.000Z' });
    assert.strictEqual(error.lock_path, lockPath);
    assert.strictEqual(fs.readFileSync(defaultsPath, 'utf-8'), '{"mode":"interactive"}');
    assert.ok(fs.existsSync(lockPath), "another process's lock is left in place");
  });

  test('a lock that names a pid but no start time is refused with the pid and no holder_since (real processes: the holder must be alive and not the saver)', (t) => {
    const pid = liveHolderPid(t);
    const { save } = heldStore(t, { pid });

    const r = save();

    assert.strictEqual(r.exitCode, 1, r.summary);
    const error = JSON.parse(r.stderr.trim());
    assert.strictEqual(error.reason, 'config_defaults_lock_unavailable');
    assert.strictEqual(error.holder_pid, pid);
    assert.strictEqual(Object.hasOwn(error, 'holder_since'), false);
  });
});
