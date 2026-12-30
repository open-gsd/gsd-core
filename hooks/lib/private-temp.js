'use strict';
// hooks/lib/private-temp.js — the hook copy of src/private-temp.cts (#7975). Hooks are standalone
// files staged at install, so they do not require the compiled library. Both copies have
// privateTempDir, usePrivateDir, ownFileState and unusableFolderMessage, and
// tests/private-temp.test.cjs holds them to one table. contextTempDir, contextFileName,
// findContextFile and writeContextFile are in this copy only.
//
// A folder is used when lstat shows a real folder, the owner is the current user, and users other
// than the owner and the group cannot write to it; its mode is then 0700. A temporary directory
// that others can write to, with no sticky bit, is not used. Windows (and a host with no getuid)
// has no owner or mode to check.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function currentUid() {
  return process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function isPrivate(dir, uid) {
  let st = lstatOrNull(dir);
  if (!st || !st.isDirectory() || st.uid !== uid || (st.mode & 0o002) !== 0) return false;
  if ((st.mode & 0o777) !== 0o700) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      return false;
    }
    st = lstatOrNull(dir);
  }
  return st !== null && st.isDirectory() && st.uid === uid && (st.mode & 0o777) === 0o700;
}

function usePrivateDir(dir, { create = true } = {}) {
  const uid = currentUid();
  if (uid === null) {
    if (create) fs.mkdirSync(dir, { recursive: true });
    return true;
  }
  if (create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  return isPrivate(dir, uid);
}

function unusableFolderMessage(dirs) {
  return `GSD cannot use ${dirs.join(' or ')}: a temporary folder of GSD must be a real folder of the current user ` +
    'that other users cannot write to. Remove or rename what is there, or set TMPDIR to a folder of your own ' +
    'on a file system that keeps file modes.';
}

/** Other users can write to `dir` and it has no sticky bit. A link is judged by its target. */
function entriesCanBeReplaced(dir) {
  try {
    const { mode } = fs.statSync(dir);
    return (mode & 0o002) !== 0 && (mode & 0o1000) === 0;
  } catch {
    return false;
  }
}

function unusableTmpMessage(tmp) {
  return `GSD cannot use ${tmp}: other users can write to it and it has no sticky bit. ` +
    'Set TMPDIR to a folder of your own on a file system that keeps file modes.';
}

/** `<name>-<uid>` when private, else `<name>`, else `<name>-<uid>`; none: throws with `create`, else null. */
function privateTempDir(name, { create = true, tmpdir = os.tmpdir() } = {}) {
  const plain = path.join(tmpdir, name);
  const uid = currentUid();
  if (uid === null) {
    if (create) fs.mkdirSync(plain, { recursive: true });
    return plain;
  }
  if (create) fs.mkdirSync(tmpdir, { recursive: true });
  if (entriesCanBeReplaced(tmpdir)) {
    if (create) throw new Error(unusableTmpMessage(tmpdir));
    return null;
  }
  const own = path.join(tmpdir, `${name}-${uid}`);
  if (isPrivate(own, uid)) return own;
  if (!create) return isPrivate(plain, uid) ? plain : null;
  if (usePrivateDir(plain)) return plain;
  if (usePrivateDir(own)) return own;
  throw new Error(unusableFolderMessage([plain, own]));
}

/** The temporary directory when only the current user has access to it, else the private `gsd` folder. */
function contextTempDir({ create = true, tmpdir = os.tmpdir() } = {}) {
  const uid = currentUid();
  if (uid === null) return tmpdir;
  try {
    const st = fs.statSync(tmpdir);
    if (st.uid === uid && (st.mode & 0o077) === 0) return tmpdir;
  } catch {
    // An absent temporary directory is made below, with the folder.
  }
  return privateTempDir('gsd', { create, tmpdir });
}

function ownFileState(file) {
  const st = lstatOrNull(file);
  if (!st) return 'absent';
  const uid = currentUid();
  if (uid === null) return 'own';
  return st.isFile() && st.uid === uid ? 'own' : 'other';
}

const contextFileName = (sessionId) => `claude-ctx-${sessionId}.json`;

/**
 * The context file to read for a session, or null when there is none. The file in the context
 * folder comes first. A statusline of an earlier version writes into the temporary directory
 * itself: that file is read when it is a regular file of the current user. Makes no file.
 */
function findContextFile(sessionId, { tmpdir = os.tmpdir() } = {}) {
  const name = contextFileName(sessionId);
  const dir = contextTempDir({ create: false, tmpdir });
  if (dir !== null) {
    const file = path.join(dir, name);
    if (lstatOrNull(file)) return file;
  }
  const earlier = path.join(tmpdir, name);
  return ownFileState(earlier) === 'own' ? earlier : null;
}

/**
 * Replace the context file at `file`. On POSIX what is there is removed and a new file of mode
 * 0600 is made with O_EXCL, so the write never goes through a link.
 */
function writeContextFile(file, data) {
  if (currentUid() === null) {
    fs.writeFileSync(file, data);
    return;
  }
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
}

module.exports = {
  usePrivateDir,
  privateTempDir,
  contextTempDir,
  ownFileState,
  unusableFolderMessage,
  contextFileName,
  findContextFile,
  writeContextFile,
};
