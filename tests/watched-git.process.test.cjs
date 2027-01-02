'use strict';

/**
 * #7318: Watched Git Module, end to end. `tests/watched-git.test.cjs` drives the monitor's logic with fakes;
 * these cases need the processes themselves. No assertion is about elapsed time.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runNode } = require('./helpers/process-seam.cjs');

const {
  runWatchedGit, monitorGit, spawnLooker, REMOVE_STALL_MS, REMOVE_LOOK_MS,
} = require('../gsd-core/bin/lib/watched-git.cjs');

describe('#7888: a line of the looker after a first write that is short or fails', () => {
  const WATCHED_GIT = path.join(__dirname, '../gsd-core/bin/lib/watched-git.cjs');
  const WRITE_FAULT = path.join(__dirname, 'helpers', 'write-fault.cjs');

  for (const fault of ['short', 'EAGAIN']) {
    test(`${fault}: the total is written in full one time`, (t) => {
      const root = createTempDir('gsd-7888-look-');
      t.after(() => cleanup(root));
      fs.writeFileSync(path.join(root, 'file'), '');
      // One look only, and an interval that no walk of one file reaches, so the output is the one line.
      const result = runNode(['-r', WRITE_FAULT, WATCHED_GIT, '--look', root, '3600000'], {
        env: { ...process.env, TEST_WRITE_FAULT: fault, TEST_WRITE_FAULT_ONE_LOOK: '1' },
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, '{"total":1}\n');
    });
  }
});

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

  // The monitor runs in this process, so that the test can answer each total the real looker reports: the
  // program deletes its next part only when told to, and no step depends on how fast anything starts.
  test('a program whose folder the looker sees shrinking is left to finish', async (t) => {
    const root = makeRoot(t);
    const watched = path.join(root, 'a watched folder');
    fs.mkdirSync(watched);
    for (let i = 0; i < 40; i += 1) fs.writeFileSync(path.join(watched, `file-${i}`), '');
    const goFiles = [path.join(root, 'go-1'), path.join(root, 'go-2')];
    const script = path.join(root, 'shrink.js');
    fs.writeFileSync(script, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const [dir, ...goFiles] = process.argv.slice(2);',
      '// The test holds stdin open: the program ends with the test.',
      "process.stdin.on('end', () => process.exit(1)).resume();",
      'const names = fs.readdirSync(dir);',
      'const parts = [names.slice(0, 20), names.slice(20)];',
      'setInterval(() => {',
      '  if (!fs.existsSync(goFiles[2 - parts.length])) return;',
      '  for (const name of parts.shift()) fs.unlinkSync(path.join(dir, name));',
      '  if (parts.length === 0) process.exit(0);',
      '}, 50);',
    ].join('\n'));

    let first = null;
    let pending = '';
    const hear = (chunk) => {
      const lines = (pending + String(chunk)).split('\n');
      pending = lines.pop();
      for (const { total } of lines.map((line) => JSON.parse(line))) {
        if (total === undefined) continue;
        if (first === null) {
          first = total;
          fs.writeFileSync(goFiles[0], '');
        } else if (total < first) {
          fs.writeFileSync(goFiles[1], '');
        }
      }
    };

    const answer = await monitorGit({ stallMs: 120_000, lookMs: 250 }, {
      spawnGit: () => spawn(process.execPath, [script, watched, ...goFiles], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
      spawnLooker: () => {
        const looker = spawnLooker(watched, 250);
        looker.stdout.on('data', hear);
        return looker;
      },
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
    });

    assert.equal(answer.stalled, false, answer.stderr);
    assert.equal(answer.status, 0, answer.stderr);
    assert.equal(answer.counted, true);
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
      'const [watched, pidFile] = process.argv.slice(2);',
      '// The holder ends by itself once the watched folder is removed, also when its pid was never written.',
      'const holderCode = "setInterval(() => { if (!require(\'node:fs\').existsSync(process.argv[1])) process.exit(0); }, 200);";',
      "const holder = spawn(process.execPath, ['-e', holderCode, watched], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, cwd: require('node:os').tmpdir() });",
      'holder.unref();',
      "require('node:fs').writeFileSync(pidFile, String(holder.pid));",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    // The window is wide, so that the monitor's own looker has reported a total long before it ends, also on a
    // loaded machine.
    const result = runWatchedGit([script, watched, pidFile], { cwd: root, program: process.execPath, watch: { dir: watched, lookMs: 500, stallMs: 20_000 } });

    // The program that holds the pipes is not git's to kill; end it here, before the folder is removed.
    let holderWasThere = false;
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      // 0 would signal this test's own process group.
      holderWasThere = pid > 0 && process.kill(pid);
    } catch { /* never started, or gone */ }

    assert.equal(result.stalled, true, result.stderr);
    assert.equal(holderWasThere, true, `the process that holds the pipes outlived the run: ${result.stderr}`);
    assert.equal(result.counted, true, 'the monitor heard a total from the looker it started');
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

  test('the monitor takes its request from the first line alone (#7912)', async (t) => {
    const root = makeRoot(t);
    const monitor = spawn(process.execPath, [require.resolve('../gsd-core/bin/lib/watched-git.cjs'), '--monitor'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    t.after(() => {
      monitor.stdin.destroy();
      if (monitor.exitCode === null && monitor.signalCode === null) monitor.kill('SIGKILL');
    });
    // The monitor may end before the write is through; the answer below is what is judged.
    monitor.stdin.on('error', () => {});
    const stdout = [];
    const stderr = [];
    monitor.stdout.on('data', (chunk) => stdout.push(chunk));
    monitor.stderr.on('data', (chunk) => stderr.push(chunk));
    const closed = new Promise((resolve, reject) => {
      monitor.on('error', reject);
      monitor.on('close', resolve);
    });

    // A monitor that parses past the newline fails on the second line at once. Stdin does end, so that such a
    // monitor cannot hang this test.
    monitor.stdin.end(`${JSON.stringify({
      program: 'git', args: ['--version'], cwd: root, dir: root, stallMs: REMOVE_STALL_MS, lookMs: REMOVE_LOOK_MS,
    })}\nnot a request`);
    const code = await closed;

    assert.equal(code, 0, Buffer.concat(stderr).toString('utf8'));
    const answer = JSON.parse(Buffer.concat(stdout).toString('utf8'));
    assert.equal(answer.status, 0, answer.stderr);
    assert.equal(answer.stalled, false);
    assert.match(answer.stdout, /git version/);
  });
});
