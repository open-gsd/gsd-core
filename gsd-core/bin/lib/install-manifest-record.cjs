"use strict";
/**
 * Install manifest per-file hash ownership (#5683).
 *
 * `gsd-file-manifest.json` records `sha256(file bytes)` per installed file,
 * keyed by path relative to the runtime config dir. `effort sync --apply`
 * rewrites installed agents, so it re-records exactly those files here.
 * `bin/install.js` fileHash delegates to this module: one hash function.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.fileHash = fileHash;
exports.tryFileHash = tryFileHash;
exports.recordManifestFileHashes = recordManifestFileHashes;
exports.recordManifestFileHashesResult = recordManifestFileHashesResult;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const node_crypto_1 = require("node:crypto");
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const MANIFEST_NAME = 'gsd-file-manifest.json';
/** SHA256 (lowercase hex) of a file's bytes — the manifest's per-file hash. */
function fileHash(filePath) {
    return (0, node_crypto_1.createHash)('sha256').update((0, node_fs_1.readFileSync)(filePath)).digest('hex');
}
/** Read size for tryFileHash's chunked hash. */
const HASH_CHUNK_BYTES = 1024 * 1024;
/**
 * fileHash that returns null instead of throwing, for a pre-rewrite hash. A
 * manifest key can name a FIFO, whose blocking read never returns (#6331), so
 * the open is non-blocking, the type is checked on the descriptor, and only a
 * regular file is read: exactly the size fstat reported, in chunks, with no
 * size cap, so it matches the installer's fileHash. It returns null when the
 * size, mtime or ctime (ns) changed during the read, or the path no longer
 * names the file read. A same-size rewrite inside one timestamp tick of the
 * filesystem changes none of them, which no stat comparison can detect.
 *
 * The open follows a leaf symlink on purpose: the key resolver already refuses
 * a symlinked component unless the user opted into symlinked destinations,
 * where one is legitimate, and a swap after its check needs write access to
 * the config dir, which could edit the manifest directly.
 */
function tryFileHash(filePath) {
    let fd;
    try {
        fd = (0, node_fs_1.openSync)(filePath, node_fs_1.constants.O_RDONLY | (node_fs_1.constants.O_NONBLOCK ?? 0));
        const st = (0, node_fs_1.fstatSync)(fd, { bigint: true });
        if (!st.isFile())
            return null;
        const size = Number(st.size);
        const hash = (0, node_crypto_1.createHash)('sha256');
        const buf = Buffer.allocUnsafe(Math.max(1, Math.min(size, HASH_CHUNK_BYTES)));
        let left = size;
        while (left > 0) {
            const n = (0, node_fs_1.readSync)(fd, buf, 0, Math.min(buf.length, left), null);
            if (n === 0)
                return null; // the file shrank while it was read: no partial hash
            hash.update(buf.subarray(0, n));
            left -= n;
        }
        const after = (0, node_fs_1.fstatSync)(fd, { bigint: true });
        if (after.size !== st.size || after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs)
            return null;
        const named = (0, node_fs_1.statSync)(filePath, { bigint: true }); // follows a leaf symlink, as the open did
        if (named.dev !== st.dev || named.ino !== st.ino)
            return null; // replaced while it was read
        return hash.digest('hex');
    }
    catch {
        return null;
    }
    finally {
        if (fd !== undefined) {
            try {
                (0, node_fs_1.closeSync)(fd);
            }
            catch { /* already closed */ }
        }
    }
}
/**
 * Update ONLY the manifest entries for `rewritten` files (under `configDir`),
 * and only those that were GSD-owned before the rewrite: `preHash` equal to the
 * recorded manifest entry. A file the user had already edited keeps its stale
 * entry so the next install still detects it and backs it up.
 * Returns false without writing when the manifest is absent, unparseable or
 * not the documented shape, or changed on disk (recordManifestFileHashesResult
 * says which); publishes via tmp + rename, keeping the manifest's
 * file mode. The installer writes the manifest without a lock, so there is no
 * lock to share. Conflict detection is best effort: when the manifest changed
 * on disk since it was read (a concurrent install), nothing is written. An
 * install that writes between that check and the rename can still be
 * overwritten; only a lock both writers take would close that window.
 */
function recordManifestFileHashes(configDir, rewritten) {
    return recordManifestFileHashesResult(configDir, rewritten) === 'written';
}
/** recordManifestFileHashes, returning why it did or did not write. */
function recordManifestFileHashesResult(configDir, rewritten) {
    if (rewritten.length === 0)
        return 'unchanged';
    const manifestPath = (0, node_path_1.join)(configDir, MANIFEST_NAME);
    let manifest;
    let raw;
    try {
        raw = (0, node_fs_1.readFileSync)(manifestPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return 'unavailable';
        manifest = parsed;
    }
    catch {
        return 'unavailable';
    }
    const files = manifest['files'];
    if (!files || typeof files !== 'object' || Array.isArray(files))
        return 'unavailable';
    const entries = files;
    let changed = false;
    for (const { path: absPath, preHash, key } of rewritten) {
        const rel = key ?? (0, node_path_1.relative)(configDir, absPath).replace(/\\/g, '/');
        if (rel === '' || rel.startsWith('..') || (0, node_path_1.isAbsolute)(rel))
            continue;
        if (preHash === null || entries[rel] !== preHash)
            continue;
        const hash = tryFileHash(absPath);
        if (hash === null)
            continue; // unreadable or not a regular file: leave its entry as recorded
        entries[rel] = hash;
        changed = true;
    }
    if (!changed)
        return 'unchanged';
    // An unpredictable name, created exclusively: nothing planted at a guessable
    // path (a symlink, a directory) can redirect or block the write.
    let tmpPath = '';
    let created = false; // only a tmp file this call created is ever removed
    try {
        tmpPath = `${manifestPath}.tmp.${process.pid}.${(0, node_crypto_1.randomBytes)(8).toString('hex')}`;
        const mode = (0, node_fs_1.statSync)(manifestPath).mode & 0o7777;
        const fd = (0, node_fs_1.openSync)(tmpPath, 'wx', mode);
        created = true;
        try {
            (0, node_fs_1.writeFileSync)(fd, JSON.stringify(manifest, null, 2));
            (0, node_fs_1.fchmodSync)(fd, mode); // the umask may have narrowed the create mode
        }
        finally {
            (0, node_fs_1.closeSync)(fd);
        }
        // #6331: best effort; a concurrent install rewrote the manifest after it was read.
        if ((0, node_fs_1.readFileSync)(manifestPath, 'utf8') !== raw) {
            try {
                (0, node_fs_1.unlinkSync)(tmpPath);
            }
            catch { /* already gone */ }
            return 'conflict';
        }
        (0, shell_command_projection_cjs_1.retryRenameSync)(tmpPath, manifestPath);
        return 'written';
    }
    catch {
        if (created) {
            try {
                (0, node_fs_1.unlinkSync)(tmpPath);
            }
            catch { /* already gone */ }
        }
        return 'unavailable';
    }
}
