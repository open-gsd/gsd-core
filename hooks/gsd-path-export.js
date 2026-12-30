#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// SessionStart hook: put the installed gsd-core `bin/` directory (which holds `gsd_run`) on the
// PATH of every later Bash tool call in this Claude Code session (#5465). Each such hook of a
// session chooses the same install (#7875).
//
// Why a hook: the resolver snippet (gsd-core/workflows/_runtime-launcher.snippet.sh) persists its
// PATH export through $CLAUDE_ENV_FILE, but Claude Code provides that variable only to SessionStart,
// Setup, CwdChanged and FileChanged hooks, never to a workflow Bash block. So the write never fired
// and a later block that called `gsd_run` without re-including the resolver got "command not found"
// (hidden by `2>/dev/null || echo <fallback>`). This hook writes the same line from the one place
// the variable exists. The snippet's in-block write stays for users who export it themselves.
//
// Fail-open and side-effect-minimal by design: it only ever appends one line to the file Claude Code
// hands to SessionStart hooks, only for a directory that contains an installed `gsd_run`, and any
// problem (no variable, no gsd_run, unwritable file) exits 0 without output.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { allow } = require('./lib/hook-exit.js');

/**
 * The `bin/` directory of the install in `root` (`<root>/gsd-core/bin`). Returns the real path, or
 * null when `gsd_run` is not there.
 */
function installBinDir(root) {
  try {
    // `.native` (realpath(3)) returns the spelling stored on disk; the JS realpathSync keeps the caller's letter
    // case on a case-insensitive volume, so one install reached by two spellings would persist two PATH lines (#6107).
    const bin = fs.realpathSync.native(path.join(root, 'gsd-core', 'bin'));
    return fs.statSync(path.join(bin, 'gsd_run')).isFile() ? bin : null;
  } catch {
    return null;
  }
}

/**
 * The `bin/` directory next to this hook's install root: hooks live in `<root>/hooks/` and the
 * runtime in `<root>/gsd-core/` for global, project-local and plugin layouts alike.
 */
function resolveBinDir(hookDir) {
  return installBinDir(path.join(hookDir, '..'));
}

/** The folder with the nearest `.git` at or above `dir`, or null. */
function nearestRepoFolder(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return at;
    if (path.dirname(at) === at) return null;
  }
}

/**
 * The main checkout of the linked worktree at `top`, or null. Only a `.git` file is followed, and
 * `locateGit` follows it only when the repository points back at it, so a planted file is ignored.
 */
function mainCheckout(top) {
  try {
    if (!fs.statSync(path.join(top, '.git')).isFile()) return null;
    const { locateGit } = require('./lib/git-head-tree.js');
    const { commonDir } = locateGit(top);
    return path.basename(commonDir) === '.git' ? path.dirname(commonDir) : null;
  } catch {
    return null;
  }
}

/**
 * The one Claude Code install of the session (ADR-7874 D7 point 3), as its `bin/` directory, or
 * null. The order: the `.claude` folder of the project folder, of the folder with the nearest `.git`
 * above it, and of the main checkout; then the configuration folder of the user; then the install of
 * this hook. Every GSD PATH hook of a session gets the same answer, so the order of the hooks has no
 * effect.
 */
function chooseInstall({ projectDir, configDir, hookDir }) {
  const roots = [];
  if (projectDir) {
    const top = nearestRepoFolder(projectDir);
    for (const folder of [projectDir, top, top && mainCheckout(top)]) {
      if (folder) roots.push(path.join(folder, '.claude'));
    }
  }
  if (configDir) roots.push(configDir);
  for (const root of roots) {
    const bin = installBinDir(root);
    if (bin !== null) return bin;
  }
  return resolveBinDir(hookDir);
}

/**
 * The directory as the bash that sources $CLAUDE_ENV_FILE spells it. On Windows the env file is
 * sourced by Git Bash, where `:` separates PATH entries and a drive letter is `/c/...`, which is
 * also what the resolver snippet writes (it derives the directory from bash's `$GSD_TOOLS`). A
 * native `C:\Users\x\...` would split at the colon and never resolve.
 */
function shellPath(dir, platform = process.platform) {
  if (platform !== 'win32') return dir;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(dir);
  const rest = (m ? m[2] : dir.replace(/^[\\/]+/, '')).replace(/\\/g, '/');
  return m ? `/${m[1].toLowerCase()}/${rest}` : dir.replace(/\\/g, '/');
}

/** The exact line the resolver snippet writes: `export PATH='<dir>':"$PATH"` with `'` escaped. */
function exportLine(binDir, platform = process.platform) {
  return `export PATH='${shellPath(binDir, platform).replace(/'/g, "'\\''")}':"$PATH"`;
}

/** A line of the env file that puts the `bin/` folder of a GSD install on PATH. */
const GSD_PATH_LINE = /^export PATH='.*[\\/]gsd-core[\\/]bin':"\$PATH"$/;

/**
 * Append the export to `envFile`, unless it is there and no other GSD PATH line follows it (the last
 * line that sources wins). Returns true when it wrote. Never throws.
 */
function persistPath(envFile, binDir) {
  try {
    const line = exportLine(binDir);
    let existing = '';
    try {
      existing = fs.readFileSync(envFile, 'utf8');
    } catch (e) {
      if (e && e.code !== 'ENOENT') return false;
    }
    const lines = existing.split(/\r?\n/);
    const at = lines.lastIndexOf(line);
    if (at !== -1 && !lines.slice(at + 1).some((later) => GSD_PATH_LINE.test(later))) return false;
    const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(envFile, `${prefix}${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function main() {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (typeof envFile !== 'string' || envFile.trim() === '') return;
  const binDir = chooseInstall({
    // Without the variable: Claude Code runs a command hook in the current directory of the session,
    // which is the `cwd` of the hook input. So the hook does not read stdin, which can stay open.
    projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    configDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    hookDir: __dirname,
  });
  if (binDir === null) return;
  persistPath(envFile, binDir);
}

if (require.main === module) {
  try {
    main();
  } catch {
    // A PATH convenience must never fail session start.
  }
  allow();
}

module.exports = { chooseInstall, resolveBinDir, shellPath, exportLine, persistPath };
