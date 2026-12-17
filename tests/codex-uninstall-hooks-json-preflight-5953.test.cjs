/**
 * #5953: a Codex uninstall that cannot finish its hooks.json step removes nothing.
 *
 * The hooks.json strip runs after skills, agent .toml files and config.toml are already gone, so a
 * symlinked (no GSD_ALLOW_SYMLINKED_DEST), dangling or unparseable hooks.json used to surface as an
 * uncaught throw over a half-removed install. Oracle: the Windsurf (#5978), Kimi (#6522) and Codex
 * config.toml (#5716) uninstalls refuse before their first removal, print "Nothing was uninstalled."
 * and exit 1. The install is produced by a real `--codex --global` run, never hand-written.
 */
'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { getGlobalConfigDir } = require('../gsd-core/bin/lib/runtime-homes.cjs');
const {
  codexHooksJsonRemovalRefusal,
  readCodexHooksJson,
  removeCodexHooksJsonEvent,
} = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const INSTALL = path.join(__dirname, '..', 'bin', 'install.js');
const ISOLATED_ENV = ['GSD_ALLOW_SYMLINKED_DEST', 'GSD_TEST_MODE', 'CODEX_HOME'];
const OPT_IN = 'GSD_ALLOW_SYMLINKED_DEST';
const SYMLINK_UNAVAILABLE = ['EPERM', 'EACCES', 'ENOTSUP'];

/** Every path under `dir` with its kind and content (link target for a symlink), sorted. */
function snapshot(dir) {
  const rows = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      const rel = path.relative(dir, full);
      if (stat.isSymbolicLink()) {
        rows.push(`${rel} -> ${fs.readlinkSync(full)}`);
      } else if (stat.isDirectory()) {
        rows.push(`${rel}/`);
        walk(full);
      } else {
        rows.push(`${rel}\n${fs.readFileSync(full, 'utf8')}`);
      }
    }
  };
  walk(dir);
  return rows;
}

/** Every `command` string anywhere inside a parsed hooks.json that names a GSD hook. */
function gsdCommands(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) gsdCommands(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'command' && typeof item === 'string' && /gsd/i.test(item)) found.push(item);
      else gsdCommands(item, found);
    }
  }
  return found;
}

