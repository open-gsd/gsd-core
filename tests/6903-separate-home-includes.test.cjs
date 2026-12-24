'use strict';

/**
 * #6903 — the install-time include rewrite and the leak scan reach every manifest-tracked file,
 * also when a kind installs to a home of its own (Codex skills: `$HOME/.agents`, Antigravity
 * skills and agents: `$HOME/.gemini/config`), and Codex includes name the config dir in use.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GSD_TEST_MODE = '1';
const installer = require('../bin/install.js');
const { runNode } = require('./helpers/process-seam.cjs');
const { installerEnv, INSTALL_SCRIPT } = require('./helpers/install-shared.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const INCLUDE_RE = /@((?:~|\$HOME)?\/[^\s`"')\]]+?\.md|[A-Za-z]:\/[^\s`"')\]]+?\.md)/g;
const DEFAULT_HOME_INCLUDE_RE = /@(?:~|\$HOME)\/\.(?:codex|claude)\/gsd-core\//;
const SKILL_KEY = 'skills/gsd-plan-review-convergence/SKILL.md';

function installCodex(home, extraArgs = []) {
  const res = runNode([INSTALL_SCRIPT, '--codex', '--global', ...extraArgs], {
    env: installerEnv(isolatedEnv({ home })), timeoutMs: INSTALL_TIMEOUT_MS,
  });
  assert.equal(res.exitCode, 0, `installer failed: ${res.stderr}`);
}

const manifestFilesOf = (configDir) =>
  JSON.parse(fs.readFileSync(path.join(configDir, 'gsd-file-manifest.json'), 'utf8')).files;

// Codex writes its skills to `$HOME/.agents`; every other key is under the config dir.
const diskPathOf = (home, configDir, key) => path.join(key.startsWith('skills/') ? path.join(home, '.agents') : configDir, key);

// Every gsd-core include of every tracked text file, resolved against the disk.
function trackedIncludes(home, configDir) {
  const includes = [];
  for (const key of Object.keys(manifestFilesOf(configDir))) {
    if (!/\.(?:md|toml)$/.test(key) || path.basename(key) === 'CHANGELOG.md') continue;
    const text = fs.readFileSync(diskPathOf(home, configDir, key), 'utf8');
    for (const [, ref] of text.matchAll(INCLUDE_RE)) {
      if (!ref.includes('/gsd-core/')) continue;
      const target = ref.startsWith('~/') || ref.startsWith('$HOME/') ? path.join(home, ref.slice(ref.indexOf('/') + 1)) : ref;
      includes.push({ key, ref, target });
    }
  }
  return includes;
}

function assertIncludesFollowConfigDir(home, configDir) {
  const includes = trackedIncludes(home, configDir);
  for (const kind of ['skills/', 'agents/', 'gsd-core/agents/']) {
    assert.ok(includes.some((inc) => inc.key.startsWith(kind)), `the install carries includes under ${kind}`);
  }
  const atDefault = includes.filter((inc) => DEFAULT_HOME_INCLUDE_RE.test(`@${inc.ref}`));
  assert.deepEqual(atDefault.slice(0, 5), [], 'includes that name a default home');
  const dangling = includes.filter((inc) => !fs.existsSync(inc.target));
  assert.deepEqual(dangling.slice(0, 5), [], 'includes that name a missing file');
}

describe('codex --global --config-dir: includes follow the config dir in every home (#6903)', () => {
  describe('a config dir inside HOME', () => {
    let home;
    let configDir;
    before(() => {
      home = createTempDir('gsd-6903-in-');
      configDir = path.join(home, 'cfg');
      installCodex(home, ['--config-dir', configDir]);
    });
    after(() => cleanup(home));

    test('every include of every tracked file resolves', () => {
      assertIncludesFollowConfigDir(home, configDir);
    });

    test('a reinstall leaves no stale include in the skills home and records the bytes on disk', () => {
      const skill = diskPathOf(home, configDir, SKILL_KEY);
      fs.appendFileSync(skill, '\n@$HOME/.codex/gsd-core/references/gates.md\n');
      installCodex(home, ['--config-dir', configDir]);
      const written = fs.readFileSync(skill);
      assert.ok(!DEFAULT_HOME_INCLUDE_RE.test(written.toString('utf8')));
      assertIncludesFollowConfigDir(home, configDir);
      assert.equal(manifestFilesOf(configDir)[SKILL_KEY], crypto.createHash('sha256').update(written).digest('hex'));
    });
  });

  test('a config dir outside HOME: every include of every tracked file resolves', (t) => {
    const home = createTempDir('gsd-6903-out-home-');
    t.after(() => cleanup(home));
    const configDir = createTempDir('gsd-6903-out-cfg-');
    t.after(() => cleanup(configDir));
    installCodex(home, ['--config-dir', configDir]);
    assertIncludesFollowConfigDir(home, configDir);
  });

  test('a default install keeps both spellings of the default home', (t) => {
    const home = createTempDir('gsd-6903-default-');
    t.after(() => cleanup(home));
    installCodex(home);
    const configDir = path.join(home, '.codex');
    const skill = fs.readFileSync(diskPathOf(home, configDir, SKILL_KEY), 'utf8');
    assert.ok(skill.includes('@$HOME/.codex/gsd-core/workflows/plan-review-convergence.md'));
    const agent = fs.readFileSync(path.join(configDir, 'gsd-core', 'agents', 'gsd-advisor-researcher.md'), 'utf8');
    assert.ok(agent.includes('@~/.codex/gsd-core/references/untrusted-input-boundary.md'));
    const dangling = trackedIncludes(home, configDir).filter((inc) => !fs.existsSync(inc.target));
    assert.deepEqual(dangling.slice(0, 5), []);
  });
});

// A temp HOME for in-process calls: the layout resolves a kind's own home through os.homedir().
function tempHome(t, files) {
  const home = createTempDir('gsd-6903-unit-');
  t.after(() => cleanup(home));
  t.mock.method(os, 'homedir', () => home);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), text);
  }
  return home;
}

describe('rewriteInstalledIncludes: codex include targets (#6903)', () => {
  const SOURCE = ['~/.claude', '$HOME/.claude', '~/.codex', '$HOME/.codex'].map((root) => `@${root}/gsd-core/a.md\n`).join('');
  const PLAIN = 'node "$HOME/.codex/gsd-core/bin/gsd-tools.cjs" and ~/.claude/gsd-core/b.md\n';
  const KEY = 'skills/gsd-x/SKILL.md';
  const rewrite = (home, dir, isGlobal = true) => installer.rewriteInstalledIncludes({
    rootDir: path.join(home, dir), installRoot: path.join(home, dir), relPaths: [KEY, 'skills/gsd-gone/SKILL.md'], runtime: 'codex', isGlobal,
  });

  for (const dir of ['cfg', '.codex/nested', '.codex/gsd-core', '.claude', 'a$&b', '.codex/gsd-core/x', '.claude/gsd-core/x']) {
    test(`every source form goes to ${dir}, a second pass changes nothing, plain paths stay`, (t) => {
      const home = tempHome(t, { [`.agents/${KEY}`]: SOURCE + PLAIN });
      const file = path.join(home, '.agents', KEY);
      const expected = `@$HOME/${dir}/gsd-core/a.md\n`.repeat(4) + PLAIN;
      assert.equal(rewrite(home, dir), true);
      assert.equal(fs.readFileSync(file, 'utf8'), expected);
      assert.equal(rewrite(home, dir), false);
      assert.equal(fs.readFileSync(file, 'utf8'), expected);
    });
  }

  for (const dir of ['.codex', '.codex/']) {
    test(`the default config dir ${dir} keeps the spelling of the home`, (t) => {
      const home = tempHome(t, { [`.agents/${KEY}`]: SOURCE + PLAIN });
      assert.equal(rewrite(home, dir), true);
      assert.equal(
        fs.readFileSync(path.join(home, '.agents', KEY), 'utf8'),
        '@~/.codex/gsd-core/a.md\n@$HOME/.codex/gsd-core/a.md\n'.repeat(2) + PLAIN,
      );
    });
  }

  test('an include that names a config dir below the default payload stays, also outside gsd-core/', (t) => {
    const include = '@$HOME/.codex/gsd-core/x/agents/gsd-user-profiler.md\n';
    const home = tempHome(t, { [`.agents/${KEY}`]: include });
    assert.equal(rewrite(home, '.codex/gsd-core/x'), false);
    assert.equal(fs.readFileSync(path.join(home, '.agents', KEY), 'utf8'), include);
  });

  test('the home itself as config dir still rewrites a stale include', (t) => {
    const home = tempHome(t, { [`.agents/${KEY}`]: '@~/.codex/gsd-core/a.md\n' });
    assert.equal(rewrite(home, '.'), true);
    assert.equal(fs.readFileSync(path.join(home, '.agents', KEY), 'utf8'), '@$HOME/gsd-core/a.md\n');
  });

  test('a local install rewrites its own files only', (t) => {
    const home = tempHome(t, { [`.agents/${KEY}`]: SOURCE, [`proj/${KEY}`]: SOURCE });
    assert.equal(rewrite(home, 'proj', false), true);
    assert.equal(fs.readFileSync(path.join(home, '.agents', KEY), 'utf8'), SOURCE);
    assert.equal(
      fs.readFileSync(path.join(home, 'proj', KEY), 'utf8'),
      '@~/.codex/gsd-core/a.md\n@$HOME/.codex/gsd-core/a.md\n'.repeat(2),
    );
  });
});

describe('collectInstalledClaudeLeaks: files in a separate home (#6903)', () => {
  const LEAK = 'see @~/.claude/gsd-core/a.md and $HOME/.claude/x\n';
  const scan = (home, runtime, keys, isGlobal = true) =>
    installer.collectInstalledClaudeLeaks({ targetDir: path.join(home, 'cfg'), manifestFiles: keys, runtime, isGlobal });

  for (const [runtime, root, key] of [
    ['antigravity', '.gemini/config', 'skills/gsd-x/SKILL.md'],
    ['antigravity', '.gemini/config', 'agents/gsd-x.md'],
    ['codex', '.agents', 'skills/gsd-x/SKILL.md'],
  ]) {
    test(`${runtime}: a planted leak in ${root}/${key} is reported, a missing file is skipped`, (t) => {
      const home = tempHome(t, { [`${root}/${key}`]: LEAK });
      assert.deepEqual(scan(home, runtime, [key, 'skills/gsd-gone/SKILL.md']), [{ file: key, count: 2 }]);
    });
  }

  test('a local install is scanned under its own dir', (t) => {
    const key = 'skills/gsd-x/SKILL.md';
    const home = tempHome(t, { [`.agents/${key}`]: LEAK, [`cfg/${key}`]: '~/.claude\n' });
    assert.deepEqual(scan(home, 'codex', [key], false), [{ file: key, count: 1 }]);
  });
});
