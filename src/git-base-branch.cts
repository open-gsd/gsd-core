/**
 * Git Base-Branch Resolver — issue #1146.
 *
 * Single source of truth for detecting the repository's default branch.
 * Replaces the duplicated per-workflow bash detection that only consulted
 * `refs/remotes/origin/HEAD` then hardcoded `:-main`, which silently
 * returned "main" for repos whose default branch is "master" whenever
 * origin/HEAD was unset (git init + remote add / fetch without set-head /
 * most CI checkouts / many worktrees).
 *
 * Precedence ladder (highest to lowest):
 *   1. `git.base_branch` config override from .planning/config.json
 *   2. `git symbolic-ref --short refs/remotes/origin/HEAD`  (fast, no network)
 *   3. `git remote show origin` HEAD branch  ← AUTHORITATIVE; works when #2 unset
 *   4. Local branch existence: "master" present + "main" absent → "master";
 *      "main" present → "main"
 *   5. "main"  (last-resort default)
 *
 * Every git subprocess is bounded with a timeout (≤ 30 s); on timeout/error
 * the resolver degrades gracefully to the next tier — it never throws. Tier 5
 * is reachable two ways that `resolveBaseBranch()` alone cannot tell apart: a
 * repository that genuinely has no candidate branch (every git query on tiers
 * 2-4 completed and cleanly answered "nothing"), or a total resolution
 * failure (some query timed out / could not run). `resolveBaseBranchDiagnostics()`
 * distinguishes the two via `verified`; `cmdGitBaseBranch` surfaces the
 * unverified case as a stderr diagnostic without changing its stdout contract
 * (#3057 B4).
 *
 * Pure/testable: all I/O is injectable via the `deps` argument so unit
 * tests can run without touching the real filesystem or spawning real git.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoader = require('./config-loader.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
import { normalizeLegacyKeys } from './configuration.cjs';
import { resolveProjectContext, requireProjectContext, probeGitTopLevel, type ProjectContext } from './project-context.cjs';
import { sanitizeLabel, tryWithinOnDisk, isSameOnDisk, isSameEntry, tryWithinRootLexical, resolveThroughAncestor } from './security.cjs';
import { maskIfSecret } from './secrets.cjs';
import { execGit as execGitSeam } from './shell-command-projection.cjs';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6090: cli-surface.cts is CommonJS, named as the other routers name it
import cliSurface = require('./cli-surface.cjs');

const { error, ERROR_REASON, printableArg, formatDiagnosticToken, isShellUnsafeText, shellUnsafeMessage, refuseShellUnsafeText, refuseBranchNameText } = io;

/** What a refusal calls the base branch, and its remedy. */
function baseBranchWording(configured: string | null): { what: string; remedy: string } {
  return configured !== null
    ? { what: 'The setting git.base_branch', remedy: 'Change the setting git.base_branch in .planning/config.json.' }
    : { what: 'The base branch of the repository', remedy: 'Rename the branch, or set git.base_branch to a different branch.' };
}
const { loadConfig: loadConfigSeam } = configLoader;

// ─── Types ────────────────────────────────────────────────────────────────────

type ExecGitFn = typeof execGitSeam;
type LoadConfigFn = typeof loadConfigSeam;

export interface BaseBranchDeps {
  /** Override the git runner (default: execGit from shell-command-projection) */
  execGit?: ExecGitFn;
  /**
   * Test-only low-level config-file seam for {@link readEffectiveGitConfig}.
   * When supplied without `loadConfig`, reads only `<cwd>/.planning/config.json`,
   * applies legacy-key normalization in memory, and performs no merge, defaults,
   * warning, or write-back. Production callers must use `loadConfig` instead.
   */
  readFile?: (p: string) => string | null;
  /** Override effective configuration loading (default: config-loader.loadConfig) */
  loadConfig?: LoadConfigFn;
  /** Inject the write function used by cmdGitBaseBranch (default: process.stdout.write) */
  write?: (s: string) => void;
  /**
   * Inject the diagnostic-write function used by cmdGitBaseBranch when the
   * last-resort default is reached WITHOUT verification (default:
   * process.stderr.write). Never used for the resolved branch itself — only
   * for the "this is an unverified guess" warning (#3057 B4).
   */
  writeDiagnostic?: (s: string) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface EffectiveGitConfig {
  baseBranch: string | null;
  protectedBranches: string[];
  /** Rendered form of every entry rejected as unusable, for the caller to report. */
  rejectedProtectedBranches: string[];
  /**
   * `git.allow_default_branch_commits` escape hatch (#3819). When `true`, the
   * resolved base branch is no longer auto-added to `protectedBranches` — for
   * a project that legitimately runs GSD directly on its default branch.
   * Explicitly configured `protected_branches` entries are unaffected: this
   * flag narrows only the automatic base-branch protection, never a name the
   * project named on purpose.
   */
  allowDefaultBranchCommits: boolean;
}

/** Render a rejected config value for a diagnostic without throwing on exotic input. */
function renderRejected(value: unknown): string {
  try {
    // #7525: a rejected entry can hold a key.
    return printableArg(sanitizeLabel(JSON.stringify(maskIfSecret('git.protected_branches', value)) ?? String(value)));
  } catch {
    return printableArg(sanitizeLabel(String(value)));
  }
}

/** Nested-only read of `git.<field>`, mirroring `loadConfigResolved`'s `getNested`. */
export function _readGitNested(config: Record<string, unknown>, field: string): unknown {
  const git = config['git'];
  if (git !== null && typeof git === 'object' && !Array.isArray(git)) {
    return (git as Record<string, unknown>)[field];
  }
  return undefined;
}

/**
 * Flat-then-nested read, mirroring `loadConfigResolved`'s own `get()`.
 *
 * Used for `base_branch` ONLY, and only because it HAS a legacy flat spelling:
 * `normalizeLegacyKeys` normally hoists it away, so a flat key that SURVIVED
 * normalization is one the migration refused (a non-object `git` section,
 * #3760) and is the user's last remaining expression of intent.
 *
 * `protected_branches` deliberately does NOT use this. It is new in #3552 with
 * no legacy form, so honouring a top-level spelling would invent an
 * undocumented alias that silently outranks the canonical nested key
 * (round-4 external review).
 */
export function _readGitKey(config: Record<string, unknown>, field: string): unknown {
  if (config[field] !== undefined) return config[field];
  return _readGitNested(config, field);
}

/**
 * Read the effective root/workstream configuration once for branch policy.
 *
 * Production takes the `loadConfig` branch, with `persist: false` — this is a
 * PREDICATE, invoked on every `execute-phase` and every `ship` run, and a
 * question must not rewrite the file it is asking about. Without it, any project
 * carrying a legacy flat key (`base_branch`, `branching_strategy`, `depth`, …)
 * has `.planning/config.json` silently normalized and rewritten by a call whose
 * entire contract is to answer a boolean (#3648 review Blocker 1).
 *
 * The `readFile` branch is a unit-test seam, NOT a second production path, and
 * it is deliberately narrower than `loadConfig`. It covers exactly two of
 * production's steps — `normalizeLegacyKeys`, then the flat-then-nested lookup
 * — over a single `<cwd>/.planning/config.json`. It does NOT apply
 * root/workstream `_deepMergeConfig`, builtin or `~/.gsd/defaults.json`
 * defaults, or `mergeFederatedConfig`. Tests that assert on any of those must
 * drive `loadConfig` instead; the seam's own tests are scoped to normalization
 * and shape validation, which is all it reproduces (#3648 review Major 3).
 */
function readEffectiveGitConfig(
  ctx: ProjectContext,
  deps?: Pick<BaseBranchDeps, 'loadConfig' | 'readFile'>,
): EffectiveGitConfig {
  let config: Record<string, unknown> = {};

  if (deps?.readFile && !deps.loadConfig) {
    const raw = deps.readFile(configLoader.rootConfigPath(ctx));
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const { parsed: normalized } = normalizeLegacyKeys(parsed as Record<string, unknown>);
          config = {
            base_branch: _readGitKey(normalized, 'base_branch'),
            protected_branches: _readGitNested(normalized, 'protected_branches'),
            allow_default_branch_commits: _readGitNested(normalized, 'allow_default_branch_commits'),
          };
        }
      } catch { /* malformed direct edit contributes no policy values */ }
    }
  } else {
    try {
      config = (deps?.loadConfig ?? loadConfigSeam)(ctx, { persist: false });
    } catch { /* configuration loading is fail-soft for branch resolution */ }
  }

  const rawBaseBranch = config.base_branch;
  const baseBranch = typeof rawBaseBranch === 'string' && rawBaseBranch.trim()
    ? rawBaseBranch.trim()
    : null;
  // A protection predicate must not fail OPEN. `config-set` validation is
  // bypassable by a direct edit of .planning/config.json, so one bad element
  // discarding the whole list would silently answer "not protected" for names
  // the user believes are protected — the exact failure #3552 exists to close,
  // reintroduced through a different door (#3648 review Blocker 3). Drop only
  // the bad elements, and report every rejection so it cannot pass unnoticed.
  const rawProtectedBranches = config.protected_branches;
  const protectedBranches: string[] = [];
  const rejectedProtectedBranches: string[] = [];
  if (Array.isArray(rawProtectedBranches)) {
    for (const branch of rawProtectedBranches) {
      if (typeof branch === 'string' && branch.trim() !== '') {
        protectedBranches.push(branch.trim());
      } else {
        rejectedProtectedBranches.push(renderRejected(branch));
      }
    }
  } else if (rawProtectedBranches !== undefined && rawProtectedBranches !== null) {
    // Not a list at all — contributes no names, but is still a misconfiguration.
    rejectedProtectedBranches.push(renderRejected(rawProtectedBranches));
  }

  // #3819: nested-only read (mirrors protected_branches — new key, no legacy
  // flat form, so a top-level spelling must not become an undocumented alias).
  const allowDefaultBranchCommits = config.allow_default_branch_commits === true;

  return { baseBranch, protectedBranches, rejectedProtectedBranches, allowDefaultBranchCommits };
}

