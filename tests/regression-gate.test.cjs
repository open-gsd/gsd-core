'use strict';

// #7879: the regression gate with a fake runner. No process is started and nothing waits.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { regressionGate } = require('../gsd-core/bin/lib/regression-gate.cjs');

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
});
