/**
 * State IO seam (ADR-1239 Phase C-1, AC4 / #1680).
 *
 * Abstracts `.planning/` + config IO behind the negotiated `stateIO` axis
 * (host-integration.cts):
 *
 *   - `filesystem`           — most hosts: reads/writes under `.planning/` +
 *                              `configHome`. TODAY's behavior. Delegates to fs.
 *   - `sandboxed-storage`    — VS Code web (no arbitrary FS). Seam: a
 *                              host-supplied backend; fail-closed until Phase 5.
 *   - `session-log-append`   — pi (JSONL session log). Seam: host-supplied
 *                              backend; fail-closed until Phase 5.
 *
 * `filesystem` is the default and reproduces today's IO byte-for-behavior
 * (planning-workspace.cts keeps routing its fs ops; this seam is the
 * abstraction a non-filesystem host swaps in). `configHome` write-confinement
 * (ADR-1239 Phase B / #1679) applies to the filesystem path. One exception (#5120,
 * ADR-4629 guard roster "No raw STATE.md write outside the seam"): a write
 * whose destination is named `STATE.md` holds the STATE.md lock and goes
 * through the write seam (`platformWriteSync`), so a host writing through MCP
 * `gsd_write_state` cannot interleave with another STATE.md writer (the
 * #500/#905/#1230 lost-update family). The seam writes LF line endings and
 * one trailing newline, and normalizes spacing where the write changed the
 * document (#5165; a new file is normalized whole), so those bytes are the
 * seam's, not the caller's. An existing STATE.md that is not a regular file
 * with a single name is refused with ENXIO. A path whose
 * directory is missing or is not a directory fails with ENOENT or ENOTDIR, and
 * a path ending in a separator with EISDIR, before any lock is attempted.
 * ADR-3408 Amendment 4 places this write in section 8.3.
 * The first such write also loads state.cjs, which registers its process exit
 * handler for held locks. Every other destination is still written exactly
 * as given.
 *
 * Minimal seam: the host-backend protocol is fixed when a real non-filesystem
 * host lands (Phase 5 / #1682).
 */
'use strict';

import fs from 'node:fs';
import nodePath from 'node:path';
import { realPathOnDisk, resolveThroughAncestor, validatePath } from './security.cjs';

export type StateIOMode = 'filesystem' | 'sandboxed-storage' | 'session-log-append';

export interface StateIOAdapter {
  readonly io: StateIOMode;
  read(path: string): string;
  write(path: string, content: string): void;
}

export interface StateIOBackend {
  read(path: string): string;
  write(path: string, content: string): void;
}

export interface CreateStateIOOptions {
  /** Required for non-filesystem modes: the host's storage backend. */
  backend?: StateIOBackend;
  /**
   * Required for `filesystem`: the directory every read/write is confined to
   * (#6146). A path resolving outside it (absolute, `..`, or via a symlink) is
   * rejected before any fs call.
   */
  root?: string;
}

/**
 * #5120: a STATE.md destination is written under the STATE.md lock, through the
 * write seam (ADR-3408 Amendment 4; see the module header). `statePath` is the
 * confined STATE.md location (its final component unresolved), `requested` the
 * caller's spelling, and `name` how errors refer to it: an MCP client is never
 * shown a resolved absolute path (#6146). `confineAgain` is the confinement of
 * `requested`, run once more under the lock.
 */
function writeStateMdThroughSeam(statePath: string, requested: string, name: string, content: string, confineAgain: () => void): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #5120: loaded on first STATE.md write (see above)
  const { withStateLock } = require('./state.cjs') as { withStateLock: <T>(statePath: string, fn: () => T) => T };
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #5120: loaded on first STATE.md write (see above)
  const { platformWriteSync } = require('./shell-command-projection.cjs') as { platformWriteSync: (filePath: string, content: string) => void };
  refuseUnwritableStateMdPath(statePath, requested, name);
  // A symlink is refused before the lock too, so no lock file is made beside a link.
  if (fs.lstatSync(statePath, { throwIfNoEntry: false })?.isSymbolicLink()) refuseNonRegularStateMd(statePath, name);
  const parentDir = nodePath.dirname(nodePath.basename(requested) === 'STATE.md' ? requested : statePath);
  const before = parentIdentity(parentDir);
  withStateLock(statePath, () => {
    // The re-check covers the write, not the lock file, which is created O_EXCL and removed at once.
    refuseMovedStateMdParent(parentDir, before, name, confineAgain);
    refuseNonRegularStateMd(statePath, name);
    platformWriteSync(statePath, content);
  });
}

/** Which directory `dir` is now: its real path, device and inode. */
function parentIdentity(dir: string): string {
  const real = fs.realpathSync(dir);
  const { dev, ino } = fs.statSync(real, { bigint: true });
  return JSON.stringify([real, String(dev), String(ino)]);
}

