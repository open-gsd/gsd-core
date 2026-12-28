/**
 * Active Workstream Pointer Store Module
 *
 * Owns active workstream source precedence, session identity, and pointer IO:
 * CLI --ws > GSD_WORKSTREAM env > stored active workstream pointer.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/active-workstream-store.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved
 * byte-for-behaviour from the prior hand-written .cjs; only types are added.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
// #5328: the shared hardened lock primitive serialises the carry's read-modify-write (recordInitWorkstream).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import lockMod = require('./capability-lock.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5328: an `export =` module
import unusableInputMod = require('./unusable-input.cjs');
import { splitLines } from './text-lines.cjs';
import { probeTty, platformWriteSync, platformReadSync, platformEnsureDir, readBoundedRegularFile } from './shell-command-projection.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import {
  isValidActiveWorkstreamName,
  validateActiveWorkstreamName,
  isReservedWorkstreamName,
  reservedWorkstreamNameMessage,
} from './workstream-name-policy.cjs';

const WORKSTREAM_SESSION_ENV_KEYS: ReadonlyArray<string> = [
  'GSD_SESSION_KEY',
  'CODEX_THREAD_ID',
  'CLAUDE_SESSION_ID',
  // #3557 — Claude Code (≥ 2.1.132) exports its session id to Bash-tool
  // subprocesses as CLAUDE_CODE_SESSION_ID. Without it the probe returned
  // null on Claude Code, so every concurrent session in a working tree
  // shared the single .planning/active-workstream pointer and cross-
  // workstream STATE.md writes landed silently in the wrong file. Inserted
  // beside the other runtime keys without reordering any existing entry;
  // ahead of CLAUDE_CODE_SSE_PORT so the canonical id wins when both are
  // present (runtime identity outranks terminal identity in this list).
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SSE_PORT',
  'OPENCODE_SESSION_ID',
  'GEMINI_SESSION_ID',
  'CURSOR_SESSION_ID',
  'WINDSURF_SESSION_ID',
  'TERM_SESSION_ID',
  'WT_SESSION',
  'TMUX_PANE',
  'ZELLIJ_SESSION_NAME',
];

let cachedControllingTtyToken: string | null = null;
let didProbeControllingTtyToken = false;

function planningRoot(ctx: ProjectContext): string {
  return path.join(ctx.projectRoot, '.planning');
}

function validateWorkstreamName(name: string | null | undefined): boolean {
  return isValidActiveWorkstreamName(name);
}

function sanitizeWorkstreamSessionToken(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const raw = typeof value === 'string' ? value : `${value as number | boolean}`;
  const token = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return token ? token.slice(0, 160) : null;
}

/** Test-only seam: clear the memoized controlling-TTY probe cache (#1191). */
function _resetControllingTtyCacheForTests(): void {
  cachedControllingTtyToken = null;
  didProbeControllingTtyToken = false;
}

