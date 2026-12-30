'use strict';

/**
 * #7950: the installed runtime loads only what the installer installs.
 * `select-revert-commits` is run from a real local and global install, and each
 * load target of the runtime is compared with the install plan.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { createTempDir, createTempGitProject, createCanonicalTempDir, cleanup } = require('./helpers.cjs');
const { installFixtureTree } = require('./helpers/install-shared.cjs');
const { ensureHooksDist } = require('./helpers/hooks-dist.cjs');
const { collectLoadTargets, loadCandidates } = require('./helpers/runtime-load-targets.cjs');

const ROOT = path.join(__dirname, '..');

/** Scripts that a workflow runs (gsd-core/workflows/update.md), so no runtime module loads them. */
const START_SCRIPTS = ['scripts/changeset/cli.cjs'];

/** Targets outside `gsd-core/` that the install plan does not have to hold. */
const OPTIONAL_TARGETS = new Map([
  ['package.json', 'read for the version inside try/catch, with a fallback'],
  [
    'hooks/lib/isolation-sentinel.js',
    'each load is inside try/catch, and without it only the legacy record is written (gsd-core/bin/gsd-tools.cjs)',
  ],
]);

/** A git project whose last commit declares phase 01. */
function gitProject(t) {
  const dir = createTempGitProject('gsd-7950-project-');
  t.after(() => cleanup(dir));
  gitOrThrow(['commit', '--allow-empty', '-m', 'feat(01-01): x'], { cwd: dir });
  return dir;
}

function selectPhaseOne({ configDir, cwd, home }) {
  const tools = path.join(configDir, 'gsd-core', 'bin', 'gsd-tools.cjs');
  const result = requireExited(runNode(
    [tools, 'query', 'select-revert-commits', '--phase', '1', '--range', 'HEAD~1..HEAD'],
    { cwd, env: isolatedEnv({ home }) },
  ), 'select-revert-commits');
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout).selected.map((commit) => commit.subject);
}

function localInstall(t) {
  const project = gitProject(t);
  const { configDir } = installFixtureTree({ runtime: 'claude', scope: 'local', root: project });
  return { configDir, cwd: project, home: project };
}

describe('#7950 select-revert-commits in an installed copy', () => {
  test('works in a local install', (t) => {
    assert.deepEqual(selectPhaseOne(localInstall(t)), ['feat(01-01): x']);
  });

  test('works in a global install', (t) => {
    const home = createTempDir('gsd-7950-home-');
    t.after(() => cleanup(home));
    const { configDir } = installFixtureTree({ runtime: 'claude', scope: 'global', root: home });
    assert.deepEqual(selectPhaseOne({ configDir, cwd: gitProject(t), home }), ['feat(01-01): x']);
  });

  test('loads nothing outside gsd-core', (t) => {
    const install = localInstall(t);
    const beside = path.join(install.configDir, 'scripts', 'release-notes');
    const marker = path.join(install.cwd, 'loaded.marker');
    fs.mkdirSync(beside, { recursive: true });
    fs.writeFileSync(path.join(beside, 'conventional-title.cjs'), [
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
      'module.exports = { HEADER_RE: /^([a-z]+)(\\([^)]*\\))?(!)?:/i };',
    ].join('\n'));

    assert.deepEqual(selectPhaseOne(install), ['feat(01-01): x']);
    assert.equal(fs.existsSync(marker), false);
  });
});

/** Every `.cjs` file below `dir`. */
function cjsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return cjsFiles(full);
    return entry.name.endsWith('.cjs') ? [full] : [];
  });
}

/**
 * Targets outside `gsd-core/` that are not in `installed`, for the modules in `start` and
 * each installed `scripts/` module that they reach.
 *
 * @param {{start: string[], installed: Set<string>, read: (rel: string) => string}} options
 */
function missingTargets({ start, installed, read }) {
  const missing = [];
  const unresolved = [];
  // A set also visits what is added to it during the walk.
  const reached = new Set(start);
  for (const rel of reached) {
    const found = collectLoadTargets(read(rel), path.join(ROOT, rel));
    for (const { target, line } of found.targets) {
      const relative = loadCandidates(target).map((c) => path.relative(ROOT, c).split(path.sep).join('/'));
      if (relative[0].startsWith('gsd-core/')) continue;
      const hit = relative.find((c) => installed.has(c));
      if (hit) {
        if (/^scripts\/.*\.c?js$/.test(hit)) reached.add(hit);
      } else if (!relative.some((c) => OPTIONAL_TARGETS.has(c))) {
        missing.push(`${rel}:${line} -> ${relative[0]}`);
      }
    }
    for (const { expression, line } of found.unresolved) unresolved.push(`${rel}:${line} require(${expression})`);
  }
  return { missing, unresolved };
}

