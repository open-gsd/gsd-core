/**
 * #5950: Cursor install and uninstall follow the symlinked-destination policy (#2393, #5301,
 * #5978) for `hooks.json`.
 *
 * Oracle: the policy the Codex and Windsurf hooks.json writers already follow. Without
 * GSD_ALLOW_SYMLINKED_DEST a symlinked hooks.json that GSD would change is refused and left
 * byte-identical (link and target); with the opt-in the link is kept and the file it points at is
 * edited, never unlinked. A dangling link is refused whatever the opt-in says. The GSD entries are
 * produced by a real install, not hand-written.
 */
'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { isManagedCursorHookEntry } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const INSTALL = path.join(__dirname, '..', 'bin', 'install.js');
const OPT_IN = 'GSD_ALLOW_SYMLINKED_DEST=1';
const USER_HOOK = { type: 'command', command: 'echo user-owned-hook' };

describe('Cursor hooks.json symlink policy (#5950)', () => {
  let home;
  let cursorDir;
  let hooksJson;
  let dotfile;

  function run(args, { optIn = false } = {}) {
    const env = isolatedEnv({ home, override: { GSD_HOME: home, CURSOR_CONFIG_DIR: cursorDir } });
    delete env.GSD_ALLOW_SYMLINKED_DEST;
    delete env.GSD_TEST_MODE;
    if (optIn) env.GSD_ALLOW_SYMLINKED_DEST = '1';
    const result = runNode([INSTALL, '--cursor', '--global', ...args], { cwd: home, env, timeoutMs: INSTALL_TIMEOUT_MS });
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  }

  const refused = (result) => result.exitCode !== 0 && result.exitCode !== null;
  const isLink = () => fs.lstatSync(hooksJson).isSymbolicLink();
  const read = (file) => fs.readFileSync(file, 'utf8');
  const entriesOf = (file) => {
    const table = JSON.parse(read(file)).hooks || {};
    return Object.values(table).flat();
  };
  const managedCount = (file) => entriesOf(file).filter((e) => isManagedCursorHookEntry(e)).length;
  const userEntries = (file) => entriesOf(file).filter((e) => !isManagedCursorHookEntry(e));

  /** What a real install of this home writes into hooks.json. */
  function installed() {
    const result = run([]);
    assert.strictEqual(result.exitCode, 0, `seeding install failed:\n${result.output}`);
    return read(hooksJson);
  }

  /** Recursive listing of the install's hooks/ and skills/ trees (a refused uninstall must keep both). */
  const trees = () => ({
    hooks: fs.readdirSync(path.join(cursorDir, 'hooks'), { recursive: true }).sort(),
    skills: fs.readdirSync(path.join(cursorDir, 'skills'), { recursive: true }).sort(),
  });
  function assertTreesKept(before) {
    assert.ok(before.hooks.length > 0 && before.skills.length > 0, 'the seeded install must have hooks/ and skills/');
    assert.deepEqual(trees(), before, 'a refused uninstall must remove no hook script or skill');
  }

  /** The same content with one user-owned sessionStart hook added. */
  function withUserHook(content) {
    const parsed = JSON.parse(content);
    parsed.hooks.sessionStart = [USER_HOOK, ...parsed.hooks.sessionStart];
    return `${JSON.stringify(parsed, null, 2)}\n`;
  }

  /** hooks.json becomes a symlink to a dotfiles file holding `content`; false (skipped) without symlinks. */
  function link(t, content) {
    if (fs.existsSync(hooksJson)) fs.unlinkSync(hooksJson);
    fs.writeFileSync(dotfile, content);
    try {
      fs.symlinkSync(dotfile, hooksJson, 'file');
    } catch (error) {
      if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
        t.skip('symlink creation is not available on this platform');
        return false;
      }
      throw error;
    }
    return true;
  }

  beforeEach(() => {
    home = createTempDir('gsd-5950-home-');
    cursorDir = path.join(home, '.cursor');
    hooksJson = path.join(cursorDir, 'hooks.json');
    dotfile = path.join(home, 'dotfiles', 'cursor-hooks.json');
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(path.dirname(dotfile), { recursive: true });
  });
  afterEach(() => cleanup(home));

  describe('uninstall', () => {
    test('GSD-only link, no opt-in: refused, link and target unchanged, user told', (t) => {
      const gsdOnly = installed();
      if (!link(t, gsdOnly)) return;
      const before = trees();
      const result = run(['--uninstall']);
      assert.ok(isLink(), 'the link must still be a symlink');
      assert.strictEqual(read(dotfile), gsdOnly, 'the target must be byte-identical');
      assert.ok(result.output.includes(OPT_IN), `the refusal must name the opt-in:\n${result.output}`);
      assert.ok(refused(result), 'a refused uninstall must exit non-zero');
      assertTreesKept(before);
    });

    test('GSD-only link, opt-in: the link stays and the target has no GSD entries', (t) => {
      const gsdOnly = installed();
      if (!link(t, gsdOnly)) return;
      const result = run(['--uninstall'], { optIn: true });
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(isLink(), 'the link must be kept');
      assert.strictEqual(managedCount(dotfile), 0, 'no GSD entry may remain in the target');
      assert.deepEqual(userEntries(dotfile), []);
    });

    test('GSD plus a user hook, opt-in: the link stays and the target keeps only the user hook', (t) => {
      const mixed = withUserHook(installed());
      if (!link(t, mixed)) return;
      const result = run(['--uninstall'], { optIn: true });
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(isLink(), 'the link must be kept');
      assert.strictEqual(managedCount(dotfile), 0);
      assert.deepEqual(userEntries(dotfile), [USER_HOOK]);
    });

    test('GSD plus a user hook, no opt-in: refused, link and target unchanged', (t) => {
      const mixed = withUserHook(installed());
      if (!link(t, mixed)) return;
      const before = trees();
      const result = run(['--uninstall']);
      assert.ok(isLink());
      assert.strictEqual(read(dotfile), mixed);
      assert.ok(refused(result));
      assertTreesKept(before);
    });

    test('unparseable hooks.json: refused before any removal, file unchanged', () => {
      installed();
      const broken = '{ not json';
      fs.writeFileSync(hooksJson, broken);
      const before = trees();
      const result = run(['--uninstall']);
      assert.ok(refused(result), `an unparseable hooks.json must refuse the uninstall:\n${result.output}`);
      assert.strictEqual(read(hooksJson), broken, 'hooks.json must be unchanged');
      assertTreesKept(before);
    });

    test('opt-in link into a read-only directory: refused before any removal, target unchanged', (t) => {
      if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) {
        t.skip('directory modes are not enforced here (Windows or root)');
        return;
      }
      const gsdOnly = installed();
      if (!link(t, gsdOnly)) return;
      const before = trees();
      const lockedDir = path.dirname(dotfile);
      fs.chmodSync(lockedDir, 0o555);
      try {
        const result = run(['--uninstall'], { optIn: true });
        assert.ok(refused(result), `a read-only link-target directory must refuse the uninstall:\n${result.output}`);
        assert.ok(isLink(), 'the link must be kept');
        assert.strictEqual(read(dotfile), gsdOnly, 'the target must be byte-identical');
        assertTreesKept(before);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }
    });

    test('a link holding no GSD entries is not refused and stays untouched', (t) => {
      installed();
      const userOnly = `${JSON.stringify({ version: 1, hooks: { sessionStart: [USER_HOOK] } }, null, 2)}\n`;
      if (!link(t, userOnly)) return;
      const result = run(['--uninstall']);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(isLink());
      assert.strictEqual(read(dotfile), userOnly);
    });

    test('regular file, GSD-only: hooks.json is removed as before', () => {
      installed();
      const result = run(['--uninstall']);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(!fs.existsSync(hooksJson), 'a GSD-only regular hooks.json is deleted');
    });

    test('regular file, GSD plus a user hook: only the user hook stays', () => {
      fs.writeFileSync(hooksJson, withUserHook(installed()));
      const result = run(['--uninstall']);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(!isLink());
      assert.strictEqual(managedCount(hooksJson), 0);
      assert.deepEqual(userEntries(hooksJson), [USER_HOOK]);
    });
  });

  describe('install', () => {
    const userOnly = `${JSON.stringify({ version: 1, hooks: { sessionStart: [USER_HOOK] } }, null, 2)}\n`;

    test('reinstall with a change, opt-in: the link stays and the target is updated', (t) => {
      if (!link(t, userOnly)) return;
      const result = run([], { optIn: true });
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(isLink(), 'the link must be kept');
      assert.ok(managedCount(dotfile) > 0, 'the target must carry the GSD entries');
      assert.deepEqual(userEntries(dotfile), [USER_HOOK], 'the user hook must survive');
    });

    test('reinstall with a change, no opt-in: refused, link and target unchanged, nothing else written', (t) => {
      if (!link(t, userOnly)) return;
      const result = run([]);
      assert.ok(isLink());
      assert.strictEqual(read(dotfile), userOnly);
      assert.ok(result.output.includes(OPT_IN), `the refusal must name the opt-in:\n${result.output}`);
      assert.ok(refused(result), 'a refused install must exit non-zero');
      assert.ok(!fs.existsSync(path.join(cursorDir, 'hooks')), 'a refused install must stage no hook scripts');
    });

    test('no-change reinstall through a link, no opt-in: still a no-op, link kept', (t) => {
      const gsdOnly = installed();
      if (!link(t, gsdOnly)) return;
      const result = run([]);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(isLink(), 'the link must be kept');
      assert.strictEqual(read(dotfile), gsdOnly, 'the target must be byte-identical');
    });

    for (const optIn of [false, true]) {
      test(`dangling link, opt-in ${optIn ? 'set' : 'unset'}: refused and the link kept`, (t) => {
        const missing = path.join(home, 'dotfiles', 'missing.json');
        try {
          fs.symlinkSync(missing, hooksJson, 'file');
        } catch (error) {
          if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
            t.skip('symlink creation is not available on this platform');
            return;
          }
          throw error;
        }
        const result = run([], { optIn });
        assert.ok(refused(result), `a dangling link must be refused:\n${result.output}`);
        assert.ok(isLink(), 'the link must be kept');
        assert.strictEqual(fs.readlinkSync(hooksJson), missing);
        assert.ok(!fs.existsSync(missing), 'nothing may be created at the link target');
      });
    }

    test('regular file: a fresh install writes it, a changed reinstall updates it, a repeat is a no-op', () => {
      const first = installed();
      assert.ok(!isLink());
      assert.ok(managedCount(hooksJson) > 0);
      const again = run([]);
      assert.strictEqual(again.exitCode, 0, again.output);
      assert.strictEqual(read(hooksJson), first, 'a repeat install must not change the file');
      fs.writeFileSync(hooksJson, userOnly);
      const updated = run([]);
      assert.strictEqual(updated.exitCode, 0, updated.output);
      assert.ok(!isLink());
      assert.ok(managedCount(hooksJson) > 0, 'a changed reinstall must restore the GSD entries');
      assert.deepEqual(userEntries(hooksJson), [USER_HOOK]);
    });
  });
});
