/**
 * Private temporary folders — the one owner of every GSD folder below the
 * temporary directory of the system.
 *
 * A folder is used when lstat shows a real folder, the owner is the current
 * user, and users other than the owner and the group cannot write to it; its
 * mode is then 0700. Windows (and a host with no getuid) has no owner or mode
 * to check: the folder keeps its name and no check is made. A temporary
 * directory that others can write to, with no sticky bit, is not used.
 * os.tmpdir() is resolved on each call, never once at load (#6333).
 * hooks/lib/private-temp.js is the copy for hooks. Both copies have
 * privateTempDir, usePrivateDir, ownFileState and unusableFolderMessage, held
 * to one table by tests/private-temp.test.cjs. contextTempDir and the context
 * file functions are in the hook copy only; ownFileRefusal is in this copy only.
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
    'that other users cannot write to. Remove or rename what is there, or set TMPDIR to a folder of your own ' +
    'on a file system that keeps file modes.';
}

/**
 * Whether other users can replace an entry of the folder `dir`: they can write
 * to it and it has no sticky bit. A link is judged by its target.
 */
function entriesCanBeReplaced(dir: string): boolean {
  try {
    const { mode } = fs.statSync(dir);
    return (mode & 0o002) !== 0 && (mode & 0o1000) === 0;
  } catch {
    return false;
  }
}

function unusableTmpMessage(tmp: string): string {
  return `GSD cannot use ${tmp}: other users can write to it and it has no sticky bit. ` +
    'Set TMPDIR to a folder of your own on a file system that keeps file modes.';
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
  if (create) fs.mkdirSync(tmp, { recursive: true });
  if (entriesCanBeReplaced(tmp)) {
    if (create) throw new Error(unusableTmpMessage(tmp));
    return null;
  }
  const own = path.join(tmp, `${name}-${uid}`);
  if (isPrivate(own, uid)) return own;
  if (!create) return isPrivate(plain, uid) ? plain : null;
  if (usePrivateDir(plain)) return plain;
  if (usePrivateDir(own)) return own;
  throw new Error(unusableFolderMessage([plain, own]));
}

/** What is at `file`: nothing, a regular file of the current user, or something else. */
function ownFileState(file: string): 'absent' | 'own' | 'other' {
  const st = lstatOrNull(file);
  if (!st) return 'absent';
  const uid = currentUid();
  if (uid === null) return 'own';
  return st.isFile() && st.uid === uid ? 'own' : 'other';
}

/** Whether lstat shows a real folder of `uid` at `dir`, whatever its mode. */
function isOwnFolder(dir: string, uid: number): boolean {
  const st = lstatOrNull(dir);
  return st !== null && st.isDirectory() && st.uid === uid;
}

/**
 * Why a file of the current user at `<name>-<uid>/<sub>/<file>` or
 * `<name>/<sub>/<file>` below the temporary directory is refused, or null. With
 * no such file there is nothing to refuse. A file behind a link, or in a folder
 * of another user, is no such file.
 */
function ownFileRefusal(name: string, sub: string, file: string): string | null {
  const uid = currentUid();
  if (uid === null) return null;
  const tmp = os.tmpdir();
  for (const base of [path.join(tmp, `${name}-${uid}`), path.join(tmp, name)]) {
    const dir = path.join(base, sub);
    if (!isOwnFolder(base, uid) || !isOwnFolder(dir, uid) || ownFileState(path.join(dir, file)) !== 'own') continue;
    if (entriesCanBeReplaced(tmp)) return unusableTmpMessage(tmp);
    const refused = [base, dir].find((folder) => !isPrivate(folder, uid));
    if (refused !== undefined) return unusableFolderMessage([refused]);
  }
  return null;
}

export = {
  usePrivateDir,
  privateTempDir,
  ownFileState,
  ownFileRefusal,
  unusableFolderMessage,
};
