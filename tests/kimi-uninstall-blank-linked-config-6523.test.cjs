/**
 * #6523: a symlinked Kimi config.toml whose target holds no GSD block (empty or newline-only) is
 * left alone by uninstall. The strip reports a blank file as GSD-only, so uninstall used to refuse
 * it (no opt-in) or rewrite the target to a new inode (opt-in), and an opted-in uninstall over a
 * GSD-only link left exactly that blank target behind, so every later plain uninstall failed.
 *
 * Oracle: unit rows call the built removeKimiHooksToml / kimiHooksTomlRemovalRefusal; CLI rows run
 * the real installer. Regular-file and GSD-block behaviour (#5949) must not move.
 */
'use strict';

const { test, describe, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runSeamAsync, assertSeamExit } = require('./helpers/process-seam.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const { resolveKimiHooksTomlDir } = require('../gsd-core/bin/lib/runtime-homes.cjs');

const INSTALL = path.join(__dirname, '..', 'bin', 'install.js');
const OPT_IN_KEY = 'GSD_ALLOW_SYMLINKED_DEST';
const ISOLATED_ENV = [
  OPT_IN_KEY, 'GSD_TEST_MODE', 'KIMI_CONFIG_DIR', 'KIMI_CODE_CONFIG_DIR', 'KIMI_SHARE_DIR', 'KIMI_CODE_HOME',
];

/** Symlink `linkPath` -> `target`; false (row skipped) where the platform cannot create one. */
function link(t, target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
  } catch (error) {
    if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip('symlink creation is not available on this platform');
      return false;
    }
    throw error;
  }
  return true;
}

