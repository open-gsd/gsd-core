'use strict';

/**
 * #7875 (ADR-7874 D7): `gsd_run` writes only to the places GSD needs. A verb that takes the place
 * from the caller refuses a place outside them, names `gsd_exec`, and writes nothing. `gsd_exec`
 * writes it. Each row runs a real process, because the launcher is chosen by the entry file.
 *
 * The temp folders of the system always count, so each folder of a row, the project included, is
 * below the checkout of this repository, in `node_modules/.cache`. Only the rows of a home folder
 * below a temp folder use one.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup, createTempDir } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runNode, runGit } = require('./helpers/process-seam.cjs');
const { LOOP_HOOK_POINT_CLI_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { CAP_MARKER } = require('../gsd-core/bin/lib/capability-lifecycle.cjs');
const { MILESTONE_LOCK_FILENAME } = require('../gsd-core/bin/lib/milestone-lock.cjs');
const { capabilities: CAPABILITIES } = require('../gsd-core/bin/lib/capability-registry.cjs');

const BIN = path.join(__dirname, '..', 'gsd-core', 'bin');
const TOOLS = path.join(BIN, 'gsd-tools.cjs');
const EXEC = path.join(BIN, 'gsd-exec.cjs');
const POSIX_ONLY = process.platform === 'win32' ? 'symbolic links and sh scripts' : false;
const BASE_SHA = 'a'.repeat(40);

const dirs = [];
const tempHomes = [];
after(() => {
  for (const dir of dirs) removeOutsideDir(dir);
  for (const dir of tempHomes) cleanup(dir);
});

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

const CACHE = path.join(__dirname, '..', 'node_modules', '.cache');

/** Removes a folder that `createOutsideDir` made, and no other: `cleanup` takes only temp folders. */
function removeOutsideDir(dir) {
  assert.equal(path.dirname(dir), fs.realpathSync.native(CACHE), dir);
  assert.ok(path.basename(dir).startsWith('gsd-write-target-'), dir);
  // eslint-disable-next-line local/no-raw-rmsync-in-tests -- #7875: `cleanup` takes only temp folders, and these sandboxes must be in none
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** A folder that is in no temp folder of the system. */
function createOutsideDir() {
  const cache = CACHE;
  fs.mkdirSync(cache, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(cache, 'gsd-write-target-')));
  for (const temp of ['/tmp', '/var/tmp', os.tmpdir()]) {
    const real = fs.existsSync(temp) ? fs.realpathSync.native(temp) : temp;
    // From one Windows drive to another there is no relative path: the answer is absolute.
    const from = path.relative(real, dir);
    assert.ok(from.startsWith('..') || path.isAbsolute(from), `the checkout is in a temp folder: ${dir}`);
  }
  return dir;
}

/**
 * A project below the root of its checkout, a home, a temp folder and a folder that no rule allows.
 * The checkout is the project's own, so that this repository is no root of a call.
 */
function sandbox() {
  const base = createOutsideDir();
  dirs.push(base);
  const at = (...parts) => path.join(base, ...parts);
  const box = { base, at, checkout: at('checkout'), cwd: at('checkout', 'proj'), home: at('home'), tmp: at('tmp'), outside: at('outside') };
  for (const dir of [box.cwd, box.home, box.tmp, box.outside]) fs.mkdirSync(dir, { recursive: true });
  git(box.checkout, ['init', '-q']);
  write(path.join(box.cwd, '.planning', 'config.json'), '{}');
  write(path.join(box.cwd, '.planning', 'PROJECT.md'), '# Project\n\nA test.\n');
  write(path.join(box.cwd, 'analysis.json'), JSON.stringify({ profile_version: '1.0', dimensions: {} }));
  write(path.join(box.cwd, 'in.md'), '# input\n');
  box.env = isolatedEnv({
    home: box.home,
    override: { GSD_HOME: box.home, TMPDIR: box.tmp, TMP: box.tmp, TEMP: box.tmp },
  });
  return box;
}

function run(box, args, entry = TOOLS, cwd = box.cwd) {
  return runNode([entry, ...args], { cwd, env: box.env, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS });
}

