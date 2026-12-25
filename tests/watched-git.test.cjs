'use strict';

/**
 * #7318: Watched Git Module. The monitor logic runs here with injected processes and `mock.timers`; the last
 * suite runs real processes. No assertion is about elapsed time.
 */

const { describe, test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

const { monitorGit, countEntries, runWatchedGit, REMOVE_STALL_MS, REMOVE_LOOK_MS } = require('../gsd-core/bin/lib/watched-git.cjs');

// Small windows for the fake clock: a look every 100 ms, stalled after 600.
const WINDOWS = { stallMs: 600, lookMs: 100 };

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.released = false;
  for (const name of ['stdout', 'stderr']) {
    child[name] = new EventEmitter();
    child[name].destroyed = false;
    child[name].destroy = () => { child[name].destroyed = true; };
  }
  child.kill = (signal) => { child.kills.push(signal); return true; };
  child.unref = () => { child.released = true; };
  child.exit = (code, signal = null, { close = true } = {}) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    if (close) child.emit('close', code, signal);
  };
  child.say = (message) => child.stdout.emit('data', `${JSON.stringify(message)}\n`);
  return child;
}

function startMonitor() {
  const git = fakeChild();
  const lookers = [];
  const state = { answer: null };
  monitorGit(WINDOWS, {
    spawnGit: () => git,
    spawnLooker: () => { const looker = fakeChild(); lookers.push(looker); return looker; },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  }).then((answer) => { state.answer = answer; });
  // One millisecond at a time, so that a timer armed by another timer fires at its own time.
  const advance = (ms) => { for (let i = 0; i < ms; i += 1) mock.timers.tick(1); };
  const settled = () => new Promise((resolve) => setImmediate(() => resolve(state.answer)));
  return { git, lookers, advance, settled, looker: () => lookers[lookers.length - 1] };
}

