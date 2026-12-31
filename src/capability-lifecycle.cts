/**
 * Capability lifecycle orchestration — ADR-1244 Phase 4 (D5 trust enforcement + D6 upgrade).
 *
 * Composes the Phase-3 source resolver + ledger with the Phase-4 trust gate into the three
 * mutating operations — install, upgrade, remove — plus a reconciliation sweep that recovers
 * from a crash mid-upgrade. The LEDGER WRITE is the commit point for every operation: a crash
 * before it leaves the prior state fully intact; a crash after it is a completed operation.
 *
 * Trust invariants enforced here (see docs/explanation/capability-trust-model.md):
 *   - install/upgrade never execute capability code (resolver stages copy-only; we only swap
 *     directories and edit JSON);
 *   - executable surfaces are disclosed and consent is required before anything is promoted
 *     (decline => nothing written);
 *   - integrity + engines.gsd are verified by the resolver BEFORE staging finalizes;
 *   - remove deletes exactly the ledger-recorded files and surgically strips exactly the
 *     capability-owned shared-config entries (marker-isolated), touching nothing the user owns.
 *
 * Imports: node:fs, node:path, ./capability-source.cjs, ./capability-ledger.cjs,
 *          ./capability-trust.cjs, ./shell-command-projection.cjs (platformWriteSync).
 */

import fs from 'node:fs';
import path from 'node:path';
import { platformEnsureDir } from './shell-command-projection.cjs';
import { assertWriteAllowed, guardedPlaceReason, namesGitEntry } from './write-target.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: io.cjs is an export= module; goes when it has named exports
import io = require('./io.cjs');
import crypto from 'node:crypto';
import { tryWithinRootLexical } from './security.cjs';

/* eslint-disable @typescript-eslint/no-require-imports */
const sourceMod = require('./capability-source.cjs') as {
  resolveCapabilitySource: (
    spec: string,
    opts?: Record<string, unknown>,
  ) => Promise<{ id: string; version: string; stagedDir: string; integrity: string | null; source: string }>;
  parseSpec: (spec: string) => { kind: string; raw: string; target: string; ref?: string };
  sourceIdentity: (source: string) => string;
  // #1463 D6 "Update available?" per-source latest-version peek. NEVER throws — returns a status the
  // `outdated` aggregation maps onto a record. The exec seam mirrors the resolver's execOverrides.
  peekLatestVersion: (
    source: string,
    opts?: { execOverrides?: Record<string, unknown> },
  ) => { status: 'ok' | 'pinned' | 'manual' | 'unsupported' | 'unknown'; version: string | null; reason?: string };
};
const ledgerMod = require('./capability-ledger.cjs') as {
  readLedger: (runtimeDir: string) => LedgerFile | null;
  readLedgerStrict: (runtimeDir: string) => LedgerFile | null;
  writeLedger: (runtimeDir: string, ledger: LedgerFile) => void;
  recordInstall: (runtimeDir: string, entry: LedgerEntry, opts?: { baseLedger?: LedgerFile | null }) => void;
  removeEntry: (runtimeDir: string, capId: string) => boolean;
  reconcile: (runtimeDir: string) => unknown;
  slashed: (file: string) => string;
  isUnsafeCapabilityId: (id: unknown) => boolean;
  CorruptLedgerError: new (message: string, ledgerPath: string) => Error & { ledgerPath: string };
  LEDGER_FILE_NAME: string;
  MAX_SHARED_FILES: number;
  // Finding 2 (HIGH): the shared fd-based bounded reader. Returns the content, null for ENOENT, or
  // THROWS for a non-regular (FIFO/device/dir) / oversized / IO-error file (fail closed).
  readSmallRegularFile: (filePath: string, maxBytes: number) => string | null;
};
const trustMod = require('./capability-trust.cjs') as {
  evaluateInstallTrust: (args: Record<string, unknown>) => InstallTrustVerdict;
  discloseExecutableSurfaces: (manifest: Record<string, unknown>, stagedDir?: string) => Disclosure;
  executableSetChanged: (a: Disclosure, b: Disclosure) => boolean;
  evaluateSourceAllowed: (
    parsed: { kind: string; raw: string; target: string },
    strict: string[] | null | undefined,
  ) => { allowed: boolean; reason: string | null };
  // #1459: the consent-binding signature (single source of truth for loader + lifecycle).
  signatureForManifest: (manifest: Record<string, unknown>, stagedDir?: string) => string;
};
const consentMod = require('./capability-consent.cjs') as {
  recordProjectConsent: (args: { gsdHome?: string; projectRoot: string; id: string; integrity: string; disclosureSignature: string; contentHash: string; reviewerHost?: string; source?: string }) => void;
  /** The source that the record of exactly this bundle names, or undefined. */
  readConsentedSource: (args: { gsdHome?: string; projectRoot: string; id: string; contentHash: string }) => string | undefined;
  revokeProjectConsent: (args: { gsdHome?: string; projectRoot: string; id: string }) => void;
  /** #1459 CB-1/CB-2: recompute the full-bundle content hash (the consent security binding). */
  bundleContentHash: (capDir: string) => string;
  /** #7971: true when the record of this project covers exactly this bundle content. */
  hasProjectConsent: (args: { gsdHome?: string; projectRoot: string; id: string; contentHash: string }) => boolean;
  /** #7971: the reviewer host that the record of this project holds. */
  readConsentedReviewerHost: (args: { gsdHome?: string; projectRoot: string; id: string }) => string | undefined;
  /** #1459 IC-05/WIN-2: resolve the consent store path for an unwritable-store warning message. */
  consentStorePath: (gsdHome?: string) => string;
};
const { printableArg } = io;
const { slashed } = ledgerMod;
const projectRootMod = require('./project-root.cjs') as {
  // #1459 IC-01/CB-4: the canonical consent project root (RECORD site parity with the loader LOOKUP).
  consentProjectRoot: (cwd: string) => string;
};
// #1459 finding 4: the SHARED hardened lock primitive (single source of truth for lifecycle + consent).
const lockMod = require('./capability-lock.cjs') as {
  acquireLock: (lockPath: string) => { path: string; token: string; dev: bigint | null; ino: bigint | null } | null;
  releaseLock: (handle: { path: string; token: string; dev: bigint | null; ino: bigint | null } | null) => void;
  getProcessStartTime: (pid: number) => string | null;
  _setLockProbes: (probes: Partial<{ isPidAlive: (pid: number) => boolean; getProcessStartTime: (pid: number) => string | null }>) => void;
  _resetLockProbes: () => void;
};
const { platformWriteSync, retryRenameSync, shellSingleQuote } = require('./shell-command-projection.cjs') as {
  platformWriteSync: (filePath: string, content: string) => void;
  retryRenameSync: (fromPath: string, toPath: string) => void;
  shellSingleQuote: (value: string) => string;
};
// #1463: numeric major.minor.patch comparison for the outdated check (the SAME compare the resolver
// and capability list use). -1 (a<b), 0 (equal), 1 (a>b).
const semverMod = require('./semver-compare.cjs') as {
  compareSemverCore: (a: unknown, b: unknown) => -1 | 0 | 1;
};
/* eslint-enable @typescript-eslint/no-require-imports */

// ---------------------------------------------------------------------------
// Types (mirrors of the Phase-3/4 module shapes we consume)
// ---------------------------------------------------------------------------

interface Disclosure {
  hooks: Array<{ event: string; script: string }>;
  // #1459 TRUST2-3: router (which exported fn runs) is part of the disclosed/consent-bound surface.
  commandModules: Array<{ family: string; module: string; router: string }>;
  // #1459: env (string→string) and cwd are part of the disclosed/consent-bound MCP surface; TRUST2-2
  // adds transport/url/headers for non-stdio servers; TRUST2-4 adds the raw args array.
  mcpServers: Array<{
    name: string;
    transport: string;
    command: string;
    argv: string[];
    rawArgs: unknown[];
    url: string;
    headers: Record<string, string>;
    env: Record<string, string>;
    cwd?: string;
  }>;
  // #7971: a gate command and a task content resolver also start a program.
  gateCommands: Array<{ point: string; when: string; command: string; predicate: Record<string, unknown> }>;
  taskResolvers: Array<{ trackerPrefix: string; binary: string; rawArgs: unknown[]; invoke: Record<string, unknown> }>;
  hasExecutable: boolean;
  missingArtifacts: string[];
}

interface InstallTrustVerdict {
  allowed: boolean;
  requiresConsent: boolean;
  disclosure: Disclosure;
  engines: { compatible: boolean; range: string | null; satisfiedBy: 'engines' | 'compatVersions' | 'unconstrained' | null; downgradeTo?: string };
  blockReasons: string[];
}

interface LedgerEntry {
  id: string;
  version: string;
  source: string;
  integrity: string;
  files: string[];
  sharedEdits: Array<{ file: string; marker: string }>;
  /**
   * In-flight mutation intent. Written BEFORE the filesystem swap and cleared by the commit. Its
   * presence — NOT a version comparison — is the authoritative "operation did not finish" signal
   * for reconcileCapabilities (so a same-version malicious bundle cannot be mistaken for committed).
   *   kind 'install'  — fresh install (no prior bundle); rollback REMOVES the half-installed entry.
   *   kind 'upgrade'  — upgrade or reinstall over an existing bundle; rollback RESTORES the backup.
   */
  _pending?: { kind: 'install' | 'upgrade'; backupName: string | null; sharedFiles: string[] };
}

interface LedgerFile {
  version: string;
  updatedAt: string;
  entries: Record<string, LedgerEntry>;
}

interface LifecycleOptions {
  /** Scope root: holds .gsd/capabilities/<id>, the ledger, and shared config files. */
  runtimeDir: string;
  hostVersion: string;
  /**
   * #1459: the scope of this operation. A PROJECT-scope consented install/upgrade records a user
   * consent in the user-owned consent store (see consentStoreDir) and a remove revokes it; GLOBAL
   * scope (under the user's own home) records nothing. Defaults to 'project' when a consentStoreDir
   * is supplied (the conservative choice — bind consent unless explicitly global).
   */
  scope?: 'global' | 'project';
  /**
   * #1459: the USER-OWNED consent home (`GSD_HOME||homedir()`) where project-scope consent records
   * live — OUTSIDE any repo. When omitted, no consent record is written/revoked (back-compat for
   * callers that have not wired the consent store; the loader then leaves the project cap inactive).
   */
  consentStoreDir?: string;
  /** capabilities.strict_known_registries policy value. */
  strictKnownRegistries?: string[] | null;
  /** Whether the user has consented to executable surfaces (CLI/runtime edge supplies this). */
  consentGranted?: boolean;
  /** Expected integrity (sha512-...) to verify against the fetched artifact. */
  integrity?: string;
  /** Shared config files (relative to runtimeDir) to write capability hooks/mcpServers into. */
  sharedFiles?: string[];
  /** Injectable exec overrides, threaded to the resolver for tests. */
  execOverrides?: Record<string, unknown>;
  /** Also delete CAPABILITY_DATA on remove (default false — data is preserved/prompted). */
  removeData?: boolean;
  /**
   * When set, the resolved capability id MUST equal this or the operation is refused with NO writes.
   * `gsd_exec capability update <id>` passes the requested id so a source that has been retargeted or
   * hand-edited to a different manifest id cannot silently act on (and overwrite) another capability.
   */
  expectedId?: string;
  /**
   * Test seam: override the source resolver. Must honor promote:false semantics — return a
   * staged dir (left on disk for the caller to promote/clean). Defaults to the real resolver.
   */
  _resolve?: (
    spec: string,
    opts: Record<string, unknown>,
  ) => Promise<{ id: string; version: string; stagedDir: string; integrity: string | null; source: string }>;
}

// ---------------------------------------------------------------------------
// Constants + path helpers
// ---------------------------------------------------------------------------

/** Stamp written onto every capability-owned shared-config entry, for surgical removal. */
const CAP_MARKER = '_gsdCapability';

/**
 * #3514 (epic #1900 F21c): what KIND of pin (if any) the source content was pinned with — shared
 * by the install and upgrade verdicts so the two cannot drift. Reaching the verdict with a
 * supplied `--integrity` pin means the pin VERIFIED (the resolver throws on mismatch). A git
 * `#sha:<40-hex-commit>` ref is the git analog of a hash pin — a commit checkout, verified by
 * spelling: `/^sha:[0-9a-f]{7,40}$/i` accepts only a hex commit id, so a mutable ref
 * (`#sha:main`, `#sha:v1`) is NOT counted as a pin (isolated review finding — a moving ref must
 * never render as pinned). Everything else stages with no pin and must say so in the consent
 * prompt.
 */
type IntegrityPin = 'sha512' | 'git-commit' | 'none';

const GIT_SHA_PIN_RE = /^sha:[0-9a-f]{7,40}$/i;

function resolveIntegrityPin(
  integrity: unknown,
  parsed: { kind?: string; ref?: unknown },
): IntegrityPin {
  if (typeof integrity === 'string' && integrity.length > 0) return 'sha512';
  if (parsed.kind === 'git' && typeof parsed.ref === 'string' && GIT_SHA_PIN_RE.test(parsed.ref)) {
    return 'git-commit';
  }
  return 'none';
}

/** Keys that must never be used as object indices (prototype-pollution guard). */
function isUnsafeKey(k: string): boolean {
  return k === '__proto__' || k === 'constructor' || k === 'prototype';
}

function capabilitiesRoot(runtimeDir: string): string {
  return path.join(runtimeDir, '.gsd', 'capabilities');
}

function capDir(runtimeDir: string, id: string): string {
  return path.join(capabilitiesRoot(runtimeDir), id);
}

function capDataDir(runtimeDir: string, id: string): string {
  return path.join(runtimeDir, '.gsd', 'capability-data', id);
}

/**
 * Null when the capability store of `runtimeDir` is reached without a link: each of `.gsd`,
 * `capabilities` and then `names`, as far as it is on disk. Else the first link, or the first part
 * that cannot be checked.
 */
function linkInStore(runtimeDir: string, ...names: string[]): string | null {
  let at = runtimeDir;
  for (const part of ['.gsd', 'capabilities', ...names]) {
    at = path.join(at, part);
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return at;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      return code === 'ENOENT' || code === 'ENOTDIR' ? null : at;
    }
  }
  return null;
}

/**
 * True where a repository chooses the content of the capability store: a project. There the link
 * checks and the consent checks apply. The global store is the user's own, and a user can reach it
 * through a link. A missing scope counts as a project.
 */
function isProjectScope(scope: 'global' | 'project' | undefined): boolean {
  return (scope ?? 'project') !== 'global';
}

/** True when this machine holds the consent of the user to exactly the bundle at `bundleDir`. */
function consentedBundle(opts: Pick<LifecycleOptions, 'runtimeDir' | 'consentStoreDir'>, id: string, bundleDir: string): boolean {
  if (!opts.consentStoreDir) return false;
  try {
    return consentMod.hasProjectConsent({
      gsdHome: opts.consentStoreDir,
      projectRoot: projectRootMod.consentProjectRoot(opts.runtimeDir),
      id,
      contentHash: consentMod.bundleContentHash(bundleDir), // as the loader computes it
    });
  } catch {
    return false; // a bundle that cannot be hashed matches no record
  }
}

/** The source that the user accepted with the bundle at `bundleDir`, or undefined. */
function acceptedSource(opts: Pick<LifecycleOptions, 'runtimeDir' | 'consentStoreDir'>, id: string, bundleDir: string): string | undefined {
  if (!opts.consentStoreDir) return undefined;
  try {
    return consentMod.readConsentedSource({
      gsdHome: opts.consentStoreDir,
      projectRoot: projectRootMod.consentProjectRoot(opts.runtimeDir),
      id,
      contentHash: consentMod.bundleContentHash(bundleDir),
    });
  } catch {
    return undefined; // a bundle that cannot be hashed matches no record
  }
}

/**
 * Each shared file that a ledger entry names: the files of its recorded edits, and the files that an
 * uncommitted operation wrote. A held entry names a file only in the second list, so each operation
 * reads both, or an edit stays that no record names.
 */
