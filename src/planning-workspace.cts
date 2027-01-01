/**
 * Planning Workspace — .planning path resolution + active workstream routing.
 *
 * This module owns the planning workspace seam:
 * - planningDir/planningRoot/planningPaths
 * - planning lock semantics
 *
 * Active workstream pointer policy/session identity lives in
 * active-workstream-store.cjs and is consumed here via thin adapters.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/planning-workspace.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour from
 * the prior hand-written .cjs; only types are added.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { platformEnsureDir, retryRenameSync } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configFileReadMod = require('./config-file-read.cjs');
const { readConfigFileBounded, printablePath } = configFileReadMod;
import { sanitizeLabel } from './security.cjs';
import { realClock } from './clock.cjs';
import type { Clock } from './clock.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
const { SCOPE } = planningScopeMod;
type Scope = planningScopeMod.Scope;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import activeWorkstreamStore = require('./active-workstream-store.cjs');
import { requireProjectContext } from './project-context.cjs';
import type { ProjectContext } from './project-context.cjs';
const {
  createSharedPointerAdapter,
  createSessionScopedPointerAdapter,
  createMemoryPointerAdapter,
  getActiveWorkstream: getStoredActiveWorkstream,
  peekActiveWorkstream: peekStoredActiveWorkstream,
  setActiveWorkstream: setStoredActiveWorkstream,
  clearActiveWorkstream: clearStoredActiveWorkstream,
  diagnoseUnresolvedActiveWorkstream: diagnoseUnresolvedStoredActiveWorkstream,
  sessionPointerProblem,
  assertSessionPointerWritable,
} = activeWorkstreamStore;

// Track .planning/.lock files held by this process, each with the body it wrote, so they can be removed on exit.
const _heldPlanningLocks = new Map<string, string>();
process.on('exit', () => {
  for (const [lockPath, body] of _heldPlanningLocks) _releaseLockFile(lockPath, body);
});

/** Remove the lock at `lockPath` only while it holds `body`: a lock that replaced this one is another process's. */
function _releaseLockFile(lockPath: string, body: string): void {
  try {
    if (readConfigFileBounded(lockPath) === body) fs.unlinkSync(lockPath);
  } catch { /* already released */ }
}

// ---------------------------------------------------------------------------
// Lock liveness probe (test seam) — audit M1
//
// mtime is a leaky proxy for "the holder is alive". The prior withPlanningLock
// timeout fallback unconditionally unlinked WHATEVER lock existed — even a fresh,
// live holder's — and re-acquired it, force-stealing a live writer's critical
// section. We backport capability-lock.cts's pid-liveness gate: a dead holder is
// stolen promptly inside the polite loop; a live holder is waited on. The
// indirection lets unit tests inject a deterministic isPidAlive without real pids.
// ---------------------------------------------------------------------------

