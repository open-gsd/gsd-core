// #6054: a real install names every command in the form its runtime registers.
'use strict';

process.env.GSD_TEST_MODE = '1';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { installRuntimeFixture } = require('./helpers/install-shared.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { readGsdCommandNames } = require('../gsd-core/bin/lib/command-roster.cjs');

const NAMES = `(?:${readGsdCommandNames().slice().sort((a, b) => b.length - a.length).join('|')})`;
// In printed JSON a command starts a string or follows a space, a quote or a bracket.
const HYPHEN_TEXT = new RegExp(`(?<![A-Za-z0-9_.$}>/-])/gsd-${NAMES}(?![A-Za-z0-9_/-])`);
const END = '(?![A-Za-z0-9_-]|/|\\.(?:md|js|cjs|sh|toml|json|yaml)\\b)';
const COLON = new RegExp(`(?<![A-Za-z0-9_-])gsd:${NAMES}${END}`);
const HYPHEN = new RegExp(`(?<![A-Za-z0-9_.$}>/-])/gsd-${NAMES}${END}`);

// The corpus is a byte copy of the sources (#5547), bin/ is code that formats at run time, and
// scripts/ and CHANGELOG.md are history about the old forms.
const NOT_CHECKED = /(^|\/)(gsd-core\/(agents|commands|bin)\/|scripts\/|CHANGELOG\.md$)/;

const texts = new Map();
const roots = new Map();

/** The installed text files of one configuration, as [relative path, content]. */
function installedTexts(runtime, scope) {
  const key = `${runtime}/${scope}`;
  if (!texts.has(key)) {
    const { root } = installRuntimeFixture({ runtime, scope });
    const out = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const rel = path.relative(root, full).split(path.sep).join('/');
          if (!NOT_CHECKED.test(rel)) out.push([rel, fs.readFileSync(full, 'utf8')]);
        }
      }
    };
    walk(root);
    assert.ok(out.length > 100, `${key}: the walk found only ${out.length} files`);
    texts.set(key, out);
    roots.set(key, root);
  }
  return texts.get(key);
}

function offenders(files, pattern) {
  return files
    .filter(([, content]) => pattern.test(content))
    .map(([rel, content]) => `${rel}: ${content.match(pattern)[0]}`);
}