function probeControllingTtyToken(): string | null {
  if (didProbeControllingTtyToken) return cachedControllingTtyToken;
  didProbeControllingTtyToken = true;

  if (!(process.stdin && process.stdin.isTTY)) {
    return cachedControllingTtyToken;
  }

  const ttyPath = probeTty();
  if (ttyPath) {
    const token = sanitizeWorkstreamSessionToken(ttyPath.replace(/^\/dev\//, ''));
    if (token) cachedControllingTtyToken = `tty-${token}`;
  }

  return cachedControllingTtyToken;
}

function getControllingTtyToken(): string | null {
  for (const envKey of ['TTY', 'SSH_TTY']) {
    const token = sanitizeWorkstreamSessionToken(process.env[envKey]);
    if (token) return `tty-${token.replace(/^dev_/, '')}`;
  }

  return probeControllingTtyToken();
}

function getWorkstreamSessionKey(): string | null {
  // #3883 (ADR-3473 §8.3): DECLARED DIFFERENT from generateSlugInternal
  // (core-utils.cts), the canonical slug formula — deliberately, not a
  // consolidation gap. The text slugified here is never caller-supplied: it
  // is always one of the fixed ASCII WORKSTREAM_SESSION_ENV_KEYS identifier
  // names above (e.g. "GSD_SESSION_KEY"), which already agree with the
  // canonical's output byte-for-byte on this restricted input domain (no
  // unicode, no length anywhere near the 60-char truncation boundary) — so
  // delegating would add a require() edge for zero behavioral change.
  for (const envKey of WORKSTREAM_SESSION_ENV_KEYS) {
    const raw = process.env[envKey];
    const token = sanitizeWorkstreamSessionToken(raw);
    if (token) return `${envKey.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${token}`;
  }

  return getControllingTtyToken();
}

interface SessionScopedWorkstreamFile {
  sessionKey: string;
  dirPath: string;
  filePath: string;
}

/** The tmpdir directory of this project's session-scoped files (pointers and carries). */
function sessionScopedDir(ctx: ProjectContext): string {
  let planningAbs: string;
  try {
    planningAbs = fs.realpathSync.native(planningRoot(ctx));
  } catch {
    planningAbs = path.resolve(planningRoot(ctx));
  }
  const projectId = crypto
    .createHash('sha1')
    .update(planningAbs)
    .digest('hex')
    .slice(0, 16);

  return path.join(os.tmpdir(), 'gsd-workstream-sessions', projectId);
}

function getSessionScopedWorkstreamFile(ctx: ProjectContext, fixedSessionKey?: string | null): SessionScopedWorkstreamFile | null {
  const sessionKey = fixedSessionKey || getWorkstreamSessionKey();
  if (!sessionKey) return null;
  const dirPath = sessionScopedDir(ctx);
  return {
    sessionKey,
    dirPath,
    filePath: path.join(dirPath, sessionKey),
  };
}

interface WorkstreamPointerAdapter {
  read(): string | null;
  write(name: string): void;
  clear(): void;
}

function createSharedPointerAdapter(ctx: ProjectContext): WorkstreamPointerAdapter {
  requireProjectContext(ctx, 'createSharedPointerAdapter');
  const filePath = path.join(planningRoot(ctx), 'active-workstream');
  return {
    read(): string | null {
      const raw = platformReadSync(filePath);
      return raw ? raw.trim() || null : null;
    },
    write(name: string): void {
      platformWriteSync(filePath, name + '\n');
    },
    clear(): void {
      try { fs.unlinkSync(filePath); } catch {}
    },
  };
}

function createSessionScopedPointerAdapter(ctx: ProjectContext, fixedSessionKey?: string | null): WorkstreamPointerAdapter | null {
  requireProjectContext(ctx, 'createSessionScopedPointerAdapter');
  const scoped = getSessionScopedWorkstreamFile(ctx, fixedSessionKey);
  if (!scoped) return null;

  return {
    read(): string | null {
      const raw = platformReadSync(scoped.filePath);
      return raw ? raw.trim() || null : null;
    },
    write(name: string): void {
      platformEnsureDir(scoped.dirPath);
      platformWriteSync(scoped.filePath, name + '\n');
    },
    clear(): void {
      try { fs.unlinkSync(scoped.filePath); } catch {}
      try {
        const remaining = fs.readdirSync(scoped.dirPath);
        if (remaining.length === 0) {
          fs.rmdirSync(scoped.dirPath);
        }
      } catch {}
    },
  };
}

function createMemoryPointerAdapter(initialName: string | null = null): WorkstreamPointerAdapter {
  let value: string | null = initialName;
  return {
    read(): string | null {
      return value;
    },
    write(name: string): void {
      value = name;
    },
    clear(): void {
      value = null;
    },
  };
}

interface ActiveWorkstreamAdapters {
  session?: WorkstreamPointerAdapter;
  shared?: WorkstreamPointerAdapter;
}

interface ActiveWorkstreamOpts {
  activeWorkstreamAdapter?: WorkstreamPointerAdapter;
  activeWorkstreamAdapters?: ActiveWorkstreamAdapters;
  getStored?: (ctx: ProjectContext) => string | null;
}

function pickActiveWorkstreamAdapter(ctx: ProjectContext, opts: ActiveWorkstreamOpts = {}): WorkstreamPointerAdapter | null {
  requireProjectContext(ctx, 'pickActiveWorkstreamAdapter');
  if (opts.activeWorkstreamAdapter) {
    return opts.activeWorkstreamAdapter;
  }

  const sessionKey = getWorkstreamSessionKey();
  if (sessionKey) {
    if (opts.activeWorkstreamAdapters && opts.activeWorkstreamAdapters.session) {
      return opts.activeWorkstreamAdapters.session;
    }
    return createSessionScopedPointerAdapter(ctx, sessionKey);
  }

  if (opts.activeWorkstreamAdapters && opts.activeWorkstreamAdapters.shared) {
    return opts.activeWorkstreamAdapters.shared;
  }
  return createSharedPointerAdapter(ctx);
}

/**
 * Read-resolution chain for getActiveWorkstream/peekActiveWorkstream (#3579).
 *
 * pickActiveWorkstreamAdapter (above) picks exactly one adapter and remains
 * the seam for WRITE paths (set/clear), where "which pointer do I mutate" has
 * only one right answer: the session pointer when a session key exists,
 * otherwise the shared marker. Reads are different — a session that has
 * never called `workstream use` has no opinion of its own, so it should
 * inherit the repo-wide `.planning/active-workstream` marker rather than
 * resolve to nothing. This returns an ORDERED chain: [owned, ...fallbacks].
 * `chain[0]` ("owned") is exactly what pickActiveWorkstreamAdapter would have
 * returned — resolveFromChain() self-heals only chain[0], never a fallback,
 * so one session's read can never delete another scope's marker. Fallbacks
 * are consulted ONLY when chain[0].read() comes back absent/empty; a session
 * with its own (even stale/invalid) pointer never falls through — that is
 * the isolation guarantee and it must not be weakened by inheritance.
 */
function pickActiveWorkstreamAdapterChain(ctx: ProjectContext, opts: ActiveWorkstreamOpts = {}): WorkstreamPointerAdapter[] {
  requireProjectContext(ctx, 'pickActiveWorkstreamAdapterChain');
  if (opts.activeWorkstreamAdapter) {
    return [opts.activeWorkstreamAdapter];
  }

  // #3579 item 3: when a caller supplies `opts.activeWorkstreamAdapters` at
  // all, honor ONLY what it provides. The prior `|| createXPointerAdapter(...)`
  // fallback synthesized a REAL filesystem adapter for whichever half a test
  // double omitted — so a test injecting only `{ session }` silently touched
  // the real shared marker file, and one injecting only `{ shared }` silently
  // touched the real session-scoped tmp file. A missing half now gets a
  // no-op in-memory adapter (always reads null) instead — this preserves the
  // chain[0]-is-owned / rest-are-fallback shape resolveFromChain relies on
  // without ever reaching disk. A caller that wants a real adapter for one
  // half can still construct and pass it explicitly.
  const injected = opts.activeWorkstreamAdapters;
  const sessionKey = getWorkstreamSessionKey();

  if (!sessionKey) {
    const shared = injected
      ? (injected.shared ?? createMemoryPointerAdapter(null))
      : createSharedPointerAdapter(ctx);
    return [shared];
  }

  const session = injected
    ? (injected.session ?? createMemoryPointerAdapter(null))
    : createSessionScopedPointerAdapter(ctx, sessionKey);
  const shared = injected
    ? (injected.shared ?? createMemoryPointerAdapter(null))
    : createSharedPointerAdapter(ctx);

  return session ? [session, shared] : [shared];
}

/**
 * Shared "does this stored name resolve" predicate — format-valid AND its
 * workstream directory exists. Factored out so resolveFromChain's owned/
 * fallback arms (and diagnoseUnresolvedActiveWorkstream, #3579 item 1) share
 * one definition of "resolvable" instead of re-deriving the same two checks.
 */
function resolvesToExistingWorkstream(ctx: ProjectContext, name: string | null): name is string {
  if (!name || !validateWorkstreamName(name)) return false;
  return fs.existsSync(path.join(planningRoot(ctx), 'workstreams', name));
}

/**
 * Resolves a stored workstream name by walking an adapter chain.
 *
 * chain[0] is "owned" by this resolution: an absent/empty read falls through
 * to the next adapter, but a present-and-bad read (invalid name, or a name
 * whose workstream dir no longer exists) is resolved right there — self-
 * healed via adapter.clear() when `selfHeal` is true, and never consulted
 * further. Anything after chain[0] is a read-only fallback (the inherited
 * marker): a bad value there resolves to null WITHOUT ever calling clear(),
 * so a pointer-less session's read can never delete the shared marker that
 * other sessions/scopes still depend on.
 */
function resolveFromChain(ctx: ProjectContext, chain: WorkstreamPointerAdapter[], selfHeal: boolean): string | null {
  if (chain.length === 0) return null;
  const [owned, ...fallbacks] = chain;

  const ownedName = owned.read();
  if (ownedName) {
    if (!resolvesToExistingWorkstream(ctx, ownedName)) {
      if (selfHeal) owned.clear();
      return null;
    }
    return ownedName;
  }

  for (const adapter of fallbacks) {
    const name = adapter.read();
    if (resolvesToExistingWorkstream(ctx, name)) return name;
  }

  return null;
}

/**
 * Diagnostic sibling of resolveFromChain (#3579 item 1). getActiveWorkstream/
 * peekActiveWorkstream collapse EVERY unresolvable case to `null`, which is
 * exactly right for routing — but a fail-safe guard reporting "no active
 * workstream is set" to an operator needs to distinguish two very different
 * situations that both produce that same `null`:
 *
 *   (a) no marker/pointer exists anywhere in the chain at all, vs.
 *   (b) a marker/pointer EXISTS (names a value) but that value didn't
 *       resolve — either the name fails validateWorkstreamName, or it's a
 *       well-formed name whose `workstreams/<name>` directory is missing.
 *
 * Walks the same chain resolveFromChain uses and, for the first adapter that
 * held a non-empty raw value, reports why it didn't resolve. Read-only: never
 * calls adapter.clear() (mirrors peekActiveWorkstream, not getActiveWorkstream
 * — a diagnostic read must not have side effects). Reuses
 * resolvesToExistingWorkstream so this can never disagree with the actual
 * resolution predicate above.
 */
function diagnoseUnresolvedActiveWorkstream(
  ctx: ProjectContext,
  opts: ActiveWorkstreamOpts = {},
): { present: boolean; value: string | null; reason: 'invalid_name' | 'missing_workstream_dir' | null } {
  requireProjectContext(ctx, 'diagnoseUnresolvedActiveWorkstream');
  const chain = pickActiveWorkstreamAdapterChain(ctx, opts);
  for (const adapter of chain) {
    const raw = adapter.read();
    if (!raw) continue;
    if (resolvesToExistingWorkstream(ctx, raw)) continue;
    return {
      present: true,
      value: raw,
      reason: validateWorkstreamName(raw) ? 'missing_workstream_dir' : 'invalid_name',
    };
  }
  return { present: false, value: null, reason: null };
}

function getActiveWorkstream(ctx: ProjectContext, opts: ActiveWorkstreamOpts = {}): string | null {
  requireProjectContext(ctx, 'getActiveWorkstream');
  const chain = pickActiveWorkstreamAdapterChain(ctx, opts);
  return resolveFromChain(ctx, chain, true);
}

/**
 * Read-only sibling of getActiveWorkstream (#2850): identical resolution —
 * adapter -> stored name -> validate format -> workstream dir exists — but
 * NEVER calls adapter.clear(). getActiveWorkstream's self-heal (deleting a
 * stale/invalid pointer) is correct for a command that is actively acting on
 * the active workstream; it is wrong for a read-only consumer invoked on
 * every render (e.g. the statusline hook), which must never mutate
 * persistent, possibly cross-session state as a side effect of drawing a
 * screen. A stale or invalid pointer simply resolves to null here — the
 * caller decides what "unresolvable" means for its own render, and the
 * pointer file is left exactly as it was for whatever created it to fix.
 */
function peekActiveWorkstream(ctx: ProjectContext, opts: ActiveWorkstreamOpts = {}): string | null {
  requireProjectContext(ctx, 'peekActiveWorkstream');
  const chain = pickActiveWorkstreamAdapterChain(ctx, opts);
  return resolveFromChain(ctx, chain, false);
}

function setActiveWorkstream(ctx: ProjectContext, name: string | null | undefined, opts: ActiveWorkstreamOpts = {}): void {
  requireProjectContext(ctx, 'setActiveWorkstream');
  const adapter = pickActiveWorkstreamAdapter(ctx, opts);
  if (!adapter) return;

  if (!name) {
    adapter.clear();
    return;
  }
  if (!validateWorkstreamName(name)) {
    throw new Error('Invalid workstream name: must be alphanumeric, hyphens, underscores, or dots');
  }

  const wsDir = path.join(planningRoot(ctx), 'workstreams', name);
  platformEnsureDir(wsDir);
  adapter.write(name);
}

function clearActiveWorkstream(ctx: ProjectContext, opts: ActiveWorkstreamOpts = {}): void {
  requireProjectContext(ctx, 'clearActiveWorkstream');
  const adapter = pickActiveWorkstreamAdapter(ctx, opts);
  if (!adapter) return;
  adapter.clear();
}

interface ParsedCliWorkstream {
  value: string | null;
  source: string | null;
  args: string[];
}

function parseCliWorkstream(args: string[]): ParsedCliWorkstream {
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the global --ws, which main() takes before dispatch
  const wsEqArg = args.find((arg) => arg.startsWith('--ws='));
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the global --ws, which main() takes before dispatch
  const wsIdx = args.indexOf('--ws');

  if (wsEqArg) {
    const value = wsEqArg.slice('--ws='.length).trim();
    if (!value) throw new Error('Missing value for --ws');
    return {
      value,
      source: 'cli',
      args: args.filter((arg) => arg !== wsEqArg),
    };
  }

  if (wsIdx !== -1) {
    const value = args[wsIdx + 1];
    if (!value || value.startsWith('--')) throw new Error('Missing value for --ws');
    return {
      value,
      source: 'cli',
      args: args.filter((_: string, idx: number) => idx !== wsIdx && idx !== wsIdx + 1),
    };
  }

  return {
    value: null,
    source: null,
    args: args.slice(),
  };
}

interface ResolvedWorkstream {
  ws: string | null;
  source: string;
  args: string[];
}

function workstreamDirectoryExists(ctx: ProjectContext, name: string): boolean {
  try {
    return fs.readdirSync(path.join(planningRoot(ctx), 'workstreams')).includes(name);
  } catch {
    return false;
  }
}

function resolveActiveWorkstream(
  ctx: ProjectContext,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: ActiveWorkstreamOpts = {}
): ResolvedWorkstream {
  requireProjectContext(ctx, 'resolveActiveWorkstream');
  const parsed = parseCliWorkstream(args);
  const getStored = deps.getStored || ((resolved: ProjectContext) => getActiveWorkstream(resolved, deps));

  let ws: string | null = null;
  let source = 'none';

  if (parsed.value) {
    ws = parsed.value;
    source = parsed.source ?? 'cli';
  } else if (env && typeof env['GSD_WORKSTREAM'] === 'string' && env['GSD_WORKSTREAM'].trim()) {
    ws = env['GSD_WORKSTREAM'].trim();
    source = 'env';
  } else {
    ws = getStored(ctx) || null;
    source = ws ? 'store' : 'none';
  }

  if (ws && !validateWorkstreamName(ws)) {
    throw new Error('Invalid workstream name: must be alphanumeric, hyphens, underscores, or dots');
  }

  // #4772: a reserved name (`none`) is rejected from every source (--ws, env,
  // pointer) unless a directory of that name already exists (grandfathered).
  // Grandfathering compares the directory listing exactly, so a case-insensitive
  // filesystem (macOS, Windows) cannot let `NONE` through on the strength of `none`.
  if (ws && isReservedWorkstreamName(ws) && !workstreamDirectoryExists(ctx, ws)) {
    throw new Error(reservedWorkstreamNameMessage(ws, source));
  }

  return {
    ws,
    source,
    args: parsed.args,
  };
}

function applyResolvedWorkstreamEnv(
  resolution: ResolvedWorkstream | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!resolution || !resolution.ws) return;
  env['GSD_WORKSTREAM'] = resolution.ws;
}

// #5328: the workstreams an `init --ws` of `session` used, kept session-scoped beside the pointer files as lines of
// "<name> <written at, ms>" (names, never models) so the Agent model guard compares against what `init` reported.
// A carry with no readable entry, a future-dated one or one older than INIT_WORKSTREAM_MAX_AGE_MS cannot establish the workstream (the guard allows);
// `init` prunes a file with no readable entry newer than INIT_WORKSTREAM_PRUNE_AGE_MS. No session id: nothing is kept.
/** Key prefix of an `init --ws` carry file: the writer and the sweep share it. */
const INIT_WORKSTREAM_KEY_PREFIX = 'init-ws-';

function initWorkstreamKey(session: string | undefined): string | null {
  const token = sanitizeWorkstreamSessionToken(session);
  return token ? `${INIT_WORKSTREAM_KEY_PREFIX}${token}` : null;
}

/** How long an `init --ws` entry counts: longer than one execute-phase run, yet it expires within a day; every `init --ws` of the same name restarts it. */
const INIT_WORKSTREAM_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * How long a carry file stays after its newest entry (a future-dated one included, so a
 * clock step back drops nothing). Until then an expired entry reads as "the workstream
 * cannot be established" (the guard allows), not as "no carry".
 */
const INIT_WORKSTREAM_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** A carry keeps the newest INIT_WORKSTREAM_MAX_ENTRIES entries. */
const INIT_WORKSTREAM_MAX_ENTRIES = 8;

/** The most carry files one sweep reads: an `init` costs a bounded read however many sessions of this project left a file; the rest wait for a later sweep. */
const INIT_WORKSTREAM_SWEEP_MAX = 64;

/** The longest name a carry records: a workstream directory name (255 bytes; the charset is ASCII). */
const INIT_WORKSTREAM_NAME_MAX_BYTES = 255;

/**
 * The read cap, above which a file is not a carry: every entry at its longest (name, space,
 * the longest text of a Number, 25 bytes as in `-0.0000012345678901234567`, newline). The
 * writer keeps at most INIT_WORKSTREAM_MAX_ENTRIES entries, each with a name that passes the
 * name rule within INIT_WORKSTREAM_NAME_MAX_BYTES, so a file it writes stays within this cap.
 */
const INIT_WORKSTREAM_MAX_BYTES = INIT_WORKSTREAM_MAX_ENTRIES * (INIT_WORKSTREAM_NAME_MAX_BYTES + 1 + 25 + 1);

interface InitWorkstreamEntry { name: string; at: number }

function parseInitWorkstream(lines: string[]): InitWorkstreamEntry[] {
  return lines.flatMap((line) => {
    const [name, at, ...rest] = line.trim().split(' ');
    return name && Number.isFinite(Number(at)) && rest.length === 0 ? [{ name, at: Number(at) }] : [];
  });
}

function withinAge(at: number, now: number, limit: number): boolean {
  return now - at >= 0 && now - at < limit;
}

/** Retention has no lower bound, unlike withinAge: the peek reads a future-dated entry as lapsed, and the file must stay for it to do so. */
function retained(at: number, now: number): boolean {
  return now - at < INIT_WORKSTREAM_PRUNE_AGE_MS;
}

/**
 * The carry's readable entries, or null when nothing is at `file`. A link, a non-regular or unreadable file and one longer
 * than INIT_WORKSTREAM_MAX_BYTES bytes read as no entry: the bounded read (O_NONBLOCK, `fstat` on the opened descriptor,
 * refusal on the size before any byte is read) is readBoundedRegularFile's, so a FIFO, a device or an oversized file
 * planted at the path never blocks, streams or is loaded. A file with no readable entry, or with a line that is none,
 * also reports through warnUnusableInput.
 */
function readCarry(file: string): InitWorkstreamEntry[] | null {
  let entries: InitWorkstreamEntry[] = [];
  let lines: string[] = [];
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    // The type check refuses a link where O_NOFOLLOW is absent (Windows).
    const text = stat.isFile() ? readBoundedRegularFile(file, 'utf-8', INIT_WORKSTREAM_MAX_BYTES, true) : undefined;
    lines = splitLines(text ?? '').filter((line) => line.trim() !== '');
    entries = parseInitWorkstream(lines);
  } catch { /* reported below */ }
  if (entries.length === 0 || entries.length < lines.length) {
    unusableInputMod.warnUnusableInput({ reason: unusableInputMod.UNUSABLE_REASON.WORKSTREAM_CARRY_UNUSABLE, source: file });
  }
  return entries;
}

