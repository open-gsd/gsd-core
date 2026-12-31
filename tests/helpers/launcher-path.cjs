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

/** How a project-relative install finds its root: the start of its launcher path. */
const PROJECT_ROOT = '$(git rev-parse --show-toplevel 2>/dev/null || pwd)';

/** `folder`, a literal folder path, as it stands inside a double-quoted shell word. */
const inDoubleQuotes = (folder) => folder.replace(/\\/g, '/').replace(/[\\$`"]/g, '\\$&');

/**
 * The launcher word of an installed text of a runtime other than Claude Code. `root` is the
 * install root as the text writes it: `$HOME/.codex`, `${PROJECT_ROOT}/.github`, or
 * `inDoubleQuotes(configDir)`.
 */
const launcherWord = (root, name = 'gsd_run') => `"${root}/gsd-core/bin/${name}"`;

/** `text` with each `gsd_run` call written for the install at `root`; the rest is unchanged. */
const forInstall = (text, root) => text.split('gsd_run ').join(`${launcherWord(root)} `);

module.exports = { withLaunchers, LAUNCHER_BIN, PROJECT_ROOT, inDoubleQuotes, launcherWord, forInstall };