/**
 * #5120: the lock wait can be long, and STATE.md's directory can be replaced
 * meanwhile, by a link out of the root among others. Refuse unless confinement
 * still holds and the parent is the directory that was checked before the wait.
 */
function refuseMovedStateMdParent(dir: string, before: string, name: string, confineAgain: () => void): void {
  let code = 'ESTALE';
  try {
    confineAgain();
    if (parentIdentity(dir) === before) return;
  } catch (err) {
    code = (err as NodeJS.ErrnoException).code ?? code;
  }
  throw Object.assign(
    new Error(`${code}: cannot write ${name}: its directory was replaced or left the root while the STATE.md lock was awaited`),
    { code },
  );
}

/**
 * #5120: an existing STATE.md that is not a regular file with a single name is
 * refused with ENXIO. The seam writes by rename, which would replace a symlink
 * with a private file, or detach one name of a hard link, and leave the shared
 * file with its old bytes. lstat opens nothing, so a FIFO cannot block here.
 * Called under the STATE.md lock, so no lock-respecting writer acts in between.
 */
function refuseNonRegularStateMd(filePath: string, name: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return; // a new STATE.md: the seam creates it
    throw err;
  }
  if (st.isFile() && st.nlink <= 1) return;
  const kind = st.isFile() ? `a hard link with ${st.nlink} names`
    : st.isSymbolicLink() ? 'a symlink'
      : st.isFIFO() ? 'a FIFO'
        : st.isCharacterDevice() || st.isBlockDevice() ? 'a device'
          : st.isSocket() ? 'a socket'
            : st.isDirectory() ? 'a directory'
              : 'a special file';
  throw Object.assign(
    new Error(`ENXIO: cannot write ${name}: STATE.md is not a regular file (it is ${kind}); refusing, so nothing is written through or over it`),
    { code: 'ENXIO' },
  );
}

/**
 * #5120: a path ending in a separator, or whose parent is missing or is not a
 * directory, fails before the lock. The lock file sits beside STATE.md, so
 * acquireStateLock would otherwise retry ENOENT for its whole 30-second budget.
 * The separator is read from `requested`: confinement strips it.
 */
