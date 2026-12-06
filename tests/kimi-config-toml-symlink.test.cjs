/**
 * #5949: Kimi CLI / Kimi Code install and uninstall follow the symlinked-destination
 * policy (#2393, #5301) for their native `config.toml`.
 *
 * Oracle: the policy the Codex hooks.json writer already follows. Without
 * GSD_ALLOW_SYMLINKED_DEST a symlinked config.toml is refused and left byte-identical (link and
 * target), with the opt-in the link is kept and the file it points at is edited. A GSD-only
 * target is emptied, never unlinked. The managed block is produced by a real install, not
 * hand-written.
 */
'use strict';

const { test, describe, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { resolveKimiHooksTomlDir, getGlobalConfigDir } = require('../gsd-core/bin/lib/runtime-homes.cjs');

const INSTALL = path.join(__dirname, '..', 'bin', 'install.js');
const USER_KEYS = 'default_model = "my-own-model"\n\n[providers.mine]\ntype = "custom"\n';
const OPT_IN = 'GSD_ALLOW_SYMLINKED_DEST=1';
// Everything that can point Kimi's config home away from the temp HOME, plus the policy switch and
// the test-mode switch that makes bin/install.js skip its CLI block.
const ISOLATED_ENV = [
  'GSD_ALLOW_SYMLINKED_DEST', 'GSD_TEST_MODE', 'KIMI_CONFIG_DIR', 'KIMI_CODE_CONFIG_DIR', 'KIMI_SHARE_DIR', 'KIMI_CODE_HOME',
];

for (const runtime of ['kimi', 'kimi-code']) {
  describe(`${runtime}: a symlinked config.toml (#5949)`, () => {
    let home;
    let configToml;
    let dotfile;
    let gsdOnly; // the config.toml a real global install writes into an empty home
    let beginMarker;

    function run(args, { optIn = false } = {}) {
      const env = isolatedEnv({ home, override: { GSD_HOME: home } });
      for (const key of ISOLATED_ENV) delete env[key];
      if (optIn) env.GSD_ALLOW_SYMLINKED_DEST = '1';
      const result = runNode([INSTALL, `--${runtime}`, '--global', ...args], { cwd: home, env });
      return { ...result, output: `${result.stdout}\n${result.stderr}` };
    }

    before(() => {
      const seedHome = createTempDir('gsd-5949-seed-');
      const savedHome = process.env.HOME;
      const savedProfile = process.env.USERPROFILE;
      process.env.HOME = seedHome;
      process.env.USERPROFILE = seedHome;
      const savedKimi = Object.fromEntries(ISOLATED_ENV.map((key) => [key, process.env[key]]));
      for (const key of ISOLATED_ENV) delete process.env[key];
      try {
        home = seedHome;
        configToml = path.join(resolveKimiHooksTomlDir({ runtime }), 'config.toml');
        const seeded = run([]);
        assert.strictEqual(seeded.exitCode, 0, `seeding install failed:\n${seeded.output}`);
        gsdOnly = fs.readFileSync(configToml, 'utf8');
        beginMarker = splitLines(gsdOnly)[0];
        assert.ok(gsdOnly.includes('[[hooks]]'), 'a real install must write the managed hooks block');
      } finally {
        process.env.HOME = savedHome;
        process.env.USERPROFILE = savedProfile;
        for (const [key, value] of Object.entries(savedKimi)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        cleanup(seedHome);
      }
    });

    let savedHome;
    let savedProfile;
    let savedKimi;
    beforeEach(() => {
      home = createTempDir('gsd-5949-home-');
      savedHome = process.env.HOME;
      savedProfile = process.env.USERPROFILE;
      savedKimi = Object.fromEntries(ISOLATED_ENV.map((key) => [key, process.env[key]]));
      for (const key of ISOLATED_ENV) delete process.env[key];
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      configToml = path.join(resolveKimiHooksTomlDir({ runtime }), 'config.toml');
      dotfile = path.join(home, 'dotfiles', 'config.toml');
      fs.mkdirSync(path.dirname(configToml), { recursive: true });
      fs.mkdirSync(path.dirname(dotfile), { recursive: true });
      // A real install leaves the runtime's own config dir behind; uninstall returns early when it is
      // missing, before it reaches Kimi's native config.toml.
      fs.mkdirSync(getGlobalConfigDir(runtime), { recursive: true });
    });
    afterEach(() => {
      process.env.HOME = savedHome;
      process.env.USERPROFILE = savedProfile;
      for (const [key, value] of Object.entries(savedKimi)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      cleanup(home);
    });

    /** config.toml as a symlink to a dotfiles file holding `content`; false (skipped) without symlinks. */
    function linked(t, content) {
      fs.writeFileSync(dotfile, content);
      try {
        fs.symlinkSync(dotfile, configToml, 'file');
      } catch (error) {
        if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
          t.skip('symlink creation is not available on this platform');
          return false;
        }
        throw error;
      }
      return true;
    }

    const isLink = () => fs.lstatSync(configToml).isSymbolicLink();

    for (const [label, content] of [['GSD-only', () => gsdOnly], ['mixed', () => `${USER_KEYS}\n${gsdOnly}`]]) {
      test(`uninstall, ${label}: refused without the opt-in, link and target untouched`, (t) => {
        const body = content();
        if (!linked(t, body)) return;
        const result = run(['--uninstall']);
        assert.ok(isLink(), 'the link must still be a symlink');
        assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), body, 'the target must be byte-identical');
        assert.ok(result.output.includes(OPT_IN), `the refusal must name the opt-in:\n${result.output}`);
        assert.ok(result.exitCode !== 0 && result.exitCode !== null, 'a refused uninstall must exit non-zero');
      });
    }

    test('uninstall, GSD-only: with the opt-in the target is emptied and the link is kept', (t) => {
      if (!linked(t, gsdOnly)) return;
      run(['--uninstall'], { optIn: true });
      assert.ok(isLink(), 'the link must be kept');
      assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), '', 'a GSD-only target is emptied, not deleted');
    });

    test('uninstall, mixed: with the opt-in only the GSD block goes and user keys stay', (t) => {
      if (!linked(t, `${USER_KEYS}\n${gsdOnly}`)) return;
      run(['--uninstall'], { optIn: true });
      assert.ok(isLink(), 'the link must be kept');
      const after = fs.readFileSync(dotfile, 'utf8');
      assert.ok(after.includes('my-own-model') && after.includes('[providers.mine]'), 'user keys must stay');
      assert.ok(!after.includes(beginMarker), 'the GSD block must be gone');
    });

    test('install over a link to a user-owned file: refused without the opt-in, link and target untouched', (t) => {
      if (!linked(t, USER_KEYS)) return;
      const result = run([]);
      assert.ok(isLink(), 'the link must still be a symlink');
      assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), USER_KEYS, 'the target must be byte-identical');
      assert.ok(result.output.includes(OPT_IN), `the refusal must name the opt-in:\n${result.output}`);
      assert.ok(result.exitCode !== 0 && result.exitCode !== null, 'a refused install must exit non-zero');
      assert.strictEqual(fs.existsSync(path.join(path.dirname(configToml), 'hooks')), false, 'nothing else may be installed before the refusal');
    });

    test('install over a link to a user-owned file: with the opt-in the block lands in the target and the link is kept', (t) => {
      if (!linked(t, USER_KEYS)) return;
      const result = run([], { optIn: true });
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(isLink(), 'the link must be kept');
      const after = fs.readFileSync(dotfile, 'utf8');
      assert.ok(after.includes('my-own-model'), 'user keys must stay');
      assert.ok(after.includes('[[hooks]]') && after.includes(beginMarker), 'the managed block must be in the target');
    });

    test('a link chain is followed to its final file and every link is kept (opt-in set)', (t) => {
      const middle = path.join(home, 'dotfiles', 'middle.toml');
      fs.writeFileSync(dotfile, `${USER_KEYS}\n${gsdOnly}`);
      try {
        fs.symlinkSync(dotfile, middle, 'file');
        fs.symlinkSync(middle, configToml, 'file');
      } catch (error) {
        if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip('symlink creation is not available'); return; }
        throw error;
      }
      run(['--uninstall'], { optIn: true });
      assert.ok(isLink() && fs.lstatSync(middle).isSymbolicLink(), 'both links must be kept');
      const after = fs.readFileSync(dotfile, 'utf8');
      assert.ok(after.includes('my-own-model') && !after.includes(beginMarker), 'the final file is edited');
    });

    test('uninstall leaves a symlinked config.toml that holds no GSD block alone and does not refuse', (t) => {
      if (!linked(t, USER_KEYS)) return;
      const result = run(['--uninstall']);
      assert.ok(isLink(), 'the link must be kept');
      assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), USER_KEYS, 'the target must be byte-identical');
      assert.ok(!result.output.includes(OPT_IN), `there was nothing to strip, so nothing to refuse:\n${result.output}`);
    });

    for (const optIn of [false, true]) {
      test(`a dangling link is never replaced or deleted (opt-in ${optIn ? 'set' : 'unset'})`, (t) => {
        const missing = path.join(home, 'gone', 'config.toml');
        try {
          fs.symlinkSync(missing, configToml, 'file');
        } catch (error) {
          if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip('symlink creation is not available'); return; }
          throw error;
        }
        run(['--uninstall'], { optIn });
        assert.ok(isLink(), 'uninstall must leave the dangling link');
        run([], { optIn });
        assert.ok(isLink(), 'install must not replace the dangling link with a regular file');
        assert.strictEqual(fs.existsSync(path.dirname(missing)), false, 'nothing may be created through the dangling link');
      });
    }

    test('regular files are unchanged: install writes the block, uninstall removes a GSD-only file', () => {
      const installed = run([]);
      assert.strictEqual(installed.exitCode, 0, installed.output);
      assert.ok(fs.readFileSync(configToml, 'utf8').includes('[[hooks]]'), 'install writes the block into a regular file');
      run(['--uninstall']);
      assert.strictEqual(fs.existsSync(configToml), false, 'a regular GSD-only config.toml is removed');
    });
  });
}

