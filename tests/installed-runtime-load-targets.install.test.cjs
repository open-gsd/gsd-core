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

/**
 * Targets outside `gsd-core/` that an install plan does not have to hold. An entry with
 * `runtimes` applies to those runtimes only: for each other runtime the file is necessary.
 */
const OPTIONAL_TARGETS = new Map([
  ['package.json', { reason: 'read for the version inside try/catch, with a fallback' }],
  ['hooks/lib/isolation-sentinel.js', {
    reason: 'each load is inside try/catch; without the file no executor identity record is written, '
      + 'and the legacy record has no executor types',
    runtimes: ['cline', 'codex', 'copilot', 'kimi', 'kimi-code', 'pi', 'trae', 'windsurf', 'zcode'],
  }],
]);

/** The optional targets of one runtime. */
const optionalTargets = (runtime) => new Set([...OPTIONAL_TARGETS]
  .filter(([, { runtimes }]) => !runtimes || runtimes.includes(runtime))
  .map(([target]) => target));

const VERSION_FALLBACK = 'package.json, read for the version inside try/catch, with a fallback';

/**
 * Loads whose path the module text does not fix: the number of loads in the file that the
 * entry covers, and the reason they need no check.
 */
const UNRESOLVED_EXCEPTIONS = new Map([
  ['gsd-core/bin/gsd-tools.cjs require(resolved)',
    { loads: 1, reason: 'a capability router that the registry names, confined to gsd-core/bin/lib' }],
  ['gsd-core/bin/gsd-tools.cjs require(real)',
    { loads: 1, reason: 'the router of an installed third-party capability, confined to the root of that capability' }],
  ["gsd-core/bin/lib/capability-loader.cjs require(path.join(libDir, '..', '..', '..', 'package.json'))",
    { loads: 1, reason: VERSION_FALLBACK }],
  ["gsd-core/bin/lib/capability-source.cjs require(node_path_1.default.join(libDir, '..', '..', '..', 'package.json'))",
    { loads: 1, reason: VERSION_FALLBACK }],
  ["gsd-core/bin/lib/runtime-artifact-conversion.cjs require(node_path_1.default.join(libDir, '..', '..', '..', 'package.json'))",
    { loads: 1, reason: VERSION_FALLBACK }],
  ['gsd-core/bin/lib/configuration.cjs require(candidate)',
    { loads: 1, reason: 'a manifest in gsd-core/bin/shared' }],
  ['gsd-core/bin/lib/installer-migrations.cjs require(source)', {
    loads: 1,
    reason: 'each .cjs file of the migrations directory that the caller gives, by default gsd-core/bin/lib/installer-migrations',
  }],
  ['gsd-core/bin/lib/model-catalog.cjs require(_p)',
    { loads: 1, reason: 'gsd-core/bin/shared/model-catalog.json, or the file that the user names in GSD_MODEL_CATALOG' }],
]);