describe('codex uninstall: a hooks.json the removal cannot handle removes nothing (#5953)', () => {
  let home;
  let saved;
  let codexDir;
  let hooksJson;
  let skillsDir;
  let dotfile;

  function run(args, { optIn = false } = {}) {
    const env = isolatedEnv({ home, override: { GSD_HOME: home } });
    for (const key of ISOLATED_ENV) delete env[key];
    if (optIn) env[OPT_IN] = '1';
    const result = runNode([INSTALL, '--codex', '--global', ...args], { cwd: home, env });
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  }

  beforeEach(() => {
    home = createTempDir('gsd-5953-home-');
    saved = Object.fromEntries([...ISOLATED_ENV, 'HOME', 'USERPROFILE'].map((key) => [key, process.env[key]]));
    for (const key of ISOLATED_ENV) delete process.env[key];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    codexDir = getGlobalConfigDir('codex');
    hooksJson = path.join(codexDir, 'hooks.json');
    // Codex skills live under ~/.agents/skills, outside the config dir, so the snapshot of codexDir
    // alone would miss their removal.
    skillsDir = path.join(home, '.agents', 'skills');
    dotfile = path.join(home, 'dotfiles', 'hooks.json');
    const installed = run([]);
    assert.strictEqual(installed.exitCode, 0, `seeding install failed:\n${installed.output}`);
    assert.ok(gsdCommands(JSON.parse(fs.readFileSync(hooksJson, 'utf8'))).length > 0, 'a real install must register GSD hooks');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(home);
  });

  /** Move the installed hooks.json behind a link to a dotfiles copy; false (skipped) without symlinks. */
  function link(t, { dangling = false } = {}) {
    fs.mkdirSync(path.dirname(dotfile), { recursive: true });
    if (!dangling) fs.writeFileSync(dotfile, fs.readFileSync(hooksJson, 'utf8'));
    fs.unlinkSync(hooksJson);
    try {
      fs.symlinkSync(dotfile, hooksJson, 'file');
    } catch (error) {
      if (error && SYMLINK_UNAVAILABLE.includes(error.code)) {
        t.skip('symlink creation is not available on this platform');
        return false;
      }
      throw error;
    }
    return true;
  }

  function assertRefusedWhole(result, before) {
    assert.strictEqual(result.exitCode, 1, `a refused uninstall must exit 1:\n${result.output}`);
    assert.ok(result.output.includes('Nothing was uninstalled.'), `the refusal must say nothing was removed:\n${result.output}`);
    assert.ok(result.output.includes('hooks.json'), `the refusal must name hooks.json:\n${result.output}`);
    assert.ok(!/^\s+at /m.test(result.output), `no stack trace:\n${result.output}`);
    assert.deepStrictEqual(snapshot(home), before, 'the install tree must be exactly as it was');
  }

  test('row 1: a symlink without the opt-in is refused before the first removal', (t) => {
    if (!link(t)) return;
    const before = snapshot(home);
    const target = fs.readFileSync(dotfile, 'utf8');
    const result = run(['--uninstall']);
    assertRefusedWhole(result, before);
    assert.ok(result.output.includes(OPT_IN), `the refusal must name the opt-in:\n${result.output}`);
    assert.ok(fs.lstatSync(hooksJson).isSymbolicLink(), 'the link must be kept');
    assert.strictEqual(fs.readFileSync(dotfile, 'utf8'), target, 'the target must be byte-identical');
    assert.ok(fs.existsSync(path.join(skillsDir, 'gsd-help')) && fs.existsSync(path.join(codexDir, 'config.toml')), 'skills and config.toml must survive');
  });

  test('row 2: a dangling symlink without the opt-in is refused before the first removal', (t) => {
    if (!link(t, { dangling: true })) return;
    const before = snapshot(home);
    const result = run(['--uninstall']);
    assertRefusedWhole(result, before);
    assert.ok(result.output.includes('does not exist'), `the refusal must say the target is missing:\n${result.output}`);
    assert.ok(fs.lstatSync(hooksJson).isSymbolicLink(), 'the dangling link must be kept');
    assert.strictEqual(fs.existsSync(dotfile), false, 'nothing may be created through the dangling link');
  });

  test('row 3: a dangling symlink with the opt-in is refused before the first removal', (t) => {
    if (!link(t, { dangling: true })) return;
    const before = snapshot(home);
    const result = run(['--uninstall'], { optIn: true });
    assertRefusedWhole(result, before);
    assert.ok(fs.lstatSync(hooksJson).isSymbolicLink(), 'the dangling link must be kept');
    assert.strictEqual(fs.existsSync(dotfile), false, 'nothing may be created through the dangling link');
  });

  test('row 4: a symlink with the opt-in keeps the link, strips the target and completes the uninstall', (t) => {
    if (!link(t)) return;
    const result = run(['--uninstall'], { optIn: true });
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.ok(!result.output.includes('Nothing was uninstalled.'), result.output);
    assert.ok(fs.lstatSync(hooksJson).isSymbolicLink(), 'the link must be kept');
    assert.deepStrictEqual(gsdCommands(JSON.parse(fs.readFileSync(dotfile, 'utf8'))), [], 'no GSD hook entry may stay in the target');
    assert.strictEqual(fs.existsSync(path.join(skillsDir, 'gsd-help')), false, 'the GSD skills must be removed');
    assert.strictEqual(fs.existsSync(path.join(codexDir, 'gsd-core')), false, 'gsd-core must be removed');
  });

  test('row 5: a regular hooks.json is unchanged: GSD entries go and the uninstall completes', () => {
    const result = run(['--uninstall']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.ok(!result.output.includes('Nothing was uninstalled.'), result.output);
    if (fs.existsSync(hooksJson)) {
      assert.deepStrictEqual(gsdCommands(JSON.parse(fs.readFileSync(hooksJson, 'utf8'))), [], 'no GSD hook entry may stay');
    }
    assert.strictEqual(fs.existsSync(path.join(codexDir, 'gsd-core')), false, 'gsd-core must be removed');
  });

  test('row 6: a hooks.json holding invalid JSON is refused before the first removal', () => {
    fs.writeFileSync(hooksJson, '{ "hooks": [');
    const before = snapshot(home);
    const result = run(['--uninstall']);
    assertRefusedWhole(result, before);
    assert.ok(result.output.includes('parse failed'), `the refusal must name the parse failure:\n${result.output}`);
    assert.strictEqual(fs.readFileSync(hooksJson, 'utf8'), '{ "hooks": [', 'the file must be byte-identical');
  });

  test('row 7: an absent hooks.json is not refused and the uninstall completes', () => {
    fs.unlinkSync(hooksJson);
    const result = run(['--uninstall']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.ok(!result.output.includes('Nothing was uninstalled.'), result.output);
    assert.strictEqual(fs.existsSync(path.join(codexDir, 'gsd-core')), false, 'gsd-core must be removed');
  });
});

describe('codexHooksJsonRemovalRefusal (#5953)', () => {
  let dir;
  let saved;

  beforeEach(() => {
    dir = createTempDir('gsd-5953-unit-');
    saved = process.env[OPT_IN];
    delete process.env[OPT_IN];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[OPT_IN];
    else process.env[OPT_IN] = saved;
    cleanup(dir);
  });

  function symlinkTo(t, target) {
    try {
      fs.symlinkSync(target, path.join(dir, 'hooks.json'), 'file');
    } catch (error) {
      if (error && SYMLINK_UNAVAILABLE.includes(error.code)) {
        t.skip('symlink creation is not available on this platform');
        return false;
      }
      throw error;
    }
    return true;
  }

  test('absent: null', () => {
    assert.strictEqual(codexHooksJsonRemovalRefusal(dir), null);
  });

  test('regular valid file: null', () => {
    fs.writeFileSync(path.join(dir, 'hooks.json'), '{"hooks":{}}');
    assert.strictEqual(codexHooksJsonRemovalRefusal(dir), null);
  });

  test('regular blank file: null', () => {
    fs.writeFileSync(path.join(dir, 'hooks.json'), '  \n');
    assert.strictEqual(codexHooksJsonRemovalRefusal(dir), null);
  });

  test('symlink without the opt-in: a message naming the opt-in', (t) => {
    const target = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(target, '{}');
    if (!symlinkTo(t, target)) return;
    const refusal = codexHooksJsonRemovalRefusal(dir);
    assert.strictEqual(typeof refusal, 'string');
    assert.ok(refusal.includes(OPT_IN), refusal);
  });

  test('symlink with the opt-in: null', (t) => {
    const target = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(target, '{}');
    if (!symlinkTo(t, target)) return;
    process.env[OPT_IN] = '1';
    assert.strictEqual(codexHooksJsonRemovalRefusal(dir), null);
  });

  test('symlink with the opt-in to invalid JSON: the parse failure', (t) => {
    const target = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(target, '{ nope');
    if (!symlinkTo(t, target)) return;
    process.env[OPT_IN] = '1';
    const refusal = codexHooksJsonRemovalRefusal(dir);
    assert.strictEqual(typeof refusal, 'string');
    assert.ok(refusal.startsWith('hooks.json parse failed: '), refusal);
  });

  for (const optIn of [false, true]) {
    test(`dangling symlink (opt-in ${optIn ? 'set' : 'unset'}): a message saying the target does not exist`, (t) => {
      if (!symlinkTo(t, path.join(dir, 'gone.json'))) return;
      if (optIn) process.env[OPT_IN] = '1';
      const refusal = codexHooksJsonRemovalRefusal(dir);
      assert.strictEqual(typeof refusal, 'string');
      assert.ok(refusal.includes('does not exist'), refusal);
    });
  }

  test('a hooks.json that is a directory: a message naming hooks.json', () => {
    fs.mkdirSync(path.join(dir, 'hooks.json'));
    const refusal = codexHooksJsonRemovalRefusal(dir);
    assert.strictEqual(typeof refusal, 'string');
    assert.ok(refusal.startsWith('hooks.json unreadable: '), refusal);
  });

  test('parity: the preflight reader and the strip agree on an unparseable file', () => {
    const file = path.join(dir, 'hooks.json');
    fs.writeFileSync(file, '{ "hooks": [');
    const read = readCodexHooksJson(file);
    assert.strictEqual(read.ok, false);
    assert.throws(() => removeCodexHooksJsonEvent(dir, 'SessionStart'), { message: read.error });
    assert.strictEqual(codexHooksJsonRemovalRefusal(dir), read.error);
  });

  test('regular file holding invalid JSON: the parse failure', () => {
    fs.writeFileSync(path.join(dir, 'hooks.json'), '{ "hooks": [');
    const refusal = codexHooksJsonRemovalRefusal(dir);
    assert.strictEqual(typeof refusal, 'string');
    assert.ok(refusal.startsWith('hooks.json parse failed: '), refusal);
  });
});
