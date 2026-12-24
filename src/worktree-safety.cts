/**
 * Worktree Safety Policy Module
 *
 * Owns worktree lifecycle safety and non-destructive prune policy decisions.
 * Root resolution moved to the Project Context Module (#6043, ADR-4908).
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/worktree-safety.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved
 * byte-for-behaviour from the prior hand-written .cjs; only types are added.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execGit as execGitSeam, platformWriteSync, posixNormalize, type SpawnResultOutput } from './shell-command-projection.cjs';
import { isContainedIn, tryWithinRoot, PathAcceptance } from './security.cjs';
import type { ProjectContext } from './project-context.cjs';

/**
 * project-context.cjs requires this module (an `export =` module), so a top-level value import of it here
 * would be a require cycle that hands project-context an empty module whenever this one loads first.
 * The guard is therefore resolved at call time, after both modules have finished loading.
 */
function requireProjectContext(ctx: ProjectContext, verb: string): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6878 require cycle with project-context.cts, see above; removable when worktree-safety no longer sits under project-context
  const projectContextMod = require('./project-context.cjs') as typeof import('./project-context.cjs');
  const guard: (candidate: unknown, name: string) => void = projectContextMod.requireProjectContext;
  guard(ctx, verb);
}

/** The seam's git probes (ADR-4908 §6, #6047), resolved at call time for the same cycle reason as above. */
function seamProbes(): Pick<typeof import('./project-context.cjs'), 'probeGitTopLevel' | 'probeGitDirs'> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #6878 require cycle with project-context.cts, see above
  const { probeGitTopLevel, probeGitDirs } = require('./project-context.cjs') as typeof import('./project-context.cjs');
  return { probeGitTopLevel, probeGitDirs };
}
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 io.cts is an `export =` module, which only `import x = require` can name
import ioMod = require('./io.cjs');

const { formatDiagnosticToken } = ioMod;

// Default timeout for worktree-related git subprocess calls.
// 10 s is generous enough for normal git operations on large repos while still
// providing a deterministic failure path when git stalls (locked index, hung
// remote, stalled NFS mount, etc.).  Callers can override via deps.timeout.
const DEFAULT_GIT_TIMEOUT_MS = 10000;

// #4721: the wave's `git merge --no-ff` is the one call in this module that runs
// the commit-family hooks (`pre-merge-commit`, `prepare-commit-msg`,
// `commit-msg`, `post-merge`), and a repo whose pre-merge hook is a test-suite
// gate routinely runs for minutes. That is hook runtime, not "git stalling", so
// the merge gets its own budget instead of inheriting DEFAULT_GIT_TIMEOUT_MS —
// raising the shared default would be the wrong lever, because every other
// caller in the module is exactly what the 10 s comment above describes.
// (`worktree add` runs `post-checkout` and every ref update runs
// `reference-transaction`; those are plumbing-cheap and stay on the default.)
// Callers override via deps.mergeTimeoutMs.
const DEFAULT_MERGE_TIMEOUT_MS = 10 * 60 * 1000;

// #3021: accept the Workflow tool's worktree-wf_<runid>-<n> naming convention
// (claude-orchestration's isolation:"worktree" emission) alongside the
// existing agent-<id> / worktree-agent-<id> shapes.
const WORKTREE_AGENT_BRANCH_RE = /^((worktree-)?agent-|worktree-wf_)[A-Za-z0-9._/-]+$/;
const WORKTREE_AGENT_BRANCH_PATTERN = WORKTREE_AGENT_BRANCH_RE.source;

// #4853: Single authoritative pattern and exclude pathspec for durable wave worktree manifests.
// Both the git pathspec and JS basename regex govern wave manifest coordination files.
// Basename requires wave 1–999: wave-[1-9][0-9]{0,2}-manifest.json
// Waves 1–999. Git's pathspec excludes are 1–3 digits; a wider parser would
// recognise wave-1000-manifest.json and then fail to keep it out of commits.
const MAX_WAVE_NUMBER = 999;
const WAVE_MANIFEST_BASENAME_RE = /^wave-[1-9][0-9]{0,2}-manifest\.json$/;
// Relative to git's working directory, deliberately without `top`: every caller runs git from the
// project cwd, whose planning root is `<cwd>/.planning` (planningRoot), and a project can sit in a
// subdirectory of the repo. `:(top)` would anchor `.planning` at the repo root instead and miss it.
const WAVE_MANIFEST_PATHSPEC_EXCLUDES: readonly string[] = Object.freeze([
  ':(exclude,glob).planning/**/wave-[1-9]-manifest.json',
  ':(exclude,glob).planning/**/wave-[1-9][0-9]-manifest.json',
  ':(exclude,glob).planning/**/wave-[1-9][0-9][0-9]-manifest.json',
]);

// GitResult now aliases the canonical SpawnResultOutput (shell-command-projection.cts),
// which already carries `timedOut` — kept as a local name since it is referenced
// below (gitResultOk).
type GitResult = SpawnResultOutput;

type ExecGitFn = typeof execGitSeam;

/**
 * Execute a git command via the shell-projection seam, applying the module's
 * default timeout. `timedOut` is now derived by the seam itself
 * (shell-command-projection.cts's `_spawnResult`), so this is a thin
 * passthrough. Tests inject mocks via deps.execGit using the same
 * (args, opts) shape — see worktree-safety-policy.test.cjs.
 */
function execGitDefault(args: string[], opts: { cwd?: string; env?: Record<string, string>; timeout?: number; maxBuffer?: number } = {}): GitResult {
  return execGitSeam(args, { ...opts, timeout: opts.timeout ?? DEFAULT_GIT_TIMEOUT_MS });
}

interface WorktreeBranchEntry {
  path: string;
  branch: string;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  /**
   * #4415: git's own verdict that this administrative entry is stale, carrying
   * the reason it gave — `null` when git did not mark it prunable. `git worktree
   * list --porcelain` emits `prunable <reason>` for an entry whose checkout it
   * cannot reach, while keeping the `branch` line.
   *
   * NOT a removal test, and measured rather than assumed: a parent directory at
   * mode 000 also produces `prunable gitdir file points to non-existent location`
   * for a checkout that is still there, because git cannot traverse the parent.
   * Removed vs unreadable is `statSync`'s errno to answer; this field records
   * git's staleness verdict and the reason text, which is worth surfacing to an
   * operator but must not stand in for the errno.
   */
  prunable: string | null;
  /** #6043: the porcelain marks a bare repository entry with a bare `bare` line. */
  bare: boolean;
}

function parseWorktreePorcelain(porcelain: string): WorktreeBranchEntry[] {
  return parseWorktreeEntries(porcelain).filter((entry) => entry.branch !== null).map((entry) => ({
    path: entry.path,
    branch: entry.branch!,
  }));
}

function parseWorktreeEntries(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  const blocks = String(porcelain || '').replace(/\r\n/g, '\n').split('\n\n').filter(Boolean);
  for (const block of blocks) {
    const lines = block.split('\n');
    const worktreeLine = lines.find((l) => l.startsWith('worktree '));
    if (!worktreeLine) continue;
    const worktreePath = worktreeLine.slice('worktree '.length).trim();
    if (!worktreePath) continue;
    const branchLine = lines.find((l) => l.startsWith('branch refs/heads/'));
    const branch = branchLine ? branchLine.slice('branch refs/heads/'.length).trim() : null;
    // #4415: `prunable` appears either bare or with a reason. Keep the reason
    // when git gives one, and fall back to a non-empty marker when it does not,
    // so the field stays a truthful "git says stale" boolean either way.
    const prunableLine = lines.find((l) => l === 'prunable' || l.startsWith('prunable '));
    const prunable = prunableLine
      ? (prunableLine.slice('prunable'.length).trim() || 'prunable')
      : null;
    const bare = lines.some((l) => l === 'bare');
    entries.push({ path: worktreePath, branch, prunable, bare });
  }
  return entries;
}

function parseWorktreeListPaths(porcelain: string): string[] {
  return parseWorktreeEntries(porcelain).map((entry) => entry.path);
}

interface WorktreeListResult {
  ok: boolean;
  reason: string;
  porcelain: string;
  entries: WorktreeEntry[];
}

interface WorktreeDeps {
  execGit?: ExecGitFn;
  existsSync?: (p: string) => boolean;
  statSync?: (p: string) => fs.Stats;
  findSummaryFiles?: (worktreePath: string) => string[];
  readFileSync?: (p: string) => string;
  onEntryMerged?: (entry: CleanupManifestEntry) => void;
  mkdirSync?: (d: string, o?: { recursive?: boolean }) => void;
  copyFileSync?: (src: string, dest: string) => void;
  isPidAlive?: (pid: number) => boolean;
  readDirSafe?: (dir: string) => string[] | null;
  readFileSafe?: (file: string) => string | null;
  mtimeSafe?: (file: string) => Date | null;
  /** ADR-5812: `lstat` that returns null instead of throwing; the residue sweep never follows a link. */
  lstatSafe?: (p: string) => fs.Stats | null;
  /** ADR-5812 D5 / #7122: the exact (bigint) device and file id of a path, or null; a Windows file id is wider than a Number holds. */
  identitySafe?: (p: string) => ExactIdentity | null;
  /** ADR-5812: rename a residue directory to its reserved removal name (and back). */
  renameDir?: (from: string, to: string) => void;
  /** ADR-5812: delete a residue directory tree; never follows a symlink or junction inside it. */
  removeDir?: (dir: string) => void;
  /** ADR-5812: the process's working directory, injected for tests. */
  cwd?: string;
  /** ADR-5812 D3: entries the nested-repository walk reads before it keeps a directory as unverified; injected for the boundary rows. */
  residueWalkLimit?: number;
  reapMtimeGuardMs?: number;
  /** Injected current time in ms since epoch for deterministic tests (#1191). */
  nowMs?: number;
  parseWorktreePorcelain?: (porcelain: string) => WorktreeBranchEntry[];
  /**
   * #4721: budget for the wave's `git merge --no-ff` — the one call that runs
   * the commit-family hooks. Defaults to DEFAULT_MERGE_TIMEOUT_MS; every other
   * git call in the wave keeps the module default.
   */
  mergeTimeoutMs?: number;
}

function readWorktreeList(repoRoot: string, deps: WorktreeDeps = {}): WorktreeListResult {
  const execGit = deps.execGit || execGitDefault;
  const listResult = execGit(['worktree', 'list', '--porcelain'], { cwd: repoRoot });
  if (listResult.timedOut) {
    // AC2 / AC4: surface timeout as a distinct reason so callers can emit a
    // structured warning rather than silently treating the failure as a generic
    // list error (PRED.k302 — error-swallowing-empty-sentinel).
    return {
      ok: false,
      reason: 'git_timed_out',
      porcelain: '',
      entries: [],
    };
  }
  if (listResult.exitCode !== 0) {
    const stderr = String(listResult.stderr || '');
    return {
      ok: false,
      reason: /not a git repository|not a git repo/i.test(stderr)
        ? 'not_a_git_repo'
        : 'git_list_failed',
      porcelain: '',
      entries: [],
    };
  }

  return {
    ok: true,
    reason: 'ok',
    porcelain: listResult.stdout,
    entries: parseWorktreeEntries(listResult.stdout),
  };
}

interface WorktreePrunePlan {
  repoRoot: string;
  action: string;
  reason: string;
  destructiveModeRequested: boolean;
}

function planWorktreePrune(repoRoot: string, options: { allowDestructive?: boolean } = {}, deps: WorktreeDeps = {}): WorktreePrunePlan {
  const parsePorcelain = deps.parseWorktreePorcelain || parseWorktreePorcelain;
  const destructiveModeRequested = Boolean(options.allowDestructive);
  const listed = readWorktreeList(repoRoot, deps);
  if (!listed.ok) {
    return {
      repoRoot,
      action: 'skip',
      reason: listed.reason,
      destructiveModeRequested,
    };
  }

  let worktrees: WorktreeBranchEntry[] = [];
  let parseFailed = false;
  try {
    worktrees = parsePorcelain(listed.porcelain);
  } catch {
    // Keep historical behavior: still run metadata prune when parsing fails.
    // #3050/#3057 (B6): but the reason must NOT collide with the
    // genuinely-empty-list case below — a parser that could not read the
    // porcelain output is not the same fact as "there are no worktrees", and
    // this plan drives a PRUNE, so conflating them means a prune decision made
    // on unread data would be indistinguishable from one made on real data.
    worktrees = [];
    parseFailed = true;
  }

  return {
    repoRoot,
    action: 'metadata_prune_only',
    reason: parseFailed
      ? 'parse_failed'
      : (worktrees.length === 0 ? 'no_worktrees' : 'worktrees_present'),
    destructiveModeRequested,
  };
}

interface PruneExecuteResult {
  ok: boolean;
  action: string;
  reason: string;
  timedOut?: boolean;
  pruned: unknown[];
}

function executeWorktreePrunePlan(plan: WorktreePrunePlan | null, deps: WorktreeDeps = {}): PruneExecuteResult {
  const execGit = deps.execGit || execGitDefault;
  if (!plan || plan.action === 'skip') {
    return {
      ok: false,
      action: plan ? plan.action : 'skip',
      reason: plan ? plan.reason : 'missing_plan',
      pruned: [],
    };
  }

  if (plan.action !== 'metadata_prune_only') {
    return {
      ok: false,
      action: plan.action,
      reason: 'unsupported_action',
      pruned: [],
    };
  }

  const result = execGit(['worktree', 'prune'], { cwd: plan.repoRoot });
  if (result.timedOut) {
    // AC4: surface timedOut as a first-class field so callers can log a structured WARNING rather
    // than silently ignoring it (PRED.k302 — error-swallowing-empty-sentinel).
    return {
      ok: false,
      action: plan.action,
      reason: 'git_timed_out',
      timedOut: true,
      pruned: [],
    };
  }
  return {
    ok: result.exitCode === 0,
    action: plan.action,
    reason: plan.reason,
    timedOut: false,
    pruned: [],
  };
}

interface LinkedWorktreePathsResult {
  ok: boolean;
  reason: string;
  paths: string[];
}

function listLinkedWorktreePaths(repoRoot: string, deps: WorktreeDeps = {}): LinkedWorktreePathsResult {
  const listed = readWorktreeList(repoRoot, deps);
  if (!listed.ok) {
    return {
      ok: false,
      reason: listed.reason,
      paths: [],
    };
  }

  const allPaths = listed.entries.map((entry) => entry.path);
  // git worktree list always includes the current/main worktree first.
  return {
    ok: true,
    reason: 'ok',
    paths: allPaths.slice(1),
  };
}

interface WorktreeFinding {
  kind: 'orphan' | 'stale' | 'unverified';
  path: string;
  ageMinutes?: number;
}

interface HealthResult {
  ok: boolean;
  reason: string;
  findings: WorktreeFinding[];
}

function inspectWorktreeHealth(repoRoot: string, options: { staleAfterMs?: number; nowMs?: number } = {}, deps: WorktreeDeps = {}): HealthResult {
  const inventory = snapshotWorktreeInventory(repoRoot, options, deps);
  if (!inventory.ok) {
    return {
      ok: false,
      reason: inventory.reason,
      findings: [],
    };
  }

  const findings: WorktreeFinding[] = [];
  for (const entry of inventory.entries) {
    if (entry.exists === 'absent') {
      findings.push({
        kind: 'orphan',
        path: entry.path,
      });
      continue;
    }
    if (entry.exists === 'unverified') {
      // #3050/#3057 (B5): existsSync confirmed the path is present but statSync
      // threw, so age/staleness could not be determined. This is neither
      // "orphan" (existsSync says it IS there) nor "healthy" (we never verified
      // it) — surface it as its own finding so a caller can't silently treat an
      // unverifiable worktree as confirmed present-and-not-stale.
      findings.push({
        kind: 'unverified',
        path: entry.path,
      });
      continue;
    }
    if (entry.isStale) {
      findings.push({
        kind: 'stale',
        path: entry.path,
        ageMinutes: entry.ageMinutes ?? undefined,
      });
    }
  }

  return {
    ok: true,
    reason: 'ok',
    findings,
  };
}

interface InventoryEntry {
  path: string;
  /**
   * Tri-state (#3050/#3057, B5): `'present'` = existsSync AND statSync both
   * succeeded (confirmed present, age known); `'absent'` = existsSync confirmed
   * the path is genuinely absent; `'unverified'` = existsSync confirmed presence
   * but statSync threw — presence could not be fully verified. `'unverified'`
   * MUST NOT be treated as `'present'`: a caller that could not check must not
   * report the worktree as confirmed present.
   */
  exists: 'present' | 'absent' | 'unverified';
  isStale: boolean;
  ageMinutes: number | null;
}

interface InventoryResult {
  ok: boolean;
  reason: string;
  entries: InventoryEntry[];
}

function snapshotWorktreeInventory(repoRoot: string, options: { staleAfterMs?: number; nowMs?: number } = {}, deps: WorktreeDeps = {}): InventoryResult {
  const existsSync = deps.existsSync || fs.existsSync;
  const statSync = deps.statSync || fs.statSync;
  const staleAfterMs = options.staleAfterMs ?? (60 * 60 * 1000);
  const nowMs = options.nowMs ?? Date.now();
  const listed = listLinkedWorktreePaths(repoRoot, { execGit: deps.execGit || execGitDefault });
  if (!listed.ok) {
    return {
      ok: false,
      reason: listed.reason,
      entries: [],
    };
  }

  const entries: InventoryEntry[] = [];
  for (const worktreePath of listed.paths) {
    let exists: 'present' | 'absent' | 'unverified' = 'absent';
    let isStale = false;
    let ageMinutes: number | null = null;

    if (!existsSync(worktreePath)) {
      entries.push({
        path: worktreePath,
        exists,
        isStale,
        ageMinutes,
      });
      continue;
    }

    try {
      const stat = statSync(worktreePath);
      exists = 'present';
      const ageMs = nowMs - stat.mtimeMs;
      ageMinutes = Math.round(ageMs / 60000);
      if (ageMs > staleAfterMs) {
        isStale = true;
      }
    } catch {
      // #3050/#3057 (B5): a statSync throw means presence could not be
      // verified — do NOT report exists:'present' (a guard that could not
      // check must not claim the worktree is confirmed present). Distinguish
      // from the genuinely-absent case above with a third state ('unverified')
      // rather than silently falling through to the pre-existing 'present' default.
      exists = 'unverified';
    }
    entries.push({
      path: worktreePath,
      exists,
      isStale,
      ageMinutes,
    });
  }

  return {
    ok: true,
    reason: 'ok',
    entries,
  };
}

interface CleanupManifestEntry {
  agent_id: string | null;
  worktree_path: string;
  branch: string;
  expected_base: string;
  allowed_bases?: string[];
  /** #2596: the plan's declared `files_modified`, when the recorder supplied it. Absent = unknown, never "declares nothing". */
  files_modified?: string[];
  /**
   * #3003: paths the PLAN declared it would delete. The deletions guard blocks only
   * deletions NOT in this list. Absent = declares nothing, which keeps the guard's
   * original unconditional block — never "authorizes everything".
   *
   * A path LIST, not a boolean, deliberately: a boolean would disarm the guard for the
   * whole entry, so an unexpected deletion riding along with a declared one would pass
   * unnoticed. Matching is EXACT after `normalizeScopePath`, never a prefix and never a
   * glob — a directory prefix authorizes a mass deletion, which is the precise accident
   * this guard exists to catch.
   */
  declared_deletions?: string[];
  /**
   * #4853: persisted by cleanup-wave / cleanup-tail after the entry's branch was
   * verified merged into HEAD and before worktree/branch teardown, so a retry
   * accepts a gone path+registration+branch only when merge evidence exists.
   */
  merged?: boolean;
}