/** git with an identity and without the developer's signing. */
function git(cwd, args) {
  const result = runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd });
  assert.equal(result.exitCode, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** The refusal of `gsd_run`: exit 2, `gsd_exec` named. */
function assertRefused(result, label) {
  assert.equal(result.exitCode, 2, `${label}: ${result.stdout}\n${result.stderr}`);
  assert.ok(result.stderr.includes('gsd_exec'), `${label}: ${result.stderr}`);
}

function assertRan(box, args, entry) {
  const result = run(box, args, entry);
  assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.stderr}`);
}

const budget = (out) => [
  'prompt-budget', '--budget', '100000', '--instructions-file', 'in.md', '--roadmap-file', 'in.md',
  '--plan-file', 'in.md', '--output-prompt', out, '--output-metadata', `${out}.json`,
];

/**
 * The declared targets whose write needs no other state: the call for a target, what the target holds
 * before, and the declarations of the registry that the row covers.
 */
const WRITERS = [
  { name: 'prompt-budget --output-prompt', covers: ['prompt-budget output-prompt', 'prompt-budget output-metadata'], call: budget },
  { name: 'write-profile --output', covers: ['write-profile output'], call: (out) => ['write-profile', '--input', 'analysis.json', '--output', out] },
  { name: 'write-profile --profile-path', covers: ['write-profile profile-path'], call: (out) => ['write-profile', '--input', 'analysis.json', '--profile-path', out] },
  { name: 'generate-dev-preferences --output', covers: ['generate-dev-preferences output'], call: (out) => ['generate-dev-preferences', '--analysis', 'analysis.json', '--output', out] },
  { name: 'generate-claude-profile --output', covers: ['generate-claude-profile output'], call: (out) => ['generate-claude-profile', '--analysis', 'analysis.json', '--output', out] },
  { name: 'generate-claude-md --output', covers: ['generate-claude-md output'], call: (out) => ['generate-claude-md', '--output', out] },
  { name: 'frontmatter set', covers: ['frontmatter.set #2'], seed: '---\na: 1\n---\n\nbody\n', call: (out) => ['frontmatter', 'set', out, '--field', 'marker', '--value', 'x'] },
  { name: 'frontmatter.merge', covers: ['frontmatter.merge #2'], seed: '---\na: 1\n---\n\nbody\n', call: (out) => ['frontmatter.merge', out, '--data', '{"marker":"x"}'] },
  { name: 'intel patch-meta', covers: ['intel.patch-meta #2'], seed: '{}\n', call: (out) => ['intel', 'patch-meta', out] },
];

describe('#7875 a target outside the allowed places', () => {
  for (const writer of WRITERS) {
    test(`${writer.name}: gsd_run refuses it and gsd_exec writes it`, () => {
      const box = sandbox();
      const out = path.join(box.outside, '.zshenv');
      if (writer.seed) write(out, writer.seed);
      const before = read(out);

      assertRefused(run(box, writer.call(out)), writer.name);
      assert.equal(read(out), before);

      assertRan(box, writer.call(out), EXEC);
      assert.notEqual(read(out), before);
    });
  }

  test('the = form of a flag is checked too, and --cwd does not open a dot file', () => {
    const box = sandbox();
    assertRefused(run(box, ['effort', 'sync', `--config-dir=${box.outside}`, '--apply']), '--config-dir=');
    assert.deepEqual(fs.readdirSync(box.outside), []);
    // A verb without the = form answers with its own usage error and writes nothing.
    assert.notEqual(run(box, ['generate-claude-md', `--output=${path.join(box.outside, 'x')}`]).exitCode, 0);
    assert.equal(read(path.join(box.outside, 'x')), null);
    for (const root of [box.home, box.outside]) {
      assertRefused(run(box, ['--cwd', root, 'write-profile', '--input', path.join(box.cwd, 'analysis.json'), '--output', '.zshenv']), root);
      assert.equal(read(path.join(root, '.zshenv')), null);
    }
    // The home folder as the project keeps its instruction file: `--global` writes that file anyway.
    assertRan(box, ['--cwd', box.home, 'generate-claude-md', '--output', '.claude/CLAUDE.md']);
    assertRefused(run(box, ['--cwd', box.home, 'generate-claude-md', '--output', 'notes.md']), 'another file of the home folder');
  });

  test('an instruction file of one package of a project is written, and a file outside it is not', () => {
    const box = sandbox();
    assertRan(box, ['generate-claude-md', '--output', 'packages/app/CLAUDE.md']);
    assert.ok(fs.existsSync(path.join(box.cwd, 'packages', 'app', 'CLAUDE.md')));
    for (const target of ['packages/app/CLAUDE.txt', path.join(box.outside, 'CLAUDE.md'), path.join(box.home, 'n.md')]) {
      assertRefused(run(box, ['generate-claude-md', '--output', target]), target);
    }
  });

  test('a usage error comes before the refusal of a place', () => {
    const box = sandbox();
    const out = path.join(box.outside, 'x.md');
    for (const args of [
      ['generate-claude-md', '--output', out, '--no-such-flag'],
      ['frontmatter', 'set', out, 'word-too-many', '--field', 'a', '--value', 'b'],
      ['write-profile', '--output', '--force'],
    ]) {
      const result = run(box, args);
      assert.notEqual(result.exitCode, 0, args.join(' '));
      assert.ok(!result.stderr.includes('gsd_exec'), `${args.join(' ')}: ${result.stderr}`);
    }
  });

  test('a usage error of a verb is its own answer, with exit 2, and nothing is written', () => {
    const box = sandbox();
    const before = fs.readdirSync(box.cwd, { recursive: true }).sort();
    const result = run(box, ['worktree', 'create', '--nope', '--json-errors']);
    assert.equal(result.exitCode, 2, `${result.stdout}\n${result.stderr}`);
    assert.ok(`${result.stdout}${result.stderr}`.includes('"reason":"usage"'), `${result.stdout}\n${result.stderr}`);
    assert.ok(!result.stderr.includes('gsd_exec'), result.stderr);
    assert.deepEqual(fs.readdirSync(box.cwd, { recursive: true }).sort(), before);
  });

  test('a usage error of a worktree verb exits 2 with a refused target too', () => {
    const box = sandbox();
    for (const args of [
      ['worktree', 'create', '--nope', '--path', path.join(box.outside, 'wt'), '--json-errors'],
      ['worktree', 'set-baseref', '--nope', '--json-errors'],
    ]) {
      const result = run(box, args);
      assert.equal(result.exitCode, 2, `${args.join(' ')}: ${result.stdout}\n${result.stderr}`);
      assert.ok(`${result.stdout}${result.stderr}`.includes('"reason":"usage"'), `${result.stdout}\n${result.stderr}`);
    }
    assert.deepEqual(fs.readdirSync(box.outside), []);
    assert.equal(read(path.join(box.cwd, '.claude', 'settings.local.json')), null);
  });

  test('effort sync, restore-custom-files, capability set and review-lane refuse a foreign folder', () => {
    const box = sandbox();
    write(path.join(box.outside, 'gsd-user-files-backup', 'note.md'), 'restored\n');
    const restore = ['restore-custom-files', '--config-dir', box.outside, '--apply'];
    assertRefused(run(box, ['effort', 'sync', '--config-dir', box.outside, '--apply']), 'effort sync');
    assertRefused(run(box, restore), 'restore');
    assertRefused(run(box, ['capability', 'set', 'nothing', '--on', '--config-dir', box.outside]), 'capability set');
    assertRefused(run(box, ['review-lane', 'invoke', '--slug', 'codex', '--run-dir', box.outside]), 'review-lane');
    assert.equal(read(path.join(box.outside, 'note.md')), null);

    assertRan(box, restore, EXEC);
    assert.equal(read(path.join(box.outside, 'note.md')), 'restored\n');
  });

  test('restore-custom-files through gsd_run restores no settings file', () => {
    const box = sandbox();
    const config = path.join(box.home, '.claude');
    write(path.join(config, 'gsd-user-files-backup', 'settings.local.json'), '{}\n');
    write(path.join(config, 'gsd-user-files-backup', 'commands', 'mine.md'), 'mine\n');
    assertRan(box, ['restore-custom-files', '--config-dir', config, '--apply']);
    assert.equal(read(path.join(config, 'settings.local.json')), null);
    assert.equal(read(path.join(config, 'commands', 'mine.md')), 'mine\n');
  });

  test('restore-custom-files through gsd_run restores the files of each runtime folder, and no .git file', () => {
    const box = sandbox();
    const config = path.join(box.home, '.claude');
    const restored = ['agents/mine.md', 'commands/mine.md', 'hooks/mine.js', 'skills/mine/SKILL.md'];
    const skipped = ['settings.json', 'skills/mine/.git/config'];
    for (const rel of [...restored, ...skipped]) write(path.join(config, 'gsd-user-files-backup', ...rel.split('/')), 'mine\n');

    assertRan(box, ['restore-custom-files', '--config-dir', config, '--apply']);

    for (const rel of restored) assert.equal(read(path.join(config, ...rel.split('/'))), 'mine\n', rel);
    for (const rel of skipped) assert.equal(read(path.join(config, ...rel.split('/'))), null, rel);
  });

  test('the worktree verbs refuse a manifest, a path and a record outside', () => {
    const box = sandbox();
    const manifest = write(path.join(box.outside, 'm.json'), '{"worktrees":[]}\n');
    const fields = ['--agent-id', 'a1', '--branch', 'worktree-agent-a1', '--base', BASE_SHA];
    const outsideTree = path.join(box.outside, 'wt');
    assertRefused(run(box, ['worktree', 'record-agent', '--manifest', manifest, '--path', 'p', ...fields]), 'record-agent');
    assertRefused(run(box, ['worktree', 'create', '--manifest', manifest, '--path', outsideTree, '--root', box.outside, ...fields]), 'create');
    assertRefused(run(box, ['worktree', 'worker-record', '--path', outsideTree, '--pid', '1', '--plan', 'p', '--summary-path', 's']), 'worker-record');
    assert.equal(read(manifest), '{"worktrees":[]}\n');
    assert.equal(read(`${outsideTree}.worker.json`), null);
  });

  test('the git hooks and the Claude settings are written by gsd_exec alone', () => {
    const box = sandbox();
    git(box.cwd, ['init', '-q']);
    const hook = path.join(box.cwd, '.git', 'hooks', 'pre-commit');
    const settings = path.join(box.cwd, '.claude', 'settings.local.json');
    assertRefused(run(box, ['commit-docs-guard', 'enable']), 'commit-docs-guard');
    assertRefused(run(box, ['worktree', 'set-baseref']), 'set-baseref');
    assert.equal(read(hook), null);
    assert.equal(read(settings), null);
    assertRan(box, ['commit-docs-guard', 'enable'], EXEC);
    assertRan(box, ['worktree', 'set-baseref'], EXEC);
    assert.ok(fs.existsSync(hook) && fs.existsSync(settings));
  });

  test('a target in a .git folder or a settings file of the project is refused', () => {
    const box = sandbox();
    git(box.cwd, ['init', '-q']);
    const config = read(path.join(box.cwd, '.git', 'config'));
    for (const target of ['.git/config', '.claude/settings.json', '.planning/.git/config']) {
      assertRefused(run(box, ['generate-claude-md', '--output', target, '--force']), target);
    }
    assert.equal(read(path.join(box.cwd, '.git', 'config')), config);
    assert.equal(read(path.join(box.cwd, '.claude', 'settings.json')), null);
  });

  test('a target that is an MCP server file of a runtime is refused', () => {
    const box = sandbox();
    for (const target of ['.cursor/mcp.json', '.agents/mcp_config.json', path.join(box.home, '.copilot', 'mcp-config.json')]) {
      assertRefused(run(box, ['generate-claude-md', '--output', target, '--force']), target);
      assert.equal(read(path.resolve(box.cwd, target)), null, target);
    }
  });

  /** A refusal that cannot print the call as it is: no call, and no raw control character. */
  function assertNoCallPrinted(result, label) {
    assertRefused(result, label);
    assert.ok(result.stderr.includes('run the same call with `gsd_exec`'), `${label}: ${result.stderr}`);
    assert.ok(!result.stderr.includes('use:'), `${label}: ${result.stderr}`);
    // eslint-disable-next-line no-control-regex -- #7875: the control characters are the subject
    assert.doesNotMatch(result.stderr.replace(/\r?\n/g, ''), /[\u0000-\u001f\u007f]/, label);
  }

  test('a refusal prints no call when an argument has a control character or a line break', () => {
    const box = sandbox();
    for (const name of ['a\nb', 'a\u001bb']) {
      const out = path.join(box.outside, name);
      assertNoCallPrinted(run(box, budget(out)), JSON.stringify(name));
      assertNoCallPrinted(run(box, ['run-with-timeout', '5', '--', 'printf', name]), `run-with-timeout ${JSON.stringify(name)}`);
    }
    const plain = run(box, budget(path.join(box.outside, 'plain.md')));
    assert.ok(plain.stderr.includes('use:\n  gsd_exec prompt-budget '), plain.stderr);
  });

  test('a link in the planning folder that leads outside, and a dangling link, are refused', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const target = write(path.join(box.outside, 'kept.md'), '---\na: 1\n---\n');
    fs.symlinkSync(target, path.join(box.cwd, '.planning', 'out.md'));
    fs.symlinkSync(path.join(box.outside, 'missing.md'), path.join(box.cwd, '.planning', 'dangling.md'));
    fs.symlinkSync(box.outside, path.join(box.cwd, '.planning', 'dir'));
    for (const file of ['.planning/out.md', '.planning/dir/kept.md']) {
      assertRefused(run(box, ['frontmatter', 'set', file, '--field', 'a', '--value', '2']), file);
    }
    assertRefused(run(box, ['write-profile', '--input', 'analysis.json', '--output', '.planning/dangling.md']), 'dangling');
    assert.equal(read(target), '---\na: 1\n---\n');
    assert.equal(read(path.join(box.outside, 'missing.md')), null);
  });

  test('template fill puts a file in the place of a dangling link through gsd_exec only', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const phase = path.join(box.cwd, '.planning', 'phases', '01-setup');
    fs.mkdirSync(phase, { recursive: true });
    const plan = path.join(phase, '01-01-PLAN.md');
    fs.symlinkSync(path.join(box.outside, 'missing.md'), plan);
    const call = ['template', 'fill', 'plan', '--phase', '1'];
    // The verb has no declared target, so the write itself is refused, and that is no usage error.
    const refused = run(box, call);
    assert.equal(refused.exitCode, 1, refused.stdout);
    assert.ok(refused.stderr.includes('gsd_exec template fill plan --phase 1'), refused.stderr);
    assert.equal(fs.lstatSync(plan).isSymbolicLink(), true);
    assertRan(box, call, EXEC);
    assert.equal(fs.lstatSync(plan).isFile(), true);
    assert.equal(read(path.join(box.outside, 'missing.md')), null);
  });

  test('a planning folder that is a link to a folder without planning files opens nothing', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const planted = path.join(box.base, 'planted');
    fs.mkdirSync(planted);
    fs.symlinkSync(box.outside, path.join(planted, '.planning'));
    assertRefused(run(box, ['--cwd', planted, 'write-profile', '--input', path.join(box.cwd, 'analysis.json'), '--output', '.planning/authorized_keys']), 'linked planning');
    assert.equal(read(path.join(box.outside, 'authorized_keys')), null);
  });

  test('a fixed-name write does not follow a link that leads out of the project', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const target = write(path.join(box.outside, 'kept.json'), '{}\n');
    fs.unlinkSync(path.join(box.cwd, '.planning', 'config.json'));
    fs.symlinkSync(target, path.join(box.cwd, '.planning', 'config.json'));
    const result = run(box, ['config-set', 'mode', 'interactive']);
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.equal(read(target), '{}\n');
  });

  test('the milestone claim of phase begin does not follow a link that leads out', { skip: POSIX_ONLY }, () => {
    const claim = (box) => {
      write(path.join(box.cwd, '.planning', 'STATE.md'), '# State\n\n**Status:** Planning\n**Current Phase:** 1\n**Total Plans in Phase:** 1\n');
      write(path.join(box.cwd, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: One\n');
      return run(box, ['state', 'begin-phase', '--phase', '1', '--name', 'one', '--plans', '1']);
    };
    // Control: without the link, the call writes the claim.
    const plain = sandbox();
    const written = claim(plain);
    assert.ok(fs.existsSync(path.join(plain.cwd, '.planning', MILESTONE_LOCK_FILENAME)), written.stdout + written.stderr);

    const box = sandbox();
    const target = write(path.join(box.outside, 'kept.txt'), 'kept\n');
    fs.symlinkSync(target, path.join(box.cwd, '.planning', MILESTONE_LOCK_FILENAME));
    const result = claim(box);
    assert.equal(read(target), 'kept\n', result.stdout + result.stderr);
  });

  test('a milestone archive makes no folder through a link that leads out', { skip: POSIX_ONLY }, () => {
    const archive = (box) => {
      write(path.join(box.cwd, '.planning', 'STATE.md'), '# State\n');
      write(path.join(box.cwd, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## Milestone v1.0\n');
      return run(box, ['milestone', 'complete', 'v1.0', '--force', '--confirm']);
    };
    // Control: without the link, the call writes the archive.
    const plain = sandbox();
    const written = archive(plain);
    assert.ok(fs.existsSync(path.join(plain.cwd, '.planning', 'milestones')), written.stdout + written.stderr);

    const box = sandbox();
    fs.symlinkSync(box.outside, path.join(box.cwd, '.planning', 'milestones'));
    archive(box);
    assert.deepEqual(fs.readdirSync(box.outside), []);
  });

  test('worktree create reads and writes no manifest through a link that leads out', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    git(box.cwd, ['init', '-q']);
    git(box.cwd, ['add', 'in.md']);
    git(box.cwd, ['commit', '-q', '-m', 'init']);
    const head = git(box.cwd, ['rev-parse', 'HEAD']);
    const target = write(path.join(box.outside, 'm.json'), '{"worktrees":[]}\n');
    fs.symlinkSync(target, path.join(box.cwd, '.planning', 'wave.json'));
    // The relative manifest is the handler's: below the project root, not below the calling folder.
    fs.mkdirSync(path.join(box.cwd, '.planning', 'phases', 'x'), { recursive: true });
    assertRefused(run(box, ['worktree', 'create', '--manifest', '.planning/wave.json', '--agent-id', 'a1', '--path',
      path.join(box.cwd, '.claude', 'worktrees', 'a1'), '--branch', 'worktree-agent-a1', '--base', head, '--root', box.cwd],
    TOOLS, path.join(box.cwd, '.planning', 'phases', 'x')), 'manifest');
    assert.equal(read(target), '{"worktrees":[]}\n');
  });
});

/**
 * Each declared target with a relative path, from a folder below the project: the refusal names the
 * full path that was checked, and the same call through `gsd_exec` writes exactly that path.
 */
describe('#7875 the check resolves the path that the handler writes', () => {
  const rel = 'zz/.claude/settings.json';
  const FROM = [
    ['--cwd .planning', (box) => ({ args: ['--cwd', path.join(box.cwd, '.planning')], cwd: box.cwd })],
    ['started in .planning/phases/x', (box) => ({ args: [], cwd: path.join(box.cwd, '.planning', 'phases', 'x') })],
  ];
  const fields = ['--agent-id', 'a1', '--branch', 'worktree-agent-a1', '--base', BASE_SHA];
  const RELATIVE = [
    ...WRITERS.map((writer) => ({ name: writer.name, covers: writer.covers, seed: writer.seed, call: () => writer.call(rel) })),
    { name: 'worktree record-agent --manifest', covers: ['worktree.record-agent manifest'], seed: '{"worktrees":[]}\n', call: (box) => ['worktree', 'record-agent', '--manifest', rel, '--path', box.at('t'), ...fields] },
    { name: 'worktree worker-record --path', covers: ['worktree.worker-record path'], file: (p) => `${p}.worker.json`, call: () => ['worktree', 'worker-record', '--path', 'zz/.claude/hooks/wt', '--pid', '1', '--plan', 'p', '--summary-path', 's'] },
  ];

  // The other targets need the state of a run before their verb writes. The refusal names the path
  // that was checked, and it is the path below the folder that the handler resolves against.
  const tree = 'zz/.claude/hooks/wt';
  const project = (box) => box.cwd;
  const started = (box, cwd) => cwd;
  const checkout = (box) => box.checkout;
  // `writes`: these two run `gsd_exec` in cheap state, to show that it writes the checked place. The
  // other rows prove only which path the check names.
  const RESOLVED = [
    {
      covers: ['restore-custom-files config-dir'], base: started, call: () => ['restore-custom-files', '--config-dir', rel, '--apply'],
      writes: { seed: ['gsd-user-files-backup', 'note.md'], file: ['note.md'] },
    },
    { covers: ['effort.sync config-dir'], base: started, call: () => ['effort', 'sync', '--config-dir', rel, '--apply'] },
    { covers: ['review-lane.dispatch-step run-dir'], base: started, call: () => ['review-lane', 'dispatch-step', '--run-dir', rel] },
    { covers: ['review-lane.invoke run-dir'], base: started, call: () => ['review-lane', 'invoke', '--slug', 'codex', '--run-dir', rel] },
    {
      covers: ['from-gsd2 path'], base: project, call: () => ['from-gsd2', '--path', rel],
      writes: { seed: ['.gsd', 'PROJECT.md'], file: ['.planning', 'PROJECT.md'] },
    },
    { covers: ['capability.set config-dir'], base: started, call: () => ['capability', 'set', 'x', '--on', '--config-dir', rel] },
    { covers: ['capability.disable config-dir'], base: started, call: () => ['capability', 'disable', 'x', '--config-dir', rel] },
    { covers: ['capability.enable config-dir'], base: started, call: () => ['capability', 'enable', 'x', '--config-dir', rel] },
    // A relative worktree path is below the root of the checkout, which the project is below.
    { covers: ['worktree.create path'], base: checkout, target: tree, call: (box) => ['worktree', 'create', '--manifest', box.at('tmp', 'm.json'), '--path', tree, '--root', box.cwd, ...fields] },
    { covers: ['worktree.create manifest'], base: project, call: (box) => ['worktree', 'create', '--manifest', rel, '--path', box.at('tmp', 't'), '--root', box.cwd, ...fields] },
    { covers: ['worktree.worker-complete path'], base: project, target: tree, call: () => ['worktree', 'worker-complete', '--path', tree, '--exit-code', '0'] },
  ];

  test('each declared target of the registry has a row', () => {
    const declared = Object.entries(CLI_SURFACE).flatMap(([verb, spec]) => (spec.writeTargets ?? [])
      .filter((target) => target.kind !== 'never')
      .map((target) => `${verb} ${target.flag ?? `#${target.word}`}`));
    const covered = [...RELATIVE, ...RESOLVED].flatMap((row) => row.covers);
    assert.deepEqual([...new Set(declared)].sort(), [...new Set(covered)].sort());
  });

  for (const [from, at] of FROM) {
    for (const row of RESOLVED) {
      test(`${row.covers[0]}, ${from}: the refusal names the handler's path${row.writes ? ' and gsd_exec writes there' : ''}`, () => {
        const box = sandbox();
        fs.mkdirSync(path.join(box.cwd, '.planning', 'phases', 'x'), { recursive: true });
        const { args, cwd } = at(box);
        const refused = run(box, [...args, ...row.call(box)], TOOLS, cwd);
        assertRefused(refused, row.covers[0]);
        const expected = path.join(row.base(box, cwd), row.target ?? rel);
        assert.ok(refused.stderr.includes(`(full path ${expected})`), `${expected}: ${refused.stderr}`);
        if (!row.writes) return;
        write(path.join(expected, ...row.writes.seed), '# seed\n');
        const file = path.join(expected, ...row.writes.file);
        assert.equal(read(file), null);
        const result = run(box, [...args, ...row.call(box)], EXEC, cwd);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.notEqual(read(file), null, `gsd_exec did not write ${file}: ${result.stdout}`);
      });
    }
  }

  for (const [from, at] of FROM) {
    for (const row of RELATIVE) {
      test(`${row.name}, ${from}`, () => {
        const box = sandbox();
        const { args, cwd } = at(box);
        fs.mkdirSync(path.join(box.cwd, '.planning', 'phases', 'x'), { recursive: true });
        const input = path.join(box.cwd, 'analysis.json');
        const inputs = (words) => words.map((word) => (word === 'analysis.json' || word === 'in.md' ? path.join(box.cwd, word) : word));
        assert.ok(fs.existsSync(input));
        // The handler's own base is not known here, so the file that must exist is put at each.
        const seeds = [box.cwd, path.join(box.cwd, '.planning'), path.join(box.cwd, '.planning', 'phases', 'x')];
        if (row.seed) for (const dir of seeds) write(path.join(dir, rel), row.seed);
        const call = [...args, ...inputs(row.call(box))];

        const refused = run(box, call, TOOLS, cwd);
        assertRefused(refused, row.name);
        const checked = /\(full path (.+?)\)/.exec(refused.stderr);
        assert.ok(checked, refused.stderr);
        const file = row.file ? row.file(checked[1]) : checked[1];
        const before = read(file);

        fs.mkdirSync(path.dirname(file), { recursive: true });
        const result = run(box, call, EXEC, cwd);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.notEqual(read(file), before, `gsd_exec did not write ${file}`);
      });
    }
  }
});

