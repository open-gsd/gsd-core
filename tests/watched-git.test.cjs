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

const {
  monitorGit, createEntryCounter, readRequest, runWatchedGit, REMOVE_STALL_MS, REMOVE_LOOK_MS,
} = require('../gsd-core/bin/lib/watched-git.cjs');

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

  // The counter's number is below zero once folders found late are deleted.
  test('a number below zero is a total like any other: lower goes on, equal stalls', async () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    for (const total of [1, -1, -2]) {
      run.looker().say({ total });
      run.advance(WINDOWS.stallMs - 1);
    }
    assert.deepEqual(run.git.kills, []);
    // A walk that advances keeps the silence rule out of it.
    run.looker().say({ walking: 1 });
    run.advance(1);
    run.looker().say({ total: -2 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
    run.git.exit(null, 'SIGKILL');
    assert.equal((await run.settled()).counted, true);
  });

  // A total of 10 at 100 ms, then the looker dies; its successor has started at 200 ms and the window ends at 700.
  const lookerReplacedAfterATotalOfTen = () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    run.looker().say({ total: 10 });
    run.looker().exit(1);
    run.advance(WINDOWS.lookMs);
    assert.equal(run.lookers.length, 2);
    // A walk that advances keeps the silence rule out of it.
    run.looker().say({ walking: 1 });
    return run;
  };

  for (const [label, total] of [['a lower', 9], ['an equal', 10], ['a higher', 11]]) {
    for (const [when, at] of [['one millisecond before', 699], ['at', 700], ['one millisecond after', 701]]) {
      test(`a new looker's first total, ${label} one ${when} the end of the window, does not end git`, () => {
        const run = lookerReplacedAfterATotalOfTen();
        run.advance(at - 200);
        run.looker().say({ total });
        assert.deepEqual(run.git.kills, []);
      });
    }

    // Said at 300 ms. The window that started at 100 ms still ends at 700.
    for (const [when, at, stalls] of [['one millisecond before', 699, false], ['at', 700, true], ['one millisecond after', 701, true]]) {
      test(`a new looker's first total, ${label} one, does not restart the window: an equal one ${when} its end ${stalls ? 'stalls' : 'goes on'}`, () => {
        const run = lookerReplacedAfterATotalOfTen();
        run.advance(WINDOWS.lookMs);
        run.looker().say({ total });
        run.advance(at - 300);
        run.looker().say({ total });
        assert.deepEqual(run.git.kills, stalls ? ['SIGKILL'] : []);
      });
    }

    for (const [kind, step, stalls] of [['a lower', -1, false], ['an equal', 0, true], ['a higher', 1, true]]) {
      test(`after ${label} first total with the window passed, ${kind} second one ${stalls ? 'stalls' : 'goes on'}`, () => {
        const run = lookerReplacedAfterATotalOfTen();
        run.advance(500);
        run.looker().say({ total });
        run.looker().say({ total: total + step });
        assert.deepEqual(run.git.kills, stalls ? ['SIGKILL'] : []);
      });
    }
  }

  // Each looker says one total and dies; the one after the window has passed is at 700 ms.
  test('lookers that die after every total, each lower than the one before, end as stalled', () => {
    const run = startMonitor();
    run.advance(WINDOWS.lookMs);
    let total = 100;
    for (let at = WINDOWS.lookMs; at <= WINDOWS.stallMs + WINDOWS.lookMs; at += WINDOWS.lookMs) {
      assert.deepEqual(run.git.kills, [], `at ${at} ms`);
      run.looker().say({ total: total -= 1 });
      run.looker().exit(1);
      run.advance(WINDOWS.lookMs);
    }
    // The total at 700 ms was excused; the next looker's first total is not.
    assert.deepEqual(run.git.kills, []);
    run.looker().say({ total: total -= 1 });
    assert.deepEqual(run.git.kills, ['SIGKILL']);
  });

  test('a lower total from the same looker is progress: the next new looker is excused again', () => {
    const run = lookerReplacedAfterATotalOfTen();
    run.advance(500);
    run.looker().say({ total: 20 });
    run.looker().say({ total: 19 });
    run.looker().exit(1);
    run.advance(WINDOWS.lookMs);
    // The window that started at 700 ms ends at 1300.
    run.looker().say({ walking: 1 });
    run.advance(WINDOWS.stallMs - WINDOWS.lookMs);
    run.looker().say({ total: 30 });
    assert.deepEqual(run.git.kills, []);
    run.looker().say({ total: 29 });
    assert.deepEqual(run.git.kills, []);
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

describe('#7318 createEntryCounter', () => {
  test('a folder that is gone counts as 0', (t) => {
    const root = createTempDir('gsd-7318-count-');
    t.after(() => cleanup(root));
    assert.equal(createEntryCounter(path.join(root, 'gone'))(), 0);
  });

  const tempDir = (t) => {
    const root = createTempDir('gsd-7318-count-');
    t.after(() => cleanup(root));
    return root;
  };
  // Runs `onFirstStep` when the top folder has been read and nothing below it yet.
  const walk = (dir, onFirstStep = () => {}) => {
    const steps = [];
    const count = createEntryCounter(dir)((n) => {
      steps.push(n);
      if (n === 1) onFirstStep();
    });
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
    assert.equal(createEntryCounter(link)(), 0);
    assert.equal(createEntryCounter(file)(), 0);
  });

  // chmod takes no read access away on Windows or from root, so the errors are injected. The returned map says
  // which folder fails from now on, at which call and with which code; a folder is healed by deleting it.
  // `typed` fails only the readdir that asks for entry types, and names an entry of the folder.
  const injectFailures = (t) => {
    const failing = new Map();
    for (const method of ['lstatSync', 'readdirSync']) {
      const real = fs[method];
      t.mock.method(fs, method, function injected(p, ...rest) {
        const failure = failing.get(p);
        const typed = failure?.method === 'typed' && method === 'readdirSync' && rest[0]?.withFileTypes === true;
        if (failure?.method === method || typed) {
          const at = typed ? path.join(p, 'entry-git-just-deleted') : p;
          throw Object.assign(new Error(`injected ${failure.code}`), { code: failure.code, path: at });
        }
        return real.call(this, p, ...rest);
      });
    }
    const fail = (folder, method = 'readdirSync', code = 'EIO') => failing.set(folder, { method, code });
    return { failing, fail, heal: (folder) => failing.delete(folder) };
  };
  const write = (...parts) => {
    const file = path.join(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return file;
  };
  // `a` holds two files and the folder `b` with three. Eight entries: a, x, y, b, and b's three.
  const nestedTree = (t) => {
    const root = tempDir(t);
    const a = path.join(root, 'a');
    const b = path.join(a, 'b');
    for (const name of ['x', 'y']) write(a, name);
    for (const name of ['f', 'g', 'h']) write(b, name);
    return { root, a, b };
  };

  for (const method of ['lstatSync', 'readdirSync']) {
    for (const code of ['EIO', 'EBUSY', 'EACCES']) {
      test(`a folder where ${method} fails with ${code} after a good read keeps its count, and its children are walked`, (t) => {
        const { root, a, b } = nestedTree(t);
        const { fail, heal } = injectFailures(t);
        const count = createEntryCounter(root);
        assert.equal(count(), 7);
        fail(a, method, code);
        assert.equal(count(), 7);
        fs.unlinkSync(path.join(b, 'f'));
        assert.equal(count(), 6, 'a child of the folder that failed is still walked');
        // What is deleted directly in the failed folder shows when it can be read again.
        fs.unlinkSync(path.join(a, 'x'));
        assert.equal(count(), 6);
        heal(a);
        assert.equal(count(), 5);
      });
    }
    for (const code of ['ENOENT', 'ENOTDIR']) {
      test(`a folder where ${method} fails with ${code} is gone, although it was read before`, (t) => {
        const { root, a } = nestedTree(t);
        const { fail } = injectFailures(t);
        const count = createEntryCounter(root);
        assert.equal(count(), 7);
        fail(a, method, code);
        assert.equal(count(), 1);
      });
    }
  }

  // On a file system without entry types, a readdir with types calls lstat on every entry, and fails for one that
  // git deletes in between; the error names that entry, not the folder. `typed` injects that failure.
  for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EIO']) {
    test(`a typed read that fails with ${code} for an entry keeps the folder's count true`, (t) => {
      const root = tempDir(t);
      const folder = path.join(root, 'd');
      for (let i = 0; i < 100; i += 1) write(folder, `f${i}`);
      injectFailures(t).fail(folder, 'typed', code);
      const count = createEntryCounter(root);
      let steps = 0;
      assert.equal(count((n) => { steps = n; }), 101);
      assert.ok(steps >= 100, `a large folder read name by name reports progress: ${steps} steps`);
      fs.unlinkSync(path.join(folder, 'f0'));
      assert.equal(count(), 100);
      fs.unlinkSync(path.join(folder, 'f1'));
      assert.equal(count(), 99);
    });
  }

  for (const [code, total] of [['ENOENT', 6], ['ENOTDIR', 6], ['EACCES', 7], ['EIO', 7]]) {
    test(`read name by name, an entry whose lstat fails with ${code} is ${total === 6 ? 'gone' : 'counted'}`, (t) => {
      const { root, a } = nestedTree(t);
      const { fail } = injectFailures(t);
      fail(a, 'typed', 'ENOENT');
      fail(path.join(a, 'x'), 'lstatSync', code);
      assert.equal(createEntryCounter(root)(), total);
    });
  }

  test('a child folder is still walked when the read of its parent has to go name by name and its lstat fails', (t) => {
    const { root, a, b } = nestedTree(t);
    const { fail, heal } = injectFailures(t);
    const count = createEntryCounter(root);
    assert.equal(count(), 7);
    fail(a, 'typed', 'ENOENT');
    fail(b, 'lstatSync', 'EACCES');
    assert.equal(count(), 7);
    heal(b);
    fs.unlinkSync(path.join(b, 'f'));
    assert.equal(count(), 6);
  });

  test('walks that each miss another folder while files disappear give a lower number every time', (t) => {
    const root = tempDir(t);
    const folders = [];
    for (let i = 0; i < 8; i += 1) {
      folders.push(path.join(root, `d${i}`));
      for (const name of ['f', 'g', 'h', 'i', 'j']) write(folders[i], name);
    }
    const { fail, heal } = injectFailures(t);
    const count = createEntryCounter(root);
    let last = count();
    assert.equal(last, 48);
    for (let walk = 1; walk <= 30; walk += 1) {
      heal(folders[(walk - 1) % 8]);
      fail(folders[walk % 8]);
      // One file a walk, always from a folder that this walk can read.
      const folder = folders[(walk + 1) % 8];
      fs.unlinkSync(path.join(folder, fs.readdirSync(folder)[0]));
      const next = count();
      assert.ok(next < last, `walk ${walk}: ${next} is not below ${last}`);
      last = next;
    }
  });

  test('a folder that can never be read does not keep the number from falling', (t) => {
    const { root } = nestedTree(t);
    const locked = path.join(root, 'locked');
    write(locked, 'hidden');
    for (const name of ['r', 's', 't']) write(root, name);
    injectFailures(t).fail(locked);
    const count = createEntryCounter(root);
    assert.equal(count(), 11);
    for (const [i, name] of ['r', 's', 't'].entries()) {
      fs.unlinkSync(path.join(root, name));
      assert.equal(count(), 10 - i);
    }
  });

  test('a folder missed by the first walk and read later changes nothing; deletions in it then lower the number', (t) => {
    const { root, a, b } = nestedTree(t);
    const { fail, heal } = injectFailures(t);
    fail(a);
    fail(b);
    const count = createEntryCounter(root);
    assert.equal(count(), 1);
    // `a` is read first; `b`, below it, only later.
    heal(a);
    assert.equal(count(), 1);
    heal(b);
    assert.equal(count(), 1);
    fs.unlinkSync(path.join(b, 'f'));
    assert.equal(count(), 0);
    fs.unlinkSync(path.join(a, 'x'));
    assert.equal(count(), -1);
    cleanup(a);
    assert.equal(count(), -6, 'the six entries found late are taken off although they are gone: below zero');
  });

  test('a folder that appears after the first walk counts when it is read, also if it could not be read before', (t) => {
    const { root } = nestedTree(t);
    const { fail, heal } = injectFailures(t);
    const count = createEntryCounter(root);
    assert.equal(count(), 7);
    const late = path.join(root, 'late');
    for (const name of ['1', '2', '3']) write(late, name);
    fail(late);
    assert.equal(count(), 8);
    heal(late);
    assert.equal(count(), 11);
  });

  test('a folder that disappears while its parent cannot be read takes its contents out of the number', (t) => {
    const { root, a, b } = nestedTree(t);
    const { fail, heal } = injectFailures(t);
    const count = createEntryCounter(root);
    assert.equal(count(), 7);
    fail(a);
    cleanup(b);
    // `b` itself is still in the remembered listing of `a`.
    assert.equal(count(), 4);
    assert.equal(count(), 4);
    heal(a);
    assert.equal(count(), 3);
  });

  for (const method of ['lstatSync', 'readdirSync']) {
    test(`a top folder that ${method} never read gives no number, and the first good read is the first number`, (t) => {
      const { root, a } = nestedTree(t);
      const { fail, heal } = injectFailures(t);
      fail(root, method);
      const count = createEntryCounter(root);
      assert.equal(count(), null);
      assert.equal(count(), null);
      heal(root);
      fail(a);
      // The walk that gives the first number is the first walk: what it missed is no new file later.
      assert.equal(count(), 1);
      heal(a);
      assert.equal(count(), 1);
      fail(root, method);
      assert.equal(count(), 1, 'the top folder is remembered like any other');
    });
  }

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

  // Every folder and file below `dir`.
  const below = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? [{ full, folder: true }, ...below(full)] : [{ full, folder: false }];
  });
  // Before each walk: what is deleted, and which folders cannot be read in it.
  const walkPlan = fc.array(fc.record({
    deleted: fc.array(fc.nat(), { maxLength: 3 }),
    failed: fc.array(fc.tuple(fc.nat(), fc.constantFrom('lstatSync', 'readdirSync', 'typed')), { maxLength: 4 }),
  }), { minLength: 1, maxLength: 8 });

  // A deletion in a folder that cannot be read shows in the first walk that reads it. So a number may fall only in
  // a walk that reads a folder with a deletion not shown yet, or finds such a folder gone.
  test('property: without other writers the number never rises, and falls only for a deletion', (t) => {
    const { failing, fail } = injectFailures(t);

    fc.assert(fc.property(tree, walkPlan, (paths, plan) => {
      const root = createTempDir('gsd-7318-walks-');
      try {
        for (const parts of paths) write(root, ...parts, 'f');
        const count = createEntryCounter(root);
        const unseen = new Set();
        let last = null;
        for (const { deleted, failed } of plan) {
          failing.clear();
          for (const pick of deleted) {
            const entries = below(root);
            if (entries.length === 0) break;
            const { full, folder } = entries[pick % entries.length];
            unseen.add(path.dirname(full));
            if (folder) unseen.add(full);
            cleanup(full);
          }
          const folders = [root, ...below(root).filter((entry) => entry.folder).map((entry) => entry.full)];
          for (const [pick, method] of failed) fail(folders[pick % folders.length], method);
          const total = count();
          // A folder whose typed read fails is still read, name by name.
          const shown = [...unseen].filter((folder) => (failing.get(folder)?.method ?? 'typed') === 'typed');
          if (total !== null && last !== null) {
            assert.ok(total <= last, `rose from ${last} to ${total}`);
            if (total < last) assert.ok(shown.length > 0, `fell from ${last} to ${total} with nothing deleted`);
          }
          if (total !== null) {
            last = total;
            for (const folder of shown) unseen.delete(folder);
          }
        }
      } finally {
        failing.clear();
        cleanup(root);
      }
    }), { numRuns: 100 });
  });
});

