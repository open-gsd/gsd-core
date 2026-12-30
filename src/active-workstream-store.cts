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
import path from 'node:path';
import crypto from 'node:crypto';
import { probeTty, platformWriteSync, platformReadSync, platformEnsureDir } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7975: export= module
import privateTemp = require('./private-temp.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7975: export= module
import ioModule = require('./io.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import {
  isValidActiveWorkstreamName,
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
  projectId: string;
}

function getSessionScopedWorkstreamFile(ctx: ProjectContext, fixedSessionKey?: string | null): SessionScopedWorkstreamFile | null {
  const sessionKey = fixedSessionKey || getWorkstreamSessionKey();
  if (!sessionKey) return null;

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

  return { sessionKey, projectId };
}

/**
 * The pointer folder of one project, below the private `gsd-workstream-sessions`
 * folder. The project folder is held to the same rule. With `create`, a folder
 * that cannot be used throws; without it the answer is null and nothing is made.
 */
function sessionPointerDir(projectId: string, create: boolean): string | null {
  const base = privateTemp.privateTempDir('gsd-workstream-sessions', { create });
  if (base === null) return null;
  const dir = path.join(base, projectId);
  if (privateTemp.usePrivateDir(dir, { create })) return dir;
  if (create) throw new Error(privateTemp.unusableFolderMessage([dir]));
  return null;
}

function notAPointerMessage(filePath: string): string {
  return `GSD cannot use ${filePath}: a session pointer must be a regular file of the current user. ` +
    'Remove what is there.';
}

/** The pointer file of one session, its folder made ready. Throws when the pointer cannot be written. */
function writableSessionPointer({ sessionKey, projectId }: SessionScopedWorkstreamFile): string {
  const filePath = path.join(sessionPointerDir(projectId, true) as string, sessionKey);
  if (privateTemp.ownFileState(filePath) === 'other') throw new Error(notAPointerMessage(filePath));
  return filePath;
}

/**
 * The pointer file to read, or null when the session has no pointer. A pointer
 * that is there and is refused ends the command: it is never taken as absent,
 * so the shared marker does not stand in for it. Makes nothing.
 */
function readableSessionPointer({ sessionKey, projectId }: SessionScopedWorkstreamFile): string | null {
  const dirPath = sessionPointerDir(projectId, false);
  if (dirPath !== null) {
    const filePath = path.join(dirPath, sessionKey);
    const state = privateTemp.ownFileState(filePath);
    if (state === 'own') return filePath;
    if (state === 'other') ioModule.error(notAPointerMessage(filePath));
  }
  const refusal = privateTemp.ownFileRefusal('gsd-workstream-sessions', projectId, sessionKey);
  if (refusal !== null) ioModule.error(refusal);
  return null;
}

/** Why the session pointer cannot be written, or null. With no session key there is no session pointer. */
function sessionPointerProblem(ctx: ProjectContext): string | null {
  requireProjectContext(ctx, 'sessionPointerProblem');
  const scoped = getSessionScopedWorkstreamFile(ctx);
  if (!scoped) return null;
  try {
    writableSessionPointer(scoped);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/** End the command when the session pointer cannot be written: call it before the first write of a command. */
function assertSessionPointerWritable(ctx: ProjectContext): void {
  requireProjectContext(ctx, 'assertSessionPointerWritable');
  const problem = sessionPointerProblem(ctx);
  if (problem !== null) ioModule.error(problem);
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

  const { sessionKey, projectId } = scoped;

  return {
    read(): string | null {
      const filePath = readableSessionPointer(scoped);
      if (filePath === null) return null;
      const raw = platformReadSync(filePath);
      return raw ? raw.trim() || null : null;
    },
    write(name: string): void {
      let filePath = '';
      try {
        filePath = writableSessionPointer(scoped);
      } catch (err) {
        ioModule.error((err as Error).message);
      }
      platformWriteSync(filePath, name + '\n');
    },
    clear(): void {
      // A refused pointer ends the command here, with nothing removed.
      readableSessionPointer(scoped);
      try {
        const dirPath = sessionPointerDir(projectId, false);
        if (dirPath === null) return;
        try { fs.unlinkSync(path.join(dirPath, sessionKey)); } catch {}
        const remaining = fs.readdirSync(dirPath);
        if (remaining.length === 0) {
          fs.rmdirSync(dirPath);
        }
      } catch {}
      // A refused pointer in the other folder is still there: the session is not cleared.
      readableSessionPointer(scoped);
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
 * with its own (even stale/invalid) pointer never falls through, and a
 * session pointer that is there and is refused ends the read with an error
 * (#7975) — that is the isolation guarantee and it must not be weakened by
 * inheritance.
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

export = {
  validateWorkstreamName,
  // #6796: exported so src/session-store.cts derives its runtime-key list from this one
  // (the terminal-identity entries filtered out) instead of keeping a second copy.
  WORKSTREAM_SESSION_ENV_KEYS,
  getWorkstreamSessionKey,
  createSharedPointerAdapter,
  createSessionScopedPointerAdapter,
  createMemoryPointerAdapter,
  pickActiveWorkstreamAdapter,
  pickActiveWorkstreamAdapterChain,
  getActiveWorkstream,
  peekActiveWorkstream,
  diagnoseUnresolvedActiveWorkstream,
  setActiveWorkstream,
  sessionPointerProblem,
  assertSessionPointerWritable,
  clearActiveWorkstream,
  parseCliWorkstream,
  resolveActiveWorkstream,
  applyResolvedWorkstreamEnv,
  _resetControllingTtyCacheForTests,
};
