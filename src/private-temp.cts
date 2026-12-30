/**
 * Private temporary folders — the one owner of every GSD folder below the
 * temporary directory of the system.
 *
 * A folder is used when lstat shows a real folder, the owner is the current
 * user, and users other than the owner and the group cannot write to it; its
 * mode is then 0700. Windows (and a host with no getuid) has no owner or mode
 * to check: the folder keeps its name and no check is made.
 *
 * os.tmpdir() is resolved on each call, never once at load (#6333).
 *
 * hooks/lib/private-temp.js is the copy for hooks, which do not require the
 * compiled library; tests/private-temp.test.cjs holds both to one table.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface FolderOptions {
  /** Make an absent folder. Without it nothing is made. */
  create?: boolean;
}

function currentUid(): number | null {
  return process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** Whether `dir` is a private folder of `uid`. An accepted folder is set to mode 0700. */
function isPrivate(dir: string, uid: number): boolean {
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

/**
 * Whether the folder `dir` can be used. With `create`, an absent one is made
 * with mode 0700; its parent must be there.
 */
function usePrivateDir(dir: string, { create = true }: FolderOptions = {}): boolean {
  const uid = currentUid();
  if (uid === null) {
    if (create) fs.mkdirSync(dir, { recursive: true });
    return true;
  }
  if (create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      // Something is there, perhaps made by a second process just now: check it.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  return isPrivate(dir, uid);
}

function unusableFolderMessage(dirs: string[]): string {
  return `GSD cannot use ${dirs.join(' or ')}: a temporary folder of GSD must be a real folder of the current user ` +
    'that other users cannot write to. Remove or rename what is there, or set TMPDIR to a folder of your own.';
}

/**
 * The private folder for `name` below the temporary directory:
 * `<name>-<uid>` when it is there and private, else `<name>`, else `<name>-<uid>`.
 * With no private folder, throws when `create` is set and returns null otherwise.
 */
function privateTempDir(name: string, options?: { create?: true }): string;
function privateTempDir(name: string, options: FolderOptions): string | null;
function privateTempDir(name: string, { create = true }: FolderOptions = {}): string | null {
  const tmp = os.tmpdir();
  const plain = path.join(tmp, name);
  const uid = currentUid();
  if (uid === null) {
    if (create) fs.mkdirSync(plain, { recursive: true });
    return plain;
  }
  const own = path.join(tmp, `${name}-${uid}`);
  if (isPrivate(own, uid)) return own;
  if (!create) return isPrivate(plain, uid) ? plain : null;
  fs.mkdirSync(tmp, { recursive: true });
  if (usePrivateDir(plain)) return plain;
  if (usePrivateDir(own)) return own;
  throw new Error(unusableFolderMessage([plain, own]));
}

/**
 * The folder of the statusline context files: the temporary directory itself
 * when it belongs to the current user and no other user has access to it, else
 * the private `gsd` folder.
 */
function contextTempDir({ create = true }: FolderOptions = {}): string | null {
  const tmp = os.tmpdir();
  const uid = currentUid();
  if (uid === null) return tmp;
  try {
    const st = fs.statSync(tmp);
    if (st.uid === uid && (st.mode & 0o077) === 0) return tmp;
  } catch {
    // An absent temporary directory is made below, with the folder.
  }
  return privateTempDir('gsd', { create });
}

/** What is at `file`: nothing, a regular file of the current user, or something else. */
function ownFileState(file: string): 'absent' | 'own' | 'other' {
  const st = lstatOrNull(file);
  if (!st) return 'absent';
  const uid = currentUid();
  if (uid === null) return 'own';
  return st.isFile() && st.uid === uid ? 'own' : 'other';
}

export = {
  usePrivateDir,
  privateTempDir,
  contextTempDir,
  ownFileState,
  unusableFolderMessage,
};
