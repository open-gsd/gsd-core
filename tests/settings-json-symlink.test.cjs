/**
 * #5037 — a symlinked settings.json follows the installer's symlink policy:
 * without GSD_ALLOW_SYMLINKED_DEST a symlinked destination is refused and
 * left byte-identical; with it the write lands on the link's target and the
 * link is kept (#2393/#2875/#5301/#5946/#5978 family, applied at the one
 * `writeSettings` seam every settings writer goes through — primary, #338
 * migration, uninstall, Antigravity). Classification rows drive the
 * `writeSettings` seam directly and assert the frozen
 * SETTINGS_SYMLINK_REFUSAL code on the thrown Error. CLI rows spawn the real
 * installer/uninstaller and assert the exit code plus filesystem facts (the
 * link survives, the target is byte-identical). Install trees that are
 * reinstalled over or uninstalled come from `copyRuntimeFixture`
 * (TESTING-STANDARDS.md); the step under test stays a real installer run.
 * Child output appears only as an assertion's message argument.
 */

'use strict';

// GSD_TEST_MODE must be set before require('../bin/install.js') so the module
// skips the main CLI entry point and exports its internals (the require.main &&
// !GSD_TEST_MODE gate at the bottom of bin/install.js).
// Spawned children get an isolated env (runMinimalInstall's, or isolatedEnv for
// the hand-rolled runs below, with GSD_TEST_MODE removed), so the CLI main
// block runs there regardless.
process.env.GSD_TEST_MODE = '1';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv, setEnvForTest } = require('./helpers/isolated-env.cjs');
const { runMinimalInstall, copyRuntimeFixture } = require('./helpers/install-shared.cjs');
const { isManagedHookCommand } = require('../gsd-core/bin/lib/shell-command-projection.cjs');

const INSTALL = path.join(__dirname, '..', 'bin', 'install.js');
const { writeSettings, SETTINGS_SYMLINK_REFUSAL } = require('../bin/install.js');

const SHARED_SETTINGS = path.join('.claude', 'settings.json');
const LOCAL_SETTINGS = path.join('.claude', 'settings.local.json');

