'use strict';

/**
 * launcher-path.cjs (#7875, ADR-7874 D7): a session has `gsd_run` and `gsd_exec` on PATH. A test that
 * runs a shipped shell fence in a bare shell gives that shell the same, from this checkout.
 */

const path = require('node:path');

const LAUNCHER_BIN = path.resolve(__dirname, '..', '..', 'gsd-core', 'bin');

/** A copy of `env` with `dir` first on its PATH; `dir` holds the launchers. */
function withLaunchers(env, dir = LAUNCHER_BIN) {
  // Windows spells the key `Path`; a second `PATH` key would leave the child to pick one.
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  return { ...env, [key]: [dir, env[key]].filter(Boolean).join(path.delimiter) };
}

module.exports = { withLaunchers, LAUNCHER_BIN };