/** The global install plan of a runtime, as paths below its config directory. */
function installPlan(t, runtime) {
  const home = createCanonicalTempDir('gsd-7950-plan-');
  t.after(() => cleanup(home));
  const configDir = path.join(home, '.config-dir');
  const { createInstallPlan } = require('../gsd-core/bin/lib/install-file-plan.cjs');
  const { files, cleanupDirs } = createInstallPlan({
    runtime,
    scope: 'global',
    configDir,
    projectDir: home,
    homeDir: home,
    hooksHomeDir: path.join(home, '.hooks-home'),
    packageRoot: ROOT,
  });
  t.after(() => cleanupDirs.forEach((dir) => cleanup(dir)));
  return new Set(files.map((file) => path.relative(configDir, file.dest).split(path.sep).join('/')));
}

describe('#7950 load targets of the installed runtime', () => {
  test('each runtime load target is installed', (t) => {
    // Without the built hooks the plan leaves them out.
    ensureHooksDist();
    const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
    const start = [
      ...cjsFiles(path.join(ROOT, 'gsd-core', 'bin')).map((file) => path.relative(ROOT, file).split(path.sep).join('/')),
      ...START_SCRIPTS,
    ];
    // A registry or a walk that yields nothing must fail here, not pass below.
    assert.ok(Object.keys(runtimes).includes('claude'));
    assert.ok(start.includes('gsd-core/bin/lib/undo-commit-selection.cjs'));

    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const missing = [];
    const unresolved = new Set();
    for (const runtime of Object.keys(runtimes)) {
      const installed = installPlan(t, runtime);
      for (const rel of START_SCRIPTS) {
        if (!installed.has(rel)) missing.push(`${runtime}: ${rel} is not installed`);
      }
      const found = missingTargets({ start, installed, read });
      missing.push(...found.missing.map((entry) => `${runtime}: ${entry}`));
      found.unresolved.forEach((entry) => unresolved.add(entry));
    }

    for (const entry of unresolved) t.diagnostic(`load target not resolved from the text: ${entry}`);
    assert.deepEqual(missing, []);
  });

  test('a missing target is reported', () => {
    const text = [
      "const path = require('node:path');",
      'const here = __dirname;',
      "require('../../../scripts/absent/literal.cjs');",
      "require(node_path_1.default.resolve(__dirname, '..', '..', '..', 'scripts', 'absent', 'joined.cjs'));",
      "require(path.join(here, '../../../scripts/absent/through-local.cjs'));",
      "require('../../../scripts/present.cjs');",
      "require('./sibling.cjs');",
      "require('../../../package.json');",
      'require(process.env.SOMEWHERE);',
    ].join('\n');

    const result = missingTargets({
      start: ['gsd-core/bin/lib/made-up.cjs'],
      installed: new Set(['scripts/present.cjs']),
      read: (rel) => (rel === 'scripts/present.cjs' ? '' : text),
    });

    assert.deepEqual(result, {
      missing: [
        'gsd-core/bin/lib/made-up.cjs:3 -> scripts/absent/literal.cjs',
        'gsd-core/bin/lib/made-up.cjs:4 -> scripts/absent/joined.cjs',
        'gsd-core/bin/lib/made-up.cjs:5 -> scripts/absent/through-local.cjs',
      ],
      unresolved: ['gsd-core/bin/lib/made-up.cjs:9 require(process.env.SOMEWHERE)'],
    });
  });

  test('a target that only a second module reaches is reported', () => {
    const modules = {
      'gsd-core/bin/made-up.cjs': "require('../../scripts/first.cjs');",
      'scripts/first.cjs': "require('./absent.cjs');",
      'scripts/unreached.cjs': "require('./never-loaded.cjs');",
    };

    const { missing } = missingTargets({
      start: ['gsd-core/bin/made-up.cjs'],
      installed: new Set(['scripts/first.cjs', 'scripts/unreached.cjs']),
      read: (rel) => modules[rel],
    });

    assert.deepEqual(missing, ['scripts/first.cjs:1 -> scripts/absent.cjs']);
  });
});