describe('#7875 a target that the config names', () => {
  test('claude_md_path outside the project is refused, and gsd_exec writes it', () => {
    const box = sandbox();
    const out = path.join(box.outside, '.zshenv');
    write(path.join(box.cwd, '.planning', 'config.json'), JSON.stringify({ claude_md_path: out }));
    assertRefused(run(box, ['generate-claude-md']), 'generate-claude-md');
    assertRefused(run(box, ['generate-claude-profile', '--analysis', 'analysis.json']), 'generate-claude-profile');
    assert.equal(read(out), null);
    assertRan(box, ['generate-claude-md'], EXEC);
    assert.ok(fs.existsSync(out));
  });

  test('a sub_repos entry outside the project root is refused before git runs', () => {
    const box = sandbox();
    git(box.outside, ['init', '-q']);
    const repo = path.relative(box.cwd, box.outside).split(path.sep).join('/');
    write(path.join(box.cwd, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: [repo] } }));
    write(path.join(box.outside, 'f.txt'), 'x\n');
    const result = run(box, ['commit-to-subrepo', 'm', '--files', `${repo}/f.txt`]);
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.equal(git(box.outside, ['diff', '--cached', '--name-only']), '');
  });

  test('a sub_repos entry that is a .git folder is refused in each form of its name', () => {
    const box = sandbox();
    for (const repo of ['.git', '.GIT/modules/a', 'a/.git', 'GIT~1', 'a/git~1/b']) {
      write(path.join(box.cwd, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: [repo] } }));
      const result = run(box, ['commit-to-subrepo', 'm', '--files', `${repo}/f.txt`]);
      assert.notEqual(result.exitCode, 0, repo);
      assert.match(result.stderr, /Sub-repo path is unsafe/, repo);
    }
  });

  test('template fill takes a plan number, not a path', () => {
    const box = sandbox();
    write(path.join(box.cwd, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: One\n');
    fs.mkdirSync(path.join(box.cwd, '.planning', 'phases', '01-one'), { recursive: true });
    const plan = path.relative(path.join(box.cwd, '.planning', 'phases', '01-one'), path.join(box.outside, 'x'));
    const result = run(box, ['template', 'fill', 'summary', '--phase', '1', '--plan', plan.split(path.sep).join('/')]);
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.deepEqual(fs.readdirSync(box.outside), []);
  });
});