describe('#7318 monitorGit: progress and stall', () => {
  beforeEach(() => { mock.timers.enable({ apis: ['setTimeout'] }); });
  afterEach(() => { mock.timers.reset(); });

  test('the default windows are 60 seconds without change and a look every 10', () => {
    assert.equal(REMOVE_STALL_MS, 60_000);
    assert.equal(REMOVE_LOOK_MS, 10_000);
  });

  test('a removal far longer than the stall window that keeps shrinking the folder ends normally', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    for (let total = 100; total > 0; total -= 1) {
      run.looker().say({ total });
      run.advance(WINDOWS.lookMs);
    }
    assert.deepEqual(run.git.kills, []);
    run.git.exit(0);
    const answer = await run.settled();
    assert.equal(answer.status, 0);
    assert.equal(answer.stalled, false);
    assert.deepEqual(run.looker().kills, ['SIGKILL']);
  });

  test('silence from the start of git is stalled at the window, not one millisecond earlier', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.stallMs - 1);
    assert.deepEqual(run.git.kills, []);
    run.advance(1);
    assert.deepEqual(run.git.kills, ['SIGKILL']);
    run.advance(1);
    assert.deepEqual(run.git.kills, ['SIGKILL']);
    run.git.exit(null, 'SIGKILL');
    const answer = await run.settled();
    assert.equal(answer.stalled, true);
    assert.equal(answer.stillRunning, false);
  });

  test('a changed total starts the window again', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 9 });
    run.advance(WINDOWS.stallMs - 1);
    assert.deepEqual(run.git.kills, []);
    run.advance(1);
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  // One whole walk of an unchanging folder of 10 entries.
  const walkOfTen = (run) => {
    run.looker().say({ walking: 5 });
    run.looker().say({ walking: 8 });
    run.looker().say({ total: 10 });
  };

  test('walks and totals that only repeat end as stalled at the first equal total after the window', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    walkOfTen(run); // The baseline, at 100 ms: the window passes at 700.
    for (let at = 200; at <= 600; at += WINDOWS.lookMs) {
      run.advance(WINDOWS.lookMs);
      walkOfTen(run);
    }
    run.advance(WINDOWS.lookMs);
    assert.deepEqual(run.git.kills, [], 'the window has passed, but no walk has finished since');
    walkOfTen(run);
    assert.deepEqual(run.git.kills, ['SIGKILL']);
    run.git.exit(null, 'SIGKILL');
    assert.equal((await run.settled()).stalled, true);
  });

  test('equal totals do not stall one millisecond before the window has passed', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    run.advance(WINDOWS.stallMs - 1);
    run.looker().say({ total: 10 });
    assert.deepEqual(run.git.kills, []);
    run.advance(1);
    run.looker().say({ total: 10 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  // Two equal totals, then one walk that advances for five windows.
  const longWalkAfterEqualTotals = () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    for (let walking = 1; walking <= 30; walking += 1) {
      run.looker().say({ walking });
      run.advance(WINDOWS.lookMs);
    }
    assert.deepEqual(run.git.kills, [], 'a walk that advances is not cut off');
    return run;
  };

  test('a walk longer than the window after two equal totals goes on when its total differs', () => {
    const run = longWalkAfterEqualTotals();
    run.looker().say({ total: 9 });
    assert.deepEqual(run.git.kills, []);
    // The changed total started the window again.
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 9 });
    assert.deepEqual(run.git.kills, []);
  });

  test('a walk longer than the window with an equal total stalls when it finishes', () => {
    const run = longWalkAfterEqualTotals();
    run.looker().say({ total: 10 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  for (const [label, totals] of [['the first walk', []], ['a walk after a changed total', [20, 19]]]) {
    test(`${label} may take far longer than the window while it advances`, async () => {
      const run = startMonitor();
      run.advance(WINDOWS.lookMs);
      for (const total of totals) run.looker().say({ total });
      for (let walking = 1; walking <= 30; walking += 1) {
        run.looker().say({ walking });
        run.advance(WINDOWS.lookMs);
      }
      assert.deepEqual(run.git.kills, []);
    });
  }

  test('a looker that dies is started again after a look interval and does not count as progress', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ walking: 5 });
    run.looker().exit(1);
    assert.equal(run.lookers.length, 1);
    run.advance(WINDOWS.lookMs);
    assert.equal(run.lookers.length, 2);
    // The new looker gets no further than the one that died: not progress.
    run.looker().say({ walking: 5 });
    assert.deepEqual(run.git.kills, []);
    // Progress was at 100 ms, so the stall is at 700 ms; the clock is at 200.
    run.advance(WINDOWS.stallMs - WINDOWS.lookMs - 1);
    assert.deepEqual(run.git.kills, []);
    run.advance(1);
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  test('a looker that crashes in a loop ends as stalled by silence', () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    // Every looker gets to 5 entries and dies. Only the first one, at 100 ms, gets further than any before it.
    for (let at = WINDOWS.lookMs; at < WINDOWS.stallMs; at += WINDOWS.lookMs) {
      run.looker().say({ walking: 5 });
      run.looker().exit(1);
      run.advance(WINDOWS.lookMs);
    }
    assert.equal(run.lookers.length, 6);
    run.advance(WINDOWS.lookMs - 1);
    assert.deepEqual(run.git.kills, []);
    run.advance(1);
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  test('git that exits by itself during the wait wins over the stall', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.stallMs);
    run.git.exit(0);
    const answer = await run.settled();
    assert.equal(answer.stalled, false);
    assert.equal(answer.status, 0);
  });

  test('git that never exits after the kill is left behind after one look interval', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.stallMs + WINDOWS.lookMs - 1);
    assert.equal(await run.settled(), null);
    run.advance(1);
    const answer = await run.settled();
    assert.equal(answer.stalled, true);
    assert.equal(answer.stillRunning, true);
    assert.equal(run.git.released, true);
    assert.equal(run.git.stdout.destroyed, true);
    assert.equal(run.git.stderr.destroyed, true);
    assert.equal(run.looker().released, true);
  });

  test('git that cannot be started gives its error', async () => {
    const run = startMonitor();
    run.git.emit('error', Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }));
    const answer = await run.settled();
    assert.deepEqual(answer.error, { code: 'ENOENT', message: 'spawn git ENOENT' });
    assert.equal(answer.stalled, false);
  });

  test("git's exit code, stdout and stderr are passed through", async () => {
    const run = startMonitor();
    run.git.stdout.emit('data', Buffer.from('out'));
    run.git.stderr.emit('data', Buffer.from('fatal: no'));
    run.git.exit(128);
    const answer = await run.settled();
    assert.deepEqual(
      { status: answer.status, signal: answer.signal, stdout: answer.stdout, stderr: answer.stderr },
      { status: 128, signal: null, stdout: 'out', stderr: 'fatal: no' },
    );
  });

  test('a pipe that something else holds open delays the answer by one look interval only', async () => {
    const run = startMonitor();
    run.git.exit(0, null, { close: false });
    assert.equal(await run.settled(), null);
    run.advance(WINDOWS.lookMs);
    assert.equal((await run.settled()).status, 0);
  });

  test('a removal shorter than the look interval starts no looker', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs - 1);
    run.git.exit(0);
    await run.settled();
    run.advance(WINDOWS.stallMs);
    assert.equal(run.lookers.length, 0);
    assert.deepEqual(run.git.kills, []);
  });
});

