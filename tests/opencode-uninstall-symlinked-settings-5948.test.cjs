'use strict';

/**
 * opencode-uninstall-symlinked-settings-5948.test.cjs — an OpenCode uninstall never removes a symlinked
 * settings.json, whether it resolves to an empty or a populated file, with the symlink opt-in unset or set (#5948).
 * A regular empty settings.json (the #5335 leftover) is still removed and reported.
 *
 * Only the link, its target and the "Removed empty settings.json" line are asserted: the exit code of an
 * uninstall over a symlinked settings.json depends on the symlink-policy preflight, not on this contract.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { INSTALL_SCRIPT, installerEnv } = require('./helpers/install-shared.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const REMOVED_LINE = 'Removed empty settings.json';
const SKIP_SYMLINK = process.platform === 'win32' ? 'symlinks need elevation on win32' : false;

function runInstaller(args, home, extraEnv) {
  return runNode([INSTALL_SCRIPT, ...args], {
    env: { ...installerEnv(isolatedEnv({ home, path: process.env.PATH })), ...extraEnv },
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
}

function installOpencode(home) {
  const cfgDir = path.join(home, '.config', 'opencode');
  const result = runInstaller(['--opencode', '--global', '--config-dir', cfgDir], home, {});
  assert.strictEqual(result.exitCode, 0, `install failed\n${result.stdout}\n${result.stderr}`);
  return cfgDir;
}

function uninstallOpencode(home, cfgDir, optIn) {
  const extraEnv = optIn ? { GSD_ALLOW_SYMLINKED_DEST: '1' } : { GSD_ALLOW_SYMLINKED_DEST: '' };
  return runInstaller(['--opencode', '--global', '--config-dir', cfgDir, '--uninstall'], home, extraEnv);
}

function linkSettings(home, cfgDir, content) {
  const settings = path.join(cfgDir, 'settings.json');
  const target = path.join(home, 'dotfiles', 'settings.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  fs.unlinkSync(settings);
  fs.symlinkSync(target, settings);
  return { settings, target };
}

for (const optIn of [false, true]) {
  const label = optIn ? 'opt-in set' : 'opt-in unset';

  test(`${label}: a symlinked empty settings.json and its target are left in place`, { skip: SKIP_SYMLINK }, (t) => {
    const home = createTempDir('gsd-oc-5948-empty-');
    t.after(() => cleanup(home));
    const cfgDir = installOpencode(home);
    const { settings, target } = linkSettings(home, cfgDir, '{}');

    const result = uninstallOpencode(home, cfgDir, optIn);

    assert.ok(fs.lstatSync(settings).isSymbolicLink(), 'the symlink is still there');
    assert.equal(fs.readlinkSync(settings), target, 'the symlink still points at its target');
    assert.equal(fs.readFileSync(target, 'utf8'), '{}', 'the target is unchanged');
    assert.ok(!result.stdout.includes(REMOVED_LINE), 'nothing is reported as removed');
  });

  test(`${label}: a symlinked populated settings.json and its target are left in place`, { skip: SKIP_SYMLINK }, (t) => {
    const home = createTempDir('gsd-oc-5948-populated-');
    t.after(() => cleanup(home));
    const cfgDir = installOpencode(home);
    const { settings, target } = linkSettings(home, cfgDir, '{"x":1}');

    const result = uninstallOpencode(home, cfgDir, optIn);

    assert.ok(fs.lstatSync(settings).isSymbolicLink(), 'the symlink is still there');
    assert.equal(fs.readlinkSync(settings), target, 'the symlink still points at its target');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"x":1}', 'the target is unchanged');
    assert.ok(!result.stdout.includes(REMOVED_LINE), 'nothing is reported as removed');
  });
}

test('a regular empty settings.json is still removed and reported', (t) => {
  const home = createTempDir('gsd-oc-5948-regular-');
  t.after(() => cleanup(home));
  const cfgDir = installOpencode(home);
  const settings = path.join(cfgDir, 'settings.json');
  fs.writeFileSync(settings, '{}');

  const result = uninstallOpencode(home, cfgDir, false);

  assert.equal(result.exitCode, 0, `uninstall failed\n${result.stdout}\n${result.stderr}`);
  assert.equal(fs.existsSync(settings), false, 'the empty settings.json is removed');
  assert.ok(result.stdout.includes(REMOVED_LINE), 'the removal is reported');
});