function normalizeCleanupManifestEntry(entry: unknown): CleanupManifestEntry | null {
  if (!entry || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  const worktreePath = typeof e.worktree_path === 'string'
    ? e.worktree_path
    : (typeof e.path === 'string' ? e.path : '');
  const branch = typeof e.branch === 'string' ? e.branch : '';
  const expectedBase = typeof e.expected_base === 'string' ? e.expected_base : '';
  if (!worktreePath || !branch || !expectedBase) return null;
  if (!WORKTREE_AGENT_BRANCH_RE.test(branch)) return null;
  const rawAllowedBases = Array.isArray(e.allowed_bases) ? e.allowed_bases : [];
  const allowedBases = Array.from(new Set(
    [expectedBase, ...rawAllowedBases.filter((base): base is string => typeof base === 'string' && base.length > 0)]
  ));
  // #2596: liberal in what we accept — non-array, or non-string / empty
  // elements, are dropped rather than coerced. An EMPTY result omits the field
  // entirely, so "declared nothing" is indistinguishable from "not recorded":
  // that ambiguity is already resolved as *unknown* by the per-plan submodule
  // gate's own `[ -z "$PLAN_FILES" ]` rule, and inventing a second rule here
  // would make an unrecorded plan look 100% out of scope.
  const filesModified = (Array.isArray(e.files_modified) ? e.files_modified : [])
    .filter((f): f is string => typeof f === 'string' && f.trim().length > 0);
  // #3003: same liberal-in-what-we-accept rule as `files_modified` above — non-array,
  // or non-string / empty elements, are dropped rather than coerced, and an EMPTY
  // result omits the field entirely so "declares nothing" stays indistinguishable
  // from "not recorded" (the guard's own absence-check already treats both as unknown).
  const declaredDeletions = (Array.isArray(e.declared_deletions) ? e.declared_deletions : [])
    .filter((f): f is string => typeof f === 'string' && f.trim().length > 0);
  const normalized: CleanupManifestEntry = {
    agent_id: typeof e.agent_id === 'string' ? e.agent_id : null,
    worktree_path: worktreePath,
    branch,
    expected_base: expectedBase,
    allowed_bases: allowedBases,
  };
  if (filesModified.length > 0) normalized.files_modified = filesModified;
  if (declaredDeletions.length > 0) normalized.declared_deletions = declaredDeletions;
  if (e.merged === true) normalized.merged = true;
  return normalized;
}

interface NormalizedManifestResult {
  ok: boolean;
  reason: string;
  rejectedEntries?: number[];
  entries: CleanupManifestEntry[];
}

function normalizeCleanupManifest(manifest: unknown, { allowEmpty = false }: { allowEmpty?: boolean } = {}): NormalizedManifestResult {
  let parsed: unknown = manifest;
  if (typeof manifest === 'string') {
    try {
      parsed = JSON.parse(manifest);
    } catch {
      return { ok: false, reason: 'invalid_manifest_json', entries: [] };
    }
  }

  const p = parsed as Record<string, unknown> | unknown[] | null;
  const rawEntries = Array.isArray(p)
    ? p
    : (Array.isArray((p as Record<string, unknown>)?.worktrees) ? (p as Record<string, unknown>).worktrees as unknown[] : null);

  if (rawEntries === null) {
    return { ok: false, reason: 'empty_manifest', entries: [] };
  }

  const seen = new Set<string>();
  const entries: CleanupManifestEntry[] = [];
  const rejectedEntries: number[] = [];
  for (const [index, raw] of rawEntries.entries()) {
    const entry = normalizeCleanupManifestEntry(raw);
    if (!entry) { rejectedEntries.push(index); continue; }
    const key = `${entry.worktree_path}\0${entry.branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }

  if (rejectedEntries.length) return { ok: false, reason: 'invalid_manifest_entry', rejectedEntries, entries: [] };

  // An empty manifest fails closed: callers such as quick.md treat it as "recording failed" (#4853).
  // Reconciling one, after a wave interrupted before any agent was recorded, is an explicit opt-in.
  if (rawEntries.length === 0 && allowEmpty) {
    return { ok: true, reason: 'empty_manifest', entries: [] };
  }

  // When rawEntries had items but all of them were rejected, fail closed.
  if (entries.length === 0) {
    return { ok: false, reason: 'empty_manifest', entries: [] };
  }

  return { ok: true, reason: 'ok', entries };
}

interface WaveCleanupPlan {
  ok: boolean;
  repoRoot: string;
  action: string;
  discovery: string;
  reason: string;
  rejectedEntries?: number[];
  entries: CleanupManifestEntry[];
}

function planWorktreeWaveCleanup(repoRoot: string, manifest: unknown, { allowEmpty = false }: { allowEmpty?: boolean } = {}): WaveCleanupPlan {
  const normalized = normalizeCleanupManifest(manifest, { allowEmpty });
  if (!normalized.ok) {
    return {
      ok: false,
      repoRoot,
      action: 'skip',
      discovery: 'manifest',
      reason: normalized.reason,
      rejectedEntries: normalized.rejectedEntries,
      entries: [],
    };
  }

  return {
    ok: true,
    repoRoot,
    action: 'cleanup_wave',
    discovery: 'manifest',
    reason: normalized.entries.length === 0 ? 'empty_manifest' : 'manifest_entries_present',
    entries: normalized.entries,
  };
}

function gitResultOk(result: GitResult | null | undefined): boolean {
  return !!(result && result.exitCode === 0 && !result.timedOut);
}

/**
 * #2852: after a failed `git merge` + a `git merge --abort` attempt, determine
 * whether `repoRoot` is STILL mid-merge — the only condition that genuinely
 * invalidates the rest of a cleanup wave.
 *
 * `git merge --abort`'s own exit code is NOT a reliable signal here: git refuses
 * many merges (e.g. "your local changes to the following files would be
 * overwritten by merge") WITHOUT ever creating a `MERGE_HEAD`, in which case
 * `repoRoot`'s tree was never touched and `git merge --abort` correctly fails
 * with "fatal: There is no merge to abort (MERGE_HEAD missing)?" — a SAFE
 * outcome, not a broken one. Trusting that exit code alone would misclassify an
 * ordinary per-entry merge failure as a repo-level one and strand the rest of
 * the wave (caught in review).
 *
 * Checked directly via `git rev-parse --verify -q MERGE_HEAD` against the git
 * ref itself rather than the filesystem: exit 0 means a merge is genuinely still
 * in progress (unrecoverable — halt); exit 1 (the ref simply doesn't exist) means
 * repoRoot is clean, whether because no merge state was ever entered or because
 * abort successfully cleared it (safe — isolate and continue). Anything else
 * (a timeout, or an unexpected git error) is treated conservatively as "still
 * mid-merge" — degrade to the safe/halting answer rather than throw or guess.
 */
function repoRootStillMidMerge(execGit: ExecGitFn, repoRoot: string): boolean {
  const check = execGit(['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { cwd: repoRoot });
  if (check.timedOut) return true; // fail closed — cannot confirm safety
  if (check.exitCode === 0) return true; // MERGE_HEAD exists — genuinely still mid-merge
  if (check.exitCode === 1) return false; // ref not found — repoRoot is not mid-merge
  return true; // any other exit code (e.g. a fatal git error) — fail closed
}

/**
 * #4721: after a merge that was KILLED — at its budget or by a signal — and
 * did not leave MERGE_HEAD behind, undo whatever it staged in repoRoot's index
 * and re-apply any work it had autostashed. (A kill that lands once MERGE_HEAD
 * exists — inside `commit-msg`, say — is the ordinary #2852 path: `git merge
 * --abort` restores the tree and re-applies an autostash itself, unstaged, as
 * it does for any aborted autostashed merge.)
 *
 * Why the staged set is attributable to the merge — on this path only: `git
 * merge` refuses to start when the index already differs from HEAD ("your
 * local changes … would be overwritten", even for paths the branch never
 * touches), and a refusal is an immediate exit with a code, never a kill. The
 * one way for a KILLED merge to leave a dirty index with no MERGE_HEAD is a
 * kill between populating the index and writing MERGE_HEAD — i.e. during a
 * merge hook. The exception is `merge.autoStash`: git then parks the pre-existing
 * work in MERGE_AUTOSTASH and starts anyway, and a killed merge never
 * re-applies it. Handled below; it is why the reset runs even on a clean
 * index.
 *
 * `git reset --merge` (no commit → HEAD) is the restore: it resets the index
 * to HEAD and updates the worktree only for the paths the index changed,
 * keeping unrelated unstaged edits intact, and it refuses rather than clobbers
 * when an unstaged edit overlaps a staged path. It also moves a pending
 * MERGE_AUTOSTASH into the stash list ("Autostash exists; creating a new stash
 * entry"), which `git stash pop --index` then re-applies — the same outcome
 * `git merge --abort` gives an autostashed merge that could be aborted.
 *
 * Returns `halt: true` only when repoRoot is still (or unverifiably) dirty —
 * the same repo-level carve-out `repoRootStillMidMerge` uses, and for the same
 * reason: every remaining entry's merge would run against a dirty index.
 */
function restoreMergeResidue(
  execGit: ExecGitFn,
  repoRoot: string,
  branch: string,
): { halt: boolean; warnings: WaveCleanupWarning[] } {
  const stagedPaths = (raw: string): string[] => raw
    .split('\n')
    .map((line) => decodeGitQuotedPath(line.trim()))
    .filter((p) => p.length > 0);
  const leftStaged = (paths: Array<string | null>): { halt: boolean; warnings: WaveCleanupWarning[] } => ({
    halt: true,
    warnings: paths.map((p) => ({ code: WAVE_CLEANUP_WARNING.MERGE_RESIDUE_LEFT_STAGED, branch, path: p })),
  });

  const staged = execGit(['diff', '--cached', '--name-only'], { cwd: repoRoot });
  if (!gitResultOk(staged)) {
    // Cannot tell whether the index is dirty — fail closed, same as an
    // unverifiable MERGE_HEAD check. A null path marks "the check itself could
    // not run", the convention SCOPE_CHECK_UNAVAILABLE already uses.
    return leftStaged([null]);
  }
  const before = stagedPaths(staged.stdout || '');

  // Exit 0 = git parked pre-existing work here before starting the merge;
  // exit 1 = no autostash. Anything else is unknown: do not pop blind, but do
  // say so — the reset below will have moved any stash into the list unread.
  const autostash = execGit(['rev-parse', '--verify', '-q', 'MERGE_AUTOSTASH'], { cwd: repoRoot });
  const hadAutostash = !autostash.timedOut && autostash.exitCode === 0;
  const autostashUnknown = !!autostash.timedOut || (autostash.exitCode !== 0 && autostash.exitCode !== 1);
  if (before.length === 0 && !hadAutostash && !autostashUnknown) return { halt: false, warnings: [] };

  const reset = execGit(['reset', '--merge'], { cwd: repoRoot });
  const recheck = gitResultOk(reset) ? execGit(['diff', '--cached', '--name-only'], { cwd: repoRoot }) : null;
  if (!recheck || !gitResultOk(recheck)) {
    // The reset failed, or its result could not be re-read: report the set we
    // know was staged, and halt.
    return leftStaged(before.length > 0 ? before : [null]);
  }
  const after = stagedPaths(recheck.stdout || '');
  if (after.length > 0) return leftStaged(after);

  const warnings: WaveCleanupWarning[] = before.map((p) => ({ code: WAVE_CLEANUP_WARNING.MERGE_RESIDUE_RESTORED, branch, path: p }));
  if (hadAutostash) {
    const pop = execGit(['stash', 'pop', '--index'], { cwd: repoRoot });
    if (!gitResultOk(pop)) {
      warnings.push({ code: WAVE_CLEANUP_WARNING.MERGE_AUTOSTASH_UNRESTORED, branch, path: null });
      // A failed pop keeps the stash entry, but it can leave conflict entries
      // (`UU`) and partially applied paths behind it — and the next merge then
      // fails with "you have unmerged files" (caught in review). Re-read rather
      // than assume: a dirty index here halts exactly as an unrestorable
      // residue does.
      const afterPop = execGit(['diff', '--cached', '--name-only'], { cwd: repoRoot });
      if (!gitResultOk(afterPop)) return { halt: true, warnings: [...warnings, ...leftStaged([null]).warnings] };
      const dirty = stagedPaths(afterPop.stdout || '');
      if (dirty.length > 0) return { halt: true, warnings: [...warnings, ...leftStaged(dirty).warnings] };
    }
  } else if (autostashUnknown) {
    warnings.push({ code: WAVE_CLEANUP_WARNING.MERGE_AUTOSTASH_UNRESTORED, branch, path: null });
  }
  // Not a halt: the index is verified clean, or holds only the operator's own
  // re-applied work (a successful `--index` pop), which the next merge
  // autostashes again under the same config.
  return { halt: false, warnings };
}

// #2596: the single definition of "this file is an executor-written SUMMARY
// artifact". Shared by `defaultFindSummaryFiles` (which walks for them to
// rescue) and the scope advisory below (which must never flag them) — a plan's
// declared `files_modified` never lists a SUMMARY, because the executor writes
// it by orchestration contract, so a second copy of this rule would make the
// advisory fire on essentially every wave.
const SUMMARY_ARTIFACT_DIR = '.planning';
const SUMMARY_ARTIFACT_SUFFIX = 'SUMMARY.md';

/**
 * Decode a git-quoted path. With `core.quotepath` left at its default (`true`)
 * git wraps any path containing non-ASCII or special bytes in double quotes
 * and C-escapes it — e.g. `tests/é.ts` is emitted as the literal
 * `"tests/\303\251.ts"`. Both sides of the deletion/scope comparison
 * (a declared path and a git-reported path) must agree on the same decoded
 * shape, and decoding it here — rather than passing `-c core.quotepath=false`
 * on the `execGit` call — keeps the git argv, and therefore every existing
 * test fixture that asserts on exact argv, unchanged. It also works
 * regardless of the user's own `core.quotepath` config.
 *
 * A value that is not wrapped in a leading and trailing `"` is returned
 * completely untouched — this is the overwhelmingly common (plain ASCII)
 * case and must not be altered in any way.
 *
 * Escapes decode to BYTES, collected into a Buffer and decoded as UTF-8 only
 * at the end: `\303\251` is two bytes that together form one character (é),
 * so decoding them one at a time would produce mojibake. Malformed input
 * (a trailing lone backslash, or an octal escape with fewer than three
 * digits) never throws — it degrades to treating the character literally, so
 * a single bad path can never take down the whole cleanup wave.
 *
 * Exported (#4081) so the codebase-drift gate's `--name-status` parser can
 * decode the identical C-quoted form before classifying paths — the gate's
 * `execGit` call sets no `core.quotepath` config, so it receives the same
 * quoting and must decode it with the same single owner of this seam.
 */
function decodeGitQuotedPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\' || i === body.length - 1) {
      // UTF-8 bytes, not the code unit: a DECLARED path may be quoted while
      // still holding a literal `é`, and pushing 0xE9 alone is invalid UTF-8.
      // codePointAt keeps a surrogate pair together.
      const codePoint = body.codePointAt(i);
      const char = codePoint === undefined ? ch : String.fromCodePoint(codePoint);
      bytes.push(...Buffer.from(char, 'utf8'));
      i += char.length - 1;
      continue;
    }
    const rest = body.slice(i + 1);
    const octalMatch = /^([0-3][0-7][0-7])/.exec(rest);
    if (octalMatch) {
      bytes.push(parseInt(octalMatch[1], 8));
      i += 3;
      continue;
    }
    const next = body[i + 1];
    const CONTROL_ESCAPES: Record<string, number> = {
      a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b,
      '\\': 0x5c, '"': 0x22,
    };
    if (Object.prototype.hasOwnProperty.call(CONTROL_ESCAPES, next)) {
      bytes.push(CONTROL_ESCAPES[next]);
    } else {
      bytes.push(next.charCodeAt(0));
    }
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Normalize one path for scope comparison. Applied to BOTH sides so a declared
 * path and a git-reported path meet in the same shape: any git C-quoting is
 * decoded first (order matters — the backslash-to-slash conversion below
 * would destroy the escape sequences if it ran first), then backslashes
 * become slashes unconditionally (a backslash path is not a Windows-only
 * input), and a leading `./` and any trailing `/` are stripped. This is the
 * single normalizer shared by the SUMMARY-artifact predicate and the scope
 * advisory, so the two can never disagree about what `./a\b/` means.
 */
function normalizeScopePath(raw: string): string {
  return decodeGitQuotedPath(String(raw || '').trim())
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

/**
 * True when a worktree-relative path is a SUMMARY artifact. Input may use
 * either separator; normalization to POSIX is unconditional (backslash paths
 * reach Linux too).
 */
function isSummaryArtifactRelPath(relPath: string): boolean {
  const normalized = normalizeScopePath(relPath);
  return normalized.startsWith(`${SUMMARY_ARTIFACT_DIR}/`) // allow-handrolled-containment: artifact-type classification by a fixed known subdirectory name, not a filesystem root-confinement gate
    && normalized.endsWith(SUMMARY_ARTIFACT_SUFFIX);
}

/**
 * Walk <worktreePath>/.planning/ recursively and collect absolute paths of
 * all files whose names match *SUMMARY.md.  Returns [] when the directory
 * does not exist or cannot be read.
 *
 * Mirrors the shell fallback in quick.md (#2296, #2070, #2838):
 *   find "$WT/.planning" -name "*SUMMARY.md"
 */
function defaultFindSummaryFiles(worktreePath: string): string[] {
  const planningDir = path.join(worktreePath, SUMMARY_ARTIFACT_DIR);
  const results: string[] = [];
  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(SUMMARY_ARTIFACT_SUFFIX)) {
        results.push(full);
      }
    }
  }
  walk(planningDir);
  return results;
}

/**
 * Rescue uncommitted SUMMARY.md artifacts from a worktree into the main repo
 * tree before the dirty-state check.  Mirrors the shell-fallback rescue block
 * in quick.md (lines 878–891, #2296/#2070/#2838).
 *
 * For each *SUMMARY.md found under <worktreePath>/.planning/:
 *   - compute relative path from worktree root  → .planning/<id>-SUMMARY.md
 *   - if the file is ALREADY COMMITTED on the worktree branch
 *     (`git cat-file -e HEAD:<relPath>` returns exit 0), skip the copy entirely:
 *     the merge will carry it naturally and copying it as an untracked file would
 *     cause a "untracked working tree files would be overwritten by merge" collision.
 *     On timeout or fatal exit (128) the rescue is also skipped (fail-closed).
 *     (#706 — execute-phase committed-SUMMARY contract)
 *   - destination = <repoRoot>/<relPath>
 *   - copy when dest is absent or content differs
 *
 * Returns `{ rescuedRelPaths, failures }`:
 *   - `rescuedRelPaths`: Set of worktree-relative paths that were successfully rescued
 *     (copy not needed because dest already matches, or copy succeeded).  Only paths
 *     where the rescue genuinely succeeded are included so the dirty-block filter does
 *     not suppress paths that were silently lost.
 *   - `failures`: array of `{ relPath, error }` for any path where mkdirSync or
 *     copyFileSync threw.  A read failure during content comparison is NOT a rescue
 *     failure — it sets needsCopy=true and the copy is attempted normally.
 */
function rescueSummaryArtifacts(
  worktreePath: string,
  repoRoot: string,
  deps: WorktreeDeps,
): { rescuedRelPaths: Set<string>; failures: Array<{ relPath: string; error: string }> } {
  const execGit = deps.execGit || execGitDefault;
  const findSummaryFiles = deps.findSummaryFiles || defaultFindSummaryFiles;
  const existsSync = deps.existsSync || fs.existsSync;
  const readFileSync = deps.readFileSync || ((p: string) => fs.readFileSync(p, 'utf8'));
  const mkdirSync = deps.mkdirSync || ((d: string, o?: { recursive?: boolean }) => fs.mkdirSync(d, o));
  const copyFileSync = deps.copyFileSync || fs.copyFileSync;

  // #4758: resolve the manifest's worktree_path against repoRoot once, at this
  // boundary, so every reader of the field here — the fs walker below and the
  // `git -C` calls — resolves it the way the caller's git consumers already do
  // (`-C <path>` with `{ cwd: repoRoot }`).  A relative value passed to the
  // walker verbatim made `path.join` emit a relative directory whose reads
  // resolved against process.cwd(), silently walking the wrong tree.
  // With this resolution, the remaining deps-injectable readers (existsSync,
  // readFileSync, mkdirSync, copyFileSync) only ever see absolute paths:
  // `dest` is built from repoRoot, `absPath` from the walker's join off this
  // resolved base.
  const resolvedWorktreePath = path.resolve(repoRoot, worktreePath);

  const summaryPaths = findSummaryFiles(resolvedWorktreePath);
  const rescuedRelPaths = new Set<string>();
  const failures: Array<{ relPath: string; error: string }> = [];

  for (const absPath of summaryPaths) {
    // relPath is the path relative to the worktree root (e.g. ".planning/q1-SUMMARY.md")
    // Normalize to forward slashes so the Set comparison against `git status --porcelain`
    // output works on Windows too (git always emits forward slashes in porcelain output).
    const relPath = posixNormalize(absPath.slice(resolvedWorktreePath.length).replace(/^[/\\]/, ''));

    // #706: skip rescue when the SUMMARY is already committed on the branch.
    // Use `git cat-file -e HEAD:<relPath>` (not `ls-files --error-unmatch`) so
    // the check is against the committed tree, not the index.  ls-files also
    // matches staged-but-uncommitted files, which would skip rescue when the
    // file is staged but not yet committed — the merge wouldn't carry it, and
    // the executor's content could be lost.  cat-file -e HEAD:<path> returns
    // exit 0 only when the object exists in the committed HEAD tree.
    //
    // #2556: rescue whenever the object is NOT confirmed committed (any non-zero
    // exit). `git cat-file -e` returns 128 — NOT 1 — for an absent path (the
    // normal uncommitted-SUMMARY state), so the previous `!== 1` check never
    // rescued and the untracked file was silently discarded by `worktree remove
    // --force`. Data safety wins: an un-rescued untracked SUMMARY is lost, while
    // a spurious rescue is usually a no-op — the destination check below skips the
    // copy when the main tree already holds identical content (which is also what
    // guards the #706 merge collision). A divergent dest is overwritten, but only
    // uncommitted main-tree content could be lost (committed content is git-recoverable).
    const catFileResult = execGit(['-C', resolvedWorktreePath, 'cat-file', '-e', `HEAD:${relPath}`], { cwd: repoRoot });
    if (catFileResult.exitCode === 0) {
      // exit 0 → the SUMMARY is committed on HEAD; the merge will carry it, so skip rescue.
      continue;
    }

    const dest = path.join(repoRoot, relPath);
    let needsCopy = !existsSync(dest);
    if (!needsCopy) {
      try {
        const srcContent = readFileSync(absPath);
        const destContent = readFileSync(dest);
        needsCopy = srcContent !== destContent;
      } catch {
        // Read failure during comparison is not a rescue failure — force a copy attempt.
        needsCopy = true;
      }
    }
    if (needsCopy) {
      try {
        mkdirSync(path.dirname(dest), { recursive: true });
        copyFileSync(absPath, dest);
        // Copy succeeded — the SUMMARY is now safe in the main tree.
        rescuedRelPaths.add(relPath);
      } catch (err) {
        // Write failure: the SUMMARY was NOT rescued.  Record it so the caller can
        // block cleanup instead of silently losing data.
        failures.push({ relPath, error: (err as Error).message });
      }
    } else {
      // dest already exists with identical content — SUMMARY is already safe.
      rescuedRelPaths.add(relPath);
    }
  }

  return { rescuedRelPaths, failures };
}

/**
 * #2596: advisory codes emitted by the wave-cleanup gauntlet. Frozen and
 * exported so tests assert on a code rather than on rendered prose (this repo
 * forbids raw-text matching on test output).
 */
const WAVE_CLEANUP_WARNING = Object.freeze({
  /** A committed path fell outside the plan's declared `files_modified`. */
  SCOPE_OUT_OF_DECLARED: 'scope_out_of_declared',
  /** The scope diff could not be computed, so conformance is unknown. */
  SCOPE_CHECK_UNAVAILABLE: 'scope_check_unavailable',
  /**
   * #4721: a killed merge (at its budget, or by a signal) left this path
   * staged in repoRoot's index with no MERGE_HEAD, and `git reset --merge`
   * restored it to HEAD. Informational — repoRoot is clean again.
   */
  MERGE_RESIDUE_RESTORED: 'merge_residue_restored',
  /**
   * #4721: a killed merge left this path staged in repoRoot's index with no
   * MERGE_HEAD and it could NOT be restored (null path: the index could not
   * be read at all) — or a failed autostash pop left it unmerged. repoRoot is
   * dirty; committing from it would squash the executor's history into one
   * parent. The wave halts.
   */
  MERGE_RESIDUE_LEFT_STAGED: 'merge_residue_left_staged',
  /**
   * #4721: the killed merge had parked pre-existing work in MERGE_AUTOSTASH
   * (`merge.autoStash`), and re-applying it failed or could not be verified.
   * The work is in the stash list, not lost. Path is always null. On its own
   * the index is clean and the wave continues; when a failed pop left
   * unmerged entries it is accompanied by MERGE_RESIDUE_LEFT_STAGED rows and
   * the wave halts.
   */
  MERGE_AUTOSTASH_UNRESTORED: 'merge_autostash_unrestored',
  /**
   * #4415: an entry was merged on the evidence that its checkout was already
   * gone, rather than on a clean read of a present worktree.
   *
   * Emitted because "the harness cleanly removed a finished executor" and
   * "something else removed this path" are the same signature to this code —
   * git still registers the path -> branch binding, and `statSync` reports
   * ENOENT, in both cases. Before this path existed, EVERY anomalous absence
   * blocked loudly, which gave an operator something to investigate; accepting
   * the routine case silently would take that signal away from the case that is
   * not routine. Advisory, never a gate: the entry still merged.
   */
  ACCEPTED_ABSENT_WORKTREE: 'accepted_absent_worktree',
  /**
   * #6512 (ADR-5812 decision 8): an entry was merged although its folder still
   * existed without a `.git` entry (a half-removed worktree). Identity came from
   * git's registration alone, no git command ran inside the folder, and the
   * folder was removed only after the ADR-5812 content checks passed. `detail`
   * is git's `prunable` reason. Advisory, never a gate: the entry still merged.
   */
  ACCEPTED_HALF_REMOVED_WORKTREE: 'accepted_half_removed_worktree',
});

interface WaveCleanupWarning {
  code: string;
  branch: string;
  /** The offending path; null when the check itself could not run. */
  path: string | null;
  /**
   * #4415: git's own words for why it considers the registration stale — the
   * text of the porcelain `prunable` line. Present only on
   * ACCEPTED_ABSENT_WORKTREE and ACCEPTED_HALF_REMOVED_WORKTREE (#6512), and
   * null when git marked the entry prunable with
   * no reason (it emits the marker bare in some versions).
   */
  detail?: string | null;
}

/**
 * The literal directory prefix a declared path covers, or `null` when the
 * pattern begins with a glob metacharacter and therefore has no usable prefix.
 *
 * Deliberately literal-prefix only — NOT a glob engine. A hand-rolled
 * `**`/`*`/`?` matcher inside a worktree-lifecycle module is an informal,
 * undocumented pattern language living where no language belongs, and this
 * repo forbids external deps in core. The submodule-intersection gate
 * (`workflows/execute-phase/steps/per-plan-worktree-gate.md`) already ships
 * exactly this glob-prefix rule; reusing it beats inventing a second one.
 *
 * `null` (no literal prefix, e.g. `*.md`) means "matches everything": for an
 * ADVISORY, a false alarm costs more than a miss, so the ambiguous case
 * suppresses rather than shouts.
 */
function declaredScopePrefix(declared: string): string | null {
  const globAt = declared.search(/[*?[]/);
  if (globAt < 0) return declared;
  const literal = declared.slice(0, globAt).replace(/\/+$/, '');
  return literal.length > 0 ? literal : null;
}

/**
 * #2596: compare a branch's actual committed paths against the plan's declared
 * scope. Pure — no git, no IO. Returns one warning per out-of-scope path, in
 * the order the paths were given. Returns [] when nothing usable was declared:
 * absence of data is not evidence of over-reach.
 */
function planWaveScopeConformance(
  changedPaths: unknown,
  declaredFiles: unknown,
  branch: string,
): WaveCleanupWarning[] {
  if (!Array.isArray(declaredFiles)) return [];
  const prefixes: Array<string | null> = [];
  for (const declared of declaredFiles) {
    if (typeof declared !== 'string') continue;
    const normalized = normalizeScopePath(declared);
    if (!normalized) continue;
    prefixes.push(declaredScopePrefix(normalized));
  }
  if (prefixes.length === 0) return [];

  const warnings: WaveCleanupWarning[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(changedPaths) ? changedPaths : []) {
    if (typeof raw !== 'string') continue;
    const changed = normalizeScopePath(raw);
    if (!changed || seen.has(changed)) continue;
    seen.add(changed);
    if (isSummaryArtifactRelPath(changed)) continue;
    const covered = prefixes.some((prefix) => (
      prefix === null || changed === prefix || changed.startsWith(`${prefix}/`) // allow-handrolled-containment: advisory scope-coverage match against a caller-declared prefix (documented above as deliberately distinct from a security gate) — not a filesystem root-confinement decision
    ));
    if (covered) continue;
    warnings.push({ code: WAVE_CLEANUP_WARNING.SCOPE_OUT_OF_DECLARED, branch, path: changed });
  }
  return warnings;
}

/**
 * #3003: split git's reported deletions into declared and undeclared.
 *
 * EXACT match after `normalizeScopePath` — the same normalizer both other path
 * comparisons in this file use, so a declared path and a git-reported path meet in the
 * same shape (`a\b` and `./a/b/` both become `a/b`).
 *
 * Deliberately NOT `declaredScopePrefix`. That helper returns `null` for a glob-leading
 * pattern meaning "matches everything", which is right for the ADVISORY it serves — a
 * false alarm there costs more than a miss — and exactly wrong for a GATE, where it would
 * let `["*.ts"]` disarm the guard. A glob here is simply a literal path that matches
 * nothing. Prefix matching is likewise refused: `["tests"]` must not authorize deleting
 * everything under tests/.
 *
 * Pure — no git, no IO. Returns the undeclared residue in the order git reported it.
 */
function partitionDeclaredDeletions(deletedPaths: unknown, declared: unknown): string[] {
  const allowed = new Set(
    (Array.isArray(declared) ? declared : [])
      .filter((p): p is string => typeof p === 'string')
      .map((p) => normalizeScopePath(p))
      .filter((p) => p.length > 0),
  );
  const undeclared: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(deletedPaths) ? deletedPaths : []) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeScopePath(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (allowed.has(normalized)) continue;
    undeclared.push(normalized);
  }
  return undeclared;
}

interface WaveCleanupEntryResult extends CleanupManifestEntry {
  status: string;
  reason: string | null;
  stderr: string;
  warnings: WaveCleanupWarning[];
}

interface WaveCleanupResult {
  ok: boolean;
  action: string;
  reason: string;
  entries: WaveCleanupEntryResult[];
  pending: CleanupManifestEntry[];
  warnings: WaveCleanupWarning[];
}

/** Resolve a path, reporting when both realpath attempts fail. The unresolved path is returned either way. */
function realpathOrSelf(target: string): { path: string; realpathFailed: boolean } {
  try {
    const resolved = fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
    return { path: resolved, realpathFailed: false };
  } catch {
    try {
      return { path: fs.realpathSync(target), realpathFailed: false };
    } catch {
      return { path: target, realpathFailed: true };
    }
  }
}

/** Path equality. Case and separator folding run only on win32. */
function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform !== 'win32') return false;
  const fold = (p: string) => p.replace(/\//g, '\\').toLowerCase();
  return fold(a) === fold(b);
}

/**
 * Build a linear-time collision predicate over the paths a merge writes: one
 * Set holds those paths plus every ancestor directory of them, another holds the
 * paths alone. An untracked path collides when it is a written path or an
 * ancestor directory of one (first Set), or when it sits inside a written path
 * (an ancestor of the untracked path is in the second Set). `foldCase` compares
 * case-folded, for a case-insensitive filesystem (`core.ignorecase`), where
 * untracked `N.txt` and a branch-added `n.txt` are one file to git. Two paths
 * collide when they are equal or one is an ancestor directory of the other
 * (untracked `d/x` against an added `d/y` does NOT collide; untracked `a`
 * against an added `a/b`, or `a/b` against an added `a`, does). Paths are
 * `/`-separated as git prints them.
 */
function createCollisionCheck(mergePaths: readonly string[], foldCase: boolean): (untracked: string) => boolean {
  // toLowerCase maps a word-final capital sigma to ς, which differs from σ
  // elsewhere in the same word; fold both to σ so `ΑΣ` meets `ασ`.
  const fold = (p: string): string => (foldCase ? p.toLowerCase().replace(/ς/g, 'σ') : p);
  const written = new Set<string>();
  const writtenOrDir = new Set<string>();
  for (const merged of mergePaths) {
    const key = fold(merged);
    written.add(key);
    writtenOrDir.add(key);
    for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) {
      writtenOrDir.add(key.slice(0, slash));
    }
  }
  return (untracked: string): boolean => {
    const key = fold(untracked);
    if (writtenOrDir.has(key)) return true;
    for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) {
      if (written.has(key.slice(0, slash))) return true;
    }
    return false;
  };
}

interface PrimaryStatusRecord {
  xy: string;
  path: string;
  /** Set when the index mode (`mI`) is 160000: the index holds a submodule here. */
  gitlink?: true;
}

// The pre-check reads one record per dirty, untracked or merge-written path, which
// overflows spawnSync's default buffer (ENOBUFS) on a large tree. Same cap as
// pristine-baseline's GIT_MAX_BUFFER_BYTES.
const PRECHECK_GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Parse `git status --porcelain=v2 -z` output into v1-style records (`xy` with a
 * space for "unmodified", `??` for untracked, `UU`-style for unmerged). Returns
 * null when it is not well-formed, which the caller treats as an unreadable
 * state.
 *
 * v2 is read because every v2 record starts with a type character (`1`, `2`,
 * `u`, `?`, `!`), never a space, so the seam's trim of stdout cannot eat part of
 * the first record the way it eats the leading space of a v1 ` M path`.
 *   `1 XY sub mH mI mW hH hI path`            (8 fields before the path)
 *   `2 XY sub mH mI mW hH hI Xscore path` NUL origPath   (9 fields)
 *   `u XY sub m1 m2 m3 mW h1 h2 h3 path`      (10 fields)
 *   `? path` / `! path`
 */