function ledgerSharedFiles(entry: LedgerEntry): string[] {
  const recorded: unknown[] = Array.isArray(entry.sharedEdits) ? entry.sharedEdits.map((e) => e?.file) : [];
  const pending: unknown[] = Array.isArray(entry._pending?.sharedFiles) ? entry._pending.sharedFiles : [];
  return [...new Set([...recorded, ...pending].filter((f): f is string => typeof f === 'string' && f !== '').map(slashed))];
}

/**
 * The name of the backup that recovery keeps for `entry`, or null. It holds the last accepted bundle,
 * so a later install or upgrade keeps it as its own backup and does not make a new one (#7875).
 */
function heldBackupOf(entry: LedgerEntry | null | undefined, id: string, finalDir: string): string | null {
  const name = intentBackupName(entry, id);
  return name !== null && fs.existsSync(path.join(path.dirname(finalDir), name)) ? name : null;
}

/** The backup name of an uncommitted upgrade of `id` that `entry` records, or null. */
function intentBackupName(entry: LedgerEntry | null | undefined, id: string): string | null {
  const pending = entry?._pending;
  if (pending?.kind !== 'upgrade' || typeof pending.backupName !== 'string') return null;
  return backupNameMatchesId(pending.backupName, id) ? pending.backupName : null;
}

/**
 * The link at the kept backup of `entry` in a project, or null. A repository chooses that entry, so an
 * install or upgrade refuses it before anything reads the backup, as recovery does (#7875).
 */
function linkedHeldBackup(opts: Pick<LifecycleOptions, 'runtimeDir' | 'scope'>, entry: LedgerEntry | null, id: string): string | null {
  const name = isProjectScope(opts.scope) ? intentBackupName(entry, id) : null;
  return name === null ? null : linkInStore(opts.runtimeDir, name);
}

/**
 * True when the shared file, as named or as it resolves, is a `.git` entry or is below one. `file` is
 * the confined path, whose folders are resolved; a final link is followed here too.
 */
function isGitSharedFile(runtimeDir: string, relFile: string, file: string): boolean {
  let real = file;
  try { real = fs.realpathSync(file); } catch { /* not there yet */ }
  let root = runtimeDir;
  try { root = fs.realpathSync(runtimeDir); } catch { /* a confined file has a real root */ }
  return namesGitEntry(relFile) || namesGitEntry(path.relative(root, real));
}

/** Why a shared file that holds no JSON object stops an operation that could leave an entry, or null. */
function unremovableRefusal(file: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : `${printableArg(file)} cannot be read: ${printableArg(message)}`;
  }
  return text.includes(CAP_MARKER)
    ? `${printableArg(file)} holds no JSON object and names ${CAP_MARKER}, so its entry cannot be removed. Correct the file first.`
    : null;
}

/**
 * Why the shared file `file` is not written, or null. The list of files in a ledger is not part of
 * the consent, so this counts for each file that an operation writes: no operation writes a `.git`
 * entry, `gsd_run` writes no protected place, and content that is no JSON object is not replaced.
 */
function sharedWriteRefusal(runtimeDir: string, relFile: string, file: string): string | null {
  const shown = printableArg(file);
  if (isGitSharedFile(runtimeDir, relFile, file)) return `GSD writes no .git entry and no file below one: ${shown}.`;
  const place = guardedPlaceReason(file);
  if (place !== null) return `gsd_run does not change ${shown}: ${place}. gsd_exec changes it.`;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : `${shown} cannot be read: ${printableArg((err as Error).message)}`;
  }
  return text.trim() !== '' && readJsonFile(file) === null
    ? `${shown} holds no JSON object, so it is not replaced. Correct the file first.`
    : null;
}

/**
 * The refusal for the first shared file that an operation on `capId` would write and must not, or
 * null. It writes the files of `applied`, and each file of `named` that holds an entry of `capId`.
 * A file of `named` that holds no JSON object can hide such an entry, so it refuses too when it names
 * the marker or cannot be read.
 */
function writtenFilesRefusal(runtimeDir: string, capId: string, named: string[], applied: string[]): string | null {
  for (const relFile of new Set([...named, ...applied])) {
    const file = confinedSharedFile(runtimeDir, relFile);
    if (file === null) continue;
    if (!applied.includes(relFile)) {
      const settings = readJsonFile(file);
      if (settings === null) {
        const hidden = unremovableRefusal(file);
        if (hidden !== null) return hidden;
        continue;
      }
      if (removeMarkedEntries(settings, capId) === 0) continue;
    }
    const refusal = sharedWriteRefusal(runtimeDir, relFile, file);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The message for a link in a project store: what it is, the way out, and `outcome`. */
function linkRefusal(link: string, outcome: string): string {
  return `${printableArg(link)} is a link or cannot be checked. Replace the link by a real folder. ${outcome}`;
}

/** Errnos from a directory fsync that are tolerated (platforms/filesystems disallowing dir fsync). */
const DIR_FSYNC_TOLERATED_ERRNOS = new Set(['EISDIR', 'EPERM', 'EINVAL', 'EBADF']);

/**
 * fsync a DIRECTORY so a rename inside it is durable across a power loss (DUR-2/DUR-3). Some
 * platforms/filesystems disallow fsync on a directory fd (EISDIR/EPERM/EINVAL/EBADF) — those are
 * tolerated (best-effort, swallowed). Finding 4: any OTHER errno (e.g. EIO — a real storage error)
 * is RETHROWN as a clear durability-uncertain error rather than silently swallowed; the rename may
 * already be visible, so the caller must NOT claim success when durability could not be confirmed.
 * The directory fd is always closed (finally).
 */
function fsyncDir(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // openSync itself failing (e.g. dir vanished) is also non-fatal best-effort UNLESS it's a real
    // storage error; treat tolerated errnos (and a missing code) as best-effort, rethrow the rest.
    if (code !== undefined && !DIR_FSYNC_TOLERATED_ERRNOS.has(code)) {
      throw new Error(
        `Directory fsync of "${dirPath}" failed (${code}); durability of the preceding rename ` +
        `could NOT be confirmed: ${(err as Error).message}`,
      );
    }
    /* tolerated errno (or no code) — best-effort: a missing dir-fsync only weakens durability */
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best-effort */ } }
  }
}

/**
 * Build a collision-resistant backup-dir name for `id` (CONC-3). Two processes upgrading the same
 * capability in the same millisecond would otherwise produce identical `<id>.upgrading-<pid>-<ts>`
 * names; the random nonce eliminates that collision. The name still matches BACKUP_NAME_RE so a
 * recorded intent can find the backup after a crash.
 */
function newBackupName(id: string): string {
  return `${id}.upgrading-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Cross-process mutual exclusion
// ---------------------------------------------------------------------------

// The lock primitive is now a SHARED LEAF module (src/capability-lock.cts → capability-lock.cjs),
// used by BOTH this module and capability-consent (#1459 finding 4): one hardened steal protocol
// (pid + process-start-time identity + hard deadman; never steals a verified-live same-host holder)
// instead of two divergent ones. lockMod owns acquire/release; this module only computes the
// per-runtimeDir lock PATH and re-exports the test seams its #1462 lock tests drive.

// Non-lock orphan-sweep / id constants (kept local — not part of the shared lock primitive).
/** A `.staging/*` dir younger than this may belong to an in-flight resolve; do not sweep it. */
const STAGING_ORPHAN_MS = 600_000;
/** A `.gsd-capabilities.json.tmp.*` temp younger than this may belong to an in-flight write; spare it (W-3/DUR-5). */
const LEDGER_TMP_ORPHAN_MS = 300_000;
/** Valid capability id (kebab-case). Used to reject tampered ledger keys before acting on them. */
const KEBAB_ID_RE = /^[a-z][a-z0-9-]*$/;

type LockHandle = { path: string; token: string; dev: bigint | null; ino: bigint | null };

/**
 * Acquire the capability-mutation lock (the single `.gsd/capabilities/.lock` under runtimeDir),
 * delegating the hardened steal/liveness/deadman protocol to the shared lock primitive. The lockfile
 * path is the SAME as before extraction, so all existing #1462 lock tests (which key on a `.lock`
 * suffix and call lifecycle.acquireLock(runtimeDir)) keep passing unchanged.
 */
function acquireLock(runtimeDir: string): LockHandle | null {
  const root = capabilitiesRoot(runtimeDir);
  try { platformEnsureDir(root); } catch { /* best-effort — lockMod also mkdirs */ }
  return lockMod.acquireLock(path.join(root, '.lock'));
}

/** Release a capability-mutation lock (shared primitive — token + inode owner-safe). */
function releaseLock(handle: LockHandle | null): void {
  lockMod.releaseLock(handle);
}

function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(path.join(dir, 'capability.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readJsonFile(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(file: string, obj: unknown): void {
  platformWriteSync(sharedFileWriteTarget(file), JSON.stringify(obj, null, 2) + '\n');
}

/** #5315: refusal codes for a symlinked shared file, carried in a blocked result's blockCodes. */
const SHARED_FILE_SYMLINK_REFUSAL = Object.freeze({
  REFUSED: 'shared_file_symlink_refused',
  DANGLING: 'shared_file_symlink_dangling',
});

type SharedFileSymlinkRefusalCode = (typeof SHARED_FILE_SYMLINK_REFUSAL)[keyof typeof SHARED_FILE_SYMLINK_REFUSAL];

type SharedFileLeaf =
  | { kind: 'write'; target: string }
  | { kind: 'refused'; code: SharedFileSymlinkRefusalCode; message: string };

/**
 * #5315: the path a shared-config write must target. platformWriteSync writes a temp file and
 * renames it onto the destination, and a rename REPLACES a symlink there, so a dotfiles-managed
 * `settings.json -> ~/dotfiles/settings.json` became a plain file and the link's target never saw
 * the edit. confinedSharedFile realpaths only the parent directory (#1460 CONF-2), so the leaf
 * itself is classified here, with the policy the other install writers follow: a symlink is
 * refused without GSD_ALLOW_SYMLINKED_DEST, a dangling one is refused whatever the opt-in says (it
 * has no target to follow), and with the opt-in the write goes to the link's real target so the
 * link stays a link and the temp file sits beside that target. ENOENT is a fresh file, not a
 * classification failure; any other lstat failure is thrown, never written through.
 */
function classifySharedFileLeaf(file: string): SharedFileLeaf {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'write', target: file };
    throw err;
  }
  if (!st.isSymbolicLink()) return { kind: 'write', target: file };
  // Lazy: install-engine loads ~70 modules; only a symlinked shared file needs its opt-in predicate.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #5315: lazy load, symlink path only
  const { isSymlinkedDestOptIn } = require('./install-engine.cjs') as { isSymlinkedDestOptIn: () => boolean };
  if (!isSymlinkedDestOptIn()) {
    return {
      kind: 'refused',
      code: SHARED_FILE_SYMLINK_REFUSAL.REFUSED,
      message:
        `${printableArg(file)} is a symlink; refusing to replace it with a regular file. ` +
        'Re-run with GSD_ALLOW_SYMLINKED_DEST=1 to write through to the file it points at (the link is kept).',
    };
  }
  try {
    return { kind: 'write', target: fs.realpathSync(file) };
  } catch {
    return {
      kind: 'refused',
      code: SHARED_FILE_SYMLINK_REFUSAL.DANGLING,
      message: `${printableArg(file)} is a dangling symlink; refusing to replace it or write through it.`,
    };
  }
}

function sharedFileWriteTarget(file: string): string {
  const leaf = classifySharedFileLeaf(file);
  if (leaf.kind === 'write') return leaf.target;
  throw Object.assign(new Error(leaf.message), { code: leaf.code });
}

/**
 * #5315: read-only preflight for install, update and remove. Returns the refusal (code + message)
 * for the first confined shared file whose leaf is a symlink the policy refuses (see
 * classifySharedFileLeaf), or null when every write may proceed. Runs before the operation records
 * its intent or touches the filesystem, so a refusal leaves the link, its target and the installed
 * bundle unchanged.
 */
function sharedFileSymlinkRefusal(
  runtimeDir: string,
  relFiles: string[],
): { code: SharedFileSymlinkRefusalCode; message: string } | null {
  for (const relFile of relFiles) {
    const file = confinedSharedFile(runtimeDir, relFile);
    if (file === null) continue; // unsafe path — the writers skip it, so it is never written
    const leaf = classifySharedFileLeaf(file);
    if (leaf.kind === 'refused') return { code: leaf.code, message: leaf.message };
  }
  return null;
}

/** The blocked result for a #5315 refusal; blockCodes carries the frozen enum value. */
function symlinkBlocked(
  id: string,
  refusal: { code: string; message: string },
): { status: 'blocked'; id: string; blockReasons: string[]; blockCodes: string[] } {
  return { status: 'blocked', id, blockReasons: [refusal.message], blockCodes: [refusal.code] };
}

/**
 * Rm a ledger-recorded path only if its REAL location is strictly under runtimeDir's real path.
 *
 * Lexical containment alone is insufficient: a tampered ledger could record `.gsd/link/victim`
 * where `.gsd/link` is a symlink to `/`, and a lexical check would pass while the delete escapes
 * (Codex R1 H4). So we realpath the parent chain (defeating symlinked components) and `lstat` the
 * final component (a symlinked target is unlinked as a link, never followed into a recursive rm).
 *
 * Residual: a parent-chain symlink swapped in the window between the realpath check and the rm is a
 * classic TOCTOU. The mutation lock serializes GSD's own operations. This function bounds a path to
 * runtimeDir and no narrower: the ledger of a project is a file of the repository, so a caller that
 * takes paths from it also bounds them to the folder of the capability, reached without a link.
 */