/** Is `pid` a live process? process.kill(pid, 0) succeeds for a live (signalable) process. */
function _realIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true; // signalable → alive
  } catch (err) {
    // EPERM = process exists but we cannot signal it (still ALIVE). ESRCH = gone.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const _planningLockProbes: { isPidAlive: (pid: number) => boolean } = { isPidAlive: _realIsPidAlive };

function _planningLockIsPidAlive(pid: number): boolean {
  return _planningLockProbes.isPidAlive(pid);
}

// Test seam (PR #1532 review): beforeSteal fires AFTER the steal decision but BEFORE
// the identity re-confirm + atomic rename-steal, so a test can recreate a fresh lock
// in the decision→steal gap and prove the identity re-confirm aborts a double-steal.
// Defaults to a no-op; real callers are byte-for-behaviour unchanged.
// `beforeRename` (#7517) fires after that re-confirm, in the gap the rename itself cannot close.
interface PlanningLockTestHooks {
  beforeSteal?: (ctx: { lockPath: string }) => void;
  beforeRename?: (ctx: { lockPath: string }) => void;
}
const _planningLockTestHooks: PlanningLockTestHooks = {};

// Monotonic sequence for unique stale-steal rename targets (no crypto dependency).
let _planningStealSeq = 0;

/**
 * The pid a `.lock` body records, or null when it records none. The body is JSON { pid, cwd, acquired, token }; a
 * garbage or pid-less one names no live holder, so it never blocks forever.
 */
function _lockHolderPid(body: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const pid = (parsed as { pid?: unknown } | null)?.pid;
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** #7517: a `.lock` that could not be taken. gsd-tools.cjs reports it as a typed error, without a stack. */
class LockUnavailableError extends Error {
  code?: string;
  lockTimeout?: boolean;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'LockUnavailableError';
    if (code !== undefined) this.code = code;
  }
}

/**
 * How long an empty lock counts as being written. Only a lock made without a hard link is ever empty; it is filled by
 * the next call, so this is far above a write and still within a waiter's budget.
 */
const LOCK_EMPTY_GRACE_MS = 5000;

/**
 * Deadman ceiling (audit M1 / R4-FIX) — set ABOVE the wait budget so a holder that reads as alive but is actually a
 * pid-reuse alias (the body has no startTime, so liveness alone cannot detect reuse) is still recovered once its lock,
 * or its steal guard, ages past this absolute ceiling.
 */
const LOCK_DEADMAN_CEILING_MS = 60000;

/**
 * Take the lock: returns the body written, or throws (EEXIST when it is taken). The body goes to a file of this call's
 * own, which is then linked to `lockPath`, so the lock is never seen without it. Where links do not work the lock is
 * created and then written. Either way only a file this call made is ever removed.
 */
function _createLockFile(lockPath: string, cwd: string): string {
  const token = randomBytes(8).toString('hex');
  const body = JSON.stringify({ pid: process.pid, cwd, acquired: new Date().toISOString(), token });
  const own = `${lockPath}.new-${process.pid}-${token}`;
  try {
    fs.writeFileSync(own, body, { flag: 'wx' });
    try {
      fs.linkSync(own, lockPath);
      return body;
    } catch (err) {
      // Any other failure may be a file system without links; the create below says whether it is something else.
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
    }
  } finally {
    try { fs.unlinkSync(own); } catch { /* never made */ }
  }
  const fd = fs.openSync(lockPath, 'wx');
  let written = false;
  try {
    fs.writeFileSync(fd, body);
    written = true;
  } finally {
    fs.closeSync(fd);
    if (!written) {
      try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
    }
  }
  return body;
}

// Transient errno codes that indicate a temporary filesystem condition under
// concurrent O_EXCL races — Docker overlay-fs (ENOENT/EINVAL/EIO), NFS
// (ESTALE), and OS-level interrupt/retry signals (EAGAIN/EINTR).  These are
// recoverable; withPlanningLock retries instead of propagating them.
// Truly fatal codes (EMFILE, ENOSPC, EROFS, EACCES) are NOT in this set and
// will still throw immediately.
const PLANNING_LOCK_RETRY_ERRNOS = new Set([
  'EPERM',   // Windows / macOS AV scanner holds the file open during delete
  'EBUSY',   // Windows: file in use by another process
  'EAGAIN',  // POSIX: resource temporarily unavailable
  'EINTR',   // POSIX: syscall interrupted by signal
  'EINVAL',  // Docker overlay-fs: transient during concurrent O_EXCL creation
  'EIO',     // Docker overlay-fs / NFS: transient I/O error
  'ENOENT',  // Docker overlay-fs: parent dir transiently missing during race
  'ESTALE',  // NFS: stale file handle (self-resolves on retry)
]);

// Loose opts type accepted by createPlanningWorkspace — passed through to
// active-workstream-store get/set/clear which accept { activeWorkstreamAdapter?,
// activeWorkstreamAdapters?, getStored? }. Using Record<string, unknown> is
// compatible with the structural type the store expects.
type WorkstreamAdapterOpts = Record<string, unknown>;

/**
 * #4257: the ONE owner of the env workstream discriminator `planningDir`
 * itself applies when handed no `ws` argument. `planningPaths(cwd)` — and
 * therefore every workstream-scoped `PlanningSnapshot` read — resolves its
 * base through exactly this read, and the CLI bootstrap has already folded
 * the stored active-workstream pointer into the env by the time any
 * diagnostic runs (`resolveActiveWorkstream` → `applyResolvedWorkstreamEnv`,
 * `active-workstream-store.cjs`). Exposed so a consumer that needs to NAME
 * the scope those reads used (W002's warning message, via the snapshot's
 * `workstream` field) derives it from the same resolution point instead of
 * growing a second env read site that can drift (the #612 PR-2
 * two-readers-two-bases lesson).
 */
function resolveEnvWorkstream(): string | null {
  const value = process.env['GSD_WORKSTREAM']?.trim();
  return value || null;
}

/** A project or workstream name that cannot be a path segment: a separator or `..` (`planningDirFrom` refuses it). */
const BAD_SEGMENT = /[/\\]|\.\./;

/** Whether `name` is a segment `planningDirFrom` builds as typed: non-empty, not padded with whitespace, no separator or `..`. */
function isPlanningSegment(name: string): boolean {
  return name !== '' && name === name.trim() && !BAD_SEGMENT.test(name);
}

/**
 * The pure directory form of `planningDir`, for the callers whose root is a directory per call (an ancestor walk, a hub
 * request directory, an option bag) and not a resolved project. A caller that holds a ProjectContext uses `planningDir`.
 */
function planningDirFrom(cwd: string, ws?: string | null, project?: string | null): string {
  if (project === undefined) project = process.env['GSD_PROJECT']?.trim() || null;
  else if (typeof project === 'string') project = project.trim() || null;
  if (ws === undefined) ws = resolveEnvWorkstream();
  else if (typeof ws === 'string') ws = ws.trim() || null;

  // Reject path separators and traversal components in project/workstream names
  if (project && BAD_SEGMENT.test(project)) {
    throw new Error(`GSD_PROJECT contains invalid path characters: ${sanitizeLabel(project)}`);
  }
  if (ws && BAD_SEGMENT.test(ws)) {
    throw new Error(`GSD_WORKSTREAM contains invalid path characters: ${sanitizeLabel(ws)}`);
  }

  let base = path.join(cwd, '.planning');
  if (project) base = path.join(base, project);
  if (ws) base = path.join(base, 'workstreams', ws);
  return base;
}

function planningDir(ctx: ProjectContext, ws?: string | null, project?: string | null): string {
  requireProjectContext(ctx, 'planningDir');
  return planningDirFrom(ctx.projectRoot, ws, project);
}

/** The pure directory form of `planningRoot` (see `planningDirFrom`). */
function planningRootFrom(cwd: string): string {
  return path.join(cwd, '.planning');
}

function planningRoot(ctx: ProjectContext): string {
  requireProjectContext(ctx, 'planningRoot');
  return planningRootFrom(ctx.projectRoot);
}

/**
 * The one place that names a project's own `config.json` (ADR-1411 Decision 5, #6032): the file the
 * active workstream or project owns. `ws` selects a workstream the way `planningDir` does; omit it
 * for the environment's. Readers, probes and pre-write checks take the path from here, so
 * `local/no-adhoc-config-merge` can flag any other construction of it. This module defines it
 * because it owns the directory half (`planningDir`); `config-loader.cts` re-exports it.
 */
function projectConfigPathFrom(cwd: string, ws?: string | null): string {
  return path.join(planningDirFrom(cwd, ws), 'config.json');
}

function projectConfigPath(ctx: ProjectContext, ws?: string | null): string {
  requireProjectContext(ctx, 'projectConfigPath');
  return projectConfigPathFrom(ctx.projectRoot, ws);
}

/** The flat root `config.json` a workstream inherits from (the loader's second project layer). */
function rootConfigPathFrom(cwd: string): string {
  return path.join(planningRootFrom(cwd), 'config.json');
}

function rootConfigPath(ctx: ProjectContext): string {
  requireProjectContext(ctx, 'rootConfigPath');
  return rootConfigPathFrom(ctx.projectRoot);
}

type ScopedConfigValue = { present: boolean; value: unknown };

const CONFIG_VALUE_ABSENT: ScopedConfigValue = Object.freeze({ present: false, value: undefined });

/**
 * The value one config file sets at `keyPath`, if it sets one at all. Every
 * segment must be an OWN property of a plain (non-null, non-array) object, so
 * an absent, unreadable, or unparseable file — or a non-object anywhere on the
 * path — does not set the key.
 */
function ownConfigValue(configPath: string, keyPath: readonly string[]): ScopedConfigValue {
  let node: unknown;
  try {
    // Bounded read (#5759): null (absent) and any throw (FIFO, device, directory, oversized,
    // errno) both mean this file sets nothing — never a block.
    const raw = readConfigFileBounded(configPath);
    if (raw === null) return CONFIG_VALUE_ABSENT;
    node = JSON.parse(raw);
  } catch {
    return CONFIG_VALUE_ABSENT;
  }
  for (const key of keyPath) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return CONFIG_VALUE_ABSENT;
    if (!Object.prototype.hasOwnProperty.call(node, key)) return CONFIG_VALUE_ABSENT;
    node = (node as Record<string, unknown>)[key];
  }
  return { present: true, value: node };
}