// #6522: the native config.toml step is the LAST thing uninstall does, so a refusal there used to land
// after the profile marker, agents, skills and hooks were already gone. Oracle: the Windsurf (#5978),
// Copilot (#5946) and Codex (#5716) uninstalls refuse before their first removal.
for (const runtime of ['kimi', 'kimi-code']) {
  describe(`${runtime}: an uninstall that cannot finish config.toml removes nothing (#6522)`, () => {
    let home;
    let configToml;
    let dotfile;
    let saved;

    function run(args, { optIn = false } = {}) {
      const env = isolatedEnv({ home, override: { GSD_HOME: home } });
      for (const key of ISOLATED_ENV) delete env[key];
      if (optIn) env.GSD_ALLOW_SYMLINKED_DEST = '1';
      const result = runNode([INSTALL, `--${runtime}`, '--global', ...args], { cwd: home, env });
      return { ...result, output: `${result.stdout}\n${result.stderr}` };
    }

    /** Every path under `dir` with its kind, sorted: a tree diff that sees a removed file. */
    function tree(dir) {
      return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((entry) => `${path.join(entry.parentPath || entry.path, entry.name)}${entry.isDirectory() ? '/' : ''}`)
        .sort();
    }

    /** Whether the process can create a file in `dir` despite its mode bits (root, Windows). */
    function canWriteIn(dir) {
      const probe = path.join(dir, '.probe-6522');
      try {
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
        return true;
      } catch (_) {
        return false;
      }
    }

    beforeEach(() => {
      home = createTempDir('gsd-6522-home-');
      saved = Object.fromEntries([...ISOLATED_ENV, 'HOME', 'USERPROFILE'].map((key) => [key, process.env[key]]));
      for (const key of ISOLATED_ENV) delete process.env[key];
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      configToml = path.join(resolveKimiHooksTomlDir({ runtime }), 'config.toml');
      dotfile = path.join(home, 'dotfiles', 'config.toml');
      const installed = run([]);
      assert.strictEqual(installed.exitCode, 0, `seeding install failed:\n${installed.output}`);
    });
    afterEach(() => {
      for (const dir of [path.dirname(dotfile), path.dirname(configToml)]) {
        try { fs.chmodSync(dir, 0o755); } catch (_) { /* absent */ }
      }
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      cleanup(home);
    });

    /** Move the installed config.toml behind a link to a dotfiles copy; false (skipped) without symlinks. */
    function link(t, extra = '') {
      fs.mkdirSync(path.dirname(dotfile), { recursive: true });
      fs.writeFileSync(dotfile, `${extra}${fs.readFileSync(configToml, 'utf8')}`);
      fs.unlinkSync(configToml);
      try {
        fs.symlinkSync(dotfile, configToml, 'file');
      } catch (error) {
        if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
          t.skip('symlink creation is not available on this platform');
          return false;
        }
        throw error;
      }
      return true;
    }

    function assertRefusedWhole(result, before) {
      assert.ok(result.exitCode !== 0 && result.exitCode !== null, `a refused uninstall must exit non-zero:\n${result.output}`);
      assert.ok(result.output.includes('Nothing was uninstalled.'), `the refusal must say nothing was removed:\n${result.output}`);
      assert.ok(!/^\s+at .*:\d+:\d+\)?$/m.test(result.output) && !/^Node\.js v\d+/m.test(result.output), `no stack trace:\n${result.output}`);
      assert.deepStrictEqual(tree(home), before, 'every installed path must still be there');
    }

    test('a symlinked config.toml without the opt-in refuses before the first removal', (t) => {
      if (!link(t, 'default_model = "my-own-model"\n\n')) return;
      const before = tree(home);
      const body = fs.readFileSync(dotfile, 'utf8');
      const result = run(['--uninstall']);
      assertRefusedWhole(result, before);
      assert.ok(result.output.includes(OPT_IN), `the refusal must name the opt-in:\n${result.output}`);
      assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), body, 'the link target must be byte-identical');
      assert.ok(fs.lstatSync(configToml).isSymbolicLink(), 'the link must be kept');
    });

    test('a symlinked config.toml whose target directory cannot take the temp file refuses before the first removal', (t) => {
      if (!link(t, 'default_model = "my-own-model"\n\n')) return;
      fs.chmodSync(path.dirname(dotfile), 0o555);
      if (canWriteIn(path.dirname(dotfile))) {
        t.skip('this process can write into a mode 0555 directory (root or Windows), so the failure cannot be forced');
        return;
      }
      const before = tree(home);
      const result = run(['--uninstall'], { optIn: true });
      assertRefusedWhole(result, before);
      assert.ok(result.output.includes(fs.realpathSync(path.dirname(dotfile))), `the refusal must name the directory:\n${result.output}`);
    });

    test('a regular config.toml in a directory that cannot take the temp file refuses before the first removal', (t) => {
      const dir = path.dirname(configToml);
      fs.writeFileSync(configToml, `default_model = "my-own-model"\n\n${fs.readFileSync(configToml, 'utf8')}`);
      fs.chmodSync(dir, 0o555);
      if (canWriteIn(dir)) {
        t.skip('this process can write into a mode 0555 directory (root or Windows), so the failure cannot be forced');
        return;
      }
      const before = tree(home);
      const result = run(['--uninstall']);
      assertRefusedWhole(result, before);
    });

    test('with the opt-in and a writable target the uninstall still completes and keeps the link', (t) => {
      if (!link(t, 'default_model = "my-own-model"\n\n')) return;
      const result = run(['--uninstall'], { optIn: true });
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(fs.lstatSync(configToml).isSymbolicLink(), 'the link must be kept');
      const after = fs.readFileSync(dotfile, 'utf8');
      assert.ok(after.includes('my-own-model') && !after.includes('[[hooks]]'), 'only the GSD block goes');
      assert.ok(!result.output.includes('Nothing was uninstalled.'));
    });

    test('a link to a file with no GSD block is not refused and the uninstall completes', (t) => {
      if (!link(t)) return;
      fs.writeFileSync(dotfile, 'default_model = "my-own-model"\n');
      const result = run(['--uninstall']);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.ok(!result.output.includes('Nothing was uninstalled.'));
      assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), 'default_model = "my-own-model"\n');
    });

    test('a regular GSD-only config.toml and an absent one are unchanged: the uninstall completes', () => {
      const withFile = run(['--uninstall']);
      assert.strictEqual(withFile.exitCode, 0, withFile.output);
      assert.strictEqual(fs.existsSync(configToml), false, 'a regular GSD-only config.toml is removed');
      const again = run(['--uninstall']);
      assert.ok(!again.output.includes('Nothing was uninstalled.'), again.output);
    });
  });
}
