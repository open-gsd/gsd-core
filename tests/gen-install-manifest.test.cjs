'use strict';

/**
 * gen-install-manifest.cjs (#6052): the manifest is current and plans what a real install
 * writes, two files that cannot both be installed fail, and one component registered twice
 * fails. The generator is loaded inside each test so that each promise fails on its own.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, OUTCOME } = require('./helpers/process-seam.cjs');
const { INSTALL_TIMEOUT_MS, SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { MANIFEST_FAMILIES, extraEmitRootsFor, isExcludedFromInstallWalk } = require('./helpers/install-shared.cjs');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'gen-install-manifest.cjs');
const COMMITTED = path.join(ROOT, 'docs', 'INSTALL-MANIFEST.json');
const FIXTURES = path.join(__dirname, 'fixtures', 'install-manifest');
const INSTALL_TREES = path.join(__dirname, 'fixtures', 'install-tree');

const generator = () => require(SCRIPT);
const committed = () => JSON.parse(fs.readFileSync(COMMITTED, 'utf8'));
const kinds = (problems) => problems.map((p) => p.kind);

function runGen(args, options = {}) {
  // One run plans every install there is, so it takes the install class budget.
  const r = runNode([SCRIPT, ...args], { cwd: ROOT, timeoutMs: INSTALL_TIMEOUT_MS, ...options });
  // A timeout, kill or spawn failure is not an exit: `code` is then the seam's summary, which equals no number.
  return { code: r.outcome === OUTCOME.EXITED ? r.exitCode : r.summary, stdout: r.stdout, stderr: r.stderr };
}

function withTmp(t) {
  const dir = createTempDir('gsd-install-manifest-');
  t.after(() => cleanup(dir));
  return dir;
}

function writeTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

/** The problems of a fixture plugin, beside the committed manifest, which is current. */
function pluginProblems(pluginManifestPath) {
  return generator().checkReport({ pluginManifestPath }).problems;
}

function tmpPlugin(t, manifest, files = {}) {
  const dir = writeTree(withTmp(t), files);
  writeTree(dir, { '.claude-plugin/plugin.json': typeof manifest === 'string' ? manifest : JSON.stringify(manifest) });
  return path.join(dir, '.claude-plugin', 'plugin.json');
}

const copy = (over) => ({
  cell: 'claude/global/full', dest: '<CONFIG_DIR>/x/a.md', mode: 'copy', transform: 'none', source: 'a', ...over,
});
const reader = (contents) => ({ readSource: (source) => contents[source] });

