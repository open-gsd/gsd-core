"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports._readGitNested = _readGitNested;
exports._readGitKey = _readGitKey;
exports.trySymbolicRef = trySymbolicRef;
exports.tryRemoteShow = tryRemoteShow;
exports.tryLocalBranch = tryLocalBranch;
exports.resolveBaseBranchDiagnostics = resolveBaseBranchDiagnostics;
exports.resolveBaseBranch = resolveBaseBranch;
exports.resolveProtectedBranchStatus = resolveProtectedBranchStatus;
exports.gitWorktreeInfoInternal = gitWorktreeInfoInternal;
exports.phaseStartCommit = phaseStartCommit;
exports.changedFilesSince = changedFilesSince;
exports.cmdGitBaseBranch = cmdGitBaseBranch;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const configLoader = require("./config-loader.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const io = require("./io.cjs");
const configuration_cjs_1 = require("./configuration.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const security_cjs_1 = require("./security.cjs");
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6090: cli-surface.cts is CommonJS, named as the other routers name it
const cliSurface = require("./cli-surface.cjs");
const { error, ERROR_REASON, printableArg } = io;
const { loadConfig: loadConfigSeam } = configLoader;
/** Render a rejected config value for a diagnostic without throwing on exotic input. */
function renderRejected(value) {
    try {
        return (0, security_cjs_1.sanitizeLabel)(JSON.stringify(value) ?? String(value));
    }
    catch {
        return (0, security_cjs_1.sanitizeLabel)(String(value));
    }
}
/** Nested-only read of `git.<field>`, mirroring `loadConfigResolved`'s `getNested`. */
function _readGitNested(config, field) {
    const git = config['git'];
    if (git !== null && typeof git === 'object' && !Array.isArray(git)) {
        return git[field];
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
function _readGitKey(config, field) {
    if (config[field] !== undefined)
        return config[field];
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
function readEffectiveGitConfig(ctx, deps) {
    let config = {};
    if (deps?.readFile && !deps.loadConfig) {
        const raw = deps.readFile(configLoader.rootConfigPath(ctx));
        if (raw) {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const { parsed: normalized } = (0, configuration_cjs_1.normalizeLegacyKeys)(parsed);
                    config = {
                        base_branch: _readGitKey(normalized, 'base_branch'),
                        protected_branches: _readGitNested(normalized, 'protected_branches'),
                        allow_default_branch_commits: _readGitNested(normalized, 'allow_default_branch_commits'),
                    };
                }
            }
            catch { /* malformed direct edit contributes no policy values */ }
        }
    }
    else {
        try {
            config = (deps?.loadConfig ?? loadConfigSeam)(ctx, { persist: false });
        }
        catch { /* configuration loading is fail-soft for branch resolution */ }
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
    const protectedBranches = [];
    const rejectedProtectedBranches = [];
    if (Array.isArray(rawProtectedBranches)) {
        for (const branch of rawProtectedBranches) {
            if (typeof branch === 'string' && branch.trim() !== '') {
                protectedBranches.push(branch.trim());
            }
            else {
                rejectedProtectedBranches.push(renderRejected(branch));
            }
        }
    }
    else if (rawProtectedBranches !== undefined && rawProtectedBranches !== null) {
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
function trySymbolicRef(ctx, execGit) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'trySymbolicRef');
    const cwd = ctx.projectRoot;
    try {
        const r = execGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd, timeout: 5_000 });
        if (r.exitCode !== 0 || !r.stdout)
            return null;
        // Output is e.g. "origin/main" — strip the prefix
        const branch = r.stdout.trim().replace(/^origin\//, '');
        return branch || null;
    }
    catch {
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
function tryRemoteShow(ctx, execGit) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'tryRemoteShow');
    const cwd = ctx.projectRoot;
    try {
        const r = execGit(['remote', 'show', 'origin'], { cwd, timeout: 15_000 });
        if (r.exitCode !== 0 || !r.stdout)
            return null;
        // The line looks like: "  HEAD branch: master"
        const m = r.stdout.match(/^\s*HEAD branch:\s*(\S+)\s*$/m);
        if (!m)
            return null;
        const branch = m[1];
        // git emits "(unknown)" when the remote is offline but the local cache
        // resolved it; treat that as non-authoritative and fall through.
        // No `!branch ||` guard: m[1] comes from the `(\S+)` capture group above, so it is never empty.
        if (branch === '(unknown)')
            return null;
        return branch;
    }
    catch {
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
function tryLocalBranch(ctx, execGit) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'tryLocalBranch');
    const cwd = ctx.projectRoot;
    try {
        const r = execGit(['branch', '--list', 'main', 'master'], { cwd, timeout: 5_000 });
        if (r.exitCode !== 0 || !r.stdout)
            return null;
        // `git branch --list main master` outputs one line per matching branch
        const lines = r.stdout.split('\n').map(l => l.trim().replace(/^\*\s*/, ''));
        const hasMain = lines.includes('main');
        const hasMaster = lines.includes('master');
        if (hasMaster && !hasMain)
            return 'master';
        if (hasMain)
            return 'main';
        return null;
    }
    catch {
        return null;
    }
}
/**
 * Resolve the default/base branch for the repository at `cwd`, along with
 * whether the tier-5 last-resort default (if reached) was verified.
 *
 * Consults the full precedence ladder and always returns a non-empty string.
 * Never throws.
 */
function resolveBaseBranchDiagnosticsWithConfig(ctx, configured, deps) {
    const rawExecGit = deps?.execGit ?? shell_command_projection_cjs_1.execGit;
    // A genuine execGit failure (timeout, or the call could not even spawn —
    // e.g. git missing, surfaced as exitCode 127 with `error` set) is distinct
    // from git completing and cleanly reporting a negative answer (non-zero
    // exit with no useful output, or exit 0 with empty stdout). Only the former
    // means a tier's answer was never actually obtained. Wrapping execGit here
    // observes every tier's calls uniformly without changing trySymbolicRef /
    // tryRemoteShow / tryLocalBranch's own return contracts.
    let anyGitFailure = false;
    const execGit = (args, opts) => {
        const r = rawExecGit(args, opts);
        if (r.timedOut || r.error)
            anyGitFailure = true;
        return r;
    };
    // 1. Config override
    if (configured)
        return { branch: configured, verified: true };
    // 2. symbolic-ref (fast, no network)
    const symref = trySymbolicRef(ctx, execGit);
    if (symref)
        return { branch: symref, verified: true };
    // 3. git remote show origin (authoritative when origin/HEAD unset)
    const remoteShow = tryRemoteShow(ctx, execGit);
    if (remoteShow)
        return { branch: remoteShow, verified: true };
    // 4. Local branch existence
    const local = tryLocalBranch(ctx, execGit);
    if (local)
        return { branch: local, verified: true };
    // 5. Last-resort default. `verified:false` when at least one tier-2/3/4
    // execGit call timed out or failed to run — the default was never actually
    // checked against this repository, it is just what's left after git could
    // not answer (#3057 B4).
    return { branch: 'main', verified: !anyGitFailure };
}
function resolveBaseBranchDiagnostics(ctx, deps) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolveBaseBranchDiagnostics');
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
function resolveBaseBranch(ctx, deps) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolveBaseBranch');
    return resolveBaseBranchDiagnostics(ctx, deps).branch;
}
/** Resolve the base branch plus configured protected-branch extensions. */
function resolveProtectedBranchStatus(ctx, currentBranch, deps, 
/** Where `.planning/config.json` lives when it is not the project git runs in (default: `ctx`). */
configCtx = ctx) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'resolveProtectedBranchStatus');
    const effectiveConfig = readEffectiveGitConfig(configCtx, deps);
    const { branch: baseBranch, verified } = resolveBaseBranchDiagnosticsWithConfig(ctx, effectiveConfig.baseBranch, deps);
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
/**
 * Detect whether `cwd` sits inside a git worktree, and if so, return the
 * absolute path of the worktree root.
 */
function gitWorktreeInfoInternal(ctx, deps) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'gitWorktreeInfoInternal');
    const cwd = ctx.projectRoot;
    const execGit = deps?.execGit ?? shell_command_projection_cjs_1.execGit;
    try {
        const insideResult = execGit(['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 5000 });
        if (insideResult.exitCode !== 0) {
            return { inside: false, worktreeRoot: null };
        }
        const insideStdout = String(insideResult.stdout || '').trim();
        if (insideStdout !== 'true') {
            return { inside: false, worktreeRoot: null };
        }
        const rootResult = (0, project_context_cjs_1.probeGitTopLevel)(cwd, execGit, { timeout: 5000 });
        if (rootResult.exitCode !== 0) {
            return { inside: true, worktreeRoot: null };
        }
        const root = String(rootResult.stdout || '').trim();
        return { inside: true, worktreeRoot: root || null };
    }
    catch {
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
function phaseStartCommit(ctx, phaseDir, execGit) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'phaseStartCommit');
    const cwd = ctx.projectRoot;
    const git = execGit ?? shell_command_projection_cjs_1.execGit;
    try {
        const normalizedPhaseDir = phaseDir.replace(/\\/g, '/');
        const pathspec = `${normalizedPhaseDir}/*-PLAN.md`;
        const r = git(['log', '--format=%H', '--diff-filter=A', '-1', '--', pathspec], { cwd, timeout: 15_000 });
        if (r.exitCode !== 0 || !r.stdout)
            return null;
        const sha = r.stdout.trim();
        return sha || null;
    }
    catch {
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
function isSafeRevisionRef(ref) {
    if (ref === '')
        return false;
    if (ref.startsWith('-'))
        return false;
    if (/[\x00-\x1f\x7f ?*[\\]/.test(ref))
        return false;
    if (ref.includes('..'))
        return false;
    if (ref.endsWith('.lock'))
        return false;
    return true;
}
/**
 * List files changed between `sinceRef` and `HEAD`, NUL-delimited and
 * quotepath-safe. Load-bearing details (see the router contract):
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
function changedFilesSince(ctx, sinceRef, execGit) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'changedFilesSince');
    const cwd = ctx.projectRoot;
    if (!isSafeRevisionRef(sinceRef))
        return null;
    const git = execGit ?? shell_command_projection_cjs_1.execGit;
    try {
        const r = git(['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--end-of-options', `${sinceRef}..HEAD`, '--'], { cwd, timeout: 15_000 });
        if (r.exitCode !== 0)
            return null;
        if (!r.stdout)
            return [];
        return r.stdout.split('\0').filter((f) => f.length > 0);
    }
    catch {
        return null;
    }
}
// ─── CLI entry point ──────────────────────────────────────────────────────────
/**
 * CLI command: `gsd-tools git base-branch`
 * Resolves the default branch and writes it to stdout (raw string, newline-terminated).
 * Called by workflows via `gsd_run query git.base-branch`.
 */
function cmdGitBaseBranch(ctx, args, deps) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'cmdGitBaseBranch');
    // `args` is the argv after `git base-branch`; the registry parse finds the flag, its value and the
    // other words (#6090). A word before the flag, or without it, is refused by name.
    const { flags, words } = cliSurface.readVerbArgs(['git', 'base-branch', ...args], 'git.base-branch', error);
    const isProtected = flags['is-protected'];
    if (words.length > 0 && words[0] === args[0]) {
        error(`Unknown flag for git.base-branch: ${printableArg(args[0])}`, ERROR_REASON.USAGE);
    }
    if (isProtected !== null) {
        if (args.length > 2) {
            error('Usage: git base-branch --is-protected [<branch>]', ERROR_REASON.USAGE);
        }
        const writeDiagnostic = deps?.writeDiagnostic ?? ((s) => process.stderr.write(s));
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
            writeDiagnostic(`⚠ git-base-branch: --is-protected was called without a branch argument; ` +
                `treating it as an empty branch name. Pass the branch to test, ` +
                `e.g. --is-protected "$CURRENT_BRANCH".\n`);
        }
        // git runs in the checkout; the effective config is read from the project root.
        const status = resolveProtectedBranchStatus((0, project_context_cjs_1.resolveProjectContext)(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), isProtected, deps, ctx);
        if (status.rejectedProtectedBranches.length > 0) {
            writeDiagnostic(`⚠ git-base-branch: ignoring ${status.rejectedProtectedBranches.length} unusable ` +
                `git.protected_branches entr${status.rejectedProtectedBranches.length === 1 ? 'y' : 'ies'} ` +
                `(${status.rejectedProtectedBranches.join(', ')}) — each must be a non-empty branch name. ` +
                `The remaining names are still enforced. See #3552.\n`);
        }
        // A protection guard must fail closed: if the base branch could not be
        // verified against this repository (a git query timed out or failed to
        // run — #3057 B4), report "protected" rather than silently trusting an
        // unverified guess that might happen to not match the current branch.
        const rendered = String(status.verified ? status.isProtected : true);
        if (!status.verified) {
            writeDiagnostic(`⚠ git-base-branch: --is-protected could not verify repository branch metadata; ` +
                `defaulting to protected (fail-closed). See #3057.\n`);
        }
        const write = deps?.write ?? ((s) => process.stdout.write(s));
        write(rendered + '\n');
        return rendered;
    }
    const { baseBranch: configuredBase } = readEffectiveGitConfig(ctx, deps);
    const { branch, verified } = resolveBaseBranchDiagnosticsWithConfig((0, project_context_cjs_1.resolveProjectContext)(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), configuredBase, deps);
    if (!verified) {
        const writeDiagnostic = deps?.writeDiagnostic ?? ((s) => process.stderr.write(s));
        writeDiagnostic(`⚠ git-base-branch: defaulted to 'main' WITHOUT verifying against this repository — ` +
            `a git query timed out or could not run. See #3057.\n`);
    }
    const write = deps?.write ?? ((s) => process.stdout.write(s));
    write(branch + '\n');
    return branch;
}
