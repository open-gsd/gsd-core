'use strict';

/**
 * git-fixture-real-git.process.test.cjs
 *
 * The helpers of tests/helpers/git-fixture.cjs that run the real `git` binary (#5505): `interceptGit`
 * (which wraps `child_process`), `commitJsonFiles`, and the info/exclude readers and writers. The in-process
 * helpers are covered by git-fixture.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const childProcess = require('node:child_process');

const { OUTCOME } = require('./helpers/process-seam.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const {
  gitOrThrow, fakeGit, failedGit, interceptGit,
  excludeFile, excludeSize, isIgnored, readExclude, writeInfoAttributes, commitJsonFiles,
} = require('./helpers/git-fixture.cjs');
const { createTempDir, createTempGitProject, cleanup, isolateGitConfigEnv } = require('./helpers.cjs');

const SPAWN_OPTS = { timeout: SEAM_DEFAULT_TIMEOUT_MS };

describe('interceptGit', () => {
  test('fakes a git spawn, passes any other command through, and is restored when the test ends', async (t) => {
    await t.test('inside', (inner) => {
      const seen = [];
      interceptGit(inner, (args) => { seen.push(args); return fakeGit('faked'); });
      assert.equal(childProcess.spawnSync('git', ['--version'], SPAWN_OPTS).stdout, 'faked');
      assert.equal(childProcess.execFileSync('git', ['--version'], SPAWN_OPTS), 'faked', 'execFileSync returns the stdout string');
      assert.deepEqual(seen, [['--version'], ['--version']]);
      assert.equal(String(childProcess.spawnSync(process.execPath, ['-e', 'process.stdout.write("real")'], SPAWN_OPTS).stdout), 'real');
      assert.equal(seen.length, 2, 'a command other than git never reaches the callback');
    });
    const real = childProcess.spawnSync('git', ['--version'], SPAWN_OPTS);
    assert.equal(real.status, 0);
    assert.notEqual(String(real.stdout), 'faked');
  });

  test('an execFileSync caller gets a throw carrying the fake status and stderr for a failed fake', (t) => {
    interceptGit(t, () => failedGit('fatal: nope'));
    assert.throws(() => childProcess.execFileSync('git', ['status'], SPAWN_OPTS), (err) => err.status === 1 && err.stderr === 'fatal: nope' && err.stdout === '');
  });

  test('matches git by its basename, with or without .exe, and tells the callback which function ran', (t) => {
    const seen = [];
    interceptGit(t, (args, opts, fn) => { seen.push([opts, fn]); return fakeGit('faked'); });
    assert.equal(childProcess.spawnSync('/usr/bin/git', ['--version'], SPAWN_OPTS).stdout, 'faked');
    assert.equal(childProcess.spawnSync('git.exe', ['--version'], SPAWN_OPTS).stdout, 'faked');
    assert.equal(childProcess.execFileSync('git.exe', ['--version'], SPAWN_OPTS), 'faked');
    assert.deepEqual(seen, [[SPAWN_OPTS, 'spawnSync'], [SPAWN_OPTS, 'spawnSync'], [SPAWN_OPTS, 'execFileSync']]);
  });

  test('wraps the module it is given, not only the real child_process', (t) => {
    const calls = [];
    const mod = { spawnSync: (...call) => { calls.push(call); return 'real-spawn'; }, execFileSync: (...call) => { calls.push(call); return 'real-exec'; } };
    interceptGit(t, () => fakeGit('faked'), mod);
    assert.equal(mod.spawnSync('git', [], SPAWN_OPTS).stdout, 'faked');
    assert.equal(mod.execFileSync('git', [], SPAWN_OPTS), 'faked');
    assert.equal(mod.spawnSync('node', ['-v'], SPAWN_OPTS), 'real-spawn');
    assert.equal(mod.execFileSync('node', ['-p'], SPAWN_OPTS), 'real-exec');
    assert.equal(mod.spawnSync('notgit', [], SPAWN_OPTS), 'real-spawn', 'a name that only ends in git is not git');
    assert.deepEqual(calls, [['node', ['-v'], SPAWN_OPTS], ['node', ['-p'], SPAWN_OPTS], ['notgit', [], SPAWN_OPTS]]);
  });

  test('an undefined answer runs the real command', (t) => {
    const expected = childProcess.spawnSync('git', ['--version'], SPAWN_OPTS);
    interceptGit(t, () => undefined);
    const real = childProcess.spawnSync('git', ['--version'], SPAWN_OPTS);
    assert.equal(real.status, 0);
    assert.equal(String(real.stdout), String(expected.stdout), "git's own answer, not a fake");
  });
});

describe('commitJsonFiles', () => {
  test('writes each path, nested ones included, and git tracks it', (t) => {
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    commitJsonFiles(dir, ['a/b/state.json', 'state.json']);
    assert.equal(gitOrThrow(['ls-files', '--', 'a', 'state.json'], { cwd: dir }), 'a/b/state.json\nstate.json\n');
    assert.equal(gitOrThrow(['status', '--porcelain'], { cwd: dir }), '');
  });
});

describe('excludeFile, readExclude and writeInfoAttributes', () => {
  test('resolve info/ as git does and create its directory', (t) => {
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    const info = path.join(dir, '.git', 'info');
    cleanup(info);
    assert.equal(excludeFile(dir), path.join(info, 'exclude'));
    assert.ok(fs.existsSync(info), 'the directory is created');
    assert.equal(readExclude(dir), '', 'a missing file reads as empty');
    fs.writeFileSync(excludeFile(dir), 'x\n');
    assert.equal(readExclude(dir), 'x\n');
    writeInfoAttributes(dir, 'a.txt -diff\n');
    assert.strictEqual(gitOrThrow(['check-attr', 'diff', '--', 'a.txt'], { cwd: dir }), 'a.txt: diff: unset\n');
  });

  test('isIgnored answers as git does and excludeSize tracks the file', (t) => {
    t.after(isolateGitConfigEnv());
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    const before = excludeSize(dir);
    assert.equal(isIgnored(dir, 'a.txt'), false);
    fs.appendFileSync(excludeFile(dir), '/a.txt\n');
    assert.equal(isIgnored(dir, 'a.txt'), true);
    assert.equal(excludeSize(dir), before + '/a.txt\n'.length);
    cleanup(excludeFile(dir));
    assert.equal(excludeSize(dir), 0, 'a missing file has size 0');
    assert.throws(() => isIgnored(path.join(dir, 'missing'), 'a.txt'), (err) => err.outcome === OUTCOME.SPAWN_FAILED);
    const notRepo = createTempDir('gsd-not-repo-');
    t.after(() => cleanup(notRepo));
    assert.throws(() => isIgnored(notRepo, 'a.txt'), (err) => err.status === 128, 'git exit 128 is no answer');
  });

  test('isIgnored answers for a tracked path too (--no-index)', (t) => {
    t.after(isolateGitConfigEnv());
    const dir = createTempGitProject();
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    gitOrThrow(['add', '-f', 'a.txt'], { cwd: dir });
    fs.appendFileSync(excludeFile(dir), '/a.txt\n');
    assert.equal(isIgnored(dir, 'a.txt'), true);
  });

  test('a linked worktree resolves to the shared info/exclude', (t) => {
    const dir = createTempGitProject();
    const linked = `${dir}-linked`;
    t.after(() => { cleanup(linked); cleanup(dir); });
    gitOrThrow(['worktree', 'add', '-q', '-b', 'linked', linked], { cwd: dir });
    const real = (file) => path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    assert.equal(real(excludeFile(linked)), real(excludeFile(dir)));
  });
});