describe('#6054 installed trees name registered command forms', () => {
  test('opencode local: the workflow guard hook names /gsd-fast and /gsd-quick', () => {
    const files = installedTexts('opencode', 'local');
    const guard = files.find(([rel]) => rel.endsWith('hooks/gsd-workflow-guard.js'));
    assert.ok(guard, 'the hook is installed');
    assert.match(guard[1], /\/gsd-fast/);
    assert.match(guard[1], /\/gsd-quick/);
    assert.deepEqual(offenders(files, COLON), []);
  });

  for (const runtime of ['cline', 'zcode', 'augment', 'codebuddy', 'kimi-code']) {
    test(`${runtime}: no colon form in any installed text`, () => {
      assert.deepEqual(offenders(installedTexts(runtime, 'global'), COLON), []);
    });
  }

  for (const runtime of ['pi', 'kimi']) {
    test(`${runtime}: every command is /skill:gsd-<cmd>`, () => {
      const files = installedTexts(runtime, 'global');
      assert.deepEqual(offenders(files, COLON), []);
      assert.deepEqual(offenders(files, HYPHEN), []);
    });
  }

  // Design C: a rewrite must not turn a mark into something its parser no longer reads. Before this
  // change antigravity, copilot, cursor and windsurf installed `[gsd-dispatch`; the parser was left
  // behind on antigravity only (cursor rewrote both sides, copilot and windsurf ship no parser).
  for (const runtime of ['claude', 'antigravity', 'cursor', 'augment']) {
    test(`${runtime}: the installed parser reads the mark of the installed workflow`, () => {
      const files = installedTexts(runtime, 'global');
      const workflow = files.find(([rel]) => rel.endsWith('gsd-core/workflows/execute-phase.md'));
      assert.ok(workflow, 'the workflow is installed');
      const parser = files.find(([rel]) => rel.endsWith('hooks/lib/dispatch-identity.js'));
      assert.ok(parser, 'the parser is installed');
      const { parseDispatchIdentity } = require(path.join(roots.get(`${runtime}/global`), parser[0]));
      assert.equal(parseDispatchIdentity(workflow[1]).source, 'marker');
    });
  }

  for (const runtime of ['copilot', 'windsurf']) {
    test(`${runtime}: the mark keeps the colon, and no parser ships`, () => {
      const files = installedTexts(runtime, 'global');
      const workflow = files.find(([rel]) => rel.endsWith('gsd-core/workflows/execute-phase.md'));
      assert.match(workflow[1], /\[gsd:dispatch /);
      assert.ok(!files.some(([rel]) => rel.endsWith('hooks/lib/dispatch-identity.js')));
    });
  }

  // reapply-patches leaves earlier update commits out of the user's changes, in either spelling.
  for (const runtime of ['claude', 'codex', 'pi']) {
    test(`${runtime}: the installed commit filter drops both spellings of the update command`, () => {
      const workflow = installedTexts(runtime, 'global')
        .find(([rel]) => rel.endsWith('gsd-core/workflows/reapply-patches.md'));
      const [, alternation] = workflow[1].match(/grep -v "([^"]+)"/);
      const drops = new RegExp(alternation.split('\\|').join('|'));
      for (const subject of ['chore: gsd:update', 'chore: gsd-update', 'GSD update', 'gsd-install']) {
        assert.match(subject, drops);
      }
      assert.doesNotMatch('my own change', drops);
    });
  }

  // A local install holds no command corpus: the run-time text still has to know the names.
  for (const [runtime, prefix] of [['codex', '$gsd-'], ['pi', '/skill:gsd-']]) {
    test(`${runtime} local: the installed gsd-tools names commands as ${prefix}<cmd>`, (t) => {
      const { root } = installRuntimeFixture({ runtime, scope: 'local' });
      const tools = fs.readdirSync(root, { recursive: true }).map(String)
        .find((rel) => rel.split(path.sep).join('/').endsWith('gsd-core/bin/gsd-tools.cjs'));
      assert.ok(tools, 'gsd-tools is installed');
      const work = createTempDir('gsd-6054-local-');
      t.after(() => cleanup(work));
      // HOME beside the project: `validate health` answers E010 when the project is HOME.
      const home = path.join(work, 'home');
      const project = path.join(work, 'project');
      fs.mkdirSync(home);
      fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
      fs.writeFileSync(path.join(project, '.planning', 'STATE.md'), '# State\n');
      const env = isolatedEnv({ home, claudeConfigDir: path.join(home, 'claude') });
      const printed = (...args) => requireExited(runNode([path.join(root, tools), ...args], { cwd: project, env }), args.join(' ')).stdout;

      for (const args of [['loop', 'render-hooks', 'plan:pre'], ['validate', 'health']]) {
        const out = printed(...args);
        assert.ok(out.includes(prefix), `${args.join(' ')}: no ${prefix} command in ${out.slice(0, 400)}`);
        assert.doesNotMatch(out, HYPHEN_TEXT, args.join(' '));
      }
    });
  }
});

// #6053: `/gsd:surface` re-stages a command as the install wrote it.
describe('#6053 a re-staged command of the combined family is the installed one', () => {
  const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
  const family = Object.keys(runtimes).filter((id) => runtimes[id].runtime.hostBehaviors?.combinedFamilyInstall);
  const restage = `
    const path = require('node:path');
    const [configDir, runtime] = process.argv.slice(1);
    const lib = (name) => require(path.join(configDir, 'gsd-core', 'bin', 'lib', name));
    const { resolveRuntimeArtifactLayout, findInstallSourceRoot } = lib('runtime-artifact-layout.cjs');
    lib('surface.cjs').applySurface(configDir, resolveRuntimeArtifactLayout(runtime, configDir, 'global'),
      lib('install-profiles.cjs').loadSkillsManifest(findInstallSourceRoot(configDir)),
      lib('clusters.cjs').CLUSTERS, lib('capability-registry.cjs'));`;

  for (const runtime of family) {
    test(`${runtime}: the same bytes after a re-stage`, (t) => {
      const home = createTempDir('gsd-6053-restage-');
      t.after(() => cleanup(home));
      const env = isolatedEnv({ home, claudeConfigDir: path.join(home, 'claude') });
      requireExited(runNode([path.join(__dirname, '..', 'bin', 'install.js'), `--${runtime}`, '--global'], { cwd: home, env }), 'install');
      const configDir = path.join(home, '.config', runtime);
      // Each runtime of the family names its command folder itself.
      const dir = path.join(configDir, ['command', 'commands'].find((name) => fs.existsSync(path.join(configDir, name))));
      const commands = () => fs.readdirSync(dir).sort()
        .map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
      const installed = commands();
      assert.ok(installed.length > 50, `only ${installed.length} commands installed`);
      requireExited(runNode(['-e', restage, configDir, runtime], { cwd: home, env }), 're-stage');
      assert.deepEqual(commands(), installed);
    });
  }
});
