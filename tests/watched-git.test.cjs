'use strict';

/**
 * #7318: Watched Git Module. The monitor logic runs here with injected processes and `mock.timers`; the cases
 * that need real processes are in `tests/watched-git.process.test.cjs`. No assertion is about elapsed time.
 */

const { describe, test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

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

  test('the default windows are 60 seconds without progress and a look every 10', () => {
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
    assert.equal(answer.counted, false);
  });

  test('silence after a new lowest total is stalled one window later', async () => {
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

  test('totals that rise and fall but never pass the lowest end as stalled', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 }); // The baseline, at 100 ms: the window passes at 700.
    for (const total of [15, 11, 14, 10, 12]) {
      run.advance(WINDOWS.lookMs);
      run.looker().say({ total });
    }
    assert.deepEqual(run.git.kills, []);
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 11 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
    run.git.exit(null, 'SIGKILL');
    const answer = await run.settled();
    assert.equal(answer.stalled, true);
    assert.equal(answer.counted, true);
  });

  for (const [label, offset, kills] of [
    ['one millisecond before', -1, []],
    ['at', 0, ['SIGKILL']],
    ['one millisecond after', 1, ['SIGKILL']],
  ]) {
    for (const [kind, total] of [['an equal', 10], ['a higher', 11]]) {
      test(`${kind} total ${label} the end of the window: ${kills.length ? 'stalled' : 'goes on'}`, () => {
        const run = startMonitor();
        run.advance(WINDOWS.lookMs);
        run.looker().say({ total: 10 });
        // A walk in between keeps the silence rule out of it.
        run.advance(WINDOWS.lookMs);
        run.looker().say({ walking: 1 });
        run.advance(WINDOWS.stallMs - WINDOWS.lookMs + offset);
        run.looker().say({ total });
        assert.deepEqual(run.git.kills, kills);
      });
    }
  }

  test('a new lowest total just before the end of the window starts it again', () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    run.advance(WINDOWS.stallMs - 1);
    run.looker().say({ total: 9 });
    run.advance(WINDOWS.stallMs - 1);
    run.looker().say({ total: 9 });
    assert.deepEqual(run.git.kills, []);
    run.advance(1);
    run.looker().say({ total: 9 });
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

  test('a walk longer than the window after two equal totals goes on when its total is lower', () => {
    const run = longWalkAfterEqualTotals();
    run.looker().say({ total: 9 });
    assert.deepEqual(run.git.kills, []);
    // The new lowest total started the window again.
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 9 });
    assert.deepEqual(run.git.kills, []);
  });

  test('a walk longer than the window with an equal total stalls when it finishes', () => {
    const run = longWalkAfterEqualTotals();
    run.looker().say({ total: 10 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  for (const [label, totals] of [['the first walk', []], ['a walk after a lower total', [20, 19]]]) {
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

  // A walk that could not read a folder has a falsely low total; its `unread` value names the folders.
  test('one walk that could not read a folder does not become the total to get below', () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 100 });
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 3, unread: 'a' });
    for (let total = 99; total > 80; total -= 1) {
      run.advance(WINDOWS.lookMs);
      run.looker().say({ total });
    }
    assert.deepEqual(run.git.kills, []);
  });

  for (const [label, earlier] of [['from the first walk', []], ['after a walk that read everything', [{ total: 100 }]]]) {
    test(`a folder unreadable ${label} on: a shrinking total goes on, an unchanging one stalls`, () => {
      const run = startMonitor();
      run.advance(WINDOWS.lookMs);
      for (const message of earlier) run.looker().say(message);
      for (let total = 50; total > 30; total -= 1) {
        run.looker().say({ total, unread: 'a' });
        run.advance(WINDOWS.lookMs);
      }
      assert.deepEqual(run.git.kills, []);
      // The last progress was one look ago.
      run.advance(WINDOWS.stallMs - WINDOWS.lookMs - 1);
      run.looker().say({ total: 31, unread: 'a' });
      assert.deepEqual(run.git.kills, []);
      run.advance(1);
      run.looker().say({ total: 31, unread: 'a' });
      assert.deepEqual(run.git.kills, ['SIGKILL']);
    });
  }

  // A total of 10 at 100 ms, so the window has passed at 700 ms; a walk at 200 ms keeps the silence rule out of it.
  const windowPassedAfterATotalOfTen = () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    run.advance(WINDOWS.lookMs);
    run.looker().say({ walking: 1 });
    run.advance(WINDOWS.stallMs - WINDOWS.lookMs);
    assert.deepEqual(run.git.kills, []);
    return run;
  };

  test('the first total of other unread folders after the window does not end git, and the next one decides', () => {
    const run = windowPassedAfterATotalOfTen();
    run.looker().say({ total: 3, unread: 'a' });
    assert.deepEqual(run.git.kills, []);
    run.looker().say({ total: 10 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  test('two first totals of other unread folders in a row after the window end as stalled', () => {
    const run = windowPassedAfterATotalOfTen();
    run.looker().say({ total: 3, unread: 'a' });
    assert.deepEqual(run.git.kills, []);
    run.looker().say({ total: 2, unread: 'b' });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  test('a lower total after an excused one is progress, and a later walk can be excused again', () => {
    const run = windowPassedAfterATotalOfTen();
    run.looker().say({ total: 3, unread: 'a' });
    run.looker().say({ total: 9 });
    run.advance(WINDOWS.lookMs);
    run.looker().say({ walking: 1 });
    run.advance(WINDOWS.stallMs - WINDOWS.lookMs);
    run.looker().say({ total: 2, unread: 'b' });
    assert.deepEqual(run.git.kills, []);
  });

  test('a hung git whose walks alternate between two sets of unread folders ends as stalled', () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    for (let walk = 0; walk < WINDOWS.stallMs / WINDOWS.lookMs; walk += 1) {
      run.looker().say(walk % 2 === 0 ? { total: 10 } : { total: 7, unread: 'a' });
      run.advance(WINDOWS.lookMs);
    }
    assert.deepEqual(run.git.kills, []);
    run.looker().say({ total: 10 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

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
  // A monitor that had a pid ran: git may still be running although nobody watches it any more.
  for (const [label, outcome, stillRunning] of [
    ['cannot be started', { pid: 0, error: new Error('spawn EAGAIN'), status: null, stdout: '', stderr: '' }, false],
    ['dies', { pid: 4242, status: null, signal: 'SIGKILL', stdout: '', stderr: '' }, true],
    ['exits with an error', { pid: 4242, status: 1, stdout: '', stderr: 'boom' }, true],
    ['passes the output limit', { pid: 4242, error: new Error('spawnSync ENOBUFS'), status: null, signal: 'SIGTERM', stdout: '', stderr: '' }, true],
    ['gives no readable answer', { pid: 4242, status: 0, stdout: 'not json', stderr: '' }, true],
    ['gives an answer without a verdict', { pid: 4242, status: 0, stdout: '{}', stderr: '' }, true],
  ]) {
    test(`a monitor that ${label} is a failed result with an error, and git is not run again`, () => {
      let spawns = 0;
      const spawnSync = () => { spawns += 1; return outcome; };
      const result = runWatchedGit(['worktree', 'remove', 'x'], { watch: { dir: 'x' } }, { spawnSync });
      assert.equal(spawns, 1);
      assert.notEqual(result.exitCode, 0);
      assert.ok(result.error instanceof Error);
      assert.equal(result.stalled, false);
      assert.equal(result.stillRunning, stillRunning);
      assert.equal(result.timedOut, false);
    });
  }
});

describe('#7318 countEntries', () => {
  test('a folder that is gone counts as 0', (t) => {
    const root = createTempDir('gsd-7318-count-');
    t.after(() => cleanup(root));
    assert.deepEqual(countEntries(path.join(root, 'gone')), { total: 0, unread: [] });
  });

  const tempDir = (t) => {
    const root = createTempDir('gsd-7318-count-');
    t.after(() => cleanup(root));
    return root;
  };
  // Runs `onFirstStep` when the top folder has been read and nothing below it yet.
  const walk = (dir, onFirstStep = () => {}) => {
    const steps = [];
    const { total: count, unread } = countEntries(dir, (n) => {
      steps.push(n);
      if (n === 1) onFirstStep();
    });
    assert.deepEqual(unread, [], 'a folder that is gone or is no folder is not unread');
    assert.deepEqual(steps, steps.map((_, i) => i + 1), 'the reported number rises by one');
    return { count, steps: steps.length };
  };

  test('a tree of only empty folders reports a step for every entry and every folder', (t) => {
    const root = tempDir(t);
    for (const name of ['a', 'b', 'c']) fs.mkdirSync(path.join(root, name, 'x'), { recursive: true });
    // Six entries; seven folders are read, the top one included.
    assert.deepEqual(walk(root), { count: 6, steps: 13 });
  });

  test('a folder that vanishes during the walk still reports a step', (t) => {
    const root = tempDir(t);
    const names = ['a', 'b', 'c'];
    for (const name of names) fs.mkdirSync(path.join(root, name));
    const result = walk(root, () => { for (const name of names) fs.rmdirSync(path.join(root, name)); });
    assert.deepEqual(result, { count: 3, steps: 7 });
  });

  test('a folder swapped for a link after it was listed is not followed', (t) => {
    const root = tempDir(t);
    const outside = tempDir(t);
    fs.writeFileSync(path.join(outside, 'not-counted'), '');
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const result = walk(root, () => {
      fs.rmdirSync(sub);
      fs.symlinkSync(outside, sub, 'junction');
    });
    assert.equal(result.count, 1);
  });

  test('a top folder that is a link, or a file, counts as 0', (t) => {
    const root = tempDir(t);
    const outside = tempDir(t);
    fs.writeFileSync(path.join(outside, 'not-counted'), '');
    const link = path.join(root, 'link');
    fs.symlinkSync(outside, link, 'junction');
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    assert.deepEqual(countEntries(link), { total: 0, unread: [] });
    assert.deepEqual(countEntries(file), { total: 0, unread: [] });
  });

  // chmod takes no read access away on Windows or from root, so the errors are injected.
  const failOn = (t, method, target, code) => {
    const real = fs[method];
    t.mock.method(fs, method, function injected(p, ...rest) {
      if (p === target) throw Object.assign(new Error(`injected ${code}`), { code });
      return real.call(this, p, ...rest);
    });
  };
  // `a/b` with one file; `a` is the folder that fails.
  const oneFailingFolder = (t) => {
    const root = tempDir(t);
    const a = path.join(root, 'a');
    fs.mkdirSync(path.join(a, 'b'), { recursive: true });
    fs.writeFileSync(path.join(a, 'b', 'f'), '');
    return { root, a };
  };

  for (const method of ['lstatSync', 'readdirSync']) {
    for (const code of ['EIO', 'EBUSY', 'EACCES']) {
      test(`a folder where ${method} fails with ${code} is named as unread`, (t) => {
        const { root, a } = oneFailingFolder(t);
        failOn(t, method, a, code);
        assert.deepEqual(countEntries(root), { total: 1, unread: ['a'] });
      });
    }
    for (const code of ['ENOENT', 'ENOTDIR']) {
      test(`a folder where ${method} fails with ${code} is gone, not unread`, (t) => {
        const { root, a } = oneFailingFolder(t);
        failOn(t, method, a, code);
        assert.deepEqual(countEntries(root), { total: 1, unread: [] });
      });
    }
  }

  test("a top folder that cannot be read is named as ''", (t) => {
    const { root } = oneFailingFolder(t);
    failOn(t, 'readdirSync', root, 'EACCES');
    assert.deepEqual(countEntries(root), { total: 0, unread: [''] });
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
        const folders = new Set([root]);
        for (const parts of paths) {
          let dir = root;
          for (const part of parts) {
            dir = path.join(dir, part);
            expected.add(dir);
            folders.add(dir);
          }
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, 'f');
          fs.writeFileSync(file, '');
          expected.add(file);
        }
        const link = path.join(root, 'link');
        fs.symlinkSync(outside, link, 'junction');
        expected.add(link);
        assert.deepEqual(walk(root), { count: expected.size, steps: expected.size + folders.size });
      } finally {
        cleanup(root);
      }
    }), { numRuns: 25 });
  });
});