/**
 * Removes this project's carry files with no readable entry newer than
 * INIT_WORKSTREAM_PRUNE_AGE_MS, an empty, unreadable or oversized one included (best effort,
 * one entry at a time). `init` calls it where the guard applies, so a session that never
 * runs `init --ws` again still sweeps.
 */
function pruneInitWorkstreams(ctx: ProjectContext, now: number): void {
  requireProjectContext(ctx, 'pruneInitWorkstreams');
  try {
    const dirPath = sessionScopedDir(ctx);
    // a writer's temp (openExclusiveTempSync) is no carry
    const names = fs.readdirSync(dirPath).filter((f) => f.startsWith(INIT_WORKSTREAM_KEY_PREFIX) && !f.includes('.tmp.')).sort();
    // `now` sets the start, so a capped sweep does not always read the same files
    const start = names.length > INIT_WORKSTREAM_SWEEP_MAX ? Math.abs(Math.trunc(now)) % names.length : 0;
    for (const f of [...names.slice(start), ...names.slice(0, start)].slice(0, INIT_WORKSTREAM_SWEEP_MAX)) {
      const file = path.join(dirPath, f);
      if (!readCarry(file)?.some((e) => retained(e.at, now))) {
        // the writer's lock, and a re-read under it: a record that just landed is not swept (a busy lock skips the file)
        const lock = lockMod.acquireLock(path.join(dirPath, `.lock-${f}`));
        if (!lock) continue;
        try {
          if (!readCarry(file)?.some((e) => retained(e.at, now))) fs.rmSync(file, { force: true });
        } catch { /* an entry that cannot be removed does not stop the sweep */ } finally {
          lockMod.releaseLock(lock);
        }
      }
    }
  } catch { /* pruning is cleanup only */ }
}

