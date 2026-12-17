'use strict';

/**
 * #5315: a capability's shared-file write (settings.json and friends) must not silently replace a
 * symlinked shared file with a regular file. Pins the opt-in policy (GSD_ALLOW_SYMLINKED_DEST = 1|true):
 *   - install / upgrade / remove refuse a symlinked shared file without the opt-in and change nothing;
 *   - with the opt-in they write through the link, keeping the link and the target's other keys;
 *   - a dangling link is refused even with the opt-in;
 *   - regular, missing, and symlinked-parent shared files behave as before;
 *   - a capability that would not write the shared file is never refused over it;
 *   - reconcile does not replace a symlinked shared file without the opt-in.
 * Refusals are asserted on the frozen SHARED_FILE_SYMLINK_REFUSAL codes in `blockCodes`, never on prose.
 * Harness: the lifecycle's injectable `_resolve` seam, real temp dirs, real symlinks.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const lifecycle = require('../gsd-core/bin/lib/capability-lifecycle.cjs');
const ledgerMod = require('../gsd-core/bin/lib/capability-ledger.cjs');
const { CAP_MARKER, SHARED_FILE_SYMLINK_REFUSAL } = lifecycle;

const OPT_IN = 'GSD_ALLOW_SYMLINKED_DEST';
const ORIGINAL = '{"model":"keep-me"}\n';
const WIN_SKIP = 'symlink creation needs a privilege on Windows';

function declarativeCap(id, version = '1.0.0') {
  return {
    id,
    role: 'feature',
    version,
    title: id,
    description: 'test capability',
    tier: 'standard',
    requires: [],
    engines: { gsd: '>=1.0.0' },
    runtimeCompat: { supported: ['*'], unsupported: [] },
    skills: [],
    agents: [],
    hooks: [],
    config: {},
    steps: [],
    contributions: [],
    gates: [],
  };
}

function mcpCap(id, version = '1.0.0', server = 'demo') {
  const cap = declarativeCap(id, version);
  cap.mcpServers = { [server]: { command: 'echo' } };
  return cap;
}

/** A hook-only capability: one PreToolUse hook, no MCP servers. Its script is staged by HOOK_FILES. */
function hookCap(id, version = '1.0.0') {
  const cap = declarativeCap(id, version);
  cap.hooks = [{ event: 'PreToolUse', script: 'bin/hook.js' }];
  return cap;
}

const HOOK_FILES = { 'bin/hook.js': '// hook\n' };