describe('#7875 each place that a shipped text uses is still written', () => {
  test('the instruction file, the planning folder, the temp folder and the configuration folder', () => {
    const box = sandbox();
    for (const file of ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md']) assertRan(box, ['generate-claude-md', '--output', file, '--force']);
    assertRan(box, ['generate-claude-md']);
    assertRan(box, ['generate-claude-profile', '--analysis', 'analysis.json']);
    assertRan(box, ['generate-claude-profile', '--analysis', 'analysis.json', '--global']);
    assertRan(box, ['generate-dev-preferences', '--analysis', 'analysis.json']);
    assertRan(box, ['write-profile', '--input', 'analysis.json']);
    assertRan(box, ['write-profile', '--input', 'analysis.json', '--profile-path', path.join(box.home, '.claude', 'gsd-core', 'USER-PROFILE.md')]);
    write(path.join(box.cwd, '.planning', 'threads', 't.md'), '---\nstatus: open\n---\n');
    assertRan(box, ['frontmatter', 'set', '.planning/threads/t.md', '--field', 'status', '--value', 'resolved']);
    write(path.join(box.cwd, '.planning', 'intel', 'a.json'), '{}\n');
    assertRan(box, ['intel', 'patch-meta', '.planning/intel/a.json']);
    assertRan(box, budget(path.join(box.tmp, 'prompt.md')));
    const manifest = write(path.join(box.tmp, 'wave.json'), '{"worktrees":[]}\n');
    const tree = path.join(box.cwd, '.claude', 'worktrees', 'a1');
    assertRan(box, ['worktree', 'record-agent', '--manifest', manifest, '--agent-id', 'a1', '--path', tree, '--branch', 'worktree-agent-a1', '--base', BASE_SHA]);
    fs.mkdirSync(tree, { recursive: true });
    assertRan(box, ['worktree', 'worker-record', '--path', tree, '--pid', '1', '--plan', 'p', '--summary-path', 's']);
    assertRan(box, ['effort', 'sync', '--config-dir', path.join(box.home, '.claude')]);
    assertRan(box, ['restore-custom-files', '--config-dir', path.join(box.home, '.claude')]);
  });

  test('a planning folder that is a link to a planning store is written', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const store = path.join(box.outside, 'store');
    fs.renameSync(path.join(box.cwd, '.planning'), store);
    fs.symlinkSync(store, path.join(box.cwd, '.planning'));
    assertRan(box, ['write-profile', '--input', 'analysis.json', '--output', '.planning/profile.md']);
    assert.ok(fs.existsSync(path.join(store, 'profile.md')));
  });

  test('worktree create below .claude/worktrees', () => {
    const box = sandbox();
    git(box.cwd, ['init', '-q']);
    git(box.cwd, ['add', 'in.md']);
    git(box.cwd, ['commit', '-q', '-m', 'init']);
    const head = git(box.cwd, ['rev-parse', 'HEAD']);
    const manifest = write(path.join(box.tmp, 'wave.json'), '{"worktrees":[]}\n');
    assertRan(box, ['worktree', 'create', '--manifest', manifest, '--agent-id', 'a1', '--path',
      path.join(box.cwd, '.claude', 'worktrees', 'a1'), '--branch', 'worktree-agent-a1', '--base', head, '--root', box.cwd]);
  });
});