/**
 * Records `name` for `session` at `now` beside the session's other entries (those older than
 * INIT_WORKSTREAM_PRUNE_AGE_MS go; an expired one stays, so a lapse remains visible); sweeps
 * this project's old carries first; false when nothing was recorded (no session id, an
 * invalid name, one longer than INIT_WORKSTREAM_NAME_MAX_BYTES, or a carry lock that cannot
 * be taken).
 */
function recordInitWorkstream(ctx: ProjectContext, session: string | undefined, name: string, now: number): boolean {
  requireProjectContext(ctx, 'recordInitWorkstream');
  pruneInitWorkstreams(ctx, now); // before any early return: an init without a session id still sweeps
  const key = initWorkstreamKey(session);
  const scoped = key ? getSessionScopedWorkstreamFile(ctx, key) : null;
  const adapter = key ? createSessionScopedPointerAdapter(ctx, key) : null;
  const { value } = validateActiveWorkstreamName(name);
  const recordable = (n: string | null): n is string => n !== null && validateWorkstreamName(n) && n.length <= INIT_WORKSTREAM_NAME_MAX_BYTES;
  if (!scoped || !adapter || !recordable(value)) return false;
  // Two `init --ws` of one session (parallel calls) would each read the old carry, and the
  // second write would drop the first's entry. The lock file's name does not start with the
  // key prefix, so the sweep never reads it as a carry.
  const lock = lockMod.acquireLock(path.join(scoped.dirPath, `.lock-${key}`), { waitForFresh: true });
  if (!lock) return false;
  try {
    const kept = (readCarry(scoped.filePath) ?? []).filter((e) => e.name !== value && recordable(e.name) && retained(e.at, now));
    kept.push({ name: value, at: now });
    adapter.write(kept.slice(-INIT_WORKSTREAM_MAX_ENTRIES).map((e) => `${e.name} ${e.at}`).join('\n'));
    return true;
  } finally {
    lockMod.releaseLock(lock);
  }
}