describe('#7318 runWatchedGit: a monitor that fails', () => {
  for (const [label, outcome] of [
    ['cannot be started', { error: new Error('spawn EAGAIN'), status: null, stdout: '', stderr: '' }],
    ['dies', { status: null, signal: 'SIGKILL', stdout: '', stderr: '' }],
    ['gives no readable answer', { status: 0, stdout: 'not json', stderr: '' }],
    ['gives an answer without a verdict', { status: 0, stdout: '{}', stderr: '' }],
  ]) {
    test(`a monitor that ${label} is a failed result with an error, and git is not run again`, () => {
      let spawns = 0;
      const spawnSync = () => { spawns += 1; return outcome; };
      const result = runWatchedGit(['worktree', 'remove', 'x'], { watch: { dir: 'x' } }, { spawnSync });
      assert.equal(spawns, 1);
      assert.notEqual(result.exitCode, 0);
      assert.ok(result.error instanceof Error);
      assert.equal(result.stalled, false);
      assert.equal(result.timedOut, false);
    });
  }
});

describe('#7318 countEntries', () => {
  test('a folder that is gone counts as 0', (t) => {
    const root = createTempDir('gsd-7318-count-');
    t.after(() => cleanup(root));
    assert.equal(countEntries(path.join(root, 'gone')), 0);
  });

  // A tree is a list of paths of directory names; each ends in one file.
  const segment = fc.constantFrom('a', 'b', 'c');
  const tree = fc.array(fc.array(segment, { maxLength: 4 }), { maxLength: 8 });

  test('property: every entry once, and nothing behind a symlink or junction', (t) => {
    const outside = createTempDir('gsd-7318-outside-');
    t.after(() => cleanup(outside));
    fs.writeFileSync(path.join(outside, 'not-counted'), '');

    fc.assert(fc.property(tree, (paths) => {
      const root = createTempDir('gsd-7318-tree-');
      try {
        const expected = new Set();
        for (const parts of paths) {
          let dir = root;
          for (const part of parts) {
            dir = path.join(dir, part);
            expected.add(dir);
          }
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, 'f');
          fs.writeFileSync(file, '');
          expected.add(file);
        }
        const link = path.join(root, 'link');
        fs.symlinkSync(outside, link, 'junction');
        expected.add(link);
        const seen = [];
        assert.equal(countEntries(root, (count) => seen.push(count)), expected.size);
        assert.deepEqual(seen, seen.map((_, i) => i + 1), 'the running count rises by one');
      } finally {
        cleanup(root);
      }
    }), { numRuns: 25 });
  });
});

describe('#7318 runWatchedGit: real processes', () => {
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
    assert.equal(result.stillRunning, false);
    assert.notEqual(result.exitCode, 0);
    assert.ok(fs.existsSync(watched));
  });

  test('a program that is not there is reported like git not found', (t) => {
    const root = makeRoot(t);
    const result = runWatchedGit([], { cwd: root, program: 'no-such-program-7318', watch: { dir: root } });
    assert.equal(result.exitCode, 127);
    assert.equal(result.error.code, 'ENOENT');
    assert.equal(result.stalled, false);
  });
});
