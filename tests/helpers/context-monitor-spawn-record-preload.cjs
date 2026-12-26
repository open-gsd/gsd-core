'use strict';

/**
 * Preload for a SPAWNED gsd-context-monitor.js: `child_process.spawn` records the call and starts nothing.
 *
 * On CRITICAL in a GSD project the hook starts `state record-session` detached and exits. A test that removes its
 * project folder afterwards would delete it under that recorder, STATE.md.lock included (PR #7495: the raw STATE.md
 * write guard reported the recorder's rename as unlocked). A test that runs the hook on such a folder loads this.
 *
 * Load it with `node --require <PRELOAD> <hook>` and name the record file in `GSD_TEST_SPAWN_RECORD`; the hook takes
 * `spawn` from `require('child_process')` after this has run, so it gets the replacement. An argument, not
 * NODE_OPTIONS, so that a preload already riding there stays. Without the variable, requiring this changes nothing.
 */

const fs = require('node:fs');

const recordFile = process.env.GSD_TEST_SPAWN_RECORD;

if (recordFile) {
  require('child_process').spawn = function spawnRecordedOnly(command, args, options) {
    fs.appendFileSync(recordFile, `${JSON.stringify({ command, args, options })}\n`);
    return { unref() {} };
  };
}

/** The recorded calls, oldest first; none when the hook recorded nothing. */
function readSpawns(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

module.exports = { PRELOAD: __filename, readSpawns };