/**
 * #3972/#4975: the ONE scope-aware config read for surfaces that must answer
 * with the value `config-get <keyPath>` reports for a key it walks literally,
 * but may not call loadConfig (it normalizes and rewrites config.json, spawns
 * git, and prints warnings). Not for commit_docs or search_gitignored:
 * config-get resolves those two through loadConfigResolved (#5470), as the
 * runtime does, so they can differ from this ladder — for example when both
 * spellings are written, or under a workstream whose root config.json is
 * unusable. Do not read those two keys through this ladder.
 * Ladder: the scoped config's OWN key wins (planningDir is project- and
 * workstream-aware); otherwise the flat root's key, but only under the
 * GSD_WORKSTREAM env gate — config-get deliberately does NOT inherit root
 * under GSD_PROJECT alone, and no reader of this ladder may diverge (#3963).
 * An unreadable or unparseable file sets nothing, so the ladder moves on:
 * under GSD_WORKSTREAM a broken workstream config inherits the root's key.
 * For the literal-walk keys that is one place this read and config-get part
 * ways — for a scoped config.json that exists but cannot be read or parsed,
 * config-get fails with CONFIG_PARSE_FAILED instead of reporting a value.
 * The value is returned uncoerced; each caller applies its own strict
 * comparison. Never throws: planningDir/planningRoot reject a
 * GSD_PROJECT/GSD_WORKSTREAM value containing path separators or `..`, and
 * that shape resolves to "not present".
 * `olderPaths` are older spellings of the key. Each file is asked for all spellings, `keyPath`
 * first, before the next file is asked, as the loader merges the files.
 */
function readScopedConfigValueFrom(
  cwd: string,
  keyPath: readonly [string, ...string[]],
  workstream?: string | null,
  olderPaths: readonly (readonly string[])[] = [],
): ScopedConfigValue {
  const inFile = (configPath: string): ScopedConfigValue => {
    for (const spelling of [keyPath, ...olderPaths]) {
      const found = ownConfigValue(configPath, spelling);
      if (found.present) return found;
    }
    return CONFIG_VALUE_ABSENT;
  };
  try {
    const scoped = inFile(projectConfigPathFrom(cwd, workstream));
    if (scoped.present) return scoped;
    if ((workstream === undefined ? resolveEnvWorkstream() : workstream) !== null) {
      return inFile(rootConfigPathFrom(cwd));
    }
  } catch {
    // Degrade to "not present" — see the contract above.
  }
  return CONFIG_VALUE_ABSENT;
}

function readScopedConfigValue(
  ctx: ProjectContext,
  keyPath: readonly [string, ...string[]],
  workstream?: string | null,
  olderPaths?: readonly (readonly string[])[],
): ScopedConfigValue {
  requireProjectContext(ctx, 'readScopedConfigValue');
  return readScopedConfigValueFrom(ctx.projectRoot, keyPath, workstream, olderPaths);
}

/**
 * #3972: the ONE owner of "is this planning scope opted out of worktrees?" —
 * the effective `workflow.use_worktrees === false` read every
 * isolation-deciding surface must share (config-get's merged view is the
 * contract), resolved on the readScopedConfigValue ladder. Strict `=== false`
 * (never coerced); a config that cannot be read never opts out by itself
 * (worktrees on — the fail-safe direction: the guard keeps enforcing).
 */
function worktreesOptedOutFrom(cwd: string): boolean {
  const { present, value } = readScopedConfigValueFrom(cwd, ['workflow', 'use_worktrees']);
  return present && value === false;
}

function worktreesOptedOut(ctx: ProjectContext): boolean {
  requireProjectContext(ctx, 'worktreesOptedOut');
  return worktreesOptedOutFrom(ctx.projectRoot);
}

/**
 * #612: resolve `phase_id_convention` with the SAME workstream->root federation
 * config-loader uses (config-loader.cts:618/:649) — the workstream config wins,
 * the root config is the fallback.
 *
 * Why this exists rather than `loadConfig(cwd)['phase_id_convention']`: as of
 * #2997 (aa7697fe, in `next`), loadConfig surfaces `phase_id_convention` in
 * its resolved `_baseConfig` — the "loadConfig drops keys it does not know"
 * rationale this comment used to give is stale. The surviving reasons for the
 * direct read are (1) the workstream->root federation below, a standalone
 * resolution this function needs to run against a GIVEN cwd rather than
 * whatever base a `loadConfig(cwd)` call elsewhere would federate from, and
 * (2) convention-ENUM validation, which is still #612 PR-4 work — this
 * function returns the raw string unvalidated, same as the now-surfaced
 * resolved key would. #2997 surfacing the key makes consuming it from
 * resolved config (instead of re-reading config.json here) a natural PR-4
 * consolidation, not this PR's scope. Cycles were never the obstacle.
 *
 * Why federation matters here specifically: the phase-id readers were splitting
 * on this value from two different bases — one resolving from the workstream
 * directory, one from the root — so a workstream repo got the widened ROADMAP
 * read with the narrow directory read, or the reverse, and reported every phase
 * either missing from disk or malformed on disk. One resolver, one answer.
 *
 * The workstream is `planningDir`'s own `ws` parameter, forwarded, so this
 * shares the canonical resolution (and its GSD_PROJECT/GSD_WORKSTREAM
 * handling). Root is consulted as a fallback only when a workstream is active,
 * matching config-loader; a project-scoped directory stands alone. Returns null
 * when unset, absent, or unreadable — every caller treats null as "not the
 * bracket convention".
 *
 * #2761 B1 (trek-e review): `ws` is a PARAMETER, not read from the environment
 * here. It was omitted at first on the reasoning that "the active workstream is
 * whatever planningDir resolves" — true only for the env-driven caller. A
 * caller that iterates workstreams passes the name as an ARGUMENT (it cannot
 * set `GSD_WORKSTREAM` per iteration), and `planningDir` falls back to the env
 * only when `ws` is `undefined`, so an argument-driven call resolved this
 * convention from the ROOT config while reading that workstream's ROADMAP. Two
 * consequences, both reproduced: a workstream that explicitly declares its OWN
 * convention had it ignored — the root's value decided how the workstream's
 * roadmap was parsed, so flipping ONLY the root config changed which milestone
 * a workstream extracted; and `--workstream foo` disagreed with
 * `GSD_WORKSTREAM=foo` on the same repo.
 *
 * `undefined` (the default) keeps `planningDir`'s env fallback, so every
 * pre-#2761 call site is byte-identical; `null` means "explicitly no
 * workstream". Same discriminator `planningDir` and `getMilestonePhaseFilter`
 * already carry.
 *
 * SCOPE: this governs the #612 bracket-selection reads ONLY. The shipped
 * milestone-prefixed W021 gate keeps its own root-only read — re-basing a
 * legacy convention's gate onto a different config is a behaviour change to a
 * shipped check, in both directions, and is not part of read tolerance.
 */