/** How many times each key occurs. */
function countByKey(keys) {
  const counts = new Map();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/** The keys with more loads than their exception covers, and the exceptions with fewer. */
function compareUnresolved(found, exceptions) {
  const covered = (key) => exceptions.get(key)?.loads ?? 0;
  return {
    unlisted: [...found.keys()].filter((key) => found.get(key) > covered(key)).sort(),
    stale: [...exceptions.keys()].filter((key) => (found.get(key) ?? 0) < covered(key)).sort(),
  };
}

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
 * @param {{start: string[], installed: Set<string>, optional: Set<string>, read: (rel: string) => string}} options
 */
function missingTargets({ start, installed, optional, read }) {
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
      } else if (!relative.some((c) => optional.has(c))) {
        missing.push(`${rel}:${line} -> ${relative[0]}`);
      }
    }
    // Without the line number, so that an exception survives an edit above the load.
    for (const { expression } of found.unresolved) unresolved.push(`${rel} require(${expression})`);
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
    // Each walk reads the same files again, so a load counts once: the most that one walk saw.
    const unresolved = new Map();
    for (const runtime of Object.keys(runtimes)) {
      const installed = installPlan(t, runtime);
      for (const rel of START_SCRIPTS) {
        if (!installed.has(rel)) missing.push(`${runtime}: ${rel} is not installed`);
      }
      const found = missingTargets({ start, installed, optional: optionalTargets(runtime), read });
      missing.push(...found.missing.map((entry) => `${runtime}: ${entry}`));
      for (const [key, loads] of countByKey(found.unresolved)) {
        unresolved.set(key, Math.max(loads, unresolved.get(key) ?? 0));
      }
    }

    assert.deepEqual(
      { missing, ...compareUnresolved(unresolved, UNRESOLVED_EXCEPTIONS) },
      { missing: [], unlisted: [], stale: [] },
    );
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
      optional: optionalTargets('claude'),
      read: (rel) => (rel === 'scripts/present.cjs' ? '' : text),
    });

    assert.deepEqual(result, {
      missing: [
        'gsd-core/bin/lib/made-up.cjs:3 -> scripts/absent/literal.cjs',
        'gsd-core/bin/lib/made-up.cjs:4 -> scripts/absent/joined.cjs',
        'gsd-core/bin/lib/made-up.cjs:5 -> scripts/absent/through-local.cjs',
      ],
      unresolved: ['gsd-core/bin/lib/made-up.cjs require(process.env.SOMEWHERE)'],
    });
  });

  /** What one made-up module loads, with nothing installed. */
  const reportFor = (lines) => missingTargets({
    start: ['gsd-core/bin/made-up.cjs'],
    installed: new Set(),
    optional: new Set(),
    read: () => lines.join('\n'),
  });

  test('a load through a wrapper is read at each call of the wrapper', () => {
    const result = reportFor([
      'function load(id) { return require(id); }',
      'function lazy(id, name) { return () => load(id)[name]; }',
      "load('../../scripts/absent/wrapped.cjs');",
      "lazy('../../scripts/absent/twice-wrapped.cjs', 'run');",
      'load(process.env.SOMEWHERE);',
      'function passed(id) { return require(id); }',
      '[].map(passed);',
    ]);

    assert.deepEqual(result, {
      missing: [
        'gsd-core/bin/made-up.cjs:3 -> scripts/absent/wrapped.cjs',
        'gsd-core/bin/made-up.cjs:4 -> scripts/absent/twice-wrapped.cjs',
      ],
      unresolved: [
        'gsd-core/bin/made-up.cjs require(process.env.SOMEWHERE)',
        'gsd-core/bin/made-up.cjs require(passed)',
      ],
    });
  });

  test('a path from a compiled named import is read', () => {
    const { missing } = reportFor([
      "require((0, node_path_1.join)(__dirname, '..', '..', 'scripts', 'absent', 'joined.cjs'));",
      "require((0, node_path_1.resolve)(__dirname, '../../scripts/absent/resolved.cjs'));",
    ]);

    assert.deepEqual(missing, [
      'gsd-core/bin/made-up.cjs:1 -> scripts/absent/joined.cjs',
      'gsd-core/bin/made-up.cjs:2 -> scripts/absent/resolved.cjs',
    ]);
  });

  test('an installed .cjs file does not satisfy a load without the extension', () => {
    const { missing } = missingTargets({
      start: ['gsd-core/bin/made-up.cjs'],
      installed: new Set(['scripts/present.cjs']),
      optional: new Set(),
      read: () => "require('../../scripts/present');",
    });

    assert.deepEqual(missing, ['gsd-core/bin/made-up.cjs:1 -> scripts/present']);
  });

  test('an unresolved load with no exception, and an exception with no load, are reported', () => {
    const result = compareUnresolved(countByKey(['a require(x)', 'b require(y)']), new Map([
      ['a require(x)', { loads: 1, reason: 'listed' }],
      ['c require(z)', { loads: 1, reason: 'gone' }],
    ]));

    assert.deepEqual(result, { unlisted: ['b require(y)'], stale: ['c require(z)'] });
  });

  test('more loads, or fewer, than an exception covers are reported', () => {
    const exceptions = new Map([['a require(x)', { loads: 1, reason: 'listed' }]]);
    const { unresolved } = reportFor(['require(x);', 'require(x);']);
    const twice = countByKey(unresolved.map((key) => key.replace('gsd-core/bin/made-up.cjs', 'a')));

    assert.deepEqual(compareUnresolved(twice, exceptions), { unlisted: ['a require(x)'], stale: [] });
    assert.deepEqual(
      compareUnresolved(countByKey(['a require(x)']), new Map([['a require(x)', { loads: 2, reason: 'listed' }]])),
      { unlisted: [], stale: ['a require(x)'] },
    );
  });

  test('the sentinel is optional only for the runtimes that do not install it', () => {
    assert.ok(optionalTargets('codex').has('hooks/lib/isolation-sentinel.js'));
    assert.ok(!optionalTargets('claude').has('hooks/lib/isolation-sentinel.js'));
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
      optional: new Set(),
      read: (rel) => modules[rel],
    });

    assert.deepEqual(missing, ['scripts/first.cjs:1 -> scripts/absent.cjs']);
  });
});