function parsePrimaryStatusZ(stdout: string): PrimaryStatusRecord[] | null {
  const tokens = stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  const afterFields = (token: string, fields: number): string | null => {
    let at = 0;
    for (let n = 0; n < fields; n += 1) {
      const space = token.indexOf(' ', at);
      if (space < 0) return null;
      at = space + 1;
    }
    return token.slice(at);
  };
  const toV1 = (xy: string): string => xy.replace(/\./g, ' ');
  const records: PrimaryStatusRecord[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const kind = token[0];
    // Headers such as `# stash 1` (status.showStash=true) are not path records.
    if (kind === '#') continue;
    if (token.length < 3 || token[1] !== ' ') return null;
    if (kind === '?') {
      records.push({ xy: '??', path: token.slice(2) });
    } else if (kind === '!') {
      // ignored entries are not asked for; skip defensively
    } else if (kind === '1' || kind === '2' || kind === 'u') {
      const xy = token.slice(2, 4);
      const fields = kind === '1' ? 8 : kind === '2' ? 9 : 10;
      const recordPath = afterFields(token, fields);
      if (xy.length !== 2 || token[4] !== ' ' || recordPath === null || recordPath === '') return null;
      const gitlink = token.split(' ', 5)[4] === '160000';
      records.push(gitlink ? { xy: toV1(xy), path: recordPath, gitlink } : { xy: toV1(xy), path: recordPath });
      // A rename/copy record is followed by its origin path as a bare token.
      if (kind === '2') i += 1;
    } else {
      return null;
    }
  }
  return records;
}

/**
 * Parse `git diff --name-status -z` output (status letter, then path, per
 * change). The first token is a status letter, so the seam's trim cannot eat a
 * leading space of a path. Returns null when it is not well-formed.
 */
function parseNameStatusZ(stdout: string): string[] | null {
  const tokens = stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  if (tokens.length % 2 !== 0) return null;
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    if (!/^[A-Z]$/.test(tokens[i]) || tokens[i + 1] === '') return null;
    paths.push(tokens[i + 1]);
  }
  return paths;
}

/**
 * Read `branch.<current>.mergeoptions` as far as it bears on the pre-check.
 * `autostash` is what the last `--autostash` / `--no-autostash` says, or null
 * when neither is there. Returns null when the pre-check must step aside: a
 * failed read, or an option it does not model (quoting, a strategy or strategy
 * option, an abbreviated autostash flag). Other options are ignored.
 */
