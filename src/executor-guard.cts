/**
 * Executor guards and the plan commit ledger as single commands (#6216, ADR-6216):
 * `query executor.guard` and `query executor.ledger record|read|clear`.
 *
 * `executor.guard` is VERIFY-ONLY and fails closed (#48): it reads HEAD, the branch and the
 * worktree the command runs in, never moves a ref or writes, prints a `FATAL:` line per failed
 * check and exits 42, the `worktree_branch_check` contract's code. `executor.ledger` records the
 * plan's base once, in that worktree's `.gsd/executor-ledger/` (never under `.git/`), reads it back
 * at SUMMARY time (#3968) and removes it once the SUMMARY is committed. Git and filesystem I/O is
 * injectable via `deps`.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6216 CJS interop import, as in the sibling modules
import io = require('./io.cjs');
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6216 CJS interop import, as in adr-parser.cts
import cliExitModule = require('./cli-exit.cjs');
import { resolveProtectedBranchStatus } from './git-base-branch.cjs';
import { resolveProjectContext, probeGitTopLevel, type GitProbeRunner } from './project-context.cjs';
import { execGit as execGitSeam, type SpawnResultOutput } from './shell-command-projection.cjs';
import { tryWithinRootLexical } from './security.cjs';

const { output, error, ERROR_REASON } = io;
const { ExitError } = cliExitModule;

/** Exit code of every failed guard check: the `worktree_branch_check` contract (#2924, #48). */
export const GUARD_EXIT_CODE = 42;

/** Per-agent branch namespaces an isolated worktree must sit on (#2924, #1995). */
export const AGENT_BRANCH_RE = /^((worktree-)?agent-|worktree-wf_)[A-Za-z0-9._/-]+$/;

/** The spawn-time block's protected names (#2924), checked without the base-branch resolver. */
export const SPAWN_PROTECTED_RE = /^(main|master|develop|trunk|release\/.*)$/;

/** The longest phase or plan id: two ids, `+` and `.json` stay well inside a 255-byte file name. */
export const LEDGER_TOKEN_MAX = 64;

/** Phase and plan ids: a letter or digit, then letters, digits, `.`, `_`, `-`; at most LEDGER_TOKEN_MAX. */
export const LEDGER_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Whether `value` is a phase or plan id the ledger accepts. */
export function isLedgerToken(value: unknown): value is string {
  return typeof value === 'string' && LEDGER_TOKEN_RE.test(value);
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export const LEDGER_DIR = 'executor-ledger';

/** A ledger record larger than this is refused unread. */
export const RECORD_MAX_BYTES = 4096;

type ExecGitFn = (args: string[], opts?: { cwd?: string }) => SpawnResultOutput;

export interface ExecutorGuardDeps {
  execGit?: ExecGitFn;
  protectedStatus?: (cwd: string, branch: string, deps?: undefined, configCwd?: string) => { isProtected: boolean; verified: boolean };
  realpath?: (p: string) => string;
  writeDiagnostic?: (s: string) => void;
  now?: () => Date;
}

/** The slice of the dispatcher's ProjectContext these commands read. */
export interface ExecutorGuardContext {
  /** Directory holding `.planning` — where project config is read. */
  projectRoot: string;
}

export interface GuardOptions {
  expectedBase?: string | null;
  expectedBaseAlternate?: string | null;
  toplevel?: string | null;
  path?: string | null;
  sequential?: boolean;
  /** The directory the command ran in: the worktree is read from it, relative paths resolve from it. */
  invokedFrom: string;
}

export interface GuardCheck {
  name: 'head-attached' | 'not-protected' | 'agent-namespace' | 'base' | 'toplevel' | 'path';
  ok: boolean;
  detail: string;
}

/**
 * `--path` given alone (no `--toplevel`, `--expected-base` or `--expected-base-alternate`) asks
 * where a write would land (step 0b), which no branch decides, so the branch checks do not run.
 */
export function isPathOnly(opts: GuardOptions): boolean {
  const given = (v: string | null | undefined): boolean => v !== undefined && v !== null;
  return given(opts.path) && !given(opts.toplevel) && !given(opts.expectedBase) && !given(opts.expectedBaseAlternate);
}

export interface GuardResult {
  ok: boolean;
  branch: string;
  head: string;
  worktree_root: string;
  /** Whether `.git` is a file or the git dir is not the common dir: the executor reports worktree metadata only then. */
  isolated_layout: boolean;
  checks: GuardCheck[];
}

function git(deps: ExecutorGuardDeps | undefined, cwd: string, args: string[]): SpawnResultOutput {
  const exec: ExecGitFn = deps?.execGit ?? execGitSeam;
  try {
    const r = exec(args, { cwd });
    return {
      exitCode: r.exitCode,
      stdout: String(r.stdout ?? '').trim(),
      stderr: String(r.stderr ?? ''),
      signal: r.signal ?? null,
      error: r.error ?? null,
      timedOut: r.timedOut === true,
    };
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: (err as Error).message, signal: null, error: err instanceof Error ? err : null, timedOut: false };
  }
}

