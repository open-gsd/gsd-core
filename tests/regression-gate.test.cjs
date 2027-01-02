'use strict';

// #7879: the regression gate with a fake runner. No process is started and nothing waits.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { regressionGate, runRegressionGate, win32TaskkillArgs, RUNNER_HELPER } = require('../gsd-core/bin/lib/regression-gate.cjs');

/** Runs the gate on a project with a test command; the runner records each call and returns at once. */
async function gate(t, { priorFiles = ['tests/a.test.js'], exitCode = 0 } = {}) {
  const cwd = createTempDir('gsd-7879-gate-');
  t.after(() => cleanup(cwd));
  const planningDir = path.join(cwd, '.planning');
  fs.mkdirSync(planningDir);
  fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ workflow: { test_command: 'node -e 0' } }));
  const calls = [];
  const run = (call) => {
    calls.push(call);
    return { exitCode, output: '' };
  };
  const answer = await regressionGate({ cwd, planningDir, priorFiles }, { run });
  return { answer, calls };
}

describe('#7879: the regression gate with a fake runner', () => {
  test('without configuration the runner receives the default limit', async (t) => {
    const { answer, calls } = await gate(t);
    assert.deepEqual(calls.map((call) => Number(call.timeoutSeconds)), [600]);
    assert.deepEqual([answer.block, answer.exit_code], [false, 0]);
  });

  test('exit code 124 of the runner gives the aborted answer', async (t) => {
    const { answer } = await gate(t, { exitCode: 124 });
    assert.deepEqual([answer.block, answer.exit_code], [true, 124]);
    assert.match(answer.message, /REGRESSION GATE ABORTED/);
  });

  test('with no prior file the runner is not called', async (t) => {
    const { answer, calls } = await gate(t, { priorFiles: [] });
    assert.equal(calls.length, 0);
    assert.equal(answer.block, false);
  });

  test('the synchronous gate refuses a thenable runner instead of blocking on a success', (t) => {
    const cwd = createTempDir('gsd-7879-gate-');
    t.after(() => cleanup(cwd));
    const planningDir = path.join(cwd, '.planning');
    fs.mkdirSync(planningDir);
    const answer = runRegressionGate(
      { cwd, planningDir, priorFiles: ['tests/a.test.js'], command: 'true' },
      { run: () => Promise.resolve({ exitCode: 0, output: '' }) },
    );
    assert.deepEqual([answer.block, answer.reason, answer.exit_code], [true, 'async-runner', 1]);
  });

  test('a zero or negative timeout is not a timeout: the default limit is used', async (t) => {
    for (const timeoutSeconds of [0, -5]) {
      const cwd = createTempDir('gsd-7879-gate-');
      t.after(() => cleanup(cwd));
      const planningDir = path.join(cwd, '.planning');
      fs.mkdirSync(planningDir);
      const calls = [];
      const answer = await regressionGate(
        { cwd, planningDir, priorFiles: ['tests/a.test.js'], command: 'true', timeoutSeconds },
        { run: (call) => { calls.push(call); return { exitCode: 0, output: '' }; } },
      );
      assert.deepEqual([calls[0].timeoutSeconds, answer.block], [600, false], `timeoutSeconds ${timeoutSeconds}`);
    }
    const cwd = createTempDir('gsd-7879-gate-');
    t.after(() => cleanup(cwd));
    const planningDir = path.join(cwd, '.planning');
    fs.mkdirSync(planningDir);
    fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ workflow: { test_gate_timeout: -1 } }));
    const calls = [];
    await regressionGate(
      { cwd, planningDir, priorFiles: ['tests/a.test.js'], command: 'true' },
      { run: (call) => { calls.push(call); return { exitCode: 0, output: '' }; } },
    );
    assert.equal(calls[0].timeoutSeconds, 600, 'a non-positive configured test_gate_timeout falls back to the default');
  });

  test('a signal death of the runner is not a timeout', async (t) => {
    const cwd = createTempDir('gsd-7879-gate-');
    t.after(() => cleanup(cwd));
    const planningDir = path.join(cwd, '.planning');
    fs.mkdirSync(planningDir);
    const answer = await regressionGate(
      { cwd, planningDir, priorFiles: ['tests/a.test.js'], command: 'node -e "process.kill(process.pid, \'SIGKILL\')"', timeoutSeconds: 30 },
    );
    assert.deepEqual([answer.block, answer.reason, answer.exit_code], [true, 'test-failed', 1]);
  });

  test('on win32 the timeout kill selects taskkill for the whole tree, not only the shell', () => {
    assert.deepEqual(win32TaskkillArgs(4242), ['/T', '/F', '/PID', '4242']);
    assert.match(RUNNER_HELPER, /spawn\('taskkill', \['\/T', '\/F', '\/PID', String\(child\.pid\)\]/);
    assert.match(RUNNER_HELPER, /process\.platform === 'win32'/);
  });

  test('a timeout kills the runner grandchild, not only the shell', { skip: process.platform === 'win32' ? 'process-group kill is POSIX' : false }, async (t) => {
    const cwd = createTempDir('gsd-7879-gate-');
    t.after(() => cleanup(cwd));
    const planningDir = path.join(cwd, '.planning');
    fs.mkdirSync(planningDir);
    const marker = path.join(cwd, 'grandchild.pid');
    fs.writeFileSync(path.join(cwd, 'runner.sh'), `#!/bin/sh\nsleep 30 &\necho $! > ${marker}\nwait\n`);
    const answer = await regressionGate(
      { cwd, planningDir, priorFiles: ['tests/a.test.js'], command: 'sh runner.sh', timeoutSeconds: 1 },
    );
    assert.deepEqual([answer.block, answer.reason, answer.exit_code], [true, 'timeout', 124]);
    const pid = Number(fs.readFileSync(marker, 'utf-8').trim());
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the grandchild sleep must be dead');
  });
});
