/**
 * #5951: a Codex install whose profile registers no agent roles replaced a dangling
 * config.toml symlink with a regular file (exit 0), while an install that registers
 * agent roles refused the same layout. Both now refuse it, in both opt-in states, with
 * the same message, and leave the link and its absent target as they were.
 *
 * Drives the real installer through the CLI in an isolated HOME.
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runNode } = require('./helpers/process-seam.cjs');
const { cleanup, createTempDir } = require('./helpers.cjs');
const { INSTALL_SCRIPT, commitAgentlessSurface } = require('./helpers/install-shared.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

const SKIP_LINKS = process.platform === 'win32' ? 'symlink rows need POSIX symlinks' : false;
const REFUSAL = /symlink to a path that does not exist — refusing to write\. Fix or remove the link, then re-run\./;
// Printed only when the resolved profile registers no agent roles: proves the fixture is agentless.
const NO_AGENT_ROLES = /Skipping Codex agent config generation/;

function install(home, { optIn = false } = {}) {
  const override = { CODEX_HOME: home };
  if (optIn) override.GSD_ALLOW_SYMLINKED_DEST = '1';
  return runNode([INSTALL_SCRIPT, '--codex', '--global', '--config-dir', home], {
    cwd: home,
    env: isolatedEnv({ home, override }),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
}

function freshInstalledHome(t, { agentless }) {
  const home = createTempDir('gsd-5951-codex-');
  t.after(() => cleanup(home));
  const first = install(home);
  assert.equal(first.exitCode, 0, `fixture: first install must succeed\n${first.stderr}`);
  if (agentless) commitAgentlessSurface(home);
  return home;
}

function danglingLink(t, home) {
  const configPath = path.join(home, 'config.toml');
  const dotfiles = createTempDir('gsd-5951-dotfiles-');
  t.after(() => cleanup(dotfiles));
  const target = path.join(dotfiles, 'codex.toml');
  fs.unlinkSync(configPath);
  fs.symlinkSync(target, configPath);
  return { configPath, target };
}

// The refusal line with the install's own home replaced, since the message names it.
function refusalLine(result, home) {
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').filter((line) => REFUSAL.test(line));
  return lines.length > 0 ? lines[0].trim().split(home).join('<home>') : null;
}

function assertRefusedAndUntouched(result, { configPath, target }, linkBefore) {
  assert.notEqual(result.exitCode, 0, `the install must be refused\n${result.stdout}\n${result.stderr}`);
  assert.ok(fs.lstatSync(configPath).isSymbolicLink(), 'config.toml must still be a symlink');
  assert.equal(fs.readlinkSync(configPath), linkBefore, 'the link must point where it did');
  assert.ok(!fs.existsSync(target), 'the link target must not be created');
}

// Proves the home under test is agentless: with the dangling link removed, the same install
// succeeds and reports that it registers no agent roles (both refusal paths print the same
// text, so the refusal alone cannot tell an agentless fixture from an agent-roles one).
function assertHomeRegistersNoAgentRoles(home, { configPath }, { optIn }) {
  fs.unlinkSync(configPath);
  const result = install(home, { optIn });
  assert.equal(result.exitCode, 0, `fixture: the home must install once the link is gone\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, NO_AGENT_ROLES, 'fixture: the home registers no agent roles');
}

describe('#5951: a dangling Codex config.toml link', () => {
  for (const optIn of [false, true]) {
    const state = optIn ? 'with GSD_ALLOW_SYMLINKED_DEST=1' : 'without the opt-in';

    test(`an install that registers no agent roles refuses it ${state}`, { skip: SKIP_LINKS }, (t) => {
      const home = freshInstalledHome(t, { agentless: true });
      const link = danglingLink(t, home);
      const linkBefore = fs.readlinkSync(link.configPath);

      const result = install(home, { optIn });

      assertRefusedAndUntouched(result, link, linkBefore);
      assert.match(`${result.stderr}\n${result.stdout}`, REFUSAL);
      assertHomeRegistersNoAgentRoles(home, link, { optIn });
    });

    test(`it refuses the same layout the same way as an install that registers agent roles ${state}`, { skip: SKIP_LINKS }, (t) => {
      const agentlessHome = freshInstalledHome(t, { agentless: true });
      const agentlessLink = danglingLink(t, agentlessHome);
      const rolesHome = freshInstalledHome(t, { agentless: false });
      const rolesLink = danglingLink(t, rolesHome);

      const agentless = install(agentlessHome, { optIn });
      const roles = install(rolesHome, { optIn });

      assertRefusedAndUntouched(roles, rolesLink, fs.readlinkSync(rolesLink.configPath));
      assertRefusedAndUntouched(agentless, agentlessLink, fs.readlinkSync(agentlessLink.configPath));
      assert.equal(agentless.exitCode, roles.exitCode, 'the same exit code');
      assert.notEqual(refusalLine(roles, rolesHome), null, 'the agent-roles install prints the refusal');
      assert.equal(refusalLine(agentless, agentlessHome), refusalLine(roles, rolesHome), 'the same refusal message');
      assertHomeRegistersNoAgentRoles(agentlessHome, agentlessLink, { optIn });
    });

    test(`an install that registers no agent roles refuses a config.toml link loop ${state}`, { skip: SKIP_LINKS }, (t) => {
      const home = freshInstalledHome(t, { agentless: true });
      const configPath = path.join(home, 'config.toml');
      fs.unlinkSync(configPath);
      fs.symlinkSync(configPath, configPath);

      const result = install(home, { optIn });

      const output = `${result.stderr}\n${result.stdout}`;
      assert.notEqual(result.exitCode, 0, `the install must be refused\n${output}`);
      assert.match(output, /is a symlink that cannot be resolved \(ELOOP\) — refusing to write\. Fix or remove the link, then re-run\./);
      assert.doesNotMatch(output, REFUSAL);
      assert.equal(fs.readlinkSync(configPath), configPath, 'the link must point where it did');
    });
  }

  test('a live opted-in link is still written through and kept', { skip: SKIP_LINKS }, (t) => {
    const home = freshInstalledHome(t, { agentless: true });
    const configPath = path.join(home, 'config.toml');
    const target = path.join(home, 'dotfiles-codex.toml');
    fs.writeFileSync(target, 'model = "gpt-5"\n');
    fs.unlinkSync(configPath);
    fs.symlinkSync(target, configPath);

    const result = install(home, { optIn: true });

    assert.equal(result.exitCode, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, NO_AGENT_ROLES);
    assert.ok(fs.lstatSync(configPath).isSymbolicLink(), 'the link must be kept');
    assert.match(fs.readFileSync(target, 'utf8'), /hooks = true/);
  });

  test('an absent config.toml is still created as a regular file', (t) => {
    const home = freshInstalledHome(t, { agentless: true });
    const configPath = path.join(home, 'config.toml');
    fs.unlinkSync(configPath);

    const result = install(home);

    assert.equal(result.exitCode, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, NO_AGENT_ROLES);
    assert.ok(!fs.lstatSync(configPath).isSymbolicLink(), 'config.toml is a regular file');
    assert.match(fs.readFileSync(configPath, 'utf8'), /hooks = true/);
  });
});