function refuseUnwritableStateMdPath(statePath: string, requested: string, name: string): void {
  if (/[\\/]$/.test(requested)) {
    throw Object.assign(
      new Error(`EISDIR: cannot write ${name}: a path ending in a separator names a directory, not STATE.md`),
      { code: 'EISDIR' },
    );
  }
  const st = fs.statSync(nodePath.dirname(statePath)); // ENOENT / ENOTDIR propagate
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: cannot write ${name}: its parent is not a directory`), { code: 'ENOTDIR' });
  }
}

/** The root as confinement resolves it: a root that does not exist is named through its nearest existing folder. */
function resolveRoot(root: string): string {
  try {
    return realPathOnDisk(nodePath.resolve(root));
  } catch {
    return resolveThroughAncestor(nodePath.resolve(root), realPathOnDisk);
  }
}

/**
 * #7948: whether `file` names STATE.md: by that exact name, or as another name of the STATE.md entry of its folder.
 * The disk decides which names those are: another letter case, `STATE.md::$DATA` on Windows, or a hard link. A volume
 * with no inodes gives 0 for each file, so there only the letter case decides.
 */
function namesStateMd(file: string): boolean {
  const name = nodePath.basename(file);
  if (name === 'STATE.md') return true;
  try {
    // By the real folder, so a path through many folder links does not miss the entries.
    const folder = realPathOnDisk(nodePath.dirname(file));
    const [given, exact] = [name, 'STATE.md']
      .map((entry) => fs.lstatSync(nodePath.join(folder, entry), { bigint: true }));
    if (given.ino === 0n) return name.toLowerCase() === 'state.md';
    return given.dev === exact.dev && given.ino === exact.ino;
  } catch {
    return false;
  }
}

/**
 * The spellings of the root in a path of the caller: each folder above `requested` that is the root. A file system
 * call on that path names them in its error.
 */
function rootSpellingsIn(requested: string, resolvedRoots: string[]): string[] {
  const found: string[] = [];
  for (let at = nodePath.resolve(requested); nodePath.dirname(at) !== at; at = nodePath.dirname(at)) {
    try {
      if (resolvedRoots.includes(realPathOnDisk(at))) found.push(at);
    } catch { /* not there */ }
  }
  return found;
}

/**
 * Read, write, lock, lstat and seam errors carry absolute paths. Replace the root in them with
 * its basename and keep `code`: as configured, as resolved before the lock wait
 * (`resolvedBefore`, the spelling the STATE.md path was built from), as it
 * resolves now, because a linked root can be retargeted during the wait (#5120),
 * in the form of `fs.realpathSync`, and as the caller spells it in `requested` (#7948).
 */
function withoutRootPath(err: unknown, root: string, resolvedBefore: string, requested: string): Error {
  const { message, code } = err as NodeJS.ErrnoException;
  const base = nodePath.basename(root);
  let text = String(message);
  // Longest first, so a spelling that contains another is replaced whole.
  const resolved = [resolvedBefore, resolveRoot(root)];
  let followed = nodePath.resolve(root);
  try {
    followed = fs.realpathSync(followed);
  } catch { /* not there: the configured spelling stands */ }
  const spellings = [...resolved, followed, nodePath.resolve(root), ...rootSpellingsIn(requested, resolved)]
    .sort((a, b) => b.length - a.length);
  for (const absolute of spellings) {
    text = text.split(absolute).join(base);
  }
  return Object.assign(new Error(text), code === undefined ? {} : { code });
}

export function createStateIO(
  { io }: { io: StateIOMode },
  options: CreateStateIOOptions = {},
): StateIOAdapter {
  if (io !== 'filesystem' && io !== 'sandboxed-storage' && io !== 'session-log-append') {
    throw new TypeError(`createStateIO: io must be 'filesystem' | 'sandboxed-storage' | 'session-log-append' (got ${JSON.stringify(io)})`);
  }
  if (io === 'filesystem') {
    // fs delegation confined to `root` (#6146): fail closed without one.
    const root = options.root;
    if (typeof root !== 'string' || root === '') {
      throw new TypeError("createStateIO: io 'filesystem' requires a non-empty options.root");
    }
    // Absolute paths only: a relative path would otherwise resolve silently
    // against `root`, while the MCP dispatch resolves it against the cwd.
    const confine = (path: string): string => {
      if (!nodePath.isAbsolute(path)) {
        throw new TypeError(`state path must be absolute (got ${JSON.stringify(path)})`);
      }
      // #7948: by the spelling of the disk, as `resolveRoot` names the root.
      const inside = validatePath(path, root, { allowAbsolute: true, realpath: realPathOnDisk });
      // Fixed text: the helper's message carries the resolved escaping path and the
      // real root, an existence/realpath oracle for an untrusted MCP client.
      if (!inside.safe) throw new Error(`state path must be inside ${nodePath.basename(root)}/`);
      return inside.resolved;
    };
    return Object.freeze({
      io: 'filesystem',
      read(path: string) {
        const target = confine(path);
        const resolvedRoot = resolveRoot(root);
        try {
          return fs.readFileSync(target, 'utf-8');
        } catch (err) {
          throw withoutRootPath(err, root, resolvedRoot, path);
        }
      },
      write(path: string, content: string) {
        const target = confine(path);
        // Case-sensitive, like the rest of the STATE.md write path: the engine
        // only ever names it path.join(planningDir, 'STATE.md'), and both the
        // drift lint and the test-time guard match that name exactly. Another name of
        // that entry is STATE.md too, when the file is there (#7948): `state.md` on a
        // case-insensitive filesystem has no lock only when it creates the file.
        const stateNamed = namesStateMd(path);
        if (!stateNamed && nodePath.basename(target) !== 'STATE.md') {
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- #5120: loaded on first write
          const seam = require('./shell-command-projection.cjs') as { platformWriteInPlaceSync: (f: string, c: string, e: 'utf-8') => void };
          const rootBefore = resolveRoot(root);
          try {
            seam.platformWriteInPlaceSync(target, content, 'utf-8');
          } catch (err) {
            throw withoutRootPath(err, root, rootBefore, path);
          }
          return;
        }
        // The STATE.md location itself: confinement resolves a symlink, and the lock and
        // the regular-file check belong to the name, not to what a link points at.
        let statePath: string = target;
        if (stateNamed) {
          try {
            statePath = nodePath.join(realPathOnDisk(nodePath.dirname(path)), 'STATE.md');
          } catch { /* the parent cannot be resolved; refused below from `target` */ }
        }
        const resolvedRoot = resolveRoot(root);
        const relative = nodePath.relative(resolvedRoot, statePath).split(nodePath.sep);
        const name = relative[0] === '..' ? 'STATE.md' : [nodePath.basename(root), ...relative].join('/');
        try {
          writeStateMdThroughSeam(statePath, path, name, content, () => { confine(path); });
        } catch (err) {
          throw withoutRootPath(err, root, resolvedRoot, path);
        }
      },
    });
  }
  // sandboxed-storage / session-log-append: host backend, fail-closed until bound.
  const backend = options.backend;
  const unbound = (): never => {
    throw new Error(
      `${io} stateIO: no host backend bound — non-filesystem state requires a backend (Phase 5 wires the concrete host).`,
    );
  };
  if (!backend || typeof backend.read !== 'function' || typeof backend.write !== 'function') {
    return Object.freeze({ io, read: unbound, write: unbound });
  }
  return Object.freeze({
    io,
    read(path: string) { return backend.read(path); },
    write(path: string, content: string) { backend.write(path, content); },
  });
}
