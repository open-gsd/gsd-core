'use strict';

/**
 * #7950: the installed runtime loads only what the installer installs.
 * `select-revert-commits` is run from a real local and global install.
 *
 * The load check reads each `.cjs` file below `gsd-core/bin` of this checkout,
 * `scripts/changeset/cli.cjs`, and each installed `scripts/` module that those reach.
 * A load is a `require`, or a wrapper of it in the same file. Each load whose path
 * the text fixes as relative or absolute, targets below `gsd-core/` included, must
 * be at the same path below the config directory, as below the checkout, in one plan
 * per registry runtime: the generator's context for the global scope, with no profile
 * named, `vscode` included, which the generator leaves out. A load with a path that
 * the text does not fix needs an exception. Not checked: local plans, package names,
 * file content, and the installed hooks, which are not walked (#7967).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { createTempDir, createTempGitProject, cleanup } = require('./helpers.cjs');
const { installFixtureTree } = require('./helpers/install-shared.cjs');
const { ensureHooksDist } = require('./helpers/hooks-dist.cjs');
const { collectLoadTargets, loadCandidates } = require('./helpers/runtime-load-targets.cjs');
const { cellContext } = require('../scripts/gen-install-manifest.cjs');

const ROOT = path.join(__dirname, '..');

/** Scripts that a workflow runs (gsd-core/workflows/update.md), so no runtime module loads them. */
const START_SCRIPTS = ['scripts/changeset/cli.cjs'];

const PACKAGE_REASON = 'read for the version inside try/catch, with a fallback';
const SENTINEL_LOADS = 'gsd-core/bin/gsd-tools.cjs -> hooks/lib/isolation-sentinel.js';

/**
 * Loads of a file that an install plan does not have to hold, keyed by the module
 * and the file. An entry covers that number of loads, each inside `try` with a
 * `catch`. An entry with `runtimes` applies to those runtimes only: for each other
 * runtime the file is necessary.
 */
const OPTIONAL_TARGETS = new Map([
  ['gsd-core/bin/lib/capability-command-router.cjs -> package.json', { loads: 1, reason: PACKAGE_REASON }],
  ['gsd-core/bin/lib/mcp-server.cjs -> package.json', { loads: 1, reason: PACKAGE_REASON }],
  [SENTINEL_LOADS, {
    loads: 5,
    reason: 'each load is inside try/catch; the file is not at the path that the module uses, '
      + 'and for Codex and Kimi see #7969',
    runtimes: ['cline', 'codex', 'copilot', 'kimi', 'pi', 'trae', 'windsurf', 'zcode'],
  }],
]);

/** The exceptions of one runtime. */
const optionalTargets = (runtime) => new Map([...OPTIONAL_TARGETS]
  .filter(([, { runtimes }]) => !runtimes || runtimes.includes(runtime)));

const VERSION_FALLBACK = 'package.json, read for the version inside try/catch, with a fallback';

/**
 * Loads whose path the module text does not fix: the number of loads in the file that the
 * entry covers, and the reason they need no check. With `guarded`, each of these loads
 * must be inside `try` with a `catch`.
 */
