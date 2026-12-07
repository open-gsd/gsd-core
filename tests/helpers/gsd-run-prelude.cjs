'use strict';

/**
 * gsd-run-prelude.cjs (#6047): the `gsd_run` function a workflow shell block finds already
 * defined when it runs for real (the runtime launcher defines it earlier in the same shell).
 * A test that extracts one block and runs it in a bare `bash` prepends this, so the block
 * reads its root from `gsd_run query project-context` exactly as shipped.
 */

const path = require('node:path');

const GSD_TOOLS = path.resolve(__dirname, '..', '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

/** Bash text defining `gsd_run` against this checkout's CLI; the path is single-quoted. */
function gsdRunPrelude() {
  return `gsd_run() { node '${GSD_TOOLS.replace(/'/g, `'\\''`)}' "$@"; }\n`;
}

module.exports = { gsdRunPrelude, GSD_TOOLS };
