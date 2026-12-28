'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { runHook, runNode, requireExited } = require('./helpers/process-seam.cjs');

// #4030: where a real jq is installed, the stub answers to it on the filter the call sites bind PHASE_NUMBER with.
describe('jq-subset-stub parity (starts the real jq binary, so it needs a real process)', () => {
  const STUB = path.join(__dirname, 'helpers', 'jq-subset-stub.cjs');
  const env = () => isolatedEnv({ home: os.tmpdir() });
  const jq = (args, input) => requireExited(runNode([STUB, ...args], { input, env: env() }), 'jq-subset-stub');
  // `runHook` takes the binary as its interpreter and the first flag as its target.
  const realJq = (args, input) => requireExited(runHook(args[0], args.slice(1), { interpreter: 'jq', input, env: env() }), 'jq');
  const PHASE_NUMBER = '.phase_number // empty';

  for (const doc of ['{"phase_number":"05"}', '{"phase_number":0}', '{"phase_number":null}', '{"phase_number":false}', '{}']) {
    test(`${doc}: the stub agrees with real jq on -r and -er PHASE_NUMBER`, { skip: skipUnless('jq') }, () => {
      for (const flags of [['-r'], ['-er']]) {
        const stub = jq([...flags, PHASE_NUMBER], doc);
        const real = realJq([...flags, PHASE_NUMBER], doc);
        assert.deepEqual({ exitCode: stub.exitCode, stdout: stub.stdout }, { exitCode: real.exitCode, stdout: real.stdout }, flags.join(''));
      }
    });
  }
});