describe('settings.json symlink policy (#5037)', () => {
  let home;
  let project;

  beforeEach(() => {
    home = createTempDir('gsd-5037-home-');
    project = createTempDir('gsd-5037-project-');
  });

  afterEach(() => {
    cleanup(home);
    cleanup(project);
  });

  /**
   * Lays out `link` as a symlink to a sibling `<link>.dotfiles-target`, writing
   * `content` into the target first (content === null leaves a dangling link).
   * Replaces an existing regular file at `link`. Returns { link, target }, or
   * null after t.skip when the platform refuses symlinks.
   */
  function plantSymlinkOrSkip(t, link, content) {
    const target = `${link}.dotfiles-target`;
    fs.mkdirSync(path.dirname(link), { recursive: true });
    if (content !== null) fs.writeFileSync(target, content);
    try {
      fs.unlinkSync(link);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    try {
      fs.symlinkSync(target, link);
    } catch (error) {
      if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
        t.skip('symlink creation is not available on this platform');
        return null;
      }
      throw error;
    }
    return { link, target };
  }

  const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

  /** The file's bytes, or null when it does not exist. */
  const bytesOrNull = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : null);

  /** Byte equality of two `bytesOrNull` results (absent equals absent). */
  const sameBytes = (before, after) => (before === null ? after === null : after !== null && before.equals(after));

  /** Every GSD-managed hook command string in a settings object. */
  function managedCommands(settings) {
    const commands = [];
    for (const entries of Object.values(settings.hooks || {})) {
      for (const entry of entries) {
        for (const hook of (entry && entry.hooks) || []) {
          if (hook && typeof hook.command === 'string') commands.push(hook.command);
        }
      }
    }
    return commands.filter((command) => isManagedHookCommand(command, { surface: 'settings-json' }));
  }

  /**
   * The spawned installer/uninstaller run — hand-rolled because the sanctioned
   * runMinimalInstall asserts a zero exit, and the refusal rows assert the
   * non-zero exit itself (TESTING-STANDARDS.md's table maps the install shapes
   * only; #5952 hand-rolls the same shape). The env mirrors runMinimalInstall's:
   * isolatedEnv with HOME=root and, for global scope, an explicit --config-dir,
   * immune to ambient redirect envs.
   */
  function runInstaller(root, { scope, uninstall = false, optIn } = {}) {
    const override = {};
    if (optIn !== undefined) override.GSD_ALLOW_SYMLINKED_DEST = optIn;
    const env = isolatedEnv({ home: root, override });
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GSD_TEST_MODE;
    const args = [INSTALL, '--claude'];
    if (scope === 'global') args.push('--global', '--config-dir', path.join(root, '.claude'));
    else args.push('--local');
    if (uninstall) args.push('--uninstall');
    return runNode(args, { cwd: scope === 'global' ? project : root, env });
  }

  /** The #338 pre-state: a private local-install tree whose shared settings.json carries the managed hooks. */
  function seedSharedSettingsWithGsdEntries(t) {
    const fixture = copyRuntimeFixture({ runtime: 'claude', scope: 'local' });
    t.after(() => cleanup(fixture.root));
    const local = readJson(path.join(fixture.root, LOCAL_SETTINGS));
    assert.ok(managedCommands(local).length > 0, 'the fixture install must register GSD hooks in settings.local.json');
    fs.writeFileSync(path.join(fixture.root, SHARED_SETTINGS), JSON.stringify({ hooks: local.hooks }, null, 2));
    return fixture.root;
  }

  /** A private global-install tree whose settings.json is replaced by a symlink to a target holding the same content. */
  function installThenSymlinkSettings(t) {
    const fixture = copyRuntimeFixture({ runtime: 'claude', scope: 'global' });
    t.after(() => cleanup(fixture.root));
    const settingsPath = path.join(fixture.root, SHARED_SETTINGS);
    const files = plantSymlinkOrSkip(t, settingsPath, fs.readFileSync(settingsPath, 'utf8'));
    if (!files) return null;
    assert.ok(managedCommands(readJson(files.target)).length > 0, 'the fixture must leave GSD entries in the target');
    return { root: fixture.root, ...files };
  }

  // ---------------------------------------------------------------------------
  // Primary write — global install (the issue's exact scenario)
  // ---------------------------------------------------------------------------

  test('global install refuses a symlinked settings.json without the opt-in and leaves the link and its target unchanged, and the same tree succeeds with it', (t) => {
    const settingsPath = path.join(home, SHARED_SETTINGS);
    const files = plantSymlinkOrSkip(t, settingsPath, '{"userKey":true}\n');
    if (!files) return;
    const before = fs.readFileSync(files.target);

    const result = runInstaller(home, { scope: 'global' });

    assert.notStrictEqual(result.exitCode, 0, `the install must refuse:\n${result.stdout}\n${result.stderr}`);
    assert.ok(fs.lstatSync(settingsPath).isSymbolicLink(), 'the settings path must still be a symlink');
    assert.ok(before.equals(fs.readFileSync(files.target)), 'the target must be byte-identical');

    const control = runInstaller(home, { scope: 'global', optIn: '1' });

    assert.strictEqual(control.exitCode, 0, `the opt-in run must succeed:\n${control.stdout}\n${control.stderr}`);
    assert.ok(fs.lstatSync(settingsPath).isSymbolicLink(), 'the settings path must still be a symlink after the opt-in run');
    const target = readJson(files.target);
    assert.strictEqual(target.userKey, true, "the user's original key must survive in the target");
    assert.ok(managedCommands(target).length > 0, 'the merged GSD hooks must land in the target');
  });

  // ---------------------------------------------------------------------------
  // Primary write — local install (the portable scope)
  // ---------------------------------------------------------------------------

  test('local install refuses a symlinked settings.local.json without the opt-in, and the same tree succeeds with it', (t) => {
    const localPath = path.join(project, LOCAL_SETTINGS);
    const files = plantSymlinkOrSkip(t, localPath, '{"userKey":true}\n');
    if (!files) return;
    const before = fs.readFileSync(files.target);

    const result = runInstaller(project, { scope: 'local' });

    assert.notStrictEqual(result.exitCode, 0, `the install must refuse:\n${result.stdout}\n${result.stderr}`);
    assert.ok(fs.lstatSync(localPath).isSymbolicLink(), 'the settings path must still be a symlink');
    assert.ok(before.equals(fs.readFileSync(files.target)), 'the target must be byte-identical');

    const control = runInstaller(project, { scope: 'local', optIn: '1' });

    assert.strictEqual(control.exitCode, 0, `the opt-in run must succeed:\n${control.stdout}\n${control.stderr}`);
    assert.ok(fs.lstatSync(localPath).isSymbolicLink(), 'the settings path must still be a symlink after the opt-in run');
    const target = readJson(files.target);
    assert.strictEqual(target.userKey, true, "the user's original key must survive in the target");
    assert.ok(managedCommands(target).length > 0, 'the merged GSD hooks must land in the target');
  });

  // ---------------------------------------------------------------------------
  // Classification at the writeSettings seam — dangling links and the opt-in set
  // ---------------------------------------------------------------------------

  test('writeSettings refuses a dangling settings.json symlink even with the opt-in', (t) => {
    const dir = createTempDir('gsd-5037-dangle-');
    t.after(() => cleanup(dir));
    const link = path.join(dir, 'settings.json');
    const files = plantSymlinkOrSkip(t, link, null); // dangling: no target file is written
    if (!files) return;
    setEnvForTest(t, { GSD_ALLOW_SYMLINKED_DEST: '1' });

    assert.throws(() => writeSettings(link, { a: 1 }), (err) => err.code === SETTINGS_SYMLINK_REFUSAL.DANGLING);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link must survive the refusal');
    assert.ok(!fs.existsSync(files.target), 'no target was created');
  });

  test('writeSettings refuses a dangling settings.json symlink without the opt-in', (t) => {
    const dir = createTempDir('gsd-5037-dangle-');
    t.after(() => cleanup(dir));
    const link = path.join(dir, 'settings.json');
    const files = plantSymlinkOrSkip(t, link, null);
    if (!files) return;
    setEnvForTest(t, { GSD_ALLOW_SYMLINKED_DEST: undefined });

    assert.throws(() => writeSettings(link, { a: 1 }), (err) => err.code === SETTINGS_SYMLINK_REFUSAL.REFUSED);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link must survive the refusal');
  });

  test('writeSettings treats only 1 and true as the symlink opt-in', (t) => {
    const dir = createTempDir('gsd-5037-optin-');
    t.after(() => cleanup(dir));
    const link = path.join(dir, 'settings.json');
    const files = plantSymlinkOrSkip(t, link, '{"userKey":true}\n');
    if (!files) return;

    for (const value of ['0', '']) {
      setEnvForTest(t, { GSD_ALLOW_SYMLINKED_DEST: value });
      assert.throws(() => writeSettings(link, { a: 1 }), (err) => err.code === SETTINGS_SYMLINK_REFUSAL.REFUSED,
        `GSD_ALLOW_SYMLINKED_DEST=${JSON.stringify(value)} must refuse`);
      assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link must survive the refusal');
    }

    for (const value of ['1', 'true']) {
      setEnvForTest(t, { GSD_ALLOW_SYMLINKED_DEST: value });
      assert.doesNotThrow(() => writeSettings(link, { a: 1 }));
      assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link must survive the write-through');
      assert.strictEqual(readJson(files.target).a, 1, 'the write must land on the link target');
    }
  });

  // ---------------------------------------------------------------------------
  // #338 migration writes (local + shared) — AC(3)
  // ---------------------------------------------------------------------------

  test('the #338 migration refuses a symlinked shared settings.json without the opt-in, and the same tree succeeds with it', (t) => {
    const root = seedSharedSettingsWithGsdEntries(t);
    const shared = path.join(root, SHARED_SETTINGS);
    const files = plantSymlinkOrSkip(t, shared, fs.readFileSync(shared, 'utf8'));
    if (!files) return;
    const before = fs.readFileSync(files.target);

    const result = runInstaller(root, { scope: 'local' });

    assert.notStrictEqual(result.exitCode, 0, `the migration must refuse:\n${result.stdout}\n${result.stderr}`);
    assert.ok(fs.lstatSync(shared).isSymbolicLink(), 'the shared settings path must still be a symlink');
    assert.ok(before.equals(fs.readFileSync(files.target)), 'the target must be byte-identical (entries not stripped)');

    const control = runInstaller(root, { scope: 'local', optIn: '1' });

    assert.strictEqual(control.exitCode, 0, `the opt-in run must succeed:\n${control.stdout}\n${control.stderr}`);
    assert.ok(fs.lstatSync(shared).isSymbolicLink(), 'the shared settings path must still be a symlink after the opt-in run');
    assert.deepStrictEqual(managedCommands(readJson(files.target)), [], 'the target must have the GSD entries stripped');
    assert.ok(managedCommands(readJson(path.join(root, LOCAL_SETTINGS))).length > 0, 'the relocated entries must land in settings.local.json');
  });

  test('the #338 migration with a symlinked shared settings.json and no opt-in writes nothing to settings.local.json, and the same tree succeeds with it', (t) => {
    const root = seedSharedSettingsWithGsdEntries(t);
    const shared = path.join(root, SHARED_SETTINGS);
    const local = path.join(root, LOCAL_SETTINGS);
    const files = plantSymlinkOrSkip(t, shared, fs.readFileSync(shared, 'utf8'));
    if (!files) return;
    const localBefore = bytesOrNull(local);

    const result = runInstaller(root, { scope: 'local' });

    assert.notStrictEqual(result.exitCode, 0, `the migration must refuse:\n${result.stdout}\n${result.stderr}`);
    assert.ok(sameBytes(localBefore, bytesOrNull(local)), 'settings.local.json must be absent or byte-identical to before the run');

    const control = runInstaller(root, { scope: 'local', optIn: '1' });

    assert.strictEqual(control.exitCode, 0, `the opt-in run must succeed:\n${control.stdout}\n${control.stderr}`);
    assert.ok(fs.lstatSync(shared).isSymbolicLink(), 'the shared settings path must still be a symlink after the opt-in run');
    assert.ok(managedCommands(readJson(local)).length > 0, 'the relocated entries must land in settings.local.json');
  });

  test('the #338 migration refuses a symlinked settings.local.json without the opt-in, and the same tree succeeds with it', (t) => {
    const root = seedSharedSettingsWithGsdEntries(t);
    const local = path.join(root, LOCAL_SETTINGS);
    const shared = path.join(root, SHARED_SETTINGS);
    const files = plantSymlinkOrSkip(t, local, fs.readFileSync(local, 'utf8'));
    if (!files) return;
    const before = fs.readFileSync(files.target);
    const sharedBefore = fs.readFileSync(shared);

    const result = runInstaller(root, { scope: 'local' });

    assert.notStrictEqual(result.exitCode, 0, `the migration must refuse:\n${result.stdout}\n${result.stderr}`);
    assert.ok(fs.lstatSync(local).isSymbolicLink(), 'the local settings path must still be a symlink');
    assert.ok(before.equals(fs.readFileSync(files.target)), 'the target must be byte-identical');
    assert.ok(sharedBefore.equals(fs.readFileSync(shared)), 'the shared settings.json must be byte-identical (entries not stripped)');

    const control = runInstaller(root, { scope: 'local', optIn: '1' });

    assert.strictEqual(control.exitCode, 0, `the opt-in run must succeed:\n${control.stdout}\n${control.stderr}`);
    assert.ok(fs.lstatSync(local).isSymbolicLink(), 'the local settings path must still be a symlink after the opt-in run');
    assert.ok(managedCommands(readJson(files.target)).length > 0, 'the GSD hooks must land in the link target');
  });

  // ---------------------------------------------------------------------------
  // Uninstall write — the same seam, the same policy
  // ---------------------------------------------------------------------------

  test('uninstall refuses a symlinked settings.json without the opt-in and removes nothing, and the same tree succeeds with it', (t) => {
    const files = installThenSymlinkSettings(t);
    if (!files) return;
    const before = fs.readFileSync(files.target);

    const result = runInstaller(files.root, { scope: 'global', uninstall: true });

    assert.notStrictEqual(result.exitCode, 0, `the uninstall settings write must refuse:\n${result.stdout}\n${result.stderr}`);
    assert.ok(fs.lstatSync(files.link).isSymbolicLink(), 'the link must still be a symlink');
    assert.ok(before.equals(fs.readFileSync(files.target)), 'the target must be byte-identical');
    assert.ok(fs.existsSync(path.join(files.root, '.claude', 'gsd-core')), 'a refused uninstall must leave the installed gsd-core directory in place');

    const control = runInstaller(files.root, { scope: 'global', uninstall: true, optIn: '1' });

    assert.strictEqual(control.exitCode, 0, `uninstall failed:\n${control.stdout}\n${control.stderr}`);
    assert.ok(fs.lstatSync(files.link).isSymbolicLink(), 'the link must still be a symlink after the opt-in run');
    assert.deepStrictEqual(managedCommands(readJson(files.target)), [], 'the target must have the GSD entries removed');
  });

  // ---------------------------------------------------------------------------
  // Guard rows — AC(4): non-symlinked destinations are unchanged
  // ---------------------------------------------------------------------------

  test('a non-symlinked settings file is written exactly as before', () => {
    const local = path.join(project, LOCAL_SETTINGS);
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, '{"userKey":true}\n');

    runMinimalInstall({ runtime: 'claude', scope: 'local', root: project });

    assert.ok(fs.lstatSync(local).isFile(), 'the settings path must remain a regular file');
    const settings = readJson(local);
    assert.strictEqual(settings.userKey, true, "the user's key must survive the merge");
    assert.ok(managedCommands(settings).length > 0, 'the GSD hooks must be registered');
  });

  test('a fresh local install creates a missing settings.local.json', () => {
    runMinimalInstall({ runtime: 'claude', scope: 'local', root: project });

    const local = path.join(project, LOCAL_SETTINGS);
    assert.ok(fs.lstatSync(local).isFile(), 'the settings file must be created as a regular file');
    assert.ok(managedCommands(readJson(local)).length > 0, 'the GSD hooks must be registered');
  });
});