/** A Project Context root probe (ADR-4908 §6) run through `git()`: its result, and the argv it ran. */
function gitProbe(deps: ExecutorGuardDeps | undefined, cwd: string, probe: typeof probeGitTopLevel): { r: SpawnResultOutput; args: string[] } {
  let args: string[] = [];
  const run: GitProbeRunner = (argv, opts) => {
    args = argv;
    return git(deps, opts.cwd, argv);
  };
  const r = probe(cwd, run);
  return { r, args };
}

/**
 * Why a git call gave no answer: the seam's timeout, a signal, or a spawn error (git missing, or the
 * process could not be started), whose exit code is the seam's stand-in rather than git's own.
 */
function gitStopped(r: SpawnResultOutput | null, args: string[]): string | null {
  if (r === null) return null;
  if (r.timedOut) return `'git ${args.join(' ')}' timed out`;
  if (r.signal) return `'git ${args.join(' ')}' was stopped by ${r.signal}`;
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    return `'git ${args.join(' ')}' could not run (${code ?? r.error.message})`;
  }
  return null;
}

function realpathOr(deps: ExecutorGuardDeps | undefined, p: string): string | null {
  try {
    return (deps?.realpath ?? fs.realpathSync)(p);
  } catch {
    return null;
  }
}

function errCode(err: unknown): string | undefined {
  return (err as { code?: string }).code;
}

/** Windows names a place whatever the letter case; POSIX paths are compared as written. */
function comparable(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Resolve a path one segment at a time, following each link where the filesystem would and
 * never folding `..` before a link is resolved. A missing tail is kept as written. Fails on a
 * link that cannot be resolved, on a non-directory with segments after it, and on `..` after a
 * missing segment, so the result is where a write would land, or nothing.
 */
export function resolveLanding(
  target: string,
  deps?: ExecutorGuardDeps,
): { landing: string } | { reason: string } {
  const parsed = path.parse(target);
  const root = realpathOr(deps, parsed.root);
  if (root === null) return { reason: `cannot resolve ${parsed.root}` };
  const sep = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const rest = target.slice(parsed.root.length);
  // A trailing separator, like a `.` segment, says the entry before it is a directory.
  const segments = rest.split(sep).filter((s) => s !== '');
  if (segments.length > 0 && sep.test(rest.slice(-1))) segments.push('.');
  let cur = root;
  const tail: string[] = [];
  const isDir = (p: string): boolean => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (tail.length > 0) {
      if (seg === '..') return { reason: `'..' follows a segment that does not exist (${tail.join('/')})` };
      if (seg !== '.') tail.push(seg);
      continue;
    }
    if (seg === '.') {
      if (!isDir(cur)) return { reason: `${cur} is not a directory` };
      continue;
    }
    if (seg === '..') {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if (errCode(err) === 'ENOENT') {
        tail.push(seg);
        continue;
      }
      return { reason: `cannot read ${next}: ${errCode(err) ?? (err as Error).message}` };
    }
    if (st.isSymbolicLink()) {
      const real = realpathOr(deps, next);
      if (real === null) return { reason: `${next} is a link that does not resolve` };
      cur = real;
    } else {
      cur = next;
    }
    if (i < segments.length - 1 && !isDir(cur)) return { reason: `${cur} is not a directory` };
  }
  return { landing: tail.length > 0 ? path.join(cur, ...tail) : cur };
}

export interface WorktreeFacts {
  /** Top level of the worktree, or null when the directory is not in one. */
  root: string | null;
  /** The common git dir, resolved, or null when the layout could not be read. */
  commonDir: string | null;
  /** The worktree reads that gave no answer (a timeout, a signal or a spawn error), so a failed check names the cause. */
  stops: { toplevel: string | null; layout: string | null };
  /**
   * git answered that the directory is in no work tree: "not a git repository", "this operation must be run in a
   * work tree" (a bare repository or a git dir), or no top level. Another failure of the top-level read, such as
   * dubious ownership, is not taken as an answer about the directory.
   */
  outsideWorktree: boolean;
  /** The git layout could be read: `.git` entry and git dir vs common dir. */
  layoutKnown: boolean;
  /** `.git` is a file, or the git dir is not the common dir: a linked worktree, a submodule, a separate git dir. */
  isolatedLayout: boolean;
}