/** Run `fn` with HOME/USERPROFILE and every Kimi location override pointed at/cleared for `home`. */
function withProcessHome(home, fn) {
  const keys = ['HOME', 'USERPROFILE', ...ISOLATED_ENV];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of ISOLATED_ENV) delete process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** No kill bound: these rows assert the exit and the files, not elapsed time (#7305). */
async function installerRun(home, runtime, args, { optIn = false } = {}) {
  const env = isolatedEnv({ home, override: { GSD_HOME: home } });
  for (const key of ISOLATED_ENV) delete env[key];
  if (optIn) env[OPT_IN_KEY] = '1';
  const result = await runSeamAsync(process.execPath, [INSTALL, `--${runtime}`, '--global', ...args], { cwd: home, env });
  return { ...result, output: `${result.stdout}\n${result.stderr}` };
}

const configTomlFor = (home, runtime) => withProcessHome(home, () => path.join(resolveKimiHooksTomlDir({ runtime }), 'config.toml'));

describe('removeKimiHooksToml / kimiHooksTomlRemovalRefusal over a config.toml (#6523)', () => {
  let dir;
  let cfg;
  let target;
  let gsdOnly;
  let savedOptIn;

  before(async () => {
    const seed = createTempDir('gsd-6523-seed-');
    try {
      const seeded = await installerRun(seed, 'kimi', []);
      assertSeamExit(assert, seeded, 0, `seeding install failed:\n${seeded.output}`);
      gsdOnly = fs.readFileSync(configTomlFor(seed, 'kimi'), 'utf8');
      assert.ok(gsdOnly.includes('[[hooks]]'), 'a real install must write the managed hooks block');
    } finally {
      cleanup(seed);
    }
  });

  beforeEach(() => {
    dir = createTempDir('gsd-6523-unit-');
    cfg = path.join(dir, 'config.toml');
    target = path.join(dir, 'dotfiles', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    savedOptIn = process.env[OPT_IN_KEY];
  });
  afterEach(() => {
    if (savedOptIn === undefined) delete process.env[OPT_IN_KEY];
    else process.env[OPT_IN_KEY] = savedOptIn;
    cleanup(dir);
  });

  function setOptIn(optIn) {
    if (optIn) process.env[OPT_IN_KEY] = '1';
    else delete process.env[OPT_IN_KEY];
  }

  /** Link `cfg` -> a target holding `content`, run refusal + removal, return what is observable. */
  function uninstallThroughLink(t, content, optIn) {
    fs.writeFileSync(target, content);
    if (!link(t, target, cfg)) return null;
    const inodeBefore = fs.statSync(target).ino;
    setOptIn(optIn);
    const refusal = hooksSurface.kimiHooksTomlRemovalRefusal(cfg);
    const result = hooksSurface.removeKimiHooksToml(cfg);
    return {
      refusal,
      changed: result.changed,
      bytes: fs.readFileSync(target, 'utf8'),
      sameInode: fs.statSync(target).ino === inodeBefore,
      linkKept: fs.lstatSync(cfg).isSymbolicLink(),
    };
  }

  for (const [row, label, content] of [
    [1, 'an empty file', ''],
    [3, 'a newline-only file', '\n'],
    ['3a', 'a file of spaces, a newline and a tab', '  \n\t'],
    ['3b', 'a CRLF-only file', '\r\n'],
  ]) {
    for (const optIn of [false, true]) {
      test(`row ${row}: link to ${label}, opt-in ${optIn ? 'set' : 'unset'}: no refusal, target byte-identical on the same inode`, (t) => {
        const seen = uninstallThroughLink(t, content, optIn);
        if (!seen) return;
        assert.strictEqual(seen.refusal, null);
        assert.strictEqual(seen.changed, false);
        assert.strictEqual(seen.bytes, content);
        assert.ok(seen.sameInode, 'the target must not be rewritten onto a new inode');
        assert.ok(seen.linkKept, 'the link must be kept');
      });
    }
  }

  for (const [row, label, content] of [[5, 'user keys only', 'default_model = "mine"\n'], [6, 'comment only', '# my notes\n']]) {
    for (const optIn of [false, true]) {
      test(`row ${row}: link to ${label}, opt-in ${optIn ? 'set' : 'unset'}: unchanged`, (t) => {
        const seen = uninstallThroughLink(t, content, optIn);
        if (!seen) return;
        assert.strictEqual(seen.refusal, null);
        assert.strictEqual(seen.changed, false);
        assert.strictEqual(seen.bytes, content);
        assert.ok(seen.sameInode);
      });
    }
  }

  test('row 7: link to a GSD-only block with the opt-in: target emptied, link kept', (t) => {
    const seen = uninstallThroughLink(t, gsdOnly, true);
    if (!seen) return;
    assert.strictEqual(seen.refusal, null);
    assert.strictEqual(seen.changed, true);
    assert.strictEqual(seen.bytes, '');
    assert.ok(seen.linkKept);
  });

  test('row 8: link to a GSD block without the opt-in: refused, target untouched (#5949)', (t) => {
    fs.writeFileSync(target, gsdOnly);
    if (!link(t, target, cfg)) return;
    setOptIn(false);
    assert.ok(hooksSurface.kimiHooksTomlRemovalRefusal(cfg).includes(OPT_IN_KEY), 'the refusal must name the opt-in');
    assert.throws(() => hooksSurface.removeKimiHooksToml(cfg), new RegExp(OPT_IN_KEY));
    assert.strictEqual(fs.readFileSync(target, 'utf8'), gsdOnly);
  });

  for (const optIn of [false, true]) {
    test(`row 9: a regular empty file is still removed, opt-in ${optIn ? 'set' : 'unset'}`, () => {
      fs.writeFileSync(cfg, '');
      setOptIn(optIn);
      assert.strictEqual(hooksSurface.kimiHooksTomlRemovalRefusal(cfg), null);
      assert.deepStrictEqual(hooksSurface.removeKimiHooksToml(cfg), { changed: true });
      assert.ok(!fs.existsSync(cfg));
    });

    test(`row 10: a regular GSD-only file is removed, opt-in ${optIn ? 'set' : 'unset'}`, () => {
      fs.writeFileSync(cfg, gsdOnly);
      setOptIn(optIn);
      assert.deepStrictEqual(hooksSurface.removeKimiHooksToml(cfg), { changed: true });
      assert.ok(!fs.existsSync(cfg));
    });

    test(`row 16: a dangling link is left alone, opt-in ${optIn ? 'set' : 'unset'}`, (t) => {
      if (!link(t, path.join(dir, 'missing.toml'), cfg)) return;
      setOptIn(optIn);
      assert.strictEqual(hooksSurface.kimiHooksTomlRemovalRefusal(cfg), null);
      assert.deepStrictEqual(hooksSurface.removeKimiHooksToml(cfg), { changed: false });
      assert.ok(fs.lstatSync(cfg).isSymbolicLink());
    });
  }

  // The install-side path that writes no block (the hook bundle is missing) shares the uninstall's no-op rule.
  for (const [row, label, content] of [[17, 'an empty file', ''], [18, 'a newline-only file', '\n'], [19, 'spaces, a newline and a tab', '  \n\t']]) {
    for (const optIn of [false, true]) {
      test(`row ${row}: writeKimiHooksToml with no hook bundle over a link to ${label}, opt-in ${optIn ? 'set' : 'unset'}: no throw, target byte-identical on the same inode`, (t) => {
        fs.writeFileSync(target, content);
        if (!link(t, target, cfg)) return;
        const inodeBefore = fs.statSync(target).ino;
        setOptIn(optIn);
        const emptyTargetDir = path.join(dir, 'no-hooks');
        fs.mkdirSync(emptyTargetDir);
        const result = hooksSurface.writeKimiHooksToml(cfg, emptyTargetDir, { hookOpts: {} });
        assert.strictEqual(result.changed, false);
        assert.strictEqual(fs.readFileSync(target, 'utf8'), content);
        assert.strictEqual(fs.statSync(target).ino, inodeBefore, 'the target must not be rewritten onto a new inode');
        assert.ok(fs.lstatSync(cfg).isSymbolicLink(), 'the link must be kept');
      });
    }
  }

  test('row 20: writeKimiHooksToml with no hook bundle still removes a regular blank file', () => {
    fs.writeFileSync(cfg, '\n');
    const emptyTargetDir = path.join(dir, 'no-hooks');
    fs.mkdirSync(emptyTargetDir);
    assert.deepStrictEqual(hooksSurface.writeKimiHooksToml(cfg, emptyTargetDir, { hookOpts: {} }).changed, true);
    assert.ok(!fs.existsSync(cfg));
  });

  test('[property] row 21: a link to ANY whitespace-only target is a no-op for uninstall and for the no-block install, opt-in or not', (t) => {
    const probe = path.join(dir, 'probe-link.toml');
    if (!link(t, target, probe)) return;
    fs.unlinkSync(probe);
    const emptyTargetDir = path.join(dir, 'no-hooks');
    fs.mkdirSync(emptyTargetDir);
    const whitespace = fc.array(fc.constantFrom(' ', '\t', '\r', '\n'), { maxLength: 16 }).map((chars) => chars.join(''));
    let run = 0;
    fc.assert(fc.property(whitespace, fc.boolean(), (content, optIn) => {
      run += 1;
      const sub = path.join(dir, `run-${run}`);
      fs.mkdirSync(sub);
      const linkPath = path.join(sub, 'config.toml');
      const real = path.join(sub, 'real.toml');
      fs.writeFileSync(real, content);
      fs.symlinkSync(real, linkPath, 'file');
      const inodeBefore = fs.statSync(real).ino;
      setOptIn(optIn);
      assert.strictEqual(hooksSurface.kimiHooksTomlRemovalRefusal(linkPath), null);
      assert.deepStrictEqual(hooksSurface.removeKimiHooksToml(linkPath), { changed: false });
      assert.strictEqual(hooksSurface.writeKimiHooksToml(linkPath, emptyTargetDir, { hookOpts: {} }).changed, false);
      assert.strictEqual(fs.readFileSync(real, 'utf8'), content);
      assert.strictEqual(fs.statSync(real).ino, inodeBefore);
      assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
    }));
  });
});

for (const runtime of ['kimi', 'kimi-code']) {
  describe(`${runtime}: installer over a blank symlinked config.toml (#6523)`, () => {
    let home;
    let cfg;
    let dotfile;

    beforeEach(() => {
      home = createTempDir('gsd-6523-home-');
      cfg = configTomlFor(home, runtime);
      dotfile = path.join(home, 'dotfiles', 'config.toml');
      fs.mkdirSync(path.dirname(dotfile), { recursive: true });
      fs.mkdirSync(path.dirname(cfg), { recursive: true });
    });
    afterEach(() => cleanup(home));

    const uninstall = (optIn) => installerRun(home, runtime, ['--uninstall'], { optIn });
    const inode = () => fs.statSync(dotfile).ino;

    test('row 12/13: plain uninstall over a link to an empty file exits 0 and leaves the target alone', async (t) => {
      const seeded = await installerRun(home, runtime, []);
      assertSeamExit(assert, seeded, 0, seeded.output);
      const gsdHook = path.join(path.dirname(cfg), 'hooks', 'gsd-prompt-guard.js');
      assert.ok(fs.existsSync(gsdHook), 'the seeding install must have written the GSD hook files');
      fs.unlinkSync(cfg);
      fs.writeFileSync(dotfile, '');
      if (!link(t, dotfile, cfg)) return;
      const before = inode();
      const result = await uninstall(false);
      assertSeamExit(assert, result, 0, result.output);
      assert.strictEqual(inode(), before, 'the target must stay on the same inode');
      assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), '');
      assert.ok(fs.lstatSync(cfg).isSymbolicLink());
      assert.ok(!fs.existsSync(gsdHook), 'the uninstall must still remove the GSD files');
    });

    if (runtime === 'kimi') {
      test('row 11: install, link, opted-in uninstall twice, then a plain uninstall all exit 0 on one inode', async (t) => {
        const seeded = await installerRun(home, runtime, []);
        assertSeamExit(assert, seeded, 0, seeded.output);
        fs.copyFileSync(cfg, dotfile);
        fs.unlinkSync(cfg);
        if (!link(t, dotfile, cfg)) return;
        const first = await uninstall(true);
        assertSeamExit(assert, first, 0, first.output);
        assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), '', 'the GSD-only target is emptied');
        const afterFirst = inode();
        const second = await uninstall(true);
        assertSeamExit(assert, second, 0, second.output);
        assert.strictEqual(inode(), afterFirst, 'a second opted-in uninstall must not rewrite the target');
        const third = await uninstall(false);
        assertSeamExit(assert, third, 0, third.output);
        assert.strictEqual(inode(), afterFirst);
        assert.ok(fs.lstatSync(cfg).isSymbolicLink(), 'the link must be kept');
      });
    }

    test('row 14: install over a link to an empty file with the opt-in writes the block through the link', async (t) => {
      fs.writeFileSync(dotfile, '');
      if (!link(t, dotfile, cfg)) return;
      const result = await installerRun(home, runtime, [], { optIn: true });
      assertSeamExit(assert, result, 0, result.output);
      assert.ok(fs.readFileSync(dotfile, 'utf8').includes('[[hooks]]'));
      assert.ok(fs.lstatSync(cfg).isSymbolicLink());
    });

    for (const [label, content] of [['an empty file', ''], ['a newline-only file', '\n']]) {
      test(`row 22: install over a regular config.toml that is ${label} writes the block into the same regular file`, async () => {
        fs.writeFileSync(cfg, content);
        const result = await installerRun(home, runtime, []);
        assertSeamExit(assert, result, 0, result.output);
        assert.ok(!fs.lstatSync(cfg).isSymbolicLink(), 'a regular file stays regular');
        assert.ok(fs.readFileSync(cfg, 'utf8').includes('[[hooks]]'));
      });
    }

    test('row 15: install over a missing config.toml creates it with the block', async () => {
      const result = await installerRun(home, runtime, []);
      assertSeamExit(assert, result, 0, result.output);
      assert.ok(fs.readFileSync(cfg, 'utf8').includes('[[hooks]]'));
    });
  });
}
