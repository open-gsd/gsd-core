'use strict';

/**
 * A private temporary directory for a whole test file (#7975).
 *
 * The statusline and the context monitor keep their files in the temporary
 * directory itself only when no other user has access to it. A test that reads
 * those files at `os.tmpdir()` calls this once, before the first use of
 * `os.tmpdir()`. Children that inherit `process.env` get the same directory.
 */

const { after } = require('node:test');
const { cleanup, createTempDir } = require('../helpers.cjs');

const TMP_KEYS = ['TMPDIR', 'TEMP', 'TMP'];

function usePrivateTmpdir() {
  const dir = createTempDir('gsd-private-tmp-'); // mkdtemp: mode 0700
  const saved = TMP_KEYS.map((key) => [key, process.env[key]]);
  for (const key of TMP_KEYS) process.env[key] = dir;
  after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(dir);
  });
  return dir;
}

module.exports = { usePrivateTmpdir };
