#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// SessionStart hook: put the installed gsd-core `bin/` directory (which holds `gsd_run`) on the
// PATH of every later Bash tool call in this Claude Code session (#5465). Each such hook of a
// session chooses the same install (#7875).
//
// Why a hook: a shipped Bash block calls `gsd_run` as one plain command (ADR-7874 D7), so the
// session needs it on PATH. Claude Code provides $CLAUDE_ENV_FILE only to SessionStart, Setup,
// CwdChanged and FileChanged hooks, never to a workflow Bash block.
//
// Fail-open and side-effect-minimal by design: it only ever appends one line to the file Claude Code
// hands to SessionStart hooks, only for a directory that contains an installed `gsd_run`, and any
// problem (no variable, no gsd_run, unwritable file) exits 0 without output.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { allow } = require('./lib/hook-exit.js');
const { hasGitEntry } = require('./lib/git-head-tree.js');

/**
 * The `bin/` directory of the install in `root` (`<root>/gsd-core/bin`). Returns the real path, or
 * null when `gsd_run` is not there, when PATH cannot hold the directory (a POSIX path with `:`), or
 * when `owner` is given and its user does not own both `owner.folder` and `gsd_run` (#7875).
 */
function installBinDir(root, owner = null) {
  try {
    // `.native` (realpath(3)) returns the spelling stored on disk; the JS realpathSync keeps the caller's letter
    // case on a case-insensitive volume, so one install reached by two spellings would persist two PATH lines (#6107).
    const bin = fs.realpathSync.native(path.join(root, 'gsd-core', 'bin'));
    if (process.platform !== 'win32' && bin.includes(':')) return null;
    const gsdRun = fs.statSync(path.join(bin, 'gsd_run'));
    if (!gsdRun.isFile()) return null;
    if (owner && (gsdRun.uid !== owner.uid || fs.statSync(owner.folder).uid !== owner.uid)) return null;
    return bin;
  } catch {
    return null;
  }
}

/** The user that runs this hook, or null where the platform has no user ids. */
function currentUid() {
  return process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * The `bin/` directory next to this hook's install root: hooks live in `<root>/hooks/` and the
 * runtime in `<root>/gsd-core/` for global, project-local and plugin layouts alike.
 */
function resolveBinDir(hookDir) {
  return installBinDir(path.join(hookDir, '..'));
}

/** The folder with the nearest `.git` at or above `dir` that git does not pass over, or null. */
function nearestRepoFolder(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (hasGitEntry(at)) return at;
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
 * effect. Each of the first three counts only when `uid` owns it (another user of the machine can
 * write a folder above the session).
 */
function chooseInstall({ projectDir, configDir, hookDir, uid = currentUid() }) {
  const candidates = [];
  if (projectDir) {
    const top = nearestRepoFolder(projectDir);
    for (const folder of [projectDir, top, top && mainCheckout(top)]) {
      if (folder) candidates.push([path.join(folder, '.claude'), uid === null ? null : { folder, uid }]);
    }
  }
  if (configDir) candidates.push([configDir, null]);
  for (const [root, owner] of candidates) {
    const bin = installBinDir(root, owner);
    if (bin !== null) return bin;
  }
  return resolveBinDir(hookDir);
}

/**
 * The directory as the bash that sources $CLAUDE_ENV_FILE spells it. On Windows the env file is
 * sourced by Git Bash, where `:` separates PATH entries and a drive letter is `/c/...`. A
 * native `C:\Users\x\...` would split at the colon and never resolve.
 */
function shellPath(dir, platform = process.platform) {
  if (platform !== 'win32') return dir;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(dir);
  const rest = (m ? m[2] : dir.replace(/^[\\/]+/, '')).replace(/\\/g, '/');
  return m ? `/${m[1].toLowerCase()}/${rest}` : dir.replace(/\\/g, '/');
}

/** The line this hook writes: `export PATH='<dir>':"$PATH"` with `'` escaped. */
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
