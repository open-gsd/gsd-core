'use strict';

/**
 * A preload (`node -r`) that faults the first `fs.writeSync` of a child process on one descriptor. It is the
 * write seam of the #1008 tests for a program that runs as its own process.
 *
 * `TEST_WRITE_FAULT` is `short` (the call accepts `SHORT_BYTES` bytes) or an errno such as `EAGAIN` or `EPIPE`
 * (the call writes nothing and throws). `TEST_WRITE_FAULT_FD` is the descriptor, 1 by default. Later calls are
 * the real ones. `TEST_WRITE_FAULT_ONE_LOOK=1` drops each timer, so that a looker of watched-git ends after one
 * look.
 */

const fs = require('node:fs');

const SHORT_BYTES = 7;
const fault = process.env.TEST_WRITE_FAULT;
const target = Number(process.env.TEST_WRITE_FAULT_FD || 1);
const real = fs.writeSync;
let armed = Boolean(fault);

fs.writeSync = function writeSyncWithFault(fd, data, ...rest) {
  if (!armed || fd !== target) return real.call(fs, fd, data, ...rest);
  armed = false;
  if (fault !== 'short') throw Object.assign(new Error(`injected ${fault}`), { code: fault, syscall: 'write' });
  let bytes = Buffer.from(data);
  if (typeof data !== 'string') {
    const offset = rest[0] ?? 0;
    bytes = bytes.subarray(offset, offset + (rest[1] ?? bytes.length - offset));
  }
  return real.call(fs, fd, bytes, 0, Math.min(SHORT_BYTES, bytes.length));
};

if (process.env.TEST_WRITE_FAULT_ONE_LOOK === '1') global.setTimeout = () => undefined;