/**
 * Try `git symbolic-ref --short refs/remotes/origin/HEAD` (no network).
 * Strips the `origin/` prefix to return just the branch name.
 * Returns null if unset or on error/timeout.
 */
export function trySymbolicRef(
  ctx: ProjectContext,
  execGit: ExecGitFn
): string | null {
  requireProjectContext(ctx, 'trySymbolicRef');
  const cwd = ctx.projectRoot;
  try {
    const r = execGit(
      ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
      { cwd, timeout: 5_000 }
    );
    if (r.exitCode !== 0 || !r.stdout) return null;
    // Output is e.g. "origin/main" — strip the prefix
    const branch = r.stdout.trim().replace(/^origin\//, '');
    return branch || null;
  } catch {
    return null;
  }
}

/**
 * Try `git remote show origin` to read the HEAD branch.
 * This is authoritative when origin/HEAD is unset locally.
 * Requires network access but succeeds in the common CI case where
 * origin/HEAD was never set after `git init && git remote add origin`.
 *
 * Parses the line:  `HEAD branch: <name>`
 * Returns null on error, timeout, or if the output is malformed.
 */
export function tryRemoteShow(
  ctx: ProjectContext,
  execGit: ExecGitFn
): string | null {
  requireProjectContext(ctx, 'tryRemoteShow');
  const cwd = ctx.projectRoot;
  try {
    const r = execGit(
      ['remote', 'show', 'origin'],
      { cwd, timeout: 15_000 }
    );
    if (r.exitCode !== 0 || !r.stdout) return null;
    // The line looks like: "  HEAD branch: master"
    const m = r.stdout.match(/^\s*HEAD branch:\s*(\S+)\s*$/m);
    if (!m) return null;
    const branch = m[1];
    // git emits "(unknown)" when the remote is offline but the local cache
    // resolved it; treat that as non-authoritative and fall through.
    // No `!branch ||` guard: m[1] comes from the `(\S+)` capture group above, so it is never empty.
    if (branch === '(unknown)') return null;
    return branch;
  } catch {
    return null;
  }
}

/**
 * Detect local branch existence as a tie-breaker when no remote info is available.
 *
 * Rules:
 *   - "master" present AND "main" absent → "master"
 *   - "main" present → "main"
 *   - Neither → null (fall through to default)
 *
 * Returns null on error/timeout.
 */
export function tryLocalBranch(
  ctx: ProjectContext,
  execGit: ExecGitFn
): string | null {
  requireProjectContext(ctx, 'tryLocalBranch');
  const cwd = ctx.projectRoot;
  try {
    const r = execGit(
      ['branch', '--list', 'main', 'master'],
      { cwd, timeout: 5_000 }
    );
    if (r.exitCode !== 0 || !r.stdout) return null;
    // `git branch --list main master` outputs one line per matching branch
    const lines = r.stdout.split('\n').map(l => l.trim().replace(/^\*\s*/, ''));
    const hasMain   = lines.includes('main');
    const hasMaster = lines.includes('master');
    if (hasMaster && !hasMain) return 'master';
    if (hasMain)               return 'main';
    return null;
  } catch {
    return null;
  }
}

/**
 * Result of {@link resolveBaseBranchDiagnostics}: the resolved branch plus
 * whether it was actually verified against the repository.
 */
export interface ResolvedBaseBranch {
  branch: string;
  /**
   * True when `branch` came from a tier that ran to completion and produced
   * a real answer: a config override, a resolved git query (tiers 2-4), or
   * the tier-5 default reached because every git query on tiers 2-4
   * completed and cleanly reported no candidate. False when the tier-5
   * default was reached because at least one of those git queries timed out
   * or failed to run (e.g. git missing) — collapsing that case into the same
   * `'main'` as a verified "no candidate" answer is the fail-open branch
   * fixed by #3057 B4: the two are no longer indistinguishable.
   */
  verified: boolean;
}

/**
 * Resolve the default/base branch for the repository at `cwd`, along with
 * whether the tier-5 last-resort default (if reached) was verified.
 *
 * Consults the full precedence ladder and always returns a non-empty string.
 * Never throws.
 */
function resolveBaseBranchDiagnosticsWithConfig(
  ctx: ProjectContext,
  configured: string | null,
  deps?: BaseBranchDeps,
): ResolvedBaseBranch {
  const rawExecGit: ExecGitFn = deps?.execGit ?? execGitSeam;
  // A genuine execGit failure (timeout, or the call could not even spawn —
  // e.g. git missing, surfaced as exitCode 127 with `error` set) is distinct
  // from git completing and cleanly reporting a negative answer (non-zero
  // exit with no useful output, or exit 0 with empty stdout). Only the former
  // means a tier's answer was never actually obtained. Wrapping execGit here
  // observes every tier's calls uniformly without changing trySymbolicRef /
  // tryRemoteShow / tryLocalBranch's own return contracts.
  let anyGitFailure = false;
  const execGit: ExecGitFn = (args, opts) => {
    const r = rawExecGit(args, opts);
    if (r.timedOut || r.error) anyGitFailure = true;
    return r;
  };

  // 1. Config override
  if (configured) return { branch: configured, verified: true };

  // 2. symbolic-ref (fast, no network)
  const symref = trySymbolicRef(ctx, execGit);
  if (symref) return { branch: symref, verified: true };

  // 3. git remote show origin (authoritative when origin/HEAD unset)
  const remoteShow = tryRemoteShow(ctx, execGit);
  if (remoteShow) return { branch: remoteShow, verified: true };

  // 4. Local branch existence
  const local = tryLocalBranch(ctx, execGit);
  if (local) return { branch: local, verified: true };

  // 5. Last-resort default. `verified:false` when at least one tier-2/3/4
  // execGit call timed out or failed to run — the default was never actually
  // checked against this repository, it is just what's left after git could
  // not answer (#3057 B4).
  return { branch: 'main', verified: !anyGitFailure };
}

export function resolveBaseBranchDiagnostics(
  ctx: ProjectContext,
  deps?: BaseBranchDeps
): ResolvedBaseBranch {
  requireProjectContext(ctx, 'resolveBaseBranchDiagnostics');
  const { baseBranch } = readEffectiveGitConfig(ctx, deps);
  return resolveBaseBranchDiagnosticsWithConfig(ctx, baseBranch, deps);
}

/**
 * Resolve the default/base branch for the repository at `cwd`.
 *
 * Consults the full precedence ladder and always returns a non-empty string.
 * Never throws. See {@link resolveBaseBranchDiagnostics} for a caller that
 * needs to distinguish a verified answer from an unverified fallback.
 */
export function resolveBaseBranch(
  ctx: ProjectContext,
  deps?: BaseBranchDeps
): string {
  requireProjectContext(ctx, 'resolveBaseBranch');
  return resolveBaseBranchDiagnostics(ctx, deps).branch;
}

export interface ProtectedBranchStatus {
  baseBranch: string;
  protectedBranches: string[];
  /** Rendered `git.protected_branches` entries that were unusable and ignored. */
  rejectedProtectedBranches: string[];
  isProtected: boolean;
  verified: boolean;
  /** Mirrors the `git.allow_default_branch_commits` config value (#3819). */
  allowDefaultBranchCommits: boolean;
}

/** Resolve the base branch plus configured protected-branch extensions. */
export function resolveProtectedBranchStatus(
  ctx: ProjectContext,
  currentBranch: string,
  deps?: BaseBranchDeps,
  /** Where `.planning/config.json` lives when it is not the project git runs in (default: `ctx`). */
  configCtx: ProjectContext = ctx
): ProtectedBranchStatus {
  requireProjectContext(ctx, 'resolveProtectedBranchStatus');
  const effectiveConfig = readEffectiveGitConfig(configCtx, deps);
  const { branch: baseBranch, verified } = resolveBaseBranchDiagnosticsWithConfig(
    ctx,
    effectiveConfig.baseBranch,
    deps,
  );
  const protectedBranches = [...new Set([
    ...(effectiveConfig.allowDefaultBranchCommits ? [] : [baseBranch]),
    ...effectiveConfig.protectedBranches,
  ])];
  return {
    baseBranch,
    protectedBranches,
    rejectedProtectedBranches: effectiveConfig.rejectedProtectedBranches,
    isProtected: protectedBranches.includes(currentBranch),
    verified,
    allowDefaultBranchCommits: effectiveConfig.allowDefaultBranchCommits,
  };
}

// ─── gitWorktreeInfoInternal (moved from core.cjs, ADR-857 T0 #1268) ─────────

export interface GitWorktreeInfo {
  inside: boolean;
  worktreeRoot: string | null;
}

/**
 * Detect whether `cwd` sits inside a git worktree, and if so, return the
 * absolute path of the worktree root.
 */
export function gitWorktreeInfoInternal(
  ctx: ProjectContext,
  deps?: Pick<BaseBranchDeps, 'execGit'>
): GitWorktreeInfo {
  requireProjectContext(ctx, 'gitWorktreeInfoInternal');
  const cwd = ctx.projectRoot;
  const execGit: ExecGitFn = deps?.execGit ?? execGitSeam;
  try {
    const insideResult = execGit(['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 5000 });
    if (insideResult.exitCode !== 0) {
      return { inside: false, worktreeRoot: null };
    }
    const insideStdout = String(insideResult.stdout || '').trim();
    if (insideStdout !== 'true') {
      return { inside: false, worktreeRoot: null };
    }
    // Read whole: onboarding writes and commits below this folder, and "p " must not become "p" (#7888).
    const rootResult = probeGitTopLevel(cwd, execGit, { timeout: 5000, whole: true });
    if (rootResult.exitCode !== 0) {
      return { inside: true, worktreeRoot: null };
    }
    const root = String(rootResult.stdout || '');
    return { inside: true, worktreeRoot: root || null };
  } catch {
    return { inside: false, worktreeRoot: null };
  }
}

// ─── Adapter 3: phase-start anchor + touched-file listing (issue #1953) ───────

/**
 * Resolve the commit that ADDED `<phaseDir>/*-PLAN.md` — the anchor commit
 * marking when the phase began (see `.gsd/phase/feat-1953-complexity-triggered-
 * refactor/42-router-contract.md`, "Touched-file anchor"). `phaseDir` is a
 * project-relative path (backslashes are normalized unconditionally before
 * building the pathspec, never via `path.sep` — matches the repo's
 * cross-platform path-normalization convention).
 *
 * Bounded (`timeout: 15_000`), degrades to `null` on any failure or when no
 * such commit exists (a phase never planned through git, a shallow clone).
 * Never throws.
 */
export function phaseStartCommit(
  ctx: ProjectContext,
  phaseDir: string,
  execGit?: ExecGitFn
): string | null {
  requireProjectContext(ctx, 'phaseStartCommit');
  const cwd = ctx.projectRoot;
  const git: ExecGitFn = execGit ?? execGitSeam;
  try {
    const normalizedPhaseDir = phaseDir.replace(/\\/g, '/');
    const pathspec = `${normalizedPhaseDir}/*-PLAN.md`;
    const r = git(
      ['--no-literal-pathspecs', 'log', '--no-show-signature', '--format=%H', '--diff-filter=A', '-1', '--', pathspec],
      { cwd, timeout: 15_000 }
    );
    if (r.exitCode !== 0 || !r.stdout) return null;
    const sha = r.stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

/**
 * Reject characters/sequences that have no legitimate use in a git revision
 * expression reaching this module (a ref name, SHA, or `<ref>~N` / `<ref>^N`
 * / `<ref>@{...}` navigation) but that a hostile `--since` value could use to
 * confuse either the shell-out or a downstream reader: whitespace, ASCII
 * control characters, and the option-shaped `?`, `*`, `[`, `\` characters
 * that `git check-ref-format` also disallows in ref *names*. A leading `-`
 * is rejected outright — that is the actual option-injection vector `--end-
 * of-options` (below) already neutralizes, so this is belt-and-suspenders
 * for older git. `..` is rejected because `sinceRef` is a single revision
 * that this function itself turns into a range (`sinceRef..HEAD`); a
 * `sinceRef` that already contains `..` can only produce a malformed or
 * misleading range. A trailing `.lock` is rejected per `check-ref-format`.
 *
 * Deliberately NOT rejected: `~`, `^`, `:`, `@`, `{`, `}` — `check-ref-
 * format` disallows these in a bare ref *name*, but this value is a git
 * *revision expression*, and rejecting them would break entirely ordinary
 * user input such as `HEAD~1`, `HEAD^`, or `main@{yesterday}`. None of
 * these characters can reintroduce option parsing once `--end-of-options`
 * is in effect, so allowing them costs nothing security-wise.
 */
function isSafeRevisionRef(ref: string): boolean {
  if (ref === '') return false;
  if (ref.startsWith('-')) return false;
  if (/[\x00-\x1f\x7f ?*[\\]/.test(ref)) return false;
  if (ref.includes('..')) return false;
  if (ref.endsWith('.lock')) return false;
  return true;
}

/**
 * List files changed between `sinceRef` and `HEAD`, NUL-delimited and
 * quotepath-safe. Load-bearing details (see the router contract):
 *   - `--relative` gives each path from `ctx.projectRoot`, which the caller
 *     joins it with, and leaves out the changes outside that folder. Without
 *     it, git answers from the top of the checkout, and the two differ for a
 *     project in a subfolder;
 *   - `-z` and `-c core.quotepath=false` avoid git's lossy quote-and-escape
 *     round-trip for non-ASCII paths;
 *   - splitting on `NUL` (never `\n`) tolerates a filename containing a real
 *     newline (git permits it);
 *   - `sinceRef` is validated by `isSafeRevisionRef` AND the revision-range
 *     argument is preceded by `--end-of-options`. A trailing `--` alone does
 *     NOT stop git from option-parsing an argument that appears BEFORE it —
 *     it only stops PATHSPEC interpretation of arguments AFTER it — so
 *     `--since '--output=/tmp/pwn'` would otherwise become the argument
 *     `--output=/tmp/pwn..HEAD`, which git accepts as an option and uses to
 *     redirect diff output to an attacker-chosen path. `--end-of-options`
 *     (git >= 2.24) is the correct fix: everything after it is parsed as a
 *     revision or path, never as an option, regardless of leading `-`.
 *
 * Bounded (`timeout: 15_000`), degrades to `null` when `sinceRef` fails
 * validation or the underlying git call fails (non-zero exit, timeout, or
 * spawn error) — never throws. An empty result set (no files changed
 * between the two revisions) is a valid, non-null answer: `[]`.
 */
export function changedFilesSince(
  ctx: ProjectContext,
  sinceRef: string,
  execGit?: ExecGitFn
): string[] | null {
  requireProjectContext(ctx, 'changedFilesSince');
  const cwd = ctx.projectRoot;
  if (!isSafeRevisionRef(sinceRef)) return null;
  const git: ExecGitFn = execGit ?? execGitSeam;
  try {
    const r = git(
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--relative', '--end-of-options', `${sinceRef}..HEAD`, '--'],
      { cwd, timeout: 15_000 }
    );
    if (r.exitCode !== 0) return null;
    if (!r.stdout) return [];
    return r.stdout.split('\0').filter((f) => f.length > 0);
  } catch {
    return null;
  }
}

// ─── The git steps of a run (#7888) ───────────────────────────────────────────
// Every call: closed stdin and no prompt (the execGit seam), and no wall-clock limit (`timeout: 0`): a fetch stops
// itself when the transfer stalls. A failure is a value with its typed reason, never a throw.

export interface GitStepFailure {
  ok: false;
  reason: 'usage' | 'unknown' | 'branch_base_unavailable' | 'base_branch_unverified' | 'plan_commit_failed';
  message: string;
}
type GitStep<T> = { ok: true; value: T } | GitStepFailure;

export interface BranchWarning { code: 'fetch_failed_local_copy' | 'uncommitted_changes' | 'default_ahead'; branch?: string; count?: number }

const STALL_LIMITS = ['-c', 'credential.interactive=false', '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=60'];

function stepGit(cwd: string, args: string[], env?: Record<string, string>) {
  return execGitSeam(args, { cwd, timeout: 0, ...(env ? { env } : {}) });
}

function failed(reason: GitStepFailure['reason'], what: string, stderr = ''): GitStepFailure {
  return { ok: false, reason, message: stderr.trim() === '' ? what : `${what}: ${printableArg(stderr.trim())}` };
}

/** `BatchMode` for an ssh remote, only when the user named no ssh command of their own. */
function fetchEnv(cwd: string): Record<string, string> | undefined {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || stepGit(cwd, ['config', '--get', 'core.sshCommand']).exitCode === 0) {
    return undefined;
  }
  return { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
}

/**
 * Whether `name` can be given to git as the name of a new or existing branch. The check of the full ref name reads no
 * repository, so a broken one gives the same answer, and `@{-1}` is not expanded. That form accepts `HEAD`, `@`
 * (git reads it as `HEAD`) and a leading `-`, which are refused here. git is asked in the project folder, which is
 * there also where git gives another top.
 */
export function isWorkBranchName(ctx: ProjectContext, name: string): boolean {
  requireProjectContext(ctx, 'isWorkBranchName');
  return !name.startsWith('-') && name !== 'HEAD' && name !== '@'
    && stepGit(ctx.projectRoot, ['check-ref-format', `refs/heads/${name}`]).exitCode === 0;
}

/**
 * Switch to the branch of a run: an existing branch is used as it is, else it starts at origin's default branch, never
 * at the HEAD that happens to be checked out (#2916), and follows no upstream (#2498).
 */
export function switchToWorkBranch(
  ctx: ProjectContext,
  name: string,
  options: { ofRun?: boolean } = {},
): GitStep<{ branch: string; created: boolean; warnings: BranchWarning[] }> {
  requireProjectContext(ctx, 'switchToWorkBranch');
  const cwd = ctx.worktreeRoot;
  // #7976: before git's own check, so that each such name gets the same words. A run keeps the name that it records.
  if (isShellUnsafeText(name)) {
    return failed('usage', shellUnsafeMessage('Branch name', name, options.ofRun ? 'Start a new run.' : 'Give a different branch name.'));
  }
  if (!isWorkBranchName(ctx, name)) {
    return failed('usage', `not a branch name: ${printableArg(name)}`);
  }
  const warnings: BranchWarning[] = [];
  if (stepGit(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]).exitCode === 0) {
    const reused = stepGit(cwd, ['checkout', '-q', name]);
    return reused.exitCode === 0
      ? { ok: true, value: { branch: name, created: false, warnings } }
      : failed('unknown', `could not switch to ${printableArg(name)}`, reused.stderr);
  }

  // #7888: the configured branch is that of the project; git detects the default branch where the verb acts.
  const { baseBranch: configured } = readEffectiveGitConfig(ctx);
  const { branch: base, verified } = resolveBaseBranchDiagnosticsWithConfig(
    resolveProjectContext(cwd, { explicit: cwd }),
    configured,
    // The query of the remote stops on a prompt or a stalled transfer, as the fetch below does.
    { execGit: (args, opts) => (args[0] === 'remote'
      ? execGitSeam([...STALL_LIMITS, ...args], { ...opts, env: fetchEnv(cwd) })
      : execGitSeam(args, opts)) },
  );
  if (!verified) {
    return failed('base_branch_unverified', 'git could not report the default branch, so no branch was made');
  }
  // #7976: GSD refuses characters that git permits, as `git.base-branch` does; this comes first, so that each such
  // value gets the remedy.
  if (isShellUnsafeText(base)) {
    const { what, remedy } = baseBranchWording(configured);
    return failed('base_branch_unverified', shellUnsafeMessage(what, base, remedy));
  }
  // #7888: the configured name is read as a branch only, never as an option or another ref.
  if (base.startsWith('-') || stepGit(cwd, ['check-ref-format', `refs/heads/${base}`]).exitCode !== 0) {
    return failed('base_branch_unverified', `the default branch ${printableArg(base)} is not a branch name, so no branch was made`);
  }
  const remoteBase = `refs/remotes/origin/${base}`;
  const fetch = stepGit(cwd, [...STALL_LIMITS, 'fetch', '--quiet', 'origin', `refs/heads/${base}`], fetchEnv(cwd));
  if (stepGit(cwd, ['rev-parse', '--verify', '--quiet', remoteBase]).exitCode !== 0) {
    return failed('branch_base_unavailable', `there is no origin/${printableArg(base)} to start the branch from in ${printableArg(cwd)}`, fetch.stderr);
  }
  if (fetch.exitCode !== 0) warnings.push({ code: 'fetch_failed_local_copy', branch: base });

  const status = stepGit(cwd, ['status', '--porcelain']);
  if (status.exitCode !== 0) return failed('unknown', 'could not read the state of the working tree', status.stderr);
  if (status.stdout.trim() !== '') {
    warnings.push({ code: 'uncommitted_changes' });
  } else if (stepGit(cwd, ['checkout', '-q', base]).exitCode === 0) {
    stepGit(cwd, ['merge', '-q', '--ff-only', `origin/${base}`]);
  }
  const ahead = Number(stepGit(cwd, ['rev-list', '--count', `origin/${base}..${base}`]).stdout.trim());
  if (ahead > 0) warnings.push({ code: 'default_ahead', branch: base, count: ahead });

  const made = stepGit(cwd, ['checkout', '-q', '-b', name, '--no-track', `origin/${base}`]);
  return made.exitCode === 0
    ? { ok: true, value: { branch: name, created: true, warnings } }
    : failed('unknown', `could not create ${printableArg(name)} from origin/${printableArg(base)}`, made.stderr);
}

/**
 * A listed sub-repo that does not answer: its real path, and the refusal of a commit that would take its files into the
 * repository of the shell.
 */
export interface SilentFolder { realPath: string; message: string }

/**
 * What a commit takes, as git is asked for it: the entries that `git add` or `git commit` gets (`all` for the whole
 * working tree), whether it takes the whole index, and the paths that the caller named itself (`own`).
 */
export interface CommitTakes { entries: readonly string[] | 'all'; index: boolean; own?: readonly string[] }

/** The limit of one list of names; git's untracked files alone can pass the default of 1 MB. */
const NAME_LIST_BUFFER = 64 * 1024 * 1024;

const listGit = (cwd: string, args: string[]) => execGitSeam(args, { cwd, timeout: 0, maxBuffer: NAME_LIST_BUFFER });

/** Where a path is. A link on its last part is not followed: git commits the link itself. */
function placeOf(file: string): string {
  try {
    if (fs.lstatSync(file).isDirectory()) return fs.realpathSync.native(file);
  } catch { /* not there: its nearest folder that is gives the place */ }
  return resolveThroughAncestor(file, fs.realpathSync.native);
}

// Whole path parts, so that `..app` is a folder like each other one.
const isAtOrBelow = (outer: string, file: string) => tryWithinRootLexical(file, outer) !== null;

/**
 * The exclude entries that keep `git add` out of each submodule entry of the index at or below a silent folder. For
 * such an entry `git add` runs `git status` in the folder, which starts a program of its settings and can fail. The
 * entries are compared with the folder by place, since the index can spell a name in another letter case than the disk,
 * and each is excluded as the index names it. A commit that takes a path of the folder is refused before
 * (`heldSilentFolder`).
 */
export function silentEntryExclusions(ctx: ProjectContext, silent: readonly SilentFolder[]): string[] {
  requireProjectContext(ctx, 'silentEntryExclusions');
  if (silent.length === 0) return [];
  const cwd = ctx.worktreeRoot;
  const checkout = placeOf(cwd);
  const folders = silent.map((repo) => placeOf(repo.realPath))
    .filter((folder) => folder !== checkout && isAtOrBelow(checkout, folder));
  if (folders.length === 0) return [];
  // `ls-files` gives `<mode> <object> <stage>TAB<name>`; 160000 is the mode of a submodule entry.
  return listGit(cwd, ['ls-files', '-s', '-z', '--full-name']).stdout.split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .filter((name) => {
      const place = placeOf(path.resolve(checkout, name));
      return folders.some((folder) => isAtOrBelow(folder, place));
    })
    .map((name) => `:(exclude,top,literal)${name}`);
}

/**
 * The first silent folder that holds a path of a commit, or null. A named path in a folder is refused at once, by its
 * place. git names all other paths, asked for each entry on its own, so that it expands each pattern, gives both names
 * of a rename, and an exclude entry takes nothing from another one; for a named entry also the files that git takes
 * for unchanged, which `status` omits. A folder that holds the whole checkout is none. Where git cannot name the paths,
 * the answer says so. git runs only where `silent` is not empty, and starts no program of a folder's own settings
 * (`--ignore-submodules=dirty`).
 */
export function heldSilentFolder(ctx: ProjectContext, silent: readonly SilentFolder[], takes: CommitTakes): { message: string } | null {
  requireProjectContext(ctx, 'heldSilentFolder');
  if (silent.length === 0) return null;
  const cwd = ctx.worktreeRoot;
  const unknown = (cause: string) => ({
    message: `git could not say which files this commit takes (${printableArg(cause.trim())}), so nothing is committed`,
  });
  const holder = (files: readonly string[], checkout: string) => silent.find((repo) => {
    const folder = placeOf(repo.realPath);
    return !isAtOrBelow(folder, checkout) && files.some((file) => isAtOrBelow(folder, file));
  }) ?? null;
  const own = takes.own ?? [];
  const byPlace = holder(own.map((file) => placeOf(path.resolve(cwd, file))), placeOf(cwd));
  if (byPlace !== null) return byPlace;

  const top = probeGitTopLevel(cwd, execGitSeam, { whole: true });
  if (top.exitCode !== 0) return unknown(top.stderr);
  const named: string[] = [];
  /** Adds the names that git gives, each through `nameOf`; the answer when git gives none. */
  const ask = (args: string[], nameOf: (record: string) => string | null): { message: string } | null => {
    const answer = listGit(cwd, args);
    if (answer.exitCode !== 0) {
      // `message` of a failed spawn names the code, such as ENOBUFS.
      return unknown([answer.error?.message, answer.stderr].filter(Boolean).join(' '));
    }
    for (const record of answer.stdout.split('\0').filter(Boolean)) {
      const name = nameOf(record);
      if (name !== null) named.push(placeOf(path.resolve(top.stdout, name)));
    }
    return null;
  };
  // `status` puts two state letters before each path; the first one may have lost its leading space.
  const ofStatus = (record: string) => record.replace(/^[ MADRCUT?!]{1,2} /, '');
  const status = ['--no-optional-locks', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all',
    '--ignore-submodules=dirty', '--'];
  for (const entry of takes.entries === 'all' ? [null] : takes.entries) {
    const entries = entry === null ? [] : [entry];
    const failure = ask([...status, ...entries], ofStatus)
      // A lowercase letter is a file that git takes for unchanged; `git commit` of its path takes it all the same.
      ?? (entry !== null && own.length > 0
        ? ask(['ls-files', '-v', '-z', '--full-name', '--', entry], (record) => (/^[a-z] /.test(record) ? record.slice(2) : null))
        : null);
    if (failure !== null) return failure;
  }
  if (takes.index) {
    // `diff.relative=false`, not `--no-relative`: git before 2.28 rejects the option and ignores the setting.
    const failure = ask(['-c', 'diff.relative=false', 'diff', '--cached', '--name-only', '--no-renames', '-z', '--ignore-submodules=dirty'],
      (record) => record);
    if (failure !== null) return failure;
  }
  return holder(named, placeOf(top.stdout));
}

/**
 * The places of the checkout that a commit leaves out when `commit_docs` is false: where the planning folder is, how the
 * checkout names it (with a link, git stages the link under the second name), and, in a linked worktree, where the
 * planning folder of the project of the main checkout would be here. A path outside this checkout has nothing staged.
 */
function planningEntries(ctx: ProjectContext, planningPath: string, linkedPath: string): string[] {
  const entries = [planningPath, linkedPath];
  if (ctx.isLinkedWorktree) {
    const main = placeOf(ctx.repoRoot);
    entries.push(path.relative(main, placeOf(ctx.planningRoot)), path.relative(main, path.join(placeOf(ctx.projectRoot), '.planning')));
  }
  return [...new Set(entries)].filter((entry) => entry !== '' && !entry.startsWith('..') && !path.isAbsolute(entry));
}

/**
 * Takes the planning files out of the index. A failure where one cannot be taken out: the last read of the staged names
 * shows that none is left, whatever the way it got in (#7888).
 */
function leavePlanningOut(cwd: string, entries: readonly string[], mainRoot?: string): ReturnType<typeof failed> | null {
  const reset = (names: readonly string[]) => stepGit(cwd, ['reset', '-q', '--', ...names.map(literalPathspec)]);
  // By folder first, which needs the name of no file: a name does not always survive the way through text.
  for (const entry of entries) {
    const unstaged = reset([entry]);
    if (unstaged.exitCode !== 0) return failed('unknown', `could not leave ${printableArg(entry)} out`, unstaged.stderr);
  }
  const targets = entries.map((entry) => ({ entry, place: path.resolve(cwd, entry), depth: entry.split(path.sep).length }));
  const answers = new Map<string, boolean>();
  /** The folder of the index name `name` that is a planning entry of the disk, or null. Each folder is asked once. */
  const folderOf = (name: string): string | null => {
    const parts = name.split('/');
    for (const { entry, place, depth } of targets) {
      if (parts.length < depth) continue;
      const folder = parts.slice(0, depth).join('/');
      const key = `${place}\0${folder}`;
      let planning = answers.get(key);
      if (planning === undefined) {
        const at = path.resolve(cwd, folder);
        planning = tryWithinRootLexical(at, place) !== null || isSameEntry(at, place);
        if (!planning && mainRoot !== undefined) {
          // In a linked worktree the folder can be gone here while the main checkout still names it:
          // compare `<main>/<folder>` with the planning folder of main (#7888, XX5).
          const mainAt = path.join(mainRoot, folder);
          const mainPlace = path.join(mainRoot, entry);
          planning = tryWithinRootLexical(mainAt, mainPlace) !== null || isSameEntry(mainAt, mainPlace);
        }
        answers.set(key, planning);
      }
      if (planning) return folder;
    }
    return null;
  };
  const staged = () => {
    // `diff.relative=false`: see `heldSilentFolder`. No setting hides a submodule.
    const listed = listGit(cwd, ['-c', 'diff.relative=false', 'diff', '--cached', '--name-only', '--no-renames', '-z',
      '--ignore-submodules=none']);
    if (listed.exitCode !== 0) return { failure: failed('unknown', 'could not read the staged changes', listed.stderr) };
    const left = listed.stdout.split('\0').filter(Boolean)
      .flatMap((name) => { const folder = folderOf(name); return folder === null ? [] : [{ name, folder }]; });
    return { left };
  };
  let now = staged();
  if (now.left !== undefined && now.left.length > 0) {
    // The index names the folder otherwise than the disk does, such as `.Planning`: out by the name of the index.
    const unstaged = reset([...new Set(now.left.map(({ folder }) => folder))]);
    if (unstaged.exitCode !== 0) return failed('unknown', `could not leave ${printableArg(entries[0])} out`, unstaged.stderr);
    now = staged();
  }
  if (now.left === undefined) return now.failure;
  return now.left.length === 0 ? null : failed('unknown', `${printableArg(now.left[0].name)} is still staged, because git does not match its name. Nothing is committed, and the changes stay staged`);
}

/** Commit every change of the working tree; `.planning` stays out when `commit_docs` is false. Commit hooks run. */
export function commitAllChanges(
  ctx: ProjectContext,
  message: string,
  options: { commitDocs: boolean; planningPath: string; linkedPath?: string; silent?: readonly SilentFolder[] },
): GitStep<{ committed: boolean; commit: string }> {
  requireProjectContext(ctx, 'commitAllChanges');
  const cwd = ctx.worktreeRoot;
  // Before `git add`, so that a refusal leaves the index as it was.
  const held = heldSilentFolder(ctx, options.silent ?? [], { entries: 'all', index: false });
  if (held !== null) return failed('unknown', held.message);
  const excluded = silentEntryExclusions(ctx, options.silent ?? []);
  const added = stepGit(cwd, addWithExclusions(['-A'], excluded.length > 0 ? ['.'] : [], excluded));
  if (added.exitCode !== 0) return failed('unknown', 'git add failed', added.stderr);
  if (!options.commitDocs) {
    const kept = leavePlanningOut(cwd, planningEntries(ctx, options.planningPath, options.linkedPath ?? options.planningPath),
      ctx.isLinkedWorktree ? placeOf(ctx.repoRoot) : undefined);
    if (kept !== null) return kept;
  }
  // No setting hides a submodule from this question.
  const staged = stepGit(cwd, ['diff', '--cached', '--quiet', '--ignore-submodules=none']).exitCode;
  if (staged !== 0 && staged !== 1) return failed('unknown', 'could not read the staged changes');
  // An older git applies `diff.ignoreSubmodules` to its own question whether there is something to commit, so the
  // plain question can say 0 where the one above says 1. Only then does the commit need the override (#7888, XX8);
  // every other commit keeps its present call, so the hooks of the user see the same configuration.
  // Residual, disclosed: a per-submodule `submodule.<name>.ignore=all` from `.gitmodules` or config takes precedence
  // over `diff.ignoreSubmodules`, so the override does not reveal a change hidden that way; the commit then fails
  // and the caller reports the failure, as before.
  const plain = stepGit(cwd, ['diff', '--cached', '--quiet']).exitCode;
  if (plain !== 0 && plain !== 1) return failed('unknown', 'could not read the staged changes');
  if (staged === 1) {
    const commit = stepGit(cwd, plain === 0
      ? ['-c', 'diff.ignoreSubmodules=none', 'commit', '-q', '-m', message]
      : ['commit', '-q', '-m', message]);
    if (commit.exitCode !== 0) return failed('unknown', 'git commit failed', commit.stderr || commit.stdout);
  }
  return { ok: true, value: { committed: staged === 1, commit: stepGit(cwd, ['rev-parse', 'HEAD']).stdout.trim() } };
}

/** True where the environment makes git take each pathspec as plain text, magic included. */
const literalByEnvironment = (): boolean => !/^(|0|false|no|off)$/i.test(process.env['GIT_LITERAL_PATHSPECS'] ?? '');

/**
 * A name as git takes it for that file only, never as a pattern or another part of the checkout. The magic is put on
 * each name: the global option of git sets a variable that the commit hooks of the project would inherit. Where the
 * environment already takes each name as it is, the magic would be part of the name, and none is put on.
 */
export const literalPathspec = (name: string): string => (literalByEnvironment() ? name : `:(literal)${name}`);

/**
 * The arguments of a `git add` of `paths` with the exclude entries of `silentEntryExclusions`. Those are magic, which git
 * must then read also where the environment says not to; `paths` stay what they were.
 */
export function addWithExclusions(flags: readonly string[], paths: readonly string[], excluded: readonly string[]): string[] {
  if (excluded.length === 0) return ['add', ...flags, ...(paths.length > 0 ? ['--', ...paths] : [])];
  const kept = literalByEnvironment() ? paths.map((file) => (file === '.' ? file : `:(literal)${file}`)) : paths;
  return ['--no-literal-pathspecs', 'add', ...flags, '--', ...kept, ...excluded];
}

/** True for a regular file. False for a link: HEAD holds the link there and not the text that it leads to. */
function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The folder on the typed path of `full` that is `root`: `root` itself, or else the highest folder above the file that
 * leads to it, for a name that spells `root` another way. Null when the path does not pass `root`.
 */
function typedRoot(root: string, full: string): string | null {
  if (tryWithinRootLexical(full, root) !== null) return root;
  const above: string[] = [];
  for (let at = path.dirname(full); at !== path.dirname(at); at = path.dirname(at)) above.unshift(at);
  return above.find((folder) => fs.existsSync(folder) && isSameOnDisk(folder, root)) ?? null;
}

/**
 * True when a part of the typed path of `full` below `root` is a link, the file itself included, wherever it leads and
 * also when it leads nowhere. False for a path that does not pass `root`.
 */
function linkOnPath(root: string, full: string): boolean {
  let at = typedRoot(root, full);
  if (at === null) return false;
  for (const part of path.relative(at, full).split(path.sep)) {
    at = path.join(at, part);
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * True for a file that git cannot take into the index of `cwd`: a link leads to it (a part of its path is a link, or
 * the project's planning folder is outside the checkout), or it is ignored. No ignore rule counts for a tracked file;
 * a link does, also when git still tracks the name. A file that does not exist and has no link on its path is not one.
 */
function cannotBeAdded(ctx: ProjectContext, cwd: string, file: string, tracked: boolean): boolean {
  const full = path.resolve(cwd, file);
  if (linkOnPath(cwd, full) || linkOnPath(ctx.planningRoot, full)) return true;
  if (!fs.existsSync(full)) return false;
  // `cwd` is git's answer and the planning folder is spelled as the project is (#7888).
  const inside = (root: string) => tryWithinOnDisk(full, root) !== null;
  if (!inside(cwd)) return inside(ctx.planningRoot);
  // check-ignore takes no literal magic, and reads a leading colon as magic.
  return !tracked && stepGit(cwd, ['check-ignore', '-q', '--', file.startsWith(':') ? `./${file}` : file]).exitCode === 0;
}

/**
 * The commit of a plan and its companion files before a dispatch (#4996, #5209). Only those paths are committed; one
 * that does not exist, or that git cannot add, is left out. `plan_in_commit` is true when HEAD holds the plan as it is
 * now, so a new worktree holds it too. `plan_parent` is the parent of the last commit that touched the plan ('' for a
 * root commit, when `commit_docs` is false, and for a plan that git cannot add).
 */
export function commitPlanFiles(
  ctx: ProjectContext,
  message: string,
  plan: string,
  also: readonly string[],
  options: { commitDocs: boolean; skipHooks: boolean; silent?: readonly SilentFolder[] },
): GitStep<{ committed: boolean; plan_commit: string; plan_parent: string; plan_in_commit: boolean }> {
  requireProjectContext(ctx, 'commitPlanFiles');
  const cwd = ctx.worktreeRoot;
  const head = () => stepGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']).stdout.trim();
  /** True for a file that HEAD holds as it is now. */
  const inHead = (file: string) => isRegularFile(path.resolve(cwd, file)) && isTracked(file)
    && stepGit(cwd, ['diff', '--quiet', 'HEAD', '--', literalPathspec(file)]).exitCode === 0;
  /** True for a file of the index. No ignore rule counts for it. */
  const isTracked = (file: string) => stepGit(cwd, ['ls-files', '--error-unmatch', '--', literalPathspec(file)]).exitCode === 0;
  const inCommit = () => inHead(plan);
  const leftOut = (committed: boolean) => ({
    ok: true as const, value: { committed, plan_commit: head(), plan_parent: '', plan_in_commit: inCommit() },
  });
  if (!options.commitDocs) return leftOut(false);

  // Only an untracked file needs `git add`, which refuses an ignored one. A tracked one is committed by its path.
  const wanted = [plan, ...also]
    .filter((file) => fs.existsSync(path.resolve(cwd, file)) && !inHead(file))
    .map((file) => ({ file, tracked: isTracked(file) }))
    .filter(({ file, tracked }) => !cannotBeAdded(ctx, cwd, file, tracked));
  const own = wanted.map(({ file }) => file);
  const held = heldSilentFolder(ctx, options.silent ?? [], { entries: own.map(literalPathspec), index: false, own });
  if (held !== null) return failed('plan_commit_failed', held.message);
  const added = wanted.filter(({ tracked }) => !tracked).map(({ file }) => file);
  const paths = wanted.map(({ file }) => literalPathspec(file));
  let committed = false;
  if (paths.length > 0) {
    if (added.length > 0) {
      const add = stepGit(cwd, ['add', '--', ...added.map(literalPathspec)]);
      if (add.exitCode !== 0) return failed('plan_commit_failed', 'git add of the plan failed', add.stderr);
    }
    // Against HEAD, so that a change that is not staged counts. A branch with no commit has only the index.
    const against = head() === '' ? '--cached' : 'HEAD';
    const staged = stepGit(cwd, ['diff', against, '--quiet', '--', ...paths]).exitCode;
    if (staged !== 0 && staged !== 1) return failed('plan_commit_failed', 'could not read the staged plan files');
    if (staged === 1) {
      const commit = stepGit(cwd, ['commit', '-q', ...(options.skipHooks ? ['--no-verify'] : []), '-m', message, '--', ...paths]);
      if (commit.exitCode !== 0) return failed('plan_commit_failed', 'the commit of the plan failed', commit.stderr || commit.stdout);
      committed = true;
    }
  }
  if (!inCommit() && cannotBeAdded(ctx, cwd, plan, isTracked(plan))) return leftOut(committed);
  const touched = stepGit(cwd, ['log', '--no-show-signature', '-1', '--format=%H', '--', literalPathspec(plan)]);
  if (touched.exitCode !== 0 || touched.stdout.trim() === '') {
    return failed('plan_commit_failed', `no commit holds the plan ${printableArg(plan)}`, touched.stderr);
  }
  const parent = stepGit(cwd, ['rev-parse', '--verify', '--quiet', `${touched.stdout.trim()}^`]);
  const plan_parent = parent.exitCode === 0 ? parent.stdout.trim() : '';
  return { ok: true, value: { committed, plan_commit: head(), plan_parent, plan_in_commit: inCommit() } };
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

/**
 * CLI command: `gsd-tools git base-branch`
 * Resolves the default branch and writes it to stdout (raw string, newline-terminated).
 * Called by workflows via `gsd_run query git.base-branch`.
 */
export function cmdGitBaseBranch(
  ctx: ProjectContext,
  args: string[],
  deps?: BaseBranchDeps
): string {
  requireProjectContext(ctx, 'cmdGitBaseBranch');
  // `args` is the argv after `git base-branch`; the registry parse finds the flag, its value and the
  // other words (#6090). A word before the flag, or without it, is refused by name.
  const { flags, words } = cliSurface.readVerbArgs(['git', 'base-branch', ...args], 'git.base-branch', error);
  const isProtected = flags['is-protected'] as string | null;
  if (words.length > 0 && words[0] === args[0]) {
    error(`Unknown flag for git.base-branch: ${printableArg(args[0])}`, ERROR_REASON.USAGE);
  }
  if (isProtected !== null) {
    if (args.length > 2) {
      error('Usage: git base-branch --is-protected [<branch>]', ERROR_REASON.USAGE);
    }
    const writeDiagnostic = deps?.writeDiagnostic ?? ((s: string) => process.stderr.write(s));
    // `git branch --show-current` prints nothing on a detached HEAD, so the
    // call sites legitimately pass an explicit empty string: no protected
    // branch is named '', the answer is false, and that is not a fault worth
    // reporting. The flag with NO argument is a different thing — a caller bug
    // that reading the value alone would collapse into the detached-HEAD case. Same
    // handling, but said out loud so the two can be told apart.
    //
    // This diagnostic deliberately does NOT state the answer. The empty branch
    // matches no protected name, but the fail-closed guard below still renders
    // `true` when the base branch could not be verified — so promising "false"
    // here would contradict what this same call prints on stdout (#3648 review).
    if (args.length < 2) {
      writeDiagnostic(
        `⚠ git-base-branch: --is-protected was called without a branch argument; ` +
        `treating it as an empty branch name. Pass the branch to test, ` +
        `e.g. --is-protected "$CURRENT_BRANCH".\n`
      );
    }
    // git runs in the checkout; the effective config is read from the project root.
    const status = resolveProtectedBranchStatus(resolveProjectContext(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), isProtected, deps, ctx);
    if (status.rejectedProtectedBranches.length > 0) {
      writeDiagnostic(
        `⚠ git-base-branch: ignoring ${status.rejectedProtectedBranches.length} unusable ` +
        `git.protected_branches entr${status.rejectedProtectedBranches.length === 1 ? 'y' : 'ies'} ` +
        `(${status.rejectedProtectedBranches.join(', ')}) — each must be a non-empty branch name. ` +
        `The remaining names are still enforced. See #3552.\n`
      );
    }
    // A protection guard must fail closed: if the base branch could not be
    // verified against this repository (a git query timed out or failed to
    // run — #3057 B4), report "protected" rather than silently trusting an
    // unverified guess that might happen to not match the current branch.
    const rendered = String(status.verified ? status.isProtected : true);
    if (!status.verified) {
      writeDiagnostic(
        `⚠ git-base-branch: --is-protected could not verify repository branch metadata; ` +
        `defaulting to protected (fail-closed). See #3057.\n`
      );
    }
    const write = deps?.write ?? ((s: string) => process.stdout.write(s));
    write(rendered + '\n');
    return rendered;
  }

  const { baseBranch: configuredBase } = readEffectiveGitConfig(ctx, deps);
  const { branch, verified } = resolveBaseBranchDiagnosticsWithConfig(resolveProjectContext(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), configuredBase, deps);
  if (!verified) {
    const writeDiagnostic = deps?.writeDiagnostic ?? ((s: string) => process.stderr.write(s));
    writeDiagnostic(
      `⚠ git-base-branch: defaulted to 'main' WITHOUT verifying against this repository — ` +
      `a git query timed out or could not run. See #3057.\n`
    );
  }
  // #7976: the answer goes into shell text in workflows, and into git argument lists.
  const { what, remedy } = baseBranchWording(configuredBase);
  if (branch.startsWith('-')) {
    error(`${what} ${formatDiagnosticToken(branch)} is not permitted. It must not start with "-". ${remedy}`, ERROR_REASON.USAGE);
  }
  refuseShellUnsafeText(what, branch, remedy);
  refuseBranchNameText(what, branch, remedy);
  const write = deps?.write ?? ((s: string) => process.stdout.write(s));
  write(branch + '\n');
  return branch;
}
