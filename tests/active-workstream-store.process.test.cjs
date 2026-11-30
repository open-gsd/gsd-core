'use strict';

// Cases of the `init --ws` carry (#5328) that need a real process: a reader that meets a named pipe can only be
// bounded from outside. The other carry cases are in tests/active-workstream-store.unit.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, saveSessionEnv, restoreSessionEnv, clearSessionEnv } = require('./helpers.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { runHook, runNode } = require('./helpers/process-seam.cjs');
const { carryDirOf } = require('./helpers/workstream-carry.cjs');
const { INIT_WORKSTREAM_KEY_PREFIX: PREFIX } = require('../gsd-core/bin/lib/active-workstream-store.cjs');

test('a FIFO named like a carry never blocks a read or a record (child processes bound the named-pipe read)', (t) => {
  const saved = saveSessionEnv();
  clearSessionEnv();
  t.after(() => restoreSessionEnv(saved));
  const base = createTempDir('gsd-carry-fifo-');
  const session = path.basename(base);
  const dir = carryDirOf(t, base, session, 1_000_000);
  t.after(() => cleanup(base));
  const fifoSession = `${session}-fifo`;
  const fifo = path.join(dir, `${PREFIX}${fifoSession}`);
  const made = runHook(fifo, [], { interpreter: 'mkfifo', timeoutMs: PROBE_TIMEOUT_MS });
  if (made.exitCode !== 0) return t.skip('mkfifo is not available');
  t.after(() => cleanup(fifo));
  const lib = path.resolve(__dirname, '../gsd-core/bin/lib/active-workstream-store.cjs');
  const run = (code) => runNode(['-e', code, lib, base, fifoSession, session], { timeoutMs: PROBE_TIMEOUT_MS });
  const peeked = run('const s = require(process.argv[1]); console.log(JSON.stringify(s.peekInitWorkstream(process.argv[2], process.argv[3], 0)));');
  assert.equal(peeked.timedOut, false, 'peek returned instead of blocking');
  assert.equal(peeked.exitCode, 0, peeked.stderr);
  assert.equal(peeked.stdout.trim(), '[]', 'a FIFO reads as lapsed');
  const recorded = run('const s = require(process.argv[1]); console.log(String(s.recordInitWorkstream(process.argv[2], process.argv[4], "beta", Date.now())));');
  assert.equal(recorded.timedOut, false, 'record returned instead of blocking');
  assert.equal(recorded.exitCode, 0, recorded.stderr);
  assert.equal(recorded.stdout.trim(), 'true');
  assert.equal(fs.existsSync(fifo), false, 'the sweep removes the FIFO');
});