const UNRESOLVED_EXCEPTIONS = new Map([
  ['gsd-core/bin/gsd-tools.cjs require(resolved)',
    { loads: 1, reason: 'a capability router that the registry names, confined to gsd-core/bin/lib' }],
  ['gsd-core/bin/gsd-tools.cjs require(real)',
    { loads: 1, reason: 'the router of an installed third-party capability, confined to the root of that capability' }],
  ["gsd-core/bin/lib/capability-loader.cjs require(path.join(libDir, '..', '..', '..', 'package.json'))",
    { loads: 1, guarded: true, reason: VERSION_FALLBACK }],
  ["gsd-core/bin/lib/capability-source.cjs require(node_path_1.default.join(libDir, '..', '..', '..', 'package.json'))",
    { loads: 1, guarded: true, reason: VERSION_FALLBACK }],
  ["gsd-core/bin/lib/runtime-artifact-conversion.cjs require(node_path_1.default.join(libDir, '..', '..', '..', 'package.json'))",
    { loads: 1, guarded: true, reason: VERSION_FALLBACK }],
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

const readCheckout = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const posix = (file) => file.split(path.sep).join('/');

/**
 * Load targets that are not in `installed` and that no exception covers, for the
 * modules in `start` and each installed `scripts/` module that they reach.
 * `stale` holds each exception with fewer such loads than it covers. A load that
 * `exceptions` wants guarded, and that is not, gets a key that no exception has.
 *
 * @param {{start: string[], installed: Set<string>, optional: Map<string, {loads: number}>,
 *   read: (rel: string) => string, exceptions?: Map<string, {guarded?: boolean}>}} options
 */
function missingTargets({ start, installed, optional, read, exceptions = UNRESOLVED_EXCEPTIONS }) {
  const missing = [];
  const unresolved = [];
  const covered = new Map();
  // A set also visits what is added to it during the walk.
  const reached = new Set(start);
  for (const rel of reached) {
    const found = collectLoadTargets(read(rel), path.join(ROOT, rel));
    for (const { target, line, guarded } of found.targets) {
      const relative = loadCandidates(target).map((c) => posix(path.relative(ROOT, c)));
      const hit = relative.find((c) => installed.has(c));
      if (hit) {
        if (/^scripts\/.*\.c?js$/.test(hit)) reached.add(hit);
        continue;
      }
      const key = `${rel} -> ${relative[0]}`;
      const loads = (covered.get(key) ?? 0) + 1;
      if (guarded && loads <= (optional.get(key)?.loads ?? 0)) covered.set(key, loads);
      else missing.push(`${rel}:${line} -> ${relative[0]}`);
    }
    // Without the line number, so that an exception survives an edit above the load.
    for (const { expression, guarded } of found.unresolved) {
      const key = `${rel} require(${expression})`;
      unresolved.push(!guarded && exceptions.get(key)?.guarded ? `${key} outside try/catch` : key);
    }
  }
  const stale = [...optional.keys()].filter((key) => (covered.get(key) ?? 0) < optional.get(key).loads).sort();
  return { missing, stale, unresolved };
}

/**
 * The plan of the manifest generator's context for the global scope, with no profile
 * named, as paths below the config directory. The test asks for each runtime of the
 * registry, also `vscode`, which the generator leaves out.
 */
function installPlan(t, runtime) {
  const { context } = cellContext(runtime, 'global');
  const { createInstallPlan } = require('../gsd-core/bin/lib/install-file-plan.cjs');
  const { files, cleanupDirs } = createInstallPlan(context);
  t.after(() => cleanupDirs.forEach((dir) => cleanup(dir)));
  const configDir = path.resolve(context.configDir);
  return new Set(files.map((file) => posix(path.relative(configDir, file.dest))));
}

describe('#7950 load targets of the installed runtime', () => {
  test('each runtime load target is installed', (t) => {
    // Without the built hooks the plan leaves them out.
    ensureHooksDist();
    const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
    const start = [
      ...cjsFiles(path.join(ROOT, 'gsd-core', 'bin')).map((file) => posix(path.relative(ROOT, file))),
      ...START_SCRIPTS,
    ];
    // A registry or a walk that yields nothing must fail here, not pass below.
    assert.ok(Object.keys(runtimes).includes('claude'));
    assert.ok(start.includes('gsd-core/bin/lib/undo-commit-selection.cjs'));

    const missing = [];
    const staleOptional = [];
    // A runtime that the registry does not have is walked by nothing.
    for (const [key, { runtimes: listed = [] }] of OPTIONAL_TARGETS) {
      staleOptional.push(...listed.filter((id) => !Object.hasOwn(runtimes, id)).map((id) => `${id}: ${key}`));
    }
    // Each walk reads the same files again, so a load counts once: the most that one walk saw.
    const unresolved = new Map();
    for (const runtime of Object.keys(runtimes)) {
      const installed = installPlan(t, runtime);
      for (const rel of START_SCRIPTS) {
        if (!installed.has(rel)) missing.push(`${runtime}: ${rel} is not installed`);
      }
      const found = missingTargets({ start, installed, optional: optionalTargets(runtime), read: readCheckout });
      missing.push(...found.missing.map((entry) => `${runtime}: ${entry}`));
      staleOptional.push(...found.stale.map((key) => `${runtime}: ${key}`));
      for (const [key, loads] of countByKey(found.unresolved)) {
        unresolved.set(key, Math.max(loads, unresolved.get(key) ?? 0));
      }
    }

    assert.deepEqual(
      { missing, staleOptional, ...compareUnresolved(unresolved, UNRESOLVED_EXCEPTIONS) },
      { missing: [], staleOptional: [], unlisted: [], stale: [] },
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
      optional: new Map(),
      read: (rel) => (rel === 'scripts/present.cjs' ? '' : text),
    });

    assert.deepEqual(result, {
      missing: [
        'gsd-core/bin/lib/made-up.cjs:3 -> scripts/absent/literal.cjs',
        'gsd-core/bin/lib/made-up.cjs:4 -> scripts/absent/joined.cjs',
        'gsd-core/bin/lib/made-up.cjs:5 -> scripts/absent/through-local.cjs',
        'gsd-core/bin/lib/made-up.cjs:7 -> gsd-core/bin/lib/sibling.cjs',
        'gsd-core/bin/lib/made-up.cjs:8 -> package.json',
      ],
      stale: [],
      unresolved: ['gsd-core/bin/lib/made-up.cjs require(process.env.SOMEWHERE)'],
    });
  });

  /** What one made-up module loads, with nothing installed. */
  const reportFor = (lines) => missingTargets({
    start: ['gsd-core/bin/made-up.cjs'],
    installed: new Set(),
    optional: new Map(),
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
      stale: [],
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
      optional: new Map(),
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
    assert.ok(optionalTargets('codex').has(SENTINEL_LOADS));
    assert.ok(!optionalTargets('claude').has(SENTINEL_LOADS));
    assert.ok(!optionalTargets('kimi-code').has(SENTINEL_LOADS));
  });

  const KEY = 'gsd-core/bin/made-up.cjs -> hooks/lib/absent.js';
  const walkMadeUp = (lines, installed = []) => missingTargets({
    start: ['gsd-core/bin/made-up.cjs'],
    installed: new Set(installed),
    optional: new Map([[KEY, { loads: 1 }]]),
    read: () => lines.join('\n'),
  });

  test('an exception covers its number of loads, each inside try with a catch', () => {
    const load = "require('../../hooks/lib/absent.js')";
    const { missing, stale } = walkMadeUp([
      `${load};`,
      `try { ${load}; } catch {}`,
      `try { ${load}; } catch {}`,
      `try { ${load}; } finally {}`,
      `try {} catch { ${load}; }`,
      `try { later(() => ${load}); } catch {}`,
      `try {} catch {} finally { ${load}; }`,
    ]);

    assert.deepEqual(missing, [1, 3, 4, 5, 6, 7].map((line) => `gsd-core/bin/made-up.cjs:${line} -> hooks/lib/absent.js`));
    assert.deepEqual(stale, []);
  });

  test('an unresolved load that its exception wants guarded is reported outside try with a catch', () => {
    const key = 'gsd-core/bin/made-up.cjs require(x)';
    const reported = (line) => missingTargets({
      start: ['gsd-core/bin/made-up.cjs'],
      installed: new Set(),
      optional: new Map(),
      exceptions: new Map([[key, { loads: 1, guarded: true }]]),
      read: () => line,
    }).unresolved;

    assert.deepEqual(reported('try { require(x); } catch {}'), [key]);
    assert.deepEqual(reported('require(x);'), [`${key} outside try/catch`]);
    assert.deepEqual(reported('try {} catch {} finally { require(x); }'), [`${key} outside try/catch`]);
  });

  test('an exception that the walk does not use is reported', () => {
    const lines = ["try { require('../../hooks/lib/absent.js'); } catch {}"];

    assert.deepEqual(walkMadeUp(lines, ['hooks/lib/absent.js']).stale, [KEY]);
    assert.deepEqual(walkMadeUp([]).stale, [KEY]);
  });

  test('a kimi-code plan without the sentinel is reported', (t) => {
    ensureHooksDist();
    const installed = installPlan(t, 'kimi-code');
    assert.ok(installed.delete('hooks/lib/isolation-sentinel.js'), 'the plan holds the sentinel');

    const { missing } = missingTargets({
      start: ['gsd-core/bin/gsd-tools.cjs'],
      installed,
      optional: optionalTargets('kimi-code'),
      read: readCheckout,
    });

    assert.deepEqual(
      missing.map((entry) => entry.replace(/:\d+ /, ' ')),
      Array(5).fill(SENTINEL_LOADS),
    );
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
      optional: new Map(),
      read: (rel) => modules[rel],
    });

    assert.deepEqual(missing, ['scripts/first.cjs:1 -> scripts/absent.cjs']);
  });
});