function safeRmUnder(runtimeDir: string, rel: string): boolean {
  if (typeof rel !== 'string' || !rel) return false;
  if (path.isAbsolute(rel) || rel.split(/[/\\]/).includes('..')) return false;
  let realRoot: string;
  try { realRoot = fs.realpathSync(runtimeDir); } catch { return false; }
  const target = path.resolve(realRoot, slashed(rel));
  let realParent: string;
  try { realParent = fs.realpathSync(path.dirname(target)); } catch { return false; }
  // Containment decision is the canonical LEXICAL predicate (ADR-4650 decision 6); lexical because
  // both operands are already realpath-resolved here and the final component is deliberately
  // handled as a link (see above).
  if (tryWithinRootLexical(realParent, realRoot) === null) return false;
  const realTarget = path.join(realParent, path.basename(target));
  let st: fs.Stats;
  try { st = fs.lstatSync(realTarget); } catch { return true; /* already gone — idempotent */ }
  try {
    if (st.isSymbolicLink()) fs.rmSync(realTarget, { force: true }); // unlink the link, don't follow
    else fs.rmSync(realTarget, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a shared-config file path RELATIVE to runtimeDir, confined to the scope root by realpath
 * (mirrors safeRmUnder). Rejects absolute paths, `..`, and any relFile whose existing parent
 * directory is a symlink escaping runtimeDir — so `--shared-file evil/x.json`, where `evil` is a
 * pre-planted symlink pointing outside the scope, can never write outside it. Returns the safe
 * absolute path, or null when the path is unsafe.
 */
function confinedSharedFile(runtimeDir: string, relFile: unknown): string | null {
  if (typeof relFile !== 'string' || !relFile || path.isAbsolute(relFile) || relFile.split(/[/\\]/).includes('..')) {
    return null;
  }
  let realRoot: string;
  try { realRoot = fs.realpathSync(runtimeDir); } catch { return null; }
  const place = placeOf(path.resolve(realRoot, slashed(relFile)));
  if (place === null || tryWithinRootLexical(path.dirname(place), realRoot) === null) return null;
  return place;
}

/**
 * The path of `file` with the links of its nearest existing folder followed, and the missing parts
 * appended. Null for a link that leads nowhere. The last part is not followed.
 */
function placeOf(file: string): string | null {
  const below = [path.basename(file)];
  let at = path.dirname(file);
  for (;;) {
    try {
      fs.lstatSync(at);
      break;
    } catch {
      const up = path.dirname(at);
      if (up === at) return null;
      below.unshift(path.basename(at));
      at = up;
    }
  }
  try { return path.join(fs.realpathSync(at), ...below); } catch { return null; }
}

// #1460 (R) HIGH — shell-safe hook-script allowlist (mirrors capability-validator.cjs
// isSafeHookScriptPath; see confinedBundleScript for why). Only [A-Za-z0-9._/-], no leading
// `-` segment, no `..`, not absolute.
const SAFE_HOOK_SCRIPT_RE = /^[A-Za-z0-9._/-]+$/;
// #3631 (defense-in-depth, mirrors capability-validator.cjs — KEEP BOTH IN SYNC): a declared script
// path must not point into the space bundleContentHash (capability-consent.cts) excludes from the
// consent-binding digest. A file whose basename ends `.pyc`/`.pyo` can contain perfectly valid
// JavaScript and would be executed by `node` regardless of extension, and a `__pycache__`/
// `.pytest_cache` segment marks a directory whose digest marker is suppressed — so a MANIFEST-DECLARED
// executable surface must never be able to reach either, or the exclusion becomes reachable from a
// path an attacker fully controls at declare-time rather than only via post-consent tamper.
// Regex asymmetry is DELIBERATE, KEEP BOTH RULES IN SYNC WITH capability-validator.cjs (byte-identical
// text, verified by the isSafeHookScriptPath parity test in tests/capability-registry.test.cjs):
//   (i)   PYCACHE_SUFFIX_RE is case-INSENSITIVE (`/i`) on purpose — a validator should be STRICTER than
//         the digest it defends, so it rejects `x.PYC` too even though bundleContentHash's own suffix
//         match (hasPycacheFileSuffix, capability-consent.cts) is byte-exact and would still hash it.
//   (ii)  The __pycache__/.pytest_cache SEGMENT match is case-SENSITIVE to match the digest's own
//         byte-exact, case-sensitive directory-basename comparison (CPython always writes a lowercase
//         `__pycache__`) — a validator segment match looser than the digest here would reject paths the
//         digest would still hash, which is over-strict in the wrong direction for a defense-in-depth
//         check layered on top of an already-correct digest.
//   (iii) The `[/\\]` backslash alternations in both regexes are defensive/UNREACHABLE in practice:
//         SAFE_HOOK_SCRIPT_RE (above) already rejects any backslash character outright, so a script
//         string containing `\` never reaches either PYCACHE_*_RE check.
const PYCACHE_SEGMENT_RE = /(?:^|[/\\])(__pycache__|\.pytest_cache)(?:[/\\]|$)/;
const PYCACHE_SUFFIX_RE = /\.(pyc|pyo)$/i;
function isSafeHookScriptPath(script: string): boolean {
  if (typeof script !== 'string' || script.length === 0) return false;
  if (!SAFE_HOOK_SCRIPT_RE.test(script)) return false;
  if (path.isAbsolute(script)) return false;
  const segments = script.split(/[/\\]/);
  if (segments.includes('..')) return false;
  for (const seg of segments) {
    if (seg.startsWith('-')) return false;
  }
  if (PYCACHE_SEGMENT_RE.test(script)) return false;
  if (PYCACHE_SUFFIX_RE.test(path.basename(script))) return false;
  return true;
}

/**
 * #1634: build the emitted hook `command` for an ABSOLUTE confined script path. For `.js`-family
 * hooks (`.js`/`.cjs`/`.mjs`) prefix with `node` so the hook runs regardless of the source's
 * executable bit — a `git`/tarball source that lost `+x` would otherwise yield
 * `/bin/sh: Permission denied` on every matching call (defect #2). This mirrors first-party hooks
 * (`node "${CLAUDE_PLUGIN_ROOT}/hooks/x.js"`). The path stays POSIX single-quoted (#1460 (R) HIGH)
 * so a space-containing install prefix cannot word-split or inject. Non-JS scripts (e.g. `.sh`)
 * keep the bare single-quoted absolute path (unchanged) — they remain responsible for their own
 * executability, exactly as before; per-runtime command projection is a separate concern (ADR-857 D8).
 */
const JS_HOOK_EXT_RE = /\.(?:js|cjs|mjs)$/;
function runnableHookCommand(absScript: string): string {
  return JS_HOOK_EXT_RE.test(absScript) ? 'node ' + shellSingleQuote(absScript) : shellSingleQuote(absScript);
}

/**
 * #1460 CONF-1: resolve a hook `script` (declared RELATIVE to the bundle) against the capability's
 * own install dir and CONFINE it via realpath, returning the ABSOLUTE confined path or null when it
 * escapes the bundle. Mirrors confinedSharedFile (realpath the FULL existing ancestor chain so an
 * ancestor symlink at any depth cannot escape) and capability-validator's materializeHookFragments
 * (resolve-against-capDir containment), but rooted at capDir rather than runtimeDir.
 *
 * Why this matters: the prior code wrote the RAW relative `script` as the hook command. At hook-exec
 * time a relative command resolves against the CWD, not the bundle — so it could execute an arbitrary
 * file, and a crafted relative path (or a symlinked subdir) could escape the bundle. Writing the
 * absolute confined path makes the hook always run the bundle's own file regardless of CWD.
 */
function confinedBundleScript(capDirPath: string, script: string): string | null {
  // Absolute paths and `..` segments are invalid script inputs (and rejected by the caller too).
  if (path.isAbsolute(script) || script.split(/[/\\]/).includes('..')) return null;

  // #1460 (R) HIGH (defense-in-depth): the confined ABSOLUTE path is written verbatim as a hook
  // `command` string that a host runtime consumes through a shell. A manifest-controlled script
  // name containing a shell metacharacter / whitespace / control char / leading "-" would inject a
  // second command — even though the file genuinely exists inside the bundle and so passes the
  // realpath confinement below. The validator already rejects such scripts at install/load time
  // (capability-validator.cjs isSafeHookScriptPath); we MIRROR the same conservative allowlist here
  // so applyCapabilitySharedEdits skips an unsafe script even if validation were somehow bypassed.
  if (!isSafeHookScriptPath(script)) return null;

  let realCapRoot: string;
  try {
    realCapRoot = fs.realpathSync(capDirPath);
  } catch {
    // capDir does not exist yet (e.g. applyCapabilitySharedEdits called before the bundle is on
    // disk): a non-existent root cannot be a symlink escaping itself, so confine lexically.
    realCapRoot = path.resolve(capDirPath);
    const targetLex = path.resolve(realCapRoot, script);
    if (tryWithinRootLexical(targetLex, realCapRoot) === null) return null;
    return targetLex;
  }

  const target = path.resolve(realCapRoot, script);
  const parentDir = path.dirname(target);
  let realParent: string;
  try {
    realParent = fs.realpathSync(parentDir);
  } catch {
    // Parent does not exist yet (created inside the bundle): lexical containment is sufficient
    // because a non-existent path cannot be a symlink escaping the root.
    if (tryWithinRootLexical(parentDir, realCapRoot) === null) return null;
    return target;
  }
  // The realpath'd parent chain must remain inside the bundle — an ancestor symlink escaping the
  // bundle is refused here (the symlink is followed by realpathSync, so its real location is checked).
  if (tryWithinRootLexical(realParent, realCapRoot) === null) return null;
  return path.join(realParent, path.basename(target));
}

// ---------------------------------------------------------------------------
// Atomic directory promotion (stage -> swap, backup retained for the caller)
// ---------------------------------------------------------------------------

/**
 * Promote a validated staging dir to its final location, setting the old bundle aside (if any)
 * into a backup that the CALLER removes only after the ledger commit. When `backupName` is given
 * (the upgrade path), the backup uses that exact name so a recorded intent can find it after a
 * crash; otherwise a fresh `.upgrading-<pid>-<ts>` name is generated. Returns the backup dir path
 * (or null when there was no prior bundle). On a failed swap the old bundle is restored.
 */
function promoteStagingToFinal(
  stagingDir: string,
  finalDir: string,
  backupName?: string,
  held = false,
): { backupDir: string | null } {
  // Both finalDir and the backup share this parent; fsyncing it makes each rename durable (DUR-3).
  const parent = path.dirname(finalDir);
  // #7875: `held` names a backup that recovery keeps. It holds the last accepted bundle and stays as
  // it is until the commit, so the live bundle moves to a discard name, which recovery sweeps.
  if (held && backupName) {
    const discard = `${finalDir}.discard-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const live = fs.existsSync(finalDir);
    if (live) retryRenameSync(finalDir, discard);
    try {
      retryRenameSync(stagingDir, finalDir);
    } catch (err) {
      if (live) { try { retryRenameSync(discard, finalDir); } catch { /* best-effort restore */ } }
      throw err;
    }
    fsyncDir(parent);
    if (live) { try { fs.rmSync(discard, { recursive: true, force: true }); } catch { /* the next recovery sweeps it */ } }
    return { backupDir: path.join(parent, backupName) };
  }
  if (fs.existsSync(finalDir)) {
    const backupDir = backupName
      ? path.join(parent, backupName)
      // CONC-3: a random nonce in the unnamed-branch backup name prevents same-ms cross-process collision.
      : path.join(parent, newBackupName(path.basename(finalDir)));
    retryRenameSync(finalDir, backupDir);
    // DUR-3: fsync the parent dir so the old→backup rename is durable BEFORE the second rename —
    // a crash here must not lose the backup (the only recovery path for reconcile).
    fsyncDir(parent);
    try {
      retryRenameSync(stagingDir, finalDir);
    } catch (err) {
      try { retryRenameSync(backupDir, finalDir); } catch { /* best-effort restore */ }
      throw err;
    }
    // DUR-3: fsync the parent dir again so the staging→final rename is durable too.
    fsyncDir(parent);
    return { backupDir };
  }
  platformEnsureDir(parent);
  retryRenameSync(stagingDir, finalDir);
  fsyncDir(parent); // DUR-3: durable fresh-install promotion.
  return { backupDir: null };
}

/**
 * The canonical shared-edit transition used by install, upgrade, AND reconcile: strip every entry
 * stamped with this capability's marker from `stripFiles`, then re-apply the capability's declared
 * surfaces (from `manifest`) into `applyFiles`. Centralized so the security-critical strip→apply
 * pair cannot diverge across the three callers. Returns the resulting sharedEdits records.
 */
function reapplyCapabilitySharedEdits(args: {
  runtimeDir: string;
  capId: string;
  stripFiles: string[];
  applyFiles: string[];
  manifest: Record<string, unknown>;
}): Array<{ file: string; marker: string }> {
  const { runtimeDir, capId, stripFiles, applyFiles, manifest } = args;
  if (stripFiles.length > 0) {
    stripCapabilitySharedEdits({ runtimeDir, capId, sharedEdits: stripFiles.map((file) => ({ file, marker: capId })) });
  }
  return applyCapabilitySharedEdits({ runtimeDir, capId, manifest, sharedFiles: applyFiles });
}

/**
 * Re-project a capability's shared-config edits to match its CURRENT on-disk bundle (strip the
 * marker across `sharedFiles`, re-apply from the on-disk manifest). Used by reconcile so that after
 * a roll-forward/back the shared config is consistent with whichever bundle won (Codex R1 H2).
 */
function resyncCapabilitySharedEdits(args: {
  runtimeDir: string;
  capId: string;
  sharedFiles: string[];
}): Array<{ file: string; marker: string }> {
  const { runtimeDir, capId, sharedFiles } = args;
  return reapplyCapabilitySharedEdits({
    runtimeDir,
    capId,
    stripFiles: sharedFiles,
    applyFiles: sharedFiles,
    manifest: readManifest(capDir(runtimeDir, capId)) ?? {},
  });
}

// ---------------------------------------------------------------------------
// Shared-config edits (marker-isolated)
// ---------------------------------------------------------------------------

/**
 * Write a capability's declared hooks/mcpServers into the given shared config files, stamping
 * every added entry with CAP_MARKER === capId so it can later be stripped surgically. Returns
 * the ledger `sharedEdits` records (one per file actually touched).
 *
 * Operates on the settings.json hook shape (`hooks[event][] = { hooks: [...] }`) and the
 * mcpServers map (`mcpServers[name] = {...}`), which covers the settings.json-family runtimes;
 * runtime-specific command resolution is layered in Phase 5.
 */
function applyCapabilitySharedEdits(args: {
  runtimeDir: string;
  capId: string;
  manifest: Record<string, unknown>;
  sharedFiles: string[];
  /** Compute the records without writing (the #5315 preflight learns which files would be written). */
  dryRun?: boolean;
  /** For a dry run: the folder that holds the bundle now. A write names the live folder. */
  bundleDir?: string;
}): Array<{ file: string; marker: string }> {
  const { runtimeDir, capId, manifest, sharedFiles, dryRun } = args;
  const bundleDir = (dryRun ? args.bundleDir : undefined) ?? capDir(runtimeDir, capId);
  const records: Array<{ file: string; marker: string }> = [];

  const hooks = Array.isArray(manifest['hooks']) ? (manifest['hooks'] as unknown[]) : [];
  const mcpRaw = manifest['mcpServers'];
  const mcpEntries: Array<{ name: string; config: unknown }> = [];
  if (mcpRaw && typeof mcpRaw === 'object') {
    if (Array.isArray(mcpRaw)) {
      for (const s of mcpRaw) {
        if (typeof s === 'object' && s !== null && typeof (s as Record<string, unknown>)['name'] === 'string') {
          const rec = s as Record<string, unknown>;
          mcpEntries.push({ name: rec['name'] as string, config: rec['config'] ?? rec });
        }
      }
    } else {
      for (const [name, config] of Object.entries(mcpRaw as Record<string, unknown>)) {
        mcpEntries.push({ name, config });
      }
    }
  }

  if (hooks.length === 0 && mcpEntries.length === 0) return records;

  for (const relFile of sharedFiles) {
    const file = confinedSharedFile(runtimeDir, relFile);
    if (file === null) continue; // unsafe path (absolute / .. / symlink escaping the scope root)
    const settings = readJsonFile(file) ?? {};
    let touched = false;

    if (hooks.length > 0) {
      const hooksObj = (typeof settings['hooks'] === 'object' && settings['hooks'] !== null && !Array.isArray(settings['hooks']))
        ? (settings['hooks'] as Record<string, unknown>)
        : {};
      for (const h of hooks) {
        if (typeof h !== 'object' || h === null) continue;
        const rec = h as Record<string, unknown>;
        const event = typeof rec['event'] === 'string' ? rec['event'] : '';
        const script = typeof rec['script'] === 'string' ? rec['script'] : '';
        if (!event || !script || isUnsafeKey(event)) continue;
        // #1634: optional tool-scoping `matcher` (a settings.json concept — entry-level sibling of
        // `hooks`). Absent => match-all (field OMITTED so the existing shipped capabilities' wiring
        // is byte-for-byte unchanged, Hyrum's Law). The validator gates this to a non-empty string.
        const matcherRaw = rec['matcher'];
        const matcher = typeof matcherRaw === 'string' && matcherRaw.length > 0 ? matcherRaw : null;
        // #1460 CONF-1: resolve the declared (relative) script against the capability's OWN install
        // dir and CONFINE via realpath, then write the ABSOLUTE confined path as the hook command —
        // never the raw relative path (which would resolve against the CWD at hook-exec time and could
        // execute an arbitrary file). Absolute/`..` inputs and any script escaping the bundle (e.g.
        // through a symlinked subdir) return null and are SKIPPED, exactly as before.
        const absScript = confinedBundleScript(bundleDir, script);
        if (absScript === null) continue;
        // #1460 (R) HIGH + #1634: the hook `command` is consumed by a shell. `runnableHookCommand`
        // emits a `node`-prefixed POSIX-single-quoted absolute path for `.js`-family hooks (runs
        // without `+x`; mirrors first-party) and a bare single-quoted path otherwise. Single-quoting
        // keeps a space-containing install prefix as one shell token (cannot word-split or inject).
        const command = runnableHookCommand(absScript);
        const arr = Array.isArray(hooksObj[event]) ? (hooksObj[event] as unknown[]) : [];
        // #1634: stamp the marker so the entry is surgically strippable, and carry the declared
        // `matcher` (entry-level sibling of `hooks`) only when the author declared one.
        const entry: Record<string, unknown> = { [CAP_MARKER]: capId, hooks: [{ type: 'command', command }] };
        if (matcher !== null) entry['matcher'] = matcher;
        arr.push(entry);
        hooksObj[event] = arr;
        touched = true;
      }
      settings['hooks'] = hooksObj;
    }

    if (mcpEntries.length > 0) {
      // #3515 (epic #1900 F20): the MCP config below is written VERBATIM — command/args/env/cwd
      // are NOT confined to the bundle the way hook scripts are (confinedBundleScript, D5 rule 5).
      // This asymmetry is INTENTIONAL: most real MCP servers legitimately resolve command/args/cwd
      // to global or npx installs outside the capability bundle, so confinement would break them.
      // The compensating controls are disclosure + re-consent: the consent prompt renders an
      // explicit "not confined to the bundle" notice for every spawned server (summarizeDisclosure,
      // capability-trust.cts), and disclosureSignature folds command/args/env/cwd + the FULL
      // rawConfig as stable-sorted JSON (#1459 finding 5), so ANY config change forces re-consent.
      const mcpObj = (typeof settings['mcpServers'] === 'object' && settings['mcpServers'] !== null && !Array.isArray(settings['mcpServers']))
        ? (settings['mcpServers'] as Record<string, unknown>)
        : {};
      for (const { name, config } of mcpEntries) {
        if (!name || isUnsafeKey(name)) continue;
        // Marker isolation for the map-keyed mcpServers shape: only (re)write an entry we already own
        // or a brand-new name. A collision with an UNOWNED entry (the user's, or another capability's)
        // is SKIPPED so user config is never clobbered — hooks are arrays and append, but mcpServers is
        // keyed by name, so a blind overwrite would silently destroy the existing server config.
        const existing = mcpObj[name];
        const ownedByUs = typeof existing === 'object' && existing !== null
          && (existing as Record<string, unknown>)[CAP_MARKER] === capId;
        if (existing !== undefined && !ownedByUs) continue;
        const stamped = (typeof config === 'object' && config !== null && !Array.isArray(config))
          ? { ...(config as Record<string, unknown>), [CAP_MARKER]: capId }
          : { value: config, [CAP_MARKER]: capId };
        mcpObj[name] = stamped;
        touched = true;
      }
      settings['mcpServers'] = mcpObj;
    }

    if (touched) {
      if (!dryRun) {
        const refusal = sharedWriteRefusal(runtimeDir, relFile, file);
        if (refusal !== null) throw new Error(`${refusal} Nothing was written to it.`);
        writeJsonFileAtomic(file, settings);
      }
      records.push({ file: relFile, marker: capId });
    }
  }
  return records;
}

/** Takes the entries that are stamped with `capId` out of `settings`, and returns their number. */
function removeMarkedEntries(settings: Record<string, unknown>, capId: string): number {
  let removed = 0;
  const hooksObj = settings['hooks'];
  if (hooksObj && typeof hooksObj === 'object' && !Array.isArray(hooksObj)) {
    const ho = hooksObj as Record<string, unknown>;
    for (const event of Object.keys(ho)) {
      if (!Array.isArray(ho[event])) continue;
      const arr = ho[event] as unknown[];
      const kept = arr.filter(
        (e) => !(typeof e === 'object' && e !== null && (e as Record<string, unknown>)[CAP_MARKER] === capId),
      );
      removed += arr.length - kept.length;
      if (kept.length === 0) delete ho[event];
      else ho[event] = kept;
    }
    if (Object.keys(ho).length === 0) delete settings['hooks'];
  }

  const mcpObj = settings['mcpServers'];
  if (mcpObj && typeof mcpObj === 'object' && !Array.isArray(mcpObj)) {
    const mo = mcpObj as Record<string, unknown>;
    for (const name of Object.keys(mo)) {
      const v = mo[name];
      if (typeof v === 'object' && v !== null && (v as Record<string, unknown>)[CAP_MARKER] === capId) {
        delete mo[name];
        removed += 1;
      }
    }
    if (Object.keys(mo).length === 0) delete settings['mcpServers'];
  }
  return removed;
}

/**
 * Surgically remove a capability's owned entries (those stamped CAP_MARKER === capId) from each
 * recorded shared-config file, leaving everything else — including user hand-edits — untouched.
 * Idempotent: tolerates a missing/unparseable file or already-removed entries.
 *
 * `gsd_run` changes no runtime settings file (#7875). With `probe`, nothing is written and a call that
 * would change one ends with that refusal; without it, such a change throws.
 */
function stripCapabilitySharedEdits(args: {
  runtimeDir: string;
  capId: string;
  sharedEdits: Array<{ file: string; marker: string }>;
  probe?: boolean;
}): number {
  const { runtimeDir, capId, sharedEdits, probe } = args;
  let stripped = 0;
  for (const edit of sharedEdits) {
    const relFile = edit && typeof edit.file === 'string' ? edit.file : '';
    const file = confinedSharedFile(runtimeDir, relFile);
    if (file === null) continue; // unsafe path (absolute / .. / symlink escaping the scope root)
    const settings = readJsonFile(file);
    if (settings === null) continue; // missing/unparseable — nothing to strip
    const removed = removeMarkedEntries(settings, capId);
    if (removed === 0) continue;
    stripped += removed;
    if (guardedPlaceReason(file) !== null && probe) assertWriteAllowed('never', file, runtimeDir);
    if (probe) continue;
    const refusal = sharedWriteRefusal(runtimeDir, relFile, file);
    if (refusal !== null) throw new Error(`${refusal} Nothing was removed from it.`);
    writeJsonFileAtomic(file, settings);
  }
  return stripped;
}

/**
 * Is `id` a first-party capability id (present in the committed registry)? First-party always wins,
 * so an overlay reusing one of these ids — even a non-reserved name like "ui" — must be refused at
 * install (the loader would skip it at load anyway; rejecting here avoids writing an inert, shadowing
 * bundle). Fail-open to `false` if the registry cannot be read (the reserved-prefix gate still applies).
 */
function isFirstPartyCapabilityId(id: string): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const reg = require('./capability-registry.cjs') as { capabilities?: Record<string, unknown> };
    return !!(reg && reg.capabilities && Object.prototype.hasOwnProperty.call(reg.capabilities, id));
  } catch {
    return false;
  }
}

/**
 * Finding 5(b): bound the --shared-file COUNT against the same generous DoS cap the ledger applies
 * to `_pending.sharedFiles`. Returns an error string when over-cap (so the caller can fail fast
 * BEFORE source resolution / staging / shared-config writes), or null when within bounds.
 */
function checkSharedFileCount(sharedFiles: string[] | undefined): string | null {
  if (!Array.isArray(sharedFiles)) return null;
  if (sharedFiles.length > ledgerMod.MAX_SHARED_FILES) {
    return `too many --shared-file entries: ${sharedFiles.length} exceeds the maximum of ` +
      `${ledgerMod.MAX_SHARED_FILES}. A capability does not need this many shared-config files; ` +
      `reduce the --shared-file count.`;
  }
  return null;
}

/**
 * #1459: should this operation bind a user consent record? Only a PROJECT-scope op with a consent
 * store configured. GLOBAL scope is under the user's own home and is trusted without a record. A
 * caller that supplies a consentStoreDir but omits scope is treated as PROJECT (bind unless told
 * otherwise) — the conservative default that closes the trust gap.
 */
function shouldBindConsent(opts: LifecycleOptions): boolean {
  if (!opts.consentStoreDir) return false;
  const scope = opts.scope ?? 'project';
  return scope === 'project';
}

/**
 * #1459: a non-fatal capability-consent diagnostic on stderr. The lifecycle lib does not own a logger,
 * but a consent-binding skip/failure must be OBSERVABLE to the caller (IC-05/WIN-2, IC-07) — a silent
 * skip leaves a project cap inactive with no explanation. Best-effort: never throws (stderr can fail).
 */
function warnConsent(message: string): void {
  try { process.stderr.write(`capability consent: ${message}\n`); } catch { /* best-effort */ }
}

/**
 * #1459 IC-07: a PROJECT-scope op that did NOT supply a consentStoreDir cannot bind a consent record,
 * so the freshly-installed/upgraded project cap will be DISCOVERED-BUT-INACTIVE at load. That used to
 * be a SILENT skip. Emit a stderr warning so the caller knows consent binding was skipped (and why the
 * cap is inactive). Only fires for project scope with NO consent store — GLOBAL scope is trusted and
 * intentionally records nothing.
 */
function warnIfConsentSkipped(opts: LifecycleOptions, id: string): void {
  const scope = opts.scope ?? 'project';
  if (scope === 'project' && !opts.consentStoreDir) {
    warnConsent(
      `project-scope install of "${id}" did not supply a consent store (consentStoreDir); ` +
      `consent binding was SKIPPED, so this capability will be DISCOVERED-BUT-INACTIVE until consented.`,
    );
  }
}

/**
 * The value that `key` has for the project at `opts.runtimeDir`, or ''. The one lookup for the consent
 * record and for the consent text (#7971). The `config` entry of the staged manifest counts, as it
 * does in a run after the consent. It writes nothing, and throws when a config file that exists cannot
 * be read or parsed; an absent file is not a fault.
 */
function readConfiguredHost(opts: LifecycleOptions, key: string, manifest: Record<string, unknown>): string {
  if (!key) return '';
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cfgLoader = require('./config-loader.cjs') as {
    loadConfigResolved?: (
      ctx: import('./project-context.cjs').ProjectContext,
      options: { persist: boolean; stagedCapability: { id: unknown; config: unknown } },
    ) => { config?: Record<string, unknown>; degraded?: boolean; reason?: string };
  };
  const root = projectRootMod.consentProjectRoot(opts.runtimeDir);
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6934 lazy like the config-loader require above: this module keeps its top-level imports to leaf modules
  const { resolveProjectContext } = require('./project-context.cjs') as typeof import('./project-context.cjs');
  const stagedCapability = { id: manifest['id'], config: manifest['config'] };
  const ctx = resolveProjectContext(root, { explicit: root });
  const resolution = cfgLoader.loadConfigResolved?.(ctx, { persist: false, stagedCapability });
  // A `workstream_fallback` also reports `degraded`, and it reads the root file, as a run does.
  if (resolution?.degraded && resolution.reason !== 'workstream_fallback') {
    throw new Error(`the configuration cannot be read: ${resolution.reason}`);
  }
  let cur: unknown = resolution?.config ?? {};
  for (const part of key.split('.')) {
    if (cur === null || typeof cur !== 'object') { cur = undefined; break; }
    cur = Object.prototype.hasOwnProperty.call(cur, part)
      ? (cur as Record<string, unknown>)[part]
      : undefined;
  }
  return laneInvocation().configString(cur) ?? '';
}

/** #7971: the module that reads and normalizes reviewer hosts for the run. */
function laneInvocation(): typeof import('./review-lane-invocation.cjs') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy: top-level imports stay leaf modules
  return require('./review-lane-invocation.cjs') as typeof import('./review-lane-invocation.cjs');
}

/** The normal form of a reviewer host, the same as the invocation path uses. */
function normalizeReviewerHost(host: string): string {
  return laneInvocation().normalizeHost(host);
}

/** #7971: the code of each note that the consent text shows with a reviewer host. */
const HOST_NOTE_CODE = Object.freeze({ GLOBAL_INSTALL: 'global_install', USERINFO_REMOVED: 'userinfo_removed' });

/** The answer of the host resolver for the consent text. */
type HostAnswer = { host: string; note?: string; noteCode?: string; notUrl?: boolean };

/**
 * #7971: a configured host for the consent text, without a user name and password, which
 * `normalizeHost` removes. `notUrl` marks text that is not a URL, so it gets no `[local]` tag.
 */
function withoutUserInfo(configured: string): HostAnswer {
  let parsed: URL | null = null;
  try {
    parsed = new URL(configured);
  } catch {
    parsed = null;
  }
  const isUrl = !!parsed?.hostname;
  const { hasUserInfo, USERINFO_REMOVED_NOTE } = laneInvocation();
  return {
    host: normalizeReviewerHost(configured),
    ...(hasUserInfo(configured) ? { note: USERINFO_REMOVED_NOTE, noteCode: HOST_NOTE_CODE.USERINFO_REMOVED } : {}),
    ...(configured && !isUrl ? { notUrl: true } : {}),
  };
}

/**
 * #7971: the reviewer host for the consent text. A project install shows the configured value of its
 * project; a key with no value shows the marker, and the declared fallback keeps its own line. A
 * global capability runs in many projects, so no value of one folder is shown.
 */
function disclosureHostResolver(
  opts: LifecycleOptions,
  readHost: HostReader,
): (key: string) => HostAnswer {
  return (key) => {
    if (opts.scope === 'global') {
      return {
        host: '',
        note: 'a global install: each project sets this host in its own configuration',
        noteCode: HOST_NOTE_CODE.GLOBAL_INSTALL,
      };
    }
    return withoutUserInfo(readHost(key));
  };
}

type HostReader = (key: string) => string;

/**
 * #7971: `readConfiguredHost`, one time for each key in an install or update, so that the consent
 * record gets the host that the consent text showed. A read that failed stays failed.
 */
function hostReader(opts: LifecycleOptions, manifest: Record<string, unknown>): HostReader {
  const seen = new Map<string, HostReader>();
  return (key) => {
    let answer = seen.get(key);
    if (!answer) {
      try {
        const value = readConfiguredHost(opts, key, manifest);
        answer = () => value;
      } catch (err) {
        answer = () => { throw err; };
      }
      seen.set(key, answer);
    }
    return answer(key);
  };
}

/**
 * Resolve the host key of an `openai-http` reviewer lane, or of the HTTP probe of another lane, to
 * the destination it currently names, or `undefined` when this capability has no such lane.
 *
 * Falls back to the lane's declared `defaultHost` when the key is unset, because that is exactly
 * what the invocation path will do — binding the config value while the runtime uses the default
 * would guarantee a mismatch on the very first review.
 *
 * Non-throwing: consent binding is best-effort and must never turn a successful install into a
 * failure. A lane with no host, or with a configuration that cannot be read, records
 * `NO_HOST_AT_CONSENT`, so a host that is set later needs a new consent (#7971).
 */
function resolveReviewerEgressHost(manifest: Record<string, unknown>, readHost: HostReader): string | undefined {
  try {
    const reviewer = manifest['reviewer'];
    if (reviewer === null || typeof reviewer !== 'object' || Array.isArray(reviewer)) return undefined;
    const r = reviewer as Record<string, unknown>;
    const { NO_HOST_AT_CONSENT, separateProbeHostKey } = laneInvocation();
    let key = separateProbeHostKey(r);
    let fallback = '';
    if (!key) {
      if (r['transport'] !== 'openai-http') return undefined;
      const invoke = r['invoke'];
      if (invoke === null || typeof invoke !== 'object') return undefined;
      const inv = invoke as Record<string, unknown>;
      key = typeof inv['hostConfigKey'] === 'string' ? inv['hostConfigKey'] : '';
      fallback = typeof inv['defaultHost'] === 'string' ? inv['defaultHost'] : '';
    }

    try {
      return normalizeReviewerHost(readHost(key) || fallback) || NO_HOST_AT_CONSENT;
    } catch {
      return NO_HOST_AT_CONSENT;
    }
  } catch {
    return undefined;
  }
}

/** #7971: the codes for why an update asks for consent; `consentReasons` of a result holds them. */
const CONSENT_REASON = Object.freeze({
  SURFACE_CHANGED: 'surface_changed',
  NO_CONSENT_RECORD: 'no_consent_record',
  HOST_DIFFERS: 'reviewer_host_differs',
  NO_RECORDED_HOST: 'no_recorded_host',
  SOURCE_NOT_ACCEPTED: 'source_not_accepted',
});

type ConsentReason = (typeof CONSENT_REASON)[keyof typeof CONSENT_REASON];

/** The sentence that the command shows for each code. */
const CONSENT_REASON_TEXT: Readonly<Record<ConsentReason, string>> = Object.freeze({
  surface_changed: 'The executable surface changed.',
  no_consent_record: 'This machine has no consent record for the installed bundle.',
  reviewer_host_differs: 'The reviewer host differs from the consent record.',
  no_recorded_host: 'The consent record has no reviewer host.',
  source_not_accepted: 'You did not accept the source of this update on this machine.',
});

/**
 * #7971: why the consent record of this project does not cover an update, whatever the two manifests
 * say; one code for each reason, and none when it covers the update. The bundle has something
 * executable and no record covers the installed content; or the update has a lane with a configured
 * host that is not the one in the record, or the record has no host. A hash or a store that cannot
 * be read counts as no record. A review run with a record that has no host stays permitted
 * (ADR-2782 D4): only the update asks.
 */
function recordConsentReasons(
  opts: LifecycleOptions,
  id: string,
  installedDir: string,
  manifest: Record<string, unknown>,
  hasExecutable: boolean,
  readHost: HostReader,
): ConsentReason[] {
  if (!shouldBindConsent(opts)) return [];
  const record = { gsdHome: opts.consentStoreDir, projectRoot: projectRootMod.consentProjectRoot(opts.runtimeDir), id };
  const reasons: ConsentReason[] = [];
  let covered = true;
  if (hasExecutable) {
    try {
      const contentHash = consentMod.bundleContentHash(installedDir);
      covered = consentMod.hasProjectConsent({ ...record, contentHash });
    } catch {
      covered = false;
    }
    if (!covered) reasons.push(CONSENT_REASON.NO_CONSENT_RECORD);
  }
  const now = resolveReviewerEgressHost(manifest, readHost);
  if (now === undefined) return reasons;
  const { NO_HOST_AT_CONSENT } = laneInvocation();
  const stored = consentMod.readConsentedReviewerHost(record);
  if (stored && stored !== NO_HOST_AT_CONSENT) {
    if (normalizeReviewerHost(stored) !== now) reasons.push(CONSENT_REASON.HOST_DIFFERS);
  } else if (stored ? now !== NO_HOST_AT_CONSENT : covered) {
    reasons.push(CONSENT_REASON.NO_RECORDED_HOST);
  }
  return reasons;
}

/**
 * Record a project-scope user consent for `id` AFTER its ledger commit (#1459). The consent is bound to the
 * RECOMPUTED full-bundle content hash of the INSTALLED bundle (capDir), which is the security binding
 * (CB-1/CB-2). The record also holds `integrity` and `disclosureSignature` (for the re-consent UX), the resolved
 * reviewer host (#7971), and `sourceId`: the identity of the source that the user accepted, or undefined when
 * there is none (#7875). The loader recomputes `bundleContentHash(capDir)` at load and re-activates exactly this
 * bundle on THIS machine; a forged or cloned project ledger without this record, or with other bundle content,
 * stays inactive.
 *
 * The content hash MUST be computed from the bundle as it now lives on disk (capDir(runtimeDir, id)),
 * NOT the staged dir — the loader hashes the installed capDir, so the two must agree.
 *
 * Best-effort: a consent-store write failure must not turn a successful install/upgrade into a
 * failure (the bundle is already committed) — it is surfaced as a warning, not a throw.
 */
function bindProjectConsent(
  opts: LifecycleOptions,
  id: string,
  integrity: string,
  manifest: Record<string, unknown>,
  readHost: HostReader,
  sourceId: string | undefined,
): void {
  // #1459 IC-07: a project-scope op WITHOUT a consent store cannot bind — warn (then nothing to do).
  if (!shouldBindConsent(opts)) {
    warnIfConsentSkipped(opts, id);
    return;
  }
  try {
    consentMod.recordProjectConsent({
      gsdHome: opts.consentStoreDir,
      // #1459 IC-01/CB-4: bind the record's projectRoot through the SINGLE canonical helper so the
      // RECORD key matches the loader's LOOKUP key (consentProjectRoot) and `trust revoke`. The bundle
      // hash is still taken over the ACTUAL on-disk install location (capDir(opts.runtimeDir, id)).
      projectRoot: projectRootMod.consentProjectRoot(opts.runtimeDir),
      id,
      integrity,
      disclosureSignature: trustMod.signatureForManifest(manifest),
      contentHash: consentMod.bundleContentHash(capDir(opts.runtimeDir, id)),
      // ADR-2782 D5 rule 1 (#2799): bind the RESOLVED egress destination, not merely the config key
      // that names it. The key lives in `.planning/config.json`, outside the SHA-pinned bundle, so
      // without this the user consents to "wherever that key points" — a promise the bundle hash
      // cannot keep. Phase 5b re-resolves and compares at invocation (rule 4).
      reviewerHost: resolveReviewerEgressHost(manifest, readHost),
      source: sourceId,
    });
  } catch (err) {
    // #1459 IC-05/WIN-2: a consent-store write failure (read-only/UNC/NFS store) must NOT turn an
    // otherwise-successful install/upgrade into a failure — the bundle is already committed. Surface a
    // non-fatal warning (naming the store path so the operator can fix permissions and re-consent via
    // `gsd capability trust`), and let the op SUCCEED. The cap is simply inactive until consent writes.
    const storePath = (() => {
      try { return consentMod.consentStorePath(opts.consentStoreDir); } catch { return String(opts.consentStoreDir); }
    })();
    warnConsent(
      `could not write the consent record for "${id}" to "${storePath}": ${(err as Error).message}. ` +
      `The install succeeded but this capability stays INACTIVE until consent can be recorded.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

interface InstallResult {
  status: 'installed' | 'aborted' | 'blocked';
  id?: string;
  version?: string;
  disclosure?: Disclosure;
  blockReasons?: string[];
  blockCodes?: string[];
  requiresConsent?: boolean;
}

/**
 * Install a capability from a spec. Resolves (copy-only, integrity+engines verified), evaluates
 * the trust gate, and only promotes + records when policy allows and consent (if required) was
 * granted. Nothing is written on a blocked or aborted result.
 */
async function installCapability(spec: string, opts: LifecycleOptions): Promise<InstallResult> {
  const { runtimeDir, hostVersion, strictKnownRegistries, consentGranted, integrity, sharedFiles, execOverrides } = opts;

  // Pre-fetch source gate: never fetch/clone a disallowed source.
  let parsedPre: ReturnType<typeof sourceMod.parseSpec>;
  try {
    parsedPre = sourceMod.parseSpec(spec);
  } catch (err) {
    return { status: 'blocked', blockReasons: [(err as Error).message] };
  }
  const srcPre = trustMod.evaluateSourceAllowed(parsedPre, strictKnownRegistries);
  if (!srcPre.allowed) {
    return { status: 'blocked', blockReasons: [srcPre.reason ?? 'source not allowed'] };
  }

  // Finding 5(b) (MEDIUM): bound the --shared-file COUNT EARLY — BEFORE source resolution, staging,
  // or any shared-config write — so an over-cap install fails fast with a clear count error instead
  // of writing files + leaving a `_pending` for reconcile to clean up. The same generous DoS cap as
  // the ledger's `_pending.sharedFiles` validation.
  const sharedCountError = checkSharedFileCount(sharedFiles);
  if (sharedCountError) return { status: 'blocked', blockReasons: [sharedCountError] };

  // Finding 1 (HIGH): strict ledger PREFLIGHT — BEFORE source resolution, staging, trust, or
  // consent. On a corrupt-but-present ledger this must block IMMEDIATELY with a corruption
  // reason. The previous order called _resolve first (creating .gsd/capabilities/.staging) and
  // only strict-read later, so a corrupt ledger could surface as `aborted` (consent) for an
  // executable install without --yes BEFORE the corruption was ever reported, and would leave a
  // staging dir behind. A non-throwing read here is a READ-ONLY operation: it touches no lock and
  // creates no directory. The later read (re-read under lock before commit) is kept for race-safety.
  try {
    ledgerMod.readLedgerStrict(runtimeDir);
  } catch (err) {
    return { status: 'blocked', blockReasons: [(err as Error).message] };
  }

  const linkedStaging = isProjectScope(opts.scope) ? linkInStore(runtimeDir, '.staging') : null;
  if (linkedStaging !== null) return { status: 'blocked', blockReasons: [linkRefusal(linkedStaging, 'Nothing was installed.')] };

  // Resolve copy-only into staging (do NOT promote — trust gate decides first).
  const resolve = opts._resolve ?? sourceMod.resolveCapabilitySource;
  let resolved;
  try {
    resolved = await resolve(spec, {
      hostVersion,
      gsdHome: runtimeDir,
      integrity,
      promote: false,
      // The lifecycle owns the engines gate via checkEngines (so it can also surface a
      // compatVersions downgrade hint); the resolver must not pre-empt it by throwing.
      skipEnginesGate: true,
      execOverrides,
    });
  } catch (err) {
    return { status: 'blocked', blockReasons: [(err as Error).message] };
  }

  const stagedDir = resolved.stagedDir;
  // Serialize the fs swap + ledger writes (and reconcile) so a concurrent op can't interleave.
  const lock = acquireLock(runtimeDir);
  try {
    if (!lock) {
      return { status: 'blocked', id: resolved.id, blockReasons: ['another capability operation is in progress'] };
    }
    const manifest = readManifest(stagedDir);
    if (manifest === null) {
      return { status: 'blocked', blockReasons: ['staged capability.json is missing or invalid'] };
    }
    if (opts.expectedId && resolved.id !== opts.expectedId) {
      return { status: 'blocked', id: resolved.id, blockReasons: [`source resolved to capability id "${resolved.id}" but "${opts.expectedId}" was expected; refusing`] };
    }
    // ROOT FIX 3: reject unsafe capability ids before any promotion or ledger write.
    // A .gsd/capabilities/constructor (or __proto__, prototype) bundle must never be promoted —
    // the resolved id is untrusted data from the bundle's capability.json.
    if (ledgerMod.isUnsafeCapabilityId(resolved.id)) {
      return { status: 'blocked', id: resolved.id, blockReasons: [`capability id "${resolved.id}" is unsafe (prototype-pollution key or invalid kebab-case); refusing to install`] };
    }
    if (isFirstPartyCapabilityId(resolved.id)) {
      return { status: 'blocked', id: resolved.id, blockReasons: [`"${resolved.id}" is a first-party capability id and cannot be overridden by a third-party overlay`] };
    }
    // The promotion renames and deletes in the folder of this id.
    const linked = isProjectScope(opts.scope) ? linkInStore(runtimeDir, resolved.id) : null;
    if (linked !== null) {
      return { status: 'blocked', id: resolved.id, blockReasons: [linkRefusal(linked, 'Nothing was installed.')] };
    }

    const readHost = hostReader(opts, manifest);
    const verdict = trustMod.evaluateInstallTrust({
      parsed: parsedPre,
      manifest,
      stagedDir,
      strictKnownRegistries,
      hostVersion,
      integrityPin: resolveIntegrityPin(opts.integrity, parsedPre),
      resolveHost: disclosureHostResolver(opts, readHost),
    });

    if (!verdict.allowed) {
      return { status: 'blocked', disclosure: verdict.disclosure, blockReasons: verdict.blockReasons };
    }
    if (verdict.requiresConsent && !consentGranted) {
      return { status: 'aborted', disclosure: verdict.disclosure, requiresConsent: true };
    }

    const finalDir = capDir(runtimeDir, resolved.id);
    const relCapDir = slashed(path.relative(runtimeDir, finalDir));
    const files = (sharedFiles ?? []).map(slashed);

    // A reinstall over an existing bundle behaves like an upgrade (preserve the old on rollback).
    // readLedgerStrict: returns null when MISSING (fresh first install), throws CorruptLedgerError
    // when the ledger FILE EXISTS but is unparseable. Using the strict variant ensures a
    // corrupt-but-present ledger fails closed rather than silently treating it as "no prior entry".
    let existingLedger: LedgerFile | null;
    try {
      existingLedger = ledgerMod.readLedgerStrict(runtimeDir);
    } catch (err) {
      return { status: 'blocked', id: resolved.id, blockReasons: [(err as Error).message] };
    }
    const prior = existingLedger && Object.prototype.hasOwnProperty.call(existingLedger.entries, resolved.id)
      ? existingLedger.entries[resolved.id]
      : null;
    const linkedBackup = linkedHeldBackup(opts, prior, resolved.id);
    if (linkedBackup !== null) {
      return { status: 'blocked', id: resolved.id, blockReasons: [linkRefusal(linkedBackup, 'Nothing was installed.')] };
    }
    const hadDir = fs.existsSync(finalDir);
    const priorSharedFiles = prior ? ledgerSharedFiles(prior) : [];
    const candidateFiles = Array.from(new Set([...priorSharedFiles, ...files]));
    // #5315: refuse a symlinked shared file the install WOULD write (prior entries are stripped; the
    // new manifest's dry-run lists the rest) before the intent or any filesystem mutation.
    const wouldWriteFiles = applyCapabilitySharedEdits({ runtimeDir, capId: resolved.id, manifest, sharedFiles: files, dryRun: true }).map((r) => r.file);
    const symlinkRefusal = sharedFileSymlinkRefusal(runtimeDir, Array.from(new Set([...priorSharedFiles, ...wouldWriteFiles])));
    if (symlinkRefusal) return symlinkBlocked(resolved.id, symlinkRefusal);
    const unwritable = writtenFilesRefusal(runtimeDir, resolved.id, priorSharedFiles, wouldWriteFiles);
    if (unwritable !== null) return { status: 'blocked', id: resolved.id, blockReasons: [unwritable] };
    // #7875: a backup that recovery keeps stays the backup of this intent too, or the sweep deletes it.
    const held = heldBackupOf(prior, resolved.id, finalDir);
    // CONC-3: nonce'd backup name prevents same-ms cross-process collision.
    const backupName = held ?? (hadDir ? newBackupName(resolved.id) : null);

    // INTENT: record BEFORE any filesystem mutation so a crash is recoverable (Codex R2 H1).
    // Kind 'upgrade' is used ONLY when BOTH a prior ledger entry AND the on-disk bundle exist (a
    // true reinstall-over-existing): the intent then carries the PRIOR metadata + a backup, so a
    // rollback restores the old files AND their matching ledger entry (Codex R3 H2/M6). Otherwise
    // it is a fresh install (kind 'install', no usable old state) whose rollback removes the
    // half-installed entry entirely.
    const isUpgradeLike = !!prior && (hadDir || held !== null);
    const pendingBase: LedgerEntry = isUpgradeLike
      ? { ...prior }
      : {
          id: resolved.id,
          version: resolved.version,
          source: resolved.source,
          integrity: resolved.integrity ?? '',
          files: [relCapDir],
          sharedEdits: prior?.sharedEdits ?? [],
        };
    // recordInstall calls readLedgerStrict internally and can throw CorruptLedgerError if the
    // ledger is corrupt. Catch it here so the function always returns a typed result, never throws.
    // DOS-4: pass the already-strict-read `existingLedger` as the base so recordInstall skips a
    // redundant strict re-read (we hold the lock, so the on-disk ledger cannot change underneath it).
    try {
      ledgerMod.recordInstall(runtimeDir, {
        ...pendingBase,
        _pending: { kind: isUpgradeLike ? 'upgrade' : 'install', backupName, sharedFiles: candidateFiles },
      }, { baseLedger: existingLedger });
    } catch (err) {
      return { status: 'blocked', id: resolved.id, blockReasons: [(err as Error).message] };
    }

    let committed = false;
    let backupDir: string | null = null;
    try {
      ({ backupDir } = promoteStagingToFinal(stagedDir, finalDir, backupName ?? undefined, held !== null));
      const sharedEdits = reapplyCapabilitySharedEdits({ runtimeDir, capId: resolved.id, stripFiles: candidateFiles, applyFiles: files, manifest });
      // COMMIT: rewrite WITHOUT _pending. Clearing the intent IS the commit.
      ledgerMod.recordInstall(runtimeDir, {
        id: resolved.id,
        version: resolved.version,
        source: resolved.source,
        integrity: resolved.integrity ?? '',
        files: [relCapDir],
        sharedEdits,
      });
      committed = true;
      // #1459: a CONSENTED project install (no consent needed for declarative; granted for
      // executable) records a user consent in the user-owned consent store AFTER the ledger commit,
      // bound to integrity + disclosure signature. Without this record the loader leaves the project
      // overlay inactive — closing the repo-plantable-ledger bypass. Global scope records nothing.
      bindProjectConsent(opts, resolved.id, resolved.integrity ?? '', manifest, readHost, sourceMod.sourceIdentity(resolved.source));
    } catch (err) {
      // Swap/commit failed; the intent remains for reconcile to roll back.
      return { status: 'blocked', id: resolved.id, blockReasons: [(err as Error).message] };
    } finally {
      if (committed && backupDir) { try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
    }

    return { status: 'installed', id: resolved.id, version: resolved.version, disclosure: verdict.disclosure };
  } finally {
    // If staging survived (blocked/aborted/throw before promotion), clean it up; release the lock.
    try { if (fs.existsSync(stagedDir)) fs.rmSync(stagedDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    releaseLock(lock);
  }
}

// ---------------------------------------------------------------------------
// Upgrade (atomic stage-then-swap, ledger = commit point)
// ---------------------------------------------------------------------------

interface UpgradeResult {
  status: 'upgraded' | 'aborted' | 'blocked' | 'not_installed';
  id?: string;
  fromVersion?: string;
  toVersion?: string;
  disclosure?: Disclosure;
  blockReasons?: string[];
  blockCodes?: string[];
  requiresConsent?: boolean;
  /** #7971: why an 'aborted' update asks, one `CONSENT_REASON` code each. */
  consentReasons?: ConsentReason[];
  /** For an `aborted` update of a project: its source, and whether the user accepted that source. */
  source?: string;
  sourceAccepted?: boolean;
}

/**
 * Upgrade an installed capability from a (new-version) spec via atomic stage-then-swap. The new
 * bundle is fully fetched, verified, and validated into staging; the old bundle is set aside;
 * the new is swapped in; THEN the ledger is rewritten (commit point); THEN the backup is dropped.
 * A crash anywhere leaves either the old or the new bundle fully intact — see reconcileCapabilities.
 *
 * Re-prompts for consent (returns 'aborted' when consent not granted) when the executable surface
 * set changed between the installed version and the new one. A project update also asks when the
 * consent record of this machine does not cover it — see `recordConsentReasons` (#7971) — or names no
 * or another source (#7875). A project update to a version without an executable surface asks nothing.
 */
async function upgradeCapability(spec: string, opts: LifecycleOptions): Promise<UpgradeResult> {
  const { runtimeDir, hostVersion, strictKnownRegistries, consentGranted, integrity, sharedFiles, execOverrides } = opts;

  let parsedPre: ReturnType<typeof sourceMod.parseSpec>;
  try {
    parsedPre = sourceMod.parseSpec(spec);
  } catch (err) {
    return { status: 'blocked', blockReasons: [(err as Error).message] };
  }
  const srcPre = trustMod.evaluateSourceAllowed(parsedPre, strictKnownRegistries);
  if (!srcPre.allowed) {
    return { status: 'blocked', blockReasons: [srcPre.reason ?? 'source not allowed'] };
  }

  // Finding 5(b) (MEDIUM): bound the --shared-file COUNT EARLY — BEFORE source resolution/staging.
  const sharedCountError = checkSharedFileCount(sharedFiles);
  if (sharedCountError) return { status: 'blocked', blockReasons: [sharedCountError] };

  // Finding 1 (HIGH): strict ledger PREFLIGHT — BEFORE source resolution, staging, trust, or
  // re-consent. On a corrupt-but-present ledger this must block IMMEDIATELY with a corruption
  // reason, never fetch/stage the new bundle, and never surface a downstream not_installed/consent
  // result that masks the corruption. Read-only — takes no lock, creates no directory. The later
  // read (re-read under lock before commit) is kept for race-safety.
  try {
    ledgerMod.readLedgerStrict(runtimeDir);
  } catch (err) {
    return { status: 'blocked', blockReasons: [(err as Error).message] };
  }

  const linkedStaging = isProjectScope(opts.scope) ? linkInStore(runtimeDir, '.staging') : null;
  if (linkedStaging !== null) return { status: 'blocked', blockReasons: [linkRefusal(linkedStaging, 'Nothing was updated.')] };

  const resolve = opts._resolve ?? sourceMod.resolveCapabilitySource;
  let resolved;
  try {
    resolved = await resolve(spec, {
      hostVersion,
      gsdHome: runtimeDir,
      integrity,
      promote: false,
      // The lifecycle owns the engines gate via checkEngines (so it can also surface a
      // compatVersions downgrade hint); the resolver must not pre-empt it by throwing.
      skipEnginesGate: true,
      execOverrides,
    });
  } catch (err) {
    return { status: 'blocked', blockReasons: [(err as Error).message] };
  }

  const stagedDir = resolved.stagedDir;
  let committed = false;
  const lock = acquireLock(runtimeDir);
  try {
    if (!lock) {
      return { status: 'blocked', id: resolved.id, blockReasons: ['another capability operation is in progress'] };
    }
    if (opts.expectedId && resolved.id !== opts.expectedId) {
      return { status: 'blocked', id: resolved.id, blockReasons: [`source for "${opts.expectedId}" now resolves to a different capability id "${resolved.id}"; refusing to upgrade`] };
    }
    // ROOT FIX 3: reject unsafe capability ids before any ledger read or promotion.
    if (ledgerMod.isUnsafeCapabilityId(resolved.id)) {
      return { status: 'blocked', id: resolved.id, blockReasons: [`capability id "${resolved.id}" is unsafe (prototype-pollution key or invalid kebab-case); refusing to upgrade`] };
    }
    // The swap renames and deletes in the folder of this id.
    const linked = isProjectScope(opts.scope) ? linkInStore(runtimeDir, resolved.id) : null;
    if (linked !== null) {
      return { status: 'blocked', id: resolved.id, blockReasons: [linkRefusal(linked, 'Nothing was updated.')] };
    }
    // readLedgerStrict: returns null when MISSING (not installed), throws CorruptLedgerError
    // when the ledger FILE EXISTS but is unparseable. Using the strict variant ensures a
    // corrupt-but-present ledger fails closed rather than silently reporting not_installed.
    let existing: LedgerFile | null;
    try {
      existing = ledgerMod.readLedgerStrict(runtimeDir);
    } catch (err) {
      return { status: 'blocked', id: resolved.id, blockReasons: [(err as Error).message] };
    }
    const prior = existing && Object.prototype.hasOwnProperty.call(existing.entries, resolved.id)
      ? existing.entries[resolved.id]
      : null;
    if (!prior) {
      return { status: 'not_installed', id: resolved.id, blockReasons: ['capability is not installed; use install'] };
    }
    const linkedBackup = linkedHeldBackup(opts, prior, resolved.id);
    if (linkedBackup !== null) {
      return { status: 'blocked', id: resolved.id, blockReasons: [linkRefusal(linkedBackup, 'Nothing was updated.')] };
    }

    const newManifest = readManifest(stagedDir);
    if (newManifest === null) {
      return { status: 'blocked', blockReasons: ['staged capability.json is missing or invalid'] };
    }

    const readHost = hostReader(opts, newManifest);
    const verdict = trustMod.evaluateInstallTrust({
      parsed: parsedPre,
      manifest: newManifest,
      stagedDir,
      strictKnownRegistries,
      hostVersion,
      integrityPin: resolveIntegrityPin(opts.integrity, parsedPre),
      resolveHost: disclosureHostResolver(opts, readHost),
    });
    if (!verdict.allowed) {
      return { status: 'blocked', disclosure: verdict.disclosure, blockReasons: verdict.blockReasons };
    }

    // Re-consent when the executable surface set changed between versions. In a project the bundle and
    // the source that the ledger names can be from the repository. So an unchanged set counts only with
    // the consent of this machine to that bundle from this source, and to its reviewer host. A version
    // without an executable surface asks nothing, as at install.
    const finalDir = capDir(runtimeDir, resolved.id);
    // With a held backup the live folder has a bundle that no one accepted: the backup is the old one.
    const held = heldBackupOf(prior, resolved.id, finalDir);
    const acceptedDir = held === null ? finalDir : path.join(path.dirname(finalDir), held);
    const oldManifest = readManifest(acceptedDir) ?? {};
    const oldDisclosure = trustMod.discloseExecutableSurfaces(oldManifest);
    const project = isProjectScope(opts.scope);
    const hasExecutable = verdict.requiresConsent === true;
    const source = sourceMod.sourceIdentity(resolved.source);
    const kept = acceptedSource(opts, resolved.id, acceptedDir);
    const recordReasons = recordConsentReasons(opts, resolved.id, acceptedDir, newManifest, hasExecutable, readHost);
    const changed = (!project || hasExecutable) && trustMod.executableSetChanged(oldDisclosure, verdict.disclosure);
    // Without a record of the installed bundle there is no accepted source: that reason says it.
    const newSource = project && hasExecutable && kept !== source
      && !recordReasons.includes(CONSENT_REASON.NO_CONSENT_RECORD);
    const consentReasons: ConsentReason[] = [
      ...(changed ? [CONSENT_REASON.SURFACE_CHANGED] : []),
      ...(newSource ? [CONSENT_REASON.SOURCE_NOT_ACCEPTED] : []),
      ...recordReasons,
    ];
    if (consentReasons.length > 0 && !consentGranted) {
      return {
        status: 'aborted', disclosure: verdict.disclosure, requiresConsent: true, consentReasons,
        ...(project ? { source, sourceAccepted: kept === source } : {}),
      };
    }

    const files = (sharedFiles ?? []).map(slashed);
    // Every shared file that EITHER the old or the new version touches must be cleaned on a
    // rollback, so a crash mid-swap can never strand the new version's executable config.
    const priorFiles = ledgerSharedFiles(prior);
    const candidateFiles = Array.from(new Set([...priorFiles, ...files]));

    // #5315: refuse a symlinked shared file the upgrade WOULD write (prior entries are stripped; the
    // new manifest's dry-run lists the rest) before the intent or any filesystem mutation.
    const wouldWriteFiles = applyCapabilitySharedEdits({ runtimeDir, capId: resolved.id, manifest: newManifest, sharedFiles: files, dryRun: true }).map((r) => r.file);
    const symlinkRefusal = sharedFileSymlinkRefusal(runtimeDir, Array.from(new Set([...priorFiles, ...wouldWriteFiles])));
    if (symlinkRefusal) return symlinkBlocked(resolved.id, symlinkRefusal);
    const unwritable = writtenFilesRefusal(runtimeDir, resolved.id, priorFiles, wouldWriteFiles);
    if (unwritable !== null) return { status: 'blocked', id: resolved.id, blockReasons: [unwritable] };
    // INTENT: record the in-flight upgrade BEFORE touching the filesystem. Its presence — not a
    // version comparison — is the commit signal reconcile uses (Codex R1 H3).
    // Wrap in try/catch so a disk failure (EPERM, ENOSPC, …) at the intent-write stage
    // returns a blocked result rather than a raw stack trace (finding 4).
    const backupName = held ?? newBackupName(resolved.id); // CONC-3: nonce'd, collision-resistant.
    try {
      ledgerMod.recordInstall(runtimeDir, { ...prior, _pending: { kind: 'upgrade', backupName, sharedFiles: candidateFiles } });
    } catch (err) {
      return { status: 'blocked', id: resolved.id, blockReasons: [(err as Error).message] };
    }

    let backupDir: string | null = null;
    try {
      // Atomic swap: old -> backup(backupName), new -> live.
      ({ backupDir } = promoteStagingToFinal(stagedDir, finalDir, backupName, held !== null));

      // Re-derive shared edits across ALL candidate files: strip old marker entries, apply new.
      const sharedEdits = reapplyCapabilitySharedEdits({ runtimeDir, capId: resolved.id, stripFiles: candidateFiles, applyFiles: files, manifest: newManifest });

      // COMMIT: rewrite the entry WITHOUT _pendingUpgrade. Clearing the intent IS the commit.
      const relCapDir = slashed(path.relative(runtimeDir, finalDir));
      ledgerMod.recordInstall(runtimeDir, {
        id: resolved.id,
        version: resolved.version,
        source: resolved.source,
        integrity: resolved.integrity ?? '',
        files: [relCapDir],
        sharedEdits,
      });
      committed = true;
      // #1459: re-record the project consent for the UPGRADED bundle (new integrity + signature) so
      // the loader re-activates exactly the new version on THIS machine. Global scope records nothing.
      // #7875: an update that asked nothing records no new source. The accepted one, if any, stays.
      bindProjectConsent(opts, resolved.id, resolved.integrity ?? '', newManifest, readHost, consentGranted ? source : kept);
    } catch (err) {
      // Swap/commit failed mid-flight; the intent remains in the ledger so reconcile can recover.
      return { status: 'blocked', id: resolved.id, blockReasons: [(err as Error).message] };
    } finally {
      // Drop the backup ONLY after a successful commit; on failure leave it for reconcile.
      if (committed && backupDir) {
        try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }

    return { status: 'upgraded', id: resolved.id, fromVersion: prior.version, toVersion: resolved.version, disclosure: verdict.disclosure };
  } finally {
    try { if (fs.existsSync(stagedDir)) fs.rmSync(stagedDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    releaseLock(lock);
  }
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

interface RemoveResult {
  status: 'removed' | 'not_installed' | 'blocked';
  id: string;
  strippedEdits?: number;
  removedFiles?: string[];
  dataPreserved?: boolean;
  blockReasons?: string[];
  blockCodes?: string[];
  /**
   * #1459 finding 3 (round 6): true when the files/ledger were removed but the project-scope consent
   * record could NOT be revoked (e.g. the consent-store lock could not be acquired — revokeProjectConsent
   * THROWS rather than doing an unlocked delete). The removal is still `removed` (the bundle is gone), but
   * a STALE consent record remains that a byte-identical re-drop + forged ledger could reactivate against,
   * so the caller must report a NON-CLEAN removal and tell the user to clear it (`gsd capability trust revoke`).
   */
  consentRevokeFailed?: boolean;
  /** Human-readable detail naming the stale consent record when consentRevokeFailed is true. */
  consentRevokeWarning?: string;
}

/** The answer of `linkInStore`, for the data folder of a capability. */
function linkInData(runtimeDir: string, id: string): string | null {
  const gsd = path.join(runtimeDir, '.gsd');
  return [gsd, path.join(gsd, 'capability-data'), capDataDir(runtimeDir, id)].find((at) => {
    try {
      return fs.lstatSync(at).isSymbolicLink();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      return code !== 'ENOENT' && code !== 'ENOTDIR';
    }
  }) ?? null;
}

/**
 * Why a removal of `id` must not run, or null. The ledger of a project is a file of the repository.
 * A removal deletes only what is below the folder of the capability itself, which is what an install
 * records, and in a project it reaches that folder without a link.
 */
function removalRefusal(id: string, files: unknown, opts: LifecycleOptions): string | null {
  const { runtimeDir, removeData, scope } = opts;
  const own = path.resolve(capDir(runtimeDir, id));
  const foreign = (Array.isArray(files) ? files : [])
    .filter((f) => typeof f === 'string' && tryWithinRootLexical(path.resolve(runtimeDir, slashed(f)), own) === null);
  if (path.dirname(own) !== path.resolve(capabilitiesRoot(runtimeDir)) || foreign.length > 0) {
    return `the ledger entry names a place outside ${printableArg(own)}: ${printableArg(foreign.join(', ') || id)}. Nothing was removed.`;
  }
  if (!isProjectScope(scope)) return null;
  // The folder of the capability, and each folder on the way to a recorded path below it. The last
  // part of a recorded path may be a link, which the removal unlinks.
  const parents = (Array.isArray(files) ? files : [])
    .filter((f): f is string => typeof f === 'string')
    .map((f) => path.relative(own, path.resolve(runtimeDir, slashed(f))).split(path.sep).slice(0, -1));
  const link = [[], ...parents].map((parts) => linkInStore(runtimeDir, id, ...parts)).find((found) => found !== null)
    ?? (removeData ? linkInData(runtimeDir, id) : null);
  return link === null ? null : linkRefusal(link, 'Nothing was removed.');
}

/**
 * Remove an installed capability: strip exactly its marker-owned shared-config entries, delete
 * exactly the ledger-recorded files, then drop the ledger entry (commit point). Idempotent.
 * CAPABILITY_DATA is preserved unless opts.removeData is set.
 */
function removeCapability(id: string, opts: LifecycleOptions): RemoveResult {
  const { runtimeDir, removeData } = opts;
  // Finding 2 (HIGH): READ-ONLY corruption preflight BEFORE acquireLock. acquireLock creates
  // .gsd/capabilities and a .lock file; doing it before detecting corruption pollutes the scope
  // (and takes a lock) on a ledger we will refuse anyway. A strict read takes no lock and creates
  // no directory, so on a corrupt/IO-error ledger we return blocked with NO lock and NO dir created.
  let recorded: LedgerFile | null;
  try {
    recorded = ledgerMod.readLedgerStrict(runtimeDir);
  } catch (err) {
    return { status: 'blocked', id, blockReasons: [(err as Error).message] };
  }
  // #7875: the refusals that the ledger as read gives come before the lock, so that such a call
  // changes nothing. The entry is checked again under the lock, since it can change. The lock is in
  // the store, so in a project a linked store is refused also without a ledger entry.
  const linkedStore = isProjectScope(opts.scope) ? linkInStore(runtimeDir) : null;
  if (linkedStore !== null) return { status: 'blocked', id, blockReasons: [linkRefusal(linkedStore, 'Nothing was removed.')] };
  if (recorded && Object.prototype.hasOwnProperty.call(recorded.entries, id)) {
    const held = recorded.entries[id];
    const refusal = removalRefusal(id, held.files, opts);
    if (refusal !== null) return { status: 'blocked', id, blockReasons: [refusal] };
    // Under `gsd_run`, a removal that would change a runtime settings file ends here. With `probe`,
    // the function changes nothing.
    stripCapabilitySharedEdits({ runtimeDir, capId: id, sharedEdits: ledgerSharedFiles(held).map((file) => ({ file, marker: id })), probe: true });
    const unwritable = writtenFilesRefusal(runtimeDir, id, ledgerSharedFiles(held), []);
    if (unwritable !== null) return { status: 'blocked', id, blockReasons: [unwritable] };
  }
  const lock = acquireLock(runtimeDir);
  try {
    if (!lock) return { status: 'blocked', id, blockReasons: ['another capability operation is in progress'] };
    // Re-read under the lock to close the race (the ledger could have gone corrupt between the
    // preflight and acquiring the lock). readLedgerStrict: returns null when MISSING (not
    // installed), throws CorruptLedgerError when the file exists but is corrupt — fail-closed.
    let ledger: LedgerFile | null;
    try {
      ledger = ledgerMod.readLedgerStrict(runtimeDir);
    } catch (err) {
      return { status: 'blocked', id, blockReasons: [(err as Error).message] };
    }
    const entry = ledger && Object.prototype.hasOwnProperty.call(ledger.entries, id) ? ledger.entries[id] : null;
    if (!entry) return { status: 'not_installed', id };

    // The ledger can have changed since the preflight: the entry that is acted on is checked.
    const refusal = removalRefusal(id, entry.files, opts);
    if (refusal !== null) return { status: 'blocked', id, blockReasons: [refusal] };

    // #5315: refuse a symlinked shared file before stripping or deleting anything.
    const named = ledgerSharedFiles(entry);
    const symlinkRefusal = sharedFileSymlinkRefusal(runtimeDir, named);
    if (symlinkRefusal) return symlinkBlocked(id, symlinkRefusal);

    // 1. Surgically strip capability-owned shared-config entries (user edits untouched).
    const strippedEdits = stripCapabilitySharedEdits({
      runtimeDir,
      capId: id,
      sharedEdits: named.map((file) => ({ file, marker: id })),
    });

    // 2. Delete exactly the ledger-recorded files (guarded to under runtimeDir).
    const removedFiles: string[] = [];
    for (const f of Array.isArray(entry.files) ? entry.files : []) {
      if (typeof f === 'string' && safeRmUnder(runtimeDir, f)) removedFiles.push(f);
    }

    // 3. CAPABILITY_DATA: preserved unless explicitly requested.
    if (removeData) safeRmUnder(runtimeDir, path.relative(runtimeDir, capDataDir(runtimeDir, id)));

    // 4. Ledger commit point — entry no longer referenced.
    // Finding 3 (HIGH): commit from the ALREADY-read in-memory ledger (the one we strict-read
    // at the top of this function), NOT via removeEntry's non-strict re-read. If the ledger
    // goes corrupt between the strict pre-read and the commit, removeEntry would return false
    // (it re-reads non-strictly → null → returns false) while removeCapability still returns
    // 'removed', leaving a dangling reference in the corrupt file for a capability whose files
    // are already gone. Writing from the in-memory snapshot is atomic and coherent.
    //
    // If the write fails (EPERM, EBUSY, EXDEV, …) after the files are already deleted, we
    // return a typed 'blocked' result with recovery info rather than letting an unhandled
    // throw propagate as a CLI stack trace. The ledger would still reference files that no
    // longer exist — the user can re-run `gsd capability remove <id>` to retry the commit (the
    // next install/update/remove also runs the reconcile sweep automatically). There is no
    // standalone `reconcile` CLI subcommand (UX-4).
    try {
      if (ledger !== null) {
        delete ledger.entries[id];
        ledger.updatedAt = new Date().toISOString();
        ledgerMod.writeLedger(runtimeDir, ledger);
      }
    } catch (err) {
      return {
        status: 'blocked',
        id,
        blockReasons: [
          `Capability files were deleted but the ledger commit failed: ${(err as Error).message}. ` +
          `To recover: run 'gsd capability remove ${id}' again, or manually inspect and restore ` +
          `the ledger file to remove the stale entry for "${id}".`,
        ],
      };
    }

    // #1459: a PROJECT-scope removal fully REVOKES the user consent record so a later repo-dropped
    // bundle of the same id cannot silently re-activate against a stale consent. The ledger removal has
    // already succeeded, so a revoke failure must NOT fail the removal — but it MUST NOT be silently
    // swallowed either (#1459 finding 3, round 6): revokeProjectConsent now THROWS on a consent-lock
    // failure (round 3) rather than doing an unlocked delete, and swallowing that throw would report a
    // clean `removed` while leaving a STALE consent record a byte-identical re-drop + forged ledger could
    // reactivate against (the same stale-redrop class the reconcile path closes). Surface it instead: a
    // stderr warning naming the record AND a flag on the result so the CLI reports a non-clean removal.
    let consentRevokeFailed = false;
    let consentRevokeWarning: string | undefined;
    if (shouldBindConsent(opts)) {
      try {
        // #1459 IC-01/CB-4: revoke under the SAME canonical root the record was written under
        // (consentProjectRoot), so a removal actually clears the record the install bound.
        consentMod.revokeProjectConsent({ gsdHome: opts.consentStoreDir, projectRoot: projectRootMod.consentProjectRoot(runtimeDir), id });
      } catch (err) {
        consentRevokeFailed = true;
        consentRevokeWarning =
          `removed capability "${id}" but could NOT revoke its project consent record: ${(err as Error).message}. ` +
          `The consent record is now STALE — a byte-identical re-drop of this bundle could reactivate against it. ` +
          `Clear it manually: gsd capability trust revoke ${id}`;
        warnConsent(consentRevokeWarning);
      }
    }

    const result: RemoveResult = { status: 'removed', id, strippedEdits, removedFiles, dataPreserved: !removeData };
    if (consentRevokeFailed) {
      result.consentRevokeFailed = true;
      result.consentRevokeWarning = consentRevokeWarning;
    }
    return result;
  } finally {
    releaseLock(lock);
  }
}

// ---------------------------------------------------------------------------
// Reconciliation (crash recovery)
// ---------------------------------------------------------------------------

interface ReconcileReport {
  rolledBack: string[];
  rolledForward: string[];
  orphansRemoved: string[];
  ledger: unknown;
  /** Non-fatal warnings encountered during reconciliation (e.g. a corrupt-present ledger). */
  warnings: string[];
}

/**
 * Backup-dir name shape; the id segment is kebab-case so no traversal is possible. The trailing
 * `-<hex>` nonce (CONC-3) is OPTIONAL so legacy backups written before the nonce was added still
 * match (backward compatible).
 */
const BACKUP_NAME_RE = /^[a-z][a-z0-9-]*\.upgrading-\d+-\d+(-[0-9a-f]+)?$/;

/** A backup name is trustworthy for `id` only if it is well-formed AND names that exact id. */
function backupNameMatchesId(name: unknown, id: string): name is string {
  return typeof name === 'string' && BACKUP_NAME_RE.test(name) && name.startsWith(id + '.upgrading-');
}

/**
 * Recover from a crashed install/upgrade and clean staging orphans. The commit signal is the
 * ledger entry's `_pending` INTENT — never a version comparison (a same-version malicious bundle
 * must not read as committed; Codex R1 H3). Holds the mutation lock so a concurrent in-flight
 * operation's just-written intent is never cleared mid-flight (Codex R2 H2); if the lock is held,
 * reconcile defers to that operation and no-ops.
 *
 *   - `_pending.kind === 'upgrade'` (or reinstall): the op did NOT commit -> ROLL BACK by restoring
 *     the backup over the live (possibly new, uncommitted) dir, re-syncing shared config from the
 *     restored OLD bundle, and clearing the intent. The intent is cleared ONLY if the restore
 *     succeeded (Codex R2 M4) so a failed recovery is retried, never silently committed.
 *   - `_pending.kind === 'install'` (fresh): the install did NOT commit -> remove the half-installed
 *     dir + its shared edits + the ledger entry entirely.
 *   - Leftover `<id>.upgrading-*` backups with NO live intent: the op committed -> drop the backup.
 *
 * The post-recovery state is always fully-old or fully-new — never a half-state.
 */
function reconcileCapabilities(opts: { runtimeDir: string; scope?: 'global' | 'project'; consentStoreDir?: string }): ReconcileReport {
  const { runtimeDir } = opts;
  const report: ReconcileReport = { rolledBack: [], rolledForward: [], orphansRemoved: [], ledger: null, warnings: [] };
  const root = capabilitiesRoot(runtimeDir);

  // #1459 IC-03: when a rollback DELETES a committed/half-committed project-scope ledger entry whose
  // bundle dir is gone, the user consent record bound to that (projectRoot, id) is now stale. Revoke it
  // so a later re-dropped BYTE-IDENTICAL bundle of the same id (whose recomputed content hash would
  // still match the stale record) cannot silently re-activate without a fresh user decision. The
  // content-hash binding already deactivates a DIFFERENT re-drop; revoking on rollback closes the
  // identical-re-drop gap. Best-effort + only when a project consent store is configured.
  const revokeStaleConsent = (id: string): void => {
    if (!opts.consentStoreDir) return;
    if ((opts.scope ?? 'project') !== 'project') return;
    try {
      consentMod.revokeProjectConsent({
        gsdHome: opts.consentStoreDir,
        projectRoot: projectRootMod.consentProjectRoot(runtimeDir),
        id,
      });
    } catch { /* best-effort — a consent-store IO error must never abort crash recovery */ }
  };

  /** The commands that end a held upgrade of `id`, in the scope of this call. */
  const wayOut = (id: string, files: string[]): string => {
    const scope = `--scope ${isProjectScope(opts.scope) ? 'project' : 'global'}`;
    // A file that no launcher writes is left out. The ledger can be from the repository, so a name
    // that a shell reads as more is not quoted.
    const shared = files
      .filter((f) => {
        const file = confinedSharedFile(runtimeDir, f);
        return file !== null && !isGitSharedFile(runtimeDir, f, file);
      })
      .map((f) => ` --shared-file ${/^[\w.][\w./-]*$/.test(f) ? f : '<file>'}`)
      .join('');
    const name = KEBAB_ID_RE.test(id) ? id : '<id>';
    return `Run \`gsd_exec capability install <spec> ${scope}${shared}\`, or remove the capability with ` +
      `\`gsd_exec capability remove ${name} ${scope}\`.`;
  };

  /** A rollback that strips does not start when a shared file of the entry cannot be stripped. */
  const assertStrippable = (id: string, files: string[]): void => {
    const refusal = writtenFilesRefusal(runtimeDir, id, files, []);
    if (refusal !== null) throw new Error(`${refusal} ${wayOut(id, files)}`);
  };

  /**
   * Why recovery must leave an interrupted upgrade as it is, or null. `bundleDir` is the bundle that
   * recovery would leave in place. In a project that bundle and the ledger come from the repository,
   * so its hooks and MCP servers are applied only with the consent of the user. `gsd_run` changes no
   * protected place.
   */
  const upgradeHold = (id: string, bundleDir: string, files: string[]): string | null => {
    const manifest = readManifest(bundleDir) ?? {};
    const declared = [manifest['hooks'], manifest['mcpServers']]
      .some((v) => v !== null && typeof v === 'object' && Object.keys(v).length > 0);
    if (declared && isProjectScope(opts.scope) && !consentedBundle(opts, id, bundleDir)) {
      return `this machine has no consent record for the bundle at ${printableArg(bundleDir)}. ${wayOut(id, files)}`;
    }
    // Before the renames: a link that the writers refuse would stop the recovery after them.
    const linkedFile = sharedFileSymlinkRefusal(runtimeDir, files);
    if (linkedFile !== null) return `${linkedFile.message} ${wayOut(id, files)}`;
    const applied = applyCapabilitySharedEdits({ runtimeDir, capId: id, manifest, sharedFiles: files, dryRun: true, bundleDir }).map((r) => r.file);
    const unwritable = writtenFilesRefusal(runtimeDir, id, files, applied);
    return unwritable === null ? null : `${unwritable} ${wayOut(id, files)}`;
  };

  // Finding 2 (HIGH): READ-ONLY corruption preflight BEFORE acquireLock. acquireLock creates
  // .gsd/capabilities and a .lock file; doing it before detecting corruption pollutes the scope
  // (and takes a lock) on a ledger we will refuse to mutate anyway. A strict read takes no lock and
  // creates no directory, so on a corrupt/IO-error/broken-symlink ledger we WARN and return WITHOUT
  // any filesystem mutation and WITHOUT a lock or directory created. (The in-lock re-read below
  // still fires to close the race if the ledger goes corrupt after this preflight.)
  try {
    ledgerMod.readLedgerStrict(runtimeDir);
  } catch (err) {
    report.warnings.push(
      `Capability ledger file exists but could not be read: ${io.printableMessage((err as Error).message)}`,
    );
    return report; // no lock taken, no directory created, no filesystem mutation (finding 2)
  }

  // Recovery renames and removes entries of the store, so in a project it acts only on a store that
  // is reached without a link.
  const checkLinks = isProjectScope(opts.scope);
  const link = checkLinks ? linkInStore(runtimeDir, '.staging') : null;
  if (link !== null) {
    report.warnings.push(
      `Capability recovery did nothing: ${linkRefusal(link, 'Nothing was swept or rolled back.')}`,
    );
    return report;
  }

  const lock = acquireLock(runtimeDir);
  if (!lock) return report; // another op is in flight and will reconcile itself.
  try {
    // --- Step 1: resolve uncommitted operations flagged by the intent. ---
    let ledger = ledgerMod.readLedger(runtimeDir);
    // Detect corrupt-present or IO-error ledger: readLedger returns null but the file exists.
    // Finding 1 (CRITICAL): when the ledger file is present but unreadable/unparseable (or is a
    // broken symlink), RETURN IMMEDIATELY with the warning — perform NO filesystem mutations (no
    // backup sweep, no staging cleanup, no rmSync/rename). Continuing into step 2 would delete
    // `.upgrading-*` backups that may be the only recovery path for the user.
    //
    // ROOT FIX 4: use lstatSync (not existsSync) — existsSync follows the symlink and returns
    // false for a broken/dangling symlink, making reconcile treat a dangling ledger pointer as
    // "no ledger yet" and proceed to sweep backups. lstatSync checks the directory ENTRY itself,
    // so a broken symlink is detected and treated as an IO problem requiring user intervention.
    if (ledger === null) {
      const ledgerFilePath = path.join(runtimeDir, '.gsd-capabilities.json');
      let ledgerEntryExists = false;
      try {
        fs.lstatSync(ledgerFilePath);
        ledgerEntryExists = true;
      } catch (lstatErr) {
        // ENOENT means genuinely absent — no ledger, no entry, fresh start is fine.
        // Any other error (EACCES, EPERM, …) means an IO problem — also treat as "exists but broken".
        if ((lstatErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          ledgerEntryExists = true; // IO problem accessing the entry — treat as corrupt/broken.
        }
      }
      if (ledgerEntryExists) {
        report.warnings.push(`Capability ledger file exists but could not be parsed: ${ledgerFilePath}`);
        return report; // MUST return here — no mutations when ledger is corrupt/broken (finding 1)
      }
    }
    if (ledger) {
      // DOS-2: accumulate ALL step-1 ledger mutations in this in-memory copy and write ONCE at the
      // end of step 1, instead of a full read+write per pending entry (O(N) reads/writes → O(1)).
      // We already hold the lock and the ledger has passed the corruption preflight, so writing the
      // validated in-memory copy is coherent. `ledgerDirty` gates whether the single write runs.
      const workingLedger = ledger;
      let ledgerDirty = false;
      for (const id of Object.keys(workingLedger.entries)) {
        // W-6: a per-entry mutation can now throw (the strip/restore IO, or a future strict write).
        // One bad entry must NOT abort the whole reconcile — wrap it, warn, and continue.
        try {
          // Reject a tampered ledger key: a non-kebab id (e.g. one containing `../`) must never reach
          // capDir()/safeRmUnder() (Codex R3 M5). Leave it in place for ledger.reconcile to report.
          if (!KEBAB_ID_RE.test(id)) continue;
          const entry = workingLedger.entries[id];
          const pending = entry._pending;
          if (!pending) continue;
          const linked = checkLinks ? linkInStore(runtimeDir, id) : null;
          if (linked !== null) throw new Error(linkRefusal(linked, 'It was not rolled back.')); // the intent stays
          // The intent's list and the recorded files, so a tampered or missing `sharedFiles` still
          // cleans the files that were touched (Codex R2 M5).
          const candidateFiles = ledgerSharedFiles(entry);
          const finalDir = capDir(runtimeDir, id);

          if (pending.kind === 'install') {
            // Uncommitted FRESH install -> remove dir + shared edits + the half-installed entry.
            assertStrippable(id, candidateFiles);
            stripCapabilitySharedEdits({ runtimeDir, capId: id, sharedEdits: candidateFiles.map((file) => ({ file, marker: id })) });
            // Only drop the entry once the dir is actually gone (safeRmUnder returns true when the
            // dir is already absent). If the delete genuinely FAILS (e.g. EPERM), keep `_pending` so
            // the next run retries — never orphan the dir with no recovery signal (code-review H).
            if (!safeRmUnder(runtimeDir, path.relative(runtimeDir, finalDir))) continue;
            delete workingLedger.entries[id]; // DOS-2: in-memory drop; single write at end of step 1.
            ledgerDirty = true;
            revokeStaleConsent(id); // #1459 IC-03: drop the now-stale consent so an identical re-drop stays inactive.
            report.rolledBack.push(id);
            continue;
          }

          // Uncommitted UPGRADE/reinstall. A kind 'upgrade' intent ALWAYS carries a well-formed
          // backupName naming this id; if it does not, the intent is tampered/corrupt — fail CLOSED
          // (leave it pending for manual handling) rather than silently accepting the live dir
          // (Codex R3 M6).
          if (!backupNameMatchesId(pending.backupName, id)) continue;
          const backupDir = path.join(root, pending.backupName);
          const linkedBackup = checkLinks ? linkInStore(runtimeDir, pending.backupName) : null;
          if (linkedBackup !== null) throw new Error(linkRefusal(linkedBackup, 'It was not rolled back.'));
          // Checked before the first rename: an entry that is left keeps its intent for a later call.
          const held = upgradeHold(id, fs.existsSync(backupDir) ? backupDir : finalDir, candidateFiles);
          if (held !== null) throw new Error(held);
          let restored: boolean;
          if (fs.existsSync(backupDir)) {
            try {
              // DUR-6: NEVER rmSync(finalDir) before restoring — a crash between the rm and the
              // rename would leave BOTH the new dir AND the backup gone (the old `rmSync` then
              // `rename` ordering). Instead, move the uncommitted new dir ASIDE (atomic rename), then
              // rename the backup over the now-free finalDir, then drop the aside copy. (`rename`
              // cannot atomically replace a non-empty directory on POSIX, so a single rename-over is
              // not an option.) At every instant at least one intact copy of the old bundle exists:
              //   - crash after step (a): backup still present + `_pending` still references it → retry.
              //   - crash after step (b): old bundle live at finalDir; only the aside copy leaks → swept.
              const discard = `${finalDir}.discard-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
              if (fs.existsSync(finalDir)) retryRenameSync(finalDir, discard); // (a) set the new dir aside
              retryRenameSync(backupDir, finalDir);                            // (b) restore the old bundle
              fsyncDir(root);                                                // make the restore durable
              try { fs.rmSync(discard, { recursive: true, force: true }); } catch { /* swept later */ }
              restored = true;
            } catch {
              restored = false; // restore failed — leave the intent for a later retry.
            }
          } else if (fs.existsSync(finalDir)) {
            // Backup absent with a valid pointer: the swap never started, so the OLD bundle is live.
            restored = true;
          } else {
            // BOTH the backup and the live dir are gone (external deletion of both) — the bundle no
            // longer exists. Self-heal as a clean uninstall (strip + drop the entry) rather than
            // looping on a never-satisfiable restore (code-review M).
            assertStrippable(id, candidateFiles);
            stripCapabilitySharedEdits({ runtimeDir, capId: id, sharedEdits: candidateFiles.map((file) => ({ file, marker: id })) });
            delete workingLedger.entries[id]; // DOS-2: in-memory drop.
            ledgerDirty = true;
            revokeStaleConsent(id); // #1459 IC-03: both backup + live gone → uninstall self-heal also revokes consent.
            report.rolledBack.push(id);
            continue;
          }

          if (!restored) continue; // keep `_pending` so recovery is retried, never silently committed.

          const refreshed = resyncCapabilitySharedEdits({ runtimeDir, capId: id, sharedFiles: candidateFiles });
          const cleared: LedgerEntry = { ...entry, sharedEdits: refreshed };
          delete cleared._pending;
          workingLedger.entries[id] = cleared; // DOS-2: in-memory update; single write at end.
          ledgerDirty = true;
          report.rolledBack.push(id);
        } catch (entryErr) {
          // W-6: surface the failed entry as a warning and keep going with the rest.
          report.warnings.push(
            `Reconcile could not roll back capability "${id}": ${printableArg((entryErr as Error).message)}`,
          );
        }
      }
      // DOS-2: write the accumulated step-1 mutations exactly ONCE.
      if (ledgerDirty) {
        workingLedger.updatedAt = new Date().toISOString();
        try {
          ledgerMod.writeLedger(runtimeDir, workingLedger);
        } catch (writeErr) {
          report.warnings.push(
            `Reconcile could not persist rolled-back ledger state: ${(writeErr as Error).message}`,
          );
        }
      }
      ledger = ledgerMod.readLedger(runtimeDir);
    }

    // --- Step 2: sweep leftover backups (committed ops) + staging orphans. ---
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      try { report.ledger = ledgerMod.reconcile(runtimeDir); } catch { /* best-effort */ }
      return report;
    }

    for (const name of entries) {
      // DUR-6: sweep `.discard-*` dirs left by an interrupted upgrade-rollback (the uncommitted new
      // bundle that was moved aside before the backup was renamed back in). They never carry a live
      // intent, so they are always safe to drop here.
      if (/\.discard-\d+-\d+-[0-9a-f]+$/.test(name)) {
        try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); report.orphansRemoved.push(name); } catch { /* best-effort */ }
        continue;
      }
      // Match both the legacy `<id>.upgrading-<pid>-<ts>` and the nonce'd `<id>.upgrading-<pid>-<ts>-<hex>`.
      const m = /^(.+)\.upgrading-\d+-\d+(?:-[0-9a-f]+)?$/.exec(name);
      if (!m) continue;
      const id = m[1];
      // If a pending intent still references this backup, step 1 left it (failed restore) — keep it.
      const entry = ledger && Object.prototype.hasOwnProperty.call(ledger.entries, id) ? ledger.entries[id] : null;
      if (entry && entry._pending && entry._pending.backupName === name) continue;
      // No live intent => the op committed (apply ran before commit) — drop the stale backup.
      try {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
        report.rolledForward.push(id);
      } catch { /* best-effort */ }
    }

    // Clean staging orphans — but spare recently-created dirs, which may belong to an in-flight
    // resolve that has not yet acquired this lock (resolve stages BEFORE locking; Codex R3 M7).
    const stagingRoot = path.join(root, '.staging');
    try {
      const now = Date.now();
      for (const s of fs.readdirSync(stagingRoot)) {
        const p = path.join(stagingRoot, s);
        try {
          const st = fs.lstatSync(p); // a link is aged and removed as itself
          if (now - st.mtimeMs <= STAGING_ORPHAN_MS) continue; // too fresh — could be live
          fs.rmSync(p, { recursive: true, force: true });
          report.orphansRemoved.push(s);
        } catch { /* best-effort */ }
      }
    } catch { /* no staging dir */ }

    // W-3 / DUR-5: sweep STALE ledger temp orphans (`.gsd-capabilities.json.tmp.<pid>-<nonce>`) from
    // the runtime dir. A double-IO-error (or Windows AV lock) during writeLedger's cleanup-unlink can
    // leave a temp behind; without this sweep they accumulate forever. Spare recently-created ones,
    // which may belong to an in-flight write in another process. Best-effort.
    try {
      const now = Date.now();
      const tmpPrefix = `${ledgerMod.LEDGER_FILE_NAME}.tmp.`;
      for (const f of fs.readdirSync(runtimeDir)) {
        if (!f.startsWith(tmpPrefix)) continue;
        const p = path.join(runtimeDir, f);
        try {
          const st = fs.statSync(p);
          if (now - st.mtimeMs <= LEDGER_TMP_ORPHAN_MS) continue; // too fresh — could be a live write
          fs.rmSync(p, { force: true });
          report.orphansRemoved.push(f);
        } catch { /* best-effort */ }
      }
    } catch { /* runtimeDir unreadable — nothing to sweep */ }

    try { report.ledger = ledgerMod.reconcile(runtimeDir); } catch { /* best-effort */ }
    return report;
  } finally {
    releaseLock(lock);
  }
}

// ---------------------------------------------------------------------------
// outdatedCapabilities (ADR-1244 D6 "Update available?"; #1463)
// ---------------------------------------------------------------------------

/** One row of the `outdated` report: the installed capability vs. its source's latest version. */
interface OutdatedRecord {
  id: string;
  /** Source kind discriminant (git | npm | local | tarball | registry | unknown). */
  sourceKind: string;
  /** Installed version (from the ledger entry). */
  current: string | null;
  /** Latest available version at the source, or null when not resolvable. */
  latest: string | null;
  /**
   * outdated (latest > current) | current (latest <= current) | pinned (recorded source pinned to an
   * immutable/explicit ref or exact version — update will not move it) | manual (tarball) | unknown
   * (peek failed/unsupported).
   */
  status: 'outdated' | 'current' | 'pinned' | 'manual' | 'unknown';
}

/**
 * #1463 (ADR-1244 D6): for every installed overlay in `runtimeDir`'s ledger, peek its recorded source
 * for the latest available version and classify it. This is a LIGHT remote read per entry (the source
 * module's metadata-only peek); it NEVER throws on a single bad entry — that entry is reported with
 * status 'unknown'. Status rules:
 *   - peek 'ok'      → compare latest vs current (compareSemverCore): latest > current ⇒ 'outdated', else 'current'.
 *   - peek 'pinned'  → 'pinned'   (#1463: source pinned to an immutable/explicit git ref or exact npm
 *                      version — `update` re-resolves the SAME ref/version, so it is NEVER outdated; the
 *                      peek's optional `version` is informational only).
 *   - peek 'manual'  → 'manual'   (tarball: not auto-detectable per D6).
 *   - peek 'unsupported'/'unknown' → 'unknown' (registry unimplemented, or the peek failed/timed out).
 *
 * An empty/missing ledger yields an empty array (non-throwing — readLedger returns null on a missing or
 * corrupt-present ledger; the `outdated` report is read-only and degrades to "nothing to report").
 *
 * @param opts.runtimeDir   the scope root holding `.gsd-capabilities.json`.
 * @param opts.execOverrides threaded to the source peek (test seam — mock git ls-remote / npm view).
 */
function outdatedCapabilities(opts: {
  runtimeDir: string;
  execOverrides?: Record<string, unknown>;
}): OutdatedRecord[] {
  const { runtimeDir, execOverrides } = opts;
  const records: OutdatedRecord[] = [];
  const ledger = ledgerMod.readLedger(runtimeDir);
  if (!ledger || !ledger.entries) return records;

  for (const id of Object.keys(ledger.entries)) {
    const entry = ledger.entries[id];
    // Defensive: a hostile/partial ledger entry must never crash the sweep — report it 'unknown'.
    const current = entry && typeof entry.version === 'string' ? entry.version : null;
    const source = entry && typeof entry.source === 'string' ? entry.source : '';

    let sourceKind = 'unknown';
    try {
      sourceKind = sourceMod.parseSpec(source).kind;
    } catch { /* unparseable source — leave kind 'unknown' */ }

    let peek: { status: string; version: string | null };
    try {
      peek = sourceMod.peekLatestVersion(source, execOverrides ? { execOverrides } : undefined);
    } catch (err) {
      // peekLatestVersion is contractually non-throwing, but belt-and-suspenders: a single bad entry
      // must never abort the whole report.
      records.push({ id, sourceKind, current, latest: null, status: 'unknown' });
      void err;
      continue;
    }

    let status: OutdatedRecord['status'];
    let latest: string | null = peek.version;
    if (peek.status === 'pinned') {
      // #1463: the recorded source is pinned (immutable/explicit git ref or exact npm version). `update`
      // re-resolves the SAME ref/version, so it can never be outdated. `latest` carries the peek's
      // informational version when one is known (exact-pinned npm), else null (a pinned git ref is not
      // peeked for a tag).
      status = 'pinned';
    } else if (peek.status === 'manual') {
      status = 'manual';
    } else if (peek.status === 'ok' && peek.version && current) {
      status = semverMod.compareSemverCore(peek.version, current) > 0 ? 'outdated' : 'current';
    } else if (peek.status === 'ok' && peek.version && !current) {
      // We have a latest but no recorded current — cannot compare; treat as unknown (no false 'outdated').
      status = 'unknown';
    } else {
      // unsupported / unknown / ok-but-empty → unknown.
      status = 'unknown';
      latest = peek.version ?? null;
    }
    records.push({ id, sourceKind, current, latest, status });
  }
  return records;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export = {
  installCapability,
  upgradeCapability,
  removeCapability,
  // #7971: the codes of `consentReasons`, and the sentence for each.
  CONSENT_REASON,
  CONSENT_REASON_TEXT,
  // #7971: the codes of a lane's `hostNoteCode`.
  HOST_NOTE_CODE,
  reconcileCapabilities,
  outdatedCapabilities,
  applyCapabilitySharedEdits,
  stripCapabilitySharedEdits,
  SHARED_FILE_SYMLINK_REFUSAL,
  // #1460 CONF-2: exported so the ancestor-symlink confinement is locked in by a regression test.
  confinedSharedFile,
  // #1460 (R) HIGH: exported so the shell-unsafe-script defense-in-depth (returns null for an
  // unsafe-char script even when the file exists in the bundle) is locked in by a regression test.
  confinedBundleScript,
  CAP_MARKER,
  // Exported for cross-process-lock unit tests (CONC-1/CONC-2/finding-1). Not part of the public CLI
  // surface. #1459 finding 4: the lock primitive now lives in the shared capability-lock module; these
  // re-export it (acquireLock here still takes a runtimeDir and computes the `.gsd/capabilities/.lock`
  // path) and the test seams (`_setLockProbes`/`_resetLockProbes`/`getProcessStartTime`) forward to the
  // shared module so the existing #1462 lock tests drive the SAME probe state the primitive reads.
  acquireLock,
  releaseLock,
  getProcessStartTime: lockMod.getProcessStartTime,
  _setLockProbes: lockMod._setLockProbes,
  _resetLockProbes: lockMod._resetLockProbes,
};