/**
 * The workstream names `session` recorded, oldest first; null when nothing is at the carry
 * path; [] when something is and cannot be trusted: a link, a non-regular, unreadable or
 * oversized file, no parseable entry, a future-dated entry, or any entry older than
 * INIT_WORKSTREAM_MAX_AGE_MS (the run it stands for may still dispatch, so the workstream
 * cannot be established).
 */
function peekInitWorkstream(ctx: ProjectContext, session: string | undefined, now: number): string[] | null {
  requireProjectContext(ctx, 'peekInitWorkstream');
  const key = initWorkstreamKey(session);
  const scoped = key ? getSessionScopedWorkstreamFile(ctx, key) : null;
  const entries = scoped ? readCarry(scoped.filePath) : null;
  if (entries === null) return null;
  return entries.length > 0 && entries.every((e) => withinAge(e.at, now, INIT_WORKSTREAM_MAX_AGE_MS)) ? entries.map((e) => e.name) : [];
}

export = {
  validateWorkstreamName,
  // #6796: exported so src/session-store.cts derives its runtime-key list from this one
  // (the terminal-identity entries filtered out) instead of keeping a second copy.
  WORKSTREAM_SESSION_ENV_KEYS,
  getWorkstreamSessionKey,
  recordInitWorkstream,
  peekInitWorkstream,
  pruneInitWorkstreams,
  INIT_WORKSTREAM_KEY_PREFIX,
  initWorkstreamKey,
  INIT_WORKSTREAM_MAX_AGE_MS,
  INIT_WORKSTREAM_PRUNE_AGE_MS,
  INIT_WORKSTREAM_MAX_ENTRIES,
  INIT_WORKSTREAM_SWEEP_MAX,
  INIT_WORKSTREAM_NAME_MAX_BYTES,
  INIT_WORKSTREAM_MAX_BYTES,
  getSessionScopedWorkstreamFile,
  createSharedPointerAdapter,
  createSessionScopedPointerAdapter,
  createMemoryPointerAdapter,
  pickActiveWorkstreamAdapter,
  pickActiveWorkstreamAdapterChain,
  getActiveWorkstream,
  peekActiveWorkstream,
  diagnoseUnresolvedActiveWorkstream,
  setActiveWorkstream,
  clearActiveWorkstream,
  parseCliWorkstream,
  resolveActiveWorkstream,
  applyResolvedWorkstreamEnv,
  _resetControllingTtyCacheForTests,
};