function resolvePhaseIdConventionFrom(cwd: string, ws?: string | null): string | null {
  const readFrom = (dir: string): string | null => {
    try {
      // Bounded read (#5759): null is an absent file, a throw is an unreadable one; both mean "unset".
      const raw = readConfigFileBounded(path.join(dir, 'config.json'));
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const value = parsed['phase_id_convention'];
      return typeof value === 'string' && value !== '' ? value : null;
    } catch {
      return null;
    }
  };
  const scoped = planningDirFrom(cwd, ws);
  const root = planningRootFrom(cwd);
  if (scoped === root) return readFrom(root);
  // Root is a fallback only when a WORKSTREAM is active — config-loader falls
  // back to the root config under `if (ws)` and not otherwise, so a
  // project-scoped directory stands alone. Detected by suppressing the
  // workstream segment rather than re-reading the environment.
  const projectOnly = planningDirFrom(cwd, null);
  if (scoped === projectOnly) return readFrom(scoped);
  return readFrom(scoped) ?? readFrom(root);
}

function resolvePhaseIdConvention(ctx: ProjectContext, ws?: string | null): string | null {
  requireProjectContext(ctx, 'resolvePhaseIdConvention');
  return resolvePhaseIdConventionFrom(ctx.projectRoot, ws);
}