// The monitor must not depend on the end of a socket to know that its request is complete.
describe('#7912 the monitor\'s request', () => {
  const request = {
    program: 'git', args: ['worktree', 'remove', 'line one\nline two é ✓'], cwd: '/repo', dir: '/repo/x', stallMs: 600, lookMs: 100,
  };

  test('the monitor\'s request ends with a newline', () => {
    let options = null;
    const spawnSync = (file, argv, opts) => {
      options = opts;
      return { status: 1, signal: null, stdout: '', stderr: 'no monitor', pid: 0 };
    };

    runWatchedGit(request.args, { cwd: request.cwd, watch: { dir: 'x', stallMs: 600, lookMs: 100 } }, { spawnSync });

    assert.ok(options.input.endsWith('\n'));
    assert.equal(options.input.split('\n').length, 2, 'exactly one newline');
    assert.deepEqual(JSON.parse(options.input), { ...request, dir: path.resolve(request.cwd, 'x') });
  });

  test('the monitor stops reading at the newline', async () => {
    const bytes = Buffer.from(`${JSON.stringify(request)}\n`, 'utf8');
    const inside = bytes.indexOf(Buffer.from('é', 'utf8')) + 1;
    let askedAgain = false;
    let released = false;
    async function* stream() {
      try {
        yield bytes.subarray(0, inside);
        yield bytes.subarray(inside);
        askedAgain = true;
      } finally {
        released = true;
      }
    }

    assert.deepEqual(await readRequest(stream()), request);
    assert.equal(askedAgain, false);
    assert.equal(released, true, 'a stdin that is not let go would keep the monitor alive');
  });

  test('a stream that ends without a newline is still parsed', async () => {
    async function* stream() {
      yield Buffer.from(JSON.stringify(request), 'utf8');
    }

    assert.deepEqual(await readRequest(stream()), request);
  });
});