// Parts and token tails, not substrings: a short directory name (/work) is also part of `gsd-core/workflows`.
function machinePath(s, dirs) {
  return s.includes('\\')
    || /(^|[^A-Za-z])[A-Za-z]:/.test(s)
    || s.split(/[\s"'=(:]+/).some((part) => path.posix.isAbsolute(part))
    || dirs.some((dir) => `${s}/`.includes(`>${dir}/`));
}

describe('the committed manifest', () => {
  test('--check passes and reports ok', () => {
    const r = runGen(['--check', '--json']);
    assert.equal(r.code, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true, problems: [] });
  });

  test('--check passes in a checkout that git attributes to another user', (t) => {
    const env = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
    // A git that drops the variable, or trusts every directory, would let this pass without testing anything.
    try {
      execFileSync('git', ['ls-files'], { cwd: ROOT, env, stdio: 'ignore', timeout: SEAM_DEFAULT_TIMEOUT_MS });
      t.skip('plain git accepts the checkout under GIT_TEST_ASSUME_DIFFERENT_OWNER');
      return;
    } catch {
      // Refused, as intended.
    }
    const r = runGen(['--check'], { env });
    assert.equal(r.code, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
  });

  test('holds a cell for every installable runtime, scope, profile and prefix mode', () => {
    const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
    const ids = Object.keys(runtimes).filter((id) => runtimes[id].runtime.configHome.kind !== 'none');
    const manifest = committed();
    assert.deepEqual(
      Object.keys(manifest.cells).sort(),
      ids.flatMap((id) => [`${id}/global`, `${id}/local`]).sort(),
    );
    for (const [key, cell] of Object.entries(manifest.cells)) {
      assert.deepEqual(
        Object.keys(cell.includePrefix),
        key.endsWith('/global') ? ['home-relative'] : ['absolute', 'project-relative'],
        key,
      );
    }
    assert.equal(manifest.cells['kimi/local'].installs, false);
    const written = new Set(manifest.groups.flatMap((group) => group.cells));
    for (const [key, cell] of Object.entries(manifest.cells)) {
      for (const profile of ['core', 'standard', 'full']) {
        assert.equal(written.has(`${key}/${profile}`), cell.installs, `${key}/${profile}`);
      }
    }
  });

  test('states the include prefix of each mode, over one file set', () => {
    const { expandCell } = generator();
    const manifest = committed();
    const at = (runtime, scope, prefixMode) => expandCell(manifest, { runtime, scope, profile: 'full', prefixMode });
    assert.equal(at('claude', 'global', 'home-relative').includePrefix, '$HOME/<CONFIG_DIR>/');
    assert.equal(at('opencode', 'global', 'home-relative').includePrefix, '<HOME>/<CONFIG_DIR>/');
    assert.equal(at('claude', 'local', 'absolute').includePrefix, '<PROJECT_ROOT>/<CONFIG_DIR>/');
    assert.equal(at('claude', 'local', 'project-relative').includePrefix, '<CONFIG_DIR>/');
    assert.equal(at('cline', 'local', 'absolute').includePrefix, '<PROJECT_ROOT>/');
    assert.equal(at('cline', 'local', 'absolute').configDir, '<PROJECT_ROOT>');
    assert.deepEqual(at('claude', 'local', 'absolute').paths, at('claude', 'local', 'project-relative').paths);
  });

  test('holds no machine path and no backslash', () => {
    const manifest = committed();
    for (const p of manifest.groups.flatMap((group) => group.paths)) {
      assert.match(p, /^<(CONFIG_DIR|HOME|PROJECT_ROOT)>\//);
    }
    for (const s of ['x if /work/a', 'x if C:/Users/u/a', '<CONFIG_DIR>/home/u/a', '<CONFIG_DIR>/C:/Users/u/a', '/work/a', 'C:/a', 'a\\b']) {
      assert.equal(machinePath(s, ['/home/u']), true, s);
    }
    assert.equal(machinePath('<CONFIG_DIR>/gsd-core/workflows/x.md', ['/work']), false);
    // A container user without a home has `/`, and `>//` matches the prefixes.
    const machine = [ROOT, require('node:os').homedir(), require('node:os').tmpdir()].map((dir) => dir.split('\\').join('/')).filter((dir) => dir !== '/');
    const strings = (value) => {
      if (typeof value === 'string') return [value];
      if (value === null || typeof value !== 'object') return [];
      return Object.entries(value).flatMap(([key, inner]) => [key, ...strings(inner)]);
    };
    assert.deepEqual(strings(manifest).filter((s) => machinePath(s, machine)), []);
  });

  test('does not depend on HOME, a config-home or GSD_* variable, or the working directory', (t) => {
    // An installed capability cannot reach the plan: the generator passes no capability registry.
    const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
    const names = Object.values(runtimes).flatMap(({ runtime }) => [
      ...(runtime.configHome.env ?? []), ...(runtime.configHome.skillsHome?.env ?? []),
    ]);
    const dir = withTmp(t);
    const out = path.join(dir, 'm.json');
    const env = { ...isolatedEnv({ home: dir }), GSD_HOME: dir, GSD_AGENTS_DIR: dir, GSD_RELATIVE_INCLUDES: '1' };
    for (const name of [...names, 'APPDATA', 'KIMI_SHARE_DIR', 'KIMI_CODE_HOME']) env[name] = path.join(dir, name);
    const r = runGen(['--write', '--manifest-path', out], { cwd: dir, env });
    assert.equal(r.code, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(COMMITTED, 'utf8'));
  });
});

describe('path collisions', () => {
  const pair = () => JSON.parse(fs.readFileSync(path.join(FIXTURES, 'colliding-pair.json'), 'utf8'));
  const readSource = (source) => fs.readFileSync(path.join(FIXTURES, source));

  test('the colliding pair names the destination and both sources', () => {
    const problems = generator().findConflicts(pair(), { readSource });
    assert.deepEqual(kinds(problems), ['path_collision']);
    assert.equal(problems[0].subject, '<CONFIG_DIR>/agents/gsd-pair.md');
    assert.deepEqual(problems[0].files, ['pair-first.md', 'pair-second.md']);
  });

  test('a conflict writes nothing', (t) => {
    const out = path.join(withTmp(t), 'm.json');
    fs.writeFileSync(out, 'old\n');
    const { findConflicts, writeManifest } = generator();
    const report = writeManifest(out, { manifest: {}, problems: findConflicts(pair(), { readSource }) });
    assert.equal(report.ok, false);
    assert.equal(fs.readFileSync(out, 'utf8'), 'old\n');
  });

  test('equal bytes under one transform are one file', () => {
    const problems = generator().findConflicts([copy(), copy({ source: 'b' })], reader({ a: 'x', b: 'x' }));
    assert.deepEqual(problems, []);
  });

  test('another transform, or an entry that is not a copy, collides', () => {
    const { findConflicts } = generator();
    const same = reader({ a: 'x', b: 'x' });
    assert.deepEqual(kinds(findConflicts([copy(), copy({ source: 'b', transform: 'other' })], same)), ['path_collision']);
    assert.deepEqual(kinds(findConflicts([copy(), copy({ source: 'b', mode: 'generate' })], same)), ['path_collision']);
  });

  test('destinations that differ only in case or Unicode form collide', () => {
    const { findConflicts } = generator();
    const same = reader({ a: 'x' });
    for (const [first, second] of [['<CONFIG_DIR>/A.md', '<CONFIG_DIR>/a.md'], ['<CONFIG_DIR>/\u00e9.md', '<CONFIG_DIR>/e\u0301.md']]) {
      assert.deepEqual(kinds(findConflicts([copy({ dest: first }), copy({ dest: second })], same)), ['path_collision'], first);
    }
  });

  test('one destination in two cells is no collision', () => {
    const problems = generator().findConflicts(
      [copy(), copy({ cell: 'claude/local/full', source: 'b' })], reader({ a: 'x', b: 'y' }),
    );
    assert.deepEqual(problems, []);
  });

  test('a conflict in many cells is reported once, with the first cell and the count', () => {
    const entries = ['qwen/global/full', 'claude/global/full'].flatMap((cell) => [copy({ cell }), copy({ cell, source: 'b' })]);
    const problems = generator().findConflicts(entries, reader({ a: 'x', b: 'y' }));
    assert.equal(problems.length, 1);
    assert.equal(problems[0].cells, 2);
    assert.equal(problems[0].cell, 'claude/global/full');
  });
});

describe('one component, one registration', () => {
  test('--check and --write fail on a command and a skill over one workflow', (t) => {
    const plugin = path.join(FIXTURES, 'plugin-double', '.claude-plugin', 'plugin.json');
    const check = runGen(['--check', '--json', '--plugin-manifest', plugin]);
    assert.equal(check.code, 1, `stderr=${check.stderr}`);
    const { problems } = JSON.parse(check.stdout);
    assert.deepEqual(kinds(problems), ['duplicate_registration']);
    assert.deepEqual(problems[0].files, ['commands: commands/gsd/thing.md', 'skills: skills/gsd-thing/SKILL.md']);

    const out = path.join(withTmp(t), 'm.json');
    assert.equal(runGen(['--write', '--manifest-path', out, '--plugin-manifest', plugin]).code, 1);
    assert.equal(fs.existsSync(out), false);
  });

  test('an absent component key means the default directory is scanned', () => {
    const problems = pluginProblems(path.join(FIXTURES, 'plugin-default-commands', '.claude-plugin', 'plugin.json'));
    assert.deepEqual(kinds(problems), ['duplicate_registration']);
  });

  test('skills adds to the default skills/ directory', (t) => {
    const skill = '---\nname: gsd-thing\n---\n';
    const plugin = tmpPlugin(t, { commands: [], skills: './more/' }, {
      'skills/gsd-thing/SKILL.md': skill, 'more/gsd-thing/SKILL.md': skill,
    });
    assert.deepEqual(kinds(pluginProblems(plugin)), ['duplicate_registration']);
  });

  test('an empty array is no surface; a string, an array and ./ are read', (t) => {
    const files = { 'commands/gsd/thing.md': 'x\n', 'skills/gsd-thing/SKILL.md': '---\nname: gsd-thing\n---\n' };
    assert.deepEqual(pluginProblems(tmpPlugin(t, { commands: [], skills: './skills/' }, files)), []);
    for (const commands of ['./other/', ['./other/'], ['./other/unrelated.md']]) {
      const plugin = tmpPlugin(t, { commands, skills: ['./skills/'] }, { ...files, 'other/unrelated.md': 'x\n' });
      assert.deepEqual(pluginProblems(plugin), [], JSON.stringify(commands));
    }
  });

  test('a declared path that is missing or leaves the package is invalid', (t) => {
    for (const declared of ['./nowhere/', '../x', './../x', ROOT]) {
      const plugin = tmpPlugin(t, { commands: [declared], skills: [] });
      assert.deepEqual(kinds(pluginProblems(plugin)), ['invalid_component'], declared);
    }
  });

  test('agents takes files, not a directory', (t) => {
    const plugin = tmpPlugin(t, { agents: ['./agents/'] }, { 'agents/a.md': 'x\n' });
    assert.deepEqual(kinds(pluginProblems(plugin)), ['invalid_component']);
  });

  test('a default directory, a skill or a file that resolves outside the package is invalid', (t) => {
    const outside = writeTree(withTmp(t), { 'gsd-out/SKILL.md': '---\nname: gsd-out\n---\n', 'a.md': 'x\n' });
    const links = [['agents', outside], ['commands', outside], ['skills/gsd-out', path.join(outside, 'gsd-out')]];
    // A file link needs a privilege on Windows, and has no junction form.
    if (process.platform !== 'win32') {
      links.push(['agents/sub/a.md', path.join(outside, 'a.md')], ['commands/sub/a.md', path.join(outside, 'a.md')]);
    }
    for (const [link, target] of links) {
      const plugin = tmpPlugin(t, {});
      const at = path.join(path.dirname(path.dirname(plugin)), link);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      // A junction needs no privilege on Windows; elsewhere the type is ignored.
      fs.symlinkSync(target, at, 'junction');
      assert.deepEqual(kinds(pluginProblems(plugin)), ['invalid_component'], link);
    }
  });

  test('skills takes "."; an agent that is not .md and a command with both or neither field are invalid', (t) => {
    assert.deepEqual(pluginProblems(tmpPlugin(t, { skills: '.' }, { 'SKILL.md': '---\nname: gsd-root\n---\n' })), []);
    const files = { 'other/a.txt': 'x\n', 'other/c.md': 'x\n' };
    for (const manifest of [
      { agents: ['./other/a.txt'] },
      { commands: { c: { source: './other/c.md', content: 'x' } } },
      { commands: { c: {} } },
      { commands: { c: null } },
    ]) {
      assert.deepEqual(kinds(pluginProblems(tmpPlugin(t, manifest, files))), ['invalid_component'], JSON.stringify(manifest));
    }
    for (const c of [{ source: './other/c.md' }, { content: 'x' }]) {
      assert.deepEqual(pluginProblems(tmpPlugin(t, { commands: { c } }, files)), [], JSON.stringify(c));
    }
  });

  test('a plugin manifest that is not a JSON object is reported, without a stack trace', (t) => {
    for (const text of ['{', '[]', 'null']) {
      const r = runGen(['--check', '--json', '--plugin-manifest', tmpPlugin(t, text)]);
      assert.equal(r.code, 1, `${text}: ${r.stderr}`);
      assert.deepEqual(kinds(JSON.parse(r.stdout).problems), ['invalid_component'], text);
      assert.doesNotMatch(r.stderr, /\n\s+at /);
    }
  });

  const agent = (dest, content, cell = 'claude/global/full') => ({ cell, dest, mode: 'copy', transform: 'none', source: content });
  const duplicates = (entries) => generator().findDuplicateComponents(entries, { readSource: (content) => content });

  test('two agent files with one frontmatter name in one directory are a duplicate', () => {
    const problems = duplicates([
      agent('<CONFIG_DIR>/agents/a.md', '---\nname: gsd-x\n---\n'),
      agent('<CONFIG_DIR>/agents/b.md', '---\r\nname: "gsd-x"\r\n---\r\n'),
    ]);
    assert.deepEqual(kinds(problems), ['duplicate_registration']);
    assert.equal(problems[0].subject, 'gsd-x');
  });

  test('a compact rendering beside its canonical file counts on Claude only (#4782)', () => {
    const body = '---\nname: gsd-x\n---\n';
    const pair = (cell, ext) => [
      agent(`<CONFIG_DIR>/agents/gsd-x${ext}`, body, cell),
      agent(`<CONFIG_DIR>/agents/gsd-x.compact${ext}`, body, cell),
    ];
    assert.deepEqual(kinds(duplicates(pair('claude/local/full', '.md'))), ['duplicate_registration']);
    assert.deepEqual(duplicates(pair('codex/global/full', '.md')), []);
    assert.deepEqual(duplicates(pair('copilot/global/full', '.agent.md')), []);
  });

  test('a file without a name is known by its file name; two directories do not clash', () => {
    assert.deepEqual(duplicates([
      agent('<CONFIG_DIR>/agents/a.md', 'no frontmatter\n'),
      agent('<CONFIG_DIR>/agents/b.md', 'no frontmatter\n'),
      agent('<HOME>/other/agents/a.md', 'no frontmatter\n'),
    ]), []);
  });
});

describe('conflicts in the planned entries', () => {
  const meta = { configDir: '<HOME>/<CONFIG_DIR>', installs: true, includePrefix: { 'home-relative': 'x' } };
  const agent = (file) => ({ ...copy({ dest: `<CONFIG_DIR>/agents/${file}` }), name: 'gsd-twice', hash: file });
  const plan = () => ({
    cells: { 'claude/global': meta },
    entries: [
      ...JSON.parse(fs.readFileSync(path.join(FIXTURES, 'colliding-pair.json'), 'utf8'))
        .map((entry) => ({ ...entry, source: path.join(FIXTURES, entry.source) }))
        .map((entry) => ({ ...entry, hash: fs.readFileSync(entry.source, 'utf8') })),
      agent('one.md'), agent('two.md'),
    ],
  });

  test('come out of buildManifest and of checkReport', (t) => {
    const { buildManifest, checkReport } = generator();
    assert.deepEqual(kinds(buildManifest({ plan: plan() }).problems), ['path_collision', 'duplicate_registration']);
    const report = checkReport({ plan: plan(), manifestPath: path.join(withTmp(t), 'absent.json') });
    assert.deepEqual(kinds(report.problems), ['path_collision', 'duplicate_registration', 'missing']);
  });

  test('one source staged for many cells is one problem with a count', () => {
    const entries = ['claude/global/full', 'qwen/global/full', 'trae/global/full'].flatMap((cell) => [
      copy({ cell, source: '<staged>/a.md' }), copy({ cell, source: '<staged>/b.md', hash: 'b' }),
    ].map((entry) => ({ hash: 'a', ...entry })));
    const problems = generator().findConflicts(entries);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].cells, 3);
  });

  test('a later entry that drops the executable bit collides; one that adds it does not', () => {
    const { findConflicts } = generator();
    const same = reader({ a: 'x' });
    assert.deepEqual(findConflicts([copy(), copy({ executable: true })], same), []);
    assert.deepEqual(kinds(findConflicts([copy({ executable: true }), copy()], same)), ['path_collision']);
  });
});

describe('a manifest file that is not current', () => {
  const check = (t, text) => {
    const file = path.join(withTmp(t), 'm.json');
    if (text !== undefined) fs.writeFileSync(file, text);
    return generator().checkReport({ manifestPath: file });
  };

  test('missing and not JSON', (t) => {
    assert.deepEqual(kinds(check(t).problems), ['missing']);
    assert.deepEqual(kinds(check(t, '{').problems), ['invalid-json']);
  });

  test('stale names each differing path with one of its cells', (t) => {
    const { serialize } = generator();
    const manifest = committed();
    const removed = manifest.groups[0].paths.shift();
    manifest.groups[0].paths.push('<CONFIG_DIR>/zz-added.md');
    const report = check(t, serialize(manifest));
    assert.equal(report.ok, false);
    const [stale] = report.problems;
    assert.equal(stale.kind, 'stale');
    assert.deepEqual(stale.paths.map((p) => p.path).sort(), ['<CONFIG_DIR>/zz-added.md', removed].sort());
    for (const { cell } of stale.paths) assert.match(cell, /^[a-z-]+\/(global|local)\/(core|standard|full)/);
  });

  test('names at most 10 paths, then counts', (t) => {
    const { serialize } = generator();
    for (const extra of [10, 11]) {
      const manifest = committed();
      for (let i = 0; i < extra; i++) manifest.groups[0].paths.push(`<CONFIG_DIR>/zz-${i}.md`);
      const [stale] = check(t, serialize(manifest)).problems;
      assert.equal(stale.total, extra);
      assert.equal(stale.paths.length, 10);
    }
  });
});

describe('command line', () => {
  for (const args of [['--nope'], ['--write', '--check'], ['--manifest-path'], ['--plugin-manifest'], ['--plugin-manifest', '--check']]) {
    test(`${args.join(' ')} exits 2`, () => {
      assert.equal(runGen(args).code, 2);
    });
  }
});

describe('preconditions', () => {
  test('a library that is not compiled, or older than its source, is named', (t) => {
    const root = writeTree(withTmp(t), { 'src/a.cts': 'export const a = 1;\n' });
    const { libraryProblem } = generator();
    assert.ok(libraryProblem(root).includes('a.cjs'));
    writeTree(root, { 'gsd-core/bin/lib/a.cjs': 'stale\n' });
    fs.utimesSync(path.join(root, 'gsd-core', 'bin', 'lib', 'a.cjs'), new Date(0), new Date(0));
    assert.ok(libraryProblem(root).includes('older'));
  });

  test('a planned source that git does not track is named; `git add` is advised only where it works', (t) => {
    const { sourceProblem } = generator();
    const root = writeTree(withTmp(t), {
      'gsd-core/new.md': '', 'src/new.cts': '', 'gsd-core/bin/lib/new.cjs': '', 'gsd-core/bin/lib/leftover.cjs': '', 'hooks/dist/leftover.js': '',
    });
    for (const [rel, advice] of [
      ['gsd-core/new.md', 'git add gsd-core/new.md'],
      ['gsd-core/bin/lib/new.cjs', 'git add src/new.cts'],
      ['gsd-core/bin/lib/leftover.cjs', 'Remove it.'],
      ['hooks/dist/leftover.js', 'Remove it.'],
    ]) {
      const problem = sourceProblem([rel], root, new Set());
      assert.ok(problem.startsWith(`${rel} `), problem);
      assert.ok(problem.includes(advice), problem);
    }
  });

  test('a tracked source, or one the build makes from a tracked file, is listed', (t) => {
    const { HOOKS_TO_COPY } = require('../scripts/build-hooks.js');
    const tracked = ['gsd-core/VERSION', 'src/a.cts', `hooks/${HOOKS_TO_COPY[0]}`, 'hooks/lib/b.js'];
    const root = writeTree(withTmp(t), Object.fromEntries(tracked.map((rel) => [rel, ''])));
    const sources = ['gsd-core/VERSION', 'gsd-core/bin/lib/a.cjs', `hooks/dist/${HOOKS_TO_COPY[0]}`, 'hooks/dist/lib/b.js'];
    assert.equal(generator().sourceProblem(sources, root, new Set(tracked)), null);
  });

  test('build output whose tracked source was deleted, and not staged, is refused', (t) => {
    const root = writeTree(withTmp(t), { 'gsd-core/bin/lib/gone.cjs': '', 'hooks/dist/lib/gone.js': '' });
    const tracked = new Set(['src/gone.cts', 'hooks/lib/gone.js']);
    for (const rel of ['gsd-core/bin/lib/gone.cjs', 'hooks/dist/lib/gone.js']) {
      assert.ok(generator().sourceProblem([rel], root, tracked)?.includes('Remove it.'), rel);
    }
  });

  test('a file below the scratch directory is staged, even with the scratch inside the checkout', () => {
    const { classifySource } = generator();
    const root = path.resolve('/r/checkout');
    const scratch = path.join(root, 'tmp', 'scratch');
    const of = (file) => classifySource(file, scratch, root);
    assert.deepEqual(of(path.join(scratch, 'x1', 'agents', 'a.md')), { label: '<staged>/agents/a.md', inCheckout: false });
    assert.deepEqual(of(path.join(root, 'agents', 'a.md')), { label: 'agents/a.md', inCheckout: true });
    assert.deepEqual(of(path.join(root, 'tmp', 'a.md')), { label: 'tmp/a.md', inCheckout: true });
    assert.throws(() => of(path.resolve('/r/x1/a.md')), /neither staged nor in the checkout/);
  });

  test('a planned file that git does not track fails the run with exit 2', (t) => {
    // Git reads a copy of the index without one file: other tests install from this checkout, so
    // nothing is written into it.
    const index = path.join(withTmp(t), 'index');
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const safe = ['-c', `safe.directory=${ROOT.split('\\').join('/')}`];
    const git = (args, options) => execFileSync('git', [...safe, ...args], { cwd: ROOT, encoding: 'utf8', timeout: SEAM_DEFAULT_TIMEOUT_MS, ...options }).trim();
    fs.copyFileSync(path.resolve(ROOT, git(['rev-parse', '--git-path', 'index'])), index);
    git(['update-index', '--force-remove', 'gsd-core/workflows/execute-plan.md'], { env });
    const r = runGen(['--check'], { env });
    assert.equal(r.code, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.ok(r.stderr.includes('gsd-core/workflows/execute-plan.md'), r.stderr);
  });
});

describe('expandCell', () => {
  test('refuses a cell the manifest does not hold', () => {
    const { expandCell } = generator();
    const cell = { runtime: 'claude', scope: 'global', profile: 'full', prefixMode: 'home-relative' };
    for (const over of [{ runtime: 'nope' }, { profile: 'nope' }, { prefixMode: 'absolute' }]) {
      assert.throws(() => expandCell(committed(), { ...cell, ...over }), /no cell/, JSON.stringify(over));
    }
  });

  test('returns what was grouped, for any cells and paths', () => {
    const { toManifest, expandCell } = generator();
    const paths = fc.dictionary(
      fc.constantFrom('<CONFIG_DIR>/a', '<CONFIG_DIR>/b', '<HOME>/c', '<PROJECT_ROOT>/d'),
      fc.constantFrom(null, 'one', 'two'),
    );
    const meta = { configDir: '<HOME>/<CONFIG_DIR>', installs: true, includePrefix: { m: 'p' } };
    fc.assert(fc.property(fc.tuple(paths, paths, paths), (perProfile) => {
      const profiles = ['core', 'standard', 'full'];
      const entries = profiles.flatMap((profile, i) => Object.entries(perProfile[i])
        .map(([dest, condition]) => ({ cell: `r/global/${profile}`, dest, ...(condition === null ? {} : { condition }) })));
      const manifest = toManifest({ 'r/global': meta }, entries);
      profiles.forEach((profile, i) => {
        const got = expandCell(manifest, { runtime: 'r', scope: 'global', profile, prefixMode: 'm' });
        assert.deepEqual(Object.fromEntries(got.paths), { ...perProfile[i] });
      });
    }));
  });
});

describe('wiring', () => {
  test('lint:generated-sync checks the manifest and regen:derived writes it after the build', () => {
    const { scripts } = require('../package.json');
    const parts = (name) => scripts[name].split('&&').map((part) => part.trim());
    assert.ok(parts('lint:generated-sync').includes('node scripts/gen-install-manifest.cjs --check'));
    const regen = parts('regen:derived');
    const write = regen.findIndex((part) => /gen-install-manifest\.cjs --write|gen:install-manifest/.test(part));
    assert.ok(write > regen.indexOf('npm run build'), scripts['regen:derived']);
  });
});

// What each condition of the plan amounts to on the fresh install the fixtures are walked from.
const HOLDS_ON_FRESH_INSTALL = {
  'agents-md-writable': true,
  'antigravity-hook-to-register': true,
  'codex-hooks-feature-enabled': true,
  'hooks-staged-and-marker-not-foreign': true,
  'instructions-template-present': true,
  'marker-not-foreign': true,
  'mcp-config-parseable': true,
  'no-jsonc-config': true,
  'not-test-mode': true,
  'settings-file-parseable': true,
  'jsonc-config-present': false,
  'legacy-commands-gsd-dev-preferences-nonempty': false,
  'legacy-dev-preferences-not-migrated': false,
  'shared-settings-hold-gsd-entries': false,
  'user-dev-preferences-present': false,
  'user-file-present': false,
  'windows-and-codex-hooks-feature-enabled': false,
};

// Where a runtime installs beside its config dir. The walk does not cover these.
const OUTSIDE_THE_WALK = {
  cline: ['<HOME>/.agents/AGENTS.md'],
  codex: ['<HOME>/.agents/skills/'],
  kimi: ['<HOME>/.kimi/'],
};
// The user store every global install but Claude's writes its defaults to.
const USER_STORE = '<HOME>/.gsd/';

describe('the manifest against the walked install-tree fixtures', () => {
  for (const { name, runtime, scope } of MANIFEST_FAMILIES) {
    test(name, () => {
      const { expandCell } = generator();
      const manifest = committed();
      const prefixMode = scope === 'global' ? 'home-relative' : 'absolute';
      const { paths } = expandCell(manifest, { runtime, scope, profile: 'full', prefixMode });
      const walkRoots = ['<CONFIG_DIR>', ...extraEmitRootsFor(runtime, scope, '<HOME>')]
        .map((root) => `${root.split('\\').join('/')}/`);

      const planned = new Set();
      const named = OUTSIDE_THE_WALK[runtime] ?? [];
      const reached = new Set();
      for (const [dest, condition] of paths) {
        if (condition !== null) {
          assert.ok(Object.hasOwn(HOLDS_ON_FRESH_INSTALL, condition), `unknown condition ${condition} on ${dest}`);
          if (!HOLDS_ON_FRESH_INSTALL[condition]) continue;
        }
        const root = walkRoots.find((candidate) => dest.startsWith(candidate));
        if (root === undefined) {
          const outside = [USER_STORE, ...named].find((candidate) => dest.startsWith(candidate));
          assert.ok(outside !== undefined, `${dest} lies outside the walked roots and the named ones`);
          reached.add(outside);
        }
        if (root !== undefined && !isExcludedFromInstallWalk(dest.slice(root.length))) {
          planned.add(dest.slice(root.length));
        }
      }
      const walked = JSON.parse(fs.readFileSync(path.join(INSTALL_TREES, `${name}.json`), 'utf8'));
      assert.deepEqual([...planned].sort(), [...walked].sort());
      // Only a global install writes outside its config dir.
      if (scope === 'global') assert.deepEqual(named.filter((root) => !reached.has(root)), [], 'a named root nothing is planned into');
    });
  }
});