let stageCounter = 0;
function fakeResolve(manifest, files = {}) {
  return async (spec, opts) => {
    const root = path.join(opts.gsdHome, '.gsd', 'capabilities', '.staging');
    fs.mkdirSync(root, { recursive: true });
    const dir = path.join(root, `${manifest.id}-${++stageCounter}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'capability.json'), JSON.stringify(manifest), 'utf8');
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content, 'utf8');
    }
    return { id: manifest.id, version: manifest.version, stagedDir: dir, integrity: null, source: spec };
  };
}

/** Save the opt-in env var once per test, clear it, and restore it when the test ends. */
function guardOptIn(t) {
  const saved = process.env[OPT_IN];
  delete process.env[OPT_IN];
  t.after(() => {
    if (saved === undefined) delete process.env[OPT_IN];
    else process.env[OPT_IN] = saved;
  });
}

/** Per-test sandbox: runtime dir + dotfiles dir, both removed after the test. */
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-5315-'));
  const dotfiles = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-5315-dot-'));
  t.after(() => {
    cleanup(dir);
    cleanup(dotfiles);
  });
  return { dir, dotfiles };
}

/** settings.json in `dir` is a symlink to `<dotfiles>/settings.json` holding ORIGINAL. */
function linkSettings(dir, dotfiles) {
  const target = path.join(dotfiles, 'settings.json');
  fs.writeFileSync(target, ORIGINAL, 'utf8');
  const link = path.join(dir, 'settings.json');
  fs.symlinkSync(target, link);
  return { target, link };
}

function installOpts(dir, manifest, files = {}) {
  return {
    runtimeDir: dir,
    hostVersion: '1.6.0',
    consentGranted: true,
    sharedFiles: ['settings.json'],
    _resolve: fakeResolve(manifest, files),
  };
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function ledgerEntry(dir, id) {
  const l = ledgerMod.readLedger(dir);
  return l && l.entries[id] ? l.entries[id] : null;
}

function bundleDir(dir, id) {
  return path.join(dir, '.gsd', 'capabilities', id);
}

describe('#5315 capability shared-file symlink policy', () => {
  test('install refuses a symlinked shared file without the opt-in and changes nothing', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c1')));
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.REFUSED]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, 'utf8'), ORIGINAL);
    assert.equal(ledgerEntry(dir, 'c1'), null);
    assert.equal(fs.existsSync(bundleDir(dir, 'c1')), false);
  });

  test('install writes through a symlinked shared file with the opt-in, keeping the link', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c2')));
    assert.equal(res.status, 'installed');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    const settings = readJson(target);
    assert.equal(settings.model, 'keep-me');
    assert.equal(settings.mcpServers.demo[CAP_MARKER], 'c2');
  });

  test('only 1 and true count as the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    for (const value of ['1', 'true']) {
      delete process.env[OPT_IN];
      const { dir, dotfiles } = sandbox(t);
      const { target, link } = linkSettings(dir, dotfiles);
      process.env[OPT_IN] = value;
      const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c3')));
      assert.equal(res.status, 'installed', `value ${JSON.stringify(value)}`);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(readJson(target).mcpServers.demo[CAP_MARKER], 'c3');
    }
    for (const value of ['0', '', 'yes']) {
      delete process.env[OPT_IN];
      const { dir, dotfiles } = sandbox(t);
      const { target, link } = linkSettings(dir, dotfiles);
      process.env[OPT_IN] = value;
      const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c3')));
      assert.equal(res.status, 'blocked', `value ${JSON.stringify(value)}`);
      assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.REFUSED], `value ${JSON.stringify(value)}`);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(target, 'utf8'), ORIGINAL);
    }
  });

  test('upgrade refuses a symlinked shared file without the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c4', '1.0.0')));
    assert.equal(first.status, 'installed');
    const afterInstall = fs.readFileSync(target);
    delete process.env[OPT_IN];
    const res = await lifecycle.upgradeCapability('./x', installOpts(dir, mcpCap('c4', '2.0.0', 'demo2')));
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.REFUSED]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target).equals(afterInstall), true);
    assert.equal(ledgerEntry(dir, 'c4').version, '1.0.0');
  });

  test('upgrade writes through a symlinked shared file with the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c5', '1.0.0')));
    assert.equal(first.status, 'installed');
    const res = await lifecycle.upgradeCapability('./x', installOpts(dir, mcpCap('c5', '2.0.0', 'demo2')));
    assert.equal(res.status, 'upgraded');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    const settings = readJson(target);
    assert.equal(settings.model, 'keep-me');
    assert.equal(settings.mcpServers.demo2[CAP_MARKER], 'c5');
  });

  test('upgrade refuses a dangling shared-file symlink even with the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c13', '1.0.0')));
    assert.equal(first.status, 'installed');
    fs.unlinkSync(target);
    const res = await lifecycle.upgradeCapability('./x', installOpts(dir, mcpCap('c13', '2.0.0', 'demo2')));
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.DANGLING]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), false);
    assert.equal(ledgerEntry(dir, 'c13').version, '1.0.0');
  });

  test('remove refuses a symlinked shared file without the opt-in and deletes nothing', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c6')));
    assert.equal(first.status, 'installed');
    const afterInstall = fs.readFileSync(target);
    delete process.env[OPT_IN];
    const res = await lifecycle.removeCapability('c6', { runtimeDir: dir });
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.REFUSED]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target).equals(afterInstall), true);
    assert.equal(readJson(target).mcpServers.demo[CAP_MARKER], 'c6');
    assert.equal(fs.existsSync(bundleDir(dir, 'c6')), true);
    assert.ok(ledgerEntry(dir, 'c6'), 'ledger entry still present');
  });

  test('remove strips the entries from the link\'s target with the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c7')));
    assert.equal(first.status, 'installed');
    const res = await lifecycle.removeCapability('c7', { runtimeDir: dir });
    assert.equal(res.status, 'removed');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepStrictEqual(readJson(target), { model: 'keep-me' });
  });

  test('remove refuses a dangling shared-file symlink even with the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c14')));
    assert.equal(first.status, 'installed');
    fs.unlinkSync(target);
    const res = await lifecycle.removeCapability('c14', { runtimeDir: dir });
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.DANGLING]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(bundleDir(dir, 'c14')), true);
    assert.ok(ledgerEntry(dir, 'c14'), 'ledger entry still present');
  });

  test('install refuses a dangling shared-file symlink even with the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const missing = path.join(dotfiles, 'missing.json');
    const link = path.join(dir, 'settings.json');
    fs.symlinkSync(missing, link);
    process.env[OPT_IN] = '1';
    const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c8')));
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.DANGLING]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(missing), false);
  });

  test('a capability that writes nothing is not refused over a symlinked shared file', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    const before = fs.readFileSync(target);
    const res = await lifecycle.installCapability('./x', installOpts(dir, declarativeCap('c15')));
    assert.equal(res.status, 'installed');
    assert.equal(res.blockCodes, undefined);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target).equals(before), true);
    assert.ok(ledgerEntry(dir, 'c15'), 'ledger entry recorded');
  });

  test('a capability whose servers all collide with unowned entries is not refused over a symlink', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    fs.writeFileSync(target, '{"mcpServers":{"demo":{"command":"mine"}}}\n', 'utf8');
    const before = fs.readFileSync(target);
    const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c16')));
    assert.equal(res.status, 'installed');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target).equals(before), true);
  });

  test('a regular shared file is written as before', async (t) => {
    guardOptIn(t);
    const { dir } = sandbox(t);
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, '{"userKey":"mine"}\n', 'utf8');
    const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c9')));
    assert.equal(res.status, 'installed');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
    const settings = readJson(file);
    assert.equal(settings.userKey, 'mine');
    assert.equal(settings.mcpServers.demo[CAP_MARKER], 'c9');
  });

  test('a missing shared file is created as a regular file', async (t) => {
    guardOptIn(t);
    const { dir } = sandbox(t);
    const file = path.join(dir, 'settings.json');
    assert.equal(fs.existsSync(file), false);
    const res = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c10')));
    assert.equal(res.status, 'installed');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
    assert.equal(readJson(file).mcpServers.demo[CAP_MARKER], 'c10');
  });

  test('a symlinked parent folder inside the scope needs no opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir } = sandbox(t);
    fs.mkdirSync(path.join(dir, 'real-claude'));
    fs.symlinkSync(path.join(dir, 'real-claude'), path.join(dir, '.claude'), 'dir');
    const opts = installOpts(dir, mcpCap('c11'));
    opts.sharedFiles = ['.claude/settings.json'];
    const res = await lifecycle.installCapability('./x', opts);
    assert.equal(res.status, 'installed');
    const settings = readJson(path.join(dir, 'real-claude', 'settings.json'));
    assert.equal(settings.mcpServers.demo[CAP_MARKER], 'c11');
  });

  test('reconcile does not replace a symlinked shared file without the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const first = await lifecycle.installCapability('./x', installOpts(dir, mcpCap('c12')));
    assert.equal(first.status, 'installed');
    const baselineWarnings = lifecycle.reconcileCapabilities({ runtimeDir: dir }).warnings.length;
    const afterInstall = fs.readFileSync(target);
    const entry = ledgerMod.readLedger(dir).entries.c12;
    ledgerMod.recordInstall(dir, {
      ...entry,
      _pending: { kind: 'install', backupName: null, sharedFiles: ['settings.json'] },
    });
    delete process.env[OPT_IN];
    const report = lifecycle.reconcileCapabilities({ runtimeDir: dir });
    assert.equal(report.warnings.length, baselineWarnings + 1);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target).equals(afterInstall), true);
    assert.equal(readJson(target).mcpServers.demo[CAP_MARKER], 'c12');
  });

  test('install refuses a symlinked shared file for a hook-only capability without the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    const res = await lifecycle.installCapability('./x', installOpts(dir, hookCap('c17'), HOOK_FILES));
    assert.equal(res.status, 'blocked');
    assert.deepStrictEqual(res.blockCodes, [SHARED_FILE_SYMLINK_REFUSAL.REFUSED]);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, 'utf8'), ORIGINAL);
    assert.equal(ledgerEntry(dir, 'c17'), null);
  });

  test('a hook-only capability writes its hook through a symlinked shared file with the opt-in', async (t) => {
    if (process.platform === 'win32') { t.skip(WIN_SKIP); return; }
    guardOptIn(t);
    const { dir, dotfiles } = sandbox(t);
    const { target, link } = linkSettings(dir, dotfiles);
    process.env[OPT_IN] = '1';
    const res = await lifecycle.installCapability('./x', installOpts(dir, hookCap('c18'), HOOK_FILES));
    assert.equal(res.status, 'installed');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    const settings = readJson(target);
    assert.equal(settings.model, 'keep-me');
    assert.equal(settings.hooks.PreToolUse.length, 1);
    assert.equal(settings.hooks.PreToolUse[0][CAP_MARKER], 'c18');
  });
});