// Sorted list of workstream directory names under `<root>/.planning/workstreams`,
// or `[]` when the project is flat (no workstreams dir). Single source of truth
// for the "workstream mode" detection shared by the #1912/#2028 fail-safe guards
// (init.progress, phase.complete) so the two paths cannot drift.
function listAvailableWorkstreamsFrom(cwd: string): string[] {
  try {
    return fs
      .readdirSync(path.join(planningRootFrom(cwd), 'workstreams'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function listAvailableWorkstreams(ctx: ProjectContext): string[] {
  requireProjectContext(ctx, 'listAvailableWorkstreams');
  return listAvailableWorkstreamsFrom(ctx.projectRoot);
}

interface PlanningPaths {
  planning: string;
  state: string;
  roadmap: string;
  project: string;
  config: string;
  phases: string;
  requirements: string;
  debug: string;
  quick: string;
  todos: string;
}

// #2142: the quick-task directory. Exported as its own function (not only as a
// `planningPaths` key) because `audit.cts`'s `scanQuickTasks` receives an
// already-resolved planning base rather than a `cwd`, so it cannot reach
// `planningPaths`. Without this shared helper, adding the `quick` key would
// leave TWO composers of `<planning>/quick` — the DEFECT.GENERATIVE-FIX shape
// the `debug` key (#3149) was introduced to eliminate.
function quickDirFrom(planningBase: string): string {
  return path.join(planningBase, 'quick');
}

// The quick-id grammar `cmdInitQuick` (src/init.cts) and `allocateQuickIds` (src/quick-batch.cts) mint: YYMMDD, a dash,
// three base-36 characters. Every reader of a quick id tests this one pattern (#6533).
const QUICK_ID_RE = /^\d{6}-[0-9a-z]{3}$/;

// #4256: the todos directory — deliberately ROOT-SCOPED, like debug (#5042).
// Todos are shared project state by construction: the
// migrateToWorkstreams contract keeps them among the shared files that "stay
// in place" at .planning/todos/ (workstream.cts), and every workflow writer
// writes that literal cwd-relative root path. The six todos readers
// previously hand-composed `path.join(planningDir(cwd), 'todos', ...)`,
// which silently re-scoped to .planning/workstreams/<ws>/todos/ — a
// directory nothing creates — under a workstream, so todos went invisible
// and audit-open passed the milestone-close gate vacuously. Same
// two-composers-of-one-path shape the `debug` (#3149) and `quick` (#2142)
// keys were introduced to eliminate (DEFECT.GENERATIVE-FIX).
//
// Exported as its own function pair (not only as a `planningPaths` key)
// because `audit.cts`'s `scanTodos`/`cmdAuditAcknowledge` consume an
// already-resolved todos base rather than a `cwd`, mirroring how #2142
// exported `quickDirFrom` for `scanQuickTasks`. `todosDir` takes NO ws/project
// parameter — todos have no workstream- or project-scoped form anywhere, so
// there is no discriminator to thread. This is also the single root #4327's
// future filename-containment guard should enforce against.
function todosDirFrom(planningBase: string): string {
  return path.join(planningBase, 'todos');
}

function todosDir(ctx: ProjectContext): string {
  requireProjectContext(ctx, 'todosDir');
  return todosDirFrom(planningRoot(ctx));
}

// Debug sessions are shared project state: the workflow and debugger agent
// write them under the root .planning/debug directory in every workstream.
function debugDirFrom(planningBase: string): string {
  return path.join(planningBase, 'debug');
}

function debugDir(ctx: ProjectContext): string {
  requireProjectContext(ctx, 'debugDir');
  return debugDirFrom(planningRoot(ctx));
}

function planningPathsFrom(cwd: string, ws?: string | null): PlanningPaths {
  const base = planningDirFrom(cwd, ws);
  return {
    planning: base,
    state: path.join(base, 'STATE.md'),
    roadmap: path.join(base, 'ROADMAP.md'),
    project: path.join(base, 'PROJECT.md'),
    config: path.join(base, 'config.json'),
    phases: path.join(base, 'phases'),
    requirements: path.join(base, 'REQUIREMENTS.md'),
    // #3149/#5042: the debug-session directory shared by state.load,
    // init.debug, and the root-scoped writers.
    debug: debugDirFrom(planningRootFrom(cwd)),
    // #2142: quick-task directory, composed via the shared quickDirFrom helper.
    quick: quickDirFrom(base),
    // #4256: todos directory — deliberately ROOT-scoped like debug, while
    // most other keys follow the active workstream/project (todos are shared
    // project state per the migrateToWorkstreams contract), composed via the
    // shared todosDir helper so this key and every direct caller agree.
    todos: todosDirFrom(planningRootFrom(cwd)),
  };
}

function planningPaths(ctx: ProjectContext, ws?: string | null): PlanningPaths {
  requireProjectContext(ctx, 'planningPaths');
  return planningPathsFrom(ctx.projectRoot, ws);
}

/**
 * @param rootInput - the project root, as a string or a ProjectContext (its `projectRoot`)
 * @param fn - callback to run while holding the lock
 * @param clock
 *   Optional clock seam for testing. Defaults to realClock (Date.now + Atomics.wait).
 *   Pass a fake clock from tests/helpers/clock.cjs to drive timeout/stale logic
 *   without real wall-clock waits.
 */
function withPlanningLock<T>(ctx: ProjectContext, fn: () => T, clock?: Clock): T {
  requireProjectContext(ctx, 'withPlanningLock');
  return withDirLock(planningDir(ctx), ctx.projectRoot, fn, clock);
}

/**
 * #7517: the one lock every writer of a config.json takes: the `.lock` of the folder the file is in, which is the
 * planning lock of that folder. Unlike `withPlanningLock`, a process that already holds it runs `fn` at once, so a
 * command holding the planning lock can write its config.
 */
function withConfigFileLock<T>(configPath: string, fn: () => T, clock?: Clock): T {
  const dir = path.dirname(configPath);
  return _heldPlanningLocks.has(path.join(dir, '.lock')) ? fn() : withDirLock(dir, dir, fn, clock);
}

/**
 * What names one lock in its guard files: its token, or its file identity when it has none. The body is another
 * process's text, so only a token of this module's own shape reaches a file name.
 */
function _lockKey(stat: fs.BigIntStats, body: string): string {
  let token: unknown;
  try { token = (JSON.parse(body) as { token?: unknown } | null)?.token; } catch { /* no token */ }
  return typeof token === 'string' && /^[0-9a-f]{16}$/.test(token) ? token : `${stat.dev}.${stat.ino}.${stat.mtimeNs}`;
}

/** Whether the process that made `guard` has given up its turn: it is dead, or the guard is past the ceiling. */
function _stealerGone(guard: string, now: number): boolean {
  try {
    const age = now - Number(fs.lstatSync(guard).mtimeMs);
    if (age > LOCK_DEADMAN_CEILING_MS) return true;
    const body = readConfigFileBounded(guard);
    if (body === '') return age > LOCK_EMPTY_GRACE_MS;
    const pid = body === null ? null : _lockHolderPid(body);
    return pid !== null && !_planningLockIsPidAlive(pid);
  } catch {
    return false; // removed or unreadable: back off and look again
  }
}

/**
 * The one right to take over the lock that `base` names: guard `base-<n>`, made like a lock. A guard whose maker is
 * gone is passed over for `n + 1` and never removed to be taken, which would be the same race again. Returns `n`, null
 * when another process has the right, or throws when no guard can be made.
 */
function _takeStealGuard(base: string, cwd: string, now: number): number | null {
  for (let n = 1; ; n++) {
    const guard = `${base}-${n}`;
    try {
      _createLockFile(guard, cwd);
      return n;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (!_stealerGone(guard, now)) return null;
  }
}

/**
 * Remove the lock at `lockPath` when it is still the instance that was judged (`judged`, holding `body`). One process at
 * a time may do so (_takeStealGuard); it confirms the instance under the guard, then renames it aside. A process that
 * comes later may take a freed guard, and fails that confirmation. 'gone' when the lock vanished, 'taken' when it is
 * another's to deal with.
 *
 * Two processes can still hold at once only where the holder or the stealer passed over may be running: past the ceiling
 * or the empty grace, or when its pid cannot be seen from here (another container or host that shares the folder). Its
 * release or rename then races this one. A lock the rename took by mistake is put back, unless `lockPath` was taken
 * meanwhile (two holders), and may come back after its owner has tried to release it.
 */
function _removeJudgedLock(
  lockPath: string, cwd: string, judged: fs.BigIntStats, body: string | null, now: number,
): 'removed' | 'gone' | 'taken' {
  if (body === null) return 'taken';
  const base = `${lockPath}.steal-${_lockKey(judged, body)}`;
  const turn = _takeStealGuard(base, cwd, now);
  if (turn === null) return 'taken';
  let judgedIsGone = false;
  try {
    let confirmStat: fs.BigIntStats;
    try {
      confirmStat = fs.statSync(lockPath, { bigint: true });
    } catch (err) {
      // Any other failure says nothing about the lock, and the earlier guards must stay.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'taken';
      judgedIsGone = true;
      return 'gone';
    }
    let confirmBody: string | null;
    try { confirmBody = readConfigFileBounded(lockPath); } catch { return 'taken'; }
    if (confirmStat.dev !== judged.dev || confirmStat.ino !== judged.ino || confirmBody !== body) {
      judgedIsGone = confirmBody !== body;
      return 'taken';
    }
    if (_planningLockTestHooks.beforeRename) _planningLockTestHooks.beforeRename({ lockPath });
    const stolen = lockPath + '.stale-' + process.pid + '-' + now + '-' + (_planningStealSeq++);
    try { retryRenameSync(lockPath, stolen); } catch { return 'taken'; }
    judgedIsGone = true;
    // #7517: the rename takes whatever is there by now. A lock that replaced the judged one goes back.
    let moved: string | null;
    try { moved = readConfigFileBounded(stolen); } catch { moved = null; }
    if (moved !== null && moved !== body) _putBackLockFile(stolen, lockPath, moved);
    try { fs.rmSync(stolen, { force: true }); } catch { /* best-effort */ }
    return moved === body ? 'removed' : 'taken';
  } finally {
    // With the judged lock gone every guard for it is spent. While it may still be there, only this turn is given up.
    for (let n = judgedIsGone ? 1 : turn; n <= turn; n++) {
      try { fs.unlinkSync(`${base}-${n}`); } catch { /* already removed */ }
    }
  }
}

/** The files a killed process can leave beside a lock: its private copy, the lock it moved aside, and a steal guard. */
const LOCK_PRIVATE_FILE = /^\.lock(?:\.steal-(?:[0-9a-f]{16}|\d+\.\d+\.\d+)-\d+)?\.new-(\d+)-[0-9a-f]{16}$/;
const LOCK_MOVED_FILE = /^\.lock\.stale-(\d+)-\d+-\d+$/;
const LOCK_GUARD_FILE = /^\.lock\.steal-([0-9a-f]{16}|\d+\.\d+\.\d+)-\d+$/;

/**
 * Called with the lock of `dir` held (`body`): remove what dead processes left beside it, so `git add .planning` does not
 * take it. A guard goes when it is for another lock than the one held. Nothing here fails the lock.
 */
function _removeLockLeftovers(dir: string, body: string): void {
  try {
    const held = _lockKey(fs.statSync(path.join(dir, '.lock'), { bigint: true }), body);
    for (const name of fs.readdirSync(dir)) {
      const maker = LOCK_PRIVATE_FILE.exec(name)?.[1] ?? LOCK_MOVED_FILE.exec(name)?.[1];
      const guarded = LOCK_GUARD_FILE.exec(name)?.[1];
      const spent = maker !== undefined ? !_planningLockIsPidAlive(Number(maker)) : guarded !== undefined && guarded !== held;
      if (!spent) continue;
      try { fs.unlinkSync(path.join(dir, name)); } catch { /* a folder, or already removed */ }
    }
  } catch { /* the folder cannot be listed */ }
}

/** Restore the lock moved to `from`, unless `lockPath` has been taken meanwhile: a lock is never overwritten. */
function _putBackLockFile(from: string, lockPath: string, body: string): void {
  try {
    fs.linkSync(from, lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return;
    try { fs.writeFileSync(lockPath, body, { flag: 'wx' }); } catch { /* taken, or not creatable */ }
  }
}

/**
 * #7517: one attempt at the lock of `configPath`'s folder, for a write that may be left undone (the loader's
 * write-back on a read). It never waits and makes no folder; a lock whose recorded holder is dead is taken over once.
 * Returns false, without running `fn`, when the lock is not free: held by a live process (this one included),
 * holding no pid, or not creatable.
 */
function tryWithConfigFileLock(configPath: string, fn: () => void): boolean {
  const dir = path.dirname(configPath);
  const lockPath = path.join(dir, '.lock');
  let own: string | null = null;
  const create = (): string | undefined => {
    try {
      own = _createLockFile(lockPath, dir);
      return undefined;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code;
    }
  };
  if (create() === 'EEXIST') {
    try {
      const judged = fs.statSync(lockPath, { bigint: true });
      const body = readConfigFileBounded(lockPath);
      const pid = body === null ? null : _lockHolderPid(body);
      if (pid !== null && !_planningLockIsPidAlive(pid) && _removeJudgedLock(lockPath, dir, judged, body, Date.now()) === 'removed') {
        create();
      }
    } catch { /* gone, unreadable or no guard: not free */ }
  }
  const held = own as string | null;
  if (held === null) return false;
  _heldPlanningLocks.set(lockPath, held);
  try {
    _removeLockLeftovers(dir, held);
    fn();
  } finally {
    _heldPlanningLocks.delete(lockPath);
    _releaseLockFile(lockPath, held);
  }
  return true;
}

function withDirLock<T>(dir: string, cwd: string, fn: () => T, clock?: Clock): T {
  if (clock === undefined) clock = realClock;
  const lockPath = path.join(dir, '.lock');
  const lockTimeout = 10000; // 10 seconds
  const start = clock.now();

  // Ensure .planning/ exists. A genuine failure here (EACCES/ENOSPC/EROFS/EMFILE)
  // MUST surface immediately: the prior `catch { /* ok */ }` swallowed it, the lock
  // write below then failed with ENOENT (parent dir missing), and ENOENT is retryable
  // (PLANNING_LOCK_RETRY_ERRNOS — added for a Docker overlay-fs race), so the loop
  // spun the full 10s budget and reported a PHANTOM "held by a live process"
  // contention pointing at a nonexistent holder (epic #1879 / F16, #1884).
  // `mkdirSync(recursive:true)` does not throw on an existing dir, so the normal
  // path (dir already present) is unaffected; only real creation failures propagate.
  const cannotCreate = (err: unknown): LockUnavailableError => {
    const code = (err as NodeJS.ErrnoException).code;
    // An error without a code is a refusal of the write guard. Its message ends with the call to use,
    // so nothing follows it (#7875).
    const why = code === undefined ? `: ${(err as Error).message}` : ` (${code})`;
    return new LockUnavailableError(`Could not create the lock ${printablePath(lockPath)}${why}`, code);
  };
  try {
    platformEnsureDir(dir);
  } catch (err) {
    throw cannotCreate(err);
  }
  // The last retryable errno, for a wait that ends without ever having seen a holder.
  let lastFailure: unknown;
  let sawHolder = false;

  function runWithHeldLock(body: string): T {
    _heldPlanningLocks.set(lockPath, body);
    try {
      _removeLockLeftovers(dir, body);
      return fn();
    } finally {
      _heldPlanningLocks.delete(lockPath);
      _releaseLockFile(lockPath, body);
    }
  }

  while (clock.now() - start < lockTimeout) {
    let lockWasAcquired = false;
    try {
      const body = _createLockFile(lockPath, cwd);
      lockWasAcquired = true;
      return runWithHeldLock(body);
    } catch (err) {
      // Transient filesystem errors (Docker overlay-fs, NFS, OS signals, AV scanners)
      // are recoverable — wait and retry rather than propagating.
      // See PLANNING_LOCK_RETRY_ERRNOS for the full list and rationale.
      if (lockWasAcquired) throw err;
      const nodeErr = err as NodeJS.ErrnoException;
      if (PLANNING_LOCK_RETRY_ERRNOS.has(nodeErr.code ?? '')) {
        lastFailure = err;
        clock.sleep(100);
        continue;
      }
      if (nodeErr.code === 'EEXIST') {
        // #7517: a lock that is no regular file, or may not be read, does not clear by waiting.
        const unreadable = (why: string, code: string): LockUnavailableError =>
          new LockUnavailableError(`The lock ${printablePath(lockPath)} cannot be read (${why}). If no GSD command is running, remove it and try again.`, code);
        let readsAsNone = false;
        try {
          readsAsNone = readConfigFileBounded(lockPath) === null;
        } catch (readErr) {
          const code = (readErr as NodeJS.ErrnoException).code ?? '';
          if (!PLANNING_LOCK_RETRY_ERRNOS.has(code)) throw unreadable(code, code);
        }
        // A link to nothing exists to O_EXCL and reads as no file, for ever.
        if (readsAsNone && fs.lstatSync(lockPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw unreadable('a link to nothing', 'EDANGLING');
        }
        // Liveness-gated steal (audit M1). Steal the lock PROMPTLY only when its
        // recorded holder is NOT verified-live (crashed/dead pid or garbage body).
        // A verified-live holder is waited on — never force-stolen — because nuking
        // a slow-but-live writer's lock corrupts the .planning/ critical section.
        // The steal is an ATOMIC rename-then-recreate guarded by an identity re-confirm
        // so a racer that recreates a fresh lock in the decision→steal gap never has
        // its replacement deleted (audit M2 / PR #1532 review, window b). The lock is
        // linked into place with its body (_createLockFile); only where links do not work
        // is it seen empty, and then it counts as held while it is fresh (#7517).
        try {
          // Exact 64-bit (dev, ino): an NTFS file id does not fit a JS number (never serialized).
          const decisionId = fs.statSync(lockPath, { bigint: true });
          // Snapshot the decision-time body too: (dev, ino) alone is defeated by inode
          // REUSE (a racer's unlink+recreate can land on the same inode), so the body
          // content binds the identity as well — mirrors capability-lock.cts's (dev,
          // ino, ts) re-confirm.
          let decisionBody: string | null;
          try { decisionBody = readConfigFileBounded(lockPath); } catch { decisionBody = null; }
          // Verified-live only when the body records a pid that is alive. A live one is still
          // recovered once the lock crosses the absolute deadman ceiling — defeats a pid-reuse
          // false-alive that would otherwise block forever (R4-FIX; mtime age is from lock
          // creation, not this call).
          const age = clock.now() - Number(decisionId.mtimeMs);
          const pid = decisionBody === null ? null : _lockHolderPid(decisionBody);
          const stealable = decisionBody === ''
            ? age > LOCK_EMPTY_GRACE_MS
            : pid === null || !_planningLockIsPidAlive(pid) || age > LOCK_DEADMAN_CEILING_MS;
          if (stealable) {
            if (_planningLockTestHooks.beforeSteal) _planningLockTestHooks.beforeSteal({ lockPath });
            // One stealer at a time, and an identity re-confirm before the steal (_removeJudgedLock):
            // a racer that stole + recreated a fresh lock in the decision→steal gap keeps it.
            // Freed or vanished retries the create at once; a lost race backs off first.
            let outcome: 'removed' | 'gone' | 'taken';
            try {
              outcome = _removeJudgedLock(lockPath, cwd, decisionId, decisionBody, clock.now());
            } catch (guardErr) {
              // No guard could be made: waited out like any other failure to create the lock.
              lastFailure = guardErr;
              sawHolder = false;
              clock.sleep(100);
              continue;
            }
            if (outcome === 'taken') clock.sleep(100);
            continue;
          }
        } catch { continue; }

        // Live holder — wait and retry (cross-platform, no shell dependency).
        sawHolder = true;
        clock.sleep(100);
        continue;
      }
      throw cannotCreate(err);
    }
  }

  // Timeout against a holder still present at budget exhaustion. The polite loop
  // already stole any DEAD holder; reaching here means the holder is verified-live
  // (or a pid-reuse alias we must not corrupt). Do NOT force-steal — the prior
  // unconditional `unlinkSync(lockPath); acquireLock()` here (audit M1) robbed live
  // writers, and its re-acquire sat OUTSIDE any try so a concurrent re-create raced
  // a raw EEXIST out of the helper (audit M2). Surface a clear timeout error instead.
  const waited = (clock.now() - start) + 'ms (exceeded ' + lockTimeout + 'ms budget)';
  const timeoutErr = !sawHolder && lastFailure !== undefined
    ? cannotCreate(lastFailure)
    : new LockUnavailableError(`Another running process holds the lock ${printablePath(lockPath)}; waited ${waited}. Try again when it ends.`);
  timeoutErr.lockTimeout = true;
  throw timeoutErr;
}

function createPlanningWorkspace(ctx: ProjectContext, opts: WorkstreamAdapterOpts = {}): {
  paths: {
    dir(ws?: string | null, project?: string | null): string;
    root(): string;
    all(ws?: string | null): PlanningPaths;
  };
  activeWorkstream: {
    get(): string | null;
    set(name: string): void;
    clear(): void;
  };
} {
  requireProjectContext(ctx, 'createPlanningWorkspace');
  return {
    paths: {
      dir(ws?: string | null, project?: string | null) {
        return planningDir(ctx, ws, project);
      },
      root() {
        return planningRoot(ctx);
      },
      all(ws?: string | null) {
        return planningPaths(ctx, ws);
      },
    },
    activeWorkstream: {
      get() {
        return getStoredActiveWorkstream(ctx, opts);
      },
      set(name: string) {
        setStoredActiveWorkstream(ctx, name, opts);
      },
      clear() {
        clearStoredActiveWorkstream(ctx, opts);
      },
    },
  };
}

function getActiveWorkstream(ctx: ProjectContext): string | null {
  requireProjectContext(ctx, 'getActiveWorkstream');
  return getStoredActiveWorkstream(ctx);
}

// #3579 root-cause fix: read-only sibling of getActiveWorkstream, thin
// pass-through to active-workstream-store's non-mutating peek. Callers that
// only need to KNOW whether a workstream resolves (a guard's initial check,
// a bootstrap that will re-derive the answer anyway) must use this instead
// of getActiveWorkstream — the mutating variant self-heals (clears) a
// present-but-unresolvable chain[0] value, and a later read in the SAME
// process (another getActiveWorkstream call, or diagnoseUnresolvedActiveWorkstream)
// would then observe already-cleared state instead of the original evidence,
// silently changing the answer or losing the diagnostic reason. Self-heal
// still happens — exactly once, wherever the real consuming call site invokes
// getActiveWorkstream — this sibling just avoids triggering it prematurely.
function peekActiveWorkstream(ctx: ProjectContext): string | null {
  requireProjectContext(ctx, 'peekActiveWorkstream');
  return peekStoredActiveWorkstream(ctx);
}

function setActiveWorkstream(ctx: ProjectContext, name: string): void {
  requireProjectContext(ctx, 'setActiveWorkstream');
  setStoredActiveWorkstream(ctx, name);
}

// #3579 item 1: read-only diagnostic sibling of getActiveWorkstream, thin
// pass-through to active-workstream-store's chain walk. Lets the #1912/#2028
// fail-safe guards (init.progress, phase.complete) distinguish "no marker at
// all" from "a marker exists but didn't resolve" without duplicating the
// resolution predicate.
function diagnoseUnresolvedActiveWorkstream(ctx: ProjectContext): {
  present: boolean;
  value: string | null;
  reason: 'invalid_name' | 'missing_workstream_dir' | null;
} {
  requireProjectContext(ctx, 'diagnoseUnresolvedActiveWorkstream');
  return diagnoseUnresolvedStoredActiveWorkstream(ctx);
}

// #3579 item 1: human-readable clause for diagnoseUnresolvedActiveWorkstream's
// `reason`, shared by the init.progress and phase.complete fail-safe guards so
// the two error messages describe the same failure the same way instead of
// drifting (CLAUDE.md's Generative Fix Divergence anti-pattern).
function describeUnresolvedWorkstreamReason(reason: 'invalid_name' | 'missing_workstream_dir' | null): string {
  if (reason === 'invalid_name') return 'the name is not a valid workstream name';
  return "its workstream directory doesn't exist (it may have been renamed or removed)";
}

/**
 * Locate the CONTEXT.md file in a phase directory, handling both the bare
 * form (`CONTEXT.md`) and the padded-prefix convention (`NN-CONTEXT.md`,
 * `NN.N-CONTEXT.md`, etc.) used by gsd-discuss-phase output.
 *
 * Canonical dual-form predicate extracted here to eliminate the 5-site
 * duplication that previously existed across init.cjs, roadmap.cjs,
 * core.cjs, gap-checker.cjs (#3739).
 *
 * Two call shapes, two return shapes (#4014, epic #3473 B4-unreadable):
 *
 * - Array-input form (`files: string[]`, an already-read directory listing —
 *   avoids a redundant readdirSync at call sites that already hold one, and
 *   lets a caller pass an already phase-scoped listing): UNCHANGED —
 *   returns the matched filename or `null`, never throws (there is no I/O
 *   to fail on an in-memory array).
 * - Directory-string form (`absDir: string`): performs the `readdirSync`
 *   itself and returns `{ file, files, scope }` — `file`/`files` are the
 *   match and the raw listing, `scope` is `SCOPE.COMPLETE` on a successful
 *   read (including ENOENT, which is a genuine "nothing there yet" answer,
 *   not a failure) or `SCOPE.UNREADABLE` on any other read error
 *   (EACCES/EIO/…). This form never throws — a caller that used to see an
 *   exception on an unreadable directory now sees `scope: SCOPE.UNREADABLE`
 *   instead, so an unreadable phase dir is reported distinctly from a
 *   genuinely empty one rather than being silently indistinguishable from
 *   it (#1883's original defect this closes at the source).
 */
function findContextMdIn(files: string[]): string | null;
function findContextMdIn(absDir: string): { file: string | null; files: string[]; scope: Scope };
function findContextMdIn(
  absDirOrFiles: string | string[],
): string | null | { file: string | null; files: string[]; scope: Scope } {
  const matchIn = (files: string[]): string | null => {
    if (files.includes('CONTEXT.md')) return 'CONTEXT.md';
    return files.find((f: string) => f.endsWith('-CONTEXT.md')) ?? null;
  };

  if (Array.isArray(absDirOrFiles)) {
    return matchIn(absDirOrFiles);
  }

  try {
    const files = fs.readdirSync(absDirOrFiles);
    return { file: matchIn(files), files, scope: SCOPE.COMPLETE };
  } catch (err) {
    // #1883 / #4014: distinguish genuine absence from a permission/I-O
    // failure. ENOENT ("nothing there") keeps the long-standing "real empty"
    // contract callers rely on; every other error (EACCES, EIO, …) is a real
    // read failure — reported as SCOPE.UNREADABLE rather than thrown, so a
    // caller no longer needs its own try/catch to keep an unreadable phase
    // dir from being silently reported the same as "no CONTEXT.md".
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { file: null, files: [], scope: SCOPE.COMPLETE };
    }
    return { file: null, files: [], scope: SCOPE.UNREADABLE };
  }
}

/**
 * Is `name` the phase's requirements SPEC (#5629)? A plain `NN-SPEC.md`: the `-AI-SPEC.md` (AI design
 * contract) and `-UI-SPEC.md` (UI design contract) variants have other purposes and never lock requirements.
 * The one definition behind the init payloads' `has_spec` / `spec_path`, the discuss and plan-phase workflows
 * (which read those fields) and the context-drift gate, so they cannot disagree about which file is "the SPEC".
 */
function isPhaseSpecFile(name: string): boolean {
  return name.endsWith('-SPEC.md') && !name.endsWith('-AI-SPEC.md') && !name.endsWith('-UI-SPEC.md');
}

/**
 * The phase SPEC in an already-read directory listing, or `null`. The lexically first match, so the answer
 * does not depend on the filesystem's readdir order. The caller's array is not reordered.
 */
function findPhaseSpecIn(files: readonly string[]): string | null {
  return files.filter(isPhaseSpecFile).sort()[0] ?? null;
}

export = {
  worktreesOptedOut,
  readScopedConfigValue,
  createPlanningWorkspace,
  createSharedPointerAdapter,
  createSessionScopedPointerAdapter,
  createMemoryPointerAdapter,
  planningDir,
  planningRoot,
  planningDirFrom,
  planningRootFrom,
  projectConfigPathFrom,
  rootConfigPathFrom,
  readScopedConfigValueFrom,
  worktreesOptedOutFrom,
  resolvePhaseIdConventionFrom,
  listAvailableWorkstreamsFrom,
  planningPathsFrom,
  projectConfigPath,
  rootConfigPath,
  resolveEnvWorkstream,
  resolvePhaseIdConvention,
  listAvailableWorkstreams,
  planningPaths,
  isPlanningSegment,
  quickDirFrom,
  QUICK_ID_RE,
  debugDirFrom,
  debugDir,
  todosDirFrom,
  todosDir,
  withPlanningLock,
  withConfigFileLock,
  tryWithConfigFileLock,
  LockUnavailableError,
  getActiveWorkstream,
  peekActiveWorkstream,
  setActiveWorkstream,
  sessionPointerProblem,
  assertSessionPointerWritable,
  diagnoseUnresolvedActiveWorkstream,
  describeUnresolvedWorkstreamReason,
  findContextMdIn,
  isPhaseSpecFile,
  findPhaseSpecIn,
  // Test seam (audit M1): inject a deterministic isPidAlive so the liveness-gated
  // steal decision is exercised without real pids. Mirrors capability-lock.cts.
  _setLockProbes(probes: Partial<{ isPidAlive: (pid: number) => boolean }>): void {
    if (typeof probes.isPidAlive === 'function') _planningLockProbes.isPidAlive = probes.isPidAlive;
  },
  _resetLockProbes(): void {
    _planningLockProbes.isPidAlive = _realIsPidAlive;
  },
  // Test seam (PR #1532 review): script the steal decision→steal gap (window b).
  _setPlanningLockTestHooks(hooks: PlanningLockTestHooks): void {
    if ('beforeSteal' in hooks) _planningLockTestHooks.beforeSteal = hooks.beforeSteal;
    if ('beforeRename' in hooks) _planningLockTestHooks.beforeRename = hooks.beforeRename;
  },
  _resetPlanningLockTestHooks(): void {
    delete _planningLockTestHooks.beforeSteal;
    delete _planningLockTestHooks.beforeRename;
  },
};