function readMergeOptions(read: (args: string[]) => GitResult): { autostash: boolean | null } | null {
  // git exits 1 for "detached HEAD" and for "key not set"; anything else is a failed read.
  const unset = (result: GitResult): boolean => result.exitCode === 1 && !result.timedOut && !result.signal;
  // Not `--short`: with a tag of the same name it prints `heads/<name>`.
  const head = read(['symbolic-ref', '--quiet', 'HEAD']);
  if (!gitResultOk(head) && !unset(head)) return null;
  // git itself reads `branch.HEAD.mergeoptions` on a detached HEAD.
  const current = gitResultOk(head) ? (head.stdout || '').trim().replace(/^refs\/heads\//, '') : 'HEAD';
  const options = read(['config', '--get', `branch.${current}.mergeoptions`]);
  if (unset(options)) return { autostash: null };
  if (!gitResultOk(options)) return null;

  const value = options.stdout || '';
  if (/["'\\]/.test(value)) return null;
  let autostash: boolean | null = null;
  for (const option of value.split(/\s+/)) {
    if (option === '--autostash') autostash = true;
    else if (option === '--no-autostash') autostash = false;
    // git accepts any unambiguous prefix, from `--au` / `--no-au` on.
    else if (/^-[sX]|^--strategy/.test(option)) return null;
    else if (['--autostash', '--no-autostash'].some((full) => full.startsWith(option) && option.length >= full.indexOf('au') + 2)) return null;
  }
  return { autostash };
}

/**
 * #6917: decide, from read-only git calls, whether git will refuse to merge
 * `branch` into the primary checkout over the primary's uncommitted state.
 * Returns the refusal text naming each clause and its paths, or null when the
 * merge may proceed. NEVER writes the index, the working tree or the stash
 * (`merge-tree --write-tree` only adds objects to the object database).
 *
 * Any failed read (old git, failed status, malformed output) or unmodelled
 * merge option returns null, so the merge runs as before. An already merged
 * branch lifts the staged, unstaged and untracked clauses; autostash lifts
 * staged and unstaged only; neither lifts unmerged paths. The working-tree state of a submodule (index mode 160000) is
 * never "unstaged" here: git merges over it.
 */
function primaryMergeRefusal(execGit: ExecGitFn, repoRoot: string, branch: string): string | null {
  const read = (args: string[]): GitResult =>
    execGit(args, { cwd: repoRoot, maxBuffer: PRECHECK_GIT_MAX_BUFFER_BYTES });
  const ancestor = read(['merge-base', '--is-ancestor', branch, 'HEAD']);
  const alreadyMerged = !!ancestor && !ancestor.timedOut && !ancestor.signal && ancestor.exitCode === 0;

  // Autostash (merge.autostash=true, overridden by `--autostash` /
  // `--no-autostash` in the current branch's mergeOptions): git stashes the
  // primary's staged and unstaged dirt, merges, and reapplies it, so those
  // clauses do not apply. Unmerged paths and untracked collisions are still
  // refused by git, so those clauses stay.
  const mergeOptions = readMergeOptions(read);
  if (mergeOptions === null) return null;
  const autostashRead = read(['config', '--type=bool', '--get', 'merge.autostash']);
  const configured = !!autostashRead && autostashRead.exitCode === 0 && (autostashRead.stdout || '').trim() === 'true';
  const autostash = mergeOptions.autostash ?? configured;

  // The exact set of paths the merge writes: the diff between HEAD and the tree
  // merge-tree would produce. Exit 1 is a conflicted merge, which still prints
  // the tree id on line 1; exit 0 is clean. Any other exit is an unusable read.
  // An already-merged branch writes nothing, so the set is empty and unread.
  let mergePaths: string[] = [];
  if (!alreadyMerged) {
    const mergeTree = read(['merge-tree', '--write-tree', 'HEAD', branch]);
    if (!mergeTree || mergeTree.timedOut || mergeTree.signal) return null;
    if (mergeTree.exitCode !== 0 && mergeTree.exitCode !== 1) return null;
    const tree = (mergeTree.stdout || '').split('\n')[0].trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree)) return null;

    const diff = read(['diff', '--no-renames', '--name-status', '-z', 'HEAD', tree]);
    if (!gitResultOk(diff)) return null;
    const parsed = parseNameStatusZ(diff.stdout || '');
    if (parsed === null) return null;
    mergePaths = parsed;
  }
  const mergeSet = new Set(mergePaths);

  // core.ignorecase true (read as a bool, so yes/on/1 count; exit 0, stdout
  // "true") marks a case-insensitive filesystem, where untracked `N.txt` and a
  // branch-added `n.txt` are one file.
  const ignoreCase = read(['config', '--type=bool', '--get', 'core.ignorecase']);
  const foldCase = !!ignoreCase && ignoreCase.exitCode === 0 && (ignoreCase.stdout || '').trim() === 'true';
  const collides = createCollisionCheck(mergePaths, foldCase);

  const status = read(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames']);
  if (!gitResultOk(status)) return null;
  const records = parsePrimaryStatusZ(status.stdout || '');
  if (records === null) return null;

  const UNMERGED_XY = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  const staged: string[] = [];
  const unmerged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  const dirtyApplies = !alreadyMerged && !autostash;
  for (const { xy, path: recordPath, gitlink } of records) {
    if (xy === '??') {
      if (!alreadyMerged && collides(recordPath)) untracked.push(recordPath);
    } else if (UNMERGED_XY.has(xy)) {
      unmerged.push(recordPath);
    } else if (!dirtyApplies) {
      continue;
    } else if (xy[0] !== ' ' && xy[0] !== '!') {
      staged.push(recordPath);
    } else if (!gitlink && xy[1] !== ' ' && xy[1] !== '!' && xy[1] !== 'D' && mergeSet.has(recordPath)) {
      // A worktree deletion (` D`) of a path the branch modifies is not refused:
      // git merges it.
      unstaged.push(recordPath);
    }
  }

  const clauses: string[] = [];
  if (staged.length > 0) clauses.push(`staged changes in the primary checkout: ${staged.join(', ')}`);
  if (unmerged.length > 0) clauses.push(`unmerged paths in the primary checkout: ${unmerged.join(', ')}`);
  if (unstaged.length > 0) clauses.push(`unstaged changes on paths the branch changes: ${unstaged.join(', ')}`);
  if (untracked.length > 0) clauses.push(`untracked files at paths the branch adds: ${untracked.join(', ')}`);
  if (clauses.length === 0) return null;
  return `merge not attempted: git would refuse it over the primary checkout's uncommitted state (checked before git ran; the primary was not touched) — ${clauses.join('; ')}`;
}

function executeWorktreeWaveCleanupPlan(plan: WaveCleanupPlan | null, deps: WorktreeDeps = {}): WaveCleanupResult {
  const execGit = deps.execGit || execGitDefault;
  const entries = Array.isArray(plan?.entries) ? plan.entries : [];
  if (!plan || plan.action !== 'cleanup_wave') {
    return {
      ok: false,
      action: plan ? plan.action : 'skip',
      reason: plan ? (plan.reason || 'missing_entries') : 'missing_plan',
      entries: [],
      pending: entries,
      warnings: [],
    };
  }

  if (entries.length === 0) {
    // Reached only through the explicit opt-in (`cleanup-wave --allow-empty`): the manifest records
    // no worktree, so there is nothing to merge or remove.
    return {
      ok: true,
      action: 'cleanup_wave',
      reason: plan.reason || 'empty_manifest',
      entries: [],
      pending: [],
      warnings: [],
    };
  }

  const results: WaveCleanupEntryResult[] = [];
  const pending: CleanupManifestEntry[] = [];
  const allWarnings: WaveCleanupWarning[] = [];
  let ok = true;

  // #4415: two questions, two sources, each asked only what it can actually prove.
  //
  //   IDENTITY  — "is the checkout registered at this path the branch the manifest
  //               names?" — comes from `git worktree list --porcelain`.
  //   REMOVAL   — "is the directory actually gone, as opposed to unreadable?" —
  //               comes from `statSync`'s errno.
  //
  // Neither source can answer the other's question, and both mistakes have been
  // measured rather than reasoned about:
  //
  // 1. An earlier cut inferred removal from `fs.existsSync` returning false and,
  //    with no checkout left to read, fell back to `refs/heads/<branch>` for
  //    identity. Git never loses the binding: after `rm -rf` it still prints
  //    `worktree <path>` + `branch refs/heads/<branch>`. The ref fallback weakened
  //    identity from "the checkout registered here is on this branch" to "a branch
  //    by this name exists", which let a foreign sibling branch through the gate.
  //
  // 2. `prunable` is NOT a removal test. Measured: with a parent directory at mode
  //    000, git emits `prunable gitdir file points to non-existent location` for a
  //    checkout that is still there — it cannot traverse the parent, so it reports
  //    the gitdir file as missing. Accepting `prunable` as "removed" would merge
  //    over uncommitted work in an unreadable worktree, which is the very thing the
  //    dirty check exists to refuse. `statSync` separates them: ENOENT is gone,
  //    EACCES/EIO is unreadable.
  //
  // The identity read is a SNAPSHOT taken before the loop, and that is load-bearing:
  // `git worktree prune` is repository-wide, so the first absent entry's teardown
  // clears EVERY stale registration, including those of entries not yet evaluated.
  // Measured: two removed worktrees, one `prune`, and both registrations are gone.
  // Reading the list per entry would therefore merge the first harness-removed
  // worktree of a wave and block the rest as `branch_mismatch` — worse than the bug
  // this PR fixes, since a wave of parallel executors is the normal case.
  //
  // Captured LAZILY, on the first entry that actually needs identity, and reused for
  // the rest of the wave. Laziness is what keeps the read off the happy path — a wave
  // whose worktrees are all present never spends the subprocess — and it is still
  // early enough to be a true pre-prune snapshot, because every teardown that prunes
  // consults this predicate first.
  let worktreeListSnapshot: WorktreeListResult | null = null;
  const snapshotWorktreeList = (): WorktreeListResult => {
    if (!worktreeListSnapshot) {
      try {
        worktreeListSnapshot = readWorktreeList(plan.repoRoot, { execGit });
      } catch {
        worktreeListSnapshot = { ok: false, reason: 'git_list_failed', porcelain: '', entries: [] };
      }
    }
    return worktreeListSnapshot;
  };
  const resolveAgainstRepoRoot = (worktreePath: string): string => path.resolve(plan.repoRoot, worktreePath);
  const findRegistered = (listed: WorktreeListResult, target: string): WorktreeEntry | undefined => {
    if (!listed.ok) return undefined;
    const exact = listed.entries.find((listedEntry) => samePath(resolveAgainstRepoRoot(listedEntry.path), target));
    if (exact) return exact;
    const realTarget = realpathOrSelf(target);
    return listed.entries.find((listedEntry) => {
      const resolved = resolveAgainstRepoRoot(listedEntry.path);
      if (samePath(resolved, realTarget.path)) return true;
      const realResolved = realpathOrSelf(resolved);
      if (realResolved.realpathFailed || realTarget.realpathFailed) return false;
      return samePath(realResolved.path, realTarget.path);
    });
  };

  // `worktree_path` comes from the manifest verbatim and may be relative, while the
  // porcelain always reports absolute paths; git resolves the manifest form against
  // repoRoot (every call passes `-C <path>` with `cwd: plan.repoRoot`), so match it
  // the same way.
  const registeredFor = (worktreePath: string): WorktreeEntry | undefined => {
    const target = resolveAgainstRepoRoot(worktreePath);
    const fromSnapshot = findRegistered(snapshotWorktreeList(), target);
    if (fromSnapshot) return fromSnapshot;
    // Absent from the snapshot: it may have been registered after the wave began.
    // A list that cannot be read yields no entry, which blocks — the fail-safe way.
    try {
      return findRegistered(readWorktreeList(plan.repoRoot, { execGit }), target);
    } catch {
      return undefined;
    }
  };

  const statSyncRaw = deps.statSync || fs.statSync;
  // Only ENOENT is removal. A path that stats successfully is present; any other
  // errno means it could not be read, and an unreadable checkout blocked before
  // this PR and must keep blocking.
  const confirmedGone = (worktreePath: string): boolean => {
    try {
      statSyncRaw(resolveAgainstRepoRoot(worktreePath));
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
  };

  // Carries git's `prunable` reason for the most recent acceptance, so the
  // warning below can quote git rather than paraphrase it. Set only on the
  // accepting call; callers that reject never read it.
  let lastAcceptedPrunableReason: string | null = null;
  const absentAndIdentified = (worktreePath: string, branch: string): boolean => {
    const registered = registeredFor(worktreePath);
    if (!registered || registered.branch !== branch) return false;
    if (!confirmedGone(worktreePath)) return false;
    lastAcceptedPrunableReason = registered.prunable;
    return true;
  };

  /**
   * #4415 (maintainer review round 3): record that an entry took the absent path.
   *
   * Two Medium findings close here together. This code cannot distinguish "the
   * harness cleanly removed a finished executor" from "an operator or an external
   * process removed this path" — both leave git's registration intact and both
   * stat ENOENT. Before the absent path existed, every anomalous absence blocked
   * loudly; accepting the routine case silently would have removed that signal
   * from the case that is not routine, reporting `merged_removed`/`ok`
   * indistinguishably from an ordinary merge. The module already carries an
   * advisory channel for a materially less risky condition (scope conformance) a
   * few lines below, so withholding one here was inconsistent with its own
   * pattern.
   *
   * It also gives `WorktreeEntry.prunable` its consumer. The field was parsed and
   * documented as "worth surfacing to an operator" and then never read — dead
   * weight, and its bare-marker test asserted an outcome driven by other code.
   * Quoting git's own reason here is what that parsing was for.
   */
  const noteAcceptedAbsent = (result: WaveCleanupEntryResult, entry: CleanupManifestEntry): void => {
    // The parser normalises a bare `prunable` line to the literal 'prunable' so the
    // field stays truthy either way. That sentinel is the marker echoed back, not a
    // reason, so it is reported as "no reason given" rather than quoted at an
    // operator as though git had said something.
    const reason = lastAcceptedPrunableReason === 'prunable' ? null : lastAcceptedPrunableReason;
    const warning: WaveCleanupWarning = {
      code: WAVE_CLEANUP_WARNING.ACCEPTED_ABSENT_WORKTREE,
      branch: entry.branch,
      path: entry.worktree_path,
      detail: reason,
    };
    result.warnings.push(warning);
    allWarnings.push(warning);
  };

  // #6512 (ADR-5812 decision 8): a third state besides present and absent. The folder
  // exists as a real directory with no `.git` entry, so `git -C <folder>` walks up and
  // reads the ENCLOSING repository (usually the main checkout) instead of failing.
  // `lacksGitEntry` is asked before every in-folder git read; `halfRemoved` additionally
  // needs git's pre-prune registration to bind the path to the entry's branch.
  const lstatSafeWave = deps.lstatSafe || defaultLstatSafe;
  const lacksGitEntry = (worktreePath: string): boolean => {
    const resolved = resolveAgainstRepoRoot(worktreePath);
    return lstatSafeWave(resolved) !== null && dotGitConfirmedAbsent(path.join(resolved, '.git'), lstatSafeWave);
  };
  const halfRemoved = (worktreePath: string, branch: string): boolean => {
    const resolved = resolveAgainstRepoRoot(worktreePath);
    const stat = lstatSafeWave(resolved);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return false;
    if (!dotGitConfirmedAbsent(path.join(resolved, '.git'), lstatSafeWave)) return false;
    const registered = registeredFor(worktreePath);
    if (!registered || registered.branch !== branch) return false;
    lastAcceptedPrunableReason = registered.prunable;
    return true;
  };
  const noteAcceptedHalfRemoved = (result: WaveCleanupEntryResult, entry: CleanupManifestEntry): void => {
    const warning: WaveCleanupWarning = {
      code: WAVE_CLEANUP_WARNING.ACCEPTED_HALF_REMOVED_WORKTREE,
      branch: entry.branch,
      path: entry.worktree_path,
      detail: lastAcceptedPrunableReason === 'prunable' ? null : lastAcceptedPrunableReason,
    };
    result.warnings.push(warning);
    allWarnings.push(warning);
  };

  // #2852: every per-entry failure site marks the SAME shape — status='blocked',
  // a reason code, the captured stderr, push to results, flip the overall `ok`
  // flag — and then either `continue` (isolate, the default) or, for the one
  // repo-level-failure carve-out, `break`. Factored out so the 8 call sites below
  // don't repeat the assembly; each site still owns its own control-flow decision.
  function blockEntry(result: WaveCleanupEntryResult, reason: string, stderr: string): void {
    result.status = 'blocked';
    result.reason = reason;
    result.stderr = stderr;
    results.push(result);
    ok = false;
  }

  // #6512 (ADR-5812 decision 8): teardown of a half-removed worktree after its branch
  // merged. False means the entry was blocked here (folder and branch kept).
  const teardownHalfRemoved = (result: WaveCleanupEntryResult, entry: CleanupManifestEntry): boolean => {
    const removal = removeHalfRemovedWorktree(plan.repoRoot, entry.worktree_path, entry.branch, deps);
    if (!removal.ok) {
      blockEntry(result, removal.reason, removal.stderr);
      return false;
    }
    if (!confirmedGone(entry.worktree_path)) {
      blockEntry(result, 'worktree_remove_failed', `worktree ${entry.worktree_path} still exists after its removal; refusing to prune or delete its branch`);
      return false;
    }
    const prune = execGit(['worktree', 'prune'], { cwd: plan.repoRoot });
    if (!gitResultOk(prune)) {
      blockEntry(result, 'worktree_remove_failed', prune?.stderr || '');
      return false;
    }
    noteAcceptedHalfRemoved(result, entry);
    return true;
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const result: WaveCleanupEntryResult = {
      ...entry,
      status: 'pending',
      reason: null,
      stderr: '',
      warnings: [],
    };

    // #4415: the harness may have already removed this worktree. Claude Code
    // removes a subagent's worktree the moment the subagent finishes with a
    // clean tree, and an executor that committed everything — SUMMARY.md
    // included, under `commit_docs: true` — is exactly that case, so by wave
    // cleanup the directory is routinely gone while the branch it left behind
    // is intact and mergeable.
    //
    // `git -C <gone> rev-parse` fails, and that failure was indistinguishable
    // from a genuine mismatch, so the entry blocked as `branch_mismatch` and
    // nothing merged. Disambiguate at the point of failure rather than ahead of
    // it: a SUCCESSFUL read still decides identity exactly as before (a present
    // worktree on the wrong branch blocks, unchanged), and only a FAILED read
    // asks git and the filesystem why.
    let worktreeAbsent = false;
    // #6512 (ADR-5812 decision 8): a folder without a `.git` entry is never read with
    // `git -C` (it would answer for the enclosing repository). Half-removed and
    // registered to this branch: identity comes from the registration alone. Anything
    // else is the unchanged mismatch block.
    let worktreeHalfRemoved = false;
    const noGitEntry = lacksGitEntry(entry.worktree_path);
    if (noGitEntry) {
      if (!halfRemoved(entry.worktree_path, entry.branch)) {
        blockEntry(result, 'branch_mismatch', '');
        continue; // #2852: isolate
      }
      worktreeHalfRemoved = true;
    }
    const branchCheck = noGitEntry
      ? undefined
      : execGit(['-C', entry.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: plan.repoRoot });
    // #4853: record merge evidence in the manifest before tearing down the
    // worktree and branch so a subsequent retry can distinguish an already-merged
    // entry from one that never existed or was deleted without merging.
    if (typeof deps.onEntryMerged === 'function') {
      deps.onEntryMerged(entry);
    }

    if (worktreeHalfRemoved) {
      // Identified above; no in-folder read ran.
    } else if (!gitResultOk(branchCheck)) {
      // The in-worktree read failed. Ask git WHY, instead of asking the
      // filesystem WHETHER: identity is still on record in the porcelain output,
      // so the #3677 swap control keeps its teeth here rather than degrading to
      // "some branch by this name exists".
      //
      // Blocked unless git still binds this path to the branch the manifest names
      // AND the directory is confirmed gone (ENOENT), OR the manifest itself
      // already recorded `merged: true` for this entry on an earlier cleanup pass
      // and the path, registration, and branch ref are now all gone (resumable
      // retry). Without `merged: true`, a missing path + registration + branch
      // (e.g. a wrong agent id or a manually deleted branch) has no evidence of
      // being merged and must block as `branch_mismatch`, keeping the manifest.
      if (entry.merged === true) {
        const currentList = snapshotWorktreeList();
        if (currentList.ok && !findRegistered(currentList, resolveAgainstRepoRoot(entry.worktree_path)) &&
            !currentList.entries.some((listed) => listed.branch === entry.branch) &&
            confirmedGone(entry.worktree_path)) {
          const ref = execGit(['show-ref', '--verify', '--quiet', `refs/heads/${entry.branch}`], { cwd: plan.repoRoot });
          if (ref.exitCode === 1 && !ref.timedOut && !ref.error) {
            result.status = 'merged_removed';
            result.reason = 'already_clean';
            results.push(result);
            continue;
          }
        }
      }
      if (!absentAndIdentified(entry.worktree_path, entry.branch)) {
        blockEntry(result, 'branch_mismatch', branchCheck?.stderr || '');
        // #2852: isolate — this entry's problem does not touch repoRoot's git state,
        // so every remaining entry is still independently evaluated.
        continue;
      }
      worktreeAbsent = true;
      noteAcceptedAbsent(result, entry);
    } else if (branchCheck?.stdout.trim() !== entry.branch) {
      blockEntry(result, 'branch_mismatch', branchCheck?.stderr || '');
      continue; // #2852: isolate
    }

    const mergeBase = execGit(['merge-base', 'HEAD', entry.branch], { cwd: plan.repoRoot });
    const allowedBases = Array.isArray(entry.allowed_bases) && entry.allowed_bases.length > 0
      ? entry.allowed_bases
      : [entry.expected_base];
    if (!gitResultOk(mergeBase) || !allowedBases.includes(mergeBase.stdout.trim())) {
      blockEntry(result, 'base_mismatch', mergeBase?.stderr || '');
      continue; // #2852: isolate
    }

    const deletions = execGit(['diff', '--diff-filter=D', '--name-only', `HEAD...${entry.branch}`], { cwd: plan.repoRoot });
    if (!gitResultOk(deletions)) {
      blockEntry(result, 'deletion_check_failed', deletions?.stderr || '');
      continue; // #2852: isolate
    }
    if (deletions.stdout) {
      // #3003: a deletion the PLAN declared is authorized; anything else still blocks.
      // Only a SUCCESSFUL check reaches here — a failed one blocked above on its own
      // reason, so a broken check can never be filtered into a pass.
      //
      // The block detail carries ONLY the undeclared residue. Listing declared paths
      // there would misdirect the operator toward paths that were fine.
      const undeclaredDeletions = partitionDeclaredDeletions(
        deletions.stdout.split('\n'),
        entry.declared_deletions,
      );
      if (undeclaredDeletions.length > 0) {
        blockEntry(result, 'branch_contains_deletions', undeclaredDeletions.join('\n'));
        continue; // #2852: isolate
      }
    }

    // #2596: advisory scope conformance — does the branch's ACTUAL committed
    // diff stay inside the scope the plan declared? Gated on a declared scope
    // being present: with nothing declared there is nothing to compare, so no
    // git subprocess is spent at all (and every pre-#2596 fixture, none of
    // which declares one, issues exactly the git calls it always did).
    //
    // ADVISORY ONLY. Unlike the deletions check above, a finding here does NOT
    // call blockEntry and does NOT touch `ok` — the merge proceeds. Promotion
    // to a hard gate is a separate, disclosed change.
    // #3003: a declared deletion is in scope by construction — `git diff --name-only`
    // includes deleted paths, so without accounting for the declaration, authorizing a
    // deletion would immediately warn that the same path is out of declared scope.
    //
    // It is SUBTRACTED from the findings rather than UNIONED into the declared scope,
    // and the difference is not cosmetic. `planWaveScopeConformance` reads its scope
    // list with prefix-and-glob semantics, so unioning would silently hand
    // `declared_deletions` a second, WIDER matching rule than the gate gives it:
    // `["*.md"]` (inert at the gate) would yield a null prefix meaning "matches
    // everything" and mute the advisory entirely, and `["src"]` would mute all of
    // `src/`. One field with two matching rules is a trap. Subtracting keeps the
    // field exact-match-only on every surface it touches.
    //
    // Gating stays on `files_modified` alone for the same reason: a plan that declares
    // only deletions has still declared no modification scope, so the advisory stays
    // exactly as silent as it was before this change instead of warning on every
    // modified path.
    const declaredFiles = Array.isArray(entry.files_modified) ? entry.files_modified : [];
    if (declaredFiles.length > 0) {
      const scopeDiff = execGit(['diff', '--name-only', `HEAD...${entry.branch}`], { cwd: plan.repoRoot });
      const scopeWarnings: WaveCleanupWarning[] = !gitResultOk(scopeDiff)
        // A broken advisory must never become a gate: record that conformance
        // is unknown rather than blocking (or, worse, silently passing).
        ? [{ code: WAVE_CLEANUP_WARNING.SCOPE_CHECK_UNAVAILABLE, branch: entry.branch, path: null }]
        : planWaveScopeConformance((scopeDiff.stdout || '').split('\n'), declaredFiles, entry.branch)
          // A path-less warning (SCOPE_CHECK_UNAVAILABLE) is never subtracted.
          .filter((w) => w.path === null
            || partitionDeclaredDeletions([w.path], entry.declared_deletions).length > 0);
      result.warnings.push(...scopeWarnings);
      allWarnings.push(...scopeWarnings);
    }

    // #4415: both steps below read the worktree directory. The rescue exists to
    // save work the executor left UNCOMMITTED; the dirty check exists to refuse
    // to merge over it. Against an absent path they fail differently, and only
    // one of them is loud: the default SUMMARY finder catches the unreadable
    // directory and simply returns no files, while `git -C <gone> status` errors
    // — and THAT is what surfaced as `worktree_dirty`, a block with nothing
    // merged. (Corrected in Codex review round 2: an earlier version of this
    // comment claimed both reads error.)
    //
    // The harness removes a worktree only when its tree is clean, so in the case
    // this fix targets there is genuinely nothing to rescue. That is a property
    // of the harness, NOT something checked here: this code cannot tell who
    // removed the directory, and a forced or manual `rm -rf` of a DIRTY worktree
    // would already have destroyed an uncommitted SUMMARY before cleanup ran.
    // What is claimed is only the narrow thing true either way — a missing
    // source cannot be read, so skipping the read loses nothing that still
    // exists. (Codex review round 1.)
    // #6512: the `.git` entry may have been removed after the branch read above (the
    // harness runs while the gauntlet does). Ask again before the in-folder reads below.
    if (!worktreeAbsent && !worktreeHalfRemoved && lacksGitEntry(entry.worktree_path)) {
      if (!halfRemoved(entry.worktree_path, entry.branch)) {
        blockEntry(result, 'worktree_dirty', `worktree ${entry.worktree_path} lost its .git entry and is not registered to ${entry.branch}; refusing to read it`);
        continue; // #2852: isolate
      }
      worktreeHalfRemoved = true;
    }
    if (!worktreeAbsent && !worktreeHalfRemoved) {
      // Safety net: rescue uncommitted SUMMARY.md artifacts before the dirty check.
      // The executor leaves <quick_id>-SUMMARY.md uncommitted by contract — the
      // orchestrator commits it.  Mirrors quick.md shell fallback (#2296, #2070, #2838, #3804).
      //
      // Destructured in place, not hoisted: every path that reaches the consumer
      // below has already run this line. (An earlier cut hoisted it on the
      // reasoning that the nested block created another route in; Codex review
      // round 2 showed that is not so — flipping `worktreeAbsent` SKIPS the
      // consumer rather than reaching it unassigned.)
      const { rescuedRelPaths, failures: rescueFailures } = rescueSummaryArtifacts(entry.worktree_path, plan.repoRoot, deps);
      if (rescueFailures.length > 0) {
        blockEntry(result, 'summary_rescue_failed', rescueFailures.map((f) => `${f.relPath}: ${f.error}`).join('; '));
        continue; // #2852: isolate
      }

      const worktreeStatus = execGit(['-C', entry.worktree_path, 'status', '--porcelain', '--untracked-files=all'], { cwd: plan.repoRoot });
      if (!gitResultOk(worktreeStatus)) {
        // #4415 (Codex review round 1): the harness can remove the worktree
        // between the branch read and here — while the repoRoot-side base,
        // deletion and scope checks run. `worktreeAbsent` records what was true
        // at IDENTIFICATION time, not now, so without this a mid-entry removal
        // failed `status` and blocked `worktree_dirty` with nothing merged: the
        // same bug as the branch read, one window later. Same disambiguation,
        // applied at the same point — the read failed, so ask why.
        //
        // Deliberately NOT extended to a rescue FAILURE above: a copy that
        // errored part-way can mean an uncommitted SUMMARY was genuinely lost,
        // and that must keep blocking. A rescue that simply finds nothing to
        // copy reports no failure and falls through to here.
        //
        // Identity was already established by the successful branch read above, so
        // the question here is only staleness — but it is asked of git, on the same
        // terms as the identification site, because a `status` failure is no more
        // self-explaining than a `rev-parse` failure was.
        if (!absentAndIdentified(entry.worktree_path, entry.branch)) {
          blockEntry(result, 'worktree_dirty', worktreeStatus?.stderr || '');
          continue; // #2852: isolate
        }
        worktreeAbsent = true;
        noteAcceptedAbsent(result, entry);
      }
      if (!worktreeAbsent) {
        // Filter rescued SUMMARY paths out of the porcelain output before deciding dirty.
        // A line like "?? .planning/q1-SUMMARY.md" should not block when the SUMMARY
        // has already been rescued into the main tree.
        const dirtyLines = (worktreeStatus.stdout || '')
          .split('\n')
          .filter((line) => {
            if (!line.trim()) return false;
            // porcelain v1 format: "XY path" (3-char prefix + space + path)
            const filePath = line.slice(3).trim();
            return !rescuedRelPaths.has(filePath);
          });
        if (dirtyLines.length > 0) {
          blockEntry(result, 'worktree_dirty', dirtyLines.join('\n'));
          continue; // #2852: isolate
        }
      }
    }

    // #6917: read the PRIMARY's own uncommitted state before git is asked to
    // merge into it. A merge git refuses over that state may already have
    // started touching the tree, and its rollback is not atomic. Refuse here, in
    // our own code, with no git write. A failed read falls through to the merge
    // as before.
    const primaryRefusal = primaryMergeRefusal(execGit, plan.repoRoot, entry.branch);
    if (primaryRefusal !== null) {
      blockEntry(result, 'merge_failed', primaryRefusal);
      continue; // #2852: isolate — nothing in repoRoot was touched
    }

    // #4721: the merge runs user hooks, so it carries its own budget — see
    // DEFAULT_MERGE_TIMEOUT_MS. Every other call in this gauntlet keeps the
    // module default.
    const mergeTimeoutMs = deps.mergeTimeoutMs ?? DEFAULT_MERGE_TIMEOUT_MS;
    const merge = execGit(
      ['merge', entry.branch, '--no-ff', '--no-edit', '-m', `chore: merge executor worktree (${entry.branch})`],
      { cwd: plan.repoRoot, timeout: mergeTimeoutMs },
    );
    if (!gitResultOk(merge)) {
      if (merge?.timedOut) {
        // #4721: say "timeout" when it was one. The captured output is whatever
        // the hook printed before git was killed, which read as a git error under
        // the old `merge_failed` label and made a healthy executor branch look
        // broken. The hook itself is a child of the killed git process and may
        // still be running.
        const partial = (merge.stderr || merge.stdout || '').trim();
        blockEntry(
          result,
          'merge_timed_out',
          `git merge did not finish within ${mergeTimeoutMs} ms and was killed (a merge hook such as pre-merge-commit may still be running; raise deps.mergeTimeoutMs or shorten the hook)${partial ? `; output before the kill: ${partial}` : ''}`,
        );
      } else {
        blockEntry(result, 'merge_failed', merge?.stderr || merge?.stdout || '');
      }
      // #2852: a failed --no-ff merge MIGHT leave repoRoot itself mid-merge
      // (MERGE_HEAD set, conflict markers in the tree) — unlike every other block
      // reason above, that specific state is NOT scoped to this one entry: a second
      // `git merge` cannot even start while one is in progress, so every remaining
      // entry would be corrupted by it. But git also refuses many merges WITHOUT ever
      // entering a merge state (e.g. "your local changes would be overwritten by
      // merge") — in that case repoRoot's tree was never touched and this failure is
      // scoped to this entry, same as everything else. Attempt the abort as a
      // best-effort cleanup, then check repoRoot's ACTUAL state directly — not
      // `git merge --abort`'s own exit code, which fails "There is no merge to abort"
      // in the safe case too and would misclassify it as unrecoverable (caught in
      // review). Only a repo genuinely still mid-merge afterward legitimately halts
      // the rest of the wave (the brief's "infrastructure-level failure" carve-out).
      execGit(['merge', '--abort'], { cwd: plan.repoRoot });
      if (repoRootStillMidMerge(execGit, plan.repoRoot)) {
        pending.push(...entries.slice(i + 1));
        break;
      }
      // #4721: "no MERGE_HEAD" is not "tree never touched". A merge killed while
      // its pre-merge-commit hook ran has already written the merged tree into
      // repoRoot's index (and set ORIG_HEAD) but never got to write MERGE_HEAD,
      // so the #2852 check above reads it as clean while the executor's whole
      // diff sits staged against the old HEAD. `git merge --abort` cannot see
      // that state either. Left alone, the next `git merge` in this wave would
      // refuse ("your local changes would be overwritten") or, worse, an
      // orchestrator that trusts the block reason and commits from repoRoot
      // squashes the executor's history into one parent. Restore it; if that
      // cannot be verified, halt the wave exactly as the mid-merge case does.
      //
      // ONLY when git was KILLED — at its budget, or by a signal from outside.
      // A merge git REFUSED (no MERGE_HEAD either) leaves the index exactly as
      // it found it when git's own rollback succeeds — and a refusal over the
      // primary's own uncommitted state of a shape the pre-check knows (staged,
      // unmerged, unstaged on a branch path, untracked at a branch-added path) is
      // decided BEFORE git runs when its reads succeed (#6917,
      // primaryMergeRefusal above), so git never starts the merge and never rolls
      // anything back. A shape it does not model (for example core.ignorecase=false
      // on a case-insensitive filesystem) or a failed read (AC4, e.g. git older
      // than 2.38) still reaches git, and git's own rollback applies.
      // Unseen, merging as before: tracked file replaced by an empty directory, assume-unchanged
      // or skip-worktree edits, untracked nested repository, a staged submodule bump as the only
      // change under autostash. Also: a custom merge driver runs once
      // more in the pre-check. Rare false refusals: a branch add over a file outside the sparse
      // cone; a staged submodule change with `ignore=all`.
      // "Your local changes would be overwritten" is precisely the refusal a
      // pre-existing dirty index earns, so on that path anything staged is the
      // operator's own work and must not be touched (caught in review). A kill is the one shape that stages a tree git never finished
      // with, and an external SIGTERM produces the same state as the timeout
      // without `timedOut` (caught in review too). The seam normalizes a
      // signal death to exitCode 1 and carries the signal alongside, so the
      // signal — never the exit code — is the tell; a refused merge has none.
      const mergeKilled = !!merge?.timedOut || !!merge?.signal;
      if (mergeKilled) {
        const residue = restoreMergeResidue(execGit, plan.repoRoot, entry.branch);
        result.warnings.push(...residue.warnings);
        allWarnings.push(...residue.warnings);
        if (residue.halt) {
          pending.push(...entries.slice(i + 1));
          break;
        }
      }
      continue; // #2852: isolate — repoRoot is not (or no longer) mid-merge
    }

    // #4853: record merge evidence in the manifest before tearing down the
    // worktree and branch so a subsequent retry can distinguish an already-merged
    // entry from one that never existed or was deleted without merging.
    if (typeof deps.onEntryMerged === 'function') {
      deps.onEntryMerged(entry);
    }

    if (worktreeHalfRemoved) {
      // #6512: never `worktree remove` (it refuses a folder with no `.git` entry); the
      // content checks, the guarded removal, the prune and the warning all live in the
      // shared teardown.
      if (!teardownHalfRemoved(result, entry)) continue; // #2852: isolate — the merge already landed
    } else if (worktreeAbsent) {
      // #4415 (Codex review round 2): this entry was accepted WITHOUT the rescue
      // and dirty checks, on the evidence that it had no checkout. Never issue
      // `worktree remove --force` for it. If a registered checkout has since
      // reappeared at that path — recreated between the checks and here — a
      // forced removal would delete contents that never passed either check,
      // which is strictly worse than the bug this PR fixes.
      //
      // Re-confirm absence immediately before tearing down (maintainer review,
      // Major). Presence was classified once, at identification, and everything
      // between then and here — the base, deletion and scope gates, and the merge
      // itself — is a window in which a worktree can reappear. "Prune only" was
      // offered as sufficient on its own, on the argument that prune leaves a live
      // checkout alone and the `branch -D` below would then fail visibly. That
      // argument holds only while prune's own staleness check is not fooled by the
      // same filesystem-visibility gap that produced the false absence one call
      // earlier. If it is, prune clears the admin entry, `branch -D` then SUCCEEDS,
      // and a live, unreviewed, un-rescued worktree loses its branch — destroying
      // state, where the pre-fix bug only ever blocked. That asymmetry is why this
      // check is worth a `statSync`: the failure it prevents is unrecoverable, and
      // the check costs no subprocess.
      if (!confirmedGone(entry.worktree_path)) {
        blockEntry(result, 'worktree_remove_failed',
          `worktree ${entry.worktree_path} reappeared after being accepted as absent; refusing to prune or delete its branch`);
        continue; // #2852: isolate — the merge already landed on repoRoot
      }
      // Prune only: it clears the admin entry when the directory really is gone.
      const prune = execGit(['worktree', 'prune'], { cwd: plan.repoRoot });
      if (!gitResultOk(prune)) {
        blockEntry(result, 'worktree_remove_failed', prune?.stderr || '');
        continue; // #2852: isolate — the merge already landed on repoRoot
      }
    } else {
      let remove = execGit(['worktree', 'remove', entry.worktree_path, '--force'], { cwd: plan.repoRoot });
      if (!gitResultOk(remove)) {
        // Locked worktrees require unlock before remove (or --force --force).
        // Attempt: git worktree unlock <path> (ignore failure — already unlocked is ok)
        // then retry git worktree remove --force.  (#3707)
        execGit(['worktree', 'unlock', entry.worktree_path], { cwd: plan.repoRoot });
        remove = execGit(['worktree', 'remove', entry.worktree_path, '--force'], { cwd: plan.repoRoot });
      }
      if (!gitResultOk(remove)) {
        // #4415: a remove that fails only because the path is already gone ("is
        // not a working tree") used to surface as `worktree_remove_failed` AFTER
        // the merge had already landed, leaving the branch undeleted and the
        // operator to run `git worktree prune` + `git branch -D` + `rm -rf` by
        // hand every wave. What is actually left behind is the admin entry under
        // .git/worktrees, which is exactly what `prune` clears. Staleness is
        // re-read here rather than reusing the branch-step answer: the harness
        // removes worktrees on subagent completion, which can land in between.
        // Asked of git, so a `remove` that failed for any reason OTHER than the
        // path being gone — a lock this did not clear, a permissions error — still
        // blocks instead of being tidied away by a prune.
        if (halfRemoved(entry.worktree_path, entry.branch)) {
          // #6512: `remove` refuses a folder whose `.git` entry is gone ("validation
          // failed"), and it went missing after the checks above. Same teardown as an
          // entry identified as half-removed up front.
          if (!teardownHalfRemoved(result, entry)) continue; // #2852: isolate
        } else {
          if (!absentAndIdentified(entry.worktree_path, entry.branch)) {
            blockEntry(result, 'worktree_remove_failed', remove?.stderr || '');
            // #2852: isolate — the merge already landed on repoRoot; only this entry's
            // worktree/branch teardown is affected.
            continue;
          }
          // NB: `git worktree prune` is repository-wide maintenance, not an
          // entry-scoped operation — it clears every stale admin entry, not only this
          // one. NOT harmless, and an earlier version of this comment was wrong to
          // say so (Codex review round 4): because identity now comes from the
          // registration, a prune here destroys the evidence later entries in the same
          // wave need. That is why the identity read is a snapshot taken before the
          // loop; see `worktreeListSnapshot`.
          const prune = execGit(['worktree', 'prune'], { cwd: plan.repoRoot });
          if (!gitResultOk(prune)) {
            blockEntry(result, 'worktree_remove_failed', prune?.stderr || '');
            continue; // #2852: isolate
          }
        }
      }
    }

    const branchDelete = execGit(['branch', '-D', entry.branch], { cwd: plan.repoRoot });
    if (!gitResultOk(branchDelete)) {
      result.status = 'warning';
      result.reason = 'branch_delete_failed';
      result.stderr = branchDelete?.stderr || '';
      ok = false;
    } else {
      result.status = 'merged_removed';
      result.reason = 'ok';
    }
    results.push(result);
  }

  return {
    ok,
    action: plan.action,
    reason: ok ? 'ok' : 'cleanup_blocked',
    entries: results,
    pending,
    warnings: allWarnings,
  };
}

function cmdWorktreeCleanupWave(ctx: ProjectContext, args: string[] = [], deps: Record<string, unknown> = {}): void {
  requireProjectContext(ctx, 'cmdWorktreeCleanupWave');
  const write = (deps.write as ((s: string) => void)) || ((s: string) => process.stdout.write(s));
  const writeErr = (deps.writeErr as ((s: string) => void)) || ((s: string) => process.stderr.write(s));
  const manifestFlagIndex = args.indexOf('--manifest');
  const manifestPath = manifestFlagIndex >= 0 ? args[manifestFlagIndex + 1] : '';
  // Explicit opt-in to reconcile (and unlink) a manifest that records no worktree (#4853).
  const allowEmpty = args.includes('--allow-empty');
  if (!manifestPath) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree cleanup-wave --manifest <path> [--allow-empty]\n');
    process.exitCode = 2;
    return;
  }

  const execGit = (deps.execGit as ExecGitFn) || execGitDefault;
  const resolvedManifestPath = path.resolve(ctx.projectRoot, manifestPath);
  // #4853: refuse manifests tracked by git to prevent hostile repo exploitation
  // Tracked check runs in git's C locale to avoid localization mismatches, and
  // containment is corroborated by path relative to repo top level.
  // Canonicalize the parent without following the manifest leaf, which must remain rejectable as a symlink.
  const manifestParent = realpathOrSelf(path.dirname(resolvedManifestPath)).path;
  // Resolve the actual on-disk spelling (not a symlink target). On a
  // case-insensitive filesystem the caller may spell a tracked file differently.
  const requestedLeaf = path.basename(resolvedManifestPath);
  let manifestLeaf = requestedLeaf;
  try {
    const names = fs.readdirSync(manifestParent);
    if (!names.includes(requestedLeaf)) {
      const requested = fs.lstatSync(resolvedManifestPath);
      const matching = names.filter(name => name.toLowerCase() === requestedLeaf.toLowerCase());
      for (const name of matching) {
        const candidate = fs.lstatSync(path.join(manifestParent, name));
        if (candidate.dev === requested.dev && candidate.ino === requested.ino) {
          manifestLeaf = name;
          break;
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      const error = (err as Error).message;
      writeErr(`[gsd] worktree.cleanup-wave: manifest_check_failed — ${error}\n`);
      write(`${JSON.stringify({ ok: false, reason: 'manifest_check_failed', error }, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }
  }
  const manifestTarget = path.join(manifestParent, manifestLeaf);
  const manifestCheckout = ctx.isLinkedWorktree
    && tryWithinRoot(manifestParent, ctx.repoRoot, PathAcceptance.AbsoluteInsideRoot)
    && !tryWithinRoot(manifestParent, ctx.worktreeRoot, PathAcceptance.AbsoluteInsideRoot)
    ? ctx.repoRoot
    : ctx.worktreeRoot;
  const repoTopLevelProbe = seamProbes().probeGitTopLevel(manifestCheckout, execGit);
  const repoTopLevel = gitResultOk(repoTopLevelProbe) ? path.resolve(repoTopLevelProbe.stdout.trim()) : null;
  const isOutsideRepoPath = repoTopLevel !== null
    && !isContainedIn(manifestTarget, realpathOrSelf(repoTopLevel).path);

  const trackedCheck = execGit(['ls-files', '--error-unmatch', '--', manifestTarget], {
    cwd: manifestCheckout,
    env: { LC_ALL: 'C', GIT_LITERAL_PATHSPECS: '1' },
  });
  if (gitResultOk(trackedCheck)) {
    writeErr(`[gsd] worktree.cleanup-wave: refusing to process git-tracked manifest at "${resolvedManifestPath}". Wave manifests must be ephemeral and untracked. Untrack with git rm --cached and commit that index deletion before retrying.\n`);
    write(`${JSON.stringify({
      ok: false,
      reason: 'manifest_tracked_in_git',
      error: `Manifest "${resolvedManifestPath}" is tracked by git; refusing to process repo-tracked manifest.`,
    }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  // Exit code 1 from `git ls-files --error-unmatch` is git's confirmed indication that the file is untracked inside the repo.
  // Paths outside the repository (e.g. quick.md/quick-batch /tmp/gsd-quick-worktree-* manifests) exit 128 with "is outside repository";
  // these are inherently outside the git work tree and untracked.
  // Decided by path containment against git rev-parse --show-toplevel and LC_ALL=C pinned stderr pattern.
  // Timeouts, spawn errors, and other non-1 git failures (e.g. "not a git repository") must fail closed.
  const isOutsideRepo = isOutsideRepoPath || (!trackedCheck.timedOut && !trackedCheck.error && trackedCheck.exitCode === 128 &&
    /is outside repository/i.test((trackedCheck.stderr || '') + (trackedCheck.stdout || '')));

  if (!isOutsideRepo && (trackedCheck.exitCode !== 1 || trackedCheck.timedOut || trackedCheck.error)) {
    const errorMsg = trackedCheck.timedOut
      ? 'git timed out while verifying manifest tracked status'
      : (trackedCheck.stderr || trackedCheck.stdout || 'git ls-files check failed');
    writeErr(`[gsd] worktree.cleanup-wave: git error checking manifest at "${resolvedManifestPath}": ${errorMsg}\n`);
    write(`${JSON.stringify({
      ok: false,
      reason: trackedCheck.timedOut ? 'git_timed_out' : 'manifest_check_failed',
      error: errorMsg,
    }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  // Symlink rejection & lstat identity check before read
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedManifestPath);
  } catch (err) {
    const message = (err as Error).message;
    writeErr(`[gsd] worktree.cleanup-wave: manifest_read_failed — ${message}\n`);
    write(`${JSON.stringify({
      ok: false,
      reason: 'manifest_read_failed',
      error: message,
    }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    writeErr(`[gsd] worktree.cleanup-wave: refusing to process non-regular or symlinked manifest at "${resolvedManifestPath}".\n`);
    write(`${JSON.stringify({
      ok: false,
      reason: 'manifest_symlink_refused',
      error: `Manifest "${resolvedManifestPath}" is a symlink or non-regular file; refusing to process.`,
    }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  // Read through a descriptor opened without following a symlink, and require it to be the regular
  // file the lstat above checked, so a file swapped in between the check and the read is refused.
  // O_NOFOLLOW is POSIX-only; on Windows the device/inode comparison is the guard.
  let manifest: string;
  let manifestFd: number | null = null;
  try {
    manifestFd = fs.openSync(resolvedManifestPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(manifestFd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw Object.assign(new Error(`manifest "${resolvedManifestPath}" changed between check and open`), { code: 'EMANIFESTSWAP' });
    }
    manifest = fs.readFileSync(manifestFd, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const reason = code === 'ELOOP' || code === 'EMANIFESTSWAP' ? 'manifest_symlink_refused' : 'manifest_read_failed';
    const message = (err as Error).message;
    writeErr(`[gsd] worktree.cleanup-wave: ${reason} — ${message}\n`);
    write(`${JSON.stringify({
      ok: false,
      reason,
      error: message,
    }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  } finally {
    if (manifestFd !== null) {
      try { fs.closeSync(manifestFd); } catch { /* already closed */ }
    }
  }

  // The wave merges each agent branch into the checkout the orchestrator is in: git runs in worktreeRoot.
  const plan = planWorktreeWaveCleanup(ctx.worktreeRoot, manifest, { allowEmpty });
  const markEntryMerged = (entry: CleanupManifestEntry): void => {
    try {
      const curStat = fs.lstatSync(resolvedManifestPath);
      if (curStat.isSymbolicLink() || !curStat.isFile() ||
          curStat.dev !== stat.dev || curStat.ino !== stat.ino) {
        return;
      }
      const parsed = JSON.parse(manifest) as Record<string, unknown>;
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.worktrees) ? parsed.worktrees : null);
      if (!list) return;
      let changed = false;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const recPath = typeof rec.worktree_path === 'string'
          ? rec.worktree_path
          : (typeof rec.path === 'string' ? rec.path : '');
        if (recPath === entry.worktree_path && rec.branch === entry.branch && rec.merged !== true) {
          rec.merged = true;
          changed = true;
        }
      }
      if (!changed) return;
      const updated = `${JSON.stringify(parsed, null, 2)}\n`;
      const tmpPath = path.join(
        manifestParent,
        `.wave-manifest-merge-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        fs.writeFileSync(tmpPath, updated, { encoding: 'utf8', flag: 'wx' });
        renameWithRetry(tmpPath, resolvedManifestPath);
        manifest = updated;
        stat = fs.lstatSync(resolvedManifestPath);
      } catch {
        try { fs.unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
      }
    } catch {
      // Best-effort persistence: if the manifest cannot be updated, retry stays fail-closed.
    }
  };
  let result = executeWorktreeWaveCleanupPlan(plan, { onEntryMerged: markEntryMerged });
  let manifestUnlinked = false;
  if (result.ok) {
    try {
      const preUnlinkStat = fs.lstatSync(resolvedManifestPath);
      if (!preUnlinkStat.isSymbolicLink() && preUnlinkStat.isFile() &&
          preUnlinkStat.dev === stat.dev && preUnlinkStat.ino === stat.ino) {
        fs.unlinkSync(resolvedManifestPath);
        manifestUnlinked = true;
      }
    } catch {
      // Preserve any file that could not be identified or unlinked.
    }
    if (!manifestUnlinked) {
      result = { ...result, ok: false, reason: 'manifest_retirement_failed' };
    }
  }
  const response = {
    ok: result.ok,
    plan: {
      action: plan.action,
      discovery: plan.discovery,
      reason: plan.reason,
      entries: plan.entries.length,
      ...(plan.rejectedEntries ? { rejected_entries: plan.rejectedEntries } : {}),
    },
    result,
    manifest_unlinked: manifestUnlinked,
  };
  write(`${JSON.stringify(response, null, 2)}\n`);
  if (!result.ok) {
    writeErr(`[gsd] worktree.cleanup-wave: ${result.reason || 'cleanup_blocked'}\n`);
    if (result.reason === 'empty_manifest' && !allowEmpty) {
      writeErr(
        '[gsd] worktree.cleanup-wave: the manifest records no worktree. If a wave was interrupted before any executor returned,'
        + " its work is on unrecorded branches: check `git branch --list 'worktree-agent-*'` and `git worktree list`,"
        + ' merge or keep that work, then re-run with --allow-empty to remove the manifest.\n',
      );
    }
    process.exitCode = 1;
  }
}

interface RecordAgentFields {
  agentId: string;
  worktreePath: string;
  branch: string;
  base: string;
  files?: string;
  deletions?: string;
}

/**
 * #2596: split a `--files` value into declared paths. Whitespace-separated,
 * matching the `PLAN_FILES` shape the per-plan worktree gate already builds
 * with `jq -r '.files_modified // [] | join(" ")'`. Values are DATA compared
 * against a diff — never opened, never passed to a shell.
 */
function parseDeclaredScopeFlag(raw?: string): string[] {
  return String(raw || '').split(/\s+/).filter((token) => token.length > 0);
}

/**
 * #6510: `--files`/`--deletions` values are whitespace-separated, so a token
 * containing a comma is a comma-joined list mis-typed as ONE path — exactly
 * the silent scope-defeat the cleanup-wave warnings exist to fail loudly
 * about. Reject it outright rather than split it: splitting on commas would
 * invent a second separator the flag never promised. Returns null when clean.
 */
function commaJoinedScopeRejection(
  files?: string,
  deletions?: string,
): { reason: string; hint: string } | null {
  const flags: Array<[string, string | undefined]> = [['--files', files], ['--deletions', deletions]];
  for (const [flagName, raw] of flags) {
    const offender = String(raw || '').split(/\s+/).find((token) => token.includes(',')) || null;
    if (offender !== null) {
      return {
        reason: 'comma_joined_scope',
        hint: `${flagName} paths are whitespace-separated; "${offender}" contains a comma. Re-run with paths separated by spaces, never commas, e.g. ${flagName} "a b c".`,
      };
    }
  }
  return null;
}

interface RecordAgentPlan {
  ok: boolean;
  reason: string;
  hint?: string;
  entry: CleanupManifestEntry | null;
  /** Serialized manifest to write back (with trailing newline); null when ok === false. */
  manifest: string | null;
}

/**
 * Pure planner for the per-agent wave-manifest append.
 *
 * Validates the candidate entry at write time using the SAME rules the
 * cleanup-wave reader enforces (via `normalizeCleanupManifestEntry`), so an
 * entry that `record-agent` accepts is guaranteed to survive
 * `normalizeCleanupManifest` on read — a field that would be silently dropped
 * at cleanup time fails loudly here instead.
 *
 * `agent_id` is treated write-strict (required) even though the reader is
 * lenient (nullable): the whole point of this verb is to catch an
 * under-populated entry at write time, and an entry whose author cannot be
 * identified defeats that. A duplicate `(worktree_path, branch)` is also
 * rejected loudly — the reader dedups on that key, so a re-record would be
 * silently dropped (the failure mode this verb exists to eliminate). The
 * on-disk shape stays the existing 4-field entry (`agent_id`, `worktree_path`,
 * `branch`, `expected_base`) unless `--files` declares a scope, in which case
 * an optional `files_modified` is appended (#2596); the reader still
 * re-derives `allowed_bases`.
 */
function planWorktreeRecordAgent(manifestRaw: string, fields: RecordAgentFields): RecordAgentPlan {
  // 1. Write-strict required-field check (loud, with which flag is missing).
  //    Trim first so a whitespace-only value ("   ") is rejected here rather
  //    than deferred to a guaranteed `git worktree remove` failure at cleanup.
  const agentId = (fields.agentId || '').trim();
  const worktreePath = (fields.worktreePath || '').trim();
  const branch = (fields.branch || '').trim();
  const base = (fields.base || '').trim();
  const missing: string[] = [];
  if (!agentId) missing.push('--agent-id');
  if (!worktreePath) missing.push('--path');
  if (!branch) missing.push('--branch');
  if (!base) missing.push('--base');
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'missing_field',
      hint: `record-agent requires ${missing.join(', ')}. Re-run with all of --agent-id, --path, --branch, --base set to non-empty (non-whitespace) values.`,
      entry: null,
      manifest: null,
    };
  }

  // 2. Shared validation: run the candidate through the reader's normalizer.
  //    If it returns null the reader would drop this entry on read — reject now.
  const declaredScope = parseDeclaredScopeFlag(fields.files);
  // #3003: reuse parseDeclaredScopeFlag — a blank/absent --deletions leaves the
  // entry shape untouched, mirroring the --files rule directly above.
  const declaredDeletions = parseDeclaredScopeFlag(fields.deletions);
  // #6510: a comma-joined scope value is rejected outright, never recorded as
  // one bogus path — before any candidate construction or manifest write.
  const commaRejection = commaJoinedScopeRejection(fields.files, fields.deletions);
  if (commaRejection) {
    return {
      ok: false,
      reason: commaRejection.reason,
      hint: commaRejection.hint,
      entry: null,
      manifest: null,
    };
  }
  const candidate = {
    agent_id: agentId,
    worktree_path: worktreePath,
    branch,
    expected_base: base,
    ...(declaredScope.length > 0 ? { files_modified: declaredScope } : {}),
    ...(declaredDeletions.length > 0 ? { declared_deletions: declaredDeletions } : {}),
  };
  const entry = normalizeCleanupManifestEntry(candidate);
  if (!entry) {
    return {
      ok: false,
      reason: 'invalid_entry',
      hint: `Entry failed cleanup-manifest validation: --path/--branch/--base must be non-empty and --branch must match ${WORKTREE_AGENT_BRANCH_PATTERN} (accepts agent-<id>, worktree-agent-<id>, and worktree-wf_<runid> namespaces; got branch="${branch}"). Fix the field and re-run.`,
      entry: null,
      manifest: null,
    };
  }

  // 3. Parse the existing manifest. The init shell ({orchestrator_root, worktrees: []})
  //    is written inline by the orchestrator before any agent spawns; a missing or
  //    malformed manifest is a loud failure here, not a silent under-populated write.
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    return {
      ok: false,
      reason: 'invalid_manifest_json',
      hint: 'Manifest is not valid JSON. The orchestrator must initialize it as {"orchestrator_root": "...", "worktrees": []} before recording agents.',
      entry: null,
      manifest: null,
    };
  }

  // Accept the canonical {worktrees: []} shell or a bare top-level array (both
  // are read by normalizeCleanupManifest); preserve any other top-level keys.
  let worktrees: unknown[];
  let writeBack: unknown;
  if (Array.isArray(parsed)) {
    worktrees = parsed;
    writeBack = worktrees;
  } else if (parsed && typeof parsed === 'object') {
    const container = parsed as Record<string, unknown>;
    if (container.worktrees === undefined) container.worktrees = [];
    if (!Array.isArray(container.worktrees)) {
      return {
        ok: false,
        reason: 'manifest_shape_invalid',
        hint: 'Manifest "worktrees" must be an array. Re-initialize as {"orchestrator_root": "...", "worktrees": []}.',
        entry: null,
        manifest: null,
      };
    }
    worktrees = container.worktrees;
    writeBack = container;
  } else {
    return {
      ok: false,
      reason: 'manifest_shape_invalid',
      hint: 'Manifest must be a JSON object {"worktrees": []} or a top-level array.',
      entry: null,
      manifest: null,
    };
  }

  // Keep writer and reader aligned: an invalid existing entry must be
  // reconciled by the operator rather than silently dropped or extended.
  if (worktrees.some(existing => normalizeCleanupManifestEntry(existing) === null)) {
    return { ok: false, reason: 'invalid_manifest_entry', hint: 'Preserve the manifest and reconcile invalid entries before recording more workers.', entry: null, manifest: null };
  }
  // Reject a duplicate (worktree_path, branch).
  const dupKey = `${entry.worktree_path}\0${entry.branch}`;
  const isDuplicate = worktrees.some((existing) => {
    const normalized = normalizeCleanupManifestEntry(existing);
    return normalized !== null && `${normalized.worktree_path}\0${normalized.branch}` === dupKey;
  });
  if (isDuplicate) {
    return {
      ok: false,
      reason: 'duplicate_entry',
      hint: `The manifest already records worktree_path="${entry.worktree_path}" branch="${entry.branch}". The cleanup reader dedups on (worktree_path, branch), so re-recording would be silently dropped — this usually signals an upstream double-spawn. Investigate rather than re-record.`,
      entry: null,
      manifest: null,
    };
  }

  // 5. Append the minimal 4-field entry, matching the existing on-disk format.
  const recorded: CleanupManifestEntry = {
    agent_id: entry.agent_id,
    worktree_path: entry.worktree_path,
    branch: entry.branch,
    expected_base: entry.expected_base,
  };
  // #2596: only written when a scope was actually declared — conservative in
  // what we send, so a blank --files leaves the 4-field shape untouched.
  if (entry.files_modified && entry.files_modified.length > 0) {
    recorded.files_modified = entry.files_modified;
  }
  // #3003: same conservative rule as --files above — a blank --deletions
  // leaves the entry shape untouched.
  if (entry.declared_deletions && entry.declared_deletions.length > 0) {
    recorded.declared_deletions = entry.declared_deletions;
  }
  worktrees.push(recorded);

  return {
    ok: true,
    reason: 'ok',
    entry: recorded,
    manifest: `${JSON.stringify(writeBack, null, 2)}\n`,
  };
}

interface RecordAgentCmdDeps {
  readFile?: (p: string) => string;
  writeFile?: (p: string, content: string) => void;
  write?: (s: string) => void;
  writeErr?: (s: string) => void;
}

interface RecordAgentCmdResult {
  ok: boolean;
  reason: string;
  hint?: string;
  entry: CleanupManifestEntry | null;
  manifest_path?: string;
}

/**
 * CLI command: append a validated per-agent entry to a wave cleanup manifest.
 *
 * Usage: worktree record-agent --manifest <path> --agent-id <id> --path <worktree> --branch <branch> --base <sha> [--files "<space-separated paths>"] [--deletions "<space-separated paths>"]
 *
 * Fails loudly (non-zero exit + recovery hint on stderr) when a field is
 * missing/garbled or the manifest is absent/malformed, rather than appending an
 * under-populated entry that the cleanup reader would silently drop.
 */
function cmdWorktreeRecordAgent(ctx: ProjectContext, args: string[] = [], deps: RecordAgentCmdDeps = {}): RecordAgentCmdResult {
  requireProjectContext(ctx, 'cmdWorktreeRecordAgent');
  const flag = (name: string): string => {
    const i = args.indexOf(name);
    if (i < 0 || i + 1 >= args.length) return '';
    return args[i + 1];
  };
  const write = deps.write || ((s: string) => process.stdout.write(s));
  const writeErr = deps.writeErr || ((s: string) => process.stderr.write(s));

  const manifestPath = flag('--manifest');
  if (!manifestPath) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree record-agent --manifest <path> --agent-id <id> --path <worktree> --branch <branch> --base <sha> [--files "<space-separated paths>"] [--deletions "<space-separated paths>"]\n');
    process.exitCode = 2;
    return { ok: false, reason: 'usage', entry: null };
  }

  const resolved = path.resolve(ctx.projectRoot, manifestPath);
  const readFile = deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8'));
  let manifestRaw: string;
  try {
    manifestRaw = readFile(resolved);
  } catch (err) {
    const hint = `Manifest not found or unreadable at ${manifestPath}. The orchestrator must initialize it ({"orchestrator_root": "...", "worktrees": []}) before recording agents.`;
    writeErr(`[gsd] worktree.record-agent: manifest_read_failed — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'manifest_read_failed', hint, error: (err as Error).message }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'manifest_read_failed', hint, entry: null };
  }

  const plan = planWorktreeRecordAgent(manifestRaw, {
    agentId: flag('--agent-id'),
    worktreePath: flag('--path'),
    branch: flag('--branch'),
    base: flag('--base'),
    files: flag('--files'),
    deletions: flag('--deletions'),
  });

  if (!plan.ok || plan.manifest === null) {
    writeErr(`[gsd] worktree.record-agent: ${plan.reason} — ${plan.hint || ''}\n`);
    write(`${JSON.stringify({ ok: false, reason: plan.reason, hint: plan.hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: plan.reason, hint: plan.hint, entry: null };
  }

  const writeFile = deps.writeFile || ((p: string, content: string) => platformWriteSync(p, content, { atomic: true }));
  try {
    writeFile(resolved, plan.manifest);
  } catch (err) {
    const hint = (err as Error).message;
    writeErr(`[gsd] worktree.record-agent: manifest_write_failed — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'manifest_write_failed', hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'manifest_write_failed', hint, entry: null };
  }
  write(`${JSON.stringify({ ok: true, reason: 'ok', entry: plan.entry, manifest_path: resolved }, null, 2)}\n`);
  return { ok: true, reason: 'ok', entry: plan.entry, manifest_path: resolved };
}

// ─── worktree create (#2584 ADR-1239 Codex-binding amendment — Phase 2) ───────
//
// The `orchestrator-worktree` isolation ladder value (ADR-1239) requires GSD
// itself to create + bind the git worktree an executor runs in — this is that
// git-worktree-creation primitive. UNCONSUMED in Phase 2: no scheduler calls
// this yet (Phase 3 wires it). Mirrors the plan/execute/cmd split used by
// cleanup-wave and record-agent above so a created worktree is immediately
// manageable by cleanup-wave / reap-orphans without a second code path.

interface WorktreeCreateFields {
  agentId: string;
  worktreePath: string;
  branch: string;
  base: string;
  files?: string;
  deletions?: string;
}

interface WorktreeCreatePlan {
  ok: boolean;
  reason: string;
  hint?: string;
  entry: CleanupManifestEntry | null;
}

/**
 * Pure planner for `worktree create`. Validates the four required fields
 * (write-strict, same missing-field-hint style as `planWorktreeRecordAgent`),
 * then runs the candidate entry through the SAME `normalizeCleanupManifestEntry`
 * validation the cleanup-wave reader and record-agent use — so a worktree this
 * verb creates is guaranteed manageable by cleanup-wave/reap-orphans, and an
 * entry that would fail the reader's branch-namespace guard is rejected here,
 * fail-closed, before any git command runs.
 */
function planWorktreeCreate(fields: WorktreeCreateFields): WorktreeCreatePlan {
  const agentId = (fields.agentId || '').trim();
  const worktreePath = (fields.worktreePath || '').trim();
  const branch = (fields.branch || '').trim();
  const base = (fields.base || '').trim();
  const missing: string[] = [];
  if (!agentId) missing.push('--agent-id');
  if (!worktreePath) missing.push('--path');
  if (!branch) missing.push('--branch');
  if (!base) missing.push('--base');
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'missing_field',
      hint: `worktree create requires ${missing.join(', ')}. Re-run with all of --agent-id, --path, --branch, --base set to non-empty (non-whitespace) values.`,
      entry: null,
    };
  }

  const declaredScope = parseDeclaredScopeFlag(fields.files);
  // #3003: reuse parseDeclaredScopeFlag — a blank/absent --deletions leaves the
  // entry shape untouched, mirroring the --files rule directly above.
  const declaredDeletions = parseDeclaredScopeFlag(fields.deletions);
  // #6510: same comma gate as planWorktreeRecordAgent — reject before any
  // candidate construction, manifest write, or git command runs.
  const commaRejection = commaJoinedScopeRejection(fields.files, fields.deletions);
  if (commaRejection) {
    return {
      ok: false,
      reason: commaRejection.reason,
      hint: commaRejection.hint,
      entry: null,
    };
  }
  const candidate = {
    agent_id: agentId,
    worktree_path: worktreePath,
    branch,
    expected_base: base,
    ...(declaredScope.length > 0 ? { files_modified: declaredScope } : {}),
    ...(declaredDeletions.length > 0 ? { declared_deletions: declaredDeletions } : {}),
  };
  const entry = normalizeCleanupManifestEntry(candidate);
  if (!entry) {
    return {
      ok: false,
      reason: 'invalid_entry',
      hint: `Entry failed cleanup-manifest validation: --path/--branch/--base must be non-empty and --branch must match ${WORKTREE_AGENT_BRANCH_PATTERN} (accepts agent-<id>, worktree-agent-<id>, and worktree-wf_<runid> namespaces; got branch="${branch}"). Fix the field and re-run.`,
      entry: null,
    };
  }

  // #2584 FIX 4 — git argument-injection guard: a value starting with '-'
  // could be parsed by git as a FLAG rather than a positional argument (e.g.
  // base="--upload-pack=x", path="-f"). `git worktree add` / `git rev-parse`
  // support for a `--` end-of-options separator is inconsistent across git
  // versions, so rejecting a leading dash outright — not relying on `--` — is
  // the portable fix.
  if (branch.startsWith('-') || base.startsWith('-') || worktreePath.startsWith('-')) {
    return {
      ok: false,
      reason: 'unsafe_leading_dash',
      hint: `--branch/--base/--path must not start with "-" (a leading dash would be parsed by git as a flag, not a value). Got branch="${branch}" base="${base}" path="${worktreePath}".`,
      entry: null,
    };
  }

  // #2584 FIX 4 — path-traversal guard: reject a ".." path segment in --path.
  // Absolute paths ARE allowed (the orchestrator legitimately uses them —
  // Phase-3 root confinement is out of Phase-2 scope); only a literal ".."
  // component is rejected. Split on BOTH separators so the guard is effective
  // on a Windows-style path too.
  if (worktreePath.split(/[/\\]/).includes('..')) {
    return {
      ok: false,
      reason: 'unsafe_path_traversal',
      hint: `--path must not contain a ".." path segment (got: "${worktreePath}").`,
      entry: null,
    };
  }

  return { ok: true, reason: 'ok', entry };
}

interface WorktreeCreateResult {
  ok: boolean;
  reason: string;
  worktree_path?: string;
  branch?: string;
  base?: string;
  cwd?: string;
  stderr?: string;
}

/**
 * Best-effort bounded rollback of a partial/orphaned worktree (#2584 FIX 3,
 * scope narrowed by FIX 5). Invoked ONLY when a `git worktree add` TIMED OUT
 * mid-operation — a SIGTERM'd `add` can leave a `.git/worktrees/<name>` admin
 * entry / directory on disk that got past validation into the file checkout,
 * so the partial is genuinely THIS call's own creation and is safe to
 * best-effort remove immediately. It is deliberately NOT invoked on a clean
 * non-zero `add` exit (see FIX 5) — the most common such failure is a
 * COLLISION (the path/branch is already a registered worktree), git fails
 * FAST there having created nothing, and the branch namespace this verb
 * writes into (`worktree-agent-*`/`agent-*`) is exactly the concurrent-
 * executor namespace, so a colliding path is very plausibly a LIVE PEER
 * executor whose uncommitted work `--force` would destroy. Also invoked from
 * `cmdWorktreeCreate` when a successful `add` is followed by a manifest-write
 * failure (#2584 FIX 1) — that path proves THIS call created the worktree, so
 * removing it is safe. This is immediate best-effort hygiene, not the only
 * safety net: `reapOrphanWorktrees` scans the `.git/worktrees/` admin
 * directory directly (not manifest-only), so a partial whose admin entry
 * survives is still eventually discovered and reaped there; a directory git
 * has already forgotten (no admin entry, no `.git` file) is found by its
 * second pass over `.claude/worktrees/` (ADR-5812, #4941). The result is intentionally ignored and a throw is
 * swallowed: this is best-effort cleanup, never a new source of truth, and
 * must never mask or block the caller's own degraded-but-honest return.
 */
function rollbackPartialWorktree(execGit: ExecGitFn, worktreePath: string, repoRoot: string): void {
  try {
    execGit(['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot });
  } catch {
    // best-effort only — a throwing rollback must never mask the original failure.
  }
}

/**
 * Execute a `planWorktreeCreate` plan via bounded git. Fail-closed at every
 * step — a timeout or a non-zero exit degrades to a structured result rather
 * than throwing, and the base must resolve BEFORE any worktree is created (no
 * partial/orphaned worktree on a bad base). Returns `cwd` — the working
 * directory Phase 3's executor spawn will pass through.
 */
function executeWorktreeCreatePlan(plan: WorktreeCreatePlan, repoRoot: string, deps: WorktreeDeps = {}): WorktreeCreateResult {
  const execGit = deps.execGit || execGitDefault;
  if (!plan || !plan.ok || !plan.entry) {
    return {
      ok: false,
      reason: plan ? plan.reason : 'missing_plan',
    };
  }

  const { worktree_path: worktreePath, branch, expected_base: base } = plan.entry;
  const normalizedPath = posixNormalize(worktreePath);

  // 1. Verify the base resolves BEFORE creating anything (fail-closed). Nothing
  //    has been created on this path yet, so there is nothing to roll back.
  const baseCheck = execGit(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd: repoRoot });
  if (baseCheck.timedOut) {
    return { ok: false, reason: 'git_timeout', worktree_path: normalizedPath, branch, base };
  }
  if (!gitResultOk(baseCheck)) {
    return { ok: false, reason: 'base_unresolved', worktree_path: normalizedPath, branch, base, stderr: baseCheck.stderr || '' };
  }

  // 2. Create the worktree + branch together.
  const addResult = execGit(['worktree', 'add', '-b', branch, worktreePath, base], { cwd: repoRoot });
  if (addResult.timedOut) {
    // #2584 FIX 3: a SIGTERM'd `add` can leave a partial worktree on disk.
    rollbackPartialWorktree(execGit, worktreePath, repoRoot);
    return { ok: false, reason: 'git_timeout', worktree_path: normalizedPath, branch, base };
  }
  if (addResult.exitCode !== 0) {
    // #2584 FIX 5: deliberately NO rollback here. A clean non-zero exit is
    // most commonly a COLLISION (path/branch already a registered worktree),
    // and git fails FAST on that — it creates nothing. A colliding path in
    // this branch namespace is very plausibly a LIVE PEER executor;
    // `git worktree remove --force` on it would destroy real, uncommitted
    // work. The safe response to a clean failure is to fail loudly and leave
    // whatever is already on disk untouched.
    return { ok: false, reason: 'worktree_add_failed', worktree_path: normalizedPath, branch, base, stderr: addResult.stderr || '' };
  }

  return {
    ok: true,
    reason: 'created',
    worktree_path: normalizedPath,
    branch,
    base,
    cwd: normalizedPath,
  };
}

interface WorktreeCreateCmdResult {
  ok: boolean;
  reason: string;
  hint?: string;
  entry?: CleanupManifestEntry | null;
  cwd?: string;
  manifest_path?: string;
  stderr?: string;
}

/**
 * CLI command: create a git worktree + branch off `--base`, then append the
 * validated manifest entry so the worktree is immediately manageable by
 * `worktree cleanup-wave` / `worktree reap-orphans`.
 *
 * Usage: worktree create --manifest <path> --agent-id <id> --path <worktree> --branch <branch> --base <sha> --root <dir> [--files "<space-separated paths>"] [--deletions "<space-separated paths>"]
 *
 * #2584 FIX 1 — ORDERING CONTRACT: every manifest read/parse/shape-validate/
 * plan step runs BEFORE the git side effect (step 5). The ONLY manifest
 * operation that can run AFTER `git worktree add` has succeeded is the final
 * guarded write (step 6), and a failure there triggers a best-effort rollback
 * of the just-created worktree — so a malformed/mis-shaped manifest, or a
 * `writeFile` IO error, can never leave a REAL worktree on disk with no
 * manifest entry (cleanup-wave/reap-orphans only discover worktrees via the
 * manifest, never a directory scan) or an uncaught throw.
 */
function cmdWorktreeCreate(ctx: ProjectContext, args: string[] = [], deps: RecordAgentCmdDeps & WorktreeDeps = {}): WorktreeCreateCmdResult {
  requireProjectContext(ctx, 'cmdWorktreeCreate');
  // git runs in the checkout the orchestrator is in; a relative worktree path is git's, so it resolves there.
  const cwd = ctx.worktreeRoot;
  const flag = (name: string): string => {
    const i = args.indexOf(name);
    if (i < 0 || i + 1 >= args.length) return '';
    return args[i + 1];
  };
  const write = deps.write || ((s: string) => process.stdout.write(s));
  const writeErr = deps.writeErr || ((s: string) => process.stderr.write(s));

  const manifestPath = flag('--manifest');
  if (!manifestPath) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree create --manifest <path> --agent-id <id> --path <worktree> --branch <branch> --base <sha> --root <dir> [--files "<space-separated paths>"] [--deletions "<space-separated paths>"]\n');
    process.exitCode = 2;
    return { ok: false, reason: 'usage' };
  }

  // 1. Read the manifest (no side effect yet).
  const resolved = path.resolve(ctx.projectRoot, manifestPath);
  const readFile = deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8'));
  let manifestRaw: string;
  try {
    manifestRaw = readFile(resolved);
  } catch (err) {
    const hint = `Manifest not found or unreadable at ${manifestPath}. The orchestrator must initialize it ({"orchestrator_root": "...", "worktrees": []}) before creating agent worktrees.`;
    writeErr(`[gsd] worktree.create: manifest_read_failed — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'manifest_read_failed', hint, error: (err as Error).message }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'manifest_read_failed', hint };
  }

  // 2. Parse + shape-validate the manifest BEFORE any git command runs.
  //    Mirrors planWorktreeRecordAgent's shell-acceptance rules (canonical
  //    {worktrees:[]} object OR a bare top-level array).
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    const hint = 'Manifest is not valid JSON. The orchestrator must initialize it as {"orchestrator_root": "...", "worktrees": []} before creating agent worktrees.';
    writeErr(`[gsd] worktree.create: invalid_manifest_json — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'invalid_manifest_json', hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'invalid_manifest_json', hint };
  }

  let worktrees: unknown[];
  let writeBack: unknown;
  if (Array.isArray(parsed)) {
    worktrees = parsed;
    writeBack = worktrees;
  } else if (parsed && typeof parsed === 'object') {
    const container = parsed as Record<string, unknown>;
    if (container.worktrees === undefined) container.worktrees = [];
    if (!Array.isArray(container.worktrees)) {
      const hint = 'Manifest "worktrees" must be an array. Re-initialize as {"orchestrator_root": "...", "worktrees": []}.';
      writeErr(`[gsd] worktree.create: manifest_shape_invalid — ${hint}\n`);
      write(`${JSON.stringify({ ok: false, reason: 'manifest_shape_invalid', hint }, null, 2)}\n`);
      process.exitCode = 1;
      return { ok: false, reason: 'manifest_shape_invalid', hint };
    }
    worktrees = container.worktrees;
    writeBack = container;
  } else {
    const hint = 'Manifest must be a JSON object {"worktrees": []} or a top-level array.';
    writeErr(`[gsd] worktree.create: manifest_shape_invalid — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'manifest_shape_invalid', hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'manifest_shape_invalid', hint };
  }

  // 3. Plan (pure, no I/O) — still before any git command.
  const plan = planWorktreeCreate({
    agentId: flag('--agent-id'),
    worktreePath: flag('--path'),
    branch: flag('--branch'),
    base: flag('--base'),
    files: flag('--files'),
    deletions: flag('--deletions'),
  });

  if (!plan.ok || !plan.entry) {
    writeErr(`[gsd] worktree.create: ${plan.reason} — ${plan.hint || ''}\n`);
    write(`${JSON.stringify({ ok: false, reason: plan.reason, hint: plan.hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: plan.reason, hint: plan.hint };
  }

  // 3b. Mandatory root confinement (#2627 Phase 3 introduced it; #3050 made it
  //     mandatory — the confinement Phase 2 deferred here from
  //     planWorktreeCreate's path-traversal guard). planWorktreeCreate rejects a
  //     literal ".." SEGMENT, but a plain absolute path outside the project
  //     contains no ".." and passes. The orchestrator SPAWNS executor processes
  //     into these paths, so an unconfined --path is a write primitive aimed
  //     anywhere on the filesystem.
  //
  //     The root is DECLARED by the caller (`--root`) rather than inferred: agent
  //     worktrees legitimately live outside the orchestrator's own root (a lane
  //     orchestrator creates siblings under the repo's .claude/worktrees/), so
  //     there is no layout this module could derive without guessing.
  //
  //     Lexical by design: the worktree does not exist yet, so there is nothing
  //     to realpath, and resolving only the root would not close a symlinked-leaf
  //     hole. Pairs with the leading-dash and ".."-segment guards above.
  //
  //     #3050: confinement does not depend on the caller remembering to pass
  //     `--root` — it used to be silently skippable, so a caller that forgot the
  //     flag got an unconfined `--path` with no warning. Fail closed instead:
  //     absent `--root`, this verb refuses to create anything. The one current
  //     caller (execute-phase's orchestrator-worktree dispatch) always passes
  //     `--root`, so this closes the gap without breaking it.
  const rootFlag = flag('--root');
  if (!rootFlag) {
    const hint = '--root is required (fail-closed root confinement, #3050). Pass --root <orchestrator-root-dir> so worktree.create can verify --path resolves inside it before creating anything.';
    writeErr(`[gsd] worktree.create: root_required — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'root_required', hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'root_required', hint };
  }
  {
    // --root bounds --path, so both resolve against the same base (the checkout git runs in).
    const absRoot = path.resolve(cwd, rootFlag);
    const absWorktree = path.resolve(cwd, plan.entry.worktree_path);
    // Lexical containment (ADR-4650): the worktree does not exist yet, so there is
    // nothing to realpath. Both operands are already resolved above, so the shared
    // `isContainedIn` comparison applies directly (mirrors the already-resolved-caller
    // exception documented on `isContainedIn`) — a different Windows drive/UNC root
    // fails the prefix comparison the same way an escaping relative path does.
    // The canonical predicate treats target === root as CONTAINED; this call site
    // explicitly REJECTS that case (absWorktree === absRoot below), because a worktree
    // AT the root would clobber the checkout — the inversion this migration preserves.
    if (absWorktree === absRoot || !isContainedIn(absWorktree, absRoot)) {
      const hint = `--path must resolve INSIDE --root (root="${absRoot}", path="${absWorktree}"). A worktree outside the declared root is unreachable by manifest-scoped cleanup and would let a spawned executor write outside the project.`;
      writeErr(`[gsd] worktree.create: path_outside_root — ${hint}\n`);
      write(`${JSON.stringify({ ok: false, reason: 'path_outside_root', hint }, null, 2)}\n`);
      process.exitCode = 1;
      return { ok: false, reason: 'path_outside_root', hint };
    }
  }

  // 4. Compute the deduped final manifest STRING in memory now — the ONLY
  //    manifest work left is the guarded write in step 6, after git succeeds.
  //    #2584 FIX 2: the on-disk entry is the SAME minimal 4-field shape
  //    `cmdWorktreeRecordAgent` writes — never the full normalized entry with
  //    the derived `allowed_bases` — so the two verbs never write divergent
  //    shapes into the same manifest (the reader re-derives `allowed_bases`
  //    from `expected_base` on load, exactly as it does for record-agent).
  const recorded: CleanupManifestEntry = {
    agent_id: plan.entry.agent_id,
    worktree_path: plan.entry.worktree_path,
    branch: plan.entry.branch,
    expected_base: plan.entry.expected_base,
  };
  // #2596: only written when a scope was actually declared — conservative in
  // what we send, so a blank --files leaves the 4-field shape untouched.
  if (Array.isArray(plan.entry.files_modified) && plan.entry.files_modified.length > 0) {
    recorded.files_modified = plan.entry.files_modified;
  }
  // #3003: same conservative rule as --files above — a blank --deletions
  // leaves the entry shape untouched.
  if (Array.isArray(plan.entry.declared_deletions) && plan.entry.declared_deletions.length > 0) {
    recorded.declared_deletions = plan.entry.declared_deletions;
  }
  if (worktrees.some(existing => normalizeCleanupManifestEntry(existing) === null)) {
    const hint = 'Preserve the manifest and reconcile invalid entries before creating more workers.';
    writeErr(`[gsd] worktree.create: invalid_manifest_entry — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'invalid_manifest_entry', hint }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'invalid_manifest_entry', hint };
  }
  const dedupeKey = `${recorded.worktree_path}\0${recorded.branch}`;
  const alreadyPresent = worktrees.some((existing) => {
    const normalized = normalizeCleanupManifestEntry(existing);
    return normalized !== null && `${normalized.worktree_path}\0${normalized.branch}` === dedupeKey;
  });
  if (!alreadyPresent) {
    worktrees.push(recorded);
  }
  const manifestToWrite = `${JSON.stringify(writeBack, null, 2)}\n`;

  // 5. NOW run the git side effect. Every manifest problem above is caught
  //    before this point, so a malformed/mis-shaped manifest can never leave
  //    an unmanifested worktree on disk. `executeWorktreeCreatePlan` itself
  //    best-effort rolls back a partial worktree on its own add-timeout /
  //    add-failed paths (#2584 FIX 3).
  const result = executeWorktreeCreatePlan(plan, cwd, deps);
  if (!result.ok) {
    writeErr(`[gsd] worktree.create: ${result.reason} — ${result.stderr || ''}\n`);
    write(`${JSON.stringify({ ok: false, reason: result.reason, stderr: result.stderr }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: result.reason, stderr: result.stderr };
  }

  // 6. Write the pre-computed manifest string, guarded. A write failure here
  //    means a REAL worktree now exists with NO manifest entry — roll it back
  //    (best-effort) rather than leaving an orphan cleanup-wave/reap-orphans
  //    can never reach (#2584 FIX 1). Never throws past this function.
  const writeFile = deps.writeFile || ((p: string, content: string) => platformWriteSync(p, content, { atomic: true }));
  try {
    writeFile(resolved, manifestToWrite);
  } catch (err) {
    const execGit = deps.execGit || execGitDefault;
    rollbackPartialWorktree(execGit, plan.entry.worktree_path, cwd);
    const hint = `The worktree was created but the manifest write failed (${(err as Error).message}); rolled back the worktree via a best-effort 'git worktree remove --force'.`;
    writeErr(`[gsd] worktree.create: manifest_write_failed — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'manifest_write_failed', hint, error: (err as Error).message }, null, 2)}\n`);
    process.exitCode = 1;
    return { ok: false, reason: 'manifest_write_failed', hint };
  }

  write(`${JSON.stringify({ ok: true, reason: 'created', entry: recorded, cwd: result.cwd, manifest_path: resolved }, null, 2)}\n`);
  return { ok: true, reason: 'created', entry: recorded, cwd: result.cwd, manifest_path: resolved };
}

/**
 * Reap orphaned linked worktrees whose lock owner process is dead, whose
 * branch tip is fully merged into the default branch, and whose lock file
 * mtime is older than REAP_MTIME_GUARD_MS (race guard).
 */
const REAP_MTIME_GUARD_MS = 5 * 60 * 1000; // 5 minutes

interface ReapResult {
  path: string;
  status: 'reaped' | 'skipped';
  reason: string;
  /** ADR-5812 D6: the top-level names a removed residue directory held. */
  contents?: string[];
}

/**
 * The admin-directory pass. `results` is null when it could not run to completion; `scan` says why (ADR-5812 D6): an
 * empty list from a pass that did not look is not an all-clear.
 */
function reapAdminDirEntries(repoRoot: string, deps: WorktreeDeps = {}): { results: ReapResult[] | null; scan: AdminScan } {
  const execGit = deps.execGit || execGitDefault;
  const isPidAliveCheck = deps.isPidAlive || defaultIsPidAlive;
  const readDirSafe = deps.readDirSafe || defaultReadDirSafe;
  const readFileSafe = deps.readFileSafe || defaultReadFileSafe;
  const mtimeSafe = deps.mtimeSafe || defaultMtimeSafe;
  const reapMtimeGuardMs = deps.reapMtimeGuardMs !== undefined ? deps.reapMtimeGuardMs : REAP_MTIME_GUARD_MS;
  const nowMs = deps.nowMs ?? Date.now();

  const results: ReapResult[] = [];

  // 1. Discover the .git/worktrees/ admin directory.
  const gitDir = execGit(['rev-parse', '--git-dir'], { cwd: repoRoot });
  if (!gitResultOk(gitDir)) return { results: null, scan: 'git_dir_unresolved' };
  const gitDirPath = path.resolve(repoRoot, gitDir.stdout.trim());

  const worktreesAdminDir = path.join(gitDirPath, 'worktrees');
  const entries = readDirSafe(worktreesAdminDir);
  if (!entries) return { results: null, scan: (deps.existsSync || fs.existsSync)(worktreesAdminDir) ? 'unreadable' : 'absent' };

  // 2. Discover the default branch (main/master/etc) tip.
  const defaultBranchResult = execGit(
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: repoRoot }
  );

  let mainTip: string | undefined;
  if (gitResultOk(defaultBranchResult)) {
    // Remote default branch is known — use it exclusively.
    const branchName = defaultBranchResult.stdout.trim().replace(/^origin\//, '');
    const r = execGit(['rev-parse', `refs/remotes/origin/${branchName}`], { cwd: repoRoot });
    if (!gitResultOk(r)) return { results: null, scan: 'default_branch_unresolved' }; // remote ref unresolvable — fail closed
    mainTip = r.stdout.trim();
  } else {
    // No remote configured (local-only repo, e.g. test fixtures).
    const hasRemote = execGit(['remote'], { cwd: repoRoot });
    if (gitResultOk(hasRemote) && hasRemote.stdout.trim()) {
      // Remote exists but origin/HEAD not set — ambiguous; fail closed.
      return { results: null, scan: 'default_branch_unresolved' };
    }
    // Build candidate list: init.defaultBranch config, HEAD symref, then main, master.
    const candidateBranches: string[] = [];
    const configResult = execGit(['config', '--get', 'init.defaultBranch'], { cwd: repoRoot });
    if (gitResultOk(configResult) && configResult.stdout.trim()) {
      candidateBranches.push(configResult.stdout.trim());
    }
    const headSymref = execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: repoRoot });
    if (gitResultOk(headSymref) && headSymref.stdout.trim()) {
      const headBranch = headSymref.stdout.trim();
      if (!candidateBranches.includes(headBranch)) {
        candidateBranches.push(headBranch);
      }
    }
    for (const b of ['main', 'master']) {
      if (!candidateBranches.includes(b)) candidateBranches.push(b);
    }
    for (const candidate of candidateBranches) {
      const r = execGit(['rev-parse', candidate], { cwd: repoRoot });
      if (gitResultOk(r)) {
        mainTip = r.stdout.trim();
        break;
      }
    }
    if (!mainTip) return { results: null, scan: 'default_branch_unresolved' };
  }

  // 3. Build a canonical-path → listed-path index from git worktree list.
  const listedResult = execGit(['worktree', 'list', '--porcelain'], { cwd: repoRoot });
  const canonicalToListed = new Map<string, string>();
  if (gitResultOk(listedResult)) {
    const normalizedListed = listedResult.stdout.replace(/\r\n/g, '\n');
    for (const block of normalizedListed.split('\n\n').filter(Boolean)) {
      const wtLine = block.split('\n').find((l) => l.startsWith('worktree '));
      if (!wtLine) continue;
      const listed = wtLine.slice('worktree '.length).trim();
      try {
        const canonical = fs.realpathSync.native(listed);
        canonicalToListed.set(canonical, listed);
      } catch {
        // If the path doesn't exist (already removed), skip silently.
      }
    }
  }

  // 4. Process each worktree admin entry that has a 'locked' file.
  for (const entryName of entries) {
    const adminDir = path.join(worktreesAdminDir, entryName);
    const lockedFile = path.join(adminDir, 'locked');
    const lockedContent = readFileSafe(lockedFile);
    if (lockedContent === null) continue; // no lock file — not our concern

    // Resolve the actual worktree path from the gitdir pointer.
    const gitdirFile = path.join(adminDir, 'gitdir');
    const gitdirContent = readFileSafe(gitdirFile);
    if (!gitdirContent) continue;
    const resolvedGitFile = path.resolve(adminDir, gitdirContent.trim());
    const worktreePath = path.basename(resolvedGitFile) === '.git'
      ? path.dirname(resolvedGitFile)
      : resolvedGitFile;

    // Look up the git-list path (the path git knows about) for use in
    // git worktree unlock/remove commands.
    let gitKnownPath = worktreePath;
    try {
      const canonical = fs.realpathSync.native(worktreePath);
      gitKnownPath = canonicalToListed.get(canonical) || worktreePath;
    } catch {
      // worktreePath may not exist yet (already removed); use as-is.
    }

    // 4a. Stale-lock guard: skip if lock is too fresh (PID recycling / race).
    //
    // The two causes are reported SEPARATELY (#3057). A lock whose mtime could
    // not be read is not "fresh" in any sense: `lock_too_fresh` tells an
    // operator that waiting will resolve the skip, and waiting never resolves a
    // stat failure — the lock could be seconds or months old and the sweep has
    // no way to tell. Conflating them is the same defect this module already
    // fixed for `parse_failed` vs `no_worktrees` in planWorktreePrune: a
    // decision made on unread data must not be indistinguishable from one made
    // on real data.
    const lockMtime = mtimeSafe(lockedFile);
    if (!lockMtime) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'lock_age_unknown' });
      continue;
    }
    if (nowMs - lockMtime.getTime() < reapMtimeGuardMs) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'lock_too_fresh' });
      continue;
    }

    // 4b. PID liveness check.
    const pidStr = lockedContent.trim().match(/^\d+/)?.[0];
    if (!pidStr) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'lock_owner_unknown' });
      continue;
    }
    const pid = parseInt(pidStr, 10);
    // Number.isFinite, not Number.isNaN: pidStr is captured by /^\d+/ above, so
    // pid can never be NaN. A 309-or-more-digit string parses to Infinity.
    //
    // NOT LOAD-BEARING FOR SAFETY — do not delete it as redundant. Fail-closed
    // liveness now lives in defaultIsPidAlive, which treats every non-ESRCH
    // outcome (including the TypeError process.kill throws for Infinity) as
    // ALIVE. This guard survives because it produces a more ACCURATE verdict
    // for garbage input: `lock_owner_unknown` says "the lock names a PID this
    // parse could not represent", whereas falling through would report
    // `pid_alive` — an assertion about an owner that was never probed.
    // Note this is an EARLIER, DIFFERENT gate than the process.kill range
    // limit: process.kill accepts up to 2147483647 and rejects 2147483648
    // (measured), far below the parse cliff this guard catches.
    if (!Number.isFinite(pid)) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'lock_owner_unknown' });
      continue;
    }
    let pidIsAlive: boolean;
    try {
      pidIsAlive = isPidAliveCheck(pid);
    } catch {
      pidIsAlive = true; // Cannot determine liveness — treat as alive, do not reap.
    }
    if (pidIsAlive) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'pid_alive' });
      continue;
    }

    // 4c. Ancestry guard: branch-tip must be reachable from main (fail closed).
    let branchTip: string | undefined;
    {
      const headContent = readFileSafe(path.join(adminDir, 'HEAD'));
      if (!headContent) {
        results.push({ path: worktreePath, status: 'skipped', reason: 'cannot_resolve_branch_tip' });
        continue;
      }
      const trimmed = headContent.trim();
      if (trimmed.startsWith('ref: refs/heads/')) {
        // Symbolic ref — resolve to commit SHA via git
        const branchName = trimmed.slice('ref: refs/heads/'.length);
        const resolveResult = execGit(['rev-parse', `refs/heads/${branchName}`], { cwd: repoRoot });
        if (!gitResultOk(resolveResult)) {
          results.push({ path: worktreePath, status: 'skipped', reason: 'cannot_resolve_branch_tip' });
          continue;
        }
        branchTip = resolveResult.stdout.trim();
      } else if (/^[0-9a-f]{40}$/i.test(trimmed)) {
        // Detached HEAD — bare SHA
        branchTip = trimmed;
      } else {
        results.push({ path: worktreePath, status: 'skipped', reason: 'cannot_resolve_branch_tip' });
        continue;
      }
    }

    const ancestorCheck = execGit(
      ['merge-base', '--is-ancestor', branchTip, mainTip],
      { cwd: repoRoot }
    );
    if (!gitResultOk(ancestorCheck)) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'branch_not_merged' });
      continue;
    }

    // 4d. Reap: unlock → remove --force.
    execGit(['worktree', 'unlock', gitKnownPath], { cwd: repoRoot }); // ignore failure (already unlocked)
    const removeResult = execGit(['worktree', 'remove', gitKnownPath, '--force'], { cwd: repoRoot });
    if (!gitResultOk(removeResult)) {
      results.push({ path: worktreePath, status: 'skipped', reason: 'remove_failed' });
      continue;
    }

    results.push({ path: gitKnownPath, status: 'reaped', reason: 'pid_dead_and_merged' });
  }

  // 5. Always prune stale metadata (handles missing-on-disk entries).
  execGit(['worktree', 'prune'], { cwd: repoRoot });

  return { results, scan: 'scanned' };
}

// ─── ADR-5812: removal of unregistered residue under .claude/worktrees ──────────────────────────────────────────
//
// Claude Code creates subagent worktrees under `.claude/worktrees/agent-a<hex>`. When its teardown stops partway, a
// directory can be left with no `.git` entry and no registration in `git worktree list`, which the admin-directory
// pass can never see (#4941). Deleting a directory git does not track cannot be undone, so the sweep deletes one only
// on positive evidence that it is this repository's harness residue AND that it holds nothing unrecoverable; a
// directory that fails a check, or that git or the filesystem cannot answer for, is kept with a row naming why. Each
// decision of docs/adr/5812-worktree-residue-removal-guards.md is held by the code named in its comment below.

/** D1 harness identity: Claude Code names its worktree directories `agent-a<hex>`. */
const HARNESS_WORKTREE_NAME_RE = /^agent-a[0-9a-f]{7,}$/;
/** D1/D5: the reserved name a removal gives its directory before deleting it, so a crash leaves a recognisable stub. */
const STRANDED_REAP_NAME_RE = /^\.gsd-reap-[0-9a-f]{16}$/;
/** D3: entries the nested-repository walk reads in one candidate before it gives up and keeps the directory. */
const RESIDUE_WALK_LIMIT = 200000;
/** D4: the largest file compared byte for byte against the main checkout's copy. */
const RESIDUE_COPY_MAX_BYTES = 1024 * 1024;
/** D6: the most top-level names a `reaped` row lists in `contents`. */
const RESIDUE_CONTENTS_LIMIT = 50;
/**
 * D4: ignored paths that are secrets or user data, matched case-insensitively at any depth: `.env*` and `.secrets`
 * (and anything inside a directory so named), and everything under the root's `.planning/`. The list is a set of
 * patterns, not a classifier; extending it is adding a pathspec here with a test row.
 */
const RESIDUE_USER_DATA_PATHSPECS = [
  ':(icase,glob)**/.env*',
  ':(icase,glob)**/.env*/**',
  ':(icase,glob)**/.secrets',
  ':(icase,glob)**/.secrets/**',
  ':(icase,glob).planning/**',
];

/** D6: what the admin-directory pass saw. */
type AdminScan = 'scanned' | 'absent' | 'unreadable' | 'git_dir_unresolved' | 'default_branch_unresolved';
/** D6: what the residue pass saw. */
type ResidueScan = 'scanned' | 'absent' | 'unreadable' | 'aliased' | 'not_main_checkout' | 'top_unresolved' | 'git_mismatch';

interface ReapScan {
  admin_dir: AdminScan;
  residue_dir: ResidueScan;
}

/** #7122: `fs.Stats.ino` is a Number (53 bits); a Windows file id is 64, so two directories can compare equal as Numbers. */
interface ExactIdentity { dev: bigint; ino: bigint; birthtimeNs: bigint }

interface ResidueSweep {
  topLevel: string;
  claudeDir: string;
  root: string;
  rootIdent: { dev: number; ino: number; birthtimeMs: number };
  /** The root's exact identity when the sweep located it; null when it could not be read. */
  rootExact: ExactIdentity | null;
  names: string[];
  /** Canonical and resolved paths git listed BEFORE the sweep's own prune; null when git could not list them. */
  registered: Set<string> | null;
}

function canonicalPath(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

/**
 * D1 location. The root is `<main checkout top>/.claude/worktrees`, both directories real and not links, reached from
 * the main checkout (not a linked worktree) whose git directory is that top's own `.git`. The registrations are read
 * here, before the admin pass runs its `git worktree prune`: a registration is not protection, but a directory that
 * git lists is not residue, and a prune would end that listing.
 */
function locateResidueSweep(repoRoot: string, deps: WorktreeDeps): { scan: ResidueScan; sweep: ResidueSweep | null } {
  const execGit = deps.execGit || execGitDefault;
  const lstatSafe = deps.lstatSafe || defaultLstatSafe;
  const readDirSafe = deps.readDirSafe || defaultReadDirSafe;

  const probes = seamProbes();
  const top = probes.probeGitTopLevel(repoRoot, execGit);
  const dirs = probes.probeGitDirs(repoRoot, execGit);
  if (!gitResultOk(top) || !gitResultOk(dirs)) return { scan: 'top_unresolved', sweep: null };
  const [gitDirRaw, commonDirRaw] = dirs.stdout.replace(/\r\n/g, '\n').split('\n');
  if (!gitDirRaw || !commonDirRaw || !top.stdout.trim()) return { scan: 'top_unresolved', sweep: null };
  const topLevel = canonicalPath(top.stdout.trim());
  const gitDir = canonicalPath(path.resolve(repoRoot, gitDirRaw.trim()));
  const commonDir = canonicalPath(path.resolve(repoRoot, commonDirRaw.trim()));
  if (gitDir !== commonDir) return { scan: 'not_main_checkout', sweep: null };
  if (commonDir !== path.join(topLevel, '.git')) return { scan: 'git_mismatch', sweep: null };

  const claudeDir = path.join(topLevel, '.claude');
  const root = path.join(claudeDir, 'worktrees');
  const claudeStat = lstatSafe(claudeDir);
  if (claudeStat === null) return { scan: 'absent', sweep: null };
  if (claudeStat.isSymbolicLink() || !claudeStat.isDirectory()) return { scan: 'aliased', sweep: null };
  // The exact identity is read BEFORE the Number-typed stat: a root replaced between the two reads then leaves the
  // old directory's evidence paired with the new one, which the removal check rejects.
  const rootExact = (deps.identitySafe || defaultIdentitySafe)(root);
  const rootStat = lstatSafe(root);
  if (rootStat === null) return { scan: 'absent', sweep: null };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || canonicalPath(root) !== root) return { scan: 'aliased', sweep: null };
  const names = readDirSafe(root);
  if (names === null) return { scan: 'unreadable', sweep: null };

  const listed = execGit(['worktree', 'list', '--porcelain', '-z'], { cwd: topLevel });
  let registered: Set<string> | null = null;
  if (gitResultOk(listed)) {
    registered = new Set<string>();
    for (const field of listed.stdout.split('\0')) {
      if (!field.startsWith('worktree ')) continue;
      const listedPath = field.slice('worktree '.length);
      registered.add(canonicalPath(listedPath));
      registered.add(path.resolve(listedPath));
    }
  }
  return {
    scan: 'scanned',
    sweep: { topLevel, claudeDir, root, rootIdent: { dev: rootStat.dev, ino: rootStat.ino, birthtimeMs: rootStat.birthtimeMs }, rootExact, names, registered },
  };
}

interface ResidueWalk {
  entries: number;
  /** Newest mtime or ctime of the directory and everything in it. */
  newestMs: number;
  ageUnknown: boolean;
  nestedRepo: boolean;
  unreadable: boolean;
  overLimit: boolean;
  gitignores: string[];
}

/**
 * D3 walk: one pass that never follows a link, bounded at RESIDUE_WALK_LIMIT entries. It finds a repository at any
 * depth (a `.git` entry, or a bare `HEAD` + `objects` + `refs` layout, names case-folded), the newest timestamp of
 * any entry, and every `.gitignore` (D2 asks whether each is tracked).
 */
function walkResidue(dir: string, dirStat: fs.Stats, deps: WorktreeDeps): ResidueWalk {
  const limit = deps.residueWalkLimit ?? RESIDUE_WALK_LIMIT;
  const readDirSafe = deps.readDirSafe || ((d: string): string[] | null => readDirBounded(d, limit + 1));
  const lstatSafe = deps.lstatSafe || defaultLstatSafe;
  const out: ResidueWalk = {
    entries: 0,
    newestMs: Math.max(dirStat.mtimeMs, dirStat.ctimeMs),
    ageUnknown: false,
    nestedRepo: false,
    unreadable: false,
    overLimit: false,
    gitignores: [],
  };
  const stack: Array<{ abs: string; rel: string }> = [{ abs: dir, rel: '' }];
  while (stack.length > 0) {
    const { abs, rel } = stack.pop()!;
    const names = readDirSafe(abs);
    if (names === null) { out.unreadable = true; continue; }
    const folded = new Set(names.map((n) => n.toLowerCase()));
    if (folded.has('.git') || (folded.has('head') && folded.has('objects') && folded.has('refs'))) out.nestedRepo = true;
    for (const name of names) {
      out.entries += 1;
      if (out.entries > limit) { out.overLimit = true; return out; }
      const child = path.join(abs, name);
      const stat = lstatSafe(child);
      if (stat === null) { out.ageUnknown = true; continue; }
      out.newestMs = Math.max(out.newestMs, stat.mtimeMs, stat.ctimeMs);
      const childRel = rel === '' ? name : `${rel}/${name}`;
      // Any case: on a case-insensitive filesystem git reads `.GITIGNORE` as `.gitignore`. D2 compares the path exactly
      // against the tracked set, so a differently-cased untracked one counts as work.
      if (name.toLowerCase() === '.gitignore' && stat.isFile()) out.gitignores.push(childRel);
      if (stat.isDirectory() && !stat.isSymbolicLink()) stack.push({ abs: child, rel: childRel });
    }
  }
  return out;
}

/**
 * The names in a directory, at most `max` of them: the walk bound has to hold before a directory with millions of
 * entries is read in full, which `fs.readdirSync` would do. Null when the directory cannot be read.
 */
function readDirBounded(dir: string, max: number): string[] | null {
  let handle: fs.Dir | undefined;
  try {
    handle = fs.opendirSync(dir);
    const names: string[] = [];
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      names.push(entry.name);
      if (names.length >= max) break;
    }
    return names;
  } catch {
    return null;
  } finally {
    try { handle?.closeSync(); } catch { /* a read-only directory handle: nothing to lose */ }
  }
}

/**
 * Run `fn` with the path of an index file inside a temporary directory, removed afterwards (D2, D4). When the
 * temporary directory cannot be made, the answer is `unverified`: the candidate is kept, the verb carries on.
 */
function withThrowawayIndex<T>(fn: (indexFile: string) => T, unverified: T): T {
  let tmp: string;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-reap-index-'));
  } catch {
    return unverified;
  }
  try {
    return fn(path.join(tmp, 'index'));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* the directory holds only a throwaway index */ }
  }
}

type WorkVerdict = 'clean' | 'work' | 'unverified';

/**
 * D2: does the directory hold anything git lacks? It must match the tip of one harness branch, compared in a
 * throwaway index so neither the checkout's index nor the directory is touched: no modified or deleted file, no
 * untracked file that is not ignored, no untracked `.gitignore` at any depth (one holding `*` would hide everything,
 * itself included), and no content at a submodule path. This is the test `git worktree remove` applies without
 * `--force`. If git cannot compare against any branch the answer is `unverified`.
 *
 * #6512: a caller that must name what it found passes `held`; every path is added and every category is then collected
 * instead of stopping at the first (the caller bounds what it prints). The verdict is the same either way.
 * `ignoreDeleted` (wave cleanup only): a tracked file deleted in the folder is not work, since the folder merely lacks
 * it and removing the folder loses nothing.
 */
function residueHoldsWork(execGit: ExecGitFn, readDirSafe: (dir: string) => string[] | null, topLevel: string, dir: string, tips: string[], gitignores: string[], topNames: string[], held?: Set<string>, ignoreDeleted = false): WorkVerdict {
  let compared = false;
  for (const tip of tips) {
    const verdict = withThrowawayIndex((index): WorkVerdict => {
      let found = false;
      const note = (paths: string[]): void => {
        found = true;
        for (const p of paths) if (p !== '' && held !== undefined) held.add(p);
      };
      // Without `held` the first finding ends the check, as before; `found` is then never true at a later failure.
      const unverified = (): WorkVerdict => (found ? 'work' : 'unverified');
      // No fsmonitor and no hook: `read-tree` and `update-index` write the index, which fires `post-index-change`,
      // and the throwaway directory holds no hook. (A filter the repo itself configures still runs, as for `git status`.)
      const run = (args: string[]): GitResult => execGit(
        ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${path.dirname(index)}`, '--work-tree', dir, ...args],
        { cwd: topLevel, env: { GIT_INDEX_FILE: index } },
      );
      if (!gitResultOk(run(['read-tree', tip]))) return 'unverified';
      // `--refresh` exits 1 when a file differs from the index: that is the answer `diff-files` gives next, not a failure.
      const refreshed = run(['update-index', '-q', '--refresh']);
      if (refreshed.exitCode !== 0 && refreshed.exitCode !== 1) return 'unverified';
      const modified = run(['diff-files', '--name-only', ...(ignoreDeleted ? ['--diff-filter=d'] : []), '-z']);
      if (!gitResultOk(modified)) return 'unverified';
      if (modified.stdout !== '') {
        if (held === undefined) return 'work';
        note(modified.stdout.split('\0'));
      }
      const untracked = run(['ls-files', '--others', '--exclude-standard', '-z']);
      if (!gitResultOk(untracked)) return unverified();
      if (untracked.stdout !== '') {
        if (held === undefined) return 'work';
        note(untracked.stdout.split('\0'));
      }
      // The staged listing, a hundred top-level names at a time: one listing of a repository with many tracked paths
      // overflows the output buffer of a single git call, and the answer would be `unverified` for every candidate.
      const tracked = new Set<string>();
      const gitlinks: string[] = [];
      for (let from = 0; from < topNames.length; from += 100) {
        const staged = run(['ls-files', '-s', '-z', '--', ...topNames.slice(from, from + 100).map((n) => `:(literal)${n}`)]);
        if (!gitResultOk(staged)) return unverified();
        for (const record of staged.stdout.split('\0')) {
          const tab = record.indexOf('\t');
          if (tab === -1) continue;
          const rel = record.slice(tab + 1);
          tracked.add(rel);
          if (record.startsWith('160000')) gitlinks.push(rel);
        }
      }
      for (const ignoreFile of gitignores) {
        if (tracked.has(ignoreFile)) continue;
        if (held === undefined) return 'work';
        note([ignoreFile]);
      }
      for (const link of gitlinks) {
        const inside = readDirSafe(path.join(dir, link));
        if (inside !== null && inside.length > 0) {
          if (held === undefined) return 'work';
          note([link]);
        }
      }
      return found ? 'work' : 'clean';
    }, 'unverified');
    if (verdict === 'clean') return 'clean';
    if (verdict === 'work') compared = true;
  }
  return compared ? 'work' : 'unverified';
}

/**
 * D4: a file the harness copied from the main checkout (`.worktreeinclude`) is a regular file of at most 1 MiB with
 * the same bytes at the same path in the main checkout, and that path resolves outside the candidate: removing the
 * candidate loses nothing. Anything else (absent in the main checkout, different, not a regular file, unreadable, or
 * a main-checkout path that leads into the candidate through a link) is not a copy.
 */
function isHarnessCopy(topLevel: string, dir: string, realDir: string, rel: string): boolean {
  try {
    const mine = path.join(dir, rel);
    const theirs = path.join(topLevel, rel);
    const a = fs.lstatSync(mine);
    const b = fs.lstatSync(theirs);
    if (!a.isFile() || !b.isFile() || a.size > RESIDUE_COPY_MAX_BYTES || b.size > RESIDUE_COPY_MAX_BYTES) return false;
    if (isContainedIn(canonicalPath(theirs), realDir)) return false;
    return fs.readFileSync(mine).equals(fs.readFileSync(theirs));
  } catch {
    return false;
  }
}

/**
 * D4 (maintainer ruling on #5812): ignored files are disposable, except an ignored secret or user-data file the
 * harness did not create. Listed with `git ls-files --others --ignored` against an empty throwaway index, so every
 * ignored match is seen, including files inside a wholly ignored directory such as `node_modules/`.
 */
function residueHoldsUserData(execGit: ExecGitFn, topLevel: string, dir: string, held?: Set<string>): 'none' | 'present' | 'unverified' {
  return withThrowawayIndex((index): 'none' | 'present' | 'unverified' => {
    const listed = execGit(
      ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${path.dirname(index)}`, '--work-tree', dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...RESIDUE_USER_DATA_PATHSPECS],
      { cwd: topLevel, env: { GIT_INDEX_FILE: index } },
    );
    if (!gitResultOk(listed)) return 'unverified';
    const realDir = canonicalPath(dir);
    // #6512: with `held` every offending path is collected, not just the first.
    let present = false;
    for (const rel of listed.stdout.split('\0')) {
      if (rel === '' || isHarnessCopy(topLevel, dir, realDir, rel)) continue;
      if (held === undefined) return 'present';
      present = true;
      held.add(rel);
    }
    return present ? 'present' : 'none';
  }, 'unverified');
}

/**
 * D5 removal protocol: check again, rename to a reserved `.gsd-reap-<16 hex>` name, check it landed, then remove it.
 * `fs.rmSync` recursive unlinks a nested symlink or junction rather than following it. A removal that stops partway
 * is renamed back and reported, because part of it may already be gone. When a rename back fails, the row names the
 * reserved path, since that is where the files are.
 */
function removeResidue(sweep: ResidueSweep, dir: string, expected: fs.Stats, expectedExact: ExactIdentity | null, stranded: boolean, deps: WorktreeDeps, results: ReapResult[]): void {
  const outcome = reapDirectory(
    { dirs: [sweep.claudeDir, sweep.root], root: sweep.root, rootIdent: sweep.rootIdent, rootExact: sweep.rootExact },
    dir, expected, expectedExact, stranded, deps,
  );
  if (outcome.kind === 'skipped') results.push({ path: outcome.at, status: 'skipped', reason: outcome.reason });
  else if (outcome.kind === 'reaped') results.push({ path: dir, status: 'reaped', reason: 'unregistered_residue', contents: outcome.contents });
}

/**
 * #6512 (ADR-5812 decision 8): the directory a removed folder sits directly in, and what that directory must still
 * match. The residue sweep passes `.claude` and `.claude/worktrees`; wave cleanup passes the folder's own parent.
 */
interface ReapParent {
  /** Directories that must still be real (not linked) directories, outermost first; the last is `root`. */
  dirs: string[];
  root: string;
  rootIdent: { dev: number; ino: number; birthtimeMs: number };
  rootExact: ExactIdentity | null;
}

/** What the D5 protocol did: removed the folder, kept it with a reason, or found it already taken by someone else. */
type ReapOutcome =
  | { kind: 'reaped'; contents: string[] }
  | { kind: 'skipped'; at: string; reason: string }
  | { kind: 'gone' };

/** The ONE D5 removal protocol, shared by the residue sweep and wave cleanup so the two cannot drift. */
function reapDirectory(sweep: ReapParent, dir: string, expected: fs.Stats, expectedExact: ExactIdentity | null, stranded: boolean, deps: WorktreeDeps): ReapOutcome {
  const lstatSafe = deps.lstatSafe || defaultLstatSafe;
  const renameDir = deps.renameDir || renameWithRetry;
  const removeDir = deps.removeDir || defaultRemoveDir;
  const identitySafe = deps.identitySafe || defaultIdentitySafe;
  const skip = (at: string, reason: string): ReapOutcome => ({ kind: 'skipped', at, reason });

  const rootStillSafe = (): boolean => {
    for (const guarded of sweep.dirs) {
      const guardedStat = lstatSafe(guarded);
      if (guardedStat === null || !guardedStat.isDirectory() || guardedStat.isSymbolicLink()) return false;
    }
    return canonicalPath(sweep.root) === sweep.root;
  };
  const isDirectChild = (p: string): boolean => path.dirname(canonicalPath(p)) === sweep.root;
  // An inode of 0 is "unknown" (some network and FAT volumes): then the birth time has to match as well.
  const sameIdentity = (a: fs.Stats, b: { dev: number; ino: number; birthtimeMs: number }): boolean =>
    a.dev === b.dev && a.ino === b.ino && (a.ino !== 0 || a.birthtimeMs === b.birthtimeMs);
  // #7122: the same question asked with the full-width ids. A path whose identity cannot be read now, or was not read
  // when the sweep looked, is not known to be the same directory.
  const sameExact = (p: string, want: ExactIdentity | null): boolean => {
    if (want === null) return false;
    const now = identitySafe(p);
    return now !== null && now.dev === want.dev && now.ino === want.ino && (now.ino !== 0n || now.birthtimeNs === want.birthtimeNs);
  };

  // 1. Right before removing: the chain is still real directories, and the candidate is still a real directory
  //    with no `.git` entry, directly inside the root.
  //    It must also be the very directory the checks read (device and inode), under the same root: a directory
  //    swapped in while git was being asked would otherwise be removed on the old directory's evidence.
  const stat = lstatSafe(dir);
  const rootNow = lstatSafe(sweep.root);
  if (!rootStillSafe() || rootNow === null || !sameIdentity(rootNow, sweep.rootIdent) || !sameExact(sweep.root, sweep.rootExact)
    || stat === null || stat.isSymbolicLink() || !stat.isDirectory() || !sameIdentity(stat, expected) || !sameExact(dir, expectedExact)
    || lstatSafe(path.join(dir, '.git')) !== null || !isDirectChild(dir)) {
    return skip(dir, 'residue_unreadable');
  }

  let target = dir;
  if (!stranded) {
    // 2. Rename to an unguessable reserved name inside the root.
    const reserved = path.join(sweep.root, `.gsd-reap-${crypto.randomBytes(8).toString('hex')}`);
    try {
      renameDir(dir, reserved);
    } catch {
      // The candidate is gone and the root is the same directory (device and inode): a concurrent sweep took it,
      // and reports it, so this sweep reports no row. A root that was moved or recreated gets the failure row.
      const parent = lstatSafe(sweep.root);
      if (lstatSafe(dir) === null && parent !== null && sameIdentity(parent, sweep.rootIdent) && sameExact(sweep.root, sweep.rootExact)) return { kind: 'gone' };
      return skip(dir, 'residue_remove_failed');
    }
    // 3. It must have landed where expected, as a real directory; otherwise put it back.
    const landed = lstatSafe(reserved);
    if (landed === null || landed.isSymbolicLink() || !landed.isDirectory() || !isDirectChild(reserved) || !sameIdentity(landed, expected) || !sameExact(reserved, expectedExact)) {
      try { renameDir(reserved, dir); return skip(dir, 'residue_unreadable'); } catch { return skip(reserved, 'residue_unreadable'); }
    }
    target = reserved;
  }

  // 4. Remove it. What the row reports it held is read from the directory itself now, not from the earlier look. A
  //    removal that throws partway is renamed back (the reserved path is named when that fails too).
  const held = (deps.readDirSafe || ((d: string): string[] | null => readDirBounded(d, RESIDUE_CONTENTS_LIMIT + 1)))(target);
  const contents = [...(held ?? [])].sort().slice(0, RESIDUE_CONTENTS_LIMIT);
  try {
    removeDir(target);
  } catch {
    if (target === dir) return skip(dir, 'residue_remove_incomplete');
    try { renameDir(target, dir); return skip(dir, 'residue_remove_incomplete'); } catch { return skip(target, 'residue_remove_incomplete'); }
  }
  return { kind: 'reaped', contents };
}

/** The sweep itself: every direct child of the root is either not a candidate, kept with a row, or removed. */
function findUnregisteredResidue(sweep: ResidueSweep, repoRoot: string, deps: WorktreeDeps, results: ReapResult[]): void {
  const execGit = deps.execGit || execGitDefault;
  const lstatSafe = deps.lstatSafe || defaultLstatSafe;
  const identitySafe = deps.identitySafe || defaultIdentitySafe;
  const walkLimit = deps.residueWalkLimit ?? RESIDUE_WALK_LIMIT;
  const readDirSafe = deps.readDirSafe || ((d: string): string[] | null => readDirBounded(d, walkLimit + 1));
  const guardMs = deps.reapMtimeGuardMs !== undefined ? deps.reapMtimeGuardMs : REAP_MTIME_GUARD_MS;
  const nowMs = deps.nowMs ?? Date.now();
  const cwd = canonicalPath(deps.cwd ?? process.cwd());
  const sweepRoot = canonicalPath(repoRoot);
  const skip = (at: string, reason: string): void => { results.push({ path: at, status: 'skipped', reason }); };

  for (const name of [...sweep.names].sort()) {
    const dir = path.join(sweep.root, name);
    // #7122: the full-width identity is read before the Number-typed stat, so a directory swapped in between the two
    // reads fails the removal check instead of lending its identity to the old directory's evidence.
    const exact = identitySafe(dir);
    const stat = lstatSafe(dir);
    // A link or a plain file is not a candidate; links are never followed.
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (lstatSafe(path.join(dir, '.git')) !== null) continue;
    const topNames = readDirSafe(dir);
    // D1 harness identity: the reserved removal name is trusted by contract and needs neither the harness name nor a branch.
    const stranded = STRANDED_REAP_NAME_RE.test(name);
    // An empty directory is not residue, except a reserved-name stub a removal left empty: that one is finished off.
    if (topNames !== null && topNames.length === 0 && !stranded) continue;
    // A directory that could be a candidate (a real, non-empty one without a `.git` entry) gets a row for a
    // registration list git could not give; a link, a file, a checkout and an empty directory do not.
    if (sweep.registered === null) { skip(dir, 'worktree_list_failed'); continue; }
    if (sweep.registered.has(canonicalPath(dir)) || sweep.registered.has(path.resolve(dir))) continue;
    if (topNames === null) { skip(dir, 'residue_unreadable'); continue; }

    const tips: string[] = [];
    if (!stranded) {
      if (!HARNESS_WORKTREE_NAME_RE.test(name)) { skip(dir, 'residue_not_harness_named'); continue; }
      for (const branch of [name, `worktree-${name}`]) {
        const tip = execGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: sweep.topLevel });
        if (gitResultOk(tip) && tip.stdout.trim() !== '') tips.push(tip.stdout.trim());
      }
      if (tips.length === 0) { skip(dir, 'residue_no_harness_branch'); continue; }
    }

    // D3 disqualifiers.
    const tracked = execGit(['ls-files', '-z', '--', `:(icase,literal).claude/worktrees/${name}`], { cwd: sweep.topLevel });
    if (!gitResultOk(tracked)) { skip(dir, 'residue_unverified'); continue; }
    if (tracked.stdout !== '') { skip(dir, 'residue_tracked'); continue; }
    const realDir = canonicalPath(dir);
    if (isContainedIn(cwd, realDir) || isContainedIn(sweepRoot, realDir)) { skip(dir, 'residue_contains_cwd'); continue; }
    const walk = walkResidue(dir, stat, deps);
    if (walk.nestedRepo) { skip(dir, 'residue_contains_repository'); continue; }
    if (walk.overLimit) { skip(dir, 'residue_unverified'); continue; }
    if (walk.unreadable) { skip(dir, 'residue_unreadable'); continue; }
    if (walk.ageUnknown) { skip(dir, 'residue_age_unknown'); continue; }
    // It, or anything in it, younger than the race guard may still be in use (a stranded stub: another sweep's removal
    // in progress): left in place without a row.
    if (nowMs - walk.newestMs < guardMs) continue;

    // D2: nothing git lacks. A reserved-name stub passed this in the sweep that renamed it.
    if (!stranded) {
      const work = residueHoldsWork(execGit, readDirSafe, sweep.topLevel, dir, tips, walk.gitignores, topNames);
      if (work === 'work') { skip(dir, 'residue_has_work'); continue; }
      if (work === 'unverified') { skip(dir, 'residue_unverified'); continue; }
    }
    // D4: no ignored secret or user-data file the harness did not create.
    const data = residueHoldsUserData(execGit, sweep.topLevel, dir);
    if (data === 'present') { skip(dir, 'residue_has_user_data'); continue; }
    if (data === 'unverified') { skip(dir, 'residue_unverified'); continue; }

    removeResidue(sweep, dir, stat, exact, stranded, deps, results);
  }
}

type HalfRemovedRemoval = { ok: true } | { ok: false; reason: string; stderr: string };

/**
 * #6512 (ADR-5812 decision 8): remove the folder of a half-removed worktree (no `.git` entry, still registered) after
 * its branch merged. The folder is compared against the merged branch's tip with the decision 2, 3 and 4 checks (the
 * age guard is dropped: the executor has returned and the merge was just verified), then removed by the decision 5
 * protocol with the folder's own parent as the root. Anything held, or not verifiable, keeps the folder and names why.
 */
function removeHalfRemovedWorktree(repoRoot: string, worktreePath: string, branch: string, deps: WorktreeDeps): HalfRemovedRemoval {
  const execGit = deps.execGit || execGitDefault;
  const lstatSafe = deps.lstatSafe || defaultLstatSafe;
  const identitySafe = deps.identitySafe || defaultIdentitySafe;
  const walkLimit = deps.residueWalkLimit ?? RESIDUE_WALK_LIMIT;
  const readDirSafe = deps.readDirSafe || ((d: string): string[] | null => readDirBounded(d, walkLimit + 1));
  const unverified = (what: string): HalfRemovedRemoval => ({ ok: false, reason: 'worktree_has_work', stderr: `worktree ${worktreePath} kept: ${what} could not be verified` });
  // At most RESIDUE_CONTENTS_LIMIT paths are named; the rest are counted.
  const holds = (what: string, paths: string[]): HalfRemovedRemoval => {
    const named = paths.slice(0, RESIDUE_CONTENTS_LIMIT).map(neutralizeName).join(', ');
    const more = paths.length > RESIDUE_CONTENTS_LIMIT ? `, +${paths.length - RESIDUE_CONTENTS_LIMIT} more` : '';
    return {
      ok: false,
      reason: 'worktree_has_work',
      stderr: `worktree ${worktreePath} kept: ${what}${paths.length > 0 ? `: ${named}${more}` : ''}`,
    };
  };

  const top = canonicalPath(repoRoot);
  const resolved = path.resolve(repoRoot, worktreePath);
  // The parent chain is checked as written, below the repository root, before it is canonicalised: the residue sweep
  // refuses a linked `.claude` or `.claude/worktrees`, and this path must not follow one either.
  const linkedAt = firstNonDirectoryBelow(repoRoot, path.dirname(resolved), lstatSafe);
  if (linkedAt !== null) {
    return { ok: false, reason: 'worktree_remove_failed', stderr: `worktree ${worktreePath} kept: ${neutralizeName(linkedAt)} is not a real directory` };
  }
  const parentDir = canonicalPath(path.dirname(resolved));
  const dir = path.join(parentDir, path.basename(resolved));
  // The exact identity is read before the Number-typed stat, as the sweep does.
  const exact = identitySafe(dir);
  const stat = lstatSafe(dir);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory() || !dotGitConfirmedAbsent(path.join(dir, '.git'), lstatSafe)) return unverified('its folder state');

  const tip = execGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: top });
  if (!gitResultOk(tip) || tip.stdout.trim() === '') return unverified(`branch ${branch}`);

  // D3 disqualifiers, except the age guard.
  const rel = path.relative(top, dir);
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const tracked = execGit(['ls-files', '-z', '--', `:(icase,literal)${rel.split(path.sep).join('/')}`], { cwd: top });
    if (!gitResultOk(tracked)) return unverified('whether the main checkout tracks it');
    if (tracked.stdout !== '') return holds('the main checkout tracks files at its path', []);
  }
  const realDir = canonicalPath(dir);
  if (isContainedIn(canonicalPath(deps.cwd ?? process.cwd()), realDir) || isContainedIn(top, realDir)) return holds('it holds the working directory or the repository root', []);
  const walk = walkResidue(dir, stat, deps);
  if (walk.nestedRepo) return holds('it contains a repository', []);
  if (walk.overLimit || walk.unreadable || walk.ageUnknown) return unverified('its contents');
  const topNames = readDirSafe(dir);
  if (topNames === null) return unverified('its contents');

  // D2: nothing git lacks, against the merged branch's tip.
  const work = new Set<string>();
  const workVerdict = residueHoldsWork(execGit, readDirSafe, top, dir, [tip.stdout.trim()], walk.gitignores, topNames, work, true);
  if (workVerdict === 'work') return holds('it holds content its branch lacks', [...work]);
  if (workVerdict === 'unverified') return unverified('its content against the branch');
  // D4: no ignored secret or user-data file the harness did not create.
  const data = new Set<string>();
  const dataVerdict = residueHoldsUserData(execGit, top, dir, data);
  if (dataVerdict === 'present') return holds('it holds ignored user data', [...data]);
  if (dataVerdict === 'unverified') return unverified('its ignored files');

  // D5 with the folder's parent as the root.
  const parentExact = identitySafe(parentDir);
  const parentStat = lstatSafe(parentDir);
  if (parentStat === null || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return { ok: false, reason: 'worktree_remove_failed', stderr: `worktree ${worktreePath} kept: its parent directory is not a real directory` };
  }
  const outcome = reapDirectory(
    { dirs: [parentDir], root: parentDir, rootIdent: { dev: parentStat.dev, ino: parentStat.ino, birthtimeMs: parentStat.birthtimeMs }, rootExact: parentExact },
    dir, stat, exact, false, deps,
  );
  if (outcome.kind === 'skipped') return { ok: false, reason: 'worktree_remove_failed', stderr: `worktree folder ${neutralizeName(outcome.at)} kept: ${outcome.reason}` };
  return { ok: true };
}

/**
 * Both passes, and which of them actually looked (D6): `reaped: 0` from a pass that did not look is not an all-clear.
 * The residue location and registrations are read first, because the admin pass ends with `git worktree prune`.
 */
function reapOrphanWorktreesDetailed(repoRoot: string, deps: WorktreeDeps = {}): { results: ReapResult[]; scan: ReapScan } {
  const located = locateResidueSweep(repoRoot, deps);
  const admin = reapAdminDirEntries(repoRoot, deps);
  const results: ReapResult[] = admin.results ?? [];
  if (located.sweep !== null) findUnregisteredResidue(located.sweep, repoRoot, deps, results);
  return { results, scan: { admin_dir: admin.scan, residue_dir: located.scan } };
}

function reapOrphanWorktrees(repoRoot: string, deps: WorktreeDeps = {}): ReapResult[] {
  return reapOrphanWorktreesDetailed(repoRoot, deps).results;
}

/**
 * Names under `.claude/worktrees` (and the top-level names a removed directory held) come from a repository or a
 * branch's tree, and the verb's stdout reaches an agent's context: control, bidirectional and zero-width characters
 * are written as `\uXXXX` text. Only those are changed, so an ordinary path, a Windows backslash included, is intact.
 */
function neutralizeName(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/** The reasons a kept residue directory can carry; `worktree.reap-orphans` counts them on stderr (D6). */
const RESIDUE_KEPT_REASON_RE = /^(residue_|worktree_list_failed$)/;

/** D6 stderr: removed directories and what each held, kept ones counted by reason, a removal that stopped partway, and a location not swept. */
function describeResidueReport(results: ReapResult[], scan: ReapScan | null): string[] {
  const lines: string[] = [];
  const token = (value: string): string => formatDiagnosticToken(Array.from(value).slice(0, 64).join(''));
  for (const row of results) {
    if (row.status !== 'reaped' || row.reason !== 'unregistered_residue') continue;
    const held = (row.contents ?? []).slice(0, 5).map(token);
    const more = (row.contents ?? []).length > 5 ? ', ...' : '';
    lines.push(`[gsd] worktree.reap-orphans: removed residue ${token(path.basename(row.path))} holding ${held.length === 0 ? 'nothing' : held.join(', ')}${more}\n`);
  }
  const counts = new Map<string, number>();
  for (const row of results) {
    if (row.status === 'skipped' && RESIDUE_KEPT_REASON_RE.test(row.reason)) counts.set(row.reason, (counts.get(row.reason) ?? 0) + 1);
  }
  if (counts.size > 0) {
    lines.push(`[gsd] worktree.reap-orphans: kept residue directories: ${[...counts].map(([reason, n]) => `${reason}=${n}`).join(', ')}\n`);
  }
  for (const row of results) {
    if (row.status === 'skipped' && row.reason === 'residue_remove_incomplete') {
      lines.push(`[gsd] worktree.reap-orphans: a removal stopped partway; what is left is at ${token(row.path)}\n`);
    }
  }
  if (scan !== null && scan.residue_dir !== 'scanned' && scan.residue_dir !== 'absent') {
    lines.push(`[gsd] worktree.reap-orphans: .claude/worktrees was not swept (${scan.residue_dir})\n`);
  }
  if (scan !== null && scan.admin_dir !== 'scanned' && scan.admin_dir !== 'absent') {
    lines.push(`[gsd] worktree.reap-orphans: .git/worktrees was not scanned (${scan.admin_dir})\n`);
  }
  return lines;
}



// ─── reapOrphanWorktrees deps helpers ─────────────────────────────────────────

/**
 * Liveness probe for a lock-owner PID — FAILS CLOSED (#3057).
 *
 * `ESRCH` ("no such process") is the ONLY outcome that proves the owner is
 * gone. Every other failure means the probe could not determine liveness:
 *   - `EPERM` — the process exists, we just may not signal it;
 *   - `TypeError` / `ERR_INVALID_ARG_TYPE` — `process.kill` accepts a pid up
 *     to 2147483647 and REJECTS 2147483648 and above (measured), so a finite
 *     but out-of-range pid never reaches the OS at all;
 *   - anything else — an outcome this helper does not recognise.
 *
 * The return value feeds a DESTRUCTIVE decision (`git worktree remove
 * --force`), so an unrecognised failure must never read as "dead". Hence the
 * inversion: only ESRCH returns false; everything else returns true (alive,
 * do not reap).
 */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null | undefined)?.code !== 'ESRCH';
  }
}

function defaultReadDirSafe(dir: string): string[] | null {
  try { return fs.readdirSync(dir); } catch { return null; }
}

function defaultReadFileSafe(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function defaultMtimeSafe(file: string): Date | null {
  try { return fs.statSync(file).mtime; } catch { return null; }
}

function defaultLstatSafe(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

/**
 * #6512: the first directory on the chain from `base` down to `parent` (as written, nothing canonicalised) that is
 * missing, linked, or not a directory; null when the chain is clean or `parent` is not below `base`.
 */
function firstNonDirectoryBelow(base: string, parent: string, lstatSafe: (p: string) => fs.Stats | null): string | null {
  const rel = path.relative(base, parent);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null; // allow-handrolled-containment: an ancestor-walk guard that must stay lexical, since the unresolved chain (links included) is what is inspected
  let current = base;
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    const stat = lstatSafe(current);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return current;
  }
  return null;
}

/**
 * #6512: a `.git` entry is missing only when the filesystem says ENOENT. `lstatSafe` answers null for every failure, so
 * a registered worktree whose folder cannot be read (EACCES) would read as half-removed and be torn down. Any other
 * errno means "could not be read", which keeps the pre-#6512 path.
 */
function dotGitConfirmedAbsent(gitEntry: string, lstatSafe: (p: string) => fs.Stats | null): boolean {
  if (lstatSafe(gitEntry) !== null) return false;
  try {
    fs.lstatSync(gitEntry);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

function defaultIdentitySafe(p: string): ExactIdentity | null {
  try {
    const s = fs.lstatSync(p, { bigint: true });
    return { dev: s.dev, ino: s.ino, birthtimeNs: s.birthtimeNs };
  } catch {
    return null;
  }
}

// `fs.rmSync` with `recursive` unlinks a symlink or junction inside the tree without following it, so a
// `node_modules` reparse point never reaches its target (the reason agents/gsd-code-fixer.md forbids `rm -rf`).
// A transient Windows lock on a file inside the tree is retried a few times (local/require-fs-op-fallback).
function defaultRemoveDir(dir: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === undefined || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(code)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

function cmdWorktreeReapOrphans(ctx: ProjectContext, deps: RecordAgentCmdDeps & WorktreeDeps = {}): void {
  requireProjectContext(ctx, 'cmdWorktreeReapOrphans');
  const write = deps.write || ((s: string) => process.stdout.write(s));
  const writeErr = deps.writeErr || ((s: string) => process.stderr.write(s));
  let result: ReapResult[];
  let scan: ReapScan | null = null;
  try {
    ({ results: result, scan } = reapOrphanWorktreesDetailed(ctx.worktreeRoot, deps));
  } catch (err) {
    // Surface failure as a one-line warning; keep exit-zero so workflows don't break.
    writeErr(`[gsd] worktree.reap-orphans failed: ${err && (err as Error).message ? (err as Error).message : String(err)}\n`);
    result = [];
  }
  for (const line of describeResidueReport(result, scan)) writeErr(line);
  const skippedCount = result.filter((r) => r.status === 'skipped' && !RESIDUE_KEPT_REASON_RE.test(r.reason)).length;
  if (skippedCount > 0) {
    // Surface skipped entries so operators are aware of unresolved orphans.
    writeErr(`[gsd] worktree.reap-orphans: ${skippedCount} orphan(s) skipped (run with DEBUG=1 for details)\n`);
  }
  const entries = result.map((row) => ({
    ...row,
    path: neutralizeName(row.path),
    ...(row.contents === undefined ? {} : { contents: row.contents.map((name) => neutralizeName(Array.from(name).slice(0, 64).join(''))) }),
  }));
  write(`${JSON.stringify({ ok: true, reaped: result.filter((r) => r.status === 'reaped').length, entries, scan }, null, 2)}\n`);
}

// ─── Worker lifecycle records (#4624) ────────────────────────────────────────
// Durable per-worker launch/terminal state for the orchestrator-worktree
// backend. The dispatch fragment spawns external executor processes with a
// bare background `wait`; when the orchestrator's turn ends before a worker
// finishes, nothing records the launch or guarantees reconciliation, and a
// resumed session has no state to recover — it re-derives everything from
// manual PID/log discovery. These records persist the launch identity, the
// result location, and the terminal outcome as a small JSON file beside the
// worktree (NOT inside it — cleanup removes the worktree; the record must
// survive it), so `worker-status` can answer "who was dispatched, is it
// still running, did it finish its artifacts, does it need reconciliation"
// deterministically on resume.

/** Path of the lifecycle record for a worktree: a SIBLING of the worktree dir. */
function workerRecordPath(worktreePath: string): string {
  return `${worktreePath}.worker.json`;
}

interface WorkerRecord {
  agentId: string;
  pid: number;
  plan: string;
  worktreePath: string;
  summaryPath: string;
  logFile: string;
  startedAt: string;
  state: 'running' | 'complete';
  exitCode: number | null;
  note: string;
  completedAt: string | null;
  /** #6303 (ADR-3711 D8): the foreign runtime this worker was spawned on; absent on a host-runtime worker. */
  executorRuntime?: string;
}

const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);

// local/require-fs-op-fallback: a concurrent reader or antivirus scanner can
// transiently hold the rename target open on Windows (DEFECT.WINDOWS-FS-OPS) —
// bounded retry on the transient errnos, per the house pattern.
function renameWithRetry(tmp: string, target: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code && RENAME_RETRY_ERRNOS.has(code) && attempt < 3) {
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) { /* bounded spin: transient locks clear in <100ms */ }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function writeWorkerRecord(
  recordPath: string,
  record: WorkerRecord,
  deps: Record<string, unknown> = {}
): void {
  const writeFile = (deps.writeFile as ((p: string, d: string) => void)) || ((p: string, d: string) => fs.writeFileSync(p, d));
  const tmp = `${recordPath}.tmp-${process.pid}`;
  writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameWithRetry(tmp, recordPath);
}

function cmdWorktreeWorkerRecord(ctx: ProjectContext, args: string[] = [], deps: Record<string, unknown> = {}): void {
  requireProjectContext(ctx, 'cmdWorktreeWorkerRecord');
  const cwd = ctx.projectRoot; // paths only; this verb runs no git
  const flag = (name: string): string => {
    const i = args.indexOf(name);
    if (i < 0 || i + 1 >= args.length) return '';
    return args[i + 1];
  };
  const write = (deps.write as ((s: string) => void)) || ((s: string) => process.stdout.write(s));
  const writeErr = (deps.writeErr as ((s: string) => void)) || ((s: string) => process.stderr.write(s));

  const worktreePath = flag('--path');
  const pidText = flag('--pid');
  const plan = flag('--plan');
  const summaryPath = flag('--summary-path');
  const logFile = flag('--log-file');
  const executorRuntime = flag('--executor-runtime');
  if (!worktreePath || !pidText || !plan || !summaryPath) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree worker-record --path <worktree> --pid <pid> --plan <plan_number> --summary-path <path> [--log-file <path>] [--executor-runtime <runtime>]\n');
    process.exitCode = 2;
    return;
  }
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) {
    writeErr(`[gsd] worktree.worker-record: invalid --pid: ${pidText}\n`);
    process.exitCode = 2;
    return;
  }

  const resolvedWorktree = path.resolve(cwd, worktreePath);
  const recordPath = workerRecordPath(resolvedWorktree);
  const readFile = (deps.readFile as ((p: string) => string)) || ((p: string) => fs.readFileSync(p, 'utf8'));
  let existing: WorkerRecord | null = null;
  try {
    existing = JSON.parse(readFile(recordPath)) as WorkerRecord;
  } catch { /* no record yet — first dispatch for this worktree */ }
  if (existing && existing.state === 'running') {
    // Duplicate-dispatch guard (#4624): a running record means a resumed
    // session re-entered the dispatch step. The worker must be reconciled
    // (worker-status → completion-reconciliation), never re-spawned.
    const hint = 'A worker is already recorded RUNNING for this worktree. Reconcile it (worktree worker-status, then execute-phase/steps/completion-reconciliation.md) before any new dispatch — never re-dispatch a recorded plan.';
    writeErr(`[gsd] worktree.worker-record: already_running — ${hint}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'already_running', hint, record: existing }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const record: WorkerRecord = {
    agentId: path.basename(resolvedWorktree),
    pid,
    plan,
    worktreePath: resolvedWorktree,
    summaryPath: path.resolve(cwd, summaryPath),
    logFile: logFile ? path.resolve(cwd, logFile) : '',
    startedAt: new Date().toISOString(),
    state: 'running',
    exitCode: null,
    note: '',
    completedAt: null,
    ...(executorRuntime ? { executorRuntime } : {}),
  };
  try {
    writeWorkerRecord(recordPath, record, deps);
  } catch (err) {
    writeErr(`[gsd] worktree.worker-record: write_failed — ${(err as Error).message}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'write_failed', error: (err as Error).message }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  write(`${JSON.stringify({ ok: true, record }, null, 2)}\n`);
}

function workerStatusView(
  record: WorkerRecord,
  deps: Record<string, unknown> = {}
): Record<string, unknown> {
  // Only ESRCH is dead (defaultIsPidAlive contract): a verdict feeding a
  // merge/reconcile decision must fail toward ALIVE on unrecognized errnos.
  const pidAlive = (deps.isPidAlive as ((pid: number) => boolean)) || defaultIsPidAlive;
  const exists = (deps.existsSync as ((p: string) => boolean)) || fs.existsSync;
  const summaryExists = exists(record.summaryPath);
  const alive = record.state === 'running' && pidAlive(record.pid);
  return {
    agentId: record.agentId,
    pid: record.pid,
    plan: record.plan,
    worktreePath: record.worktreePath,
    summaryPath: record.summaryPath,
    logFile: record.logFile,
    state: record.state,
    exitCode: record.exitCode,
    note: record.note,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    pidAlive: record.state === 'running' ? alive : null,
    summaryExists,
    needsReconciliation: record.state === 'running' && !alive,
  };
}

function readWorkerRecordsFromRoot(
  root: string,
  readFile: (p: string) => string,
  readdir: (p: string) => string[]
): { path: string; record: WorkerRecord }[] {
  let entries: string[] = [];
  try {
    entries = readdir(root).filter((f) => f.endsWith('.worker.json'));
  } catch { /* root missing — no workers ever recorded */ return []; }
  const out: { path: string; record: WorkerRecord }[] = [];
  for (const entry of entries) {
    const recordPath = path.join(root, entry);
    try {
      out.push({ path: recordPath, record: JSON.parse(readFile(recordPath)) as WorkerRecord });
    } catch { // a torn/partial record must not hide the others
      out.push({ path: recordPath, record: null as unknown as WorkerRecord });
    }
  }
  return out;
}

function cmdWorktreeWorkerStatus(ctx: ProjectContext, args: string[] = [], deps: Record<string, unknown> = {}): void {
  requireProjectContext(ctx, 'cmdWorktreeWorkerStatus');
  const cwd = ctx.projectRoot; // paths only; this verb runs no git
  const flag = (name: string): string => {
    const i = args.indexOf(name);
    if (i < 0 || i + 1 >= args.length) return '';
    return args[i + 1];
  };
  const write = (deps.write as ((s: string) => void)) || ((s: string) => process.stdout.write(s));
  const writeErr = (deps.writeErr as ((s: string) => void)) || ((s: string) => process.stderr.write(s));

  const worktreePath = flag('--path');
  const root = flag('--root');
  if (!worktreePath === !root) { // exactly one of the two
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree worker-status (--path <worktree> | --root <worktrees-dir>)\n');
    process.exitCode = 2;
    return;
  }
  const readFile = (deps.readFile as ((p: string) => string)) || ((p: string) => fs.readFileSync(p, 'utf8'));
  const readdir = (deps.readdir as ((p: string) => string[])) || ((p: string) => fs.readdirSync(p));

  const views: Record<string, unknown>[] = [];
  if (worktreePath) {
    const recordPath = workerRecordPath(path.resolve(cwd, worktreePath));
    let record: WorkerRecord | null = null;
    let unreadable = false;
    try {
      record = JSON.parse(readFile(recordPath)) as WorkerRecord;
    } catch {
      // A record that exists but cannot be parsed is NOT "never dispatched" —
      // conflating the two invites a re-dispatch. Surface it as a candidate.
      unreadable = fs.existsSync(recordPath);
    }
    if (unreadable) {
      // exists but unparseable — a reconciliation candidate, never "never dispatched"
      views.push({ state: 'unreadable', needsReconciliation: true, recordPath });
    } else if (record) {
      views.push(workerStatusView(record, deps));
    } else {
      // no record file: genuinely never dispatched (found:false)
      write(`${JSON.stringify({ ok: true, found: false, workers: [] }, null, 2)}\n`);
      return;
    }
  } else {
    for (const { record } of readWorkerRecordsFromRoot(path.resolve(cwd, root), readFile, readdir)) {
      if (!record) { // torn record is itself a reconciliation candidate
        views.push({ state: 'unreadable', needsReconciliation: true });
        continue;
      }
      views.push(workerStatusView(record, deps));
    }
  }
  write(`${JSON.stringify({ ok: true, found: true, workers: views }, null, 2)}\n`);
}

function cmdWorktreeWorkerComplete(ctx: ProjectContext, args: string[] = [], deps: Record<string, unknown> = {}): void {
  requireProjectContext(ctx, 'cmdWorktreeWorkerComplete');
  const cwd = ctx.projectRoot; // paths only; this verb runs no git
  const flag = (name: string): string => {
    const i = args.indexOf(name);
    if (i < 0 || i + 1 >= args.length) return '';
    return args[i + 1];
  };
  const write = (deps.write as ((s: string) => void)) || ((s: string) => process.stdout.write(s));
  const writeErr = (deps.writeErr as ((s: string) => void)) || ((s: string) => process.stderr.write(s));

  const worktreePath = flag('--path');
  const exitText = flag('--exit-code');
  const note = flag('--note');
  if (!worktreePath || !exitText) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree worker-complete --path <worktree> --exit-code <n> [--note <recovery info>]\n');
    process.exitCode = 2;
    return;
  }
  const exitCode = Number(exitText);
  if (!Number.isInteger(exitCode)) {
    writeErr(`[gsd] worktree.worker-complete: invalid --exit-code: ${exitText}\n`);
    process.exitCode = 2;
    return;
  }

  const recordPath = workerRecordPath(path.resolve(cwd, worktreePath));
  const readFile = (deps.readFile as ((p: string) => string)) || ((p: string) => fs.readFileSync(p, 'utf8'));
  let record: WorkerRecord;
  try {
    record = JSON.parse(readFile(recordPath)) as WorkerRecord;
  } catch (err) {
    writeErr(`[gsd] worktree.worker-complete: no_record — ${(err as Error).message}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'no_record', error: (err as Error).message }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  const alreadyComplete = record.state === 'complete';
  record.state = 'complete';
  record.exitCode = exitCode;
  record.note = note || record.note || '';
  record.completedAt = record.completedAt || new Date().toISOString();
  try {
    writeWorkerRecord(recordPath, record, deps);
  } catch (err) {
    writeErr(`[gsd] worktree.worker-complete: write_failed — ${(err as Error).message}\n`);
    write(`${JSON.stringify({ ok: false, reason: 'write_failed', error: (err as Error).message }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  write(`${JSON.stringify({ ok: true, alreadyComplete, record }, null, 2)}\n`);
}

// ─── Durable wave worktree manifests (#4853) ─────────────────────────────────
// Wave worktree manifests coordinate parallel/isolated executor worktrees
// during execute-phase. Placing them at a stable, phase-scoped path
// ({phase_dir}/wave-{N}-manifest.json) rather than a random $TMPDIR file ensures
// that an interrupted wave (crash, turn end, interrupt) remains reconcilable
// by subsequent GSD workflow runs (execute-phase pre-dispatch guard, cleanup-wave) or operators.

/**
 * #4853: Validates and parses a wave number, requiring a positive safe integer.
 */
function parseValidWaveNumber(wave: number | string): number {
  const rawStr = String(wave).trim();
  const num = typeof wave === 'number' ? wave : Number(rawStr);
  // 1–999 matches WAVE_MANIFEST_PATHSPEC_EXCLUDES (1–3 digit globs). 1000+ is
  // rejected so a manifest the commit pathspec does not exclude cannot be created.
  // Leading zeros stay accepted: "007" is wave 7, the same normalization as before.
  if (!/^\d+$/.test(rawStr) || !Number.isSafeInteger(num) || num < 1 || num > MAX_WAVE_NUMBER) {
    throw new Error(`Invalid wave "${wave}": wave must be a positive integer from 1 to ${MAX_WAVE_NUMBER}`);
  }
  return num;
}

/**
 * #4853: Derives the durable, phase-scoped wave worktree manifest path for a given phase directory and wave.
 * Schema: `<phaseDir>/wave-<wave>-manifest.json`
 */
function resolveWaveManifestPath(phaseDir: string, wave: number | string): string {
  const num = parseValidWaveNumber(wave);
  return posixNormalize(path.join(phaseDir, `wave-${num}-manifest.json`));
}

/**
 * #4853: Finds all durable wave worktree manifests left in a phase directory (e.g. from an interrupted wave).
 * Returns sorted file paths in ascending wave order.
 */
function findPhaseWaveManifests(
  phaseDir: string,
  deps: { existsSync?: (p: string) => boolean; readdirSync?: (p: string) => string[]; lstatSync?: (p: string) => { isFile: () => boolean } } = {}
): string[] {
  const existsSync = deps.existsSync || fs.existsSync;
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const lstatSync = deps.lstatSync || fs.lstatSync;
  try {
    if (!existsSync(phaseDir)) return [];
    const files = readdirSync(phaseDir);
    return files
      .filter((file) => {
        if (!WAVE_MANIFEST_BASENAME_RE.test(file)) return false;
        try {
          return lstatSync(path.join(phaseDir, file)).isFile();
        } catch {
          return false;
        }
      })
      .sort((a, b) => parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10))
      .map((file) => posixNormalize(path.join(phaseDir, file)));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/**
 * #4853: CLI verb: derive or locate durable wave worktree manifest(s).
 * Usage: worktree manifest-path (--phase-dir <dir> | --phase <phase-id>) [--wave <n>] [--raw]
 */
function cmdWorktreeManifestPath(ctx: ProjectContext, args: string[] = [], deps: Record<string, unknown> = {}): void {
  requireProjectContext(ctx, 'cmdWorktreeManifestPath');
  const cwd = ctx.projectRoot;
  const flag = (name: string): string => {
    const i = args.indexOf(name);
    if (i < 0 || i + 1 >= args.length) return '';
    return args[i + 1];
  };
  const isRaw = args.includes('--raw');
  const write = (deps.write as ((s: string) => void)) || ((s: string) => process.stdout.write(s));
  const writeErr = (deps.writeErr as ((s: string) => void)) || ((s: string) => process.stderr.write(s));

  let phaseDir = flag('--phase-dir');
  const phaseArg = flag('--phase');

  if (!phaseDir && !phaseArg) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: worktree manifest-path (--phase-dir <dir> | --phase <phase-id>) [--wave <n>] [--raw]\n');
    if (!isRaw) {
      write(`${JSON.stringify({ ok: false, reason: 'missing_phase_arg', error: 'Usage: worktree manifest-path (--phase-dir <dir> | --phase <phase-id>) [--wave <n>] [--raw]' }, null, 2)}\n`);
    }
    process.exitCode = 2;
    return;
  }

  let waveNum: number | undefined;
  if (args.includes('--wave')) {
    const waveIdx = args.indexOf('--wave');
    const val = waveIdx + 1 < args.length ? args[waveIdx + 1] : '';
    try {
      waveNum = parseValidWaveNumber(val);
    } catch (err) {
      const error = (err as Error).message;
      writeErr(`[gsd] worktree.manifest-path: invalid_wave — ${error}\n`);
      if (!isRaw) {
        write(`${JSON.stringify({ ok: false, reason: 'invalid_wave', error }, null, 2)}\n`);
      }
      process.exitCode = 1;
      return;
    }
  }

  if (!phaseDir && phaseArg) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- #4853 lazy load until the phase-locator cycle is removed
      const phaseLocator = require('./phase-locator.cjs') as { findPhaseInternal: (ctx: ProjectContext, phase: unknown) => { directory?: string } | null };
      const phaseInfo = phaseLocator.findPhaseInternal(ctx, phaseArg);
      if (phaseInfo && phaseInfo.directory) {
        phaseDir = path.resolve(cwd, phaseInfo.directory);
      } else {
        const hint = `Phase "${phaseArg}" not found under .planning/phases/`;
        writeErr(`[gsd] worktree.manifest-path: phase_not_found — ${hint}\n`);
        if (!isRaw) {
          write(`${JSON.stringify({ ok: false, reason: 'phase_not_found', hint }, null, 2)}\n`);
        }
        process.exitCode = 1;
        return;
      }
    } catch (err) {
      writeErr(`[gsd] worktree.manifest-path: phase_lookup_failed — ${(err as Error).message}\n`);
      if (!isRaw) {
        write(`${JSON.stringify({ ok: false, reason: 'phase_lookup_failed', error: (err as Error).message }, null, 2)}\n`);
      }
      process.exitCode = 1;
      return;
    }
  } else if (phaseDir) {
    phaseDir = path.resolve(cwd, phaseDir);
  }

  const resolvedPhaseDir = posixNormalize(phaseDir);
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #4853 lazy load until startup can load planning-workspace safely
  const { planningRoot } = require('./planning-workspace.cjs') as typeof import('./planning-workspace.cjs');
  const planningTreeRoot = realpathOrSelf(planningRoot(ctx)).path;
  // Windows' native realpath expands short names so both sides use the same spelling.
  const contained = tryWithinRoot(realpathOrSelf(phaseDir).path, planningTreeRoot, PathAcceptance.AbsoluteInsideRoot);
  const isStrictDescendant = Boolean(contained && !samePath(contained, planningTreeRoot));
  if (!isStrictDescendant) {
    const errorMsg = `phase_dir must be contained within planning tree (${posixNormalize(planningTreeRoot)}), got "${resolvedPhaseDir}"`;
    writeErr(`[gsd] worktree.manifest-path: uncontained_phase_dir — ${errorMsg}\n`);
    if (!isRaw) {
      write(`${JSON.stringify({ ok: false, reason: 'uncontained_phase_dir', error: errorMsg }, null, 2)}\n`);
    }
    process.exitCode = 1;
    return;
  }
  phaseDir = resolvedPhaseDir;

  if (waveNum !== undefined) {
    const manifestPath = resolveWaveManifestPath(phaseDir, waveNum);
    if (isRaw) {
      write(`${manifestPath}\n`);
    } else {
      write(`${JSON.stringify({ ok: true, path: manifestPath, phase_dir: phaseDir, wave: waveNum }, null, 2)}\n`);
    }
    return;
  }

  const manifests = findPhaseWaveManifests(phaseDir, {
    existsSync: deps.existsSync as ((p: string) => boolean) | undefined,
    readdirSync: deps.readdirSync as ((p: string) => string[]) | undefined,
    lstatSync: deps.lstatSync as ((p: string) => { isFile: () => boolean }) | undefined,
  });
  if (isRaw) {
    if (manifests.length > 0) {
      write(`${manifests.join('\n')}\n`);
    }
  } else {
    write(`${JSON.stringify({ ok: true, phase_dir: phaseDir, manifests }, null, 2)}\n`);
  }
}

// Unused exports kept for API compatibility
void parseWorktreeListPaths;

// ─── Moved from core.cjs (ADR-857 T0 #1268 rehome-core-squatters) ─────────────

/**
 * Clear stale worktree metadata references via `git worktree prune`.
 *
 * Destructive linked-worktree removal is disabled by default for safety.
 *
 * @param repoRoot - absolute path to the main (or any) worktree of
 *   the repository; used as `cwd` for git commands.
 * @returns list of worktree paths that were removed (always empty)
 */
function pruneOrphanedWorktrees(repoRoot: string, deps: WorktreeDeps & { writeErr?: (s: string) => void } = {}): string[] {
  const writeErr = deps.writeErr || ((s: string) => process.stderr.write(s));
  try {
    // `...deps` comes LAST deliberately: `parseWorktreePorcelain` is a declared
    // member of WorktreeDeps and planWorktreePrune already reads
    // `deps.parseWorktreePorcelain` before falling back to the module function,
    // so a caller-supplied parser is an intended override, not an accident.
    // The hard-coded key is only a restatement of that same default. Do not
    // reorder the two — `tests/worktree-safety-reap.test.cjs` pins the override.
    const plan = planWorktreePrune(
      repoRoot,
      { allowDestructive: false },
      { parseWorktreePorcelain, ...deps }
    );
    const pruneResult = executeWorktreePrunePlan(plan, deps) as { timedOut?: boolean } | null;
    if (pruneResult && pruneResult.timedOut) {
      writeErr(
        '[gsd-tools] WARNING: worktree health check degraded' +
        ' — git worktree prune timed out after 10s.' +
        ' Orphaned worktree metadata may remain until the next successful run.\n'
      );
    }
  } catch { /* never crash the caller */ }
  return [];
}

export = {
  // Re-exported for the codebase-drift gate's --name-status parser (#4081):
  // single owner of git C-quoted-path decoding.
  decodeGitQuotedPath,
  // #6043: the project-context seam reads the porcelain through this parser and
  // shares the one subprocess timeout, so neither is re-derived there.
  DEFAULT_GIT_TIMEOUT_MS,
  parseWorktreeEntries,
  parseWorktreePorcelain,
  planWorktreePrune,
  executeWorktreePrunePlan,
  listLinkedWorktreePaths,
  inspectWorktreeHealth,
  snapshotWorktreeInventory,
  normalizeCleanupManifest,
  planWorktreeWaveCleanup,
  executeWorktreeWaveCleanupPlan,
  createCollisionCheck,
  parsePrimaryStatusZ,
  parseNameStatusZ,
  WAVE_CLEANUP_WARNING,
  DEFAULT_MERGE_TIMEOUT_MS,
  planWaveScopeConformance,
  isSummaryArtifactRelPath,
  cmdWorktreeCleanupWave,
  planWorktreeRecordAgent,
  cmdWorktreeRecordAgent,
  planWorktreeCreate,
  executeWorktreeCreatePlan,
  cmdWorktreeCreate,
  reapOrphanWorktrees,
  cmdWorktreeReapOrphans,
  workerRecordPath,
  cmdWorktreeWorkerRecord,
  cmdWorktreeWorkerStatus,
  cmdWorktreeWorkerComplete,
  pruneOrphanedWorktrees,
  resolveWaveManifestPath,
  findPhaseWaveManifests,
  cmdWorktreeManifestPath,
  WAVE_MANIFEST_BASENAME_RE,
  WAVE_MANIFEST_PATHSPEC_EXCLUDES,
  WORKTREE_AGENT_BRANCH_RE,
};