export function readWorktree(deps: ExecutorGuardDeps | undefined, from: string): WorktreeFacts {
  const stops: WorktreeFacts['stops'] = { toplevel: null, layout: null };
  const { r: top, args: topArgs } = gitProbe(deps, from, probeGitTopLevel);
  stops.toplevel = gitStopped(top, topArgs);
  if (top.exitCode !== 0 || top.stdout === '') {
    const outsideWorktree = stops.toplevel === null &&
      (top.exitCode === 0 || /not a git repository|must be run in a work tree/i.test(String(top.stderr || '')));
    return { root: null, commonDir: null, stops, outsideWorktree, layoutKnown: false, isolatedLayout: false };
  }
  // Native form: git prints `C:/…` on Windows.
  const root = path.resolve(top.stdout);
  let dotGitFile = false;
  try {
    // Followed, as the shell's `[ -f .git ]` follows a link.
    dotGitFile = fs.statSync(path.join(root, '.git')).isFile();
  } catch { /* no .git file at the top level */ }
  // The git dir (absolute) and the common dir; the probe's last answer is the top level read above.
  const queries = ['--absolute-git-dir', '--git-common-dir'];
  const { r: dirs, args: dirsArgs } = gitProbe(deps, from, (dir, run) => probeGitTopLevel(dir, run, { queries }));
  stops.layout = gitStopped(dirs, dirsArgs);
  const answers = dirs.stdout.endsWith(`\n${top.stdout}`) ? dirs.stdout.slice(0, -top.stdout.length).trim() : '';
  const lines = answers.split(/\r?\n/).filter((l) => l !== '');
  if (dirs.exitCode !== 0 || lines.length !== 2) return { root, commonDir: null, stops, outsideWorktree: false, layoutKnown: false, isolatedLayout: dotGitFile };
  const gitDir = realpathOr(deps, path.resolve(from, lines[0]));
  const commonDir = realpathOr(deps, path.resolve(from, lines[1]));
  if (gitDir === null || commonDir === null) return { root, commonDir: null, stops, outsideWorktree: false, layoutKnown: false, isolatedLayout: dotGitFile };
  return { root, commonDir, stops, outsideWorktree: false, layoutKnown: true, isolatedLayout: dotGitFile || gitDir !== commonDir };
}

/** The git reads whose answers each check uses: the toplevel read, the layout read, the branch and HEAD reads. */
type StopRead = 'toplevel' | 'layout' | 'symbolic' | 'head';
const CHECK_READS: Record<GuardCheck['name'], StopRead[]> = {
  'head-attached': ['toplevel', 'symbolic', 'head'],
  'not-protected': ['toplevel', 'symbolic'],
  'agent-namespace': ['toplevel', 'symbolic', 'layout'],
  base: ['toplevel', 'head'],
  toplevel: ['toplevel'],
  path: ['toplevel'],
};

/**
 * Run every requested check and return them all; the caller decides the exit. Checks never
 * short-circuit, so one call reports every reason the executor must halt.
 */
