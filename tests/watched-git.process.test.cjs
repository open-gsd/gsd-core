'use strict';

/**
 * #7318: Watched Git Module, end to end. `tests/watched-git.test.cjs` drives the monitor's logic with fakes;
 * these cases need the processes themselves. No assertion is about elapsed time.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

const { runWatchedGit } = require('../gsd-core/bin/lib/watched-git.cjs');

describe('#7318 runWatchedGit in real processes: the monitor, the looker and their pipes are the subject', () => {
  function makeRoot(t) {
    const root = createTempDir('gsd-7318-real-');
    t.after(() => cleanup(root));
    return root;
  }

  test('removes a real worktree', (t) => {
    const root = makeRoot(t);
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const git = (args) => gitOrThrow(args, { cwd: repo });
    git(['init', '-q']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base']);
    git(['worktree', 'add', '-q', '-b', 'side', path.join(root, 'side')]);

    // A relative folder resolves against git's cwd.
    const result = runWatchedGit(['worktree', 'remove', '--force', path.join('..', 'side')], { cwd: repo, watch: { dir: path.join('..', 'side') } });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stalled, false);
    assert.equal(fs.existsSync(path.join(root, 'side')), false);
  });

  test('a program that shrinks its folder for longer than the stall window is left to finish', (t) => {
    const root = makeRoot(t);
    const watched = path.join(root, 'a watched folder');
    fs.mkdirSync(watched);
    for (let i = 0; i < 120; i += 1) fs.writeFileSync(path.join(watched, `file-${i}`), '');
    // One file every 100 ms: at least 12 seconds of work, against a window of 10 with a look every 250 ms. The
    // window is wide because a loaded machine may need seconds to start the looker.
    const script = path.join(root, 'shrink.js');
    fs.writeFileSync(script, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const dir = process.argv[2];',
      'const names = fs.readdirSync(dir);',
      'const next = () => {',
      '  const name = names.pop();',
      '  if (name === undefined) return;',
      '  fs.unlinkSync(path.join(dir, name));',
      '  setTimeout(next, 100);',
      '};',
      'setTimeout(next, 100);',
    ].join('\n'));

    const result = runWatchedGit([script, watched], { cwd: root, program: process.execPath, watch: { dir: watched, lookMs: 250, stallMs: 10_000 } });

    assert.equal(result.stalled, false, result.stderr);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(watched), []);
  });

  test('a program that hangs ends as stalled, although a process it started still holds its pipes', (t) => {
    const root = makeRoot(t);
    const watched = path.join(root, 'watched');
    fs.mkdirSync(watched);
    fs.writeFileSync(path.join(watched, 'file'), '');
    const pidFile = path.join(root, 'holder.pid');
    const script = path.join(root, 'hang.js');
    fs.writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, cwd: require('node:os').tmpdir() });",
      'holder.unref();',
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const result = runWatchedGit([script], { cwd: root, program: process.execPath, watch: { dir: watched, lookMs: 500, stallMs: 3000 } });

    // The program that holds the pipes is not git's to kill; end it here, before the folder is removed.
    try { process.kill(Number(fs.readFileSync(pidFile, 'utf8'))); } catch { /* never started, or gone */ }

    assert.equal(result.stalled, true, result.stderr);
    assert.notEqual(result.exitCode, 0);
    assert.ok(fs.existsSync(watched));
  });

  test('a program that is not there is reported like git not found', (t) => {
    const root = makeRoot(t);
    const result = runWatchedGit([], { cwd: root, program: 'no-such-program-7318', watch: { dir: root } });
    assert.equal(result.exitCode, 127);
    assert.equal(result.error.code, 'ENOENT');
    assert.equal(result.stalled, false);
    assert.equal(result.stillRunning, false);
  });
});