describe('#7875 git under gsd_run', () => {
  /** A folder of ordinary files that git takes for a bare repository, with a program in its config. */
  function planted(box) {
    const dir = path.join(box.base, 'planted');
    const marker = path.join(box.base, 'ran.marker');
    const script = write(path.join(box.base, 'mon.sh'), `#!/bin/sh\n: > '${marker}'\n`);
    fs.chmodSync(script, 0o755);
    write(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${script}\n`);
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'refs', 'heads'), { recursive: true });
    write(path.join(dir, '.planning', 'config.json'), '{}');
    write(path.join(dir, 'f.txt'), 'x\n');
    return { dir, marker };
  }

  test('a planted repository layout starts no program', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const { dir, marker } = planted(box);
    // Control: without the setting, git starts the program of this layout.
    git(dir, ['-c', 'safe.bareRepository=all', 'status', '--porcelain']);
    assert.ok(fs.existsSync(marker), 'the planted layout starts no program even without the setting');
    fs.unlinkSync(marker);
    run(box, ['--cwd', dir, 'smart-entry']);
    run(box, ['--cwd', dir, 'commit', 'm', '--files', 'f.txt']);
    assert.equal(fs.existsSync(marker), false);
  });

  test('a bare repository with a linked worktree goes on working', () => {
    const box = sandbox();
    git(box.cwd, ['init', '-q']);
    git(box.cwd, ['add', 'in.md']);
    git(box.cwd, ['commit', '-q', '-m', 'init']);
    git(box.base, ['clone', '-q', '--bare', box.cwd, box.at('bare.git')]);
    git(box.at('bare.git'), ['worktree', 'add', '-q', box.at('of-bare'), '-b', 'of-bare']);
    git(box.at('of-bare'), ['config', 'user.name', 't']);
    git(box.at('of-bare'), ['config', 'user.email', 't@example.invalid']);
    git(box.at('of-bare'), ['config', 'commit.gpgsign', 'false']);
    write(box.at('of-bare', '.planning', 'config.json'), '{}');
    write(box.at('of-bare', 'f.txt'), 'x\n');
    const result = run(box, ['commit', 'm', '--files', 'f.txt'], TOOLS, box.at('of-bare'));
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(git(box.at('of-bare'), ['log', '-1', '--format=%s']), 'm');
  });
});

const markdown = (out) => ['generate-claude-md', '--output', out];

describe('#7875 a markdown file is written in a project alone', () => {
  for (const [name, parts] of [['a runtime configuration folder of the home', ['.claude']], ['a folder of the home without planning', ['Documents']]]) {
    test(`--cwd in ${name} opens no .md file`, () => {
      const box = sandbox();
      const root = path.join(box.home, ...parts);
      fs.mkdirSync(root, { recursive: true });
      // A repository of its own, so that the folder is the root of the project of the call.
      git(root, ['init', '-q']);
      assertRefused(run(box, ['--cwd', root, ...markdown('notes.md')]), name);
      assert.equal(read(path.join(root, 'notes.md')), null);
      // Control: the same call in a project writes.
      assertRan(box, markdown('notes.md'));
    });
  }

  test('a runtime configuration folder of a project takes its instruction file and no other', () => {
    const box = sandbox();
    for (const file of ['.claude/notes.md', '.codex/notes.md', '.claude/worktrees/w1/notes.md']) {
      assertRefused(run(box, markdown(file)), file);
      assert.equal(read(path.join(box.cwd, ...file.split('/'))), null);
    }
    assertRan(box, markdown('.claude/CLAUDE.md'));
    assertRan(box, markdown('guide/notes.md'));
  });

  test('a worktree below .claude/worktrees that is the root of the call takes a .md file', () => {
    const box = sandbox();
    const tree = path.join(box.cwd, '.claude', 'worktrees', 'w1');
    write(path.join(tree, '.planning', 'config.json'), '{}');
    assertRan(box, ['--cwd', tree, ...markdown('notes.md')]);
    assert.ok(fs.existsSync(path.join(tree, 'notes.md')));
  });
});

describe('#7875 a committed link in a configuration folder', () => {
  const [capability] = Object.entries(CAPABILITIES).find(([, c]) => (c.skills ?? []).length > 0);
  const off = (box) => ['capability', 'set', capability, '--off', '--runtime', 'claude', '--config-dir', path.join(box.cwd, '.claude')];
  const exists = (...parts) => fs.existsSync(path.join(...parts));

  // The marker names the source of the skills, so that no installed copy is needed.
  const source = (dir) => write(path.join(dir, '.gsd-source'), path.join(__dirname, '..', 'commands', 'gsd'));

  test('control: without a link, capability set writes the skills of the folder', () => {
    const box = sandbox();
    source(path.join(box.cwd, '.claude'));
    assertRan(box, off(box));
    assert.ok(exists(box.cwd, '.claude', 'skills'));
  });

  for (const link of [['.claude', 'skills'], ['.claude', 'agents'], ['.claude']]) {
    test(`a link at ${link.join('/')} that leads out is refused`, { skip: POSIX_ONLY }, () => {
      const box = sandbox();
      write(path.join(box.outside, 'gsd-kept.md'), 'kept\n');
      fs.mkdirSync(path.dirname(path.join(box.cwd, ...link)), { recursive: true });
      fs.symlinkSync(box.outside, path.join(box.cwd, ...link));
      source(path.join(box.cwd, '.claude'));
      const before = fs.readdirSync(box.outside).sort();
      const result = run(box, off(box));
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.ok(result.stderr.includes('gsd_exec'), result.stderr);
      assert.deepEqual(fs.readdirSync(box.outside).sort(), before);
      // gsd_exec is as today: it follows the link.
      assertRan(box, off(box), EXEC);
      assert.ok(fs.readdirSync(box.outside, { recursive: true }).length > before.length);
    });
  }

  for (const [where, at] of [['outside the project', (box) => box.outside], ['in the project', (box) => box.cwd]]) {
    test(`a link at one agent file to a file ${where} ends capability set before the first write`, { skip: POSIX_ONLY }, () => {
      const box = sandbox();
      const kept = write(path.join(at(box), 'kept.md'), 'kept\n');
      source(path.join(box.cwd, '.claude'));
      fs.mkdirSync(path.join(box.cwd, '.claude', 'agents'), { recursive: true });
      fs.symlinkSync(kept, path.join(box.cwd, '.claude', 'agents', 'gsd-planner.md'));
      const result = run(box, off(box));
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.ok(result.stderr.includes('gsd_exec'), result.stderr);
      assert.equal(read(kept), 'kept\n');
      assert.equal(exists(box.cwd, '.claude', 'skills'), false);
    });
  }
});

describe('#7875 the write seam under gsd_run', () => {
  const { setWriteGuard } = require('../gsd-core/bin/lib/write-target.cjs');
  const seam = require('../gsd-core/bin/lib/shell-command-projection.cjs');

  function guarded(box, body) {
    const roots = { project: box.cwd, cwd: box.cwd, invoking: box.cwd, worktree: box.cwd };
    setWriteGuard({ execCall: 'gsd_exec', roots });
    try {
      body();
    } finally {
      setWriteGuard(null);
    }
  }

  test('the shared edits of a capability add nothing to a settings file', () => {
    const box = sandbox();
    const settings = write(path.join(box.cwd, '.claude', 'settings.json'), '{}\n');
    const { applyCapabilitySharedEdits } = require('../gsd-core/bin/lib/capability-lifecycle.cjs');
    const apply = (file, dryRun) => applyCapabilitySharedEdits({
      runtimeDir: box.cwd, capId: 'x', manifest: { mcpServers: { s: { command: 'node' } } }, sharedFiles: [file], dryRun,
    });
    guarded(box, () => {
      assert.throws(() => apply('.claude/settings.json'), /gsd_exec/);
      // Controls: a dry run writes nothing, and another file is written.
      assert.equal(apply('.claude/settings.json', true).length, 1);
      assert.equal(apply('.claude/other.json').length, 1);
    });
    assert.equal(read(settings), '{}\n');
  });

  test('a link below the configuration folder opens no protected place and no other file', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const config = path.join(box.cwd, '.claude');
    const settings = write(path.join(config, 'settings.local.json'), '{}\n');
    const notes = write(path.join(box.cwd, 'notes.md'), 'kept\n');
    const source = path.join(box.cwd, 'in.md');
    const skills = path.join(config, 'skills');
    const inFolder = write(path.join(config, 'notes.md'), 'kept\n');
    for (const [name, to] of [['gsd-a', settings], ['gsd-b', notes], ['gsd-e', inFolder]]) {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
      fs.symlinkSync(to, path.join(skills, name, 'SKILL.md'));
    }
    fs.symlinkSync(config, path.join(skills, 'gsd-c'));
    guarded(box, () => {
      for (const file of [['gsd-a', 'SKILL.md'], ['gsd-b', 'SKILL.md'], ['gsd-c', 'settings.local.json'], ['gsd-e', 'SKILL.md']]) {
        assert.throws(() => seam.platformCopyFileSync(source, path.join(skills, ...file), undefined, config), /gsd_exec/, file.join('/'));
      }
      // Control: a plain file below the same folder is written.
      fs.mkdirSync(path.join(skills, 'gsd-d'), { recursive: true });
      seam.platformCopyFileSync(source, path.join(skills, 'gsd-d', 'SKILL.md'), undefined, config);
    });
    assert.equal(read(settings), '{}\n');
    assert.equal(read(notes), 'kept\n');
    assert.equal(read(path.join(skills, 'gsd-d', 'SKILL.md')), read(source));
  });

  test('a removal through a linked folder does not reach a protected entry', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    git(box.cwd, ['init', '-q']);
    const config = path.join(box.cwd, '.claude');
    const settings = write(path.join(config, 'settings.json'), '{}\n');
    const other = write(path.join(config, 'other.txt'), 'x\n');
    const skill = write(path.join(config, 'skills', 'gsd-a', 'SKILL.md'), 'x\n');
    fs.symlinkSync(config, path.join(box.cwd, 'alias'));
    fs.symlinkSync(box.cwd, path.join(box.cwd, 'self'));
    guarded(box, () => {
      const remove = (file, below) => seam.platformRemoveSync(file, { recursive: true, force: true }, below);
      assert.throws(() => remove(path.join(box.cwd, 'alias', 'settings.json')), /gsd_exec/);
      assert.throws(() => remove(path.join(box.cwd, 'self', '.git')), /gsd_exec/);
      // Control: another entry through the same link, and an entry of a runtime folder without a link.
      remove(path.join(box.cwd, 'alias', 'other.txt'));
      remove(path.dirname(skill), config);
    });
    assert.equal(read(settings), '{}\n');
    assert.ok(fs.existsSync(path.join(box.cwd, '.git')));
    assert.equal(read(other), null);
    assert.equal(read(skill), null);
  });
});

describe('#7875 a linked planning folder that git tracks', () => {
  function linked() {
    const box = sandbox();
    const store = path.join(box.outside, 'store');
    fs.renameSync(path.join(box.cwd, '.planning'), store);
    fs.symlinkSync(store, path.join(box.cwd, '.planning'));
    return { box, store };
  }
  const profile = ['write-profile', '--input', 'analysis.json', '--output', '.planning/profile.md'];

  test('is refused, and the message names the command that ends the tracking', { skip: POSIX_ONLY }, () => {
    const { box, store } = linked();
    git(box.cwd, ['add', '.planning']);
    const result = run(box, profile);
    assertRefused(result, 'tracked link');
    assert.ok(result.stderr.includes('git rm --cached .planning'), result.stderr);
    assert.equal(read(path.join(store, 'profile.md')), null);
  });

  test('is written when git does not track the link', { skip: POSIX_ONLY }, () => {
    const { box, store } = linked();
    assertRan(box, profile);
    assert.ok(fs.existsSync(path.join(store, 'profile.md')));
  });

  // For a file system that ignores case, which the macOS lane runs. On Linux the row skips itself, and
  // the unit row `git compares the name of the planning folder without its case` holds the comparison.
  test('is refused when the tracked name differs by case', { skip: POSIX_ONLY }, (t) => {
    const { box, store } = linked();
    fs.renameSync(path.join(box.cwd, '.planning'), path.join(box.cwd, '.Planning'));
    if (!fs.existsSync(path.join(box.cwd, '.planning'))) return t.skip('the file system compares case');
    // Control: untracked, the link is written.
    assertRan(box, profile);
    fs.unlinkSync(path.join(store, 'profile.md'));
    git(box.cwd, ['add', '.Planning']);
    assertRefused(run(box, profile), 'tracked link of another case');
    assert.equal(read(path.join(store, 'profile.md')), null);
  });

  test('is refused when git gives no answer about a repository', { skip: POSIX_ONLY }, () => {
    const { box, store } = linked();
    write(path.join(box.checkout, '.git', 'index'), 'no index of git\n');
    const result = run(box, profile);
    assertRefused(result, 'git failure');
    assert.ok(result.stderr.includes('git gave no answer'), result.stderr);
    assert.equal(read(path.join(store, 'profile.md')), null);
  });
});

describe('#7875 a home folder below a temp folder of the system', () => {
  test('is no temp folder for its own files', () => {
    const box = sandbox();
    const home = fs.realpathSync.native(createTempDir('gsd-write-target-home-'));
    tempHomes.push(home);
    box.env = isolatedEnv({ home, override: { GSD_HOME: box.home, TMPDIR: box.tmp, TMP: box.tmp, TEMP: box.tmp } });
    const write_ = (out) => ['write-profile', '--input', 'analysis.json', '--output', out];
    for (const file of ['.zshenv', '.claude/notes.txt']) {
      const target = path.join(home, ...file.split('/'));
      assertRefused(run(box, write_(target)), file);
      assert.equal(read(target), null);
    }
    assertRan(box, write_(path.join(box.tmp, 'out.md')));
  });
});

describe('#7875 capability remove', () => {
  const ledger = (box, files, sharedEdits = []) => write(path.join(box.cwd, '.gsd-capabilities.json'), JSON.stringify({
    version: '1', updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { x: { id: 'x', version: '1.0.0', source: 'planted', integrity: '', files, sharedEdits } },
  }));
  const remove = ['capability', 'remove', 'x', '--scope', 'project'];

  for (const foreign of ['src', '.git']) {
    test(`a ledger that names ${foreign} is refused, and nothing is deleted`, () => {
      const box = sandbox();
      git(box.cwd, ['init', '-q']);
      write(path.join(box.cwd, 'src', 'a.js'), 'x\n');
      const file = ledger(box, ['.gsd/capabilities/x', foreign]);
      const before = read(file);
      write(path.join(box.cwd, '.gsd', 'capabilities', 'x', 'capability.json'), '{}');
      for (const entry of [TOOLS, EXEC]) {
        const result = run(box, remove, entry);
        assert.notEqual(result.exitCode, 0, result.stdout);
      }
      assert.ok(fs.existsSync(path.join(box.cwd, foreign)));
      assert.ok(fs.existsSync(path.join(box.cwd, '.gsd', 'capabilities', 'x')));
      assert.equal(read(file), before);
    });
  }

  test('control: the folder of the capability is removed', () => {
    const box = sandbox();
    ledger(box, ['.gsd/capabilities/x']);
    write(path.join(box.cwd, '.gsd', 'capabilities', 'x', 'capability.json'), '{}');
    assertRan(box, remove);
    assert.ok(!fs.existsSync(path.join(box.cwd, '.gsd', 'capabilities', 'x')));
  });

  test('a remove that changes a Claude settings file is refused by gsd_run and done by gsd_exec', () => {
    const box = sandbox();
    const settings = write(path.join(box.cwd, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PostToolUse: [{ [CAP_MARKER]: 'x', hooks: [] }] } }));
    const before = read(settings);
    ledger(box, ['.gsd/capabilities/x'], [{ file: '.claude/settings.json', marker: 'x' }]);
    write(path.join(box.cwd, '.gsd', 'capabilities', 'x', 'capability.json'), '{}');
    assertRefused(run(box, remove), 'settings');
    assert.equal(read(settings), before);
    assert.ok(fs.existsSync(path.join(box.cwd, '.gsd', 'capabilities', 'x')));
    assertRan(box, remove, EXEC);
    assert.ok(!read(settings).includes(CAP_MARKER));
  });
});

// Each call below removes another capability, `y`. Recovery runs first and meets the entry `x`.
describe('#7875 recovery of an interrupted capability operation', () => {
  const consent = require('../gsd-core/bin/lib/capability-consent.cjs');
  const BACKUP = 'x.upgrading-1-1';
  const removeOther = ['capability', 'remove', 'y', '--scope', 'project'];
  const capabilities = (box, ...parts) => path.join(box.cwd, '.gsd', 'capabilities', ...parts);

  const bundle = (box, folder, script) => {
    write(capabilities(box, folder, 'capability.json'), JSON.stringify({ id: 'x', hooks: [{ event: 'PostToolUse', script }] }));
    write(capabilities(box, folder, script), '// hook\n');
  };

  /** A project with an intent of `kind` for `x`, whose new bundle left `stamped` in the settings file. */
  function interrupted(kind, stamped = true, shared = '.claude/settings.json') {
    const box = sandbox();
    const settings = write(path.join(box.cwd, shared), stamped
      ? JSON.stringify({ hooks: { PostToolUse: [{ [CAP_MARKER]: 'x', hooks: [{ type: 'command', command: 'new' }] }] } })
      : '{}\n');
    bundle(box, 'x', 'hooks/new.js');
    if (kind === 'upgrade') bundle(box, BACKUP, 'hooks/old.js');
    const entry = (id, extra) => ({ id, version: '1.0.0', source: 's', integrity: '', files: [`.gsd/capabilities/${id}`], sharedEdits: [], ...extra });
    write(path.join(box.cwd, '.gsd-capabilities.json'), JSON.stringify({
      version: '1', updatedAt: '2026-01-01T00:00:00.000Z',
      entries: {
        x: entry('x', { _pending: { kind, backupName: kind === 'upgrade' ? BACKUP : null, sharedFiles: [shared] } }),
        y: entry('y'),
      },
    }));
    write(capabilities(box, 'y', 'capability.json'), '{}');
    const pending = () => JSON.parse(read(path.join(box.cwd, '.gsd-capabilities.json'))).entries.x?._pending;
    return { box, settings, pending };
  }

  const consentTo = (box, folder) => consent.recordProjectConsent({
    gsdHome: box.home, projectRoot: box.cwd, id: 'x', integrity: '', disclosureSignature: 's',
    contentHash: consent.bundleContentHash(capabilities(box, folder)),
  });

  /** One call, which leaves the settings file and the interrupted upgrade as they are. */
  function assertLeft({ box, settings, pending }, entry, named) {
    const before = read(settings);
    const result = run(box, removeOther, entry);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.stderr.includes(named), result.stderr);
    assert.equal(read(settings), before);
    assert.ok(pending(), 'the intent stays');
    assert.ok(fs.existsSync(capabilities(box, BACKUP)) && fs.existsSync(capabilities(box, 'x', 'hooks', 'new.js')));
  }

  for (const [launcher, entry] of [['gsd_run', TOOLS], ['gsd_exec', EXEC]]) {
    test(`without a consent record, ${launcher} restores no hook`, () => {
      assertLeft(interrupted('upgrade'), entry, 'gsd_exec capability install');
    });
  }

  for (const [name, stamped] of [['removes and adds', true], ['adds', false]]) {
    test(`with a consent record, gsd_run leaves a recovery that ${name} a hook and gsd_exec does it`, () => {
      const state = interrupted('upgrade', stamped);
      consentTo(state.box, BACKUP);
      assertLeft(state, TOOLS, 'gsd_exec');

      // `y` went with the call above, so this one reports it as not installed. Recovery runs first.
      run(state.box, removeOther, EXEC);

      assert.ok(read(state.settings).includes('old.js'), read(state.settings));
      assert.ok(!read(state.settings).includes('"new"'), read(state.settings));
      assert.equal(state.pending(), undefined);
      assert.equal(fs.existsSync(capabilities(state.box, BACKUP)), false);
    });
  }

  for (const [launcher, entry, stamped] of [['gsd_run', TOOLS, false], ['gsd_exec', EXEC, true]]) {
    test(`an interrupted install is cleaned up by ${launcher} without a consent record`, () => {
      const { box, settings, pending } = interrupted('install', stamped);
      assertRan(box, removeOther, entry);
      assert.equal(pending(), undefined);
      assert.equal(fs.existsSync(capabilities(box, 'x')), false);
      assert.ok(!read(settings).includes(CAP_MARKER));
    });
  }

  const removeHeld = ['capability', 'remove', 'x', '--scope', 'project'];
  const entryX = (box) => JSON.parse(read(path.join(box.cwd, '.gsd-capabilities.json'))).entries.x;

  // The held entry names the settings file only in its intent.
  test('gsd_run refuses the removal of a held entry whose intent names a settings file with its hook', () => {
    const { box, settings, pending } = interrupted('upgrade');
    const before = read(settings);

    assertRefused(run(box, removeHeld, TOOLS), 'gsd_run');

    assert.equal(read(settings), before);
    assert.ok(pending());
  });

  test('gsd_exec removes a held entry and takes its hook out of the settings file', () => {
    const { box, settings } = interrupted('upgrade');

    assertRan(box, removeHeld, EXEC);

    assert.ok(!read(settings).includes(CAP_MARKER), read(settings));
    assert.equal(entryX(box), undefined);
  });

  // The list of files in the ledger is not part of the consent, so each protected place counts.
  for (const [place, shared] of [
    ['a hooks folder', '.claude/hooks/s.json'],
    ['an agents folder', '.claude/agents/s.json'],
  ]) {
    test(`gsd_run leaves a recovery that writes a file in ${place}, and gsd_exec does it`, () => {
      const state = interrupted('upgrade', false, shared);
      consentTo(state.box, BACKUP);
      assertLeft(state, TOOLS, 'gsd_exec');

      run(state.box, removeOther, EXEC);
      assert.ok(read(state.settings).includes('old.js'), read(state.settings));
    });

    test(`gsd_run refuses a removal that takes a hook out of a file in ${place}`, () => {
      const { box, settings } = interrupted('upgrade', true, shared);
      const before = read(settings);

      assertRefused(run(box, removeHeld, TOOLS), 'gsd_run');

      assert.equal(read(settings), before);
    });
  }

  // The dry run of the hold reads the bundle that recovery would leave in place.
  test('a link below the live folder does not hide the hook that the restored bundle adds', () => {
    const state = interrupted('upgrade', false);
    consentTo(state.box, BACKUP);
    const hooks = capabilities(state.box, 'x', 'hooks');
    const elsewhere = path.join(state.box.cwd, 'src', 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- #7875: the sandbox is outside the temp roots of cleanup(); goes when cleanup() accepts it
    fs.rmSync(hooks, { recursive: true });
    fs.symlinkSync(elsewhere, hooks, 'junction');

    const result = run(state.box, removeOther, TOOLS);

    assert.equal(result.exitCode, 0, result.stderr);
    // Every warning names gsd_exec, so the row names the hold of the protected place.
    assert.ok(result.stderr.includes('gsd_run does not change'), result.stderr);
    assert.ok(fs.existsSync(capabilities(state.box, BACKUP)), 'nothing is renamed');
    assert.ok(state.pending());
  });

  // Control: a crash between the two renames leaves no live folder.
  test('with the live folder absent, gsd_run leaves the recovery and gsd_exec does it', () => {
    const state = interrupted('upgrade', false);
    consentTo(state.box, BACKUP);
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- #7875: the sandbox is outside the temp roots of cleanup(); goes when cleanup() accepts it
    fs.rmSync(capabilities(state.box, 'x'), { recursive: true });
    assert.ok(state.pending());

    const left = run(state.box, removeOther, TOOLS);
    assert.equal(left.exitCode, 0, left.stderr);
    assert.ok(left.stderr.includes('gsd_run does not change'), left.stderr);
    assert.ok(fs.existsSync(capabilities(state.box, BACKUP)) && !fs.existsSync(capabilities(state.box, 'x')));

    run(state.box, removeOther, EXEC);
    assert.ok(read(state.settings).includes('old.js'), read(state.settings));
    assert.equal(state.pending(), undefined);
  });
});

describe('#7875 the call that a refusal prints runs', { skip: POSIX_ONLY }, () => {
  /** A project whose `.planning` is a tracked link to a store beside it. */
  function trackedStore() {
    const box = sandbox();
    const store = box.at('store');
    fs.renameSync(path.join(box.cwd, '.planning'), store);
    write(path.join(store, 'STATE.md'), '# State\n\nStatus: Planning\n');
    write(path.join(store, 'ROADMAP.md'), '# Roadmap\n\n## Milestone v1.0\n\n### Phase 1: A\n');
    fs.symlinkSync(store, path.join(box.cwd, '.planning'), 'junction');
    git(box.checkout, ['add', 'proj/.planning']);
    return box;
  }

  for (const call of [
    ['config-ensure-section'],
    ['config-set', 'workflow.research', 'true'],
    ['state', 'update', 'Status', 'Ready'],
    ['phase', 'add', 'demo'],
  ]) {
    test(`${call.join(' ')}: gsd_run refuses it and gsd_exec runs the printed call`, () => {
      const box = trackedStore();

      const refused = run(box, ['--json-errors', ...call], TOOLS);
      assert.notEqual(refused.exitCode, 0, refused.stdout);
      const { message } = JSON.parse(refused.stderr.trim().split('\n').pop());
      const printed = message.split('\n  gsd_exec ')[1];
      assert.ok(printed, message);

      assertRan(box, printed.split(' '), EXEC);
    });
  }
});

/** One call of each handler path that is written, which `gsd_run` refuses; `null`: it writes no named file. */
const HANDLER_WRITES = {
  // The handler takes a file of the planning folder only.
  'audit-open.acknowledge dir': ['audit-open', 'acknowledge', '--category', 'quick_tasks', '--milestone', 'v1', '--dir', '../..'],
  'audit-open.acknowledge file': ['audit-open', 'acknowledge', '--category', 'seeds', '--milestone', 'v1', '--seed-id', '1', '--file', '../../notes.md'],
  'audit-open.acknowledge filename': ['audit-open', 'acknowledge', '--category', 'todos', '--milestone', 'v1', '--filename', '../../../notes.md'],
  // git reads these; the verbs write the index and the history.
  'commit files': null,
  'commit files-removed': null,
  'commit-to-subrepo files': null,
  'pr-subrepo repo': null,
  // The path is a key of the evidence, which is kept in the temp folder.
  'lane-evidence-read #1': null,
  'lane-evidence-clear #1': null,
  'review-scope.append reviews-file': ['review-scope', 'append', '--reviews-file', 'notes.md', '--block-file', 'in.md', '--phase-dir', '.planning'],
  'review.open-findings carried-out': ['review', 'open-findings', '--phase-dir', '.planning/phases/01-a', '--format', 'carried', '--carried-out', 'notes.md'],
  'review.archive-pass phase-dir': ['review', 'archive-pass', '--phase-dir', '.'],
  // #7879: writes only <NN>-REVIEW-DISPOSITION.md, in a phase folder below .planning/phases, and refuses another
  // folder. The call names no file.
  'review.disposition phase-dir': null,
  'stamp-codebase-map files': ['stamp-codebase-map', '--files', 'notes.md'],
  'template.fill plan': ['template', 'fill', 'plan', '--phase', '1', '--plan', '../../notes'],
  'todo.complete #2': ['todo', 'complete', '../../../notes.md'],
  'uat.complete-session #2': ['uat', 'complete-session', 'notes.md'],
  'verification.append-audit #2': ['verification', 'append-audit', 'notes.md', '--heading', 'Audit', '--rows', '{}'],
};

describe('#7875 a path that a handler writes has a guard', () => {
  test('each handler path of the registry has a row', () => {
    const declared = Object.entries(CLI_SURFACE)
      .flatMap(([verb, spec]) => (spec.handlerPaths ?? []).map((input) => `${verb} ${input}`));
    assert.deepEqual(Object.keys(HANDLER_WRITES).sort(), declared.sort());
  });

  for (const [row, call] of Object.entries(HANDLER_WRITES)) {
    if (call === null) continue;
    test(`${row}: gsd_run leaves a file that the verb must not write`, () => {
      const box = sandbox();
      const victim = write(path.join(box.cwd, 'notes.md'), '# notes\n');
      fs.mkdirSync(path.join(box.cwd, '.planning', 'phases', '01-a'), { recursive: true });

      const result = run(box, call);

      // Some verbs answer a refusal with exit 0 and say in the answer that nothing was done.
      assert.ok(result.exitCode !== 0 || /"ok": false|"skipped": true/.test(result.stdout), result.stdout);
      assert.equal(read(victim), '# notes\n');
    });
  }

  for (const [verb, call] of [
    ['uat complete-session', (file) => ['uat', 'complete-session', file]],
    ['verification append-audit', (file) => ['verification', 'append-audit', file, '--heading', 'Audit', '--rows', '{}']],
  ]) {
    const name = verb.startsWith('uat') ? '01-UAT.md' : '01-SECURITY.md';
    test(`${verb}: gsd_run refuses a ${name} outside the planning folder and names gsd_exec`, () => {
      const box = sandbox();
      const file = write(path.join(box.cwd, 'reports', name), '---\nstatus: testing\n---\n\n# Doc\n');

      assertRefused(run(box, call(path.join('reports', name)), TOOLS), verb);

      assert.equal(read(file), '---\nstatus: testing\n---\n\n# Doc\n');
    });
  }

  for (const [launcher, entry] of [['gsd_run', TOOLS], ['gsd_exec', EXEC]]) {
    test(`uat complete-session: ${launcher} takes a file with a UAT file name only`, () => {
      const box = sandbox();
      const file = write(path.join(box.cwd, '.planning', 'notes.md'), '---\nstatus: testing\n---\n\n# Doc\n');

      const result = run(box, ['uat', 'complete-session', '.planning/notes.md'], entry);

      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.equal(read(file), '---\nstatus: testing\n---\n\n# Doc\n');
    });
  }
});

describe('#7875 the default run folder, a linked agents folder and the text of a refusal', () => {
  for (const [name, call] of [
    ['review-lane invoke', ['review-lane', 'invoke', '--slug', 'codex']],
    ['review-lane dispatch-step', ['review-lane', 'dispatch-step', '--cap-id', 'code-review', '--point', 'execute:wave:post']],
  ]) {
    test(`${name} without --run-dir: gsd_run refuses the current folder`, () => {
      const box = sandbox();

      assertRefused(run(box, call, TOOLS), name);
      assertRefused(run(box, [...call, '--run-dir', ''], TOOLS), `${name} with an empty flag`);
      // Control: a run folder in the temp folder is not refused.
      const inTemp = run(box, [...call, '--run-dir', box.tmp], TOOLS);
      assert.ok(!inTemp.stderr.includes('gsd_exec'), inTemp.stderr);
    });
  }

  test('effort sync with a linked agents folder: gsd_run writes no agent file', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const agent = write(path.join(box.outside, 'gsd-planner.md'), '---\nname: gsd-planner\neffort: none\n---\n\nbody\n');
    fs.mkdirSync(path.join(box.cwd, '.claude'), { recursive: true });
    fs.symlinkSync(box.outside, path.join(box.cwd, '.claude', 'agents'), 'junction');
    const before = read(agent);

    const result = run(box, ['effort', 'sync', '--apply', '--config-dir', '.claude'], TOOLS);

    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.ok(result.stderr.includes('gsd_exec'), result.stderr);
    assert.equal(read(agent), before);
  });

  test('restore-custom-files names a protected file that it skips', () => {
    const box = sandbox();
    write(path.join(box.cwd, '.claude', 'gsd-user-files-backup', 'settings.json'), '{}\n');

    const result = run(box, ['restore-custom-files', '--config-dir', '.claude', '--apply'], TOOLS);

    assert.equal(result.exitCode, 0, result.stderr);
    const [entry] = JSON.parse(result.stdout).entries;
    assert.equal(entry.outcome, 'skipped_unsafe_path');
    assert.deepEqual(entry.warnings.map((w) => w.code), ['protected_place']);
    assert.ok(entry.warnings[0].detail.includes('settings.json'), entry.warnings[0].detail);
    assert.equal(fs.existsSync(path.join(box.cwd, '.claude', 'settings.json')), false);
  });

  test('a refusal shows a control character of the path as text', { skip: POSIX_ONLY }, () => {
    const box = sandbox();

    const result = run(box, budget(box.at('outside', 'a\u001b[2Jb')), TOOLS);

    assertRefused(result, 'control character');
    assert.ok(!result.stderr.includes('\u001b'), JSON.stringify(result.stderr));
  });
});