export function evaluateGuard(
  ctx: ExecutorGuardContext,
  opts: GuardOptions,
  deps?: ExecutorGuardDeps,
): GuardResult {
  const checks: GuardCheck[] = [];
  const facts = readWorktree(deps, opts.invokedFrom);
  // Every git call runs where the command ran, so git reads the repository it discovered there.
  const cwd = opts.invokedFrom;

  const stops: Record<StopRead, string | null> = { ...facts.stops, symbolic: null, head: null };
  const read = (key: 'symbolic' | 'head', args: string[]): SpawnResultOutput => {
    const r = git(deps, cwd, args);
    stops[key] = gitStopped(r, args);
    return r;
  };
  const symbolic = facts.root === null ? null : read('symbolic', ['symbolic-ref', '--quiet', 'HEAD']);
  const attached = symbolic !== null && symbolic.exitCode === 0 && symbolic.stdout.startsWith('refs/heads/');
  const branch = attached && symbolic ? symbolic.stdout.slice('refs/heads/'.length) : '';
  const headResult = facts.root === null ? null : read('head', ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const head = headResult && headResult.exitCode === 0 ? headResult.stdout : '';
  const headStops = [stops.symbolic, stops.head].filter((w): w is string => w !== null);

  const expectedBase = opts.expectedBase ?? null;
  // The branch checks run on the spawn-time and pre-commit calls, never on `--path` alone.
  const branchChecks = !isPathOnly(opts);

  if (branchChecks) {
    checks.push({
      name: 'head-attached',
      ok: attached && head !== '',
      detail: facts.root === null && stops.toplevel !== null
        ? `the worktree of ${opts.invokedFrom} could not be read: ${stops.toplevel}`
        : facts.root === null && facts.outsideWorktree
          ? `${opts.invokedFrom} is not inside a git worktree`
          : facts.root === null
            ? `the worktree of ${opts.invokedFrom} could not be read: git rev-parse --show-toplevel failed`
            : attached && head !== ''
            ? `HEAD is on '${branch}'`
            : headStops.length > 0 ? `HEAD could not be read: ${headStops.join('; ')}`
            : attached && headResult !== null && headResult.exitCode === 1
            ? `HEAD is on '${branch}', which has no commits yet`
            : 'HEAD is detached or unreadable',
    });
  }

  // Spawn-time (an expected base was passed): the block's own protected names, no resolver call.
  // Pre-commit: the git.base-branch --is-protected rule, an unverifiable base branch counting as
  // protected (#3057, #3819).
  if (branchChecks) {
    let protectedOk = false;
    let protectedDetail = 'no branch to test';
    if (attached && expectedBase !== null) {
      protectedOk = !SPAWN_PROTECTED_RE.test(branch);
      protectedDetail = protectedOk
        ? `'${branch}' is not main, master, develop, trunk or release/*`
        : `'${branch}' is a protected branch; refusing to commit or self-recover via 'git update-ref' (#2924)`;
    } else if (attached) {
      try {
        const status = deps?.protectedStatus
          ? deps.protectedStatus(opts.invokedFrom, branch, undefined, ctx.projectRoot)
          : resolveProtectedBranchStatus(
            resolveProjectContext(opts.invokedFrom, { explicit: opts.invokedFrom }),
            branch,
            undefined,
            resolveProjectContext(ctx.projectRoot, { explicit: ctx.projectRoot }),
          );
        protectedOk = status.verified && !status.isProtected;
        protectedDetail = !status.verified
          ? 'could not verify the repository\'s branch metadata; treated as protected (#3057)'
          : status.isProtected
            ? `'${branch}' is a protected/default branch (#2924, #3819)`
            : `'${branch}' is not protected`;
      } catch (err) {
        protectedDetail = `protected-branch check failed: ${(err as Error).message}`;
      }
    }
    checks.push({ name: 'not-protected', ok: protectedOk, detail: protectedDetail });
  }

  // The namespace is required at spawn time, and before a commit in any worktree whose `.git` is
  // a file or whose git dir is not the common dir, unless the executor was dispatched onto the
  // orchestrator's tree (#4799). A layout that cannot be read requires it.
  const namespaceRequired = branchChecks && (expectedBase !== null ||
    (!opts.sequential && (!facts.layoutKnown || facts.isolatedLayout)));
  if (namespaceRequired) {
    const ok = attached && AGENT_BRANCH_RE.test(branch);
    checks.push({
      name: 'agent-namespace',
      ok,
      detail: ok
        ? `'${branch}' is in the agent-* / worktree-agent-* / worktree-wf_* namespace`
        : `'${branch || 'DETACHED'}' is not in the agent-* / worktree-agent-* / worktree-wf_* namespace (#2924)`,
    });
  }

  if (expectedBase === null && opts.expectedBaseAlternate !== undefined && opts.expectedBaseAlternate !== null) {
    checks.push({ name: 'base', ok: false, detail: '--expected-base-alternate needs --expected-base' });
  }
  if (expectedBase !== null) {
    const alternate = opts.expectedBaseAlternate ?? '';
    const accepted = [expectedBase, alternate].filter((s) => s !== '');
    const ok = head !== '' && accepted.includes(head);
    checks.push({
      name: 'base',
      ok,
      detail: ok
        ? `HEAD ${head} matches the expected base`
        : `HEAD is ${head || '(unreadable)'}, expected ${accepted.join(' or ') || '(none given)'}; ` +
          'the orchestrator owns recovery (#48)',
    });
  }

  const realRoot = facts.root === null ? null : realpathOr(deps, facts.root);

  if (opts.toplevel !== undefined && opts.toplevel !== null) {
    const want = realpathOr(deps, path.resolve(opts.invokedFrom, opts.toplevel));
    const ok = want !== null && realRoot !== null && comparable(want) === comparable(realRoot);
    checks.push({
      name: 'toplevel',
      ok,
      detail: ok
        ? `worktree root is ${realRoot}`
        : `worktree root is ${realRoot ?? '(none)'}, expected ${opts.toplevel}; cd back to the expected root (#3097)`,
    });
  }

  if (opts.path !== undefined && opts.path !== null) {
    let ok = false;
    let detail: string;
    if (realRoot === null) {
      detail = 'the worktree root does not resolve';
    } else {
      const target = path.isAbsolute(opts.path) ? opts.path : `${opts.invokedFrom}${path.sep}${opts.path}`;
      const resolved = resolveLanding(target, deps);
      if ('reason' in resolved) {
        detail = `${opts.path}: ${resolved.reason}`;
      } else {
        // Both sides are already resolved, so the shared lexical predicate decides (ADR-4650).
        ok = tryWithinRootLexical(comparable(resolved.landing), comparable(realRoot)) !== null;
        detail = ok
          ? `${opts.path} lands inside the worktree`
          : `${opts.path} lands at ${resolved.landing}, outside the worktree (${realRoot}); use a path inside it (#3099)`;
      }
    }
    checks.push({ name: 'path', ok, detail });
  }

  // A failed check names a stopped git call only when the check read that call's answer.
  for (const c of checks) {
    if (c.ok) continue;
    const whys = CHECK_READS[c.name].map((k) => stops[k]).filter((w): w is string => w !== null && !c.detail.includes(w));
    if (whys.length > 0) c.detail += `; ${whys.join('; ')}`;
  }
  return { ok: checks.every((c) => c.ok), branch, head, worktree_root: facts.root ?? '', isolated_layout: facts.isolatedLayout, checks };
}

/** CLI: `gsd-tools query executor.guard …`. Prints the result as JSON; exits 42 on any failed check. */
export function cmdExecutorGuard(
  ctx: ExecutorGuardContext,
  opts: GuardOptions,
  raw: boolean,
  deps?: ExecutorGuardDeps,
): GuardResult {
  const writeDiagnostic = deps?.writeDiagnostic ?? ((s: string) => process.stderr.write(s));
  // `--sequential` changes nothing on a path-only call, so it is refused: a command that joins step 0
  // and step 0b cannot lose the branch checks without an error.
  if (isPathOnly(opts) && opts.sequential) {
    error(
      'executor.guard: --sequential has no effect on --path alone, which runs only the path check; ' +
        'give --toplevel <worktree root> to run the pre-commit checks with it',
      ERROR_REASON.USAGE,
    );
  }
  let result: GuardResult;
  try {
    result = evaluateGuard(ctx, opts, deps);
  } catch (err) {
    writeDiagnostic(`FATAL: executor.guard: the checks could not run: ${(err as Error).message}\n`);
    writeDiagnostic('Refusing to continue: halt, do not self-recover, do not commit (#48).\n');
    throw new ExitError(GUARD_EXIT_CODE);
  }
  for (const check of result.checks) {
    if (!check.ok) writeDiagnostic(`FATAL: executor.guard ${check.name}: ${check.detail}\n`);
  }
  if (!result.ok) {
    writeDiagnostic('Refusing to continue: halt, do not self-recover, do not commit (#48).\n');
    try {
      output(result, raw, String(result.ok));
    } catch { /* the verdict below stands even when the JSON cannot be written */ }
    throw new ExitError(GUARD_EXIT_CODE);
  }
  output(result, raw, String(result.ok));
  return result;
}

export interface LedgerRecord {
  schema: 1;
  phase: string;
  plan: string;
  plan_head_before: string;
  branch: string;
  recorded_at: string;
}

function requireToken(name: string, value: string | null | undefined): string {
  if (!isLedgerToken(value)) {
    error(
      `executor.ledger: --${name} must be a plain id (a letter or digit, then letters, digits, '.', '_', '-'; at most ${LEDGER_TOKEN_MAX} characters); got '${value ?? ''}'`,
      ERROR_REASON.USAGE,
    );
  }
  return value as string;
}

type LedgerReason = (typeof ERROR_REASON)[keyof typeof ERROR_REASON];

/**
 * Refuse a ledger call through `error()`: `reason` is the typed reason a `--json-errors` caller reads
 * (exit 1 under the v1 exit contract), and `extra` joins the payload (`failStopped` puts `stopped_read` there).
 */
function fail(message: string, reason: LedgerReason, extra?: Record<string, unknown>): never {
  return error(`executor.ledger: ${message}`, reason, extra);
}

/** A ledger refusal for a git read that gave no answer: names the read, with the reason `ledger_io_failed`. */
function failStopped(message: string, why: string): never {
  return fail(`${message}: ${why}`, ERROR_REASON.LEDGER_IO_FAILED, { stopped_read: why });
}

/**
 * Run a git read for the ledger. A read that gave no answer (stopped, or could not run) fails with the
 * reason `ledger_io_failed` and names the read; an answer `ok` rejects fails with `message` and `reason`.
 */
function gitOrFail(
  deps: ExecutorGuardDeps | undefined,
  cwd: string,
  args: string[],
  ok: (r: SpawnResultOutput) => boolean,
  message: string,
  reason: LedgerReason,
): SpawnResultOutput {
  const r = git(deps, cwd, args);
  const why = gitStopped(r, args);
  if (why !== null) return failStopped(message, why);
  return ok(r) ? r : fail(message, reason);
}

/** `+` is outside the id alphabet, so two different phase/plan pairs never share a file. */
export function ledgerFileName(phase: string, plan: string): string {
  return `${phase}+${plan}.json`;
}

function worktreeRootOrFail(deps: ExecutorGuardDeps | undefined, from: string): string {
  const facts = readWorktree(deps, from);
  if (facts.root === null && facts.stops.toplevel !== null) {
    return failStopped(`the worktree of ${from} could not be read`, facts.stops.toplevel);
  }
  if (facts.root === null && facts.outsideWorktree) {
    return fail(`${from} is not inside a git worktree`, ERROR_REASON.COMMIT_NOT_GIT_REPO);
  }
  if (facts.root === null) {
    return fail(`the worktree of ${from} could not be read: git rev-parse --show-toplevel failed`, ERROR_REASON.LEDGER_IO_FAILED);
  }
  const real = realpathOr(deps, facts.root);
  if (real === null) return fail(`cannot resolve the worktree root ${facts.root}`, ERROR_REASON.LEDGER_IO_FAILED);
  return real;
}

/** A real directory at exactly `want`: not a link, not resolving anywhere else. */
function ensureRealDir(dir: string, want: string, create: boolean): void {
  if (create) {
    try {
      fs.mkdirSync(dir);
    } catch (err) {
      if (errCode(err) !== 'EEXIST') fail(`cannot create ${dir}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
    }
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    return fail(`cannot read ${dir}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fail(`${dir} must be a real directory, not a link or a file`, ERROR_REASON.LEDGER_PATH_UNSAFE);
  }
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch (err) {
    return fail(`cannot resolve ${dir}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
  }
  if (real !== want) fail(`${dir} resolves to ${real}, outside the worktree`, ERROR_REASON.LEDGER_PATH_UNSAFE);
}

/** The name `writeOnce` writes under first, and the pattern `isLedgerEntry` knows one by when a killed process left it. */
const TEMP_RANDOM_BYTES = 6;
const tempName = (): string => `.tmp-${process.pid}-${randomBytes(TEMP_RANDOM_BYTES).toString('hex')}`;
const TEMP_NAME_RE = new RegExp(`^\\.tmp-\\d+-[0-9a-f]{${2 * TEMP_RANDOM_BYTES}}$`);

/**
 * Create `file` in `dir` with `body`, whole or not at all: written to a temporary name, then
 * hard-linked into place, so a reader or a killed process never leaves it partly written. Returns
 * false, changing nothing, when `file` already exists.
 */
function writeOnce(dir: string, file: string, body: string): boolean {
  const tmp = path.join(dir, tempName());
  try {
    fs.writeFileSync(tmp, body, { flag: 'wx' });
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    if (errCode(err) === 'EEXIST') return false;
    return fail(`cannot write ${file}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

/** The ledger directory's own `.gitignore`, as `record` writes it. */
const LEDGER_IGNORE = '*\n';

/** Whether `name` in the ledger directory is, by its content, what `record` puts there: a record, or the temporary file of a killed process. */
function isLedgerEntry(ledger: string, name: string): boolean {
  const file = path.join(ledger, name);
  if (fs.lstatSync(file).size > RECORD_MAX_BYTES) return false;
  const text = fs.readFileSync(file, 'utf8');
  const record = parseRecord(text);
  if (TEMP_NAME_RE.test(name)) return record !== null || text === '' || text === LEDGER_IGNORE;
  return record !== null && name === ledgerFileName(record.phase, record.plan);
}

/**
 * Whether `rel`, an untracked `.gitignore` in the worktree folder `dir`, is the ledger's own: at its exact path, with
 * exactly the content `record` writes, and beside nothing but ledger files. Worktree cleanup then removes it with the
 * folder (ADR-5812 decision 2). Anything else there may be work its `*` hides, so the answer is no, as it is when the
 * directory cannot be read.
 */
export function isLedgerIgnoreFile(dir: string, rel: string): boolean {
  if (rel !== `.gsd/${LEDGER_DIR}/.gitignore`) return false;
  const ledger = path.join(dir, '.gsd', LEDGER_DIR);
  const ignore = path.join(ledger, '.gitignore');
  try {
    if (fs.lstatSync(ignore).size !== LEDGER_IGNORE.length || fs.readFileSync(ignore, 'utf8') !== LEDGER_IGNORE) return false;
    return fs.readdirSync(ledger, { withFileTypes: true })
      .every((entry) => entry.isFile() && (entry.name === '.gitignore' || isLedgerEntry(ledger, entry.name)));
  } catch {
    return false;
  }
}

/** The ledger directory, confined to `<root>/.gsd/executor-ledger` and ignored by its own `.gitignore`. */
function ledgerDir(root: string, create: boolean): string {
  const gsd = path.join(root, '.gsd');
  const dir = path.join(gsd, LEDGER_DIR);
  if (!create) {
    // A read or a clear polices each directory level that exists, as a record does; a missing level
    // means no record. Neither creates the ledger, so neither checks the ignore file.
    for (const level of [gsd, dir]) {
      try {
        fs.lstatSync(level);
      } catch (err) {
        if (errCode(err) === 'ENOENT') return dir;
      }
      ensureRealDir(level, level, false);
    }
    return dir;
  }
  ensureRealDir(gsd, gsd, create);
  ensureRealDir(dir, dir, create);
  const ignore = path.join(dir, '.gitignore');
  // Looked for first: a repeated `record` writes nothing, so it still answers where the ledger cannot be written.
  let present = true;
  try {
    fs.lstatSync(ignore);
  } catch (err) {
    present = errCode(err) !== 'ENOENT';
  }
  if (present || !writeOnce(dir, ignore, LEDGER_IGNORE)) {
    let content: string | null = null;
    try {
      if (fs.lstatSync(ignore).isFile()) content = fs.readFileSync(ignore, 'utf8');
    } catch (readErr) {
      fail(`cannot read ${ignore}: ${(readErr as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
    }
    // Lines as git reads them: a leading UTF-8 byte order mark skipped, split at LF, one trailing CR
    // dropped. A `!` line re-includes what `*` ignored, so the file must have no such line.
    const lines = content === null ? [] : content.replace(/^\uFEFF/, '').split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
    if (content === null || !lines.includes('*') || lines.some((l) => l.startsWith('!'))) {
      fail(`${ignore} must be a regular file that ignores '*' with no '!' exception`, ERROR_REASON.LEDGER_PATH_UNSAFE);
    }
  }
  return dir;
}

/** The ledger record `text` holds, of whatever plan, or null when it holds none. */
function parseRecord(text: string): LedgerRecord | null {
  try {
    const parsed = JSON.parse(text) as LedgerRecord;
    if (parsed && parsed.schema === 1 && isLedgerToken(parsed.phase) && isLedgerToken(parsed.plan) &&
        typeof parsed.plan_head_before === 'string' && SHA_RE.test(parsed.plan_head_before) &&
        typeof parsed.branch === 'string' && isRecordedAt(parsed.recorded_at)) {
      return parsed;
    }
  } catch { /* not JSON */ }
  return null;
}

/** `recorded_at` as a record writes it: a UTC timestamp in `Date#toISOString` form. */
function isRecordedAt(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function readRecord(file: string, phase: string, plan: string): LedgerRecord | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (errCode(err) === 'ENOENT') return null;
    return fail(`cannot read ${file}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
  }
  if (!st.isFile()) fail(`${file} must be a regular file, not a link`, ERROR_REASON.LEDGER_RECORD_INVALID);
  let text: string;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > RECORD_MAX_BYTES) {
      return fail(`${file} is not a ledger record`, ERROR_REASON.LEDGER_RECORD_INVALID);
    }
    text = fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (err instanceof ExitError) throw err;
    return fail(`cannot read ${file}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
  } finally {
    // A read-only descriptor: a failed close loses nothing, and must not replace the refusal above.
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* nothing was written through it */ }
    }
  }
  const record = parseRecord(text);
  if (record !== null && record.phase === phase && record.plan === plan) return record;
  return fail(`${file} is not this plan's ledger record`, ERROR_REASON.LEDGER_RECORD_INVALID);
}

/**
 * Record HEAD as the plan's base, once. A second call keeps the first record (the executor
 * may run this before every commit), which is what makes the count measured, not narrated.
 */
export function cmdExecutorLedgerRecord(
  ctx: ExecutorGuardContext,
  invokedFrom: string,
  phaseArg: string | null | undefined,
  planArg: string | null | undefined,
  raw: boolean,
  deps?: ExecutorGuardDeps,
): { recorded: boolean; path: string; plan_head_before: string } {
  const phase = requireToken('phase', phaseArg);
  const plan = requireToken('plan', planArg);
  const root = worktreeRootOrFail(deps, invokedFrom);
  const dir = ledgerDir(root, true);
  const file = path.join(dir, ledgerFileName(phase, plan));
  const keep = (rec: LedgerRecord) => {
    const result = { recorded: false, path: file, plan_head_before: rec.plan_head_before };
    output(result, raw, rec.plan_head_before);
    return result;
  };
  const existing = readRecord(file, phase, plan);
  if (existing) return keep(existing);

  const head = gitOrFail(deps, invokedFrom, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    (r) => r.exitCode === 0 && SHA_RE.test(r.stdout), 'HEAD does not resolve to a commit; nothing to record',
    ERROR_REASON.LEDGER_IO_FAILED);
  // `symbolic-ref --quiet` answers 1 for a detached HEAD, which records an empty branch; another failure fails the record.
  const symbolic = gitOrFail(deps, invokedFrom, ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    (r) => r.exitCode === 0 || r.exitCode === 1, 'cannot read the branch', ERROR_REASON.LEDGER_IO_FAILED);
  const record: LedgerRecord = {
    schema: 1,
    phase,
    plan,
    plan_head_before: head.stdout,
    branch: symbolic.exitCode === 0 ? symbolic.stdout : '',
    recorded_at: (deps?.now ?? (() => new Date()))().toISOString(),
  };
  const body = JSON.stringify(record, null, 2) + '\n';
  if (Buffer.byteLength(body) > RECORD_MAX_BYTES) {
    fail(`the record for ${file} would be over the ${RECORD_MAX_BYTES} bytes read accepts; nothing was written`,
      ERROR_REASON.LEDGER_IO_FAILED);
  }
  if (!writeOnce(dir, file, body)) {
    const raced = readRecord(file, phase, plan);
    if (raced) return keep(raced);
    fail(`cannot write ${file}: a record made meanwhile is already gone`, ERROR_REASON.LEDGER_IO_FAILED);
  }
  const result = { recorded: true, path: file, plan_head_before: record.plan_head_before };
  output(result, raw, record.plan_head_before);
  return result;
}

/** Read the plan's base back and measure the plan's commits against the current HEAD. */
export function cmdExecutorLedgerRead(
  ctx: ExecutorGuardContext,
  invokedFrom: string,
  phaseArg: string | null | undefined,
  planArg: string | null | undefined,
  raw: boolean,
  deps?: ExecutorGuardDeps,
): { plan_head_before: string; plan_head_after: string; commits: number; path: string } {
  const phase = requireToken('phase', phaseArg);
  const plan = requireToken('plan', planArg);
  const root = worktreeRootOrFail(deps, invokedFrom);
  const file = path.join(ledgerDir(root, false), ledgerFileName(phase, plan));
  const record = readRecord(file, phase, plan);
  if (!record) {
    return fail(
      `no ledger record for ${phase} ${plan} at ${file}; it is written by 'executor.ledger record' before the plan's first commit`,
      ERROR_REASON.LEDGER_NO_RECORD,
    );
  }
  const base = record.plan_head_before;
  // `rev-parse --verify --quiet` answers 1 for "no such commit"; another failure is a read that failed.
  const baseRead = gitOrFail(deps, invokedFrom, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`],
    (r) => r.exitCode === 0 || r.exitCode === 1, `git rev-parse of the recorded base ${base} failed`,
    ERROR_REASON.LEDGER_IO_FAILED);
  if (baseRead.exitCode !== 0 || baseRead.stdout !== base) {
    fail(`recorded base ${base} is not a commit in this repository`, ERROR_REASON.LEDGER_RECORD_INVALID);
  }
  const head = gitOrFail(deps, invokedFrom, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    (r) => r.exitCode === 0 && r.stdout !== '', 'HEAD does not resolve', ERROR_REASON.LEDGER_IO_FAILED);
  // `merge-base --is-ancestor` answers 1 for "not an ancestor"; another failure is a read that failed.
  const ancestry = gitOrFail(deps, invokedFrom, ['merge-base', '--is-ancestor', base, head.stdout],
    (r) => r.exitCode === 0 || r.exitCode === 1, 'git merge-base --is-ancestor failed', ERROR_REASON.LEDGER_IO_FAILED);
  if (ancestry.exitCode === 1) {
    fail(`recorded base ${base} is not an ancestor of HEAD ${head.stdout}; the count cannot be measured from it`,
      ERROR_REASON.LEDGER_RECORD_INVALID);
  }
  const count = gitOrFail(deps, invokedFrom, ['rev-list', '--count', `${base}..${head.stdout}`],
    (r) => r.exitCode === 0 && Number.isInteger(Number.parseInt(r.stdout, 10)), 'git rev-list --count failed',
    ERROR_REASON.LEDGER_IO_FAILED);
  const commits = Number.parseInt(count.stdout, 10);
  const result = { plan_head_before: base, plan_head_after: head.stdout, commits, path: file };
  output(result, raw, String(commits));
  return result;
}

/**
 * Remove the plan's record once its SUMMARY is committed, so a later run of the same phase and plan
 * id records its own base. Removes only a record of this plan: `readRecord` refuses anything else at
 * that name. No record is not a failure, so a second call is safe.
 */
export function cmdExecutorLedgerClear(
  ctx: ExecutorGuardContext,
  invokedFrom: string,
  phaseArg: string | null | undefined,
  planArg: string | null | undefined,
  raw: boolean,
  deps?: ExecutorGuardDeps,
): { cleared: boolean; path: string } {
  const phase = requireToken('phase', phaseArg);
  const plan = requireToken('plan', planArg);
  const root = worktreeRootOrFail(deps, invokedFrom);
  const file = path.join(ledgerDir(root, false), ledgerFileName(phase, plan));
  let cleared = readRecord(file, phase, plan) !== null;
  if (cleared) {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (errCode(err) !== 'ENOENT') fail(`cannot remove ${file}: ${(err as Error).message}`, ERROR_REASON.LEDGER_IO_FAILED);
      cleared = false;
    }
  }
  const result = { cleared, path: file };
  output(result, raw, String(cleared));
  return result;
}
